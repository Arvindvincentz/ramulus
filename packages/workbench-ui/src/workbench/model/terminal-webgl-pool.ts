// Bounded LRU pool for xterm.js WebGL contexts and shared-terminal viewer registry.
// Keeping up to 4 warm WebGL contexts alive across tab switches avoids shader recompilation
// and glyph texture atlas rebuilds while staying comfortably below Chromium's 8-16 context cap.

export interface DisposableWebglAddon {
  dispose(): void;
}

interface PoolEntry {
  token: symbol;
  addon: DisposableWebglAddon;
  hidden: boolean;
  onEvict: () => void;
}

export const MAX_WARM_WEBGL_CONTEXTS = 4;
const HIDDEN_DOCUMENT_EVICT_MS = 30_000;

const pool = new Map<symbol, PoolEntry>();
let docVisibilityAttached = false;
let docHideTimer: ReturnType<typeof setTimeout> | null = null;

function evictEntry(entry: PoolEntry): void {
  pool.delete(entry.token);
  try {
    entry.addon.dispose();
  } catch {
    // Ignore WebGL teardown errors if context was already lost.
  }
  try {
    entry.onEvict();
  } catch {
    // Ignore callback errors during teardown.
  }
}

function ensureVisibilityListener(): void {
  if (docVisibilityAttached || typeof document === "undefined" || typeof document.addEventListener !== "function") {
    return;
  }
  docVisibilityAttached = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (docHideTimer !== null) clearTimeout(docHideTimer);
      docHideTimer = setTimeout(() => {
        docHideTimer = null;
        if (document.visibilityState === "hidden") {
          evictHiddenTerminalWebgl();
        }
      }, HIDDEN_DOCUMENT_EVICT_MS);
    } else if (docHideTimer !== null) {
      clearTimeout(docHideTimer);
      docHideTimer = null;
    }
  });
}

function touchMru(token: symbol, entry: PoolEntry): void {
  pool.delete(token);
  pool.set(token, entry);
}

/** Acquires a WebGL addon slot in the LRU pool, evicting the oldest hidden entry if at capacity. */
export function acquireTerminalWebgl<T extends DisposableWebglAddon>(
  token: symbol,
  attach: () => T | null,
  onEvict: () => void,
  maxContexts = MAX_WARM_WEBGL_CONTEXTS,
): T | null {
  ensureVisibilityListener();
  const existing = pool.get(token);
  if (existing) {
    existing.hidden = false;
    touchMru(token, existing);
    return existing.addon as T;
  }

  // Evict oldest hidden entries first so visible split terminals keep their GPU contexts.
  while (pool.size >= maxContexts) {
    let victim: PoolEntry | null = null;
    for (const candidate of pool.values()) {
      if (candidate.hidden) {
        victim = candidate;
        break;
      }
    }
    if (!victim) break;
    evictEntry(victim);
  }

  if (pool.size >= maxContexts) return null;

  const addon = attach();
  if (!addon) return null;
  pool.set(token, { token, addon, hidden: false, onEvict });
  return addon;
}

/** Marks a terminal's WebGL context as hidden (kept warm for instant switch-back until LRU-evicted). */
export function markTerminalWebglHidden(token: symbol): void {
  const entry = pool.get(token);
  if (!entry) return;
  entry.hidden = true;
}

/** Marks a terminal visible and touches its MRU position. Returns true if its WebGL addon is still warm. */
export function markTerminalWebglVisible(token: symbol): boolean {
  const entry = pool.get(token);
  if (!entry) return false;
  entry.hidden = false;
  touchMru(token, entry);
  return true;
}

/** Immediately releases a terminal's WebGL context (used on unmount or WebGL context loss). */
export function releaseTerminalWebgl(token: symbol, disposeAddon = true): void {
  const entry = pool.get(token);
  if (!entry) return;
  pool.delete(token);
  if (disposeAddon) {
    try {
      entry.addon.dispose();
    } catch {
      // Ignore already-lost WebGL contexts.
    }
  }
}

/** Evicts all currently hidden WebGL contexts to reclaim GPU resources. */
export function evictHiddenTerminalWebgl(): void {
  for (const entry of [...pool.values()]) {
    if (entry.hidden) evictEntry(entry);
  }
}

/** Test-only helper to inspect pool size and reset state. */
export function getTerminalWebglPoolSize(): number {
  return pool.size;
}

export function resetTerminalWebglPool(): void {
  for (const entry of [...pool.values()]) evictEntry(entry);
}

// ── Mounted terminal viewer registry (distinguishes single-pane vs shared multi-pane views) ──

const mountedViewers = new Map<string, Set<symbol>>();

export function registerTerminalViewer(terminalId: string, token: symbol): () => void {
  let set = mountedViewers.get(terminalId);
  if (!set) {
    set = new Set();
    mountedViewers.set(terminalId, set);
  }
  set.add(token);
  return () => {
    const current = mountedViewers.get(terminalId);
    if (!current) return;
    current.delete(token);
    if (current.size === 0) mountedViewers.delete(terminalId);
  };
}

/** True only when 2+ mounted panes currently display the exact same Host terminal session. */
export function isSharedTerminalViewer(terminalId: string): boolean {
  return (mountedViewers.get(terminalId)?.size ?? 0) > 1;
}
