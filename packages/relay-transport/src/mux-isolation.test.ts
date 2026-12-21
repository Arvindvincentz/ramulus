import type { MessageStream, StreamMessageEvent } from "@libp2p/interface";
import { describe, expect, it, vi } from "vitest";
import { MUX_FRAME, RelayChannelOverflowError, RelayMux } from "./mux.ts";
import { UploadPacer } from "./upload-pacer.ts";

/** In-memory bidirectional libp2p MessageStream pair for deterministic single-link mux tests. */
function createLinkedStreams(): [MessageStream, MessageStream] {
  const makeHalf = () => {
    const target = new EventTarget();
    let peer: { dispatch: (bytes: Uint8Array) => void; closeFromPeer: () => void } | null = null;
    let status: "open" | "closed" = "open";

    const stream = {
      get status() {
        return status;
      },
      send(chunk: Uint8Array | { subarray?: () => Uint8Array }): boolean {
        if (status !== "open" || !peer) return false;
        const bytes = chunk instanceof Uint8Array ? new Uint8Array(chunk) : new Uint8Array(chunk.subarray!());
        queueMicrotask(() => peer?.dispatch(bytes));
        return true;
      },
      async onDrain() {},
      async close() {
        if (status === "closed") return;
        status = "closed";
        peer?.closeFromPeer();
      },
      abort() {
        if (status === "closed") return;
        status = "closed";
        peer?.closeFromPeer();
      },
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
    } as unknown as MessageStream;

    const hooks = {
      dispatch(bytes: Uint8Array) {
        if (status !== "open") return;
        const ev = new Event("message") as unknown as StreamMessageEvent;
        Object.defineProperty(ev, "data", { value: { subarray: () => bytes } });
        target.dispatchEvent(ev);
      },
      closeFromPeer() {
        if (status === "closed") return;
        status = "closed";
        target.dispatchEvent(new Event("close"));
      },
      setPeer(other: { dispatch: (bytes: Uint8Array) => void; closeFromPeer: () => void }) {
        peer = other;
      },
    };
    return { stream, hooks };
  };

  const a = makeHalf();
  const b = makeHalf();
  a.hooks.setPeer(b.hooks);
  b.hooks.setPeer(a.hooks);
  return [a.stream, b.stream];
}

describe("RelayMux per-channel overflow isolation", () => {
  it("resets ONLY an overflowing slow virtual channel while keeping the shared physical link and sibling channels healthy", async () => {
    const [clientStream, hostStream] = createLinkedStreams();
    // Client enforces a tight 8 KiB ceiling while peer uses default 1 MiB window so an unread stream overflows.
    const clientMux = new RelayMux(clientStream, { maxStreamBufferBytes: 8 * 1024 });
    const hostMux = new RelayMux(hostStream);

    hostMux.serve((req) => {
      const url = new URL(req.url);
      if (url.pathname === "/api/flood") {
        // Stream 64 KiB continuously to simulate a fast producer with a stalled consumer.
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= 64 * 1024) {
              controller.close();
              return;
            }
            const chunk = new Uint8Array(4 * 1024).fill(0x41);
            sent += chunk.byteLength;
            controller.enqueue(chunk);
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      return new Response(JSON.stringify({ ok: true, path: url.pathname }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      // 1. Open flood stream but intentionally NEVER read its body so its per-channel receive buffer overflows.
      const floodRes = await clientMux.request(new Request("https://ramulus-relay.invalid/api/flood"));
      expect(floodRes.status).toBe(200);

      // Give microtasks time to fill and overflow the flood channel's 8 KiB buffer.
      await new Promise((r) => setTimeout(r, 80));

      expect(clientMux.isOpen).toBe(true);
      expect(hostMux.isOpen).toBe(true);
      expect(clientMux.getStats().isolatedChannelOverflows).toBe(1);

      // Reading the overflowed flood stream surfaces RelayChannelOverflowError cleanly.
      const reader = floodRes.body!.getReader();
      await expect(
        (async () => {
          while (true) {
            const { done } = await reader.read();
            if (done) break;
          }
        })(),
      ).rejects.toBeInstanceOf(RelayChannelOverflowError);

      // 2. Sibling requests over the EXACT SAME physical RelayMux link remain 100% healthy!
      const healthyRes = await clientMux.request(new Request("https://ramulus-relay.invalid/api/ping"));
      expect(healthyRes.status).toBe(200);
      expect(await healthyRes.json()).toEqual({ ok: true, path: "/api/ping" });
      expect(clientMux.isOpen).toBe(true);
      expect(hostMux.isOpen).toBe(true);
    } finally {
      await clientMux.close();
      await hostMux.close();
    }
  });

  it("paces an actively read 64 KiB stream cleanly when both sides share a tight 8 KiB window", async () => {
    const [clientStream, hostStream] = createLinkedStreams();
    const clientMux = new RelayMux(clientStream, { maxStreamBufferBytes: 8 * 1024 });
    const hostMux = new RelayMux(hostStream, { maxStreamBufferBytes: 8 * 1024 });

    hostMux.serve(() => {
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 64 * 1024) {
            controller.close();
            return;
          }
          const chunk = new Uint8Array(4 * 1024).fill(0x42);
          sent += chunk.byteLength;
          controller.enqueue(chunk);
        },
      });
      return new Response(body, { status: 200 });
    });

    try {
      const res = await clientMux.request(new Request("https://ramulus-relay.invalid/api/paced"));
      const buf = new Uint8Array(await res.arrayBuffer());
      expect(buf.byteLength).toBe(64 * 1024);
      expect(clientMux.getStats().isolatedChannelOverflows).toBe(0);
    } finally {
      await clientMux.close();
      await hostMux.close();
    }
  });

  it("grows an active stream credit window after the consumer drains a full cold window", async () => {
    const [clientStream, hostStream] = createLinkedStreams();
    const clientMux = new RelayMux(clientStream, { maxStreamBufferBytes: 1024 * 1024 });
    const hostMux = new RelayMux(hostStream, { maxStreamBufferBytes: 1024 * 1024 });
    let producer!: ReadableStreamDefaultController<Uint8Array>;
    hostMux.serve(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              producer = controller;
            },
          }),
          { headers: { "x-ramulus-stream": "1" } },
        ),
    );

    try {
      const response = await clientMux.request(new Request("https://ramulus-relay.invalid/api/adaptive"));
      const reader = response.body!.getReader();
      const readCount = 20;
      for (let i = 0; i < readCount; i++) producer.enqueue(new Uint8Array(64 * 1024));
      // Let the producer fill the cold window before the consumer begins to
      // read. The first returned credit should then trigger bounded growth.
      await new Promise((resolve) => setTimeout(resolve, 50));
      const reading = (async () => {
        for (let i = 0; i < readCount; i++) {
          const next = await reader.read();
          expect(next.done).toBe(false);
        }
      })();
      await reading;
      await vi.waitFor(() => expect(hostMux.getStats().activeHostWindowBytes).toBe(1024 * 1024));
      await reader.cancel();
    } finally {
      await clientMux.close();
      await hostMux.close();
    }
  });
});

describe("WebSocket download flow control", () => {
  it.each(["legacy", "current", "metered", "explicit"] as const)(
    "bounds legacy admission without delaying commands, ranges, or known senders (%s)",
    async (scenario) => {
      const [client, host] = createLinkedStreams();
      const sender = new RelayMux(host, { adaptiveDownloads: scenario === "current" || scenario === "metered" });
      const receiver = new RelayMux(client, {
        adaptiveDownloads: true,
        ...(scenario === "explicit" ? { maxStreamBufferBytes: 1024 * 1024 } : {}),
      });
      const seen: string[] = [];
      sender.serve((req) => {
        const path = new URL(req.url).pathname;
        seen.push(path);
        if (path === "/api/attachments/first") {
          return new Response(new ReadableStream(), {
            headers: {
              "content-length": String(4 * 1024 * 1024),
              "x-ramulus-relay-metered": scenario === "metered" ? "1" : "0",
            },
          });
        }
        return new Response("ok");
      });
      const request = (path: string, init?: RequestInit) =>
        receiver.request(new Request(`https://relay.invalid/api/${path}`, init));
      try {
        await (await request("host/identity")).text();
        const first = await request("attachments/first");
        const stop = new AbortController();
        const next = request("attachments/next", { signal: stop.signal });
        void next.catch(() => {});
        expect(await (await request("commands", { method: "POST" })).text()).toBe("ok");
        expect(await (await request("attachments/range", { headers: { range: "bytes=0-1" } })).text()).toBe("ok");
        expect(await (await request("attachments/conditional", { headers: { "if-none-match": "old" } })).text()).toBe(
          "ok",
        );
        expect(await (await request("attachments/thumb?variant=thumb")).text()).toBe("ok");
        if (scenario === "legacy") {
          expect(seen).not.toContain("/api/attachments/next");
          stop.abort();
          await expect(next).rejects.toMatchObject({ name: "AbortError" });
          expect(receiver.getStats().isolatedChannelResets).toBe(0);
          const delayed = request("attachments/released");
          await first.body?.cancel();
          expect(await (await delayed).text()).toBe("ok");
          expect(seen).not.toContain("/api/attachments/next");
        } else {
          expect(seen).toContain("/api/attachments/next");
          expect(await (await next).text()).toBe("ok");
          await first.body?.cancel();
        }
        expect(receiver.activeStreamCount).toBe(0);
      } finally {
        await receiver.close();
        await sender.close();
      }
    },
  );

  it("announces shared download pacing in the mux identity reply before the first file opens", async () => {
    const [client, host] = createLinkedStreams();
    const sender = new RelayMux(host, { adaptiveDownloads: true });
    const receiver = new RelayMux(client, { adaptiveDownloads: true });
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const seen: string[] = [];
    sender.serve(async (req) => {
      const path = new URL(req.url).pathname;
      seen.push(path);
      if (path.endsWith("/first")) await gate;
      return new Response("ok");
    });
    try {
      const proof = await receiver.request(new Request("https://relay.invalid/api/host/identity?nonce=trial"));
      expect(proof.headers.has("sharedDownloads")).toBe(false);
      const first = receiver.request(new Request("https://relay.invalid/api/attachments/first"));
      const next = receiver.request(new Request("https://relay.invalid/api/attachments/next"));
      await receiver.ping(1000);
      expect(seen).toContain("/api/attachments/next");
      release();
      expect((await Promise.all([first, next])).map((r) => r.status)).toEqual([200, 200]);
    } finally {
      release();
      await receiver.close();
      await sender.close();
    }
  });

  it.each(["unmetered", "metered", "unknown", "old-host", "old-client", "configured"] as const)(
    "reduces the credit batch only with mutual support on an unmetered response (%s)",
    async (scenario) => {
      const [client, host] = createLinkedStreams();
      const sender = new RelayMux(host, {
        adaptiveDownloads: scenario !== "old-host",
        ...(scenario === "configured" ? { maxStreamBufferBytes: 512 * 1024 } : {}),
      });
      const receiver = new RelayMux(client, { adaptiveDownloads: scenario !== "old-client" });
      const send = client.send.bind(client);
      const grants: number[] = [];
      vi.spyOn(client, "send").mockImplementation((data) => {
        const bytes = data instanceof Uint8Array ? data : data.subarray();
        if (bytes[4] === MUX_FRAME.credit)
          grants.push(new DataView(bytes.buffer, bytes.byteOffset + 9, 4).getUint32(0));
        return send(data);
      });
      sender.serve(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (let i = 0; i < 32; i++) controller.enqueue(new Uint8Array(32 * 1024).fill(i));
                controller.close();
              },
            }),
            {
              headers: {
                "content-length": String(1024 * 1024),
                ...(scenario === "unknown" ? {} : { "x-ramulus-relay-metered": scenario === "metered" ? "1" : "0" }),
              },
            },
          ),
      );
      try {
        const response = await receiver.request(new Request("https://relay.invalid/api/attachments/item"));
        const body = new Uint8Array(await response.arrayBuffer());
        expect(body.length).toBe(1024 * 1024);
        expect(body.at(-1)).toBe(31);
        expect(grants.length).toBeGreaterThan(0);
        expect(new Set(grants)).toEqual(new Set([scenario === "unmetered" ? 32 * 1024 : 128 * 1024]));
        expect(response.headers.has("responseCredit")).toBe(false);
      } finally {
        await receiver.close();
        await sender.close();
      }
    },
  );

  it.each(["ordinary", "unknown", "small", "legacy"] as const)(
    "aligns concurrent file records only for negotiated ordinary credits (%s)",
    async (mode) => {
      const [client, host] = createLinkedStreams();
      const sender = new RelayMux(host, { adaptiveDownloads: true });
      const receiver = new RelayMux(client, { adaptiveDownloads: mode !== "legacy" });
      const sizes: number[] = [];
      const send = host.send.bind(host);
      vi.spyOn(host, "send").mockImplementation((data) => {
        const bytes = data instanceof Uint8Array ? data : data.subarray();
        if (bytes[4] === MUX_FRAME.data && bytes.length > 1024) sizes.push(bytes.length - 9);
        return send(data);
      });
      sender.serve((req) => {
        if (new URL(req.url).pathname === "/api/events")
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(Uint8Array.of(1));
              },
            }),
            { headers: { "x-ramulus-stream": "1" } },
          );
        const headers = new Headers({ "x-ramulus-stream": "1" });
        if (mode !== "unknown") headers.set("x-ramulus-relay-metered", mode === "small" ? "0" : "1");
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              for (let n = 0; n < 12; n++) c.enqueue(new Uint8Array(65536).fill(n));
              c.close();
            },
          }),
          { headers },
        );
      });
      try {
        const events = await receiver.request(new Request("https://relay.invalid/api/events"));
        const file = await receiver.request(
          new Request("https://relay.invalid/api/workspaces/w/file-preview?path=file.png"),
        );
        const data = new Uint8Array(await file.arrayBuffer());
        expect(data.length).toBe(12 * 65536);
        for (let n = 0; n < 12; n++) expect(data[n * 65536]).toBe(n);
        const aligned = mode === "ordinary" || mode === "unknown";
        expect(sizes.length).toBe(aligned ? 24 : 36);
        expect(Math.max(...sizes)).toBe((aligned ? 32 : 24) * 1024);
        expect(receiver.getStats().isolatedChannelOverflows).toBe(0);
        await events.body?.cancel();
      } finally {
        await receiver.close();
        await sender.close();
      }
    },
  );

  it.each(["unmetered", "metered", "window-only", "legacy"] as const)(
    "keeps downloads independent when siblings stall or leave (%s)",
    async (scenario) => {
      const [client, host] = createLinkedStreams();
      const sender = new RelayMux(host, { adaptiveDownloads: true });
      const receiver = new RelayMux(client, { adaptiveDownloads: scenario !== "legacy" });
      if (scenario === "window-only") {
        // Preserve the old request-head format, including the first 2 MiB
        // offer. Padded JSON keeps all record lengths and offsets intact.
        const send = client.send.bind(client);
        vi.spyOn(client, "send").mockImplementation((data) => {
          const copy = Uint8Array.from(data instanceof Uint8Array ? data : data.subarray());
          for (let start = 0; start < copy.length; ) {
            const length = new DataView(copy.buffer, start + 5, 4).getUint32(0);
            if (copy[start + 4] === MUX_FRAME.head) {
              const head = JSON.parse(new TextDecoder().decode(copy.subarray(start + 9, start + 9 + length)));
              delete head.responseCredit;
              copy.set(new TextEncoder().encode(JSON.stringify(head).padEnd(length)), start + 9);
            }
            start += 9 + length;
          }
          return send(copy);
        });
      }
      const producers: ReadableStreamDefaultController<Uint8Array>[] = [];
      sender.serve((req) => {
        if (new URL(req.url).pathname === "/api/commands") return new Response("ok");
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              producers.push(c);
            },
          }),
          {
            headers: { "x-ramulus-stream": "1", "x-ramulus-relay-metered": scenario === "metered" ? "1" : "0" },
          },
        );
      });
      const request = (path: string) => receiver.request(new Request(`https://relay.invalid/api/${path}`));
      try {
        const [paused, reading, leaving] = await Promise.all([
          request("workspaces/w/file-preview?path=sample.png"),
          request("attachments/read"),
          request("attachments/leave"),
        ]);
        // Leave the initial single stream pull short of any grant so that a
        // background consumer cannot accidentally return a full first batch.
        for (const producer of producers) {
          producer.enqueue(new Uint8Array(1024));
          for (let n = 0; n < 24; n++) producer.enqueue(new Uint8Array(65536).fill(n));
        }
        await vi.waitFor(() =>
          expect(sender.getStats().activeHostWindowBytes).toBe(
            scenario === "unmetered" ? Math.floor((512 * 1024) / 3) : 186 * 1024,
          ),
        );
        expect(await (await request("commands")).text()).toBe("ok");
        await leaving.body!.cancel();
        await vi.waitFor(() => expect(sender.getStats().activeHostWindowBytes).toBe(256 * 1024));
        producers[1]!.close();
        const received = new Uint8Array(await reading.arrayBuffer());
        expect(received.length).toBe(24 * 65536 + 1024);
        expect(received.at(-1)).toBe(23);
        await paused.body!.cancel();
        await vi.waitFor(() => expect(sender.activeStreamCount).toBe(0));
        expect(receiver.getStats().isolatedChannelOverflows).toBe(0);
        // Aborted groups do not pin a subsequent unrelated transfer.
        const next = await request("attachments/new");
        expect(sender.getStats().activeHostWindowBytes).toBe(512 * 1024);
        await next.body!.cancel();
      } finally {
        await receiver.close();
        await sender.close();
      }
    },
  );

  it.each(["fast", "slow", "legacy-client", "legacy-host", "configured", "interactive", "competing"] as const)(
    "paces one negotiated download per mux (%s)",
    async (scenario) => {
      const [client, host] = createLinkedStreams();
      const sender = new RelayMux(host, {
        adaptiveDownloads: scenario !== "legacy-host",
        ...(scenario === "configured" ? { maxStreamBufferBytes: 512 * 1024 } : {}),
      });
      const receiver = new RelayMux(client, { adaptiveDownloads: scenario !== "legacy-client" });
      const output: ReadableStreamDefaultController<Uint8Array>[] = [];
      sender.serve(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                output.push(c);
              },
            }),
            { headers: { "x-ramulus-stream": "1" } },
          ),
      );
      let now = 0;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      const write = client.send.bind(client);
      let acks = 0;
      const offers: number[] = [];
      vi.spyOn(client, "send").mockImplementation((data) => {
        const bytes = data instanceof Uint8Array ? data : data.subarray();
        if (bytes[4] === MUX_FRAME.credit) now += acks++ === 0 ? 200 : scenario === "slow" ? 140 : 2;
        if (bytes[4] === MUX_FRAME.head)
          offers.push(JSON.parse(new TextDecoder().decode(bytes.subarray(9))).responseWindow ?? 0);
        return write(data);
      });
      const request = (path: string) => receiver.request(new Request(`https://relay.invalid/api/${path}`));
      try {
        const response = await request(
          scenario === "interactive" ? "events" : "workspaces/w/file-preview?path=pic.png",
        );
        if (scenario === "competing") {
          const other = await request("attachments/id");
          expect(offers).toEqual([2 * 1024 * 1024, 0]);
          await other.body?.cancel();
        }
        const producer = output[0];
        if (!producer) throw new Error("Missing producer");
        const chunk = new Uint8Array(64 * 1024);
        for (let n = 0; n < 64; n++) producer.enqueue(chunk);
        await new Promise((done) => setTimeout(done, 10));
        expect(sender.getStats().activeHostWindowBytes).toBe(512 * 1024);
        const reader = response.body!.getReader();
        let received = 0;
        // Drain in bursts, like a peer receiving one flight per round trip.
        while (received < 4 * 1024 * 1024) {
          const part = await reader.read();
          if (part.done) throw new Error("Truncated response");
          received += part.value.length;
          if (received % (512 * 1024) === 0) await new Promise((done) => setTimeout(done, 1));
        }
        expect(acks).toBeGreaterThan(20);
        const window = sender.getStats().activeHostWindowBytes;
        if (scenario === "fast" || scenario === "competing") {
          expect(window).toBeGreaterThan(1024 * 1024);
          expect(window).toBeLessThanOrEqual(2 * 1024 * 1024);
        } else if (scenario === "slow") {
          expect(window).toBeGreaterThanOrEqual(256 * 1024);
          expect(window).toBeLessThan(512 * 1024);
        } else expect(window).toBe(scenario === "configured" ? 512 * 1024 : 1024 * 1024);
        expect(receiver.getStats().isolatedChannelOverflows).toBe(0);
        producer.close();
        expect((await reader.read()).done).toBe(true);
        if (scenario === "slow") {
          const warm = await request("attachments/id");
          expect(sender.getStats().activeHostWindowBytes).toBe(320 * 1024);
          await warm.body?.cancel();
          now += 31_000;
          const expired = await request("attachments/next");
          expect(sender.getStats().activeHostWindowBytes).toBe(512 * 1024);
          await expired.body?.cancel();
        }
      } finally {
        clock.mockRestore();
        await receiver.close();
        await sender.close();
      }
    },
  );
});

describe("WebSocket upload flow control", () => {
  const url = "https://relay.invalid/api/workspaces/w/attachments";
  function upload(body: ReadableStream<Uint8Array>, signal?: AbortSignal, path = url) {
    const init: RequestInit & { duplex: "half" } = {
      method: "POST",
      body,
      duplex: "half",
      headers: { "content-type": "application/octet-stream", "content-length": String(1024 * 1024) },
      signal: signal ?? null,
    };
    return new Request(path, init);
  }
  it.each(["negotiated", "metered", "unknown", "old-host", "old-client", "limited", "duplex"] as const)(
    "honors stream credit negotiation and current Host policy (%s)",
    async (scenario) => {
      const [client, host] = createLinkedStreams();
      let metered = scenario === "metered";
      const server = new RelayMux(
        host,
        scenario === "old-host"
          ? {}
          : {
              allowSmallUploadCredits: () => {
                if (scenario === "unknown") throw new Error("Unknown metering");
                return !metered;
              },
            },
      );
      const sender = new RelayMux(client, {
        adaptiveUploads: scenario !== "old-client",
        ...(scenario === "limited" ? { maxStreamBufferBytes: 512 * 1024 } : {}),
      });
      const send = host.send.bind(host);
      const grants: number[] = [];
      vi.spyOn(host, "send").mockImplementation((data) => {
        const wire = data instanceof Uint8Array ? data : data.subarray();
        if (wire[4] === MUX_FRAME.credit) grants.push(new DataView(wire.buffer, wire.byteOffset + 9, 4).getUint32(0));
        return send(data);
      });
      let posts = 0;
      server.serve(async (request) => {
        if (request.method === "GET") return new Response("ready");
        posts++;
        expect(request.headers.has("requestCredit")).toBe(false);
        const value = new Uint8Array(await request.arrayBuffer());
        expect(value.length).toBe(1024 * 1024);
        for (let i = 0; i < 32; i++) expect(value[i * 32768]).toBe(i);
        return new Response("received");
      });
      const sendBatch = async () => {
        grants.length = 0;
        const input = new ReadableStream<Uint8Array>({
          start(c) {
            for (let i = 0; i < 32; i++) c.enqueue(new Uint8Array(32768).fill(i));
            c.close();
          },
        });
        const reply = await sender.request(
          upload(input, undefined, scenario === "duplex" ? "https://relay.invalid/api/terminals/t/stream-duplex" : url),
        );
        expect(await reply.text()).toBe("received");
        expect(grants.length).toBeGreaterThan(0);
        return new Set(grants);
      };
      try {
        const reply = await sender.request(new Request("https://relay.invalid/api/host/identity?nonce=trial"));
        expect(reply.headers.has("uploadCredit")).toBe(false);
        expect(await sendBatch()).toEqual(new Set([scenario === "negotiated" ? 32768 : 131072]));
        expect(posts).toBe(1);
        if (scenario === "negotiated") {
          metered = true;
          expect(await sendBatch()).toEqual(new Set([131072]));
          expect(posts).toBe(2);
        }
      } finally {
        await sender.close();
        await server.close();
      }
    },
  );

  it.each(["adaptive", "explicit"] as const)(
    "finishes at most one partial upload record and respects a fixed receive limit (%s)",
    async (scenario) => {
      const [client, host] = createLinkedStreams();
      const fixed = scenario === "explicit";
      const paced = vi.spyOn(UploadPacer.prototype, "wait");
      const sender = new RelayMux(client, {
        adaptiveUploads: true,
        ...(fixed ? { maxStreamBufferBytes: 512 * 1024 } : {}),
      });
      const server = new RelayMux(host, { maxStreamBufferBytes: (fixed ? 512 : 1024) * 1024 });
      const stop = new AbortController();
      let finish!: () => void;
      const paused = new Promise<void>((done) => {
        finish = done;
      });
      let receive!: ReadableStreamDefaultReader<Uint8Array>;
      server.serve(async (req) => {
        if (req.method === "GET") return new Response("control");
        if (!req.body) throw new Error("Missing request body");
        receive = req.body.getReader();
        await paused;
        receive.releaseLock();
        return new Response("closed");
      });
      let sent = 0;
      const send = client.send.bind(client);
      vi.spyOn(client, "send").mockImplementation((data) => {
        const bytes = data instanceof Uint8Array ? data : data.subarray();
        if (bytes[4] === MUX_FRAME.data) sent += bytes.length - 9;
        return send(data);
      });
      const request = sender.request(
        upload(
          new ReadableStream({
            pull(c) {
              c.enqueue(new Uint8Array(48 * 1024));
            },
          }),
          stop.signal,
        ),
      );
      void request.catch(() => {});
      try {
        await vi.waitFor(() => expect(sent).toBe(10 * 48 * 1024));
        // A blocked producer has no claim on another file’s pacing slot.
        expect(paced).toHaveBeenCalledTimes(fixed ? 0 : 10);
        // The request stream prefetches one further record. Two reads
        // therefore release the first three-record grant.
        await receive.read();
        await receive.read();
        const expected = (fixed ? 13 : 14) * 48 * 1024;
        await vi.waitFor(() => expect(sent).toBe(expected));
        const control = await sender.request(new Request("https://relay.invalid/api/health"));
        expect(await control.text()).toBe("control");
        expect(sent).toBe(expected);
        expect(paced).toHaveBeenCalledTimes(fixed ? 0 : 14);
        expect(server.getStats().isolatedChannelOverflows).toBe(0);
      } finally {
        paced.mockRestore();
        stop.abort();
        finish();
        await request.catch(() => {});
        await sender.close();
        await server.close();
      }
    },
  );

  it("renews a pacing slot after a sibling shrinks the window during a wait", async () => {
    const [client, host] = createLinkedStreams();
    const sender = new RelayMux(client, { adaptiveUploads: true });
    const receiver = new RelayMux(host);
    const stops = [new AbortController(), new AbortController()] as const;
    let release!: () => void;
    const slot = new Promise<void>((r) => {
      release = r;
    });
    let slots = 0;
    const paced = vi.spyOn(UploadPacer.prototype, "wait").mockImplementation((bytes) => {
      if (bytes === 48 * 1024 && ++slots === 9) return slot;
    });
    const send = client.send.bind(client);
    let first = 0,
      second = 0;
    vi.spyOn(client, "send").mockImplementation((data) => {
      const wire = data instanceof Uint8Array ? data : data.subarray();
      if (wire[4] === MUX_FRAME.data) {
        if (wire.length === 48 * 1024 + 9) first++;
        else second++;
      }
      return send(data);
    });
    receiver.serve(async (req) => {
      if (req.method === "GET") return new Response("ok");
      await new Promise<void>((done) => req.signal.addEventListener("abort", () => done(), { once: true }));
      return new Response(null);
    });
    const start = (count: number, bytes: number, stop: AbortController) =>
      sender
        .request(
          upload(
            new ReadableStream<Uint8Array>({
              start(c) {
                for (let n = 0; n < count; n++) c.enqueue(new Uint8Array(bytes));
              },
            }),
            stop.signal,
          ),
        )
        .catch(() => {});
    const requests = [start(9, 48 * 1024, stops[0])];
    try {
      await vi.waitFor(() => expect(slots).toBe(9));
      expect(first).toBe(8);
      requests.push(start(1, 32 * 1024, stops[1]));
      await vi.waitFor(() => expect(second).toBe(1));
      release();
      expect(await (await sender.request(new Request("https://relay.invalid/api/health"))).text()).toBe("ok");
      expect(first).toBe(8);
      expect(slots).toBe(9);
      stops[1].abort();
      await vi.waitFor(() => expect(first).toBe(9));
      expect(slots).toBe(10);
    } finally {
      release();
      for (const stop of stops) stop.abort();
      await Promise.all(requests);
      paced.mockRestore();
      await sender.close();
      await receiver.close();
    }
  });

  it("releases each upload's old floor when its own first small grant arrives at a flat group budget", async () => {
    const [client, host] = createLinkedStreams();
    const sender = new RelayMux(client, { adaptiveUploads: true });
    const server = new RelayMux(host, { allowSmallUploadCredits: () => true });
    const producers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const stop = new AbortController();
    const requests: Promise<Response>[] = [];
    let now = 10,
      grants = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const send = host.send.bind(host);
    vi.spyOn(host, "send").mockImplementation((data) => {
      const wire = data instanceof Uint8Array ? data : data.subarray();
      if (wire[4] === MUX_FRAME.credit) grants++;
      return send(data);
    });
    server.serve(async (req) => {
      if (req.method === "GET") return new Response("ready");
      await req.arrayBuffer();
      return new Response("ok");
    });
    try {
      await sender.request(new Request("https://relay.invalid/api/host/identity"));
      for (let i = 0; i < 3; i++) {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            producers.push(c);
            c.enqueue(new Uint8Array(1024));
          },
        });
        const pending = sender.request(upload(body, stop.signal));
        void pending.catch(() => {});
        requests.push(pending);
      }
      await vi.waitFor(() => expect(sender.getStats().activeClientWindowBytes).toBe(186 * 1024));
      const push = async (index: number) => {
        const expected = grants + 1;
        now += 100;
        producers[index]?.enqueue(new Uint8Array(32 * 1024));
        await vi.waitFor(() => expect(grants).toBe(expected));
      };
      // Only the first stream has confirmed small grants when the group
      // reaches its minimum. The two other streams keep their legacy floors.
      for (let n = 0; n < 3; n++) await push(0);
      await push(1);
      expect(sender.getStats().activeClientWindowBytes).toBe(186 * 1024);
      await push(2);
      expect(sender.getStats().activeClientWindowBytes).toBe(90 * 1024);
    } finally {
      clock.mockRestore();
      stop.abort();
      await Promise.allSettled(requests);
      await sender.close();
      await server.close();
    }
  });

  it.each([401, 413])("cancels a waiting upload source on an early %s and delivers the error body", async (status) => {
    const [client, host] = createLinkedStreams();
    const sender = new RelayMux(client, { adaptiveUploads: true });
    const server = new RelayMux(host);
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({ cancel });
    server.serve((req) =>
      req.method === "GET"
        ? new Response("ok")
        : new Response("denied", { status, headers: { "x-ramulus-stream": "1" } }),
    );
    try {
      const reply = await sender.request(upload(source));
      expect(reply.status).toBe(status);
      expect(await reply.text()).toBe("denied");
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      expect(source.locked).toBe(false);
      expect(await (await sender.request(new Request("https://relay.invalid/api/health"))).text()).toBe("ok");
      expect(sender.activeStreamCount).toBe(0);
    } finally {
      await sender.close();
      await server.close();
    }
  });

  it("keeps interactive requests and a sibling upload moving behind a stalled body, and releases all waits on cancel", async () => {
    const [client, host] = createLinkedStreams();
    const sender = new RelayMux(client, { adaptiveUploads: true });
    const server = new RelayMux(host);
    const stop = new AbortController();
    const waiting = vi.fn();
    const cancelled = vi.fn();
    let done!: () => void;
    const stalled = new Promise<void>((resolve) => {
      done = resolve;
    });
    server.serve(async (req) => {
      if (req.method === "GET") return new Response("control");
      if (req.url.includes("paused")) {
        waiting();
        await stalled;
        return new Response("closed");
      }
      return new Response(String((await req.arrayBuffer()).byteLength));
    });
    const body = () =>
      new ReadableStream<Uint8Array>({
        pull(c) {
          c.enqueue(new Uint8Array(64 * 1024));
        },
        cancel: cancelled,
      });
    try {
      const paused = sender.request(upload(body(), stop.signal, `${url}?paused=1`));
      void paused.catch(() => {});
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
      const other = sender.request(
        upload(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(1024 * 1024));
              c.close();
            },
          }),
        ),
      );
      const control = await sender.request(new Request("https://relay.invalid/api/health"));
      expect(await control.text()).toBe("control");
      expect(await (await other).text()).toBe(String(1024 * 1024));
      stop.abort();
      await expect(paused).rejects.toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => expect(cancelled).toHaveBeenCalledOnce());
      expect(sender.activeStreamCount).toBe(0);
      expect(sender.getStats().isolatedChannelResets).toBe(1);
      expect(server.getStats().isolatedChannelOverflows).toBe(0);
    } finally {
      stop.abort();
      done();
      await sender.close();
      await server.close();
    }
  });
});

describe("Concurrent file transfers in opposite directions", () => {
  const preview = "https://relay.invalid/api/workspaces/w/file-preview?path=test.png";
  const files = "https://relay.invalid/api/workspaces/w/attachments";
  const health = "https://relay.invalid/api/health";
  function credits(socket: MessageStream, onData?: () => void) {
    const observed: { length: number; bytes: number }[] = [];
    const send = socket.send.bind(socket);
    vi.spyOn(socket, "send").mockImplementation((data) => {
      const wire = data instanceof Uint8Array ? data : data.subarray();
      const view = new DataView(wire.buffer, wire.byteOffset, wire.length);
      for (let offset = 0; offset < wire.length; ) {
        const length = view.getUint32(offset + 5);
        if (wire[offset + 4] === MUX_FRAME.data) onData?.();
        if (wire[offset + 4] === MUX_FRAME.credit) observed.push({ length, bytes: view.getUint32(offset + 9) });
        offset += 9 + length;
      }
      return send(data);
    });
    return observed;
  }

  it.each(["both", "old-client", "old-host", "metered", "explicit"] as const)(
    "negotiates per direction without changing consumed counts and stops reporting when the other transfer ends (%s)",
    async (mode) => {
      const [client, host] = createLinkedStreams();
      const current = mode === "both" || mode === "metered";
      const small = mode === "both";
      const local = new RelayMux(client, {
        adaptiveDownloads: mode !== "old-client",
        adaptiveUploads: mode !== "old-client",
        ...(mode === "explicit" ? { maxStreamBufferBytes: 512 * 1024 } : {}),
      });
      const remote = new RelayMux(host, {
        adaptiveDownloads: mode !== "old-host",
        ...(mode !== "old-host" ? { allowSmallUploadCredits: () => small } : {}),
      });
      const fromClient = credits(client),
        fromHost = credits(host);
      const stop = new AbortController();
      let pushes!: ReadableStreamDefaultController<Uint8Array>, pulls!: ReadableStreamDefaultController<Uint8Array>;
      remote.serve(async (req) => {
        expect(req.headers.has("rateCredit")).toBe(false);
        expect(req.headers.has("idleRttMs")).toBe(false);
        if (req.method === "POST") return new Response(String((await req.arrayBuffer()).byteLength));
        if (new URL(req.url).pathname !== new URL(preview).pathname) return new Response("ready");
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              pulls = c;
            },
          }),
          { headers: { "x-ramulus-relay-metered": small ? "0" : "1", "x-ramulus-stream": "1" } },
        );
      });
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          pushes = c;
        },
      });
      const init: RequestInit & { duplex: "half" } = {
        method: "POST",
        body,
        duplex: "half",
        signal: stop.signal,
        headers: { "content-type": "application/octet-stream", "content-length": String(512 * 1024) },
      };
      try {
        await local.request(new Request("https://relay.invalid/api/host/identity"));
        const download = await local.request(new Request(preview, { signal: stop.signal }));
        expect(download.headers.has("rateCredit")).toBe(false);
        const downloaded = download.arrayBuffer();
        const upload = local.request(new Request(files, init));
        void downloaded.catch(() => {});
        void upload.catch(() => {});
        pushes.enqueue(new Uint8Array(1024));
        pulls.enqueue(new Uint8Array(1024));
        await local.ping(1000);
        for (let n = 0; n < 8; n++) {
          pushes.enqueue(new Uint8Array(32 * 1024));
          pulls.enqueue(new Uint8Array(32 * 1024));
        }
        await vi.waitFor(() => {
          expect(fromClient.length).toBeGreaterThan(0);
          expect(fromHost.length).toBeGreaterThan(0);
        });
        for (const grants of [fromClient, fromHost]) {
          expect(grants.every((g) => g.length === (current ? 8 : 4))).toBe(true);
          expect(grants[0]?.bytes).toBe((small ? 32 : 128) * 1024 + 1024);
        }
        pushes.enqueue(new Uint8Array(255 * 1024));
        pushes.close();
        expect(await (await upload).text()).toBe(String(512 * 1024));
        const before = fromClient.length;
        pulls.enqueue(new Uint8Array(384 * 1024));
        pulls.close();
        expect((await downloaded).byteLength).toBe(641 * 1024);
        await local.ping(1000);
        expect(fromClient.length).toBeGreaterThan(before);
        expect(fromClient.slice(before).every((g) => g.length === 4)).toBe(true);
        expect(local.getStats().isolatedChannelResets).toBe(0);
        expect(remote.getStats().isolatedChannelOverflows).toBe(0);
      } finally {
        stop.abort();
        await local.close();
        await remote.close();
      }
    },
  );

  function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  it("reserves the opening download window for pending siblings only until a consumer returns credit", async () => {
    const [client, host] = createLinkedStreams();
    const local = new RelayMux(client, { adaptiveDownloads: true });
    const remote = new RelayMux(host, { adaptiveDownloads: true });
    const stop = new AbortController();
    const blocked = gate();
    let opened = 0;
    let emitted = 0;
    const send = host.send.bind(host);
    vi.spyOn(host, "send").mockImplementation((data) => {
      const bytes = data instanceof Uint8Array ? data : data.subarray();
      if (bytes[4] === MUX_FRAME.data) emitted += bytes.byteLength - 9;
      return send(data);
    });
    remote.serve(async (req) => {
      if (new URL(req.url).pathname === "/api/host/identity") return new Response(null);
      if (new URL(req.url).searchParams.has("wait")) {
        opened++;
        await blocked.promise;
        return new Response(null);
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(1024));
            for (let n = 0; n < 32; n++) c.enqueue(new Uint8Array(32 * 1024));
            c.close();
          },
        }),
        { headers: { "x-ramulus-stream": "1", "x-ramulus-relay-metered": "0" } },
      );
    });
    await local.request(new Request("https://relay.invalid/api/host/identity"));
    const paused = [1, 2].map((i) => local.request(new Request(`${preview}&wait=${i}`, { signal: stop.signal })));
    const all = Promise.allSettled(paused);
    try {
      await vi.waitFor(() => expect(opened).toBe(2));
      const file = await local.request(new Request(preview));
      await vi.waitFor(() => expect(emitted).toBeGreaterThan(128 * 1024));
      await local.ping(1000);
      expect(emitted).toBeLessThanOrEqual((512 * 1024) / 3);
      expect((await file.arrayBuffer()).byteLength).toBe(1025 * 1024);
      expect(remote.getStats().isolatedChannelResets).toBe(0);
    } finally {
      blocked.resolve();
      stop.abort();
      await all;
      await local.close();
      await remote.close();
    }
  });

  it("reports upload speed while a negotiated GET is still waiting for its headers", async () => {
    const [client, host] = createLinkedStreams();
    const local = new RelayMux(client, { adaptiveUploads: true, adaptiveDownloads: true });
    const remote = new RelayMux(host, { adaptiveDownloads: true });
    const grants = credits(host);
    const release = gate();
    const waiting = gate();
    remote.serve(async (req) => {
      if (req.method === "GET") {
        waiting.resolve();
        await release.promise;
        return new Response(null);
      }
      return new Response(String((await req.arrayBuffer()).byteLength));
    });
    const request = local.request(new Request(preview));
    const upload = async () =>
      local.request(
        new Request(files, {
          method: "POST",
          body: new Uint8Array(512 * 1024),
          headers: { "content-type": "application/octet-stream" },
        }),
      );
    try {
      await waiting.promise;
      expect(await (await upload()).text()).toBe(String(512 * 1024));
      expect(grants.length).toBeGreaterThan(0);
      expect(grants.every((g) => g.length === 8)).toBe(true);
      release.resolve();
      await request;
      const before = grants.length;
      expect(await (await upload()).text()).toBe(String(512 * 1024));
      expect(grants.length).toBeGreaterThan(before);
      expect(grants.slice(before).every((g) => g.length === 4)).toBe(true);
    } finally {
      release.resolve();
      await request.catch(() => {});
      await local.close();
      await remote.close();
    }
  });

  it("keeps a usable feedback time when switching from duplex to download-only credits", async () => {
    const [client, host] = createLinkedStreams();
    const local = new RelayMux(client, { adaptiveUploads: true, adaptiveDownloads: true });
    const remote = new RelayMux(host, { adaptiveDownloads: true });
    let clockMs = 100;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => clockMs);
    let plain = 0,
      extended = 0;
    const send = client.send.bind(client);
    vi.spyOn(client, "send").mockImplementation((data) => {
      const wire = data instanceof Uint8Array ? data : data.subarray();
      if (wire[4] === MUX_FRAME.credit) {
        if (wire.byteLength === 17) extended++;
        else clockMs += plain++ === 0 ? 120 : 5;
      }
      return send(data);
    });
    let push!: ReadableStreamDefaultController<Uint8Array>, pull!: ReadableStreamDefaultController<Uint8Array>;
    remote.serve(async (req) => {
      if (req.method === "POST") return new Response(String((await req.arrayBuffer()).byteLength));
      if (new URL(req.url).pathname === "/api/health") {
        clockMs += 100;
        return new Response("ready");
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            pull = c;
          },
        }),
        { headers: { "x-ramulus-stream": "1", "x-ramulus-relay-metered": "0" } },
      );
    });
    const stop = new AbortController();
    try {
      await (await local.request(new Request(health))).text();
      const download = await local.request(new Request(preview, { signal: stop.signal }));
      const body = download.arrayBuffer();
      void body.catch(() => {});
      const init: RequestInit & { duplex: "half" } = {
        method: "POST",
        signal: stop.signal,
        duplex: "half",
        body: new ReadableStream<Uint8Array>({
          start(c) {
            push = c;
          },
        }),
        headers: { "content-type": "application/octet-stream", "content-length": String(96 * 1024) },
      };
      const upload = local.request(new Request(files, init));
      void upload.catch(() => {});
      push.enqueue(new Uint8Array(96 * 1024));
      await local.ping(1000);
      pull.enqueue(new Uint8Array(32 * 1024));
      await vi.waitFor(() => expect(extended).toBe(1));
      push.close();
      expect(await (await upload).text()).toBe(String(96 * 1024));
      for (let i = 0; i < 6; i++) pull.enqueue(new Uint8Array(32 * 1024));
      await vi.waitFor(() => expect(plain).toBe(6));
      await local.ping(1000);
      expect(remote.getStats().activeHostWindowBytes).toBeGreaterThan(256 * 1024);
      pull.close();
      expect((await body).byteLength).toBe(224 * 1024);
    } finally {
      stop.abort();
      clock.mockRestore();
      await local.close();
      await remote.close();
    }
  });

  it.each(["compressed", "clean", "fast", "expired"] as const)(
    "bounds a late credit train from a legacy peer only during reverse traffic (%s)",
    async (scenario) => {
      const [client, host] = createLinkedStreams();
      const local = new RelayMux(client);
      const remote = new RelayMux(host, { adaptiveDownloads: true });
      const stop = new AbortController();
      let now = 10;
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
      let downloads!: ReadableStreamDefaultController<Uint8Array>;
      const counts = credits(client, () => {
        now += scenario === "fast" ? 1 : 48;
      });
      remote.serve(async (req) => {
        if (req.method === "POST") {
          await req.arrayBuffer();
          return new Response("ok");
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              downloads = c;
            },
          }),
          { headers: { "x-ramulus-stream": "1" } },
        );
      });
      try {
        const reply = await local.request(new Request(preview, { signal: stop.signal }));
        downloads.enqueue(new Uint8Array(1024));
        for (let n = 0; n < 12; n++) downloads.enqueue(new Uint8Array(32768));
        await local.ping(1000);
        expect(counts).toHaveLength(0);
        if (scenario !== "clean") {
          const req = new Request(files, {
            method: "POST",
            body: new Uint8Array(256 * 1024),
            headers: { "content-type": "application/octet-stream" },
          });
          expect(await (await local.request(req)).text()).toBe("ok");
        }
        now += scenario === "expired" ? 1300 : 380;
        const body = reply.arrayBuffer();
        await vi.waitFor(() => expect(counts).toHaveLength(3));
        await local.ping(1000);
        const ceiling = remote.getStats().activeHostWindowBytes;
        if (scenario === "compressed") expect(ceiling).toBe(320 * 1024);
        else expect(ceiling).toBeGreaterThanOrEqual(512 * 1024);
        expect(counts.every((c) => c.length === 4)).toBe(true);
        downloads.close();
        expect((await body).byteLength).toBe(385 * 1024);
      } finally {
        clock.mockRestore();
        stop.abort();
        await local.close();
        await remote.close();
      }
    },
  );

  it.each(["unnegotiated", "over-credit", "invalid-rate"] as const)(
    "rejects an invalid extended credit on its own stream and keeps the session usable (%s)",
    async (scenario) => {
      const [client, host] = createLinkedStreams();
      const local = new RelayMux(client, { adaptiveUploads: scenario !== "unnegotiated" });
      const remote = new RelayMux(host, { adaptiveDownloads: true });
      const cancel = vi.fn();
      const observed = vi.fn();
      const send = host.send.bind(host);
      vi.spyOn(host, "send").mockImplementation((data) => {
        const wire = data instanceof Uint8Array ? data : data.subarray();
        if (wire[4] !== MUX_FRAME.credit || observed.mock.calls.length) return send(data);
        observed();
        const updated = new Uint8Array(17);
        updated.set(wire.subarray(0, 9));
        const view = new DataView(updated.buffer);
        view.setUint32(5, 8);
        view.setUint32(9, scenario === "over-credit" ? 0xffffffff : 128 * 1024);
        view.setUint32(13, scenario === "invalid-rate" ? 65537 : 1024);
        return send(updated);
      });
      remote.serve(async (req) => {
        if (req.method === "GET") return new Response("ok");
        await req.arrayBuffer();
        return new Response("unexpected");
      });
      const init: RequestInit & { duplex: "half" } = {
        method: "POST",
        duplex: "half",
        headers: { "content-type": "application/octet-stream" },
        body: new ReadableStream({
          pull(c) {
            c.enqueue(new Uint8Array(32 * 1024));
          },
          cancel,
        }),
      };
      try {
        await expect(local.request(new Request(files, init))).rejects.toThrow(/Invalid Relay HTTP/);
        expect(observed).toHaveBeenCalledOnce();
        expect(local.getStats().isolatedChannelResets).toBe(1);
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
        expect(await (await local.request(new Request(health))).text()).toBe("ok");
      } finally {
        await local.close();
        await remote.close();
      }
    },
  );
});
