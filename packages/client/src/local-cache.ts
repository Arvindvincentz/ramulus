// Local-first client caches (IndexedDB v2 with memory fallback + cross-tab sync) and priority media scheduler.
// Strictly scoped by (hostId, dataEpoch, grantId) so credential revocation or epoch changes purge atomically.
import {
  CachedHostTree,
  type CompanionMatter,
  CompanionMatter as CompanionMatterSchema,
  type CompanionMemoryOverview,
  CompanionMemoryOverview as CompanionMemoryOverviewSchema,
  type CompanionPublicMessage,
  CompanionPublicMessage as CompanionPublicMessageSchema,
  type CompanionSummary,
  CompanionSummary as CompanionSummarySchema,
  type HostCompanionDefaults,
  HostCompanionDefaults as HostCompanionDefaultsSchema,
  Item,
  isTailscaleIpv4Hostname,
  type Receipt,
  Receipt as ReceiptSchema,
  type RouteKind,
  type Snapshot,
  type StreamProfile,
  Turn,
} from "@ramulus/core";
import { z } from "zod";

export interface CacheScope {
  hostId: string;
  dataEpoch: string;
  grantId?: string | null;
}

export function cacheScopeKey(scope: CacheScope): string {
  return `${scope.hostId}|${scope.dataEpoch}|${scope.grantId ?? "local"}`;
}

export interface CachedConversationRecord {
  scope: string;
  agentId: string;
  turns: Turn[];
  items: Item[];
  hasMore: boolean;
  oldestTurnIndex: number | null;
  seq: number;
  cachedAt: number;
}

const CachedConversationSchema = z.object({
  scope: z.string(),
  agentId: z.string(),
  turns: z.array(Turn),
  items: z.array(Item),
  hasMore: z.boolean(),
  oldestTurnIndex: z.number().int().nullable(),
  seq: z.number().int().nonnegative(),
  cachedAt: z.number().int(),
});

export interface CachedMediaRecord {
  blob: Blob;
  cachedAt: number;
  etag?: string | undefined;
}

interface MediaMetaRecord {
  key: string;
  scope: string;
  size: number;
  lastAccess: number;
  cachedAt: number;
  mime: string;
  etag?: string | undefined;
}

interface MediaBlobRecord {
  key: string;
  blob: Blob;
}

interface MediaMemEntry {
  key: string;
  scope: string;
  blob: Blob;
  size: number;
  lastAccess: number;
  cachedAt: number;
  mime: string;
  etag?: string | undefined;
}

export interface CachedTreeRecord {
  tree: CachedHostTree;
  snapshot?: Snapshot | undefined;
  etag?: string | undefined;
  snapshotPath?: string | undefined;
}

interface TreeMemEntry {
  key: string;
  scope: string;
  tree: CachedHostTree;
  snapshot?: Snapshot | undefined;
  etag?: string | undefined;
  snapshotPath?: string | undefined;
  lastAccess: number;
}

interface KnowledgeMemEntry {
  key: string;
  scope: string;
  data: unknown;
  cachedAt: number;
  lastAccess: number;
}

export const CompanionOutboxStatus = z.enum(["queued_offline", "sending", "accepted", "unconfirmed", "rejected"]);
export type CompanionOutboxStatus = z.infer<typeof CompanionOutboxStatus>;

export const CompanionOutboxItem = z.object({
  commandId: z.string().min(8),
  companionId: z.string(),
  commandType: z.enum(["companion.send", "companion.choice.answer"]).default("companion.send"),
  payload: z.record(z.string(), z.unknown()),
  status: CompanionOutboxStatus,
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  attemptCount: z.number().int().nonnegative().default(0),
  errorCode: z.string().nullable().default(null),
  errorMessage: z.string().nullable().default(null),
  receipt: ReceiptSchema.nullable().default(null),
  reconciledAt: z.number().int().nullable().default(null),
  canExplicitRetry: z.boolean().default(false),
});
export type CompanionOutboxItem = z.infer<typeof CompanionOutboxItem> & {
  /** Session-only previews, never part of a command or cache record. */ files?: readonly File[];
};

export const CompanionLocalDraft = z.object({
  companionId: z.string(),
  text: z.string().max(100_000),
  matterId: z.string().nullable().default(null),
  mode: z.enum(["queue", "steer"]).default("queue"),
  updatedAt: z.number().int(),
});
export type CompanionLocalDraft = z.infer<typeof CompanionLocalDraft>;

export interface CachedCompanionSummariesRecord {
  scope: string;
  companions: CompanionSummary[];
  primaryCompanionId: string | null;
  companionDefaults: HostCompanionDefaults | null;
  cachedAt: number;
}

export interface CachedCompanionMessagesRecord {
  scope: string;
  companionId: string;
  messages: CompanionPublicMessage[];
  hasMore: boolean;
  oldestSeq: number | null;
  newestSeq: number | null;
  hostSeq?: number | undefined;
  cachedAt: number;
}

export interface CachedCompanionMattersRecord {
  scope: string;
  companionId: string;
  matters: CompanionMatter[];
  cachedAt: number;
}

export interface CachedCompanionHotMemoryRecord {
  scope: string;
  companionId: string;
  markdown: string;
  overview: CompanionMemoryOverview | null;
  updatedAt: number;
  cachedAt: number;
}

export type CompanionCacheBroadcastEvent =
  | { kind: "summaries"; scopeKey: string }
  | { kind: "messages"; scopeKey: string; companionId: string }
  | { kind: "matters"; scopeKey: string; companionId: string }
  | { kind: "memory"; scopeKey: string; companionId: string }
  | { kind: "draft"; scopeKey: string; companionId: string; draft: CompanionLocalDraft | null }
  | { kind: "outbox"; scopeKey: string; commandId: string; item: CompanionOutboxItem | null };

const CachedCompanionSummariesSchema = z.object({
  key: z.string().optional(),
  scope: z.string(),
  companions: z.array(CompanionSummarySchema),
  primaryCompanionId: z.string().nullable(),
  companionDefaults: HostCompanionDefaultsSchema.nullable(),
  cachedAt: z.number().int(),
  lastAccess: z.number().optional(),
});

const CachedCompanionMessagesSchema = z.object({
  key: z.string().optional(),
  scope: z.string(),
  companionId: z.string(),
  messages: z.array(CompanionPublicMessageSchema),
  hasMore: z.boolean(),
  oldestSeq: z.number().int().nullable(),
  newestSeq: z.number().int().nullable(),
  hostSeq: z.number().int().nonnegative().optional(),
  cachedAt: z.number().int(),
  lastAccess: z.number().optional(),
});

const CachedCompanionMattersSchema = z.object({
  key: z.string().optional(),
  scope: z.string(),
  companionId: z.string(),
  matters: z.array(CompanionMatterSchema),
  cachedAt: z.number().int(),
  lastAccess: z.number().optional(),
});

const CachedCompanionHotMemorySchema = z.object({
  key: z.string().optional(),
  scope: z.string(),
  companionId: z.string(),
  markdown: z.string(),
  overview: CompanionMemoryOverviewSchema.nullable().default(null),
  updatedAt: z.number().int(),
  cachedAt: z.number().int(),
  lastAccess: z.number().optional(),
});

const CachedCompanionDraftRecordSchema = z.object({
  key: z.string().optional(),
  scope: z.string(),
  companionId: z.string(),
  draft: CompanionLocalDraft,
  cachedAt: z.number().int(),
  lastAccess: z.number().optional(),
});

const CachedCompanionOutboxRecordSchema = z.object({
  key: z.string().optional(),
  scope: z.string(),
  companionId: z.string(),
  commandId: z.string(),
  item: CompanionOutboxItem,
  lastAccess: z.number().optional(),
});

const CONV_DB_NAME = "ramulus-conv-v1";
const MEDIA_DB_NAME = "ramulus-media-v2";
const TREE_DB_NAME = "ramulus-tree-v1";
const KNOWLEDGE_DB_NAME = "ramulus-knowledge-v1";
const COMPANION_DB_NAME = "ramulus-companion-v1";
const COMPANION_STORE_SUMMARIES = "summaries";
const COMPANION_STORE_MESSAGES = "messages";
const COMPANION_STORE_MATTERS = "matters";
const COMPANION_STORE_MEMORY = "memory";
const COMPANION_STORE_DRAFTS = "drafts";
const COMPANION_STORE_OUTBOX = "outbox";
const COMPANION_ALL_STORES = [
  COMPANION_STORE_SUMMARIES,
  COMPANION_STORE_MESSAGES,
  COMPANION_STORE_MATTERS,
  COMPANION_STORE_MEMORY,
  COMPANION_STORE_DRAFTS,
  COMPANION_STORE_OUTBOX,
] as const;
const MAX_CACHED_CONVERSATIONS = 12;
const MAX_RAM_CACHED_CONVERSATIONS = 8;
const MAX_RAM_CACHED_CONVERSATION_BYTES = 8 * 1024 * 1024;
const MAX_CONV_RECORD_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_TREES = 32;
const MAX_CACHED_KNOWLEDGE = 64;
const MAX_KNOWLEDGE_MEM_BYTES = 16 * 1024 * 1024;
const MAX_CACHED_COMPANION_MESSAGES = 100;
const MAX_CACHED_COMPANION_RECORDS = 64;
const MAX_CONV_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_TREE_AGE_MS = 24 * 60 * 60_000;
const MAX_KNOWLEDGE_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_COMPANION_AGE_MS = 7 * 24 * 60 * 60_000;
const MEDIA_TOTAL_KEY = "total"; // Cache entry keys always include the scope delimiter.
const MEDIA_MEM_CAP_BYTES = 24 * 1024 * 1024;
const DEFAULT_MEDIA_BUDGET_BYTES = 48 * 1024 * 1024;
const MAX_MEDIA_BUDGET_BYTES = 64 * 1024 * 1024;
const BROADCAST_CHANNEL = "ramulus.cache.v1";

function openIdb(name: string, onUpgrade: (db: IDBDatabase) => void, onReset: () => void): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => {
        onUpgrade(req.result);
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          onReset();
        };
        db.onclose = () => onReset();
        resolve(db);
      };
      req.onerror = () => {
        onReset();
        resolve(null);
      };
      req.onblocked = () => {
        onReset();
        resolve(null);
      };
    } catch {
      onReset();
      resolve(null);
    }
  });
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbTxDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new DOMException("Transaction aborted", "AbortError"));
  });
}

function treeScopeKey(tree: CachedHostTree): string {
  return cacheScopeKey({
    hostId: tree.tree.host.id,
    dataEpoch: tree.tree.host.dataEpoch ?? "",
    grantId: tree.grantId,
  });
}

export interface ClientCacheStorage {
  /** Synchronous memory-tier conversation lookup for zero-flash hydration. */
  peekConversation(scope: CacheScope, agentId: string): CachedConversationRecord | null;
  getConversation(scope: CacheScope, agentId: string): Promise<CachedConversationRecord | null>;
  putConversation(scope: CacheScope, record: Omit<CachedConversationRecord, "scope" | "cachedAt">): Promise<void>;
  /** Synchronous memory-tier Host tree snapshot lookup. */
  peekTree(key: string): CachedHostTree | null;
  getTree(key: string): Promise<CachedHostTree | null>;
  /** Full cached tree + optional compact Snapshot & ETag for cold-boot 304 revalidation. */
  peekTreeRecord?(key: string): CachedTreeRecord | null;
  getTreeRecord?(key: string): Promise<CachedTreeRecord | null>;
  /** True only after this record has committed to IndexedDB and is still current. */
  putTree(
    key: string,
    tree: CachedHostTree,
    extra?: { snapshot?: Snapshot; etag?: string; snapshotPath?: string },
  ): Promise<boolean>;
  deleteTree(key: string): Promise<void>;
  getMedia(scope: CacheScope, key: string): Promise<Blob | null>;
  /** Reads a cached media blob together with its `cachedAt` timestamp and optional `etag` for SWR/304 revalidation. */
  getMediaRecord?(scope: CacheScope, key: string): Promise<CachedMediaRecord | null>;
  putMedia(scope: CacheScope, key: string, blob: Blob, extra?: { etag?: string }): Promise<void>;
  /** Refreshes `cachedAt` / `etag` metadata after a 304 Not Modified without rewriting the stored Blob. */
  touchMedia?(scope: CacheScope, key: string, extra?: { etag?: string }): Promise<void>;
  /** Synchronous memory-tier Knowledge (Spec doc/tree) lookup for instant SWR. */
  peekKnowledge?<T>(scope: CacheScope, key: string): T | null;
  getKnowledge?<T>(scope: CacheScope, key: string): Promise<T | null>;
  putKnowledge?(scope: CacheScope, key: string, data: unknown): Promise<void>;
  /** Companion v2.0 (`ramulus-companion-v1`) scoped offline cache & outbox methods. */
  peekCompanionSummaries?(scope: CacheScope): CachedCompanionSummariesRecord | null;
  getCompanionSummaries?(scope: CacheScope): Promise<CachedCompanionSummariesRecord | null>;
  putCompanionSummaries?(
    scope: CacheScope,
    record: Omit<CachedCompanionSummariesRecord, "scope" | "cachedAt">,
  ): Promise<void>;
  peekCompanionMessages?(scope: CacheScope, companionId: string): CachedCompanionMessagesRecord | null;
  getCompanionMessages?(scope: CacheScope, companionId: string): Promise<CachedCompanionMessagesRecord | null>;
  putCompanionMessages?(
    scope: CacheScope,
    record: Omit<CachedCompanionMessagesRecord, "scope" | "cachedAt">,
  ): Promise<void>;
  peekCompanionMatters?(scope: CacheScope, companionId: string): CachedCompanionMattersRecord | null;
  getCompanionMatters?(scope: CacheScope, companionId: string): Promise<CachedCompanionMattersRecord | null>;
  putCompanionMatters?(scope: CacheScope, companionId: string, matters: readonly CompanionMatter[]): Promise<void>;
  peekCompanionHotMemory?(scope: CacheScope, companionId: string): CachedCompanionHotMemoryRecord | null;
  getCompanionHotMemory?(scope: CacheScope, companionId: string): Promise<CachedCompanionHotMemoryRecord | null>;
  putCompanionHotMemory?(
    scope: CacheScope,
    record: Omit<CachedCompanionHotMemoryRecord, "scope" | "cachedAt">,
  ): Promise<void>;
  peekCompanionDraft?(scope: CacheScope, companionId: string): CompanionLocalDraft | null;
  getCompanionDraft?(scope: CacheScope, companionId: string): Promise<CompanionLocalDraft | null>;
  putCompanionDraft?(scope: CacheScope, draft: CompanionLocalDraft): Promise<void>;
  deleteCompanionDraft?(scope: CacheScope, companionId: string): Promise<void>;
  peekCompanionOutbox?(scope: CacheScope, companionId?: string): CompanionOutboxItem[];
  getCompanionOutbox?(scope: CacheScope, companionId?: string): Promise<CompanionOutboxItem[]>;
  getCompanionOutboxItem?(scope: CacheScope, commandId: string): Promise<CompanionOutboxItem | null>;
  putCompanionOutboxItem?(scope: CacheScope, item: CompanionOutboxItem): Promise<void>;
  deleteCompanionOutboxItem?(scope: CacheScope, commandId: string): Promise<void>;
  onCompanionCacheUpdated?(listener: (event: CompanionCacheBroadcastEvent) => void): () => void;
  purgeScope(scope: CacheScope): Promise<void>;
  purgeAll(): Promise<void>;
  /** Asynchronously evicts persisted/in-memory records whose scope key is not in `keepScopeKeys`. */
  sweepStaleScopes(keepScopeKeys: ReadonlySet<string>): Promise<void>;
  onScopePurged(listener: (scopeKey: string) => void): () => void;
  close(): void;
}

/** Immutable records share estimates across the live window and its much smaller persisted tail. */
const recordBytesCache = new WeakMap<object, number>();

function approxValueBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 8;
  const t = typeof value;
  if (t === "string") return (value as string).length * 2 + 12;
  if (t === "number" || t === "boolean") return 16;
  if (t !== "object" || depth > 5) return 32;
  const obj = value as object;
  const cached = recordBytesCache.get(obj);
  if (cached !== undefined) return cached;
  let sum = 24;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) sum += approxValueBytes(obj[i], depth + 1);
  } else {
    for (const k in obj) {
      if (Object.hasOwn(obj, k)) {
        sum += k.length * 2 + 8 + approxValueBytes((obj as Record<string, unknown>)[k], depth + 1);
      }
    }
  }
  recordBytesCache.set(obj, sum);
  return sum;
}

export function estimateRecordBytes(value: unknown): number {
  return approxValueBytes(value, 0);
}

export function createClientCacheStorage(options?: { disableIdb?: boolean }): ClientCacheStorage {
  const useIdb = !options?.disableIdb && typeof indexedDB !== "undefined";
  const convMem = new Map<string, CachedConversationRecord & { key: string; lastAccess: number }>();
  const pendingMediaWrites = new Map<string, MediaMemEntry>();
  const mediaMem = new Map<string, MediaMemEntry>();
  const treeMem = new Map<string, TreeMemEntry>();
  const knowledgeMem = new Map<string, KnowledgeMemEntry>();
  const companionSummariesMem = new Map<string, CachedCompanionSummariesRecord & { key: string; lastAccess: number }>();
  const companionMessagesMem = new Map<string, CachedCompanionMessagesRecord & { key: string; lastAccess: number }>();
  const companionMattersMem = new Map<string, CachedCompanionMattersRecord & { key: string; lastAccess: number }>();
  const companionMemoryMem = new Map<string, CachedCompanionHotMemoryRecord & { key: string; lastAccess: number }>();
  const companionDraftsMem = new Map<
    string,
    {
      key: string;
      scope: string;
      companionId: string;
      draft: CompanionLocalDraft;
      cachedAt: number;
      lastAccess: number;
    }
  >();
  const companionOutboxMem = new Map<
    string,
    {
      key: string;
      scope: string;
      companionId: string;
      commandId: string;
      item: CompanionOutboxItem;
      lastAccess: number;
    }
  >();
  let mediaMemBytes = 0;
  let convDbPromise: Promise<IDBDatabase | null> | null = null;
  let mediaDbPromise: Promise<IDBDatabase | null> | null = null;
  let treeDbPromise: Promise<IDBDatabase | null> | null = null;
  let knowledgeDbPromise: Promise<IDBDatabase | null> | null = null;
  let companionDbPromise: Promise<IDBDatabase | null> | null = null;
  const purgeListeners = new Set<(scopeKey: string) => void>();
  let readGeneration = 0;
  const companionUpdateListeners = new Set<(event: CompanionCacheBroadcastEvent) => void>();

  function emitCompanionUpdate(ev: CompanionCacheBroadcastEvent) {
    for (const l of companionUpdateListeners) l(ev);
  }

  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(BROADCAST_CHANNEL);
      channel.onmessage = (ev) => {
        const msg = ev.data as { type?: string; scopeKey?: string; event?: CompanionCacheBroadcastEvent } | null;
        if (msg?.type === "purge-scope" && typeof msg.scopeKey === "string") {
          readGeneration++;
          dropMemScope(msg.scopeKey);
          for (const l of purgeListeners) l(msg.scopeKey);
        } else if (msg?.type === "purge-all") {
          readGeneration++;
          convMem.clear();
          mediaMem.clear();
          pendingMediaWrites.clear();
          treeMem.clear();
          knowledgeMem.clear();
          companionSummariesMem.clear();
          companionMessagesMem.clear();
          companionMattersMem.clear();
          companionMemoryMem.clear();
          companionDraftsMem.clear();
          companionOutboxMem.clear();
          mediaMemBytes = 0;
          for (const l of purgeListeners) l("*");
        } else if (msg?.type === "companion-sync" && msg.event) {
          const pev = msg.event;
          const now = Date.now();
          if (pev.kind === "draft") {
            const fullKey = `${pev.scopeKey}|${pev.companionId}`;
            if (pev.draft) {
              companionDraftsMem.set(fullKey, {
                key: fullKey,
                scope: pev.scopeKey,
                companionId: pev.companionId,
                draft: pev.draft,
                cachedAt: now,
                lastAccess: now,
              });
            } else {
              companionDraftsMem.delete(fullKey);
            }
          } else if (pev.kind === "outbox") {
            const fullKey = `${pev.scopeKey}|${pev.commandId}`;
            if (pev.item) {
              companionOutboxMem.set(fullKey, {
                key: fullKey,
                scope: pev.scopeKey,
                companionId: pev.item.companionId,
                commandId: pev.commandId,
                item: pev.item,
                lastAccess: now,
              });
            } else {
              companionOutboxMem.delete(fullKey);
            }
          } else if (pev.kind === "summaries") {
            companionSummariesMem.delete(pev.scopeKey);
          } else if (pev.kind === "messages") {
            companionMessagesMem.delete(`${pev.scopeKey}|${pev.companionId}`);
          } else if (pev.kind === "matters") {
            companionMattersMem.delete(`${pev.scopeKey}|${pev.companionId}`);
          } else if (pev.kind === "memory") {
            companionMemoryMem.delete(`${pev.scopeKey}|${pev.companionId}`);
          }
          emitCompanionUpdate(pev);
        }
      };
    } catch {
      channel = null;
    }
  }

  let storageEstimateCache: { at: number; value: StorageEstimate | undefined } | null = null;
  let storageEstimateFlight: Promise<StorageEstimate | undefined> | null = null;
  const STORAGE_ESTIMATE_TTL_MS = 60_000;

  async function getCachedStorageEstimate(): Promise<StorageEstimate | undefined> {
    const now = Date.now();
    if (storageEstimateCache && now - storageEstimateCache.at < STORAGE_ESTIMATE_TTL_MS) {
      return storageEstimateCache.value;
    }
    if (storageEstimateFlight) return storageEstimateFlight;
    const estimateFn = globalThis.navigator?.storage?.estimate;
    if (typeof estimateFn !== "function") return undefined;
    storageEstimateFlight = Promise.resolve(estimateFn.call(globalThis.navigator.storage))
      .then((value) => {
        storageEstimateCache = { at: Date.now(), value };
        return value;
      })
      .catch(() => undefined)
      .finally(() => {
        storageEstimateFlight = null;
      });
    return storageEstimateFlight;
  }

  function getConvDb(): Promise<IDBDatabase | null> {
    if (!useIdb) return Promise.resolve(null);
    if (!convDbPromise) {
      const reset = () => {
        convDbPromise = null;
      };
      const p = openIdb(
        CONV_DB_NAME,
        (db) => {
          if (!db.objectStoreNames.contains("conversations")) {
            const store = db.createObjectStore("conversations", { keyPath: "key" });
            store.createIndex("scope", "scope", { unique: false });
            store.createIndex("lastAccess", "lastAccess", { unique: false });
          }
        },
        reset,
      ).then((db) => {
        if (!db && convDbPromise === p) convDbPromise = null;
        return db;
      });
      convDbPromise = p;
    }
    return convDbPromise;
  }

  function getMediaDb(): Promise<IDBDatabase | null> {
    if (!useIdb) return Promise.resolve(null);
    if (!mediaDbPromise) {
      const reset = () => {
        mediaDbPromise = null;
      };
      const p = openIdb(
        MEDIA_DB_NAME,
        (db) => {
          if (!db.objectStoreNames.contains("meta")) {
            const meta = db.createObjectStore("meta", { keyPath: "key" });
            meta.createIndex("scope", "scope", { unique: false });
            meta.createIndex("lastAccess", "lastAccess", { unique: false });
          }
          if (!db.objectStoreNames.contains("blobs")) {
            db.createObjectStore("blobs", { keyPath: "key" });
          }
        },
        reset,
      ).then((db) => {
        if (!db && mediaDbPromise === p) mediaDbPromise = null;
        return db;
      });
      mediaDbPromise = p;
    }
    return mediaDbPromise;
  }

  function getTreeDb(): Promise<IDBDatabase | null> {
    if (!useIdb) return Promise.resolve(null);
    if (!treeDbPromise) {
      const reset = () => {
        treeDbPromise = null;
      };
      const p = openIdb(
        TREE_DB_NAME,
        (db) => {
          if (!db.objectStoreNames.contains("trees")) {
            const store = db.createObjectStore("trees", { keyPath: "key" });
            store.createIndex("scope", "scope", { unique: false });
            store.createIndex("lastAccess", "lastAccess", { unique: false });
          }
        },
        reset,
      ).then((db) => {
        if (!db && treeDbPromise === p) treeDbPromise = null;
        return db;
      });
      treeDbPromise = p;
    }
    return treeDbPromise;
  }

  function getKnowledgeDb(): Promise<IDBDatabase | null> {
    if (!useIdb) return Promise.resolve(null);
    if (!knowledgeDbPromise) {
      const reset = () => {
        knowledgeDbPromise = null;
      };
      const p = openIdb(
        KNOWLEDGE_DB_NAME,
        (db) => {
          if (!db.objectStoreNames.contains("docs")) {
            const store = db.createObjectStore("docs", { keyPath: "key" });
            store.createIndex("scope", "scope", { unique: false });
            store.createIndex("lastAccess", "lastAccess", { unique: false });
          }
        },
        reset,
      ).then((db) => {
        if (!db && knowledgeDbPromise === p) knowledgeDbPromise = null;
        return db;
      });
      knowledgeDbPromise = p;
    }
    return knowledgeDbPromise;
  }

  function getCompanionDb(): Promise<IDBDatabase | null> {
    if (!useIdb) return Promise.resolve(null);
    if (!companionDbPromise) {
      const reset = () => {
        companionDbPromise = null;
      };
      const p = openIdb(
        COMPANION_DB_NAME,
        (db) => {
          for (const storeName of COMPANION_ALL_STORES) {
            if (!db.objectStoreNames.contains(storeName)) {
              const store = db.createObjectStore(storeName, { keyPath: "key" });
              store.createIndex("scope", "scope", { unique: false });
              store.createIndex("lastAccess", "lastAccess", { unique: false });
            }
          }
        },
        reset,
      ).then((db) => {
        if (!db && companionDbPromise === p) companionDbPromise = null;
        return db;
      });
      companionDbPromise = p;
    }
    return companionDbPromise;
  }

  // Read and update the total in the same readwrite transaction as the blobs, including across tabs.
  async function mediaTotal(store: IDBObjectStore): Promise<number> {
    const counter = await idbReq(store.get(MEDIA_TOTAL_KEY));
    if (counter) return counter.total;
    // Earlier caches have no counter. Initialize it once in the next modifying transaction.
    return new Promise((resolve, reject) => {
      let total = 0;
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return resolve(total);
        total += cursor.value.size ?? 0;
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  }

  async function deleteMediaScopes(scope: string | null, keep?: ReadonlySet<string>) {
    const db = await getMediaDb();
    if (!db) return;
    try {
      const tx = db.transaction(["meta", "blobs"], "readwrite");
      const meta = tx.objectStore("meta");
      const blobs = tx.objectStore("blobs");
      let total = await mediaTotal(meta);
      await new Promise<void>((resolve, reject) => {
        const req = meta.index("scope").openCursor(scope);
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return resolve();
          if (!keep?.has(cursor.value.scope)) {
            total -= cursor.value.size;
            blobs.delete(cursor.primaryKey);
            cursor.delete();
          }
          cursor.continue();
        };
        req.onerror = () => reject(req.error);
      });
      meta.put({ key: MEDIA_TOTAL_KEY, total });
      await idbTxDone(tx);
    } catch {
      /* Storage unavailable; the memory tier has already been purged. */
    }
  }

  function mediaBudgetBytes(est: StorageEstimate | undefined, ownBytes: number): number {
    if (typeof est?.quota !== "number" || typeof est.usage !== "number") return DEFAULT_MEDIA_BUDGET_BYTES;
    const avail = Math.max(0, est.quota - Math.max(0, est.usage - ownBytes));
    const scaled = Math.floor(avail * 0.15);
    const floor = avail >= 32 * 1024 * 1024 ? 16 * 1024 * 1024 : Math.floor(avail * 0.5);
    return Math.min(MAX_MEDIA_BUDGET_BYTES, avail, Math.max(floor, scaled));
  }

  function dropMemScope(scopeKey: string) {
    for (const [key, entry] of pendingMediaWrites) if (entry.scope === scopeKey) pendingMediaWrites.delete(key);
    for (const [k, v] of convMem) {
      if (v.scope === scopeKey) {
        convMem.delete(k);
        convIdbTouchedAt.delete(k);
      }
    }
    for (const [k, v] of treeMem) if (v.scope === scopeKey) treeMem.delete(k);
    for (const [k, v] of knowledgeMem) if (v.scope === scopeKey) knowledgeMem.delete(k);
    for (const [k, v] of companionSummariesMem) if (v.scope === scopeKey) companionSummariesMem.delete(k);
    for (const [k, v] of companionMessagesMem) if (v.scope === scopeKey) companionMessagesMem.delete(k);
    for (const [k, v] of companionMattersMem) if (v.scope === scopeKey) companionMattersMem.delete(k);
    for (const [k, v] of companionMemoryMem) if (v.scope === scopeKey) companionMemoryMem.delete(k);
    for (const [k, v] of companionDraftsMem) if (v.scope === scopeKey) companionDraftsMem.delete(k);
    for (const [k, v] of companionOutboxMem) if (v.scope === scopeKey) companionOutboxMem.delete(k);
    for (const [k, v] of mediaMem) {
      if (v.scope === scopeKey) {
        mediaMem.delete(k);
        mediaMemBytes = Math.max(0, mediaMemBytes - v.size);
      }
    }
  }

  function trimCompanionMap<T extends { lastAccess: number }>(map: Map<string, T>) {
    if (map.size <= MAX_CACHED_COMPANION_RECORDS) return;
    const sorted = [...map.entries()].sort((a, b) => a[1].lastAccess - b[1].lastAccess);
    for (const [k] of sorted.slice(0, map.size - MAX_CACHED_COMPANION_RECORDS)) map.delete(k);
  }

  async function trimIdbStoreByLastAccess(store: IDBObjectStore, keepKey: string, maxRecords: number): Promise<void> {
    const count = (await idbReq(store.count())) as number;
    if (count <= maxRecords) return;
    let toEvict = count - maxRecords;
    await new Promise<void>((resolve, reject) => {
      const req = store.index("lastAccess").openKeyCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor || toEvict <= 0) {
          resolve();
          return;
        }
        if (cursor.primaryKey !== keepKey) {
          store.delete(cursor.primaryKey);
          toEvict--;
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  }

  function trimKnowledgeMem(): void {
    while (knowledgeMem.size > MAX_CACHED_KNOWLEDGE) {
      const oldestKey = knowledgeMem.keys().next().value;
      if (oldestKey === undefined) break;
      knowledgeMem.delete(oldestKey);
    }
    let totalBytes = 0;
    for (const entry of knowledgeMem.values()) {
      totalBytes += estimateRecordBytes(entry.data);
    }
    while (totalBytes > MAX_KNOWLEDGE_MEM_BYTES && knowledgeMem.size > 1) {
      const oldestKey = knowledgeMem.keys().next().value;
      if (oldestKey === undefined) break;
      const victim = knowledgeMem.get(oldestKey);
      knowledgeMem.delete(oldestKey);
      if (victim) totalBytes = Math.max(0, totalBytes - estimateRecordBytes(victim.data));
    }
  }

  function boundConversationRecord(
    record: Omit<CachedConversationRecord, "scope" | "cachedAt">,
  ): Omit<CachedConversationRecord, "scope" | "cachedAt"> {
    if (record.turns.length <= 1) return record;
    let approxBytes = 0;
    for (const item of record.items) {
      approxBytes += estimateRecordBytes(item);
      if (approxBytes > MAX_CONV_RECORD_BYTES) break;
    }
    if (approxBytes <= MAX_CONV_RECORD_BYTES) return record;
    // Keep the newest turns that fit within MAX_CONV_RECORD_BYTES and mark hasMore=true.
    const itemsByTurn = new Map<string, Item[]>();
    for (const item of record.items) {
      let arr = itemsByTurn.get(item.turnId);
      if (!arr) {
        arr = [];
        itemsByTurn.set(item.turnId, arr);
      }
      arr.push(item);
    }
    const keptTurns: Turn[] = [];
    const keptItems: Item[] = [];
    let budget = 0;
    for (let i = record.turns.length - 1; i >= 0; i--) {
      const turn = record.turns[i];
      if (!turn) continue;
      const turnItems = itemsByTurn.get(turn.id) ?? [];
      let turnBytes = 256;
      for (const it of turnItems) turnBytes += estimateRecordBytes(it);
      if (keptTurns.length > 0 && budget + turnBytes > MAX_CONV_RECORD_BYTES) break;
      keptTurns.push(turn);
      for (let j = turnItems.length - 1; j >= 0; j--) {
        const it = turnItems[j];
        if (it) keptItems.push(it);
      }
      budget += turnBytes;
    }
    keptTurns.reverse();
    keptItems.reverse();
    return {
      ...record,
      turns: keptTurns,
      items: keptItems,
      hasMore: true,
      oldestTurnIndex: keptTurns[0]?.index ?? record.oldestTurnIndex,
    };
  }

  function broadcastCompanionSync(event: CompanionCacheBroadcastEvent) {
    emitCompanionUpdate(event);
    try {
      channel?.postMessage({ type: "companion-sync", event });
    } catch {
      /* ignore */
    }
  }

  function trimConvMem(keepKey: string) {
    if (convMem.size <= 1) return;
    let bytes = 0;
    for (const entry of convMem.values()) bytes += estimateRecordBytes(entry);
    if (convMem.size <= MAX_RAM_CACHED_CONVERSATIONS && bytes <= MAX_RAM_CACHED_CONVERSATION_BYTES) return;
    const sorted = [...convMem.values()].sort((left, right) => left.lastAccess - right.lastAccess);
    for (const entry of sorted) {
      if (convMem.size <= MAX_RAM_CACHED_CONVERSATIONS && bytes <= MAX_RAM_CACHED_CONVERSATION_BYTES) break;
      if (entry.key === keepKey) continue;
      convMem.delete(entry.key);
      convIdbTouchedAt.delete(entry.key);
      bytes -= estimateRecordBytes(entry);
    }
  }

  function trimTreeMem() {
    if (treeMem.size <= MAX_CACHED_TREES) return;
    const sorted = [...treeMem.entries()].sort((a, b) => a[1].lastAccess - b[1].lastAccess);
    for (const [k] of sorted.slice(0, treeMem.size - MAX_CACHED_TREES)) treeMem.delete(k);
  }

  function trimMediaMem(budget: number) {
    if (mediaMemBytes <= budget) return;
    const sorted = [...mediaMem.entries()].sort((a, b) => a[1].lastAccess - b[1].lastAccess);
    for (const [k, entry] of sorted) {
      if (mediaMemBytes <= budget) break;
      mediaMem.delete(k);
      mediaMemBytes = Math.max(0, mediaMemBytes - entry.size);
    }
  }

  const CONV_TOUCH_MIN_INTERVAL_MS = 5 * 60_000;
  const convIdbTouchedAt = new Map<string, number>();

  function touchConversationInIdb(
    db: IDBDatabase,
    entry: CachedConversationRecord & { key: string; lastAccess: number },
  ) {
    const now = entry.lastAccess;
    const prevTouch = convIdbTouchedAt.get(entry.key) ?? 0;
    if (now - prevTouch < CONV_TOUCH_MIN_INTERVAL_MS) return;
    convIdbTouchedAt.set(entry.key, now);
    try {
      const wtx = db.transaction("conversations", "readwrite");
      wtx.objectStore("conversations").put(entry);
      void idbTxDone(wtx).catch(() => {});
    } catch {
      /* best-effort LRU touch */
    }
  }

  function deleteKeyBestEffort(db: IDBDatabase, storeName: string, key: string) {
    try {
      const delTx = db.transaction(storeName, "readwrite");
      delTx.objectStore(storeName).delete(key);
      void idbTxDone(delTx).catch(() => {});
    } catch {
      /* ignore */
    }
  }

  return {
    peekConversation(scope, agentId) {
      const scopeKey = cacheScopeKey(scope);
      const key = `${scopeKey}|${agentId}`;
      const mem = convMem.get(key);
      if (!mem) return null;
      const now = Date.now();
      if (now - mem.cachedAt > MAX_CONV_AGE_MS) {
        convMem.delete(key);
        return null;
      }
      mem.lastAccess = now;
      return mem;
    },

    async getConversation(scope, agentId) {
      const generation = readGeneration;
      const scopeKey = cacheScopeKey(scope);
      const key = `${scopeKey}|${agentId}`;
      const now = Date.now();
      const mem = convMem.get(key);
      if (mem) {
        if (now - mem.cachedAt > MAX_CONV_AGE_MS) {
          convMem.delete(key);
          const db = await getConvDb();
          if (db) deleteKeyBestEffort(db, "conversations", key);
          return null;
        }
        mem.lastAccess = now;
        // Throttle IDB LRU touches to at most once every 5 minutes so reads never rewrite multi-turn blobs.
        if (now - (convIdbTouchedAt.get(key) ?? 0) >= CONV_TOUCH_MIN_INTERVAL_MS) {
          void getConvDb().then((db) => {
            if (db) touchConversationInIdb(db, mem);
          });
        }
        return mem;
      }
      const db = await getConvDb();
      if (!db) return null;
      try {
        const tx = db.transaction("conversations", "readonly");
        const raw = await idbReq(tx.objectStore("conversations").get(key));
        if (generation !== readGeneration) return null;
        if (convMem.has(key)) return this.peekConversation(scope, agentId);
        if (!raw) return null;
        const rawObj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
        let record: CachedConversationRecord | null = null;
        // Fast structural hydration for records persisted by this version (`_v === 2`), avoiding
        // expensive per-item Zod union parsing on mobile cold boot while still self-healing corrupt rows.
        if (
          rawObj &&
          rawObj._v === 2 &&
          typeof rawObj.scope === "string" &&
          typeof rawObj.agentId === "string" &&
          Array.isArray(rawObj.turns) &&
          Array.isArray(rawObj.items) &&
          typeof rawObj.hasMore === "boolean" &&
          (rawObj.oldestTurnIndex === null || typeof rawObj.oldestTurnIndex === "number") &&
          typeof rawObj.seq === "number" &&
          rawObj.seq >= 0 &&
          typeof rawObj.cachedAt === "number" &&
          now - rawObj.cachedAt <= MAX_CONV_AGE_MS
        ) {
          record = {
            scope: rawObj.scope,
            agentId: rawObj.agentId,
            turns: rawObj.turns as Turn[],
            items: rawObj.items as Item[],
            hasMore: rawObj.hasMore,
            oldestTurnIndex: rawObj.oldestTurnIndex,
            seq: rawObj.seq,
            cachedAt: rawObj.cachedAt,
          };
        } else {
          const parsed = CachedConversationSchema.safeParse(raw);
          if (!parsed.success || now - parsed.data.cachedAt > MAX_CONV_AGE_MS) {
            // Self-heal corrupted or TTL-expired entry.
            deleteKeyBestEffort(db, "conversations", key);
            return null;
          }
          record = parsed.data;
        }
        if (record.scope !== scopeKey || record.agentId !== agentId) return null;
        const prevLastAccess =
          typeof (raw as { lastAccess?: unknown }).lastAccess === "number"
            ? (raw as { lastAccess: number }).lastAccess
            : 0;
        const entry = { ...record, key, lastAccess: now };
        convMem.set(key, entry);
        trimConvMem(key);
        convIdbTouchedAt.set(key, prevLastAccess || now);
        if (prevLastAccess > 0 && now - prevLastAccess >= CONV_TOUCH_MIN_INTERVAL_MS) {
          touchConversationInIdb(db, entry);
        }
        return record;
      } catch {
        return null;
      }
    },

    async putConversation(scope, record) {
      const scopeKey = cacheScopeKey(scope);
      const key = `${scopeKey}|${record.agentId}`;
      const now = Date.now();
      const bounded = boundConversationRecord(record);
      const full = { ...bounded, scope: scopeKey, cachedAt: now, key, lastAccess: now, _v: 2 as const };
      convMem.set(key, full);
      trimConvMem(key);
      const db = await getConvDb();
      if (!db) return;
      try {
        const tx = db.transaction("conversations", "readwrite");
        const store = tx.objectStore("conversations");
        store.put(full);
        const count = (await idbReq(store.count())) as number;
        if (count > MAX_CACHED_CONVERSATIONS) {
          // Walk oldest-first and stop immediately after evicting the excess entries.
          let toEvict = count - MAX_CACHED_CONVERSATIONS;
          await new Promise<void>((resolve, reject) => {
            const req = store.index("lastAccess").openKeyCursor();
            req.onsuccess = () => {
              const cursor = req.result;
              if (!cursor || toEvict <= 0) {
                resolve();
                return;
              }
              if (cursor.primaryKey !== key) {
                store.delete(cursor.primaryKey);
                if (typeof cursor.primaryKey === "string") convIdbTouchedAt.delete(cursor.primaryKey);
                toEvict--;
              }
              cursor.continue();
            };
            req.onerror = () => reject(req.error);
          });
        }
        await idbTxDone(tx);
      } catch {
        /* QuotaExceededError or private mode: memory cache remains valid */
      }
    },

    peekTree(key) {
      const mem = treeMem.get(key);
      if (!mem) return null;
      const now = Date.now();
      if (now - mem.tree.observedAt > MAX_TREE_AGE_MS) {
        treeMem.delete(key);
        return null;
      }
      mem.lastAccess = now;
      return mem.tree;
    },

    peekTreeRecord(key) {
      const mem = treeMem.get(key);
      if (!mem) return null;
      const now = Date.now();
      if (now - mem.tree.observedAt > MAX_TREE_AGE_MS) {
        treeMem.delete(key);
        return null;
      }
      mem.lastAccess = now;
      return {
        tree: mem.tree,
        ...(mem.snapshot !== undefined ? { snapshot: mem.snapshot } : {}),
        ...(mem.etag !== undefined ? { etag: mem.etag } : {}),
        ...(mem.snapshotPath !== undefined ? { snapshotPath: mem.snapshotPath } : {}),
      };
    },

    async getTreeRecord(key) {
      const generation = readGeneration;
      const now = Date.now();
      const mem = treeMem.get(key);
      if (mem) {
        if (now - mem.tree.observedAt > MAX_TREE_AGE_MS) {
          treeMem.delete(key);
          const db = await getTreeDb();
          if (db) deleteKeyBestEffort(db, "trees", key);
          return null;
        }
        mem.lastAccess = now;
        return {
          tree: mem.tree,
          ...(mem.snapshot !== undefined ? { snapshot: mem.snapshot } : {}),
          ...(mem.etag !== undefined ? { etag: mem.etag } : {}),
          ...(mem.snapshotPath !== undefined ? { snapshotPath: mem.snapshotPath } : {}),
        };
      }
      const db = await getTreeDb();
      if (!db) return null;
      try {
        const tx = db.transaction("trees", "readonly");
        const raw = await idbReq(tx.objectStore("trees").get(key));
        if (generation !== readGeneration) return null;
        if (treeMem.has(key)) return this.peekTreeRecord?.(key) ?? null;
        if (!raw || typeof raw !== "object") return null;
        const parsed = CachedHostTree.safeParse(raw);
        if (!parsed.success || now - parsed.data.observedAt > MAX_TREE_AGE_MS) {
          deleteKeyBestEffort(db, "trees", key);
          return null;
        }
        const rec = raw as Record<string, unknown>;
        const rawEtag = typeof rec.etag === "string" && rec.etag.length > 0 ? rec.etag : undefined;
        const rawPath =
          typeof rec.snapshotPath === "string" && rec.snapshotPath.length > 0 ? rec.snapshotPath : undefined;
        const body = rec.snapshot as Partial<Snapshot> | undefined;
        // Older compact snapshots can contain unsent text. Retain the offline
        // tree but invalidate the cached response and its matching validator.
        if (body && Object.hasOwn(body, "syncedDrafts")) {
          void this.putTree(key, parsed.data, {});
          return { tree: parsed.data };
        }
        const rawSnap =
          rawEtag &&
          body?.host?.id === parsed.data.tree.host.id &&
          body.host.dataEpoch === parsed.data.tree.host.dataEpoch &&
          body.host.instanceId === parsed.data.tree.host.instanceId &&
          Number.isSafeInteger(body.seq) &&
          Array.isArray(body.agents) &&
          Array.isArray(body.projects) &&
          Array.isArray(body.workspaces) &&
          Array.isArray(body.executors) &&
          Array.isArray(body.library)
            ? (body as Snapshot)
            : undefined;
        const entry: TreeMemEntry = {
          key,
          scope: treeScopeKey(parsed.data),
          tree: parsed.data,
          ...(rawSnap ? { snapshot: rawSnap, etag: rawEtag, snapshotPath: rawPath } : {}),
          lastAccess: now,
        };
        treeMem.set(key, entry);
        trimTreeMem();
        return {
          tree: entry.tree,
          ...(entry.snapshot !== undefined ? { snapshot: entry.snapshot } : {}),
          ...(entry.etag !== undefined ? { etag: entry.etag } : {}),
          ...(entry.snapshotPath !== undefined ? { snapshotPath: entry.snapshotPath } : {}),
        };
      } catch {
        return null;
      }
    },

    async getTree(key) {
      const rec = await this.getTreeRecord?.(key);
      return rec?.tree ?? null;
    },

    async putTree(key, tree, extra) {
      const now = Date.now();
      const scope = treeScopeKey(tree);
      const prev = treeMem.get(key);
      const keepPrevSnap =
        extra === undefined &&
        prev?.scope === scope &&
        prev?.snapshot !== undefined &&
        prev.etag !== undefined &&
        prev.tree.tree.host.id === tree.tree.host.id &&
        prev.tree.tree.host.dataEpoch === tree.tree.host.dataEpoch &&
        prev.tree.tree.host.instanceId === tree.tree.host.instanceId;
      const snapshot = extra ? extra.snapshot : keepPrevSnap ? prev.snapshot : undefined;
      const etag = extra ? extra.etag : keepPrevSnap ? prev.etag : undefined;
      const snapshotPath = extra ? extra.snapshotPath : keepPrevSnap ? prev.snapshotPath : undefined;
      const entry = {
        key,
        scope,
        tree,
        ...(snapshot !== undefined && etag !== undefined ? { snapshot, etag, snapshotPath } : {}),
        lastAccess: now,
      };
      treeMem.set(key, entry);
      trimTreeMem();
      const db = await getTreeDb();
      if (!db || treeMem.get(key) !== entry) return false;
      try {
        const tx = db.transaction("trees", "readwrite");
        const store = tx.objectStore("trees");
        store.put({
          ...tree,
          ...(snapshot !== undefined && etag !== undefined ? { snapshot, etag, snapshotPath } : {}),
          key,
          scope,
          lastAccess: now,
        });
        const count = (await idbReq(store.count())) as number;
        if (count > MAX_CACHED_TREES) {
          let toEvict = count - MAX_CACHED_TREES;
          await new Promise<void>((resolve, reject) => {
            const req = store.index("lastAccess").openKeyCursor();
            req.onsuccess = () => {
              const cursor = req.result;
              if (!cursor || toEvict <= 0) {
                resolve();
                return;
              }
              if (cursor.primaryKey !== key) {
                store.delete(cursor.primaryKey);
                toEvict--;
              }
              cursor.continue();
            };
            req.onerror = () => reject(req.error);
          });
        }
        await idbTxDone(tx);
        return treeMem.get(key) === entry;
      } catch {
        /* QuotaExceededError: memory cache remains valid */
        return false;
      }
    },

    async deleteTree(key) {
      readGeneration++;
      treeMem.delete(key);
      const db = await getTreeDb();
      if (!db) return;
      try {
        const tx = db.transaction("trees", "readwrite");
        tx.objectStore("trees").delete(key);
        await idbTxDone(tx);
      } catch {
        /* ignore */
      }
    },

    async getMediaRecord(scope, key) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${key}`;
      const mem = mediaMem.get(fullKey);
      if (mem) {
        mem.lastAccess = Date.now();
        return { blob: mem.blob, cachedAt: mem.cachedAt, ...(mem.etag ? { etag: mem.etag } : {}) };
      }
      const db = await getMediaDb();
      if (!db) return null;
      try {
        const tx = db.transaction(["blobs", "meta"], "readonly");
        const [rawBlob, rawMeta] = await Promise.all([
          idbReq(tx.objectStore("blobs").get(fullKey)) as Promise<MediaBlobRecord | undefined>,
          idbReq(tx.objectStore("meta").get(fullKey)) as Promise<MediaMetaRecord | undefined>,
        ]);
        if (!rawBlob?.blob) return null;
        const now = Date.now();
        const size = rawMeta?.size ?? rawBlob.blob.size;
        const mime = rawMeta?.mime ?? (rawBlob.blob.type || "application/octet-stream");
        const cachedAt = typeof rawMeta?.cachedAt === "number" ? rawMeta.cachedAt : 0;
        const etag = typeof rawMeta?.etag === "string" && rawMeta.etag ? rawMeta.etag : undefined;
        const entry: MediaMemEntry = {
          key: fullKey,
          scope: rawMeta?.scope || scopeKey,
          blob: rawBlob.blob,
          size,
          lastAccess: now,
          cachedAt,
          mime,
          ...(etag ? { etag } : {}),
        };
        const prev = mediaMem.get(fullKey);
        if (prev) mediaMemBytes = Math.max(0, mediaMemBytes - prev.size);
        mediaMem.set(fullKey, entry);
        mediaMemBytes += entry.size;
        trimMediaMem(MEDIA_MEM_CAP_BYTES);
        // Touch ONLY lightweight "meta" record (never rewrites multi-MB Blob in "blobs").
        if (rawMeta && now - (rawMeta.lastAccess || 0) > 60_000) {
          try {
            const wtx = db.transaction("meta", "readwrite");
            const meta = wtx.objectStore("meta");
            const current = await idbReq(meta.get(fullKey));
            if (current) meta.put({ ...current, lastAccess: now });
            void idbTxDone(wtx).catch(() => {});
          } catch {
            /* best-effort metadata touch */
          }
        }
        return { blob: rawBlob.blob, cachedAt, ...(etag ? { etag } : {}) };
      } catch {
        return null;
      }
    },

    async getMedia(scope, key) {
      const record = await this.getMediaRecord?.(scope, key);
      return record?.blob ?? null;
    },

    async putMedia(scope, key, blob, extra) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${key}`;
      const now = Date.now();
      const mime = blob.type || "application/octet-stream";
      const etag = extra?.etag?.trim() || undefined;
      const entry: MediaMemEntry = {
        key: fullKey,
        scope: scopeKey,
        blob,
        size: blob.size,
        lastAccess: now,
        cachedAt: now,
        mime,
        ...(etag ? { etag } : {}),
      };
      const prev = mediaMem.get(fullKey);
      if (prev) mediaMemBytes = Math.max(0, mediaMemBytes - prev.size);
      mediaMem.set(fullKey, entry);
      mediaMemBytes += entry.size;
      trimMediaMem(MEDIA_MEM_CAP_BYTES);

      pendingMediaWrites.set(fullKey, entry);
      try {
        const db = await getMediaDb();
        if (!db) return;
        let estimate: StorageEstimate | undefined;
        try {
          estimate = await getCachedStorageEstimate();
        } catch {
          /* Storage estimates are optional. */
        }
        if (pendingMediaWrites.get(fullKey) !== entry) return;
        const tx = db.transaction(["meta", "blobs"], "readwrite");
        const metaStore = tx.objectStore("meta");
        const blobsStore = tx.objectStore("blobs");
        const metaRecord: MediaMetaRecord = {
          key: fullKey,
          scope: scopeKey,
          size: blob.size,
          lastAccess: now,
          cachedAt: now,
          mime,
          ...(etag ? { etag } : {}),
        };
        const [before, prior] = await Promise.all([mediaTotal(metaStore), idbReq(metaStore.get(fullKey))]);
        const budget = mediaBudgetBytes(estimate, before);
        if (budget <= 0 || blob.size > budget) return;
        let total = before - (prior?.size ?? 0) + blob.size;
        metaStore.put(metaRecord);
        blobsStore.put({ key: fullKey, blob } satisfies MediaBlobRecord);
        if (total > budget) {
          await new Promise<void>((resolve, reject) => {
            const req = metaStore.index("lastAccess").openCursor();
            req.onsuccess = () => {
              const cursor = req.result;
              if (!cursor || total <= budget) return resolve();
              if (cursor.primaryKey !== fullKey) {
                total -= cursor.value.size;
                cursor.delete();
                blobsStore.delete(cursor.primaryKey);
              }
              cursor.continue();
            };
            req.onerror = () => reject(req.error);
          });
        }
        metaStore.put({ key: MEDIA_TOTAL_KEY, total });
        await idbTxDone(tx);
      } catch {
        /* QuotaExceededError: keep bounded memory cache */
      } finally {
        if (pendingMediaWrites.get(fullKey) === entry) pendingMediaWrites.delete(fullKey);
      }
    },

    async touchMedia(scope, key, extra) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${key}`;
      const now = Date.now();
      const etag = extra?.etag?.trim() || undefined;
      const mem = mediaMem.get(fullKey);
      if (mem) {
        mem.cachedAt = now;
        mem.lastAccess = now;
        if (etag) mem.etag = etag;
      }
      const db = await getMediaDb();
      if (!db) return;
      try {
        const tx = db.transaction("meta", "readwrite");
        const meta = tx.objectStore("meta");
        const current = (await idbReq(meta.get(fullKey))) as MediaMetaRecord | undefined;
        if (current) {
          meta.put({
            ...current,
            cachedAt: now,
            lastAccess: now,
            ...(etag ? { etag } : {}),
          });
        }
        await idbTxDone(tx);
      } catch {
        /* best-effort metadata refresh */
      }
    },

    peekKnowledge<T>(scope: CacheScope, key: string): T | null {
      const fullKey = `${cacheScopeKey(scope)}|${key}`;
      const hit = knowledgeMem.get(fullKey);
      if (!hit) return null;
      if (Date.now() - hit.cachedAt > MAX_KNOWLEDGE_AGE_MS) {
        knowledgeMem.delete(fullKey);
        return null;
      }
      hit.lastAccess = Date.now();
      return hit.data as T;
    },

    async getKnowledge<T>(scope: CacheScope, key: string): Promise<T | null> {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${key}`;
      const now = Date.now();
      const mem = knowledgeMem.get(fullKey);
      if (mem) {
        if (now - mem.cachedAt > MAX_KNOWLEDGE_AGE_MS) {
          knowledgeMem.delete(fullKey);
        } else {
          mem.lastAccess = now;
          return mem.data as T;
        }
      }
      const db = await getKnowledgeDb();
      if (!db) return null;
      try {
        const tx = db.transaction("docs", "readonly");
        const rec = (await idbReq(tx.objectStore("docs").get(fullKey))) as KnowledgeMemEntry | undefined;
        if (!rec || rec.scope !== scopeKey || now - rec.cachedAt > MAX_KNOWLEDGE_AGE_MS) return null;
        const entry: KnowledgeMemEntry = { ...rec, lastAccess: now };
        knowledgeMem.delete(fullKey);
        knowledgeMem.set(fullKey, entry);
        trimKnowledgeMem();
        return rec.data as T;
      } catch {
        return null;
      }
    },

    async putKnowledge(scope: CacheScope, key: string, data: unknown): Promise<void> {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${key}`;
      const now = Date.now();
      const entry: KnowledgeMemEntry = { key: fullKey, scope: scopeKey, data, cachedAt: now, lastAccess: now };
      knowledgeMem.delete(fullKey);
      knowledgeMem.set(fullKey, entry);
      trimKnowledgeMem();
      const db = await getKnowledgeDb();
      if (!db) return;
      try {
        const tx = db.transaction("docs", "readwrite");
        const store = tx.objectStore("docs");
        store.put(entry);
        const count = (await idbReq(store.count())) as number;
        if (count > MAX_CACHED_KNOWLEDGE) {
          let toEvict = count - MAX_CACHED_KNOWLEDGE;
          await new Promise<void>((resolve, reject) => {
            const req = store.index("lastAccess").openKeyCursor();
            req.onsuccess = () => {
              const cursor = req.result;
              if (!cursor || toEvict <= 0) {
                resolve();
                return;
              }
              if (cursor.primaryKey !== fullKey) {
                store.delete(cursor.primaryKey);
                toEvict--;
              }
              cursor.continue();
            };
            req.onerror = () => reject(req.error);
          });
        }
        await idbTxDone(tx);
      } catch {
        /* QuotaExceededError: keep bounded memory cache */
      }
    },

    peekCompanionSummaries(scope) {
      const scopeKey = cacheScopeKey(scope);
      const mem = companionSummariesMem.get(scopeKey);
      if (!mem) return null;
      const now = Date.now();
      if (now - mem.cachedAt > MAX_COMPANION_AGE_MS) {
        companionSummariesMem.delete(scopeKey);
        return null;
      }
      mem.lastAccess = now;
      return mem;
    },

    async getCompanionSummaries(scope) {
      const scopeKey = cacheScopeKey(scope);
      const now = Date.now();
      const mem = companionSummariesMem.get(scopeKey);
      if (mem) {
        if (now - mem.cachedAt > MAX_COMPANION_AGE_MS) {
          companionSummariesMem.delete(scopeKey);
          const db = await getCompanionDb();
          if (db) deleteKeyBestEffort(db, COMPANION_STORE_SUMMARIES, scopeKey);
          return null;
        }
        mem.lastAccess = now;
        return mem;
      }
      const db = await getCompanionDb();
      if (!db) return null;
      try {
        const tx = db.transaction(COMPANION_STORE_SUMMARIES, "readonly");
        const raw = await idbReq(tx.objectStore(COMPANION_STORE_SUMMARIES).get(scopeKey));
        if (!raw) return null;
        const parsed = CachedCompanionSummariesSchema.safeParse(raw);
        if (!parsed.success || now - parsed.data.cachedAt > MAX_COMPANION_AGE_MS) {
          deleteKeyBestEffort(db, COMPANION_STORE_SUMMARIES, scopeKey);
          return null;
        }
        const entry = {
          scope: parsed.data.scope,
          companions: parsed.data.companions,
          primaryCompanionId: parsed.data.primaryCompanionId,
          companionDefaults: parsed.data.companionDefaults,
          cachedAt: parsed.data.cachedAt,
          key: scopeKey,
          lastAccess: now,
        };
        companionSummariesMem.set(scopeKey, entry);
        trimCompanionMap(companionSummariesMem);
        return entry;
      } catch {
        return null;
      }
    },

    async putCompanionSummaries(scope, record) {
      const scopeKey = cacheScopeKey(scope);
      const now = Date.now();
      const full = {
        scope: scopeKey,
        companions: [...record.companions],
        primaryCompanionId: record.primaryCompanionId,
        companionDefaults: record.companionDefaults,
        cachedAt: now,
        key: scopeKey,
        lastAccess: now,
      };
      companionSummariesMem.set(scopeKey, full);
      trimCompanionMap(companionSummariesMem);
      broadcastCompanionSync({ kind: "summaries", scopeKey });
      const db = await getCompanionDb();
      if (!db) return;
      try {
        const tx = db.transaction(COMPANION_STORE_SUMMARIES, "readwrite");
        const store = tx.objectStore(COMPANION_STORE_SUMMARIES);
        store.put(full);
        await trimIdbStoreByLastAccess(store, scopeKey, MAX_CACHED_COMPANION_RECORDS);
        await idbTxDone(tx);
      } catch {
        /* QuotaExceededError: memory cache remains valid */
      }
    },

    peekCompanionMessages(scope, companionId) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${companionId}`;
      const mem = companionMessagesMem.get(fullKey);
      if (!mem) return null;
      const now = Date.now();
      if (now - mem.cachedAt > MAX_COMPANION_AGE_MS) {
        companionMessagesMem.delete(fullKey);
        return null;
      }
      mem.lastAccess = now;
      return mem;
    },

    async getCompanionMessages(scope, companionId) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${companionId}`;
      const now = Date.now();
      const mem = companionMessagesMem.get(fullKey);
      if (mem) {
        if (now - mem.cachedAt > MAX_COMPANION_AGE_MS) {
          companionMessagesMem.delete(fullKey);
          const db = await getCompanionDb();
          if (db) deleteKeyBestEffort(db, COMPANION_STORE_MESSAGES, fullKey);
          return null;
        }
        mem.lastAccess = now;
        return mem;
      }
      const db = await getCompanionDb();
      if (!db) return null;
      try {
        const tx = db.transaction(COMPANION_STORE_MESSAGES, "readonly");
        const raw = await idbReq(tx.objectStore(COMPANION_STORE_MESSAGES).get(fullKey));
        if (!raw) return null;
        const parsed = CachedCompanionMessagesSchema.safeParse(raw);
        if (!parsed.success || parsed.data.scope !== scopeKey || now - parsed.data.cachedAt > MAX_COMPANION_AGE_MS) {
          deleteKeyBestEffort(db, COMPANION_STORE_MESSAGES, fullKey);
          return null;
        }
        const entry = {
          scope: parsed.data.scope,
          companionId: parsed.data.companionId,
          messages: parsed.data.messages.slice(-MAX_CACHED_COMPANION_MESSAGES),
          hasMore: parsed.data.hasMore,
          oldestSeq: parsed.data.oldestSeq,
          newestSeq: parsed.data.newestSeq,
          cachedAt: parsed.data.cachedAt,
          key: fullKey,
          lastAccess: now,
        };
        companionMessagesMem.set(fullKey, entry);
        trimCompanionMap(companionMessagesMem);
        return entry;
      } catch {
        return null;
      }
    },

    async putCompanionMessages(scope, record) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${record.companionId}`;
      const now = Date.now();
      const sorted = [...record.messages].sort((a, b) => a.seq - b.seq);
      const truncated = sorted.length > MAX_CACHED_COMPANION_MESSAGES;
      const capped = truncated ? sorted.slice(-MAX_CACHED_COMPANION_MESSAGES) : sorted;
      const full = {
        scope: scopeKey,
        companionId: record.companionId,
        messages: capped,
        hasMore: truncated ? true : record.hasMore,
        oldestSeq: capped[0]?.seq ?? record.oldestSeq,
        newestSeq: capped.at(-1)?.seq ?? record.newestSeq,
        cachedAt: now,
        key: fullKey,
        lastAccess: now,
      };
      companionMessagesMem.set(fullKey, full);
      trimCompanionMap(companionMessagesMem);
      broadcastCompanionSync({ kind: "messages", scopeKey, companionId: record.companionId });
      const db = await getCompanionDb();
      if (!db) return;
      try {
        const tx = db.transaction(COMPANION_STORE_MESSAGES, "readwrite");
        const store = tx.objectStore(COMPANION_STORE_MESSAGES);
        store.put(full);
        await new Promise<void>((resolve, reject) => {
          let kept = 0;
          const req = store.index("lastAccess").openKeyCursor(null, "prev");
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) {
              resolve();
              return;
            }
            kept++;
            if (kept > MAX_CACHED_COMPANION_RECORDS && cursor.primaryKey !== fullKey) {
              store.delete(cursor.primaryKey);
            }
            cursor.continue();
          };
          req.onerror = () => reject(req.error);
        });
        await idbTxDone(tx);
      } catch {
        /* QuotaExceededError: keep memory cache */
      }
    },

    peekCompanionMatters(scope, companionId) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${companionId}`;
      const mem = companionMattersMem.get(fullKey);
      if (!mem) return null;
      const now = Date.now();
      if (now - mem.cachedAt > MAX_COMPANION_AGE_MS) {
        companionMattersMem.delete(fullKey);
        return null;
      }
      mem.lastAccess = now;
      return mem;
    },

    async getCompanionMatters(scope, companionId) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${companionId}`;
      const now = Date.now();
      const mem = companionMattersMem.get(fullKey);
      if (mem) {
        if (now - mem.cachedAt > MAX_COMPANION_AGE_MS) {
          companionMattersMem.delete(fullKey);
          const db = await getCompanionDb();
          if (db) deleteKeyBestEffort(db, COMPANION_STORE_MATTERS, fullKey);
          return null;
        }
        mem.lastAccess = now;
        return mem;
      }
      const db = await getCompanionDb();
      if (!db) return null;
      try {
        const tx = db.transaction(COMPANION_STORE_MATTERS, "readonly");
        const raw = await idbReq(tx.objectStore(COMPANION_STORE_MATTERS).get(fullKey));
        if (!raw) return null;
        const parsed = CachedCompanionMattersSchema.safeParse(raw);
        if (!parsed.success || parsed.data.scope !== scopeKey || now - parsed.data.cachedAt > MAX_COMPANION_AGE_MS) {
          deleteKeyBestEffort(db, COMPANION_STORE_MATTERS, fullKey);
          return null;
        }
        const entry = {
          scope: parsed.data.scope,
          companionId: parsed.data.companionId,
          matters: parsed.data.matters,
          cachedAt: parsed.data.cachedAt,
          key: fullKey,
          lastAccess: now,
        };
        companionMattersMem.set(fullKey, entry);
        trimCompanionMap(companionMattersMem);
        return entry;
      } catch {
        return null;
      }
    },

    async putCompanionMatters(scope, companionId, matters) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${companionId}`;
      const now = Date.now();
      const activeMatters = matters.filter((m) => m.status === "active" || m.status === "blocked");
      const full = {
        scope: scopeKey,
        companionId,
        matters: activeMatters,
        cachedAt: now,
        key: fullKey,
        lastAccess: now,
      };
      companionMattersMem.set(fullKey, full);
      trimCompanionMap(companionMattersMem);
      broadcastCompanionSync({ kind: "matters", scopeKey, companionId });
      const db = await getCompanionDb();
      if (!db) return;
      try {
        const tx = db.transaction(COMPANION_STORE_MATTERS, "readwrite");
        const store = tx.objectStore(COMPANION_STORE_MATTERS);
        store.put(full);
        await trimIdbStoreByLastAccess(store, fullKey, MAX_CACHED_COMPANION_RECORDS);
        await idbTxDone(tx);
      } catch {
        /* QuotaExceededError */
      }
    },

    peekCompanionHotMemory(scope, companionId) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${companionId}`;
      const mem = companionMemoryMem.get(fullKey);
      if (!mem) return null;
      const now = Date.now();
      if (now - mem.cachedAt > MAX_COMPANION_AGE_MS) {
        companionMemoryMem.delete(fullKey);
        return null;
      }
      mem.lastAccess = now;
      return mem;
    },

    async getCompanionHotMemory(scope, companionId) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${companionId}`;
      const now = Date.now();
      const mem = companionMemoryMem.get(fullKey);
      if (mem) {
        if (now - mem.cachedAt > MAX_COMPANION_AGE_MS) {
          companionMemoryMem.delete(fullKey);
          const db = await getCompanionDb();
          if (db) deleteKeyBestEffort(db, COMPANION_STORE_MEMORY, fullKey);
          return null;
        }
        mem.lastAccess = now;
        return mem;
      }
      const db = await getCompanionDb();
      if (!db) return null;
      try {
        const tx = db.transaction(COMPANION_STORE_MEMORY, "readonly");
        const raw = await idbReq(tx.objectStore(COMPANION_STORE_MEMORY).get(fullKey));
        if (!raw) return null;
        const parsed = CachedCompanionHotMemorySchema.safeParse(raw);
        if (!parsed.success || parsed.data.scope !== scopeKey || now - parsed.data.cachedAt > MAX_COMPANION_AGE_MS) {
          deleteKeyBestEffort(db, COMPANION_STORE_MEMORY, fullKey);
          return null;
        }
        const entry = {
          scope: parsed.data.scope,
          companionId: parsed.data.companionId,
          markdown: parsed.data.markdown,
          overview: parsed.data.overview ?? null,
          updatedAt: parsed.data.updatedAt,
          cachedAt: parsed.data.cachedAt,
          key: fullKey,
          lastAccess: now,
        };
        companionMemoryMem.set(fullKey, entry);
        trimCompanionMap(companionMemoryMem);
        return entry;
      } catch {
        return null;
      }
    },

    async putCompanionHotMemory(scope, record) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${record.companionId}`;
      const now = Date.now();
      const full = {
        scope: scopeKey,
        companionId: record.companionId,
        markdown: record.markdown,
        overview: record.overview ?? null,
        updatedAt: record.updatedAt,
        cachedAt: now,
        key: fullKey,
        lastAccess: now,
      };
      companionMemoryMem.set(fullKey, full);
      trimCompanionMap(companionMemoryMem);
      broadcastCompanionSync({ kind: "memory", scopeKey, companionId: record.companionId });
      const db = await getCompanionDb();
      if (!db) return;
      try {
        const tx = db.transaction(COMPANION_STORE_MEMORY, "readwrite");
        const store = tx.objectStore(COMPANION_STORE_MEMORY);
        store.put(full);
        await trimIdbStoreByLastAccess(store, fullKey, MAX_CACHED_COMPANION_RECORDS);
        await idbTxDone(tx);
      } catch {
        /* QuotaExceededError */
      }
    },

    peekCompanionDraft(scope, companionId) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${companionId}`;
      const mem = companionDraftsMem.get(fullKey);
      if (!mem) return null;
      const now = Date.now();
      if (now - mem.cachedAt > MAX_COMPANION_AGE_MS) {
        companionDraftsMem.delete(fullKey);
        return null;
      }
      mem.lastAccess = now;
      return mem.draft;
    },

    async getCompanionDraft(scope, companionId) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${companionId}`;
      const now = Date.now();
      const mem = companionDraftsMem.get(fullKey);
      if (mem) {
        if (now - mem.cachedAt > MAX_COMPANION_AGE_MS) {
          companionDraftsMem.delete(fullKey);
          const db = await getCompanionDb();
          if (db) deleteKeyBestEffort(db, COMPANION_STORE_DRAFTS, fullKey);
          return null;
        }
        mem.lastAccess = now;
        return mem.draft;
      }
      const db = await getCompanionDb();
      if (!db) return null;
      try {
        const tx = db.transaction(COMPANION_STORE_DRAFTS, "readonly");
        const raw = await idbReq(tx.objectStore(COMPANION_STORE_DRAFTS).get(fullKey));
        if (!raw) return null;
        const parsed = CachedCompanionDraftRecordSchema.safeParse(raw);
        if (!parsed.success || parsed.data.scope !== scopeKey || now - parsed.data.cachedAt > MAX_COMPANION_AGE_MS) {
          deleteKeyBestEffort(db, COMPANION_STORE_DRAFTS, fullKey);
          return null;
        }
        companionDraftsMem.set(fullKey, {
          key: fullKey,
          scope: scopeKey,
          companionId: parsed.data.companionId,
          draft: parsed.data.draft,
          cachedAt: parsed.data.cachedAt,
          lastAccess: now,
        });
        trimCompanionMap(companionDraftsMem);
        return parsed.data.draft;
      } catch {
        return null;
      }
    },

    async putCompanionDraft(scope, draft) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${draft.companionId}`;
      const now = Date.now();
      const normalized = CompanionLocalDraft.parse(draft);
      const rec = {
        key: fullKey,
        scope: scopeKey,
        companionId: normalized.companionId,
        draft: normalized,
        cachedAt: now,
        lastAccess: now,
      };
      companionDraftsMem.set(fullKey, rec);
      trimCompanionMap(companionDraftsMem);
      broadcastCompanionSync({ kind: "draft", scopeKey, companionId: normalized.companionId, draft: normalized });
      const db = await getCompanionDb();
      if (!db) return;
      try {
        const tx = db.transaction(COMPANION_STORE_DRAFTS, "readwrite");
        const store = tx.objectStore(COMPANION_STORE_DRAFTS);
        store.put(rec);
        await trimIdbStoreByLastAccess(store, fullKey, MAX_CACHED_COMPANION_RECORDS);
        await idbTxDone(tx);
      } catch {
        /* QuotaExceededError */
      }
    },

    async deleteCompanionDraft(scope, companionId) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${companionId}`;
      companionDraftsMem.delete(fullKey);
      broadcastCompanionSync({ kind: "draft", scopeKey, companionId, draft: null });
      const db = await getCompanionDb();
      if (!db) return;
      try {
        const tx = db.transaction(COMPANION_STORE_DRAFTS, "readwrite");
        tx.objectStore(COMPANION_STORE_DRAFTS).delete(fullKey);
        await idbTxDone(tx);
      } catch {
        /* ignore */
      }
    },

    peekCompanionOutbox(scope, companionId) {
      const scopeKey = cacheScopeKey(scope);
      const items: CompanionOutboxItem[] = [];
      for (const rec of companionOutboxMem.values()) {
        if (rec.scope !== scopeKey) continue;
        if (companionId !== undefined && rec.companionId !== companionId) continue;
        items.push(rec.item);
      }
      return items.sort((a, b) => a.createdAt - b.createdAt);
    },

    async getCompanionOutbox(scope, companionId) {
      const scopeKey = cacheScopeKey(scope);
      const db = await getCompanionDb();
      if (db) {
        try {
          const tx = db.transaction(COMPANION_STORE_OUTBOX, "readonly");
          const store = tx.objectStore(COMPANION_STORE_OUTBOX);
          const rows = (await idbReq(store.index("scope").getAll(scopeKey))) as unknown[];
          const now = Date.now();
          for (const raw of rows) {
            if (!raw) continue;
            const parsed = CachedCompanionOutboxRecordSchema.safeParse(raw);
            if (!parsed.success || parsed.data.scope !== scopeKey || parsed.data.item.status === "accepted") {
              const rawKey =
                typeof raw === "object" &&
                raw !== null &&
                "key" in raw &&
                typeof (raw as { key: unknown }).key === "string"
                  ? (raw as { key: string }).key
                  : null;
              if (rawKey) deleteKeyBestEffort(db, COMPANION_STORE_OUTBOX, rawKey);
              continue;
            }
            const fullKey = `${scopeKey}|${parsed.data.commandId}`;
            companionOutboxMem.set(fullKey, {
              key: fullKey,
              scope: scopeKey,
              companionId: parsed.data.companionId,
              commandId: parsed.data.commandId,
              item: parsed.data.item,
              lastAccess: now,
            });
          }
        } catch {
          /* fallback to memory */
        }
      }
      const items: CompanionOutboxItem[] = [];
      for (const rec of companionOutboxMem.values()) {
        if (rec.scope !== scopeKey) continue;
        if (companionId !== undefined && rec.companionId !== companionId) continue;
        items.push(rec.item);
      }
      return items.sort((a, b) => a.createdAt - b.createdAt);
    },

    async getCompanionOutboxItem(scope, commandId) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${commandId}`;
      const mem = companionOutboxMem.get(fullKey);
      if (mem) return mem.item;
      const db = await getCompanionDb();
      if (!db) return null;
      try {
        const tx = db.transaction(COMPANION_STORE_OUTBOX, "readonly");
        const raw = await idbReq(tx.objectStore(COMPANION_STORE_OUTBOX).get(fullKey));
        if (!raw) return null;
        const parsed = CachedCompanionOutboxRecordSchema.safeParse(raw);
        if (!parsed.success || parsed.data.scope !== scopeKey || parsed.data.item.status === "accepted") {
          deleteKeyBestEffort(db, COMPANION_STORE_OUTBOX, fullKey);
          return null;
        }
        companionOutboxMem.set(fullKey, {
          key: fullKey,
          scope: scopeKey,
          companionId: parsed.data.companionId,
          commandId: parsed.data.commandId,
          item: parsed.data.item,
          lastAccess: Date.now(),
        });
        return parsed.data.item;
      } catch {
        return null;
      }
    },

    async putCompanionOutboxItem(scope, item) {
      const scopeKey = cacheScopeKey(scope);
      const normalized = CompanionOutboxItem.parse(item);
      const fullKey = `${scopeKey}|${normalized.commandId}`;
      const now = Date.now();
      const rec = {
        key: fullKey,
        scope: scopeKey,
        companionId: normalized.companionId,
        commandId: normalized.commandId,
        item: normalized,
        lastAccess: now,
      };
      companionOutboxMem.set(fullKey, rec);
      trimCompanionMap(companionOutboxMem);
      broadcastCompanionSync({ kind: "outbox", scopeKey, commandId: normalized.commandId, item: normalized });
      const db = await getCompanionDb();
      if (!db) return;
      try {
        const tx = db.transaction(COMPANION_STORE_OUTBOX, "readwrite");
        const store = tx.objectStore(COMPANION_STORE_OUTBOX);
        store.put(rec);
        await trimIdbStoreByLastAccess(store, fullKey, MAX_CACHED_COMPANION_RECORDS);
        await idbTxDone(tx);
      } catch {
        /* QuotaExceededError */
      }
    },

    async deleteCompanionOutboxItem(scope, commandId) {
      const scopeKey = cacheScopeKey(scope);
      const fullKey = `${scopeKey}|${commandId}`;
      companionOutboxMem.delete(fullKey);
      broadcastCompanionSync({ kind: "outbox", scopeKey, commandId, item: null });
      const db = await getCompanionDb();
      if (!db) return;
      try {
        const tx = db.transaction(COMPANION_STORE_OUTBOX, "readwrite");
        tx.objectStore(COMPANION_STORE_OUTBOX).delete(fullKey);
        await idbTxDone(tx);
      } catch {
        /* ignore */
      }
    },

    onCompanionCacheUpdated(listener) {
      companionUpdateListeners.add(listener);
      return () => companionUpdateListeners.delete(listener);
    },

    async purgeScope(scope) {
      readGeneration++;
      const scopeKey = cacheScopeKey(scope);
      dropMemScope(scopeKey);
      for (const l of purgeListeners) l(scopeKey);
      try {
        channel?.postMessage({ type: "purge-scope", scopeKey });
      } catch {
        /* ignore */
      }
      const deleteFromStores = async (db: IDBDatabase | null, storeNames: readonly string[]) => {
        if (!db) return;
        try {
          const tx = db.transaction([...storeNames], "readwrite");
          await Promise.all(
            storeNames.map(async (storeName) => {
              const store = tx.objectStore(storeName);
              const keys = (await idbReq(store.index("scope").getAllKeys(scopeKey))) as IDBValidKey[];
              for (const k of keys) store.delete(k);
            }),
          );
          await idbTxDone(tx);
        } catch {
          /* ignore */
        }
      };
      const [convDb, treeDb, knowledgeDb, companionDb] = await Promise.all([
        getConvDb(),
        getTreeDb(),
        getKnowledgeDb(),
        getCompanionDb(),
      ]);
      await Promise.all([
        deleteFromStores(convDb, ["conversations"]),
        deleteMediaScopes(scopeKey),
        deleteFromStores(treeDb, ["trees"]),
        deleteFromStores(knowledgeDb, ["docs"]),
        deleteFromStores(companionDb, COMPANION_ALL_STORES),
      ]);
    },

    async purgeAll() {
      readGeneration++;
      convMem.clear();
      convIdbTouchedAt.clear();
      mediaMem.clear();
      pendingMediaWrites.clear();
      treeMem.clear();
      knowledgeMem.clear();
      companionSummariesMem.clear();
      companionMessagesMem.clear();
      companionMattersMem.clear();
      companionMemoryMem.clear();
      companionDraftsMem.clear();
      companionOutboxMem.clear();
      mediaMemBytes = 0;
      for (const l of purgeListeners) l("*");
      try {
        channel?.postMessage({ type: "purge-all" });
      } catch {
        /* ignore */
      }
      const clearStores = async (db: IDBDatabase | null, storeNames: readonly string[]) => {
        if (!db) return;
        try {
          const tx = db.transaction([...storeNames], "readwrite");
          for (const name of storeNames) tx.objectStore(name).clear();
          await idbTxDone(tx);
        } catch {
          /* ignore */
        }
      };
      const [convDb, mediaDb, treeDb, knowledgeDb, companionDb] = await Promise.all([
        getConvDb(),
        getMediaDb(),
        getTreeDb(),
        getKnowledgeDb(),
        getCompanionDb(),
      ]);
      await Promise.all([
        clearStores(convDb, ["conversations"]),
        clearStores(mediaDb, ["meta", "blobs"]),
        clearStores(treeDb, ["trees"]),
        clearStores(knowledgeDb, ["docs"]),
        clearStores(companionDb, COMPANION_ALL_STORES),
      ]);
    },

    async sweepStaleScopes(keepScopeKeys) {
      for (const [key, entry] of pendingMediaWrites)
        if (!keepScopeKeys.has(entry.scope)) pendingMediaWrites.delete(key);
      for (const [k, v] of convMem) if (!keepScopeKeys.has(v.scope)) convMem.delete(k);
      for (const [k, v] of treeMem) if (!keepScopeKeys.has(v.scope)) treeMem.delete(k);
      for (const [k, v] of knowledgeMem) if (!keepScopeKeys.has(v.scope)) knowledgeMem.delete(k);
      for (const [k, v] of companionSummariesMem) if (!keepScopeKeys.has(v.scope)) companionSummariesMem.delete(k);
      for (const [k, v] of companionMessagesMem) if (!keepScopeKeys.has(v.scope)) companionMessagesMem.delete(k);
      for (const [k, v] of companionMattersMem) if (!keepScopeKeys.has(v.scope)) companionMattersMem.delete(k);
      for (const [k, v] of companionMemoryMem) if (!keepScopeKeys.has(v.scope)) companionMemoryMem.delete(k);
      for (const [k, v] of companionDraftsMem) if (!keepScopeKeys.has(v.scope)) companionDraftsMem.delete(k);
      for (const [k, v] of companionOutboxMem) if (!keepScopeKeys.has(v.scope)) companionOutboxMem.delete(k);
      for (const [k, v] of mediaMem) {
        if (!keepScopeKeys.has(v.scope)) {
          mediaMem.delete(k);
          mediaMemBytes = Math.max(0, mediaMemBytes - v.size);
        }
      }

      const sweepStores = async (db: IDBDatabase | null, storeNames: readonly string[]) => {
        if (!db) return;
        try {
          const tx = db.transaction([...storeNames], "readwrite");
          await Promise.all(
            storeNames.map(
              (storeName) =>
                new Promise<void>((resolve, reject) => {
                  const store = tx.objectStore(storeName);
                  const req = store.index("scope").openKeyCursor();
                  req.onsuccess = () => {
                    const cursor = req.result;
                    if (!cursor) {
                      resolve();
                      return;
                    }
                    if (typeof cursor.key === "string" && !keepScopeKeys.has(cursor.key)) {
                      store.delete(cursor.primaryKey);
                    }
                    cursor.continue();
                  };
                  req.onerror = () => reject(req.error);
                }),
            ),
          );
          await idbTxDone(tx);
        } catch {
          /* ignore */
        }
      };

      const [convDb, treeDb, knowledgeDb, companionDb] = await Promise.all([
        getConvDb(),
        getTreeDb(),
        getKnowledgeDb(),
        getCompanionDb(),
      ]);
      await Promise.all([
        sweepStores(convDb, ["conversations"]),
        deleteMediaScopes(null, keepScopeKeys),
        sweepStores(treeDb, ["trees"]),
        sweepStores(knowledgeDb, ["docs"]),
        sweepStores(companionDb, COMPANION_ALL_STORES),
      ]);
    },

    onScopePurged(listener) {
      purgeListeners.add(listener);
      return () => purgeListeners.delete(listener);
    },

    close() {
      convIdbTouchedAt.clear();
      pendingMediaWrites.clear();
      channel?.close();
      channel = null;
      purgeListeners.clear();
      companionUpdateListeners.clear();
      const cDb = convDbPromise;
      const mDb = mediaDbPromise;
      const tDb = treeDbPromise;
      const kDb = knowledgeDbPromise;
      const pDb = companionDbPromise;
      convDbPromise = null;
      mediaDbPromise = null;
      treeDbPromise = null;
      knowledgeDbPromise = null;
      companionDbPromise = null;
      void cDb?.then((db) => db?.close()).catch(() => {});
      void mDb?.then((db) => db?.close()).catch(() => {});
      void tDb?.then((db) => db?.close()).catch(() => {});
      void kDb?.then((db) => db?.close()).catch(() => {});
      void pDb?.then((db) => db?.close()).catch(() => {});
    },
  };
}

export interface ReceiptReader {
  getReceipt?(commandId: string, signal?: AbortSignal): Promise<Receipt | null>;
}

/**
 * Reconciles an `unconfirmed` CompanionOutboxItem via `HostClient.getReceipt(commandId)` (`GET /api/receipts/:id`)
 * before ever permitting an explicit user-confirmed retry. Never silently re-sends `unconfirmed` sends.
 */
export async function reconcileCompanionOutboxItem(
  cache: ClientCacheStorage,
  scope: CacheScope,
  client: ReceiptReader,
  commandId: string,
  signal?: AbortSignal,
): Promise<CompanionOutboxItem | null> {
  const existing = await cache.getCompanionOutboxItem?.(scope, commandId);
  if (!existing) return null;
  if (existing.status !== "unconfirmed" && existing.status !== "sending") return existing;
  if (!client.getReceipt) {
    throw new Error("HostClient.getReceipt is required to reconcile unconfirmed outbox items");
  }
  const receipt = await client.getReceipt(commandId, signal);
  const now = Date.now();
  let next: CompanionOutboxItem;
  if (receipt) {
    if (receipt.status === "accepted") {
      next = {
        ...existing,
        status: "accepted",
        receipt,
        reconciledAt: now,
        updatedAt: now,
        canExplicitRetry: false,
        errorCode: null,
        errorMessage: null,
      };
    } else {
      next = {
        ...existing,
        status: receipt.error?.code === "outcome_unknown" ? "unconfirmed" : "rejected",
        receipt,
        reconciledAt: now,
        updatedAt: now,
        canExplicitRetry: false,
        errorCode: receipt.error?.code ?? "rejected",
        errorMessage: receipt.error?.message ?? "Command rejected",
      };
    }
  } else {
    // 404 receipt_not_found: Host never committed this commandId; explicit user-confirmed retry is now permitted.
    next = {
      ...existing,
      status: "unconfirmed",
      reconciledAt: now,
      updatedAt: now,
      canExplicitRetry: true,
    };
  }
  if (next.status === "accepted") await cache.deleteCompanionOutboxItem?.(scope, commandId);
  else await cache.putCompanionOutboxItem?.(scope, next);
  return next;
}

export async function reconcileUnconfirmedCompanionOutbox(
  cache: ClientCacheStorage,
  scope: CacheScope,
  client: ReceiptReader,
  companionId?: string,
  signal?: AbortSignal,
): Promise<CompanionOutboxItem[]> {
  const items = (await cache.getCompanionOutbox?.(scope, companionId)) ?? [];
  const results: CompanionOutboxItem[] = [];
  for (const item of items) {
    if (item.status === "unconfirmed" || item.status === "sending") {
      const updated = await reconcileCompanionOutboxItem(cache, scope, client, item.commandId, signal);
      if (updated) results.push(updated);
    } else {
      results.push(item);
    }
  }
  return results;
}

const RTT_CONSTRAINED_ENTER_MS = 250;
const RTT_CONSTRAINED_EXIT_MS = 120;

export function isLoopbackUrl(url: string): boolean {
  const raw = url.trim();
  const candidate = raw || (typeof globalThis.location?.origin === "string" ? globalThis.location.origin : "");
  if (!candidate) return false;
  try {
    const { hostname } = new URL(candidate);
    const h = hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  } catch {
    return false;
  }
}

/**
 * Infers the direct route kind (`"tailscale"` or `"lan"`) for a same-origin or explicit non-loopback
 * Host URL so phone H5 over Tailscale Serve / LAN / custom HTTPS never falls back to `"local"` budgets.
 * Returns `null` for true loopback URLs (`127.0.0.1`, `localhost`, `::1`) or synthetic bare hostnames.
 */
export function inferDirectRouteKind(url: string): RouteKind | null {
  const raw = url.trim();
  const candidate = raw || (typeof globalThis.location?.origin === "string" ? globalThis.location.origin : "");
  if (!candidate) return null;
  try {
    const { hostname } = new URL(candidate);
    const h = hostname.toLowerCase();
    if (h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]") return null;
    if (h.endsWith(".ts.net") || isTailscaleIpv4Hostname(h)) return "tailscale";
    if (h.includes(".") || h.includes(":")) return "lan";
    return null;
  } catch {
    return null;
  }
}

/**
 * Detect network/route profile for SSE coalescing, ResourceCache stale windows, and media concurrency throttling.
 * Combines route kind, Network Information API hints, and observed HTTP RTT (with 250ms/120ms hysteresis)
 * so Safari/iOS and Tailscale DERP adapt even when `navigator.connection` is absent.
 * Loopback hosts (`127.0.0.1` / `localhost` / `::1`) ignore WAN `navigator.connection` hints so a
 * conservative Chromium `"3g"` / proxy reading never throttles local loopback traffic to `constrained`.
 */
export function detectStreamProfile(
  routeKind?: RouteKind | null,
  observedRttMs?: number | null,
  previousProfile?: StreamProfile | null,
  options?: { loopback?: boolean },
): StreamProfile {
  if (!options?.loopback) {
    const conn = (globalThis.navigator as { connection?: { saveData?: boolean; effectiveType?: string } } | undefined)
      ?.connection;
    if (conn?.saveData) return "constrained";
    if (conn?.effectiveType && ["slow-2g", "2g", "3g"].includes(conn.effectiveType)) return "constrained";
  }
  if (typeof observedRttMs === "number" && Number.isFinite(observedRttMs)) {
    if (observedRttMs > RTT_CONSTRAINED_ENTER_MS) return "constrained";
    if (previousProfile === "constrained" && observedRttMs >= RTT_CONSTRAINED_EXIT_MS) return "constrained";
  } else if (routeKind === "relay") {
    return "constrained";
  }
  if (routeKind === "tailscale" || routeKind === "lan" || routeKind === "relay") return "lan";
  return "local";
}

export type MediaPriority = 0 | 1 | 2;

interface QueuedFetch {
  key: string;
  priority: MediaPriority;
  seq: number;
  fetcher: (signal: AbortSignal) => Promise<Blob>;
  scope: CacheScope | null;
  controller: AbortController;
  waiters: {
    resolve: (blob: Blob) => void;
    reject: (err: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }[];
  started: boolean;
}

/**
 * Priority-ordered, deduplicated, abortable media fetch scheduler backed by `ClientCacheStorage`.
 * P0: active lightbox full image, P1: visible thumbnails, P2: offscreen prefetch.
 */
export class MediaFetchScheduler {
  private readonly cache: ClientCacheStorage;
  private readonly queue: QueuedFetch[] = [];
  private readonly byKey = new Map<string, QueuedFetch>();
  private active = 0;
  private seq = 0;
  private constrained: boolean;

  constructor(cache: ClientCacheStorage, options?: { constrained?: boolean }) {
    this.cache = cache;
    this.constrained = options?.constrained ?? detectStreamProfile() === "constrained";
  }

  setConstrained(constrained: boolean) {
    if (this.constrained === constrained) return;
    this.constrained = constrained;
    this.pump();
  }

  private maxConcurrency(): number {
    return this.constrained ? 2 : 5;
  }

  async load(params: {
    scope: CacheScope | null;
    key: string;
    priority: MediaPriority;
    fetcher: (signal: AbortSignal) => Promise<Blob>;
    signal?: AbortSignal;
  }): Promise<Blob> {
    const { scope, key, priority, fetcher, signal } = params;
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const fullKey = `${scope ? cacheScopeKey(scope) : "anon"}|${key}`;
    let task = this.byKey.get(fullKey);
    if (!task && scope) {
      const cached = await this.cache.getMedia(scope, key);
      if (cached) return cached;
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      task = this.byKey.get(fullKey);
    }
    if (task) {
      if (priority < task.priority) {
        task.priority = priority;
        this.sortQueue();
      }
    } else {
      task = {
        key: fullKey,
        priority,
        seq: ++this.seq,
        fetcher,
        scope,
        controller: new AbortController(),
        waiters: [],
        started: false,
      };
      this.byKey.set(fullKey, task);
      this.queue.push(task);
      this.sortQueue();
    }

    const activeTask = task;
    return new Promise<Blob>((resolve, reject) => {
      const waiter: QueuedFetch["waiters"][number] = { resolve, reject, ...(signal ? { signal } : {}) };
      if (signal) {
        const onAbort = () => {
          const idx = activeTask.waiters.indexOf(waiter);
          if (idx >= 0) activeTask.waiters.splice(idx, 1);
          reject(new DOMException("Aborted", "AbortError"));
          // Abort underlying request only when all waiters cancelled.
          if (activeTask.waiters.length === 0) {
            activeTask.controller.abort();
            const qIdx = this.queue.indexOf(activeTask);
            if (qIdx >= 0) this.queue.splice(qIdx, 1);
            this.byKey.delete(fullKey);
          }
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      activeTask.waiters.push(waiter);
      this.pump();
    });
  }

  private sortQueue() {
    this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
  }

  private pump() {
    while (this.active < this.maxConcurrency()) {
      const task = this.queue.shift();
      if (!task) break;
      if (task.waiters.length === 0) {
        this.byKey.delete(task.key);
        continue;
      }
      task.started = true;
      this.active++;
      void task
        .fetcher(task.controller.signal)
        .then((blob) => {
          if (task.scope) {
            const rawKey = task.key.slice(cacheScopeKey(task.scope).length + 1);
            // Persist to IndexedDB asynchronously without holding a network concurrency slot.
            void this.cache.putMedia(task.scope, rawKey, blob).catch(() => {});
          }
          for (const w of task.waiters) {
            if (w.signal && w.onAbort) w.signal.removeEventListener("abort", w.onAbort);
            w.resolve(blob);
          }
          task.waiters.length = 0;
          if (this.byKey.get(task.key) === task) this.byKey.delete(task.key);
        })
        .catch((err) => {
          for (const w of task.waiters) {
            if (w.signal && w.onAbort) w.signal.removeEventListener("abort", w.onAbort);
            w.reject(err);
          }
        })
        .finally(() => {
          this.active--;
          if (this.byKey.get(task.key) === task) this.byKey.delete(task.key);
          this.pump();
        });
    }
  }
}
