import { createSocket } from "node:dgram";
import { once } from "node:events";
import {
  generateRelayKey,
  importRelayKey,
  PeerRelayDescriptor,
  peerRelayDescriptorPayload,
} from "@ramulus/relay-transport";
import { connectPeerRelayUdp } from "@ramulus/relay-transport/udp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayServer } from "./service.ts";

const encode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("Relay UDP Peer Relay listener", () => {
  it("keeps the regular Relay available without advertising a failed UDP bind", async () => {
    const occupied = createSocket("udp4");
    cleanups.push(() => new Promise<void>((resolve) => occupied.close(resolve)));
    const listening = once(occupied, "listening");
    occupied.bind(0, "127.0.0.1");
    await listening;
    const relay = createRelayServer({ peerRelayUdp: { host: "127.0.0.1", port: occupied.address().port } });
    cleanups.push(() => relay.close());
    const socket = relay.peerRelayUdp;
    if (!socket) throw new Error("Missing UDP listener");
    const error = once(socket, "error");
    relay.server.listen(0, "127.0.0.1");
    expect((await error)[0]).toMatchObject({ code: "EADDRINUSE" });
    const address = relay.server.address();
    if (!address || typeof address === "string") throw new Error("Missing HTTP listener");
    const url = `http://127.0.0.1:${address.port}`;
    expect((await fetch(`${url}/healthz`)).status).toBe(200);
    expect(await (await fetch(`${url}/v1/info`)).json()).not.toHaveProperty("peerRelayUdp");
  });

  it("pairs signed source and target legs and forwards opaque datagrams", async () => {
    const host = await generateRelayKey();
    const hostId = "udp-peer-host";
    const route = {
      registrationToken: "R".repeat(43),
      accessToken: "A".repeat(43),
      hostPublicKey: host.publicKey,
    };
    const relay = createRelayServer({
      routes: new Map([[hostId, route]]),
      peerRelayUdp: { host: "127.0.0.1", port: 0 },
    });
    cleanups.push(async () => relay.close());
    const udp = relay.peerRelayUdp;
    if (!udp) throw new Error("Missing UDP listener");
    const listening = once(udp, "listening");
    relay.server.listen(0, "127.0.0.1");
    await listening;
    const address = udp.address();
    const device = await generateRelayKey();
    const unsigned = {
      version: 1 as const,
      peerRelayId: "udp-peer-relay-1",
      peerRelayPublicKey: relay.peerRelayDatagramHub?.publicKey ?? "",
      endpoint: `udp://127.0.0.1:${address.port}`,
      transport: "udp" as const,
      sourceDeviceKey: device.publicKey,
      targetHostId: hostId,
      targetHostPublicKey: host.publicKey,
      grantId: "udp-grant-1",
      instanceId: "udp-instance-1",
      dataEpoch: "udp-epoch-1",
      bindingToken: "B".repeat(43),
      expiresAt: Date.now() + 60_000,
    };
    const signature = await importRelayKey(host.privateKey).sign(peerRelayDescriptorPayload(unsigned));
    const descriptor = PeerRelayDescriptor.parse({ ...unsigned, signature: encode(signature) });

    const stop = new AbortController();
    cleanups.push(async () => stop.abort());
    const fromSource: number[][] = [];
    const fromTarget: number[][] = [];
    const [source, target] = await Promise.all([
      connectPeerRelayUdp({
        signal: stop.signal,
        descriptor,
        role: "source",
        sign: (bytes) => importRelayKey(device.privateKey).sign(bytes),
        onPacket: (p) => fromTarget.push([...p]),
      }),
      connectPeerRelayUdp({
        signal: stop.signal,
        descriptor,
        role: "target",
        sign: (bytes) => importRelayKey(host.privateKey).sign(bytes),
        onPacket: (p) => fromSource.push([...p]),
      }),
    ]);
    expect(source.send(new Uint8Array([7, 8, 9]))).toBe(true);
    expect(target.send(new Uint8Array([4, 5, 6]))).toBe(true);
    await vi.waitFor(() => {
      expect(fromSource).toEqual([[7, 8, 9]]);
      expect(fromTarget).toEqual([[4, 5, 6]]);
    });
    expect(relay.peerRelayDatagramHub?.forwardedPackets).toBe(2);
    source.close();
    await vi.waitFor(() => expect(target.isOpen).toBe(false));
    expect(relay.peerRelayDatagramHub?.activeFlowCount).toBe(0);
  });
});
