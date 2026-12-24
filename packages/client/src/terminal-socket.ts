// Full-duplex binary terminal transport with seamless Relay duplex & SSE + HTTP fallback:
// 1. Direct LAN / Tailscale / loopback: single binary WebSocket (`ramulus-terminal-v1`).
// 2. Remote Relay & WebRTC Direct DataChannel: single full-duplex length-prefixed binary stream
//    (`POST /api/terminals/:id/stream-duplex` over `RelayMux`), eliminating per-keystroke POST stalls
//    and giving instant 0-wait typing + resize + credit ack over a single mux stream!
// 3. Legacy Hosts: automatic transparent fallback to SSE + coalesced HTTP POST.
// Route changes rebind internally from `lastCursor` without emitting spurious `onClose` or leaking sockets.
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

export type TerminalTransportMode = "ws" | "duplex" | "sse";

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

export interface TerminalDuplexHandle {
  send(packet: Uint8Array): void;
  closeInput(): void;
  frames: AsyncIterable<Uint8Array>;
}

export interface ConnectTerminalDeps {
  getBaseUrl: () => string;
  getDirectBaseUrl?: () => string | null;
  getLanSocketOrigin?: () => string | null;
  getRouteKind?: () => "local" | "lan" | "tailscale" | "relay" | null;
  onRouteChange?: (listener: () => void, signal: AbortSignal) => void;
  issueTicket: (terminalId: string, signal?: AbortSignal) => Promise<TerminalStreamTicket>;
  duplexStream?: (
    terminalId: string,
    signal: AbortSignal,
    opts?: { since?: number },
  ) => Promise<TerminalDuplexHandle | null>;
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
  let generation = 0;
  let attemptAbort: AbortController | null = null;
  let ws: WebSocket | null = null;
  let duplex: TerminalDuplexHandle | null = null;
  let openTimer: ReturnType<typeof setTimeout> | null = null;
  let livenessTimer: ReturnType<typeof setInterval> | null = null;
  let ackTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingAckChars = 0;
  let pendingResize: { cols: number; rows: number; claim: boolean } | null = null;
  let lastActivityAt = Date.now();
  let lastCursor = options.since;
  let closeNotified = false;
  let duplexUnsupported = false;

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

  const teardownActiveTransport = (reason: string) => {
    clearTimers();
    pendingAckChars = 0;
    const prevAttempt = attemptAbort;
    attemptAbort = null;
    prevAttempt?.abort(new Error(reason));
    const activeDuplex = duplex;
    duplex = null;
    try {
      activeDuplex?.closeInput();
    } catch {
      /* ignore */
    }
    const activeWs = ws;
    ws = null;
    if (activeWs) {
      try {
        if (activeWs.readyState === 0 || activeWs.readyState === WS_OPEN_STATE) {
          activeWs.close(1000, reason);
        }
      } catch {
        /* ignore */
      }
    }
  };

  const sendBinaryFrame = (packet: Uint8Array): boolean => {
    if (mode === "ws" && ws && ws.readyState === WS_OPEN_STATE) {
      ws.send(packet as Uint8Array<ArrayBuffer>);
      return true;
    }
    if (mode === "duplex" && duplex) {
      duplex.send(packet);
      return true;
    }
    return false;
  };

  const flushAck = () => {
    if (ackTimer !== null) {
      clearTimeout(ackTimer);
      ackTimer = null;
    }
    if (pendingAckChars <= 0 || closed) return;
    const chars = pendingAckChars;
    pendingAckChars = 0;
    try {
      sendBinaryFrame(encodeTerminalAckPacket(chars));
    } catch {
      /* ignore send errors on closing transport */
    }
  };

  const flushPendingResize = () => {
    const size = pendingResize;
    if (!size || closed) return;
    pendingResize = null;
    if (mode === "ws" || mode === "duplex") {
      try {
        sendBinaryFrame(encodeTerminalResizePacket(size.cols, size.rows, size.claim));
      } catch {
        /* ignore send errors during close */
      }
    } else if (mode === "sse") {
      void deps.httpResize(terminalId, { ...size, clientId }).catch(() => {});
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    generation++;
    if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
    pendingResize = null;
    teardownActiveTransport("closed");
    lifetime.abort();
  };

  const onParentAbort = () => close();
  if (parentSignal) {
    if (parentSignal.aborted) {
      lifetime.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const handleBinaryPayload = (raw: Uint8Array, expectedGen: number) => {
    if (closed || exited || generation !== expectedGen) return;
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
      try {
        sendBinaryFrame(TERMINAL_WS_CLIENT_PONG_PACKET);
      } catch {
        /* ignore */
      }
    }
  };

  const startSseFallback = (gen: number, attemptSignal: AbortSignal) => {
    if (closed || exited || generation !== gen || attemptSignal.aborted) return;
    clearTimers();
    ws = null;
    duplex = null;
    void (async () => {
      try {
        let opened = false;
        const onOpen = () => {
          if (closed || generation !== gen || attemptSignal.aborted || opened) return;
          opened = true;
          mode = "sse";
          flushPendingResize();
          callbacks.onOpen?.("sse");
        };
        const streamOpts = {
          onOpen,
          ...(lastCursor !== undefined ? { since: lastCursor } : {}),
        };
        for await (const msg of deps.sseStream(terminalId, attemptSignal, streamOpts)) {
          if (closed || generation !== gen || attemptSignal.aborted) return;
          if (msg.type === "data") {
            onOpen();
            if (msg.cursor !== undefined) lastCursor = msg.cursor;
            const wait = callbacks.onData(msg.data, msg.cursor);
            if (wait) await wait;
            if (closed || generation !== gen || attemptSignal.aborted) return;
          } else {
            exited = true;
            await callbacks.onExit(msg.exitCode);
            return;
          }
        }
        if (generation === gen && !attemptSignal.aborted) notifyClose();
      } catch (err) {
        if (closed || generation !== gen || attemptSignal.aborted || lifetime.signal.aborted) return;
        notifyClose(err);
      }
    })();
  };

  const startDuplexOverMux = async (gen: number, attemptSignal: AbortSignal): Promise<boolean> => {
    if (!deps.duplexStream || duplexUnsupported || closed || exited || generation !== gen || attemptSignal.aborted) {
      return false;
    }
    try {
      const handle = await deps.duplexStream(terminalId, attemptSignal, {
        ...(lastCursor !== undefined ? { since: lastCursor } : {}),
      });
      if (!handle || closed || exited || generation !== gen || attemptSignal.aborted) {
        if (!handle) duplexUnsupported = true;
        handle?.closeInput();
        return false;
      }
      duplex = handle;
      mode = "duplex";
      lastActivityAt = Date.now();
      flushPendingResize();
      callbacks.onOpen?.("duplex");
      void (async () => {
        try {
          for await (const raw of handle.frames) {
            if (closed || exited || generation !== gen || attemptSignal.aborted) return;
            handleBinaryPayload(raw, gen);
          }
          if (generation === gen && !attemptSignal.aborted && !exited) {
            duplex = null;
            notifyClose();
          }
        } catch (err) {
          if (closed || generation !== gen || attemptSignal.aborted || lifetime.signal.aborted) return;
          duplex = null;
          notifyClose(err);
        }
      })();
      return true;
    } catch (err) {
      if (closed || generation !== gen || attemptSignal.aborted || lifetime.signal.aborted) return true;
      if (isFatalTicketError(err)) {
        notifyClose(err);
        return true;
      }
      if (err instanceof HostRequestError && (err.status === 404 || err.status === 405)) {
        duplexUnsupported = true;
      }
      return false;
    }
  };

  const start = async () => {
    if (closed || exited) return;
    const gen = ++generation;
    const ctrl = new AbortController();
    attemptAbort = ctrl;
    const attemptSignal = AbortSignal.any([lifetime.signal, ctrl.signal]);

    const WsCtor = options.WebSocketImpl ?? (typeof WebSocket !== "undefined" ? WebSocket : undefined);
    const isRelay = deps.getRouteKind?.() === "relay";
    const directBase = deps.getDirectBaseUrl?.() ?? deps.getBaseUrl() ?? "";
    const streamBase = viewerSocketBase(directBase || globalThis.location?.origin || "", deps.getLanSocketOrigin?.());

    if (!WsCtor || isRelay || !streamBase) {
      // Over Relay (or WebRTC Direct DataChannel), prefer full-duplex binary stream over RelayMux!
      if (await startDuplexOverMux(gen, attemptSignal)) return;
      startSseFallback(gen, attemptSignal);
      return;
    }

    let ticket: TerminalStreamTicket;
    try {
      ticket = await deps.issueTicket(terminalId, attemptSignal);
    } catch (err) {
      if (closed || generation !== gen || attemptSignal.aborted) return;
      if (isFatalTicketError(err)) {
        notifyClose(err);
        return;
      }
      startSseFallback(gen, attemptSignal);
      return;
    }
    if (closed || generation !== gen || attemptSignal.aborted) return;

    let wsUrl: URL;
    try {
      wsUrl = viewerSocketUrl(streamBase, ticket.wsPath);
      if (lastCursor !== undefined && Number.isFinite(lastCursor)) {
        wsUrl.searchParams.set("since", String(lastCursor));
      }
    } catch {
      startSseFallback(gen, attemptSignal);
      return;
    }

    let sock: WebSocket;
    try {
      sock = new WsCtor(wsUrl.toString(), [TERMINAL_WS_PROTOCOL, `${TERMINAL_WS_TICKET_PREFIX}${ticket.ticket}`]);
      sock.binaryType = "arraybuffer";
    } catch {
      startSseFallback(gen, attemptSignal);
      return;
    }

    ws = sock;
    let opened = false;
    openTimer = setTimeout(() => {
      openTimer = null;
      if (closed || generation !== gen || opened || ws !== sock) return;
      ws = null;
      try {
        sock.close(1000, "handshake timeout");
      } catch {
        /* ignore */
      }
      startSseFallback(gen, attemptSignal);
    }, WS_OPEN_TIMEOUT_MS);

    sock.addEventListener("open", () => {
      if (closed || generation !== gen || ws !== sock) return;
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
        if (closed || generation !== gen || ws !== sock || sock.readyState !== WS_OPEN_STATE) return;
        const silentMs = Date.now() - lastActivityAt;
        if (silentMs > WS_IDLE_DEAD_MS) {
          clearTimers();
          try {
            sock.close(1000, "liveness timeout");
          } catch {
            /* ignore */
          }
          notifyClose(new DOMException("Terminal stream timed out", "TimeoutError"));
          return;
        }
        if (silentMs >= WS_IDLE_PING_MS) {
          try {
            sock.send(TERMINAL_WS_CLIENT_PING_PACKET);
          } catch {
            /* ignore */
          }
        }
      }, 5_000);
    });

    sock.addEventListener("message", (ev) => {
      if (closed || generation !== gen || ws !== sock) return;
      const payload = ev.data;
      if (payload instanceof ArrayBuffer) {
        handleBinaryPayload(new Uint8Array(payload), gen);
      } else if (ArrayBuffer.isView(payload)) {
        handleBinaryPayload(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength), gen);
      } else if (typeof Blob !== "undefined" && payload instanceof Blob) {
        void payload.arrayBuffer().then((buf) => {
          if (!closed && generation === gen && ws === sock) handleBinaryPayload(new Uint8Array(buf), gen);
        });
      }
    });

    sock.addEventListener("error", () => {
      if (closed || generation !== gen || ws !== sock) return;
      if (!opened) {
        clearTimers();
        ws = null;
        startSseFallback(gen, attemptSignal);
      }
    });

    sock.addEventListener("close", () => {
      if (closed || generation !== gen || ws !== sock) return;
      clearTimers();
      ws = null;
      if (!opened) {
        startSseFallback(gen, attemptSignal);
        return;
      }
      notifyClose();
    });
  };

  deps.onRouteChange?.(() => {
    if (closed || exited) return;
    // Seamlessly rebind internally from `lastCursor` onto the newly promoted route (e.g. Relay -> Direct or Direct -> LAN WS)
    // without tearing down the terminal session, leaking zombie readers, or freezing stdin!
    mode = "connecting";
    teardownActiveTransport("route changed");
    void start();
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
      if (mode === "ws" || mode === "duplex") {
        try {
          if (sendBinaryFrame(encodeTerminalInputPacket(data))) return Promise.resolve();
        } catch (err) {
          return Promise.reject(err);
        }
      }
      return deps.httpInput(terminalId, data);
    },
    resize(cols: number, rows: number, options?: { claim?: boolean }): Promise<void> {
      if (closed) return Promise.resolve();
      const claim = options?.claim ?? true;
      if (mode === "ws" || mode === "duplex") {
        try {
          if (sendBinaryFrame(encodeTerminalResizePacket(cols, rows, claim))) return Promise.resolve();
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
      if (closed || chars <= 0 || (mode !== "ws" && mode !== "duplex")) return;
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
