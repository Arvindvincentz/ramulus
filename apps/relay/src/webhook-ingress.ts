import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import {
  encodeRelayControlMessage,
  isRelayPublicHookId,
  RELAY_FRAME_BYTES,
  RELAY_WEBHOOK_MAX_BODY_BYTES,
  type RelayCtrlHookDeliverMessage,
  type RelayCtrlHostToRelayMessage,
  type RelayCtrlMessage,
  type RelayOfflinePolicy,
} from "@ramulus/relay-transport";
import { WebSocket } from "ws";

const DEFAULT_WEBHOOK_MAX_BODY_BYTES = RELAY_WEBHOOK_MAX_BODY_BYTES;
const DEFAULT_WEBHOOK_DELIVERY_TIMEOUT_MS = 10_000;
const DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY = 120;
const DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SEC = 20;
const DEFAULT_WEBHOOK_MAX_RATE_LIMIT_BUCKETS = 10_000;
const DEFAULT_WEBHOOK_BUFFER_MAX_ITEMS = 64;
const DEFAULT_WEBHOOK_BUFFER_MAX_BYTES = 1024 * 1024;
const DEFAULT_WEBHOOK_BUFFER_TTL_MS = 15 * 60 * 1000;
const DEFAULT_WEBHOOK_RETRY_AFTER_SEC = 30;
const DEFAULT_WEBHOOK_DRAIN_GRACE_MS = 20;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export interface WebhookIngressOptions {
  maxBodyBytes?: number;
  deliveryTimeoutMs?: number;
  rateLimitCapacity?: number;
  rateLimitRefillPerSec?: number;
  maxRateLimitBuckets?: number;
  bufferMaxItems?: number;
  bufferMaxBytes?: number;
  bufferTtlMs?: number;
  retryAfterSec?: number;
  drainGraceMs?: number;
  now?: () => number;
}

interface RateLimitBucket {
  tokens: number;
  lastRefillMs: number;
}

interface BufferedWebhook {
  deliveryId: string;
  publicHookId: string;
  method: string;
  headers: Record<string, string>;
  bodyBase64: string;
  receivedAt: number;
  sizeBytes: number;
}

interface RegisteredHook {
  publicHookId: string;
  hostId: string;
  offlinePolicy: RelayOfflinePolicy;
  queue: BufferedWebhook[];
  queueBytes: number;
}

type DeliveryOutcome =
  { kind: "result"; status: number; body?: unknown } | { kind: "timeout" } | { kind: "disconnected" };

interface PendingDelivery {
  deliveryId: string;
  hostId: string;
  socket: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: DeliveryOutcome) => void;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
  onDone?: () => void,
): void {
  if (res.writableEnded) {
    onDone?.();
    return;
  }
  const encoded = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(encoded.byteLength),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(encoded, onDone);
}

function normalizeHeaders(raw: IncomingHttpHeaders): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (Array.isArray(value)) {
      normalized[lower] = value.join(", ");
    } else {
      normalized[lower] = value;
    }
  }
  return normalized;
}

function readRawBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<{ ok: true; body: Buffer } | { ok: false; status: 400 | 413; code: string; message: string }> {
  const headerLength = req.headers["content-length"];
  if (typeof headerLength === "string") {
    const parsed = Number(headerLength.trim());
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return Promise.resolve({
        ok: false,
        status: 413,
        code: "payload_too_large",
        message: `Webhook payload exceeds ${maxBytes} bytes`,
      });
    }
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const done = (
      result: { ok: true; body: Buffer } | { ok: false; status: 400 | 413; code: string; message: string },
    ) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      resolve(result);
    };
    const onData = (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.pause();
        done({
          ok: false,
          status: 413,
          code: "payload_too_large",
          message: `Webhook payload exceeds ${maxBytes} bytes`,
        });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      done({ ok: true, body: Buffer.concat(chunks) });
    };
    const onError = () => {
      done({ ok: false, status: 400, code: "read_error", message: "Failed to read webhook body" });
    };
    const onAborted = () => {
      done({ ok: false, status: 400, code: "request_aborted", message: "Webhook request aborted" });
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

export class WebhookIngress {
  private readonly maxBodyBytes: number;
  private readonly deliveryTimeoutMs: number;
  private readonly rateLimitCapacity: number;
  private readonly rateLimitRefillPerSec: number;
  private readonly maxRateLimitBuckets: number;
  private readonly bufferMaxItems: number;
  private readonly bufferMaxBytes: number;
  private readonly bufferTtlMs: number;
  private readonly retryAfterSec: number;
  private readonly drainGraceMs: number;
  private readonly now: () => number;

  private readonly hooks = new Map<string, RegisteredHook>();
  private readonly buckets = new Map<string, RateLimitBucket>();
  private readonly pendingDeliveries = new Map<string, PendingDelivery>();
  private readonly drainingHosts = new Set<string>();
  private readonly drainTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(options: WebhookIngressOptions = {}) {
    this.maxBodyBytes = Math.max(1, options.maxBodyBytes ?? DEFAULT_WEBHOOK_MAX_BODY_BYTES);
    this.deliveryTimeoutMs = Math.max(25, options.deliveryTimeoutMs ?? DEFAULT_WEBHOOK_DELIVERY_TIMEOUT_MS);
    this.rateLimitCapacity = Math.max(0, options.rateLimitCapacity ?? DEFAULT_WEBHOOK_RATE_LIMIT_CAPACITY);
    this.rateLimitRefillPerSec = Math.max(
      0,
      options.rateLimitRefillPerSec ?? DEFAULT_WEBHOOK_RATE_LIMIT_REFILL_PER_SEC,
    );
    this.maxRateLimitBuckets = Math.max(1, options.maxRateLimitBuckets ?? DEFAULT_WEBHOOK_MAX_RATE_LIMIT_BUCKETS);
    this.bufferMaxItems = Math.max(1, options.bufferMaxItems ?? DEFAULT_WEBHOOK_BUFFER_MAX_ITEMS);
    this.bufferMaxBytes = Math.max(1, options.bufferMaxBytes ?? DEFAULT_WEBHOOK_BUFFER_MAX_BYTES);
    this.bufferTtlMs = Math.max(1, options.bufferTtlMs ?? DEFAULT_WEBHOOK_BUFFER_TTL_MS);
    this.retryAfterSec = Math.max(1, options.retryAfterSec ?? DEFAULT_WEBHOOK_RETRY_AFTER_SEC);
    this.drainGraceMs = Math.max(0, options.drainGraceMs ?? DEFAULT_WEBHOOK_DRAIN_GRACE_MS);
    this.now = options.now ?? Date.now;
  }

  private consumeRateLimit(key: string, nowMs: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxRateLimitBuckets) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
      }
      bucket = { tokens: this.rateLimitCapacity, lastRefillMs: nowMs };
      this.buckets.set(key, bucket);
    } else {
      // Refresh LRU order.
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

  private pruneExpiredBuffer(hook: RegisteredHook, nowMs: number): void {
    while (hook.queue.length > 0) {
      const head = hook.queue[0];
      if (!head || nowMs - head.receivedAt <= this.bufferTtlMs) break;
      hook.queue.shift();
      hook.queueBytes = Math.max(0, hook.queueBytes - head.sizeBytes);
    }
  }

  private hasBufferedHooks(hostId: string): boolean {
    for (const hook of this.hooks.values()) {
      if (hook.hostId === hostId && hook.queue.length > 0) return true;
    }
    return false;
  }

  private deliverFrame(
    hostId: string,
    socket: WebSocket,
    frame: RelayCtrlHookDeliverMessage,
    encoded?: string,
  ): Promise<DeliveryOutcome> {
    if (this.closed || socket.readyState !== WebSocket.OPEN) {
      return Promise.resolve({ kind: "disconnected" });
    }
    const payload = encoded ?? encodeRelayControlMessage(frame);
    if (Buffer.byteLength(payload, "utf8") >= RELAY_FRAME_BYTES) {
      return Promise.resolve({ kind: "result", status: 431, body: { error: { code: "headers_too_large" } } });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingDeliveries.delete(frame.deliveryId)) return;
        resolve({ kind: "timeout" });
      }, this.deliveryTimeoutMs).unref();

      const pending: PendingDelivery = {
        deliveryId: frame.deliveryId,
        hostId,
        socket,
        timer,
        resolve,
      };
      this.pendingDeliveries.set(frame.deliveryId, pending);

      socket.send(payload, (error) => {
        if (!error) return;
        if (!this.pendingDeliveries.delete(frame.deliveryId)) return;
        clearTimeout(timer);
        resolve({ kind: "disconnected" });
      });
    });
  }

  private async drainHostBuffers(hostId: string, socket: WebSocket): Promise<void> {
    if (this.closed || this.drainingHosts.has(hostId) || socket.readyState !== WebSocket.OPEN) return;
    this.drainingHosts.add(hostId);
    try {
      while (!this.closed && socket.readyState === WebSocket.OPEN) {
        let progressed = false;
        for (const hook of [...this.hooks.values()]) {
          if (hook.hostId !== hostId || hook.offlinePolicy !== "relay_buffer") continue;
          while (hook.queue.length > 0 && !this.closed && socket.readyState === WebSocket.OPEN) {
            if (this.hooks.get(hook.publicHookId) !== hook || hook.offlinePolicy !== "relay_buffer") break;
            this.pruneExpiredBuffer(hook, this.now());
            const next = hook.queue[0];
            if (!next) break;
            const deliverMsg: RelayCtrlHookDeliverMessage = {
              type: "hook.deliver",
              deliveryId: next.deliveryId,
              publicHookId: next.publicHookId,
              method: next.method,
              headers: next.headers,
              bodyBase64: next.bodyBase64,
              receivedAt: next.receivedAt,
              delayedDelivery: true,
            };
            const outcome = await this.deliverFrame(hostId, socket, deliverMsg);
            if (outcome.kind === "disconnected") {
              return;
            }
            if (this.hooks.get(hook.publicHookId) === hook && hook.queue[0] === next) {
              hook.queue.shift();
              hook.queueBytes = Math.max(0, hook.queueBytes - next.sizeBytes);
            }
            progressed = true;
          }
        }
        if (!progressed) break;
      }
    } finally {
      this.drainingHosts.delete(hostId);
    }
  }

  onHostConnected(hostId: string, socket: WebSocket): void {
    if (this.closed) return;
    const existingTimer = this.drainTimers.get(hostId);
    if (existingTimer) clearTimeout(existingTimer);
    if (!this.hasBufferedHooks(hostId)) return;
    const timer = setTimeout(() => {
      this.drainTimers.delete(hostId);
      void this.drainHostBuffers(hostId, socket);
    }, this.drainGraceMs).unref();
    this.drainTimers.set(hostId, timer);
  }

  onHostDisconnected(hostId: string, socket: WebSocket): void {
    const timer = this.drainTimers.get(hostId);
    if (timer) {
      clearTimeout(timer);
      this.drainTimers.delete(hostId);
    }
    for (const [deliveryId, pending] of [...this.pendingDeliveries.entries()]) {
      if (pending.socket === socket || (pending.hostId === hostId && pending.socket.readyState !== WebSocket.OPEN)) {
        this.pendingDeliveries.delete(deliveryId);
        clearTimeout(pending.timer);
        pending.resolve({ kind: "disconnected" });
      }
    }
  }

  handleControlMessage(hostId: string, socket: WebSocket, message: RelayCtrlMessage): void {
    if (this.closed) return;
    if (message.type === "hook.sync") {
      this.applyHookSync(hostId, socket, message);
      return;
    }
    if (message.type === "hook.result") {
      this.handleHookResult(hostId, message);
    }
  }

  private applyHookSync(
    hostId: string,
    socket: WebSocket,
    message: Extract<RelayCtrlHostToRelayMessage, { type: "hook.sync" }>,
  ): void {
    const accepted = new Set<string>();
    for (const item of message.hooks) {
      if (!isRelayPublicHookId(item.publicHookId)) continue;
      const existing = this.hooks.get(item.publicHookId);
      if (existing && existing.hostId !== hostId) {
        // Collision: owned by a different Host; ignore/reject without disturbing owner.
        continue;
      }
      if (existing) {
        existing.offlinePolicy = item.offlinePolicy;
        if (item.offlinePolicy !== "relay_buffer") {
          existing.queue.length = 0;
          existing.queueBytes = 0;
        }
      } else {
        this.hooks.set(item.publicHookId, {
          publicHookId: item.publicHookId,
          hostId,
          offlinePolicy: item.offlinePolicy,
          queue: [],
          queueBytes: 0,
        });
      }
      accepted.add(item.publicHookId);
    }

    for (const [id, entry] of [...this.hooks.entries()]) {
      if (entry.hostId === hostId && !accepted.has(id)) {
        this.hooks.delete(id);
      }
    }

    const timer = this.drainTimers.get(hostId);
    if (timer) {
      clearTimeout(timer);
      this.drainTimers.delete(hostId);
    }
    if (this.hasBufferedHooks(hostId)) {
      void this.drainHostBuffers(hostId, socket);
    }
  }

  private handleHookResult(
    hostId: string,
    message: Extract<RelayCtrlHostToRelayMessage, { type: "hook.result" }>,
  ): void {
    const pending = this.pendingDeliveries.get(message.deliveryId);
    if (!pending || pending.hostId !== hostId) return;
    this.pendingDeliveries.delete(message.deliveryId);
    clearTimeout(pending.timer);
    pending.resolve({
      kind: "result",
      status: message.status,
      ...(message.body !== undefined ? { body: message.body } : {}),
    });
  }

  getHookOwner(publicHookId: string): string | null {
    return this.hooks.get(publicHookId)?.hostId ?? null;
  }

  getBufferedCount(publicHookId: string): number {
    return this.hooks.get(publicHookId)?.queue.length ?? 0;
  }

  /** Handles `POST /hooks/:publicHookId`. Returns true if the URL path matched `/hooks/:publicHookId`. */
  handleHttp(
    req: IncomingMessage,
    res: ServerResponse,
    getActiveHostSocket: (hostId: string) => WebSocket | null,
  ): boolean {
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "", "http://relay.invalid").pathname;
    } catch {
      return false;
    }
    const prefix = "/hooks/";
    if (!pathname.startsWith(prefix)) return false;
    const publicHookId = pathname.slice(prefix.length);
    if (!publicHookId || publicHookId.includes("/")) return false;

    if (req.method !== "POST") {
      sendJson(res, 405, { error: { code: "method_not_allowed", message: "Use POST" } }, { allow: "POST" });
      return true;
    }

    if (!isRelayPublicHookId(publicHookId)) {
      sendJson(res, 400, {
        error: { code: "invalid_public_hook_id", message: "Invalid publicHookId format" },
      });
      return true;
    }

    const nowMs = this.now();
    const rate = this.consumeRateLimit(publicHookId, nowMs);
    if (!rate.allowed) {
      sendJson(
        res,
        429,
        { error: { code: "rate_limited", message: "Webhook rate limit exceeded" } },
        { "retry-after": String(rate.retryAfterSec) },
      );
      return true;
    }

    void readRawBody(req, this.maxBodyBytes).then(async (read) => {
      if (!read.ok) {
        sendJson(
          res,
          read.status,
          { error: { code: read.code, message: read.message } },
          read.status === 413 ? { connection: "close" } : {},
          read.status === 413 ? () => req.destroy() : undefined,
        );
        return;
      }

      const hook = this.hooks.get(publicHookId);
      if (!hook) {
        sendJson(res, 404, { error: { code: "hook_not_found", message: "Unknown publicHookId" } });
        return;
      }

      const deliveryId = randomUUID();
      const receivedAt = this.now();
      const headers = normalizeHeaders(req.headers);
      const bodyBase64 = read.body.toString("base64");
      const deliverMessage: RelayCtrlHookDeliverMessage = {
        type: "hook.deliver",
        deliveryId,
        publicHookId,
        method: req.method ?? "POST",
        headers,
        bodyBase64,
        receivedAt,
        delayedDelivery: false,
      };
      const encoded = encodeRelayControlMessage(deliverMessage);
      if (Buffer.byteLength(encoded, "utf8") >= RELAY_FRAME_BYTES) {
        sendJson(res, 431, {
          error: { code: "headers_too_large", message: "Webhook headers exceed Relay frame limit" },
        });
        return;
      }

      const activeSocket = getActiveHostSocket(hook.hostId);
      if (activeSocket && activeSocket.readyState === WebSocket.OPEN) {
        const outcome = await this.deliverFrame(hook.hostId, activeSocket, deliverMessage, encoded);
        if (res.writableEnded) return;
        if (outcome.kind === "timeout") {
          sendJson(res, 504, {
            error: { code: "webhook_delivery_timeout", message: "Host timed out handling webhook" },
          });
          return;
        }
        if (outcome.kind === "disconnected") {
          sendJson(
            res,
            503,
            { error: { code: "host_offline", message: "Target Host disconnected" } },
            { "retry-after": String(this.retryAfterSec) },
          );
          return;
        }
        const status =
          Number.isInteger(outcome.status) && outcome.status >= 200 && outcome.status <= 599 ? outcome.status : 502;
        if (outcome.body !== undefined) {
          sendJson(res, status, outcome.body);
        } else {
          res.writeHead(status, { "cache-control": "no-store" }).end();
        }
        return;
      }

      if (hook.offlinePolicy === "reject_503") {
        sendJson(
          res,
          503,
          { error: { code: "host_offline", message: "Target Host is offline" } },
          { "retry-after": String(this.retryAfterSec) },
        );
        return;
      }

      this.pruneExpiredBuffer(hook, receivedAt);
      const sizeBytes = read.body.byteLength + Buffer.byteLength(JSON.stringify(headers), "utf8");
      if (hook.queue.length >= this.bufferMaxItems || hook.queueBytes + sizeBytes > this.bufferMaxBytes) {
        sendJson(
          res,
          503,
          { error: { code: "relay_buffer_full", message: "Offline webhook buffer is full" } },
          { "retry-after": String(this.retryAfterSec) },
        );
        return;
      }

      hook.queue.push({
        deliveryId,
        publicHookId,
        method: deliverMessage.method,
        headers,
        bodyBase64,
        receivedAt,
        sizeBytes,
      });
      hook.queueBytes += sizeBytes;

      sendJson(res, 202, { accepted: true, buffered: true, deliveryId });
    });

    return true;
  }

  close(): void {
    this.closed = true;
    for (const timer of this.drainTimers.values()) clearTimeout(timer);
    this.drainTimers.clear();
    for (const [deliveryId, pending] of [...this.pendingDeliveries.entries()]) {
      this.pendingDeliveries.delete(deliveryId);
      clearTimeout(pending.timer);
      pending.resolve({ kind: "disconnected" });
    }
  }
}
