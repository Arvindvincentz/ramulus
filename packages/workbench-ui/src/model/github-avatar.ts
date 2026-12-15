// GitHub identity images are shared by their Host cache scope and normalized owner.
// Renders cached images immediately from IndexedDB/memory, revalidates stale entries in the background
// with ETag (If-None-Match / 304), distinguishes definitive 404s from transient network/upstream errors,
// auto-retries transient misses with bounded backoff, and retries immediately when coming back online.
import { type CachedMediaRecord, type CacheScope, cacheScopeKey, type HostStore } from "@ramulus/client";
import { isValidGitHubOwner } from "@ramulus/core";
import { useCallback, useContext, useEffect, useSyncExternalStore } from "react";
import { ShellContext } from "../shell/context.ts";

export type GitHubAvatarStatus = "idle" | "loading" | "ready" | "unavailable";

interface AvatarView {
  url: string | null;
  status: GitHubAvatarStatus;
}

interface AvatarRead {
  controller: AbortController;
  refresh: boolean;
  result: Promise<string | null>;
}

interface AvatarEntry {
  scopeKey: string;
  owner: string;
  resourceId: string | undefined;
  view: AvatarView;
  etag: string | null;
  verifiedAt: number;
  retryAt: number;
  transientAttempts: number;
  retryTimer?: ReturnType<typeof setTimeout>;
  listeners: Set<() => void>;
  read?: AvatarRead;
}

interface AvatarCache {
  entries: Map<string, AvatarEntry>;
  idle: Set<string>;
  activeListeners: number;
  detachWake?: () => void;
}

const IDLE: AvatarView = { url: null, status: "idle" };
const LOADING: AvatarView = { url: null, status: "loading" };
const UNAVAILABLE: AvatarView = { url: null, status: "unavailable" };
const FRESH_TTL_MS = 15 * 60_000;
const MISS_TTL_MS = 5 * 60_000;
const REVALIDATE_FAIL_TTL_MS = 5 * 60_000;
const TRANSIENT_RETRY_DELAYS_MS = [15_000, 45_000, 120_000] as const;
const MAX_IDLE_AVATARS = 48;
const caches = new WeakMap<HostStore, AvatarCache>();
const noSubscribe = () => () => {};

function resolveScope(store: HostStore, resourceId?: string): CacheScope | null {
  if (store.scopeForResource) return store.scopeForResource(resourceId);
  const host = store.getState().host;
  return host?.id ? { hostId: host.id, dataEpoch: host.dataEpoch ?? "", grantId: null } : null;
}

function mediaKey(owner: string): string {
  return `gh-avatar:${owner}`;
}

function avatarKey(scopeKey: string, owner: string): string {
  return `${scopeKey}|${mediaKey(owner)}`;
}

function getCache(store: HostStore): AvatarCache {
  let cache = caches.get(store);
  if (!cache) {
    cache = { entries: new Map(), idle: new Set(), activeListeners: 0 };
    caches.set(store, cache);
  }
  return cache;
}

function clearRetryTimer(entry: AvatarEntry): void {
  if (entry.retryTimer !== undefined) {
    clearTimeout(entry.retryTimer);
    delete entry.retryTimer;
  }
}

function updateIdle(cache: AvatarCache, key: string, entry: AvatarEntry): void {
  cache.idle.delete(key);
  if (entry.listeners.size === 0) {
    clearRetryTimer(entry);
  }
  if (entry.read || entry.listeners.size > 0) return;
  cache.idle.add(key);
  if (cache.idle.size <= MAX_IDLE_AVATARS) return;
  const oldest = cache.idle.values().next();
  if (oldest.done) return;
  const evicted = cache.entries.get(oldest.value);
  if (evicted) clearRetryTimer(evicted);
  cache.idle.delete(oldest.value);
  cache.entries.delete(oldest.value);
}

function getEntry(
  cache: AvatarCache,
  key: string,
  scopeKey: string,
  owner: string,
  resourceId: string | undefined,
): AvatarEntry {
  let entry = cache.entries.get(key);
  if (!entry) {
    entry = {
      scopeKey,
      owner,
      resourceId,
      view: LOADING,
      etag: null,
      verifiedAt: 0,
      retryAt: 0,
      transientAttempts: 0,
      listeners: new Set<() => void>(),
    };
    cache.entries.set(key, entry);
  } else if (resourceId && !entry.resourceId) {
    entry.resourceId = resourceId;
  }
  return entry;
}

function publish(entry: AvatarEntry, view: AvatarView): void {
  if (entry.view.url === view.url && entry.view.status === view.status) return;
  entry.view = view;
  for (const listener of entry.listeners) listener();
}

async function readImage(blob: Blob | null): Promise<string | null> {
  if (!blob?.size) return null;
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    // Decode once before publishing so the old picture can stay on screen during a refresh.
    // Some WebViews / animated GIFs reject `image.decode()` even when the image loads cleanly,
    // so fall back to verifying load completion instead of discarding a valid raster avatar.
    const image = new Image();
    const loaded = new Promise<boolean>((resolve) => {
      image.onload = () => resolve(true);
      image.onerror = () => resolve(false);
    });
    image.src = url;
    if (typeof image.decode === "function") {
      try {
        await image.decode();
        return url;
      } catch {
        if (image.complete && image.naturalWidth > 0) return url;
        return (await loaded) ? url : null;
      }
    }
    if (image.complete && image.naturalWidth > 0) return url;
    return (await loaded) ? url : null;
  } catch {
    return null;
  }
}

function scheduleTransientRetry(store: HostStore, entry: AvatarEntry, delayMs: number): void {
  clearRetryTimer(entry);
  if (entry.listeners.size === 0 || entry.view.url) return;
  entry.retryTimer = setTimeout(() => {
    delete entry.retryTimer;
    if (entry.listeners.size === 0 || entry.view.url || entry.read) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const scope = resolveScope(store, entry.resourceId);
    if (scope && cacheScopeKey(scope) === entry.scopeKey) {
      void readAvatar(store, scope, entry.owner, entry.resourceId, false);
    }
  }, delayMs);
}

function ensureWakeListeners(store: HostStore, cache: AvatarCache): void {
  if (cache.detachWake) return;
  const hasDoc = typeof document !== "undefined" && typeof document.addEventListener === "function";
  const hasWin = typeof window !== "undefined" && typeof window.addEventListener === "function";
  if (!hasDoc && !hasWin) return;

  const revalidateEntries = (forceUnavailable: boolean) => {
    if (hasDoc && document.visibilityState === "hidden") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const now = Date.now();
    for (const entry of cache.entries.values()) {
      if (entry.listeners.size === 0 || entry.read) continue;
      if (forceUnavailable && !entry.view.url) {
        entry.retryAt = 0;
        entry.transientAttempts = 0;
        clearRetryTimer(entry);
      } else if (entry.retryAt > now) {
        continue;
      }
      if (entry.view.url && entry.verifiedAt > 0 && now - entry.verifiedAt < FRESH_TTL_MS) continue;
      const scope = resolveScope(store, entry.resourceId);
      if (scope && cacheScopeKey(scope) === entry.scopeKey) {
        void readAvatar(store, scope, entry.owner, entry.resourceId, false);
      }
    }
  };

  const onVisible = () => revalidateEntries(false);
  const onOnline = () => revalidateEntries(true);
  if (hasDoc) document.addEventListener("visibilitychange", onVisible);
  if (hasWin) window.addEventListener("online", onOnline);
  cache.detachWake = () => {
    if (hasDoc) document.removeEventListener("visibilitychange", onVisible);
    if (hasWin) window.removeEventListener("online", onOnline);
  };
}

function releaseWakeListeners(cache: AvatarCache): void {
  if (cache.activeListeners > 0) return;
  cache.detachWake?.();
  delete cache.detachWake;
}

function readAvatar(
  store: HostStore,
  scope: CacheScope,
  owner: string,
  resourceId: string | undefined,
  refresh: boolean,
): Promise<string | null> {
  const scopeKey = cacheScopeKey(scope);
  const key = avatarKey(scopeKey, owner);
  const cache = getCache(store);
  const entry = getEntry(cache, key, scopeKey, owner, resourceId);
  const active = entry.read;
  if (active && (!refresh || active.refresh)) return active.result;
  const now = Date.now();
  if (!refresh) {
    if (entry.view.url) {
      const isFresh = entry.verifiedAt > 0 && now - entry.verifiedAt < FRESH_TTL_MS;
      if (isFresh || entry.retryAt > now) {
        updateIdle(cache, key, entry);
        return Promise.resolve(entry.view.url);
      }
    } else if (entry.retryAt > now) {
      updateIdle(cache, key, entry);
      return Promise.resolve(null);
    }
  }
  active?.controller.abort();
  clearRetryTimer(entry);
  const controller = new AbortController();
  const stillCurrent = () => {
    const current = resolveScope(store, resourceId);
    return !controller.signal.aborted && current !== null && cacheScopeKey(current) === scopeKey;
  };

  const result = (async () => {
    let transientFailure = false;
    let serverRetryAfterMs: number | undefined;
    try {
      // 1. Hydrate from IndexedDB first for instant local-first display, then SWR-revalidate if stale.
      if (!refresh && !entry.view.url) {
        let cachedRecord: CachedMediaRecord | null = null;
        if (store.cache?.getMediaRecord) {
          cachedRecord = await store.cache.getMediaRecord(scope, mediaKey(owner)).catch(() => null);
        } else if (store.cache?.getMedia) {
          const blob = await store.cache.getMedia(scope, mediaKey(owner)).catch(() => null);
          cachedRecord = blob ? { blob, cachedAt: 0 } : null;
        }
        if (!stillCurrent()) return null;
        if (cachedRecord?.blob) {
          const cachedUrl = await readImage(cachedRecord.blob);
          if (!stillCurrent()) return null;
          if (cachedUrl) {
            entry.etag = cachedRecord.etag ?? entry.etag;
            entry.verifiedAt = cachedRecord.cachedAt;
            entry.retryAt = 0;
            entry.transientAttempts = 0;
            publish(entry, { url: cachedUrl, status: "ready" });
            if (cachedRecord.cachedAt > 0 && Date.now() - cachedRecord.cachedAt < FRESH_TTL_MS) {
              return cachedUrl;
            }
          }
        }
      }

      // 2. Skip background revalidation while offline if a cached avatar is already displayed.
      if (!refresh && entry.view.url && typeof navigator !== "undefined" && navigator.onLine === false) {
        entry.retryAt = Date.now() + REVALIDATE_FAIL_TTL_MS;
        return entry.view.url;
      }

      // 3. Fetch fresh avatar or conditionally revalidate with ETag (If-None-Match -> 304).
      const ifNoneMatch = !refresh && entry.view.url ? entry.etag : null;
      const fetched = await store.client.fetchGitHubAvatar?.(owner, {
        ...(resourceId ? { resourceId } : {}),
        ...(refresh ? { refresh: true } : {}),
        ...(ifNoneMatch ? { ifNoneMatch } : {}),
        signal: controller.signal,
      });
      if (!stillCurrent()) return null;

      if (fetched?.status === "not_modified" && entry.view.url) {
        const verifiedAt = Date.now();
        entry.verifiedAt = verifiedAt;
        entry.retryAt = 0;
        entry.transientAttempts = 0;
        if (fetched.etag) entry.etag = fetched.etag;
        void store.cache
          ?.touchMedia?.(scope, mediaKey(owner), fetched.etag ? { etag: fetched.etag } : undefined)
          .catch(() => {});
        return entry.view.url;
      }

      if (fetched?.status === "ok") {
        const freshUrl = await readImage(fetched.blob);
        if (!stillCurrent()) return null;
        if (freshUrl) {
          entry.verifiedAt = Date.now();
          entry.retryAt = 0;
          entry.transientAttempts = 0;
          entry.etag = fetched.etag ?? null;
          void store.cache
            ?.putMedia(scope, mediaKey(owner), fetched.blob, fetched.etag ? { etag: fetched.etag } : undefined)
            .catch(() => {});
          publish(entry, { url: freshUrl, status: "ready" });
          return freshUrl;
        }
      }

      if (fetched?.status === "error") {
        transientFailure = true;
        serverRetryAfterMs = fetched.retryAfterMs;
      }
    } catch {
      // Transport / network / timeout failure -> eligible for short transient retry.
      transientFailure = true;
    }
    if (!stillCurrent()) return null;
    if (refresh) {
      // Explicit refresh failure preserves any visible image while reporting `null` to the caller.
      return null;
    }
    if (entry.view.url) {
      entry.retryAt = Date.now() + REVALIDATE_FAIL_TTL_MS;
      return entry.view.url;
    }
    if (transientFailure) {
      const attemptIdx = entry.transientAttempts;
      entry.transientAttempts += 1;
      const scheduledDelay = TRANSIENT_RETRY_DELAYS_MS[attemptIdx];
      const delayMs = Math.max(scheduledDelay ?? MISS_TTL_MS, serverRetryAfterMs ?? 0);
      entry.retryAt = Date.now() + delayMs;
      publish(entry, UNAVAILABLE);
      if (scheduledDelay !== undefined) {
        scheduleTransientRetry(store, entry, delayMs);
      }
      return null;
    }
    entry.retryAt = Date.now() + MISS_TTL_MS;
    publish(entry, UNAVAILABLE);
    return null;
  })().finally(() => {
    if (entry.read?.controller !== controller) return;
    delete entry.read;
    updateIdle(cache, key, entry);
  });
  entry.read = { controller, refresh, result };
  updateIdle(cache, key, entry);
  return result;
}

export function purgeGitHubAvatars(store: HostStore, scopeKey: string): void {
  const cache = caches.get(store);
  if (!cache) return;
  for (const [key, entry] of cache.entries) {
    if (scopeKey !== "*" && entry.scopeKey !== scopeKey) continue;
    entry.read?.controller.abort();
    delete entry.read;
    clearRetryTimer(entry);
    if (entry.listeners.size === 0) {
      cache.entries.delete(key);
      cache.idle.delete(key);
    } else {
      entry.etag = null;
      entry.verifiedAt = 0;
      entry.retryAt = 0;
      entry.transientAttempts = 0;
      publish(entry, LOADING);
    }
  }
}

/** Refreshes the shared image once, returning a data URL for an explicitly saved GitHub avatar. */
export async function refreshGitHubAvatar(
  store: HostStore,
  owner: string,
  resourceId?: string,
): Promise<string | null> {
  const cleanOwner = owner.trim().toLowerCase();
  if (!isValidGitHubOwner(cleanOwner)) return null;
  const scope = resolveScope(store, resourceId);
  return scope ? readAvatar(store, scope, cleanOwner, resourceId, true) : null;
}

export function useGitHubAvatar(owner: string | null, resourceId?: string): AvatarView {
  const store = useContext(ShellContext)?.host ?? null;
  const normalized = owner?.trim().toLowerCase();
  const cleanOwner = normalized && isValidGitHubOwner(normalized) ? normalized : null;
  const scopeKey = useSyncExternalStore(
    store && cleanOwner ? (store.subscribeTree ?? store.subscribe) : noSubscribe,
    () => {
      const scope = store && cleanOwner ? resolveScope(store, resourceId) : null;
      return scope ? cacheScopeKey(scope) : null;
    },
    () => null,
  );
  const key = scopeKey && cleanOwner ? avatarKey(scopeKey, cleanOwner) : null;

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!store || !key || !scopeKey || !cleanOwner) return () => {};
      const cache = getCache(store);
      const entry = getEntry(cache, key, scopeKey, cleanOwner, resourceId);
      entry.listeners.add(listener);
      cache.activeListeners += 1;
      ensureWakeListeners(store, cache);
      updateIdle(cache, key, entry);
      return () => {
        if (entry.listeners.delete(listener)) {
          cache.activeListeners = Math.max(0, cache.activeListeners - 1);
          releaseWakeListeners(cache);
        }
        updateIdle(cache, key, entry);
      };
    },
    [store, key, scopeKey, cleanOwner, resourceId],
  );
  const getSnapshot = () =>
    store && key ? (caches.get(store)?.entries.get(key)?.view ?? LOADING) : cleanOwner ? UNAVAILABLE : IDLE;

  useEffect(() => {
    if (!store || !scopeKey || !cleanOwner) return;
    const scope = resolveScope(store, resourceId);
    if (scope && cacheScopeKey(scope) === scopeKey) void readAvatar(store, scope, cleanOwner, resourceId, false);
  }, [store, scopeKey, cleanOwner, resourceId]);

  return useSyncExternalStore(subscribe, getSnapshot, () => IDLE);
}
