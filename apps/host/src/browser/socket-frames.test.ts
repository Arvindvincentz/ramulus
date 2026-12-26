import { encodeBrowserFrame } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { BrowserScreencastFrame } from "./driver.ts";
import { BrowserSocketFrames } from "./socket-frames.ts";

afterEach(() => {
  vi.useRealTimers();
});

function viewer(hz: 60 | 90 | 120 | null) {
  const sent: Uint8Array[] = [];
  const callbacks: (() => void)[] = [];
  const socket = {
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    send(packet: Uint8Array, _options: unknown, done: () => void) {
      sent.push(packet);
      callbacks.push(done);
    },
  };
  const frames = new BrowserSocketFrames(socket as unknown as WebSocket);
  frames.setRate(hz);
  return { frames, sent, socket, callbacks };
}

function frame(seq: number): BrowserScreencastFrame {
  return {
    timestamp: seq,
    width: 1280,
    height: 800,
    mime: "image/jpeg",
    dataBase64: Buffer.from([seq]).toString("base64"),
  };
}

it("shares framing, defers conversion and sends the most recent JPEG when only the slow viewer drains", () => {
  vi.useFakeTimers();
  const slow = viewer(60);
  const fast = viewer(120);
  slow.socket.bufferedAmount = 600_000;
  const first = frame(1);
  expect(slow.frames.push(first)).toBe(false);
  expect(fast.frames.push(first)).toBe(true);
  expect(fast.sent[0]).toBe(slow.sent[0]);
  const read = vi.fn(() => Buffer.from([2]));
  slow.frames.push({
    ...frame(2),
    get jpeg() {
      return read();
    },
  });
  for (let seq = 3; seq <= 120; seq++) {
    vi.advanceTimersByTime(9);
    const capture = frame(seq);
    slow.frames.push(capture);
    fast.frames.push(capture);
  }
  expect(read).not.toHaveBeenCalled();
  expect(slow.sent).toHaveLength(1);
  expect(fast.sent).toHaveLength(119);
  slow.socket.bufferedAmount = 0;
  slow.callbacks[0]!();
  expect(slow.sent).toHaveLength(2);
  expect(slow.sent[1]).toBe(fast.sent.at(-1));
  expect(slow.sent[1]?.[8]).toBe(120);
});

it("never replays a pending JPEG over a newer codec, after disconnect, or through a closed socket", () => {
  vi.useFakeTimers();
  const { frames, sent } = viewer(60);
  frames.push(frame(1));
  frames.push(frame(2));
  frames.discardPending();
  vi.advanceTimersByTime(20);
  expect(sent).toHaveLength(1);
  frames.push(frame(3));
  frames.push(frame(4));
  frames.close();
  vi.runAllTimers();
  expect(frames.push(frame(5))).toBe(false);
  expect(sent.map((packet) => packet[8])).toEqual([1, 3]);
});

it("does not pace an already paced bridge twice", () => {
  vi.useFakeTimers();
  const { frames, sent } = viewer(null);
  for (let seq = 0; seq < 5; seq++) frames.push(frame(seq));
  expect(sent).toHaveLength(5);
});

it("keeps the validated bridge packet through a slow socket drain", () => {
  const { frames, sent, socket, callbacks } = viewer(null);
  socket.bufferedAmount = 600_000;
  frames.push(frame(1));
  const packet = encodeBrowserFrame(new Uint8Array([2]), 1280, 800);
  frames.push({ ...frame(2), jpeg: packet.subarray(8), jpegPacket: packet });
  expect(sent).toHaveLength(1);
  socket.bufferedAmount = 0;
  callbacks[0]!();
  expect(sent[1]).toBe(packet);
});
