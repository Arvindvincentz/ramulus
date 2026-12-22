/**
 * Isolated native Peer Relay acceptance. Run with pnpm exec node scripts/bench-peer-relay.ts.
 * Both transports use real loopback sockets. Delay is injected only on the
 * device WebSocket leg. No public STUN, external Hosts, or saved credentials.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { executeCommand } from "../apps/host/src/application/commands.ts";
import { isDirectPeerRequest } from "../apps/host/src/connections/direct.ts";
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
  encodeHostInvitation,
  inspectHostInvitation,
  prepareDeviceRedemption,
  redeemHostInvitation,
} from "../packages/client/src/remote-host.ts";
import { DIRECT_STUN_URLS, DirectFailureReason } from "../packages/core/src/index.ts";
import { relayPublicKey } from "../packages/relay-transport/src/index.ts";
import { measureDownloads } from "./peer-download-fixture.ts";
import { localIceAddresses, localPeerNat } from "./peer-nat-fixture.ts";
import { measureUploads } from "./peer-upload-fixture.ts";

const browser = process.argv.includes("--browser");
const bidirectional = process.argv.includes("--bidirectional");
const upload = bidirectional || process.argv.includes("--upload");
const duplex = upload && process.argv.includes("--duplex");
const twoHosts = process.argv.includes("--hosts");
const direct = process.argv.includes("--direct");
const reclaim = process.argv.includes("--reclaim");
const remoteWake = process.argv.includes("--remote-wake");
const symmetric = process.argv.includes("--symmetric") || (twoHosts && remoteWake);
const mixed = process.argv.includes("--mixed");
const lostMapping = process.argv.includes("--lost-mapping");
const wakeDuringWrite = process.argv.includes("--wake-write");
const useNat = process.argv.includes("--nat") || symmetric || mixed || lostMapping || wakeDuringWrite;
const answerStunDelayMs = Number(process.argv.find((v) => v.startsWith("--answer-stun-delay="))?.split("=")[1] ?? 0);
assert(Number.isInteger(answerStunDelayMs) && answerStunDelayMs >= 0 && answerStunDelayMs <= 5000);
if (answerStunDelayMs) assert(useNat);
const localAddresses = localIceAddresses(browser);
const nat = useNat
  ? await localPeerNat(symmetric ? "symmetric" : mixed ? "mixed" : "normal", answerStunDelayMs, localAddresses)
  : undefined;
nat?.setBlocked(reclaim);
let directAvailable = direct || process.argv.includes("--direct-only") || !!nat || twoHosts;
// Same-process STUN only. Tests never contact public discovery servers.
Reflect.set(DIRECT_STUN_URLS, "length", 0);
nat?.urls.forEach((url, i) => {
  Reflect.set(DIRECT_STUN_URLS, i, url);
});
const directOnly = process.argv.includes("--direct-only");
const silentStun = process.argv.includes("--silent-stun") ? createSocket("udp4") : undefined;
if (silentStun) {
  assert(nat);
  const bound = once(silentStun, "listening");
  silentStun.bind(0, "127.0.0.1");
  await bound;
  Reflect.set(DIRECT_STUN_URLS, DIRECT_STUN_URLS.length, `stun:127.0.0.1:${silentStun.address().port}`);
}
const blip = process.argv.includes("--direct-blip");
const sustainDirect = process.argv.includes("--sustain-direct");
const staleMapping = process.argv.includes("--stale-mapping");
const delayedIce = process.argv.includes("--delayed-ice");
const noTrickle = process.argv.includes("--no-trickle");
const relayChain = process.argv.includes("--relay-chain");
if (delayedIce || noTrickle) assert(staleMapping && !(delayedIce && noTrickle));
if (relayChain) assert(twoHosts && reclaim && nat && !directOnly && !symmetric);
if (staleMapping) assert(nat && directOnly && twoHosts && !symmetric && !reclaim);
if (blip) assert(nat && directOnly && (twoHosts || (browser && direct)));
if (sustainDirect) assert(nat && directOnly && twoHosts);
const root = mkdtempSync(join(tmpdir(), "peer-udp-"));
if (upload) {
  if (process.platform === "win32") throw new Error("The terminal fixture requires a POSIX shell");
  Object.assign(process.env, { HOME: root, SHELL: "/bin/sh", ZDOTDIR: root });
}
const ip = "127.0.0.1";
const env = { HOME: root, PATH: process.env.PATH, RAMULUS_HOME: root, RAMULUS_SPACES_DIR: join(root, "spaces") };
const host = createHost(
  {
    home: root,
    dataDir: join(root, "host"),
    personalDir: join(root, "personal"),
    host: ip,
    port: 0,
    webDist: null,
    hostName: "UDP trial",
  },
  {
    adapters: [createControlledAdapter("codex", fullCaps)],
    probeOnStart: false,
    nativeSyncHome: root,
    ...(upload ? { ptyHolder: { mode: "off" as const } } : {}),
    env,
  },
);
const provisioning = new RelayProvisioning({ masterSecret: randomBytes(32).toString("base64url") });
const relay = createRelayServer({
  provisioning,
  peerRelayUdp: directOnly ? null : { host: ip, port: 0, webRtc: browser },
});
const sockets = new Set<Socket>();
const eventsStop = new AbortController();
let observation: Promise<void> | undefined;
const timers = new Set<ReturnType<typeof setTimeout>>();
const equal = process.argv.includes("--equal");
const bulk = upload || process.argv.includes("--bulk");
const wsOnly = upload || process.argv.includes("--ws-only");
const parallel = Number(process.argv.find((arg) => arg.startsWith("--parallel="))?.slice(11) ?? (upload ? 3 : 0));
if (upload) assert(parallel > 0);
assert(Number.isInteger(parallel) && parallel >= 0 && parallel <= 8);
if (parallel) assert(bulk && wsOnly && !twoHosts);
const metered = process.argv.includes("--metered");
const fixedCadence = upload || process.argv.includes("--fixed-cadence");
const resetChannel = process.argv.includes("--reset-channel");
const useAttachment = process.argv.includes("--attachment");
const cut = resetChannel || process.argv.includes("--cut");
let disconnect: (() => void) | undefined;
let resetAt = 0;
const replaceOnResume = process.argv.includes("--replace-on-resume");
const meterOnResume = process.argv.includes("--meter-on-resume");
const firstFile = useAttachment || cut || replaceOnResume || meterOnResume || process.argv.includes("--first-file");
const cold = firstFile || process.argv.includes("--cold");
const limitMbps = Number(process.argv.find((v) => v.startsWith("--mbps="))?.slice(7) ?? 0);
assert(Number.isFinite(limitMbps) && limitMbps >= 0 && limitMbps <= 1000);
const downMbps = Number(process.argv.find((v) => v.startsWith("--down-mbps="))?.slice(12) ?? limitMbps);
assert(Number.isFinite(downMbps) && downMbps >= 0 && downMbps <= 1000);
const dipMbps = Number(process.argv.find((v) => v.startsWith("--dip-mbps="))?.slice(11) ?? 0);
const dipLeg = process.argv.find((v) => v.startsWith("--dip-leg="))?.slice(10) ?? "both";
assert(dipLeg === "up" || dipLeg === "down" || dipLeg === "both");
assert(Number.isFinite(dipMbps) && dipMbps >= 0);
if (dipMbps) {
  assert(bidirectional && (dipLeg === "down" || dipMbps < limitMbps) && (dipLeg === "up" || dipMbps < downMbps));
} else assert(dipLeg === "both");
let dipStart = Infinity;
function armDip() {
  dipStart = performance.now() + 1000;
}
// Integrate the available bytes across both rate changes. This includes
// records queued before a transition whose transmission crosses it.
function finishAt(at: number, bytes: number, rate: number, useDip: boolean) {
  if (!rate) return at;
  const normal = rate * 125;
  if (useDip && at < dipStart + 3000) {
    const before = Math.min(bytes, Math.max(0, dipStart - at) * normal);
    at += before / normal;
    bytes -= before;
    const slow = dipMbps * 125;
    const during = Math.min(bytes, Math.max(0, dipStart + 3000 - at) * slow);
    at += during / slow;
    bytes -= during;
  }
  return at + bytes / normal;
}
let upstreamMs = 0;
let downstreamMs = 0;
const queuePeaks = () => {
  if (dipMbps)
    assert(Number.isFinite(dipStart) && performance.now() >= dipStart + 3000, "Transfer ended before recovery");
  return {
    downMbps,
    maxUpMs: Math.round(upstreamMs),
    maxDownMs: Math.round(downstreamMs),
    ...(dipMbps ? { dipMbps, dipLeg, dipAtMs: 1000, restoredAtMs: 4000 } : {}),
  };
};
let queueMs = 0;
const delayMs = Number(process.argv.find((v) => v.startsWith("--delay="))?.slice(8) ?? 25);
assert(Number.isInteger(delayMs) && delayMs >= 0 && delayMs <= (browser && direct ? 350 : 250));
let latency = equal ? 0 : browser && direct ? delayMs : 25;
const proofDelayMs = Number(process.argv.find((v) => v.startsWith("--direct-proof-delay="))?.split("=")[1] ?? 0);
const slowDirect = process.argv.includes("--slow-direct");
const directDelay = Number(process.argv.find((arg) => arg.startsWith("--direct-delay="))?.split("=")[1] ?? 0);
assert(Number.isInteger(directDelay) && directDelay >= 0 && directDelay <= 100);
if (directDelay) assert(nat && browser && direct && directOnly && !slowDirect);
const repeatDirect = process.argv.includes("--repeat-direct");
if (repeatDirect) assert(!bulk && !twoHosts && !reclaim && !slowDirect && (direct || directOnly));
const awaitRetry = process.argv.includes("--await-retry");
assert(Number.isInteger(proofDelayMs) && proofDelayMs >= 0 && proofDelayMs <= 2500);
if (proofDelayMs) assert(!bulk && (direct || directOnly || twoHosts || reclaim));
if (awaitRetry) assert(proofDelayMs && !browser && !twoHosts && directOnly && nat && !slowDirect);
if (slowDirect) assert(!bulk && !browser && !twoHosts && directOnly && nat && !reclaim);
let directProofs = 0;
let datagramDelay = slowDirect ? 55 : directDelay;
const tap = directOnly ? null : createSocket("udp4");
const legs = new Map<string, UdpSocket>();
let lossEvery = 0;
let packets = 0;
let dropped = 0;
let delivered = 0;
let blackhole = false;
function deliverDatagram(data: Buffer, send: () => void) {
  if (cut && lossEvery) {
    if (delivered >= 768 * 1024) {
      if (resetChannel && disconnect) {
        resetAt = performance.now();
        disconnect();
        disconnect = undefined;
      }
      dropped++;
      return;
    }
    if (data.length > 800) delivered += data.length;
  }
  if (!cut && lossEvery && data.length > 800 && ++packets % lossEvery === 0) {
    dropped++;
    return;
  }
  if (!datagramDelay) return send();
  const timer = setTimeout(() => {
    timers.delete(timer);
    send();
  }, datagramDelay);
  timers.add(timer);
}
nat?.setDelivery(deliverDatagram);
const proxy = createServer((client) => {
  const remote = connect(port(relay.server), ip);
  for (const [a, b] of [
    [client, remote],
    [remote, client],
  ] as const) {
    sockets.add(a);
    a.on("error", () => a.destroy());
    a.on("close", () => {
      sockets.delete(a);
      b.destroy();
    });
    const rate = a === client ? limitMbps : downMbps;
    const useDip = dipMbps > 0 && (dipLeg === "both" || dipLeg === (a === client ? "up" : "down"));
    let next = 0;
    // Timers with different delays can fire in the same tick in either
    // order. Drain the TCP byte stream in arrival order, even under load.
    const queued: { data: Buffer; due: number }[] = [];
    const pump = () => {
      const now = performance.now();
      while (queued[0] && queued[0].due <= now) {
        const chunk = queued.shift();
        if (chunk && !b.destroyed) b.write(chunk.data);
      }
      if (!queued[0]) return;
      const timer = setTimeout(
        () => {
          timers.delete(timer);
          pump();
        },
        Math.max(1, Math.ceil(queued[0].due - now)),
      );
      timers.add(timer);
    };
    a.on("data", (data: Buffer) => {
      const now = performance.now();
      next = finishAt(Math.max(now, next), data.length, rate, useDip);
      if (a === client) upstreamMs = Math.max(upstreamMs, next - now);
      else downstreamMs = Math.max(downstreamMs, next - now);
      queueMs = Math.max(queueMs, next - now);
      queued.push({ data, due: next + latency });
      if (queued.length === 1) pump();
    });
  }
});
function port(server: ReturnType<typeof createServer>) {
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return addr.port;
}
async function until(check: () => boolean, timeoutMs = 10_000) {
  for (let i = 0; i < timeoutMs / 20; i++) {
    if (check()) return;
    await sleep(20);
  }
  throw new Error("Peer path transition timed out");
}
let connector: Awaited<ReturnType<typeof startConfiguredRelay>> = null;
let conn: ReturnType<typeof createRemoteHostConnection> | undefined;
try {
  const udp = relay.peerRelayUdp;
  const relayPackets = () => relay.peerRelayDatagramHub?.forwardedPackets ?? 0;
  assert.equal(Boolean(udp), !directOnly);
  assert.equal(Boolean(relay.peerRelayDatagramHub), !directOnly);
  const listen = once(udp ?? relay.server, "listening");
  relay.server.listen(0, ip);
  await listen;
  proxy.listen(0, ip);
  await once(proxy, "listening");
  if (tap && udp) {
    const udpPort = udp.address().port;
    const bound = once(tap, "listening");
    tap.bind(0, ip);
    await bound;
    tap.on("message", (msg, remote) => {
      if (!localAddresses.has(remote.address)) return;
      const key = `${remote.address}:${remote.port}`;
      let leg = legs.get(key);
      if (!leg) {
        leg = createSocket("udp4");
        legs.set(key, leg);
        leg.on("message", (bytes, from) => {
          if (from.port !== udpPort || from.address !== ip || blackhole) return;
          deliverDatagram(bytes, () => tap.send(bytes, remote.port, remote.address));
        });
        leg.bind(0, ip);
      }
      if (!blackhole) leg.send(msg, udpPort, ip);
    });
  }
  const endpoint = tap ? `udp://${ip}:${tap.address().port}` : undefined;
  const publicKey = relayPublicKey(await loadOrCreateRelayKey(host.config.dataDir));
  const tokens = provisioning.deriveTokens(host.hostId, publicKey);
  const app = createApp(host, { relay: true });
  const paths: string[] = [];
  let fullOffers = 0;
  const resumeOffsets: number[] = [];
  const binaryRoute = (path: string) =>
    useAttachment ? path.includes("/api/attachments/") : path.endsWith("/file-preview");
  let hostDigests = 0;
  let statusOnResume: number | undefined;
  let replacement: Buffer | undefined;
  let held = false;
  let writeEntered = false;
  let releaseBody = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseBody = resolve;
  });
  connector = await startConfiguredRelay(
    host,
    {
      RAMULUS_RELAY_URL: `ws://${ip}:${port(relay.server)}`,
      RAMULUS_RELAY_ACCESS_TOKEN: tokens.accessToken,
      RAMULUS_RELAY_REGISTRATION_TOKEN: tokens.registrationToken,
      ...(endpoint ? { RAMULUS_RELAY_PEER_UDP_ENDPOINT: endpoint } : {}),
      ...(browser ? { RAMULUS_RELAY_PEER_WEBRTC: "1" } : {}),
    },
    async (req, peer) => {
      const path = new URL(req.url).pathname;
      if (bulk && peer && binaryRoute(path) && req.headers.has("range")) {
        const region = req.headers.get("range")?.match(/^bytes=(\d+)-(\d+)$/);
        const offset = Number(region?.[1]);
        assert.equal(Number(region?.[2]), binary.length - 1);
        assert(Number.isSafeInteger(offset) && offset >= 0 && offset < binary.length);
        resumeOffsets.push(offset);
        if (replaceOnResume) {
          // Keep the original open file descriptor intact, while a subsequent
          // range resolves the same name to a different file of identical size.
          replacement = randomBytes(binary.length);
          writeFileSync(join(folder, "replacement.png"), replacement);
          renameSync(join(folder, "replacement.png"), join(folder, "unseen.png"));
        }
        if (meterOnResume) host.remoteAccess.setRelayStatus({ tier: "free" });
      }
      paths.push((peer ? "ws" : isDirectPeerRequest(req) ? "direct" : "udp") + path);
      if (!directAvailable && path.endsWith("/session/direct")) return new Response(null, { status: 403 });
      if (nat && path.startsWith("/api/host/session/direct")) {
        if (path.endsWith("/ice")) {
          if (noTrickle) return new Response(null, { status: 405 });
          // Hold the first three polls across the initial refresh window.
          if (delayedIce && paths.filter((p) => p === "ws/api/host/session/direct/ice").length <= 3) {
            await sleep(1_200);
            return Response.json({ candidates: [], endOfCandidates: false });
          }
        } else if (noTrickle && !(await req.clone().json()).trickle) fullOffers++;
        return nat.response(await app.fetch(await nat.request(req), { relayPeer: peer }));
      }
      const response = await app.fetch(req, { relayPeer: peer });
      // A one-off delay outside Server-Timing models a slow first proof
      // without slowing the mux echoes on the authenticated data channel.
      if (path === "/api/host/identity" && !peer && isDirectPeerRequest(req)) {
        directProofs++;
        if (proofDelayMs && directProofs === 1) await sleep(proofDelayMs);
      }
      if ((parallel || (repeatDirect && peer)) && binaryRoute(path))
        assert.equal(response.headers.get("x-ramulus-relay-metered"), metered ? "1" : "0");
      if (bulk && peer && binaryRoute(path) && req.headers.has("range")) statusOnResume = response.status;
      if (bulk && binaryRoute(path) && response.headers.has("repr-digest")) {
        assert(peer && req.headers.has("range") && req.headers.get("want-repr-digest") === "sha-256=10");
        assert.equal(
          response.headers.get("repr-digest"),
          `sha-256=:${createHash("sha256")
            .update(replacement ?? binary)
            .digest("base64")}:`,
        );
        hostDigests++;
      }
      if (wakeDuringWrite && path === "/api/commands" && !peer) {
        writeEntered = true;
        await gate;
      }
      if (repeatDirect && isDirectPeerRequest(req) && binaryRoute(path) && response.body) {
        // Limit the Direct file body to 16 Mbps without delaying the
        // authenticated control channel or its path probes.
        const body = response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            async transform(chunk, controller) {
              await sleep(Math.ceil(chunk.byteLength / 2000));
              controller.enqueue(chunk);
            },
          }),
        );
        return new Response(body, { headers: response.headers, status: response.status });
      }
      if (browser && (reclaim || bulk) && !peer && path.endsWith("/file-preview") && response.body) {
        let sent = 0;
        const body = response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            async transform(chunk, controller) {
              sent += chunk.length;
              if (sent >= (bulk ? 512 * 1024 : 2 * 1024 * 1024)) {
                held = true;
                await gate;
              }
              controller.enqueue(chunk);
            },
          }),
        );
        return new Response(body, { headers: response.headers, status: response.status });
      }
      return response;
    },
  );
  await until(() => !!connector?.connected);
  if ((parallel || repeatDirect) && metered) {
    // The loopback Relay advertises self-hosting. Its initial metadata
    // and edge RTT callbacks may arrive after connected. Keep the test
    // Host on the selected tier through those updates and later pings.
    const publishStatus = host.remoteAccess.setRelayStatus.bind(host.remoteAccess);
    host.remoteAccess.setRelayStatus = (status) => publishStatus({ ...status, tier: "free" });
    host.remoteAccess.setRelayStatus({ tier: "free" });
  }
  const project = await executeCommand(host, {
    type: "project.create",
    commandId: "peer-trial-project",
    name: "Peer trial",
  });
  const projectId = project.result?.projectId;
  assert(projectId);
  const folder = join(root, "fixture");
  mkdirSync(folder);
  const binary = randomBytes(repeatDirect ? 768 * 1024 : 4 * 1024 * 1024);
  writeFileSync(join(folder, "fixture.png"), binary);
  const batch = Array.from({ length: upload && !bidirectional ? 0 : parallel }, (_, index) => {
    const name = `sample-${index}.png`;
    const bytes = randomBytes(binary.length);
    writeFileSync(join(folder, name), bytes);
    return { name, bytes };
  });
  if (bulk && cold) writeFileSync(join(folder, "unseen.png"), binary);
  const workspace = await executeCommand(host, {
    type: "workspace.add",
    commandId: "peer-trial-workspace",
    path: folder,
    projectId,
    name: "Test",
  });
  const workspaceId = workspace.result?.workspaceId;
  assert(workspaceId);
  const wsId: string = workspaceId;
  const projectKey: string = projectId;
  function checkUploads(stored: { id: string; expected: string }[], offset: number) {
    const hits = paths.slice(offset);
    assert.equal(host.remoteAccess.isFreeRelayTier(), metered);
    assert.equal(stored.length, parallel);
    assert.equal(new Set(stored.map((file) => file.id)).size, parallel);
    for (const { id, expected } of stored) {
      const record = host.attachments.get(id);
      assert(record);
      const bytes = readFileSync(record.filePath);
      assert.equal(bytes.length, binary.length);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), expected);
    }
    assert.equal(hits.filter((p) => p === `ws/api/workspaces/${wsId}/attachments`).length, parallel);
    assert.equal(
      hits.filter((p) => p.startsWith("ws/") && p.endsWith("/file-preview")).length,
      bidirectional ? parallel : 0,
    );
    assert.equal(hits.filter((p) => p === "ws/api/commands").length, 1);
    assert.equal(hits.filter((p) => p === "ws/api/events").length, 1);
    assert.equal(hits.filter((p) => p.endsWith("/stream-duplex")).length, duplex ? 1 : 0);
    if (duplex) assert(!hits.some((p) => p.endsWith("/input")));
    assert(hits.every((p) => p.startsWith("ws/")));
  }
  function repeatedFileRoutes() {
    const routes = paths.filter(binaryRoute).map((p) => p.split("/")[0]);
    assert.equal(routes.length, 5);
    assert.deepEqual(routes.slice(0, 4), ["ws", "direct", "direct", "direct"]);
    assert(routes[4] === "direct" || routes[4] === "ws");
    if (metered) assert.equal(routes[4], "direct");
    return { repeatDirect, metered, routes, fileBytes: binary.length };
  }
  const attachment = useAttachment
    ? await host.attachments.createAsync(wsId, {
        kind: "file",
        name: "fixture.bin",
        mime: "application/octet-stream",
        bytes: binary,
      })
    : undefined;
  const invitation = host.devices.issue({
    scope: "full",
    workspaceIds: [],
    capabilities: ["read", "operate"],
    relay: true,
  });
  assert(invitation);
  invitation.routes = invitation.routes
    .filter((r) => r.kind === "relay")
    .map((r) => ({ ...r, origin: `ws://${ip}:${port(proxy)}` }));
  assert.equal(invitation.routes.length, 1);
  if (twoHosts) {
    const home = join(root, "source");
    mkdirSync(home);
    const source = createHost(
      {
        home,
        dataDir: join(home, "host"),
        personalDir: join(home, "personal"),
        host: ip,
        port: 0,
        webDist: null,
        hostName: "Source",
      },
      {
        adapters: [createControlledAdapter("codex", fullCaps)],
        probeOnStart: false,
        nativeSyncHome: home,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          RAMULUS_HOME: home,
          RAMULUS_SPACES_DIR: join(home, "spaces"),
          ...(endpoint ? { RAMULUS_RELAY_PEER_UDP_ENDPOINT: endpoint } : {}),
        },
      },
    );
    try {
      const count = (path: string) => paths.filter((p) => p === path).length;
      await source.remoteAccess.update({ allowNatTraversal: false });
      const peer = await source.peers.addPeer({ invitation: encodeHostInvitation(invitation) });
      const client = source.peers.clientForPeer(host.hostId);
      assert(client && peer.hostId === host.hostId);
      await until(() => count("ws/api/events") === 1);
      const grant = await client.deviceGrant?.();
      assert(grant);
      const read = async (route: string) => {
        const t = performance.now();
        assert.equal((await client.deviceGrant?.())?.id, grant.id);
        assert.equal(
          paths.filter((p) => p.endsWith("/device-session/grant")).at(-1),
          `${route}/api/host/device-session/grant`,
        );
        return Math.round(performance.now() - t);
      };
      assert.equal(count("ws/api/host/session/direct"), 0);
      const wsMs = await read("ws");
      const began = performance.now();
      await source.remoteAccess.update({ allowNatTraversal: true });
      let peerMs: number | undefined;
      let restoredAt = 0;
      let peerSetupMs: number | undefined;
      if (staleMapping && nat) {
        await until(() => count("ws/api/host/session/direct") === 1 && nat.stats().mappings > 0);
        // Invalidate the first offer's ports while signaling is in flight.
        // No wake notification and no UDP relay to trigger a retry.
        nat.switchToNormal();
        await read("ws");
      }
      if (symmetric && nat) {
        await until(() => nat.stats().varied >= 2 && nat.stats().filtered > 0);
        if (!directOnly) {
          await until(() => count("udp/api/events") === 1);
          peerSetupMs = Math.round(performance.now() - began);
          peerMs = await read("udp");
        } else await read("ws");
        await sleep(process.argv.includes("--park") ? 17_000 : 4100);
        const countBefore = count("ws/api/host/session/direct");
        assert.equal(nat.stats().forwarded, 0);
        assert.equal(countBefore, 1);
        console.log(JSON.stringify({ phase: "restricted", offers: countBefore, peerSetupMs, nat: nat.stats() }));
        nat.switchToNormal();
        restoredAt = performance.now();
        for (let n = 0; n < 3; n++) (remoteWake ? host : source).remoteAccess.refreshRuntimeOnPowerWake();
        await read(directOnly ? "ws" : "udp");
        await until(() => count("direct/api/events") === 1);
        assert.equal(count("ws/api/host/session/direct"), countBefore + 1);
        assert.equal(count("ws/api/events"), 1);
        if (!directOnly) assert.equal(count("udp/api/events"), 1);
      }
      if (reclaim) {
        await until(() => count("udp/api/events") === 1);
        peerSetupMs = Math.round(performance.now() - began);
        peerMs = await read("udp");
        assert(nat && nat.stats().forwarded === 0 && relayPackets() > 0);
        if (relayChain) {
          // Lose the UDP fallback while Direct is still blocked. Only the
          // authenticated WebSocket may carry new work until recovery.
          blackhole = true;
          const fallbackMs = await read("ws");
          await until(() => count("ws/api/events") === 2);
          await read("ws");
          console.log(
            JSON.stringify({
              phase: "websocket",
              peerSetupMs,
              fallbackMs,
              offers: count("ws/api/host/session/direct"),
            }),
          );
        }
        restoredAt = performance.now();
        nat.setBlocked(false);
      }
      await until(() => count("direct/api/events") === 1);
      const setupMs = Math.round(performance.now() - began);
      if (staleMapping) assert.equal(count("ws/api/host/session/direct"), 2);
      if (noTrickle) {
        assert.equal(count("ws/api/host/session/direct/ice"), 1);
        assert.equal(fullOffers, 1);
      }
      if (staleMapping || relayChain)
        console.log(
          JSON.stringify({
            phase: "restored",
            setupMs,
            iceRequests: count("ws/api/host/session/direct/ice"),
            fullOffers,
          }),
        );
      const restoreMs = restoredAt ? Math.round(performance.now() - restoredAt) : undefined;
      if (nat) assert((mixed || nat.stats().filtered > 0) && nat.stats().directions >= 2);
      if (mixed) assert(nat && nat.stats().varied > 0 && nat.stats().learned > 0);
      const directMs = await read("direct");
      if (proofDelayMs) assert(directProofs > 0);
      const writing = client.command("project.rename", { projectId, name: "Native direct" }, "host-direct-rename");
      void writing.catch(() => {});
      if (wakeDuringWrite) {
        await until(() => writeEntered);
        for (let n = 0; n < 3; n++) source.remoteAccess.refreshRuntimeOnPowerWake();
        await sleep(750);
        await read("direct");
        assert.equal(count("direct/api/events"), 1);
        assert.equal(count("ws/api/events"), 1);
        assert.equal(count("ws/api/host/session/direct"), 1);
        releaseBody();
      }
      const receipt = await writing;
      assert.equal(receipt.status, "accepted");
      assert.equal(count("direct/api/commands"), 1);
      let fallbackMs: number | undefined;
      let recoveredMs: number | undefined;
      if (sustainDirect) {
        // Cross the five-minute signed revalidation with idle intervals
        // long enough to require real ICE consent and mux health checks.
        const start = performance.now();
        const proofs = directProofs;
        const offers = count("ws/api/host/session/direct");
        const streams = count("direct/api/events");
        for (let n = 1; n <= 8; n++) {
          await sleep(40_000);
          await read("direct");
          assert.equal(count("ws/api/host/session/direct"), offers);
          assert.equal(count("direct/api/events"), streams);
          console.log(
            JSON.stringify({
              phase: "sustained",
              seconds: Math.round((performance.now() - start) / 1000),
              offers,
              streams,
              revalidated: directProofs > proofs,
            }),
          );
        }
        assert(directProofs > proofs);
      }
      if (blip) {
        assert(nat);
        const prior = count("ws/api/host/session/direct");
        const start = performance.now();
        nat.setBlocked(true);
        const resume = setTimeout(() => nat.setBlocked(false), 1_800);
        try {
          fallbackMs = await read("ws");
          await until(() => count("direct/api/events") === 2);
          recoveredMs = Math.round(performance.now() - start);
          await read("direct");
        } finally {
          clearTimeout(resume);
          nat.setBlocked(false);
        }
        const extraOffers = count("ws/api/host/session/direct") - prior;
        console.log(JSON.stringify({ phase: "blip", fallbackMs, recoveredMs, extraOffers }));
        assert.equal(extraOffers, 0, "a brief interruption replaced the authenticated Direct channel");
      }
      if (lostMapping) {
        assert(nat);
        nat.switchToNormal();
        const restored = performance.now();
        source.remoteAccess.refreshRuntimeOnPowerWake();
        await until(() => count("direct/api/events") === 2);
        recoveredMs = Math.round(performance.now() - restored);
        await read("direct");
      }
      if (process.argv.includes("--outage")) {
        assert(nat && !reclaim && !directOnly);
        nat.setBlocked(true);
        fallbackMs = await read("ws");
        await until(() => count("udp/api/events") === 1);
        peerMs = await read("udp");
        const restored = performance.now();
        nat.setBlocked(false);
        await until(() => count("direct/api/events") === 2);
        recoveredMs = Math.round(performance.now() - restored);
        await read("direct");
      }
      const wsCount = count("ws/api/events");
      const directCount = count("direct/api/events");
      await source.remoteAccess.update({ allowNatTraversal: false });
      await until(() => count("ws/api/events") === wsCount + 1);
      await read("ws");
      const offers = count("ws/api/host/session/direct");
      await source.remoteAccess.update({ allowNatTraversal: true });
      await until(() => count("direct/api/events") === directCount + 1);
      await read("direct");
      await host.remoteAccess.update({ allowNatTraversal: false });
      await until(() => count("ws/api/events") === wsCount + 2);
      await read("ws");
      assert.equal(count("ws/api/host/session/direct"), offers + 1);
      host.devices.revoke(grant.id);
      await assert.rejects(client.deviceGrant?.() ?? Promise.resolve(), { status: 401 });
      assert.equal(paths.filter((p) => p.endsWith("/api/commands")).length, 1);
      console.log(
        JSON.stringify({
          hosts: 2,
          silentStun: !!silentStun,
          remoteWake,
          symmetric,
          mixed,
          wakeDuringWrite,
          lostMapping,
          peerSetupMs,
          ...(proofDelayMs ? { proofDelayMs, directProofs } : {}),
          offersBeforeDisable: count("ws/api/host/session/direct") - 1,
          relayUdpListening: !!udp,
          directOnly,
          reclaim,
          setupMs,
          restoreMs,
          fallbackMs,
          recoveredMs,
          wsMs,
          peerMs,
          directMs,
          nat: nat?.stats(),
          directStreams: count("direct/api/events"),
          wsStreams: count("ws/api/events"),
          writes: 1,
          revoked: 401,
        }),
      );
    } finally {
      releaseBody();
      await source.close();
    }
  } else if (browser) {
    if (parallel) {
      latency = delayMs;
    }
    const mode = upload
      ? "upload"
      : parallel
        ? "parallel"
        : bulk
          ? "bulk"
          : direct
            ? "direct"
            : equal
              ? "equal"
              : reclaim
                ? "reclaim"
                : "peer";
    const { buildSync } = createRequire(new URL("../apps/host/package.json", import.meta.url))("esbuild");
    const bundle = buildSync({
      entryPoints: ["scripts/peer-relay-browser.ts"],
      bundle: true,
      format: "esm",
      platform: "browser",
      write: false,
    }).outputFiles[0].contents;
    let served = false;
    let done = false;
    let result:
      | {
          wsP95: number;
          reads?: number;
          stored?: { id: string; expected: string }[];
          echoes?: number;
          totalMs?: number;
          hidden?: boolean;
          pathP95: number;
          setup: number;
          fallbackMs?: number;
          verifiedBytes?: number;
          drainedBytes?: number;
          hints?: number;
          sustainedMs?: number;
          revoked?: number;
        }
      | undefined;
    const monitor = createHttpServer((req, res) => {
      const addr = monitor.address();
      if (!addr || typeof addr === "string" || req.headers.host !== `${ip}:${addr.port}`)
        return res.writeHead(403).end();
      res.setHeader("cache-control", "no-store");
      if (req.url === "/")
        return res
          .writeHead(200, { "content-type": "text/html" })
          .end('<!doctype html><title>Peer Relay test</title><script type="module" src="/test.js"></script>');
      if (req.headers["sec-fetch-site"] !== "same-origin") return res.writeHead(403).end();
      if (req.url === "/test.js") return res.writeHead(200, { "content-type": "text/javascript" }).end(bundle);
      if (req.url === "/invite" && !served) {
        served = true;
        const hash = createHash("sha256").update(binary).digest("hex");
        return res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            invitation,
            stunUrls: DIRECT_STUN_URLS,
            blip,
            duplex,
            dip: !!dipMbps,
            repeatDirect,
            mode,
            projectId,
            parallel,
            cold,
            fixedCadence,
            previews: batch.map(({ name, bytes }) => ({
              name,
              hash: createHash("sha256").update(bytes).digest("hex"),
            })),
            hash,
            workspaceId,
            remoteWake,
            roam: process.argv.includes("--roam"),
            renew: process.argv.includes("--renew"),
            resume: process.argv.includes("--resume"),
          }),
        );
      }
      if (req.method !== "POST") return res.writeHead(204).end();
      if (blip && req.url === "/blip") {
        nat?.setBlocked(true);
        const timer = setTimeout(() => {
          timers.delete(timer);
          nat?.setBlocked(false);
        }, 1_800);
        timers.add(timer);
      }
      if (req.url === "/arm-dip" && dipMbps && !Number.isFinite(dipStart)) armDip();
      if (req.url === "/direct") {
        directAvailable = true;
        void until(() => held).then(
          () => {
            if (remoteWake) for (let n = 0; n < 3; n++) host.remoteAccess.refreshRuntimeOnPowerWake();
            res.end();
          },
          () => res.writeHead(408).end(),
        );
        return;
      }
      if (req.url === "/resume") releaseBody();
      if (req.url === "/loss") lossEvery = 100;
      if (req.url === "/drop") blackhole = true;
      if (req.url === "/restore") blackhole = false;
      if (req.url === "/revoke") for (const device of host.devices.list()) host.devices.revoke(device.id);
      if (req.url === "/failure" || req.url === "/complete") {
        let data = "";
        req.on("data", (chunk) => {
          if (data.length < (bidirectional ? 16 * 1024 : 4096)) data += chunk;
        });
        req.on("end", () => {
          try {
            const parsed = JSON.parse(data);
            if (req.url === "/complete") result = parsed;
            else {
              const state = (value: unknown) =>
                ["active", "retrying", "checking"].includes(String(value)) ? String(value) : "none";
              console.log(
                "Trial failure",
                JSON.stringify({
                  stage: Number(parsed.stage),
                  changes: Number(parsed.changes),
                  hidden: !!parsed.hidden,
                  elapsed: Number(parsed.elapsed),
                  attempts: Number(parsed.attempts),
                  timeout: !!parsed.timeout,
                  direct: state(parsed.direct),
                  reason: DirectFailureReason.safeParse(parsed.reason).data,
                  peer: state(parsed.peer),
                }),
              );
            }
          } catch {
            result = undefined;
          } finally {
            done = true;
            res.end();
          }
        });
        return;
      }
      res.end();
    });
    monitor.listen(0, ip);
    await once(monitor, "listening");
    const address = monitor.address();
    assert(address && typeof address !== "string");
    console.log(`Browser test http://${ip}:${address.port}/`);
    const ice = relay.peerIce;
    assert(ice || (directOnly && direct));
    try {
      for (let n = 0; n < 1800 && !done; n++) await sleep(100);
      const counts = {
        webSocket: paths.filter((p) => p === "ws/api/host/device-session/grant").length,
        directReads: paths.filter((p) => p === "direct/api/host/device-session/grant").length,
        peerReads: paths.filter((p) => p === "udp/api/host/device-session/grant").length,
        directOffers: paths.filter((p) => p === "ws/api/host/session/direct").length,
        proofs: paths.filter((p) => p.endsWith("/api/host/identity")).length,
        offers: paths.filter((p) => p === "ws/api/host/session/peer-relay").length,
        forwarded: ice?.forwardedPackets ?? 0,
        writes: paths.filter((p) => p.endsWith("/files/create")).length,
        resumeAt: resumeOffsets[0],
        hostDigests,
        wsPreviews: paths.filter((p) => p.startsWith("ws/") && p.endsWith("/file-preview")).length,
        peerPreviews: paths.filter((p) => p.startsWith("udp/") && p.endsWith("/file-preview")).length,
        directWrites: paths.filter((p) => p.startsWith("direct/") && p.endsWith("/files/create")).length,
        dropped,
      };
      if (parallel) {
        console.log(
          JSON.stringify({
            mode,
            parallel,
            metered,
            delayMs,
            limitMbps,
            fixedCadence,
            wsPreviews: counts.wsPreviews,
            ...(bidirectional ? queuePeaks() : {}),
            maxQueueMs: Math.round(queueMs),
            ...result,
            stored: undefined,
            sessionTraffic: relay.sessionTraffic(),
          }),
        );
        assert(result && result.reads && result.totalMs && result.wsP95 >= 0);
        if (fixedCadence) {
          assert(!result.hidden, "Browser was hidden during the sample");
          assert(
            result.reads >= Math.floor(result.totalMs / 250) * 0.9,
            "Browser did not sustain the requested sampling cadence",
          );
        }
        assert.equal(counts.webSocket, 20 + result.reads);
        if (upload) {
          assert(result.stored && result.echoes === result.reads);
          checkUploads(result.stored, 0);
        } else assert.equal(counts.wsPreviews, parallel);
        assert.equal(counts.offers + counts.directOffers + counts.forwarded + counts.peerPreviews, 0);
        assert.equal(result.verifiedBytes, parallel * binary.length);
      } else {
        console.log(
          JSON.stringify({
            mode,
            roam: process.argv.includes("--roam"),
            ...(nat
              ? { answerStunDelayMs, wsDelayEachWayMs: latency, directDelayEachWayMs: directDelay, nat: nat.stats() }
              : {}),
            ...(proofDelayMs ? { proofDelayMs, directProofs } : {}),
            ...(repeatDirect && result ? repeatedFileRoutes() : {}),
            ...counts,
            ...result,
          }),
        );
        if (proofDelayMs) assert(directProofs > 0);
        assert(result && result.wsP95 >= 0 && result.pathP95 >= 0 && result.setup >= 0);
        assert(counts.webSocket >= 20);
        if (mode === "direct" || mode === "reclaim") {
          if (mode === "direct") {
            assert.equal(counts.forwarded, 0);
            if (process.argv.includes("--roam")) {
              assert.equal(counts.offers, 0);
              assert.equal(counts.directOffers, 1);
            }
          } else {
            assert(counts.forwarded > 0 && counts.offers === 1 && counts.peerPreviews === 1 && held);
            assert.equal(result.drainedBytes, binary.length);
            if (remoteWake) {
              assert.equal(counts.directOffers, 2);
              assert.equal(result.hints, 1);
              assert.equal(paths.filter((p) => p === "udp/api/events").length, 1);
            }
          }
          assert.equal(counts.writes, 1);
          assert.equal(counts.directWrites, 1);
          assert.equal(result.verifiedBytes, 48000);
        } else assert(counts.forwarded > 0 && counts.offers > 0);
        if (mode === "equal") assert.equal(counts.directReads + counts.peerReads, 0);
        else if (mode === "direct" && blip) {
          assert.equal(counts.directOffers, 1);
          assert.equal(counts.webSocket, 21);
          assert(counts.directReads >= 21);
        } else if (mode === "direct") assert.equal(counts.directReads, repeatDirect ? 21 : 20);
        else assert(counts.peerReads >= 20);
        if (mode === "bulk") {
          assert(held && resumeOffsets.length === 1 && (resumeOffsets[0] ?? 0) > 0);
          assert.equal(counts.wsPreviews, cold ? 2 : 3);
          assert.equal(hostDigests, cold ? 1 : 0);
          assert.equal(counts.peerPreviews, 1);
          assert.equal(counts.peerReads, 21);
          assert.equal(result.verifiedBytes, binary.length);
        }
        if (mode === "peer") {
          assert(dropped > 0 && counts.offers >= 2 && counts.webSocket >= 21);
          assert.equal(result.verifiedBytes, binary.length);
          assert.equal(result.revoked, 401);
          if (process.argv.includes("--renew")) {
            assert.equal(counts.offers, 2);
            assert((result.sustainedMs ?? 0) >= 66000);
          }
        }
      }
      if (ice) await until(() => ice.activeFlowCount === 0);
    } finally {
      releaseBody();
      monitor.close();
      monitor.closeAllConnections();
    }
  } else {
    let policy = new AbortController();
    const adapter = createMemoizedPeerRouteFetch(join(root, "client"), {
      ...(!directOnly ? { endpoint } : {}),
      policy: () => policy.signal,
    });
    if (resetChannel) {
      assert(nat && directOnly && adapter.nativeDirect);
      const create = adapter.nativeDirect.create;
      adapter.nativeDirect.create = (route, hostId) => {
        const rtc = create(route, hostId);
        disconnect = () => {
          void rtc.pc.close();
        };
        return rtc;
      };
    }
    const inspected = await inspectHostInvitation(invitation, adapter);
    const redemption = await prepareDeviceRedemption(inspected, "UDP test peer");
    const binding = await redeemHostInvitation(invitation, redemption, adapter);
    conn = createRemoteHostConnection(binding, adapter);
    const active = conn;
    active.setNatTraversal(false);
    active.start();
    const snapshot = await active.client.snapshot();
    assert.equal(snapshot.host.id, host.hostId);
    const read = async (transport: string) => {
      const start = performance.now();
      const grant = await active.client.deviceGrant?.();
      assert.equal(grant?.id, binding.grant.id);
      assert.equal(
        paths.filter((p) => p.endsWith("/api/host/device-session/grant")).at(-1),
        `${transport}/api/host/device-session/grant`,
      );
      return Math.round(performance.now() - start);
    };
    if (parallel) {
      if (upload) {
        latency = delayMs;
        const run = async (round: number) => {
          const offset = paths.length;
          queueMs = 0;
          upstreamMs = downstreamMs = 0;
          const { stored, ...metrics } = await measureUploads(
            active.client,
            wsId,
            projectKey,
            snapshot.seq,
            parallel,
            () => read("ws"),
            round,
            duplex,
            batch.map(({ name, bytes }) => ({ name, hash: createHash("sha256").update(bytes).digest("hex") })),
            dipMbps ? armDip : undefined,
          );
          checkUploads(stored, offset);
          assert.equal(paths.slice(offset).filter((p) => p.endsWith("/device-session/grant")).length, metrics.reads);
          console.log(
            JSON.stringify({
              upload,
              parallel,
              metered,
              delayMs,
              limitMbps,
              ...metrics,
              sessionTraffic: relay.sessionTraffic(),
              ...(bidirectional ? queuePeaks() : {}),
              maxQueueMs: Math.round(queueMs),
            }),
          );
        };
        await run(1);
        if (process.argv.includes("--repeat")) await run(2);
      } else {
        // A single authenticated WebSocket with independent responses. Read
        // a grant while the actual previews are still being delivered.
        latency = delayMs;
        const runBatch = async (round: number) => {
          const offset = paths.length;
          queueMs = 0;
          const { files, metrics } = await measureDownloads(
            batch,
            ({ name }, deadline) => active.client.readFilePreview(wsId, name, deadline),
            () => read("ws"),
            fixedCadence,
          );
          for (const { blob, item } of files) assert(Buffer.from(await blob.arrayBuffer()).equals(item.bytes));
          const hits = paths.slice(offset);
          assert.equal(hits.filter(binaryRoute).length, parallel);
          assert.equal(hits.filter((p) => p === "ws/api/host/device-session/grant").length, metrics.reads);
          assert(hits.every((p) => p.startsWith("ws/")));
          if (fixedCadence)
            assert(metrics.reads >= Math.floor(metrics.totalMs / 250) * 0.9, "Insufficient sampling cadence");
          console.log(
            JSON.stringify({
              round,
              parallel,
              metered,
              fixedCadence,
              delayMs,
              limitMbps,
              ...metrics,
              sessionTraffic: relay.sessionTraffic(),
              maxQueueMs: Math.round(queueMs),
            }),
          );
        };
        await runBatch(1);
        if (process.argv.includes("--repeat")) await runBatch(2);
      }
    } else if (bulk) {
      const measure = async (transport: "ws" | "udp" | "direct", every: number, concurrent: boolean) => {
        const offset = paths.length;
        queueMs = 0;
        lossEvery = every;
        const prior = dropped;
        const start = performance.now();
        let busy = true;
        const readings: number[] = [];
        const probe = async () => {
          while (busy) {
            await sleep(40);
            if (!busy) break;
            const sent = performance.now();
            assert.equal((await active.client.deviceGrant?.())?.id, binding.grant.id);
            readings.push(Math.round(performance.now() - sent));
          }
        };
        const pending = concurrent ? probe() : Promise.resolve();
        void pending.catch(() => {});
        const cpu = process.cpuUsage();
        const signal = AbortSignal.timeout(cut ? 12_000 : 60_000);
        const download = attachment
          ? active.client.readAttachment?.(attachment.id, { signal })
          : active.client.readFilePreview(wsId, every && cold ? "unseen.png" : "fixture.png", signal);
        assert(download);
        const blob = await download.finally(() => {
          busy = false;
        });
        const elapsed = Math.round(performance.now() - start);
        const timing = active.client.observedResponseTiming?.();
        const usage = process.cpuUsage(cpu);
        await pending;
        assert(Buffer.from(await blob.arrayBuffer()).equals(binary));
        const hits = paths.slice(offset);
        const transfers = hits.filter(binaryRoute);
        assert(transfers.length === 1 || (every && transfers.length === 2 && transfers[1]?.startsWith("ws/")));
        assert(transfers[0]?.startsWith(`${transport}/`));
        if (cold && every && transfers.length === 2) assert.equal(hostDigests, meterOnResume ? 0 : 1);
        if (meterOnResume) assert.equal(statusOnResume, 403);
        if (replaceOnResume) assert(replacement && statusOnResume === 206 && !replacement.equals(binary));
        if (resetChannel) assert(resetAt > start);
        if (cut) assert(dropped > 0 && transfers.length === 2 && hostDigests === 1);
        if (firstFile) assert.equal(paths.slice(0, offset).filter(binaryRoute).length, 0);
        if (transfers.length > 1) assert((resumeOffsets.at(-1) ?? 0) > 0);
        const firstReadMs = readings[0];
        const peakIndex = readings.indexOf(Math.max(...readings));
        const maxAfterFirstMs = readings.length > 1 ? Math.max(...readings.slice(1)) : undefined;
        readings.sort((a, b) => a - b);
        console.log(
          JSON.stringify({
            transport,
            attachment: !!attachment,
            attempts: transfers.length,
            unseen: !!every && cold,
            firstFile,
            cut,
            afterResetMs: resetAt ? Math.round(start + elapsed - resetAt) : undefined,
            statusOnResume,
            replaced: !!replacement,
            hostDigests,
            resumeAt: transfers.length > 1 ? resumeOffsets.at(-1) : undefined,
            delayMs,
            limitMbps,
            maxQueueMs: Math.round(queueMs),
            every,
            concurrent,
            bytes: blob.size,
            totalMs: elapsed,
            headersMs: timing?.completed ? Math.round(timing.headersMs) : null,
            cpuMs: Math.round((usage.user + usage.system) / 1000),
            reads: readings.length,
            firstReadMs,
            peakIndex,
            maxAfterFirstMs,
            p95: readings[Math.ceil(readings.length * 0.95) - 1],
            standbyReads: hits.filter((p) => p === "ws/api/host/device-session/grant").length,
            dropped: dropped - prior,
          }),
        );
      };
      latency = delayMs;
      if (!firstFile) {
        await measure("ws", 0, false);
        await measure("ws", 0, true);
      }
      if (!wsOnly) {
        latency = 25;
        active.setNatTraversal(true);
        const target = nat ? "direct" : "udp";
        await until(() => (nat ? active.directState() === "active" : active.peerRelayState() === "active"));
        latency = datagramDelay = delayMs;
        await read(target);
        if (!firstFile) {
          await measure(target, 0, false);
          await measure(target, 0, true);
        }
        await measure(target, 100, true);
        if (!cold && resumeOffsets.length > 0) {
          await measure("ws", 0, false);
          const stillActive = nat ? active.directState() === "active" : active.peerRelayState() === "active";
          const following = stillActive ? target : "ws";
          await read(following);
          console.log(JSON.stringify({ nextRead: following, source: target }));
        }
      }
    } else {
      const wsSamples = [];
      for (let i = 0; i < 20; i++) wsSamples.push(await read("ws"));
      wsSamples.sort((a, b) => a - b);
      async function transfer(every: number, transport = "udp") {
        lossEvery = every;
        const started = performance.now();
        const blob = await active.client.readFilePreview(wsId, "fixture.png", AbortSignal.timeout(20_000));
        const ms = Math.round(performance.now() - started);
        assert(Buffer.from(await blob.arrayBuffer()).equals(binary));
        if (transport !== "auto") assert(paths.at(-1)?.startsWith(`${transport}/`));
        return ms;
      }
      const wsBulkMs = await transfer(0, "ws");
      assert.equal(relayPackets(), 0);
      assert.equal(active.peerRelayState(), undefined);
      const events: string[] = [];
      observation = (async () => {
        for await (const event of observePeerEvents(active, snapshot.seq, eventsStop.signal, {
          streamId: "peer-udp-check",
          focus: [],
          profile: "constrained",
        })) {
          if (event.type === "project.upserted" && event.project.id === projectId) events.push(event.project.name);
        }
      })();
      void observation.catch(() => {});
      await until(() => paths.includes("ws/api/events"));
      const startUpgrade = performance.now();
      active.setNatTraversal(true);
      if (slowDirect) {
        await until(() => active.directState() === "retrying" || active.directState() === "active");
        const reason = active.directDiagnostics()?.reason;
        assert.equal(active.directState(), "retrying");
        assert.equal(reason, "slower_than_relay");
        assert.equal(directProofs, 1);
        assert(!paths.includes("direct/api/events"));
        const fallbackMs = await read("ws");
        console.log(
          JSON.stringify({
            slowDirect,
            datagramDelay,
            proofDelayMs,
            directProofs,
            reason,
            wsP95Ms: wsSamples[18],
            fallbackMs,
          }),
        );
      } else if (direct || directOnly || reclaim || nat) {
        let restoredAt = 0;
        if (reclaim) {
          await until(() => active.peerRelayState() === "active");
          await read("udp");
          assert(relayPackets() > 0);
          directAvailable = true;
          restoredAt = performance.now();
          nat?.setBlocked(false);
          if (!nat) await active.retryDirect();
        }
        let firstDecisionMs: number | undefined;
        let firstRejection: string | undefined;
        let standbyReadMs: number | undefined;
        if (proofDelayMs && !reclaim) {
          await until(() => active.directState() === "active" || active.directState() === "retrying");
          firstDecisionMs = Math.round(performance.now() - startUpgrade);
          if (active.directState() !== "active") {
            firstRejection = active.directDiagnostics()?.reason;
            assert.equal(firstRejection, "slower_than_relay");
            assert(awaitRetry, "Cold proof delayed promotion");
            standbyReadMs = await read("ws");
          }
        }
        await until(() => active.directState() === "active", awaitRetry ? 22000 : answerStunDelayMs ? 16000 : 10000);
        const attempts = active.directDiagnostics()?.attemptCount;
        const proofsAtPromotion = directProofs;
        if (proofDelayMs) {
          assert(proofsAtPromotion > 0);
          if (!awaitRetry && !reclaim) assert.equal(attempts, 1);
        }
        const setupMs = Math.round(performance.now() - startUpgrade);
        const restoreMs = restoredAt ? Math.round(performance.now() - restoredAt) : undefined;
        if (nat) {
          assert(nat.stats().directions >= 2);
          assert(nat.stats().filtered > 0);
        }
        await until(() => paths.includes("direct/api/events"));
        if (!reclaim) assert.equal(relayPackets(), 0);
        assert.equal(active.peerRelayState(), undefined);
        const samples = [];
        for (let n = 0; n < 20; n++) samples.push(await read("direct"));
        samples.sort((a, b) => a - b);
        const directBulkMs = await transfer(0, "direct");
        const fileTimes = [wsBulkMs, directBulkMs];
        if (repeatDirect) {
          fileTimes.push(await transfer(0, "direct"), await transfer(0, "direct"), await transfer(0, "auto"));
          assert.equal(active.directState(), "active");
          await read("direct");
        }
        const text = "X".repeat(48_000);
        await active.client.createFile(wsId, "native.txt", "file", { text, signal: AbortSignal.timeout(6000) });
        assert.equal((await active.client.readFile(wsId, "native.txt")).text, text);
        assert.equal(paths.filter((p) => p.endsWith("/files/create")).length, 1);
        assert(paths.some((p) => p.startsWith("direct/") && p.endsWith("/files/create")));
        const receipt = await active.client.command(
          "project.rename",
          { projectId, name: "Direct event" },
          "direct-rename",
        );
        assert.equal(receipt.status, "accepted");
        await until(() => events.length > 0);
        assert.equal(paths.filter((p) => p === "direct/api/commands").length, 1);
        const transportMode = active.directDiagnostics()?.transportMode;
        policy.abort();
        await until(() => paths.filter((p) => p === "ws/api/events").length === 2);
        assert.notEqual(active.directState(), "active");
        assert.equal(active.peerRelayState(), undefined);
        await read("ws");
        await executeCommand(host, {
          type: "project.rename",
          projectId,
          name: "Fallback event",
          commandId: "direct-fallback",
        });
        await until(() => events.length >= 2);
        assert.deepEqual(events, ["Direct event", "Fallback event"]);
        policy = new AbortController();
        active.setNatTraversal(true);
        await until(() => active.directState() === "active");
        await read("direct");
        eventsStop.abort();
        await observation.catch((err) => {
          if (err?.name !== "AbortError") throw err;
        });
        host.devices.revoke(binding.grant.id);
        await until(() => active.directState() !== "active");
        await assert.rejects(active.client.deviceGrant?.() ?? Promise.resolve(), { status: 401 });
        console.log(
          JSON.stringify({
            nat: nat?.stats(),
            directOnly,
            ...(answerStunDelayMs ? { answerStunDelayMs, attempts } : {}),
            reclaim,
            transportMode,
            ...(proofDelayMs
              ? { proofDelayMs, proofsAtPromotion, attempts, firstRejection, firstDecisionMs, standbyReadMs }
              : {}),
            setupMs,
            restoreMs,
            wsP95Ms: wsSamples[18],
            directP95Ms: samples[18],
            wsBulkMs,
            directBulkMs,
            ...(repeatDirect ? { ...repeatedFileRoutes(), fileTimes } : {}),
            events: events.length,
            commandSubmissions: 1,
            writeBytes: text.length,
            revoked: 401,
          }),
        );
      } else if (equal) {
        await until(() => active.peerRelayState() === "retrying");
        assert(relayPackets() > 0);
        await read("ws");
        assert(!paths.includes("udp/api/events"));
        assert.equal(paths.filter((p) => p === "ws/api/events").length, 1);
        console.log(
          JSON.stringify({
            wsDelayEachWayMs: latency,
            selected: "ws",
            wsP95Ms: wsSamples[18],
            forwarded: relayPackets(),
          }),
        );
      } else {
        await until(() => active.peerRelayState() === "active");
        await until(() => paths.includes("udp/api/events"));
        const receipt = await active.client.command("project.rename", { projectId, name: "UDP event" }, "udp-rename");
        assert.equal(receipt.status, "accepted");
        await until(() => events.includes("UDP event"));
        assert.equal(paths.filter((p) => p === "udp/api/commands").length, 1);
        const before = relayPackets();
        const samples = [];
        for (let i = 0; i < 20; i++) samples.push(await read("udp"));
        assert(relayPackets() > before);
        assert.notEqual(active.directState(), "active");
        assert.equal(active.path(), "relay");
        const udpSnapshot = await active.client.snapshot();
        assert.equal(udpSnapshot.host.id, snapshot.host.id);
        assert.equal(paths.at(-1), "udp/api/snapshot");

        const cleanFirst = !process.argv.includes("--loss-first");
        const firstMs = await transfer(cleanFirst ? 0 : 100);
        const secondMs = await transfer(cleanFirst ? 100 : 0);
        const cleanMs = cleanFirst ? firstMs : secondMs;
        const lossMs = cleanFirst ? secondMs : firstMs;
        assert(dropped > 0);
        const droppedOnePercent = dropped;
        const higherLossMs = await transfer(33);
        const droppedThreePercent = dropped - droppedOnePercent;
        lossEvery = 0;
        assert(droppedThreePercent > 0);
        const selectedBulkMs = await transfer(0, "auto");
        const selectedBulk = paths.at(-1)?.split("/")[0];
        await read("udp");
        const renewal = process.argv.includes("--renew");
        if (renewal) {
          const count = () => paths.filter((path) => path === "ws/api/host/session/peer-relay").length;
          assert.equal(count(), 1);
          for (let i = 0; i < 64; i++) {
            await sleep(1000);
            assert.equal(active.peerRelayState(), "active");
            if (i % 4 === 0) await read("udp");
          }
          assert.equal(count(), 2);
          await read("udp");
        }
        blackhole = true;
        const hedgeMs = await read("ws");
        await until(() => active.peerRelayState() !== "active");
        await until(() => paths.filter((p) => p === "ws/api/events").length === 2);
        await executeCommand(host, {
          type: "project.rename",
          projectId,
          name: "Fallback event",
          commandId: "fallback-rename",
        });
        await until(() => events.includes("Fallback event"));
        assert.deepEqual(events, ["UDP event", "Fallback event"]);
        assert.equal(paths.filter((p) => p.endsWith("/api/commands")).length, 1);
        const recovery = await read("ws");
        eventsStop.abort();
        await observation.catch((err) => {
          if (err?.name !== "AbortError") throw err;
        });
        blackhole = false;
        await until(() => active.peerRelayState() === "active");
        await read("udp");
        host.devices.revoke(binding.grant.id);
        await until(() => active.peerRelayState() !== "active");
        await assert.rejects(active.client.deviceGrant?.() ?? Promise.resolve(), { status: 401 });
        policy.abort();
        samples.sort((a, b) => a - b);
        console.log(
          JSON.stringify({
            renewal,
            sseEvents: events.length,
            commandSubmissions: 1,
            cleanMs,
            lossMs,
            higherLossMs,
            droppedOnePercent,
            droppedThreePercent,
            hedgeMs,
            wsDelayEachWayMs: latency,
            wsBulkMs,
            selectedBulkMs,
            selectedBulk,
            wsP50Ms: wsSamples[9],
            wsP95Ms: wsSamples[18],
            udpReads: samples.length,
            udpP50Ms: samples[9],
            udpP95Ms: samples[18],
            forwarded: relayPackets(),
            wsRecoveryReadMs: recovery,
            revoked: 401,
          }),
        );
      }
    }
  }
} catch (error) {
  console.error({
    nat: nat?.stats(),
    state: conn?.peerRelayState(),
    direct: conn?.directDiagnostics(),
    packets: relay.peerRelayDatagramHub?.forwardedPackets,
  });
  throw error;
} finally {
  eventsStop.abort();
  await observation?.catch(() => {});
  conn?.stop();
  await connector?.close();
  for (const timer of timers) clearTimeout(timer);
  for (const socket of sockets) socket.destroy();
  for (const leg of legs.values()) leg.close();
  tap?.close();
  proxy.close();
  nat?.close();
  silentStun?.close();
  await relay.close();
  await host.close();
  rmSync(root, { recursive: true, force: true });
}
