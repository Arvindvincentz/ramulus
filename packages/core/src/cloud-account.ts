import { z } from "zod";
import { AccessSecret, HostRoute } from "./host-access.ts";
import { RAMULUS_URLS } from "./official-urls.ts";

/** Default official Ramulus Cloud Control Plane origin (strictly optional; disable via `RAMULUS_CLOUD_URL=off`). */
export const DEFAULT_CLOUD_CONTROL_PLANE_URL = RAMULUS_URLS.cloudApi;

export const CloudPlan = z.enum(["free", "plus", "pro", "max", "team", "enterprise"]);
export type CloudPlan = z.infer<typeof CloudPlan>;

export const CloudOAuthProvider = z.enum(["github", "google"]);
export type CloudOAuthProvider = z.infer<typeof CloudOAuthProvider>;

export const CloudClientKind = z.enum(["web", "desktop", "mobile", "cli", "host"]);
export type CloudClientKind = z.infer<typeof CloudClientKind>;

export const CloudProvidersDiscovery = z.object({
  controlPlaneUrl: z.url(),
  relayUrl: z.string().min(1),
  providers: z.object({
    github: z.boolean(),
    google: z.boolean(),
    email: z.boolean(),
  }),
  features: z
    .object({
      hostedSandbox: z.boolean().optional(),
      aiGateway: z.boolean().optional(),
      managedDb: z.boolean().optional(),
      managedSites: z.boolean().optional(),
      enterpriseOrg: z.boolean().optional(),
    })
    .optional(),
  legal: z.object({
    privacyUrl: z.url(),
    termsUrl: z.url(),
  }),
});
export type CloudProvidersDiscovery = z.infer<typeof CloudProvidersDiscovery>;

export const CloudUser = z.object({
  id: z.string().min(1).max(128),
  email: z.string().email().nullable(),
  emailVerified: z.boolean(),
  displayName: z.string().min(1).max(120),
  avatarUrl: z.string().url().nullable(),
  plan: CloudPlan,
  createdAt: z.number().int().nonnegative(),
});
export type CloudUser = z.infer<typeof CloudUser>;

export const CloudSubscriptionStatus = z.enum(["free", "trialing", "active", "past_due", "canceled", "expired"]);
export type CloudSubscriptionStatus = z.infer<typeof CloudSubscriptionStatus>;

export const CloudBillingInterval = z.enum(["month", "year"]);
export type CloudBillingInterval = z.infer<typeof CloudBillingInterval>;

export const CloudEntitlements = z.object({
  accountId: z.string().min(1).max(128),
  plan: CloudPlan,
  relayTier: z.enum(["free", "pro"]),
  relayDailyFrameLimit: z.number().int().nonnegative(),
  maxOnlineHosts: z.number().int().positive(),
  computerLiveRelay: z.boolean(),
  largeMediaRelay: z.boolean(),
  emailTaskDigest: z.boolean().optional(),
  cloudSync: z.boolean(),
  maxSyncRecords: z.number().int().positive().optional(),
  maxSyncBytes: z.number().int().positive().optional(),
  maxActiveShares: z.number().int().positive().optional(),
  maxShareTtlDays: z.number().int().positive().optional(),
  pushDailyLimit: z.number().int().nonnegative().optional(),
  apiRpm: z.number().int().positive().optional(),
  peerMesh: z.boolean().optional(),
  hostedSandbox: z.boolean().optional(),
  maxCloudSandboxes: z.number().int().nonnegative().optional(),
  aiGateway: z.boolean().optional(),
  managedDb: z.boolean().optional(),
  managedSites: z.boolean().optional(),
  enterpriseSso: z.boolean().optional(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  offlineGraceMs: z.number().int().nonnegative(),
});
export type CloudEntitlements = z.infer<typeof CloudEntitlements>;

export const CloudSessionTokens = z.object({
  sessionId: z.string().min(1).optional(),
  accessToken: z.string().min(16),
  refreshToken: z.string().min(16),
  expiresAt: z.number().int().positive(),
  user: CloudUser,
  entitlements: CloudEntitlements,
  entitlementsJwt: z.string().min(16),
});
export type CloudSessionTokens = z.infer<typeof CloudSessionTokens>;

export const CloudHostDirectoryRoute = z.object({
  kind: z.enum(["lan", "tailscale", "relay"]),
  origin: z.string().min(1).max(512),
  hostPublicKey: z.string().max(256).optional(),
  accessToken: z.string().max(256).optional(),
});
export type CloudHostDirectoryRoute = z.infer<typeof CloudHostDirectoryRoute>;

export const CloudHostDirectoryEntry = z.object({
  hostId: z.string().min(1).max(128),
  hostPublicKey: z.string().min(1).max(256),
  dataEpoch: z.string().min(1).max(128),
  name: z.string().min(1).max(120),
  platform: z.string().max(64).nullable(),
  version: z.string().max(64).nullable(),
  routes: z.array(CloudHostDirectoryRoute).max(16),
  relayEdge: z.string().max(64).nullable(),
  online: z.boolean(),
  offlineReason: z.string().max(64).nullable().optional(),
  activeAgentCount: z.number().int().nonnegative().optional(),
  pendingApprovalCount: z.number().int().nonnegative().optional(),
  meshOptIn: z.boolean().optional(),
  managedKind: z.enum(["self_hosted", "cloud_sandbox"]).optional(),
  lastSeenAt: z.number().int().nonnegative(),
  boundAt: z.number().int().nonnegative(),
});
export type CloudHostDirectoryEntry = z.infer<typeof CloudHostDirectoryEntry>;

/** Filters a cloud directory entry's routes down to strictly valid `HostRoute` records. */
export function parseCloudHostRoutes(routes: readonly CloudHostDirectoryRoute[]): HostRoute[] {
  const out: HostRoute[] = [];
  for (const route of routes) {
    const parsed = HostRoute.safeParse(route);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

export const CloudDeviceFlowStart = z.object({
  deviceCode: z.string().min(8).max(256),
  userCode: z.string().min(4).max(32),
  verificationUri: z.url(),
  verificationUriComplete: z.url(),
  expiresIn: z.number().int().positive(),
  interval: z.number().int().positive(),
});
export type CloudDeviceFlowStart = z.infer<typeof CloudDeviceFlowStart>;

export const CloudDeviceFlowPollResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }),
  z.object({ status: z.literal("denied") }),
  z.object({ status: z.literal("expired") }),
  z.object({
    status: z.literal("approved"),
    session: CloudSessionTokens,
  }),
]);
export type CloudDeviceFlowPollResult = z.infer<typeof CloudDeviceFlowPollResult>;

/** Local operator + proof of the original Desktop login. Never return a vault refresh token. */
export const CloudLocalSessionRequest = z.object({
  accountId: CloudUser.shape.id,
  sessionId: z.string().min(1).max(256),
  controlPlaneUrl: z.url(),
  refreshToken: z.string().min(16).max(4096),
});
export type CloudLocalSessionRequest = z.infer<typeof CloudLocalSessionRequest>;
export const CloudLocalAccess = CloudSessionTokens.omit({ refreshToken: true }).required({ sessionId: true });
export type CloudLocalAccess = z.infer<typeof CloudLocalAccess>;

export const CloudBindingStatus = z.object({
  enabled: z.boolean(),
  controlPlaneUrl: z.url().nullable(),
  bound: z.boolean(),
  user: CloudUser.nullable(),
  entitlements: CloudEntitlements.nullable(),
  entitlementsValid: z.boolean(),
  entitlementsSource: z.enum(["verified", "grace", "none"]),
  boundAt: z.number().int().nonnegative().nullable(),
  lastHeartbeatAt: z.number().int().nonnegative().nullable(),
  heartbeatFailure: z.enum(["sign_in", "network", "directory"]).optional(),
  lastError: z.string().nullable(),
});
export type CloudBindingStatus = z.infer<typeof CloudBindingStatus>;

export const CloudBindRequest = z.object({
  controlPlaneUrl: z.url().optional(),
  accessToken: z.string().min(16),
  refreshToken: z.string().min(16),
  expiresAt: z.number().int().positive().optional(),
  user: CloudUser,
  entitlements: CloudEntitlements.optional(),
  entitlementsJwt: z.string().min(16).optional(),
});
export type CloudBindRequest = z.infer<typeof CloudBindRequest>;

export const CloudUnbindRequest = z.object({
  revokeRemote: z.boolean().optional(),
});
export type CloudUnbindRequest = z.infer<typeof CloudUnbindRequest>;

export const CloudDevicePollRequest = z.object({
  deviceCode: z.string().min(8).max(256),
});
export type CloudDevicePollRequest = z.infer<typeof CloudDevicePollRequest>;

const Key = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(256);

/** Signed owner claim allowing a signed-in client of the same Ramulus Account to pair without scanning a QR code. */
export const CloudClaimRequest = z.object({
  accessToken: z.string().min(16).max(4096),
  name: z.string().trim().min(1).max(80),
  devicePublicKey: Key,
  deviceToken: AccessSecret,
  proof: Key,
});
export type CloudClaimRequest = z.infer<typeof CloudClaimRequest>;

export function cloudClaimProofPayload(
  hostId: string,
  input: Pick<CloudClaimRequest, "name" | "devicePublicKey" | "deviceToken">,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify(["ramulus-cloud-claim-v1", hostId, input.name, input.devicePublicKey, input.deviceToken]),
  );
}

/** Canonical message signed by the Host's Ed25519 identity key when binding to a Ramulus Cloud Account. */
export function cloudHostBindProofPayload(userId: string, hostId: string, nonce: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`ramulus-cloud-bind-v1:${userId}:${hostId}:${nonce}`);
}

export const CloudMeshSyncResult = z.object({
  added: z.array(z.string()),
  skipped: z.array(z.string()),
  failed: z.array(z.object({ hostId: z.string(), name: z.string(), error: z.string() })),
  totalEligible: z.number().int().nonnegative(),
});
export type CloudMeshSyncResult = z.infer<typeof CloudMeshSyncResult>;

export const CloudAccountRoutes = {
  status: "/api/cloud-account",
  providers: "/api/cloud-account/providers",
  bind: "/api/cloud-account/bind",
  unbind: "/api/cloud-account/unbind",
  refresh: "/api/cloud-account/refresh",
  localAccess: "/api/cloud-account/local-access",
  hosts: "/api/cloud-account/hosts",
  mesh: "/api/cloud-account/mesh",
  meshSync: "/api/cloud-account/mesh/sync",
  deviceStart: "/api/cloud-account/device/start",
  devicePoll: "/api/cloud-account/device/poll",
} as const;

// ── Layer 2 · Zero-Knowledge E2EE Cloud Sync Contracts ───────────────────────

export const CloudSyncNamespace = z.enum([
  "preferences",
  "library",
  "host_aliases",
  "companion_personas",
  "prompt_templates",
  "workspace_blueprints",
]);
export type CloudSyncNamespace = z.infer<typeof CloudSyncNamespace>;

export const ALL_CLOUD_SYNC_NAMESPACES: readonly CloudSyncNamespace[] = CloudSyncNamespace.options;

/** Canonical Cloud Sync wire constraints enforced by `POST /v1/sync/push`. */
export const CLOUD_SYNC_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
export const CLOUD_SYNC_CIPHERTEXT_RE = /^[A-Za-z0-9_-]{16,}$/;
export const CLOUD_SYNC_IV_RE = /^[A-Za-z0-9_-]{12,32}$/;
export const CLOUD_SYNC_MAX_PUSH_ITEMS = 50;
export const CLOUD_SYNC_MAX_ITEM_BYTES = 256 * 1024;
export const CLOUD_SYNC_MAX_BATCH_BYTES = 512 * 1024;

export const CloudSyncVaultMeta = z.object({
  kdfSalt: z.string().min(16).max(128),
  kdfIterations: z.number().int().min(100_000).max(2_000_000),
  keyCheck: z.string().min(16).max(128),
  vaultVersion: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type CloudSyncVaultMeta = z.infer<typeof CloudSyncVaultMeta>;

export const CloudSyncVaultStatus = z.object({
  configured: z.boolean(),
  vault: CloudSyncVaultMeta.nullable(),
  lastCursor: z.number().int().nonnegative(),
  recordCounts: z.record(z.string(), z.number().int().nonnegative()),
});
export type CloudSyncVaultStatus = z.infer<typeof CloudSyncVaultStatus>;

export const CloudSyncEnvelope = z.object({
  namespace: CloudSyncNamespace,
  syncId: z.string().regex(CLOUD_SYNC_ID_RE),
  cursor: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  ciphertext: z.string().regex(CLOUD_SYNC_CIPHERTEXT_RE),
  iv: z.string().regex(CLOUD_SYNC_IV_RE),
  deletedAt: z.number().int().positive().nullable(),
  updatedAt: z.number().int().nonnegative(),
  sizeBytes: z.number().int().nonnegative(),
});
export type CloudSyncEnvelope = z.infer<typeof CloudSyncEnvelope>;

export const CloudSyncPullResponse = z.object({
  cursor: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  // A page from an older vault can mix retired records with active ones.
  // Keep the server cursor even when every record on the page is skipped.
  records: z.preprocess(
    (records) => (Array.isArray(records) ? records.filter((record) => record?.namespace !== "drafts") : records),
    z.array(CloudSyncEnvelope),
  ),
  vault: CloudSyncVaultMeta.nullable().optional(),
});
export type CloudSyncPullResponse = z.infer<typeof CloudSyncPullResponse>;

export const CloudSyncPushItem = z.object({
  namespace: CloudSyncNamespace,
  syncId: z.string().regex(CLOUD_SYNC_ID_RE),
  baseVersion: z.number().int().nonnegative(),
  ciphertext: z.string().regex(CLOUD_SYNC_CIPHERTEXT_RE),
  iv: z.string().regex(CLOUD_SYNC_IV_RE),
  deletedAt: z.number().int().positive().nullable(),
});
export type CloudSyncPushItem = z.infer<typeof CloudSyncPushItem>;

export const CloudSyncPushResult = z.object({
  cursor: z.number().int().nonnegative(),
  accepted: z.array(
    z.object({
      namespace: CloudSyncNamespace,
      syncId: z.string(),
      version: z.number().int().positive(),
      cursor: z.number().int().positive(),
      updatedAt: z.number().int().nonnegative(),
    }),
  ),
  conflicts: z.array(
    z.object({
      namespace: CloudSyncNamespace,
      syncId: z.string(),
      remote: CloudSyncEnvelope,
    }),
  ),
});
export type CloudSyncPushResult = z.infer<typeof CloudSyncPushResult>;

/** Canonical AES-GCM AAD binding every encrypted sync envelope to its account, namespace, item ID, and version. */
export function cloudSyncEnvelopeAad(
  accountId: string,
  namespace: CloudSyncNamespace,
  syncId: string,
  version: number,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`ramulus-sync-v1:${accountId}:${namespace}:${syncId}:${version}`);
}

// ── Cloud Suite Contracts (Web Push, Vault Handoff, Sessions, Shares) ────────

export const CloudPushVapidKey = z.object({
  configured: z.boolean(),
  publicKey: z.string().nullable(),
});
export type CloudPushVapidKey = z.infer<typeof CloudPushVapidKey>;

export const CloudPushSubscriptionSummary = z.object({
  id: z.string().min(1),
  endpointOrigin: z.string(),
  deviceLabel: z.string(),
  platform: z.string(),
  createdAt: z.number().int().nonnegative(),
  lastUsedAt: z.number().int().nonnegative(),
});
export type CloudPushSubscriptionSummary = z.infer<typeof CloudPushSubscriptionSummary>;

export const CloudPushNotifyKind = z.enum(["approval_needed", "question", "turn_done", "test"]);
export type CloudPushNotifyKind = z.infer<typeof CloudPushNotifyKind>;

export const CloudVaultHandoffStart = z.object({
  handoffId: z.string().min(1),
  code: z.string().min(6).max(16),
  expiresAt: z.number().int().positive(),
});
export type CloudVaultHandoffStart = z.infer<typeof CloudVaultHandoffStart>;

export const CloudVaultHandoffLookup = z.object({
  handoffId: z.string().min(1),
  initiatorPubJwk: z.string().min(16),
  expiresAt: z.number().int().positive(),
});
export type CloudVaultHandoffLookup = z.infer<typeof CloudVaultHandoffLookup>;

export const CloudVaultHandoffPoll = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending"), expiresAt: z.number().int().positive() }),
  z.object({ status: z.literal("expired") }),
  z.object({ status: z.literal("approved"), sealedPayload: z.string().min(16) }),
]);
export type CloudVaultHandoffPoll = z.infer<typeof CloudVaultHandoffPoll>;

export const CloudActiveSession = z.object({
  id: z.string().min(1),
  deviceName: z.string(),
  clientKind: CloudClientKind,
  createdAt: z.number().int().nonnegative(),
  lastUsedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  isCurrent: z.boolean(),
});
export type CloudActiveSession = z.infer<typeof CloudActiveSession>;

export const CloudLinkedIdentity = z.object({
  provider: CloudOAuthProvider,
  email: z.string().nullable(),
  username: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
});
export type CloudLinkedIdentity = z.infer<typeof CloudLinkedIdentity>;

export const CloudIdentitiesResponse = z.object({
  email: z.string().nullable(),
  emailVerified: z.boolean(),
  identities: z.array(CloudLinkedIdentity),
});
export type CloudIdentitiesResponse = z.infer<typeof CloudIdentitiesResponse>;

export const CloudAccountPreferences = z.object({
  emailSecurityAlerts: z.boolean(),
  emailTaskDigest: z.boolean(),
});
export type CloudAccountPreferences = z.infer<typeof CloudAccountPreferences>;

export const CloudShareKind = z.enum(["markdown", "turn", "spec", "genui"]);
export type CloudShareKind = z.infer<typeof CloudShareKind>;

export const CloudShareSummary = z.object({
  id: z.string().min(1),
  kind: CloudShareKind,
  sizeBytes: z.number().int().nonnegative(),
  views: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});
export type CloudShareSummary = z.infer<typeof CloudShareSummary>;

export const CloudShareEnvelope = z.object({
  id: z.string().min(1),
  kind: CloudShareKind,
  ciphertext: z.string().min(16),
  iv: z.string().min(12).max(32),
  sizeBytes: z.number().int().nonnegative(),
  views: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});
export type CloudShareEnvelope = z.infer<typeof CloudShareEnvelope>;

// ── Plan Tiering, Live Usage & Subscription Reservation Contracts ────────────

export const CloudPlanTierSpec = z.object({
  plan: CloudPlan,
  relayTier: z.enum(["free", "pro"]),
  relayDailyFrameLimit: z.number().int().nonnegative(),
  maxOnlineHosts: z.number().int().positive(),
  computerLiveRelay: z.boolean(),
  largeMediaRelay: z.boolean(),
  emailTaskDigest: z.boolean(),
  cloudSync: z.boolean(),
  maxSyncRecords: z.number().int().positive(),
  maxSyncBytes: z.number().int().positive(),
  maxActiveShares: z.number().int().positive(),
  maxShareTtlDays: z.number().int().positive(),
  pushDailyLimit: z.number().int().nonnegative(),
  apiRpm: z.number().int().positive(),
  peerMesh: z.boolean(),
  hostedSandbox: z.boolean().optional(),
  maxCloudSandboxes: z.number().int().nonnegative().optional(),
  aiGateway: z.boolean().optional(),
  managedDb: z.boolean().optional(),
  managedSites: z.boolean().optional(),
  enterpriseSso: z.boolean().optional(),
  monthlyPriceUsd: z.number().nonnegative().nullable(),
  monthlyPriceCny: z.number().nonnegative().nullable().optional(),
  yearlyPriceUsd: z.number().nonnegative().nullable(),
});
export type CloudPlanTierSpec = z.infer<typeof CloudPlanTierSpec>;

export const CloudBillingPlansCatalog = z.object({
  mainland: z
    .object({
      currency: z.literal("CNY"),
      billing: z.literal("prepaid_month"),
      hostsIncluded: z.literal(false),
      minimumTeamSeats: z.literal(2),
    })
    .optional(),
  provisional: z.boolean().optional(),
  availability: z.literal("coming_soon").optional(),
  billingLive: z.boolean(),
  provider: z.enum(["stripe", "lemonsqueezy"]).nullable(),
  currency: z.string(),
  plans: z.array(CloudPlanTierSpec),
});
export type CloudBillingPlansCatalog = z.infer<typeof CloudBillingPlansCatalog>;

export const CloudSubscriptionView = z.object({
  plan: CloudPlan,
  status: CloudSubscriptionStatus,
  provider: z.string().nullable(),
  billingInterval: CloudBillingInterval.nullable(),
  currentPeriodEnd: z.number().int().nonnegative().nullable(),
  cancelAtPeriodEnd: z.boolean(),
  trialEndsAt: z.number().int().nonnegative().nullable(),
});
export type CloudSubscriptionView = z.infer<typeof CloudSubscriptionView>;

export const CloudUsageSnapshot = z.object({
  boundHosts: z.number().int().nonnegative(),
  syncRecords: z.number().int().nonnegative(),
  syncBytes: z.number().int().nonnegative(),
  activeShares: z.number().int().nonnegative(),
});
export type CloudUsageSnapshot = z.infer<typeof CloudUsageSnapshot>;

export const CloudBillingStatus = z.object({
  billingLive: z.boolean(),
  provider: z.enum(["stripe", "lemonsqueezy"]).nullable(),
  checkoutAvailable: z.boolean(),
  portalAvailable: z.boolean(),
  subscription: CloudSubscriptionView,
  entitlements: CloudEntitlements,
  entitlementsJwt: z.string().min(16),
  usage: CloudUsageSnapshot,
});
export type CloudBillingStatus = z.infer<typeof CloudBillingStatus>;

// ── Cloud Hosted Sandbox Host Reservation Contracts ──────────────────────────
// Forward-compatible closed-loop contract for launching ephemeral or 24/7 managed
// Ramulus Hosts directly from `ramulus.app` for visitors without a local Desktop Host.

export const CloudSandboxStatus = z.enum([
  "provisioning",
  "starting",
  "running",
  "sleeping",
  "waking",
  "snapshotting",
  "stopping",
  "stopped",
  "destroying",
  "destroyed",
  "error",
  "unavailable",
]);
export type CloudSandboxStatus = z.infer<typeof CloudSandboxStatus>;

export const CloudSandboxRegion = z.enum(["auto", "us", "eu", "ap"]);
export type CloudSandboxRegion = z.infer<typeof CloudSandboxRegion>;

export const CloudSandboxTemplate = z.enum(["starter", "node", "python", "fullstack"]);
export type CloudSandboxTemplate = z.infer<typeof CloudSandboxTemplate>;

export const CloudSandboxSize = z.enum(["xs", "s", "m", "l", "xl"]);
export type CloudSandboxSize = z.infer<typeof CloudSandboxSize>;

export const CloudSandboxMode = z.enum(["ephemeral", "hibernating", "always_on"]);
export type CloudSandboxMode = z.infer<typeof CloudSandboxMode>;

export const CloudSandboxNetworkPolicy = z.enum(["standard", "restricted", "isolated"]);
export type CloudSandboxNetworkPolicy = z.infer<typeof CloudSandboxNetworkPolicy>;

export const CloudSandboxPreviewUrl = z.object({
  port: z.number().int().min(1).max(65535),
  url: z.url(),
  label: z.string().max(80).optional(),
  shareable: z.boolean().optional(),
  expiresAt: z.number().int().nonnegative().nullable().optional(),
});
export type CloudSandboxPreviewUrl = z.infer<typeof CloudSandboxPreviewUrl>;

export const CloudSandboxCheckpoint = z.object({
  checkpointId: z.string().min(1).max(128),
  sandboxId: z.string().min(1).max(128),
  label: z.string().max(120).optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  createdAt: z.number().int().nonnegative(),
  status: z.enum(["creating", "ready", "restoring", "failed"]).optional(),
});
export type CloudSandboxCheckpoint = z.infer<typeof CloudSandboxCheckpoint>;

export const CloudSandboxUsage = z.object({
  activeMinutesMonth: z.number().nonnegative(),
  activeMinutesQuota: z.number().nonnegative().nullable().optional(),
  diskUsedBytes: z.number().int().nonnegative().optional(),
  diskLimitBytes: z.number().int().nonnegative().optional(),
});
export type CloudSandboxUsage = z.infer<typeof CloudSandboxUsage>;

export const CloudProjectResourceKind = z.enum(["sandbox", "gateway", "database", "site"]);
export type CloudProjectResourceKind = z.infer<typeof CloudProjectResourceKind>;

export const CloudProjectResourceRef = z.object({
  id: z.string().min(1).max(128),
  kind: CloudProjectResourceKind,
  name: z.string().min(1).max(120),
  status: z.string().max(48),
  consoleUrl: z.url().nullable().optional(),
  endpointUrl: z.url().nullable().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
});
export type CloudProjectResourceRef = z.infer<typeof CloudProjectResourceRef>;

export const CloudGatewaySummary = z.object({
  enabled: z.boolean(),
  baseUrl: z.url().nullable().optional(),
  modes: z.array(z.enum(["byok", "credits", "enterprise"])).optional(),
  creditBalanceMicroUsd: z.number().int().optional(),
});
export type CloudGatewaySummary = z.infer<typeof CloudGatewaySummary>;

export const CloudSandboxHost = z.object({
  sandboxId: z.string().min(1).max(128),
  hostId: z.string().min(1).max(128).nullable(),
  name: z.string().min(1).max(120),
  status: CloudSandboxStatus,
  region: CloudSandboxRegion,
  template: CloudSandboxTemplate,
  size: CloudSandboxSize.optional(),
  mode: CloudSandboxMode.optional(),
  orgId: z.string().min(1).max(128).nullable().optional(),
  projectId: z.string().min(1).max(128).nullable().optional(),
  previewUrls: z.array(CloudSandboxPreviewUrl).optional(),
  checkpointsCount: z.number().int().nonnegative().optional(),
  lastActiveAt: z.number().int().nonnegative().nullable().optional(),
  idleTimeoutSec: z.number().int().nonnegative().nullable().optional(),
  usage: CloudSandboxUsage.nullable().optional(),
  networkPolicy: CloudSandboxNetworkPolicy.optional(),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative().nullable(),
  hostEntry: CloudHostDirectoryEntry.nullable().optional(),
  error: z.string().max(400).nullable().optional(),
});
export type CloudSandboxHost = z.infer<typeof CloudSandboxHost>;

export const CloudSandboxAvailabilityReason = z.enum([
  "ok",
  "coming_soon",
  "sign_in_required",
  "plan_required",
  "quota_reached",
  "maintenance",
]);
export type CloudSandboxAvailabilityReason = z.infer<typeof CloudSandboxAvailabilityReason>;

export const CloudSandboxAvailability = z.object({
  available: z.boolean(),
  reason: CloudSandboxAvailabilityReason.optional(),
  waitlistUrl: z.url().optional(),
  regions: z.array(CloudSandboxRegion).optional(),
  templates: z.array(CloudSandboxTemplate).optional(),
  activeSandboxes: z.array(CloudSandboxHost).optional(),
});
export type CloudSandboxAvailability = z.infer<typeof CloudSandboxAvailability>;

export const CloudSandboxSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("empty") }),
  z.object({ kind: z.literal("git"), repoUrl: z.string(), branch: z.string().optional() }),
  z.object({ kind: z.literal("handoff"), sourceHostId: z.string(), sourceWorkspaceId: z.string() }),
]);
export type CloudSandboxSource = z.infer<typeof CloudSandboxSource>;

export const CreateCloudSandboxInput = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  region: CloudSandboxRegion.optional(),
  template: CloudSandboxTemplate.optional(),
  size: CloudSandboxSize.optional(),
  mode: CloudSandboxMode.optional(),
  idleTimeoutSec: z.number().int().nonnegative().optional(),
  orgId: z.string().min(1).max(128).optional(),
  projectId: z.string().min(1).max(128).optional(),
  networkPolicy: CloudSandboxNetworkPolicy.optional(),
  source: CloudSandboxSource.optional(),
});
export type CreateCloudSandboxInput = z.infer<typeof CreateCloudSandboxInput>;
