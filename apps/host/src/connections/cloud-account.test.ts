import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import {
  CloudAccountRoutes,
  cloudClaimProofPayload,
  cloudHostBindProofPayload,
  HostAccessRoutes,
  Routes,
} from "@ramulus/core";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { openDb } from "../storage/db.ts";
import {
  CloudAccountService,
  computeHeartbeatIntervalMs,
  HEARTBEAT_ACTIVE_INTERVAL_MS,
  HEARTBEAT_IDLE_INTERVAL_MS,
} from "./cloud-account.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createCloudKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubJwk = publicKey.export({ format: "jwk" }) as { kty: "OKP"; crv: "Ed25519"; x: string };
  const kid = "test-kid-1";
  const signJwt = (payload: Record<string, unknown>): string => {
    const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = sign(null, Buffer.from(`${header}.${body}`, "utf8"), privateKey).toString("base64url");
    return `${header}.${body}.${sig}`;
  };
  return {
    kid,
    jwks: { keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid, x: pubJwk.x }] },
    signJwt,
  };
}

describe("CloudAccountService & POST /api/host/cloud-claim", () => {
  it("completes Ed25519 challenge-response bind, stores tokens only in Vault, unlocks Pro Relay, and allows zero-QR owner cloud-claim", async () => {
    const dataDir = makeTempDir("ramulus-cloud-host-");
    const cloudKeys = createCloudKeyPair();
    const now = Date.now();
    const userId = "u_alice_123";
    let issuedNonce = "";
    let verifiedBindProof = false;
    let hostKey = "";
    let badPair = false;
    let deletedRemoteHostId: string | null = null;
    let sawGracefulOfflineHeartbeat = false;

    const proEntitlements = {
      accountId: userId,
      plan: "pro" as const,
      relayTier: "pro" as const,
      relayDailyFrameLimit: 1_000_000,
      maxOnlineHosts: 10,
      computerLiveRelay: true,
      largeMediaRelay: true,
      cloudSync: true,
      issuedAt: now,
      expiresAt: now + 24 * 60 * 60 * 1000,
      offlineGraceMs: 7 * 24 * 60 * 60 * 1000,
    };
    const entitlementsJwt = cloudKeys.signJwt({
      iss: "https://api.ramulus.app",
      aud: "ramulus-entitlements",
      typ: "entitlements",
      sub: userId,
      ...proEntitlements,
      iat: Math.floor(now / 1000),
      exp: Math.floor(proEntitlements.expiresAt / 1000),
    });
    const aliceAccessJwt = cloudKeys.signJwt({
      iss: "https://api.ramulus.app",
      aud: "ramulus-cloud",
      typ: "access",
      sub: userId,
      sid: "ses_1",
      plan: "pro",
      iat: Math.floor(now / 1000),
      exp: Math.floor((now + 15 * 60 * 1000) / 1000),
    });
    const bobAccessJwt = cloudKeys.signJwt({
      iss: "https://api.ramulus.app",
      aud: "ramulus-cloud",
      typ: "access",
      sub: "u_bob_intruder",
      sid: "ses_2",
      plan: "free",
      iat: Math.floor(now / 1000),
      exp: Math.floor((now + 15 * 60 * 1000) / 1000),
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/.well-known/jwks.json")) {
        return new Response(JSON.stringify(cloudKeys.jwks), { status: 200 });
      }
      if (url.endsWith("/turn")) {
        const body = JSON.parse(String(init?.body));
        const id = decodeURIComponent(url.split("/").at(-2) ?? "");
        const bytes = Buffer.from(JSON.stringify(["ramulus-turn-v1", userId, id, body.sessionId, body.issuedAt]));
        const pub = createPublicKey({ key: Buffer.from(hostKey, "base64url"), format: "der", type: "spki" });
        if (!verify(null, bytes, pub, Buffer.from(body.proof, "base64url"))) return new Response(null, { status: 403 });
        const urls = ["turn:turn.cloudflare.com:3478?transport=udp"];
        return Response.json({
          iceTransportPolicy: "relay",
          expiresAt: Date.now() + 300000,
          host: { urls, username: "host", credential: "h" },
          device: { urls, username: "viewer", credential: badPair ? "h" : "v" },
        });
      }
      if (url.endsWith("/v1/hosts/challenge")) {
        issuedNonce = "nonce_test_1234567890";
        return new Response(JSON.stringify({ nonce: issuedNonce, expiresAt: now + 300_000 }), { status: 200 });
      }
      if (url.endsWith("/v1/hosts/bind")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          hostId: string;
          hostPublicKey: string;
          nonce: string;
          proof: string;
        };
        const pub = createPublicKey({
          key: Buffer.from(body.hostPublicKey, "base64url"),
          format: "der",
          type: "spki",
        });
        hostKey = body.hostPublicKey;
        verifiedBindProof =
          body.nonce === issuedNonce &&
          verify(
            null,
            cloudHostBindProofPayload(userId, body.hostId, body.nonce),
            pub,
            Buffer.from(body.proof, "base64url"),
          );
        return new Response(JSON.stringify({ ok: true, entitlements: proEntitlements, entitlementsJwt }), {
          status: 200,
        });
      }
      if (url.includes("/v1/hosts/") && url.endsWith("/heartbeat") && init?.method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { online?: boolean };
        if (body.online === false) sawGracefulOfflineHeartbeat = true;
        return new Response(JSON.stringify({ ok: true, lastSeenAt: now }), { status: 200 });
      }
      if (url.includes("/v1/hosts/") && init?.method === "DELETE") {
        deletedRemoteHostId = decodeURIComponent(url.split("/v1/hosts/")[1] ?? "");
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { code: "not_found", message: url } }), { status: 404 });
    };

    const host = await createHost(
      {
        host: "127.0.0.1",
        port: 0,
        dataDir,
        home: dataDir,
        personalDir: join(dataDir, "personal"),
        webDist: null,
        hostName: "Alice MacBook",
      },
      {
        adapters: [],
        probeOnStart: false,
        routes: [{ kind: "lan", origin: "http://192.168.1.50:4319" }],
        cloudAccountFetch: mockFetch,
      },
    );

    const httpServer = createServer(getRequestListener(createApp(host).fetch, { overrideGlobalObjects: false }));
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
    const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    try {
      const opHeaders = {
        authorization: `Ramulus-Host ${host.token}`,
        "content-type": "application/json",
      };

      // Initially unbound and default official relay tier is free.
      const beforeStatus = host.cloudAccount.getStatus();
      expect(beforeStatus.enabled).toBe(true);
      expect(beforeStatus.bound).toBe(false);
      expect(host.cloudAccount.isProRelayEntitled()).toBe(false);

      // Bind via HTTP endpoint.
      const bindRes = await fetch(`${baseUrl}${CloudAccountRoutes.bind}`, {
        method: "POST",
        headers: opHeaders,
        body: JSON.stringify({
          accessToken: aliceAccessJwt,
          refreshToken: "rmr_secret_refresh_token_never_in_sqlite",
          expiresAt: now + 15 * 60 * 1000,
          user: {
            id: userId,
            email: "alice@ramulus.dev",
            emailVerified: true,
            displayName: "Alice",
            avatarUrl: null,
            plan: "pro",
            createdAt: now,
          },
          entitlements: proEntitlements,
          entitlementsJwt,
        }),
      });
      expect(bindRes.status).toBe(200);
      expect(verifiedBindProof).toBe(true);
      const allocate = () => host.cloudAccount.allocateViewerTurn(new AbortController().signal);
      await expect(allocate()).resolves.toMatchObject({ iceTransportPolicy: "relay", device: { credential: "v" } });
      badPair = true;
      await expect(allocate()).rejects.toMatchObject({ code: "turn_unavailable" });
      const boundStatus = (await bindRes.json()) as {
        bound: boolean;
        entitlementsValid: boolean;
        entitlementsSource: string;
        user: { email: string };
      };
      expect(boundStatus.bound).toBe(true);
      expect(boundStatus.entitlementsValid).toBe(true);
      expect(boundStatus.entitlementsSource).toBe("verified");
      expect(boundStatus.user.email).toBe("alice@ramulus.dev");

      // Pro entitlement lifts Free Relay Lite guardrails and exposes signed JWT for dynamic Relay Pro elevation.
      expect(host.cloudAccount.isProRelayEntitled()).toBe(true);
      expect(host.cloudAccount.getEntitlementsJwt()).toBe(entitlementsJwt);
      expect(host.remoteAccess.isFreeRelayTier()).toBe(false);

      // Graceful offline heartbeat fires cleanly before shutdown.
      await host.cloudAccount.sendGracefulOffline(500);
      expect(sawGracefulOfflineHeartbeat).toBe(true);

      // POST /api/host/power-suspend sends sleep offline reason and deduplicates rapid calls within 5s.
      const suspendRes = await fetch(`${baseUrl}${Routes.powerSuspend}`, {
        method: "POST",
        headers: opHeaders,
        body: "{}",
      });
      expect(suspendRes.status).toBe(200);

      // Refresh token is stored in SecretVault, never in SQLite.
      expect(host.vault.readInternalSecret("cloud-account", "refreshToken")).toBe(
        "rmr_secret_refresh_token_never_in_sqlite",
      );
      const roDb = new Database(join(dataDir, "host.db"), { readonly: true });
      try {
        const rawRow = roDb.prepare("SELECT * FROM cloud_binding WHERE slot = 1").get();
        expect(rawRow).toBeTruthy();
        expect(JSON.stringify(rawRow)).not.toContain("rmr_secret_refresh_token_never_in_sqlite");
      } finally {
        roDb.close();
      }

      // Zero-QR cloud-claim by Alice's phone succeeds with valid Ed25519 device proof!
      const devicePair = generateKeyPairSync("ed25519");
      const devicePublicKey = devicePair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
      const deviceToken = randomBytes(32).toString("base64url");
      const claimPayload = {
        name: "Alice iPhone",
        devicePublicKey,
        deviceToken,
      };
      const proof = sign(null, cloudClaimProofPayload(host.hostId, claimPayload), devicePair.privateKey).toString(
        "base64url",
      );

      // First test intruder Bob's JWT -> strictly rejected with 403 cloud_account_mismatch!
      const bobRes = await fetch(`${baseUrl}${HostAccessRoutes.cloudClaim}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://ramulus.app" },
        body: JSON.stringify({ ...claimPayload, accessToken: bobAccessJwt, proof }),
      });
      expect(bobRes.status).toBe(403);
      expect(bobRes.headers.get("access-control-allow-origin")).toBe("*");

      // Now Alice's own JWT -> 200 DeviceGrant!
      const aliceRes = await fetch(`${baseUrl}${HostAccessRoutes.cloudClaim}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://ramulus.app" },
        body: JSON.stringify({ ...claimPayload, accessToken: aliceAccessJwt, proof }),
      });
      expect(aliceRes.status).toBe(200);
      const grant = (await aliceRes.json()) as {
        scope: string;
        capabilities: string[];
        paths: string[];
        origin?: string;
        name: string;
      };
      expect(grant.scope).toBe("full");
      expect(grant.name).toBe("Alice iPhone");
      expect(grant.capabilities).toContain("admin");
      expect(grant.capabilities).toContain("computer");
      expect(grant.paths).toEqual(expect.arrayContaining(["lan", "tailscale", "relay"]));
      expect(grant.origin).toBe("cloud");

      // Issued DeviceGrant immediately authorizes Host API reads.
      const sessionRes = await fetch(`${baseUrl}${HostAccessRoutes.session}`, {
        method: "GET",
        headers: {
          authorization: `Ramulus-Device ${deviceToken}`,
          "x-ramulus-host": host.hostId,
          "x-ramulus-epoch": host.identity.identity.dataEpoch,
        },
      });
      expect(sessionRes.status).toBe(204);

      // Unbind cleans up remote directory + Vault secrets + SQLite row.
      const unbindRes = await fetch(`${baseUrl}${CloudAccountRoutes.unbind}`, {
        method: "POST",
        headers: opHeaders,
        body: JSON.stringify({ revokeRemote: true }),
      });
      expect(unbindRes.status).toBe(200);
      expect(deletedRemoteHostId).toBe(host.hostId);
      expect(host.cloudAccount.getStatus().bound).toBe(false);
      expect(host.vault.readInternalSecret("cloud-account", "refreshToken")).toBeNull();
    } finally {
      httpServer.close();
      await host.close();
    }
  });

  it("disables Ramulus Cloud cleanly when RAMULUS_CLOUD_URL=off", async () => {
    const dataDir = makeTempDir("ramulus-cloud-off-");
    let fetchCalls = 0;
    const host = await createHost(
      {
        host: "127.0.0.1",
        port: 0,
        dataDir,
        home: dataDir,
        personalDir: join(dataDir, "personal"),
        webDist: null,
        hostName: "Airgapped Host",
      },
      {
        adapters: [],
        probeOnStart: false,
        env: { ...process.env, RAMULUS_CLOUD_URL: "off" },
        cloudAccountFetch: async () => {
          fetchCalls += 1;
          return new Response("{}", { status: 200 });
        },
      },
    );
    try {
      const status = host.cloudAccount.getStatus();
      expect(status.enabled).toBe(false);
      expect(status.controlPlaneUrl).toBeNull();
      await expect(host.cloudAccount.getProviders()).rejects.toThrow(/disabled/i);
      expect(fetchCalls).toBe(0);
    } finally {
      await host.close();
    }
  });

  it("keeps Desktop and Host on one refresh chain across two hourly rotations, retries and rebinds", async () => {
    const dataDir = makeTempDir("ramulus-cloud-renew-");
    const keys = createCloudKeyPair();
    const hour = 3_600_000;
    let clock = Date.now();
    const origin = "https://api.ramulus.app";
    const user = {
      id: "owner",
      displayName: "Owner",
      email: null,
      emailVerified: false,
      avatarUrl: null,
      plan: "free" as const,
      createdAt: clock,
    };
    const entitlements = {
      accountId: user.id,
      plan: user.plan,
      relayTier: "free" as const,
      relayDailyFrameLimit: 20,
      maxOnlineHosts: 2,
      computerLiveRelay: false,
      largeMediaRelay: false,
      cloudSync: false,
      issuedAt: clock,
      expiresAt: clock + 24 * hour,
      offlineGraceMs: hour,
    };
    const session = (serial: number) => ({
      sessionId: "login-1",
      user,
      entitlements,
      entitlementsJwt: keys.signJwt({ ...entitlements, typ: "entitlements", sub: user.id }),
      accessToken: keys.signJwt({
        sub: user.id,
        sid: "login-1",
        typ: "access",
        aud: "ramulus-cloud",
        exp: Math.floor((clock + hour) / 1000),
        serial,
      }),
      refreshToken: `test-refresh-credential-${serial}`,
      expiresAt: clock + hour,
    });
    const first = session(0);
    let current = first;
    let failures = false;
    let conflict = false;
    const rotations: string[] = [];
    let lastAuth: string | null = null;
    const host = await createHost(
      {
        host: "127.0.0.1",
        port: 0,
        dataDir,
        home: dataDir,
        personalDir: join(dataDir, "personal"),
        webDist: null,
        hostName: "Studio",
      },
      {
        adapters: [],
        probeOnStart: false,
        runtime: { now: () => clock },
        cloudAccountFetch: async (input, init) => {
          const url = String(input);
          if (url.endsWith("/jwks.json")) return Response.json(keys.jwks);
          if (url.endsWith("/challenge")) return Response.json({ nonce: "nonce_test_1234567890" });
          if (url.endsWith("/bind")) return Response.json({ ok: true });
          if (url.endsWith("/token")) {
            const used = JSON.parse(String(init?.body)).refresh_token;
            rotations.push(used);
            if (conflict) return Response.json({ error: { code: "refresh_in_progress" } }, { status: 409 });
            if (used !== current.refreshToken)
              return Response.json({ error: { code: "token_reuse_detected" } }, { status: 401 });
            current = session(rotations.length);
            return Response.json(current);
          }
          if (url.endsWith("/heartbeat")) {
            lastAuth = new Headers(init?.headers).get("authorization");
            if (failures) throw new TypeError("offline");
            return Response.json({ ok: lastAuth === `Bearer ${current.accessToken}` });
          }
          return Response.json({ hosts: [] });
        },
      },
    );
    const server = createServer(getRequestListener(createApp(host).fetch, { overrideGlobalObjects: false }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${CloudAccountRoutes.localAccess}`;
    const proof = {
      sessionId: first.sessionId,
      accountId: user.id,
      refreshToken: first.refreshToken,
      controlPlaneUrl: origin,
    };
    const local = (body = proof, auth = `Ramulus-Host ${host.token}`) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: auth },
        body: JSON.stringify(body),
      });
    try {
      await host.cloudAccount.bind({ ...first, controlPlaneUrl: origin });
      expect((await local(proof, "Ramulus-Device invalid")).ok).toBe(false);
      expect((await local({ ...proof, refreshToken: "unrelated-session-token" })).status).toBe(401);
      expect(await (await local({ ...proof, sessionId: "different" })).json()).toBeNull();
      for (let i = 1; i <= 2; i++) {
        const old = current;
        clock += hour;
        const [heartbeat, desktop, background] = await Promise.all([
          host.cloudAccount.sendHeartbeat(),
          host.cloudAccount.localAccess(proof),
          host.cloudAccount.getFreshAccessToken(),
        ]);
        expect(heartbeat).toBe(true);
        expect(rotations).toHaveLength(i);
        expect(rotations.at(-1)).toBe(old.refreshToken);
        expect(desktop?.accessToken).toBe(current.accessToken);
        expect(background).toBe(current.accessToken);
        const response = await local();
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        const access = await response.json();
        expect(access).not.toHaveProperty("refreshToken");
        expect(access).toMatchObject({ sessionId: first.sessionId, accessToken: current.accessToken });
        expect(lastAuth).toBe(`Bearer ${current.accessToken}`);
        expect(host.cloudAccount.getStatus().lastHeartbeatAt).toBe(clock);
      }
      // Simulate a restart with a durable binding and a temporarily unavailable network.
      const db = openDb(join(dataDir, "host.db"));
      const attempts: number[] = [];
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      vi.setSystemTime(clock);
      const restarted = new CloudAccountService({
        db,
        vault: host.vault,
        identity: host.identity,
        hostName: "Studio",
        hostVersion: "1",
        getRoutes: () => [],
        disableTimers: false,
        fetch: async () => {
          attempts.push(Date.now() - clock);
          if (attempts.length < 4) throw new TypeError("unavailable");
          return Response.json({ ok: true });
        },
      });
      try {
        await vi.advanceTimersByTimeAsync(2000);
        expect(restarted.getStatus().heartbeatFailure).toBe("network");
        await vi.advanceTimersByTimeAsync(210000);
        expect(attempts).toEqual([2000, 32000, 92000, 212000]);
        expect(restarted.getStatus().heartbeatFailure).toBeUndefined();
        await vi.advanceTimersByTimeAsync(120000);
        expect(attempts).toHaveLength(4);
      } finally {
        restarted.close();
        vi.useRealTimers();
        db.close();
      }
      const last = clock + 212000;
      clock += 300_000;
      failures = true;
      expect(await host.cloudAccount.sendHeartbeat()).toBe(false);
      expect(host.cloudAccount.getStatus()).toMatchObject({ lastHeartbeatAt: last, heartbeatFailure: "network" });
      failures = false;
      expect(await host.cloudAccount.sendHeartbeat()).toBe(true);
      expect(host.cloudAccount.getStatus().heartbeatFailure).toBeUndefined();
      clock += hour;
      conflict = true;
      const log = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(await host.cloudAccount.sendHeartbeat()).toBe(false);
        expect(log).toHaveBeenCalledWith("[cloud] Session renewal stopped (refresh_in_progress, HTTP 409)");
        expect(JSON.stringify(log.mock.calls)).not.toContain(current.refreshToken);
      } finally {
        log.mockRestore();
      }
      expect(host.cloudAccount.getStatus().heartbeatFailure).toBe("sign_in");
      clock += 300_000;
      expect(await host.cloudAccount.sendHeartbeat()).toBe(false);
      expect(rotations).toHaveLength(3);
      current = session(4);
      await host.cloudAccount.bind({ ...current, controlPlaneUrl: origin });
      expect(await host.cloudAccount.sendHeartbeat()).toBe(true);
      expect((await local()).status).toBe(401);
      await host.cloudAccount.unbind({ revokeRemote: false });
      expect(await host.cloudAccount.localAccess(proof)).toBeNull();
    } finally {
      server.close();
      await host.close();
    }
  });

  it("uses adaptive Host heartbeat intervals (5m active/approval, 15m idle)", () => {
    expect(computeHeartbeatIntervalMs({ activeAgentCount: 0, pendingApprovalCount: 0 })).toBe(
      HEARTBEAT_IDLE_INTERVAL_MS,
    );
    expect(HEARTBEAT_IDLE_INTERVAL_MS).toBe(15 * 60_000);
    expect(computeHeartbeatIntervalMs({ activeAgentCount: 2, pendingApprovalCount: 0 })).toBe(
      HEARTBEAT_ACTIVE_INTERVAL_MS,
    );
    expect(computeHeartbeatIntervalMs({ activeAgentCount: 0, pendingApprovalCount: 1 })).toBe(
      HEARTBEAT_ACTIVE_INTERVAL_MS,
    );
    expect(HEARTBEAT_ACTIVE_INTERVAL_MS).toBe(5 * 60_000);
  });
});
