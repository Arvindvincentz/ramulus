import { publicKeyFromRaw } from "@libp2p/crypto/keys";
import { type PeerRelayDescriptor, peerRelayDescriptorPayload } from "@ramulus/core";

function decodeBase64Url(value: string, expectedBytes: number): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length !== Math.ceil((expectedBytes * 8) / 6)) {
    throw new TypeError("Invalid Peer Relay key encoding");
  }
  const decoded = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
  if (decoded.byteLength !== expectedBytes) throw new TypeError("Invalid Peer Relay key encoding");
  return decoded;
}

function encodeBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** Verifies a Host-signed Peer Relay descriptor before admission into a data-plane adapter. */
export async function verifyPeerRelayDescriptor(
  descriptor: PeerRelayDescriptor,
  expectedTargetHostPublicKey: string,
  now = Date.now(),
): Promise<boolean> {
  if (descriptor.expiresAt <= now || descriptor.targetHostPublicKey !== expectedTargetHostPublicKey) return false;
  try {
    const publicKey = publicKeyFromRaw(decodeBase64Url(descriptor.targetHostPublicKey, 32));
    if (publicKey.type !== "Ed25519") return false;
    const signature = decodeBase64Url(descriptor.signature, 64);
    const { signature: _signature, ...unsigned } = descriptor;
    return await publicKey.verify(peerRelayDescriptorPayload(unsigned), signature);
  } catch {
    return false;
  }
}

export async function verifyPeerRelaySignature(publicKey: string, payload: Uint8Array, signature: Uint8Array) {
  try {
    const key = publicKeyFromRaw(decodeBase64Url(publicKey, 32));
    return key.type === "Ed25519" && (await key.verify(payload, signature));
  } catch {
    return false;
  }
}

export { encodeBase64Url as encodePeerRelayBase64Url };
