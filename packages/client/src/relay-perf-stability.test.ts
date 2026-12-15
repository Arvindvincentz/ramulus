import { encodeTerminalDataPacket, HostAccessRoutes, Routes } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostClient } from "./host-client.ts";
import { createSharedSseSession, SharedSseCatchupError, type SharedSseEnvironment } from "./shared-sse.ts";
import { connectTerminalSession } from "./terminal-socket.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function createFakeSharedEnv(): SharedSseEnvironment {
  const channels = new Map<string, Set<(data: unknown) => void>>();
  let lockHolder: Promise<void> = Promise.resolve();
  return {
    createChannel(name) {
      let peers = channels.get(name);
      if (!peers) {
        peers = new Set();
        channels.set(name, peers);
      }
      let myHandler: ((data: unknown) => void) | null = null;
      return {
        postMessage(message) {
          for (const handler of [...peers]) {
            if (handler !== myHandler) queueMicrotask(() => handler(structuredClone(message)));
          }
        },
        close() {
          if (myHandler) peers.delete(myHandler);
          myHandler = null;
        },
        setHandler(handler) {
          if (myHandler) peers.delete(myHandler);
          myHandler = handler;
          if (handler) peers.add(handler);
        },
      };
    },
    locks: {
      async request(_name, options, callback) {
        const prev = lockHolder;
        let release!: () => void;
        lockHolder = new Promise<void>((r) => {
          release = r;
        });
        await Promise.race([
          prev,
          new Promise<never>((_res, rej) => {
            if (options.signal?.aborted) rej(options.signal.reason);
            else options.signal?.addEventListener("abort", () => rej(options.signal?.reason), { once: true });
          }),
        ]);
        try {
          return await callback({});
        } finally {
          release();
        }
      },
    },
  };
}

describe("Wave 3 Relay connection stability & scheduling guarantees", () => {
  it("SharedSSE emits local Leader ticks past Relay silence and replays ring-buffer events 0-RTT to late Followers", async () => {
    vi.useFakeTimers();
    const env = createFakeSharedEnv();
    const abort = new AbortController();

    let pushEvent!: (ev: { seq: number; type: string }) => void;
    const leader = createSharedSseSession<{ seq: number; type: string }>({
      key: "relay-host-1",
      since: 10,
      signal: abort.signal,
      initialFocus: null,
      env,
      leaderTickMs: 20_000,
      silenceTimeoutMs: 50_000,
      openDirect(_since, sig, onOpen) {
        return {
          async *[Symbol.asyncIterator]() {
            onOpen?.({ instanceId: "inst-1" });
            while (!sig.aborted) {
              const ev = await new Promise<{ seq: number; type: string } | null>((resolve) => {
                pushEvent = resolve;
                sig.addEventListener("abort", () => resolve(null), { once: true });
              });
              if (!ev) break;
              yield ev;
            }
          },
        };
      },
    })!;

    const leaderEvents: Array<{ seq: number; type: string }> = [];
    const leaderDrain = (async () => {
      for await (const ev of leader.stream) leaderEvents.push(ev);
    })();

    await vi.advanceTimersByTimeAsync(10);
    expect(leader.role()).toBe("leader");

    // Emit seq 11 and 12 on Leader before Follower joins at since=10
    pushEvent({ seq: 11, type: "test" });
    await vi.advanceTimersByTimeAsync(5);
    pushEvent({ seq: 12, type: "test" });
    await vi.advanceTimersByTimeAsync(5);

    const followerAbort = new AbortController();
    const follower = createSharedSseSession<{ seq: number; type: string }>({
      key: "relay-host-1",
      since: 10,
      signal: followerAbort.signal,
      initialFocus: null,
      env,
      leaderTickMs: 20_000,
      silenceTimeoutMs: 50_000,
      openDirect() {
        throw new Error("Follower should not open direct SSE while Leader is healthy");
      },
    })!;

    const followerEvents: Array<{ seq: number; type: string }> = [];
    const followerDrain = (async () => {
      for await (const ev of follower.stream) followerEvents.push(ev);
    })();

    // Follower catches up seq 11 & 12 from Leader's in-RAM ring buffer with 0 network round trips!
    await vi.advanceTimersByTimeAsync(20);
    expect(follower.role()).toBe("follower");
    expect(followerEvents.map((e) => e.seq)).toEqual([11, 12]);

    // Advance 90s with ZERO network `: ping` — Leader's 20s local BroadcastChannel ticks keep Follower alive!
    await vi.advanceTimersByTimeAsync(90_000);
    pushEvent({ seq: 13, type: "after-silence" });
    await vi.advanceTimersByTimeAsync(20);
    expect(followerEvents.map((e) => e.seq)).toEqual([11, 12, 13]);

    // A Follower joining far behind the ring buffer (since=1) receives typed SharedSseCatchupError!
    const staleFollower = createSharedSseSession<{ seq: number; type: string }>({
      key: "relay-host-1",
      since: 1,
      signal: followerAbort.signal,
      initialFocus: null,
      env,
      openDirect() {
        throw new Error("should not open");
      },
    })!;
    const staleErr = (async () => {
      for await (const _ev of staleFollower.stream) {
        /* drain */
      }
    })().catch((e) => e);
    await vi.advanceTimersByTimeAsync(20);
    expect(await staleErr).toBeInstanceOf(SharedSseCatchupError);

    followerAbort.abort();
    abort.abort();
    await Promise.allSettled([leaderDrain, followerDrain]);
  });

  it("connectTerminalSession uses duplex mode over Relay and rebinds seamlessly on route change without firing onClose", async () => {
    let routeKind: "relay" | "lan" = "relay";
    const routeListeners: Array<() => void> = [];
    const duplexWrites: Uint8Array[] = [];
    const receivedData: string[] = [];
    const modes: string[] = [];
    const onClose = vi.fn();
    let sseOpenCount = 0;

    const session = connectTerminalSession(
      "term-1",
      {
        onOpen: (m) => modes.push(m),
        onData: (d) => {
          receivedData.push(d);
        },
        onExit: () => {},
        onClose,
      },
      {
        getBaseUrl: () => "https://host.invalid",
        getDirectBaseUrl: () => null,
        getRouteKind: () => routeKind,
        onRouteChange: (cb) => {
          routeListeners.push(cb);
        },
        issueTicket: async () => {
          throw new Error("no ws ticket in test");
        },
        duplexStream: async (_id, sig) => ({
          send: (pkt) => duplexWrites.push(pkt),
          closeInput: () => {},
          frames: {
            async *[Symbol.asyncIterator]() {
              yield encodeTerminalDataPacket(42, "hello-duplex");
              await new Promise<void>((resolve) => {
                sig.addEventListener("abort", () => resolve(), { once: true });
              });
            },
          },
        }),
        sseStream: async function* (_id, sig, opts) {
          sseOpenCount++;
          expect(opts?.since).toBe(42);
          opts?.onOpen?.();
          yield { type: "data", data: "after-rebind", cursor: 55 };
          await new Promise<void>((resolve) => {
            sig.addEventListener("abort", () => resolve(), { once: true });
          });
        },
        httpInput: async () => {},
        httpResize: async () => {},
      },
    );

    await vi.waitFor(() => expect(modes).toEqual(["duplex"]));
    await vi.waitFor(() => expect(receivedData).toEqual(["hello-duplex"]));
    await session.sendInput("ls\n");
    expect(duplexWrites.length).toBe(1);

    // Switch route -> rebinds seamlessly from cursor=42 onto SSE fallback without calling onClose!
    routeKind = "lan";
    for (const cb of routeListeners) cb();
    await vi.waitFor(() => expect(sseOpenCount).toBe(1));
    await vi.waitFor(() => expect(receivedData).toEqual(["hello-duplex", "after-rebind"]));
    expect(onClose).not.toHaveBeenCalled();

    session.close();
  });

  it("HostClient 4-lane priority limiter lets P0 mutations bypass congested P2 reads immediately", async () => {
    const startedPaths: string[] = [];
    const resolvers: Array<() => void> = [];
    const mockFetch: typeof fetch = (input) => {
      const url = new URL(String(input));
      startedPaths.push(url.pathname);
      return new Promise<Response>((resolve) => {
        resolvers.push(() =>
          resolve(
            Response.json(
              url.pathname === Routes.commands
                ? { commandId: "c1", status: "accepted", at: Date.now() }
                : { entries: [] },
            ),
          ),
        );
      });
    };

    const client = createHostClient({ baseUrl: "http://127.0.0.1:4317", fetch: mockFetch, retryDelaysMs: [] });
    // Saturate all 4 direct HTTP/1.1 read slots with P2 background reads
    const reads = [
      client.snapshotDeferred?.(),
      client.snapshotDeferred?.(),
      client.snapshotDeferred?.(),
      client.snapshotDeferred?.(),
      client.snapshotDeferred?.(), // 5th read queued!
    ];
    expect(startedPaths.length).toBe(4);

    // P0 mutation MUST bypass the congested read pool immediately!
    const cmd = client.command("agent.pin", { agentId: "a-1", pinned: true }, "c1");
    expect(startedPaths.length).toBe(5);
    expect(startedPaths[4]).toBe(Routes.commands);
    expect(HostAccessRoutes.directIce).toBe("/api/host/session/direct/ice");

    // Release all in-flight fetches cleanly
    while (resolvers.length > 0) {
      resolvers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    }
    await Promise.allSettled([...reads, cmd]);
  });
});
