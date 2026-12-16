// Pure Markdown document parsing for file previews: frontmatter extraction, heading slugs & TOC,
// GitHub-style alerts, KaTeX math tokenization, accurate CJK/Latin word counts and interactive task-list toggling.
import type { Marked } from "marked";
import { createRamulusMarked, maskInlineMathForEmStrong } from "../../markdown-extensions.ts";
import { LruCache } from "../rich/lru.ts";

export interface FrontmatterEntry {
  key: string;
  value: string;
}

export interface TocHeading {
  id: string;
  level: number;
  text: string;
}

export interface ParsedMarkdownDoc {
  html: string;
  frontmatter: FrontmatterEntry[];
  headings: TocHeading[];
  words: number;
  readingMinutes: number;
}

const ALERT_TYPES = new Set(["note", "tip", "important", "warning", "caution"]);
const parsedDocCache = new LruCache<string, ParsedMarkdownDoc>(
  24,
  4 * 1024 * 1024,
  (key, val) => (key.length + val.html.length) * 2,
);

// Single reusable Marked instance per module; active parse state is scoped cleanly around synchronous `.parse()`.
interface ActiveParseState {
  headings: TocHeading[];
  seenSlugs: Map<string, number>;
  taskIndex: number;
}

let activeParse: ActiveParseState | null = null;

function createDocMarked(): Marked {
  const instance = createRamulusMarked({ gfm: true, breaks: false, async: false });
  instance.use({
    hooks: {
      emStrongMask(src: string) {
        return maskInlineMathForEmStrong(src);
      },
    },
    extensions: [
      {
        name: "mathBlock",
        level: "block",
        start(src: string) {
          return src.indexOf("$$");
        },
        tokenizer(src: string) {
          const match = /^\$\$(?:\r?\n)?([\s\S]+?)(?:\r?\n)?\$\$(?:\s*(?:\r?\n|$))/.exec(src);
          if (!match?.[1]?.trim()) return undefined;
          return {
            type: "mathBlock",
            raw: match[0],
            text: match[1].trim(),
          };
        },
        renderer(token) {
          const tex = String(token.text ?? "");
          return `<div class="doc-math-block" data-math-tex="${escapeHtml(tex)}"><pre><code>${escapeHtml(tex)}</code></pre></div>\n`;
        },
      },
      {
        name: "mathInline",
        level: "inline",
        start(src: string) {
          return src.indexOf("$");
        },
        tokenizer(src: string) {
          if (!src.startsWith("$") || src.startsWith("$$")) return undefined;
          // Currency guard: `$5`, `$10.50`, `$ 10` should never be treated as LaTeX math.
          if (/^\$(?:\s|\d+(?:[.,]\d+)?(?:\b|[^\w\\^_{}]))/.test(src)) return undefined;
          let i = 1;
          while (i < src.length) {
            const ch = src[i];
            if (ch === "\\") {
              i += 2;
              continue;
            }
            if (ch === "\n") return undefined;
            if (ch === "$") {
              if (i === 1) return undefined;
              const inner = src.slice(1, i);
              if (!inner.trim() || /^\s|\s$/.test(inner)) return undefined;
              // Guard against `$5 and $10` currency spans and `$HOME/$USER` shell env vars.
              if (/^\d/.test(inner) && !/[\\^_{}=+\-*/()]/.test(inner)) return undefined;
              if (/^[A-Z_][A-Z0-9_]+(?:[/.\s]|$)/.test(inner) && !/[\\^_{}=+\-*<>]/.test(inner)) return undefined;
              return {
                type: "mathInline",
                raw: src.slice(0, i + 1),
                text: inner,
              };
            }
            i++;
          }
          return undefined;
        },
        renderer(token) {
          const tex = String(token.text ?? "");
          return `<span class="doc-math-inline" data-math-tex="${escapeHtml(tex)}"><code>$${escapeHtml(tex)}$</code></span>`;
        },
      },
    ],
    renderer: {
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        const plain = stripTags(inner);
        const st = activeParse;
        const id = slugifyHeading(plain, st?.seenSlugs ?? new Map());
        if (st && depth >= 1 && depth <= 4) st.headings.push({ id, level: depth, text: plain });
        return `<h${depth} id="${escapeHtml(id)}">${inner}</h${depth}>\n`;
      },
      checkbox({ checked }) {
        const idx = activeParse ? activeParse.taskIndex++ : 0;
        return `<input type="checkbox" data-task-index="${idx}"${checked ? " checked" : ""} /> `;
      },
      blockquote({ tokens }) {
        const inner = this.parser.parse(tokens);
        const alertMatch = /^\s*<p>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:<br\s*\/?>|\n)?/i.exec(inner);
        if (alertMatch?.[1]) {
          const kind = alertMatch[1].toLowerCase();
          if (ALERT_TYPES.has(kind)) {
            const cleaned = inner.replace(alertMatch[0], "<p>");
            const label = kind.charAt(0).toUpperCase() + kind.slice(1);
            return `<div class="md-alert" data-alert="${kind}"><div class="md-alert-title">${label}</div>${cleaned}</div>\n`;
          }
        }
        return `<blockquote>\n${inner}</blockquote>\n`;
      },
      code({ text, lang }) {
        const cleanLang = (lang ?? "").trim().split(/\s+/)[0] ?? "";
        const cls = cleanLang ? ` class="language-${escapeHtml(cleanLang)}"` : "";
        return `<pre><code${cls}>${escapeHtml(text)}</code></pre>\n`;
      },
    },
  });
  return instance;
}

const sharedMarked = createDocMarked();

function stripSimpleTags(input: string): string {
  let out = input;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/<[^<>]+>/g, "");
  } while (out !== prev);
  return out;
}

function slugifyHeading(text: string, seen: Map<string, number>): string {
  const base =
    stripSimpleTags(text.toLowerCase())
      .trim()
      .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-") || "section";
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

function extractFrontmatter(src: string): { frontmatter: FrontmatterEntry[]; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(src);
  if (!match?.[1]) return { frontmatter: [], body: src };
  const entries: FrontmatterEntry[] = [];
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line
      .slice(colon + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key && value) entries.push({ key, value });
  }
  if (!entries.length) return { frontmatter: [], body: src };
  return { frontmatter: entries, body: src.slice(match[0].length) };
}

export function countDocumentWords(text: string): { words: number; readingMinutes: number } {
  const stripped = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/[#>*_~[\]()!|-]/g, " ");
  const cjk = stripped.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
  const latin = stripped
    .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  const words = cjk + latin;
  const readingMinutes = Math.max(1, Math.ceil(words / 240));
  return { words, readingMinutes };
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

function stripTags(html: string): string {
  return stripSimpleTags(html)
    .replace(/&(?:amp|lt|gt|quot|#39);/g, (match) => {
      switch (match) {
        case "&amp;":
          return "&";
        case "&lt;":
          return "<";
        case "&gt;":
          return ">";
        case "&quot;":
          return '"';
        default:
          return "'";
      }
    })
    .trim();
}

export function parseMarkdownDocument(src: string): ParsedMarkdownDoc {
  const cached = parsedDocCache.get(src);
  if (cached) return cached;
  const { frontmatter, body } = extractFrontmatter(src);
  const state: ActiveParseState = {
    headings: [],
    seenSlugs: new Map<string, number>(),
    taskIndex: 0,
  };
  const prevState = activeParse;
  activeParse = state;
  let html: string;
  try {
    html = sharedMarked.parse(body) as string;
  } finally {
    activeParse = prevState;
  }
  const { words, readingMinutes } = countDocumentWords(body);
  const parsed: ParsedMarkdownDoc = {
    html,
    frontmatter,
    headings: state.headings,
    words,
    readingMinutes,
  };
  parsedDocCache.set(src, parsed);
  return parsed;
}

/**
 * Toggles the Nth GFM task list checkbox (`- [ ]` ↔ `- [x]`) in raw Markdown, skipping fenced code blocks
 * and YAML frontmatter so edits match the rendered preview 1:1.
 */
export function toggleMarkdownTask(src: string, targetIndex: number): string {
  const lines = src.split("\n");
  let inFence = false;
  let fenceChar = "";
  let lineIdx = 0;

  // Skip frontmatter if present.
  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i]?.trim() === "---") {
        lineIdx = i + 1;
        break;
      }
    }
  }

  let seen = 0;
  for (let i = lineIdx; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence?.[1]) {
      if (!inFence) {
        inFence = true;
        fenceChar = fence[1][0] ?? "`";
      } else if (fence[1][0] === fenceChar) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;
    const match = /^(\s*(?:[-*+]|\d+\.)\s+\[)([ xX])(\]\s.*)$/.exec(line);
    if (!match) continue;
    if (seen === targetIndex) {
      const nextMark = match[2] === " " ? "x" : " ";
      lines[i] = `${match[1]}${nextMark}${match[3]}`;
      return lines.join("\n");
    }
    seen++;
  }
  return src;
}
