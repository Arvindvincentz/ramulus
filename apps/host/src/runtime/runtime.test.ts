import { execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getRequestListener } from "@hono/node-server";
import {
  deviceProofPayload,
  type HostInvitation,
  NativeCliReport,
  NativeRoutes,
  RuntimeInstallResult,
  SystemDoctorReport,
  SystemDoctorRoutes,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildMcpCodeWorkerEnv, resolveMcpCodeWorkerScript } from "../application/library/mcp-router.ts";
import { createHost } from "../host.ts";
import { loadOrCreateWindowsDpapiMasterKey } from "../security/vault.ts";
import { createApp } from "../server.ts";
import { createControlledAdapter } from "../testing/controlled-adapter.ts";
import { buildDoctorReport } from "./doctor.ts";
import {
  RUNTIME_SHIM_MARKER,
  RuntimeManager,
  renderRuntimeShim,
  resolveExecutablesOnPath,
  resolveRuntimeDownloadSpec,
} from "./manager.ts";
import { inspectNativeCli } from "./native-cli.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Writes a tiny cross-platform executable script that reports version and echoes args. */
function writeFakeBinary(dir: string, name: string, versionOutput: string, exitCode = 0): string {
  mkdirSync(dir, { recursive: true });
  const isWin = process.platform === "win32";
  const filePath = join(dir, isWin ? `${name}.cmd` : name);
  if (isWin) {
    writeFileSync(
      filePath,
      exitCode === 0
        ? `@echo off\r\nif "%1"=="--version" (echo ${versionOutput}& exit /b 0)\r\nif "%1"=="-version" (echo ${versionOutput}& exit /b 0)\r\necho ARGS:%*\r\n`
        : `@echo off\r\necho broken >&2\r\nexit /b ${exitCode}\r\n`,
      "utf8",
    );
  } else {
    writeFileSync(
      filePath,
      exitCode === 0
        ? `#!/bin/sh\nif [ "$1" = "--version" ] || [ "$1" = "-version" ]; then\n  printf '%s\\n' '${versionOutput}'\n  exit 0\nfi\nprintf 'ARGS:%s\\n' "$*"\n`
        : `#!/bin/sh\necho "broken" >&2\nexit ${exitCode}\n`,
      { mode: 0o755 },
    );
    chmodSync(filePath, 0o755);
  }
  return filePath;
}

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
  if (!grant) throw new Error("Failed to redeem invite");
  return input.deviceToken;
}

describe("Managed Runtime Manager", () => {
  it("enforces discovery precedence: override > bundled > managed > system > missing", async () => {
    const root = makeTempDir("ramulus-rt-prec-");
    const runtimesDir = join(root, "runtimes");
    const bundledDir = join(root, "bundled");
    const systemDir = join(root, "sysbin");
    const overrideDir = join(root, "override");

    const sysBun = writeFakeBinary(systemDir, "bun", "1.0.0-system");
    const managedBun = writeFakeBinary(join(runtimesDir, "bun"), "bun", "1.1.0-managed");
    const bundledBun = writeFakeBinary(bundledDir, "bun", "1.2.0-bundled");
    const overrideBun = writeFakeBinary(overrideDir, "bun", "1.3.0-override");

    // 1. Explicit env override wins over bundled, managed, and system
    const mgrOverride = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: bundledDir,
      env: { PATH: systemDir, RAMULUS_BUN_BIN: overrideBun },
    });
    const resOverride = await mgrOverride.inspect("bun", { fresh: true });
    expect(resOverride.source).toBe("override");
    expect(resOverride.status).toBe("ready");
    expect(resOverride.path).toBe(overrideBun);
    expect(resOverride.version).toBe("1.3.0-override");
    expect(resOverride.bundledAvailable).toBe(true);

    // 2. Bundled wins over managed and system
    const mgrBundled = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: bundledDir,
      env: { PATH: systemDir },
    });
    const resBundled = await mgrBundled.inspect("bun", { fresh: true });
    expect(resBundled.source).toBe("bundled");
    expect(resBundled.path).toBe(bundledBun);
    expect(resBundled.version).toBe("1.2.0-bundled");

    // 3. Managed wins over system when bundled is absent
    const mgrManaged = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: null,
      env: { PATH: systemDir },
    });
    const resManaged = await mgrManaged.inspect("bun", { fresh: true });
    expect(resManaged.source).toBe("managed");
    expect(resManaged.path).toBe(managedBun);
    expect(resManaged.version).toBe("1.1.0-managed");

    // 4. System wins when bundled & managed are absent (and never misclassifies managedBinDir)
    rmSync(join(runtimesDir, "bun"), { recursive: true, force: true });
    const mgrSystem = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: null,
      env: { PATH: `${join(runtimesDir, "bin")}${delimiter}${systemDir}` },
    });
    const resSystem = await mgrSystem.inspect("bun", { fresh: true });
    expect(resSystem.source).toBe("system");
    expect(resSystem.path).toBe(sysBun);
    expect(resSystem.version).toBe("1.0.0-system");

    // 5. Missing when absent everywhere
    const mgrMissing = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: null,
      env: { PATH: "" },
    });
    const resMissing = await mgrMissing.inspect("rg", { fresh: true });
    expect(resMissing.source).toBe("missing");
    expect(resMissing.status).toBe("missing");
    expect(resMissing.path).toBeNull();

    // 6. Broken explicit override reports error
    const mgrBrokenOverride = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: null,
      env: { PATH: "", RAMULUS_RG_BIN: join(root, "does-not-exist-rg") },
    });
    const resBroken = await mgrBrokenOverride.inspect("rg", { fresh: true });
    expect(resBroken.source).toBe("override");
    expect(resBroken.status).toBe("error");
    expect(resBroken.error).toContain("RAMULUS_RG_BIN");
  }, 15_000);

  it("generates POSIX and Windows npx/bunx/uvx shims and executes managed shims cleanly", () => {
    // Pure POSIX & Windows shim rendering
    const npxPosix = renderRuntimeShim({
      name: "npx",
      targetPath: "/opt/ramulus/runtimes/bun",
      leadingArgs: ["x"],
      platform: "darwin",
    });
    expect(npxPosix.filename).toBe("npx");
    expect(npxPosix.content).toBe(`#!/bin/sh\n# ${RUNTIME_SHIM_MARKER}\nexec '/opt/ramulus/runtimes/bun' 'x' "$@"\n`);

    const npxWin = renderRuntimeShim({
      name: "npx",
      targetPath: "C:\\Ramulus\\runtimes\\bun.exe",
      leadingArgs: ["x"],
      platform: "win32",
    });
    expect(npxWin.filename).toBe("npx.cmd");
    expect(npxWin.content).toBe(
      `@echo off\r\nREM ${RUNTIME_SHIM_MARKER}\r\nsetlocal DisableDelayedExpansion\r\n"C:\\Ramulus\\runtimes\\bun.exe" x %*\r\n`,
    );

    expect(
      renderRuntimeShim({ name: "uv", targetPath: "C:\\%tools%\\bin!\\uv.exe", platform: "win32" }).content,
    ).toContain('"C:\\%%tools%%\\bin!\\uv.exe" %*');

    const uvxWin = renderRuntimeShim({
      name: "uvx",
      targetPath: "C:\\Ramulus\\runtimes\\uv.exe",
      leadingArgs: ["tool", "run"],
      platform: "win32",
    });
    expect(uvxWin.filename).toBe("uvx.cmd");
    expect(uvxWin.content).toBe(
      `@echo off\r\nREM ${RUNTIME_SHIM_MARKER}\r\nsetlocal DisableDelayedExpansion\r\n"C:\\Ramulus\\runtimes\\uv.exe" tool run %*\r\n`,
    );

    // Materialized shims in <RAMULUS_HOME>/runtimes/bin/
    const root = makeTempDir("ramulus-rt-shims-");
    const runtimesDir = join(root, "runtimes");
    const bundledDir = join(root, "bundled");
    writeFakeBinary(bundledDir, "bun", "1.2.4");
    writeFakeBinary(bundledDir, "uv", "0.6.3");

    const mgr = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: bundledDir,
      env: { PATH: "" },
    });

    const ext = process.platform === "win32" ? ".cmd" : "";
    const npxPath = join(mgr.managedBinDir, `npx${ext}`);
    const bunxPath = join(mgr.managedBinDir, `bunx${ext}`);
    const uvxPath = join(mgr.managedBinDir, `uvx${ext}`);
    expect(existsSync(npxPath)).toBe(true);
    expect(existsSync(bunxPath)).toBe(true);
    expect(existsSync(uvxPath)).toBe(true);

    if (process.platform !== "win32") {
      // npx forwards to `bun x`
      expect(execFileSync(npxPath, ["-y", "@demo/mcp"], { encoding: "utf8" }).trim()).toBe("ARGS:x -y @demo/mcp");
      // uvx forwards to `uv tool run` when standalone uvx is absent
      expect(execFileSync(uvxPath, ["mcp-server-fetch"], { encoding: "utf8" }).trim()).toBe(
        "ARGS:tool run mcp-server-fetch",
      );

      // When standalone uvx IS present alongside uv, uvx shim invokes it directly
      writeFakeBinary(bundledDir, "uvx", "0.6.3");
      mgr.syncShims();
      expect(execFileSync(uvxPath, ["mcp-server-fetch"], { encoding: "utf8" }).trim()).toBe("ARGS:mcp-server-fetch");
    }
  }, 15_000);

  it("makes managed MinGit available to Windows subprocesses without a shell", () => {
    const root = makeTempDir("MinGit 工具 ");
    const runtimesDir = join(root, "runtimes");
    const cmd = join(runtimesDir, "git", "cmd");
    const exe = join(cmd, "git.exe");
    mkdirSync(cmd, { recursive: true });
    // A renamed Node executable verifies CreateProcess lookup without relying on a system Git install.
    if (process.platform === "win32") copyFileSync(process.execPath, exe);
    else writeFileSync(exe, "fixture");
    const mgr = new RuntimeManager({ runtimesDir, bundledRuntimesDir: null, platform: "win32", env: { Path: "" } });
    const env = mgr.resolveEnv();
    expect(env.PATH?.split(";")).toContain(cmd);
    expect(env.Path).toBeUndefined();
    if (process.platform === "win32") {
      expect(execFileSync("git", ["-p", "process.version"], { env, cwd: root, encoding: "utf8" }).trim()).toBe(
        process.version,
      );
    }
    const system = join(root, "system");
    expect(mgr.resolveEnv({ Path: system }).PATH?.split(";")[0]).toBe(system);
    expect(
      mgr
        .resolveEnv({ PATH: cmd })
        .PATH?.split(";")
        .filter((p) => p === cmd),
    ).toHaveLength(1);
    rmSync(exe);
    mgr.syncShims();
    expect(mgr.resolveEnv().PATH?.split(";")).not.toContain(cmd);
  });

  it("uses SDK tools installed after startup as fallbacks without replacing PATH tools", () => {
    const root = makeTempDir("native-sdk-");
    const sdk = join(root, "sdk");
    const primary = join(root, "bin");
    const env = { PATH: primary, HOME: root, USERPROFILE: root, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk };
    const manager = new RuntimeManager({ runtimesDir: join(root, "runtime"), bundledRuntimesDir: null, env });
    const resolved = manager.resolveEnv();
    const tools = join(sdk, "platform-tools");
    expect(resolved.PATH?.split(delimiter).filter((p) => p === tools)).toHaveLength(1);
    expect(resolved.PATH?.split(delimiter)).toContain(join(sdk, "emulator"));
    expect(env.PATH).toBe(primary);
    for (const standard of [
      join(root, "Library", "Android", "sdk"),
      join(root, "Android", "Sdk"),
      join(root, "AppData", "Local", "Android", "Sdk"),
    ]) {
      writeFakeBinary(join(standard, "platform-tools"), "adb", "35.0.0");
    }
    writeFakeBinary(tools, "adb", "37.0.0");
    expect(resolveExecutablesOnPath("adb", resolved)).toHaveLength(1);
    writeFakeBinary(primary, "adb", "36.0.0");
    expect(resolveExecutablesOnPath("adb", manager.resolveEnv())[0]).toContain(primary);
  });
  it("merges managedBinDir into PATH via resolveEnv (prepends when bundled/managed active, appends as fallback)", () => {
    const root = makeTempDir("ramulus-rt-env-");
    const runtimesDir = join(root, "runtimes");
    const bundledDir = join(root, "bundled");
    const cliDir = join(root, "cli-bin");

    // No managed/bundled runtimes -> appended after system PATH
    const mgrFallback = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: null,
      env: { PATH: "/usr/bin:/bin" },
    });
    const fallbackEnv = mgrFallback.resolveEnv({ PATH: "/usr/bin:/bin" });
    expect(fallbackEnv.PATH).toBe(
      `/usr/bin:/bin${delimiter}${mgrFallback.managedBinDir}${delimiter}${mgrFallback.nativeBinDir}`,
    );
    writeFakeBinary(mgrFallback.nativeBinDir, "android", "1.0.0");
    const fresh = new RuntimeManager({ runtimesDir, bundledRuntimesDir: null, env: { PATH: "/usr/bin:/bin" } });
    expect(resolveExecutablesOnPath("android", fresh.resolveEnv())).toContain(
      join(fresh.nativeBinDir, process.platform === "win32" ? "android.cmd" : "android"),
    );

    // With bundled bun active -> prepended before system PATH, and extraPrependDirs comes first
    writeFakeBinary(bundledDir, "bun", "1.2.4");
    const mgrActive = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: bundledDir,
      env: { PATH: "/usr/bin:/bin" },
    });
    const activeEnv = mgrActive.resolveEnv({ PATH: "/usr/bin:/bin" }, { extraPrependDirs: [cliDir] });
    const parts = (activeEnv.PATH ?? "").split(delimiter);
    expect(parts[0]).toBe(cliDir);
    expect(parts[1]).toBe(mgrActive.managedBinDir);
    expect(parts[2]).toBe("/usr/bin");

    // Cross-platform PATHEXT awareness on win32
    const winDir = join(root, "winbin");
    mkdirSync(winDir, { recursive: true });
    writeFileSync(join(winDir, "rg.exe"), "stub");
    const hits = resolveExecutablesOnPath(
      "rg",
      { PATH: winDir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      { platform: "win32" },
    );
    expect(hits).toEqual([join(winDir, "rg.exe")]);
  });

  it("performs atomic installRuntime swap, refreshes shims, and preserves prior install on verification failure", async () => {
    const root = makeTempDir("ramulus-rt-install-");
    const runtimesDir = join(root, "runtimes");
    let mode: "v1" | "broken" | "v2" = "v1";
    let calls = 0;

    const mgr = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: null,
      env: { PATH: "" },
      installer: async ({ runtimeId, stagingDir }) => {
        calls += 1;
        if (mode === "v1") {
          const bin = writeFakeBinary(stagingDir, runtimeId, "14.1.1");
          return { binaryPath: bin };
        }
        if (mode === "broken") {
          const bin = writeFakeBinary(stagingDir, runtimeId, "", 1);
          return { binaryPath: bin };
        }
        const bin = writeFakeBinary(stagingDir, runtimeId, "14.2.0");
        return { binaryPath: bin };
      },
    });

    expect((await mgr.inspect("rg", { fresh: true })).status).toBe("missing");

    // Install v1
    const r1 = await mgr.installRuntime({ runtimeId: "rg", mirror: "official" });
    expect(r1.ok).toBe(true);
    expect(r1.runtime.source).toBe("managed");
    expect(r1.runtime.status).toBe("ready");
    expect(r1.runtime.version).toBe("14.1.1");
    expect(existsSync(join(mgr.managedBinDir, process.platform === "win32" ? "rg.cmd" : "rg"))).toBe(true);

    // Repeat install without force is idempotent (no redundant download)
    const r1Again = await mgr.installRuntime({ runtimeId: "rg" });
    expect(r1Again.ok).toBe(true);
    expect(calls).toBe(1);

    // Failed verification with force=true must NOT clobber existing v1
    mode = "broken";
    const rBroken = await mgr.installRuntime({ runtimeId: "rg", force: true });
    expect(rBroken.ok).toBe(false);
    expect(rBroken.runtime.status).toBe("ready");
    expect(rBroken.runtime.version).toBe("14.1.1");

    // Force upgrade to v2 atomically replaces v1
    mode = "v2";
    const r2 = await mgr.installRuntime({ runtimeId: "rg", mirror: "cn", force: true });
    expect(r2.ok).toBe(true);
    expect(r2.runtime.version).toBe("14.2.0");

    // Mirror URL resolution check
    const officialBun = resolveRuntimeDownloadSpec("bun", "darwin", "arm64", "official");
    const cnBun = resolveRuntimeDownloadSpec("bun", "darwin", "arm64", "cn");
    expect(officialBun?.url).toContain("https://github.com/oven-sh/bun/");
    expect(cnBun?.url).toContain("https://gh-proxy.com/https://github.com/oven-sh/bun/");
    expect(resolveRuntimeDownloadSpec("git", "win32", "x64", "official")?.url).toContain("MinGit");
  }, 15_000);

  it("builds a schema-valid SystemDoctorReport covering runtime, security, and storage checks", async () => {
    const root = makeTempDir("ramulus-rt-doctor-");
    const dataDir = join(root, "data");
    const runtimesDir = join(root, "runtimes");
    const bundledDir = join(root, "bundled");
    writeFakeBinary(bundledDir, "bun", "1.2.4");
    writeFakeBinary(bundledDir, "uv", "0.6.3");

    const mgr = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: bundledDir,
      env: { PATH: "", ELECTRON_RUN_AS_NODE: "1" },
    });

    const report = await buildDoctorReport({
      runtimeManager: mgr,
      dataDir,
      cliInstallDir: join(root, "empty-bin"),
      vaultSecurityLevel: "os_dpapi",
      env: { PATH: "", ELECTRON_RUN_AS_NODE: "1" },
    });

    const parsed = SystemDoctorReport.parse(report);
    expect(parsed.electronAsNode).toBe(true);
    expect(parsed.vaultSecurityLevel).toBe("os_dpapi");
    expect(parsed.diskFreeBytes === null || parsed.diskFreeBytes >= 0).toBe(true);
    expect(parsed.runtimes).toHaveLength(5);
    expect(parsed.checks.some((c) => c.category === "runtime" && c.runtimeId === "bun" && c.status === "ok")).toBe(
      true,
    );
    expect(parsed.checks.some((c) => c.category === "security" && c.status === "ok")).toBe(true);
    expect(parsed.checks.some((c) => c.category === "storage")).toBe(true);
    expect(
      parsed.checks.some(
        (c) => c.category === "cli" && c.code === "cli_missing" && c.status === "ok" && c.action === "install_cli",
      ),
    ).toBe(true);
  }, 15_000);

  it("rejects self-referencing bundled shims immediately, falls back to healthy system/managed runtimes, and allows repair", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("ramulus-rt-selfloop-");
    const runtimesDir = join(root, "runtimes");
    const bundledDir = join(root, "bundled");
    const sysDir = join(root, "sysbin");
    mkdirSync(bundledDir, { recursive: true });

    // Write a corrupted self-referencing bundled `bun` shim (the exact infinite-loop regression).
    const brokenBundledBun = join(bundledDir, "bun");
    writeFileSync(brokenBundledBun, `#!/bin/sh\nexec '${brokenBundledBun}' "$@"\n`, { mode: 0o755 });
    chmodSync(brokenBundledBun, 0o755);

    // 1. With a healthy system bun on PATH (even if bundledDir is also on PATH), falls back fast to system!
    const sysBun = writeFakeBinary(sysDir, "bun", "1.4.2-sys");
    const started = Date.now();
    const mgrWithSys = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: bundledDir,
      env: { PATH: `${bundledDir}${delimiter}${sysDir}` },
    });
    const resSys = await mgrWithSys.inspect("bun", { fresh: true });
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(resSys.status).toBe("ready");
    expect(resSys.source).toBe("system");
    expect(resSys.path).toBe(sysBun);
    // managedBinDir must NOT contain a shim forwarding to the broken bundled binary!
    expect(existsSync(join(mgrWithSys.managedBinDir, "bun"))).toBe(false);

    // 2. Without system bun, reports error immediately and installing managed runtime overrides broken bundled!
    const mgrRepair = new RuntimeManager({
      runtimesDir: join(root, "runtimes-repair"),
      bundledRuntimesDir: bundledDir,
      env: { PATH: "" },
      installer: async ({ runtimeId, stagingDir }) => ({
        binaryPath: writeFakeBinary(stagingDir, runtimeId, "1.4.9-managed"),
      }),
    });
    const before = await mgrRepair.inspect("bun", { fresh: true });
    expect(before.status).toBe("error");
    expect(before.error).toContain("Self-referencing runtime shim");

    const installed = await mgrRepair.installRuntime({ runtimeId: "bun", force: true });
    expect(installed.ok).toBe(true);
    expect(installed.runtime.status).toBe("ready");
    expect(installed.runtime.source).toBe("managed");
    expect(installed.runtime.version).toBe("1.4.9-managed");
    // Managed shim now points to the repaired managed binary, NOT the broken bundled binary!
    const shimContent = readFileSync(join(mgrRepair.managedBinDir, "bun"), "utf8");
    expect(shimContent).toContain(join(root, "runtimes-repair", "bun"));
    expect(shimContent).not.toContain(brokenBundledBun);
  }, 15_000);

  it("does not poison the 30s status cache when an inspect request is aborted mid-probe", async () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("ramulus-rt-abort-");
    const runtimesDir = join(root, "runtimes");
    const bundledDir = join(root, "bundled");
    const sysDir = join(root, "sysbin");
    mkdirSync(bundledDir, { recursive: true });

    // The probe inherits only sysDir on PATH. Exec sleep directly so cancellation also stops the sleeper.
    const slowBundled = join(bundledDir, "rg");
    writeFileSync(slowBundled, "#!/bin/sh\nexec /bin/sleep 2\n", { mode: 0o755 });
    chmodSync(slowBundled, 0o755);
    const fastSys = writeFakeBinary(sysDir, "rg", "ripgrep 15.2.0");

    const mgr = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: bundledDir,
      env: { PATH: sysDir },
    });

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    await expect(mgr.inspect("rg", { signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });

    // Subsequent non-fresh inspect must NOT return a cached "The operation was aborted" error!
    // Replace slow bundled with a failing exit so it falls back to fastSys without sleeping 2s.
    writeFakeBinary(bundledDir, "rg", "", 1);
    const after = await mgr.inspect("rg");
    expect(after.status).toBe("ready");
    expect(after.source).toBe("system");
    expect(after.path).toBe(fastSys);
  }, 15_000);
});

describe("Vault DPAPI and MCP worker env", () => {
  it("protects and unprotects Windows DPAPI master keys strictly via stdin/stdout and falls back cleanly on error", () => {
    const dir = makeTempDir("ramulus-vault-dpapi-");
    const calls: Array<{ file: string; args: readonly string[]; input: string }> = [];

    const mockExec = (
      file: string,
      args: readonly string[],
      opts: {
        input: string;
        encoding: "utf8";
        stdio: ["pipe", "pipe", "ignore"];
        timeout: number;
        windowsHide: boolean;
      },
    ): string => {
      calls.push({ file, args, input: opts.input });
      const cmd = args.join(" ");
      if (cmd.includes("::Protect(")) {
        return Buffer.from(`dpapi:${opts.input}`, "utf8").toString("base64");
      }
      if (cmd.includes("::Unprotect(")) {
        const decoded = Buffer.from(opts.input, "base64").toString("utf8");
        if (!decoded.startsWith("dpapi:")) throw new Error("corrupt dpapi blob");
        return decoded.slice("dpapi:".length);
      }
      throw new Error("unexpected command");
    };

    const created = loadOrCreateWindowsDpapiMasterKey(dir, { exec: mockExec });
    expect(created).not.toBeNull();
    if (!created) throw new Error("Expected DPAPI key");
    expect(created.securityLevel).toBe("os_dpapi");
    expect(created.key.length).toBe(32);

    const dpapiFile = join(dir, "vault.dpapi");
    expect(existsSync(dpapiFile)).toBe(true);
    const storedBlob = readFileSync(dpapiFile, "utf8").trim();
    expect(storedBlob).not.toContain(created.key.toString("hex"));

    // Plaintext key MUST NEVER appear in command-line arguments
    expect(calls[0]?.file).toBe("powershell.exe");
    expect(calls[0]?.args.join(" ")).not.toContain(created.key.toString("hex"));
    expect(calls[0]?.input).toBe(created.key.toString("hex"));

    // Reloading unprotects the exact same key via stdin/stdout
    const reloaded = loadOrCreateWindowsDpapiMasterKey(dir, { exec: mockExec });
    expect(reloaded).not.toBeNull();
    if (!reloaded) throw new Error("Expected reloaded DPAPI key");
    expect(reloaded.securityLevel).toBe("os_dpapi");
    expect(reloaded.key.equals(created.key)).toBe(true);
    expect(calls[1]?.args.join(" ")).not.toContain(storedBlob);
    expect(calls[1]?.input).toBe(storedBlob);

    // Unavailable PowerShell/DPAPI falls back cleanly to null (caller uses file_protected)
    const dirFail = makeTempDir("ramulus-vault-dpapi-fail-");
    const failed = loadOrCreateWindowsDpapiMasterKey(dirFail, {
      exec: () => {
        throw new Error("powershell unavailable");
      },
    });
    expect(failed).toBeNull();
    expect(existsSync(join(dirFail, "vault.dpapi"))).toBe(false);
  });

  it("resolves MCP code worker from source or bundle and preserves strict minimal env with ELECTRON_RUN_AS_NODE", () => {
    const dir = makeTempDir("ramulus-mcp-worker-");
    const bundledMain = join(dir, "main.mjs");
    const bundledWorker = join(dir, "mcp-code-worker.mjs");
    writeFileSync(bundledMain, "");
    writeFileSync(bundledWorker, "");

    expect(resolveMcpCodeWorkerScript(pathToFileURL(bundledMain).href)).toBe(bundledWorker);
    expect(resolveMcpCodeWorkerScript()).toMatch(/mcp-code-worker\.(ts|mjs)$/);

    const envPlain = buildMcpCodeWorkerEnv(
      { PATH: "/usr/bin", SECRET_KEY: "must-not-leak" },
      {} as NodeJS.ProcessVersions,
    );
    expect(envPlain).toEqual({ PATH: "/usr/bin" });

    const envElectron = buildMcpCodeWorkerEnv(
      { PATH: "/usr/bin", SECRET_KEY: "must-not-leak", ELECTRON_RUN_AS_NODE: "1" },
      {} as NodeJS.ProcessVersions,
    );
    expect(envElectron).toEqual({ PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" });

    const envElectronVersion = buildMcpCodeWorkerEnv({ PATH: "/usr/bin", SECRET_KEY: "must-not-leak" }, {
      electron: "35.0.0",
    } as unknown as NodeJS.ProcessVersions);
    expect(envElectronVersion).toEqual({ PATH: "/usr/bin", ELECTRON_RUN_AS_NODE: "1" });
  });
});

describe("System Doctor & Runtime Install HTTP routes", () => {
  async function startHostFixture() {
    const home = makeTempDir("ramulus-doctor-http-");
    const host = createHost(
      {
        home,
        dataDir: join(home, "host"),
        personalDir: join(home, "personal"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Doctor Test Host",
      },
      {
        adapters: [createControlledAdapter("codex")],
        probeOnStart: false,
        env: { PATH: "", HOME: home },
        routes: [{ kind: "lan", origin: "https://host.invalid" }],
        runtimeManagerOptions: {
          bundledRuntimesDir: null,
          installer: async ({ runtimeId, stagingDir }) => {
            const bin = writeFakeBinary(stagingDir, runtimeId, "2.5.0");
            return { binaryPath: bin };
          },
        },
      },
    );
    cleanups.push(() => host.close());

    const app = createApp(host);
    const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
    server.listen(0, "127.0.0.1");
    cleanups.push(async () => {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    });
    await once(server, "listening");
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    const origin = `http://127.0.0.1:${addr.port}`;
    const operatorHeaders = {
      authorization: `Ramulus-Host ${host.token}`,
      "content-type": "application/json",
    };
    return { home, host, app, origin, operatorHeaders };
  }

  it("resolves registered tools without running PATH executables or exposing paths", async () => {
    const home = makeTempDir("native-cli-");
    const dir = join(home, "bin");
    const sdk = join(home, "custom-sdk");
    mkdirSync(dir);
    const marker = join(home, "executed");
    const gh = join(dir, "gh");
    writeFileSync(gh, `#!/bin/sh\n: > "${marker}"\n`, { mode: 0o755 });
    mkdirSync(join(sdk, "platform-tools"), { recursive: true });
    writeFileSync(join(sdk, "platform-tools", "adb"), "", { mode: 0o755 });
    const report = await inspectNativeCli(
      { HOME: home, PATH: dir, ANDROID_HOME: sdk },
      [{ name: "release", nativeTools: ["gh"] }],
      "linux",
    );
    expect(report.tools).toEqual([
      { id: "gh", status: "found", skills: ["release"] },
      { id: "android", status: "missing", skills: [] },
      { id: "adb", status: "sdk", skills: [] },
      { id: "emulator", status: "missing", skills: [] },
      { id: "simctl", status: "unsupported", skills: [] },
      { id: "devicectl", status: "unsupported", skills: [] },
      { id: "axe", status: "unsupported", skills: [] },
    ]);
    expect(existsSync(marker)).toBe(false);
    expect(JSON.stringify(report)).not.toContain(home);
  });

  it("limits native CLI inspection to operators and maps Skill declarations", async () => {
    // Read this checkout's declarations even when launched from an installed Host.
    vi.stubEnv("RAMULUS_BUILTINS_DIR", undefined);
    cleanups.push(() => {
      vi.unstubAllEnvs();
    });
    const { origin, operatorHeaders } = await startHostFixture();
    const url = origin + SystemDoctorRoutes.nativeCli;
    expect((await fetch(url)).status).toBe(403);
    const response = await fetch(url, { headers: operatorHeaders });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const report = NativeCliReport.parse(await response.json());
    for (const route of Object.values(NativeRoutes)) {
      const options = route === NativeRoutes.inventory ? {} : { method: "POST", body: "{}" };
      expect((await fetch(origin + route, options)).status).toBe(403);
      if (route !== NativeRoutes.inventory)
        expect((await fetch(origin + route, { ...options, headers: operatorHeaders })).status).toBe(400);
    }
    expect(report.tools.find((tool) => tool.id === "gh")?.skills).toEqual(
      expect.arrayContaining(["ramulus-native-cli", "ramulus-worktree"]),
    );
  });

  it("serves GET /api/system/doctor and POST /api/system/runtime/install to local operators and rejects non-operators with 403", async () => {
    const { host, origin, operatorHeaders } = await startHostFixture();

    // 1. Operator can read GET /api/system/doctor
    const docRes = await fetch(origin + SystemDoctorRoutes.doctor, { headers: operatorHeaders });
    expect(docRes.status).toBe(200);
    const doctor = SystemDoctorReport.parse(await docRes.json());
    expect(doctor.runtimes).toHaveLength(5);
    expect(doctor.runtimes.find((r) => r.id === "rg")?.status).toBe("missing");

    // 2. Operator validates invalid payload -> 400
    const badRes = await fetch(origin + SystemDoctorRoutes.installRuntime, {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ runtimeId: "not-a-runtime" }),
    });
    expect(badRes.status).toBe(400);

    // 3. Operator installs managed runtime via POST /api/system/runtime/install
    const installRes = await fetch(origin + SystemDoctorRoutes.installRuntime, {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ runtimeId: "rg", mirror: "official" }),
    });
    expect(installRes.status).toBe(200);
    const installBody = RuntimeInstallResult.parse(await installRes.json());
    expect(installBody.ok).toBe(true);
    expect(installBody.runtime.id).toBe("rg");
    expect(installBody.runtime.source).toBe("managed");
    expect(installBody.runtime.status).toBe("ready");
    expect(installBody.runtime.version).toBe("2.5.0");

    // Subsequent doctor call sees `rg` as ready
    const docAfterRes = await fetch(`${origin}${SystemDoctorRoutes.doctor}?fresh=1`, { headers: operatorHeaders });
    expect(docAfterRes.status).toBe(200);
    const doctorAfter = SystemDoctorReport.parse(await docAfterRes.json());
    expect(doctorAfter.runtimes.find((r) => r.id === "rg")?.status).toBe("ready");

    // 4. Non-operator rejections (403):
    // 4a. Unauthenticated
    expect((await fetch(origin + SystemDoctorRoutes.doctor)).status).toBe(403);
    expect(
      (
        await fetch(origin + SystemDoctorRoutes.installRuntime, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ runtimeId: "bun" }),
        })
      ).status,
    ).toBe(403);

    // 4b. Bearer token (non-management scheme)
    expect(
      (
        await fetch(origin + SystemDoctorRoutes.doctor, {
          headers: { authorization: `Bearer ${host.token}` },
        })
      ).status,
    ).toBe(403);

    // 4c. Paired remote device grant (even with all capabilities)
    const wsId = host.repo.workspaces()[0]?.id;
    if (!wsId) throw new Error("Expected default workspace");
    const invite = host.devices.issue({
      scope: "full",
      workspaceIds: [],
      capabilities: ["read", "operate", "computer", "admin", "dispatch"],
      relay: false,
    });
    const deviceToken = await redeemDevice(host.devices, invite, "Phone");
    const deviceHeaders = {
      authorization: `Ramulus-Device ${deviceToken}`,
      "x-ramulus-host": host.hostId,
      "x-ramulus-epoch": host.identity.identity.dataEpoch,
      "content-type": "application/json",
    };
    expect((await fetch(origin + SystemDoctorRoutes.doctor, { headers: deviceHeaders })).status).toBe(403);
    expect(
      (
        await fetch(origin + SystemDoctorRoutes.installRuntime, {
          method: "POST",
          headers: deviceHeaders,
          body: JSON.stringify({ runtimeId: "bun" }),
        })
      ).status,
    ).toBe(403);

    // 4c-2. CLI PATH endpoints are also operator-only (rejected for paired devices & agents)
    expect((await fetch(origin + SystemDoctorRoutes.cliStatus, { headers: deviceHeaders })).status).toBe(403);
    expect(
      (
        await fetch(origin + SystemDoctorRoutes.cliInstall, {
          method: "POST",
          headers: deviceHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(origin + SystemDoctorRoutes.cliStatus, {
          headers: { authorization: "Ramulus-Agent aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        })
      ).status,
    ).toBe(403);

    // 4d. Agent-scoped token is also rejected with 403
    expect(
      (
        await fetch(origin + SystemDoctorRoutes.doctor, {
          headers: { authorization: "Ramulus-Agent aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        })
      ).status,
    ).toBe(403);

    // 4e. Relay surface rejects even Ramulus-Host operator header with 403
    const relayApp = createApp(host, { relay: true });
    const relayRes = await relayApp.request(SystemDoctorRoutes.doctor, {
      headers: { authorization: `Ramulus-Host ${host.token}` },
    });
    expect(relayRes.status).toBe(403);
  }, 15_000);

  it("evicts broken managed runtime shims so child processes cleanly fall back to a healthy system binary", async () => {
    const root = makeTempDir("ramulus-rt-unhealthy-managed-");
    const runtimesDir = join(root, "runtimes");
    const systemDir = join(root, "sysbin");
    const managedBun = writeFakeBinary(join(runtimesDir, "bun"), "bun", "broken", 1);
    const systemBun = writeFakeBinary(systemDir, "bun", "1.4.2-system", 0);

    const mgr = new RuntimeManager({
      runtimesDir,
      bundledRuntimesDir: null,
      env: { PATH: systemDir },
    });
    const ext = process.platform === "win32" ? ".cmd" : "";
    // Before probing, syncShims staged a shim pointing to the managed binary.
    expect(existsSync(join(mgr.managedBinDir, `bun${ext}`))).toBe(true);

    // Probing discovers the managed copy fails and falls back to the healthy system binary,
    // immediately clearing the broken managed shim from `<runtimesDir>/bin/`.
    const entry = await mgr.inspect("bun", { fresh: true });
    expect(entry.status).toBe("ready");
    expect(entry.source).toBe("system");
    expect(entry.path).toBe(systemBun);
    expect(entry.version).toBe("1.4.2-system");
    expect(existsSync(join(mgr.managedBinDir, `bun${ext}`))).toBe(false);
    expect(mgr.getManagedBinaryPath("bun")).toBeNull();
    expect(existsSync(managedBun)).toBe(true);
  });

  it("does not emit an install_cli action when ramulus is shadowed earlier on PATH", async () => {
    const root = makeTempDir("ramulus-doctor-shadow-");
    const runtimesDir = join(root, "runtimes");
    const dataDir = join(root, "data");
    mkdirSync(dataDir, { recursive: true });
    const mgr = new RuntimeManager({ runtimesDir, bundledRuntimesDir: null, env: { PATH: "" } });
    const report = await buildDoctorReport({
      runtimeManager: mgr,
      dataDir,
      vaultSecurityLevel: "os_keychain",
      cliStatus: {
        installDir: "/Users/test/.local/bin",
        installDirOnPath: true,
        pathHint: 'export PATH="$HOME/.local/bin:$PATH"',
        ramulus: {
          command: "ramulus",
          status: "shadowed",
          targetPath: "/Users/test/.local/bin/ramulus",
          resolvedPath: "/usr/local/bin/ramulus",
          sourcePath: "/Applications/Ramulus.app/Contents/Resources/cli/main.mjs",
          managedByRamulus: true,
          onPath: true,
          version: null,
          detail: "Shadowed by /usr/local/bin/ramulus earlier on PATH",
        },
        computer: {
          command: "ramulus-computer",
          status: "installed",
          targetPath: "/Users/test/.local/bin/ramulus-computer",
          resolvedPath: "/Users/test/.local/bin/ramulus-computer",
          sourcePath: "/Applications/Ramulus.app/Contents/Resources/bin/ramulus-computer",
          managedByRamulus: true,
          onPath: true,
          version: null,
          detail: null,
        },
        builtins: { skills: 12, profiles: 5, suites: 3, topics: 8, dir: null },
      },
    });
    const cliCheck = report.checks.find((c) => c.id === "cli.ramulus");
    expect(cliCheck?.code).toBe("cli_shadowed");
    expect(cliCheck?.status).toBe("warn");
    expect(cliCheck?.action).toBeNull();
  });

  it("auto-reconciles outdated managed CLI shims on Host startup when enabled", () => {
    const root = makeTempDir("ramulus-host-auto-reconcile-");
    const home = join(root, "home");
    const dataDir = join(root, "data");
    const installDir = join(home, ".local", "bin");
    mkdirSync(installDir, { recursive: true });
    writeFileSync(
      join(installDir, "ramulus"),
      "#!/bin/sh\n# ramulus-managed-cli-shim\nexec '/opt/homebrew/Cellar/node/24.1.0/bin/node' '/deleted/cli/main.mjs' \"$@\"\n",
    );
    chmodSync(join(installDir, "ramulus"), 0o755);

    const host = createHost(
      {
        home: join(home, ".ramulus"),
        dataDir,
        personalDir: join(root, "personal"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "AutoReconcileHost",
      },
      {
        adapters: [createControlledAdapter("claude")],
        probeOnStart: false,
        nativeSyncHome: home,
        cliInstallDir: installDir,
        autoReconcileCli: true,
        env: { HOME: home, PATH: `${installDir}:/usr/bin:/bin` },
      },
    );
    cleanups.push(() => host.close());

    const cliStatus = host.getCliInstallStatus(true);
    expect(cliStatus.ramulus.status).toBe("installed");
    expect(readFileSync(join(installDir, "ramulus"), "utf8")).not.toContain("/deleted/cli/main.mjs");
  });

  it("keeps each live Host's Computer shim intact when the other channel starts and uninstalls", async () => {
    type Channel = "stable" | "nightly";
    const commandFor = (channel: Channel) => (channel === "nightly" ? "ramulus-computer-nightly" : "ramulus-computer");
    const appNameFor = (channel: Channel) => (channel === "nightly" ? "Ramulus Nightly.app" : "Ramulus.app");

    for (const order of [
      ["stable", "nightly"],
      ["nightly", "stable"],
    ] as const) {
      const root = makeTempDir(`ramulus-host-channel-shims-${order.join("-")}-`);
      const home = join(root, "home");
      const installDir = join(root, "shared-bin");
      mkdirSync(installDir, { recursive: true });

      const createChannelHost = (channel: Channel) => {
        const productHome = join(home, channel === "nightly" ? ".ramulus-nightly" : ".ramulus");
        const dataDir = join(productHome, "host");
        const personalDir = join(root, channel, "personal");
        const resources = join(root, appNameFor(channel), "Contents", "Resources");
        const computerBin = join(
          resources,
          "bin",
          process.platform === "win32" ? "ramulus-computer.exe" : "ramulus-computer",
        );
        mkdirSync(join(resources, "bin"), { recursive: true });
        if (process.platform === "win32") {
          writeFileSync(computerBin, `${channel} binary\n`);
        } else {
          writeFileSync(computerBin, `#!/bin/sh\nprintf '%s\\n' '${channel}'\n`, { mode: 0o755 });
          chmodSync(computerBin, 0o755);
        }
        const host = createHost(
          {
            home: productHome,
            dataDir,
            personalDir,
            host: "127.0.0.1",
            port: 0,
            webDist: null,
            hostName: `${channel}Host`,
            distribution: channel === "nightly" ? "nightly" : "stable",
          },
          {
            adapters: [createControlledAdapter("claude")],
            probeOnStart: false,
            nativeSyncHome: home,
            cliInstallDir: installDir,
            autoReconcileCli: true,
            env: {
              HOME: home,
              PATH: [installDir, "/usr/bin", "/bin"].join(delimiter),
              RAMULUS_COMPUTER_BIN: computerBin,
            },
          },
        );
        cleanups.push(() => host.close());
        return { host, computerBin };
      };

      const firstChannel = order[0];
      const secondChannel = order[1];
      const first = createChannelHost(firstChannel);
      expect(first.host.cliInstallOptions().distribution).toBe(firstChannel === "nightly" ? "nightly" : "stable");
      const firstInstall = first.host.installCliToPath();
      expect(firstInstall.status.computer.command).toBe(commandFor(firstChannel));
      const firstTarget = firstInstall.status.computer.targetPath;
      if (process.platform === "win32") {
        expect(readFileSync(firstTarget, "utf8")).toContain(first.computerBin);
      } else {
        expect(readlinkSync(firstTarget)).toBe(first.computerBin);
      }

      const second = createChannelHost(secondChannel);
      expect(second.host.cliInstallOptions().distribution).toBe(secondChannel === "nightly" ? "nightly" : "stable");
      if (process.platform === "win32") {
        expect(readFileSync(firstTarget, "utf8")).toContain(first.computerBin);
      } else {
        expect(readlinkSync(firstTarget)).toBe(first.computerBin);
      }
      const secondInstall = second.host.installCliToPath();
      expect(secondInstall.status.computer.command).toBe(commandFor(secondChannel));
      if (process.platform === "win32") {
        expect(readFileSync(secondInstall.status.computer.targetPath, "utf8")).toContain(second.computerBin);
      } else {
        expect(readlinkSync(secondInstall.status.computer.targetPath)).toBe(second.computerBin);
      }

      second.host.uninstallCliFromPath();
      expect(existsSync(secondInstall.status.computer.targetPath)).toBe(false);
      expect(first.host.getCliInstallStatus(true).computer.status).toBe("installed");
      if (process.platform === "win32") {
        expect(readFileSync(firstTarget, "utf8")).toContain(first.computerBin);
      } else {
        expect(readlinkSync(firstTarget)).toBe(first.computerBin);
      }
      first.host.uninstallCliFromPath();
    }
  });
});
