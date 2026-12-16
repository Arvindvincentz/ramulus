// OS execution sandbox (macOS Seatbelt, Linux bubblewrap, Windows restricted env/path guard)
// plus canonical symlink-safe workspace path fencing and sensitive host path protection.
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const MACOS_SANDBOX_EXEC = "/usr/bin/sandbox-exec";

const SENSITIVE_ENV_ALLOWLIST = new Set([
  "RAMULUS_AGENT_TOKEN",
  "RAMULUS_HOST_URL",
  "RAMULUS_HOST_SOCKET",
  "RAMULUS_AGENT_ID",
  "RAMULUS_COMPANION_ID",
  "RAMULUS_WORKSPACE_ID",
  "RAMULUS_SESSION_ID",
  "RAMULUS_CLI_BIN",
]);

const SENSITIVE_ENV_EXACT = new Set([
  "RAMULUS_HOST_TOKEN",
  "RAMULUS_VAULT_KEY_FILE",
  "RAMULUS_PUSH_GATEWAY_TOKEN",
  "RAMULUS_DESKTOP_BROWSER_BRIDGE_URL",
  "RAMULUS_DESKTOP_BROWSER_BRIDGE_TOKEN",
  "RAMULUS_DESKTOP_RENDER_BRIDGE_URL",
  "RAMULUS_DESKTOP_RENDER_BRIDGE_TOKEN",
  "RAMULUS_COMPUTER_SOCKET",
  "RAMULUS_COMPUTER_MEDIA_SOCKET",
  "RAMULUS_COMPUTER_OWNER_PID",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "TAVILY_API_KEY",
  "BRAVE_API_KEY",
  "EXA_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "PYPI_TOKEN",
  "HF_TOKEN",
  "HUGGING_FACE_HUB_TOKEN",
  "DATABASE_URL",
  "POSTGRES_PASSWORD",
  "REDIS_PASSWORD",
  "COPILOT_GITHUB_TOKEN",
  "CURSOR_API_KEY",
  "XAI_API_KEY",
  "GROK_DEPLOYMENT_KEY",
  "DEVIN_API_KEY",
  "QODER_API_KEY",
]);

const SENSITIVE_ENV_SUFFIX_RE =
  /(?:_API_KEY|_SECRET_KEY|_SECRET_ACCESS_KEY|_ACCESS_KEY|_SESSION_TOKEN|_PRIVATE_KEY|_AUTH_TOKEN|_CLIENT_SECRET|_BEARER_TOKEN)$/;

function isCaseInsensitivePlatform(plat: NodeJS.Platform): boolean {
  return plat === "darwin" || plat === "win32";
}

function normCompare(p: string, plat: NodeJS.Platform): string {
  let end = p.length;
  while (end > 0 && (p.charCodeAt(end - 1) === 47 || p.charCodeAt(end - 1) === 92)) end--;
  const cleaned = (end === p.length ? p : p.slice(0, end)) || p;
  return isCaseInsensitivePlatform(plat) ? cleaned.toLowerCase() : cleaned;
}

/**
 * Resolve a path canonically by calling `realpathSync` on the path itself or, if it does
 * not yet exist, on its nearest existing ancestor and re-attaching the remaining segments.
 * Prevents symlinks from silently escaping workspace boundaries.
 */
export function canonicalizePathSync(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    const trailing: string[] = [];
    let current = abs;
    while (true) {
      const parent = dirname(current);
      if (parent === current) {
        return abs;
      }
      trailing.unshift(basename(current));
      current = parent;
      try {
        const realParent = realpathSync(current);
        return join(realParent, ...trailing);
      } catch {
        // Keep walking toward filesystem root.
      }
    }
  }
}

/**
 * Check whether `targetPath` (resolved relative to `root` if relative) canonically lies
 * within `root`, following symlinks on both `root` and `targetPath` (or nearest ancestor).
 */
export function isCanonicalPathInsideRootSync(
  root: string,
  targetPath: string,
  plat: NodeJS.Platform = process.platform,
): boolean {
  const rootReal = canonicalizePathSync(root);
  const candidate = resolve(root, targetPath);
  const targetReal = canonicalizePathSync(candidate);

  const rootCmp = normCompare(rootReal, plat);
  const targetCmp = normCompare(targetReal, plat);
  const rel = relative(rootCmp, targetCmp);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function pathMatchesSubpath(candidate: string, dirPath: string, plat: NodeJS.Platform): boolean {
  const c = normCompare(candidate, plat);
  const d = normCompare(dirPath, plat);
  if (c === d) return true;
  const rel = relative(d, c);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

const BINARY_PATH_CACHE_TTL_MS = 30_000;
const BINARY_PATH_CACHE_MAX = 128;
const binaryPathCache = new Map<string, { value: string | null; expiresAt: number }>();

const SENSITIVE_LOCATIONS_CACHE_TTL_MS = 30_000;
const SENSITIVE_LOCATIONS_CACHE_MAX = 32;
const sensitiveLocationsCache = new Map<string, { value: SensitiveHostLocations; expiresAt: number }>();

/**
 * Resolve an executable binary on `env.PATH` (honoring `PATHEXT` on Windows).
 */
export function resolveBinaryOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  plat: NodeJS.Platform = process.platform,
): string | null {
  const trimmed = name.trim();
  if (!trimmed) return null;

  const isExecutableFile = (candidate: string): boolean => {
    try {
      const info = statSync(candidate);
      if (!info.isFile()) return false;
      if (plat !== "win32") accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  if (trimmed.includes("/") || trimmed.includes("\\")) {
    return isExecutableFile(trimmed) ? trimmed : null;
  }

  const pathVar = env.PATH ?? env.Path ?? "";
  const pathext = plat === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM") : "";
  const cacheKey = `${plat}\0${trimmed}\0${pathVar}\0${pathext}`;
  const now = Date.now();
  const cached = binaryPathCache.get(cacheKey);
  if (cached && now < cached.expiresAt) {
    if (!cached.value || isExecutableFile(cached.value)) return cached.value;
    binaryPathCache.delete(cacheKey);
  }

  const pathSep = plat === "win32" ? ";" : delimiter;
  const dirs = pathVar.split(pathSep).filter(Boolean);
  const exts =
    plat === "win32"
      ? pathext
          .split(";")
          .map((e) => e.trim())
          .filter(Boolean)
      : [""];

  const hasKnownExt = plat === "win32" && exts.some((ext) => trimmed.toLowerCase().endsWith(ext.toLowerCase()));

  let found: string | null = null;
  outer: for (const dir of dirs) {
    if (hasKnownExt) {
      const full = join(dir, trimmed);
      if (isExecutableFile(full)) {
        found = full;
        break;
      }
      continue;
    }
    for (const ext of exts) {
      const full = join(dir, ext ? `${trimmed}${ext}` : trimmed);
      if (isExecutableFile(full)) {
        found = full;
        break outer;
      }
    }
  }
  if (binaryPathCache.size >= BINARY_PATH_CACHE_MAX) {
    const oldest = binaryPathCache.keys().next();
    if (!oldest.done) binaryPathCache.delete(oldest.value);
  }
  binaryPathCache.set(cacheKey, { value: found, expiresAt: now + BINARY_PATH_CACHE_TTL_MS });
  return found;
}

interface SensitiveHostLocations {
  /** Directories whose entire subtrees contain sensitive credentials/cookies. */
  dirs: string[];
  /** Exact sensitive token file paths (e.g. `<RAMULUS_HOME>/host/token`). */
  tokenFiles: string[];
  /** Directories where any entry starting with `vault` is sensitive (`<RAMULUS_HOME>/host`). */
  vaultParents: string[];
}

function collectUniquePaths(rawPaths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const resolved = resolve(trimmed);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
    const canonical = canonicalizePathSync(resolved);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

function collectHomeDirs(env: NodeJS.ProcessEnv): string[] {
  const raw: string[] = [];
  if (env.HOME?.trim()) raw.push(env.HOME.trim());
  if (env.USERPROFILE?.trim()) raw.push(env.USERPROFILE.trim());
  try {
    const sysHome = homedir();
    if (sysHome) raw.push(sysHome);
  } catch {
    // Ignore if OS homedir is unavailable.
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of raw) {
    const r = resolve(h);
    if (!seen.has(r)) {
      seen.add(r);
      out.push(r);
    }
  }
  return out;
}

function collectRamulusHomes(env: NodeJS.ProcessEnv, homes: string[]): string[] {
  const raw: string[] = [];
  if (env.RAMULUS_HOME?.trim()) raw.push(env.RAMULUS_HOME.trim());
  if (env.RAMULUS_DATA_DIR?.trim()) raw.push(env.RAMULUS_DATA_DIR.trim());
  for (const home of homes) {
    raw.push(join(home, ".ramulus"));
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const r = resolve(item);
    if (!seen.has(r)) {
      seen.add(r);
      out.push(r);
    }
  }
  return out;
}

/**
 * Enumerate sensitive host paths that must never be accessed by sandboxed runs or
 * non-`full` file tools (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, browser profiles/cookies,
 * and `<RAMULUS_HOME>/host/vault*` + `<RAMULUS_HOME>/host/token`).
 */
function getSensitiveHostLocations(
  env: NodeJS.ProcessEnv = process.env,
  plat: NodeJS.Platform = process.platform,
): SensitiveHostLocations {
  const cacheKey = [
    plat,
    env.HOME ?? "",
    env.USERPROFILE ?? "",
    env.RAMULUS_HOME ?? "",
    env.RAMULUS_DATA_DIR ?? "",
    env.LOCALAPPDATA ?? "",
    env.APPDATA ?? "",
  ].join("\0");
  const now = Date.now();
  const cached = sensitiveLocationsCache.get(cacheKey);
  if (cached && now < cached.expiresAt) {
    return cached.value;
  }

  const homes = collectHomeDirs(env);
  const ramulusHomes = collectRamulusHomes(env, homes);
  const rawDirs: string[] = [];
  const rawTokens: string[] = [];
  const rawVaultParents: string[] = [];

  for (const home of homes) {
    rawDirs.push(
      join(home, ".ssh"),
      join(home, ".aws"),
      join(home, ".gnupg"),
      join(home, ".kube"),
      join(home, ".docker"),
      join(home, ".azure"),
      join(home, ".config", "gh"),
      join(home, ".config", "gcloud"),
      join(home, ".claude"),
      join(home, ".codex"),
      join(home, ".gemini"),
    );
    rawTokens.push(join(home, ".npmrc"), join(home, ".netrc"), join(home, ".git-credentials"), join(home, ".pypirc"));

    // macOS browser profile / cookie / keychain directories
    if (plat === "darwin") {
      rawDirs.push(
        join(home, "Library", "Application Support", "Google", "Chrome"),
        join(home, "Library", "Application Support", "Chromium"),
        join(home, "Library", "Application Support", "Microsoft Edge"),
        join(home, "Library", "Application Support", "BraveSoftware"),
        join(home, "Library", "Application Support", "Arc"),
        join(home, "Library", "Application Support", "Firefox"),
        join(home, "Library", "Safari"),
        join(home, "Library", "Cookies"),
        join(home, "Library", "Keychains"),
      );
    }

    // Linux browser profile directories
    if (plat === "linux") {
      rawDirs.push(
        join(home, ".config", "google-chrome"),
        join(home, ".config", "chromium"),
        join(home, ".config", "microsoft-edge"),
        join(home, ".config", "BraveSoftware"),
        join(home, ".mozilla", "firefox"),
      );
    }

    // Windows browser profile directories
    if (plat === "win32") {
      const localAppData = env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local");
      const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
      rawDirs.push(
        join(localAppData, "Google", "Chrome", "User Data"),
        join(localAppData, "Chromium", "User Data"),
        join(localAppData, "Microsoft", "Edge", "User Data"),
        join(localAppData, "BraveSoftware", "Brave-Browser", "User Data"),
        join(appData, "Mozilla", "Firefox"),
      );
    }
  }

  for (const rHome of ramulusHomes) {
    const hostDir = join(rHome, "host");
    rawVaultParents.push(hostDir, rHome);
    rawTokens.push(join(hostDir, "token"), join(rHome, "token"));
  }

  const result: SensitiveHostLocations = {
    dirs: collectUniquePaths(rawDirs),
    tokenFiles: collectUniquePaths(rawTokens),
    vaultParents: collectUniquePaths(rawVaultParents),
  };
  if (sensitiveLocationsCache.size >= SENSITIVE_LOCATIONS_CACHE_MAX) {
    const oldest = sensitiveLocationsCache.keys().next();
    if (!oldest.done) sensitiveLocationsCache.delete(oldest.value);
  }
  sensitiveLocationsCache.set(cacheKey, { value: result, expiresAt: now + SENSITIVE_LOCATIONS_CACHE_TTL_MS });
  return result;
}

/**
 * Returns `true` if `targetPath` (or its canonical symlink target) refers to a sensitive
 * host credential, browser profile/cookie store, or Ramulus Host vault/token path.
 */
export function isSensitiveHostPath(
  targetPath: string,
  env: NodeJS.ProcessEnv = process.env,
  plat: NodeJS.Platform = process.platform,
): boolean {
  if (!targetPath.trim()) return false;
  const candidates = collectUniquePaths([targetPath]);
  const locations = getSensitiveHostLocations(env, plat);

  for (const candidate of candidates) {
    for (const dir of locations.dirs) {
      if (pathMatchesSubpath(candidate, dir, plat)) return true;
    }
    for (const tokenFile of locations.tokenFiles) {
      if (pathMatchesSubpath(candidate, tokenFile, plat)) return true;
    }
    for (const vaultParent of locations.vaultParents) {
      const parentCmp = normCompare(vaultParent, plat);
      const candCmp = normCompare(candidate, plat);
      const rel = relative(parentCmp, candCmp);
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
      const firstSegment = rel.split(/[\\/]/)[0]?.toLowerCase() ?? "";
      if (firstSegment.startsWith("vault")) return true;
    }
  }
  return false;
}

/**
 * Strip sensitive Host vault and provider API key variables before handing an environment
 * to a sandboxed child process (`run_command`, `run_python`).
 */
export function stripSensitiveEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (SENSITIVE_ENV_ALLOWLIST.has(upper)) {
      out[key] = value;
      continue;
    }
    if (upper.startsWith("RAMULUS_VAULT_") || SENSITIVE_ENV_EXACT.has(upper) || SENSITIVE_ENV_SUFFIX_RE.test(upper)) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

function escapeSbplString(value: string): string | null {
  if (/[\0\r\n]/.test(value)) return null;
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function escapeSbplRegexLiteral(value: string): string | null {
  if (/[\0\r\n]/.test(value)) return null;
  const regexEscaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return regexEscaped.replace(/"/g, '\\"');
}

function resolveUvCacheDirs(env: NodeJS.ProcessEnv = process.env, plat: NodeJS.Platform = process.platform): string[] {
  const raw: string[] = [];
  if (env.UV_CACHE_DIR?.trim()) raw.push(env.UV_CACHE_DIR.trim());
  if (env.UV_PYTHON_INSTALL_DIR?.trim()) raw.push(env.UV_PYTHON_INSTALL_DIR.trim());
  if (env.XDG_CACHE_HOME?.trim()) raw.push(join(env.XDG_CACHE_HOME.trim(), "uv"));
  for (const home of collectHomeDirs(env)) {
    if (plat === "darwin") {
      raw.push(join(home, "Library", "Caches", "uv"));
    }
    raw.push(join(home, ".cache", "uv"), join(home, ".local", "share", "uv"));
  }
  return collectUniquePaths(raw);
}

export interface SeatbeltProfileOptions {
  cwd: string;
  writableRoots?: string[] | undefined;
  tmpDir?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  /** When false, adds `(deny network*)` to block outbound and loopback sockets inside the sandbox. */
  allowNetwork?: boolean | undefined;
}

/**
 * Build a strict macOS Seatbelt (`.sb`) profile allowing broad system read EXCEPT
 * explicit denials on sensitive host secret paths, and restricting writes strictly to
 * `cwd`, `writableRoots`, `/tmp` + `TMPDIR`, `uv` cache dirs, and standard null/tty devices.
 */
export function buildSeatbeltProfile(options: SeatbeltProfileOptions): string {
  const env = options.env ?? process.env;
  const allowWriteSubpaths = collectUniquePaths([
    options.cwd,
    ...(options.writableRoots ?? []),
    "/tmp",
    "/private/tmp",
    ...(options.tmpDir ? [options.tmpDir] : env.TMPDIR?.trim() ? [env.TMPDIR.trim()] : []),
    ...resolveUvCacheDirs(env, "darwin"),
  ]);

  const sensitive = getSensitiveHostLocations(env, "darwin");
  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))',
  ];

  for (const dir of allowWriteSubpaths) {
    const escaped = escapeSbplString(dir);
    if (escaped) lines.push(`(allow file-write* (subpath "${escaped}"))`);
  }

  // Last-match-wins: place sensitive denials after all allow rules so they are always enforced.
  for (const dir of sensitive.dirs) {
    const escaped = escapeSbplString(dir);
    if (!escaped) continue;
    lines.push(`(deny file-read* (subpath "${escaped}"))`);
    lines.push(`(deny file-write* (subpath "${escaped}"))`);
  }

  for (const tokenFile of sensitive.tokenFiles) {
    const escaped = escapeSbplString(tokenFile);
    if (!escaped) continue;
    lines.push(`(deny file-read* (literal "${escaped}"))`);
    lines.push(`(deny file-write* (literal "${escaped}"))`);
  }

  for (const vaultParent of sensitive.vaultParents) {
    const escapedRe = escapeSbplRegexLiteral(vaultParent);
    if (!escapedRe) continue;
    lines.push(`(deny file-read* (regex #"^${escapedRe}/vault.*"))`);
    lines.push(`(deny file-write* (regex #"^${escapedRe}/vault.*"))`);
  }

  if (options.allowNetwork === false) {
    lines.push("(deny network*)");
  }

  return `${lines.join("\n")}\n`;
}

export interface BwrapArgsOptions {
  command: string;
  args: string[];
  cwd: string;
  writableRoots?: string[] | undefined;
  extraReadPaths?: string[] | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  /** When false, passes `--unshare-net` to isolate network access inside bubblewrap. */
  allowNetwork?: boolean | undefined;
}

/**
 * Build Linux `bwrap` (bubblewrap) arguments for read-only root filesystem isolation,
 * writable workspace + `/tmp` + `uv` cache binds, and `--tmpfs` / `/dev/null` overlays
 * hiding sensitive home secret directories and Ramulus Host credentials.
 */
export function buildBwrapArgs(options: BwrapArgsOptions): string[] {
  const env = options.env ?? process.env;
  const cwdReal = canonicalizePathSync(options.cwd);
  const args: string[] = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];

  const bindWritable = new Set<string>([cwdReal]);
  for (const root of options.writableRoots ?? []) {
    const real = canonicalizePathSync(root);
    if (existsSync(real)) bindWritable.add(real);
  }
  for (const uvDir of resolveUvCacheDirs(env, "linux")) {
    if (existsSync(uvDir)) bindWritable.add(uvDir);
  }
  for (const dir of bindWritable) {
    args.push("--bind", dir, dir);
  }

  // Bind extra read-only paths after `--tmpfs /tmp` (e.g. ephemeral Python script files).
  const readPaths = new Set<string>();
  for (const extra of options.extraReadPaths ?? []) {
    const real = canonicalizePathSync(extra);
    if (existsSync(real)) readPaths.add(real);
  }
  for (const dir of readPaths) {
    args.push("--ro-bind", dir, dir);
  }

  // Overlay existing sensitive directories with empty tmpfs and sensitive files with /dev/null.
  const sensitive = getSensitiveHostLocations(env, "linux");
  const overlaidDirs = new Set<string>();
  for (const dir of sensitive.dirs) {
    if (overlaidDirs.has(dir) || !existsSync(dir)) continue;
    if (pathMatchesSubpath(cwdReal, dir, "linux")) continue;
    try {
      if (statSync(dir).isDirectory()) {
        overlaidDirs.add(dir);
        args.push("--tmpfs", dir);
      }
    } catch {
      // Skip inaccessible paths.
    }
  }

  const hiddenFiles = new Set<string>();
  for (const tokenFile of sensitive.tokenFiles) {
    if (hiddenFiles.has(tokenFile) || !existsSync(tokenFile)) continue;
    try {
      if (statSync(tokenFile).isFile()) {
        hiddenFiles.add(tokenFile);
        args.push("--ro-bind", "/dev/null", tokenFile);
      }
    } catch {
      // Skip inaccessible paths.
    }
  }
  for (const vaultParent of sensitive.vaultParents) {
    if (!existsSync(vaultParent)) continue;
    try {
      for (const entry of readdirSync(vaultParent, { withFileTypes: true })) {
        if (!entry.name.toLowerCase().startsWith("vault")) continue;
        const full = canonicalizePathSync(join(vaultParent, entry.name));
        if (entry.isDirectory()) {
          if (!overlaidDirs.has(full)) {
            overlaidDirs.add(full);
            args.push("--tmpfs", full);
          }
        } else if (entry.isFile()) {
          if (!hiddenFiles.has(full)) {
            hiddenFiles.add(full);
            args.push("--ro-bind", "/dev/null", full);
          }
        }
      }
    } catch {
      // Skip inaccessible directories.
    }
  }

  if (options.allowNetwork === false) {
    args.push("--unshare-net");
  }
  args.push("--chdir", cwdReal, "--die-with-parent", "--", options.command, ...options.args);
  return args;
}

export interface SandboxCommandOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  permissionMode: "read-only" | "ask" | "auto" | "full";
  writableRoots?: string[] | undefined;
  extraReadPaths?: string[] | undefined;
  platform?: NodeJS.Platform | undefined;
  /** When false, disables network inside OS sandboxes (Seatbelt `(deny network*)`, Linux `--unshare-net`). */
  allowNetwork?: boolean | undefined;
  /** When true (or `RAMULUS_ENGINE_REQUIRE_SANDBOX=1`), fail closed instead of falling back unsandboxed. */
  requireSandbox?: boolean | undefined;
}

export interface WrappedSandboxCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  sandboxed: boolean;
  backend: "seatbelt" | "bwrap" | "windows-restricted" | "none";
  profilePath?: string | undefined;
  sandboxWarning?: string | undefined;
  cleanup: () => Promise<void>;
}

/**
 * Wrap a command invocation in the platform-native OS execution sandbox whenever
 * `permissionMode !== "full"` and `RAMULUS_ENGINE_DISABLE_SANDBOX !== "1"`.
 */
export async function wrapSandboxedCommand(options: SandboxCommandOptions): Promise<WrappedSandboxCommand> {
  const noop = async () => {};
  if (options.permissionMode === "full" || options.env.RAMULUS_ENGINE_DISABLE_SANDBOX === "1") {
    return {
      command: options.command,
      args: options.args,
      env: options.env,
      sandboxed: false,
      backend: "none",
      cleanup: noop,
    };
  }

  const plat = options.platform ?? process.platform;
  const requireSandbox = options.requireSandbox === true || options.env.RAMULUS_ENGINE_REQUIRE_SANDBOX === "1";
  const childEnv = stripSensitiveEnv(options.env);

  if (plat === "darwin") {
    if (!existsSync(MACOS_SANDBOX_EXEC)) {
      const msg =
        "macOS sandbox-exec (/usr/bin/sandbox-exec) is unavailable; OS filesystem sandbox could not be enforced.";
      if (requireSandbox) throw new Error(msg);
      return {
        command: options.command,
        args: options.args,
        env: childEnv,
        sandboxed: false,
        backend: "none",
        sandboxWarning: msg,
        cleanup: noop,
      };
    }

    const baseTmp = options.env.TMPDIR?.trim() || tmpdir();
    const sandboxDir = await mkdtemp(join(baseTmp, `ramulus-sb-${randomUUID().slice(0, 8)}-`));
    const sandboxTmpDir = join(sandboxDir, "tmp");
    const profilePath = join(sandboxDir, "profile.sb");
    await mkdir(sandboxTmpDir, { recursive: true, mode: 0o700 });

    childEnv.TMPDIR = sandboxTmpDir;
    childEnv.TEMP = sandboxTmpDir;
    childEnv.TMP = sandboxTmpDir;

    const profile = buildSeatbeltProfile({
      cwd: options.cwd,
      writableRoots: options.writableRoots,
      tmpDir: sandboxTmpDir,
      env: options.env,
      allowNetwork: options.allowNetwork,
    });
    await writeFile(profilePath, profile, { encoding: "utf8", mode: 0o600 });

    return {
      command: MACOS_SANDBOX_EXEC,
      args: ["-f", profilePath, options.command, ...options.args],
      env: childEnv,
      sandboxed: true,
      backend: "seatbelt",
      profilePath,
      cleanup: async () => {
        await rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }

  if (plat === "linux") {
    const bwrapPath = resolveBinaryOnPath("bwrap", options.env, "linux");
    if (!bwrapPath) {
      const msg =
        'Linux bubblewrap ("bwrap") was not found on PATH; OS filesystem/network sandbox could not be enforced (install bubblewrap or set RAMULUS_ENGINE_REQUIRE_SANDBOX=1 to fail closed).';
      if (requireSandbox) throw new Error(msg);
      return {
        command: options.command,
        args: options.args,
        env: childEnv,
        sandboxed: false,
        backend: "none",
        sandboxWarning: msg,
        cleanup: noop,
      };
    }

    childEnv.TMPDIR = "/tmp";
    childEnv.TEMP = "/tmp";
    childEnv.TMP = "/tmp";

    const bwrapArgs = buildBwrapArgs({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      writableRoots: options.writableRoots,
      extraReadPaths: options.extraReadPaths,
      env: options.env,
      allowNetwork: options.allowNetwork,
    });

    return {
      command: bwrapPath,
      args: bwrapArgs,
      env: childEnv,
      sandboxed: true,
      backend: "bwrap",
      cleanup: noop,
    };
  }

  if (plat === "win32") {
    if (isSensitiveHostPath(options.cwd, options.env, "win32")) {
      throw new Error(`Refusing to execute command inside sensitive host path: ${options.cwd}`);
    }
    const msg =
      "Windows restricted mode strips sensitive environment variables and blocks sensitive cwd paths, but does not enforce OS kernel filesystem or network isolation.";
    if (requireSandbox) throw new Error(msg);
    return {
      command: options.command,
      args: options.args,
      env: childEnv,
      sandboxed: false,
      backend: "windows-restricted",
      sandboxWarning: msg,
      cleanup: noop,
    };
  }

  const msg = `No OS execution sandbox backend is available for platform "${plat}".`;
  if (requireSandbox) throw new Error(msg);
  return {
    command: options.command,
    args: options.args,
    env: childEnv,
    sandboxed: false,
    backend: "none",
    sandboxWarning: msg,
    cleanup: noop,
  };
}
