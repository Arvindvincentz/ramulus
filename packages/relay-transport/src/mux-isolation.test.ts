import type { MessageStream, StreamMessageEvent } from "@libp2p/interface";
import { describe, expect, it, vi } from "vitest";
import { RelayChannelOverflowError, RelayMux } from "./mux.ts";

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
