import type { MessageStream, StreamCloseEvent, StreamMessageEvent } from "@libp2p/interface";
import { DeliveryRate, DuplexPacer, decodeCredit, encodeCredit } from "./delivery-rate.ts";
import { type DownloadConsumer, LegacyDownloadCredits } from "./legacy-download.ts";
import { UploadPacer } from "./upload-pacer.ts";

// 58 KiB payload + 9B mux header + 18B Noise overhead (2B len + 16B ChaCha20-Poly1305 tag)
// = 59,419 B, safely fitting inside one Noise record (max 65,537 B) and one Relay WS frame (65,542 B).
const MUX_HEADER_BYTES = 9;
const MAX_MUX_PAYLOAD_BYTES = 58 * 1024;
const BULK_CONCURRENT_SLICE_BYTES = 24 * 1024;
const UPLOAD_CONCURRENT_SLICE_BYTES = 48 * 1024;
const INLINE_MAX_BODY_BYTES = 54 * 1024;
const BODY_WINDOW_BYTES = 512 * 1024;
const CREDIT_THRESHOLD_BYTES = 128 * 1024;
// One negotiated download per session may grow beyond the legacy 1 MiB cap.
const DOWNLOAD_WINDOW_BYTES = 2 * 1024 * 1024;
// A smaller credit batch lets concurrent transfers share one flight.
// Both peers must agree before a sender may use a smaller window.
const SMALL_CREDIT_BYTES = 32 * 1024;
const MIN_TRANSFER_SHARE = SMALL_CREDIT_BYTES + MAX_MUX_PAYLOAD_BYTES;
function isUpload(method: string, path: string, headers: Headers) {
  if (method !== "POST" && method !== "PUT" && method !== "PATCH") return false;
  if (path.includes("/stream-duplex") || headers.get("x-ramulus-duplex") === "1") return false;
  const mime = headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mime === "multipart/form-data" || mime === "application/octet-stream") return true;
  // Older SDKs also submit attachments as JSON with base64-encoded bytes.
  return /^\/api\/(?:workspaces|companions)\/[^/]+\/attachments(?:\?|$)/.test(path);
}
function isDownload(method: string, path: string) {
  if (method !== "GET") return false;
  const pathname = path.split("?", 1)[0] ?? "";
  return /^\/api\/(?:workspaces\/[^/]+\/file-preview|attachments\/[^/]+)$/.test(pathname);
}
const MAX_REQUEST_BYTES = 72 * 1024 * 1024;
const MAX_CONCURRENT_STREAMS = 128;
const DEFAULT_IO_TIMEOUT_MS = 45_000;
const INLINE_PEEK_DELAY_MS = 2;
const INTERACTIVE_FRAME_BYTES = 4 * 1024;
const MAX_INTERACTIVE_BURST = 8;
// DERP keeps a small bufio writer per connection so several control and
// interactive records share one TLS/WebSocket write.  Do the same before the
// Noise carrier is asked to encrypt a record.  Keeping this below the 16 KiB
// writer used by DERP also bounds the extra latency introduced by coalescing.
const NOISE_WRITE_BATCH_BYTES = 16 * 1024;

type MuxPriorityTier = 0 | 1 | 2 | 3;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export const MUX_FRAME = {
  head: 1,
  data: 2,
  end: 3,
  credit: 4,
  reset: 5,
  inline: 6,
  ping: 7,
  pong: 8,
} as const;

const hopHeaders = new Set([
  "connection",
  "forwarded",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "set-cookie",
  "cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function safeHeaders(headers: Headers): Headers {
  const excluded = new Set(
    headers
      .get("connection")
      ?.toLowerCase()
      .split(",")
      .map((part) => part.trim()),
  );
  return new Headers(
    [...headers].filter(([name]) => !hopHeaders.has(name) && !excluded.has(name) && !name.startsWith("x-forwarded-")),
  );
}

function decodeHeaders(value: unknown): Headers {
  if (
    !Array.isArray(value) ||
    !value.every(
      (header) =>
        Array.isArray(header) && header.length === 2 && typeof header[0] === "string" && typeof header[1] === "string",
    )
  ) {
    throw new Error("Invalid Relay HTTP headers");
  }
  return safeHeaders(new Headers(value));
}

function requestUrl(path: string): URL {
  const origin = "https://ramulus-relay.invalid";
  if (!path.startsWith("/api/") || /[\\\r\n\t]/.test(path)) throw new Error("Invalid Relay request path");
  const url = new URL(path, origin);
  if (url.origin !== origin || !url.pathname.startsWith("/api/") || url.hash) {
    throw new Error("Invalid Relay request path");
  }
  return url;
}

function unrefTimer(timer: unknown): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    const unref = (timer as { unref?: unknown }).unref;
    if (typeof unref === "function") unref.call(timer);
  }
}

function isNodeRuntime(): boolean {
  const proc = (globalThis as { process?: { versions?: { node?: unknown } } }).process;
  return Boolean(proc?.versions?.node);
}

interface NodeDecompressStream {
  on(event: "data", listener: (chunk: Uint8Array) => void): void;
  on(event: "end", listener: () => void): void;
  on(event: "error", listener: (err: unknown) => void): void;
  once(event: "drain", listener: () => void): void;
  pause(): void;
  resume(): void;
  write(chunk: Uint8Array): boolean;
  end(): void;
  destroy(err?: Error): void;
}

function canDecompressGzip(): boolean {
  return typeof globalThis.DecompressionStream === "function" || isNodeRuntime();
}

function canDecompressBrotli(): boolean {
  return isNodeRuntime();
}

function preferredAcceptEncoding(): string | null {
  if (canDecompressBrotli()) return "br, gzip";
  if (canDecompressGzip()) return "gzip";
  return null;
}

async function decompressBodyStream(
  rawStream: ReadableStream<Uint8Array<ArrayBuffer>>,
  encoding: "gzip" | "br" | "deflate-raw",
): Promise<ReadableStream<Uint8Array>> {
  if (encoding !== "br" && typeof globalThis.DecompressionStream === "function") {
    return rawStream.pipeThrough(new globalThis.DecompressionStream(encoding));
  }
  if (isNodeRuntime()) {
    const mod = "node:zlib";
    const zlib = (await import(/* @vite-ignore */ mod)) as {
      createGunzip: () => NodeDecompressStream;
      createBrotliDecompress: () => NodeDecompressStream;
      createInflateRaw: () => NodeDecompressStream;
    };
    const dec =
      encoding === "br"
        ? zlib.createBrotliDecompress()
        : encoding === "deflate-raw"
          ? zlib.createInflateRaw()
          : zlib.createGunzip();
    const reader = rawStream.getReader();
    let paused = false;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        dec.on("data", (chunk: Uint8Array) => {
          controller.enqueue(chunk.slice());
          if (controller.desiredSize !== null && controller.desiredSize <= 0 && !paused) {
            paused = true;
            dec.pause();
          }
        });
        dec.on("end", () => controller.close());
        dec.on("error", (err: unknown) => controller.error(err));
        void (async () => {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                dec.end();
                break;
              }
              if (!dec.write(value)) {
                await new Promise<void>((resolve) => dec.once("drain", resolve));
              }
            }
          } catch (err) {
            dec.destroy(err instanceof Error ? err : new Error(String(err)));
          } finally {
            reader.releaseLock();
          }
        })();
      },
      pull() {
        if (paused) {
          paused = false;
          dec.resume();
        }
      },
      cancel(reason) {
        dec.destroy();
        return reader.cancel(reason).catch(() => {});
      },
    });
  }
  throw new Error(`${encoding} decompression is unavailable in this runtime`);
}

function classifyPathTier(path: string, headers?: Headers): MuxPriorityTier {
  const ct = headers?.get("content-type")?.toLowerCase() ?? "";
  if (
    ct.includes("text/event-stream") ||
    ct.includes("application/x-ndjson") ||
    path.startsWith("/api/events") ||
    path.startsWith("/api/host/identity") ||
    path.startsWith("/api/host/session") ||
    path.startsWith("/api/commands") ||
    path.startsWith("/api/snapshot") ||
    path.startsWith("/api/terminals/") ||
    path.includes("/conversation") ||
    path.includes("/messages")
  ) {
    return 1;
  }
  if (
    path.includes("/stream-http") ||
    path.includes("/screenshot") ||
    ct.startsWith("video/") ||
    ct.startsWith("audio/") ||
    ct.startsWith("image/")
  ) {
    return 2;
  }
  if (
    path.includes("/attachments") ||
    path.includes("/file-preview") ||
    path.includes("/file?") ||
    path.includes("/media-stream") ||
    ct === "application/octet-stream"
  ) {
    return 3;
  }
  return 1;
}

function isLongLivedStreamResponse(headers: Headers): boolean {
  const ct = headers.get("content-type")?.toLowerCase() ?? "";
  return ct.includes("text/event-stream") || ct.includes("application/x-ndjson") || headers.has("x-ramulus-stream");
}

function isStreamingResponse(headers: Headers): boolean {
  const ct = headers.get("content-type")?.toLowerCase() ?? "";
  return (
    isLongLivedStreamResponse(headers) ||
    ct.startsWith("audio/") ||
    ct.startsWith("video/") ||
    ct.startsWith("multipart/")
  );
}

function encodeMuxFrame(streamId: number, type: number, payload?: Uint8Array): Uint8Array<ArrayBuffer> {
  const length = payload?.byteLength ?? 0;
  if (length > MAX_MUX_PAYLOAD_BYTES) throw new Error("Relay mux frame exceeds its limit");
  const out = new Uint8Array(MUX_HEADER_BYTES + length);
  const view = new DataView(out.buffer);
  view.setUint32(0, streamId >>> 0, false);
  out[4] = type & 0xff;
  view.setUint32(5, length >>> 0, false);
  if (payload && length > 0) out.set(payload, MUX_HEADER_BYTES);
  return out;
}

function encodeInlinePayload(head: Record<string, unknown>, body: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const headBytes = encoder.encode(JSON.stringify(head));
  if (headBytes.byteLength > 0xffff) return null;
  if (2 + headBytes.byteLength + body.byteLength > MAX_MUX_PAYLOAD_BYTES) return null;
  const out = new Uint8Array(2 + headBytes.byteLength + body.byteLength);
  new DataView(out.buffer).setUint16(0, headBytes.byteLength, false);
  out.set(headBytes, 2);
  if (body.byteLength > 0) out.set(body, 2 + headBytes.byteLength);
  return out;
}

function decodeInlinePayload(payload: Uint8Array): { head: Record<string, unknown>; body: Uint8Array<ArrayBuffer> } {
  if (payload.byteLength < 2) throw new Error("Invalid Relay inline frame");
  const headLen = new DataView(payload.buffer, payload.byteOffset, 2).getUint16(0, false);
  if (2 + headLen > payload.byteLength) throw new Error("Invalid Relay inline frame header length");
  const headJson: unknown = JSON.parse(decoder.decode(payload.subarray(2, 2 + headLen)));
  if (!headJson || typeof headJson !== "object" || Array.isArray(headJson)) {
    throw new Error("Invalid Relay inline header");
  }
  const body = payload.slice(2 + headLen);
  return { head: headJson as Record<string, unknown>, body };
}

function parseJsonHeader(payload: Uint8Array): Record<string, unknown> {
  const value: unknown = JSON.parse(decoder.decode(payload));
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Relay HTTP header");
  }
  return value as Record<string, unknown>;
}

function waitForResponse(handler: Promise<Response> | Response, signal: AbortSignal): Promise<Response> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    void Promise.resolve(handler).then(
      (response) => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) void response.body?.cancel(signal.reason).catch(() => {});
        else resolve(response);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

function raceWithTick<T>(promise: Promise<T>, delayMs: number): Promise<{ ready: true; value: T } | { ready: false }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ ready: false });
    }, delayMs);
    unrefTimer(timer);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ready: true, value });
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

interface ActivityTimer {
  touch(): void;
  clear(): void;
}

// O(1) lazy resettable activity watchdog (zero clearTimeout/setTimeout churn per frame).
function createStreamActivityTimer(timeoutMs: number, onTimeout: () => void): ActivityTimer {
  let cleared = false;
  let lastActivityAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = (delayMs: number) => {
    if (cleared || timeoutMs <= 0 || !Number.isFinite(timeoutMs)) return;
    timer = setTimeout(() => {
      timer = null;
      if (cleared) return;
      const remaining = timeoutMs - (Date.now() - lastActivityAt);
      if (remaining > 0) {
        arm(remaining);
        return;
      }
      onTimeout();
    }, delayMs);
    unrefTimer(timer);
  };
  arm(timeoutMs);
  return {
    touch() {
      lastActivityAt = Date.now();
      if (!cleared && timer === null) arm(timeoutMs);
    },
    clear() {
      cleared = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

/** Estimate how many bytes the receiver can consume in one feedback
 * interval. Use a train of credits rather than a single short burst.
 * No additional probes, no growth until the receiver consumes data. */
class TransferWindow {
  private feedbackMs: number | undefined;
  private readonly samples: { at: number; credit: number }[] = [];
  private readonly estimates: number[] = [];
  private target = BODY_WINDOW_BYTES;
  private remaining = 0;
  private legacyUploadUntil = 0;
  private compressed = false;

  constructor(initialFeedbackMs?: number) {
    this.feedbackMs = initialFeedbackMs;
  }

  legacyUpload() {
    const now = performance.now();
    if (now >= this.legacyUploadUntil) this.compressed = false;
    this.legacyUploadUntil = now + 1000;
  }

  acknowledge(
    bytes: number,
    current: number,
    utilized: boolean,
    streams: number,
    firstSentAt: number | undefined,
    pacer: UploadPacer | undefined,
  ) {
    const now = performance.now();
    if (utilized) this.remaining = current;
    // Use the sender timestamp of the stream that actually returned a
    // grant. An earlier unread response may have been idle for seconds.
    if (firstSentAt !== undefined)
      this.feedbackMs = Math.min(this.feedbackMs ?? Infinity, Math.max(1, now - firstSentAt));
    this.samples.push({ at: now, credit: bytes });
    if (this.samples.length <= 2) return current;
    const previous = this.samples.shift();
    const prior = this.samples[0];
    if (previous && prior) {
      // A cold upload's first grant may sit behind siblings on the same
      // socket. Do not size future flights for that initial backlog.
      const feedback = Math.min(this.feedbackMs ?? 1, (pacer?.idleRtt ?? Infinity) * 1.25);
      const span = Math.max(1, now - previous.at);
      // A legacy client may return a whole train of download grants
      // behind a large upload. Do not multiply a queued RTT by that burst.
      if (now < this.legacyUploadUntil && feedback > 250) {
        if (span <= 10) this.compressed = true;
        if (this.compressed) return Math.min(current, 320 * 1024);
      }
      const estimate = Math.ceil(((prior.credit + bytes) * feedback) / span) + MAX_MUX_PAYLOAD_BYTES;
      if (this.estimates.length === 8) this.estimates.shift();
      this.estimates.push(estimate);
      const ceiling = DOWNLOAD_WINDOW_BYTES + Math.min(3, streams - 1) * BODY_WINDOW_BYTES * 2;
      // Grants from different consumers can arrive together when the last
      // slices line up. An isolated burst is not the session's steady rate.
      const ordered = streams > 1 ? [...this.estimates].sort((a, b) => a - b) : undefined;
      const rate = ordered?.[Math.floor(ordered.length / 2)] ?? Math.max(...this.estimates);
      this.target = Math.max(2 * CREDIT_THRESHOLD_BYTES, Math.min(ceiling, rate));
      // A cold group with a legacy Host can fit just one grant per
      // upload. Three promptly returned grants can already establish a
      // fast uplink before we run out of the first flight.
      if (
        pacer &&
        streams > 1 &&
        this.estimates.length === 1 &&
        span <= Math.min(12, feedback / 8) &&
        rate > current * 4
      ) {
        this.remaining = 0;
        return Math.min(this.target, current * Math.min(8, streams * 2), Math.floor(rate * 0.75));
      }
    }
    // A shared cold start should not cost one extra RTT per competing
    // download. Grow faster only when consecutive rate estimates agree.
    if (streams > 1 && this.remaining && this.estimates.length >= 2) {
      const confirmed = Math.min(this.estimates.at(-1) ?? 0, this.estimates.at(-2) ?? 0);
      if (confirmed > 2 * current) {
        this.remaining = 0;
        return Math.min(this.target, current * Math.min(8, 2 * streams), Math.floor(confirmed * 0.75));
      }
    }
    const increment = Math.min(this.remaining, bytes, CREDIT_THRESHOLD_BYTES);
    this.remaining -= increment;
    return Math.min(this.target, current + increment);
  }
}

/** Divide a connection's feedback window among bodies that have actually
 * started sending. Each stream has its own credit balance and enough room
 * to earn a grant even when every other consumer has stopped reading. */
class TransferGroup {
  readonly pacer: UploadPacer | undefined;
  private paired = new DuplexPacer();
  private overlap = false;
  private opening = true;
  private readonly openingDownloads: (() => number) | undefined;
  private readonly received: DeliveryRate;
  private reference = Infinity;
  private referenceUntil = 0;
  legacyUpload() {
    if (this.active) this.estimator.legacyUpload();
  }
  setReference(ms: unknown) {
    if (typeof ms === "number" && Number.isInteger(ms) && ms > 0 && ms <= 1000) {
      this.reference = ms;
      this.referenceUntil = performance.now() + 60_000;
    }
  }
  wait(bytes: number, signal: AbortSignal) {
    return this.paired.active ? this.paired.wait(bytes, signal) : this.pacer?.wait(bytes, signal);
  }
  constructor(received: DeliveryRate, options: { pacer?: UploadPacer | undefined; openingDownloads?: () => number }) {
    this.received = received;
    this.openingDownloads = options.openingDownloads;
    this.pacer = options.pacer;
  }
  get active() {
    return this.members.size > 0;
  }
  private readonly members = new Set<StreamCreditGate>();
  private estimator = new TransferWindow();
  private budget = BODY_WINDOW_BYTES;
  private warmUntil = 0;

  initialWindow() {
    return this.members.size || performance.now() >= this.warmUntil ? BODY_WINDOW_BYTES : this.budget;
  }
  join(gate: StreamCreditGate) {
    if (this.members.has(gate)) return;
    if (!this.members.size) {
      this.estimator = new TransferWindow();
      this.paired = new DuplexPacer();
      this.overlap = false;
      this.opening = true;
      this.pacer?.start();
      this.budget = this.initialWindow();
    }
    this.members.add(gate);
    this.distribute();
  }
  private distribute() {
    // Pending GETs can start producing at different times. Reserve their
    // shares only until the first grant. A stalled handler cannot keep
    // reducing the active producers' windows.
    const streams =
      this.opening && this.openingDownloads ? Math.max(this.members.size, this.openingDownloads()) : this.members.size;
    const share = Math.floor(this.budget / streams);
    // Exactly one negotiated stream can accept more than 1 MiB. Give
    // it capacity that is above the other streams' receive limits.
    const extra = this.budget - (streams - 1) * BODY_WINDOW_BYTES * 2;
    for (const member of this.members) member.resize(Math.max(share, extra));
  }
  acknowledge(
    bytes: number,
    utilized: boolean,
    firstSentAt: number | undefined,
    deliveryRate?: number,
    mark?: TransferMark,
  ) {
    const reference = this.pacer?.idleRtt ?? (performance.now() < this.referenceUntil ? this.reference : Infinity);
    if (this.overlap && deliveryRate === undefined) {
      // The first grant of each stream may have been used by the
      // duplex controller. Seed the ordinary estimator from this record
      // instead of treating the missing first sample as a 1 ms RTT.
      const seed = Math.min(reference * 1.2, mark ? Math.max(1, performance.now() - mark.at) : Infinity);
      this.estimator = new TransferWindow(Number.isFinite(seed) ? seed : undefined);
    }
    this.overlap = deliveryRate !== undefined;
    const next =
      deliveryRate !== undefined
        ? this.paired.feedback(deliveryRate, mark, reference, this.received.rate)
        : this.estimator.acknowledge(bytes, this.budget, utilized, this.members.size, firstSentAt, this.pacer);
    const opening = this.opening;
    this.opening = false;
    if (!opening && next === this.budget) return;
    this.budget = next;
    this.distribute();
  }
  leave(gate: StreamCreditGate, completed: boolean) {
    if (!this.members.delete(gate)) return;
    if (this.members.size) this.distribute();
    else {
      this.budget = Math.min(BODY_WINDOW_BYTES, Math.max(320 * 1024, this.budget));
      this.warmUntil = completed ? performance.now() + 30_000 : 0;
    }
  }
}

type TransferMark = { offset: number; at: number; bytes: number };

class StreamCreditGate {
  private inFlight = 0;
  private closedError: Error | null = null;
  private waiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private windowBytes: number;
  private readonly maxWindowBytes: number;

  /** Undefined before sending, null once the first grant has arrived. */
  private firstSentAt: number | null | undefined;
  private group: TransferGroup | undefined;
  // One timestamp per 32 KiB at most, bounded by this stream’s receive ceiling.
  private marks: TransferMark[] | undefined;
  private minShare = CREDIT_THRESHOLD_BYTES + MAX_MUX_PAYLOAD_BYTES;
  private assignedShare: number | undefined;

  constructor(windowBytes = BODY_WINDOW_BYTES, maxWindowBytes = windowBytes, group?: TransferGroup) {
    this.group = group;
    this.windowBytes = Math.max(1024, Math.min(maxWindowBytes, windowBytes));
    this.maxWindowBytes = Math.max(this.windowBytes, maxWindowBytes);
  }

  allowSmallCredits() {
    if (this.minShare === MIN_TRANSFER_SHARE) return;
    this.minShare = MIN_TRANSFER_SHARE;
    // An upload negotiates its threshold after joining. Even when the
    // group's estimate stays flat, release the old floor on this stream.
    if (this.assignedShare !== undefined) this.resize(this.assignedShare);
  }

  get currentWindowBytes(): number {
    return this.windowBytes;
  }

  get bytesInFlight(): number {
    return this.inFlight;
  }

  addInFlight(bytes: number): void {
    if (this.group && this.firstSentAt === undefined) this.firstSentAt = performance.now();
    this.inFlight += bytes;
    if (this.group) {
      this.marks ??= [];
      if (this.inFlight - (this.marks.at(-1)?.offset ?? 0) >= SMALL_CREDIT_BYTES)
        this.marks.push({ offset: this.inFlight, at: performance.now(), bytes });
    }
  }

  resize(share: number) {
    this.assignedShare = share;
    const prior = this.windowBytes;
    this.windowBytes = Math.min(Math.max(this.minShare, share), this.maxWindowBytes);
    if (this.windowBytes > prior) this.unblock();
  }

  private unblock() {
    const ready = this.waiters.splice(0);
    for (const w of ready) w.resolve();
  }

  grantCredit(credit: number, requestSmall = false, deliveryRate?: number): void {
    if (credit <= 0 || credit > this.inFlight) {
      throw new Error("Invalid Relay HTTP flow credit");
    }
    if (requestSmall && credit >= SMALL_CREDIT_BYTES && credit < MIN_TRANSFER_SHARE) this.allowSmallCredits();
    const wasBlocked = this.waiters.length > 0;
    const windowWasUtilized = this.inFlight + credit >= this.windowBytes;
    this.inFlight -= credit;
    let last: TransferMark | undefined;
    if (this.marks) {
      while (this.marks[0] && this.marks[0].offset <= credit) last = this.marks.shift();
      for (const mark of this.marks) mark.offset -= credit;
      if (last && deliveryRate === undefined) this.group?.pacer?.grant(credit, last.at, last.bytes);
    }
    // The group apportions a target. Outstanding bytes and returned
    // credits always belong to this stream alone.
    if (this.group) {
      this.group.acknowledge(
        credit,
        wasBlocked || windowWasUtilized,
        this.firstSentAt ?? undefined,
        deliveryRate,
        last,
      );
      this.firstSentAt = null;
    } else if ((wasBlocked || windowWasUtilized) && this.windowBytes < this.maxWindowBytes) {
      this.windowBytes = Math.min(this.maxWindowBytes, this.windowBytes * 2);
    }
    this.unblock();
  }

  uploadSent() {
    this.group?.leave(this, true);
    this.group = undefined;
    this.marks = undefined;
  }

  close(error: Error, completed = false): void {
    if (this.closedError) return;
    this.closedError = error;
    this.group?.leave(this, completed);
    const list = this.waiters.splice(0);
    for (const w of list) w.reject(error);
  }

  private fits(chunkBytes: number) {
    const next = this.inFlight + chunkBytes;
    if (next <= this.windowBytes) return true;
    // A fractional final record can otherwise waste nearly a full
    // record per upload every RTT. After the first grant, allow up to
    // a third of a record above the estimate, never past the receive cap.
    return (
      !!this.group?.pacer &&
      this.firstSentAt === null &&
      this.windowBytes > this.minShare &&
      this.windowBytes >= 2 * chunkBytes &&
      (next - this.windowBytes) * 3 <= chunkBytes &&
      next <= this.maxWindowBytes
    );
  }

  async waitForWindow(chunkBytes: number, signal: AbortSignal): Promise<void> {
    if (this.closedError) throw this.closedError;
    this.group?.join(this);
    while (true) {
      signal.throwIfAborted();
      if (this.closedError) throw this.closedError;
      // Only a producer with credit may reserve a slot on the shared
      // schedule. If its share shrinks while the timer runs, wait for
      // credit again and schedule against the current rate.
      if (this.fits(chunkBytes)) {
        const delay = this.group?.wait(chunkBytes, signal);
        if (!delay) return;
        await delay;
        signal.throwIfAborted();
        if (this.closedError) throw this.closedError;
        if (this.fits(chunkBytes)) return;
        continue;
      }
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.waiters.indexOf(entry);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(signal.reason);
        };
        const entry = {
          resolve: () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
          reject: (err: Error) => {
            signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        };
        signal.addEventListener("abort", onAbort, { once: true });
        this.waiters.push(entry);
      });
    }
  }
}

const lossyDecoder = new TextDecoder("utf-8", { fatal: false });

function decodeResetReason(payload: Uint8Array, fallback: string): string {
  if (payload.byteLength === 0) return fallback;
  return lossyDecoder.decode(payload) || fallback;
}

export class RelayChannelOverflowError extends Error {
  readonly streamId: number;
  constructor(streamId: number, message = "Relay virtual channel buffer overflow") {
    super(message);
    this.name = "RelayChannelOverflowError";
    this.streamId = streamId;
  }
}

export interface RelayMuxStats {
  readonly open: boolean;
  readonly activeClientStreams: number;
  readonly activeHostStreams: number;
  /** Largest adaptive outbound credit window currently active on a client stream. */
  readonly activeClientWindowBytes: number;
  /** Largest adaptive outbound credit window currently active on a Host stream. */
  readonly activeHostWindowBytes: number;
  readonly isolatedChannelOverflows: number;
  readonly isolatedChannelResets: number;
  /** Number of transport writes that carried more than one mux record. */
  readonly coalescedWriteBatches: number;
  /** Total mux records carried by coalesced transport writes. */
  readonly coalescedWriteRecords: number;
}

class AsyncChunkQueue {
  private readonly chunks: Array<Uint8Array<ArrayBuffer> | null> = [];
  private bufferedBytes = 0;
  private ended = false;
  private error: Error | null = null;
  private waiter: { resolve: (v: Uint8Array<ArrayBuffer> | null) => void; reject: (e: Error) => void } | null = null;
  private unackedBytes = 0;
  private readonly onCreditNeeded: (bytes: number) => void;
  private readonly onActivity: () => void;
  private readonly maxBufferBytes: number;
  private readonly creditThresholdBytes: number;

  constructor(
    onCreditNeeded: (bytes: number) => void,
    onActivity: () => void,
    maxBufferBytes = BODY_WINDOW_BYTES * 2,
    threshold = CREDIT_THRESHOLD_BYTES,
  ) {
    this.onCreditNeeded = onCreditNeeded;
    this.onActivity = onActivity;
    this.maxBufferBytes = Math.max(1024, maxBufferBytes);
    this.creditThresholdBytes = Math.min(threshold, Math.max(256, Math.floor(this.maxBufferBytes / 4)));
  }

  pushData(chunk: Uint8Array<ArrayBuffer>, overflowError?: Error): boolean {
    if (this.ended || this.error) return true;
    if (this.bufferedBytes + chunk.byteLength > this.maxBufferBytes) {
      this.fail(overflowError ?? new Error("Relay input buffer full"));
      return false;
    }
    this.onActivity();
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      this.consumeCredit(chunk.byteLength);
      w.resolve(chunk);
      return true;
    }
    this.chunks.push(chunk);
    this.bufferedBytes += chunk.byteLength;
    return true;
  }

  pushEnd(): void {
    if (this.ended || this.error) return;
    this.ended = true;
    this.onActivity();
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.resolve(null);
    } else {
      this.chunks.push(null);
    }
  }

  fail(error: Error): void {
    if (this.error || this.ended) return;
    this.error = error;
    this.chunks.length = 0;
    this.bufferedBytes = 0;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w.reject(error);
    }
  }

  private consumeCredit(bytes: number): void {
    this.unackedBytes += bytes;
    if (this.unackedBytes >= this.creditThresholdBytes) {
      const grant = this.unackedBytes;
      this.unackedBytes = 0;
      this.onCreditNeeded(grant);
    }
  }

  pull(signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer> | null> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.chunks.length > 0) {
      const next = this.chunks.shift() ?? null;
      if (next) {
        this.bufferedBytes -= next.byteLength;
        this.consumeCredit(next.byteLength);
      }
      return Promise.resolve(next);
    }
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (this.waiter === entry) this.waiter = null;
        reject(signal?.reason);
      };
      const entry = {
        resolve: (value: Uint8Array<ArrayBuffer> | null) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        reject: (err: Error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      this.waiter = entry;
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export interface RelayMuxOptions {
  ioTimeoutMs?: number;
  /** Per-virtual-channel receive buffer ceiling before isolating/resetting only that stream (default 1 MiB). */
  maxStreamBufferBytes?: number;
  /** Negotiate a bounded adaptive response window for bulk WebSocket GETs.
   * Explicit stream limits always take precedence. */
  adaptiveDownloads?: boolean;
  /** Pace streaming file requests using the Host's ordinary byte grants. */
  adaptiveUploads?: boolean;
  /** Host policy sampled once for a new upload. Unknown means ordinary credits. */
  allowSmallUploadCredits?: () => boolean;
  onActivity?: () => void;
  /** Called when the last outgoing request completes or is cancelled. */
  onClientIdle?: () => void;
  /** Called when a client stream times out waiting for Host headers/body so the outer WS can probe immediately. */
  onStreamTimeout?: () => void;
  onClose?: (error?: Error) => void;
}

export interface PreparedEarlyMuxRequest {
  streamId: number;
  wireFrame: Uint8Array<ArrayBuffer>;
  method: string;
  signal: AbortSignal;
  isLongOp: boolean;
}

interface PendingWrite {
  streamId: number;
  wire: Uint8Array<ArrayBuffer>;
  tier: MuxPriorityTier;
  signal: AbortSignal | undefined;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface ClientStreamEntry {
  requestedAt?: number;
  controlAt?: number;
  waitingForAdmission?: boolean;
  requestSmallCredits?: boolean;
  uploadStop?: AbortController;
  downloadConsumer?: DownloadConsumer | undefined;
  streamId: number;
  largeDownload?: boolean;
  sharedDownload?: boolean;
  reportRate?: boolean;
  method: string;
  tier: MuxPriorityTier;
  controller: AbortController;
  activity: ActivityTimer;
  sendCredits: StreamCreditGate;
  bodyQueue: AsyncChunkQueue | null;
  headResolved: boolean;
  resolveHead: (response: Response) => void;
  rejectHead: (error: Error) => void;
  cleanupListeners: () => void;
}

interface HostStreamEntry {
  ordinaryDownloadCredits?: boolean;
  legacyUpload?: boolean;
  acceptRate?: boolean;
  streamId: number;
  largeDownload?: boolean;
  sharedDownload?: boolean;
  reportRate?: boolean;
  tier: MuxPriorityTier;
  controller: AbortController;
  activity: ActivityTimer;
  sendCredits: StreamCreditGate;
  reqBodyQueue: AsyncChunkQueue | null;
  reqBodyClosed: boolean;
  task: Promise<void> | null;
}

/**
 * Encodes an idempotent bodyless GET/HEAD request as a single mux frame for 0-RTT Noise IK Message 1.
 * Must be paired with `RelayMux.attachEarlyRequest(prepared)` immediately after handshake completes.
 */
export function prepareEarlyMuxGetRequest(req: Request, streamId = 1): PreparedEarlyMuxRequest | null {
  const method = req.method.toUpperCase();
  if ((method !== "GET" && method !== "HEAD") || req.body !== null) return null;
  const url = new URL(req.url);
  const path = url.pathname + url.search;
  requestUrl(path);
  const isLongOp = req.headers.get("x-ramulus-long-op") === "1";
  const wireHeaders = [...safeHeaders(req.headers)].filter(([name]) => name.toLowerCase() !== "x-ramulus-long-op");
  const acceptEnc = preferredAcceptEncoding();
  if (acceptEnc && !wireHeaders.some(([name]) => name.toLowerCase() === "accept-encoding")) {
    wireHeaders.push(["accept-encoding", acceptEnc]);
  }
  const wireFrame = encodeMuxFrame(
    streamId,
    MUX_FRAME.head,
    encoder.encode(JSON.stringify({ method, path, headers: wireHeaders, fin: true })),
  );
  return { streamId, wireFrame, method, signal: req.signal, isLongOp };
}

/**
 * Multiplexed HTTP-over-Noise session running over one persistent authenticated `MessageStream`.
 * Supports concurrent HTTP requests + long-lived SSE streams, per-stream flow control & cancellation,
 * and single-frame inline packing for small responses (<= 54 KiB).
 */
export class RelayMux {
  private readonly stream: MessageStream;
  private readonly ioTimeoutMs: number;
  private readonly maxStreamBufferBytes: number;
  private readonly adaptiveDownloads: boolean;
  private readonly adaptiveUploads: boolean;
  private readonly allowSmallUploadCredits: (() => boolean) | undefined;
  private peerUploadCredits = false;
  private uploads: TransferGroup | undefined;
  private readonly uploadPacer: UploadPacer | undefined;
  private downloads: TransferGroup | undefined;
  private readonly received = new DeliveryRate();
  private receiveCredits: LegacyDownloadCredits | undefined;
  private senderPaces = false;
  private readonly onActivity: (() => void) | undefined;
  private readonly onClientIdle: (() => void) | undefined;
  private readonly onStreamTimeout: (() => void) | undefined;
  private readonly onCloseCallback: ((error?: Error) => void) | undefined;

  private closed = false;
  private closeError: Error | null = null;
  private nextClientStreamId = 1;
  private isolatedChannelOverflows = 0;
  private isolatedChannelResets = 0;
  private coalescedWriteBatches = 0;
  private coalescedWriteRecords = 0;
  private readonly clientStreams = new Map<number, ClientStreamEntry>();
  private readonly hostStreams = new Map<number, HostStreamEntry>();
  private hostHandler: ((request: Request) => Promise<Response> | Response) | null = null;

  // Incoming binary reassembly buffer
  private rxBuf = new Uint8Array(0);
  // Tier 0 control writes (credit, reset, ping, pong) bypass per-stream DATA queues.
  private readonly controlWrites: PendingWrite[] = [];
  // Only the front of each stream can compete for the next Noise record.
  private readonly writes = new Map<number, PendingWrite[]>();
  private writing = false;
  private highTierBurst = 0;
  private nextPingToken = 1;
  private readonly pendingPings = new Map<
    number,
    {
      sentAt: number;
      resolve: (rttMs: number) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(stream: MessageStream, options: RelayMuxOptions = {}) {
    this.stream = stream;
    this.ioTimeoutMs = options.ioTimeoutMs ?? DEFAULT_IO_TIMEOUT_MS;
    this.maxStreamBufferBytes = options.maxStreamBufferBytes ?? BODY_WINDOW_BYTES * 2;
    this.allowSmallUploadCredits =
      options.maxStreamBufferBytes === undefined ? options.allowSmallUploadCredits : undefined;
    this.adaptiveUploads = options.adaptiveUploads === true && options.maxStreamBufferBytes === undefined;
    if (this.adaptiveUploads) this.uploadPacer = new UploadPacer();
    this.adaptiveDownloads = options.adaptiveDownloads === true && options.maxStreamBufferBytes === undefined;
    this.onActivity = options.onActivity;
    this.onClientIdle = options.onClientIdle;
    this.onStreamTimeout = options.onStreamTimeout;
    this.onCloseCallback = options.onClose;
    this.stream.addEventListener("message", this.onMessage);
    this.stream.addEventListener("close", this.onStreamClose);
    if (this.stream.status !== "open") {
      this.handleTransportClosed(new Error("Relay channel closed"));
    }
  }

  get isOpen(): boolean {
    return !this.closed && this.stream.status === "open";
  }

  get pacingLegacyDownloads() {
    return this.receiveCredits?.pacing === true;
  }

  get activeStreamCount(): number {
    return this.clientStreams.size + this.hostStreams.size;
  }

  getStats(): RelayMuxStats {
    let activeClientWindowBytes = 0;
    for (const entry of this.clientStreams.values()) {
      activeClientWindowBytes = Math.max(activeClientWindowBytes, entry.sendCredits.currentWindowBytes);
    }
    let activeHostWindowBytes = 0;
    for (const entry of this.hostStreams.values()) {
      activeHostWindowBytes = Math.max(activeHostWindowBytes, entry.sendCredits.currentWindowBytes);
    }
    return {
      open: this.isOpen,
      activeClientStreams: this.clientStreams.size,
      activeHostStreams: this.hostStreams.size,
      activeClientWindowBytes,
      activeHostWindowBytes,
      isolatedChannelOverflows: this.isolatedChannelOverflows,
      isolatedChannelResets: this.isolatedChannelResets,
      coalescedWriteBatches: this.coalescedWriteBatches,
      coalescedWriteRecords: this.coalescedWriteRecords,
    };
  }

  /** Register the Host-side HTTP handler for incoming multiplexed streams. */
  serve(handler: (request: Request) => Promise<Response> | Response): void {
    this.hostHandler = handler;
  }

  async close(error?: Error): Promise<void> {
    this.handleTransportClosed(error ?? new Error("Relay channel closed"));
    try {
      if (error) this.stream.abort(error);
      else await this.stream.close();
    } catch {
      // Stream already closed.
    }
  }

  private onStreamClose = (event: StreamCloseEvent) => {
    this.handleTransportClosed(event.error ?? new Error("Relay channel disconnected"));
  };

  private handleTransportClosed(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error;
    this.stream.removeEventListener("message", this.onMessage);
    this.stream.removeEventListener("close", this.onStreamClose);
    for (const pending of this.controlWrites.splice(0)) pending.reject(error);
    for (const queue of this.writes.values()) {
      for (const pending of queue) pending.reject(error);
    }
    this.writes.clear();
    for (const [, pending] of this.pendingPings) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingPings.clear();

    for (const entry of [...this.clientStreams.values()]) {
      this.failClientStream(entry, error, false);
    }
    for (const entry of [...this.hostStreams.values()]) {
      this.abortHostStream(entry, error, false);
    }
    this.onCloseCallback?.(error);
  }

  private sendFrame(
    streamId: number,
    type: number,
    payload?: Uint8Array,
    signal?: AbortSignal,
    tier?: MuxPriorityTier,
  ): Promise<void> {
    if (this.closed) return Promise.reject(this.closeError ?? new Error("Relay channel closed"));
    const wire = encodeMuxFrame(streamId, type, payload);
    const resolvedTier: MuxPriorityTier =
      tier ??
      (type === MUX_FRAME.credit || type === MUX_FRAME.reset || type === MUX_FRAME.ping || type === MUX_FRAME.pong
        ? 0
        : type === MUX_FRAME.head || type === MUX_FRAME.inline || wire.byteLength <= INTERACTIVE_FRAME_BYTES
          ? 1
          : 3);
    return new Promise<void>((resolve, reject) => {
      const pending: PendingWrite = { streamId, wire, tier: resolvedTier, signal, resolve, reject };
      if (resolvedTier === 0) {
        this.controlWrites.push(pending);
      } else {
        const queue = this.writes.get(streamId);
        if (queue) queue.push(pending);
        else this.writes.set(streamId, [pending]);
      }
      if (this.writing) return;
      this.writing = true;
      queueMicrotask(() => void this.flushWrites());
    });
  }

  private nextWrite(): PendingWrite | undefined {
    // Tier 0 (credit, reset, ping, pong) always preempts data queues to prevent deadlocks & slow liveness detection.
    if (this.controlWrites.length > 0) {
      return this.controlWrites.shift();
    }
    if (this.writes.size === 0) return;

    // 4-tier pre-encryption scheduler: P1 Interactive > P2 Media > P3 Bulk, with anti-starvation fairness burst.
    const yieldToBulk = this.highTierBurst >= MAX_INTERACTIVE_BURST;
    let bestEntry: [number, PendingWrite[]] | undefined;
    let bestTier = 4;
    let bulkEntry: [number, PendingWrite[]] | undefined;

    for (const entry of this.writes) {
      const head = entry[1][0];
      if (!head) continue;
      const small = head.wire.byteLength <= INTERACTIVE_FRAME_BYTES;
      const effectiveTier = small ? Math.min(head.tier, 1) : Math.max(head.tier, 2);
      if (effectiveTier >= 2 && !bulkEntry) bulkEntry = entry;
      if (effectiveTier < bestTier) {
        bestTier = effectiveTier;
        bestEntry = entry;
        if (bestTier <= 1 && !yieldToBulk) break;
      }
    }

    const selected = yieldToBulk && bulkEntry ? bulkEntry : bestEntry;
    if (!selected) return;
    const [id, queue] = selected;
    const pending = queue.shift();
    this.writes.delete(id);
    if (queue.length > 0) this.writes.set(id, queue);
    if (!pending) return;

    const chosenSmall = pending.wire.byteLength <= INTERACTIVE_FRAME_BYTES;
    const chosenTier = chosenSmall ? Math.min(pending.tier, 1) : Math.max(pending.tier, 2);
    this.highTierBurst = chosenTier <= 1 && this.writes.size > 0 ? this.highTierBurst + 1 : 0;
    return pending;
  }

  private requeueWrite(pending: PendingWrite): void {
    if (pending.tier === 0) {
      this.controlWrites.unshift(pending);
      return;
    }
    const queue = this.writes.get(pending.streamId);
    if (queue) queue.unshift(pending);
    else this.writes.set(pending.streamId, [pending]);
  }

  /**
   * Take a bounded batch of already scheduled mux records.  This is deliberately
   * performed after priority selection, so a control frame still preempts a
   * queued bulk frame and each stream keeps its existing fair-rotation rules.
   */
  private nextWriteBatch(first: PendingWrite): PendingWrite[] {
    if (first.wire.byteLength >= NOISE_WRITE_BATCH_BYTES || this.controlWrites.length > 0) return [first];
    const batch = [first];
    let bytes = first.wire.byteLength;
    while (bytes < NOISE_WRITE_BATCH_BYTES && this.controlWrites.length === 0) {
      // Keep the existing eight-record interactive burst bound even when the
      // records fit in one coalesced write. Otherwise batching could silently
      // turn the fairness budget into an unbounded byte-sized burst.
      if (this.highTierBurst >= MAX_INTERACTIVE_BURST && this.writes.size > 0) break;
      const next = this.nextWrite();
      if (!next) break;
      if (next.signal?.aborted) {
        next.reject(next.signal.reason);
        continue;
      }
      if (bytes + next.wire.byteLength > NOISE_WRITE_BATCH_BYTES) {
        this.requeueWrite(next);
        break;
      }
      batch.push(next);
      bytes += next.wire.byteLength;
    }
    return batch;
  }

  /** On-demand end-to-end ping through the Relay directly to the Host `RelayMux` (zero idle DO wakeups). */
  ping(timeoutMs = 3_000): Promise<number> {
    if (this.closed || this.stream.status !== "open") {
      return Promise.reject(this.closeError ?? new Error("Relay channel closed"));
    }
    const token = this.nextPingToken;
    this.nextPingToken = (this.nextPingToken + 1) >>> 0 || 1;
    const payload = new Uint8Array(4);
    new DataView(payload.buffer).setUint32(0, token, false);
    const sentAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(token);
        reject(new DOMException("Relay end-to-end ping timed out", "TimeoutError"));
      }, timeoutMs);
      unrefTimer(timer);
      this.pendingPings.set(token, { sentAt, resolve, reject, timer });
      void this.sendFrame(0, MUX_FRAME.ping, payload, undefined, 0).catch((err) => {
        const entry = this.pendingPings.get(token);
        if (!entry) return;
        this.pendingPings.delete(token);
        clearTimeout(entry.timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private hasConcurrentHigherPriorityPeers(streamId: number): boolean {
    if (this.controlWrites.length > 0) return true;
    for (const [id, entry] of this.clientStreams) {
      if (id !== streamId && entry.tier < 3) return true;
    }
    for (const [id, entry] of this.hostStreams) {
      if (id !== streamId && entry.tier < 3) return true;
    }
    return false;
  }

  private async flushWrites(): Promise<void> {
    try {
      while (true) {
        const first = this.nextWrite();
        if (!first) return;
        if (first.signal?.aborted) {
          first.reject(first.signal.reason);
          continue;
        }
        const batch = this.nextWriteBatch(first);
        if (batch.length > 1) {
          this.coalescedWriteBatches++;
          this.coalescedWriteRecords += batch.length;
        }
        const wire = (() => {
          if (batch.length === 1) return batch[0]?.wire ?? new Uint8Array(0);
          const combined = new Uint8Array(batch.reduce((total, pending) => total + pending.wire.byteLength, 0));
          let offset = 0;
          for (const pending of batch) {
            combined.set(pending.wire, offset);
            offset += pending.wire.byteLength;
          }
          return combined;
        })();
        try {
          if (!this.isOpen) throw this.closeError ?? new Error("Relay channel closed");
          this.onActivity?.();
          if (!this.stream.send(wire)) {
            // Drain belongs to the shared transport. A cancelled stream
            // cannot release backpressure on behalf of its siblings.
            await this.stream.onDrain();
            this.onActivity?.();
          }
          for (const pending of batch) pending.resolve();
        } catch (error) {
          for (const pending of batch) pending.reject(error);
        }
      }
    } finally {
      this.writing = false;
    }
  }

  private sendResetBestEffort(streamId: number, reason?: string): void {
    if (this.closed || this.stream.status !== "open") return;
    const payload = reason ? encoder.encode(reason.slice(0, 256)) : undefined;
    void this.sendFrame(streamId, MUX_FRAME.reset, payload).catch(() => {});
  }

  private sendCreditBestEffort(streamId: number, bytes: number, withRate = false): void {
    if (this.closed || this.stream.status !== "open") return;
    const payload = encodeCredit(bytes, withRate ? this.received.rate : undefined);
    void this.sendFrame(streamId, MUX_FRAME.credit, payload).catch(() => {});
  }

  private onMessage = (event: StreamMessageEvent) => {
    if (this.closed) return;
    const incoming = event.data.subarray();
    if (incoming.byteLength === 0) return;
    this.onActivity?.();

    let buf: Uint8Array;
    if (this.rxBuf.byteLength === 0) {
      buf = incoming;
    } else {
      const merged = new Uint8Array(this.rxBuf.byteLength + incoming.byteLength);
      merged.set(this.rxBuf, 0);
      merged.set(incoming, this.rxBuf.byteLength);
      buf = merged;
    }

    let offset = 0;
    try {
      while (!this.closed && buf.byteLength - offset >= MUX_HEADER_BYTES) {
        const view = new DataView(buf.buffer, buf.byteOffset + offset, MUX_HEADER_BYTES);
        const streamId = view.getUint32(0, false);
        const type = view.getUint8(4);
        const length = view.getUint32(5, false);
        if (length > MAX_MUX_PAYLOAD_BYTES) {
          throw new Error("Invalid Relay HTTP frame length");
        }
        if (buf.byteLength - offset < MUX_HEADER_BYTES + length) {
          break;
        }
        const payload = buf.slice(offset + MUX_HEADER_BYTES, offset + MUX_HEADER_BYTES + length);
        offset += MUX_HEADER_BYTES + length;
        this.dispatchFrame(streamId, type, payload);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      void this.close(error);
      return;
    }

    if (offset >= buf.byteLength) {
      this.rxBuf = new Uint8Array(0);
    } else if (offset > 0 || this.rxBuf.byteLength === 0) {
      this.rxBuf = buf.slice(offset);
    } else {
      this.rxBuf = buf.slice();
    }
  };

  private dispatchFrame(streamId: number, type: number, payload: Uint8Array<ArrayBuffer>): void {
    if (streamId === 0) {
      if (type === MUX_FRAME.ping && payload.byteLength <= 16) {
        void this.sendFrame(0, MUX_FRAME.pong, payload, undefined, 0).catch(() => {});
      } else if (type === MUX_FRAME.pong && payload.byteLength === 4) {
        const token = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, false);
        const pending = this.pendingPings.get(token);
        if (pending) {
          this.pendingPings.delete(token);
          clearTimeout(pending.timer);
          const now = typeof performance !== "undefined" ? performance.now() : Date.now();
          pending.resolve(Math.max(0, Math.round(now - pending.sentAt)));
        }
      }
      return;
    }
    const clientEntry = this.clientStreams.get(streamId);
    if (clientEntry) {
      this.handleClientFrame(clientEntry, type, payload);
      return;
    }
    const hostEntry = this.hostStreams.get(streamId);
    if (hostEntry) {
      this.handleHostFrame(hostEntry, type, payload);
      return;
    }
    if (this.hostHandler && (type === MUX_FRAME.head || type === MUX_FRAME.inline)) {
      this.startHostStream(streamId, type, payload);
      return;
    }
    // Late frames for an already-closed/reset stream are safely ignored.
  }

  // ── Client Side ──────────────────────────────────────────────────────────────

  /** Registers a pre-sent 0-RTT Noise IK request so its response resolves cleanly when it arrives right after Message 2. */
  attachEarlyRequest(prepared: PreparedEarlyMuxRequest): Promise<Response> {
    if (this.closed || this.stream.status !== "open") {
      return Promise.reject(this.closeError ?? new Error("Relay channel closed"));
    }
    if (prepared.signal.aborted) return Promise.reject(prepared.signal.reason);
    if (prepared.streamId >= this.nextClientStreamId) {
      this.nextClientStreamId = (prepared.streamId + 2) >>> 0 || 1;
    }
    const controller = new AbortController();
    let resolveHead!: (res: Response) => void;
    let rejectHead!: (err: Error) => void;
    const responsePromise = new Promise<Response>((resolve, reject) => {
      resolveHead = resolve;
      rejectHead = reject;
    });
    const onCallerAbort = () => {
      const reason =
        prepared.signal.reason instanceof Error ? prepared.signal.reason : new Error("Relay HTTP channel aborted");
      this.failClientStream(entry, reason, true);
    };
    const activity = createStreamActivityTimer(this.ioTimeoutMs, () => {
      this.onStreamTimeout?.();
      this.failClientStream(entry, new DOMException("Relay HTTP channel timed out", "TimeoutError"), true);
    });
    if (prepared.isLongOp) activity.clear();
    const entry: ClientStreamEntry = {
      streamId: prepared.streamId,
      method: prepared.method,
      tier: 1,
      controller,
      activity,
      sendCredits: new StreamCreditGate(BODY_WINDOW_BYTES, this.maxStreamBufferBytes),
      bodyQueue: null,
      headResolved: false,
      resolveHead,
      rejectHead,
      cleanupListeners: () => {
        prepared.signal.removeEventListener("abort", onCallerAbort);
      },
    };
    this.clientStreams.set(prepared.streamId, entry);
    prepared.signal.addEventListener("abort", onCallerAbort, { once: true });
    return responsePromise;
  }

  request(req: Request, onAdmitted?: () => void): Promise<Response> {
    if (this.closed || this.stream.status !== "open") {
      return Promise.reject(this.closeError ?? new Error("Relay channel closed"));
    }
    if (req.signal.aborted) return Promise.reject(req.signal.reason);
    if (this.clientStreams.size >= MAX_CONCURRENT_STREAMS) {
      return Promise.reject(new Error("Too many concurrent Relay streams"));
    }

    const url = new URL(req.url);
    const path = url.pathname + url.search;
    requestUrl(path);

    const streamId = this.nextClientStreamId;
    this.nextClientStreamId = (this.nextClientStreamId + 2) >>> 0 || 1;

    const controller = new AbortController();
    let resolveHead!: (res: Response) => void;
    let rejectHead!: (err: Error) => void;
    const responsePromise = new Promise<Response>((resolve, reject) => {
      resolveHead = resolve;
      rejectHead = reject;
    });

    const onCallerAbort = () => {
      const reason = req.signal.reason instanceof Error ? req.signal.reason : new Error("Relay HTTP channel aborted");
      this.failClientStream(entry, reason, true);
    };

    const activity = createStreamActivityTimer(this.ioTimeoutMs, () => {
      this.onStreamTimeout?.();
      this.failClientStream(entry, new DOMException("Relay HTTP channel timed out", "TimeoutError"), true);
    });

    const upload = this.adaptiveUploads && req.body !== null && isUpload(req.method, path, req.headers);
    if (upload) this.uploads ??= new TransferGroup(this.received, { pacer: this.uploadPacer });
    const group = upload ? this.uploads : undefined;
    const streamTier = upload ? 3 : classifyPathTier(path, req.headers);
    const sharedDownload = this.adaptiveDownloads && req.body === null && isDownload(req.method, path);
    const largeDownload = sharedDownload && !Array.from(this.clientStreams.values()).some((s) => s.largeDownload);
    const entry: ClientStreamEntry = {
      streamId,
      largeDownload,
      sharedDownload,
      method: req.method.toUpperCase(),
      tier: streamTier,
      ...(upload ? { uploadStop: new AbortController(), requestSmallCredits: this.peerUploadCredits } : {}),
      ...(this.uploadPacer && !upload && !sharedDownload && !this.uploads?.active
        ? { controlAt: performance.now() }
        : {}),
      controller,
      activity,
      sendCredits: new StreamCreditGate(group?.initialWindow() ?? BODY_WINDOW_BYTES, this.maxStreamBufferBytes, group),
      bodyQueue: null,
      headResolved: false,
      resolveHead,
      rejectHead,
      cleanupListeners: () => {
        req.signal.removeEventListener("abort", onCallerAbort);
      },
    };

    this.clientStreams.set(streamId, entry);
    req.signal.addEventListener("abort", onCallerAbort, { once: true });

    const isLongOp = req.headers.get("x-ramulus-long-op") === "1";
    const wireHeaders = [...safeHeaders(req.headers)].filter(([name]) => name.toLowerCase() !== "x-ramulus-long-op");
    const acceptEnc = preferredAcceptEncoding();
    if (acceptEnc && !wireHeaders.some(([name]) => name.toLowerCase() === "accept-encoding")) {
      wireHeaders.push(["accept-encoding", acceptEnc]);
    }

    void this.writeClientRequest(entry, req, path, wireHeaders, onAdmitted)
      .then(() => {
        // Long-running Host operations (e.g. git clone) are bounded by the caller's AbortSignal
        // and the outer Relay WebSocket keepalive rather than the 45s header-wait inactivity timer.
        if (isLongOp && !entry.headResolved && !entry.controller.signal.aborted) {
          entry.activity.clear();
        }
      })
      .catch((err) => {
        // If Host already replied early (e.g. 401/413) while upload was still in flight, let the caller read the response.
        if (entry.headResolved) return;
        const error = err instanceof Error ? err : new Error(String(err));
        this.failClientStream(entry, error, true);
      });

    return responsePromise;
  }

  private async writeClientRequest(
    entry: ClientStreamEntry,
    req: Request,
    path: string,
    wireHeaders: [string, string][],
    onAdmitted?: () => void,
  ): Promise<void> {
    // A terminal error response can arrive while the source is still
    // waiting for its next chunk. Cancel only that outgoing body.
    const signal = entry.uploadStop
      ? AbortSignal.any([entry.uploadStop.signal, entry.controller.signal])
      : entry.controller.signal;
    if (req.body === null) {
      if (
        entry.sharedDownload &&
        !this.senderPaces &&
        !req.headers.has("range") &&
        !req.headers.has("if-none-match") &&
        !new URL(req.url).searchParams.has("variant")
      ) {
        this.receiveCredits ??= new LegacyDownloadCredits();
        entry.waitingForAdmission = true;
        const waiting = this.receiveCredits.before(entry.streamId);
        if (waiting) {
          await waiting;
          signal.throwIfAborted();
          onAdmitted?.();
        }
        // Avoid mixing an older per-file adaptive window with client-side
        // pacing. Let concurrent requests from this turn join first.
        if (entry.largeDownload && !this.senderPaces) {
          await Promise.resolve();
          signal.throwIfAborted();
          if (this.receiveCredits.competing) entry.largeDownload = false;
        }
        entry.waitingForAdmission = false;
        entry.requestedAt = performance.now();
      }
      entry.activity.touch();
      await this.sendFrame(
        entry.streamId,
        MUX_FRAME.head,
        encoder.encode(
          JSON.stringify({
            method: req.method,
            path,
            headers: wireHeaders,
            fin: true,
            ...(entry.sharedDownload
              ? {
                  responseCredit: SMALL_CREDIT_BYTES,
                  rateCredit: true,
                  ...(this.uploadPacer && this.uploadPacer.idleRtt <= 1000
                    ? { idleRttMs: Math.max(1, Math.round(this.uploadPacer.idleRtt)) }
                    : {}),
                }
              : {}),
            ...(entry.largeDownload ? { responseWindow: DOWNLOAD_WINDOW_BYTES } : {}),
          }),
        ),
        signal,
      );
      return;
    }

    const reader = req.body.getReader();
    const cancelReader = () => void reader.cancel(signal.reason).catch(() => {});
    signal.addEventListener("abort", cancelReader, { once: true });
    type ChunkRead = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>;
    let pendingRead: Promise<ChunkRead> | null = null;
    let transferred = 0;
    const startBody = () => {
      entry.activity.touch();
      const head = {
        method: req.method,
        path,
        headers: wireHeaders,
        ...(entry.uploadStop ? { rateCredit: true } : {}),
        ...(entry.requestSmallCredits ? { requestCredit: SMALL_CREDIT_BYTES } : {}),
      };
      return this.sendFrame(entry.streamId, MUX_FRAME.head, encoder.encode(JSON.stringify(head)), signal, 1);
    };
    const isDuplex = path.includes("/stream-duplex") || req.headers.get("x-ramulus-duplex") === "1";
    const reqContentLen = Number(req.headers.get("content-length") ?? "");
    const tooLargeForInline = Number.isFinite(reqContentLen) && reqContentLen > INLINE_MAX_BODY_BYTES;
    try {
      if (isDuplex || tooLargeForInline) {
        await startBody();
      } else {
        // Opportunistic inline pack: if the entire request body is available immediately and <= 54 KiB,
        // send HEAD + body + FIN in 1 single WS/Noise frame (saves 2 frames on every small POST/PUT!).
        const firstRead = reader.read();
        const firstRace = await raceWithTick(firstRead, INLINE_PEEK_DELAY_MS);
        if (firstRace.ready) {
          if (firstRace.value.done) {
            entry.activity.touch();
            await this.sendFrame(
              entry.streamId,
              MUX_FRAME.head,
              encoder.encode(JSON.stringify({ method: req.method, path, headers: wireHeaders, fin: true })),
              signal,
              1,
            );
            return;
          }
          const firstChunk = firstRace.value.value;
          if (firstChunk && firstChunk.byteLength <= INLINE_MAX_BODY_BYTES) {
            const secondRead = reader.read();
            const secondRace = await raceWithTick(secondRead, INLINE_PEEK_DELAY_MS);
            if (secondRace.ready && secondRace.value.done) {
              const inline = encodeInlinePayload({ method: req.method, path, headers: wireHeaders }, firstChunk);
              if (inline) {
                entry.activity.touch();
                const inlineTier: MuxPriorityTier =
                  inline.byteLength <= INTERACTIVE_FRAME_BYTES ? 1 : entry.tier === 1 ? 2 : 3;
                await this.sendFrame(entry.streamId, MUX_FRAME.inline, inline, signal, inlineTier);
                return;
              }
            }
            // Streaming / multi-chunk upload: send HEAD, then firstChunk, then continue from secondRead.
            await startBody();
            transferred += firstChunk.byteLength;
            if (transferred > MAX_REQUEST_BYTES) throw new Error("Relay HTTP request exceeds its body limit");
            await this.writeDataChunk(
              entry.streamId,
              entry.sendCredits,
              entry.activity,
              firstChunk,
              signal,
              entry.tier,
            );
            pendingRead = secondRace.ready ? Promise.resolve(secondRace.value) : secondRead;
          } else {
            await startBody();
            if (firstChunk && firstChunk.byteLength > 0) {
              transferred += firstChunk.byteLength;
              if (transferred > MAX_REQUEST_BYTES) throw new Error("Relay HTTP request exceeds its body limit");
              await this.writeDataChunk(
                entry.streamId,
                entry.sendCredits,
                entry.activity,
                firstChunk,
                signal,
                entry.tier,
              );
            }
          }
        } else {
          // Slow streaming body (e.g. drip upload): emit HEAD immediately and keep pending firstRead!
          await startBody();
          pendingRead = firstRead;
        }
      }

      while (true) {
        signal.throwIfAborted();
        const next = pendingRead ? await pendingRead : await reader.read();
        pendingRead = null;
        if (next.done) break;
        const value = next.value;
        if (!value || value.byteLength === 0) continue;
        transferred += value.byteLength;
        if (transferred > MAX_REQUEST_BYTES) throw new Error("Relay HTTP request exceeds its body limit");
        await this.writeDataChunk(entry.streamId, entry.sendCredits, entry.activity, value, signal, entry.tier);
      }
      signal.throwIfAborted();
      entry.activity.touch();
      await this.sendFrame(entry.streamId, MUX_FRAME.end, undefined, signal, entry.tier);
      if (entry.uploadStop) entry.sendCredits.uploadSent();
    } finally {
      signal.removeEventListener("abort", cancelReader);
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  private async writeDataChunk(
    streamId: number,
    credits: StreamCreditGate,
    activity: ActivityTimer,
    chunk: Uint8Array,
    signal: AbortSignal,
    tier: MuxPriorityTier = 3,
  ): Promise<void> {
    // Paced uploads can yield after a larger record while keeping the
    // server's normal credit batch within three full upload records.
    const competing = tier === 3 && this.hasConcurrentHigherPriorityPeers(streamId);
    let maxSlice = MAX_MUX_PAYLOAD_BYTES;
    if (competing) {
      if (this.clientStreams.get(streamId)?.uploadStop) maxSlice = UPLOAD_CONCURRENT_SLICE_BYTES;
      // Four records make one ordinary grant. A 64 KiB file chunk then
      // fits two records without increasing the credit frequency.
      else if (this.hostStreams.get(streamId)?.ordinaryDownloadCredits) maxSlice = CREDIT_THRESHOLD_BYTES / 4;
      else maxSlice = BULK_CONCURRENT_SLICE_BYTES;
    }
    for (let offset = 0; offset < chunk.byteLength; offset += maxSlice) {
      signal.throwIfAborted();
      const slice = chunk.subarray(offset, offset + maxSlice);
      await credits.waitForWindow(slice.byteLength, signal);
      credits.addInFlight(slice.byteLength);
      activity.touch();
      await this.sendFrame(streamId, MUX_FRAME.data, slice, signal, tier);
    }
  }

  private handleClientFrame(entry: ClientStreamEntry, type: number, payload: Uint8Array<ArrayBuffer>): void {
    entry.activity.touch();

    if (type === MUX_FRAME.credit) {
      const grant = decodeCredit(payload, !!entry.uploadStop);
      if (!grant) {
        this.failClientStream(entry, new Error("Invalid Relay HTTP acknowledgement"), true);
        return;
      }

      try {
        // A previously advertised Host can still decline an individual
        // request (e.g. a plan change). Keep the legacy floor until a
        // validated grant confirms the smaller threshold on this stream.
        entry.sendCredits.grantCredit(grant.bytes, entry.requestSmallCredits, grant.rate);
      } catch (err) {
        this.failClientStream(entry, err instanceof Error ? err : new Error(String(err)), true);
      }
      return;
    }

    if (type === MUX_FRAME.reset) {
      const msg = decodeResetReason(payload, "Relay stream reset by Host");
      this.failClientStream(entry, new Error(msg), false);
      return;
    }

    if (!entry.headResolved) {
      if (type !== MUX_FRAME.head && type !== MUX_FRAME.inline) {
        this.failClientStream(entry, new Error("Expected Relay HTTP header"), true);
        return;
      }
      let head: Record<string, unknown>;
      let inlineBody: Uint8Array<ArrayBuffer> | null = null;
      try {
        if (type === MUX_FRAME.inline) {
          const decoded = decodeInlinePayload(payload);
          head = decoded.head;
          inlineBody = decoded.body;
        } else {
          head = parseJsonHeader(payload);
        }
      } catch (err) {
        this.failClientStream(entry, err instanceof Error ? err : new Error(String(err)), true);
        return;
      }

      const { status, statusText, headers, fin } = head;
      if (
        typeof status !== "number" ||
        !Number.isInteger(status) ||
        status < 200 ||
        status > 599 ||
        typeof statusText !== "string"
      ) {
        this.failClientStream(entry, new Error("Invalid Relay HTTP response"), true);
        return;
      }
      let responseHeaders: Headers;
      try {
        responseHeaders = decodeHeaders(headers);
      } catch (err) {
        this.failClientStream(entry, err instanceof Error ? err : new Error(String(err)), true);
        return;
      }

      if (entry.controlAt !== undefined && !this.uploads?.active && status >= 200 && status < 300)
        this.uploadPacer?.sample(performance.now() - entry.controlAt);
      if (head.uploadCredit === SMALL_CREDIT_BYTES) this.peerUploadCredits = true;
      if (
        head.sharedDownloads === true ||
        head.responseCredit === SMALL_CREDIT_BYTES ||
        head.responseCredit === CREDIT_THRESHOLD_BYTES
      ) {
        this.senderPaces = true;
        this.receiveCredits?.allowAll();
      }
      entry.headResolved = true;
      if (status >= 400) entry.uploadStop?.abort(new Error("Relay upload rejected"));
      const bodyless = entry.method === "HEAD" || status === 204 || status === 205 || status === 304;
      const encoding = responseHeaders.get("content-encoding")?.trim().toLowerCase();
      const decompressKind: "gzip" | "br" | "deflate-raw" | null =
        encoding === "gzip" || encoding === "x-gzip"
          ? "gzip"
          : encoding === "br" && canDecompressBrotli()
            ? "br"
            : encoding === "deflate-raw"
              ? "deflate-raw"
              : null;

      if (bodyless) {
        if (inlineBody && inlineBody.byteLength > 0) {
          this.failClientStream(entry, new Error("Unexpected Relay HTTP response body"), true);
          return;
        }
        this.completeClientStream(entry);
        entry.resolveHead(new Response(null, { status, statusText, headers: responseHeaders }));
        return;
      }

      if (type === MUX_FRAME.inline || fin === true) {
        const bytes = inlineBody ?? new Uint8Array(0);
        this.completeClientStream(entry);
        if (decompressKind) {
          responseHeaders.delete("content-encoding");
          responseHeaders.delete("content-length");
          const raw = new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(controller) {
              if (bytes.byteLength > 0) controller.enqueue(bytes);
              controller.close();
            },
          });
          void decompressBodyStream(raw, decompressKind).then(
            (decompressed) =>
              entry.resolveHead(new Response(decompressed, { status, statusText, headers: responseHeaders })),
            (err) => entry.rejectHead(err instanceof Error ? err : new Error(String(err))),
          );
          return;
        }
        entry.resolveHead(
          new Response(bytes.byteLength > 0 ? bytes : null, { status, statusText, headers: responseHeaders }),
        );
        return;
      }

      // Streaming response body
      if (isLongLivedStreamResponse(responseHeaders)) {
        // Long-lived streams use application watchdogs and the Relay socket's keepalive.
        entry.activity.clear();
      }
      if (decompressKind) {
        responseHeaders.delete("content-encoding");
        responseHeaders.delete("content-length");
      }

      entry.reportRate = !!entry.sharedDownload && head.rateCredit === true;
      const sendCredit = (grant: number) =>
        this.sendCreditBestEffort(entry.streamId, grant, entry.reportRate && this.uploads?.active);
      const bytes = Number(responseHeaders.get("content-length"));
      if (
        entry.sharedDownload &&
        entry.requestedAt !== undefined &&
        head.responseCredit === undefined &&
        status === 200 &&
        Number.isSafeInteger(bytes) &&
        bytes >= 1024 * 1024 &&
        !responseHeaders.has("content-encoding") &&
        !decompressKind &&
        !isLongLivedStreamResponse(responseHeaders)
      ) {
        this.receiveCredits ??= new LegacyDownloadCredits();
        entry.downloadConsumer = this.receiveCredits.open(bytes, performance.now() - entry.requestedAt, sendCredit);
      }
      if (entry.requestedAt !== undefined && !entry.downloadConsumer) this.receiveCredits?.allowAll();
      this.receiveCredits?.release(entry.streamId);
      const queue = new AsyncChunkQueue(
        entry.downloadConsumer?.consumed ?? sendCredit,
        () => entry.activity.touch(),
        entry.largeDownload ? DOWNLOAD_WINDOW_BYTES : this.maxStreamBufferBytes,
        entry.sharedDownload && head.responseCredit === SMALL_CREDIT_BYTES
          ? SMALL_CREDIT_BYTES
          : CREDIT_THRESHOLD_BYTES,
      );
      entry.bodyQueue = queue;

      const rawStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
        pull: async (streamController) => {
          try {
            const next = await queue.pull(entry.controller.signal);
            if (next) {
              streamController.enqueue(next);
            } else {
              streamController.close();
              this.completeClientStream(entry);
            }
          } catch (err) {
            streamController.error(err);
            this.failClientStream(entry, err instanceof Error ? err : new Error(String(err)), false);
          }
        },
        cancel: () => {
          this.failClientStream(entry, new Error("Relay response stream cancelled"), true);
        },
      });

      if (decompressKind) {
        void decompressBodyStream(rawStream, decompressKind).then(
          (decompressed) =>
            entry.resolveHead(new Response(decompressed, { status, statusText, headers: responseHeaders })),
          (err) => {
            this.failClientStream(entry, err instanceof Error ? err : new Error(String(err)), true);
          },
        );
      } else {
        entry.resolveHead(new Response(rawStream, { status, statusText, headers: responseHeaders }));
      }
      return;
    }

    if (type === MUX_FRAME.data && payload.byteLength > 0) {
      const overflowErr = new RelayChannelOverflowError(entry.streamId);
      if (entry.reportRate) this.received.record(payload.byteLength);
      entry.downloadConsumer?.received(payload.byteLength);
      if (!entry.bodyQueue?.pushData(payload, overflowErr)) {
        this.isolatedChannelOverflows += 1;
        this.failClientStream(entry, overflowErr, true);
      }
      return;
    }

    if (type === MUX_FRAME.end && payload.byteLength === 0) {
      entry.bodyQueue?.pushEnd();
      // Wire EOF received cleanly: release the clientStreams slot immediately so callers dropping an
      // unread Response body never leak a stream entry or trigger spurious timeout resets!
      this.completeClientStream(entry);
      return;
    }

    this.failClientStream(entry, new Error("Invalid Relay HTTP body frame"), true);
  }

  private completeClientStream(entry: ClientStreamEntry): void {
    if (!this.clientStreams.delete(entry.streamId)) return;
    if (entry.requestedAt !== undefined && !entry.downloadConsumer) this.receiveCredits?.allowAll();
    entry.downloadConsumer?.close();
    this.receiveCredits?.release(entry.streamId);
    entry.activity.clear();
    entry.cleanupListeners();
    entry.uploadStop?.abort(new Error("Relay upload response completed"));
    entry.sendCredits.close(new Error("Relay stream finished"));
    if (!this.closed && this.clientStreams.size === 0) this.onClientIdle?.();
  }

  private failClientStream(entry: ClientStreamEntry, error: Error, notifyPeer: boolean): void {
    const removed = this.clientStreams.delete(entry.streamId);
    entry.downloadConsumer?.close();
    this.receiveCredits?.release(entry.streamId);
    entry.activity.clear();
    entry.cleanupListeners();
    entry.sendCredits.close(error);
    entry.bodyQueue?.fail(error);
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(error);
    }
    if (!entry.headResolved) {
      entry.headResolved = true;
      entry.rejectHead(error);
    }
    if (notifyPeer && removed && !entry.waitingForAdmission) {
      this.isolatedChannelResets += 1;
      this.sendResetBestEffort(entry.streamId, error.message);
    }
    if (removed && !this.closed && this.clientStreams.size === 0) this.onClientIdle?.();
  }

  // ── Host Side ────────────────────────────────────────────────────────────────

  // Include negotiated GETs whose handlers are still opening files.
  // Otherwise a burst of ordinary upload grants can inflate the first
  // window before the peer sees any rate feedback.
  private negotiatedDownloads() {
    if (!this.downloads) return 0;
    let count = 0;
    for (const stream of this.hostStreams.values()) if (stream.acceptRate) count++;
    return count;
  }

  private smallUploadCreditsAllowed() {
    try {
      return this.allowSmallUploadCredits?.() === true;
    } catch {
      return false;
    }
  }

  private startHostStream(streamId: number, type: number, payload: Uint8Array<ArrayBuffer>): void {
    if (this.closed || !this.hostHandler) return;
    if (this.hostStreams.size >= MAX_CONCURRENT_STREAMS) {
      this.sendResetBestEffort(streamId, "Too many concurrent Relay streams");
      return;
    }

    let head: Record<string, unknown>;
    let inlineBody: Uint8Array<ArrayBuffer> | null = null;
    try {
      if (type === MUX_FRAME.inline) {
        const decoded = decodeInlinePayload(payload);
        head = decoded.head;
        inlineBody = decoded.body;
      } else {
        head = parseJsonHeader(payload);
      }
    } catch (err) {
      this.sendResetBestEffort(streamId, err instanceof Error ? err.message : "Invalid Relay request");
      return;
    }

    const { method, path, headers, fin } = head;
    if (typeof method !== "string" || typeof path !== "string") {
      this.sendResetBestEffort(streamId, "Invalid Relay HTTP request");
      return;
    }
    let url: URL;
    let reqHeaders: Headers;
    try {
      url = requestUrl(path);
      reqHeaders = decodeHeaders(headers);
    } catch (err) {
      this.sendResetBestEffort(streamId, err instanceof Error ? err.message : "Invalid Relay HTTP request");
      return;
    }

    const controller = new AbortController();
    const activity = createStreamActivityTimer(this.ioTimeoutMs, () => {
      this.abortHostStream(entry, new DOMException("Relay HTTP channel timed out", "TimeoutError"), true);
    });

    const needsBody = type === MUX_FRAME.head && fin !== true;
    const upload = needsBody && isUpload(method, path, reqHeaders);
    const smallUpload = upload && head.requestCredit === SMALL_CREDIT_BYTES && this.smallUploadCreditsAllowed();
    const reportUpload = upload && this.adaptiveDownloads && head.rateCredit === true;
    const reqBodyQueue = needsBody
      ? new AsyncChunkQueue(
          (grant) =>
            this.sendCreditBestEffort(
              streamId,
              grant,
              reportUpload && (this.downloads?.active || this.negotiatedDownloads() > 0),
            ),
          () => activity.touch(),
          this.maxStreamBufferBytes,
          smallUpload ? SMALL_CREDIT_BYTES : CREDIT_THRESHOLD_BYTES,
        )
      : null;

    const eligible = this.adaptiveDownloads && type === MUX_FRAME.head && fin === true && isDownload(method, path);
    const sharedDownload = eligible && head.responseCredit === SMALL_CREDIT_BYTES;
    const largeDownload =
      eligible &&
      head.responseWindow === DOWNLOAD_WINDOW_BYTES &&
      !Array.from(this.hostStreams.values()).some((s) => s.largeDownload);
    // A Host can pace existing clients using their ordinary 128 KiB
    // grants. A larger receive ceiling or smaller credit batch needs a
    // separate, explicit offer from that particular request.
    if (eligible)
      this.downloads ??= new TransferGroup(this.received, { openingDownloads: () => this.negotiatedDownloads() });
    const group = eligible ? this.downloads : undefined;
    if (head.rateCredit === true) group?.setReference(head.idleRttMs);
    const entry: HostStreamEntry = {
      streamId,
      largeDownload,
      sharedDownload,
      reportRate: reportUpload,
      legacyUpload: upload && !reportUpload,
      acceptRate: eligible && head.rateCredit === true,
      tier: classifyPathTier(url.pathname + url.search, reqHeaders),
      controller,
      activity,
      sendCredits: new StreamCreditGate(
        group?.initialWindow() ?? BODY_WINDOW_BYTES,
        largeDownload ? DOWNLOAD_WINDOW_BYTES : this.maxStreamBufferBytes,
        group,
      ),
      reqBodyQueue,
      reqBodyClosed: !needsBody,
      task: null,
    };
    this.hostStreams.set(streamId, entry);

    const handler = this.hostHandler;
    entry.task = this.runHostStream(entry, handler, method, url, reqHeaders, inlineBody)
      .catch((err) => {
        const error = err instanceof Error ? err : new Error(String(err));
        this.abortHostStream(entry, error, true);
      })
      .finally(() => {
        this.cleanupHostStream(entry);
      });
  }

  private handleHostFrame(entry: HostStreamEntry, type: number, payload: Uint8Array<ArrayBuffer>): void {
    entry.activity.touch();

    if (type === MUX_FRAME.credit) {
      const grant = decodeCredit(payload, entry.acceptRate === true);
      if (!grant) {
        this.abortHostStream(entry, new Error("Invalid Relay HTTP acknowledgement"), true);
        return;
      }

      try {
        entry.sendCredits.grantCredit(grant.bytes, false, grant.rate);
      } catch (err) {
        this.abortHostStream(entry, err instanceof Error ? err : new Error(String(err)), true);
      }
      return;
    }

    if (type === MUX_FRAME.reset) {
      const msg = decodeResetReason(payload, "Relay stream cancelled by client");
      this.abortHostStream(entry, new Error(msg), false);
      return;
    }

    if (type === MUX_FRAME.data && payload.byteLength > 0) {
      if (entry.reqBodyClosed) return;
      // A long propagation delay can also bunch credits. Require recent
      // evidence of a slow reverse transfer before limiting legacy traffic.
      if (entry.reportRate || (entry.legacyUpload && this.downloads?.active)) {
        this.received.record(payload.byteLength);
        if (entry.legacyUpload && this.received.rate > 0 && this.received.rate <= 4096) this.downloads?.legacyUpload();
      }
      const overflowErr = new RelayChannelOverflowError(entry.streamId);
      if (!entry.reqBodyQueue || !entry.reqBodyQueue.pushData(payload, overflowErr)) {
        this.isolatedChannelOverflows += 1;
        this.abortHostStream(entry, overflowErr, true);
      }
      return;
    }

    if (type === MUX_FRAME.end && payload.byteLength === 0) {
      if (entry.reqBodyClosed) return;
      entry.reqBodyQueue?.pushEnd();
      return;
    }

    this.abortHostStream(entry, new Error("Invalid Relay HTTP body frame"), true);
  }

  private async runHostStream(
    entry: HostStreamEntry,
    handler: (request: Request) => Promise<Response> | Response,
    method: string,
    url: URL,
    reqHeaders: Headers,
    inlineBody: Uint8Array<ArrayBuffer> | null,
  ): Promise<void> {
    const signal = entry.controller.signal;
    const upperMethod = method.toUpperCase();
    const allowsBody = upperMethod !== "GET" && upperMethod !== "HEAD";
    let body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array<ArrayBuffer>> | null = null;
    let streamingReqBody = false;

    if (inlineBody !== null) {
      entry.reqBodyClosed = true;
      body = allowsBody && inlineBody.byteLength > 0 ? inlineBody : null;
    } else if (entry.reqBodyQueue) {
      if (!allowsBody) {
        entry.reqBodyClosed = true;
        entry.reqBodyQueue.fail(new Error("Request method cannot have a body"));
      } else {
        const reqQueue = entry.reqBodyQueue;
        let total = 0;
        streamingReqBody = true;
        body = new ReadableStream<Uint8Array<ArrayBuffer>>({
          pull: async (streamController) => {
            try {
              signal.throwIfAborted();
              const chunk = await reqQueue.pull(signal);
              if (!chunk) {
                entry.reqBodyClosed = true;
                // Request body fully received: pause inactivity timer while application computes its response.
                entry.activity.clear();
                streamController.close();
                return;
              }
              total += chunk.byteLength;
              if (total > MAX_REQUEST_BYTES) {
                entry.reqBodyClosed = true;
                throw new Error("Relay HTTP request exceeds its body limit");
              }
              streamController.enqueue(chunk);
            } catch (err) {
              entry.reqBodyClosed = true;
              streamController.error(err);
            }
          },
          cancel: () => {
            entry.reqBodyClosed = true;
            entry.activity.clear();
            reqQueue.fail(new Error("Relay request body cancelled"));
          },
        });
      }
    }

    signal.throwIfAborted();
    if (!streamingReqBody) {
      // Pause Host-side inactivity timer while application handler computes its response
      // (client owns request timeout / cancellation; prevents false timeout on slow LLM/tool calls).
      entry.activity.clear();
    }

    const requestInit: RequestInit & { duplex?: "half" } = {
      method: upperMethod,
      headers: reqHeaders,
      signal,
      body,
      ...(streamingReqBody ? { duplex: "half" } : {}),
    };
    const request = new Request(url, requestInit);
    const response = await waitForResponse(handler(request), signal);
    // Only discard an unread request body if the handler neither consumed it nor piped it straight into the response.
    if (!request.bodyUsed && response.body !== request.body) {
      entry.reqBodyClosed = true;
      entry.activity.clear();
      entry.reqBodyQueue?.fail(new Error("Relay request body ignored"));
    }
    signal.throwIfAborted();

    const wireHeaders = [...safeHeaders(response.headers)];
    // Keep the usual grant frequency on metered and unknown routes.
    const smallCredits = entry.sharedDownload && response.headers.get("x-ramulus-relay-metered") === "0";
    if (smallCredits) entry.sendCredits.allowSmallCredits();
    else if (entry.sharedDownload) entry.ordinaryDownloadCredits = true;
    const baseHead = {
      ...(this.allowSmallUploadCredits && url.pathname === "/api/host/identity"
        ? { uploadCredit: SMALL_CREDIT_BYTES }
        : {}),
      ...(this.adaptiveDownloads && url.pathname === "/api/host/identity" ? { sharedDownloads: true } : {}),
      ...(entry.acceptRate ? { rateCredit: true } : {}),
      ...(entry.sharedDownload ? { responseCredit: smallCredits ? SMALL_CREDIT_BYTES : CREDIT_THRESHOLD_BYTES } : {}),
      status: response.status,
      statusText: response.statusText,
      headers: wireHeaders,
    };

    if (response.body === null) {
      await this.sendFrame(
        entry.streamId,
        MUX_FRAME.head,
        encoder.encode(JSON.stringify({ ...baseHead, fin: true })),
        signal,
      );
      return;
    }

    const streaming = isStreamingResponse(response.headers);
    const respTier = classifyPathTier(url.pathname + url.search, response.headers);
    entry.tier = respTier;
    const declaredLen = Number(response.headers.get("content-length") ?? "");
    const tooLargeForInline = Number.isFinite(declaredLen) && declaredLen > INLINE_MAX_BODY_BYTES;
    const reader = response.body.getReader();
    const cancelBody = () => void reader.cancel(signal.reason).catch(() => {});
    signal.addEventListener("abort", cancelBody, { once: true });

    try {
      // Fast single-frame INLINE path for complete non-streaming responses <= 54 KiB (95%+ of API JSON responses!).
      // Skip the 2ms peek race whenever Content-Length already proves the response cannot fit inline.
      if (!streaming && !tooLargeForInline) {
        const firstRead = reader.read();
        const firstRace = await raceWithTick(firstRead, INLINE_PEEK_DELAY_MS);
        if (firstRace.ready) {
          if (firstRace.value.done) {
            await this.sendFrame(
              entry.streamId,
              MUX_FRAME.head,
              encoder.encode(JSON.stringify({ ...baseHead, fin: true })),
              signal,
              1,
            );
            return;
          }
          const firstChunk = firstRace.value.value;
          if (firstChunk && firstChunk.byteLength <= INLINE_MAX_BODY_BYTES) {
            const secondRead = reader.read();
            const secondRace = await raceWithTick(secondRead, INLINE_PEEK_DELAY_MS);
            if (secondRace.ready && secondRace.value.done) {
              const inline = encodeInlinePayload(baseHead, firstChunk);
              if (inline) {
                await this.sendFrame(
                  entry.streamId,
                  MUX_FRAME.inline,
                  inline,
                  signal,
                  Math.min(respTier, 1) as MuxPriorityTier,
                );
                return;
              }
            }
            // Fall through to streaming HEAD + firstChunk + remainder
            await this.sendFrame(entry.streamId, MUX_FRAME.head, encoder.encode(JSON.stringify(baseHead)), signal, 1);
            await this.writeDataChunk(entry.streamId, entry.sendCredits, entry.activity, firstChunk, signal, respTier);
            await this.streamRemainingBody(
              entry,
              reader,
              secondRace.ready ? Promise.resolve(secondRace.value) : secondRead,
              signal,
            );
            return;
          }
          await this.sendFrame(entry.streamId, MUX_FRAME.head, encoder.encode(JSON.stringify(baseHead)), signal, 1);
          if (firstChunk && firstChunk.byteLength > 0) {
            await this.writeDataChunk(entry.streamId, entry.sendCredits, entry.activity, firstChunk, signal, respTier);
          }
          await this.streamRemainingBody(entry, reader, null, signal);
          return;
        }
        // Slow non-streaming body (e.g. open ReadableStream): send HEAD now and stream from pending firstRead!
        await this.sendFrame(entry.streamId, MUX_FRAME.head, encoder.encode(JSON.stringify(baseHead)), signal, 1);
        await this.streamRemainingBody(entry, reader, firstRead, signal);
        return;
      }

      // The producer controls batching and cadence for long-lived or known-large responses.
      await this.sendFrame(entry.streamId, MUX_FRAME.head, encoder.encode(JSON.stringify(baseHead)), signal, 1);
      await this.streamRemainingBody(entry, reader, null, signal);
    } finally {
      entry.reqBodyClosed = true;
      entry.reqBodyQueue?.fail(new Error("Relay request body closed"));
      signal.removeEventListener("abort", cancelBody);
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  private async streamRemainingBody(
    entry: HostStreamEntry,
    reader: ReadableStreamDefaultReader<Uint8Array>,
    initialRead: Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>> | null,
    signal: AbortSignal,
  ): Promise<void> {
    let pendingRead = initialRead;

    while (true) {
      signal.throwIfAborted();
      const next = pendingRead ? await pendingRead : await reader.read();
      pendingRead = null;
      if (next.done) break;
      if (!next.value || next.value.byteLength === 0) continue;
      await this.writeDataChunk(entry.streamId, entry.sendCredits, entry.activity, next.value, signal, entry.tier);
    }

    signal.throwIfAborted();
    await this.sendFrame(entry.streamId, MUX_FRAME.end, undefined, signal, entry.tier);
  }

  private cleanupHostStream(entry: HostStreamEntry): void {
    this.hostStreams.delete(entry.streamId);
    entry.activity.clear();
    entry.sendCredits.close(new Error("Relay stream finished"), true);
  }

  private abortHostStream(entry: HostStreamEntry, error: Error, notifyPeer: boolean): void {
    const removed = this.hostStreams.delete(entry.streamId);
    entry.activity.clear();
    entry.sendCredits.close(error);
    entry.reqBodyQueue?.fail(error);
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(error);
    }
    if (notifyPeer && removed) {
      this.isolatedChannelResets += 1;
      this.sendResetBestEffort(entry.streamId, error.message);
    }
  }
}
