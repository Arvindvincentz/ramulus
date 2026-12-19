import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  executableCandidates,
  resolveExecutable,
  resolveSupervisorEntryPath,
  resolveSupervisorRuntime,
} from "./client.ts";
import { parseSupervisorHomeFromArgs } from "./diagnostics.ts";
import { localConfig, stripEphemeralDesktopEnv } from "./private-state.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("supervisor runtime", () => {
  it("keeps the shell PATH for tools while packaged Desktop uses its bundled Node", () => {
    const env = { PATH: makeTempDir("ramulus-path-") };
    const customNode = join(env.PATH, "node");
    writeFileSync(customNode, "old system runtime", { mode: 0o755 });
    const electron = join(env.PATH, "Ramulus");
    expect(resolveSupervisorRuntime(customNode, env, true, electron)).toEqual({ node: electron, electronAsNode: true });
    expect(resolveSupervisorRuntime(customNode, env, false, electron)).toEqual({
      node: customNode,
      electronAsNode: false,
    });
    expect(resolveSupervisorRuntime("missing-node", env, false, electron)).toEqual({
      node: electron,
      electronAsNode: true,
    });
  });
});

describe("resolveExecutable", () => {
  it("builds PATHEXT candidates on win32 when command has no extension", () => {
    expect(executableCandidates("node", "win32", ".EXE;.CMD;.BAT;.COM")).toEqual([
      "node.exe",
      "node.EXE",
      "node.cmd",
      "node.CMD",
      "node.bat",
      "node.BAT",
      "node.com",
      "node.COM",
      "node",
    ]);
    expect(executableCandidates("node.exe", "win32", ".EXE;.CMD")).toEqual(["node.exe"]);
    expect(executableCandidates("node", "darwin", ".EXE;.CMD")).toEqual(["node"]);
  });

  it("resolves win32 executables via PATHEXT across PATH entries and direct paths", () => {
    const root = makeTempDir("ramulus-resolve-exe-");
    const binA = join(root, "bin-a");
    const binB = join(root, "bin-b");
    mkdirSync(binA, { recursive: true });
    mkdirSync(binB, { recursive: true });
    // Create a directory named "node" to confirm directories are never matched as files.
    mkdirSync(join(binA, "node"), { recursive: true });
    // Put both POSIX shim "npm" and Windows "npm.cmd" in binA; win32 must prefer npm.cmd.
    writeFileSync(join(binA, "npm"), "#!/bin/sh\n");
    writeFileSync(join(binA, "npm.cmd"), "@echo off\r\n");
    // Put node.exe in binB.
    writeFileSync(join(binB, "node.exe"), "MZ");
    writeFileSync(join(binB, "custom.ps1"), "Write-Host ok");

    const pathEnv = `"${binA}";${binB}`;
    expect(resolveExecutable("node", pathEnv, { PATHEXT: ".EXE;.CMD;.BAT;.COM" }, { platform: "win32" })).toBe(
      join(binB, "node.exe"),
    );
    expect(resolveExecutable("npm", pathEnv, { PATHEXT: ".EXE;.CMD;.BAT;.COM" }, { platform: "win32" })).toBe(
      join(binA, "npm.cmd"),
    );
    // Respects custom PATHEXT override.
    expect(resolveExecutable("custom", pathEnv, { PATHEXT: ".PS1;.EXE" }, { platform: "win32" })).toBe(
      join(binB, "custom.ps1"),
    );
    expect(resolveExecutable("custom", pathEnv, { PATHEXT: ".EXE;.CMD" }, { platform: "win32" })).toBeNull();
    // Direct path without extension resolves via PATHEXT.
    expect(resolveExecutable(join(binB, "node"), undefined, { PATHEXT: ".EXE;.CMD" }, { platform: "win32" })).toBe(
      join(binB, "node.exe"),
    );
    // Direct path with explicit extension resolves directly.
    expect(resolveExecutable(join(binB, "node.exe"), undefined, { PATHEXT: ".EXE;.CMD" }, { platform: "win32" })).toBe(
      join(binB, "node.exe"),
    );
  });

  it("checks executable permission bit on POSIX platforms", () => {
    if (process.platform === "win32") return;
    const root = makeTempDir("ramulus-resolve-posix-");
    const nonExec = join(root, "plain");
    const execFile = join(root, "tool");
    writeFileSync(nonExec, "#!/bin/sh\n");
    chmodSync(nonExec, 0o644);
    writeFileSync(execFile, "#!/bin/sh\n");
    chmodSync(execFile, 0o755);

    expect(resolveExecutable("plain", root, {}, { platform: "darwin" })).toBeNull();
    expect(resolveExecutable("tool", root, {}, { platform: "darwin" })).toBe(execFile);
    expect(resolveExecutable(execFile, undefined, {}, { platform: "darwin" })).toBe(execFile);
  });
});

describe("resolveSupervisorEntryPath", () => {
  const norm = (p: string) => p.replaceAll("\\", "/").replace(/^[A-Za-z]:/, "");

  it("prefers un-asared sibling host/supervisor.mjs over app.asar and module resolution", () => {
    const existing = new Set([
      "/Applications/Ramulus.app/Contents/Resources/host/supervisor.mjs",
      "/Applications/Ramulus.app/Contents/Resources/app.asar/out/main/supervisor.js",
    ]);
    const resolved = resolveSupervisorEntryPath({
      hostEntry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs",
      fromUrl: pathToFileURL("/Applications/Ramulus.app/Contents/Resources/app.asar/out/main/index.js").href,
      exists: (p) => existing.has(norm(p)),
      resolveModule: () => {
        throw new Error("must not call import.meta.resolve when packaged supervisor exists");
      },
    });
    expect(norm(resolved)).toBe("/Applications/Ramulus.app/Contents/Resources/host/supervisor.mjs");
  });

  it("works from packaged CLI chunks without node_modules", () => {
    const existing = new Set(["/Applications/Ramulus.app/Contents/Resources/host/supervisor.mjs"]);
    const resolved = resolveSupervisorEntryPath({
      hostEntry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs",
      fromUrl: pathToFileURL("/Applications/Ramulus.app/Contents/Resources/cli/chunks/host-1234.mjs").href,
      exists: (p) => existing.has(norm(p)),
      resolveModule: () => {
        throw new Error("ERR_MODULE_NOT_FOUND");
      },
    });
    expect(norm(resolved)).toBe("/Applications/Ramulus.app/Contents/Resources/host/supervisor.mjs");
  });

  it("skips .asar supervisor when allowAsar is false and allows it when allowAsar is true", () => {
    const asarSup = "/Applications/Ramulus.app/Contents/Resources/app.asar/out/main/supervisor.js";
    const existing = new Set([asarSup]);
    const devFallback = "/repo/packages/host-service/src/supervisor.ts";

    expect(
      resolveSupervisorEntryPath({
        hostEntry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs",
        fromUrl: pathToFileURL("/Applications/Ramulus.app/Contents/Resources/app.asar/out/main/index.js").href,
        allowAsar: false,
        exists: (p) => existing.has(norm(p)),
        resolveModule: () => devFallback,
      }),
    ).toBe(devFallback);

    expect(
      norm(
        resolveSupervisorEntryPath({
          hostEntry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs",
          fromUrl: pathToFileURL("/Applications/Ramulus.app/Contents/Resources/app.asar/out/main/index.js").href,
          allowAsar: true,
          exists: (p) => existing.has(norm(p)),
          resolveModule: () => devFallback,
        }),
      ),
    ).toBe(asarSup);
  });

  it("parses supervisor home from supervisor.mjs command lines", () => {
    const cmd = 'node /Applications/Ramulus.app/Contents/Resources/host/supervisor.mjs {"home":"/tmp/ramulus-home"}';
    expect(parseSupervisorHomeFromArgs(cmd)).toBe("/tmp/ramulus-home");
  });
});

describe("ephemeral Desktop env helpers", () => {
  it("ties direct previews to their launcher without inferring ownership from a custom home or port", () => {
    const home = makeTempDir("ramulus-custom-home-");
    const env = { RAMULUS_HOME: home, RAMULUS_HOST_URL: "http://127.0.0.1:12345" };
    const preview = { ...env, RAMULUS_LOCAL_PREVIEW: "1" };
    const owner = (setup: NodeJS.ProcessEnv) => localConfig("main.mjs", setup).watchParentPid;
    expect(owner(env)).toBeUndefined();
    expect(owner(preview)).toBe(process.pid);
    expect(owner({ ...preview, RAMULUS_SUPERVISOR_WATCH_PARENT_PID: " 123 " })).toBe(123);
    expect(owner({ ...preview, RAMULUS_SUPERVISOR_WATCH_PARENT_PID: "0" })).toBeUndefined();
    expect(owner({ ...env, VITEST: "true" })).toBe(process.pid);
    expect(owner({ ...env, VITEST: "true", RAMULUS_SUPERVISOR_DETACH_IN_TEST: "1" })).toBeUndefined();
  });

  it("strips ephemeral Desktop process env vars while preserving durable service env", () => {
    const cleaned = stripEphemeralDesktopEnv({
      RAMULUS_HOME: "/tmp/home",
      SECURITYSESSIONID: "18c43",
      RAMULUS_DESKTOP_BROWSER_BRIDGE_URL: "http://127.0.0.1:49155",
      RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN: "stale-secret",
      RAMULUS_COMPUTER_OWNER_PID: "12345",
      RAMULUS_SUPERVISOR_WATCH_PARENT_PID: "12345",
      RAMULUS_COMPUTER_SOCKET: "/tmp/home/desktop/computer.sock",
    });
    expect(cleaned).toEqual({
      RAMULUS_HOME: "/tmp/home",
      SECURITYSESSIONID: "18c43",
      RAMULUS_COMPUTER_SOCKET: "/tmp/home/desktop/computer.sock",
    });
  });
});
