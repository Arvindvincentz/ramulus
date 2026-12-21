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

export type PeerRelayDatagramRole = PeerRelayEndpoint;

export interface PeerRelayDatagramHello {
  kind: "hello";
  role: PeerRelayDatagramRole;
  descriptor: PeerRelayDescriptor;
}

export interface PeerRelayDatagramAck {
  kind: "ack";
  role: PeerRelayDatagramRole;
  flowId: string;
  ready: boolean;
}

export interface PeerRelayDatagramData {
  kind: "data";
  role: PeerRelayDatagramRole;
  flowId: string;
  sequence: number;
  payload: Uint8Array<ArrayBuffer>;
}

export type PeerRelayDatagram =
  | PeerRelayDatagramHello
  | PeerRelayDatagramAck
  | PeerRelayDatagramData
  | {
      kind: "challenge";
      role: PeerRelayEndpoint;
      flowId: string;
      challenge: Uint8Array<ArrayBuffer>;
      signature: Uint8Array<ArrayBuffer>;
    }
  | { kind: "close"; role: PeerRelayEndpoint; flowId: string; signature: Uint8Array<ArrayBuffer> }
  | { kind: "answer"; role: PeerRelayEndpoint; flowId: string; signature: Uint8Array<ArrayBuffer> };

const PEER_RELAY_DATAGRAM_MAGIC = new Uint8Array([0x52, 0x50, 0x44, 0x31]); // RPD1
const PEER_RELAY_DATAGRAM_VERSION = 1;
const PEER_RELAY_DATAGRAM_HEADER_BYTES = 17;
const PEER_RELAY_DATAGRAM_MAX_BYTES = 65_507;
const PEER_RELAY_DATAGRAM_KIND = { hello: 1, ack: 2, data: 3, challenge: 4, answer: 5, close: 6 } as const;

function peerRelayDatagramRoleByte(role: PeerRelayDatagramRole): number {
  return role === "source" ? 1 : 2;
}

function peerRelayDatagramRole(value: number): PeerRelayDatagramRole | null {
  return value === 1 ? "source" : value === 2 ? "target" : null;
}

function encodePeerRelayDatagram(
  kind: number,
  role: PeerRelayDatagramRole,
  flowId: string,
  sequence: number,
  payload: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const flowBytes = new TextEncoder().encode(flowId);
  if (!flowId || flowBytes.byteLength > PEER_RELAY_MAX_FLOW_ID_BYTES) {
    throw new RangeError("Peer Relay datagram flow ID is out of bounds");
  }
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > 0xffff_ffff) {
    throw new TypeError("Invalid Peer Relay datagram sequence");
  }
  const total = PEER_RELAY_DATAGRAM_HEADER_BYTES + flowBytes.byteLength + payload.byteLength;
  if (total > PEER_RELAY_DATAGRAM_MAX_BYTES) throw new RangeError("Peer Relay datagram is too large");
  const out = new Uint8Array(total);
  out.set(PEER_RELAY_DATAGRAM_MAGIC, 0);
  const view = new DataView(out.buffer);
  view.setUint8(4, PEER_RELAY_DATAGRAM_VERSION);
  view.setUint8(5, kind);
  view.setUint8(6, peerRelayDatagramRoleByte(role));
  view.setUint16(7, flowBytes.byteLength, false);
  view.setUint32(9, sequence, false);
  view.setUint32(13, payload.byteLength, false);
  out.set(flowBytes, PEER_RELAY_DATAGRAM_HEADER_BYTES);
  out.set(payload, PEER_RELAY_DATAGRAM_HEADER_BYTES + flowBytes.byteLength);
  return out;
}

export function encodePeerRelayDatagramHello(
  role: PeerRelayDatagramRole,
  descriptor: PeerRelayDescriptor,
): Uint8Array<ArrayBuffer> {
  return encodePeerRelayDatagram(
    PEER_RELAY_DATAGRAM_KIND.hello,
    role,
    descriptor.bindingToken,
    0,
    new TextEncoder().encode(JSON.stringify(descriptor)),
  );
}

export function peerRelayChallengePayload(
  descriptor: PeerRelayDescriptor,
  role: PeerRelayEndpoint,
  challenge: Uint8Array,
) {
  return new TextEncoder().encode(
    JSON.stringify(["ramulus-peer-relay-challenge-v1", descriptor.signature, role, [...challenge]]),
  );
}

export function encodePeerRelayDatagramChallenge(
  role: PeerRelayEndpoint,
  flowId: string,
  challenge: Uint8Array,
  signature: Uint8Array,
) {
  if (challenge.byteLength !== 32 || signature.byteLength !== 64) throw new RangeError("Invalid Peer Relay challenge");
  const payload = new Uint8Array(96);
  payload.set(challenge);
  payload.set(signature, 32);
  return encodePeerRelayDatagram(PEER_RELAY_DATAGRAM_KIND.challenge, role, flowId, 0, payload);
}

export function encodePeerRelayDatagramAnswer(role: PeerRelayEndpoint, flowId: string, signature: Uint8Array) {
  if (signature.byteLength !== 64) throw new RangeError("Invalid Peer Relay answer");
  return encodePeerRelayDatagram(PEER_RELAY_DATAGRAM_KIND.answer, role, flowId, 0, signature);
}

export function peerRelayClosePayload(descriptor: PeerRelayDescriptor, sender: PeerRelayEndpoint) {
  return new TextEncoder().encode(JSON.stringify(["ramulus-peer-relay-close-v1", descriptor.signature, sender]));
}

export function encodePeerRelayDatagramClose(role: PeerRelayEndpoint, flowId: string, signature: Uint8Array) {
  if (signature.byteLength !== 64) throw new RangeError("Invalid Peer Relay close signature");
  return encodePeerRelayDatagram(PEER_RELAY_DATAGRAM_KIND.close, role, flowId, 0, signature);
}

export function peerRelayBindPayload(descriptor: PeerRelayDescriptor, role: PeerRelayEndpoint, challenge: Uint8Array) {
  return new TextEncoder().encode(
    JSON.stringify(["ramulus-peer-relay-bind-v1", descriptor.signature, role, [...challenge]]),
  );
}

/** Datagram delivery is unordered. Reject duplicates within a fixed-size sequence window.
 * A sender must open another flow before its uint32 sequence would wrap. */
export class PeerRelaySequenceWindow {
  private highest = -1;
  private readonly seen = new Float64Array(256);

  accept(sequence: number): boolean {
    if (
      !Number.isInteger(sequence) ||
      sequence < 0 ||
      sequence > 0xffff_ffff ||
      sequence <= this.highest - this.seen.length
    )
      return false;
    const slot = sequence % this.seen.length;
    // Store an offset of one to distinguish sequence zero from an unused slot.
    if (this.seen[slot] === sequence + 1) return false;
    this.seen[slot] = sequence + 1;
    this.highest = Math.max(this.highest, sequence);
    return true;
  }
}

export function encodePeerRelayDatagramAck(
  role: PeerRelayDatagramRole,
  flowId: string,
  ready: boolean,
): Uint8Array<ArrayBuffer> {
  return encodePeerRelayDatagram(PEER_RELAY_DATAGRAM_KIND.ack, role, flowId, 0, new Uint8Array([ready ? 1 : 0]));
}

export function encodePeerRelayDatagramData(
  role: PeerRelayDatagramRole,
  flowId: string,
  sequence: number,
  payload: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  if (payload.byteLength === 0) throw new RangeError("Peer Relay datagram payload is empty");
  return encodePeerRelayDatagram(PEER_RELAY_DATAGRAM_KIND.data, role, flowId, sequence, payload);
}

export function decodePeerRelayDatagram(bytes: Uint8Array): PeerRelayDatagram | null {
  if (bytes.byteLength < PEER_RELAY_DATAGRAM_HEADER_BYTES) return null;
  for (let index = 0; index < PEER_RELAY_DATAGRAM_MAGIC.byteLength; index++) {
    if (bytes[index] !== PEER_RELAY_DATAGRAM_MAGIC[index]) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(4) !== PEER_RELAY_DATAGRAM_VERSION) return null;
  const kind = view.getUint8(5);
  const role = peerRelayDatagramRole(view.getUint8(6));
  const flowBytes = view.getUint16(7, false);
  const payloadBytes = view.getUint32(13, false);
  const payloadOffset = PEER_RELAY_DATAGRAM_HEADER_BYTES + flowBytes;
  if (
    !role ||
    flowBytes === 0 ||
    flowBytes > PEER_RELAY_MAX_FLOW_ID_BYTES ||
    payloadOffset > bytes.byteLength ||
    payloadOffset + payloadBytes !== bytes.byteLength ||
    bytes.byteLength > PEER_RELAY_DATAGRAM_MAX_BYTES
  ) {
    return null;
  }
  let flowId: string;
  try {
    flowId = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(PEER_RELAY_DATAGRAM_HEADER_BYTES, payloadOffset),
    );
  } catch {
    return null;
  }
  const sequence = view.getUint32(9, false);
  const payload = new Uint8Array(bytes.subarray(payloadOffset));
  if (kind === PEER_RELAY_DATAGRAM_KIND.challenge && sequence === 0 && payloadBytes === 96) {
    return { kind: "challenge", role, flowId, challenge: payload.subarray(0, 32), signature: payload.subarray(32) };
  }
  if (kind === PEER_RELAY_DATAGRAM_KIND.close && sequence === 0 && payloadBytes === 64) {
    return { kind: "close", role, flowId, signature: payload };
  }
  if (kind === PEER_RELAY_DATAGRAM_KIND.answer && sequence === 0 && payloadBytes === 64) {
    return { kind: "answer", role, flowId, signature: payload };
  }
  if (kind === PEER_RELAY_DATAGRAM_KIND.hello) {
    if (sequence !== 0) return null;
    try {
      const parsed = PeerRelayDescriptor.safeParse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)),
      );
      return parsed.success && parsed.data.bindingToken === flowId
        ? { kind: "hello", role, descriptor: parsed.data }
        : null;
    } catch {
      return null;
    }
  }
  if (kind === PEER_RELAY_DATAGRAM_KIND.ack) {
    if (sequence !== 0 || payload.byteLength !== 1 || (payload[0] !== 0 && payload[0] !== 1)) return null;
    return { kind: "ack", role, flowId, ready: payload[0] === 1 };
  }
  if (kind === PEER_RELAY_DATAGRAM_KIND.data && payload.byteLength > 0) {
    return { kind: "data", role, flowId, sequence, payload };
  }
  return null;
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
