// Shared Ramulus Browser V1 contracts: Host-authoritative BrowserSession lifecycle,
// Desktop Live Bridge & Headless CDP fallback, structured DOM/AX snapshots, console & network
// telemetry, single-writer control leases, human handoff, safety scope, dev-server discovery,
// and Host HTTP routes.
import { z } from "zod";
import { Id } from "./model.ts";
import { boundedNonEmptyString, boundedTrimmedNullableString } from "./text-bounds.ts";

export const RuntimeSessionOwnerKind = z.enum(["user", "agent", "companion", "system"]);
export type RuntimeSessionOwnerKind = z.infer<typeof RuntimeSessionOwnerKind>;

export const RuntimeSessionLifecycle = z.enum(["workspace", "task"]);
export type RuntimeSessionLifecycle = z.infer<typeof RuntimeSessionLifecycle>;

export const BrowserBackendKind = z.enum(["desktop_bridge", "headless_cdp", "virtual_display_cdp", "unavailable"]);
export type BrowserBackendKind = z.infer<typeof BrowserBackendKind>;

export const BrowserSessionState = z.enum([
  "idle",
  "loading",
  "ready",
  "agent_acting",
  "human_control",
  "handoff_waiting",
  "hibernated",
  "error",
]);
export type BrowserSessionState = z.infer<typeof BrowserSessionState>;

export const BrowserViewportPreset = z.enum(["responsive", "desktop", "laptop", "tablet", "phone", "custom"]);
export type BrowserViewportPreset = z.infer<typeof BrowserViewportPreset>;

export const BrowserAppearanceOverride = z.enum(["system", "light", "dark"]);
export type BrowserAppearanceOverride = z.infer<typeof BrowserAppearanceOverride>;

export const BrowserHandoffKind = z.enum(["captcha", "login", "sensitive_prompt", "verification", "custom"]);
export type BrowserHandoffKind = z.infer<typeof BrowserHandoffKind>;

export const BrowserHandoffStatus = z.enum(["waiting", "human_taking_over", "resumed", "cancelled"]);
export type BrowserHandoffStatus = z.infer<typeof BrowserHandoffStatus>;

export const BrowserHandoffState = z.object({
  handoffId: Id,
  agentId: Id,
  reason: z.string().min(1),
  kind: BrowserHandoffKind,
  status: BrowserHandoffStatus,
  requestedAt: z.number(),
  resolvedAt: z.number().nullable(),
  resolutionNote: z.string().nullable(),
});
export type BrowserHandoffState = z.infer<typeof BrowserHandoffState>;

export const BrowserControllerState = z.object({
  kind: z.enum(["none", "human", "agent"]),
  actorId: z.string().nullable(),
  leaseId: Id.nullable(),
  expiresAt: z.number().nullable(),
});
export type BrowserControllerState = z.infer<typeof BrowserControllerState>;

export const BrowserInputLease = z.object({
  id: Id,
  sessionId: Id,
  holderKind: z.enum(["human", "agent"]),
  holderId: z.string().min(1),
  expiresAt: z.number().int().positive(),
});
export type BrowserInputLease = z.infer<typeof BrowserInputLease>;

export const BrowserCustomViewport = z.object({
  width: z.number().int().min(280).max(3840),
  height: z.number().int().min(320).max(2400),
});
export type BrowserCustomViewport = z.infer<typeof BrowserCustomViewport>;

export const BrowserScope = z.object({
  allowedOrigins: z.array(z.string()).default([]),
  allowedOriginsRestricted: z.boolean().default(false),
  blockedOrigins: z.array(z.string()).default([]),
  blockPasswordFields: z.boolean().default(true),
  maxActionsPerMinute: z.number().int().min(1).max(600).default(120),
  allowEval: z.boolean().default(true),
});
export type BrowserScope = z.infer<typeof BrowserScope>;

export const BrowserSession = z.object({
  id: Id,
  workspaceId: Id.nullable(),
  agentId: Id.nullable(),
  ownerKind: RuntimeSessionOwnerKind.default("user"),
  name: boundedTrimmedNullableString(80).default(null),
  customTitle: boundedTrimmedNullableString(160).default(null),
  lifecycle: RuntimeSessionLifecycle.default("workspace"),
  url: z.string().default(""),
  title: boundedNonEmptyString(250, "Browser").or(z.literal("")).default(""),
  favicon: z.string().nullable().default(null),
  profileId: z.string().min(1).max(32).default("default"),
  viewport: BrowserViewportPreset.default("responsive"),
  customViewport: BrowserCustomViewport.nullable().default(null),
  rotated: z.boolean().default(false),
  zoom: z.number().min(0.25).max(3).default(1),
  appearance: BrowserAppearanceOverride.default("system"),
  state: BrowserSessionState.default("idle"),
  backend: BrowserBackendKind.default("unavailable"),
  loading: z.boolean().default(false),
  canGoBack: z.boolean().default(false),
  canGoForward: z.boolean().default(false),
  audible: z.boolean().default(false),
  muted: z.boolean().default(false),
  consoleErrorCount: z.number().int().nonnegative().default(0),
  networkErrorCount: z.number().int().nonnegative().default(0),
  lastError: boundedTrimmedNullableString(400).default(null),
  controller: BrowserControllerState.default({ kind: "none", actorId: null, leaseId: null, expiresAt: null }),
  handoff: BrowserHandoffState.nullable().default(null),
  /** Linked Computer session ID when running inside a virtual display (`virtual_display_cdp`) or escalated. */
  computerSessionId: Id.nullable().optional(),
  /** Virtual display ID hosting this browser when `backend === "virtual_display_cdp"`. */
  virtualDisplayId: z.number().int().nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastActivityAt: z.number(),
});
export type BrowserSession = z.infer<typeof BrowserSession>;

export const BrowserStatus = z.object({
  ready: z.boolean(),
  backend: BrowserBackendKind,
  desktopBridgeConnected: z.boolean(),
  headlessAvailable: z.boolean(),
  virtualDisplayAvailable: z.boolean().optional(),
  headlessExecutable: z.string().nullable().optional(),
  activeSessions: z.number().int().nonnegative(),
  message: z.string().nullable().default(null),
});
export type BrowserStatus = z.infer<typeof BrowserStatus>;

export const BrowserProfileInfo = z.object({
  id: z.string().min(1).max(32),
  name: z.string().min(1).max(64),
  color: z.string().max(32).optional(),
  activeSessions: z.number().int().nonnegative().default(0),
  hasStorageData: z.boolean().default(false),
  createdAt: z.number().optional(),
});
export type BrowserProfileInfo = z.infer<typeof BrowserProfileInfo>;

export const BrowserConsoleLevel = z.enum(["log", "info", "warn", "error", "debug"]);
export type BrowserConsoleLevel = z.infer<typeof BrowserConsoleLevel>;

export const BrowserConsoleEntry = z.object({
  seq: z.number().int().nonnegative(),
  timestamp: z.number(),
  level: BrowserConsoleLevel,
  text: z.string(),
  url: z.string().nullable().default(null),
  lineNumber: z.number().int().nullable().default(null),
});
export type BrowserConsoleEntry = z.infer<typeof BrowserConsoleEntry>;

export const BrowserNetworkEntry = z.object({
  seq: z.number().int().nonnegative(),
  requestId: z.string(),
  timestamp: z.number(),
  method: z.string(),
  url: z.string(),
  resourceType: z.string().nullable().default(null),
  status: z.number().int().nullable().default(null),
  statusText: z.string().nullable().default(null),
  failed: z.boolean().default(false),
  errorText: z.string().nullable().default(null),
  durationMs: z.number().nonnegative().nullable().default(null),
});
export type BrowserNetworkEntry = z.infer<typeof BrowserNetworkEntry>;

export const BrowserSnapshotBounds = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});
export type BrowserSnapshotBounds = z.infer<typeof BrowserSnapshotBounds>;

export const BrowserSnapshotNode = z.object({
  ref: z.string().min(1),
  role: z.string(),
  tag: z.string(),
  name: z.string(),
  selector: z.string(),
  text: z.string().optional(),
  value: z.string().optional(),
  href: z.string().optional(),
  type: z.string().optional(),
  disabled: z.boolean().optional(),
  checked: z.boolean().optional(),
  focused: z.boolean().optional(),
  sensitive: z.boolean().optional(),
  bounds: BrowserSnapshotBounds.optional(),
});
export type BrowserSnapshotNode = z.infer<typeof BrowserSnapshotNode>;

export const BrowserSnapshotResult = z.object({
  sessionId: Id,
  revision: z.number().int().nonnegative(),
  url: z.string(),
  title: z.string(),
  viewport: z.object({
    width: z.number().int().nonnegative(),
    height: z.number().int().nonnegative(),
  }),
  nodes: z.array(BrowserSnapshotNode),
  diff: z
    .object({
      since: z.number().int().nonnegative(),
      added: z.array(BrowserSnapshotNode),
      changed: z.array(BrowserSnapshotNode),
      removedRefs: z.array(z.string()),
    })
    .optional(),
  textExcerpt: z.string().optional(),
  consoleErrorCount: z.number().int().nonnegative().default(0),
  networkErrorCount: z.number().int().nonnegative().default(0),
  screenshotBase64: z.string().nullable().optional(),
  screenshotMime: z.string().nullable().optional(),
});
export type BrowserSnapshotResult = z.infer<typeof BrowserSnapshotResult>;

export const BrowserActOp = z.enum([
  "click",
  "dblclick",
  "fill",
  "type",
  "press",
  "select",
  "hover",
  "focus",
  "scroll",
  "scroll_into_view",
  "check",
  "uncheck",
]);
export type BrowserActOp = z.infer<typeof BrowserActOp>;

export const BrowserActInput = z.object({
  ref: z.string().min(1).max(64).optional(),
  selector: z.string().min(1).max(512).optional(),
  op: BrowserActOp,
  value: z.string().max(32_768).optional(),
  key: z.string().max(64).optional(),
  deltaX: z.number().optional(),
  deltaY: z.number().optional(),
  leaseId: Id.optional(),
});
export type BrowserActInput = z.infer<typeof BrowserActInput>;

export const BrowserActResult = z.object({
  ok: z.boolean(),
  sessionId: Id,
  url: z.string(),
  title: z.string(),
  note: z.string().nullable().optional(),
});
export type BrowserActResult = z.infer<typeof BrowserActResult>;

export const BrowserBatchStep = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("act"),
    op: BrowserActOp,
    ref: z.string().min(1).max(64).optional(),
    selector: z.string().min(1).max(512).optional(),
    value: z.string().max(32_768).optional(),
    key: z.string().max(64).optional(),
    deltaX: z.number().optional(),
    deltaY: z.number().optional(),
  }),
  z.object({
    kind: z.literal("navigate"),
    url: z.string().min(1).max(4096),
  }),
  z.object({
    kind: z.literal("wait"),
    until: z.enum(["load", "networkidle", "selector", "text", "url", "gone"]),
    selector: z.string().max(512).optional(),
    text: z.string().max(1000).optional(),
    url: z.string().max(1000).optional(),
    timeoutMs: z.number().int().min(100).max(60_000).optional(),
  }),
  z.object({
    kind: z.literal("sleep"),
    ms: z.number().int().min(10).max(15_000),
  }),
]);
export type BrowserBatchStep = z.infer<typeof BrowserBatchStep>;

export const BrowserBatchStepResult = z.object({
  index: z.number().int().nonnegative(),
  kind: z.string(),
  ok: z.boolean(),
  note: z.string().nullable().optional(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
  elapsedMs: z.number().int().nonnegative(),
});
export type BrowserBatchStepResult = z.infer<typeof BrowserBatchStepResult>;

export const BrowserBatchResult = z.object({
  ok: z.boolean(),
  sessionId: Id,
  url: z.string(),
  title: z.string(),
  completedSteps: z.number().int().nonnegative(),
  totalSteps: z.number().int().nonnegative(),
  steps: z.array(BrowserBatchStepResult),
  snapshot: BrowserSnapshotResult.optional(),
});
export type BrowserBatchResult = z.infer<typeof BrowserBatchResult>;

export const BrowserRawInputAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pointer_move"), nx: z.number().min(0).max(1), ny: z.number().min(0).max(1) }),
  z.object({
    kind: z.literal("pointer_down"),
    nx: z.number().min(0).max(1),
    ny: z.number().min(0).max(1),
    button: z.enum(["left", "right", "middle"]).default("left"),
    clicks: z.number().int().min(1).max(3).default(1),
  }),
  z.object({
    kind: z.literal("pointer_up"),
    nx: z.number().min(0).max(1),
    ny: z.number().min(0).max(1),
    button: z.enum(["left", "right", "middle"]).default("left"),
    clicks: z.number().int().min(1).max(3).default(1),
  }),
  z.object({
    kind: z.literal("click"),
    nx: z.number().min(0).max(1),
    ny: z.number().min(0).max(1),
    button: z.enum(["left", "right", "middle"]).default("left"),
    clicks: z.number().int().min(1).max(3).default(1),
  }),
  z.object({
    kind: z.literal("wheel"),
    nx: z.number().min(0).max(1),
    ny: z.number().min(0).max(1),
    deltaX: z.number(),
    deltaY: z.number(),
  }),
  z.object({
    kind: z.literal("key_press"),
    key: z.string().min(1).max(64),
    modifiers: z.array(z.enum(["meta", "ctrl", "alt", "shift"])).default([]),
  }),
  z.object({
    kind: z.literal("text"),
    text: z.string().min(1).max(2048),
  }),
]);
export type BrowserRawInputAction = z.infer<typeof BrowserRawInputAction>;

export const BrowserStreamTicket = z.object({
  id: Id,
  sessionId: Id,
  expiresAt: z.number().int().positive(),
  wsPath: z.string(),
});
export type BrowserStreamTicket = z.infer<typeof BrowserStreamTicket>;

export const BrowserHarResult = z.object({
  sessionId: Id,
  url: z.string(),
  title: z.string(),
  capturedAt: z.number(),
  entryCount: z.number().int().nonnegative(),
  har: z.record(z.string(), z.unknown()),
});
export type BrowserHarResult = z.infer<typeof BrowserHarResult>;

export const BrowserEscalateResult = z.object({
  session: BrowserSession,
  computerSessionId: Id.nullable(),
  virtualDisplayId: z.number().int().nullable(),
});
export type BrowserEscalateResult = z.infer<typeof BrowserEscalateResult>;

export const BrowserEvalResult = z.object({
  ok: z.boolean(),
  value: z.unknown(),
  type: z.string(),
  truncated: z.boolean().optional(),
});
export type BrowserEvalResult = z.infer<typeof BrowserEvalResult>;

export const BrowserWaitUntil = z.enum(["load", "networkidle", "selector", "text", "url", "gone"]);
export type BrowserWaitUntil = z.infer<typeof BrowserWaitUntil>;

export const BrowserWaitInput = z.object({
  until: BrowserWaitUntil,
  selector: z.string().max(512).optional(),
  text: z.string().max(1000).optional(),
  url: z.string().max(1000).optional(),
  timeoutMs: z.number().int().min(100).max(120_000).optional(),
});
export type BrowserWaitInput = z.infer<typeof BrowserWaitInput>;

export const BrowserWaitResult = z.object({
  matched: z.boolean(),
  until: BrowserWaitUntil,
  url: z.string(),
  title: z.string(),
  elapsedMs: z.number().int().nonnegative(),
});
export type BrowserWaitResult = z.infer<typeof BrowserWaitResult>;

export const BrowserDiscoveredServerKind = z.enum(["web", "api"]);
export type BrowserDiscoveredServerKind = z.infer<typeof BrowserDiscoveredServerKind>;

export const BrowserDiscoveredServer = z.object({
  url: z.string(),
  port: z.number().int().positive(),
  host: z.string(),
  process: z.string(),
  pid: z.number().int().nonnegative().optional(),
  cwd: z.string().optional(),
  title: z.string(),
  favicon: z.string().nullable().optional(),
  workspaceMatch: z.boolean(),
  framework: z.string().nullable().optional(),
  projectName: z.string().nullable().optional(),
  kind: BrowserDiscoveredServerKind.optional(),
});
export type BrowserDiscoveredServer = z.infer<typeof BrowserDiscoveredServer>;

export const BROWSER_CAPACITY_TAGS = [
  "browser:ready",
  "browser:desktop-bridge",
  "browser:headless",
  "browser:virtual-display",
] as const;
export type BrowserCapacityTag = (typeof BROWSER_CAPACITY_TAGS)[number];

const browserBase = "/api/browser";
const browserSession = (id: string) => `${browserBase}/sessions/${encodeURIComponent(id)}`;

export const BrowserRoutes = {
  base: browserBase,
  status: `${browserBase}/status`,
  profiles: `${browserBase}/profiles`,
  profile: (id: string) => `${browserBase}/profiles/${encodeURIComponent(id)}`,
  sessions: `${browserBase}/sessions`,
  session: browserSession,
  navigate: (id: string) => `${browserSession(id)}/navigate`,
  back: (id: string) => `${browserSession(id)}/back`,
  forward: (id: string) => `${browserSession(id)}/forward`,
  reload: (id: string) => `${browserSession(id)}/reload`,
  snapshot: (id: string) => `${browserSession(id)}/snapshot`,
  act: (id: string) => `${browserSession(id)}/act`,
  batch: (id: string) => `${browserSession(id)}/batch`,
  input: (id: string) => `${browserSession(id)}/input`,
  eval: (id: string) => `${browserSession(id)}/eval`,
  console: (id: string) => `${browserSession(id)}/console`,
  network: (id: string) => `${browserSession(id)}/network`,
  har: (id: string) => `${browserSession(id)}/har`,
  viewport: (id: string) => `${browserSession(id)}/viewport`,
  wait: (id: string) => `${browserSession(id)}/wait`,
  screenshot: (id: string) => `${browserSession(id)}/screenshot`,
  streamTicket: (id: string) => `${browserSession(id)}/stream-ticket`,
  stream: (id: string) => `${browserSession(id)}/stream`,
  streamHttp: (id: string) => `${browserSession(id)}/stream-http`,
  escalate: (id: string) => `${browserSession(id)}/escalate`,
  lease: (id: string) => `${browserSession(id)}/lease`,
  leaseRenew: (id: string, leaseId: string) => `${browserSession(id)}/lease/${encodeURIComponent(leaseId)}/renew`,
  releaseLease: (id: string, leaseId: string) => `${browserSession(id)}/lease/${encodeURIComponent(leaseId)}`,
  handoff: (id: string) => `${browserSession(id)}/handoff`,
  handoffResume: (id: string) => `${browserSession(id)}/handoff/resume`,
  handoffCancel: (id: string) => `${browserSession(id)}/handoff/cancel`,
  emergencyStop: (id: string) => `${browserSession(id)}/emergency-stop`,
  syncState: (id: string) => `${browserSession(id)}/sync`,
  devServers: (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/dev-servers`,
} as const;
