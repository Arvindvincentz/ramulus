// Lazy-loaded Mermaid diagram renderer synced with all 6 Ramulus palettes (light/dark),
// strict securityLevel, DOMPurify SVG sanitization, concurrency <= 2 queue, LRU cache,
// diagram/source toggle, lightbox zoom, SVG/PNG export and graceful syntax-error fallback.
import DOMPurify from "dompurify";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useResolvedTheme } from "../../model/use-resolved-theme.ts";
import { attemptChunkRecovery } from "../../ui/lazy-chunk.tsx";
import { triggerBlobDownload } from "../preview/Controls.tsx";
import { CodeBlock } from "./CodeBlock.tsx";
import { textRenderCache } from "./lru.ts";
import { ensureSvgStandaloneMarkup } from "./svg-utils.ts";

const svgCache = textRenderCache(60, 4 * 1024 * 1024);
const mermaidHeightCache = new Map<string, number>();
let mermaidModPromise: Promise<typeof import("mermaid")> | null = null;
let renderSeq = 0;

// Serialize Mermaid initialize+render calls because mermaid.initialize mutates global config.
let activeRenders = 0;
const waitQueue: (() => void)[] = [];

async function withMermaidSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeRenders >= 1) {
    await new Promise<void>((resolve) => waitQueue.push(resolve));
  }
  activeRenders++;
  try {
    return await fn();
  } finally {
    activeRenders--;
    waitQueue.shift()?.();
  }
}

async function loadMermaid() {
  if (!mermaidModPromise) {
    mermaidModPromise = import("mermaid").catch((err) => {
      mermaidModPromise = null;
      void attemptChunkRecovery(err, "background");
      throw err;
    });
  }
  const mod = await mermaidModPromise;
  return mod.default;
}

function readThemeVars(): { key: string; dark: boolean; vars: Record<string, string | boolean> } {
  if (typeof document === "undefined") {
    return { key: "default:light", dark: false, vars: { darkMode: false } };
  }
  const root = document.documentElement;
  const appearance = root.dataset.appearance === "dark" ? "dark" : "light";
  const dark = appearance === "dark";
  const palette = root.dataset.theme || "neutral";
  const cs = getComputedStyle(root);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  const surface = v("--surface", dark ? "#18191e" : "#ffffff");
  const raised = v("--raised", dark ? "#22242c" : "#ffffff");
  const text = v("--text", dark ? "#edeff4" : "#18191d");
  const secondary = v("--secondary", dark ? "#9fa5b2" : "#5e626c");
  const textDim = v("--text-dim", dark ? "#868c9a" : "#6c727f");
  const accent = v("--brand-accent", dark ? "#d5dae5" : "#2e3138");
  const inset = v("--inset", dark ? "#101114" : "#eceef2");
  const sidebar = v("--sidebar", dark ? "#131418" : "#f4f5f7");
  const border = v("--border", dark ? "#2a2d36" : "#e2e5ea");
  const nodeFill = dark ? raised : surface;
  const nodeStroke = dark ? textDim : border;
  const fontSans = v("--font-sans", "system-ui, sans-serif");
  const textScale = Number.parseFloat(v("--text-scale", "1")) || 1;
  const mermaidFontSize = `${Math.round(13 * textScale * 10) / 10}px`;
  return {
    key: `${palette}:${appearance}:${fontSans}:${mermaidFontSize}`,
    dark,
    vars: {
      darkMode: dark,
      fontFamily: fontSans,
      fontSize: mermaidFontSize,
      background: "transparent",
      primaryColor: nodeFill,
      primaryTextColor: text,
      primaryBorderColor: accent,
      lineColor: secondary,
      secondaryColor: inset,
      tertiaryColor: sidebar,
      textColor: text,
      nodeTextColor: text,
      mainBkg: nodeFill,
      nodeBorder: nodeStroke,
      clusterBkg: dark ? surface : inset,
      clusterBorder: nodeStroke,
      edgeLabelBackground: nodeFill,
      titleColor: text,
      actorBkg: nodeFill,
      actorBorder: accent,
      actorTextColor: text,
      actorLineColor: secondary,
      signalColor: secondary,
      signalTextColor: text,
      labelBoxBkgColor: inset,
      labelBoxBorderColor: nodeStroke,
      labelTextColor: text,
      noteBkgColor: inset,
      noteBorderColor: nodeStroke,
      noteTextColor: text,
      pieTitleTextColor: text,
      pieLegendTextColor: text,
      pieStrokeColor: surface,
    },
  };
}

function sanitizeSvg(raw: string): string {
  // Mermaid renders pure SVG <text>/<tspan> labels when `htmlLabels: false`, avoiding `<foreignObject>`
  // completely (which DOMPurify strips for mXSS protection and browsers taint on canvas PNG export).
  return DOMPurify.sanitize(raw, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: [
      "script",
      "foreignObject",
      "iframe",
      "object",
      "embed",
      "form",
      "input",
      "button",
      "a",
      "image",
      "feImage",
    ],
    ALLOW_DATA_ATTR: false,
  });
}

/** Warms the lazy Mermaid chunk in the background when a GenUI surface references `ramulus.mermaid`. */
export function prewarmMermaid(): void {
  if (typeof SVGGraphicsElement === "undefined") return;
  void loadMermaid().catch(() => {});
}

/**
 * Renders a Mermaid diagram definition into a theme-synced, DOMPurify-sanitized SVG string.
 * Shared with `InlineGenui` (`window.ramulus.mermaid`) so GenUI cards reuse the Host Workbench's
 * lazy-loaded Mermaid runtime and 6-palette theme variables with zero 5.5 MB iframe duplication.
 */
export async function renderMermaidSvgForGenui(code: string): Promise<string> {
  const trimmed = code.trim();
  if (!trimmed) throw new Error("Mermaid definition is empty");
  if (typeof SVGGraphicsElement === "undefined" || typeof SVGGraphicsElement.prototype.getBBox !== "function") {
    throw new Error("Mermaid SVG rendering requires a browser layout engine");
  }
  const theme = readThemeVars();
  const cacheKey = `genui:${theme.key}\0${trimmed}`;
  const cached = svgCache.get(cacheKey);
  if (cached) return cached;

  return withMermaidSlot(async () => {
    const again = svgCache.get(cacheKey);
    if (again) return again;
    const id = `ram-genui-mmd-${++renderSeq}`;
    try {
      const mermaid = await loadMermaid();
      const freshTheme = readThemeVars();
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "base",
        themeVariables: freshTheme.vars,
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        class: { htmlLabels: false },
        suppressErrorRendering: true,
      });
      const result = await mermaid.render(id, trimmed);
      const clean = sanitizeSvg(result.svg);
      if (!clean.trim()) throw new Error("Empty Mermaid SVG output");
      svgCache.set(cacheKey, clean);
      return clean;
    } catch (err) {
      if (typeof document !== "undefined") {
        document.getElementById(`d${id}`)?.remove();
      }
      throw err;
    }
  });
}

export const InlineMermaid = memo(function InlineMermaid({
  code,
  streaming = false,
  onCopy,
  onOpenLightbox,
}: {
  code: string;
  streaming?: boolean;
  onCopy?: ((text: string) => void) | undefined;
  onOpenLightbox?: ((blob: Blob, name: string) => void) | undefined;
}) {
  const t = useT();
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [view, setView] = useState<"preview" | "source">("preview");
  const resolvedTheme = useResolvedTheme();
  const themeKey = `${resolvedTheme.theme}:${resolvedTheme.appearance}`;
  const cacheKey = `${themeKey}\0${code}`;
  const [svg, setSvg] = useState<string | null>(() => svgCache.get(cacheKey) ?? null);
  const [error, setError] = useState<string | null>(null);
  const stageRef = useRef<HTMLButtonElement>(null);
  const placeholderHeight = useMemo(() => {
    const cachedH = mermaidHeightCache.get(code);
    if (cachedH) return cachedH;
    const lines = code.split(/\r?\n/).length;
    return Math.min(380, Math.max(180, lines * 22));
  }, [code]);

  useEffect(() => {
    if (!svg || !stageRef.current) return;
    const h = Math.round(stageRef.current.getBoundingClientRect().height);
    if (h > 40) {
      if (mermaidHeightCache.size >= 80) {
        const firstKey = mermaidHeightCache.keys().next().value;
        if (firstKey !== undefined) mermaidHeightCache.delete(firstKey);
      }
      mermaidHeightCache.set(code, h);
    }
  }, [code, svg]);

  useEffect(() => {
    if (streaming || !code.trim()) return;
    // Mermaid requires real browser SVG text metrics (SVGGraphicsElement.prototype.getBBox).
    if (typeof SVGGraphicsElement === "undefined" || typeof SVGGraphicsElement.prototype.getBBox !== "function") {
      return;
    }
    const cached = svgCache.get(cacheKey);
    if (cached) {
      setSvg(cached);
      setError(null);
      return;
    }
    let alive = true;
    void withMermaidSlot(async () => {
      if (!alive) return;
      const id = `ram-mmd-${uid}-${++renderSeq}`;
      try {
        const mermaid = await loadMermaid();
        const theme = readThemeVars();
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: "base",
          themeVariables: theme.vars,
          htmlLabels: false,
          flowchart: { htmlLabels: false },
          class: { htmlLabels: false },
          suppressErrorRendering: true,
        });
        const result = await mermaid.render(id, code);
        if (!alive) return;
        const clean = sanitizeSvg(result.svg);
        if (!clean.trim()) throw new Error("Empty Mermaid SVG output");
        svgCache.set(cacheKey, clean);
        setSvg(clean);
        setError(null);
      } catch (err) {
        if (typeof document !== "undefined") {
          document.getElementById(`d${id}`)?.remove();
        }
        if (!alive) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    });
    return () => {
      alive = false;
    };
  }, [cacheKey, code, streaming, uid]);

  const standaloneSvg = useMemo(() => (svg ? ensureSvgStandaloneMarkup(svg) : null), [svg]);

  const exportSvg = () => {
    if (!standaloneSvg) return;
    triggerBlobDownload(new Blob([standaloneSvg], { type: "image/svg+xml;charset=utf-8" }), "diagram.svg");
  };

  const exportPng = async () => {
    if (!standaloneSvg || typeof document === "undefined") return;
    const rasterize = async (svgMarkup: string): Promise<Blob | null> => {
      const svgBlob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(svgBlob);
      try {
        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = reject;
          el.src = url;
        });
        const scale = Math.min(2, window.devicePixelRatio || 2);
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round((img.naturalWidth || 800) * scale));
        canvas.height = Math.max(1, Math.round((img.naturalHeight || 480) * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0);
        return await new Promise<Blob | null>((r) => {
          try {
            canvas.toBlob(r, "image/png");
          } catch {
            r(null);
          }
        });
      } catch {
        return null;
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    const png = await rasterize(standaloneSvg);
    if (png) triggerBlobDownload(png, "diagram.png");
    else exportSvg();
  };

  if (streaming || !code.trim()) {
    return <CodeBlock code={code} lang="mermaid" streaming={streaming} onCopy={onCopy} />;
  }

  return (
    <div className="rich-card rich-mermaid" data-error={error ? "true" : undefined}>
      <div className="rich-card-head">
        <span className="rich-card-lang">Mermaid · {t("rich.mermaid.title")}</span>
        <span className="sp" />
        {!error ? (
          <fieldset className="rich-seg">
            <button
              type="button"
              className={view === "preview" ? "is-active" : undefined}
              onClick={() => setView("preview")}
            >
              {t("rich.mermaid.preview")}
            </button>
            <button
              type="button"
              className={view === "source" ? "is-active" : undefined}
              onClick={() => setView("source")}
            >
              {t("rich.mermaid.source")}
            </button>
          </fieldset>
        ) : null}
        {standaloneSvg && !error && onOpenLightbox ? (
          <button
            type="button"
            className="ibtn xs"
            aria-label={t("media.lightbox.zoomIn")}
            data-tip={t("media.lightbox.zoomIn")}
            onClick={() =>
              onOpenLightbox(new Blob([standaloneSvg], { type: "image/svg+xml;charset=utf-8" }), "diagram.svg")
            }
          >
            <Icon name="fullscreen" cls="xs" />
          </button>
        ) : null}
        {svg && !error ? (
          <>
            <button
              type="button"
              className="ibtn xs"
              aria-label={t("rich.mermaid.exportSvg")}
              data-tip={t("rich.mermaid.exportSvg")}
              onClick={exportSvg}
            >
              <Icon name="importData" cls="xs" />
            </button>
            <button type="button" className="btn xs ghost" onClick={() => void exportPng()}>
              PNG
            </button>
          </>
        ) : null}
      </div>

      {error ? (
        <div className="rich-mermaid-err">
          <div className="rich-err-banner">
            <Icon name="info" cls="xs" />
            <span>{t("rich.mermaid.error")}</span>
          </div>
          <CodeBlock code={code} lang="mermaid" onCopy={onCopy} />
        </div>
      ) : view === "source" ? (
        <CodeBlock code={code} lang="mermaid" onCopy={onCopy} />
      ) : svg ? (
        <button
          ref={stageRef}
          type="button"
          className="rich-mermaid-stage"
          aria-label={t("media.lightbox.zoomIn")}
          onClick={() => {
            if (onOpenLightbox && standaloneSvg) {
              onOpenLightbox(new Blob([standaloneSvg], { type: "image/svg+xml;charset=utf-8" }), "diagram.svg");
            }
          }}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized via DOMPurify SVG profile
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <div
          className="rich-loading"
          aria-busy="true"
          style={{ minHeight: `var(--mermaid-loading-min, ${placeholderHeight}px)` }}
        >
          <span className="spin" />
        </div>
      )}
    </div>
  );
});
