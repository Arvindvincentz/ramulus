// Native Library Hook runner for the built-in @ramulus/engine executor.
// Executes operator-approved Library hooks (session-start, on-prompt, before-tool, after-tool, turn-end)
// with bounded subprocess timeouts, process-group reaping, and JSON stdin payloads.
import { spawn } from "node:child_process";
import type { LibraryAdoption, LibraryHook, LibraryHookEvent } from "@ramulus/core";

const MAX_HOOK_OUTPUT_BYTES = 32_768;
export const DEFAULT_HOOK_TIMEOUT_SEC = 30;
export const MAX_HOOK_TIMEOUT_SEC = 3_600;

export function resolveHookTimeoutMs(timeoutSec: number | undefined | null): number {
  const raw = typeof timeoutSec === "number" && Number.isFinite(timeoutSec) ? timeoutSec : DEFAULT_HOOK_TIMEOUT_SEC;
  return Math.min(Math.max(raw, 1), MAX_HOOK_TIMEOUT_SEC) * 1_000;
}

const TOOL_MATCHER_ALIASES: Record<string, string[]> = {
  run_command: ["Shell", "Bash", "shell_command", "exec_command", "run_command"],
  run_python: ["Shell", "Python", "run_python"],
  read_file: ["Read", "read_file"],
  read_image: ["Read", "read_image"],
  read_attachment_section: ["Read", "read_attachment_section"],
  write_file: ["Write", "write_file"],
  edit_file: ["Edit", "edit_file"],
  delete_file: ["Delete", "Write", "delete_file"],
  move_file: ["Move", "Write", "Edit", "move_file"],
  list_files: ["List", "Glob", "list_files"],
  glob_files: ["Glob", "glob_files"],
  grep_search: ["Grep", "Search", "grep_search"],
  web_search: ["WebSearch", "Fetch", "web_search"],
  fetch_url: ["WebFetch", "Fetch", "fetch_url"],
  generate_image: ["Write", "generate_image"],
  spawn_subagent: ["Agent", "Task", "spawn_subagent"],
  ask_user: ["AskUserQuestion", "ask_user"],
  update_plan: ["TodoWrite", "update_plan"],
};

export function hookMatchesTool(matcher: string, toolName: string): boolean {
  const trimmed = matcher.trim();
  if (!trimmed || trimmed === "*") return true;
  const aliases = new Set<string>([toolName, ...(TOOL_MATCHER_ALIASES[toolName] ?? [])]);
  const tokens = trimmed
    .split(/[,|]/)
    .map((t) => t.trim())
    .filter(Boolean);
  for (const tok of tokens) {
    if (tok === "*" || aliases.has(tok)) return true;
    // Allow prefix match for MCP server matchers like "mcp__github"
    if (toolName.startsWith(`${tok}__`)) return true;
  }
  return false;
}

export function hookMatchesSessionStart(matcher: string, sessionSource: string): boolean {
  const trimmed = matcher.trim();
  if (!trimmed || trimmed === "*") return true;
  const normalizedSource = sessionSource.trim().toLowerCase();
  if (!normalizedSource) return false;
  const tokens = trimmed
    .split(/[,|]/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  for (const tok of tokens) {
    if (tok === "*" || tok === normalizedSource) return true;
  }
  return false;
}

export interface EngineHookRunResult {
  blocked: boolean;
  blockReason: string | null;
  contextNotes: string[];
}

interface SingleHookExecResult {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

function execSingleHook(
  hook: LibraryHook,
  payload: Record<string, unknown>,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<SingleHookExecResult> {
  const timeoutMs = resolveHookTimeoutMs(hook.timeout);
  const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
  const args = process.platform === "win32" ? ["/d", "/s", "/c", hook.command] : ["-c", hook.command];

  return new Promise<SingleHookExecResult>((resolve) => {
    if (signal?.aborted) {
      resolve({ exitCode: null, timedOut: false, stdout: "", stderr: "Aborted" });
      return;
    }

    const child = spawn(shell, args, {
      cwd,
      env: { ...env, RAMULUS_HOOK_EVENT: hook.event },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    let stdout = "";
    let stdoutBytes = 0;
    let stderr = "";
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;

    const appendStdout = (d: Buffer) => {
      if (stdoutBytes >= MAX_HOOK_OUTPUT_BYTES) return;
      const remaining = MAX_HOOK_OUTPUT_BYTES - stdoutBytes;
      const slice = d.length > remaining ? d.subarray(0, remaining) : d;
      stdoutBytes += slice.length;
      stdout = (stdout + slice.toString("utf8")).slice(0, MAX_HOOK_OUTPUT_BYTES);
    };
    const appendStderr = (d: Buffer) => {
      if (stderrBytes >= MAX_HOOK_OUTPUT_BYTES) return;
      const remaining = MAX_HOOK_OUTPUT_BYTES - stderrBytes;
      const slice = d.length > remaining ? d.subarray(0, remaining) : d;
      stderrBytes += slice.length;
      stderr = (stderr + slice.toString("utf8")).slice(0, MAX_HOOK_OUTPUT_BYTES);
    };

    child.stdout.on("data", appendStdout);
    child.stderr.on("data", appendStderr);
    child.stdin.on("error", () => {});

    const killGroup = (sig: NodeJS.Signals) => {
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

    const onAbort = () => {
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 800).unref();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), 1_000).unref();
    }, timeoutMs);
    timer.unref();

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, timedOut, stdout, stderr });
    };

    child.once("error", (err) => {
      appendStderr(Buffer.from(err.message));
      finish(null);
    });
    child.once("close", (code) => finish(code));

    child.stdin.end(`${JSON.stringify(payload)}\n`);
  });
}

function parseHookDirective(
  res: SingleHookExecResult,
  hookName: string,
): { blocked: boolean; reason: string | null; note: string | null } {
  const stdoutTrim = res.stdout.trim();
  const stderrTrim = res.stderr.trim();

  // Exit code 2 is the standard Claude/Codex/Ramulus blocking convention.
  if (res.exitCode === 2) {
    return {
      blocked: true,
      reason: stderrTrim || stdoutTrim || `Blocked by Library Hook "${hookName}".`,
      note: null,
    };
  }

  if (stdoutTrim.startsWith("{")) {
    try {
      const parsed = JSON.parse(stdoutTrim) as Record<string, unknown>;
      const decision = typeof parsed.decision === "string" ? parsed.decision.toLowerCase() : "";
      if (decision === "block" || decision === "deny" || parsed.continue === false) {
        const reason =
          (typeof parsed.reason === "string" && parsed.reason.trim()) ||
          (typeof parsed.stopReason === "string" && parsed.stopReason.trim()) ||
          `Blocked by Library Hook "${hookName}".`;
        return { blocked: true, reason, note: null };
      }
      const extraContext =
        (typeof parsed.additionalContext === "string" && parsed.additionalContext.trim()) ||
        (typeof parsed.systemMessage === "string" && parsed.systemMessage.trim()) ||
        null;
      return { blocked: false, reason: null, note: extraContext };
    } catch {
      // Plain text stdout below
    }
  }

  if (res.exitCode === 0 && stdoutTrim) {
    return { blocked: false, reason: null, note: stdoutTrim.slice(0, 4_000) };
  }
  return { blocked: false, reason: null, note: null };
}

export class EngineHookRunner {
  readonly #hooks: LibraryAdoption["hooks"];
  readonly #cwd: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #sessionId: string;

  constructor(hooks: LibraryAdoption["hooks"] | undefined, cwd: string, env: NodeJS.ProcessEnv, sessionId: string) {
    this.#hooks = hooks ?? [];
    this.#cwd = cwd;
    this.#env = env;
    this.#sessionId = sessionId;
  }

  hasEvent(event: LibraryHookEvent): boolean {
    return this.#hooks.some((entry) => entry.hook.event === event);
  }

  async run(
    event: LibraryHookEvent,
    extraPayload: Record<string, unknown>,
    opts?: { toolName?: string; sessionStartSource?: string; signal?: AbortSignal },
  ): Promise<EngineHookRunResult> {
    const sessionStartSource =
      opts?.sessionStartSource ??
      (typeof extraPayload.session_start_source === "string"
        ? extraPayload.session_start_source
        : typeof extraPayload.source === "string" && extraPayload.source !== "ramulus"
          ? extraPayload.source
          : undefined);
    const matching = this.#hooks.filter(({ hook }) => {
      if (hook.event !== event) return false;
      if (opts?.toolName && (event === "before-tool" || event === "after-tool")) {
        return hookMatchesTool(hook.matcher, opts.toolName);
      }
      if (event === "session-start") {
        return hookMatchesSessionStart(hook.matcher, sessionStartSource ?? "startup");
      }
      return true;
    });
    if (matching.length === 0) {
      return { blocked: false, blockReason: null, contextNotes: [] };
    }

    const contextNotes: string[] = [];
    for (const { hook } of matching) {
      if (opts?.signal?.aborted) break;
      const payload: Record<string, unknown> = {
        source: "ramulus",
        event,
        cwd: this.#cwd,
        session_id: this.#sessionId,
        timestamp: new Date().toISOString(),
        ...extraPayload,
      };
      const res = await execSingleHook(hook, payload, this.#cwd, this.#env, opts?.signal);
      const directive = parseHookDirective(res, hook.name);
      if (directive.blocked) {
        return { blocked: true, blockReason: directive.reason, contextNotes };
      }
      if (directive.note) {
        contextNotes.push(`[Hook ${hook.name}] ${directive.note}`);
      }
    }
    return { blocked: false, blockReason: null, contextNotes };
  }
}
