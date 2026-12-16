// Stateless HMAC-based Relay auto-provisioning (`POST /v1/provision`).
// Derives host-bound registration & access tokens without a database so Relay restarts
// preserve every previously paired Host and device, while Ed25519 signatures + public-key-bound
// tokens prevent hostId hijacking and cross-host interference.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  isRelayHostId,
  isRelayPublicKey,
  RELAY_PROVISION_PATH,
  type RelayRole,
  verifyRelayProvisionRequest,
} from "@ramulus/relay-transport";

const MAX_PROVISION_BODY_BYTES = 4 * 1024;
const MIN_MASTER_SECRET_LENGTH = 32;
const DEFAULT_RATE_LIMIT_CAPACITY = 20;
const DEFAULT_RATE_LIMIT_REFILL_PER_SEC = 0.5;
const DEFAULT_MAX_RATE_LIMIT_BUCKETS = 4096;
const REG_PREFIX = "r1_";
const ACC_PREFIX = "a1_";
const HMAC_B64URL_RE = /^[A-Za-z0-9_-]{43}$/;

export interface RelayProvisioningOptions {
  /** High-entropy secret (>= 32 chars) used for stateless HMAC token derivation. */
  masterSecret: string;
  /** Optional shared enrollment key to restrict auto-provisioning on private self-hosted Relays. */
  enrollmentKey?: string | null;
  rateLimitCapacity?: number;
  rateLimitRefillPerSec?: number;
  maxRateLimitBuckets?: number;
  now?: () => number;
}

export interface VerifiedDynamicToken {
  hostPublicKey: string;
  /** Isolated registration key (`<hostId>:<hostPublicKey>`) preventing cross-key hostId collisions. */
  registrationKey: string;
}

interface RateBucket {
  tokens: number;
  lastRefillMs: number;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  if (res.writableEnded) return;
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
        done({ ok: false, status: 413, code: "body_too_large", message: "Provisioning payload exceeds maximum size" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        done({ ok: true, data: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
      } catch {
        done({ ok: false, status: 400, code: "invalid_json", message: "Request body must be valid JSON" });
      }
    });
    req.on("error", () => {
      done({ ok: false, status: 400, code: "read_error", message: "Failed to read provisioning request" });
    });
  });
}

function clientBucketKey(req: IncomingMessage): string {
  const addr = req.socket?.remoteAddress?.trim();
  return addr || "unknown";
}

export class RelayProvisioning {
  private readonly masterSecret: Buffer;
  private readonly enrollmentKey: string | null;
  private readonly rateLimitCapacity: number;
  private readonly rateLimitRefillPerSec: number;
  private readonly maxRateLimitBuckets: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, RateBucket>();

  constructor(options: RelayProvisioningOptions) {
    const trimmed = options.masterSecret.trim();
    if (trimmed.length < MIN_MASTER_SECRET_LENGTH) {
      throw new Error(`Relay master secret must be at least ${MIN_MASTER_SECRET_LENGTH} characters`);
    }
    this.masterSecret = Buffer.from(trimmed, "utf8");
    this.enrollmentKey = options.enrollmentKey?.trim() || null;
    this.rateLimitCapacity = Math.max(1, options.rateLimitCapacity ?? DEFAULT_RATE_LIMIT_CAPACITY);
    this.rateLimitRefillPerSec = Math.max(0, options.rateLimitRefillPerSec ?? DEFAULT_RATE_LIMIT_REFILL_PER_SEC);
    this.maxRateLimitBuckets = Math.max(1, options.maxRateLimitBuckets ?? DEFAULT_MAX_RATE_LIMIT_BUCKETS);
    this.now = options.now ?? Date.now;
  }

  get requiresEnrollmentKey(): boolean {
    return this.enrollmentKey !== null;
  }

  private computeMac(kind: "reg" | "acc", hostId: string, hostPublicKey: string): string {
    return createHmac("sha256", this.masterSecret)
      .update(`ramulus-relay-token:${kind}:v1:${hostId}:${hostPublicKey}`)
      .digest("base64url");
  }

  deriveTokens(hostId: string, hostPublicKey: string): { registrationToken: string; accessToken: string } {
    if (!isRelayHostId(hostId) || !isRelayPublicKey(hostPublicKey)) {
      throw new TypeError("Invalid hostId or hostPublicKey for Relay provisioning");
    }
    const regMac = this.computeMac("reg", hostId, hostPublicKey);
    const accMac = this.computeMac("acc", hostId, hostPublicKey);
    return {
      registrationToken: `${REG_PREFIX}${hostPublicKey}_${regMac}`,
      accessToken: `${ACC_PREFIX}${hostPublicKey}_${accMac}`,
    };
  }

  verifyToken(hostId: string, role: RelayRole, rawToken: Buffer): VerifiedDynamicToken | null {
    if (!isRelayHostId(hostId)) return null;
    const token = rawToken.toString("utf8");
    const expectedPrefix = role === "device" ? ACC_PREFIX : REG_PREFIX;
    if (!token.startsWith(expectedPrefix)) return null;
    const rest = token.slice(expectedPrefix.length);
    // Expected: <43-char base64url Ed25519 pubkey>_<43-char base64url HMAC-SHA256> = 87 chars
    if (rest.length !== 87 || rest[43] !== "_") return null;
    const hostPublicKey = rest.slice(0, 43);
    const providedMac = rest.slice(44);
    if (!isRelayPublicKey(hostPublicKey) || !HMAC_B64URL_RE.test(providedMac)) return null;
    const expectedMac = this.computeMac(role === "device" ? "acc" : "reg", hostId, hostPublicKey);
    if (!safeEqual(providedMac, expectedMac)) return null;
    return {
      hostPublicKey,
      registrationKey: `${hostId}:${hostPublicKey}`,
    };
  }

  private consumeRateLimit(key: string, nowMs: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxRateLimitBuckets) {
        const oldest = this.buckets.keys().next().value;
        if (oldest !== undefined) this.buckets.delete(oldest);
      }
      bucket = { tokens: this.rateLimitCapacity, lastRefillMs: nowMs };
      this.buckets.set(key, bucket);
    } else {
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
      const elapsedSec = Math.max(0, (nowMs - bucket.lastRefillMs) / 1000);
      bucket.tokens = Math.min(this.rateLimitCapacity, bucket.tokens + elapsedSec * this.rateLimitRefillPerSec);
      bucket.lastRefillMs = nowMs;
    }
    if (bucket.tokens < 1) {
      const needed = 1 - bucket.tokens;
      const retryAfterSec =
        this.rateLimitRefillPerSec > 0 ? Math.max(1, Math.ceil(needed / this.rateLimitRefillPerSec)) : 60;
      return { allowed: false, retryAfterSec };
    }
    bucket.tokens -= 1;
    return { allowed: true };
  }

  /** Handles `POST /v1/provision`. Returns true if the URL path matched. */
  handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
    options?: { resolveWebAppUrl?: (req: IncomingMessage) => string | null },
  ): boolean {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "", "http://relay.invalid").pathname;
    } catch {
      return false;
    }
    if (pathname !== RELAY_PROVISION_PATH) return false;

    if (req.method !== "POST") {
      sendJson(res, 405, { error: { code: "method_not_allowed", message: "Use POST" } }, { allow: "POST" });
      return true;
    }

    const nowMs = this.now();
    const rate = this.consumeRateLimit(clientBucketKey(req), nowMs);
    if (!rate.allowed) {
      sendJson(
        res,
        429,
        { error: { code: "rate_limited", message: "Too many Relay provisioning requests; retry shortly" } },
        { "retry-after": String(rate.retryAfterSec) },
      );
      return true;
    }

    void readJsonBody(req, MAX_PROVISION_BODY_BYTES).then(async (read) => {
      if (!read.ok) {
        sendJson(res, read.status, { error: { code: read.code, message: read.message } });
        return;
      }

      if (this.enrollmentKey !== null) {
        const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization.trim() : "";
        const bearerToken =
          authHeader.length > 7 && authHeader.slice(0, 6).toLowerCase() === "bearer" && /\s/.test(authHeader.charAt(6))
            ? authHeader.slice(7).trim()
            : "";
        const bodyKey =
          read.data && typeof read.data === "object" && !Array.isArray(read.data)
            ? typeof (read.data as Record<string, unknown>).enrollmentKey === "string"
              ? ((read.data as Record<string, unknown>).enrollmentKey as string).trim()
              : ""
            : "";
        const supplied = bearerToken || bodyKey;
        if (!supplied) {
          sendJson(res, 401, {
            error: { code: "enrollment_key_required", message: "This Relay requires an enrollment key" },
          });
          return;
        }
        if (!safeEqual(supplied, this.enrollmentKey)) {
          sendJson(res, 401, {
            error: { code: "invalid_enrollment_key", message: "Invalid Relay enrollment key" },
          });
          return;
        }
      }

      const verified = await verifyRelayProvisionRequest(read.data, this.now());
      if (!verified.ok) {
        const status = verified.reason === "invalid_signature" ? 403 : 400;
        const message =
          verified.reason === "stale_timestamp"
            ? "Provisioning request timestamp is outside the allowed clock skew window"
            : verified.reason === "invalid_signature"
              ? "Invalid Host Ed25519 signature"
              : "Invalid provisioning request fields";
        sendJson(res, status, { error: { code: verified.reason, message } });
        return;
      }

      const tokens = this.deriveTokens(verified.hostId, verified.hostPublicKey);
      const webAppUrl = options?.resolveWebAppUrl?.(req) ?? null;
      sendJson(res, 200, {
        hostId: verified.hostId,
        hostPublicKey: verified.hostPublicKey,
        registrationToken: tokens.registrationToken,
        accessToken: tokens.accessToken,
        ...(webAppUrl ? { webAppUrl } : {}),
      });
    });

    return true;
  }
}
