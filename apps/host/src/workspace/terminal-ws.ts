// Full-duplex binary WebSocket gateway for interactive terminals (`ramulus-terminal-v1`).
// Uses single-use 30s SHA-256 stream-tickets delivered over `Sec-WebSocket-Protocol`
// (never in URL query strings), strict Origin + live device-grant revocation enforcement,
// TCP_NODELAY, chunked surrogate-safe scrollback replay, and credit + socket-buffer PTY backpressure.
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
  decodeTerminalClientPacket,
  encodeTerminalDataPacket,
  encodeTerminalExitPacket,
  Routes,
  TERMINAL_INPUT_MAX_LENGTH,
  TERMINAL_WS_PING_PACKET,
  TERMINAL_WS_PONG_PACKET,
  TERMINAL_WS_PROTOCOL,
  TERMINAL_WS_TICKET_PREFIX,
  type TerminalStreamTicket,
} from "@ramulus/core";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import type { DeviceAccess } from "../connections/devices.ts";
import type { Terminals } from "./terminals.ts";

const STREAM_TICKET_TTL_MS = 30_000;
const MAX_STREAM_TICKETS = 512;
const REPLAY_CHUNK_CHARS = 32 * 1024;
const WS_HIGH_WATER_CHARS = 256 * 1024;
const WS_LOW_WATER_CHARS = 64 * 1024;
const WS_HIGH_WATER_BUFFERED_BYTES = 256 * 1024;
const WS_LOW_WATER_BUFFERED_BYTES = 64 * 1024;
const WS_HARD_BUFFERED_BYTES = 4 * 1024 * 1024;
const WS_PAUSED_STALL_TIMEOUT_MS = 15_000;
const WS_PING_INTERVAL_MS = 20_000;
const WS_IDLE_DEAD_MS = 50_000;
const MAX_INPUT_BYTES = TERMINAL_INPUT_MAX_LENGTH * 4;

const hashTicket = (token: string) => createHash("sha256").update(token).digest("hex");

interface TerminalTicketEntry {
  terminalId: string;
  workspaceId: string;
  writable: boolean;
  deviceGrantId: string | null;
  expiresAt: number;
}

export interface TerminalWsGatewayOptions {
  terminals: Terminals;
  devices: DeviceAccess;
  allowedOrigins?: () => readonly string[];
  now?: () => number;
}

function isTrustedOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  extraOrigins: readonly string[],
): boolean {
  if (!originHeader) return true; // Non-browser clients (CLI, Node)
  if (originHeader === "null" || originHeader === "file://") return true; // Packaged Electron Desktop (`file://`)
  if (originHeader === "capacitor://localhost" || originHeader === "ionic://localhost") return true; // Capacitor iOS/Android
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (["127.0.0.1", "localhost", "[::1]", "::1"].includes(parsed.hostname)) return true;
  if (hostHeader && parsed.host === hostHeader) return true;
  if (extraOrigins.includes(parsed.origin)) return true;
  return false;
}

function parseProtocols(header: string | string[] | undefined): string[] {
  const raw = Array.isArray(header) ? header.join(",") : (header ?? "");
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
  } catch {
    // ignore socket write failure
  }
  socket.destroy();
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return new Uint8Array(data as ArrayBufferLike);
}

/** Splits a replay string into bounded slices without cutting a UTF-16 surrogate pair. */
function* chunkReplay(
  data: string,
  finalCursor: number,
  maxChunkChars = REPLAY_CHUNK_CHARS,
): Generator<{ data: string; cursor: number }> {
  if (!data) return;
  if (data.length <= maxChunkChars) {
    yield { data, cursor: finalCursor };
    return;
  }
  const startCursor = Math.max(0, finalCursor - data.length);
  let pos = 0;
  while (pos < data.length) {
    let end = Math.min(data.length, pos + maxChunkChars);
    if (end < data.length) {
      const code = data.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1;
        if (end <= pos) end = Math.min(data.length, pos + 2);
      }
    }
    const chunkCursor = end >= data.length ? finalCursor : Math.min(finalCursor, startCursor + end);
    yield { data: data.slice(pos, end), cursor: chunkCursor };
    pos = end;
  }
}

export class TerminalWsGateway {
  private readonly terminals: Terminals;
  private readonly devices: DeviceAccess;
  private readonly allowedOrigins: () => readonly string[];
  private readonly now: () => number;
  private readonly tickets = new Map<string, TerminalTicketEntry>();
  private readonly socketsByTerminal = new Map<string, Set<WebSocket>>();
  private readonly activeSockets = new Set<WebSocket>();
  private nextClientSeq = 0;
  private readonly wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_INPUT_BYTES + 64,
    handleProtocols: (protocols) => (protocols.has(TERMINAL_WS_PROTOCOL) ? TERMINAL_WS_PROTOCOL : false),
  });
  private closed = false;

  constructor(options: TerminalWsGatewayOptions) {
    this.terminals = options.terminals;
    this.devices = options.devices;
    this.allowedOrigins = options.allowedOrigins ?? (() => []);
    this.now = options.now ?? Date.now;
  }

  issueStreamTicket(
    terminalId: string,
    opts: { workspaceId: string; writable: boolean; deviceGrantId: string | null },
  ): TerminalStreamTicket {
    const now = this.now();
    for (const [hash, entry] of this.tickets) {
      if (entry.expiresAt <= now) this.tickets.delete(hash);
    }
    while (this.tickets.size >= MAX_STREAM_TICKETS) {
      const oldest = this.tickets.keys().next().value;
      if (!oldest) break;
      this.tickets.delete(oldest);
    }

    const token = randomBytes(32).toString("base64url");
    const hash = hashTicket(token);
    const expiresAt = now + STREAM_TICKET_TTL_MS;
    this.tickets.set(hash, {
      terminalId,
      workspaceId: opts.workspaceId,
      writable: opts.writable,
      deviceGrantId: opts.deviceGrantId,
      expiresAt,
    });

    return {
      ticket: token,
      expiresAt,
      wsPath: Routes.terminalWs(terminalId),
      writable: opts.writable,
    };
  }

  private consumeTicket(
    terminalId: string,
    token: string,
    opts?: { requireDeviceGrant?: boolean },
  ): TerminalTicketEntry | null {
    if (!token || token.length < 16 || token.length > 256) return null;
    const hash = hashTicket(token);
    const entry = this.tickets.get(hash);
    if (!entry) return null;
    if (opts?.requireDeviceGrant && !entry.deviceGrantId) {
      // Never burn a local operator's single-use ticket on a rejected cross-origin probe.
      return null;
    }
    this.tickets.delete(hash);
    if (entry.expiresAt <= this.now() || entry.terminalId !== terminalId) return null;
    if (entry.deviceGrantId) {
      const live = this.devices.liveGrant(entry.deviceGrantId);
      if (!live || !live.capabilities.includes("read")) return null;
      return {
        ...entry,
        writable: entry.writable && live.capabilities.includes("operate"),
      };
    }
    return entry;
  }

  private matchTerminalPath(urlPath: string | undefined): { terminalId: string; since?: number } | null {
    if (!urlPath) return null;
    let parsed: URL;
    try {
      parsed = new URL(urlPath, "http://127.0.0.1");
    } catch {
      return null;
    }
    const m = /^\/api\/terminals\/([^/]+)\/ws$/.exec(parsed.pathname);
    if (!m?.[1]) return null;
    let terminalId: string;
    try {
      terminalId = decodeURIComponent(m[1]);
    } catch {
      return null;
    }
    const sinceRaw = parsed.searchParams.get("since");
    const sinceParsed = sinceRaw !== null ? Number.parseInt(sinceRaw, 10) : Number.NaN;
    return Number.isFinite(sinceParsed) && sinceParsed >= 0 ? { terminalId, since: sinceParsed } : { terminalId };
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const matched = this.matchTerminalPath(req.url);
    if (!matched) return false;
    if (this.closed) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return true;
    }

    const trustedOrigin = isTrustedOrigin(req.headers.origin, req.headers.host, this.allowedOrigins());
    const protocols = parseProtocols(req.headers["sec-websocket-protocol"]);
    if (!protocols.includes(TERMINAL_WS_PROTOCOL)) {
      rejectUpgrade(socket, 400, "Bad Request");
      return true;
    }
    const ticketProto = protocols.find((p) => p.startsWith(TERMINAL_WS_TICKET_PREFIX));
    if (!ticketProto) {
      rejectUpgrade(socket, trustedOrigin ? 401 : 403, trustedOrigin ? "Unauthorized" : "Forbidden");
      return true;
    }

    const token = ticketProto.slice(TERMINAL_WS_TICKET_PREFIX.length);
    const entry = this.consumeTicket(matched.terminalId, token, { requireDeviceGrant: !trustedOrigin });
    if (!entry) {
      rejectUpgrade(socket, trustedOrigin ? 401 : 403, trustedOrigin ? "Unauthorized" : "Forbidden");
      return true;
    }

    const term = this.terminals.get(matched.terminalId);
    if (!term || term.info.workspaceId !== entry.workspaceId) {
      rejectUpgrade(socket, 404, "Not Found");
      return true;
    }

    if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") {
      socket.setNoDelay(true);
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.attachSocket(ws, matched.terminalId, entry, matched.since);
    });
    return true;
  }

  private attachSocket(ws: WebSocket, terminalId: string, ticket: TerminalTicketEntry, since?: number): void {
    if (this.closed || !this.terminals.get(terminalId)) {
      try {
        ws.close(1001, "Terminal closed");
      } catch {
        // ignore
      }
      return;
    }

    this.activeSockets.add(ws);
    let termSockets = this.socketsByTerminal.get(terminalId);
    if (!termSockets) {
      termSockets = new Set();
      this.socketsByTerminal.set(terminalId, termSockets);
    }
    termSockets.add(ws);

    const bpToken = Symbol(`term-ws:${terminalId}`);
    const clientId = `ws:${++this.nextClientSeq}`;
    let closed = false;
    let paused = false;
    let unackedChars = 0;
    let lastClientActivityAt = this.now();
    let pauseStallTimer: NodeJS.Timeout | null = null;
    let detach: (() => void) | null = null;
    let unwatchDevice: (() => void) | undefined;

    const clearPauseTimer = () => {
      if (pauseStallTimer) {
        clearTimeout(pauseStallTimer);
        pauseStallTimer = null;
      }
    };

    const updateBackpressure = () => {
      if (closed) return;
      const buffered = ws.bufferedAmount;
      if (buffered > WS_HARD_BUFFERED_BYTES) {
        cleanup();
        try {
          ws.close(1008, "Terminal client stalled");
        } catch {
          // ignore
        }
        return;
      }
      if (!paused && (unackedChars >= WS_HIGH_WATER_CHARS || buffered >= WS_HIGH_WATER_BUFFERED_BYTES)) {
        paused = true;
        this.terminals.setBackpressure(terminalId, bpToken, true);
        clearPauseTimer();
        pauseStallTimer = setTimeout(() => {
          pauseStallTimer = null;
          if (closed || !paused) return;
          cleanup();
          try {
            ws.close(1008, "Terminal backpressure timeout");
          } catch {
            // ignore
          }
        }, WS_PAUSED_STALL_TIMEOUT_MS);
        pauseStallTimer.unref?.();
      } else if (paused && unackedChars <= WS_LOW_WATER_CHARS && buffered <= WS_LOW_WATER_BUFFERED_BYTES) {
        paused = false;
        clearPauseTimer();
        this.terminals.setBackpressure(terminalId, bpToken, false);
      }
    };

    const pingTimer = setInterval(() => {
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      if (this.now() - lastClientActivityAt > WS_IDLE_DEAD_MS) {
        cleanup();
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      try {
        ws.send(TERMINAL_WS_PING_PACKET, { binary: true }, () => {});
      } catch {
        // ignore send errors during close
      }
    }, WS_PING_INTERVAL_MS);
    pingTimer.unref?.();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      clearPauseTimer();
      if (paused) {
        paused = false;
        this.terminals.setBackpressure(terminalId, bpToken, false);
      }
      this.terminals.releaseSizeOwner(terminalId, clientId);
      detach?.();
      detach = null;
      unwatchDevice?.();
      unwatchDevice = undefined;
      this.activeSockets.delete(ws);
      const set = this.socketsByTerminal.get(terminalId);
      if (set) {
        set.delete(ws);
        if (set.size === 0) this.socketsByTerminal.delete(terminalId);
      }
    };

    if (ticket.deviceGrantId) {
      const liveGrant = this.devices.liveGrant(ticket.deviceGrantId);
      if (!liveGrant) {
        cleanup();
        try {
          ws.close(1008, "Device access revoked");
        } catch {
          // ignore
        }
        return;
      }
      unwatchDevice = this.devices.watch(liveGrant, () => {
        cleanup();
        try {
          ws.close(1008, "Device access revoked");
        } catch {
          // ignore
        }
      });
    }

    const sendPacket = (pkt: Uint8Array, trackedChars = 0) => {
      if (closed || ws.readyState !== WebSocket.OPEN) return;
      if (trackedChars > 0) unackedChars += trackedChars;
      try {
        ws.send(pkt, { binary: true }, () => {
          if (!closed && paused) updateBackpressure();
        });
      } catch {
        cleanup();
        return;
      }
      updateBackpressure();
    };

    ws.on("message", (raw, isBinary) => {
      if (closed || !isBinary) return;
      lastClientActivityAt = this.now();
      const packet = decodeTerminalClientPacket(rawDataToUint8Array(raw), MAX_INPUT_BYTES);
      if (!packet) return;
      if (packet.type === "input") {
        if (!ticket.writable || !packet.data) return;
        if (packet.data.length > TERMINAL_INPUT_MAX_LENGTH) return;
        this.terminals.claimSize(terminalId, clientId);
        this.terminals.write(terminalId, packet.data);
      } else if (packet.type === "resize") {
        if (!ticket.writable) return;
        this.terminals.resize(terminalId, packet.cols, packet.rows, {
          clientId,
          claim: packet.claim ?? true,
        });
      } else if (packet.type === "ack") {
        unackedChars = Math.max(0, unackedChars - packet.chars);
        updateBackpressure();
      } else if (packet.type === "ping") {
        sendPacket(TERMINAL_WS_PONG_PACKET);
      } else if (packet.type === "pong") {
        // Activity timestamp already refreshed above.
      }
    });

    ws.on("pong", () => {
      lastClientActivityAt = this.now();
    });

    ws.on("close", cleanup);
    ws.on("error", cleanup);

    try {
      detach = this.terminals.attach(
        terminalId,
        (m) => {
          if (closed || ws.readyState !== WebSocket.OPEN) return;
          if (m.type === "data") {
            if (m.data.length > REPLAY_CHUNK_CHARS) {
              for (const chunk of chunkReplay(m.data, m.cursor)) {
                sendPacket(encodeTerminalDataPacket(chunk.cursor, chunk.data), chunk.data.length);
              }
            } else {
              sendPacket(encodeTerminalDataPacket(m.cursor, m.data), m.data.length);
            }
          } else {
            const pkt = encodeTerminalExitPacket(m.exitCode, m.cursor);
            try {
              ws.send(pkt, { binary: true }, () => {
                cleanup();
                try {
                  if (ws.readyState === WebSocket.OPEN) ws.close(1000, "Terminal exited");
                } catch {
                  // ignore
                }
              });
            } catch {
              cleanup();
            }
          }
        },
        since !== undefined ? { since } : undefined,
      );
    } catch {
      cleanup();
      try {
        ws.close(1001, "Terminal not found");
      } catch {
        // ignore
      }
    }
  }

  closeForTerminal(terminalId: string): void {
    const set = this.socketsByTerminal.get(terminalId);
    if (!set) return;
    for (const ws of [...set]) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1001, "Terminal closed");
        }
      } catch {
        // ignore
      }
    }
  }

  shutdown(): void {
    this.closed = true;
    this.tickets.clear();
    for (const ws of [...this.activeSockets]) {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1001, "Host shutting down");
        }
      } catch {
        // ignore
      }
    }
    this.activeSockets.clear();
    this.socketsByTerminal.clear();
    this.wss.close();
  }
}
