import { randomBytes } from "node:crypto";
import {
  generateRelayKey,
  importRelayKey,
  PeerRelayAdmissionTable,
  PeerRelayDescriptor,
  PeerRelayPacketChannel,
  peerRelayDescriptorPayload,
} from "@ramulus/relay-transport";
import { describe, expect, it } from "vitest";
import { RelayPeerBridgeHub, RelayPeerSocketHub } from "./peer-relay.ts";

class MemoryChannel extends EventTarget {
  readyState = 1;
  bufferedAmount = 0;
  peer: MemoryChannel | null = null;

  send(bytes: Uint8Array<ArrayBuffer>) {
    if (!this.peer) return;
    queueMicrotask(() => this.peer?.dispatchEvent(new MessageEvent("message", { data: bytes.buffer.slice(0) })));
  }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

describe("RelayPeerBridgeHub", () => {
  it("admits one signed pair and forwards opaque packets between the legs", async () => {
    const host = await generateRelayKey();
    const relayKey = await generateRelayKey();
    const sourceKey = await generateRelayKey();
    const unsigned = {
      version: 1 as const,
      peerRelayId: "peer-relay-1",
      peerRelayPublicKey: relayKey.publicKey,
      endpoint: "quic://relay.example.test:443",
      transport: "quic" as const,
      sourceDeviceKey: sourceKey.publicKey,
      targetHostId: "host-1",
      targetHostPublicKey: host.publicKey,
      grantId: "grant-1",
      instanceId: "instance-1",
      dataEpoch: "epoch-1",
      bindingToken: randomBytes(32).toString("base64url").slice(0, 43),
      expiresAt: Date.now() + 60_000,
    };
    const signature = await importRelayKey(host.privateKey).sign(peerRelayDescriptorPayload(unsigned));
    const descriptor = PeerRelayDescriptor.parse({ ...unsigned, signature: encode(signature) });
    const admissions = new PeerRelayAdmissionTable();
    expect(admissions.admit(descriptor)).toBe(true);
    const sourceEndpoint = new MemoryChannel();
    const sourceRelay = new MemoryChannel();
    const targetRelay = new MemoryChannel();
    const targetEndpoint = new MemoryChannel();
    sourceEndpoint.peer = sourceRelay;
    sourceRelay.peer = sourceEndpoint;
    targetRelay.peer = targetEndpoint;
    targetEndpoint.peer = targetRelay;
    const hub = new RelayPeerBridgeHub(host.publicKey, admissions);
    const bridge = await hub.acceptPair(descriptor, sourceRelay, targetRelay);
    expect(bridge).not.toBeNull();
    const received: Uint8Array[] = [];
    const target = new PeerRelayPacketChannel(targetEndpoint, {
      flowId: descriptor.bindingToken,
      onPacket: (packet) => received.push(packet.payload),
    });
    const sourceChannel = new PeerRelayPacketChannel(sourceEndpoint, { flowId: descriptor.bindingToken });
    expect(sourceChannel.send(new Uint8Array([5, 4, 3]) as Uint8Array<ArrayBuffer>)).toBe(true);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(received.map((payload) => [...payload])).toEqual([[5, 4, 3]]);
    target.close();
    sourceChannel.close();
    bridge?.close();
    expect(await hub.acceptPair(descriptor, sourceRelay, targetRelay)).toBeNull();
  });

  it("pairs source and target hellos before exposing the opaque bridge", async () => {
    const host = await generateRelayKey();
    const relayKey = await generateRelayKey();
    const sourceKey = await generateRelayKey();
    const unsigned = {
      version: 1 as const,
      peerRelayId: "peer-relay-hello",
      peerRelayPublicKey: relayKey.publicKey,
      endpoint: "quic://relay.example.test:443",
      transport: "quic" as const,
      sourceDeviceKey: sourceKey.publicKey,
      targetHostId: "host-hello",
      targetHostPublicKey: host.publicKey,
      grantId: "grant-hello",
      instanceId: "instance-hello",
      dataEpoch: "epoch-hello",
      bindingToken: randomBytes(32).toString("base64url").slice(0, 43),
      expiresAt: Date.now() + 60_000,
    };
    const signature = await importRelayKey(host.privateKey).sign(peerRelayDescriptorPayload(unsigned));
    const descriptor = PeerRelayDescriptor.parse({ ...unsigned, signature: encode(signature) });
    const admissions = new PeerRelayAdmissionTable();
    expect(admissions.admit(descriptor)).toBe(true);
    const source = new MemoryChannel();
    const target = new MemoryChannel();
    const hub = new RelayPeerSocketHub(host.publicKey, admissions);
    expect(await hub.acceptHello(source, { descriptor, endpoint: "source" })).toEqual({ status: "waiting" });
    const result = await hub.acceptHello(target, { descriptor, endpoint: "target" });
    expect(result.status).toBe("bridged");
    hub.close();
  });
});
