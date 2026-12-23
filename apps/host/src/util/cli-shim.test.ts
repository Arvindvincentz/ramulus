import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectHardcodedNodeShim, ensureHostCliShim, isElectronAsNode, renderHostCliShim } from "./cli-shim.ts";

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length) {
    const dir = cleanup.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("cli-shim", () => {
  it("detects Electron-as-Node from process.versions.electron or env.ELECTRON_RUN_AS_NODE", () => {
    expect(isElectronAsNode({}, {} as NodeJS.ProcessVersions)).toBe(false);
    expect(isElectronAsNode({ ELECTRON_RUN_AS_NODE: "0" }, {} as NodeJS.ProcessVersions)).toBe(false);
    expect(isElectronAsNode({ ELECTRON_RUN_AS_NODE: "1" }, {} as NodeJS.ProcessVersions)).toBe(true);
    expect(isElectronAsNode({}, { electron: "35.0.0" } as unknown as NodeJS.ProcessVersions)).toBe(true);
  });

  it("renders dynamic POSIX shims without hardcoding versioned Node paths", () => {
    const direct = renderHostCliShim({
      nodeBin: "/opt/homebrew/Cellar/node/24.1.0/bin/node",
      cliEntry: "/opt/ramulus/cli/main.mjs",
      platform: "darwin",
      electronAsNode: false,
    });
    expect(direct.filename).toBe("ramulus");
    expect(direct.content).toContain("command -v node");
    expect(direct.content).toContain("RAMULUS_NODE_BIN");
    expect(direct.content).toContain("'/opt/homebrew/bin/node'");
    expect(direct.content).not.toContain("/Cellar/node/24.1.0");
    expect(direct.content).not.toContain("ELECTRON_RUN_AS_NODE=1");

    const electron = renderHostCliShim({
      nodeBin: "/Applications/Ramulus.app/Contents/MacOS/Ramulus",
      cliEntry: "/Applications/Ramulus.app/Contents/Resources/cli/main.mjs",
      platform: "darwin",
      electronAsNode: true,
    });
    expect(electron.filename).toBe("ramulus");
    expect(electron.content).toContain(
      `ELECTRON_RUN_AS_NODE=1 RAMULUS_DISTRIBUTION='stable' exec '/Applications/Ramulus.app/Contents/MacOS/Ramulus' "$_ramulus_cli" "$@"`,
    );
    expect(electron.content).toContain("command -v node");
  });

  it("renders dynamic Windows .cmd shims without hardcoding versioned Node paths", () => {
    const direct = renderHostCliShim({
      nodeBin: "C:\\Users\\demo\\AppData\\Local\\pnpm\\nodejs\\24.21.0\\node.exe",
      cliEntry: "C:\\Users\\demo\\ramulus\\cli\\main.mjs",
      platform: "win32",
      electronAsNode: false,
    });
    expect(direct.filename).toBe("ramulus.cmd");
    expect(direct.content).toContain("for %%I in (node.exe)");
    expect(direct.content).toContain("RAMULUS_NODE_BIN");
    expect(direct.content).not.toContain("24.21.0");
    expect(direct.content).not.toContain("ELECTRON_RUN_AS_NODE=1");

    const electron = renderHostCliShim({
      nodeBin: "C:\\Program Files\\Ramulus\\Ramulus.exe",
      cliEntry: "C:\\Program Files\\Ramulus\\resources\\cli\\main.mjs",
      platform: "win32",
      electronAsNode: true,
    });
    expect(electron.filename).toBe("ramulus.cmd");
    expect(electron.content).toContain('set "ELECTRON_RUN_AS_NODE=1"');
    expect(electron.content).toContain('"C:\\Program Files\\Ramulus\\Ramulus.exe" "%RAMULUS_CLI%" %*');
    expect(electron.content).toContain("for %%I in (node.exe)");
  });

  it("quotes Windows Node fallback candidates and keeps literal percent and exclamation marks", () => {
    for (const electronAsNode of [false, true]) {
      const shim = renderHostCliShim({
        nodeBin: "C:\\Program Files\\Ramulus!\\Ramulus.exe",
        cliEntry: "C:\\100%\\%demo%\\cli\\main.mjs",
        platform: "win32",
        electronAsNode,
        distribution: "stable",
      });
      expect(shim.content).toContain('if exist "%%~P"');
      expect(shim.content).toContain("setlocal DisableDelayedExpansion");
      expect(shim.content).toContain('set "RAMULUS_CLI=C:\\100%%\\%%demo%%\\cli\\main.mjs"');
    }
  });

  it.runIf(process.platform === "win32")(
    "starts the Windows CLI from a spaced ProgramFiles fallback without Node on PATH",
    () => {
      const root = mkdtempSync(join(tmpdir(), "cli shim "));
      cleanup.push(root);
      const programFiles = join(root, "Program Files");
      mkdirSync(join(programFiles, "nodejs"), { recursive: true });
      copyFileSync(process.execPath, join(programFiles, "nodejs", "node.exe"));
      const cliEntry = join(root, "100% !demo! %demo%.cjs");
      writeFileSync(cliEntry, "console.log(JSON.stringify(process.argv.slice(2)))");
      const dir = ensureHostCliShim(root, { cliEntry, distribution: "stable", electronAsNode: false });
      const env = { SystemRoot: process.env.SystemRoot, PATH: dir, ProgramFiles: programFiles, demo: "wrong" };
      const result = execFileSync(
        join(process.env.SystemRoot!, "System32", "cmd.exe"),
        ["/d", "/v:on", "/c", "ramulus.cmd", "hello world"],
        { cwd: dir, env, encoding: "utf8", windowsHide: true, timeout: 5000 },
      );
      expect(JSON.parse(result)).toEqual(["hello world"]);
    },
  );

  it("names Nightly shims separately and stamps their distribution", () => {
    const posix = renderHostCliShim({
      cliEntry: "/opt/ramulus/cli/main.mjs",
      platform: "linux",
      electronAsNode: false,
      distribution: "nightly",
    });
    expect(posix.filename).toBe("ramulus-nightly");
    expect(posix.content).toContain("RAMULUS_DISTRIBUTION='nightly'");

    const mac = renderHostCliShim({
      cliEntry: "/Applications/Ramulus Nightly.app/Contents/Resources/cli/main.mjs",
      platform: "darwin",
      electronAsNode: false,
      distribution: "nightly",
    });
    expect(mac.content).toContain("exec '/Applications/Ramulus Nightly.app/Contents/MacOS/Ramulus Nightly'");

    const windows = renderHostCliShim({
      cliEntry: "C:\\Ramulus Nightly\\cli\\main.mjs",
      platform: "win32",
      electronAsNode: false,
      distribution: "nightly",
    });
    expect(windows.filename).toBe("ramulus-nightly.cmd");
    expect(windows.content).toContain('set "RAMULUS_DISTRIBUTION=nightly"');
  });

  it("escapes single quotes safely in POSIX paths", () => {
    const shim = renderHostCliShim({
      nodeBin: "/Users/o'connor/Ramulus",
      cliEntry: "/Users/o'connor/cli/main.mjs",
      platform: "linux",
      electronAsNode: true,
    });
    expect(shim.content).toContain("'/Users/o'\\''connor/Ramulus'");
    expect(shim.content).toContain("'/Users/o'\\''connor/cli/main.mjs'");
  });

  it("detects legacy hardcoded-Node shims vs dynamic shims", () => {
    expect(
      detectHardcodedNodeShim(
        "#!/bin/sh\n# ramulus-managed-cli-shim\nexec '/opt/homebrew/Cellar/node/24.1.0/bin/node' '/app/cli/main.mjs' \"$@\"\n",
      ),
    ).toEqual({
      hardcoded: true,
      nodePath: "/opt/homebrew/Cellar/node/24.1.0/bin/node",
      versioned: true,
    });

    expect(
      detectHardcodedNodeShim(
        "#!/bin/sh\n# ramulus-managed-cli-shim\nexec '/Users/a/Library/pnpm/nodejs/24.21.0/bin/node' '/app/cli/main.mjs' \"$@\"\n",
      ),
    ).toEqual({
      hardcoded: true,
      nodePath: "/Users/a/Library/pnpm/nodejs/24.21.0/bin/node",
      versioned: true,
    });

    const dynamic = renderHostCliShim({
      cliEntry: "/app/cli/main.mjs",
      platform: "darwin",
      electronAsNode: false,
    });
    expect(detectHardcodedNodeShim(dynamic.content)).toEqual({
      hardcoded: false,
      nodePath: null,
      versioned: false,
    });
  });

  it("survives Node version upgrades and broken old Cellar binaries by resolving live node from PATH", () => {
    if (process.platform === "win32") return;
    const dir = mkdtempSync(join(tmpdir(), "ramulus-cli-upgrade-"));
    cleanup.push(dir);
    const entry = join(dir, "mock-cli.mjs");
    writeFileSync(
      entry,
      "process.stdout.write(JSON.stringify({ execPath: process.execPath, args: process.argv.slice(2) }));\n",
      "utf8",
    );

    // Simulate an old Homebrew Cellar Node path whose dylibs broke after `brew upgrade`
    const oldCellarBin = join(dir, "Cellar", "node", "24.1.0", "bin");
    mkdirSync(oldCellarBin, { recursive: true });
    const brokenOldNode = join(oldCellarBin, "node");
    writeFileSync(
      brokenOldNode,
      "#!/bin/sh\necho 'dyld: Library not loaded: libicui18n.77.dylib' >&2\nexit 134\n",
      "utf8",
    );
    chmodSync(brokenOldNode, 0o755);

    // Put the upgraded working Node on PATH
    const liveBinDir = join(dir, "live-bin");
    mkdirSync(liveBinDir, { recursive: true });
    symlinkSync(process.execPath, join(liveBinDir, "node"));

    const binDir = ensureHostCliShim(dir, {
      nodeBin: brokenOldNode,
      cliEntry: entry,
      electronAsNode: false,
    });
    const shimPath = join(binDir, "ramulus");
    expect(statSync(shimPath).mode & 0o111).toBeGreaterThan(0);

    // Even while brokenOldNode exists on disk (returning exit 134), shim uses live node from PATH!
    const out = execFileSync(shimPath, ["status", "--json", "hello world"], {
      encoding: "utf8",
      env: { PATH: `${liveBinDir}:/usr/bin:/bin`, HOME: dir },
    });
    expect(JSON.parse(out)).toEqual({
      execPath: process.execPath,
      args: ["status", "--json", "hello world"],
    });

    // And removing brokenOldNode completely still succeeds!
    rmSync(brokenOldNode, { force: true });
    const outAfterDelete = execFileSync(shimPath, ["ping"], {
      encoding: "utf8",
      env: { PATH: `${liveBinDir}:/usr/bin:/bin`, HOME: dir },
    });
    expect(JSON.parse(outAfterDelete)).toEqual({
      execPath: process.execPath,
      args: ["ping"],
    });

    // Explicit RAMULUS_NODE_BIN override works even with empty PATH
    const outOverride = execFileSync(shimPath, ["via-env"], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", HOME: dir, RAMULUS_NODE_BIN: process.execPath },
    });
    expect(JSON.parse(outOverride)).toEqual({
      execPath: process.execPath,
      args: ["via-env"],
    });
  }, 15_000);

  it("writes a working executable shim for Electron-as-Node and prints clear guidance when no runtime exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-cli-shim-"));
    cleanup.push(dir);
    const entry = join(dir, "mock-cli.mjs");
    writeFileSync(
      entry,
      "process.stdout.write(JSON.stringify({ runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, args: process.argv.slice(2) }));\n",
      "utf8",
    );

    const binDir = ensureHostCliShim(dir, {
      nodeBin: process.execPath,
      cliEntry: entry,
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
    const shimPath = join(binDir, process.platform === "win32" ? "ramulus.cmd" : "ramulus");

    const out = execFileSync(shimPath, ["status", "--json", "hello world"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "" },
    });
    expect(JSON.parse(out)).toEqual({
      runAsNode: "1",
      args: ["status", "--json", "hello world"],
    });

    // Re-generate without Electron-as-Node and verify clean direct invocation without ELECTRON_RUN_AS_NODE
    ensureHostCliShim(dir, {
      nodeBin: process.execPath,
      cliEntry: entry,
      electronAsNode: false,
    });
    const outDirect = execFileSync(shimPath, ["ping"], {
      encoding: "utf8",
      env: { PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}` },
    });
    expect(JSON.parse(outDirect)).toEqual({
      runAsNode: null,
      args: ["ping"],
    });

    if (process.platform !== "win32") {
      // Missing runtime prints clear actionable recovery message and exits 127
      const missingDir = mkdtempSync(join(tmpdir(), "ramulus-cli-missing-"));
      cleanup.push(missingDir);
      const missingShimDir = ensureHostCliShim(missingDir, {
        nodeBin: "/opt/homebrew/Cellar/node/24.1.0/bin/node",
        cliEntry: entry,
        electronAsNode: false,
      });
      const res = spawnSync(join(missingShimDir, "ramulus"), ["status"], {
        encoding: "utf8",
        // Keep only non-node minimal PATH (if system has no /usr/bin/node)
        env: { PATH: "/nonexistent", HOME: missingDir },
      });
      if (res.status !== 0) {
        expect(res.status).toBe(127);
        expect(res.stderr).toContain("RAMULUS_NODE_BIN");
      }
    }
  }, 15_000);

  it("writes Windows ramulus.cmd cleanly even when targeting win32 from any host", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-cli-shim-win-"));
    cleanup.push(dir);
    const binDir = ensureHostCliShim(dir, {
      nodeBin: "C:\\Ramulus\\Ramulus.exe",
      cliEntry: "C:\\Ramulus\\resources\\cli\\main.mjs",
      platform: "win32",
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
    const cmdContent = readFileSync(join(binDir, "ramulus.cmd"), "utf8");
    expect(cmdContent).toContain("@echo off");
    expect(cmdContent).toContain('set "ELECTRON_RUN_AS_NODE=1"');
    expect(cmdContent).toContain('"C:\\Ramulus\\Ramulus.exe" "%RAMULUS_CLI%" %*');
  });

  it("forwards RAMULUS_BUILTINS_DIR into POSIX and Windows CLI shims when configured", () => {
    const posix = renderHostCliShim({
      nodeBin: "/Applications/Ramulus.app/Contents/MacOS/Ramulus",
      cliEntry: "/Applications/Ramulus.app/Contents/Resources/cli/main.mjs",
      platform: "darwin",
      electronAsNode: true,
      builtinsDir: "/Applications/Ramulus.app/Contents/Resources/builtins",
    });
    expect(posix.content).toContain("RAMULUS_BUILTINS_DIR='/Applications/Ramulus.app/Contents/Resources/builtins'");

    const win = renderHostCliShim({
      nodeBin: "C:\\Ramulus\\Ramulus.exe",
      cliEntry: "C:\\Ramulus\\resources\\cli\\main.mjs",
      platform: "win32",
      electronAsNode: true,
      builtinsDir: "C:\\Ramulus\\resources\\builtins",
    });
    expect(win.content).toContain('set "RAMULUS_BUILTINS_DIR=C:\\Ramulus\\resources\\builtins"');
  });
});
