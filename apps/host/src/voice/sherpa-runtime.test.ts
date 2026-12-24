import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { extractTarArchive, SHERPA_ONNX_VERSION, SherpaRuntimeManager } from "./sherpa-runtime.ts";
import { resolveSherpaAddonInfo } from "./sherpa-worker.ts";

it.each([
  ["bz2", "-cjf"],
  ["gz", "-czf"],
])("extracts a downloaded %s voice archive from its staging filename", async (extension, flag) => {
  const dir = mkdtempSync(join(tmpdir(), "voice-archive-"));
  try {
    const archive = join(dir, `model.tar.${extension}.part`);
    writeFileSync(join(dir, "tokens.txt"), "hello");
    execFileSync("tar", [flag, archive, "-C", dir, "tokens.txt"]);
    await extractTarArchive(archive, join(dir, "stage"));
    expect(readFileSync(join(dir, "stage", "tokens.txt"), "utf8")).toBe("hello");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("keeps the managed runtime in lockstep with every platform bridge", () => {
  const workspace = readFileSync(new URL("../../../../pnpm-workspace.yaml", import.meta.url), "utf8");
  const pins = [...workspace.matchAll(/^\s*["']?(sherpa-onnx-[\w-]+)["']?:[ \t]*["']?([^"'\s#]+)/gm)];
  expect(pins.length).toBeGreaterThanOrEqual(5);
  for (const [, name, version] of pins) expect(version, name).toBe(SHERPA_ONNX_VERSION);
  const addon = resolveSherpaAddonInfo();
  if (addon) expect(addon.version).toBe(SHERPA_ONNX_VERSION);
});

function runtimeFixture(platform: NodeJS.Platform, arch = "x64") {
  const root = mkdtempSync(join(tmpdir(), "sherpa-runtime-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {};
  const fetchFn = vi.fn(async (_url: string | URL | Request) => new Response("archive"));
  const install = (dir: string) => {
    mkdirSync(join(dir, "bin"), { recursive: true });
    mkdirSync(join(dir, "lib"));
    for (const name of ["sherpa-onnx-offline", "sherpa-onnx-offline-tts"]) {
      writeFileSync(join(dir, "bin", platform === "win32" ? `${name}.exe` : name), "cli");
    }
  };
  const runtime = new SherpaRuntimeManager({
    runtimeRoot: root,
    getEnv: () => env,
    platform,
    arch,
    fetchFn,
    extractArchiveFn: async (_, stage) => install(stage),
  });
  install(runtime.managedDir);
  const meta = join(runtime.managedDir, "version.json");
  writeFileSync(meta, JSON.stringify({ version: "2.0.3" }));
  const binary = runtime.resolveAsrBinary()!.path;
  const lib = join(runtime.managedDir, "lib");
  const addon = { dir: join(root, "addon"), version: SHERPA_ONNX_VERSION, hasBundledLibs: true };
  return { runtime, fetchFn, meta, binary, lib, env, addon };
}

it.each([
  ["darwin", "DYLD_LIBRARY_PATH", ":"],
  ["linux", "LD_LIBRARY_PATH", ":"],
  ["win32", "PATH", ";"],
] as const)("isolates sibling libraries from stale CLI paths on %s", (platform, key, sep) => {
  const { runtime, binary, lib, env, addon } = runtimeFixture(platform);
  expect(runtime.supportsWorker(binary, addon)).toBe(true);
  expect(runtime.supportsWorker(null, addon)).toBe(true);
  expect(runtime.buildWorkerExecEnv(binary, addon)[key]).toBe(platform === "darwin" ? undefined : addon.dir);
  // A Windows drive letter cannot be represented in a simulated POSIX search path.
  const inherited = lib.includes(sep) ? "other" : [lib, "other", lib].join(sep);
  const originalKey = platform === "win32" ? "Path" : key;
  env[originalKey] = inherited;
  const worker = runtime.buildWorkerExecEnv(binary, addon);
  expect(worker[key]).toBe([addon.dir, "other"].join(sep));
  if (platform === "win32") expect(worker.Path).toBeUndefined();
  expect(env[originalKey]).toBe(inherited);
  expect(runtime.buildExecEnv(binary)[key]?.startsWith(lib)).toBe(true);
});

it("requires verified version parity and a managed binary for a bridge without libraries", () => {
  const { runtime, binary, lib, meta, addon } = runtimeFixture("linux");
  const bridge = { ...addon, hasBundledLibs: false };
  expect(runtime.supportsWorker(binary, bridge)).toBe(false);
  expect(runtime.supportsWorker(binary, { ...bridge, version: "2.0.3" })).toBe(false);
  writeFileSync(meta, JSON.stringify({ version: SHERPA_ONNX_VERSION }));
  expect(runtime.supportsWorker(binary, bridge)).toBe(true);
  expect(runtime.buildWorkerExecEnv(binary, bridge).LD_LIBRARY_PATH).toBe(lib);
  expect(runtime.supportsWorker(binary, { ...bridge, version: "2.0.3" })).toBe(false);
  expect(runtime.supportsWorker(binary, { ...bridge, version: null })).toBe(false);
  expect(runtime.supportsWorker(null, bridge)).toBe(false);
  expect(runtime.supportsWorker("custom-cli", bridge)).toBe(false);
  writeFileSync(meta, "bad metadata");
  expect(runtime.supportsWorker(binary, bridge)).toBe(false);
  expect(runtime.getStatus().version).toBeNull();
});

it.each([
  ["darwin", "arm64", "osx-arm64-shared"],
  ["darwin", "x64", "osx-x64-shared"],
  ["linux", "arm64", "linux-aarch64-shared-cpu"],
  ["linux", "x64", "linux-x64-shared"],
  ["win32", "x64", "win-x64-shared-MD-Release"],
] as const)("upgrades a stale %s/%s CLI only on explicit install", async (platform, arch, asset) => {
  const { runtime, fetchFn } = runtimeFixture(platform, arch);
  expect(runtime.getStatus()).toMatchObject({ installed: true, version: "2.0.3", managed: true });
  expect(fetchFn).not.toHaveBeenCalled();
  if (arch === "arm64") expect(runtime.startInstall().installing).toBe(true);
  expect(await runtime.ensureInstalled()).toMatchObject({ version: SHERPA_ONNX_VERSION, installing: false });
  const tag = `v${SHERPA_ONNX_VERSION}`;
  expect(fetchFn).toHaveBeenCalledWith(
    `https://github.com/k2-fsa/sherpa-onnx/releases/download/${tag}/sherpa-onnx-${tag}-${asset}.tar.bz2`,
  );
  expect(runtime.startInstall().installing).toBe(false);
  await runtime.ensureInstalled();
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

it("keeps the previous CLI usable after an offline upgrade attempt", async () => {
  const { runtime, fetchFn, binary } = runtimeFixture("linux");
  fetchFn.mockRejectedValueOnce(new Error("offline"));
  await expect(runtime.ensureInstalled()).rejects.toThrow("offline");
  expect(runtime.getStatus()).toMatchObject({ version: "2.0.3", installed: true, asrPath: binary });
});
