import { describe, expect, it, vi } from "vitest";
import { readSse } from "./sse.ts";

describe("readSse", () => {
  it("parses split UTF-8, CRLF, CR and LF, retaining the last event ID", async () => {
    const input = new TextEncoder().encode(
      "\uFEFFid: 1\r\nevent: host\r\ndata: 你好\r\ndata: world\r\n\r\n" +
        "event: unused\r\r: ping\r\rid: ignored\0id\rdata: café\r\r" +
        "id\nevent:\ndata:\n\ndata: incomplete\n",
    );
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of input) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    const messages = [];
    for await (const message of readSse(body)) messages.push(message);
    expect(messages).toEqual([
      { event: "host", data: "你好\nworld", id: "1" },
      { event: "message", data: "café", id: "1" },
      { event: "message", data: "", id: "" },
    ]);
  });

  it("cancels a stream when the consumer exits early", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: first\n\n"));
      },
      cancel,
    });
    for await (const message of readSse(body)) {
      expect(message.data).toBe("first");
      break;
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it.each(["before reading", "during a read"])("cancels a quiet stream when aborted %s", async (when) => {
    const abort = new AbortController();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    if (when === "before reading") abort.abort();
    const next = readSse(body, abort.signal).next();
    if (when === "during a read") abort.abort();
    expect(await next).toEqual({ done: true, value: undefined });
    expect(cancel).toHaveBeenCalledOnce();
    expect(body.locked).toBe(false);
  });

  it("invokes onHeartbeat on SSE comment lines without yielding data messages", async () => {
    const onHeartbeat = vi.fn();
    const onComment = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": connected\n\n: ping\n\nevent: host\ndata: {}\n\n: ping\n\n"));
        controller.close();
      },
    });
    const messages = [];
    for await (const msg of readSse(body, undefined, { onHeartbeat, onComment })) messages.push(msg);
    expect(messages).toEqual([{ event: "host", data: "{}", id: null }]);
    expect(onHeartbeat).toHaveBeenCalledTimes(3);
    expect(onComment.mock.calls).toEqual([[": connected"], [": ping"], [": ping"]]);
  });
});
