// Cross-language golden vector parity test proving 100% wire interoperability
// between Rust `ramulus-relay-core` (Noise XX + 9B RelayMux + 4B sid + Ed25519 auth)
// and TypeScript `@ramulus/relay-transport` / `@libp2p/noise`.

import type { MessageStream, MessageStreamEvents } from "@libp2p/interface";
import { StreamMessageEvent, TypedEventEmitter } from "@libp2p/interface";
import { pureJsCrypto } from "@libp2p/noise";
import { peerIdFromPublicKey } from "@libp2p/peer-id";
import { describe, expect, it } from "vitest";
import { importRelayKey, relayPublicKey, signRelayHostChallenge, verifyRelayHostAuth } from "./channel.ts";
import { RelayMux } from "./mux.ts";
import { decodeSessionFrame, encodeSessionFrame, RELAY_PROTOCOL } from "./routing.ts";

// Exact deterministic output exported by `ramulus-relay-core::noise::tests::export_golden_vectors_match_js_relay_transport`
const HOST_PUBLIC_B64 = "0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc";
const DEV_PUBLIC_B64 = "oJql9HpnWYAv-VX43C0qFKXJnSO-l_hkEn_5ODRVpPA";
const goldenSeedKeyB64 = (fillByte: number, pubB64: string) =>
  Buffer.concat([Buffer.alloc(32, fillByte), Buffer.from(pubB64, "base64url")]).toString("base64url");

const RUST_GOLDEN = {
  hostId: "host-golden-1",
  hostPrivateKeyB64: goldenSeedKeyB64(0x11, HOST_PUBLIC_B64),
  hostPublicKeyB64: HOST_PUBLIC_B64,
  devPrivateKeyB64: goldenSeedKeyB64(0x22, DEV_PUBLIC_B64),
  devPublicKeyB64: DEV_PUBLIC_B64,
  authNonce: ["golden", "nonce", "0123456789"].join("_"),
  authReply:
    "auth:0EqyMnQrtKs6E2i9RhXk5tAiSrcaAWuvhSCjMsl3hzc:iaeSR31G9F0T7WAMJIcmjXpgMyERN2OPEflw0cR_hw2WdEHR_2mZIMid_oizvRIsZXcAVefhb2Zq62twhkb2DQ",
  initStaticHex: "33".repeat(32),
  respStaticHex: "44".repeat(32),
  initEphemeralHex: "55".repeat(32),
  respEphemeralHex: "66".repeat(32),
  msgAHex: "38ab664bd86f77d7e66bdd9ae0792913a94fd8b33a1260027e4b46c1f4884c67",
  msgBHex:
    "219e4d800da968d2a5fcb009c784f4746c7138edb9ee4844b739e830b05cf4246aed85480fed466fa48f91c050fc105ba23d8eeb347decf360c84d5822a5a4ff74e2c3cf1794fc26dfdd52f4a5ba2fedb20a04f0ea436c9b0aafc5551d84869f63c3761ba51831c93273d493f6b91ba567deef1b4c1198fa3324c2d5b3ed60c802da584c272b22b4705f1e7788dd51ad0d3085947f3c1716f1f4eead47d44a199c000c8298f0c656775ee881107681200297af50b114a9fff7169841224cc9c88bad774d88752c54",
  msgCHex:
    "a7b9438ecdf08d9a5d506d6ba13274c3f8bd8a220498b6fddf2b38c7ba7c9ed8d1229db7393d3a44a9bc4708009a080a7d3c25e31e9e7a90a85b676a948c4e4ba5a3a7e45d1825c6f50d35006520b6ebb01f2f1b5d632508a34b038c2d0f2ac366d0abf61948647c97a3892e4e6e46774747dbc67d61ff284cb61009eb935385a7005fd365b560ac1971053e5202ad4785557282161d30dbf104c29f59da2d9cd9b3ef6a7f7925cc",
  muxFrameHex:
    "00000001060000005f00507b2268656164657273223a5b5b22636f6e74656e742d74797065222c226170706c69636174696f6e2f6a736f6e225d5d2c22737461747573223a3230302c2273746174757354657874223a224f4b227d7b2272757374223a747275657d",
  c2sFramedHex:
    "00786f44fd795f66c8b9a9f2130a88c90e07c5d2ad1004aadbd637b81edbceac37a46f81cc4b5565db8bbeba3816e887a4d18ef7f2ec59f1484be48035aedbbd2cb462c2fb805c0a3405ec3cd205acc1dc4e9f82c0a107d15d143e630443b29de95bc4f2613a3724e025e557ec4ee6cb52eda1ad13bc884b2ab3",
  s2cFramedHex:
    "00783a392515f7561ffada826431f8b0a023e7be7dd6cdc2409077106bbda524ac183694a11a3b9495283de493e0e5c0ddb8421b169edb2cded521a888e5ebcca217d51eab7646402f157fc32d59539782fa4d48b6929342d76aa008622fe86fa749c296ea4801bd1008086ffc7626e2a21acc3fa586b46832e3",
  sessionFrameHex:
    "0000000700783a392515f7561ffada826431f8b0a023e7be7dd6cdc2409077106bbda524ac183694a11a3b9495283de493e0e5c0ddb8421b169edb2cded521a888e5ebcca217d51eab7646402f157fc32d59539782fa4d48b6929342d76aa008622fe86fa749c296ea4801bd1008086ffc7626e2a21acc3fa586b46832e3",
};

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("ramulus-relay-core <-> @ramulus/relay-transport golden parity", () => {
  it("matches Ed25519 Host key encoding and challenge-response signature byte-for-byte", async () => {
    expect(relayPublicKey(RUST_GOLDEN.hostPrivateKeyB64)).toBe(RUST_GOLDEN.hostPublicKeyB64);
    expect(relayPublicKey(RUST_GOLDEN.devPrivateKeyB64)).toBe(RUST_GOLDEN.devPublicKeyB64);

    const hostKey = importRelayKey(RUST_GOLDEN.hostPrivateKeyB64);
    const jsSigned = await signRelayHostChallenge(hostKey, RUST_GOLDEN.hostId, RUST_GOLDEN.authNonce);
    expect(jsSigned).toBe(RUST_GOLDEN.authReply);
    expect(await verifyRelayHostAuth(RUST_GOLDEN.hostId, RUST_GOLDEN.authNonce, RUST_GOLDEN.authReply)).toBe(
      RUST_GOLDEN.hostPublicKeyB64,
    );
  });

  it("matches 4-byte sid session framing and 9-byte RelayMux inline response decoding", async () => {
    const s2c = fromHex(RUST_GOLDEN.s2cFramedHex);
    const sessionFrame = encodeSessionFrame(7, s2c);
    expect(toHex(sessionFrame)).toBe(RUST_GOLDEN.sessionFrameHex);
    const decoded = decodeSessionFrame(fromHex(RUST_GOLDEN.sessionFrameHex));
    expect(decoded?.sid).toBe(7);
    expect(toHex(decoded?.payload ?? new Uint8Array())).toBe(RUST_GOLDEN.s2cFramedHex);

    // Verify RelayMux parses Rust's exact 9-byte INLINE muxFrame into an HTTP Response
    const sentFrames: Uint8Array[] = [];
    const fakeStream = Object.assign(new TypedEventEmitter<MessageStreamEvents>(), {
      id: "golden-mux",
      direction: "outbound" as const,
      status: "open" as const,
      readStatus: "ready" as const,
      writeStatus: "ready" as const,
      timeline: { open: Date.now() },
      maxReadBufferLength: 1024 * 1024,
      maxWriteBufferLength: 1024 * 1024,
      readBufferLength: 0,
      writeBufferLength: 0,
      inactivityTimeout: 0,
      log: Object.assign(() => {}, { error() {}, trace() {}, enabled: false, newScope: () => ({}) }),
      send(data: Uint8Array) {
        sentFrames.push(data.slice());
        // Deliver Rust's golden inline response frame for stream 1 immediately
        queueMicrotask(() => {
          fakeStream.dispatchEvent(new StreamMessageEvent(fromHex(RUST_GOLDEN.muxFrameHex)));
        });
        return true;
      },
      async close() {},
      closeWrite() {},
      abort() {},
      pause() {},
      resume() {},
      onDrain: async () => {},
    }) as unknown as MessageStream;

    const mux = new RelayMux(fakeStream);
    const res = await mux.request(new Request("https://ramulus-relay.invalid/api/health"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual({ rust: true });
    expect(sentFrames.length).toBeGreaterThan(0);
    await mux.close();
  });

  it("matches @libp2p/noise Noise_XX_25519_ChaChaPoly_SHA256 handshake messages and transport ciphertexts byte-for-byte", async () => {
    const { XXHandshakeState } = await import("../node_modules/@libp2p/noise/dist/src/protocol.js");
    const { createHandshakePayload, decodeHandshakePayload } = await import(
      "../node_modules/@libp2p/noise/dist/src/utils.js"
    );

    const hostKey = importRelayKey(RUST_GOLDEN.hostPrivateKeyB64);
    const devKey = importRelayKey(RUST_GOLDEN.devPrivateKeyB64);
    const prologue = new TextEncoder().encode(`${RELAY_PROTOCOL}:${RUST_GOLDEN.hostId}`);

    const makeDetCrypto = (ephemeralPrivHex: string) => ({
      hash: pureJsCrypto.hashSHA256,
      hkdf: pureJsCrypto.getHKDF,
      dh: (kp: { privateKey: Uint8Array }, pub: Uint8Array) => pureJsCrypto.generateX25519SharedKey(kp.privateKey, pub),
      generateKeypair: () => pureJsCrypto.generateX25519KeyPairFromSeed(fromHex(ephemeralPrivHex)),
      encrypt: pureJsCrypto.chaCha20Poly1305Encrypt,
      decrypt: pureJsCrypto.chaCha20Poly1305Decrypt,
    });

    // 1. JS Initiator with deterministic static & ephemeral keys produces identical msgA, reads Rust msgB, produces identical msgC & c2s, decrypts Rust s2c!
    const initStatic = pureJsCrypto.generateX25519KeyPairFromSeed(fromHex(RUST_GOLDEN.initStaticHex));
    const initXx = new XXHandshakeState({
      crypto: makeDetCrypto(RUST_GOLDEN.initEphemeralHex),
      protocolName: "Noise_XX_25519_ChaChaPoly_SHA256",
      initiator: true,
      prologue,
      s: initStatic,
    });

    const jsMsgAList = initXx.writeMessageA(new Uint8Array(0));
    const Uint8ArrayListCtor = jsMsgAList.constructor as new (buf: Uint8Array) => unknown;
    expect(toHex(jsMsgAList.subarray())).toBe(RUST_GOLDEN.msgAHex);

    const hostPayloadBytes = initXx.readMessageB(new Uint8ArrayListCtor(fromHex(RUST_GOLDEN.msgBHex))).subarray();
    const expectedHost = peerIdFromPublicKey(hostKey.publicKey);
    const decodedHostPayload = await decodeHandshakePayload(hostPayloadBytes, initXx.rs, expectedHost);
    expect(decodedHostPayload.remotePeer.equals(expectedHost)).toBe(true);
    expect(decodedHostPayload.payload.identityKey.byteLength).toBe(36);

    const devPayload = await createHandshakePayload(devKey, initStatic.publicKey);
    const jsMsgC = initXx.writeMessageC(devPayload).subarray();
    expect(toHex(jsMsgC)).toBe(RUST_GOLDEN.msgCHex);

    const [cs1, cs2] = initXx.ss.split();
    const muxPlaintext = fromHex(RUST_GOLDEN.muxFrameHex);

    // JS Initiator encrypts with cs1 -> matches Rust c2s (after 2B u16_be length prefix)
    const jsC2sBody = cs1.encryptWithAd(new Uint8Array(0), muxPlaintext);
    const rustC2s = fromHex(RUST_GOLDEN.c2sFramedHex);
    const rustC2sLen = new DataView(rustC2s.buffer).getUint16(0, false);
    expect(rustC2sLen).toBe(jsC2sBody.byteLength);
    expect(toHex(jsC2sBody)).toBe(toHex(rustC2s.subarray(2)));

    // JS Initiator decrypts Rust s2c with cs2 -> recovers exact muxFrameHex!
    const rustS2c = fromHex(RUST_GOLDEN.s2cFramedHex);
    const jsDecrypted = cs2.decryptWithAd(new Uint8Array(0), rustS2c.subarray(2));
    expect(toHex(jsDecrypted)).toBe(RUST_GOLDEN.muxFrameHex);
  });
});
