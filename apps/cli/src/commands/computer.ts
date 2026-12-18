// The `ramulus computer` CLI family routes exclusively through @ramulus/client.
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ComputerActResult, ComputerInspectResult } from "@ramulus/client";
import { CommandOutcomeUnknownError, HostRequestError } from "@ramulus/client/errors";
import type { HostClient } from "@ramulus/client/host-client";
import {
  type ComputerActionObserveResult,
  ComputerHandoffKind,
  ComputerInputAction,
  ComputerLiveAnnotation,
  ComputerLiveAnnotationKind,
  ComputerLiveModeTransferRequest,
  ComputerLiveOverlayUpsertRequest,
  ComputerLiveRunnerProvider,
  ComputerLiveRunnerStartRequest,
  ComputerLiveSubMode,
  type ComputerModifierKey,
  ComputerObserveAfterOptions,
  ComputerOpenSession,
  type ComputerPointerButton,
  ComputerRecordingOptions,
  type ComputerSession,
  ComputerSessionMode,
  type StudioProject,
  StudioRequest,
  type StudioResult,
  studioDuration,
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
import { listing, listLimit, preview } from "../framework/output.ts";
import type { CommandOutcome, CommandRegistry, FlagDoc } from "../framework/registry.ts";
import { selectWorkspace } from "../framework/workspace-selector.ts";
import { cliLocale, cliText } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";

const INPUT_LEASE_FLAG: FlagDoc = {
  name: "lease-id",
  type: "string",
  description: "Current input lease from computer control take (required for operators)",
};

const LIVE_OBSERVE_AND_FENCE_FLAGS: readonly FlagDoc[] = [
  {
    name: "observe-after",
    type: "string",
    description: "Post-action observation: none | ax_diff | frame | both",
  },
  {
    name: "settle-ms",
    type: "integer",
    description: "Post-action settle wait in ms (0..5000; requires --observe-after)",
  },
  {
    name: "max-edge",
    type: "integer",
    description: "Max long-edge pixels for observe-after frame (256..2048; requires --observe-after)",
  },
  {
    name: "observed-frame-seq",
    type: "integer",
    description: "Monotonic frame sequence anchor for stale-frame protection",
  },
  {
    name: "expected-geometry-epoch",
    type: "integer",
    description: "Expected geometryEpoch fence for stale-frame protection",
  },
];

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
  "computer_live_disabled",
  "live_disabled",
  "live_mode_disabled",
  "live_guide_only",
  "live_guide_mode_only",
  "blackout_blocked",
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
    if (err.code === "stale_frame_nack") {
      throw new CliError({
        exitCode: EXIT_CONFLICT,
        code: err.code,
        message: err.message,
        retryable: true,
        hint:
          autoHint ??
          "Visual frame changed since observation. Capture a fresh frame with `ramulus computer live frame <session> --json` or `ramulus computer inspect <session> --json` and retry.",
        ...extra,
      });
    }
    if (err.code === "physical_preempt") {
      throw new CliError({
        exitCode: EXIT_CONFLICT,
        code: err.code,
        message: err.message,
        retryable: false,
        hint:
          autoHint ??
          "Human physically moved the mouse or typed. Pause actuation immediately and wait for user instruction.",
        ...extra,
      });
    }
    if (err.code === "emergency_stop" || err.code === "emergency_stopped") {
      throw new CliError({
        exitCode: EXIT_CONFLICT,
        code: err.code,
        message: err.message,
        retryable: false,
        hint: autoHint ?? "Emergency stop is active. Wait for explicit human resumption.",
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
      const defaultAuthHint =
        err.code === "computer_live_disabled" || err.code === "live_disabled" || err.code === "live_mode_disabled"
          ? "Enable Live Mode in Settings → AI & capabilities → Computer (ComputerSettings.live.enabled) first."
          : err.code === "live_guide_only" || err.code === "live_guide_mode_only"
            ? "Session is in live guide sub-mode. Switch to act sub-mode with `ramulus computer live mode <session> --to live --sub-mode act --json` when authorized."
            : err.code.includes("sensitive") || err.code.includes("password")
              ? "Use `ramulus computer handoff` to request human assistance on sensitive prompts."
              : null;
      throw new CliError({
        exitCode: EXIT_AUTH,
        code: err.code,
        message: err.message,
        hint: autoHint ?? defaultAuthHint,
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
  if (!ComputerOpenSession.shape.targetId.safeParse(id).success) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_target",
      message: cliText(
        "Select an existing window or display with `ramulus computer targets --json`.",
        "请运行 `ramulus computer targets --json` 并选择已有窗口或显示器。",
      ),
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

function parseNormCoordOptional(parsed: ParsedArgs, name: string): number | undefined {
  if (!parsed.flags.has(name)) return undefined;
  return parseNormCoord(parsed, name);
}

function parseNonNegIntFlag(parsed: ParsedArgs, name: string): number | undefined {
  if (!parsed.flags.has(name)) return undefined;
  const val = flagInt(parsed, name);
  if (val === undefined || val < 0) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_flag",
      message: `--${name} must be a non-negative integer`,
    });
  }
  return val;
}

function parseObserveAfterOptions(parsed: ParsedArgs): ComputerObserveAfterOptions | undefined {
  const hasMode = parsed.flags.has("observe-after");
  const hasSettle = parsed.flags.has("settle-ms");
  const hasMaxEdge = parsed.flags.has("max-edge");
  if (!hasMode && !hasSettle && !hasMaxEdge) return undefined;
  const modeRaw = flagStr(parsed, "observe-after");
  if (!modeRaw) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_flag",
      message: "--settle-ms and --max-edge require --observe-after <none|ax_diff|frame|both>",
    });
  }
  const settleMs = hasSettle ? flagInt(parsed, "settle-ms") : undefined;
  const maxEdge = hasMaxEdge ? flagInt(parsed, "max-edge") : undefined;
  const parsedOpts = ComputerObserveAfterOptions.safeParse({
    mode: modeRaw,
    ...(settleMs !== undefined ? { settleMs } : {}),
    ...(maxEdge !== undefined ? { maxEdge } : {}),
  });
  if (!parsedOpts.success) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_flag",
      message: "--observe-after must be none, ax_diff, frame, or both; --settle-ms in 0..5000; --max-edge in 256..2048",
    });
  }
  return parsedOpts.data;
}

function parseFrameFenceOptions(parsed: ParsedArgs): {
  observedFrameSeq?: number;
  expectedGeometryEpoch?: number;
} {
  const observedFrameSeq = parseNonNegIntFlag(parsed, "observed-frame-seq");
  const expectedGeometryEpoch = parseNonNegIntFlag(parsed, "expected-geometry-epoch");
  return {
    ...(observedFrameSeq !== undefined ? { observedFrameSeq } : {}),
    ...(expectedGeometryEpoch !== undefined ? { expectedGeometryEpoch } : {}),
  };
}

function needSessionPositional(args: readonly string[], usage: string): string {
  const id = args[0]?.trim();
  if (!id) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "missing_argument",
      message: `Usage: ${usage}`,
    });
  }
  if (!ComputerOpenSession.shape.targetId.safeParse(id).success) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_target",
      message: cliText(
        "Select an existing window or display with `ramulus computer targets --json`.",
        "请运行 `ramulus computer targets --json` 并选择已有窗口或显示器。",
      ),
    });
  }
  return id;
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

function pruneDirFiles(dir: string, keep: number, protectName?: string): void {
  try {
    const entries = readdirSync(dir)
      .filter((name) => name !== protectName)
      .map((name) => {
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(join(dir, name)).mtimeMs;
        } catch {}
        return { name, mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
    const maxOthers = protectName ? Math.max(0, keep - 1) : keep;
    if (entries.length <= maxOthers) return;
    for (const stale of entries.slice(0, entries.length - maxOthers)) {
      try {
        rmSync(join(dir, stale.name), { force: true });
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

function writePrivateFrameBytes(
  sessionId: string,
  base64: string,
  mimeType: string | undefined,
  tag: string,
  explicitPath?: string,
): string {
  const bytes = Buffer.from(base64, "base64");
  if (explicitPath) {
    mkdirSync(dirname(explicitPath), { recursive: true, mode: 0o700 });
    writeFileSync(explicitPath, bytes, { mode: 0o600 });
    return explicitPath;
  }
  const safeSession = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "session";
  const dir = join(tmpdir(), "ramulus-computer-screenshots", safeSession);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ext = mimeType?.includes("png") ? "png" : mimeType?.includes("webp") ? "webp" : "jpg";
  const fileName = `${Date.now()}-${tag}.${ext}`;
  const filePath = join(dir, fileName);
  writeFileSync(filePath, bytes, { mode: 0o600 });
  pruneDirFiles(dir, MAX_TEMP_COMPUTER_SCREENSHOTS_PER_SESSION, fileName);
  return filePath;
}

type SanitizedActionObserveResult = Omit<ComputerActionObserveResult, "frameBase64"> & {
  framePath?: string;
};

function sanitizeActionObserve(
  sessionId: string,
  observe: ComputerActionObserveResult | undefined,
): SanitizedActionObserveResult | undefined {
  if (!observe) return undefined;
  const { frameBase64, ...rest } = observe;
  if (!frameBase64) return rest;
  const seqTag = observe.frameSeq !== undefined ? `observe-seq${observe.frameSeq}` : "observe";
  const framePath = writePrivateFrameBytes(sessionId, frameBase64, observe.mimeType, seqTag);
  return { ...rest, framePath };
}

function sanitizeActionResult<T extends { observe?: ComputerActionObserveResult | undefined }>(
  sessionId: string,
  res: T,
): Omit<T, "observe"> & { observe?: SanitizedActionObserveResult | undefined } {
  const { observe, ...rest } = res;
  if (!observe) return rest;
  const sanitized = sanitizeActionObserve(sessionId, observe);
  return { ...rest, ...(sanitized ? { observe: sanitized } : {}) };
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
  const mime = res.screenshotMime ?? (requestedFormat === "png" ? "image/png" : "image/jpeg");
  const filePath = writePrivateFrameBytes(sessionId, screenshotBase64, mime, `inspect-rev${res.revision}`);
  return { ...rest, screenshotPath: filePath };
}

function studioRow(project: StudioProject) {
  const { id, workspaceId, version, status, progress, updatedAt, error, warnings } = project;
  return {
    id,
    workspaceId,
    version,
    status,
    progress,
    updatedAt,
    error,
    warnings,
    title: preview(project.title),
    takeCount: project.takes.length,
    clipCount: project.timeline.clips.length,
    durationMs: Math.round(studioDuration(project.timeline)),
    attention: status === "failed" || status === "review" ? status : null,
  };
}

function studioOutcome(
  result: StudioResult,
  action: StudioRequest["action"],
  workspace: string,
  parsed: ParsedArgs,
  env: NodeJS.ProcessEnv,
): CommandOutcome {
  const { projects, capabilities, scan } = result;
  if (action === "list") {
    const list = listing(projects, parsed, env, workspace, studioRow, {
      priority: (p) => (p.status === "failed" || p.status === "review" ? 0 : 1),
      updated: (p) => p.updatedAt,
      line: (p) => `${p.id}  v${p.version}  ${p.status}  ${p.title}`,
    });
    return { ...list, data: { ...result, projects: list.data } };
  }
  // A scan can create many projects. Never truncate the IDs returned by a write.
  return {
    data: result,
    quietValue: () => projects.map((p) => p.id).join("\n"),
    summary: () => {
      const rows = projects.map((project) => ({
        ...studioRow(project),
        outputs: project.status === "complete" || project.status === "review" ? project.outputs : undefined,
      }));
      const lines = rows.map((p) =>
        terminalText(
          [
            p.id,
            `v${p.version}`,
            p.status,
            `${p.durationMs} ms`,
            p.progress,
            p.error,
            ...p.warnings,
            p.outputs?.master,
            p.title,
          ]
            .filter(Boolean)
            .join("  "),
        ),
      );
      if (scan)
        lines.unshift(
          cliText(
            `Imported ${rows.length} · Skipped ${scan.skipped} · Failed ${scan.failed}`,
            `已导入 ${rows.length} · 跳过 ${scan.skipped} · 失败 ${scan.failed}`,
            env,
          ),
        );
      return { data: { projects: rows, capabilities, scan }, text: lines.join("\n") };
    },
  };
}

export function registerComputerCommands(registry: CommandRegistry): void {
  registry.register({
    family: "computer",
    subcommand: "studio",
    view: "summary",
    inputSchema: StudioRequest,
    summary: cliText(
      "Video Studio edits and exports. Recording controls require a local operator.",
      "视频工作室剪辑和导出。录制控制仅供本地操作员使用。",
    ),
    usage: "ramulus computer studio --input <json|file|-> [--workspace <id>] [--json] [--full]",
    examples: [
      "ramulus schema computer studio --json",
      'ramulus computer studio --input \'{"action":"get","id":"vs-demo"}\' --json --output-version 2',
      'ramulus computer studio --input \'{"action":"get","id":"vs-demo"}\' --full --json',
      "ramulus computer studio --input request.json --json",
    ],
    flags: [
      {
        name: "input",
        type: "string",
        description: cliText("Studio request JSON, file or - for stdin", "Studio 请求 JSON、文件或 - 标准输入"),
      },
      {
        name: "workspace",
        type: "string",
        description: cliText(
          "Workspace ID. Reads also accept current or branch:<name>.",
          "工作区 ID。查询也支持 current 或 branch:<名称>。",
        ),
      },
      {
        name: "limit",
        type: "integer",
        description: cliText(
          "List only. Summaries show up to 10 projects by default.",
          "仅用于 list。摘要默认显示最多 10 个工程。",
        ),
      },
    ],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      if (
        args.length ||
        ["input", "workspace", "host", "limit"].some((name) => (parsed.flags.get(name)?.length ?? 0) > 1)
      )
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "studio_invalid_request",
          message: cliText(
            "Pass one Studio action in --input. Omit positional arguments and repeated options.",
            "请用 --input 指定一个工作室操作，移除位置参数和重复选项。",
            env,
          ),
        });
      const input = StudioRequest.safeParse(readJsonInput(parsed));
      const explicit = flagStr(parsed, "workspace");
      const selector = explicit ?? env.RAMULUS_WORKSPACE_ID;
      if (!input.success || !selector)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "studio_invalid_request",
          message: cliText("Provide a workspace and a valid Studio request", "请提供工作区和有效的 Studio 请求", env),
        });
      const action = input.data.action;
      if (listLimit(parsed) !== undefined && action !== "list")
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_limit",
          message: cliText("Use --limit only with list.", "只有 list 支持 --limit。", env),
        });
      const read = action === "list" || action === "get";
      if (!read && (selector === "current" || selector.startsWith("branch:")))
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_workspace",
          message: cliText("Use a workspace ID for writes.", "写入时请指定工作区 ID。", env),
        });
      const target = await resolveComputerTarget(parsed, env);
      try {
        if (!explicit && !target.local)
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "missing_workspace",
            message: cliText("Select a workspace on the target Host.", "请指定目标 Host 上的工作区。", env),
          });
        const ws = read ? await runComputer(() => selectWorkspace(selector, target, env)) : selector;
        const result = await runComputer(() => target.client.studio(ws, input.data));
        return studioOutcome(result, action, ws, parsed, env);
      } finally {
        target.close();
      }
    },
  });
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
    summary: "List observable windows and displays",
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

  registry.register({
    family: "computer",
    subcommand: "display windows",
    flags: [{ name: "id", aliases: ["display"], type: "string", description: "Resource ID" }],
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
    summary: "Launch an app or open a URL on an existing display",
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
              message: "Launching apps on a display is not supported by this Host",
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
    flags: [{ name: "session", aliases: ["target", "id"], type: "string", description: "Session ID or target" }],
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
    view: "summary",
    examples: ["ramulus computer inspect <sessionId> --query Save --max-elements 10"],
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
          summary: () => {
            const { sessionId, targetId, revision, geometryEpoch, screenshotPath, unchanged, snapshotId } = clean;
            const all = clean.elements ?? [];
            const elements = all.slice(0, maxElements ?? 10).map((e) => ({
              token: e.token,
              role: e.role,
              name: e.isPassword ? "[sensitive]" : preview(e.title || e.label || ""),
              enabled: e.enabled,
              focused: e.focused,
            }));
            const truncated = all.length > elements.length;
            const data = {
              sessionId,
              targetId,
              revision,
              geometryEpoch,
              snapshotId,
              unchanged,
              elements,
              total: all.length,
              truncated,
              screenshotPath,
              hasDiff: clean.diff != null,
            };
            return {
              data,
              text: [
                `session=${sessionId} target=${targetId} rev=${revision} epoch=${geometryEpoch} elements=${elements.length}/${all.length}`,
                ...elements.map((e) =>
                  [e.token, e.role, e.name, e.enabled === false ? "disabled" : "", e.focused ? "focused" : ""]
                    .filter(Boolean)
                    .join("  "),
                ),
                ...(truncated ? [`--max-elements ${all.length}`] : []),
                ...(unchanged ? ["unchanged"] : []),
                ...(data.hasDiff ? ["diff · --full --json"] : []),
                ...(screenshotPath ? [screenshotPath] : []),
              ]
                .map(terminalText)
                .join("\n"),
            };
          },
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
      "ramulus computer act <target> --token <tok> --op click|double-click|right-click|set-value|focus|menu [--value <v>] [--menu-path <p>] [--epoch <n>] [--observe-after none|ax_diff|frame|both] [--settle-ms <ms>] [--max-edge <px>] [--observed-frame-seq <n>] [--expected-geometry-epoch <n>] [--json]",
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
      ...LIVE_OBSERVE_AND_FENCE_FLAGS,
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
      const observeAfter = parseObserveAfterOptions(parsed);
      const fence = parseFrameFenceOptions(parsed);
      const epoch = flagInt(parsed, "epoch") ?? fence.expectedGeometryEpoch;
      const target = await resolveComputerTarget(parsed, env);
      try {
        const { sessionId, res } = await runComputer(async () => {
          const sid = await resolveSessionId(target.client, targetArg, env);
          const result: ComputerActResult = await target.client.computer.act(sid, {
            token,
            op: op as "click" | "double-click" | "right-click" | "set-value" | "focus" | "menu",
            ...(value !== undefined ? { value } : {}),
            ...(menuPath ? { menuPath } : {}),
            ...(epoch !== undefined ? { geometryEpoch: epoch } : {}),
            ...fence,
            ...(observeAfter ? { observeAfter } : {}),
          });
          return { sessionId: sid, res: result };
        });
        const clean = sanitizeActionResult(sessionId, res);
        return {
          data: clean,
          renderText: () =>
            `${clean.status}${clean.effect ? ` (${clean.effect})` : ""}${clean.observe?.framePath ? ` frame=${clean.observe.framePath}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "control take",
    flags: [{ name: "session", aliases: ["target", "id"], type: "string", description: "Session ID or target" }],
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

  // 6. click | move | type | key | hotkey | scroll | drag
  registry.register({
    family: "computer",
    subcommand: "click",
    summary: "Click at normalized (0..1) coordinates with geometryEpoch fence",
    usage:
      "ramulus computer click <target> --nx <0..1> --ny <0..1> [--epoch <n>] [--button left|right|middle] [--click-count 1|2|3] [--modifiers meta,shift] [--lease-id <id>] [--observe-after none|ax_diff|frame|both] [--settle-ms <ms>] [--max-edge <px>] [--observed-frame-seq <n>] [--expected-geometry-epoch <n>] [--json]",
    flags: [
      { name: "nx", type: "string", required: true, description: "Normalized X coordinate (0..1)" },
      { name: "ny", type: "string", required: true, description: "Normalized Y coordinate (0..1)" },
      { name: "epoch", type: "integer", description: "Expected geometryEpoch fence" },
      { name: "button", type: "string", description: "left | right | middle" },
      { name: "click-count", type: "integer", description: "1 | 2 | 3" },
      { name: "modifiers", type: "string", description: "Comma-separated: meta,ctrl,alt,shift" },
      INPUT_LEASE_FLAG,
      ...LIVE_OBSERVE_AND_FENCE_FLAGS,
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
      const observeAfter = parseObserveAfterOptions(parsed);
      const fence = parseFrameFenceOptions(parsed);
      const explicitEpoch = flagInt(parsed, "epoch") ?? fence.expectedGeometryEpoch;
      const lease = inputLease(parsed, env);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const { sessionId, res } = await runComputer(async () => {
          const [sid, epoch]: [string, number] =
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
            ...fence,
          });
          const result = await target.client.computer.input(sid, {
            action,
            ...lease,
            ...fence,
            ...(observeAfter ? { observeAfter } : {}),
          });
          return { sessionId: sid, res: result };
        });
        const clean = sanitizeActionResult(sessionId, res);
        return {
          data: clean,
          renderText: () =>
            `click ${clean.status}${clean.observe?.framePath ? ` frame=${clean.observe.framePath}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "move",
    summary: "Move pointer to normalized (0..1) coordinates with geometryEpoch fence",
    usage:
      "ramulus computer move <target> --nx <0..1> --ny <0..1> [--epoch <n>] [--modifiers meta,shift] [--lease-id <id>] [--observe-after none|ax_diff|frame|both] [--settle-ms <ms>] [--max-edge <px>] [--observed-frame-seq <n>] [--expected-geometry-epoch <n>] [--json]",
    flags: [
      { name: "nx", type: "string", required: true, description: "Normalized X coordinate (0..1)" },
      { name: "ny", type: "string", required: true, description: "Normalized Y coordinate (0..1)" },
      { name: "epoch", type: "integer", description: "Expected geometryEpoch fence" },
      { name: "modifiers", type: "string", description: "Comma-separated: meta,ctrl,alt,shift" },
      INPUT_LEASE_FLAG,
      ...LIVE_OBSERVE_AND_FENCE_FLAGS,
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer move <target> --nx <0..1> --ny <0..1>");
      const nx = parseNormCoord(parsed, "nx");
      const ny = parseNormCoord(parsed, "ny");
      const modifiers = parseModifiers(parsed);
      const observeAfter = parseObserveAfterOptions(parsed);
      const fence = parseFrameFenceOptions(parsed);
      const explicitEpoch = flagInt(parsed, "epoch") ?? fence.expectedGeometryEpoch;
      const lease = inputLease(parsed, env);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const { sessionId, res } = await runComputer(async () => {
          const [sid, epoch]: [string, number] =
            explicitEpoch !== undefined && COMPUTER_SESSION_ID_RE.test(targetArg)
              ? [targetArg, explicitEpoch]
              : await resolveSession(target.client, targetArg, env, { openIfMissing: !lease.leaseId }).then(
                  (s): [string, number] => [s.id, explicitEpoch ?? s.target.geometryEpoch],
                );
          const action = ComputerInputAction.parse({
            kind: "pointer_move",
            nx,
            ny,
            geometryEpoch: epoch,
            ...(modifiers ? { modifiers } : {}),
            ...fence,
          });
          const result = await target.client.computer.input(sid, {
            action,
            ...lease,
            ...fence,
            ...(observeAfter ? { observeAfter } : {}),
          });
          return { sessionId: sid, res: result };
        });
        const clean = sanitizeActionResult(sessionId, res);
        return {
          data: clean,
          renderText: () =>
            `move ${clean.status}${clean.observe?.framePath ? ` frame=${clean.observe.framePath}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "type",
    summary: "Commit Unicode/IME text into a target",
    usage:
      "ramulus computer type <target> --text <str> [--stdin] [--lease-id <id>] [--observe-after none|ax_diff|frame|both] [--settle-ms <ms>] [--max-edge <px>] [--observed-frame-seq <n>] [--expected-geometry-epoch <n>] [--json]",
    flags: [
      { name: "text", type: "string", description: "Unicode text to type" },
      { name: "stdin", type: "boolean", description: "Read text from stdin" },
      INPUT_LEASE_FLAG,
      ...LIVE_OBSERVE_AND_FENCE_FLAGS,
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needTargetArg(parsed, args, "ramulus computer type <target> --text <str>");
      const text = readTextOption(parsed, args.slice(1).join(" ").trim() || undefined);
      if (!text) {
        throw new CliError({ exitCode: EXIT_USAGE, code: "missing_text", message: "Provide --text <str> or --stdin" });
      }
      const observeAfter = parseObserveAfterOptions(parsed);
      const fence = parseFrameFenceOptions(parsed);
      const parsedAction = ComputerInputAction.safeParse({ kind: "text", text, ...fence });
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
        const { sessionId, res } = await runComputer(async () => {
          const sid = await resolveSessionId(target.client, targetArg, env, { openIfMissing: !lease.leaseId });
          const result = await target.client.computer.input(sid, {
            action: parsedAction.data,
            ...lease,
            ...fence,
            ...(observeAfter ? { observeAfter } : {}),
          });
          return { sessionId: sid, res: result };
        });
        const clean = sanitizeActionResult(sessionId, res);
        return {
          data: clean,
          renderText: () =>
            `type ${clean.status}${clean.observe?.framePath ? ` frame=${clean.observe.framePath}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "key",
    summary: "Press a single key with optional modifiers",
    usage:
      "ramulus computer key <target> --key <key> [--modifiers meta,shift] [--lease-id <id>] [--observe-after none|ax_diff|frame|both] [--settle-ms <ms>] [--max-edge <px>] [--observed-frame-seq <n>] [--expected-geometry-epoch <n>] [--json]",
    flags: [
      { name: "key", type: "string", required: true, description: "Key name (e.g. Return, Escape, Tab, a)" },
      { name: "modifiers", type: "string", description: "Comma-separated: meta,ctrl,alt,shift" },
      INPUT_LEASE_FLAG,
      ...LIVE_OBSERVE_AND_FENCE_FLAGS,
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
      const observeAfter = parseObserveAfterOptions(parsed);
      const fence = parseFrameFenceOptions(parsed);
      const action = ComputerInputAction.parse({
        kind: "key_press",
        key,
        ...(modifiers ? { modifiers } : {}),
        ...fence,
      });
      const lease = inputLease(parsed, env);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const { sessionId, res } = await runComputer(async () => {
          const sid = await resolveSessionId(target.client, targetArg, env, { openIfMissing: !lease.leaseId });
          const result = await target.client.computer.input(sid, {
            action,
            ...lease,
            ...fence,
            ...(observeAfter ? { observeAfter } : {}),
          });
          return { sessionId: sid, res: result };
        });
        const clean = sanitizeActionResult(sessionId, res);
        return {
          data: clean,
          renderText: () =>
            `key ${key} ${clean.status}${clean.observe?.framePath ? ` frame=${clean.observe.framePath}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "hotkey",
    summary: "Send a key chord (e.g. --keys meta+shift+p)",
    usage:
      "ramulus computer hotkey <target> --keys <a+b> [--lease-id <id>] [--observe-after none|ax_diff|frame|both] [--settle-ms <ms>] [--max-edge <px>] [--observed-frame-seq <n>] [--expected-geometry-epoch <n>] [--json]",
    flags: [
      { name: "keys", type: "string", required: true, description: "Key chord joined by + (e.g. meta+shift+p)" },
      INPUT_LEASE_FLAG,
      ...LIVE_OBSERVE_AND_FENCE_FLAGS,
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
      const observeAfter = parseObserveAfterOptions(parsed);
      const fence = parseFrameFenceOptions(parsed);
      const action = ComputerInputAction.parse({ kind: "hotkey", keys, ...fence });
      const lease = inputLease(parsed, env);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const { sessionId, res } = await runComputer(async () => {
          const sid = await resolveSessionId(target.client, targetArg, env, { openIfMissing: !lease.leaseId });
          const result = await target.client.computer.input(sid, {
            action,
            ...lease,
            ...fence,
            ...(observeAfter ? { observeAfter } : {}),
          });
          return { sessionId: sid, res: result };
        });
        const clean = sanitizeActionResult(sessionId, res);
        return {
          data: clean,
          renderText: () =>
            `hotkey ${keys.join("+")} ${clean.status}${clean.observe?.framePath ? ` frame=${clean.observe.framePath}` : ""}`,
        };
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
      "ramulus computer scroll <target> --nx <0..1> --ny <0..1> --dx <n> --dy <n> [--epoch <n>] [--lease-id <id>] [--observe-after none|ax_diff|frame|both] [--settle-ms <ms>] [--max-edge <px>] [--observed-frame-seq <n>] [--expected-geometry-epoch <n>] [--json]",
    flags: [
      { name: "nx", type: "string", required: true, description: "Normalized X coordinate (0..1)" },
      { name: "ny", type: "string", required: true, description: "Normalized Y coordinate (0..1)" },
      { name: "dx", type: "string", description: "Horizontal scroll delta" },
      { name: "dy", type: "string", description: "Vertical scroll delta" },
      { name: "epoch", type: "integer", description: "Expected geometryEpoch fence" },
      INPUT_LEASE_FLAG,
      ...LIVE_OBSERVE_AND_FENCE_FLAGS,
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
      const observeAfter = parseObserveAfterOptions(parsed);
      const fence = parseFrameFenceOptions(parsed);
      const explicitEpoch = flagInt(parsed, "epoch") ?? fence.expectedGeometryEpoch;
      const lease = inputLease(parsed, env);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const { sessionId, res } = await runComputer(async () => {
          const [sid, epoch]: [string, number] =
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
            ...fence,
          });
          const result = await target.client.computer.input(sid, {
            action,
            ...lease,
            ...fence,
            ...(observeAfter ? { observeAfter } : {}),
          });
          return { sessionId: sid, res: result };
        });
        const clean = sanitizeActionResult(sessionId, res);
        return {
          data: clean,
          renderText: () =>
            `scroll ${clean.status}${clean.observe?.framePath ? ` frame=${clean.observe.framePath}` : ""}`,
        };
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
      "ramulus computer drag <target> --nx <0..1> --ny <0..1> --to-nx <0..1> --to-ny <0..1> [--button left|right|middle] [--epoch <n>] [--lease-id <id>] [--observe-after none|ax_diff|frame|both] [--settle-ms <ms>] [--max-edge <px>] [--observed-frame-seq <n>] [--expected-geometry-epoch <n>] [--json]",
    flags: [
      { name: "nx", type: "string", required: true, description: "Start normalized X coordinate (0..1)" },
      { name: "ny", type: "string", required: true, description: "Start normalized Y coordinate (0..1)" },
      { name: "to-nx", type: "string", required: true, description: "End normalized X coordinate (0..1)" },
      { name: "to-ny", type: "string", required: true, description: "End normalized Y coordinate (0..1)" },
      { name: "button", type: "string", description: "left | right | middle" },
      { name: "epoch", type: "integer", description: "Expected geometryEpoch fence" },
      INPUT_LEASE_FLAG,
      ...LIVE_OBSERVE_AND_FENCE_FLAGS,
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
      const observeAfter = parseObserveAfterOptions(parsed);
      const fence = parseFrameFenceOptions(parsed);
      const explicitEpoch = flagInt(parsed, "epoch") ?? fence.expectedGeometryEpoch;
      const lease = inputLease(parsed, env);
      const target = await resolveComputerTarget(parsed, env);
      try {
        const { sessionId, res } = await runComputer(async () => {
          const [sid, epoch]: [string, number] =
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
            ...fence,
          });
          const result = await target.client.computer.input(sid, {
            action,
            ...lease,
            ...fence,
            ...(observeAfter ? { observeAfter } : {}),
          });
          return { sessionId: sid, res: result };
        });
        const clean = sanitizeActionResult(sessionId, res);
        return {
          data: clean,
          renderText: () =>
            `drag ${clean.status}${clean.observe?.framePath ? ` frame=${clean.observe.framePath}` : ""}`,
        };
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
    flags: [{ name: "session", aliases: ["target", "id"], type: "string", description: "Session ID or target" }],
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
    view: "list",
    summary: "List active Computer sessions on this Host",
    usage: "ramulus computer session list [--json]",
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, env }) => {
      const target = await resolveComputerTarget(parsed, env);
      try {
        const sessions = await runComputer(() => target.client.computer.listSessions());
        return {
          ...listing(
            sessions,
            parsed,
            env,
            target.label,
            (s) => ({
              id: s.id,
              status: s.state,
              mode: s.mode,
              targetId: s.targetId,
              preempted: s.preempted,
              title: preview(s.customTitle || s.target.label),
            }),
            { line: (s) => [s.id, s.targetId, s.mode, s.preempted ? "preempted" : s.status, s.title].join("  ") },
          ),
          renderText: (data) =>
            (data as typeof sessions)
              .map(
                (s) =>
                  `${s.id}  ${s.state}${s.mode === "live" ? `  mode=live(${s.liveSubMode ?? "guide"})` : ""}${s.preempted ? "  [preempted]" : ""}  ${s.customTitle || s.target.label}${s.name ? ` [${s.name}]` : ""}  target=${s.targetId}`,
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
    aliases: ["open"],
    summary: "Open a Computer session for an existing window or display",
    usage:
      "ramulus computer session open <targetId> [--mode background|live] [--live-sub-mode guide|act] [--workspace <id>] [--name <slug>] [--reuse] [--title <label>] [--lifecycle task|workspace] [--quality auto|sharp|smooth|saver] [--isolation background_only|allow_foreground] [--json]",
    flags: [
      { name: "mode", type: "string", description: "Session mode: background (default) | live (opt-in)" },
      {
        name: "live-sub-mode",
        aliases: ["sub-mode"],
        type: "string",
        description: "Live sub-mode: guide (default) | act (for --mode live)",
      },
      { name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      { name: "name", type: "string", description: "Logical session name" },
      { name: "reuse", type: "boolean", description: "Reuse a live session with the same --name and target" },
      { name: "title", type: "string", description: "Custom display title" },
      { name: "lifecycle", type: "string", description: "task | workspace" },
      { name: "quality", type: "string", description: "auto | sharp | smooth | saver" },
      {
        name: "isolation",
        type: "string",
        description: "background_only | allow_foreground",
      },
    ],
    mutating: true,
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const targetId = needTargetArg(parsed, args, "ramulus computer session open <targetId>");
      const workspaceId = flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID ?? null;
      const name = flagStr(parsed, "name");
      const customTitle = flagStr(parsed, "title");
      const lifecycle = flagStr(parsed, "lifecycle");
      const quality = flagStr(parsed, "quality");
      const requestedIsolation = flagStr(parsed, "isolation");
      const isolation = requestedIsolation === "smart" ? "background_only" : requestedIsolation;
      const rawMode = flagStr(parsed, "mode");
      const rawLiveSubMode = flagStr(parsed, "live-sub-mode", "sub-mode");
      const parsedMode = rawMode !== undefined ? ComputerSessionMode.safeParse(rawMode) : null;
      if (parsedMode && !parsedMode.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--mode must be background or live",
        });
      }
      const parsedLiveSubMode = rawLiveSubMode !== undefined ? ComputerLiveSubMode.safeParse(rawLiveSubMode) : null;
      if (parsedLiveSubMode && !parsedLiveSubMode.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--live-sub-mode must be guide or act",
        });
      }
      if (parsedLiveSubMode?.success && parsedMode?.data === "background") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--live-sub-mode cannot be combined with --mode background",
        });
      }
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
      if (isolation !== undefined && isolation !== "background_only" && isolation !== "allow_foreground") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--isolation must be background_only or allow_foreground",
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
            ...(parsedMode?.success ? { mode: parsedMode.data } : {}),
            ...(parsedLiveSubMode?.success ? { liveSubMode: parsedLiveSubMode.data } : {}),
          }),
        );
        return {
          data: sess,
          renderText: () =>
            `${sess.id}  ${sess.state}${sess.mode === "live" ? `  mode=live(${sess.liveSubMode ?? "guide"})` : ""}  ${sess.customTitle || sess.target.label}`,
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
    flags: [{ name: "session", aliases: ["target", "id"], type: "string", description: "Session ID or target" }],
    summary: "Close a Computer session and release its streams and control lease",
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
    flags: [{ name: "session", aliases: ["target", "id"], type: "string", description: "Session ID or target" }],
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

  // 13. live open|annotate|clear|mode|handoff-bg|barge-in|frame|telemetry
  registry.register({
    family: "computer",
    subcommand: "live open",
    aliases: ["live-open"],
    summary: "Open an opt-in Live Co-Presence Computer session (defaults to guide sub-mode)",
    usage:
      "ramulus computer live open <targetId> [--sub-mode guide|act] [--workspace <id>] [--name <slug>] [--reuse] [--title <label>] [--lifecycle task|workspace] [--quality auto|sharp|smooth|saver] [--json]",
    flags: [
      {
        name: "sub-mode",
        aliases: ["live-sub-mode"],
        type: "string",
        description: "Live sub-mode: guide (default) | act",
      },
      { name: "workspace", type: "string", description: "Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      { name: "name", type: "string", description: "Logical session name" },
      { name: "reuse", type: "boolean", description: "Reuse an existing live session with the same --name and target" },
      { name: "title", type: "string", description: "Custom display title" },
      { name: "lifecycle", type: "string", description: "task | workspace" },
      { name: "quality", type: "string", description: "auto | sharp | smooth | saver" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const targetId = needTargetArg(parsed, args, "ramulus computer live open <targetId> [--sub-mode guide|act]");
      const rawSubMode = flagStr(parsed, "sub-mode", "live-sub-mode");
      const parsedSubMode = rawSubMode !== undefined ? ComputerLiveSubMode.safeParse(rawSubMode) : null;
      if (parsedSubMode && !parsedSubMode.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--sub-mode must be guide or act",
        });
      }
      const workspaceId = flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID ?? null;
      const name = flagStr(parsed, "name");
      const customTitle = flagStr(parsed, "title");
      const lifecycle = flagStr(parsed, "lifecycle");
      const quality = flagStr(parsed, "quality");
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
      const target = await resolveComputerTarget(parsed, env);
      try {
        const sess = await runComputer(() =>
          target.client.computer.openSession(targetId, {
            workspaceId,
            agentId: env.RAMULUS_AGENT_ID ?? null,
            mode: "live",
            ...(parsedSubMode?.success ? { liveSubMode: parsedSubMode.data } : {}),
            ...(name !== undefined ? { name } : {}),
            ...(customTitle !== undefined ? { customTitle } : {}),
            ...(lifecycle ? { lifecycle } : isAgentMode(env) ? { lifecycle: "task" as const } : {}),
            ...(flagBool(parsed, "reuse") ? { reuse: true } : {}),
            ...(quality ? { qualityPreset: quality } : {}),
          }),
        );
        return {
          data: sess,
          renderText: () =>
            `${sess.id}  ${sess.state}  mode=live(${sess.liveSubMode ?? "guide"})  ${sess.customTitle || sess.target.label}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "live annotate",
    aliases: ["annotate"],
    summary: "Upsert normalized desktop guide annotations onto a Live Computer overlay",
    usage:
      "ramulus computer live annotate <sessionId> [--kind circle|rect|arrow|label|highlight|confirm_ring --nx <0..1> --ny <0..1>] [--nw <0..1>] [--nh <0..1>] [--to-nx <0..1>] [--to-ny <0..1>] [--label <text>] [--color <color>] [--ttl-ms <ms>] [--confirm-timeout-ms <ms>] [--id <id>] [--epoch <n>] [--replace] [--input <annotations.json|->] [--observed-frame-seq <n>] [--expected-geometry-epoch <n>] [--json]",
    flags: [
      {
        name: "kind",
        type: "string",
        description: "circle | rect | arrow | label | highlight | confirm_ring",
      },
      { name: "nx", type: "string", description: "Normalized origin X coordinate (0..1)" },
      { name: "ny", type: "string", description: "Normalized origin Y coordinate (0..1)" },
      { name: "nw", type: "string", description: "Optional normalized width (0..1)" },
      { name: "nh", type: "string", description: "Optional normalized height (0..1)" },
      { name: "to-nx", type: "string", description: "Optional normalized arrow target X (0..1)" },
      { name: "to-ny", type: "string", description: "Optional normalized arrow target Y (0..1)" },
      { name: "label", type: "string", description: "Optional annotation label (max 160 chars)" },
      { name: "color", type: "string", description: "Optional hex/CSS color (e.g. #ff6b35)" },
      { name: "ttl-ms", type: "integer", description: "Optional lifetime in ms (0..60000)" },
      {
        name: "confirm-timeout-ms",
        type: "integer",
        description: "Optional confirm_ring countdown in ms (100..30000)",
      },
      { name: "id", type: "string", description: "Optional annotation ID (auto-generated if omitted)" },
      { name: "epoch", type: "integer", description: "Optional annotation geometryEpoch" },
      { name: "replace", type: "boolean", description: "Replace all active annotations on the session" },
      { name: "input", type: "string", description: "JSON file or '-' containing annotations[] or upsert request" },
      {
        name: "observed-frame-seq",
        type: "integer",
        description: "Monotonic frame sequence anchor for stale-frame protection",
      },
      {
        name: "expected-geometry-epoch",
        type: "integer",
        description: "Expected geometryEpoch fence for stale-frame protection",
      },
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needSessionPositional(
        args,
        "ramulus computer live annotate <sessionId> --kind <kind> --nx <0..1> --ny <0..1>",
      );
      const fence = parseFrameFenceOptions(parsed);
      const replaceFlag = flagBool(parsed, "replace");
      let payloadInput: unknown;

      if (parsed.flags.has("input")) {
        const raw = readJsonInput(parsed);
        if (Array.isArray(raw)) {
          payloadInput = {
            annotations: raw,
            ...(replaceFlag ? { replace: true } : {}),
            ...fence,
          };
        } else if (raw && typeof raw === "object") {
          const obj = raw as Record<string, unknown>;
          payloadInput = {
            ...obj,
            ...(replaceFlag ? { replace: true } : {}),
            ...fence,
          };
        } else {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_input",
            message: "--input must be a JSON annotations array or overlay upsert request object",
          });
        }
      } else {
        const rawKind = flagStr(parsed, "kind");
        const parsedKind = rawKind !== undefined ? ComputerLiveAnnotationKind.safeParse(rawKind) : null;
        if (!parsedKind?.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_flag",
            message: "--kind must be circle, rect, arrow, label, highlight, or confirm_ring",
          });
        }
        const nx = parseNormCoord(parsed, "nx");
        const ny = parseNormCoord(parsed, "ny");
        const nw = parseNormCoordOptional(parsed, "nw");
        const nh = parseNormCoordOptional(parsed, "nh");
        const toNx = parseNormCoordOptional(parsed, "to-nx");
        const toNy = parseNormCoordOptional(parsed, "to-ny");
        const label = flagStr(parsed, "label");
        const color = flagStr(parsed, "color");
        const ttlMs = parseNonNegIntFlag(parsed, "ttl-ms");
        const confirmTimeoutMs = parseNonNegIntFlag(parsed, "confirm-timeout-ms");
        const annotationEpoch = parseNonNegIntFlag(parsed, "epoch") ?? fence.expectedGeometryEpoch;
        const id = flagStr(parsed, "id")?.trim() || `ann-${Date.now()}`;

        const single = ComputerLiveAnnotation.safeParse({
          id,
          kind: parsedKind.data,
          nx,
          ny,
          ...(nw !== undefined ? { nw } : {}),
          ...(nh !== undefined ? { nh } : {}),
          ...(toNx !== undefined ? { toNx } : {}),
          ...(toNy !== undefined ? { toNy } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(color !== undefined ? { color } : {}),
          ...(ttlMs !== undefined ? { ttlMs } : {}),
          ...(confirmTimeoutMs !== undefined ? { confirmTimeoutMs } : {}),
          ...(annotationEpoch !== undefined ? { geometryEpoch: annotationEpoch } : {}),
        });
        if (!single.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_annotation",
            message: single.error.issues[0]?.message ?? "Invalid annotation parameters",
          });
        }
        payloadInput = {
          annotations: [single.data],
          ...(replaceFlag ? { replace: true } : {}),
          ...fence,
        };
      }

      const payload = ComputerLiveOverlayUpsertRequest.safeParse(payloadInput);
      if (!payload.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_annotation",
          message: payload.error.issues[0]?.message ?? "Invalid live overlay upsert payload",
        });
      }

      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.upsertAnnotations(sessionId, payload.data);
        });
        return {
          data: res,
          renderText: () => `annotations count=${res.count} epoch=${res.geometryEpoch}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "live clear",
    aliases: ["annotations-clear"],
    summary: "Clear active Live desktop overlay annotations on a Computer session",
    usage: "ramulus computer live clear <sessionId> [--ids <id1,id2>] [--json]",
    flags: [
      {
        name: "ids",
        type: "string",
        description: "Comma-separated annotation IDs to clear (omit to clear all)",
      },
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needSessionPositional(args, "ramulus computer live clear <sessionId> [--ids <id1,id2>]");
      const rawIds = flagStr(parsed, "ids");
      const ids =
        rawIds !== undefined
          ? rawIds
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      if (parsed.flags.has("ids") && (!ids || ids.length === 0)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--ids must contain at least one non-empty annotation ID",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.clearAnnotations(sessionId, ids);
        });
        return {
          data: res,
          renderText: () => `cleared=${res.cleared}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "live mode",
    aliases: ["mode"],
    summary: "Transfer a Computer session between background and live modes (or switch guide/act sub-mode)",
    usage:
      "ramulus computer live mode <sessionId> --to background|live [--sub-mode guide|act] [--target <targetId>] [--reason <text>] [--json]",
    flags: [
      { name: "to", type: "string", required: true, description: "Target mode: background | live" },
      {
        name: "sub-mode",
        aliases: ["live-sub-mode"],
        type: "string",
        description: "Live sub-mode: guide | act (for --to live)",
      },
      { name: "target", type: "string", description: "Optional target window/display ID for the transferred session" },
      { name: "reason", type: "string", description: "Optional reason for the mode transition" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needSessionPositional(
        args,
        "ramulus computer live mode <sessionId> --to background|live [--sub-mode guide|act]",
      );
      const rawTo = flagStr(parsed, "to");
      const parsedTo = rawTo !== undefined ? ComputerSessionMode.safeParse(rawTo) : null;
      if (!parsedTo?.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--to must be background or live",
        });
      }
      const rawSubMode = flagStr(parsed, "sub-mode", "live-sub-mode");
      const parsedSubMode = rawSubMode !== undefined ? ComputerLiveSubMode.safeParse(rawSubMode) : null;
      if (parsedSubMode && !parsedSubMode.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--sub-mode must be guide or act",
        });
      }
      if (parsedSubMode?.success && parsedTo.data === "background") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--sub-mode cannot be combined with --to background",
        });
      }
      const nextTargetId = flagStr(parsed, "target");
      const reason = flagStr(parsed, "reason");
      const req = ComputerLiveModeTransferRequest.safeParse({
        mode: parsedTo.data,
        ...(parsedSubMode?.success ? { liveSubMode: parsedSubMode.data } : {}),
        ...(nextTargetId ? { targetId: nextTargetId } : {}),
        ...(reason !== undefined ? { reason } : {}),
      });
      if (!req.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: req.error.issues[0]?.message ?? "Invalid mode transfer parameters",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const sess = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.transferMode(sessionId, req.data);
        });
        return {
          data: sess,
          renderText: () =>
            `${sess.id}  mode=${sess.mode ?? req.data.mode}${sess.liveSubMode ? `(${sess.liveSubMode})` : ""}  state=${sess.state}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "live handoff-bg",
    aliases: ["handoff-bg"],
    summary: "Transfer a Live Computer session cleanly into Background mode",
    usage: "ramulus computer live handoff-bg <sessionId> [--target <targetId>] [--reason <text>] [--json]",
    flags: [
      { name: "target", type: "string", description: "Optional background-capable target window/display ID" },
      { name: "reason", type: "string", description: "Optional reason for transferring to background" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needSessionPositional(
        args,
        "ramulus computer live handoff-bg <sessionId> [--target <targetId>] [--reason <text>]",
      );
      const nextTargetId = flagStr(parsed, "target");
      const reason = flagStr(parsed, "reason");
      const req = ComputerLiveModeTransferRequest.safeParse({
        mode: "background",
        ...(nextTargetId ? { targetId: nextTargetId } : {}),
        ...(reason !== undefined ? { reason } : {}),
      });
      if (!req.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: req.error.issues[0]?.message ?? "Invalid handoff-bg parameters",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const sess = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.transferMode(sessionId, req.data);
        });
        return {
          data: sess,
          renderText: () => `${sess.id}  mode=${sess.mode ?? "background"}  target=${sess.targetId}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "live barge-in",
    aliases: ["barge-in"],
    summary: "Trigger immediate voice/manual barge-in pause on a Live Computer session",
    usage: "ramulus computer live barge-in <sessionId> [--reason <text>] [--json]",
    flags: [{ name: "reason", type: "string", description: "Optional reason for barge-in pause" }],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needSessionPositional(args, "ramulus computer live barge-in <sessionId> [--reason <text>]");
      const reason = flagStr(parsed, "reason");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.triggerBargeIn(sessionId, reason);
        });
        return {
          data: res,
          renderText: () => `barge-in session=${res.sessionId} paused=${res.paused}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "live frame",
    aliases: ["ai-frame"],
    summary: "Capture the latest blackout-masked AI vision frame and FrameAnchor (saved to file)",
    usage: "ramulus computer live frame <sessionId> [--max-edge <px>] [--output <path>] [--json]",
    flags: [
      { name: "max-edge", type: "integer", description: "Max long-edge pixels (256..2048)" },
      {
        name: "output",
        aliases: ["out"],
        type: "string",
        description: "Optional destination file path (defaults to session-private temp file)",
      },
    ],
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needSessionPositional(
        args,
        "ramulus computer live frame <sessionId> [--max-edge <px>] [--output <path>]",
      );
      const maxEdge = parsed.flags.has("max-edge") ? flagInt(parsed, "max-edge") : undefined;
      if (maxEdge !== undefined && (maxEdge < 256 || maxEdge > 2048)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--max-edge must be an integer in 256..2048",
        });
      }
      const explicitOutput = flagStr(parsed, "output", "out");
      if ((parsed.flags.has("output") || parsed.flags.has("out")) && !explicitOutput?.trim()) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--output must be a non-empty file path",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const { sessionId, res } = await runComputer(async () => {
          const sid = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          const frame = await target.client.computer.getAiVisionFrame(
            sid,
            maxEdge !== undefined ? { maxEdge } : undefined,
          );
          return { sessionId: sid, res: frame };
        });
        const { frameBase64, ...rest } = res;
        const framePath = frameBase64
          ? writePrivateFrameBytes(
              sessionId,
              frameBase64,
              res.mimeType,
              `ai-frame-seq${res.anchor.frameSeq}`,
              explicitOutput?.trim(),
            )
          : null;
        const clean = { ...rest, framePath };
        return {
          data: clean,
          renderText: () =>
            `session=${sessionId} seq=${clean.anchor.frameSeq} epoch=${clean.anchor.geometryEpoch} ${clean.width}x${clean.height}${clean.framePath ? ` path=${clean.framePath}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "live telemetry",
    aliases: ["telemetry"],
    summary: "Inspect Computer loop latency telemetry and summary percentiles",
    usage: "ramulus computer live telemetry [sessionId] [--session <id>] [--limit <n>] [--json]",
    flags: [
      { name: "session", type: "string", description: "Optional Computer session ID filter" },
      { name: "limit", type: "integer", description: "Maximum number of entries to return (1..500)" },
    ],
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const sessionArg = args[0] ?? flagStr(parsed, "session");
      const limit = parsed.flags.has("limit") ? flagInt(parsed, "limit") : undefined;
      if (limit !== undefined && (limit < 1 || limit > 500)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--limit must be an integer in 1..500",
        });
      }
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          const sessionId = sessionArg
            ? await resolveSessionId(target.client, sessionArg, env, { openIfMissing: false })
            : undefined;
          return target.client.computer.getLoopTelemetry({
            ...(sessionId ? { sessionId } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
        });
        return {
          data: res,
          renderText: () =>
            `entries=${res.summary.count} p50=${res.summary.p50StepMs.toFixed(1)}ms p95=${res.summary.p95StepMs.toFixed(1)}ms avg=${res.summary.avgStepMs.toFixed(1)}ms`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "live start-loop",
    aliases: ["start-loop"],
    summary: "Start the continuous Live Co-Presence runner loop (native Realtime or zero-key standard_agent fallback)",
    usage:
      "ramulus computer live start-loop <sessionId> [--provider auto|standard_agent|openai_realtime|gemini_live|open_vlm] [--model <model>] [--voice <voice>] [--endpoint-url <url>] [--instructions <text>] [--max-fps <1..15>] [--max-edge <768|1024|1280>] [--json]",
    flags: [
      {
        name: "provider",
        type: "string",
        description: "Provider: auto (default) | standard_agent | openai_realtime | gemini_live | open_vlm",
      },
      { name: "model", type: "string", description: "Optional model identifier override" },
      { name: "voice", type: "string", description: "Optional realtime voice preset" },
      { name: "endpoint-url", type: "string", description: "Optional custom realtime WebSocket endpoint URL" },
      {
        name: "instructions",
        type: "string",
        description: "Optional additional system instructions for the live loop",
      },
      { name: "max-fps", type: "integer", description: "Maximum vision pump FPS (1..15)" },
      { name: "max-edge", type: "integer", description: "Max vision frame long-edge pixels (768 | 1024 | 1280)" },
    ],
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needSessionPositional(
        args,
        "ramulus computer live start-loop <sessionId> [--provider auto|standard_agent|openai_realtime|gemini_live|open_vlm]",
      );
      const rawProvider = flagStr(parsed, "provider");
      if (rawProvider !== undefined && !ComputerLiveRunnerProvider.safeParse(rawProvider).success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: "--provider must be auto, standard_agent, openai_realtime, gemini_live, or open_vlm",
        });
      }
      const model = flagStr(parsed, "model");
      const voice = flagStr(parsed, "voice");
      const endpointUrl = flagStr(parsed, "endpoint-url");
      const instructions = flagStr(parsed, "instructions");
      const maxFps = parsed.flags.has("max-fps") ? flagInt(parsed, "max-fps") : undefined;
      const maxEdge = parsed.flags.has("max-edge") ? flagInt(parsed, "max-edge") : undefined;

      const reqParsed = ComputerLiveRunnerStartRequest.safeParse({
        ...(rawProvider !== undefined ? { provider: rawProvider } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(voice !== undefined ? { voice } : {}),
        ...(endpointUrl !== undefined ? { endpointUrl } : {}),
        ...(instructions !== undefined ? { instructions } : {}),
        ...(maxFps !== undefined ? { maxFps } : {}),
        ...(maxEdge !== undefined ? { maxEdge } : {}),
      });
      if (!reqParsed.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_flag",
          message: reqParsed.error.issues[0]?.message ?? "Invalid live start-loop flags",
        });
      }

      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          if (!target.client.computer.startLiveLoop) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Starting a Computer live loop is not supported by this Host",
            });
          }
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.startLiveLoop(sessionId, reqParsed.data);
        });
        return {
          data: res,
          renderText: () =>
            `session=${res.sessionId} running=${res.running} state=${res.state} provider=${res.effectiveProvider ?? "none"}${res.model ? ` model=${res.model}` : ""}${res.degradedReason ? ` degraded=${res.degradedReason}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "live stop-loop",
    aliases: ["stop-loop"],
    summary: "Stop the active Live Co-Presence runner loop for a Computer session",
    usage: "ramulus computer live stop-loop <sessionId> [--json]",
    mutating: true,
    requiredCapabilities: ["computer.act"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needSessionPositional(args, "ramulus computer live stop-loop <sessionId>");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          if (!target.client.computer.stopLiveLoop) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Stopping a Computer live loop is not supported by this Host",
            });
          }
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.stopLiveLoop(sessionId);
        });
        return {
          data: res,
          renderText: () =>
            `session=${res.sessionId} running=${res.running} state=${res.state} frames=${res.framesSent} actions=${res.actionsExecuted}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "live loop-status",
    aliases: ["loop-status"],
    summary: "Inspect the Live Co-Presence runner loop status and counters for a Computer session",
    usage: "ramulus computer live loop-status <sessionId> [--json]",
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, args, env }) => {
      const targetArg = needSessionPositional(args, "ramulus computer live loop-status <sessionId>");
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          if (!target.client.computer.getLiveLoopStatus) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Inspecting Computer live loop status is not supported by this Host",
            });
          }
          const sessionId = await resolveSessionId(target.client, targetArg, env, { openIfMissing: false });
          return target.client.computer.getLiveLoopStatus(sessionId);
        });
        return {
          data: res,
          renderText: () =>
            `session=${res.sessionId} running=${res.running} state=${res.state} provider=${res.effectiveProvider ?? "none"} frames=${res.framesSent} audio=${res.audioChunksSent} actions=${res.actionsExecuted}${res.degradedReason ? ` degraded=${res.degradedReason}` : ""}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "computer",
    subcommand: "live credentials",
    aliases: ["live-credentials"],
    summary: "Show masked read-only Live Realtime provider credential status (never reveals raw keys)",
    usage: "ramulus computer live credentials [--json]",
    requiredCapabilities: ["computer.observe"],
    handler: async ({ parsed, env }) => {
      const target = await resolveComputerTarget(parsed, env);
      try {
        const res = await runComputer(async () => {
          if (!target.client.computer.getLiveCredentials) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Reading Computer live credentials status is not supported by this Host",
            });
          }
          return target.client.computer.getLiveCredentials();
        });
        return {
          data: res,
          renderText: () =>
            `preferred=${res.preferredProvider} standardFallback=${res.standardFallbackReady} openai=${res.openai.configured ? `${res.openai.primaryMasked ?? "configured"} (${res.openai.source})` : "unconfigured"} gemini=${res.gemini.configured ? `${res.gemini.primaryMasked ?? "configured"} (${res.gemini.source})` : "unconfigured"} openVlm=${res.openVlm.configured ? (res.openVlm.endpointUrl ?? "configured") : "unconfigured"}`,
        };
      } finally {
        target.close();
      }
    },
  });
}
