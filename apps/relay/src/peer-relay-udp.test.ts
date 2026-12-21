import { createSocket, type Socket } from "node:dgram";
import { once } from "node:events";
import {
  decodePeerRelayDatagram,
  encodePeerRelayDatagramData,
  encodePeerRelayDatagramHello,
  generateRelayKey,
  importRelayKey,
  PeerRelayDescriptor,
  peerRelayDescriptorPayload,
} from "@ramulus/relay-transport";
import { afterEach, describe, expect, it } from "vitest";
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

function send(socket: Socket, bytes: Uint8Array<ArrayBuffer>, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.send(bytes, port, "127.0.0.1", (error) => (error ? reject(error) : resolve()));
  });
}

function nextDatagram(socket: Socket): Promise<Buffer> {
  return new Promise((resolve) => socket.once("message", (message) => resolve(message)));
}

describe("Relay UDP Peer Relay listener", () => {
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
    relay.server.listen(0, "127.0.0.1");
    await once(relay.server, "listening");
    const udp = relay.peerRelayUdp;
    if (!udp) throw new Error("UDP listener was not created");
    if (typeof udp.address() === "string") await once(udp, "listening");
    const address = udp.address();
    if (typeof address === "string") throw new Error("UDP listener did not expose an address");

    const source = createSocket("udp4");
    const target = createSocket("udp4");
    source.bind(0, "127.0.0.1");
    target.bind(0, "127.0.0.1");
    await Promise.all([once(source, "listening"), once(target, "listening")]);
    const sourceAddress = source.address();
    const targetAddress = target.address();
    if (typeof sourceAddress === "string" || typeof targetAddress === "string") throw new Error("UDP bind failed");

    const unsigned = {
      version: 1 as const,
      peerRelayId: "udp-peer-relay-1",
      peerRelayPublicKey: host.publicKey,
      endpoint: `udp://127.0.0.1:${address.port}`,
      transport: "udp" as const,
      sourceDeviceKey: host.publicKey,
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

    const sourceWaiting = nextDatagram(source);
    await send(source, encodePeerRelayDatagramHello("source", descriptor), address.port);
    expect(decodePeerRelayDatagram(await sourceWaiting)).toMatchObject({ kind: "ack", ready: false });

    const sourceReady = nextDatagram(source);
    const targetReady = nextDatagram(target);
    await send(target, encodePeerRelayDatagramHello("target", descriptor), address.port);
    expect(decodePeerRelayDatagram(await sourceReady)).toMatchObject({ kind: "ack", ready: true });
    expect(decodePeerRelayDatagram(await targetReady)).toMatchObject({ kind: "ack", ready: true });

    const forwarded = nextDatagram(target);
    await send(
      source,
      encodePeerRelayDatagramData("source", descriptor.bindingToken, 0, new Uint8Array([7, 8, 9])),
      address.port,
    );
    const forwardedMessage = decodePeerRelayDatagram(await forwarded);
    expect(forwardedMessage).toMatchObject({
      kind: "data",
      role: "target",
      sequence: 0,
    });
    expect(forwardedMessage?.kind === "data" ? [...forwardedMessage.payload] : []).toEqual([7, 8, 9]);

    source.close();
    target.close();
  });
});
