import {
  createElement,
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type {
  BrowserAppearanceOverride,
  BrowserHoverHit,
  BrowserInspectedElement,
  BrowserInspectionTarget,
  WorkbenchBrowserAdapter,
} from "../../platform.ts";
import { isShellResizing, subscribeShellResizing } from "../../shell/resize-phase.ts";
import { useResizeBoxFreeze } from "../../shell/use-resize-freeze.ts";
import { fitViewportScale, normalizeComparableUrl } from "./model.ts";
import type { BrowserLoadError, BrowserSurfaceHandle } from "./types.ts";

interface ElectronWebviewElement extends HTMLElement {
  src: string;
  partition: string;
  loadURL(url: string): Promise<void>;
  goBack(): void;
  goForward(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  reload(): void;
  reloadIgnoringCache(): void;
  stop(): void;
  setZoomFactor(factor: number): void;
  getWebContentsId(): number;
  getURL(): string;
  getTitle(): string;
}

export interface BrowserSurfaceProps {
  url: string;
  profileId: string;
  zoom: number;
  appearance: BrowserAppearanceOverride;
  viewportDims: { width: number; height: number } | null;
  viewportKind: string;
  hidden?: boolean;
  adapter?: WorkbenchBrowserAdapter | undefined;
  synthetic?: boolean;
  children?: React.ReactNode;
  onScaleChange(scale: number): void;
  onStateChange(patch: {
    url?: string;
    title?: string;
    favicon?: string | null;
    loading?: boolean;
    canGoBack?: boolean;
    canGoForward?: boolean;
    guestId?: number | null;
  }): void;
  onLoadError(error: BrowserLoadError | null): void;
  onOpenExternal(): void;
  onGoStart(): void;
}

function syntheticPreviewHtml(
  url: string,
  appearance: BrowserAppearanceOverride,
): { title: string; html: string } | null {
  const dark = appearance === "dark";
  const bg = dark ? "#0d1117" : "#ffffff";
  const surface = dark ? "#161b22" : "#f6f8fa";
  const text = dark ? "#e6edf3" : "#1f2328";
  const muted = dark ? "#8b949e" : "#656d76";
  const border = dark ? "#30363d" : "#d0d7de";
  const accent = "#2f81f7";

  if (url.includes("github.com/anomalyco/opencode")) {
    return {
      title: "anomalyco/opencode: The open source coding agent",
      html: `<!doctype html><html><head><meta charset="utf-8"><title>anomalyco/opencode</title><style>
        *{box-sizing:border-box;margin:0;padding:0}
        body{font:14px/1.5 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;background:${bg};color:${text}}
        header{background:${dark ? "#010409" : "#161b22"};color:#f0f6fc;padding:12px 24px;display:flex;align-items:center;gap:18px;font-size:13px}
        header strong{font-size:15px;letter-spacing:-0.01em}
        header nav{display:flex;gap:14px;color:#c9d1d9}
        main{max-width:1080px;margin:0 auto;padding:20px 24px 96px}
        .repo-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-bottom:16px;border-bottom:1px solid ${border}}
        .repo-title{display:flex;align-items:center;gap:10px;font-size:20px;font-weight:600}
        .badge{font-size:11px;font-weight:500;padding:2px 8px;border:1px solid ${border};border-radius:999px;color:${muted}}
        .stats{display:flex;gap:8px}
        .stat{padding:5px 12px;border:1px solid ${border};border-radius:8px;background:${surface};font-size:12px;font-weight:500;color:${text}}
        .grid{display:grid;grid-template-columns:minmax(0,1fr) 260px;gap:24px;margin-top:20px}
        @media(max-width:720px){.grid{grid-template-columns:1fr}}
        .tree{border:1px solid ${border};border-radius:10px;overflow:hidden}
        .tree-h{background:${surface};padding:10px 14px;border-bottom:1px solid ${border};display:flex;justify-content:space-between;font-size:12.5px;color:${muted}}
        .tree-row{display:grid;grid-template-columns:180px 1fr 90px;gap:12px;padding:9px 14px;border-bottom:1px solid ${border};font-size:13px;align-items:center}
        .tree-row:last-child{border-bottom:0}
        .tree-row:hover{background:${surface}}
        .dir{color:${accent};font-weight:500}
        .msg{color:${muted};white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        .age{color:${muted};text-align:right;font-size:12px}
        .about h2{font-size:14px;margin-bottom:8px}
        .about p{color:${muted};font-size:13.5px;line-height:1.55;margin-bottom:14px}
        .about ul{list-style:none;display:grid;gap:8px;font-size:13px;color:${muted}}
      </style></head><body>
        <header id="gh-header"><strong>GitHub</strong><nav><span>Code</span><span>Issues 2.9k</span><span>Pull requests 1.3k</span><span>Actions</span></nav></header>
        <main>
          <div class="repo-head" id="repo-header">
            <div class="repo-title"><span>anomalyco / <b>opencode</b></span><span class="badge">Public</span></div>
            <div class="stats"><span class="stat" id="repo-fork">Fork 31.4k</span><span class="stat" id="repo-star">Star 230k</span></div>
          </div>
          <div class="grid">
            <section class="tree" id="repo-files">
              <div class="tree-h"><span>fix(acp): restore session options</span><span>15,717 Commits</span></div>
              <div class="tree-row"><span class="dir">.github</span><span class="msg">chore: add sst unlock workflow</span><span class="age">4 months ago</span></div>
              <div class="tree-row"><span class="dir">packages</span><span class="msg">fix(acp): restore session options and reasoning</span><span class="age">3 months ago</span></div>
              <div class="tree-row"><span class="dir">infra</span><span class="msg">fix(console): unblock Go subscriptions in dev</span><span class="age">3 months ago</span></div>
              <div class="tree-row"><span class="dir">script</span><span class="msg">fix: update pre-push hook to allow caret version</span><span class="age">2 months ago</span></div>
              <div class="tree-row"><span class="dir">sdks/vscode</span><span class="msg">feat: support embedded workbench browser</span><span class="age">1 month ago</span></div>
            </section>
            <aside class="about" id="repo-about">
              <h2>About</h2>
              <p>The open source coding agent for terminal, desktop and workbench workflows.</p>
              <ul><li>opencode.ai</li><li>230.4k stars</li><li>876 watching</li><li>31.4k forks</li></ul>
            </aside>
          </div>
        </main>
      </body></html>`,
    };
  }
  if (
    url.startsWith("http://127.0.0.1:4317") ||
    url.startsWith("http://[::1]:5173") ||
    url.startsWith("http://localhost:")
  ) {
    const host = URL.parse(url)?.host ?? "localhost";
    return {
      title: `Ramulus Dev (${host})`,
      html: `<!doctype html><html><head><meta charset="utf-8"><title>Ramulus Dev</title><style>
        *{box-sizing:border-box;margin:0;padding:0}
        body{font:14px/1.6 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;background:${bg};color:${text};padding:48px 32px}
        .wrap{max-width:680px;margin:0 auto}
        .pill{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;background:${surface};border:1px solid ${border};font-size:12px;color:${muted}}
        .dot{width:7px;height:7px;border-radius:50%;background:#16a34a}
        h1{font-size:26px;letter-spacing:-0.02em;margin:14px 0 8px}
        p{color:${muted};margin-bottom:24px}
        .cards{display:grid;grid-template-columns:1fr 1fr;gap:14px}
        .card{border:1px solid ${border};border-radius:12px;padding:16px;background:${surface}}
        .card h3{font-size:14px;margin-bottom:4px}
        .card p{font-size:12.5px;margin:0}
      </style></head><body>
        <div class="wrap">
          <span class="pill" id="dev-status"><span class="dot"></span>Live workspace server · ${host}</span>
          <h1 id="dev-heading">Ramulus Local Preview</h1>
          <p>Connected to the workspace development server. Use Grab, Annotate, or Draw to inspect elements and send findings straight to an Agent.</p>
          <div class="cards">
            <article class="card" id="card-hmr"><h3>Hot Module Reload</h3><p>Sub-50ms module updates synced across desktop and mobile viewports.</p></article>
            <article class="card" id="card-inspect"><h3>Element Inspector</h3><p>Hover any element and press C to copy selector and styles or S to screenshot.</p></article>
          </div>
        </div>
      </body></html>`,
    };
  }
  return null;
}

function shortSelectorOf(node: Element): string {
  const tag = node.tagName.toLowerCase();
  if (node.id) return `#${node.id}`;
  const cls = [...node.classList].slice(0, 2);
  return cls.length ? `${tag}.${cls.join(".")}` : tag;
}

function iframeInspectionChain(
  iframe: HTMLIFrameElement | null,
  target: BrowserInspectionTarget,
  locked?: Element,
  lastHovered?: Element,
) {
  try {
    const doc = iframe?.contentDocument;
    if (!doc) return null;
    const hit =
      "cachedHover" in target ? lastHovered : "depth" in target ? locked : doc.elementFromPoint(target.x, target.y);
    if (!hit?.isConnected || hit.ownerDocument !== doc) return null;
    const chain: Element[] = [];
    let walk: Element | null = hit;
    while (walk && chain.length < 10) {
      chain.push(walk);
      if (walk === doc.body) break;
      walk = walk.parentElement;
    }
    const depth = "depth" in target ? Math.min(chain.length - 1, target.depth) : 0;
    return { chain, depth, hit, el: chain[depth] ?? hit };
  } catch {
    return null;
  }
}

function inspectIframeElement({
  chain,
  depth,
  el,
}: NonNullable<ReturnType<typeof iframeInspectionChain>>): BrowserInspectedElement {
  const rect = el.getBoundingClientRect();
  const cs = el.ownerDocument.defaultView?.getComputedStyle(el);
  const selector = chain
    .slice(depth, depth + 3)
    .reverse()
    .map(shortSelectorOf)
    .join(" > ");
  return {
    tagName: el.tagName.toLowerCase(),
    id: el.id || "",
    classes: [...el.classList].slice(0, 6),
    selector,
    role: el.getAttribute("role") || "",
    ariaLabel: el.getAttribute("aria-label") || "",
    text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 320),
    outerHtml: (el.outerHTML || "").replace(/\s+/g, " ").trim().slice(0, 1800),
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    styles: {
      fontFamily: cs?.fontFamily ?? "",
      fontSize: cs?.fontSize ?? "",
      fontWeight: cs?.fontWeight ?? "",
      color: cs?.color ?? "",
      backgroundColor: cs?.backgroundColor ?? "",
      display: cs?.display ?? "",
      padding: cs?.padding ?? "",
      borderRadius: cs?.borderRadius ?? "",
    },
    ancestors: chain.map((node) => ({ selector: shortSelectorOf(node), tagName: node.tagName.toLowerCase() })),
    depth,
  };
}

export const BrowserSurface = memo(
  forwardRef<BrowserSurfaceHandle, BrowserSurfaceProps>(function BrowserSurface(p, ref) {
    const t = useT();
    const stageRef = useRef<HTMLDivElement>(null);
    const frameOuterRef = useRef<HTMLDivElement>(null);
    const frameInnerRef = useRef<HTMLDivElement>(null);
    const webviewRef = useRef<ElectronWebviewElement | null>(null);
    const iframeRef = useRef<HTMLIFrameElement>(null);
    const lockedIframeNode = useRef<WeakRef<Element> | null>(null);
    const lastHoveredIframeRef = useRef<{
      node: WeakRef<Element>;
      tagName: string;
      selector: string;
      rect: { x: number; y: number; width: number; height: number };
    } | null>(null);
    const guestIdRef = useRef<number | null>(null);
    const domReadyRef = useRef(false);
    const pendingUrlRef = useRef<string | null>(null);
    const mountedUrlRef = useRef<string>("");
    const mountedProfileRef = useRef<string>(p.profileId);
    const lastZoomRef = useRef<number | null>(null);
    const lastNavStateRef = useRef<{
      canGoBack: boolean | null;
      canGoForward: boolean | null;
      loading: boolean | null;
    }>({
      canGoBack: null,
      canGoForward: null,
      loading: null,
    });
    const [loadError, setLoadError] = useState<BrowserLoadError | null>(null);
    const [noticeDismissed, setNoticeDismissed] = useState(false);
    const propsRef = useRef(p);
    propsRef.current = p;

    const isNative = !!p.adapter?.nativeWebview;
    const syntheticPreview = !isNative && p.synthetic ? syntheticPreviewHtml(p.url, p.appearance) : null;
    const isFramed = !!p.viewportDims;
    const partition = `persist:ramulus-browser-${p.profileId}`;

    const comparableUrl = normalizeComparableUrl(p.url);
    // Freeze initial `<webview src>` once per partition mount so React NEVER mutates the `src` DOM
    // attribute on in-page SPA navigations, hash anchors, or redirects (Electron's `<webview>` custom
    // element triggers a full `loadURL()` whenever `src` attribute changes, causing scroll/layout jumps).
    const initialWebviewSrcRef = useRef<{ partition: string; url: string }>({ partition: "", url: "" });
    if (initialWebviewSrcRef.current.partition !== partition) {
      initialWebviewSrcRef.current = { partition, url: p.url };
      mountedUrlRef.current = comparableUrl;
      mountedProfileRef.current = p.profileId;
      domReadyRef.current = false;
      pendingUrlRef.current = null;
      guestIdRef.current = null;
      lastZoomRef.current = null;
      lastNavStateRef.current = { canGoBack: null, canGoForward: null, loading: null };
    }

    const attachWebview = useCallback((el: Element | null) => {
      webviewRef.current = el as ElectronWebviewElement | null;
    }, []);

    const navigateNative = useCallback((targetUrl: string) => {
      const wv = webviewRef.current;
      const canonical = normalizeComparableUrl(targetUrl);
      if (!wv || !canonical) return;
      mountedUrlRef.current = canonical;
      if (!domReadyRef.current) {
        pendingUrlRef.current = canonical;
        try {
          if (typeof wv.loadURL === "function") {
            void wv.loadURL(canonical);
            pendingUrlRef.current = null;
          }
        } catch {
          // Guest not attached yet; will flush in dom-ready.
        }
        return;
      }
      pendingUrlRef.current = null;
      try {
        if (typeof wv.getURL === "function" && normalizeComparableUrl(wv.getURL()) === canonical) return;
      } catch {
        // Fall through to loadURL.
      }
      try {
        void wv.loadURL(canonical);
      } catch {
        pendingUrlRef.current = canonical;
      }
    }, []);

    // Freeze responsive `<webview>` / `<iframe>` inner layout box during interactive shell drags
    // so dragging splitters/sidebars/DevTools never stalls on per-frame cross-process guest reflow.
    useResizeBoxFreeze(frameInnerRef, !p.hidden && !isFramed);

    // Measure available stage area and scale fixed device viewports smoothly to fit via CSS custom
    // properties so mid-drag React re-renders never clobber imperative rAF transforms back to stale scale.
    const vpW = p.viewportDims?.width ?? null;
    const vpH = p.viewportDims?.height ?? null;
    useLayoutEffect(() => {
      const outer = frameOuterRef.current;
      const inner = frameInnerRef.current;
      if (vpW === null || vpH === null) {
        if (outer) {
          outer.style.removeProperty("--wbb-vp-w");
          outer.style.removeProperty("--wbb-vp-h");
          outer.style.removeProperty("--wbb-vp-scale");
        }
        if (inner) {
          inner.style.removeProperty("--wbb-vp-w");
          inner.style.removeProperty("--wbb-vp-h");
          inner.style.removeProperty("--wbb-vp-scale");
        }
        propsRef.current.onScaleChange(1);
        return;
      }
      const stage = stageRef.current;
      if (!stage) return;
      let pendingCommitScale: number | null = null;
      let lastReportedScale: number | null = null;
      let rafId: number | null = null;
      const applyVars = (next: number) => {
        const o = frameOuterRef.current;
        const i = frameInnerRef.current;
        if (o) {
          o.style.setProperty("--wbb-vp-w", `${vpW}px`);
          o.style.setProperty("--wbb-vp-h", `${vpH}px`);
          o.style.setProperty("--wbb-vp-scale", String(next));
        }
        if (i) {
          i.style.setProperty("--wbb-vp-w", `${vpW}px`);
          i.style.setProperty("--wbb-vp-h", `${vpH}px`);
          i.style.setProperty("--wbb-vp-scale", String(next));
        }
      };
      const commitScale = (next: number) => {
        pendingCommitScale = null;
        applyVars(next);
        if (lastReportedScale !== next) {
          lastReportedScale = next;
          propsRef.current.onScaleChange(next);
        }
      };
      const measure = () => {
        const next = fitViewportScale(stage.clientWidth, stage.clientHeight, vpW, vpH);
        if (isShellResizing()) {
          pendingCommitScale = next;
          if (typeof requestAnimationFrame !== "function") {
            applyVars(next);
          } else if (rafId === null) {
            rafId = requestAnimationFrame(() => {
              rafId = null;
              if (pendingCommitScale !== null) applyVars(pendingCommitScale);
            });
          }
          return;
        }
        commitScale(next);
      };
      measure();
      const ro = new ResizeObserver(measure);
      ro.observe(stage);
      const stopResize = subscribeShellResizing((resizing) => {
        if (!resizing && pendingCommitScale !== null) {
          if (rafId !== null) {
            cancelAnimationFrame(rafId);
            rafId = null;
          }
          const settled = fitViewportScale(stage.clientWidth, stage.clientHeight, vpW, vpH);
          commitScale(settled);
        }
      });
      return () => {
        if (rafId !== null) cancelAnimationFrame(rafId);
        ro.disconnect();
        stopResize();
      };
    }, [vpW, vpH]);

    // Attach native Electron <webview> event listeners (reads latest props through propsRef to avoid stale closures)
    // biome-ignore lint/correctness/useExhaustiveDependencies: p.profileId keys <webview>, requiring listener reattachment on remount
    useEffect(() => {
      if (!isNative) return;
      const wv = webviewRef.current;
      if (!wv) return;

      const readNavFlags = (): { canGoBack?: boolean; canGoForward?: boolean } => {
        try {
          const back = wv.canGoBack();
          const fwd = wv.canGoForward();
          const patch: { canGoBack?: boolean; canGoForward?: boolean } = {};
          if (lastNavStateRef.current.canGoBack !== back) {
            lastNavStateRef.current.canGoBack = back;
            patch.canGoBack = back;
          }
          if (lastNavStateRef.current.canGoForward !== fwd) {
            lastNavStateRef.current.canGoForward = fwd;
            patch.canGoForward = fwd;
          }
          return patch;
        } catch {
          return {};
        }
      };

      // Track loading state via `did-start-navigation` (main frame, non-in-place) rather than
      // `did-start-loading`, because Electron fires `did-start-loading` on subframe `<iframe>` loads
      // and SPA `history.pushState()` calls, which causes phantom reload spinner/progress flicker.
      const onStartNavigation = (e: Event) => {
        const ev = e as Event & { url?: string; isInPlace?: boolean; isMainFrame?: boolean };
        if (ev.isMainFrame === false || ev.isInPlace === true) return;
        if (ev.url === "about:blank") return;
        setLoadError((prev) => (prev === null ? prev : null));
        propsRef.current.onLoadError(null);
        if (lastNavStateRef.current.loading !== true) {
          lastNavStateRef.current.loading = true;
          propsRef.current.onStateChange({ loading: true });
        }
      };
      const onStopLoading = () => {
        const nav = readNavFlags();
        const loadingChanged = lastNavStateRef.current.loading !== false;
        lastNavStateRef.current.loading = false;
        if (loadingChanged || nav.canGoBack !== undefined || nav.canGoForward !== undefined) {
          propsRef.current.onStateChange({ ...(loadingChanged ? { loading: false } : {}), ...nav });
        }
      };
      const onDestroyed = () => {
        domReadyRef.current = false;
        guestIdRef.current = null;
        const loadingChanged = lastNavStateRef.current.loading !== false;
        lastNavStateRef.current.loading = false;
        propsRef.current.onStateChange({
          guestId: null,
          ...(loadingChanged ? { loading: false } : {}),
        });
      };
      const onDomReady = () => {
        domReadyRef.current = true;
        try {
          const cur = propsRef.current;
          const gid = wv.getWebContentsId();
          const gidChanged = guestIdRef.current !== gid;
          guestIdRef.current = gid;
          const nav = readNavFlags();
          if (gidChanged || nav.canGoBack !== undefined || nav.canGoForward !== undefined) {
            cur.onStateChange({ ...(gidChanged ? { guestId: gid } : {}), ...nav });
          }
          if (lastZoomRef.current !== cur.zoom) {
            wv.setZoomFactor(cur.zoom);
            lastZoomRef.current = cur.zoom;
          }
          if (cur.appearance !== "system") {
            void cur.adapter?.setAppearance(gid, cur.appearance).catch(() => {});
          }
          if (cur.adapter?.setGuestVisibility) {
            void cur.adapter.setGuestVisibility(gid, !cur.hidden).catch(() => {});
          }
          const pending = pendingUrlRef.current;
          if (pending) {
            pendingUrlRef.current = null;
            let liveUrl = "";
            try {
              liveUrl = typeof wv.getURL === "function" ? wv.getURL() : "";
            } catch {
              // ignore
            }
            const canonicalPending = normalizeComparableUrl(pending);
            if (normalizeComparableUrl(liveUrl) !== canonicalPending) {
              mountedUrlRef.current = canonicalPending;
              void wv.loadURL(canonicalPending);
            }
          }
        } catch {
          // ignore if destroyed
        }
      };
      const onNavigate = (e: Event) => {
        const { url, isMainFrame } = e as Event & { url?: string; isMainFrame?: boolean };
        if (isMainFrame === false) return;
        const nav = readNavFlags();
        const canonical = url ? normalizeComparableUrl(url) : "";
        const urlChanged = Boolean(canonical && canonical !== "about:blank" && canonical !== mountedUrlRef.current);
        if (canonical && canonical !== "about:blank") {
          mountedUrlRef.current = canonical;
          pendingUrlRef.current = null;
        }
        if (urlChanged || nav.canGoBack !== undefined || nav.canGoForward !== undefined) {
          propsRef.current.onStateChange({
            ...(urlChanged && url ? { url } : {}),
            ...nav,
          });
        }
      };
      const onTitle = (e: Event) => {
        const title = (e as Event & { title?: string }).title;
        if (typeof title === "string") propsRef.current.onStateChange({ title });
      };
      const onFavicon = (e: Event) => {
        const favicons = (e as Event & { favicons?: string[] }).favicons;
        if (Array.isArray(favicons) && favicons[0]) propsRef.current.onStateChange({ favicon: favicons[0] });
      };
      const onFail = (e: Event) => {
        const ev = e as Event & {
          errorCode?: number;
          errorDescription?: string;
          validatedURL?: string;
          isMainFrame?: boolean;
        };
        if (ev.isMainFrame === false || ev.errorCode === -3) return;
        const cur = propsRef.current;
        const err: BrowserLoadError = {
          code: ev.errorCode ?? -1,
          description: ev.errorDescription || "ERR_FAILED",
          url: ev.validatedURL || cur.url,
        };
        setLoadError(err);
        cur.onLoadError(err);
        lastNavStateRef.current.loading = false;
        cur.onStateChange({ loading: false });
      };

      wv.addEventListener("did-start-navigation", onStartNavigation);
      wv.addEventListener("did-finish-load", onStopLoading);
      wv.addEventListener("did-stop-loading", onStopLoading);
      wv.addEventListener("dom-ready", onDomReady);
      wv.addEventListener("did-navigate", onNavigate);
      wv.addEventListener("did-navigate-in-page", onNavigate);
      wv.addEventListener("page-title-updated", onTitle);
      wv.addEventListener("page-favicon-updated", onFavicon);
      wv.addEventListener("did-fail-load", onFail);
      wv.addEventListener("destroyed", onDestroyed);
      return () => {
        wv.removeEventListener("did-start-navigation", onStartNavigation);
        wv.removeEventListener("did-finish-load", onStopLoading);
        wv.removeEventListener("did-stop-loading", onStopLoading);
        wv.removeEventListener("dom-ready", onDomReady);
        wv.removeEventListener("did-navigate", onNavigate);
        wv.removeEventListener("did-navigate-in-page", onNavigate);
        wv.removeEventListener("page-title-updated", onTitle);
        wv.removeEventListener("page-favicon-updated", onFavicon);
        wv.removeEventListener("did-fail-load", onFail);
        wv.removeEventListener("destroyed", onDestroyed);
      };
    }, [isNative, p.profileId]);

    // Sync URL navigation imperatively into <webview> ONLY when canonical p.url genuinely diverges from mountedUrlRef
    useEffect(() => {
      const canonical = normalizeComparableUrl(p.url);
      if (!isNative || !canonical) return;
      if (mountedProfileRef.current !== p.profileId) {
        mountedProfileRef.current = p.profileId;
        mountedUrlRef.current = canonical;
        return;
      }
      if (mountedUrlRef.current === canonical) return;
      setLoadError((prev) => (prev === null ? prev : null));
      propsRef.current.onLoadError(null);
      navigateNative(canonical);
    }, [isNative, navigateNative, p.profileId, p.url]);

    // Sync zoom factor into <webview>
    useEffect(() => {
      if (!isNative) return;
      const wv = webviewRef.current;
      if (!wv || lastZoomRef.current === p.zoom) return;
      try {
        wv.setZoomFactor(p.zoom);
        lastZoomRef.current = p.zoom;
      } catch {
        // will apply on dom-ready
      }
    }, [isNative, p.zoom]);

    // Propagate keep-alive tab visibility to main process
    useEffect(() => {
      if (!isNative || !guestIdRef.current || !p.adapter?.setGuestVisibility) return;
      void p.adapter.setGuestVisibility(guestIdRef.current, !p.hidden).catch(() => {});
    }, [isNative, p.adapter, p.hidden]);

    // Sync appearance override via CDP Emulation
    useEffect(() => {
      if (!isNative || !guestIdRef.current) return;
      void p.adapter?.setAppearance(guestIdRef.current, p.appearance).catch(() => {});
    }, [isNative, p.appearance, p.adapter]);

    // Update synthetic preview title when synthetic doc changes
    const syntheticTitle = syntheticPreview?.title;
    useEffect(() => {
      if (syntheticTitle !== undefined) {
        propsRef.current.onStateChange({ title: syntheticTitle, loading: false });
      }
    }, [syntheticTitle]);

    useImperativeHandle(
      ref,
      () => ({
        navigate(url: string) {
          setLoadError((prev) => (prev === null ? prev : null));
          if (isNative) {
            navigateNative(url);
          }
        },
        goBack() {
          if (isNative) {
            try {
              webviewRef.current?.goBack();
            } catch {
              // ignore
            }
          }
        },
        goForward() {
          if (isNative) {
            try {
              webviewRef.current?.goForward();
            } catch {
              // ignore
            }
          }
        },
        reload(ignoreCache = false) {
          setLoadError(null);
          propsRef.current.onLoadError(null);
          if (isNative && webviewRef.current) {
            if (lastNavStateRef.current.loading !== true) {
              lastNavStateRef.current.loading = true;
              propsRef.current.onStateChange({ loading: true });
            }
            try {
              if (ignoreCache) webviewRef.current.reloadIgnoringCache();
              else webviewRef.current.reload();
            } catch {
              // ignore
            }
          } else if (iframeRef.current) {
            const cur = iframeRef.current.src;
            if (cur) iframeRef.current.src = cur;
          }
        },
        stop() {
          if (isNative) {
            try {
              webviewRef.current?.stop();
            } catch {
              // ignore
            }
          }
        },
        setZoom(factor: number) {
          if (isNative) {
            try {
              webviewRef.current?.setZoomFactor(factor);
              lastZoomRef.current = factor;
            } catch {
              // ignore
            }
          }
        },
        getGuestId() {
          return guestIdRef.current;
        },
        inspectLocalAt(target) {
          const result = iframeInspectionChain(
            iframeRef.current,
            target,
            lockedIframeNode.current?.deref(),
            lastHoveredIframeRef.current?.node.deref(),
          );
          if (!result) return null;
          if ("lock" in target && target.lock) lockedIframeNode.current = new WeakRef(result.hit);
          return inspectIframeElement(result);
        },
        inspectLocalHover(x, y): BrowserHoverHit | null {
          try {
            const doc = iframeRef.current?.contentDocument;
            if (!doc) return null;
            const hit = doc.elementFromPoint(x, y);
            if (!hit?.isConnected || hit.ownerDocument !== doc) return null;
            const prev = lastHoveredIframeRef.current;
            const r = hit.getBoundingClientRect();
            const rect = { x: r.x, y: r.y, width: r.width, height: r.height };
            if (prev && prev.node.deref() === hit) {
              if (
                Math.abs(rect.x - prev.rect.x) < 0.5 &&
                Math.abs(rect.y - prev.rect.y) < 0.5 &&
                Math.abs(rect.width - prev.rect.width) < 0.5 &&
                Math.abs(rect.height - prev.rect.height) < 0.5
              ) {
                return { tagName: prev.tagName, selector: prev.selector, rect: prev.rect, unchanged: true };
              }
              prev.rect = rect;
              return { tagName: prev.tagName, selector: prev.selector, rect };
            }
            const parts: string[] = [];
            let cur: Element | null = hit;
            let steps = 0;
            while (cur && steps < 3) {
              const seg = shortSelectorOf(cur);
              parts.unshift(seg);
              if (seg.startsWith("#")) break;
              cur = cur.parentElement;
              steps += 1;
            }
            const tagName = hit.tagName.toLowerCase();
            const selector = parts.join(" > ");
            lastHoveredIframeRef.current = { node: new WeakRef(hit), tagName, selector, rect };
            return { tagName, selector, rect };
          } catch {
            return null;
          }
        },
        measureLocalLocked(depth) {
          const result = iframeInspectionChain(iframeRef.current, { depth }, lockedIframeNode.current?.deref());
          if (!result) return null;
          return result.el.getBoundingClientRect();
        },
        async captureLocalFallback(rect) {
          const stage = stageRef.current;
          const w = Math.max(1, Math.round(rect?.width ?? stage?.clientWidth ?? 960));
          const h = Math.max(1, Math.round(rect?.height ?? stage?.clientHeight ?? 600));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          if (!ctx) return null;
          const dark = p.appearance === "dark";
          ctx.fillStyle = dark ? "#161b22" : "#ffffff";
          ctx.fillRect(0, 0, w, h);
          ctx.fillStyle = dark ? "#e6edf3" : "#1f2328";
          ctx.font = "600 15px -apple-system, BlinkMacSystemFont, system-ui, sans-serif";
          ctx.fillText(syntheticPreview?.title || p.url, 24, 38);
          ctx.fillStyle = dark ? "#8b949e" : "#656d76";
          ctx.font = "12px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx.fillText(p.url, 24, 60);
          return { dataUrl: canvas.toDataURL("image/png"), width: w, height: h };
        },
      }),
      [isNative, navigateNative, p.url, p.appearance, syntheticPreview?.title],
    );

    const contentNode = isNative ? (
      createElement("webview", {
        key: partition,
        ref: attachWebview,
        className: "wbb-webview",
        allowpopups: "true",
        src: initialWebviewSrcRef.current.url,
        partition,
      })
    ) : syntheticPreview ? (
      <iframe
        ref={iframeRef}
        className="wbb-iframe"
        title={syntheticPreview.title}
        sandbox="allow-scripts allow-same-origin"
        srcDoc={syntheticPreview.html}
        style={
          p.zoom !== 1
            ? {
                transform: `scale(${p.zoom})`,
                transformOrigin: "0 0",
                width: `${100 / p.zoom}%`,
                height: `${100 / p.zoom}%`,
              }
            : undefined
        }
      />
    ) : (
      <iframe
        ref={iframeRef}
        className="wbb-iframe"
        title={p.url}
        src={p.url}
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
        style={
          p.zoom !== 1
            ? {
                transform: `scale(${p.zoom})`,
                transformOrigin: "0 0",
                width: `${100 / p.zoom}%`,
                height: `${100 / p.zoom}%`,
              }
            : undefined
        }
      />
    );

    return (
      <div ref={stageRef} className={`wbb-stage${isFramed ? " is-framed" : ""}`} data-appearance={p.appearance}>
        {!isNative && !syntheticPreview && !noticeDismissed ? (
          <div className="wbb-web-banner" role="status">
            <Icon name="info" cls="xs" />
            <span className="grow">{t("browser.webFallbackNote")}</span>
            <button type="button" className="btn xs primary" onClick={p.onOpenExternal}>
              <Icon name="externalLink" cls="xs" />
              <span>{t("browser.openSystem")}</span>
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.close")}
              onClick={() => setNoticeDismissed(true)}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        ) : null}

        <div
          ref={frameOuterRef}
          className={isFramed ? "wbb-frame-outer" : "wbb-frame-outer wbb-fill-wrap"}
          data-responsive={isFramed ? "false" : "true"}
          data-vp={isFramed ? p.viewportKind : undefined}
        >
          <div ref={frameInnerRef} className="wbb-frame-inner" data-responsive={isFramed ? "false" : "true"}>
            {contentNode}
          </div>
          {p.children}
        </div>

        {loadError ? (
          <div className="wbb-error-screen" role="alert">
            <div className="wbb-error-card">
              <span className="wbb-error-ic">
                <Icon name="globe" />
              </span>
              <h2>{t("browser.loadFailed")}</h2>
              <p className="mono">{loadError.url}</p>
              <small className="dim">{loadError.description}</small>
              <div className="wbb-error-acts">
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => {
                    setLoadError(null);
                    webviewRef.current?.reload();
                  }}
                >
                  <Icon name="reload" cls="xs" />
                  {t("browser.loadFailedRetry")}
                </button>
                <button type="button" className="btn sm" onClick={p.onGoStart}>
                  {t("browser.home")}
                </button>
                <button type="button" className="btn sm ghost" onClick={p.onOpenExternal}>
                  <Icon name="externalLink" cls="xs" />
                  {t("browser.openExternal")}
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    );
  }),
);
