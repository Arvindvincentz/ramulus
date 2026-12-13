// Site and service icons are shared by their Host cache scope and normalized (url, domain) cache key.
import { type CacheScope, cacheScopeKey, type HostStore } from "@ramulus/client";
import { useCallback, useContext, useEffect, useSyncExternalStore } from "react";
import { ShellContext } from "../shell/context.ts";

export type SiteIconStatus = "idle" | "loading" | "ready" | "unavailable";

export interface SiteIconInput {
  url?: string | null | undefined;
  domain?: string | null | undefined;
}

export interface SiteIconView {
  url: string | null;
  status: SiteIconStatus;
}

interface NormalizedSiteIconKey {
  url: string | null;
  domain: string | null;
  cacheKey: string;
}

interface SiteIconRead {
  controller: AbortController;
  refresh: boolean;
  result: Promise<string | null>;
}

interface SiteIconEntry {
  scopeKey: string;
  view: SiteIconView;
  retryAt: number;
  listeners: Set<() => void>;
  read?: SiteIconRead;
}

interface SiteIconCache {
  entries: Map<string, SiteIconEntry>;
  idle: Set<string>;
}

const IDLE: SiteIconView = { url: null, status: "idle" };
const LOADING: SiteIconView = { url: null, status: "loading" };
const UNAVAILABLE: SiteIconView = { url: null, status: "unavailable" };
const MISS_TTL_MS = 5 * 60_000;
const MAX_IDLE_ICONS = 96;
const caches = new WeakMap<HostStore, SiteIconCache>();
const noSubscribe = () => () => {};

const RESERVED_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".localdomain"] as const;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PUBLIC_TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;

function normalizeDomainClient(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim().toLowerCase() ?? "";
  if (!trimmed || trimmed.length > 253) return null;
  if (trimmed.includes("[") || trimmed.includes("]") || trimmed.includes(":") || /[\s/\\@?#]/.test(trimmed)) {
    return null;
  }
  const host = trimmed.endsWith(".") ? trimmed.slice(0, -1) : trimmed;
  if (!host || host === "localhost" || host.includes("..")) return null;
  for (const suffix of RESERVED_SUFFIXES) {
    if (host.endsWith(suffix)) return null;
  }
  const labels = host.split(".");
  if (labels.length < 2) return null;
  const tld = labels[labels.length - 1] ?? "";
  if (!PUBLIC_TLD_RE.test(tld)) return null;
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return null;
  }
  return host;
}

function normalizeUrlClient(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== "443") return null;
    if (!normalizeDomainClient(parsed.hostname)) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeSiteIconInput(input: SiteIconInput | null | undefined): NormalizedSiteIconKey | null {
  if (!input) return null;
  const url = normalizeUrlClient(input.url);
  const domain = normalizeDomainClient(input.domain);
  if (!url && !domain) return null;
  const cacheKey = url && domain ? `u:${url}|d:${domain}` : url ? `u:${url}` : `d:${domain}`;
  return { url, domain, cacheKey };
}

function resolveScope(store: HostStore, resourceId?: string): CacheScope | null {
  if (store.scopeForResource) return store.scopeForResource(resourceId);
  const host = store.getState().host;
  return host?.id ? { hostId: host.id, dataEpoch: host.dataEpoch ?? "", grantId: null } : null;
}

function mediaKey(cacheKey: string): string {
  return `site-icon:${cacheKey}`;
}

function iconKey(scopeKey: string, cacheKey: string): string {
  return `${scopeKey}|${mediaKey(cacheKey)}`;
}

function getCache(store: HostStore): SiteIconCache {
  let cache = caches.get(store);
  if (!cache) {
    cache = { entries: new Map(), idle: new Set() };
    caches.set(store, cache);
  }
  return cache;
}

function updateIdle(cache: SiteIconCache, key: string, entry: SiteIconEntry): void {
  cache.idle.delete(key);
  if (entry.read || entry.listeners.size > 0) return;
  cache.idle.add(key);
  if (cache.idle.size <= MAX_IDLE_ICONS) return;
  const oldest = cache.idle.values().next();
  if (oldest.done) return;
  cache.idle.delete(oldest.value);
  cache.entries.delete(oldest.value);
}

function getEntry(cache: SiteIconCache, key: string, scopeKey: string): SiteIconEntry {
  const entry = cache.entries.get(key) ?? { scopeKey, view: LOADING, retryAt: 0, listeners: new Set<() => void>() };
  cache.entries.set(key, entry);
  return entry;
}

function publish(entry: SiteIconEntry, view: SiteIconView): void {
  if (entry.view.url === view.url && entry.view.status === view.status) return;
  entry.view = view;
  for (const listener of entry.listeners) listener();
}

async function readSiteIconImage(blob: Blob | null): Promise<string | null> {
  if (!blob?.size) return null;
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    if (!dataUrl.startsWith("data:image/")) return null;
    const mime = (blob.type || "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
    // SVG blobs are already validated by Host and often reject Image.decode() in DOM/headless runtimes.
    if (mime === "image/svg+xml" || dataUrl.startsWith("data:image/svg+xml")) {
      return dataUrl;
    }
    // Decode raster icons once before publishing so any existing icon stays stable across refreshes.
    const image = new Image();
    image.src = dataUrl;
    if (typeof image.decode === "function") {
      await image.decode();
    }
    return dataUrl;
  } catch {
    return null;
  }
}

function readSiteIcon(
  store: HostStore,
  scope: CacheScope,
  normalized: NormalizedSiteIconKey,
  resourceId: string | undefined,
  refresh: boolean,
): Promise<string | null> {
  if (!store.client.fetchSiteIcon) return Promise.resolve(null);
  const scopeKey = cacheScopeKey(scope);
  const key = iconKey(scopeKey, normalized.cacheKey);
  const cache = getCache(store);
  const entry = getEntry(cache, key, scopeKey);
  const active = entry.read;
  if (active && (!refresh || active.refresh)) return active.result;
  if (!refresh && (entry.view.url || entry.retryAt > Date.now())) {
    updateIdle(cache, key, entry);
    return Promise.resolve(entry.view.url);
  }
  active?.controller.abort();
  const controller = new AbortController();
  const stillCurrent = () => {
    const current = resolveScope(store, resourceId);
    return !controller.signal.aborted && current !== null && cacheScopeKey(current) === scopeKey;
  };

  const result = (async () => {
    let url: string | null = null;
    try {
      const cached = refresh
        ? null
        : await store.cache?.getMedia(scope, mediaKey(normalized.cacheKey)).catch(() => null);
      if (!stillCurrent()) return null;
      url = await readSiteIconImage(cached ?? null);
      if (!url && stillCurrent()) {
        const blob = await store.client.fetchSiteIcon?.({
          ...(normalized.url ? { url: normalized.url } : {}),
          ...(normalized.domain ? { domain: normalized.domain } : {}),
          ...(resourceId ? { resourceId } : {}),
          ...(refresh ? { refresh: true } : {}),
          signal: controller.signal,
        });
        if (!stillCurrent()) return null;
        url = await readSiteIconImage(blob ?? null);
        if (url && blob && stillCurrent()) {
          void store.cache?.putMedia(scope, mediaKey(normalized.cacheKey), blob).catch(() => {});
        }
      }
    } catch {
      // Keep any previously loaded image across transient transport errors or failed refreshes.
    }
    if (!stillCurrent()) return null;
    if (url) {
      entry.retryAt = 0;
      publish(entry, { url, status: "ready" });
    } else if (!entry.view.url) {
      entry.retryAt = Date.now() + MISS_TTL_MS;
      publish(entry, UNAVAILABLE);
    }
    return url;
  })().finally(() => {
    if (entry.read?.controller !== controller) return;
    delete entry.read;
    updateIdle(cache, key, entry);
  });
  entry.read = { controller, refresh, result };
  updateIdle(cache, key, entry);
  return result;
}

export function purgeSiteIcons(store: HostStore, scopeKey: string): void {
  const cache = caches.get(store);
  if (!cache) return;
  for (const [key, entry] of cache.entries) {
    if (scopeKey !== "*" && entry.scopeKey !== scopeKey) continue;
    entry.read?.controller.abort();
    delete entry.read;
    if (entry.listeners.size === 0) {
      cache.entries.delete(key);
      cache.idle.delete(key);
    } else {
      entry.retryAt = 0;
      publish(entry, LOADING);
    }
  }
}

export function useSiteIcon(input: SiteIconInput | null, resourceId?: string): SiteIconView {
  const store = useContext(ShellContext)?.host ?? null;
  const normalized = normalizeSiteIconInput(input);
  const cacheKey = normalized?.cacheKey ?? null;
  const urlParam = normalized?.url ?? null;
  const domainParam = normalized?.domain ?? null;
  const supported = Boolean(store?.client.fetchSiteIcon);

  const scopeKey = useSyncExternalStore(
    store && supported && cacheKey ? (store.subscribeTree ?? store.subscribe) : noSubscribe,
    () => {
      const scope = store && supported && cacheKey ? resolveScope(store, resourceId) : null;
      return scope ? cacheScopeKey(scope) : null;
    },
    () => null,
  );
  const key = scopeKey && cacheKey ? iconKey(scopeKey, cacheKey) : null;

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!store || !supported || !key || !scopeKey) return () => {};
      const cache = getCache(store);
      const entry = getEntry(cache, key, scopeKey);
      entry.listeners.add(listener);
      updateIdle(cache, key, entry);
      return () => {
        entry.listeners.delete(listener);
        updateIdle(cache, key, entry);
      };
    },
    [store, supported, key, scopeKey],
  );
  const getSnapshot = () =>
    store && supported && key ? (caches.get(store)?.entries.get(key)?.view ?? LOADING) : cacheKey ? UNAVAILABLE : IDLE;

  useEffect(() => {
    if (!store || !supported || !scopeKey || !cacheKey) return;
    const scope = resolveScope(store, resourceId);
    if (scope && cacheScopeKey(scope) === scopeKey) {
      void readSiteIcon(store, scope, { url: urlParam, domain: domainParam, cacheKey }, resourceId, false);
    }
  }, [store, supported, scopeKey, cacheKey, urlParam, domainParam, resourceId]);

  return useSyncExternalStore(subscribe, getSnapshot, () => IDLE);
}
