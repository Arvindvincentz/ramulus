/**
 * Two loopback Relay processes, one actual Host and one paired SDK client.
 * Change propagation delay without dropping either session. Run from repo root.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { executeCommand } from "../apps/host/src/application/commands.ts";
import { createMemoizedPeerRouteFetch, observePeerEvents } from "../apps/host/src/connections/peers.ts";
import { loadOrCreateRelayKey } from "../apps/host/src/connections/relay-key.ts";
import { startConfiguredRelay } from "../apps/host/src/connections/relay-runtime.ts";
import { createHost } from "../apps/host/src/host.ts";
import { createApp } from "../apps/host/src/server.ts";
import { createControlledAdapter, fullCaps } from "../apps/host/src/testing/controlled-adapter.ts";
import { RelayProvisioning } from "../apps/relay/src/provisioning.ts";
import { createRelayServer } from "../apps/relay/src/service.ts";
import {
  createRemoteHostConnection,
  inspectHostInvitation,
  prepareDeviceRedemption,
  type RouteFetch,
  redeemHostInvitation,
} from "../packages/client/src/remote-host.ts";
import { relayPublicKey } from "../packages/relay-transport/src/index.ts";

const ip = "127.0.0.1";
const root = mkdtempSync(join(tmpdir(), "relay-regions-"));
const host = createHost(
  {
    home: root,
    dataDir: join(root, "host"),
    personalDir: join(root, "personal"),
    host: ip,
    port: 0,
    webDist: null,
    hostName: "Regions",
  },
  {
    adapters: [createControlledAdapter("codex", fullCaps)],
    probeOnStart: false,
    nativeSyncHome: root,
    env: { HOME: root, PATH: process.env.PATH, RAMULUS_HOME: root, RAMULUS_SPACES_DIR: join(root, "spaces") },
  },
);
const secret = randomBytes(32).toString("base64url");
const sockets = new Set<Socket>();
const timers = new Set<ReturnType<typeof setTimeout>>();
const stop = new AbortController();
const origin = (server: Server) => {
  const address = server.address();
  assert(address && typeof address !== "string");
  return `ws://${ip}:${address.port}`;
};
function region(delay: number) {
  const provisioning = new RelayProvisioning({ masterSecret: secret });
  const relay = createRelayServer({ provisioning });
  const client = createServer((socket) => {
    const remote = connect(Number(new URL(origin(relay.server)).port), ip);
    for (const [a, b] of [
      [socket, remote],
      [remote, socket],
    ] as const) {
      sockets.add(a);
      a.on("error", () => a.destroy());
      a.on("close", () => {
        sockets.delete(a);
        b.destroy();
      });
      let next = 0;
      a.on("data", (chunk) => {
        const now = Date.now();
        next = Math.max(next, now + edge.delay);
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (!b.destroyed) b.write(chunk);
        }, next - now);
        timers.add(timer);
      });
    }
  });
  const edge = { provisioning, relay, client, delay };
  return edge;
}
const a = region(2),
  b = region(45);
const regions = [a, b];
async function until(check: () => boolean) {
  const end = Date.now() + 12000;
  while (!check()) {
    if (Date.now() > end) throw new Error("Timed out waiting for a regional handoff");
    await sleep(25);
  }
}
let connector: Awaited<ReturnType<typeof startConfiguredRelay>> = null;
let conn: ReturnType<typeof createRemoteHostConnection> | undefined;
let observer: Promise<void> | undefined;
let release = () => {};
const paused = new Promise<void>((resolve) => {
  release = resolve;
});
try {
  for (const { client, relay } of regions) {
    relay.server.listen(0, ip);
    await once(relay.server, "listening");
    client.listen(0, ip);
    await once(client, "listening");
  }
  const publicKey = relayPublicKey(await loadOrCreateRelayKey(host.config.dataDir));
  const tokens = a.provisioning.deriveTokens(host.hostId, publicKey);
  const app = createApp(host, { relay: true });
  let held = false,
    writes = 0;
  connector = await startConfiguredRelay(
    host,
    {
      RAMULUS_RELAY_URL: origin(a.relay.server),
      RAMULUS_RELAY_ADDITIONAL_URLS: origin(b.relay.server),
      RAMULUS_RELAY_ACCESS_TOKEN: tokens.accessToken,
      RAMULUS_RELAY_REGISTRATION_TOKEN: tokens.registrationToken,
    },
    async (request, relayPeer) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/commands") writes++;
      const result = await app.fetch(request, { relayPeer });
      if (!path.endsWith("/file-preview") || !result.body) return result;
      let total = 0;
      return new Response(
        result.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            async transform(part, controller) {
              total += part.length;
              if (total >= 512 * 1024) {
                held = true;
                await paused;
              }
              controller.enqueue(part);
            },
          }),
        ),
        { status: result.status, headers: result.headers },
      );
    },
  );
  await until(() => !!connector?.connected);
  const project = await executeCommand(host, { type: "project.create", name: "Original", commandId: "setup-regions" });
  const projectId = project.result?.projectId;
  assert(projectId);
  const folder = join(root, "fixture");
  mkdirSync(folder);
  const bytes = randomBytes(1024 * 1024);
  writeFileSync(join(folder, "image.png"), bytes);
  const workspaceId = (
    await executeCommand(host, {
      type: "workspace.add",
      commandId: "region-fixture",
      path: folder,
      name: "Trial",
      projectId,
    })
  ).result?.workspaceId;
  assert(workspaceId);
  const invitation = host.devices.issue({
    scope: "full",
    workspaceIds: [],
    capabilities: ["read", "operate"],
    relay: true,
  });
  assert(invitation);
  invitation.routes = invitation.routes
    .filter((r) => r.kind === "relay")
    .map((r) => {
      const edge = regions.find((item) => origin(item.relay.server) === r.origin);
      assert(edge);
      return { ...r, origin: origin(edge.client) };
    });
  assert.equal(invitation.routes.length, 2);
  const native = createMemoizedPeerRouteFetch(join(root, "client"));
  const paths: string[] = [];
  const adapter: RouteFetch = Object.assign((route: Parameters<RouteFetch>[0], hostId: string): typeof fetch => {
    const send = native(route, hostId);
    return (input, init) => {
      paths.push((route.origin === origin(a.client) ? "A" : "B") + new URL(String(input)).pathname);
      return send(input, init);
    };
  }, native);
  let echoes = 0;
  adapter.relaySession = (route, id) => {
    const session = native.relaySession?.(route, id);
    if (!session?.ping) return session;
    const ping = session.ping;
    return {
      ...session,
      ping: (ms) => {
        echoes++;
        return ping(ms);
      },
    };
  };
  const inspected = await inspectHostInvitation(invitation, adapter);
  const redemption = await prepareDeviceRedemption(inspected, "Regions");
  const binding = await redeemHostInvitation(invitation, redemption, adapter);
  conn = createRemoteHostConnection(binding, adapter);
  const active = conn;
  active.start();
  const snap = await active.client.snapshot();
  assert.equal(snap.host.id, host.hostId);
  const read = async (edge: string) => {
    const now = performance.now();
    const grant = await active.client.deviceGrant?.();
    assert.equal(grant?.id, binding.grant.id);
    assert.equal(
      paths.filter((p) => p.endsWith("/device-session/grant")).at(-1),
      `${edge}/api/host/device-session/grant`,
    );
    return Math.round(performance.now() - now);
  };
  await read("A");
  const events: string[] = [];
  observer = (async () => {
    for await (const event of observePeerEvents(active, snap.seq, stop.signal, {
      streamId: "region-watch",
      focus: [],
      profile: "constrained",
    })) {
      if (event.type === "project.upserted" && event.project.id === projectId) events.push(event.project.name);
    }
  })();
  void observer.catch(() => {});
  await until(() => paths.includes("A/api/events"));
  const rename = async (name: string) => {
    const receipt = await active.client.command("project.rename", { projectId, name }, `region-${name}`);
    assert.equal(receipt.status, "accepted");
    await until(() => events.includes(name));
  };
  await rename("before");
  const downloading = active.client.readFilePreview(workspaceId, "image.png", AbortSignal.timeout(30000));
  void downloading.catch(() => {});
  await until(() => held);
  a.delay = 55;
  b.delay = 3;
  paths.length = 0;
  let handoffs = 0;
  active.subscribe((changed) => {
    if (changed) handoffs++;
  });
  // Real reads must wake the comparison. Do not trigger recheck manually.
  const start = performance.now();
  const baseline = [await read("A"), await read("A"), await read("A")];
  const beforeMs = baseline.sort((x, y) => x - y)[1];
  assert.equal(handoffs, 0);
  await read("A");
  await until(() => handoffs === 1 && paths.includes("B/api/events"));
  const switchMs = Math.round(performance.now() - start);
  const afterMs = [await read("B"), await read("B"), await read("B")].sort((x, y) => x - y)[1];
  await rename("after");
  release();
  const file = await downloading;
  assert(Buffer.from(await file.arrayBuffer()).equals(bytes));
  assert.deepEqual(events, ["before", "after"]);
  assert.equal(writes, 2);
  assert.equal(echoes, 2);
  const proofs = paths.filter((p) => p.endsWith("/api/host/identity"));
  assert.equal(proofs.filter((p) => p.startsWith("A")).length, 2);
  assert.equal(proofs.filter((p) => p.startsWith("B")).length, 2);
  console.log(
    JSON.stringify({
      beforeMs,
      afterMs,
      switchMs,
      handoffs,
      writes,
      proofs: proofs.length,
      echoes,
      events,
      drainedBytes: file.size,
    }),
  );
} finally {
  release();
  stop.abort();
  await observer?.catch(() => {});
  conn?.stop();
  await connector?.close();
  for (const timer of timers) clearTimeout(timer);
  for (const socket of sockets) socket.destroy();
  for (const edge of regions) {
    edge.client.close();
    await edge.relay.close();
  }
  await host.close();
  rmSync(root, { recursive: true, force: true });
}
