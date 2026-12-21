import { z } from "zod";
import { AccessSecret } from "./host-access.ts";
import { Id } from "./model.ts";

const PublicKey = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const Signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
type RelayId = z.infer<typeof Id>;

export const PeerRelayTransport = z.enum(["udp", "quic", "webrtc", "webtransport"]);
export type PeerRelayTransport = z.infer<typeof PeerRelayTransport>;

/** A short-lived Host-authorized binding for one opaque Peer Relay data path. */
export const PeerRelayDescriptor = z.object({
  version: z.literal(1),
  peerRelayId: Id,
  peerRelayPublicKey: PublicKey,
  endpoint: z.string().trim().min(1).max(512),
  transport: PeerRelayTransport,
  sourceDeviceKey: PublicKey,
  targetHostId: Id,
  targetHostPublicKey: PublicKey,
  grantId: Id,
  instanceId: Id,
  dataEpoch: Id,
  bindingToken: AccessSecret,
  expiresAt: z.number().int().positive(),
  signature: Signature,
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

export type PeerRelayAdmissionBinding = Pick<
  PeerRelayDescriptor,
  | "bindingToken"
  | "sourceDeviceKey"
  | "targetHostId"
  | "targetHostPublicKey"
  | "grantId"
  | "instanceId"
  | "dataEpoch"
  | "peerRelayId"
>;

/** In-memory single-use admission state for a Peer Relay binding. */
export class PeerRelayAdmissionTable {
  private readonly entries = new Map<string, { descriptor: PeerRelayDescriptor; consumed: boolean }>();

  admit(descriptor: PeerRelayDescriptor, now = Date.now()): boolean {
    if (descriptor.expiresAt <= now) return false;
    this.entries.set(descriptor.bindingToken, { descriptor, consumed: false });
    return true;
  }

  consume(binding: PeerRelayAdmissionBinding, now = Date.now()): PeerRelayDescriptor | null {
    const entry = this.entries.get(binding.bindingToken);
    if (!entry || entry.consumed || entry.descriptor.expiresAt <= now) {
      this.entries.delete(binding.bindingToken);
      return null;
    }
    const descriptor = entry.descriptor;
    if (
      descriptor.sourceDeviceKey !== binding.sourceDeviceKey ||
      descriptor.targetHostId !== binding.targetHostId ||
      descriptor.targetHostPublicKey !== binding.targetHostPublicKey ||
      descriptor.grantId !== binding.grantId ||
      descriptor.instanceId !== binding.instanceId ||
      descriptor.dataEpoch !== binding.dataEpoch ||
      descriptor.peerRelayId !== binding.peerRelayId
    ) {
      return null;
    }
    entry.consumed = true;
    return descriptor;
  }

  revoke(bindingToken: string): void {
    this.entries.delete(bindingToken);
  }

  sweep(now = Date.now()): void {
    for (const [bindingToken, entry] of this.entries) {
      if (entry.consumed || entry.descriptor.expiresAt <= now) this.entries.delete(bindingToken);
    }
  }
}

export type PeerRelayEndpoint = "source" | "target";

export interface PeerRelayPacket {
  version: 1;
  flowId: RelayId;
  sequence: number;
  payload: Uint8Array<ArrayBuffer>;
}

const PEER_RELAY_PACKET_VERSION = 1;
const PEER_RELAY_PACKET_HEADER_BYTES = 11;
const PEER_RELAY_MAX_FLOW_ID_BYTES = 256;

export function encodePeerRelayPacket(packet: PeerRelayPacket): Uint8Array<ArrayBuffer> {
  if (
    packet.version !== PEER_RELAY_PACKET_VERSION ||
    !Number.isSafeInteger(packet.sequence) ||
    packet.sequence < 0 ||
    packet.sequence > 0xffff_ffff
  ) {
    throw new TypeError("Invalid Peer Relay packet metadata");
  }
  const flowId = new TextEncoder().encode(packet.flowId);
  if (flowId.byteLength === 0 || flowId.byteLength > PEER_RELAY_MAX_FLOW_ID_BYTES) {
    throw new RangeError("Peer Relay flow ID is out of bounds");
  }
  const out = new Uint8Array(PEER_RELAY_PACKET_HEADER_BYTES + flowId.byteLength + packet.payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, PEER_RELAY_PACKET_VERSION);
  view.setUint16(1, flowId.byteLength, false);
  view.setUint32(3, packet.sequence, false);
  out.set(flowId, PEER_RELAY_PACKET_HEADER_BYTES);
  out.set(packet.payload, PEER_RELAY_PACKET_HEADER_BYTES + flowId.byteLength);
  return out;
}

export function decodePeerRelayPacket(bytes: Uint8Array): PeerRelayPacket | null {
  if (bytes.byteLength < PEER_RELAY_PACKET_HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(0) !== PEER_RELAY_PACKET_VERSION) return null;
  const flowBytes = view.getUint16(1, false);
  const payloadOffset = PEER_RELAY_PACKET_HEADER_BYTES + flowBytes;
  if (flowBytes === 0 || flowBytes > PEER_RELAY_MAX_FLOW_ID_BYTES || payloadOffset > bytes.byteLength) return null;
  let flowId: string;
  try {
    flowId = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(PEER_RELAY_PACKET_HEADER_BYTES, payloadOffset),
    );
  } catch {
    return null;
  }
  const payload = bytes.slice(payloadOffset) as Uint8Array<ArrayBuffer>;
  if (payload.byteLength === 0) return null;
  return { version: PEER_RELAY_PACKET_VERSION, flowId, sequence: view.getUint32(3, false), payload };
}

export type PeerRelayPacketSink = (packet: PeerRelayPacket) => void;

interface PeerRelayFlow {
  descriptor: PeerRelayDescriptor;
  sourceSink: PeerRelayPacketSink | null;
  targetSink: PeerRelayPacketSink | null;
  nextSourceSequence: number;
  nextTargetSequence: number;
}

/** Ordered opaque packet forwarding fixture for future UDP/QUIC/WebTransport relays. */
export class PeerRelayPacketForwarder {
  private readonly flows = new Map<string, PeerRelayFlow>();

  open(flowId: RelayId, descriptor: PeerRelayDescriptor, now = Date.now()): boolean {
    if (descriptor.expiresAt <= now || this.flows.has(flowId)) return false;
    this.flows.set(flowId, {
      descriptor,
      sourceSink: null,
      targetSink: null,
      nextSourceSequence: 0,
      nextTargetSequence: 0,
    });
    return true;
  }

  attach(flowId: RelayId, endpoint: PeerRelayEndpoint, sink: PeerRelayPacketSink): boolean {
    const flow = this.flows.get(flowId);
    if (!flow) return false;
    if (endpoint === "source") flow.sourceSink = sink;
    else flow.targetSink = sink;
    return true;
  }

  forward(flowId: RelayId, endpoint: PeerRelayEndpoint, packet: PeerRelayPacket): boolean {
    const flow = this.flows.get(flowId);
    if (!flow || packet.version !== 1 || packet.flowId !== flowId || !Number.isSafeInteger(packet.sequence)) {
      return false;
    }
    const expected = endpoint === "source" ? flow.nextSourceSequence : flow.nextTargetSequence;
    if (packet.sequence !== expected) return false;
    const sink = endpoint === "source" ? flow.targetSink : flow.sourceSink;
    if (!sink) return false;
    if (endpoint === "source") flow.nextSourceSequence++;
    else flow.nextTargetSequence++;
    sink(packet);
    return true;
  }

  close(flowId: RelayId): void {
    this.flows.delete(flowId);
  }
}
