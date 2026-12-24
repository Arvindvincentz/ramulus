// Client SDK adapter for the optional Ramulus Cloud Control Plane (`https://api.ramulus.app`).
// Handles OAuth 2.1 + PKCE (GitHub / Google), Email 6-digit OTP, RFC 8628 Device Code Flow,
// session refresh, App Store-compliant account deletion, and Layer 1 Account Host Directory queries.
import {
  CloudAccountPreferences,
  CloudActiveSession,
  type CloudBillingInterval,
  CloudBillingPlansCatalog,
  CloudBillingStatus,
  type CloudClientKind,
  CloudDeviceFlowPollResult,
  CloudDeviceFlowStart,
  CloudEntitlements,
  CloudHostDirectoryEntry,
  CloudIdentitiesResponse,
  type CloudOAuthProvider,
  CloudProjectResourceRef,
  CloudProvidersDiscovery,
  type CloudPushNotifyKind,
  CloudPushSubscriptionSummary,
  CloudPushVapidKey,
  CloudSandboxAvailability,
  CloudSandboxCheckpoint,
  CloudSandboxHost,
  CloudSandboxPreviewUrl,
  CloudSessionTokens,
  CloudShareEnvelope,
  type CloudShareKind,
  CloudShareSummary,
  type CloudSyncNamespace,
  CloudSyncPullResponse,
  type CloudSyncPushItem,
  CloudSyncPushResult,
  CloudSyncVaultStatus,
  CloudUser,
  CloudVaultHandoffLookup,
  CloudVaultHandoffPoll,
  CloudVaultHandoffStart,
  type CreateCloudSandboxInput,
  DEFAULT_CLOUD_CONTROL_PLANE_URL,
  RAMULUS_URLS,
} from "@ramulus/core";
import { z } from "zod";

const CloudErrorBody = z.object({
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
      retryAfterSec: z.number().optional(),
      resource: z.string().optional(),
      limit: z.number().optional(),
      current: z.number().optional(),
      upgradeSuggested: z.boolean().optional(),
    })
    .optional(),
});

export interface CloudApiErrorMeta {
  retryAfterSec?: number | undefined;
  resource?: string | undefined;
  limit?: number | undefined;
  current?: number | undefined;
  upgradeSuggested?: boolean | undefined;
}

export class CloudApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSec?: number | undefined;
  readonly resource?: string | undefined;
  readonly limit?: number | undefined;
  readonly current?: number | undefined;
  readonly upgradeSuggested?: boolean | undefined;

  constructor(status: number, code: string, message: string, meta?: CloudApiErrorMeta) {
    super(message);
    this.name = "CloudApiError";
    this.status = status;
    this.code = code;
    this.retryAfterSec = meta?.retryAfterSec;
    this.resource = meta?.resource;
    this.limit = meta?.limit;
    this.current = meta?.current;
    this.upgradeSuggested = meta?.upgradeSuggested;
  }
}

export interface CloudClientOptions {
  controlPlaneUrl?: string;
  fetch?: typeof globalThis.fetch;
  /** Selects Nightly's independent Cloud sync vault and billing status API. */
  distribution?: "nightly";
}

export interface PreparedOAuthPkce {
  provider: CloudOAuthProvider;
  authorizeUrl: string;
  codeVerifier: string;
  codeChallenge: string;
  state: string;
  redirectUri: string;
}

export interface CloudEmailOtpStartResult {
  challengeId: string;
  email: string;
  expiresAt: number;
  cooldownSec: number;
}

export interface CloudAccountIdentity {
  provider: CloudOAuthProvider;
  email: string | null;
  username: string | null;
}

export interface CloudAccountOverview {
  user: CloudUser;
  identities: CloudAccountIdentity[];
  entitlements: CloudEntitlements;
  entitlementsJwt: string;
  hostsCount: number;
}

const EmailOtpStartSchema = z.object({
  challengeId: z.string().min(1),
  email: z.string().email(),
  expiresAt: z.number().int().positive(),
  cooldownSec: z.number().int().nonnegative(),
});

const AccountOverviewSchema = z.object({
  user: CloudUser,
  identities: z.array(
    z.object({
      provider: z.enum(["github", "google"]),
      email: z.string().nullable(),
      username: z.string().nullable(),
    }),
  ),
  entitlements: CloudEntitlements,
  entitlementsJwt: z.string().min(16),
  hostsCount: z.number().int().nonnegative(),
});

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomBase64Url(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64UrlEncode(buf);
}

async function sha256Base64Url(value: string): Promise<string> {
  const encoded = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return base64UrlEncode(new Uint8Array(digest));
}

function normalizeOrigin(raw?: string): string {
  let input = raw?.trim() || DEFAULT_CLOUD_CONTROL_PLANE_URL;
  while (input.endsWith("/")) input = input.slice(0, -1);
  const parsed = new URL(input);
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost"))
  ) {
    throw new Error("Ramulus Cloud control plane URL must use HTTPS (or loopback HTTP)");
  }
  return parsed.origin;
}

export function createCloudClient(options: CloudClientOptions = {}) {
  const controlPlaneUrl = normalizeOrigin(options.controlPlaneUrl);
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const syncRoute = options.distribution === "nightly" ? "/v1/nightly/sync" : "/v1/sync";

  async function requestJson<T>(
    path: string,
    init: RequestInit = {},
    schema?: z.ZodType<T>,
  ): Promise<{ status: number; data: T }> {
    const res = await fetchImpl(`${controlPlaneUrl}${path}`, {
      credentials: "omit",
      cache: "no-store",
      ...init,
    });
    const text = await res.text();
    let raw: unknown = null;
    if (text) {
      try {
        raw = JSON.parse(text);
      } catch {
        raw = null;
      }
    }
    if (!res.ok) {
      const errParsed = CloudErrorBody.safeParse(raw);
      const errObj = errParsed.success ? errParsed.data.error : undefined;
      const code = errObj?.code ?? `http_${res.status}`;
      const message = errObj?.message ?? `Cloud API request failed (${res.status})`;
      const retryHeader = Number.parseInt(res.headers.get("retry-after") ?? "", 10);
      const retryAfterSec =
        typeof errObj?.retryAfterSec === "number"
          ? errObj.retryAfterSec
          : Number.isFinite(retryHeader) && retryHeader > 0
            ? retryHeader
            : undefined;
      throw new CloudApiError(res.status, code, message, {
        retryAfterSec,
        resource: errObj?.resource,
        limit: errObj?.limit,
        current: errObj?.current,
        upgradeSuggested: errObj?.upgradeSuggested,
      });
    }
    return {
      status: res.status,
      data: schema ? schema.parse(raw) : (raw as T),
    };
  }

  return {
    controlPlaneUrl,

    async getProviders(signal?: AbortSignal): Promise<CloudProvidersDiscovery> {
      const { data } = await requestJson(
        "/v1/auth/providers",
        { method: "GET", ...(signal ? { signal } : {}) },
        CloudProvidersDiscovery,
      );
      return data;
    },

    async prepareOAuthPkce(
      provider: CloudOAuthProvider,
      redirectUri: string,
      clientKind: CloudClientKind = "web",
    ): Promise<PreparedOAuthPkce> {
      const codeVerifier = randomBase64Url(32);
      const codeChallenge = await sha256Base64Url(codeVerifier);
      const state = randomBase64Url(18);
      const authorize = new URL(`${controlPlaneUrl}/v1/auth/oauth/${provider}/start`);
      authorize.searchParams.set("redirect_uri", redirectUri);
      authorize.searchParams.set("code_challenge", codeChallenge);
      authorize.searchParams.set("code_challenge_method", "S256");
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("client_kind", clientKind);
      return {
        provider,
        authorizeUrl: authorize.toString(),
        codeVerifier,
        codeChallenge,
        state,
        redirectUri,
      };
    },

    async exchangeOAuthCode(
      input: { code: string; codeVerifier: string; redirectUri: string; deviceName?: string },
      signal?: AbortSignal,
    ): Promise<CloudSessionTokens> {
      const { data } = await requestJson(
        "/v1/auth/token",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            grant_type: "authorization_code",
            code: input.code,
            code_verifier: input.codeVerifier,
            redirect_uri: input.redirectUri,
            ...(input.deviceName ? { device_name: input.deviceName } : {}),
          }),
          ...(signal ? { signal } : {}),
        },
        CloudSessionTokens,
      );
      return data;
    },

    async refreshSession(refreshToken: string, signal?: AbortSignal): Promise<CloudSessionTokens> {
      const stored = loadStoredCloudSession();
      const current = stored?.refreshToken === refreshToken ? stored : null;
      const rotate = () =>
        requestJson(
          "/v1/auth/token",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              grant_type: "refresh_token",
              refresh_token: refreshToken,
            }),
            ...(signal ? { signal } : {}),
          },
          CloudSessionTokens,
        );
      if (!current) return (await rotate()).data;

      // Another tab may have refreshed or signed out while the request was in flight.
      // Never reuse credentials from a different login, even for the same account.
      const reread = () => {
        const next = loadStoredCloudSession();
        if (
          !next ||
          next.user.id !== current.user.id ||
          (current.sessionId ? next.sessionId !== current.sessionId : next.refreshToken !== refreshToken)
        ) {
          throw new CloudApiError(401, "session_changed", "The active session changed");
        }
        return next;
      };
      try {
        const { data } = await rotate();
        const latest = reread();
        if (latest.refreshToken !== refreshToken) return latest;
        if ((current.sessionId && data.sessionId !== current.sessionId) || data.user.id !== current.user.id) {
          throw new CloudApiError(401, "session_changed", "The active session changed");
        }
        saveStoredCloudSession(data);
        return data;
      } catch (error) {
        if (!(error instanceof CloudApiError) || error.code !== "refresh_in_progress") throw error;
        // Wait for the winning tab to publish its result. Never replay the old token.
        for (const delay of [0, 30, 80, 200, 400, 800]) {
          if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay));
          signal?.throwIfAborted();
          const latest = reread();
          if (latest.refreshToken !== refreshToken && latest.expiresAt > Date.now()) return latest;
        }
        // The rotation was committed but no tab retained its result. Replaying
        // the old token after the grace period would revoke this session.
        throw new CloudApiError(401, "refresh_unavailable", "Please sign in again to resume cloud sync");
      }
    },

    async startEmailOtp(email: string, signal?: AbortSignal): Promise<CloudEmailOtpStartResult> {
      const { data } = await requestJson(
        "/v1/auth/email/start",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: email.trim() }),
          ...(signal ? { signal } : {}),
        },
        EmailOtpStartSchema,
      );
      return data;
    },

    async verifyEmailOtp(
      input: {
        challengeId: string;
        email: string;
        code: string;
        deviceName?: string;
        clientKind?: CloudClientKind;
      },
      signal?: AbortSignal,
    ): Promise<CloudSessionTokens> {
      const { data } = await requestJson(
        "/v1/auth/email/verify",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            challengeId: input.challengeId,
            email: input.email.trim(),
            code: input.code.replace(/\s+/g, ""),
            ...(input.deviceName ? { deviceName: input.deviceName } : {}),
            ...(input.clientKind ? { clientKind: input.clientKind } : {}),
          }),
          ...(signal ? { signal } : {}),
        },
        CloudSessionTokens,
      );
      return data;
    },

    async startDeviceAuth(clientName?: string, signal?: AbortSignal): Promise<CloudDeviceFlowStart> {
      const { data } = await requestJson(
        "/v1/auth/device/start",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(clientName ? { clientName } : {}),
          ...(signal ? { signal } : {}),
        },
        CloudDeviceFlowStart,
      );
      return data;
    },

    async approveDeviceCode(
      accessToken: string,
      userCode: string,
      decision: "approved" | "deny" = "approved",
      signal?: AbortSignal,
    ): Promise<{ ok: boolean; status: string; userCode: string }> {
      const { data } = await requestJson<{ ok: boolean; status: string; userCode: string }>("/v1/auth/device/approve", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ userCode, decision }),
        ...(signal ? { signal } : {}),
      });
      return data;
    },

    async pollDeviceAuth(deviceCode: string, signal?: AbortSignal): Promise<CloudDeviceFlowPollResult> {
      try {
        const { status, data } = await requestJson<Record<string, unknown>>("/v1/auth/device/poll", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ deviceCode }),
          ...(signal ? { signal } : {}),
        });
        if (status === 202 || data?.status === "pending") {
          return { status: "pending" };
        }
        if (data?.status === "approved") {
          return CloudDeviceFlowPollResult.parse({
            status: "approved",
            session: CloudSessionTokens.parse(data),
          });
        }
        return { status: "expired" };
      } catch (err) {
        if (err instanceof CloudApiError) {
          if (err.status === 403 || err.code === "access_denied") return { status: "denied" };
          if (err.status === 400 && (err.code === "expired_token" || err.code === "invalid_grant")) {
            return { status: "expired" };
          }
        }
        throw err;
      }
    },

    async getAccount(accessToken: string, signal?: AbortSignal): Promise<CloudAccountOverview> {
      const { data } = await requestJson(
        "/v1/account",
        {
          method: "GET",
          headers: { authorization: `Bearer ${accessToken}` },
          ...(signal ? { signal } : {}),
        },
        AccountOverviewSchema,
      );
      return data;
    },

    async logout(accessToken: string, refreshToken?: string, signal?: AbortSignal): Promise<void> {
      await requestJson("/v1/auth/logout", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(refreshToken ? { refreshToken } : {}),
        ...(signal ? { signal } : {}),
      });
    },

    async deleteAccount(accessToken: string, signal?: AbortSignal): Promise<{ ok: boolean; deletedAccountId: string }> {
      const { data } = await requestJson<{ ok: boolean; deletedAccountId: string }>("/v1/account", {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirm: "DELETE" }),
        ...(signal ? { signal } : {}),
      });
      return data;
    },

    async listHosts(accessToken: string, signal?: AbortSignal): Promise<CloudHostDirectoryEntry[]> {
      const { data } = await requestJson<{ hosts?: unknown[] }>("/v1/hosts", {
        method: "GET",
        headers: { authorization: `Bearer ${accessToken}` },
        ...(signal ? { signal } : {}),
      });
      if (!Array.isArray(data.hosts)) return [];
      const out: CloudHostDirectoryEntry[] = [];
      for (const item of data.hosts) {
        const parsed = CloudHostDirectoryEntry.safeParse(item);
        if (parsed.success) out.push(parsed.data);
      }
      return out;
    },

    async unbindHost(accessToken: string, hostId: string, signal?: AbortSignal): Promise<void> {
      await requestJson(`/v1/hosts/${encodeURIComponent(hostId)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${accessToken}` },
        ...(signal ? { signal } : {}),
      });
    },

    // ── Layer 2 · Zero-Knowledge E2EE Sync Vault ──

    async getSyncVault(accessToken: string, signal?: AbortSignal): Promise<CloudSyncVaultStatus> {
      const { data } = await requestJson(
        `${syncRoute}/vault`,
        {
          method: "GET",
          headers: { authorization: `Bearer ${accessToken}` },
          ...(signal ? { signal } : {}),
        },
        CloudSyncVaultStatus,
      );
      return data;
    },

    async putSyncVault(
      accessToken: string,
      input: {
        kdfSalt: string;
        kdfIterations: number;
        keyCheck: string;
        resetRecords?: boolean;
        vaultVersion?: number;
      },
      signal?: AbortSignal,
    ): Promise<CloudSyncVaultStatus> {
      const { data } = await requestJson(
        `${syncRoute}/vault`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(input),
          ...(signal ? { signal } : {}),
        },
        CloudSyncVaultStatus,
      );
      return data;
    },

    async pullSync(
      accessToken: string,
      options: { since?: number; namespace?: CloudSyncNamespace; limit?: number } = {},
      signal?: AbortSignal,
    ): Promise<CloudSyncPullResponse> {
      const params = new URLSearchParams();
      if (options.since !== undefined) params.set("since", String(Math.max(0, Math.trunc(options.since))));
      if (options.namespace) params.set("namespace", options.namespace);
      if (options.limit !== undefined)
        params.set("limit", String(Math.max(1, Math.min(200, Math.trunc(options.limit)))));
      const qs = params.toString();
      const { data } = await requestJson(
        `${syncRoute}/pull${qs ? `?${qs}` : ""}`,
        {
          method: "GET",
          headers: { authorization: `Bearer ${accessToken}` },
          ...(signal ? { signal } : {}),
        },
        CloudSyncPullResponse,
      );
      return data;
    },

    async pushSync(
      accessToken: string,
      items: readonly CloudSyncPushItem[],
      signal?: AbortSignal,
      vaultVersion?: number,
    ): Promise<CloudSyncPushResult> {
      const res = await fetchImpl(`${controlPlaneUrl}${syncRoute}/push`, {
        method: "POST",
        credentials: "omit",
        cache: "no-store",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ items, vaultVersion }),
        ...(signal ? { signal } : {}),
      });
      const text = await res.text();
      let raw: unknown = null;
      if (text) {
        try {
          raw = JSON.parse(text);
        } catch {
          raw = null;
        }
      }
      // 409 carries per-item conflict envelopes cleanly so the client can merge and retry!
      if (!res.ok && !(res.status === 409 && CloudSyncPushResult.safeParse(raw).success)) {
        const errParsed = CloudErrorBody.safeParse(raw);
        const code = errParsed.success && errParsed.data.error?.code ? errParsed.data.error.code : `http_${res.status}`;
        const message =
          errParsed.success && errParsed.data.error?.message
            ? errParsed.data.error.message
            : `Cloud Sync push failed (${res.status})`;
        throw new CloudApiError(res.status, code, message);
      }
      return CloudSyncPushResult.parse(raw);
    },

    async clearSync(
      accessToken: string,
      resetVault = false,
      signal?: AbortSignal,
      vaultVersion?: number,
    ): Promise<{ ok: boolean }> {
      const { data } = await requestJson<{ ok: boolean }>(syncRoute, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ resetVault, vaultVersion }),
        ...(signal ? { signal } : {}),
      });
      return data;
    },

    async setHostMeshOptIn(
      accessToken: string,
      hostId: string,
      meshOptIn: boolean,
      signal?: AbortSignal,
    ): Promise<{ ok: boolean; hostId: string; meshOptIn: boolean }> {
      const { data } = await requestJson<{ ok: boolean; hostId: string; meshOptIn: boolean }>(
        `/v1/hosts/${encodeURIComponent(hostId)}/mesh`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ meshOptIn }),
          ...(signal ? { signal } : {}),
        },
      );
      return data;
    },

    // ── Zero-Knowledge ECDH Vault Key Handoff ──

    async startVaultHandoff(
      accessToken: string,
      initiatorPubJwk: string,
      signal?: AbortSignal,
    ): Promise<CloudVaultHandoffStart> {
      const { data } = await requestJson(
        `${syncRoute}/handoff/start`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ initiatorPubJwk }),
          ...(signal ? { signal } : {}),
        },
        CloudVaultHandoffStart,
      );
      return data;
    },

    async lookupVaultHandoff(
      accessToken: string,
      code: string,
      signal?: AbortSignal,
    ): Promise<CloudVaultHandoffLookup> {
      const { data } = await requestJson(
        `${syncRoute}/handoff/lookup`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ code }),
          ...(signal ? { signal } : {}),
        },
        CloudVaultHandoffLookup,
      );
      return data;
    },

    async approveVaultHandoff(
      accessToken: string,
      code: string,
      sealedPayload: string,
      signal?: AbortSignal,
    ): Promise<{ ok: boolean }> {
      const { data } = await requestJson<{ ok: boolean }>(`${syncRoute}/handoff/approve`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ code, sealedPayload }),
        ...(signal ? { signal } : {}),
      });
      return data;
    },

    async pollVaultHandoff(
      accessToken: string,
      handoffId: string,
      signal?: AbortSignal,
    ): Promise<CloudVaultHandoffPoll> {
      const { data } = await requestJson(
        `${syncRoute}/handoff/${encodeURIComponent(handoffId)}`,
        {
          method: "GET",
          headers: { authorization: `Bearer ${accessToken}` },
          ...(signal ? { signal } : {}),
        },
        CloudVaultHandoffPoll,
      );
      return data;
    },

    // ── Web Push (VAPID) & Email Digest ──

    async getPushVapidKey(signal?: AbortSignal): Promise<CloudPushVapidKey> {
      const { data } = await requestJson(
        "/v1/push/vapid-key",
        { method: "GET", ...(signal ? { signal } : {}) },
        CloudPushVapidKey,
      );
      return data;
    },

    async listPushSubscriptions(accessToken: string, signal?: AbortSignal): Promise<CloudPushSubscriptionSummary[]> {
      const { data } = await requestJson<{ subscriptions?: unknown[] }>("/v1/push/subscriptions", {
        method: "GET",
        headers: { authorization: `Bearer ${accessToken}` },
        ...(signal ? { signal } : {}),
      });
      if (!Array.isArray(data.subscriptions)) return [];
      return data.subscriptions
        .map((item) => CloudPushSubscriptionSummary.safeParse(item))
        .filter((r) => r.success)
        .map((r) => r.data);
    },

    async registerPushSubscription(
      accessToken: string,
      input: { endpoint: string; p256dh: string; auth: string; deviceLabel?: string; platform?: string },
      signal?: AbortSignal,
    ): Promise<{ ok: boolean; id: string }> {
      const { data } = await requestJson<{ ok: boolean; id: string }>("/v1/push/subscriptions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      });
      return data;
    },

    async deletePushSubscription(accessToken: string, id: string, signal?: AbortSignal): Promise<void> {
      await requestJson(`/v1/push/subscriptions/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${accessToken}` },
        ...(signal ? { signal } : {}),
      });
    },

    async dispatchPushNotification(
      accessToken: string,
      input: {
        kind: CloudPushNotifyKind;
        title: string;
        body?: string;
        hostId?: string;
        hostName?: string;
        agentId?: string;
        deepLink?: string;
      },
      signal?: AbortSignal,
    ): Promise<{ ok: boolean; sentPush: number; pruned: number; sentEmail: boolean }> {
      const { data } = await requestJson<{ ok: boolean; sentPush: number; pruned: number; sentEmail: boolean }>(
        "/v1/push/notify",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(input),
          ...(signal ? { signal } : {}),
        },
      );
      return data;
    },

    // ── Active Sessions, Multi-Provider Account Linking & Security Preferences ──

    async listSessions(accessToken: string, signal?: AbortSignal): Promise<CloudActiveSession[]> {
      const { data } = await requestJson<{ sessions?: unknown[] }>("/v1/auth/sessions", {
        method: "GET",
        headers: { authorization: `Bearer ${accessToken}` },
        ...(signal ? { signal } : {}),
      });
      if (!Array.isArray(data.sessions)) return [];
      return data.sessions
        .map((item) => CloudActiveSession.safeParse(item))
        .filter((r) => r.success)
        .map((r) => r.data);
    },

    async revokeSession(accessToken: string, sessionId: string, signal?: AbortSignal): Promise<void> {
      await requestJson(`/v1/auth/sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${accessToken}` },
        ...(signal ? { signal } : {}),
      });
    },

    async listIdentities(accessToken: string, signal?: AbortSignal): Promise<CloudIdentitiesResponse> {
      const { data } = await requestJson(
        "/v1/auth/identities",
        {
          method: "GET",
          headers: { authorization: `Bearer ${accessToken}` },
          ...(signal ? { signal } : {}),
        },
        CloudIdentitiesResponse,
      );
      return data;
    },

    async startOAuthLink(
      accessToken: string,
      provider: CloudOAuthProvider,
      redirectUri: string,
      signal?: AbortSignal,
    ): Promise<{ authorizeUrl: string }> {
      const { data } = await requestJson<{ authorizeUrl: string }>(`/v1/auth/oauth/${provider}/link-start`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ redirectUri }),
        ...(signal ? { signal } : {}),
      });
      return data;
    },

    async unlinkIdentity(accessToken: string, provider: CloudOAuthProvider, signal?: AbortSignal): Promise<void> {
      await requestJson(`/v1/auth/identities/${provider}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${accessToken}` },
        ...(signal ? { signal } : {}),
      });
    },

    async getAccountPreferences(accessToken: string, signal?: AbortSignal): Promise<CloudAccountPreferences> {
      const { data } = await requestJson(
        "/v1/account/preferences",
        {
          method: "GET",
          headers: { authorization: `Bearer ${accessToken}` },
          ...(signal ? { signal } : {}),
        },
        CloudAccountPreferences,
      );
      return data;
    },

    async updateAccountPreferences(
      accessToken: string,
      patch: Partial<CloudAccountPreferences>,
      signal?: AbortSignal,
    ): Promise<CloudAccountPreferences> {
      const { data } = await requestJson(
        "/v1/account/preferences",
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(patch),
          ...(signal ? { signal } : {}),
        },
        CloudAccountPreferences,
      );
      return data;
    },

    // ── Zero-Knowledge Encrypted Share Snapshots ──

    async createEncryptedShare(
      accessToken: string,
      input: { kind: CloudShareKind; ciphertext: string; iv: string; ttlDays?: number },
      signal?: AbortSignal,
    ): Promise<{
      id: string;
      kind: CloudShareKind;
      sizeBytes: number;
      createdAt: number;
      expiresAt: number;
      sharePath: string;
    }> {
      const { data } = await requestJson<{
        id: string;
        kind: CloudShareKind;
        sizeBytes: number;
        createdAt: number;
        expiresAt: number;
        sharePath: string;
      }>("/v1/shares", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      });
      return data;
    },

    async listEncryptedShares(accessToken: string, signal?: AbortSignal): Promise<CloudShareSummary[]> {
      const { data } = await requestJson<{ shares?: unknown[] }>("/v1/shares", {
        method: "GET",
        headers: { authorization: `Bearer ${accessToken}` },
        ...(signal ? { signal } : {}),
      });
      if (!Array.isArray(data.shares)) return [];
      return data.shares
        .map((item) => CloudShareSummary.safeParse(item))
        .filter((r) => r.success)
        .map((r) => r.data);
    },

    async getEncryptedShare(id: string, signal?: AbortSignal): Promise<CloudShareEnvelope> {
      const { data } = await requestJson(
        `/v1/shares/${encodeURIComponent(id)}`,
        { method: "GET", ...(signal ? { signal } : {}) },
        CloudShareEnvelope,
      );
      return data;
    },

    async deleteEncryptedShare(accessToken: string, id: string, signal?: AbortSignal): Promise<void> {
      await requestJson(`/v1/shares/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${accessToken}` },
        ...(signal ? { signal } : {}),
      });
    },

    // ── Plan Tiering, Live Usage & Subscription Billing Reservation ──

    async getBillingPlans(signal?: AbortSignal): Promise<CloudBillingPlansCatalog> {
      const { data } = await requestJson(
        "/v1/billing/plans",
        { method: "GET", ...(signal ? { signal } : {}) },
        CloudBillingPlansCatalog,
      );
      return data;
    },

    async getBillingStatus(accessToken: string, signal?: AbortSignal): Promise<CloudBillingStatus> {
      const { data } = await requestJson(
        options.distribution === "nightly" ? "/v1/nightly/billing/status" : "/v1/billing/status",
        {
          method: "GET",
          headers: { authorization: `Bearer ${accessToken}` },
          ...(signal ? { signal } : {}),
        },
        CloudBillingStatus,
      );
      return data;
    },

    async createBillingCheckout(
      accessToken: string,
      input: { plan: "pro" | "max"; interval: CloudBillingInterval; returnUrl?: string },
      signal?: AbortSignal,
    ): Promise<{
      provider: "stripe" | "lemonsqueezy";
      checkoutUrl: string;
      plan: "pro" | "max";
      interval: CloudBillingInterval;
    }> {
      const { data } = await requestJson<{
        provider: "stripe" | "lemonsqueezy";
        checkoutUrl: string;
        plan: "pro" | "max";
        interval: CloudBillingInterval;
      }>("/v1/billing/checkout", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(input),
        ...(signal ? { signal } : {}),
      });
      return data;
    },

    async createBillingPortal(
      accessToken: string,
      returnUrl?: string,
      signal?: AbortSignal,
    ): Promise<{ provider: "stripe" | "lemonsqueezy"; portalUrl: string }> {
      const { data } = await requestJson<{ provider: "stripe" | "lemonsqueezy"; portalUrl: string }>(
        "/v1/billing/portal",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(returnUrl ? { returnUrl } : {}),
          ...(signal ? { signal } : {}),
        },
      );
      return data;
    },

    // ── Cloud Hosted Sandbox Host Reservation ──

    async getSandboxAvailability(accessToken?: string, signal?: AbortSignal): Promise<CloudSandboxAvailability> {
      try {
        const { data } = await requestJson(
          "/v1/sandboxes/availability",
          {
            method: "GET",
            ...(accessToken ? { headers: { authorization: `Bearer ${accessToken}` } } : {}),
            ...(signal ? { signal } : {}),
          },
          CloudSandboxAvailability,
        );
        return data;
      } catch (err) {
        if (err instanceof CloudApiError && (err.status === 404 || err.status === 501)) {
          return { available: false, reason: "coming_soon", waitlistUrl: RAMULUS_URLS.waitlist };
        }
        throw err;
      }
    },

    async listSandboxes(accessToken: string, signal?: AbortSignal): Promise<CloudSandboxHost[]> {
      try {
        const { data } = await requestJson(
          "/v1/sandboxes",
          {
            method: "GET",
            headers: { authorization: `Bearer ${accessToken}` },
            ...(signal ? { signal } : {}),
          },
          z.object({ sandboxes: z.array(CloudSandboxHost) }),
        );
        return data.sandboxes;
      } catch (err) {
        if (err instanceof CloudApiError && (err.status === 404 || err.status === 501)) {
          return [];
        }
        throw err;
      }
    },

    async createSandbox(
      accessToken: string,
      input: CreateCloudSandboxInput = {},
      signal?: AbortSignal,
    ): Promise<CloudSandboxHost> {
      const { data } = await requestJson(
        "/v1/sandboxes",
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(input),
          ...(signal ? { signal } : {}),
        },
        CloudSandboxHost,
      );
      return data;
    },

    async stopSandbox(accessToken: string, sandboxId: string, signal?: AbortSignal): Promise<{ ok: boolean }> {
      const { data } = await requestJson<{ ok: boolean }>(`/v1/sandboxes/${encodeURIComponent(sandboxId)}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${accessToken}` },
        ...(signal ? { signal } : {}),
      });
      return data;
    },

    async getSandbox(accessToken: string, sandboxId: string, signal?: AbortSignal): Promise<CloudSandboxHost | null> {
      try {
        const { data } = await requestJson(
          `/v1/sandboxes/${encodeURIComponent(sandboxId)}`,
          {
            method: "GET",
            headers: { authorization: `Bearer ${accessToken}` },
            ...(signal ? { signal } : {}),
          },
          CloudSandboxHost,
        );
        return data;
      } catch (err) {
        if (err instanceof CloudApiError && (err.status === 404 || err.status === 501)) {
          return null;
        }
        throw err;
      }
    },

    async wakeSandbox(accessToken: string, sandboxId: string, signal?: AbortSignal): Promise<CloudSandboxHost> {
      const { data } = await requestJson(
        `/v1/sandboxes/${encodeURIComponent(sandboxId)}/wake`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${accessToken}` },
          ...(signal ? { signal } : {}),
        },
        CloudSandboxHost,
      );
      return data;
    },

    async sleepSandbox(accessToken: string, sandboxId: string, signal?: AbortSignal): Promise<CloudSandboxHost> {
      const { data } = await requestJson(
        `/v1/sandboxes/${encodeURIComponent(sandboxId)}/sleep`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${accessToken}` },
          ...(signal ? { signal } : {}),
        },
        CloudSandboxHost,
      );
      return data;
    },

    async destroySandbox(
      accessToken: string,
      sandboxId: string,
      signal?: AbortSignal,
    ): Promise<{ ok: boolean; sandboxId?: string }> {
      const { data } = await requestJson<{ ok: boolean; sandboxId?: string }>(
        `/v1/sandboxes/${encodeURIComponent(sandboxId)}?destroy=1`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${accessToken}` },
          ...(signal ? { signal } : {}),
        },
      );
      return data;
    },

    async listSandboxCheckpoints(
      accessToken: string,
      sandboxId: string,
      signal?: AbortSignal,
    ): Promise<CloudSandboxCheckpoint[]> {
      try {
        const { data } = await requestJson(
          `/v1/sandboxes/${encodeURIComponent(sandboxId)}/checkpoints`,
          {
            method: "GET",
            headers: { authorization: `Bearer ${accessToken}` },
            ...(signal ? { signal } : {}),
          },
          z.object({ checkpoints: z.array(CloudSandboxCheckpoint) }),
        );
        return data.checkpoints;
      } catch (err) {
        if (err instanceof CloudApiError && (err.status === 404 || err.status === 501)) {
          return [];
        }
        throw err;
      }
    },

    async createSandboxCheckpoint(
      accessToken: string,
      sandboxId: string,
      input: { label?: string } = {},
      signal?: AbortSignal,
    ): Promise<CloudSandboxCheckpoint> {
      const { data } = await requestJson(
        `/v1/sandboxes/${encodeURIComponent(sandboxId)}/checkpoints`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(input),
          ...(signal ? { signal } : {}),
        },
        CloudSandboxCheckpoint,
      );
      return data;
    },

    async restoreSandboxCheckpoint(
      accessToken: string,
      sandboxId: string,
      checkpointId: string,
      signal?: AbortSignal,
    ): Promise<CloudSandboxHost> {
      const { data } = await requestJson(
        `/v1/sandboxes/${encodeURIComponent(sandboxId)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${accessToken}` },
          ...(signal ? { signal } : {}),
        },
        CloudSandboxHost,
      );
      return data;
    },

    async listSandboxPreviews(
      accessToken: string,
      sandboxId: string,
      signal?: AbortSignal,
    ): Promise<CloudSandboxPreviewUrl[]> {
      try {
        const { data } = await requestJson(
          `/v1/sandboxes/${encodeURIComponent(sandboxId)}/previews`,
          {
            method: "GET",
            headers: { authorization: `Bearer ${accessToken}` },
            ...(signal ? { signal } : {}),
          },
          z.object({ previews: z.array(CloudSandboxPreviewUrl) }),
        );
        return data.previews;
      } catch (err) {
        if (err instanceof CloudApiError && (err.status === 404 || err.status === 501)) {
          return [];
        }
        throw err;
      }
    },

    async createSandboxPreviewShare(
      accessToken: string,
      sandboxId: string,
      input: { port: number; label?: string; ttlSec?: number },
      signal?: AbortSignal,
    ): Promise<CloudSandboxPreviewUrl> {
      const { data } = await requestJson(
        `/v1/sandboxes/${encodeURIComponent(sandboxId)}/previews`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(input),
          ...(signal ? { signal } : {}),
        },
        CloudSandboxPreviewUrl,
      );
      return data;
    },

    async listProjectCloudResources(
      accessToken: string,
      projectId: string,
      signal?: AbortSignal,
    ): Promise<CloudProjectResourceRef[]> {
      try {
        const { data } = await requestJson(
          `/v1/projects/${encodeURIComponent(projectId)}/resources`,
          {
            method: "GET",
            headers: { authorization: `Bearer ${accessToken}` },
            ...(signal ? { signal } : {}),
          },
          z.object({ resources: z.array(CloudProjectResourceRef) }),
        );
        return data.resources;
      } catch (err) {
        if (err instanceof CloudApiError && (err.status === 404 || err.status === 501)) {
          return [];
        }
        throw err;
      }
    },
  };
}

export type CloudClient = ReturnType<typeof createCloudClient>;

const CLOUD_SESSION_KEY = "ramulus.cloud.session.v1";
const CLOUD_PKCE_KEY = "ramulus.cloud.pkce.v1";
const PKCE_TTL_MS = 10 * 60_000;

export interface StoredPkceState {
  provider: CloudOAuthProvider;
  codeVerifier: string;
  state: string;
  redirectUri: string;
  createdAt: number;
}

// Local persistence only. A Host-managed login retains its original proof, which
// must never be submitted to Cloud as a fresh rotation after an unbind or restart.
const StoredCloudSession = CloudSessionTokens.extend({ hostManaged: z.literal(true).optional() });
type StoredCloudSession = z.infer<typeof StoredCloudSession>;
export function loadStoredCloudSession(storageKey = CLOUD_SESSION_KEY): StoredCloudSession | null {
  try {
    const raw = globalThis.localStorage?.getItem(storageKey);
    if (!raw) return null;
    const parsed = StoredCloudSession.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function saveStoredCloudSession(session: StoredCloudSession | null, storageKey = CLOUD_SESSION_KEY): void {
  try {
    if (!session) {
      globalThis.localStorage?.removeItem(storageKey);
    } else {
      globalThis.localStorage?.setItem(storageKey, JSON.stringify(session));
    }
  } catch {
    // Ignore restricted/private browser storage
  }
}

export function savePendingOAuthPkce(pkce: Omit<StoredPkceState, "createdAt">): void {
  const payload = JSON.stringify({ ...pkce, createdAt: Date.now() });
  try {
    globalThis.localStorage?.setItem(CLOUD_PKCE_KEY, payload);
  } catch {
    // Fallback to sessionStorage when localStorage is restricted
  }
  try {
    globalThis.sessionStorage?.setItem(CLOUD_PKCE_KEY, payload);
  } catch {
    // Ignore storage failures
  }
}

export function consumePendingOAuthPkce(expectedState?: string | null): StoredPkceState | null {
  if (!expectedState) return null;
  // A newer attempt may own the shared slot while this tab still has its own verifier.
  // Consume both copies of the matching attempt and leave other sign-ins intact.
  let match: StoredPkceState | null = null;
  for (const key of ["sessionStorage", "localStorage"] as const) {
    try {
      const storage = globalThis[key];
      const raw = storage?.getItem(CLOUD_PKCE_KEY);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Partial<StoredPkceState> | null;
      if (parsed?.state !== expectedState) continue;
      if (
        typeof parsed.codeVerifier === "string" &&
        typeof parsed.redirectUri === "string" &&
        typeof parsed.createdAt === "number" &&
        Date.now() - parsed.createdAt <= PKCE_TTL_MS
      ) {
        match ??= parsed as StoredPkceState;
      }
      storage.removeItem(CLOUD_PKCE_KEY);
    } catch {
      // Either store can be restricted or contain malformed data independently.
    }
  }
  return match;
}
