// Stateless Redacted Push Gateway (APNs HTTP/2 JWT & FCM HTTP v1 with placeholder fallback when unconfigured).
// Accepts strictly redacted wake-up payloads only; never persists user content, tokens, or history.
import { createPrivateKey, sign, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { connect as connectHttp2 } from "node:http2";

type PushPlatform = "ios" | "android";
type PushEventKind = "needs_approval" | "needs_answer" | "completed" | "failed";
type PushCategory = "approval" | "question" | "task" | "companion" | "plan";

interface RedactedPushPayload {
  hostId: string;
  agentId: string;
  event: PushEventKind;
  title: string;
  body: string;
  deepLink: string;
  timestamp: number;
  badge?: number;
  category?: PushCategory;
}

export interface PushSendRequest {
  platform: PushPlatform;
  token: string;
  payload: RedactedPushPayload;
}

export interface ApnsCredentials {
  keyId: string;
  teamId: string;
  privateKey: string;
  bundleId: string;
  sandbox?: boolean;
}

export interface FcmServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

export interface PushDeliveryResult {
  delivered: boolean;
  mode: "live" | "placeholder";
  platform: PushPlatform;
  status?: number;
  reason?: string;
  /** True when APNs/FCM explicitly indicates the device token is permanently invalid/unregistered. */
  invalidToken?: boolean;
}

export interface PushGatewayOptions {
  gatewayToken?: string | null;
  apns?: ApnsCredentials | null;
  fcm?: FcmServiceAccount | null;
  now?: () => number;
  /** Optional custom APNs transport for deterministic tests. */
  sendApns?: (args: {
    endpoint: string;
    jwt: string;
    bundleId: string;
    token: string;
    body: Record<string, unknown>;
  }) => Promise<{ status: number; body?: string }>;
  /** Optional custom fetch for FCM OAuth2 & message delivery tests. */
  fetch?: typeof fetch;
}

const MAX_BODY_BYTES = 8 * 1024;
const ALLOWED_EVENTS = new Set<PushEventKind>(["needs_approval", "needs_answer", "completed", "failed"]);
const ALLOWED_CATEGORIES = new Set<PushCategory>(["approval", "question", "task", "companion", "plan"]);
const ALLOWED_DEEP_LINK_PREFIXES = [
  "ramulus://agent/",
  "ramulus://companion/",
  "ramulus://plan/",
  "ramulus://plans/",
  "ramulus://computer/",
  "ramulus://browser/",
  "ramulus://session/",
  "ramulus://coordination/",
  "ramulus://run/",
] as const;
const ALLOWED_PAYLOAD_KEYS = new Set([
  "hostId",
  "agentId",
  "event",
  "title",
  "body",
  "deepLink",
  "timestamp",
  "badge",
  "category",
]);
const OBVIOUS_SECRET_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})\b|-----BEGIN\s+[A-Z ]+PRIVATE KEY-----/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function normalizePem(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("-----BEGIN")) {
    return trimmed.replaceAll("\\n", "\n");
  }
  try {
    const decoded = Buffer.from(trimmed, "base64").toString("utf8").trim();
    if (decoded.includes("-----BEGIN")) return decoded;
  } catch {
    // fall through
  }
  return trimmed.replaceAll("\\n", "\n");
}

export function createPushGatewayOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): PushGatewayOptions {
  const gatewayToken = env.RAMULUS_PUSH_GATEWAY_TOKEN?.trim() || null;

  const keyId = env.RAMULUS_APNS_KEY_ID?.trim() || "";
  const teamId = env.RAMULUS_APNS_TEAM_ID?.trim() || "";
  const apnsKey = env.RAMULUS_APNS_PRIVATE_KEY?.trim() || "";
  const bundleId = env.RAMULUS_APNS_BUNDLE_ID?.trim() || "";
  const sandbox = env.RAMULUS_APNS_SANDBOX === "1" || env.RAMULUS_APNS_SANDBOX === "true";
  const apns: ApnsCredentials | null =
    keyId && teamId && apnsKey && bundleId
      ? { keyId, teamId, privateKey: normalizePem(apnsKey), bundleId, sandbox }
      : null;

  let fcm: FcmServiceAccount | null = null;
  const fcmRaw = env.RAMULUS_FCM_SERVICE_ACCOUNT_JSON?.trim() || "";
  if (fcmRaw) {
    try {
      const parsed = JSON.parse(fcmRaw) as Record<string, unknown>;
      const projectId = typeof parsed.project_id === "string" ? parsed.project_id.trim() : "";
      const clientEmail = typeof parsed.client_email === "string" ? parsed.client_email.trim() : "";
      const privateKey = typeof parsed.private_key === "string" ? normalizePem(parsed.private_key) : "";
      const tokenUri =
        typeof parsed.token_uri === "string" && parsed.token_uri.trim()
          ? parsed.token_uri.trim()
          : "https://oauth2.googleapis.com/token";
      if (projectId && clientEmail && privateKey) {
        fcm = { projectId, clientEmail, privateKey, tokenUri };
      }
    } catch {
      fcm = null;
    }
  }

  return { gatewayToken, apns, fcm };
}

export function validatePushSendRequest(
  raw: unknown,
): { ok: true; data: PushSendRequest } | { ok: false; code: string; message: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "invalid_body", message: "Request body must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  const platform = obj.platform;
  if (platform !== "ios" && platform !== "android") {
    return { ok: false, code: "invalid_platform", message: "platform must be 'ios' or 'android'" };
  }
  if (typeof obj.token !== "string") {
    return { ok: false, code: "invalid_token", message: "token must be a string" };
  }
  const token = obj.token.trim();
  if (token.length < 8 || token.length > 512 || /\s/.test(token) || hasControlChar(token)) {
    return { ok: false, code: "invalid_token", message: "token format is invalid" };
  }
  const payload = obj.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, code: "invalid_payload", message: "payload must be a RedactedPushPayload object" };
  }
  const p = payload as Record<string, unknown>;
  for (const key of Object.keys(p)) {
    if (!ALLOWED_PAYLOAD_KEYS.has(key)) {
      return {
        ok: false,
        code: "unredacted_payload",
        message: `Unexpected payload field '${key}' is forbidden by redaction policy`,
      };
    }
  }
  const hostId = typeof p.hostId === "string" ? p.hostId.trim() : "";
  const agentId = typeof p.agentId === "string" ? p.agentId.trim() : "";
  const event = p.event;
  const title = typeof p.title === "string" ? p.title : "";
  const body = typeof p.body === "string" ? p.body : "";
  const deepLink = typeof p.deepLink === "string" ? p.deepLink : "";
  const timestamp = p.timestamp;

  if (!hostId || hostId.length > 128) {
    return { ok: false, code: "invalid_payload", message: "payload.hostId is invalid" };
  }
  if (!agentId || agentId.length > 128) {
    return { ok: false, code: "invalid_payload", message: "payload.agentId is invalid" };
  }
  if (typeof event !== "string" || !ALLOWED_EVENTS.has(event as PushEventKind)) {
    return { ok: false, code: "invalid_payload", message: "payload.event is invalid" };
  }
  if (title.length < 1 || title.length > 80 || hasControlChar(title)) {
    return { ok: false, code: "unredacted_payload", message: "payload.title must be 1..80 single-line chars" };
  }
  if (body.length < 1 || body.length > 140 || hasControlChar(body)) {
    return { ok: false, code: "unredacted_payload", message: "payload.body must be 1..140 single-line chars" };
  }
  if (OBVIOUS_SECRET_RE.test(title) || OBVIOUS_SECRET_RE.test(body)) {
    return { ok: false, code: "unredacted_payload", message: "payload appears to contain secret material" };
  }
  if (
    deepLink.length < 1 ||
    deepLink.length > 256 ||
    !ALLOWED_DEEP_LINK_PREFIXES.some((prefix) => deepLink.startsWith(prefix)) ||
    hasControlChar(deepLink)
  ) {
    return {
      ok: false,
      code: "invalid_payload",
      message:
        "payload.deepLink must start with ramulus://agent/, ramulus://companion/, ramulus://plan/, ramulus://plans/, ramulus://computer/, ramulus://browser/, ramulus://session/, ramulus://coordination/, or ramulus://run/",
    };
  }
  if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp)) {
    return { ok: false, code: "invalid_payload", message: "payload.timestamp must be a safe integer" };
  }
  let badge: number | undefined;
  if (p.badge !== undefined) {
    if (typeof p.badge !== "number" || !Number.isInteger(p.badge) || p.badge < 0 || p.badge > 9999) {
      return { ok: false, code: "invalid_payload", message: "payload.badge must be an integer 0..9999" };
    }
    badge = p.badge;
  }
  let category: PushCategory | undefined;
  if (p.category !== undefined) {
    if (typeof p.category !== "string" || !ALLOWED_CATEGORIES.has(p.category as PushCategory)) {
      return { ok: false, code: "invalid_payload", message: "payload.category is invalid" };
    }
    category = p.category as PushCategory;
  }

  return {
    ok: true,
    data: {
      platform,
      token,
      payload: {
        hostId,
        agentId,
        event: event as PushEventKind,
        title,
        body,
        deepLink,
        timestamp,
        ...(badge !== undefined ? { badge } : {}),
        ...(category !== undefined ? { category } : {}),
      },
    },
  };
}

const parsedKeyCache = new Map<string, ReturnType<typeof createPrivateKey>>();

function getParsedPrivateKey(pem: string): ReturnType<typeof createPrivateKey> {
  let key = parsedKeyCache.get(pem);
  if (!key) {
    if (parsedKeyCache.size >= 16) parsedKeyCache.clear();
    key = createPrivateKey(pem);
    parsedKeyCache.set(pem, key);
  }
  return key;
}

function signApnsJwt(creds: ApnsCredentials, nowMs = Date.now()): string {
  const header = base64url(JSON.stringify({ alg: "ES256", kid: creds.keyId }));
  const claims = base64url(JSON.stringify({ iss: creds.teamId, iat: Math.floor(nowMs / 1000) }));
  const signingInput = `${header}.${claims}`;
  const key = getParsedPrivateKey(creds.privateKey);
  const signature = sign("sha256", Buffer.from(signingInput), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${signature.toString("base64url")}`;
}

function signFcmJwt(account: FcmServiceAccount, nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: account.clientEmail,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: account.tokenUri,
      iat,
      exp: iat + 3600,
    }),
  );
  const signingInput = `${header}.${claims}`;
  const key = getParsedPrivateKey(account.privateKey);
  const signature = sign("RSA-SHA256", Buffer.from(signingInput), key);
  return `${signingInput}.${signature.toString("base64url")}`;
}

const apnsHttp2Sessions = new Map<string, ReturnType<typeof connectHttp2>>();

function getApnsHttp2Session(origin: string): ReturnType<typeof connectHttp2> {
  const existing = apnsHttp2Sessions.get(origin);
  if (existing && !existing.closed && !existing.destroyed) {
    return existing;
  }
  const session = connectHttp2(origin);
  session.unref?.();
  const evict = () => {
    if (apnsHttp2Sessions.get(origin) === session) apnsHttp2Sessions.delete(origin);
  };
  session.once("close", evict);
  session.once("goaway", () => {
    evict();
    session.close();
  });
  session.once("error", evict);
  apnsHttp2Sessions.set(origin, session);
  return session;
}

async function defaultSendApns(args: {
  endpoint: string;
  jwt: string;
  bundleId: string;
  token: string;
  body: Record<string, unknown>;
}): Promise<{ status: number; body?: string }> {
  const url = new URL(args.endpoint);
  const client = getApnsHttp2Session(url.origin);
  return new Promise((resolve, reject) => {
    let settled = false;
    const onSessionError = (err: Error) => finish(() => reject(err));
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      client.off("error", onSessionError);
      fn();
    };
    client.once("error", onSessionError);
    const payloadBuf = Buffer.from(JSON.stringify(args.body), "utf8");
    const req = client.request({
      ":method": "POST",
      ":path": url.pathname,
      authorization: `bearer ${args.jwt}`,
      "apns-topic": args.bundleId,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
      "content-length": String(payloadBuf.byteLength),
    });
    let status = 502;
    const chunks: Buffer[] = [];
    req.setTimeout(5_000, () => {
      req.close();
      finish(() => reject(new Error("APNs request timed out")));
    });
    req.on("response", (headers) => {
      const code = Number(headers[":status"]);
      if (Number.isInteger(code)) status = code;
    });
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => finish(() => resolve({ status, body: Buffer.concat(chunks).toString("utf8") })));
    req.on("error", (err) => finish(() => reject(err)));
    req.end(payloadBuf);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const encoded = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(encoded.byteLength),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(encoded);
}

function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; data: unknown } | { ok: false; status: 400 | 413; code: string; message: string }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const done = (
      result: { ok: true; data: unknown } | { ok: false; status: 400 | 413; code: string; message: string },
    ) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.destroy();
        done({ ok: false, status: 413, code: "body_too_large", message: "Push payload exceeds maximum size" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        done({ ok: true, data: JSON.parse(text) });
      } catch {
        done({ ok: false, status: 400, code: "invalid_json", message: "Request body must be valid JSON" });
      }
    });
    req.on("error", () => {
      done({ ok: false, status: 400, code: "read_error", message: "Failed to read request body" });
    });
  });
}

export class PushGateway {
  private readonly gatewayToken: string | null;
  private readonly apns: ApnsCredentials | null;
  private readonly fcm: FcmServiceAccount | null;
  private readonly now: () => number;
  private readonly sendApnsFn: NonNullable<PushGatewayOptions["sendApns"]>;
  private readonly fetchFn: typeof fetch;
  private fcmTokenCache: { token: string; expiresAt: number } | null = null;

  constructor(options: PushGatewayOptions = {}) {
    this.gatewayToken = options.gatewayToken?.trim() || null;
    this.apns = options.apns ?? null;
    this.fcm = options.fcm ?? null;
    this.now = options.now ?? Date.now;
    this.sendApnsFn = options.sendApns ?? defaultSendApns;
    this.fetchFn = options.fetch ?? fetch;
  }

  health() {
    return {
      ok: true,
      stateless: true,
      authRequired: Boolean(this.gatewayToken),
      apns: {
        configured: Boolean(this.apns),
        mode: this.apns ? ("live" as const) : ("placeholder" as const),
      },
      fcm: {
        configured: Boolean(this.fcm),
        mode: this.fcm ? ("live" as const) : ("placeholder" as const),
      },
    };
  }

  private apnsJwtCache: { token: string; expiresAt: number } | null = null;
  private fcmTokenFlight: Promise<string> | null = null;

  private getApnsJwt(creds: ApnsCredentials): string {
    const now = this.now();
    // Apple APNs tokens are valid for 60 minutes; reuse for 45 minutes to avoid rate limiting & ECDSA churn.
    if (this.apnsJwtCache && this.apnsJwtCache.expiresAt > now) {
      return this.apnsJwtCache.token;
    }
    const token = signApnsJwt(creds, now);
    this.apnsJwtCache = { token, expiresAt: now + 45 * 60_000 };
    return token;
  }

  private async getFcmAccessToken(account: FcmServiceAccount): Promise<string> {
    const now = this.now();
    if (this.fcmTokenCache && this.fcmTokenCache.expiresAt > now + 60_000) {
      return this.fcmTokenCache.token;
    }
    if (this.fcmTokenFlight) return this.fcmTokenFlight;
    this.fcmTokenFlight = (async () => {
      const assertion = signFcmJwt(account, this.now());
      const body = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion,
      });
      const res = await this.fetchFn(account.tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        throw new Error(`FCM OAuth token exchange failed (${res.status})`);
      }
      const data = (await res.json()) as { access_token?: string; expires_in?: number };
      if (!data.access_token) throw new Error("FCM OAuth response missing access_token");
      const expiresInSec = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 3600;
      this.fcmTokenCache = { token: data.access_token, expiresAt: this.now() + expiresInSec * 1000 };
      return data.access_token;
    })().finally(() => {
      this.fcmTokenFlight = null;
    });
    return this.fcmTokenFlight;
  }

  async send(request: PushSendRequest): Promise<PushDeliveryResult> {
    if (request.platform === "ios") {
      if (!this.apns) {
        return {
          delivered: false,
          mode: "placeholder",
          platform: "ios",
          reason: "apns_not_configured",
        };
      }
      const jwt = this.getApnsJwt(this.apns);
      const host = this.apns.sandbox ? "api.sandbox.push.apple.com" : "api.push.apple.com";
      const endpoint = `https://${host}/3/device/${encodeURIComponent(request.token)}`;
      const isUrgent = request.payload.event === "needs_approval" || request.payload.event === "needs_answer";
      const apnsBody = {
        aps: {
          alert: {
            title: request.payload.title,
            body: request.payload.body,
          },
          sound: "default",
          ...(request.payload.badge !== undefined ? { badge: request.payload.badge } : {}),
          ...(request.payload.category ? { category: request.payload.category } : {}),
          "interruption-level": isUrgent ? "time-sensitive" : "active",
        },
        ramulus: {
          hostId: request.payload.hostId,
          agentId: request.payload.agentId,
          event: request.payload.event,
          deepLink: request.payload.deepLink,
          timestamp: request.payload.timestamp,
          ...(request.payload.category ? { category: request.payload.category } : {}),
        },
      };
      const result = await this.sendApnsFn({
        endpoint,
        jwt,
        bundleId: this.apns.bundleId,
        token: request.token,
        body: apnsBody,
      });
      const apnsBodyText = result.body ?? "";
      const invalidToken =
        result.status === 410 ||
        (result.status === 400 && /BadDeviceToken|Unregistered|DeviceTokenNotForTopic/i.test(apnsBodyText));
      return {
        delivered: result.status >= 200 && result.status < 300,
        mode: "live",
        platform: "ios",
        status: result.status,
        ...(invalidToken ? { invalidToken: true, reason: "invalid_device_token" } : {}),
      };
    }

    if (!this.fcm) {
      return {
        delivered: false,
        mode: "placeholder",
        platform: "android",
        reason: "fcm_not_configured",
      };
    }
    const accessToken = await this.getFcmAccessToken(this.fcm);
    const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.fcm.projectId)}/messages:send`;
    const isUrgent =
      request.payload.event === "needs_approval" ||
      request.payload.event === "needs_answer" ||
      request.payload.event === "failed";
    const androidChannelId =
      request.payload.category === "companion" ? "ramulus_companion" : isUrgent ? "ramulus_approvals" : "ramulus_tasks";
    const androidTag =
      request.payload.category === "companion"
        ? `ramulus:companion:${request.payload.agentId}`
        : request.payload.category === "plan"
          ? `ramulus:plan:${request.payload.agentId}`
          : `ramulus:${request.payload.agentId}`;
    const res = await this.fetchFn(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        message: {
          token: request.token,
          notification: {
            title: request.payload.title,
            body: request.payload.body,
          },
          android: {
            priority: isUrgent ? "HIGH" : "NORMAL",
            notification: {
              channel_id: androidChannelId,
              tag: androidTag,
              icon: "ic_stat_ramulus",
              color: "#2f6b55",
              ...(request.payload.badge !== undefined ? { notification_count: request.payload.badge } : {}),
            },
          },
          data: {
            hostId: request.payload.hostId,
            agentId: request.payload.agentId,
            event: request.payload.event,
            deepLink: request.payload.deepLink,
            timestamp: String(request.payload.timestamp),
            ...(request.payload.category ? { category: request.payload.category } : {}),
          },
        },
      }),
      signal: AbortSignal.timeout(5_000),
    });
    const fcmErrText = !res.ok ? await res.text().catch(() => "") : "";
    const invalidToken =
      res.status === 404 ||
      (res.status === 400 && /UNREGISTERED|INVALID_ARGUMENT.*registration token/i.test(fcmErrText));
    return {
      delivered: res.ok,
      mode: "live",
      platform: "android",
      status: res.status,
      ...(invalidToken ? { invalidToken: true, reason: "invalid_device_token" } : {}),
    };
  }

  /** Handles `/push/health` and `/push/send` HTTP requests. Returns true if the path matched. */
  handleHttp(req: IncomingMessage, res: ServerResponse): boolean {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "", "http://push.invalid").pathname;
    } catch {
      return false;
    }
    if (pathname === "/push/health") {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: { code: "method_not_allowed", message: "Use GET" } }, { allow: "GET, HEAD" });
        return true;
      }
      if (req.method === "HEAD") {
        res.writeHead(200, { "cache-control": "no-store", "content-type": "application/json; charset=utf-8" }).end();
        return true;
      }
      sendJson(res, 200, this.health());
      return true;
    }
    if (pathname === "/push/send") {
      if (req.method !== "POST") {
        sendJson(res, 405, { error: { code: "method_not_allowed", message: "Use POST" } }, { allow: "POST" });
        return true;
      }
      if (this.gatewayToken) {
        const header = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
        const token =
          header.length > 7 &&
          header.slice(0, 6).toLowerCase() === "bearer" &&
          (header.charAt(6) === " " || header.charAt(6) === "\t")
            ? header.slice(7).trimStart()
            : "";
        if (!token || !safeEqual(token, this.gatewayToken)) {
          sendJson(res, 401, {
            error: { code: "unauthorized", message: "Invalid or missing push gateway bearer token" },
          });
          return true;
        }
      }
      void readJsonBody(req, MAX_BODY_BYTES).then(async (read) => {
        if (!read.ok) {
          sendJson(res, read.status, { error: { code: read.code, message: read.message } });
          return;
        }
        const validated = validatePushSendRequest(read.data);
        if (!validated.ok) {
          sendJson(res, 400, { error: { code: validated.code, message: validated.message } });
          return;
        }
        try {
          const result = await this.send(validated.data);
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 502, {
            delivered: false,
            mode: "live",
            platform: validated.data.platform,
            error: {
              code: "upstream_push_failed",
              message: err instanceof Error ? err.message : "Upstream push delivery failed",
            },
          });
        }
      });
      return true;
    }
    return false;
  }
}
