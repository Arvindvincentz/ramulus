import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { HostMaintenanceStatus } from "@ramulus/core";
import type { LocalHostBuild } from "./index.ts";
import { candidateBuild, fileRevision, readJson, type ServiceConfig, serviceDir, writeJson } from "./private-state.ts";

const releases = "https://api.github.com/repos/ramulus-ai/ramulus/releases?per_page=100";
const downloads = "https://github.com/ramulus-ai/ramulus/releases/download/";
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.(0|[1-9]\d{0,8}))?$/;

export interface ReleaseAsset {
  version: string;
  url: string;
  size: number;
  digest: string;
}

export interface StandaloneBuild {
  build: LocalHostBuild;
  version: string;
  supervisorRevision: string;
  treeRevision: string;
}

type Installed = { active: StandaloneBuild; previous: StandaloneBuild; newest: string };

export class ReleaseError extends Error {
  readonly reason: "integrity" | "download";
  constructor(reason: "integrity" | "download") {
    super(reason);
    this.reason = reason;
  }
}

function compare(a: string, b: string) {
  const parts = (v: string) => {
    const match = versionPattern.exec(v);
    if (!match) throw new ReleaseError("integrity");
    return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ? Number(match[4]) : Infinity];
  };
  const right = parts(b);
  for (const [i, n] of parts(a).entries()) if (n !== right[i]) return n - (right[i] ?? 0);
  return 0;
}

let name: string | undefined;
export function standaloneName() {
  if (name) return name;
  const header =
    process.platform === "linux"
      ? (process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header
      : null;
  const suffix = header ? (header.glibcVersionRuntime ? "-gnu" : "-musl") : "";
  name = `@ramulus-ai/host-${process.platform}-${process.arch}${suffix}`;
  return name;
}

type Release = {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  immutable?: boolean;
  assets?: { name: string; size: number; digest: string; browser_download_url: string }[];
};

/** Same provenance and channel rules as the npm launcher, targeting the native Host archive only. */
export function selectRelease(feed: Release[], current: string, source: "npm" | "desktop") {
  const prefix = source === "npm" ? "npm-v" : "v";
  const newer = feed
    .flatMap((entry) => {
      if (
        entry?.immutable !== true ||
        entry.draft !== false ||
        typeof entry.tag_name !== "string" ||
        !entry.tag_name.startsWith(prefix)
      )
        return [];
      const version = entry.tag_name.slice(prefix.length);
      if (!versionPattern.test(version) || compare(version, current) <= 0) return [];
      if (entry.prerelease !== version.includes("-beta.") || (!current.includes("-beta.") && entry.prerelease))
        return [];
      return [{ entry, version }];
    })
    .sort((a, b) => compare(b.version, a.version))[0];
  if (!newer) return null;
  const { entry, version } = newer;
  if (source === "desktop") return { kind: "desktop" as const, version };
  const file = `${standaloneName().replace("@ramulus-ai/", "ramulus-ai-")}-${version}.tgz`;
  const matches = entry.assets?.filter((item) => item?.name === file);
  const asset = matches?.length === 1 ? matches[0] : null;
  const url = `${downloads}npm-v${version}/${file}`;
  if (
    !asset ||
    asset.browser_download_url !== url ||
    !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > 1024 ** 3
  )
    throw new ReleaseError("integrity");
  return {
    kind: "download" as const,
    version,
    asset: { version, url, size: asset.size, digest: asset.digest.slice(7) },
  };
}

export async function checkRelease(current: string, source: "npm" | "desktop") {
  const response = await fetch(releases, { signal: AbortSignal.timeout(15_000), redirect: "error" });
  if (!response.ok || !response.body) throw new ReleaseError("download");
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 8 * 1024 ** 2) throw new ReleaseError("integrity");
    parts.push(chunk);
  }
  const feed = JSON.parse(Buffer.concat(parts).toString("utf8"));
  if (!Array.isArray(feed) || feed.length > 100) throw new ReleaseError("integrity");
  return selectRelease(feed, current, source);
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
      versionPattern.test(pkg.version)
      ? pkg.version
      : null;
  } catch {
    return null;
  }
}

export function installSource(config: ServiceConfig): HostMaintenanceStatus["source"] {
  if (config.entry.endsWith(".ts")) return "development";
  if (config.electronAsNode) return "desktop";
  return packageVersion(config.entry) ? "npm" : "custom";
}

// The release digest authenticates the archive. Pin every unpacked file, including native modules,
// so a cached directory or a rollback cannot substitute files omitted from the build manifest.
function treeRevision(root: string): string {
  const hash = createHash("sha256");
  function visit(dir: string, prefix: string) {
    for (const name of readdirSync(dir).sort()) {
      const file = join(dir, name);
      const stat = lstatSync(file);
      const key = prefix + name;
      if (stat.isDirectory()) {
        hash.update(`D:${key}\0`);
        visit(file, `${key}/`);
      } else if (stat.isFile()) {
        hash.update(`F:${key}\0${stat.size}\0`).update(readFileSync(file));
      } else throw new ReleaseError("integrity");
    }
  }
  visit(root, "");
  return hash.digest("hex");
}

function inspectBuild(config: ServiceConfig, entry: string, version: string) {
  if (packageVersion(entry) !== version) throw new ReleaseError("integrity");
  const root = dirname(dirname(entry));
  const manifest = readJson<{ schemaVersion: number; hostEntry: string; supervisor: string }>(
    join(root, "host/build-manifest.json"),
  );
  const build = candidateBuild({ ...config, entry });
  const supervisorRevision = fileRevision(join(root, "host/supervisor.mjs"));
  if (
    !build ||
    build.entry !== entry ||
    !supervisorRevision ||
    manifest?.schemaVersion !== 1 ||
    manifest.hostEntry !== fileRevision(entry) ||
    manifest.supervisor !== supervisorRevision ||
    realpathSync(root) !== root
  )
    throw new ReleaseError("integrity");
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

export function standaloneBuild(config: ServiceConfig, entry: string, version: string): StandaloneBuild {
  const metadata = inspectBuild(config, entry, version);
  return { ...metadata, treeRevision: treeRevision(dirname(dirname(entry))) };
}

export function verifyStandalone(config: ServiceConfig, expected: StandaloneBuild, full = true) {
  try {
    const actual = inspectBuild(config, expected.build.entry, expected.version);
    if (
      actual.build.revision === expected.build.revision &&
      actual.supervisorRevision === expected.supervisorRevision &&
      /^[a-f0-9]{64}$/.test(expected.treeRevision) &&
      (!full || treeRevision(dirname(dirname(actual.build.entry))) === expected.treeRevision)
    )
      return expected;
  } catch {
    // Invalid or missing files cannot authorize a version switch.
  }
  throw new ReleaseError("integrity");
}

const selectionFile = (config: ServiceConfig) => join(serviceDir(config.home), "standalone.json");

export function saveSelection(config: ServiceConfig, active: StandaloneBuild, previous: StandaloneBuild) {
  const newest = compare(active.version, previous.version) > 0 ? active.version : previous.version;
  writeJson(selectionFile(config), { active, previous, newest });
}

export function previousBuild(config: ServiceConfig) {
  try {
    const record = readJson<Installed>(selectionFile(config));
    if (
      !record ||
      record.active.build.entry !== config.entry ||
      compare(record.previous.version, record.active.version) >= 0
    )
      return null;
    return verifyStandalone(config, record.previous, false);
  } catch {
    return null;
  }
}

export function standaloneEnv(entry: string) {
  const root = dirname(dirname(entry));
  return {
    RAMULUS_WEB_DIST: join(root, "host/web"),
    RAMULUS_BUILTINS_DIR: join(root, "builtins"),
    RAMULUS_BUNDLED_RUNTIMES_DIR: join(root, "runtimes"),
  };
}

/** A later launch through an older npm shim must not silently undo the reviewed switch. */
export function selectedStandalone(config: ServiceConfig, full = false) {
  if (!existsSync(selectionFile(config))) return null;
  const invoked = packageVersion(config.entry);
  if (!invoked || config.electronAsNode) return null;
  const record = readJson<Installed>(selectionFile(config));
  if (!record || compare(invoked, record.newest) > 0) return null;
  return verifyStandalone(config, record.active, full).build.entry;
}

async function archiveStream(url: string) {
  const signal = AbortSignal.timeout(300_000);
  let response = await fetch(url, { redirect: "manual", signal });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel();
    const location = new URL(response.headers.get("location") ?? "", url);
    if (
      !["https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"].includes(
        location.origin,
      ) ||
      location.username ||
      location.password
    )
      throw new ReleaseError("integrity");
    response = await fetch(location, { redirect: "error", signal });
  }
  if (!response.ok || !response.body) throw new ReleaseError("download");
  return response.body;
}

export function safePackagePath(name: string) {
  if (!name.startsWith("package/") || /[\\:\p{Cc}]/u.test(name)) return false;
  return name
    .replace(/\/$/, "")
    .split("/")
    .every((part) => part.length > 0 && part !== "." && part !== "..");
}

export async function stageStandalone(
  config: ServiceConfig,
  asset: ReleaseAsset,
  progress: (completed: number, total: number) => void,
  verifying: () => void,
): Promise<StandaloneBuild> {
  const dir = resolve(serviceDir(config.home), "builds");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const scratch = realpathSync(await mkdtemp(join(dir, "stage-")));
  const archive = join(scratch, "host.tgz");
  try {
    const hash = createHash("sha256");
    let size = 0;
    await pipeline(
      await archiveStream(asset.url),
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
    const staged = standaloneBuild(config, join(root, "host/main.mjs"), asset.version);
    let dest = join(realpathSync(dir), `${asset.version}-${asset.digest}`);
    const target = () => ({ ...staged, build: { ...staged.build, entry: join(dest, "host/main.mjs") } });
    if (existsSync(dest)) {
      try {
        return verifyStandalone(config, target());
      } catch {
        // A fresh verified download can recover from a damaged cache. Preserve the suspect
        // directory untouched, even if a previous selection still points to it.
        dest = `${dest}-${randomUUID()}`;
      }
    }
    await rename(root, dest);
    return verifyStandalone(config, target(), false);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
