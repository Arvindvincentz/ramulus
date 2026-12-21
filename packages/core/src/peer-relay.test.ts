import { describe, expect, it } from "vitest";
import {
  type PeerRelayAdmissionBinding,
  PeerRelayAdmissionTable,
  PeerRelayDescriptor,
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
    const descriptor = PeerRelayDescriptor.parse({ ...base, signature: "S".repeat(43) });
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
    expect(() => PeerRelayDescriptor.parse({ ...base, signature: "S".repeat(43), grantId: "" })).toThrow();
    expect(() => PeerRelayDescriptor.parse({ ...base, signature: "S".repeat(43), transport: "tcp" })).toThrow();
  });

  it("consumes a matching binding once and preserves it after a mismatched attempt", () => {
    const descriptor = PeerRelayDescriptor.parse({ ...base, signature: "S".repeat(43) });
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
    const descriptor = PeerRelayDescriptor.parse({ ...base, signature: "S".repeat(43), expiresAt: 2_000 });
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
});
