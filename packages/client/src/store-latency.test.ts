import {
  CompanionTurn,
  type Conversation,
  type HostEvent,
  type Item,
  NotificationRecord,
  type Snapshot,
  type SnapshotDeferredSlices,
} from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHostClient, type HostClient, HostRequestError, SILENT_RECONNECT_GRACE_MS } from "./host-client.ts";
import { type CachedTreeRecord, createClientCacheStorage } from "./local-cache.ts";
import { createHostStore, type HostStore, type HostStoreOptions, scheduleBackgroundSuspend } from "./store.ts";

const snapshot: Snapshot = {
  seq: 3,
  host: { id: "h", kind: "local", status: "online", name: "Host", version: "0.0.0", dataEpoch: "epoch" },
  agents: [],
  projects: [],
  workspaces: [],
  library: [],
  executors: [],
};
const project = { id: "p", name: "Project", personal: false, createdAt: 1 };
const emptySlices: SnapshotDeferredSlices = {
  library: [],
  reports: [],
  runs: [],
  vaultCredentials: [],
  agentProfiles: [],
  executorBindings: [],
  specs: [],
  notifications: [],
};
const notification = NotificationRecord.parse({
  id: "n1",
  kind: "host.alert",
  priority: "normal",
  title: "Saved",
  hostId: "h",
  createdAt: 1,
  updatedAt: 1,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}
const stores: HostStore[] = [];
const caches: ReturnType<typeof createClientCacheStorage>[] = [];
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  for (const store of stores.splice(0)) store.dispose?.();
  for (const cache of caches.splice(0)) cache.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

async function start(overrides: Partial<HostClient> = {}, options: HostStoreOptions = {}) {
  const cache = createClientCacheStorage({ disableIdb: true });
  caches.push(cache);
  const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", doc);
  const next = deferred<HostEvent>();
  const client: HostClient = {
    ...createHostClient({
      baseUrl: "http://127.0.0.1",
      fetch: async () => {
        throw Error("Unexpected request");
      },
    }),
    snapshot: async () => snapshot,
    async *observe(_since, signal, open) {
      open?.();
      yield await next.promise;
      if (!signal.aborted)
        await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    },
    ...overrides,
  };
  const store = createHostStore(client, { cache, ...options });
  stores.push(store);
  store.start();
  await advance();
  const resume = async () => {
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    await advance(5500);
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    await advance();
  };
  return {
    store,
    cache,
    doc,
    resume,
    send: async (event: HostEvent) => {
      next.resolve(event);
      await advance(10);
    },
  };
}

function reply(text: string, streaming = false) {
  return {
    id: "reply",
    agentId: "a",
    turnId: "turn",
    order: 1,
    createdAt: 1,
    kind: "agent_message",
    text,
    streaming,
  } satisfies Item;
}

it("keeps healthy loopback streams quiet when the directory supplies a local profile", async () => {
  const read = vi.fn(async () => snapshot);
  const conversation = vi.fn(paginated);
  const { store, resume } = await start({ snapshot: read, conversation }, { getProfile: () => "local" });
  store.setObservedAgents?.(["a"]);
  await store.loadConversation("a");
  await resume();
  expect(read).toHaveBeenCalledTimes(1);
  expect(conversation).toHaveBeenCalledTimes(1);
});

it("shows a focused remote reply before the foreground snapshot and keeps the Host cursor independent", async () => {
  const probe = deferred<Snapshot>();
  const read = vi
    .fn(async () => snapshot)
    .mockResolvedValueOnce(snapshot)
    .mockReturnValueOnce(probe.promise);
  const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
    agentId,
    seq: 3,
    turns: [],
    items: [],
    hasNewer: agentId === "history",
  }));
  const { store, resume } = await start({ snapshot: read, conversation }, { getProfile: () => "lan" });
  for (const id of ["a", "hidden", "history"]) await store.loadConversation(id);
  store.setObservedAgents?.(["a", "history"]);
  conversation.mockClear().mockResolvedValueOnce({
    agentId: "a",
    seq: 5,
    incremental: true,
    turns: [{ id: "turn", index: 1, agentId: "a", status: "running", startedAt: 1, endedAt: null, message: null }],
    items: [reply("already visible", true)],
  });
  await resume();
  expect(read).toHaveBeenCalledTimes(2);
  expect(conversation).toHaveBeenCalledWith("a", expect.objectContaining({ sinceSeq: 3, incremental: true }));
  expect(store.getConversation?.("a")?.items).toEqual([reply("already visible", true)]);
  expect(store.getState().seq).toBe(3);
  probe.resolve({ ...snapshot, seq: 5, projects: [project] });
  await advance();
  expect(store.getState()).toMatchObject({ seq: 5, projects: [project] });
  expect(conversation).toHaveBeenCalledTimes(1);
});

const running = {
  id: "turn",
  index: 1,
  agentId: "a",
  status: "running",
  startedAt: 1,
  endedAt: null,
  message: null,
} as const;

it("keeps reading a running tail after a brief return when HTTP works but the Relay stream went silent", async () => {
  const cursors: number[] = [];
  const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
    agentId,
    seq: 3,
    turns: [running],
    items: [reply("working", true)],
  }));
  const { store, doc } = await start(
    {
      conversation,
      getRouteKind: () => "relay",
      probeLiveness: async () => true,
      async *observe(since, signal, open) {
        cursors.push(since);
        open?.();
        yield* [];
        await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
      },
    },
    { getProfile: () => "constrained" },
  );
  store.setObservedAgents?.(["a"]);
  await store.loadConversation("a");
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  await advance(1_000);
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  await advance();
  expect(conversation).toHaveBeenCalledTimes(2);
  conversation.mockResolvedValue({
    agentId: "a",
    seq: 5,
    incremental: true,
    items: [reply("done")],
    turns: [{ ...running, status: "completed", endedAt: 2 }],
  });
  await advance(8_000);
  expect(conversation).toHaveBeenLastCalledWith("a", expect.objectContaining({ sinceSeq: 3, incremental: true }));
  expect(store.getConversation?.("a")?.items).toEqual([reply("done")]);
  expect(cursors).toEqual([3, 3]);
  expect(store.getState().connection).toBe("live");
  await advance(60_000);
  expect(conversation).toHaveBeenCalledTimes(3);
});

it("refreshes only the focused running tail while the event stream cannot reconnect", async () => {
  const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
    agentId,
    seq: 3,
    turns: [running],
    items: [],
    hasNewer: agentId === "history",
  }));
  const { store, doc } = await start(
    {
      conversation,
      async *observe() {
        yield* [];
        throw new TypeError("SSE blocked");
      },
    },
    { getProfile: () => "lan", reconnectDelayMs: 20_000 },
  );
  for (const id of ["a", "other", "history"]) await store.loadConversation(id);
  store.setObservedAgents?.(["a", "history"]);
  conversation.mockClear();
  await advance(1_500);
  expect(conversation).toHaveBeenCalledTimes(1);
  expect(conversation.mock.calls[0]?.[0]).toBe("a");
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  await advance(30_000);
  expect(conversation).toHaveBeenCalledTimes(1);
  store.suspend?.();
  await advance(60_000);
  expect(conversation).toHaveBeenCalledTimes(1);
});

it.each(["reading", "hidden", "idle"] as const)(
  "bounds reconnect backoff during a same-interface outage only for an active reader (%s)",
  async (scenario) => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const attempts: number[] = [];
    let restored = false;
    const { store, doc } = await start(
      {
        async conversation(agentId) {
          return { agentId, seq: 3, turns: [running], items: [] };
        },
        async *observe(_since, signal, open) {
          attempts.push(Date.now());
          if (!restored) throw new TypeError("Failed to fetch");
          open?.();
          yield* [];
          await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
        },
      },
      { getProfile: () => "lan" },
    );
    store.setObservedAgents?.(scenario === "idle" ? [] : ["a"]);
    await store.loadConversation("a");
    if (scenario === "hidden") {
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
    }
    await advance(25_000);
    const gaps = attempts.slice(1).map((at, i) => at - attempts[i]!);
    if (scenario === "reading") {
      expect(Math.max(...gaps)).toBe(5_000);
      restored = true;
      await advance(5_200);
      expect(store.getState().connection).toBe("live");
      const count = attempts.length;
      await advance(30_000);
      expect(attempts).toHaveLength(count);
    } else expect(Math.max(...gaps)).toBeGreaterThan(5_000);
  },
);

it("follows new text promptly through a prolonged stream outage and backs off once progress stops", async () => {
  let seq = 3;
  const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
    agentId,
    seq,
    turns: [running],
    items: [reply(`part ${seq}`, true)],
  }));
  const { store } = await start(
    {
      conversation,
      async *observe() {
        yield* [];
        throw new TypeError("SSE unavailable");
      },
    },
    { getProfile: () => "lan", reconnectDelayMs: 60_000 },
  );
  store.setObservedAgents?.(["a"]);
  await store.loadConversation("a");
  for (seq = 4; seq <= 8; seq++) {
    await advance(1_500);
    expect(store.getConversation?.("a")?.items).toEqual([reply(`part ${seq}`, true)]);
    expect(store.getState().seq).toBe(3);
  }
  seq = 8;
  await advance(1_500);
  expect(conversation).toHaveBeenCalledTimes(7);
  await advance(4_000);
  expect(conversation).toHaveBeenCalledTimes(7);
  store.setObservedAgents?.([]);
  await advance(30_000);
  expect(conversation).toHaveBeenCalledTimes(7);
});

it.each(["focused", "unrelated", "heartbeat"] as const)(
  "extends background observation beyond two minutes only for actual turn progress (%s)",
  async (source) => {
    let ping: (() => void) | undefined;
    const closed = vi.fn();
    const suspend = vi.fn();
    const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
      agentId,
      seq: 3,
      turns: [running],
      items: [reply("start", true)],
    }));
    const { store, doc } = await start({
      conversation,
      getRouteKind: () => "relay",
      async *observe(_since, signal, open, opts) {
        signal.addEventListener("abort", closed, { once: true });
        ping = opts?.onHeartbeat;
        open?.();
        for (let seq = 4; seq <= 7; seq++) {
          await new Promise<void>((done) => setTimeout(done, 90_000));
          if (signal.aborted) return;
          if (source === "heartbeat") ping?.();
          else
            yield {
              seq,
              type: "item.upserted",
              item: { ...reply(`update ${seq}`, true), agentId: source === "focused" ? "a" : "b" },
            };
        }
        await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
      },
    });
    store.setObservedAgents?.(["a"]);
    await store.loadConversation("a");
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    scheduleBackgroundSuspend(store, suspend);
    await advance(360_001);
    expect(suspend).toHaveBeenCalledTimes(source === "focused" ? 0 : 1);
    expect(closed).toHaveBeenCalledTimes(source === "focused" ? 0 : 1);
    if (source === "focused") expect(store.getConversation?.("a")?.items).toEqual([reply("update 7", true)]);
    await advance(120_000);
    expect(suspend).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledOnce();
    expect(conversation).toHaveBeenCalledOnce();
  },
);

it.each(["idle", "active", "return", "unfocus"])(
  "bounds the hidden stream grace for an observed turn (%s)",
  async (scenario) => {
    const suspend = vi.fn();
    const streamClosed = vi.fn();
    const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
      agentId,
      seq: 3,
      turns: [running],
      items: [],
    }));
    const { store, doc } = await start({
      conversation,
      getRouteKind: () => "relay",
      probeLiveness: async () => true,
      async *observe(_since, signal, open) {
        open?.();
        signal.addEventListener("abort", streamClosed, { once: true });
        yield* [];
        await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
      },
    });
    store.setObservedAgents?.(scenario === "idle" ? [] : ["a"]);
    await store.loadConversation("a");
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    const cancel = scheduleBackgroundSuspend(store, suspend);
    await advance(25_000);
    expect(suspend).toHaveBeenCalledTimes(scenario === "idle" ? 1 : 0);
    await advance(5_000);
    expect(streamClosed).toHaveBeenCalledTimes(scenario === "idle" ? 1 : 0);
    expect(conversation).toHaveBeenCalledTimes(1);
    if (scenario === "return") {
      cancel();
      doc.visibilityState = "visible";
      doc.dispatchEvent(new Event("visibilitychange"));
    }
    if (scenario === "unfocus") store.setObservedAgents?.([]);
    await advance(89_999);
    expect(suspend).toHaveBeenCalledTimes(scenario === "idle" || scenario === "unfocus" ? 1 : 0);
    await advance(1);
    expect(suspend).toHaveBeenCalledTimes(scenario === "return" ? 0 : 1);
    expect(streamClosed).toHaveBeenCalledTimes(scenario === "return" ? 0 : 1);
  },
);

it("keeps a healthy stream when a heartbeat races a newer tail in the same millisecond", async () => {
  let heartbeat: (() => void) | undefined;
  const closed = vi.fn();
  const conversation = vi.fn<HostClient["conversation"]>(async () => ({
    agentId: "a",
    seq: 4,
    turns: [running],
    items: [],
  }));
  const { store, doc } = await start(
    {
      conversation,
      probeLiveness: async () => true,
      async *observe(_since, signal, open, opts) {
        open?.();
        heartbeat = opts?.onHeartbeat;
        signal.addEventListener("abort", closed, { once: true });
        yield* [];
        await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
      },
    },
    { getProfile: () => "lan" },
  );
  store.setObservedAgents?.(["a"]);
  await store.loadConversation("a");
  doc.visibilityState = "hidden";
  doc.dispatchEvent(new Event("visibilitychange"));
  doc.visibilityState = "visible";
  doc.dispatchEvent(new Event("visibilitychange"));
  await advance();
  for (let i = 0; i < 5; i++) {
    heartbeat?.();
    await advance(2_000);
  }
  expect(closed).not.toHaveBeenCalled();
  expect(conversation).toHaveBeenCalledTimes(2);
});

it("reopens from the current cursor when the route changes during a foreground snapshot", async () => {
  const pending = deferred<Snapshot>();
  const cursors: number[] = [];
  const { store, resume } = await start(
    {
      snapshot: vi
        .fn(async () => snapshot)
        .mockResolvedValueOnce(snapshot)
        .mockReturnValueOnce(pending.promise),
      probeLiveness: async () => true,
      async *observe(since, signal, open) {
        cursors.push(since);
        open?.();
        yield* [];
        await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
      },
    },
    { getProfile: () => "lan" },
  );
  await resume();
  await store.recheck?.({ routeChanged: true });
  await advance();
  expect(cursors).toEqual([3, 3]);
  expect(store.getState().connection).toBe("live");
  pending.resolve(snapshot);
  await advance();
  expect(cursors).toHaveLength(2);
});

it("backs off incremental Companion reads on a quiet stream and stops when the reader leaves", async () => {
  const client = createHostClient({ baseUrl: "https://host.local" });
  const messages = vi.spyOn(client.companion!, "messages").mockResolvedValue({
    messages: [],
    hasMore: false,
    hasNewer: false,
    oldestSeq: null,
    newestSeq: null,
    seq: 4,
  });
  const { store, send } = await start({ companion: client.companion! }, { getProfile: () => "lan" });
  const leave = store.subscribeCompanion!("c", () => {});
  await store.loadCompanionMessages!("c");
  const turn = CompanionTurn.parse({
    turnId: "ct",
    companionId: "c",
    priority: "P1",
    sourceKind: "chat",
    status: "running",
    triggerId: null,
    triggerRunId: null,
    publicDelivery: null,
    silenceReason: null,
    executor: null,
    model: null,
    nativeSessionId: null,
    sessionResetReason: null,
    runtimeRevision: null,
    inputPreview: "",
    traceRelPath: null,
    queuedAt: 1,
    startedAt: 2,
    endedAt: null,
  });
  await send({ type: "companion.turn.upserted", seq: 4, turn });
  expect(store.activeConversationProgressAt?.()).toBe(Date.now() - 10);
  await advance(5_000);
  expect(messages).toHaveBeenLastCalledWith("c", expect.objectContaining({ sinceSeq: 4, incremental: true }));
  await advance(8_000);
  expect(messages).toHaveBeenCalledTimes(2);
  await advance(2_000);
  expect(messages).toHaveBeenCalledTimes(3);
  leave();
  await advance(60_000);
  expect(messages).toHaveBeenCalledTimes(3);
});

it("catches up once if the snapshot moves past an in-flight conversation response", async () => {
  const delayed = deferred<Conversation>();
  const conversation = vi
    .fn<HostClient["conversation"]>()
    .mockResolvedValueOnce({ agentId: "a", seq: 3, turns: [], items: [] })
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce({ agentId: "a", seq: 6, incremental: true, turns: [], items: [reply("caught up")] });
  const { store, resume } = await start(
    {
      snapshot: vi.fn(async () => ({ ...snapshot, seq: 6 })).mockResolvedValueOnce(snapshot),
      conversation,
    },
    { getProfile: () => "lan" },
  );
  store.setObservedAgents?.(["a"]);
  await store.loadConversation("a");
  await resume();
  expect(store.getState().seq).toBe(6);
  expect(conversation).toHaveBeenCalledTimes(2);
  delayed.resolve({ agentId: "a", seq: 4, incremental: true, turns: [], items: [reply("older")] });
  await advance();
  expect(conversation).toHaveBeenCalledTimes(3);
  expect(conversation).toHaveBeenLastCalledWith("a", expect.objectContaining({ sinceSeq: 4, incremental: true }));
  expect(store.getConversation?.("a")?.items).toEqual([reply("caught up")]);
});

it("replaces an abandoned silent tail read on return and ignores its late answer", async () => {
  const stalled = deferred<Conversation>();
  const conversation = vi
    .fn<HostClient["conversation"]>()
    .mockResolvedValueOnce({ agentId: "a", seq: 3, turns: [], items: [reply("old")] })
    .mockReturnValueOnce(stalled.promise)
    .mockResolvedValueOnce({ agentId: "a", seq: 7, incremental: true, turns: [], items: [reply("fresh")] });
  const { store, resume } = await start({ conversation }, { getProfile: () => "lan" });
  store.setObservedAgents?.(["a"]);
  await store.loadConversation("a");
  const original = store.loadConversation("a", { silent: true });
  await advance();
  const opts = conversation.mock.calls[1]?.[1];
  await resume();
  expect(opts && "signal" in opts && opts.signal?.aborted).toBe(true);
  expect(store.getConversation?.("a")?.items).toEqual([reply("fresh")]);
  stalled.resolve({ agentId: "a", seq: 4, turns: [], items: [reply("late")] });
  await original;
  expect(store.getConversation?.("a")?.items).toEqual([reply("fresh")]);
  expect(conversation).toHaveBeenCalledTimes(3);
});

it("handles online while SSE is reconnecting without sending hidden or offline reads", async () => {
  const win = new EventTarget();
  const net = { onLine: true };
  vi.stubGlobal("window", win);
  vi.stubGlobal("navigator", net);
  const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
    agentId,
    seq: 3,
    turns: [],
    items: [],
  }));
  const { store, doc } = await start(
    {
      conversation,
      async *observe(_since, _signal, open) {
        open?.();
        yield* [];
      },
    },
    { getProfile: () => "constrained", reconnectDelayMs: 10_000 },
  );
  expect(store.getState().connection).toBe("reconnecting");
  store.setObservedAgents?.(["a"]);
  net.onLine = false;
  await store.loadConversation("a", { silent: true, reuseCurrent: true });
  doc.visibilityState = "hidden";
  net.onLine = true;
  win.dispatchEvent(new Event("online"));
  await advance();
  expect(conversation).not.toHaveBeenCalled();
  doc.visibilityState = "visible";
  win.dispatchEvent(new Event("online"));
  win.dispatchEvent(new Event("online"));
  await advance();
  expect(conversation).toHaveBeenCalledTimes(1);
  expect(store.getConversation?.("a")?.status).toBe("ready");
  // Pointer down and navigation share one read, promoted by the explicit click.
  const intent = store.loadConversation("b", { silent: true });
  expect(store.loadConversation("b", { silent: true, reuseCurrent: true })).toBe(intent);
  await intent;
  expect(conversation).toHaveBeenCalledTimes(2);
  expect(store.getConversation?.("b")?.status).toBe("ready");
});

it.each(["before", "after"])(
  "loads just the observed tail when the app resumes %s the page becomes visible",
  async (order) => {
    const handshake = deferred<void>();
    const replay = deferred<HostEvent>();
    const cursors: number[] = [];
    const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
      agentId,
      seq: 3,
      turns: [],
      items: [reply("old")],
    }));
    const read = vi.fn(async () => snapshot);
    const { store, cache, doc } = await start(
      {
        conversation,
        snapshot: read,
        async *observe(since, signal, open) {
          cursors.push(since);
          if (cursors.length > 1) await handshake.promise;
          open?.();
          if (cursors.length > 1) yield await replay.promise;
          if (!signal.aborted)
            await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
        },
      },
      { getProfile: () => "constrained" },
    );
    store.setObservedAgents?.(["a"]);
    await store.loadConversation("a");
    await store.loadConversation("hidden");
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    store.suspend?.();
    const tree = vi.spyOn(cache, "getTreeRecord");
    conversation.mockClear().mockResolvedValueOnce({
      agentId: "a",
      seq: 8,
      incremental: true,
      turns: [],
      items: [reply("latest")],
    });
    if (order === "before") {
      store.resume?.();
      await advance();
      expect(conversation).not.toHaveBeenCalled();
    }
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    if (order === "after") store.resume?.();
    await advance();
    expect(tree).not.toHaveBeenCalled();
    expect(cursors).toEqual([3, 3]);
    expect(store.getState()).toMatchObject({ connection: "connecting", seq: 3 });
    expect(conversation).toHaveBeenCalledWith("a", expect.objectContaining({ sinceSeq: 3, incremental: true }));
    expect(store.getConversation?.("a")?.items).toEqual([reply("latest")]);
    handshake.resolve();
    replay.resolve({ type: "item.removed", seq: 5, agentId: "a", itemId: "reply" });
    await advance();
    expect(store.getState()).toMatchObject({ connection: "live", seq: 5 });
    expect(store.getConversation?.("a")?.items).toEqual([reply("latest")]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(conversation).toHaveBeenCalledTimes(1);
  },
);

it("rejects a stale foreground snapshot before replacing the tree or its persisted validator", async () => {
  const response = deferred<Snapshot>();
  let reads = 0;
  const { store, resume, send, cache } = await start(
    {
      snapshot: async (_signal, options) => {
        options?.onEtag?.(++reads === 1 ? "initial" : "outdated", "/snapshot");
        return reads === 1 ? snapshot : response.promise;
      },
    },
    { getProfile: () => "lan", treeCacheKey: "k" },
  );
  await resume();
  expect(reads).toBe(2);
  await send({ type: "project.upserted", seq: 4, project });
  response.resolve(snapshot);
  await advance(1000);
  expect(store.getState()).toMatchObject({ seq: 4, connection: "live", projects: [project] });
  expect(cache.peekTreeRecord?.("k")).toMatchObject({ etag: "initial", tree: { tree: { projects: [project] } } });
});

it("keeps notifications received while a deferred snapshot is in flight and retries once", async () => {
  const response = deferred<Response>();
  let reads = 0;
  const client = createHostClient({
    baseUrl: "https://host.test",
    fetch: async () => {
      reads++;
      return reads === 1
        ? response.promise
        : Response.json({ ...emptySlices, notifications: [notification] }, { headers: { "x-ramulus-seq": "4" } });
    },
  });
  const { store, send } = await start(
    { snapshot: async () => ({ ...snapshot, deferredSlices: true }), snapshotDeferred: client.snapshotDeferred! },
    { getProfile: () => "lan" },
  );
  const hydration = store.ensureDeferredSnapshot?.();
  await send({ seq: 4, type: "notification.upserted", notification });
  let lost = false;
  store.subscribe(() => {
    if (!store.getState().notifications?.length) lost = true;
  });
  response.resolve(Response.json(emptySlices, { headers: { "x-ramulus-seq": "3" } }));
  await hydration;
  expect(lost).toBe(false);
  expect(reads).toBe(2);
  expect(store.getState()).toMatchObject({ seq: 4, notifications: [notification], deferredSlicesHydrated: true });
});

it("keeps a deferred read valid through unrelated cursor advancement", async () => {
  const response = deferred<SnapshotDeferredSlices>();
  const read = vi.fn(() => response.promise);
  const { store, send } = await start(
    { snapshot: async () => ({ ...snapshot, deferredSlices: true }), snapshotDeferred: read },
    { getProfile: () => "lan" },
  );
  const hydration = store.ensureDeferredSnapshot?.();
  await send({ type: "host.cursor", seq: 20 });
  response.resolve({ ...emptySlices, notifications: [notification] });
  await hydration;
  expect(read).toHaveBeenCalledTimes(1);
  expect(store.getState()).toMatchObject({ seq: 20, notifications: [notification], deferredSlicesHydrated: true });
});

it("ignores outstanding deferred slices after authorization is lost", async () => {
  const response = deferred<SnapshotDeferredSlices>();
  const { store } = await start(
    { snapshot: async () => ({ ...snapshot, deferredSlices: true }), snapshotDeferred: () => response.promise },
    { getProfile: () => "lan" },
  );
  const hydration = store.ensureDeferredSnapshot?.();
  store.invalidate?.("revoked");
  response.resolve({ ...emptySlices, notifications: [notification] });
  await hydration;
  expect(store.getState()).toMatchObject({ connection: "unauthorized", notifications: [] });
});

it.each(["offline", "online", "grant", "purged"])("guards late tree hydration while %s", async (scenario) => {
  const cache = createClientCacheStorage({ disableIdb: true });
  caches.push(cache);
  const slow = deferred<CachedTreeRecord>();
  cache.getTreeRecord = () => slow.promise;
  const read = vi.fn(async () => {
    if (scenario !== "online") throw Error("offline");
    return snapshot;
  });
  const { store } = await start({ snapshot: read }, { cache, treeCacheKey: "k" });
  await advance(65);
  expect(read).toHaveBeenCalledTimes(1);
  if (scenario === "purged") await cache.purgeAll();
  slow.resolve({
    tree: {
      tree: { host: snapshot.host, executors: [], workspaces: [], agents: [], projects: [project] },
      observedAt: Date.now(),
      grantId: scenario === "grant" ? "other" : "local",
    },
  });
  await advance(55);
  expect(store.getState().projects).toEqual(scenario === "offline" ? [project] : []);
  expect(store.getState().seq).toBe(scenario === "online" ? 3 : 0);
});

it("deduplicates unchanged tree writes including the same validator and sequence", async () => {
  const { cache, resume } = await start(
    {
      snapshot: async (_sig, options) => {
        options?.onEtag?.("v1", "/snapshot");
        return { ...snapshot, projects: [project] };
      },
    },
    { getProfile: () => "lan" },
  );
  const writes = vi.spyOn(cache, "putTree");
  await advance(600);
  await resume();
  await advance(600);
  expect(writes).toHaveBeenCalledTimes(1);
});

it("promotes an idle-gated prefetch immediately without issuing another GET", async () => {
  const stalled = deferred<Conversation>();
  const read = vi.fn(async (agentId: string) =>
    agentId === "other" ? stalled.promise : { agentId, items: [], turns: [] },
  );
  const { store } = await start({ conversation: read });
  const other = store.loadConversation("other");
  await advance(10);
  const prefetched = store.loadConversation("chosen", { prefetch: true });
  await advance(10);
  expect(read.mock.calls.map(([id]) => id)).toEqual(["other"]);
  expect(store.loadConversation("chosen")).toBe(prefetched);
  await advance(1);
  expect(read.mock.calls.map(([id]) => id)).toEqual(["other", "chosen"]);
  stalled.resolve({ agentId: "other", items: [], turns: [] });
  await Promise.all([prefetched, other]);
});

it("keeps hover reads speculative while promoting a committed tap to interactive traffic", async () => {
  const stalled = deferred<Conversation>();
  const conversation = vi.fn<HostClient["conversation"]>(async (agentId) =>
    agentId === "busy" ? stalled.promise : { agentId, items: [], turns: [] },
  );
  const { store } = await start({ conversation }, { getProfile: () => "lan" });

  await store.loadConversation("idle-hover", { prefetch: true, intent: "hover" });
  expect(
    conversation.mock.calls.map(([, options]) => {
      if (!options || "aborted" in options) return undefined;
      return options.prefetch;
    }),
  ).toEqual([true]);

  const busy = store.loadConversation("busy");
  await advance();
  const hover = store.loadConversation("hover", { prefetch: true, intent: "hover" });
  await advance();
  expect(conversation.mock.calls.map(([agentId]) => agentId)).toEqual(["idle-hover", "busy"]);

  const commit = store.loadConversation("hover", { prefetch: true, intent: "commit" });
  expect(commit).toBe(hover);
  await advance();
  expect(conversation.mock.calls.map(([agentId]) => agentId)).toEqual(["idle-hover", "busy", "hover"]);

  expect(
    conversation.mock.calls.map(([, options]) => {
      if (!options || "aborted" in options) return undefined;
      return options.prefetch;
    }),
  ).toEqual([true, undefined, undefined]);

  stalled.resolve({ agentId: "busy", items: [], turns: [] });
  await Promise.all([busy, hover]);
});

it("uses a late cached tail while the first remote route is still being verified", async () => {
  const route = deferred<void>();
  const tree = deferred<Snapshot>();
  const prepareRoute = vi.fn(() => route.promise);
  const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
    agentId,
    items: [reply("new")],
    turns: [],
    seq: 4,
    incremental: true,
  }));
  const { store, cache } = await start(
    { prepareRoute, conversation, snapshot: () => tree.promise },
    { cachedTree: snapshot, getProfile: () => "lan" },
  );
  const disk = deferred<Awaited<ReturnType<typeof cache.getConversation>>>();
  cache.getConversation = vi.fn(() => disk.promise);
  const read = store.loadConversation("a", { silent: true });
  await advance();
  expect(prepareRoute).toHaveBeenCalledTimes(1);
  expect(cache.getConversation).toHaveBeenCalledTimes(1);
  await advance(47);
  disk.resolve({
    scope: "h|epoch|local",
    agentId: "a",
    cachedAt: Date.now(),
    items: [reply("cached")],
    turns: [],
    oldestTurnIndex: null,
    hasMore: false,
    seq: 2,
  });
  await advance();
  expect(store.getConversation?.("a")?.items).toEqual([reply("cached")]);
  expect(conversation).not.toHaveBeenCalled();
  route.resolve();
  await read;
  expect(conversation).toHaveBeenCalledWith("a", expect.objectContaining({ sinceSeq: 2, incremental: true }));
  expect(store.getConversation?.("a")?.items).toEqual([reply("new")]);
  tree.resolve(snapshot);
  await advance();
  expect(conversation).toHaveBeenCalledTimes(1);
});

it("bounds waiting for local conversation reads without replacing the network result", async () => {
  const { store, cache } = await start({
    conversation: async (agentId) => ({ agentId, items: [], turns: [], seq: 9 }),
  });
  const read = deferred<Awaited<ReturnType<typeof cache.getConversation>>>();
  cache.getConversation = () => read.promise;
  const job = store.loadConversation("a");
  await advance(50);
  expect(store.getConversation?.("a")).toMatchObject({ status: "ready", seq: 9, cached: false });
  read.resolve({
    scope: "h|epoch|local",
    agentId: "a",
    cachedAt: Date.now(),
    items: [],
    turns: [],
    oldestTurnIndex: null,
    hasMore: false,
    seq: 2,
  });
  await job;
  await advance();
  expect(store.getConversation?.("a")).toMatchObject({ seq: 9, cached: false });
});

it.each(["offline", "purge", "wrong agent", "wrong grant", "new pairing", "stopped", "superseded", "disposed"])(
  "handles a slow conversation cache after the offline network deadline (%s)",
  async (scenario) => {
    let paired = true;
    const conversation = vi.fn(async (agentId: string) => ({ agentId, items: [], turns: [] }));
    const { store, cache } = await start(
      {
        conversation,
        async *observe(_since, _signal, open) {
          open?.();
          yield* [];
        },
      },
      { isCurrentCacheScope: () => paired },
    );
    expect(store.getState().connection).toBe("reconnecting");
    const read = deferred<Awaited<ReturnType<typeof cache.getConversation>>>();
    cache.getConversation = () => read.promise;
    const open = store.loadConversation("a", { silent: true });
    await advance(90);
    await open;
    expect(conversation).not.toHaveBeenCalled();
    if (scenario === "purge") await cache.purgeAll();
    if (scenario === "new pairing") paired = false;
    if (scenario === "stopped") store.stop();
    if (scenario === "superseded") {
      cache.getConversation = async () => null;
      await store.loadConversation("a", { silent: true });
    }
    if (scenario === "disposed") store.dispose?.();
    read.resolve({
      scope: scenario === "wrong grant" ? "h|epoch|elsewhere" : "h|epoch|local",
      agentId: scenario === "wrong agent" ? "b" : "a",
      cachedAt: Date.now(),
      items: [],
      turns: [],
      oldestTurnIndex: null,
      hasMore: false,
      seq: 2,
    });
    await advance(10);
    if (scenario === "offline") {
      expect(store.getConversation?.("a")).toMatchObject({ status: "ready", seq: 2, cached: true });
    } else {
      expect(store.getConversation?.("a")?.status).not.toBe("ready");
    }
  },
);

it("keeps a live stream when a slow foreground probe fails after a heartbeat", async () => {
  const probe = deferred<boolean>();
  let heartbeat: (() => void) | undefined;
  const signals: AbortSignal[] = [];
  const probeLiveness = vi.fn((_signal?: AbortSignal) => probe.promise);
  const { resume, store } = await start({
    probeLiveness,
    async *observe(_since, signal, open, options) {
      signals.push(signal);
      heartbeat = options?.onHeartbeat;
      open?.();
      await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    },
  });
  await resume();
  expect(probeLiveness).toHaveBeenCalledOnce();
  await advance(3_500);
  expect(probeLiveness.mock.calls[0]?.[0]?.aborted).toBe(false);
  heartbeat?.();
  probe.resolve(false);
  await advance();
  expect(signals[0]?.aborted).toBe(false);
  expect(signals).toHaveLength(1);
  expect(store.getState().connection).toBe("live");
});

it.each([false, true])("retries a cold Companion read after the initial handshake (preload %s)", async (silent) => {
  const handshake = deferred<void>();
  const client = createHostClient({ baseUrl: "http://127.0.0.1" });
  const messages = vi
    .spyOn(client.companion!, "messages")
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce({ messages: [], hasMore: false, hasNewer: false, oldestSeq: null, newestSeq: null });
  const { store } = await start({
    companion: client.companion!,
    async *observe(_since, signal, open) {
      await handshake.promise;
      open?.();
      await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    },
  });
  const unsubscribe = store.subscribeCompanion!("c", () => {});
  await store.loadCompanionMessages!("c", { silent });
  expect(store.getCompanionConversation!("c")).toMatchObject({ status: "loading", error: null });
  handshake.resolve();
  await advance();
  expect(store.getCompanionConversation!("c")).toMatchObject({ status: "ready", error: null });
  expect(messages).toHaveBeenCalledTimes(2);
  unsubscribe();
});

it("retries transient first reads of the observed Agent and Companion without flashing errors", async () => {
  const transient = new TypeError("Failed to fetch");
  const conversation = vi
    .fn<HostClient["conversation"]>()
    .mockRejectedValueOnce(transient)
    .mockRejectedValueOnce(transient)
    .mockResolvedValue({ agentId: "a", seq: 3, turns: [], items: [reply("caught up")] });
  const client = createHostClient({ baseUrl: "https://host.local" });
  const messages = vi
    .spyOn(client.companion!, "messages")
    .mockRejectedValueOnce(transient)
    .mockResolvedValue({ messages: [], hasMore: false, hasNewer: false, oldestSeq: null, newestSeq: null, seq: 3 });
  const { store } = await start({ conversation, companion: client.companion! }, { getProfile: () => "lan" });
  store.setObservedAgents?.(["a"]);
  const leave = store.subscribeCompanion!("c", () => {});
  const errors: string[] = [];
  store.subscribe(() => {
    const current = store.getConversation?.("a")?.error ?? store.getCompanionConversation?.("c")?.error;
    if (current) errors.push(current);
  });
  await store.loadConversation("a", { silent: true, reuseCurrent: true });
  await store.loadCompanionMessages!("c");
  expect(store.getConversation?.("a")?.status).toBe("loading");
  expect(store.getCompanionConversation!("c")?.status).toBe("loading");
  await advance(1_500);
  expect(store.getConversation?.("a")?.items).toEqual([reply("caught up")]);
  expect(store.getCompanionConversation!("c")?.status).toBe("ready");
  await advance(60_000);
  expect(errors).toEqual([]);
  expect(conversation).toHaveBeenCalledTimes(3);
  expect(messages).toHaveBeenCalledTimes(2);
  leave();
});

it.each(["permanent", "unfocus", "suspend", "hidden", "domain", "denied"] as const)(
  "bounds foreground retries and preserves actionable failures (%s)",
  async (scenario) => {
    const failure =
      scenario === "domain"
        ? new HostRequestError(503, "workspace_unavailable", "missing")
        : scenario === "denied"
          ? new HostRequestError(401, "device_unauthorized", "denied")
          : new TypeError("Failed to fetch");
    const conversation = vi.fn<HostClient["conversation"]>().mockRejectedValue(failure);
    const { store, doc } = await start({ conversation }, { getProfile: () => "lan" });
    store.setObservedAgents?.(["a"]);
    await store.loadConversation("a", { silent: true });
    if (scenario === "unfocus") store.setObservedAgents?.([]);
    if (scenario === "suspend") store.suspend?.();
    if (scenario === "hidden") {
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
    }
    if (scenario === "domain") expect(store.getConversation?.("a")?.error).toContain("missing");
    if (scenario === "denied") expect(store.getState().connection).toBe("unauthorized");
    await advance(60_000);
    if (scenario === "permanent") expect(store.getConversation?.("a")?.status).toBe("error");
    expect(conversation).toHaveBeenCalledTimes(scenario === "permanent" ? 4 : 1);
  },
);

it("preserves the active Companion on transient refresh failure and revalidates when observed again", async () => {
  const client = createHostClient({ baseUrl: "http://127.0.0.1" });
  const messages = vi.spyOn(client.companion!, "messages");
  const page = { messages: [], hasMore: false, hasNewer: false, oldestSeq: null, newestSeq: null };
  messages
    .mockResolvedValueOnce({ ...page, seq: 3 })
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce({ ...page, seq: 4 });
  const { store } = await start({ companion: client.companion! });
  await store.loadCompanionMessages!("c");
  const original = store.getCompanionConversation!("c");
  await store.loadCompanionMessages!("c");
  expect(store.getCompanionConversation!("c")).toBe(original);
  const unsubscribe = store.subscribeCompanion!("c", () => {});
  await advance();
  expect(store.getCompanionConversation!("c")).toMatchObject({ seq: 4, error: null });
  expect(messages).toHaveBeenCalledTimes(3);
  unsubscribe();
  messages.mockRejectedValue(new TypeError("Failed to fetch"));
  await store.loadCompanionMessages!("c", { forceTail: true });
  expect(store.getCompanionConversation!("c")?.error).toContain("Failed to fetch");
  await store.loadCompanionMessages!("new");
  expect(store.getCompanionConversation!("new")?.status).toBe("error");
});

it.each(["eof", "error", "suspend", "resume hidden", "already down"])(
  "starts disconnect feedback on return only for a new background outage (%s)",
  async (scenario) => {
    const drop = deferred<void>();
    let opens = 0;
    const { store, doc } = await start({
      async *observe(_since, _signal, open) {
        opens++;
        open?.();
        await drop.promise;
        if (scenario === "error") throw new TypeError("Failed to fetch");
        yield* [];
      },
    });
    const hide = () => {
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
    };
    if (scenario !== "already down") hide();
    drop.resolve();
    await advance(100);
    if (scenario === "already down") hide();
    await advance(20_000);
    expect(store.getState().disconnectNoticeVisible).toBe(scenario === "already down");
    expect(opens).toBeLessThan(12);
    if (scenario === "suspend" || scenario === "resume hidden") store.suspend?.();
    if (scenario === "resume hidden") store.resume?.();
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    if (scenario === "suspend") store.resume?.();
    await advance(SILENT_RECONNECT_GRACE_MS - 1);
    expect(store.getState().disconnectNoticeVisible).toBe(scenario === "already down");
    await advance(1);
    expect(store.getState()).toMatchObject({ connection: "reconnecting", disconnectNoticeVisible: true });
  },
);

it("backs off and shows a single continuous outage when every stream ends immediately", async () => {
  let opens = 0;
  const { store } = await start({
    async *observe(_since, _signal, open) {
      opens++;
      open?.();
      yield* [];
    },
  });
  await advance(2050);
  expect(opens).toBeLessThanOrEqual(5);
  expect(store.getState().disconnectNoticeVisible).toBe(false);
  await advance(SILENT_RECONNECT_GRACE_MS - 2050);
  expect(store.getState()).toMatchObject({
    connection: "reconnecting",
    disconnectNoticeVisible: true,
    silentReconnectGrace: false,
  });
});
it("uses the relay heartbeat budget when rechecking a quiet connection", async () => {
  const signals: AbortSignal[] = [];
  const { store } = await start({
    getRouteKind: () => "relay",
    async *observe(_since, signal, open) {
      signals.push(signal);
      open?.();
      await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
    },
  });
  await advance(60_000);
  await store.recheck?.({ resetBackoff: false });
  expect(signals[0]?.aborted).toBe(false);
  await advance(70_000);
  await store.recheck?.({ resetBackoff: false });
  expect(signals[0]?.aborted).toBe(true);
});

it("starts a paired identity without a previous scope, tree or early response and saves the new validator immediately", async () => {
  const cache = createClientCacheStorage({ disableIdb: true });
  caches.push(cache);
  const old = { ...snapshot, projects: [project] };
  const tree = { host: old.host, executors: [], projects: old.projects, agents: [], workspaces: [] };
  const path = "/api/snapshot?compact=1&archivedLimit=200";
  await cache.putTree(
    "pair",
    { observedAt: Date.now(), grantId: "local", tree },
    { snapshot: old, etag: "old", snapshotPath: path },
  );
  vi.stubGlobal("localStorage", {
    getItem: () => JSON.stringify({ hostId: "old", dataEpoch: "old" }),
    setItem: vi.fn(),
  });
  vi.stubGlobal("__ramulusEarlySnapshot", {
    path,
    promise: Promise.resolve(Response.json(old, { headers: { etag: "old" } })),
  });
  const pending = deferred<Response>();
  const headers: (string | null)[] = [];
  const client = createHostClient({
    baseUrl: "",
    fetch: async (_url, init) => {
      headers.push(new Headers(init?.headers).get("if-none-match"));
      return pending.promise;
    },
  });
  const { store } = await start(
    { snapshot: client.snapshot },
    { cache, treeCacheKey: "pair", cachedTree: tree, skipInitialCache: true, getProfile: () => "local" },
  );
  expect(headers).toEqual([null]);
  expect(store.getState().host).toBeNull();
  expect(store.scopeForResource?.()).toBeNull();
  pending.resolve(Response.json(snapshot, { headers: { etag: "fresh" } }));
  await advance();
  expect(store.getState()).toMatchObject({ connection: "live", projects: [] });
  expect(cache.peekTreeRecord?.("pair")).toMatchObject({
    etag: "fresh",
    snapshotPath: path,
    snapshot: { seq: 3, projects: [] },
  });
});

it("refuses a 304 validator issued by a different Host process", async () => {
  const seen: (string | null)[] = [];
  const client = createHostClient({
    baseUrl: "http://127.0.0.1",
    fetch: async (_url, init) => {
      seen.push(new Headers(init?.headers).get("if-none-match"));
      if (seen.length === 1) return new Response(null, { status: 304, headers: { "x-ramulus-instance-id": "new" } });
      return Response.json({ ...snapshot, host: { ...snapshot.host, instanceId: "new" } });
    },
  });
  const next = await client.snapshot(undefined, {
    initialValue: { ...snapshot, host: { ...snapshot.host, instanceId: "old" } },
    initialEtag: '"old"',
  });
  expect(seen).toEqual(['"old"', null]);
  expect(next.host.instanceId).toBe("new");
});

it("discards a deferred slice from a different instance and reopens from a fresh snapshot", async () => {
  let snapshots = 0;
  const client = createHostClient({
    baseUrl: "https://host.test",
    fetch: async () =>
      Response.json(
        { ...emptySlices, notifications: [notification] },
        { headers: { "x-ramulus-instance-id": "new", "x-ramulus-seq": "3" } },
      ),
  });
  const { store } = await start(
    {
      snapshot: async () => ({
        ...snapshot,
        host: { ...snapshot.host, instanceId: ++snapshots === 1 ? "old" : "new" },
        deferredSlices: true,
      }),
      snapshotDeferred: client.snapshotDeferred!,
      async *observe(_since, signal, open) {
        open?.();
        await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
      },
    },
    { getProfile: () => "lan" },
  );
  await store.ensureDeferredSnapshot?.();
  await advance();
  expect(snapshots).toBe(2);
  expect(store.getState()).toMatchObject({
    connection: "live",
    host: { instanceId: "new" },
    notifications: [],
    deferredSlicesHydrated: false,
  });
});

it("drops stale prefetch work under rapid hover and preserves the foreground request", async () => {
  const stall = deferred<Conversation>();
  const calls: string[] = [];
  const { store } = await start({
    conversation: async (agentId) => {
      calls.push(agentId);
      return agentId === "busy" ? stall.promise : { agentId, turns: [], items: [] };
    },
  });
  const busy = store.loadConversation("busy");
  await advance();
  const hover = Array.from({ length: 20 }, (_, i) => store.loadConversation(String(i), { prefetch: true }));
  const clicked = store.loadConversation("19");
  expect(clicked).toBe(hover[19]);
  await advance();
  expect(calls).toEqual(["busy", "19"]);
  expect(Object.keys(store.getState().conversations).sort()).toEqual(["16", "17", "18", "19", "busy"]);
  stall.resolve({ agentId: "busy", turns: [], items: [] });
  await Promise.all([busy, ...hover]);
  expect(calls.slice(0, 2)).toEqual(["busy", "19"]);
  expect(new Set(calls.slice(2))).toEqual(new Set(["16", "17", "18"]));
});

const paginated: HostClient["conversation"] = async (agentId, options) => {
  const opts = options && !("aborted" in options) ? options : {};
  const total = 430;
  const count = opts.limit ?? 30;
  const start = opts.afterTurn !== undefined ? opts.afterTurn + 1 : Math.max(1, (opts.beforeTurn ?? total + 1) - count);
  const end = opts.beforeTurn !== undefined ? opts.beforeTurn - 1 : Math.min(total, start + count - 1);
  const turns = Array.from({ length: end - start + 1 }, (_, i) => {
    const index = start + i;
    return { id: `t${index}`, index, agentId, status: "completed" as const, startedAt: 1, endedAt: 2, message: null };
  });
  return {
    agentId,
    turns,
    hasMore: start > 1,
    hasNewer: end < total,
    oldestTurnIndex: start,
    newestTurnIndex: end,
    seq: 3,
    items: turns.map(({ id, index }) => ({
      kind: "agent_message" as const,
      turnId: id,
      agentId,
      id: `i${index}`,
      order: 1,
      createdAt: 1,
      streaming: false,
      text: String(index).repeat(1000),
    })),
  };
};

it("trims distant history, retains the cached tail and refills both directions without gaps", async () => {
  const { store, cache } = await start({ conversation: paginated }, { maxRamConversationBytes: 200_000 });
  await store.loadConversation("a");
  const tail = cache.peekConversation({ hostId: "h", dataEpoch: "epoch" }, "a");
  for (let i = 0; i < 10; i++) await store.loadOlderTurns?.("a");
  const first = store.getConversation?.("a");
  expect(first).toMatchObject({ oldestTurnIndex: 1, hasMore: false, hasNewer: true });
  expect(first?.turns.length).toBeLessThanOrEqual(100);
  expect(cache.peekConversation({ hostId: "h", dataEpoch: "epoch" }, "a")).toBe(tail);
  const assertWindow = () => {
    const window = store.getConversation?.("a");
    expect(window?.items.length).toBe(window?.turns.length);
    for (const [i, turn] of (window?.turns ?? []).entries()) {
      expect(turn.index).toBe((window?.oldestTurnIndex ?? 0) + i);
      expect(window?.items[i]?.turnId).toBe(turn.id);
    }
  };
  assertWindow();
  for (let i = 0; i < 10 && store.getConversation?.("a")?.hasNewer; i++) {
    await store.loadNewerTurns?.("a");
    assertWindow();
  }
  expect(store.getConversation?.("a")).toMatchObject({ newestTurnIndex: 430, hasMore: true, hasNewer: false });
  await store.loadOlderTurns?.("a");
  await store.loadOlderTurns?.("a");
  expect(store.getConversation?.("a")?.hasNewer).toBe(true);
  await store.returnToLatestTurns?.("a");
  expect(store.getConversation?.("a")).toMatchObject({
    oldestTurnIndex: 401,
    newestTurnIndex: 430,
    hasMore: true,
    hasNewer: false,
  });
});

it("protects each reader's selection, the anchor and streaming turns from history eviction", async () => {
  const { store, send } = await start({ conversation: paginated }, { maxRamConversationBytes: 1 });
  await store.loadConversation("a");
  store.setConversationSelection?.("a", true);
  store.setConversationSelection?.("a", true);
  store.setConversationSelection?.("a", false);
  for (let i = 0; i < 3; i++) await store.loadOlderTurns?.("a");
  expect(store.getConversation?.("a")?.turns).toHaveLength(150);
  store.setConversationSelection?.("a", false);
  store.setConversationReadAnchor?.("a", 410);
  await store.loadOlderTurns?.("a");
  expect(store.getConversation?.("a")?.turns).toHaveLength(190);
  store.setConversationReadAnchor?.("a", null);
  await send({
    type: "turn.upserted",
    seq: 4,
    turn: { agentId: "a", index: 431, id: "t431", status: "running", startedAt: 3, endedAt: null, message: null },
  });
  await store.loadOlderTurns?.("a");
  expect(store.getConversation?.("a")).toMatchObject({ newestTurnIndex: 431, hasNewer: false });
});

it.each([true, false])("reuses a history page across live tail updates (settled: %s)", async (settled) => {
  const page = deferred<Conversation>();
  const conversation = vi.fn<HostClient["conversation"]>(paginated);
  const { store, send } = await start({ conversation });
  await store.loadConversation("a");
  if (!settled) conversation.mockReturnValueOnce(page.promise);
  store.prefetchOlderTurns?.("a");
  await advance();
  await send({ type: "item.upserted", seq: 4, item: { ...reply("live"), id: "i430", turnId: "t430" } });
  const older = store.loadOlderTurns?.("a");
  if (settled) expect(store.getConversation?.("a")?.oldestTurnIndex).toBe(361);
  page.resolve(await paginated("a", { beforeTurn: 401, limit: 40 }));
  await older;
  expect(conversation).toHaveBeenCalledTimes(2);
  expect(store.getConversation?.("a")?.items.at(-1)).toMatchObject({ text: "live" });
});

it("discards a prefetched page when an older turn changes", async () => {
  const conversation = vi.fn(paginated);
  const { store, send } = await start({ conversation });
  await store.loadConversation("a");
  store.prefetchOlderTurns?.("a");
  await advance();
  const turn = (await paginated("a", { beforeTurn: 401, limit: 1 })).turns[0]!;
  await send({ type: "turn.upserted", seq: 4, turn });
  await store.loadOlderTurns?.("a");
  expect(conversation).toHaveBeenCalledTimes(3);
});

it("promotes an idle-gated older page without waiting for an unrelated conversation", async () => {
  const busy = deferred<Conversation>();
  const { store } = await start({
    conversation: async (id, opts) => (id === "busy" ? busy.promise : paginated(id, opts)),
  });
  await store.loadConversation("a");
  const other = store.loadConversation("busy");
  await advance();
  store.prefetchOlderTurns?.("a");
  const page = store.loadOlderTurns?.("a");
  await advance();
  expect(store.getConversation?.("a")).toMatchObject({ oldestTurnIndex: 361, loadingOlder: false });
  busy.resolve({ agentId: "busy", turns: [], items: [] });
  await Promise.all([page, other]);
});

it("bounds speculative history pages and expires unused responses without cancelling a promoted page", async () => {
  const signals = new Map<string, AbortSignal>();
  const promoted = deferred<Conversation>();
  const { store } = await start({
    conversation: async (id, options) => {
      if (options && "beforeTurn" in options && options.signal) {
        signals.set(id, options.signal);
        if (id === "a") return promoted.promise;
      }
      return paginated(id, options);
    },
  });
  for (const id of ["a", "b", "c", "d"]) await store.loadConversation(id);
  store.prefetchOlderTurns?.("a");
  await advance();
  const read = store.loadOlderTurns?.("a");
  for (const id of ["b", "c", "d"]) store.prefetchOlderTurns?.(id);
  await advance();
  expect([...signals.keys()]).toEqual(["a", "c", "d"]);
  await advance(30_001);
  expect(signals.get("a")?.aborted).toBe(false);
  expect(signals.get("c")?.aborted).toBe(true);
  expect(signals.get("d")?.aborted).toBe(true);
  promoted.resolve(await paginated("a", { beforeTurn: 401, limit: 40 }));
  await read;
  expect(store.getConversation?.("a")?.oldestTurnIndex).toBe(361);
});

it("skips history speculation on metered routes while allowing an explicit page request", async () => {
  const conversation = vi.fn(paginated);
  const { store } = await start({ conversation, isRelayMetered: () => true });
  await store.loadConversation("a");
  store.prefetchOlderTurns?.("a");
  await advance();
  expect(conversation).toHaveBeenCalledTimes(1);
  await store.loadOlderTurns?.("a");
  expect(conversation).toHaveBeenCalledTimes(2);
  expect(store.getConversation?.("a")?.oldestTurnIndex).toBe(361);
});

it("cancels queued history and conversation prefetches when the stream disconnects", async () => {
  const disconnected = deferred<void>();
  const busy = deferred<Conversation>();
  const conversation = vi.fn<HostClient["conversation"]>((id, opts) =>
    id === "busy" ? busy.promise : paginated(id, opts),
  );
  const { store } = await start({
    conversation,
    async *observe(_since, _signal, open) {
      open?.();
      await disconnected.promise;
      yield* [];
    },
  });
  await store.loadConversation("a");
  const request = store.loadConversation("busy");
  await advance();
  store.prefetchOlderTurns?.("a");
  const speculative = store.loadConversation("other", { prefetch: true });
  await advance();
  disconnected.resolve();
  await advance();
  expect(store.getState().connection).toBe("reconnecting");
  busy.resolve({ agentId: "busy", turns: [], items: [] });
  await Promise.all([request, speculative]);
  await advance();
  expect(conversation).toHaveBeenCalledTimes(2);
  expect(store.getConversation?.("other")).toBeUndefined();
});

it.each(["cursor", "gap"])("fills a filtered %s during a successful focus change", async (reason) => {
  const ack = deferred<void>();
  const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
    agentId,
    seq: 3,
    turns: [],
    items: [],
  }));
  const { store, send } = await start(
    { conversation, updateEventFocus: () => ack.promise },
    { getProfile: () => "lan" },
  );
  await store.loadConversation("a");
  conversation.mockClear().mockResolvedValueOnce({
    agentId: "a",
    seq: 5,
    incremental: true,
    turns: [],
    items: [reply("missed")],
  });
  store.setObservedAgents?.(["a"]);
  await send(
    reason === "cursor" ? { type: "host.cursor", seq: 4 } : { type: "notification.upserted", notification, seq: 5 },
  );
  ack.resolve();
  await advance();
  expect(conversation).toHaveBeenCalledExactlyOnceWith(
    "a",
    expect.objectContaining({ sinceSeq: 3, incremental: true }),
  );
  expect(store.getConversation?.("a")?.items).toEqual([reply("missed")]);
});

it("does not fetch a second page when only a contiguous notification arrives during a focus change", async () => {
  const ack = deferred<void>();
  const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
    agentId,
    seq: 3,
    turns: [],
    items: [],
  }));
  const { store, send } = await start(
    { conversation, updateEventFocus: () => ack.promise },
    { getProfile: () => "lan" },
  );
  await store.loadConversation("a");
  store.setObservedAgents?.(["a"]);
  await send({ type: "notification.upserted", notification, seq: 4 });
  ack.resolve();
  await advance();
  expect(conversation).toHaveBeenCalledTimes(1);
});

it("does not refresh messages for workspace-only subscription changes", async () => {
  const ack = deferred<void>();
  const focus = vi
    .fn<NonNullable<HostClient["updateEventFocus"]>>(async () => {})
    .mockResolvedValueOnce(undefined)
    .mockReturnValueOnce(ack.promise);
  const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
    agentId,
    seq: 3,
    turns: [],
    items: [],
  }));
  const { store, send } = await start({ conversation, updateEventFocus: focus }, { getProfile: () => "lan" });
  store.setObservedAgents?.(["a"]);
  await store.loadConversation("a");
  await advance();
  const unwatch = store.watchWorkspaceChanges?.("w");
  await advance(500);
  expect(focus.mock.calls[1]?.[4]).toBe("w");
  await send({ type: "host.cursor", seq: 5 });
  ack.resolve();
  await advance();
  expect(conversation).toHaveBeenCalledTimes(1);
  unwatch?.();
});

it("retries a lost focus change with the latest tab and fills the missed messages on the live stream", async () => {
  const first = deferred<void>();
  const retry = deferred<void>();
  const focus = vi
    .fn<NonNullable<HostClient["updateEventFocus"]>>()
    .mockImplementationOnce(async () => {
      await first.promise;
      throw new TypeError("Failed to fetch");
    })
    .mockReturnValueOnce(retry.promise);
  const conversation = vi.fn<HostClient["conversation"]>(async (agentId) => ({
    agentId,
    seq: 3,
    turns: [],
    items: [],
  }));
  const { store, send } = await start({ updateEventFocus: focus, conversation }, { getProfile: () => "lan" });
  for (const id of ["a", "b"]) await store.loadConversation(id);
  conversation.mockClear().mockResolvedValueOnce({
    agentId: "b",
    seq: 6,
    incremental: true,
    turns: [],
    items: [{ ...reply("missed while switching"), agentId: "b" }],
  });
  store.setObservedAgents?.(["a"]);
  store.setObservedAgents?.(["b"]);
  first.resolve();
  await advance();
  expect(focus.mock.calls.map((call) => call[1])).toEqual([["a"], ["b"]]);
  await send({ type: "host.cursor", seq: 6 });
  retry.resolve();
  await advance();
  expect(conversation).toHaveBeenCalledExactlyOnceWith(
    "b",
    expect.objectContaining({ sinceSeq: 3, incremental: true }),
  );
  expect(store.getConversation?.("b")?.items[0]).toMatchObject({ text: "missed while switching" });
  expect(store.getState().connection).toBe("live");
});

it.each(["temporary", "gone", "timeout"])(
  "recovers a %s focus failure without waiting for another click",
  async (cause) => {
    const opens: (readonly string[] | null)[] = [];
    const focus = vi.fn<NonNullable<HostClient["updateEventFocus"]>>(async () => {
      if (cause === "gone") throw new HostRequestError(404, "not_found", "Stream gone");
      if (cause === "timeout") throw new DOMException("Timed out", "TimeoutError");
      throw new TypeError("Failed to fetch");
    });
    const { store } = await start(
      {
        updateEventFocus: focus,
        async *observe(_since, signal, open, opts) {
          opens.push(opts?.focus ?? null);
          open?.();
          await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
        },
      },
      { getProfile: () => "lan" },
    );
    store.setObservedAgents?.(["a"]);
    await advance(60_000);
    expect(focus).toHaveBeenCalledTimes(cause === "temporary" ? 2 : 1);
    expect(opens).toEqual([null, ["a"]]);
  },
);

it("isolates focus, speculative work and the cursor from a slow previous stream teardown", async () => {
  const close = deferred<void>();
  const pages = deferred<Conversation>();
  const signals: AbortSignal[] = [];
  const cursors: Array<string | null | undefined> = [];
  const focus = vi.fn<NonNullable<HostClient["updateEventFocus"]>>(async () => {});
  const { store } = await start({
    updateEventFocus: focus,
    conversation: (id, opts) => (opts && "beforeTurn" in opts ? pages.promise : paginated(id, opts)),
    async *observe(_since, signal, open, opts) {
      signals.push(signal);
      cursors.push(opts?.lastEventId);
      open?.();
      if (signals.length === 1) {
        await close.promise;
        opts?.onEventId?.("9999");
      } else {
        await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
      }
    },
  });
  await store.loadConversation("a");
  store.setObservedAgents?.(["a"]);
  await advance();
  store.suspend?.();
  store.resume?.();
  await advance();
  expect(signals).toHaveLength(2);
  store.prefetchOlderTurns?.("a");
  await advance();
  close.resolve();
  await advance();
  focus.mockClear();
  store.setObservedAgents?.(["b"]);
  await advance();
  expect(focus).toHaveBeenCalledTimes(1);
  expect(focus.mock.calls[0]?.[3]).toBe(signals[1]);
  pages.resolve(await paginated("a", { beforeTurn: 401, limit: 40 }));
  await advance();
  const read = store.loadOlderTurns?.("a");
  expect(store.getConversation?.("a")?.loadingOlder).toBe(false);
  await read;
  store.suspend?.();
  store.resume?.();
  await advance();
  expect(cursors[2]).not.toBe("9999");
});

it("releases paging indicators and retries an interrupted initial read on resume", async () => {
  const page = deferred<Conversation>();
  const first = deferred<Conversation>();
  let opens = 0;
  const { store } = await start({
    conversation: (id, opts) => {
      if (id === "b" && opens++ === 0) return first.promise;
      return opts && "beforeTurn" in opts ? page.promise : paginated(id, opts);
    },
  });
  store.setObservedAgents?.(["a", "b"]);
  await store.loadConversation("a");
  const older = store.loadOlderTurns?.("a");
  const pending = store.loadConversation("b", { silent: true });
  await advance();
  expect(store.getConversation?.("a")?.loadingOlder).toBe(true);
  store.suspend?.();
  store.resume?.();
  await advance();
  page.resolve(await paginated("a", { beforeTurn: 401, limit: 40 }));
  first.resolve({ agentId: "b", turns: [], items: [] });
  await Promise.all([older, pending]);
  expect(store.getConversation?.("a")).toMatchObject({ loadingOlder: false, oldestTurnIndex: 401 });
  expect(store.getConversation?.("b")).toMatchObject({ status: "ready", oldestTurnIndex: 401 });
  expect(opens).toBe(2);
});

it("shares deferred slices between cancellable readers and cancels the last transport on suspend", async () => {
  const response = deferred<SnapshotDeferredSlices>();
  const read = vi.fn((_signal?: AbortSignal) => response.promise);
  const { store } = await start({
    snapshot: async () => ({ ...snapshot, deferredSlices: true }),
    snapshotDeferred: read,
  });
  const first = new AbortController();
  const second = new AbortController();
  const a = store.ensureDeferredSnapshot?.(first.signal);
  const b = store.ensureDeferredSnapshot?.(second.signal);
  first.abort();
  await advance();
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]?.[0]?.aborted).toBe(false);
  store.suspend?.();
  expect(read.mock.calls[0]?.[0]?.aborted).toBe(true);
  response.resolve(emptySlices);
  await Promise.all([a, b]);
  expect(store.getState().deferredSlicesHydrated).not.toBe(true);
});

const preview = {
  kind: "tool_call",
  id: "tool",
  agentId: "a",
  turnId: "t",
  order: 1,
  createdAt: 1,
  callId: "call",
  title: "Test",
  toolKind: "execute",
  status: "completed",
  input: null,
  output: "short",
  exitCode: 0,
  locations: [],
  diffs: [],
  detailOmitted: true,
} satisfies Item;
const fullTool = { ...preview, detailOmitted: undefined, output: "long" };

it("keeps hydrated tools and streamed text when a resume snapshot overlaps paged history", async () => {
  const tail = await paginated("a", { limit: 1 });
  const message = { ...reply("already visible", true), turnId: "t430", order: 2 };
  const conversation = vi
    .fn<HostClient["conversation"]>(paginated)
    .mockResolvedValueOnce({ ...tail, items: [{ ...fullTool, turnId: "t430" }, message] });
  const { store, resume } = await start({ conversation }, { getProfile: () => "lan" });
  await store.loadConversation("a");
  store.setObservedAgents?.(["a"]);
  await store.loadOlderTurns?.("a");
  const first = store.getConversation?.("a")?.turns[0];
  conversation.mockResolvedValueOnce({
    ...tail,
    seq: 4,
    items: [
      { ...preview, turnId: "t430" },
      { ...message, text: "already" },
    ],
  });
  await resume();
  expect(conversation).toHaveBeenLastCalledWith("a", expect.objectContaining({ sinceSeq: 3, incremental: true }));
  const next = store.getConversation?.("a");
  expect(next?.turns[0]).toBe(first);
  expect(next?.items.slice(-2)).toMatchObject([{ output: "long" }, { text: "already visible" }]);
});

it.each(["unchanged", "empty", "item"])(
  "resumes %s without rebuilding unrelated rows or hiding a pending page",
  async (mode) => {
    const page = deferred<Conversation>();
    const conversation = vi.fn<HostClient["conversation"]>(paginated);
    const { store, resume } = await start({ conversation }, { getProfile: () => "lan" });
    await store.loadConversation("a");
    store.setObservedAgents?.(["a"]);
    const before = store.getState().conversations.a!;
    conversation.mockReturnValueOnce(page.promise).mockResolvedValueOnce({
      agentId: "a",
      seq: 4,
      turns: [],
      ...(mode === "unchanged" ? { unchanged: true } : { incremental: true }),
      items: mode === "item" ? [{ ...reply("updated"), id: "i430", turnId: "t430" }] : [],
    });
    const older = store.loadOlderTurns?.("a");
    await advance();
    await resume();
    const next = store.getState().conversations.a!;
    expect(next.seq).toBe(4);
    expect(next.turns).toBe(before.turns);
    if (mode === "item") expect(next.items.at(-1)).toMatchObject({ text: "updated" });
    else expect(next.items).toBe(before.items);
    expect(next.loadingOlder).toBe(true);
    page.resolve(await paginated("a", { beforeTurn: before.oldestTurnIndex!, limit: 2 }));
    await older;
    expect(store.getConversation?.("a")).toMatchObject({
      loadingOlder: false,
      oldestTurnIndex: before.oldestTurnIndex! - 2,
    });
  },
);

it("keeps a shared tool detail until the last reader leaves, then retries without stale data", async () => {
  const response = deferred<Item>();
  const read = vi.fn((_id: string, _itemId: string, _signal?: AbortSignal) => response.promise);
  const { store } = await start({
    conversation: async () => ({ agentId: "a", turns: [], items: [preview] }),
    conversationItem: read,
  });
  await store.loadConversation("a");
  const left = new AbortController();
  const right = new AbortController();
  const a = store.loadConversationItem?.("a", "tool", left.signal);
  const b = store.loadConversationItem?.("a", "tool", right.signal);
  left.abort();
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]?.[2]?.aborted).toBe(false);
  right.abort();
  expect(read.mock.calls[0]?.[2]?.aborted).toBe(true);
  await expect(Promise.all([a, b])).resolves.toEqual([null, null]);
  response.resolve(fullTool);
  await advance();
  expect(store.getConversation?.("a")?.items[0]).toBe(preview);
  await store.loadConversationItem?.("a", "tool");
  expect(read).toHaveBeenCalledTimes(2);
  expect(store.getConversation?.("a")?.items[0]).toBe(fullTool);
});

it("retries once for all readers if a new compact row replaces the pending detail", async () => {
  const response = deferred<Item>();
  const load = vi.fn(async (): Promise<Item> => fullTool).mockImplementationOnce(() => response.promise);
  const { store, send } = await start({
    conversation: async () => ({ agentId: "a", turns: [], items: [preview] }),
    conversationItem: load,
  });
  await store.loadConversation("a");
  const reads = [store.loadConversationItem?.("a", "tool"), store.loadConversationItem?.("a", "tool")];
  await send({ type: "item.upserted", seq: 4, item: { ...preview, title: "Updated" } });
  response.resolve({ ...fullTool, output: "stale" });
  await expect(Promise.all(reads)).resolves.toEqual([fullTool, fullTool]);
  expect(load).toHaveBeenCalledTimes(2);
  expect(store.getConversation?.("a")?.items[0]).toBe(fullTool);
});

it("does not overwrite a more recent streamed tool result with delayed details", async () => {
  const response = deferred<Item>();
  const { store, send } = await start({
    conversation: async () => ({ agentId: "a", turns: [], items: [preview] }),
    conversationItem: () => response.promise,
  });
  await store.loadConversation("a");
  const read = store.loadConversationItem?.("a", "tool");
  const newer = { ...fullTool, output: "newer" };
  await send({ type: "item.upserted", seq: 4, item: newer });
  response.resolve(fullTool);
  await read;
  expect(store.getConversation?.("a")?.items[0]?.kind).toBe("tool_call");
  expect(store.getConversation?.("a")?.items[0]).toMatchObject({ output: "newer" });
});
