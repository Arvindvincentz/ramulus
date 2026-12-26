import type {
  CompanionCapabilityStatus,
  CompanionDelegation,
  CompanionInstanceConfig,
  CompanionMatter,
  CompanionMemoryOverview,
  CompanionMemoryRun,
  CompanionMemoryTopicFile,
  CompanionNotificationDelivery,
  CompanionPublicMessage,
  CompanionStreamPhase,
  CompanionSummary,
  CompanionTriggerRule,
  CompanionTriggerRun,
  CompanionTurn,
  CompanionWorkerSession,
  HostCapacitySnapshot,
  HostCompanionDefaults,
  HostEvent,
  Receipt,
  RemoteHostBinding,
  Snapshot,
} from "@ramulus/core";
import {
  createDefaultCompanionInstanceConfig,
  createDefaultHostCompanionDefaults,
  hostProofPayload,
  toCompanionSummary,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHostClient,
  createSilentReconnectGraceTracker,
  HostRequestError,
  isCursorExpiredError,
  SILENT_RECONNECT_GRACE_MS,
} from "./host-client.ts";
import { createHostDirectoryStore } from "./host-directory.ts";
import {
  type CompanionCacheBroadcastEvent,
  type CompanionOutboxItem,
  cacheScopeKey,
  createClientCacheStorage,
  MediaFetchScheduler,
  reconcileCompanionOutboxItem,
} from "./local-cache.ts";
import { createHostStore } from "./store.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── Shared Fake IndexedDB & BroadcastChannel Helpers ──────────────────────────

function createFakeIndexedDb() {
  const dbs = new Map<
    string,
    {
      stores: Map<
        string,
        {
          keyPath: string;
          records: Map<string, Record<string, unknown>>;
          indexes: Map<string, string>;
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
      { keyPath: string; records: Map<string, Record<string, unknown>>; indexes: Map<string, string> }
    >;
  }) => ({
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
            put: (val: Record<string, unknown>) =>
              makeReq(() => {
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
                const arr = [...st.records.entries()];
                arr.sort((a, b) => {
                  const av = a[1][field] as number | string;
                  const bv = b[1][field] as number | string;
                  const cmp = av < bv ? -1 : av > bv ? 1 : 0;
                  return dir === "prev" ? -cmp : cmp;
                });
                return arr;
              };
              return {
                getAll: (query: unknown) =>
                  makeReq(() => [...st.records.values()].filter((value) => value[field] === query)),
                getAllKeys: (query: unknown) =>
                  makeReq(() => [...st.records.entries()].filter(([, v]) => v[field] === query).map(([k]) => k)),
                openCursor: (_range?: unknown, dir?: string) => makeCursorReq(sorted(dir), field, false),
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
  });

  const indexedDB = {
    open(name: string) {
      const req = {
        result: null as unknown,
        error: null as DOMException | null,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => {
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

  return { indexedDB, dbs };
}

function installFakeBroadcastChannel() {
  const channels = new Map<string, Set<FakeBroadcastChannel>>();
  class FakeBroadcastChannel {
    readonly name: string;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    constructor(name: string) {
      this.name = name;
      let set = channels.get(name);
      if (!set) {
        set = new Set();
        channels.set(name, set);
      }
      set.add(this);
    }
    postMessage(data: unknown) {
      const set = channels.get(this.name);
      if (!set) return;
      for (const peer of set) {
        if (peer === this) continue;
        peer.onmessage?.({ data: structuredClone(data) });
      }
    }
    close() {
      channels.get(this.name)?.delete(this);
    }
  }
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
}

// ── Fixture Factories ─────────────────────────────────────────────────────────

function makeCompanionConfig(
  hostId: string,
  companionId: string,
  opts?: { dataEpoch?: string; isPrimary?: boolean },
): CompanionInstanceConfig {
  return createDefaultCompanionInstanceConfig({
    companionId,
    hostId,
    dataEpoch: opts?.dataEpoch ?? "ep-1",
    workspacePath: `/tmp/${companionId}`,
    slug: companionId,
    isPrimary: opts?.isPrimary ?? true,
    now: 1_000,
  });
}

function makeCompanionSummary(
  hostId: string,
  companionId: string,
  opts?: { dataEpoch?: string; isPrimary?: boolean; name?: string },
): CompanionSummary {
  const cfg = makeCompanionConfig(hostId, companionId, opts);
  if (opts?.name) cfg.persona.name = opts.name;
  return toCompanionSummary(cfg);
}

function makeCompanionMessage(
  companionId: string,
  hostId: string,
  seq: number,
  opts?: Partial<CompanionPublicMessage>,
): CompanionPublicMessage {
  return {
    messageId: `pm-${companionId}-${seq}`,
    seq,
    companionId,
    hostId,
    turnId: `pt-${seq}`,
    role: seq % 2 === 1 ? "user" : "companion",
    intent: seq % 2 === 1 ? null : "answer",
    mood: null,
    text: `message ${seq}`,
    sourceKind: "chat",
    sourceLabel: null,
    matterId: null,
    urgency: "normal",
    choices: [],
    refs: [],
    artifacts: [],
    execSummary: null,
    clientCommandId: null,
    createdAt: 1_000 + seq,
    ...opts,
  };
}

function makeCompanionMatter(
  companionId: string,
  matterId: string,
  status: CompanionMatter["status"] = "active",
): CompanionMatter {
  return {
    matterId,
    companionId,
    slug: `slug-${matterId}`,
    title: `Matter ${matterId}`,
    status,
    coordinationId: null,
    linkedWorkerIds: [],
    linkedAgentRefs: [],
    linkedDelegationIds: [],
    fileRelPath: `matters/slug-${matterId}/MATTER.md`,
    createdAt: 1_000,
    updatedAt: 2_000,
  };
}

function makeCapacity(hostId: string, hostUsed: number, hostLimit: number): HostCapacitySnapshot {
  return {
    hostId,
    observedAt: 1_000,
    slots: { hostUsed, hostLimit, queueUsed: 0, queueLimit: 8 },
    executors: [],
    platform: { os: "darwin", arch: "arm64", tags: [] },
  };
}

function makeSnapshot(
  hostId: string,
  opts?: { dataEpoch?: string; companions?: CompanionSummary[]; companionDefaults?: HostCompanionDefaults },
): Snapshot {
  const dataEpoch = opts?.dataEpoch ?? "ep-1";
  const companions = opts?.companions ?? [makeCompanionSummary(hostId, `companion-${hostId}`, { dataEpoch })];
  return {
    seq: 10,
    host: { id: hostId, dataEpoch, name: `Host ${hostId}`, kind: "local", status: "online", version: "1.0.0" },
    executors: [],
    projects: [],
    workspaces: [],
    agents: [],
    library: [],
    companions,
    primaryCompanionId: companions[0]?.companionId ?? null,
    companionDefaults: opts?.companionDefaults ?? {
      ...createDefaultHostCompanionDefaults(hostId, 1_000),
      allowCrossHostDelegation: true,
    },
  };
}

function b64u(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function sha256Fake(tag: string): string {
  return tag
    .padEnd(64, "a")
    .slice(0, 64)
    .replace(/[^a-f0-9]/g, "b");
}

// ── 1. ramulus-companion-v1 IndexedDB Cache & BroadcastChannel ──────────────────────

describe("ramulus-companion-v1 IndexedDB cache, scoping, BroadcastChannel, and sweeping", () => {
  it("persists scoped summaries, 100-message cap, active matters, hot memory, drafts, outbox, and syncs via BroadcastChannel", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    installFakeBroadcastChannel();

    const scopeA = { hostId: "h-a", dataEpoch: "ep-1", grantId: "g-1" };
    const scopeB = { hostId: "h-a", dataEpoch: "ep-2", grantId: "g-1" };
    const scopeC = { hostId: "h-c", dataEpoch: "ep-1", grantId: "g-9" };

    const cache1 = createClientCacheStorage();
    const cache2 = createClientCacheStorage();
    const receivedSyncEvents: CompanionCacheBroadcastEvent[] = [];
    const off = cache2.onCompanionCacheUpdated!((ev) => receivedSyncEvents.push(ev));

    const summaryA = makeCompanionSummary("h-a", "companion-1");
    await cache1.putCompanionSummaries!(scopeA, {
      companions: [summaryA],
      primaryCompanionId: "companion-1",
      companionDefaults: null,
    });

    // Write 125 messages -> IDB & cache persist only latest 100 ordered ascending
    const msgs125 = Array.from({ length: 125 }, (_, i) => makeCompanionMessage("companion-1", "h-a", i + 1));
    await cache1.putCompanionMessages!(scopeA, {
      companionId: "companion-1",
      messages: msgs125,
      hasMore: true,
      oldestSeq: 1,
      newestSeq: 125,
    });

    // Write active + resolved + archived matters -> active filter keeps only active & blocked
    const activeMatter = makeCompanionMatter("companion-1", "mat-1", "active");
    const blockedMatter = makeCompanionMatter("companion-1", "mat-2", "blocked");
    const resolvedMatter = makeCompanionMatter("companion-1", "mat-3", "resolved");
    await cache1.putCompanionMatters!(scopeA, "companion-1", [activeMatter, blockedMatter, resolvedMatter]);

    // Write hot memory, local draft, and outbox item
    const memFile: CompanionMemoryTopicFile = {
      relPath: "MEMORY.md",
      tier: "hot",
      topic: "core",
      title: "Memory",
      summary: "Prefers concise summaries.",
      sizeBytes: 28,
      updated: "2026-12-03",
      pinned: true,
      expires: null,
      accessCount: 3,
      lastAccessedAt: 200,
      secretWarning: null,
    };
    await cache1.putCompanionHotMemory!(scopeA, {
      companionId: "companion-1",
      markdown: "- Prefers concise summaries.\n",
      overview: {
        companionId: "companion-1",
        hotPath: "MEMORY.md",
        hotBytes: 28,
        hotLimitBytes: 4096,
        hotContent: "- Prefers concise summaries.\n",
        hotSecretWarning: null,
        memoryRevision: "sha256:abc",
        files: [memFile],
        recentRuns: [],
        pendingConflicts: [],
      },
      updatedAt: 200,
    });
    await cache1.putCompanionDraft!(scopeA, {
      companionId: "companion-1",
      text: "draft text",
      matterId: "mat-1",
      mode: "queue",
      updatedAt: 500,
    });
    const outboxItem: CompanionOutboxItem = {
      commandId: "cmd-offline-1",
      companionId: "companion-1",
      commandType: "companion.send",
      payload: { companionId: "companion-1", text: "queued offline message", mode: "queue" },
      status: "queued_offline",
      createdAt: 600,
      updatedAt: 600,
      attemptCount: 0,
      errorCode: null,
      errorMessage: null,
      receipt: null,
      reconciledAt: null,
      canExplicitRetry: false,
    };
    await cache1.putCompanionOutboxItem!(scopeA, outboxItem);

    // Write scopeB & scopeC records to verify isolation & sweeping
    await cache1.putCompanionSummaries!(scopeB, {
      companions: [makeCompanionSummary("h-a", "companion-b", { dataEpoch: "ep-2" })],
      primaryCompanionId: "companion-b",
      companionDefaults: null,
    });
    await cache1.putCompanionSummaries!(scopeC, {
      companions: [makeCompanionSummary("h-c", "companion-c", { dataEpoch: "ep-1" })],
      primaryCompanionId: "companion-c",
      companionDefaults: null,
    });

    // BroadcastChannel updated cache2 in-memory views
    expect(receivedSyncEvents.some((e) => e.kind === "draft" && e.companionId === "companion-1")).toBe(true);
    expect(receivedSyncEvents.some((e) => e.kind === "outbox" && e.commandId === "cmd-offline-1")).toBe(true);
    expect(cache2.peekCompanionDraft!(scopeA, "companion-1")?.text).toBe("draft text");

    // Cold reload from a fresh ClientCacheStorage instance sharing the same fake IndexedDB
    const coldCache = createClientCacheStorage();
    expect(fake.dbs.has("ramulus-companion-v1")).toBe(true);

    expect((await coldCache.getCompanionSummaries!(scopeA))?.companions).toEqual([summaryA]);
    expect((await coldCache.getCompanionSummaries!(scopeB))?.companions).toHaveLength(1);
    expect(
      await coldCache.getCompanionSummaries!({ hostId: "h-a", dataEpoch: "ep-1", grantId: "other-grant" }),
    ).toBeNull();

    const cachedMsgs = await coldCache.getCompanionMessages!(scopeA, "companion-1");
    expect(cachedMsgs?.messages).toHaveLength(100);
    expect(cachedMsgs!.messages[0]!.seq).toBe(26);
    expect(cachedMsgs!.messages[99]!.seq).toBe(125);

    const cachedMatters = await coldCache.getCompanionMatters!(scopeA, "companion-1");
    expect(cachedMatters?.matters.map((m) => m.matterId)).toEqual(["mat-1", "mat-2"]);

    const cachedMem = await coldCache.getCompanionHotMemory!(scopeA, "companion-1");
    expect(cachedMem?.overview?.files).toEqual([memFile]);
    expect(cachedMem?.markdown).toContain("Prefers concise summaries.");

    expect(await coldCache.getCompanionDraft!(scopeA, "companion-1")).toMatchObject({
      text: "draft text",
      matterId: "mat-1",
    });
    expect(await coldCache.getCompanionOutbox!(scopeA, "companion-1")).toEqual([outboxItem]);

    // purgeScope removes only scopeB while preserving scopeA & scopeC
    await coldCache.purgeScope(scopeB);
    expect(await coldCache.getCompanionSummaries!(scopeB)).toBeNull();
    expect((await coldCache.getCompanionSummaries!(scopeA))?.companions).toEqual([summaryA]);
    expect((await coldCache.getCompanionSummaries!(scopeC))?.companions).toHaveLength(1);

    // sweepStaleScopes keeps only scopeA, evicts scopeC
    await coldCache.sweepStaleScopes(new Set([cacheScopeKey(scopeA)]));
    expect((await coldCache.getCompanionSummaries!(scopeA))?.companions).toEqual([summaryA]);
    expect(await coldCache.getCompanionSummaries!(scopeC)).toBeNull();

    // purgeAll clears everything
    await coldCache.purgeAll();
    expect(await coldCache.getCompanionSummaries!(scopeA)).toBeNull();
    expect(await coldCache.getCompanionMessages!(scopeA, "companion-1")).toBeNull();
    expect(await coldCache.getCompanionDraft!(scopeA, "companion-1")).toBeNull();
    expect(await coldCache.getCompanionOutbox!(scopeA, "companion-1")).toEqual([]);

    off();
    cache1.close();
    cache2.close();
    coldCache.close();
  });
});

// ── 2. Outbox Unconfirmed Reconciliation & Explicit Retry Guard ───────────────

describe("Companion Outbox offline queue and unconfirmed receipt reconciliation", () => {
  it("reconciles unconfirmed items via GET /api/receipts/:id without silently re-sending POST /api/commands", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);

    const cache = createClientCacheStorage();
    const scope = { hostId: "h-1", dataEpoch: "ep-1", grantId: "local" };

    // Case 1: unconfirmed + receipt accepted -> becomes accepted without re-sending
    const itemAccepted: CompanionOutboxItem = {
      commandId: "cmd-unc-accepted",
      companionId: "companion-1",
      commandType: "companion.send",
      payload: { companionId: "companion-1", text: "msg A", mode: "queue" },
      status: "unconfirmed",
      createdAt: 100,
      updatedAt: 100,
      attemptCount: 1,
      errorCode: null,
      errorMessage: null,
      receipt: null,
      reconciledAt: null,
      canExplicitRetry: false,
    };
    await cache.putCompanionOutboxItem!(scope, itemAccepted);

    const recAccepted = await reconcileCompanionOutboxItem(
      cache,
      scope,
      {
        async getReceipt(id): Promise<Receipt> {
          return {
            commandId: id,
            status: "accepted",
            result: { ok: "true" },
            error: null,
            at: 110,
          };
        },
      },
      itemAccepted.commandId,
    );
    expect(recAccepted?.status).toBe("accepted");
    expect(recAccepted?.canExplicitRetry).toBe(false);

    // Case 2: unconfirmed + receipt rejected -> becomes rejected
    const itemRejected: CompanionOutboxItem = { ...itemAccepted, commandId: "cmd-unc-rejected" };
    await cache.putCompanionOutboxItem!(scope, itemRejected);
    const recRejected = await reconcileCompanionOutboxItem(
      cache,
      scope,
      {
        async getReceipt(id): Promise<Receipt> {
          return {
            commandId: id,
            status: "rejected",
            result: null,
            error: { code: "invalid_state", message: "Companion archived" },
            at: 110,
          };
        },
      },
      itemRejected.commandId,
    );
    expect(recRejected?.status).toBe("rejected");
    expect(recRejected?.errorMessage).toBe("Companion archived");

    // Case 3: unconfirmed + null / 404 receipt_not_found -> allows explicit user-confirmed retry
    const itemMissing: CompanionOutboxItem = { ...itemAccepted, commandId: "cmd-unc-missing" };
    await cache.putCompanionOutboxItem!(scope, itemMissing);
    const recMissing = await reconcileCompanionOutboxItem(
      cache,
      scope,
      {
        async getReceipt() {
          return null;
        },
      },
      itemMissing.commandId,
    );
    expect(recMissing?.status).toBe("unconfirmed");
    expect(recMissing?.canExplicitRetry).toBe(true);
    expect(recMissing?.reconciledAt).not.toBeNull();
    cache.close();
  });

  it("store tracks queued_offline -> unconfirmed -> getReceipt reconciliation and blocks unconfirmed auto-resend", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);

    let online = true;
    let commandPostCalls = 0;
    let receiptCalls = 0;
    let failNextCommandWithUnknown = false;
    let receipt404Mode = false;

    const snap = makeSnapshot("h-outbox", { companions: [makeCompanionSummary("h-outbox", "companion-1")] });

    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const fetchMock: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(snap);
      if (url.pathname === "/api/events") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              sseCtrl = c;
              c.enqueue(new TextEncoder().encode(": ping\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      if (url.pathname === "/api/companions/companion-1/messages") {
        return Response.json({ messages: [], hasMore: false, hasNewer: false, oldestSeq: null, newestSeq: null });
      }
      if (url.pathname === "/api/commands") {
        if (!online) return Response.error();
        commandPostCalls++;
        const body = JSON.parse(String(init?.body)) as { commandId: string };
        if (failNextCommandWithUnknown) {
          failNextCommandWithUnknown = false;
          return new Response("gateway drop", { status: 502 });
        }
        return Response.json({
          commandId: body.commandId,
          status: "accepted",
          result: { ok: "true" },
          error: null,
          at: 100,
        });
      }
      if (url.pathname.startsWith("/api/receipts/")) {
        receiptCalls++;
        const id = decodeURIComponent(url.pathname.split("/").pop()!);
        if (receipt404Mode) {
          return Response.json({ error: { code: "receipt_not_found", message: "Not found" } }, { status: 404 });
        }
        return Response.json({
          commandId: id,
          status: "accepted",
          result: { ok: "true" },
          error: null,
          at: 100,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const cache = createClientCacheStorage();
    const client = createHostClient({ baseUrl: "http://host.local", token: "tok", fetch: fetchMock });
    const store = createHostStore(client, { cache });
    store.start();
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));

    // 1. Force SSE offline + send offline -> queued_offline without POST /api/commands
    online = false;
    sseCtrl.error(new Error("drop"));
    await vi.waitFor(() => expect(store.getState().connection).toBe("reconnecting"));

    const queued = await store.sendCompanionOutbox!(
      "companion-1",
      { text: "offline hello", mode: "queue" },
      "cmd-queued-1",
    );
    expect(queued.status).toBe("queued_offline");
    expect(commandPostCalls).toBe(0);

    // 2. Bring online -> reconnect flushes queued_offline, sending cmd-q1
    online = true;
    await store.recheck!();
    await vi.waitFor(() => expect(commandPostCalls).toBe(1));

    // 3. Send while online with unknown transport failure -> becomes unconfirmed, not silently re-sent
    failNextCommandWithUnknown = true;
    receipt404Mode = true;
    const unconfirmed = await store.sendCompanionOutbox!(
      "companion-1",
      { text: "ambiguous hello", mode: "queue" },
      "cmd-ambig-1",
    );
    expect(unconfirmed.status).toBe("unconfirmed");
    const postsAfterAmbig = commandPostCalls;

    // Force disconnect/reconnect -> reconnect does NOT silently re-send cmd-ambig-1, instead checks receipt!
    sseCtrl.error(new Error("blip"));
    await vi.waitFor(() => expect(receiptCalls).toBeGreaterThanOrEqual(1));
    expect(commandPostCalls).toBe(postsAfterAmbig);

    // Because receipt404Mode was true, canExplicitRetry is now true, so explicit retry is permitted!
    const itemsAfter404 = await store.reconcileCompanionOutbox!("companion-1", "cmd-ambig-1");
    const target404 = itemsAfter404.find((x) => x.commandId === "cmd-ambig-1");
    expect(target404?.canExplicitRetry).toBe(true);

    // Explicit user-confirmed retry sends POST /api/commands cleanly
    const retried = await store.retryCompanionOutboxItem!("companion-1", "cmd-ambig-1");
    expect(retried.status).toBe("accepted");
    expect(commandPostCalls).toBe(postsAfterAmbig + 1);

    // Test retry guard: if an unconfirmed item exists on server, retryCompanionOutboxItem reconciles via getReceipt and does NOT double-POST!
    receipt404Mode = false;
    const scope = store.scopeForResource!("companion-1")!;
    await cache.putCompanionOutboxItem!(scope, {
      commandId: "cmd-already-on-server",
      companionId: "companion-1",
      commandType: "companion.send",
      payload: { companionId: "companion-1", text: "already accepted", mode: "queue" },
      status: "unconfirmed",
      createdAt: 200,
      updatedAt: 200,
      attemptCount: 1,
      errorCode: null,
      errorMessage: null,
      receipt: null,
      reconciledAt: null,
      canExplicitRetry: false,
    });
    const postsBeforeGuardedRetry = commandPostCalls;
    const guarded = await store.retryCompanionOutboxItem!("companion-1", "cmd-already-on-server");
    expect(guarded.status).toBe("accepted");
    expect(commandPostCalls).toBe(postsBeforeGuardedRetry);

    // Test crash-interrupted `sending` item recovery via getReceipt on reconnect (never silently re-POSTs)
    await cache.putCompanionOutboxItem!(scope, {
      commandId: "cmd-crashed-sending",
      companionId: "companion-1",
      commandType: "companion.send",
      payload: { companionId: "companion-1", text: "crashed sending", mode: "queue" },
      status: "sending",
      createdAt: 300,
      updatedAt: 300,
      attemptCount: 1,
      errorCode: null,
      errorMessage: null,
      receipt: null,
      reconciledAt: null,
      canExplicitRetry: false,
    });
    const postsBeforeCrashRecovery = commandPostCalls;
    sseCtrl.error(new Error("crash-recovery-blip"));
    await vi.waitFor(() => expect(store.getState().connection).toBe("reconnecting"));
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
    await vi.waitFor(async () => expect(await cache.getCompanionOutboxItem!(scope, "cmd-crashed-sending")).toBeNull());
    expect(commandPostCalls).toBe(postsBeforeCrashRecovery);

    store.dispose!();
  });
});

// ── 3. HostClient Companion Routes, MediaScheduler, SSE Phase, Grace & 410 Resync

describe("HostClient CompanionRoutes, MediaFetchScheduler, CompanionStreamPhase, silent grace, 410 resync, and 12 durable events", () => {
  it("calls all CompanionRoutes cleanly with query params, ETag 304, and MediaFetchScheduler priority throttling", async () => {
    const requests: Array<{ url: string; headers: Headers; method: string }> = [];
    const fetchMock: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const method = init?.method ?? "GET";
      requests.push({ url, headers, method });

      if (url.endsWith("/api/companions")) return Response.json([]);
      if (url.endsWith("/api/companions/p1")) return Response.json(makeCompanionConfig("h1", "p1"));
      if (url.includes("/api/companions/p1/messages")) {
        return Response.json({
          messages: [makeCompanionMessage("p1", "h1", 5)],
          hasMore: true,
          hasNewer: false,
          oldestSeq: 5,
          newestSeq: 5,
        });
      }
      if (url.includes("/api/companions/p1/artifacts/art1")) {
        if (headers.get("if-none-match") === '"etag-v1"') {
          return new Response(null, { status: 304, headers: { etag: '"etag-v1"' } });
        }
        return new Response("thumb-bytes", {
          status: 200,
          headers: { "content-type": "image/webp", etag: '"etag-v1"' },
        });
      }
      if (url.includes("/api/companions/p1/turns/t1/trace"))
        return Response.json({ turnId: "t1", entries: [], total: 0, hasMore: false });
      if (url.includes("/api/companions/p1/turns")) return Response.json([]);
      if (url.includes("/api/companions/p1/workers")) return Response.json([]);
      if (url.includes("/api/companions/p1/matters")) return Response.json([]);
      if (url.includes("/api/companions/delegation-targets")) return Response.json([]);
      if (url.includes("/api/companions/p1/delegations")) return Response.json([]);
      if (url.includes("/api/companions/p1/memory/runs")) return Response.json([]);
      if (url.includes("/api/companions/p1/memory")) {
        return Response.json({
          companionId: "p1",
          hotPath: "MEMORY.md",
          hotBytes: 0,
          hotLimitBytes: 4096,
          hotContent: "",
          hotSecretWarning: null,
          memoryRevision: null,
          files: [],
          recentRuns: [],
          pendingConflicts: [],
        });
      }
      if (url.includes("/api/companions/p1/files")) return Response.json({ kind: "dir", path: "", entries: [] });
      if (url.includes("/api/companions/p1/capabilities")) {
        const cap: CompanionCapabilityStatus = {
          companionId: "p1",
          runtimeRevision: null,
          memoryRevision: null,
          instructionBudget: { usedBytes: 100, limitBytes: 32768, ratio: 0.01, status: "ok", breakdown: [] },
          discoveredSkills: [],
          effectiveGrants: {
            permissionMode: "ask",
            defaultWorkspacePolicy: "readonly_all",
            workspaceGrants: [],
            readOnly: false,
          },
        };
        return Response.json(cap);
      }
      if (url.includes("/api/companions/p1/triggers/tr1/preview")) {
        return Response.json({
          triggerId: "tr1",
          companionId: "p1",
          matched: true,
          filterMatched: true,
          extractedPayload: {},
          inQuietHours: false,
          wouldOutcome: "accepted",
          grantCap: "readonly_triage",
          untrustedSource: true,
          reason: null,
        });
      }
      if (url.includes("/api/companions/p1/triggers")) return Response.json([]);
      if (url.includes("/api/companions/p1/trigger-runs")) return Response.json([]);
      if (url.includes("/api/companions/p1/notification-rules")) return Response.json([]);
      if (url.includes("/api/companions/p1/notification-deliveries")) return Response.json([]);
      return new Response("not found", { status: 404 });
    };

    const cache = createClientCacheStorage({ disableIdb: true });
    const client = createHostClient({ baseUrl: "http://host.local", token: "tok", fetch: fetchMock });
    const scheduler = new MediaFetchScheduler(cache, { constrained: true });
    const companion = client.companion!;

    await companion.list();
    await companion.get("p1");
    await companion.messages("p1", { beforeSeq: 20, afterSeq: 2, limit: 30, matterId: "m1" });
    const art1 = await companion.artifact("p1", "art1", { variant: "thumb", scheduler, priority: 1 });
    expect(await art1.text()).toBe("thumb-bytes");
    // Second fetch sends cached ETag -> server returns 304 -> HostClient returns cached blob transparently!
    const art304 = await companion.artifact("p1", "art1", { variant: "thumb", scheduler, priority: 1 });
    expect(await art304.text()).toBe("thumb-bytes");

    await companion.turns("p1", { limit: 10 });
    await companion.turnTrace("p1", "t1", { offset: 5, limit: 25 });
    await companion.workers("p1");
    await companion.matters("p1");
    await companion.delegations("p1");
    await companion.delegationTargets();
    await companion.memory("p1", { tier: "hot" });
    await companion.memoryRuns("p1");
    await companion.files("p1");
    await companion.capabilities("p1");
    await companion.triggers("p1");
    await companion.triggerRuns("p1", { triggerId: "tr1", limit: 15 });
    await companion.notificationRules("p1");
    await companion.notificationDeliveries("p1", { limit: 10 });
    await companion.triggerPreview("p1", "tr1", { event: { type: "webhook" } });
    cache.close();

    const msgReq = requests.find((r) => r.url.includes("/messages"));
    expect(msgReq?.url).toContain("beforeSeq=20");
    expect(msgReq?.url).toContain("afterSeq=2");
    expect(msgReq?.url).toContain("limit=30");
    expect(msgReq?.url).toContain("matterId=m1");

    const traceReq = requests.find((r) => r.url.includes("/trace"));
    expect(traceReq?.url).toContain("offset=5");
    expect(traceReq?.url).toContain("limit=25");

    const artReqs = requests.filter((r) => r.url.includes("/artifacts/art1"));
    expect(artReqs).toHaveLength(2);
    expect(artReqs[0]?.url).toContain("variant=thumb");
    expect(artReqs[1]?.headers.get("if-none-match")).toBe('"etag-v1"');

    expect(requests.some((r) => r.url.includes("/api/companions/p1/triggers/tr1/preview") && r.method === "POST")).toBe(
      true,
    );
  });

  it.each(["restore", "edit", "clear", "purge"] as const)(
    "restores inbox drafts from the active cache only (%s)",
    async (action) => {
      const companionId = "companion-h";
      const fetch = vi.fn(async () => new Response(null, { status: 500 }));
      const cache = createClientCacheStorage({ disableIdb: true });
      const getDraft = vi.fn(async () => ({
        companionId,
        text: "saved draft",
        mode: "queue" as const,
        matterId: null,
        updatedAt: 1,
      }));
      cache.getCompanionDraft = getDraft;
      const matters = vi.spyOn(cache, "getCompanionMatters");
      const memory = vi.spyOn(cache, "getCompanionHotMemory");
      const store = createHostStore(createHostClient({ baseUrl: "https://host.local", fetch }), {
        cache,
        cachedTree: makeSnapshot("h"),
        grantId: "grant-a",
      });
      try {
        store.restoreCachedCompanionDraft?.("missing");
        store.restoreCachedCompanionDraft?.(companionId);
        store.restoreCachedCompanionDraft?.(companionId);
        if (action === "edit")
          await store.saveCompanionDraft?.(companionId, { text: "edited", mode: "queue", matterId: null });
        if (action === "clear") await store.clearCompanionDraft?.(companionId);
        if (action === "purge") await cache.purgeAll();
        await Promise.resolve();
        expect(getDraft).toHaveBeenCalledExactlyOnceWith(
          { hostId: "h", dataEpoch: "ep-1", grantId: "grant-a" },
          companionId,
        );
        expect(store.getState().companionDrafts?.[companionId]?.text).toBe(
          action === "restore" ? "saved draft" : action === "edit" ? "edited" : undefined,
        );
        expect(store.getCompanionConversation?.(companionId)).toBeUndefined();
        expect(fetch).not.toHaveBeenCalled();
        expect(memory).not.toHaveBeenCalled();
        expect(matters).not.toHaveBeenCalled();
      } finally {
        store.dispose?.();
        cache.close();
      }
    },
  );

  it.each([
    ["snapshot", "restore", "saved draft"],
    ["messages", "restore", "saved draft"],
    ["snapshot", "clear", undefined],
    ["messages", "edit", "new draft"],
    ["snapshot", "purge", undefined],
  ] as const)("fills the initial Companion message gap (%s first, %s draft)", async (first, action, expectedDraft) => {
    vi.useFakeTimers();
    const companionId = "companion-h";
    const prior = makeCompanionMessage(companionId, "h", 1);
    const reply = makeCompanionMessage(companionId, "h", 2);
    const cursors: (string | null)[] = [];
    const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const client = createHostClient({
      baseUrl: "https://host.local",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (!url.pathname.endsWith("/messages")) return new Response(null, { status: 404 });
        cursors.push(url.searchParams.get("sinceSeq"));
        if (cursors.length === 1) {
          await delay(first === "messages" ? 5 : 20);
          return Response.json({ messages: [prior], hasMore: false, oldestSeq: 1, newestSeq: 1, seq: 10 });
        }
        return Response.json({
          messages: [reply],
          incremental: true,
          hasMore: false,
          oldestSeq: 2,
          newestSeq: 2,
          seq: 11,
        });
      },
    });
    const cache = createClientCacheStorage({ disableIdb: true });
    cache.getCompanionDraft = async () => {
      await delay(100);
      return { companionId, text: "saved draft", mode: "queue", matterId: null, updatedAt: 1 };
    };
    cache.getCompanionHotMemory = async () => {
      await delay(1_000);
      return null;
    };
    const store = createHostStore(
      {
        ...client,
        async snapshot() {
          await delay(first === "snapshot" ? 5 : 20);
          return { ...makeSnapshot("h"), seq: 11 };
        },
        async *observe(_since, signal, open) {
          await delay(500);
          open?.();
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        },
      },
      { cache, cachedTree: makeSnapshot("h"), getProfile: () => "lan" },
    );
    try {
      store.start();
      void store.loadCompanionMessages?.(companionId, { silent: true });
      store.subscribeCompanion?.(companionId, () => {});
      await vi.advanceTimersByTimeAsync(30);
      expect(store.getState().connection).toBe("connecting");
      expect(cursors).toEqual([null, "10"]);
      expect(store.getCompanionConversation?.(companionId)?.messages).toEqual([prior, reply]);
      if (action === "clear") await store.clearCompanionDraft?.(companionId);
      if (action === "edit")
        await store.saveCompanionDraft?.(companionId, { text: "new draft", mode: "queue", matterId: null });
      if (action === "purge") await cache.purgeAll();
      await vi.advanceTimersByTimeAsync(500);
      expect(store.getState().companionDrafts?.[companionId]?.text).toBe(expectedDraft);
      expect(cursors).toHaveLength(2);
    } finally {
      store.dispose?.();
      cache.close();
    }
  });

  it("refreshes an observed remote Companion tail before the resumed stream can replay older messages", async () => {
    vi.useFakeTimers();
    const companionId = "companion-h";
    const old = makeCompanionMessage(companionId, "h", 1);
    const recent = makeCompanionMessage(companionId, "h", 2);
    const reads: string[] = [];
    let opens = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = createHostClient({
      baseUrl: "https://host.local",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") return Response.json(makeSnapshot("h"));
        if (!url.pathname.endsWith("/messages")) return new Response(null, { status: 404 });
        reads.push(url.search);
        return Response.json(
          reads.length === 1
            ? { messages: [old], hasMore: false, oldestSeq: 1, newestSeq: 1, seq: 10 }
            : {
                messages: [recent],
                incremental: true,
                removedMessageIds: [old.messageId],
                hasMore: false,
                oldestSeq: 2,
                newestSeq: 2,
                seq: 12,
              },
        );
      },
    });
    const cache = createClientCacheStorage({ disableIdb: true });
    const store = createHostStore(
      {
        ...client,
        async *observe(_since, signal, open) {
          const resumed = ++opens === 2;
          if (resumed) await gate;
          open?.();
          if (resumed) yield { seq: 11, type: "companion.message.upserted", message: old };
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        },
      },
      { cache, getProfile: () => "constrained" },
    );
    try {
      store.start();
      await vi.advanceTimersByTimeAsync(0);
      store.subscribeCompanion?.(companionId, () => {});
      // Slow local reads must not hold the first request or replace a newer response.
      cache.getCompanionDraft = () => new Promise(() => {});
      cache.getCompanionMessages = async (scope) => {
        await gate;
        return {
          scope: cacheScopeKey(scope),
          companionId,
          messages: [old],
          hasMore: false,
          oldestSeq: 1,
          newestSeq: 1,
          hostSeq: 9,
          cachedAt: 1,
        };
      };
      const initialRead = store.loadCompanionMessages?.(companionId);
      await vi.advanceTimersByTimeAsync(31);
      expect(reads).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(reads).toHaveLength(1);
      await initialRead;
      store.suspend?.();
      store.resume?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().connection).toBe("connecting");
      expect(reads[1]).toContain("sinceSeq=10");
      expect(store.getState().companionConversations?.[companionId]?.messages).toEqual([recent]);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().seq).toBe(11);
      expect(store.getState().companionConversations?.[companionId]?.messages).toEqual([recent]);
      expect(reads).toHaveLength(2);
    } finally {
      release();
      store.dispose?.();
      cache.close();
    }
  });

  it.each([11, 12])(
    "keeps live Companion updates over a delayed page at %i and fills only a snapshot gap",
    async (pageSeq) => {
      vi.useFakeTimers();
      const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
      vi.stubGlobal("document", doc);
      const companionId = "companion-h";
      const removed = makeCompanionMessage(companionId, "h", 1);
      const latest = makeCompanionMessage(companionId, "h", 2);
      const missed = makeCompanionMessage(companionId, "h", 3);
      const cursors: (string | null)[] = [];
      let releasePage = () => {};
      let sendLive = () => {};
      const delayed = new Promise<void>((resolve) => {
        releasePage = resolve;
      });
      const live = new Promise<void>((resolve) => {
        sendLive = resolve;
      });
      const client = createHostClient({
        baseUrl: "https://host.local",
        fetch: async (input) => {
          const url = new URL(String(input));
          if (!url.pathname.endsWith("/messages")) return new Response(null, { status: 404 });
          cursors.push(url.searchParams.get("sinceSeq"));
          if (cursors.length === 1)
            return Response.json({ messages: [removed], hasMore: false, oldestSeq: 1, newestSeq: 1, seq: 10 });
          if (cursors.length === 2) {
            await delayed;
            return Response.json({
              messages: [removed, { ...latest, text: "stale" }, ...(pageSeq === 12 ? [missed] : [])],
              hasMore: false,
              oldestSeq: 1,
              newestSeq: pageSeq === 12 ? 3 : 2,
              incremental: true,
              seq: pageSeq,
            });
          }
          return Response.json({
            messages: [latest, missed],
            removedMessageIds: [removed.messageId],
            hasMore: false,
            oldestSeq: 2,
            newestSeq: 3,
            incremental: true,
            seq: 14,
          });
        },
      });
      const cache = createClientCacheStorage({ disableIdb: true });
      const store = createHostStore(
        {
          ...client,
          snapshot: vi.fn(async () => ({ ...makeSnapshot("h"), seq: 12 })).mockResolvedValueOnce(makeSnapshot("h")),
          async *observe(_since, signal, open) {
            open?.();
            await live;
            yield { seq: 13, type: "companion.message.upserted", message: latest };
            yield { seq: 14, type: "companion.message.removed", companionId, messageId: removed.messageId };
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          },
        },
        { cache, getProfile: () => "lan" },
      );
      try {
        store.start();
        await vi.advanceTimersByTimeAsync(0);
        store.subscribeCompanion?.(companionId, () => {});
        await store.loadCompanionMessages?.(companionId);
        expect(store.getState().companionConversations?.[companionId]?.messages).toEqual([removed]);
        doc.visibilityState = "hidden";
        doc.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(5500);
        doc.visibilityState = "visible";
        doc.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(0);
        expect(store.getState().seq).toBe(12);
        expect(cursors).toEqual([null, "10"]);
        sendLive();
        await vi.advanceTimersByTimeAsync(0);
        expect(store.getState().companionConversations?.[companionId]?.messages).toEqual([latest]);
        releasePage();
        await vi.advanceTimersByTimeAsync(0);
        expect(cursors).toEqual(pageSeq === 12 ? [null, "10"] : [null, "10", "11"]);
        expect(store.getState().companionConversations?.[companionId]).toMatchObject({
          seq: 14,
          messages: [latest, missed],
        });
      } finally {
        store.dispose?.();
        cache.close();
      }
    },
  );

  it("tracks silent reconnect grace window, parses event: companion CompanionStreamPhase, handles 410 anchor resync, and applies all 12 companion.* events", async () => {
    vi.useFakeTimers();

    // Unit check for helper createSilentReconnectGraceTracker + isCursorExpiredError
    let timerExpired = false;
    const grace = createSilentReconnectGraceTracker(SILENT_RECONNECT_GRACE_MS, () => {
      timerExpired = true;
    });
    expect(SILENT_RECONNECT_GRACE_MS).toBe(5_000);
    grace.markDisconnected();
    expect(grace.isWithinGrace()).toBe(true);
    await vi.advanceTimersByTimeAsync(SILENT_RECONNECT_GRACE_MS - 1);
    expect(grace.isWithinGrace()).toBe(true);
    expect(timerExpired).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(grace.isWithinGrace()).toBe(false);
    expect(timerExpired).toBe(true);
    grace.dispose();

    expect(isCursorExpiredError(new HostRequestError(410, "cursor_expired", "Cursor expired"))).toBe(true);
    expect(isCursorExpiredError(new HostRequestError(404, "not_found", "Nope"))).toBe(false);

    // Integration test with HostStore: SSE drops, grace window, 410 cursor_expired, event: companion, and 12 companion.* events
    const initialMsgs = Array.from({ length: 10 }, (_, i) =>
      makeCompanionMessage("companion-1", "h-companion", i + 11),
    ); // seq 11..20
    const resyncedMsgs = Array.from({ length: 10 }, (_, i) =>
      makeCompanionMessage("companion-1", "h-companion", i + 11),
    );
    const snap = makeSnapshot("h-companion", { companions: [makeCompanionSummary("h-companion", "companion-1")] });

    let sseAttempt = 0;
    let blockReconnectUntil = 0;
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const messageFetchUrls: string[] = [];

    const fetchMock: typeof globalThis.fetch = async (input) => {
      const url = String(input);
      if (new URL(url).pathname === "/api/snapshot") return Response.json(snap);
      if (url.includes("/api/companions/companion-1/messages")) {
        messageFetchUrls.push(url);
        if (messageFetchUrls.length === 1) {
          return Response.json({ messages: initialMsgs, hasMore: true, hasNewer: false, oldestSeq: 11, newestSeq: 20 });
        }
        return Response.json({ messages: resyncedMsgs, hasMore: true, hasNewer: true, oldestSeq: 11, newestSeq: 20 });
      }
      if (url.includes("/api/events")) {
        sseAttempt++;
        if (sseAttempt >= 2 && Date.now() < blockReconnectUntil) {
          return new Response("temporarily down", { status: 503 });
        }
        if (blockReconnectUntil > 0 && sseAttempt > 2) {
          blockReconnectUntil = 0;
          return Response.json({ error: { code: "cursor_expired", message: "Cursor expired" } }, { status: 410 });
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              sseCtrl = c;
              c.enqueue(new TextEncoder().encode(": ping\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const store = createHostStore(createHostClient({ baseUrl: "http://host.local", token: "tok", fetch: fetchMock }));
    store.start();
    await vi.advanceTimersByTimeAsync(20);
    expect(store.getState().connection).toBe("live");
    expect(store.getState().disconnectNoticeVisible).toBe(false);

    // Load messages seq 11..20 and set scroll anchor at seq 14
    await store.loadCompanionMessages!("companion-1");
    store.subscribeCompanion!("companion-1", () => {});
    store.setCompanionScrollAnchor!("companion-1", 14);
    expect(store.getCompanionConversation!("companion-1")?.messages.map((m) => m.seq)).toEqual([
      11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
    ]);

    // Emit ephemeral event: companion (CompanionStreamPhase) -> sets companionPhases without changing seq (10)
    const phaseEv: CompanionStreamPhase = {
      type: "companion.phase",
      companionId: "companion-1",
      turnId: "pt-99",
      phase: "thinking",
      startedAt: 5_000,
    };
    sseCtrl.enqueue(new TextEncoder().encode(`event: companion\ndata: ${JSON.stringify(phaseEv)}\n\n`));
    await vi.advanceTimersByTimeAsync(10);
    expect(store.getState().companionPhases?.["companion-1"]?.phase).toBe("thinking");
    expect(store.getState().seq).toBe(10);

    // Emit all 12 durable companion.* events!
    const sendDurable = (seq: number, event: HostEvent) => {
      sseCtrl.enqueue(new TextEncoder().encode(`id: ${seq}\nevent: host\ndata: ${JSON.stringify(event)}\n\n`));
    };

    const companion2Summary = makeCompanionSummary("h-companion", "companion-2", {
      isPrimary: false,
      name: "Helper Companion",
    });
    sendDurable(11, {
      seq: 11,
      type: "companion.defaults.updated",
      defaults: { ...createDefaultHostCompanionDefaults("h-companion", 1000), maxHostCompanionSlots: 8 },
    });
    sendDurable(12, {
      seq: 12,
      type: "companion.upserted",
      companion: companion2Summary,
      config: makeCompanionConfig("h-companion", "companion-2", { isPrimary: false }),
    });
    sendDurable(13, {
      seq: 13,
      type: "companion.message.upserted",
      message: makeCompanionMessage("companion-1", "h-companion", 21),
    });
    const turn: CompanionTurn = {
      turnId: "pt-100",
      companionId: "companion-1",
      priority: "P1",
      sourceKind: "chat",
      triggerId: null,
      triggerRunId: null,
      untrustedSource: false,
      grantCap: null,
      status: "completed",
      publicDelivery: "published",
      silenceReason: null,
      executor: "codex",
      model: "gpt-6-luna",
      nativeSessionId: null,
      sessionResetReason: null,
      runtimeRevision: null,
      memoryRevision: null,
      inputPreview: "hi",
      traceRelPath: null,
      toolCount: 0,
      error: null,
      queuedAt: 950,
      startedAt: 1000,
      endedAt: 1500,
    };
    sendDurable(14, { seq: 14, type: "companion.turn.upserted", turn });
    sendDurable(15, {
      seq: 15,
      type: "companion.matter.upserted",
      matter: makeCompanionMatter("companion-1", "mat-up", "active"),
    });
    const worker: CompanionWorkerSession = {
      workerId: "cw-1",
      companionId: "companion-1",
      taskId: "task-1",
      matterId: null,
      coordinationId: null,
      title: "Worker 1",
      brief: "Do work",
      scratchRelDir: "scratch/task-1/cw-1/",
      status: "stopped",
      executor: "codex",
      model: null,
      latestProgress: "Done",
      reportSummary: "Completed check",
      reportArtifacts: [],
      createdAt: 1000,
      updatedAt: 1200,
      endedAt: 1200,
    };
    sendDurable(16, { seq: 16, type: "companion.worker.upserted", worker });
    const delegation: CompanionDelegation = {
      delegationId: "del-ev-1",
      coordinationId: null,
      fromCompanion: { hostId: "h-companion", dataEpoch: "ep-1", companionId: "companion-1" },
      toCompanion: { hostId: "h-companion", dataEpoch: "ep-1", companionId: "companion-2" },
      transportMode: "local",
      title: "Check logs",
      brief: "Look at logs",
      matterId: null,
      attachments: [],
      status: "completed",
      version: 2,
      cancelRequested: false,
      resultSummary: "All good",
      needsInputPrompt: null,
      resultArtifacts: [],
      wakeDispatchedVersion: 0,
      createdAt: 1000,
      updatedAt: 1500,
      endedAt: 1500,
    };
    sendDurable(17, { seq: 17, type: "companion.delegation.upserted", delegation });
    const trigger: CompanionTriggerRule = {
      triggerId: "tr-1",
      companionId: "companion-1",
      slug: "daily-rss",
      title: "Daily RSS",
      enabled: true,
      health: "ready",
      healthReason: null,
      source: {
        type: "schedule",
        scheduleId: null,
        cadence: { kind: "daily", hour: 9, minute: 0 },
        timeZone: "UTC",
        missedPolicy: "skip",
      },
      fields: [],
      debounceMs: 1000,
      coalesceWindowSec: 0,
      cooldownSec: 0,
      overlap: "merge",
      quietHoursPolicy: "defer_digest",
      untrustedSource: true,
      grantCap: "readonly_triage",
      notificationMode: "inherit",
      instructionBrief: "",
      yamlRelPath: "triggers/daily-rss.yaml",
      nextRunAt: null,
      updatedAt: 1000,
    };
    sendDurable(18, { seq: 18, type: "companion.trigger.upserted", trigger });
    const trigRun: CompanionTriggerRun = {
      runId: "trun-1",
      triggerId: "tr-1",
      companionId: "companion-1",
      eventId: null,
      outcome: "accepted",
      turnId: "pt-100",
      extractedPayload: null,
      reason: null,
      delayedDelivery: false,
      createdAt: 1000,
    };
    sendDurable(19, { seq: 19, type: "companion.triggerRun.created", run: trigRun });
    const memRun: CompanionMemoryRun = {
      runId: "mrun-1",
      companionId: "companion-1",
      kind: "silent_extract",
      status: "applied",
      summary: "Archived 1 expired note",
      changedFiles: ["MEMORY.md"],
      archivedFiles: ["memory/.archive/2026-12.md"],
      snapshotId: "snap-1",
      conflicts: [],
      createdAt: 1000,
    };
    sendDurable(20, { seq: 20, type: "companion.memory.run.upserted", run: memRun });
    const notif: CompanionNotificationDelivery = {
      deliveryId: "ndel-1",
      companionId: "companion-1",
      messageId: "pm-companion-1-21",
      channel: "desktop",
      status: "delivered",
      detail: null,
      createdAt: 1000,
    };
    sendDurable(21, { seq: 21, type: "companion.notification.delivered", delivery: notif });
    sendDurable(22, { seq: 22, type: "companion.removed", companionId: "companion-temp" });

    await vi.advanceTimersByTimeAsync(20);
    const st = store.getState();
    expect(st.seq).toBe(22);
    expect(st.companionDefaults?.maxHostCompanionSlots).toBe(8);
    expect(st.companions.find((p) => p.companionId === "companion-2")?.name).toBe("Helper Companion");
    expect(st.companionConversations?.["companion-1"]?.messages.some((m) => m.seq === 21)).toBe(true);
    expect(st.companionTurns?.["companion-1"]?.[0]?.status).toBe("completed");
    expect(st.companionMatters?.["companion-1"]?.some((m) => m.matterId === "mat-up")).toBe(true);
    expect(st.companionWorkers?.["companion-1"]?.[0]?.status).toBe("stopped");
    expect(st.companionDelegations?.["companion-1"]?.[0]?.resultSummary).toBe("All good");
    expect(st.companionTriggers?.["companion-1"]?.[0]?.triggerId).toBe("tr-1");
    expect(st.companionTriggerRuns?.["companion-1"]?.[0]?.runId).toBe("trun-1");
    expect(st.companionMemoryRuns?.["companion-1"]?.[0]?.runId).toBe("mrun-1");
    expect(st.companionNotifications?.["companion-1"]?.[0]?.deliveryId).toBe("ndel-1");

    // A sustained outage is visible only after the silent reconnect window.
    blockReconnectUntil = Date.now() + SILENT_RECONNECT_GRACE_MS + 150;
    sseCtrl.error(new Error("disconnect"));
    await vi.advanceTimersByTimeAsync(10);
    expect(store.getState().connection).toBe("reconnecting");
    expect(store.getState().silentReconnectGrace).toBe(true);
    expect(store.getState().disconnectNoticeVisible).toBe(false);

    await vi.advanceTimersByTimeAsync(SILENT_RECONNECT_GRACE_MS - 20);
    expect(store.getState().silentReconnectGrace).toBe(true);
    expect(store.getState().disconnectNoticeVisible).toBe(false);

    await vi.advanceTimersByTimeAsync(60);
    expect(store.getState().silentReconnectGrace).toBe(false);
    expect(store.getState().disconnectNoticeVisible).toBe(true);

    // After blockReconnectUntil elapses, trigger recheck -> hits 410 cursor_expired -> resyncs snapshot + anchored window + goes live!
    await vi.advanceTimersByTimeAsync(200);
    await store.recheck!({ resetBackoff: true });
    await vi.advanceTimersByTimeAsync(50);
    expect(store.getState().connection).toBe("live");
    expect(store.getState().disconnectNoticeVisible).toBe(false);
    expect(messageFetchUrls.length).toBeGreaterThanOrEqual(2);
    expect(messageFetchUrls[1]).toContain("afterSeq=10");

    store.dispose!();
  });
});

// ── 4. Multi-Host HostDirectory: companionsByHost, allCompanions, primaryCompanion, capacity & Client Secure Relay

describe("Companion memory reads", () => {
  it("discards overtaken responses before persistence and only shares reads within one Host and Companion", async () => {
    const snapshot = makeSnapshot("a");
    const id = "companion-a";
    const cache = createClientCacheStorage({ disableIdb: true });
    const save = vi.spyOn(cache, "putCompanionHotMemory");
    const data = (companionId: string, text: string): CompanionMemoryOverview => ({
      companionId,
      hotPath: "MEMORY.md",
      hotContent: text,
      hotBytes: text.length,
      hotLimitBytes: 4096,
      hotSecretWarning: null,
      memoryRevision: text,
      files: [],
      recentRuns: [],
      pendingConflicts: [],
    });
    let update!: () => void;
    const edited = new Promise<void>((resolve) => {
      update = resolve;
    });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = createHostClient({ baseUrl: "https://a.invalid" });
    const get = vi
      .spyOn(client.companion!, "memory")
      .mockImplementationOnce(async () => {
        await pending;
        return data(id, "old");
      })
      .mockImplementation(async (key) => data(key, "new"));
    const store = createHostStore(
      {
        ...client,
        snapshot: async () => snapshot,
        async *observe(since, signal, open) {
          open?.();
          await edited;
          yield {
            type: "companion.memory.updated",
            seq: since + 1,
            companionId: id,
            memoryRevision: "new",
            changedFiles: ["MEMORY.md"],
          };
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        },
      },
      { cachedTree: snapshot, cache },
    );
    const otherClient = createHostClient({ baseUrl: "https://b.invalid" });
    vi.spyOn(otherClient.companion!, "memory").mockResolvedValue(data(id, "other"));
    const other = createHostStore(otherClient, { cachedTree: makeSnapshot("b"), cache });
    try {
      store.start();
      await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
      const first = store.loadCompanionHotMemory!(id);
      const shared = store.loadCompanionHotMemory!(id);
      expect(get).toHaveBeenCalledTimes(1);
      expect((await other.loadCompanionHotMemory!(id))?.hotContent).toBe("other");
      expect((await store.loadCompanionHotMemory!("second"))?.companionId).toBe("second");
      update();
      await vi.waitFor(() => expect(store.getState().companionMemoryUpdates?.[id]?.archiveChanged).toBe(false));
      release();
      expect((await first)?.hotContent).toBe("new");
      expect((await shared)?.hotContent).toBe("new");
      expect(get).toHaveBeenCalledTimes(3);
      expect(save.mock.calls.map(([scope, record]) => [scope.hostId, record.companionId, record.markdown])).toEqual([
        ["b", id, "other"],
        ["a", "second", "new"],
        ["a", id, "new"],
      ]);
      expect(store.getState().companionHotMemory?.[id]?.markdown).toBe("new");
      expect(other.getState().companionHotMemory?.[id]?.markdown).toBe("other");
      await cache.purgeScope({ hostId: "a", dataEpoch: "ep-1", grantId: null });
      expect(store.getState().companionHotMemory?.[id]).toBeUndefined();
      expect(store.getState().companionMemoryUpdates?.[id]).toBeUndefined();
      expect(other.getState().companionHotMemory?.[id]?.markdown).toBe("other");
    } finally {
      store.stop();
      other.stop();
      cache.close();
    }
  });
});

describe("HostDirectory Companion projections, GET /api/capacity, and Client Secure Relay", () => {
  it("publishes trigger runs only to the affected Companion and publishes shared defaults to the tree", async () => {
    const snap = makeSnapshot("host-a", { companions: ["a", "b"].map((id) => makeCompanionSummary("host-a", id)) });
    let events: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fetchLocal: typeof fetch = async (input) => {
      switch (new URL(String(input)).pathname) {
        case "/api/snapshot":
          return Response.json(snap);
        case "/api/events":
          return new Response(
            new ReadableStream({
              start: (controller) => {
                events = controller;
              },
            }),
            {
              headers: { "content-type": "text/event-stream" },
            },
          );
        default:
          return Response.json([]);
      }
    };
    const client = createHostClient({ baseUrl: "http://host-a.invalid", fetch: fetchLocal });
    const dir = createHostDirectoryStore(client, () => fetchLocal);
    const send = (event: HostEvent) => {
      events?.enqueue(new TextEncoder().encode(`id: ${event.seq}\nevent: host\ndata: ${JSON.stringify(event)}\n\n`));
    };
    const run = (companionId: string, seq: number) =>
      send({
        type: "companion.triggerRun.created",
        seq,
        run: {
          companionId,
          runId: `run-${seq}`,
          triggerId: "t",
          eventId: null,
          outcome: "accepted",
          turnId: null,
          extractedPayload: null,
          reason: null,
          delayedDelivery: false,
          createdAt: seq,
        },
      });
    try {
      dir.start();
      await vi.waitFor(() => expect(events).toBeDefined());
      const [first, second] = dir.getState().companions;
      if (!first || !second) throw new Error("Expected two projected Companions");
      const a = vi.fn(),
        b = vi.fn();
      dir.subscribeCompanion?.(first.companionId, a, false);
      dir.subscribeCompanion?.(second.companionId, b, false);
      run("a", 11);
      await vi.waitFor(() => expect(a).toHaveBeenCalledTimes(1));
      const previous = dir.getState().companionTriggerRuns?.[first.companionId];
      expect(previous?.[0]?.companionId).toBe(first.companionId);
      expect(b).not.toHaveBeenCalled();
      run("b", 12);
      await vi.waitFor(() => expect(b).toHaveBeenCalledTimes(1));
      expect(a).toHaveBeenCalledTimes(1);
      expect(dir.getState().companionTriggerRuns?.[first.companionId]).toBe(previous);
      const onDefaults = vi.fn();
      dir.subscribeTree?.(() => onDefaults(dir.getState().companionDefaults?.maxHostCompanionSlots));
      send({
        seq: 13,
        type: "companion.defaults.updated",
        defaults: { ...createDefaultHostCompanionDefaults("host-a", 13), maxHostCompanionSlots: 8 },
      });
      await vi.waitFor(() => expect(onDefaults).toHaveBeenCalledWith(8));
    } finally {
      dir.dispose?.();
    }
  });

  it("exposes companionsByHost, allCompanions, primaryCompanion, capacityByHost, and relays client_relay delegations across two authorized Hosts with zero third-Host hop", async () => {
    const pairB = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const pubB = b64u(new Uint8Array(await crypto.subtle.exportKey("spki", pairB.publicKey)));
    const pairC = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const pubC = b64u(new Uint8Array(await crypto.subtle.exportKey("spki", pairC.publicKey)));

    const companionA = makeCompanionSummary("host-a", "companion-a", {
      dataEpoch: "ep-a",
      isPrimary: true,
      name: "Companion A",
    });
    const companionB = makeCompanionSummary("host-b", "companion-b", {
      dataEpoch: "ep-b",
      isPrimary: false,
      name: "Companion B",
    });
    const companionC = makeCompanionSummary("host-c", "companion-c", {
      dataEpoch: "ep-c",
      isPrimary: false,
      name: "Companion C",
    });

    const snapA = makeSnapshot("host-a", { dataEpoch: "ep-a", companions: [companionA] });
    const snapB = makeSnapshot("host-b", { dataEpoch: "ep-b", companions: [companionB] });
    const snapC = makeSnapshot("host-c", { dataEpoch: "ep-c", companions: [companionC] });

    const attachmentBytes = new TextEncoder().encode("attached brief bytes");
    const artifactBytes = new TextEncoder().encode("deliverable artifact bytes");

    const delegationPending: CompanionDelegation = {
      delegationId: "del-relay-1",
      coordinationId: null,
      fromCompanion: { hostId: "host-a", dataEpoch: "ep-a", companionId: "companion-a" },
      toCompanion: { hostId: "host-b", dataEpoch: "ep-b", companionId: "companion-b" },
      transportMode: "client_relay",
      title: "Analyze tablet repo",
      brief: "Check build status on Host B",
      matterId: null,
      attachments: [
        {
          name: "brief.txt",
          mime: "text/plain",
          sizeBytes: attachmentBytes.byteLength,
          sha256: sha256Fake("1"),
        },
      ],
      status: "pending_delivery",
      version: 1,
      cancelRequested: false,
      resultSummary: null,
      needsInputPrompt: null,
      resultArtifacts: [],
      wakeDispatchedVersion: 0,
      createdAt: 1000,
      updatedAt: 1000,
      endedAt: null,
    };

    const commandsOnA: Array<{ type: string; input: Record<string, unknown> }> = [];
    const commandsOnB: Array<{ type: string; input: Record<string, unknown> }> = [];
    const commandsOnC: Array<{ type: string; input: Record<string, unknown> }> = [];

    let ctrlA!: ReadableStreamDefaultController<Uint8Array>;
    let ctrlB!: ReadableStreamDefaultController<Uint8Array>;
    let ctrlC!: ReadableStreamDefaultController<Uint8Array>;

    const capacityA = makeCapacity("host-a", 2, 6);
    const capacityB = makeCapacity("host-b", 1, 6);
    const capacityC = makeCapacity("host-c", 0, 4);

    const fetchA: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(snapA);
      if (url.pathname === "/api/capacity") return Response.json(capacityA);
      if (url.pathname === "/api/companions/companion-a/delegations") return Response.json([delegationPending]);
      if (url.pathname === "/api/companions/companion-a/delegations/del-relay-1/attachments/brief.txt") {
        return new Response(attachmentBytes, { status: 200, headers: { "content-type": "text/plain" } });
      }
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body)) as { commandId: string; type: string; [key: string]: unknown };
        commandsOnA.push({ type: body.type, input: body });
        return Response.json({ commandId: body.commandId, status: "accepted", result: null, error: null, at: 1000 });
      }
      if (url.pathname === "/api/events") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              ctrlA = c;
              c.enqueue(new TextEncoder().encode(": ping\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const makeRemoteFetch =
      (
        hostId: string,
        dataEpoch: string,
        publicKey: string,
        privateKey: CryptoKey,
        snap: Snapshot,
        capacity: HostCapacitySnapshot,
        cmdSink: Array<{ type: string; input: Record<string, unknown> }>,
        setCtrl: (c: ReadableStreamDefaultController<Uint8Array>) => void,
      ): typeof globalThis.fetch =>
      async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/host/identity") {
          const nonce = url.searchParams.get("nonce")!;
          const identity = { hostId, dataEpoch, instanceId: `inst-${hostId}`, publicKey };
          const sig = new Uint8Array(
            await crypto.subtle.sign("Ed25519", privateKey, hostProofPayload(identity, nonce)),
          );
          return Response.json({ ...identity, nonce, signature: b64u(sig), sessionOk: true });
        }
        if (url.pathname === "/api/snapshot") return Response.json(snap);
        if (url.pathname === "/api/capacity") return Response.json(capacity);
        if (url.pathname.endsWith("/delegations")) return Response.json([]);
        if (url.pathname === "/api/companions/relay/delegations/del-relay-1/artifacts/report.md") {
          return new Response(artifactBytes, { status: 200, headers: { "content-type": "text/markdown" } });
        }
        if (url.pathname === "/api/commands") {
          const body = JSON.parse(String(init?.body)) as { commandId: string; type: string; [key: string]: unknown };
          cmdSink.push({ type: body.type, input: body });
          return Response.json({ commandId: body.commandId, status: "accepted", result: null, error: null, at: 1000 });
        }
        if (url.pathname === "/api/events") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                setCtrl(c);
                c.enqueue(new TextEncoder().encode(": ping\n\n"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response("not found", { status: 404 });
      };

    const fetchB = makeRemoteFetch("host-b", "ep-b", pubB, pairB.privateKey, snapB, capacityB, commandsOnB, (c) => {
      ctrlB = c;
    });
    const fetchC = makeRemoteFetch("host-c", "ep-c", pubC, pairC.privateKey, snapC, capacityC, commandsOnC, (c) => {
      ctrlC = c;
    });

    const bindingB: RemoteHostBinding = {
      hostId: "host-b",
      dataEpoch: "ep-b",
      publicKey: pubB,
      name: "Host B",
      grant: {
        id: "grant-b",
        name: "Desktop",
        expiresAt: Date.now() + 60_000,
        revokedAt: null,
        devicePublicKey: pubB,
        scope: "all_workspaces",
        workspaceIds: [],
        capabilities: ["operate", "read"],
        paths: ["lan"],
      },
      routes: [{ kind: "lan", origin: "https://host-b.lan.invalid" }],
      mode: "auto",
      token: "B".repeat(43),
    };
    const bindingC: RemoteHostBinding = {
      hostId: "host-c",
      dataEpoch: "ep-c",
      publicKey: pubC,
      name: "Host C",
      grant: {
        id: "grant-c",
        name: "Desktop",
        expiresAt: Date.now() + 60_000,
        revokedAt: null,
        devicePublicKey: pubC,
        scope: "all_workspaces",
        workspaceIds: [],
        capabilities: ["operate", "read"],
        paths: ["lan"],
      },
      routes: [{ kind: "lan", origin: "https://host-c.lan.invalid" }],
      mode: "auto",
      token: "C".repeat(43),
    };

    const localClient = createHostClient({ baseUrl: "http://host-a.local", token: "tok", fetch: fetchA });
    const dir = createHostDirectoryStore(localClient, (route) => (route.origin.includes("host-b") ? fetchB : fetchC), {
      initialHosts: [
        { binding: bindingB, enabled: true },
        { binding: bindingC, enabled: true },
      ],
    });

    dir.start();
    await vi.waitFor(() => expect(dir.getState().hostSources?.filter((s) => s.connection === "live")).toHaveLength(3));

    // Check aggregated multi-Host Companion projections
    const st = dir.getState();
    expect(
      st.companionsByHost?.local?.map((p) => p.name) ?? st.companionsByHost?.["host-a"]?.map((p) => p.name),
    ).toEqual(["Companion A"]);
    expect(st.companionsByHost?.["host-b"]?.map((p) => p.name)).toEqual(["Companion B"]);
    expect(st.allCompanions?.map((p) => p.name)).toEqual(["Companion A", "Companion B", "Companion C"]);
    expect(st.primaryCompanion?.name).toBe("Companion A");

    // Check GET /api/capacity integration
    await dir.directory.refreshCapacity?.();
    const caps = Object.values(dir.getState().capacityByHost ?? {});
    expect(caps.some((c) => c?.hostId === "host-a" && c.slots.hostLimit === 6)).toBe(true);
    expect(caps.some((c) => c?.hostId === "host-b" && c.slots.hostUsed === 1)).toBe(true);

    // Trigger pending_delivery delegation on Host A -> directory relays attachments + companion.delegate.relayAccept to Host B ONLY!
    ctrlA.enqueue(
      new TextEncoder().encode(
        `id: 11\nevent: host\ndata: ${JSON.stringify({
          seq: 11,
          type: "companion.delegation.upserted",
          delegation: delegationPending,
        } satisfies HostEvent)}\n\n`,
      ),
    );

    await vi.waitFor(() => expect(commandsOnB.some((c) => c.type === "companion.delegate.relayAccept")).toBe(true));
    const relayAccept = commandsOnB.find((c) => c.type === "companion.delegate.relayAccept")!;
    expect((relayAccept.input.delegation as CompanionDelegation).delegationId).toBe("del-relay-1");
    expect((relayAccept.input.attachments as Array<{ name: string; contentBase64: string }>)[0]).toMatchObject({
      name: "brief.txt",
      contentBase64: btoa("attached brief bytes"),
    });
    // Zero third-Host transitive hop: Host C never received relayAccept!
    expect(commandsOnC).toHaveLength(0);

    // Now Host B completes delegation with artifact -> relays artifact + companion.delegate.relayDeliverResult back to Host A!
    const completedOnB: CompanionDelegation = {
      ...delegationPending,
      status: "completed",
      version: 3,
      resultSummary: "Tablet build green",
      resultArtifacts: [
        {
          name: "report.md",
          mime: "text/markdown",
          sizeBytes: artifactBytes.byteLength,
          sha256: sha256Fake("2"),
          immutableRelPath: "artifacts/del-relay-1/report.md",
        },
      ],
      updatedAt: 2000,
      endedAt: 2000,
    };

    ctrlB.enqueue(
      new TextEncoder().encode(
        `id: 12\nevent: host\ndata: ${JSON.stringify({
          seq: 12,
          type: "companion.delegation.upserted",
          delegation: completedOnB,
        } satisfies HostEvent)}\n\n`,
      ),
    );

    await vi.waitFor(() =>
      expect(commandsOnA.some((c) => c.type === "companion.delegate.relayDeliverResult")).toBe(true),
    );
    const deliverResult = commandsOnA.find((c) => c.type === "companion.delegate.relayDeliverResult")!;
    expect(deliverResult.input.delegationId).toBe("del-relay-1");
    expect(deliverResult.input.status).toBe("completed");
    expect(deliverResult.input.resultSummary).toBe("Tablet build green");
    expect((deliverResult.input.resultArtifacts as Array<{ name: string; contentBase64: string }>)[0]).toMatchObject({
      name: "report.md",
      contentBase64: btoa("deliverable artifact bytes"),
    });

    // Zero third-Host transitive hop even if Host C emits an event referencing A->B delegation!
    ctrlC.enqueue(
      new TextEncoder().encode(
        `id: 13\nevent: host\ndata: ${JSON.stringify({
          seq: 13,
          type: "companion.delegation.upserted",
          delegation: delegationPending,
        } satisfies HostEvent)}\n\n`,
      ),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(commandsOnC).toHaveLength(0);
    // Re-emitting completed on B stays idempotent (still only 1 relayDeliverResult)
    expect(commandsOnA.filter((c) => c.type === "companion.delegate.relayDeliverResult")).toHaveLength(1);

    dir.dispose!();
  });

  it("relays companion.delegate.reply once when live, recovers offline replies from durable state on reconnect, and propagates cancelRequested even if source status is cancelled", async () => {
    const pairB = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const pubB = b64u(new Uint8Array(await crypto.subtle.exportKey("spki", pairB.publicKey)));

    const companionA = makeCompanionSummary("host-a", "companion-a", {
      dataEpoch: "ep-a",
      isPrimary: true,
      name: "Companion A",
    });
    const companionB = makeCompanionSummary("host-b", "companion-b", {
      dataEpoch: "ep-b",
      isPrimary: false,
      name: "Companion B",
    });
    const snapA = makeSnapshot("host-a", { dataEpoch: "ep-a", companions: [companionA] });
    const snapB = makeSnapshot("host-b", { dataEpoch: "ep-b", companions: [companionB] });

    const delNeedsInputOnB: CompanionDelegation = {
      delegationId: "del-reply-1",
      coordinationId: null,
      fromCompanion: { hostId: "host-a", dataEpoch: "ep-a", companionId: "companion-a" },
      toCompanion: { hostId: "host-b", dataEpoch: "ep-b", companionId: "companion-b" },
      transportMode: "client_relay",
      title: "Need user answer",
      brief: "Check",
      matterId: null,
      attachments: [],
      status: "needs_input",
      version: 3,
      cancelRequested: false,
      resultSummary: null,
      needsInputPrompt: "Which branch?",
      resultArtifacts: [],
      wakeDispatchedVersion: 0,
      createdAt: 1000,
      updatedAt: 1200,
      endedAt: null,
    };
    const delNeedsInputOnA: CompanionDelegation = { ...delNeedsInputOnB };
    const delCancelOnA: CompanionDelegation = {
      ...delNeedsInputOnB,
      delegationId: "del-cancel-1",
      status: "cancelled",
      version: 2,
      cancelRequested: true,
    };

    let delegationsOnA: CompanionDelegation[] = [delNeedsInputOnA];
    let delegationsOnB: CompanionDelegation[] = [delNeedsInputOnB];
    const commandsOnB: Array<{ type: string; commandId: string; input: Record<string, unknown> }> = [];
    let ctrlA!: ReadableStreamDefaultController<Uint8Array>;
    let ctrlB!: ReadableStreamDefaultController<Uint8Array>;

    const fetchA: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(snapA);
      if (url.pathname === "/api/companions/companion-a/delegations") return Response.json(delegationsOnA);
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body)) as { commandId: string; type: string; [k: string]: unknown };
        return Response.json({ commandId: body.commandId, status: "accepted", result: null, error: null, at: 1000 });
      }
      if (url.pathname === "/api/events") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              ctrlA = c;
              c.enqueue(new TextEncoder().encode(": ping\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const fetchB: typeof globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/host/identity") {
        const nonce = url.searchParams.get("nonce")!;
        const identity = { hostId: "host-b", dataEpoch: "ep-b", instanceId: "inst-b", publicKey: pubB };
        const sig = new Uint8Array(
          await crypto.subtle.sign("Ed25519", pairB.privateKey, hostProofPayload(identity, nonce)),
        );
        return Response.json({ ...identity, nonce, signature: b64u(sig), sessionOk: true });
      }
      if (url.pathname === "/api/snapshot") return Response.json(snapB);
      if (url.pathname === "/api/companions/companion-b/delegations") return Response.json(delegationsOnB);
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body)) as { commandId: string; type: string; [k: string]: unknown };
        commandsOnB.push({ type: body.type, commandId: body.commandId, input: body });
        return Response.json({ commandId: body.commandId, status: "accepted", result: null, error: null, at: 1000 });
      }
      if (url.pathname === "/api/events") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              ctrlB = c;
              c.enqueue(new TextEncoder().encode(": ping\n\n"));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const bindingB: RemoteHostBinding = {
      hostId: "host-b",
      dataEpoch: "ep-b",
      publicKey: pubB,
      name: "Host B",
      grant: {
        id: "grant-b",
        name: "Desktop",
        expiresAt: Date.now() + 60_000,
        revokedAt: null,
        devicePublicKey: pubB,
        scope: "all_workspaces",
        workspaceIds: [],
        capabilities: ["operate", "read"],
        paths: ["lan"],
      },
      routes: [{ kind: "lan", origin: "https://host-b.lan.invalid" }],
      mode: "auto",
      token: "B".repeat(43),
    };

    // 1. Live reply -> immediate relay + SSE running event from A MUST NOT double-dispatch companion.delegate.reply!
    const dir = createHostDirectoryStore(
      createHostClient({ baseUrl: "http://host-a.local", token: "tok", fetch: fetchA }),
      () => fetchB,
      { initialHosts: [{ binding: bindingB, enabled: true }] },
    );
    dir.start();
    await vi.waitFor(() => expect(dir.getState().hostSources?.filter((s) => s.connection === "live")).toHaveLength(2));

    const scopedCompanionA =
      dir.getState().companionsByHost?.["host-a"]?.[0]?.companionId ??
      dir.getState().allCompanions?.[0]?.companionId ??
      "companion-a";
    await dir.loadCompanionDelegations!(scopedCompanionA);
    await dir.command(
      "companion.delegate.reply",
      { companionId: scopedCompanionA, delegationId: "del-reply-1", text: "main" },
      "cmd-reply-live-1",
    );
    await vi.waitFor(() => expect(commandsOnB.some((c) => c.type === "companion.delegate.reply")).toBe(true));

    // Echo durable running event on Host A -> MUST NOT trigger a second companion.delegate.reply!
    const runningOnA: CompanionDelegation = {
      ...delNeedsInputOnA,
      status: "running",
      version: 4,
      needsInputPrompt: "main",
    };
    delegationsOnA = [runningOnA];
    ctrlA.enqueue(
      new TextEncoder().encode(
        `id: 11\nevent: host\ndata: ${JSON.stringify({
          seq: 11,
          type: "companion.delegation.upserted",
          delegation: runningOnA,
        } satisfies HostEvent)}\n\n`,
      ),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(commandsOnB.filter((c) => c.type === "companion.delegate.reply")).toHaveLength(1);

    // Cancel propagation even when Host A already transitioned status to "cancelled" + cancelRequested: true!
    ctrlA.enqueue(
      new TextEncoder().encode(
        `id: 12\nevent: host\ndata: ${JSON.stringify({
          seq: 12,
          type: "companion.delegation.upserted",
          delegation: delCancelOnA,
        } satisfies HostEvent)}\n\n`,
      ),
    );
    await vi.waitFor(() => expect(commandsOnB.some((c) => c.type === "companion.delegate.cancel")).toBe(true));
    expect(commandsOnB.filter((c) => c.type === "companion.delegate.cancel")).toHaveLength(1);

    ctrlB.close();
    dir.dispose!();

    // 2. Fresh HostDirectory (no transient lastNeedsInputVersion in memory!): Host A already has running v4 while Host B durably has needs_input v3 -> syncs reply ONCE!
    commandsOnB.length = 0;
    delegationsOnA = [{ ...delNeedsInputOnA, status: "running", version: 4, needsInputPrompt: "release-2" }];
    delegationsOnB = [delNeedsInputOnB];
    const dirCold = createHostDirectoryStore(
      createHostClient({ baseUrl: "http://host-a.local", token: "tok", fetch: fetchA }),
      () => fetchB,
      { initialHosts: [{ binding: bindingB, enabled: true }] },
    );
    dirCold.start();
    await vi.waitFor(() => expect(commandsOnB.some((c) => c.type === "companion.delegate.reply")).toBe(true));
    expect(commandsOnB.filter((c) => c.type === "companion.delegate.reply")).toHaveLength(1);
    expect(commandsOnB[0]?.input.text).toBe("release-2");
    dirCold.dispose!();
  });

  it("updates CompanionOutbox state optimistically before IDB resolves", async () => {
    const fake = createFakeIndexedDb();
    vi.stubGlobal("indexedDB", fake.indexedDB);
    const cache = createClientCacheStorage();
    const origPut = cache.putCompanionOutboxItem!.bind(cache);
    let releaseIdb!: () => void;
    const idbGate = new Promise<void>((r) => {
      releaseIdb = r;
    });
    cache.putCompanionOutboxItem = async (scope, item) => {
      await idbGate;
      return origPut(scope, item);
    };

    const snap = makeSnapshot("h-opt", { companions: [makeCompanionSummary("h-opt", "companion-1")] });
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const client = createHostClient({
      baseUrl: "http://host.local",
      token: "tok",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") return Response.json(snap);
        if (url.pathname === "/api/events") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                sseCtrl = c;
                c.enqueue(new TextEncoder().encode(": ping\n\n"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    const store = createHostStore(client, { cache });
    store.start();
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
    sseCtrl.error(new Error("offline"));
    await vi.waitFor(() => expect(store.getState().connection).toBe("reconnecting"));

    const sendPromise = store.sendCompanionOutbox!("companion-1", { text: "optimistic", mode: "queue" }, "cmd-opt-1");
    // Optimistic state MUST already be present in store BEFORE IDB put resolves!
    expect(store.getState().companionOutbox?.["companion-1"]?.find((i) => i.commandId === "cmd-opt-1")?.status).toBe(
      "queued_offline",
    );
    releaseIdb();
    await sendPromise;
    store.dispose!();
  });

  it("clears primaryCompanionId when the Default Companion is archived or removed with no successor and promotes a successor on companion.upserted", async () => {
    const companion1 = makeCompanionSummary("h-prim", "companion-1", { isPrimary: true });
    const companion2 = makeCompanionSummary("h-prim", "companion-2", { isPrimary: false });
    const snap = makeSnapshot("h-prim", { companions: [companion1, companion2] });
    let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const enc = new TextEncoder();
    const pushEvent = (seq: number, event: HostEvent) => {
      sseCtrl.enqueue(enc.encode(`id: ${seq}\nevent: host\ndata: ${JSON.stringify(event)}\n\n`));
    };
    const client = createHostClient({
      baseUrl: "http://host.local",
      token: "tok",
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/api/snapshot") return Response.json(snap);
        if (url.pathname === "/api/events") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                sseCtrl = c;
                c.enqueue(enc.encode(": ping\n\n"));
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    const store = createHostStore(client);
    store.start();
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
    expect(store.getState().primaryCompanionId).toBe("companion-1");

    // Archiving Default Companion demotes it; primaryCompanionId clears before successor upsert, then updates to companion-2
    pushEvent(11, {
      seq: 11,
      type: "companion.upserted",
      companion: { ...companion1, isPrimary: false, status: "archived" },
    });
    await vi.waitFor(() => expect(store.getState().primaryCompanionId).toBeNull());

    pushEvent(12, {
      seq: 12,
      type: "companion.upserted",
      companion: { ...companion2, isPrimary: true, status: "active" },
    });
    await vi.waitFor(() => expect(store.getState().primaryCompanionId).toBe("companion-2"));

    // Deleting remaining active Default Companion leaves primaryCompanionId null
    pushEvent(13, { seq: 13, type: "companion.removed", companionId: "companion-2" });
    await vi.waitFor(() => expect(store.getState().primaryCompanionId).toBeNull());
    pushEvent(14, { seq: 14, type: "companion.removed", companionId: "companion-1" });
    await vi.waitFor(() => expect(store.getState().companions).toEqual([]));
    expect(store.getState().primaryCompanionId).toBeNull();

    store.dispose!();
  });
});
