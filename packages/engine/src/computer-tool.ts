// Direct Computer tool for @ramulus/engine: calls Host Computer HTTP routes over persistent keep-alive
// connections without shell/sandbox or Node CLI cold-start overhead, returning inline `observeAfter` frames.
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { performance } from "node:perf_hooks";
import {
  ComputerActionObserveResult,
  ComputerInputAction,
  ComputerLiveModeTransferRequest,
  ComputerLiveOverlayUpsertRequest,
  type ComputerLoopTelemetryEntry,
  ComputerModifierKey,
  ComputerObserveAfterOptions,
  ComputerPointerButton,
  ComputerRoutes,
  ComputerSessionMode,
  type PermissionMode,
} from "@ramulus/core";
import type {
  DirectComputerHttpRequest,
  DirectComputerHttpResponse,
  DirectComputerTransport,
  EngineImagePart,
  EngineToolDefinition,
} from "./types.ts";

export type { DirectComputerHttpRequest, DirectComputerHttpResponse, DirectComputerTransport };

export const COMPUTER_ACTION_TOOL_NAME = "computer_action" as const;

export const COMPUTER_ACTION_KINDS = [
  "click",
  "double_click",
  "right_click",
  "type",
  "key",
  "scroll",
  "drag",
  "move",
  "inspect",
  "batch",
  "annotate",
  "clear_annotations",
  "handoff_bg",
] as const;

export type DirectComputerActionKind = (typeof COMPUTER_ACTION_KINDS)[number];

const ACTION_KIND_SET = new Set<string>(COMPUTER_ACTION_KINDS);

export const COMPUTER_ACTION_TOOL_DEFINITION: EngineToolDefinition = {
  name: COMPUTER_ACTION_TOOL_NAME,
  description:
    "Execute a low-latency direct Host computer action over persistent HTTP keep-alive (no shell or CLI startup). Supports normalized 0..1 coordinates, semantic AX element tokens, frame-anchored stale guards (observedFrameSeq / expectedGeometryEpoch), observeAfter inline frames returned in the same tool result, live guide annotations, and background handoff (handoff_bg).",
  inputSchema: {
    type: "object",
    properties: {
      sessionId: {
        type: "string",
        description: "Computer session ID (falls back to RAMULUS_COMPUTER_SESSION_ID if set in environment).",
      },
      action: {
        type: "string",
        enum: [...COMPUTER_ACTION_KINDS],
        description: "Direct computer action to execute.",
      },
      nx: { type: "number", minimum: 0, maximum: 1, description: "Normalized X coordinate (0..1)." },
      ny: { type: "number", minimum: 0, maximum: 1, description: "Normalized Y coordinate (0..1)." },
      fromNx: { type: "number", minimum: 0, maximum: 1, description: "Drag start normalized X (0..1)." },
      fromNy: { type: "number", minimum: 0, maximum: 1, description: "Drag start normalized Y (0..1)." },
      toNx: { type: "number", minimum: 0, maximum: 1, description: "Drag end normalized X (0..1)." },
      toNy: { type: "number", minimum: 0, maximum: 1, description: "Drag end normalized Y (0..1)." },
      button: { type: "string", enum: ["left", "right", "middle"], description: "Pointer button." },
      clickCount: { type: "integer", enum: [1, 2, 3], description: "Click count (1, 2, or 3)." },
      dx: { type: "number", description: "Horizontal scroll delta." },
      dy: { type: "number", description: "Vertical scroll delta." },
      smooth: { type: "boolean", description: "Smooth scroll hint." },
      modifiers: {
        type: "array",
        items: { type: "string", enum: ["meta", "ctrl", "alt", "shift"] },
        description: "Optional modifier keys.",
      },
      text: { type: "string", description: "Text to type (for action='type')." },
      key: { type: "string", description: "Key name to press (for action='key')." },
      code: { type: "string", description: "Optional physical key code." },
      keys: {
        type: "array",
        items: { type: "string" },
        description: "Hotkey chord array, e.g. ['meta', 'c'] (for action='key').",
      },
      token: {
        type: "string",
        description: "Optional semantic AX element token for click/double_click/right_click/type.",
      },
      leaseId: { type: "string", description: "Optional active computer input lease ID." },
      preserveHostPointer: { type: "boolean", description: "Preserve physical host cursor position when supported." },
      geometryEpoch: { type: "integer", minimum: 0, description: "Target window/display geometry epoch." },
      observedFrameSeq: {
        type: "integer",
        minimum: 0,
        description: "Frame sequence anchor used to select coordinates; Host NACKs stale frames.",
      },
      expectedGeometryEpoch: {
        type: "integer",
        minimum: 0,
        description: "Expected geometry epoch for stale-frame protection.",
      },
      observeAfter: {
        type: "object",
        description: "Request post-action AX diff and/or masked 1024px frame attached inline in this tool result.",
        properties: {
          mode: { type: "string", enum: ["none", "ax_diff", "frame", "both"] },
          settleMs: { type: "integer", minimum: 0, maximum: 5000 },
          maxEdge: { type: "integer", minimum: 256, maximum: 2048 },
        },
        required: ["mode"],
      },
      since: { description: "Optional AX revision cursor for action='inspect'." },
      query: { type: "string", description: "Optional AX search filter for action='inspect'." },
      screenshot: {
        type: "string",
        enum: ["none", "jpeg", "png"],
        description: "Screenshot mode for action='inspect'.",
      },
      maxElements: { type: "integer", minimum: 1, maximum: 5000, description: "Max AX elements for action='inspect'." },
      maxDepth: { type: "integer", minimum: 1, maximum: 64, description: "Max AX depth for action='inspect'." },
      steps: {
        type: "array",
        items: { type: "object" },
        description: "Step list (max 64) for action='batch'.",
      },
      annotations: {
        type: "array",
        items: { type: "object" },
        description: "Overlay annotations for action='annotate' (ComputerLiveAnnotation[]).",
      },
      replace: { type: "boolean", description: "Replace existing annotations for action='annotate'." },
      ids: {
        type: "array",
        items: { type: "string" },
        description: "Optional annotation IDs to clear for action='clear_annotations' (omit to clear all).",
      },
      targetId: {
        type: "string",
        description: "Optional background target window/display ID for action='handoff_bg'.",
      },
      liveSubMode: { type: "string", enum: ["guide", "act"], description: "Optional live sub-mode." },
      reason: { type: "string", description: "Optional reason string (e.g., for clear_annotations or handoff_bg)." },
      sessionMode: {
        type: "string",
        enum: ["background", "live"],
        description: "Optional session mode hint for telemetry attribution.",
      },
    },
    required: ["action"],
  },
};

export interface DirectComputerTransportOptions {
  baseUrl?: string | undefined;
  token?: string | undefined;
  socketPath?: string | undefined;
  fetch?: typeof globalThis.fetch | undefined;
  maxSockets?: number | undefined;
  keepAliveMsecs?: number | undefined;
}

export interface ExecuteComputerActionOptions {
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  permissionMode?: PermissionMode | undefined;
  readOnly?: boolean | undefined;
  computerSessionId?: string | undefined;
  sessionMode?: ComputerSessionMode | undefined;
  directComputerTransport?: DirectComputerTransport | undefined;
  fetch?: typeof globalThis.fetch | undefined;
  /** Post non-blocking latency telemetry to `ComputerRoutes.sessionTelemetry` (default true). */
  postTelemetry?: boolean | undefined;
  /** Optional observer called when a telemetry entry is constructed (useful for tests/diagnostics). */
  onTelemetry?: ((entry: ComputerLoopTelemetryEntry) => void) | undefined;
}

export interface DirectComputerToolResult {
  output: string;
  isError: boolean;
  exitCode: number | null;
  diffs: null;
  locations: [];
  images?: EngineImagePart[] | undefined;
  errorCode?: string | undefined;
  timingsMs?: { ipcDispatchMs: number; totalStepMs: number } | undefined;
}

/** Returns true when direct Host computer dispatch is configured via env or an injected transport. */
export function hasDirectComputerContext(
  env?: NodeJS.ProcessEnv,
  directComputerTransport?: DirectComputerTransport,
): boolean {
  if (directComputerTransport) return true;
  const token = env?.RAMULUS_AGENT_TOKEN?.trim();
  if (!token) return false;
  return Boolean(env?.RAMULUS_HOST_URL?.trim() || env?.RAMULUS_HOST_SOCKET?.trim());
}

/** Returns true when a `computer_action` call is strictly read-only (`inspect`). */
export function isComputerActionReadOnlyArgs(args?: Record<string, unknown>): boolean {
  return args?.action === "inspect";
}

function tryParseJson(text: string): unknown {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * Create a persistent HTTP keep-alive transport targeting the Ramulus Host directly via
 * `RAMULUS_HOST_URL` + `RAMULUS_AGENT_TOKEN` (Node `fetch` keep-alive pool) or AF_UNIX `RAMULUS_HOST_SOCKET`.
 */
export function createDirectComputerTransport(options: DirectComputerTransportOptions): DirectComputerTransport {
  const token = options.token?.trim() || "";
  const baseUrl = options.baseUrl?.trim().replace(/\/+$/, "") || "";
  const socketPath = options.socketPath?.trim() || "";
  const customFetch = options.fetch;

  let unixAgent: HttpAgent | null = null;
  if (socketPath && !customFetch && !baseUrl) {
    unixAgent = new HttpAgent({
      keepAlive: true,
      keepAliveMsecs: options.keepAliveMsecs ?? 30_000,
      maxSockets: options.maxSockets ?? 8,
    });
  }

  return {
    async request(req: DirectComputerHttpRequest): Promise<DirectComputerHttpResponse> {
      const hasBody = req.body !== undefined;
      const bodyStr = hasBody ? JSON.stringify(req.body) : undefined;
      const headers: Record<string, string> = {
        accept: "application/json",
        connection: "keep-alive",
        ...(token ? { authorization: `Ramulus-Agent ${token}` } : {}),
        ...(hasBody ? { "content-type": "application/json" } : {}),
        ...(req.headers ?? {}),
      };

      if (unixAgent && socketPath) {
        const raw = await new Promise<{ status: number; bodyText: string }>((resolveReq, rejectReq) => {
          const reqHeaders: Record<string, string> = {
            ...headers,
            ...(bodyStr !== undefined ? { "content-length": String(Buffer.byteLength(bodyStr, "utf8")) } : {}),
          };
          const clientReq = httpRequest(
            {
              agent: unixAgent ?? undefined,
              socketPath,
              path: req.path,
              method: req.method,
              headers: reqHeaders,
              signal: req.signal,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.on("end", () => {
                resolveReq({
                  status: res.statusCode ?? 0,
                  bodyText: Buffer.concat(chunks).toString("utf8"),
                });
              });
            },
          );
          clientReq.on("error", rejectReq);
          if (bodyStr !== undefined) clientReq.write(bodyStr);
          clientReq.end();
        });
        return {
          status: raw.status,
          ok: raw.status >= 200 && raw.status < 300,
          bodyText: raw.bodyText,
          json: tryParseJson(raw.bodyText),
        };
      }

      if (!baseUrl) {
        throw new Error(
          "Direct computer transport requires RAMULUS_HOST_URL (or RAMULUS_HOST_SOCKET / custom directComputerTransport).",
        );
      }

      const fetchImpl = customFetch ?? globalThis.fetch;
      const res = await fetchImpl(`${baseUrl}${req.path}`, {
        method: req.method,
        headers,
        ...(bodyStr !== undefined ? { body: bodyStr } : {}),
        signal: req.signal,
      });
      const bodyText = await res.text();
      return {
        status: res.status,
        ok: res.ok,
        bodyText,
        json: tryParseJson(bodyText),
      };
    },
    close() {
      unixAgent?.destroy();
      unixAgent = null;
    },
  };
}

function resolveTransport(options: ExecuteComputerActionOptions): DirectComputerTransport | null {
  if (options.directComputerTransport) return options.directComputerTransport;
  const token = options.env.RAMULUS_AGENT_TOKEN?.trim();
  const baseUrl = options.env.RAMULUS_HOST_URL?.trim();
  const socketPath = options.env.RAMULUS_HOST_SOCKET?.trim();
  if (!token || (!baseUrl && !socketPath)) return null;
  return createDirectComputerTransport({
    baseUrl,
    token,
    socketPath,
    fetch: options.fetch,
  });
}

function readNum(args: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
  }
  return undefined;
}

function readInt(args: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "number" && Number.isInteger(val) && val >= 0) return val;
  }
  return undefined;
}

function readStr(args: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

function readBool(args: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "boolean") return val;
  }
  return undefined;
}

function parseObserveAfter(
  args: Record<string, unknown>,
): { ok: true; value?: ComputerObserveAfterOptions } | { ok: false; error: string } {
  const raw = args.observeAfter ?? args.observe_after;
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "observeAfter must be an object with { mode, settleMs?, maxEdge? }." };
  }
  const rec = raw as Record<string, unknown>;
  const normalized: Record<string, unknown> = {
    mode: rec.mode,
    ...(rec.settleMs !== undefined
      ? { settleMs: rec.settleMs }
      : rec.settle_ms !== undefined
        ? { settleMs: rec.settle_ms }
        : {}),
    ...(rec.maxEdge !== undefined
      ? { maxEdge: rec.maxEdge }
      : rec.max_edge !== undefined
        ? { maxEdge: rec.max_edge }
        : {}),
  };
  const parsed = ComputerObserveAfterOptions.safeParse(normalized);
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid observeAfter options: ${parsed.error.issues[0]?.message ?? "validation failed"}`,
    };
  }
  return { ok: true, value: parsed.data };
}

function parseModifiers(raw: unknown): Array<"meta" | "ctrl" | "alt" | "shift"> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<"meta" | "ctrl" | "alt" | "shift"> = [];
  for (const item of raw) {
    const parsed = ComputerModifierKey.safeParse(item);
    if (parsed.success) out.push(parsed.data);
  }
  return out.length > 0 ? out : undefined;
}

function parseButton(raw: unknown): "left" | "right" | "middle" | undefined {
  const parsed = ComputerPointerButton.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function normalizeImageMime(mime?: string): EngineImagePart["mimeType"] {
  const lower = mime?.toLowerCase().split(";")[0]?.trim();
  if (lower === "image/png" || lower === "image/jpeg" || lower === "image/webp" || lower === "image/gif") {
    return lower;
  }
  if (lower === "image/jpg") return "image/jpeg";
  return "image/jpeg";
}

function mimeToExt(mime: EngineImagePart["mimeType"]): string {
  switch (mime) {
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/jpeg":
      return "jpg";
  }
}

function makeErrorResult(
  code: string,
  message: string,
  extra?: {
    status?: number | undefined;
    action?: string | undefined;
    sessionId?: string | undefined;
    detail?: unknown;
    nextAction?: unknown;
    timingsMs?: { ipcDispatchMs: number; totalStepMs: number } | undefined;
  },
): DirectComputerToolResult {
  const payload = {
    ok: false,
    ...(extra?.status !== undefined ? { status: extra.status } : {}),
    ...(extra?.action ? { action: extra.action } : {}),
    ...(extra?.sessionId ? { sessionId: extra.sessionId } : {}),
    error: {
      code,
      message,
      ...(extra?.detail !== undefined ? { detail: extra.detail } : {}),
      ...(extra?.nextAction !== undefined ? { nextAction: extra.nextAction } : {}),
    },
    ...(extra?.timingsMs ? { timingsMs: extra.timingsMs } : {}),
  };
  return {
    output: JSON.stringify(payload, null, 2),
    isError: true,
    exitCode: null,
    diffs: null,
    locations: [],
    errorCode: code,
    ...(extra?.timingsMs ? { timingsMs: extra.timingsMs } : {}),
  };
}

function defaultRecoveryHint(code: string): string | undefined {
  switch (code) {
    case "stale_frame_nack":
    case "stale_epoch":
    case "stale_geometry_epoch":
      return "Re-observe a fresh frame or inspect AX tree before issuing another coordinate action.";
    case "physical_preempt":
      return "Human physically preempted control; stop acting immediately and wait for explicit resumption.";
    case "emergency_stop":
      return "Emergency stop is active; halt all computer actions until the human resumes the session.";
    case "computer_live_disabled":
      return "Computer Live mode is disabled in Host settings (opt-in required by human operator).";
    default:
      return undefined;
  }
}

function extractHostError(res: DirectComputerHttpResponse): {
  code: string;
  message: string;
  detail?: unknown;
  nextAction?: unknown;
} {
  if (res.json && typeof res.json === "object" && !Array.isArray(res.json)) {
    const rec = res.json as Record<string, unknown>;
    if (rec.error && typeof rec.error === "object" && !Array.isArray(rec.error)) {
      const errObj = rec.error as Record<string, unknown>;
      const code = typeof errObj.code === "string" && errObj.code ? errObj.code : `http_${res.status}`;
      const message =
        typeof errObj.message === "string" && errObj.message
          ? errObj.message
          : `Host computer request failed (HTTP ${res.status})`;
      const nextAction = errObj.nextAction ?? defaultRecoveryHint(code);
      return {
        code,
        message,
        ...(errObj.detail !== undefined ? { detail: errObj.detail } : {}),
        ...(nextAction !== undefined ? { nextAction } : {}),
      };
    }
    if (typeof rec.code === "string" && rec.code) {
      const code = rec.code;
      const message =
        typeof rec.message === "string" && rec.message
          ? rec.message
          : `Host computer request failed (HTTP ${res.status})`;
      const nextAction = rec.nextAction ?? defaultRecoveryHint(code);
      return {
        code,
        message,
        ...(rec.detail !== undefined ? { detail: rec.detail } : {}),
        ...(nextAction !== undefined ? { nextAction } : {}),
      };
    }
  }
  return {
    code: `http_${res.status}`,
    message: res.bodyText.trim().slice(0, 280) || `Host computer request failed (HTTP ${res.status})`,
  };
}

interface PreparedDispatch {
  method: DirectComputerHttpRequest["method"];
  path: string;
  body?: unknown;
}

function buildDispatchRequest(
  sessionId: string,
  action: DirectComputerActionKind,
  args: Record<string, unknown>,
  observeAfter: ComputerObserveAfterOptions | undefined,
): { ok: true; dispatch: PreparedDispatch } | { ok: false; error: string } {
  const observedFrameSeq = readInt(args, "observedFrameSeq", "observed_frame_seq");
  const expectedGeometryEpoch = readInt(args, "expectedGeometryEpoch", "expected_geometry_epoch");
  const explicitEpoch = readInt(args, "geometryEpoch", "geometry_epoch");
  const effectiveEpoch = explicitEpoch ?? expectedGeometryEpoch ?? 0;
  const leaseId = readStr(args, "leaseId", "lease_id");
  const preserveHostPointer = readBool(args, "preserveHostPointer", "preserve_host_pointer");
  const token = readStr(args, "token");
  const modifiers = parseModifiers(args.modifiers);

  const staleGuards: Record<string, unknown> = {
    ...(observedFrameSeq !== undefined ? { observedFrameSeq } : {}),
    ...(expectedGeometryEpoch !== undefined ? { expectedGeometryEpoch } : {}),
  };

  const wrapInput = (inputAction: unknown): { ok: true; dispatch: PreparedDispatch } | { ok: false; error: string } => {
    const parsedAction = ComputerInputAction.safeParse(inputAction);
    if (!parsedAction.success) {
      const issue = parsedAction.error.issues[0];
      return {
        ok: false,
        error: `Invalid ${action} input (${issue?.path.join(".") || "action"}): ${issue?.message ?? "validation failed"}`,
      };
    }
    return {
      ok: true,
      dispatch: {
        method: "POST",
        path: ComputerRoutes.input(sessionId),
        body: {
          ...(leaseId ? { leaseId } : {}),
          ...(preserveHostPointer !== undefined ? { preserveHostPointer } : {}),
          ...staleGuards,
          ...(observeAfter ? { observeAfter } : {}),
          action: parsedAction.data,
        },
      },
    };
  };

  switch (action) {
    case "click":
    case "double_click":
    case "right_click": {
      if (token) {
        const op = action === "double_click" ? "double-click" : action === "right_click" ? "right-click" : "click";
        return {
          ok: true,
          dispatch: {
            method: "POST",
            path: ComputerRoutes.act(sessionId),
            body: {
              token,
              op,
              ...(explicitEpoch !== undefined ? { geometryEpoch: explicitEpoch } : {}),
              ...staleGuards,
              ...(observeAfter ? { observeAfter } : {}),
            },
          },
        };
      }
      const nx = readNum(args, "nx");
      const ny = readNum(args, "ny");
      if (nx === undefined || ny === undefined) {
        return { ok: false, error: `${action} requires normalized coordinates (nx, ny in 0..1) or an AX token.` };
      }
      const button = action === "right_click" ? "right" : (parseButton(args.button) ?? "left");
      const rawCount = readInt(args, "clickCount", "click_count");
      const clickCount =
        action === "double_click" ? 2 : rawCount === 1 || rawCount === 2 || rawCount === 3 ? rawCount : 1;
      return wrapInput({
        kind: "click",
        nx,
        ny,
        button,
        clickCount,
        geometryEpoch: effectiveEpoch,
        ...(modifiers ? { modifiers } : {}),
        ...staleGuards,
      });
    }
    case "move": {
      const nx = readNum(args, "nx");
      const ny = readNum(args, "ny");
      if (nx === undefined || ny === undefined) {
        return { ok: false, error: "move requires normalized coordinates (nx, ny in 0..1)." };
      }
      return wrapInput({
        kind: "pointer_move",
        nx,
        ny,
        geometryEpoch: effectiveEpoch,
        ...(modifiers ? { modifiers } : {}),
        ...staleGuards,
      });
    }
    case "drag": {
      const fromNx = readNum(args, "fromNx", "from_nx");
      const fromNy = readNum(args, "fromNy", "from_ny");
      const toNx = readNum(args, "toNx", "to_nx");
      const toNy = readNum(args, "toNy", "to_ny");
      if (fromNx === undefined || fromNy === undefined || toNx === undefined || toNy === undefined) {
        return { ok: false, error: "drag requires normalized fromNx, fromNy, toNx, toNy (0..1)." };
      }
      const button = parseButton(args.button);
      return wrapInput({
        kind: "drag",
        fromNx,
        fromNy,
        toNx,
        toNy,
        ...(button ? { button } : {}),
        geometryEpoch: effectiveEpoch,
        ...(modifiers ? { modifiers } : {}),
        ...staleGuards,
      });
    }
    case "scroll": {
      const nx = readNum(args, "nx") ?? 0.5;
      const ny = readNum(args, "ny") ?? 0.5;
      const dx = readNum(args, "dx") ?? 0;
      const dy = readNum(args, "dy") ?? 0;
      const smooth = readBool(args, "smooth");
      return wrapInput({
        kind: "wheel",
        nx,
        ny,
        dx,
        dy,
        geometryEpoch: effectiveEpoch,
        ...(smooth !== undefined ? { smooth } : {}),
        ...(modifiers ? { modifiers } : {}),
        ...staleGuards,
      });
    }
    case "type": {
      const text = typeof args.text === "string" ? args.text : typeof args.value === "string" ? args.value : "";
      if (!text) {
        return { ok: false, error: "type requires a non-empty text string." };
      }
      if (token) {
        return {
          ok: true,
          dispatch: {
            method: "POST",
            path: ComputerRoutes.act(sessionId),
            body: {
              token,
              op: "set-value",
              value: text,
              ...(explicitEpoch !== undefined ? { geometryEpoch: explicitEpoch } : {}),
              ...staleGuards,
              ...(observeAfter ? { observeAfter } : {}),
            },
          },
        };
      }
      return wrapInput({
        kind: "text",
        text,
        ...staleGuards,
      });
    }
    case "key": {
      if (Array.isArray(args.keys) && args.keys.length > 0) {
        const keys = args.keys.filter((k): k is string => typeof k === "string" && k.length > 0);
        if (keys.length === 0) {
          return { ok: false, error: "key hotkey requires at least one non-empty key string in keys[]." };
        }
        return wrapInput({
          kind: "hotkey",
          keys,
          ...staleGuards,
        });
      }
      const key = readStr(args, "key");
      if (!key) {
        return { ok: false, error: "key requires either key (string) or keys (string[])." };
      }
      const code = readStr(args, "code");
      return wrapInput({
        kind: "key_press",
        key,
        ...(code ? { code } : {}),
        ...(modifiers ? { modifiers } : {}),
        ...staleGuards,
      });
    }
    case "inspect": {
      const screenshot = readStr(args, "screenshot");
      const query = readStr(args, "query");
      const maxElements = readInt(args, "maxElements", "max_elements");
      const maxDepth = readInt(args, "maxDepth", "max_depth");
      const since = typeof args.since === "number" || typeof args.since === "string" ? args.since : undefined;
      return {
        ok: true,
        dispatch: {
          method: "POST",
          path: ComputerRoutes.inspect(sessionId),
          body: {
            ...(since !== undefined ? { since } : {}),
            ...(query ? { query } : {}),
            ...(screenshot === "none" || screenshot === "jpeg" || screenshot === "png" ? { screenshot } : {}),
            ...(maxElements !== undefined ? { maxElements } : {}),
            ...(maxDepth !== undefined ? { maxDepth } : {}),
            ...(observeAfter ? { observeAfter } : {}),
          },
        },
      };
    }
    case "batch": {
      if (!Array.isArray(args.steps) || args.steps.length === 0) {
        return { ok: false, error: "batch requires a non-empty steps array." };
      }
      if (args.steps.length > 64) {
        return { ok: false, error: "batch supports at most 64 steps per call." };
      }
      return {
        ok: true,
        dispatch: {
          method: "POST",
          path: ComputerRoutes.batch(sessionId),
          body: {
            steps: args.steps,
            ...staleGuards,
            ...(observeAfter ? { observeAfter } : {}),
          },
        },
      };
    }
    case "annotate": {
      const parsed = ComputerLiveOverlayUpsertRequest.safeParse({
        annotations: args.annotations,
        ...(typeof args.replace === "boolean" ? { replace: args.replace } : {}),
        ...staleGuards,
      });
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return {
          ok: false,
          error: `Invalid annotate payload (${issue?.path.join(".") || "annotations"}): ${issue?.message ?? "validation failed"}`,
        };
      }
      return {
        ok: true,
        dispatch: {
          method: "POST",
          path: ComputerRoutes.annotations(sessionId),
          body: {
            ...parsed.data,
            ...(observeAfter ? { observeAfter } : {}),
          },
        },
      };
    }
    case "clear_annotations": {
      const ids = Array.isArray(args.ids)
        ? args.ids.filter((id): id is string => typeof id === "string" && id.length > 0)
        : undefined;
      const reason = readStr(args, "reason");
      return {
        ok: true,
        dispatch: {
          method: "DELETE",
          path: ComputerRoutes.annotations(sessionId),
          body: {
            ...(ids && ids.length > 0 ? { ids } : {}),
            ...(reason ? { reason } : {}),
          },
        },
      };
    }
    case "handoff_bg": {
      const targetId = readStr(args, "targetId", "target_id");
      const liveSubMode = readStr(args, "liveSubMode", "live_sub_mode");
      const reason = readStr(args, "reason");
      const parsed = ComputerLiveModeTransferRequest.safeParse({
        mode: "background",
        ...(liveSubMode ? { liveSubMode } : {}),
        ...(targetId ? { targetId } : {}),
        ...(reason ? { reason } : {}),
      });
      if (!parsed.success) {
        return {
          ok: false,
          error: `Invalid handoff_bg payload: ${parsed.error.issues[0]?.message ?? "validation failed"}`,
        };
      }
      return {
        ok: true,
        dispatch: {
          method: "POST",
          path: ComputerRoutes.modeTransfer(sessionId),
          body: parsed.data,
        },
      };
    }
  }
}

function extractInlineObserve(
  sessionId: string,
  json: unknown,
): {
  images: EngineImagePart[];
  sanitizedJson: unknown;
  timingsUs?: Record<string, number> | undefined;
} {
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    return { images: [], sanitizedJson: json };
  }
  const rec = { ...(json as Record<string, unknown>) };
  const images: EngineImagePart[] = [];
  let timingsUs: Record<string, number> | undefined;

  if (rec.observe && typeof rec.observe === "object" && !Array.isArray(rec.observe)) {
    const parsedObserve = ComputerActionObserveResult.safeParse(rec.observe);
    const obsRec = { ...(rec.observe as Record<string, unknown>) };
    if (parsedObserve.success) {
      timingsUs = parsedObserve.data.timingsUs;
    }
    if (typeof obsRec.frameBase64 === "string" && obsRec.frameBase64.length > 0) {
      const mimeType = normalizeImageMime(typeof obsRec.mimeType === "string" ? obsRec.mimeType : undefined);
      const frameSeq = typeof obsRec.frameSeq === "number" ? obsRec.frameSeq : 0;
      const approxBytes = Math.floor((obsRec.frameBase64.length * 3) / 4);
      images.push({
        mimeType,
        base64: obsRec.frameBase64,
        name: `computer-${sessionId}-f${frameSeq}.${mimeToExt(mimeType)}`,
      });
      delete obsRec.frameBase64;
      obsRec.frameAttachedInline = true;
      obsRec.frameBytes = approxBytes;
      obsRec.mimeType = mimeType;
    }
    rec.observe = obsRec;
  } else if (typeof rec.frameBase64 === "string" && rec.frameBase64.length > 0) {
    const mimeType = normalizeImageMime(typeof rec.mimeType === "string" ? rec.mimeType : undefined);
    const frameSeq = typeof rec.frameSeq === "number" ? rec.frameSeq : 0;
    const approxBytes = Math.floor((rec.frameBase64.length * 3) / 4);
    images.push({
      mimeType,
      base64: rec.frameBase64,
      name: `computer-${sessionId}-f${frameSeq}.${mimeToExt(mimeType)}`,
    });
    delete rec.frameBase64;
    rec.frameAttachedInline = true;
    rec.frameBytes = approxBytes;
    rec.mimeType = mimeType;
  }

  return { images, sanitizedJson: rec, timingsUs };
}

function postTelemetryNonBlocking(
  transport: DirectComputerTransport,
  entry: ComputerLoopTelemetryEntry,
  onTelemetry?: (entry: ComputerLoopTelemetryEntry) => void,
  onFinished?: () => void,
): void {
  onTelemetry?.(entry);
  let signal: AbortSignal;
  try {
    signal = AbortSignal.timeout(1_500);
  } catch {
    signal = new AbortController().signal;
  }
  void transport
    .request({
      method: "POST",
      path: ComputerRoutes.sessionTelemetry(entry.sessionId),
      body: entry,
      signal,
    })
    .catch(() => undefined)
    .finally(() => {
      onFinished?.();
    });
}

/**
 * Execute `computer_action` directly against Host Computer HTTP endpoints over persistent keep-alive.
 * Honors `readOnly` / `permissionMode === "read-only"` locally before any network I/O, attaches
 * `observeAfter` frames inline as `EngineImagePart` in the same tool_result, propagates Host error
 * codes verbatim (`stale_frame_nack`, `computer_live_disabled`, `physical_preempt`, etc.), and posts
 * non-blocking step latency telemetry.
 */
export async function executeComputerAction(
  args: Record<string, unknown>,
  options: ExecuteComputerActionOptions,
): Promise<DirectComputerToolResult> {
  const stepStart = performance.now();
  const rawAction = typeof args.action === "string" ? args.action.trim() : "";
  if (!ACTION_KIND_SET.has(rawAction)) {
    return makeErrorResult(
      "invalid_action",
      `Unsupported computer_action "${rawAction || "(missing)"}". Expected one of: ${COMPUTER_ACTION_KINDS.join(", ")}.`,
    );
  }
  const action = rawAction as DirectComputerActionKind;

  const isReadOnly = options.readOnly === true || options.permissionMode === "read-only";
  if (isReadOnly && action !== "inspect") {
    return makeErrorResult(
      "read_only_denied",
      `computer_action "${action}" is blocked in read-only mode; only "inspect" is permitted.`,
      { action },
    );
  }

  const sessionId =
    readStr(args, "sessionId", "session_id") ??
    options.computerSessionId?.trim() ??
    options.env.RAMULUS_COMPUTER_SESSION_ID?.trim() ??
    "";
  if (!sessionId) {
    return makeErrorResult(
      "missing_session_id",
      "computer_action requires sessionId (or RAMULUS_COMPUTER_SESSION_ID in the session environment).",
      { action },
    );
  }

  const observeParsed = parseObserveAfter(args);
  if (!observeParsed.ok) {
    return makeErrorResult("invalid_observe_after", observeParsed.error, { action, sessionId });
  }

  const prepared = buildDispatchRequest(sessionId, action, args, observeParsed.value);
  if (!prepared.ok) {
    return makeErrorResult("invalid_arguments", prepared.error, { action, sessionId });
  }

  const ownedTransport = !options.directComputerTransport;
  const transport = resolveTransport(options);
  if (!transport) {
    return makeErrorResult(
      "computer_transport_unavailable",
      "Direct computer tool requires RAMULUS_HOST_URL + RAMULUS_AGENT_TOKEN or a configured directComputerTransport.",
      { action, sessionId },
    );
  }
  const closeOwned = () => {
    if (ownedTransport) {
      void Promise.resolve(transport.close?.()).catch(() => undefined);
    }
  };

  const rawSessionMode = readStr(args, "sessionMode", "session_mode") ?? options.sessionMode;
  const parsedMode = ComputerSessionMode.safeParse(rawSessionMode);
  const sessionMode: ComputerSessionMode = parsedMode.success
    ? parsedMode.data
    : action === "annotate" || action === "clear_annotations" || action === "handoff_bg"
      ? "live"
      : "background";

  const dispatchStart = performance.now();
  let response: DirectComputerHttpResponse;
  try {
    response = await transport.request({
      method: prepared.dispatch.method,
      path: prepared.dispatch.path,
      ...(prepared.dispatch.body !== undefined ? { body: prepared.dispatch.body } : {}),
      signal: options.signal,
    });
  } catch (error) {
    closeOwned();
    const ipcDispatchMs = Math.max(0, Math.round((performance.now() - dispatchStart) * 100) / 100);
    const totalStepMs = Math.max(0, Math.round((performance.now() - stepStart) * 100) / 100);
    const message = error instanceof Error ? error.message : String(error);
    return makeErrorResult("transport_error", `Direct computer Host request failed: ${message}`, {
      action,
      sessionId,
      timingsMs: { ipcDispatchMs, totalStepMs },
    });
  }

  const ipcDispatchMs = Math.max(0, Math.round((performance.now() - dispatchStart) * 100) / 100);
  const shouldPostTelemetry = options.postTelemetry !== false && !options.signal.aborted;

  if (!response.ok) {
    const hostErr = extractHostError(response);
    const totalStepMs = Math.max(0, Math.round((performance.now() - stepStart) * 100) / 100);
    if (shouldPostTelemetry) {
      postTelemetryNonBlocking(
        transport,
        {
          ts: Date.now(),
          sessionId,
          agentId: options.env.RAMULUS_AGENT_ID?.trim() || null,
          mode: sessionMode,
          actionKind: action,
          outcome: hostErr.code,
          ipcDispatchMs,
          totalStepMs,
        },
        options.onTelemetry,
        closeOwned,
      );
    } else {
      closeOwned();
    }
    return makeErrorResult(hostErr.code, hostErr.message, {
      status: response.status,
      action,
      sessionId,
      detail: hostErr.detail,
      nextAction: hostErr.nextAction,
      timingsMs: { ipcDispatchMs, totalStepMs },
    });
  }

  // Handle structured 200 error envelopes (e.g. `{ ok: false, code: "stale_frame_nack", message }`)
  if (
    response.json &&
    typeof response.json === "object" &&
    !Array.isArray(response.json) &&
    (response.json as Record<string, unknown>).ok === false
  ) {
    const hostErr = extractHostError(response);
    const totalStepMs = Math.max(0, Math.round((performance.now() - stepStart) * 100) / 100);
    if (shouldPostTelemetry) {
      postTelemetryNonBlocking(
        transport,
        {
          ts: Date.now(),
          sessionId,
          agentId: options.env.RAMULUS_AGENT_ID?.trim() || null,
          mode: sessionMode,
          actionKind: action,
          outcome: hostErr.code,
          ipcDispatchMs,
          totalStepMs,
        },
        options.onTelemetry,
        closeOwned,
      );
    } else {
      closeOwned();
    }
    return makeErrorResult(hostErr.code, hostErr.message, {
      status: response.status,
      action,
      sessionId,
      detail: hostErr.detail,
      nextAction: hostErr.nextAction,
      timingsMs: { ipcDispatchMs, totalStepMs },
    });
  }

  const { images, sanitizedJson, timingsUs } = extractInlineObserve(sessionId, response.json);
  const totalStepMs = Math.max(0, Math.round((performance.now() - stepStart) * 100) / 100);

  if (shouldPostTelemetry) {
    postTelemetryNonBlocking(
      transport,
      {
        ts: Date.now(),
        sessionId,
        agentId: options.env.RAMULUS_AGENT_ID?.trim() || null,
        mode: sessionMode,
        actionKind: action,
        outcome: "ok",
        ...(typeof timingsUs?.captureUs === "number" ? { captureUs: timingsUs.captureUs } : {}),
        ...(typeof timingsUs?.blackoutUs === "number" ? { blackoutUs: timingsUs.blackoutUs } : {}),
        ...(typeof timingsUs?.encodeUs === "number" ? { encodeUs: timingsUs.encodeUs } : {}),
        ipcDispatchMs,
        totalStepMs,
      },
      options.onTelemetry,
      closeOwned,
    );
  } else {
    closeOwned();
  }

  const outputObj: Record<string, unknown> = {
    ok: true,
    action,
    sessionId,
    ...(sanitizedJson !== null && typeof sanitizedJson === "object" && !Array.isArray(sanitizedJson)
      ? (sanitizedJson as Record<string, unknown>)
      : sanitizedJson !== null
        ? { result: sanitizedJson }
        : {}),
    timingsMs: { ipcDispatchMs, totalStepMs },
  };

  return {
    output: JSON.stringify(outputObj, null, 2),
    isError: false,
    exitCode: null,
    diffs: null,
    locations: [],
    ...(images.length > 0 ? { images } : {}),
    timingsMs: { ipcDispatchMs, totalStepMs },
  };
}
