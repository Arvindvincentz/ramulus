import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createHostClient } from "@ramulus/client";
import {
  type Command,
  type CommandInput,
  type CommandType,
  defaultPermissionPrefs,
  deviceProofPayload,
  HOST_MAINTENANCE_PATH,
  HostAccessRoutes,
  HostPermissionSettings,
  HostProof,
  hostProofPayload,
  PeerRelayDescriptor,
  RELAY_INITIAL_PROOF,
  RELAY_INITIAL_READ,
  RELAY_PATH_HINT,
  type RedeemInvite,
  Routes,
} from "@ramulus/core";
import { connectMaintenance } from "@ramulus/host-service/runtime";
import { generateRelayKey, RelayHttpChannel, SocketStream, verifyPeerRelayDescriptor } from "@ramulus/relay-transport";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createDirectSessions } from "./connections/direct.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter, fullCaps } from "./testing/controlled-adapter.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setupHost(opts?: { relayRoute?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-srv-wn-"));
  const adapter = createControlledAdapter("codex", fullCaps);
  const config: HostConfig = {
    home: dir,
    dataDir: join(dir, "host"),
    personalDir: join(dir, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "WeakNetHost",
  };
  const routes = opts?.relayRoute
    ? [
        { kind: "lan" as const, origin: "https://host.invalid" },
        {
          kind: "relay" as const,
          origin: "wss://relay.invalid",
          hostPublicKey: randomBytes(32).toString("base64url"),
          accessToken: randomBytes(32).toString("base64url"),
        },
      ]
    : [{ kind: "lan" as const, origin: "https://host.invalid" }];

  const host = createHost(config, {
    adapters: [adapter],
    probeOnStart: false,
    routes,
    runtime: { flushMs: 5, deltaCoalesceMs: 5, stopTimeoutMs: 50 },
  });
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => host.close(),
  );
  await host.executors.refresh();
  let seq = 0;
  const cmd = <T extends CommandType>(type: T, input: CommandInput<T>) =>
    executeCommand(host, { ...input, type, commandId: `cmd-${++seq}` } as unknown as Command);

  const project = await cmd("project.create", { name: "WeakNet" });
  const repoDir = join(dir, "repo");
  mkdirSync(repoDir);
  const wsId = (await cmd("workspace.add", { projectId: project.result!.projectId!, path: repoDir, name: "Repo" }))
    .result!.workspaceId!;

  const app = createApp(host);
  const relayApp = createApp(host, { relay: true });
  const authHeaders = { authorization: `Bearer ${host.token}` };
  return { dir, repoDir, wsId, host, adapter, cmd, app, relayApp, authHeaders };
}

async function redeemDevice(
  host: ReturnType<typeof createHost>,
  workspaceIds: string[],
  options?: { relay?: boolean; admin?: boolean; capabilities?: ("read" | "operate")[] },
) {
  const invite = host.devices.issue({
    scope: options?.admin ? "full" : "selected_workspaces",
    workspaceIds,
    capabilities: options?.admin ? ["read", "operate", "admin"] : (options?.capabilities ?? ["read"]),
    relay: options?.relay ?? false,
  });
  if (!invite) throw new Error("Failed to issue device invite");
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in key)) throw new Error("Expected keypair");
  const deviceToken = randomBytes(32).toString("base64url");
  const input = {
    id: invite.id,
    code: invite.code,
    name: "TestDevice",
    deviceToken,
    devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
  };
  const proof = Buffer.from(
    await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
  ).toString("base64url");
  const redeem: RedeemInvite = { ...input, proof };
  const grant = host.devices.redeem(redeem, false);
  if (!grant) throw new Error("Failed to redeem invite");
  return {
    grant,
    deviceToken,
    headers: {
      authorization: `Ramulus-Device ${deviceToken}`,
      "x-ramulus-host": invite.hostId,
      "x-ramulus-epoch": invite.dataEpoch,
    },
  };
}

function verifyProofSignature(proof: HostProof): boolean {
  const key = createPublicKey({
    key: Buffer.from(proof.publicKey, "base64url"),
    format: "der",
    type: "spki",
  });
  return verify(null, hostProofPayload(proof, proof.nonce), key, Buffer.from(proof.signature, "base64url"));
}

describe("Host weak-network HTTP & SSE optimizations", () => {
  it("sends only opted-in Relay subscribers an address-free path hint and releases it on revocation", async () => {
    const { host, relayApp, app, wsId } = await setupHost({ relayRoute: true });
    const device = await redeemDevice(host, [wsId], { relay: true });
    const since = host.repo.lastSeq();
    const open = async (local: boolean, optIn: boolean) => {
      const response = await (local ? app : relayApp).request(
        `${Routes.events}?since=${since}${optIn ? "&pathHints=1" : ""}`,
        { headers: device.headers, signal: AbortSignal.timeout(3000) },
      );
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      cleanups.push(() => reader.cancel().catch(() => {}));
      const next = async () => new TextDecoder().decode((await reader.read()).value);
      expect(await next()).toContain(": connected");
      return next;
    };
    await open(true, true);
    await open(false, false);
    expect(host.remoteAccess.hasPathHintSubscribers()).toBe(false);
    const next = await open(false, true);
    expect(host.remoteAccess.hasPathHintSubscribers()).toBe(true);
    for (let i = 0; i < 3; i++) host.remoteAccess.refreshRuntimeOnPowerWake();
    expect(await next()).toBe(`${RELAY_PATH_HINT}\n\n`);
    expect(host.repo.lastSeq()).toBe(since);
    host.devices.revoke(device.grant.id);
    await vi.waitFor(() => expect(host.remoteAccess.hasPathHintSubscribers()).toBe(false));
  });

  it("suppresses network hints while traversal is disabled and coalesces wake bursts", async () => {
    const { host } = await setupHost({ relayRoute: true });
    const hint = vi.fn();
    const off = host.remoteAccess.watchPathHints(hint);
    await host.remoteAccess.update({ allowNatTraversal: false });
    host.remoteAccess.refreshRuntimeOnPowerWake();
    expect(hint).not.toHaveBeenCalled();
    await host.remoteAccess.update({ allowNatTraversal: true });
    for (let i = 0; i < 3; i++) host.remoteAccess.refreshRuntimeOnPowerWake();
    expect(hint).toHaveBeenCalledOnce();
    off();
    expect(host.remoteAccess.hasPathHintSubscribers()).toBe(false);
  });

  it("combines a paired Relay proof with scoped snapshot, validator or event cursor without bypassing auth", async () => {
    const { host, relayApp, app, wsId, cmd, repoDir } = await setupHost({ relayRoute: true });
    const hiddenDir = join(repoDir, "other");
    mkdirSync(hiddenDir);
    const project = await cmd("project.create", { name: "Unrelated" });
    await cmd("workspace.add", { name: "Other", path: hiddenDir, projectId: project.result!.projectId! });
    const device = await redeemDevice(host, [wsId], { relay: true });
    const relayPeer = { key: randomBytes(32).toString("base64url"), answer: vi.fn() };
    const nonce = randomBytes(32).toString("base64url");
    const path = `${HostAccessRoutes.proof}?compact=1&deferHeavy=1&nonce=${nonce}`;
    const headers = { ...device.headers, [RELAY_INITIAL_READ]: Routes.snapshot };
    const combined = await relayApp.request(path, { headers }, { relayPeer });
    const decode = (response: Response) =>
      HostProof.parse(JSON.parse(Buffer.from(response.headers.get(RELAY_INITIAL_PROOF)!, "base64url").toString()));
    expect(decode(combined)).toMatchObject({ nonce, sessionOk: true, natTraversal: true });
    expect(verifyProofSignature(decode(combined))).toBe(true);
    const body = await combined.json();
    expect(body.workspaces.map((ws: { id: string }) => ws.id)).toEqual([wsId]);
    expect(body.deferredSlices).toBe(true);
    const match = await relayApp.request(
      path,
      {
        headers: { ...headers, "if-none-match": combined.headers.get("etag")! },
      },
      { relayPeer },
    );
    expect(match.status).toBe(304);
    expect(decode(match).nonce).toBe(nonce);
    expect(match.headers.get("x-ramulus-seq")).toBe(String(body.seq));

    const events = await relayApp.request(
      `${path}&since=${body.seq}`,
      {
        headers: { ...headers, [RELAY_INITIAL_READ]: Routes.events, accept: "text/event-stream" },
      },
      { relayPeer },
    );
    expect(events.headers.get("content-type")).toContain("text/event-stream");
    expect(decode(events).instanceId).toBe(host.identity.identity.instanceId);
    await events.body?.cancel();

    // Direct routes also support piggybacking with either RELAY_INITIAL_READ header or CORS-safe ?initialRead= query.
    const directCombined = await app.request(path, { headers });
    expect(decode(directCombined)).toMatchObject({ nonce, sessionOk: true });
    expect((await directCombined.json()).workspaces.map((ws: { id: string }) => ws.id)).toEqual([wsId]);
    const directQueryCombined = await app.request(`${path}&initialRead=${encodeURIComponent(Routes.snapshot)}`, {
      headers: device.headers,
    });
    expect(decode(directQueryCombined)).toMatchObject({ nonce, sessionOk: true });

    for (const plain of [
      await relayApp.request(path, { headers }),
      await relayApp.request(path, { headers: { [RELAY_INITIAL_READ]: Routes.snapshot } }, { relayPeer }),
      await relayApp.request(path, { headers: { ...headers, [RELAY_INITIAL_READ]: Routes.commands } }, { relayPeer }),
      await relayApp.request(path, { headers: { ...headers, "x-ramulus-epoch": "wrong" } }, { relayPeer }),
    ]) {
      expect(plain.headers.has(RELAY_INITIAL_PROOF)).toBe(false);
      expect(await plain.json()).toMatchObject({ nonce });
    }
    host.devices.revoke(device.grant.id);
    const denied = await relayApp.request(path, { headers }, { relayPeer });
    expect(denied.headers.has(RELAY_INITIAL_PROOF)).toBe(false);
    expect(await denied.json()).toMatchObject({ nonce, sessionOk: false });
  });

  it("offers traversal only to a paired Relay peer on the current grant and Host instance", async () => {
    const { host, app, relayApp, wsId } = await setupHost({ relayRoute: true });
    const device = await redeemDevice(host, [wsId], { relay: true });
    const lan = await redeemDevice(host, [wsId]);
    const peer = {
      key: randomBytes(32).toString("base64url"),
      answer: vi.fn(async () => new Response(null, { status: 204 })),
    };
    const proof = async (headers: Record<string, string>, bound = true) => {
      const path = `${HostAccessRoutes.proof}?nonce=${randomBytes(32).toString("base64url")}`;
      const res = await relayApp.request(path, { headers }, bound ? { relayPeer: peer } : {});
      return HostProof.parse(await res.json());
    };
    expect((await proof({})).natTraversal).toBeUndefined();
    expect((await proof(lan.headers)).natTraversal).toBeUndefined();
    expect((await proof(device.headers, false)).natTraversal).toBeUndefined();
    const verified = await proof(device.headers);
    expect(verified).toMatchObject({ natTraversal: true, sessionOk: true });
    expect(verifyProofSignature(verified)).toBe(true);
    const offer = {
      type: "offer",
      sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
      grantId: device.grant.id,
      instanceId: verified.instanceId,
    };
    const init = {
      method: "POST",
      headers: { ...device.headers, "content-type": "application/json" },
      body: JSON.stringify(offer),
    };
    const send = (patch: Partial<typeof offer> = {}) =>
      relayApp.request(
        HostAccessRoutes.directOffer,
        { ...init, body: JSON.stringify({ ...offer, ...patch }) },
        { relayPeer: peer },
      );
    expect((await app.request(HostAccessRoutes.directOffer, init, { relayPeer: peer })).status).toBe(403);
    expect((await relayApp.request(HostAccessRoutes.directOffer, init)).status).toBe(403);
    expect((await send({ grantId: lan.grant.id })).status).toBe(409);
    expect((await send({ instanceId: "previous" })).status).toBe(409);
    expect((await send({ sdp: `${offer.sdp}m=audio 9 UDP/TLS/RTP/SAVPF 0\r\n` })).status).toBe(400);
    expect((await send({ type: "answer" })).status).toBe(400);
    expect((await send({ sdp: "x".repeat(50 * 1024) })).status).toBe(413);
    expect(peer.answer).not.toHaveBeenCalled();
    expect((await send()).status).toBe(204);
    expect(peer.answer).toHaveBeenCalledWith(
      device.grant,
      peer.key,
      expect.objectContaining({
        type: "offer",
        sdp: offer.sdp,
        grantId: offer.grantId,
        instanceId: offer.instanceId,
      }),
      expect.any(AbortSignal),
    );
    const generation = host.remoteAccess.natTraversalSignal;
    await host.remoteAccess.update({ allowNatTraversal: false });
    expect(host.remoteAccess.getConfig().allowNatTraversal).toBe(false);
    expect(generation.aborted).toBe(true);
    expect((await proof(device.headers)).natTraversal).toBe(false);
    expect((await send()).status).toBe(403);
    await host.remoteAccess.update({ allowNatTraversal: true });
    expect(host.remoteAccess.natTraversalSignal.aborted).toBe(false);
    expect(generation.aborted).toBe(true);
    host.devices.revoke(device.grant.id);
    expect((await send()).status).toBe(401);
    expect(peer.answer).toHaveBeenCalledOnce();
  });

  it("limits browser ICE setup to the advertised endpoint on a live paired session", async () => {
    const { host, relayApp, wsId } = await setupHost({ relayRoute: true });
    const device = await redeemDevice(host, [wsId], { relay: true });
    const endpoint = "udp://203.0.113.2:4319";
    const answerPeerIce = vi.fn(async () => new Response(null, { status: 204 }));
    const peer = {
      key: randomBytes(32).toString("base64url"),
      peerRelayUdpEndpoint: endpoint,
      answer: vi.fn(),
      addIceCandidates: vi.fn(),
      issuePeerRelay: vi.fn(),
    };
    const send = (patch: Record<string, unknown> = {}, enabled = true, target = endpoint) =>
      relayApp.request(
        HostAccessRoutes.peerRelay,
        {
          method: "POST",
          headers: { ...device.headers, "content-type": "application/json" },
          body: JSON.stringify({
            endpoint: target,
            transport: "webrtc",
            offer: {
              type: "offer",
              mode: "noise",
              sdp: "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
              instanceId: host.identity.identity.instanceId,
              grantId: device.grant.id,
              ...patch,
            },
          }),
        },
        { relayPeer: enabled ? { ...peer, answerPeerIce } : peer },
      );
    expect((await send({}, false)).status).toBe(403);
    expect((await send({}, true, "udp://203.0.113.3:4319")).status).toBe(400);
    expect((await send({ grantId: "different" })).status).toBe(409);
    expect((await send({ instanceId: "previous" })).status).toBe(409);
    expect((await send({ mode: "dtls-bound" })).status).toBe(403);
    expect((await send({ trickle: true })).status).toBe(403);
    expect((await send()).status).toBe(204);
    await host.remoteAccess.update({ allowNatTraversal: false });
    expect((await send()).status).toBe(403);
    host.devices.revoke(device.grant.id);
    expect((await send()).status).toBe(401);
    expect(answerPeerIce).toHaveBeenCalledOnce();
    expect(peer.issuePeerRelay).not.toHaveBeenCalled();
  });

  it("issues a short-lived signed UDP Peer Relay descriptor for the authenticated Relay peer", async () => {
    const { host, relayApp, wsId } = await setupHost({ relayRoute: true });
    const device = await redeemDevice(host, [wsId], { relay: true });
    const relayKey = await generateRelayKey();
    const key = randomBytes(32).toString("base64url");
    const udpKey = (await generateRelayKey()).publicKey;
    const endpoint = "udp://127.0.0.1:41641";
    const sessions = createDirectSessions(
      host,
      relayKey.privateKey,
      (req, relayPeer) => relayApp.fetch(req, { relayPeer }),
      undefined,
      endpoint,
    );
    cleanups.push(() => sessions.close());
    const request = (target = endpoint, headers = device.headers) =>
      new Request(`https://ramulus.invalid${HostAccessRoutes.peerRelay}`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ endpoint: target, transport: "udp" }),
      });
    const proof = await sessions.fetch(
      new Request(`https://ramulus.invalid${HostAccessRoutes.proof}?nonce=${randomBytes(32).toString("base64url")}`, {
        headers: device.headers,
      }),
      key,
      udpKey,
    );
    expect((await proof.json()).relayCapabilities.peerRelayUdpEndpoint).toBe(endpoint);
    expect((await sessions.fetch(request("udp://127.0.0.1:12345"), key, udpKey)).status).toBe(400);
    expect((await relayApp.fetch(request())).status).toBe(403);
    expect((await sessions.fetch(request(), key)).status).toBe(403);
    const response = await sessions.fetch(request(), key, udpKey);
    expect(response.status).toBe(200);
    const descriptor = PeerRelayDescriptor.parse(await response.json());
    expect(descriptor).toMatchObject({
      transport: "udp",
      endpoint: "udp://127.0.0.1:41641",
      sourceDeviceKey: key,
      peerRelayPublicKey: udpKey,
      targetHostId: host.hostId,
      targetHostPublicKey: relayKey.publicKey,
      grantId: device.grant.id,
      instanceId: host.identity.identity.instanceId,
      dataEpoch: host.identity.identity.dataEpoch,
    });
    expect(await verifyPeerRelayDescriptor(descriptor, relayKey.publicKey)).toBe(true);
    await host.remoteAccess.update({ allowNatTraversal: false });
    expect((await sessions.fetch(request(), key, udpKey)).status).toBe(403);
    host.devices.revoke(device.grant.id);
    expect((await sessions.fetch(request(), key, udpKey)).status).toBe(401);
  });

  it("requires both the relay path and explicit maintenance authority on a full-scope device", async () => {
    const { host, wsId, authHeaders } = await setupHost({ relayRoute: true });
    const maintenance = vi.fn(connectMaintenance(null, "1.0.0"));
    const app = createApp(host, { relay: true, maintenance });
    const read = (headers: Record<string, string>) => app.request(HOST_MAINTENANCE_PATH, { headers });
    const limited = await redeemDevice(host, [wsId], { relay: true });
    const lan = await redeemDevice(host, [], { admin: true });
    const remote = await redeemDevice(host, [], { relay: true, admin: true });
    expect((await read(authHeaders)).status).toBe(403);
    expect((await read(limited.headers)).status).toBe(403);
    expect((await read(remote.headers)).status).toBe(403);
    for (const { grant } of [lan, remote]) {
      host.devices.updateGrant(grant.id, { capabilities: grant.capabilities, hostMaintenance: true });
    }
    expect((await read(lan.headers)).status).toBe(401);
    expect(maintenance).not.toHaveBeenCalled();
    expect(await (await read(remote.headers)).json()).toMatchObject({ state: "external", source: "foreground" });
    host.devices.revoke(remote.grant.id);
    expect((await read(remote.headers)).status).toBe(401);
    expect(maintenance).toHaveBeenCalledOnce();
  });

  it("projects Host permission updates within the device grant and rejects unauthorized writes", async () => {
    const { host, app, authHeaders, wsId } = await setupHost();
    const device = await redeemDevice(host, [wsId], { capabilities: ["read", "operate"] });
    const readOnly = await redeemDevice(host, [wsId]);
    const { revision } = host.repo.permissionSettings();
    const prefs = {
      ...defaultPermissionPrefs(),
      byWorkspace: { [wsId]: { mode: "auto", updatedAt: 10 }, "private-ws": { mode: "full", updatedAt: 10 } },
      confirmedFullWorkspaces: { [wsId]: true, "private-ws": true },
    };
    const put = (headers: Record<string, string>, payload: unknown) =>
      app.request(Routes.hostPermissionSettings, {
        method: "PUT",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    const since = host.repo.lastSeq();
    expect((await put(authHeaders, { revision, prefs })).status).toBe(200);

    const snapshot = await app.request(Routes.snapshot, { headers: device.headers });
    const projected = HostPermissionSettings.parse((await snapshot.json()).permissionSettings);
    expect(projected.writeScope).toBe("workspace");
    expect(projected.prefs.byWorkspace).toEqual({ [wsId]: { mode: "auto", updatedAt: 10 } });
    expect(projected.prefs.confirmedFullWorkspaces).toEqual({ [wsId]: true });

    const stream = await app.request(`${Routes.events}?since=${since}`, { headers: device.headers });
    const reader = stream.body!.getReader();
    try {
      let body = "";
      while (!body.includes(": connected")) {
        const part = await reader.read();
        if (part.done) throw new Error("SSE ended before replay completed");
        body += new TextDecoder().decode(part.value);
      }
      expect(body).toContain("host.permissions.updated");
      expect(body).not.toContain("private-ws");
    } finally {
      await reader.cancel();
    }

    const update = { revision: projected.revision, prefs: projected.prefs };
    expect((await put(readOnly.headers, update)).status).toBe(403);
    expect((await put(device.headers, { ...update, prefs: { ...update.prefs, defaultMode: "full" } })).status).toBe(
      403,
    );
    expect((await put(device.headers, { ...update, prefs: { ...update.prefs, byWorkspace: {} } })).status).toBe(200);
    expect(host.repo.permissionSettings().prefs.byWorkspace).toEqual({ "private-ws": { mode: "full", updatedAt: 10 } });
  });

  it("evaluates sessionOk on GET /api/host/identity without rejecting or signing sessionOk", async () => {
    const { host, app, relayApp, wsId } = await setupHost({ relayRoute: true });
    const lanOnly = await redeemDevice(host, [wsId], { relay: false });
    const relayDevice = await redeemDevice(host, [wsId], { relay: true });
    const nonce = () => randomBytes(32).toString("base64url");

    // 1. No Authorization header -> sessionOk omitted, signature valid.
    const unauthRes = await app.request(`${HostAccessRoutes.proof}?nonce=${nonce()}`);
    expect(unauthRes.status).toBe(200);
    const unauthBody = (await unauthRes.json()) as Record<string, unknown>;
    expect("sessionOk" in unauthBody).toBe(false);
    expect(verifyProofSignature(HostProof.parse(unauthBody))).toBe(true);

    // 2. Valid Ramulus-Device auth -> sessionOk: true, signature still verifies against hostProofPayload.
    const validRes = await app.request(`${HostAccessRoutes.proof}?nonce=${nonce()}`, { headers: lanOnly.headers });
    expect(validRes.status).toBe(200);
    const validProof = HostProof.parse(await validRes.json());
    expect(validProof.sessionOk).toBe(true);
    expect(verifyProofSignature(validProof)).toBe(true);

    // 3. Mismatched epoch header -> HTTP 200 with sessionOk: false.
    const badEpochRes = await app.request(`${HostAccessRoutes.proof}?nonce=${nonce()}`, {
      headers: { ...lanOnly.headers, "x-ramulus-epoch": "wrong-epoch" },
    });
    expect(badEpochRes.status).toBe(200);
    expect(HostProof.parse(await badEpochRes.json()).sessionOk).toBe(false);

    // 4. Invalid token -> HTTP 200 with sessionOk: false.
    const invalidTokRes = await app.request(`${HostAccessRoutes.proof}?nonce=${nonce()}`, {
      headers: { ...lanOnly.headers, authorization: `Ramulus-Device ${randomBytes(32).toString("base64url")}` },
    });
    expect(invalidTokRes.status).toBe(200);
    expect(HostProof.parse(await invalidTokRes.json()).sessionOk).toBe(false);

    // 5. LAN-only grant over relay app -> HTTP 200 with sessionOk: false; relay-enabled grant -> sessionOk: true.
    const lanOverRelay = await relayApp.request(`${HostAccessRoutes.proof}?nonce=${nonce()}`, {
      headers: lanOnly.headers,
    });
    expect(lanOverRelay.status).toBe(200);
    expect(HostProof.parse(await lanOverRelay.json()).sessionOk).toBe(false);

    const relayOverRelay = await relayApp.request(`${HostAccessRoutes.proof}?nonce=${nonce()}`, {
      headers: relayDevice.headers,
    });
    expect(relayOverRelay.status).toBe(200);
    expect(HostProof.parse(await relayOverRelay.json()).sessionOk).toBe(true);

    // 6. Revoked grant -> HTTP 200 with sessionOk: false.
    host.devices.revoke(lanOnly.grant.id);
    const revokedRes = await app.request(`${HostAccessRoutes.proof}?nonce=${nonce()}`, { headers: lanOnly.headers });
    expect(revokedRes.status).toBe(200);
    expect(HostProof.parse(await revokedRes.json()).sessionOk).toBe(false);
  });

  it("flushes the first Relay delta immediately and preserves the Relay window after a focus update", async () => {
    const { host, cmd, relayApp, wsId } = await setupHost({ relayRoute: true });
    const created = await cmd("agent.create", {
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    const device = await redeemDevice(host, [wsId], { relay: true });
    const response = await relayApp.request(
      `/api/events?since=${host.repo.lastSeq()}&streamId=relay-test&profile=constrained`,
      { headers: device.headers },
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    cleanups.push(() => reader.cancel());
    const decode = (chunk: ReadableStreamReadResult<Uint8Array>) => new TextDecoder().decode(chunk.value);
    expect(decode(await reader.read())).toContain(": connected");

    const updated = await relayApp.request("/api/events/focus", {
      method: "POST",
      headers: { ...device.headers, "content-type": "application/json" },
      body: JSON.stringify({
        streamId: "relay-test",
        agentIds: [agentId],
        profile: "constrained",
        deltaWindowMs: null,
      }),
    });
    expect(updated.status).toBe(200);

    vi.useFakeTimers();
    try {
      const delta = (text: string, offset: number) =>
        host.repo.delta({ type: "item.delta", agentId, itemId: "relay-item", field: "text", delta: text, offset });
      const received: string[] = [];
      const collect = () => reader.read().then((chunk) => received.push(decode(chunk)));
      const first = collect();
      delta("first", 0);
      await vi.advanceTimersByTimeAsync(1);
      expect(received[0]).toContain("first");
      await first;

      const next = collect();
      delta("second", 5);
      delta("third", 11);
      await vi.advanceTimersByTimeAsync(49);
      expect(received).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(received[1]).toContain("secondthird");
      await next;
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports ?focus= (empty), ?focus=a,b, and omitted focus on GET /api/events", async () => {
    const { host, app, authHeaders } = await setupHost();
    const startSeq = host.repo.lastSeq();
    const ac = new AbortController();
    cleanups.push(() => ac.abort());

    const openSse = async (query: string) => {
      const res = await app.request(`/api/events?since=${startSeq}${query}`, {
        headers: authHeaders,
        signal: ac.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (!buf.includes(": connected")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("SSE ended early");
        buf += dec.decode(chunk.value);
      }
      const readAll = async (waitMs: number) => {
        const chunks: string[] = [];
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          const remaining = Math.max(1, deadline - Date.now());
          const next = await Promise.race([
            reader.read(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), remaining)),
          ]);
          if (next === null || next.done) break;
          chunks.push(dec.decode(next.value));
        }
        return chunks.join("");
      };
      return { reader, readAll };
    };

    const emptyFocus = await openSse("&focus=&profile=local");
    const targetedFocus = await openSse("&focus=agent-a&profile=local");
    const defaultFocus = await openSse("&profile=local");

    // Emit ephemeral item.deltas for agent-a and agent-b, plus a durable event.
    host.repo.delta({
      type: "item.delta",
      agentId: "agent-a",
      itemId: "i1",
      field: "text",
      delta: "hello-a",
      offset: 0,
    });
    host.repo.delta({
      type: "item.delta",
      agentId: "agent-b",
      itemId: "i2",
      field: "text",
      delta: "hello-b",
      offset: 0,
    });
    host.repo.write(() => {
      host.repo.saveProject({
        id: "p-durable",
        name: "DurableMarker",
        personal: false,
        groupKey: null,
        createdAt: Date.now(),
      });
    });

    const [emptyOut, targetOut, defaultOut] = await Promise.all([
      emptyFocus.readAll(80),
      targetedFocus.readAll(80),
      defaultFocus.readAll(80),
    ]);

    // Empty focus receives zero item.delta frames, while still receiving durable host events.
    expect(emptyOut).not.toContain("hello-a");
    expect(emptyOut).not.toContain("hello-b");
    expect(emptyOut).toContain("DurableMarker");

    // Targeted focus receives ONLY agent-a deltas.
    expect(targetOut).toContain("hello-a");
    expect(targetOut).not.toContain("hello-b");
    expect(targetOut).toContain("DurableMarker");

    // Omitted focus receives all deltas.
    expect(defaultOut).toContain("hello-a");
    expect(defaultOut).toContain("hello-b");
    expect(defaultOut).toContain("DurableMarker");

    await Promise.all([emptyFocus.reader.cancel(), targetedFocus.reader.cancel(), defaultFocus.reader.cancel()]);
  });

  it("coalesces SSE replay frames into batched chunks instead of 1 write per event", async () => {
    const { host, app, authHeaders } = await setupHost();
    const before = host.repo.lastSeq();
    host.repo.write(() => {
      for (let i = 0; i < 60; i++) {
        host.repo.saveProject({
          id: `p-replay-${i}`,
          name: `Replay-${i}`,
          personal: false,
          groupKey: null,
          createdAt: Date.now() + i,
        });
      }
    });

    const ac = new AbortController();
    cleanups.push(() => ac.abort());
    const res = await app.request(`/api/events?since=${before}`, { headers: authHeaders, signal: ac.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let chunkCount = 0;
    let body = "";
    while (!body.includes(": connected")) {
      const next = await reader.read();
      if (next.done) break;
      chunkCount++;
      body += dec.decode(next.value);
    }
    await reader.cancel();

    // 60 small replay events + `: connected` coalesce well under 24 KiB into far fewer writes than 61.
    expect(chunkCount).toBeLessThanOrEqual(4);
    expect(body.match(/event: host/g)?.length).toBe(60);
    expect(body).toContain(": connected");
  });

  it("returns ETag and 304 Not Modified on /changes and /diff, and caches /api/snapshot JSON + gzip + ETag", async () => {
    const { repoDir, wsId, host, app, authHeaders } = await setupHost();
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@ramulus.invalid"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repoDir });
    writeFileSync(join(repoDir, "tracked.txt"), "line1\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
    writeFileSync(join(repoDir, "tracked.txt"), "line1\nline2\n");

    // 1. /changes ETag + 304
    const changes1 = await app.request(`/api/workspaces/${wsId}/changes`, { headers: authHeaders });
    expect(changes1.status).toBe(200);
    const changesEtag = changes1.headers.get("etag");
    expect(changesEtag).toBeTruthy();
    const changes304 = await app.request(`/api/workspaces/${wsId}/changes`, {
      headers: { ...authHeaders, "if-none-match": changesEtag! },
    });
    expect(changes304.status).toBe(304);

    // 2. /diff ETag + 304
    const diff1 = await app.request(`/api/workspaces/${wsId}/diff?path=tracked.txt&area=unstaged`, {
      headers: authHeaders,
    });
    expect(diff1.status).toBe(200);
    const diffEtag = diff1.headers.get("etag");
    expect(diffEtag).toBeTruthy();
    expect(((await diff1.json()) as { patch: string }).patch).toContain("+line2");
    const diff304 = await app.request(`/api/workspaces/${wsId}/diff?path=tracked.txt&area=unstaged`, {
      headers: { ...authHeaders, "if-none-match": diffEtag! },
    });
    expect(diff304.status).toBe(304);

    // Modify file -> diff ETag updates and returns 200
    writeFileSync(join(repoDir, "tracked.txt"), "line1\nline2\nline3\n");
    const diffUpdated = await app.request(`/api/workspaces/${wsId}/diff?path=tracked.txt&area=unstaged`, {
      headers: { ...authHeaders, "if-none-match": diffEtag! },
    });
    expect(diffUpdated.status).toBe(200);
    expect(diffUpdated.headers.get("etag")).not.toBe(diffEtag);

    // 3. Cached /api/snapshot JSON + gzip + ETag
    const snapSpy = vi.spyOn(host, "snapshot");
    const snap1 = await app.request("/api/snapshot", {
      headers: { ...authHeaders, "accept-encoding": "gzip" },
    });
    expect(snap1.status).toBe(200);
    const snapEtag = snap1.headers.get("etag");
    expect(snapEtag).toBeTruthy();
    expect(snap1.headers.get("content-encoding")).toBe("gzip");
    const decodedSnap = JSON.parse(gunzipSync(Buffer.from(await snap1.arrayBuffer())).toString("utf8")) as {
      seq: number;
    };
    expect(decodedSnap.seq).toBe(host.repo.lastSeq());
    expect(snapSpy).toHaveBeenCalledTimes(1);

    // Repeated gzip + 304 requests hit memory cache without calling host.snapshot() again!
    const snap2 = await app.request("/api/snapshot", {
      headers: { ...authHeaders, "accept-encoding": "gzip" },
    });
    expect(snap2.status).toBe(200);
    expect(snap2.headers.get("etag")).toBe(snapEtag);
    expect(snapSpy).toHaveBeenCalledTimes(1);

    const snap304 = await app.request("/api/snapshot", {
      headers: { ...authHeaders, "if-none-match": snapEtag! },
    });
    expect(snap304.status).toBe(304);
    expect(snapSpy).toHaveBeenCalledTimes(1);

    // Durable write invalidates snapshot cache immediately.
    host.repo.write(() =>
      host.repo.saveProject({
        id: "p-inv",
        name: "Invalidate",
        personal: false,
        groupKey: null,
        createdAt: Date.now(),
      }),
    );
    const snap3 = await app.request("/api/snapshot", {
      headers: { ...authHeaders, "if-none-match": snapEtag! },
    });
    expect(snap3.status).toBe(200);
    expect(snap3.headers.get("etag")).not.toBe(snapEtag);
    expect(snapSpy).toHaveBeenCalledTimes(2);
  });

  it("returns the whole representation digest only on eligible authenticated Relay suffixes", async () => {
    const { repoDir, wsId, host, relayApp } = await setupHost({ relayRoute: true });
    const bytes = randomBytes(1024 * 1024);
    writeFileSync(join(repoDir, "resume.png"), bytes);
    const image = `${Routes.filePreview(wsId)}?path=resume.png`;
    const stored = await host.attachments.createAsync(wsId, {
      kind: "file",
      name: "example.bin",
      mime: "application/octet-stream",
      bytes,
    });
    const attachment = Routes.attachment(stored.id);
    const digest = `sha-256=:${createHash("sha256").update(bytes).digest("base64")}:`;
    const device = await redeemDevice(host, [wsId], { relay: true });
    const relayPeer = { key: randomBytes(32).toString("base64url"), answer: vi.fn(), addIceCandidates: vi.fn() };
    const probe = async () => {
      const res = await relayApp.request(
        `${HostAccessRoutes.proof}?nonce=${randomBytes(32).toString("base64url")}`,
        { headers: device.headers },
        { relayPeer },
      );
      return HostProof.parse(await res.json());
    };
    const get = (path: string, range: string | undefined, want = true, paired = true) =>
      relayApp.request(
        path,
        {
          headers: {
            ...device.headers,
            ...(range ? { range } : {}),
            ...(want ? { "want-repr-digest": "sha-256=10" } : {}),
          },
        },
        paired ? { relayPeer } : {},
      );
    const tier = vi.spyOn(host.remoteAccess, "isFreeRelayTier").mockReturnValue(false);
    expect((await probe()).relayCapabilities?.unmeteredReprDigest).toBe(true);
    try {
      for (const path of [image, attachment]) {
        const range = `bytes=65536-${bytes.length - 1}`;
        const partial = await get(path, range);
        expect(partial.status).toBe(206);
        expect(partial.headers.get("x-ramulus-instance-id")).toBe(host.identity.identity.instanceId);
        expect(partial.headers.get("repr-digest")).toBe(digest);
        expect(Buffer.from(await partial.arrayBuffer()).equals(bytes.subarray(65536))).toBe(true);
        for (const reply of [
          await get(path, undefined),
          await get(path, range, false),
          await get(path, range, true, false),
          await get(path, "bytes=10-88"),
          await get(path, "bytes=-64"),
        ]) {
          expect(reply.headers.get("repr-digest")).toBeNull();
          await reply.body?.cancel();
        }
        tier.mockReturnValue(true);
        expect((await probe()).relayCapabilities?.unmeteredReprDigest).toBeUndefined();
        const metered = await get(path, range);
        expect(metered.status).toBe(403);
        expect(metered.headers.get("repr-digest")).toBeNull();
        tier.mockReturnValue(false);
      }
      await host.remoteAccess.update({ allowNatTraversal: false });
      expect((await get(image, "bytes=65536-")).status).toBe(403);
      host.devices.revoke(device.grant.id);
      expect((await get(attachment, "bytes=65536-")).status).toBe(401);
    } finally {
      tier.mockRestore();
    }
  });

  it("delivers HostClient.readFilePreview() intact over RelayHttpChannel", async () => {
    const { repoDir, wsId, host, relayApp } = await setupHost({ relayRoute: true });
    writeFileSync(join(repoDir, "pixel.png"), PNG_1X1);
    const dev = await redeemDevice(host, [wsId], { relay: true });

    // In-memory bidirectional WebSocket pair exercising full RelayHttpChannel framing.
    class MemWs extends EventTarget {
      readyState: number = WebSocket.OPEN;
      bufferedAmount = 0;
      peer: MemWs | null = null;
      send(data: Uint8Array) {
        const copy = Uint8Array.from(data);
        const target = this.peer;
        if (target && target.readyState === WebSocket.OPEN) {
          queueMicrotask(() => {
            if (target.readyState === WebSocket.OPEN) {
              target.dispatchEvent(new MessageEvent("message", { data: copy.buffer.slice(0) }));
            }
          });
        }
      }
      close() {
        if (this.readyState === WebSocket.CLOSED) return;
        this.readyState = WebSocket.CLOSED;
        this.dispatchEvent(new Event("close"));
        const target = this.peer;
        if (target && target.readyState === WebSocket.OPEN) queueMicrotask(() => target.close());
      }
    }

    const relayFetch: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const ac = new AbortController();
      const wsC = new MemWs();
      const wsH = new MemWs();
      wsC.peer = wsH;
      wsH.peer = wsC;
      const clientCh = new RelayHttpChannel(new SocketStream(wsC as unknown as WebSocket, "outbound", ac.signal));
      const hostCh = new RelayHttpChannel(new SocketStream(wsH as unknown as WebSocket, "inbound", ac.signal));
      void (async () => {
        const req = await hostCh.receiveRequest(ac.signal);
        const res = await relayApp.fetch(req);
        await hostCh.sendResponse(res, ac.signal);
        wsH.close();
      })();
      await clientCh.sendRequest(request, ac.signal);
      return clientCh.receiveResponse(request.method, () => wsC.close(), ac.signal);
    };

    const client = createHostClient({
      baseUrl: "https://ramulus-host.invalid",
      device: { token: dev.deviceToken, hostId: host.hostId, dataEpoch: host.identity.identity.dataEpoch },
      fetch: relayFetch,
    });
    const blob = await client.readFilePreview(wsId, "pixel.png");
    expect(blob.type).toBe("image/png");
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(PNG_1X1);
  });

  it("allows the SDK's long-running worktree request through a direct browser preflight", async () => {
    const { app } = await setupHost();
    const origin = "https://app.ramulus.dev";
    const requested = ["authorization", "content-type", "x-ramulus-host", "x-ramulus-epoch", "x-ramulus-long-op"];
    const response = await app.request(Routes.commands, {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": "POST",
        "access-control-request-headers": requested.join(", "),
      },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-methods")?.split(/,\s*/)).toContain("POST");
    expect(response.headers.get("access-control-allow-headers")?.split(/,\s*/)).toEqual(
      expect.arrayContaining(requested),
    );
  });

  it("serves /api/host/identity fast-path unchunked without compression and caches CORS OPTIONS preflights for 2h", async () => {
    const { app, host } = await setupHost();
    const nonce = "N".repeat(43);

    const optRes = await app.request("/api/workspaces", {
      method: "OPTIONS",
      headers: { origin: "https://app.ramulus.dev" },
    });
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("access-control-max-age")).toBe("7200");
    expect(optRes.headers.get("content-encoding")).toBeNull();

    const proofRes = await app.request(`/api/host/identity?nonce=${nonce}`, {
      headers: { origin: "https://app.ramulus.dev", "accept-encoding": "br, gzip" },
    });
    expect(proofRes.status).toBe(200);
    expect(proofRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(proofRes.headers.get("content-encoding")).toBeNull();
    const rawBody = await proofRes.text();
    expect(proofRes.headers.get("content-length")).toBe(String(Buffer.byteLength(rawBody)));
    const parsed = JSON.parse(rawBody) as { hostId: string; nonce: string; sessionOk?: boolean };
    expect(parsed.hostId).toBe(host.hostId);
    expect(parsed.nonce).toBe(nonce);
    expect(parsed.sessionOk).toBeUndefined();
  });

  it("skips heavy deferred tables on /api/snapshot?deferHeavy=1, serves /api/snapshot/deferred, and fast-paths 304 across seq bumps", async () => {
    const { app, host, authHeaders } = await setupHost();
    // Seed a library entry so deferred vs primary separation is observable.
    host.repo.write(() => {
      host.repo.saveLibraryEntry({
        id: "lib-defer-1",
        revision: 1,
        disabled: false,
        targets: [],
        resource: { kind: "instruction", name: "deferred-rule", text: "Keep heavy slices deferred.", order: 0 },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });

    const libSpy = vi.spyOn(host.repo, "library");
    const snapRes = await app.request("/api/snapshot?compact=1&deferHeavy=1", { headers: authHeaders });
    expect(snapRes.status).toBe(200);
    expect(libSpy).not.toHaveBeenCalled();
    const etag = snapRes.headers.get("etag");
    expect(etag).toBeTruthy();
    const snapJson = (await snapRes.json()) as {
      seq: number;
      library: unknown[];
      deferredSlices?: boolean;
    };
    expect(snapJson.deferredSlices).toBe(true);
    expect(snapJson.library).toEqual([]);

    // Advance seq via a non-structural event (does not bump snapshot structural version) -> conditional GET must fast-path 304 with new seq.
    host.repo.terminalChanged({ type: "terminal.removed", terminalId: "term-seq-bump" });
    const newSeq = host.repo.lastSeq();
    expect(newSeq).toBeGreaterThan(snapJson.seq);
    const revalRes = await app.request("/api/snapshot?compact=1&deferHeavy=1", {
      headers: { ...authHeaders, "if-none-match": etag! },
    });
    expect(revalRes.status).toBe(304);
    expect(revalRes.headers.get("x-ramulus-seq")).toBe(String(newSeq));

    // /api/snapshot/deferred returns the deferred library slice cleanly.
    const defRes = await app.request("/api/snapshot/deferred", { headers: authHeaders });
    expect(defRes.status).toBe(200);
    const defJson = (await defRes.json()) as { library: Array<{ id: string }> };
    expect(defJson.library.some((entry) => entry.id === "lib-defer-1")).toBe(true);

    // pruneEvents with CAST(data AS BLOB) runs cleanly without error.
    expect(() => host.repo.pruneEvents(100, 1024 * 1024, 10)).not.toThrow();
    libSpy.mockRestore();
  });

  it("streams single-RTT /api/events?includeSnapshot=1 with initial snapshot or 304 snapshot-unchanged and Server-Timing", async () => {
    const { app, authHeaders, wsId } = await setupHost();

    const snapRes = await app.request("/api/snapshot?compact=1", { headers: authHeaders });
    expect(snapRes.status).toBe(200);
    expect(snapRes.headers.get("server-timing")).toMatch(/^app;dur=\d+(\.\d+)?$/);
    const etag = snapRes.headers.get("etag")!;

    // 1. Cold combined snapshot + live SSE stream
    const coldAbort = new AbortController();
    const coldRes = await app.request("/api/events?includeSnapshot=1&compact=1&deferHeavy=1", {
      headers: { ...authHeaders, accept: "text/event-stream" },
      signal: coldAbort.signal,
    });
    expect(coldRes.status).toBe(200);
    expect(coldRes.headers.get("content-type")).toContain("text/event-stream");
    const coldReader = coldRes.body!.getReader();
    const decoder = new TextDecoder();
    let coldText = "";
    while (!coldText.includes("event: snapshot\n") || !coldText.includes(": connected\n\n")) {
      const { value, done } = await coldReader.read();
      if (done) break;
      coldText += decoder.decode(value, { stream: true });
    }
    expect(coldText).toContain("event: snapshot\n");
    const snapDataLine = coldText.split("\n").find((line) => line.startsWith("data: ") && line.includes(wsId));
    expect(snapDataLine).toBeTruthy();
    const snapPayload = JSON.parse(snapDataLine!.slice(6)) as {
      etag: string;
      snapshot: { workspaces: Array<{ id: string }> };
    };
    expect(snapPayload.etag).toBeTruthy();
    expect(snapPayload.snapshot.workspaces.some((w) => w.id === wsId)).toBe(true);
    coldAbort.abort();
    await coldReader.cancel().catch(() => {});

    // 2. Warm combined stream with matching If-None-Match emits snapshot-unchanged instead of full JSON
    const warmAbort = new AbortController();
    const warmRes = await app.request("/api/events?includeSnapshot=1&compact=1", {
      headers: { ...authHeaders, accept: "text/event-stream", "if-none-match": etag },
      signal: warmAbort.signal,
    });
    expect(warmRes.status).toBe(200);
    const warmReader = warmRes.body!.getReader();
    let warmText = "";
    while (!warmText.includes("event: snapshot.unchanged\n")) {
      const { value, done } = await warmReader.read();
      if (done) break;
      warmText += decoder.decode(value, { stream: true });
    }
    expect(warmText).toContain("event: snapshot.unchanged\n");
    expect(warmText).not.toContain("event: snapshot\n");
    warmAbort.abort();
    await warmReader.cancel().catch(() => {});
  });

  it("handles POST /api/host/session/direct/ice trickle ICE batches only for bound Relay peers", async () => {
    const { host, app, relayApp, wsId } = await setupHost({ relayRoute: true });
    const device = await redeemDevice(host, [wsId], { relay: true });
    const peer = {
      key: randomBytes(32).toString("base64url"),
      answer: vi.fn(async () => new Response(null, { status: 204 })),
      addIceCandidates: vi.fn(async () =>
        Response.json({
          candidates: ["candidate:1 1 UDP 2122260223 192.168.1.2 50000 typ host"],
          endOfCandidates: true,
        }),
      ),
    };
    const batch = {
      sessionId: "ds-test-1",
      grantId: device.grant.id,
      instanceId: host.identity.identity.instanceId,
      candidates: ["candidate:2 1 UDP 1686052607 203.0.113.5 51234 typ srflx"],
      endOfCandidates: true,
    };
    const init = {
      method: "POST",
      headers: { ...device.headers, "content-type": "application/json" },
      body: JSON.stringify(batch),
    };
    expect((await app.request(HostAccessRoutes.directIce, init, { relayPeer: peer })).status).toBe(403);
    expect((await relayApp.request(HostAccessRoutes.directIce, init)).status).toBe(403);
    const okRes = await relayApp.request(HostAccessRoutes.directIce, init, { relayPeer: peer });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      candidates: ["candidate:1 1 UDP 2122260223 192.168.1.2 50000 typ host"],
      endOfCandidates: true,
    });
    expect(peer.addIceCandidates).toHaveBeenCalledWith(device.grant, peer.key, batch);
  });
});
