// Zero-double-crypto DTLS-bound Direct DataChannel binding verifier.
// When DirectOffer / DirectAnswer (including both peers' DTLS SHA-256 fingerprints) are exchanged
// inside the authenticated E2EE Noise Relay channel, WebRTC DTLS already provides mutual encrypted
// transport. Exchanging a simultaneous 36-byte random binding frame ("RMDB" + 32B secret) verifies
// exact session/grant binding in 0.5 RTT without running a redundant Noise XX handshake or double
// ChaCha20 encryption on top of DTLS.

import type { MessageStream, StreamCloseEvent, StreamMessageEvent } from "@libp2p/interface";

const DIRECT_BINDING_MAGIC = new Uint8Array([0x52, 0x4d, 0x44, 0x42]); // "RMDB"
const DIRECT_BINDING_BYTES = 32;
const DIRECT_BINDING_FRAME_BYTES = DIRECT_BINDING_MAGIC.byteLength + DIRECT_BINDING_BYTES;

function decodeBinding(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) {
    throw new TypeError("Invalid direct channel binding token");
  }
  const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  if (bytes.byteLength !== DIRECT_BINDING_BYTES) {
    throw new TypeError("Invalid direct channel binding token");
  }
  return bytes;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

function encodeBindingFrame(bindingB64: string): Uint8Array<ArrayBuffer> {
  const token = decodeBinding(bindingB64);
  const out = new Uint8Array(DIRECT_BINDING_FRAME_BYTES);
  out.set(DIRECT_BINDING_MAGIC, 0);
  out.set(token, DIRECT_BINDING_MAGIC.byteLength);
  return out;
}

/**
 * Simultaneously sends the local 36-byte binding frame and verifies the peer's 36-byte binding frame,
 * preserving any pipelined RelayMux bytes that arrive immediately after the 36-byte prefix.
 */
export async function authenticateDirectBinding(
  carrier: MessageStream,
  options: {
    localBinding: string;
    expectedRemoteBinding: string;
    signal: AbortSignal;
  },
): Promise<MessageStream> {
  options.signal.throwIfAborted();
  const expectedRemote = decodeBinding(options.expectedRemoteBinding);
  const localFrame = encodeBindingFrame(options.localBinding);

  let buf = new Uint8Array(0);
  let closed = false;
  let closeErr: Error | null = null;
  let waiter: { resolve: () => void; reject: (err: Error) => void } | null = null;

  const onMessage = (event: StreamMessageEvent) => {
    const chunk = event.data.subarray();
    if (chunk.byteLength === 0) return;
    if (buf.byteLength === 0) {
      buf = new Uint8Array(chunk);
    } else {
      const merged = new Uint8Array(buf.byteLength + chunk.byteLength);
      merged.set(buf, 0);
      merged.set(chunk, buf.byteLength);
      buf = merged;
    }
    const w = waiter;
    if (w) {
      waiter = null;
      w.resolve();
    }
  };
  const onClose = (event: StreamCloseEvent) => {
    closed = true;
    closeErr = event.error ?? new Error("Direct binding carrier disconnected");
    const w = waiter;
    if (w) {
      waiter = null;
      w.reject(closeErr);
    }
  };

  carrier.addEventListener("message", onMessage);
  carrier.addEventListener("close", onClose);
  try {
    carrier.send(localFrame);
    while (buf.byteLength < DIRECT_BINDING_FRAME_BYTES) {
      options.signal.throwIfAborted();
      if (closed) throw closeErr ?? new Error("Direct binding carrier closed");
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          waiter = null;
          reject(options.signal.reason instanceof Error ? options.signal.reason : new Error("Direct binding aborted"));
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        waiter = {
          resolve: () => {
            options.signal.removeEventListener("abort", onAbort);
            resolve();
          },
          reject: (err) => {
            options.signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        };
      });
    }
    const header = buf.subarray(0, DIRECT_BINDING_FRAME_BYTES);
    const magicOk =
      header[0] === DIRECT_BINDING_MAGIC[0] &&
      header[1] === DIRECT_BINDING_MAGIC[1] &&
      header[2] === DIRECT_BINDING_MAGIC[2] &&
      header[3] === DIRECT_BINDING_MAGIC[3];
    if (!magicOk || !constantTimeEqual(header.subarray(4), expectedRemote)) {
      throw new Error("Direct channel binding verification failed");
    }
    const remainder = buf.byteLength > DIRECT_BINDING_FRAME_BYTES ? buf.slice(DIRECT_BINDING_FRAME_BYTES) : null;
    carrier.removeEventListener("message", onMessage);
    carrier.removeEventListener("close", onClose);
    if (remainder && remainder.byteLength > 0) {
      carrier.unshift(remainder);
    }
    return carrier;
  } catch (err) {
    carrier.removeEventListener("message", onMessage);
    carrier.removeEventListener("close", onClose);
    await carrier.close().catch(() => {});
    throw err;
  }
}
