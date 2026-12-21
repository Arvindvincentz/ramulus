// Minimal Server-Sent Events reader over fetch, usable in browsers, Electron, Capacitor and Node.

import { clientPerfEnd, clientPerfStart } from "./perf-instrumentation.ts";

export interface SseMessage {
  event: string;
  data: string;
  /** Last explicit event ID in this stream, or null before any ID has been set. */
  id: string | null;
}

export class SseTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`SSE stream received no heartbeat or data for ${Math.round(timeoutMs / 1000)}s`);
    this.name = "SseTimeoutError";
  }
}

export interface ReadSseOptions {
  /** Abort and fail if no chunk (including `: ping` keepalive comments) arrives within this window. */
  readTimeoutMs?: number;
  /** Invoked when an SSE comment line (e.g. `: ping` or `: connected`) is received. */
  onHeartbeat?: () => void;
  /** Raw comment including the leading colon. Never advances the event cursor. */
  onComment?: (line: string) => void;
}

/** Parses an SSE byte stream. Yields one message per blank-line-terminated block. */
export async function* readSse(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  options?: ReadSseOptions,
): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let line = "";
  let skipLf = false;
  let event = "";
  let data: string[] = [];
  let id: string | null = null;
  let finished = false;
  let timedOut = false;
  const timeoutMs = options?.readTimeoutMs && options.readTimeoutMs > 0 ? options.readTimeoutMs : 0;
  let lastActivityAt = Date.now();
  let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
  const clearWatchdog = () => {
    if (watchdogTimer !== undefined) {
      clearTimeout(watchdogTimer);
      watchdogTimer = undefined;
    }
  };
  // O(1)-memory lazy resettable timeout watchdog (no Promise.race reaction leak, no 1Hz interval wakeup).
  const armWatchdog = () => {
    if (!timeoutMs || watchdogTimer !== undefined) return;
    const onTick = () => {
      watchdogTimer = undefined;
      if (signal?.aborted || finished) return;
      const remaining = timeoutMs - (Date.now() - lastActivityAt);
      if (remaining > 0) {
        watchdogTimer = setTimeout(onTick, remaining);
        (watchdogTimer as unknown as { unref?: () => void }).unref?.();
        return;
      }
      timedOut = true;
      void reader.cancel().catch(() => {});
    };
    watchdogTimer = setTimeout(onTick, timeoutMs);
    (watchdogTimer as unknown as { unref?: () => void }).unref?.();
  };
  const onAbort = () => {
    clearWatchdog();
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    armWatchdog();
    while (!signal?.aborted) {
      lastActivityAt = Date.now();
      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await reader.read();
      } catch (err) {
        if (timedOut) throw new SseTimeoutError(timeoutMs);
        throw err;
      }
      if (timedOut) throw new SseTimeoutError(timeoutMs);
      const { value, done } = readResult;
      lastActivityAt = Date.now();
      if (done) {
        finished = true;
        return;
      }
      const decodeStartedAt = clientPerfStart();
      const chunk = decoder.decode(value, { stream: true });
      if (!chunk) {
        clientPerfEnd("sse.decode", decodeStartedAt, { count: 0 });
        continue;
      }
      let start = 0;
      if (skipLf && chunk.charCodeAt(0) === 10) start = 1;
      skipLf = chunk.charCodeAt(chunk.length - 1) === 13;
      const len = chunk.length;
      for (let i = start; i < len; i++) {
        const ch = chunk.charCodeAt(i);
        if (ch !== 10 && ch !== 13) continue;
        if (signal?.aborted) return;
        line += start === 0 && i === len ? chunk : chunk.slice(start, i);
        if (ch === 13 && i + 1 < len && chunk.charCodeAt(i + 1) === 10) {
          i++;
        }
        start = i + 1;
        if (line === "") {
          if (data.length) yield { event: event || "message", data: data.join("\n"), id };
          event = "";
          data = [];
        } else if (line.charCodeAt(0) === 58 /* ':' */) {
          options?.onHeartbeat?.();
          options?.onComment?.(line);
        } else {
          const colon = line.indexOf(":");
          const field = colon === -1 ? line : line.slice(0, colon);
          const valStart = colon === -1 ? line.length : line.charCodeAt(colon + 1) === 32 ? colon + 2 : colon + 1;
          const fieldVal = colon === -1 ? "" : line.slice(valStart);
          if (field === "event") event = fieldVal;
          else if (field === "data") data.push(fieldVal);
          else if (field === "id" && !fieldVal.includes("\0")) id = fieldVal;
        }
        line = "";
      }
      if (start < len) {
        line += start === 0 ? chunk : chunk.slice(start);
      }
      clientPerfEnd("sse.decode", decodeStartedAt, { count: len });
    }
  } finally {
    clearWatchdog();
    signal?.removeEventListener("abort", onAbort);
    if (!finished || timedOut) {
      try {
        await reader.cancel();
      } catch {
        /* ignore cancel errors */
      }
    }
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
}
