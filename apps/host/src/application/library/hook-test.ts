// Operator-only Dry-run tester for Library Hooks: runs the Hook command with a synthetic event payload
// in a bounded subprocess and returns exitCode, timedOut, durationMs, stdout, stderr.
import { spawn } from "node:child_process";
import type { HookTestResult, LibraryHook } from "@ramulus/core";
import { stripHostInternalChildEnv } from "../../util/child-env.ts";

const MAX_OUTPUT_BYTES = 32_768;

function buildSampleHookPayload(hook: LibraryHook, cwd: string): Record<string, unknown> {
  const base = {
    source: "ramulus-dry-run",
    event: hook.event,
    cwd,
    timestamp: new Date().toISOString(),
  };
  switch (hook.event) {
    case "before-tool":
      return {
        ...base,
        tool_name: hook.matcher.split(/[,|]/)[0]?.trim() || "Shell",
        tool_input: { command: "echo hello" },
      };
    case "after-tool":
      return {
        ...base,
        tool_name: hook.matcher.split(/[,|]/)[0]?.trim() || "Edit",
        tool_input: { path: "README.md" },
        tool_response: { ok: true },
      };
    case "on-prompt":
      return { ...base, prompt: "Sample user prompt for dry-run verification" };
    case "turn-end":
      return { ...base, status: "completed", stop_hook_active: false };
    case "session-start":
      return { ...base, session_id: "dry-run-session", source: hook.matcher.split(/[,|]/)[0]?.trim() || "startup" };
    case "codex:PermissionRequest":
      return { ...base, tool_name: hook.matcher.split(/[,|]/)[0]?.trim() || "Bash", command: "ls -la" };
    case "codex:PostToolUseFailure":
    case "claude:PostToolUseFailure":
      return {
        ...base,
        tool_name: hook.matcher.split(/[,|]/)[0]?.trim() || "Bash",
        error: "Command exited with code 1",
      };
    case "claude:PreCompact":
      return { ...base, trigger: "auto" };
    case "claude:Notification":
      return { ...base, message: "Sample notification", notification_type: hook.matcher || "idle_prompt" };
    case "claude:SubagentStart":
    case "claude:SubagentStop":
      return { ...base, subagent_name: "reviewer" };
    case "agy:PostInvocation":
      return { ...base, status: "completed" };
  }
}

export async function runHookDryRun(
  hook: LibraryHook,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HookTestResult> {
  const samplePayload = buildSampleHookPayload(hook, cwd);
  const timeoutMs = Math.min(Math.max(hook.timeout, 1), 30) * 1000;
  const startedAt = Date.now();

  const shell = process.platform === "win32" ? "cmd.exe" : "/bin/sh";
  const args = process.platform === "win32" ? ["/d", "/s", "/c", hook.command] : ["-c", hook.command];

  return new Promise<HookTestResult>((resolve) => {
    const child = spawn(shell, args, {
      cwd,
      env: { ...stripHostInternalChildEnv(env), RAMULUS_HOOK_DRY_RUN: "1" },
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const append = (cur: string, chunk: Buffer) => {
      if (Buffer.byteLength(cur, "utf8") >= MAX_OUTPUT_BYTES) return cur;
      return (cur + chunk.toString("utf8")).slice(0, MAX_OUTPUT_BYTES);
    };

    child.stdout.on("data", (d: Buffer) => {
      stdout = append(stdout, d);
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr = append(stderr, d);
    });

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
      resolve({
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
        samplePayload,
      });
    };

    child.once("error", (err) => {
      stderr = append(stderr, Buffer.from(err.message));
      finish(null);
    });
    child.stdin.on("error", () => {
      // Ignore EPIPE when the hook command exits before consuming stdin.
    });
    child.once("close", (code) => finish(code));

    child.stdin.end(`${JSON.stringify(samplePayload)}\n`);
  });
}
