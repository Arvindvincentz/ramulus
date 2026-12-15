import {
  decodeTerminalClientPacket,
  encodeTerminalDataPacket,
  encodeTerminalExitPacket,
  TERMINAL_WS_PING_PACKET,
  TERMINAL_WS_PROTOCOL,
  TERMINAL_WS_TICKET_PREFIX,
} from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { HostRequestError } from "./errors.ts";
import { connectTerminalSession } from "./terminal-socket.ts";

class MockSocket extends EventTarget {
  static lastUrl = "";
  static lastProtocols: string | string[] | undefined;
  static instances: MockSocket[] = [];
  readyState = 0;
  binaryType = "blob";
  sent: Uint8Array[] = [];

  constructor(url: string, protocols?: string | string[]) {
    super();
    MockSocket.lastUrl = url;
    MockSocket.lastProtocols = protocols;
    MockSocket.instances.push(this);
  }

  send(data: ArrayBufferView | ArrayBuffer | string) {
    if (data instanceof Uint8Array) this.sent.push(new Uint8Array(data));
    else if (ArrayBuffer.isView(data)) this.sent.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    else if (data instanceof ArrayBuffer) this.sent.push(new Uint8Array(data));
  }

  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }

  simulateOpen() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  simulateMessage(bytes: Uint8Array) {
    this.dispatchEvent(
      new MessageEvent("message", {
        data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      }),
    );
  }

  simulateErrorAndClose() {
    this.readyState = 3;
    this.dispatchEvent(new Event("error"));
    this.dispatchEvent(new Event("close"));
  }
}

describe("connectTerminalSession", () => {
  it("uses full-duplex binary WebSocket on direct routes with ticket subprotocol, buffered resize, input, ack, and pong", async () => {
    MockSocket.instances = [];
    const onOpen = vi.fn();
    const onData = vi.fn();
    const onExit = vi.fn();
    const httpInput = vi.fn(async () => {});
    const httpResize = vi.fn(async () => {});

    const conn = connectTerminalSession(
      "term-1",
      { onOpen, onData, onExit },
      {
        getBaseUrl: () => "http://127.0.0.1:4317",
        issueTicket: async () => ({
          ticket: "secret-ticket-token-1234567890",
          expiresAt: Date.now() + 30_000,
          wsPath: "/api/terminals/term-1/ws",
          writable: true,
        }),
        sseStream: () => {
          throw new Error("SSE should not be invoked when WS opens");
        },
        httpInput,
        httpResize,
      },
      { since: 42, WebSocketImpl: MockSocket as unknown as typeof WebSocket },
    );

    // Resize called during handshake is queued and flushed on open.
    await conn.resize(120, 40);
    await vi.waitFor(() => expect(MockSocket.instances.length).toBe(1));
    const sock = MockSocket.instances[0]!;
    expect(MockSocket.lastUrl).toBe("ws://127.0.0.1:4317/api/terminals/term-1/ws?since=42");
    expect(MockSocket.lastProtocols).toEqual([
      TERMINAL_WS_PROTOCOL,
      `${TERMINAL_WS_TICKET_PREFIX}secret-ticket-token-1234567890`,
    ]);
    expect(sock.binaryType).toBe("arraybuffer");

    sock.simulateOpen();
    expect(conn.mode).toBe("ws");
    expect(onOpen).toHaveBeenCalledWith("ws");
    expect(httpResize).not.toHaveBeenCalled();
    expect(decodeTerminalClientPacket(sock.sent[0]!, 65536)).toEqual({
      type: "resize",
      cols: 120,
      rows: 40,
      claim: true,
    });

    await conn.resize(80, 24, { claim: false });
    expect(decodeTerminalClientPacket(sock.sent[1]!, 65536)).toEqual({
      type: "resize",
      cols: 80,
      rows: 24,
      claim: false,
    });

    await conn.sendInput("echo hi\r");
    expect(httpInput).not.toHaveBeenCalled();
    expect(decodeTerminalClientPacket(sock.sent[2]!, 65536)).toEqual({ type: "input", data: "echo hi\r" });

    sock.simulateMessage(encodeTerminalDataPacket(50, "hi\r\n"));
    expect(onData).toHaveBeenCalledWith("hi\r\n", 50);

    // Server ping triggers client pong without hitting HTTP.
    sock.simulateMessage(TERMINAL_WS_PING_PACKET);
    expect(decodeTerminalClientPacket(sock.sent[3]!, 65536)).toEqual({ type: "pong" });

    // Credit ACK flushes immediately once reaching 8192 chars.
    conn.ack(9000);
    expect(decodeTerminalClientPacket(sock.sent[4]!, 65536)).toEqual({ type: "ack", chars: 9000 });

    sock.simulateMessage(encodeTerminalExitPacket(0, 50));
    expect(onExit).toHaveBeenCalledWith(0, 50);
    conn.close();
  });

  it("falls back smoothly to SSE + HTTP when WS fails before open or on Relay routes", async () => {
    MockSocket.instances = [];
    const onOpen = vi.fn();
    const onData = vi.fn();
    const onExit = vi.fn();
    const httpInput = vi.fn(async () => {});
    const httpResize = vi.fn(async () => {});

    const conn = connectTerminalSession(
      "term-2",
      { onOpen, onData, onExit },
      {
        getBaseUrl: () => "http://127.0.0.1:4317",
        issueTicket: async () => ({
          ticket: "ticket-fallback-1234567890123456",
          expiresAt: Date.now() + 30_000,
          wsPath: "/api/terminals/term-2/ws",
        }),
        sseStream: async function* (_id, _sig, opts) {
          opts?.onOpen?.();
          yield { type: "data", data: "from-sse", cursor: 8 };
          yield { type: "exit", exitCode: 0 };
        },
        httpInput,
        httpResize,
      },
      { WebSocketImpl: MockSocket as unknown as typeof WebSocket },
    );

    await vi.waitFor(() => expect(MockSocket.instances.length).toBe(1));
    MockSocket.instances[0]!.simulateErrorAndClose();

    await vi.waitFor(() => expect(onExit).toHaveBeenCalledWith(0));
    expect(onOpen).toHaveBeenCalledWith("sse");
    expect(onData).toHaveBeenCalledWith("from-sse", 8);
    expect(conn.mode).toBe("sse");
    await conn.sendInput("x");
    expect(httpInput).toHaveBeenCalledWith("term-2", "x");
    conn.close();
  });

  it("propagates terminal 404 not_found immediately without falling back to SSE", async () => {
    const onClose = vi.fn();
    const sseStream = vi.fn();

    const conn = connectTerminalSession(
      "term-gone",
      { onData: () => {}, onExit: () => {}, onClose },
      {
        getBaseUrl: () => "http://127.0.0.1:4317",
        issueTicket: async () => {
          throw new HostRequestError(404, "not_found", "Terminal is closed");
        },
        sseStream: sseStream as never,
        httpInput: async () => {},
        httpResize: async () => {},
      },
      { WebSocketImpl: MockSocket as unknown as typeof WebSocket },
    );

    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    const err = onClose.mock.calls[0]?.[0];
    expect(err).toBeInstanceOf(HostRequestError);
    expect((err as HostRequestError).status).toBe(404);
    expect(sseStream).not.toHaveBeenCalled();
    conn.close();
  });
});
