// Login-shell and toolchain environment enrichment for GUI/daemon Host startups on macOS, Linux, and Windows.
// Preserves user PATH, proxy settings, CA bundles, and native Agent/cloud env vars without clobbering RAMULUS_* overrides.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, win32 as win32Path } from "node:path";
import { DEFAULT_RAMULUS_HOME_DIR_NAME } from "./paths.ts";

const START_MARKER = "__RAMULUS_ENV_START__";
const END_MARKER = "__RAMULUS_ENV_END__";
const SHELL_ENV_CACHE_VERSION = 2;
const SHELL_ENV_CACHE_TTL_MS = 24 * 60 * 60_000;
const SHELL_RC_FILES = [".zshenv", ".zprofile", ".zshrc", ".bash_profile", ".bashrc", ".profile"] as const;

/** Safe non-secret/runtime env variables inherited from the user's login shell if absent from baseEnv. */
const INHERITED_KEYS = new Set([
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
  "REQUESTS_CA_BUNDLE",
  "NPM_CONFIG_REGISTRY",
  "npm_config_registry",
  "NPM_CONFIG_PREFIX",
  "npm_config_prefix",
  "HOMEBREW_BOTTLE_DOMAIN",
  "HOMEBREW_PREFIX",
  "PNPM_HOME",
  "BUN_INSTALL",
  "CARGO_HOME",
  "VOLTA_HOME",
  "NVM_DIR",
  "FNM_DIR",
  "UV_TOOL_BIN_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "AWS_PROFILE",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "GOOGLE_CLOUD_PROJECT",
  "GCLOUD_PROJECT",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
  "GOOGLE_GEMINI_BASE_URL",
  "DEEPSEEK_BASE_URL",
  "GROK_MODELS_BASE_URL",
  "KIMI_BASE_URL",
  "OPENCODE_SERVER_URL",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "KILO_CONFIG_DIR",
  "KILO_CONFIG",
  "MINIMAX_DATA_DIR",
  "MAVIS_DATA_DIR",
  "MINIMAX_PROFILE",
  "CODEBUDDY_INTERNET_ENVIRONMENT",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "GEMINI_CLI_HOME",
  "PI_CODING_AGENT_DIR",
  "DSH_HOME",
  "GROK_HOME",
  "KIRO_HOME",
  "KIMI_CODE_HOME",
  "CODEBUDDY_CONFIG_DIR",
  "HERMES_HOME",
  "CLINE_DIR",
  "OMP_AGENT_DIR",
  "COPILOT_HOME",
  "QODER_CONFIG_DIR",
  "ANTIGRAVITY_APP_DATA_DIR",
  "GOOSE_PROVIDER",
  "GOOSE_MODEL",
  "OLLAMA_HOST",
  "CURSOR_API_ENDPOINT",
  "COPILOT_GH_HOST",
  "GH_HOST",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
]);

function joinForPlatform(platform: NodeJS.Platform, base: string, ...parts: string[]): string {
  if (platform === "win32" && (base.includes("\\") || /^[A-Za-z]:/.test(base))) {
    return win32Path.join(base, ...parts);
  }
  return join(base, ...parts);
}

function isAbsoluteForPlatform(value: string, platform: NodeJS.Platform): boolean {
  return isAbsolute(value) || (platform === "win32" && /^[A-Za-z]:[/\\]/.test(value));
}

function resolveHomeDir(baseEnv: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    if (baseEnv.USERPROFILE && isAbsoluteForPlatform(baseEnv.USERPROFILE, platform)) return baseEnv.USERPROFILE;
    if (baseEnv.HOME && isAbsoluteForPlatform(baseEnv.HOME, platform)) return baseEnv.HOME;
    return homedir();
  }
  return baseEnv.HOME && isAbsolute(baseEnv.HOME) ? baseEnv.HOME : homedir();
}

function collectCaseInsensitiveEnvValues(env: NodeJS.ProcessEnv, targetLower: string): string[] {
  const canonical: string[] = [];
  const variants: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() !== targetLower || typeof value !== "string" || !value.trim()) continue;
    if (key === targetLower.toUpperCase()) canonical.push(value);
    else variants.push(value);
  }
  return [...canonical, ...variants];
}

export function fallbackToolchainPaths(
  home: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const bundled = env.RAMULUS_BUNDLED_RUNTIMES_DIR?.trim();
  const dedupe = (paths: readonly string[]) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of paths) {
      const p = raw.trim();
      if (!p) continue;
      let winKey = p;
      if (platform === "win32") {
        while (winKey.endsWith("/") || winKey.endsWith("\\")) winKey = winKey.slice(0, -1);
      }
      const key = platform === "win32" ? winKey.toLowerCase() : p;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(p);
    }
    return out;
  };
  if (platform === "win32") {
    const userProfile = env.USERPROFILE?.trim() || home;
    const localAppData = env.LOCALAPPDATA?.trim() || joinForPlatform("win32", userProfile, "AppData", "Local");
    const appData = env.APPDATA?.trim() || joinForPlatform("win32", userProfile, "AppData", "Roaming");
    const programFiles = env.ProgramFiles?.trim() || env.PROGRAMFILES?.trim() || "C:\\Program Files";
    const candidates = [
      joinForPlatform("win32", localAppData, "Programs", "Git", "cmd"),
      joinForPlatform("win32", programFiles, "Git", "cmd"),
      "C:\\Program Files\\Git\\cmd",
      joinForPlatform("win32", userProfile, ".bun", "bin"),
      joinForPlatform("win32", userProfile, ".local", "bin"),
      joinForPlatform("win32", userProfile, ".cargo", "bin"),
      joinForPlatform("win32", userProfile, ".opencode", "bin"),
      joinForPlatform("win32", userProfile, ".kilo", "bin"),
      joinForPlatform("win32", userProfile, ".factory", "bin"),
      joinForPlatform("win32", userProfile, ".minimax-code", "bin"),
      joinForPlatform("win32", userProfile, ".grok", "bin"),
      joinForPlatform("win32", userProfile, ".kimi-code", "bin"),
      joinForPlatform("win32", userProfile, ".kimi", "bin"),
      joinForPlatform("win32", userProfile, ".hermes", "bin"),
      joinForPlatform("win32", userProfile, ".kiro", "bin"),
      joinForPlatform("win32", userProfile, ".goose", "bin"),
      joinForPlatform("win32", userProfile, ".omp", "bin"),
      joinForPlatform("win32", userProfile, ".devin", "bin"),
      joinForPlatform("win32", appData, "npm"),
      joinForPlatform("win32", localAppData, "pnpm"),
      joinForPlatform("win32", localAppData, "Microsoft", "WinGet", "Links"),
      ...(bundled ? [bundled] : []),
    ];
    return dedupe(candidates);
  }
  const common = [
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".cargo", "bin"),
    join(home, ".volta", "bin"),
    join(home, ".local", "share", "mise", "shims"),
    join(home, ".asdf", "shims"),
    join(home, ".fnm", "current", "bin"),
    join(home, ".fnm", "aliases", "default", "bin"),
    join(home, ".nvm", "current", "bin"),
    join(home, ".npm-global", "bin"),
    join(home, ".npm-packages", "bin"),
    join(home, ".yarn", "bin"),
    join(home, ".opencode", "bin"),
    join(home, ".kilo", "bin"),
    join(home, ".factory", "bin"),
    join(home, ".minimax-code", "bin"),
    join(home, ".grok", "bin"),
    join(home, ".pi", "agent", "bin"),
    join(home, ".kimi-code", "bin"),
    join(home, ".kimi", "bin"),
    join(home, ".hermes", "bin"),
    join(home, ".kiro", "bin"),
    join(home, ".local", "share", "kiro", "bin"),
    join(home, ".goose", "bin"),
    join(home, ".local", "share", "goose", "bin"),
    join(home, ".codebuddy", "bin"),
    join(home, ".gemini", "antigravity-cli", "bin"),
    join(home, ".antigravity", "bin"),
    join(home, ".omp", "bin"),
    join(home, ".omp", "agent", "bin"),
    join(home, ".local", "share", "devin", "cli"),
    join(home, ".local", "share", "devin", "cli", "bin"),
    join(home, ".devin", "bin"),
    join(home, ".claude", "local"),
    join(home, ".codex", "bin"),
    join(home, "bin"),
    ...(bundled ? [bundled] : []),
  ];
  if (platform === "darwin") {
    return dedupe([
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      join(home, "Library", "pnpm"),
      join(home, ".local", "share", "pnpm"),
      ...common,
    ]);
  }
  return dedupe([join(home, ".local", "share", "pnpm"), "/home/linuxbrew/.linuxbrew/bin", "/usr/local/bin", ...common]);
}

export function mergePathLists(
  lists: readonly (string | undefined)[],
  sep: string = delimiter,
  caseInsensitive = false,
): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const part of list.split(sep)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      let normTrimmed = trimmed;
      if (caseInsensitive) {
        while (normTrimmed.endsWith("/") || normTrimmed.endsWith("\\")) normTrimmed = normTrimmed.slice(0, -1);
      }
      const key = caseInsensitive ? normTrimmed.toLowerCase() : trimmed;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out.join(sep);
}

function allowedShell(candidate: string | undefined): string {
  const fallback = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh";
  if (!candidate || !isAbsolute(candidate) || !existsSync(candidate)) return fallback;
  const known = new Set([
    "/bin/zsh",
    "/bin/bash",
    "/bin/sh",
    "/usr/bin/zsh",
    "/usr/bin/bash",
    "/opt/homebrew/bin/zsh",
    "/opt/homebrew/bin/bash",
    "/usr/local/bin/zsh",
    "/usr/local/bin/bash",
  ]);
  try {
    const etcShells = readFileSync("/etc/shells", "utf8");
    for (const line of etcShells.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) known.add(trimmed);
    }
  } catch {
    /* ignore unreadable /etc/shells */
  }
  if (!known.has(candidate)) return fallback;
  // Fish uses different command syntax; fall back to POSIX login shell for safe env extraction.
  if (/(?:^|\/)fish$/.test(candidate)) return fallback;
  return candidate;
}

export function parseMarkedNullEnv(raw: string): Record<string, string> {
  const start = raw.indexOf(`${START_MARKER}\0`);
  if (start < 0) return {};
  const bodyStart = start + START_MARKER.length + 1;
  const end = raw.indexOf(`${END_MARKER}`, bodyStart);
  const slice = end >= 0 ? raw.slice(bodyStart, end) : raw.slice(bodyStart);
  const parsed: Record<string, string> = {};
  for (const entry of slice.split("\0")) {
    if (!entry) continue;
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    parsed[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return parsed;
}

function probeShell(
  shell: string,
  args: string[],
  baseEnv: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: Record<string, string> | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(value);
    };
    const child = spawn(shell, args, {
      stdio: ["ignore", "pipe", "ignore"],
      detached: true,
      env: { ...baseEnv, TERM: "dumb", DISABLE_AUTO_UPDATE: "true", ZSH_DISABLE_COMPFIX: "true" },
    });
    let output = "";
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already exited */
        }
      }
    };
    const timer = setTimeout(() => {
      killGroup();
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (output.length < 512 * 1024) output += chunk;
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => {
      killGroup();
      if (code !== 0) return finish(null);
      const parsed = parseMarkedNullEnv(output);
      finish(Object.keys(parsed).length > 0 ? parsed : null);
    });
  });
}

interface ShellEnvCacheKey {
  shell: string;
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  rcMtimes: Record<string, number | null>;
}

interface ShellEnvCacheFile {
  version: number;
  cachedAt: number;
  key: ShellEnvCacheKey;
  env: Record<string, string>;
}

function currentUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : -1;
}

function readRcMtimes(home: string): Record<string, number | null> {
  const mtimes: Record<string, number | null> = {};
  for (const file of SHELL_RC_FILES) {
    try {
      mtimes[file] = statSync(join(home, file)).mtimeMs;
    } catch {
      mtimes[file] = null;
    }
  }
  return mtimes;
}

function cacheKeysMatch(a: ShellEnvCacheKey, b: ShellEnvCacheKey): boolean {
  if (a.shell !== b.shell || a.platform !== b.platform || a.home !== b.home || a.uid !== b.uid) return false;
  for (const file of SHELL_RC_FILES) {
    if ((a.rcMtimes[file] ?? null) !== (b.rcMtimes[file] ?? null)) return false;
  }
  return true;
}

function resolveCachePath(baseEnv: NodeJS.ProcessEnv, home: string, explicitPath?: string): string {
  if (explicitPath) return explicitPath;
  const configuredHome = baseEnv.RAMULUS_HOME?.trim();
  if (configuredHome && isAbsolute(configuredHome)) {
    return join(configuredHome, "cache", "shell-env.json");
  }
  return join(home, DEFAULT_RAMULUS_HOME_DIR_NAME, "cache", "shell-env.json");
}

function extractCacheableEnv(shellEnv: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof shellEnv.PATH === "string" && shellEnv.PATH !== "") {
    out.PATH = shellEnv.PATH;
  }
  for (const [key, value] of Object.entries(shellEnv)) {
    if (key.startsWith("RAMULUS_")) continue;
    if (!INHERITED_KEYS.has(key)) continue;
    if (typeof value === "string" && value !== "") {
      out[key] = value;
    }
  }
  return out;
}

function readShellEnvCache(
  cachePath: string,
  expectedKey: ShellEnvCacheKey,
  now: number,
): Record<string, string> | null {
  try {
    const raw = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<ShellEnvCacheFile>;
    if (raw.version !== SHELL_ENV_CACHE_VERSION) return null;
    if (
      typeof raw.cachedAt !== "number" ||
      now - raw.cachedAt > SHELL_ENV_CACHE_TTL_MS ||
      raw.cachedAt > now + 60_000
    ) {
      return null;
    }
    if (!raw.key || typeof raw.key !== "object" || !raw.key.rcMtimes || typeof raw.key.rcMtimes !== "object") {
      return null;
    }
    if (!cacheKeysMatch(raw.key, expectedKey)) return null;
    if (!raw.env || typeof raw.env !== "object" || Array.isArray(raw.env)) return null;
    const filtered = extractCacheableEnv(raw.env as Record<string, string>);
    return Object.keys(filtered).length > 0 ? filtered : null;
  } catch {
    return null;
  }
}

function writeShellEnvCache(
  cachePath: string,
  key: ShellEnvCacheKey,
  shellEnv: Record<string, string>,
  now: number,
): void {
  const env = extractCacheableEnv(shellEnv);
  if (Object.keys(env).length === 0) return;
  const payload: ShellEnvCacheFile = {
    version: SHELL_ENV_CACHE_VERSION,
    cachedAt: now,
    key,
    env,
  };
  const tmp = `${cachePath}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(payload), "utf8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, cachePath);
  } catch {
    /* safe fallback when cache location is unwritable */
  } finally {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup error */
    }
  }
}

function shouldUseDiskCache(baseEnv: NodeJS.ProcessEnv, options: ResolveShellEnvOptions): boolean {
  if (baseEnv.RAMULUS_SHELL_ENV_CACHE === "0") return false;
  if (options.useCache === false) return false;
  if (options.useCache === true) return true;
  if (options.probe !== undefined) return false;
  if (
    (baseEnv.VITEST === "true" || process.env.VITEST === "true" || baseEnv.NODE_ENV === "test") &&
    baseEnv.RAMULUS_SHELL_ENV_CACHE !== "1"
  ) {
    return false;
  }
  return true;
}

export interface ResolveShellEnvOptions {
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  /** Override disk cache file path (defaults to `<RAMULUS_HOME>/cache/shell-env.json`, i.e. `~/.ramulus/cache/shell-env.json`). */
  cachePath?: string;
  /** Explicitly enable or disable the shell-env disk cache. */
  useCache?: boolean;
  /** Override probe implementation in unit tests. */
  probe?: (
    shell: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ) => Promise<Record<string, string> | null>;
}

/**
 * Resolves the user's login-shell PATH and network/toolchain environment on macOS and Linux,
 * and enriches PATH with existing Windows toolchain directories and bundled runtimes on Windows.
 * Explicit `baseEnv` values (especially `RAMULUS_*`) always take precedence over shell defaults,
 * while PATH combines baseEnv PATH, login-shell PATH, and well-known user toolchain directories.
 */
function isUsableTempDir(dir: string | undefined, platform: NodeJS.Platform): boolean {
  const trimmed = dir?.trim();
  if (!trimmed) return false;
  try {
    if (!statSync(trimmed).isDirectory()) return false;
    accessSync(
      trimmed,
      platform === "win32" ? constants.R_OK | constants.W_OK : constants.R_OK | constants.W_OK | constants.X_OK,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves an existing writable temporary directory, guarding against transient or deleted
 * `TMPDIR`/`TMP`/`TEMP` paths inherited from short-lived shells or verification runs.
 */
export function resolveSafeTempDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const candidates =
    platform === "win32"
      ? [...collectCaseInsensitiveEnvValues(env, "temp"), ...collectCaseInsensitiveEnvValues(env, "tmp"), tmpdir()]
      : [env.TMPDIR, env.TMP, env.TEMP, tmpdir(), "/tmp"];
  for (const candidate of candidates) {
    if (candidate && isUsableTempDir(candidate, platform)) return candidate.trim();
  }
  const home = resolveHomeDir(env, platform);
  if (isUsableTempDir(home, platform)) return home;
  return tmpdir();
}

/**
 * Strips or repairs broken `TMPDIR`/`TMP`/`TEMP` entries pointing at missing or unusable
 * directories before spawning long-lived supervisor, Host, or Agent child processes.
 */
export function sanitizeTempDirEnv(
  env: NodeJS.ProcessEnv,
  fallbackEnv?: Record<string, string> | null,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  const findFallback = (key: string): string | undefined => {
    if (!fallbackEnv) return undefined;
    if (platform === "win32") {
      const lower = key.toLowerCase();
      for (const [fk, fv] of Object.entries(fallbackEnv)) {
        if (fk.toLowerCase() === lower && isUsableTempDir(fv, platform)) return fv.trim();
      }
      return undefined;
    }
    const direct = fallbackEnv[key];
    if (direct && isUsableTempDir(direct, platform)) return direct.trim();
    const fallbackTmpdir = fallbackEnv.TMPDIR;
    if (key === "TMPDIR" && fallbackTmpdir && isUsableTempDir(fallbackTmpdir, platform)) return fallbackTmpdir.trim();
    return undefined;
  };

  for (const key of Object.keys(next)) {
    const isTempKey =
      platform === "win32"
        ? key.toLowerCase() === "temp" || key.toLowerCase() === "tmp"
        : key === "TMPDIR" || key === "TMP" || key === "TEMP";
    if (!isTempKey) continue;
    if (isUsableTempDir(next[key], platform)) continue;
    const replacement = findFallback(key);
    if (replacement) next[key] = replacement;
    else delete next[key];
  }
  return next;
}

export async function resolveUserShellEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: ResolveShellEnvOptions = {},
): Promise<NodeJS.ProcessEnv> {
  const platform = options.platform ?? process.platform;
  if (baseEnv.RAMULUS_SKIP_SHELL_ENV === "1") {
    return sanitizeTempDirEnv(baseEnv, null, platform);
  }
  const home = resolveHomeDir(baseEnv, platform);
  const fallbacks = fallbackToolchainPaths(home, platform, baseEnv).filter((dir) => existsSync(dir));
  if (platform === "win32") {
    const merged: NodeJS.ProcessEnv = { ...baseEnv };
    const existingPaths = collectCaseInsensitiveEnvValues(baseEnv, "path");
    for (const key of Object.keys(merged)) {
      if (key.toLowerCase() === "path" && key !== "PATH") {
        delete merged[key];
      }
    }
    const mergedPath = mergePathLists([...existingPaths, fallbacks.join(";")], ";", true);
    if (mergedPath) {
      merged.PATH = mergedPath;
    }
    return sanitizeTempDirEnv(merged, null, platform);
  }
  const timeoutMs = Math.max(250, Math.min(options.timeoutMs ?? 2_500, 10_000));
  const shell = allowedShell(baseEnv.SHELL);
  const useCache = shouldUseDiskCache(baseEnv, options);
  const now = Date.now();
  const cachePath = useCache ? resolveCachePath(baseEnv, home, options.cachePath) : null;
  const cacheKey: ShellEnvCacheKey | null = useCache
    ? {
        shell,
        platform,
        home,
        uid: currentUid(),
        rcMtimes: readRcMtimes(home),
      }
    : null;

  let shellEnv: Record<string, string> | null =
    cachePath && cacheKey ? readShellEnvCache(cachePath, cacheKey, now) : null;

  if (!shellEnv) {
    const cmd = `printf '${START_MARKER}\\0'; env -0; printf '${END_MARKER}\\0'`;
    const runProbe = options.probe ?? probeShell;
    // Prefer login interactive shell so ~/.zshrc / ~/.bashrc toolchain shims load; fall back to non-interactive login shell.
    shellEnv = await runProbe(shell, ["-l", "-i", "-c", cmd], baseEnv, Math.min(timeoutMs, 1_800));
    if (!shellEnv) {
      shellEnv = await runProbe(shell, ["-l", "-c", cmd], baseEnv, Math.min(timeoutMs, 1_200));
    }
    if (shellEnv && cachePath && cacheKey) {
      writeShellEnvCache(cachePath, cacheKey, shellEnv, Date.now());
    }
  }

  const merged: NodeJS.ProcessEnv = { ...baseEnv };
  merged.PATH = mergePathLists([shellEnv?.PATH, baseEnv.PATH, fallbacks.join(":")], ":", false);

  if (shellEnv) {
    for (const [key, value] of Object.entries(shellEnv)) {
      if (key.startsWith("RAMULUS_")) continue;
      if (!INHERITED_KEYS.has(key)) continue;
      if (merged[key] === undefined && value !== "") {
        merged[key] = value;
      }
    }
  }
  return sanitizeTempDirEnv(merged, shellEnv, platform);
}
