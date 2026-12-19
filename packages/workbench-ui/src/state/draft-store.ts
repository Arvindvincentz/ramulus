// Dedicated high-frequency draft persistence (300ms debounced localStorage) + IndexedDB DraftBlobStore
// so typing never triggers synchronous full-UiState serialization, and pending image/file attachments survive reload.
import type { AttachmentRef, ContextCarryPreset, Mention } from "@ramulus/core";

export type DraftMaterial =
  | {
      id: string;
      kind: "image";
      name: string;
      mime: string;
      size: number;
      width?: number | null;
      height?: number | null;
      sha256?: string | null;
      lqip?: string | null;
      localUrl: string;
      blobKey?: string;
      status: "uploading" | "ready" | "error";
      error?: string;
      ref?: AttachmentRef;
      refWorkspaceId?: string;
    }
  | {
      id: string;
      kind: "file";
      name: string;
      mime: string;
      size: number;
      blobKey?: string;
      status: "uploading" | "ready" | "error";
      error?: string;
      ref?: AttachmentRef;
      refWorkspaceId?: string;
    }
  | {
      id: string;
      kind: "snippet";
      name: string;
      content: string;
      sourcePath?: string;
      /** Originating workspace id (preserves exact jump target across worktrees and hostFs). */
      sourceWorkspaceId?: string;
      /** Sibling worktree branch label when the snippet originated from another worktree. */
      sourceBranch?: string | null;
      /** Logical sub-location label when not line-indexed (e.g. JSONPath, PDF page, Diff hunk). */
      locationLabel?: string;
      /** When true, only the path + location reference is emitted into the prompt (no inline code block). */
      referenceOnly?: boolean;
      lineStart?: number;
      lineEnd?: number;
      lineCount: number;
      collapsiblePaste?: boolean;
      pasteMode?: "text" | "code";
      lang?: string | null;
      /** Optional user review annotation attached to this excerpt or quote. */
      note?: string;
      /** Originating surface when quoted from a conversation, history preview, or companion stream. */
      sourceKind?: "file" | "conversation" | "history" | "companion";
      sourceAgentId?: string;
      sourceAgentTitle?: string;
      sourceTurnId?: string;
      sourceTurnIndex?: number;
      sourceRole?: "user" | "assistant" | "companion";
      sourceMessageId?: string;
    }
  | {
      id: string;
      kind: "capture";
      name: string;
      error?: string;
      url?: string;
      selector?: string;
      note?: string;
      localUrl?: string;
      ref?: AttachmentRef;
      refWorkspaceId?: string;
    }
  | {
      id: string;
      kind: "context_bundle";
      sourceAgentId: string;
      sourceTitle: string;
      upToTurnId?: string | null;
      upToTurnIndex: number;
      turnCount: number;
      preset: ContextCarryPreset;
      estimatedTokens: number;
      truncated?: boolean;
      markdown: string;
    };

// ── Debounced Draft Text Persistence ──

function draftsStorageKey(baseKey: string): string {
  return `${baseKey}.drafts`;
}

function draftTokensStorageKey(baseKey: string): string {
  return `${baseKey}.draftTokens`;
}

export function materialsStorageKey(baseKey: string): string {
  return `${baseKey}.materials`;
}

function newDraftStashStorageKey(baseKey: string): string {
  return `${baseKey}.newDraftStash`;
}

export interface StashedNewDraft {
  text: string;
  materials: DraftMaterial[];
  suite?: string | null;
  profile?: string | null;
  /** True when stashed by closing the sole tab in a workspace (restore only on request from the Add menu). */
  requirePrompt?: boolean;
  savedAt: number;
}

const MAX_STASHED_NEW_DRAFTS = 60;

function sanitizeMaterialList(v: unknown): DraftMaterial[] {
  if (!Array.isArray(v) || v.length === 0) return [];
  const cleaned: DraftMaterial[] = [];
  for (const item of v) {
    if (!item || typeof item !== "object") continue;
    const m = item as DraftMaterial;
    if (m.kind === "image") {
      cleaned.push({
        ...m,
        localUrl: m.lqip ?? "",
        status: m.status === "uploading" ? "error" : m.status,
        ...(m.status === "uploading" ? { error: "Interrupted" } : {}),
      });
    } else if (m.kind === "file") {
      cleaned.push({
        ...m,
        status: m.status === "uploading" ? "error" : m.status,
        ...(m.status === "uploading" ? { error: "Interrupted" } : {}),
      });
    } else if (m.kind === "snippet" || m.kind === "capture" || m.kind === "context_bundle") {
      cleaned.push(m);
    }
  }
  return cleaned;
}

export function revokeDraftMaterialUrls(materials: readonly DraftMaterial[] | undefined | null): void {
  if (!materials || materials.length === 0) return;
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  for (const m of materials) {
    if ((m.kind === "image" || m.kind === "capture") && m.localUrl?.startsWith("blob:")) {
      try {
        URL.revokeObjectURL(m.localUrl);
      } catch {
        /* ignore */
      }
    }
  }
}

function compactMaterialsForStorage(list: readonly DraftMaterial[]): DraftMaterial[] {
  return list.map((m) => {
    if (m.kind === "image") {
      // Strip ephemeral blob: URLs; blobs live in IndexedDB DraftBlobStore.
      return { ...m, localUrl: "" };
    }
    if (m.kind === "capture" && m.localUrl && m.localUrl.length > 8192) {
      return { ...m, localUrl: "" };
    }
    return m;
  });
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadPersistedMaterials(baseKey: string | null): Record<string, DraftMaterial[]> {
  const storage = safeLocalStorage();
  if (!baseKey || !storage) return {};
  try {
    const raw = storage.getItem(materialsStorageKey(baseKey));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, DraftMaterial[]> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const cleaned = sanitizeMaterialList(v);
      if (cleaned.length > 0) out[k] = cleaned;
    }
    return out;
  } catch {
    return {};
  }
}

export class DebouncedMaterialsWriter {
  private readonly baseKey: string;
  private readonly delayMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latest: Record<string, DraftMaterial[]> | null = null;

  constructor(baseKey: string, delayMs = 300) {
    this.baseKey = baseKey;
    this.delayMs = delayMs;
  }

  schedule(materials: Record<string, DraftMaterial[]>): void {
    this.latest = materials;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.delayMs);
  }

  flush(): boolean {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const storage = safeLocalStorage();
    if (!this.latest || !storage) return !this.latest;
    const toWrite = this.latest;
    this.latest = null;
    try {
      const compact: Record<string, DraftMaterial[]> = {};
      for (const [k, list] of Object.entries(toWrite)) {
        if (!list.length) continue;
        compact[k] = compactMaterialsForStorage(list);
      }
      if (Object.keys(compact).length === 0) {
        storage.removeItem(materialsStorageKey(this.baseKey));
      } else {
        storage.setItem(materialsStorageKey(this.baseKey), JSON.stringify(compact));
      }
      return true;
    } catch {
      this.latest = toWrite;
      return false;
    }
  }
}

export function loadPersistedDrafts(baseKey: string | null): Record<string, string> {
  const storage = safeLocalStorage();
  if (!baseKey || !storage) return {};
  try {
    const raw = storage.getItem(draftsStorageKey(baseKey));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export class DebouncedDraftWriter {
  private readonly baseKey: string;
  private readonly delayMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latest: Record<string, string> | null = null;

  constructor(baseKey: string, delayMs = 300) {
    this.baseKey = baseKey;
    this.delayMs = delayMs;
  }

  schedule(drafts: Record<string, string>): void {
    this.latest = drafts;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.delayMs);
  }

  flush(): boolean {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const storage = safeLocalStorage();
    if (!this.latest || !storage) return !this.latest;
    const toWrite = this.latest;
    this.latest = null;
    try {
      const compact: Record<string, string> = {};
      for (const [k, v] of Object.entries(toWrite)) {
        if (v) compact[k] = v;
      }
      if (Object.keys(compact).length === 0) {
        storage.removeItem(draftsStorageKey(this.baseKey));
      } else {
        storage.setItem(draftsStorageKey(this.baseKey), JSON.stringify(compact));
      }
      return true;
    } catch {
      this.latest = toWrite;
      return false;
    }
  }
}

export function loadPersistedDraftTokens(baseKey: string | null): Record<string, Mention[]> {
  const storage = safeLocalStorage();
  if (!baseKey || !storage) return {};
  try {
    const raw = storage.getItem(draftTokensStorageKey(baseKey));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, Mention[]> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(v) || v.length === 0) continue;
      const valid: Mention[] = [];
      for (const item of v) {
        if (!item || typeof item !== "object") continue;
        const m = item as Partial<Mention>;
        if (
          (m.kind === "file" ||
            m.kind === "agent" ||
            m.kind === "worktree" ||
            m.kind === "skill" ||
            m.kind === "command") &&
          typeof m.ref === "string" &&
          m.ref.length > 0 &&
          typeof m.label === "string"
        ) {
          valid.push({
            kind: m.kind,
            ref: m.ref,
            label: m.label,
            ...(typeof m.invokeText === "string" && m.invokeText ? { invokeText: m.invokeText } : {}),
            ...(m.gitStatus ? { gitStatus: m.gitStatus } : {}),
          });
        }
      }
      if (valid.length > 0) out[k] = valid;
    }
    return out;
  } catch {
    return {};
  }
}

export class DebouncedDraftTokensWriter {
  private readonly baseKey: string;
  private readonly delayMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latest: Record<string, Mention[]> | null = null;

  constructor(baseKey: string, delayMs = 300) {
    this.baseKey = baseKey;
    this.delayMs = delayMs;
  }

  schedule(tokens: Record<string, Mention[]>): void {
    this.latest = tokens;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.delayMs);
  }

  flush(): boolean {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const storage = safeLocalStorage();
    if (!this.latest || !storage) return !this.latest;
    const toWrite = this.latest;
    this.latest = null;
    try {
      const compact: Record<string, Mention[]> = {};
      for (const [k, list] of Object.entries(toWrite)) {
        if (list.length > 0) compact[k] = list;
      }
      if (Object.keys(compact).length === 0) {
        storage.removeItem(draftTokensStorageKey(this.baseKey));
      } else {
        storage.setItem(draftTokensStorageKey(this.baseKey), JSON.stringify(compact));
      }
      return true;
    } catch {
      this.latest = toWrite;
      return false;
    }
  }
}

export function loadPersistedNewDraftStash(baseKey: string | null): Record<string, StashedNewDraft> {
  const storage = safeLocalStorage();
  if (!baseKey || !storage) return {};
  try {
    const raw = storage.getItem(newDraftStashStorageKey(baseKey));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, StashedNewDraft> = {};
    for (const [wsId, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!wsId || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      const text = typeof rec.text === "string" ? rec.text : "";
      const materials = sanitizeMaterialList(rec.materials);
      if (!text.trim() && materials.length === 0) continue;
      out[wsId] = {
        text,
        materials,
        ...(typeof rec.suite === "string" && rec.suite.trim() ? { suite: rec.suite.trim() } : {}),
        ...(typeof rec.profile === "string" && rec.profile.trim() ? { profile: rec.profile.trim() } : {}),
        ...(rec.requirePrompt === true ? { requirePrompt: true } : {}),
        savedAt: typeof rec.savedAt === "number" && Number.isFinite(rec.savedAt) ? rec.savedAt : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export class DebouncedNewDraftStashWriter {
  private readonly baseKey: string;
  private readonly delayMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latest: Record<string, StashedNewDraft> | null = null;

  constructor(baseKey: string, delayMs = 300) {
    this.baseKey = baseKey;
    this.delayMs = delayMs;
  }

  schedule(stash: Record<string, StashedNewDraft>): void {
    this.latest = stash;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.delayMs);
  }

  flush(): boolean {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const storage = safeLocalStorage();
    if (!this.latest || !storage) return !this.latest;
    const toWrite = this.latest;
    this.latest = null;
    try {
      const entries = Object.entries(toWrite)
        .filter(([, item]) => Boolean(item.text.trim() || item.materials.length > 0))
        .sort((a, b) => b[1].savedAt - a[1].savedAt)
        .slice(0, MAX_STASHED_NEW_DRAFTS);
      if (entries.length === 0) {
        storage.removeItem(newDraftStashStorageKey(this.baseKey));
        return true;
      }
      const compact: Record<string, StashedNewDraft> = {};
      for (const [wsId, item] of entries) {
        compact[wsId] = {
          ...item,
          materials: compactMaterialsForStorage(item.materials),
        };
      }
      storage.setItem(newDraftStashStorageKey(this.baseKey), JSON.stringify(compact));
      return true;
    } catch {
      this.latest = toWrite;
      return false;
    }
  }
}

// ── IndexedDB DraftBlobStore (with bounded in-memory fallback) ──

interface StoredDraftBlob {
  key: string;
  target: string;
  blob: Blob;
  savedAt: number;
}

const DB_NAME = "ramulus-drafts-v1";
const STORE_NAME = "blobs";
const MAX_MEM_BLOBS = 48;
const MAX_MEM_BYTES = 32 * 1024 * 1024;

function normalizeScopePrefix(scopePrefix: string): string {
  return scopePrefix.endsWith(":") ? scopePrefix : `${scopePrefix}:`;
}

/** Qualifies a draft blob key with an optional scope prefix (e.g. `storageKey`). */
function scopedDraftBlobKey(scopePrefix: string | null | undefined, key: string): string {
  if (!scopePrefix) return key;
  const prefix = normalizeScopePrefix(scopePrefix);
  return key.startsWith(prefix) ? key : `${prefix}${key}`;
}

class DraftBlobStoreImpl {
  private mem = new Map<string, StoredDraftBlob>();
  private memBytes = 0;
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  private trimMem() {
    if (this.mem.size <= MAX_MEM_BLOBS && this.memBytes <= MAX_MEM_BYTES) return;
    const sorted = [...this.mem.entries()].sort((a, b) => a[1].savedAt - b[1].savedAt);
    for (const [k, rec] of sorted) {
      if (this.mem.size <= MAX_MEM_BLOBS && this.memBytes <= MAX_MEM_BYTES) break;
      this.mem.delete(k);
      this.memBytes = Math.max(0, this.memBytes - rec.blob.size);
    }
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    if (this.dbPromise) return this.dbPromise;
    let failedSync = false;
    const promise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
            store.createIndex("by_target", "target", { unique: false });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            this.dbPromise = null;
          };
          db.onclose = () => {
            this.dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          this.dbPromise = null;
          resolve(null);
        };
        req.onblocked = () => {
          this.dbPromise = null;
          resolve(null);
        };
      } catch {
        failedSync = true;
        resolve(null);
      }
    });
    this.dbPromise = failedSync ? null : promise;
    return promise;
  }

  private static readonly MAX_IDB_BLOBS = 64;
  private static readonly MAX_IDB_BYTES = 32 * 1024 * 1024;
  private static readonly MAX_IDB_AGE_MS = 7 * 24 * 60 * 60_000;
  private static readonly PRUNE_MIN_INTERVAL_MS = 15_000;
  private static readonly PRUNE_EVERY_N_WRITES = 8;
  private writesSincePrune = 0;
  private lastPrunedAt = 0;
  private pruneInFlight: Promise<void> | null = null;
  private pruneTimer: ReturnType<typeof setTimeout> | null = null;

  private schedulePrune(protectedKey: string): void {
    this.writesSincePrune += 1;
    const now = Date.now();
    const due =
      this.writesSincePrune >= DraftBlobStoreImpl.PRUNE_EVERY_N_WRITES ||
      (this.lastPrunedAt > 0 && now - this.lastPrunedAt >= DraftBlobStoreImpl.PRUNE_MIN_INTERVAL_MS) ||
      this.mem.size > DraftBlobStoreImpl.MAX_IDB_BLOBS / 2;
    if (!due || this.pruneInFlight || this.pruneTimer !== null) return;
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = null;
      this.writesSincePrune = 0;
      this.lastPrunedAt = Date.now();
      const job = this.pruneIdb(protectedKey).finally(() => {
        if (this.pruneInFlight === job) this.pruneInFlight = null;
      });
      this.pruneInFlight = job;
    }, 500);
  }

  private async pruneIdb(protectedKey: string): Promise<void> {
    const db = await this.openDb();
    if (!db) return;
    const now = Date.now();
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        // Bound IndexedDB draft blobs by age (7d), count (64), and total size (32 MiB) off the upload hot path.
        const entries: Array<{ key: string; size: number; savedAt: number }> = [];
        const cutoff = now - DraftBlobStoreImpl.MAX_IDB_AGE_MS;
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            const val = cursor.value as StoredDraftBlob | undefined;
            const k = typeof cursor.primaryKey === "string" ? cursor.primaryKey : "";
            const savedAt = typeof val?.savedAt === "number" ? val.savedAt : 0;
            const size = val?.blob?.size ?? 0;
            if (k && k !== protectedKey && savedAt > 0 && savedAt < cutoff) {
              cursor.delete();
            } else if (k) {
              entries.push({ key: k, size, savedAt });
            }
            cursor.continue();
            return;
          }
          let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
          if (entries.length > DraftBlobStoreImpl.MAX_IDB_BLOBS || totalBytes > DraftBlobStoreImpl.MAX_IDB_BYTES) {
            entries.sort((a, b) => a.savedAt - b.savedAt);
            let remaining = entries.length;
            for (const entry of entries) {
              if (remaining <= DraftBlobStoreImpl.MAX_IDB_BLOBS && totalBytes <= DraftBlobStoreImpl.MAX_IDB_BYTES) {
                break;
              }
              if (entry.key === protectedKey) continue;
              store.delete(entry.key);
              remaining--;
              totalBytes = Math.max(0, totalBytes - entry.size);
            }
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async put(target: string, key: string, blob: Blob, scopePrefix?: string): Promise<void> {
    const fullKey = scopedDraftBlobKey(scopePrefix, key);
    const now = Date.now();
    const rec: StoredDraftBlob = { key: fullKey, target, blob, savedAt: now };
    const prev = this.mem.get(fullKey);
    if (prev) this.memBytes = Math.max(0, this.memBytes - prev.blob.size);
    this.mem.set(fullKey, rec);
    this.memBytes += blob.size;
    this.trimMem();
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(rec);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
    this.schedulePrune(fullKey);
  }

  async get(key: string, scopePrefix?: string): Promise<Blob | null> {
    const fullKey = scopedDraftBlobKey(scopePrefix, key);
    const hit = this.mem.get(fullKey);
    if (hit) {
      hit.savedAt = Date.now();
      return hit.blob;
    }
    const db = await this.openDb();
    if (!db) return null;
    return await new Promise<Blob | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).get(fullKey);
        req.onsuccess = () => resolve((req.result as StoredDraftBlob | undefined)?.blob ?? null);
        req.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async remove(key: string, scopePrefix?: string): Promise<void> {
    const fullKey = scopedDraftBlobKey(scopePrefix, key);
    const prev = this.mem.get(fullKey);
    if (prev) {
      this.mem.delete(fullKey);
      this.memBytes = Math.max(0, this.memBytes - prev.blob.size);
    }
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(fullKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async clearTarget(target: string, scopePrefix?: string): Promise<void> {
    const prefix = scopePrefix ? normalizeScopePrefix(scopePrefix) : null;
    for (const [k, rec] of this.mem) {
      if (rec.target === target && (!prefix || k.startsWith(prefix))) {
        this.mem.delete(k);
        this.memBytes = Math.max(0, this.memBytes - rec.blob.size);
      }
    }
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const idx = store.index("by_target");
        const req = idx.openCursor(IDBKeyRange.only(target));
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            if (!prefix || (typeof cursor.primaryKey === "string" && cursor.primaryKey.startsWith(prefix))) {
              cursor.delete();
            }
            cursor.continue();
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  /**
   * Remove IndexedDB blobs no longer referenced by any persisted draft material.
   * When `scopePrefix` (e.g. `storageKey`) is supplied, only orphans belonging to that scope are deleted.
   */
  async gcOrphans(liveKeys: ReadonlySet<string>, scopePrefix?: string): Promise<void> {
    const prefix = scopePrefix ? normalizeScopePrefix(scopePrefix) : null;
    let effectiveLive: ReadonlySet<string> = liveKeys;
    if (scopePrefix) {
      const expanded = new Set<string>();
      for (const k of liveKeys) {
        expanded.add(k);
        expanded.add(scopedDraftBlobKey(scopePrefix, k));
      }
      effectiveLive = expanded;
    }
    for (const [k, rec] of this.mem) {
      if (prefix && !k.startsWith(prefix)) continue;
      if (!effectiveLive.has(k)) {
        this.mem.delete(k);
        this.memBytes = Math.max(0, this.memBytes - rec.blob.size);
      }
    }
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const req = store.openKeyCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          if (
            typeof cursor.primaryKey === "string" &&
            (!prefix || cursor.primaryKey.startsWith(prefix)) &&
            !effectiveLive.has(cursor.primaryKey)
          ) {
            store.delete(cursor.primaryKey);
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}

export const draftBlobStore = new DraftBlobStoreImpl();
