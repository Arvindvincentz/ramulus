// Host-managed `ramulus` CLI shim written solely inside `<dataDir>/bin/` and injected into
// spawned Agent child processes via env.PATH (zero mutation of user shells, PATH, or global homes).
// Uses dynamic Node.js resolution instead of hardcoding version-pinned install paths (Homebrew Cellar,
// pnpm nodejs/<ver>, nvm, fnm, mise, asdf, Volta, Scoop) so Node/dylib upgrades never break the CLI.
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeNodeExecutable, isVersionedNodePath } from "@ramulus/host-service/node-path";
import {
  type RamulusDistribution,
  ramulusCliName,
  ramulusProductName,
  resolveRamulusDistribution,
} from "@ramulus/host-service/paths";
import { batchPath } from "./paths.ts";

export function resolveCliEntry(env: NodeJS.ProcessEnv = process.env): string {
  const envOverride = env.RAMULUS_CLI_ENTRY?.trim();
  if (envOverride && existsSync(envOverride)) return resolve(envOverride);
  // Monorepo layout: apps/host/src/util/cli-shim.ts -> apps/cli/src/main.ts
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "..", "cli", "main.mjs"),
    resolve(here, "..", "..", "..", "cli", "src", "main.ts"),
    resolve(here, "..", "..", "..", "cli", "dist", "main.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0] ?? resolve(here, "..", "..", "..", "cli", "src", "main.ts");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export interface HostCliShimOptions {
  nodeBin?: string;
  cliEntry?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  electronAsNode?: boolean;
  builtinsDir?: string | null;
  distribution?: RamulusDistribution;
}

/** Detects whether the current Host process is executing under an Electron binary in Node mode. */
export function isElectronAsNode(
  env: NodeJS.ProcessEnv = process.env,
  versions: NodeJS.ProcessVersions = process.versions,
): boolean {
  return Boolean((versions as Record<string, string | undefined>).electron) || env.ELECTRON_RUN_AS_NODE === "1";
}

const BUILTIN_POSIX_NODE_CANDIDATES = [
  "'/opt/homebrew/bin/node'",
  "'/usr/local/bin/node'",
  '"$HOME/Library/pnpm/node"',
  '"$HOME/.local/share/pnpm/node"',
  '"$HOME/.volta/bin/node"',
  '"$HOME/.local/share/mise/shims/node"',
  '"$HOME/.asdf/shims/node"',
  '"$HOME/.fnm/current/bin/node"',
  '"$HOME/.nvm/current/bin/node"',
  '"$HOME/.local/bin/node"',
  "'/home/linuxbrew/.linuxbrew/bin/node'",
  "'/usr/bin/node'",
] as const;

const BUILTIN_POSIX_LITERAL_PATHS = new Set([
  "/opt/homebrew/bin/node",
  "/usr/local/bin/node",
  "/home/linuxbrew/.linuxbrew/bin/node",
  "/usr/bin/node",
]);

const BUILTIN_WIN32_NODE_CANDIDATES = [
  '"%ProgramFiles%\\nodejs\\node.exe"',
  '"%LOCALAPPDATA%\\pnpm\\node.exe"',
  '"%USERPROFILE%\\.volta\\bin\\node.exe"',
  '"%USERPROFILE%\\scoop\\apps\\nodejs\\current\\node.exe"',
  '"%USERPROFILE%\\scoop\\apps\\nodejs-lts\\current\\node.exe"',
  '"%LOCALAPPDATA%\\mise\\shims\\node.exe"',
] as const;

function resolveStableFallbackNode(nodeBin: string | undefined, platform: NodeJS.Platform): string | null {
  const raw = nodeBin?.trim();
  if (!raw) return null;
  const canonical = canonicalizeNodeExecutable(raw, { platform });
  if (isVersionedNodePath(canonical)) return null;
  if (platform !== "win32" && BUILTIN_POSIX_LITERAL_PATHS.has(canonical)) return null;
  if (platform === "win32" && canonical.toLowerCase() === "c:\\program files\\nodejs\\node.exe") {
    return null;
  }
  return canonical;
}

function packagedMacElectronBinaryForCli(cliEntry: string, distribution: RamulusDistribution): string | null {
  const m = /^(.+\.app)\/Contents\/Resources\/cli\/main\.mjs$/.exec(cliEntry);
  if (!m?.[1]) return null;
  return `${m[1]}/Contents/MacOS/${ramulusProductName(distribution)}`;
}

/**
 * Inspects an existing Ramulus CLI shim's content to determine whether it still hardcodes a
 * direct Node.js binary path (which can break after Homebrew/nvm/fnm/pnpm/mise Node updates).
 */
export function detectHardcodedNodeShim(content: string): {
  hardcoded: boolean;
  nodePath: string | null;
  versioned: boolean;
} {
  // Dynamic shims resolve `_ramulus_node` or `RAMULUS_NODE` at runtime.
  if (content.includes("_ramulus_node") || content.includes("RAMULUS_NODE=")) {
    return { hardcoded: false, nodePath: null, versioned: false };
  }
  const posixMatch = /\bexec\s+'([^']+)'\s+'[^']+'\s+"\$@"/.exec(content);
  if (posixMatch?.[1]) {
    const nodePath = posixMatch[1];
    const looksLikeNode = /(?:^|\/)node$/i.test(nodePath);
    return {
      hardcoded: looksLikeNode,
      nodePath: looksLikeNode ? nodePath : null,
      versioned: isVersionedNodePath(nodePath),
    };
  }
  const winMatch = /^"([^"]+node\.exe)"\s+"[^"]+"\s+%\*$/im.exec(content);
  if (winMatch?.[1]) {
    const nodePath = winMatch[1];
    return { hardcoded: true, nodePath, versioned: isVersionedNodePath(nodePath) };
  }
  return { hardcoded: false, nodePath: null, versioned: false };
}

/** Renders the POSIX or Windows CLI shim script without mutating disk. */
export function renderHostCliShim(options: {
  nodeBin?: string;
  cliEntry: string;
  platform: NodeJS.Platform;
  electronAsNode: boolean;
  builtinsDir?: string | null;
  env?: NodeJS.ProcessEnv;
  distribution?: RamulusDistribution;
}): { filename: string; content: string } {
  const isWin = options.platform === "win32";
  const builtinsDir = options.builtinsDir?.trim() || null;
  const distribution = options.distribution ?? resolveRamulusDistribution(options.env ?? process.env);
  const cliCommand = ramulusCliName(distribution);
  const distributionPrefix = `RAMULUS_DISTRIBUTION=${shellQuote(distribution)} `;
  const builtinsPrefix = `${distributionPrefix}${builtinsDir ? `RAMULUS_BUILTINS_DIR=${shellQuote(builtinsDir)} ` : ""}`;

  if (isWin) {
    if (options.electronAsNode && options.nodeBin?.trim()) {
      const electronBin = batchPath(options.nodeBin.trim());
      const lines = ["@echo off", "setlocal DisableDelayedExpansion", `set "RAMULUS_DISTRIBUTION=${distribution}"`];
      if (builtinsDir) lines.push(`set "RAMULUS_BUILTINS_DIR=${batchPath(builtinsDir)}"`);
      lines.push(`set "RAMULUS_CLI=${batchPath(options.cliEntry)}"`);
      lines.push('if defined RAMULUS_NODE_BIN if exist "%RAMULUS_NODE_BIN%" goto :ramulus_run_env_node');
      lines.push(`if exist "${electronBin}" goto :ramulus_run_electron`);
      lines.push('set "RAMULUS_NODE="');
      lines.push(
        'for %%I in (node.exe) do if not defined RAMULUS_NODE if exist "%%~$PATH:I" set "RAMULUS_NODE=%%~$PATH:I"',
      );
      lines.push(
        `if not defined RAMULUS_NODE for %%P in (${BUILTIN_WIN32_NODE_CANDIDATES.join(" ")}) do if not defined RAMULUS_NODE if exist "%%~P" set "RAMULUS_NODE=%%~P"`,
      );
      lines.push("if defined RAMULUS_NODE goto :ramulus_run_node");
      lines.push(
        `echo ${cliCommand}: Runtime executable not found. Reinstall Ramulus, install Node.js 22+ on PATH, or set RAMULUS_NODE_BIN. 1>&2`,
      );
      lines.push("exit /b 127");
      lines.push(":ramulus_run_env_node");
      lines.push('"%RAMULUS_NODE_BIN%" "%RAMULUS_CLI%" %*');
      lines.push("exit /b %ERRORLEVEL%");
      lines.push(":ramulus_run_electron");
      lines.push('set "ELECTRON_RUN_AS_NODE=1"');
      lines.push(`"${electronBin}" "%RAMULUS_CLI%" %*`);
      lines.push("exit /b %ERRORLEVEL%");
      lines.push(":ramulus_run_node");
      lines.push('"%RAMULUS_NODE%" "%RAMULUS_CLI%" %*');
      lines.push("exit /b %ERRORLEVEL%");
      return { filename: `${cliCommand}.cmd`, content: `${lines.join("\r\n")}\r\n` };
    }

    const fallbackWin = resolveStableFallbackNode(options.nodeBin, "win32");
    const winCandidates = [...BUILTIN_WIN32_NODE_CANDIDATES, ...(fallbackWin ? [`"${batchPath(fallbackWin)}"`] : [])];
    const lines = ["@echo off", "setlocal DisableDelayedExpansion", `set "RAMULUS_DISTRIBUTION=${distribution}"`];
    if (builtinsDir) lines.push(`set "RAMULUS_BUILTINS_DIR=${batchPath(builtinsDir)}"`);
    lines.push(`set "RAMULUS_CLI=${batchPath(options.cliEntry)}"`);
    lines.push('set "RAMULUS_NODE="');
    lines.push('if defined RAMULUS_NODE_BIN if exist "%RAMULUS_NODE_BIN%" set "RAMULUS_NODE=%RAMULUS_NODE_BIN%"');
    lines.push(
      'if not defined RAMULUS_NODE for %%I in (node.exe) do if not defined RAMULUS_NODE if exist "%%~$PATH:I" set "RAMULUS_NODE=%%~$PATH:I"',
    );
    lines.push(
      `if not defined RAMULUS_NODE for %%P in (${winCandidates.join(" ")}) do if not defined RAMULUS_NODE if exist "%%~P" set "RAMULUS_NODE=%%~P"`,
    );
    lines.push("if not defined RAMULUS_NODE goto :ramulus_missing_node");
    lines.push('"%RAMULUS_NODE%" "%RAMULUS_CLI%" %*');
    lines.push("exit /b %ERRORLEVEL%");
    lines.push(":ramulus_missing_node");
    lines.push(
      `echo ${cliCommand}: Node.js executable not found. Install Node.js 22+ on PATH, set RAMULUS_NODE_BIN, or run "${cliCommand} host cli install" to repair. 1>&2`,
    );
    lines.push("exit /b 127");
    return { filename: `${cliCommand}.cmd`, content: `${lines.join("\r\n")}\r\n` };
  }

  if (options.electronAsNode && options.nodeBin?.trim()) {
    const electronBin = options.nodeBin.trim();
    const lines = [
      "#!/bin/sh",
      `_ramulus_cli=${shellQuote(options.cliEntry)}`,
      `if [ -n "\${RAMULUS_NODE_BIN:-}" ] && [ -x "$RAMULUS_NODE_BIN" ]; then`,
      `  ${builtinsPrefix}exec "$RAMULUS_NODE_BIN" "$_ramulus_cli" "$@"`,
      "fi",
      `if [ -x ${shellQuote(electronBin)} ]; then`,
      `  ELECTRON_RUN_AS_NODE=1 ${builtinsPrefix}exec ${shellQuote(electronBin)} "$_ramulus_cli" "$@"`,
      "fi",
      "_ramulus_node=''",
      '_ramulus_found="$(command -v node 2>/dev/null || true)"',
      'case "$_ramulus_found" in /*) if [ -x "$_ramulus_found" ]; then _ramulus_node="$_ramulus_found"; fi ;; esac',
      'if [ -z "$_ramulus_node" ]; then',
      "  for _ramulus_cand in \\",
      ...BUILTIN_POSIX_NODE_CANDIDATES.map((c, idx, arr) => `    ${c}${idx < arr.length - 1 ? " \\" : ""}`),
      "  do",
      '    if [ -n "$_ramulus_cand" ] && [ -x "$_ramulus_cand" ]; then',
      '      _ramulus_node="$_ramulus_cand"',
      "      break",
      "    fi",
      "  done",
      "fi",
      'if [ -n "$_ramulus_node" ]; then',
      `  ${builtinsPrefix}exec "$_ramulus_node" "$_ramulus_cli" "$@"`,
      "fi",
      `echo "${cliCommand}: Runtime executable not found. Reinstall Ramulus, install Node.js 22+ on PATH, or set RAMULUS_NODE_BIN." >&2`,
      "exit 127",
    ];
    return { filename: cliCommand, content: `${lines.join("\n")}\n` };
  }

  const fallbackPosix = resolveStableFallbackNode(options.nodeBin, options.platform);
  const posixCandidates = [...BUILTIN_POSIX_NODE_CANDIDATES, ...(fallbackPosix ? [shellQuote(fallbackPosix)] : [])];
  const macElectronFallback =
    options.platform === "darwin" ? packagedMacElectronBinaryForCli(options.cliEntry, distribution) : null;

  const lines = [
    "#!/bin/sh",
    `_ramulus_cli=${shellQuote(options.cliEntry)}`,
    "_ramulus_node=''",
    `if [ -n "\${RAMULUS_NODE_BIN:-}" ] && [ -x "$RAMULUS_NODE_BIN" ]; then`,
    '  _ramulus_node="$RAMULUS_NODE_BIN"',
    "else",
    '  _ramulus_found="$(command -v node 2>/dev/null || true)"',
    '  case "$_ramulus_found" in /*) if [ -x "$_ramulus_found" ]; then _ramulus_node="$_ramulus_found"; fi ;; esac',
    '  if [ -z "$_ramulus_node" ]; then',
    "    for _ramulus_cand in \\",
    ...posixCandidates.map((c, idx, arr) => `      ${c}${idx < arr.length - 1 ? " \\" : ""}`),
    "    do",
    '      if [ -n "$_ramulus_cand" ] && [ -x "$_ramulus_cand" ]; then',
    '        _ramulus_node="$_ramulus_cand"',
    "        break",
    "      fi",
    "    done",
    "  fi",
    `  if [ -z "$_ramulus_node" ] && [ -n "\${HOME:-}" ] && [ -d "$HOME/.nvm/versions/node" ]; then`,
    '    for _ramulus_cand in "$HOME/.nvm/versions/node"/v*/bin/node; do',
    '      if [ -x "$_ramulus_cand" ]; then',
    '        _ramulus_node="$_ramulus_cand"',
    "      fi",
    "    done",
    "  fi",
    "fi",
    'if [ -n "$_ramulus_node" ]; then',
    `  ${builtinsPrefix}exec "$_ramulus_node" "$_ramulus_cli" "$@"`,
    "fi",
    ...(macElectronFallback
      ? [
          `if [ -x ${shellQuote(macElectronFallback)} ]; then`,
          `  ELECTRON_RUN_AS_NODE=1 ${builtinsPrefix}exec ${shellQuote(macElectronFallback)} "$_ramulus_cli" "$@"`,
          "fi",
        ]
      : []),
    `echo "${cliCommand}: Node.js executable not found. Install Node.js 22+ on PATH, set RAMULUS_NODE_BIN, or run '${cliCommand} host cli install' to repair." >&2`,
    "exit 127",
  ];
  return { filename: cliCommand, content: `${lines.join("\n")}\n` };
}

/** Ensures `<dataDir>/bin/<ramulus-command>` exists and invokes the Host-matched CLI entrypoint via Node. */
export function ensureHostCliShim(dataDir: string, options: HostCliShimOptions = {}): string {
  const binDir = join(dataDir, "bin");
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const electronAsNode = options.electronAsNode ?? isElectronAsNode(env);
  const nodeBin = options.nodeBin ?? (electronAsNode ? process.execPath : undefined);
  const cliEntry = options.cliEntry ?? resolveCliEntry(env);
  const builtinsDir =
    options.builtinsDir !== undefined ? options.builtinsDir : (env.RAMULUS_BUILTINS_DIR?.trim() ?? null);
  const distribution = options.distribution ?? resolveRamulusDistribution(env);
  const isWin = platform === "win32";
  const { filename, content } = renderHostCliShim({
    ...(nodeBin ? { nodeBin } : {}),
    cliEntry,
    platform,
    electronAsNode,
    builtinsDir,
    env,
    distribution,
  });
  const shimPath = join(binDir, filename);
  try {
    if (existsSync(shimPath)) {
      const existing = readFileSync(shimPath, "utf8");
      if (existing === content && (isWin || (statSync(shimPath).mode & 0o111) !== 0)) {
        return binDir;
      }
    }
  } catch {
    // Fall through to rewrite shim cleanly.
  }
  const tmp = `${shimPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o755 });
    if (!isWin) chmodSync(tmp, 0o755);
    renameSync(tmp, shimPath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return binDir;
}
