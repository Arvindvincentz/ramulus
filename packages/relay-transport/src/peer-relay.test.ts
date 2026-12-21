import { PeerRelayDescriptor, peerRelayDescriptorPayload } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { generateRelayKey, importRelayKey } from "./channel.ts";
import { verifyPeerRelayDescriptor } from "./peer-relay.ts";

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

describe("Peer Relay descriptor verification", () => {
  it("accepts a Host signature over the complete binding", async () => {
    const host = await generateRelayKey();
    const peerRelay = await generateRelayKey();
    const source = await generateRelayKey();
    const unsigned = {
      version: 1 as const,
      peerRelayId: "peer-relay-1",
      peerRelayPublicKey: peerRelay.publicKey,
      endpoint: "quic://relay.example.test:443",
      transport: "quic" as const,
      sourceDeviceKey: source.publicKey,
      targetHostId: "host-1",
      targetHostPublicKey: host.publicKey,
      grantId: "grant-1",
      instanceId: "instance-1",
      dataEpoch: "epoch-1",
      bindingToken: "B".repeat(43),
      expiresAt: Date.now() + 60_000,
    };
    const signature = await importRelayKey(host.privateKey).sign(peerRelayDescriptorPayload(unsigned));
    const descriptor = PeerRelayDescriptor.parse({ ...unsigned, signature: encode(signature) });
    expect(await verifyPeerRelayDescriptor(descriptor, host.publicKey)).toBe(true);
  });

  it("rejects a wrong Host pin, expired descriptor, or changed binding", async () => {
    const host = await generateRelayKey();
    const wrongHost = await generateRelayKey();
    const source = await generateRelayKey();
    const unsigned = {
      version: 1 as const,
      peerRelayId: "peer-relay-1",
      peerRelayPublicKey: host.publicKey,
      endpoint: "quic://relay.example.test:443",
      transport: "quic" as const,
      sourceDeviceKey: source.publicKey,
      targetHostId: "host-1",
      targetHostPublicKey: host.publicKey,
      grantId: "grant-1",
      instanceId: "instance-1",
      dataEpoch: "epoch-1",
      bindingToken: "B".repeat(43),
      expiresAt: Date.now() + 60_000,
    };
    const signature = await importRelayKey(host.privateKey).sign(peerRelayDescriptorPayload(unsigned));
    const descriptor = PeerRelayDescriptor.parse({ ...unsigned, signature: encode(signature) });
    expect(await verifyPeerRelayDescriptor(descriptor, wrongHost.publicKey)).toBe(false);
    expect(await verifyPeerRelayDescriptor({ ...descriptor, expiresAt: 1 }, host.publicKey)).toBe(false);
    expect(await verifyPeerRelayDescriptor({ ...descriptor, grantId: "grant-2" }, host.publicKey)).toBe(false);
  });
});
