import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { HostMaintenanceStatus } from "@ramulus/core";
import { DESKTOP_HOST_PROTOCOL, type LocalHostBuild } from "./index.ts";
import {
  compareReleases,
  isHostRelease,
  isNightlyHost,
  nightlyArchiveUrl,
  type ReleaseAsset,
  ReleaseError,
  standaloneName,
} from "./maintenance-feed.ts";
import { candidateBuild, fileRevision, readJson, type ServiceConfig, serviceDir, writeJson } from "./private-state.ts";

export interface VerifiedBuild {
  /** Only the original Desktop entry can be used as a bundled rollback target. */
  bundled?: true;
  build: LocalHostBuild;
  version: string;
  supervisorRevision: string;
  treeRevision: string;
  /** Recheck the exact authorized archive after an idle wait, before stopping a working Host. */
  nightlyDigest?: string;
  /** Commit pinned by the Nightly Desktop feed and the staged Host build manifest. */
  nightlyDesktopSha?: string;
  /** Only hashed, public Web chunks. A tab may lazy-load them long after the service switches. */
  webAssets?: Record<string, string>;
}

type Installed = { active: VerifiedBuild; previous: VerifiedBuild; newest: string; schemaAdvanced?: true };
type DesktopSelection = Installed | { bundledVersion: string };

export interface BuildSwitch {
  active: VerifiedBuild;
  previous: VerifiedBuild;
  restoring?: boolean;
}

/** The running Desktop may have been replaced while downloading or waiting for idle.
 * Check both trees before reserving activity so a failed start can still be recovered. */
export function verifySwitch(config: ServiceConfig, selection: BuildSwitch) {
  verifyBuild(config, selection.active);
  if (config.desktopEntry) verifyBuild(config, selection.previous);
}

function packageVersion(entry: string) {
  try {
    const root = dirname(dirname(entry));
    if (entry !== join(root, "host/main.mjs")) return null;
    const pkg = readJson<{ name: string; version: string; os?: string[]; cpu?: string[] }>(join(root, "package.json"));
    return pkg?.name === standaloneName() &&
      pkg.os?.[0] === process.platform &&
      pkg.cpu?.[0] === process.arch &&
      typeof pkg.version === "string" &&
      isHostRelease(pkg.version)
      ? pkg.version
      : null;
  } catch {
    return null;
  }
}

export function installSource(config: ServiceConfig): HostMaintenanceStatus["source"] {
  if (config.entry.endsWith(".ts")) return "development";
  if (config.desktopEntry || config.electronAsNode) return "desktop";
  return packageVersion(config.entry) ? "npm" : "custom";
}

interface BuildManifest {
  schemaVersion: number;
  hostEntry: string;
  supervisor: string;
  ptyHolder?: string | null;
  agentHolder?: string | null;
  releaseVersion?: string;
  buildSha?: string;
  distribution?: "desktop" | "npm";
  desktopHostProtocol?: number;
}

function manifestOf(entry: string) {
  return readJson<BuildManifest>(join(dirname(entry), "build-manifest.json"));
}

/** A file revision identifies a build, never its ordering. Keep unstamped development reloads intact. */
export function olderBuild(entry: string, running: string | undefined, desktop = false) {
  if (!running || !isHostRelease(running)) return false;
  if (!entry.endsWith(".mjs")) return desktop;
  try {
    const candidate = manifestOf(entry)?.releaseVersion ?? packageVersion(entry);
    if (!candidate || !isHostRelease(candidate)) return desktop || isNightlyHost(running);
    return isNightlyHost(candidate) !== isNightlyHost(running) || compareReleases(candidate, running) < 0;
  } catch {
    return desktop;
  }
}

export function desktopVersion(entry: string) {
  const manifest = manifestOf(entry);
  if (
    entry !== join(dirname(dirname(entry)), "host/main.mjs") ||
    manifest?.schemaVersion !== 1 ||
    manifest.distribution !== "desktop" ||
    manifest.desktopHostProtocol !== DESKTOP_HOST_PROTOCOL ||
    !manifest.releaseVersion ||
    !isHostRelease(manifest.releaseVersion)
  )
    throw new ReleaseError("integrity");
  return manifest.releaseVersion;
}

export function desktopBundle(entry: string) {
  if (!entry.endsWith("main.mjs")) return undefined;
  try {
    const path = realpathSync(entry);
    desktopVersion(path);
    return path;
  } catch {
    return undefined;
  }
}

// The release digest authenticates the archive. Pin every unpacked file, including native modules,
// so a cached directory or a rollback cannot substitute files omitted from the build manifest.
function treeRevision(root: string, bundled = false, assets?: Record<string, string>): string {
  const hash = createHash("sha256");
  function visit(dir: string, prefix: string) {
    const names = bundled && !prefix ? ["builtins", "cli", "host", "runtimes"] : readdirSync(dir).sort();
    for (const name of names) {
      const file = join(dir, name);
      const stat = lstatSync(file);
      const key = prefix + name;
      if (stat.isDirectory()) {
        hash.update(`D:${key}\0`);
        visit(file, `${key}/`);
      } else if (stat.isFile()) {
        const bytes = readFileSync(file);
        hash.update(`F:${key}\0${stat.size}\0`).update(bytes);
        if (assets && prefix === "host/web/assets/" && webChunk.test(name) && bytes.length <= maxChunkSize) {
          assets[name] = createHash("sha256").update(bytes).digest("hex");
        }
      } else throw new ReleaseError("integrity");
    }
  }
  visit(root, "");
  return hash.digest("hex");
}

function inspectBuild(config: ServiceConfig, entry: string, version: string) {
  const bundled = entry === config.desktopEntry;
  if (
    isNightlyHost(version) !== (config.distribution === "nightly") ||
    (config.distribution === "nightly" &&
      config.desktopEntry &&
      !bundled &&
      !isNightlyHost(desktopVersion(config.desktopEntry)))
  )
    throw new ReleaseError("integrity");
  if ((bundled ? desktopVersion(entry) : packageVersion(entry)) !== version) throw new ReleaseError("integrity");
  const root = dirname(dirname(entry));
  const manifest = manifestOf(entry);
  const build = candidateBuild({ ...config, entry });
  const supervisorRevision = fileRevision(join(root, "host/supervisor.mjs"));
  if (
    !build ||
    build.entry !== entry ||
    !supervisorRevision ||
    manifest?.schemaVersion !== 1 ||
    (isNightlyHost(version) &&
      (manifest.releaseVersion !== version || manifest.distribution !== (bundled ? "desktop" : "npm"))) ||
    (config.desktopEntry &&
      (manifest.releaseVersion !== version ||
        manifest.desktopHostProtocol !== DESKTOP_HOST_PROTOCOL ||
        manifest.distribution !== (bundled ? "desktop" : "npm"))) ||
    manifest.hostEntry !== fileRevision(entry) ||
    manifest.supervisor !== supervisorRevision ||
    (typeof manifest.ptyHolder === "string" &&
      manifest.ptyHolder !== fileRevision(join(root, "host/pty-holder.mjs"))) ||
    (typeof manifest.agentHolder === "string" &&
      manifest.agentHolder !== fileRevision(join(root, "host/agent-holder.mjs"))) ||
    realpathSync(root) !== root
  )
    throw new ReleaseError("integrity");
  if (bundled) return { build, version, supervisorRevision, bundled: true as const };
  const platform = `${process.platform}-${process.arch}`;
  const sqlite = standaloneName().endsWith("-musl") ? `linuxmusl-${process.arch}` : platform;
  const runtime = readJson<{ platform?: string; arch?: string }>(join(root, "runtimes/manifest.json"));
  if (runtime?.platform !== process.platform || runtime.arch !== process.arch) throw new ReleaseError("integrity");
  for (const relative of [
    "start.mjs",
    "host/web/index.html",
    "cli/main.mjs",
    "runtimes/manifest.json",
    "host/mcp-code-worker.mjs",
    "host/wal-checkpoint-worker.mjs",
    `node_modules/better-sqlite3/prebuilds/${sqlite}.node`,
    `node_modules/node-pty/prebuilds/${platform}/pty.node`,
    "node_modules/better-sqlite3/package.json",
    "node_modules/node-pty/package.json",
  ]) {
    if (!lstatSync(join(root, relative)).isFile()) throw new ReleaseError("integrity");
  }
  if (!lstatSync(join(root, "builtins")).isDirectory()) throw new ReleaseError("integrity");
  return { build, version, supervisorRevision };
}

export function snapshotBuild(config: ServiceConfig, entry: string, version: string): VerifiedBuild {
  const metadata = inspectBuild(config, entry, version);
  const webAssets = config.desktopEntry ? {} : undefined;
  const revision = treeRevision(dirname(dirname(entry)), metadata.bundled, webAssets);
  return { ...metadata, treeRevision: revision, ...(webAssets ? { webAssets } : {}) };
}

export function verifyBuild(config: ServiceConfig, expected: VerifiedBuild, full = true) {
  try {
    const actual = inspectBuild(config, expected.build.entry, expected.version);
    if (config.desktopEntry && !actual.bundled) {
      const root = dirname(dirname(actual.build.entry));
      const dir = join(realpathSync(config.home), "host-service", "builds");
      const name = basename(root);
      if (
        dirname(root) !== dir ||
        (config.distribution === "nightly" &&
          (!expected.nightlyDesktopSha ||
            !/^[a-f0-9]{40}$/.test(expected.nightlyDesktopSha) ||
            manifestOf(actual.build.entry)?.buildSha !== expected.nightlyDesktopSha ||
            !expected.nightlyDigest ||
            !/^[a-f0-9]{64}$/.test(expected.nightlyDigest) ||
            !name.startsWith(`${actual.version}-${expected.nightlyDigest}`))) ||
        !name.startsWith(`${actual.version}-`) ||
        !/^[a-f0-9]{64}(?:-[a-f0-9-]{36})?$/.test(name.slice(actual.version.length + 1))
      )
        throw new ReleaseError("integrity");
    }
    if (
      actual.bundled === expected.bundled &&
      actual.build.revision === expected.build.revision &&
      actual.supervisorRevision === expected.supervisorRevision &&
      /^[a-f0-9]{64}$/.test(expected.treeRevision) &&
      (!full || treeRevision(dirname(dirname(actual.build.entry)), actual.bundled) === expected.treeRevision)
    )
      return expected;
  } catch {
    // Invalid or missing files cannot authorize a version switch.
  }
  throw new ReleaseError("integrity");
}

const selectionFile = (config: ServiceConfig) =>
  join(serviceDir(config.home), config.desktopEntry || config.electronAsNode ? "desktop.json" : "standalone.json");

const webChunk = /^[\w][\w.-]*-[\w-]{8}\.(?:js|mjs|css|woff2|wasm)$/;
const maxChunkSize = 16 * 1024 ** 2;

/** The running Host can serve an old tab's missing immutable chunks without switching its
 * service worker or reloading unsaved work. Never fall back for HTML, API routes or sw.js. */
export function previousDesktopWebAssets(home: string) {
  let pinned: { root: string; previous: VerifiedBuild } | undefined;
  return async (root: string, relative: string) => {
    const name = basename(relative);
    if (!webChunk.test(name) || relative !== join("assets", name)) return null;
    try {
      if (!pinned) {
        const record = readJson<DesktopSelection>(join(serviceDir(home), "desktop.json"));
        if (!record || !("active" in record) || join(dirname(record.active.build.entry), "web") !== root) return null;
        pinned = { root, previous: record.previous };
      }
      const expected = pinned.previous.webAssets?.[name];
      if (root !== pinned.root || !expected || !/^[a-f0-9]{64}$/.test(expected)) return null;
      const file = join(dirname(pinned.previous.build.entry), "web", "assets", name);
      const stat = await lstat(file);
      const expectedCanonical = join(await realpath(dirname(file)), name);
      if (!stat.isFile() || stat.size > maxChunkSize || (await realpath(file)) !== expectedCanonical) return null;
      const bytes = await readFile(file);
      return createHash("sha256").update(bytes).digest("hex") === expected ? bytes : null;
    } catch {
      // A later Desktop installation can legitimately remove the previous bundle.
      return null;
    }
  };
}

export function saveSelection(
  config: ServiceConfig,
  active: VerifiedBuild,
  previous: VerifiedBuild,
  schemaAdvanced = false,
) {
  const newest = compareReleases(active.version, previous.version) > 0 ? active.version : previous.version;
  writeJson(selectionFile(config), { active, previous, newest, ...(schemaAdvanced ? { schemaAdvanced: true } : {}) });
}

/** Once a newer bundled Host has actually started, an older Desktop must not resurrect the cache.
 * A receipt is only needed for installations which have used independent Host updates. */
export function confirmBundledUpgrade(config: ServiceConfig, version: string) {
  if (!config.desktopEntry || config.entry !== config.desktopEntry) return;
  const file = selectionFile(config);
  const record = readJson<DesktopSelection>(file);
  if (
    record &&
    compareReleases(version, "bundledVersion" in record ? record.bundledVersion : record.active.version) > 0
  )
    writeJson(file, { bundledVersion: version });
}

/** Validate a reviewed target immediately before execution. A cached Desktop Host must
 * also match the original receipt on a watchdog or operator restart without a review. */
export function verifiedHostTarget(config: ServiceConfig, build: LocalHostBuild, selected?: VerifiedBuild) {
  if (!selected && !config.desktopEntry) return null;
  // A new Desktop installation can move the resources directory. Never treat the writable
  // download cache as an installation, even if someone edits its distribution metadata.
  if (!selected && !build.entry.startsWith(join(realpathSync(config.home), "host-service", "builds") + sep)) {
    const manifest = inspectBuild({ ...config, desktopEntry: build.entry }, build.entry, desktopVersion(build.entry));
    if (manifest.build.revision !== build.revision) throw new ReleaseError("integrity");
    return null;
  }
  const expected = selected ?? readJson<Installed>(selectionFile(config))?.active;
  if (!expected || expected.build.entry !== build.entry || expected.build.revision !== build.revision)
    throw new ReleaseError("integrity");
  return verifyBuild(config, expected);
}

export function previousBuild(config: ServiceConfig) {
  try {
    const record = readJson<Installed>(selectionFile(config));
    if (
      !record?.active ||
      record.schemaAdvanced ||
      record.active.build.entry !== config.entry ||
      compareReleases(record.previous.version, record.active.version) >= 0
    )
      return null;
    return verifyBuild(config, record.previous, false);
  } catch {
    return null;
  }
}

export function buildEnv(entry: string) {
  const root = dirname(dirname(entry));
  return {
    RAMULUS_WEB_DIST: join(root, "host/web"),
    RAMULUS_BUILTINS_DIR: join(root, "builtins"),
    RAMULUS_BUNDLED_RUNTIMES_DIR: join(root, "runtimes"),
  };
}

/** A later launch through an older Desktop or npm shim must not silently undo a reviewed switch. */
export function selectedHostEntry(config: ServiceConfig, full = false) {
  if (!existsSync(selectionFile(config))) return null;
  // A missing stamp must not silently reactivate an older bundled Host after a reviewed switch.
  if (config.electronAsNode && !config.desktopEntry) throw new ReleaseError("integrity");
  const invoked = config.desktopEntry ? desktopVersion(config.desktopEntry) : packageVersion(config.entry);
  if (!invoked) return null;
  if (isNightlyHost(invoked) !== (config.distribution === "nightly")) throw new ReleaseError("integrity");
  const record = readJson<DesktopSelection>(selectionFile(config));
  if (!record) throw new ReleaseError("integrity");
  if ("bundledVersion" in record) {
    if (!config.desktopEntry || compareReleases(invoked, record.bundledVersion) < 0)
      throw new ReleaseError("integrity");
    return null;
  }
  if (config.desktopEntry) {
    // A newly installed Desktop can supersede the selection. Never let an older bundle undo it.
    const order = compareReleases(invoked, record.active.version);
    if (order > 0 || (order === 0 && record.active.bundled)) return null;
    if (record.active.bundled) throw new ReleaseError("integrity");
  } else if (compareReleases(invoked, record.newest) > 0) return null;
  return verifyBuild(config, record.active, full).build.entry;
}

const TRUSTED_REDIRECT_ORIGINS = new Set([
  "https://releases.ramulus.dev",
  "https://github.com",
  "https://release-assets.githubusercontent.com",
  "https://objects.githubusercontent.com",
]);

async function openArchiveStream(url: string, immutable = false) {
  const signal = AbortSignal.timeout(300_000);
  let current = url;
  for (let hop = 0; hop < 3; hop += 1) {
    const response = await fetch(current, { redirect: "manual", signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      if (immutable) throw new ReleaseError("integrity");
      const location = new URL(response.headers.get("location") ?? "", current);
      if (!TRUSTED_REDIRECT_ORIGINS.has(location.origin) || location.username || location.password)
        throw new ReleaseError("integrity");
      current = location.toString();
      continue;
    }
    if (!response.ok || !response.body) throw new ReleaseError("download");
    return response.body;
  }
  throw new ReleaseError("integrity");
}

async function archiveStream(asset: ReleaseAsset) {
  try {
    return await openArchiveStream(asset.url, isNightlyHost(asset.version));
  } catch (error) {
    if (error instanceof ReleaseError && error.reason === "integrity") throw error;
    if (asset.fallbackUrl && asset.fallbackUrl !== asset.url) {
      return await openArchiveStream(asset.fallbackUrl);
    }
    throw error instanceof ReleaseError ? error : new ReleaseError("download");
  }
}

export function safePackagePath(name: string) {
  if (!name.startsWith("package/") || /[\\:\p{Cc}]/u.test(name)) return false;
  return name
    .replace(/\/$/, "")
    .split("/")
    .every((part) => part.length > 0 && part !== "." && part !== "..");
}

export async function stageHost(
  config: ServiceConfig,
  asset: ReleaseAsset,
  progress: (completed: number, total: number) => void,
  verifying: () => void,
): Promise<VerifiedBuild> {
  const nightly = config.distribution === "nightly";
  if (
    nightly !== isNightlyHost(asset.version) ||
    (nightly &&
      ((config.desktopEntry
        ? !asset.nightlyDesktopSha
        : config.electronAsNode || asset.nightlyDesktopSha !== undefined) ||
        asset.fallbackUrl !== undefined ||
        asset.url !== nightlyArchiveUrl(asset.version)))
  ) {
    throw new ReleaseError("integrity");
  }
  const dir = resolve(serviceDir(config.home), "builds");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const scratch = realpathSync(await mkdtemp(join(dir, "stage-")));
  const archive = join(scratch, "host.tgz");
  try {
    const hash = createHash("sha256");
    let size = 0;
    await pipeline(
      await archiveStream(asset),
      async function* (body) {
        for await (const chunk of body) {
          size += chunk.length;
          if (size > asset.size) throw new ReleaseError("integrity");
          hash.update(chunk);
          progress(size, asset.size);
          yield chunk;
        }
      },
      createWriteStream(archive, { flags: "wx", mode: 0o600 }),
    );
    verifying();
    if (size !== asset.size || hash.digest("hex") !== asset.digest) throw new ReleaseError("integrity");
    const tar =
      process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32/tar.exe") : "/usr/bin/tar";
    const opts = {
      cwd: scratch,
      timeout: 90_000,
      maxBuffer: 16 * 1024 ** 2,
      windowsHide: true,
      env: { ...process.env, TAR_OPTIONS: "" },
    };
    const run = promisify(execFile);
    // A native Host tarball contains only plain files and directories beneath package/.
    const listing = await run(tar, ["-tzf", archive], opts);
    const names = listing.stdout.trimEnd().split(/\r?\n/);
    if (!names.every(safePackagePath) || new Set(names).size !== names.length) throw new ReleaseError("integrity");
    const details = await run(tar, ["-tvzf", archive], opts);
    const lines = details.stdout.trimEnd().split(/\r?\n/);
    if (lines.length !== names.length || lines.some((line) => !/^[-d]/.test(line))) throw new ReleaseError("integrity");
    await run(tar, ["-xzf", archive], opts);
    const root = join(scratch, "package");
    const staged = snapshotBuild(config, join(root, "host/main.mjs"), asset.version);
    if (asset.nightlyDesktopSha && manifestOf(staged.build.entry)?.buildSha !== asset.nightlyDesktopSha)
      throw new ReleaseError("integrity");
    let dest = join(realpathSync(dir), `${asset.version}-${asset.digest}`);
    const target = () => ({
      ...staged,
      ...(nightly ? { nightlyDigest: asset.digest } : {}),
      ...(asset.nightlyDesktopSha ? { nightlyDesktopSha: asset.nightlyDesktopSha } : {}),
      build: { ...staged.build, entry: join(dest, "host/main.mjs") },
    });
    if (existsSync(dest)) {
      try {
        return verifyBuild(config, target());
      } catch {
        // A fresh verified download can recover from a damaged cache. Preserve the suspect
        // directory untouched, even if a previous selection still points to it.
        dest = `${dest}-${randomUUID()}`;
      }
    }
    await rename(root, dest);
    return verifyBuild(config, target(), false);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
