import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { brotliCompressSync, gzipSync } from "node:zlib";
import {
  authenticateDirectBinding,
  authenticateRelayStream,
  closeRelayFetch,
  createDirectFetch,
  createDirectMuxFetch,
  createRelayFetch,
  decodeSessionFrame,
  encodeSessionFrame,
  generateRelayKey,
  getRelayFetchTelemetry,
  getRelayResponseTime,
  importRelayKey,
  pingRelayHost,
  prepareRelayFetch,
  probeRelayFetch,
  RELAY_AUTH_FAILED_CODE,
  RELAY_CHALLENGE_PREFIX,
  RELAY_PATH,
  RELAY_PING,
  RELAY_PONG,
  RELAY_PROTOCOL,
  RELAY_READY,
  RELAY_SUPERSEDED_CODE,
  RELAY_TOKEN_PROTOCOL,
  type RelayFetchOptions,
  type RelayHostConnector,
  type RelayHostOptions,
  RelayIdentityError,
  RelayMux,
  relayPublicKey,
  SocketStream,
  setRelayNoiseIkKey,
  signNoiseIkAdvertisement,
  signRelayHostChallenge,
  startRelayHost,
  suspendRelayFetch,
} from "@ramulus/relay-transport";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket as WsClient } from "ws";
import { createRelayServer, type RelayServerOptions } from "./service.ts";

const requestOrigin = "https://ramulus.invalid";
const accessToken = () => randomBytes(32).toString("base64url");
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((dispose) => dispose()));
});

async function connectedRelay(
  fetch: Parameters<typeof startRelayHost>[0]["fetch"],
  extra?: {
    server?: Omit<RelayServerOptions, "routes">;
    host?: Partial<Pick<RelayHostOptions, "connectTimeoutMs" | "inactivityTimeoutMs">>;
    client?: Partial<
      Pick<RelayFetchOptions, "connectTimeoutMs" | "inactivityTimeoutMs" | "idleSessionTimeoutMs" | "pingIntervalMs">
    >;
  },
) {
  const hostId = "test-host";
  const route = { registrationToken: accessToken(), accessToken: accessToken() };
  const server = createRelayServer({ routes: new Map([[hostId, route]]), ...extra?.server });
  cleanups.push(() => server.close());
  server.server.listen(0, "127.0.0.1");
  await once(server.server, "listening");
  const address = server.server.address();
  if (!address || typeof address === "string") throw new Error("Relay did not bind a TCP port");
  const relayUrl = `ws://127.0.0.1:${address.port}`;
  const host = await generateRelayKey();
  const client = await generateRelayKey();
  const connector: RelayHostConnector = startRelayHost({
    relayUrl,
    hostId,
    registrationToken: route.registrationToken,
    privateKey: host.privateKey,
    fetch,
    ...extra?.host,
  });
  cleanups.push(() => connector.close());
  await vi.waitFor(() => expect(connector.connected).toBe(true));
  const options: RelayFetchOptions = {
    relayUrl,
    hostId,
    hostPublicKey: host.publicKey,
    accessToken: route.accessToken,
    privateKey: client.privateKey,
    ...extra?.client,
  };
  const relayFetch = createRelayFetch(options);
  cleanups.push(async () => closeRelayFetch(relayFetch));
  return {
    fetch: relayFetch,
    options,
    client,
    host,
    connector,
    server,
    relayUrl,
    hostId,
    registrationToken: route.registrationToken,
    accessToken: route.accessToken,
  };
}

it("delivers the UDP Relay key when ready and session.meta arrive in one read", async () => {
  let observed: string | undefined;
  const link = await connectedRelay(
    (_req, _device, key) => {
      observed = key;
      return new Response("ready");
    },
    { server: { peerRelayUdp: { host: "127.0.0.1", port: 0 } } },
  );
  expect(await (await link.fetch(`${requestOrigin}/api/proof`)).text()).toBe("ready");
  expect(observed).toBeTruthy();
  expect(observed).toBe(link.server.peerRelayDatagramHub?.publicKey);
});

it("re-pins both Relay peers on a separate ordered channel, fragments writes and preserves the standby", async () => {
  const standby = vi.fn(() => new Response("relay"));
  const { fetch, host, client, hostId } = await connectedRelay(standby);
  expect(await (await fetch(`${requestOrigin}/api/proof`)).text()).toBe("relay");
  const sizes: number[] = [];
  class Channel extends EventTarget {
    readyState = "open" as const;
    bufferedAmount = 0;
    peer!: Channel;
    send(bytes: Uint8Array<ArrayBuffer>) {
      sizes.push(bytes.byteLength);
      queueMicrotask(() => this.peer.dispatchEvent(new MessageEvent("message", { data: bytes.slice().buffer })));
    }
    close() {
      this.dispatchEvent(new Event("close"));
      this.peer.dispatchEvent(new Event("close"));
    }
  }
  const open = async (signingKey: string) => {
    const stop = new AbortController();
    const device = new Channel();
    const peer = new Channel();
    device.peer = peer;
    peer.peer = device;
    const onClose = vi.fn();
    const carrier = new SocketStream(peer, "inbound", stop.signal);
    const server = authenticateRelayStream(
      carrier,
      importRelayKey(signingKey),
      hostId,
      AbortSignal.timeout(4_000),
    ).then(({ stream, peerPublicKey }) => {
      expect(peerPublicKey).toBe(client.publicKey);
      const mux = new RelayMux(stream);
      mux.serve(async (request) => new Response(await request.arrayBuffer()));
    });
    const direct = createDirectFetch(fetch, device, stop.signal, onClose);
    const [, send] = await Promise.all([server, direct]);
    return { send, stop, onClose };
  };
  const { send, stop, onClose } = await open(host.privateKey);
  const body = randomBytes(768 * 1024);
  const echoed = await send(`${requestOrigin}/api/binary`, { method: "POST", body });
  expect(Buffer.from(await echoed.arrayBuffer()).equals(body)).toBe(true);
  expect(Math.max(...sizes)).toBe(16 * 1024);
  expect(standby).toHaveBeenCalledOnce();
  stop.abort();
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  await expect(open((await generateRelayKey()).privateKey)).rejects.toThrow();
  expect(await (await fetch(`${requestOrigin}/api/proof`)).text()).toBe("relay");
  expect(standby).toHaveBeenCalledTimes(2);
});

it("reuses the authenticated idle channel for a short suspension and closes it on expiry or explicit stop", async () => {
  const link = await connectedRelay((req) =>
    new URL(req.url).pathname === "/api/events"
      ? new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } })
      : new Response("ready"),
  );
  const upgrades: string[] = [];
  link.server.server.on("upgrade", (req) => upgrades.push(new URL(req.url!, requestOrigin).searchParams.get("role")!));
  const events = await link.fetch(`${requestOrigin}/api/events`);
  expect(suspendRelayFetch(link.fetch, 1_000)).toBe(false);
  await events.body?.cancel();
  expect(suspendRelayFetch(link.fetch, 1_000)).toBe(true);
  const warm = await link.fetch(`${requestOrigin}/api/test`);
  expect(await warm.text()).toBe("ready");
  expect(getRelayResponseTime(warm)).toBeGreaterThanOrEqual(0);
  expect(getRelayResponseTime(new Response())).toBeUndefined();
  expect(upgrades).toEqual(["device"]);
  expect(suspendRelayFetch(link.fetch, 50)).toBe(true);
  await vi.waitFor(() => expect(getRelayFetchTelemetry(link.fetch)?.connected).toBe(false));
  expect(await (await link.fetch(`${requestOrigin}/api/after`)).text()).toBe("ready");
  expect(upgrades).toEqual(["device", "device"]);
  expect(suspendRelayFetch(link.fetch, 1_000)).toBe(true);
  closeRelayFetch(link.fetch);
  expect(getRelayFetchTelemetry(link.fetch)?.connected).toBe(false);
});

it("cancels a pending wake probe on suspension without killing the retained session", async () => {
  const link = await connectedRelay(() => new Response("ready"), { client: { pingIntervalMs: 0 } });
  const upgrades = vi.fn();
  link.server.server.on("upgrade", upgrades);
  await prepareRelayFetch(link.fetch, new AbortController().signal);
  const probe = probeRelayFetch(link.fetch, 100);
  expect(suspendRelayFetch(link.fetch, 2_000)).toBe(true);
  await expect(probe).rejects.toMatchObject({ name: "AbortError" });
  await expect(probeRelayFetch(link.fetch, 100)).rejects.toThrow();
  await expect(pingRelayHost(link.fetch, 100)).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(getRelayFetchTelemetry(link.fetch)?.connected).toBe(true);
  expect(await (await link.fetch(`${requestOrigin}/api/test`)).text()).toBe("ready");
  expect(upgrades).toHaveBeenCalledOnce();
});

it("shares one edge ping and honors the earliest caller deadline from each probe's start", async () => {
  const link = await connectedRelay(() => new Response("ready"), { client: { pingIntervalMs: 0 } });
  await prepareRelayFetch(link.fetch, new AbortController().signal);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const send = vi.spyOn(WebSocket.prototype, "send").mockImplementation(() => {});
  try {
    const first = probeRelayFetch(link.fetch, 3_000);
    vi.advanceTimersByTime(1_400);
    const second = probeRelayFetch(link.fetch, 1_000);
    vi.advanceTimersByTime(500);
    const third = probeRelayFetch(link.fetch, 2_000);
    const results = Promise.allSettled([first, second, third]);
    expect(send).toHaveBeenCalledExactlyOnceWith(RELAY_PING);
    vi.advanceTimersByTime(499);
    expect(getRelayFetchTelemetry(link.fetch)?.connected).toBe(true);
    vi.advanceTimersByTime(1);
    expect(getRelayFetchTelemetry(link.fetch)?.connected).toBe(false);
    for (const result of await results)
      expect(result).toMatchObject({ status: "rejected", reason: { name: "TimeoutError" } });
  } finally {
    send.mockRestore();
    vi.useRealTimers();
  }
});

it("defers routine edge pings during authenticated traffic and resumes them on silence", async () => {
  const link = await connectedRelay(() => new Response("ready"), { client: { pingIntervalMs: 300 } });
  const read = async () => (await link.fetch(`${requestOrigin}/api/test`)).text();
  await read();
  await vi.waitFor(() => expect(getRelayFetchTelemetry(link.fetch)?.edgeRttMs).not.toBeNull());
  const initial = getRelayFetchTelemetry(link.fetch)?.lastPongAt;
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await read()).toBe("ready");
  }
  expect(getRelayFetchTelemetry(link.fetch)?.lastPongAt).toBe(initial);
  await vi.waitFor(() => expect(getRelayFetchTelemetry(link.fetch)?.lastPongAt).not.toBe(initial));
  await expect(probeRelayFetch(link.fetch, 500)).resolves.toBeGreaterThanOrEqual(0);
});

it("prepares a shared Noise session without sending a speculative Host request", async () => {
  const handler = vi.fn(() => new Response("ready"));
  const link = await connectedRelay(handler);
  const upgrades = vi.fn();
  link.server.server.on("upgrade", upgrades);
  await expect(prepareRelayFetch(link.fetch, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect(upgrades).not.toHaveBeenCalled();
  const first = new AbortController();
  const abandoned = prepareRelayFetch(link.fetch, first.signal);
  const ready = prepareRelayFetch(link.fetch, new AbortController().signal);
  first.abort();
  await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
  await ready;
  expect(getRelayFetchTelemetry(link.fetch)).toMatchObject({ connected: true, activeStreams: 0 });
  expect(handler).not.toHaveBeenCalled();
  expect(await (await link.fetch(`${requestOrigin}/api/read`)).text()).toBe("ready");
  expect(handler).toHaveBeenCalledOnce();
  expect(upgrades).toHaveBeenCalledOnce();
});

it("a hard disconnect also cancels an unfinished device handshake", async () => {
  const handler = vi.fn(() => new Response("ready"));
  const link = await connectedRelay(handler);
  const opening = link.fetch(`${requestOrigin}/api/test`);
  closeRelayFetch(link.fetch);
  await expect(opening).rejects.toThrow("Relay fetch closed");
  expect(handler).not.toHaveBeenCalled();
  const resumed = await link.fetch(`${requestOrigin}/api/test`);
  expect(await resumed.text()).toBe("ready");
  expect(handler).toHaveBeenCalledOnce();
});

it("cancels an abandoned dial but keeps it for another waiting request", async () => {
  const handler = vi.fn(() => new Response("ready"));
  const link = await connectedRelay(handler);
  const first = new AbortController();
  const cancelled = link.fetch(`${requestOrigin}/api/cancel`, { signal: first.signal });
  const live = link.fetch(`${requestOrigin}/api/live`);
  first.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  expect(await (await live).text()).toBe("ready");
  expect(handler).toHaveBeenCalledOnce();
  closeRelayFetch(link.fetch);
  const last = new AbortController();
  const abandoned = link.fetch(`${requestOrigin}/api/cancel`, { signal: last.signal });
  last.abort();
  await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
  expect(getRelayFetchTelemetry(link.fetch)?.connected).toBe(false);
  expect(await (await link.fetch(`${requestOrigin}/api/next`)).text()).toBe("ready");
  expect(handler).toHaveBeenCalledTimes(2);
});

it("keeps a cancelled stream's session warm until its idle deadline and reconnects afterward", async () => {
  const { fetch } = await connectedRelay(
    (request) =>
      new URL(request.url).pathname === "/api/events"
        ? new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } })
        : Response.json({ ok: true }),
    { client: { idleSessionTimeoutMs: 400 } },
  );
  const stream = await fetch(`${requestOrigin}/api/events`);
  expect(getRelayFetchTelemetry(fetch)?.activeStreams).toBe(1);
  await stream.body?.cancel();
  expect(getRelayFetchTelemetry(fetch)).toMatchObject({ connected: true, activeStreams: 0 });
  const resumed = await fetch(`${requestOrigin}/api/events`);
  expect(getRelayFetchTelemetry(fetch)?.activeStreams).toBe(1);
  await resumed.body?.cancel();
  await vi.waitFor(() => expect(getRelayFetchTelemetry(fetch)?.connected).toBe(false));
  expect(await (await fetch(`${requestOrigin}/api/result`)).json()).toEqual({ ok: true });
  expect(getRelayFetchTelemetry(fetch)?.connected).toBe(true);
});

it("keeps a marked binary stream open across a gap longer than the normal request timeout", async () => {
  let media: ReadableStreamDefaultController<Uint8Array> | undefined;
  const { fetch } = await connectedRelay(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            media = controller;
          },
        }),
        { headers: { "content-type": "application/octet-stream", "x-ramulus-stream": "1" } },
      ),
    { client: { inactivityTimeoutMs: 250 } },
  );
  const stream = await fetch(`${requestOrigin}/api/stream-http`);
  const reader = stream.body!.getReader();
  const received = reader.read();
  const frame = new Uint8Array([1, 2, 3]);
  const send = setTimeout(() => {
    media?.enqueue(frame);
    media?.close();
  }, 350);
  try {
    expect(await received).toEqual({ done: false, value: frame });
    expect((await reader.read()).done).toBe(true);
  } finally {
    clearTimeout(send);
  }
});

it("forwards HTTP requests and large streamed bodies to the authenticated Host", async () => {
  const handler = vi.fn(async (request: Request, key: string) => {
    expect(new URL(request.url).pathname).toBe("/api/file");
    expect(new URL(request.url).searchParams.get("since")).toBe("9");
    expect(request.headers.get("authorization")).toBe("Bearer inside-noise");
    expect(request.headers.has("cookie")).toBe(false);
    expect(request.headers.has("x-forwarded-for")).toBe(false);
    expect(key).toMatch(/^[a-zA-Z0-9_-]{43}$/);
    return new Response(request.body, { status: 201, headers: { "content-type": "application/octet-stream" } });
  });
  const link = await connectedRelay(handler);
  const body = randomBytes(400_000);
  const response = await link.fetch(`${requestOrigin}/api/file?since=9`, {
    method: "POST",
    body,
    headers: {
      authorization: "Bearer inside-noise",
      cookie: "local-admin",
      "x-forwarded-for": "127.0.0.1",
    },
  });
  expect(response.status).toBe(201);
  expect(Buffer.from(await response.arrayBuffer()).equals(body)).toBe(true);
  expect(handler).toHaveBeenCalledTimes(1);
  expect(handler.mock.calls[0]?.[1]).toBe(link.client.publicKey);
  expect(relayPublicKey(link.host.privateKey)).toBe(link.host.publicKey);
});

it("reuses only completed responses and authorizes each request on the warm channel", async () => {
  let authorized = true;
  let requests = 0;
  const link = await connectedRelay((request) => {
    requests++;
    if (!authorized || request.headers.get("authorization") !== "Bearer test")
      return new Response(null, { status: 403 });
    return request.method === "HEAD" ? new Response(null) : new Response(new URL(request.url).pathname);
  });
  const upgrades: string[] = [];
  link.server.server.on("upgrade", (req) => {
    upgrades.push(new URL(req.url!, requestOrigin).searchParams.get("role")!);
  });
  const read = (path: string, method = "GET") =>
    link.fetch(requestOrigin + path, {
      method,
      headers: { authorization: "Bearer test" },
    });
  expect(await (await read("/api/first")).text()).toBe("/api/first");
  expect((await read("/api/head", "HEAD")).status).toBe(200);
  authorized = false;
  expect((await read("/api/closed", "POST")).status).toBe(403);
  expect(requests).toBe(3);
  expect(upgrades).toEqual(["device"]);
});

it("ends one observed event stream on disconnect and keeps the Host available for other requests", async () => {
  let observedSignal: AbortSignal | undefined;
  const cancelled = vi.fn();
  const link = await connectedRelay((request) => {
    if (new URL(request.url).pathname === "/api/snapshot") return Response.json({ alive: true });
    observedSignal = request.signal;
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('id: 10\ndata: {"name":"event"}\n\n'));
        },
        cancel: cancelled,
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const stop = new AbortController();
  const response = await link.fetch(`${requestOrigin}/api/events?since=9`, { signal: stop.signal });
  const reader = response.body?.getReader();
  expect(await reader?.read()).toMatchObject({ done: false, value: expect.any(Uint8Array) });
  expect(await (await link.fetch(`${requestOrigin}/api/snapshot`)).json()).toEqual({ alive: true });
  stop.abort();
  await vi.waitFor(() => {
    expect(observedSignal?.aborted).toBe(true);
    expect(cancelled).toHaveBeenCalledTimes(1);
  });
  await expect(reader?.read()).rejects.toThrow();
  expect(link.connector.connected).toBe(true);
});

it("verifies the paired Host public key before delivering an application request", async () => {
  const handler = vi.fn(() => Response.json({ ok: true }));
  const link = await connectedRelay(handler);
  const otherHost = await generateRelayKey();
  const wrongPeer = createRelayFetch({ ...link.options, hostPublicKey: otherHost.publicKey });
  await expect(wrongPeer(`${requestOrigin}/api/snapshot`)).rejects.toBeInstanceOf(RelayIdentityError);
  expect(handler).not.toHaveBeenCalled();
});

it("separates Relay access from registration and leaves business authorization to the Host", async () => {
  const handler = vi.fn(() => new Response(null, { status: 401 }));
  const link = await connectedRelay(handler);
  const deniedAccess = createRelayFetch({ ...link.options, accessToken: link.registrationToken });
  await expect(deniedAccess(`${requestOrigin}/api/snapshot`)).rejects.toThrow("Relay path unavailable");
  expect(handler).not.toHaveBeenCalled();
  expect((await link.fetch(`${requestOrigin}/api/snapshot`)).status).toBe(401);
  expect(handler).toHaveBeenCalledTimes(1);
});

it("closes a cancelled request while the Host determines the original outcome", async () => {
  const cancelledBody = vi.fn();
  let release: (() => void) | undefined;
  const completion = new Promise<void>((resolve) => {
    release = resolve;
  });
  let originalSignal: AbortSignal | undefined;
  const handler = vi.fn(async (request: Request) => {
    originalSignal = request.signal;
    await completion;
    return new Response(new ReadableStream({ cancel: cancelledBody }));
  });
  const link = await connectedRelay(handler);
  const abort = new AbortController();
  const request = link.fetch(`${requestOrigin}/api/commands`, {
    method: "POST",
    body: "{}",
    signal: abort.signal,
  });
  const outcome = expect(request).rejects.toThrow();
  try {
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    abort.abort();
    await outcome;
    await vi.waitFor(() => expect(originalSignal?.aborted).toBe(true));
    await link.connector.close();
    expect(handler).toHaveBeenCalledTimes(1);
  } finally {
    release?.();
  }
  await vi.waitFor(() => expect(cancelledBody).toHaveBeenCalledTimes(1));
});

it("negotiates end-to-end gzip compression transparently while preserving content-length on non-gzip previews", async () => {
  const largeJson = { items: Array.from({ length: 200 }, (_, i) => ({ id: i, text: `payload-row-${i}-abcdef` })) };
  const binaryPreview = randomBytes(90_000);
  const seenAcceptEncoding: (string | null)[] = [];
  const link = await connectedRelay((request) => {
    const pathname = new URL(request.url).pathname;
    seenAcceptEncoding.push(request.headers.get("accept-encoding"));
    if (pathname === "/api/snapshot") {
      const encoded = gzipSync(Buffer.from(JSON.stringify(largeJson), "utf8"));
      return new Response(new Uint8Array(encoded), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=UTF-8",
          "content-encoding": "gzip",
          "content-length": String(encoded.byteLength),
          etag: 'W/"snap-1"',
        },
      });
    }
    return new Response(new Uint8Array(binaryPreview), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(binaryPreview.byteLength),
        etag: '"preview-1"',
      },
    });
  });

  // Brotli / gzip response: client injects accept-encoding: br, gzip in Node, transparently decompresses both.
  const snapRes = await link.fetch(`${requestOrigin}/api/snapshot`);
  expect(snapRes.status).toBe(200);
  expect(seenAcceptEncoding[0]).toBe("br, gzip");
  expect(snapRes.headers.get("content-encoding")).toBeNull();
  expect(snapRes.headers.get("content-length")).toBeNull();
  expect(snapRes.headers.get("etag")).toBe('W/"snap-1"');
  expect(await snapRes.json()).toEqual(largeJson);

  // Non-gzip binary preview: content-length & content-type are preserved intact for HostClient.readFilePreview().
  const previewRes = await link.fetch(`${requestOrigin}/api/workspaces/w1/file-preview?path=img.png`, {
    headers: { "accept-encoding": "identity" },
  });
  expect(seenAcceptEncoding[1]).toBe("identity");
  expect(previewRes.status).toBe(200);
  expect(previewRes.headers.get("content-type")).toBe("application/octet-stream");
  expect(previewRes.headers.get("content-length")).toBe(String(binaryPreview.byteLength));
  expect(previewRes.headers.get("etag")).toBe('"preview-1"');
  expect(Buffer.from(await previewRes.arrayBuffer())).toEqual(binaryPreview);
});

it("streams multi-megabyte uploads and downloads cleanly over the 512 KiB byte-credit window", async () => {
  const payload = randomBytes(1_400_000);
  const link = await connectedRelay(async (request) => {
    const received = Buffer.from(await request.arrayBuffer());
    return new Response(new Uint8Array(received), {
      status: 200,
      headers: { "content-type": "application/octet-stream", "content-length": String(received.byteLength) },
    });
  });
  const res = await link.fetch(`${requestOrigin}/api/upload`, {
    method: "POST",
    body: new Uint8Array(payload),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("content-length")).toBe(String(payload.byteLength));
  expect(Buffer.from(await res.arrayBuffer()).equals(payload)).toBe(true);
});

it("keeps active slow uploads alive past inactivityTimeoutMs while timing out silent stalls", async () => {
  let stallResponse = false;
  const link = await connectedRelay(
    async (request) => {
      if (stallResponse) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        return Response.json({ late: true });
      }
      const text = await request.text();
      return Response.json({ length: text.length });
    },
    {
      host: { inactivityTimeoutMs: 260 },
      client: { inactivityTimeoutMs: 260 },
    },
  );

  // Drip chunks every 60ms for ~540ms (> 260ms inactivity timeout): active flow resets timer and succeeds.
  const slowUpload = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (let i = 0; i < 9; i++) {
        await new Promise((r) => setTimeout(r, 60));
        controller.enqueue(new TextEncoder().encode("x".repeat(4096)));
      }
      controller.close();
    },
  });
  const okRes = await link.fetch(`${requestOrigin}/api/slow-upload`, {
    method: "POST",
    body: slowUpload,
    duplex: "half",
  } as RequestInit);
  expect(okRes.status).toBe(200);
  expect(await okRes.json()).toEqual({ length: 9 * 4096 });

  // Silent stall > 260ms times out cleanly.
  stallResponse = true;
  await expect(link.fetch(`${requestOrigin}/api/stall`)).rejects.toThrow(/timed out|closed|disconnected/i);
});

async function openSignedHostControlWs(
  relayUrl: string,
  hostId: string,
  registrationToken: string,
  privateKey: string,
): Promise<WsClient> {
  const ws = new WsClient(`${relayUrl}${RELAY_PATH}?host=${hostId}&role=host`, [
    RELAY_PROTOCOL,
    `${RELAY_TOKEN_PROTOCOL}${registrationToken}`,
  ]);
  const key = importRelayKey(privateKey);
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    const onClose = (code: number, reason: Buffer) => reject(new Error(`closed:${code}:${reason.toString()}`));
    const onMessage = (raw: Buffer | string) => {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      if (text.startsWith(RELAY_CHALLENGE_PREFIX)) {
        const nonce = text.slice(RELAY_CHALLENGE_PREFIX.length);
        void signRelayHostChallenge(key, hostId, nonce).then((reply) => ws.send(reply));
        return;
      }
      if (text === RELAY_READY) {
        ws.off("error", onError);
        ws.off("close", onClose);
        ws.off("message", onMessage);
        resolve();
        return;
      }
      reject(new Error(`unexpected:${text}`));
    };
    ws.on("error", onError);
    ws.on("close", onClose);
    ws.on("message", onMessage);
  });
  return ws;
}

it("counts only routed binary payloads once per direction and excludes the Host session ID", async () => {
  const hostId = "traffic-host";
  const route = { registrationToken: accessToken(), accessToken: accessToken() };
  const server = createRelayServer({ routes: new Map([[hostId, route]]) });
  cleanups.push(() => server.close());
  server.server.listen(0, "127.0.0.1");
  await once(server.server, "listening");
  const address = server.server.address();
  if (!address || typeof address === "string") throw new Error("Missing test address");
  const url = `ws://127.0.0.1:${address.port}`;
  const key = await generateRelayKey();
  const host = await openSignedHostControlWs(url, hostId, route.registrationToken, key.privateKey);
  cleanups.push(async () => host.terminate());
  const binary = (ws: WsClient) =>
    new Promise<Buffer>((resolve) => {
      const read = (data: Buffer, isBinary: boolean) => {
        if (!isBinary) return;
        ws.off("message", read);
        resolve(data);
      };
      ws.on("message", read);
    });
  const device = new WsClient(`${url}${RELAY_PATH}?host=${hostId}&role=device`, [
    RELAY_PROTOCOL,
    `${RELAY_TOKEN_PROTOCOL}${route.accessToken}`,
  ]);
  cleanups.push(async () => device.terminate());
  await once(device, "open");
  const empty = server.sessionTraffic();
  const delivered = binary(host);
  device.send(RELAY_PING);
  device.send(Uint8Array.of(1, 2, 3));
  const frame = decodeSessionFrame(await delivered);
  if (!frame) throw new Error("Missing session frame");
  expect([...frame.payload]).toEqual([1, 2, 3]);
  const reply = binary(device);
  host.send(encodeSessionFrame(frame.sid + 1, Uint8Array.of(7)));
  host.send(encodeSessionFrame(frame.sid, Uint8Array.of(4, 5)));
  expect([...(await reply)]).toEqual([4, 5]);
  expect(empty).toEqual({ fromDeviceMessages: 0, fromHostMessages: 0, fromDeviceBytes: 0, fromHostBytes: 0 });
  expect(server.sessionTraffic()).toEqual({
    fromDeviceMessages: 1,
    fromHostMessages: 1,
    fromDeviceBytes: 3,
    fromHostBytes: 2,
  });
});

it("allows authenticated Host takeover without 409 Conflict and rejects takeover with wrong Ed25519 key", async () => {
  const hostId = "takeover-host";
  const route = { registrationToken: accessToken(), accessToken: accessToken() };
  const server = createRelayServer({ routes: new Map([[hostId, route]]) });
  cleanups.push(() => server.close());
  server.server.listen(0, "127.0.0.1");
  await once(server.server, "listening");
  const address = server.server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const relayUrl = `ws://127.0.0.1:${address.port}`;

  const hostKey = await generateRelayKey();
  const wrongKey = await generateRelayKey();

  // Simulate a zombie control socket still held open on the Relay.
  const zombie = await openSignedHostControlWs(relayUrl, hostId, route.registrationToken, hostKey.privateKey);
  cleanups.push(async () => zombie.terminate());
  const zombieClosed = new Promise<{ code: number; reason: string }>((resolve) => {
    zombie.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
  });

  // Rogue host with a different Ed25519 key must be rejected and NOT disturb the legitimate owner.
  await expect(openSignedHostControlWs(relayUrl, hostId, route.registrationToken, wrongKey.privateKey)).rejects.toThrow(
    `closed:${RELAY_AUTH_FAILED_CODE}`,
  );
  expect(zombie.readyState).toBe(WsClient.OPEN);

  // Legitimate Host reconnects with matching Ed25519 key -> immediate takeover (no 409 Conflict!).
  const connector = startRelayHost({
    relayUrl,
    hostId,
    registrationToken: route.registrationToken,
    privateKey: hostKey.privateKey,
    fetch: () => Response.json({ takenOver: true }),
  });
  cleanups.push(() => connector.close());
  await vi.waitFor(() => expect(connector.connected).toBe(true));

  const closedInfo = await zombieClosed;
  expect(closedInfo.code).toBe(RELAY_SUPERSEDED_CODE);
  expect(closedInfo.reason).toBe("superseded");

  const relayFetch = createRelayFetch({
    relayUrl,
    hostId,
    hostPublicKey: hostKey.publicKey,
    accessToken: route.accessToken,
  });
  expect(await (await relayFetch(`${requestOrigin}/api/snapshot`)).json()).toEqual({ takenOver: true });
});

it("multiplexes concurrent HTTP requests and SSE streams over one persistent Device WebSocket and tracks zero-wake edge RTT", async () => {
  const link = await connectedRelay((request) => {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/api/events") {
      return new Response(
        new ReadableStream({
          start(controller) {
            const enc = new TextEncoder();
            for (let i = 0; i < 8; i++) {
              controller.enqueue(enc.encode(`data: tok-${i}\n\n`));
            }
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return Response.json({ path: pathname });
  });

  const upgrades: string[] = [];
  link.server.server.on("upgrade", (req) => {
    upgrades.push(new URL(req.url!, requestOrigin).searchParams.get("role")!);
  });

  const sseStop = new AbortController();
  const [sseRes, r1, r2, r3] = await Promise.all([
    link.fetch(`${requestOrigin}/api/events`, { signal: sseStop.signal }),
    link.fetch(`${requestOrigin}/api/a`),
    link.fetch(`${requestOrigin}/api/b`),
    link.fetch(`${requestOrigin}/api/c`),
  ]);

  expect(await r1.json()).toEqual({ path: "/api/a" });
  expect(await r2.json()).toEqual({ path: "/api/b" });
  expect(await r3.json()).toEqual({ path: "/api/c" });
  // All 4 concurrent requests (1 SSE + 3 JSON API calls) shared ONE single device WebSocket and ZERO bridge sockets!
  expect(upgrades).toEqual(["device"]);

  const reader = sseRes.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  while (!text.includes("tok-7")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += dec.decode(chunk.value);
  }
  expect(text).toContain("tok-0");
  expect(text).toContain("tok-7");

  await vi.waitFor(() => {
    const tel = getRelayFetchTelemetry(link.fetch);
    expect(tel?.connected).toBe(true);
    expect(typeof tel?.edgeRttMs).toBe("number");
  });

  sseStop.abort();
  await reader.cancel().catch(() => {});
});

it("answers client-initiated ping with pong without unsolicited server traffic and reaps silent dead sockets", async () => {
  const hostId = "pong-host";
  const route = { registrationToken: accessToken(), accessToken: accessToken() };
  const server = createRelayServer({
    routes: new Map([[hostId, route]]),
    idleTimeoutMs: 180,
  });
  cleanups.push(() => server.close());
  server.server.listen(0, "127.0.0.1");
  await once(server.server, "listening");
  const address = server.server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const relayUrl = `ws://127.0.0.1:${address.port}`;
  const hostKey = await generateRelayKey();

  const ws = await openSignedHostControlWs(relayUrl, hostId, route.registrationToken, hostKey.privateKey);
  cleanups.push(async () => ws.terminate());

  // Sending "ping" gets an immediate "pong" reply and refreshes lastSeen past idleTimeoutMs.
  let pongs = 0;
  let unsolicitedServerPings = 0;
  const closed = new Promise<void>((resolve) => ws.once("close", () => resolve()));
  ws.on("message", (raw) => {
    const text = raw.toString("utf8");
    if (text === RELAY_PONG) pongs++;
    if (text === RELAY_PING) unsolicitedServerPings++;
  });

  for (let i = 0; i < 3; i++) {
    ws.send(RELAY_PING);
    await new Promise((r) => setTimeout(r, 80));
  }
  expect(pongs).toBe(3);
  expect(unsolicitedServerPings).toBe(0);
  expect(ws.readyState).toBe(WsClient.OPEN);

  // Stop sending pings -> passive idle reaper terminates the silent dead socket.
  await closed;
  expect(ws.readyState).toBe(WsClient.CLOSED);
});

it("recovers automatically after a Host control-WS takeover and serves subsequent requests cleanly", async () => {
  const link = await connectedRelay(() => Response.json({ ok: true }));
  expect(await (await link.fetch(`${requestOrigin}/api/before`)).json()).toEqual({ ok: true });

  // Trigger a control-WS takeover & immediate close to simulate a transient control disconnect.
  const replacement = await openSignedHostControlWs(
    link.relayUrl,
    link.hostId,
    link.registrationToken,
    link.host.privateKey,
  );
  await vi.waitFor(() => expect(link.connector.connected).toBe(false));
  replacement.close();

  // Original connector automatically reconnects and serves new requests seamlessly.
  await vi.waitFor(() => expect(link.connector.connected).toBe(true));
  expect(await (await link.fetch(`${requestOrigin}/api/after`)).json()).toEqual({ ok: true });
});

it("applies bridge backpressure pause/resume instead of terminating under slow consumer load", async () => {
  const payload = randomBytes(320_000);
  const link = await connectedRelay(
    () =>
      new Response(new Uint8Array(payload), {
        status: 200,
        headers: { "content-type": "application/octet-stream", "content-length": String(payload.byteLength) },
      }),
    {
      server: {
        highWaterMark: 8 * 1024,
        lowWaterMark: 4 * 1024,
        hardBufferCap: 1024 * 1024,
        backpressureTimeoutMs: 5_000,
      },
    },
  );

  const res = await link.fetch(`${requestOrigin}/api/slow-read`);
  const reader = res.body!.getReader();
  const parts: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(Buffer.concat(parts).equals(payload)).toBe(true);
});

it("streams request uploads larger than 16 MiB and preserves early 413 responses cleanly", async () => {
  const link = await connectedRelay(async (request) => {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/api/reject-early") {
      return Response.json(
        { error: { code: "body_too_large", message: "Request body is too large" } },
        { status: 413 },
      );
    }
    const reader = request.body!.getReader();
    let total = 0;
    let checksum = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      checksum = (checksum + (value[0] ?? 0) + (value[value.byteLength - 1] ?? 0)) & 0xffff;
    }
    return Response.json({ total, checksum }, { status: 201 });
  });

  // 1. Stream an 18 MiB upload (exceeds legacy 16 MiB cap, within Host 70 MiB attachment ceiling).
  const totalBytes = 18 * 1024 * 1024;
  const chunkBytes = 256 * 1024;
  let sent = 0;
  const uploadStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const len = Math.min(chunkBytes, totalBytes - sent);
      const chunk = new Uint8Array(len);
      chunk[0] = (sent / chunkBytes) & 0xff;
      chunk[len - 1] = 0x5a;
      sent += len;
      controller.enqueue(chunk);
    },
  });
  const okRes = await link.fetch(`${requestOrigin}/api/upload-large`, {
    method: "POST",
    body: uploadStream,
    duplex: "half",
    headers: { "content-type": "application/octet-stream" },
  } as RequestInit);
  expect(okRes.status).toBe(201);
  const okJson = (await okRes.json()) as { total: number; checksum: number };
  expect(okJson.total).toBe(totalBytes);

  // 2. Host returning an early 413 without reading the body must still deliver the JSON error cleanly.
  const earlyRes = await link.fetch(`${requestOrigin}/api/reject-early`, {
    method: "POST",
    body: new Uint8Array(2 * 1024 * 1024),
    headers: { "content-type": "application/octet-stream" },
  });
  expect(earlyRes.status).toBe(413);
  expect(await earlyRes.json()).toEqual({
    error: { code: "body_too_large", message: "Request body is too large" },
  });
}, 20_000);

it("decompresses Brotli responses transparently over RelayMux", async () => {
  const payload = {
    ok: true,
    items: Array.from({ length: 120 }, (_, i) => ({ id: `i-${i}`, text: "brotli-payload" })),
  };
  const compressed = brotliCompressSync(Buffer.from(JSON.stringify(payload), "utf8"));
  const link = await connectedRelay(() => {
    return new Response(new Uint8Array(compressed), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "content-encoding": "br",
        "content-length": String(compressed.byteLength),
      },
    });
  });
  const res = await link.fetch(`${requestOrigin}/api/snapshot`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-encoding")).toBeNull();
  expect(await res.json()).toEqual(payload);
});

it("completes 0-RTT Noise IK with early GET payload, supports E2E mux ping and fast Host probeNow()", async () => {
  const seenPeers: string[] = [];
  const link = await connectedRelay((req, peerPublicKey) => {
    seenPeers.push(peerPublicKey);
    return Response.json({ path: new URL(req.url).pathname, ok: true });
  });
  const hostKey = importRelayKey(link.host.privateKey);
  const { noiseIkKey, noiseIkSig } = await signNoiseIkAdvertisement(hostKey, link.hostId);

  const ikFetch = createRelayFetch({
    relayUrl: link.relayUrl,
    hostId: link.hostId,
    hostPublicKey: link.host.publicKey,
    accessToken: link.accessToken,
    privateKey: link.client.privateKey,
  });
  cleanups.push(async () => closeRelayFetch(ikFetch));
  // The first request must retain 0-RTT even when the caller starts it before
  // asynchronous IK advertisement verification has settled.
  const ikReady = setRelayNoiseIkKey(ikFetch, noiseIkKey, noiseIkSig);

  // First GET travels 0-RTT inside Noise IK Message 1!
  // Move the clock forward before attaching the pre-sent GET. Its entire
  // first round trip can already have elapsed by this point.
  const now = performance.now.bind(performance);
  let wireMs = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + wireMs);
  const original = RelayMux.prototype.attachEarlyRequest;
  const attach = vi.spyOn(RelayMux.prototype, "attachEarlyRequest").mockImplementationOnce(function (
    this: RelayMux,
    prepared,
  ) {
    wireMs += 620;
    return original.call(this, prepared);
  });
  const res = await ikFetch(`${requestOrigin}/api/snapshot`).finally(() => {
    clock.mockRestore();
    attach.mockRestore();
  });
  expect(getRelayResponseTime(res)).toBeGreaterThanOrEqual(620);
  expect(await ikReady).toBe(true);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ path: "/api/snapshot", ok: true });
  expect(seenPeers[0]).toBe(link.client.publicKey);

  // Subsequent multiplexed requests reuse the Noise IK session cleanly.
  const res2 = await ikFetch(`${requestOrigin}/api/second`);
  expect(await res2.json()).toEqual({ path: "/api/second", ok: true });

  // Fast edge probe + on-demand end-to-end mux ping + Host probeNow() all succeed cleanly.
  const edgeRtt = await probeRelayFetch(ikFetch, 2_000);
  expect(edgeRtt).toBeGreaterThanOrEqual(0);
  const hostE2eRtt = await pingRelayHost(ikFetch, 2_000);
  expect(hostE2eRtt).toBeGreaterThanOrEqual(0);
  expect(await link.connector.probeNow(2_000)).toBe(true);
});

it("authenticates zero-double-crypto DTLS-bound direct channel via createDirectMuxFetch", async () => {
  const link = await connectedRelay(() => Response.json({ via: "relay" }));
  await prepareRelayFetch(link.fetch, AbortSignal.timeout(5_000));
  const clientBinding = randomBytes(32).toString("base64url");
  const hostBinding = randomBytes(32).toString("base64url");

  // Loopback in-memory BinaryChannel pair simulating an already-encrypted WebRTC DTLS DataChannel
  const listenersA = new Map<string, Set<(e: Event) => void>>();
  const listenersB = new Map<string, Set<(e: Event) => void>>();
  const makeChannel = (selfL: Map<string, Set<(e: Event) => void>>, peerL: Map<string, Set<(e: Event) => void>>) => {
    let state: "open" | "closed" = "open";
    const emit = (map: Map<string, Set<(e: Event) => void>>, type: string, ev: Event) => {
      for (const fn of [...(map.get(type) ?? [])]) fn(ev);
    };
    return {
      get readyState() {
        return state;
      },
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      send(bytes: Uint8Array<ArrayBuffer>) {
        const copy = bytes.slice().buffer;
        queueMicrotask(() => emit(peerL, "message", new MessageEvent("message", { data: copy })));
      },
      addEventListener(type: string, fn: (e: Event) => void) {
        let set = selfL.get(type);
        if (!set) {
          set = new Set();
          selfL.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: (e: Event) => void) {
        selfL.get(type)?.delete(fn);
      },
      close() {
        if (state === "closed") return;
        state = "closed";
        emit(selfL, "close", new Event("close"));
        emit(peerL, "close", new Event("close"));
      },
    };
  };
  const chClient = makeChannel(listenersA, listenersB);
  const chHost = makeChannel(listenersB, listenersA);
  const ac = new AbortController();
  cleanups.push(async () => ac.abort());

  const hostSide = (async () => {
    const carrier = new SocketStream(chHost, "inbound", ac.signal, { maxReceiveFrameBytes: 64 * 1024 });
    const stream = await authenticateDirectBinding(carrier, {
      localBinding: hostBinding,
      expectedRemoteBinding: clientBinding,
      signal: ac.signal,
    });
    const mux = new RelayMux(stream);
    mux.serve(async (request) =>
      request.method === "POST" ? new Response(await request.text()) : Response.json({ via: "dtls-bound-direct" }),
    );
    return mux;
  })();

  const directFetch = await createDirectMuxFetch(link.fetch, chClient, ac.signal, () => {}, {
    localBinding: clientBinding,
    expectedRemoteBinding: hostBinding,
    maxMessageSize: 64 * 1024,
  });
  await hostSide;

  const res = await directFetch(`${requestOrigin}/api/direct-check`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ via: "dtls-bound-direct" });
  const body = "x".repeat(48_000);
  const echoed = await directFetch(`${requestOrigin}/api/direct-check`, { method: "POST", body });
  expect(await echoed.text()).toEqual(body);
});
