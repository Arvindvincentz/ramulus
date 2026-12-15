import { describe, expect, it } from "vitest";
import {
  decodeTerminalClientPacket,
  decodeTerminalServerPacket,
  encodeTerminalAckPacket,
  encodeTerminalDataPacket,
  encodeTerminalExitPacket,
  encodeTerminalInputPacket,
  encodeTerminalResizePacket,
  TERMINAL_WS_CLIENT_PING_PACKET,
  TERMINAL_WS_CLIENT_PONG_PACKET,
  TERMINAL_WS_PING_PACKET,
  TERMINAL_WS_PONG_PACKET,
} from "./terminal-stream.ts";

describe("terminal binary stream protocol", () => {
  it("round-trips server data packets with ANSI escapes, CJK, and Nerd Font glyphs", () => {
    const sample = "\x1b[38;2;243;139;168m你好世界 󰀵 \x1b[0m\r\n";
    const encoded = encodeTerminalDataPacket(123456789, sample);
    expect(encoded.byteLength).toBe(9 + new TextEncoder().encode(sample).byteLength);
    expect(decodeTerminalServerPacket(encoded)).toEqual({
      type: "data",
      cursor: 123456789,
      data: sample,
    });
  });

  it("round-trips server exit packets with integer and null exit codes", () => {
    expect(decodeTerminalServerPacket(encodeTerminalExitPacket(0, 42))).toEqual({
      type: "exit",
      exitCode: 0,
      cursor: 42,
    });
    expect(decodeTerminalServerPacket(encodeTerminalExitPacket(130, 999))).toEqual({
      type: "exit",
      exitCode: 130,
      cursor: 999,
    });
    expect(decodeTerminalServerPacket(encodeTerminalExitPacket(null, 100))).toEqual({
      type: "exit",
      exitCode: null,
      cursor: 100,
    });
  });

  it("round-trips keepalive ping/pong packets", () => {
    expect(decodeTerminalServerPacket(TERMINAL_WS_PING_PACKET)).toEqual({ type: "ping" });
    expect(decodeTerminalServerPacket(TERMINAL_WS_PONG_PACKET)).toEqual({ type: "pong" });
    expect(decodeTerminalClientPacket(TERMINAL_WS_CLIENT_PING_PACKET, 1024)).toEqual({ type: "ping" });
    expect(decodeTerminalClientPacket(TERMINAL_WS_CLIENT_PONG_PACKET, 1024)).toEqual({ type: "pong" });
  });

  it("round-trips client input, resize, and ack packets and rejects oversized or malformed frames", () => {
    const input = encodeTerminalInputPacket("ls -la && echo 中文\r");
    expect(decodeTerminalClientPacket(input, 1024)).toEqual({
      type: "input",
      data: "ls -la && echo 中文\r",
    });
    expect(decodeTerminalClientPacket(input, 4)).toBeNull();

    const resize = encodeTerminalResizePacket(142, 48);
    expect(decodeTerminalClientPacket(resize, 1024)).toEqual({
      type: "resize",
      cols: 142,
      rows: 48,
      claim: true,
    });

    const passiveResize = encodeTerminalResizePacket(60, 20, false);
    expect(decodeTerminalClientPacket(passiveResize, 1024)).toEqual({
      type: "resize",
      cols: 60,
      rows: 20,
      claim: false,
    });

    // Legacy 5-byte resize packets from older clients still decode cleanly with `claim: true`.
    const legacyResize = resize.subarray(0, 5);
    expect(decodeTerminalClientPacket(legacyResize, 1024)).toEqual({
      type: "resize",
      cols: 142,
      rows: 48,
      claim: true,
    });

    const ack = encodeTerminalAckPacket(65536);
    expect(decodeTerminalClientPacket(ack, 1024)).toEqual({
      type: "ack",
      chars: 65536,
    });

    expect(decodeTerminalServerPacket(new Uint8Array())).toBeNull();
    expect(decodeTerminalServerPacket(new Uint8Array([0x01, 0x00]))).toBeNull();
    expect(decodeTerminalClientPacket(new Uint8Array([0x12, 0x00, 0x00, 0x00, 0x00]), 1024)).toBeNull();
    expect(decodeTerminalClientPacket(new Uint8Array([0xff]), 1024)).toBeNull();
  });
});
