// Multi-tab shared SSE coordinator for Web/H5 (`BroadcastChannel` + `navigator.locks`).
// Eliminates duplicate persistent SSE streams across same-origin browser tabs (critical on
// Tailscale direct HTTP/1.1's 6-connection-per-origin limit): one elected Leader tab holds the
// real Host SSE connection, forwards every event/heartbeat to Follower tabs, unions their
// focus-agent lists, serves 0-RTT ring-buffer catchup to late-joining Followers, emits local
// Leader liveness ticks (decoupled from Relay's 110s Host ping), and hands off leadership
// in milliseconds via Web Locks when closed.
import type { HostClient, ObserveMeta, ObserveOptions } from "./host-client.ts";
import type { CacheScope } from "./local-cache.ts";

export function scopedStreamKey(key: string, scope: CacheScope): string {
  return JSON.stringify([key, scope.hostId, scope.dataEpoch, scope.grantId ?? null]);
}

export type ObservedStreamEvent = HostClient["observe"] extends (...args: never[]) => AsyncGenerator<infer T>
  ? T
  : never;

/** Typed error thrown when a Follower tab's cursor is further behind than the Leader's in-RAM ring buffer. */
export class SharedSseCatchupError extends Error {
  readonly leaderSeq: number;
  constructor(leaderSeq: number) {
    super("Shared SSE follower behind leader cursor");
    this.name = "SharedSseCatchupError";
    this.leaderSeq = leaderSeq;
  }
}

export interface SharedSseLockManager {
  request<T>(
    name: string,
    options: { mode?: "exclusive" | "shared"; ifAvailable?: boolean; signal?: AbortSignal },
    callback: (lock: unknown) => Promise<T> | T,
  ): Promise<T>;
}

export interface SharedSseChannel {
  postMessage(message: unknown): void;
  close(): void;
  setHandler(handler: ((data: unknown) => void) | null): void;
}

export interface SharedSseEnvironment {
  createChannel: (name: string) => SharedSseChannel;
  locks: SharedSseLockManager;
}

type SharedSseFrame<E> =
  | { kind: "hello"; tabId: string; since: number; focus: readonly string[] | null }
  | { kind: "focus"; tabId: string; focus: readonly string[] | null }
  | { kind: "bye"; tabId: string }
  | { kind: "open"; leaderId: string; instanceId?: string | null; seq: number }
  | { kind: "event"; leaderId: string; event: E; targetTabId?: string }
  | { kind: "heartbeat"; leaderId: string; seq: number }
  | { kind: "catchup"; leaderId: string; targetTabId: string; leaderSeq: number }
  | { kind: "resign"; leaderId: string; reason: "closed" | "error" | "handoff" };

export interface SharedSseSession<E = ObservedStreamEvent> {
  stream: AsyncIterable<E>;
  /** Updates this tab's focused agent IDs (broadcast to Leader when Follower, or unioned locally when Leader). */
  setLocalFocus: (focus: readonly string[] | null) => void;
  /** Returns the union of local + Follower focus lists when Leader (null means unfiltered `*`). */
  getEffectiveFocus: () => readonly string[] | null;
  /** Current role of this session (`"leader"` holds the real Host SSE socket). */
  role: () => "electing" | "leader" | "follower";
}

export interface ObserveSharedSseInput<E = ObservedStreamEvent> {
  key: string;
  since: number;
  signal: AbortSignal;
  initialFocus: readonly string[] | null;
  openDirect: (
    since: number,
    signal: AbortSignal,
    onOpen?: (meta?: ObserveMeta) => void,
    opts?: ObserveOptions,
  ) => AsyncIterable<E>;
  onOpen?: (meta?: ObserveMeta) => void;
  observeOpts?: ObserveOptions;
  /** Invoked on the Leader whenever Follower tabs join, leave, or change focus so the Leader re-syncs `/api/events/focus`. */
  onLeaderFocusChange?: (effectiveFocus: readonly string[] | null) => void;
  /** Optional custom environment for unit tests. */
  env?: SharedSseEnvironment;
  /** How long a Follower waits for an initial `open` from a Leader before falling back (default 3500ms). */
  initialOpenTimeoutMs?: number;
  /** How long a Follower tolerates total silence from a Leader before disconnecting to re-elect (default 50000ms). */
  silenceTimeoutMs?: number;
  /** Local BroadcastChannel Leader liveness tick interval (default 20000ms, decoupled from Relay's 110s Host ping). */
  leaderTickMs?: number;
}

const DEFAULT_INITIAL_OPEN_TIMEOUT_MS = 3_500;
const DEFAULT_SILENCE_TIMEOUT_MS = 50_000;
const DEFAULT_LEADER_TICK_MS = 20_000;
const LEADER_REPLAY_RING_CAP = 64;
const FOLLOWER_QUEUE_CAP = 256;

/** Detects whether this runtime supports Web Locks + BroadcastChannel for multi-tab SSE sharing. */
export function defaultSharedSseEnv(): SharedSseEnvironment | null {
  const g = globalThis as typeof globalThis & {
    BroadcastChannel?: new (
      name: string,
    ) => {
      postMessage(message: unknown): void;
      close(): void;
      onmessage: ((ev: MessageEvent) => void) | null;
    };
    navigator?: { locks?: SharedSseLockManager };
  };
  if (typeof g.BroadcastChannel !== "function" || typeof g.navigator?.locks?.request !== "function") {
    return null;
  }
  const BC = g.BroadcastChannel;
  const locks = g.navigator.locks;
  return {
    createChannel: (name) => {
      const bc = new BC(name);
      return {
        postMessage: (message) => bc.postMessage(message),
        close: () => bc.close(),
        setHandler: (handler) => {
          bc.onmessage = handler ? (ev) => handler(ev.data) : null;
        },
      };
    },
    locks,
  };
}

function makeTabId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    /* fallback below */
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function unionFocusLists(
  localFocus: readonly string[] | null,
  peerMap: ReadonlyMap<string, readonly string[] | null>,
): readonly string[] | null {
  if (localFocus === null) return null;
  const merged = new Set<string>(localFocus);
  for (const peerFocus of peerMap.values()) {
    if (peerFocus === null) return null;
    for (const id of peerFocus) merged.add(id);
  }
  return [...merged].sort();
}

export function createSharedSseSession<E extends object = ObservedStreamEvent>(
  input: ObserveSharedSseInput<E>,
): SharedSseSession<E> | null {
  const env = input.env ?? defaultSharedSseEnv();
  if (!env) return null;
  const resolvedEnv = env;

  const tabId = makeTabId();
  const channelName = `ramulus:sse:${input.key}`;
  const lockName = `ramulus:sse-lock:${input.key}`;
  const initialOpenTimeoutMs = input.initialOpenTimeoutMs ?? DEFAULT_INITIAL_OPEN_TIMEOUT_MS;
  const silenceTimeoutMs = input.silenceTimeoutMs ?? DEFAULT_SILENCE_TIMEOUT_MS;
  const leaderTickMs = input.leaderTickMs ?? DEFAULT_LEADER_TICK_MS;

  let currentRole: "electing" | "leader" | "follower" = "electing";
  let localFocus: readonly string[] | null = input.initialFocus;
  const peerFocusByTab = new Map<string, readonly string[] | null>();
  let channel: SharedSseChannel | null = null;
  let closed = false;

  const post = (frame: SharedSseFrame<E>) => {
    if (closed || !channel) return;
    try {
      channel.postMessage(frame);
    } catch {
      /* channel closed */
    }
  };

  const getEffectiveFocus = (): readonly string[] | null =>
    currentRole === "leader" ? unionFocusLists(localFocus, peerFocusByTab) : localFocus;

  const setLocalFocus = (focus: readonly string[] | null) => {
    localFocus = focus;
    if (currentRole === "follower") {
      post({ kind: "focus", tabId, focus });
    }
  };

  async function* runShared(): AsyncGenerator<E> {
    if (input.signal.aborted) return;

    channel = resolvedEnv.createChannel(channelName);
    const queue: E[] = [];
    let queueHead = 0;
    const replayRing: Array<{ seq: number; event: E }> = [];
    let wakeQueue: (() => void) | null = null;
    let promotedToLeader = false;
    let releaseLock: (() => void) | null = null;
    let followerDone = false;
    let followerError: Error | null = null;
    let openedOnce = false;
    let activeLeaderId: string | null = null;
    let leaderSeq = input.since;
    let leaderMeta: ObserveMeta | undefined;
    let leaderOpened = false;
    let initialTimer: ReturnType<typeof setTimeout> | null = null;
    let silenceTimer: ReturnType<typeof setTimeout> | null = null;
    let leaderTickTimer: ReturnType<typeof setInterval> | null = null;

    const notifyQueue = () => {
      const fn = wakeQueue;
      wakeQueue = null;
      fn?.();
    };

    const takeQueuedEvent = (): E | undefined => {
      if (queueHead >= queue.length) {
        queue.length = 0;
        queueHead = 0;
        return undefined;
      }
      const event = queue[queueHead++];
      if (queueHead >= queue.length) {
        queue.length = 0;
        queueHead = 0;
      } else if (queueHead >= 64 && queueHead * 2 >= queue.length) {
        queue.splice(0, queueHead);
        queueHead = 0;
      }
      return event;
    };

    const clearTimers = () => {
      if (initialTimer !== null) {
        clearTimeout(initialTimer);
        initialTimer = null;
      }
      if (silenceTimer !== null) {
        clearTimeout(silenceTimer);
        silenceTimer = null;
      }
      if (leaderTickTimer !== null) {
        clearInterval(leaderTickTimer);
        leaderTickTimer = null;
      }
    };

    const resetSilenceTimer = () => {
      if (silenceTimer !== null) clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        if (currentRole === "follower" && !followerDone) {
          followerError = new Error("Shared SSE leader went silent");
          followerDone = true;
          notifyQueue();
        }
      }, silenceTimeoutMs);
    };

    const onAbort = () => {
      clearTimers();
      followerDone = true;
      notifyQueue();
    };
    input.signal.addEventListener("abort", onAbort, { once: true });

    const lockAbort = new AbortController();
    const lockPromise = new Promise<void>((resolve) => {
      resolvedEnv.locks
        .request(lockName, { mode: "exclusive", signal: lockAbort.signal }, async () => {
          if (input.signal.aborted || closed) return;
          promotedToLeader = true;
          currentRole = "leader";
          clearTimers();
          notifyQueue();
          await new Promise<void>((holdResolve) => {
            releaseLock = holdResolve;
          });
        })
        .catch(() => {
          /* aborted while waiting for lock — expected on teardown */
        })
        .finally(resolve);
    });

    // Attach message handler before sending `hello`.
    channel.setHandler((data) => {
      if (closed || !data || typeof data !== "object") return;
      const msg = data as SharedSseFrame<E>;

      if (currentRole === "leader") {
        if (msg.kind === "hello" && msg.tabId !== tabId) {
          peerFocusByTab.set(msg.tabId, msg.focus);
          input.onLeaderFocusChange?.(getEffectiveFocus());
          if (leaderOpened) {
            if (msg.since < leaderSeq) {
              // Attempt 0-RTT in-RAM catchup from Leader's ring buffer if contiguous!
              const earliest = replayRing[0]?.seq;
              const replayable =
                earliest !== undefined &&
                earliest <= msg.since + 1 &&
                replayRing.length > 0 &&
                (replayRing.at(-1)?.seq ?? 0) >= leaderSeq;
              if (replayable) {
                post({
                  kind: "open",
                  leaderId: tabId,
                  ...(leaderMeta?.instanceId ? { instanceId: leaderMeta.instanceId } : {}),
                  seq: msg.since,
                });
                for (const item of replayRing) {
                  if (item.seq > msg.since) {
                    post({ kind: "event", leaderId: tabId, event: item.event, targetTabId: msg.tabId });
                  }
                }
              } else {
                post({ kind: "catchup", leaderId: tabId, targetTabId: msg.tabId, leaderSeq });
              }
            } else {
              post({
                kind: "open",
                leaderId: tabId,
                ...(leaderMeta?.instanceId ? { instanceId: leaderMeta.instanceId } : {}),
                seq: leaderSeq,
              });
            }
          }
          return;
        }
        if (msg.kind === "focus" && msg.tabId !== tabId) {
          peerFocusByTab.set(msg.tabId, msg.focus);
          input.onLeaderFocusChange?.(getEffectiveFocus());
          return;
        }
        if (msg.kind === "bye" && msg.tabId !== tabId) {
          if (peerFocusByTab.delete(msg.tabId)) {
            input.onLeaderFocusChange?.(getEffectiveFocus());
          }
        }
        return;
      }

      // Follower or electing phase: listen for Leader announcements & events.
      if (msg.kind === "open") {
        if (currentRole === "electing") currentRole = "follower";
        if (currentRole !== "follower") return;
        activeLeaderId = msg.leaderId;
        if (initialTimer !== null) {
          clearTimeout(initialTimer);
          initialTimer = null;
        }
        resetSilenceTimer();
        if (!openedOnce) {
          openedOnce = true;
          input.onOpen?.({ instanceId: msg.instanceId ?? null });
        }
        return;
      }
      if (msg.kind === "catchup" && msg.targetTabId === tabId) {
        // Leader is further ahead than ring buffer — throw typed catchup error so store reloads snapshot!
        followerError = new SharedSseCatchupError(msg.leaderSeq);
        followerDone = true;
        notifyQueue();
        return;
      }
      if (msg.kind === "event") {
        if (msg.targetTabId && msg.targetTabId !== tabId) return;
        if (currentRole === "electing") currentRole = "follower";
        if (currentRole !== "follower" || followerDone) return;
        if (activeLeaderId && msg.leaderId !== activeLeaderId) return;
        resetSilenceTimer();
        const evSeq = seqOf(msg.event);
        if (evSeq !== null && evSeq <= leaderSeq) return;
        if (queue.length - queueHead >= FOLLOWER_QUEUE_CAP) {
          // A slow follower cannot safely skip an arbitrary prefix. Force the
          // existing snapshot recovery path before the queue grows without bound.
          followerError = new SharedSseCatchupError(evSeq ?? leaderSeq);
          followerDone = true;
          queue.length = 0;
          queueHead = 0;
          notifyQueue();
          return;
        }
        queue.push(msg.event);
        notifyQueue();
        return;
      }
      if (msg.kind === "heartbeat") {
        if (currentRole !== "follower") return;
        if (activeLeaderId && msg.leaderId !== activeLeaderId) return;
        resetSilenceTimer();
        input.observeOpts?.onHeartbeat?.();
        return;
      }
      if (msg.kind === "resign" && (!activeLeaderId || msg.leaderId === activeLeaderId)) {
        // On graceful close or route handoff, stay in the lock queue so promotion happens seamlessly without tearing down!
        activeLeaderId = null;
        if (msg.reason === "error") {
          followerError = new Error("Shared SSE leader disconnected");
          followerDone = true;
          notifyQueue();
        }
      }
    });

    const seqOf = (ev: E): number | null => {
      const candidate = (ev as { seq?: unknown }).seq;
      return typeof candidate === "number" ? candidate : null;
    };

    try {
      // Give Web Locks one microtask to grant immediately if no other Leader holds it.
      await Promise.resolve();
      if (!promotedToLeader && !input.signal.aborted) {
        currentRole = "follower";
        post({ kind: "hello", tabId, since: input.since, focus: localFocus });
        initialTimer = setTimeout(() => {
          if (currentRole === "follower" && !openedOnce && !promotedToLeader) {
            followerError = new Error("Shared SSE leader did not respond");
            followerDone = true;
            notifyQueue();
          }
        }, initialOpenTimeoutMs);

        while (!input.signal.aborted && !promotedToLeader && !followerDone) {
          while (queueHead < queue.length) {
            const ev = takeQueuedEvent();
            if (ev) {
              const s = seqOf(ev);
              if (s !== null && s > leaderSeq) leaderSeq = s;
              yield ev;
            }
          }
          if (input.signal.aborted || promotedToLeader || followerDone) break;
          await new Promise<void>((resolve) => {
            wakeQueue = resolve;
          });
        }
        while (queueHead < queue.length && !input.signal.aborted) {
          const ev = takeQueuedEvent();
          if (ev) {
            const s = seqOf(ev);
            if (s !== null && s > leaderSeq) leaderSeq = s;
            yield ev;
          }
        }
        clearTimers();
        if (!promotedToLeader) {
          post({ kind: "bye", tabId });
          if (followerError && !input.signal.aborted) throw followerError;
          return;
        }
      }

      if (input.signal.aborted) return;

      // Leader phase: hold the real Host SSE connection and fan out every frame to Followers.
      let leaderFailed = false;
      try {
        const effFocus = getEffectiveFocus();
        const directOpts: ObserveOptions = {
          ...input.observeOpts,
          ...(effFocus !== null ? { focus: effFocus } : {}),
          onHeartbeat: () => {
            input.observeOpts?.onHeartbeat?.();
            post({ kind: "heartbeat", leaderId: tabId, seq: leaderSeq });
          },
        };
        const directStream = input.openDirect(
          leaderSeq,
          input.signal,
          (meta) => {
            leaderOpened = true;
            leaderMeta = meta;
            if (!openedOnce) {
              openedOnce = true;
              input.onOpen?.(meta);
            }
            post({
              kind: "open",
              leaderId: tabId,
              ...(meta?.instanceId ? { instanceId: meta.instanceId } : {}),
              seq: leaderSeq,
            });
            // Local Leader liveness tick (zero network cost) keeps Followers alive even across Relay's 110s network ping!
            if (leaderTickTimer === null && leaderTickMs > 0) {
              leaderTickTimer = setInterval(() => {
                if (!closed && currentRole === "leader" && leaderOpened) {
                  post({ kind: "heartbeat", leaderId: tabId, seq: leaderSeq });
                }
              }, leaderTickMs);
            }
          },
          directOpts,
        );
        for await (const ev of directStream) {
          if (input.signal.aborted) break;
          const s = seqOf(ev);
          if (s !== null && s > leaderSeq) {
            leaderSeq = s;
            replayRing.push({ seq: s, event: ev });
            if (replayRing.length > LEADER_REPLAY_RING_CAP) {
              replayRing.splice(0, replayRing.length - LEADER_REPLAY_RING_CAP);
            }
          }
          post({ kind: "event", leaderId: tabId, event: ev });
          yield ev;
        }
      } catch (err) {
        // Do not broadcast `resign("error")` when aborted cleanly (e.g. route handoff or tab suspend).
        if (!input.signal.aborted) {
          leaderFailed = true;
        }
        throw err;
      } finally {
        if (leaderTickTimer !== null) {
          clearInterval(leaderTickTimer);
          leaderTickTimer = null;
        }
        post({
          kind: "resign",
          leaderId: tabId,
          reason: leaderFailed ? "error" : input.signal.aborted ? "handoff" : "closed",
        });
      }
    } finally {
      closed = true;
      clearTimers();
      input.signal.removeEventListener("abort", onAbort);
      lockAbort.abort();
      const release = releaseLock as (() => void) | null;
      release?.();
      releaseLock = null;
      if (channel) {
        channel.setHandler(null);
        try {
          channel.close();
        } catch {
          /* ignore */
        }
        channel = null;
      }
      await lockPromise;
    }
  }

  return {
    stream: runShared(),
    setLocalFocus,
    getEffectiveFocus,
    role: () => currentRole,
  };
}
