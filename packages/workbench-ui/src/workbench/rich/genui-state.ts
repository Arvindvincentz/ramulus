// Per-surface persistent UI state store for Ramulus GenUI (`ramulus-genui`).
// Backed by bounded localStorage LRU (120 surfaces × 32 KiB) with in-memory fallback so
// filters, tabs, form inputs, showcase slides, compare positions, and disclosures survive
// tab switches, virtual-scroll recycling, page reloads, and inline <-> fullscreen handoff.

const STORAGE_KEY = "ramulus:genui:state:v1";
const MAX_SURFACES = 120;
const MAX_SURFACE_BYTES = 32 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const FORBIDDEN_STATE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeStateKey(key: unknown): key is string {
  return typeof key === "string" && key.length > 0 && key.length <= 256 && !FORBIDDEN_STATE_KEYS.has(key);
}

function createEmptyRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

interface StoredSurfaceEntry {
  updatedAt: number;
  entries: Record<string, string>;
}

interface PersistedStateBag {
  v: 1;
  surfaces: Record<string, StoredSurfaceEntry>;
}

let memoryBag: PersistedStateBag | null = null;

function readStorageBag(): PersistedStateBag {
  if (memoryBag) return memoryBag;
  const empty: PersistedStateBag = { v: 1, surfaces: createEmptyRecord() };
  if (typeof window === "undefined") {
    memoryBag = empty;
    return empty;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      memoryBag = empty;
      return empty;
    }
    const parsed = JSON.parse(raw) as Partial<PersistedStateBag> | null;
    if (!parsed || parsed.v !== 1 || !parsed.surfaces || typeof parsed.surfaces !== "object") {
      memoryBag = empty;
      return empty;
    }
    const clean = createEmptyRecord<StoredSurfaceEntry>();
    for (const [k, v] of Object.entries(parsed.surfaces)) {
      if (!isSafeStateKey(k) || !v || typeof v !== "object" || !v.entries || typeof v.entries !== "object") continue;
      const entries = createEmptyRecord<string>();
      for (const [ek, ev] of Object.entries(v.entries)) {
        if (isSafeStateKey(ek) && typeof ev === "string") entries[ek] = ev;
      }
      clean[k] = {
        updatedAt: typeof v.updatedAt === "number" && Number.isFinite(v.updatedAt) ? v.updatedAt : Date.now(),
        entries,
      };
    }
    memoryBag = { v: 1, surfaces: clean };
    return memoryBag;
  } catch {
    memoryBag = empty;
    return empty;
  }
}

function estimateEntriesBytes(entries: Record<string, string>): number {
  let bytes = 2;
  for (const [k, v] of Object.entries(entries)) {
    bytes += k.length * 2 + v.length * 2 + 8;
  }
  return bytes;
}

function pruneBag(bag: PersistedStateBag): void {
  const keys = Object.keys(bag.surfaces);
  if (keys.length === 0) return;

  // Remove empty surfaces first
  for (const k of keys) {
    const entry = bag.surfaces[k];
    if (!entry || Object.keys(entry.entries).length === 0) {
      delete bag.surfaces[k];
    }
  }

  let remaining = Object.keys(bag.surfaces);
  if (remaining.length > MAX_SURFACES) {
    remaining.sort((a, b) => (bag.surfaces[a]?.updatedAt ?? 0) - (bag.surfaces[b]?.updatedAt ?? 0));
    const dropCount = remaining.length - MAX_SURFACES;
    for (let i = 0; i < dropCount; i++) {
      const dropKey = remaining[i];
      if (dropKey) delete bag.surfaces[dropKey];
    }
    remaining = Object.keys(bag.surfaces);
  }

  let totalBytes = 0;
  for (const k of remaining) {
    const entry = bag.surfaces[k];
    if (entry) totalBytes += estimateEntriesBytes(entry.entries) + k.length * 2 + 32;
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    remaining.sort((a, b) => (bag.surfaces[a]?.updatedAt ?? 0) - (bag.surfaces[b]?.updatedAt ?? 0));
    for (const k of remaining) {
      if (totalBytes <= MAX_TOTAL_BYTES) break;
      const entry = bag.surfaces[k];
      if (!entry) continue;
      totalBytes -= estimateEntriesBytes(entry.entries) + k.length * 2 + 32;
      delete bag.surfaces[k];
    }
  }
}

function flushStorageBag(bag: PersistedStateBag): void {
  pruneBag(bag);
  if (typeof window === "undefined") return;
  try {
    if (Object.keys(bag.surfaces).length === 0) {
      window.localStorage.removeItem(STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(bag));
  } catch {
    // QuotaExceededError or private mode — drop oldest half and retry once
    try {
      const keys = Object.keys(bag.surfaces).sort(
        (a, b) => (bag.surfaces[a]?.updatedAt ?? 0) - (bag.surfaces[b]?.updatedAt ?? 0),
      );
      const cut = Math.max(1, Math.ceil(keys.length / 2));
      for (let i = 0; i < cut; i++) {
        const k = keys[i];
        if (k) delete bag.surfaces[k];
      }
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(bag));
    } catch {
      // Keep in-memory state only
    }
  }
}

export interface GenuiStatePatch {
  set?: Record<string, string> | undefined;
  remove?: readonly string[] | undefined;
  clear?: boolean | undefined;
}

/** Reads a shallow copy of the persisted string state map for `surfaceKey`. */
export function readGenuiSurfaceState(surfaceKey: string): Record<string, string> {
  if (!isSafeStateKey(surfaceKey)) return {};
  const bag = readStorageBag();
  const hit = bag.surfaces[surfaceKey];
  if (!hit) return {};
  return { ...hit.entries };
}

/** Applies an atomic patch to `surfaceKey` (enforcing per-surface byte cap) and returns the resulting snapshot. */
export function patchGenuiSurfaceState(surfaceKey: string, patch: GenuiStatePatch): Record<string, string> {
  if (!isSafeStateKey(surfaceKey)) return {};
  const bag = readStorageBag();
  const prev = bag.surfaces[surfaceKey]?.entries;
  const next = createEmptyRecord<string>();
  if (!patch.clear && prev) {
    for (const [k, v] of Object.entries(prev)) {
      if (isSafeStateKey(k) && typeof v === "string") next[k] = v;
    }
  }

  if (patch.remove) {
    for (const k of patch.remove) {
      if (isSafeStateKey(k)) delete next[k];
    }
  }
  if (patch.set) {
    for (const [k, v] of Object.entries(patch.set)) {
      if (!isSafeStateKey(k)) continue;
      if (typeof v !== "string") continue;
      const candidate = Object.assign(createEmptyRecord<string>(), next);
      candidate[k] = v;
      if (estimateEntriesBytes(candidate) <= MAX_SURFACE_BYTES) {
        next[k] = v;
      }
    }
  }

  if (Object.keys(next).length === 0) {
    delete bag.surfaces[surfaceKey];
  } else {
    bag.surfaces[surfaceKey] = { updatedAt: Date.now(), entries: next };
  }
  flushStorageBag(bag);
  return { ...next };
}

/** Test-only reset helper. */
export function resetGenuiSurfaceStateStoreForTests(): void {
  memoryBag = null;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
}
