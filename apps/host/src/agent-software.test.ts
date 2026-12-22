import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { AGENT_MANIFESTS, type AgentRelease, findAgentBinary } from "@ramulus/agents";
import { AgentSoftwareRoutes, AgentSoftwareStatus, deviceProofPayload, type HostInvitation } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { AgentSoftware, type AgentSoftwareTools, agentSoftwareRoot } from "./agents/software.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";

const disposers: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

async function setup(tools: Partial<AgentSoftwareTools> = {}, path = "") {
  const home = await mkdtemp(join(tmpdir(), "ramulus-software-"));
  disposers.push(() => rm(home, { force: true, recursive: true }));
  const config = {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Software fixture",
  };
  const env = { PATH: path, HOME: home };
  const host = createHost(config, {
    adapters: [],
    probeOnStart: false,
    routes: [{ kind: "lan", origin: "https://host.invalid" }],
    agentSoftware: { env, tools: { supported: () => true, ...tools } },
  });
  disposers.push(() => host.close());
  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  disposers.push(() => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    return closed;
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("HTTP server address unavailable");
  const origin = `http://127.0.0.1:${address.port}`;
  const operator = { authorization: `Ramulus-Host ${host.token}` };
  const post = (op: Record<string, unknown>, headers = operator) =>
    fetch(origin + AgentSoftwareRoutes.request("codex"), {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(op),
    });
  async function status() {
    const response = await fetch(origin + AgentSoftwareRoutes.list, { headers: operator });
    expect(response.status).toBe(200);
    const codex = AgentSoftwareStatus.array()
      .parse(await response.json())
      .find((row) => row.executor === "codex");
    if (!codex) throw new Error("No Codex status");
    return codex;
  }
  async function wait(phase: AgentSoftwareStatus["phase"]) {
    return vi.waitFor(async () => {
      const row = await status();
      expect(row.phase).toBe(phase);
      return row;
    });
  }
  return { host, origin, post, status, wait, app, env, operator, root: agentSoftwareRoot(config.dataDir) };
}

function release(version: string): AgentRelease {
  // Only the version is public. The fixture stage checks the original opaque release handle.
  return { version } as AgentRelease;
}

async function stageExecutable(stage: string): Promise<string> {
  const binary = join(stage, "codex");
  await writeFile(binary, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  return binary;
}

it("requires the loopback operator, with a separate scheme from the pairing and dev bearer paths", async () => {
  const resolve = vi.fn(async () => release("1.0.0"));
  const h = await setup({ resolve });
  const bearer = { authorization: `Bearer ${h.host.token}` };
  expect((await h.post({ action: "check" }, bearer)).status).toBe(403);
  const code = h.host.auth.createPairCode();
  if (!code) throw new Error("Missing pairing code");
  const session = h.host.auth.redeem(code.code);
  expect(session).toBeTruthy();
  const cookie = { cookie: `${h.host.auth.sessionCookieName}=${session}` };
  // Un-elevated remote browser sessions and cross-site loopback requests must be rejected (403);
  // non-proxied same-origin loopback browser sessions are auto-elevated (200).
  expect(
    (await fetch(h.origin + AgentSoftwareRoutes.list, { headers: { ...cookie, "x-forwarded-for": "100.64.0.12" } }))
      .status,
  ).toBe(403);
  expect(
    (
      await fetch(h.origin + AgentSoftwareRoutes.list, {
        headers: { ...cookie, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      })
    ).status,
  ).toBe(403);
  expect((await fetch(h.origin + AgentSoftwareRoutes.list, { headers: cookie })).status).toBe(200);
  expect((await h.app.request(AgentSoftwareRoutes.list, { headers: h.operator })).status).toBe(403);
  expect(resolve).not.toHaveBeenCalled();
  expect((await h.post({ action: "check", package: "unregistered" })).status).toBe(400);
  expect((await h.post({ action: "check" })).status).toBe(202);
  expect((await h.wait("complete")).latestVersion).toBe("1.0.0");
  expect(resolve).toHaveBeenCalledTimes(1);
});

it("installs the checked release and only activates a verified upgrade", async () => {
  let next = release("1.0.0");
  let fail = false;
  const stage = vi.fn<AgentSoftwareTools["stage"]>(async (_id, checked, path, _signal, onVerify) => {
    expect(checked).toBe(next);
    const binary = await stageExecutable(path);
    onVerify();
    if (fail) throw new Error("Incorrect executable version");
    return binary;
  });
  const h = await setup({ resolve: async () => next, stage });
  expect((await h.post({ action: "install", version: "1.0.0" })).status).toBe(409);
  await h.post({ action: "check" });
  await h.wait("complete");
  expect((await h.post({ action: "install", version: "2.0.0" })).status).toBe(409);
  await h.post({ action: "install", version: "1.0.0" });
  expect(await h.wait("complete")).toMatchObject({ installedVersion: "1.0.0", source: "managed" });
  const installed = await findAgentBinary("codex", "codex", h.env, h.root);
  expect(installed?.path).toBeTruthy();
  next = release("2.0.0");
  await h.post({ action: "check" });
  expect(await h.wait("complete")).toMatchObject({ installedVersion: "1.0.0", comparison: "behind" });
  fail = true;
  expect((await h.post({ action: "update", version: "2.0.0" })).status).toBe(202);
  expect(await h.wait("failed")).toMatchObject({ installedVersion: "1.0.0", source: "managed" });
  expect(await findAgentBinary("codex", "codex", h.env, h.root)).toEqual(installed);
  fail = false;
  expect((await h.post({ action: "update", version: "2.0.0" })).status).toBe(202);
  expect(await h.wait("complete")).toMatchObject({
    installedVersion: "2.0.0",
    comparison: "current",
    canRollback: true,
  });
  expect((await findAgentBinary("codex", "codex", h.env, h.root))?.path).not.toBe(installed?.path);
  const cliLink = join(h.env.HOME, ".local", "bin", "codex");
  expect(await realpath(cliLink)).toBe((await findAgentBinary("codex", "codex", h.env, h.root))?.path);
  expect((await readdir(join(h.root, "codex"))).filter((entry) => entry.startsWith("version-"))).toHaveLength(2);

  // Rollback restores previous managed version 1.0.0
  const rb = await h.post({ action: "rollback" });
  expect(rb.status).toBe(202);
  expect(await h.wait("complete")).toMatchObject({
    operation: "rollback",
    installedVersion: "1.0.0",
    source: "managed",
  });
  expect(await realpath(cliLink)).toBe(installed?.path);

  // After rolling back a bad release, retain the working version even
  // though the bad one has a newer directory timestamp.
  next = release("3.0.0");
  await h.post({ action: "check" });
  await h.wait("complete");
  await h.post({ action: "update", version: "3.0.0" });
  expect(await h.wait("complete")).toMatchObject({ installedVersion: "3.0.0" });
  await h.post({ action: "rollback" });
  expect(await h.wait("complete")).toMatchObject({ installedVersion: "1.0.0" });
  expect(await realpath(cliLink)).toBe(installed?.path);

  // Uninstall removes managed binary
  expect((await h.post({ action: "uninstall" })).status).toBe(202);
  expect(await h.wait("complete")).toMatchObject({ operation: "uninstall", source: "missing", installedVersion: null });
  expect(await findAgentBinary("codex", "codex", h.env, h.root)).toBeNull();
});

it("cancels staging without replacing the selected binary or leaving the stage directory", async () => {
  const stage = vi.fn<AgentSoftwareTools["stage"]>(async (_id, _release, path, signal, onVerify) => {
    await stageExecutable(path);
    onVerify();
    return new Promise<string>((_, reject) => {
      signal.throwIfAborted();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const h = await setup({ resolve: async () => release("1.0.0"), stage });
  await h.post({ action: "check" });
  await h.wait("complete");
  await h.post({ action: "install", version: "1.0.0" });
  const verifying = await h.wait("verifying");
  expect((await h.post({ action: "install", version: "1.0.0" })).status).toBe(409);
  expect((await h.post({ action: "cancel", operationId: "07704211-1c75-4681-8191-ad65a17d446b" })).status).toBe(409);
  expect((await h.post({ action: "cancel", operationId: verifying.operationId })).status).toBe(202);
  expect(await h.wait("cancelled")).toMatchObject({ source: "missing", operationId: verifying.operationId });
  expect(await readdir(join(h.root, "codex"))).toEqual([]);
});

it("reports an unreadable managed selection without hiding other executors", async () => {
  const h = await setup();
  const directory = join(h.root, "codex");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "current.json"), "invalid selection");
  expect(await h.status()).toMatchObject({ source: "managed", available: false, error: expect.any(String) });
  const response = await fetch(h.origin + AgentSoftwareRoutes.list, { headers: h.operator });
  const expectedExternalCount = AGENT_MANIFESTS.filter((m) => m.tier !== "builtin").length;
  expect(AgentSoftwareStatus.array().parse(await response.json())).toHaveLength(expectedExternalCount);
});

it("allows recovery from a missing managed executable using a retained release", async () => {
  let version = "1.0.0";
  const h = await setup({
    resolve: async () => release(version),
    stage: async (_id, _release, dir) => stageExecutable(dir),
  });
  await h.post({ action: "install", strategy: "ramulus_managed" });
  await h.wait("complete");
  const first = await findAgentBinary("codex", "codex", h.env, h.root);
  version = "2.0.0";
  await h.post({ action: "update" });
  await h.wait("complete");
  const second = await findAgentBinary("codex", "codex", h.env, h.root);
  await rm(second!.path);
  findAgentBinary.invalidateCache();
  expect(await h.status()).toMatchObject({ canRollback: true, canUpdate: false, error: expect.any(String) });
  await h.post({ action: "rollback" });
  expect(await h.wait("complete")).toMatchObject({ installedVersion: "1.0.0", error: null });
  expect(await realpath(join(h.env.HOME, ".local", "bin", "codex"))).toBe(first?.path);
});

it("preserves a CLI installed outside Ramulus", async () => {
  const binRoot = await mkdtemp(join(tmpdir(), "ramulus-external-"));
  disposers.push(() => rm(binRoot, { force: true, recursive: true }));
  const path = join(binRoot, "bin");
  await mkdir(path);
  const binary = await stageExecutable(path);
  const stage = vi.fn();
  const h = await setup({ resolve: async () => release("1.0.0"), stage }, path);
  await h.post({ action: "check" });
  expect(await h.wait("complete")).toMatchObject({ source: "external", canInstall: false });
  await h.post({ action: "install", version: "1.0.0" });
  expect(await h.wait("failed")).toMatchObject({ source: "external" });
  expect(stage).not.toHaveBeenCalled();
  expect(await findAgentBinary("codex", "codex", h.env, h.root)).toMatchObject({ path: binary, source: "external" });
});

async function redeemDevice(
  devices: ReturnType<typeof createHost>["devices"],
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

it("grants remote read devices list visibility while restricting mutations to manage_software", async () => {
  const resolve = vi.fn(async () => release("1.0.0"));
  const h = await setup({ resolve });
  const wsId = h.host.repo.workspaces()[0]?.id;
  if (!wsId) throw new Error("Missing workspace");

  const roToken = await redeemDevice(
    h.host.devices,
    h.host.devices.issue({
      scope: "selected_workspaces",
      capabilities: ["read", "operate"],
      workspaceIds: [wsId],
      relay: false,
    }),
    "Phone RO",
  );
  const hostHeaders = {
    "x-ramulus-host": h.host.hostId,
    "x-ramulus-epoch": h.host.identity.identity.dataEpoch,
  };
  const roHeaders = { ...hostHeaders, authorization: `Ramulus-Device ${roToken}` };
  // Read-only device can inspect list (GET) per Spec 01 §3.2, but cannot trigger mutations (POST)
  expect((await fetch(h.origin + AgentSoftwareRoutes.list, { headers: roHeaders })).status).toBe(200);
  expect((await h.post({ action: "check" }, roHeaders)).status).toBe(403);

  const swToken = await redeemDevice(
    h.host.devices,
    h.host.devices.issue({
      scope: "full",
      capabilities: ["read", "admin"],
      workspaceIds: [],
      relay: false,
    }),
    "Phone Admin",
  );
  const swHeaders = { ...hostHeaders, authorization: `Ramulus-Device ${swToken}` };
  expect((await fetch(h.origin + AgentSoftwareRoutes.list, { headers: swHeaders })).status).toBe(200);
  expect((await h.post({ action: "check" }, swHeaders)).status).toBe(202);
  expect(await h.wait("complete")).toMatchObject({ latestVersion: "1.0.0" });
});

it("protects custom_override binaries from in-place update with 409 custom_override_protected", async () => {
  const binRoot = await mkdtemp(join(tmpdir(), "ramulus-override-"));
  disposers.push(() => rm(binRoot, { force: true, recursive: true }));
  const customBin = await stageExecutable(binRoot);
  const home = await mkdtemp(join(tmpdir(), "ramulus-software-override-"));
  disposers.push(() => rm(home, { force: true, recursive: true }));
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Override fixture",
    },
    {
      adapters: [],
      probeOnStart: false,
      agentSoftware: { env: { PATH: "", HOME: home, RAMULUS_AGENT_CODEX_BIN: customBin } },
    },
  );
  disposers.push(() => host.close());
  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  disposers.push(() => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    return closed;
  });
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing addr");
  const res = await fetch(`http://127.0.0.1:${addr.port}${AgentSoftwareRoutes.request("codex")}`, {
    method: "POST",
    headers: { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" },
    body: JSON.stringify({ action: "update" }),
  });
  expect(res.status).toBe(409);
  const body = (await res.json()) as { error: { code: string } };
  expect(body.error.code).toBe("custom_override_protected");
});

it.each(process.platform === "win32" ? ["win32"] : [process.platform, "win32"])(
  "runs Kimi upgrade once and rechecks a delayed native swap on %s",
  async (platform) => {
    // Exercise the Windows forwarding shim with a real Node child on Unix too.
    if (platform !== process.platform) {
      vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
      disposers.push(() => vi.unstubAllGlobals());
    }
    const home = await mkdtemp(join(tmpdir(), "kimi upgrade "));
    disposers.push(() => rm(home, { force: true, recursive: true }));
    const bin = join(home, ".kimi-code", "bin");
    await mkdir(bin, { recursive: true });
    const calls = join(home, "calls.txt");
    // Reproduce the non-TTY exit-0 no-op without --yes, then a staged
    // executable that first reports the old version on the next launch.
    const script = `#!/usr/bin/env node
const fs = require("node:fs");
const file = process.env.CALLS;
const args = process.argv.slice(2).join(" ");
fs.appendFileSync(file, args + "\\n");
const calls = fs.readFileSync(file, "utf8");
if (args === "--version") {
  const swapped = calls.startsWith("upgrade --yes\\n--version\\n--version\\n");
  console.log(swapped ? "2.10.2" : "2.10.1");
}
`;
    if (process.platform === "win32") {
      await writeFile(join(bin, "kimi.cmd"), '@echo off\r\nnode "%~dp0fake.cjs" %*\r\n');
      await writeFile(join(bin, "fake.cjs"), script);
    } else {
      await writeFile(join(bin, "kimi"), script, { mode: 0o700 });
    }
    const activated = vi.fn();
    const checkLatest = vi.fn<AgentSoftwareTools["checkLatest"]>(async () => "2.10.2");
    const software = new AgentSoftware(
      join(home, "executors"),
      {
        env: { HOME: home, PATH: [bin, dirname(process.execPath)].join(delimiter), CALLS: calls },
        tools: { checkLatest },
      },
      () => null,
      activated,
    );
    disposers.push(() => software.close());
    await software.request("kimi", { action: "check" });
    await vi.waitFor(async () => expect((await software.status("kimi"))?.phase).toBe("complete"));
    expect(checkLatest.mock.calls[0]?.[1].provenance?.kind).toBe("native_self_managed");
    await software.request("kimi", { action: "update" });
    await vi.waitFor(
      async () => {
        expect(await software.status("kimi")).toMatchObject({
          phase: "complete",
          installedVersion: "2.10.2",
          comparison: "current",
          error: null,
        });
      },
      { timeout: 5000 },
    );
    expect(await readFile(calls, "utf8")).toBe("upgrade --yes\n--version\n--version\n");
    expect(activated).toHaveBeenCalledExactlyOnceWith("kimi");
  },
);

it("discards the cached Kimi upgrade target when PATH switches from npm to native", async () => {
  const home = await mkdtemp(join(tmpdir(), "agent-channel-"));
  disposers.push(() => rm(home, { force: true, recursive: true }));
  const npm = join(home, "lib", "node_modules", "@moonshot-ai", "kimi-code", "bin");
  const native = join(home, ".kimi-code", "bin");
  for (const bin of [npm, native]) {
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, process.platform === "win32" ? "kimi.exe" : "kimi"), "", { mode: 0o700 });
  }
  const env = { HOME: home, PATH: npm };
  const software = new AgentSoftware(
    join(home, "executors"),
    { env, tools: { checkLatest: vi.fn().mockResolvedValueOnce("2.10.3").mockResolvedValue(null) } },
    () => null,
    () => {},
  );
  disposers.push(() => software.close());
  await software.request("kimi", { action: "check" });
  await vi.waitFor(async () => expect((await software.status("kimi"))?.latestVersion).toBe("2.10.3"));
  const checkedAt = (await software.status("kimi"))?.checkedAt;
  await software.request("kimi", { action: "check" });
  await vi.waitFor(async () =>
    expect(await software.status("kimi")).toMatchObject({
      phase: "complete",
      latestVersion: "2.10.3",
      checkedAt,
      stepLabel: "Last known version 2.10.3",
    }),
  );
  env.PATH = native;
  expect(await software.status("kimi")).toMatchObject({
    provenance: { kind: "native_self_managed" },
    latestVersion: null,
    checkedAt: null,
    updateAvailable: false,
  });
});

it("verifies active binary version after native update and surfaces transfer byte progress", async () => {
  const binRoot = await mkdtemp(join(tmpdir(), "ramulus-native-verify-"));
  disposers.push(() => rm(binRoot, { force: true, recursive: true }));
  const binDir = join(binRoot, "bin");
  await mkdir(binDir, { recursive: true });
  const codexBin = join(binDir, "codex");
  const writeVersionedCodex = (ver: string) =>
    writeFile(codexBin, `#!/bin/sh\necho "codex-cli ${ver}"\n`, { mode: 0o700 });
  await writeVersionedCodex("0.172.0");

  let shouldAdvance = false;
  const seenSnapshots: AgentSoftwareStatus[] = [];
  const home = await mkdtemp(join(tmpdir(), "ramulus-software-verify-"));
  disposers.push(() => rm(home, { force: true, recursive: true }));
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Verify fixture",
    },
    {
      adapters: [],
      probeOnStart: false,
      agentSoftware: {
        env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: home },
        onEvent: (ev) => {
          if (ev.type === "agentSoftware.updated" && ev.status.executor === "codex") {
            seenSnapshots.push(ev.status);
          }
        },
        tools: {
          supported: () => true,
          checkLatest: async () => "0.173.0",
          nativeUpdate: async (_id, _bin, _prov, opts) => {
            opts.callbacks?.onProgress?.({
              phase: "downloading",
              stepLabel: "正在下载 Codex…",
              progress: 50,
              downloadedBytes: 12 * 1024 * 1024,
              totalBytes: 24 * 1024 * 1024,
              bytesPerSecond: 4 * 1024 * 1024,
            });
            if (shouldAdvance) await writeVersionedCodex("0.173.0");
          },
        },
      },
    },
  );
  disposers.push(() => host.close());

  const software = host.agentSoftware;
  if (!software) throw new Error("Missing agentSoftware");
  await software.request("codex", { action: "check" });
  await vi.waitFor(async () => expect((await software.status("codex"))?.phase).toBe("complete"));

  // A cold Host has no previous probe. The target still has to be verified.
  expect((await software.status("codex"))?.installedVersion).toBeNull();
  await software.request("codex", { action: "update" });
  await vi.waitFor(
    async () => {
      expect(await software.status("codex")).toMatchObject({
        phase: "failed",
        installedVersion: "0.172.0",
        updateAvailable: true,
        error: expect.stringContaining("0.173.0"),
      });
    },
    { timeout: 5000 },
  );

  shouldAdvance = true;
  await software.request("codex", { action: "update", version: "0.173.0" });
  const upgraded = await vi.waitFor(
    async () => {
      const st = await software.status("codex");
      expect(st?.phase).toBe("complete");
      if (!st) throw new Error("Missing status");
      return st;
    },
    { timeout: 5_000 },
  );
  expect(upgraded.installedVersion).toBe("0.173.0");
  expect(upgraded.comparison).toBe("current");
  expect(
    seenSnapshots.some(
      (s) =>
        s.phase === "downloading" &&
        s.progress === 50 &&
        s.downloadedBytes === 12 * 1024 * 1024 &&
        s.totalBytes === 24 * 1024 * 1024 &&
        s.bytesPerSecond === 4 * 1024 * 1024,
    ),
  ).toBe(true);

  // Advancing partway to the requested version is not sufficient either.
  await writeVersionedCodex("0.174.0");
  shouldAdvance = false;
  await software.request("codex", { action: "update", version: "0.175.0" });
  const failed = await vi.waitFor(
    async () => {
      const st = await software.status("codex");
      expect(st?.phase).toBe("failed");
      if (!st) throw new Error("Missing status");
      return st;
    },
    { timeout: 5_000 },
  );
  expect(failed.error).toContain("0.174.0");
  expect(failed.error).toContain("0.175.0");
});

it("reflects resolveBinaryOverride in software status and protects it from in-place update", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "ramulus-software-binding-override-"));
  disposers.push(() => rm(tmp, { force: true, recursive: true }));
  const customCodex = join(tmp, "custom-codex");
  await writeFile(customCodex, '#!/bin/sh\necho "codex-cli 0.200.0"\n', { mode: 0o700 });

  const sw = new AgentSoftware(
    join(tmp, "executors"),
    {
      env: { PATH: "", HOME: tmp },
      resolveBinaryOverride: (id) => (id === "codex" ? customCodex : null),
    },
    () => null,
    () => {},
  );
  disposers.push(() => sw.close());

  const status = await sw.status("codex");
  expect(status).toMatchObject({
    executor: "codex",
    source: "external",
    provenance: { kind: "custom_override", path: customCodex },
  });

  await expect(sw.request("codex", { action: "update" })).rejects.toMatchObject({
    status: 409,
    code: "custom_override_protected",
  });
});

it("enforces confirmedExternalInstaller for remote vendor script installs and allows confirmed installs", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "ramulus-software-confirm-"));
  disposers.push(() => rm(tmp, { force: true, recursive: true }));
  const binDir = join(tmp, "bin");
  await mkdir(binDir, { recursive: true });
  // Hermetic PATH with bash available so remote-script `native_default` is selected for `claude` without touching host binaries.
  await writeFile(join(binDir, "bash"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

  const nativeInstall = vi.fn<AgentSoftwareTools["nativeInstall"]>(async () => {
    await writeFile(join(binDir, "claude"), '#!/bin/sh\necho "2.1.0 (Claude Code)"\n', { mode: 0o700 });
  });

  const host = createHost(
    {
      home: tmp,
      dataDir: join(tmp, "host"),
      personalDir: join(tmp, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Confirm fixture",
    },
    {
      adapters: [],
      probeOnStart: false,
      agentSoftware: {
        env: { PATH: binDir, HOME: tmp },
        tools: { supported: () => true, nativeInstall },
      },
    },
  );
  disposers.push(() => host.close());

  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  disposers.push(() => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    return closed;
  });
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing addr");
  const url = `http://127.0.0.1:${addr.port}${AgentSoftwareRoutes.request("claude")}`;
  const headers = { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" };

  // Unconfirmed remote-script install must be rejected with 400 confirmation_required.
  const rejected = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "install", strategy: "native_default" }),
  });
  expect(rejected.status).toBe(400);
  const rejBody = (await rejected.json()) as { error: { code: string } };
  expect(rejBody.error.code).toBe("confirmation_required");
  expect(nativeInstall).not.toHaveBeenCalled();

  // Confirmed install proceeds cleanly.
  const accepted = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "install", strategy: "native_default", confirmedExternalInstaller: true }),
  });
  expect(accepted.status).toBe(202);
  await vi.waitFor(
    async () => {
      const st = await host.agentSoftware?.status("claude");
      expect(st?.phase).toBe("complete");
    },
    { timeout: 5_000 },
  );
  expect(nativeInstall).toHaveBeenCalledTimes(1);
});

it("runs checkAll with concurrency 8 and updateAll with concurrency 4 while serializing Homebrew updates", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "ramulus-software-concurrency-"));
  disposers.push(() => rm(tmp, { force: true, recursive: true }));
  const binDir = join(tmp, "bin");
  await mkdir(binDir, { recursive: true });
  await writeFile(join(binDir, "brew"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

  // Place two Homebrew-provenance binaries FIRST in manifest order (`codex`, `claude`) so the initial
  // wave must skip the second Homebrew candidate while still filling all 4 slots with non-Homebrew updates.
  const writeExecutable = async (path: string, version: string) => {
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, `#!/bin/sh\necho "${version}"\n`, { mode: 0o700 });
  };
  const brewCodex = join(tmp, "opt/homebrew/Caskroom/codex/1.0.0/codex");
  const brewClaude = join(tmp, "opt/homebrew/Caskroom/claude-code/1.0.0/claude");
  await writeExecutable(brewCodex, "1.0.0");
  await writeExecutable(brewClaude, "1.0.0");
  await symlink(brewCodex, join(binDir, "codex"));
  await symlink(brewClaude, join(binDir, "claude"));

  const standaloneSpecs = [
    ["pi", "pi"],
    ["opencode", "opencode"],
    ["copilot", "copilot"],
    ["cline", "cline"],
  ] as const;
  const binPaths = new Map<string, string>([
    ["codex", brewCodex],
    ["claude", brewClaude],
  ]);
  for (const [id, cmd] of standaloneSpecs) {
    const p = join(binDir, cmd);
    await writeExecutable(p, "1.0.0");
    binPaths.set(id, p);
  }

  let activeChecks = 0;
  let peakChecks = 0;
  let releaseChecks!: () => void;
  const checksGate = new Promise<void>((resolve) => {
    releaseChecks = resolve;
  });
  let activeUpdates = 0;
  let peakUpdates = 0;
  let activeHomebrew = 0;
  let peakHomebrew = 0;
  const updateOrder: string[] = [];
  const gates = new Map<string, () => void>();

  const sw = new AgentSoftware(
    join(tmp, "executors"),
    {
      env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: tmp },
      tools: {
        supported: () => true,
        checkLatest: async () => {
          activeChecks += 1;
          peakChecks = Math.max(peakChecks, activeChecks);
          await checksGate;
          activeChecks -= 1;
          return "2.0.0";
        },
        nativeUpdate: async (id, _bin, prov) => {
          updateOrder.push(id);
          activeUpdates += 1;
          peakUpdates = Math.max(peakUpdates, activeUpdates);
          const isBrew = prov.kind === "homebrew";
          if (isBrew) {
            activeHomebrew += 1;
            peakHomebrew = Math.max(peakHomebrew, activeHomebrew);
          }
          await new Promise<void>((resolve) => {
            gates.set(id, resolve);
          });
          const targetBin = binPaths.get(id);
          if (targetBin) await writeExecutable(targetBin, "2.0.0");
          if (isBrew) activeHomebrew -= 1;
          activeUpdates -= 1;
        },
      },
    },
    (id) =>
      binPaths.has(id)
        ? { status: "ready", version: "1.0.0", binary: join(binDir, id), message: null, loginCommand: null, models: [] }
        : null,
    () => {},
  );
  disposers.push(() => sw.close());

  // Hold the first wave until all slots are occupied, independent of filesystem latency.
  const checking = sw.checkAll();
  try {
    await vi.waitFor(() => expect(activeChecks).toBe(8), { timeout: 5_000 });
  } finally {
    releaseChecks();
    await checking;
  }
  expect(peakChecks).toBe(8);

  // 2. updateAll launches 4 initial jobs (`codex` + 3 non-Homebrew), skipping `claude` until `codex` finishes
  const res = await sw.updateAll();
  expect(res.started).toEqual(["codex", "pi", "opencode", "copilot"]);
  expect(res.queued).toHaveLength(0);
  expect(res.skipped).toHaveLength(0);

  await vi.waitFor(() => expect(gates.size).toBe(4), { timeout: 5_000 });
  expect(peakUpdates).toBe(4);
  expect(peakHomebrew).toBe(1);
  expect(gates.has("claude")).toBe(false);

  // Release all non-Homebrew jobs while holding `codex` (Homebrew) -> `cline` runs, `claude` MUST stay deferred
  for (const id of ["pi", "opencode", "copilot"]) {
    gates.get(id)?.();
    gates.delete(id);
  }
  await vi.waitFor(() => expect(gates.has("cline")).toBe(true), { timeout: 5_000 });
  gates.get("cline")?.();
  gates.delete("cline");
  await vi.waitFor(async () => expect((await sw.status("cline"))?.installedVersion).toBe("2.0.0"), { timeout: 5_000 });
  expect(gates.has("claude")).toBe(false);
  expect(updateOrder).not.toContain("claude");

  // Releasing `codex` unblocks `claude` immediately with zero starvation
  gates.get("codex")?.();
  gates.delete("codex");
  await vi.waitFor(() => expect(gates.has("claude")).toBe(true), { timeout: 5_000 });
  gates.get("claude")?.();
  gates.delete("claude");

  await vi.waitFor(
    async () => {
      const list = await sw.list();
      const targetIds = ["codex", "claude", "pi", "opencode", "copilot", "cline"];
      const doneCount = list.filter((s) => targetIds.includes(s.executor) && s.installedVersion === "2.0.0").length;
      expect(doneCount).toBe(6);
    },
    { timeout: 10_000 },
  );

  expect(updateOrder).toHaveLength(6);
  expect(peakUpdates).toBe(4);
  expect(peakHomebrew).toBe(1);
}, 20_000);

it("automatically falls back across install strategies when primary fails without escalating to unconfirmed remote scripts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ramulus-sw-fallback-"));
  disposers.push(() => rm(dir, { force: true, recursive: true }));
  const binDir = join(dir, "bin");
  await mkdir(binDir, { recursive: true });
  await writeFile(join(binDir, "brew"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(binDir, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(binDir, "bash"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const currentEnv: NodeJS.ProcessEnv = { PATH: binDir, HOME: dir };
  const attempts: string[] = [];
  const nativeInstall = vi.fn<AgentSoftwareTools["nativeInstall"]>(async (executor, strategy) => {
    attempts.push(`${executor}:${strategy}`);
    if (strategy === "homebrew") {
      throw new Error("Homebrew formula unavailable");
    }
    if (strategy === "npm_global") {
      const target = join(binDir, executor === "codex" ? "codex" : "claude");
      await writeFile(target, "#!/bin/sh\necho 1.2.3\n", { mode: 0o755 });
    }
  });

  const sw = new AgentSoftware(
    join(dir, "executors"),
    {
      env: { PATH: "", HOME: dir },
      getEnv: () => currentEnv,
      tools: { supported: () => true, nativeInstall },
    },
    () => null,
    () => {},
  );
  try {
    // 1. Codex (homebrew -> npm_global -> ramulus_managed): brew fails -> auto-falls back to npm_global and succeeds
    await sw.request("codex", { action: "install" });
    await vi.waitFor(
      async () => {
        const s = await sw.status("codex");
        expect(s?.phase).toBe("complete");
        expect(s?.installedVersion).toBe("1.2.3");
      },
      { timeout: 5_000 },
    );
    expect(attempts).toEqual(["codex:homebrew", "codex:npm_global"]);

    // 2. Explicit pinned strategy does NOT jump to another strategy on failure
    attempts.length = 0;
    const pinnedDir = join(dir, "pinned");
    await mkdir(pinnedDir, { recursive: true });
    const failingInstall = vi.fn<AgentSoftwareTools["nativeInstall"]>(async (executor, strategy) => {
      attempts.push(`${executor}:${strategy}`);
      throw new Error("brew failed");
    });
    const swPinned = new AgentSoftware(
      join(pinnedDir, "executors"),
      {
        env: currentEnv,
        tools: { supported: () => false, nativeInstall: failingInstall },
      },
      () => null,
      () => {},
    );
    try {
      await swPinned.request("copilot", { action: "install", strategy: "homebrew" });
      await vi.waitFor(async () => expect((await swPinned.status("copilot"))?.phase).toBe("failed"), {
        timeout: 5_000,
      });
      expect(attempts).toEqual(["copilot:homebrew"]);
    } finally {
      await swPinned.close();
    }

    // 3. Goose (homebrew -> native_default with usesRemoteScript): when homebrew fails without confirmation,
    // must NOT silently escalate to unconfirmed remote vendor script!
    attempts.length = 0;
    const gooseInstall = vi.fn<AgentSoftwareTools["nativeInstall"]>(async (executor, strategy) => {
      attempts.push(`${executor}:${strategy}`);
      throw new Error("brew failed");
    });
    const swGoose = new AgentSoftware(
      join(dir, "goose-executors"),
      {
        env: currentEnv,
        tools: { supported: () => false, nativeInstall: gooseInstall },
      },
      () => null,
      () => {},
    );
    try {
      await swGoose.request("goose", { action: "install" });
      await vi.waitFor(async () => expect((await swGoose.status("goose"))?.phase).toBe("failed"), { timeout: 5_000 });
      expect(attempts).toEqual(["goose:homebrew"]);
    } finally {
      await swGoose.close();
    }
  } finally {
    await sw.close();
  }
});

it.each(["preparation", "started", "verification", "timeout"] as const)(
  "Windows installation fallback after %s",
  async (stage) => {
    const dir = await mkdtemp(join(tmpdir(), "agent-install-"));
    disposers.push(() => rm(dir, { recursive: true, force: true }));
    for (const tool of ["brew.cmd", "npm.cmd"]) await writeFile(join(dir, tool), "@echo off");
    if (process.platform !== "win32")
      vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    const attempts: string[] = [];
    const sw = new AgentSoftware(
      join(dir, "executors"),
      {
        env: { PATH: dir, HOME: dir },
        tools: {
          supported: () => false,
          resolve: async () => {
            attempts.push("managed");
            throw new Error("unexpected managed fallback");
          },
          nativeInstall: async (_, strategy, { callbacks }) => {
            attempts.push(strategy);
            if (stage === "verification") return;
            if (stage === "timeout" || strategy === "npm_global") throw new DOMException("timeout", "TimeoutError");
            if (stage === "started") callbacks?.onSpawn?.();
            throw new Error("installer unavailable");
          },
        },
      },
      () => null,
      () => {},
    );
    try {
      await sw.request("codex", { action: "install" });
      await vi.waitFor(async () => expect((await sw.status("codex"))?.phase).toBe("failed"), { timeout: 5000 });
      expect(attempts).toEqual(stage === "preparation" ? ["homebrew", "npm_global"] : ["homebrew"]);
    } finally {
      vi.unstubAllGlobals();
      await sw.close();
    }
  },
);
