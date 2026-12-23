import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findNpm, findNpmAsync } from "../distribution/npm.ts";
import { createAgentAdapters } from "../index.ts";
import { detectInstalledExecutor, getNativeSyncSpec } from "../native-sync-spec.ts";
import { AGENT_MANIFESTS } from "../registry.ts";
import { detectToolchains } from "../software/recipes.ts";
import { runNativeInstall } from "../software/runner.ts";
import { fixtureEnv, startOptions } from "../testing/harness.ts";
import { binaryOverrideVar, findAgentBinary, findExecutableOnPath, prepareAgentSpawn, runCommand } from "./process.ts";
import {
  isWindowsLauncher,
  normalizeWindowsEnv,
  resolveLaunchCommand,
  windowsCandidates,
  windowsDirectories,
} from "./windows-launch.ts";

const nativeWindows = process.platform === "win32";
let dir: string;
const fixtures: string[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "Agent 工具 (x64) "));
});
afterEach(() => {
  vi.unstubAllGlobals();
  findAgentBinary.invalidateCache();
  for (const root of [dir, ...fixtures.splice(0)]) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

// Exercise the shared Windows branch with real local files and Node processes
// on other systems. Only the dedicated Windows test actually starts cmd.exe.
function windows() {
  if (!nativeWindows) vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
}

function npmShim(entry: string) {
  return [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    "",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    "  SET PATHEXT=%PATHEXT:;.JS;=;%",
    ")",
    "",
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${entry}" %*`,
    "",
  ].join("\r\n");
}

const special = ["", "a b", "中文", '"quoted"', "&", "|", "^", "<", ">", "!", "%PATH%", "a\nb", "trailing \\"];
describe("Windows CLI launch selection", () => {
  it.skipIf(nativeWindows)("skips a looping PATH entry during Native Sync detection", () => {
    const loop = join(dir, "loop");
    symlinkSync(loop, loop);
    const spec = getNativeSyncSpec("codex")!;
    const env = { HOME: dir, PATH: [loop, dir].join(delimiter) };
    expect(detectInstalledExecutor(spec, dir, env, { checkPath: true })).toBe(false);
    writeFileSync(join(dir, "codex"), "fixture");
    expect(detectInstalledExecutor(spec, dir, env, { checkPath: true })).toBe(true);
  });

  it("normalizes PATH, ignores relative search roots, and limits PATHEXT to runnable formats", () => {
    expect(windowsDirectories(['"C:\\Node"', "c:\\node", ".", "", "relative"])).toEqual(["C:\\Node"]);
    expect(windowsCandidates("tool", ".JS;.PS1;.CMD;.EXE")[0]).toBe("tool.exe");
    expect(windowsCandidates("tool", ".JS;.PS1")).not.toContain("tool.js");
    expect(windowsCandidates("tool.CmD")).toEqual(["tool.CmD"]);
    expect(
      normalizeWindowsEnv({
        Path: "a",
        PATH: "b",
        Home: "real",
        HOME: "isolated",
        gemini_api_key: "host",
        GEMINI_API_KEY: "",
      }),
    ).toEqual({ PATH: "b", HOME: "isolated", GEMINI_API_KEY: "" });
  });

  it("resolves every manifest command and npx/uvx without preferring a POSIX shim", async () => {
    windows();
    const env = { pAtH: `"${dir}"`, pAtHeXt: ".js;.CMD;.EXE" };
    for (const command of [...AGENT_MANIFESTS.map((m) => m.command), "npx", "uvx"]) {
      if (!command) continue;
      const path = join(dir, command);
      writeFileSync(path, "#!/bin/sh\nexit 1");
      writeFileSync(`${path}.cmd`, "@echo off\r\n");
      expect(await findExecutableOnPath(command, [env.pAtH], env)).toBe(`${path}.cmd`);
      expect(await findExecutableOnPath(`"${path}"`, [], env)).toBe(`${path}.cmd`);
      writeFileSync(`${path}.exe`, "fixture");
      expect(await findExecutableOnPath(path, [], env)).toBe(`${path}.exe`);
      expect(await findExecutableOnPath(`${path}.cmd`, [], env)).toBe(`${path}.cmd`);
    }
  });

  it("honors PATH order, explicit override fences, broken shims, AppData and package managers", async () => {
    windows();
    const bin = join(dir, "npm");
    mkdirSync(bin);
    writeFileSync(join(dir, "pi"), "#!/bin/sh\nexit 1");
    writeFileSync(join(dir, "pi.cmd"), npmShim("missing.js"));
    writeFileSync(join(bin, "pi.cmd"), "@echo off");
    const env = { pAtH: dir, AppData: dir };
    expect((await findAgentBinary("pi", "pi", env))?.path).toBe(join(bin, "pi.cmd"));
    expect(await findAgentBinary("pi", "pi", env, undefined, join(dir, "missing"))).toBeNull();
    writeFileSync(join(dir, "pi.bat"), "@echo off");
    findAgentBinary.invalidateCache();
    expect((await findAgentBinary("pi", "pi", env))?.path).toBe(join(dir, "pi.bat"));
    for (const tool of ["npm", "pnpm", "yarn", "bun"]) {
      if (tool !== "npm") writeFileSync(join(dir, tool), "#!/bin/sh");
      writeFileSync(join(dir, `${tool}.cmd`), "@echo off");
    }
    const options = { platform: "win32" as const, execPath: join(dir, "app", "ramulus.exe") };
    expect((await findNpmAsync(env, options))?.binary).toBe(join(dir, "npm.cmd"));
    expect(findNpm(env, options)?.binary).toBe(join(dir, "npm.cmd"));
    expect(await detectToolchains(env)).toMatchObject({
      npm: join(dir, "npm.cmd"),
      pnpm: join(dir, "pnpm.cmd"),
      bun: join(dir, "bun.cmd"),
      yarn: join(dir, "yarn.cmd"),
    });
  });

  it("passes hostile argv unchanged through cmd-only, POSIX-only, Node shebang and explicit JS launchers exactly once", async () => {
    windows();
    const entry = join(dir, "node_modules", "cli", "run here.cjs");
    mkdirSync(join(dir, "node_modules", "cli"), { recursive: true });
    const body =
      'process.getBuiltinModule("node:fs").appendFileSync("runs","1"); console.log(JSON.stringify(process.argv.slice(2)));process.exitCode=7;';
    writeFileSync(entry, body);
    const cmd = join(dir, "test.CmD");
    writeFileSync(cmd, npmShim("node_modules\\cli\\run here.cjs"));
    const sh = join(dir, "tool");
    writeFileSync(sh, '#!/bin/sh\nexec node "$basedir/node_modules/cli/run here.cjs" "$@"\n');
    const shebang = join(dir, "node-script");
    writeFileSync(shebang, `#!/usr/bin/env node\n${body}`);
    const env = { PATH: "", SystemRoot: process.env.SystemRoot };
    for (const binary of [cmd, sh, entry, shebang]) {
      expect(isWindowsLauncher(binary)).toBe(true);
      expect(prepareAgentSpawn(binary, special, env)).toMatchObject({
        binary: process.execPath,
        windowsVerbatimArguments: false,
      });
      const result = await runCommand(binary, special, { env, cwd: dir });
      expect(result.code, result.failure ?? result.stderr).toBe(7);
      expect(JSON.parse(result.stdout)).toEqual(special);
    }
    expect(readFileSync(join(dir, "runs"), "utf8")).toBe("1111");
  });

  it("runs a global install through npm once and stops on an ambiguous wrapper failure", async () => {
    windows();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    const runs = join(dir, "install.jsonl");
    for (const name of ["npm", "pnpm"]) {
      writeFileSync(join(dir, name), "#!/bin/sh");
      writeFileSync(join(dir, `${name}.cmd`), npmShim("pm.cjs"));
    }
    writeFileSync(
      join(dir, "pm.cjs"),
      'require("node:fs").appendFileSync(process.env.RUNS,JSON.stringify(process.argv.slice(2))+"\\n");process.exitCode=7;',
    );
    const env = { PATH: dir, TEMP: dir, HOME: dir, RUNS: runs, SystemRoot: process.env.SystemRoot };
    const onSpawn = vi.fn();
    await expect(
      runNativeInstall("codex", "npm_global", { env, signal: new AbortController().signal, callbacks: { onSpawn } }),
    ).rejects.toThrow(/Exit code 7/);
    expect(onSpawn).toHaveBeenCalledTimes(1);
    const args = JSON.parse(readFileSync(runs, "utf8"));
    expect(args.slice(0, 2)).toEqual(["install", "-g"]);
    expect(args).toContain("@openai/codex@latest");
  });

  it("resolves the original global npm directory while probing with isolated HOME and APPDATA", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", { PATH: "", APPDATA: dir });
    fixtures.push(fx.dir);
    const override = binaryOverrideVar("codex");
    const script = fx.env[override]!;
    delete fx.env[override];
    const bin = join(dir, "npm");
    mkdirSync(bin);
    const marker = join(dir, "child.json");
    writeFileSync(join(bin, "codex.cmd"), npmShim("run.mjs"));
    writeFileSync(
      join(bin, "run.mjs"),
      'import fs from "node:fs"; fs.writeFileSync(' +
        JSON.stringify(marker) +
        ",JSON.stringify([process.env.HOME,process.env.USERPROFILE,process.env.APPDATA])); await import(" +
        JSON.stringify(pathToFileURL(script).href) +
        ");",
    );
    windows();
    const adapter = createAgentAdapters({ env: fx.env }).find((a) => a.id === "codex")!;
    const profile = join(dir, "private");
    mkdirSync(profile);
    const readiness = await adapter.probe(undefined, { HOME: profile, USERPROFILE: profile, APPDATA: profile });
    expect(readiness.binary).toBe(join(bin, "codex.cmd"));
    expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual([profile, profile, profile]);
  });

  it("selects Node under Electron and restores its flag only for the embedded runtime", () => {
    vi.stubGlobal(
      "process",
      Object.create(process, {
        platform: { value: "win32" },
        versions: { value: { ...process.versions, electron: "test" } },
      }),
    );
    const shim = join(dir, "cli.cmd");
    writeFileSync(shim, npmShim("cli.js"));
    writeFileSync(join(dir, "cli.js"), "");
    const env = { PATH: "", ELECTRON_RUN_AS_NODE: "inherited" };
    expect(prepareAgentSpawn(shim, [], env)).toMatchObject({
      binary: process.execPath,
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
    const sibling = join(dir, "node.exe");
    writeFileSync(sibling, "fixture");
    const native = prepareAgentSpawn(shim, [], env);
    expect(native.binary).toBe(sibling);
    expect(native.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it("preserves custom setup before a forwarding command and recognizes complete npm sh templates", () => {
    const sh = join(dir, "cli");
    const entry = join(dir, "cli.js");
    writeFileSync(entry, "");
    const call = 'exec node  "$basedir/cli.js" "$@"';
    writeFileSync(sh, `#!/bin/sh\nexport LOGIN=true\n${call}`);
    expect(isWindowsLauncher(sh)).toBe(false);
    const batch = `${sh}.cmd`;
    writeFileSync(batch, '@echo off\r\nSET LOGIN=true\r\nnode "%~dp0cli.js" %*');
    expect(resolveLaunchCommand(batch, [], {}, "win32").windowsVerbatimArguments).toBe(true);
    writeFileSync(
      sh,
      [
        "#!/bin/sh",
        'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
        "",
        "case `uname` in",
        "    *CYGWIN*|*MINGW*|*MSYS*)",
        "        if command -v cygpath > /dev/null 2>&1; then",
        '            basedir=`cygpath -w "$basedir"`',
        "        fi",
        "    ;;",
        "esac",
        "",
        'if [ -x "$basedir/node" ]; then',
        '  exec "$basedir/node"  "$basedir/cli.js" "$@"',
        "else ",
        call,
        "fi",
      ].join("\n"),
    );
    expect(resolveLaunchCommand(sh, special, {}, "win32").args).toEqual([entry, ...special]);
    const binary = join(dir, "bun.exe");
    writeFileSync(binary, "fixture");
    writeFileSync(batch, `@echo off\r\nREM ramulus-managed-runtime-shim\r\n"${binary}" x %*\r\n`);
    expect(resolveLaunchCommand(batch, special, {}, "win32")).toMatchObject({
      binary,
      args: ["x", ...special],
      windowsVerbatimArguments: false,
    });
  });

  it("unwraps the managed Windows runtime template with escaped percent signs and literal bangs", () => {
    const batch = join(dir, "uvx.cmd");
    const binary = join(dir, "100% !special! %name%.exe");
    writeFileSync(binary, "fixture");
    const header = "@echo off\r\nREM ramulus-managed-runtime-shim\r\nsetlocal DisableDelayedExpansion\r\n";
    writeFileSync(batch, `${header}"${binary.replaceAll("%", "%%")}" tool run %*\r\n`);
    expect(resolveLaunchCommand(batch, ["a&b", "%value%"], {}, "win32")).toEqual({
      binary,
      args: ["tool", "run", "a&b", "%value%"],
      windowsVerbatimArguments: false,
    });
    writeFileSync(batch, `${header}"${binary}" tool run %*\r\n`);
    expect(resolveLaunchCommand(batch, ["demo"], {}, "win32").windowsVerbatimArguments).toBe(true);
  });

  it("does not interpret custom shell logic or pass expansion through a batch fallback", () => {
    const batch = join(dir, "custom.bat");
    writeFileSync(batch, "@echo off\r\nset MODE=login\r\nnode cli.js %*");
    const cmd = resolveLaunchCommand(batch, ["", "ok", "with space"], { ComSpec: "attacker" }, "win32");
    expect(cmd.binary).toBe(win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"));
    expect(cmd.args.slice(0, 4)).toEqual(["/d", "/v:off", "/s", "/c"]);
    for (const arg of ['"', "%X%", "!X!", "\r", "\n", "\0", "& whoami", "|", "<", ">", "^"]) {
      expect(() => resolveLaunchCommand(batch, [arg], {}, "win32")).toThrow(/Unsafe/);
    }
    expect(resolveLaunchCommand("native.EXE", special, {}, "win32").args).toEqual(special);
    expect(resolveLaunchCommand(batch, special, {}, "linux").binary).toBe(batch);
  });

  it.runIf(nativeWindows)(
    "round-trips real cmd.exe positional arguments with spaces, empty args and Unicode",
    async () => {
      const batch = join(dir, "Cli.CmD");
      writeFileSync(batch, '@echo off\r\n"%NODE_FIXTURE%" "%~dp0args.cjs" %*\r\n');
      writeFileSync(join(dir, "args.cjs"), "console.log(JSON.stringify(process.argv.slice(2)))");
      const env = { ...process.env, NODE_FIXTURE: process.execPath };
      const args = ["", "hello world", "路径", "a (b)", "trailing \\"];
      const binary = await findExecutableOnPath("cli", [dir], env);
      expect(binary?.toLowerCase()).toBe(batch.toLowerCase());
      const result = await runCommand(binary!, args, { env, cwd: dir });
      expect(result.ok, result.failure ?? result.stderr).toBe(true);
      expect(JSON.parse(result.stdout)).toEqual(args);
    },
  );
});

it.each([
  ["codex", "codex", "fake-codex.mjs"],
  ["pi", "pi", "fake-pi.mjs"],
  ["claude", "claude", "fake-claude.mjs"],
  ["deepseek-harness", "dsh", "fake-acp.mjs"],
] as const)(
  "probes, starts and resumes %s through a global npm pair",
  async (id, command, fixture) => {
    const fx = fixtureEnv(id, fixture, { FAKE_ACP_RESUME: "1", FAKE_ACP_CLOSE: "1" });
    fixtures.push(fx.dir);
    const override = binaryOverrideVar(id);
    const script = fx.env[override]!;
    delete fx.env[override];
    fx.env.PATH = dir;
    const binary = join(dir, `${command}.cmd`);
    writeFileSync(join(dir, command), "#!/bin/sh\nexit 1");
    writeFileSync(binary, npmShim("entry.mjs"));
    writeFileSync(join(dir, "entry.mjs"), `import ${JSON.stringify(pathToFileURL(script).href)};`);
    windows();
    const adapter = createAgentAdapters({ env: fx.env }).find((a) => a.id === id)!;
    const readiness = await adapter.probe();
    expect(readiness.binary).toBe(binary);
    expect(readiness.version, readiness.message ?? "").toBeTruthy();
    expect(readiness.status, readiness.message ?? "").not.toBe("error");
    const options = startOptions(fx.dir, { permissionMode: id === "pi" ? "auto" : "ask" });
    const session = await adapter.start(options);
    const ref = session.nativeRef();
    await session.close();
    expect(ref).toBeTruthy();
    const resumed = await adapter.resume(ref!, options);
    await resumed.close();
    expect(fx.log().length).toBeGreaterThan(0);
  },
  25000,
);
