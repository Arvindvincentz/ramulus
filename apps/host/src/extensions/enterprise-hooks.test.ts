import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import {
  type AgentAdapter,
  BrowserRoutes,
  ComputerRoutes,
  cloudClaimProofPayload,
  HostAccessRoutes,
  type HostAuditRecord,
  type HostPolicyBaseline,
  Routes,
} from "@ramulus/core";
import type { HostAuditSink, HostExternalAuthHook, HostPolicyProvider } from "@ramulus/extensions";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { createStaticPolicyProvider, exportManagedIdentity, loadManagedBootstrapFile } from "./managed-bootstrap.ts";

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
  const kid = "managed-kid-1";
  const signJwt = (payload: Record<string, unknown>): string => {
    const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid })).toString("base64url");
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = sign(null, Buffer.from(`${header}.${body}`, "utf8"), privateKey).toString("base64url");
    return `${header}.${body}.${sig}`;
  };
  return {
    jwksJson: JSON.stringify({
      keys: [{ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig", kid, x: pubJwk.x }],
    }),
    signJwt,
  };
}

describe("Host enterprise SPI hooks, extended idle observation, and managed bootstrap", () => {
  it("enforces policyProvider baselines (maxPermissionMode, disallowedExecutors, disableComputer/Browser/PublicHooks, readOnlyEnforced) and records non-blocking auditSink events", async () => {
    const dataDir = makeTempDir("ramulus-policy-host-");
    let baseline: HostPolicyBaseline = {
      orgId: "org_acme",
      maxPermissionMode: "ask",
      disallowedExecutors: ["codex"],
      disableComputer: true,
      disableBrowser: true,
      disablePublicHooks: true,
      readOnlyEnforced: false,
      revision: "rev-1",
    };

    const auditEvents: HostAuditRecord[] = [];
    let shouldThrowAudit = false;
    const auditSink: HostAuditSink = {
      record(event) {
        if (shouldThrowAudit) {
          throw new Error("audit backend temporarily offline");
        }
        auditEvents.push(event);
      },
    };
    const policyProvider: HostPolicyProvider = {
      getBaseline: () => baseline,
      checkAction(ctx) {
        if (ctx.action === "project.rename") {
          return { allowed: false, code: "policy_custom_block", message: "Renaming blocked by org rule" };
        }
        return { allowed: true };
      },
    };

    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        dataDir,
        home: dataDir,
        personalDir: join(dataDir, "personal"),
        webDist: null,
        hostName: "Enterprise Managed Host",
      },
      {
        adapters: [],
        probeOnStart: false,
        policyProvider,
        auditSink,
      },
    );

    const app = createApp(host);
    const localEnv = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
    const opHeaders = {
      authorization: `Ramulus-Host ${host.token}`,
      "content-type": "application/json",
    };
    const wsId = host.repo.workspaces()[0]!.id;

    try {
      // 1. Computer & Browser HTTP routes blocked when disabled by policy
      const compRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${ComputerRoutes.base}/status`, { headers: opHeaders }),
        localEnv,
      );
      expect(compRes.status).toBe(403);
      expect(((await compRes.json()) as { error: { code: string } }).error.code).toBe("policy_computer_disabled");

      const brRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${BrowserRoutes.base}/status`, { headers: opHeaders }),
        localEnv,
      );
      expect(brRes.status).toBe(403);
      expect(((await brRes.json()) as { error: { code: string } }).error.code).toBe("policy_browser_disabled");

      // 2. Public hook route blocked when disablePublicHooks is true
      const hookRes = await app.fetch(
        new Request("http://127.0.0.1:4317/api/hooks/public/h_demo", { method: "POST" }),
        localEnv,
      );
      expect(hookRes.status).toBe(403);
      expect(((await hookRes.json()) as { error: { code: string } }).error.code).toBe("policy_public_hooks_disabled");

      // 3. Disallowed executor rejected
      const execDeniedRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${Routes.commands}`, {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            type: "agent.create",
            commandId: "cmd-exec-denied-1",
            workspaceId: wsId,
            executor: "codex",
            model: null,
            effort: null,
            permissionMode: "ask",
            parentId: null,
            text: "hello",
            mentions: [],
          }),
        }),
        localEnv,
      );
      expect(execDeniedRes.status).toBe(403);
      expect(((await execDeniedRes.json()) as { error: { code: string } }).error.code).toBe(
        "policy_executor_disallowed",
      );

      // 4. Permission mode exceeding maxPermissionMode ("full" > "ask") rejected
      const permDeniedRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${Routes.commands}`, {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            type: "agent.create",
            commandId: "cmd-perm-denied-1",
            workspaceId: wsId,
            executor: "claude",
            model: null,
            effort: null,
            permissionMode: "full",
            parentId: null,
            text: "hello",
            mentions: [],
          }),
        }),
        localEnv,
      );
      expect(permDeniedRes.status).toBe(403);
      expect(((await permDeniedRes.json()) as { error: { code: string } }).error.code).toBe(
        "policy_permission_exceeded",
      );

      // 5. Accepted command succeeds and is recorded by auditSink
      const createProjRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${Routes.commands}`, {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            type: "project.create",
            commandId: "cmd-proj-create-1",
            name: "Audit Checked Project",
          }),
        }),
        localEnv,
      );
      expect(createProjRes.status).toBe(200);
      const createdReceipt = (await createProjRes.json()) as { status: string; result?: { projectId: string } };
      expect(createdReceipt.status).toBe("accepted");

      // 6. Custom checkAction denial works
      const renameRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${Routes.commands}`, {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            type: "project.rename",
            commandId: "cmd-proj-rename-1",
            projectId: createdReceipt.result!.projectId,
            name: "Renamed",
          }),
        }),
        localEnv,
      );
      expect(renameRes.status).toBe(403);
      expect(((await renameRes.json()) as { error: { code: string } }).error.code).toBe("policy_custom_block");

      // 7. readOnlyEnforced blocks mutating commands
      baseline = { ...baseline, readOnlyEnforced: true };
      const roRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${Routes.commands}`, {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            type: "project.create",
            commandId: "cmd-proj-readonly-1",
            name: "Blocked Project",
          }),
        }),
        localEnv,
      );
      expect(roRes.status).toBe(403);
      expect(((await roRes.json()) as { error: { code: string } }).error.code).toBe("policy_read_only");

      // Verify auditSink recorded both denials and the allowed command
      expect(auditEvents.some((e) => e.action === "project.create" && e.outcome === "allowed")).toBe(true);
      expect(auditEvents.some((e) => e.reason === "policy_permission_exceeded" && e.outcome === "denied")).toBe(true);
      expect(auditEvents.some((e) => e.reason === "policy_executor_disallowed" && e.outcome === "denied")).toBe(true);
      expect(auditEvents.some((e) => e.reason === "policy_read_only" && e.outcome === "denied")).toBe(true);

      // 8. Throwing auditSink never breaks Host availability
      baseline = { ...baseline, readOnlyEnforced: false };
      shouldThrowAudit = true;
      const resilientRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${Routes.commands}`, {
          method: "POST",
          headers: opHeaders,
          body: JSON.stringify({
            type: "project.create",
            commandId: "cmd-proj-resilient-1",
            name: "Still Works",
          }),
        }),
        localEnv,
      );
      expect(resilientRes.status).toBe(200);
    } finally {
      await host.close();
    }
  });

  it("supports fallback externalAuth verification (operator, readOnly scoped_device, and explicit denial)", async () => {
    const dataDir = makeTempDir("ramulus-extauth-host-");
    const auditEvents: HostAuditRecord[] = [];
    const externalAuth: HostExternalAuthHook = {
      async verifyRequest(req) {
        if (req.authorization === "Bearer sso-operator-token") {
          return { ok: true, kind: "operator", authorityId: "sso:alice", orgId: "org_acme" };
        }
        if (req.authorization === "Bearer sso-readonly-token") {
          return { ok: true, kind: "scoped_device", authorityId: "sso:viewer", orgId: "org_acme", readOnly: true };
        }
        if (req.authorization === "Bearer sso-revoked-token") {
          return { ok: false };
        }
        return null;
      },
    };

    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        dataDir,
        home: dataDir,
        personalDir: join(dataDir, "personal"),
        webDist: null,
        hostName: "SSO Host",
      },
      {
        adapters: [],
        probeOnStart: false,
        externalAuth,
        auditSink: { record: (e) => void auditEvents.push(e) },
      },
    );

    const app = createApp(host);
    const localEnv = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

    try {
      // 1. External operator can read snapshot and create projects
      const snapRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${Routes.snapshot}`, {
          headers: { authorization: "Bearer sso-operator-token" },
        }),
        localEnv,
      );
      expect(snapRes.status).toBe(200);

      // 2. External readOnly scoped_device can read snapshot but cannot mutate via commands
      const roSnapRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${Routes.snapshot}`, {
          headers: { authorization: "Bearer sso-readonly-token" },
        }),
        localEnv,
      );
      expect(roSnapRes.status).toBe(200);

      const roCmdRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${Routes.commands}`, {
          method: "POST",
          headers: {
            authorization: "Bearer sso-readonly-token",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            type: "project.create",
            commandId: "cmd-ext-ro-1",
            name: "Blocked",
          }),
        }),
        localEnv,
      );
      expect(roCmdRes.status).toBe(403);
      expect(((await roCmdRes.json()) as { error: { code: string } }).error.code).toBe("read_only_enforced");

      // 3. Explicitly rejected external token returns 401 and emits audit denial
      const badRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${Routes.snapshot}`, {
          headers: { authorization: "Bearer sso-revoked-token" },
        }),
        localEnv,
      );
      expect(badRes.status).toBe(401);
      expect(auditEvents.some((e) => e.outcome === "denied" && e.reason === "unauthorized")).toBe(true);
    } finally {
      await host.close();
    }
  });

  it("reports extended observeLocalActivity fields (activeTerminals, activeBrowsers, activeComputers, nextScheduleAt)", async () => {
    const dataDir = makeTempDir("ramulus-idle-obs-");
    const stubAdapter = {
      id: "claude",
      name: "Claude",
      availability: async () => ({ status: "ready", version: "1.0.0", binary: "/bin/true", models: [] }),
      capabilities: () => ({
        streaming: true,
        approvals: true,
        questions: true,
        goals: false,
        review: false,
        compaction: false,
        steer: false,
        fork: false,
        images: false,
        effort: false,
        fastMode: false,
      }),
      start: async () => {
        throw new Error("not used in unit test");
      },
    } as unknown as AgentAdapter;

    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        dataDir,
        home: dataDir,
        personalDir: join(dataDir, "personal"),
        webDist: null,
        hostName: "Idle Obs Host",
      },
      {
        adapters: [stubAdapter],
        probeOnStart: false,
      },
    );

    try {
      const initial = host.observeLocalActivity();
      expect(initial).toMatchObject({
        activeAgents: 0,
        pendingAgents: 0,
        busyJobs: 0,
        activeTerminals: 0,
        activeBrowsers: 0,
        activeComputers: 0,
        nextScheduleAt: null,
      });

      const app = createApp(host);
      const localEnv = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
      const wsId = host.repo.workspaces()[0]!.id;
      const createSchedRes = await app.fetch(
        new Request(`http://127.0.0.1:4317${Routes.commands}`, {
          method: "POST",
          headers: {
            authorization: `Ramulus-Host ${host.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            type: "schedule.create",
            commandId: "cmd-sched-idle-obs-1",
            workspaceId: wsId,
            enabled: true,
            spec: {
              title: "Hourly check",
              timeZone: "UTC",
              cadence: { kind: "hourly", minute: 15 },
              missedPolicy: "skip",
              target: {
                kind: "new",
                executor: "claude",
                model: null,
                effort: null,
                permissionMode: "read-only",
                text: "Check status",
              },
            },
          }),
        }),
        localEnv,
      );
      expect(createSchedRes.status).toBe(200);
      const createSchedReceipt = (await createSchedRes.json()) as { status: string };
      expect(createSchedReceipt.status).toBe("accepted");
      const sched = host.scheduler.schedules()[0];
      expect(sched?.nextAt).toBeTypeOf("number");

      const afterSchedule = host.observeLocalActivity();
      expect(afterSchedule.nextScheduleAt).toBe(sched?.nextAt);
    } finally {
      await host.close();
    }
  });

  it("bootstraps a managed Host with scoped hostToken only (no refreshToken), passes immediate cloud-claim, and heartbeats with hostToken", async () => {
    const dataDir = makeTempDir("ramulus-managed-bootstrap-");
    const cloudKeys = createCloudKeyPair();
    const now = Date.now();
    const accountId = "u_sandbox_owner";
    const hostToken = "rmh_scoped_single_host_token_1234567890";
    const heartbeatAuthHeaders: string[] = [];

    const ownerAccessJwt = cloudKeys.signJwt({
      iss: "https://api.ramulus.app",
      aud: "ramulus-cloud",
      typ: "access",
      sub: accountId,
      sid: "ses_owner",
      plan: "pro",
      iat: Math.floor(now / 1000),
      exp: Math.floor((now + 15 * 60 * 1000) / 1000),
    });
    const intruderAccessJwt = cloudKeys.signJwt({
      iss: "https://api.ramulus.app",
      aud: "ramulus-cloud",
      typ: "access",
      sub: "u_other_person",
      sid: "ses_other",
      plan: "free",
      iat: Math.floor(now / 1000),
      exp: Math.floor((now + 15 * 60 * 1000) / 1000),
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/v1/hosts/") && url.endsWith("/heartbeat") && init?.method === "POST") {
        const headers = new Headers(init.headers);
        heartbeatAuthHeaders.push(headers.get("authorization") ?? "");
        return new Response(JSON.stringify({ ok: true, lastSeenAt: now }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: { code: "not_found", message: url } }), { status: 404 });
    };

    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        dataDir,
        home: dataDir,
        personalDir: join(dataDir, "personal"),
        webDist: null,
        hostName: "Cloud Sandbox Host",
      },
      {
        adapters: [],
        probeOnStart: false,
        cloudAccountFetch: mockFetch,
      },
    );

    const httpServer = createServer(getRequestListener(createApp(host).fetch, { overrideGlobalObjects: false }));
    httpServer.listen(0, "127.0.0.1");
    await once(httpServer, "listening");
    const baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    try {
      const status = host.cloudAccount.bootstrapManagedHost({
        controlPlaneOrigin: "https://api.ramulus.app",
        accountId,
        hostToken,
        jwksJson: cloudKeys.jwksJson,
        plan: "pro",
        displayName: "Sandbox Owner",
        email: "owner@ramulus.dev",
      });
      expect(status.bound).toBe(true);
      expect(status.user?.id).toBe(accountId);
      expect(status.controlPlaneUrl).toBe("https://api.ramulus.app");

      // Scoped hostToken lives strictly in Vault; NO user refreshToken is stored; SQLite has zero secrets.
      expect(host.vault.readInternalSecret("cloud-account", "hostToken")).toBe(hostToken);
      expect(host.vault.readInternalSecret("cloud-account", "refreshToken")).toBeNull();
      expect(host.vault.readInternalSecret("cloud-account", "accessToken")).toBeNull();

      const roDb = new Database(join(dataDir, "host.db"), { readonly: true });
      try {
        const rawRow = roDb.prepare("SELECT * FROM cloud_binding WHERE slot = 1").get();
        expect(rawRow).toBeTruthy();
        expect(JSON.stringify(rawRow)).not.toContain(hostToken);
      } finally {
        roDb.close();
      }

      // Heartbeat uses the scoped hostToken cleanly without a refresh token
      const hbOk = await host.cloudAccount.sendHeartbeat(true);
      expect(hbOk).toBe(true);
      expect(heartbeatAuthHeaders).toEqual([`Bearer ${hostToken}`]);

      // Zero-QR POST /api/host/cloud-claim works immediately against cached JWKS
      const devicePair = generateKeyPairSync("ed25519");
      const devicePublicKey = devicePair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
      const deviceToken = randomBytes(32).toString("base64url");
      const claimPayload = {
        name: "Owner Browser",
        devicePublicKey,
        deviceToken,
      };
      const proof = sign(null, cloudClaimProofPayload(host.hostId, claimPayload), devicePair.privateKey).toString(
        "base64url",
      );

      const intruderRes = await fetch(`${baseUrl}${HostAccessRoutes.cloudClaim}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...claimPayload, accessToken: intruderAccessJwt, proof }),
      });
      expect(intruderRes.status).toBe(403);

      const ownerRes = await fetch(`${baseUrl}${HostAccessRoutes.cloudClaim}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...claimPayload, accessToken: ownerAccessJwt, proof }),
      });
      expect(ownerRes.status).toBe(200);
      const grant = (await ownerRes.json()) as { scope: string; origin?: string; name: string };
      expect(grant.scope).toBe("full");
      expect(grant.origin).toBe("cloud");
      expect(grant.name).toBe("Owner Browser");
    } finally {
      httpServer.close();
      await host.close();
    }
  });

  it("exports unified Host Ed25519 identity + Relay key and loads managed-bootstrap.json with policy", async () => {
    const dataDir = makeTempDir("ramulus-managed-id-");
    const exported = await exportManagedIdentity(dataDir, "sbx-unified-1");
    expect(exported.hostId).toBeTruthy();
    expect(exported.dataEpoch).toBeTruthy();
    expect(exported.hostPublicKey).toBeTruthy();
    expect(exported.relayPublicKey).toHaveLength(43);
    expect(exported.proof).toBeTruthy();

    const second = await exportManagedIdentity(dataDir, "sbx-unified-1");
    expect(second.hostId).toBe(exported.hostId);
    expect(second.hostPublicKey).toBe(exported.hostPublicKey);
    expect(second.relayPublicKey).toBe(exported.relayPublicKey);

    const pubKey = createPublicKey({
      key: Buffer.from(exported.hostPublicKey, "base64url"),
      format: "der",
      type: "spki",
    });
    const verified = verify(
      null,
      Buffer.from(`ramulus-sandbox-bootstrap-v1:sbx-unified-1:${exported.hostId}:${exported.dataEpoch}`),
      pubKey,
      Buffer.from(exported.proof!, "base64url"),
    );
    expect(verified).toBe(true);

    const bootPath = join(dataDir, "managed-bootstrap.json");
    writeFileSync(
      bootPath,
      JSON.stringify({
        controlPlaneOrigin: "https://api.ramulus.app",
        accountId: "u-1",
        hostToken: "rmh_test_token_1234567890",
        jwks: { keys: [{ kty: "OKP", crv: "Ed25519", x: exported.relayPublicKey }] },
        relayUrl: "wss://relay.ramulus.app",
        relayRegistrationToken: `r1_${exported.relayPublicKey}_${"a".repeat(43)}`,
        relayAccessToken: `a1_${exported.relayPublicKey}_${"b".repeat(43)}`,
        gatewayUrl: "https://ai.ramulus.app",
        gatewayToken: "rm_gw_test_1234",
        policy: { maxPermissionMode: "ask", disableComputer: true },
      }),
    );
    const loaded = loadManagedBootstrapFile(bootPath);
    expect(loaded).not.toBeNull();
    expect(loaded!.binding.hostToken).toBe("rmh_test_token_1234567890");
    expect(loaded!.relayUrl).toBe("wss://relay.ramulus.app");
    expect(loaded!.gatewayToken).toBe("rm_gw_test_1234");
    const provider = createStaticPolicyProvider(loaded!.policy);
    expect(provider?.getBaseline()).toMatchObject({ maxPermissionMode: "ask", disableComputer: true });
  });
});
