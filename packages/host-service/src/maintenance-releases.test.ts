import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  checkRelease,
  installSource,
  previousBuild,
  safePackagePath,
  saveSelection,
  selectedStandalone,
  selectRelease,
  stageStandalone,
  standaloneBuild,
  standaloneName,
  verifyStandalone,
} from "./maintenance-releases.ts";
import { type ServiceConfig, serviceDir } from "./private-state.ts";

const homes: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function config(): ServiceConfig {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "staged-host-")));
  homes.push(home);
  return { home, entry: join(home, "package/host/main.mjs"), node: process.execPath, baseUrl: "http://127.0.0.1:1" };
}

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
function release(version: string) {
  const name = `${standaloneName().replace("@ramulus-ai/", "ramulus-ai-")}-${version}.tgz`;
  return {
    tag_name: `npm-v${version}`,
    immutable: true,
    draft: false,
    prerelease: version.includes("-beta."),
    assets: [
      {
        name,
        size: 1024,
        digest: `sha256:${"a".repeat(64)}`,
        browser_download_url: `https://github.com/ramulus-ai/ramulus/releases/download/npm-v${version}/${name}`,
      },
    ],
  };
}

it("keeps npm and Desktop channels separate and compares numeric releases", () => {
  const feed = [
    { ...release("9.0.0"), immutable: false },
    { ...release("8.0.0"), draft: true },
    { ...release("7.0.0"), tag_name: "v7.0.0" },
    release("02.0.0"),
    release("1.3.0-beta.9"),
    release("1.3.0-beta.10"),
    release("1.1.0"),
    release("1.2.0"),
  ];
  expect(selectRelease(feed, "1.1.0", "npm")).toMatchObject({ kind: "download", version: "1.2.0" });
  expect(selectRelease(feed, "1.3.0-beta.8", "npm")).toMatchObject({ version: "1.3.0-beta.10" });
  expect(selectRelease(feed, "1.2.0", "npm")).toBeNull();
  expect(selectRelease(feed, "1.2.0", "desktop")).toEqual({ kind: "desktop", version: "7.0.0" });
  expect(selectRelease([release("1.2.0")], "1.2.0-beta.9", "npm")?.version).toBe("1.2.0");
});

it("fails closed on an ambiguous, incomplete, or substituted platform asset", async () => {
  const target = release("1.2.0");
  const asset = target.assets[0];
  if (!asset) throw new Error("Missing fixture");
  for (const patch of [
    { size: 0 },
    { size: 2 ** 31 },
    { digest: "sha1:123" },
    { name: "other-platform.tgz" },
    { browser_download_url: "https://other.invalid/host.tgz" },
  ]) {
    expect(() => selectRelease([{ ...target, assets: [{ ...asset, ...patch }] }], "1.0.0", "npm")).toThrow("integrity");
  }
  expect(() => selectRelease([{ ...target, assets: [asset, asset] }], "1.0.0", "npm")).toThrow("integrity");
  vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
  await expect(checkRelease("1.0.0", "npm")).rejects.toThrow("download");
});

it("only extracts relative files below package", () => {
  expect(safePackagePath("package/host/main.mjs")).toBe(true);
  for (const path of [
    "package/../bin",
    "package/b/../../x",
    "/package/etc",
    "other package/file",
    "package/a\\b",
    "package/a\nb",
    "package/./x",
    "package//x",
    "package/file:alias",
    "../package/a",
  ]) {
    expect(safePackagePath(path)).toBe(false);
  }
});

it("cleans up truncated, oversized, mismatched and redirected downloads before extraction", async () => {
  const cfg = config();
  const asset = { digest: sha("four"), url: "https://github.com/test", size: 4, version: "1.0.1" };
  for (const body of ["3", "1234", "12345"]) {
    vi.stubGlobal("fetch", async () => new Response(body));
    await expect(stageStandalone(cfg, asset, vi.fn(), vi.fn())).rejects.toThrow("integrity");
  }
  const redirect = vi.fn(async () => Response.redirect("https://other.invalid/host"));
  vi.stubGlobal("fetch", redirect);
  await expect(stageStandalone(cfg, asset, vi.fn(), vi.fn())).rejects.toThrow("integrity");
  expect(redirect).toHaveBeenCalledOnce();
  expect(readdirSync(join(serviceDir(cfg.home), "builds"))).toEqual([]);
});

function fixture(path: string, version: string) {
  const platform = `${process.platform}-${process.arch}`;
  const sqlite = standaloneName().endsWith("-musl") ? `linuxmusl-${process.arch}` : platform;
  const file = (name: string, body = version) => {
    const dest = join(path, "package", name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, body);
  };
  for (const name of [
    "start.mjs",
    "host/main.mjs",
    "host/supervisor.mjs",
    "host/web/index.html",
    "builtins/test",
    "cli/main.mjs",
    "host/mcp-code-worker.mjs",
    "host/wal-checkpoint-worker.mjs",
    "node_modules/node-pty/package.json",
    "node_modules/better-sqlite3/package.json",
    `node_modules/better-sqlite3/prebuilds/${sqlite}.node`,
    `node_modules/node-pty/prebuilds/${platform}/pty.node`,
  ])
    file(name);
  file(
    "package.json",
    JSON.stringify({ name: standaloneName(), os: [process.platform], cpu: [process.arch], version }),
  );
  file("runtimes/manifest.json", JSON.stringify({ platform: process.platform, arch: process.arch }));
  file(
    "host/build-manifest.json",
    JSON.stringify({ schemaVersion: 1, hostEntry: sha(version), supervisor: sha(version) }),
  );
}

it("stages a verified native tree, persists only a confirmed switch and rechecks every reused file", async () => {
  const cfg = config();
  fixture(cfg.home, "1.0.0");
  expect(installSource(cfg)).toBe("npm");
  expect(installSource({ ...cfg, electronAsNode: true })).toBe("desktop");
  const previous = standaloneBuild(cfg, cfg.entry, "1.0.0");
  const dir = join(cfg.home, "new");
  fixture(dir, "1.1.0");
  execFileSync("tar", ["-czf", "target.tgz", "package"], { cwd: dir });
  const bytes = readFileSync(join(dir, "target.tgz"));
  const asset = { version: "1.1.0", url: "https://github.com/test", digest: sha(bytes), size: bytes.length };
  vi.stubGlobal("fetch", async () => new Response(bytes));
  const stage = () => stageStandalone(cfg, asset, vi.fn(), vi.fn());
  const next = await stage();
  expect(selectedStandalone(cfg)).toBeNull();
  saveSelection(cfg, next, previous);
  expect(selectedStandalone(cfg, true)).toBe(next.build.entry);
  const upgraded = { ...cfg, entry: next.build.entry };
  expect(previousBuild(upgraded)).toEqual(previous);
  saveSelection(upgraded, previous, next);
  expect(selectedStandalone(upgraded)).toBe(cfg.entry);
  expect(previousBuild(cfg)).toBeNull();
  writeFileSync(join(dirname(next.build.entry), "web/index.html"), "substituted");
  expect(() => verifyStandalone(cfg, next)).toThrow("integrity");
  const repaired = await stage();
  expect(repaired.build.entry).not.toBe(next.build.entry);
  expect(verifyStandalone(cfg, repaired).treeRevision).toBe(next.treeRevision);
  expect(() => verifyStandalone(cfg, next)).toThrow("integrity");
  expect(selectedStandalone(upgraded)).toBe(cfg.entry);
});
