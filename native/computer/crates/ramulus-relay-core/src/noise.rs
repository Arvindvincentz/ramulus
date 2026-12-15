// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Ramulus contributors

//! Wire-compatible `Noise_XX_25519_ChaChaPoly_SHA256` matching `@libp2p/noise`
//! and `@ramulus/relay-transport` byte-for-byte.
//!
//! Wire details verified against `@libp2p/noise` (`packages/relay-transport`):
//! - Protocol name: `Noise_XX_25519_ChaChaPoly_SHA256` (32 bytes, zero-padded / hashed per Noise spec)
//! - Prologue: `ramulus-relay-v2:<hostId>`
//! - Nonce (12B RFC 7539): `[0, 0, 0, 0, n_le_u64[0..8]]` (max `0xffff_ffff` for JS interop)
//! - Handshake payload protobuf (`NoiseHandshakePayload`):
//!   - Field 1 (`0x0a`): `identity_key` = libp2p PublicKey protobuf (`0x08 0x01 0x12 0x20` + 32B Ed25519 pubkey)
//!   - Field 2 (`0x12`): `identity_sig` = 64B Ed25519 signature over `"noise-libp2p-static-key:" || static_x25519_pub`
//! - Record framing: `u16_be(len) || ciphertext` with plaintext chunk size `65535 - 16 = 65519`.

use anyhow::{anyhow, bail, Result};
use base64::Engine as _;
use bytes::BytesMut;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use hmac::{Hmac, KeyInit as HmacKeyInit, Mac};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey as X25519PublicKey, StaticSecret as X25519StaticSecret};
use zeroize::{Zeroize, ZeroizeOnDrop};

pub const NOISE_PROTOCOL_NAME: &str = "Noise_XX_25519_ChaChaPoly_SHA256";
pub const NOISE_MSG_MAX_LENGTH_BYTES: usize = 65_535;
pub const NOISE_TAG_BYTES: usize = 16;
pub const NOISE_MSG_MAX_PLAINTEXT_BYTES: usize = NOISE_MSG_MAX_LENGTH_BYTES - NOISE_TAG_BYTES;
pub const MAX_INTEROP_NONCE: u64 = 0xffff_ffff;
const SIG_PREFIX: &[u8] = b"noise-libp2p-static-key:";

type HmacSha256 = Hmac<Sha256>;

pub fn encode_base64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub fn decode_base64url(s: &str) -> Result<Vec<u8>> {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(s)
        .map_err(|e| anyhow!("invalid base64url: {e}"))
}

/// Decode a Ramulus 64-byte raw Ed25519 key (`[32B seed | 32B pub]`, base64url without padding).
pub fn decode_relay_private_key(b64url: &str) -> Result<SigningKey> {
    let raw = decode_base64url(b64url)?;
    if raw.len() != 64 {
        bail!("expected 64-byte Ed25519 private key, got {}", raw.len());
    }
    let mut seed = [0u8; 32];
    seed.copy_from_slice(&raw[..32]);
    let signing = SigningKey::from_bytes(&seed);
    seed.zeroize();
    if signing.verifying_key().as_bytes() != &raw[32..64] {
        bail!("Ed25519 private key public half mismatch");
    }
    Ok(signing)
}

pub fn relay_public_key_b64url(signing: &SigningKey) -> String {
    encode_base64url(signing.verifying_key().as_bytes())
}

/// Sign Relay Host challenge matching `signRelayHostChallenge` in `packages/relay-transport/src/channel.ts`.
pub fn sign_relay_host_challenge(signing: &SigningKey, host_id: &str, nonce: &str) -> String {
    let payload = format!("ramulus-relay-host-v1:{host_id}:{nonce}");
    let sig = signing.sign(payload.as_bytes());
    format!(
        "auth:{}:{}",
        encode_base64url(signing.verifying_key().as_bytes()),
        encode_base64url(&sig.to_bytes())
    )
}

/// Sign timestamp-bound Host WS upgrade header (`x-ramulus-host-auth`) matching `signRelayHostFastAuth`.
pub fn sign_relay_host_fast_auth(signing: &SigningKey, host_id: &str, timestamp_ms: u64) -> String {
    let pub_b64 = encode_base64url(signing.verifying_key().as_bytes());
    let payload = format!("ramulus-relay-host-fast-v1:{host_id}:{pub_b64}:{timestamp_ms}");
    let sig = signing.sign(payload.as_bytes());
    format!("{timestamp_ms}:{pub_b64}:{}", encode_base64url(&sig.to_bytes()))
}

/// Verify Relay Host challenge response matching `verifyRelayHostAuth`.
pub fn verify_relay_host_auth(host_id: &str, nonce: &str, message: &str) -> Option<String> {
    let rest = message.strip_prefix("auth:")?;
    let (pub_b64, sig_b64) = rest.split_once(':')?;
    let pub_bytes = decode_base64url(pub_b64).ok()?;
    let sig_bytes = decode_base64url(sig_b64).ok()?;
    let vk = VerifyingKey::from_bytes(&pub_bytes.try_into().ok()?).ok()?;
    let sig = Signature::from_bytes(&sig_bytes.try_into().ok()?);
    let payload = format!("ramulus-relay-host-v1:{host_id}:{nonce}");
    vk.verify(payload.as_bytes(), &sig).ok()?;
    Some(pub_b64.to_owned())
}

/// Libp2p `PublicKey` protobuf encoding for Ed25519: `0x08 0x01 0x12 0x20 || 32B pubkey`.
pub fn encode_ed25519_libp2p_pubkey(pub_bytes: &[u8; 32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(36);
    out.extend_from_slice(&[0x08, 0x01, 0x12, 0x20]);
    out.extend_from_slice(pub_bytes);
    out
}

fn decode_ed25519_libp2p_pubkey(pb: &[u8]) -> Result<VerifyingKey> {
    let mut pos = 0usize;
    let mut key_type: Option<u64> = None;
    let mut data: Option<&[u8]> = None;
    while pos < pb.len() {
        let tag = read_varint(pb, &mut pos)?;
        let field = tag >> 3;
        let wire = tag & 0x07;
        match (field, wire) {
            (1, 0) => key_type = Some(read_varint(pb, &mut pos)?),
            (2, 2) => {
                let len = read_varint(pb, &mut pos)? as usize;
                if pos + len > pb.len() {
                    bail!("truncated libp2p PublicKey.Data");
                }
                data = Some(&pb[pos..pos + len]);
                pos += len;
            }
            (_, w) => skip_protobuf_field(pb, &mut pos, w)?,
        }
    }
    if key_type != Some(1) {
        bail!("unsupported libp2p identity key type (expected Ed25519=1)");
    }
    let raw = data.ok_or_else(|| anyhow!("missing libp2p PublicKey.Data"))?;
    let arr: [u8; 32] = raw
        .try_into()
        .map_err(|_| anyhow!("Ed25519 public key must be 32 bytes"))?;
    VerifyingKey::from_bytes(&arr).map_err(|e| anyhow!("invalid Ed25519 public key: {e}"))
}

/// Encode libp2p `NoiseHandshakePayload` protobuf (fields 1=identity_key, 2=identity_sig).
pub fn encode_handshake_payload(signing: &SigningKey, static_x25519_pub: &[u8; 32]) -> Vec<u8> {
    let identity_key = encode_ed25519_libp2p_pubkey(signing.verifying_key().as_bytes());
    let mut to_sign = Vec::with_capacity(SIG_PREFIX.len() + 32);
    to_sign.extend_from_slice(SIG_PREFIX);
    to_sign.extend_from_slice(static_x25519_pub);
    let sig = signing.sign(&to_sign).to_bytes();

    let mut out = Vec::with_capacity(2 + identity_key.len() + 2 + sig.len());
    // Field 1: identity_key (tag = (1 << 3) | 2 = 0x0a)
    out.push(0x0a);
    write_varint(&mut out, identity_key.len() as u64);
    out.extend_from_slice(&identity_key);
    // Field 2: identity_sig (tag = (2 << 3) | 2 = 0x12)
    out.push(0x12);
    write_varint(&mut out, sig.len() as u64);
    out.extend_from_slice(&sig);
    out
}

/// Decode and cryptographically verify libp2p `NoiseHandshakePayload`, returning peer Ed25519 public key (32B).
pub fn decode_handshake_payload(
    payload_bytes: &[u8],
    remote_static_x25519_pub: &[u8; 32],
    expected_remote_ed25519_pub: Option<&[u8; 32]>,
) -> Result<[u8; 32]> {
    let mut pos = 0usize;
    let mut identity_key_pb: Option<&[u8]> = None;
    let mut identity_sig: Option<&[u8]> = None;

    while pos < payload_bytes.len() {
        let tag = read_varint(payload_bytes, &mut pos)?;
        let field = tag >> 3;
        let wire = tag & 0x07;
        match (field, wire) {
            (1, 2) => {
                let len = read_varint(payload_bytes, &mut pos)? as usize;
                if pos + len > payload_bytes.len() {
                    bail!("truncated NoiseHandshakePayload.identity_key");
                }
                identity_key_pb = Some(&payload_bytes[pos..pos + len]);
                pos += len;
            }
            (2, 2) => {
                let len = read_varint(payload_bytes, &mut pos)? as usize;
                if pos + len > payload_bytes.len() {
                    bail!("truncated NoiseHandshakePayload.identity_sig");
                }
                identity_sig = Some(&payload_bytes[pos..pos + len]);
                pos += len;
            }
            (_, w) => skip_protobuf_field(payload_bytes, &mut pos, w)?,
        }
    }

    let vk = decode_ed25519_libp2p_pubkey(
        identity_key_pb.ok_or_else(|| anyhow!("missing identity_key in NoiseHandshakePayload"))?,
    )?;
    if let Some(expected) = expected_remote_ed25519_pub {
        if vk.as_bytes() != expected {
            bail!("remote Noise identity key does not match expected Host key");
        }
    }
    let sig_raw = identity_sig.ok_or_else(|| anyhow!("missing identity_sig in NoiseHandshakePayload"))?;
    let sig_arr: [u8; 64] = sig_raw
        .try_into()
        .map_err(|_| anyhow!("Ed25519 signature must be 64 bytes"))?;
    let sig = Signature::from_bytes(&sig_arr);

    let mut signed = Vec::with_capacity(SIG_PREFIX.len() + 32);
    signed.extend_from_slice(SIG_PREFIX);
    signed.extend_from_slice(remote_static_x25519_pub);
    vk.verify(&signed, &sig)
        .map_err(|_| anyhow!("invalid NoiseHandshakePayload identity_sig"))?;
    Ok(*vk.as_bytes())
}

fn write_varint(out: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        out.push(((v as u8) & 0x7f) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

fn read_varint(buf: &[u8], pos: &mut usize) -> Result<u64> {
    let mut result = 0u64;
    let mut shift = 0u32;
    loop {
        if *pos >= buf.len() {
            bail!("unexpected EOF reading protobuf varint");
        }
        let b = buf[*pos];
        *pos += 1;
        result |= u64::from(b & 0x7f) << shift;
        if b & 0x80 == 0 {
            return Ok(result);
        }
        shift += 7;
        if shift >= 64 {
            bail!("protobuf varint overflow");
        }
    }
}

fn skip_protobuf_field(buf: &[u8], pos: &mut usize, wire: u64) -> Result<()> {
    match wire {
        0 => {
            let _ = read_varint(buf, pos)?;
        }
        1 => {
            if *pos + 8 > buf.len() {
                bail!("truncated 64-bit protobuf field");
            }
            *pos += 8;
        }
        2 => {
            let len = read_varint(buf, pos)? as usize;
            if *pos + len > buf.len() {
                bail!("truncated length-delimited protobuf field");
            }
            *pos += len;
        }
        5 => {
            if *pos + 4 > buf.len() {
                bail!("truncated 32-bit protobuf field");
            }
            *pos += 4;
        }
        _ => bail!("unsupported protobuf wire type {wire}"),
    }
    Ok(())
}

// ── Noise Protocol Primitives ────────────────────────────────────────────────

fn noise_nonce(n: u64) -> [u8; 12] {
    let mut out = [0u8; 12];
    out[4..12].copy_from_slice(&n.to_le_bytes());
    out
}

fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = <HmacSha256 as HmacKeyInit>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    let res = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&res);
    out
}

fn noise_hkdf2(chaining_key: &[u8; 32], input_key_material: &[u8]) -> ([u8; 32], [u8; 32]) {
    let temp_key = hmac_sha256(chaining_key, input_key_material);
    let output1 = hmac_sha256(&temp_key, &[0x01]);
    let mut buf2 = [0u8; 33];
    buf2[..32].copy_from_slice(&output1);
    buf2[32] = 0x02;
    let output2 = hmac_sha256(&temp_key, &buf2);
    buf2.zeroize();
    (output1, output2)
}

#[derive(Zeroize, ZeroizeOnDrop)]
pub struct CipherState {
    key: Option<[u8; 32]>,
    nonce: u64,
}

impl CipherState {
    fn empty() -> Self {
        Self { key: None, nonce: 0 }
    }

    fn with_key(key: [u8; 32]) -> Self {
        Self {
            key: Some(key),
            nonce: 0,
        }
    }

    fn has_key(&self) -> bool {
        self.key.is_some()
    }

    pub fn encrypt_with_ad(&mut self, ad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
        let Some(ref k) = self.key else {
            return Ok(plaintext.to_vec());
        };
        if self.nonce > MAX_INTEROP_NONCE {
            bail!("Noise CipherState reached max interop nonce");
        }
        let cipher = ChaCha20Poly1305::new(&Key::from(*k));
        let n = noise_nonce(self.nonce);
        let ct = cipher
            .encrypt(
                &Nonce::from(n),
                Payload {
                    msg: plaintext,
                    aad: ad,
                },
            )
            .map_err(|_| anyhow!("ChaCha20Poly1305 encrypt failed"))?;
        self.nonce += 1;
        Ok(ct)
    }

    pub fn decrypt_with_ad(&mut self, ad: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>> {
        let Some(ref k) = self.key else {
            return Ok(ciphertext.to_vec());
        };
        if self.nonce > MAX_INTEROP_NONCE {
            bail!("Noise CipherState reached max interop nonce");
        }
        let cipher = ChaCha20Poly1305::new(&Key::from(*k));
        let n = noise_nonce(self.nonce);
        let pt = cipher
            .decrypt(
                &Nonce::from(n),
                Payload {
                    msg: ciphertext,
                    aad: ad,
                },
            )
            .map_err(|_| anyhow!("ChaCha20Poly1305 decrypt authentication failed"))?;
        self.nonce += 1;
        Ok(pt)
    }
}

struct SymmetricState {
    cs: CipherState,
    ck: [u8; 32],
    h: [u8; 32],
}

impl SymmetricState {
    fn new(protocol_name: &str) -> Self {
        let bytes = protocol_name.as_bytes();
        let mut h = [0u8; 32];
        if bytes.len() <= 32 {
            h[..bytes.len()].copy_from_slice(bytes);
        } else {
            let digest = Sha256::digest(bytes);
            h.copy_from_slice(&digest);
        }
        Self {
            cs: CipherState::empty(),
            ck: h,
            h,
        }
    }

    fn mix_key(&mut self, ikm: &[u8]) {
        let (ck, temp_k) = noise_hkdf2(&self.ck, ikm);
        self.ck = ck;
        self.cs = CipherState::with_key(temp_k);
    }

    fn mix_hash(&mut self, data: &[u8]) {
        let mut hasher = Sha256::new();
        hasher.update(self.h);
        hasher.update(data);
        let digest = hasher.finalize();
        self.h.copy_from_slice(&digest);
    }

    fn encrypt_and_hash(&mut self, plaintext: &[u8]) -> Result<Vec<u8>> {
        let ct = self.cs.encrypt_with_ad(&self.h, plaintext)?;
        self.mix_hash(&ct);
        Ok(ct)
    }

    fn decrypt_and_hash(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>> {
        let pt = self.cs.decrypt_with_ad(&self.h, ciphertext)?;
        self.mix_hash(ciphertext);
        Ok(pt)
    }

    fn split(self) -> (CipherState, CipherState) {
        let (k1, k2) = noise_hkdf2(&self.ck, &[]);
        (CipherState::with_key(k1), CipherState::with_key(k2))
    }
}

fn random_bytes_32() -> Result<[u8; 32]> {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).map_err(|e| anyhow!("getrandom failed: {e}"))?;
    Ok(b)
}

/// Completed Noise XX transport cipher pair (post-handshake).
pub struct NoiseTransport {
    encrypt_cs: CipherState,
    decrypt_cs: CipherState,
    remote_ed25519_pub: [u8; 32],
}

impl NoiseTransport {
    pub fn remote_public_key_bytes(&self) -> &[u8; 32] {
        &self.remote_ed25519_pub
    }

    pub fn remote_public_key_b64url(&self) -> String {
        encode_base64url(&self.remote_ed25519_pub)
    }

    /// Encrypt plaintext into one or more `u16_be(len) || ciphertext` Noise records.
    pub fn encrypt_framed(&mut self, plaintext: &[u8]) -> Result<Vec<u8>> {
        if plaintext.is_empty() {
            return Ok(Vec::new());
        }
        let mut out = Vec::with_capacity(plaintext.len() + 32);
        for chunk in plaintext.chunks(NOISE_MSG_MAX_PLAINTEXT_BYTES) {
            let ct = self.encrypt_cs.encrypt_with_ad(&[], chunk)?;
            let len = u16::try_from(ct.len()).map_err(|_| anyhow!("Noise ciphertext exceeds u16"))?;
            out.extend_from_slice(&len.to_be_bytes());
            out.extend_from_slice(&ct);
        }
        Ok(out)
    }

    /// Decrypt a single unframed Noise ciphertext record (payload after the `u16_be` length prefix).
    pub fn decrypt_record(&mut self, ciphertext: &[u8]) -> Result<Vec<u8>> {
        self.decrypt_cs.decrypt_with_ad(&[], ciphertext)
    }
}

/// Incremental `u16_be` length-prefixed Noise record framer (used for both handshake & transport).
/// Backed by `BytesMut` for O(1) amortized front-split instead of O(N) `Vec::drain`.
#[derive(Default)]
pub struct NoiseFrameDecoder {
    buf: BytesMut,
}

impl NoiseFrameDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, data: &[u8]) {
        self.buf.extend_from_slice(data);
    }

    pub fn next_record(&mut self) -> Option<Vec<u8>> {
        if self.buf.len() < 2 {
            return None;
        }
        let len = u16::from_be_bytes([self.buf[0], self.buf[1]]) as usize;
        if self.buf.len() < 2 + len {
            return None;
        }
        let _ = self.buf.split_to(2);
        Some(self.buf.split_to(len).to_vec())
    }
}

/// Prefix a raw handshake or transport Noise message with `u16_be` length.
pub fn frame_noise_message(msg: &[u8]) -> Result<Vec<u8>> {
    let len = u16::try_from(msg.len()).map_err(|_| anyhow!("Noise message exceeds 65535 bytes"))?;
    let mut out = Vec::with_capacity(2 + msg.len());
    out.extend_from_slice(&len.to_be_bytes());
    out.extend_from_slice(msg);
    Ok(out)
}

/// Stateful `Noise_XX_25519_ChaChaPoly_SHA256` handshake engine compatible with `@libp2p/noise`.
pub struct NoiseXxHandshake {
    initiator: bool,
    ss: SymmetricState,
    identity: SigningKey,
    expected_remote_ed25519: Option<[u8; 32]>,
    s: X25519StaticSecret,
    s_pub: [u8; 32],
    e: Option<X25519StaticSecret>,
    rs: Option<[u8; 32]>,
    re: Option<[u8; 32]>,
    remote_ed25519_pub: Option<[u8; 32]>,
}

impl NoiseXxHandshake {
    pub fn responder(identity: SigningKey, host_id: &str) -> Result<Self> {
        let s_raw = random_bytes_32()?;
        let prologue = format!("ramulus-relay-v2:{host_id}");
        Ok(Self::with_static_secret(
            false,
            identity,
            prologue.as_bytes(),
            s_raw,
            None,
        ))
    }

    pub fn initiator(identity: SigningKey, host_id: &str, expected_host_pub: Option<[u8; 32]>) -> Result<Self> {
        let s_raw = random_bytes_32()?;
        let prologue = format!("ramulus-relay-v2:{host_id}");
        Ok(Self::with_static_secret(
            true,
            identity,
            prologue.as_bytes(),
            s_raw,
            expected_host_pub,
        ))
    }

    /// Deterministic constructor for cross-language golden vector verification.
    pub fn with_static_secret(
        initiator: bool,
        identity: SigningKey,
        prologue: &[u8],
        static_secret_bytes: [u8; 32],
        expected_remote_ed25519: Option<[u8; 32]>,
    ) -> Self {
        let mut ss = SymmetricState::new(NOISE_PROTOCOL_NAME);
        ss.mix_hash(prologue);
        let s = X25519StaticSecret::from(static_secret_bytes);
        let s_pub = X25519PublicKey::from(&s).to_bytes();
        Self {
            initiator,
            ss,
            identity,
            expected_remote_ed25519,
            s,
            s_pub,
            e: None,
            rs: None,
            re: None,
            remote_ed25519_pub: None,
        }
    }

    fn dh(secret: &X25519StaticSecret, remote_pub: &[u8; 32]) -> [u8; 32] {
        secret.diffie_hellman(&X25519PublicKey::from(*remote_pub)).to_bytes()
    }

    /// Stage 0 (Initiator -> Responder): `-> e` (with empty payload).
    pub fn write_message_a(&mut self, ephemeral_override: Option<[u8; 32]>) -> Result<Vec<u8>> {
        if !self.initiator {
            bail!("write_message_a requires initiator role");
        }
        let e_raw = match ephemeral_override {
            Some(v) => v,
            None => random_bytes_32()?,
        };
        let e = X25519StaticSecret::from(e_raw);
        let e_pub = X25519PublicKey::from(&e).to_bytes();
        self.ss.mix_hash(&e_pub);
        self.e = Some(e);
        let enc_payload = self.ss.encrypt_and_hash(&[])?;
        let mut msg = Vec::with_capacity(32 + enc_payload.len());
        msg.extend_from_slice(&e_pub);
        msg.extend_from_slice(&enc_payload);
        Ok(msg)
    }

    /// Stage 0 (Responder reads Initiator's message A): `-> e`.
    pub fn read_message_a(&mut self, message: &[u8]) -> Result<()> {
        if self.initiator {
            bail!("read_message_a requires responder role");
        }
        if message.len() < 32 {
            bail!("Noise message A too short");
        }
        let mut re = [0u8; 32];
        re.copy_from_slice(&message[..32]);
        self.ss.mix_hash(&re);
        self.re = Some(re);
        let _ = self.ss.decrypt_and_hash(&message[32..])?;
        Ok(())
    }

    /// Stage 1 (Responder -> Initiator): `<- e, ee, s, es` + signed libp2p payload.
    pub fn write_message_b(&mut self, ephemeral_override: Option<[u8; 32]>) -> Result<Vec<u8>> {
        if self.initiator {
            bail!("write_message_b requires responder role");
        }
        let re = self.re.ok_or_else(|| anyhow!("missing remote ephemeral key"))?;
        let e_raw = match ephemeral_override {
            Some(v) => v,
            None => random_bytes_32()?,
        };
        let e = X25519StaticSecret::from(e_raw);
        let e_pub = X25519PublicKey::from(&e).to_bytes();
        self.ss.mix_hash(&e_pub);
        // ee
        let ee = Self::dh(&e, &re);
        self.ss.mix_key(&ee);
        // s
        let enc_s = self.ss.encrypt_and_hash(&self.s_pub)?;
        // es (responder: dh(s, re))
        let es = Self::dh(&self.s, &re);
        self.ss.mix_key(&es);
        self.e = Some(e);

        let payload = encode_handshake_payload(&self.identity, &self.s_pub);
        let enc_payload = self.ss.encrypt_and_hash(&payload)?;

        let mut msg = Vec::with_capacity(32 + enc_s.len() + enc_payload.len());
        msg.extend_from_slice(&e_pub);
        msg.extend_from_slice(&enc_s);
        msg.extend_from_slice(&enc_payload);
        Ok(msg)
    }

    /// Stage 1 (Initiator reads Responder's message B): `<- e, ee, s, es`.
    pub fn read_message_b(&mut self, message: &[u8]) -> Result<[u8; 32]> {
        if !self.initiator {
            bail!("read_message_b requires initiator role");
        }
        let e = self
            .e
            .as_ref()
            .ok_or_else(|| anyhow!("missing initiator ephemeral key"))?;
        if message.len() < 32 {
            bail!("Noise message B too short");
        }
        let mut re = [0u8; 32];
        re.copy_from_slice(&message[..32]);
        self.ss.mix_hash(&re);
        self.re = Some(re);
        // ee
        let ee = Self::dh(e, &re);
        self.ss.mix_key(&ee);
        // s
        let s_len = 32 + if self.ss.cs.has_key() { NOISE_TAG_BYTES } else { 0 };
        if message.len() < 32 + s_len {
            bail!("Noise message B truncated static key");
        }
        let rs_vec = self.ss.decrypt_and_hash(&message[32..32 + s_len])?;
        let rs: [u8; 32] = rs_vec
            .try_into()
            .map_err(|_| anyhow!("invalid remote static key length"))?;
        self.rs = Some(rs);
        // es (initiator: dh(e, rs))
        let es = Self::dh(e, &rs);
        self.ss.mix_key(&es);

        let payload = self.ss.decrypt_and_hash(&message[32 + s_len..])?;
        let remote_id = decode_handshake_payload(&payload, &rs, self.expected_remote_ed25519.as_ref())?;
        self.remote_ed25519_pub = Some(remote_id);
        Ok(remote_id)
    }

    /// Stage 2 (Initiator -> Responder): `-> s, se` + signed libp2p payload, then split into transport.
    pub fn write_message_c_and_finish(mut self) -> Result<(Vec<u8>, NoiseTransport)> {
        if !self.initiator {
            bail!("write_message_c requires initiator role");
        }
        let re = self.re.ok_or_else(|| anyhow!("missing remote ephemeral key"))?;
        let remote_id = self
            .remote_ed25519_pub
            .ok_or_else(|| anyhow!("remote identity not verified yet"))?;
        // s
        let enc_s = self.ss.encrypt_and_hash(&self.s_pub)?;
        // se (initiator: dh(s, re))
        let se = Self::dh(&self.s, &re);
        self.ss.mix_key(&se);

        let payload = encode_handshake_payload(&self.identity, &self.s_pub);
        let enc_payload = self.ss.encrypt_and_hash(&payload)?;

        let mut msg = Vec::with_capacity(enc_s.len() + enc_payload.len());
        msg.extend_from_slice(&enc_s);
        msg.extend_from_slice(&enc_payload);

        let (cs1, cs2) = self.ss.split();
        Ok((
            msg,
            NoiseTransport {
                encrypt_cs: cs1,
                decrypt_cs: cs2,
                remote_ed25519_pub: remote_id,
            },
        ))
    }

    /// Stage 2 (Responder reads Initiator's message C): `-> s, se`, then split into transport.
    pub fn read_message_c_and_finish(mut self, message: &[u8]) -> Result<NoiseTransport> {
        if self.initiator {
            bail!("read_message_c requires responder role");
        }
        let e = self
            .e
            .as_ref()
            .ok_or_else(|| anyhow!("missing responder ephemeral key"))?;
        let s_len = 32 + if self.ss.cs.has_key() { NOISE_TAG_BYTES } else { 0 };
        if message.len() < s_len {
            bail!("Noise message C truncated static key");
        }
        let rs_vec = self.ss.decrypt_and_hash(&message[..s_len])?;
        let rs: [u8; 32] = rs_vec
            .try_into()
            .map_err(|_| anyhow!("invalid remote static key length"))?;
        self.rs = Some(rs);
        // se (responder: dh(e, rs))
        let se = Self::dh(e, &rs);
        self.ss.mix_key(&se);

        let payload = self.ss.decrypt_and_hash(&message[s_len..])?;
        let remote_id = decode_handshake_payload(&payload, &rs, self.expected_remote_ed25519.as_ref())?;

        let (cs1, cs2) = self.ss.split();
        Ok(NoiseTransport {
            // Responder encrypts with cs2 and decrypts with cs1 (matching @libp2p/noise!)
            encrypt_cs: cs2,
            decrypt_cs: cs1,
            remote_ed25519_pub: remote_id,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn noise_xx_roundtrip_and_golden_deterministic_vectors() {
        let host_id_key = SigningKey::from_bytes(&[0x11; 32]);
        let dev_id_key = SigningKey::from_bytes(&[0x22; 32]);
        let host_pub = *host_id_key.verifying_key().as_bytes();
        let dev_pub = *dev_id_key.verifying_key().as_bytes();

        let prologue = b"ramulus-relay-v2:host-golden-1";
        let mut init = NoiseXxHandshake::with_static_secret(true, dev_id_key, prologue, [0x33; 32], Some(host_pub));
        let mut resp = NoiseXxHandshake::with_static_secret(false, host_id_key, prologue, [0x44; 32], None);

        let msg_a = init.write_message_a(Some([0x55; 32])).unwrap();
        resp.read_message_a(&msg_a).unwrap();

        let msg_b = resp.write_message_b(Some([0x66; 32])).unwrap();
        let verified_host = init.read_message_b(&msg_b).unwrap();
        assert_eq!(verified_host, host_pub);

        let (msg_c, mut init_tx) = init.write_message_c_and_finish().unwrap();
        let mut resp_tx = resp.read_message_c_and_finish(&msg_c).unwrap();
        assert_eq!(resp_tx.remote_public_key_bytes(), &dev_pub);

        // Framed transport encrypt/decrypt in both directions
        let c2s = init_tx.encrypt_framed(b"hello host from device").unwrap();
        let mut dec = NoiseFrameDecoder::new();
        dec.push(&c2s);
        let rec = dec.next_record().unwrap();
        assert_eq!(resp_tx.decrypt_record(&rec).unwrap(), b"hello host from device");

        let s2c = resp_tx.encrypt_framed(b"hello device from host").unwrap();
        dec.push(&s2c);
        let rec2 = dec.next_record().unwrap();
        assert_eq!(init_tx.decrypt_record(&rec2).unwrap(), b"hello device from host");
    }

    #[test]
    fn host_challenge_auth_roundtrip() {
        let key = SigningKey::from_bytes(&[0x77; 32]);
        let msg = sign_relay_host_challenge(&key, "host-abc", "nonce_0123456789abcdef");
        let pub_b64 = verify_relay_host_auth("host-abc", "nonce_0123456789abcdef", &msg).unwrap();
        assert_eq!(pub_b64, relay_public_key_b64url(&key));
        assert!(verify_relay_host_auth("host-wrong", "nonce_0123456789abcdef", &msg).is_none());
    }

    /// Exports deterministic Rust golden vectors (checked against `@libp2p/noise` + `@ramulus/relay-transport`
    /// in `packages/relay-transport/src/rust-golden-parity.test.ts`).
    #[test]
    fn export_golden_vectors_match_js_relay_transport() {
        use crate::mux::{encode_inline_payload, encode_mux_frame, encode_session_frame, MuxFrameType};
        use serde_json::json;

        let host_seed = [0x11u8; 32];
        let dev_seed = [0x22u8; 32];
        let host_key = SigningKey::from_bytes(&host_seed);
        let dev_key = SigningKey::from_bytes(&dev_seed);
        let host_pub = *host_key.verifying_key().as_bytes();
        let dev_pub = *dev_key.verifying_key().as_bytes();

        let mut host_raw64 = [0u8; 64];
        host_raw64[..32].copy_from_slice(&host_seed);
        host_raw64[32..].copy_from_slice(&host_pub);
        let mut dev_raw64 = [0u8; 64];
        dev_raw64[..32].copy_from_slice(&dev_seed);
        dev_raw64[32..].copy_from_slice(&dev_pub);

        let host_id = "host-golden-1";
        let prologue = format!("ramulus-relay-v2:{host_id}");
        let auth_nonce = concat!("golden", "_nonce_", "0123456789");
        let auth_reply = sign_relay_host_challenge(&host_key, host_id, auth_nonce);

        let mut init =
            NoiseXxHandshake::with_static_secret(true, dev_key, prologue.as_bytes(), [0x33; 32], Some(host_pub));
        let mut resp = NoiseXxHandshake::with_static_secret(false, host_key, prologue.as_bytes(), [0x44; 32], None);

        let msg_a = init.write_message_a(Some([0x55; 32])).unwrap();
        resp.read_message_a(&msg_a).unwrap();
        let msg_b = resp.write_message_b(Some([0x66; 32])).unwrap();
        assert_eq!(init.read_message_b(&msg_b).unwrap(), host_pub);
        let (msg_c, mut init_tx) = init.write_message_c_and_finish().unwrap();
        let mut resp_tx = resp.read_message_c_and_finish(&msg_c).unwrap();

        let mux_inline_body = encode_inline_payload(
            &json!({ "status": 200, "statusText": "OK", "headers": [["content-type", "application/json"]] }),
            br#"{"rust":true}"#,
        )
        .unwrap();
        let mux_frame = encode_mux_frame(1, MuxFrameType::Inline, &mux_inline_body).unwrap();
        let c2s_framed = init_tx.encrypt_framed(&mux_frame).unwrap();
        let s2c_framed = resp_tx.encrypt_framed(&mux_frame).unwrap();
        let session_frame = encode_session_frame(7, &s2c_framed).unwrap();

        let golden = json!({
            "hostId": host_id,
            "hostPrivateKeyB64": encode_base64url(&host_raw64),
            "hostPublicKeyB64": encode_base64url(&host_pub),
            "devPrivateKeyB64": encode_base64url(&dev_raw64),
            "devPublicKeyB64": encode_base64url(&dev_pub),
            "authNonce": auth_nonce,
            "authReply": auth_reply,
            "initStaticHex": "33".repeat(32),
            "respStaticHex": "44".repeat(32),
            "initEphemeralHex": "55".repeat(32),
            "respEphemeralHex": "66".repeat(32),
            "msgAHex": hex_lower(&msg_a),
            "msgBHex": hex_lower(&msg_b),
            "msgCHex": hex_lower(&msg_c),
            "muxFrameHex": hex_lower(&mux_frame),
            "c2sFramedHex": hex_lower(&c2s_framed),
            "s2cFramedHex": hex_lower(&s2c_framed),
            "sessionFrameHex": hex_lower(&session_frame),
        });
        if std::env::var_os("PRINT_GOLDEN").is_some() {
            println!("GOLDEN_JSON={golden}");
        }
        assert_eq!(msg_a.len(), 32);
        assert!(msg_b.len() > 150);
        assert!(msg_c.len() > 120);
    }

    fn hex_lower(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }
}
