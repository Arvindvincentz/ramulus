import type { CachedHostTree, Item, Snapshot, StreamDelta, Turn } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostClient } from "./host-client.ts";
import {
  cacheScopeKey,
  createClientCacheStorage,
  detectStreamProfile,
  inferDirectRouteKind,
  MediaFetchScheduler,
} from "./local-cache.ts";
import { readSse, SseTimeoutError } from "./sse.ts";
import { createHostStore } from "./store.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Minimal in-memory IndexedDB mock to test IDB v2 schema, split meta/blobs writes, and openIdb error recovery. */
function createFakeIndexedDb(options?: { failFirstOpens?: number }) {
  let failRemaining = options?.failFirstOpens ?? 0;
  let openCalls = 0;
  let cursorRows = 0;
  const dbs = new Map<
    string,
    {
      stores: Map<
        string,
        {
          keyPath: string;
          records: Map<string, Record<string, unknown>>;
          indexes: Map<string, string>;
          putCount: number;
        }
      >;
    }
  >();

  const makeReq = <T>(run: () => T): IDBRequest<T> => {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
    };
    queueMicrotask(() => {
      try {
        req.result = run();
        req.onsuccess?.(new Event("success"));
      } catch (err) {
        req.error = err as DOMException;
        req.onerror?.(new Event("error"));
      }
    });
    return req as unknown as IDBRequest<T>;
  };

  const makeDbObject = (dbState: {
    stores: Map<
      string,
      { keyPath: string; records: Map<string, Record<string, unknown>>; indexes: Map<string, string>; putCount: number }
    >;
  }) => {
    const db = {
      onversionchange: null as (() => void) | null,
      onclose: null as (() => void) | null,
      objectStoreNames: {
        contains: (name: string) => dbState.stores.has(name),
      },
      createObjectStore(name: string, opts: { keyPath: string }) {
        const st = {
          keyPath: opts.keyPath,
          records: new Map<string, Record<string, unknown>>(),
          indexes: new Map<string, string>(),
          putCount: 0,
        };
        dbState.stores.set(name, st);
        return {
          createIndex(idxName: string, keyPath: string) {
            st.indexes.set(idxName, keyPath);
          },
        };
      },
      transaction(storeNames: string | string[]) {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        const tx = {
          oncomplete: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onabort: null as (() => void) | null,
          error: null as DOMException | null,
          objectStore(name: string) {
            if (!names.includes(name)) throw new Error(`Store ${name} not in transaction`);
            const st = dbState.stores.get(name)!;
            const makeCursorReq = (
              list: [string, Record<string, unknown>][],
              keyField: string | null,
              keysOnly: boolean,
            ) => {
              const req = {
                result: null as unknown,
                error: null as DOMException | null,
                onsuccess: null as ((ev: Event) => void) | null,
                onerror: null as ((ev: Event) => void) | null,
              };
              let idx = 0;
              const emit = () => {
                queueMicrotask(() => {
                  if (idx >= list.length) {
                    req.result = null;
                    req.onsuccess?.(new Event("success"));
                    return;
                  }
                  cursorRows++;
                  const [primaryKey, value] = list[idx]!;
                  req.result = {
                    primaryKey,
                    key: keyField ? value[keyField] : primaryKey,
                    ...(keysOnly ? {} : { value }),
                    delete: () => {
                      st.records.delete(primaryKey);
                    },
                    continue: () => {
                      idx++;
                      emit();
                    },
                  };
                  req.onsuccess?.(new Event("success"));
                });
              };
              emit();
              return req;
            };
            return {
              get: (key: string) => makeReq(() => st.records.get(key)),
              count: () => makeReq(() => st.records.size),
              put: (val: Record<string, unknown>) =>
                makeReq(() => {
                  st.putCount++;
                  const k = String(val[st.keyPath]);
                  st.records.set(k, val);
                  return k;
                }),
              delete: (key: string) =>
                makeReq(() => {
                  st.records.delete(key);
                }),
              clear: () =>
                makeReq(() => {
                  st.records.clear();
                }),
              openCursor: () => makeCursorReq([...st.records.entries()], null, false),
              index(idxName: string) {
                const field = st.indexes.get(idxName)!;
                const sorted = (dir?: string) => {
                  // IndexedDB excludes records with a missing index key.
                  const arr = [...st.records.entries()].filter(([, row]) => row[field] !== undefined);
                  arr.sort((a, b) => {
                    const av = a[1][field] as number | string;
                    const bv = b[1][field] as number | string;
                    const cmp = av < bv ? -1 : av > bv ? 1 : 0;
                    return dir === "prev" ? -cmp : cmp;
                  });
                  return arr;
                };
                return {
                  getAllKeys: (query: unknown) =>
                    makeReq(() => [...st.records.entries()].filter(([, v]) => v[field] === query).map(([k]) => k)),
                  openCursor: (range?: unknown, dir?: string) =>
                    makeCursorReq(
                      sorted(dir).filter(([, v]) => range == null || v[field] === range),
                      field,
                      false,
                    ),
                  openKeyCursor: (_range?: unknown, dir?: string) => makeCursorReq(sorted(dir), field, true),
                };
              },
            };
          },
        };
        setTimeout(() => tx.oncomplete?.(), 5);
        return tx;
      },
      close() {},
    };
    return db;
  };

  const indexedDB = {
    open(name: string) {
      openCalls++;
      const req = {
        result: null as unknown,
        error: null as DOMException | null,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => {
        if (failRemaining > 0) {
          failRemaining--;
          req.error = new DOMException("Transient IDB error", "UnknownError");
          req.onerror?.();
          return;
        }
        let dbState = dbs.get(name);
        const created = !dbState;
        if (!dbState) {
          dbState = { stores: new Map() };
          dbs.set(name, dbState);
        }
        req.result = makeDbObject(dbState);
        if (created) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };

  return {
    indexedDB,
    dbs,
    getOpenCalls: () => openCalls,
    getCursorRows: () => cursorRows,
  };
}

describe("SSE watchdog timeout", () => {
  it("throws SseTimeoutError when no bytes arrive within readTimeoutMs, but resets on ping comments", async () => {
    let ctrl!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
      },
    });
    const enc = new TextEncoder();
    const iter = readSse(body, undefined, { readTimeoutMs: 60 });
    // Send a ping at 25ms and a real event at 55ms -> should NOT time out
    setTimeout(() => ctrl.enqueue(enc.encode(": ping\n\n")), 25);
    setTimeout(() => ctrl.enqueue(enc.encode("event: delta\ndata: ok\n\n")), 55);
    const first = await iter.next();
    expect(first.value).toEqual({ event: "delta", data: "ok", id: null });
    // Now go silent past 60ms -> must reject with SseTimeoutError
    await expect(iter.next()).rejects.toThrow(SseTimeoutError);
  });
});

describe("ClientCacheStorage & MediaFetchScheduler", () => {
  it("isolates scopes and purges atomically without affecting other scopes", async () => {
    const cache = createClientCacheStorage({ disableIdb: true });
    const scopeA = { hostId: "h1", dataEpoch: "e1", grantId: "g1" };
    const scopeB = { hostId: "h1", dataEpoch: "e2", grantId: "g1" };
    const blobA = new Blob(["AAA"], { type: "image/png" });
    const blobB = new Blob(["BBB"], { type: "image/png" });
    await cache.putMedia(scopeA, "att1:thumb", blobA);
    await cache.putMedia(scopeB, "att1:thumb", blobB);
    expect(await (await cache.getMedia(scopeA, "att1:thumb"))?.text()).toBe("AAA");
    expect(await (await cache.getMedia(scopeB, "att1:thumb"))?.text()).toBe("BBB");
    await cache.purgeScope(scopeA);
    expect(await cache.getMedia(scopeA, "att1:thumb")).toBeNull();
    expect(await (await cache.getMedia(scopeB, "att1:thumb"))?.text()).toBe("BBB");
    cache.close();
  });

  it("persists Host trees in ramulus-tree-v1 with 24h TTL and supports sync peekConversation + sweepStaleScopes", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);

    const cache1 = createClientCacheStorage();
    const tree: CachedHostTree = {
      observedAt: Date.now(),
      grantId: "local",
      tree: {
        host: { id: "h1", dataEpoch: "ep1", name: "Mac", kind: "local", status: "online", version: "1.0.0" },
        executors: [],
        projects: [{ id: "p1", name: "Proj", personal: false, createdAt: 1 }],
        workspaces: [],
        agents: [],
      },
    };
    await cache1.putTree("tree:local", tree);
    expect(cache1.peekTree("tree:local")).toEqual(tree);

    const scopeKeep = { hostId: "h1", dataEpoch: "ep1", grantId: "local" };
    const scopeStale = { hostId: "h1", dataEpoch: "ep-old", grantId: "local" };
    await cache1.putConversation(scopeKeep, {
      agentId: "a1",
      turns: [],
      items: [],
      hasMore: false,
      oldestTurnIndex: null,
      seq: 7,
    });
    await cache1.putConversation(scopeStale, {
      agentId: "a2",
      turns: [],
      items: [],
      hasMore: false,
      oldestTurnIndex: null,
      seq: 2,
    });
    // Synchronous peekConversation returns immediately without a microtask.
    expect(cache1.peekConversation(scopeKeep, "a1")?.seq).toBe(7);

    // Cold second instance hydrates tree and kept conversation from IDB.
    const cache2 = createClientCacheStorage();
    expect(await cache2.getTree("tree:local")).toEqual(tree);
    expect((await cache2.getConversation(scopeKeep, "a1"))?.seq).toBe(7);

    // Sweep removes stale scopes while keeping active scopes intact.
    await cache2.sweepStaleScopes(new Set([cacheScopeKey(scopeKeep)]));
    expect(await cache2.getConversation(scopeStale, "a2")).toBeNull();
    expect((await cache2.getConversation(scopeKeep, "a1"))?.seq).toBe(7);

    // Expired tree (>24h old) is evicted on read.
    await cache2.putTree("tree:expired", { ...tree, observedAt: Date.now() - 25 * 60 * 60_000 });
    expect(await cache2.getTree("tree:expired")).toBeNull();

    cache1.close();
    cache2.close();
  });

  it("splits media meta/blobs in ramulus-media-v2 so getMedia touches meta only and never rewrites blobs", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);

    const scope = { hostId: "h1", dataEpoch: "ep1", grantId: "local" };
    const cache1 = createClientCacheStorage();
    await cache1.putMedia(scope, "img1", new Blob(["hello-blob"], { type: "image/png" }));

    const mediaDb = fake.dbs.get("ramulus-media-v2")!;
    const metaStore = mediaDb.stores.get("meta")!;
    const blobsStore = mediaDb.stores.get("blobs")!;
    expect(metaStore.putCount).toBe(2);
    expect(metaStore.records.get("total")?.total).toBe(10);
    expect(blobsStore.putCount).toBe(1);

    // Age meta.lastAccess by >60s so a cold read triggers a lazy LRU touch.
    const fullKey = `${cacheScopeKey(scope)}|img1`;
    const metaRow = metaStore.records.get(fullKey)!;
    metaRow.lastAccess = Date.now() - 120_000;

    // Cold cache instance reads from IDB -> must touch ONLY "meta", NEVER rewrite "blobs"!
    const cache2 = createClientCacheStorage();
    const got = await cache2.getMedia(scope, "img1");
    expect(await got?.text()).toBe("hello-blob");
    await new Promise((r) => setTimeout(r, 15));

    expect(metaStore.putCount).toBe(3);
    expect(blobsStore.putCount).toBe(1);

    cache1.close();
    cache2.close();
  });

  it("persists media etag/cachedAt via getMediaRecord and updates meta-only via touchMedia on 304", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);

    const scope = { hostId: "h1", dataEpoch: "ep1", grantId: "local" };
    const cache1 = createClientCacheStorage();
    await cache1.putMedia(scope, "gh-avatar:ramulus-ai", new Blob(["png-v1"], { type: "image/png" }), {
      etag: '"gh-ramulus-ai-v1"',
    });

    const mediaDb = fake.dbs.get("ramulus-media-v2")!;
    const metaStore = mediaDb.stores.get("meta")!;
    const blobsStore = mediaDb.stores.get("blobs")!;
    expect(blobsStore.putCount).toBe(1);

    const fullKey = `${cacheScopeKey(scope)}|gh-avatar:ramulus-ai`;
    const agedAt = Date.now() - 30 * 60_000;
    metaStore.records.get(fullKey)!.cachedAt = agedAt;

    const cache2 = createClientCacheStorage();
    const rec1 = await cache2.getMediaRecord?.(scope, "gh-avatar:ramulus-ai");
    expect(await rec1?.blob.text()).toBe("png-v1");
    expect(rec1?.cachedAt).toBe(agedAt);
    expect(rec1?.etag).toBe('"gh-ramulus-ai-v1"');

    await cache2.touchMedia?.(scope, "gh-avatar:ramulus-ai", { etag: '"gh-ramulus-ai-v1"' });
    const rec2 = await cache2.getMediaRecord?.(scope, "gh-avatar:ramulus-ai");
    expect(rec2?.cachedAt).toBeGreaterThan(agedAt);
    expect(rec2?.etag).toBe('"gh-ramulus-ai-v1"');
    // touchMedia updates only "meta" and never rewrites "blobs".
    expect(blobsStore.putCount).toBe(1);

    cache1.close();
    cache2.close();
  });

  it("recovers from transient openIdb() errors instead of permanently disabling IDB", async () => {
    const fake = createFakeIndexedDb({ failFirstOpens: 1 });
    vi.stubGlobal("indexedDB", fake.indexedDB);

    const cache = createClientCacheStorage();
    const tree: CachedHostTree = {
      observedAt: Date.now(),
      grantId: "local",
      tree: {
        host: { id: "h1", dataEpoch: "ep1", name: "Mac", kind: "local", status: "online", version: "1.0.0" },
        executors: [],
        projects: [],
        workspaces: [],
        agents: [],
      },
    };

    // First open fails transiently -> returns null without poisoning future opens.
    expect(await cache.getTree("tree:retry")).toBeNull();
    expect(fake.getOpenCalls()).toBe(1);

    // Second operation retries indexedDB.open() and persists to IDB!
    expect(await cache.putTree("tree:retry", tree)).toBe(true);
    expect(fake.getOpenCalls()).toBe(2);
    expect(fake.dbs.get("ramulus-tree-v1")?.stores.get("trees")?.records.has("tree:retry")).toBe(true);
    cache.close();
  });

  it("enforces priority ordering and constrained concurrency=2 with abort support", async () => {
    const cache = createClientCacheStorage({ disableIdb: true });
    const scheduler = new MediaFetchScheduler(cache, { constrained: true });
    const scope = { hostId: "h1", dataEpoch: "e1", grantId: null };
    const started: string[] = [];
    const resolvers = new Map<string, () => void>();
    const makeFetcher = (name: string) => (signal: AbortSignal) =>
      new Promise<Blob>((resolve, reject) => {
        started.push(name);
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        resolvers.set(name, () => resolve(new Blob([name])));
      });

    // Start 2 slow P1 tasks filling concurrency=2
    const p1a = scheduler.load({ scope, key: "a", priority: 1, fetcher: makeFetcher("a") });
    const p1b = scheduler.load({ scope, key: "b", priority: 1, fetcher: makeFetcher("b") });
    // Queue P2 then P0 -> P0 must leapfrog P2 when a slot frees!
    const acCancel = new AbortController();
    const p2 = scheduler.load({ scope, key: "p2", priority: 2, fetcher: makeFetcher("p2"), signal: acCancel.signal });
    const p0 = scheduler.load({ scope, key: "p0", priority: 0, fetcher: makeFetcher("p0") });
    await new Promise((r) => setTimeout(r, 5));
    expect(started).toEqual(["a", "b"]);

    // Cancel P2 before it even starts
    acCancel.abort();
    await expect(p2).rejects.toThrow();

    // Finish 'a' -> 'p0' should run immediately, 'p2' never runs
    resolvers.get("a")?.();
    await p1a;
    await new Promise((r) => setTimeout(r, 5));
    expect(started).toEqual(["a", "b", "p0"]);
    resolvers.get("b")?.();
    resolvers.get("p0")?.();
    await Promise.all([p1b, p0]);
    cache.close();
  });
});

describe("HostStore per-conversation isolation & SWR cache", () => {
  it("isolates streaming deltas from treeListeners and other conversations", async () => {
    const turn: Turn = {
      id: "t1",
      agentId: "a1",
      index: 1,
      status: "running",
      startedAt: 1,
      endedAt: null,
      message: null,
    };
    const msg: Item = {
      id: "i1",
      agentId: "a1",
      turnId: "t1",
      order: 1,
      createdAt: 1,
      kind: "agent_message",
      text: "Hi",
      streaming: true,
    };
    const snap: Snapshot = {
      seq: 5,
      host: { id: "h1", dataEpoch: "ep1", name: "Host", kind: "local", status: "online", version: "0.0.1" },
      executors: [],
      projects: [],
      workspaces: [],
      agents: [],
      library: [],
    };
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();
    const client = createHostClient({
      baseUrl: "http://host.test",
      token: "tok",
      fetch: async (input) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname === "/api/snapshot") return Response.json(snap);
        if (url.pathname === "/api/events/focus") return Response.json({ ok: true });
        if (url.pathname === "/api/agents/a1/conversation") {
          return Response.json({
            agentId: "a1",
            turns: [turn],
            items: [msg],
            hasMore: false,
            oldestTurnIndex: 1,
            seq: 5,
          });
        }
        if (url.pathname === "/api/events") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                sseCtrl = c;
              },
            }),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    const cache = createClientCacheStorage({ disableIdb: true });
    const store = createHostStore(client, { cache });
    store.start();
    await new Promise<void>((resolve) => {
      const off = store.subscribe(() => {
        if (store.getState().connection === "live") {
          off();
          resolve();
        }
      });
    });
    await store.loadConversation("a1");

    let treeHits = 0;
    let a1Hits = 0;
    let a2Hits = 0;
    const offTree = store.subscribeTree!(() => treeHits++);
    const offA1 = store.subscribeConversation!("a1", () => a1Hits++);
    const offA2 = store.subscribeConversation!("a2", () => a2Hits++);

    const batch: StreamDelta[] = [
      { type: "item.delta", agentId: "a1", itemId: "i1", field: "text", offset: 2, delta: " there" },
      { type: "item.delta", agentId: "a1", itemId: "i1", field: "text", offset: 8, delta: "!" },
    ];
    sseCtrl.enqueue(enc.encode(`event: deltas\ndata: ${JSON.stringify({ type: "item.deltas", deltas: batch })}\n\n`));
    await vi.waitFor(() => expect(store.getConversation!("a1")?.items[0]).toMatchObject({ text: "Hi there!" }));

    expect(a1Hits).toBe(1);
    expect(a2Hits).toBe(0);
    expect(treeHits).toBe(0);

    offTree();
    offA1();
    offA2();
    store.stop();
    cache.close();
  });
});

describe("detectStreamProfile RTT & hysteresis", () => {
  it("adapts based on observed HTTP RTT with hysteresis when navigator.connection is absent", () => {
    vi.stubGlobal("navigator", {});
    expect(detectStreamProfile("relay")).toBe("constrained");
    expect(detectStreamProfile("relay", 20, "constrained")).toBe("lan");
    expect(detectStreamProfile("relay", 180, "constrained")).toBe("constrained");
    expect(detectStreamProfile("relay", 280)).toBe("constrained");
    expect(detectStreamProfile("lan", 10)).toBe("lan");
    expect(detectStreamProfile("tailscale", 280)).toBe("constrained");
    // Hysteresis: stays constrained between 120ms and 250ms when previously constrained.
    expect(detectStreamProfile("tailscale", 180, "constrained")).toBe("constrained");
    expect(detectStreamProfile("tailscale", 120, "constrained")).toBe("constrained");
    // Recovers to lan once RTT drops strictly below 120ms.
    expect(detectStreamProfile("tailscale", 110, "constrained")).toBe("lan");
    expect(detectStreamProfile(null, 300)).toBe("constrained");
    expect(detectStreamProfile(null, 80, "constrained")).toBe("local");
  });

  it("ignores WAN navigator.connection hints on loopback hosts while still respecting real high RTT", () => {
    vi.stubGlobal("navigator", { connection: { effectiveType: "3g", saveData: false } });
    try {
      // Non-loopback routes still respect navigator.connection.
      expect(detectStreamProfile("lan", 10)).toBe("constrained");
      expect(detectStreamProfile("relay", 10)).toBe("constrained");
      expect(detectStreamProfile(null, 2)).toBe("constrained");
      // Loopback stays local despite Chromium reporting effectiveType="3g", unless real RTT degrades.
      expect(detectStreamProfile(null, 2, null, { loopback: true })).toBe("local");
      expect(detectStreamProfile(null, 300, null, { loopback: true })).toBe("constrained");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("classifies Tailscale Serve, CGNAT 100.64/10, LAN, loopback, and synthetic URLs accurately", () => {
    expect(inferDirectRouteKind("https://my-mac.tail1234.ts.net:8443")).toBe("tailscale");
    expect(inferDirectRouteKind("http://100.64.0.10:4317")).toBe("tailscale");
    expect(inferDirectRouteKind("http://192.168.1.42:4317")).toBe("lan");
    expect(inferDirectRouteKind("https://demo.trycloudflare.com")).toBe("lan");
    expect(inferDirectRouteKind("http://127.0.0.1:4317")).toBeNull();
    expect(inferDirectRouteKind("http://localhost:4317")).toBeNull();
    expect(inferDirectRouteKind("http://[::1]:4317")).toBeNull();
    expect(inferDirectRouteKind("http://host")).toBeNull();

    // Same-origin empty URL inspects globalThis.location.origin.
    vi.stubGlobal("location", { origin: "https://mac.tail99.ts.net:8443" });
    try {
      expect(inferDirectRouteKind("")).toBe("tailscale");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Knowledge offline cache scoping & purge", () => {
  it("stores and retrieves Spec documents per (hostId, dataEpoch, grantId) and purges atomically", async () => {
    const cache = createClientCacheStorage({ disableIdb: true });
    const scopeA = { hostId: "h-1", dataEpoch: "ep-1", grantId: "g-1" };
    const scopeB = { hostId: "h-1", dataEpoch: "ep-2", grantId: "g-1" };
    await cache.putKnowledge!(scopeA, "spec:doc:s1:overview.md", { title: "Overview", content: "# Hello" });
    await cache.putKnowledge!(scopeB, "spec:doc:s1:overview.md", { title: "Overview v2", content: "# V2" });

    expect(cache.peekKnowledge!<{ title: string }>(scopeA, "spec:doc:s1:overview.md")?.title).toBe("Overview");
    expect((await cache.getKnowledge!<{ title: string }>(scopeB, "spec:doc:s1:overview.md"))?.title).toBe(
      "Overview v2",
    );

    await cache.purgeScope(scopeA);
    expect(cache.peekKnowledge!(scopeA, "spec:doc:s1:overview.md")).toBeNull();
    expect(cache.peekKnowledge!<{ title: string }>(scopeB, "spec:doc:s1:overview.md")?.title).toBe("Overview v2");
    cache.close();
  });
});

it("delivers downloaded media while its cache transaction is pending", async () => {
  const cache = createClientCacheStorage({ disableIdb: true });
  const scope = { hostId: "host", grantId: "grant", dataEpoch: "epoch" };
  let finish!: () => void;
  const write = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const put = vi.spyOn(cache, "putMedia").mockReturnValue(write);
  try {
    const blob = new Blob(["test"]);
    const scheduler = new MediaFetchScheduler(cache);
    const result = scheduler.load({ scope, key: "image", priority: 0, fetcher: async () => blob });
    expect(await result).toBe(blob);
    expect(put).toHaveBeenCalledOnce();
  } finally {
    finish();
    cache.close();
  }
});

it("accounts for media replacement and eviction across reopened cache instances", async () => {
  const fake = createFakeIndexedDb();
  vi.stubGlobal("indexedDB", fake.indexedDB);
  vi.stubGlobal("navigator", { storage: { estimate: async () => ({ quota: 20, usage: 0 }) } });
  const scope = { hostId: "h", grantId: "g", dataEpoch: "e" };
  const cache = createClientCacheStorage();
  const second = createClientCacheStorage();
  try {
    await cache.putMedia(scope, "a", new Blob(["123456"]));
    await second.putMedia(scope, "a", new Blob(["1234"]));
    await cache.putMedia(scope, "b", new Blob(["12345"]));
    await second.putMedia(scope, "c", new Blob(["123"]));
    const stores = fake.dbs.get("ramulus-media-v2")?.stores;
    expect(stores?.get("meta")?.records.get("total")?.total).toBe(8);
    expect(stores?.get("blobs")?.records.size).toBe(2);
    const keep = { ...scope, hostId: "other" };
    await second.putMedia(keep, "keep", new Blob(["x"]));
    await cache.purgeScope(scope);
    expect(stores?.get("meta")?.records.get("total")?.total).toBe(1);
    await cache.sweepStaleScopes(new Set());
    expect(stores?.get("meta")?.records.get("total")?.total).toBe(0);
    await second.putMedia(scope, "d", new Blob(["12"]));
    expect(stores?.get("meta")?.records.get("total")?.total).toBe(2);
  } finally {
    cache.close();
    second.close();
  }
});

it("avoids scanning existing media rows on every under-budget insert", async () => {
  const fake = createFakeIndexedDb();
  vi.stubGlobal("indexedDB", fake.indexedDB);
  const scope = { hostId: "h", grantId: "g", dataEpoch: "e" };
  const cache = createClientCacheStorage();
  try {
    for (let i = 0; i < 40; i++) await cache.putMedia(scope, String(i), new Blob(["x"]));
    expect(fake.dbs.get("ramulus-media-v2")?.stores?.get("meta")?.records.get("total")?.total).toBe(40);
    expect(fake.getCursorRows()).toBe(0);
  } finally {
    cache.close();
  }
});

it("bounds large single-turn tails by bytes on write and hydration without deleting history", async () => {
  const fake = createFakeIndexedDb();
  vi.stubGlobal("indexedDB", fake.indexedDB);
  const scope = { hostId: "host", grantId: "grant", dataEpoch: "epoch" };
  const cache = createClientCacheStorage();
  const clock = vi.spyOn(Date, "now");
  const start = Date.now();
  try {
    for (const [index, agentId] of ["one", "two", "three"].entries()) {
      clock.mockReturnValue(start + index);
      if (agentId === "three") {
        expect(cache.peekConversation(scope, "one")?.seq).toBe(1);
      }
      await cache.putConversation(scope, {
        agentId,
        turns: [{ id: "turn", agentId, index: 1, status: "completed", startedAt: 1, endedAt: 2, message: null }],
        items: [
          {
            id: "msg",
            agentId,
            turnId: "turn",
            order: 1,
            createdAt: 1,
            kind: "agent_message",
            text: agentId[0]!.repeat(1_500_000),
            streaming: false,
          },
        ],
        hasMore: false,
        oldestTurnIndex: 1,
        seq: index + 1,
      });
    }
    expect(cache.peekConversation(scope, "two")).toBeNull();
    expect(cache.peekConversation(scope, "three")?.seq).toBe(3);
    clock.mockReturnValue(start + 3);
    expect((await cache.getConversation(scope, "two"))?.seq).toBe(2);
    expect(cache.peekConversation(scope, "one")).toBeNull();
    expect(cache.peekConversation(scope, "two")?.items).toHaveLength(1);
    expect(cache.peekConversation({ ...scope, grantId: "other" }, "two")).toBeNull();
  } finally {
    cache.close();
  }
});

it("hydrates _v:2 cached conversations via fast path and self-heals corrupt rows via Zod fallback", async () => {
  const fake = createFakeIndexedDb();
  vi.stubGlobal("indexedDB", fake.indexedDB);
  const scope = { hostId: "h-v2", grantId: "g", dataEpoch: "e" };
  const cache = createClientCacheStorage();
  try {
    const t1: Turn = {
      id: "t1",
      agentId: "a1",
      index: 1,
      status: "completed",
      startedAt: 1,
      endedAt: 2,
      message: null,
    };
    const i1: Item = {
      id: "i1",
      agentId: "a1",
      turnId: "t1",
      order: 1,
      createdAt: 1,
      kind: "agent_message",
      text: "ok",
      streaming: false,
    };
    await cache.putConversation(scope, {
      agentId: "a1",
      turns: [t1],
      items: [i1],
      hasMore: false,
      oldestTurnIndex: 1,
      seq: 7,
    });
    const storedRow = fake.dbs.get("ramulus-conv-v1")?.stores?.get("conversations")?.records.values().next().value;
    expect(storedRow?._v).toBe(2);

    // Fresh cache instance reads straight from IndexedDB using the _v:2 fast path.
    const reader = createClientCacheStorage();
    try {
      const hydrated = await reader.getConversation(scope, "a1");
      expect(hydrated?.seq).toBe(7);
      expect(hydrated?.items[0]?.id).toBe("i1");

      // Corrupt the stored row -> reader falls back to Zod validation and self-heals (deletes corrupt row).
      if (storedRow) {
        storedRow._v = 1;
        storedRow.turns = "not-an-array";
      }
      const reader2 = createClientCacheStorage();
      try {
        expect(await reader2.getConversation(scope, "a1")).toBeNull();
      } finally {
        reader2.close();
      }
    } finally {
      reader.close();
    }
  } finally {
    cache.close();
  }
});

it("persists and restores compact Snapshot + ETag alongside CachedHostTree in ramulus-tree-v1", async () => {
  const fake = createFakeIndexedDb();
  vi.stubGlobal("indexedDB", fake.indexedDB);
  const cache = createClientCacheStorage();
  try {
    const host = {
      id: "h-snap",
      name: "Host Snap",
      kind: "local" as const,
      status: "online" as const,
      version: "1.0.0",
      dataEpoch: "ep-1",
    };
    const tree = {
      observedAt: Date.now(),
      grantId: "local",
      tree: { host, executors: [], projects: [], workspaces: [], agents: [] },
    };
    const snapshot = {
      seq: 42,
      host,
      executors: [],
      projects: [],
      workspaces: [],
      agents: [],
      library: [],
    };
    const saved = await cache.putTree("tree:test", tree, {
      snapshot,
      etag: 'W/"abc123"',
      snapshotPath: "/api/snapshot?compact=1&archivedLimit=30",
    });
    expect(saved).toBe(true);

    const reader = createClientCacheStorage();
    try {
      const rec = await reader.getTreeRecord?.("tree:test");
      expect(rec?.etag).toBe('W/"abc123"');
      expect(rec?.snapshotPath).toBe("/api/snapshot?compact=1&archivedLimit=30");
      expect(rec?.snapshot?.seq).toBe(42);
      expect((await reader.getTree("tree:test"))?.tree.host.id).toBe("h-snap");
      const record = fake.dbs.get("ramulus-tree-v1")?.stores.get("trees")?.records.get("tree:test");
      if (!record) throw new Error("Missing test snapshot");
      record.snapshot = { ...snapshot, syncedDrafts: [{ text: "old" }] };
      const upgraded = createClientCacheStorage();
      try {
        const cleaned = await upgraded.getTreeRecord?.("tree:test");
        expect(cleaned?.tree.tree.host.id).toBe("h-snap");
        expect(cleaned?.snapshot).toBeUndefined();
        expect(cleaned?.etag).toBeUndefined();
        await vi.waitFor(() =>
          expect(
            fake.dbs.get("ramulus-tree-v1")?.stores.get("trees")?.records.get("tree:test")?.snapshot,
          ).toBeUndefined(),
        );
      } finally {
        upgraded.close();
      }
      const persisted = fake.dbs.get("ramulus-tree-v1")?.stores.get("trees")?.records.get("tree:test");
      if (!persisted) throw new Error("Missing cached tree");
      persisted.snapshot = { seq: 42, host };
      persisted.etag = 'W/"abc123"';
      const reopened = createClientCacheStorage();
      try {
        const incomplete = await reopened.getTreeRecord?.("tree:test");
        expect(incomplete?.tree.tree.host.id).toBe("h-snap");
        expect(incomplete?.snapshot).toBeUndefined();
        expect(incomplete?.etag).toBeUndefined();
      } finally {
        reopened.close();
      }
    } finally {
      reader.close();
    }
  } finally {
    cache.close();
  }
});
