// Full-duplex binary WebSocket transport for interactive terminals with seamless SSE + HTTP fallback.
// Loopback / direct LAN / Tailscale connections use a single binary WebSocket (`ramulus-terminal-v1`),
// bypassing Chromium's 6-connection HTTP/1.1 pool limit, eliminating per-keystroke HTTP POST roundtrips,
// and enabling credit-based PTY flow control (`ack`). Relay or legacy Hosts fall back cleanly to SSE + POST.
import {
  decodeTerminalServerPacket,
  encodeTerminalAckPacket,
  encodeTerminalInputPacket,
  encodeTerminalResizePacket,
  TERMINAL_INPUT_MAX_LENGTH,
  TERMINAL_WS_CLIENT_PING_PACKET,
  TERMINAL_WS_CLIENT_PONG_PACKET,
  TERMINAL_WS_PROTOCOL,
  TERMINAL_WS_TICKET_PREFIX,
  type TerminalStreamTicket,
} from "@ramulus/core";
import { HostRequestError } from "./errors.ts";
import { viewerSocketBase, viewerSocketUrl } from "./viewer-websocket.ts";

export type TerminalTransportMode = "ws" | "sse";

export interface TerminalStreamMessageLike {
  type: "data" | "exit";
  data?: string;
  exitCode?: number | null;
  cursor?: number;
}

export interface TerminalConnectionCallbacks {
  onOpen?: (mode: TerminalTransportMode) => void;
  /** May return a promise when applying SSE backpressure before pulling the next chunk. */
  onData: (data: string, cursor?: number) => Promise<void> | void;
  onExit: (exitCode: number | null, cursor?: number) => Promise<void> | void;
  onClose?: (error?: unknown) => void;
}

export interface TerminalConnectionOptions {
  since?: number;
  signal?: AbortSignal;
  WebSocketImpl?: typeof WebSocket;
}

export interface TerminalConnection {
  readonly mode: TerminalTransportMode | "connecting";
  sendInput(data: string): Promise<void>;
  resize(cols: number, rows: number, options?: { claim?: boolean }): Promise<void>;
  ack(chars: number): void;
  close(): void;
}

export interface ConnectTerminalDeps {
  getBaseUrl: () => string;
  getDirectBaseUrl?: () => string | null;
  getRouteKind?: () => "local" | "lan" | "tailscale" | "relay" | null;
  onRouteChange?: (listener: () => void, signal: AbortSignal) => void;
  issueTicket: (terminalId: string, signal?: AbortSignal) => Promise<TerminalStreamTicket>;
  sseStream: (
    terminalId: string,
    signal: AbortSignal,
    opts?: { since?: number; onOpen?: () => void },
  ) => AsyncIterable<{ type: "data"; data: string; cursor?: number } | { type: "exit"; exitCode: number | null }>;
  httpInput: (terminalId: string, data: string) => Promise<void>;
  httpResize: (
    terminalId: string,
    size: { cols: number; rows: number; claim?: boolean; clientId?: string },
  ) => Promise<void>;
}

const WS_OPEN_TIMEOUT_MS = 5_000;
const WS_IDLE_PING_MS = 20_000;
const WS_IDLE_DEAD_MS = 45_000;
const ACK_FLUSH_THRESHOLD_CHARS = 8_192;
const ACK_FLUSH_DELAY_MS = 16;
const WS_OPEN_STATE = 1;

function isFatalTicketError(err: unknown): boolean {
  if (!(err instanceof HostRequestError)) return false;
  if (err.status === 401 || err.status === 403) return true;
  // Distinguish "terminal not found" from an older Host lacking `/stream-ticket` (plain 404 http_error).
  if (err.status === 404 && err.code === "not_found") return true;
  return false;
}

export function connectTerminalSession(
  terminalId: string,
  callbacks: TerminalConnectionCallbacks,
  deps: ConnectTerminalDeps,
  options: TerminalConnectionOptions = {},
): TerminalConnection {
  const lifetime = new AbortController();
  const clientId = `term-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const parentSignal = options.signal;
  let mode: TerminalTransportMode | "connecting" = "connecting";
  let closed = parentSignal?.aborted === true;
  let exited = false;
  let ws: WebSocket | null = null;
  let openTimer: ReturnType<typeof setTimeout> | null = null;
  let livenessTimer: ReturnType<typeof setInterval> | null = null;
  let ackTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingAckChars = 0;
  let pendingResize: { cols: number; rows: number; claim: boolean } | null = null;
  let lastActivityAt = Date.now();
  let lastCursor = options.since;
  let closeNotified = false;

  const notifyClose = (error?: unknown) => {
    if (closeNotified || closed || exited) return;
    closeNotified = true;
    callbacks.onClose?.(error);
  };

  const clearTimers = () => {
    if (openTimer !== null) {
      clearTimeout(openTimer);
      openTimer = null;
    }
    if (livenessTimer !== null) {
      clearInterval(livenessTimer);
      livenessTimer = null;
    }
    if (ackTimer !== null) {
      clearTimeout(ackTimer);
      ackTimer = null;
    }
  };

  const flushAck = () => {
    if (ackTimer !== null) {
      clearTimeout(ackTimer);
      ackTimer = null;
    }
    if (pendingAckChars <= 0 || closed || mode !== "ws" || !ws || ws.readyState !== WS_OPEN_STATE) return;
    const chars = pendingAckChars;
    pendingAckChars = 0;
    try {
      ws.send(encodeTerminalAckPacket(chars));
    } catch {
      // Ignore send errors on closing socket.
    }
  };

  const flushPendingResize = () => {
    const size = pendingResize;
    if (!size || closed) return;
    pendingResize = null;
    if (mode === "ws" && ws && ws.readyState === WS_OPEN_STATE) {
      try {
        ws.send(encodeTerminalResizePacket(size.cols, size.rows, size.claim));
      } catch {
        // Ignore send errors during close.
      }
    } else if (mode === "sse") {
      void deps.httpResize(terminalId, { ...size, clientId }).catch(() => {});
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    clearTimers();
    pendingAckChars = 0;
    pendingResize = null;
    lifetime.abort();
    const activeWs = ws;
    ws = null;
    if (activeWs) {
      try {
        if (activeWs.readyState === 0 || activeWs.readyState === WS_OPEN_STATE) {
          activeWs.close(1000, "closed");
        }
      } catch {
        // Ignore close errors.
      }
    }
  };

  const onParentAbort = () => close();
  if (parentSignal) {
    if (parentSignal.aborted) {
      lifetime.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  let sseStarted = false;
  const startSseFallback = () => {
    if (closed || exited || sseStarted) return;
    sseStarted = true;
    clearTimers();
    ws = null;
    void (async () => {
      try {
        let opened = false;
        const onOpen = () => {
          if (closed || opened) return;
          opened = true;
          mode = "sse";
          flushPendingResize();
          callbacks.onOpen?.("sse");
        };
        const streamOpts = {
          onOpen,
          ...(lastCursor !== undefined ? { since: lastCursor } : {}),
        };
        for await (const msg of deps.sseStream(terminalId, lifetime.signal, streamOpts)) {
          if (closed) return;
          if (msg.type === "data") {
            onOpen();
            if (msg.cursor !== undefined) lastCursor = msg.cursor;
            const wait = callbacks.onData(msg.data, msg.cursor);
            if (wait) await wait;
            if (closed) return;
          } else {
            exited = true;
            await callbacks.onExit(msg.exitCode);
            return;
          }
        }
        notifyClose();
      } catch (err) {
        if (closed || lifetime.signal.aborted) return;
        notifyClose(err);
      }
    })();
  };

  const handleBinaryPayload = (raw: Uint8Array) => {
    if (closed || exited) return;
    lastActivityAt = Date.now();
    const packet = decodeTerminalServerPacket(raw);
    if (!packet) return;
    if (packet.type === "data") {
      lastCursor = packet.cursor;
      void callbacks.onData(packet.data, packet.cursor);
    } else if (packet.type === "exit") {
      exited = true;
      clearTimers();
      void callbacks.onExit(packet.exitCode, packet.cursor);
    } else if (packet.type === "ping") {
      if (ws && ws.readyState === WS_OPEN_STATE) {
        try {
          ws.send(TERMINAL_WS_CLIENT_PONG_PACKET);
        } catch {
          // Ignore pong write failure on closing socket.
        }
      }
    }
  };

  const start = async () => {
    if (closed) return;
    const WsCtor = options.WebSocketImpl ?? (typeof WebSocket !== "undefined" ? WebSocket : undefined);
    const isRelay = deps.getRouteKind?.() === "relay";
    const directBase = deps.getDirectBaseUrl?.() ?? deps.getBaseUrl() ?? "";
    const streamBase = viewerSocketBase(directBase || globalThis.location?.origin || "");

    if (!WsCtor || isRelay || !streamBase) {
      startSseFallback();
      return;
    }

    let ticket: TerminalStreamTicket;
    try {
      ticket = await deps.issueTicket(terminalId, lifetime.signal);
    } catch (err) {
      if (closed || lifetime.signal.aborted) return;
      if (isFatalTicketError(err)) {
        notifyClose(err);
        return;
      }
      startSseFallback();
      return;
    }
    if (closed || lifetime.signal.aborted) return;

    let wsUrl: URL;
    try {
      wsUrl = viewerSocketUrl(streamBase, ticket.wsPath);
      if (lastCursor !== undefined && Number.isFinite(lastCursor)) {
        wsUrl.searchParams.set("since", String(lastCursor));
      }
    } catch {
      startSseFallback();
      return;
    }

    let sock: WebSocket;
    try {
      sock = new WsCtor(wsUrl.toString(), [TERMINAL_WS_PROTOCOL, `${TERMINAL_WS_TICKET_PREFIX}${ticket.ticket}`]);
      sock.binaryType = "arraybuffer";
    } catch {
      startSseFallback();
      return;
    }

    ws = sock;
    let opened = false;
    openTimer = setTimeout(() => {
      openTimer = null;
      if (closed || opened || ws !== sock) return;
      ws = null;
      try {
        sock.close(1000, "handshake timeout");
      } catch {
        // ignore
      }
      startSseFallback();
    }, WS_OPEN_TIMEOUT_MS);

    sock.addEventListener("open", () => {
      if (closed || ws !== sock) return;
      if (openTimer !== null) {
        clearTimeout(openTimer);
        openTimer = null;
      }
      opened = true;
      mode = "ws";
      lastActivityAt = Date.now();
      flushPendingResize();
      callbacks.onOpen?.("ws");

      livenessTimer = setInterval(() => {
        if (closed || ws !== sock || sock.readyState !== WS_OPEN_STATE) return;
        const silentMs = Date.now() - lastActivityAt;
        if (silentMs > WS_IDLE_DEAD_MS) {
          clearTimers();
          try {
            sock.close(1000, "liveness timeout");
          } catch {
            // ignore
          }
          notifyClose(new Error("Terminal stream timed out"));
          return;
        }
        if (silentMs >= WS_IDLE_PING_MS) {
          try {
            sock.send(TERMINAL_WS_CLIENT_PING_PACKET);
          } catch {
            // ignore
          }
        }
      }, 5_000);
    });

    sock.addEventListener("message", (ev) => {
      if (closed || ws !== sock) return;
      const payload = ev.data;
      if (payload instanceof ArrayBuffer) {
        handleBinaryPayload(new Uint8Array(payload));
      } else if (ArrayBuffer.isView(payload)) {
        handleBinaryPayload(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
      } else if (typeof Blob !== "undefined" && payload instanceof Blob) {
        void payload.arrayBuffer().then((buf) => {
          if (!closed && ws === sock) handleBinaryPayload(new Uint8Array(buf));
        });
      }
    });

    sock.addEventListener("error", () => {
      if (closed || ws !== sock) return;
      if (!opened) {
        clearTimers();
        ws = null;
        startSseFallback();
      }
    });

    sock.addEventListener("close", () => {
      if (closed || ws !== sock) return;
      clearTimers();
      ws = null;
      if (!opened) {
        startSseFallback();
        return;
      }
      notifyClose();
    });
  };

  deps.onRouteChange?.(() => {
    if (closed || exited) return;
    // Let the caller reconnect cleanly on the newly selected route (e.g. Relay SSE -> direct LAN WS).
    const activeWs = ws;
    ws = null;
    clearTimers();
    // Abort active SSE loop so it cannot emit data/exit after notifyClose().
    lifetime.abort();
    if (activeWs) {
      try {
        activeWs.close(1000, "route changed");
      } catch {
        // ignore
      }
    }
    notifyClose();
  }, lifetime.signal);

  if (!closed) {
    void start();
  }

  return {
    get mode() {
      return mode;
    },
    sendInput(data: string): Promise<void> {
      if (!data) return Promise.resolve();
      if (data.length > TERMINAL_INPUT_MAX_LENGTH) {
        return Promise.reject(new Error("Terminal input is too large"));
      }
      if (closed) return Promise.reject(new Error("Terminal connection is closed"));
      if (mode === "ws" && ws && ws.readyState === WS_OPEN_STATE) {
        try {
          ws.send(encodeTerminalInputPacket(data));
          return Promise.resolve();
        } catch (err) {
          return Promise.reject(err);
        }
      }
      return deps.httpInput(terminalId, data);
    },
    resize(cols: number, rows: number, options?: { claim?: boolean }): Promise<void> {
      if (closed) return Promise.resolve();
      const claim = options?.claim ?? true;
      if (mode === "ws" && ws && ws.readyState === WS_OPEN_STATE) {
        try {
          ws.send(encodeTerminalResizePacket(cols, rows, claim));
          return Promise.resolve();
        } catch (err) {
          return Promise.reject(err);
        }
      }
      if (mode === "connecting") {
        pendingResize = { cols, rows, claim: pendingResize ? pendingResize.claim || claim : claim };
        return Promise.resolve();
      }
      return deps.httpResize(terminalId, { cols, rows, claim, clientId });
    },
    ack(chars: number): void {
      if (closed || chars <= 0 || mode !== "ws") return;
      pendingAckChars += chars;
      if (pendingAckChars >= ACK_FLUSH_THRESHOLD_CHARS) {
        flushAck();
        return;
      }
      if (ackTimer === null) {
        ackTimer = setTimeout(flushAck, ACK_FLUSH_DELAY_MS);
      }
    },
    close,
  };
}
