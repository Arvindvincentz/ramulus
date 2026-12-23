import {
  assertReviewedDeviceGrant,
  claimCloudHost,
  createHostClient,
  createHostDirectoryStore,
  defaultRouteFetch,
  HostRequestError,
  inspectHostByShortCode,
  inspectHostInvitation,
  prepareDeviceRedemption,
  prepareHostTokenRotation,
  redeemHostInvitation,
  rotateHostToken,
} from "@ramulus/client";
import { HostBindingsDocument, type HostConnections, normalizePersistedHostBindingsDocument } from "@ramulus/core";
import {
  beginShellResize,
  type DesktopDeepLinkPayload,
  type DesktopOpenFilePayload,
  mountWorkbench,
  preloadSavedConversation,
  readSavedPriorityHostKey,
  setOutboxStorageKey,
  setWindowInactive,
  type WorkbenchPlatform,
} from "@ramulus/workbench-ui";
import { outboxKey, windowStorageKey } from "@ramulus/workbench-ui/windows";
import type { DesktopBootstrapArgs } from "./boot.ts";
import { connectDesktopActivityLifecycle } from "./window-activity.ts";
import "@ramulus/workbench-ui/styles.css";

const FOCUS_RECHECK_COOLDOWN_MS = 15_000;
const PERIODIC_HEARTBEAT_STALE_MS = 25_000;
const ROUTE_PRIORITY = { lan: 0, tailscale: 1, relay: 2 } as const;
const MAX_PENDING_EVENTS = 32;

function readBuildFlag(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

// Native actions can arrive as a newly opened Workbench mounts its React listeners.
function bufferNativeEvent<T>(subscribe?: (listener: (payload: T) => void) => () => void) {
  const pending: T[] = [];
  const listeners = new Set<(payload: T) => void>();
  const unsubscribe = subscribe?.((payload) => {
    if (listeners.size === 0) {
      if (pending.length >= MAX_PENDING_EVENTS) pending.shift();
      pending.push(payload);
      return;
    }
    for (const listener of listeners) listener(payload);
  });
  return {
    subscribe(listener: (payload: T) => void) {
      listeners.add(listener);
      for (const payload of pending.splice(0)) listener(payload);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: unsubscribe,
  };
}

export function startDesktopWorkbench({ root, bridge, connection, savedBindings }: DesktopBootstrapArgs): void {
  // Relies on HostClient's built-in cached getToken() and LocalHostControl's 30s connection cache.
  const client = createHostClient({
    baseUrl: connection.baseUrl,
    getToken: async () => {
      const next = await bridge.host();
      if (next.baseUrl && next.baseUrl !== client.baseUrl) {
        client.setBaseUrl?.(next.baseUrl);
      }
      if (!next.token) {
        throw new HostRequestError(503, "local_host_unavailable", "Local Host is not running");
      }
      return next.token;
    },
  });
  const { hostConnections } = client;
  if (!hostConnections) throw new Error("Local Host connections are unavailable");
  const bindingsKey = "ramulus.desktop.connections.v1";
  const registry = {
    read: () => hostConnections.read(),
    async update(change: Parameters<typeof hostConnections.update>[0]) {
      const next = await hostConnections.update(change);
      if (bridge.desktop?.windows) {
        try {
          localStorage.setItem(bindingsKey, String(next.revision));
        } catch {}
      }
      return next;
    },
  };
  let connections: HostConnections | undefined;
  let legacy: HostBindingsDocument | undefined;
  let legacyChecked = Boolean(savedBindings);
  if (savedBindings) {
    const parsed = HostBindingsDocument.safeParse(
      normalizePersistedHostBindingsDocument(JSON.parse(savedBindings)).value,
    );
    if (parsed.success) legacy = parsed.data;
  }

  async function ensureLegacyLoaded(): Promise<HostBindingsDocument | undefined> {
    if (legacyChecked) return legacy;
    legacyChecked = true;
    try {
      const saved = await bridge.loadHostBindings();
      if (saved) {
        const parsed = HostBindingsDocument.safeParse(normalizePersistedHostBindingsDocument(JSON.parse(saved)).value);
        if (parsed.success) legacy = parsed.data;
      }
    } catch {
      // Ignore legacy storage errors when the Host connection registry is available.
    }
    return legacy;
  }
  const store = createHostDirectoryStore(client, defaultRouteFetch, {
    sharedSse: !!bridge.desktop?.windows,
    initialHosts: legacy?.hosts ?? [],
    async saveBinding(key, row) {
      const known = connections?.hosts.find(({ binding }) => binding.hostId === key);
      connections = await registry.update((current) => {
        const stored = current.hosts.find(({ binding }) => binding.hostId === key);
        if (known?.binding.grant.id !== stored?.binding.grant.id) {
          throw new HostRequestError(409, "host_connections_changed", "This Host was paired again in another client");
        }
        if (!row) {
          return {
            ...current,
            hosts: current.hosts.filter(({ binding }) => binding.hostId !== key),
            ...(current.pendingRotation?.hostId === key && { pendingRotation: undefined }),
          };
        }
        const { cached: _cache, ...requested } = row;
        if (!stored || !known) return { ...current, hosts: [...current.hosts, requested] };
        const credentialChanged =
          requested.binding.grant.id !== known.binding.grant.id ||
          requested.binding.token !== known.binding.token ||
          requested.binding.dataEpoch !== known.binding.dataEpoch ||
          requested.binding.publicKey !== known.binding.publicKey;
        const binding = credentialChanged ? { ...requested.binding } : { ...stored.binding };
        if (!credentialChanged) {
          if (requested.binding.mode !== known.binding.mode) binding.mode = requested.binding.mode;
          if (requested.binding.alias !== known.binding.alias) {
            if (requested.binding.alias === undefined) delete binding.alias;
            else binding.alias = requested.binding.alias;
          }
          if (requested.binding.name !== known.binding.name) binding.name = requested.binding.name;
          if (JSON.stringify(requested.binding.routes) !== JSON.stringify(known.binding.routes)) {
            binding.routes = requested.binding.routes;
          }
        }
        const enabled = requested.enabled === known.enabled ? stored.enabled : requested.enabled;
        return {
          ...current,
          hosts: current.hosts.map((record) => (record === stored ? { ...record, binding, enabled } : record)),
        };
      });
    },
  });

  let refreshing: Promise<void> | undefined;
  function refreshBindings() {
    refreshing ??= (async () => {
      let current = await registry.read();
      if (!current.desktopImported) {
        const original = await ensureLegacyLoaded();
        if (original?.hosts.length) {
          current = await registry.update((saved) => {
            if (saved.desktopImported) return saved;
            const known = new Set(saved.hosts.map(({ binding }) => binding.hostId));
            const persisted = original.hosts.filter(({ binding }) => !known.has(binding.hostId));
            return {
              ...saved,
              desktopImported: true,
              hosts: [...saved.hosts, ...persisted.map(({ binding, enabled }) => ({ binding, enabled }))].slice(0, 32),
              ...(original.pendingRotation && !saved.pendingRotation && { pendingRotation: original.pendingRotation }),
            };
          });
        }
        if (current.desktopImported && original && !original.pending) {
          // Clean up legacy host-bindings.enc once migrated so future boots never decrypt it again.
          legacy = { ...original, hosts: [], pending: null, pendingRotation: undefined };
          void bridge.saveHostBindings(JSON.stringify(legacy)).catch(() => {});
        }
      }
      if (!connections || current.revision > connections.revision) {
        connections = current;
        await store.directory.replaceBindings?.(current.hosts);
      }
    })().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }

  function refreshBindingsInBackground(): void {
    void refreshBindings().catch((error: unknown) => {
      // The Host connection state already presents this during startup or a deliberate stop.
      if (error instanceof HostRequestError && error.code === "local_host_unavailable") return;
      console.error("[desktop:host-connections] Could not refresh saved Hosts:", error);
    });
  }

  let pairing = false;
  async function pairOnce<T>(work: () => Promise<T>) {
    if (pairing) throw new Error("Host pairing is already in progress");
    pairing = true;
    try {
      await refreshBindings();
      return await work();
    } finally {
      pairing = false;
    }
  }
  function pendingReview() {
    return connections?.reviews[0] ?? null;
  }
  async function resumePending() {
    const review = pendingReview();
    const pending = review ?? legacy?.pending;
    if (!pending) throw new Error("No pending Host registration to resume");
    const binding = await redeemHostInvitation(
      pending.invitation,
      pending.input,
      defaultRouteFetch,
      undefined,
      review?.preview.name ?? legacy?.pending?.name,
    );
    if (review) assertReviewedDeviceGrant(binding, review.preview);
    connections = await registry.update((current) => {
      const reviewId = pending.invitation.id;
      if (current.hosts.some((row) => row.reviewId === reviewId)) return current;
      if (review && !current.reviews.some(({ invitation }) => invitation.id === reviewId)) {
        throw new HostRequestError(409, "host_connections_changed", "The original Host review is no longer available");
      }
      const previous = current.hosts.find((row) => row.binding.hostId === binding.hostId);
      const alias = review?.alias ?? previous?.binding.alias;
      const priorMode = previous?.binding.mode;
      return {
        ...current,
        hosts: [
          ...current.hosts.filter((row) => row !== previous),
          {
            binding: {
              ...binding,
              ...(alias && { alias }),
              ...(priorMode && binding.routes.some(({ kind }) => kind === priorMode) && { mode: priorMode }),
            },
            enabled: previous?.enabled ?? true,
            reviewId,
          },
        ],
        reviews: current.reviews.filter(({ invitation }) => invitation.id !== reviewId),
        ...(current.pendingRotation?.hostId === binding.hostId && { pendingRotation: undefined }),
      };
    });
    if (legacy?.pending) {
      legacy = { ...legacy, pending: null };
      await bridge.saveHostBindings(JSON.stringify(legacy));
    }
    await store.directory.replaceBindings?.(connections.hosts);
    return binding.hostId;
  }

  // Cold-launch and live delivery for deep links and files.
  const pendingDeepLinks: DesktopDeepLinkPayload[] = [];
  const pendingOpenFiles: DesktopOpenFilePayload[] = [];
  const deepLinkListeners = new Set<(payload: DesktopDeepLinkPayload) => void>();
  const openFileListeners = new Set<(payload: DesktopOpenFilePayload) => void>();
  let deepLinksConsumed = false;

  const pushBounded = <T>(queue: T[], item: T) => {
    queue.push(item);
    while (queue.length > MAX_PENDING_EVENTS) queue.shift();
  };

  const deliverDeepLink = (payload: DesktopDeepLinkPayload) => {
    if (!deepLinksConsumed && deepLinkListeners.size === 0) {
      pushBounded(pendingDeepLinks, payload);
      return;
    }
    if (deepLinkListeners.size > 0) {
      for (const listener of deepLinkListeners) listener(payload);
      return;
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent<DesktopDeepLinkPayload>("ramulus:deep-link", { detail: payload }));
    }
  };

  const deliverOpenFile = (payload: DesktopOpenFilePayload) => {
    if (openFileListeners.size === 0) {
      pushBounded(pendingOpenFiles, payload);
      return;
    }
    for (const listener of openFileListeners) listener(payload);
  };

  const unsubDeepLink = bridge.onDeepLink?.(deliverDeepLink);
  const unsubOpenFile = bridge.onOpenFile?.(deliverOpenFile);
  const menuActions = bufferNativeEvent(bridge.onMenuAction);
  const trayActions = bufferNativeEvent(bridge.onTrayAction);
  const notificationClicks = bufferNativeEvent(bridge.onNotificationClick);
  const quickEntries = bufferNativeEvent(bridge.onQuickEntrySubmit);
  let fullscreen = false;
  let fullscreenObserved = false;
  const fullscreenListeners = new Set<() => void>();
  const updateFullscreen = (active: boolean) => {
    fullscreenObserved = true;
    if (fullscreen === active) return;
    fullscreen = active;
    for (const listener of fullscreenListeners) listener();
  };
  const unsubFullscreen = bridge.onWindowFullscreenChanged(updateFullscreen);
  let endWindowResize: (() => void) | null = null;
  const unsubWindowResizePhase = bridge.onWindowResizePhase?.((active) => {
    if (active) {
      endWindowResize ??= beginShellResize();
    } else if (endWindowResize) {
      const end = endWindowResize;
      endWindowResize = null;
      end();
    }
  });
  void bridge
    .getWindowFullscreen()
    .then((active) => {
      if (!fullscreenObserved) updateFullscreen(active);
    })
    .catch(() => {});

  const distribution = import.meta.env.VITE_RAMULUS_DISTRIBUTION === "nightly" ? "nightly" : undefined;
  if (distribution) document.title = "Ramulus Nightly";
  const buildSha = readBuildFlag(import.meta.env.VITE_RAMULUS_BUILD_SHA);
  const buildDate = readBuildFlag(import.meta.env.VITE_RAMULUS_BUILD_DATE);
  const buildSummary = readBuildFlag(import.meta.env.VITE_RAMULUS_BUILD_SUMMARY);
  const platform: WorkbenchPlatform = {
    kind: "desktop",
    ...(distribution ? { distribution } : {}),
    ...(buildSha ? { buildSha } : {}),
    ...(buildDate ? { buildDate } : {}),
    ...(buildSummary ? { buildSummary } : {}),
    pickFolder: bridge.pickFolder,
    pickFolders: bridge.pickFolders,
    openExternal: (url) => void bridge.openExternal(url).catch(console.error),
    ...(bridge.platform === "darwin"
      ? { openSystemPrivacySettings: (pane) => bridge.openSystemPrivacySettings(pane) }
      : {}),
    ...(bridge.systemPermissions ? { systemPermissions: bridge.systemPermissions } : {}),
    refreshComputerRuntime: () => bridge.refreshComputerRuntime(),
    revealPath: (path) => void bridge.revealPath(path).catch(console.error),
    device: {
      saveFile: async (input) => {
        const isStreamUrl = Boolean(
          input.url && /^https?:\/\/[^/]+\/media-stream\/[A-Za-z0-9_-]{32,96}(?:[?#]|$)/i.test(input.url),
        );
        const safeUrl = isStreamUrl ? input.url : undefined;
        let bytes = input.bytes;
        if (!bytes && !input.localPath && !safeUrl) {
          if (input.blob) {
            bytes = new Uint8Array(await input.blob.arrayBuffer());
          } else if (input.text === undefined && input.url) {
            const res = await fetch(input.url);
            if (!res.ok) throw new Error(`Failed to read file (${res.status})`);
            bytes = new Uint8Array(await res.arrayBuffer());
          }
        }
        return bridge.saveFile({
          filename: input.filename,
          ...(input.mimeType ? { mimeType: input.mimeType } : {}),
          ...(input.mode ? { mode: input.mode } : {}),
          ...(bytes ? { bytes } : {}),
          ...(input.text !== undefined ? { text: input.text } : {}),
          ...(safeUrl ? { url: safeUrl } : {}),
          ...(input.localPath ? { localPath: input.localPath } : {}),
        });
      },
      copyFile: async (input) => bridge.copyFile(input),
      copyImage: async (input) => bridge.copyImage(input),
    },
    notifications: {
      checkPermission: async () => "granted",
      requestPermission: async () => "granted",
      notify: async (payload) => {
        return Boolean(await bridge.notify?.(payload));
      },
      dismissByTag: async (tag) => {
        await bridge.dismissNotification?.(tag);
      },
    },
    ...(bridge.desktop ? { desktop: bridge.desktop } : {}),
    desktopEvents: {
      onMenuAction: menuActions.subscribe,
      onWebviewShortcut: (listener) => bridge.onWebviewShortcut?.(listener) ?? (() => {}),
      onNotificationClick: notificationClicks.subscribe,
      onTrayAction: trayActions.subscribe,
      onDeepLink: (listener) => {
        deepLinkListeners.add(listener);
        if (pendingDeepLinks.length > 0) {
          for (const item of pendingDeepLinks.splice(0)) listener(item);
        }
        return () => {
          deepLinkListeners.delete(listener);
        };
      },
      onOpenFile: (listener) => {
        openFileListeners.add(listener);
        if (pendingOpenFiles.length > 0) {
          for (const item of pendingOpenFiles.splice(0)) listener(item);
        }
        return () => {
          openFileListeners.delete(listener);
        };
      },
      onQuickEntrySubmit: quickEntries.subscribe,
    },
    consumePendingDeepLinks: () => {
      deepLinksConsumed = true;
      return pendingDeepLinks.splice(0);
    },
    browser: {
      nativeWebview: true,
      ...bridge.browser,
    },
    ...(bridge.computerLive ? { computerLive: bridge.computerLive } : {}),
    localHost: {
      status: bridge.localHostStatus,
      diagnose: bridge.diagnoseLocalHost,
      recover: async (req) => {
        const result = await bridge.recoverLocalHost(req);
        if (result.baseUrl && result.baseUrl !== client.baseUrl) {
          client.setBaseUrl?.(result.baseUrl);
        }
        if (result.ok || result.baseUrl !== result.previousBaseUrl) {
          void store.directory.recheck(undefined, { reason: "network" }).catch(() => {});
        }
        return result;
      },
      revealLog: bridge.revealLocalHostLog,
      review: bridge.reviewLocalHost,
      apply: bridge.applyLocalHost,
      deferRestart: bridge.deferRestartLocalHost,
      cancelDeferredRestart: bridge.cancelDeferredRestartLocalHost,
      operation: bridge.localHostOperation,
    },
    remoteHosts: {
      inspect: (invitation, signal) => inspectHostInvitation(invitation, defaultRouteFetch, signal),
      claimByShortCode: (address, shortCode, signal) =>
        inspectHostByShortCode(address, shortCode, defaultRouteFetch, signal),
      pending: () => {
        const review = pendingReview();
        return review
          ? { invitation: review.invitation, input: review.input, name: review.preview.name }
          : (legacy?.pending ?? null);
      },
      pendingRotation: () => connections?.pendingRotation?.hostId ?? null,
      resume: () => pairOnce(resumePending),
      discardPending: () =>
        pairOnce(async () => {
          const reviewId = pendingReview()?.invitation.id;
          if (reviewId) {
            connections = await registry.update((current) => ({
              ...current,
              reviews: current.reviews.filter(({ invitation }) => invitation.id !== reviewId),
            }));
          } else if (legacy) {
            legacy = { ...legacy, pending: null };
            await bridge.saveHostBindings(JSON.stringify(legacy));
          }
        }),
      pair: (inspected, name) =>
        pairOnce(async () => {
          const local = store.getState().hostSources?.find((source) => source.local);
          if (local?.host?.id === inspected.invitation.hostId) {
            throw new Error("This Host is already connected locally");
          }
          const input = await prepareDeviceRedemption(inspected, name);
          if (legacy?.pending) throw new Error("Resolve the previous Host registration first");
          connections = await registry.update((current) => {
            if (current.reviews.length) throw new Error("Resolve the previous Host registration first");
            return { ...current, reviews: [...current.reviews, { ...inspected, input }] };
          });
          return resumePending();
        }),
      pairCloudHost: (entry, accessToken, deviceName) =>
        pairOnce(async () => {
          const local = store.getState().hostSources?.find((source) => source.local);
          if (local?.host?.id === entry.hostId) {
            throw new Error("This Host is already connected locally");
          }
          const binding = await claimCloudHost(entry, accessToken, deviceName, defaultRouteFetch);
          await store.directory.add(binding, true);
          return binding.hostId;
        }),
      async rotate(key) {
        await pairOnce(async () => {
          const entry = connections?.hosts.find((row) => row.binding.hostId === key);
          if (!entry) throw new Error("Host not found");
          const previous = connections?.pendingRotation;
          if (previous && previous.hostId !== key) {
            throw new Error("Resume the pending credential rotation for the previous Host first");
          }
          const pendingRotation = previous ?? prepareHostTokenRotation(entry.binding);
          if (!previous) {
            connections = await registry.update((current) => {
              const currentEntry = current.hosts.find(({ binding }) => binding.hostId === key);
              if (current.pendingRotation || currentEntry?.binding.token !== entry.binding.token) {
                throw new HostRequestError(
                  409,
                  "host_connections_changed",
                  "Host credentials changed in another client",
                );
              }
              return { ...current, pendingRotation };
            });
          }
          const updated = await rotateHostToken(entry.binding, pendingRotation.token, defaultRouteFetch);
          connections = await registry.update((current) => {
            if (current.pendingRotation?.token !== pendingRotation.token) return current;
            const { pendingRotation: _done, ...remaining } = current;
            return {
              ...remaining,
              hosts: current.hosts.map((row) =>
                row.binding.hostId === key && row.binding.grant.id === pendingRotation.grantId
                  ? { ...row, binding: { ...row.binding, token: updated.token } }
                  : row,
              ),
            };
          });
          await store.directory.replaceBindings?.(connections.hosts);
        });
      },
    },
    ...(bridge.sandboxFrame ? { sandboxFrame: bridge.sandboxFrame } : {}),
    window: {
      fullscreen: {
        isActive: () => fullscreen,
        subscribe(listener) {
          fullscreenListeners.add(listener);
          return () => fullscreenListeners.delete(listener);
        },
        toggle: bridge.toggleWindowFullscreen,
      },
      trafficLights: bridge.platform === "darwin",
      titleBarOverlay: bridge.platform === "win32",
      translucency: bridge.platform === "darwin",
      draggableTitleBar: true,
      ...(bridge.platform === "win32" && bridge.showAppMenu
        ? (() => {
            const showAppMenu = bridge.showAppMenu;
            return { showAppMenu: (anchor?: { x: number; y: number }) => showAppMenu(anchor) };
          })()
        : {}),
      ...(bridge.platform === "win32" && bridge.getAppMenu && bridge.runAppMenuItem
        ? (() => {
            const getAppMenu = bridge.getAppMenu;
            const runAppMenuItem = bridge.runAppMenuItem;
            return {
              getAppMenu: () => getAppMenu(),
              runAppMenuItem: (path: number[]) => runAppMenuItem(path),
            };
          })()
        : {}),
      setAppearance: (appearance, bgColor) => bridge.setWindowAppearance(appearance, bgColor),
      setTranslucency: (enabled, bgColor) => bridge.setWindowTranslucency(enabled, bgColor),
      setZoomFactor: (factor, headerHeight) => bridge.setWindowZoomFactor?.(factor, headerHeight),
    },
  };

  const grantChecks = new Set<string>();
  const unsubscribeGrantChecks = store.subscribeTree?.(() => {
    for (const source of store.getState().hostSources ?? []) {
      if (source.local) continue;
      const key = source.key;
      if (source.connection !== "live") {
        grantChecks.delete(key);
        continue;
      }
      const row = connections?.hosts.find(({ binding }) => binding.hostId === key);
      const remote = store.directory.clientForHost?.(key);
      if (!row || !remote?.deviceGrant || grantChecks.has(key)) continue;
      grantChecks.add(key);
      void remote
        .deviceGrant()
        .then(async (grant) => {
          if (grant.id !== row.binding.grant.id || JSON.stringify(grant) === JSON.stringify(row.binding.grant)) return;
          connections = await registry.update((current) => {
            const matching = current.hosts.find(({ binding }) => binding.hostId === key);
            if (!matching || matching.binding.token !== row.binding.token) return current;
            return {
              ...current,
              hosts: current.hosts.map((entry) =>
                entry === matching ? { ...entry, binding: { ...entry.binding, grant } } : entry,
              ),
            };
          });
          await store.directory.replaceBindings?.(connections.hosts);
        })
        .catch(() => grantChecks.delete(key));
    }
  });
  const identity = bridge.desktop?.windows?.identity;
  const storageKey = windowStorageKey(identity?.id);
  if (identity) setOutboxStorageKey(outboxKey(storageKey));
  const priorityHost = readSavedPriorityHostKey(storageKey);
  if (priorityHost) store.directory.setPriorityHostKey?.(priorityHost);
  store.start();
  preloadSavedConversation(store, storageKey);
  refreshBindingsInBackground();
  mountWorkbench(root, {
    store,
    platform,
    storageKey,
    autoOnboard: !identity || identity.id === "initial",
    manageStore: false,
  });

  // Drain any cold-launch deep links (and trigger main-process open-file flush) after Workbench mounts.
  void bridge
    .consumePendingDeepLinks?.()
    .then((items) => {
      if (!Array.isArray(items)) return;
      for (const item of items) {
        if (item && typeof item.url === "string") deliverDeepLink(item);
      }
    })
    .catch(() => {});

  // Initialize to mount time so initial ready-to-show window focus doesn't fire a duplicate boot recheck.
  let lastRecheckAt = Date.now();
  const recheck = (reason: "periodic" | "network" = "periodic") => {
    lastRecheckAt = Date.now();
    refreshBindingsInBackground();
    void store.directory.recheck(undefined, { reason }).catch(() => {});
  };
  let networkChangeTimer: ReturnType<typeof setTimeout> | null = null;
  const onNetworkChange = () => {
    if (networkChangeTimer !== null) return;
    networkChangeTimer = setTimeout(() => {
      networkChangeTimer = null;
      void bridge
        .host(false)
        .then((next) => {
          if (next?.baseUrl && next.baseUrl !== client.baseUrl) {
            client.setBaseUrl?.(next.baseUrl);
          }
        })
        .catch(() => {})
        .finally(() => recheck("network"));
    }, 350);
  };
  const onPowerResume = (resumed: boolean) => {
    // Resume suspended Relay/SSE streams at 0ms without paying the 350ms network debounce!
    lastRecheckAt = Date.now();
    void bridge
      .host(false)
      .then((next) => {
        if (next?.baseUrl && next.baseUrl !== client.baseUrl) {
          client.setBaseUrl?.(next.baseUrl);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!resumed) recheck("network");
        else refreshBindingsInBackground();
      });
  };
  const activityConnection = connectDesktopActivityLifecycle({
    bridge,
    suspend: () => store.directory.suspend?.(),
    resume: () => store.directory.resume?.(),
    onWindowInactive: setWindowInactive,
    onPowerResume,
  });
  const onFocus = () => {
    if (Date.now() - lastRecheckAt < FOCUS_RECHECK_COOLDOWN_MS) return;
    recheck("periodic");
  };
  const periodicRecheckKeys = (): string[] => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return [];
    const sources = store.getState().hostSources ?? [];
    const now = Date.now();
    const keys: string[] = [];
    for (const source of sources) {
      if (!source.enabled || source.connection !== "live") continue;
      let needs = false;
      if (!source.local && source.mode === "auto" && source.path) {
        const currentRank = ROUTE_PRIORITY[source.path];
        if (source.paths.some((candidate) => ROUTE_PRIORITY[candidate] < currentRank)) {
          needs = true;
        }
      }
      if (!needs) {
        const lastAct = store.directory.lastActivityAt?.(source.key) ?? null;
        if (lastAct === null || now - lastAct >= PERIODIC_HEARTBEAT_STALE_MS) {
          needs = true;
        }
      }
      if (needs) keys.push(source.key);
    }
    return keys;
  };
  window.addEventListener("online", onNetworkChange);
  const onBindingsChanged = (event: StorageEvent) => {
    if (event.key === bindingsKey && Number(event.newValue) > (connections?.revision ?? -1))
      refreshBindingsInBackground();
  };
  if (identity) window.addEventListener("storage", onBindingsChanged);
  window.addEventListener("focus", onFocus);
  const network = (navigator as Navigator & { connection?: EventTarget }).connection;
  network?.addEventListener("change", onNetworkChange);
  const timer = setInterval(() => {
    if (document.visibilityState !== "visible") return;
    const keys = periodicRecheckKeys();
    if (keys.length === 0) return;
    lastRecheckAt = Date.now();
    for (const key of keys) {
      void store.directory.recheck(key, { reason: "periodic" }).catch(() => {});
    }
  }, 30_000);
  window.addEventListener(
    "pagehide",
    () => {
      activityConnection.dispose();
      unsubscribeGrantChecks?.();
      unsubDeepLink?.();
      unsubOpenFile?.();
      menuActions.dispose?.();
      trayActions.dispose?.();
      notificationClicks.dispose?.();
      quickEntries.dispose?.();
      unsubFullscreen();
      unsubWindowResizePhase?.();
      setWindowInactive(false);
      endWindowResize?.();
      endWindowResize = null;
      window.removeEventListener("online", onNetworkChange);
      window.removeEventListener("storage", onBindingsChanged);
      window.removeEventListener("focus", onFocus);
      network?.removeEventListener("change", onNetworkChange);
      if (networkChangeTimer !== null) {
        clearTimeout(networkChangeTimer);
        networkChangeTimer = null;
      }
      clearInterval(timer);
      store.dispose?.();
    },
    { once: true },
  );
}
