import { describe, expect, it } from "vitest";
import {
  decodePeerRelayDatagram,
  decodePeerRelayPacket,
  encodePeerRelayDatagramAck,
  encodePeerRelayDatagramData,
  encodePeerRelayDatagramHello,
  encodePeerRelayPacket,
  type PeerRelayAdmissionBinding,
  PeerRelayAdmissionTable,
  PeerRelayDescriptor,
  PeerRelayPacketForwarder,
  PeerRelaySequenceWindow,
  peerRelayDescriptorPayload,
} from "./peer-relay.ts";

const base = {
  version: 1 as const,
  peerRelayId: "peer-relay-1",
  peerRelayPublicKey: "P".repeat(43),
  endpoint: "quic://relay.example.test:443",
  transport: "quic" as const,
  sourceDeviceKey: "D".repeat(43),
  targetHostId: "host-1",
  targetHostPublicKey: "H".repeat(43),
  grantId: "grant-1",
  instanceId: "instance-1",
  dataEpoch: "epoch-1",
  bindingToken: "B".repeat(43),
  expiresAt: 1_900_000_000_000,
};

describe("Peer Relay descriptor contract", () => {
  it("parses a signed short-lived binding and produces stable payload bytes", () => {
    const descriptor = PeerRelayDescriptor.parse({ ...base, signature: "S".repeat(86) });
    const payload = peerRelayDescriptorPayload(base);
    expect(descriptor.transport).toBe("quic");
    expect(new TextDecoder().decode(payload)).toContain("ramulus-peer-relay-v1");
  });

  it("changes the signed payload when an authority binding changes", () => {
    const original = peerRelayDescriptorPayload(base);
    const changed = peerRelayDescriptorPayload({ ...base, grantId: "grant-2" });
    expect(Buffer.from(original).equals(Buffer.from(changed))).toBe(false);
  });

  it("rejects missing binding fields and unsupported transports", () => {
    expect(() => PeerRelayDescriptor.parse({ ...base, signature: "S".repeat(86), grantId: "" })).toThrow();
    expect(() => PeerRelayDescriptor.parse({ ...base, signature: "S".repeat(86), transport: "tcp" })).toThrow();
  });

  it("consumes a matching binding once and preserves it after a mismatched attempt", () => {
    const descriptor = PeerRelayDescriptor.parse({ ...base, signature: "S".repeat(86) });
    const table = new PeerRelayAdmissionTable();
    expect(table.admit(descriptor, 1_000)).toBe(true);
    const binding: PeerRelayAdmissionBinding = {
      bindingToken: descriptor.bindingToken,
      sourceDeviceKey: descriptor.sourceDeviceKey,
      targetHostId: descriptor.targetHostId,
      targetHostPublicKey: descriptor.targetHostPublicKey,
      grantId: descriptor.grantId,
      instanceId: descriptor.instanceId,
      dataEpoch: descriptor.dataEpoch,
      peerRelayId: descriptor.peerRelayId,
    };
    expect(table.consume({ ...binding, grantId: "wrong-grant" }, 1_100)).toBeNull();
    expect(table.consume(binding, 1_100)?.bindingToken).toBe(descriptor.bindingToken);
    expect(table.consume(binding, 1_100)).toBeNull();
  });

  it("rejects expired admissions and removes them during sweep", () => {
    const descriptor = PeerRelayDescriptor.parse({ ...base, signature: "S".repeat(86), expiresAt: 2_000 });
    const table = new PeerRelayAdmissionTable();
    expect(table.admit(descriptor, 1_000)).toBe(true);
    table.sweep(2_000);
    expect(
      table.consume(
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
        2_001,
      ),
    ).toBeNull();
  });

  it("forwards ordered opaque packets in both directions without inspecting payloads", () => {
    const descriptor = PeerRelayDescriptor.parse({ ...base, signature: "S".repeat(86) });
    const forwarder = new PeerRelayPacketForwarder();
    const sourcePackets: Array<{ payload: Uint8Array<ArrayBuffer> }> = [];
    const targetPackets: Array<{ payload: Uint8Array<ArrayBuffer> }> = [];
    expect(forwarder.open("flow-1", descriptor, 1_000)).toBe(true);
    expect(forwarder.attach("flow-1", "source", (packet) => sourcePackets.push(packet))).toBe(true);
    expect(forwarder.attach("flow-1", "target", (packet) => targetPackets.push(packet))).toBe(true);

    const payload = new Uint8Array([0xff, 0x00, 0x7f]) as Uint8Array<ArrayBuffer>;
    expect(forwarder.forward("flow-1", "source", { version: 1, flowId: "flow-1", sequence: 0, payload })).toBe(true);
    expect(forwarder.forward("flow-1", "source", { version: 1, flowId: "flow-1", sequence: 2, payload })).toBe(false);
    expect(forwarder.forward("flow-1", "target", { version: 1, flowId: "flow-1", sequence: 0, payload })).toBe(true);
    expect(targetPackets[0]?.payload).toBe(payload);
    expect(sourcePackets[0]?.payload).toBe(payload);
  });

  it("round-trips the opaque packet envelope and rejects malformed payloads", () => {
    const payload = new Uint8Array([0x00, 0xff, 0x7f]) as Uint8Array<ArrayBuffer>;
    const packet = { version: 1 as const, flowId: "flow-1", sequence: 7, payload };
    const encoded = encodePeerRelayPacket(packet);
    const decoded = decodePeerRelayPacket(encoded);
    expect(decoded?.flowId).toBe(packet.flowId);
    expect(decoded?.sequence).toBe(packet.sequence);
    expect(decoded?.payload).toEqual(payload);
    expect(decodePeerRelayPacket(encoded.slice(0, 11 + packet.flowId.length))).toBeNull();
  });

  it("remembers out-of-order sequences in a bounded window without wrapping", () => {
    const window = new PeerRelaySequenceWindow();
    for (const n of [0, 1, 3, 2, 256, 4, 258]) expect(window.accept(n)).toBe(true);
    for (const n of [0, 1, 2, 3, 4, 256, 258, -1, 0.5, 2 ** 32]) expect(window.accept(n)).toBe(false);
    expect(window.accept(0xffff_ffff)).toBe(true);
    expect(window.accept(0xffff_ffff)).toBe(false);
    expect(window.accept(0)).toBe(false);
  });

  it("round-trips UDP Peer Relay hello, ack and data datagrams", () => {
    const descriptor = PeerRelayDescriptor.parse({ ...base, signature: "S".repeat(86), transport: "udp" });
    const hello = decodePeerRelayDatagram(encodePeerRelayDatagramHello("source", descriptor));
    expect(hello).toMatchObject({ kind: "hello", role: "source", descriptor });
    const ack = decodePeerRelayDatagram(encodePeerRelayDatagramAck("source", descriptor.bindingToken, true));
    expect(ack).toEqual({ kind: "ack", role: "source", flowId: descriptor.bindingToken, ready: true });
    const data = decodePeerRelayDatagram(
      encodePeerRelayDatagramData("target", descriptor.bindingToken, 7, new Uint8Array([1, 2, 3])),
    );
    expect(data).toMatchObject({ kind: "data", role: "target", flowId: descriptor.bindingToken, sequence: 7 });
    expect(data?.kind === "data" ? [...data.payload] : []).toEqual([1, 2, 3]);
  });
});
