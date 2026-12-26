import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { findAgentBinary } from "../internal/process.ts";
import { AGENT_MANIFESTS } from "../registry.ts";
import { detectInstallProvenance } from "./provenance.ts";
import { checkLatestAgentVersion, checkOmpRuntime, resolveSoftwareCapabilities } from "./recipes.ts";
import { fetchRelease } from "./release-fetch.ts";
import { runNativeInstall, runNativeUpdate } from "./runner.ts";

const dirs: string[] = [];
async function temp() {
  const home = await mkdtemp(join(tmpdir(), "agent-recovery-"));
  dirs.push(home);
  return home;
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  findAgentBinary.invalidateCache();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

it.each(["darwin", "linux", "win32"])(
  "provides an installation and version check for each built-in Agent on %s",
  async (platform) => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (String(url).includes("github.com"))
        return new Response(null, { status: 302, headers: { location: "/owner/repo/releases/tag/v1.2.3" } });
      return Response.json({ version: "1.2.3", versions: { stable: "1.2.3" } });
    });
    const tools = {
      bash: "shell",
      npm: "npm",
      pnpm: null,
      bun: null,
      yarn: null,
      brew: platform === "darwin" ? "brew" : null,
      managedSupported: false,
    };
    for (const { id, installer } of AGENT_MANIFESTS) {
      const caps = resolveSoftwareCapabilities(id, null, tools, false);
      expect(caps.canInstall, id).toBe(true);
      const script = platform === "win32" ? installer?.windowsPsUrl : installer?.unixScriptUrl;
      expect(caps.availableStrategies.includes("native_default"), id).toBe(Boolean(script));
      if (script) expect(installer?.usesRemoteScript, id).toBe(true);
      const provenance = script
        ? ({ kind: "native_self_managed", root: "home", label: "Native" } as const)
        : ({
            kind: "package_manager",
            manager: "npm",
            packageName: installer!.npmPackage!,
            prefix: null,
            scope: "global",
            label: "npm",
          } as const);
      expect(resolveSoftwareCapabilities(id, provenance, tools, false).canUpdate, id).toBe(true);
      expect(await checkLatestAgentVersion(id, { env: {}, provenance }), id).toBe("1.2.3");
    }
    const agy = fetchSpy.mock.calls.find(([url]) => String(url).includes("antigravity-cli"))!;
    expect(String(agy[0])).toContain(`/manifests/${platform === "win32" ? "windows" : platform}_`);
  },
);

it("finds Windows vendor installs before terminal PATH changes", async () => {
  const home = await temp();
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const env = { USERPROFILE: home, LOCALAPPDATA: join(home, "Local"), PROGRAMFILES: join(home, "Programs"), Path: "" };
  for (const [id, cmd, folder] of [
    ["agy", "agy", "Local/agy/bin"],
    ["devin", "devin", "Local/devin/cli/bin"],
    ["hermes", "hermes", "Local/hermes/bin"],
    ["omp", "omp", "Local/omp"],
    ["kiro", "kiro-cli", "Programs/Kiro-Cli"],
  ] as const) {
    await mkdir(join(home, folder), { recursive: true });
    const file = join(home, folder, `${cmd}.exe`);
    await writeFile(file, "", { mode: 0o700 });
    expect((await findAgentBinary(id, cmd, env))?.path).toBe(file);
  }
});

it("retries a temporary outage once, respects Retry-After and stops on cancellation", async () => {
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ version: "2.0.0" }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "60" } }));
  const signal = AbortSignal.timeout(5000);
  const url = "https://example.invalid/release";
  expect((await fetchRelease(url, { signal })).ok).toBe(true);
  expect((await fetchRelease(url, { signal })).status).toBe(429);
  const controller = new AbortController();
  request.mockResolvedValueOnce(new Response(null, { status: 502 }));
  const pending = fetchRelease(url, { signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(request).toHaveBeenCalledTimes(4);
});

it("retries a transient GitHub release redirect without switching channels", async () => {
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValueOnce(
      Object.assign(new TypeError("fetch failed"), { cause: { code: "ERR_SSL_UNEXPECTED_EOF_WHILE_READING" } }),
    )
    .mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "/owner/repo/releases/tag/v1.2.3" } }),
    );
  expect(await checkLatestAgentVersion("goose", { env: {} })).toBe("1.2.3");
  expect(request).toHaveBeenCalledTimes(2);
  for (const [, init] of request.mock.calls) expect(init).toMatchObject({ method: "HEAD", redirect: "manual" });
});

it("reserves time for the GitHub API if the release redirect stalls", async () => {
  const first = new AbortController();
  const outer = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(outer.signal).mockReturnValueOnce(first.signal);
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).startsWith("https://github.com/")) {
      first.abort();
      init?.signal?.throwIfAborted();
      throw new Error("Expected the redirect to have its own deadline");
    }
    init?.signal?.throwIfAborted();
    return Response.json({ tag_name: "v1.2.3" });
  });
  expect(await checkLatestAgentVersion("hermes", { env: {} })).toBe("1.2.3");
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
  expect(String(request.mock.calls[1]?.[0])).toContain("api.github.com/repos/NousResearch/hermes-agent");
});

it("uses Kiro's native release check when missing and stays on the installed feed", async () => {
  const request = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ version: "1.2.3" }));
  expect(await checkLatestAgentVersion("kiro", { env: {} })).toBe("1.2.3");
  expect(String(request.mock.calls[0]?.[0])).toContain("prod.download.cli.kiro.dev");
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const provenance = { kind: "native_self_managed", root: "home", label: "Kiro" } as const;
  expect(await checkLatestAgentVersion("kiro", { env: {}, provenance })).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});

it("resolves the actual scoped pnpm package inside its store", async () => {
  const path = join(
    await temp(),
    "pnpm",
    "global",
    "node_modules",
    ".pnpm",
    "@openai+codex@1.2.3",
    "node_modules",
    "@openai",
    "codex",
    "bin",
    "codex.js",
  );
  expect(await detectInstallProvenance("codex", path)).toMatchObject({ manager: "pnpm", packageName: "@openai/codex" });
});

const windows = process.platform === "win32";
async function executable(home: string, name: string, body: string) {
  const cli = join(home, windows ? `${name}.cmd` : name);
  if (windows) {
    await writeFile(join(home, `${name}.cjs`), body);
    await writeFile(cli, `@echo off\r\nnode "%~dp0${name}.cjs" %*\r\n`);
  } else {
    await writeFile(cli, `#!/usr/bin/env node\n${body}`, { mode: 0o700 });
  }
  return cli;
}

function environment(home: string) {
  return {
    PATH: [home, dirname(process.execPath)].join(delimiter),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    SystemRoot: process.env.SystemRoot,
    TEMP: home,
    TMPDIR: home,
  };
}

it("checks the requested OMP package's Bun engine before installing or updating", async () => {
  const home = await temp();
  const env = environment(home);
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json({ engines: { bun: ">=1.4.4" } }));
  const pkg = "@oh-my-pi/pi-coding-agent";
  const options = { env, version: "18.13.3", signal: AbortSignal.timeout(10_000), callbacks: { onSpawn: vi.fn() } };
  await executable(home, "npm", "process.exit(9)");
  await executable(home, "bun", "console.log('1.3.11')");
  await expect(runNativeInstall("omp", "npm_global", options)).rejects.toThrow("Bun >=1.4.4 on PATH (found 1.3.11)");
  await expect(
    runNativeUpdate(
      "omp",
      join(home, "omp"),
      {
        kind: "package_manager",
        manager: "npm",
        packageName: pkg,
        prefix: home,
        scope: "global",
        label: "npm",
      },
      options,
    ),
  ).rejects.toThrow("Bun >=1.4.4");
  expect(options.callbacks.onSpawn).not.toHaveBeenCalled();
  expect(String(request.mock.calls[0]?.[0])).toContain(`/${encodeURIComponent(pkg)}/18.13.3`);
  await executable(home, "bun", "console.log('1.4.4')");
  await expect(checkOmpRuntime(pkg, "18.13.3", env, options.signal)).resolves.toBeUndefined();
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await checkOmpRuntime(pkg, "18.13.3", { ...env, npm_config_registry: "https://mirror.invalid" }, options.signal);
  expect(request.mock.calls.slice(-2).map(([url]) => new URL(String(url)).hostname)).toEqual([
    "mirror.invalid",
    "registry.npmjs.org",
  ]);
});

it.each(["permission", "registry"])(
  "retains the npm prefix and registry when %s fails first",
  async (first) => {
    const home = await temp();
    const env = { ...environment(home), NPM_CONFIG_REGISTRY: "https://mirror.invalid", FIRST: first };
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
    await executable(
      home,
      "npm",
      `
    const fs = require("node:fs");
    const args = process.argv.slice(2);
    fs.appendFileSync(process.env.HOME + "/runs", JSON.stringify(args) + "\\n");
    const prefix = args.includes("--prefix");
    const registry = args.includes("--registry=https://registry.npmjs.org");
    if (!prefix || !registry) {
      console.error(!prefix && (registry || process.env.FIRST === "permission") ? "EACCES" : "ETARGET");
      process.exitCode = 1;
    }
  `,
    );
    await runNativeInstall("gemini", "npm_global", { env, version: "1.2.3", signal: AbortSignal.timeout(10000) });
    const calls: string[][] = (await readFile(join(home, "runs"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(calls).toHaveLength(3);
    const last = calls[2]!;
    expect(last).toContain("--prefix");
    expect(last[last.indexOf("--prefix") + 1]).toBe(windows ? join(env.APPDATA, "npm") : join(home, ".local"));
    expect(last).toContain("--registry=https://registry.npmjs.org");
    expect(calls.every((c) => c.includes("@google/gemini-cli@1.2.3"))).toBe(true);
  },
  15000,
);

it("does not start another package manager over a partial installation", async () => {
  const home = await temp();
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 404 }));
  await executable(
    home,
    "npm",
    `
    require("node:fs").copyFileSync(__filename, process.env.HOME + "/${windows ? "gemini.exe" : "gemini"}");
    console.error("EACCES");
    process.exitCode = 1;
  `,
  );
  const onSpawn = vi.fn();
  await expect(
    runNativeInstall("gemini", "npm_global", {
      env: environment(home),
      signal: AbortSignal.timeout(5000),
      callbacks: { onSpawn },
    }),
  ).rejects.toThrow("appeared on PATH");
  expect(onSpawn).toHaveBeenCalledTimes(1);
});

it("rejects captive-portal HTML and never launches a remote script after an ambiguous updater exit", async () => {
  const home = await temp();
  const env = environment(home);
  const response = Object.defineProperty(new Response("<html>Sign in</html>"), "url", {
    value: "https://code.kimi.com/kimi-code/install.sh",
  });
  const request = vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
  const options = { env, signal: AbortSignal.timeout(5000) };
  await executable(home, windows ? "powershell" : "bash", "process.exit(8)");
  await expect(runNativeInstall("kimi", "native_default", options)).rejects.toThrow("payload is invalid");
  const binary = await executable(home, "kimi", "process.exit(7)");
  await expect(
    runNativeUpdate("kimi", binary, { kind: "native_self_managed", root: home, label: "Native" }, options),
  ).rejects.toThrow("Exit code 7");
  expect(request).toHaveBeenCalledTimes(1);
});

it("waits for the updater to exit on cancellation without replaying it", async () => {
  const home = await temp();
  const controller = new AbortController();
  const cli = await executable(
    home,
    "kimi",
    `
const fs = require("node:fs");
process.on("SIGTERM", () => setTimeout(() => {
  fs.writeFileSync(process.env.MARKER, "exited");
  process.exit(0);
}, 80));
console.log("started " + process.pid);
setInterval(() => {}, 1000);
`,
  );
  const marker = join(home, "marker");
  const started = vi.fn();
  const request = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network call"));
  let pid: number | undefined;
  await expect(
    runNativeUpdate(
      "kimi",
      cli,
      { kind: "native_self_managed", root: home, label: "Native" },
      {
        env: { ...environment(home), MARKER: marker },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        callbacks: {
          onSpawn: started,
          onLog: (line) => {
            if (line.startsWith("started ")) {
              pid = Number(line.split(" ")[1]);
              controller.abort();
            }
          },
        },
      },
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  // Windows terminates the child without delivering a JS SIGTERM callback.
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid!, 0)).toThrow();
  if (!windows) expect(await readFile(marker, "utf8")).toBe("exited");
  expect(started).toHaveBeenCalledTimes(1);
  expect(request).not.toHaveBeenCalled();
});
