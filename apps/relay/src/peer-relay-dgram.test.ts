import { randomBytes } from "node:crypto";
import {
  decodePeerRelayDatagram,
  encodePeerRelayDatagramAnswer,
  encodePeerRelayDatagramData,
  encodePeerRelayDatagramHello,
  generateRelayKey,
  importRelayKey,
  PeerRelayDescriptor,
  peerRelayBindPayload,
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
  it("proves each address, rejects replay and preserves UDP gaps and reordering", async () => {
    const host = await generateRelayKey();
    const sourceKey = await generateRelayKey();
    const sent: Array<{ bytes: Uint8Array<ArrayBuffer>; address: RelayPeerDatagramAddress }> = [];
    const hub = new RelayPeerDatagramHub({
      resolveTargetHostPublicKey: (hostId) => (hostId === "udp-host-1" ? host.publicKey : null),
      send: (bytes, address) => sent.push({ bytes, address }),
    });

    const unsigned = {
      version: 1 as const,
      peerRelayId: "peer-relay-udp-1",
      peerRelayPublicKey: hub.publicKey,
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
    const send = (role: "source" | "target", address: RelayPeerDatagramAddress) =>
      hub.handleDatagram(encodePeerRelayDatagramHello(role, descriptor), address);
    async function sign(role: "source" | "target", address: RelayPeerDatagramAddress, privateKey: string) {
      expect(await send(role, address)).toBe("waiting");
      const response = sent.pop();
      const msg = response && decodePeerRelayDatagram(response.bytes);
      if (msg?.kind !== "challenge") throw new Error("Challenge missing");
      const signature = await importRelayKey(privateKey).sign(peerRelayBindPayload(descriptor, role, msg.challenge));
      return encodePeerRelayDatagramAnswer(role, descriptor.bindingToken, signature);
    }
    const rogue = { ...sourceAddress, port: 50000 };
    const fromSource = await sign("source", sourceAddress, sourceKey.privateKey);
    expect(await hub.handleDatagram(fromSource, rogue)).toBe("rejected");
    expect(await hub.handleDatagram(await sign("target", targetAddress, sourceKey.privateKey), targetAddress)).toBe(
      "rejected",
    );
    expect(await hub.handleDatagram(fromSource, sourceAddress)).toBe("waiting");
    const data = (sequence: number) =>
      encodePeerRelayDatagramData("source", descriptor.bindingToken, sequence, new Uint8Array([sequence]));
    expect(await hub.handleDatagram(data(0), sourceAddress)).toBe("rejected");
    expect(await hub.handleDatagram(await sign("target", targetAddress, host.privateKey), targetAddress)).toBe("ready");
    expect(hub.activeFlowCount).toBe(1);
    expect(await hub.handleDatagram(data(0), rogue)).toBe("rejected");
    sent.length = 0;
    for (const n of [0, 3, 2, 4]) expect(await hub.handleDatagram(data(n), sourceAddress)).toBe("forwarded");
    expect(await hub.handleDatagram(data(2), sourceAddress)).toBe("rejected");
    expect(
      sent.map(({ bytes, address }) => {
        const msg = decodePeerRelayDatagram(bytes);
        expect(address).toEqual(targetAddress);
        expect(msg?.role).toBe("target");
        return msg?.kind === "data" ? [msg.sequence, ...msg.payload] : null;
      }),
    ).toEqual([
      [0, 0],
      [3, 3],
      [2, 2],
      [4, 4],
    ]);
    expect(await send("source", sourceAddress)).toBe("ready");
    hub.closeFlow(descriptor.bindingToken);
    hub.sweep();
    expect(await send("source", sourceAddress)).toBe("rejected");
    expect(hub.activeFlowCount).toBe(0);
  });
});
