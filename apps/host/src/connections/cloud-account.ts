// Optional Ramulus Cloud Account binding, offline-verifiable Ed25519 Entitlements,
// Layer 1 Host Directory registration/heartbeat, and zero-QR owner JWT verification (`cloud-claim`).
// Strictly optional & Local-first: zero outbound traffic when unbound or disabled (`RAMULUS_CLOUD_URL=off`).
import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import {
  type CloudBindingStatus,
  type CloudBindRequest,
  type CloudDeviceFlowPollResult,
  CloudDeviceFlowStart,
  CloudEntitlements,
  CloudHostDirectoryEntry,
  CloudLocalAccess,
  type CloudLocalSessionRequest,
  CloudProvidersDiscovery,
  CloudSessionTokens,
  type CloudUser,
  ComputerTurnAllocation,
  cloudHostBindProofPayload,
  DEFAULT_CLOUD_CONTROL_PLANE_URL,
  type HostIdentity,
  type HostRoute,
} from "@ramulus/core";
import type { SecretVault } from "../security/vault.ts";
import type { Db } from "../storage/db.ts";

const VAULT_NS = "cloud-account";
export const HEARTBEAT_ACTIVE_INTERVAL_MS = 5 * 60_000; // 5 min when agents are running or approvals pending
export const HEARTBEAT_IDLE_INTERVAL_MS = 15 * 60_000; // 15 min when idle (within 20 min Cloud online window)
const ROUTE_PUSH_DEBOUNCE_MS = 2_000;
const DEFAULT_OFFLINE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const ACCESS_REFRESH_MARGIN_MS = 60_000;
const FETCH_TIMEOUT_MS = 12_000;

/** Adaptive Host heartbeat cadence: 5 min while active/awaiting approval, 15 min while idle. */
export function computeHeartbeatIntervalMs(telemetry: {
  activeAgentCount: number;
  pendingApprovalCount: number;
}): number {
  return telemetry.activeAgentCount > 0 || telemetry.pendingApprovalCount > 0
    ? HEARTBEAT_ACTIVE_INTERVAL_MS
    : HEARTBEAT_IDLE_INTERVAL_MS;
}

interface JwkEd25519 {
  kty: "OKP";
  crv: "Ed25519";
  kid?: string;
  x: string;
}

interface CloudBindingRow {
  control_plane_origin: string;
  account_id: string;
  email: string | null;
  email_verified: number;
  display_name: string;
  avatar_url: string | null;
  plan: CloudUser["plan"];
  user_created_at: number;
  entitlements_json: string | null;
  entitlements_jwt: string | null;
  jwks_json: string | null;
  bound_at: number;
  last_heartbeat_at: number | null;
  updated_at: number;
}

export class CloudAccountError extends Error {
  readonly code: string;
  readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 502 | 503;

  constructor(code: string, message: string, status: 400 | 401 | 403 | 404 | 409 | 429 | 502 | 503 = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface BootstrapManagedHostInput {
  controlPlaneOrigin: string;
  accountId: string;
  hostToken: string;
  jwksJson: string;
  plan?: CloudUser["plan"] | undefined;
  displayName?: string | undefined;
  email?: string | null | undefined;
  entitlements?: CloudEntitlements | undefined;
  entitlementsJwt?: string | undefined;
}

export interface CloudAccountServiceOptions {
  db: Db;
  vault: SecretVault;
  identity: {
    identity: HostIdentity;
    signRaw(payload: Uint8Array): string;
  };
  hostName: string;
  hostVersion: string;
  getRoutes: () => readonly HostRoute[];
  getRelayEdge?: () => string | null;
  getTelemetry?: () => { activeAgentCount: number; pendingApprovalCount: number };
  onEntitlementsChanged?: () => void;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  disableTimers?: boolean;
}

function resolveDefaultControlPlaneUrl(env: NodeJS.ProcessEnv): string | null {
  const raw = env.RAMULUS_CLOUD_URL;
  if (raw === undefined) return DEFAULT_CLOUD_CONTROL_PLANE_URL;
  const trimmed = raw.trim();
  if (!trimmed || /^(off|0|false|disabled|none)$/i.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if (
      u.protocol !== "https:" &&
      !(u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost"))
    ) {
      return null;
    }
    return u.origin;
  } catch {
    return null;
  }
}

function normalizeControlPlaneOrigin(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new CloudAccountError("invalid_control_plane", "Invalid Ramulus Cloud control plane URL", 400);
  }
  const ok =
    u.protocol === "https:" ||
    (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]"));
  if (!ok) {
    throw new CloudAccountError("invalid_control_plane", "Control plane URL must use HTTPS (or loopback HTTP)", 400);
  }
  return u.origin;
}

function parseJwks(raw: string | null): JwkEd25519[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { keys?: unknown };
    if (!Array.isArray(parsed.keys)) return [];
    const out: JwkEd25519[] = [];
    for (const item of parsed.keys) {
      if (
        item &&
        typeof item === "object" &&
        (item as Record<string, unknown>).kty === "OKP" &&
        (item as Record<string, unknown>).crv === "Ed25519" &&
        typeof (item as Record<string, unknown>).x === "string"
      ) {
        out.push(item as JwkEd25519);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function decodeJwtPart(b64url: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(Buffer.from(b64url, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function verifyEdDsaJwtWithJwks(
  jwt: string,
  jwks: readonly JwkEd25519[],
):
  | { valid: true; header: Record<string, unknown>; payload: Record<string, unknown> }
  | { valid: false; unknownKid: boolean } {
  const parts = jwt.split(".");
  if (parts.length !== 3) return { valid: false, unknownKid: false };
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
  const header = decodeJwtPart(headerB64);
  const payload = decodeJwtPart(payloadB64);
  if (!header || !payload || header.alg !== "EdDSA") return { valid: false, unknownKid: false };
  const kid = typeof header.kid === "string" ? header.kid : null;
  const candidates = kid ? jwks.filter((k) => !k.kid || k.kid === kid) : [...jwks];
  if (candidates.length === 0) return { valid: false, unknownKid: true };
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "utf8");
  const sigBytes = Buffer.from(sigB64, "base64url");
  for (const jwk of candidates) {
    try {
      const pubKey = createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: jwk.x },
        format: "jwk",
      });
      if (verify(null, signingInput, pubKey, sigBytes)) {
        return { valid: true, header, payload };
      }
    } catch {
      // Try next key in JWKS
    }
  }
  return { valid: false, unknownKid: Boolean(kid) };
}

export class CloudAccountService {
  private readonly db: Db;
  private readonly vault: SecretVault;
  private readonly identity: CloudAccountServiceOptions["identity"];
  private readonly hostName: string;
  private readonly hostVersion: string;
  private readonly getRoutes: () => readonly HostRoute[];
  private readonly getRelayEdge: () => string | null;
  private readonly getTelemetry: () => { activeAgentCount: number; pendingApprovalCount: number };
  private readonly onEntitlementsChanged?: (() => void) | undefined;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly defaultOrigin: string | null;
  private readonly disableTimers: boolean;
  private readonly pushCooldowns = new Map<string, number>();
  private heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private routePushTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeHeartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private lastSuspendSignalAt = 0;
  private lastError: string | null = null;
  private heartbeatFailure: CloudBindingStatus["heartbeatFailure"];
  private bindingGeneration = 0;
  private refreshing: Promise<string> | null = null;
  private heartbeatSequence = 0;
  private retryDelay = 0;
  private closed = false;

  constructor(options: CloudAccountServiceOptions) {
    this.db = options.db;
    this.vault = options.vault;
    this.identity = options.identity;
    this.hostName = options.hostName;
    this.hostVersion = options.hostVersion;
    this.getRoutes = options.getRoutes;
    this.getRelayEdge = options.getRelayEdge ?? (() => null);
    this.getTelemetry = options.getTelemetry ?? (() => ({ activeAgentCount: 0, pendingApprovalCount: 0 }));
    this.onEntitlementsChanged = options.onEntitlementsChanged;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
    this.defaultOrigin = resolveDefaultControlPlaneUrl(options.env ?? process.env);
    this.disableTimers = options.disableTimers ?? Boolean(process.env.VITEST);

    if (this.defaultOrigin && this.readRow()) {
      // Shutdown may have marked a recently active Host offline. Publish once
      // after startup rather than waiting up to a full idle interval.
      this.scheduleNextHeartbeat(ROUTE_PUSH_DEBOUNCE_MS);
    }
  }

  get enabled(): boolean {
    return this.defaultOrigin !== null;
  }

  private readRow(): CloudBindingRow | null {
    return (
      (this.db.stmt<[], CloudBindingRow>("SELECT * FROM cloud_binding WHERE slot = 1").get() as
        | CloudBindingRow
        | undefined) ?? null
    );
  }

  private readAccessToken(): string | null {
    return this.vault.readInternalSecret(VAULT_NS, "accessToken");
  }

  private readAccessExpiresAt(): number {
    const raw = this.vault.readInternalSecret(VAULT_NS, "accessExpiresAt");
    const n = raw ? Number(raw) : 0;
    return Number.isFinite(n) ? n : 0;
  }

  private readRefreshToken(): string | null {
    return this.vault.readInternalSecret(VAULT_NS, "refreshToken");
  }

  private readHostToken(): string | null {
    return this.vault.readInternalSecret(VAULT_NS, "hostToken");
  }

  private storeTokens(accessToken: string, refreshToken: string, expiresAt?: number): void {
    this.vault.setInternalSecret(VAULT_NS, "accessToken", accessToken);
    this.vault.setInternalSecret(VAULT_NS, "refreshToken", refreshToken);
    this.vault.setInternalSecret(VAULT_NS, "hostToken", null);
    if (expiresAt && Number.isFinite(expiresAt)) {
      this.vault.setInternalSecret(VAULT_NS, "accessExpiresAt", String(Math.floor(expiresAt)));
    }
  }

  private resetBinding(): void {
    this.bindingGeneration++;
    this.refreshing = null;
    this.heartbeatFailure = undefined;
    this.retryDelay = 0;
    this.vault.setInternalSecret(VAULT_NS, "desktopLogin", null);
    this.vault.setInternalSecret(VAULT_NS, "refreshBlocked", null);
  }

  private clearTokens(): void {
    this.resetBinding();
    this.vault.setInternalSecret(VAULT_NS, "accessToken", null);
    this.vault.setInternalSecret(VAULT_NS, "refreshToken", null);
    this.vault.setInternalSecret(VAULT_NS, "accessExpiresAt", null);
    this.vault.setInternalSecret(VAULT_NS, "hostToken", null);
  }

  private evaluateEntitlements(row: CloudBindingRow): {
    entitlements: CloudEntitlements | null;
    valid: boolean;
    source: "verified" | "grace" | "none";
  } {
    const now = this.now();
    const jwks = parseJwks(row.jwks_json);
    if (row.entitlements_jwt && jwks.length > 0) {
      const check = verifyEdDsaJwtWithJwks(row.entitlements_jwt, jwks);
      if (check.valid && check.payload.typ === "entitlements" && check.payload.sub === row.account_id) {
        const parsed = CloudEntitlements.safeParse(check.payload);
        if (parsed.success) {
          if (now < parsed.data.expiresAt) {
            return { entitlements: parsed.data, valid: true, source: "verified" };
          }
          const grace = parsed.data.offlineGraceMs || DEFAULT_OFFLINE_GRACE_MS;
          if (now < parsed.data.expiresAt + grace) {
            return { entitlements: parsed.data, valid: true, source: "grace" };
          }
          return { entitlements: parsed.data, valid: false, source: "none" };
        }
      }
    }
    if (row.entitlements_json) {
      try {
        const parsed = CloudEntitlements.safeParse(JSON.parse(row.entitlements_json));
        if (parsed.success) {
          // Unsigned fallback is strictly informative — never elevates Pro Relay without valid Ed25519 signature.
          return { entitlements: parsed.data, valid: false, source: "none" };
        }
      } catch {
        // Ignore malformed cache
      }
    }
    return { entitlements: null, valid: false, source: "none" };
  }

  getStatus(): CloudBindingStatus {
    const row = this.readRow();
    if (!row) {
      return {
        enabled: this.enabled,
        controlPlaneUrl: this.defaultOrigin,
        bound: false,
        user: null,
        entitlements: null,
        entitlementsValid: false,
        entitlementsSource: "none",
        boundAt: null,
        lastHeartbeatAt: null,
        lastError: this.lastError,
      };
    }
    const evalRes = this.evaluateEntitlements(row);
    const user: CloudUser = {
      id: row.account_id,
      email: row.email,
      emailVerified: row.email_verified === 1,
      displayName: row.display_name,
      avatarUrl: row.avatar_url,
      plan: row.plan,
      createdAt: row.user_created_at,
    };
    return {
      enabled: this.enabled,
      controlPlaneUrl: row.control_plane_origin,
      bound: true,
      user,
      entitlements: evalRes.entitlements,
      entitlementsValid: evalRes.valid,
      entitlementsSource: evalRes.source,
      boundAt: row.bound_at,
      lastHeartbeatAt: row.last_heartbeat_at,
      ...(this.heartbeatFailure && { heartbeatFailure: this.heartbeatFailure }),
      lastError: this.lastError,
    };
  }

  /** True iff Host is bound to a Ramulus Account with cryptographically verified (or offline-grace) Pro Relay entitlements. */
  isProRelayEntitled(): boolean {
    const row = this.readRow();
    if (!row) return false;
    const evalRes = this.evaluateEntitlements(row);
    return evalRes.valid && evalRes.entitlements?.relayTier === "pro";
  }

  /** Returns the stored Ed25519-signed Entitlements JWT when valid/within offline grace, for dynamic Relay Pro elevation. */
  getEntitlementsJwt(): string | null {
    const row = this.readRow();
    if (!row?.entitlements_jwt) return null;
    const evalRes = this.evaluateEntitlements(row);
    return evalRes.valid ? row.entitlements_jwt : null;
  }

  private async requestJson<T>(
    url: string,
    init: RequestInit = {},
  ): Promise<{ status: number; data: T | null; errorCode?: string; errorMessage?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await this.fetchImpl(url, {
        ...init,
        signal: init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal,
      });
      const text = await res.text();
      let parsed: unknown = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      if (!res.ok) {
        const errObj =
          parsed && typeof parsed === "object" && "error" in parsed
            ? (parsed as { error?: { code?: string; message?: string } }).error
            : undefined;
        return {
          status: res.status,
          data: null,
          errorCode: errObj?.code ?? `http_${res.status}`,
          errorMessage: errObj?.message ?? `Cloud API returned HTTP ${res.status}`,
        };
      }
      return { status: res.status, data: parsed as T };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new CloudAccountError("cloud_unreachable", `Could not reach Ramulus Cloud: ${message}`, 502);
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchJwksJson(origin: string): Promise<string | null> {
    try {
      const res = await this.requestJson<{ keys?: unknown[] }>(`${origin}/.well-known/jwks.json`, { method: "GET" });
      if (res.data && Array.isArray(res.data.keys)) {
        return JSON.stringify(res.data);
      }
    } catch {
      // Best-effort
    }
    return null;
  }

  private requireControlPlaneOrigin(override?: string): string {
    if (override) return normalizeControlPlaneOrigin(override);
    const row = this.readRow();
    if (row) return row.control_plane_origin;
    if (!this.defaultOrigin) {
      throw new CloudAccountError(
        "cloud_disabled",
        "Ramulus Cloud is disabled on this Host (RAMULUS_CLOUD_URL=off)",
        503,
      );
    }
    return this.defaultOrigin;
  }

  async getProviders(): Promise<CloudProvidersDiscovery> {
    const origin = this.requireControlPlaneOrigin();
    const res = await this.requestJson<unknown>(`${origin}/v1/auth/providers`, { method: "GET" });
    if (!res.data) {
      throw new CloudAccountError(
        res.errorCode ?? "cloud_error",
        res.errorMessage ?? "Failed to fetch auth providers",
        502,
      );
    }
    const parsed = CloudProvidersDiscovery.safeParse(res.data);
    if (!parsed.success) {
      throw new CloudAccountError("invalid_response", "Unexpected auth provider discovery response", 502);
    }
    return parsed.data;
  }

  private async ensureFreshAccessToken(origin: string): Promise<string> {
    const access = this.readAccessToken();
    const expiresAt = this.readAccessExpiresAt();
    if (access && expiresAt > this.now() + ACCESS_REFRESH_MARGIN_MS) {
      return access;
    }
    const refresh = this.readRefreshToken();
    if (!refresh) {
      const hostToken = this.readHostToken();
      if (hostToken) return hostToken;
      if (access) return access;
      throw new CloudAccountError("not_bound", "Host is not bound to a Ramulus Account", 401);
    }
    if (this.refreshing) return this.refreshing;
    if (this.vault.readInternalSecret(VAULT_NS, "refreshBlocked")) {
      throw new CloudAccountError("cloud_sign_in_required", "Sign in again to resume Host updates", 401);
    }
    const generation = this.bindingGeneration;
    const pending = this.rotateSession(origin, refresh, generation).finally(() => {
      if (this.refreshing === pending) this.refreshing = null;
    });
    this.refreshing = pending;
    return pending;
  }

  private sessionId(): string | null {
    const payload = this.readAccessToken()?.split(".")[1];
    const sid = payload && decodeJwtPart(payload)?.sid;
    return typeof sid === "string" && sid ? sid : null;
  }

  /** Only the loopback operator may use this. The original login is an additional
   * binding check, never sent to Cloud again once the Host has rotated it. */
  async localAccess(input: CloudLocalSessionRequest): Promise<CloudLocalAccess | null> {
    const row = this.readRow();
    if (!row || input.accountId !== row.account_id || input.sessionId !== this.sessionId()) return null;
    const login = this.vault.readInternalSecret(VAULT_NS, "desktopLogin");
    const matches = login
      ? login === createHash("sha256").update(input.refreshToken).digest("hex")
      : input.refreshToken === this.readRefreshToken();
    if (!matches || row.control_plane_origin !== input.controlPlaneUrl) {
      throw new CloudAccountError("cloud_session_changed", "Sign in again to resume Host updates", 401);
    }
    const generation = this.bindingGeneration;
    const accessToken = await this.ensureFreshAccessToken(row.control_plane_origin);
    if (generation !== this.bindingGeneration || this.sessionId() !== input.sessionId) {
      throw new CloudAccountError("cloud_session_changed", "The Host account changed", 409);
    }
    const status = this.getStatus();
    return CloudLocalAccess.parse({
      sessionId: input.sessionId,
      accessToken,
      expiresAt: this.readAccessExpiresAt(),
      user: status.user,
      entitlements: status.entitlements,
      entitlementsJwt: this.readRow()?.entitlements_jwt,
    });
  }

  private async rotateSession(origin: string, refresh: string, generation: number): Promise<string> {
    const row = this.readRow();
    if (!row || row.control_plane_origin !== origin)
      throw new CloudAccountError("not_bound", "Host account changed", 409);
    const refreshed = await this.requestJson<unknown>(`${origin}/v1/auth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refresh }),
    });
    if (generation !== this.bindingGeneration || this.closed || this.readRefreshToken() !== refresh) {
      throw new CloudAccountError("cloud_session_changed", "The Host account changed", 409);
    }
    if (
      refreshed.status === 401 ||
      refreshed.errorCode === "refresh_in_progress" ||
      refreshed.errorCode === "invalid_grant"
    ) {
      // Another process may already have rotated it. Replaying it later can revoke the winning session.
      const reason =
        ["refresh_in_progress", "token_reuse_detected", "invalid_grant", "account_unavailable"].find(
          (code) => code === refreshed.errorCode,
        ) ?? "rejected";
      console.warn(`[cloud] Session renewal stopped (${reason}, HTTP ${refreshed.status})`);
      this.heartbeatFailure = "sign_in";
      this.vault.setInternalSecret(VAULT_NS, "refreshBlocked", "1");
      throw new CloudAccountError("cloud_sign_in_required", "Sign in again to resume Host updates", 401);
    }
    if (!refreshed.data) {
      throw new CloudAccountError(
        refreshed.errorCode ?? "refresh_failed",
        refreshed.errorMessage ?? "Could not refresh Ramulus Cloud session",
        502,
      );
    }
    const parsed = CloudSessionTokens.safeParse(refreshed.data);
    const sid = this.sessionId();
    if (!parsed.success || parsed.data.user.id !== row.account_id || (sid && parsed.data.sessionId !== sid)) {
      this.vault.setInternalSecret(VAULT_NS, "refreshBlocked", "1");
      throw new CloudAccountError("invalid_response", "Invalid token refresh payload from Cloud API", 502);
    }
    if (!this.vault.readInternalSecret(VAULT_NS, "desktopLogin")) {
      this.vault.setInternalSecret(VAULT_NS, "desktopLogin", createHash("sha256").update(refresh).digest("hex"));
    }
    this.storeTokens(parsed.data.accessToken, parsed.data.refreshToken, parsed.data.expiresAt);
    const now = this.now();
    this.db
      .stmt<[string, string | null, number, string, string | null, string, string, string, number]>(
        `UPDATE cloud_binding
         SET account_id = ?, email = ?, email_verified = ?, display_name = ?, avatar_url = ?,
             plan = ?, entitlements_json = ?, entitlements_jwt = ?, updated_at = ?
         WHERE slot = 1`,
      )
      .run(
        parsed.data.user.id,
        parsed.data.user.email,
        parsed.data.user.emailVerified ? 1 : 0,
        parsed.data.user.displayName,
        parsed.data.user.avatarUrl,
        parsed.data.user.plan,
        JSON.stringify(parsed.data.entitlements),
        parsed.data.entitlementsJwt,
        now,
      );
    return parsed.data.accessToken;
  }

  /**
   * Binds this Host to a Ramulus Account by completing the Ed25519 challenge-response proof
   * against the Cloud Control Plane and persisting tokens strictly in `SecretVault`.
   */
  async bind(input: CloudBindRequest): Promise<CloudBindingStatus> {
    const origin = this.requireControlPlaneOrigin(input.controlPlaneUrl);
    const { hostId, dataEpoch, publicKey } = this.identity.identity;
    const authHeaders = {
      authorization: `Bearer ${input.accessToken}`,
      "content-type": "application/json",
    };

    // 1. Fetch Ed25519 JWKS for offline entitlements & zero-QR cloud-claim verification.
    const jwksJson = await this.fetchJwksJson(origin);

    // 2. Request bind challenge nonce.
    const challengeRes = await this.requestJson<{ nonce?: string; expiresAt?: number }>(
      `${origin}/v1/hosts/challenge`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ hostId }),
      },
    );
    if (!challengeRes.data?.nonce) {
      throw new CloudAccountError(
        challengeRes.errorCode ?? "challenge_failed",
        challengeRes.errorMessage ?? "Failed to start Host bind challenge",
        challengeRes.status === 401 ? 401 : 502,
      );
    }

    // 3. Sign canonical bind challenge with this Host's Ed25519 identity private key.
    const proof = this.identity.signRaw(cloudHostBindProofPayload(input.user.id, hostId, challengeRes.data.nonce));

    // 4. Register Host identity & active routes in Layer 1 Account Host Directory.
    const bindRes = await this.requestJson<{
      entitlements?: unknown;
      entitlementsJwt?: string;
    }>(`${origin}/v1/hosts/bind`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        hostId,
        hostPublicKey: publicKey,
        dataEpoch,
        name: this.hostName,
        platform: process.platform,
        version: this.hostVersion,
        nonce: challengeRes.data.nonce,
        proof,
        routes: this.getRoutes(),
        relayEdge: this.getRelayEdge(),
      }),
    });
    if (!bindRes.data) {
      throw new CloudAccountError(
        bindRes.errorCode ?? "bind_failed",
        bindRes.errorMessage ?? "Failed to bind Host to Ramulus Cloud",
        bindRes.status === 401 ? 401 : bindRes.status === 403 ? 403 : 502,
      );
    }

    const entitlementsParsed = CloudEntitlements.safeParse(bindRes.data.entitlements ?? input.entitlements);
    const entitlementsJson = entitlementsParsed.success ? JSON.stringify(entitlementsParsed.data) : null;
    const entitlementsJwt =
      typeof bindRes.data.entitlementsJwt === "string" ? bindRes.data.entitlementsJwt : (input.entitlementsJwt ?? null);

    // 5. Persist secrets in SecretVault only; store non-secret metadata + signed JWT + JWKS in SQLite.
    this.resetBinding();
    this.storeTokens(input.accessToken, input.refreshToken, input.expiresAt ?? this.now() + 14 * 60_000);
    const now = this.now();
    this.db
      .stmt<
        [
          string,
          string,
          string | null,
          number,
          string,
          string | null,
          string,
          number,
          string | null,
          string | null,
          string | null,
          number,
          number,
          number,
        ]
      >(
        `INSERT INTO cloud_binding (
          slot, control_plane_origin, account_id, email, email_verified, display_name, avatar_url,
          plan, user_created_at, entitlements_json, entitlements_jwt, jwks_json, bound_at, last_heartbeat_at, updated_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slot) DO UPDATE SET
          control_plane_origin = excluded.control_plane_origin,
          account_id = excluded.account_id,
          email = excluded.email,
          email_verified = excluded.email_verified,
          display_name = excluded.display_name,
          avatar_url = excluded.avatar_url,
          plan = excluded.plan,
          user_created_at = excluded.user_created_at,
          entitlements_json = excluded.entitlements_json,
          entitlements_jwt = excluded.entitlements_jwt,
          jwks_json = COALESCE(excluded.jwks_json, cloud_binding.jwks_json),
          bound_at = excluded.bound_at,
          last_heartbeat_at = excluded.last_heartbeat_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        origin,
        input.user.id,
        input.user.email,
        input.user.emailVerified ? 1 : 0,
        input.user.displayName,
        input.user.avatarUrl,
        input.user.plan,
        input.user.createdAt,
        entitlementsJson,
        entitlementsJwt,
        jwksJson,
        now,
        now,
        now,
      );

    this.lastError = null;
    this.ensureHeartbeatRunning();
    this.onEntitlementsChanged?.();
    return this.getStatus();
  }

  /**
   * Bootstraps a managed Host (e.g. Cloud Sandbox Host) with a single-Host scoped `hostToken`
   * stored strictly in `SecretVault` (zero user refresh tokens persisted on the Host) and cached
   * Ed25519 JWKS so `POST /api/host/cloud-claim` and heartbeats work immediately.
   */
  bootstrapManagedHost(input: BootstrapManagedHostInput): CloudBindingStatus {
    const origin = normalizeControlPlaneOrigin(input.controlPlaneOrigin);
    const accountId = input.accountId.trim();
    if (!accountId) {
      throw new CloudAccountError("invalid_bootstrap", "Managed Host bootstrap requires an accountId", 400);
    }
    const hostToken = input.hostToken.trim();
    if (!hostToken) {
      throw new CloudAccountError("invalid_bootstrap", "Managed Host bootstrap requires a scoped hostToken", 400);
    }
    if (parseJwks(input.jwksJson).length === 0) {
      throw new CloudAccountError("invalid_bootstrap", "Managed Host bootstrap requires valid Ed25519 JWKS JSON", 400);
    }

    const entitlementsParsed = input.entitlements ? CloudEntitlements.safeParse(input.entitlements) : null;
    const entitlementsJson = entitlementsParsed?.success ? JSON.stringify(entitlementsParsed.data) : null;
    const entitlementsJwt = input.entitlementsJwt ?? null;
    const plan: CloudUser["plan"] = input.plan ?? (entitlementsParsed?.success ? entitlementsParsed.data.plan : "free");
    const email = input.email ?? null;
    const displayName = input.displayName?.trim() || "Managed Host";

    this.resetBinding();
    // Store single-host scoped token in Vault; explicitly clear any user session / refresh tokens.
    this.vault.setInternalSecret(VAULT_NS, "accessToken", null);
    this.vault.setInternalSecret(VAULT_NS, "refreshToken", null);
    this.vault.setInternalSecret(VAULT_NS, "accessExpiresAt", null);
    this.vault.setInternalSecret(VAULT_NS, "hostToken", hostToken);

    const now = this.now();
    this.db
      .stmt<
        [
          string,
          string,
          string | null,
          number,
          string,
          string | null,
          string,
          number,
          string | null,
          string | null,
          string,
          number,
          number | null,
          number,
        ]
      >(
        `INSERT INTO cloud_binding (
          slot, control_plane_origin, account_id, email, email_verified, display_name, avatar_url,
          plan, user_created_at, entitlements_json, entitlements_jwt, jwks_json, bound_at, last_heartbeat_at, updated_at
        ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(slot) DO UPDATE SET
          control_plane_origin = excluded.control_plane_origin,
          account_id = excluded.account_id,
          email = excluded.email,
          email_verified = excluded.email_verified,
          display_name = excluded.display_name,
          avatar_url = excluded.avatar_url,
          plan = excluded.plan,
          user_created_at = excluded.user_created_at,
          entitlements_json = excluded.entitlements_json,
          entitlements_jwt = excluded.entitlements_jwt,
          jwks_json = excluded.jwks_json,
          bound_at = excluded.bound_at,
          last_heartbeat_at = excluded.last_heartbeat_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        origin,
        accountId,
        email,
        email ? 1 : 0,
        displayName,
        null,
        plan,
        now,
        entitlementsJson,
        entitlementsJwt,
        input.jwksJson,
        now,
        null,
        now,
      );

    this.lastError = null;
    this.ensureHeartbeatRunning();
    this.onEntitlementsChanged?.();
    return this.getStatus();
  }

  async startDeviceAuth(): Promise<CloudDeviceFlowStart> {
    const origin = this.requireControlPlaneOrigin();
    const res = await this.requestJson<unknown>(`${origin}/v1/auth/device/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientName: this.hostName }),
    });
    if (!res.data) {
      throw new CloudAccountError(
        res.errorCode ?? "device_start_failed",
        res.errorMessage ?? "Could not start device sign-in",
        502,
      );
    }
    const parsed = CloudDeviceFlowStart.safeParse(res.data);
    if (!parsed.success) {
      throw new CloudAccountError("invalid_response", "Unexpected device authorization start response", 502);
    }
    return parsed.data;
  }

  async pollDeviceAuth(deviceCode: string): Promise<{ poll: CloudDeviceFlowPollResult; status: CloudBindingStatus }> {
    const origin = this.requireControlPlaneOrigin();
    const res = await this.requestJson<Record<string, unknown>>(`${origin}/v1/auth/device/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode }),
    });
    if (res.status === 202 || res.data?.status === "pending") {
      return { poll: { status: "pending" }, status: this.getStatus() };
    }
    if (res.status === 403 || res.errorCode === "access_denied") {
      return { poll: { status: "denied" }, status: this.getStatus() };
    }
    if (res.status === 400 && (res.errorCode === "expired_token" || res.errorCode === "invalid_grant")) {
      return { poll: { status: "expired" }, status: this.getStatus() };
    }
    if (!res.data || res.data.status !== "approved") {
      throw new CloudAccountError(
        res.errorCode ?? "device_poll_failed",
        res.errorMessage ?? "Device authorization polling failed",
        502,
      );
    }
    const sessionParsed = CloudSessionTokens.safeParse(res.data);
    if (!sessionParsed.success) {
      throw new CloudAccountError("invalid_response", "Approved device session payload was malformed", 502);
    }
    const status = await this.bind({
      controlPlaneUrl: origin,
      accessToken: sessionParsed.data.accessToken,
      refreshToken: sessionParsed.data.refreshToken,
      expiresAt: sessionParsed.data.expiresAt,
      user: sessionParsed.data.user,
      entitlements: sessionParsed.data.entitlements,
      entitlementsJwt: sessionParsed.data.entitlementsJwt,
    });
    return { poll: { status: "approved", session: sessionParsed.data }, status };
  }

  async refresh(): Promise<CloudBindingStatus> {
    const row = this.readRow();
    if (!row) {
      throw new CloudAccountError("not_bound", "Host is not bound to a Ramulus Account", 404);
    }
    const origin = row.control_plane_origin;
    const generation = this.bindingGeneration;
    const jwksJson = await this.fetchJwksJson(origin);
    if (generation !== this.bindingGeneration) return this.getStatus();
    if (jwksJson) {
      this.db
        .stmt<[string, number]>("UPDATE cloud_binding SET jwks_json = ?, updated_at = ? WHERE slot = 1")
        .run(jwksJson, this.now());
    }
    await this.sendHeartbeat(true);
    this.onEntitlementsChanged?.();
    return this.getStatus();
  }

  async getFreshAccessToken(): Promise<string> {
    const row = this.readRow();
    if (!row) {
      throw new CloudAccountError("not_bound", "Host is not bound to a Ramulus Account", 401);
    }
    return this.ensureFreshAccessToken(row.control_plane_origin);
  }

  async listHosts(): Promise<CloudHostDirectoryEntry[]> {
    const row = this.readRow();
    if (!row) {
      throw new CloudAccountError("not_bound", "Host is not bound to a Ramulus Account", 401);
    }
    const origin = row.control_plane_origin;
    const accessToken = await this.ensureFreshAccessToken(origin);
    const res = await this.requestJson<{ hosts?: unknown[] }>(`${origin}/v1/hosts`, {
      method: "GET",
      headers: { authorization: `Bearer ${accessToken}` },
    });
    if (!res.data || !Array.isArray(res.data.hosts)) {
      throw new CloudAccountError(
        res.errorCode ?? "hosts_fetch_failed",
        res.errorMessage ?? "Failed to list account Hosts",
        res.status === 401 ? 401 : 502,
      );
    }
    const out: CloudHostDirectoryEntry[] = [];
    for (const item of res.data.hosts) {
      const parsed = CloudHostDirectoryEntry.safeParse(item);
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  }

  async unbind(options?: { revokeRemote?: boolean | undefined }): Promise<CloudBindingStatus> {
    const row = this.readRow();
    this.stopTimers();
    if (row && options?.revokeRemote !== false) {
      try {
        const token = await this.ensureFreshAccessToken(row.control_plane_origin);
        await this.requestJson(
          `${row.control_plane_origin}/v1/hosts/${encodeURIComponent(this.identity.identity.hostId)}`,
          {
            method: "DELETE",
            headers: { authorization: `Bearer ${token}` },
          },
        );
      } catch {
        // Best-effort remote cleanup: local unbind must always succeed even offline.
      }
    }
    this.clearTokens();
    this.db.stmt("DELETE FROM cloud_binding WHERE slot = 1").run();
    this.lastError = null;
    return this.getStatus();
  }

  /**
   * Cryptographically verifies an Ed25519 access token from `POST /api/host/cloud-claim`
   * against cached (or lazily refreshed) Cloud JWKS, proving the caller is the exact same
   * Ramulus Account owner that bound this Host.
   */
  async verifyOwnerAccessToken(
    accessToken: string,
  ): Promise<{ ok: true; accountId: string } | { ok: false; status: 401 | 403 | 503; code: string; message: string }> {
    const row = this.readRow();
    if (!row) {
      return {
        ok: false,
        status: 403,
        code: "host_not_bound",
        message: "This Host is not bound to a Ramulus Account",
      };
    }
    let jwks = parseJwks(row.jwks_json);
    let check =
      jwks.length > 0 ? verifyEdDsaJwtWithJwks(accessToken, jwks) : { valid: false as const, unknownKid: true };
    if (!check.valid && check.unknownKid) {
      const refreshedJwks = await this.fetchJwksJson(row.control_plane_origin);
      if (refreshedJwks) {
        this.db
          .stmt<[string, number]>("UPDATE cloud_binding SET jwks_json = ?, updated_at = ? WHERE slot = 1")
          .run(refreshedJwks, this.now());
        jwks = parseJwks(refreshedJwks);
        check = verifyEdDsaJwtWithJwks(accessToken, jwks);
      }
    }
    if (!check.valid) {
      return {
        ok: false,
        status: 401,
        code: "invalid_cloud_token",
        message: "Ramulus Account token signature could not be verified",
      };
    }
    const { payload } = check;
    if (payload.typ !== "access") {
      return {
        ok: false,
        status: 401,
        code: "invalid_cloud_token",
        message: "Expected a Ramulus Account access token",
      };
    }
    const expSec = typeof payload.exp === "number" ? payload.exp : 0;
    if (expSec <= 0 || this.now() >= expSec * 1000) {
      return {
        ok: false,
        status: 401,
        code: "cloud_token_expired",
        message: "Ramulus Account access token expired",
      };
    }
    if (payload.sub !== row.account_id) {
      return {
        ok: false,
        status: 403,
        code: "cloud_account_mismatch",
        message: "This Host is bound to a different Ramulus Account",
      };
    }
    return { ok: true, accountId: row.account_id };
  }

  async sendHeartbeat(online = true): Promise<boolean> {
    if (this.closed || !this.enabled) return false;
    const generation = this.bindingGeneration;
    const sequence = ++this.heartbeatSequence;
    const previousFailure = this.heartbeatFailure;
    let phase = "session";
    let status = 0;
    const stale = () => this.closed || this.bindingGeneration !== generation || this.heartbeatSequence !== sequence;
    const row = this.readRow();
    if (!row) return false;
    try {
      const token = await this.ensureFreshAccessToken(row.control_plane_origin);
      if (stale()) return false;
      phase = "directory";
      const telemetry = this.getTelemetry();
      const res = await this.requestJson<{ ok?: boolean; lastSeenAt?: number }>(
        `${row.control_plane_origin}/v1/hosts/${encodeURIComponent(this.identity.identity.hostId)}/heartbeat`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: this.hostName,
            version: this.hostVersion,
            dataEpoch: this.identity.identity.dataEpoch,
            routes: this.getRoutes(),
            relayEdge: this.getRelayEdge(),
            online,
            activeAgentCount: telemetry.activeAgentCount,
            pendingApprovalCount: telemetry.pendingApprovalCount,
          }),
        },
      );
      if (stale()) return false;
      if (res.data?.ok) {
        if (previousFailure) console.info("[cloud] Host heartbeat recovered");
        this.heartbeatFailure = undefined;
        this.retryDelay = 0;
        const now = this.now();
        this.db
          .stmt<[number, number]>("UPDATE cloud_binding SET last_heartbeat_at = ?, updated_at = ? WHERE slot = 1")
          .run(now, now);
        this.lastError = null;
        return true;
      }
      status = res.status;
      this.heartbeatFailure = status === 401 ? "sign_in" : status >= 500 || status === 429 ? "network" : "directory";
      this.lastError = res.errorMessage ?? "Heartbeat failed";
    } catch (err) {
      if (stale()) return false;
      status = err instanceof CloudAccountError ? err.status : 0;
      this.heartbeatFailure = status === 401 ? "sign_in" : "network";
      this.lastError = err instanceof Error ? err.message : String(err);
    }
    if (previousFailure !== this.heartbeatFailure) {
      // Keep transition diagnostics free of credentials, URLs and upstream error text.
      console.warn(`[cloud] Host heartbeat failed (${phase}, ${this.heartbeatFailure}, status ${status})`);
    }
    if (this.heartbeatFailure === "network" && !this.disableTimers) {
      // Retry well before the 20-minute directory window, even after a failed idle heartbeat.
      this.retryDelay = Math.min(120_000, this.retryDelay ? this.retryDelay * 2 : 30_000);
      if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
      this.scheduleNextHeartbeat(this.retryDelay);
    }
    return false;
  }

  notifyRoutesChanged(): void {
    if (this.closed || this.disableTimers || !this.readRow()) return;
    if (this.routePushTimer) clearTimeout(this.routePushTimer);
    this.routePushTimer = setTimeout(() => {
      this.routePushTimer = null;
      void this.sendHeartbeat(true);
    }, ROUTE_PUSH_DEBOUNCE_MS);
    this.routePushTimer.unref?.();
  }

  private ensureHeartbeatRunning(): void {
    if (this.closed || this.disableTimers || this.heartbeatTimer) return;
    this.scheduleNextHeartbeat();
  }

  private scheduleNextHeartbeat(retryMs?: number): void {
    if (this.closed || this.disableTimers || this.heartbeatTimer) return;
    if (!this.readRow()) return;
    const delayMs = retryMs ?? computeHeartbeatIntervalMs(this.getTelemetry());
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null;
      void this.sendHeartbeat(true).finally(() => {
        if (!this.closed && this.readRow()) {
          this.scheduleNextHeartbeat();
        }
      });
    }, delayMs);
    this.heartbeatTimer.unref?.();
  }

  private stopTimers(): void {
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.routePushTimer) {
      clearTimeout(this.routePushTimer);
      this.routePushTimer = null;
    }
    if (this.wakeHeartbeatTimer) {
      clearTimeout(this.wakeHeartbeatTimer);
      this.wakeHeartbeatTimer = null;
    }
  }

  /** Called when Desktop `powerMonitor` signals OS suspend: deduped 5s cooldown + bounded 600ms sleep heartbeat. */
  async notifyPowerSuspend(): Promise<void> {
    if (this.closed) return;
    const now = this.now();
    if (now - this.lastSuspendSignalAt < 5_000) return;
    this.lastSuspendSignalAt = now;
    if (this.wakeHeartbeatTimer) {
      clearTimeout(this.wakeHeartbeatTimer);
      this.wakeHeartbeatTimer = null;
    }
    await this.sendGracefulOffline(600, "sleep");
  }

  /** Called on OS wake/unlock: waits 1.5s for Wi-Fi/DNS to stabilize, heartbeats online, and retries once after 5s on failure. */
  notifyPowerWake(): void {
    if (this.closed || this.disableTimers || !this.readRow()) return;
    if (this.wakeHeartbeatTimer) clearTimeout(this.wakeHeartbeatTimer);
    this.wakeHeartbeatTimer = setTimeout(() => {
      this.wakeHeartbeatTimer = null;
      void this.sendHeartbeat(true).then((ok) => {
        if (!ok && !this.closed && this.readRow()) {
          this.wakeHeartbeatTimer = setTimeout(() => {
            this.wakeHeartbeatTimer = null;
            void this.sendHeartbeat(true);
          }, 5_000);
          this.wakeHeartbeatTimer.unref?.();
        }
      });
    }, 1_500);
    this.wakeHeartbeatTimer.unref?.();
  }

  /** Dispatches a strictly redacted metadata-only Cloud Push (VAPID Web Push + optional email digest) with 20s per-target dedupe. */
  async dispatchPushNotification(input: {
    kind: "approval_needed" | "question" | "turn_done";
    agentId?: string | null;
    companionId?: string | null;
    scheduleId?: string | null;
    notificationId?: string | null;
    deepLink?: string | null;
    title: string;
    body?: string;
  }): Promise<boolean> {
    if (this.closed) return false;
    const row = this.readRow();
    if (!row) return false;
    const now = this.now();
    const targetKey = input.agentId || input.companionId || input.scheduleId || input.notificationId || "host";
    const dedupeKey = `${input.kind}:${targetKey}`;
    const lastSent = this.pushCooldowns.get(dedupeKey) ?? 0;
    if (now - lastSent < 20_000) return false;
    this.pushCooldowns.set(dedupeKey, now);
    if (this.pushCooldowns.size > 500) {
      const oldest = this.pushCooldowns.keys().next().value;
      if (oldest !== undefined) this.pushCooldowns.delete(oldest);
    }
    try {
      const token = await this.ensureFreshAccessToken(row.control_plane_origin);
      const res = await this.requestJson<{ ok?: boolean }>(`${row.control_plane_origin}/v1/push/notify`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          kind: input.kind,
          title: input.title.slice(0, 100),
          body: (input.body ?? "").slice(0, 220),
          hostId: this.identity.identity.hostId,
          hostName: this.hostName,
          ...(input.agentId ? { agentId: input.agentId } : {}),
          ...(input.companionId ? { companionId: input.companionId } : {}),
          ...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
          ...(input.notificationId ? { notificationId: input.notificationId } : {}),
          ...(input.deepLink ? { deepLink: input.deepLink } : {}),
        }),
      });
      return Boolean(res.data?.ok);
    } catch {
      return false;
    }
  }

  async allocateViewerTurn(signal: AbortSignal): Promise<ComputerTurnAllocation> {
    const row = this.readRow();
    const unavailable = () => new CloudAccountError("turn_unavailable", "Managed media is unavailable", 403);
    if (!this.enabled || !row) throw unavailable();
    const token = await this.ensureFreshAccessToken(row.control_plane_origin);
    signal.throwIfAborted();
    const active = this.readRow();
    if (active?.account_id !== row.account_id || active.control_plane_origin !== row.control_plane_origin)
      throw unavailable();
    const access = this.evaluateEntitlements(active);
    if (
      access.source !== "verified" ||
      !access.entitlements?.computerLiveRelay ||
      access.entitlements.accountId !== row.account_id
    )
      throw unavailable();
    const hostId = this.identity.identity.hostId;
    // Use an opaque allocation id. The provider has no need for a Computer session id.
    const sessionId = randomUUID();
    const issuedAt = this.now();
    const proof = this.identity.signRaw(
      new TextEncoder().encode(JSON.stringify(["ramulus-turn-v1", row.account_id, hostId, sessionId, issuedAt])),
    );
    const result = await this.requestJson<unknown>(
      `${row.control_plane_origin}/v1/hosts/${encodeURIComponent(hostId)}/turn`,
      {
        method: "POST",
        signal,
        redirect: "error",
        cache: "no-store",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ issuedAt, sessionId, proof }),
      },
    );
    signal.throwIfAborted();
    const pair = ComputerTurnAllocation.safeParse(result.data);
    const current = this.readRow();
    if (
      !pair.success ||
      pair.data.expiresAt < this.now() + 20_000 ||
      pair.data.expiresAt > this.now() + 330_000 ||
      current?.account_id !== row.account_id ||
      current.control_plane_origin !== row.control_plane_origin ||
      current.bound_at !== active.bound_at
    )
      throw unavailable();
    return pair.data;
  }

  /** Toggles Cloud Peer Mesh discovery opt-in for this Host in the user's Ramulus Account Host Directory. */
  async setMeshOptIn(meshOptIn: boolean): Promise<{ ok: boolean; hostId: string; meshOptIn: boolean }> {
    const row = this.readRow();
    if (!row) throw new CloudAccountError("not_bound", "Host is not bound to a Ramulus Account", 400);
    const token = await this.ensureFreshAccessToken(row.control_plane_origin);
    const hostId = this.identity.identity.hostId;
    const res = await this.requestJson<{ ok: boolean; hostId: string; meshOptIn: boolean }>(
      `${row.control_plane_origin}/v1/hosts/${encodeURIComponent(hostId)}/mesh`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ meshOptIn }),
      },
    );
    if (!res.data) {
      throw new CloudAccountError(
        res.errorCode ?? "cloud_error",
        res.errorMessage ?? "Failed to update mesh setting",
        res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404 ? res.status : 502,
      );
    }
    return res.data;
  }

  /** Sends a fast bounded `online: false` heartbeat before shutdown so the Cloud Host Directory reflects offline status immediately. */
  async sendGracefulOffline(timeoutMs = 800, offlineReason = "shutdown"): Promise<void> {
    if (this.closed) return;
    const row = this.readRow();
    if (!row) return;
    const token = this.readAccessToken() ?? this.readHostToken();
    if (!token) return;
    const telemetry = this.getTelemetry();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      await this.fetchImpl(
        `${row.control_plane_origin}/v1/hosts/${encodeURIComponent(this.identity.identity.hostId)}/heartbeat`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            name: this.hostName,
            version: this.hostVersion,
            dataEpoch: this.identity.identity.dataEpoch,
            routes: this.getRoutes(),
            relayEdge: this.getRelayEdge(),
            online: false,
            offlineReason,
            activeAgentCount: telemetry.activeAgentCount,
            pendingApprovalCount: telemetry.pendingApprovalCount,
          }),
          signal: controller.signal,
        },
      );
    } catch {
      // Best-effort offline signal — never block Host shutdown.
    } finally {
      clearTimeout(timer);
    }
  }

  close(): void {
    this.closed = true;
    this.stopTimers();
  }
}
