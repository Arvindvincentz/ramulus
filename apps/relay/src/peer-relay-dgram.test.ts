import { randomBytes } from "node:crypto";
import {
  decodePeerRelayDatagram,
  encodePeerRelayDatagramData,
  encodePeerRelayDatagramHello,
  generateRelayKey,
  importRelayKey,
  PeerRelayDescriptor,
  peerRelayDescriptorPayload,
} from "@ramulus/relay-transport";
import { describe, expect, it } from "vitest";
import { type RelayPeerDatagramAddress, RelayPeerDatagramHub } from "./peer-relay-dgram.ts";

const encode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

describe("RelayPeerDatagramHub", () => {
  it("admits two signed UDP legs and forwards opaque datagrams in order", async () => {
    const host = await generateRelayKey();
    const sourceKey = await generateRelayKey();
    const unsigned = {
      version: 1 as const,
      peerRelayId: "peer-relay-udp-1",
      peerRelayPublicKey: host.publicKey,
      endpoint: "udp://relay.example.test:41641",
      transport: "udp" as const,
      sourceDeviceKey: sourceKey.publicKey,
      targetHostId: "udp-host-1",
      targetHostPublicKey: host.publicKey,
      grantId: "udp-grant-1",
      instanceId: "udp-instance-1",
      dataEpoch: "udp-epoch-1",
      bindingToken: randomBytes(32).toString("base64url"),
      expiresAt: Date.now() + 60_000,
    };
    const signature = await importRelayKey(host.privateKey).sign(peerRelayDescriptorPayload(unsigned));
    const descriptor = PeerRelayDescriptor.parse({ ...unsigned, signature: encode(signature) });
    const sourceAddress: RelayPeerDatagramAddress = { address: "192.0.2.10", port: 41000, family: "IPv4" };
    const targetAddress: RelayPeerDatagramAddress = { address: "198.51.100.20", port: 42000, family: "IPv4" };
    const sent: Array<{ bytes: Uint8Array<ArrayBuffer>; address: RelayPeerDatagramAddress }> = [];
    const hub = new RelayPeerDatagramHub({
      resolveTargetHostPublicKey: (hostId) => (hostId === unsigned.targetHostId ? host.publicKey : null),
      send: (bytes, address) => sent.push({ bytes, address }),
    });

    expect(await hub.handleDatagram(encodePeerRelayDatagramHello("source", descriptor), sourceAddress)).toBe("waiting");
    expect(decodePeerRelayDatagram(sent.pop()!.bytes)).toMatchObject({ kind: "ack", ready: false });
    expect(await hub.handleDatagram(encodePeerRelayDatagramHello("target", descriptor), targetAddress)).toBe("ready");
    expect(sent).toHaveLength(2);
    expect(sent.every(({ bytes }) => decodePeerRelayDatagram(bytes)?.kind === "ack")).toBe(true);

    const payload = new Uint8Array([0xaa, 0xbb, 0xcc]) as Uint8Array<ArrayBuffer>;
    expect(
      await hub.handleDatagram(
        encodePeerRelayDatagramData("source", descriptor.bindingToken, 0, payload),
        sourceAddress,
      ),
    ).toBe("forwarded");
    const forwarded = sent.pop();
    expect(forwarded?.address).toEqual(targetAddress);
    expect(decodePeerRelayDatagram(forwarded!.bytes)).toMatchObject({
      kind: "data",
      role: "target",
      sequence: 0,
      payload,
    });

    expect(
      await hub.handleDatagram(
        encodePeerRelayDatagramData("source", descriptor.bindingToken, 2, payload),
        sourceAddress,
      ),
    ).toBe("rejected");
    expect(hub.activeFlowCount).toBe(0);
  });
});
