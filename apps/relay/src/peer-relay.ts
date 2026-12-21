import type { PeerRelayEndpoint } from "@ramulus/relay-transport";
import {
  type BinaryChannel,
  PeerRelayAdmissionTable,
  type PeerRelayDescriptor,
  PeerRelayPacketBridge,
  type PeerRelayPacketBridgeOptions,
  verifyPeerRelayDescriptor,
} from "@ramulus/relay-transport";
import type { WebSocket } from "ws";

type RelayEventListener = (event: Event) => void;

export function relayWebSocketBinaryChannel(socket: WebSocket): BinaryChannel {
  const listeners = new Map<string, Map<RelayEventListener, (...args: unknown[]) => void>>();
  const addEventListener = (type: string, listener: RelayEventListener) => {
    const handlers: Map<RelayEventListener, (...args: unknown[]) => void> =
      listeners.get(type) ?? new Map<RelayEventListener, (...args: unknown[]) => void>();
    const handler = (...args: unknown[]) => {
      if (type === "message") {
        const raw = args[0];
        if (args[1] !== true) return listener(new MessageEvent("message", { data: String(raw) }));
        const bytes = Buffer.isBuffer(raw)
          ? raw
          : raw instanceof ArrayBuffer
            ? Buffer.from(raw)
            : ArrayBuffer.isView(raw)
              ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
              : Buffer.from(String(raw));
        return listener(
          new MessageEvent("message", {
            data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
          }),
        );
      }
      return listener(new Event(type));
    };
    handlers.set(listener, handler);
    listeners.set(type, handlers);
    socket.on(type, handler);
  };
  const removeEventListener = (type: string, listener: RelayEventListener) => {
    const handlers = listeners.get(type);
    const handler = handlers?.get(listener);
    if (!handlers || !handler) return;
    socket.off(type, handler);
    handlers.delete(listener);
  };
  return {
    get readyState() {
      return socket.readyState;
    },
    get bufferedAmount() {
      return socket.bufferedAmount;
    },
    send(bytes) {
      socket.send(bytes, { binary: true });
    },
    addEventListener: addEventListener as BinaryChannel["addEventListener"],
    removeEventListener: removeEventListener as BinaryChannel["removeEventListener"],
    close: () => socket.close(),
  };
}

/** Server-side admission boundary for pairing two already-authenticated opaque Peer Relay legs. */
export class RelayPeerBridgeHub {
  private readonly admissions: PeerRelayAdmissionTable;
  private readonly targetHostPublicKey: string;

  constructor(targetHostPublicKey: string, admissions = new PeerRelayAdmissionTable()) {
    this.targetHostPublicKey = targetHostPublicKey;
    this.admissions = admissions;
  }

  async admitDescriptor(descriptor: PeerRelayDescriptor, now = Date.now()): Promise<boolean> {
    if (!(await verifyPeerRelayDescriptor(descriptor, this.targetHostPublicKey, now))) return false;
    return this.admissions.admit(descriptor, now);
  }

  async acceptPair(
    descriptor: PeerRelayDescriptor,
    source: BinaryChannel,
    target: BinaryChannel,
    now = Date.now(),
    bridgeOptions?: PeerRelayPacketBridgeOptions,
  ): Promise<PeerRelayPacketBridge | null> {
    if (!(await verifyPeerRelayDescriptor(descriptor, this.targetHostPublicKey, now))) return null;
    const admitted = this.admissions.consume(
      {
        bindingToken: descriptor.bindingToken,
        sourceDeviceKey: descriptor.sourceDeviceKey,
        targetHostId: descriptor.targetHostId,
        targetHostPublicKey: descriptor.targetHostPublicKey,
        grantId: descriptor.grantId,
        instanceId: descriptor.instanceId,
        dataEpoch: descriptor.dataEpoch,
        peerRelayId: descriptor.peerRelayId,
      },
      now,
    );
    if (!admitted) return null;
    return new PeerRelayPacketBridge(source, target, descriptor.bindingToken, bridgeOptions);
  }
}

export interface RelayPeerHello {
  descriptor: PeerRelayDescriptor;
  endpoint: PeerRelayEndpoint;
}

export type RelayPeerHelloResult =
  | { status: "waiting" }
  | { status: "bridged"; bridge: PeerRelayPacketBridge }
  | { status: "rejected" };

/** Pairs source/target socket legs before handing the opaque bridge to an upgrade adapter. */
export class RelayPeerSocketHub {
  private readonly bridgeHub: RelayPeerBridgeHub;
  private readonly pending = new Map<string, { hello: RelayPeerHello; socket: BinaryChannel }>();
  private readonly bridges = new Set<PeerRelayPacketBridge>();

  constructor(targetHostPublicKey: string, admissions?: PeerRelayAdmissionTable) {
    this.bridgeHub = new RelayPeerBridgeHub(targetHostPublicKey, admissions);
  }

  async acceptHello(socket: BinaryChannel, hello: RelayPeerHello, now = Date.now()): Promise<RelayPeerHelloResult> {
    const flowId = hello.descriptor.bindingToken;
    const previous = this.pending.get(flowId);
    if (!previous) {
      if (!(await this.bridgeHub.admitDescriptor(hello.descriptor, now))) return { status: "rejected" };
      this.pending.set(flowId, { hello, socket });
      return { status: "waiting" };
    }
    if (previous.hello.endpoint === hello.endpoint || previous.hello.descriptor.bindingToken !== flowId) {
      previous.socket.close();
      this.pending.delete(flowId);
      socket.close();
      return { status: "rejected" };
    }
    this.pending.delete(flowId);
    const source = previous.hello.endpoint === "source" ? previous.socket : socket;
    const target = previous.hello.endpoint === "target" ? previous.socket : socket;
    let bridge: PeerRelayPacketBridge | null = null;
    bridge = await this.bridgeHub.acceptPair(hello.descriptor, source, target, now, {
      onClose: () => {
        if (bridge) this.bridges.delete(bridge);
      },
    });
    if (!bridge) {
      previous.socket.close();
      socket.close();
      return { status: "rejected" };
    }
    this.bridges.add(bridge);
    return { status: "bridged", bridge };
  }

  drop(socket: BinaryChannel): void {
    for (const [flowId, pending] of this.pending) {
      if (pending.socket !== socket) continue;
      this.pending.delete(flowId);
      pending.socket.close();
    }
  }

  close(): void {
    for (const pending of this.pending.values()) pending.socket.close();
    this.pending.clear();
    for (const bridge of this.bridges) bridge.close();
    this.bridges.clear();
  }
}
