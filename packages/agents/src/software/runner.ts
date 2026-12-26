// Streaming execution runner for native global install, in-place update, rollback, and uninstall.
// Every command is derived from the trusted declarative manifest — never arbitrary user shell strings.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readlink, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { ExecutorId, InstallProvenance, InstallStrategy } from "@ramulus/core";
import { npmRegistry } from "../distribution/npm.ts";
import { redact } from "../internal/json.ts";
import { findAgentBinary, prepareAgentSpawn, resolveSafeTempDir } from "../internal/process.ts";
import { type AgentManifestEntry, getAgentManifest } from "../registry.ts";
import {
  createNpmCacheByteMonitor,
  parseCliProgressLine,
  resolveNpmPackageDownloadBytes,
  type SoftwareProgressUpdate,
  SpeedTracker,
  stripAnsi,
} from "./progress.ts";
import { prootNpmEnv } from "./proot-npm.ts";
import { checkOmpRuntime, type DetectedToolchains, detectToolchains, preferredGlobalNodeManager } from "./recipes.ts";
import { fetchRelease } from "./release-fetch.ts";

export interface SoftwareRunCallbacks {
  /** Report creation of a real installer process, independently of progress messages. */
  onSpawn?: () => void;
  onPhase?: (
    phase: "resolving" | "downloading" | "installing" | "verifying" | "activating",
    stepLabel: string,
    progress: number | null,
  ) => void;
  onProgress?: (update: SoftwareProgressUpdate) => void;
  onLog?: (line: string) => void;
}

interface StreamedCommandResult {
  ok: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  error: string | null;
  outputTail: string;
}

const PERMISSION_ERROR_RE = /\b(EACCES|EPERM|EROFS)\b|permission denied|access is denied/i;
const REGISTRY_ERROR_RE =
  /\b(?:EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ETARGET|E404|E50[0234]|ERR_PNPM_FETCH_404)\b/i;
// A failed Windows wrapper can leave an installer running. Only retry a
// completed process with a known permission or registry failure.
function mayRetry(result: StreamedCommandResult) {
  if (result.signal !== null) return false;
  if (process.platform !== "win32") return true;
  return (
    result.code !== null && (PERMISSION_ERROR_RE.test(result.outputTail) || REGISTRY_ERROR_RE.test(result.outputTail))
  );
}

const BREW_INDEX_OR_TYPE_ERROR_RE =
  /no available formula|no cask with this name|is not installed|use --cask|is a cask/i;

const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const NPM_VERSION_SPEC_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

function formatNpmPackageSpec(packageName: string, version?: string | null): string {
  const pkg = packageName.trim();
  if (!NPM_PACKAGE_NAME_RE.test(pkg) || pkg.includes("..")) {
    throw new Error(`Invalid npm package name: ${packageName}`);
  }
  const ver = version?.trim();
  if (ver && !NPM_VERSION_SPEC_RE.test(ver)) {
    throw new Error(`Invalid npm version specifier: ${version}`);
  }
  return ver ? `${pkg}@${ver}` : `${pkg}@latest`;
}

function hasCustomNpmRegistry(env: NodeJS.ProcessEnv): boolean {
  const raw = stripTrailingSlashes((env.npm_config_registry ?? env.NPM_CONFIG_REGISTRY ?? "").trim());
  return Boolean(raw && raw !== npmRegistry);
}

function withOfficialNpmRegistry(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  delete next.NPM_CONFIG_REGISTRY;
  next.npm_config_registry = npmRegistry;
  return next;
}

function resolveUserNpmPrefix(env: NodeJS.ProcessEnv): string | null {
  if (process.platform === "win32") {
    const appData = env.APPDATA?.trim();
    return appData ? join(appData, "npm") : null;
  }
  const home = env.HOME?.trim() || homedir();
  return home ? join(home, ".local") : null;
}

function resetTransferProgress(callbacks: SoftwareRunCallbacks, stepLabel: string): void {
  callbacks.onProgress?.({
    phase: "resolving",
    stepLabel,
    progress: null,
    downloadedBytes: null,
    totalBytes: null,
    bytesPerSecond: null,
  });
}

export { resolveLaunchCommand as resolveStreamingSpawn } from "../internal/windows-launch.ts";

/** Resolves the shell executable for official vendor installer scripts across platforms. */
export function resolveInstallerShell(
  toolchains: DetectedToolchains,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return toolchains.bash ?? "pwsh";
  }
  return toolchains.bash ?? "/bin/bash";
}

function runStreamingCommand(
  binary: string,
  args: readonly string[],
  options: {
    env: NodeJS.ProcessEnv;
    cwd?: string;
    signal: AbortSignal;
    timeoutMs?: number;
    onSpawn?: (() => void) | undefined;
    onLog?: ((line: string) => void) | undefined;
    onProgress?: ((update: SoftwareProgressUpdate) => void) | undefined;
  },
): Promise<StreamedCommandResult> {
  if (options.signal.aborted) {
    return Promise.resolve({ ok: false, code: null, signal: null, error: "Operation cancelled", outputTail: "" });
  }
  return new Promise((done, reject) => {
    const resolved = prepareAgentSpawn(binary, args, options.env);
    const child = spawn(resolved.binary, resolved.args, {
      cwd: options.cwd ?? homedir(),
      env: resolved.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    child.once("spawn", () => options.onSpawn?.());
    let settled = false;
    let interrupted: DOMException | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const speedTracker = new SpeedTracker();
    let lastProgressAt = 0;
    const tailLines: string[] = [];
    const rememberLine = (line: string) => {
      tailLines.push(line);
      if (tailLines.length > 24) tailLines.shift();
    };
    const buildTail = () => tailLines.join("\n");

    const finish = (result: Omit<StreamedCommandResult, "outputTail">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      options.signal.removeEventListener("abort", onAbort);
      if (interrupted) return reject(interrupted);
      if (result.signal) return reject(new DOMException(`Installer interrupted by ${result.signal}`, "AbortError"));
      done({ ...result, outputTail: buildTail() });
    };

    const killTree = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        if (process.platform === "win32") child.kill(sig);
        else process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      }
    };

    // Wait for close before cleaning the cache, restoring an executable or
    // accepting another operation. Bound the wait for a stuck wrapper.
    const stop = (timeout: boolean) => {
      if (settled || interrupted) return;
      interrupted = timeout
        ? new DOMException("Command timed out", "TimeoutError")
        : new DOMException("Operation cancelled", "AbortError");
      killTree("SIGTERM");
      killTimer = setTimeout(() => {
        killTree("SIGKILL");
        killTimer = setTimeout(() => finish({ ok: false, code: null, signal: "SIGKILL", error: "Interrupted" }), 1000);
      }, 1500);
    };
    const onAbort = () => stop(options.signal.reason?.name === "TimeoutError");
    options.signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => stop(true), options.timeoutMs ?? 12 * 60_000);
    timer.unref();

    const emitParsedProgress = (raw: string, force = false) => {
      if (!options.onProgress) return;
      const parsed = parseCliProgressLine(raw);
      if (!parsed) return;
      const now = Date.now();
      if (!force && parsed.progress !== 100 && now - lastProgressAt < 120) return;
      lastProgressAt = now;
      if (
        typeof parsed.downloadedBytes === "number" &&
        parsed.downloadedBytes > 0 &&
        (parsed.bytesPerSecond === undefined || parsed.bytesPerSecond === null)
      ) {
        const bps = speedTracker.sample(parsed.downloadedBytes, now);
        if (bps !== null) parsed.bytesPerSecond = bps;
      }
      options.onProgress(parsed);
    };

    /**
     * Splits raw stream chunks on both `\r` and `\n` so carriage-return progress updates
     * (from `curl`, `brew`, `codex update`, `opencode upgrade`, etc.) stream live instead of
     * buffering until a final newline.
     */
    const pipeStream = (stream: NodeJS.ReadableStream) => {
      let buffer = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        buffer += chunk;
        let idx = 0;
        while (idx < buffer.length) {
          const nl = buffer.indexOf("\n", idx);
          const cr = buffer.indexOf("\r", idx);
          if (nl === -1 && cr === -1) break;
          const isCr = cr !== -1 && (nl === -1 || cr < nl);
          const pos = isCr ? cr : nl;
          const segment = buffer.slice(idx, pos);
          // Treat `\r\n` as a single newline rather than an ephemeral CR followed by empty LF.
          const isCrLf = isCr && buffer[pos + 1] === "\n";
          idx = isCrLf ? pos + 2 : pos + 1;

          const clean = redact(stripAnsi(segment)).trim();
          if (!clean) continue;
          if (isCr && !isCrLf) {
            emitParsedProgress(clean, false);
          } else {
            rememberLine(clean);
            options.onLog?.(clean);
            emitParsedProgress(clean, true);
          }
        }
        buffer = buffer.slice(idx);
        if (buffer.length > 16_384) {
          const clean = redact(stripAnsi(buffer)).trim();
          if (clean) emitParsedProgress(clean, false);
          buffer = buffer.slice(-2048);
        }
      });
      stream.on("end", () => {
        const clean = redact(stripAnsi(buffer)).trim();
        buffer = "";
        if (!clean) return;
        rememberLine(clean);
        options.onLog?.(clean);
        emitParsedProgress(clean, true);
      });
    };

    pipeStream(child.stdout);
    pipeStream(child.stderr);

    child.once("error", (err) => {
      finish({ ok: false, code: null, signal: null, error: redact(err.message) });
    });
    child.once("close", (code, sig) => {
      finish({
        ok: code === 0,
        code,
        signal: sig,
        error: code === 0 ? null : `Exit code ${code ?? sig ?? "unknown"}`,
      });
    });
  });
}

async function runVendorInstallerScript(
  manifest: AgentManifestEntry,
  env: NodeJS.ProcessEnv,
  toolchains: DetectedToolchains,
  signal: AbortSignal,
  callbacks: SoftwareRunCallbacks,
): Promise<void> {
  const inst = manifest.installer;
  const scriptUrl = process.platform === "win32" ? inst?.windowsPsUrl : inst?.unixScriptUrl;
  if (!scriptUrl) throw new Error(`${manifest.name} does not configure an official native installer script`);

  if (process.platform === "win32" && !toolchains.bash) throw new Error("PowerShell was not found on PATH");
  // Strictly require HTTPS for downloaded vendor scripts.
  const parsedUrl = new URL(scriptUrl);
  if (parsedUrl.protocol !== "https:") {
    throw new Error(`Refusing to execute non-HTTPS installer script: ${scriptUrl}`);
  }

  callbacks.onPhase?.("resolving", `Fetching official ${manifest.name} installer script...`, null);
  callbacks.onLog?.(`Downloading official installer from ${parsedUrl.origin}${parsedUrl.pathname}`);

  const response = await fetchRelease(scriptUrl, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    redirect: "follow",
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Failed to download installer script (HTTP ${response.status})`);
  }
  const finalUrl = new URL(response.url);
  if (finalUrl.protocol !== "https:") {
    await response.body?.cancel();
    throw new Error(`Official installer script redirected to a non-HTTPS origin: ${finalUrl.origin}`);
  }

  // Keep fetching the tiny bootstrap script inside `resolving` without flashing 100% progress
  // before the real binary/archive download begins.
  const chunks: Uint8Array[] = [];
  let downloaded = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        downloaded += value.byteLength;
        if (downloaded > 512 * 1024) {
          throw new Error("Official installer script payload is invalid");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const body = Buffer.concat(chunks).toString("utf8");
  if (
    !body.trim() ||
    body.includes("\0") ||
    /^\s*<(?:!doctype|html|head|body)\b/i.test(body) ||
    response.headers.get("content-type")?.toLowerCase().startsWith("text/html")
  ) {
    throw new Error("Official installer script payload is invalid");
  }

  const ext = process.platform === "win32" ? "ps1" : "sh";
  const workDir = join(resolveSafeTempDir(env), `ramulus-agent-install-${randomUUID()}`);
  const scriptPath = join(workDir, `install-${manifest.id}.${ext}`);
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(scriptPath, body, { mode: 0o700 });
    await chmod(scriptPath, 0o700).catch(() => undefined);

    callbacks.onProgress?.({
      phase: "downloading",
      stepLabel: `Running official ${manifest.name} installer...`,
      progress: null,
      downloadedBytes: null,
      totalBytes: null,
      bytesPerSecond: null,
    });
    const unixArgs = inst?.unixScriptArgs ?? [];
    const winArgs = inst?.windowsPsArgs ?? [];
    const shellBinary = resolveInstallerShell(toolchains);
    const scriptEnv = { ...env, ...inst?.scriptEnv };
    const result =
      process.platform === "win32"
        ? await runStreamingCommand(
            shellBinary,
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, ...winArgs],
            {
              env: scriptEnv,
              signal,
              onSpawn: callbacks.onSpawn,
              onLog: callbacks.onLog,
              onProgress: callbacks.onProgress,
            },
          )
        : await runStreamingCommand(shellBinary, [scriptPath, ...unixArgs], {
            env: scriptEnv,
            signal,
            onSpawn: callbacks.onSpawn,
            onLog: callbacks.onLog,
            onProgress: callbacks.onProgress,
          });

    if (!result.ok) {
      throw new Error(result.error ?? `Official ${manifest.name} installer failed`);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function packageManagerInstallCommand(
  manager: "npm" | "pnpm" | "bun" | "yarn",
  packageSpec: string,
  toolchains: DetectedToolchains,
  options: {
    prefix?: string | null | undefined;
    scope?: "global" | "local" | undefined;
    cacheDir?: string | undefined;
    registry?: string | undefined;
  } = {},
): { binary: string; args: string[]; cwd?: string } {
  if (manager === "pnpm" && toolchains.pnpm) {
    const args = ["add", "-g"];
    if (options.registry) args.push(`--registry=${options.registry}`);
    args.push(packageSpec);
    return { binary: toolchains.pnpm, args };
  }
  if (manager === "bun" && toolchains.bun) {
    const args = ["add", "-g"];
    if (options.registry) args.push(`--registry=${options.registry}`);
    args.push(packageSpec);
    return { binary: toolchains.bun, args };
  }
  if (manager === "yarn" && toolchains.yarn) {
    const args = ["global", "add"];
    if (options.registry) args.push(`--registry=${options.registry}`);
    args.push(packageSpec);
    return { binary: toolchains.yarn, args };
  }
  if (manager === "npm" && toolchains.npm) {
    const args = ["install"];
    if (options.scope !== "local") args.push("-g");
    if (options.prefix) args.push("--prefix", options.prefix);
    if (options.cacheDir) args.push("--cache", options.cacheDir);
    if (options.registry) args.push(`--registry=${options.registry}`);
    // MiniMax's CLI initializes before loading its required session database binding.
    if (packageSpec === "@minimax-ai/code" || packageSpec.startsWith("@minimax-ai/code@")) {
      args.push("--allow-scripts=@minimax-ai/code,better-sqlite3");
    }
    args.push("--no-audit", "--no-fund", "--no-update-notifier", packageSpec);
    return {
      binary: toolchains.npm,
      args,
      ...(options.scope === "local" && options.prefix ? { cwd: options.prefix } : {}),
    };
  }
  throw new Error(`${manager} was not found on PATH`);
}

function packageManagerUninstallCommand(
  manager: "npm" | "pnpm" | "bun" | "yarn",
  packageName: string,
  toolchains: DetectedToolchains,
  options: { prefix?: string | null | undefined; scope?: "global" | "local" | undefined } = {},
): { binary: string; args: string[]; cwd?: string } {
  if (manager === "pnpm" && toolchains.pnpm) {
    return { binary: toolchains.pnpm, args: ["remove", "-g", packageName] };
  }
  if (manager === "bun" && toolchains.bun) {
    return { binary: toolchains.bun, args: ["remove", "-g", packageName] };
  }
  if (manager === "yarn" && toolchains.yarn) {
    return { binary: toolchains.yarn, args: ["global", "remove", packageName] };
  }
  if (manager === "npm" && toolchains.npm) {
    const args = ["uninstall"];
    if (options.scope !== "local") args.push("-g");
    if (options.prefix) args.push("--prefix", options.prefix);
    args.push(packageName);
    return {
      binary: toolchains.npm,
      args,
      ...(options.scope === "local" && options.prefix ? { cwd: options.prefix } : {}),
    };
  }
  throw new Error(`${manager} was not found on PATH`);
}

/**
 * Runs an `npm install` command with an isolated temporary `--cache` directory so we can
 * accurately measure real downloaded bytes (`X / Y MB`, `MB/s`, `%`) without touching `~/.npm`.
 */
async function runNpmWithByteProgress(
  packageName: string,
  version: string | undefined,
  toolchains: DetectedToolchains,
  options: {
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    prefix?: string | null;
    scope?: "global" | "local";
    registry?: string | undefined;
    stepLabel: string;
    callbacks: SoftwareRunCallbacks;
  },
): Promise<StreamedCommandResult> {
  const spec = formatNpmPackageSpec(packageName, version);
  const cacheDir = join(resolveSafeTempDir(options.env), `ramulus-npm-cache-${randomUUID()}`);
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  let monitor: { stop: () => void } | null = null;
  try {
    const effectiveEnv = options.registry ? withOfficialNpmRegistry(options.env) : options.env;
    options.callbacks.onProgress?.({
      phase: "resolving",
      stepLabel: `Checking download size for ${spec}...`,
      progress: null,
      downloadedBytes: null,
      totalBytes: null,
      bytesPerSecond: null,
    });
    const estimatedTotalBytes = await resolveNpmPackageDownloadBytes(
      packageName,
      version,
      effectiveEnv,
      options.signal,
    );
    const cmd = packageManagerInstallCommand("npm", spec, toolchains, {
      prefix: options.prefix,
      scope: options.scope,
      cacheDir,
      registry: options.registry,
    });

    options.callbacks.onProgress?.({
      phase: "downloading",
      stepLabel: options.stepLabel,
      progress: null,
      downloadedBytes: 0,
      totalBytes: estimatedTotalBytes,
      bytesPerSecond: null,
    });
    const displayArgs = cmd.args.filter((arg, idx, arr) => arg !== "--cache" && arr[idx - 1] !== "--cache");
    options.callbacks.onLog?.(`$ npm ${displayArgs.join(" ")}`);

    monitor = createNpmCacheByteMonitor(cacheDir, estimatedTotalBytes, (update) => {
      options.callbacks.onProgress?.({ ...update, stepLabel: options.stepLabel });
    });

    const installEnv = await prootNpmEnv(packageName, effectiveEnv, cacheDir);
    if (installEnv !== effectiveEnv)
      options.callbacks.onLog?.(`Using binary copy fallback for ${packageName} under PRoot.`);
    return await runStreamingCommand(cmd.binary, cmd.args, {
      env: installEnv,
      ...(cmd.cwd ? { cwd: cmd.cwd } : {}),
      signal: options.signal,
      onSpawn: options.callbacks.onSpawn,
      onLog: options.callbacks.onLog,
      onProgress: options.callbacks.onProgress,
    });
  } finally {
    monitor?.stop();
    await rm(cacheDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runNpmWithResilientFallbacks(
  packageName: string,
  version: string | undefined,
  toolchains: DetectedToolchains,
  options: {
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    prefix?: string | null;
    scope?: "global" | "local";
    beforeInstallRetry?: () => Promise<void>;
    stepLabel: string;
    callbacks: SoftwareRunCallbacks;
  },
): Promise<StreamedCommandResult> {
  // Both failures can occur, in either order. Each fallback is used once,
  // retaining the previous choice and the exact requested package version.
  const attempt: Parameters<typeof runNpmWithByteProgress>[3] = { ...options };
  const userPrefix = options.beforeInstallRetry && options.scope !== "local" ? resolveUserNpmPrefix(options.env) : null;
  for (;;) {
    const result = await runNpmWithByteProgress(packageName, version, toolchains, attempt);
    if (result.ok || options.signal.aborted || !mayRetry(result)) return result;
    if (userPrefix && !attempt.prefix && PERMISSION_ERROR_RE.test(result.outputTail)) {
      await options.beforeInstallRetry?.();
      attempt.prefix = userPrefix;
      attempt.stepLabel = `Retrying npm install in user directory (${userPrefix})…`;
    } else if (!attempt.registry && hasCustomNpmRegistry(options.env) && REGISTRY_ERROR_RE.test(result.outputTail)) {
      await options.beforeInstallRetry?.();
      attempt.registry = npmRegistry;
      attempt.stepLabel = `Retrying ${packageName} from official npm registry…`;
    } else {
      return result;
    }
    options.callbacks.onLog?.(attempt.stepLabel);
    resetTransferProgress(options.callbacks, attempt.stepLabel);
  }
}

async function runBrewCommandWithFallback(
  brewBinary: string,
  action: "install" | "upgrade",
  primaryFormula: string,
  primaryIsCask: boolean,
  alternate: { formula: string; isCask: boolean } | null,
  options: {
    env: NodeJS.ProcessEnv;
    signal: AbortSignal;
    label: string;
    callbacks: SoftwareRunCallbacks;
  },
): Promise<StreamedCommandResult> {
  const buildArgs = (formula: string, isCask: boolean) => (isCask ? [action, "--cask", formula] : [action, formula]);

  const primaryArgs = buildArgs(primaryFormula, primaryIsCask);
  options.callbacks.onPhase?.("downloading", options.label, null);
  options.callbacks.onLog?.(`$ brew ${primaryArgs.join(" ")}`);
  let result = await runStreamingCommand(brewBinary, primaryArgs, {
    env: { ...options.env, HOMEBREW_NO_AUTO_UPDATE: "1" },
    signal: options.signal,
    onSpawn: options.callbacks.onSpawn,
    onLog: options.callbacks.onLog,
    onProgress: options.callbacks.onProgress,
  });
  if (result.ok || options.signal.aborted || !mayRetry(result)) return result;

  const diagnostic = `${result.error ?? ""}\n${result.outputTail}`;
  if (BREW_INDEX_OR_TYPE_ERROR_RE.test(diagnostic)) {
    // Try alternate formula/cask if the manifest specifies both or cask/formula differs.
    if (alternate && (alternate.formula !== primaryFormula || alternate.isCask !== primaryIsCask)) {
      const altArgs = buildArgs(alternate.formula, alternate.isCask);
      options.callbacks.onLog?.(`Homebrew target mismatch; retrying $ brew ${altArgs.join(" ")}…`);
      resetTransferProgress(options.callbacks, `Retrying Homebrew ${action}…`);
      const altRes = await runStreamingCommand(brewBinary, altArgs, {
        env: { ...options.env, HOMEBREW_NO_AUTO_UPDATE: "1" },
        signal: options.signal,
        onSpawn: options.callbacks.onSpawn,
        onLog: options.callbacks.onLog,
        onProgress: options.callbacks.onProgress,
      });
      if (altRes.ok || options.signal.aborted) return altRes;
      result = altRes;
    }

    // Retry once allowing Homebrew to refresh stale tap metadata.
    const refreshedEnv = { ...options.env };
    delete refreshedEnv.HOMEBREW_NO_AUTO_UPDATE;
    options.callbacks.onLog?.("Refreshing Homebrew metadata and retrying…");
    resetTransferProgress(options.callbacks, `Refreshing Homebrew index and retrying…`);
    result = await runStreamingCommand(brewBinary, primaryArgs, {
      env: refreshedEnv,
      signal: options.signal,
      onSpawn: options.callbacks.onSpawn,
      onLog: options.callbacks.onLog,
      onProgress: options.callbacks.onProgress,
    });
  }

  return result;
}

/**
 * Execute a native global install (native_default, homebrew, or npm_global).
 * `ramulus_managed` continues to use the verified private staging pipeline in the Host.
 */
export async function runNativeInstall(
  executor: ExecutorId,
  strategy: Exclude<InstallStrategy, "ramulus_managed">,
  options: {
    env: NodeJS.ProcessEnv;
    version?: string;
    signal: AbortSignal;
    callbacks?: SoftwareRunCallbacks;
  },
): Promise<void> {
  const manifest = getAgentManifest(executor);
  const inst = manifest?.installer;
  if (!manifest || !inst) throw new Error(`${executor} does not support installation`);
  const callbacks = options.callbacks ?? {};
  const toolchains = await detectToolchains(options.env);

  if (strategy === "native_default") {
    await runVendorInstallerScript(manifest, options.env, toolchains, options.signal, callbacks);
    return;
  }

  if (strategy === "homebrew") {
    if (!toolchains.brew) throw new Error("Homebrew (brew) was not found in the environment");
    const primaryIsCask = Boolean(inst.homebrewCask);
    const primaryFormula = inst.homebrewCask ?? inst.homebrewFormula ?? null;
    if (!primaryFormula) throw new Error(`${manifest.name} does not configure a Homebrew formula or cask`);
    const alternate =
      inst.homebrewCask && inst.homebrewFormula ? { formula: inst.homebrewFormula, isCask: false } : null;
    const result = await runBrewCommandWithFallback(
      toolchains.brew,
      "install",
      primaryFormula,
      primaryIsCask,
      alternate,
      {
        env: options.env,
        signal: options.signal,
        label: `Installing ${manifest.name} via Homebrew...`,
        callbacks,
      },
    );
    if (!result.ok) throw new Error(result.error ?? "Homebrew installation failed");
    return;
  }

  if (strategy === "npm_global") {
    if (!inst.npmPackage) throw new Error(`${manifest.name} does not configure an npm package name`);
    const spec = formatNpmPackageSpec(inst.npmPackage, options.version);
    if (executor === "omp") await checkOmpRuntime(inst.npmPackage, options.version, options.env, options.signal);
    // Try available Node global package managers in deterministic order (`npm` → `pnpm` → `bun`).
    const orderedManagers: Array<"npm" | "pnpm" | "bun"> = [];
    const primary = preferredGlobalNodeManager(toolchains);
    for (const candidate of [primary, "npm", "pnpm", "bun"] as const) {
      if (orderedManagers.includes(candidate)) continue;
      if (candidate === "npm" && toolchains.npm) orderedManagers.push("npm");
      if (candidate === "pnpm" && toolchains.pnpm) orderedManagers.push("pnpm");
      if (candidate === "bun" && toolchains.bun) orderedManagers.push("bun");
    }
    if (orderedManagers.length === 0) {
      throw new Error("Neither npm, pnpm, nor bun was found on PATH");
    }

    let lastError = "Global package installation failed";
    const beforeInstallRetry = async () => {
      options.signal.throwIfAborted();
      findAgentBinary.invalidateCache();
      if (manifest.command && (await findAgentBinary(executor, manifest.command, options.env))) {
        throw new Error(`${manifest.name} appeared on PATH during installation. Check it before retrying.`);
      }
    };
    for (const [i, manager] of orderedManagers.entries()) {
      if (i > 0) {
        await beforeInstallRetry();
        callbacks.onLog?.(`${orderedManagers[i - 1]} failed (${lastError}); falling back to ${manager}…`);
        resetTransferProgress(callbacks, `Falling back to ${manager} for ${spec}…`);
      }
      if (manager === "npm" && toolchains.npm) {
        const result = await runNpmWithResilientFallbacks(inst.npmPackage, options.version, toolchains, {
          env: options.env,
          signal: options.signal,
          beforeInstallRetry,
          stepLabel: `Installing ${spec} globally via npm...`,
          callbacks,
        });
        if (result.ok) return;
        lastError = result.error ?? "npm global installation failed";
        if (options.signal.aborted || !mayRetry(result)) throw new Error(lastError);
        continue;
      }
      const cmd = packageManagerInstallCommand(manager, spec, toolchains);
      callbacks.onPhase?.("downloading", `Installing ${spec} globally via ${manager}...`, null);
      callbacks.onLog?.(`$ ${manager} ${cmd.args.join(" ")}`);
      let result = await runStreamingCommand(cmd.binary, cmd.args, {
        env: options.env,
        signal: options.signal,
        onSpawn: callbacks.onSpawn,
        onLog: callbacks.onLog,
        onProgress: callbacks.onProgress,
      });
      if (
        !result.ok &&
        mayRetry(result) &&
        !options.signal.aborted &&
        hasCustomNpmRegistry(options.env) &&
        REGISTRY_ERROR_RE.test(result.outputTail)
      ) {
        await beforeInstallRetry();
        callbacks.onLog?.(`Custom registry failed with ${manager}; retrying against official registry.npmjs.org…`);
        resetTransferProgress(callbacks, `Retrying ${spec} via ${manager} (official registry)…`);
        const officialCmd = packageManagerInstallCommand(manager, spec, toolchains, { registry: npmRegistry });
        result = await runStreamingCommand(officialCmd.binary, officialCmd.args, {
          env: withOfficialNpmRegistry(options.env),
          signal: options.signal,
          onSpawn: callbacks.onSpawn,
          onLog: callbacks.onLog,
          onProgress: callbacks.onProgress,
        });
      }
      if (result.ok) return;
      lastError = result.error ?? `${manager} global installation failed`;
      if (options.signal.aborted || !mayRetry(result)) throw new Error(lastError);
    }
    throw new Error(lastError);
  }
}

/**
 * Update an already-installed external Agent in-place along its detected InstallProvenance.
 */
export async function runNativeUpdate(
  executor: ExecutorId,
  binaryPath: string,
  provenance: InstallProvenance,
  options: {
    env: NodeJS.ProcessEnv;
    version?: string;
    signal: AbortSignal;
    callbacks?: SoftwareRunCallbacks;
  },
): Promise<void> {
  const manifest = getAgentManifest(executor);
  const inst = manifest?.installer;
  if (!manifest || !inst) throw new Error(`${executor} does not support updates`);
  const callbacks = options.callbacks ?? {};
  const toolchains = await detectToolchains(options.env);

  if (provenance.kind === "homebrew") {
    if (!toolchains.brew) throw new Error("Homebrew (brew) was not found in the environment");
    const alternate = {
      formula: (provenance.isCask ? inst.homebrewFormula : inst.homebrewCask) ?? provenance.formula,
      isCask: !provenance.isCask,
    };
    const result = await runBrewCommandWithFallback(
      toolchains.brew,
      "upgrade",
      provenance.formula,
      provenance.isCask,
      alternate,
      {
        env: options.env,
        signal: options.signal,
        label: `Updating ${manifest.name} via Homebrew...`,
        callbacks,
      },
    );
    if (!result.ok) throw new Error(result.error ?? "Homebrew update failed");
    return;
  }

  const nativeScriptUrl = process.platform === "win32" ? inst.windowsPsUrl : inst.unixScriptUrl;

  // A failed self-update may already have moved the executable. Only use
  // the legacy installer fallback when the CLI rejected the command itself.
  if (
    inst.selfUpdateArgs?.length &&
    (provenance.kind === "native_self_managed" || provenance.kind === "standalone_binary")
  ) {
    const args =
      executor === "opencode" && options.version ? [...inst.selfUpdateArgs, options.version] : [...inst.selfUpdateArgs];
    callbacks.onPhase?.("downloading", `Running ${manifest.command ?? manifest.name} native self-update...`, null);
    callbacks.onLog?.(`$ ${binaryPath} ${args.join(" ")}`);
    const result = await runStreamingCommand(binaryPath, args, {
      env: options.env,
      signal: options.signal,
      onSpawn: callbacks.onSpawn,
      onLog: callbacks.onLog,
      onProgress: callbacks.onProgress,
    });
    if (result.ok) return;
    if (
      result.code !== null &&
      /(?:unknown|unrecognized|unsupported|invalid) (?:subcommand|command|option|argument)\b/i.test(
        result.outputTail,
      ) &&
      !options.signal.aborted &&
      provenance.kind === "native_self_managed" &&
      nativeScriptUrl &&
      toolchains.bash
    ) {
      callbacks.onLog?.(
        `Native self-update failed (${result.error ?? "error"}); falling back to official ${manifest.name} installer script…`,
      );
      resetTransferProgress(callbacks, `Falling back to official ${manifest.name} installer…`);
      await runVendorInstallerScript(manifest, options.env, toolchains, options.signal, callbacks);
      return;
    }
    throw new Error(result.error ?? `${manifest.name} native self-update failed`);
  }

  if (provenance.kind === "package_manager") {
    if (
      provenance.manager === "npm" ||
      provenance.manager === "pnpm" ||
      provenance.manager === "bun" ||
      provenance.manager === "yarn"
    ) {
      const pkg = provenance.packageName || inst.npmPackage;
      if (!pkg) throw new Error(`Unknown package name; cannot update via ${provenance.manager}`);
      const spec = formatNpmPackageSpec(pkg, options.version);
      if (executor === "omp") await checkOmpRuntime(pkg, options.version, options.env, options.signal);
      let pmError: string | null = null;
      if (provenance.manager === "npm" && toolchains.npm) {
        const isLocal = provenance.scope === "local" && Boolean(provenance.prefix);
        const result = await runNpmWithResilientFallbacks(pkg, options.version, toolchains, {
          env: options.env,
          signal: options.signal,
          prefix: provenance.prefix,
          scope: isLocal ? "local" : "global",
          stepLabel: isLocal ? `Updating ${spec} in isolated npm directory...` : `Updating ${spec} in place via npm...`,
          callbacks,
        });
        if (result.ok) return;
        if (!mayRetry(result)) throw new Error(result.error ?? "npm update failed");
        pmError = result.error ?? "npm update failed";
      } else if (toolchains[provenance.manager]) {
        const cmd = packageManagerInstallCommand(provenance.manager, spec, toolchains, {
          prefix: provenance.prefix,
          scope: provenance.scope,
        });
        callbacks.onPhase?.("downloading", `Updating ${spec} in place via ${provenance.manager}...`, null);
        callbacks.onLog?.(`$ ${provenance.manager} ${cmd.args.join(" ")}`);
        let result = await runStreamingCommand(cmd.binary, cmd.args, {
          env: options.env,
          ...(cmd.cwd ? { cwd: cmd.cwd } : {}),
          signal: options.signal,
          onSpawn: callbacks.onSpawn,
          onLog: callbacks.onLog,
          onProgress: callbacks.onProgress,
        });
        if (
          !result.ok &&
          mayRetry(result) &&
          !options.signal.aborted &&
          hasCustomNpmRegistry(options.env) &&
          REGISTRY_ERROR_RE.test(result.outputTail)
        ) {
          callbacks.onLog?.(
            `Custom registry failed with ${provenance.manager}; retrying update against official registry.npmjs.org…`,
          );
          resetTransferProgress(callbacks, `Retrying ${spec} update via ${provenance.manager} (official registry)…`);
          const officialCmd = packageManagerInstallCommand(provenance.manager, spec, toolchains, {
            prefix: provenance.prefix,
            scope: provenance.scope,
            registry: npmRegistry,
          });
          result = await runStreamingCommand(officialCmd.binary, officialCmd.args, {
            env: withOfficialNpmRegistry(options.env),
            ...(officialCmd.cwd ? { cwd: officialCmd.cwd } : {}),
            signal: options.signal,
            onSpawn: callbacks.onSpawn,
            onLog: callbacks.onLog,
            onProgress: callbacks.onProgress,
          });
        }
        if (result.ok) return;
        if (!mayRetry(result)) throw new Error(result.error ?? "Package manager update failed");
        pmError = result.error ?? `${provenance.manager} update failed`;
      } else {
        pmError = `${provenance.manager} was not found on PATH`;
      }

      // Fallback to native CLI self-update if the package manager update failed (e.g. EACCES or missing PM).
      if (!options.signal.aborted && inst.selfUpdateArgs?.length && provenance.scope !== "local") {
        callbacks.onLog?.(
          `${provenance.manager} update failed (${pmError}); falling back to ${manifest.command ?? manifest.name} self-update…`,
        );
        resetTransferProgress(callbacks, `Falling back to ${manifest.name} native self-update…`);
        callbacks.onLog?.(`$ ${binaryPath} ${inst.selfUpdateArgs.join(" ")}`);
        const selfRes = await runStreamingCommand(binaryPath, inst.selfUpdateArgs, {
          env: options.env,
          signal: options.signal,
          onSpawn: callbacks.onSpawn,
          onLog: callbacks.onLog,
          onProgress: callbacks.onProgress,
        });
        if (selfRes.ok) return;
      }
      throw new Error(pmError ?? `${provenance.manager} update failed`);
    }
    if (inst.selfUpdateArgs?.length) {
      callbacks.onPhase?.("downloading", `Running ${manifest.name} native self-update...`, null);
      const result = await runStreamingCommand(binaryPath, inst.selfUpdateArgs, {
        env: options.env,
        signal: options.signal,
        onSpawn: callbacks.onSpawn,
        onLog: callbacks.onLog,
        onProgress: callbacks.onProgress,
      });
      if (!result.ok) throw new Error(result.error ?? `${manifest.name} update failed`);
      return;
    }
    throw new Error(`Automatic updates via ${provenance.manager} are not supported yet`);
  }

  if (provenance.kind === "native_self_managed" && nativeScriptUrl) {
    await runVendorInstallerScript(manifest, options.env, toolchains, options.signal, callbacks);
    return;
  }

  throw new Error(`${manifest.name} (${provenance.label}) does not support automatic updates`);
}

export async function runNativeRollback(
  executor: ExecutorId,
  binaryPath: string,
  options: { env: NodeJS.ProcessEnv; signal: AbortSignal; callbacks?: SoftwareRunCallbacks },
): Promise<void> {
  const manifest = getAgentManifest(executor);
  const args = manifest?.installer?.rollbackArgs;
  if (!manifest || !args?.length) throw new Error(`${executor} does not support native rollback`);
  options.callbacks?.onPhase?.("installing", `Rolling back ${manifest.name}...`, null);
  options.callbacks?.onLog?.(`$ ${binaryPath} ${args.join(" ")}`);
  const result = await runStreamingCommand(binaryPath, args, {
    env: options.env,
    signal: options.signal,
    onLog: options.callbacks?.onLog,
    onProgress: options.callbacks?.onProgress,
  });
  if (!result.ok) throw new Error(result.error ?? `${manifest.name} rollback failed`);
}

export async function runNativeUninstall(
  executor: ExecutorId,
  binaryPath: string,
  provenance: InstallProvenance,
  options: { env: NodeJS.ProcessEnv; signal: AbortSignal; callbacks?: SoftwareRunCallbacks },
): Promise<void> {
  const manifest = getAgentManifest(executor);
  const inst = manifest?.installer;
  if (!manifest || !inst) throw new Error(`${executor} does not support uninstallation`);
  const callbacks = options.callbacks ?? {};
  const toolchains = await detectToolchains(options.env);

  if (provenance.kind === "homebrew") {
    if (!toolchains.brew) throw new Error("Homebrew (brew) was not found in the environment");
    const args = provenance.isCask ? ["uninstall", "--cask", provenance.formula] : ["uninstall", provenance.formula];
    callbacks.onPhase?.("installing", `Uninstalling ${manifest.name} via Homebrew...`, null);
    callbacks.onLog?.(`$ brew ${args.join(" ")}`);
    const result = await runStreamingCommand(toolchains.brew, args, {
      env: options.env,
      signal: options.signal,
      onSpawn: callbacks.onSpawn,
      onLog: callbacks.onLog,
      onProgress: callbacks.onProgress,
    });
    if (!result.ok) throw new Error(result.error ?? "Homebrew uninstallation failed");
    return;
  }

  if (provenance.kind === "package_manager") {
    if (
      provenance.manager === "npm" ||
      provenance.manager === "pnpm" ||
      provenance.manager === "bun" ||
      provenance.manager === "yarn"
    ) {
      const pkg = provenance.packageName || inst.npmPackage;
      if (!pkg) throw new Error(`Unknown package name; cannot uninstall via ${provenance.manager}`);
      const cmd = packageManagerUninstallCommand(provenance.manager, pkg, toolchains, {
        prefix: provenance.prefix,
        scope: provenance.scope,
      });
      callbacks.onPhase?.("installing", `Uninstalling ${pkg} via ${provenance.manager}...`, null);
      callbacks.onLog?.(`$ ${provenance.manager} ${cmd.args.join(" ")}`);
      const result = await runStreamingCommand(cmd.binary, cmd.args, {
        env: options.env,
        ...(cmd.cwd ? { cwd: cmd.cwd } : {}),
        signal: options.signal,
        onSpawn: callbacks.onSpawn,
        onLog: callbacks.onLog,
        onProgress: callbacks.onProgress,
      });
      if (!result.ok) throw new Error(result.error ?? `${provenance.manager} uninstallation failed`);
      return;
    }
  }

  if (inst.uninstallArgs?.length) {
    callbacks.onPhase?.("installing", `Running ${manifest.name} native uninstaller...`, null);
    callbacks.onLog?.(`$ ${binaryPath} ${inst.uninstallArgs.join(" ")}`);
    const result = await runStreamingCommand(binaryPath, inst.uninstallArgs, {
      env: options.env,
      signal: options.signal,
      onSpawn: callbacks.onSpawn,
      onLog: callbacks.onLog,
      onProgress: callbacks.onProgress,
    });
    if (!result.ok) throw new Error(result.error ?? `${manifest.name} native uninstallation failed`);
    return;
  }

  throw new Error(`${manifest.name} (${provenance.label}) does not support one-click uninstallation`);
}

/**
 * Optionally expose a Ramulus-managed binary inside `~/.local/bin/<command>` when no conflicting
 * global executable already exists there, so the user can also run it in their terminal.
 */
export async function ensureUserBinSymlink(
  command: string,
  targetBinary: string,
  env: NodeJS.ProcessEnv,
  previousBinary?: string | null,
  rollbackRoot?: string,
): Promise<string | null> {
  if (process.platform === "win32") return null;
  const home = env.HOME;
  if (!home) return null;
  const binDir = join(home, ".local", "bin");
  const linkPath = join(binDir, command);
  try {
    await mkdir(binDir, { recursive: true, mode: 0o755 });
    // Never overwrite a non-symlink existing user file.
    await symlink(targetBinary, linkPath);
    return linkPath;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || (!previousBinary && !rollbackRoot)) return null;
  }
  // Only advance a link we previously published. Preserve user launchers
  // and links redirected to another installation.
  const temp = join(binDir, `.${command}-${randomUUID()}`);
  try {
    await symlink(targetBinary, temp);
    const target = resolve(binDir, await readlink(linkPath));
    const resolved = await realpath(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (resolved ? resolved !== previousBinary : !rollbackRoot || !target.startsWith(resolve(rollbackRoot) + sep))
      return null;
    if (resolve(binDir, await readlink(linkPath)) !== target) return null;
    await rename(temp, linkPath);
    return linkPath;
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

export async function removeUserBinSymlinkIfPointingTo(
  command: string,
  managedRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (process.platform === "win32" || !env.HOME) return;
  const linkPath = join(env.HOME, ".local", "bin", command);
  try {
    const target = await readlink(linkPath);
    if (target.startsWith(resolve(managedRoot) + sep)) {
      await unlink(linkPath);
    }
  } catch {
    // ignore
  }
}
