// The `ramulus computer` CLI family routes exclusively through @ramulus/client.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputerActResult, ComputerInspectResult } from "@ramulus/client";
import { CommandOutcomeUnknownError, HostRequestError } from "@ramulus/client/errors";
import type { HostClient } from "@ramulus/client/host-client";
import {
  ComputerHandoffKind,
  ComputerInputAction,
  type ComputerModifierKey,
  type ComputerPointerButton,
  ComputerRecordingOptions,
  type ComputerSession,
} from "@ramulus/core";
import { z } from "zod";
import {
  flagBool,
  flagInt,
  flagStr,
  type ParsedArgs,
  parseDurationMs,
  readJsonInput,
  readPayloadText,
  readTextOption,
} from "../framework/args.ts";
import { isAgentMode, resolveSingleTarget, waitUntilHostEvent } from "../framework/client.ts";
import {
  CliError,
  EXIT_AUTH,
  EXIT_CONFLICT,
  EXIT_ERROR,
  EXIT_NOT_FOUND,
  EXIT_UNKNOWN,
  EXIT_USAGE,
} from "../framework/envelope.ts";
import type { CommandRegistry, FlagDoc } from "../framework/registry.ts";
import { cliLocale, cliText } from "../i18n.ts";

const INPUT_LEASE_FLAG: FlagDoc = {
  name: "lease-id",
  type: "string",
  description: "Current input lease from computer control take (required for operators)",
};

function nextActionHint(nextAction: Record<string, unknown> | string | undefined): string | null {
  if (typeof nextAction === "string") return nextAction;
  if (nextAction && typeof nextAction.command === "string") return `Run \`${nextAction.command}\`.`;
  return null;
}

const COMPUTER_SENSITIVE_OR_AUTH_CODES = new Set([
  "forbidden",
  "unauthorized",
  "human_only",
  "agent_mode_pinned",
  "sensitive_block",
  "sensitive_app_blocked",
  "password_field_blocked",
  "scope_denied",
  "capability_denied",
]);

function mapComputerError(err: unknown): never {
  if (err instanceof CliError) throw err;
  if (err instanceof CommandOutcomeUnknownError) {
    throw new CliError({
      exitCode: EXIT_UNKNOWN,
      code: "outcome_unknown",
      message: err.message,
      commandId: err.commandId,
      hint: "Re-run `ramulus computer inspect` to verify actual UI state before retrying.",
    });
  }
  if (err instanceof HostRequestError) {
    const extra = {
      ...(err.detail ? { detail: err.detail } : {}),
      ...(err.nextAction ? { nextAction: err.nextAction } : {}),
    };
    const autoHint = nextActionHint(err.nextAction);
    if (err.code === "input_unknown" || err.code === "outcome_unknown") {
      throw new CliError({
        exitCode: EXIT_UNKNOWN,
        code: err.code,
        message: err.message,
        hint: autoHint ?? "Input lease was revoked due to unknown outcome. Re-inspect target before retrying.",
        ...extra,
      });
    }
    if (err.code === "stale_epoch" || err.code === "stale_geometry_epoch") {
      throw new CliError({
        exitCode: EXIT_CONFLICT,
        code: err.code,
        message: err.message,
        retryable: true,
        hint: autoHint ?? "Target geometry changed. Run `ramulus computer inspect <session> --json` and retry.",
        ...extra,
      });
    }
    if (err.code === "lease_inactive" && err.status === 409) {
      throw new CliError({
        exitCode: EXIT_CONFLICT,
        code: err.code,
        message: err.message,
        hint: autoHint ?? "Acquire a current input lease with `ramulus computer control take <target> --json`.",
        ...extra,
      });
    }
    if (
      err.status === 408 ||
      err.status === 504 ||
      err.code === "wait_timeout" ||
      err.code === "handoff_timeout" ||
      err.code === "timeout"
    ) {
      throw new CliError({
        exitCode: EXIT_CONFLICT,
        code: err.code,
        message: err.message,
        retryable: true,
        hint: autoHint,
        ...extra,
      });
    }
    if (
      err.status === 401 ||
      err.status === 403 ||
      COMPUTER_SENSITIVE_OR_AUTH_CODES.has(err.code) ||
      err.code.includes("forbidden") ||
      err.code.includes("sensitive") ||
      err.code.includes("password")
    ) {
      throw new CliError({
        exitCode: EXIT_AUTH,
        code: err.code,
        message: err.message,
        hint:
          autoHint ??
          (err.code.includes("sensitive") || err.code.includes("password")
            ? "Use `ramulus computer handoff` to request human assistance on sensitive prompts."
            : null),
        ...extra,
      });
    }
    if (
      err.status === 404 ||
      err.code === "not_found" ||
      err.code.endsWith("_not_found") ||
      err.code === "target_lost"
    ) {
      throw new CliError({
        exitCode: EXIT_NOT_FOUND,
        code: err.code,
        message: err.message,
        hint:
          autoHint ??
          (err.code === "target_lost"
            ? "Target window or display vanished. Run `ramulus computer targets --json` to re-discover."
            : null),
        ...extra,
      });
    }
    if (err.status === 400 || err.code === "invalid_input" || err.code === "invalid_argument") {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: err.code,
        message: err.message,
        hint: autoHint,
        ...extra,
      });
    }
    throw new CliError({
      exitCode: err.status === 409 ? EXIT_CONFLICT : EXIT_ERROR,
      code: err.code,
      message: err.message,
      retryable: err.status >= 500 || err.status === 429,
      hint: autoHint,
      ...extra,
    });
  }
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    throw new CliError({
      exitCode: EXIT_CONFLICT,
      code: "timeout",
      message: err.message || "Computer operation timed out",
      retryable: true,
    });
  }
  throw err;
}

async function resolveComputerTarget(parsed: ParsedArgs, env: NodeJS.ProcessEnv) {
  if (isAgentMode(env)) {
    const requestedHost = flagStr(parsed, "host");
    if ((requestedHost && requestedHost !== "local") || flagStr(parsed, "hosts") || flagBool(parsed, "all-hosts")) {
      throw new CliError({
        exitCode: EXIT_AUTH,
        code: "agent_mode_pinned",
        message: "Pinned Agent Mode (RAMULUS_AGENT_TOKEN) forbids switching Host targets (--host/--hosts/--all-hosts).",
        hint: "Use cross-Host delegation via your local Host (`ramulus agent delegate --target-host <peerHostId>`) if granted.",
      });
    }
  }
  return resolveSingleTarget(parsed, env);
}

async function runComputer<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    return mapComputerError(err);
  }
}

function needTargetArg(parsed: ParsedArgs, args: readonly string[], usage: string): string {
  const id = args[0] ?? flagStr(parsed, "session", "target", "id");
  if (!id) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "missing_argument",
      message: `Usage: ${usage}`,
    });
  }
  return id;
}

function flagFloat(parsed: ParsedArgs, name: string): number | undefined {
  const raw = flagStr(parsed, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_flag",
      message: `--${name} must be a finite number`,
    });
  }
  return n;
}

function parseNormCoord(parsed: ParsedArgs, name: string): number {
  const v = flagFloat(parsed, name);
  if (v === undefined || v < 0 || v > 1) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_coord",
      message: `--${name} must be a normalized coordinate in [0, 1]`,
    });
  }
  return v;
}

function parseModifiers(parsed: ParsedArgs): ComputerModifierKey[] | undefined {
  const raw = flagStr(parsed, "modifiers");
  if (!raw) return undefined;
  const valid = new Set<ComputerModifierKey>(["meta", "ctrl", "alt", "shift"]);
  const list = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const m of list) {
    if (!valid.has(m as ComputerModifierKey)) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_modifier",
        message: `Invalid modifier "${m}" (allowed: meta, ctrl, alt, shift)`,
      });
    }
  }
  return list.length ? (list as ComputerModifierKey[]) : undefined;
}

function parseButton(parsed: ParsedArgs): ComputerPointerButton | undefined {
  const raw = flagStr(parsed, "button");
  if (!raw) return undefined;
  if (raw === "left" || raw === "right" || raw === "middle") return raw;
  throw new CliError({
    exitCode: EXIT_USAGE,
    code: "invalid_button",
    message: `Invalid --button "${raw}" (allowed: left, right, middle)`,
  });
}

function inputLease(parsed: ParsedArgs, env: NodeJS.ProcessEnv): { leaseId?: string } {
  const leaseId = flagStr(parsed, INPUT_LEASE_FLAG.name)?.trim();
  if (!leaseId && !isAgentMode(env)) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "lease_required",
      message: "Provide --lease-id for raw Computer input.",
      hint: "Run `ramulus computer control take <target> --json`, then use its session ID and lease ID.",
    });
  }
  return leaseId ? { leaseId } : {};
}

const COMPUTER_SESSION_ID_RE = /^cs[-_][a-zA-Z0-9_-]+$/;
const MAX_TEMP_COMPUTER_SCREENSHOTS_PER_SESSION = 20;

function pruneDirFiles(dir: string, keep: number): void {
  try {
    const names = readdirSync(dir).sort();
    if (names.length <= keep) return;
    for (const stale of names.slice(0, names.length - keep)) {
      try {
        rmSync(join(dir, stale), { force: true });
      } catch {}
    }
  } catch {
    // best-effort temp pruning
  }
}

async function resolveSessionId(
  client: HostClient,
  targetOrSession: string,
  env: NodeJS.ProcessEnv,
  options: { openIfMissing?: boolean; recording?: boolean } = {},
): Promise<string> {
  if (COMPUTER_SESSION_ID_RE.test(targetOrSession)) {
    return targetOrSession;
  }
  const session = await resolveSession(client, targetOrSession, env, options);
  return session.id;
}

async function resolveSession(
  client: HostClient,
  targetOrSession: string,
  env: NodeJS.ProcessEnv,
  options: { openIfMissing?: boolean; recording?: boolean } = {},
): Promise<ComputerSession> {
  const isLive = (s: ComputerSession) => s.state !== "closed" && s.state !== "stopped";
  if (COMPUTER_SESSION_ID_RE.test(targetOrSession)) {
    try {
      const direct = await client.computer.getSession(targetOrSession);
      if (isLive(direct)) return direct;
      throw new CliError({
        exitCode: EXIT_NOT_FOUND,
        code: "session_not_found",
        message: `Computer session "${targetOrSession}" is ${direct.state}`,
      });
    } catch (err) {
      if (err instanceof CliError) throw err;
      // Fall back to listSessions once for older hosts/mocks that omit GET /sessions/:id,
      // but never attempt to open a new session with a cs-* session ID as a targetId.
      if (err instanceof HostRequestError && err.status === 404) {
        const sessions = await client.computer.listSessions().catch(() => []);
        const byId = sessions.find((s) => s.id === targetOrSession && isLive(s));
        if (byId) return byId;
        throw new CliError({
          exitCode: EXIT_NOT_FOUND,
          code: "session_not_found",
          message: `No active computer session for "${targetOrSession}"`,
        });
      }
      throw err;
    }
  }
  const sessions = await client.computer.listSessions();
  const byId = sessions.find((s) => s.id === targetOrSession && isLive(s));
  if (byId) return byId;
  const byName = sessions.find((s) => s.name?.toLowerCase() === targetOrSession.toLowerCase() && isLive(s));
  // Never let a session name shadow an explicit recording source.
  const explicitSource = targetOrSession === "primary" || /^(display|window):\d+$/.test(targetOrSession);
  if (byName && !(options.recording && explicitSource)) return byName;
  const byTarget =
    sessions.find(
      (s) =>
        s.targetId === targetOrSession &&
        isLive(s) &&
        (!options.recording || options.openIfMissing !== false || s.recordingPath !== null),
    ) ?? sessions.find((s) => s.targetId === targetOrSession && isLive(s));
  if (byTarget) return byTarget;
  if (options.openIfMissing === false) {
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "session_not_found",
      message: `No active computer session for "${targetOrSession}"`,
    });
  }
  return client.computer.openSession(targetOrSession, {
    agentId: env.RAMULUS_AGENT_ID ?? null,
    workspaceId: env.RAMULUS_WORKSPACE_ID ?? null,
    ...(isAgentMode(env) ? { lifecycle: "task" as const } : {}),
  });
}

function writePrivateScreenshot(
  sessionId: string,
  res: ComputerInspectResult,
  requestedFormat: "none" | "jpeg" | "png",
): Omit<ComputerInspectResult, "screenshotBase64"> & { screenshotPath: string | null } {
  const { screenshotBase64, ...rest } = res;
  if (!screenshotBase64) {
    return { ...rest, screenshotPath: null };
  }
  const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "session";
  const dir = join(tmpdir(), "ramulus-computer-screenshots", safeSession);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ext = res.screenshotMime?.includes("png") || requestedFormat === "png" ? "png" : "jpg";
  const filePath = join(dir, `inspect-rev${res.revision}-${Date.now()}.${ext}`);
  writeFileSync(filePath, Buffer.from(screenshotBase64, "base64"), { mode: 0o600 });
  pruneDirFiles(dir, MAX_TEMP_COMPUTER_SCREENSHOTS_PER_SESSION);
  return { ...rest, screenshotPath: filePath };
}

export function registerComputerCommands(registry: CommandRegistry): void {
  // 1. status
  registry.register({
    family: "computer",
    subcommand: "status",
    summary: "Show native Computer daemon status, permissions, encoders, and active sessions",
    usage: "ramulus computer status [--json]",
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, env }) => {
      const target = await resolveComputerTarget(parsed, env);
      try {
        const st = await runComputer(() => target.client.computer.status());
        return {
          data: st,
          renderText: () =>
            `${st.status} (ready=${st.ready}, connected=${st.connected}) ${st.platform}/${st.arch} encoders=[${st.encoders.join(",")}] sessions=${st.activeSessions}${st.message ? ` — ${st.message}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  // 2. targets
  registry.register({
    family: "computer",
    subcommand: "targets",
    summary: "List observable windows, displays, and virtual displays",
    usage: "ramulus computer targets [--app <name>] [--display <id>] [--json]",
    flags: [
      { name: "app", type: "string", description: "Filter targets by application name" },
      { name: "display", type: "integer", description: "Filter targets by display ID" },
    ],
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, env }) => {
      const app = flagStr(parsed, "app");
      const displayId = flagInt(parsed, "display");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const targets = await runComputer(() =>
          target.client.computer.listTargets({
            ...(app ? { app } : {}),
            ...(displayId !== undefined ? { displayId } : {}),
          }),
        );
        return {
          data: targets,
          renderText: () =>
            targets
              .map(
                (t) =>
                  `${t.id.padEnd(20)} [${t.kind}] ${t.label} (epoch=${t.geometryEpoch}, bg=${t.backgroundCapable})`,
              )
              .join("\n") || "No targets.",
        };
      } finally {
        target.close();
      }
    },
  });

  // 3. display create|list|resize|remove
  registry.register({
    family: "computer",
    subcommand: "display list",
    summary: "List active virtual displays",
    usage: "ramulus computer display list [--json]",
    requiredCapabilities: ["computer.display"],
    handler: async ({ parsed, env }) => {
      const target = await resolveComputerTarget(parsed, env);
      try {
        const list = await runComputer(() => target.client.computer.displays.list());
        return {
          data: list,
          renderText: () =>
            list.map((d) => `${d.displayId}  ${d.name}  ${d.width}x${d.height}@${d.scale}x`).join("\n") ||
            "No virtual displays.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "display create",
    summary: "Create an isolated virtual display (supports HiDPI --scale 2)",
    usage: "ramulus computer display create [--width 1440] [--height 900] [--scale 2] [--name <label>] [--json]",
    flags: [
      { name: "width", type: "integer", description: "Logical width in pixels (default 1440)" },
      { name: "height", type: "integer", description: "Logical height in pixels (default 900)" },
      { name: "scale", type: "integer", description: "Backing scale factor: 1 or 2 (HiDPI)" },
      { name: "name", type: "string", description: "Optional display name" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.display"],
    handler: async ({ parsed, env }) => {
      const width = flagInt(parsed, "width") ?? 1440;
      const height = flagInt(parsed, "height") ?? 900;
      const scale = flagInt(parsed, "scale");
      if (scale !== undefined && scale !== 1 && scale !== 2) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_flag", message: "--scale must be 1 or 2" });
      }
      const name = flagStr(parsed, "name");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const created = await runComputer(() =>
          target.client.computer.displays.create({
            width,
            height,
            ...(scale !== undefined ? { scale } : {}),
            ...(name ? { name } : {}),
          }),
        );
        return {
          data: created,
          renderText: () =>
            `display ${created.displayId} (${created.name}) ${created.width}x${created.height}@${created.scale}x`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "display resize",
    summary: "Resize an existing virtual display",
    usage: "ramulus computer display resize <displayId> --width <w> --height <h> [--scale 1|2] [--json]",
    flags: [
      { name: "id", type: "integer", description: "Virtual display ID" },
      { name: "width", type: "integer", required: true, description: "New logical width in pixels" },
      { name: "height", type: "integer", required: true, description: "New logical height in pixels" },
      { name: "scale", type: "integer", description: "Optional backing scale factor: 1 or 2" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.display"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "id", "display");
      const displayId = rawId ? Number.parseInt(rawId, 10) : Number.NaN;
      const width = flagInt(parsed, "width");
      const height = flagInt(parsed, "height");
      const scale = flagInt(parsed, "scale");
      if (scale !== undefined && scale !== 1 && scale !== 2) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_flag", message: "--scale must be 1 or 2" });
      }
      if (!Number.isInteger(displayId) || !width || !height) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus computer display resize <displayId> --width <w> --height <h> [--scale 1|2]",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const updated = await runComputer(() =>
          target.client.computer.displays.resize(displayId, {
            width,
            height,
            ...(scale !== undefined ? { scale } : {}),
          }),
        );
        return {
          data: updated,
          renderText: () =>
            `Resized display ${updated.displayId} to ${updated.width}x${updated.height}@${updated.scale}x`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "display remove",
    summary: "Remove a virtual display (restores surviving windows first)",
    usage: "ramulus computer display remove <displayId> [--json]",
    mutating: true,
    requiredCapabilities: ["computer.display"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "id", "display");
      const displayId = rawId ? Number.parseInt(rawId, 10) : Number.NaN;
      if (!Number.isInteger(displayId)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus computer display remove <displayId>",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        await runComputer(() => target.client.computer.displays.remove(displayId));
        return {
          data: { displayId, removed: true },
          renderText: () => `Removed display ${displayId}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "display windows",
    summary: "List windows currently positioned on a display",
    usage: "ramulus computer display windows <displayId> [--json]",
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "id", "display");
      const displayId = rawId ? Number.parseInt(rawId, 10) : Number.NaN;
      if (!Number.isInteger(displayId)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus computer display windows <displayId>",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const windows = await runComputer(async () => {
          if (!target.client.computer.displays.windows) return [];
          return target.client.computer.displays.windows(displayId);
        });
        return {
          data: windows,
          renderText: () =>
            windows.map((w) => `wid=${w.windowId} pid=${w.pid} ${w.appName} — ${w.title || "(untitled)"}`).join("\n") ||
            "No windows on this display.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "display move-window",
    summary: "Move an application window onto a display without stealing foreground focus",
    usage: "ramulus computer display move-window <displayId> --pid <pid> --window-id <wid> [--json]",
    flags: [
      { name: "pid", type: "integer", required: true, description: "Owning process ID" },
      { name: "window-id", type: "integer", required: true, description: "Window ID from targets or display windows" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.display"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "id", "display");
      const displayId = rawId ? Number.parseInt(rawId, 10) : Number.NaN;
      const pid = flagInt(parsed, "pid");
      const windowId = flagInt(parsed, "window-id");
      if (!Number.isInteger(displayId) || !pid || !windowId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus computer display move-window <displayId> --pid <pid> --window-id <wid>",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          if (!target.client.computer.displays.moveWindow) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Moving windows across displays is not supported by this Host",
            });
          }
          return target.client.computer.displays.moveWindow(displayId, { pid, windowId });
        });
        return {
          data: res,
          renderText: () => `Moved window ${res.windowId} (pid=${res.pid}) to display ${res.displayId}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "display launch",
    summary: "Launch an app or open a URL directly onto a virtual display without stealing foreground focus",
    usage: "ramulus computer display launch <displayId> [--app <name>] [--url <url>] [--json]",
    flags: [
      { name: "app", type: "string", description: "Application name or bundle ID (e.g. Safari, Visual Studio Code)" },
      { name: "url", type: "string", description: "URL to open directly onto this display" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.display"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "id", "display");
      const displayId = rawId ? Number.parseInt(rawId, 10) : Number.NaN;
      const app = flagStr(parsed, "app");
      const url = flagStr(parsed, "url");
      if (!Number.isInteger(displayId) || (!app && !url)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus computer display launch <displayId> (--app <name> | --url <url>)",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          if (!target.client.computer.displays.launch) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Launching apps on virtual displays is not supported by this Host",
            });
          }
          return target.client.computer.displays.launch(displayId, {
            ...(app ? { app } : {}),
            ...(url ? { url } : {}),
          });
        });
        return {
          data: res,
          renderText: () =>
            `Launched ${res.launched} on display ${res.displayId} (moved=${res.movedToDisplay}${res.windowId ? `, wid=${res.windowId}` : ""})`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "cursor rescue",
    summary: "Return the physical mouse cursor to the primary display if stuck on a virtual display",
    usage: "ramulus computer cursor rescue [--json]",
    mutating: true,
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, env }) => {
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () =>
          target.client.computer.rescueCursor ? target.client.computer.rescueCursor() : { rescued: false },
        );
        return { data: res, renderText: () => `rescued=${res.rescued}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "curtain",
    summary: "Enable or disable the physical display Privacy Curtain overlay (human operator only)",
    usage: "ramulus computer curtain <displayId> [--on | --off] [--json]",
    flags: [
      { name: "on", type: "boolean", description: "Enable privacy curtain on the physical display" },
      { name: "off", type: "boolean", description: "Disable privacy curtain" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "id", "display");
      const displayId = rawId ? Number.parseInt(rawId, 10) : Number.NaN;
      const on = flagBool(parsed, "on");
      const off = flagBool(parsed, "off");
      if (!Number.isInteger(displayId) || (on && off) || (!on && !off)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "Usage: ramulus computer curtain <displayId> (--on | --off)",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          if (!target.client.computer.displays.setCurtain) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Privacy curtain is not supported by this Host",
            });
          }
          return target.client.computer.displays.setCurtain(displayId, on);
        });
        return {
          data: res,
          renderText: () => `curtain display=${res.displayId} active=${res.active} supported=${res.supported}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "clipboard read",
    summary: "Read text or image metadata from the Computer session clipboard (human operator only)",
    usage: "ramulus computer clipboard read <session> [--json]",
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer clipboard read <session>");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          if (!target.client.computer.readClipboard) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Clipboard sync is not supported by this Host",
            });
          }
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.readClipboard(sessionId);
        });
        return {
          data: res,
          renderText: () =>
            res.concealed
              ? "[concealed clipboard content]"
              : res.text !== null
                ? res.text
                : res.imageBase64
                  ? `[image ${res.imageMime ?? "image/png"}]`
                  : "(empty clipboard)",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "clipboard write",
    summary: "Write text, an image file, or a file path to the Computer session clipboard (human operator only)",
    usage:
      "ramulus computer clipboard write <session> (--text <str> | --image <pngPath> | --file <path> | --stdin) [--json]",
    flags: [
      { name: "text", type: "string", description: "Plain text to write to clipboard" },
      { name: "image", type: "string", description: "Path to a PNG/JPEG image file to write to clipboard" },
      { name: "file", type: "string", description: "Host file path to copy to clipboard" },
      { name: "stdin", type: "boolean", description: "Read plain text from stdin" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer clipboard write <session> --text <str>");
      const imagePath = flagStr(parsed, "image");
      const filePath = flagStr(parsed, "file");
      const text =
        imagePath || filePath ? undefined : readTextOption(parsed, args.slice(1).join(" ").trim() || undefined);
      if (!imagePath && !filePath && text === undefined) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide --text <str>, --image <path>, --file <path>, or --stdin",
        });
      }
      const payload = imagePath
        ? { imageBase64: readFileSync(imagePath).toString("base64") }
        : filePath
          ? { filePath }
          : { text: text ?? "" };
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          if (!target.client.computer.writeClipboard) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Clipboard sync is not supported by this Host",
            });
          }
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.writeClipboard(sessionId, payload);
        });
        return { data: res, renderText: () => `clipboard wrote ${res.writtenType}` };
      } finally {
        target.close();
      }
    },
  });

  // 4. inspect
  registry.register({
    family: "computer",
    subcommand: "inspect",
    summary: "Inspect target AX tree (or diff --since <rev>) and optionally save screenshot to temp file",
    usage:
      "ramulus computer inspect <target> [--since <rev>] [--query <q>] [--screenshot none|jpeg|png] [--max-elements <n>] [--max-depth <n>] [--json]",
    flags: [
      { name: "since", type: "integer", description: "Return incremental diff since AX revision" },
      { name: "query", type: "string", description: "Filter AX elements by text/role query" },
      { name: "screenshot", type: "string", description: "none (default), jpeg, or png (saved to temp file)" },
      { name: "max-elements", type: "integer", description: "Maximum AX elements to return" },
      { name: "max-depth", type: "integer", description: "Maximum AX tree traversal depth" },
    ],
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer inspect <target>");
      const sinceRaw = flagStr(parsed, "since");
      const since =
        sinceRaw !== undefined ? (/^\d+$/.test(sinceRaw) ? Number.parseInt(sinceRaw, 10) : sinceRaw) : undefined;
      const query = flagStr(parsed, "query", "q");
      const ssRaw = flagStr(parsed, "screenshot") ?? "none";
      if (ssRaw !== "none" && ssRaw !== "jpeg" && ssRaw !== "png") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_screenshot",
          message: `--screenshot must be none, jpeg, or png (got "${ssRaw}")`,
        });
      }
      const maxElements = flagInt(parsed, "max-elements");
      const maxDepth = flagInt(parsed, "max-depth");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env);
          return target.client.computer.inspect(sessionId, {
            ...(since !== undefined ? { since } : {}),
            ...(query ? { query } : {}),
            screenshot: ssRaw,
            ...(maxElements !== undefined ? { maxElements } : {}),
            ...(maxDepth !== undefined ? { maxDepth } : {}),
          });
        });
        const clean = writePrivateScreenshot(res.sessionId, res, ssRaw);
        return {
          data: clean,
          renderText: () =>
            `session=${clean.sessionId} target=${clean.targetId} rev=${clean.revision} epoch=${clean.geometryEpoch} elements=${clean.elements?.length ?? 0}${clean.screenshotPath ? ` screenshot=${clean.screenshotPath}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  // 5. act
  registry.register({
    family: "computer",
    subcommand: "act",
    summary: "Execute a semantic AX action on a target element token",
    usage:
      "ramulus computer act <target> --token <tok> --op click|double-click|right-click|set-value|focus|menu [--value <v>] [--menu-path <p>] [--json]",
    flags: [
      { name: "token", type: "string", required: true, description: "AX element token from inspect" },
      {
        name: "op",
        type: "string",
        required: true,
        description: "click | double-click | right-click | set-value | focus | menu",
      },
      { name: "value", type: "string", description: "Value for set-value" },
      { name: "menu-path", type: "string", description: "Menu path for menu op" },
      { name: "epoch", type: "integer", description: "Expected geometryEpoch" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer act <target> --token <tok> --op <op>");
      const token = flagStr(parsed, "token");
      const op = flagStr(parsed, "op");
      const validOps = new Set(["click", "double-click", "right-click", "set-value", "focus", "menu"]);
      if (!token || !op || !validOps.has(op)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Provide --token <tok> and --op click|double-click|right-click|set-value|focus|menu",
        });
      }
      const value = flagStr(parsed, "value");
      const menuPath = flagStr(parsed, "menu-path");
      if (op === "set-value" && value === undefined) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_value",
          message: "--op set-value requires --value <v>",
        });
      }
      if (op === "menu" && !menuPath) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_menu_path",
          message: "--op menu requires --menu-path <p>",
        });
      }
      const epoch = flagInt(parsed, "epoch");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res: ComputerActResult = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env);
          return target.client.computer.act(sessionId, {
            token,
            op: op as "click" | "double-click" | "right-click" | "set-value" | "focus" | "menu",
            ...(value !== undefined ? { value } : {}),
            ...(menuPath ? { menuPath } : {}),
            ...(epoch !== undefined ? { geometryEpoch: epoch } : {}),
          });
        });
        return {
          data: res,
          renderText: () => `${res.status}${res.effect ? ` (${res.effect})` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "control take",
    summary: "Acquire an input lease for one Computer target",
    usage: "ramulus computer control take <target-or-session> [--json]",
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer control take <target-or-session>");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const lease = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env);
          return target.client.computer.takeControl(sessionId);
        });
        return { data: lease, renderText: () => `${lease.sessionId} ${lease.id}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "control release",
    summary: "Release an input lease acquired for a Computer session",
    usage: "ramulus computer control release <session> --lease-id <id> [--json]",
    flags: [{ ...INPUT_LEASE_FLAG, required: true }],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const sessionId = needTargetArg(parsed, args, "ramulus computer control release <session> --lease-id <id>");
      const leaseId = flagStr(parsed, INPUT_LEASE_FLAG.name)?.trim();
      if (!leaseId) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "lease_required", message: "Provide --lease-id to release." });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        await runComputer(() => target.client.computer.releaseControl(sessionId, leaseId));
        return { data: { sessionId, leaseId }, renderText: () => `Released input lease ${leaseId}` };
      } finally {
        target.close();
      }
    },
  });

  // 6. click | type | key | hotkey | scroll | drag
  registry.register({
    family: "computer",
    subcommand: "click",
    summary: "Click at normalized (0..1) coordinates with geometryEpoch fence",
    usage:
      "ramulus computer click <target> --nx <0..1> --ny <0..1> [--epoch <n>] [--button left|right|middle] [--click-count 1|2|3] [--modifiers meta,shift] [--lease-id <id>] [--json]",
    flags: [
      { name: "nx", type: "string", required: true, description: "Normalized X coordinate (0..1)" },
      { name: "ny", type: "string", required: true, description: "Normalized Y coordinate (0..1)" },
      { name: "epoch", type: "integer", description: "Expected geometryEpoch fence" },
      { name: "button", type: "string", description: "left | right | middle" },
      { name: "click-count", type: "integer", description: "1 | 2 | 3" },
      { name: "modifiers", type: "string", description: "Comma-separated: meta,ctrl,alt,shift" },
      INPUT_LEASE_FLAG,
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer click <target> --nx <0..1> --ny <0..1>");
      const nx = parseNormCoord(parsed, "nx");
      const ny = parseNormCoord(parsed, "ny");
      const button = parseButton(parsed);
      const clickCountRaw = flagInt(parsed, "click-count");
      if (clickCountRaw !== undefined && ![1, 2, 3].includes(clickCountRaw)) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_flag", message: "--click-count must be 1, 2, or 3" });
      }
      const modifiers = parseModifiers(parsed);
      const explicitEpoch = flagInt(parsed, "epoch");
      const lease = inputLease(parsed, env);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const [sessionId, epoch]: [string, number] =
            explicitEpoch !== undefined && COMPUTER_SESSION_ID_RE.test(targetArg)
              ? [targetArg, explicitEpoch]
              : await resolveSession(target.client, targetArg, env, { openIfMissing: !lease.leaseId }).then(
                  (s): [string, number] => [s.id, explicitEpoch ?? s.target.geometryEpoch],
                );
          const action = ComputerInputAction.parse({
            kind: "click",
            nx,
            ny,
            geometryEpoch: epoch,
            ...(button ? { button } : {}),
            ...(clickCountRaw ? { clickCount: clickCountRaw as 1 | 2 | 3 } : {}),
            ...(modifiers ? { modifiers } : {}),
          });
          return target.client.computer.input(sessionId, { action, ...lease });
        });
        return { data: res, renderText: () => `click ${res.status}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "type",
    summary: "Commit Unicode/IME text into a target",
    usage: "ramulus computer type <target> --text <str> [--stdin] [--lease-id <id>] [--json]",
    flags: [
      { name: "text", type: "string", description: "Unicode text to type" },
      { name: "stdin", type: "boolean", description: "Read text from stdin" },
      INPUT_LEASE_FLAG,
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer type <target> --text <str>");
      const text = readTextOption(parsed, args.slice(1).join(" ").trim() || undefined);
      if (!text) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_text", message: "Provide --text <str> or --stdin" });
      }
      const parsedAction = ComputerInputAction.safeParse({ kind: "text", text });
      if (!parsedAction.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_text",
          message: "Text must be 1..1024 valid Unicode characters without forbidden control characters",
        });
      }
      const lease = inputLease(parsed, env);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: !lease.leaseId });
          return target.client.computer.input(sessionId, { action: parsedAction.data, ...lease });
        });
        return { data: res, renderText: () => `type ${res.status}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "key",
    summary: "Press a single key with optional modifiers",
    usage: "ramulus computer key <target> --key <key> [--modifiers meta,shift] [--lease-id <id>] [--json]",
    flags: [
      { name: "key", type: "string", required: true, description: "Key name (e.g. Return, Escape, Tab, a)" },
      { name: "modifiers", type: "string", description: "Comma-separated: meta,ctrl,alt,shift" },
      INPUT_LEASE_FLAG,
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer key <target> --key <k>");
      const key = flagStr(parsed, "key");
      if (!key) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_key", message: "Provide --key <k>" });
      }
      const modifiers = parseModifiers(parsed);
      const action = ComputerInputAction.parse({
        kind: "key_press",
        key,
        ...(modifiers ? { modifiers } : {}),
      });
      const lease = inputLease(parsed, env);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: !lease.leaseId });
          return target.client.computer.input(sessionId, { action, ...lease });
        });
        return { data: res, renderText: () => `key ${key} ${res.status}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "hotkey",
    summary: "Send a key chord (e.g. --keys meta+shift+p)",
    usage: "ramulus computer hotkey <target> --keys <a+b> [--lease-id <id>] [--json]",
    flags: [
      { name: "keys", type: "string", required: true, description: "Key chord joined by + (e.g. meta+shift+p)" },
      INPUT_LEASE_FLAG,
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer hotkey <target> --keys <a+b>");
      const raw = flagStr(parsed, "keys");
      const keys = raw
        ? raw
            .split(/[+,]/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      if (!keys.length || keys.length > 8) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_keys",
          message: "Provide --keys <a+b> (1..8 keys)",
        });
      }
      const action = ComputerInputAction.parse({ kind: "hotkey", keys });
      const lease = inputLease(parsed, env);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: !lease.leaseId });
          return target.client.computer.input(sessionId, { action, ...lease });
        });
        return { data: res, renderText: () => `hotkey ${keys.join("+")} ${res.status}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "scroll",
    summary: "Scroll at normalized coordinates (nx, ny) by (dx, dy)",
    usage:
      "ramulus computer scroll <target> --nx <0..1> --ny <0..1> --dx <n> --dy <n> [--epoch <n>] [--lease-id <id>] [--json]",
    flags: [
      { name: "nx", type: "string", required: true, description: "Normalized X coordinate (0..1)" },
      { name: "ny", type: "string", required: true, description: "Normalized Y coordinate (0..1)" },
      { name: "dx", type: "string", description: "Horizontal scroll delta" },
      { name: "dy", type: "string", description: "Vertical scroll delta" },
      { name: "epoch", type: "integer", description: "Expected geometryEpoch fence" },
      INPUT_LEASE_FLAG,
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(
        parsed,
        args,
        "ramulus computer scroll <target> --nx <0..1> --ny <0..1> --dx <n> --dy <n>",
      );
      const nx = parseNormCoord(parsed, "nx");
      const ny = parseNormCoord(parsed, "ny");
      const dx = flagFloat(parsed, "dx") ?? 0;
      const dy = flagFloat(parsed, "dy") ?? 0;
      const explicitEpoch = flagInt(parsed, "epoch");
      const lease = inputLease(parsed, env);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const [sessionId, epoch]: [string, number] =
            explicitEpoch !== undefined && COMPUTER_SESSION_ID_RE.test(targetArg)
              ? [targetArg, explicitEpoch]
              : await resolveSession(target.client, targetArg, env, { openIfMissing: !lease.leaseId }).then(
                  (s): [string, number] => [s.id, explicitEpoch ?? s.target.geometryEpoch],
                );
          const action = ComputerInputAction.parse({
            kind: "wheel",
            nx,
            ny,
            dx,
            dy,
            geometryEpoch: epoch,
          });
          return target.client.computer.input(sessionId, { action, ...lease });
        });
        return { data: res, renderText: () => `scroll ${res.status}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "drag",
    summary: "Drag from (nx, ny) to (to-nx, to-ny) in normalized coordinates",
    usage:
      "ramulus computer drag <target> --nx <0..1> --ny <0..1> --to-nx <0..1> --to-ny <0..1> [--button left|right|middle] [--epoch <n>] [--lease-id <id>] [--json]",
    flags: [
      { name: "nx", type: "string", required: true, description: "Start normalized X coordinate (0..1)" },
      { name: "ny", type: "string", required: true, description: "Start normalized Y coordinate (0..1)" },
      { name: "to-nx", type: "string", required: true, description: "End normalized X coordinate (0..1)" },
      { name: "to-ny", type: "string", required: true, description: "End normalized Y coordinate (0..1)" },
      { name: "button", type: "string", description: "left | right | middle" },
      { name: "epoch", type: "integer", description: "Expected geometryEpoch fence" },
      INPUT_LEASE_FLAG,
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(
        parsed,
        args,
        "ramulus computer drag <target> --nx <0..1> --ny <0..1> --to-nx <0..1> --to-ny <0..1>",
      );
      const fromNx = parseNormCoord(parsed, "nx");
      const fromNy = parseNormCoord(parsed, "ny");
      const toNx = parseNormCoord(parsed, "to-nx");
      const toNy = parseNormCoord(parsed, "to-ny");
      const button = parseButton(parsed);
      const explicitEpoch = flagInt(parsed, "epoch");
      const lease = inputLease(parsed, env);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const [sessionId, epoch]: [string, number] =
            explicitEpoch !== undefined && COMPUTER_SESSION_ID_RE.test(targetArg)
              ? [targetArg, explicitEpoch]
              : await resolveSession(target.client, targetArg, env, { openIfMissing: !lease.leaseId }).then(
                  (s): [string, number] => [s.id, explicitEpoch ?? s.target.geometryEpoch],
                );
          const action = ComputerInputAction.parse({
            kind: "drag",
            fromNx,
            fromNy,
            toNx,
            toNy,
            geometryEpoch: epoch,
            ...(button ? { button } : {}),
          });
          return target.client.computer.input(sessionId, { action, ...lease });
        });
        return { data: res, renderText: () => `drag ${res.status}` };
      } finally {
        target.close();
      }
    },
  });

  // 7. batch
  registry.register({
    family: "computer",
    subcommand: "batch",
    summary: "Execute up to 64 GUI steps in one round-trip and return incremental AX diff",
    usage: "ramulus computer batch <target> --input <steps.json|-> [--json]",
    flags: [{ name: "input", type: "string", required: true, description: "JSON file or '-' with steps array" }],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer batch <target> --input <steps.json|->");
      const raw = readJsonInput(parsed);
      const steps = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object" && Array.isArray((raw as { steps?: unknown }).steps)
          ? (raw as { steps: unknown[] }).steps
          : null;
      if (!steps?.length || steps.length > 64) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_batch",
          message: "Provide --input <steps.json|-> containing 1..64 step objects",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env);
          return target.client.computer.batch(sessionId, steps as Record<string, unknown>[]);
        });
        return {
          data: res,
          renderText: () => `batch ${res.completedSteps}/${res.totalSteps} steps (epoch=${res.geometryEpoch})`,
        };
      } finally {
        target.close();
      }
    },
  });

  // 8. script
  registry.register({
    family: "computer",
    subcommand: "script",
    summary: "Run a QuickJS automation script inside the Host zero-network zero-fs sandbox",
    usage: "ramulus computer script <target> --file <flow.js|-> [--timeout 30s] [--json]",
    flags: [
      { name: "file", type: "string", required: true, description: "Script path or '-' for stdin" },
      { name: "timeout", type: "string", description: "Execution timeout duration (default 30s)" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.script"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer script <target> --file <flow.js|->");
      const fileFlag = flagStr(parsed, "file");
      const code = fileFlag ? readPayloadText(fileFlag) : flagBool(parsed, "stdin") ? readPayloadText("-") : "";
      if (!code.trim()) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_script",
          message: "Provide --file <flow.js|-> with non-empty script code",
        });
      }
      const timeoutMs = flagStr(parsed, "timeout") ? parseDurationMs(flagStr(parsed, "timeout"), 30_000) : undefined;
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env);
          return target.client.computer.script(sessionId, code, timeoutMs !== undefined ? { timeoutMs } : {});
        });
        return {
          data: res,
          renderText: () => `script ok=${res.ok}${res.error ? ` error=${res.error}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  // 9. wait
  registry.register({
    family: "computer",
    subcommand: "wait",
    summary: "Wait for event-driven damage/AX condition (exit 5 on timeout)",
    usage:
      "ramulus computer wait <target> --until change|text|element|gone [--text <s>] [--query <q>] [--timeout 15s] [--json]",
    flags: [
      { name: "until", type: "string", required: true, description: "change | text | element | gone" },
      { name: "text", type: "string", description: "Target text for --until text" },
      { name: "query", type: "string", description: "AX query for --until element|gone" },
      { name: "timeout", type: "string", description: "Wait timeout (default 15s)" },
    ],
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer wait <target> --until change|text|element|gone");
      const until = flagStr(parsed, "until");
      if (until !== "change" && until !== "text" && until !== "element" && until !== "gone") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_until",
          message: "--until must be one of: change, text, element, gone",
        });
      }
      const text = flagStr(parsed, "text");
      const query = flagStr(parsed, "query", "q");
      if (until === "text" && !text) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_text", message: "--until text requires --text <s>" });
      }
      if ((until === "element" || until === "gone") && !query) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_query",
          message: `--until ${until} requires --query <q>`,
        });
      }
      const timeoutMs = parseDurationMs(flagStr(parsed, "timeout"), 15_000);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env);
          return target.client.computer.wait(
            sessionId,
            {
              until,
              ...(text ? { text } : {}),
              ...(query ? { query } : {}),
              timeoutMs,
            },
            AbortSignal.timeout(timeoutMs + 5_000),
          );
        });
        if (!res.matched) {
          throw new CliError({
            exitCode: EXIT_CONFLICT,
            code: "wait_timeout",
            message: `Timed out waiting for ${until} on ${targetArg} after ${res.elapsedMs}ms`,
            retryable: true,
          });
        }
        return {
          data: res,
          renderText: () => `matched=${res.matched} elapsedMs=${res.elapsedMs} epoch=${res.geometryEpoch}`,
        };
      } finally {
        target.close();
      }
    },
  });

  // 10. handoff
  registry.register({
    family: "computer",
    subcommand: "handoff",
    summary: "Request human takeover for login/captcha/sensitive prompt (optionally --wait via SSE)",
    usage:
      "ramulus computer handoff <target> --reason <text> [--kind captcha|login|sensitive_prompt|verification|custom] [--wait] [--timeout 300s] [--json]",
    flags: [
      { name: "reason", type: "string", required: true, description: "Reason shown to the human operator" },
      { name: "kind", type: "string", description: "captcha | login | sensitive_prompt | verification | custom" },
      { name: "wait", type: "boolean", description: "Block via Host SSE until human resumes or cancels" },
      { name: "timeout", type: "string", description: "Wait timeout when --wait is set (default 300s)" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer handoff <target> --reason <text>");
      const reason = flagStr(parsed, "reason");
      if (!reason) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_reason",
          message: "Provide --reason <text>",
        });
      }
      const kindParsed = ComputerHandoffKind.safeParse(flagStr(parsed, "kind") ?? "custom");
      if (!kindParsed.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_kind",
          message: "--kind must be captcha, login, sensitive_prompt, verification, or custom",
        });
      }
      const wait = flagBool(parsed, "wait");
      const timeoutMs = parseDurationMs(flagStr(parsed, "timeout"), 300_000);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const result = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env);
          const snap = wait
            ? await target.client.snapshot(undefined, { compact: true, deferHeavy: true, archivedLimit: 0 })
            : null;
          const handoff = await target.client.computer.handoff(sessionId, {
            reason,
            kind: kindParsed.data,
          });
          if (!wait) {
            return { sessionId, handoff };
          }
          if (handoff.status === "resumed") {
            return { sessionId, handoff, resumed: true };
          }
          if (handoff.status === "cancelled") {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "handoff_cancelled",
              message: "Human cancelled computer handoff.",
            });
          }
          const waited = await waitUntilHostEvent(target.client, {
            since: snap?.seq ?? 0,
            timeoutMs,
            check: (ev) => {
              if (ev.type === "computer.session.removed" && ev.sessionId === sessionId) {
                return {
                  handoff: { ...handoff, status: "cancelled" as const, resolvedAt: Date.now() },
                };
              }
              if (ev.type === "computer.session.upserted" && ev.session.id === sessionId) {
                if (ev.session.state === "stopped" || ev.session.state === "closed") {
                  return {
                    handoff: { ...handoff, status: "cancelled" as const, resolvedAt: Date.now() },
                  };
                }
                const handoffState = ev.session.handoff;
                if (handoffState && (handoffState.status === "resumed" || handoffState.status === "cancelled")) {
                  return { handoff: handoffState };
                }
                if (handoffState === null && ev.session.state !== "handoff_waiting") {
                  return {
                    handoff: { ...handoff, status: "resumed" as const, resolvedAt: Date.now() },
                  };
                }
              }
              return null;
            },
          });
          if (waited.timedOut) {
            throw new CliError({
              exitCode: EXIT_CONFLICT,
              code: "handoff_timeout",
              message: `Timed out waiting for human handoff resume on session ${sessionId}`,
              retryable: true,
            });
          }
          if (waited.result.handoff.status === "cancelled") {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "handoff_cancelled",
              message: "Human cancelled computer handoff.",
            });
          }
          return {
            sessionId,
            handoff: waited.result.handoff,
            resumed: true,
          };
        });
        return {
          data: result,
          renderText: () =>
            `handoff ${result.handoff.handoffId} status=${result.handoff.status} (session=${result.sessionId})`,
        };
      } finally {
        target.close();
      }
    },
  });

  // 10b. handoff cancel & emergency-stop & audit
  registry.register({
    family: "computer",
    subcommand: "handoff cancel",
    summary: "Cancel a pending human handoff on a Computer session",
    usage: "ramulus computer handoff cancel <target> [--handoff-id <id>] [--note <text>] [--json]",
    flags: [
      { name: "handoff-id", type: "string", description: "Optional handoff ID" },
      { name: "note", type: "string", description: "Optional cancellation note" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer handoff cancel <target>");
      const handoffId = flagStr(parsed, "handoff-id");
      const note = flagStr(parsed, "note");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const sess = await runComputer(async () => {
          if (!target.client.computer.cancelHandoff) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Cancelling handoff is not supported by this Host",
            });
          }
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.cancelHandoff(sessionId, {
            ...(handoffId ? { handoffId } : {}),
            ...(note !== undefined ? { note } : {}),
          });
        });
        return { data: sess, renderText: () => `Cancelled handoff on ${sess.id} (${sess.state})` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "emergency-stop",
    summary: "Immediately halt Agent automation on one or all Computer sessions (human operator only)",
    usage: "ramulus computer emergency-stop [sessionId|all] [--reason <text>] [--json]",
    flags: [{ name: "reason", type: "string", description: "Optional reason for emergency stop" }],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const sessionId = args[0] ?? flagStr(parsed, "session", "id") ?? "all";
      const reason = flagStr(parsed, "reason");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(() => target.client.computer.emergencyStop(sessionId, reason));
        return { data: res, renderText: () => `Emergency stopped ${res.stoppedCount} session(s)` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "audit",
    summary: "Inspect recent action audit events for a Computer session",
    usage: "ramulus computer audit <session> [--limit 50] [--json]",
    flags: [{ name: "limit", type: "integer", description: "Maximum number of recent events (1..200)" }],
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer audit <session> [--limit 50]");
      const limit = flagInt(parsed, "limit");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const events = await runComputer(async () => {
          if (!target.client.computer.listAudit) return [];
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.listAudit(sessionId, limit !== undefined ? { limit } : undefined);
        });
        return {
          data: events,
          renderText: () =>
            events
              .map((e) => `${new Date(e.createdAt).toISOString()} [${e.outcome}] ${e.actorKind}:${e.eventType}`)
              .join("\n") || "No audit events.",
        };
      } finally {
        target.close();
      }
    },
  });

  // 11. record start|stop
  const recordingTarget = z.object({ target: z.string().min(1) });
  const recordUsage =
    "ramulus computer record start <target> [--output <path>] [--fps 30|60|120] [--quality standard|high] [--codec h264|hevc]";
  registry.register({
    family: "computer",
    subcommand: "record start",
    inputSchema: recordingTarget.extend({
      output: ComputerRecordingOptions.shape.outputPath,
      fps: ComputerRecordingOptions.shape.fps,
      quality: ComputerRecordingOptions.shape.quality,
      codec: ComputerRecordingOptions.shape.codec,
    }),
    summary: cliText(
      "Record an MP4 from primary, display:<id>, window:<id> or a session (macOS HiDPI up to 120 FPS)",
      "将主屏、指定显示器、窗口或会话录成 MP4，macOS 支持 HiDPI 和最高 120 FPS",
    ),
    examples: [
      "ramulus computer targets --json",
      "ramulus computer record start display:2 --fps 60 --quality high --output /path/to/demo.mp4 --json",
      "ramulus computer record start <sessionId> --fps 120 --quality high --codec hevc --json",
      "ramulus computer record stop <sessionId> --json",
    ],
    usage: `${recordUsage} [--json]`,
    flags: [
      {
        name: "output",
        type: "string",
        description: cliText("Optional destination MP4 path on the Host", "可选的 Host 端 MP4 输出路径"),
      },
      {
        name: "fps",
        type: "integer",
        description: cliText(
          "macOS target FPS of 30 (default), 60 or 120. Actual rate depends on motion and refresh.",
          "macOS 目标帧率为 30（默认）、60 或 120，实际帧率取决于画面变化和刷新率",
        ),
      },
      {
        name: "quality",
        type: "string",
        description: cliText(
          "macOS bitrate preset, standard (default) or high for small text and motion",
          "macOS 码率预设为 standard（默认）或 high，后者适合小字和动画",
        ),
      },
      {
        name: "codec",
        type: "string",
        description: cliText("macOS video codec, h264 (default) or hevc", "macOS 视频编码为 h264（默认）或 hevc"),
      },
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, recordUsage);
      const fps = flagStr(parsed, "fps");
      const outputPath = flagStr(parsed, "output", "out");
      const options = ComputerRecordingOptions.safeParse({
        outputPath,
        fps: parsed.flags.has("fps") ? (fps && /^\d+$/.test(fps) ? Number(fps) : NaN) : undefined,
        codec: parsed.flags.has("codec") ? (flagStr(parsed, "codec") ?? "") : undefined,
        quality: parsed.flags.has("quality") ? (flagStr(parsed, "quality") ?? "") : undefined,
      });
      if (!options.success || ((parsed.flags.has("output") || parsed.flags.has("out")) && !outputPath?.trim())) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: cliText(
            "Expected --fps 30|60|120, --quality standard|high, --codec h264|hevc and an optional output path up to 1024 characters",
            "请使用 --fps 30|60|120、--quality standard|high、--codec h264|hevc，可选输出路径最长为 1024 个字符",
            env,
          ),
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env, { recording: true });
          return target.client.computer.recordStart(sessionId, options.data);
        });
        return {
          data: res,
          renderText: () =>
            cliText(
              `recording=${res.recording} session=${res.sessionId} path=${res.path ?? "—"}`,
              `正在录制，会话 ${res.sessionId}，目录 ${res.path ?? "—"}`,
              env,
            ),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "record stop",
    inputSchema: recordingTarget,
    summary: cliText(
      "Stop recording with the start sessionId and report the MP4 path and measured FPS",
      "用开始录制时返回的 sessionId 停止录制，返回 MP4 路径和实测帧率",
    ),
    usage: "ramulus computer record stop <target> [--json]",
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer record stop <target>");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env, {
            openIfMissing: false,
            recording: true,
          });
          return target.client.computer.recordStop(sessionId);
        });
        return {
          data: res,
          renderText: () => {
            const stopped = cliText(
              `stopped recording=${res.recording} path=${res.path ?? "—"}`,
              `录制已停止，路径 ${res.path ?? "—"}`,
              env,
            );
            if (!res.video) return stopped;
            const { width, height, codec, averageFps, targetFps } = res.video;
            const actual = averageFps.toLocaleString(cliLocale(env), { maximumFractionDigits: 2 });
            return `${stopped} ${width}×${height} ${codec} ${actual} FPS (${cliText("target", "目标", env)} ${targetFps})`;
          },
        };
      } finally {
        target.close();
      }
    },
  });

  // 12. session list|open|close|resume
  registry.register({
    family: "computer",
    subcommand: "session list",
    summary: "List active Computer sessions on this Host",
    usage: "ramulus computer session list [--json]",
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, env }) => {
      const target = await resolveComputerTarget(parsed, env);
      try {
        const sessions = await runComputer(() => target.client.computer.listSessions());
        return {
          data: sessions,
          renderText: () =>
            sessions
              .map(
                (s) =>
                  `${s.id}  ${s.state}  ${s.customTitle || s.target.label}${s.name ? ` [${s.name}]` : ""}  target=${s.targetId}`,
              )
              .join("\n") || "No active computer sessions.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "session open",
    summary: "Explicitly open (or reuse) a Computer session bound to a target or new virtual display",
    usage:
      "ramulus computer session open [targetId] [--create-virtual-display] [--width 1440] [--height 900] [--scale 2] [--display-name <label>] [--workspace <id>] [--name <slug>] [--reuse] [--title <label>] [--lifecycle task|workspace] [--quality auto|sharp|smooth|saver] [--isolation smart|background_only|virtual_display|allow_foreground] [--json]",
    flags: [
      { name: "create-virtual-display", type: "boolean", description: "Create a dedicated HiDPI virtual display" },
      { name: "width", type: "integer", description: "Virtual display logical width (default 1440)" },
      { name: "height", type: "integer", description: "Virtual display logical height (default 900)" },
      { name: "scale", type: "integer", description: "Virtual display scale: 1 or 2 (HiDPI)" },
      { name: "display-name", type: "string", description: "Optional virtual display label" },
      { name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      { name: "name", type: "string", description: "Logical session name" },
      { name: "reuse", type: "boolean", description: "Reuse an existing live session with matching --name or target" },
      { name: "title", type: "string", description: "Custom display title" },
      { name: "lifecycle", type: "string", description: "task | workspace" },
      { name: "quality", type: "string", description: "auto | sharp | smooth | saver" },
      {
        name: "isolation",
        type: "string",
        description: "smart | background_only | virtual_display | allow_foreground",
      },
    ],
    mutating: true,
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const createVd = flagBool(parsed, "create-virtual-display");
      const targetId = createVd
        ? (args[0] ?? flagStr(parsed, "target", "id") ?? "virtual:new")
        : needTargetArg(parsed, args, "ramulus computer session open <targetId> | --create-virtual-display");
      const vdWidth = flagInt(parsed, "width");
      const vdHeight = flagInt(parsed, "height");
      const vdScale = flagInt(parsed, "scale");
      const vdName = flagStr(parsed, "display-name");
      if (vdScale !== undefined && vdScale !== 1 && vdScale !== 2) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_flag", message: "--scale must be 1 or 2" });
      }
      const workspaceId = flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID ?? null;
      const name = flagStr(parsed, "name");
      const customTitle = flagStr(parsed, "title");
      const lifecycle = flagStr(parsed, "lifecycle");
      const quality = flagStr(parsed, "quality");
      const isolation = flagStr(parsed, "isolation");
      if (lifecycle !== undefined && lifecycle !== "task" && lifecycle !== "workspace") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--lifecycle must be task or workspace",
        });
      }
      if (
        quality !== undefined &&
        quality !== "auto" &&
        quality !== "sharp" &&
        quality !== "smooth" &&
        quality !== "saver"
      ) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--quality must be auto, sharp, smooth, or saver",
        });
      }
      if (
        isolation !== undefined &&
        isolation !== "smart" &&
        isolation !== "background_only" &&
        isolation !== "virtual_display" &&
        isolation !== "allow_foreground"
      ) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--isolation must be smart, background_only, virtual_display, or allow_foreground",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const sess = await runComputer(() =>
          target.client.computer.openSession(targetId, {
            workspaceId,
            agentId: env.RAMULUS_AGENT_ID ?? null,
            ...(name !== undefined ? { name } : {}),
            ...(customTitle !== undefined ? { customTitle } : {}),
            ...(lifecycle ? { lifecycle } : isAgentMode(env) ? { lifecycle: "task" as const } : {}),
            ...(flagBool(parsed, "reuse") ? { reuse: true } : {}),
            ...(quality ? { qualityPreset: quality } : {}),
            ...(isolation ? { isolationMode: isolation } : {}),
            ...(createVd
              ? {
                  createVirtualDisplay: {
                    ...(vdWidth !== undefined ? { width: vdWidth } : {}),
                    ...(vdHeight !== undefined ? { height: vdHeight } : {}),
                    ...(vdScale !== undefined ? { scale: vdScale } : {}),
                    ...(vdName ? { name: vdName } : {}),
                  },
                }
              : {}),
          }),
        );
        return {
          data: sess,
          renderText: () => `${sess.id}  ${sess.state}  ${sess.customTitle || sess.target.label}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "session update",
    summary: "Rename, retitle, or re-associate a Computer session",
    usage: "ramulus computer session update <sessionId> [--name <slug>] [--title <label>] [--workspace <id>] [--json]",
    flags: [
      { name: "name", type: "string", description: "Logical session name" },
      { name: "title", type: "string", description: "Custom display title" },
      { name: "workspace", type: "string", description: "Workspace ID" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const id = needTargetArg(parsed, args, "ramulus computer session update <sessionId>");
      const name = flagStr(parsed, "name");
      const customTitle = flagStr(parsed, "title");
      const workspaceId = flagStr(parsed, "workspace");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const sess = await runComputer(async () => {
          if (!target.client.computer.updateSession) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Updating computer sessions is not supported by this Host",
            });
          }
          return target.client.computer.updateSession(id, {
            ...(name !== undefined ? { name } : {}),
            ...(customTitle !== undefined ? { customTitle } : {}),
            ...(workspaceId !== undefined ? { workspaceId } : {}),
          });
        });
        return { data: sess, renderText: () => `${sess.id}  ${sess.state}  ${sess.customTitle || sess.target.label}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "session attach-browser",
    summary: "Attach a Host Browser session to a Computer session for DOM/Console/Network inspection",
    usage: "ramulus computer session attach-browser <sessionId> [--browser <browserSessionId>] [--json]",
    flags: [
      {
        name: "browser",
        type: "string",
        description: "Optional Browser session ID to attach (auto-matches if omitted)",
      },
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer session attach-browser <sessionId>");
      const browserSessionId = flagStr(parsed, "browser") ?? args[1] ?? null;
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          if (!target.client.computer.attachBrowser) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Attaching Browser sessions is not supported by this Host",
            });
          }
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.attachBrowser(sessionId, browserSessionId);
        });
        return {
          data: res,
          renderText: () =>
            `Attached browser ${res.browserSessionId} (${res.url}) to computer ${res.computerSessionId}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "session close",
    summary: "Close a Computer session and clean up any Agent-owned virtual display",
    usage: "ramulus computer session close <sessionId> [--json]",
    mutating: true,
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const id = needTargetArg(parsed, args, "ramulus computer session close <sessionId>");
      const target = await resolveComputerTarget(parsed, env);
      try {
        await runComputer(() => target.client.computer.closeSession(id));
        return { data: { sessionId: id, closed: true }, renderText: () => `Closed computer session ${id}` };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "session resume",
    summary: "Resume an emergency-stopped Computer session (human operator only)",
    usage: "ramulus computer session resume <sessionId> [--json]",
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const id = needTargetArg(parsed, args, "ramulus computer session resume <sessionId>");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const sess = await runComputer(async () => {
          if (!target.client.computer.resumeSession) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Resuming computer sessions is not supported by this Host",
            });
          }
          return target.client.computer.resumeSession(id);
        });
        return { data: sess, renderText: () => `Resumed computer session ${sess.id} (${sess.state})` };
      } finally {
        target.close();
      }
    },
  });
}
