import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  generateRelayKey,
  importRelayKey,
  PeerRelayDescriptor,
  PeerRelayPacketChannel,
  peerRelayDescriptorPayload,
  RELAY_PEER_PATH,
  RELAY_PROTOCOL,
  RELAY_TOKEN_PROTOCOL,
} from "@ramulus/relay-transport";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket as WsClient } from "ws";
import { relayWebSocketBinaryChannel } from "./peer-relay.ts";
import { createRelayServer } from "./service.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function startRelay() {
  const host = await generateRelayKey();
  const hostId = "peer-relay-ws-host";
  const registrationToken = randomBytes(32).toString("base64url");
  const accessToken = randomBytes(32).toString("base64url");
  const relay = createRelayServer({
    routes: new Map([[hostId, { registrationToken, accessToken, hostPublicKey: host.publicKey }]]),
  });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const address = relay.server.address();
  if (!address || typeof address === "string") throw new Error("Relay did not bind");
  const origin = `ws://127.0.0.1:${address.port}`;
  cleanups.push(() => relay.close());
  return { relay, host, hostId, accessToken, origin };
}

async function openPeerSocket(origin: string, hostId: string, accessToken: string, endpoint: "source" | "target") {
  const socket = new WsClient(`${origin}${RELAY_PEER_PATH}?host=${hostId}&role=peer&endpoint=${endpoint}`, [
    RELAY_PROTOCOL,
    `${RELAY_TOKEN_PROTOCOL}${accessToken}`,
  ]);
  await once(socket, "open");
  return socket;
}

describe("Peer Relay WebSocket endpoint", () => {
  it("pairs two authenticated legs and forwards opaque binary packets", async () => {
    const link = await startRelay();
    const sourceKey = await generateRelayKey();
    const descriptorBase = {
      version: 1 as const,
      peerRelayId: "peer-relay-node-1",
      peerRelayPublicKey: link.host.publicKey,
      endpoint: link.origin,
      transport: "quic" as const,
      sourceDeviceKey: sourceKey.publicKey,
      targetHostId: link.hostId,
      targetHostPublicKey: link.host.publicKey,
      grantId: "grant-peer-relay",
      instanceId: "instance-peer-relay",
      dataEpoch: "epoch-peer-relay",
      bindingToken: randomBytes(32).toString("base64url"),
      expiresAt: Date.now() + 60_000,
    };
    const signature = await importRelayKey(link.host.privateKey).sign(peerRelayDescriptorPayload(descriptorBase));
    const descriptor = PeerRelayDescriptor.parse({
      ...descriptorBase,
      signature: btoa(String.fromCharCode(...signature))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, ""),
    });
    const source = await openPeerSocket(link.origin, link.hostId, link.accessToken, "source");
    const target = await openPeerSocket(link.origin, link.hostId, link.accessToken, "target");
    source.send(JSON.stringify({ type: "peer-relay.hello", endpoint: "source", descriptor }));
    target.send(JSON.stringify({ type: "peer-relay.hello", endpoint: "target", descriptor }));
    await new Promise((resolve) => setTimeout(resolve, 30));

    const received: Uint8Array[] = [];
    const sourceChannel = new PeerRelayPacketChannel(relayWebSocketBinaryChannel(source), {
      flowId: descriptor.bindingToken,
    });
    const targetChannel = new PeerRelayPacketChannel(relayWebSocketBinaryChannel(target), {
      flowId: descriptor.bindingToken,
      onPacket: (packet) => received.push(packet.payload),
    });
    sourceChannel.send(new Uint8Array([0xaa, 0xbb, 0xcc]) as Uint8Array<ArrayBuffer>);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(received.map((payload) => [...payload])).toEqual([[0xaa, 0xbb, 0xcc]]);
    sourceChannel.close();
    targetChannel.close();
  });
});
