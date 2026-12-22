import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import {
  AccountVaultRoutes,
  AgentSoftwareRoutes,
  ConnectivityRoutes,
  type DeviceCapability,
  deviceProofPayload,
  HostAccessRoutes,
  type HostInvitation,
  type Receipt,
  type RedeemInvite,
  type RemoteAccessStatus,
  Routes,
  type Snapshot,
  type StepUpStartResult,
  type StepUpStatus,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeCommand } from "../application/commands.ts";
import { LEGACY_SESSION_COOKIE, SESSION_MAX_AGE, STEP_UP_ELEVATION_TTL_MS } from "../auth.ts";
import type { HostConfig } from "../config.ts";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { openDb } from "../storage/db.ts";
import { createControlledAdapter } from "../testing/controlled-adapter.ts";
import { GRANT_TTL, MAX_GRANT_LIFETIME } from "./devices.ts";
import { detectTailscaleStatus, listLanIps, OFFICIAL_PUSH_GATEWAY_URL, OFFICIAL_RELAY_URL } from "./remote-access.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function makeConfig(overrides: Partial<HostConfig> = {}): HostConfig {
  const home = mkdtempSync(join(tmpdir(), "ramulus-conn-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Connectivity Test Mac",
    ...overrides,
  };
}

async function startFixture(
  options: {
    config?: HostConfig;
    env?: NodeJS.ProcessEnv;
    routes?: Array<
      | { kind: "lan" | "tailscale"; origin: string }
      | { kind: "relay"; origin: string; hostPublicKey: string; accessToken: string }
    >;
    pushFetch?: typeof fetch;
    adapter?: ReturnType<typeof createControlledAdapter>;
    detectTailscale?: () => Promise<{
      installed: boolean;
      running: boolean;
      dnsName: string | null;
      suggestedOrigin: string | null;
      httpsServeActive: boolean;
      recommendedServePort?: number | null;
      recommendedServeCommand?: string | null;
    }>;
    execTailscale?: (
      file: string,
      args: readonly string[],
      opts: { timeout: number; windowsHide: boolean; env?: NodeJS.ProcessEnv },
    ) => Promise<{ stdout: string; stderr: string }>;
    listLanIps?: () => string[];
    now?: () => number;
  } = {},
) {
  const cfg = options.config ?? makeConfig();
  const adapter = options.adapter ?? createControlledAdapter("codex");
  const env = { PATH: "", HOME: cfg.home, ...options.env };
  const host = createHost(cfg, {
    adapters: [adapter],
    probeOnStart: false,
    env,
    routes: options.routes ?? [{ kind: "lan", origin: "https://initial.lan.invalid" }],
    agentSoftware: { env, autoCheckOnStart: false },
    ...(options.now ? { runtime: { now: options.now } } : {}),
    ...(options.pushFetch ? { pushFetch: options.pushFetch } : {}),
    remoteAccess: {
      detectTailscale:
        options.detectTailscale ??
        (async () => ({
          installed: true,
          running: true,
          dnsName: "mac.tail1234.ts.net",
          suggestedOrigin: "https://mac.tail1234.ts.net",
          httpsServeActive: true,
        })),
      listLanIps: options.listLanIps ?? (() => ["192.168.1.42"]),
      ...(options.execTailscale ? { execTailscale: options.execTailscale } : {}),
    },
  });
  await host.executors.refresh();
  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  host.setBoundPort(addr.port);
  const origin = `http://127.0.0.1:${addr.port}`;
  const stop = async () => {
    if (server.listening) {
      server.close();
      server.closeAllConnections();
      await once(server, "close");
    }
    await host.close();
  };
  cleanup.push(stop);
  const operator = {
    authorization: `Ramulus-Host ${host.token}`,
    "content-type": "application/json",
  };
  const bearer = {
    authorization: `Bearer ${host.token}`,
    "content-type": "application/json",
  };
  return { cfg, host, app, adapter, origin, operator, bearer, stop };
}

async function pairDevice(
  host: ReturnType<typeof createHost>,
  opts: {
    name?: string;
    scope?: "full" | "all_workspaces" | "selected_workspaces";
    workspaceIds?: string[];
    capabilities: DeviceCapability[];
    lanOrigin?: string;
    relay?: boolean;
    now?: number;
  },
) {
  const invite = host.devices.issue(
    {
      scope: opts.scope ?? "selected_workspaces",
      workspaceIds: opts.workspaceIds ?? [],
      capabilities: opts.capabilities,
      ...(opts.lanOrigin ? { lanOrigin: opts.lanOrigin } : {}),
      relay: opts.relay ?? false,
    },
    opts.now,
  );
  if (!invite) throw new Error("Failed to issue invite");
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in key)) throw new Error("Expected Ed25519 key pair");
  const input = {
    id: invite.id,
    code: invite.code,
    name: opts.name ?? "Paired Phone",
    deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
    devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
  };
  const proof = Buffer.from(
    await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
  ).toString("base64url");
  const grant = host.devices.redeem({ ...input, proof } as RedeemInvite, false, opts.now);
  if (!grant) throw new Error("Failed to redeem invite");
  const headers = {
    "content-type": "application/json",
    authorization: `Ramulus-Device ${input.deviceToken}`,
    "x-ramulus-host": invite.hostId,
    "x-ramulus-epoch": invite.dataEpoch,
  };
  return { invite, grant, token: input.deviceToken, headers };
}

async function pairBrowser(
  origin: string,
  operatorHeaders: Record<string, string>,
  host: ReturnType<typeof createHost>,
  browserCookies?: string,
) {
  const pairRes = await fetch(origin + Routes.pairCodes, {
    method: "POST",
    headers: { authorization: `Bearer ${host.token}` },
  });
  expect(pairRes.status).toBe(200);
  const { code } = (await pairRes.json()) as { code: string };
  const redeemRes = await fetch(origin + Routes.pair, {
    method: "POST",
    headers: { "content-type": "application/json", origin, ...(browserCookies ? { cookie: browserCookies } : {}) },
    body: JSON.stringify({ code }),
  });
  expect(redeemRes.status).toBe(200);
  const setCookie = redeemRes.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0] ?? "";
  expect(cookie.startsWith(`${host.auth.sessionCookieName}=`)).toBe(true);
  return { cookie, sessionId: cookie.slice(cookie.indexOf("=") + 1), operatorHeaders };
}

describe("Wave 4 Track A: Multi-Device Connectivity, Discovery, Scope Parity, Push, Step-Up & Continuity", () => {
  it("keeps browser sessions independent across two Hosts on the same hostname, reloading and restarting", async () => {
    const a = await startFixture();
    const b = await startFixture();
    expect(new URL(a.origin).hostname).toBe(new URL(b.origin).hostname);
    expect(new URL(a.origin).port).not.toBe(new URL(b.origin).port);
    const jar = new Map<string, string>();
    const remember = (header: string) => {
      const pair = header.split(";")[0]!;
      const eq = pair.indexOf("=");
      if (/;\s*Max-Age=0(?:;|$)/i.test(header)) jar.delete(pair.slice(0, eq));
      else jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    };
    const browserCookies = () => Array.from(jar, ([key, value]) => `${key}=${value}`).join("; ");
    const request = async (origin: string, path: string = Routes.snapshot, method = "GET") => {
      // Both test listeners are HTTP on 127.0.0.1 with host-only Path=/ cookies.
      // A single browser jar keys these cookies by name, independent of port.
      const cookie = browserCookies();
      const res = await fetch(origin + path, {
        method,
        headers: { origin, cookie, "content-type": "application/json", "sec-fetch-site": "same-origin" },
      });
      for (const header of res.headers.getSetCookie()) remember(header);
      await res.body?.cancel();
      return res.status;
    };
    remember((await pairBrowser(a.origin, a.operator, a.host)).cookie);
    expect(await request(a.origin)).toBe(200);
    expect(await request(b.origin)).toBe(401);
    const pairedB = await pairBrowser(b.origin, b.operator, b.host, browserCookies());
    remember(pairedB.cookie);
    expect([await request(b.origin), await request(a.origin), await request(b.origin)]).toEqual([200, 200, 200]);
    expect(jar.size).toBe(2);
    await a.stop();
    const restarted = await startFixture({ config: a.cfg });
    expect(restarted.host.hostId).toBe(a.host.hostId);
    expect(await request(restarted.origin)).toBe(200);
    expect(await request(restarted.origin, ConnectivityRoutes.browserLogout, "POST")).toBe(200);
    expect([await request(restarted.origin), await request(b.origin)]).toEqual([401, 200]);
    expect(jar.size).toBe(1);
    const self = b.host.auth.listBrowserSessions(pairedB.sessionId).find((session) => session.current);
    expect(self).toBeDefined();
    expect(await request(b.origin, `${ConnectivityRoutes.browserSessions}/${self!.id}`, "DELETE")).toBe(200);
    expect(jar.size).toBe(0);
    expect(b.host.auth.checkSession(pairedB.sessionId)).toBe(false);
  });

  it("migrates only pre-upgrade browser sessions from this Host without extending their lifetime", async () => {
    const cfg = makeConfig();
    mkdirSync(cfg.dataDir, { recursive: true });
    const db = openDb(join(cfg.dataDir, "host.db"));
    const createdAt = Date.now() - 86_400_000;
    const legacy = () => {
      const id = randomBytes(32).toString("base64url");
      const idHash = createHash("sha256").update(id).digest("hex");
      db.prepare("INSERT INTO browser_sessions (id_hash, created_at) VALUES (?, ?)").run(idHash, createdAt);
      return { id, idHash, cookie: `${LEGACY_SESSION_COOKIE}=${id}` };
    };
    const old = legacy();
    const toLogout = legacy();
    const toRevoke = legacy();
    const stale = legacy();
    db.close();

    const a = await startFixture({ config: cfg });
    const b = await startFixture();
    const name = a.host.auth.sessionCookieName;
    const get = async (origin: string, cookie: string, extra: Record<string, string> = {}) => {
      const res = await fetch(origin + ConnectivityRoutes.stepUpStatus, { headers: { origin, cookie, ...extra } });
      await res.body?.cancel();
      return { status: res.status, set: res.headers.getSetCookie() };
    };
    expect(await get(b.origin, old.cookie)).toEqual({ status: 401, set: [] });
    expect(await get(a.origin, old.cookie, { origin: b.origin })).toEqual({ status: 403, set: [] });
    expect(await get(a.origin, old.cookie, { authorization: "Bearer invalid" })).toEqual({ status: 401, set: [] });
    for (const invalid of ["", "invalid", "bad value"]) {
      expect(await get(a.origin, `${name}=${invalid}; ${old.cookie}`)).toEqual({ status: 401, set: [] });
    }

    // A second startup request may already be in flight before Set-Cookie reaches the browser.
    const secure = await a.app.request(`https://host.example${ConnectivityRoutes.stepUpStatus}`, {
      headers: { cookie: old.cookie, origin: "https://host.example" },
    });
    expect(secure.status).toBe(200);
    expect(secure.headers.getSetCookie()).toHaveLength(2);
    expect(secure.headers.getSetCookie().every((header) => header.includes("Secure"))).toBe(true);
    const { status, set } = await get(a.origin, old.cookie);
    expect(status).toBe(200);
    expect(set).toHaveLength(2);
    const scoped = set.find((header) => header.startsWith(`${name}=`))!;
    expect(scoped.startsWith(`${name}=${old.id};`)).toBe(true);
    expect(set.some((header) => header.startsWith(`${LEGACY_SESSION_COOKIE}=;`) && header.includes("Max-Age=0"))).toBe(
      true,
    );
    for (const header of set) {
      expect(["Path=/", "HttpOnly", "SameSite=Lax"].every((attr) => header.includes(attr))).toBe(true);
      expect(header.includes("Secure") || header.includes("Domain=")).toBe(false);
    }
    const seconds = Number(/Max-Age=(\d+)/i.exec(scoped)?.[1]);
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual(SESSION_MAX_AGE - 86_400);
    const scopedCookie = scoped.split(";", 1)[0]!;
    expect(await get(a.origin, scopedCookie)).toEqual({ status: 200, set: [] });
    expect(await get(a.origin, old.cookie)).toEqual({ status: 401, set: [] });
    expect(a.host.auth.listBrowserSessions(old.id).find((row) => row.current)?.createdAt).toBe(createdAt);

    const paired = await pairBrowser(a.origin, a.operator, a.host);
    const asOld = `${LEGACY_SESSION_COOKIE}=${paired.sessionId}`;
    expect((await get(a.origin, asOld)).status).toBe(401);
    const logout = await fetch(a.origin + ConnectivityRoutes.browserLogout, {
      method: "POST",
      headers: { cookie: toLogout.cookie, origin: a.origin, "content-type": "application/json" },
    });
    expect(await logout.json()).toMatchObject({ revoked: true });
    expect(logout.headers.getSetCookie().every((header) => header.includes("Max-Age=0"))).toBe(true);
    expect((await get(a.origin, toLogout.cookie)).status).toBe(401);
    expect(a.host.auth.revokeBrowserSession(toRevoke.idHash.slice(0, 16))).toBe(true);
    expect((await get(a.origin, toRevoke.cookie)).status).toBe(401);

    await a.stop();
    const next = await startFixture({ config: cfg });
    expect((await get(next.origin, scopedCookie)).status).toBe(200);
    expect((await get(next.origin, old.cookie)).status).toBe(401);
    expect((await get(next.origin, asOld)).status).toBe(401);
    expect((await get(next.origin, paired.cookie)).status).toBe(200);

    // A stale old login from this same Host must not silently reappear after logout.
    const mixedLogout = await fetch(next.origin + ConnectivityRoutes.browserLogout, {
      method: "POST",
      headers: { cookie: `${paired.cookie}; ${stale.cookie}`, origin: next.origin, "content-type": "application/json" },
    });
    expect(await mixedLogout.json()).toMatchObject({ revoked: true });
    expect((await get(next.origin, stale.cookie)).status).toBe(401);
    expect((await get(next.origin, scopedCookie)).status).toBe(200);
  });

  it("slides DeviceGrant expiresAt atomically on rotate() up to MAX_GRANT_LIFETIME (365 days)", async () => {
    const f = await startFixture();
    const wsId = f.host.repo.workspaces()[0]!.id;
    const t0 = 1_700_000_000_000;
    const { grant, token } = await pairDevice(f.host, {
      workspaceIds: [wsId],
      capabilities: ["read"],
      now: t0,
    });
    expect(grant.expiresAt).toBe(t0 + GRANT_TTL);

    // Rotate 10 days later -> extends to t0 + 40 days in both DB column and stored JSON
    const day = 24 * 60 * 60_000;
    const t1 = t0 + 10 * day;
    const token2 = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const rotated1 = f.host.devices.rotateWithGrant(grant.id, `Ramulus-Device ${token}`, token2, t1);
    expect(rotated1).not.toBeNull();
    expect(rotated1!.expiresAt).toBe(t1 + GRANT_TTL);

    // Verify check() succeeds past original t0 + GRANT_TTL because of sliding extension
    expect(f.host.devices.check(`Ramulus-Device ${token2}`, false, t0 + 35 * day)?.expiresAt).toBe(t1 + GRANT_TTL);

    // Rotate near the 365-day ceiling -> capped at t0 + MAX_GRANT_LIFETIME
    let currentToken = token2;
    for (let step = 1; step <= 13; step++) {
      const ts = t0 + step * 28 * day;
      if (ts >= t0 + MAX_GRANT_LIFETIME) break;
      const nextToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
      const ok = f.host.devices.rotate(grant.id, `Ramulus-Device ${currentToken}`, nextToken, ts);
      expect(ok).toBe(true);
      currentToken = nextToken;
    }
    const nearEnd = t0 + 355 * day;
    const finalToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const rotatedFinal = f.host.devices.rotateWithGrant(
      grant.id,
      `Ramulus-Device ${currentToken}`,
      finalToken,
      nearEnd,
    );
    expect(rotatedFinal).not.toBeNull();
    expect(rotatedFinal!.expiresAt).toBe(t0 + MAX_GRANT_LIFETIME);
    expect(f.host.devices.liveGrant(grant.id, nearEnd)?.expiresAt).toBe(t0 + MAX_GRANT_LIFETIME);
    expect(f.host.devices.liveGrant(grant.id, t0 + MAX_GRANT_LIFETIME)).toBeNull();

    // HTTP /api/host/session/rotate keeps 204 status and advertises new expiry header
    const liveDevice = await pairDevice(f.host, { workspaceIds: [wsId], capabilities: ["read"] });
    const httpNextToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const rotateRes = await fetch(f.origin + HostAccessRoutes.rotate, {
      method: "POST",
      headers: liveDevice.headers,
      body: JSON.stringify({ token: httpNextToken }),
    });
    expect(rotateRes.status).toBe(204);
    expect(Number(rotateRes.headers.get("x-ramulus-grant-expires-at"))).toBeGreaterThanOrEqual(
      liveDevice.grant.expiresAt,
    );
  });

  it("grants granular remote scope parity for companion, plans, library, projects, and worktrees while preserving isolation", async () => {
    const f = await startFixture({ env: { PATH: process.env.PATH ?? "" } });
    const visibleDir = join(f.cfg.home, "visible-repo");
    const hiddenDir = join(f.cfg.home, "hidden-repo");
    mkdirSync(visibleDir, { recursive: true });
    mkdirSync(hiddenDir, { recursive: true });

    // Initialize real git repo for visibleDir so worktree.create executes end-to-end
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    execFileSync("git", ["init", "-b", "main"], { cwd: visibleDir, env: gitEnv });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: visibleDir, env: gitEnv });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: visibleDir, env: gitEnv });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: visibleDir, env: gitEnv });
    writeFileSync(join(visibleDir, "README.md"), "# Demo\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: visibleDir, env: gitEnv });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: visibleDir, env: gitEnv });

    const visWsReceipt = await executeCommand(f.host, {
      type: "workspace.add",
      commandId: "cmd-add-vis-ws",
      projectId: null,
      path: visibleDir,
      name: "Visible Repo",
    });
    const visibleWsId = visWsReceipt.result!.workspaceId!;
    const visProjectId = f.host.repo.workspace(visibleWsId)!.projectId;

    const hidWsReceipt = await executeCommand(f.host, {
      type: "workspace.add",
      commandId: "cmd-add-hid-ws",
      projectId: null,
      path: hiddenDir,
      name: "Hidden Repo",
    });
    const hiddenWsId = hidWsReceipt.result!.workspaceId!;
    const hiddenProjectId = f.host.repo.workspace(hiddenWsId)!.projectId;

    // 1. Read-only device can inspect snapshot (including companions), but mutations are rejected (403)
    const limited = await pairDevice(f.host, {
      workspaceIds: [visibleWsId],
      capabilities: ["read"],
    });
    const limitedSnap = (await (
      await fetch(f.origin + Routes.snapshot, { headers: limited.headers })
    ).json()) as Snapshot;
    expect((limitedSnap.companions ?? []).length).toBeGreaterThanOrEqual(1);
    expect(
      (
        await fetch(f.origin + Routes.commands, {
          method: "POST",
          headers: limited.headers,
          body: JSON.stringify({
            type: "companion.matter.create",
            commandId: "cmd-lim-companion-1",
            companionId: "companion_any",
            title: "Denied Matter",
          }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(f.origin + Routes.commands, {
          method: "POST",
          headers: limited.headers,
          body: JSON.stringify({ type: "project.create", commandId: "cmd-lim-proj-1", name: "Denied" }),
        })
      ).status,
    ).toBe(403);

    // 2. Device WITH operate (workspace-scoped) + admin device (full scope) matrix verification
    const full = await pairDevice(f.host, {
      scope: "selected_workspaces",
      workspaceIds: [visibleWsId],
      capabilities: ["read", "operate"],
    });
    const adminDev = await pairDevice(f.host, {
      scope: "full",
      workspaceIds: [],
      capabilities: ["read", "operate", "admin"],
    });
    const sendCmd = async (cmd: Record<string, unknown>, headers = full.headers) => {
      const res = await fetch(f.origin + Routes.commands, {
        method: "POST",
        headers,
        body: JSON.stringify(cmd),
      });
      return { status: res.status, body: (await res.json()) as Receipt };
    };

    // Companion: included in snapshot, daily actions work, configure/register obey DeviceGrant tiers, deleteFiles=true is operator-only
    const fullSnap = (await (await fetch(f.origin + Routes.snapshot, { headers: full.headers })).json()) as Snapshot;
    expect((fullSnap.companions ?? []).length).toBeGreaterThanOrEqual(1);
    const primaryCompanionId = fullSnap.primaryCompanionId!;
    expect(primaryCompanionId).toBeTruthy();
    expect(
      (
        await sendCmd({
          type: "companion.configure",
          commandId: "cmd-companion-cfg-1",
          companionId: primaryCompanionId,
          patch: { name: "Remote Buddy" },
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "companion.matter.create",
          commandId: "cmd-companion-matter-1",
          companionId: primaryCompanionId,
          title: "Remote matter",
        })
      ).body.status,
    ).toBe("accepted");
    const createdCompanionRes = await sendCmd({
      type: "companion.create",
      commandId: "cmd-companion-create-1",
      name: "Remote Secondary",
      preset: "blank",
    });
    expect(createdCompanionRes.body.status).toBe("accepted");
    const createdCompanionId = createdCompanionRes.body.result!.companionId!;
    // Paired devices can never delete host files even with admin; operate-only cannot delete Companion
    expect(
      (
        await sendCmd({
          type: "companion.delete",
          commandId: "cmd-companion-del-operate-denied",
          companionId: createdCompanionId,
          deleteFiles: false,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await sendCmd(
          {
            type: "companion.delete",
            commandId: "cmd-companion-del-files-denied",
            companionId: createdCompanionId,
            deleteFiles: true,
          },
          adminDev.headers,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await sendCmd(
          {
            type: "companion.delete",
            commandId: "cmd-companion-del-ok",
            companionId: createdCompanionId,
            deleteFiles: false,
          },
          adminDev.headers,
        )
      ).body.status,
    ).toBe("accepted");

    expect(
      (
        await sendCmd({
          type: "companion.publish",
          commandId: "cmd-companiononly-pub-denied",
          companionId: primaryCompanionId,
          turnId: "turn_x",
          opId: "op_12345678",
          intent: "answer",
          text: "Should be blocked for devices",
        })
      ).status,
    ).toBe(403);

    // Plans: create/update/enable/setExecution/remove for visible workspace; hidden workspace rejected
    const spec = {
      title: "Daily summary",
      cadence: { kind: "daily" as const, hour: 9, minute: 0 },
      timeZone: "UTC",
      missedPolicy: "skip" as const,
      target: {
        kind: "new" as const,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto" as const,
        text: "Summarize status",
      },
    };
    const hiddenSched = await sendCmd({
      type: "schedule.create",
      commandId: "cmd-sched-hid-1",
      workspaceId: hiddenWsId,
      spec,
      enabled: true,
    });
    expect(hiddenSched.status).toBe(403);

    const createdSched = await sendCmd({
      type: "schedule.create",
      commandId: "cmd-sched-vis-1",
      workspaceId: visibleWsId,
      spec,
      enabled: true,
    });
    expect(createdSched.status).toBe(200);
    expect(createdSched.body.status).toBe("accepted");
    const scheduleId = createdSched.body.result!.scheduleId!;

    expect(
      (
        await sendCmd({
          type: "schedule.update",
          commandId: "cmd-sched-upd-1",
          scheduleId,
          revision: 1,
          spec: { ...spec, title: "Updated summary" },
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "schedule.enable",
          commandId: "cmd-sched-en-1",
          scheduleId,
          revision: 2,
          enabled: false,
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "schedule.setExecution",
          commandId: "cmd-sched-exec-1",
          scheduleId,
          revision: 3,
          allowed: false,
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "schedule.remove",
          commandId: "cmd-sched-rem-1",
          scheduleId,
          revision: 4,
        })
      ).body.status,
    ).toBe("accepted");

    // Library: add/update/setDisabled/target/targetBatch/remove work; hook & library.settings.update remain blocked
    const libAdd = await sendCmd({
      type: "library.add",
      commandId: "cmd-lib-add-1",
      resource: { kind: "instruction", name: "remote-style", text: "Be concise.", order: 0 },
    });
    expect(libAdd.status).toBe(200);
    expect(libAdd.body.status).toBe("accepted");
    const entryId = libAdd.body.result!.entryId!;

    expect(
      (
        await sendCmd({
          type: "library.update",
          commandId: "cmd-lib-upd-1",
          entryId,
          revision: 1,
          resource: { kind: "instruction", name: "remote-style", text: "Be super concise.", order: 1 },
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "library.setDisabled",
          commandId: "cmd-lib-dis-1",
          entryId,
          disabled: true,
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "library.target",
          commandId: "cmd-lib-tgt-1",
          entryId,
          target: { workspaceId: visibleWsId, executor: "codex" },
          enabled: true,
        })
      ).body.status,
    ).toBe("accepted");
    // Hidden workspace target is denied
    expect(
      (
        await sendCmd({
          type: "library.target",
          commandId: "cmd-lib-tgt-hid",
          entryId,
          target: { workspaceId: hiddenWsId, executor: "codex" },
          enabled: true,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await sendCmd({
          type: "library.targetBatch",
          commandId: "cmd-lib-batch-1",
          entryIds: [entryId],
          workspaceId: visibleWsId,
          executor: "codex",
          enabled: false,
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "library.remove",
          commandId: "cmd-lib-rem-1",
          entryId,
          revision: 5,
        })
      ).body.status,
    ).toBe("accepted");
    // library.settings.update remains operator-only
    expect(
      (
        await sendCmd({
          type: "library.settings.update",
          commandId: "cmd-lib-settings-1",
          settings: f.host.repo.librarySettings(),
        })
      ).status,
    ).toBe(403);
    // Hooks remain blocked for paired devices
    expect(
      (
        await sendCmd({
          type: "library.add",
          commandId: "cmd-lib-hook-1",
          resource: {
            kind: "hook",
            name: "evil-hook",
            event: "before-tool",
            command: "echo hi",
            matcher: "",
            timeout: 30,
          },
        })
      ).status,
    ).toBe(403);

    // Projects: create, rename visible/empty project, delete empty project; hidden project denied
    const projCreate = await sendCmd({
      type: "project.create",
      commandId: "cmd-proj-create-1",
      name: "Remote Project",
    });
    expect(projCreate.status).toBe(200);
    expect(projCreate.body.status).toBe("accepted");
    const createdProjectId = projCreate.body.result!.projectId!;

    const snapWithProj = (await (
      await fetch(f.origin + Routes.snapshot, { headers: full.headers })
    ).json()) as Snapshot;
    expect(snapWithProj.projects.some((p) => p.id === createdProjectId)).toBe(true);
    expect(snapWithProj.projects.some((p) => p.id === hiddenProjectId)).toBe(false);

    expect(
      (
        await sendCmd({
          type: "project.rename",
          commandId: "cmd-proj-ren-1",
          projectId: createdProjectId,
          name: "Renamed Remote Project",
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "project.rename",
          commandId: "cmd-proj-ren-vis",
          projectId: visProjectId,
          name: "Visible Renamed",
        })
      ).body.status,
    ).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "project.rename",
          commandId: "cmd-proj-ren-hid",
          projectId: hiddenProjectId,
          name: "Sneaky",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await sendCmd({
          type: "project.delete",
          commandId: "cmd-proj-del-1",
          projectId: createdProjectId,
        })
      ).body.status,
    ).toBe("accepted");

    // Selected-workspace device cannot cascade-delete a project that also contains an unauthorized workspace.
    const extraDir = join(f.cfg.home, "hidden-sibling");
    mkdirSync(extraDir, { recursive: true });
    const addSibling = await executeCommand(f.host, {
      type: "workspace.add",
      commandId: "cmd-add-hidden-sibling",
      projectId: visProjectId,
      path: extraDir,
      name: "Hidden Sibling",
    });
    expect(addSibling.status).toBe("accepted");
    expect(
      (
        await sendCmd({
          type: "project.delete",
          commandId: "cmd-proj-del-partial-scope",
          projectId: visProjectId,
        })
      ).status,
    ).toBe(403);
    expect(f.host.repo.project(visProjectId)).not.toBeNull();

    // Worktrees: worktree.create on visible workspace succeeds; hidden workspace and out-of-root explicit path denied
    const wtHidden = await sendCmd({
      type: "worktree.create",
      commandId: "cmd-wt-hid-1",
      sourceWorkspaceId: hiddenWsId,
      branch: "feat/hidden",
    });
    expect(wtHidden.status).toBe(403);

    const wtEscape = await sendCmd({
      type: "worktree.create",
      commandId: "cmd-wt-escape-1",
      sourceWorkspaceId: visibleWsId,
      branch: "feat/escape",
      path: join(f.cfg.home, "outside-wt"),
    });
    expect(wtEscape.status).toBe(403);

    const wtCreate = await sendCmd({
      type: "worktree.create",
      commandId: "cmd-wt-create-1",
      sourceWorkspaceId: visibleWsId,
      branch: "feat/remote-wt",
    });
    expect(wtCreate.status).toBe(200);
    expect(wtCreate.body.status).toBe("accepted");
    expect(wtCreate.body.result?.workspaceId).toBeTruthy();
  });

  it("allows paired registration and recovery with full scope and keeps recovery permissions separate", async () => {
    const fixture = await startFixture();
    const registrar = await pairDevice(fixture.host, { scope: "full", capabilities: ["admin"] });
    const readOnly = await pairDevice(fixture.host, { scope: "full", capabilities: ["read"] });
    const post = (headers: Record<string, string>, command: Record<string, unknown>) =>
      fetch(fixture.origin + Routes.commands, { method: "POST", headers, body: JSON.stringify(command) });
    const create = {
      type: "workspace.create",
      commandId: "paired-create",
      path: join(fixture.cfg.home, "new-workspace"),
      projectId: null,
      name: "New Workspace",
      mode: { kind: "empty", initGit: false },
    };
    expect((await post(readOnly.headers, create)).status).toBe(403);
    const created = await post(registrar.headers, create);
    expect(created.status).toBe(200);
    const receipt = (await created.json()) as Receipt;
    expect(receipt.status).toBe("accepted");
    const operation = fixture.host.repo.worktreeOp(receipt.result!.operationId!)!;
    expect(operation).toMatchObject({ kind: "workspace_create", status: "completed" });
    fixture.host.repo.write(() => fixture.host.repo.saveWorktreeOp({ ...operation, status: "unknown" }));

    const worktrees = await pairDevice(fixture.host, {
      scope: "selected_workspaces",
      workspaceIds: [receipt.result!.workspaceId!],
      capabilities: ["operate"],
    });
    const reconcile = { type: "workspace.reconcile", commandId: "paired-reconcile", operationId: operation.id };
    expect((await post(worktrees.headers, { ...reconcile, type: "worktree.reconcile" })).status).toBe(403);
    expect((await post(worktrees.headers, reconcile)).status).toBe(403);
    expect(await (await post(registrar.headers, reconcile)).json()).toMatchObject({
      status: "accepted",
      result: { operationId: operation.id, workspaceId: receipt.result!.workspaceId, status: "reconciled" },
    });
  });

  it("edits an existing device grant and enforces the same workspace bounds after the edit", async () => {
    const fixture = await startFixture();
    const makeWorkspace = async (name: string) => {
      const path = join(fixture.cfg.home, name);
      mkdirSync(path);
      const receipt = await executeCommand(fixture.host, {
        type: "workspace.add",
        commandId: `add-${name}`,
        projectId: null,
        path,
        name,
      });
      return receipt.result!.workspaceId!;
    };
    const allowed = await makeWorkspace("allowed");
    const hidden = await makeWorkspace("hidden");
    const device = await pairDevice(fixture.host, { workspaceIds: [allowed], capabilities: ["read"] });
    const rename = (workspaceId: string, name: string) =>
      fetch(fixture.origin + Routes.commands, {
        method: "POST",
        headers: device.headers,
        body: JSON.stringify({ type: "workspace.rename", commandId: `rename-${name}`, workspaceId, name }),
      });
    const edit = (headers: Record<string, string>, agentDispatchWorkspaceIds: string[]) =>
      fetch(fixture.origin + HostAccessRoutes.device(device.grant.id), {
        method: "PUT",
        headers,
        body: JSON.stringify({ capabilities: ["operate", "dispatch"], agentDispatchWorkspaceIds }),
      });
    expect((await fetch(fixture.origin + HostAccessRoutes.connections, { headers: device.headers })).status).toBe(403);
    expect((await rename(allowed, "before")).status).toBe(403);
    expect((await edit(device.headers, [allowed])).status).toBe(403);
    expect((await edit(fixture.operator, [hidden])).status).toBe(400);
    const result = await edit(fixture.operator, [allowed]);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      id: device.grant.id,
      workspaceIds: [allowed],
      agentDispatchWorkspaceIds: [allowed],
    });
    expect((await rename(hidden, "outside")).status).toBe(403);
    expect(await (await rename(allowed, "after")).json()).toMatchObject({ status: "accepted" });
    expect(fixture.host.repo.workspace(allowed)?.name).toBe("after");
  });

  it("enforces device workspace scope for Knowledge writes, indirect target IDs, and snapshots", async () => {
    const fixture = await startFixture();
    const prepareSpec = async (name: string) => {
      const path = join(fixture.cfg.home, name);
      mkdirSync(path);
      const workspace = await executeCommand(fixture.host, {
        type: "workspace.add",
        commandId: `knowledge-workspace-${name}`,
        projectId: null,
        path,
        name,
      });
      const workspaceId = workspace.result!.workspaceId!;
      const created = await executeCommand(fixture.host, {
        type: "spec.create",
        commandId: `spec-create-${name}`,
        scope: "project",
        projectId: null,
        workspaceId,
        storageKind: "in_repo",
        inRepoSubPath: "spec",
        title: `Spec ${name}`,
        template: "single",
        summary: "",
      });
      return { workspaceId, specId: created.result!.specId! };
    };
    const allowed = await prepareSpec("allowed");
    const hidden = await prepareSpec("hidden");
    const device = await pairDevice(fixture.host, { workspaceIds: [allowed.workspaceId], capabilities: ["operate"] });
    const send = (command: Record<string, unknown>, headers: HeadersInit = device.headers) =>
      fetch(fixture.origin + Routes.commands, { method: "POST", headers, body: JSON.stringify(command) });

    expect(
      (await send({ type: "spec.update", commandId: "hidden-update", specId: hidden.specId, title: "Nope" })).status,
    ).toBe(403);
    expect(
      (
        await send({
          type: "spec.create",
          commandId: "hidden-ws-create",
          scope: "project",
          workspaceId: hidden.workspaceId,
          title: "Wrong workspace",
        })
      ).status,
    ).toBe(403);
    expect(
      await (
        await send({
          type: "spec.update",
          commandId: "visible-update",
          specId: allowed.specId,
          title: "Allowed Updated",
        })
      ).json(),
    ).toMatchObject({ status: "accepted" });

    const snapshot = (await (
      await fetch(fixture.origin + Routes.snapshot, { headers: device.headers })
    ).json()) as Snapshot;
    expect(snapshot.specs?.map(({ id }) => id)).toEqual([allowed.specId]);
  });

  it("persists remote access config & 0o600 relay tokens, honors env locks, updates dynamic routes, and detects Tailscale/LAN", async () => {
    // 1. Unit test Tailscale detection & LAN IP enumeration
    const tsRunning = await detectTailscaleStatus({
      hostPort: 4317,
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return {
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: "studio-mac.tail999.ts.net.", Online: true },
            }),
            stderr: "",
          };
        }
        return {
          stdout: JSON.stringify({
            TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true }, "8445": { HTTP: true } },
            Web: {
              "studio-mac.tail999.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } },
              "studio-mac.tail999.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:4317" } } },
              "studio-mac.tail999.ts.net:8445": { Handlers: { "/": { Proxy: "http://127.0.0.1:4317" } } },
            },
          }),
          stderr: "",
        };
      },
    });
    expect(tsRunning).toEqual({
      installed: true,
      running: true,
      dnsName: "studio-mac.tail999.ts.net",
      suggestedOrigin: "https://studio-mac.tail999.ts.net:8443",
      httpsServeActive: true,
    });

    const tsMissing = await detectTailscaleStatus({
      exec: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
    });
    expect(tsMissing.installed).toBe(false);
    expect(tsMissing.running).toBe(false);

    const ips = listLanIps({
      lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "", internal: true, cidr: null }],
      en0: [
        { address: "192.168.10.5", netmask: "255.255.255.0", family: "IPv4", mac: "", internal: false, cidr: null },
      ],
      utun3: [{ address: "100.64.0.10", netmask: "255.192.0.0", family: "IPv4", mac: "", internal: false, cidr: null }],
      utun8: [{ address: "198.18.0.1", netmask: "255.254.0.0", family: "IPv4", mac: "", internal: false, cidr: null }],
      awdl0: [{ address: "169.254.1.2", netmask: "255.255.0.0", family: "IPv4", mac: "", internal: false, cidr: null }],
    });
    expect(ips).toEqual(["192.168.10.5", "100.64.0.10"]);

    // 2. Persisted CRUD & dynamic route updates
    const cfg = makeConfig();
    const f1 = await startFixture({ config: cfg, routes: [] });
    const wsId = f1.host.repo.workspaces()[0]!.id;

    // Initial invite fails when no routes are configured
    expect(
      (
        await fetch(f1.origin + HostAccessRoutes.invitations, {
          method: "POST",
          headers: f1.operator,
          body: JSON.stringify({ workspaceIds: [wsId], capabilities: ["read"] }),
        })
      ).status,
    ).toBe(503);

    const regToken = "reg_secret_token_abcdefghijklmnopqrstuvwxyz123";
    const accToken = "acc_secret_token_zyxwvutsrqponmlkjihgfedcba987";

    const putRes = await fetch(f1.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f1.operator,
      body: JSON.stringify({
        lanEnabled: true,
        lanOrigin: "https://my-mac.local:4317/",
        tailscaleOrigin: "https://mac.tail1234.ts.net",
        relayMode: "self_hosted",
        relayUrl: "wss://relay.example.com",
        relayRegistrationToken: regToken,
        relayAccessToken: accToken,
        pushEnabled: true,
      }),
    });
    expect(putRes.status).toBe(200);
    const putText = await putRes.text();
    // Tokens MUST NEVER appear in API responses
    expect(putText).not.toContain(regToken);
    expect(putText).not.toContain(accToken);
    const updated = JSON.parse(putText) as RemoteAccessStatus;
    expect(updated.config).toEqual({
      lanEnabled: true,
      allowNatTraversal: true,
      lanOrigin: "https://my-mac.local:4317",
      tailscaleOrigin: "https://mac.tail1234.ts.net",
      relayMode: "self_hosted",
      relayUrl: "wss://relay.example.com",
      relayConfigured: true,
      pushGatewayUrl: OFFICIAL_PUSH_GATEWAY_URL,
      pushEnabled: true,
    });
    expect(updated.envLocked).toEqual({ lanOrigin: false, tailscaleOrigin: false, relay: false });

    // Token file exists with 0o600 permissions
    const tokenFile = join(cfg.dataDir, "relay-tokens.json");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(tokenFile, "utf8"))).toEqual({
      registrationToken: regToken,
      accessToken: accToken,
    });

    // Dynamic direct routes immediately enable invitation issuance!
    const inviteRes = await fetch(f1.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f1.operator,
      body: JSON.stringify({ workspaceIds: [wsId], capabilities: ["read"] }),
    });
    expect(inviteRes.status).toBe(200);
    const invite = (await inviteRes.json()) as HostInvitation;
    expect(invite.routes.map((r) => r.origin)).toEqual(["https://my-mac.local:4317", "https://mac.tail1234.ts.net"]);

    // Paired device can GET remote-access but gets 403 on PUT
    const device = await pairDevice(f1.host, { workspaceIds: [wsId], capabilities: ["read"] });
    const devGet = await fetch(f1.origin + ConnectivityRoutes.remoteAccess, { headers: device.headers });
    expect(devGet.status).toBe(200);
    expect(await devGet.text()).not.toContain(regToken);
    expect(
      (
        await fetch(f1.origin + ConnectivityRoutes.remoteAccess, {
          method: "PUT",
          headers: device.headers,
          body: JSON.stringify({ lanEnabled: false }),
        })
      ).status,
    ).toBe(403);

    // Official relay mode defaults to OFFICIAL_RELAY_URL when relayUrl is cleared
    const officialRes = await fetch(f1.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f1.operator,
      body: JSON.stringify({ relayMode: "official", relayUrl: null, allowNatTraversal: false }),
    });
    expect(officialRes.status).toBe(200);
    expect(((await officialRes.json()) as RemoteAccessStatus).config.relayUrl).toBe(OFFICIAL_RELAY_URL);
    await f1.stop();

    // 3. Restart with env overrides -> envLocked takes highest priority over persisted DB values
    const f2 = await startFixture({
      config: cfg,
      routes: [],
      env: {
        RAMULUS_LAN_ORIGIN: "https://env-locked.lan.invalid",
        RAMULUS_TAILSCALE_ORIGIN: "https://env-locked.ts.net",
        RAMULUS_RELAY_URL: "wss://env-relay.invalid",
      },
    });
    const getRes = await fetch(f2.origin + ConnectivityRoutes.remoteAccess, { headers: f2.operator });
    expect(getRes.status).toBe(200);
    const lockedStatus = (await getRes.json()) as RemoteAccessStatus;
    expect(lockedStatus.envLocked).toEqual({ lanOrigin: true, tailscaleOrigin: true, relay: true });
    expect(lockedStatus.config.lanOrigin).toBe("https://env-locked.lan.invalid");
    expect(lockedStatus.config.tailscaleOrigin).toBe("https://env-locked.ts.net");
    expect(lockedStatus.config.relayUrl).toBe("wss://env-relay.invalid");
    expect(lockedStatus.config.allowNatTraversal).toBe(false);
    expect(f2.host.remoteAccess.natTraversalSignal.aborted).toBe(true);

    expect(lockedStatus.config.lanEnabled).toBe(true);
    f2.host.remoteAccess.setLanActive(true);
    f2.host.remoteAccess.setRuntimeHooks({
      onLanEnabledChanged: (enabled) => f2.host.remoteAccess.setLanActive(enabled),
    });
    const disabled = await fetch(f2.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f2.operator,
      body: JSON.stringify({ lanEnabled: false }),
    });
    expect(disabled.status).toBe(200);
    const disabledStatus = (await disabled.json()) as RemoteAccessStatus;
    expect(disabledStatus.config.lanEnabled).toBe(false);
    expect(disabledStatus.lan.lanActive).toBe(false);
    expect(disabledStatus.config.lanOrigin).toBe("https://env-locked.lan.invalid");
  }, 20_000);

  it("supports private LAN HTTP routes, dynamic lanActive route emission, and strict Relay URL/token validation with live Relay status", async () => {
    const cfg = makeConfig();
    const f = await startFixture({ config: cfg, routes: [] });
    const wsId = f.host.repo.workspaces()[0]!.id;

    // 1. Fresh Host with no routes returns 503 with explicit no_reachable_routes code
    const initialInvite = await fetch(f.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({ workspaceIds: [wsId], capabilities: ["read"] }),
    });
    expect(initialInvite.status).toBe(503);
    expect(((await initialInvite.json()) as { error: { code: string } }).error.code).toBe("no_reachable_routes");

    // 2. Public cleartext HTTP LAN origin is rejected; private LAN HTTP origin is accepted and immediately works in invitations
    const publicHttpRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ lanOrigin: "http://example.com:4317" }),
    });
    expect(publicHttpRes.status).toBe(400);
    expect(((await publicHttpRes.json()) as { error: { code: string } }).error.code).toBe("invalid_origin");

    const privateLanRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ lanOrigin: "http://192.168.1.22:4317" }),
    });
    expect(privateLanRes.status).toBe(200);
    const lanInviteRes = await fetch(f.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({ workspaceIds: [wsId], capabilities: ["read"] }),
    });
    expect(lanInviteRes.status).toBe(200);
    const lanInvite = (await lanInviteRes.json()) as HostInvitation;
    expect(lanInvite.routes).toEqual([{ kind: "lan", origin: "http://192.168.1.22:4317" }]);

    // 3. Clearing explicit lanOrigin + toggling lanEnabled with active dynamic LAN listener auto-emits http://<lanIp>:<port>
    let lanHookCalls = 0;
    let relayHookCalls = 0;
    f.host.remoteAccess.setRuntimeHooks({
      onLanEnabledChanged: (enabled) => {
        lanHookCalls += 1;
        f.host.remoteAccess.setLanActive(enabled);
      },
      onRelayConfigChanged: () => {
        relayHookCalls += 1;
      },
    });
    const autoLanRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ lanEnabled: true, lanOrigin: null }),
    });
    expect(autoLanRes.status).toBe(200);
    const autoLanStatus = (await autoLanRes.json()) as RemoteAccessStatus;
    expect(lanHookCalls).toBe(1);
    expect(autoLanStatus.lan.lanActive).toBe(true);
    const autoInviteRes = await fetch(f.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({ workspaceIds: [wsId], capabilities: ["read"] }),
    });
    expect(autoInviteRes.status).toBe(200);
    const autoInvite = (await autoInviteRes.json()) as HostInvitation;
    expect(autoInvite.routes[0]?.kind).toBe("lan");
    expect(autoInvite.routes[0]?.origin).toMatch(/^http:\/\/192\.168\.1\.42:\d+$/);

    // 3b. Per-invitation lanOrigin overrides the direct LAN address without changing Host defaults
    const overrideInviteRes = await fetch(f.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({
        workspaceIds: [wsId],
        capabilities: ["read"],
        lanOrigin: "http://100.102.128.85:4317",
      }),
    });
    expect(overrideInviteRes.status).toBe(200);
    const overrideInvite = (await overrideInviteRes.json()) as HostInvitation;
    expect(overrideInvite.routes).toEqual([{ kind: "lan", origin: "http://100.102.128.85:4317" }]);

    // Public cleartext HTTP override is rejected with 400
    const badOverrideRes = await fetch(f.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({
        workspaceIds: [wsId],
        capabilities: ["read"],
        lanOrigin: "http://example.com:4317",
      }),
    });
    expect(badOverrideRes.status).toBe(400);

    // 4. Relay URL validation accepts loopback ws:// and rejects non-loopback ws:// or invalid paths
    const badWsRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ relayMode: "self_hosted", relayUrl: "ws://relay.example.com" }),
    });
    expect(badWsRes.status).toBe(400);
    expect(((await badWsRes.json()) as { error: { code: string } }).error.code).toBe("invalid_relay_url");

    const badPathRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ relayMode: "self_hosted", relayUrl: "wss://relay.example.com/wrong" }),
    });
    expect(badPathRes.status).toBe(400);

    // Short / invalid Relay token rejected cleanly with invalid_relay_tokens
    const shortTokRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ relayRegistrationToken: "too-short" }),
    });
    expect(shortTokRes.status).toBe(400);
    expect(((await shortTokRes.json()) as { error: { code: string } }).error.code).toBe("invalid_relay_tokens");

    // Loopback ws:// + valid distinct tokens succeed and trigger dynamic onRelayConfigChanged hook
    const validReg = "reg_secret_token_abcdefghijklmnopqrstuvwxyz123";
    const validAcc = "acc_secret_token_zyxwvutsrqponmlkjihgfedcba987";
    const okRelayRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({
        relayMode: "self_hosted",
        relayUrl: "ws://127.0.0.1:4318",
        relayRegistrationToken: validReg,
        relayAccessToken: validAcc,
      }),
    });
    expect(okRelayRes.status).toBe(200);
    const okRelayStatus = (await okRelayRes.json()) as RemoteAccessStatus;
    expect(relayHookCalls).toBe(1);
    expect(okRelayStatus.config.relayConfigured).toBe(true);
    expect(okRelayStatus.relay?.state).toBe("connecting");
    expect(okRelayStatus.relay?.hostId).toBe(f.host.hostId);

    // Runtime Relay errors surface through GET /api/host/remote-access
    f.host.remoteAccess.setRelayStatus({
      state: "error",
      connected: false,
      error: "Relay authentication failed — verify Host ID and registration token",
      hostPublicKey: "pub_test_1",
    });
    const errStatus = (await (
      await fetch(f.origin + ConnectivityRoutes.remoteAccess, { headers: f.operator })
    ).json()) as RemoteAccessStatus;
    expect(errStatus.relay).toMatchObject({
      state: "error",
      connected: false,
      error: "Relay authentication failed — verify Host ID and registration token",
      hostPublicKey: "pub_test_1",
    });
  });

  it("prefers ordinary interfaces over container bridges and VPNs without losing virtual-only networks", () => {
    const nic = (address: string) => [
      { address, netmask: "255.255.255.0", family: "IPv4" as const, mac: "", internal: false, cidr: null },
    ];
    const virtual = {
      vmnet1: nic("192.168.2.1"),
      docker0: nic("172.17.0.1"),
      utun3: nic("192.168.1.1"),
      veth123: nic("192.168.2.1"),
    };
    const fallback = listLanIps(virtual);
    expect(fallback).toHaveLength(3);
    expect(listLanIps({ ...virtual, en0: nic("10.1.1.1"), wlan0: nic("192.168.2.1") })).toEqual([
      "192.168.2.1",
      "10.1.1.1",
      "192.168.1.1",
      "172.17.0.1",
    ]);
  });

  it("publishes only listening addresses and refreshes invites when the active interface set changes", async () => {
    const ips = ["192.168.1.22", "10.0.0.8", "100.102.128.85"];
    const { host, origin } = await startFixture({ routes: [], listLanIps: () => ips });
    const access = host.remoteAccess;
    const port = new URL(origin).port;
    const invite = () => host.devices.issue({ scope: "full", workspaceIds: [], capabilities: ["read"] })?.routes;
    await access.update({ lanEnabled: true });
    access.setLanActive(true, ["10.0.0.8"]);
    const wired = [{ kind: "lan", origin: `http://10.0.0.8:${port}` }];
    expect(invite()).toEqual(wired);
    expect((await access.getStatus()).lan.suggestedHttpUrls).toEqual([wired[0]!.origin]);
    access.setLanActive(true, ["192.168.1.22", "100.102.128.85"]);
    expect(invite()).toEqual([
      { kind: "lan", origin: `http://192.168.1.22:${port}` },
      { kind: "tailscale", origin: `http://100.102.128.85:${port}` },
    ]);
    access.setLanActive(false, []);
    expect(invite()).toBeUndefined();
    expect((await access.getStatus()).lan.suggestedHttpUrls).toEqual([]);
  });

  it("bundles multiple LAN IPs, Tailscale HTTPS + CGNAT IPv4, custom extraOrigins, and Relay into adaptive invitations with deduplicated paths", async () => {
    const cfg = makeConfig();
    const f = await startFixture({
      config: cfg,
      routes: [],
      listLanIps: () => ["192.168.1.22", "10.0.0.8", "100.102.128.85"],
    });
    f.host.remoteAccess.setRuntimeHooks({
      onLanEnabledChanged: (enabled) => {
        f.host.remoteAccess.setLanActive(enabled);
      },
    });
    const updateRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({
        lanEnabled: true,
        tailscaleOrigin: "https://mac.tail123.ts.net",
      }),
    });
    expect(updateRes.status).toBe(200);
    f.host.setRelayRoute({
      kind: "relay",
      origin: "wss://relay.example.test",
      hostPublicKey: "K".repeat(43),
      accessToken: "A".repeat(43),
    });

    const inviteRes = await fetch(f.origin + HostAccessRoutes.invitations, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({
        scope: "full",
        capabilities: ["read", "admin"],
        relay: true,
        extraOrigins: ["https://studio.example.com:4317"],
      }),
    });
    expect(inviteRes.status).toBe(200);
    const invite = (await inviteRes.json()) as HostInvitation;
    const port = new URL(f.origin).port;
    expect(invite.routes).toEqual([
      { kind: "lan", origin: `http://192.168.1.22:${port}` },
      { kind: "lan", origin: `http://10.0.0.8:${port}` },
      { kind: "lan", origin: "https://studio.example.com:4317" },
      { kind: "tailscale", origin: "https://mac.tail123.ts.net" },
      { kind: "tailscale", origin: `http://100.102.128.85:${port}` },
      {
        kind: "relay",
        origin: "wss://relay.example.test",
        hostPublicKey: "K".repeat(43),
        accessToken: "A".repeat(43),
      },
    ]);

    const previewRes = await fetch(f.origin + HostAccessRoutes.preview, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: invite.id, code: invite.code }),
    });
    expect(previewRes.status).toBe(200);
    const preview = (await previewRes.json()) as { scope: string; paths: string[] };
    expect(preview.scope).toBe("full");
    expect(preview.paths).toEqual(["lan", "tailscale", "relay"]);
  });

  it("dispatches strictly redacted pushes, suppresses active SSE streams, honors mutes/scope, and triggers on turn events", async () => {
    const sentRequests: Array<{
      url: string;
      body: { platform: string; token: string; payload: Record<string, unknown> };
    }> = [];
    const mockPushFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      sentRequests.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? "{}")) as {
          platform: string;
          token: string;
          payload: Record<string, unknown>;
        },
      });
      return new Response(JSON.stringify({ delivered: true, mode: "live" }), { status: 200 });
    }) as unknown as typeof fetch;

    const adapter = createControlledAdapter("codex");
    const f = await startFixture({ adapter, pushFetch: mockPushFetch });

    // Enable push with custom gateway URL
    await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ pushEnabled: true, pushGatewayUrl: "https://push.test.invalid" }),
    });

    const visibleWsId = f.host.repo.workspaces()[0]!.id;
    const hiddenDir = join(f.cfg.home, "secret-ws");
    mkdirSync(hiddenDir, { recursive: true });
    const hiddenWsId = (
      await executeCommand(f.host, {
        type: "workspace.add",
        commandId: "cmd-push-hid-ws",
        projectId: null,
        path: hiddenDir,
        name: "Secret WS",
      })
    ).result!.workspaceId!;

    const phoneA = await pairDevice(f.host, {
      name: "Phone A",
      workspaceIds: [visibleWsId],
      capabilities: ["read"],
    });
    const phoneHidden = await pairDevice(f.host, {
      name: "Phone Hidden Only",
      workspaceIds: [hiddenWsId],
      capabilities: ["read"],
    });

    // Register tokens via HTTP API
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.pushToken, {
          method: "POST",
          headers: phoneA.headers,
          body: JSON.stringify({
            platform: "ios",
            token: "apns-device-token-aaaa11112222",
            deviceLabel: "iPhone 16",
            mutedEvents: ["failed"],
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.pushToken, {
          method: "POST",
          headers: phoneHidden.headers,
          body: JSON.stringify({
            platform: "android",
            token: "fcm-device-token-bbbb33334444",
            deviceLabel: "Pixel",
          }),
        })
      ).status,
    ).toBe(200);

    // Create an agent whose title/prompt contains sensitive secrets
    const secretMarker = "sk-top-secret-key-999888777";
    const createAgent = await executeCommand(f.host, {
      type: "agent.create",
      commandId: "cmd-push-agent-1",
      workspaceId: visibleWsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: `Please rotate ${secretMarker} and deploy`,
      mentions: [],
    });
    expect(createAgent.result?.agentId).toBeTruthy();

    // 1. Dispatch while no SSE is open -> Phone A gets strictly redacted push; Phone Hidden is skipped.
    // Use a separate manual probe agent ID so the 3s push debounce does not suppress step 3b's live hook on agentId.
    const manualProbeAgentId = "a_push_manual_probe";
    const res1 = await f.host.push.dispatchAgentEvent("needs_approval", {
      hostId: f.host.hostId,
      agentId: manualProbeAgentId,
      agentTitle: `Rotate ${secretMarker}`,
      workspaceId: visibleWsId,
    });
    expect(res1.delivered).toBe(1);
    expect(res1.skippedUnauthorized).toBe(1);
    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0]!.url).toBe("https://push.test.invalid/push/send");
    const payload = sentRequests[0]!.body.payload;
    expect(payload.deepLink).toBe(
      `ramulus://agent/${encodeURIComponent(f.host.hostId)}/${encodeURIComponent(manualProbeAgentId)}`,
    );
    expect(JSON.stringify(payload)).not.toContain(secretMarker);
    expect(JSON.stringify(payload)).not.toContain("Rotate");
    expect(payload.body).toBe("Approval needed");

    // 2. Muted event ("failed") is skipped for Phone A
    const resMuted = await f.host.push.dispatchAgentEvent("failed", {
      hostId: f.host.hostId,
      agentId: manualProbeAgentId,
      workspaceId: visibleWsId,
    });
    expect(resMuted.skippedMuted).toBe(1);
    expect(resMuted.delivered).toBe(0);

    // 3. Active SSE stream suppresses push until closed!
    const sse = await fetch(`${f.origin}/api/events?since=${f.host.repo.lastSeq()}`, { headers: phoneA.headers });
    const reader = sse.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    expect(f.host.push.hasActiveStream(phoneA.grant.id)).toBe(true);

    const resSuppressed = await f.host.push.dispatchAgentEvent("completed", {
      hostId: f.host.hostId,
      agentId: manualProbeAgentId,
      workspaceId: visibleWsId,
    });
    expect(resSuppressed.skippedActive).toBe(1);
    expect(resSuppressed.delivered).toBe(0);

    await reader.cancel();
    // Wait briefly for server-side SSE cleanup
    for (let i = 0; i < 40 && f.host.push.hasActiveStream(phoneA.grant.id); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(f.host.push.hasActiveStream(phoneA.grant.id)).toBe(false);

    // 3b. Live runtime hooks automatically trigger redacted pushes on approval & turn completion
    const session = await adapter.waitForSend(1);
    const countBeforeRuntime = sentRequests.length;
    session.emit({
      type: "permission.requested",
      requestId: "req-push-1",
      toolCallId: null,
      title: `Run secret command ${secretMarker}`,
      detail: `echo ${secretMarker}`,
      options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
    });
    for (let i = 0; i < 40 && sentRequests.length <= countBeforeRuntime; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sentRequests.length).toBe(countBeforeRuntime + 1);
    expect(sentRequests.at(-1)?.body.payload.event).toBe("needs_approval");
    expect(JSON.stringify(sentRequests.at(-1)?.body.payload)).not.toContain(secretMarker);

    session.emit({ type: "turn.done", status: "completed", message: null });
    for (let i = 0; i < 40 && sentRequests.length <= countBeforeRuntime + 1; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sentRequests.length).toBe(countBeforeRuntime + 2);
    expect(sentRequests.at(-1)?.body.payload.event).toBe("completed");
    expect(sentRequests.at(-1)?.body.payload.body).toBe("Task finished");

    // 4. Unregister token removes it cleanly
    const delRes = await fetch(f.origin + ConnectivityRoutes.pushToken, {
      method: "DELETE",
      headers: phoneA.headers,
      body: JSON.stringify({ token: "apns-device-token-aaaa11112222" }),
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, removed: true });
    expect(f.host.push.listTokens(phoneA.grant.id)).toHaveLength(0);
  });

  it("auto-elevates paired loopback browsers (with strict CSRF) and enforces 12-hour Step-Up for remote browsers", async () => {
    const f = await startFixture();
    const { cookie, sessionId } = await pairBrowser(f.origin, f.operator, f.host);
    const remoteHeaders = { cookie, "x-forwarded-for": "100.64.0.12" };

    // 0. Non-proxied loopback browser is automatically elevated (no 6-digit prompt needed on own machine),
    //    while cross-site CSRF is still strictly blocked (403).
    const loopbackStatus = (await (
      await fetch(f.origin + ConnectivityRoutes.stepUpStatus, { headers: { cookie } })
    ).json()) as StepUpStatus;
    expect(loopbackStatus).toEqual({ elevated: true, expiresAt: null, loopback: true });
    expect(
      (await fetch(f.origin + HostAccessRoutes.devices, { headers: { cookie, "sec-fetch-site": "same-origin" } }))
        .status,
    ).toBe(200);
    expect(
      (
        await fetch(f.origin + HostAccessRoutes.devices, {
          headers: { cookie, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
        })
      ).status,
    ).toBe(403);

    // 1. Un-elevated remote browser session gets 403 on Vault, Agent Software, Invitations, Pair Codes, and PUT Remote Access
    expect((await fetch(f.origin + AccountVaultRoutes.vaultCredentials, { headers: remoteHeaders })).status).toBe(403);
    expect((await fetch(f.origin + AgentSoftwareRoutes.list, { headers: remoteHeaders })).status).toBe(403);
    expect((await fetch(f.origin + HostAccessRoutes.devices, { headers: remoteHeaders })).status).toBe(403);
    expect(
      (
        await fetch(f.origin + Routes.pairCodes, {
          method: "POST",
          headers: { ...remoteHeaders, origin: f.origin, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
          method: "PUT",
          headers: { ...remoteHeaders, origin: f.origin, "content-type": "application/json" },
          body: JSON.stringify({ lanEnabled: true }),
        })
      ).status,
    ).toBe(403);

    // 2. Step-up status for remote browser is initially false
    const status0 = (await (
      await fetch(f.origin + ConnectivityRoutes.stepUpStatus, { headers: remoteHeaders })
    ).json()) as StepUpStatus;
    expect(status0).toEqual({ elevated: false, expiresAt: null, loopback: false });

    // 3. Cross-site CSRF attempt on step-up start is rejected with 403
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.stepUpStart, {
          method: "POST",
          headers: {
            cookie,
            origin: "https://evil.example",
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.stepUpStart, {
          method: "POST",
          headers: {
            cookie,
            origin: f.origin,
            "sec-fetch-site": "cross-site",
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(403);

    // 4. Non-loopback start omits code inline; operator fetches 6-digit code via /step-up/pending
    const remoteStartRes = await f.app.request(`http://remote.example${ConnectivityRoutes.stepUpStart}`, {
      method: "POST",
      headers: {
        cookie,
        origin: "http://remote.example",
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(remoteStartRes.status).toBe(200);
    const remoteStarted = (await remoteStartRes.json()) as StepUpStartResult;
    expect(remoteStarted.code).toBeUndefined();

    // Start a fresh remote challenge and retrieve code via local operator
    const freshStartRes = await fetch(f.origin + ConnectivityRoutes.stepUpStart, {
      method: "POST",
      headers: { ...remoteHeaders, origin: f.origin, "content-type": "application/json" },
      body: "{}",
    });
    expect(freshStartRes.status).toBe(200);
    expect(((await freshStartRes.json()) as StepUpStartResult).code).toBeUndefined();
    const pendingCodes = (await (
      await fetch(f.origin + ConnectivityRoutes.stepUpPending, { headers: f.operator })
    ).json()) as Array<{ code: string }>;
    const freshCode = pendingCodes[0]!.code;
    expect(freshCode).toMatch(/^\d{6}$/);

    // Wrong code fails with 401
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.stepUpVerify, {
          method: "POST",
          headers: { ...remoteHeaders, origin: f.origin, "content-type": "application/json" },
          body: JSON.stringify({ code: "000000" === freshCode ? "111111" : "000000" }),
        })
      ).status,
    ).toBe(401);

    // Correct code succeeds & elevates session for 12 hours
    const verifyRes = await fetch(f.origin + ConnectivityRoutes.stepUpVerify, {
      method: "POST",
      headers: {
        ...remoteHeaders,
        origin: f.origin,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      body: JSON.stringify({ code: freshCode }),
    });
    expect(verifyRes.status).toBe(200);
    const verified = (await verifyRes.json()) as StepUpStatus;
    expect(verified.elevated).toBe(true);
    expect(verified.expiresAt).toBeGreaterThan(Date.now() + 11 * 60 * 60_000);

    // Single-use: reusing the same code fails with 401
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.stepUpVerify, {
          method: "POST",
          headers: { ...remoteHeaders, origin: f.origin, "content-type": "application/json" },
          body: JSON.stringify({ code: freshCode }),
        })
      ).status,
    ).toBe(401);

    // 5. Same-origin elevated remote browser CAN now access Vault, Agent Software, Devices, Pair Codes, and Remote Access PUT
    expect(
      (
        await fetch(f.origin + AccountVaultRoutes.vaultCredentials, {
          headers: { ...remoteHeaders, "sec-fetch-site": "same-origin" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(f.origin + AgentSoftwareRoutes.list, {
          headers: { ...remoteHeaders, "sec-fetch-site": "same-origin" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(f.origin + HostAccessRoutes.devices, {
          headers: { ...remoteHeaders, "sec-fetch-site": "same-origin" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(f.origin + Routes.pairCodes, {
          method: "POST",
          headers: {
            ...remoteHeaders,
            origin: f.origin,
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: "{}",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
          method: "PUT",
          headers: {
            ...remoteHeaders,
            origin: f.origin,
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          body: JSON.stringify({ lanEnabled: true }),
        })
      ).status,
    ).toBe(200);

    // 6. Cross-site CSRF attempt even while elevated is strictly blocked (403)!
    expect(
      (
        await fetch(f.origin + AccountVaultRoutes.vaultCredentials, {
          headers: { ...remoteHeaders, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(f.origin + Routes.pairCodes, {
          method: "POST",
          headers: { ...remoteHeaders, origin: "https://evil.example", "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(403);

    // 7. Step-up elevation expires after 12 hours
    const afterExpiry = f.host.auth.isStepUpElevated(sessionId, Date.now() + STEP_UP_ELEVATION_TTL_MS + 1000);
    expect(afterExpiry).toEqual({ elevated: false, expiresAt: null });

    // 8. Rate-limiting on startStepUp
    const pair2 = await pairBrowser(f.origin, f.operator, f.host);
    const t = Date.now();
    for (let i = 0; i < 5; i++) {
      expect(f.host.auth.startStepUp(pair2.sessionId, { now: t + i }).ok).toBe(true);
    }
    expect(f.host.auth.startStepUp(pair2.sessionId, { now: t + 10 })).toEqual({ ok: false, reason: "rate_limited" });
  });

  it("retires draft routes while preserving scoped read anchors and recent tabs", async () => {
    const cfg = makeConfig();
    const f1 = await startFixture({ config: cfg });
    const visWsId = f1.host.repo.workspaces()[0]!.id;
    const hidDir = join(cfg.home, "hidden-cont");
    mkdirSync(hidDir, { recursive: true });
    const hidWsId = (
      await executeCommand(f1.host, {
        type: "workspace.add",
        commandId: "cmd-cont-hid-ws",
        projectId: null,
        path: hidDir,
        name: "Hidden Cont",
      })
    ).result!.workspaceId!;

    const visAgentId = (
      await executeCommand(f1.host, {
        type: "agent.create",
        commandId: "cmd-cont-vis-agent",
        workspaceId: visWsId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: "Visible agent",
        mentions: [],
      })
    ).result!.agentId!;
    const hidAgentId = (
      await executeCommand(f1.host, {
        type: "agent.create",
        commandId: "cmd-cont-hid-agent",
        workspaceId: hidWsId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: "Hidden agent",
        mentions: [],
      })
    ).result!.agentId!;

    const device = await pairDevice(f1.host, { workspaceIds: [visWsId], capabilities: ["read"] });
    const retired = "/api/continuity/drafts";
    for (const headers of [device.headers, f1.bearer]) {
      for (const query of ["", "?compact=1&deferHeavy=1"]) {
        const response = await fetch(`${f1.origin}/api/snapshot${query}`, { headers });
        expect(response.status).toBe(200);
        expect(await response.json()).not.toHaveProperty("syncedDrafts");
      }
      expect((await fetch(f1.origin + retired, { headers })).status).toBe(404);
      for (const method of ["GET", "PUT", "DELETE"]) {
        const response = await fetch(`${f1.origin + retired}/agent/${visAgentId}`, { method, headers });
        expect(response.status).toBe(404);
      }
    }

    // Read anchor CRUD & scoping
    const putAnchor = await fetch(f1.origin + ConnectivityRoutes.readAnchor(visAgentId), {
      method: "PUT",
      headers: device.headers,
      body: JSON.stringify({ lastReadTurnId: "turn-42" }),
    });
    expect(putAnchor.status).toBe(200);
    expect(await putAnchor.json()).toMatchObject({ agentId: visAgentId, lastReadTurnId: "turn-42" });
    expect(
      (await fetch(f1.origin + ConnectivityRoutes.readAnchor(hidAgentId), { headers: device.headers })).status,
    ).toBe(404);

    // Recent tabs CRUD & scoping (scoped device cannot see or overwrite hidden workspace tabs)
    const now = Date.now();
    await fetch(f1.origin + ConnectivityRoutes.recentTabs, {
      method: "PUT",
      headers: f1.bearer,
      body: JSON.stringify([
        {
          key: "tab-vis",
          kind: "agent",
          title: "Visible Chat",
          workspaceId: visWsId,
          updatedAt: now,
          deviceName: "Mac",
        },
        {
          key: "tab-hid",
          kind: "agent",
          title: "Hidden Chat",
          workspaceId: hidWsId,
          updatedAt: now - 1,
          deviceName: "Mac",
        },
      ]),
    });

    const devTabs = (await (
      await fetch(f1.origin + ConnectivityRoutes.recentTabs, { headers: device.headers })
    ).json()) as Array<{ key: string }>;
    expect(devTabs.map((t) => t.key)).toEqual(["tab-vis"]);

    // Scoped device writing hidden workspace tab is rejected (403)
    expect(
      (
        await fetch(f1.origin + ConnectivityRoutes.recentTabs, {
          method: "PUT",
          headers: device.headers,
          body: JSON.stringify([
            {
              key: "tab-sneak",
              kind: "agent",
              title: "Sneak",
              workspaceId: hidWsId,
              updatedAt: now,
              deviceName: "Phone",
            },
          ]),
        })
      ).status,
    ).toBe(403);

    // Scoped device updating its visible tab preserves hidden workspace tab for operator
    expect(
      (
        await fetch(f1.origin + ConnectivityRoutes.recentTabs, {
          method: "PUT",
          headers: device.headers,
          body: JSON.stringify([
            {
              key: "tab-vis-2",
              kind: "file",
              title: "README.md",
              workspaceId: visWsId,
              updatedAt: now + 5,
              deviceName: "Phone",
            },
          ]),
        })
      ).status,
    ).toBe(200);

    await f1.stop();
    const f2 = await startFixture({ config: cfg });

    expect(
      await (await fetch(f2.origin + ConnectivityRoutes.readAnchor(visAgentId), { headers: f2.bearer })).json(),
    ).toMatchObject({
      agentId: visAgentId,
      lastReadTurnId: "turn-42",
    });
    const allTabs = (await (
      await fetch(f2.origin + ConnectivityRoutes.recentTabs, { headers: f2.bearer })
    ).json()) as Array<{ key: string }>;
    expect(allTabs.map((t) => t.key).sort()).toEqual(["tab-hid", "tab-vis-2"]);
  }, 20_000);

  it("caches Tailscale detection within TTL, deduplicates concurrent /api/remote-access reads, and refreshes on ?fresh=1 or Tailscale update", async () => {
    let clock = 1_700_000_000_000;
    let probeCount = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const f = await startFixture({
      now: () => clock,
      detectTailscale: async () => {
        const call = ++probeCount;
        if (call === 1) await firstGate;
        return {
          installed: true,
          running: true,
          dnsName: `mac-${call}.tail.ts.net`,
          suggestedOrigin: `https://mac-${call}.tail.ts.net`,
          httpsServeActive: true,
        };
      },
    });

    // Two concurrent requests share one in-flight Tailscale probe.
    const req1 = fetch(f.origin + ConnectivityRoutes.remoteAccess, { headers: f.operator });
    const req2 = fetch(f.origin + ConnectivityRoutes.remoteAccess, { headers: f.operator });
    await vi.waitFor(() => expect(probeCount).toBe(1));
    releaseFirst();
    const [res1, res2] = await Promise.all([req1, req2]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(((await res1.json()) as RemoteAccessStatus).tailscale.dnsName).toBe("mac-1.tail.ts.net");
    expect(((await res2.json()) as RemoteAccessStatus).tailscale.dnsName).toBe("mac-1.tail.ts.net");
    expect(probeCount).toBe(1);

    // Subsequent read within 15s TTL reuses cached Tailscale status without re-probing.
    clock += 5_000;
    const res3 = await fetch(f.origin + ConnectivityRoutes.remoteAccess, { headers: f.operator });
    expect(((await res3.json()) as RemoteAccessStatus).tailscale.dnsName).toBe("mac-1.tail.ts.net");
    expect(probeCount).toBe(1);

    // Explicit ?fresh=1 bypasses the TTL cache.
    const resFresh = await fetch(`${f.origin}${ConnectivityRoutes.remoteAccess}?fresh=1`, { headers: f.operator });
    expect(((await resFresh.json()) as RemoteAccessStatus).tailscale.dnsName).toBe("mac-2.tail.ts.net");
    expect(probeCount).toBe(2);

    // After TTL expires (>15s), normal read re-probes automatically.
    clock += 16_000;
    const resExpired = await fetch(f.origin + ConnectivityRoutes.remoteAccess, { headers: f.operator });
    expect(((await resExpired.json()) as RemoteAccessStatus).tailscale.dnsName).toBe("mac-3.tail.ts.net");
    expect(probeCount).toBe(3);

    // Updating tailscaleOrigin invalidates the cached probe immediately.
    const putRes = await fetch(f.origin + ConnectivityRoutes.remoteAccess, {
      method: "PUT",
      headers: f.operator,
      body: JSON.stringify({ tailscaleOrigin: "https://mac-4.tail.ts.net" }),
    });
    expect(putRes.status).toBe(200);
    expect(((await putRes.json()) as RemoteAccessStatus).tailscale.dnsName).toBe("mac-4.tail.ts.net");
    expect(probeCount).toBe(4);
  });

  it("recommends an unused Tailscale HTTPS Serve port & command and enables Serve via operator-only POST /tailscale/serve", async () => {
    const tsNoServe = await detectTailscaleStatus({
      hostPort: 4317,
      exec: async (_file, args) => {
        if (args[0] === "status") {
          return {
            stdout: JSON.stringify({
              BackendState: "Running",
              Self: { DNSName: "macbook.tail99.ts.net.", Online: true },
            }),
            stderr: "",
          };
        }
        return {
          stdout: JSON.stringify({
            TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true }, "8445": { HTTPS: true } },
            Web: {
              "macbook.tail99.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8766" } } },
              "macbook.tail99.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8231" } } },
              "macbook.tail99.ts.net:8445": { Handlers: { "/": { Proxy: "https+insecure://127.0.0.1:47990" } } },
            },
          }),
          stderr: "",
        };
      },
    });
    expect(tsNoServe).toEqual({
      installed: true,
      running: true,
      dnsName: "macbook.tail99.ts.net",
      suggestedOrigin: null,
      httpsServeActive: false,
      recommendedServePort: 8444,
      recommendedServeCommand: "tailscale serve --bg --https=8444 http://127.0.0.1:4317",
    });

    let serveActive = false;
    const serveCalls: string[][] = [];
    const f = await startFixture({
      routes: [],
      detectTailscale: async () => {
        const boundPort = Number(new URL(f.origin).port);
        return serveActive
          ? {
              installed: true,
              running: true,
              dnsName: "macbook.tail99.ts.net",
              suggestedOrigin: "https://macbook.tail99.ts.net:8444",
              httpsServeActive: true,
            }
          : {
              installed: true,
              running: true,
              dnsName: "macbook.tail99.ts.net",
              suggestedOrigin: null,
              httpsServeActive: false,
              recommendedServePort: 8444,
              recommendedServeCommand: `tailscale serve --bg --https=8444 http://127.0.0.1:${boundPort}`,
            };
      },
      execTailscale: async (_file, args) => {
        serveCalls.push([...args]);
        serveActive = true;
        return { stdout: "Serve started", stderr: "" };
      },
    });
    const boundPort = Number(new URL(f.origin).port);
    const wsId = f.host.repo.workspaces()[0]!.id;

    // Non-operator paired device gets 403 operator_required
    const device = await pairDevice(f.host, {
      workspaceIds: [wsId],
      capabilities: ["read", "operate"],
      lanOrigin: f.origin,
    });
    const devRes = await fetch(f.origin + ConnectivityRoutes.tailscaleServe, {
      method: "POST",
      headers: { ...device.headers, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(devRes.status).toBe(403);
    expect(serveCalls).toHaveLength(0);

    // Local operator enables Tailscale HTTPS Serve in 1 click
    const opRes = await fetch(f.origin + ConnectivityRoutes.tailscaleServe, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({}),
    });
    expect(opRes.status).toBe(200);
    const enabled = (await opRes.json()) as RemoteAccessStatus;
    expect(serveCalls).toEqual([["serve", "--bg", "--https=8444", `http://127.0.0.1:${boundPort}`]]);
    expect(enabled.tailscale.httpsServeActive).toBe(true);
    expect(enabled.tailscale.suggestedOrigin).toBe("https://macbook.tail99.ts.net:8444");
    expect(enabled.config.tailscaleOrigin).toBe("https://macbook.tail99.ts.net:8444");

    // Calling again when Serve is already active is idempotent and does not re-run `tailscale serve`
    const repeatRes = await fetch(f.origin + ConnectivityRoutes.tailscaleServe, {
      method: "POST",
      headers: f.operator,
      body: JSON.stringify({}),
    });
    expect(repeatRes.status).toBe(200);
    expect(serveCalls).toHaveLength(1);

    // When Tailscale is not installed, returns 400 tailscale_not_installed
    const fMissing = await startFixture({
      detectTailscale: async () => ({
        installed: false,
        running: false,
        dnsName: null,
        suggestedOrigin: null,
        httpsServeActive: false,
      }),
    });
    const missingRes = await fetch(fMissing.origin + ConnectivityRoutes.tailscaleServe, {
      method: "POST",
      headers: fMissing.operator,
      body: JSON.stringify({}),
    });
    expect(missingRes.status).toBe(400);
    expect(((await missingRes.json()) as { error: { code: string } }).error.code).toBe("tailscale_not_installed");
  });

  it("auto-migrates legacy pre-v22 capabilities in vault host-connections on startup and GET /api/host/connections", async () => {
    const sharedConfig = makeConfig();
    const first = await startFixture({ config: sharedConfig });
    const legacyState = {
      revision: 2,
      hosts: [
        {
          binding: {
            hostId: "remote_host_legacy",
            dataEpoch: "epoch_legacy",
            publicKey: "pubKey_legacy",
            name: "Legacy Peer",
            routes: [{ kind: "lan", origin: "http://192.168.1.50:4317" }],
            grant: {
              id: "grant_legacy",
              name: "This Mac",
              expiresAt: Date.now() + 60_000,
              scope: "all_workspaces",
              workspaceIds: [],
              capabilities: ["read", "run", "answer", "computer.control", "manage_auth"],
              devicePublicKey: "devPub_legacy",
              paths: ["lan"],
              revokedAt: null,
            },
            token: "D".repeat(43),
            mode: "auto",
          },
          enabled: true,
        },
      ],
      reviews: [],
    };
    first.host.vault.setInternalSecret("host-connections", "state", JSON.stringify(legacyState));

    // GET /api/host/connections must normalize legacy capabilities instead of throwing ZodError (500).
    const getRes = await fetch(first.origin + HostAccessRoutes.connections, { headers: first.operator });
    expect(getRes.status).toBe(200);
    const body = (await getRes.json()) as {
      revision: number;
      hosts: Array<{ binding: { grant: { capabilities: string[] } } }>;
    };
    expect(body.revision).toBe(2);
    expect(body.hosts[0]?.binding.grant.capabilities).toEqual(["read", "operate", "computer", "admin"]);

    // Re-seed legacy payload and restart Host on the same dataDir to verify startup auto-migration.
    first.host.vault.setInternalSecret("host-connections", "state", JSON.stringify(legacyState));
    await first.stop();

    const restarted = await startFixture({ config: sharedConfig });
    expect(restarted.host.health.issues().some((issue) => issue.code === "corrupt_host_connections")).toBe(false);
    const afterRestartRes = await fetch(restarted.origin + HostAccessRoutes.connections, {
      headers: restarted.operator,
    });
    expect(afterRestartRes.status).toBe(200);
    const afterRestartBody = (await afterRestartRes.json()) as {
      hosts: Array<{ binding: { grant: { capabilities: string[] } } }>;
    };
    expect(afterRestartBody.hosts[0]?.binding.grant.capabilities).toEqual(["read", "operate", "computer", "admin"]);
  });

  it("gates >5 MiB file-preview auto-loads on Free Relay surface until ?allowLarge=1 is confirmed", async () => {
    const fixture = await startFixture({
      routes: [
        { kind: "lan", origin: "https://initial.lan.invalid" },
        {
          kind: "relay",
          origin: "wss://relay.ramulus.app",
          hostPublicKey: "K".repeat(43),
          accessToken: "A".repeat(43),
        },
      ],
    });
    // Seed a 6 MiB dummy .mp4 file inside a real added workspace (with canonical path).
    const wsDir = join(fixture.cfg.home, "relay-media-ws");
    mkdirSync(wsDir, { recursive: true });
    const added = await executeCommand(fixture.host, {
      type: "workspace.add",
      commandId: "cmd-add-relay-media-ws",
      projectId: null,
      path: wsDir,
      name: "Relay Media WS",
    });
    const mediaWsId = added.result!.workspaceId!;
    const mediaWs = fixture.host.repo.workspace(mediaWsId)!;
    const bigFile = join(mediaWs.path, "demo-relay-large.mp4");
    writeFileSync(bigFile, Buffer.alloc(6 * 1024 * 1024, 0x41));

    // Mark Host's remoteAccess as official free-tier Relay mode so freeRelay guardrails apply,
    // and issue a Relay-authorized device grant to call the Relay surface (createApp(host, { relay: true })).
    await fixture.host.remoteAccess.update({
      relayMode: "official",
      relayUrl: "wss://relay.ramulus.app",
      relayAccessToken: "A".repeat(43),
      relayRegistrationToken: "R".repeat(43),
    });
    const paired = await pairDevice(fixture.host, {
      name: "Relay Test Phone",
      scope: "full",
      capabilities: ["read"],
      relay: true,
    });
    const relayApp = createApp(fixture.host, { relay: true });
    const deviceHeaders = paired.headers;

    const gatedRes = await relayApp.fetch(
      new Request(
        `https://ramulus-host.invalid/api/workspaces/${encodeURIComponent(mediaWsId)}/file-preview?path=demo-relay-large.mp4`,
        { headers: deviceHeaders },
      ),
    );
    expect(gatedRes.status).toBe(413);
    const gatedBody = (await gatedRes.json()) as { error: { code: string; size: number } };
    expect(gatedBody.error.code).toBe("relay_large_media");
    expect(gatedBody.error.size).toBe(6 * 1024 * 1024);

    const playbackUrl = `https://ramulus-host.invalid${Routes.filePlayback(mediaWsId)}?path=demo-relay-large.mp4`;
    for (const suffix of ["&largeOnly=1", "&part=0&etag=stale"]) {
      const response = await relayApp.fetch(new Request(playbackUrl + suffix, { headers: deviceHeaders }));
      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({ error: { code: "relay_large_media" } });
    }
    const stale = await relayApp.fetch(
      new Request(`${playbackUrl}&allowLarge=1&part=1&etag=stale`, { headers: deviceHeaders }),
    );
    expect(stale.status).toBe(409);

    // Explicitly confirming with ?allowLarge=1 streams the file cleanly.
    const confirmedRes = await relayApp.fetch(
      new Request(
        `https://ramulus-host.invalid/api/workspaces/${encodeURIComponent(mediaWsId)}/file-preview?path=demo-relay-large.mp4&allowLarge=1`,
        { headers: deviceHeaders },
      ),
    );
    expect(confirmedRes.status).toBe(200);
    expect(confirmedRes.headers.get("content-length")).toBe(String(6 * 1024 * 1024));
    await confirmedRes.body?.cancel();
  });
});
