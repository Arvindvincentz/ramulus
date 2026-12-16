// Pure Markdown analysis, ProseMirror live-decoration builder, syntax-aware trigger guard,
// HTML-to-Markdown smart paste, intelligent long-paste classifier, safe prompt snippet serializer,
// and lossless text+tokens ProseMirror document hydration for ComposerEditor.
import type { Mention } from "@ramulus/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Decoration } from "@tiptap/pm/view";
import { formatSnippetForPrompt, type LongPasteClassification, safeCodeFence } from "./composer-snippet.ts";

export { formatSnippetForPrompt, type LongPasteClassification, safeCodeFence };

import { fileMentionToken, unscopeHostId } from "./mentions.ts";

const MAX_DECORATED_DOC_CHARS = 48_000;
const LONG_CODE_PASTE_LINES = 25;
const LONG_CODE_PASTE_CHARS = 1800;
const HUGE_PASTE_LINES = 80;
const HUGE_PASTE_CHARS = 6000;

interface CodeRange {
  from: number;
  to: number;
}

export interface ComposerDocAnalysis {
  decorations: Decoration[];
  /** Paragraph indices (0-based) that belong to a fenced code block (open, body, or close). */
  codeFenceBlocks: Set<number>;
  /** Inline code `[from, to]` ranges in ProseMirror doc coordinates. */
  inlineCodeRanges: CodeRange[];
  /** Compact signature of active syntax-touching spans for O(1) selection-move short-circuiting. */
  activeSyntaxKey: string;
}

type BlockPrefixCache =
  | { kind: "heading"; level: number; hLead: number; markerEnd: number }
  | { kind: "quote"; markerEnd: number }
  | { kind: "hr" }
  | { kind: "list"; hangEm: number; mFrom: number; mTo: number }
  | null;

interface RelCodeRange {
  from: number;
  to: number;
  closed: boolean;
  ticks: number;
}

interface RelInlineSpan {
  kind: "static" | "syntax" | "code-start" | "code-end";
  from: number;
  to: number;
  cls: string;
  spanFrom: number;
  spanTo: number;
}

interface ParsedParagraphCache {
  rawLine: string;
  leadOffset: number;
  fenceOpen: { char: "`" | "~"; len: number; langOffset: number; langLen: number } | null;
  fenceCloseTick: number;
  fenceCloseTilde: number;
  blockPrefix: BlockPrefixCache;
  inlineCodeRel: RelCodeRange[];
  inlineSpansRel: RelInlineSpan[];
}

const paragraphParseCache = new WeakMap<PMNode, ParsedParagraphCache>();

function parseParagraphCached(block: PMNode): ParsedParagraphCache {
  const hit = paragraphParseCache.get(block);
  if (hit) return hit;

  const rawLine = block.textBetween(0, block.content.size, "\0", "\0");
  const trimmed = rawLine.replace(/^[ \t]{0,3}/, "");
  const leadOffset = rawLine.length - trimmed.length;

  let fenceCloseTick = 0;
  let fenceCloseTilde = 0;
  const closeTickMatch = /^(`{3,})[ \t]*$/.exec(trimmed);
  if (closeTickMatch?.[1]) fenceCloseTick = closeTickMatch[1].length;
  const closeTildeMatch = /^(~{3,})[ \t]*$/.exec(trimmed);
  if (closeTildeMatch?.[1]) fenceCloseTilde = closeTildeMatch[1].length;

  let fenceOpen: ParsedParagraphCache["fenceOpen"] = null;
  const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
  if (openMatch?.[1]) {
    const ch = openMatch[1][0] as "`" | "~";
    const info = openMatch[2] ?? "";
    if (ch === "~" || !info.includes("`")) {
      const langTrim = info.trim();
      const langOffset = langTrim ? rawLine.indexOf(langTrim, leadOffset + openMatch[1].length) : -1;
      fenceOpen = {
        char: ch,
        len: openMatch[1].length,
        langOffset,
        langLen: langTrim.length,
      };
    }
  }

  let blockPrefix: BlockPrefixCache = null;
  const firstChild = block.firstChild;
  if (firstChild?.isText && firstChild.text) {
    const firstText = firstChild.text;
    const headingMatch = /^([ \t]{0,3})(#{1,6})([ \t]+)/.exec(firstText);
    if (headingMatch?.[2] && headingMatch[3]) {
      const level = Math.min(4, headingMatch[2].length);
      const hLead = headingMatch[1]?.length ?? 0;
      const markerEnd = hLead + headingMatch[2].length + headingMatch[3].length;
      blockPrefix = { kind: "heading", level, hLead, markerEnd };
    } else {
      const quoteMatch = /^([ \t]{0,3}>+(?:[ \t]+|$))/.exec(firstText);
      if (quoteMatch?.[1]) {
        blockPrefix = { kind: "quote", markerEnd: quoteMatch[1].length };
      } else if (/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/.test(rawLine) && !rawLine.includes("\0")) {
        blockPrefix = { kind: "hr" };
      } else {
        const listMatch = /^([ \t]*)([-*+]|\d{1,3}[.)])([ \t]+)(\[[ xX]\][ \t]+)?/.exec(firstText);
        if (listMatch?.[2] && listMatch[3]) {
          const leading = listMatch[1] ?? "";
          const marker = listMatch[2];
          const sp = listMatch[3];
          const checkbox = listMatch[4] ?? "";
          const hangEm = estimateListHangEm(leading, marker, sp, checkbox);
          const mFrom = leading.length;
          const mTo = mFrom + marker.length + (checkbox ? sp.length + checkbox.trimEnd().length : 0);
          blockPrefix = { kind: "list", hangEm, mFrom, mTo };
        }
      }
    }
  }

  const inlineCodeRel: RelCodeRange[] = [];
  const inlineSpansRel: RelInlineSpan[] = [];

  block.forEach((child, childOffset) => {
    if (!child.isText || !child.text) return;
    const text = child.text;
    const localCodeRanges: CodeRange[] = [];

    // Inline code spans (`...` / ``...``)
    if (text.includes("`")) {
      let i = 0;
      while (i < text.length) {
        if (text[i] !== "`") {
          i++;
          continue;
        }
        let ticks = 0;
        while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
        const closer = "`".repeat(ticks);
        let closeIdx = -1;
        let scan = i + ticks;
        while (scan < text.length) {
          const hit = text.indexOf(closer, scan);
          if (hit < 0) break;
          const beforeTick = hit > 0 && text[hit - 1] === "`";
          const afterTick = text[hit + ticks] === "`";
          if (!beforeTick && !afterTick) {
            closeIdx = hit;
            break;
          }
          scan = hit + 1;
        }
        if (closeIdx > i + ticks) {
          const spanFrom = childOffset + i;
          const spanTo = childOffset + closeIdx + ticks;
          localCodeRanges.push({ from: spanFrom, to: spanTo });
          inlineCodeRel.push({ from: spanFrom, to: spanTo, closed: true, ticks });
          inlineSpansRel.push(
            { kind: "code-start", from: spanFrom, to: spanFrom + ticks, cls: "", spanFrom, spanTo },
            { kind: "static", from: spanFrom + ticks, to: spanTo - ticks, cls: "cm-code", spanFrom, spanTo },
            { kind: "code-end", from: spanTo - ticks, to: spanTo, cls: "", spanFrom, spanTo },
          );
          i = closeIdx + ticks;
        } else {
          inlineCodeRel.push({ from: childOffset + i, to: childOffset + text.length, closed: false, ticks });
          i += ticks;
        }
      }
    }

    // Markdown links [label](url)
    const linkRanges: CodeRange[] = [];
    if (text.includes("[") && text.includes("](")) {
      for (const m of text.matchAll(/\[([^\]\n]+)\]\(([^)\s\n]+)\)/g)) {
        const idx = m.index ?? 0;
        const spanFrom = childOffset + idx;
        const spanTo = spanFrom + m[0].length;
        if (overlapsRange(spanFrom, spanTo, localCodeRanges)) continue;
        linkRanges.push({ from: spanFrom, to: spanTo });
        const labelLen = m[1]?.length ?? 0;
        const labelFrom = spanFrom + 1;
        const labelTo = labelFrom + labelLen;
        const urlFrom = labelTo + 2;
        const urlTo = spanTo - 1;
        inlineSpansRel.push(
          { kind: "syntax", from: spanFrom, to: labelFrom, cls: "", spanFrom, spanTo },
          { kind: "static", from: labelFrom, to: labelTo, cls: "cm-link-label", spanFrom, spanTo },
          { kind: "syntax", from: labelTo, to: urlFrom, cls: "", spanFrom, spanTo },
          { kind: "static", from: urlFrom, to: urlTo, cls: "cm-link-url", spanFrom, spanTo },
          { kind: "syntax", from: urlTo, to: spanTo, cls: "", spanFrom, spanTo },
        );
      }
    }

    const skipRanges = linkRanges.length ? [...localCodeRanges, ...linkRanges] : localCodeRanges;

    // Bold (**...**)
    if (text.includes("**")) {
      for (const m of text.matchAll(/\*\*([^*\n]+?)\*\*/g)) {
        const idx = m.index ?? 0;
        const spanFrom = childOffset + idx;
        const spanTo = spanFrom + m[0].length;
        if (overlapsRange(spanFrom, spanTo, skipRanges)) continue;
        inlineSpansRel.push(
          { kind: "syntax", from: spanFrom, to: spanFrom + 2, cls: "", spanFrom, spanTo },
          { kind: "static", from: spanFrom + 2, to: spanTo - 2, cls: "cm-bold", spanFrom, spanTo },
          { kind: "syntax", from: spanTo - 2, to: spanTo, cls: "", spanFrom, spanTo },
        );
      }
    }

    // Strikethrough (~~...~~)
    if (text.includes("~~")) {
      for (const m of text.matchAll(/~~([^~\n]+?)~~/g)) {
        const idx = m.index ?? 0;
        const spanFrom = childOffset + idx;
        const spanTo = spanFrom + m[0].length;
        if (overlapsRange(spanFrom, spanTo, skipRanges)) continue;
        inlineSpansRel.push(
          { kind: "syntax", from: spanFrom, to: spanFrom + 2, cls: "", spanFrom, spanTo },
          { kind: "static", from: spanFrom + 2, to: spanTo - 2, cls: "cm-strike", spanFrom, spanTo },
          { kind: "syntax", from: spanTo - 2, to: spanTo, cls: "", spanFrom, spanTo },
        );
      }
    }

    // Italic (*...*)
    if (text.includes("*")) {
      for (const m of text.matchAll(/(^|[^*])\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*(?!\*)/g)) {
        const idx = (m.index ?? 0) + (m[1]?.length ?? 0);
        const inner = m[2] ?? "";
        if (!inner) continue;
        const spanFrom = childOffset + idx;
        const spanTo = spanFrom + inner.length + 2;
        if (overlapsRange(spanFrom, spanTo, skipRanges)) continue;
        inlineSpansRel.push(
          { kind: "syntax", from: spanFrom, to: spanFrom + 1, cls: "", spanFrom, spanTo },
          { kind: "static", from: spanFrom + 1, to: spanTo - 1, cls: "cm-italic", spanFrom, spanTo },
          { kind: "syntax", from: spanTo - 1, to: spanTo, cls: "", spanFrom, spanTo },
        );
      }
    }

    // Bare http(s) URLs
    if (text.includes("http://") || text.includes("https://")) {
      for (const m of text.matchAll(/https?:\/\/[^\s<>)\]]+/g)) {
        const idx = m.index ?? 0;
        const spanFrom = childOffset + idx;
        const spanTo = spanFrom + m[0].length;
        if (overlapsRange(spanFrom, spanTo, skipRanges)) continue;
        inlineSpansRel.push({ kind: "static", from: spanFrom, to: spanTo, cls: "cm-url", spanFrom, spanTo });
      }
    }
  });

  const parsed: ParsedParagraphCache = {
    rawLine,
    leadOffset,
    fenceOpen,
    fenceCloseTick,
    fenceCloseTilde,
    blockPrefix,
    inlineCodeRel,
    inlineSpansRel,
  };
  paragraphParseCache.set(block, parsed);
  return parsed;
}

function estimateListHangEm(leading: string, marker: string, spaceAfter: string, checkbox: string): number {
  let em = 0;
  for (const ch of leading) {
    em += ch === "\t" ? 1.15 : 0.28;
  }
  for (const ch of marker) {
    if (ch >= "0" && ch <= "9") em += 0.56;
    else if (ch === "." || ch === ")") em += 0.28;
    else em += 0.44;
  }
  for (const ch of spaceAfter) {
    em += ch === "\t" ? 1.15 : 0.28;
  }
  if (checkbox) {
    em += 1.38;
  }
  return Math.min(8.5, Math.max(0.75, Math.round(em * 100) / 100));
}

function overlapsRange(from: number, to: number, ranges: readonly CodeRange[]): boolean {
  for (const r of ranges) {
    if (from < r.to && to > r.from) return true;
  }
  return false;
}

function isSelectionTouching(selFrom: number, selTo: number, from: number, to: number, composing: boolean): boolean {
  if (composing) return false;
  return selFrom <= to && selTo >= from;
}

/**
 * Computes a lightweight active-syntax signature for the given selection without allocating
 * any ProseMirror `Decoration` objects. Used by the stateful ProseMirror plugin to short-circuit
 * pure cursor moves when no syntax delimiter enters or leaves focus.
 */
export function computeActiveSyntaxKey(doc: PMNode, selFrom: number, selTo: number, composing: boolean): string {
  if (composing || doc.content.size > MAX_DECORATED_DOC_CHARS) return "";
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let key = "";

  doc.forEach((block, blockPos) => {
    if (block.type.name !== "paragraph") return;
    const textStart = blockPos + 1;
    const blockEnd = blockPos + block.nodeSize;
    const parsed = parseParagraphCached(block);

    if (fenceChar) {
      const closeLen = fenceChar === "`" ? parsed.fenceCloseTick : parsed.fenceCloseTilde;
      if (closeLen >= fenceLen) {
        if (selFrom <= blockEnd && selTo >= blockPos) {
          const sFrom = textStart + parsed.leadOffset;
          const sTo = textStart + parsed.rawLine.length;
          if (selFrom <= sTo && selTo >= sFrom) key += `c:${sFrom}-${sTo}|`;
        }
        fenceChar = null;
        fenceLen = 0;
      }
      return;
    }

    if (parsed.fenceOpen) {
      fenceChar = parsed.fenceOpen.char;
      fenceLen = parsed.fenceOpen.len;
      if (selFrom <= blockEnd && selTo >= blockPos) {
        const sFrom = textStart + parsed.leadOffset;
        const sTo = textStart + parsed.rawLine.length;
        if (selFrom <= sTo && selTo >= sFrom) key += `o:${sFrom}-${sTo}|`;
      }
      return;
    }

    // Fast skip: if selection does not intersect this paragraph at all, no span inside it can be active!
    if (selTo < blockPos || selFrom > blockEnd) return;

    const bp = parsed.blockPrefix;
    if (bp?.kind === "heading") {
      const sFrom = textStart + bp.hLead;
      const sTo = textStart + bp.markerEnd;
      if (selFrom <= sTo && selTo >= sFrom) key += `h:${sFrom}-${sTo}|`;
    } else if (bp?.kind === "quote") {
      const sFrom = textStart;
      const sTo = textStart + bp.markerEnd;
      if (selFrom <= sTo && selTo >= sFrom) key += `q:${sFrom}-${sTo}|`;
    }

    for (const sp of parsed.inlineSpansRel) {
      if (sp.kind === "static") continue;
      const absSpanFrom = textStart + sp.spanFrom;
      const absSpanTo = textStart + sp.spanTo;
      if (selFrom <= absSpanTo && selTo >= absSpanFrom) {
        key += `i:${absSpanFrom}-${absSpanTo}|`;
      }
    }
  });

  return key;
}

/**
 * Scans a ProseMirror document (reusing per-paragraph `WeakMap` parse caches for O(1) incremental
 * keystroke work) and builds live Markdown visual decorations while keeping the underlying text
 * 100% lossless and untouched.
 */
export function analyzeComposerDoc(
  doc: PMNode,
  selFrom: number,
  selTo: number,
  composing: boolean,
  emitDecorations = true,
): ComposerDocAnalysis {
  const decorations: Decoration[] = [];
  const codeFenceBlocks = new Set<number>();
  const inlineCodeRanges: CodeRange[] = [];
  let activeSyntaxKey = "";

  if (doc.content.size > MAX_DECORATED_DOC_CHARS) {
    return { decorations, codeFenceBlocks, inlineCodeRanges, activeSyntaxKey };
  }

  const fence = {
    char: null as "`" | "~" | null,
    len: 0,
    openBlock: null as { pos: number; size: number } | null,
    lastBody: null as { pos: number; size: number } | null,
  };

  const pushSyntax = (from: number, to: number, spanFrom: number, spanTo: number, tag: string) => {
    if (!emitDecorations || to <= from) return;
    const active = isSelectionTouching(selFrom, selTo, spanFrom, spanTo, composing);
    if (active) activeSyntaxKey += `${tag}:${spanFrom}-${spanTo}|`;
    decorations.push(
      Decoration.inline(from, to, {
        class: active ? "cm-syntax is-active" : "cm-syntax",
      }),
    );
  };

  doc.forEach((block, blockPos, blockIndex) => {
    if (block.type.name !== "paragraph") return;
    const textStart = blockPos + 1;
    const blockEnd = blockPos + block.nodeSize;
    const parsed = parseParagraphCached(block);

    // 1. Track fenced code blocks across paragraphs.
    if (fence.char) {
      codeFenceBlocks.add(blockIndex);
      const closeLen = fence.char === "`" ? parsed.fenceCloseTick : parsed.fenceCloseTilde;
      if (closeLen >= fence.len) {
        if (emitDecorations) {
          decorations.push(Decoration.node(blockPos, blockEnd, { class: "cm-fence-line is-close" }));
          pushSyntax(
            textStart + parsed.leadOffset,
            textStart + parsed.leadOffset + closeLen,
            textStart + parsed.leadOffset,
            textStart + parsed.rawLine.length,
            "c",
          );
        }
        fence.char = null;
        fence.len = 0;
        fence.openBlock = null;
        fence.lastBody = null;
      } else {
        if (emitDecorations) {
          decorations.push(Decoration.node(blockPos, blockEnd, { class: "cm-fence-line is-body" }));
        }
        fence.lastBody = { pos: blockPos, size: block.nodeSize };
      }
      return;
    }

    if (parsed.fenceOpen) {
      fence.char = parsed.fenceOpen.char;
      fence.len = parsed.fenceOpen.len;
      codeFenceBlocks.add(blockIndex);
      fence.openBlock = { pos: blockPos, size: block.nodeSize };
      fence.lastBody = null;
      if (emitDecorations) {
        decorations.push(Decoration.node(blockPos, blockEnd, { class: "cm-fence-line is-open" }));
        const tickFrom = textStart + parsed.leadOffset;
        const tickTo = tickFrom + parsed.fenceOpen.len;
        pushSyntax(tickFrom, tickTo, tickFrom, textStart + parsed.rawLine.length, "o");
        if (parsed.fenceOpen.langOffset >= 0 && parsed.fenceOpen.langLen > 0) {
          decorations.push(
            Decoration.inline(
              textStart + parsed.fenceOpen.langOffset,
              textStart + parsed.fenceOpen.langOffset + parsed.fenceOpen.langLen,
              { class: "cm-fence-lang" },
            ),
          );
        }
      }
      return;
    }

    // 2. Paragraph-level block Markdown syntax (cached per immutable PMNode).
    if (emitDecorations && parsed.blockPrefix) {
      const bp = parsed.blockPrefix;
      if (bp.kind === "heading") {
        decorations.push(Decoration.node(blockPos, blockEnd, { class: `cm-heading cm-h${bp.level}` }));
        pushSyntax(textStart + bp.hLead, textStart + bp.markerEnd, textStart + bp.hLead, textStart + bp.markerEnd, "h");
      } else if (bp.kind === "quote") {
        decorations.push(Decoration.node(blockPos, blockEnd, { class: "cm-quote" }));
        pushSyntax(textStart, textStart + bp.markerEnd, textStart, textStart + bp.markerEnd, "q");
      } else if (bp.kind === "hr") {
        decorations.push(Decoration.node(blockPos, blockEnd, { class: "cm-hr" }));
      } else if (bp.kind === "list") {
        decorations.push(
          Decoration.node(blockPos, blockEnd, {
            class: "cm-list",
            style: `--cm-hang:${bp.hangEm}em;`,
          }),
        );
        decorations.push(Decoration.inline(textStart + bp.mFrom, textStart + bp.mTo, { class: "cm-list-marker" }));
      }
    }

    // 3. Inline Markdown spans (reusing per-paragraph cached relative ranges).
    for (const r of parsed.inlineCodeRel) {
      inlineCodeRanges.push({ from: textStart + r.from, to: textStart + r.to });
    }
    if (!emitDecorations) return;

    for (const sp of parsed.inlineSpansRel) {
      const from = textStart + sp.from;
      const to = textStart + sp.to;
      if (sp.kind === "static") {
        decorations.push(Decoration.inline(from, to, { class: sp.cls }));
      } else if (sp.kind === "syntax") {
        pushSyntax(from, to, textStart + sp.spanFrom, textStart + sp.spanTo, "i");
      } else if (sp.kind === "code-start" || sp.kind === "code-end") {
        const absSpanFrom = textStart + sp.spanFrom;
        const absSpanTo = textStart + sp.spanTo;
        const active = isSelectionTouching(selFrom, selTo, absSpanFrom, absSpanTo, composing);
        if (active) activeSyntaxKey += `i:${absSpanFrom}-${absSpanTo}|`;
        const side = sp.kind === "code-start" ? "is-start" : "is-end";
        decorations.push(
          Decoration.inline(from, to, {
            class: active ? `cm-code-edge ${side} is-active` : `cm-code-edge ${side}`,
          }),
        );
      }
    }
  });

  // If a fence is currently unclosed while typing, round the last body/open line nicely.
  if (emitDecorations && fence.char) {
    const tail = fence.lastBody ?? fence.openBlock;
    if (tail) {
      decorations.push(Decoration.node(tail.pos, tail.pos + tail.size, { class: "cm-fence-tail" }));
    }
  }

  return { decorations, codeFenceBlocks, inlineCodeRanges, activeSyntaxKey };
}

/**
 * Returns true if `@`, `/`, or `#` trigger detection should be suppressed at the caret because
 * the user is typing inside a fenced code block, inside inline backticks, or writing a Markdown heading.
 */
export function isTriggerSuppressedAtSelection(
  doc: PMNode,
  pos: number,
  kind: "@" | "/" | "#",
  textBefore: string,
  precomputed?: Pick<ComposerDocAnalysis, "codeFenceBlocks" | "inlineCodeRanges"> | null,
): boolean {
  const analysis = precomputed ?? analyzeComposerDoc(doc, pos, pos, false, false);
  const $pos = doc.resolve(pos);
  const blockIndex = $pos.index(0);
  if (analysis.codeFenceBlocks.has(blockIndex)) return true;
  for (const r of analysis.inlineCodeRanges) {
    if (pos > r.from && pos <= r.to) return true;
  }
  if (kind === "#") {
    // Suppress `#diff` when writing multi-hash Markdown headings (`##`, `###`) or code comments after `##`.
    if (/(?:^|\s)#{2,}$/.test(textBefore)) return true;
  }
  return false;
}

// ── Smart Paste: HTML -> Clean Markdown & Long-Paste Classification ──

const SEMANTIC_HTML_SELECTOR =
  "pre, code, ul, ol, li, h1, h2, h3, h4, h5, h6, strong, b, em, i, del, s, blockquote, a[href], table";

function maxBacktickRun(text: string): number {
  let max = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > max) max = m[0].length;
  }
  return max;
}

function detectLangFromElement(el: Element): string {
  const sources = [el.className, el.querySelector("code")?.className ?? "", el.getAttribute("data-language") ?? ""];
  for (const s of sources) {
    const m = /\b(?:language|lang)-([a-zA-Z0-9_+#.-]+)\b/.exec(s);
    if (m?.[1]) return m[1].toLowerCase();
  }
  return "";
}

function convertInlineChildren(node: Node, listDepth: number): string {
  let out = "";
  for (const child of Array.from(node.childNodes)) {
    out += convertDomNode(child, listDepth);
  }
  return out;
}

function convertTableElement(table: Element): string {
  const rows: string[][] = [];
  for (const tr of Array.from(table.querySelectorAll("tr"))) {
    const cells = Array.from(tr.children)
      .filter((c) => c.tagName === "TH" || c.tagName === "TD")
      .map((c) =>
        convertInlineChildren(c, 0)
          .replace(/\s*\n\s*/g, " ")
          .replace(/\\/g, "\\\\")
          .replace(/\|/g, "\\|")
          .trim(),
      );
    if (cells.length > 0) rows.push(cells);
  }
  const firstRow = rows[0];
  if (!firstRow) return "";
  const colCount = rows.reduce((m, r) => Math.max(m, r.length), 0);
  const pad = (r: string[]) => Array.from({ length: colCount }, (_, i) => r[i] ?? "");
  const header = pad(firstRow);
  const sep = Array.from({ length: colCount }, () => "---");
  const lines = [`| ${header.join(" | ")} |`, `| ${sep.join(" | ")} |`];
  for (const r of rows.slice(1)) {
    lines.push(`| ${pad(r).join(" | ")} |`);
  }
  return `${lines.join("\n")}\n\n`;
}

function convertDomNode(node: Node, listDepth: number): string {
  if (node.nodeType === 3) {
    return (node.textContent ?? "").replace(/\u00A0/g, " ");
  }
  if (node.nodeType !== 1) return "";
  const el = node as Element;
  const tag = el.tagName.toLowerCase();

  if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") return "";
  if (
    el.classList.contains("im-ico") ||
    el.classList.contains("im-badge") ||
    el.classList.contains("im-status-dot") ||
    el.classList.contains("im-git-dot")
  ) {
    return "";
  }
  const mentionToken = (el.getAttribute("data-mention-token") ?? "").trim();
  if (mentionToken) return mentionToken;
  if (tag === "br") return "\n";
  if (tag === "hr") return "\n---\n\n";

  if (tag === "pre") {
    const codeText = (el.textContent ?? "").replace(/\r\n?/g, "\n").replace(/\n$/, "");
    if (!codeText.trim()) return "";
    const lang = detectLangFromElement(el);
    return `\n${safeCodeFence(codeText, lang)}\n\n`;
  }

  if (tag === "code") {
    const raw = (el.textContent ?? "").replace(/\r\n?/g, "\n");
    if (!raw) return "";
    if (raw.includes("\n")) {
      return `\n${safeCodeFence(raw.replace(/\n$/, ""), detectLangFromElement(el))}\n\n`;
    }
    const ticks = "`".repeat(Math.max(1, maxBacktickRun(raw) + 1));
    const padded = raw.startsWith("`") || raw.endsWith("`") ? ` ${raw} ` : raw;
    return `${ticks}${padded}${ticks}`;
  }

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const content = convertInlineChildren(el, listDepth)
      .replace(/\s*\n+\s*/g, " ")
      .trim();
    return content ? `${"#".repeat(level)} ${content}\n\n` : "";
  }

  if (tag === "strong" || tag === "b") {
    const inner = convertInlineChildren(el, listDepth);
    const trimmed = inner.trim();
    if (!trimmed) return inner;
    const lead = inner.slice(0, inner.indexOf(trimmed));
    const tail = inner.slice(inner.indexOf(trimmed) + trimmed.length);
    return `${lead}**${trimmed}**${tail}`;
  }

  if (tag === "em" || tag === "i") {
    const inner = convertInlineChildren(el, listDepth);
    const trimmed = inner.trim();
    if (!trimmed) return inner;
    const lead = inner.slice(0, inner.indexOf(trimmed));
    const tail = inner.slice(inner.indexOf(trimmed) + trimmed.length);
    return `${lead}*${trimmed}*${tail}`;
  }

  if (tag === "del" || tag === "s") {
    const inner = convertInlineChildren(el, listDepth);
    const trimmed = inner.trim();
    return trimmed ? `~~${trimmed}~~` : inner;
  }

  if (tag === "a") {
    const ramulusHref = (el.getAttribute("data-ramulus-href") ?? "").trim();
    const fileHref = (el.getAttribute("data-file-href") ?? "").trim();
    const filePath = (el.getAttribute("data-file-path") ?? "").trim();
    const href = ramulusHref || (el.getAttribute("href") ?? "").trim();
    const lblEl = el.querySelector(".im-lbl");
    const label = (lblEl ? (lblEl.textContent ?? "") : convertInlineChildren(el, listDepth)).trim();
    if (ramulusHref || /^(?:ramulus:\/\/|artifact:)/i.test(href)) {
      const targetHref = ramulusHref || href;
      if (!label || label === targetHref) return targetHref;
      return `[${label}](${targetHref})`;
    }
    if (fileHref || filePath) {
      return label || fileHref || filePath;
    }
    if (!href || !/^https?:\/\//i.test(href)) return label;
    if (!label || label === href) return href;
    return `[${label}](${href})`;
  }

  if (tag === "blockquote") {
    const body = convertInlineChildren(el, listDepth).trim();
    if (!body) return "";
    return `${body
      .split("\n")
      .map((line) => (line.trim() ? `> ${line}` : ">"))
      .join("\n")}\n\n`;
  }

  if (tag === "ul" || tag === "ol") {
    const startAttr = Number.parseInt(el.getAttribute("start") ?? "1", 10);
    let idx = Number.isFinite(startAttr) && startAttr > 0 ? startAttr : 1;
    const indent = "  ".repeat(listDepth);
    const lines: string[] = [];
    for (const child of Array.from(el.children)) {
      if (child.tagName.toLowerCase() !== "li") continue;
      const prefix = tag === "ol" ? `${idx++}. ` : "- ";
      const rawItem = convertInlineChildren(child, listDepth + 1).trim();
      if (!rawItem) continue;
      const subLines = rawItem.split("\n");
      lines.push(`${indent}${prefix}${subLines[0] ?? ""}`);
      for (const sub of subLines.slice(1)) {
        lines.push(sub.startsWith(`${indent}  `) ? sub : sub.trim() ? `${indent}  ${sub}` : "");
      }
    }
    const joined = lines.join("\n");
    return listDepth === 0 ? `${joined}\n\n` : `\n${joined}`;
  }

  if (tag === "table") {
    return convertTableElement(el);
  }

  if (tag === "p" || tag === "div" || tag === "section" || tag === "article" || tag === "li") {
    const inner = convertInlineChildren(el, listDepth);
    if (!inner.trim()) return "";
    if (tag === "p") return `${inner.trim()}\n\n`;
    return `${inner.replace(/^\n+|\n+$/g, "")}\n`;
  }

  return convertInlineChildren(el, listDepth);
}

/**
 * Converts pasted rich HTML (from web pages, Notion, Slack, Docs, or Ramulus replies) into clean
 * Markdown. Returns `null` when the HTML carries no meaningful semantic structure (e.g. VS Code
 * colored `<span>` code copies where `text/plain` is already cleaner).
 */
export function htmlToCleanMarkdown(html: string): string | null {
  if (!html || typeof DOMParser === "undefined") return null;
  if (html.includes("data-rm-rich-copy")) return null;
  if (!/<(?:pre|code|ul|ol|li|h[1-6]|strong|b|em|i|del|s|blockquote|a|table)\b/i.test(html)) {
    return null;
  }
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    if (!doc.body || doc.body.querySelector("[data-rm-rich-copy]")) return null;
    if (!doc.body.querySelector(SEMANTIC_HTML_SELECTOR)) return null;
    // VS Code / JetBrains wrap copied code in `<div style="...font-family..."><div...><span>...</span></div></div>`.
    // Ignore styled spans without semantic elements.
    const raw = convertInlineChildren(doc.body, 0)
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return raw || null;
  } catch {
    return null;
  }
}

function inferSnippetLang(text: string): string | null {
  const sample = text.slice(0, 1500);
  if (/^\s*\{[\s\S]*\}\s*$|^\s*\[[\s\S]*\]\s*$/.test(text.trim())) {
    try {
      JSON.parse(text);
      return "json";
    } catch {
      // not valid JSON
    }
  }
  if (/^(?:diff --git |@@ -\d+,\d+ \+\d+,\d+ @@)/m.test(sample)) return "diff";
  if (/^(?:import\s+.*from\s+["']|export\s+(?:const|function|interface|type|class)\s+)/m.test(sample)) return "ts";
  if (/^(?:def\s+\w+\(|class\s+\w+.*:|from\s+\w+\s+import\s+)/m.test(sample)) return "python";
  if (/^(?:fn\s+\w+|pub\s+(?:fn|struct|enum)|use\s+\w+::)/m.test(sample)) return "rust";
  if (/^(?:package\s+\w+|func\s+\w+\()/m.test(sample)) return "go";
  if (/^(?:#!\/bin\/|set -[euo]+|\$\s+\w+)/m.test(sample)) return "bash";
  if (/^\s*<(?:!doctype|html|div|section|svg)\b/im.test(sample)) return "html";
  if (/^(?:SELECT|INSERT|UPDATE|DELETE|CREATE TABLE)\b/im.test(sample)) return "sql";
  return null;
}

/**
 * Distinguishes structured Markdown prompts (which stay inline up to 80 lines / 6000 chars for
 * live highlighted editing) from large raw code/log dumps (>25 lines / >1800 chars) and massive
 * pastes (>80 lines / >6000 chars) that collapse into previewable/editable snippet chips.
 */
export function classifyLongPaste(text: string): LongPasteClassification {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const lineCount = lines.length;
  const charCount = normalized.length;

  let logScore = 0;
  let codeScore = 0;
  let mdScore = 0;
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  const sampleLines = nonEmpty.slice(0, 60);

  for (const line of sampleLines) {
    const trimmed = line.trim();
    if (
      /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|^\[?(?:ERROR|WARN|INFO|DEBUG|TRACE|FATAL)\]?[:\s]|^\s+at\s+\S+\s+\([^)]+:\d+:\d+\)|^Traceback \(most recent call last\)|^[A-Z][A-Za-z]*Error:/.test(
        line,
      )
    ) {
      logScore++;
    }
    if (
      /[;{}]$|^(?:import|export|const|let|var|function|class|interface|type|return|if\s*\(|for\s*\(|while\s*\(|def |fn |pub |func |package |SELECT |CREATE |diff --git |@@ )/.test(
        trimmed,
      ) ||
      /^(?: {4}|\t)\S/.test(line)
    ) {
      codeScore++;
    }
    if (/^(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s+)/.test(trimmed) || /\*\*[^*\n]+\*\*/.test(trimmed)) {
      mdScore++;
    }
  }

  const denom = Math.max(1, sampleLines.length);
  const logRatio = logScore / denom;
  const codeRatio = codeScore / denom;
  const mdRatio = mdScore / denom;

  let kind: LongPasteClassification["kind"] = "text";
  if (logRatio >= 0.28 || logScore >= 6) {
    kind = "log";
  } else if (codeRatio >= 0.4 && mdRatio < 0.35) {
    kind = "code";
  } else if (mdRatio >= 0.2) {
    kind = "markdown";
  }

  const lang = kind === "code" ? inferSnippetLang(normalized) : null;
  const isHuge = lineCount > HUGE_PASTE_LINES || charCount > HUGE_PASTE_CHARS;
  const isLongCodeOrLog =
    (kind === "code" || kind === "log") && (lineCount > LONG_CODE_PASTE_LINES || charCount > LONG_CODE_PASTE_CHARS);

  return {
    shouldCollapse: isHuge || isLongCodeOrLog,
    kind,
    lang,
    lineCount,
    charCount,
  };
}

// ── Lossless Text + Mentions -> ProseMirror Doc Hydration ──

interface HydrationCandidate {
  token: string;
  mention: Mention;
}

function buildHydrationCandidates(mentions: readonly Mention[]): HydrationCandidate[] {
  const out: HydrationCandidate[] = [];
  const seen = new Set<string>();
  for (const m of mentions) {
    const cands = new Set<string>();
    if (m.kind === "file") {
      cands.add(fileMentionToken(m.ref));
    } else if (m.kind === "skill" || m.kind === "command") {
      cands.add(`/${m.ref}`);
      if (m.invokeText) cands.add(m.invokeText);
    } else if (m.kind === "terminal" || m.kind === "browser" || m.kind === "computer") {
      cands.add(m.ref);
    } else {
      const rawRef = unscopeHostId(m.ref);
      cands.add(`@${m.ref}`);
      cands.add(`@${rawRef}`);
      if (m.label && m.label !== m.ref) {
        cands.add(fileMentionToken(m.label));
        cands.add(`@${m.label}`);
      }
    }
    for (const token of cands) {
      if (!token) continue;
      const key = `${m.kind}:${m.ref}:${token}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ token, mention: m });
    }
  }
  out.sort((a, b) => b.token.length - a.token.length);
  return out;
}

function isTokenBoundaryBefore(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[A-Za-z0-9_./:-]/.test(ch);
}

function isTokenBoundaryAfter(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[A-Za-z0-9_/-]/.test(ch);
}

type InlineDocPiece =
  | { type: "text"; text: string }
  | {
      type: "inlineToken";
      attrs: {
        kind: Mention["kind"];
        ref: string;
        label: string;
        token: string;
        invokeText: string;
        gitStatus: string;
        argumentHint: string;
        commandId: string;
      };
    };

function hydratePlainSegment(segment: string, candidates: readonly HydrationCandidate[], out: InlineDocPiece[]): void {
  if (!segment) return;
  let pos = 0;
  while (pos < segment.length) {
    let bestIdx = -1;
    let bestCand: HydrationCandidate | null = null;
    for (const cand of candidates) {
      let from = pos;
      while (from < segment.length) {
        const idx = segment.indexOf(cand.token, from);
        if (idx < 0) break;
        if (bestIdx >= 0 && idx > bestIdx) break;
        const bOk = isTokenBoundaryBefore(idx > 0 ? segment[idx - 1] : undefined);
        const aOk = isTokenBoundaryAfter(segment[idx + cand.token.length]);
        if (bOk && aOk) {
          if (bestIdx < 0 || idx < bestIdx || (idx === bestIdx && cand.token.length > (bestCand?.token.length ?? 0))) {
            bestIdx = idx;
            bestCand = cand;
          }
          break;
        }
        from = idx + 1;
      }
    }
    if (bestIdx < 0 || !bestCand) {
      out.push({ type: "text", text: segment.slice(pos) });
      break;
    }
    if (bestIdx > pos) {
      out.push({ type: "text", text: segment.slice(pos, bestIdx) });
    }
    const m = bestCand.mention;
    out.push({
      type: "inlineToken",
      attrs: {
        kind: m.kind,
        ref: m.ref,
        label: m.label,
        token: bestCand.token,
        invokeText: m.invokeText ?? "",
        gitStatus: m.gitStatus ?? "",
        argumentHint: "",
        commandId: "",
      },
    });
    pos = bestIdx + bestCand.token.length;
  }
}

function hydrateLineOutsideInlineCode(line: string, candidates: readonly HydrationCandidate[]): InlineDocPiece[] {
  const out: InlineDocPiece[] = [];
  if (!line) return out;
  if (!line.includes("`")) {
    hydratePlainSegment(line, candidates, out);
    return out;
  }
  let i = 0;
  let plainStart = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i++;
      continue;
    }
    let ticks = 0;
    while (i + ticks < line.length && line[i + ticks] === "`") ticks++;
    const closer = "`".repeat(ticks);
    let closeIdx = -1;
    let scan = i + ticks;
    while (scan < line.length) {
      const hit = line.indexOf(closer, scan);
      if (hit < 0) break;
      const beforeTick = hit > 0 && line[hit - 1] === "`";
      const afterTick = line[hit + ticks] === "`";
      if (!beforeTick && !afterTick) {
        closeIdx = hit;
        break;
      }
      scan = hit + 1;
    }
    if (closeIdx < 0) {
      i += ticks;
      continue;
    }
    if (i > plainStart) hydratePlainSegment(line.slice(plainStart, i), candidates, out);
    const endPos = closeIdx + ticks;
    out.push({ type: "text", text: line.slice(i, endPos) });
    i = endPos;
    plainStart = endPos;
  }
  if (plainStart < line.length) hydratePlainSegment(line.slice(plainStart), candidates, out);
  return out;
}

/**
 * Builds a TipTap JSON document from raw text + optional Mention metadata so persisted/recalled
 * `@file` / `@agent` / `@worktree` / `/skill` / `/command` pills rehydrate cleanly outside code.
 */
export function buildDocContentFromTextAndTokens(text: string, tokens?: readonly Mention[]) {
  const lines = text.split("\n");
  if (!tokens || tokens.length === 0) {
    return {
      type: "doc",
      content: lines.map((line) => ({
        type: "paragraph",
        content: line ? [{ type: "text", text: line }] : [],
      })),
    };
  }
  const candidates = buildHydrationCandidates(tokens);
  if (candidates.length === 0) {
    return {
      type: "doc",
      content: lines.map((line) => ({
        type: "paragraph",
        content: line ? [{ type: "text", text: line }] : [],
      })),
    };
  }

  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;

  return {
    type: "doc",
    content: lines.map((line) => {
      if (!line) return { type: "paragraph", content: [] };
      const trimmed = line.replace(/^[ \t]{0,3}/, "");
      if (fenceChar) {
        const closeRe = fenceChar === "`" ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
        const m = closeRe.exec(trimmed);
        if (m?.[1] && m[1].length >= fenceLen) {
          fenceChar = null;
          fenceLen = 0;
        }
        return { type: "paragraph", content: [{ type: "text", text: line }] };
      }
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
      if (openMatch?.[1]) {
        const ch = openMatch[1][0] as "`" | "~";
        const info = openMatch[2] ?? "";
        if (ch === "~" || !info.includes("`")) {
          fenceChar = ch;
          fenceLen = openMatch[1].length;
          return { type: "paragraph", content: [{ type: "text", text: line }] };
        }
      }
      return {
        type: "paragraph",
        content: hydrateLineOutsideInlineCode(line, candidates),
      };
    }),
  };
}

/** Computes the smart list/quote continuation prefix (or empty-item exit) on newline insertion. */
export function computeNewlineContinuation(
  lineBeforeCaret: string,
): { kind: "continue"; prefix: string } | { kind: "exit"; deleteChars: number } | null {
  // Empty bullet / numbered / quote item -> exit list by stripping prefix
  const emptyList = /^([ \t]*(?:[-*+]|\d{1,3}[.)])(?:[ \t]+\[[ xX]\])?[ \t]+)$/.exec(lineBeforeCaret);
  if (emptyList?.[1]) {
    return { kind: "exit", deleteChars: emptyList[1].length };
  }
  const emptyQuote = /^([ \t]*>+[ \t]*)$/.exec(lineBeforeCaret);
  if (emptyQuote?.[1]) {
    return { kind: "exit", deleteChars: emptyQuote[1].length };
  }

  // Task checkbox item `- [x] foo` -> `- [ ] `
  const taskMatch = /^([ \t]*)([-*+])([ \t]+)\[[ xX]\]([ \t]+)\S/.exec(lineBeforeCaret);
  if (taskMatch?.[2] && taskMatch[3]) {
    return { kind: "continue", prefix: `${taskMatch[1] ?? ""}${taskMatch[2]}${taskMatch[3]}[ ] ` };
  }

  // Unordered bullet `- foo` -> `- `
  const bulletMatch = /^([ \t]*)([-*+])([ \t]+)\S/.exec(lineBeforeCaret);
  if (bulletMatch?.[2] && bulletMatch[3]) {
    return { kind: "continue", prefix: `${bulletMatch[1] ?? ""}${bulletMatch[2]}${bulletMatch[3]}` };
  }

  // Ordered list `1. foo` -> `2. `
  const numMatch = /^([ \t]*)(\d{1,3})([.)])([ \t]+)\S/.exec(lineBeforeCaret);
  if (numMatch?.[2] && numMatch[3] && numMatch[4]) {
    const nextNum = Number.parseInt(numMatch[2], 10) + 1;
    return { kind: "continue", prefix: `${numMatch[1] ?? ""}${nextNum}${numMatch[3]}${numMatch[4]}` };
  }

  // Blockquote `> foo` -> `> `
  const quoteMatch = /^([ \t]*>+[ \t]+)\S/.exec(lineBeforeCaret);
  if (quoteMatch?.[1]) {
    return { kind: "continue", prefix: quoteMatch[1] };
  }

  return null;
}

export function looksLikeSingleUrl(text: string): boolean {
  return /^https?:\/\/[^\s<>]+$/i.test(text.trim());
}
