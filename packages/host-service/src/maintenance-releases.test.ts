import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HostMaintenanceCommand } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { isForwardPatch, managedHostPatch, patchConsent, samePatch } from "./host-patches.ts";
import { DESKTOP_HOST_PROTOCOL } from "./index.ts";
import { compatibleTarget, Maintenance, type MaintenanceTarget } from "./maintenance.ts";
import {
  checkRelease,
  compareReleases,
  nightlyArchiveUrl,
  selectChannelRelease,
  selectNightlyRelease,
  selectRelease,
  standaloneName,
} from "./maintenance-feed.ts";
import {
  confirmBundledUpgrade,
  desktopBundle,
  installSource,
  olderBuild,
  previousBuild,
  previousDesktopWebAssets,
  safePackagePath,
  saveSelection,
  selectedHostEntry,
  snapshotBuild,
  stageHost,
  verifiedHostTarget,
  verifyBuild,
  verifySwitch,
} from "./maintenance-releases.ts";
import { preflightReplacement } from "./preflight.ts";
import { fileRevision, readJournal, type ServiceConfig, serviceDir } from "./private-state.ts";
import { serviceStatus } from "./status.ts";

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
function release(version: string, prefix: "v" | "npm-v" = "v") {
  const name = `${standaloneName().replace("@ramulus-ai/", "ramulus-ai-")}-${version}.tgz`;
  return {
    tag_name: `${prefix}${version}`,
    immutable: true,
    draft: false,
    prerelease: version.includes("-beta."),
    assets: [
      {
        name,
        size: 1024,
        digest: `sha256:${"a".repeat(64)}`,
        browser_download_url: `https://github.com/ramulus-ai/ramulus/releases/download/${prefix}${version}/${name}`,
      },
    ],
  };
}

function desktopOnlyRelease(version: string) {
  return {
    tag_name: `v${version}`,
    immutable: true,
    draft: false,
    prerelease: version.includes("-beta."),
    assets: [
      {
        name: `Ramulus-${version}-mac-arm64.dmg`,
        size: 1024,
        digest: `sha256:${"c".repeat(64)}`,
        browser_download_url: `https://github.com/ramulus-ai/ramulus/releases/download/v${version}/Ramulus-${version}-mac-arm64.dmg`,
      },
    ],
  };
}

function marked(version: string, protocol = DESKTOP_HOST_PROTOCOL, bytes?: Buffer, prefix: "v" | "npm-v" = "v") {
  const target = release(version, prefix);
  const file = target.assets[0];
  if (!file) throw new Error("Missing test archive");
  if (bytes) {
    file.size = bytes.length;
    file.digest = `sha256:${sha(bytes)}`;
  }
  const checksum = `${file.digest.slice(7)}  ${file.name}\n`;
  const marker = {
    name: `${file.name}.desktop-v${protocol}.sha256`,
    browser_download_url: `${file.browser_download_url}.desktop-v${protocol}.sha256`,
    size: Buffer.byteLength(checksum),
    digest: `sha256:${sha(checksum)}`,
  };
  return { ...target, assets: [file, marker] };
}

it("selects unified channels.json releases for desktop, standalone npm, and fast desktop-host patches", () => {
  const targetKey = standaloneName().replace("@ramulus-ai/host-", "");
  const file = (v: string) => `ramulus-ai-host-${targetKey}-${v}.tgz`;
  const manifest = {
    schema: 1,
    channels: {
      stable: {
        version: "0.2.1",
        tag: "v0.2.1",
        desktop: { version: "0.2.0", tag: "v0.2.0", desktopHostProtocol: DESKTOP_HOST_PROTOCOL },
        host: {
          version: "0.2.1",
          tag: "v0.2.1",
          desktopHostProtocol: DESKTOP_HOST_PROTOCOL,
          targets: {
            [targetKey]: {
              name: file("0.2.1"),
              url: `https://github.com/ramulus-ai/ramulus/releases/download/v0.2.1/${file("0.2.1")}`,
              fallbackUrl: `https://releases.ramulus.dev/v0.2.1/${file("0.2.1")}`,
              size: 4096,
              sha256: "a".repeat(64),
            },
          },
        },
      },
      beta: {
        version: "0.3.0-beta.2",
        tag: "v0.3.0-beta.2",
        desktop: { version: "0.3.0-beta.2", tag: "v0.3.0-beta.2", desktopHostProtocol: DESKTOP_HOST_PROTOCOL },
        host: {
          version: "0.3.0-beta.2",
          tag: "v0.3.0-beta.2",
          desktopHostProtocol: DESKTOP_HOST_PROTOCOL,
          targets: {
            [targetKey]: {
              name: file("0.3.0-beta.2"),
              url: `https://releases.ramulus.dev/v0.3.0-beta.2/${file("0.3.0-beta.2")}`,
              size: 4096,
              sha256: "b".repeat(64),
            },
          },
        },
      },
    },
  };

  expect(selectChannelRelease(manifest, "0.2.0", "desktop-host")).toMatchObject({
    kind: "download",
    version: "0.2.1",
    asset: {
      version: "0.2.1",
      url: `https://github.com/ramulus-ai/ramulus/releases/download/v0.2.1/${file("0.2.1")}`,
      fallbackUrl: `https://releases.ramulus.dev/v0.2.1/${file("0.2.1")}`,
    },
  });
  expect(selectChannelRelease(manifest, "0.2.0", "desktop")).toBeNull();
  expect(selectChannelRelease(manifest, "0.1.0", "desktop")).toEqual({ kind: "desktop", version: "0.2.0" });
  expect(selectChannelRelease(manifest, "0.2.0", "npm")?.version).toBe("0.2.1");
  expect(selectChannelRelease(manifest, "0.3.0-beta.1", "desktop-host")?.version).toBe("0.3.0-beta.2");

  // Incompatible desktopHostProtocol falls back to the desktop installer version.
  const bumpedProtocol = structuredClone(manifest);
  bumpedProtocol.channels.stable.host.desktopHostProtocol = DESKTOP_HOST_PROTOCOL + 1;
  expect(selectChannelRelease(bumpedProtocol, "0.1.0", "desktop-host")).toEqual({ kind: "desktop", version: "0.2.0" });
  expect(selectChannelRelease(bumpedProtocol, "0.2.0", "desktop-host")).toBeNull();

  // Untrusted URL or bad schema fails closed with integrity error.
  const tampered = structuredClone(manifest);
  tampered.channels.stable.host.targets[targetKey]!.url = "https://evil.invalid/host.tgz";
  expect(() => selectChannelRelease(tampered, "0.2.0", "npm")).toThrow("integrity");
  expect(() => selectChannelRelease({ schema: 99, channels: {} }, "0.2.0", "npm")).toThrow("integrity");
});

it("only offers a compatible, explicitly published Desktop Host, with the installer as fallback", () => {
  const other = [
    desktopOnlyRelease("5.0.0"),
    release("4.0.0", "npm-v"),
    marked("3.0.0", DESKTOP_HOST_PROTOCOL + 1),
    { ...marked("2.2.0"), immutable: false },
    { ...marked("2.1.0"), draft: true },
    marked("2.0.0-beta.10"),
  ];
  expect(selectRelease(other, "1.0.0", "desktop-host")).toEqual({ kind: "desktop", version: "5.0.0" });
  const feed = [...other, marked("1.9.0", DESKTOP_HOST_PROTOCOL, undefined, "npm-v"), marked("1.10.0")];
  expect(selectRelease(feed, "1.0.0", "desktop-host")).toMatchObject({ kind: "download", version: "1.10.0" });
  expect(selectRelease(feed, "2.0.0-beta.9", "desktop-host")).toMatchObject({ version: "2.0.0-beta.10" });
  expect(selectRelease(feed, "1.0.0", "desktop")?.kind).toBe("desktop");
  expect(selectRelease(feed, "1.0.0", "npm")?.version).toBe("4.0.0");
  expect(selectRelease([marked("1.2.3")], "1.2.3", "desktop-host")).toBeNull();
});

it("rejects an invalid or duplicated Desktop compatibility checksum and a substituted archive", () => {
  const target = marked("1.1.0");
  const [file, marker] = target.assets;
  if (!file || !marker) throw new Error("Incomplete test release");
  for (const assets of [
    [file, marker, marker],
    [file, { ...marker, size: marker.size + 1 }],
    [file, { ...marker, browser_download_url: "https://other.invalid/host" }],
    [file, { ...marker, digest: file.digest }],
    [{ ...file, digest: `sha256:${"b".repeat(64)}` }, marker],
    [marker],
  ]) {
    expect(() => selectRelease([{ ...target, assets }], "1.0.0", "desktop-host")).toThrow("integrity");
  }
});

it("supports unified v* and legacy npm-v* releases and compares numeric releases", () => {
  const feed = [
    { ...release("9.0.0"), immutable: false },
    { ...release("8.0.0"), draft: true },
    desktopOnlyRelease("7.0.0"),
    release("02.0.0"),
    release("1.3.0-beta.9"),
    release("1.3.0-beta.10"),
    release("1.1.0", "npm-v"),
    release("1.2.0", "v"),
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

it("falls back to GitHub Release channels.json (SHA-256 verified) when releases.ramulus.dev is unreachable", async () => {
  const targetKey = standaloneName().replace("@ramulus-ai/host-", "");
  const file = `ramulus-ai-host-${targetKey}-0.2.1.tgz`;
  const manifest = {
    schema: 1,
    channels: {
      stable: {
        version: "0.2.1",
        tag: "v0.2.1",
        desktop: { version: "0.2.0", tag: "v0.2.0", desktopHostProtocol: DESKTOP_HOST_PROTOCOL },
        host: {
          version: "0.2.1",
          tag: "v0.2.1",
          desktopHostProtocol: DESKTOP_HOST_PROTOCOL,
          targets: {
            [targetKey]: {
              name: file,
              url: `https://github.com/ramulus-ai/ramulus/releases/download/v0.2.1/${file}`,
              size: 4096,
              sha256: "a".repeat(64),
            },
          },
        },
      },
    },
  };
  const body = JSON.stringify(manifest);
  const channelsUrl = "https://github.com/ramulus-ai/ramulus/releases/download/v0.2.1/channels.json";
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "https://releases.ramulus.dev/channels.json") return new Response(null, { status: 503 });
    if (url.startsWith("https://api.github.com/repos/ramulus-ai/ramulus/releases")) {
      return Response.json([
        {
          tag_name: "v0.2.1",
          immutable: true,
          draft: false,
          prerelease: false,
          assets: [
            {
              name: "channels.json",
              size: Buffer.byteLength(body),
              digest: `sha256:${sha(body)}`,
              browser_download_url: channelsUrl,
            },
          ],
        },
      ]);
    }
    if (url === channelsUrl) return new Response(body);
    throw new Error(`Unexpected URL: ${url}`);
  });
  const update = await checkRelease("0.2.0", "desktop-host");
  expect(update).toMatchObject({ kind: "download", version: "0.2.1" });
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
    await expect(stageHost(cfg, asset, vi.fn(), vi.fn())).rejects.toThrow("integrity");
  }
  const redirect = vi.fn(async () => Response.redirect("https://other.invalid/host"));
  vi.stubGlobal("fetch", redirect);
  await expect(stageHost(cfg, asset, vi.fn(), vi.fn())).rejects.toThrow("integrity");
  expect(redirect).toHaveBeenCalledOnce();
  expect(readdirSync(join(serviceDir(cfg.home), "builds"))).toEqual([]);
});

function fixture(path: string, version: string, metadata: Record<string, unknown> = {}) {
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
    "host/web/assets/MobileShell-DU-pBqmP.js",
    "host/web/assets/theme-Rq4bth4P.css",
    "host/web/assets/stale-DU-pBqmP.html",
    "host/web/assets/local.js",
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
    JSON.stringify({ schemaVersion: 1, hostEntry: sha(version), supervisor: sha(version), ...metadata }),
  );
}

it("stages a verified native tree, persists only a confirmed switch and rechecks every reused file", async () => {
  const cfg = config();
  fixture(cfg.home, "1.0.0");
  expect(installSource(cfg)).toBe("npm");
  expect(installSource({ ...cfg, electronAsNode: true })).toBe("desktop");
  const previous = snapshotBuild(cfg, cfg.entry, "1.0.0");
  const dir = join(cfg.home, "new");
  fixture(dir, "1.1.0");
  execFileSync("tar", ["-czf", "target.tgz", "package"], { cwd: dir });
  const bytes = readFileSync(join(dir, "target.tgz"));
  const asset = { version: "1.1.0", url: "https://github.com/test", digest: sha(bytes), size: bytes.length };
  vi.stubGlobal("fetch", async () => new Response(bytes));
  const stage = () => stageHost(cfg, asset, vi.fn(), vi.fn());
  const next = await stage();
  expect(verifiedHostTarget(cfg, next.build, next)).toEqual(next);
  expect(() => verifiedHostTarget(cfg, previous.build, next)).toThrow("integrity");
  expect(selectedHostEntry(cfg)).toBeNull();
  saveSelection(cfg, next, previous);
  expect(selectedHostEntry(cfg, true)).toBe(next.build.entry);
  const upgraded = { ...cfg, entry: next.build.entry };
  expect(previousBuild(upgraded)).toEqual(previous);
  saveSelection(upgraded, previous, next);
  expect(selectedHostEntry(upgraded)).toBe(cfg.entry);
  expect(previousBuild(cfg)).toBeNull();
  writeFileSync(join(dirname(next.build.entry), "web/index.html"), "substituted");
  expect(() => verifiedHostTarget(cfg, next.build, next)).toThrow("integrity");
  expect(() => verifyBuild(cfg, next)).toThrow("integrity");
  const repaired = await stage();
  expect(repaired.build.entry).not.toBe(next.build.entry);
  expect(verifyBuild(cfg, repaired).treeRevision).toBe(next.treeRevision);
  expect(() => verifyBuild(cfg, next)).toThrow("integrity");
  expect(selectedHostEntry(upgraded)).toBe(cfg.entry);
});

function desktopFixture(version = "1.1.0", releaseVersion = "1.0.0") {
  const cfg = config();
  if (releaseVersion.includes("-nightly.")) cfg.distribution = "nightly";
  const metadata = { distribution: "desktop", releaseVersion, desktopHostProtocol: DESKTOP_HOST_PROTOCOL };
  fixture(cfg.home, releaseVersion, metadata);
  cfg.desktopEntry = cfg.entry;
  cfg.electronAsNode = true;
  const previous = snapshotBuild(cfg, cfg.entry, releaseVersion);
  const native = join(cfg.home, "new");
  const archive = (patch: Record<string, unknown> = {}) => {
    fixture(native, version, { ...metadata, distribution: "npm", releaseVersion: version, ...patch });
    execFileSync("tar", ["-czf", "target.tgz", "package"], { cwd: native });
    return readFileSync(join(native, "target.tgz"));
  };
  const stage = async (patch: Record<string, unknown> = {}) => {
    const bytes = archive(patch);
    const asset = { version, url: "https://github.com/test", digest: sha(bytes), size: bytes.length };
    vi.stubGlobal("fetch", async () => new Response(bytes));
    return stageHost(cfg, asset, vi.fn(), vi.fn());
  };
  return { cfg, metadata, previous, stage, archive, version };
}

function desktopMaintenance(versionToOffer = "1.1.0") {
  const { cfg, previous, archive, version } = desktopFixture(versionToOffer);
  const bytes = archive();
  const targetKey = standaloneName().replace("@ramulus-ai/host-", "");
  const file = `${standaloneName().replace("@ramulus-ai/", "ramulus-ai-")}-${version}.tgz`;
  const downloadUrl = `https://github.com/ramulus-ai/ramulus/releases/download/v${version}/${file}`;
  const channels = {
    schema: 1,
    channels: {
      stable: {
        version,
        tag: `v${version}`,
        desktop: { version, tag: `v${version}`, desktopHostProtocol: DESKTOP_HOST_PROTOCOL },
        host: {
          version,
          tag: `v${version}`,
          desktopHostProtocol: DESKTOP_HOST_PROTOCOL,
          targets: {
            [targetKey]: {
              name: file,
              url: downloadUrl,
              size: bytes.length,
              sha256: sha(bytes),
            },
          },
        },
      },
    },
  };
  const fetcher = vi.fn(async (url: string) => {
    if (url === downloadUrl) return new Response(bytes);
    if (url === "https://releases.ramulus.dev/channels.json") return Response.json(channels);
    throw new Error(`Unexpected release request: ${url}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const instance = {
    id: randomUUID(),
    hostId: randomUUID(),
    version: previous.version,
    managed: true,
    entryRevision: previous.build.revision,
    pid: 123,
    startedAt: Date.now(),
  };
  const observation = { kind: "connected" as const, instance, activeAgents: 0, pendingAgents: 0, busyJobs: 0 };
  const journal = readJournal(cfg.home);
  journal.managed = instance;
  const supervisor = join(dirname(cfg.entry), "supervisor.mjs");
  const dispatch = vi.fn((_op: unknown, target: MaintenanceTarget) => target);
  const preflight = vi.fn(async () => ({
    releaseVersion: version,
    maintenanceProtocol: 1,
    desktopHostProtocol: DESKTOP_HOST_PROTOCOL,
  }));
  const manager = new Maintenance({
    config: cfg,
    supervisor,
    supervisorRevision: fileRevision(supervisor),
    journal,
    persist: vi.fn(),
    current: () => true,
    available: () => true,
    observe: async () => ({ observation, status: serviceStatus(cfg, journal, observation, instance) }),
    preflight,
    dispatch,
    cancel: vi.fn(),
  });
  return {
    cfg,
    previous,
    archive,
    version,
    bytes,
    channels,
    fetcher,
    instance,
    observation,
    journal,
    dispatch,
    preflight,
    manager,
    downloadUrl,
  };
}

it("reviews the public version via channels.json, then stages the exact native archive once for the Desktop supervisor", async () => {
  const { cfg, previous, version, fetcher, instance, journal, dispatch, preflight, manager } = desktopMaintenance();
  const run = (command: HostMaintenanceCommand) =>
    manager.request(
      { type: "maintenance.request", requestId: randomUUID(), instanceId: instance.id, actor: "operator", command },
      async () => "approved",
      vi.fn(),
    );
  await run({ type: "status" });
  expect(fetcher).not.toHaveBeenCalled();
  const checked = await run({ type: "check" });
  if (!("status" in checked)) throw new Error("Check failed");
  expect(checked.status.source).toBe("desktop");
  expect(checked.status.update).toEqual({ kind: "download", version });
  const result = await run({ type: "review", action: "update", version, mode: "now" });
  if (!("status" in result) || !result.status.review) throw new Error("No review");
  expect(fetcher).toHaveBeenCalledOnce();
  const id = result.status.review.id;
  await run({ type: "apply", id });
  expect(journal.maintenance?.[0]).toMatchObject({ id, version, phase: "downloading" });
  await run({ type: "apply", id });
  await expect.poll(() => dispatch.mock.calls.length).toBe(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(preflight).toHaveBeenCalledOnce();
  const target = dispatch.mock.calls[0]?.[1];
  expect(target?.selection?.previous).toEqual(previous);
  expect(target?.selection?.active).toMatchObject({ version, build: target?.build });
  expect(selectedHostEntry(cfg)).toBeNull();
});

it("follows only confirmed Desktop selections and keeps Desktop and npm restarts independent", async () => {
  const { cfg, previous, stage } = desktopFixture();
  expect(desktopBundle(cfg.entry)).toBe(cfg.entry);
  expect(verifiedHostTarget(cfg, previous.build)).toBeNull();
  const active = await stage();
  expect(desktopBundle(active.build.entry)).toBeUndefined();
  expect(selectedHostEntry(cfg)).toBeNull();
  expect(() => verifiedHostTarget(cfg, active.build)).toThrow("integrity");
  saveSelection(cfg, active, previous);
  expect(selectedHostEntry(cfg, true)).toBe(active.build.entry);
  expect(verifiedHostTarget(cfg, active.build)).toEqual(active);
  const running = { ...cfg, entry: active.build.entry };
  expect(installSource(running)).toBe("desktop");
  expect(previousBuild(running)).toEqual(previous);
  const { desktopEntry: _bundle, electronAsNode: _electron, ...npm } = running;
  expect(installSource(npm)).toBe("npm");
  expect(selectedHostEntry(npm, true)).toBeNull();
  expect(() => selectedHostEntry({ ...npm, electronAsNode: true }, true)).toThrow("integrity");
  expect(olderBuild(cfg.entry, active.version, true)).toBe(true);
  expect(olderBuild(active.build.entry, previous.version, true)).toBe(false);
  expect(olderBuild(join(cfg.home, "missing.mjs"), active.version, true)).toBe(true);
  saveSelection(running, previous, active);
  expect(selectedHostEntry(cfg, true)).toBeNull();
  expect(previousBuild(cfg)).toBeNull();
});

it("keeps the verified selection but retires the rollback offer after a schema migration", async () => {
  const { cfg, previous, stage } = desktopFixture();
  const active = await stage();
  saveSelection(cfg, active, previous, true);
  expect(selectedHostEntry(cfg, true)).toBe(active.build.entry);
  expect(previousBuild({ ...cfg, entry: active.build.entry })).toBeNull();
});

it("keeps only the previous Desktop's verified lazy assets accessible across update, migration and rollback", async () => {
  const { cfg, previous, stage } = desktopFixture();
  const active = await stage();
  const oldWeb = join(dirname(previous.build.entry), "web");
  const newWeb = join(dirname(active.build.entry), "web");
  const chunk = join("assets", "MobileShell-DU-pBqmP.js");
  const read = previousDesktopWebAssets(cfg.home);
  expect(await read(newWeb, chunk)).toBeNull();
  saveSelection(cfg, active, previous, true);
  expect(await read(oldWeb, chunk)).toBeNull();
  expect((await read(newWeb, chunk))?.toString()).toBe(previous.version);
  expect((await read(newWeb, join("assets", "theme-Rq4bth4P.css")))?.toString()).toBe(previous.version);
  expect(await read(oldWeb, chunk)).toBeNull();
  for (const name of [
    "index.html",
    "sw.js",
    "assets/local.js",
    "assets/stale-DU-pBqmP.html",
    "../assets/MobileShell-DU-pBqmP.js",
  ]) {
    expect(await read(newWeb, name)).toBeNull();
  }
  writeFileSync(join(oldWeb, chunk), "substituted");
  expect(await read(newWeb, chunk)).toBeNull();
  writeFileSync(join(oldWeb, chunk), previous.version);
  saveSelection(cfg, previous, active);
  expect((await previousDesktopWebAssets(cfg.home)(oldWeb, chunk))?.toString()).toBe(active.version);
  expect(await previousDesktopWebAssets(cfg.home)(newWeb, chunk)).toBeNull();
});

it("blocks incompatible archives and changed cached files, including on a watchdog launch", async () => {
  const { cfg, previous, stage } = desktopFixture();
  for (const patch of [
    { desktopHostProtocol: undefined },
    { desktopHostProtocol: 2 },
    { distribution: "desktop" },
    { releaseVersion: "1.2.0" },
  ])
    await expect(stage(patch)).rejects.toThrow("integrity");
  const active = await stage();
  saveSelection(cfg, active, previous);
  writeFileSync(join(dirname(active.build.entry), "../cli/main.mjs"), "substituted");
  expect(() => selectedHostEntry(cfg, true)).toThrow("integrity");
  expect(() => verifiedHostTarget(cfg, active.build)).toThrow("integrity");
  writeFileSync(join(dirname(cfg.entry), "web/index.html"), "substituted");
  expect(() => verifyBuild(cfg, previous)).toThrow("integrity");
  writeFileSync(join(serviceDir(cfg.home), "desktop.json"), "{");
  expect(() => selectedHostEntry(cfg)).toThrow();
});

it("confirms the actual Desktop protocol and both builds before interrupting the running service", async () => {
  const { cfg, previous, stage } = desktopFixture();
  const active = await stage();
  const check = { releaseVersion: active.version, maintenanceProtocol: 1 };
  expect(compatibleTarget(cfg, check, active.version)).toBe(false);
  expect(compatibleTarget(cfg, { ...check, desktopHostProtocol: DESKTOP_HOST_PROTOCOL + 1 }, active.version)).toBe(
    false,
  );
  expect(compatibleTarget(cfg, { ...check, desktopHostProtocol: DESKTOP_HOST_PROTOCOL }, active.version)).toBe(true);
  expect(compatibleTarget(cfg, { ...check, desktopHostProtocol: DESKTOP_HOST_PROTOCOL }, previous.version)).toBe(false);
  expect(() => verifySwitch(cfg, { active, previous })).not.toThrow();
  writeFileSync(join(dirname(cfg.entry), "../cli/main.mjs"), "replaced while waiting");
  expect(() => verifySwitch(cfg, { active, previous })).toThrow("integrity");
});

it("lets a newer bundle take over only after authentication, even at a different installation path", async () => {
  const { cfg, metadata, previous, stage } = desktopFixture();
  const active = await stage();
  saveSelection(cfg, active, previous);
  const next = join(cfg.home, "new-desktop");
  const entry = join(next, "package/host/main.mjs");
  const nextConfig = { ...cfg, entry, desktopEntry: entry };
  fixture(next, "1.2.0", { ...metadata, releaseVersion: "1.2.0" });
  const bundle = snapshotBuild(nextConfig, entry, "1.2.0");
  expect(verifiedHostTarget(cfg, bundle.build)).toBeNull();
  expect(selectedHostEntry(nextConfig)).toBeNull();
  expect(selectedHostEntry(cfg)).toBe(active.build.entry);
  confirmBundledUpgrade(nextConfig, "1.2.0");
  expect(selectedHostEntry(nextConfig)).toBeNull();
  expect(() => selectedHostEntry(cfg)).toThrow("integrity");
  expect(previousBuild(nextConfig)).toBeNull();
});

function nightlyManifest(version: string, bytes = Buffer.from("test")) {
  const target = standaloneName().replace("@ramulus-ai/host-", "");
  const asset = {
    kind: "host",
    target,
    signing: "not-applicable",
    name: `ramulus-ai-host-${target}-${version}.tgz`,
    size: bytes.length,
    sha256: sha(bytes),
    url: nightlyArchiveUrl(version),
  };
  return {
    schema: 1,
    appId: "dev.ramulus.desktop.nightly",
    channel: "nightly",
    signing: { mac: true },
    sha: "a".repeat(40),
    version,
    standalone: true,
    summary: "Updates",
    desktopHostProtocol: DESKTOP_HOST_PROTOCOL,
    assets: [asset, { ...asset, name: "portable.tar.gz" }],
  };
}

it("binds Nightly updates to the current application and target, keeping the bundled Host on Desktop", async () => {
  const current = "1.0.0-nightly.99";
  const version = "1.0.0-nightly.100";
  const manifest = nightlyManifest(version);
  const asset = manifest.assets[0];
  if (!asset) throw new Error("missing fixture");
  expect(selectNightlyRelease(manifest, current, "npm")).toMatchObject({
    kind: "download",
    version,
    asset: { url: asset.url, digest: asset.sha256 },
  });
  for (const source of ["desktop", "desktop-host"] as const) {
    expect(selectNightlyRelease(manifest, current, source)).toEqual({ kind: "desktop", version });
  }
  expect(selectNightlyRelease({ ...manifest, standalone: false }, current, "npm")).toBeNull();
  expect(selectNightlyRelease(manifest, version, "npm")).toBeNull();
  expect(selectNightlyRelease(manifest, "1.1.0-nightly.201", "npm")).toBeNull();
  for (const change of [
    { version: "1.0.1" },
    { version: "1.0.1-nightly.1" },
    { channel: "stable" },
    { appId: "dev.ramulus.desktop" },
    { signing: { mac: false } },
    { assets: [asset, asset] },
    { assets: [] },
  ]) {
    expect(() => selectNightlyRelease({ ...manifest, ...change }, current, "npm")).toThrow("integrity");
  }
  for (const change of [
    { kind: "desktop" },
    { target: "unsupported" },
    { url: `${asset.url}?redirect=1` },
    { size: 0 },
    { sha256: "x" },
  ]) {
    expect(() => selectNightlyRelease({ ...manifest, assets: [{ ...asset, ...change }] }, current, "npm")).toThrow(
      "integrity",
    );
  }
  for (const official of ["1.0.0", "1.0.1-beta.1"]) {
    expect(() => compareReleases(official, version)).toThrow("integrity");
    expect(() => selectNightlyRelease(manifest, official, "npm")).toThrow("integrity");
  }
  expect(() => selectChannelRelease({ schema: 1, channels: {} }, current, "npm")).toThrow("integrity");
  expect(() => selectRelease([release("1.0.1")], current, "npm")).toThrow("integrity");
  const fetcher = vi.fn(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetcher);
  await expect(checkRelease(current, "npm")).rejects.toThrow("download");
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    "https://releases.ramulus.dev/nightly/manifest.json",
    expect.objectContaining({ redirect: "error" }),
  );
});

it("isolates Nightly Desktop patches from manual checks and the official feeds", async () => {
  const old = "1.0.0-nightly.99";
  const version = "1.0.1-nightly.100";
  expect(isForwardPatch(old, version)).toBe(true);
  for (const other of [old, "1.0.1-nightly.98", "1.1.0-nightly.101", "1.0.1", "1.0.1-beta.1"]) {
    expect(isForwardPatch(old, other)).toBe(false);
    expect(isForwardPatch(other, old)).toBe(false);
  }
  const { cfg, previous, archive } = desktopFixture(version, old);
  const bytes = archive({ buildSha: "a".repeat(40) });
  const manifest = nightlyManifest(version, bytes);
  for (const change of [
    { desktopHostProtocol: undefined },
    { desktopHostProtocol: DESKTOP_HOST_PROTOCOL + 1 },
    { standalone: false },
    { summary: "[important] Review before switching" },
  ])
    expect(selectNightlyRelease({ ...manifest, ...change }, old, "desktop-patch")).toBeNull();

  const instance = {
    id: randomUUID(),
    hostId: randomUUID(),
    version: old,
    managed: true,
    pid: 123,
    startedAt: Date.now(),
    entryRevision: previous.build.revision,
  };
  mkdirSync(join(cfg.home, "desktop"));
  writeFileSync(
    join(cfg.home, "desktop/shell-prefs.json"),
    JSON.stringify({
      autoUpgradeLocalHost: true,
      silentHostPatches: true,
      updateMode: "auto",
      updateChannel: "stable",
      updatePausedUntil: 0,
    }),
  );
  expect(patchConsent(cfg, old)).toBe(true);
  expect(patchConsent({ ...cfg, distribution: "stable" }, old)).toBe(false);
  expect(patchConsent(cfg, "1.0.0")).toBe(false);
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const payload = JSON.stringify({
    schema: 1,
    revision: 1,
    ttlHours: 1,
    issuedAt: Date.now() - 1000,
    disabled: [],
    rules: [{ channels: ["nightly"], hostPatch: { version, sha256: [sha(bytes)] } }],
  });
  const signature = sign("sha256", Buffer.from(payload), { key: keys.privateKey, dsaEncoding: "ieee-p1363" }).toString(
    "base64",
  );
  const fetcher = vi.fn(async (url: string) => {
    if (url === "https://releases.ramulus.dev/policy-v1.json") return Response.json({ payload, signature });
    if (url === "https://releases.ramulus.dev/nightly/manifest.json") return Response.json(manifest);
    if (url === nightlyArchiveUrl(version)) return new Response(bytes);
    throw new Error("Unexpected feed");
  });
  vi.stubGlobal("fetch", fetcher);
  const offer = await managedHostPatch(cfg, instance, key);
  if (!offer) throw Error("No Nightly patch");
  expect(offer.asset.nightlyDesktopSha).toBe(manifest.sha);
  const standalone = selectNightlyRelease(manifest, old, "npm");
  if (standalone?.kind !== "download") throw Error("Missing standalone archive");
  await expect(stageHost(cfg, standalone.asset, vi.fn(), vi.fn())).rejects.toThrow("integrity");
  await expect(stageHost(cfg, { ...offer.asset, nightlyDesktopSha: "b".repeat(40) }, vi.fn(), vi.fn())).rejects.toThrow(
    "integrity",
  );
  const active = await stageHost(cfg, offer.asset, vi.fn(), vi.fn());
  expect(active.nightlyDigest).toBe(sha(bytes));
  expect(() => verifyBuild(cfg, { ...active, nightlyDesktopSha: "c".repeat(40) })).toThrow("integrity");
  manifest.desktopHostProtocol++;
  await expect(
    preflightReplacement({
      config: cfg,
      build: active.build,
      selected: active,
      env: {},
      runtime: { node: process.execPath, electronAsNode: false },
      runningVersion: old,
      expectedHostId: undefined,
    }),
  ).rejects.toThrow("integrity");
  expect(selectedHostEntry(cfg)).toBeNull();
  expect(await managedHostPatch(cfg, instance, key)).toBeNull();
  fetcher
    .mockImplementationOnce(async () => Response.json({ payload, signature }))
    .mockRejectedValueOnce(new Error("offline"));
  await expect(managedHostPatch(cfg, instance, key)).rejects.toThrow("offline");
  expect(fetcher.mock.calls.some(([url]) => url.includes("channels.json") || url.includes("github.com"))).toBe(false);
});

it("checks a staged Nightly against the current feed before idle activation and fences incompatible rollback", async () => {
  const cfg: ServiceConfig = { ...config(), distribution: "nightly" };
  const old = "1.0.0-nightly.9";
  const version = "1.0.0-nightly.10";
  fixture(cfg.home, old, { releaseVersion: old, distribution: "npm" });
  const previous = snapshotBuild(cfg, cfg.entry, old);
  expect(installSource(cfg)).toBe("npm");
  expect(() => snapshotBuild({ ...cfg, distribution: "stable" }, cfg.entry, old)).toThrow("integrity");
  const dir = join(cfg.home, "candidate");
  fixture(dir, version, { releaseVersion: version, distribution: "npm" });
  execFileSync("tar", ["-czf", "target.tgz", "package"], { cwd: dir });
  const bytes = readFileSync(join(dir, "target.tgz"));
  const manifest = nightlyManifest(version, bytes);
  const result = selectNightlyRelease(manifest, old, "npm");
  if (result?.kind !== "download") throw new Error("missing update");
  const stage = () => stageHost(cfg, result.asset, vi.fn(), vi.fn());
  vi.stubGlobal("fetch", async () => Response.redirect("https://github.com/ramulus-ai/ramulus"));
  await expect(stage()).rejects.toThrow("integrity");
  vi.stubGlobal("fetch", async () => new Response(bytes));
  const active = await stage();
  expect(active.nightlyDigest).toBe(sha(bytes));
  const revoked = vi.fn(async () => Response.json(nightlyManifest(old)));
  vi.stubGlobal("fetch", revoked);
  await expect(
    preflightReplacement({
      config: cfg,
      build: active.build,
      selected: active,
      env: {},
      runtime: { node: process.execPath, electronAsNode: false },
      runningVersion: old,
      expectedHostId: undefined,
    }),
  ).rejects.toThrow("integrity");
  expect(revoked).toHaveBeenCalledTimes(1);
  expect(selectedHostEntry(cfg)).toBeNull();
  saveSelection(cfg, active, previous);
  const upgraded = { ...cfg, entry: active.build.entry };
  expect(selectedHostEntry(cfg, true)).toBe(active.build.entry);
  expect(previousBuild(upgraded)).toEqual(previous);
  saveSelection(cfg, active, previous, true);
  expect(previousBuild(upgraded)).toBeNull();
  expect(olderBuild(cfg.entry, version)).toBe(true);
  expect(olderBuild(cfg.entry, "1.0.0")).toBe(true);
});

it("restricts background updates to the current release line and explicit local consent", () => {
  expect(isForwardPatch("1.9.9", "1.9.10")).toBe(true);
  expect(isForwardPatch("1.0.0-beta.9", "1.0.0-beta.10")).toBe(true);
  for (const other of ["1.9.8", "1.9.9", "2.0.0", "1.10.0", "1.9.10-beta.1", "1.9.10-nightly.1"])
    expect(isForwardPatch("1.9.9", other)).toBe(false);
  const { cfg, instance, fetcher } = desktopMaintenance("1.0.1");
  mkdirSync(join(cfg.home, "desktop"));
  const prefs = {
    autoUpgradeLocalHost: true,
    silentHostPatches: true,
    updateMode: "notify",
    updateChannel: "stable",
    updatePausedUntil: 0,
  };
  for (const patch of [
    { silentHostPatches: false },
    { autoUpgradeLocalHost: false },
    { updateMode: "manual" },
    { updatePausedUntil: Date.now() + 30000 },
    { updateMode: null },
  ]) {
    writeFileSync(join(cfg.home, "desktop/shell-prefs.json"), JSON.stringify({ ...prefs, ...patch }));
    expect(patchConsent(cfg, instance.version)).toBe(false);
  }
  expect(fetcher).not.toHaveBeenCalled();
});

it("standalone patching needs both a service preference and a matching signed scope", async () => {
  const { cfg, instance, fetcher, bytes, version } = desktopMaintenance("1.0.1");
  const standalone = config();
  fixture(standalone.home, instance.version, { distribution: "npm", releaseVersion: instance.version });
  mkdirSync(serviceDir(standalone.home), { recursive: true });
  const file = join(serviceDir(standalone.home), "patches.json");
  expect(patchConsent(standalone, instance.version)).toBe(false);
  writeFileSync(file, JSON.stringify({ enabled: true }));
  expect(patchConsent(standalone, instance.version)).toBe(true);
  expect(patchConsent(cfg, instance.version)).toBe(false);
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pin = pair.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const feed = fetcher.getMockImplementation()!;
  let revision = 0;
  fetcher.mockImplementation(async (url: string) => {
    if (!url.endsWith("/policy-v1.json")) return feed(url);
    revision++;
    const scope = revision === 1 ? "desktop" : "all";
    const payload = JSON.stringify({
      schema: 1,
      ttlHours: 1,
      revision,
      issuedAt: Date.now(),
      disabled: [],
      rules: [{ hostPatch: { scope, version, sha256: [sha(bytes)] } }],
    });
    return Response.json({
      payload,
      signature: sign("sha256", Buffer.from(payload), { key: pair.privateKey, dsaEncoding: "ieee-p1363" }).toString(
        "base64",
      ),
    });
  });
  expect(await managedHostPatch(standalone, instance, pin)).toBeNull();
  expect((await managedHostPatch(standalone, instance, pin))?.asset.version).toBe(version);
  writeFileSync(file, JSON.stringify({ enabled: false }));
  expect(await managedHostPatch(standalone, instance, pin)).toBeNull();
  expect(revision).toBe(2);
});

it("stages only a signed and published patch, waits for idle and rejects withdrawal and replay", async () => {
  const { cfg, instance, fetcher, manager, observation, bytes, version, dispatch, journal, previous, channels } =
    desktopMaintenance("1.0.1");
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const signed = (revision: number, disabled: string[] = [], digest = sha(bytes)) => {
    const payload = JSON.stringify({
      schema: 1,
      revision,
      issuedAt: Date.now() - 100,
      ttlHours: 1,
      rules: [{ hostPatch: { version, sha256: [digest] } }],
      disabled,
    });
    const signature = sign("sha256", Buffer.from(payload), {
      key: keys.privateKey,
      dsaEncoding: "ieee-p1363",
    }).toString("base64");
    return { payload, signature };
  };
  const poll = () => managedHostPatch(cfg, instance, key);
  expect(await poll()).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
  mkdirSync(join(cfg.home, "desktop"));
  writeFileSync(
    join(cfg.home, "desktop/shell-prefs.json"),
    JSON.stringify({
      autoUpgradeLocalHost: true,
      silentHostPatches: true,
      updateMode: "notify",
      updateChannel: "stable",
      updatePausedUntil: 0,
    }),
  );
  const feed = fetcher.getMockImplementation()!;
  let envelope = signed(1, [], "f".repeat(64));
  fetcher.mockImplementation(async (url: string) =>
    url.endsWith("/policy-v1.json") ? Response.json(envelope) : feed(url),
  );
  expect(await poll()).toBeNull();
  envelope = signed(2);
  fetcher
    .mockImplementationOnce(async () => Response.json(envelope))
    .mockImplementationOnce(async () =>
      Response.json({
        ...channels,
        channels: { stable: { ...channels.channels.stable, important: true } },
      }),
    );
  expect(await poll()).toBeNull();
  const offer = await poll();
  if (!offer) throw Error("Missing signed offer");
  const verify = vi.fn(async () => "approved" as const);
  observation.activeAgents = 1;
  await manager.schedulePatch(instance.id, offer.asset, verify);
  await manager.schedulePatch(instance.id, offer.asset, verify);
  await expect.poll(() => dispatch.mock.calls.length).toBe(1);
  const [op, target] = dispatch.mock.calls[0]!;
  expect(op).toMatchObject({ action: "update", mode: "idle", phase: "waiting" });
  expect(target.automatic).toBe(true);
  expect(target.selection?.previous).toEqual(previous);
  expect(selectedHostEntry(cfg)).toBeNull();
  expect(samePatch(offer.asset, { ...offer.asset, digest: "b".repeat(64) })).toBe(false);
  const original = envelope;
  envelope = signed(3, ["hostPatch"]);
  expect(await poll()).toBeNull();
  envelope = original;
  await expect(poll()).rejects.toThrow(/Stale/);
  const id = journal.maintenance?.[0]?.id;
  if (!id) throw Error("Missing operation");
  manager.drop(id, "cancelled");
  await manager.schedulePatch(instance.id, offer.asset, verify);
  expect(journal.maintenance).toHaveLength(1);
  expect(manager.pending).toBe(false);
});
