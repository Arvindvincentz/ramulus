// Multi-device connectivity, visual remote routing, redacted push gateway,
// Web/H5 step-up elevation, and cross-device continuity contracts.
import { z } from "zod";
import { Id } from "./model.ts";
import { NotificationKind, NotificationLocale, QuietHoursSchedule } from "./notifications.ts";

export const RelayMode = z.enum(["off", "official", "self_hosted"]);
export type RelayMode = z.infer<typeof RelayMode>;
export const DIRECT_STUN_URL = "stun:stun.cloudflare.com:3478";
export const DIRECT_STUN_URLS = [DIRECT_STUN_URL, "stun:stun.l.google.com:19302"] as const;

export const RemoteAccessConfig = z.object({
  lanEnabled: z.boolean(),
  lanOrigin: z.string().nullable(),
  tailscaleOrigin: z.string().nullable(),
  relayMode: RelayMode,
  relayUrl: z.string().nullable(),
  relayConfigured: z.boolean(),
  /** Missing on older Hosts that cannot negotiate direct application traffic. */
  allowNatTraversal: z.boolean().optional(),
  pushGatewayUrl: z.string().nullable(),
  pushEnabled: z.boolean(),
});
export type RemoteAccessConfig = z.infer<typeof RemoteAccessConfig>;

export const RemoteAccessConfigUpdate = z.object({
  /** Confirm the first-use LAN switch only while the Host still has no saved choice. */
  setupLan: z.boolean().optional(),
  lanEnabled: z.boolean().optional(),
  lanOrigin: z.string().trim().max(512).nullable().optional(),
  tailscaleOrigin: z.string().trim().max(512).nullable().optional(),
  relayMode: RelayMode.optional(),
  /** Dismiss first-use setup without disabling a concurrently configured Relay. */
  declineRelaySetup: z.literal(true).optional(),
  allowNatTraversal: z.boolean().optional(),
  relayUrl: z.string().trim().max(512).nullable().optional(),
  relayRegistrationToken: z.string().trim().max(256).nullable().optional(),
  relayAccessToken: z.string().trim().max(256).nullable().optional(),
  pushGatewayUrl: z.string().trim().max(512).nullable().optional(),
  pushEnabled: z.boolean().optional(),
});
export type RemoteAccessConfigUpdate = z.infer<typeof RemoteAccessConfigUpdate>;

export const RelayProvisionInput = z.object({
  relayMode: z.enum(["official", "self_hosted"]),
  /** Only provision the managed default while first-use setup is still pending. */
  onlyIfPending: z.literal(true).optional(),
  /** Apply the first-use LAN choice together with successful managed enrollment. */
  setupLan: z.boolean().optional(),
  relayUrl: z.string().trim().max(512).nullable().optional(),
  enrollmentKey: z.string().trim().max(256).nullable().optional(),
});
export type RelayProvisionInput = z.infer<typeof RelayProvisionInput>;

export const TailscaleServeEnableInput = z.object({
  port: z.number().int().min(1).max(65535).optional(),
});
export type TailscaleServeEnableInput = z.infer<typeof TailscaleServeEnableInput>;

export const TailscaleDiscovery = z.object({
  installed: z.boolean(),
  running: z.boolean(),
  dnsName: z.string().nullable(),
  suggestedOrigin: z.string().nullable(),
  httpsServeActive: z.boolean(),
  /** Unused Tailscale Serve HTTPS port candidate when Tailscale is running without an active Serve route for this Host. */
  recommendedServePort: z.number().int().min(1).max(65535).nullable().optional(),
  /** Ready-to-run `tailscale serve` command when Tailscale is running without an active Serve route for this Host. */
  recommendedServeCommand: z.string().max(256).nullable().optional(),
});
export type TailscaleDiscovery = z.infer<typeof TailscaleDiscovery>;

export const LanHostInfo = z.object({
  listenHost: z.string(),
  port: z.number().int().nonnegative(),
  lanIps: z.array(z.string()),
  suggestedHttpUrls: z.array(z.string()),
  /** True when the Host is actively accepting TCP connections on non-loopback LAN interfaces. */
  lanActive: z.boolean().optional(),
});
export type LanHostInfo = z.infer<typeof LanHostInfo>;

export const RelayRuntimeState = z.enum(["off", "unconfigured", "connecting", "connected", "error"]);
export type RelayRuntimeState = z.infer<typeof RelayRuntimeState>;

export const RelayQuotaState = z.enum(["ok", "near_limit", "limited"]);
export type RelayQuotaState = z.infer<typeof RelayQuotaState>;

export const RelayRuntimeStatus = z.object({
  state: RelayRuntimeState,
  connected: z.boolean(),
  error: z.string().nullable(),
  hostId: z.string(),
  hostPublicKey: z.string().nullable(),
  /** Optional HTTPS URL serving the zero-install Web/H5 Relay client (e.g. `https://ramulus.app/invite`). */
  webAppUrl: z.string().nullable().optional(),
  /** Connected edge PoP / region advertised by the Relay (e.g. `HKG`, `SJC`, `self-hosted`). */
  edgeRegion: z.string().max(32).nullable().optional(),
  /** Edge round-trip latency observed from zero-wake ping/pong keepalives (ms). */
  edgeRttMs: z.number().int().nonnegative().nullable().optional(),
  /** Service tier advertised by the Relay (e.g. `free`, `pro`, `self_hosted`). */
  tier: z.string().max(32).nullable().optional(),
  /** Fair-use quota health advertised by the Relay. */
  quotaState: RelayQuotaState.nullable().optional(),
  /** Optional UTC epoch ms when a daily fair-use quota window resets. */
  quotaResetAt: z.number().int().nullable().optional(),
});
export type RelayRuntimeStatus = z.infer<typeof RelayRuntimeStatus>;

export const RemoteAccessStatus = z.object({
  config: RemoteAccessConfig,
  envLocked: z.object({
    lanOrigin: z.boolean(),
    tailscaleOrigin: z.boolean(),
    relay: z.boolean(),
  }),
  tailscale: TailscaleDiscovery,
  lan: LanHostInfo,
  relay: RelayRuntimeStatus.optional(),
  /** Whether the official managed Relay service is enabled/live on this Host. */
  officialRelayAvailable: z.boolean().optional(),
  /** Only an affirmative value permits default enrollment on confirmed pairing. */
  relaySetupPending: z.boolean().optional(),
  /** Only an affirmative value permits preselecting LAN in the setup wizard. */
  lanSetupPending: z.boolean().optional(),
});
export type RemoteAccessStatus = z.infer<typeof RemoteAccessStatus>;

// ── Redacted Push Notifications (APNs / FCM via stateless Push Gateway) ──

export const PushPlatform = z.enum(["ios", "android"]);
export type PushPlatform = z.infer<typeof PushPlatform>;

export const PushEventKind = z.enum(["needs_approval", "needs_answer", "completed", "failed"]);
export type PushEventKind = z.infer<typeof PushEventKind>;

export const PushCategory = z.enum(["approval", "question", "task", "companion", "plan"]);
export type PushCategory = z.infer<typeof PushCategory>;

const NotificationPushTargetId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_][A-Za-z0-9._~-]*$/);

/** Channel-neutral target for internal Agent, Companion, or Plan push notifications. */
export const NotificationPushTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("agent"), hostId: NotificationPushTargetId, agentId: NotificationPushTargetId }).strict(),
  z
    .object({ kind: z.literal("companion"), hostId: NotificationPushTargetId, companionId: NotificationPushTargetId })
    .strict(),
  z
    .object({
      kind: z.literal("plan"),
      hostId: NotificationPushTargetId,
      scheduleId: NotificationPushTargetId,
      agentId: NotificationPushTargetId.optional(),
    })
    .strict(),
]);
export type NotificationPushTarget = z.infer<typeof NotificationPushTarget>;

export const PushTokenRegistration = z.object({
  platform: PushPlatform,
  token: z.string().trim().min(8).max(512),
  deviceLabel: z.string().trim().max(120).optional(),
  mutedEvents: z.array(PushEventKind).max(4).optional(),
  mutedKinds: z.array(NotificationKind).max(16).optional(),
  locale: NotificationLocale.optional(),
  dndUntil: z.number().int().nullable().optional(),
  quietHours: QuietHoursSchedule.optional(),
});
export type PushTokenRegistration = z.infer<typeof PushTokenRegistration>;

/** Strict zero-content-leakage payload forwarded through the stateless Push Gateway. */
export const RedactedPushPayload = z.object({
  hostId: z.string().min(1).max(128),
  agentId: z.string().min(1).max(128),
  event: PushEventKind,
  title: z.string().min(1).max(80),
  body: z.string().min(1).max(140),
  deepLink: z.string().min(1).max(256),
  timestamp: z.number().int(),
  badge: z.number().int().nonnegative().max(9999).optional(),
  category: PushCategory.optional(),
  target: NotificationPushTarget.optional(),
});
export type RedactedPushPayload = z.infer<typeof RedactedPushPayload>;

// ── Cross-Device Continuity ──

export const ReadAnchor = z.object({
  agentId: Id,
  lastReadTurnId: Id.nullable(),
  updatedAt: z.number().int(),
});
export type ReadAnchor = z.infer<typeof ReadAnchor>;

export const RecentTabEntry = z.object({
  key: z.string().min(1).max(256),
  kind: z.enum(["agent", "file", "terminal", "spec"]),
  title: z.string().min(1).max(160),
  workspaceId: Id.nullable(),
  updatedAt: z.number().int(),
  deviceName: z.string().max(120).nullable(),
});
export type RecentTabEntry = z.infer<typeof RecentTabEntry>;

// ── Web/H5 Step-Up Administration ──

export const StepUpStatus = z.object({
  elevated: z.boolean(),
  expiresAt: z.number().int().nullable(),
  loopback: z.boolean(),
});
export type StepUpStatus = z.infer<typeof StepUpStatus>;

export const StepUpStartResult = z.object({
  challengeId: Id,
  expiresAt: z.number().int(),
  /** Only populated for local-operator inspection or localhost convenience. */
  code: z.string().optional(),
});
export type StepUpStartResult = z.infer<typeof StepUpStartResult>;

export const StepUpVerifyInput = z.object({
  code: z.string().trim().min(6).max(64),
});
export type StepUpVerifyInput = z.infer<typeof StepUpVerifyInput>;

export const StepUpPendingChallenge = z.object({
  challengeId: Id,
  code: z.string().min(6).max(64),
  expiresAt: z.number().int(),
  createdAt: z.number().int(),
});
export type StepUpPendingChallenge = z.infer<typeof StepUpPendingChallenge>;

export const BrowserSessionSummary = z.object({
  id: z.string().min(1),
  label: z.string(),
  createdAt: z.number().int(),
  lastSeenAt: z.number().int(),
  expiresAt: z.number().int(),
  elevatedUntil: z.number().int().nullable(),
  current: z.boolean().optional(),
});
export type BrowserSessionSummary = z.infer<typeof BrowserSessionSummary>;

export const ConnectivityRoutes = {
  remoteAccess: "/api/host/remote-access",
  relayProvision: "/api/host/remote-access/relay/provision",
  tailscaleServe: "/api/host/remote-access/tailscale/serve",
  pushToken: "/api/devices/push-token",
  readAnchor: (agentId: string) => `/api/continuity/read-anchor/${encodeURIComponent(agentId)}`,
  recentTabs: "/api/continuity/recent-tabs",
  stepUpStatus: "/api/auth/step-up/status",
  stepUpStart: "/api/auth/step-up/start",
  stepUpVerify: "/api/auth/step-up/verify",
  stepUpPending: "/api/auth/step-up/pending",
  browserLogout: "/api/auth/logout",
  browserSessions: "/api/auth/browser-sessions",
  browserSession: (id: string) => `/api/auth/browser-sessions/${encodeURIComponent(id)}`,
} as const;
