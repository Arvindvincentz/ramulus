import { generateKeyPair, privateKeyFromRaw, publicKeyFromRaw } from "@libp2p/crypto/keys";
import type {
  Ed25519PrivateKey,
  EventHandler,
  Logger,
  MessageStream,
  MessageStreamEvents,
  MessageStreamTimeline,
} from "@libp2p/interface";
import { StreamCloseEvent, StreamMessageEvent, TypedEventEmitter, UnexpectedPeerError } from "@libp2p/interface";
import { noise } from "@libp2p/noise";
import { peerIdFromPrivateKey, peerIdFromPublicKey } from "@libp2p/peer-id";
import {
  encodeSessionFrame,
  hostRegistrationPayload,
  isRelayHostId,
  isRelayPublicKey,
  isRelayToken,
  RELAY_AUTH_FAILED_CODE,
  RELAY_AUTH_PREFIX,
  RELAY_BUFFER_BYTES,
  RELAY_CHALLENGE_PREFIX,
  RELAY_FRAME_BYTES,
  RELAY_HOST_OFFLINE_CODE,
  RELAY_PROTOCOL,
  RELAY_PROVISION_MAX_SKEW_MS,
  RELAY_QUOTA_EXCEEDED_CODE,
  RELAY_READY,
  RELAY_SUPERSEDED_CODE,
  RELAY_TOKEN_PROTOCOL,
  relayProvisionPayload,
} from "./routing.ts";

const DEFAULT_DRAIN_POLL_MS = 10;
// Start with room for two full HTTP records. The socket backlog is already
// encrypted and cannot be reordered when an interactive frame arrives.
const INITIAL_WRITE_WINDOW = 128 * 1024;

function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const unref = (timer as { unref?: unknown }).unref;
    if (typeof unref === "function") unref.call(timer);
  }
}

const DEFAULT_DRAIN_TIMEOUT_MS = 15_000;
const SOCKET_READ_BUFFER_BYTES = RELAY_BUFFER_BYTES * 2;
const SOCKET_READ_MAX_FRAMES = 512;

const quiet: Logger = Object.assign(() => {}, {
  error() {},
  trace() {},
  enabled: false,
  newScope: () => quiet,
});

function encodeKey(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function decodeKey(value: string, bytes: number): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length !== Math.ceil((bytes * 8) / 6)) {
    throw new TypeError("Invalid Relay key");
  }
  const decoded = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
  if (decoded.length !== bytes || encodeKey(decoded) !== value) throw new TypeError("Invalid Relay key");
  return decoded;
}

export function importRelayKey(value: string): Ed25519PrivateKey {
  const key = privateKeyFromRaw(decodeKey(value, 64));
  if (key.type !== "Ed25519") throw new TypeError("Invalid Relay key type");
  return key;
}

export async function generateRelayKey(): Promise<{ privateKey: string; publicKey: string }> {
  const key = await generateKeyPair("Ed25519");
  return { privateKey: encodeKey(key.raw), publicKey: encodeKey(key.publicKey.raw) };
}

export function relayPublicKey(privateKey: string): string {
  return encodeKey(importRelayKey(privateKey).publicKey.raw);
}

export async function signRelayHostChallenge(key: Ed25519PrivateKey, hostId: string, nonce: string): Promise<string> {
  const signature = await key.sign(hostRegistrationPayload(hostId, nonce));
  return `${RELAY_AUTH_PREFIX}${encodeKey(key.publicKey.raw)}:${encodeKey(signature)}`;
}

export async function verifyRelayHostAuth(hostId: string, nonce: string, message: string): Promise<string | null> {
  if (!message.startsWith(RELAY_AUTH_PREFIX)) return null;
  const parts = message.slice(RELAY_AUTH_PREFIX.length).split(":");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const publicKeyBytes = decodeKey(parts[0], 32);
    const signatureBytes = decodeKey(parts[1], 64);
    const key = publicKeyFromRaw(publicKeyBytes);
    if (key.type !== "Ed25519") return null;
    const valid = await key.verify(hostRegistrationPayload(hostId, nonce), signatureBytes);
    return valid ? parts[0] : null;
  } catch {
    return null;
  }
}

export interface SignedRelayProvisionRequest {
  hostId: string;
  hostPublicKey: string;
  timestamp: number;
  signature: string;
}

export type VerifyRelayProvisionResult =
  | { ok: true; hostId: string; hostPublicKey: string }
  | { ok: false; reason: "invalid_fields" | "stale_timestamp" | "invalid_signature" };

export async function signRelayProvisionRequest(
  privateKey: string,
  hostId: string,
  timestamp = Date.now(),
): Promise<SignedRelayProvisionRequest> {
  if (!isRelayHostId(hostId)) throw new TypeError("Invalid Relay host ID");
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) throw new TypeError("Invalid Relay provision timestamp");
  const key = importRelayKey(privateKey);
  const hostPublicKey = encodeKey(key.publicKey.raw);
  const signature = await key.sign(relayProvisionPayload(hostId, hostPublicKey, timestamp));
  return {
    hostId,
    hostPublicKey,
    timestamp,
    signature: encodeKey(signature),
  };
}

export async function verifyRelayProvisionRequest(
  input: unknown,
  nowMs = Date.now(),
): Promise<VerifyRelayProvisionResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, reason: "invalid_fields" };
  }
  const obj = input as Record<string, unknown>;
  const hostId = typeof obj.hostId === "string" ? obj.hostId : "";
  const hostPublicKey = typeof obj.hostPublicKey === "string" ? obj.hostPublicKey : "";
  const timestamp = typeof obj.timestamp === "number" ? obj.timestamp : Number.NaN;
  const signature = typeof obj.signature === "string" ? obj.signature : "";
  if (!isRelayHostId(hostId) || !isRelayPublicKey(hostPublicKey) || !Number.isSafeInteger(timestamp) || !signature) {
    return { ok: false, reason: "invalid_fields" };
  }
  if (Math.abs(nowMs - timestamp) > RELAY_PROVISION_MAX_SKEW_MS) {
    return { ok: false, reason: "stale_timestamp" };
  }
  try {
    const publicKeyBytes = decodeKey(hostPublicKey, 32);
    const signatureBytes = decodeKey(signature, 64);
    const key = publicKeyFromRaw(publicKeyBytes);
    if (key.type !== "Ed25519") return { ok: false, reason: "invalid_signature" };
    const valid = await key.verify(relayProvisionPayload(hostId, hostPublicKey, timestamp), signatureBytes);
    return valid ? { ok: true, hostId, hostPublicKey } : { ok: false, reason: "invalid_signature" };
  } catch {
    return { ok: false, reason: "invalid_signature" };
  }
}

export class RelayIdentityError extends Error {
  constructor(cause: unknown) {
    super("Relay peer does not match the paired Host identity", { cause });
    this.name = "RelayIdentityError";
  }
}

export interface HostAuthChallengeConfig {
  key: Ed25519PrivateKey;
  hostId: string;
}

export type RelayUnavailableReason =
  | "auth_failed"
  | "superseded"
  | "host_offline"
  | "quota_exceeded"
  | "protocol_mismatch"
  | "unreachable";

export class RelayUnavailableError extends Error {
  readonly reason: RelayUnavailableReason;
  readonly detail: string | null;
  readonly closeCode: number | null;
  constructor(reason: RelayUnavailableReason, detail: string | null = null, closeCode: number | null = null) {
    super("Relay path unavailable");
    this.name = "RelayUnavailableError";
    this.reason = reason;
    this.detail = detail;
    this.closeCode = closeCode;
  }
}

function extractSocketErrorDetail(event: Event): { reason: RelayUnavailableReason; detail: string | null } {
  const ev = event as Event & { error?: unknown; message?: unknown };
  const errObj = ev.error;
  const rawMessage = errObj instanceof Error ? errObj.message : typeof ev.message === "string" ? ev.message : "";
  const cause = errObj instanceof Error && errObj.cause instanceof Error ? errObj.cause.message : "";
  const combined = [rawMessage, cause].filter(Boolean).join(": ").trim();
  if (/\b(?:401|403)\b|unauthorized|forbidden/i.test(combined)) {
    return { reason: "auth_failed", detail: combined || "Relay rejected authentication (401/403)" };
  }
  if (/\b429\b|rate.?limit|quota/i.test(combined)) {
    return { reason: "quota_exceeded", detail: combined || "Relay fair-use quota reached (429)" };
  }
  return { reason: "unreachable", detail: combined || null };
}

export function openRelaySocket(
  endpoint: URL,
  token: string,
  signal: AbortSignal,
  hostAuth?: HostAuthChallengeConfig,
  extraHeaders?: Record<string, string>,
): Promise<WebSocket> {
  signal.throwIfAborted();
  if (!isRelayToken(token)) throw new TypeError("Invalid Relay access token");
  const protocols = [RELAY_PROTOCOL, RELAY_TOKEN_PROTOCOL + token];
  let socket: WebSocket;
  if (extraHeaders && Object.keys(extraHeaders).length > 0) {
    try {
      // Node 22+ built-in WebSocket (undici) supports `{ protocols, headers }`; browsers never pass extraHeaders.
      const NodeWs = WebSocket as unknown as new (
        url: URL,
        init: { protocols: string[]; headers: Record<string, string> },
      ) => WebSocket;
      socket = new NodeWs(endpoint, { protocols, headers: extraHeaders });
    } catch {
      socket = new WebSocket(endpoint, protocols);
    }
  } else {
    socket = new WebSocket(endpoint, protocols);
  }
  socket.binaryType = "arraybuffer";

  return new Promise((resolve, reject) => {
    let settled = false;
    let challenged = false;
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      socket.removeEventListener("message", ready);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };
    const failWith = (
      reason: RelayUnavailableReason,
      detail: string | null = null,
      closeCode: number | null = null,
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.close();
      reject(new RelayUnavailableError(reason, detail, closeCode));
    };
    const onError = (event: Event) => {
      const { reason, detail } = extractSocketErrorDetail(event);
      failWith(reason, detail);
    };
    const onClose = (event: CloseEvent) => {
      if (event.code === RELAY_AUTH_FAILED_CODE) {
        failWith("auth_failed", event.reason || "Relay authentication failed (4003)", event.code);
      } else if (event.code === RELAY_SUPERSEDED_CODE) {
        failWith("superseded", event.reason || "Relay session superseded (4001)", event.code);
      } else if (event.code === RELAY_HOST_OFFLINE_CODE) {
        failWith("host_offline", event.reason || "Host is offline on Relay (4004)", event.code);
      } else if (event.code === RELAY_QUOTA_EXCEEDED_CODE) {
        failWith("quota_exceeded", event.reason || "Relay fair-use limit reached (4029)", event.code);
      } else {
        failWith(
          "unreachable",
          event.reason || (event.code ? `Relay closed (${event.code})` : null),
          event.code || null,
        );
      }
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.close();
      reject(signal.reason);
    };
    const ready = (event: MessageEvent) => {
      if (settled) return;
      if (socket.protocol !== RELAY_PROTOCOL) {
        return failWith("protocol_mismatch", "Relay subprotocol mismatch");
      }
      if (event.data === RELAY_READY) {
        if (hostAuth && !challenged) {
          return failWith("protocol_mismatch", "Relay skipped Host authentication challenge");
        }
        settled = true;
        cleanup();
        resolve(socket);
        return;
      }
      if (hostAuth && !challenged && typeof event.data === "string" && event.data.startsWith(RELAY_CHALLENGE_PREFIX)) {
        const nonce = event.data.slice(RELAY_CHALLENGE_PREFIX.length);
        if (!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) {
          return failWith("protocol_mismatch", "Invalid Relay challenge nonce");
        }
        challenged = true;
        void signRelayHostChallenge(hostAuth.key, hostAuth.hostId, nonce)
          .then((reply) => {
            if (settled || signal.aborted || socket.readyState !== WebSocket.OPEN) return;
            socket.send(reply);
          })
          .catch(() => failWith("auth_failed", "Failed to sign Relay Host challenge"));
        return;
      }
      failWith("protocol_mismatch", "Unexpected Relay handshake frame");
    };
    socket.addEventListener("message", ready);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export interface SocketStreamOptions {
  onActivity?: () => void;
  /** Optional handler for text control/keepalive messages (e.g. `"pong"` / `"ctrl:..."`) on the same WebSocket. */
  onTextMessage?: (text: string) => void;
  drainTimeoutMs?: number;
  drainPollMs?: number;
  maxWriteBufferLength?: number;
}

interface DrainWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

/** Common binary surface of WebSocket and a reliable, ordered RTCDataChannel. */
export interface BinaryChannel {
  readonly readyState: number | "connecting" | "open" | "closing" | "closed";
  readonly bufferedAmount: number;
  send(bytes: Uint8Array<ArrayBuffer>): void;
  addEventListener(type: "message" | "close" | "error", listener: (event: Event) => void): void;
  removeEventListener(type: "message" | "close" | "error", listener: (event: Event) => void): void;
  close(): void;
}

abstract class BaseRelayMessageStream extends TypedEventEmitter<MessageStreamEvents> implements MessageStream {
  readonly log = quiet;
  readonly direction: "inbound" | "outbound";
  readonly timeline: MessageStreamTimeline = { open: Date.now() };
  maxReadBufferLength = SOCKET_READ_BUFFER_BYTES;
  maxWriteBufferLength: number;
  inactivityTimeout = 0;
  status: MessageStream["status"] = "open";
  readBufferLength = 0;
  writeBufferLength = 0;
  writableNeedsDrain = false;
  readableEnded = false;
  protected paused = false;
  protected scheduled = false;
  protected queue: StreamMessageEvent["data"][] = [];
  protected writeQueue: Uint8Array<ArrayBuffer>[] = [];
  protected drainWaiters: DrainWaiter[] = [];
  protected drainTimer: ReturnType<typeof setTimeout> | null = null;
  protected lastDrainBuffered = 0;
  protected drainStalledSince = 0;
  protected readonly socket: BinaryChannel;
  protected readonly frameBytes: number;
  protected readonly signal: AbortSignal;
  protected readonly onActivity: (() => void) | undefined;
  protected readonly drainTimeoutMs: number;
  protected readonly drainPollMs: number;
  private writeWindow = INITIAL_WRITE_WINDOW;

  constructor(
    socket: BinaryChannel,
    direction: "inbound" | "outbound",
    signal: AbortSignal,
    options: SocketStreamOptions = {},
  ) {
    super();
    this.socket = socket;
    // SCTP message boundaries are independent of Noise records. Keep each
    // message small even on peers without SCTP message interleaving.
    this.frameBytes = typeof socket.readyState === "string" ? 16 * 1024 : RELAY_FRAME_BYTES;
    this.direction = direction;
    this.signal = signal;
    this.onActivity = options.onActivity;
    this.drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    this.drainPollMs = options.drainPollMs ?? DEFAULT_DRAIN_POLL_MS;
    this.maxWriteBufferLength = options.maxWriteBufferLength ?? RELAY_BUFFER_BYTES;
    signal.addEventListener("abort", this.cancel, { once: true });
  }

  protected abstract encodeWireChunk(chunk: Uint8Array): Uint8Array<ArrayBuffer>;
  protected abstract onTeardown(local: boolean): void;

  private get writable(): boolean {
    return this.status === "open" && (this.socket.readyState === "open" || this.socket.readyState === 1);
  }

  private get highWaterMark(): number {
    return Math.max(RELAY_FRAME_BYTES, Math.floor(Math.min(this.writeWindow, this.maxWriteBufferLength) * 0.75));
  }

  private get lowWaterMark(): number {
    return Math.floor(Math.min(this.writeWindow, this.maxWriteBufferLength) * 0.5);
  }

  private get hardWriteQueueLimit(): number {
    return Math.max(RELAY_FRAME_BYTES * 2, this.maxWriteBufferLength * 2);
  }

  protected cancel = () =>
    this.abort(
      this.signal.reason instanceof Error
        ? this.signal.reason
        : new Error("Relay channel cancelled", { cause: this.signal.reason }),
    );

  override addEventListener<K extends keyof MessageStreamEvents>(
    type: K,
    listener: EventHandler<MessageStreamEvents[K]> | null,
    options?: Parameters<MessageStream["addEventListener"]>[2],
  ): void {
    super.addEventListener(type, listener, options);
    if (type === "message") this.schedule();
  }

  send(data: Parameters<MessageStream["send"]>[0]): boolean {
    if (!this.writable) throw new Error("Relay channel closed");
    const bytes = data instanceof Uint8Array ? data : data.subarray();
    if (this.writeQueue.length === 0 && this.socket.bufferedAmount + bytes.byteLength <= this.maxWriteBufferLength) {
      for (let offset = 0; offset < bytes.length; offset += this.frameBytes) {
        this.socket.send(this.encodeWireChunk(bytes.subarray(offset, offset + this.frameBytes)));
      }
      this.onActivity?.();
      if (this.socket.bufferedAmount >= this.highWaterMark) {
        this.writableNeedsDrain = true;
        this.startDrainMonitor();
        return false;
      }
      return true;
    }

    if (this.writeBufferLength + bytes.byteLength > this.hardWriteQueueLimit) {
      const error = new Error("Relay output buffer full");
      this.abort(error);
      throw error;
    }
    for (let offset = 0; offset < bytes.length; offset += this.frameBytes) {
      const wire = this.encodeWireChunk(bytes.subarray(offset, offset + this.frameBytes));
      this.writeQueue.push(wire);
      this.writeBufferLength += wire.byteLength;
    }
    this.writableNeedsDrain = true;
    this.startDrainMonitor();
    return false;
  }

  private startDrainMonitor(): void {
    if (this.drainTimer !== null || this.status !== "open") return;
    this.lastDrainBuffered = this.socket.bufferedAmount;
    this.drainStalledSince = Date.now();
    const started = this.drainStalledSince;
    const poll = () => {
      this.drainTimer = null;
      if (!this.writable) return;
      const before = this.socket.bufferedAmount;
      if (before < this.lastDrainBuffered) {
        this.drainStalledSince = Date.now();
        this.onActivity?.();
      }
      let writeHead = 0;
      while (writeHead < this.writeQueue.length) {
        const next = this.writeQueue[writeHead];
        if (!next) break;
        if (
          this.socket.bufferedAmount + next.byteLength <= this.maxWriteBufferLength ||
          this.socket.bufferedAmount === 0
        ) {
          writeHead++;
          this.writeBufferLength -= next.byteLength;
          try {
            this.socket.send(next);
          } catch (cause) {
            this.abort(new Error("Relay channel disconnected", { cause }));
            return;
          }
          this.drainStalledSince = Date.now();
          this.onActivity?.();
        } else {
          break;
        }
      }
      if (writeHead > 0) {
        if (writeHead >= this.writeQueue.length) this.writeQueue.length = 0;
        else this.writeQueue.splice(0, writeHead);
      }
      this.lastDrainBuffered = this.socket.bufferedAmount;
      if (this.writeQueue.length === 0 && this.socket.bufferedAmount <= this.lowWaterMark) {
        // A fast link can absorb a larger burst between drain polls. On a
        // sustained backlog, return to short bursts without shrinking credits.
        const elapsed = Date.now() - started;
        if (elapsed <= 2 * this.drainPollMs) {
          this.writeWindow = Math.min(this.maxWriteBufferLength, this.writeWindow * 2);
        } else if (elapsed >= 4 * this.drainPollMs) {
          this.writeWindow = INITIAL_WRITE_WINDOW;
        }
        this.writableNeedsDrain = false;
        const waiters = this.drainWaiters.splice(0);
        for (const waiter of waiters) waiter.resolve();
        this.dispatchEvent(new Event("drain"));
        return;
      }
      if (Date.now() - this.drainStalledSince >= this.drainTimeoutMs) {
        this.abort(new Error("Relay output buffer full"));
        return;
      }
      this.drainTimer = setTimeout(poll, this.drainPollMs);
      unrefTimer(this.drainTimer);
    };
    this.drainTimer = setTimeout(poll, this.drainPollMs);
    unrefTimer(this.drainTimer);
  }

  async onDrain(options?: { signal?: AbortSignal }): Promise<void> {
    if (this.status !== "open") throw new Error("Relay channel closed");
    if (!this.writableNeedsDrain) return;
    const signal = options?.signal;
    signal?.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const waiter: DrainWaiter = {
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      };
      const onAbort = () => {
        const idx = this.drainWaiters.indexOf(waiter);
        if (idx >= 0) this.drainWaiters.splice(idx, 1);
        reject(signal?.reason instanceof Error ? signal.reason : new Error("Relay drain aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.drainWaiters.push(waiter);
      this.startDrainMonitor();
    });
  }

  async close(): Promise<void> {
    this.finish(true);
  }

  abort(error: Error): void {
    this.finish(true, error);
  }

  protected finish(local: boolean, error?: Error) {
    if (this.status !== "open") return;
    this.status = error ? "aborted" : "closed";
    this.timeline.close = Date.now();
    this.readableEnded = true;
    this.writableNeedsDrain = false;
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    this.queue = [];
    this.readBufferLength = 0;
    this.writeQueue = [];
    this.writeBufferLength = 0;
    const closeErr = error ?? new Error("Relay channel closed");
    const waiters = this.drainWaiters.splice(0);
    for (const waiter of waiters) waiter.reject(closeErr);
    this.signal.removeEventListener("abort", this.cancel);
    this.onTeardown(local);
    this.dispatchEvent(new StreamCloseEvent(local, error));
    this.dispatchEvent(new Event("end"));
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.schedule();
  }

  push(data: StreamMessageEvent["data"]): void {
    this.enqueue(data, false);
  }

  unshift(data: StreamMessageEvent["data"]): void {
    this.enqueue(data.subarray().slice(), true);
  }

  protected enqueue(data: StreamMessageEvent["data"], front: boolean) {
    if (this.status !== "open") return;
    if (
      this.queue.length >= SOCKET_READ_MAX_FRAMES ||
      this.readBufferLength + data.byteLength > this.maxReadBufferLength
    ) {
      this.abort(new Error("Relay input buffer full"));
      return;
    }
    this.readBufferLength += data.byteLength;
    if (front) this.queue.unshift(data);
    else this.queue.push(data);
    this.schedule();
  }

  private schedule() {
    if (this.scheduled || this.paused || !this.queue.length || !this.listenerCount("message")) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      let head = 0;
      while (!this.paused && this.listenerCount("message") && head < this.queue.length) {
        const data = this.queue[head];
        if (data === undefined) break;
        head++;
        this.readBufferLength -= data.byteLength;
        this.dispatchEvent(new StreamMessageEvent(data));
      }
      if (head > 0) {
        if (head >= this.queue.length) this.queue.length = 0;
        else this.queue.splice(0, head);
      }
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<StreamMessageEvent["data"]> {
    let stopped = false;
    let cancelRead: (() => void) | null = null;
    return {
      next: () =>
        new Promise((resolve, reject) => {
          if (stopped || this.status !== "open") {
            resolve({ done: true, value: undefined });
            return;
          }
          const cleanup = () => {
            this.removeEventListener("message", next);
            this.removeEventListener("close", close);
            cancelRead = null;
          };
          const next = (event: StreamMessageEvent) => {
            cleanup();
            resolve({ done: false, value: event.data });
          };
          const close = (event: StreamCloseEvent) => {
            cleanup();
            if (event.error) reject(event.error);
            else resolve({ done: true, value: undefined });
          };
          cancelRead = () => {
            cleanup();
            resolve({ done: true, value: undefined });
          };
          this.addEventListener("message", next);
          this.addEventListener("close", close);
        }),
      return: async () => {
        stopped = true;
        cancelRead?.();
        return { done: true, value: undefined };
      },
    };
  }
}

export class SocketStream extends BaseRelayMessageStream {
  private readonly onTextMessage: ((text: string) => void) | undefined;

  constructor(
    socket: BinaryChannel,
    direction: SocketStream["direction"],
    signal: AbortSignal,
    options: SocketStreamOptions = {},
  ) {
    super(socket, direction, signal, options);
    this.onTextMessage = options.onTextMessage;
    socket.addEventListener("message", this.receive);
    socket.addEventListener("close", this.disconnected);
    socket.addEventListener("error", this.disconnected);
    if (signal.aborted) this.cancel();
  }

  protected override encodeWireChunk(chunk: Uint8Array): Uint8Array<ArrayBuffer> {
    return chunk.slice();
  }

  private receive = (event: Event) => {
    const data = "data" in event ? event.data : null;
    if (typeof data === "string" && this.onTextMessage) {
      this.onTextMessage(data);
      return;
    }
    if (!(data instanceof ArrayBuffer) || data.byteLength === 0 || data.byteLength > this.frameBytes) {
      this.abort(new Error("Invalid Relay data frame"));
      return;
    }
    this.onActivity?.();
    this.push(new Uint8Array(data));
  };

  private disconnected = () => this.finish(false, new Error("Relay channel disconnected"));

  protected override onTeardown(): void {
    this.socket.removeEventListener("message", this.receive);
    this.socket.removeEventListener("close", this.disconnected);
    this.socket.removeEventListener("error", this.disconnected);
    this.socket.close();
  }
}

/**
 * Host-side Noise carrier multiplexed onto the single persistent `role=host` WebSocket
 * using a 4-byte big-endian `sid` prefix per binary frame (zero `role=bridge` WebSockets).
 */
export class MuxedHostSessionStream extends BaseRelayMessageStream {
  readonly sid: number;
  private readonly onSessionClosed: ((sid: number, local: boolean) => void) | undefined;

  constructor(
    socket: WebSocket,
    sid: number,
    signal: AbortSignal,
    options: SocketStreamOptions & { onSessionClosed?: (sid: number, local: boolean) => void } = {},
  ) {
    super(socket, "inbound", signal, options);
    this.sid = sid;
    this.onSessionClosed = options.onSessionClosed;
    if (signal.aborted) this.cancel();
  }

  protected override encodeWireChunk(chunk: Uint8Array): Uint8Array<ArrayBuffer> {
    return encodeSessionFrame(this.sid, chunk);
  }

  /** Deliver a demultiplexed binary Noise frame received for this `sid` on the Host WebSocket. */
  receiveFrame(payload: Uint8Array<ArrayBuffer>): void {
    if (this.status !== "open") return;
    if (payload.byteLength === 0 || payload.byteLength > RELAY_FRAME_BYTES) {
      this.abort(new Error("Invalid Relay data frame"));
      return;
    }
    this.onActivity?.();
    this.push(payload);
  }

  /** Called when the Relay sends `session.close` or the Host control WebSocket disconnects. */
  remoteDisconnect(reason = "Relay device disconnected"): void {
    this.finish(false, new Error(reason));
  }

  protected override onTeardown(local: boolean): void {
    this.onSessionClosed?.(this.sid, local);
  }
}

export async function authenticateRelayStream(
  carrier: MessageStream,
  key: Ed25519PrivateKey,
  hostId: string,
  handshake: AbortSignal,
  hostPublicKey?: string,
): Promise<{ stream: MessageStream; peerPublicKey: string }> {
  const remoteKey = hostPublicKey === undefined ? undefined : publicKeyFromRaw(decodeKey(hostPublicKey, 32));
  const unavailable = () => {
    throw new Error("Unsupported Relay transport upgrade");
  };
  const encrypter = noise({ prologueBytes: new TextEncoder().encode(`${RELAY_PROTOCOL}:${hostId}`) })({
    privateKey: key,
    peerId: peerIdFromPrivateKey(key),
    logger: { forComponent: () => quiet },
    upgrader: {
      getStreamMuxers: () => new Map(),
      getConnectionEncrypters: () => new Map(),
      upgradeInbound: unavailable,
      upgradeOutbound: unavailable,
      createInboundAbortSignal: unavailable,
    },
  });
  const options = { signal: handshake, skipStreamMuxerNegotiation: true };
  try {
    const result = remoteKey
      ? await encrypter.secureOutbound(carrier, { ...options, remotePeer: peerIdFromPublicKey(remoteKey) })
      : await encrypter.secureInbound(carrier, options);
    if (result.remotePeer.type !== "Ed25519") throw new Error("Invalid Relay peer key type");
    return { stream: result.connection, peerPublicKey: encodeKey(result.remotePeer.publicKey.raw) };
  } catch (error) {
    await carrier.close();
    if (remoteKey && error instanceof UnexpectedPeerError) throw new RelayIdentityError(error);
    throw error;
  }
}

export async function authenticateRelay(
  socket: WebSocket,
  key: Ed25519PrivateKey,
  hostId: string,
  lifetime: AbortSignal,
  handshake: AbortSignal,
  hostPublicKey?: string,
  streamOptions?: SocketStreamOptions,
): Promise<{ stream: MessageStream; peerPublicKey: string }> {
  const carrier = new SocketStream(socket, hostPublicKey ? "outbound" : "inbound", lifetime, streamOptions);
  return authenticateRelayStream(carrier, key, hostId, handshake, hostPublicKey);
}
