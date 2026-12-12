// Shared Lezer syntax highlighting for both the CodeMirror editor and Markdown fenced code blocks.
import { ensureSyntaxTree, HighlightStyle, LanguageDescription, type LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { classHighlighter, highlightTree, tags } from "@lezer/highlight";
import { LruCache, textRenderCache } from "../rich/lru.ts";
import type { DiffSegment } from "./diff.ts";

export const sourceHighlightStyle = HighlightStyle.define([
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.moduleKeyword,
      tags.definitionKeyword,
      tags.modifier,
      tags.operatorKeyword,
    ],
    color: "var(--source-keyword)",
  },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.inserted], color: "var(--source-string)" },
  {
    tag: [tags.number, tags.integer, tags.float, tags.atom, tags.bool, tags.null, tags.constant(tags.variableName)],
    color: "var(--source-literal)",
  },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName, tags.macroName], color: "var(--source-type)" },
  {
    tag: [
      tags.propertyName,
      tags.attributeName,
      tags.labelName,
      tags.function(tags.variableName),
      tags.definition(tags.function(tags.variableName)),
      tags.function(tags.propertyName),
    ],
    color: "var(--source-property)",
  },
  { tag: [tags.variableName, tags.definition(tags.variableName)], color: "var(--text)" },
  {
    tag: [tags.operator, tags.compareOperator, tags.logicOperator, tags.arithmeticOperator, tags.punctuation],
    color: "var(--source-operator)",
  },
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment, tags.meta],
    color: "var(--source-comment)",
    fontStyle: "italic",
  },
  { tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3], color: "var(--source-type)", fontWeight: "600" },
  { tag: tags.strong, fontWeight: "600" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: [tags.link, tags.url], color: "var(--link)", textDecoration: "underline" },
  { tag: tags.deleted, color: "var(--status-error)" },
  { tag: tags.invalid, color: "var(--status-error)", textDecoration: "underline wavy" },
]);

const LANG_ALIASES: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  shell: "shell",
  yml: "yaml",
  md: "markdown",
  mdx: "markdown",
  jsonc: "json",
  json5: "json",
  htm: "html",
  svg: "xml",
  cs: "csharp",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  dockerfile: "dockerfile",
};

const blockHtmlCache = textRenderCache(240, 4 * 1024 * 1024);
const lineHtmlCache = textRenderCache(2400, 1024 * 1024);
type TokenSpan = { from: number; to: number; cls: string };
// Include the UTF-16 key and allow 64 bytes per token object and its array slot.
const lineTokensCache = new LruCache<string, TokenSpan[]>(
  2400,
  2 * 1024 * 1024,
  (key, spans) => 2 * key.length + 64 * spans.length,
);

export function matchLanguageForPath(path: string): LanguageDescription | null {
  const filename = path.split("/").at(-1) ?? path;
  const direct = LanguageDescription.matchFilename(languages, filename);
  if (direct) return direct;
  const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  const alias = ext && Object.hasOwn(LANG_ALIASES, ext) ? LANG_ALIASES[ext] : undefined;
  return alias ? LanguageDescription.matchLanguageName(languages, alias, true) : null;
}

export function detectLanguageLabel(path: string): string {
  const match = matchLanguageForPath(path);
  if (match) return match.name;
  const filename = path.split("/").at(-1)?.toLowerCase() ?? "";
  if (filename === "dockerfile") return "Dockerfile";
  if (filename === "makefile") return "Makefile";
  const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  if (ext === "svg") return "SVG";
  if (ext === "csv") return "CSV";
  if (ext === "tsv") return "TSV";
  if (ext === "env") return "Env";
  if (ext === "toml") return "TOML";
  if (ext === "ini" || ext === "cfg") return "INI";
  return ext ? ext.toUpperCase() : "Plain Text";
}

function languageForHint(hint: string): LanguageDescription | null {
  const raw = hint.trim().toLowerCase();
  const key = Object.hasOwn(LANG_ALIASES, raw) ? LANG_ALIASES[raw] : raw;
  return key ? LanguageDescription.matchLanguageName(languages, key, true) : null;
}

function languageForPathOrHint(pathOrHint: string): LanguageDescription | null {
  return matchLanguageForPath(pathOrHint) ?? languageForHint(pathOrHint.split(".").at(-1) ?? "");
}

export function getLoadedLanguageForPath(pathOrHint: string): LanguageSupport | null {
  return languageForPathOrHint(pathOrHint)?.support ?? null;
}

export function loadLanguageByHint(hint: string): Promise<LanguageSupport | null> {
  return (
    languageForHint(hint)
      ?.load()
      .catch(() => null) ?? Promise.resolve(null)
  );
}

export function loadLanguageForPath(pathOrHint: string): Promise<LanguageSupport | null> {
  return (
    languageForPathOrHint(pathOrHint)
      ?.load()
      .catch(() => null) ?? Promise.resolve(null)
  );
}

const COMMON_PREWARM_LANGUAGES = ["typescript", "tsx", "json", "markdown", "css", "python"] as const;
let commonPrewarmScheduled = false;

/**
 * Idempotently pre-loads common syntax grammars (TypeScript/TSX, JSON, Markdown, CSS, Python)
 * during browser idle time after app boot so opening common files renders highlighted on Frame 0.
 */
export function prewarmCommonLanguages(): void {
  if (commonPrewarmScheduled || typeof window === "undefined") return;
  commonPrewarmScheduled = true;

  // A grammar import can finish after its window has closed or been replaced.
  const owner = window;
  const isActive = () => globalThis.window === owner && !owner.closed;
  const queue = [...COMMON_PREWARM_LANGUAGES];
  const schedule = (fn: () => void) => {
    if (!isActive()) return;
    if (typeof owner.requestIdleCallback === "function") {
      owner.requestIdleCallback(fn, { timeout: 4000 });
    } else {
      owner.setTimeout(fn, 1200);
    }
  };

  const step = () => {
    if (!isActive()) return;
    const next = queue.shift();
    if (!next) return;
    const desc = languageForHint(next);
    const loadPromise = desc && !desc.support ? desc.load().catch(() => null) : Promise.resolve(null);
    void loadPromise.finally(() => {
      if (queue.length > 0) schedule(step);
    });
  };

  schedule(step);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

interface ChunkEmitState {
  lineInChunk: number;
  lineHasContent: boolean;
  linesPerChunk: number;
  lastChunkOffset: number;
}

function appendHighlightedSegment(
  chunks: string[],
  state: ChunkEmitState,
  raw: string,
  baseOffset: number,
  classes: string,
): void {
  let cursor = 0;
  while (cursor < raw.length) {
    const nl = raw.indexOf("\n", cursor);
    if (nl === -1) {
      const part = raw.slice(cursor);
      if (part.length > 0) {
        const escaped = escapeHtml(part);
        chunks[chunks.length - 1] += classes ? `<span class="${classes}">${escaped}</span>` : escaped;
        state.lineHasContent = true;
      }
      return;
    }
    const linePart = raw.slice(cursor, nl);
    if (linePart.length > 0) {
      const escaped = escapeHtml(linePart);
      chunks[chunks.length - 1] += classes ? `<span class="${classes}">${escaped}</span>` : escaped;
      state.lineHasContent = true;
    }
    if (state.lineInChunk + 1 < state.linesPerChunk) {
      chunks[chunks.length - 1] += "\n";
      state.lineInChunk += 1;
      state.lineHasContent = false;
    } else {
      // Block boundary creates the newline visually; preserve empty trailing lines with `<br>`.
      if (!state.lineHasContent) chunks[chunks.length - 1] += "<br>";
      chunks.push("");
      state.lineInChunk = 0;
      state.lineHasContent = false;
      state.lastChunkOffset = baseOffset + nl + 1;
    }
    cursor = nl + 1;
  }
}

function highlightRangeToChunks(
  tree: Parameters<typeof highlightTree>[0],
  code: string,
  from: number,
  to: number,
  linesPerChunk: number,
): { chunks: string[]; lastChunkOffset: number } {
  const chunks: string[] = [""];
  const state: ChunkEmitState = {
    lineInChunk: 0,
    lineHasContent: false,
    linesPerChunk: Math.max(1, linesPerChunk),
    lastChunkOffset: from,
  };
  let pos = from;
  highlightTree(
    tree,
    classHighlighter,
    (tokenFrom, tokenTo, classes) => {
      const start = Math.max(from, tokenFrom);
      const end = Math.min(to, tokenTo);
      if (end <= start) return;
      if (start > pos) appendHighlightedSegment(chunks, state, code.slice(pos, start), pos, "");
      appendHighlightedSegment(chunks, state, code.slice(start, end), start, classes);
      pos = end;
    },
    from,
    to,
  );
  if (pos < to) appendHighlightedSegment(chunks, state, code.slice(pos, to), pos, "");
  return { chunks, lastChunkOffset: state.lastChunkOffset };
}

/**
 * Incremental Lezer syntax highlighter for streaming fenced code blocks.
 * Reuses CodeMirror's incremental `EditorState` syntax tree across append-only updates and only
 * re-renders HTML for the active trailing chunk (from `lastChunkOffset` onward), keeping per-tick
 * main-thread work O(1) instead of re-parsing and re-highlighting the entire block from line 0.
 */
export class StreamingCodeHighlighter {
  readonly lang: string;
  private readonly support: LanguageSupport;
  private readonly linesPerChunk: number;
  private state: EditorState;
  private code = "";
  private chunks: string[] = [""];
  private lastChunkOffset = 0;

  constructor(lang: string, support: LanguageSupport, linesPerChunk = 16) {
    this.lang = lang;
    this.support = support;
    this.linesPerChunk = Math.max(1, linesPerChunk);
    this.state = EditorState.create({ doc: "", extensions: [support] });
  }

  /**
   * Advances syntax highlighting to `nextCode`.
   * - Returns `null` when `nextCode` exceeds the size cap or the incremental parse budget (`timeoutMs`)
   *   is exceeded (so callers can keep the previous highlight steady instead of stalling a frame).
   * - Pass `full: true` on settle to re-emit all chunks from the existing tree in case a multi-line
   *   construct closed retroactively across a chunk boundary.
   */
  update(nextCode: string, opts?: { full?: boolean; timeoutMs?: number }): string[] | null {
    if (nextCode.length > 64_000) return null;
    const isAppend = nextCode.length >= this.code.length && nextCode.startsWith(this.code);
    if (isAppend) {
      if (nextCode.length > this.code.length) {
        const delta = nextCode.slice(this.code.length);
        this.state = this.state.update({ changes: { from: this.code.length, insert: delta } }).state;
        this.code = nextCode;
      }
    } else {
      this.state = EditorState.create({ doc: nextCode, extensions: [this.support] });
      this.code = nextCode;
      this.chunks = [""];
      this.lastChunkOffset = 0;
    }

    const tree = ensureSyntaxTree(this.state, this.code.length, opts?.timeoutMs ?? 12);
    if (!tree) return null;

    if (opts?.full || !isAppend) {
      const res = highlightRangeToChunks(tree, this.code, 0, this.code.length, this.linesPerChunk);
      this.chunks = res.chunks;
      this.lastChunkOffset = res.lastChunkOffset;
      return this.chunks.slice();
    }

    const prefix = this.chunks.slice(0, -1);
    const tail = highlightRangeToChunks(tree, this.code, this.lastChunkOffset, this.code.length, this.linesPerChunk);
    this.chunks = [...prefix, ...tail.chunks];
    this.lastChunkOffset = tail.lastChunkOffset;
    return this.chunks;
  }
}

/**
 * Highlights a fenced code block into line-bounded HTML block chunks (`linesPerChunk` lines per chunk).
 * Each chunk renders in its own `display: block; contain: layout style` container so streaming updates
 * never re-shape or re-style settled lines above the active tail.
 */
export async function highlightCodeToChunks(
  code: string,
  langHint: string,
  linesPerChunk = 16,
): Promise<string[] | null> {
  if (!langHint.trim() || code.length > 64_000) return null;
  const support = await loadLanguageByHint(langHint);
  if (!support) return null;
  const tree = support.language.parser.parse(code);
  return highlightRangeToChunks(tree, code, 0, code.length, linesPerChunk).chunks;
}

/**
 * Synchronously highlights a fenced code block when the result is LRU-cached or its grammar is already loaded,
 * eliminating raw-to-highlighted flash during Markdown Split live edits and task toggles.
 */
export function highlightCodeToHtmlSync(code: string, langHint: string): string | null {
  if (code.length > 64_000) return null;
  const description = languageForHint(langHint);
  if (!description) return null;
  const cacheKey = `${description.name}\0${code}`;
  const cached = blockHtmlCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const support = description.support;
  if (!support) return null;
  const tree = support.language.parser.parse(code);
  let out = "";
  let pos = 0;
  highlightTree(tree, classHighlighter, (from, to, classes) => {
    if (from > pos) out += escapeHtml(code.slice(pos, from));
    const slice = escapeHtml(code.slice(from, to));
    out += classes ? `<span class="${classes}">${slice}</span>` : slice;
    pos = to;
  });
  if (pos < code.length) out += escapeHtml(code.slice(pos));
  blockHtmlCache.set(cacheKey, out);
  return out;
}

/**
 * Highlights a fenced code block using Lezer into sanitized `<span class="tok-...">` markup.
 * Uses a bounded LRU cache so revisiting or split-editing unchanged blocks costs O(1).
 * Returns `null` when no grammar is matched or the snippet is very large.
 */
export async function highlightCodeToHtml(code: string, langHint: string): Promise<string | null> {
  if (code.length > 64_000) return null;
  const description = languageForHint(langHint);
  if (!description) return null;
  const support = description.support ?? (await description.load().catch(() => null));
  if (!support) return null;
  const cacheKey = `${description.name}\0${code}`;
  const cached = blockHtmlCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const tree = support.language.parser.parse(code);
  let out = "";
  let pos = 0;
  highlightTree(tree, classHighlighter, (from, to, classes) => {
    if (from > pos) out += escapeHtml(code.slice(pos, from));
    const slice = escapeHtml(code.slice(from, to));
    out += classes ? `<span class="${classes}">${slice}</span>` : slice;
    pos = to;
  });
  if (pos < code.length) out += escapeHtml(code.slice(pos));
  blockHtmlCache.set(cacheKey, out);
  return out;
}

/**
 * Synchronously highlights a single code line with an already-loaded `LanguageSupport` + LRU cache.
 * Optionally overlays intra-line word-diff `<mark class="diff-inline-mark">` ranges cleanly
 * without splitting or corrupting HTML tags.
 */
export function highlightDiffLineHtml(
  line: string,
  langKey: string,
  support: LanguageSupport | null,
  segments?: readonly DiffSegment[] | undefined,
): string {
  if (!line) return " ";
  if (!support || line.length > 900) {
    if (!segments) return escapeHtml(line);
    let out = "";
    for (const seg of segments) {
      const esc = escapeHtml(seg.text);
      out += seg.changed ? `<mark class="diff-inline-mark">${esc}</mark>` : esc;
    }
    return out || " ";
  }

  const cacheKey = `${langKey}\0${line}`;
  // Fast path: plain line without inline word-diff segments uses LRU cache directly.
  if (!segments) {
    const hit = lineHtmlCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const tree = support.language.parser.parse(line);
    let out = "";
    let pos = 0;
    highlightTree(tree, classHighlighter, (from, to, classes) => {
      if (from > pos) out += escapeHtml(line.slice(pos, from));
      const slice = escapeHtml(line.slice(from, to));
      out += classes ? `<span class="${classes}">${slice}</span>` : slice;
      pos = to;
    });
    if (pos < line.length) out += escapeHtml(line.slice(pos));
    const res = out || " ";
    lineHtmlCache.set(cacheKey, res);
    return res;
  }

  // Merge Lezer token spans with diff segment spans by splitting at their combined boundaries.
  // Reuse cached per-line Lezer token spans so modified diff lines never re-parse during virtual scroll.
  let tokenSpans = lineTokensCache.get(cacheKey);
  if (!tokenSpans) {
    const spans: TokenSpan[] = [];
    const tree = support.language.parser.parse(line);
    highlightTree(tree, classHighlighter, (from, to, classes) => {
      if (to > from && classes) spans.push({ from, to, cls: classes });
    });
    tokenSpans = spans;
    lineTokensCache.set(cacheKey, spans);
  }

  let out = "";
  let segStart = 0;
  let tokIdx = 0;
  for (const seg of segments) {
    const segEnd = segStart + seg.text.length;
    if (segEnd <= segStart) continue;
    if (seg.changed) out += '<mark class="diff-inline-mark">';
    while (tokIdx < tokenSpans.length && (tokenSpans[tokIdx]?.to ?? 0) <= segStart) tokIdx++;
    let cursor = segStart;
    let t = tokIdx;
    while (t < tokenSpans.length) {
      const tok = tokenSpans[t];
      if (!tok || tok.from >= segEnd) break;
      const start = Math.max(cursor, tok.from);
      const end = Math.min(segEnd, tok.to);
      if (start > cursor) out += escapeHtml(line.slice(cursor, start));
      if (end > start) out += `<span class="${tok.cls}">${escapeHtml(line.slice(start, end))}</span>`;
      cursor = end;
      if (tok.to <= segEnd) t++;
      else break;
    }
    if (cursor < segEnd) out += escapeHtml(line.slice(cursor, segEnd));
    if (seg.changed) out += "</mark>";
    segStart = segEnd;
  }
  return out || " ";
}

/**
 * Highlights individual code lines (e.g. inline diffs) safely with per-line Lezer spans
 * so tokens never bleed across add/del/context rows.
 */
export async function highlightLinesToHtml(lines: readonly string[], pathOrHint: string): Promise<string[] | null> {
  const hint = matchLanguageForPath(pathOrHint)?.name ?? pathOrHint.split(".").pop() ?? "";
  if (!hint.trim() || lines.length === 0 || lines.length > 200) return null;
  const support = await loadLanguageByHint(hint);
  if (!support) return null;
  return lines.map((line) => {
    if (!line || line.length > 1000) return escapeHtml(line);
    const tree = support.language.parser.parse(line);
    let out = "";
    let pos = 0;
    highlightTree(tree, classHighlighter, (from, to, classes) => {
      if (from > pos) out += escapeHtml(line.slice(pos, from));
      const slice = escapeHtml(line.slice(from, to));
      out += classes ? `<span class="${classes}">${slice}</span>` : slice;
      pos = to;
    });
    if (pos < line.length) out += escapeHtml(line.slice(pos));
    return out;
  });
}
