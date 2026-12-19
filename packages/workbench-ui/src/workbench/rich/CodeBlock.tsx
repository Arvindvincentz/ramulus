// Unified Lezer-highlighted fenced code card: language/filename header, wrap toggle,
// >24-line fold, spring CopyButton, and LRU highlighting cache.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import type { StreamingCodeHighlighter } from "../preview/source-highlight.ts";
import { useStreamHidden } from "../use-now.ts";
import { LruCache } from "./lru.ts";

const highlightCache = new LruCache<string, readonly string[]>(
  300,
  4 * 1024 * 1024,
  (key, chunks) => 2 * chunks.reduce((sum, chunk) => sum + chunk.length, key.length),
);
const HIGHLIGHT_CHUNK_LINES = 16;
const STREAM_PARSE_BUDGET_MS = 10;
const FOLD_THRESHOLD_LINES = 24;
const FOLD_VISIBLE_LINES = 18;

const HighlightedCodeInline = memo(function HighlightedCodeInline({ html }: { html: string }) {
  // biome-ignore lint/security/noDangerouslySetInnerHtml: Lezer highlightCodeToChunks escapes all HTML entities
  return <span dangerouslySetInnerHTML={{ __html: html }} />;
});

/**
 * Append-only block chunk: settled chunks keep `tail=""` and identical `html` so React `memo` skips
 * them completely; new chunks append at the end of `<code>` (avoiding costly `insertBefore` recalcs).
 */
const CodeChunk = memo(function CodeChunk({ html, tail }: { html: string; tail: string }) {
  return (
    <div className="rich-code-chunk">
      <HighlightedCodeInline html={html} />
      <span className="rich-code-tail">{tail}</span>
    </div>
  );
});

function parseCodeFenceMeta(langRaw: string): { lang: string; label: string; filename: string | null } {
  const parts = langRaw.trim().split(/\s+/).filter(Boolean);
  const first = parts[0] ?? "";
  let lang = first;
  let filename: string | null = null;
  if (first.includes(":")) {
    const [l, f] = first.split(":", 2);
    lang = l ?? "";
    filename = f || null;
  }
  for (const part of parts.slice(1)) {
    const m = /^(?:title|file|filename)=["']?([^"']+)["']?$/i.exec(part);
    if (m?.[1]) filename = m[1];
  }
  return { lang, label: lang || "text", filename };
}

export const CodeBlock = memo(function CodeBlock({
  code,
  lang: langRaw = "",
  streaming = false,
  foldThreshold = FOLD_THRESHOLD_LINES,
  foldVisible = FOLD_VISIBLE_LINES,
  compact = false,
  onCopy,
}: {
  code: string;
  lang?: string;
  streaming?: boolean;
  foldThreshold?: number | undefined;
  foldVisible?: number | undefined;
  compact?: boolean | undefined;
  onCopy?: ((text: string) => void) | undefined;
}) {
  const t = useT();
  const { lang, label, filename } = useMemo(() => parseCodeFenceMeta(langRaw), [langRaw]);
  const [wrap, setWrap] = useState(false);
  const streamHidden = useStreamHidden(streaming);
  const wasStreamingRef = useRef(streaming);
  if (streaming) wasStreamingRef.current = true;
  // null = follow default: blocks mounted already-settled (>foldThreshold lines) start collapsed;
  // blocks watched streaming stay expanded on settle so finishing a turn never jumps layout.
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { lineCount, foldEnd } = useMemo(() => {
    if (streaming) return { lineCount: 0, foldEnd: code.length };
    let count = 1;
    let end = foldVisible === 0 ? 0 : code.length;
    for (let newline = code.indexOf("\n"); newline >= 0; newline = code.indexOf("\n", newline + 1)) {
      if (count === foldVisible) end = newline;
      count++;
    }
    return { lineCount: count, foldEnd: end };
  }, [code, foldVisible, streaming]);
  const foldable = !streaming && lineCount > foldThreshold;
  const expanded = expandedOverride ?? wasStreamingRef.current;
  const shownCode = foldable && !expanded ? code.slice(0, foldEnd) : code;
  const shownKey = lang && shownCode.length <= 64_000 ? `${lang}\0${shownCode}` : "";
  const [highlighted, setHighlighted] = useState<{ key: string; code: string; chunks: readonly string[] } | null>(
    () => {
      if (streaming || !shownKey) return null;
      const cached = highlightCache.get(shownKey);
      return cached !== undefined ? { key: shownKey, code: shownCode, chunks: cached } : null;
    },
  );
  const mountedRef = useRef(true);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHighlightAtRef = useRef(0);
  const reqSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const streamHighlighterRef = useRef<StreamingCodeHighlighter | null>(null);
  const latestRef = useRef({ lang, shownCode, shownKey, streaming });
  latestRef.current = { lang, shownCode, shownKey, streaming };

  const clearThrottleTimer = useCallback(() => {
    if (throttleTimerRef.current !== null) {
      clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
  }, []);

  const runHighlight = useCallback(() => {
    const target = latestRef.current;
    if (!target.streaming) {
      const cached = highlightCache.get(target.shownKey);
      if (cached !== undefined) {
        streamHighlighterRef.current = null;
        reqSeqRef.current++;
        appliedSeqRef.current = reqSeqRef.current;
        if (mountedRef.current) {
          setHighlighted({ key: target.shownKey, code: target.shownCode, chunks: cached });
        }
        return;
      }
    }

    const seq = ++reqSeqRef.current;
    const snapCode = target.shownCode;
    const snapKey = target.shownKey;
    const snapLang = target.lang;
    const snapStreaming = target.streaming;
    lastHighlightAtRef.current = Date.now();

    const applyChunks = (chunks: string[] | null, budgetedSkip: boolean) => {
      if (!mountedRef.current || seq < appliedSeqRef.current) return;
      const cur = latestRef.current;
      if (snapLang !== cur.lang) return;
      if (snapStreaming && !cur.streaming && snapKey !== cur.shownKey) return;
      appliedSeqRef.current = seq;
      if (chunks !== null) {
        // Never pollute the global 300-entry LRU with partial streaming prefixes.
        if (!snapStreaming && !cur.streaming && snapKey === cur.shownKey) {
          highlightCache.set(snapKey, chunks);
          // Release incremental EditorState once the block has settled.
          streamHighlighterRef.current = null;
        }
        setHighlighted({ key: snapKey, code: snapCode, chunks });
      } else if (!budgetedSkip) {
        // Exceeded syntax-highlight size cap or unsupported grammar: clear stale preview HTML so full plain text shows.
        streamHighlighterRef.current = null;
        setHighlighted(null);
      }
    };

    const existing = streamHighlighterRef.current;
    if (existing && existing.lang === snapLang) {
      const chunks = existing.update(snapCode, {
        full: !snapStreaming,
        timeoutMs: snapStreaming ? STREAM_PARSE_BUDGET_MS : 250,
      });
      applyChunks(chunks, snapStreaming);
      return;
    }

    if (snapStreaming) {
      void import("../preview/source-highlight.ts")
        .then(async ({ loadLanguageByHint, StreamingCodeHighlighter }) => {
          if (!mountedRef.current || seq < appliedSeqRef.current) return;
          const support = await loadLanguageByHint(snapLang);
          if (!mountedRef.current || seq < appliedSeqRef.current) return;
          const cur = latestRef.current;
          if (snapLang !== cur.lang) return;
          if (!support || !cur.shownKey) {
            applyChunks(null, false);
            return;
          }
          const inc = new StreamingCodeHighlighter(snapLang, support, HIGHLIGHT_CHUNK_LINES);
          streamHighlighterRef.current = inc;
          const latestSnapCode = cur.shownCode;
          const latestSnapKey = cur.shownKey;
          const latestSnapStreaming = cur.streaming;
          const chunks = inc.update(latestSnapCode, {
            full: !latestSnapStreaming,
            timeoutMs: latestSnapStreaming ? STREAM_PARSE_BUDGET_MS : 50,
          });
          appliedSeqRef.current = seq;
          if (chunks !== null) {
            if (!latestSnapStreaming) {
              highlightCache.set(latestSnapKey, chunks);
              streamHighlighterRef.current = null;
            }
            setHighlighted({ key: latestSnapKey, code: latestSnapCode, chunks });
          }
        })
        .catch(() => applyChunks(null, false));
      return;
    }

    void import("../preview/source-highlight.ts")
      .then((m) =>
        mountedRef.current && seq >= appliedSeqRef.current
          ? m.highlightCodeToChunks(snapCode, snapLang, HIGHLIGHT_CHUNK_LINES)
          : null,
      )
      .then((chunks) => {
        applyChunks(chunks, false);
      })
      .catch(() => applyChunks(null, false));
  }, []);

  useEffect(() => {
    if (!shownKey || streamHidden) {
      clearThrottleTimer();
      streamHighlighterRef.current = null;
      lastHighlightAtRef.current = 0;
      reqSeqRef.current++;
      appliedSeqRef.current = reqSeqRef.current;
      if (!shownKey) setHighlighted(null);
      return;
    }
    if (!streaming) {
      clearThrottleTimer();
      runHighlight();
      return;
    }
    // Streaming: schedule a single decoupled 250ms throttle timer that survives incoming token re-renders.
    const elapsed = Date.now() - lastHighlightAtRef.current;
    if (elapsed >= 250 && throttleTimerRef.current === null) {
      runHighlight();
    } else if (throttleTimerRef.current === null) {
      throttleTimerRef.current = setTimeout(
        () => {
          throttleTimerRef.current = null;
          if (!mountedRef.current || !latestRef.current.streaming) return;
          runHighlight();
        },
        Math.max(0, 250 - elapsed),
      );
    }
  }, [clearThrottleTimer, runHighlight, shownKey, streamHidden, streaming]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      streamHighlighterRef.current = null;
      if (copyTimer.current) clearTimeout(copyTimer.current);
      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
    };
  }, []);

  const handleCopy = () => {
    if (onCopy) onCopy(code);
    else void copyClientText(code);
    setCopied(true);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => {
      copyTimer.current = null;
      setCopied(false);
    }, 1500);
  };

  const exactHighlight = highlighted !== null && highlighted.key === shownKey;
  const prefixHighlight =
    !exactHighlight &&
    highlighted !== null &&
    (streaming || wasStreamingRef.current) &&
    shownCode.length >= highlighted.code.length &&
    shownCode.startsWith(highlighted.code);
  const activeChunks = exactHighlight || prefixHighlight ? highlighted.chunks : null;
  const unhighlightedTail = prefixHighlight ? shownCode.slice(highlighted.code.length) : "";
  const settledChunks = useMemo(() => {
    if (!activeChunks) return [];
    const elements = [];
    let startLine = 1;
    for (const html of activeChunks.slice(0, -1)) {
      elements.push(<CodeChunk key={`L${startLine}`} html={html} tail="" />);
      startLine += HIGHLIGHT_CHUNK_LINES;
    }
    return elements;
  }, [activeChunks]);
  const lastChunk = activeChunks?.at(-1);

  return (
    <div
      className={`rich-card rich-code${compact ? " is-compact" : ""}`}
      data-wrap={wrap ? "true" : undefined}
      data-folded={foldable && !expanded ? "true" : undefined}
    >
      <div className="rich-card-head">
        <span className="rich-card-lang mono">{filename ?? label}</span>
        {filename && lang ? <span className="rich-card-meta mono">{label}</span> : null}
        <span className="sp" />
        <button
          type="button"
          className={`ibtn xs${wrap ? " is-on" : ""}`}
          aria-pressed={wrap}
          aria-label={t(wrap ? "rich.code.unwrap" : "rich.code.wrap")}
          data-tip={t(wrap ? "rich.code.unwrap" : "rich.code.wrap")}
          onClick={() => setWrap((v) => !v)}
        >
          <Icon name="code" cls="xs" />
        </button>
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
      </div>
      <div className="rich-code-body">
        <pre className="rich-code-pre">
          <code>
            {lastChunk === undefined
              ? shownCode
              : [
                  ...settledChunks,
                  <CodeChunk
                    key={`L${settledChunks.length * HIGHLIGHT_CHUNK_LINES + 1}`}
                    html={lastChunk}
                    tail={unhighlightedTail}
                  />,
                ]}
          </code>
        </pre>
      </div>
      {foldable ? (
        <div className="rich-code-foot">
          <button
            type="button"
            className="link-btn rich-fold-btn"
            onClick={() => setExpandedOverride((v) => !(v ?? wasStreamingRef.current))}
          >
            {expanded ? t("rich.code.collapse") : t("rich.code.expand", { n: lineCount })}
          </button>
        </div>
      ) : null}
    </div>
  );
});
