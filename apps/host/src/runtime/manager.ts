// Managed Runtime Layer: private toolchain management under `<RAMULUS_HOME>/runtimes/` with
// `<RAMULUS_HOME>/runtimes/bin/` shims (bun/bunx/npx, uv/uvx, rg, git, ffmpeg), deterministic
// discovery precedence, atomic on-demand installation, and clean child-process PATH injection.

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  type Dirent,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  isWindowsLauncher,
  prepareAgentSpawn,
  windowsCandidates,
  windowsDirectories,
  windowsEnv,
} from "@ramulus/agents";
import {
  MANAGED_RUNTIME_IDS,
  type ManagedRuntimeId,
  type RuntimeInstallInput,
  type RuntimeInstallResult,
  type RuntimeMirrorPreset,
  type RuntimeStatusEntry,
} from "@ramulus/core";
import { batchPath } from "../util/paths.ts";
import { androidSdkRoot } from "./android-sdk.ts";

export const RUNTIME_SHIM_MARKER = "ramulus-managed-runtime-shim";

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 5_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const STATUS_CACHE_TTL_MS = 30_000;
const RIPGREP_VERSION = "14.1.1";
const MINGIT_VERSION = "2.47.1";
const DEFAULT_CN_GH_MIRROR_PREFIX = "https://gh-proxy.com/";

interface ManagedRuntimeSpec {
  readonly id: ManagedRuntimeId;
  readonly command: string;
  readonly aliases: readonly string[];
  readonly envOverride: string;
  readonly required: boolean;
  readonly versionArgs: readonly string[];
  readonly sizeHintMb: number;
  /** When active via bundled/managed, prefer managed bin dir before system PATH. */
  readonly preferManagedWhenActive: boolean;
}

const MANAGED_RUNTIME_SPECS: Record<ManagedRuntimeId, ManagedRuntimeSpec> = {
  bun: {
    id: "bun",
    command: "bun",
    aliases: ["bunx", "npx"],
    envOverride: "RAMULUS_BUN_BIN",
    required: true,
    versionArgs: ["--version"],
    sizeHintMb: 35,
    preferManagedWhenActive: true,
  },
  uv: {
    id: "uv",
    command: "uv",
    aliases: ["uvx"],
    envOverride: "RAMULUS_UV_BIN",
    required: true,
    versionArgs: ["--version"],
    sizeHintMb: 14,
    preferManagedWhenActive: true,
  },
  rg: {
    id: "rg",
    command: "rg",
    aliases: [],
    envOverride: "RAMULUS_RG_BIN",
    required: true,
    versionArgs: ["--version"],
    sizeHintMb: 2,
    preferManagedWhenActive: true,
  },
  git: {
    id: "git",
    command: "git",
    aliases: [],
    envOverride: "RAMULUS_GIT_BIN",
    required: true,
    versionArgs: ["--version"],
    sizeHintMb: 25,
    preferManagedWhenActive: false,
  },
  ffmpeg: {
    id: "ffmpeg",
    command: "ffmpeg",
    aliases: [],
    envOverride: "RAMULUS_FFMPEG_BIN",
    required: false,
    versionArgs: ["-version"],
    sizeHintMb: 45,
    preferManagedWhenActive: false,
  },
};

export interface RuntimeDownloadSpec {
  readonly url: string;
  readonly archiveFormat: "zip" | "tar.gz" | "tar.xz";
  readonly preserveTree?: boolean;
  readonly sha256?: string;
}

export type RuntimeCustomInstaller = (ctx: {
  runtimeId: ManagedRuntimeId;
  mirror: RuntimeMirrorPreset;
  stagingDir: string;
  platform: NodeJS.Platform;
  arch: string;
  signal?: AbortSignal;
}) => Promise<{ binaryPath?: string; payloadDir?: string } | undefined>;

export type RuntimeArchiveExtractor = (ctx: {
  archivePath: string;
  extractDir: string;
  format: RuntimeDownloadSpec["archiveFormat"];
  signal?: AbortSignal;
}) => Promise<void>;

export interface RuntimeManagerOptions {
  /** Directory storing Host-managed runtimes (`<RAMULUS_HOME>/runtimes`). */
  runtimesDir: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Override bundled runtimes directory (set `null` to disable auto-detection in tests). */
  bundledRuntimesDir?: string | null;
  /** Inject custom fetch implementation for deterministic unit tests. */
  fetch?: typeof fetch;
  /** Inject custom archive extractor for deterministic unit tests. */
  extractArchive?: RuntimeArchiveExtractor;
  /** Inject custom installer hook for deterministic unit tests (stages binary into `stagingDir`). */
  installer?: RuntimeCustomInstaller;
  now?: () => number;
}

export interface ResolveRuntimeEnvOptions {
  extraPrependDirs?: readonly string[];
  preferManaged?: boolean;
}

function pathDelimiter(platform: NodeJS.Platform): string {
  return platform === "win32" ? ";" : ":";
}

function getEnvPathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return windowsEnv(env, "PATH") ?? "";
  }
  return env.PATH ?? "";
}

function setEnvPathValue(env: NodeJS.ProcessEnv, value: string, platform: NodeJS.Platform): void {
  if (platform === "win32") {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === "path" && key !== "PATH") delete env[key];
    }
  }
  env.PATH = value;
}

function normalizeComparePath(p: string, platform: NodeJS.Platform): string {
  const resolved = resolve(p);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isRegularFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(p: string, platform: NodeJS.Platform): boolean {
  if (!isRegularFile(p)) return false;
  if (platform === "win32") return isWindowsLauncher(p);
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidateFilenames(command: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  return platform === "win32" ? windowsCandidates(command, windowsEnv(env, "PATHEXT")) : [command];
}

/** Finds all executable matches for `command` on `env.PATH`, aware of Windows `PATHEXT` and excluding specified dirs. */
export function resolveExecutablesOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
  options: { platform?: NodeJS.Platform; excludeDirs?: readonly string[] } = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const rawPath = getEnvPathValue(env, platform);
  if (!rawPath) return [];
  const excluded = new Set((options.excludeDirs ?? []).map((d) => normalizeComparePath(d, platform)));
  const names = candidateFilenames(command, platform, env);
  const found: string[] = [];
  const seen = new Set<string>();

  const entries = rawPath.split(pathDelimiter(platform));
  for (const rawDir of platform === "win32" ? windowsDirectories(entries) : entries) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const normDir = normalizeComparePath(dir, platform);
    if (excluded.has(normDir)) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (!isExecutableFile(candidate, platform)) continue;
      const normFile = normalizeComparePath(candidate, platform);
      if (seen.has(normFile)) continue;
      seen.add(normFile);
      found.push(candidate);
    }
  }
  return found;
}

/** Prepends directories to `env.PATH` (deduplicating existing entries) without mutating the input env object. */
function prependPathDirs(
  baseEnv: NodeJS.ProcessEnv,
  dirs: readonly string[],
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...baseEnv };
  const sepChar = pathDelimiter(platform);
  const cleanDirs = dirs.map((d) => d.trim()).filter(Boolean);
  if (cleanDirs.length === 0) return out;
  const prependNorms = new Set(cleanDirs.map((d) => normalizeComparePath(d, platform)));
  const existing = getEnvPathValue(baseEnv, platform)
    .split(sepChar)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !prependNorms.has(normalizeComparePath(s, platform)));
  const dedupedPrepend: string[] = [];
  const seen = new Set<string>();
  for (const dir of cleanDirs) {
    const norm = normalizeComparePath(dir, platform);
    if (seen.has(norm)) continue;
    seen.add(norm);
    dedupedPrepend.push(dir);
  }
  setEnvPathValue(out, [...dedupedPrepend, ...existing].join(sepChar), platform);
  return out;
}

function appendPathDirs(
  baseEnv: NodeJS.ProcessEnv,
  dirs: readonly string[],
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...baseEnv };
  const sepChar = pathDelimiter(platform);
  const cleanDirs = dirs.map((d) => d.trim()).filter(Boolean);
  if (cleanDirs.length === 0) return out;
  const existing = getEnvPathValue(baseEnv, platform)
    .split(sepChar)
    .map((s) => s.trim())
    .filter(Boolean);
  const existingNorms = new Set(existing.map((d) => normalizeComparePath(d, platform)));
  const toAppend: string[] = [];
  for (const dir of cleanDirs) {
    const norm = normalizeComparePath(dir, platform);
    if (existingNorms.has(norm)) continue;
    existingNorms.add(norm);
    toAppend.push(dir);
  }
  setEnvPathValue(out, [...existing, ...toAppend].join(sepChar), platform);
  return out;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function createAbortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  (err as NodeJS.ErrnoException).code = "ABORT_ERR";
  return err;
}

function safeRealpath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

function isPathWithinDir(candidatePath: string, dirPath: string, platform: NodeJS.Platform): boolean {
  const cand = normalizeComparePath(candidatePath, platform);
  const dir = normalizeComparePath(dirPath, platform);
  return cand === dir || cand.startsWith(`${dir}${sep}`);
}

function readSmallTextPrefix(filePath: string, maxBytes = 2048): string | null {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > 16 * 1024) return null;
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(len);
    fd = openSync(filePath, "r");
    const n = readSync(fd, buf, 0, len, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function extractForwardedTargetPath(scriptText: string, platform: NodeJS.Platform): string | null {
  if (platform === "win32") {
    const m = /^\s*"([^"]+)"(?:\s|$)/mu.exec(scriptText.replace(/^@echo off\r?\n(?:REM [^\r\n]*\r?\n)?/iu, ""));
    return m?.[1]?.replaceAll("%%", "%") ?? null;
  }
  const single = /\bexec\s+'([^']+)'/u.exec(scriptText);
  if (single?.[1]) return single[1];
  const double = /\bexec\s+"([^"$]+)"/u.exec(scriptText);
  if (double?.[1]) return double[1];
  return null;
}

/**
 * Statically detects corrupted self-referencing runtime shims (infinite `exec` loops) and
 * Ramulus-managed forwarding shims so `RuntimeManager` refuses to execute or re-wrap them.
 */
function detectUnusableRuntimeShim(
  candidatePath: string,
  managedBinDir: string,
  platform: NodeJS.Platform,
  options: { allowRelativeAliasShim?: boolean } = {},
): string | null {
  const realCandidate = safeRealpath(candidatePath);
  if (
    isPathWithinDir(candidatePath, managedBinDir, platform) ||
    isPathWithinDir(realCandidate, managedBinDir, platform)
  ) {
    return `Runtime candidate resolves inside managed shim directory: ${candidatePath}`;
  }

  const text = readSmallTextPrefix(realCandidate);
  if (text === null) return null;

  const isScript = text.startsWith("#!") || /^@echo off\b/iu.test(text.trimStart());
  if (!isScript) return null;

  const isRelativeAlias =
    (text.startsWith("#!") && text.includes('"$DIR/')) ||
    (/^@echo off\b/iu.test(text.trimStart()) && text.includes("%~dp0"));
  if (text.includes(RUNTIME_SHIM_MARKER)) {
    if (options.allowRelativeAliasShim && isRelativeAlias) return null;
    return `Ramulus runtime shim script cannot be used as a runtime binary: ${candidatePath}`;
  }

  const forwarded = extractForwardedTargetPath(text, platform);
  if (forwarded) {
    const normCand = normalizeComparePath(candidatePath, platform);
    const normReal = normalizeComparePath(realCandidate, platform);
    const normTarget = normalizeComparePath(forwarded, platform);
    if (normTarget === normCand || normTarget === normReal) {
      return `Self-referencing runtime shim detected (infinite exec loop): ${candidatePath}`;
    }
    if (isPathWithinDir(forwarded, managedBinDir, platform)) {
      return `Runtime shim loops back into managed shim directory: ${candidatePath}`;
    }
  }
  return null;
}

/** Renders a POSIX or Windows `.cmd` shim script forwarding to a target binary and optional leading args. */
export function renderRuntimeShim(options: {
  name: string;
  targetPath: string;
  leadingArgs?: readonly string[];
  platform: NodeJS.Platform;
}): { filename: string; content: string } {
  const leading = options.leadingArgs ?? [];
  if (options.platform === "win32") {
    const argPart = leading.length > 0 ? ` ${leading.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}` : "";
    return {
      filename: `${options.name}.cmd`,
      content: `@echo off\r\nREM ${RUNTIME_SHIM_MARKER}\r\nsetlocal DisableDelayedExpansion\r\n"${batchPath(options.targetPath)}"${argPart} %*\r\n`,
    };
  }
  const argPart = leading.length > 0 ? ` ${leading.map((a) => shellQuote(a)).join(" ")}` : "";
  return {
    filename: options.name,
    content: `#!/bin/sh\n# ${RUNTIME_SHIM_MARKER}\nexec ${shellQuote(options.targetPath)}${argPart} "$@"\n`,
  };
}

function writeAtomicShim(filePath: string, content: string, platform: NodeJS.Platform): void {
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o755 });
    if (platform !== "win32") chmodSync(tmp, 0o755);
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

function parseVersionString(id: ManagedRuntimeId, raw: string): string | null {
  const firstLine = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) return null;
  if (id === "ffmpeg") {
    const m = /ffmpeg version\s+([^\s]+)/i.exec(firstLine);
    return m?.[1] ?? firstLine.slice(0, 80);
  }
  const semver = /\b(v?\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9._-]+)?)\b/.exec(firstLine);
  return semver?.[1]?.replace(/^v/, "") ?? firstLine.slice(0, 80);
}

async function probeBinaryVersion(
  id: ManagedRuntimeId,
  binaryPath: string,
  versionArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ ok: true; version: string | null } | { ok: false; error: string; aborted?: boolean }> {
  if (signal?.aborted) {
    return { ok: false, error: "The operation was aborted", aborted: true };
  }
  try {
    const launch = prepareAgentSpawn(binaryPath, versionArgs, env);
    const { stdout, stderr } = await execFileAsync(launch.binary, [...launch.args], {
      env: launch.env,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      windowsHide: true,
      ...(signal ? { signal } : {}),
    });
    const combined = `${String(stdout ?? "")}\n${String(stderr ?? "")}`.trim();
    return { ok: true, version: parseVersionString(id, combined) };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stderr?: string;
      stdout?: string;
      killed?: boolean;
      signal?: string | null;
    };
    const aborted = Boolean(signal?.aborted || e.code === "ABORT_ERR" || e.name === "AbortError");
    if (aborted) {
      return { ok: false, error: "The operation was aborted", aborted: true };
    }
    const timedOut = Boolean(e.killed && (e.signal === "SIGTERM" || e.signal === "SIGKILL"));
    const detail = timedOut
      ? `Timed out after ${PROBE_TIMEOUT_MS}ms while checking ${binaryPath}`
      : String(e.stderr ?? "").trim() || e.message || String(err);
    return { ok: false, error: detail.slice(0, 240) };
  }
}

function detectDefaultBundledDir(env: NodeJS.ProcessEnv): string | null {
  const fromEnv = env.RAMULUS_BUNDLED_RUNTIMES_DIR?.trim();
  if (fromEnv && existsSync(fromEnv)) return resolve(fromEnv);
  const here = dirname(fileURLToPath(import.meta.url));
  // Bundled host layout: Resources/host/main.mjs -> Resources/runtimes/bin (or Resources/runtimes)
  const candidates = [resolve(here, "..", "runtimes", "bin"), resolve(here, "..", "runtimes")];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findBinaryInRoot(
  rootDir: string,
  id: ManagedRuntimeId,
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | null {
  if (!existsSync(rootDir)) return null;
  const names = candidateFilenames(command, platform, env);
  const searchDirs = [
    rootDir,
    join(rootDir, "bin"),
    join(rootDir, id),
    join(rootDir, id, "bin"),
    join(rootDir, "current"),
    join(rootDir, "current", "bin"),
    ...(id === "git"
      ? [
          join(rootDir, "cmd"),
          join(rootDir, "mingw64", "bin"),
          join(rootDir, id, "cmd"),
          join(rootDir, id, "mingw64", "bin"),
        ]
      : []),
  ];
  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function findSiblingBinary(
  primaryBinaryPath: string,
  siblingCommand: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | null {
  const dir = dirname(primaryBinaryPath);
  for (const name of candidateFilenames(siblingCommand, platform, env)) {
    const candidate = join(dir, name);
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  return null;
}

function findBinaryRecursive(
  dir: string,
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  maxDepth = 4,
): string | null {
  const names = new Set(
    candidateFilenames(command, platform, env).map((n) => (platform === "win32" ? n.toLowerCase() : n)),
  );
  const walk = (cur: string, depth: number): string | null => {
    if (depth > maxDepth) return null;
    let entries: Dirent[];
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isFile() || e.isSymbolicLink()) {
        const key = platform === "win32" ? e.name.toLowerCase() : e.name;
        if (names.has(key) && isRegularFile(full)) return full;
      }
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        const hit = walk(join(cur, e.name), depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(dir, 0);
}

function applyMirror(url: string, mirror: RuntimeMirrorPreset, env: NodeJS.ProcessEnv): string {
  if (mirror !== "cn") return url;
  if (!url.startsWith("https://github.com/")) return url;
  const prefix = (env.RAMULUS_RUNTIME_MIRROR_PREFIX?.trim() || DEFAULT_CN_GH_MIRROR_PREFIX).replace(/\/?$/, "/");
  return `${prefix}${url}`;
}

/** Resolves the official or CN-mirror release archive specification for a runtime on `(platform, arch)`. */
export function resolveRuntimeDownloadSpec(
  id: ManagedRuntimeId,
  platform: NodeJS.Platform,
  arch: string,
  mirror: RuntimeMirrorPreset = "official",
  env: NodeJS.ProcessEnv = process.env,
): RuntimeDownloadSpec | null {
  if (id === "bun") {
    const target =
      platform === "darwin"
        ? arch === "arm64"
          ? "darwin-aarch64"
          : "darwin-x64"
        : platform === "linux"
          ? arch === "arm64"
            ? "linux-aarch64"
            : "linux-x64"
          : platform === "win32"
            ? "windows-x64"
            : null;
    if (!target) return null;
    return {
      url: applyMirror(`https://github.com/oven-sh/bun/releases/latest/download/bun-${target}.zip`, mirror, env),
      archiveFormat: "zip",
    };
  }

  if (id === "uv") {
    const target =
      platform === "darwin"
        ? arch === "arm64"
          ? { name: "aarch64-apple-darwin", ext: "tar.gz" as const }
          : { name: "x86_64-apple-darwin", ext: "tar.gz" as const }
        : platform === "linux"
          ? arch === "arm64"
            ? { name: "aarch64-unknown-linux-gnu", ext: "tar.gz" as const }
            : { name: "x86_64-unknown-linux-gnu", ext: "tar.gz" as const }
          : platform === "win32"
            ? arch === "arm64"
              ? { name: "aarch64-pc-windows-msvc", ext: "zip" as const }
              : { name: "x86_64-pc-windows-msvc", ext: "zip" as const }
            : null;
    if (!target) return null;
    return {
      url: applyMirror(
        `https://github.com/astral-sh/uv/releases/latest/download/uv-${target.name}.${target.ext}`,
        mirror,
        env,
      ),
      archiveFormat: target.ext,
    };
  }

  if (id === "rg") {
    const target =
      platform === "darwin"
        ? arch === "arm64"
          ? { name: "aarch64-apple-darwin", ext: "tar.gz" as const }
          : { name: "x86_64-apple-darwin", ext: "tar.gz" as const }
        : platform === "linux"
          ? arch === "arm64"
            ? { name: "aarch64-unknown-linux-gnu", ext: "tar.gz" as const }
            : { name: "x86_64-unknown-linux-musl", ext: "tar.gz" as const }
          : platform === "win32"
            ? arch === "arm64"
              ? { name: "aarch64-pc-windows-msvc", ext: "zip" as const }
              : { name: "x86_64-pc-windows-msvc", ext: "zip" as const }
            : null;
    if (!target) return null;
    return {
      url: applyMirror(
        `https://github.com/BurntSushi/ripgrep/releases/download/${RIPGREP_VERSION}/ripgrep-${RIPGREP_VERSION}-${target.name}.${target.ext}`,
        mirror,
        env,
      ),
      archiveFormat: target.ext,
    };
  }

  if (id === "git") {
    if (platform === "win32") {
      const variant = arch === "arm64" ? "arm64" : "64-bit";
      return {
        url: applyMirror(
          `https://github.com/git-for-windows/git/releases/download/v${MINGIT_VERSION}.windows.1/MinGit-${MINGIT_VERSION}-${variant}.zip`,
          mirror,
          env,
        ),
        archiveFormat: "zip",
        preserveTree: true,
      };
    }
    const customArchive = env.RAMULUS_GIT_ARCHIVE_URL?.trim();
    if (customArchive) {
      const format = customArchive.endsWith(".zip") ? "zip" : customArchive.endsWith(".tar.xz") ? "tar.xz" : "tar.gz";
      return { url: applyMirror(customArchive, mirror, env), archiveFormat: format, preserveTree: true };
    }
    return null;
  }

  if (id === "ffmpeg") {
    if (platform === "darwin") {
      return {
        url: "https://evermeet.cx/ffmpeg/getrelease/zip",
        archiveFormat: "zip",
      };
    }
    if (platform === "linux") {
      const variant = arch === "arm64" ? "linuxarm64" : "linux64";
      return {
        url: applyMirror(
          `https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-${variant}-gpl.tar.xz`,
          mirror,
          env,
        ),
        archiveFormat: "tar.xz",
      };
    }
    if (platform === "win32") {
      return {
        url: applyMirror(
          "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip",
          mirror,
          env,
        ),
        archiveFormat: "zip",
      };
    }
  }

  return null;
}

async function defaultExtractArchive(ctx: {
  archivePath: string;
  extractDir: string;
  format: RuntimeDownloadSpec["archiveFormat"];
  platform: NodeJS.Platform;
  signal?: AbortSignal;
}): Promise<void> {
  mkdirSync(ctx.extractDir, { recursive: true, mode: 0o700 });
  if (ctx.format === "zip") {
    if (ctx.platform === "win32") {
      try {
        await execFileAsync("tar", ["-xf", ctx.archivePath, "-C", ctx.extractDir], {
          timeout: 60_000,
          windowsHide: true,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
      } catch {
        await execFileAsync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Expand-Archive -LiteralPath $env:RAMULUS_ARCHIVE -DestinationPath $env:RAMULUS_DEST -Force",
          ],
          {
            timeout: 60_000,
            windowsHide: true,
            env: { ...process.env, RAMULUS_ARCHIVE: ctx.archivePath, RAMULUS_DEST: ctx.extractDir },
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          },
        );
      }
    } else {
      try {
        await execFileAsync("unzip", ["-q", "-o", ctx.archivePath, "-d", ctx.extractDir], {
          timeout: 60_000,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
      } catch {
        await execFileAsync("tar", ["-xf", ctx.archivePath, "-C", ctx.extractDir], {
          timeout: 60_000,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        });
      }
    }
    return;
  }
  await execFileAsync("tar", ["-xf", ctx.archivePath, "-C", ctx.extractDir], {
    timeout: 60_000,
    windowsHide: true,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  });
}

function assertExtractedInside(rootDir: string): void {
  const realRoot = resolve(rootDir);
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name);
      const rel = relative(realRoot, full);
      if (rel === ".." || rel.startsWith(`..${sep}`)) {
        throw new Error(`Archive extraction escaped target directory: ${entry.name}`);
      }
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(realRoot);
}

export class RuntimeManager {
  readonly runtimesDir: string;
  readonly managedBinDir: string;
  /** Persistent vendor launchers must live outside the regenerated shim directory. */
  readonly nativeBinDir: string;
  readonly bundledRuntimesDir: string | null;
  readonly platform: NodeJS.Platform;
  readonly arch: string;

  readonly #baseEnv: NodeJS.ProcessEnv;
  readonly #fetchImpl: typeof fetch;
  readonly #extractArchive: RuntimeArchiveExtractor | undefined;
  readonly #customInstaller: RuntimeCustomInstaller | undefined;
  readonly #now: () => number;
  readonly #cache = new Map<ManagedRuntimeId, { at: number; entry: RuntimeStatusEntry }>();
  readonly #installing = new Map<ManagedRuntimeId, Promise<RuntimeInstallResult>>();
  readonly #unhealthyBundled = new Map<
    ManagedRuntimeId,
    { path: string; mtimeMs: number; size: number; error: string }
  >();
  readonly #unhealthyManaged = new Map<
    ManagedRuntimeId,
    { path: string; mtimeMs: number; size: number; error: string }
  >();
  #hasManagedPrependCandidate = false;
  #minGitCmdDir: string | undefined;

  constructor(options: RuntimeManagerOptions) {
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.#baseEnv = options.env ?? process.env;
    this.#fetchImpl = options.fetch ?? globalThis.fetch;
    this.#extractArchive = options.extractArchive;
    this.#customInstaller = options.installer;
    this.#now = options.now ?? Date.now;

    this.runtimesDir = resolve(options.runtimesDir);
    this.managedBinDir = join(this.runtimesDir, "bin");
    this.nativeBinDir = join(this.runtimesDir, "native", "bin");
    mkdirSync(this.runtimesDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.managedBinDir, { recursive: true, mode: 0o700 });

    this.bundledRuntimesDir =
      options.bundledRuntimesDir !== undefined ? options.bundledRuntimesDir : detectDefaultBundledDir(this.#baseEnv);

    this.syncShims();
  }

  #fingerprintFile(filePath: string): { mtimeMs: number; size: number } | null {
    try {
      const st = statSync(filePath);
      return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
    } catch {
      return null;
    }
  }

  #getKnownUnhealthyBundledReason(id: ManagedRuntimeId, bundledPath: string): string | null {
    const staticReason = detectUnusableRuntimeShim(bundledPath, this.managedBinDir, this.platform);
    if (staticReason) return staticReason;

    const recorded = this.#unhealthyBundled.get(id);
    if (!recorded) return null;
    const fp = this.#fingerprintFile(bundledPath);
    if (
      fp &&
      normalizeComparePath(recorded.path, this.platform) === normalizeComparePath(bundledPath, this.platform) &&
      recorded.mtimeMs === fp.mtimeMs &&
      recorded.size === fp.size
    ) {
      return recorded.error;
    }
    this.#unhealthyBundled.delete(id);
    return null;
  }

  #markBundledUnhealthy(id: ManagedRuntimeId, bundledPath: string, error: string): void {
    const fp = this.#fingerprintFile(bundledPath);
    if (!fp) return;
    const prev = this.#unhealthyBundled.get(id);
    const unchanged =
      prev &&
      normalizeComparePath(prev.path, this.platform) === normalizeComparePath(bundledPath, this.platform) &&
      prev.mtimeMs === fp.mtimeMs &&
      prev.size === fp.size;
    this.#unhealthyBundled.set(id, { path: bundledPath, mtimeMs: fp.mtimeMs, size: fp.size, error });
    if (!unchanged) {
      this.syncShims();
    }
  }

  #getKnownUnhealthyManagedReason(id: ManagedRuntimeId, managedPath: string): string | null {
    const staticReason = detectUnusableRuntimeShim(managedPath, this.managedBinDir, this.platform);
    if (staticReason) return staticReason;

    const recorded = this.#unhealthyManaged.get(id);
    if (!recorded) return null;
    const fp = this.#fingerprintFile(managedPath);
    if (
      fp &&
      normalizeComparePath(recorded.path, this.platform) === normalizeComparePath(managedPath, this.platform) &&
      recorded.mtimeMs === fp.mtimeMs &&
      recorded.size === fp.size
    ) {
      return recorded.error;
    }
    this.#unhealthyManaged.delete(id);
    return null;
  }

  #markManagedUnhealthy(id: ManagedRuntimeId, managedPath: string, error: string): void {
    const fp = this.#fingerprintFile(managedPath);
    if (!fp) return;
    const prev = this.#unhealthyManaged.get(id);
    const unchanged =
      prev &&
      normalizeComparePath(prev.path, this.platform) === normalizeComparePath(managedPath, this.platform) &&
      prev.mtimeMs === fp.mtimeMs &&
      prev.size === fp.size;
    this.#unhealthyManaged.set(id, { path: managedPath, mtimeMs: fp.mtimeMs, size: fp.size, error });
    if (!unchanged) {
      this.syncShims();
    }
  }

  private resolveOverride(raw: string) {
    const path = this.platform === "win32" ? raw.replace(/^"(.*)"$/, "$1") : raw;
    return (
      candidateFilenames(path, this.platform, this.#baseEnv)
        .map((name) => resolve(name))
        .find((name) => isExecutableFile(name, this.platform)) ?? resolve(path)
    );
  }

  /** Synchronously locates the highest-precedence override/bundled/managed binary for `id` (no subprocess I/O). */
  private locateManagedCandidate(id: ManagedRuntimeId): {
    source: "override" | "bundled" | "managed" | null;
    path: string | null;
    bundledAvailable: boolean;
  } {
    const spec = MANAGED_RUNTIME_SPECS[id];
    const bundledPath = this.bundledRuntimesDir
      ? findBinaryInRoot(this.bundledRuntimesDir, id, spec.command, this.platform, this.#baseEnv)
      : null;
    const bundledAvailable = Boolean(bundledPath);

    const overrideRaw = this.#baseEnv[spec.envOverride]?.trim();
    if (overrideRaw) {
      return { source: "override", path: this.resolveOverride(overrideRaw), bundledAvailable };
    }

    if (bundledPath && !this.#getKnownUnhealthyBundledReason(id, bundledPath)) {
      return { source: "bundled", path: bundledPath, bundledAvailable: true };
    }

    const managedDir = join(this.runtimesDir, id);
    const managedPath = findBinaryInRoot(managedDir, id, spec.command, this.platform, this.#baseEnv);
    if (managedPath && !this.#getKnownUnhealthyManagedReason(id, managedPath)) {
      return { source: "managed", path: managedPath, bundledAvailable };
    }

    return { source: null, path: null, bundledAvailable };
  }

  /** Refreshes shims inside `<dataDir>/runtimes/bin/` for active override/bundled/managed runtimes. */
  syncShims(): void {
    mkdirSync(this.managedBinDir, { recursive: true, mode: 0o700 });
    const activeFiles = new Set<string>();
    let hasPrepend = false;
    let minGitCmdDir: string | undefined;

    for (const id of MANAGED_RUNTIME_IDS) {
      const spec = MANAGED_RUNTIME_SPECS[id];
      const found = this.locateManagedCandidate(id);
      if (!found.source || !found.path || !isExecutableFile(found.path, this.platform)) continue;

      if (found.source === "override" || spec.preferManagedWhenActive) {
        hasPrepend = true;
      }

      // Node's shell-free spawn("git") cannot run git.cmd. MinGit provides a dedicated
      // cmd/ directory for PATH. Never add an override's siblings or mingw64/bin.
      if (
        this.platform === "win32" &&
        id === "git" &&
        found.source !== "override" &&
        /[\\/]cmd[\\/]git\.exe$/i.test(found.path)
      ) {
        minGitCmdDir = dirname(found.path);
      }

      const primary = renderRuntimeShim({
        name: spec.command,
        targetPath: found.path,
        platform: this.platform,
      });
      writeAtomicShim(join(this.managedBinDir, primary.filename), primary.content, this.platform);
      activeFiles.add(primary.filename);

      if (id === "bun") {
        const rawSiblingBunx = findSiblingBinary(found.path, "bunx", this.platform, this.#baseEnv);
        const siblingBunx =
          rawSiblingBunx &&
          !detectUnusableRuntimeShim(rawSiblingBunx, this.managedBinDir, this.platform, {
            allowRelativeAliasShim: true,
          })
            ? rawSiblingBunx
            : null;
        const bunxShim = renderRuntimeShim({
          name: "bunx",
          targetPath: siblingBunx ?? found.path,
          ...(siblingBunx ? {} : { leadingArgs: ["x"] }),
          platform: this.platform,
        });
        writeAtomicShim(join(this.managedBinDir, bunxShim.filename), bunxShim.content, this.platform);
        activeFiles.add(bunxShim.filename);

        const npxShim = renderRuntimeShim({
          name: "npx",
          targetPath: found.path,
          leadingArgs: ["x"],
          platform: this.platform,
        });
        writeAtomicShim(join(this.managedBinDir, npxShim.filename), npxShim.content, this.platform);
        activeFiles.add(npxShim.filename);
      } else if (id === "uv") {
        const rawSiblingUvx = findSiblingBinary(found.path, "uvx", this.platform, this.#baseEnv);
        const siblingUvx =
          rawSiblingUvx &&
          !detectUnusableRuntimeShim(rawSiblingUvx, this.managedBinDir, this.platform, {
            allowRelativeAliasShim: true,
          })
            ? rawSiblingUvx
            : null;
        const uvxShim = renderRuntimeShim({
          name: "uvx",
          targetPath: siblingUvx ?? found.path,
          ...(siblingUvx ? {} : { leadingArgs: ["tool", "run"] }),
          platform: this.platform,
        });
        writeAtomicShim(join(this.managedBinDir, uvxShim.filename), uvxShim.content, this.platform);
        activeFiles.add(uvxShim.filename);
      }
    }

    // Remove stale shims belonging to runtimes that are no longer override/bundled/managed.
    try {
      for (const name of readdirSync(this.managedBinDir)) {
        if (activeFiles.has(name)) continue;
        rmSync(join(this.managedBinDir, name), { force: true });
      }
    } catch {
      // ignore cleanup errors
    }
    this.#hasManagedPrependCandidate = hasPrepend;
    this.#minGitCmdDir = minGitCmdDir;
  }

  /**
   * Produces a clean child-process environment with `<dataDir>/runtimes/bin` merged into `PATH`.
   * Prepends managed shims before system PATH when override or managed `bun`/`uv`/`rg` is active,
   * otherwise appends as a clean fallback when system binaries are absent.
   */
  resolveEnv(baseEnv: NodeJS.ProcessEnv = this.#baseEnv, options: ResolveRuntimeEnvOptions = {}): NodeJS.ProcessEnv {
    const preferManaged = options.preferManaged ?? this.#hasManagedPrependCandidate;
    let resolved = preferManaged
      ? prependPathDirs(baseEnv, [this.managedBinDir], this.platform)
      : appendPathDirs(baseEnv, [this.managedBinDir], this.platform);
    // SDK packages may appear while this Host is running. Derive fallback
    // paths without probing disks or changing the system shell profile.
    const vendorBins: string[] = [];
    if (baseEnv.ANDROID_HOME || baseEnv.ANDROID_SDK_ROOT || baseEnv.HOME || baseEnv.USERPROFILE) {
      const root = androidSdkRoot(baseEnv, this.platform);
      vendorBins.push(join(root, "platform-tools"), join(root, "emulator"));
    }
    if (this.platform === "win32") {
      // Portable WinGet links and the GitHub CLI MSI can be installed after
      // this process inherited its PATH. Do not require a Host restart.
      const local = windowsEnv(baseEnv, "LOCALAPPDATA");
      const programs = windowsEnv(baseEnv, "PROGRAMFILES");
      if (local) vendorBins.push(join(local, "Microsoft", "WinGet", "Links"));
      if (programs) vendorBins.push(join(programs, "GitHub CLI"));
    }
    resolved = appendPathDirs(resolved, [this.nativeBinDir, ...vendorBins], this.platform);
    if (this.#minGitCmdDir) resolved = appendPathDirs(resolved, [this.#minGitCmdDir], this.platform);
    if (options.extraPrependDirs?.length) {
      resolved = prependPathDirs(resolved, options.extraPrependDirs, this.platform);
    }
    return resolved;
  }

  /** Returns the resolved path for a runtime if an override/bundled/managed binary is currently staged. */
  getManagedBinaryPath(id: ManagedRuntimeId): string | null {
    const found = this.locateManagedCandidate(id);
    if (!found.path || !isExecutableFile(found.path, this.platform)) return null;
    return found.path;
  }

  invalidate(id?: ManagedRuntimeId): void {
    if (id) this.#cache.delete(id);
    else this.#cache.clear();
  }

  async inspect(
    id: ManagedRuntimeId,
    options: { fresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<RuntimeStatusEntry> {
    return this.#inspectInternal(id, options, false);
  }

  async #inspectInternal(
    id: ManagedRuntimeId,
    options: { fresh?: boolean; signal?: AbortSignal },
    ignoreInstalling: boolean,
  ): Promise<RuntimeStatusEntry> {
    const spec = MANAGED_RUNTIME_SPECS[id];
    const installable = Boolean(
      this.#customInstaller || resolveRuntimeDownloadSpec(id, this.platform, this.arch, "official", this.#baseEnv),
    );
    const bundledPath = this.bundledRuntimesDir
      ? findBinaryInRoot(this.bundledRuntimesDir, id, spec.command, this.platform, this.#baseEnv)
      : null;
    const bundledAvailable = Boolean(bundledPath);

    if (!ignoreInstalling && this.#installing.has(id)) {
      return {
        id,
        command: spec.command,
        aliases: [...spec.aliases],
        required: spec.required,
        status: "installing",
        source: "missing",
        path: null,
        version: null,
        bundledAvailable,
        installable,
        sizeHintMb: spec.sizeHintMb,
        error: null,
      };
    }

    const now = this.#now();
    if (!options.fresh) {
      const cached = this.#cache.get(id);
      if (cached && now - cached.at < STATUS_CACHE_TTL_MS) {
        return cached.entry;
      }
    }

    const save = (entry: RuntimeStatusEntry): RuntimeStatusEntry => {
      this.#cache.set(id, { at: this.#now(), entry });
      return entry;
    };

    // 1. Explicit env override
    const overrideRaw = this.#baseEnv[spec.envOverride]?.trim();
    if (overrideRaw) {
      const overridePath = this.resolveOverride(overrideRaw);
      if (!isExecutableFile(overridePath, this.platform)) {
        return save({
          id,
          command: spec.command,
          aliases: [...spec.aliases],
          required: spec.required,
          status: "error",
          source: "override",
          path: overridePath,
          version: null,
          bundledAvailable,
          installable,
          sizeHintMb: spec.sizeHintMb,
          error: `${spec.envOverride} points to a missing or non-executable binary: ${overridePath}`,
        });
      }
      const overrideShimErr = detectUnusableRuntimeShim(overridePath, this.managedBinDir, this.platform);
      if (overrideShimErr) {
        return save({
          id,
          command: spec.command,
          aliases: [...spec.aliases],
          required: spec.required,
          status: "error",
          source: "override",
          path: overridePath,
          version: null,
          bundledAvailable,
          installable,
          sizeHintMb: spec.sizeHintMb,
          error: overrideShimErr,
        });
      }
      const probe = await probeBinaryVersion(id, overridePath, spec.versionArgs, this.#baseEnv, options.signal);
      if (probe.ok) {
        return save({
          id,
          command: spec.command,
          aliases: [...spec.aliases],
          required: spec.required,
          status: "ready",
          source: "override",
          path: overridePath,
          version: probe.version,
          bundledAvailable,
          installable,
          sizeHintMb: spec.sizeHintMb,
          error: null,
        });
      }
      if (probe.aborted || options.signal?.aborted) {
        throw createAbortError();
      }
      return save({
        id,
        command: spec.command,
        aliases: [...spec.aliases],
        required: spec.required,
        status: "error",
        source: "override",
        path: overridePath,
        version: null,
        bundledAvailable,
        installable,
        sizeHintMb: spec.sizeHintMb,
        error: probe.error,
      });
    }

    let firstError: { source: "bundled" | "managed"; path: string; error: string } | null = null;
    const managedPath = findBinaryInRoot(join(this.runtimesDir, id), id, spec.command, this.platform, this.#baseEnv);

    // 2. Bundled runtimes dir
    if (bundledPath) {
      const staticErr = detectUnusableRuntimeShim(bundledPath, this.managedBinDir, this.platform);
      const knownUnhealthy = staticErr ?? (managedPath ? this.#getKnownUnhealthyBundledReason(id, bundledPath) : null);
      if (knownUnhealthy) {
        if (staticErr) {
          this.#markBundledUnhealthy(id, bundledPath, staticErr);
        }
        firstError = { source: "bundled", path: bundledPath, error: knownUnhealthy };
      } else {
        const probe = await probeBinaryVersion(id, bundledPath, spec.versionArgs, this.#baseEnv, options.signal);
        if (probe.ok) {
          if (this.#unhealthyBundled.delete(id)) {
            this.syncShims();
          }
          return save({
            id,
            command: spec.command,
            aliases: [...spec.aliases],
            required: spec.required,
            status: "ready",
            source: "bundled",
            path: bundledPath,
            version: probe.version,
            bundledAvailable: true,
            installable,
            sizeHintMb: spec.sizeHintMb,
            error: null,
          });
        }
        if (probe.aborted || options.signal?.aborted) {
          throw createAbortError();
        }
        this.#markBundledUnhealthy(id, bundledPath, probe.error);
        firstError = { source: "bundled", path: bundledPath, error: probe.error };
      }
    }

    // 3. Managed download under <dataDir>/runtimes/<id>/
    if (managedPath) {
      const managedShimErr = detectUnusableRuntimeShim(managedPath, this.managedBinDir, this.platform);
      if (managedShimErr) {
        this.#markManagedUnhealthy(id, managedPath, managedShimErr);
        firstError ??= { source: "managed", path: managedPath, error: managedShimErr };
      } else {
        const probe = await probeBinaryVersion(id, managedPath, spec.versionArgs, this.#baseEnv, options.signal);
        if (probe.ok) {
          if (this.#unhealthyManaged.delete(id)) {
            this.syncShims();
          }
          return save({
            id,
            command: spec.command,
            aliases: [...spec.aliases],
            required: spec.required,
            status: "ready",
            source: "managed",
            path: managedPath,
            version: probe.version,
            bundledAvailable,
            installable,
            sizeHintMb: spec.sizeHintMb,
            error: null,
          });
        }
        if (probe.aborted || options.signal?.aborted) {
          throw createAbortError();
        }
        this.#markManagedUnhealthy(id, managedPath, probe.error);
        firstError ??= { source: "managed", path: managedPath, error: probe.error };
      }
    }

    // 4. Healthy system binary on PATH (skipping our own managedBinDir and bundledRuntimesDir)
    const systemCandidates = resolveExecutablesOnPath(spec.command, this.#baseEnv, {
      platform: this.platform,
      excludeDirs: [this.managedBinDir, ...(this.bundledRuntimesDir ? [this.bundledRuntimesDir] : [])],
    });
    for (const candidate of systemCandidates) {
      if (options.signal?.aborted) {
        throw createAbortError();
      }
      if (detectUnusableRuntimeShim(candidate, this.managedBinDir, this.platform)) {
        continue;
      }
      const probe = await probeBinaryVersion(id, candidate, spec.versionArgs, this.#baseEnv, options.signal);
      if (probe.ok) {
        return save({
          id,
          command: spec.command,
          aliases: [...spec.aliases],
          required: spec.required,
          status: "ready",
          source: "system",
          path: candidate,
          version: probe.version,
          bundledAvailable,
          installable,
          sizeHintMb: spec.sizeHintMb,
          error: null,
        });
      }
      if (probe.aborted || options.signal?.aborted) {
        throw createAbortError();
      }
    }

    if (firstError) {
      return save({
        id,
        command: spec.command,
        aliases: [...spec.aliases],
        required: spec.required,
        status: "error",
        source: firstError.source,
        path: firstError.path,
        version: null,
        bundledAvailable,
        installable,
        sizeHintMb: spec.sizeHintMb,
        error: firstError.error,
      });
    }

    return save({
      id,
      command: spec.command,
      aliases: [...spec.aliases],
      required: spec.required,
      status: "missing",
      source: "missing",
      path: null,
      version: null,
      bundledAvailable,
      installable,
      sizeHintMb: spec.sizeHintMb,
      error: null,
    });
  }

  async inspectAll(options: { fresh?: boolean; signal?: AbortSignal } = {}): Promise<RuntimeStatusEntry[]> {
    return Promise.all(MANAGED_RUNTIME_IDS.map((id) => this.inspect(id, options)));
  }

  /**
   * Downloads (or runs custom installer for) a managed runtime into an atomic staging directory,
   * verifies execution (`--version` / `-version`), atomically swaps into `<dataDir>/runtimes/<id>/`,
   * and refreshes `<dataDir>/runtimes/bin/` shims.
   */
  installRuntime(input: RuntimeInstallInput, signal?: AbortSignal): Promise<RuntimeInstallResult> {
    const existing = this.#installing.get(input.runtimeId);
    if (existing) return existing;

    const job = this.#performInstall(input, signal).finally(() => {
      this.#installing.delete(input.runtimeId);
    });
    this.#installing.set(input.runtimeId, job);
    return job;
  }

  async #performInstall(input: RuntimeInstallInput, signal?: AbortSignal): Promise<RuntimeInstallResult> {
    const id = input.runtimeId;
    const mirror: RuntimeMirrorPreset = input.mirror ?? "official";
    const spec = MANAGED_RUNTIME_SPECS[id];

    // If a healthy managed copy already exists and force is not set, return immediately.
    if (!input.force) {
      const current = await this.#inspectInternal(id, { fresh: true, ...(signal ? { signal } : {}) }, true);
      if (current.source === "managed" && current.status === "ready") {
        return {
          ok: true,
          runtime: current,
          message: `Managed runtime "${id}" (${current.version ?? "ready"}) is already installed.`,
        };
      }
    }

    const stagingDir = join(this.runtimesDir, `.staging-${id}-${randomUUID()}`);
    const payloadDir = join(stagingDir, "payload");
    mkdirSync(payloadDir, { recursive: true, mode: 0o700 });

    try {
      let stagedBinary: string | null = null;
      let swapSourceDir = payloadDir;

      if (this.#customInstaller) {
        const customRes = await this.#customInstaller({
          runtimeId: id,
          mirror,
          stagingDir: payloadDir,
          platform: this.platform,
          arch: this.arch,
          ...(signal ? { signal } : {}),
        });
        if (customRes?.payloadDir) swapSourceDir = customRes.payloadDir;
        stagedBinary =
          customRes?.binaryPath ??
          findBinaryInRoot(swapSourceDir, id, spec.command, this.platform, this.#baseEnv) ??
          findBinaryRecursive(swapSourceDir, spec.command, this.platform, this.#baseEnv);
      } else {
        const dlSpec = resolveRuntimeDownloadSpec(id, this.platform, this.arch, mirror, this.#baseEnv);
        if (!dlSpec) {
          const current = await this.#inspectInternal(id, { fresh: true, ...(signal ? { signal } : {}) }, true);
          return {
            ok: false,
            runtime: current,
            message: `Automatic managed install for "${id}" is not supported on ${this.platform}/${this.arch}; install it via your OS package manager or set ${spec.envOverride}.`,
          };
        }

        const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
        const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        const response = await this.#fetchImpl(dlSpec.url, { redirect: "follow", signal: combinedSignal });
        if (!response.ok) {
          throw new Error(`Download failed (${response.status} ${response.statusText}) from ${dlSpec.url}`);
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.byteLength === 0) {
          throw new Error(`Downloaded archive for "${id}" was empty`);
        }
        if (dlSpec.sha256) {
          const actual = createHash("sha256").update(bytes).digest("hex");
          if (actual.toLowerCase() !== dlSpec.sha256.toLowerCase()) {
            throw new Error(`SHA-256 mismatch for "${id}": expected ${dlSpec.sha256}, got ${actual}`);
          }
        }

        const ext = dlSpec.archiveFormat === "zip" ? ".zip" : dlSpec.archiveFormat === "tar.xz" ? ".tar.xz" : ".tar.gz";
        const archivePath = join(stagingDir, `archive${ext}`);
        const extractDir = join(stagingDir, "extracted");
        writeFileSync(archivePath, bytes, { mode: 0o600 });

        if (this.#extractArchive) {
          await this.#extractArchive({
            archivePath,
            extractDir,
            format: dlSpec.archiveFormat,
            ...(signal ? { signal } : {}),
          });
        } else {
          await defaultExtractArchive({
            archivePath,
            extractDir,
            format: dlSpec.archiveFormat,
            platform: this.platform,
            ...(signal ? { signal } : {}),
          });
        }
        assertExtractedInside(extractDir);

        const extractedBin = findBinaryRecursive(extractDir, spec.command, this.platform, this.#baseEnv);
        if (!extractedBin) {
          throw new Error(`Archive for "${id}" did not contain executable "${spec.command}"`);
        }

        if (dlSpec.preserveTree) {
          swapSourceDir = extractDir;
          stagedBinary = extractedBin;
        } else {
          const destBin = join(payloadDir, this.platform === "win32" ? `${spec.command}.exe` : spec.command);
          copyFileSync(extractedBin, destBin);
          if (this.platform !== "win32") chmodSync(destBin, 0o755);
          stagedBinary = destBin;

          // Copy sibling alias binaries if bundled in the same archive (e.g. uvx next to uv).
          for (const alias of spec.aliases) {
            const sib = findSiblingBinary(extractedBin, alias, this.platform, this.#baseEnv);
            if (!sib) continue;
            const destSib = join(payloadDir, this.platform === "win32" ? `${alias}.exe` : alias);
            copyFileSync(sib, destSib);
            if (this.platform !== "win32") chmodSync(destSib, 0o755);
          }
        }
      }

      if (!stagedBinary || !existsSync(stagedBinary)) {
        throw new Error(`Staged binary for "${id}" was not found`);
      }
      if (this.platform !== "win32") {
        chmodSync(stagedBinary, 0o755);
      }

      // Verify staged executable runs cleanly before atomic swap!
      const verified = await probeBinaryVersion(id, stagedBinary, spec.versionArgs, this.#baseEnv, signal);
      if (!verified.ok) {
        throw new Error(`Verification failed for "${id}": ${verified.error}`);
      }

      // Atomic directory swap into `<dataDir>/runtimes/<id>/` with rollback safety.
      const targetDir = join(this.runtimesDir, id);
      const backupDir = join(this.runtimesDir, `.prev-${id}-${randomUUID()}`);
      let backedUp = false;
      if (existsSync(targetDir)) {
        renameSync(targetDir, backupDir);
        backedUp = true;
      }
      try {
        renameSync(swapSourceDir, targetDir);
      } catch (swapErr) {
        if (backedUp && !existsSync(targetDir)) {
          try {
            renameSync(backupDir, targetDir);
          } catch {
            // preserve error
          }
        }
        throw swapErr;
      }
      if (backedUp) {
        rmSync(backupDir, { recursive: true, force: true });
      }

      this.#unhealthyManaged.delete(id);
      this.invalidate(id);
      this.syncShims();
      const fresh = await this.#inspectInternal(id, { fresh: true, ...(signal ? { signal } : {}) }, true);
      return {
        ok: true,
        runtime: fresh,
        message: `Installed managed runtime "${id}"${fresh.version ? ` (${fresh.version})` : ""}.`,
      };
    } catch (err) {
      const current = await this.#inspectInternal(id, { fresh: true }, true).catch<RuntimeStatusEntry>(() => ({
        id,
        command: spec.command,
        aliases: [...spec.aliases],
        required: spec.required,
        status: "error",
        source: "missing",
        path: null,
        version: null,
        bundledAvailable: false,
        installable: true,
        sizeHintMb: spec.sizeHintMb,
        error: err instanceof Error ? err.message : String(err),
      }));
      return {
        ok: false,
        runtime: current,
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}
