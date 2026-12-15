// Unified streaming Git clone engine with real-time progress parsing, stall-aware watchdogs,
// cancellation, guaranteed partial-directory cleanup, and GitHub CLI credential fallback.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  type GitClonePhase,
  type GitCloneProgressEvent,
  type GitCloneScope,
  normalizeGitCloneInput,
  redactGitUrlCredentials,
} from "@ramulus/core";

const DEFAULT_STALL_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TOTAL_TIMEOUT_MS = 20 * 60_000;
const PROGRESS_THROTTLE_MS = 100;
const RECENT_RETENTION_MS = 5 * 60_000;
const MAX_RECENT_ENTRIES = 64;
const MAX_CAPTURED_STDERR_LINES = 200;

/** Safe Git transport env vars preserved across clean subprocess environments. */
const SAFE_GIT_TRANSPORT_ENV = new Set([
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "GIT_SSL_NO_VERIFY",
  "GIT_HTTP_PROXY_AUTHMETHOD",
  "GIT_HTTP_USER_AGENT",
]);

/** Builds a clean Git subprocess environment with canonical C locale and safe transport variables preserved. */
export function buildCloneGitEnv(baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const source = baseEnv ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (k.startsWith("GIT_") && !SAFE_GIT_TRANSPORT_ENV.has(k)) continue;
    if (k === "SSH_ASKPASS" || k === "GIT_ASKPASS") continue;
    env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.SSH_ASKPASS_REQUIRE = "never";
  env.LC_ALL = "C";
  env.LANG = "C";
  return env;
}

export interface ParsedGitCloneProgress {
  phase: GitClonePhase;
  overallPercent: number | null;
  stagePercent: number | null;
  current: number | null;
  total: number | null;
  transferred: string | null;
  speed: string | null;
  detail: string;
}

function stripAnsi(raw: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escape codes from subprocess stderr
  return raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function parseTransferMetrics(line: string): { transferred: string | null; speed: string | null } {
  // Examples:
  // "Receiving objects:  64% (1280/2000), 18.40 MiB | 4.20 MiB/s"
  // "Receiving objects:  10% (10/100), 512.00 KiB | 1.25 MiB/s, done."
  // "Filtering content:  50% (2/4), 4.10 MiB | 2.00 MiB/s"
  const m =
    /,\s*([0-9]+(?:\.[0-9]+)?\s*(?:bytes|[KMGTP]i?B))\s*\|\s*([0-9]+(?:\.[0-9]+)?\s*(?:bytes|[KMGTP]i?B)\/s)/i.exec(
      line,
    );
  if (m?.[1] && m[2]) {
    return { transferred: m[1].trim(), speed: m[2].trim() };
  }
  const sizeOnly = /,\s*([0-9]+(?:\.[0-9]+)?\s*(?:bytes|[KMGTP]i?B))\b/i.exec(line);
  return { transferred: sizeOnly?.[1]?.trim() ?? null, speed: null };
}

/** Parses one canonical (`LC_ALL=C`) `git clone --progress` stderr segment into structured progress data. */
export function parseGitCloneProgressLine(rawLine: string): ParsedGitCloneProgress | null {
  const cleaned = redactGitUrlCredentials(stripAnsi(rawLine)).trim();
  if (!cleaned) return null;
  const line = cleaned.replace(/^remote:\s*/i, "").trim();
  if (!line) return null;

  if (/^Cloning into\b/i.test(line)) {
    return {
      phase: "connecting",
      overallPercent: 2,
      stagePercent: null,
      current: null,
      total: null,
      transferred: null,
      speed: null,
      detail: line,
    };
  }

  // Enumerating objects: 1234, done.  OR  Enumerating objects: 45% (555/1234)
  const enumPct = /^Enumerating objects:\s*(\d+)%\s*\((\d+)\/(\d+)\)/i.exec(line);
  if (enumPct?.[1] && enumPct[2] && enumPct[3]) {
    const pct = clampPct(Number(enumPct[1]));
    return {
      phase: "counting",
      overallPercent: 2 + Math.round(pct * 0.05),
      stagePercent: pct,
      current: Number(enumPct[2]),
      total: Number(enumPct[3]),
      transferred: null,
      speed: null,
      detail: line,
    };
  }
  const enumCount = /^Enumerating objects:\s*(\d+)/i.exec(line);
  if (enumCount?.[1]) {
    const done = /,\s*done\.?$/i.test(line);
    const count = Number(enumCount[1]);
    return {
      phase: "counting",
      overallPercent: done ? 7 : 4,
      stagePercent: done ? 100 : null,
      current: count,
      total: done ? count : null,
      transferred: null,
      speed: null,
      detail: line,
    };
  }

  const counting = /^Counting objects:\s*(\d+)%\s*\((\d+)\/(\d+)\)/i.exec(line);
  if (counting?.[1] && counting[2] && counting[3]) {
    const pct = clampPct(Number(counting[1]));
    return {
      phase: "counting",
      overallPercent: 7 + Math.round(pct * 0.07),
      stagePercent: pct,
      current: Number(counting[2]),
      total: Number(counting[3]),
      transferred: null,
      speed: null,
      detail: line,
    };
  }

  const compressing = /^Compressing objects:\s*(\d+)%\s*\((\d+)\/(\d+)\)/i.exec(line);
  if (compressing?.[1] && compressing[2] && compressing[3]) {
    const pct = clampPct(Number(compressing[1]));
    return {
      phase: "compressing",
      overallPercent: 14 + Math.round(pct * 0.08),
      stagePercent: pct,
      current: Number(compressing[2]),
      total: Number(compressing[3]),
      transferred: null,
      speed: null,
      detail: line,
    };
  }

  const receiving = /^Receiving objects:\s*(\d+)%\s*\((\d+)\/(\d+)\)/i.exec(line);
  if (receiving?.[1] && receiving[2] && receiving[3]) {
    const pct = clampPct(Number(receiving[1]));
    const { transferred, speed } = parseTransferMetrics(line);
    return {
      phase: "receiving",
      overallPercent: 22 + Math.round(pct * 0.56),
      stagePercent: pct,
      current: Number(receiving[2]),
      total: Number(receiving[3]),
      transferred,
      speed,
      detail: line,
    };
  }

  const resolving = /^Resolving deltas:\s*(\d+)%\s*\((\d+)\/(\d+)\)/i.exec(line);
  if (resolving?.[1] && resolving[2] && resolving[3]) {
    const pct = clampPct(Number(resolving[1]));
    return {
      phase: "resolving",
      overallPercent: 78 + Math.round(pct * 0.12),
      stagePercent: pct,
      current: Number(resolving[2]),
      total: Number(resolving[3]),
      transferred: null,
      speed: null,
      detail: line,
    };
  }

  const checkout = /^(?:Updating files|Checking out files|Filtering content):\s*(\d+)%\s*\((\d+)\/(\d+)\)/i.exec(line);
  if (checkout?.[1] && checkout[2] && checkout[3]) {
    const pct = clampPct(Number(checkout[1]));
    const { transferred, speed } = parseTransferMetrics(line);
    return {
      phase: "checking_out",
      overallPercent: 90 + Math.round(pct * 0.08),
      stagePercent: pct,
      current: Number(checkout[2]),
      total: Number(checkout[3]),
      transferred,
      speed,
      detail: line,
    };
  }

  return null;
}

function isProgressNoiseLine(raw: string): boolean {
  const line = raw.replace(/^remote:\s*/i, "").trim();
  return (
    !line ||
    /^(?:Cloning into|Enumerating objects|Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files|Checking out files|Filtering content|Total \d+)/i.test(
      line,
    )
  );
}

/** Extracts concise, credential-redacted error lines from git clone stderr (dropping progress noise). */
export function summarizeGitCloneStderr(stderrLines: readonly string[]): string {
  const meaningful: string[] = [];
  const seen = new Set<string>();
  for (const raw of stderrLines) {
    const cleaned = redactGitUrlCredentials(stripAnsi(raw)).trim();
    if (!cleaned || isProgressNoiseLine(cleaned)) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    meaningful.push(cleaned);
  }
  const preferred = meaningful.filter((l) => /^(?:fatal|error):/i.test(l));
  const picked = (preferred.length > 0 ? preferred : meaningful).slice(-3);
  return picked.join(" · ").slice(0, 600);
}

export interface ClassifiedGitCloneFailure {
  code: string;
  message: string;
  stderr: string;
  isAuthFailure: boolean;
  isBranchNotFound: boolean;
}

export function classifyGitCloneFailure(
  stderrLines: readonly string[],
  reason: "error" | "stall_timeout" | "total_timeout" | "cancelled",
  fallbackError?: string,
): ClassifiedGitCloneFailure {
  const summary = summarizeGitCloneStderr(stderrLines) || redactGitUrlCredentials(fallbackError ?? "").trim();
  if (reason === "cancelled") {
    return {
      code: "git_clone_cancelled",
      message: "Clone cancelled",
      stderr: summary,
      isAuthFailure: false,
      isBranchNotFound: false,
    };
  }
  if (reason === "stall_timeout") {
    return {
      code: "git_clone_timeout",
      message: "Clone stalled with no response from the remote server. Check your network connection and retry.",
      stderr: summary,
      isAuthFailure: false,
      isBranchNotFound: false,
    };
  }
  if (reason === "total_timeout") {
    return {
      code: "git_clone_timeout",
      message: "Clone exceeded the maximum allowed duration. Try shallow cloning with depth 1.",
      stderr: summary,
      isAuthFailure: false,
      isBranchNotFound: false,
    };
  }

  const isBranchNotFound =
    /Remote branch .+ not found in upstream/i.test(summary) ||
    /Couldn't find remote ref\b/i.test(summary) ||
    /did not match any file\(s\) known to git/i.test(summary);
  if (isBranchNotFound) {
    return {
      code: "git_clone_branch_not_found",
      message: `Remote branch not found: ${summary}`,
      stderr: summary,
      isAuthFailure: false,
      isBranchNotFound: true,
    };
  }

  const isExplicitAuth =
    /terminal prompts disabled/i.test(summary) ||
    /could not read Username/i.test(summary) ||
    /Authentication failed/i.test(summary) ||
    /Permission denied \(publickey\)/i.test(summary) ||
    /Host key verification failed/i.test(summary) ||
    /Invalid username or (?:password|token)/i.test(summary) ||
    /returned error:\s*(?:401|403)\b/i.test(summary);
  if (isExplicitAuth) {
    return {
      code: "git_clone_auth_failed",
      message: `Authentication failed while cloning: ${summary}`,
      stderr: summary,
      isAuthFailure: true,
      isBranchNotFound: false,
    };
  }

  const isRepoNotFound =
    /Repository not found/i.test(summary) ||
    /repository\s+['"]?[^'"]+['"]?\s+not found/i.test(summary) ||
    /does not appear to be a git repository/i.test(summary) ||
    /returned error:\s*404\b/i.test(summary);
  if (isRepoNotFound) {
    return {
      code: "git_clone_repo_not_found",
      message: `Repository not found or inaccessible: ${summary}`,
      stderr: summary,
      // GitHub returns "Repository not found" or "repository '...' not found" for private repos when unauthenticated.
      isAuthFailure: /repository(?:\s+['"]?[^'"]+['"]?)?\s+not found/i.test(summary),
      isBranchNotFound: false,
    };
  }

  const isNetwork =
    /Could not resolve host/i.test(summary) ||
    /Failed to connect/i.test(summary) ||
    /Connection timed out/i.test(summary) ||
    /Connection reset/i.test(summary) ||
    /early EOF/i.test(summary) ||
    /RPC failed/i.test(summary) ||
    /SSL|TLS|certificate/i.test(summary);
  if (isNetwork) {
    return {
      code: "git_clone_network_failed",
      message: `Network error while cloning: ${summary}`,
      stderr: summary,
      isAuthFailure: false,
      isBranchNotFound: false,
    };
  }

  return {
    code: "git_clone_failed",
    message: summary ? `Failed to clone repository: ${summary}` : "Failed to clone repository",
    stderr: summary,
    isAuthFailure: false,
    isBranchNotFound: false,
  };
}

export class GitCloneError extends Error {
  readonly code: string;
  readonly stderr: string;
  readonly isAuthFailure: boolean;
  readonly isBranchNotFound: boolean;

  constructor(info: ClassifiedGitCloneFailure) {
    super(info.message);
    this.name = "GitCloneError";
    this.code = info.code;
    this.stderr = info.stderr;
    this.isAuthFailure = info.isAuthFailure;
    this.isBranchNotFound = info.isBranchNotFound;
  }
}

function makeTreeWritableSafe(dirPath: string): void {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      try {
        chmodSync(dirPath, 0o700);
      } catch {
        // ignore chmod failures on read-only mounts
      }
      for (const entry of readdirSync(dirPath)) {
        makeTreeWritableSafe(join(dirPath, entry));
      }
    } else {
      try {
        chmodSync(dirPath, 0o600);
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore missing paths during cleanup
  }
}

function cleanupPartialDir(targetPath: string): void {
  if (!existsSync(targetPath)) return;
  try {
    rmSync(targetPath, { recursive: true, force: true, maxRetries: 2, retryDelay: 40 });
  } catch {
    try {
      makeTreeWritableSafe(targetPath);
      rmSync(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 60 });
    } catch {
      // best-effort cleanup
    }
  }
}

function isUnauthenticatedGitHubHttpsUrl(url: string): boolean {
  return /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+/i.test(url.trim());
}

export interface GitCloneRunOptions {
  url: string;
  targetPath: string;
  branch?: string | undefined;
  depth?: number | undefined;
  /** Extra git flags placed BEFORE `clone`, e.g. `["-c", "core.hooksPath=/dev/null"]`. */
  gitPrefixArgs?: readonly string[] | undefined;
  /** Optional base environment (resolved with managed runtimes). */
  env?: NodeJS.ProcessEnv | undefined;
  /** External cancellation signal. */
  signal?: AbortSignal | undefined;
  /** Stall watchdog: abort if git emits zero output for this duration (default 120s). */
  stallTimeoutMs?: number | undefined;
  /** Hard total ceiling regardless of activity (default 20 min). */
  maxTotalTimeoutMs?: number | undefined;
  /** When true, clean `targetPath` on failure/cancel even if the caller pre-created an empty temp dir. */
  cleanTargetOnFailure?: boolean | undefined;
  /** When true and `branch` was specified, retry default branch ONLY on `git_clone_branch_not_found`. */
  fallbackToDefaultBranchOnMissingRef?: boolean | undefined;
  /** Optional callback returning true when `gh` CLI is authenticated for HTTPS GitHub auth fallback. */
  isGhAuthenticated?: (() => Promise<boolean>) | undefined;
  /** Structured progress callback. */
  onProgress?: ((progress: ParsedGitCloneProgress) => void) | undefined;
}

interface SingleAttemptResult {
  ok: boolean;
  failure?: ClassifiedGitCloneFailure;
}

async function runSingleGitCloneAttempt(options: {
  cwd: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal | undefined;
  stallTimeoutMs: number;
  maxTotalTimeoutMs: number;
  onProgress?: ((progress: ParsedGitCloneProgress) => void) | undefined;
}): Promise<SingleAttemptResult> {
  const { cwd, args, env, signal, stallTimeoutMs, maxTotalTimeoutMs, onProgress } = options;
  if (signal?.aborted) {
    return {
      ok: false,
      failure: classifyGitCloneFailure([], "cancelled"),
    };
  }

  return new Promise<SingleAttemptResult>((resolveAttempt) => {
    const child = spawn("git", args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stderrLines: string[] = [];
    let stderrBuf = "";
    let settled = false;
    let termReason: "error" | "stall_timeout" | "total_timeout" | "cancelled" = "error";
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let totalTimer: ReturnType<typeof setTimeout> | null = null;
    let maxOverallPct = 0;

    const recordLine = (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) return;
      if (stderrLines.length >= MAX_CAPTURED_STDERR_LINES) {
        stderrLines.shift();
      }
      stderrLines.push(trimmed);
      const parsed = parseGitCloneProgressLine(trimmed);
      if (parsed && onProgress) {
        const monotonicOverall =
          parsed.overallPercent !== null ? Math.max(maxOverallPct, parsed.overallPercent) : maxOverallPct || null;
        if (monotonicOverall !== null && monotonicOverall > maxOverallPct) {
          maxOverallPct = monotonicOverall;
        }
        onProgress({ ...parsed, overallPercent: monotonicOverall });
      }
    };

    const killChild = (reason: "stall_timeout" | "total_timeout" | "cancelled") => {
      if (settled) return;
      termReason = reason;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore if already exited
      }
      if (!killEscalationTimer) {
        killEscalationTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 2_000);
        killEscalationTimer.unref?.();
      }
    };

    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (stallTimeoutMs > 0 && Number.isFinite(stallTimeoutMs)) {
        stallTimer = setTimeout(() => killChild("stall_timeout"), stallTimeoutMs);
        stallTimer.unref?.();
      }
    };

    resetStallTimer();
    if (maxTotalTimeoutMs > 0 && Number.isFinite(maxTotalTimeoutMs)) {
      totalTimer = setTimeout(() => killChild("total_timeout"), maxTotalTimeoutMs);
      totalTimer.unref?.();
    }

    const onAbort = () => killChild("cancelled");
    signal?.addEventListener("abort", onAbort, { once: true });

    const cleanupTimers = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (totalTimer) clearTimeout(totalTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (result: SingleAttemptResult) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolveAttempt(result);
    };

    child.stdout?.on("data", () => {
      resetStallTimer();
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      resetStallTimer();
      stderrBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const parts = stderrBuf.split(/[\r\n]+/);
      stderrBuf = parts.pop() ?? "";
      for (const part of parts) {
        recordLine(part);
      }
    });

    child.on("error", (err) => {
      if (stderrBuf) recordLine(stderrBuf);
      stderrBuf = "";
      finish({
        ok: false,
        failure: classifyGitCloneFailure(stderrLines, termReason, err.message),
      });
    });

    child.on("close", (code) => {
      if (stderrBuf) recordLine(stderrBuf);
      stderrBuf = "";
      if (code === 0 && termReason === "error" && !signal?.aborted) {
        finish({ ok: true });
        return;
      }
      const effectiveReason = signal?.aborted ? "cancelled" : termReason;
      finish({
        ok: false,
        failure: classifyGitCloneFailure(
          stderrLines,
          effectiveReason,
          code !== null ? `git exited with code ${code}` : undefined,
        ),
      });
    });
  });
}

/**
 * Executes `git clone --progress` with streaming progress events, stall-aware watchdogs,
 * cancellation, guaranteed partial-directory cleanup, and optional GitHub CLI auth / branch fallback.
 */
export async function runGitClone(options: GitCloneRunOptions): Promise<void> {
  const normalizedUrl = options.url.trim();
  if (!normalizedUrl || normalizedUrl.startsWith("-") || /[\r\n\0]/.test(normalizedUrl)) {
    throw new GitCloneError({
      code: "invalid",
      message: "Provide a valid Git repository URL",
      stderr: "",
      isAuthFailure: false,
      isBranchNotFound: false,
    });
  }

  const absTarget = resolve(options.targetPath);
  const existedBefore = existsSync(absTarget);
  mkdirSync(dirname(absTarget), { recursive: true });

  const env = buildCloneGitEnv(options.env);
  const stallTimeoutMs = options.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
  const maxTotalTimeoutMs = options.maxTotalTimeoutMs ?? DEFAULT_MAX_TOTAL_TIMEOUT_MS;
  const prefixArgs = options.gitPrefixArgs ? [...options.gitPrefixArgs] : [];

  const buildArgs = (opts: { branch?: string | undefined; ghAuthHelper?: boolean }): string[] => {
    const args: string[] = [...prefixArgs];
    if (opts.ghAuthHelper) {
      args.push(
        "-c",
        "credential.https://github.com.helper=",
        "-c",
        "credential.https://github.com.helper=!gh auth git-credential",
      );
    }
    args.push("clone", "--progress");
    if (opts.branch) args.push("-b", opts.branch);
    if (options.depth && options.depth > 0) args.push("--depth", String(options.depth));
    args.push("--", normalizedUrl, absTarget);
    return args;
  };

  const cleanupForRetry = () => {
    cleanupPartialDir(absTarget);
    if (existedBefore) {
      mkdirSync(absTarget, { recursive: true });
    }
  };

  const cleanupOnFinalFailure = () => {
    if (!existedBefore || options.cleanTargetOnFailure) {
      cleanupPartialDir(absTarget);
    }
  };

  let attempt = await runSingleGitCloneAttempt({
    cwd: dirname(absTarget),
    args: buildArgs({ branch: options.branch }),
    env,
    signal: options.signal,
    stallTimeoutMs,
    maxTotalTimeoutMs,
    onProgress: options.onProgress,
  });

  if (attempt.ok) return;

  // Automatic fallback 1: GitHub HTTPS auth via authenticated `gh` CLI when default credentials fail.
  if (
    attempt.failure?.isAuthFailure &&
    !options.signal?.aborted &&
    isUnauthenticatedGitHubHttpsUrl(normalizedUrl) &&
    options.isGhAuthenticated &&
    (await options.isGhAuthenticated().catch(() => false))
  ) {
    cleanupForRetry();
    options.onProgress?.({
      phase: "connecting",
      overallPercent: 3,
      stagePercent: null,
      current: null,
      total: null,
      transferred: null,
      speed: null,
      detail: "Retrying with GitHub CLI authentication…",
    });
    attempt = await runSingleGitCloneAttempt({
      cwd: dirname(absTarget),
      args: buildArgs({ branch: options.branch, ghAuthHelper: true }),
      env,
      signal: options.signal,
      stallTimeoutMs,
      maxTotalTimeoutMs,
      onProgress: options.onProgress,
    });
    if (attempt.ok) return;
  }

  // Automatic fallback 2 (library skills/plugins): retry repository default branch ONLY when explicit ref wasn't found.
  if (
    attempt.failure?.isBranchNotFound &&
    options.fallbackToDefaultBranchOnMissingRef &&
    options.branch &&
    !options.signal?.aborted
  ) {
    cleanupForRetry();
    options.onProgress?.({
      phase: "connecting",
      overallPercent: 3,
      stagePercent: null,
      current: null,
      total: null,
      transferred: null,
      speed: null,
      detail: "Retrying with repository default branch…",
    });
    const useGh =
      isUnauthenticatedGitHubHttpsUrl(normalizedUrl) &&
      options.isGhAuthenticated &&
      (await options.isGhAuthenticated().catch(() => false));
    attempt = await runSingleGitCloneAttempt({
      cwd: dirname(absTarget),
      args: buildArgs({ branch: undefined, ghAuthHelper: Boolean(useGh) }),
      env,
      signal: options.signal,
      stallTimeoutMs,
      maxTotalTimeoutMs,
      onProgress: options.onProgress,
    });
    if (attempt.ok) return;
  }

  cleanupOnFinalFailure();
  throw new GitCloneError(
    attempt.failure ?? {
      code: "git_clone_failed",
      message: "Failed to clone repository",
      stderr: "",
      isAuthFailure: false,
      isBranchNotFound: false,
    },
  );
}

export interface GitCloneOperationHandle {
  readonly operationId: string;
  readonly signal: AbortSignal;
  update(patch: Partial<Omit<GitCloneProgressEvent, "type" | "operationId" | "scope" | "startedAt">>): void;
  fromParsed(parsed: ParsedGitCloneProgress): void;
  complete(extra?: { workspaceId?: string | null; projectId?: string | null; targetPath?: string | null }): void;
  fail(error: string, cancelled?: boolean): void;
  dispose(): void;
}

interface ActiveCloneRecord {
  controller: AbortController;
  commandId?: string | undefined;
  latest: GitCloneProgressEvent;
  lastEmitAt: number;
  cleanupExternalAbort?: (() => void) | undefined;
}

/**
 * Host-wide tracker for active & recently finished Git clone operations.
 * Emits throttled ephemeral `git.clone.progress` SSE events and supports cancellation by `operationId` or `commandId`.
 */
export class GitCloneTracker {
  private readonly emit: (ev: GitCloneProgressEvent) => void;
  private readonly now: () => number;
  private readonly active = new Map<string, ActiveCloneRecord>();
  private readonly recent = new Map<string, GitCloneProgressEvent>();

  constructor(options: { emit: (ev: GitCloneProgressEvent) => void; now?: (() => number) | undefined }) {
    this.emit = options.emit;
    this.now = options.now ?? Date.now;
  }

  private pruneRecent(): void {
    const cutoff = this.now() - RECENT_RETENTION_MS;
    for (const [id, ev] of this.recent) {
      if (ev.updatedAt < cutoff) this.recent.delete(id);
    }
    while (this.recent.size > MAX_RECENT_ENTRIES) {
      const oldest = this.recent.keys().next().value;
      if (oldest === undefined) break;
      this.recent.delete(oldest);
    }
  }

  begin(input: {
    operationId: string;
    commandId?: string | undefined;
    scope: GitCloneScope;
    label: string;
    targetPath?: string | null | undefined;
    externalSignal?: AbortSignal | undefined;
  }): GitCloneOperationHandle {
    const now = this.now();
    const controller = new AbortController();
    let cleanupExternalAbort: (() => void) | undefined;
    if (input.externalSignal) {
      if (input.externalSignal.aborted) {
        controller.abort(input.externalSignal.reason);
      } else {
        const onExtAbort = () => controller.abort(input.externalSignal?.reason);
        input.externalSignal.addEventListener("abort", onExtAbort, { once: true });
        cleanupExternalAbort = () => input.externalSignal?.removeEventListener("abort", onExtAbort);
      }
    }

    const normalized = normalizeGitCloneInput(input.label);
    const safeLabel = normalized.slug ?? normalized.displayUrl ?? redactGitUrlCredentials(input.label);

    const initial: GitCloneProgressEvent = {
      type: "git.clone.progress",
      operationId: input.operationId,
      ...(input.commandId ? { commandId: input.commandId } : {}),
      scope: input.scope,
      label: safeLabel,
      targetPath: input.targetPath ?? null,
      phase: "preparing",
      percent: 0,
      stagePercent: null,
      current: null,
      total: null,
      transferred: null,
      speed: null,
      detail: null,
      error: null,
      workspaceId: null,
      projectId: null,
      startedAt: now,
      updatedAt: now,
    };

    const record: ActiveCloneRecord = {
      controller,
      commandId: input.commandId,
      latest: initial,
      lastEmitAt: now,
      cleanupExternalAbort,
    };
    this.active.set(input.operationId, record);
    this.recent.delete(input.operationId);
    this.emit(initial);

    let finished = false;
    const emitEvent = (next: GitCloneProgressEvent, force: boolean) => {
      const ts = this.now();
      record.latest = { ...next, updatedAt: ts };
      if (!force && ts - record.lastEmitAt < PROGRESS_THROTTLE_MS) return;
      record.lastEmitAt = ts;
      this.emit(record.latest);
    };

    const finalize = (finalEvent: GitCloneProgressEvent) => {
      if (finished) return;
      finished = true;
      record.cleanupExternalAbort?.();
      record.cleanupExternalAbort = undefined;
      this.active.delete(input.operationId);
      const stamped = { ...finalEvent, updatedAt: this.now() };
      this.recent.set(input.operationId, stamped);
      this.pruneRecent();
      this.emit(stamped);
    };

    return {
      operationId: input.operationId,
      signal: controller.signal,
      update: (patch) => {
        if (finished) return;
        const phaseChanged = patch.phase !== undefined && patch.phase !== record.latest.phase;
        const next: GitCloneProgressEvent = {
          ...record.latest,
          ...patch,
          ...(patch.error !== undefined && patch.error !== null ? { error: redactGitUrlCredentials(patch.error) } : {}),
          ...(patch.detail !== undefined && patch.detail !== null
            ? { detail: redactGitUrlCredentials(patch.detail) }
            : {}),
        };
        emitEvent(next, phaseChanged);
      },
      fromParsed: (parsed) => {
        if (finished) return;
        const phaseChanged = parsed.phase !== record.latest.phase;
        const prevPct = record.latest.percent ?? 0;
        const nextPct =
          parsed.overallPercent !== null ? Math.max(prevPct, parsed.overallPercent) : record.latest.percent;
        const next: GitCloneProgressEvent = {
          ...record.latest,
          phase: parsed.phase,
          percent: nextPct,
          stagePercent: parsed.stagePercent,
          current: parsed.current,
          total: parsed.total,
          transferred: parsed.transferred ?? record.latest.transferred ?? null,
          speed: parsed.speed ?? (parsed.phase === "receiving" ? (record.latest.speed ?? null) : null),
          detail: parsed.detail,
        };
        emitEvent(next, phaseChanged);
      },
      complete: (extra) => {
        finalize({
          ...record.latest,
          phase: "completed",
          percent: 100,
          stagePercent: 100,
          error: null,
          ...(extra?.workspaceId !== undefined ? { workspaceId: extra.workspaceId } : {}),
          ...(extra?.projectId !== undefined ? { projectId: extra.projectId } : {}),
          ...(extra?.targetPath !== undefined ? { targetPath: extra.targetPath } : {}),
        });
      },
      fail: (error, cancelled = false) => {
        finalize({
          ...record.latest,
          phase: cancelled ? "cancelled" : "failed",
          error: redactGitUrlCredentials(error),
        });
      },
      dispose: () => {
        record.cleanupExternalAbort?.();
        record.cleanupExternalAbort = undefined;
        this.active.delete(input.operationId);
      },
    };
  }

  /** Cancels an active clone by `operationId` or `commandId`. Returns true if an active clone was found and signalled. */
  cancel(id: string): boolean {
    if (!id) return false;
    let rec = this.active.get(id);
    if (!rec) {
      for (const candidate of this.active.values()) {
        if (candidate.commandId === id) {
          rec = candidate;
          break;
        }
      }
    }
    if (!rec) return false;
    rec.controller.abort(new Error("Clone cancelled"));
    return true;
  }

  /** Cancels all active clones during Host shutdown. */
  cancelAll(): void {
    for (const rec of this.active.values()) {
      rec.controller.abort(new Error("Host shutting down"));
      rec.cleanupExternalAbort?.();
    }
    this.active.clear();
  }

  /** Lists active and recently completed clone operations (newest first). */
  list(): GitCloneProgressEvent[] {
    this.pruneRecent();
    const out: GitCloneProgressEvent[] = [];
    for (const rec of this.active.values()) out.push(rec.latest);
    for (const ev of this.recent.values()) out.push(ev);
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  }

  get(id: string): GitCloneProgressEvent | null {
    this.pruneRecent();
    const act = this.active.get(id);
    if (act) return act.latest;
    const rec = this.recent.get(id);
    if (rec) return rec;
    for (const candidate of this.active.values()) {
      if (candidate.commandId === id) return candidate.latest;
    }
    for (const candidate of this.recent.values()) {
      if (candidate.commandId === id) return candidate;
    }
    return null;
  }
}
