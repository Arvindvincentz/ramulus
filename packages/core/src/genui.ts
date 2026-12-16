// Ramulus GenUI (`ramulus-genui`) shared contracts, directive parser, and constants.
// Pure rules and schemas only — no Host, SQLite, transport, or UI dependencies.
import { z } from "zod";
import { Id } from "./model.ts";

export {
  checkGenuiCompleteness,
  extractCompleteCssPrefix,
  type GenuiCompletenessIssue,
  type GenuiCompletenessIssueCode,
  type GenuiCompletenessResult,
  type StabilizedStreamingHtml,
  type StabilizeStreamingHtmlOptions,
  stabilizeStreamingHtml,
  stabilizeStreamingSvg,
} from "./genui-stream.ts";

export const MAX_GENUI_HTML_BYTES = 512 * 1024;
export const MAX_GENUI_TITLE_CHARS = 120;
export const MAX_GENUI_SUMMARY_CHARS = 500;
export const MAX_GENUI_PER_MESSAGE = 8;

export const GenuiOwnerKind = z.enum(["agent", "companion"]);
export type GenuiOwnerKind = z.infer<typeof GenuiOwnerKind>;

export const GenuiKind = z.enum(["chart", "diagram", "report", "interactive", "mockup", "card", "custom"]);
export type GenuiKind = z.infer<typeof GenuiKind>;

/**
 * Offline on-demand libraries bundled with the Workbench and injected strictly when declared.
 * Zero CDN or external network traffic is ever permitted inside GenUI sandboxes.
 */
export const GenuiLib = z.enum(["chart", "d3", "katex", "marked", "react", "three"]);
export type GenuiLib = z.infer<typeof GenuiLib>;

const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

export const GenuiPublishInput = z.object({
  title: z.string().trim().min(1).max(MAX_GENUI_TITLE_CHARS),
  html: z
    .string()
    .min(1)
    .refine((v) => utf8ByteLength(v) <= MAX_GENUI_HTML_BYTES, {
      message: `GenUI HTML exceeds maximum size of ${MAX_GENUI_HTML_BYTES} bytes`,
    }),
  summary: z.string().trim().max(MAX_GENUI_SUMMARY_CHARS).nullable().optional(),
  kind: GenuiKind.default("custom"),
  libs: z
    .array(GenuiLib)
    .max(16)
    .default([])
    .transform((list) => [...new Set(list)]),
  heightHint: z.number().int().min(80).max(1200).nullable().optional(),
  opId: z.string().trim().min(4).max(128).nullable().optional(),
  turnId: Id.nullable().optional(),
  /** When true (default on Host), archives local image/media paths referenced in HTML into Host content-addressed GenUI assets. */
  bundleAssets: z.boolean().optional(),
});
export type GenuiPublishInput = z.infer<typeof GenuiPublishInput>;

export const GenuiSurfaceMeta = z.object({
  id: Id,
  ownerKind: GenuiOwnerKind,
  ownerId: Id,
  workspaceId: Id.nullable(),
  turnId: Id.nullable(),
  title: z.string(),
  summary: z.string().nullable(),
  kind: GenuiKind,
  libs: z.array(GenuiLib),
  heightHint: z.number().int().nullable(),
  sha256: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  createdAt: z.number().int(),
  /** Canonical inline directive to place on its own line in a reply: `::genui{id="..." title="..."}`. */
  ref: z.string(),
  /** Optional count of local images/media archived into Host GenUI asset storage during publish. */
  bundledAssets: z.number().int().nonnegative().optional(),
  /** Optional non-fatal diagnostics (e.g. relative/unarchived media paths, raw <img src>, blocked fetch) returned on publish. */
  warnings: z.array(z.string()).max(16).optional(),
});
export type GenuiSurfaceMeta = z.infer<typeof GenuiSurfaceMeta>;

export const GenuiSurfaceDocument = GenuiSurfaceMeta.extend({
  html: z.string(),
});
export type GenuiSurfaceDocument = z.infer<typeof GenuiSurfaceDocument>;

export interface GenuiDirective {
  id: string;
  title?: string | undefined;
  height?: number | undefined;
}

export interface GenuiFenceMeta {
  title?: string | undefined;
  summary?: string | undefined;
  kind: GenuiKind;
  libs: GenuiLib[];
  height?: number | undefined;
}

const SAFE_GENUI_ID_RE = /^[A-Za-z0-9_~:-]{4,160}$/;
const DIRECTIVE_LINE_RE = /^[ \t]*::genui\{([^{}\r\n]{1,512})\}[ \t]*$/;
const DIRECTIVE_ATTR_RE =
  /(?<![a-zA-Z0-9_-])([a-zA-Z_][a-zA-Z0-9_-]*)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s"'{}]+))/g;
const GENUI_FENCE_INFO_RE = /^(?:ramulus-genui|genui)(?::([a-zA-Z0-9_-]+))?(?:[\s]+([\s\S]*))?$/i;
const SCRIPT_OR_STYLE_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi;
const HTML_TITLE_PATTERNS: readonly RegExp[] = [
  /<title\b[^>]*>([\s\S]*?)<\/title>/i,
  /<[a-z][a-z0-9]*\b[^>]*\bclass\s*=\s*(?:"[^"]*\brm-title\b[^"]*"|'[^']*\brm-title\b[^']*')[^>]*>([\s\S]*?)<\/[a-z][a-z0-9]*>/i,
  /<h1\b[^>]*>([\s\S]*?)<\/h1>/i,
  /<h2\b[^>]*>([\s\S]*?)<\/h2>/i,
];

/** Returns true when `html` fits within the shared 512 KiB GenUI payload ceiling. */
export function isGenuiHtmlWithinLimit(html: string): boolean {
  return utf8ByteLength(html) <= MAX_GENUI_HTML_BYTES;
}

/** Returns true when a Markdown code-fence info string declares a `genui` or `ramulus-genui` visual block. */
export function isGenuiFenceLang(langRaw: string): boolean {
  return GENUI_FENCE_INFO_RE.test(langRaw.trim());
}

/**
 * Parses a fenced GenUI info string such as:
 * - `genui`
 * - `genui title="Latency by region" kind=chart libs=chart height=360`
 * - `genui:diagram Architecture Overview`
 * - `ramulus-genui title="Budget Planner" libs=react`
 */
export function parseGenuiFenceHeader(langRaw: string): GenuiFenceMeta | null {
  const trimmed = langRaw.trim();
  const m = GENUI_FENCE_INFO_RE.exec(trimmed);
  if (!m) return null;

  let kind: GenuiKind = "custom";
  if (m[1]) {
    const colonKind = GenuiKind.safeParse(m[1].toLowerCase());
    if (colonKind.success) kind = colonKind.data;
  }

  let title: string | undefined;
  let summary: string | undefined;
  let height: number | undefined;
  const libs: GenuiLib[] = [];

  const rest = (m[2] ?? "").trim();
  if (rest) {
    const matches = [...rest.matchAll(DIRECTIVE_ATTR_RE)];
    if (matches.length === 0) {
      const bare = rest.replace(/^["']|["']$/g, "").trim();
      if (bare) title = bare.slice(0, MAX_GENUI_TITLE_CHARS);
    } else {
      for (const attr of matches) {
        const key = (attr[1] ?? "").toLowerCase();
        const val = unescapeAttrValue(attr[2] ?? attr[3] ?? attr[4] ?? "").trim();
        if (!val) continue;
        if (key === "title") {
          title = val.slice(0, MAX_GENUI_TITLE_CHARS);
        } else if (key === "summary") {
          summary = val.slice(0, MAX_GENUI_SUMMARY_CHARS);
        } else if (key === "kind") {
          const parsedKind = GenuiKind.safeParse(val.toLowerCase());
          if (parsedKind.success) kind = parsedKind.data;
        } else if (key === "libs" || key === "lib") {
          const cleanList = val.replace(/^\[|\]$/g, "");
          for (const item of cleanList.split(/[,+\s]+/)) {
            const parsedLib = GenuiLib.safeParse(item.trim().toLowerCase());
            if (parsedLib.success && !libs.includes(parsedLib.data)) {
              libs.push(parsedLib.data);
            }
          }
        } else if (key === "height") {
          const n = Number.parseInt(val, 10);
          if (Number.isFinite(n) && n >= 80 && n <= 1200) height = n;
        }
      }
    }
  }

  return {
    ...(title !== undefined ? { title } : {}),
    ...(summary !== undefined ? { summary } : {}),
    kind,
    libs,
    ...(height !== undefined ? { height } : {}),
  };
}

function decodeHtmlTitleEntities(text: string): string {
  return text.replace(/&(?:nbsp|amp|lt|gt|quot|#39|apos);/gi, (match) => {
    switch (match.toLowerCase()) {
      case "&nbsp;":
        return " ";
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
  });
}

function stripHtmlComments(input: string, replacement = ""): string {
  let out = input;
  let searchFrom = 0;
  while (true) {
    const idx = out.indexOf("<!--", searchFrom);
    if (idx === -1) break;
    const end = out.indexOf("-->", idx + 4);
    if (end === -1) break;
    out = out.slice(0, idx) + replacement + out.slice(end + 3);
    searchFrom = Math.max(0, idx - 3);
  }
  return out;
}

function stripRepeated(input: string, pattern: RegExp, replacement: string): string {
  let out = input;
  let prev: string;
  do {
    prev = out;
    out = out.replace(pattern, replacement);
  } while (out !== prev);
  return out;
}

/** Infers a concise human-readable title from GenUI HTML (`<title>`, `.rm-title`, `<h1>`, or `<h2>`). */
export function inferGenuiTitleFromHtml(html: string): string | null {
  if (!html) return null;
  const cleaned = stripRepeated(html, SCRIPT_OR_STYLE_RE, " ");
  for (const pattern of HTML_TITLE_PATTERNS) {
    const m = pattern.exec(cleaned);
    if (!m?.[1]) continue;
    const text = decodeHtmlTitleEntities(stripRepeated(m[1], /<[^<>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();
    if (text) return text.slice(0, MAX_GENUI_TITLE_CHARS);
  }
  return null;
}

function escapeAttrValue(raw: string): string {
  return raw
    .replace(/[\r\n]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .trim();
}

function unescapeAttrValue(raw: string): string {
  return raw.replace(/\\(["'\\])/g, "$1");
}

/** Builds the canonical single-line directive embedded in Agent or Companion Markdown prose. */
export function formatGenuiDirective(id: string, title?: string | null): string {
  const cleanTitle = title?.trim();
  if (cleanTitle) {
    return `::genui{id="${escapeAttrValue(id)}" title="${escapeAttrValue(cleanTitle.slice(0, MAX_GENUI_TITLE_CHARS))}"}`;
  }
  return `::genui{id="${escapeAttrValue(id)}"}`;
}

/** Parses a standalone `::genui{id="..." title="..." height=360}` line; returns null for any other line. */
export function parseGenuiDirectiveLine(line: string): GenuiDirective | null {
  const m = DIRECTIVE_LINE_RE.exec(line);
  if (!m?.[1]) return null;
  const attrsRaw = m[1];
  let id: string | null = null;
  let title: string | undefined;
  let height: number | undefined;

  let cursor = 0;
  for (const attr of attrsRaw.matchAll(DIRECTIVE_ATTR_RE)) {
    const idx = attr.index ?? 0;
    if (attrsRaw.slice(cursor, idx).trim().length > 0) return null;
    cursor = idx + attr[0].length;
    const key = (attr[1] ?? "").toLowerCase();
    const val = unescapeAttrValue(attr[2] ?? attr[3] ?? attr[4] ?? "");
    if (key === "id") {
      if (!SAFE_GENUI_ID_RE.test(val)) return null;
      id = val;
    } else if (key === "title") {
      const cleaned = val.trim();
      if (cleaned) title = cleaned.slice(0, MAX_GENUI_TITLE_CHARS);
    } else if (key === "height") {
      const n = Number.parseInt(val, 10);
      if (Number.isFinite(n) && n >= 80 && n <= 1200) height = n;
    }
  }
  if (attrsRaw.slice(cursor).trim().length > 0) return null;
  if (!id) return null;
  return {
    id,
    ...(title !== undefined ? { title } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

/** Returns true when a trailing streaming line looks like an incomplete `::genui{...` directive. */
export function isIncompleteGenuiDirectiveLine(line: string): boolean {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith(":")) return false;
  if (trimmed === ":" || trimmed === "::") return true;
  if ("::genui{".startsWith(trimmed)) return true;
  if (trimmed.startsWith("::genui{") && !trimmed.trimEnd().endsWith("}")) return true;
  return false;
}

/**
 * Extracts all standalone `::genui{...}` directives outside fenced code blocks,
 * capped at `MAX_GENUI_PER_MESSAGE` in document order.
 */
export function extractGenuiDirectives(markdown: string): GenuiDirective[] {
  if (!markdown || !markdown.includes("::genui{")) return [];
  const results: GenuiDirective[] = [];
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;

  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.replace(/^[ \t]{0,3}/, "");
    if (openFenceChar) {
      const closeRe = openFenceChar === "`" ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
      const m = closeRe.exec(trimmed);
      if (m?.[1] && m[1].length >= openFenceLen) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      continue;
    }
    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (openMatch?.[1]) {
      const ch = openMatch[1][0] as "`" | "~";
      const info = openMatch[2] ?? "";
      if (ch === "~" || !info.includes("`")) {
        openFenceChar = ch;
        openFenceLen = openMatch[1].length;
        continue;
      }
    }
    const parsed = parseGenuiDirectiveLine(line);
    if (parsed) {
      results.push(parsed);
      if (results.length >= MAX_GENUI_PER_MESSAGE) break;
    }
  }
  return results;
}

export interface ExtractedGenuiFence extends GenuiFenceMeta {
  html: string;
  plainText: string;
}

export interface GenuiLintIssue {
  code: string;
  message: string;
}

export interface GenuiLintResult {
  sizeBytes: number;
  inferredTitle: string | null;
  errors: GenuiLintIssue[];
  warnings: GenuiLintIssue[];
  /** Unique local media paths referenced by declarative GenUI attributes or ramulus.loadImage/loadMedia calls. */
  localMediaRefs: string[];
}

const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:[\\/]/;
const STYLE_TAG_RE = /<style\b[^>]*>[\s\S]*?<\/style[^>]*>/gi;
const LINT_EXTERNAL_URL_RE =
  /<(?:script|link|img|iframe|video|audio|source)\b[^>]*?(?<![A-Za-z0-9_-])(?:src|href)\s*=\s*(?:"https?:\/\/[^"]+"|'https?:\/\/[^']+')/i;
const LINT_RAW_MEDIA_TAG_RE = /<(img|video|audio|source)\b([^>]*)>/gi;
const LINT_SRC_ATTR_RE = /(?<![A-Za-z0-9_-])src\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/i;
const LINT_SCRIPT_SRC_TAG_RE = /<script\b([^>]*)>/gi;
const LINT_LINK_TAG_RE = /<link\b([^>]*)>/gi;
const LINT_HREF_ATTR_RE = /(?<![A-Za-z0-9_-])href\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/i;
const LINT_ANCHOR_TAG_RE = /<a\b([^>]*)>/gi;
const LINT_EMPTY_MEDIA_DATA_SRC_RE =
  /<(?:video|audio|div)\b[^>]*\b(?:data-rm-video|data-rm-audio)(?=\s|>)(?!\s*=)[^>]*\bdata-src\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')|<(?:video|audio|div)\b[^>]*\bdata-src\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')[^>]*\b(?:data-rm-video|data-rm-audio)(?=\s|>)(?!\s*=)/i;
const LINT_FETCH_EXTERNAL_RE = /\b(?:fetch|XMLHttpRequest)\s*\(\s*["']https?:\/\//i;
const LINT_FETCH_CALL_RE = /\bfetch\s*\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/gi;
const LINT_XHR_OPEN_RE = /\.open\s*\(\s*["'][A-Z]+["']\s*,\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/gi;
const LINT_TAILWIND_CLASS_RE =
  /\bclass\s*=\s*["'][^"']*\b(?:bg-(?:white|black|slate|gray|zinc|neutral)-\d+|text-(?:xs|sm|base|lg|xl|2xl|slate|gray)-\d*|rounded-(?:lg|xl|2xl)|px-\d+\s+py-\d+|grid-cols-\d+|space-y-\d+)\b[^"']*["']/i;
const LINT_UNSUPPORTED_REACT_RE =
  /\b(?:React\.memo|forwardRef|createPortal|useTransition|useDeferredValue|extends\s+(?:React\.)?(?:Pure)?Component)\b/;
const LINT_RAW_DETAILS_RE = /<details\b/i;
const LINT_HARDCODED_BG_RE = /background(?:-color)?\s*:\s*(?:#fff(?:fff)?|#000(?:000)?|white|black)\b/i;
const LINT_VH_RE = /\b100d?vh\b/i;
const LINT_LOCAL_MEDIA_ATTR_RE =
  /\b(?:data-rm-img|data-src|data-before|data-after|data-poster|data-rm-video|data-rm-audio)\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/gi;
const LINT_LOAD_MEDIA_CALL_RE = /\bramulus\.(?:loadImage|loadMedia)\s*\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/gi;
const LINT_WORKSPACE_PATH_ATTR_RE = /\b(?:data-path|data-file)\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/gi;
const LINT_WORKSPACE_RPC_CALL_RE =
  /\bramulus\.(?:readFile|readDiff|readJson|openFile|openDiff)\s*\(\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/gi;
const LINT_SCRIPT_BODY_RE = /<script\b[^>]*>([\s\S]*?)<\/script[^>]*>/gi;
const LINT_DIRECT_ICON_NODE_RE =
  /(?:\.(?:replaceWith|appendChild|append|prepend|before|after)\s*\([^;\n)]*|\.(?:textContent|innerText)\s*=\s*[^;\n]*)\bramulus\??\.icon\s*\(/;
const LINT_ICON_BINDING_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*\bramulus\??\.icon\s*\(/g;

/** Normalizes a `file://` URI into a plain POSIX or Windows filesystem path; returns other strings trimmed. */
export function normalizeLocalFileUri(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!/^file:\/\//i.test(trimmed)) return trimmed;
  let stripped = trimmed.replace(/^file:\/\/(?:localhost)?/i, "");
  try {
    stripped = decodeURIComponent(stripped);
  } catch {
    // Keep raw path if percent-encoding is malformed
  }
  if (/^\/[A-Za-z]:\//.test(stripped)) stripped = stripped.slice(1);
  return stripped;
}

/** Returns true when `rawPath` is a POSIX (`/abs/...`) or Windows (`C:\...` / `C:/...`) absolute filesystem path. */
export function isAbsoluteLocalPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  return WINDOWS_ABS_PATH_RE.test(trimmed);
}

function looksDynamicTemplate(val: string): boolean {
  return val.includes("${") || val.includes("{{");
}

function summarizeSamples(items: readonly string[], limit = 2): string {
  const unique = [...new Set(items)].slice(0, limit);
  const suffix = items.length > unique.length ? ` (+${items.length - unique.length} more)` : "";
  return `${unique.join(", ")}${suffix}`;
}

/**
 * Pure static linter for GenUI HTML catching CSP/sandbox violations, relative/raw local media paths,
 * blocked fetches, local `<a href>` links, Tailwind hallucinations, micro-React limits, and layout pitfalls.
 */
export function lintGenuiHtml(html: string): GenuiLintResult {
  const errors: GenuiLintIssue[] = [];
  const warnings: GenuiLintIssue[] = [];
  const sizeBytes = utf8ByteLength(html);

  if (!html.trim()) {
    errors.push({ code: "empty_html", message: "HTML payload is empty" });
  }
  if (sizeBytes > MAX_GENUI_HTML_BYTES) {
    errors.push({
      code: "payload_too_large",
      message: `HTML size (${sizeBytes} B) exceeds ${MAX_GENUI_HTML_BYTES} B limit`,
    });
  }

  const noComments = stripHtmlComments(html);
  const noStyleOrComments = stripRepeated(noComments, STYLE_TAG_RE, "");
  const markupOnly = stripRepeated(noComments, SCRIPT_OR_STYLE_RE, "");

  if (LINT_EXTERNAL_URL_RE.test(noStyleOrComments)) {
    errors.push({
      code: "external_cdn_blocked",
      message:
        "External http(s) <script>/<link>/<img>/<video>/<audio> URLs are blocked by offline CSP (connect-src 'none'); use bundled libs or data-rm-img/data-rm-video",
    });
  }

  // Raw <img src="..."> / <video src="..."> / <audio src="..."> with non-data/blob/http local/relative paths
  const rawMediaSrcs: string[] = [];
  for (const m of noStyleOrComments.matchAll(LINT_RAW_MEDIA_TAG_RE)) {
    const attrs = m[2] ?? "";
    const srcMatch = LINT_SRC_ATTR_RE.exec(attrs);
    const val = (srcMatch?.[1] ?? srcMatch?.[2] ?? "").trim();
    if (!val || looksDynamicTemplate(val)) continue;
    if (/^(?:data:|blob:|https?:|\/\/|#)/i.test(val)) continue;
    rawMediaSrcs.push(val);
  }
  if (rawMediaSrcs.length > 0) {
    errors.push({
      code: "raw_local_media_src",
      message: `Raw <img/video/audio src="${summarizeSamples(rawMediaSrcs)}"> is blocked by offline GenUI CSP (img-src/media-src allow data:/blob: only); use <img data-rm-img="/abs/path.png">, <figure data-rm-shot data-src="/abs/path.png">, or <div data-rm-video="/abs/path.mp4"> with exact absolute filesystem paths`,
    });
  }

  // Local/relative <script src="..."> or stylesheet <link href="...">
  const localResourceTags: string[] = [];
  for (const m of markupOnly.matchAll(LINT_SCRIPT_SRC_TAG_RE)) {
    const attrs = m[1] ?? "";
    const srcMatch = LINT_SRC_ATTR_RE.exec(attrs);
    const val = (srcMatch?.[1] ?? srcMatch?.[2] ?? "").trim();
    if (!val || looksDynamicTemplate(val)) continue;
    if (/^(?:https?:|data:|blob:|\/\/)/i.test(val)) continue;
    localResourceTags.push(val);
  }
  for (const m of markupOnly.matchAll(LINT_LINK_TAG_RE)) {
    const attrs = m[1] ?? "";
    if (!/\brel\s*=\s*(?:"[^"]*\bstylesheet\b[^"]*"|'[^']*\bstylesheet\b[^']*'|stylesheet\b)/i.test(attrs)) continue;
    const hrefMatch = LINT_HREF_ATTR_RE.exec(attrs);
    const val = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? "").trim();
    if (!val || looksDynamicTemplate(val)) continue;
    if (/^(?:https?:|data:|blob:|\/\/)/i.test(val)) continue;
    localResourceTags.push(val);
  }
  if (localResourceTags.length > 0) {
    errors.push({
      code: "local_script_or_stylesheet_src",
      message: `Local/relative <script src> or stylesheet <link href> ("${summarizeSamples(localResourceTags)}") cannot load inside sandboxed GenUI iframes; inline CSS/JS or declare offline libs (chart, d3, katex, marked, react, three)`,
    });
  }

  if (LINT_FETCH_EXTERNAL_RE.test(noComments)) {
    warnings.push({
      code: "external_fetch_blocked",
      message:
        "Outbound fetch/XHR is blocked inside offline GenUI sandboxes; use ramulus.readFile/readDiff/readJson instead",
    });
  }

  const relativeFetches: string[] = [];
  for (const re of [LINT_FETCH_CALL_RE, LINT_XHR_OPEN_RE]) {
    for (const m of noComments.matchAll(re)) {
      const val = (m[1] ?? m[2] ?? "").trim();
      if (!val || looksDynamicTemplate(val)) continue;
      if (/^(?:https?:|data:|blob:)/i.test(val)) continue;
      relativeFetches.push(val);
    }
  }
  if (relativeFetches.length > 0) {
    warnings.push({
      code: "relative_fetch_blocked",
      message: `Relative/local fetch/XHR ("${summarizeSamples(relativeFetches)}") is blocked by sandbox CSP (connect-src 'none') and opaque origin; use window.ramulus.readJson("path") or window.ramulus.readFile("path") instead`,
    });
  }

  const rawLocalHrefs: string[] = [];
  for (const m of markupOnly.matchAll(LINT_ANCHOR_TAG_RE)) {
    const attrs = m[1] ?? "";
    const hrefMatch = LINT_HREF_ATTR_RE.exec(attrs);
    const val = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? "").trim();
    if (!val || looksDynamicTemplate(val)) continue;
    if (/^(?:#|https?:|mailto:|tel:|ramulus:|javascript:|data:|blob:|\/\/)/i.test(val)) continue;
    rawLocalHrefs.push(val);
  }
  if (rawLocalHrefs.length > 0) {
    warnings.push({
      code: "raw_local_href",
      message: `Raw <a href="${summarizeSamples(rawLocalHrefs)}"> does not resolve relative/local files inside sandboxed GenUI iframes; use window.ramulus.openFile("path") / openDiff("path") / openUri("ramulus://...") instead`,
    });
  }

  if (LINT_EMPTY_MEDIA_DATA_SRC_RE.test(markupOnly)) {
    warnings.push({
      code: "empty_media_attr_with_data_src",
      message:
        'Pass the media path directly in data-rm-video="/abs/path.mp4" (or data-rm-audio="/abs/path.mp3") rather than leaving the attribute empty alongside data-src',
    });
  }

  const localMediaRefs: string[] = [];
  const seenMedia = new Set<string>();
  const fileUriMedia: string[] = [];
  const relativeMedia: string[] = [];
  const collectMediaRef = (raw: string) => {
    const val = raw.trim();
    if (!val || looksDynamicTemplate(val) || seenMedia.has(val)) return;
    if (val.startsWith("genui-asset:") || /^(?:https?|data|blob):/i.test(val)) return;
    seenMedia.add(val);
    localMediaRefs.push(val);
    if (/^file:\/\//i.test(val)) {
      fileUriMedia.push(val);
    } else if (!isAbsoluteLocalPath(val)) {
      relativeMedia.push(val);
    }
  };
  for (const m of noStyleOrComments.matchAll(LINT_LOCAL_MEDIA_ATTR_RE)) {
    collectMediaRef(m[1] ?? m[2] ?? "");
  }
  for (const m of noComments.matchAll(LINT_LOAD_MEDIA_CALL_RE)) {
    collectMediaRef(m[1] ?? m[2] ?? "");
  }
  if (fileUriMedia.length > 0) {
    const first = fileUriMedia[0] ?? "";
    warnings.push({
      code: "file_uri_media_path",
      message: `Avoid file:// URI ("${summarizeSamples(fileUriMedia)}") in GenUI media attributes; pass the plain absolute filesystem path (e.g. "${normalizeLocalFileUri(first)}")`,
    });
  }
  if (relativeMedia.length > 0) {
    warnings.push({
      code: "relative_media_path",
      message: `Relative media path ("${summarizeSamples(relativeMedia)}") is fragile in GenUI (breaks outside workspace root, in Companion publish, subdirectories, and History preview); pass the exact absolute filesystem path (e.g. screenshotPath/recordingPath)`,
    });
  }

  const dotRelCodePaths: string[] = [];
  for (const m of markupOnly.matchAll(LINT_WORKSPACE_PATH_ATTR_RE)) {
    const val = (m[1] ?? m[2] ?? "").trim();
    if (val && !looksDynamicTemplate(val) && /^(?:\.\.?\/|\.\.?\\)/.test(val)) {
      dotRelCodePaths.push(val);
    }
  }
  for (const m of noComments.matchAll(LINT_WORKSPACE_RPC_CALL_RE)) {
    const val = (m[1] ?? m[2] ?? "").trim();
    if (val && !looksDynamicTemplate(val) && /^(?:\.\.?\/|\.\.?\\)/.test(val)) {
      dotRelCodePaths.push(val);
    }
  }
  if (dotRelCodePaths.length > 0) {
    warnings.push({
      code: "relative_code_traversal",
      message: `Avoid "./" or "../" in GenUI workspace path ("${summarizeSamples(dotRelCodePaths)}"); pass a clean workspace-root-relative path (e.g. "packages/core/src/genui.ts") or exact absolute path`,
    });
  }

  if (LINT_TAILWIND_CLASS_RE.test(html) && !/<style\b/i.test(html)) {
    warnings.push({
      code: "tailwind_unavailable",
      message:
        "Tailwind utility classes detected without CSS; GenUI does not bundle Tailwind — use Ramulus .rm-* classes or explicit <style>",
    });
  }
  if (LINT_UNSUPPORTED_REACT_RE.test(html)) {
    warnings.push({
      code: "micro_react_limit",
      message:
        "Detected React API outside micro-React sandbox (memo/forwardRef/createPortal/class Component); use function components and standard hooks",
    });
  }
  if (LINT_RAW_DETAILS_RE.test(markupOnly)) {
    warnings.push({
      code: "raw_details",
      message:
        "Prefer declarative data-rm-disclosure over raw <details> for Ramulus outline-chevron styling & state persistence",
    });
  }
  if (LINT_HARDCODED_BG_RE.test(html)) {
    warnings.push({
      code: "hardcoded_bg",
      message:
        "Avoid hardcoded white/black backgrounds; use var(--surface), var(--raised), or .rm-card for Light/Dark parity",
    });
  }
  if (LINT_VH_RE.test(html)) {
    warnings.push({
      code: "viewport_height_unit",
      message: "Avoid 100vh/100dvh inside auto-sized GenUI frames; let content flow naturally",
    });
  }

  let iconUsedAsDomNode = false;
  for (const scriptMatch of noComments.matchAll(LINT_SCRIPT_BODY_RE)) {
    const body = scriptMatch[1] ?? "";
    if (!body.includes("icon")) continue;
    if (LINT_DIRECT_ICON_NODE_RE.test(body)) {
      iconUsedAsDomNode = true;
      break;
    }
    for (const bindMatch of body.matchAll(LINT_ICON_BINDING_RE)) {
      const ident = bindMatch[1];
      if (!ident) continue;
      const escapedIdent = ident.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const varMisuseRe = new RegExp(
        `(?:\\.(?:replaceWith|appendChild|append|prepend|before|after)\\s*\\(\\s*${escapedIdent}\\s*[,)]|\\.(?:textContent|innerText)\\s*=\\s*${escapedIdent}\\b)`,
      );
      if (varMisuseRe.test(body)) {
        iconUsedAsDomNode = true;
        break;
      }
    }
    if (iconUsedAsDomNode) break;
  }
  if (iconUsedAsDomNode) {
    warnings.push({
      code: "icon_string_as_dom_node",
      message:
        'window.ramulus.icon() returns an SVG HTML string (not a DOM Node); interpolate into HTML or assign via innerHTML/outerHTML/insertAdjacentHTML (or use declarative <i data-rm-ic="..."></i>) instead of replaceWith()/appendChild()/textContent',
    });
  }

  return {
    sizeBytes,
    inferredTitle: inferGenuiTitleFromHtml(html),
    errors,
    warnings,
    localMediaRefs,
  };
}

/** Strips `<script>`, `<style>`, and HTML tags to produce clean searchable visible text from a GenUI snippet. */
export function stripGenuiHtmlToText(html: string, maxChars = 1200): string {
  if (!html) return "";
  const noScripts = stripRepeated(html, SCRIPT_OR_STYLE_RE, " ");
  const noComments = stripHtmlComments(noScripts, " ");
  const cleaned = decodeHtmlTitleEntities(stripRepeated(noComments, /<[^<>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

/**
 * Extracts all fenced `genui` / `ramulus-genui` blocks in document order (capped at `MAX_GENUI_PER_MESSAGE`),
 * returning parsed metadata, raw HTML, and clean searchable plain text for History FTS5 & export fidelity.
 */
export function extractGenuiFences(markdown: string): ExtractedGenuiFence[] {
  if (!markdown || (!markdown.includes("```") && !markdown.includes("~~~"))) return [];
  const results: ExtractedGenuiFence[] = [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let openFenceChar: "`" | "~" | null = null;
  let openFenceLen = 0;
  let activeMeta: GenuiFenceMeta | null = null;
  let activeLines: string[] | null = null;

  const flushActive = () => {
    if (!activeMeta || !activeLines) return;
    const html = activeLines.join("\n").trim();
    if (html && isGenuiHtmlWithinLimit(html)) {
      const inferredTitle = activeMeta.title ?? inferGenuiTitleFromHtml(html) ?? undefined;
      results.push({
        ...activeMeta,
        ...(inferredTitle ? { title: inferredTitle } : {}),
        html,
        plainText: stripGenuiHtmlToText(html),
      });
    }
    activeMeta = null;
    activeLines = null;
  };

  for (const line of lines) {
    const trimmed = line.replace(/^[ \t]{0,3}/, "");
    if (openFenceChar) {
      const closeRe = openFenceChar === "`" ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
      const m = closeRe.exec(trimmed);
      if (m?.[1] && m[1].length >= openFenceLen) {
        flushActive();
        openFenceChar = null;
        openFenceLen = 0;
        if (results.length >= MAX_GENUI_PER_MESSAGE) break;
        continue;
      }
      if (activeLines !== null) activeLines.push(line);
      continue;
    }
    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (openMatch?.[1]) {
      const ch = openMatch[1][0] as "`" | "~";
      const info = (openMatch[2] ?? "").trim();
      if (ch === "~" || !info.includes("`")) {
        openFenceChar = ch;
        openFenceLen = openMatch[1].length;
        const fenceMeta = parseGenuiFenceHeader(info);
        if (fenceMeta) {
          activeMeta = fenceMeta;
          activeLines = [];
        }
      }
    }
  }
  return results;
}
