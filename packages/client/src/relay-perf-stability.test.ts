import { decodeTerminalClientPacket, encodeTerminalDataPacket, HostAccessRoutes, Routes } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyNatCandidates } from "./direct-path.ts";
import { createHostClient } from "./host-client.ts";
import {
  computeAdaptiveReadLimit,
  computeAdaptiveTimeoutMs,
  computeDirectHedgeDelayMs,
  createLinkQualityTracker,
} from "./link-quality.ts";
import { createSharedSseSession, SharedSseCatchupError, type SharedSseEnvironment } from "./shared-sse.ts";
import { createTerminalInputQueue } from "./terminal-input.ts";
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

    await session.resize(72, 24, { claim: false });
    await vi.waitFor(() => expect(modes).toEqual(["duplex"]));
    await vi.waitFor(() => expect(receivedData).toEqual(["hello-duplex"]));
    expect(decodeTerminalClientPacket(duplexWrites[0]!, 1024)).toEqual({
      type: "resize",
      cols: 72,
      rows: 24,
      claim: false,
    });
    await session.resize(110, 35);
    expect(decodeTerminalClientPacket(duplexWrites[1]!, 1024)).toEqual({
      type: "resize",
      cols: 110,
      rows: 35,
      claim: true,
    });
    await session.sendInput("ls\n");
    expect(duplexWrites.length).toBe(3);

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

  it("keeps a weak link responsive and expires queued work without starting it", async () => {
    const calls: string[] = [];
    const deadlines: AbortController[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const deadline = new AbortController();
      deadlines.push(deadline);
      return deadline.signal;
    });
    let resolve!: () => void;
    const promise = new Promise<void>((release) => {
      resolve = release;
    });
    const client = createHostClient({
      baseUrl: "https://host.invalid",
      requestTimeoutMs: 5_000,
      retryDelaysMs: [],
      getRouteKind: () => "relay",
      getLowBandwidthMode: () => "on",
      fetch: async (input) => {
        const path = new URL(String(input)).pathname;
        calls.push(path);
        if (path.startsWith(Routes.snapshotDeferred)) await promise;
        return Response.json([]);
      },
    });
    const first = client.snapshotDeferred?.()?.catch(() => {});
    const queued = deadlines.length;
    const waiting = client.snapshotDeferred?.();
    try {
      expect(calls).toHaveLength(1);
      expect(deadlines.length).toBe(queued + 1);
      await expect(client.listFiles("w", "")).resolves.toEqual([]);
      deadlines[queued]?.abort(new DOMException("Deadline expired", "TimeoutError"));
      await expect(waiting).rejects.toMatchObject({ name: "TimeoutError" });
      expect(calls).toHaveLength(2);
    } finally {
      resolve();
      await first;
    }
    expect(calls).toHaveLength(2);
  });

  it.each(["paced", "stopped", "loss", "manual", "slow_cellular", "save_data", "lan"] as const)(
    "reserves control reads only during a paced, loss-free Relay download (%s)",
    async (scenario) => {
      const calls: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const client = createHostClient({
        baseUrl: "https://host.invalid",
        retryDelaysMs: [],
        getRouteKind: () => (scenario === "lan" ? "lan" : "relay"),
        pacingLegacyDownloads: () => scenario !== "stopped",
        getLowBandwidthMode: () => (scenario === "manual" ? "on" : "auto"),
        getLinkQuality: () => ({
          grade: "poor",
          constrained: true,
          srttMs: 520,
          jitterMs: 180,
          reason: scenario === "slow_cellular" || scenario === "save_data" ? scenario : "high_jitter",
          lastSyncedAt: null,
          lossRate: scenario === "loss" ? 0.25 : 0,
        }),
        fetch: async (input) => {
          calls.push(new URL(String(input)).pathname);
          await gate;
          return Response.json([]);
        },
      });
      const background = [client.snapshotDeferred?.(), client.snapshotDeferred?.()];
      const preview = client.readFilePreview("w", "image.png");
      const reads = Array.from({ length: 5 }, (_, n) => client.listFiles("w", String(n)));
      const all = Promise.allSettled([...background, preview, ...reads]);
      try {
        expect(calls).toHaveLength(scenario === "paced" ? 6 : 2);
        expect(calls).not.toContain(Routes.filePreview("w"));
      } finally {
        release();
        await all;
      }
      expect(calls).toHaveLength(8);
      expect(calls).toContain(Routes.filePreview("w"));
    },
  );

  it("Tailscale netcheck classifyNatCandidates distinguishes easy NAT, symmetric NAT, UDP blocked and unknown", () => {
    // Consistent reflexive port across two STUN servers -> easy (Endpoint-Independent Mapping)
    expect(
      classifyNatCandidates(
        [
          "candidate:1 1 udp 2122260223 192.168.1.10 51234 typ host",
          "candidate:2 1 udp 1686052607 203.0.113.5 41000 typ srflx raddr 192.168.1.10 rport 51234",
          "candidate:3 1 udp 1686052606 203.0.113.5 41000 typ srflx raddr 192.168.1.10 rport 51234",
        ],
        true,
      ),
    ).toBe("easy");

    // Different reflexive ports from the same local base -> hard_symmetric (MappingVariesByDestIP)
    expect(
      classifyNatCandidates(
        [
          "a=candidate:2 1 udp 1686052607 203.0.113.5 41000 typ srflx raddr 192.168.1.10 rport 51234",
          "a=candidate:3 1 udp 1686052606 203.0.113.5 41888 typ srflx raddr 192.168.1.10 rport 51234",
        ],
        true,
      ),
    ).toBe("hard_symmetric");

    // Only host candidates after gather finished -> udp_blocked
    expect(classifyNatCandidates(["candidate:1 1 udp 2122260223 192.168.1.10 51234 typ host"], true)).toBe(
      "udp_blocked",
    );

    // Empty candidate list -> unknown (never false-flags mocked or aborted tests)
    expect(classifyNatCandidates([], true)).toBe("unknown");
  });

  it("does not infer a hard NAT from unrelated interfaces or hidden related endpoints", () => {
    const first = "candidate:1 1 udp 1 203.0.113.1 41000 typ srflx";
    const second = "candidate:2 1 udp 1 203.0.113.2 41002 typ srflx";
    for (const missing of [
      "",
      " raddr 0.0.0.0 rport 0",
      " raddr :: rport 0",
      " raddr 0.0.0.0 rport 5001",
      " raddr :: rport 5001",
      " raddr 10.0.0.2 rport 99999",
    ]) {
      expect(classifyNatCandidates([first + missing, second + missing], true)).toBe("unknown");
    }
    expect(
      classifyNatCandidates([`${first} raddr 10.0.0.1 rport 5001`, `${second} raddr 10.0.0.2 rport 5001`], true),
    ).toBe("easy");
    expect(
      classifyNatCandidates([`${first} raddr 10.0.0.1 rport 5001`, `${second} raddr 10.0.0.1 rport 5011`], true),
    ).toBe("easy");
    expect(
      classifyNatCandidates(
        [`${first} raddr 10.0.0.1 rport 5001`, `${second.replace("2 1 udp", "2 2 udp")} raddr 10.0.0.1 rport 5001`],
        true,
      ),
    ).toBe("easy");
    const wildcard = [first, second.replace("candidate:2", "candidate:1")].map(
      (line) => `${line} raddr 0.0.0.0 rport 50283`,
    );
    expect(classifyNatCandidates(wildcard, true)).toBe("hard_symmetric");
    expect(
      classifyNatCandidates(
        wildcard.map((line) => line.replace("50283", "9")),
        true,
      ),
    ).toBe("unknown");
    expect(classifyNatCandidates(["candidate:1 1 tcp 1 192.168.0.2 9 typ host tcptype active"], true)).toBe("unknown");
    expect(classifyNatCandidates(["candidate:1 1 udp 1 192.168.0.2 0 typ host"], true)).toBe("unknown");
    expect(classifyNatCandidates(["candidate:1 1 udp 1 2001:db8::1 41002 typ host"], true)).toBe("unknown");
    expect(classifyNatCandidates(["candidate:1 1 udp 1 fd00::42 41002 typ host"], true)).toBe("udp_blocked");
  });

  it("RFC 6298 link quality tracker computes SRTT, jitter, loss rate, hysteresis and adaptive concurrency/timeouts", () => {
    const tracker = createLinkQualityTracker();
    tracker.recordRtt(40);
    expect(tracker.snapshot().jitterMs).toBeNull();
    tracker.recordRtt(44);
    const healthy = tracker.snapshot({ relayMetered: false, lowBandwidthMode: "auto" });
    expect(healthy.grade).toBe("excellent");
    expect(healthy.constrained).toBe(false);
    expect(computeAdaptiveReadLimit("relay", healthy, "auto")).toBe(8);
    expect(computeAdaptiveTimeoutMs(8_000, healthy)).toBe(8_000);

    // Simulate jittery weak-network burst (high RTT + variance + transport failures)
    tracker.recordRtt(620);
    tracker.recordRtt(850);
    tracker.recordOutcome(false);
    tracker.recordOutcome(false);
    tracker.recordOutcome(false);
    const poor = tracker.snapshot({ relayMetered: true, lowBandwidthMode: "auto" });
    expect(poor.grade).toBe("poor");
    expect(poor.constrained).toBe(true);
    expect(poor.lossRate).toBeGreaterThanOrEqual(0.2);
    expect(computeAdaptiveReadLimit("relay", poor, "auto")).toBe(2);
    expect(computeAdaptiveTimeoutMs(8_000, poor)).toBeGreaterThan(8_000);

    // Manual data-saver forces constrained + 2 read slots even on healthy LAN
    const manual = tracker.snapshot({ relayMetered: false, lowBandwidthMode: "on" });
    expect(manual.constrained).toBe(true);
    expect(manual.reason).toBe("manual");
    expect(computeAdaptiveReadLimit("lan", healthy, "on")).toBe(2);

    // Direct hedge delay stays bounded inside [900, 2500] ms
    expect(computeDirectHedgeDelayMs(20, 5, 80)).toBe(900);
    expect(computeDirectHedgeDelayMs(400, 150, 200)).toBe(1_800);
    expect(computeDirectHedgeDelayMs(900, 300, 600)).toBe(2_500);

    // Real verified low-RTT/0-loss link overrides stale browser effectiveType="3g" hints
    const origConn = (navigator as { connection?: unknown }).connection;
    Object.defineProperty(navigator, "connection", { value: { effectiveType: "3g" }, configurable: true });
    try {
      const fastTracker = createLinkQualityTracker();
      fastTracker.recordRtt(4);
      fastTracker.recordRtt(5);
      const fastSnap = fastTracker.snapshot({ relayMetered: false, lowBandwidthMode: "auto" });
      expect(fastSnap.grade).toBe("excellent");
      expect(fastSnap.constrained).toBe(false);
    } finally {
      Object.defineProperty(navigator, "connection", { value: origConn, configurable: true });
    }
  });

  it("keeps the first LAN burst responsive while sustained jitter reduces concurrency", () => {
    const tracker = createLinkQualityTracker();
    tracker.recordRtt(5);
    tracker.recordRtt(110);
    expect(computeAdaptiveReadLimit("lan", tracker.snapshot())).toBe(4);
    tracker.recordRtt(510);
    tracker.recordRtt(680);
    expect(tracker.snapshot().grade).toBe("poor");
    expect(computeAdaptiveReadLimit("lan", tracker.snapshot())).toBe(2);
  });

  it("reserves one of two poor-link slots for an interactive request", async () => {
    const startedPaths: string[] = [];
    const resolvers: Array<() => void> = [];
    const mockFetch: typeof fetch = (input) => {
      const url = new URL(String(input));
      startedPaths.push(url.pathname);
      return new Promise<Response>((resolve) => {
        resolvers.push(() => resolve(Response.json({ entries: [] })));
      });
    };

    const poorQuality = {
      grade: "poor" as const,
      srttMs: 680,
      jitterMs: 190,
      lossRate: 0.25,
      constrained: true,
      reason: "high_rtt" as const,
      lastSyncedAt: Date.now(),
    };
    const client = createHostClient({
      baseUrl: "https://host.invalid",
      fetch: mockFetch,
      retryDelaysMs: [],
      getRouteKind: () => "relay",
      getLinkQuality: () => poorQuality,
      getLowBandwidthMode: () => "on",
    });

    // Only one of the two slots may be occupied by background work.
    const r1 = client.snapshotDeferred?.();
    const r2 = client.snapshotDeferred?.();
    const r3 = client.snapshotDeferred?.();
    expect(startedPaths).toEqual([Routes.snapshotDeferred]);
    const live = client.listFiles("w", "src");
    const all = Promise.allSettled([r1, r2, r3, live]);
    expect(startedPaths).toEqual([Routes.snapshotDeferred, Routes.files("w")]);

    while (resolvers.length > 0) {
      resolvers.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    }
    await all;
    expect(startedPaths).toHaveLength(4);
  });

  it("createTerminalInputQueue flushes interactive control keys at 0ms while coalescing ordinary typing", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const queue = createTerminalInputQueue(
      async (_id, data) => {
        sent.push(data);
      },
      { coalesceMs: 32 },
    );

    const p1 = queue("t1", "a");
    const p2 = queue("t1", "b");
    await Promise.resolve();
    // Ordinary characters wait on 32ms coalescing timer
    expect(sent).toEqual([]);

    // Pressing Enter immediately cancels coalescing timer and flushes "ab\r" at 0ms!
    const p3 = queue("t1", "\r");
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual(["ab\r"]);
    await Promise.all([p1, p2, p3]);
  });
});
