// Sandboxed inline HTML & SVG artifact card:
// - Pure SVG fast-path (sanitized via DOMPurify SVG without iframe overhead).
// - HTML defaults to zero-script `sandbox=""` (static safe preview) with a one-click toggle to
//   strict-CSP `sandbox="allow-scripts"` (NEVER `allow-same-origin`!) + nonce-verified height bridge.
// - Waits for `streaming === false` before writing `srcDoc`, rendering immediately without play-button hibernation.
import {
  checkGenuiCompleteness,
  type GenuiCompletenessResult,
  stabilizeStreamingHtml,
  stabilizeStreamingSvg,
} from "@ramulus/core";
import DOMPurify from "dompurify";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useResolvedTheme } from "../../model/use-resolved-theme.ts";
import { copyClientText } from "../../platform-io.ts";
import { ShellContext, useFormTier } from "../../shell/context.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import {
  buildHtmlStreamingShellDoc,
  type GenuiStreamPatchPayload,
  postGenuiStreamPatch,
  postRamulusThemeToFrame,
  type RamulusVisualSnapshot,
  readRamulusVisualSnapshot,
  subscribeRamulusVisualTheme,
} from "./genui-kit.ts";
import type { ImageBackdrop } from "./ImageStage.tsx";
import { buildReactSandboxDoc, isReactArtifactLang } from "./react-sandbox.ts";
import { ensureSvgStandaloneMarkup } from "./svg-utils.ts";
import { useSandboxedFrameSrc } from "./use-sandbox-frame.ts";

type ViewportMode = "auto" | "tablet" | "phone";

const STATIC_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data:;";
const SCRIPT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data:;";
const DEFAULT_MAX_IFRAME_HEIGHT = 1200;
const HTML_HEIGHT_HYSTERESIS = 200;
const EXPANDED_MAX_IFRAME_HEIGHT = 2800;
const STATIC_HTML_EXPAND_CHARS = 4000;
const STATIC_HTML_EXPAND_LINES = 120;
const STATIC_HTML_EXPANDED_HEIGHT = 1080;
const HTML_STREAM_PATCH_THROTTLE_MS = 85;
const SVG_STREAM_THROTTLE_MS = 110;

function formatHtmlByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  return `${(bytes / 1024).toFixed(bytes < 10_240 ? 1 : 0)} KB`;
}

/**
 * Prepends an unbypassable CSP <meta> at byte 0 (after stripping any leading doctype) so HTML comments
 * like `<!-- <head> -->` or attributes containing `<head>` can never neutralize the sandbox CSP.
 */
export function applyStaticHtmlCsp(html: string): string {
  const body = html.replace(/^\uFEFF?\s*<!doctype\b[^>]*>/i, "");
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${STATIC_CSP}">${body}`;
}

const SAFE_SVG_FRAGMENT_RE = /^#[A-Za-z_][\w.:-]*$/;
const MAX_SVG_USE_NODES = 64;

export function sanitizeUntrustedSvg(raw: string): string {
  // Defense-in-depth: strip scripts/external refs via DOMPurify, neutralize CSS @import/external url(),
  // allow strictly bounded local-fragment <use href="#id"> (preventing external SSRF & billion-laughs DoS),
  // and ensure xmlns + numeric viewBox dimensions so SVG renders cleanly inside <img src="blob:...">.
  let useCount = 0;
  const hook = (node: Element) => {
    const tag = node.tagName.toLowerCase();
    if (tag === "use") {
      // Disallow nested <use> inside <defs> (prevents exponential expansion) and cap total <use> count.
      if (++useCount > MAX_SVG_USE_NODES || node.closest("defs")) {
        node.remove();
        return;
      }
      const ref = (node.getAttribute("href") ?? node.getAttribute("xlink:href") ?? "").trim();
      node.removeAttribute("xlink:href");
      if (SAFE_SVG_FRAGMENT_RE.test(ref)) {
        node.setAttribute("href", ref);
      } else {
        node.remove();
      }
      return;
    }
    for (const attr of ["href", "xlink:href", "src"]) {
      const val = node.getAttribute(attr);
      if (val === null) continue;
      const trimmed = val.trim();
      if (!trimmed.startsWith("#") && !/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(trimmed)) {
        node.removeAttribute(attr);
      }
    }
  };
  DOMPurify.addHook("afterSanitizeAttributes", hook);
  let clean: string;
  try {
    clean = DOMPurify.sanitize(raw, {
      USE_PROFILES: { svg: true, svgFilters: true },
      ADD_TAGS: ["use"],
      FORBID_TAGS: ["script", "foreignObject", "a", "image", "feImage"],
      ALLOW_DATA_ATTR: false,
    });
  } finally {
    DOMPurify.removeHook("afterSanitizeAttributes");
  }
  // Defense-in-depth: neutralize any CSS @import, non-fragment/non-data url(), and non-fragment <use> href.
  clean = clean
    .replace(/@import\b[^;]*;?/gi, "")
    .replace(/url\(\s*(['"]?)(?!#|data:image\/(?:png|jpeg|webp|gif);base64,)[^)]*\1\s*\)/gi, "none")
    .replace(
      /<use\b([^>]*)>/gi,
      (_full, attrs: string) =>
        `<use${attrs.replace(/\s+(?:xlink:)?href\s*=\s*(?:"(?!#[A-Za-z_][\w.:-]*")[^"]*"|'(?!#[A-Za-z_][\w.:-]*')[^']*'|(?!"|')(?!#[A-Za-z_][\w.:-]*(?:[\s>]|$))[^\s>]+)/gi, "")}>`,
    );
  return ensureSvgStandaloneMarkup(clean);
}

function isPureSvg(code: string, lang: string): boolean {
  const l = lang.trim().toLowerCase().split(/[\s:]/, 1)[0] ?? "";
  if (l === "svg") return true;
  const trimmed = code.trim();
  return /^<svg[\s>]/i.test(trimmed) && /<\/svg>\s*$/i.test(trimmed);
}

/**
 * Restrained default preview heuristic:
 * - Always default to preview for SVG, explicit `preview` fence flag, full docs (`<!doctype`/`<html>`/`<style>`/inline `style=`),
 *   or substantial snippets (>= 6 non-empty lines).
 * - Short 1-5 line plain HTML fragments default to source view with one-click preview toggle.
 */
export function shouldDefaultHtmlPreview(code: string, langRaw: string): boolean {
  if (isReactArtifactLang(langRaw)) return true;
  if (isPureSvg(code, langRaw)) return true;
  if (/\bpreview\b/i.test(langRaw)) return true;
  if (/<!doctype\b|<html[\s>]|<head[\s>]|<style[\s>]|style\s*=/i.test(code)) return true;
  const nonEmptyLines = code.split("\n").filter((l) => l.trim().length > 0).length;
  return nonEmptyLines >= 6;
}

function serializeInlineScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildSandboxedDoc(
  html: string,
  nonce: string,
  allowScripts: boolean,
  snapshot: RamulusVisualSnapshot,
): string {
  const csp = allowScripts ? SCRIPT_CSP : STATIC_CSP;
  const heightBridge = allowScripts
    ? `<script>(function(){var n=${serializeInlineScriptJson(nonce)},last=0,raf=0,ratchet=0,prevVh=window.innerHeight;document.addEventListener("submit",function(ev){ev.preventDefault();});function applySnap(s){if(!s||!s.tokens)return;var r=document.documentElement;r.style.colorScheme=s.appearance==="dark"?"dark":"light";var ks=Object.keys(s.tokens);for(var i=0;i<ks.length;i++)r.style.setProperty(ks[i],s.tokens[ks[i]]);}window.addEventListener("message",function(ev){if(ev.source!==parent)return;var d=ev.data;if(!d||d.nonce!==n)return;if(d.__ramulusGenuiTheme&&d.snapshot)applySnap(d.snapshot);if(d.__ramulusHtmlMeasure){last=0;sched();}});function measure(){var b=document.body;if(!b)return 0;var h=b.scrollHeight;var vh=window.innerHeight;if(vh>prevVh&&h>last&&h-vh>0&&h-vh<=48){ratchet++;if(ratchet>=3)return last;}else if(h<=vh){ratchet=0;}prevVh=vh;return Math.min(Math.max(Math.ceil(h),80),${EXPANDED_MAX_IFRAME_HEIGHT});}function post(){raf=0;var h=measure();if(!h||Math.abs(h-last)<=2)return;last=h;parent.postMessage({__ramulusHtmlHeight:true,nonce:n,height:h},"*");}function sched(){if(!raf)raf=requestAnimationFrame(post);}window.addEventListener("load",sched);if(typeof ResizeObserver!=="undefined"&&document.body){new ResizeObserver(sched).observe(document.body);}setTimeout(sched,60);})();</script>`
    : "";
  const tokenDecls = Object.entries(snapshot.tokens)
    .map(([k, v]) => `${k}:${v};`)
    .join("");
  const scheme = snapshot.appearance;
  const stripped = html.replace(/^\uFEFF?\s*<!doctype\b[^>]*>/i, "");
  // Byte-0 CSP <meta> ensures HTML5 parser inserts CSP into <head> before any untrusted markup or comments.
  // Keep default base styles at zero specificity (:where) and zero padding on <html> so 100vh pages never ratchet height.
  const preamble = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>:root{color-scheme:${scheme};${tokenDecls}}:where(html){margin:0;padding:0;}:where(body){margin:0;padding:12px;box-sizing:border-box;font-family:var(--font-sans);color-scheme:${scheme};background:var(--stage-panel,var(--surface));color:var(--text);}:where(*){box-sizing:border-box;}</style>`;
  return `${preamble}${stripped}${heightBridge}`;
}

export const InlineHtmlCard = memo(function InlineHtmlCard({
  code,
  lang = "html",
  visualization,
  streaming = false,
  fenceClosed = true,
  onCopy,
  onFillComposer,
  onOpenLightbox,
}: {
  code: string;
  lang?: string;
  visualization?: { title: string; wide: boolean };
  streaming?: boolean;
  fenceClosed?: boolean;
  onCopy?: ((text: string) => void) | undefined;
  onFillComposer?: ((text: string, opts?: { append?: boolean }) => void) | undefined;
  onOpenLightbox?: ((blob: Blob, name: string) => void) | undefined;
}) {
  const t = useT();
  const api = useContext(ShellContext);
  const tier = useFormTier();
  const isMobile = tier === "mobile";
  const nonce = useMemo(() => `ram-${Math.random().toString(36).slice(2)}`, []);
  const streamNonce = useMemo(() => `rams-${Math.random().toString(36).slice(2)}`, []);
  const isReact = useMemo(() => isReactArtifactLang(lang), [lang]);
  const pureSvg = useMemo(() => !isReact && isPureSvg(code, lang), [code, isReact, lang]);
  const reactErrorTemplate = useMemo(() => t("artifact.reactError", { message: "__MESSAGE__" }), [t]);
  const [userView, setUserView] = useState<"preview" | "source" | null>(null);
  const autoView: "preview" | "source" = shouldDefaultHtmlPreview(code, lang) ? "preview" : "source";
  const view = userView ?? autoView;
  const setView = useCallback((next: "preview" | "source") => {
    setUserView(next);
  }, []);
  const [scriptsEnabled, setScriptsEnabled] = useState(false);
  const [viewport, setViewport] = useState<ViewportMode>("auto");
  const [svgBg, setSvgBg] = useState<ImageBackdrop>("surface");
  const [measuredHeight, setMeasuredHeight] = useState(visualization ? 460 : 260);
  const [heightExpanded, setHeightExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [streamShellEverActivated, setStreamShellEverActivated] = useState(false);
  const [streamShellReady, setStreamShellReady] = useState(false);
  const { appearance } = useResolvedTheme();
  const darkMode = appearance === "dark";
  const latestSnapRef = useRef<RamulusVisualSnapshot | null>(null);
  if (latestSnapRef.current === null) {
    latestSnapRef.current = readRamulusVisualSnapshot({ appearance });
  }
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const streamIframeRef = useRef<HTMLIFrameElement>(null);
  const streamPatchSeqRef = useRef(0);
  const streamLastSentSigRef = useRef("");
  const streamLastSentAtRef = useRef(0);
  const streamPatchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestStreamPatchRef = useRef<Omit<GenuiStreamPatchPayload, "seq"> | null>(null);
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (streamPatchTimerRef.current) clearTimeout(streamPatchTimerRef.current);
    },
    [],
  );

  // Streaming stabilization for progressive HTML & SVG rendering
  const stabilizedHtmlStream = useMemo(() => {
    if (!streaming || isReact || pureSvg) return null;
    return stabilizeStreamingHtml(code, { stripScripts: true, markOpenWidgets: true });
  }, [code, isReact, pureSvg, streaming]);

  const canStreamHtmlLive = Boolean(
    streaming &&
      !isReact &&
      !pureSvg &&
      shouldDefaultHtmlPreview(code, lang) &&
      stabilizedHtmlStream?.hasRenderableContent,
  );
  if (canStreamHtmlLive && !streamShellEverActivated) {
    setStreamShellEverActivated(true);
  }

  // Throttled streaming SVG prefix so progressive SVG shapes update smoothly without per-character blob churn.
  const [throttledStreamingSvg, setThrottledStreamingSvg] = useState<string | null>(null);
  const svgThrottleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const svgLastUpdatedAtRef = useRef(0);
  useEffect(() => {
    if (!streaming || !pureSvg) {
      if (svgThrottleTimerRef.current) {
        clearTimeout(svgThrottleTimerRef.current);
        svgThrottleTimerRef.current = null;
      }
      setThrottledStreamingSvg(null);
      return;
    }
    const updateNow = () => {
      svgLastUpdatedAtRef.current = Date.now();
      const stabilized = stabilizeStreamingSvg(code);
      setThrottledStreamingSvg(stabilized ? sanitizeUntrustedSvg(stabilized) : null);
    };
    const elapsed = Date.now() - svgLastUpdatedAtRef.current;
    if (elapsed >= SVG_STREAM_THROTTLE_MS) {
      updateNow();
      return;
    }
    if (!svgThrottleTimerRef.current) {
      svgThrottleTimerRef.current = setTimeout(() => {
        svgThrottleTimerRef.current = null;
        updateNow();
      }, SVG_STREAM_THROTTLE_MS - elapsed);
    }
    return () => {
      if (svgThrottleTimerRef.current) {
        clearTimeout(svgThrottleTimerRef.current);
        svgThrottleTimerRef.current = null;
      }
    };
  }, [code, pureSvg, streaming]);

  // Structural completeness validation once streaming settles.
  const completeness = useMemo<GenuiCompletenessResult | null>(() => {
    if (streaming) return null;
    return checkGenuiCompleteness(code, { fenceClosed, isSvg: pureSvg, isReact });
  }, [code, fenceClosed, isReact, pureSvg, streaming]);

  const sanitizedSvg = useMemo(() => {
    if (!pureSvg) return null;
    if (streaming) return throttledStreamingSvg;
    const candidate = completeness && !completeness.complete ? (stabilizeStreamingSvg(code) ?? code) : code;
    return sanitizeUntrustedSvg(candidate);
  }, [code, completeness, pureSvg, streaming, throttledStreamingSvg]);

  // Render untrusted pure SVG via an isolated blob: <img> (spec-enforced zero JS, zero external fetches, zero host CSS leak).
  const [svgBlobUrl, setSvgBlobUrl] = useState<string | null>(null);
  const [svgError, setSvgError] = useState(false);
  useEffect(() => {
    setSvgError(false);
    if (!pureSvg || !sanitizedSvg || typeof URL === "undefined" || !URL.createObjectURL) {
      setSvgBlobUrl(null);
      return;
    }
    const url = URL.createObjectURL(new Blob([sanitizedSvg], { type: "image/svg+xml;charset=utf-8" }));
    setSvgBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [pureSvg, sanitizedSvg]);

  // Persistent streaming shell for progressive HTML rendering (strict `script-src 'nonce-...'` blocks ALL untrusted JS).
  const keepHtmlStreamShell = Boolean(
    streaming && streamShellEverActivated && !isReact && !pureSvg && view === "preview",
  );
  const darkModeRef = useRef(darkMode);
  darkModeRef.current = darkMode;
  const htmlStreamShellDoc = useMemo(() => {
    if (!keepHtmlStreamShell) return null;
    const snap = readRamulusVisualSnapshot({ appearance: darkModeRef.current ? "dark" : "light" });
    latestSnapRef.current = snap;
    return buildHtmlStreamingShellDoc({
      nonce: streamNonce,
      snapshot: snap,
      maxHeight: EXPANDED_MAX_IFRAME_HEIGHT,
    });
  }, [keepHtmlStreamShell, streamNonce]);
  const htmlStreamFrameSource = useSandboxedFrameSrc(htmlStreamShellDoc, { useProtocol: true });

  const effectiveSettledHtmlCode = useMemo(() => {
    if (streaming || isReact || pureSvg) return code;
    if (!completeness || completeness.complete) return code;
    const hasHardTruncation = completeness.issues.some(
      (i) =>
        i.code === "unclosed_script" ||
        i.code === "unclosed_style" ||
        i.code === "truncated_tag" ||
        i.code === "unbalanced_script_syntax" ||
        i.code === "unclosed_fence",
    );
    if (!hasHardTruncation) return code;
    const safe = stabilizeStreamingHtml(code, { stripScripts: true, markOpenWidgets: false });
    if (!safe.bodyHtml.trim() && !safe.styles.trim()) return code;
    const styleBlock = safe.styles.trim() ? `<style>${safe.styles}</style>` : "";
    return `${styleBlock}${safe.bodyHtml}`;
  }, [code, completeness, isReact, pureSvg, streaming]);

  // Scripted HTML syncs palette live via postMessage (`subscribeRamulusVisualTheme`) so toggling dark mode never reloads interactive state.
  // Static zero-script HTML and React sandboxes bake theme into initial HTML and rebuild on theme changes.
  const staticThemeKey = isReact || !scriptsEnabled ? darkMode : "live";
  const srcDoc = useMemo(() => {
    if (pureSvg || streaming || view !== "preview") return null;
    const effectiveDark = typeof staticThemeKey === "boolean" ? staticThemeKey : darkModeRef.current;
    if (isReact) return buildReactSandboxDoc(code, { nonce, dark: effectiveDark, errorTemplate: reactErrorTemplate });
    const snap = readRamulusVisualSnapshot({ appearance: effectiveDark ? "dark" : "light" });
    latestSnapRef.current = snap;
    return buildSandboxedDoc(effectiveSettledHtmlCode, nonce, scriptsEnabled, snap);
  }, [
    code,
    effectiveSettledHtmlCode,
    isReact,
    nonce,
    pureSvg,
    reactErrorTemplate,
    scriptsEnabled,
    staticThemeKey,
    streaming,
    view,
  ]);
  const frameSource = useSandboxedFrameSrc(srcDoc, { useProtocol: isReact || scriptsEnabled });

  const flushHtmlStreamPatchNow = useCallback(
    (force = false) => {
      if (streamPatchTimerRef.current) {
        clearTimeout(streamPatchTimerRef.current);
        streamPatchTimerRef.current = null;
      }
      const patch = latestStreamPatchRef.current;
      const frame = streamIframeRef.current;
      if (!patch || !frame) return;
      const sig = `${patch.styles}\0${patch.bodyClass ?? ""}\0${patch.bodyStyle ?? ""}\0${patch.bodyHtml}`;
      if (!force && sig === streamLastSentSigRef.current) return;
      streamLastSentSigRef.current = sig;
      streamLastSentAtRef.current = Date.now();
      postGenuiStreamPatch(frame, streamNonce, {
        ...patch,
        seq: ++streamPatchSeqRef.current,
      });
    },
    [streamNonce],
  );

  useEffect(() => {
    if (!keepHtmlStreamShell || !stabilizedHtmlStream?.hasRenderableContent) return;
    latestStreamPatchRef.current = {
      styles: stabilizedHtmlStream.styles,
      bodyHtml: stabilizedHtmlStream.bodyHtml,
      bodyClass: stabilizedHtmlStream.bodyClass,
      bodyStyle: stabilizedHtmlStream.bodyStyle,
      final: false,
    };
    if (!streamShellReady) return;
    const elapsed = Date.now() - streamLastSentAtRef.current;
    if (elapsed >= HTML_STREAM_PATCH_THROTTLE_MS) {
      flushHtmlStreamPatchNow();
      return;
    }
    if (!streamPatchTimerRef.current) {
      streamPatchTimerRef.current = setTimeout(() => {
        streamPatchTimerRef.current = null;
        flushHtmlStreamPatchNow();
      }, HTML_STREAM_PATCH_THROTTLE_MS - elapsed);
    }
  }, [flushHtmlStreamPatchNow, keepHtmlStreamShell, stabilizedHtmlStream, streamShellReady]);

  // Reset streaming shell readiness if streaming restarts or unmounts
  useEffect(() => {
    if (!keepHtmlStreamShell) {
      setStreamShellReady(false);
      streamLastSentSigRef.current = "";
    }
  }, [keepHtmlStreamShell]);

  // Live zero-reload palette sync when interactive scripts or live HTML streaming shell are active.
  useEffect(() => {
    if ((!scriptsEnabled && !keepHtmlStreamShell) || isReact || pureSvg || view !== "preview") return;
    return subscribeRamulusVisualTheme((snapshot) => {
      latestSnapRef.current = snapshot;
      if (scriptsEnabled) postRamulusThemeToFrame(iframeRef.current, nonce, snapshot);
      if (keepHtmlStreamShell) postRamulusThemeToFrame(streamIframeRef.current, streamNonce, snapshot);
    });
  }, [isReact, keepHtmlStreamShell, nonce, pureSvg, scriptsEnabled, streamNonce, view]);

  // Nonce + source-window authenticated postMessage height & shell-ready bridge.
  // Attached via useLayoutEffect (before paint) and kept mounted across view/mode switches so initial
  // height / shell-ready messages are never missed.
  const interactiveFrame = isReact || scriptsEnabled;
  const htmlBridgeRef = useRef({ flushHtmlStreamPatchNow });
  htmlBridgeRef.current = { flushHtmlStreamPatchNow };
  useLayoutEffect(() => {
    const onMsg = (ev: MessageEvent) => {
      const fromMain = Boolean(iframeRef.current && ev.source === iframeRef.current.contentWindow);
      const fromStream = Boolean(streamIframeRef.current && ev.source === streamIframeRef.current.contentWindow);
      if (!fromMain && !fromStream) return;
      const expectedNonce = fromMain ? nonce : streamNonce;
      const data = ev.data as {
        __ramulusHtmlHeight?: boolean;
        __ramulusGenuiShellReady?: boolean;
        __ramulusGenuiStreamAck?: boolean;
        nonce?: string;
        height?: number;
      } | null;
      if (!data || data.nonce !== expectedNonce) return;
      if (data.__ramulusGenuiShellReady && fromStream) {
        setStreamShellReady(true);
        if (latestSnapRef.current) postRamulusThemeToFrame(streamIframeRef.current, streamNonce, latestSnapRef.current);
        htmlBridgeRef.current.flushHtmlStreamPatchNow(true);
        return;
      }
      if (
        (data.__ramulusHtmlHeight || data.__ramulusGenuiStreamAck) &&
        typeof data.height === "number" &&
        Number.isFinite(data.height)
      ) {
        const next = Math.min(EXPANDED_MAX_IFRAME_HEIGHT, Math.max(120, Math.ceil(data.height)));
        setMeasuredHeight((prev) => {
          const candidate = streamingRef.current ? Math.max(prev, next) : next;
          return Math.abs(prev - candidate) > 2 ? candidate : prev;
        });
      }
    };
    window.addEventListener("message", onMsg);
    return () => window.removeEventListener("message", onMsg);
  }, [nonce, streamNonce]);

  const handleCopy = () => {
    if (onCopy) onCopy(code);
    else void copyClientText(code);
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1500);
  };

  const codeLineCount = useMemo(() => {
    let n = 1;
    for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 10) n++;
    return n;
  }, [code]);

  const sourceLang = isReact ? lang : pureSvg ? "svg" : "html";
  // Short/incomplete non-previewable HTML snippets stay in streaming CodeBlock until enough previewable markup arrives.
  if (streaming && !pureSvg && !isReact && !streamShellEverActivated) {
    return <CodeBlock code={code} lang={sourceLang} streaming onCopy={onCopy} />;
  }

  const fitVisualization = Boolean(visualization && interactiveFrame);
  const staticHuge =
    !interactiveFrame && (code.length > STATIC_HTML_EXPAND_CHARS || codeLineCount > STATIC_HTML_EXPAND_LINES);
  const canExpandHeight =
    !fitVisualization &&
    !pureSvg &&
    view === "preview" &&
    (interactiveFrame ? measuredHeight > DEFAULT_MAX_IFRAME_HEIGHT + HTML_HEIGHT_HYSTERESIS : staticHuge);
  const displayHeight = fitVisualization
    ? measuredHeight
    : interactiveFrame
      ? canExpandHeight && !heightExpanded
        ? DEFAULT_MAX_IFRAME_HEIGHT
        : measuredHeight
      : heightExpanded
        ? Math.max(measuredHeight, STATIC_HTML_EXPANDED_HEIGHT)
        : measuredHeight;

  const effectiveViewport: ViewportMode = isMobile && viewport === "tablet" ? "auto" : viewport;
  const viewportPresets: readonly (readonly [ViewportMode, string])[] = isMobile
    ? [
        ["auto", "100%"],
        ["phone", "390"],
      ]
    : [
        ["auto", "100%"],
        ["tablet", "820"],
        ["phone", "390"],
      ];

  const title = visualization?.title ?? (pureSvg ? "SVG" : isReact ? t("artifact.reactLabel") : t("rich.html.title"));
  const streamBytes = code.length;
  const streamPct =
    streaming && streamBytes > 0 ? Math.min(94, Math.max(14, Math.round(Math.log2(streamBytes + 64) * 8))) : null;
  const streamStatusLabel = streaming
    ? t("genui.buildingDetail", {
        kind: pureSvg ? "SVG" : isReact ? t("artifact.reactLabel") : t("rich.html.title"),
        size: formatHtmlByteSize(streamBytes),
      })
    : "";
  const showIncompleteBar = Boolean(!streaming && completeness && !completeness.complete);
  const incompleteDetail =
    completeness && !completeness.complete ? completeness.issues.map((i) => i.message).join("; ") : "";

  return (
    <div
      className={`rich-card rich-html${streaming ? " is-streaming-live" : ""}`}
      data-viewport={effectiveViewport}
      data-visualization={visualization ? (visualization.wide ? "wide" : "regular") : undefined}
      data-html-streaming={streaming ? "true" : undefined}
    >
      <div className="rich-card-head">
        <div className="rich-card-title">
          {streaming ? <span className="genui-skel-dot" aria-hidden="true" /> : null}
          <span className="rich-card-lang">{title}</span>
          {streaming ? (
            <span className="rich-stream-status">{streamStatusLabel}</span>
          ) : isReact ? (
            <span className="rich-badge is-react">{lang.trim().toUpperCase().split(/[\s:]/, 1)[0] || "JSX"}</span>
          ) : !pureSvg && !visualization ? (
            <span className={`rich-badge${scriptsEnabled ? " is-warn" : ""}`}>
              {scriptsEnabled ? t("rich.html.enableScripts") : t("rich.html.safeStatic")}
            </span>
          ) : null}
        </div>
        <div className="rich-card-options">
          <fieldset className="rich-seg">
            <button
              type="button"
              className={view === "preview" ? "is-active" : undefined}
              onClick={() => {
                setView("preview");
              }}
            >
              {t("rich.html.preview")}
            </button>
            <button
              type="button"
              className={view === "source" ? "is-active" : undefined}
              onClick={() => {
                setView("source");
              }}
            >
              {t("rich.html.source")}
            </button>
          </fieldset>
          {pureSvg && view === "preview" ? (
            <fieldset className="rich-seg" aria-label={t("media.lightbox.bg")}>
              {(
                [
                  ["surface", t("preview.bgTransparent")],
                  ["checker", t("rich.html.bgChecker")],
                  ["light", t("rich.html.bgLight")],
                  ["dark", t("rich.html.bgDark")],
                ] as const
              ).map(([bg, lbl]) => (
                <button key={bg} type="button" aria-pressed={svgBg === bg} onClick={() => setSvgBg(bg)}>
                  {lbl}
                </button>
              ))}
            </fieldset>
          ) : null}
          {!pureSvg && !streaming && view === "preview" ? (
            <>
              {!visualization && (
                <fieldset className="rich-seg rich-vp-seg" aria-label={t("rich.viewportAria")}>
                  {viewportPresets.map(([mode, lbl]) => (
                    <button
                      key={mode}
                      type="button"
                      className={effectiveViewport === mode ? "is-active" : undefined}
                      onClick={() => setViewport(mode)}
                    >
                      {lbl}
                    </button>
                  ))}
                </fieldset>
              )}
              {!isReact ? (
                <button
                  type="button"
                  className={`btn xs ghost rich-script-btn${scriptsEnabled ? " is-on" : ""}`}
                  onClick={() => {
                    setScriptsEnabled((v) => !v);
                  }}
                >
                  {t(scriptsEnabled ? "rich.html.disableScripts" : "rich.html.enableScripts")}
                </button>
              ) : null}
            </>
          ) : null}
        </div>
        <div className="rich-card-actions">
          <button
            type="button"
            className="ibtn xs copy-btn"
            data-copied={copied ? "true" : undefined}
            aria-label={t("rich.code.copy")}
            data-tip={t("rich.code.copy")}
            onClick={handleCopy}
          >
            <span className="copy-ic is-copy" aria-hidden="true">
              <Icon name="copy" cls="xs" />
            </span>
            <span className="copy-ic is-check" aria-hidden="true">
              <Icon name="check" cls="xs" />
            </span>
          </button>
          {pureSvg && !streaming && sanitizedSvg && onOpenLightbox ? (
            <button
              type="button"
              className="ibtn xs"
              aria-label={t("media.lightbox.zoomIn")}
              data-tip={t("media.lightbox.zoomIn")}
              onClick={() =>
                onOpenLightbox(new Blob([sanitizedSvg], { type: "image/svg+xml;charset=utf-8" }), "graphic.svg")
              }
            >
              <Icon name="fullscreen" cls="xs" />
            </button>
          ) : null}
        </div>
      </div>

      {streaming && streamPct !== null ? (
        <div className="rich-stream-prog" aria-hidden="true">
          <span style={{ width: `${streamPct}%` }} />
        </div>
      ) : null}

      {view === "source" ? (
        <CodeBlock code={code} lang={sourceLang} streaming={streaming} onCopy={onCopy} />
      ) : pureSvg ? (
        streaming && !svgBlobUrl ? (
          <div className="rich-stream-skel" aria-busy="true">
            <div className="genui-skel-bars" aria-hidden="true">
              <span style={{ width: "68%" }} />
              <span style={{ width: "92%" }} />
              <span style={{ width: "54%" }} />
            </div>
          </div>
        ) : !sanitizedSvg || svgError ? (
          <div className="rich-mermaid-err">
            <div className="rich-err-banner">
              <Icon name="info" cls="xs" />
              <span>{t("media.loadFailed")}</span>
            </div>
            <CodeBlock code={code} lang="svg" onCopy={onCopy} />
          </div>
        ) : svgBlobUrl ? (
          <button
            type="button"
            className="rich-svg-stage"
            data-bg={svgBg}
            aria-label={t("media.lightbox.zoomIn")}
            onClick={() => {
              if (!streaming && onOpenLightbox) {
                onOpenLightbox(new Blob([sanitizedSvg], { type: "image/svg+xml;charset=utf-8" }), "graphic.svg");
              }
            }}
          >
            <img
              className="rich-svg-img"
              src={svgBlobUrl}
              alt="SVG"
              draggable={false}
              onError={() => {
                if (!streaming) setSvgError(true);
              }}
            />
          </button>
        ) : (
          <div className="rich-loading" style={{ minHeight: "140px" }}>
            <span className="spin" />
          </div>
        )
      ) : streaming && isReact ? (
        <div className="rich-stream-skel" aria-busy="true">
          <div className="genui-skel-bars" aria-hidden="true">
            <span style={{ width: "68%" }} />
            <span style={{ width: "92%" }} />
            <span style={{ width: "54%" }} />
          </div>
        </div>
      ) : keepHtmlStreamShell && (htmlStreamFrameSource.src || htmlStreamFrameSource.srcDoc) ? (
        <div className="rich-html-stage">
          <iframe
            key="html-stream-shell"
            ref={streamIframeRef}
            className="rich-html-frame"
            title={title}
            /* SECURITY INVARIANT: Strict `script-src 'nonce-...'` CSP inside shell blocks ALL untrusted JS; NEVER allow-same-origin */
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
            src={htmlStreamFrameSource.src}
            srcDoc={htmlStreamFrameSource.srcDoc}
            style={{
              height: `${displayHeight}px`,
              maxHeight: `${DEFAULT_MAX_IFRAME_HEIGHT}px`,
              width: effectiveViewport === "phone" ? "390px" : effectiveViewport === "tablet" ? "820px" : "100%",
            }}
            onLoad={() => {
              setStreamShellReady(true);
              if (latestSnapRef.current) {
                postRamulusThemeToFrame(streamIframeRef.current, streamNonce, latestSnapRef.current);
              }
              flushHtmlStreamPatchNow(true);
            }}
          />
        </div>
      ) : srcDoc && (frameSource.src || frameSource.srcDoc) ? (
        <>
          <div className="rich-html-stage">
            <iframe
              key={isReact ? "react" : scriptsEnabled ? "scripts" : "static"}
              ref={iframeRef}
              className="rich-html-frame"
              title={title}
              /* SECURITY INVARIANT: NEVER grant allow-same-origin to untrusted HTML/React previews */
              sandbox={interactiveFrame ? "allow-scripts allow-forms" : ""}
              referrerPolicy="no-referrer"
              src={frameSource.src}
              srcDoc={frameSource.srcDoc}
              style={{
                height: `${displayHeight}px`,
                maxHeight:
                  heightExpanded || fitVisualization
                    ? `${EXPANDED_MAX_IFRAME_HEIGHT}px`
                    : canExpandHeight
                      ? `${DEFAULT_MAX_IFRAME_HEIGHT}px`
                      : `${DEFAULT_MAX_IFRAME_HEIGHT + HTML_HEIGHT_HYSTERESIS}px`,
                width: effectiveViewport === "phone" ? "390px" : effectiveViewport === "tablet" ? "820px" : "100%",
              }}
              onLoad={() => {
                if (!interactiveFrame) return;
                if (scriptsEnabled && !isReact && latestSnapRef.current) {
                  postRamulusThemeToFrame(iframeRef.current, nonce, latestSnapRef.current);
                }
                try {
                  iframeRef.current?.contentWindow?.postMessage({ __ramulusHtmlMeasure: true, nonce }, "*");
                } catch {
                  // Ignore cross-origin / detached iframe errors
                }
              }}
            />
          </div>
          {canExpandHeight ? (
            <div className="rich-code-foot">
              <button type="button" className="link-btn rich-fold-btn" onClick={() => setHeightExpanded((v) => !v)}>
                {t(heightExpanded ? "rich.html.collapseHeight" : "rich.html.expandHeight")}
              </button>
            </div>
          ) : null}
        </>
      ) : srcDoc || keepHtmlStreamShell ? (
        <div className="rich-loading" style={{ minHeight: `${displayHeight}px` }}>
          <span className="spin" />
        </div>
      ) : null}

      {showIncompleteBar ? (
        <div className="genui-fix-bar is-warn rich-html-incomplete" role="status" data-html-incomplete="true">
          <span className="genui-fix-msg" title={incompleteDetail}>
            <Icon name="info" cls="xs" />
            <span>{t("genui.streamInterrupted")}</span>
          </span>
          <div className="genui-fix-acts">
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => {
                api?.platform.haptics?.selection?.();
                setView(view === "source" ? "preview" : "source");
              }}
            >
              <Icon name="code" cls="xs" />
              <span>{t(view === "source" ? "rich.html.preview" : "rich.html.source")}</span>
            </button>
            <button
              type="button"
              className="btn xs primary"
              onClick={() => {
                const prompt = t("genui.completePrompt", {
                  title,
                  reason: incompleteDetail || t("genui.streamInterrupted"),
                });
                api?.platform.haptics?.impact("light");
                if (onFillComposer) {
                  onFillComposer(prompt);
                  api?.overlays.toast(t("genui.filledComposer"), { kind: "ok" });
                } else if (onCopy) {
                  onCopy(prompt);
                  api?.overlays.toast(t("genui.copied"), { kind: "ok" });
                } else {
                  void copyClientText(prompt);
                  api?.overlays.toast(t("genui.copied"), { kind: "ok" });
                }
              }}
            >
              <Icon name="spark" cls="xs" />
              <span>{t("genui.completeWithAgent")}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
});
