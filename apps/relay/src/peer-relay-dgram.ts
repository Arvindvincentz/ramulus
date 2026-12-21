import {
  decodePeerRelayDatagram,
  encodePeerRelayDatagramAck,
  encodePeerRelayDatagramData,
  PeerRelayAdmissionTable,
  type PeerRelayDatagramRole,
  type PeerRelayDescriptor,
  PeerRelayPacketForwarder,
  verifyPeerRelayDescriptor,
} from "@ramulus/relay-transport";

export interface RelayPeerDatagramAddress {
  address: string;
  port: number;
  family?: string | undefined;
}

export interface RelayPeerDatagramHubOptions {
  resolveTargetHostPublicKey: (hostId: string) => string | null;
  send: (bytes: Uint8Array<ArrayBuffer>, address: RelayPeerDatagramAddress) => void;
  admissions?: PeerRelayAdmissionTable;
  idleTimeoutMs?: number;
  maxFlows?: number;
}

type Flow = {
  descriptor: PeerRelayDescriptor;
  endpoints: Partial<Record<PeerRelayDatagramRole, RelayPeerDatagramAddress>>;
  forwarder: PeerRelayPacketForwarder;
  nextOutgoingSequence: Record<PeerRelayDatagramRole, number>;
  active: boolean;
  lastSeen: number;
};

function addressKey(address: RelayPeerDatagramAddress): string {
  return `${address.family ?? ""}|${address.address}|${address.port}`;
}

function sameAddress(left: RelayPeerDatagramAddress | undefined, right: RelayPeerDatagramAddress): boolean {
  return left !== undefined && addressKey(left) === addressKey(right);
}

function oppositeRole(role: PeerRelayDatagramRole): PeerRelayDatagramRole {
  return role === "source" ? "target" : "source";
}

function admissionBinding(descriptor: PeerRelayDescriptor) {
  return {
    bindingToken: descriptor.bindingToken,
    sourceDeviceKey: descriptor.sourceDeviceKey,
    targetHostId: descriptor.targetHostId,
    targetHostPublicKey: descriptor.targetHostPublicKey,
    grantId: descriptor.grantId,
    instanceId: descriptor.instanceId,
    dataEpoch: descriptor.dataEpoch,
    peerRelayId: descriptor.peerRelayId,
  };
}

/** Opaque, descriptor-bound UDP Peer Relay forwarding with one endpoint per leg. */
export class RelayPeerDatagramHub {
  private readonly resolveTargetHostPublicKey: (hostId: string) => string | null;
  private readonly send: (bytes: Uint8Array<ArrayBuffer>, address: RelayPeerDatagramAddress) => void;
  private readonly admissions: PeerRelayAdmissionTable;
  private readonly idleTimeoutMs: number;
  private readonly maxFlows: number;
  private readonly flows = new Map<string, Flow>();

  constructor(options: RelayPeerDatagramHubOptions) {
    this.resolveTargetHostPublicKey = options.resolveTargetHostPublicKey;
    this.send = options.send;
    this.admissions = options.admissions ?? new PeerRelayAdmissionTable();
    this.idleTimeoutMs = Math.max(1_000, options.idleTimeoutMs ?? 180_000);
    this.maxFlows = Math.max(1, options.maxFlows ?? 1_024);
  }

  get activeFlowCount(): number {
    return [...this.flows.values()].filter((flow) => flow.active).length;
  }

  async handleDatagram(
    bytes: Uint8Array,
    address: RelayPeerDatagramAddress,
    now = Date.now(),
  ): Promise<"rejected" | "waiting" | "ready" | "forwarded"> {
    this.sweep(now);
    const message = decodePeerRelayDatagram(bytes);
    if (!message) return "rejected";
    if (message.kind === "hello") return this.acceptHello(message.role, message.descriptor, address, now);
    if (message.kind !== "data") return "rejected";

    const flow = this.flows.get(message.flowId);
    if (!flow || !flow.active || flow.descriptor.expiresAt <= now) {
      this.closeFlow(message.flowId);
      return "rejected";
    }
    if (!sameAddress(flow.endpoints[message.role], address)) return "rejected";
    const accepted = flow.forwarder.forward(message.flowId, message.role, {
      version: 1,
      flowId: message.flowId,
      sequence: message.sequence,
      payload: message.payload,
    });
    if (!accepted) {
      this.closeFlow(message.flowId);
      return "rejected";
    }
    flow.lastSeen = now;
    return "forwarded";
  }

  sweep(now = Date.now()): void {
    this.admissions.sweep(now);
    for (const [flowId, flow] of this.flows) {
      if (flow.descriptor.expiresAt <= now || now - flow.lastSeen >= this.idleTimeoutMs) this.flows.delete(flowId);
    }
  }

  closeFlow(flowId: string): void {
    this.flows.delete(flowId);
  }

  close(): void {
    this.flows.clear();
  }

  private async acceptHello(
    role: PeerRelayDatagramRole,
    descriptor: PeerRelayDescriptor,
    address: RelayPeerDatagramAddress,
    now: number,
  ): Promise<"rejected" | "waiting" | "ready"> {
    if (descriptor.transport !== "udp" || descriptor.expiresAt <= now) return "rejected";
    const targetHostPublicKey = this.resolveTargetHostPublicKey(descriptor.targetHostId);
    if (!targetHostPublicKey || !(await verifyPeerRelayDescriptor(descriptor, targetHostPublicKey, now))) {
      return "rejected";
    }

    let flow = this.flows.get(descriptor.bindingToken);
    if (flow) {
      if (flow.descriptor.signature !== descriptor.signature) return "rejected";
      const previous = flow.endpoints[role];
      if (previous && !sameAddress(previous, address)) return "rejected";
    } else {
      if (this.flows.size >= this.maxFlows) return "rejected";
      if (!this.admissions.admit(descriptor, now)) return "rejected";
      flow = {
        descriptor,
        endpoints: {},
        forwarder: new PeerRelayPacketForwarder(),
        nextOutgoingSequence: { source: 0, target: 0 },
        active: false,
        lastSeen: now,
      };
      this.flows.set(descriptor.bindingToken, flow);
    }

    if (!flow) return "rejected";
    const currentFlow = flow;
    currentFlow.endpoints[role] = address;
    currentFlow.lastSeen = now;
    const otherRole = oppositeRole(role);
    if (!currentFlow.endpoints[otherRole]) {
      this.sendAck(role, descriptor.bindingToken, address, false);
      return "waiting";
    }
    if (!currentFlow.active) {
      if (!this.admissions.consume(admissionBinding(descriptor), now)) {
        this.closeFlow(descriptor.bindingToken);
        return "rejected";
      }
      if (!currentFlow.forwarder.open(descriptor.bindingToken, descriptor, now)) {
        this.closeFlow(descriptor.bindingToken);
        return "rejected";
      }
      // The forwarder's source sink receives packets travelling target -> source,
      // while its target sink receives packets travelling source -> target.
      currentFlow.forwarder.attach(descriptor.bindingToken, "source", (packet) =>
        this.forward(currentFlow, "target", packet.payload),
      );
      currentFlow.forwarder.attach(descriptor.bindingToken, "target", (packet) =>
        this.forward(currentFlow, "source", packet.payload),
      );
      currentFlow.active = true;
    }
    const sourceEndpoint = currentFlow.endpoints.source;
    const targetEndpoint = currentFlow.endpoints.target;
    if (!sourceEndpoint || !targetEndpoint) {
      this.closeFlow(descriptor.bindingToken);
      return "rejected";
    }
    this.sendAck("source", descriptor.bindingToken, sourceEndpoint, true);
    this.sendAck("target", descriptor.bindingToken, targetEndpoint, true);
    return "ready";
  }

  private forward(flow: Flow, from: PeerRelayDatagramRole, payload: Uint8Array<ArrayBuffer>): void {
    const to = oppositeRole(from);
    const address = flow.endpoints[to];
    if (!address) {
      this.closeFlow(flow.descriptor.bindingToken);
      return;
    }
    const sequence = flow.nextOutgoingSequence[to] ?? 0;
    flow.nextOutgoingSequence[to] = sequence + 1;
    try {
      this.send(encodePeerRelayDatagramData(to, flow.descriptor.bindingToken, sequence, payload), address);
    } catch {
      this.closeFlow(flow.descriptor.bindingToken);
    }
  }

  private sendAck(
    role: PeerRelayDatagramRole,
    flowId: string,
    address: RelayPeerDatagramAddress,
    ready: boolean,
  ): void {
    try {
      this.send(encodePeerRelayDatagramAck(role, flowId, ready), address);
    } catch {
      this.closeFlow(flowId);
    }
  }
}
