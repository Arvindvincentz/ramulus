import { createHmac, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import {
  decodePeerRelayDatagram,
  encodePeerRelayDatagramAck,
  encodePeerRelayDatagramChallenge,
  encodePeerRelayDatagramClose,
  encodePeerRelayDatagramData,
  type PeerRelayDatagramRole,
  type PeerRelayDescriptor,
  PeerRelaySequenceWindow,
  peerRelayBindPayload,
  peerRelayChallengePayload,
  peerRelayClosePayload,
  unwrapEd25519Spki,
  verifyPeerRelayDescriptor,
  wrapEd25519Spki,
} from "@ramulus/relay-transport";

export interface RelayPeerDatagramAddress {
  address: string;
  port: number;
  family?: string | undefined;
}

export interface RelayPeerDatagramHubOptions {
  resolveTargetHostPublicKey: (hostId: string, key: string) => string | null;
  send: (bytes: Uint8Array<ArrayBuffer>, address: RelayPeerDatagramAddress) => void;
  idleTimeoutMs?: number;
  maxFlows?: number;
}

type Leg = { address: RelayPeerDatagramAddress; received: PeerRelaySequenceWindow };
type Flow = {
  descriptor: PeerRelayDescriptor;
  source?: Leg;
  target?: Leg;
  lastSeen: number;
};

function sameAddress(left: RelayPeerDatagramAddress, right: RelayPeerDatagramAddress): boolean {
  return left.address === right.address && left.port === right.port && left.family === right.family;
}

/** One binding per leg, proved separately by the Noise peers. The relay never terminates DTLS or SCTP. */
export class RelayPeerDatagramHub {
  private readonly secret = randomBytes(32);
  // The Host learns this process key from the authenticated control socket.
  // A restart invalidates outstanding UDP bindings, including static routes.
  private readonly identity = generateKeyPairSync("ed25519");
  readonly publicKey = Buffer.from(
    unwrapEd25519Spki(this.identity.publicKey.export({ format: "der", type: "spki" })),
  ).toString("base64url");
  private readonly options: RelayPeerDatagramHubOptions;
  private readonly idleTimeoutMs: number;
  private readonly maxFlows: number;
  private readonly flows = new Map<string, Flow>();
  private readonly retired = new Map<string, number>();
  private closed = false;
  private nextSweep = 0;
  private verifying = 0;
  private forwarded = 0;
  private controlBudget = 256;
  private lastRefill = 0;

  constructor(options: RelayPeerDatagramHubOptions) {
    this.options = options;
    this.idleTimeoutMs = Math.max(1_000, options.idleTimeoutMs ?? 180_000);
    this.maxFlows = Math.max(1, options.maxFlows ?? 1_024);
  }

  get activeFlowCount(): number {
    let active = 0;
    for (const flow of this.flows.values()) if (flow.source && flow.target) active++;
    return active;
  }

  get forwardedPackets() {
    return this.forwarded;
  }

  private trusted(descriptor: PeerRelayDescriptor) {
    const { targetHostId, targetHostPublicKey } = descriptor;
    return this.options.resolveTargetHostPublicKey(targetHostId, targetHostPublicKey) === targetHostPublicKey;
  }

  private challenge(descriptor: PeerRelayDescriptor, role: PeerRelayDatagramRole, remote: RelayPeerDatagramAddress) {
    return createHmac("sha256", this.secret)
      .update(JSON.stringify([descriptor.signature, role, remote.family, remote.address, remote.port]))
      .digest();
  }

  private expired(flow: Flow, now: number) {
    const idle = flow.source && flow.target ? this.idleTimeoutMs : Math.min(this.idleTimeoutMs, 15_000);
    return flow.descriptor.expiresAt <= now || now - flow.lastSeen >= idle;
  }

  private permitControl(now: number) {
    this.controlBudget = Math.min(256, this.controlBudget + Math.max(0, now - this.lastRefill) * 0.128);
    this.lastRefill = now;
    if (this.controlBudget < 1) return false;
    this.controlBudget--;
    return true;
  }

  async handleDatagram(
    bytes: Uint8Array,
    address: RelayPeerDatagramAddress,
    at?: number,
  ): Promise<"rejected" | "waiting" | "ready" | "forwarded" | "closed"> {
    const now = at ?? Date.now();
    if (this.closed || bytes.byteLength > 2048) return "rejected";
    if (now >= this.nextSweep) this.sweep(now);
    const msg = decodePeerRelayDatagram(bytes);
    if (!msg) return "rejected";
    const { role } = msg;
    const id = msg.kind === "hello" ? msg.descriptor.bindingToken : msg.flowId;
    let flow = this.flows.get(id);
    if (flow && this.expired(flow, now)) {
      this.closeFlow(id);
      return "rejected";
    }
    if (msg.kind === "data") {
      const from = flow?.[role];
      const to = role === "source" ? "target" : "source";
      const peer = flow?.[to];
      if (!flow || !from || !peer || !sameAddress(from.address, address) || !from.received.accept(msg.sequence))
        return "rejected";
      // Preserve loss and reordering for the inner congestion controller. The
      // role on the wire identifies the leg on this hop in either direction.
      this.options.send(encodePeerRelayDatagramData(to, id, msg.sequence, msg.payload), peer.address);
      flow.lastSeen = now;
      this.forwarded++;
      return "forwarded";
    }
    if ((msg.kind !== "hello" && msg.kind !== "answer" && msg.kind !== "close") || !this.permitControl(now))
      return "rejected";
    if (msg.kind === "hello") {
      const d = msg.descriptor;
      if (
        d.transport !== "udp" ||
        d.peerRelayPublicKey !== this.publicKey ||
        d.expiresAt <= now ||
        d.expiresAt - now > 120_000 ||
        d.sourceDeviceKey === d.targetHostPublicKey ||
        !this.trusted(d) ||
        this.retired.has(id)
      )
        return "rejected";
      if (!flow) {
        if (this.verifying >= 64 || this.flows.size >= this.maxFlows) return "rejected";
        this.verifying++;
        try {
          if (!(await verifyPeerRelayDescriptor(d, d.targetHostPublicKey, now))) return "rejected";
        } finally {
          this.verifying--;
        }
        if (this.closed || !this.trusted(d) || this.retired.has(id) || d.expiresAt <= (at ?? Date.now()))
          return "rejected";
        flow = this.flows.get(id);
        if (!flow) {
          if (!this.hasCapacity(d)) return "rejected";
          flow = { descriptor: d, lastSeen: now };
          this.flows.set(id, flow);
        }
      }
      if (flow.descriptor.signature !== d.signature) return "rejected";
      const bound = flow[role];
      if (bound) {
        if (!sameAddress(bound.address, address)) return "rejected";
        const ready = !!(flow.source && flow.target);
        this.options.send(encodePeerRelayDatagramAck(role, id, ready), address);
        return ready ? "ready" : "waiting";
      }
      const challenge = this.challenge(d, role, address);
      const signature = sign(null, peerRelayChallengePayload(d, role, challenge), this.identity.privateKey);
      this.options.send(encodePeerRelayDatagramChallenge(role, id, challenge, signature), address);
      return "waiting";
    }
    if (!flow || !this.trusted(flow.descriptor)) return "rejected";
    const other = flow[role === "source" ? "target" : "source"];
    if (other && sameAddress(other.address, address)) return "rejected";
    const d = flow.descriptor;
    const raw = role === "source" ? d.sourceDeviceKey : d.targetHostPublicKey;
    const key = createPublicKey({
      key: Buffer.from(wrapEd25519Spki(Buffer.from(raw, "base64url"))),
      format: "der",
      type: "spki",
    });
    if (msg.kind === "close") {
      const from = flow[role];
      if (
        !from ||
        !sameAddress(from.address, address) ||
        !verify(null, peerRelayClosePayload(d, role), key, msg.signature)
      )
        return "rejected";
      this.closeFlow(id);
      if (other)
        this.options.send(
          encodePeerRelayDatagramClose(role === "source" ? "target" : "source", id, msg.signature),
          other.address,
        );
      return "closed";
    }
    if (flow[role]) return "rejected";
    if (!verify(null, peerRelayBindPayload(d, role, this.challenge(d, role, address)), key, msg.signature))
      return "rejected";
    flow[role] = { address, received: new PeerRelaySequenceWindow() };
    flow.lastSeen = now;
    if (!flow.source || !flow.target) {
      this.options.send(encodePeerRelayDatagramAck(role, id, false), address);
      return "waiting";
    }
    this.options.send(encodePeerRelayDatagramAck("source", id, true), flow.source.address);
    this.options.send(encodePeerRelayDatagramAck("target", id, true), flow.target.address);
    return "ready";
  }

  private hasCapacity(d: PeerRelayDescriptor) {
    if (this.flows.size >= this.maxFlows || this.flows.size + this.retired.size >= 4 * this.maxFlows) return false;
    let host = 0;
    let device = 0;
    for (const { descriptor } of this.flows.values()) {
      if (descriptor.targetHostPublicKey !== d.targetHostPublicKey) continue;
      if (++host >= 32) return false;
      if ((descriptor.grantId === d.grantId || descriptor.sourceDeviceKey === d.sourceDeviceKey) && ++device >= 4)
        return false;
    }
    return true;
  }

  sweep(now = Date.now()): void {
    this.nextSweep = now + 1000;
    for (const [id, flow] of this.flows) {
      if (this.expired(flow, now) || !this.trusted(flow.descriptor)) this.closeFlow(id);
    }
    for (const [id, until] of this.retired) if (until <= now) this.retired.delete(id);
  }

  closeFlow(id: string): void {
    const flow = this.flows.get(id);
    if (!flow) return;
    this.flows.delete(id);
    this.retired.set(id, flow.descriptor.expiresAt);
  }

  close(): void {
    this.closed = true;
    this.flows.clear();
    this.retired.clear();
  }
}
