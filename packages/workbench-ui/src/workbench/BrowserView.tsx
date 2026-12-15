import "./browser/browser.css";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostStore, useVisibleHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import type {
  BrowserAppearanceOverride,
  BrowserDevToolsDock,
  BrowserDiscoveredServer,
  BrowserHoverHit,
  BrowserInspectedElement,
  BrowserInspectionTarget,
} from "../platform.ts";
import { copyClientText, saveClientFile } from "../platform-io.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { beginShellResize } from "../shell/resize-phase.ts";
import { resolveShortcutEvent } from "../state/shortcuts.ts";
import {
  type BrowserAnnotation,
  type BrowserTab,
  type BrowserViewportPreset,
  browserLibrary,
  defaultBrowserTab,
  newId,
  updateBrowserLibrary,
  useUi,
} from "../state/ui-store.ts";
import { openBrowserActivity } from "./browser/BrowserActivityDialog.tsx";
import { BrowserCaptureDock } from "./browser/BrowserCaptureDock.tsx";
import { BrowserCoPilotDrawer } from "./browser/BrowserCoPilotDrawer.tsx";
import { BrowserDevToolsPanel } from "./browser/BrowserDevToolsPanel.tsx";
import {
  openBrowserHistoryDialog,
  openBrowserImportDialog,
  openBrowserSettingsDialog,
  openCreateProfileDialog,
} from "./browser/BrowserDialogs.tsx";
import { BrowserFindBar } from "./browser/BrowserFindBar.tsx";
import { BrowserMenu } from "./browser/BrowserMenu.tsx";
import { BrowserRemoteCanvas } from "./browser/BrowserRemoteCanvas.tsx";
import { BrowserStartPage } from "./browser/BrowserStartPage.tsx";
import { BrowserSurface } from "./browser/BrowserSurface.tsx";
import { BrowserToolbar } from "./browser/BrowserToolbar.tsx";
import {
  buildSuggestedSites,
  displayHost,
  formatAnnotationsForClipboard,
  formatBrowserContextForAgent,
  formatElementForClipboard,
  normalizeComparableUrl,
  recordHistoryVisit,
  resolveOmniboxInput,
  resolveViewportDimensions,
  SEARCH_ENGINES,
  stepBrowserZoom,
} from "./browser/model.ts";
import type { BrowserCaptureDockHandle, BrowserLoadError, BrowserSurfaceHandle, CaptureMode } from "./browser/types.ts";
import { browserKey, computerKey, keyArg, wsAndRest } from "./keys.ts";
import { sendVisualContextToAgent } from "./visual-context.ts";

async function copyTextSafe(text: string): Promise<boolean> {
  return copyClientText(text);
}

async function copyDataUrlFallback(dataUrl: string): Promise<boolean> {
  try {
    if (!navigator.clipboard || typeof ClipboardItem === "undefined") return false;
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return true;
  } catch {
    return false;
  }
}

function downloadDataUrl(dataUrl: string, fileName: string) {
  void saveClientFile({
    filename: fileName.endsWith(".png") ? fileName : `${fileName}.png`,
    url: dataUrl,
    mimeType: "image/png",
  });
}

const EMPTY_SERVERS: BrowserDiscoveredServer[] = [];
const LOCAL_URL_ECHO_TTL_MS = 30_000;
const LOCAL_URL_ECHO_MAX_ENTRIES = 32;

const ConnectedBrowserStartPage = memo(function ConnectedBrowserStartPage(p: {
  profileId: string;
  workspaceName: string | null;
  servers: BrowserDiscoveredServer[];
  discoverEnabled: boolean;
  discovering: boolean;
  onRefreshServers: () => void;
  onOpenUrl: (url: string) => void;
  onDismissSuggested: (url: string) => void;
  onOpenImport: () => void;
}) {
  const { history, bookmarks, dismissedSuggested } = useUi((s) => browserLibrary(s.browserData, p.profileId));
  const suggested = useMemo(
    () => buildSuggestedSites(history, bookmarks, dismissedSuggested, 8),
    [history, bookmarks, dismissedSuggested],
  );
  return <BrowserStartPage {...p} suggested={suggested} />;
});

export function BrowserView({ tabKey, hidden = false, paneId }: { tabKey: string; hidden?: boolean; paneId?: string }) {
  const api = useShell();
  const tier = useFormTier();
  const isPhone = tier === "mobile";
  const host = useHostStore();
  const t = useT();

  const activeProfileId = useUi((s) => s.browserData.activeProfileId);
  const browserSettings = useUi((s) => s.browserData.settings);
  const storedTab = useUi((s) => s.browsers[tabKey]);
  const sessionId = keyArg(tabKey);
  const hostSession = useVisibleHostTree((s) => s.browserSessions?.find((b) => b.id === sessionId));
  // Once escalated, the browser on the virtual display owns the page and its login.
  // Do not mount or mirror an independent Electron guest over that session.
  const virtual = hostSession?.backend === "virtual_display_cdp";
  const adapter = virtual ? undefined : api.platform.browser;
  const nativeDesktop = !!adapter?.nativeWebview;
  const synthetic = Boolean(api.synthetic) && !virtual;
  const webFallback = !nativeDesktop && !synthetic;
  // Latch initial fallback profile per tabKey so switching activeProfileId in another tab never
  // mutates this tab's partition and remounts its live <webview>. Also cache the last known Host
  // session snapshot so transient Host disconnects never drop tab.url to "" and tear down the guest.
  const initialProfileIdRef = useRef<{ tabKey: string; profileId: string }>({
    tabKey,
    profileId: activeProfileId,
  });
  if (initialProfileIdRef.current.tabKey !== tabKey) {
    initialProfileIdRef.current = { tabKey, profileId: activeProfileId };
  }
  const lastKnownSessionTabRef = useRef<{
    tabKey: string;
    url: string;
    title: string;
    favicon: string | null;
    profileId: string;
  } | null>(null);
  if (lastKnownSessionTabRef.current && lastKnownSessionTabRef.current.tabKey !== tabKey) {
    lastKnownSessionTabRef.current = null;
  }
  if (!storedTab && hostSession) {
    const sessionUrl = (hostSession.url || "").trim();
    lastKnownSessionTabRef.current = {
      tabKey,
      url: sessionUrl,
      title: hostSession.customTitle || hostSession.title || (sessionUrl ? displayHost(sessionUrl) : ""),
      favicon: hostSession.favicon ?? null,
      profileId: hostSession.profileId || initialProfileIdRef.current.profileId,
    };
  }
  const tab: BrowserTab = useMemo(() => {
    const base = storedTab ?? defaultBrowserTab(initialProfileIdRef.current.profileId, browserSettings);
    if (!storedTab && hostSession) {
      const sessionUrl = (hostSession.url || "").trim();
      return {
        ...base,
        url: sessionUrl,
        title: hostSession.customTitle || hostSession.title || (sessionUrl ? displayHost(sessionUrl) : ""),
        favicon: hostSession.favicon ?? null,
        profileId: hostSession.profileId || base.profileId,
      };
    }
    if (!storedTab && !hostSession && lastKnownSessionTabRef.current?.tabKey === tabKey) {
      const cached = lastKnownSessionTabRef.current;
      return {
        ...base,
        url: cached.url,
        title: cached.title,
        favicon: cached.favicon,
        profileId: cached.profileId,
      };
    }
    return base;
  }, [storedTab, browserSettings, hostSession, tabKey]);

  const wsId = hostSession?.workspaceId ?? wsAndRest(tabKey).ws;
  const workspace = useVisibleHostTree((s) => s.workspaces.find((w) => w.id === wsId));
  const hasSnapshot = useVisibleHostTree((s) => s.host !== null || s.connection === "live" || s.workspaces.length > 0);
  const canSendToAgent = !!workspace && !workspace.archived;
  const isLocalWorkspace = workspace ? api.host.isLocalWorkspace?.(workspace.id) !== false : true;

  const customViewportW = tab.customViewport?.width;
  const customViewportH = tab.customViewport?.height;
  const viewportDims = useMemo(
    () =>
      resolveViewportDimensions({
        viewport: tab.viewport,
        ...(tab.rotated !== undefined ? { rotated: tab.rotated } : {}),
        ...(customViewportW !== undefined && customViewportH !== undefined
          ? { customViewport: { width: customViewportW, height: customViewportH } }
          : {}),
      }),
    [tab.viewport, tab.rotated, customViewportW, customViewportH],
  );
  const viewportLabel = viewportDims ? `${viewportDims.width}×${viewportDims.height}` : null;

  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [bodyEl, setBodyEl] = useState<HTMLDivElement | null>(null);
  const setBodyNode = useCallback((node: HTMLDivElement | null) => {
    bodyRef.current = node;
    setBodyEl(node);
  }, []);
  const splitRef = useRef<HTMLDivElement>(null);
  const omniboxRef = useRef<HTMLInputElement>(null);
  const surfaceRef = useRef<BrowserSurfaceHandle>(null);
  const captureDockRef = useRef<BrowserCaptureDockHandle>(null);

  const [loading, setLoading] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [guestId, setGuestId] = useState<number | null>(null);
  const [showPasskeys, setShowPasskeys] = useState(false);
  const [escalating, setEscalating] = useState(false);
  const escalationPending = useRef(false);
  const canEscalate = Boolean(hostSession?.id && api.host.client.browser?.escalate && !virtual);
  const [devToolsOpen, setDevToolsOpen] = useState(false);
  const [devToolsMountGen, setDevToolsMountGen] = useState(0);
  const [liveErrors, setLiveErrors] = useState<{ errors: number; warnings: number }>({ errors: 0, warnings: 0 });
  const [crashedReason, setCrashedReason] = useState<string | null>(null);
  const [audible, setAudible] = useState(false);
  const [copilotOpen, setCopilotOpen] = useState(false);
  const [remoteShot, setRemoteShot] = useState<string | null>(null);
  const [remoteShotLoading, setRemoteShotLoading] = useState(false);
  const [captureMode, setCaptureMode] = useState<CaptureMode>("off");
  const [lockedEl, setLockedEl] = useState<BrowserInspectedElement | null>(null);
  const [drawSnapshot, setDrawSnapshot] = useState<{ dataUrl: string; width: number; height: number } | null>(null);
  const [surfaceScale, setSurfaceScale] = useState(1);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatch, setFindMatch] = useState({ active: 0, total: 0 });
  const [, setLoadError] = useState<BrowserLoadError | null>(null);
  const hoveredHitRef = useRef<BrowserHoverHit | null>(null);
  const lastHoverPointRef = useRef<{ x: number; y: number } | null>(null);
  const hoverPendingRef = useRef(false);
  const hoverQueuedRef = useRef<{ x: number; y: number } | null>(null);
  const hoverGenRef = useRef(0);
  const lockRequestRef = useRef(0);
  const copyRequestRef = useRef(0);
  const requestedDepthRef = useRef(0);
  const kickMeasureLockedRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  const lastRecordedUrlRef = useRef<string | null>(null);
  const lastHostUrlRef = useRef<string | null>(null);
  const initializedHostSessionIdRef = useRef<string | null>(null);
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const recentLocalUrlsRef = useRef<Map<string, number>>(new Map());
  const lastSyncedSigRef = useRef<string | null>(null);

  const noteLocalUrl = useCallback((url: string) => {
    const canonical = normalizeComparableUrl(url);
    if (!canonical) return;
    const now = Date.now();
    const map = recentLocalUrlsRef.current;
    map.delete(canonical);
    map.set(canonical, now);
    if (map.size > LOCAL_URL_ECHO_MAX_ENTRIES) {
      for (const [k, ts] of map) {
        if (now - ts > LOCAL_URL_ECHO_TTL_MS || map.size > LOCAL_URL_ECHO_MAX_ENTRIES) {
          map.delete(k);
        } else {
          break;
        }
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hoverGenRef.current += 1;
      hoverPendingRef.current = false;
      hoverQueuedRef.current = null;
      lastHoverPointRef.current = null;
      if (hoverRafRef.current !== null) cancelAnimationFrame(hoverRafRef.current);
      hoverRafRef.current = null;
    };
  }, []);

  const clearHover = useCallback(() => {
    hoverGenRef.current += 1;
    hoverPendingRef.current = false;
    hoverQueuedRef.current = null;
    lastHoverPointRef.current = null;
    hoveredHitRef.current = null;
    if (hoverRafRef.current !== null) {
      cancelAnimationFrame(hoverRafRef.current);
      hoverRafRef.current = null;
    }
    captureDockRef.current?.setHoverHit(null);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: clear hover inspection overlay whenever tab, capture mode, visibility, or viewport changes
  useLayoutEffect(() => {
    clearHover();
  }, [captureMode, clearHover, guestId, hidden, loading, tab.profileId, tab.url, tab.viewport, tab.zoom]);

  const unlockElement = useCallback(() => {
    lockRequestRef.current += 1;
    requestedDepthRef.current = 0;
    setLockedEl(null);
    clearHover();
  }, [clearHover]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: unlock inspected element whenever capture mode, guest, loading state, profile, or URL changes
  useLayoutEffect(() => {
    unlockElement();
  }, [captureMode, guestId, loading, tab.profileId, tab.url, unlockElement]);

  const updateTab = useCallback(
    (fn: (current: BrowserTab) => BrowserTab) => {
      api.ui.getState().set((s) => {
        // A Host session can already be displaying a page before the first local write.
        const cur = s.browsers[tabKey] ?? tabRef.current;
        const next = fn(cur);
        if (next === cur) return {};
        return { browsers: { ...s.browsers, [tabKey]: next } };
      });
    },
    [api, tabKey],
  );

  const recordVisit = useCallback(
    (url: string, title?: string, favicon?: string | null) => {
      if (!url) return;
      const parsed = URL.parse(url);
      if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return;
      if (parsed.username || parsed.password) return;
      const href = parsed.href;
      const visitKey = JSON.stringify([tab.profileId, href]);
      if (lastRecordedUrlRef.current === visitKey) {
        const cleanTitle = (title ?? "").trim();
        if (!cleanTitle && favicon === undefined) return;
        api.ui.getState().set((s) => {
          const { history } = browserLibrary(s.browserData, tab.profileId);
          const idx = history.findIndex((item) => item.url === href);
          const existing = idx >= 0 ? history[idx] : undefined;
          if (!existing) return {};
          const nextTitle = cleanTitle || existing.title;
          const nextFavicon =
            favicon !== undefined ? (favicon ?? existing.favicon ?? null) : (existing.favicon ?? null);
          if (nextTitle === existing.title && nextFavicon === (existing.favicon ?? null)) return {};
          const nextHistory = [...history];
          nextHistory[idx] = { ...existing, title: nextTitle, favicon: nextFavicon };
          return { browserData: updateBrowserLibrary(s.browserData, tab.profileId, { history: nextHistory }) };
        });
        return;
      }
      lastRecordedUrlRef.current = visitKey;
      api.ui.getState().set((s) => ({
        browserData: updateBrowserLibrary(s.browserData, tab.profileId, {
          history: recordHistoryVisit(browserLibrary(s.browserData, tab.profileId).history, {
            url: href,
            ...(title ? { title } : {}),
            ...(favicon !== undefined ? { favicon } : {}),
          }),
        }),
      }));
    },
    [api, tab.profileId],
  );

  const navigateUrl = useCallback(
    (rawUrl: string, pushFallback = true) => {
      const target = rawUrl.trim();
      setCaptureMode("off");
      clearHover();
      setLockedEl(null);
      setDrawSnapshot(null);
      setFindOpen(false);
      setFindQuery("");
      setLoadError(null);

      if (!target) {
        lastRecordedUrlRef.current = null;
        lastKnownSessionTabRef.current = null;
        setLoading(false);
        setGuestId(null);
        setDevToolsOpen(false);
        setLiveErrors({ errors: 0, warnings: 0 });
        setCanGoBack(false);
        setCanGoForward(false);
        setCrashedReason(null);
        setRemoteShot(null);
        updateTab((cur) => ({ ...cur, url: "", title: "", favicon: null }));
        return;
      }
      setCrashedReason(null);
      noteLocalUrl(target);
      updateTab((cur) => {
        if (!nativeDesktop && pushFallback) {
          const stack = (cur.fallbackHistory ?? [""]).slice(0, (cur.fallbackIndex ?? 0) + 1);
          if (stack[stack.length - 1] !== target) stack.push(target);
          return {
            ...cur,
            url: target,
            title: cur.url === target ? cur.title : displayHost(target),
            favicon: cur.url === target ? cur.favicon : null,
            fallbackHistory: stack,
            fallbackIndex: stack.length - 1,
          };
        }
        return {
          ...cur,
          url: target,
          title: cur.url === target ? cur.title : displayHost(target),
          favicon: cur.url === target ? cur.favicon : null,
        };
      });
      recordVisit(target);
      if (webFallback && hostSession && api.host.client.browser) {
        setLoading(true);
        void api.host.client.browser
          .navigate(hostSession.id, target)
          .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }))
          .finally(() => {
            if (mountedRef.current) setLoading(false);
          });
      } else {
        surfaceRef.current?.navigate(target);
      }
    },
    [
      api.host.client.browser,
      api.overlays,
      clearHover,
      hostSession,
      nativeDesktop,
      noteLocalUrl,
      recordVisit,
      t,
      updateTab,
      webFallback,
    ],
  );

  const navigateOmnibox = useCallback(
    (raw: string) => {
      const resolved = resolveOmniboxInput(raw, browserSettings.searchEngine);
      if (resolved.kind === "empty") {
        navigateUrl("");
        return;
      }
      if (resolved.kind === "invalid") {
        api.overlays.toast(t("browser.invalid"), { kind: "err" });
        return;
      }
      navigateUrl(resolved.url);
    },
    [api.overlays, browserSettings.searchEngine, navigateUrl, t],
  );

  // Discover live local dev servers through ResourceCache SWR (Host-authoritative first, Desktop local fallback)
  const discoverEnabled =
    browserSettings.discoverLocalServers &&
    Boolean((api.host.client.discoverDevServers && wsId) || (adapter?.discoverServers && isLocalWorkspace));
  const discoverPath = isLocalWorkspace ? (workspace?.path ?? null) : null;
  const serverTags = useMemo(() => ["browser:servers"], []);
  const serversRes = useHostResource<BrowserDiscoveredServer[]>(
    host,
    discoverEnabled ? `browser:servers:${wsId}` : null,
    () => {
      if (api.host.client.discoverDevServers && wsId) return api.host.client.discoverDevServers(wsId);
      if (adapter?.discoverServers && isLocalWorkspace) return adapter.discoverServers(discoverPath);
      return Promise.resolve([]);
    },
    {
      staleTimeMs: 20_000,
      tags: serverTags,
      keepPreviousData: true,
      enabled: discoverEnabled && !tab.url && !hidden && (!wsId || !!workspace || hasSnapshot),
    },
  );
  const servers = discoverEnabled ? (serversRes.data ?? EMPTY_SERVERS) : EMPTY_SERVERS;
  const discovering = discoverEnabled && (serversRes.loading || serversRes.refreshing);
  const refreshServers = useCallback(() => {
    if (!discoverEnabled) return;
    void serversRes.refresh(true);
  }, [discoverEnabled, serversRes.refresh]);

  // Sync external Host-driven browser URL changes (e.g. Agent `ramulus browser navigate`) into the live tab & webview.
  // Ignores stale SSE echoes of our own recent local navigations and trailing-slash/canonical equivalents
  // so rapid A -> B clicks, localhost URLs, or Host reconnects never yank the webview backwards.
  const hostSessionUrl = normalizeComparableUrl(hostSession?.url || "");
  const hostSessionTitle = hostSession?.title || "";
  const hostSessionFavicon = hostSession?.favicon ?? null;
  const hostSessionProfileId = hostSession?.profileId || "";
  const hostSessionAgentDriven = hostSession?.controller?.kind === "agent" || hostSession?.state === "agent_acting";
  useEffect(() => {
    if (!hostSession?.id) return;
    const isInitialSessionBind = initializedHostSessionIdRef.current !== hostSession.id;
    initializedHostSessionIdRef.current = hostSession.id;
    const currentComparableUrl = normalizeComparableUrl(tabRef.current.url || "");
    if (isInitialSessionBind && nativeDesktop && !hostSessionAgentDriven && currentComparableUrl) {
      // Desktop tab already holds a live/restored local URL and no Agent is driving this session;
      // keep the live guest untouched and let debounced `syncState` reconcile the Host record.
      lastHostUrlRef.current = hostSessionUrl;
      return;
    }
    const urlChanged = lastHostUrlRef.current !== hostSessionUrl;
    if (!urlChanged) {
      // On Web/Mobile remote sessions, keep title & favicon synced with Host-driven changes
      if (webFallback && hostSessionUrl) {
        updateTab((cur) => {
          const nextTitle = hostSessionTitle || cur.title;
          const nextFavicon = hostSessionFavicon ?? cur.favicon;
          if (nextTitle === cur.title && nextFavicon === cur.favicon) return cur;
          return { ...cur, title: nextTitle, favicon: nextFavicon };
        });
      }
      return;
    }
    lastHostUrlRef.current = hostSessionUrl;
    if (!hostSessionUrl || hostSessionUrl === currentComparableUrl) return;
    if (nativeDesktop && !hostSessionAgentDriven) {
      const localTs = recentLocalUrlsRef.current.get(hostSessionUrl);
      if (localTs !== undefined && Date.now() - localTs < LOCAL_URL_ECHO_TTL_MS) {
        return;
      }
    }
    updateTab((cur) => {
      const nextTitle = hostSessionTitle || displayHost(hostSessionUrl);
      const nextFavicon = hostSessionFavicon ?? cur.favicon;
      const nextProfileId = hostSessionProfileId || cur.profileId;
      if (
        normalizeComparableUrl(cur.url) === hostSessionUrl &&
        cur.title === nextTitle &&
        cur.favicon === nextFavicon &&
        cur.profileId === nextProfileId
      ) {
        return cur;
      }
      return {
        ...cur,
        url: hostSessionUrl,
        title: nextTitle,
        favicon: nextFavicon,
        profileId: nextProfileId,
      };
    });
    if (nativeDesktop) {
      surfaceRef.current?.navigate(hostSessionUrl);
    }
  }, [
    hostSession?.id,
    hostSessionAgentDriven,
    hostSessionFavicon,
    hostSessionProfileId,
    hostSessionTitle,
    hostSessionUrl,
    nativeDesktop,
    updateTab,
    webFallback,
  ]);

  // Bind Desktop <webview> WebContents guestId to Host BrowserSession so Desktop Live Bridge drives this exact tab
  useEffect(() => {
    if (!nativeDesktop || !adapter?.bindSession || !hostSession?.id || !guestId) return;
    void adapter.bindSession(guestId, hostSession.id).catch(() => {});
    return () => {
      void adapter.bindSession?.(guestId, null).catch(() => {});
    };
  }, [adapter, guestId, hostSession?.id, nativeDesktop]);

  // Reset stale guestId & crash state when profile changes (recreates <webview> partition)
  const prevProfileIdRef = useRef(tab.profileId);
  useEffect(() => {
    if (prevProfileIdRef.current === tab.profileId) return;
    prevProfileIdRef.current = tab.profileId;
    setGuestId(null);
    setLoading(false);
    setCanGoBack(false);
    setCanGoForward(false);
    setAudible(false);
    setLiveErrors({ errors: 0, warnings: 0 });
    setRemoteShot(null);
    setShowPasskeys(false);
    setDrawSnapshot(null);
    setCaptureMode("off");
    setFindQuery("");
    setFindOpen(false);
    setCrashedReason(null);
  }, [tab.profileId]);

  // Push local Desktop/Synthetic <webview> state back to Host BrowserSession (debounced & deduplicated).
  // Never push from webFallback (H5/Mobile), where the Host backend is the authoritative browser engine.
  useEffect(() => {
    if (webFallback || !hostSession?.id || !api.host.client.browser) return;
    const urlVal = normalizeComparableUrl(tab.url || "");
    const titleVal = tab.title || "";
    const faviconVal = tab.favicon ?? null;
    const same =
      normalizeComparableUrl(hostSession.url || "") === urlVal &&
      (hostSession.title || "") === titleVal &&
      (hostSession.favicon ?? null) === faviconVal &&
      Boolean(hostSession.loading) === loading &&
      Boolean(hostSession.canGoBack) === canGoBack &&
      Boolean(hostSession.canGoForward) === canGoForward &&
      Boolean(hostSession.audible) === audible;
    if (same) {
      lastSyncedSigRef.current = null;
      return;
    }
    const sig = JSON.stringify([
      hostSession.id,
      urlVal,
      titleVal,
      faviconVal,
      loading,
      canGoBack,
      canGoForward,
      audible,
    ]);
    if (lastSyncedSigRef.current === sig) return;
    const timer = setTimeout(() => {
      lastSyncedSigRef.current = sig;
      if (urlVal) noteLocalUrl(urlVal);
      void api.host.client.browser
        ?.syncState(hostSession.id, {
          url: urlVal,
          title: titleVal,
          favicon: faviconVal,
          loading,
          canGoBack,
          canGoForward,
          audible,
        })
        .then((updated) => {
          if (!mountedRef.current) return;
          if (updated?.url) {
            const canonicalUpdated = normalizeComparableUrl(updated.url);
            noteLocalUrl(canonicalUpdated);
            if (normalizeComparableUrl(tabRef.current.url || "") === canonicalUpdated) {
              lastHostUrlRef.current = canonicalUpdated;
            }
          }
        })
        .catch(() => {
          if (lastSyncedSigRef.current === sig) lastSyncedSigRef.current = null;
        });
    }, 260);
    return () => clearTimeout(timer);
  }, [
    api.host.client.browser,
    audible,
    canGoBack,
    canGoForward,
    hostSession?.audible,
    hostSession?.canGoBack,
    hostSession?.canGoForward,
    hostSession?.favicon,
    hostSession?.id,
    hostSession?.loading,
    hostSession?.title,
    hostSession?.url,
    loading,
    noteLocalUrl,
    tab.favicon,
    tab.title,
    tab.url,
    webFallback,
  ]);

  // Sync Host-managed named Browser profiles into Workbench browserData so Desktop/Headless/VD/Web/Mobile share profiles
  useEffect(() => {
    const listProfiles = api.host.client.browser?.listProfiles;
    if (hidden || !listProfiles) return;
    let cancelled = false;
    void listProfiles()
      .then((hostProfiles) => {
        if (cancelled || !hostProfiles.length) return;
        api.ui.getState().set((s) => {
          const existingIds = new Set(s.browserData.profiles.map((p) => p.id));
          const additions = hostProfiles
            .filter((p) => !existingIds.has(p.id))
            .map((p) => ({
              id: p.id,
              name: p.name,
              createdAt: p.createdAt ?? Date.now(),
            }));
          if (!additions.length) return {};
          return {
            browserData: {
              ...s.browserData,
              profiles: [...s.browserData.profiles, ...additions],
            },
          };
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [api.host.client.browser?.listProfiles, api.ui, hidden]);

  // On Web/Mobile fallback, pull a live Host screenshot only when connectStream is unavailable
  const hasRemoteLiveStream = Boolean(webFallback && hostSession && api.host.client.browser?.connectStream);
  const refreshRemoteShot = useCallback(async () => {
    if (!webFallback || hasRemoteLiveStream || !hostSession?.id || !tab.url || !api.host.client.browser) return;
    if (hostSession.backend === "unavailable" || hostSession.state === "hibernated") return;
    setRemoteShotLoading(true);
    try {
      const res = await api.host.client.browser.screenshot(hostSession.id, { format: "jpeg" });
      if (mountedRef.current && res?.base64) {
        setRemoteShot(`data:${res.mime || "image/jpeg"};base64,${res.base64}`);
      }
    } catch {
      // Fallback gracefully if Host cannot screenshot
    } finally {
      if (mountedRef.current) setRemoteShotLoading(false);
    }
  }, [
    api.host.client.browser,
    hasRemoteLiveStream,
    hostSession?.backend,
    hostSession?.id,
    hostSession?.state,
    tab.url,
    webFallback,
  ]);

  const hostSessionUpdatedAt = hostSession?.updatedAt ?? 0;
  useEffect(() => {
    if (!webFallback || hidden || !hostSession?.id || !tab.url || hostSessionUpdatedAt < 0) return;
    void refreshRemoteShot();
  }, [hidden, hostSession?.id, hostSessionUpdatedAt, refreshRemoteShot, tab.url, webFallback]);

  // Subscribe to native guest events (`target="_blank"` new tabs, find-in-page, DevTools, crash, media)
  // biome-ignore lint/correctness/useExhaustiveDependencies: a page change clears the previous page's hint.
  useEffect(() => {
    setShowPasskeys(false);
    if (!guestId) return;
    return adapter?.onPasskeyHint?.((id) => {
      if (guestId === id) setShowPasskeys(true);
    });
  }, [adapter, guestId, tab.profileId, tab.url]);

  useEffect(() => {
    if (!virtual) return;
    setGuestId(null);
    setLoading(false);
    setDevToolsOpen(false);
    setFindOpen(false);
    setCaptureMode("off");
    setLiveErrors({ errors: 0, warnings: 0 });
  }, [virtual]);

  useEffect(() => {
    if (!adapter || !guestId) return;
    const openTab = (payload: { guestId: number; url: string }) => {
      if (payload.guestId !== guestId) return;
      if (api.host.client.browser) {
        void api.host.client.browser
          .openSession({
            ...(wsId ? { workspaceId: wsId } : {}),
            url: payload.url,
            // The visible webview performs the navigation. An eager Host would also request it offscreen.
            lazy: true,
            profileId: tab.profileId,
          })
          .then((sess) => {
            api.openTab(browserKey(sess.id), { dest: "workbench" });
          })
          .catch(() => {
            const nextKey = `browser:${wsId}:${newId("b")}`;
            api.ui.getState().set((s) => ({
              browsers: {
                ...s.browsers,
                [nextKey]: {
                  ...defaultBrowserTab(tab.profileId, s.browserData.settings),
                  url: payload.url,
                  title: displayHost(payload.url),
                },
              },
            }));
            api.openTab(nextKey, { dest: "workbench" });
          });
        return;
      }
      const nextKey = `browser:${wsId}:${newId("b")}`;
      api.ui.getState().set((s) => ({
        browsers: {
          ...s.browsers,
          [nextKey]: {
            ...defaultBrowserTab(tab.profileId, s.browserData.settings),
            url: payload.url,
            title: displayHost(payload.url),
          },
        },
      }));
      api.openTab(nextKey, { dest: "workbench" });
    };
    const unsubOpen = adapter.onOpenTab(openTab);
    const unsubSearch = adapter.onSearchSelection?.((id, query) => {
      if (id === guestId)
        openTab({
          guestId: id,
          url: SEARCH_ENGINES[api.ui.getState().browserData.settings.searchEngine].buildUrl(query),
        });
    });
    const unsubFind = adapter.onFoundInPage((payload) => {
      if (payload.guestId !== guestId) return;
      setFindMatch({ active: payload.activeMatchOrdinal, total: payload.matches });
    });
    const unsubDevTools = adapter.onDevToolsChanged?.((payload) => {
      if (payload.guestId !== guestId) return;
      setDevToolsOpen(payload.open);
    });
    const unsubErrors = adapter.onErrorCountChanged?.((payload) => {
      if (payload.guestId !== guestId) return;
      setLiveErrors({ errors: payload.errors, warnings: payload.warnings });
    });
    const unsubCrashed = adapter.onGuestCrashed?.((payload) => {
      if (payload.guestId !== guestId) return;
      setCrashedReason(payload.reason || "crashed");
      setLoading(false);
    });
    const unsubMedia = adapter.onMediaChanged?.((payload) => {
      if (payload.guestId !== guestId) return;
      setAudible(payload.audible);
    });
    return () => {
      unsubOpen();
      unsubSearch?.();
      unsubFind();
      unsubDevTools?.();
      unsubErrors?.();
      unsubCrashed?.();
      unsubMedia?.();
    };
  }, [adapter, api, guestId, tab.profileId, wsId]);

  // Auto-focus omnibox on fresh start page
  useEffect(() => {
    if (hidden || tab.url) return;
    const el = omniboxRef.current;
    if (el?.closest('.pane[data-focus="true"]') && globalThis.matchMedia?.("(pointer: fine)").matches) {
      el.focus({ preventScroll: true });
    }
  }, [hidden, tab.url]);

  // Non-native fallback history back/forward
  const hostControlled = webFallback && Boolean(hostSession && api.host.client.browser);
  const fallbackBack =
    !nativeDesktop && (hostControlled ? Boolean(hostSession?.canGoBack) : (tab.fallbackIndex ?? 0) > 0);
  const fallbackForward =
    !nativeDesktop &&
    (hostControlled
      ? Boolean(hostSession?.canGoForward)
      : (tab.fallbackIndex ?? 0) < (tab.fallbackHistory?.length ?? 1) - 1);
  const effectiveBack = nativeDesktop ? canGoBack : fallbackBack;
  const effectiveForward = nativeDesktop ? canGoForward : fallbackForward;

  const goBack = useCallback(() => {
    if (nativeDesktop) {
      surfaceRef.current?.goBack();
      return;
    }
    if (hostControlled && hostSession && api.host.client.browser) {
      void api.host.client.browser
        .back(hostSession.id)
        .then(() => refreshRemoteShot())
        .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
      return;
    }
    const idx = (tab.fallbackIndex ?? 0) - 1;
    const target = tab.fallbackHistory?.[idx];
    if (idx < 0 || target === undefined) return;
    updateTab((cur) => ({ ...cur, url: target, title: target ? displayHost(target) : "", fallbackIndex: idx }));
  }, [
    api.host.client.browser,
    api.overlays,
    hostControlled,
    hostSession,
    nativeDesktop,
    refreshRemoteShot,
    t,
    tab.fallbackHistory,
    tab.fallbackIndex,
    updateTab,
  ]);

  const goForward = useCallback(() => {
    if (nativeDesktop) {
      surfaceRef.current?.goForward();
      return;
    }
    if (hostControlled && hostSession && api.host.client.browser) {
      void api.host.client.browser
        .forward(hostSession.id)
        .then(() => refreshRemoteShot())
        .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
      return;
    }
    const idx = (tab.fallbackIndex ?? 0) + 1;
    const target = tab.fallbackHistory?.[idx];
    if (target === undefined) return;
    updateTab((cur) => ({ ...cur, url: target, title: target ? displayHost(target) : "", fallbackIndex: idx }));
  }, [
    api.host.client.browser,
    api.overlays,
    hostControlled,
    hostSession,
    nativeDesktop,
    refreshRemoteShot,
    t,
    tab.fallbackHistory,
    tab.fallbackIndex,
    updateTab,
  ]);

  // Capture screenshot helper
  const captureCurrentPage = useCallback(
    async (rect?: { x: number; y: number; width: number; height: number }) => {
      const gid = surfaceRef.current?.getGuestId() ?? guestId;
      if (adapter?.nativeWebview && gid) {
        return adapter.capturePage(gid, rect);
      }
      return (await surfaceRef.current?.captureLocalFallback?.(rect)) ?? null;
    },
    [adapter, guestId],
  );

  const startDrawMode = useCallback(async () => {
    if (!tab.url) return;
    const snap = await captureCurrentPage();
    setDrawSnapshot(snap);
    clearHover();
    setLockedEl(null);
    setCaptureMode("draw");
  }, [captureCurrentPage, clearHover, tab.url]);

  const changeCaptureMode = useCallback(
    (next: CaptureMode) => {
      if (next === "draw") {
        void startDrawMode();
        return;
      }
      setDrawSnapshot(null);
      if (next !== "grab") {
        setLockedEl(null);
      }
      setCaptureMode(next);
    },
    [startDrawMode],
  );

  const toggleCaptureDock = useCallback(() => {
    if (!tab.url) return;
    if (captureMode === "off") setCaptureMode("grab");
    else {
      setCaptureMode("off");
      clearHover();
      setLockedEl(null);
      setDrawSnapshot(null);
    }
  }, [captureMode, clearHover, tab.url]);

  // Pre-warm the isolated-world inspector as soon as Grab or Annotate mode starts so first hover has 0 cold-start lag
  useEffect(() => {
    if (captureMode !== "grab" && captureMode !== "annotate") return;
    const gid = surfaceRef.current?.getGuestId() ?? guestId;
    if (adapter?.nativeWebview && adapter.warmInspector && gid) {
      void adapter.warmInspector(gid).catch(() => {});
    }
  }, [adapter, captureMode, guestId]);

  // Full element inspection (click-lock, ancestor walk, lazy copy/send)
  const runInspect = useCallback(
    async (target: BrowserInspectionTarget): Promise<BrowserInspectedElement | null> => {
      const gid = surfaceRef.current?.getGuestId() ?? guestId;
      if (adapter?.nativeWebview) {
        return gid ? adapter.inspectAt(gid, target).catch(() => null) : null;
      }
      return surfaceRef.current?.inspectLocalAt(target) ?? null;
    },
    [adapter, guestId],
  );

  // Fast hover-only inspection (tag, selector, rect only; zero style/HTML serialization)
  const runInspectHover = useCallback(
    async (x: number, y: number): Promise<BrowserHoverHit | null> => {
      const gid = surfaceRef.current?.getGuestId() ?? guestId;
      if (adapter?.nativeWebview) {
        if (!gid) return null;
        if (adapter.inspectHover) return adapter.inspectHover(gid, x, y).catch(() => null);
        const full = await adapter.inspectAt(gid, { x, y, detail: "hover" }).catch(() => null);
        return full ? { tagName: full.tagName, selector: full.selector, rect: full.rect } : null;
      }
      return surfaceRef.current?.inspectLocalHover(x, y) ?? null;
    },
    [adapter, guestId],
  );

  // Lazily resolve full element metadata when copying/sending a hovered (unlocked) element
  const resolveActiveElementFull = useCallback(async (): Promise<BrowserInspectedElement | null> => {
    if (lockedEl) return lockedEl;
    const hit = hoveredHitRef.current;
    if (!hit) return null;
    const cached = await runInspect({ cachedHover: true });
    if (cached) return cached;
    const cx = hit.rect.x + Math.min(hit.rect.width / 2, 16);
    const cy = hit.rect.y + Math.min(hit.rect.height / 2, 16);
    return runInspect({ x: cx, y: cy, detail: "full" });
  }, [lockedEl, runInspect]);

  const hoverRafRef = useRef<number | null>(null);
  const dispatchHoverInspect = useCallback(
    (x: number, y: number) => {
      if (!mountedRef.current) return;
      const lastPt = lastHoverPointRef.current;
      if (lastPt && Math.hypot(x - lastPt.x, y - lastPt.y) < 2) return;
      lastHoverPointRef.current = { x, y };
      const gen = hoverGenRef.current;
      hoverPendingRef.current = true;
      void runInspectHover(x, y).then((hit) => {
        if (!mountedRef.current || hoverGenRef.current !== gen) return;
        hoverPendingRef.current = false;
        if (hit && !hit.unchanged) {
          hoveredHitRef.current = hit;
          captureDockRef.current?.setHoverHit(hit);
        } else if (!hit) {
          hoveredHitRef.current = null;
          captureDockRef.current?.setHoverHit(null);
        }
        const queued = hoverQueuedRef.current;
        if (queued) {
          hoverQueuedRef.current = null;
          if (hoverRafRef.current !== null) cancelAnimationFrame(hoverRafRef.current);
          hoverRafRef.current = requestAnimationFrame(() => {
            hoverRafRef.current = null;
            if (!mountedRef.current || hoverGenRef.current !== gen) return;
            dispatchHoverInspect(queued.x, queued.y);
          });
        }
      });
    },
    [runInspectHover],
  );

  const onInspectHover = useCallback(
    (x: number, y: number) => {
      if (!mountedRef.current) return;
      if (hoverPendingRef.current) {
        hoverQueuedRef.current = { x, y };
        return;
      }
      hoverQueuedRef.current = { x, y };
      if (hoverRafRef.current !== null) return;
      if (typeof requestAnimationFrame !== "function") {
        const pt = hoverQueuedRef.current;
        hoverQueuedRef.current = null;
        if (pt) dispatchHoverInspect(pt.x, pt.y);
        return;
      }
      const gen = hoverGenRef.current;
      hoverRafRef.current = requestAnimationFrame(() => {
        hoverRafRef.current = null;
        if (!mountedRef.current || hoverGenRef.current !== gen) return;
        const pt = hoverQueuedRef.current;
        hoverQueuedRef.current = null;
        if (pt) dispatchHoverInspect(pt.x, pt.y);
      });
    },
    [dispatchHoverInspect],
  );

  const copyElementToClipboard = useCallback(
    (el: BrowserInspectedElement) => {
      if (!tab.url) return;
      const copyReq = ++copyRequestRef.current;
      const text = formatElementForClipboard(tab.url, tab.title, el);
      const copy = adapter?.copyText
        ? adapter.copyText(text).then(
            () => true,
            () => false,
          )
        : copyTextSafe(text);
      void copy.then((copied) => {
        if (!mountedRef.current || copyRequestRef.current !== copyReq) return;
        if (copied) {
          api.overlays.toast(t("browser.copiedElement", { selector: el.selector }), {
            kind: "ok",
            dedupeKey: `browser-copy:${tabKey}`,
          });
        } else api.overlays.toast(t("common.copyFailed"), { kind: "err" });
      });
    },
    [adapter, api.overlays, t, tab.title, tab.url, tabKey],
  );

  const onInspectLock = useCallback(
    (x: number, y: number) => {
      const request = ++lockRequestRef.current;
      const previousDepth = requestedDepthRef.current;
      requestedDepthRef.current = -1;
      void runInspect({ x, y, lock: true }).then((el) => {
        if (!mountedRef.current || lockRequestRef.current !== request) return;
        if (!el) {
          requestedDepthRef.current = Math.max(0, previousDepth);
          return;
        }
        requestedDepthRef.current = el.depth;
        setLockedEl(el);
        if (api.ui.getState().browserData.settings.autoCopyOnGrab) {
          copyElementToClipboard(el);
        }
      });
    },
    [api.ui, copyElementToClipboard, runInspect],
  );

  const onWalkAncestor = useCallback(
    (delta: -1 | 1) => {
      if (!lockedEl) return;
      const depth = requestedDepthRef.current;
      const nextDepth = Math.max(0, Math.min(lockedEl.ancestors.length - 1, depth + delta));
      if (depth < 0 || nextDepth === depth) return;
      requestedDepthRef.current = nextDepth;
      const request = ++lockRequestRef.current;
      void runInspect({ depth: nextDepth }).then((el) => {
        if (!mountedRef.current || lockRequestRef.current !== request) return;
        if (!el) {
          unlockElement();
          return;
        }
        requestedDepthRef.current = el.depth;
        setLockedEl(el);
        if (api.ui.getState().browserData.settings.autoCopyOnGrab) {
          copyElementToClipboard(el);
        }
      });
    },
    [api.ui, copyElementToClipboard, lockedEl, runInspect, unlockElement],
  );

  const lockedDepth = lockedEl?.depth;
  const forwardWheel = useCallback(
    (x: number, y: number, dx: number, dy: number) => {
      const gid = surfaceRef.current?.getGuestId() ?? guestId;
      if (!gid || !adapter?.sendWheel) return;
      if (lockedDepth === undefined) clearHover();
      void adapter.sendWheel(gid, x, y, dx, dy).catch(() => {});
      if (lockedDepth !== undefined) kickMeasureLockedRef.current?.();
    },
    [adapter, clearHover, guestId, lockedDepth],
  );

  useEffect(() => {
    if (hidden || lockedDepth === undefined || (nativeDesktop && !adapter?.measureLocked)) return;
    let canceled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unchangedStreak = 0;
    const scheduleNext = (delayMs: number) => {
      if (canceled) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      timer = setTimeout(() => {
        timer = null;
        void measure();
      }, delayMs);
    };
    const measure = async () => {
      if (canceled) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      const request = lockRequestRef.current;
      const gid = surfaceRef.current?.getGuestId() ?? guestId;
      const rect = adapter?.nativeWebview
        ? await (gid && adapter.measureLocked
            ? adapter.measureLocked(gid, lockedDepth).catch(() => undefined)
            : undefined)
        : surfaceRef.current?.measureLocalLocked(lockedDepth);
      if (canceled) return;
      let moved = false;
      if (request === lockRequestRef.current && requestedDepthRef.current === lockedDepth) {
        if (rect === null) {
          unlockElement();
          return;
        }
        if (rect) {
          setLockedEl((el) => {
            if (!el || el.depth !== lockedDepth) return el;
            const prev = el.rect;
            if (rect.x === prev.x && rect.y === prev.y && rect.width === prev.width && rect.height === prev.height) {
              return el;
            }
            moved = true;
            return { ...el, rect };
          });
        }
      }
      unchangedStreak = moved ? 0 : Math.min(unchangedStreak + 1, 6);
      const nextDelayMs = unchangedStreak === 0 ? 50 : unchangedStreak < 3 ? 140 : 350;
      scheduleNext(nextDelayMs);
    };
    kickMeasureLockedRef.current = () => {
      if (canceled) return;
      unchangedStreak = 0;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      scheduleNext(24);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      } else if (timer === null && !canceled) {
        unchangedStreak = 0;
        scheduleNext(50);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    scheduleNext(50);
    return () => {
      canceled = true;
      kickMeasureLockedRef.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
      if (timer !== null) clearTimeout(timer);
    };
  }, [adapter, guestId, hidden, lockedDepth, nativeDesktop, unlockElement]);

  const copyImageDataUrl = useCallback(
    async (dataUrl: string) => {
      if (adapter?.copyImage) {
        await adapter.copyImage(dataUrl);
      } else {
        await copyDataUrlFallback(dataUrl);
      }
      api.overlays.toast(t("browser.copiedScreenshot"), { kind: "ok" });
    },
    [adapter, api.overlays, t],
  );

  const saveImageDataUrl = useCallback(
    async (dataUrl: string) => {
      const slug = (tab.title || displayHost(tab.url) || "screenshot").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 40);
      const name = `${slug}-${Date.now().toString(36)}.png`;
      if (adapter?.saveImage) {
        const saved = await adapter.saveImage(dataUrl, name);
        if (saved) api.overlays.toast(t("browser.savedScreenshot"), { kind: "ok" });
      } else {
        downloadDataUrl(dataUrl, name);
        api.overlays.toast(t("browser.savedScreenshot"), { kind: "ok" });
      }
    },
    [adapter, api.overlays, t, tab.title, tab.url],
  );

  const copyGrabbed = useCallback(() => {
    if (!tab.url) return;
    void resolveActiveElementFull().then((el) => {
      if (!el) return;
      copyElementToClipboard(el);
    });
  }, [copyElementToClipboard, resolveActiveElementFull, tab.url]);

  const screenshotGrabbed = useCallback(() => {
    const target = lockedEl ?? hoveredHitRef.current;
    if (!tab.url) return;
    const clip = target && target.rect.width > 1 && target.rect.height > 1 ? target.rect : undefined;
    void captureCurrentPage(clip).then((res) => {
      if (res) void copyImageDataUrl(res.dataUrl);
    });
  }, [captureCurrentPage, copyImageDataUrl, lockedEl, tab.url]);

  const screenshotViewport = useCallback(() => {
    if (!tab.url) return;
    void captureCurrentPage().then((res) => {
      if (res) void copyImageDataUrl(res.dataUrl);
    });
  }, [captureCurrentPage, copyImageDataUrl, tab.url]);

  const sendContextToAgent = useCallback(
    (drawingDataUrl?: string | null, opts?: { preferActiveAgent?: boolean }) => {
      if (!canSendToAgent || !tab.url) return;
      void (captureMode === "grab" ? resolveActiveElementFull() : Promise.resolve(null)).then(async (el) => {
        const pageNotes = tab.annotations.filter((a) => a.url === tab.url);
        if (drawingDataUrl) {
          void copyImageDataUrl(drawingDataUrl);
        }
        const note = formatBrowserContextForAgent({
          url: tab.url,
          title: tab.title,
          element: el,
          annotations: captureMode === "annotate" || pageNotes.length ? pageNotes : [],
          screenshotNote: drawingDataUrl ? "(Annotated viewport screenshot attached)" : null,
        });
        const targetAgentId = opts?.preferActiveAgent ? (hostSession?.agentId ?? null) : null;
        await sendVisualContextToAgent(
          api,
          {
            kind: "browser",
            sessionId: hostSession?.id ?? null,
            title: tab.title || displayHost(tab.url),
            url: tab.url,
            viewport: viewportLabel,
            selector: el?.selector ?? null,
            notes: note,
            imageDataUrl: drawingDataUrl ?? null,
          },
          {
            workspaceId: wsId,
            targetAgentId,
            paneId: paneId ?? null,
            stayInDrawer: Boolean(targetAgentId && copilotOpen),
            onDeliveredToActiveAgent: () => setCopilotOpen(true),
          },
        );
        api.overlays.toast(t("browser.sentToAgent"), { kind: "ok" });
      });
    },
    [
      api,
      canSendToAgent,
      captureMode,
      copilotOpen,
      copyImageDataUrl,
      hostSession?.agentId,
      hostSession?.id,
      paneId,
      resolveActiveElementFull,
      t,
      tab.annotations,
      tab.title,
      tab.url,
      viewportLabel,
      wsId,
    ],
  );

  // Zoom, viewport, appearance, profile helpers
  const stepZoom = useCallback(
    (dir: -1 | 0 | 1) => {
      updateTab((cur) => {
        const next = stepBrowserZoom(cur.zoom, dir);
        surfaceRef.current?.setZoom(next);
        return { ...cur, zoom: next };
      });
    },
    [updateTab],
  );

  const selectViewport = useCallback(
    (preset: BrowserViewportPreset, custom?: { width: number; height: number }) => {
      updateTab((cur) => ({
        ...cur,
        viewport: preset,
        rotated: false,
        ...(custom ? { customViewport: custom } : {}),
      }));
    },
    [updateTab],
  );

  const selectAppearance = useCallback(
    (appearance: BrowserAppearanceOverride) => {
      updateTab((cur) => ({ ...cur, appearance }));
      const gid = surfaceRef.current?.getGuestId() ?? guestId;
      if (adapter?.setAppearance && gid) {
        void adapter.setAppearance(gid, appearance).catch(() => {});
      }
    },
    [adapter, guestId, updateTab],
  );

  const selectProfile = useCallback(
    async (profileId: string) => {
      const prof = api.ui.getState().browserData.profiles.find((p) => p.id === profileId);
      if (!prof) return;
      if (profileId !== tabRef.current.profileId) {
        try {
          if (webFallback && hostSession?.id && api.host.client.browser) {
            // A remote backend owns its live partition. Open a fresh session instead of relabelling it.
            const next = await api.host.client.browser.openSession({
              ...(wsId ? { workspaceId: wsId } : {}),
              profileId,
              lazy: true,
            });
            api.ui.getState().set((s) => ({ browserData: { ...s.browserData, activeProfileId: profileId } }));
            api.openTab(browserKey(next.id), { dest: "workbench" });
            return;
          }
          if (hostSession?.id && api.host.client.browser) {
            await api.host.client.browser.syncState(hostSession.id, {
              profileId,
              loading: false,
              audible: false,
              url: "",
              title: "",
              favicon: null,
              canGoBack: false,
              canGoForward: false,
            });
          }
          if (!mountedRef.current) return;
          lastRecordedUrlRef.current = null;
          lastKnownSessionTabRef.current = null;
          recentLocalUrlsRef.current.clear();
          updateTab(() => defaultBrowserTab(profileId, api.ui.getState().browserData.settings));
        } catch (err) {
          api.overlays.toast(formatUserError(err, t), { kind: "err" });
          return;
        }
      }
      api.ui.getState().set((s) => ({ browserData: { ...s.browserData, activeProfileId: profileId } }));
      const label = prof.id === "default" ? t("browser.profileDefault") : prof.name;
      api.overlays.toast(t("browser.profileSwitched", { name: label }));
    },
    [api, hostSession?.id, t, updateTab, webFallback, wsId],
  );

  const escalateToVirtualDisplay = useCallback(async () => {
    const browser = api.host.client.browser;
    if (!hostSession?.id || !browser?.escalate || virtual || escalationPending.current) return;
    escalationPending.current = true;
    setEscalating(true);
    try {
      const { url, profileId } = tabRef.current;
      if (nativeDesktop && (hostSession.url !== url || hostSession.profileId !== profileId)) {
        await browser.syncState(hostSession.id, { url, profileId });
        if (!mountedRef.current || tabRef.current.url !== url || tabRef.current.profileId !== profileId) return;
      }
      const res = await browser.escalate(hostSession.id, { width: 1440, height: 900, scale: 2 });
      if (!mountedRef.current) return;
      api.overlays.toast(t("browser.remote.escalated"), { kind: "ok" });
      if (res.computerSessionId) {
        api.openTab(computerKey(res.computerSessionId), { dest: "workbench", beside: true });
      }
    } finally {
      escalationPending.current = false;
      if (mountedRef.current) setEscalating(false);
    }
  }, [api, hostSession?.id, hostSession?.url, hostSession?.profileId, nativeDesktop, t, virtual]);
  const startEscalation = useCallback(() => {
    void escalateToVirtualDisplay().catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
  }, [api.overlays, escalateToVirtualDisplay, t]);

  const openLinkedComputer = useCallback(
    (computerSessionId: string) => {
      api.openTab(computerKey(computerSessionId), { dest: "workbench", beside: true });
    },
    [api],
  );

  const clearProfile = useCallback(
    (profileId: string) => {
      const prof = api.ui.getState().browserData.profiles.find((p) => p.id === profileId);
      const name = prof?.id === "default" ? t("browser.profileDefault") : (prof?.name ?? profileId);
      void api.overlays
        .confirm({
          title: t("browser.profileClear"),
          body: t("browser.profileClearConfirm", { name }),
          ok: t("browser.profileClear"),
          danger: true,
        })
        .then(async (ok) => {
          if (!ok) return;
          if (adapter?.clearProfileData) {
            await adapter.clearProfileData(profileId, ["cookies", "cache", "storage"]);
          }
          api.ui.getState().set((s) => ({
            browserData: updateBrowserLibrary(s.browserData, profileId, { history: [], dismissedSuggested: [] }),
          }));
          api.overlays.toast(t("browser.profileCleared", { name }), { kind: "ok" });
        })
        .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
    },
    [adapter, api, t],
  );

  // Find-in-page handlers
  const runFind = useCallback(
    (q: string, forward = true, findNext = false) => {
      setFindQuery(q);
      const gid = surfaceRef.current?.getGuestId() ?? guestId;
      if (!adapter?.findInPage || !gid) return;
      if (!q) {
        void adapter.stopFindInPage(gid);
        setFindMatch({ active: 0, total: 0 });
        return;
      }
      void adapter.findInPage(gid, q, { forward, findNext });
    },
    [adapter, guestId],
  );

  const closeFind = useCallback(() => {
    setFindOpen(false);
    setFindQuery("");
    setFindMatch({ active: 0, total: 0 });
    const gid = surfaceRef.current?.getGuestId() ?? guestId;
    if (adapter?.stopFindInPage && gid) void adapter.stopFindInPage(gid);
  }, [adapter, guestId]);

  const devToolsDock: BrowserDevToolsDock = nativeDesktop
    ? (browserSettings.devToolsDock ?? "bottom")
    : browserSettings.devToolsDock === "right"
      ? "right"
      : "bottom";
  const devToolsRatio = browserSettings.devToolsSize ?? 0.38;
  const dockedDevToolsVisible = Boolean(tab.url) && devToolsOpen && devToolsDock !== "detach";
  const hostErrorTotal = (hostSession?.consoleErrorCount ?? 0) + (hostSession?.networkErrorCount ?? 0);
  const devToolsErrorCount = Math.max(liveErrors.errors, hostErrorTotal);
  const hasPage = Boolean(tab.url);

  // Sync `--wbb-dt-basis` imperatively instead of inline JSX style so any re-render mid-drag
  // never snaps the DevTools splitter back to the previous committed ratio.
  useLayoutEffect(() => {
    if (!hasPage) return;
    const el = splitRef.current;
    if (!el || el.dataset.resizing === "true") return;
    el.style.setProperty("--wbb-dt-basis", `${Math.round(devToolsRatio * 1000) / 10}%`);
  }, [devToolsRatio, hasPage]);

  const openImportDialog = useCallback(
    (initialTab: "browser" | "cookies" | "bookmarks" = "browser") => {
      openBrowserImportDialog(api, tab.profileId, initialTab, {
        currentUrl: tab.url || null,
        onCookiesImported: () => {
          if (tab.url) surfaceRef.current?.reload(false);
        },
      });
    },
    [api, tab.profileId, tab.url],
  );

  const toggleDevTools = useCallback(() => {
    if (!tab.url) return;
    const gid = surfaceRef.current?.getGuestId() ?? guestId;
    if (devToolsOpen) {
      setDevToolsOpen(false);
      if (nativeDesktop && adapter?.devTools && gid) {
        void adapter.devTools(gid, "close").catch(() => {});
      }
      return;
    }
    if (nativeDesktop) {
      if (!adapter?.devTools || !gid) return;
      if (devToolsDock === "detach") {
        void adapter.devTools(gid, "open", { devToolsGuestId: null }).then((open) => setDevToolsOpen(open));
      } else {
        setDevToolsMountGen((g) => g + 1);
        setDevToolsOpen(true);
      }
      return;
    }
    setDevToolsOpen(true);
  }, [adapter, devToolsDock, devToolsOpen, guestId, nativeDesktop, tab.url]);

  const handleDevToolsGuestReady = useCallback(
    (dtGuestId: number) => {
      const gid = surfaceRef.current?.getGuestId() ?? guestId;
      if (!nativeDesktop || !adapter?.devTools || !gid) return;
      void adapter
        .devTools(gid, "open", { devToolsGuestId: dtGuestId })
        .then((open) => {
          if (mountedRef.current) setDevToolsOpen(open);
        })
        .catch(() => {});
    },
    [adapter, guestId, nativeDesktop],
  );

  const changeDevToolsDock = useCallback(
    (next: BrowserDevToolsDock) => {
      const prev = devToolsDock;
      api.ui.getState().set((s) => ({
        browserData: {
          ...s.browserData,
          settings: { ...s.browserData.settings, devToolsDock: next },
        },
      }));
      if (!devToolsOpen || !nativeDesktop) return;
      const gid = surfaceRef.current?.getGuestId() ?? guestId;
      if (!adapter?.devTools || !gid) return;
      if (next === "detach") {
        void adapter.devTools(gid, "open", { devToolsGuestId: null }).catch(() => {});
      } else if (prev === "detach") {
        void adapter
          .devTools(gid, "close")
          .catch(() => {})
          .finally(() => {
            if (mountedRef.current) {
              setDevToolsMountGen((g) => g + 1);
              setDevToolsOpen(true);
            }
          });
      }
    },
    [adapter, api, devToolsDock, devToolsOpen, guestId, nativeDesktop],
  );

  const sendDiagnosticsToAgent = useCallback(
    (summary: string) => {
      if (!canSendToAgent || !tab.url) return;
      void sendVisualContextToAgent(
        api,
        {
          kind: "browser",
          sessionId: hostSession?.id ?? null,
          title: `${tab.title || displayHost(tab.url)} · DevTools`,
          url: tab.url,
          viewport: viewportLabel,
          diagnosticsSummary: summary,
        },
        {
          workspaceId: wsId,
          targetAgentId: copilotOpen ? (hostSession?.agentId ?? null) : null,
          paneId: paneId ?? null,
          stayInDrawer: Boolean(copilotOpen && hostSession?.agentId),
        },
      ).then(() => {
        api.overlays.toast(t("browser.sentToAgent"), { kind: "ok" });
      });
    },
    [
      api,
      canSendToAgent,
      copilotOpen,
      hostSession?.agentId,
      hostSession?.id,
      paneId,
      t,
      tab.title,
      tab.url,
      viewportLabel,
      wsId,
    ],
  );

  const devToolsResizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => devToolsResizeCleanupRef.current?.(), []);

  const startDevToolsResize = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (devToolsResizeCleanupRef.current !== null) return;
      const hostEl = bodyRef.current;
      const splitEl = splitRef.current;
      if (!hostEl || !splitEl) return;
      e.preventDefault();
      e.stopPropagation();
      const handle = e.currentTarget;
      const activePointerId = e.pointerId;
      const box = hostEl.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return;
      try {
        handle.setPointerCapture(activePointerId);
      } catch {
        // Synthetic pointer events in tests may not support capture
      }
      const endShellResize = beginShellResize();
      splitEl.dataset.resizing = "true";
      const isRight = devToolsDock === "right";
      let latestRatio = devToolsRatio;
      let paintedRatio = devToolsRatio;
      let rafId: number | null = null;
      let ended = false;
      const paint = () => {
        rafId = null;
        if (ended || Math.abs(latestRatio - paintedRatio) < 0.0005) return;
        paintedRatio = latestRatio;
        splitEl.style.setProperty("--wbb-dt-basis", `${Math.round(latestRatio * 1000) / 10}%`);
      };
      const teardown = (commitBasis: boolean) => {
        if (ended) return;
        ended = true;
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onEnd, true);
        window.removeEventListener("pointercancel", onEnd, true);
        window.removeEventListener("blur", onBlur);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        try {
          if (handle.hasPointerCapture?.(activePointerId)) handle.releasePointerCapture(activePointerId);
        } catch {
          // Ignore capture release errors on detached elements
        }
        if (commitBasis) {
          splitEl.style.setProperty("--wbb-dt-basis", `${Math.round(latestRatio * 1000) / 10}%`);
        } else {
          splitEl.style.setProperty("--wbb-dt-basis", `${Math.round(devToolsRatio * 1000) / 10}%`);
        }
        delete splitEl.dataset.resizing;
        endShellResize();
        if (devToolsResizeCleanupRef.current === cancelCleanup) devToolsResizeCleanupRef.current = null;
      };
      const cancelCleanup = () => teardown(false);
      const commitAndTeardown = () => {
        if (ended) return;
        teardown(true);
        api.ui.getState().set((s) => ({
          browserData: {
            ...s.browserData,
            settings: { ...s.browserData.settings, devToolsSize: latestRatio },
          },
        }));
      };
      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== activePointerId) return;
        if (ev.isTrusted && ev.pointerType === "mouse" && ev.buttons === 0) {
          commitAndTeardown();
          return;
        }
        const raw = isRight ? (box.right - ev.clientX) / box.width : (box.bottom - ev.clientY) / box.height;
        latestRatio = Math.round(Math.max(0.2, Math.min(0.72, raw)) * 1000) / 1000;
        if (typeof requestAnimationFrame !== "function") {
          paint();
        } else if (rafId === null) {
          rafId = requestAnimationFrame(paint);
        }
      };
      const onEnd = (ev: PointerEvent) => {
        if (ev.pointerId !== activePointerId) return;
        commitAndTeardown();
      };
      const onBlur = () => commitAndTeardown();
      const onVisibilityChange = () => {
        if (document.hidden) commitAndTeardown();
      };
      devToolsResizeCleanupRef.current = cancelCleanup;
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onEnd, true);
      window.addEventListener("pointercancel", onEnd, true);
      window.addEventListener("blur", onBlur);
      document.addEventListener("visibilitychange", onVisibilityChange);
    },
    [api, devToolsDock, devToolsRatio],
  );

  // Pane-scoped keyboard shortcuts (capture phase so focused browser shortcuts take precedence over global Shell chords).
  useEffect(() => {
    if (hidden) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const st = api.ui.getState();
      if (st.settings !== null || st.palette || st.onboarding || st.cheatsheet) return;
      if (api.overlays.hasOverlay()) return;
      const root = rootRef.current;
      if (!root?.closest('.pane[data-focus="true"]')) return;
      const stageWrap = root.closest<HTMLElement>("[data-stage-active]");
      if (stageWrap && stageWrap.dataset.stageActive !== "true") return;

      const shortcuts = st.prefs.shortcuts;
      const action = resolveShortcutEvent(e, shortcuts, { scopes: ["browser"] });
      const consume = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      if (action) {
        switch (action) {
          case "browser-focus-url":
            consume();
            omniboxRef.current?.focus();
            omniboxRef.current?.select();
            return;
          case "browser-reload":
            if (tab.url) {
              consume();
              surfaceRef.current?.reload(false);
            }
            return;
          case "browser-hard-reload":
            if (tab.url) {
              consume();
              surfaceRef.current?.reload(true);
            }
            return;
          case "browser-back":
            if (effectiveBack) {
              consume();
              goBack();
            } else if (tab.url) {
              consume();
            }
            return;
          case "browser-forward":
            if (effectiveForward) {
              consume();
              goForward();
            } else if (tab.url) {
              consume();
            }
            return;
          case "browser-find":
            if (tab.url) {
              consume();
              setFindOpen(true);
            }
            return;
          case "browser-history":
            consume();
            openBrowserHistoryDialog(api, tab.profileId, (u) => navigateUrl(u));
            return;
          case "browser-capture":
            if (tab.url) {
              consume();
              toggleCaptureDock();
            }
            return;
          case "browser-devtools":
            if (tab.url) {
              consume();
              toggleDevTools();
            }
            return;
          default:
            break;
        }
      }
      if (tab.url) {
        const viewAction = resolveShortcutEvent(e, shortcuts, { scopes: ["global"] });
        if (viewAction === "zoom-in") {
          consume();
          stepZoom(1);
        } else if (viewAction === "zoom-out") {
          consume();
          stepZoom(-1);
        } else if (viewAction === "zoom-reset") {
          consume();
          stepZoom(0);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    api,
    effectiveBack,
    effectiveForward,
    goBack,
    goForward,
    hidden,
    navigateUrl,
    stepZoom,
    tab.url,
    tab.profileId,
    toggleCaptureDock,
    toggleDevTools,
  ]);

  const captureKeysActive = () => {
    const state = api.ui.getState();
    const root = rootRef.current;
    const stage = root?.closest<HTMLElement>("[data-stage-active]");
    return (
      !hidden &&
      !!root?.closest('.pane[data-focus="true"]') &&
      (!stage || stage.dataset.stageActive === "true") &&
      state.settings === null &&
      !state.palette &&
      !state.onboarding &&
      !state.cheatsheet &&
      !api.overlays.hasOverlay()
    );
  };

  const openExternalCurrent = useCallback(() => {
    const currentUrl = tabRef.current.url;
    if (!currentUrl) return;
    if (api.platform.openExternal) api.platform.openExternal(currentUrl);
    else globalThis.open(currentUrl, "_blank", "noopener,noreferrer");
  }, [api.platform]);

  const handleGoStart = useCallback(() => navigateUrl(""), [navigateUrl]);
  const handleNavigateUrl = useCallback((u: string) => navigateUrl(u), [navigateUrl]);
  const handleResetZoom = useCallback(() => stepZoom(0), [stepZoom]);
  const handleResetViewport = useCallback(() => selectViewport("responsive"), [selectViewport]);
  const handleToggleCopilot = useCallback(() => setCopilotOpen((v) => !v), []);
  const handleCloseCopilot = useCallback(() => setCopilotOpen(false), []);

  const handleReload = useCallback(() => {
    setCrashedReason(null);
    if (hostControlled && hostSession && api.host.client.browser) {
      setLoading(true);
      void api.host.client.browser
        .reload(hostSession.id)
        .then(() => refreshRemoteShot())
        .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }))
        .finally(() => {
          if (mountedRef.current) setLoading(false);
        });
    } else {
      surfaceRef.current?.reload(false);
    }
  }, [api.host.client.browser, api.overlays, hostControlled, hostSession, refreshRemoteShot, t]);

  const handleStop = useCallback(() => {
    surfaceRef.current?.stop();
    setLoading(false);
  }, []);

  const handleDismissSuggested = useCallback(
    (url: string) => {
      api.ui.getState().set((s) => ({
        browserData: updateBrowserLibrary(s.browserData, tab.profileId, {
          dismissedSuggested: [
            ...new Set([url, ...browserLibrary(s.browserData, tab.profileId).dismissedSuggested]),
          ].slice(0, 100),
        }),
      }));
    },
    [api.ui, tab.profileId],
  );

  const handleOpenImport = useCallback(() => openImportDialog("browser"), [openImportDialog]);

  const [downloads, setDownloads] = useState(0);
  useEffect(() => {
    setDownloads(0);
    return adapter?.onBrowserActivity?.((id, count) => {
      if (id === tab.profileId) setDownloads(count);
    });
  }, [adapter, tab.profileId]);
  const openActivity = useCallback(
    (section: "downloads" | "permissions") => openBrowserActivity(api, tab.profileId, section),
    [api, tab.profileId],
  );
  const openMoreMenu = useCallback(
    (anchor: HTMLElement) => {
      const profiles = api.ui.getState().browserData.profiles;
      api.overlays.popover(
        anchor,
        (close) => (
          <BrowserMenu
            hasPage={!!tab.url}
            canSendToAgent={canSendToAgent}
            nativeDesktop={nativeDesktop}
            webFallback={webFallback}
            captureMode={captureMode}
            zoom={tab.zoom}
            viewport={tab.viewport}
            {...(tab.customViewport ? { customViewport: tab.customViewport } : {})}
            rotated={!!tab.rotated}
            appearance={tab.appearance}
            profiles={profiles}
            activeProfileId={tab.profileId}
            devToolsOpen={devToolsOpen}
            canEscalate={canEscalate}
            linkedComputerSessionId={hostSession?.computerSessionId ?? null}
            {...(adapter?.listExtensions ? { loadExtensions: () => adapter.listExtensions(tab.profileId) } : {})}
            onImportCookies={() => openImportDialog("browser")}
            onSelectProfile={selectProfile}
            onCreateProfile={() => openCreateProfileDialog(api, selectProfile)}
            onClearProfile={clearProfile}
            onToggleGrab={() => changeCaptureMode(captureMode === "grab" ? "off" : "grab")}
            onStartDraw={() => void startDrawMode()}
            onOpenFind={() => setFindOpen(true)}
            onStepZoom={stepZoom}
            onSelectViewport={selectViewport}
            onToggleRotate={() => updateTab((cur) => ({ ...cur, rotated: !cur.rotated }))}
            onSelectAppearance={selectAppearance}
            onHardReload={() => surfaceRef.current?.reload(true)}
            onToggleDevTools={toggleDevTools}
            onToggleCopilot={() => setCopilotOpen((v) => !v)}
            onEscalate={startEscalation}
            onShowPasskeys={() => setShowPasskeys(true)}
            onOpenLinkedComputer={() => {
              if (hostSession?.computerSessionId) openLinkedComputer(hostSession.computerSessionId);
            }}
            onOpenExternal={openExternalCurrent}
            onLoadExtension={async () => {
              if (!adapter?.loadExtension) return;
              try {
                const ext = await adapter.loadExtension(tab.profileId);
                if (ext) {
                  host.resources?.invalidate(`browser:extensions:${tab.profileId}`);
                  api.overlays.toast(t("browser.extensionsLoaded", { name: ext.name }), { kind: "ok" });
                }
              } catch (err) {
                api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
              }
            }}
            onRemoveExtension={async (extId) => {
              if (!adapter?.removeExtension) return;
              await adapter.removeExtension(tab.profileId, extId);
              host.resources?.invalidate(`browser:extensions:${tab.profileId}`);
              api.overlays.toast(t("browser.extensionsRemoved", { name: extId }));
            }}
            onSendToAgent={() => sendContextToAgent()}
            {...(adapter?.browserActivity ? { onOpenActivity: openActivity } : {})}
            onOpenHistory={() => openBrowserHistoryDialog(api, tab.profileId, (u) => navigateUrl(u))}
            onOpenSettings={() => openBrowserSettingsDialog(api, tab.profileId, selectProfile, clearProfile)}
            close={close}
          />
        ),
        { align: "end", role: "menu", cls: "wbb-menu-pop", focus: false },
      );
    },
    [
      adapter,
      api,
      canSendToAgent,
      captureMode,
      changeCaptureMode,
      clearProfile,
      devToolsOpen,
      canEscalate,
      startEscalation,
      host.resources,
      hostSession?.computerSessionId,
      nativeDesktop,
      navigateUrl,
      openExternalCurrent,
      openActivity,
      openImportDialog,
      openLinkedComputer,
      selectAppearance,
      selectProfile,
      selectViewport,
      sendContextToAgent,
      startDrawMode,
      stepZoom,
      t,
      tab.appearance,
      tab.customViewport,
      tab.profileId,
      tab.rotated,
      tab.url,
      tab.viewport,
      tab.zoom,
      toggleDevTools,
      updateTab,
      webFallback,
    ],
  );

  const handleSurfaceState = useCallback(
    (patch: {
      url?: string;
      title?: string;
      favicon?: string | null;
      loading?: boolean;
      canGoBack?: boolean;
      canGoForward?: boolean;
      guestId?: number | null;
    }) => {
      if (patch.loading !== undefined) setLoading((prev) => (prev === patch.loading ? prev : Boolean(patch.loading)));
      if (patch.canGoBack !== undefined)
        setCanGoBack((prev) => (prev === patch.canGoBack ? prev : Boolean(patch.canGoBack)));
      if (patch.canGoForward !== undefined)
        setCanGoForward((prev) => (prev === patch.canGoForward ? prev : Boolean(patch.canGoForward)));
      if (patch.guestId !== undefined) setGuestId((prev) => (prev === patch.guestId ? prev : (patch.guestId ?? null)));
      if (patch.url !== undefined || patch.title !== undefined || patch.favicon !== undefined) {
        if (patch.url) noteLocalUrl(patch.url);
        let changed = false;
        let resolvedUrl = tabRef.current.url;
        updateTab((cur) => {
          const nextUrl =
            patch.url !== undefined && normalizeComparableUrl(patch.url) !== normalizeComparableUrl(cur.url)
              ? patch.url
              : cur.url;
          const nextTitle = patch.title ?? cur.title;
          const nextFavicon = patch.favicon !== undefined ? patch.favicon : cur.favicon;
          resolvedUrl = nextUrl;
          if (nextUrl === cur.url && nextTitle === cur.title && nextFavicon === cur.favicon) return cur;
          changed = true;
          return { ...cur, url: nextUrl, title: nextTitle, favicon: nextFavicon };
        });
        if (resolvedUrl && (changed || patch.url))
          recordVisit(resolvedUrl, patch.title ?? tabRef.current.title, patch.favicon);
      }
    },
    [noteLocalUrl, recordVisit, updateTab],
  );

  return (
    <div ref={rootRef} className="wb-browser" data-has-page={String(!!tab.url)}>
      <BrowserToolbar
        profileId={tab.profileId}
        url={tab.url}
        favicon={tab.favicon}
        loading={loading}
        canGoBack={effectiveBack}
        canGoForward={effectiveForward}
        captureMode={captureMode}
        devToolsOpen={devToolsOpen}
        devToolsErrorCount={devToolsErrorCount}
        copilotOpen={copilotOpen}
        webFallback={webFallback}
        zoom={tab.zoom}
        viewportLabel={viewportLabel}
        servers={servers}
        searchEngine={browserSettings.searchEngine}
        focusInputRef={omniboxRef}
        onBack={goBack}
        onForward={goForward}
        onReload={handleReload}
        onStop={handleStop}
        onNavigateInput={navigateOmnibox}
        onNavigateUrl={handleNavigateUrl}
        onToggleCapture={toggleCaptureDock}
        onToggleDevTools={toggleDevTools}
        onToggleCopilot={canSendToAgent ? handleToggleCopilot : undefined}
        onOpenExternal={openExternalCurrent}
        {...(adapter?.browserActivity ? { onOpenActivity: openActivity, downloads } : {})}
        onOpenMenu={openMoreMenu}
        onResetZoom={handleResetZoom}
        onResetViewport={handleResetViewport}
      />

      {hostSession?.handoff &&
      (hostSession.handoff.status === "waiting" || hostSession.handoff.status === "human_taking_over") ? (
        <div className="wbb-handoff-banner" role="status">
          <Icon name="hand" cls="sm" />
          <div className="wbb-handoff-copy">
            <strong>{t("sessions.state.handoff")}</strong>
            {hostSession.handoff.reason ? <span>{hostSession.handoff.reason}</span> : null}
            {nativeDesktop &&
            tab.url &&
            !showPasskeys &&
            (hostSession.handoff.kind === "login" || hostSession.handoff.kind === "verification") ? (
              <button type="button" className="btn xs" onClick={() => setShowPasskeys(true)}>
                <Icon name="key" cls="xs" />
                {t("browser.passkeys")}
              </button>
            ) : null}
          </div>
          <div className="wbb-handoff-acts">
            <button
              type="button"
              className="btn xs primary"
              onClick={() =>
                void api.host.client.browser
                  ?.resumeHandoff(hostSession.id)
                  .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }))
              }
            >
              <Icon name="play" cls="xs" />
              {t("sessions.handoffResume")}
            </button>
            <button
              type="button"
              className="btn xs ghost"
              onClick={() =>
                void api.host.client.browser
                  ?.cancelHandoff(hostSession.id)
                  .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }))
              }
            >
              {t("sessions.handoffCancel")}
            </button>
          </div>
        </div>
      ) : null}

      {nativeDesktop && tab.url && showPasskeys ? (
        <div className="wbb-handoff-banner wbb-passkeys" role="status">
          <Icon name="key" cls="sm" />
          <div className="wbb-handoff-copy">
            <strong>{t("browser.passkeys")}</strong>
            <span>{t(canEscalate ? "browser.passkeys.routes" : "browser.passkeys.external")}</span>
          </div>
          <div className="wbb-handoff-acts">
            {canEscalate ? (
              <button
                type="button"
                className="btn xs primary"
                disabled={escalating}
                onClick={() => {
                  void escalateToVirtualDisplay().catch(() =>
                    api.overlays.toast(t("browser.passkeys.unavailable"), { kind: "err" }),
                  );
                }}
              >
                <Icon name="monitor" cls="xs" />
                {t(escalating ? "common.loading" : "browser.passkeys.virtual")}
              </button>
            ) : null}
            <button type="button" className="btn xs" disabled={escalating} onClick={openExternalCurrent}>
              <Icon name="externalLink" cls="xs" />
              {t("browser.openSystem")}
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.close")}
              onClick={() => setShowPasskeys(false)}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        </div>
      ) : null}

      <div
        ref={setBodyNode}
        className="wbb-body"
        data-copilot-open={canSendToAgent && copilotOpen && !isPhone ? "true" : undefined}
      >
        {!tab.url ? (
          <ConnectedBrowserStartPage
            profileId={tab.profileId}
            workspaceName={workspace?.name ?? null}
            servers={servers}
            discoverEnabled={browserSettings.discoverLocalServers}
            discovering={discovering}
            onRefreshServers={refreshServers}
            onOpenUrl={handleNavigateUrl}
            onDismissSuggested={handleDismissSuggested}
            onOpenImport={handleOpenImport}
          />
        ) : (
          <div
            ref={splitRef}
            className="wbb-split"
            data-dt-open={String(dockedDevToolsVisible)}
            data-dt-dock={devToolsDock}
          >
            <div className="wbb-split-main">
              {hasRemoteLiveStream && hostSession ? (
                <BrowserRemoteCanvas
                  session={hostSession}
                  hidden={hidden}
                  canEscalate={canEscalate}
                  onEscalate={escalateToVirtualDisplay}
                  onOpenComputerSession={openLinkedComputer}
                  onWakeSession={() => {
                    if (!tab.url || !api.host.client.browser) return;
                    void api.host.client.browser
                      .navigate(hostSession.id, tab.url)
                      .catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
                  }}
                  onOpenExternal={() => {
                    if (!tab.url) return;
                    if (api.platform.openExternal) api.platform.openExternal(tab.url);
                    else globalThis.open(tab.url, "_blank", "noopener,noreferrer");
                  }}
                />
              ) : webFallback && hostSession && remoteShot ? (
                <div className="wbb-remote-preview">
                  <div className="wbb-web-banner" role="status">
                    <Icon name="globe" cls="xs" />
                    <span className="grow">
                      <b>{t("sessions.remoteFallbackTitle")}</b> · {t("sessions.remoteFallbackBody")}
                    </span>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={remoteShotLoading}
                      onClick={() => void refreshRemoteShot()}
                    >
                      <Icon name="reload" cls="xs" />
                      {t("sessions.remoteRefreshShot")}
                    </button>
                    <button
                      type="button"
                      className="btn xs primary"
                      onClick={() => {
                        if (api.platform.openExternal) api.platform.openExternal(tab.url);
                        else globalThis.open(tab.url, "_blank", "noopener,noreferrer");
                      }}
                    >
                      <Icon name="externalLink" cls="xs" />
                      {t("browser.openSystem")}
                    </button>
                  </div>
                  <div className="wbb-remote-shot-wrap">
                    <img src={remoteShot} alt={tab.title || tab.url} className="wbb-remote-shot" />
                  </div>
                </div>
              ) : (
                <>
                  {findOpen ? (
                    <BrowserFindBar
                      query={findQuery}
                      activeMatch={findMatch.active}
                      totalMatches={findMatch.total}
                      onQueryChange={(q) => runFind(q, true, false)}
                      onStep={(forward) => runFind(findQuery, forward, true)}
                      onClose={closeFind}
                    />
                  ) : null}

                  {crashedReason ? (
                    <div className="wbb-error-screen" role="alert">
                      <div className="wbb-error-card">
                        <span className="wbb-error-ic">
                          <Icon name="globe" />
                        </span>
                        <h2>{t("sessions.browserCrashed", { reason: crashedReason })}</h2>
                        <p className="mono">{tab.url}</p>
                        <div className="wbb-error-acts">
                          <button
                            type="button"
                            className="btn sm primary"
                            onClick={() => {
                              setCrashedReason(null);
                              surfaceRef.current?.reload(false);
                            }}
                          >
                            <Icon name="reload" cls="xs" />
                            {t("sessions.browserReload")}
                          </button>
                          <button type="button" className="btn sm" onClick={() => navigateUrl("")}>
                            {t("browser.home")}
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : null}

                  <BrowserSurface
                    ref={surfaceRef}
                    url={tab.url}
                    profileId={tab.profileId}
                    zoom={tab.zoom}
                    appearance={tab.appearance}
                    viewportDims={viewportDims}
                    viewportKind={tab.viewport}
                    hidden={hidden}
                    adapter={adapter}
                    synthetic={synthetic}
                    onScaleChange={setSurfaceScale}
                    onStateChange={handleSurfaceState}
                    onLoadError={setLoadError}
                    onOpenExternal={openExternalCurrent}
                    onGoStart={handleGoStart}
                  >
                    {captureMode !== "off" ? (
                      <BrowserCaptureDock
                        ref={captureDockRef}
                        mode={captureMode}
                        url={tab.url}
                        scale={surfaceScale * tab.zoom}
                        keyboardActive={captureKeysActive}
                        dockHost={bodyEl}
                        canSendToAgent={canSendToAgent}
                        autoCopyOnGrab={browserSettings.autoCopyOnGrab}
                        locked={lockedEl}
                        annotations={tab.annotations}
                        drawSnapshot={drawSnapshot}
                        onModeChange={changeCaptureMode}
                        onInspectHover={onInspectHover}
                        onInspectLock={onInspectLock}
                        onUnlock={unlockElement}
                        onWalkAncestor={onWalkAncestor}
                        onForwardWheel={nativeDesktop ? forwardWheel : undefined}
                        onCopyGrab={copyGrabbed}
                        onScreenshotGrab={screenshotGrabbed}
                        onAddAnnotation={(input) => {
                          updateTab((cur) => {
                            const pageExisting = cur.annotations.filter((a) => a.url === cur.url);
                            const nextNumber = Math.max(0, ...pageExisting.map((a) => a.number)) + 1;
                            const note: BrowserAnnotation = {
                              ...input,
                              id: newId("ann"),
                              number: nextNumber,
                              url: cur.url,
                              createdAt: Date.now(),
                            };
                            return { ...cur, annotations: [...cur.annotations, note] };
                          });
                        }}
                        onDeleteAnnotation={(id) => {
                          updateTab((cur) => ({ ...cur, annotations: cur.annotations.filter((a) => a.id !== id) }));
                        }}
                        onClearAnnotations={() => {
                          updateTab((cur) => ({
                            ...cur,
                            annotations: cur.annotations.filter((a) => a.url !== cur.url),
                          }));
                        }}
                        onCopyAnnotations={() => {
                          const notes = tab.annotations.filter((a) => a.url === tab.url);
                          if (!notes.length) return;
                          void copyTextSafe(formatAnnotationsForClipboard(tab.url, tab.title, notes)).then(() => {
                            api.overlays.toast(t("browser.copiedNotes", { n: notes.length }), { kind: "ok" });
                          });
                        }}
                        onCopyDrawing={(dataUrl) => void copyImageDataUrl(dataUrl)}
                        onSaveDrawing={(dataUrl) => void saveImageDataUrl(dataUrl)}
                        onScreenshotViewport={screenshotViewport}
                        onSendToAgent={sendContextToAgent}
                        hasActiveAgent={Boolean(hostSession?.agentId)}
                        onSendToActiveAgent={(dataUrl) => sendContextToAgent(dataUrl, { preferActiveAgent: true })}
                        onClose={() => {
                          setCaptureMode("off");
                          clearHover();
                          setLockedEl(null);
                          setDrawSnapshot(null);
                        }}
                      />
                    ) : null}
                  </BrowserSurface>
                </>
              )}
            </div>

            {dockedDevToolsVisible ? (
              <>
                <hr
                  className="wbb-dt-resizer"
                  draggable={false}
                  aria-orientation={devToolsDock === "right" ? "vertical" : "horizontal"}
                  aria-label={t("browser.devtoolsResize")}
                  onDragStart={(e) => e.preventDefault()}
                  onTouchStart={(e) => e.stopPropagation()}
                  onPointerDown={startDevToolsResize}
                  onDoubleClick={() => {
                    api.ui.getState().set((s) => ({
                      browserData: {
                        ...s.browserData,
                        settings: { ...s.browserData.settings, devToolsSize: 0.38 },
                      },
                    }));
                  }}
                />
                <div className="wbb-dt-slot">
                  <BrowserDevToolsPanel
                    nativeDesktop={nativeDesktop}
                    dock={devToolsDock}
                    mountGen={devToolsMountGen}
                    hidden={hidden}
                    url={tab.url}
                    title={tab.title}
                    profileId={tab.profileId}
                    viewportLabel={viewportLabel}
                    zoom={tab.zoom}
                    sessionId={hostSession?.id ?? null}
                    hostBackend={hostSession?.backend ?? null}
                    errorCount={devToolsErrorCount}
                    warningCount={liveErrors.warnings}
                    canSendToAgent={canSendToAgent}
                    synthetic={synthetic}
                    onDockChange={changeDevToolsDock}
                    onClose={() => {
                      setDevToolsOpen(false);
                      const gid = surfaceRef.current?.getGuestId() ?? guestId;
                      if (nativeDesktop && adapter?.devTools && gid) {
                        void adapter.devTools(gid, "close").catch(() => {});
                      }
                    }}
                    onDevToolsGuestReady={handleDevToolsGuestReady}
                    onSendDiagnosticsToAgent={sendDiagnosticsToAgent}
                  />
                </div>
              </>
            ) : null}
          </div>
        )}

        {canSendToAgent ? (
          <BrowserCoPilotDrawer
            open={copilotOpen}
            isPhone={isPhone}
            sessionId={hostSession?.id ?? null}
            url={tab.url}
            title={tab.title}
            viewportLabel={viewportLabel}
            sessionAgentId={hostSession?.agentId ?? null}
            workspaceId={wsId}
            onCapture={() => {
              if (tab.url) toggleCaptureDock();
            }}
            onSendDiagnostics={
              devToolsErrorCount > 0
                ? () =>
                    sendDiagnosticsToAgent(
                      `Console errors: ${hostSession?.consoleErrorCount ?? liveErrors.errors}, Network errors: ${hostSession?.networkErrorCount ?? 0}`,
                    )
                : undefined
            }
            onClose={handleCloseCopilot}
          />
        ) : null}
      </div>
    </div>
  );
}
