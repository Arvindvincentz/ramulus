import { MUX_FRAME, RelayHttpChannel, RelayMux, SocketStream } from "@ramulus/relay-transport";
import { describe, expect, it, vi } from "vitest";

class FakeWebSocket extends EventTarget {
  readyState = WebSocket.OPEN;
  bufferedAmount = 0;
  sent: Uint8Array[] = [];
  peer: FakeWebSocket | null = null;

  send(data: Uint8Array) {
    const copy = Uint8Array.from(data);
    this.sent.push(copy);
    if (this.peer && this.peer.readyState === WebSocket.OPEN) {
      const target = this.peer;
      queueMicrotask(() => {
        if (target.readyState === WebSocket.OPEN) {
          target.dispatchEvent(new MessageEvent("message", { data: copy.buffer.slice(0) }));
        }
      });
    } else {
      this.bufferedAmount += copy.byteLength;
    }
  }

  close() {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
    const target = this.peer;
    if (target && target.readyState === WebSocket.OPEN) {
      queueMicrotask(() => target.close());
    }
  }
}

function createConnectedPair(signal: AbortSignal) {
  const wsA = new FakeWebSocket();
  const wsB = new FakeWebSocket();
  wsA.peer = wsB;
  wsB.peer = wsA;
  const clientStream = new SocketStream(wsA as unknown as WebSocket, "outbound", signal);
  const hostStream = new SocketStream(wsB as unknown as WebSocket, "inbound", signal);
  return { wsA, wsB, clientStream, hostStream };
}

function decodeWireFrameTypes(frames: Uint8Array[]): number[] {
  const joined = Buffer.concat(frames);
  const types: number[] = [];
  let offset = 0;
  while (offset + 5 <= joined.length) {
    const type = joined[offset]!;
    const len = joined.readUInt32BE(offset + 1);
    types.push(type);
    offset += 5 + len;
  }
  return types;
}

describe("RelayHttpChannel & SocketStream unit behavior", () => {
  it("sends bodyless GET as a single FIN head frame without extra end/ack round trip", async () => {
    const ac = new AbortController();
    const { wsA, clientStream, hostStream } = createConnectedPair(ac.signal);
    const clientChannel = new RelayHttpChannel(clientStream);
    const hostChannel = new RelayHttpChannel(hostStream);

    const serverTask = (async () => {
      const req = await hostChannel.receiveRequest(ac.signal);
      expect(req.method).toBe("GET");
      expect(req.headers.get("accept-encoding")).toBe("gzip");
      await hostChannel.sendResponse(new Response("ok", { status: 200 }), ac.signal);
    })();

    await clientChannel.sendRequest(new Request("https://ramulus.invalid/api/ping", { method: "GET" }), ac.signal);
    // Client sent ONLY 1 head frame (type 1) before response — no frame.end (type 3)!
    expect(decodeWireFrameTypes(wsA.sent)).toEqual([1]);

    const res = await clientChannel.receiveResponse("GET", () => void clientStream.close(), ac.signal);
    expect(await res.text()).toBe("ok");
    await serverTask;
  });

  it("coalesces byte-credit ACKs (~1 per 128 KiB) rather than 1 ACK per chunk", async () => {
    const ac = new AbortController();
    const { wsB, clientStream, hostStream } = createConnectedPair(ac.signal);
    const clientChannel = new RelayHttpChannel(clientStream);
    const hostChannel = new RelayHttpChannel(hostStream);
    const body = new Uint8Array(640 * 1024);
    body.fill(0xab);

    const serverTask = (async () => {
      const req = await hostChannel.receiveRequest(ac.signal);
      const got = new Uint8Array(await req.arrayBuffer());
      expect(got.byteLength).toBe(body.byteLength);
      await hostChannel.sendResponse(new Response("done"), ac.signal);
    })();

    await clientChannel.sendRequest(
      new Request("https://ramulus.invalid/api/upload", { method: "POST", body }),
      ac.signal,
    );
    const res = await clientChannel.receiveResponse("POST", () => void clientStream.close(), ac.signal);
    expect(await res.text()).toBe("done");
    await serverTask;

    // 640 KiB / 60 KiB = 11 data frames; with 128 KiB coalescing threshold, host emits <= 5 credit ACKs (type 4).
    const hostFrameTypes = decodeWireFrameTypes(wsB.sent);
    const ackCount = hostFrameTypes.filter((t) => t === 4).length;
    expect(ackCount).toBeGreaterThanOrEqual(3);
    expect(ackCount).toBeLessThanOrEqual(5);
  });

  it("waits for SocketStream drain under bufferedAmount pressure and aborts if peer stays permanently stalled", async () => {
    // 1. Transient congestion: waits for bufferedAmount to drain and flushes queued chunk.
    const ws1 = new FakeWebSocket();
    ws1.bufferedAmount = 60_000;
    const ac1 = new AbortController();
    const stream1 = new SocketStream(ws1 as unknown as WebSocket, "outbound", ac1.signal, {
      maxWriteBufferLength: 64 * 1024,
      drainPollMs: 5,
      drainTimeoutMs: 500,
    });
    const chunk = new Uint8Array(10_000).fill(7);
    expect(stream1.send(chunk)).toBe(false);
    expect(ws1.sent).toHaveLength(0);
    let drained = false;
    const drainPromise = stream1.onDrain().then(() => {
      drained = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(drained).toBe(false);
    // Simulate OS TCP socket draining
    ws1.bufferedAmount = 0;
    await drainPromise;
    expect(drained).toBe(true);
    expect(ws1.sent).toHaveLength(1);
    expect(ws1.sent[0]).toEqual(chunk);
    await stream1.close();

    // 2. Permanent stall: aborts with "Relay output buffer full" after drainTimeoutMs.
    const ws2 = new FakeWebSocket();
    ws2.bufferedAmount = 60_000;
    const ac2 = new AbortController();
    const stream2 = new SocketStream(ws2 as unknown as WebSocket, "outbound", ac2.signal, {
      maxWriteBufferLength: 64 * 1024,
      drainPollMs: 5,
      drainTimeoutMs: 50,
    });
    expect(stream2.send(new Uint8Array(10_000))).toBe(false);
    await expect(stream2.onDrain()).rejects.toThrow("Relay output buffer full");
    expect(stream2.status).toBe("aborted");
  });

  it("RelayMux packs small JSON requests and responses into single INLINE frames (2 frames total vs 5 in v1)", async () => {
    const ac = new AbortController();
    const { wsA, wsB, clientStream, hostStream } = createConnectedPair(ac.signal);
    const clientMux = new RelayMux(clientStream);
    const hostMux = new RelayMux(hostStream);
    hostMux.serve(async (req) => {
      const body = await req.json();
      return Response.json({ echoed: body });
    });

    const res = await clientMux.request(
      new Request("https://ramulus.invalid/api/echo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ hello: "world" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ echoed: { hello: "world" } });

    // Exactly 1 INLINE frame up (type 6) and 1 INLINE frame down (type 6)!
    expect(wsA.sent).toHaveLength(1);
    expect(wsA.sent[0]![4]).toBe(MUX_FRAME.inline);
    expect(wsB.sent).toHaveLength(1);
    expect(wsB.sent[0]![4]).toBe(MUX_FRAME.inline);
    await clientMux.close();
    await hostMux.close();
  });

  it("coalesces queued interactive mux records into one bounded Noise write", async () => {
    const ac = new AbortController();
    const { wsA, wsB, clientStream, hostStream } = createConnectedPair(ac.signal);
    const clientMux = new RelayMux(clientStream);
    const hostMux = new RelayMux(hostStream);
    hostMux.serve(() => new Response("ok"));

    const requests = Array.from({ length: 24 }, (_, index) =>
      clientMux.request(new Request(`https://ramulus.invalid/api/interactive/${index}`)),
    );
    const responses = await Promise.all(requests);
    expect(await Promise.all(responses.map((response) => response.text()))).toEqual(Array(24).fill("ok"));

    // Every request and response is a small mux record. The scheduler should
    // carry several records in one <=16 KiB Noise write instead of emitting
    // one transport write per HTTP operation.
    expect(wsA.sent.length).toBeLessThan(24);
    expect(wsB.sent.length).toBeLessThan(24);
    expect(Math.max(...wsA.sent.map((frame) => frame.byteLength))).toBeLessThanOrEqual(16 * 1024);
    expect(Math.max(...wsB.sent.map((frame) => frame.byteLength))).toBeLessThanOrEqual(16 * 1024);
    expect(clientMux.getStats().coalescedWriteBatches).toBeGreaterThan(0);
    expect(hostMux.getStats().coalescedWriteBatches).toBeGreaterThan(0);

    await clientMux.close();
    await hostMux.close();
  });

  it("prioritizes small writes after a drain and gives queued bulk streams bounded turns", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const { wsA, clientStream, hostStream } = createConnectedPair(ac.signal);
    const client = new RelayMux(clientStream);
    const host = new RelayMux(hostStream);
    const received: string[] = [];
    host.serve(async (req) => {
      received.push(new URL(req.url).pathname);
      return Response.json((await req.arrayBuffer()).byteLength);
    });
    const send = async (path: string, bytes: number) => {
      const req = new Request(`https://ramulus.invalid/api/${path}`, {
        method: "POST",
        body: new Uint8Array(bytes),
      });
      const response = await client.request(req);
      expect(await response.json()).toBe(bytes);
    };
    try {
      wsA.bufferedAmount = 100 * 1024;
      const first = send("first", 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(clientStream.writableNeedsDrain).toBe(true);
      const bulk = [send("a", 50_000), send("b", 50_000)];
      await vi.advanceTimersByTimeAsync(1);
      const inputs = Array.from({ length: 20 }, (_, i) => send(`key-${i}`, 32));
      await vi.advanceTimersByTimeAsync(1);
      expect(received).toEqual(["/api/first"]);
      wsA.bufferedAmount = 0;
      await vi.advanceTimersByTimeAsync(20);
      await Promise.all([first, ...bulk, ...inputs]);
      expect(received.slice(1, 9)).toEqual(inputs.slice(0, 8).map((_, i) => `/api/key-${i}`));
      expect(received[9]).toBe("/api/a");
      expect(received[18]).toBe("/api/b");
      expect(wsA.sent.length).toBeLessThan(23);
      expect(wsA.sent.every((frame) => frame[4] === MUX_FRAME.inline)).toBe(true);
    } finally {
      ac.abort();
      vi.useRealTimers();
    }
  });

  it("keeps shared backpressure across cancellation and skips an aborted queued upload", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const { wsA, clientStream, hostStream } = createConnectedPair(ac.signal);
    const client = new RelayMux(clientStream);
    const host = new RelayMux(hostStream);
    const received: string[] = [];
    host.serve((req) => {
      const path = new URL(req.url).pathname;
      received.push(path);
      if (path === "/api/open") return new Response(new ReadableStream(), { headers: { "x-ramulus-stream": "1" } });
      return new Response("ok");
    });
    try {
      const opening = new AbortController();
      const queued = new AbortController();
      wsA.bufferedAmount = 100 * 1024;
      const open = await client.request(new Request("https://ramulus.invalid/api/open", { signal: opening.signal }));
      const upload = client.request(
        new Request("https://ramulus.invalid/api/upload", {
          method: "POST",
          body: new Uint8Array(50_000),
          signal: queued.signal,
        }),
      );
      const sibling = client.request(new Request("https://ramulus.invalid/api/sibling"));
      await vi.advanceTimersByTimeAsync(1);
      opening.abort();
      queued.abort();
      await expect(upload).rejects.toMatchObject({ name: "AbortError" });
      await expect(open.text()).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(20);
      expect(wsA.sent).toHaveLength(1);
      wsA.bufferedAmount = 0;
      await vi.advanceTimersByTimeAsync(20);
      expect(await (await sibling).text()).toBe("ok");
      expect(received).toEqual(["/api/open", "/api/sibling"]);
      expect(wsA.sent.filter((wire) => wire[4] === MUX_FRAME.reset)).toHaveLength(2);
      expect(client.activeStreamCount).toBe(0);
      expect(host.activeStreamCount).toBe(0);
    } finally {
      ac.abort();
      vi.useRealTimers();
    }
  });

  it("expands a socket window and retains it after a high-latency drain", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const socket = new FakeWebSocket();
    const stream = new SocketStream(socket as unknown as WebSocket, "outbound", ac.signal);
    const chunk = new Uint8Array(58 * 1024);
    try {
      expect(stream.send(chunk)).toBe(true);
      expect(stream.send(chunk)).toBe(false);
      socket.bufferedAmount = 0;
      await vi.advanceTimersByTimeAsync(10);
      expect(stream.send(chunk)).toBe(true);
      expect(stream.send(chunk)).toBe(true);
      expect(stream.send(chunk)).toBe(true);
      expect(stream.send(chunk)).toBe(false);
      await vi.advanceTimersByTimeAsync(40);
      socket.bufferedAmount = 0;
      await vi.advanceTimersByTimeAsync(10);
      expect(stream.send(chunk)).toBe(true);
      // A slow but progressing drain must not be mistaken for a congested
      // link and collapse the write window back to its cold-start size.
      expect(stream.send(chunk)).toBe(true);
    } finally {
      ac.abort();
      vi.useRealTimers();
    }
  });

  it("RelayMux forwards SSE chunks as the producer writes them", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const { wsB, clientStream, hostStream } = createConnectedPair(ac.signal);
    const clientMux = new RelayMux(clientStream);
    const hostMux = new RelayMux(hostStream);
    let events!: ReadableStreamDefaultController<Uint8Array>;
    hostMux.serve(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              events = controller;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );

    try {
      const res = await clientMux.request(new Request("https://ramulus.invalid/api/events"));
      const enc = new TextEncoder();
      events.enqueue(enc.encode(": connected\n\n"));
      await vi.advanceTimersByTimeAsync(1);
      events.enqueue(enc.encode("data: first\n\n"));
      await vi.advanceTimersByTimeAsync(1);
      events.enqueue(enc.encode("data: second\n\n"));
      await vi.advanceTimersByTimeAsync(1);
      expect(wsB.sent.map((frame) => frame[4])).toEqual([
        MUX_FRAME.head,
        MUX_FRAME.data,
        MUX_FRAME.data,
        MUX_FRAME.data,
      ]);
      events.close();
      expect(await res.text()).toBe(": connected\n\ndata: first\n\ndata: second\n\n");
    } finally {
      await clientMux.close();
      await hostMux.close();
      vi.useRealTimers();
    }
  });

  it("RelayMux strips x-ramulus-long-op and suspends client header-wait ioTimeoutMs while honoring req.signal", async () => {
    vi.useFakeTimers();
    const ac = new AbortController();
    const { clientStream, hostStream } = createConnectedPair(ac.signal);
    const clientMux = new RelayMux(clientStream, { ioTimeoutMs: 50 });
    const hostMux = new RelayMux(hostStream, { ioTimeoutMs: 50 });
    let seenLongOpHeader: string | null = "unset";
    let releaseHandler!: () => void;

    hostMux.serve(async (req) => {
      seenLongOpHeader = req.headers.get("x-ramulus-long-op");
      await new Promise<void>((resolve) => {
        releaseHandler = resolve;
      });
      return Response.json({ ok: true });
    });

    try {
      // 1. Long-running request survives well past ioTimeoutMs (50ms) and strips internal header.
      const pending = clientMux.request(
        new Request("https://ramulus.invalid/api/commands", {
          method: "POST",
          headers: { "content-type": "application/json", "x-ramulus-long-op": "1" },
          body: JSON.stringify({ type: "workspace.create" }),
        }),
      );
      await vi.advanceTimersByTimeAsync(250);
      expect(seenLongOpHeader).toBeNull();
      releaseHandler();
      const res = await pending;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });

      // 2. Caller AbortSignal still aborts a waiting long-running request immediately.
      const reqAbort = new AbortController();
      const abortedReq = clientMux.request(
        new Request("https://ramulus.invalid/api/commands", {
          method: "POST",
          headers: { "x-ramulus-long-op": "1" },
          body: "{}",
          signal: reqAbort.signal,
        }),
      );
      await vi.advanceTimersByTimeAsync(100);
      reqAbort.abort(new DOMException("Cancelled", "AbortError"));
      await expect(abortedReq).rejects.toThrow();
    } finally {
      await clientMux.close();
      await hostMux.close();
      vi.useRealTimers();
    }
  });
});
