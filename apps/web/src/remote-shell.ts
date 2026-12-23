// Zero-install Remote Relay / Multi-Host browser shell for @ramulus/web.
// Boots when served from a Relay server (`<meta name="ramulus-web-mode" content="remote">`),
// built with `VITE_RAMULUS_WEB_MODE=remote`, or opened with an invitation URL (`https://<relay>/invite#<payload>`).
// Keeps invitation payloads strictly in `#fragment` (stripped immediately from browser history)
// and talks to paired Hosts end-to-end encrypted over LAN, Tailscale, or `@ramulus/relay-transport`.
import {
  claimCloudHost,
  createHostClient,
  createHostDirectoryStore,
  createHostStore,
  defaultRouteFetch,
  type HostDirectory,
  HostRequestError,
  inspectHostByShortCode,
  inspectHostInvitation,
  prepareDeviceRedemption,
  prepareHostTokenRotation,
  type RouteFetch,
  redeemHostInvitation,
  rotateHostToken,
} from "@ramulus/client";
import {
  type CachedHostTree,
  HostBindingsDocument,
  isLoopbackHostname,
  normalizePersistedHostBindingsDocument,
  type RemoteHostBinding,
} from "@ramulus/core";
import {
  mountWorkbench,
  preloadSavedConversation,
  readSavedPriorityHostKey,
  type WebAppInstallState,
  type WorkbenchPlatform,
  webPlatform,
} from "@ramulus/workbench-ui";

import { extractInviteFromLocation } from "./web-launch.ts";

const DEFAULT_WEB_REMOTE_BINDINGS_KEY = "ramulus.web.remoteBindings.v1";
const MAX_BINDINGS_BYTES = 384 * 1024;
const BACKGROUND_SUSPEND_MS = 25_000;

function detectBrowserNetworkType(): "wifi" | "cellular" | "none" | "unknown" {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "none";
  const conn = (navigator as { connection?: { type?: string; effectiveType?: string } } | undefined)?.connection;
  const rawType = conn?.type?.toLowerCase();
  if (rawType === "cellular") return "cellular";
  if (rawType === "wifi" || rawType === "ethernet") return "wifi";
  if (rawType === "none") return "none";
  if (conn?.effectiveType && ["slow-2g", "2g", "3g"].includes(conn.effectiveType.toLowerCase())) {
    return "cellular";
  }
  return "unknown";
}

export interface WebBindingsStorage {
  load(): HostBindingsDocument;
  save(document: HostBindingsDocument): void;
  clear(): void;
}

function emptyBindingsDocument(): HostBindingsDocument {
  return { hosts: [], pending: null };
}

// Opening an already paired app should land in the workspace. Leave the
// walkthrough available on demand without changing the saved tour preference.
export function resumePairedApp(
  { hosts, pending, pendingRotation }: HostBindingsDocument,
  installation: WebAppInstallState | undefined,
): boolean {
  if (installation !== "installed" || pending || pendingRotation) return false;
  return hosts.some(({ enabled, binding: { grant } }) => enabled && !grant.revokedAt && grant.expiresAt > Date.now());
}

// The local page navigates to an ordinary /invite#… review in a second tab.
// Only an explicitly waiting, empty start screen follows the completed grant.
// Read the latest durable document rather than copying a token from a message
// or saving the first tab's stale directory over a pending redemption.
export function watchLocalPairing(
  storage: WebBindingsStorage,
  resume: (document: HostBindingsDocument) => void,
): () => void {
  const stop = () => {
    window.removeEventListener("storage", check);
    window.removeEventListener("pageshow", check);
    window.clearTimeout(timer);
  };
  const check = (event: Event) => {
    if (event.type === "storage" && (event as StorageEvent).key !== DEFAULT_WEB_REMOTE_BINDINGS_KEY) return;
    try {
      const document = storage.load();
      const { hosts, pending, pendingRotation } = document;
      const first = hosts[0];
      if (pending || pendingRotation || hosts.length !== 1 || !first?.enabled) return;
      const { routes, grant } = first.binding;
      const route = routes[0];
      if (grant.revokedAt || grant.expiresAt <= Date.now() || routes.length !== 1 || route?.kind !== "lan") return;
      if (!isLoopbackHostname(new URL(route.origin).hostname)) return;
      stop();
      resume(document);
    } catch {
      // Keep the normal storage recovery flow available.
    }
  };
  const timer = window.setTimeout(stop, 10 * 60_000);
  window.addEventListener("storage", check);
  window.addEventListener("pageshow", check);
  return stop;
}

export function createWebBindingsStorage(storageKey = DEFAULT_WEB_REMOTE_BINDINGS_KEY): WebBindingsStorage {
  return {
    load(): HostBindingsDocument {
      let raw: string | null = null;
      try {
        raw = globalThis.localStorage?.getItem(storageKey) ?? null;
      } catch {
        return emptyBindingsDocument();
      }
      if (!raw || !raw.trim()) return emptyBindingsDocument();
      const parsedJson: unknown = JSON.parse(raw);
      return HostBindingsDocument.parse(normalizePersistedHostBindingsDocument(parsedJson).value);
    },
    save(document: HostBindingsDocument): void {
      const validated = HostBindingsDocument.parse(document);
      let serialized = JSON.stringify(validated);
      if (serialized.length > MAX_BINDINGS_BYTES) {
        const stripped: HostBindingsDocument = {
          ...validated,
          hosts: validated.hosts.map(({ binding, enabled }) => ({ binding, enabled })),
        };
        serialized = JSON.stringify(stripped);
      }
      globalThis.localStorage?.setItem(storageKey, serialized);
    },
    clear(): void {
      try {
        globalThis.localStorage?.removeItem(storageKey);
      } catch {
        // Ignore restricted storage environments.
      }
    },
  };
}

interface WebRemoteHostsController {
  remoteHosts: NonNullable<WorkbenchPlatform["remoteHosts"]>;
  saveBindings(hosts: { binding: RemoteHostBinding; enabled: boolean }[]): Promise<void>;
  saveTree(binding: RemoteHostBinding, cached: CachedHostTree | undefined): void;
  flushTrees(): void;
  adoptFirstPairing(document: HostBindingsDocument): void;
}

function createWebRemoteHosts(
  directory: HostDirectory,
  storage: WebBindingsStorage,
  options: {
    initialBindings?: HostBindingsDocument;
    initialStorageError?: unknown;
    fetchRoute?: RouteFetch;
  } = {},
): WebRemoteHostsController {
  const fetchRoute = options.fetchRoute ?? defaultRouteFetch;
  let bindings: HostBindingsDocument = options.initialBindings ?? emptyBindingsDocument();
  let saveQueue: Promise<void> = Promise.resolve();
  let storageError: unknown = options.initialStorageError;

  function save(update: (current: HostBindingsDocument) => HostBindingsDocument): Promise<void> {
    const work = saveQueue.then(async () => {
      if (storageError) throw storageError;
      const next = update(bindings);
      storage.save(next);
      bindings = next;
    });
    saveQueue = work.catch(() => {});
    return work;
  }

  const queuedTrees = new Map<string, { binding: RemoteHostBinding; cached: CachedHostTree | undefined }>();
  let treeTimer: ReturnType<typeof setTimeout> | undefined;

  function flushTrees(): void {
    if (treeTimer !== undefined) {
      clearTimeout(treeTimer);
      treeTimer = undefined;
    }
    const updates = new Map(queuedTrees);
    queuedTrees.clear();
    if (!updates.size) return;
    void save((current) => ({
      ...current,
      hosts: current.hosts.map((row) => {
        const update = updates.get(row.binding.hostId);
        if (
          !update ||
          row.binding.grant.id !== update.binding.grant.id ||
          row.binding.dataEpoch !== update.binding.dataEpoch
        ) {
          return row;
        }
        return {
          binding: row.binding,
          enabled: row.enabled,
          ...(update.cached ? { cached: update.cached } : {}),
        };
      }),
    })).catch(console.error);
  }

  let pairing = false;
  async function pairOnce<T>(work: () => Promise<T>): Promise<T> {
    if (pairing) throw new Error("Host pairing is already in progress");
    pairing = true;
    try {
      return await work();
    } finally {
      pairing = false;
    }
  }

  async function resumePending(): Promise<string> {
    if (storageError) throw storageError;
    const pending = bindings.pending;
    if (!pending) throw new Error("No pending Host registration to resume");
    const binding = await redeemHostInvitation(pending.invitation, pending.input, fetchRoute, undefined, pending.name);
    await directory.add(binding, true);
    await save((current) => ({ ...current, pending: null }));
    return binding.hostId;
  }

  const remoteHosts: NonNullable<WorkbenchPlatform["remoteHosts"]> = {
    inspect: (invitation, signal) => inspectHostInvitation(invitation, fetchRoute, signal),
    claimByShortCode: (address, shortCode, signal) => inspectHostByShortCode(address, shortCode, fetchRoute, signal),
    pending: () => bindings.pending,
    pendingRotation: () => bindings.pendingRotation?.hostId ?? null,
    resume: () => pairOnce(resumePending),
    discardPending: () => pairOnce(() => save((current) => ({ ...current, pending: null }))),
    pair: (inspected, name) =>
      pairOnce(async () => {
        if (storageError) throw storageError;
        if (bindings.pending) throw new Error("Resolve the previous Host registration first");
        const input = await prepareDeviceRedemption(inspected, name);
        const pending = { invitation: inspected.invitation, input, name: inspected.preview.name };
        await save((current) => ({ ...current, pending }));
        return resumePending();
      }),
    pairCloudHost: (entry, accessToken, deviceName) =>
      pairOnce(async () => {
        if (storageError) throw storageError;
        const binding = await claimCloudHost(entry, accessToken, deviceName, fetchRoute);
        await directory.add(binding, true);
        return binding.hostId;
      }),
    async rotate(key) {
      await pairOnce(async () => {
        const entry = bindings.hosts.find((row) => row.binding.hostId === key);
        if (!entry) throw new Error("Host not found");
        const previous = bindings.pendingRotation;
        if (previous && previous.hostId !== key) {
          throw new Error("Resume the pending credential rotation for the previous Host first");
        }
        const pendingRotation = previous ?? prepareHostTokenRotation(entry.binding);
        if (!previous) await save((current) => ({ ...current, pendingRotation }));
        const updated = await rotateHostToken(entry.binding, pendingRotation.token, fetchRoute);
        await directory.add(updated, entry.enabled);
        await save(({ pendingRotation: _finished, ...current }) => current);
      });
    },
    storageStatus: () => ({
      backend: "localStorage",
      error: storageError ? (storageError instanceof Error ? storageError.message : String(storageError)) : null,
    }),
    resetCorruptedStorage: () =>
      pairOnce(async () => {
        const work = saveQueue.then(async () => {
          if (treeTimer !== undefined) {
            clearTimeout(treeTimer);
            treeTimer = undefined;
          }
          queuedTrees.clear();
          storage.clear();
          storageError = undefined;
          bindings = emptyBindingsDocument();
        });
        saveQueue = work.catch(() => {});
        await work;
      }),
    setAlias: (key, alias) => directory.setAlias(key, alias),
  };

  return {
    remoteHosts,
    adoptFirstPairing(document) {
      if (pairing || storageError || bindings.hosts.length || bindings.pending || bindings.pendingRotation) return;
      if (!directory.replaceBindings) return;
      // The other tab has already committed the device. Hydrate this empty
      // directory in place without another redemption, write or page reload.
      bindings = document;
      void directory.replaceBindings(document.hosts).catch(() => {
        // The grant is durable. Reloading the app can restore it normally.
      });
    },
    saveBindings: (hosts) =>
      save((current) => {
        const prior = new Map(current.hosts.map((row) => [row.binding.hostId, row]));
        const { pendingRotation, ...rest } = current;
        const preserve =
          pendingRotation &&
          hosts.some(
            (row) => row.binding.hostId === pendingRotation.hostId && row.binding.grant.id === pendingRotation.grantId,
          );
        return {
          ...rest,
          ...(preserve ? { pendingRotation } : {}),
          hosts: hosts.map(({ binding, enabled }) => {
            const old = prior.get(binding.hostId);
            const cached =
              old?.binding.grant.id === binding.grant.id && old.binding.dataEpoch === binding.dataEpoch
                ? old.cached
                : undefined;
            return { binding, enabled, ...(cached ? { cached } : {}) };
          }),
        };
      }),
    saveTree(binding, cached) {
      queuedTrees.set(binding.hostId, { binding, cached });
      if (!cached) flushTrees();
      else treeTimer ??= setTimeout(flushTrees, 1000);
    },
    flushTrees,
  };
}

export interface StartWebRemoteWorkbenchOptions {
  initialInvite?: string | null;
  storage?: WebBindingsStorage;
  fetchRoute?: RouteFetch;
  storageKey?: string | null;
  autoOnboard?: boolean;
  platform?: WorkbenchPlatform;
  /** Optional catalog load promise; when supplied, store boot starts immediately while mount waits for i18n. */
  catalogReady?: Promise<unknown>;
}

export function startWebRemoteWorkbench(root: HTMLElement, options: StartWebRemoteWorkbenchOptions = {}): () => void {
  const storage = options.storage ?? createWebBindingsStorage();
  const fetchRoute = options.fetchRoute ?? defaultRouteFetch;

  let initialBindings: HostBindingsDocument = emptyBindingsDocument();
  let initialStorageError: unknown;
  try {
    initialBindings = storage.load();
  } catch (error) {
    initialStorageError = error;
  }

  const initialInvite = options.initialInvite ?? null;

  const noLocalClient = createHostClient({
    baseUrl: "https://web-remote-no-local.invalid",
    fetch: async () => {
      throw new HostRequestError(401, "web_remote_no_local_host", "This browser connects through paired remote Hosts");
    },
  });

  let manager: WebRemoteHostsController | null = null;
  const store = createHostDirectoryStore(noLocalClient, fetchRoute, {
    initialHosts: initialBindings.hosts,
    remoteOnly: true,
    sharedSse: true,
    saveBindings: (rows) => manager?.saveBindings(rows) ?? Promise.resolve(),
    saveTree: (binding, cached) => manager?.saveTree(binding, cached),
  });
  manager = createWebRemoteHosts(store.directory, storage, {
    initialBindings,
    initialStorageError,
    fetchRoute,
  });

  const pendingDeepLinks: Array<{ url: string; invite?: string }> = [];
  if (initialInvite) {
    pendingDeepLinks.push({ url: initialInvite, invite: initialInvite });
  }
  const consumePendingDeepLinks = () => pendingDeepLinks.splice(0);

  let unmount: (() => void) | null = null;
  let disposed = false;
  let demoActive = false;
  let demoLoading = false;
  let demoCleanup: (() => void) | null = null;

  const basePlatform: WorkbenchPlatform = {
    ...(options.platform ?? webPlatform()),
    remoteHosts: manager.remoteHosts,
    consumePendingDeepLinks,
  };
  const firstConnection = !initialBindings.hosts.length && !initialBindings.pending && !initialStorageError;
  if (basePlatform.webApp && firstConnection && !initialInvite && !options.storage) {
    basePlatform.webApp = {
      ...basePlatform.webApp,
      watchLocalPairing: () =>
        watchLocalPairing(storage, (document) => {
          if (disposed || demoActive || demoLoading || store.getState().hostSources?.length) return;
          manager?.adoptFirstPairing(document);
        }),
    };
  }

  const resolvedStorageKey = options.storageKey === undefined ? "ramulus.workbench.remote.v1" : options.storageKey;
  store.directory.setNetworkType?.(detectBrowserNetworkType());
  if (!initialInvite) {
    const priorityHost = readSavedPriorityHostKey(resolvedStorageKey);
    if (priorityHost) store.directory.setPriorityHostKey?.(priorityHost);
  }
  store.start();
  if (!initialInvite) preloadSavedConversation(store, resolvedStorageKey);

  const mountReal = (allowAutoOnboard: boolean) => {
    if (disposed) return;
    const realPlatform: WorkbenchPlatform = {
      ...basePlatform,
      demoMode: {
        active: false,
        enter: () => void enterDemo(),
        exit: () => exitDemo(),
      },
    };
    unmount = mountWorkbench(root, {
      store,
      platform: realPlatform,
      storageKey: resolvedStorageKey,
      autoOnboard: allowAutoOnboard,
      manageStore: false,
    });
  };

  const exitDemo = () => {
    if (!demoActive || disposed) return;
    demoActive = false;
    const cleanup = demoCleanup;
    demoCleanup = null;
    cleanup?.();
    mountReal(false);
  };

  const enterDemo = async () => {
    if (disposed || demoActive || demoLoading) return;
    demoLoading = true;
    try {
      const { createFixtureClient } = await import("@ramulus/workbench-ui/fixtures");
      if (disposed) return;
      unmount?.();
      unmount = null;
      const demoClient = createFixtureClient({ script: false });
      const demoStore = createHostStore(demoClient, { reconnectDelayMs: 500 });
      const demoPlatform: WorkbenchPlatform = {
        ...basePlatform,
        demoMode: {
          active: true,
          enter: () => {},
          exit: () => exitDemo(),
        },
      };
      const demoUnmount = mountWorkbench(root, {
        store: demoStore,
        platform: demoPlatform,
        storageKey: null,
        seedPrefsFromKey: resolvedStorageKey,
        synthetic: true,
        autoOnboard: false,
        manageStore: true,
      });
      demoActive = true;
      demoCleanup = () => {
        demoUnmount();
        demoStore.stop();
        demoClient.dispose();
      };
    } catch (err) {
      console.error("[web:remote-shell] Could not launch interactive demo:", err);
      if (!disposed && !unmount && !demoActive) mountReal(false);
    } finally {
      demoLoading = false;
    }
  };

  const wantsInitialDemo =
    !initialInvite &&
    initialBindings.hosts.length === 0 &&
    typeof location !== "undefined" &&
    new URLSearchParams(location.search).get("demo") === "1";

  const doMount = () => {
    if (disposed) return;
    if (wantsInitialDemo) {
      void enterDemo();
    } else {
      // Unpaired visitors can start locally, try the demo or pair immediately.
      const resume = resumePairedApp(initialBindings, basePlatform.webApp?.getState());
      mountReal(!firstConnection && !resume && (options.autoOnboard ?? true));
    }
  };
  if (options.catalogReady) {
    void options.catalogReady.finally(doMount);
  } else {
    doMount();
  }

  const onHashChange = () => {
    const invite = extractInviteFromLocation(window.location);
    if (!invite) return;
    try {
      const cleanPath = /^\/invite\/?$/i.test(window.location.pathname) ? "/" : window.location.pathname;
      history.replaceState(null, "", cleanPath);
    } catch {
      // Ignore history restrictions
    }
    if (demoActive) exitDemo();
    window.dispatchEvent(new CustomEvent("ramulus:deep-link", { detail: { url: invite, invite } }));
  };
  let onlineCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
  let backgroundSuspendTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRecheckAt = Date.now();
  const triggerNetworkRecheck = () => {
    const sources = store.getState().hostSources ?? [];
    if (!sources.some((source) => source.enabled && source.connection !== "unauthorized")) return;
    lastRecheckAt = Date.now();
    void store.directory.recheck(undefined, { reason: "network" }).catch(() => {});
  };
  const onOnline = () => {
    store.directory.setNetworkType?.(detectBrowserNetworkType());
    if (onlineCoalesceTimer !== null) return;
    onlineCoalesceTimer = setTimeout(() => {
      onlineCoalesceTimer = null;
      triggerNetworkRecheck();
    }, 250);
  };
  const onConnectionChange = () => {
    const nextType = detectBrowserNetworkType();
    store.directory.setNetworkType?.(nextType);
    if (nextType !== "none") onOnline();
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      manager?.flushTrees();
      if (backgroundSuspendTimer !== null) clearTimeout(backgroundSuspendTimer);
      backgroundSuspendTimer = setTimeout(() => {
        backgroundSuspendTimer = null;
        if (!disposed && document.visibilityState === "hidden") {
          store.directory.suspend?.();
        }
      }, BACKGROUND_SUSPEND_MS);
      return;
    }
    if (document.visibilityState !== "visible") return;
    if (backgroundSuspendTimer !== null) {
      clearTimeout(backgroundSuspendTimer);
      backgroundSuspendTimer = null;
    }
    const resumed = store.directory.resume?.() === true;
    if (resumed) {
      lastRecheckAt = Date.now();
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (Date.now() - lastRecheckAt < 15_000) return;
    triggerNetworkRecheck();
  };
  const onSwMessage = (event: MessageEvent) => {
    const data = event.data;
    if (data && typeof data === "object" && (data as { type?: unknown }).type === "ramulus:notification-click") {
      window.dispatchEvent(new CustomEvent("ramulus:notification-click", { detail: data }));
    }
  };
  const onPageHide = (event: PageTransitionEvent) => {
    manager?.flushTrees();
    if (event.persisted) {
      // Release Web Lock / SSE cleanly so the browser can preserve this page in bfcache.
      store.directory.suspend?.();
    }
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) {
      if (backgroundSuspendTimer !== null) {
        clearTimeout(backgroundSuspendTimer);
        backgroundSuspendTimer = null;
      }
      store.directory.resume?.();
      lastRecheckAt = Date.now();
    }
  };

  window.addEventListener("hashchange", onHashChange);
  window.addEventListener("online", onOnline);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  document.addEventListener("visibilitychange", onVisibilityChange);
  const netConn = (navigator as { connection?: EventTarget } | undefined)?.connection;
  netConn?.addEventListener?.("change", onConnectionChange);
  navigator.serviceWorker?.addEventListener?.("message", onSwMessage);

  return () => {
    if (disposed) return;
    disposed = true;
    if (onlineCoalesceTimer !== null) {
      clearTimeout(onlineCoalesceTimer);
      onlineCoalesceTimer = null;
    }
    if (backgroundSuspendTimer !== null) {
      clearTimeout(backgroundSuspendTimer);
      backgroundSuspendTimer = null;
    }
    window.removeEventListener("hashchange", onHashChange);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    netConn?.removeEventListener?.("change", onConnectionChange);
    navigator.serviceWorker?.removeEventListener?.("message", onSwMessage);
    manager?.flushTrees();
    demoCleanup?.();
    demoCleanup = null;
    demoActive = false;
    unmount?.();
    store.dispose?.();
  };
}
