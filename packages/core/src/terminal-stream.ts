// Binary WebSocket framing for interactive terminals (`ramulus-terminal-v1`).
// Avoids JSON escaping bloat on ANSI/TUI escape sequences (e.g. `\x1b` -> `\u001b`)
// and multiplexes PTY output, keystrokes, resize, credit ACKs, and keepalives on one socket.

export const TERMINAL_WS_PROTOCOL = "ramulus-terminal-v1";
export const TERMINAL_WS_TICKET_PREFIX = "ramulus-terminal-ticket.";

export const TERMINAL_WS_PKT_DATA = 0x01;
export const TERMINAL_WS_PKT_EXIT = 0x02;
export const TERMINAL_WS_PKT_PING = 0x03;
export const TERMINAL_WS_PKT_PONG = 0x04;

export const TERMINAL_WS_PKT_INPUT = 0x11;
export const TERMINAL_WS_PKT_RESIZE = 0x12;
export const TERMINAL_WS_PKT_ACK = 0x13;
export const TERMINAL_WS_PKT_CLIENT_PING = 0x14;
export const TERMINAL_WS_PKT_CLIENT_PONG = 0x15;

const NULL_EXIT_CODE = -2147483648; // INT32_MIN sentinel for null exitCode
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export type TerminalServerPacket =
  | { type: "data"; cursor: number; data: string }
  | { type: "exit"; exitCode: number | null; cursor: number }
  | { type: "ping" }
  | { type: "pong" };

export type TerminalClientPacket =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number; claim?: boolean }
  | { type: "ack"; chars: number }
  | { type: "ping" }
  | { type: "pong" };

export const TERMINAL_WS_PING_PACKET = new Uint8Array([TERMINAL_WS_PKT_PING]);
export const TERMINAL_WS_PONG_PACKET = new Uint8Array([TERMINAL_WS_PKT_PONG]);
export const TERMINAL_WS_CLIENT_PING_PACKET = new Uint8Array([TERMINAL_WS_PKT_CLIENT_PING]);
export const TERMINAL_WS_CLIENT_PONG_PACKET = new Uint8Array([TERMINAL_WS_PKT_CLIENT_PONG]);

export function encodeTerminalDataPacket(cursor: number, data: string): Uint8Array<ArrayBuffer> {
  const payload = textEncoder.encode(data);
  const out = new Uint8Array(9 + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = TERMINAL_WS_PKT_DATA;
  view.setFloat64(1, Number.isFinite(cursor) && cursor >= 0 ? cursor : 0, true);
  out.set(payload, 9);
  return out;
}

export function encodeTerminalExitPacket(exitCode: number | null, cursor: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(13);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = TERMINAL_WS_PKT_EXIT;
  view.setInt32(1, exitCode === null || !Number.isFinite(exitCode) ? NULL_EXIT_CODE : Math.trunc(exitCode), true);
  view.setFloat64(5, Number.isFinite(cursor) && cursor >= 0 ? cursor : 0, true);
  return out;
}

export function decodeTerminalServerPacket(raw: Uint8Array): TerminalServerPacket | null {
  if (raw.byteLength < 1) return null;
  const kind = raw[0];
  if (kind === TERMINAL_WS_PKT_DATA) {
    if (raw.byteLength < 9) return null;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const cursor = view.getFloat64(1, true);
    if (!Number.isFinite(cursor) || cursor < 0) return null;
    const data = raw.byteLength > 9 ? textDecoder.decode(raw.subarray(9)) : "";
    return { type: "data", cursor, data };
  }
  if (kind === TERMINAL_WS_PKT_EXIT) {
    if (raw.byteLength < 13) return null;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const code = view.getInt32(1, true);
    const cursor = view.getFloat64(5, true);
    if (!Number.isFinite(cursor) || cursor < 0) return null;
    return { type: "exit", exitCode: code === NULL_EXIT_CODE ? null : code, cursor };
  }
  if (kind === TERMINAL_WS_PKT_PING) return { type: "ping" };
  if (kind === TERMINAL_WS_PKT_PONG) return { type: "pong" };
  return null;
}

export function encodeTerminalInputPacket(data: string): Uint8Array<ArrayBuffer> {
  const payload = textEncoder.encode(data);
  const out = new Uint8Array(1 + payload.byteLength);
  out[0] = TERMINAL_WS_PKT_INPUT;
  out.set(payload, 1);
  return out;
}

export function encodeTerminalResizePacket(cols: number, rows: number, claim = true): Uint8Array<ArrayBuffer> {
  // 6-byte wire format: `[kind, cols_u16le, rows_u16le, flags]` (bit 0 = claim size ownership).
  // Backwards-compatible with older 5-byte decoders (which ignore trailing flags) and legacy 5-byte encoders.
  const out = new Uint8Array(6);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = TERMINAL_WS_PKT_RESIZE;
  view.setUint16(1, Math.max(1, Math.min(1000, Math.round(cols))), true);
  view.setUint16(3, Math.max(1, Math.min(1000, Math.round(rows))), true);
  out[5] = claim ? 1 : 0;
  return out;
}

export function encodeTerminalAckPacket(chars: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(5);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = TERMINAL_WS_PKT_ACK;
  view.setUint32(1, Math.max(0, Math.min(0xffffffff, Math.floor(chars))) >>> 0, true);
  return out;
}

export function decodeTerminalClientPacket(raw: Uint8Array, maxInputBytes: number): TerminalClientPacket | null {
  if (raw.byteLength < 1) return null;
  const kind = raw[0];
  if (kind === TERMINAL_WS_PKT_INPUT) {
    if (raw.byteLength - 1 > maxInputBytes) return null;
    const data = raw.byteLength > 1 ? textDecoder.decode(raw.subarray(1)) : "";
    return { type: "input", data };
  }
  if (kind === TERMINAL_WS_PKT_RESIZE) {
    if (raw.byteLength < 5) return null;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const cols = view.getUint16(1, true);
    const rows = view.getUint16(3, true);
    if (cols < 1 || cols > 1000 || rows < 1 || rows > 1000) return null;
    const claim = raw.byteLength >= 6 ? ((raw[5] ?? 1) & 0x01) !== 0 : true;
    return { type: "resize", cols, rows, claim };
  }
  if (kind === TERMINAL_WS_PKT_ACK) {
    if (raw.byteLength < 5) return null;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const chars = view.getUint32(1, true);
    return { type: "ack", chars };
  }
  if (kind === TERMINAL_WS_PKT_CLIENT_PING) return { type: "ping" };
  if (kind === TERMINAL_WS_PKT_CLIENT_PONG) return { type: "pong" };
  return null;
}
