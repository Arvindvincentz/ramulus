import { BROWSER_STREAM_TYPE, BrowserRoutes, encodeBrowserFrame, encodeBrowserVideoFrame } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { createBrowserClient } from "./browser-client.ts";

function captureSocket(opened: (url: string) => void): typeof WebSocket {
  return class extends EventTarget {
    constructor(url: string) {
      super();
      opened(url);
    }
    close() {}
  } as unknown as typeof WebSocket;
}

it.each([
  ["https://host.example", "", "wss://host.example"],
  ["https://web.example", "https://host.example", "wss://host.example"],
  ["https://web.example", "http://127.0.0.1:4317", "ws://127.0.0.1:4317"],
  ["https://web.example", "http://[::1]:4317", "ws://[::1]:4317"],
  ["http://web.example", "http://192.168.1.2:4317", "ws://192.168.1.2:4317"],
])("opens a Browser stream from %s to %s", async (page, baseUrl, expected) => {
  vi.stubGlobal("location", new URL(page));
  const streamPath = BrowserRoutes.stream("session");
  const request = vi.fn(async (_path: string) =>
    Response.json({ id: "ticket", sessionId: "session", wsPath: streamPath, expiresAt: Date.now() + 30_000 }),
  );
  const opened = vi.fn();
  const client = createBrowserClient({ baseUrl, request });
  const stream = client.connectStream!("session", { onFrame: vi.fn() }, { WebSocketImpl: captureSocket(opened) });
  try {
    await vi.waitFor(() => expect(opened).toHaveBeenCalledWith(`${expected}${streamPath}?ticket=ticket`));
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.lastCall?.[0]).toBe(BrowserRoutes.streamTicket("session"));
  } finally {
    stream.close();
    vi.unstubAllGlobals();
  }
});

it("keeps Browser frames and input on HTTP from HTTPS to LAN, then switches to WSS on a verified HTTPS route", async () => {
  vi.stubGlobal("location", new URL("https://web.example"));
  let origin = "http://192.168.1.2:4317";
  let restart!: () => void;
  const opened = vi.fn();
  const request = vi.fn(async (path: string) => {
    if (path.startsWith(BrowserRoutes.screenshot("s"))) return Response.json({ base64: "shot", mime: "image/jpeg" });
    if (path === BrowserRoutes.input("s")) return Response.json({ ok: true });
    return Response.json({
      id: "ticket",
      sessionId: "s",
      wsPath: BrowserRoutes.stream("s"),
      expiresAt: Date.now() + 30_000,
    });
  });
  const client = createBrowserClient({
    baseUrl: "https://ramulus-host.invalid",
    getDirectBaseUrl: () => origin,
    getRouteKind: () => "lan",
    onRouteChange: (fn) => {
      restart = fn;
    },
    request,
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("s", { onFrame }, { WebSocketImpl: captureSocket(opened) });
  try {
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ dataBase64: "shot" })));
    await stream.sendInput({ kind: "text", text: "hello" });
    expect(request.mock.calls.map(([path]) => path.split("?")[0])).toEqual([
      BrowserRoutes.screenshot("s"),
      BrowserRoutes.input("s"),
    ]);
    expect(opened).not.toHaveBeenCalled();
    origin = "https://host.example";
    restart();
    await vi.waitFor(() =>
      expect(opened).toHaveBeenCalledWith(`wss://host.example${BrowserRoutes.stream("s")}?ticket=ticket`),
    );
    origin = "http://host.local:4317";
    restart();
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(2));
    expect(opened).toHaveBeenCalledOnce();
    expect(request.mock.calls.filter(([path]) => path === BrowserRoutes.streamTicket("s"))).toHaveLength(1);
  } finally {
    stream.close();
    vi.unstubAllGlobals();
  }
});

it.each(["http://host.example/stream", "//other.example/stream"])(
  "falls back without sending a ticket to a different origin at %s",
  async (wsPath) => {
    const opened = vi.fn();
    const onFrame = vi.fn();
    const client = createBrowserClient({
      baseUrl: "https://host.example",
      request: async (path) =>
        path === BrowserRoutes.streamTicket("s")
          ? Response.json({ id: "ticket", sessionId: "s", wsPath, expiresAt: Date.now() + 30_000 })
          : Response.json({ base64: "shot", mime: "image/jpeg" }),
    });
    const stream = client.connectStream!("s", { onFrame }, { WebSocketImpl: captureSocket(opened) });
    try {
      await vi.waitFor(() => expect(onFrame).toHaveBeenCalled());
      expect(opened).not.toHaveBeenCalled();
    } finally {
      stream.close();
    }
  },
);

it("refreshes after Relay input even while a periodic screenshot is in flight", async () => {
  vi.useFakeTimers();
  let resolveOldShot!: (response: Response) => void;
  const oldShot = new Promise<Response>((resolve) => {
    resolveOldShot = resolve;
  });
  const shot = (base64: string) => Response.json({ base64, mime: "image/jpeg" });
  let shots = 0;
  const client = createBrowserClient({
    getRouteKind: () => "relay",
    request: async (path) => {
      if (path.startsWith(BrowserRoutes.screenshot("session"))) return ++shots === 1 ? oldShot : shot("new");
      expect(path).toBe(BrowserRoutes.input("session"));
      return Response.json({ ok: true });
    },
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("session", { onFrame });
  try {
    await stream.sendInput({ kind: "text", text: "typed" });
    await vi.advanceTimersByTimeAsync(250);
    expect(shots).toBe(1);
    resolveOldShot(shot("old"));
    await vi.advanceTimersByTimeAsync(0);
    expect(shots).toBe(2);
    expect(onFrame).toHaveBeenLastCalledWith(expect.objectContaining({ dataBase64: "new" }));
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it.each([
  { metered: true, cadence: 2_500 },
  { metered: false, cadence: 750 },
])("uses the Relay screenshot budget when metered=$metered", async ({ metered, cadence }) => {
  vi.useFakeTimers();
  const request = vi.fn(async (_path: string) =>
    Response.json({ base64: "shot", mime: "image/jpeg", width: 390, height: 844 }),
  );
  const streamRequest = vi.fn(async () => new Response(null, { status: 204 }));
  const client = createBrowserClient({
    getRouteKind: () => "relay",
    isRelayMetered: () => metered,
    request: (path) => (path === BrowserRoutes.streamHttp("session") ? streamRequest() : request(path)),
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("session", { onFrame });
  try {
    await vi.advanceTimersByTimeAsync(cadence - 1);
    expect(streamRequest).toHaveBeenCalledTimes(metered ? 0 : 1);
    expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ width: 390, height: 844 }));
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.every(([path]) => new URLSearchParams(path.split("?")[1]).has("quality"))).toBe(metered);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("upgrades once after the first authenticated screenshot confirms an unmetered route", async () => {
  vi.useFakeTimers();
  let metered = true;
  const streamRequest = vi.fn(async () => new Response(null, { status: 204 }));
  const client = createBrowserClient({
    getRouteKind: () => "relay",
    isRelayMetered: () => metered,
    request: async (path) => {
      if (path === BrowserRoutes.streamHttp("s")) return streamRequest();
      metered = false;
      return Response.json({ base64: "shot", mime: "image/jpeg" });
    },
  });
  const stream = client.connectStream!("s", { onFrame: vi.fn() });
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(streamRequest).toHaveBeenCalledOnce();
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("uses change-driven Relay JPEG frames, releasing a static stream while hidden and reopening on resume", async () => {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", doc);
  const jpeg = new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]);
  const packet = encodeBrowserFrame(jpeg, 1000, 600);
  const cancel = vi.fn();
  const request = vi.fn(async (path: string) => {
    expect(path).toBe(BrowserRoutes.streamHttp("s"));
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(packet.slice(0, 3));
          c.enqueue(packet.slice(3));
          c.enqueue(encodeBrowserFrame(new Uint8Array(), 0, 0));
        },
        cancel,
      }),
      { headers: { "content-type": BROWSER_STREAM_TYPE } },
    );
  });
  const client = createBrowserClient({ getRouteKind: () => "relay", isRelayMetered: () => false, request });
  const onFrame = vi.fn();
  const stream = client.connectStream!("s", { onFrame });
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(request).toHaveBeenCalledOnce();
    expect(onFrame).toHaveBeenCalledOnce();
    expect(onFrame).toHaveBeenCalledWith(
      expect.objectContaining({ jpeg, width: 500, height: 300, viewportWidth: 1000, viewportHeight: 600 }),
    );
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(cancel).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(2);
    expect(onFrame).toHaveBeenCalledTimes(2);
  } finally {
    stream.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
  expect(cancel).toHaveBeenCalledTimes(2);
});

it("cancels a silent stream, then resumes screenshot fallback without delaying continuous input", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const shots = vi.fn(async () => Response.json({ base64: "shot", mime: "image/jpeg" }));
  const client = createBrowserClient({
    getRouteKind: () => "relay",
    isRelayMetered: () => false,
    request: async (path) => {
      if (path === BrowserRoutes.streamHttp("s"))
        return new Response(new ReadableStream({ cancel }), { headers: { "content-type": BROWSER_STREAM_TYPE } });
      if (path === BrowserRoutes.input("s")) return Response.json({ ok: true });
      return shots();
    },
  });
  const stream = client.connectStream!("s", { onFrame: vi.fn() });
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cancel).toHaveBeenCalledOnce();
    expect(shots).toHaveBeenCalledOnce();
    for (let i = 0; i < 5; i++) {
      await stream.sendInput({ kind: "text", text: "a" });
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(shots).toHaveBeenCalledTimes(2);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("negotiates H.264 capabilities, demultiplexes binary H.264 + JPEG frames, and surfaces stream_mode", async () => {
  const sent: string[] = [];
  let wsInstance: FakeWs | null = null;
  class FakeWs extends EventTarget {
    binaryType = "blob";
    readyState = 0;
    url: string;
    constructor(url: string) {
      super();
      this.url = url;
      wsInstance = this;
    }
    send(data: string) {
      sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }
  const client = createBrowserClient({
    baseUrl: "http://127.0.0.1:4317",
    request: async (path) => {
      if (path.includes("stream-ticket")) {
        return Response.json({
          id: "t-1",
          sessionId: "s",
          wsPath: BrowserRoutes.stream("s"),
          expiresAt: Date.now() + 60_000,
        });
      }
      return Response.json({ ok: true });
    },
  });
  const onFrame = vi.fn();
  const onStreamMode = vi.fn();
  const conn = client.connectStream!(
    "s",
    { onFrame, onStreamMode },
    { WebSocketImpl: FakeWs as unknown as typeof WebSocket },
  );
  conn.sendCapabilities?.({ h264: true });
  await vi.waitFor(() => expect(wsInstance).not.toBeNull());
  wsInstance!.readyState = 1;
  wsInstance!.dispatchEvent(new Event("open"));
  expect(sent).toEqual([JSON.stringify({ type: "capabilities", h264: true })]);

  wsInstance!.dispatchEvent(
    new MessageEvent("message", { data: JSON.stringify({ type: "stream_mode", mode: "dynamic_h264", fps: 60 }) }),
  );
  expect(onStreamMode).toHaveBeenCalledWith({ mode: "dynamic_h264", fps: 60 });

  const idr = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x2a, 0, 0, 0, 1, 0x65, 0x88]);
  const delta = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]);
  const jpeg = new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
  wsInstance!.dispatchEvent(
    new MessageEvent("message", { data: encodeBrowserVideoFrame(idr, 1280, 720, true).buffer }),
  );
  wsInstance!.dispatchEvent(
    new MessageEvent("message", { data: encodeBrowserVideoFrame(delta, 1280, 720, false).buffer }),
  );
  wsInstance!.dispatchEvent(new MessageEvent("message", { data: encodeBrowserFrame(jpeg, 1280, 720).buffer }));

  expect(onFrame).toHaveBeenCalledTimes(3);
  expect(onFrame.mock.calls[0]?.[0]).toMatchObject({
    h264: idr,
    isKeyframe: true,
    mime: "video/h264",
    viewportWidth: 1280,
    viewportHeight: 720,
  });
  expect(onFrame.mock.calls[1]?.[0]).toMatchObject({ h264: delta, isKeyframe: false, mime: "video/h264" });
  expect(onFrame.mock.calls[2]?.[0]).toMatchObject({ jpeg, mime: "image/jpeg", width: 1280, height: 720 });
  conn.close();
});
