import type { HostEvent } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import {
  createSharedSseSession,
  SharedSseCatchupError,
  type SharedSseChannel,
  type SharedSseEnvironment,
  type SharedSseLockManager,
  scopedStreamKey,
} from "./shared-sse.ts";

/** Deterministic in-memory BroadcastChannel + Web Locks bus simulating multi-tab browser behavior. */
function createMockSharedSseBus(): SharedSseEnvironment {
  const channelsByName = new Map<string, Set<{ handler: ((data: unknown) => void) | null }>>();
  const lockQueues = new Map<string, Array<{ run: () => void; aborted: boolean }>>();
  const lockHeld = new Set<string>();

  const pumpLock = (name: string) => {
    if (lockHeld.has(name)) return;
    const queue = lockQueues.get(name);
    if (!queue) return;
    while (queue.length > 0) {
      const next = queue.shift();
      if (next && !next.aborted) {
        lockHeld.add(name);
        next.run();
        return;
      }
    }
  };

  const locks: SharedSseLockManager = {
    request(name, options, callback) {
      return new Promise((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const entry = {
          aborted: false,
          run: () => {
            Promise.resolve()
              .then(() => callback({ name }))
              .then(resolve, reject)
              .finally(() => {
                lockHeld.delete(name);
                pumpLock(name);
              });
          },
        };
        const onAbort = () => {
          entry.aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });

        if (!lockHeld.has(name)) {
          lockHeld.add(name);
          options.signal?.removeEventListener("abort", onAbort);
          entry.run();
        } else {
          let queue = lockQueues.get(name);
          if (!queue) {
            queue = [];
            lockQueues.set(name, queue);
          }
          queue.push(entry);
        }
      });
    },
  };

  return {
    locks,
    createChannel(name): SharedSseChannel {
      let peers = channelsByName.get(name);
      if (!peers) {
        peers = new Set();
        channelsByName.set(name, peers);
      }
      const self = { handler: null as ((data: unknown) => void) | null };
      peers.add(self);
      return {
        postMessage(message) {
          const targets = channelsByName.get(name);
          if (!targets) return;
          for (const peer of targets) {
            if (peer === self || !peer.handler) continue;
            const fn = peer.handler;
            queueMicrotask(() => fn(structuredClone(message)));
          }
        },
        close() {
          channelsByName.get(name)?.delete(self);
          self.handler = null;
        },
        setHandler(handler) {
          self.handler = handler;
        },
      };
    },
  };
}

describe("createSharedSseSession (multi-tab shared SSE)", () => {
  it("shares one stream across repeated 1/2/4-window cycles and isolates another grant", async () => {
    const env = createMockSharedSseBus();
    const opens: string[] = [];
    const active = new Set<string>();
    function openWindow(focus: string, grantId = "owner") {
      const controller = new AbortController();
      const session = createSharedSseSession<HostEvent>({
        key: scopedStreamKey("directory:local", { hostId: "host", dataEpoch: "epoch", grantId }),
        signal: controller.signal,
        since: 0,
        initialFocus: [focus],
        env,
        async *openDirect(_since, signal, onOpen) {
          opens.push(grantId);
          active.add(grantId);
          onOpen?.({ instanceId: "host" });
          try {
            yield { seq: 1, type: "host.cursor" } as const;
            if (grantId === "other") yield { seq: 2, type: "host.cursor" } as const;
            if (!signal.aborted)
              await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          } finally {
            active.delete(grantId);
          }
        },
      })!;
      const events: HostEvent[] = [];
      const done = (async () => {
        for await (const event of session.stream) events.push(event);
      })();
      return {
        session,
        events,
        close: () => {
          controller.abort();
          return done;
        },
      };
    }
    const primary = openWindow("a");
    const other = openWindow("private", "other");
    await vi.waitFor(() => expect(active.size).toBe(2));
    for (const count of [2, 4, 2, 4]) {
      const peers = Array.from({ length: count - 1 }, (_, index) => openWindow(`b${index}`));
      await vi.waitFor(() => expect(primary.session.getEffectiveFocus()).toHaveLength(count));
      for (const peer of peers) expect(peer.events.map((event) => event.seq)).toEqual([1]);
      expect(other.events.map((event) => event.seq)).toEqual([1, 2]);
      expect(other.session.getEffectiveFocus()).toEqual(["private"]);
      expect(opens).toEqual(["owner", "other"]);
      await Promise.all(peers.map((peer) => peer.close()));
      await vi.waitFor(() => expect(primary.session.getEffectiveFocus()).toEqual(["a"]));
    }
    await Promise.all([primary.close(), other.close()]);
    expect(active.size).toBe(0);
  });

  it("separates streams by directory, Host, data epoch and grant, including local access", () => {
    const local = { hostId: "host-a", dataEpoch: "epoch-1" };
    const key = scopedStreamKey("directory:local", local);
    expect(scopedStreamKey("directory:local", { ...local, grantId: null })).toBe(key);
    const keys = [
      key,
      scopedStreamKey("other", local),
      scopedStreamKey("directory:local", { ...local, hostId: "host-b" }),
      scopedStreamKey("directory:local", { ...local, dataEpoch: "epoch-2" }),
      scopedStreamKey("directory:local", { ...local, grantId: "local" }),
      scopedStreamKey("directory:local", { ...local, grantId: "grant-a" }),
      scopedStreamKey("directory:local", { ...local, grantId: "grant-b" }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("bounds a slow Follower queue and requests snapshot recovery after overflow", async () => {
    const env = createMockSharedSseBus();
    const leaderAbort = new AbortController();
    const followerAbort = new AbortController();
    let pushDirect: ((event: HostEvent) => void) | null = null;

    const openDirect = (
      _since: number,
      signal: AbortSignal,
      onOpen?: (meta?: { instanceId: string | null }) => void,
    ) => {
      const buffered: HostEvent[] = [];
      let wake: (() => void) | null = null;
      pushDirect = (event) => {
        buffered.push(event);
        wake?.();
        wake = null;
      };
      return (async function* () {
        onOpen?.({ instanceId: "slow-follower-test" });
        while (!signal.aborted) {
          const event = buffered.shift();
          if (event) {
            yield event;
            continue;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      })();
    };

    const leader = createSharedSseSession<HostEvent>({
      key: "slow-follower",
      since: 0,
      signal: leaderAbort.signal,
      initialFocus: null,
      openDirect,
      env,
    })!;
    const leaderTask = (async () => {
      for await (const _event of leader.stream) {
        // Keep the Leader draining its direct stream so the Follower is the only slow consumer.
      }
    })();
    await vi.waitFor(() => expect(pushDirect).toBeTypeOf("function"));

    const follower = createSharedSseSession<HostEvent>({
      key: "slow-follower",
      since: 0,
      signal: followerAbort.signal,
      initialFocus: null,
      openDirect,
      env,
    })!;
    const iterator = follower.stream[Symbol.asyncIterator]();
    const firstEvent = iterator.next();
    await vi.waitFor(() => expect(follower.role()).toBe("follower"));
    pushDirect!({ seq: 1, type: "host.cursor" });
    await expect(firstEvent).resolves.toMatchObject({ value: { seq: 1 } });

    for (let seq = 2; seq <= 300; seq++) pushDirect!({ seq, type: "host.cursor" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(iterator.next()).rejects.toBeInstanceOf(SharedSseCatchupError);

    followerAbort.abort();
    leaderAbort.abort();
    await leaderTask;
  });

  it("elects 1 Leader, fans out events/heartbeats, unions focus lists, and seamlessly fails over on Leader close", async () => {
    const env = createMockSharedSseBus();
    const directOpens: Array<{ since: number; focus: readonly string[] | null | undefined }> = [];
    const leaderFocusUpdates: Array<readonly string[] | null> = [];
    let followerHeartbeats = 0;

    // Controllable direct SSE stream generator per open call.
    const pushers: Array<{ push: (ev: HostEvent) => void; close: () => void; heartbeat: () => void }> = [];

    const openDirect = (
      since: number,
      signal: AbortSignal,
      onOpen?: (meta?: { instanceId: string | null }) => void,
      opts?: { focus?: readonly string[] | null; onHeartbeat?: () => void },
    ) => {
      directOpens.push({ since, focus: opts?.focus });
      const buf: HostEvent[] = [];
      let wake: (() => void) | null = null;
      let done = false;
      const notify = () => {
        const fn = wake;
        wake = null;
        fn?.();
      };
      signal.addEventListener(
        "abort",
        () => {
          done = true;
          notify();
        },
        { once: true },
      );
      pushers.push({
        push: (ev) => {
          buf.push(ev);
          notify();
        },
        close: () => {
          done = true;
          notify();
        },
        heartbeat: () => {
          opts?.onHeartbeat?.();
        },
      });
      async function* gen() {
        onOpen?.({ instanceId: "inst-1" });
        while (!done && !signal.aborted) {
          while (buf.length > 0) {
            const ev = buf.shift();
            if (ev) yield ev;
          }
          if (done || signal.aborted) break;
          await new Promise<void>((r) => {
            wake = r;
          });
        }
      }
      return gen();
    };

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const tab1Events: HostEvent[] = [];
    const tab2Events: HostEvent[] = [];
    let tab1Opened = false;
    let tab2Opened = false;

    const s1 = createSharedSseSession<HostEvent>({
      key: "host-a",
      since: 10,
      signal: ac1.signal,
      initialFocus: ["a-1"],
      openDirect,
      onOpen: () => {
        tab1Opened = true;
      },
      onLeaderFocusChange: (eff) => leaderFocusUpdates.push(eff),
      env,
    })!;

    const s1Task = (async () => {
      for await (const ev of s1.stream) tab1Events.push(ev);
    })();

    // Let Tab 1 become Leader & open direct stream.
    await new Promise((r) => setTimeout(r, 15));
    expect(s1.role()).toBe("leader");
    expect(tab1Opened).toBe(true);
    expect(directOpens).toHaveLength(1);
    expect(directOpens[0]).toEqual({ since: 10, focus: ["a-1"] });

    // Open Tab 2 as Follower with focus ["a-2"].
    const s2 = createSharedSseSession<HostEvent>({
      key: "host-a",
      since: 10,
      signal: ac2.signal,
      initialFocus: ["a-2"],
      openDirect,
      onOpen: () => {
        tab2Opened = true;
      },
      observeOpts: {
        onHeartbeat: () => {
          followerHeartbeats++;
        },
      },
      env,
    })!;
    const s2Task = (async () => {
      for await (const ev of s2.stream) tab2Events.push(ev);
    })();

    await new Promise((r) => setTimeout(r, 20));
    expect(s2.role()).toBe("follower");
    expect(tab2Opened).toBe(true);
    // STILL only 1 real SSE stream opened across both tabs!
    expect(directOpens).toHaveLength(1);
    expect(s1.getEffectiveFocus()).toEqual(["a-1", "a-2"]);
    expect(leaderFocusUpdates.at(-1)).toEqual(["a-1", "a-2"]);

    // Leader receives events & heartbeat -> fanned out to Follower.
    pushers[0]!.push({ seq: 11, type: "host.cursor" });
    pushers[0]!.push({ seq: 12, type: "host.cursor" });
    pushers[0]!.heartbeat();
    await new Promise((r) => setTimeout(r, 20));

    expect(tab1Events.map((e) => e.seq)).toEqual([11, 12]);
    expect(tab2Events.map((e) => e.seq)).toEqual([11, 12]);
    expect(followerHeartbeats).toBe(1);

    // Follower updates focus -> Leader effective focus updates immediately.
    s2.setLocalFocus(["a-3"]);
    await new Promise((r) => setTimeout(r, 15));
    expect(s1.getEffectiveFocus()).toEqual(["a-1", "a-3"]);

    // Close Leader (Tab 1) -> Follower (Tab 2) promotes to Leader and opens direct SSE from seq=12!
    ac1.abort();
    await s1Task;
    await new Promise((r) => setTimeout(r, 25));

    expect(s2.role()).toBe("leader");
    expect(directOpens).toHaveLength(2);
    expect(directOpens[1]).toEqual({ since: 12, focus: ["a-3"] });

    // Promoted Leader receives seq=13 cleanly.
    pushers[1]!.push({ seq: 13, type: "host.cursor" });
    await new Promise((r) => setTimeout(r, 15));
    expect(tab2Events.map((e) => e.seq)).toEqual([11, 12, 13]);

    ac2.abort();
    await s2Task;
  });
});
