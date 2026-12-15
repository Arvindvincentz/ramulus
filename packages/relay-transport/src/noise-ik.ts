// 0-RTT Noise_IK_25519_ChaChaPoly_SHA256 implementation over `ramulus-relay-v2` opaque frames.
// When the Device already holds the Host's Ed25519-signed static X25519 key (from HostProof or pairing),
// Message 1 (`-> e, es, s, ss`) encrypts the Device's identity proof AND optional 0-RTT idempotent HTTP
// mux frame immediately upon WebSocket open, cutting 1 full end-to-end RTT from Relay cold start.
// Older Hosts/Clients transparently fall back to Noise_XX because Noise_IK frames begin with the
// 4-byte magic `[0xff, 0xff, 0x03, 0x01]` which cannot collide with a valid libp2p Noise_XX Message A.

import { publicKeyFromRaw } from "@libp2p/crypto/keys";
import type {
  Ed25519PrivateKey,
  EventHandler,
  Logger,
  MessageStream,
  MessageStreamEvents,
  MessageStreamTimeline,
} from "@libp2p/interface";
import { StreamCloseEvent, StreamMessageEvent, TypedEventEmitter } from "@libp2p/interface";
import { pureJsCrypto as defaultCrypto } from "@libp2p/noise";

export const NOISE_IK_MAGIC = new Uint8Array([0xff, 0xff, 0x03, 0x01]);
const NOISE_IK_PROTOCOL_NAME = new TextEncoder().encode("Noise_IK_25519_ChaChaPoly_SHA256");
const NOISE_IK_MAX_PLAINTEXT = 65_535 - 16;
const EMPTY_AD = new Uint8Array(0);
const textEncoder = new TextEncoder();

const quiet: Logger = Object.assign(() => {}, {
  error() {},
  trace() {},
  enabled: false,
  newScope: () => quiet,
});

function encodeBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function decodeBase64Url(value: string, expectedBytes: number): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length !== Math.ceil((expectedBytes * 8) / 6)) {
    throw new TypeError("Invalid Noise IK key encoding");
  }
  const decoded = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  if (decoded.length !== expectedBytes || encodeBase64Url(decoded) !== value) {
    throw new TypeError("Invalid Noise IK key encoding");
  }
  return decoded;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function uint64LeNonce(n: number): Uint8Array<ArrayBuffer> {
  const nonce = new Uint8Array(12);
  const view = new DataView(nonce.buffer);
  const lo = n >>> 0;
  const hi = Math.floor(n / 0x1_0000_0000) >>> 0;
  view.setUint32(4, lo, true);
  view.setUint32(8, hi, true);
  return nonce;
}

function frameRecord(payload: Uint8Array): Uint8Array<ArrayBuffer> {
  if (payload.byteLength > 0xffff) throw new RangeError("Noise IK record exceeds 65535 bytes");
  const out = new Uint8Array(2 + payload.byteLength);
  new DataView(out.buffer).setUint16(0, payload.byteLength, false);
  out.set(payload, 2);
  return out;
}

class CipherState {
  private key: Uint8Array | null = null;
  private nonce = 0;

  initializeKey(key: Uint8Array | null): void {
    this.key = key;
    this.nonce = 0;
  }

  hasKey(): boolean {
    return this.key !== null;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array<ArrayBuffer> {
    if (!this.key) return new Uint8Array(plaintext);
    if (this.nonce >= Number.MAX_SAFE_INTEGER) throw new Error("Noise IK nonce exhausted");
    const n = this.nonce++;
    const ct = defaultCrypto.chaCha20Poly1305Encrypt(plaintext, uint64LeNonce(n), ad, this.key);
    if (ct instanceof Uint8Array) {
      return ct.buffer instanceof ArrayBuffer ? (ct as Uint8Array<ArrayBuffer>) : new Uint8Array(ct);
    }
    return new Uint8Array(ct.subarray());
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array<ArrayBuffer> {
    if (!this.key) return new Uint8Array(ciphertext);
    if (this.nonce >= Number.MAX_SAFE_INTEGER) throw new Error("Noise IK nonce exhausted");
    const n = this.nonce++;
    const pt = defaultCrypto.chaCha20Poly1305Decrypt(ciphertext, uint64LeNonce(n), ad, this.key);
    if (!pt) throw new Error("Noise IK authentication failed");
    if (pt instanceof Uint8Array) {
      return pt.buffer instanceof ArrayBuffer ? (pt as Uint8Array<ArrayBuffer>) : new Uint8Array(pt);
    }
    return new Uint8Array(pt.subarray());
  }
}

class SymmetricState {
  readonly cs = new CipherState();
  ck: Uint8Array;
  h: Uint8Array;

  constructor(protocolName: Uint8Array, prologue: Uint8Array) {
    if (protocolName.byteLength <= 32) {
      this.h = new Uint8Array(32);
      this.h.set(protocolName);
    } else {
      this.h = defaultCrypto.hashSHA256(protocolName);
    }
    this.ck = new Uint8Array(this.h);
    this.mixHash(prologue);
  }

  mixKey(ikm: Uint8Array): void {
    const [ck, tempK] = defaultCrypto.getHKDF(this.ck, ikm);
    this.ck = ck;
    this.cs.initializeKey(tempK);
  }

  mixHash(data: Uint8Array): void {
    this.h = defaultCrypto.hashSHA256(concatBytes(this.h, data));
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array<ArrayBuffer> {
    const ct = this.cs.encryptWithAd(this.h, plaintext);
    this.mixHash(ct);
    return ct;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array<ArrayBuffer> {
    const pt = this.cs.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return pt;
  }

  split(): [CipherState, CipherState] {
    const [k1, k2] = defaultCrypto.getHKDF(this.ck, EMPTY_AD);
    const c1 = new CipherState();
    const c2 = new CipherState();
    c1.initializeKey(k1);
    c2.initializeKey(k2);
    return [c1, c2];
  }
}

/** Deterministically derives the Host's static X25519 keypair from its Ed25519 Relay key seed. */
export function deriveHostStaticX25519Key(hostKey: Ed25519PrivateKey): {
  publicKey: Uint8Array<ArrayBuffer>;
  privateKey: Uint8Array<ArrayBuffer>;
  publicKeyB64: string;
} {
  const seed = hostKey.raw.subarray(0, 32);
  const derivedSeed = defaultCrypto.hashSHA256(concatBytes(textEncoder.encode("ramulus-noise-ik-x25519-v1:"), seed));
  const kp = defaultCrypto.generateX25519KeyPairFromSeed(derivedSeed);
  const publicKey = new Uint8Array(kp.publicKey);
  const privateKey = new Uint8Array(kp.privateKey);
  return { publicKey, privateKey, publicKeyB64: encodeBase64Url(publicKey) };
}

function noiseIkKeyAnnouncementPayload(hostId: string, x25519PubB64: string): Uint8Array<ArrayBuffer> {
  return textEncoder.encode(`ramulus-noise-ik-key-v1:${hostId}:${x25519PubB64}`);
}

/** Signs the Host's static X25519 public key with its pinned Ed25519 Relay key for HostProof/invite advertisement. */
export async function signNoiseIkAdvertisement(
  hostKey: Ed25519PrivateKey,
  hostId: string,
): Promise<{ noiseIkKey: string; noiseIkSig: string }> {
  const { publicKeyB64 } = deriveHostStaticX25519Key(hostKey);
  const sig = await hostKey.sign(noiseIkKeyAnnouncementPayload(hostId, publicKeyB64));
  return { noiseIkKey: publicKeyB64, noiseIkSig: encodeBase64Url(sig) };
}

/** Verifies that `noiseIkKey` was signed by the pinned Ed25519 `hostPublicKey` for `hostId`. */
export async function verifyNoiseIkAdvertisement(
  hostPublicKeyB64: string,
  hostId: string,
  noiseIkKey: string,
  noiseIkSig: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const rawHostPub = decodeBase64Url(hostPublicKeyB64, 32);
    const rawX25519 = decodeBase64Url(noiseIkKey, 32);
    const rawSig = decodeBase64Url(noiseIkSig, 64);
    const key = publicKeyFromRaw(rawHostPub);
    if (key.type !== "Ed25519") return null;
    const valid = await key.verify(noiseIkKeyAnnouncementPayload(hostId, noiseIkKey), rawSig);
    return valid ? rawX25519 : null;
  } catch {
    return null;
  }
}

function deviceBindingPayload(hostId: string, staticX25519Pub: Uint8Array): Uint8Array<ArrayBuffer> {
  return concatBytes(textEncoder.encode(`ramulus-ik-dev-v1:${hostId}:`), staticX25519Pub);
}

/** Checks whether the first 4 bytes of an inbound stream match the Noise IK magic prefix. */
export function hasNoiseIkMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === NOISE_IK_MAGIC[0] &&
    bytes[1] === NOISE_IK_MAGIC[1] &&
    bytes[2] === NOISE_IK_MAGIC[2] &&
    bytes[3] === NOISE_IK_MAGIC[3]
  );
}

class CarrierFrameReader {
  private buf = new Uint8Array(0);
  private readonly stream: MessageStream;
  private closed = false;
  private closeErr: Error | null = null;
  private waiter: { resolve: () => void; reject: (err: Error) => void } | null = null;

  constructor(stream: MessageStream, initialBytes?: Uint8Array) {
    this.stream = stream;
    if (initialBytes && initialBytes.byteLength > 0) {
      this.buf = new Uint8Array(initialBytes);
    }
    stream.addEventListener("message", this.onMessage);
    stream.addEventListener("close", this.onClose);
    if (stream.status !== "open") {
      this.closed = true;
      this.closeErr = new Error("Noise IK carrier closed");
    }
  }

  private onMessage = (event: StreamMessageEvent) => {
    const chunk = event.data.subarray();
    if (chunk.byteLength === 0) return;
    if (this.buf.byteLength === 0) {
      this.buf = new Uint8Array(chunk);
    } else {
      this.buf = concatBytes(this.buf, chunk);
    }
    const w = this.waiter;
    if (w) {
      this.waiter = null;
      w.resolve();
    }
  };

  private onClose = (event: StreamCloseEvent) => {
    this.closed = true;
    this.closeErr = event.error ?? new Error("Noise IK carrier disconnected");
    const w = this.waiter;
    if (w) {
      this.waiter = null;
      w.reject(this.closeErr);
    }
  };

  async readExact(bytesNeeded: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    while (this.buf.byteLength < bytesNeeded) {
      signal.throwIfAborted();
      if (this.closed) throw this.closeErr ?? new Error("Noise IK carrier closed");
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          this.waiter = null;
          reject(signal.reason instanceof Error ? signal.reason : new Error("Noise IK handshake aborted"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        this.waiter = {
          resolve: () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
          reject: (err) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        };
      });
    }
    const out = this.buf.slice(0, bytesNeeded);
    this.buf = this.buf.slice(bytesNeeded);
    return out;
  }

  async readFramedRecord(signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const lenBuf = await this.readExact(2, signal);
    const len = new DataView(lenBuf.buffer, lenBuf.byteOffset, 2).getUint16(0, false);
    if (len === 0) throw new Error("Empty Noise IK handshake record");
    return this.readExact(len, signal);
  }

  detachRemaining(): Uint8Array<ArrayBuffer> {
    this.stream.removeEventListener("message", this.onMessage);
    this.stream.removeEventListener("close", this.onClose);
    const rem = this.buf;
    this.buf = new Uint8Array(0);
    return rem;
  }
}

/**
 * Post-handshake encrypted `MessageStream` wrapping a carrier stream with `Noise_IK` cipher states.
 * Supports delivering an optional 0-RTT initial plaintext frame immediately to the first message listener.
 */
class NoiseIkMessageStream extends TypedEventEmitter<MessageStreamEvents> implements MessageStream {
  readonly log = quiet;
  readonly direction: "inbound" | "outbound";
  readonly timeline: MessageStreamTimeline = { open: Date.now() };
  maxReadBufferLength: number;
  maxWriteBufferLength: number;
  inactivityTimeout = 0;
  status: MessageStream["status"] = "open";
  readBufferLength = 0;
  writeBufferLength = 0;
  writableNeedsDrain = false;
  readableEnded = false;

  private readonly carrier: MessageStream;
  private readonly sendCs: CipherState;
  private readonly recvCs: CipherState;
  private rxBuf = new Uint8Array(0);
  private queue: Uint8Array<ArrayBuffer>[] = [];
  private paused = false;
  private scheduled = false;

  constructor(
    carrier: MessageStream,
    direction: "inbound" | "outbound",
    sendCs: CipherState,
    recvCs: CipherState,
    initialCiphertext?: Uint8Array,
    initialPlaintext?: Uint8Array<ArrayBuffer>,
  ) {
    super();
    this.carrier = carrier;
    this.direction = direction;
    this.sendCs = sendCs;
    this.recvCs = recvCs;
    this.maxReadBufferLength = carrier.maxReadBufferLength ?? 1024 * 1024;
    this.maxWriteBufferLength = carrier.maxWriteBufferLength ?? 512 * 1024;

    if (initialPlaintext && initialPlaintext.byteLength > 0) {
      this.queue.push(initialPlaintext);
      this.readBufferLength += initialPlaintext.byteLength;
    }

    carrier.addEventListener("message", this.onCarrierMessage);
    carrier.addEventListener("close", this.onCarrierClose);
    carrier.addEventListener("drain", this.onCarrierDrain);

    if (initialCiphertext && initialCiphertext.byteLength > 0) {
      this.ingestCiphertext(initialCiphertext);
    }
    if (carrier.status !== "open") {
      this.finish(false, new Error("Noise IK carrier closed"));
    }
  }

  override addEventListener<K extends keyof MessageStreamEvents>(
    type: K,
    listener: EventHandler<MessageStreamEvents[K]> | null,
    options?: Parameters<MessageStream["addEventListener"]>[2],
  ): void {
    super.addEventListener(type, listener, options);
    if (type === "message") this.schedule();
  }

  send(data: Parameters<MessageStream["send"]>[0]): boolean {
    if (this.status !== "open") throw new Error("Noise IK channel closed");
    const bytes = data instanceof Uint8Array ? data : data.subarray();
    let ok = true;
    for (let offset = 0; offset < bytes.byteLength; offset += NOISE_IK_MAX_PLAINTEXT) {
      const slice = bytes.subarray(offset, offset + NOISE_IK_MAX_PLAINTEXT);
      const ct = this.sendCs.encryptWithAd(EMPTY_AD, slice);
      ok = this.carrier.send(frameRecord(ct)) && ok;
    }
    this.writableNeedsDrain = !ok;
    return ok;
  }

  async onDrain(options?: { signal?: AbortSignal }): Promise<void> {
    if (this.status !== "open") throw new Error("Noise IK channel closed");
    if (!this.writableNeedsDrain) return;
    await this.carrier.onDrain(options);
    this.writableNeedsDrain = false;
  }

  async close(): Promise<void> {
    this.finish(true);
    await this.carrier.close().catch(() => {});
  }

  abort(error: Error): void {
    this.finish(true, error);
    this.carrier.abort(error);
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.schedule();
  }

  push(data: StreamMessageEvent["data"]): void {
    const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data.subarray());
    this.queue.push(bytes);
    this.readBufferLength += bytes.byteLength;
    this.schedule();
  }

  unshift(data: StreamMessageEvent["data"]): void {
    const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data.subarray());
    this.queue.unshift(bytes);
    this.readBufferLength += bytes.byteLength;
    this.schedule();
  }

  private onCarrierDrain = () => {
    this.writableNeedsDrain = false;
    this.dispatchEvent(new Event("drain"));
  };

  private onCarrierMessage = (event: StreamMessageEvent) => {
    if (this.status !== "open") return;
    this.ingestCiphertext(event.data.subarray());
  };

  private ingestCiphertext(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    if (this.rxBuf.byteLength === 0) {
      this.rxBuf = new Uint8Array(chunk);
    } else {
      this.rxBuf = concatBytes(this.rxBuf, chunk);
    }
    let offset = 0;
    try {
      while (this.rxBuf.byteLength - offset >= 2) {
        const len = new DataView(this.rxBuf.buffer, this.rxBuf.byteOffset + offset, 2).getUint16(0, false);
        if (this.rxBuf.byteLength - offset < 2 + len) break;
        const ct = this.rxBuf.subarray(offset + 2, offset + 2 + len);
        offset += 2 + len;
        const pt = this.recvCs.decryptWithAd(EMPTY_AD, ct);
        if (pt.byteLength > 0) {
          this.queue.push(pt);
          this.readBufferLength += pt.byteLength;
        }
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.abort(error);
      return;
    }
    if (offset > 0) {
      this.rxBuf = offset >= this.rxBuf.byteLength ? new Uint8Array(0) : this.rxBuf.slice(offset);
    }
    this.schedule();
  }

  private onCarrierClose = (event: StreamCloseEvent) => {
    this.finish(false, event.error ?? new Error("Noise IK channel disconnected"));
  };

  private finish(local: boolean, error?: Error): void {
    if (this.status !== "open") return;
    this.status = error ? "aborted" : "closed";
    this.timeline.close = Date.now();
    this.readableEnded = true;
    this.writableNeedsDrain = false;
    this.carrier.removeEventListener("message", this.onCarrierMessage);
    this.carrier.removeEventListener("close", this.onCarrierClose);
    this.carrier.removeEventListener("drain", this.onCarrierDrain);
    this.queue.length = 0;
    this.rxBuf = new Uint8Array(0);
    this.readBufferLength = 0;
    this.dispatchEvent(new StreamCloseEvent(local, error));
    this.dispatchEvent(new Event("end"));
  }

  private schedule(): void {
    if (this.scheduled || this.paused || this.queue.length === 0 || !this.listenerCount("message")) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      let head = 0;
      while (!this.paused && this.listenerCount("message") && head < this.queue.length) {
        const chunk = this.queue[head];
        if (!chunk) break;
        head++;
        this.readBufferLength -= chunk.byteLength;
        this.dispatchEvent(new StreamMessageEvent(chunk));
      }
      if (head > 0) {
        if (head >= this.queue.length) this.queue.length = 0;
        else this.queue.splice(0, head);
      }
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<StreamMessageEvent["data"]> {
    let stopped = false;
    let cancelRead: (() => void) | null = null;
    return {
      next: () =>
        new Promise((resolve, reject) => {
          if (stopped || this.status !== "open") {
            resolve({ done: true, value: undefined });
            return;
          }
          const cleanup = () => {
            this.removeEventListener("message", next);
            this.removeEventListener("close", close);
            cancelRead = null;
          };
          const next = (event: StreamMessageEvent) => {
            cleanup();
            resolve({ done: false, value: event.data });
          };
          const close = (event: StreamCloseEvent) => {
            cleanup();
            if (event.error) reject(event.error);
            else resolve({ done: true, value: undefined });
          };
          cancelRead = () => {
            cleanup();
            resolve({ done: true, value: undefined });
          };
          this.addEventListener("message", next);
          this.addEventListener("close", close);
        }),
      return: async () => {
        stopped = true;
        cancelRead?.();
        return { done: true, value: undefined };
      },
    };
  }
}

/**
 * Initiator side of 0-RTT `Noise_IK_25519_ChaChaPoly_SHA256`.
 * `earlyMuxFrame` (optional, strictly idempotent GET) rides encrypted inside Message 1 so the Host
 * begins processing it immediately upon receipt and returns its response right behind Message 2!
 */
export async function initiateNoiseIk(
  carrier: MessageStream,
  deviceKey: Ed25519PrivateKey,
  hostId: string,
  hostStaticX25519Pub: Uint8Array,
  handshakeSignal: AbortSignal,
  earlyMuxFrame?: Uint8Array,
): Promise<{ stream: MessageStream; peerPublicKey?: string }> {
  const prologue = textEncoder.encode(`ramulus-relay-ik-v1:${hostId}`);
  const ss = new SymmetricState(NOISE_IK_PROTOCOL_NAME, prologue);
  // Pre-message: <- s
  ss.mixHash(hostStaticX25519Pub);

  const s = defaultCrypto.generateX25519KeyPair();
  const e = defaultCrypto.generateX25519KeyPair();

  // -> e
  ss.mixHash(e.publicKey);
  // -> es
  ss.mixKey(defaultCrypto.generateX25519SharedKey(e.privateKey, hostStaticX25519Pub));
  // -> s (encrypted)
  const encS = ss.encryptAndHash(s.publicKey);
  // -> ss
  ss.mixKey(defaultCrypto.generateX25519SharedKey(s.privateKey, hostStaticX25519Pub));

  // Payload: [devEd25519Pub(32B)][sig(64B)][earlyMuxFrame(...)]
  const devPub = deviceKey.publicKey.raw;
  const sig = await deviceKey.sign(deviceBindingPayload(hostId, s.publicKey));
  handshakeSignal.throwIfAborted();
  const payload =
    earlyMuxFrame && earlyMuxFrame.byteLength > 0 ? concatBytes(devPub, sig, earlyMuxFrame) : concatBytes(devPub, sig);
  const encPayload = ss.encryptAndHash(payload);

  const msg1 = concatBytes(e.publicKey, encS, encPayload);
  const wireMsg1 = concatBytes(NOISE_IK_MAGIC, frameRecord(msg1));

  const reader = new CarrierFrameReader(carrier);
  try {
    carrier.send(wireMsg1);
    // <- e, ee, se
    const msg2 = await reader.readFramedRecord(handshakeSignal);
    if (msg2.byteLength < 32 + 16) throw new Error("Truncated Noise IK message 2");
    const re = msg2.subarray(0, 32);
    const encRespPayload = msg2.subarray(32);

    ss.mixHash(re);
    ss.mixKey(defaultCrypto.generateX25519SharedKey(e.privateKey, re));
    ss.mixKey(defaultCrypto.generateX25519SharedKey(s.privateKey, re));
    ss.decryptAndHash(encRespPayload);

    const [cs1, cs2] = ss.split();
    const trailing = reader.detachRemaining();
    const stream = new NoiseIkMessageStream(carrier, "outbound", cs1, cs2, trailing);
    return { stream };
  } catch (err) {
    reader.detachRemaining();
    throw err;
  }
}

/**
 * Responder side of 0-RTT `Noise_IK_25519_ChaChaPoly_SHA256` (called after `NOISE_IK_MAGIC` has been detected).
 * Returns the authenticated Noise stream (with any 0-RTT mux frame pre-queued as its first message!)
 * and the verified Ed25519 `peerPublicKey`.
 */
export async function respondNoiseIk(
  carrier: MessageStream,
  hostKey: Ed25519PrivateKey,
  hostId: string,
  handshakeSignal: AbortSignal,
  initialBufferedBytes: Uint8Array,
): Promise<{ stream: MessageStream; peerPublicKey: string }> {
  if (!hasNoiseIkMagic(initialBufferedBytes)) throw new Error("Missing Noise IK magic");
  const afterMagic = initialBufferedBytes.subarray(NOISE_IK_MAGIC.byteLength);
  const reader = new CarrierFrameReader(carrier, afterMagic);
  try {
    const hostStatic = deriveHostStaticX25519Key(hostKey);
    const prologue = textEncoder.encode(`ramulus-relay-ik-v1:${hostId}`);
    const ss = new SymmetricState(NOISE_IK_PROTOCOL_NAME, prologue);
    // Pre-message: <- s
    ss.mixHash(hostStatic.publicKey);

    const msg1 = await reader.readFramedRecord(handshakeSignal);
    // e(32) + encS(32+16) + encPayload(>= 32+64+16)
    if (msg1.byteLength < 32 + 48 + 112) throw new Error("Truncated Noise IK message 1");

    const re = msg1.subarray(0, 32);
    const encS = msg1.subarray(32, 32 + 48);
    const encPayload = msg1.subarray(32 + 48);

    ss.mixHash(re);
    ss.mixKey(defaultCrypto.generateX25519SharedKey(hostStatic.privateKey, re));
    const rs = ss.decryptAndHash(encS);
    if (rs.byteLength !== 32) throw new Error("Invalid Noise IK initiator static key");
    ss.mixKey(defaultCrypto.generateX25519SharedKey(hostStatic.privateKey, rs));
    const payload = ss.decryptAndHash(encPayload);
    if (payload.byteLength < 96) throw new Error("Invalid Noise IK identity payload");

    const devPubBytes = payload.subarray(0, 32);
    const devSig = payload.subarray(32, 96);
    const earlyMuxBytes = payload.byteLength > 96 ? payload.slice(96) : undefined;

    const devKey = publicKeyFromRaw(devPubBytes);
    if (devKey.type !== "Ed25519") throw new Error("Invalid Noise IK device key type");
    const valid = await devKey.verify(deviceBindingPayload(hostId, rs), devSig);
    handshakeSignal.throwIfAborted();
    if (!valid) throw new Error("Invalid Noise IK device binding signature");

    // <- e, ee, se
    const e = defaultCrypto.generateX25519KeyPair();
    ss.mixHash(e.publicKey);
    ss.mixKey(defaultCrypto.generateX25519SharedKey(e.privateKey, re));
    ss.mixKey(defaultCrypto.generateX25519SharedKey(e.privateKey, rs));
    const encRespPayload = ss.encryptAndHash(EMPTY_AD);
    const msg2 = concatBytes(e.publicKey, encRespPayload);
    carrier.send(frameRecord(msg2));

    const [cs1, cs2] = ss.split();
    const trailing = reader.detachRemaining();
    const stream = new NoiseIkMessageStream(carrier, "inbound", cs2, cs1, trailing, earlyMuxBytes);
    return { stream, peerPublicKey: encodeBase64Url(devPubBytes) };
  } catch (err) {
    reader.detachRemaining();
    throw err;
  }
}
