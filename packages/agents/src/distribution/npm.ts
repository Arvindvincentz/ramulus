import { createHash, timingSafeEqual } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import stripJsonComments from "strip-json-comments";
import { z } from "zod";
import { AgentProcess, BINARY_CACHE_TTL_MS, getBinaryCacheEpoch } from "../internal/process.ts";
import { createNpmCacheByteMonitor, probeContentLength, type SoftwareProgressUpdate } from "../software/progress.ts";
import { verifyAcp } from "./verify-acp.ts";
import { compareAgentVersions } from "./version.ts";

export const npmRegistry = "https://registry.npmjs.org";
export const npmIntegrity = /^sha512-[A-Za-z0-9+/]{86}==$/;
const DEFAULT_WIN32_PATHEXT = ".EXE;.CMD;.BAT;.COM";

export interface PinnedPackage {
  installName: string;
  version: string;
  tarball: string;
  integrity: string;
  entry: string;
}

export interface PinnedRelease {
  main: PinnedPackage;
  companion?: PinnedPackage;
  acp?: { args: readonly string[]; env: NodeJS.ProcessEnv };
}

export interface NpmTool {
  kind?: "npm" | "bun";
  binary: string;
  args: string[];
}

export interface FindNpmOptions {
  platform?: NodeJS.Platform;
  pathext?: string;
  execPath?: string;
}

const MAX_NPM_CACHE_ENTRIES = 32;
const npmCache = new Map<string, { epoch: number; value: NpmTool | undefined; expiresAt: number }>();
const npmInFlight = new Map<string, Promise<NpmTool | undefined>>();

function pathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return env.PATH ?? env.Path ?? env.path ?? "";
  }
  return env.PATH ?? "";
}

function isAbsoluteForPlatform(dir: string, platform: NodeJS.Platform): boolean {
  return isAbsolute(dir) || (platform === "win32" && /^[A-Za-z]:[/\\]/.test(dir));
}

function pathDirectories(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  execPath: string = process.execPath,
): string[] {
  const pathSep = platform === "win32" ? ";" : delimiter;
  const rawDirs = [
    dirname(execPath),
    ...pathValue(env, platform)
      .split(pathSep)
      .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1")),
  ];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of rawDirs) {
    if (!dir || !isAbsoluteForPlatform(dir, platform)) continue;
    const key = platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(dir);
  }
  return dirs;
}

function bunSearchDirectories(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, execPath: string): string[] {
  const dirs = [...pathDirectories(env, platform, execPath)];
  const bundledDir = env.RAMULUS_BUNDLED_RUNTIMES_DIR?.trim();
  if (bundledDir && isAbsoluteForPlatform(bundledDir, platform)) {
    const key = platform === "win32" ? bundledDir.toLowerCase() : bundledDir;
    if (!dirs.some((existing) => (platform === "win32" ? existing.toLowerCase() : existing) === key)) {
      dirs.push(bundledDir);
    }
  }
  return dirs;
}

function toolCandidateNames(name: string, platform: NodeJS.Platform, pathext: string | undefined): string[] {
  if (platform !== "win32") return [name];
  const rawExts = (pathext?.trim() || DEFAULT_WIN32_PATHEXT)
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean)
    .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`));
  const seen = new Set<string>();
  const names: string[] = [];
  for (const ext of rawExts) {
    for (const variant of [ext.toLowerCase(), ext]) {
      const candidate = `${name}${variant}`;
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      names.push(candidate);
    }
  }
  return names;
}

function bundledNpmCliPaths(execPath: string, platform: NodeJS.Platform): string[] {
  const base = dirname(execPath);
  if (platform === "win32") {
    return [
      join(base, "node_modules", "npm", "bin", "npm-cli.js"),
      join(base, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    ];
  }
  return [join(base, "../lib/node_modules/npm/bin/npm-cli.js")];
}

function npmCacheKey(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, execPath: string, pathext: string): string {
  return `${platform}\0${execPath}\0${pathValue(env, platform)}\0${env.RAMULUS_BUNDLED_RUNTIMES_DIR ?? ""}\0${pathext}`;
}

function readCachedNpm(key: string): { hit: true; value: NpmTool | undefined } | { hit: false } {
  const entry = npmCache.get(key);
  if (!entry) return { hit: false };
  if (entry.epoch !== getBinaryCacheEpoch() || Date.now() >= entry.expiresAt) {
    npmCache.delete(key);
    return { hit: false };
  }
  return { hit: true, value: entry.value };
}

function writeCachedNpm(key: string, epoch: number, value: NpmTool | undefined): void {
  if (epoch !== getBinaryCacheEpoch()) return;
  if (npmCache.size >= MAX_NPM_CACHE_ENTRIES) {
    const oldest = npmCache.keys().next();
    if (!oldest.done) npmCache.delete(oldest.value);
  }
  npmCache.set(key, { epoch, value, expiresAt: Date.now() + BINARY_CACHE_TTL_MS });
}

function accessibleFileSync(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

async function accessibleFileAsync(path: string, mode: number): Promise<boolean> {
  try {
    await access(path, mode);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Non-blocking npm / bun lookup sharing the PATH/epoch cache with `findNpm()`. */
export async function findNpmAsync(
  env: NodeJS.ProcessEnv = process.env,
  options: FindNpmOptions = {},
): Promise<NpmTool | undefined> {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const pathext = platform === "win32" ? (options.pathext ?? env.PATHEXT ?? env.Pathext ?? DEFAULT_WIN32_PATHEXT) : "";
  const key = npmCacheKey(env, platform, execPath, pathext);
  const cached = readCachedNpm(key);
  if (cached.hit) return cached.value;

  const epoch = getBinaryCacheEpoch();
  const inflightKey = `${epoch}\0${key}`;
  const existing = npmInFlight.get(inflightKey);
  if (existing) return existing;

  const execMode = platform === "win32" ? constants.R_OK : constants.X_OK;
  const pending = (async (): Promise<NpmTool | undefined> => {
    for (const bundled of bundledNpmCliPaths(execPath, platform)) {
      if (await accessibleFileAsync(bundled, constants.R_OK)) {
        return { kind: "npm", binary: execPath, args: [bundled] };
      }
    }
    const npmNames = toolCandidateNames("npm", platform, pathext);
    for (const directory of pathDirectories(env, platform, execPath)) {
      for (const name of npmNames) {
        const binary = join(directory, name);
        if (await accessibleFileAsync(binary, execMode)) {
          return { kind: "npm", binary, args: [] };
        }
      }
    }
    const bunNames = toolCandidateNames("bun", platform, pathext);
    for (const directory of bunSearchDirectories(env, platform, execPath)) {
      for (const name of bunNames) {
        const binary = join(directory, name);
        if (await accessibleFileAsync(binary, execMode)) {
          return { kind: "bun", binary, args: [] };
        }
      }
    }
    return undefined;
  })().then((found) => {
    if (npmInFlight.get(inflightKey) === pending) npmInFlight.delete(inflightKey);
    writeCachedNpm(key, epoch, found);
    return found;
  });

  npmInFlight.set(inflightKey, pending);
  return pending;
}

/** Cached npm / bun lookup (returns immediately when warmed by `findNpmAsync()` / `detectToolchains()`). */
export function findNpm(env: NodeJS.ProcessEnv = process.env, options: FindNpmOptions = {}): NpmTool | undefined {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const pathext = platform === "win32" ? (options.pathext ?? env.PATHEXT ?? env.Pathext ?? DEFAULT_WIN32_PATHEXT) : "";
  const key = npmCacheKey(env, platform, execPath, pathext);
  const cached = readCachedNpm(key);
  if (cached.hit) return cached.value;

  const epoch = getBinaryCacheEpoch();
  const execMode = platform === "win32" ? constants.R_OK : constants.X_OK;
  for (const bundled of bundledNpmCliPaths(execPath, platform)) {
    if (accessibleFileSync(bundled, constants.R_OK)) {
      const tool: NpmTool = { kind: "npm", binary: execPath, args: [bundled] };
      writeCachedNpm(key, epoch, tool);
      return tool;
    }
  }
  const npmNames = toolCandidateNames("npm", platform, pathext);
  for (const directory of pathDirectories(env, platform, execPath)) {
    for (const name of npmNames) {
      const binary = join(directory, name);
      if (accessibleFileSync(binary, execMode)) {
        const tool: NpmTool = { kind: "npm", binary, args: [] };
        writeCachedNpm(key, epoch, tool);
        return tool;
      }
    }
  }
  const bunNames = toolCandidateNames("bun", platform, pathext);
  for (const directory of bunSearchDirectories(env, platform, execPath)) {
    for (const name of bunNames) {
      const binary = join(directory, name);
      if (accessibleFileSync(binary, execMode)) {
        const tool: NpmTool = { kind: "bun", binary, args: [] };
        writeCachedNpm(key, epoch, tool);
        return tool;
      }
    }
  }
  writeCachedNpm(key, epoch, undefined);
  return undefined;
}

/** Finds a `bun` executable in `env` / bundled runtimes (used as fallback when `npm` lacks staging source flags). */
export function findBun(env: NodeJS.ProcessEnv = process.env, options: FindNpmOptions = {}): NpmTool | undefined {
  const platform = options.platform ?? process.platform;
  const execPath = options.execPath ?? process.execPath;
  const pathext = platform === "win32" ? (options.pathext ?? env.PATHEXT ?? env.Pathext ?? DEFAULT_WIN32_PATHEXT) : "";
  const execMode = platform === "win32" ? constants.R_OK : constants.X_OK;
  const bunNames = toolCandidateNames("bun", platform, pathext);
  for (const directory of bunSearchDirectories(env, platform, execPath)) {
    for (const name of bunNames) {
      const binary = join(directory, name);
      if (accessibleFileSync(binary, execMode)) {
        return { kind: "bun", binary, args: [] };
      }
    }
  }
  return undefined;
}

async function run(binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  signal.throwIfAborted();
  let spawnBinary = binary;
  let spawnArgs = args;
  let spawnEnv = env;
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(binary)) {
    spawnBinary = process.env.ComSpec || "cmd.exe";
    spawnArgs = ["/d", "/c", binary, ...args];
  } else if (process.versions.electron && binary === process.execPath) {
    spawnEnv = { ...env, ELECTRON_RUN_AS_NODE: "1" };
  }
  const command = new AgentProcess(spawnBinary, spawnArgs, { cwd, env: spawnEnv });
  const abort = () => command.kill("SIGKILL");
  signal.addEventListener("abort", abort, { once: true });
  command.child.stdin.end();
  let stdout = "";
  command.child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout = (stdout + chunk).slice(-16 * 1024);
  });
  try {
    const result = await command.exited;
    signal.throwIfAborted();
    if (result.code !== 0)
      throw new Error(`Agent staging command failed: ${result.error ?? result.code ?? result.signal}`);
    return { stdout, stderr: command.stderrTail() };
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

const lockfile = z.object({
  lockfileVersion: z.literal(3),
  packages: z.record(
    z.string(),
    z.object({
      version: z.string().optional(),
      resolved: z.string().optional(),
      integrity: z.string().optional(),
    }),
  ),
});
const bunLockfile = z.object({
  lockfileVersion: z.number().int().min(0),
  packages: z.record(z.string(), z.array(z.unknown())),
});
const registryTarball = /^https:\/\/registry\.npmjs\.org\/(?:@[\w.-]+\/)?[\w.-]+\/-\/[\w.+-]+\.tgz$/;
const npmSpecPattern = /^((?:@[\w.-]+\/)?[\w.-]+)@([^/\s]+)$/;
const sourceFlags = ["allow-git", "allow-remote", "allow-file", "allow-directory"] as const;

/** Constant-time SHA-512 SRI integrity check for downloaded tarballs. */
export function verifySha512Integrity(data: Uint8Array, expectedIntegrity: string): boolean {
  if (!npmIntegrity.test(expectedIntegrity)) return false;
  const actual = `sha512-${createHash("sha512").update(data).digest("base64")}`;
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expectedIntegrity, "utf8");
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
}

function integrityMatches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Strictly verifies a Bun text lockfile (`bun.lock`) against the resolved official npm release. Returns total package count. */
export function verifyBunLockContent(rawLock: string, release: PinnedRelease): number {
  const parsedJson = JSON.parse(stripJsonComments(rawLock, { trailingCommas: true })) as unknown;
  const { packages } = bunLockfile.parse(parsedJson);
  const parsedEntries = new Map<string, { name: string; version: string; registry: string; integrity: string }>();

  for (const [key, tuple] of Object.entries(packages)) {
    if (tuple.length < 4) {
      throw new Error("Agent lockfile contains an unverified npm dependency");
    }
    const [spec, registryOrUrl, _meta, integrity] = tuple;
    if (typeof spec !== "string" || typeof registryOrUrl !== "string" || typeof integrity !== "string") {
      throw new Error("Agent lockfile contains an unverified npm dependency");
    }
    const specMatch = npmSpecPattern.exec(spec);
    if (
      !specMatch ||
      spec.includes("://") ||
      spec.includes("..") ||
      !npmIntegrity.test(integrity) ||
      (registryOrUrl !== "" &&
        registryOrUrl !== npmRegistry &&
        registryOrUrl !== `${npmRegistry}/` &&
        !registryTarball.test(registryOrUrl))
    ) {
      throw new Error("Agent lockfile contains an unverified npm dependency");
    }
    const resolvedName = specMatch[1] ?? "";
    const resolvedVersion = specMatch[2] ?? "";
    parsedEntries.set(key, { name: resolvedName, version: resolvedVersion, registry: registryOrUrl, integrity });
  }

  for (const pinned of [release.main, release.companion]) {
    if (!pinned) continue;
    const entry =
      parsedEntries.get(pinned.installName) ?? parsedEntries.get(`${release.main.installName}/${pinned.installName}`);
    if (!entry) {
      throw new Error(`bun lockfile disagrees with the resolved release of ${pinned.installName}`);
    }
    const expectedTarball = `${npmRegistry}/${entry.name}/-/${entry.name.split("/").at(-1)}-${entry.version}.tgz`;
    const resolvedTarball = registryTarball.test(entry.registry) ? entry.registry : expectedTarball;
    if (
      entry.version !== pinned.version ||
      resolvedTarball !== pinned.tarball ||
      !integrityMatches(entry.integrity, pinned.integrity)
    ) {
      throw new Error(`bun lockfile disagrees with the resolved release of ${pinned.installName}`);
    }
  }
  return parsedEntries.size;
}

async function verifyLock(project: string, release: PinnedRelease): Promise<number> {
  const { packages } = lockfile.parse(JSON.parse(await readFile(join(project, "package-lock.json"), "utf8")));
  let packageCount = 0;
  for (const [path, entry] of Object.entries(packages)) {
    if (path) {
      packageCount += 1;
      if (!registryTarball.test(entry.resolved ?? "") || !npmIntegrity.test(entry.integrity ?? "")) {
        throw new Error("Agent lockfile contains an unverified npm dependency");
      }
    }
  }
  for (const pinned of [release.main, release.companion]) {
    if (!pinned) continue;
    const entry = packages[`node_modules/${pinned.installName}`];
    if (
      entry?.version !== pinned.version ||
      entry.resolved !== pinned.tarball ||
      !entry.integrity ||
      !integrityMatches(entry.integrity, pinned.integrity)
    ) {
      throw new Error(`npm lockfile disagrees with the resolved release of ${pinned.installName}`);
    }
  }
  return packageCount;
}

async function verifyInstalledPackageVersion(project: string, pinned: PinnedPackage): Promise<void> {
  const pkgJsonPath = join(project, "node_modules", pinned.installName, "package.json");
  try {
    const raw = JSON.parse(await readFile(pkgJsonPath, "utf8")) as { version?: unknown };
    if (typeof raw.version === "string" && raw.version !== pinned.version) {
      throw new Error(`Installed package version mismatch for ${pinned.installName}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

async function executable(project: string, pinned: PinnedPackage): Promise<string> {
  const pkg = join(project, "node_modules", pinned.installName);
  const target = await realpath(join(pkg, pinned.entry));
  if (!target.startsWith(`${pkg}${sep}`) || !(await stat(target)).isFile()) {
    throw new Error(`Invalid executable for ${pinned.installName}`);
  }
  await access(target, process.platform === "win32" ? constants.R_OK : constants.X_OK);
  return target;
}

function resolveVerificationLaunch(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  if (process.platform === "win32" && /\.[cm]?js$/i.test(binary)) {
    return {
      command: process.execPath,
      args: [binary, ...args],
      env: process.versions.electron ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env,
    };
  }
  return { command: binary, args: [...args], env };
}

export async function stageNpmRelease(
  npm: NpmTool,
  release: PinnedRelease,
  stage: string,
  signal: AbortSignal,
  onVerify: () => void,
  onProgress?: (update: SoftwareProgressUpdate) => void,
  callerEnv: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  signal.throwIfAborted();
  const root = await realpath(stage);
  const project = await mkdtemp(join(root, "release-"));
  const scratch = await mkdtemp(join(project, ".staging-"));
  let binary: string;
  try {
    const home = join(scratch, "home");
    const tmp = join(scratch, "tmp");
    await Promise.all([mkdir(home), mkdir(tmp)]);
    const { main, companion } = release;
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({ private: true, dependencies: { [main.installName]: main.version } }),
      { flag: "wx" },
    );

    const networkEnv: NodeJS.ProcessEnv = {};
    for (const key of [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "NO_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
      "no_proxy",
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
    ]) {
      const val = callerEnv[key] ?? process.env[key];
      if (val) networkEnv[key] = val;
    }
    const env: NodeJS.ProcessEnv = {
      ...networkEnv,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: tmp,
      TEMP: tmp,
      TMP: tmp,
      PATH: pathDirectories(callerEnv).join(delimiter),
    };

    const toolKind = npm.kind ?? "npm";
    if (toolKind === "bun") {
      const cacheDir = join(scratch, "bun-cache");
      const bunfigPath = join(scratch, "bunfig.toml");
      await mkdir(cacheDir, { recursive: true });
      await writeFile(
        bunfigPath,
        [
          "[install]",
          `registry = "${npmRegistry}"`,
          'auto = "disable"',
          "exact = true",
          "saveTextLockfile = true",
          'linker = "hoisted"',
          "",
        ].join("\n"),
        { flag: "wx" },
      );
      const bunEnv: NodeJS.ProcessEnv = { ...env, BUN_INSTALL_CACHE_DIR: cacheDir };
      const bunBaseArgs = [
        `--registry=${npmRegistry}`,
        `--cache-dir=${cacheDir}`,
        `--config=${bunfigPath}`,
        "--ignore-scripts",
        "--no-progress",
        "--no-summary",
        "--linker=hoisted",
      ];
      const bunRun = (args: string[], deadline = signal) =>
        run(npm.binary, [...npm.args, "install", ...bunBaseArgs, ...args], project, bunEnv, deadline);

      await bunRun(["--lockfile-only", "--save-text-lockfile"]);
      const rawBunLock = await readFile(join(project, "bun.lock"), "utf8");
      const bunPackageCount = verifyBunLockContent(rawBunLock, release);

      let estimatedTotalBytes: number | null = null;
      if (onProgress) {
        const directCount = release.companion ? 2 : 1;
        if (bunPackageCount <= directCount) {
          const tarballUrls = [release.main.tarball, ...(release.companion ? [release.companion.tarball] : [])];
          const sizes = await Promise.all(tarballUrls.map((url) => probeContentLength(url, signal)));
          const sum = sizes.reduce<number>((acc, s) => acc + (typeof s === "number" && s > 0 ? s : 0), 0);
          estimatedTotalBytes = sum > 0 ? sum : null;
        }
        onProgress({
          phase: "downloading",
          downloadedBytes: 0,
          totalBytes: estimatedTotalBytes,
          bytesPerSecond: null,
          progress: null,
        });
      }
      const monitor = onProgress ? createNpmCacheByteMonitor(cacheDir, estimatedTotalBytes, onProgress, "bun") : null;
      try {
        await bunRun(["--frozen-lockfile"]);
      } finally {
        monitor?.stop();
      }
    } else {
      const config = [
        `--registry=${npmRegistry}`,
        `--cache=${join(scratch, "npm-cache")}`,
        `--userconfig=${join(scratch, "user.npmrc")}`,
        `--globalconfig=${join(scratch, "global.npmrc")}`,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--no-update-notifier",
        "--fetch-retries=2",
        "--fetch-retry-mintimeout=500",
        "--fetch-retry-maxtimeout=2000",
        "--fetch-timeout=30000",
      ];
      const npmRun = (args: string[], deadline = signal) =>
        run(npm.binary, [...npm.args, ...config, ...args], project, env, deadline);
      const tools = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
      const { stdout: settings } = await npmRun(["config", "get", ...sourceFlags], tools);
      const supported = new Set(
        settings
          .trim()
          .split(/\r?\n/)
          .map((line) => line.trim()),
      );
      if (!sourceFlags.every((flag) => ["all", "none", "root"].some((value) => supported.has(`${flag}=${value}`)))) {
        throw new Error("npm does not support managed Agent staging source restrictions");
      }
      config.push(...sourceFlags.map((flag) => `--${flag}=none`));

      await npmRun(["install", "--package-lock-only", "--lockfile-version=3"]);
      const npmPackageCount = await verifyLock(project, release);

      const cacheDir = join(scratch, "npm-cache");
      let estimatedTotalBytes: number | null = null;
      if (onProgress) {
        const directCount = release.companion ? 2 : 1;
        if (npmPackageCount <= directCount) {
          const tarballUrls = [release.main.tarball, ...(release.companion ? [release.companion.tarball] : [])];
          const sizes = await Promise.all(tarballUrls.map((url) => probeContentLength(url, signal)));
          const sum = sizes.reduce<number>((acc, s) => acc + (typeof s === "number" && s > 0 ? s : 0), 0);
          estimatedTotalBytes = sum > 0 ? sum : null;
        }
        onProgress({
          phase: "downloading",
          downloadedBytes: 0,
          totalBytes: estimatedTotalBytes,
          bytesPerSecond: null,
          progress: null,
        });
      }
      const monitor = onProgress ? createNpmCacheByteMonitor(cacheDir, estimatedTotalBytes, onProgress, "npm") : null;
      try {
        await npmRun(["ci"]);
      } finally {
        monitor?.stop();
      }
    }

    signal.throwIfAborted();
    onVerify();
    if (companion) {
      await verifyInstalledPackageVersion(project, companion);
      await executable(project, companion);
    }
    await verifyInstalledPackageVersion(project, main);
    binary = await executable(project, main);
    const verify = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const versionLaunch = resolveVerificationLaunch(binary, ["--version"], env);
    const { stdout, stderr } = await run(versionLaunch.command, versionLaunch.args, project, versionLaunch.env, verify);
    if (compareAgentVersions(stdout.trim() || stderr, main.version) !== 0) {
      throw new Error("Staged Agent did not report the resolved version");
    }
    if (release.acp) {
      const acpDeadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      const acpLaunch = resolveVerificationLaunch(binary, release.acp.args, { ...env, ...release.acp.env });
      await verifyAcp(acpLaunch.command, acpLaunch.args, scratch, acpLaunch.env, acpDeadline);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  signal.throwIfAborted();
  // Keep the caller's spelling of the stage path so it can move the entire tree.
  return resolve(stage, relative(root, binary));
}
