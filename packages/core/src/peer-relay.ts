import { z } from "zod";
import { AccessSecret } from "./host-access.ts";
import { Id } from "./model.ts";

const Key = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const PeerRelayTransport = z.enum(["udp", "quic", "webrtc", "webtransport"]);
export type PeerRelayTransport = z.infer<typeof PeerRelayTransport>;

/** A short-lived Host-authorized binding for one opaque Peer Relay data path. */
export const PeerRelayDescriptor = z.object({
  version: z.literal(1),
  peerRelayId: Id,
  peerRelayPublicKey: Key,
  endpoint: z.string().trim().min(1).max(512),
  transport: PeerRelayTransport,
  sourceDeviceKey: Key,
  targetHostId: Id,
  targetHostPublicKey: Key,
  grantId: Id,
  instanceId: Id,
  dataEpoch: Id,
  bindingToken: AccessSecret,
  expiresAt: z.number().int().positive(),
  signature: Key,
});
export type PeerRelayDescriptor = z.infer<typeof PeerRelayDescriptor>;

/** Stable signed bytes for a Peer Relay descriptor. The signature is excluded from the payload. */
export function peerRelayDescriptorPayload(
  descriptor: Omit<PeerRelayDescriptor, "signature">,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify([
      "ramulus-peer-relay-v1",
      descriptor.version,
      descriptor.peerRelayId,
      descriptor.peerRelayPublicKey,
      descriptor.endpoint,
      descriptor.transport,
      descriptor.sourceDeviceKey,
      descriptor.targetHostId,
      descriptor.targetHostPublicKey,
      descriptor.grantId,
      descriptor.instanceId,
      descriptor.dataEpoch,
      descriptor.bindingToken,
      descriptor.expiresAt,
    ]),
  );
}
