import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { createFakeAdapter } from "@ramulus/agents";
import { CustomAcpRoutes, deviceProofPayload, type HostInvitation } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { profileLaunchConfig } from "./agents/profiles.ts";
import { createHost, type HostInstance } from "./host.ts";
import { createApp } from "./server.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = resolve(__dirname, "../../../packages/agents/fixtures/fake-acp.mjs");

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => {});
  }
});

async function startHttpForHost(host: HostInstance): Promise<{ origin: string; closeServer: () => Promise<void> }> {
  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Server address unavailable");
  const closeServer = async () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
  cleanups.push(closeServer);
  return { origin: `http://127.0.0.1:${addr.port}`, closeServer };
}

async function makeTempHost(extra: Partial<Parameters<typeof createHost>[1]> = {}): Promise<{
  dir: string;
  host: HostInstance;
  origin: string;
  closeServer: () => Promise<void>;
  headers: Record<string, string>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "ramulus-custom-agents-host-"));
  const host = createHost(
    {
      home: dir,
      dataDir: join(dir, "data"),
      personalDir: join(dir, "personal"),
      host: "127.0.0.1",
      port: 0,
      hostName: "Test Host",
      webDist: null,
    },
    {
      adapters: [],
      probeOnStart: false,
      routes: [{ kind: "lan", origin: "https://host.invalid" }],
      ...extra,
    },
  );
  const { origin, closeServer } = await startHttpForHost(host);
  cleanups.push(async () => {
    await host.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir,
    host,
    origin,
    closeServer,
    headers: {
      Authorization: `Ramulus-Host ${host.token}`,
      "Content-Type": "application/json",
    },
  };
}

async function redeemDevice(
  devices: HostInstance["devices"],
  invite: HostInvitation | null,
  name: string,
): Promise<string> {
  if (!invite) throw new Error("Missing invite");
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in key)) throw new Error("Expected Ed25519 key pair");
  const input = {
    id: invite.id,
    code: invite.code,
    name,
    deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
    devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
  };
  const proof = Buffer.from(
    await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
  ).toString("base64url");
  const grant = devices.redeem({ ...input, proof }, false);
  if (!grant) throw new Error("Failed to redeem device invite");
  return input.deviceToken;
}

describe("Host Custom ACP Agents & Official ACP Registry", () => {
  it("keeps existing custom commands and IDs when a registry integration becomes built in", async () => {
    const { dir, host, closeServer } = await makeTempHost();
    const ids = ["kilo", "factory-droid", "minimax-code"];
    const definitions = ids.map((id) => ({
      id,
      name: `Existing ${id}`,
      command: process.execPath,
      args: [FAKE_ACP],
      registryId: id,
      env: { OLD_FLAG: "keep" },
      enabled: id !== "minimax-code",
      createdAt: 1,
      updatedAt: 1,
    }));
    host.repo.setKv("custom_acp_agents", JSON.stringify(definitions));
    await closeServer();
    await host.close();
    const restarted = createHost(
      {
        home: dir,
        dataDir: join(dir, "data"),
        personalDir: join(dir, "personal"),
        host: "127.0.0.1",
        port: 0,
        hostName: "Test Host",
        webDist: null,
      },
      {
        adapters: ids.map((id) => createFakeAdapter({ id, name: `Built-in ${id}`, turns: [] })),
        probeOnStart: false,
      },
    );
    cleanups.push(() => restarted.close());
    for (const id of ids) {
      expect(restarted.customAgents.get(id)).toMatchObject({
        id,
        command: process.execPath,
        env: { OLD_FLAG: "keep" },
      });
      if (id === "minimax-code") expect(restarted.executors.info(id)).toBeNull();
      else expect(restarted.executors.info(id)?.manifest?.tier).toBe("custom");
    }
    await restarted.customAgents.update("kilo", { name: "Updated Kilo" }, { probe: false });
    expect(restarted.executors.info("kilo")?.name).toBe("Updated Kilo");
    await restarted.customAgents.remove("kilo");
    expect(restarted.executors.info("kilo")?.name).toBe("Built-in kilo");
    expect(restarted.customAgents.list().length).toBe(2);
    await expect(restarted.customAgents.create({ id: "kilo", name: "New", command: "kilo" })).rejects.toMatchObject({
      code: "builtin_conflict",
    });
  });

  it("creates opt-in HOME/XDG profiles without cloning the native login and preserves isolation across edits", async () => {
    const { host } = await makeTempHost();
    const id = "test-custom-home";
    await host.customAgents.create({ id, name: "Test", command: process.execPath, args: [FAKE_ACP] }, { probe: false });
    const input = { mode: "managed" as const, executor: id, name: "Personal", cloneBaseConfig: true };
    await expect(host.profiles.create(input)).rejects.toMatchObject({ code: "profiles_unsupported" });
    await host.customAgents.update(id, { isolateHome: true }, { probe: false });
    const profile = await host.profiles.create(input);
    expect(profile.clonedFromDefault).toBe(false);
    expect(profileLaunchConfig(profile).env).toMatchObject({
      HOME: profile.directory,
      USERPROFILE: profile.directory,
      XDG_DATA_HOME: join(profile.directory, "data"),
    });
    await host.customAgents.update(id, { isolateHome: false }, { probe: false });
    expect(profileLaunchConfig(host.profiles.get(profile.id)!).env.HOME).toBe(profile.directory);
  });

  it("supports CRUD, live handshake testing, built-in collision rejection, and restart survival", async () => {
    const { dir, host, origin, closeServer, headers } = await makeTempHost();

    // 1. Live handshake test against fake-acp.mjs
    const testRes = await fetch(origin + CustomAcpRoutes.test, {
      method: "POST",
      headers,
      body: JSON.stringify({
        command: process.execPath,
        args: [FAKE_ACP],
        env: { CUSTOM_TEST_ENV: "yes" },
      }),
    });
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as { ok: boolean; protocolVersion: number | null };
    expect(testBody.ok).toBe(true);
    expect(testBody.protocolVersion).toBe(1);

    // 2. Reject built-in ID collision
    const collisionRes = await fetch(origin + CustomAcpRoutes.list, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "kiro",
        name: "Fake Kiro",
        command: process.execPath,
        args: [FAKE_ACP],
      }),
    });
    expect(collisionRes.status).toBe(409);

    // 3. Create Custom ACP Agent
    const createRes = await fetch(origin + CustomAcpRoutes.list, {
      method: "POST",
      headers,
      body: JSON.stringify({
        id: "my-local-acp",
        name: "My Local ACP",
        tagline: "Custom test agent",
        command: process.execPath,
        args: [FAKE_ACP],
        env: { FOO: "bar" },
        icon: "qwen-code",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { agent: { id: string; name: string } };
    expect(created.agent.id).toBe("my-local-acp");

    // Visible in Host snapshot immediately with custom manifest
    const snap = host.snapshot();
    const execInfo = snap.executors.find((e) => e.id === "my-local-acp");
    expect(execInfo).toBeDefined();
    expect(execInfo?.manifest?.category).toBe("custom");
    expect(execInfo?.manifest?.tier).toBe("custom");
    expect(execInfo?.manifest?.icon).toBe("qwen-code");
    expect(execInfo?.protocol).toBe("ACP");

    // 4. Update Custom ACP Agent
    const updateRes = await fetch(origin + CustomAcpRoutes.item("my-local-acp"), {
      method: "PUT",
      headers,
      body: JSON.stringify({ name: "My Updated ACP", tagline: "Updated tagline" }),
    });
    expect(updateRes.status).toBe(200);
    expect(host.executors.info("my-local-acp")?.name).toBe("My Updated ACP");

    // 5. Restart survival: close and reopen Host on same dataDir
    await closeServer();
    await host.close();
    const restarted = createHost(
      {
        home: dir,
        dataDir: join(dir, "data"),
        personalDir: join(dir, "personal"),
        host: "127.0.0.1",
        port: 0,
        hostName: "Test Host",
        webDist: null,
      },
      { adapters: [], probeOnStart: false },
    );
    cleanups.push(() => restarted.close());
    expect(restarted.customAgents.list().map((a) => a.id)).toEqual(["my-local-acp"]);
    expect(restarted.snapshot().executors.some((e) => e.id === "my-local-acp")).toBe(true);

    // 6. Delete Custom ACP Agent
    const { origin: origin2 } = await startHttpForHost(restarted);
    const delRes = await fetch(origin2 + CustomAcpRoutes.item("my-local-acp"), {
      method: "DELETE",
      headers: { Authorization: `Ramulus-Host ${restarted.token}` },
    });
    expect(delRes.status).toBe(200);
    expect(restarted.customAgents.list()).toHaveLength(0);
    expect(restarted.snapshot().executors.some((e) => e.id === "my-local-acp")).toBe(false);
  });

  it("fetches ACP Registry catalog, caches & serves stale offline fallback, and installs binary & npx agents", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "ramulus-reg-bin-"));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));

    // Build a real fake ACP binary archive (.tar.gz) with SHA-256
    const srcDir = join(tmp, "pkg");
    await mkdir(join(srcDir, "bin"), { recursive: true });
    await writeFile(join(srcDir, "bin", "demo-acp"), `#!/usr/bin/env node\nimport ${JSON.stringify(FAKE_ACP)};\n`, {
      mode: 0o755,
    });
    const tgz = join(tmp, "demo-acp.tar.gz");
    execFileSync("tar", ["-czf", tgz, "-C", srcDir, "bin"]);
    const archiveBytes = await readFile(tgz);
    const sha256 = createHash("sha256").update(archiveBytes).digest("hex");

    const platformKey = `${process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux"}-${process.arch === "arm64" ? "aarch64" : "x86_64"}`;
    let offline = false;
    const mockRegistry = {
      version: "1.0.0",
      agents: [
        {
          id: "kiro",
          name: "Kiro CLI",
          version: "3.8.2",
          description: "The Kiro coding agent",
          distribution: { npx: { package: "@aws/kiro@3.8.2", args: ["acp"] } },
        },
        {
          id: "demo-registry-agent",
          name: "Demo Registry Agent",
          version: "1.2.3",
          description: "Verified demo binary agent",
          website: "https://example.com/demo",
          license: "MIT",
          distribution: {
            binary: {
              [platformKey]: {
                archive: "https://example.com/demo-acp.tar.gz",
                cmd: "./bin/demo-acp",
                args: [],
                sha256,
              },
            },
            npx: { package: "@demo/acp@1.2.3", args: ["--acp"] },
          },
        },
      ],
    };

    const fetchMock: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (offline) throw new Error("network offline");
      if (url.endsWith("registry.json")) return new Response(JSON.stringify(mockRegistry), { status: 200 });
      if (url.endsWith("demo-acp.tar.gz")) return new Response(archiveBytes, { status: 200 });
      return new Response("not found", { status: 404 });
    };

    const { host, origin, headers } = await makeTempHost({
      acpRegistryFetch: fetchMock,
    });

    // 1. Live fetch & built-in mapping
    const res1 = await fetch(origin + CustomAcpRoutes.registry, { headers });
    expect(res1.status).toBe(200);
    const cat1 = (await res1.json()) as {
      source: string;
      agents: Array<{ id: string; builtinExecutorId: string | null; preferredChannel: string | null }>;
    };
    expect(cat1.source).toBe("live");
    expect(cat1.agents.find((a) => a.id === "kiro")?.builtinExecutorId).toBe("kiro");
    expect(cat1.agents.find((a) => a.id === "demo-registry-agent")?.preferredChannel).toBe("binary");

    // 2. Offline stale-cache fallback on explicit refresh
    offline = true;
    const resStale = await fetch(`${origin}${CustomAcpRoutes.registry}?refresh=1`, { headers });
    expect(resStale.status).toBe(200);
    const catStale = (await resStale.json()) as { source: string; warning: string | null; agents: unknown[] };
    expect(catStale.source).toBe("stale_cache");
    expect(catStale.warning).toBeTruthy();
    expect(catStale.agents).toHaveLength(2);

    // 3. Install verified binary from ACP Registry
    offline = false;
    const installRes = await fetch(origin + CustomAcpRoutes.registryInstall, {
      method: "POST",
      headers,
      body: JSON.stringify({ registryId: "demo-registry-agent", channel: "binary" }),
    });
    expect(installRes.status).toBe(201);
    const installed = (await installRes.json()) as {
      agent: { id: string; registryId: string; distribution: { kind: string } };
    };
    expect(installed.agent.id).toBe("demo-registry-agent");
    expect(installed.agent.registryId).toBe("demo-registry-agent");
    expect(installed.agent.distribution.kind).toBe("binary");
    expect(host.executors.info("demo-registry-agent")?.manifest?.registryId).toBe("demo-registry-agent");
  });

  it("enforces authorization boundaries (blocks unauthenticated and read-only devices on mutations)", async () => {
    const { host, origin } = await makeTempHost();

    // Unauthenticated rejected
    const unauth = await fetch(origin + CustomAcpRoutes.list);
    expect(unauth.status).toBe(403);

    // Read-only paired device: blocked on /api/custom-agents & mutations
    const wsId = host.repo.workspaces()[0]!.id;
    const roToken = await redeemDevice(
      host.devices,
      host.devices.issue({
        scope: "selected_workspaces",
        capabilities: ["read"],
        workspaceIds: [wsId],
        relay: false,
      }),
      "ReadOnly Phone",
    );
    const roHeaders = {
      Authorization: `Ramulus-Device ${roToken}`,
      "x-ramulus-host": host.hostId,
      "x-ramulus-epoch": host.identity.identity.dataEpoch,
      "Content-Type": "application/json",
    };

    const listDenied = await fetch(origin + CustomAcpRoutes.list, { headers: roHeaders });
    expect(listDenied.status).toBe(403);

    const createDenied = await fetch(origin + CustomAcpRoutes.list, {
      method: "POST",
      headers: roHeaders,
      body: JSON.stringify({ id: "nope", name: "Nope", command: "echo" }),
    });
    expect(createDenied.status).toBe(403);

    // Paired device WITH admin succeeds
    const swToken = await redeemDevice(
      host.devices,
      host.devices.issue({
        scope: "full",
        capabilities: ["read", "admin"],
        workspaceIds: [],
        relay: false,
      }),
      "Admin Phone",
    );
    const swHeaders = {
      Authorization: `Ramulus-Device ${swToken}`,
      "x-ramulus-host": host.hostId,
      "x-ramulus-epoch": host.identity.identity.dataEpoch,
      "Content-Type": "application/json",
    };
    const listOk = await fetch(origin + CustomAcpRoutes.list, { headers: swHeaders });
    expect(listOk.status).toBe(200);
  });
});
