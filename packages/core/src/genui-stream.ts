// Pure streaming HTML/CSS/SVG stabilizer and completeness validator for Ramulus GenUI & inline HTML/SVG previews.
// Zero DOM, Host, or transport dependencies — safe to run in browsers, workers, CLI, and Node tests.

const HTML_VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const SKIPPED_STREAM_TAGS = new Set(["iframe", "object", "embed", "base", "meta", "link"]);

const DESTRUCTIVE_WIDGET_ATTR_RE = /\bdata-rm-(?:mermaid|showcase|compare|table|disclosure|code|diff)\b/i;

const RAW_TEXT_WIDGET_ATTR_RE = /\bdata-rm-(?:mermaid|code|diff)\b/i;

const VISUAL_WIDGET_ATTR_RE = /\bdata-rm-(?:mermaid|showcase|compare|table|disclosure|code|diff|video|audio|ic|img)\b/i;

const SVG_VISUAL_SHAPE_TAGS = new Set([
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polygon",
  "polyline",
  "text",
  "use",
]);

/**
 * Structural tags that should always be explicitly closed in complete GenUI/HTML output.
 * Deliberately excludes HTML5 optional-close tags (`p`, `li`, `td`, `th`, `tr`, `thead`, `tbody`, `tfoot`,
 * `option`, `colgroup`, `dt`, `dd`) to avoid false positives on valid HTML5 prose.
 */
const STRICT_STRUCTURAL_CLOSE_TAGS = new Set([
  "div",
  "section",
  "article",
  "main",
  "nav",
  "header",
  "footer",
  "aside",
  "table",
  "form",
  "figure",
  "ul",
  "ol",
  "button",
  "a",
  "select",
  "textarea",
  "svg",
  "g",
  "defs",
  "canvas",
  "video",
  "audio",
  "blockquote",
  "pre",
]);

export interface StabilizeStreamingHtmlOptions {
  /** Strip `<script>` blocks and inline `on*` / `javascript:` handlers (default `true`). */
  stripScripts?: boolean;
  /** Annotate unclosed containers with `data-rm-stream-open="1"` and pending canvases with `data-rm-stream-pending="1"` (default `true`). */
  markOpenWidgets?: boolean;
}

export interface StabilizedStreamingHtml {
  /** Safe CSS extracted from `<style>` blocks (any unclosed trailing rule trimmed to last balanced `}`). */
  styles: string;
  /** Balanced, safe HTML body fragment ready for incremental DOM morphing. */
  bodyHtml: string;
  /** Optional `class` attribute captured from a full-document `<body>` tag, if present. */
  bodyClass: string;
  /** Optional `style` attribute captured from a full-document `<body>` tag, if present. */
  bodyStyle: string;
  /** True when the raw input contains any `<script` tag (closed or still streaming). */
  hasScripts: boolean;
  /** True when EOF fell inside an unclosed `<script>` block. */
  insideScript: boolean;
  /** True when EOF fell inside an unclosed `<style>` block. */
  insideStyle: boolean;
  /** True when EOF fell inside an incomplete `<tag...` or `<!--...` comment. */
  truncatedTag: boolean;
  /** True when `bodyHtml` contains meaningful visible content (not just empty mount divs or styles). */
  hasRenderableContent: boolean;
  /** Unclosed non-void elements remaining on the stack at EOF (outermost -> innermost). */
  openTags: string[];
}

export type GenuiCompletenessIssueCode =
  | "unclosed_fence"
  | "truncated_tag"
  | "unclosed_script"
  | "unclosed_style"
  | "unclosed_svg"
  | "unbalanced_tags"
  | "unbalanced_script_syntax";

export interface GenuiCompletenessIssue {
  code: GenuiCompletenessIssueCode;
  message: string;
}

export interface GenuiCompletenessResult {
  complete: boolean;
  issues: GenuiCompletenessIssue[];
  unclosedTags: string[];
}

/**
 * Extracts only complete, brace-balanced CSS rules from a potentially truncated `<style>` body
 * so partial selectors or half-typed declarations never break earlier styles or leak as text.
 */
export function extractCompleteCssPrefix(rawCss: string): string {
  if (!rawCss) return "";
  let inComment = false;
  let quote: '"' | "'" | null = null;
  let braceDepth = 0;
  let parenDepth = 0;
  let lastSafeEnd = 0;

  for (let i = 0; i < rawCss.length; i++) {
    const ch = rawCss[i] ?? "";
    const next = rawCss[i + 1] ?? "";
    if (inComment) {
      if (ch === "*" && next === "/") {
        inComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "*") {
      inComment = true;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) {
        braceDepth--;
        if (braceDepth === 0 && parenDepth === 0) {
          lastSafeEnd = i + 1;
        }
      }
      continue;
    }
    if (ch === ";" && braceDepth === 0 && parenDepth === 0) {
      lastSafeEnd = i + 1;
    }
  }
  return rawCss.slice(0, lastSafeEnd).replace(/@import\b[^;]*;?/gi, "");
}

function sanitizeStreamingAttrs(rawAttrs: string, stripScripts: boolean): string {
  if (!rawAttrs || !stripScripts) return rawAttrs;
  // Linear attribute scanner that strips inline `on*` handlers and `javascript:`/`vbscript:` URLs while preserving all other attributes verbatim.
  let out = "";
  let i = 0;
  const len = rawAttrs.length;
  while (i < len) {
    const wsStart = i;
    while (i < len && /\s/.test(rawAttrs[i] ?? "")) i++;
    const ws = rawAttrs.slice(wsStart, i);
    if (i >= len) {
      out += ws;
      break;
    }
    if (rawAttrs[i] === "/") {
      out += ws + rawAttrs[i];
      i++;
      continue;
    }
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(rawAttrs[i] ?? "")) i++;
    const attrName = rawAttrs.slice(nameStart, i);
    if (!attrName) {
      out += ws + (rawAttrs[i] ?? "");
      i++;
      continue;
    }
    const afterName = i;
    while (i < len && /\s/.test(rawAttrs[i] ?? "")) i++;
    let attrEnd = afterName;
    let attrValue = "";
    if (rawAttrs[i] === "=") {
      i++;
      while (i < len && /\s/.test(rawAttrs[i] ?? "")) i++;
      if (i < len && (rawAttrs[i] === '"' || rawAttrs[i] === "'")) {
        const q = rawAttrs[i];
        const valStart = i + 1;
        i++;
        while (i < len && rawAttrs[i] !== q) i++;
        attrValue = rawAttrs.slice(valStart, i);
        if (i < len && rawAttrs[i] === q) i++;
        attrEnd = i;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(rawAttrs[i] ?? "")) i++;
        attrValue = rawAttrs.slice(valStart, i);
        attrEnd = i;
      }
    } else {
      i = afterName;
      attrEnd = afterName;
    }
    const lowerName = attrName.toLowerCase();
    const isInlineHandler = /^on[a-z]+$/.test(lowerName);
    const isDangerousHref =
      (lowerName === "href" || lowerName === "xlink:href" || lowerName === "formaction" || lowerName === "action") &&
      /^\s*(?:javascript|vbscript):/i.test(attrValue);
    if (isInlineHandler || isDangerousHref) {
      continue;
    }
    out += ws + rawAttrs.slice(nameStart, attrEnd);
  }
  return out;
}

function readAttrValue(attrs: string, targetName: string): string {
  const re = new RegExp(`(?<![A-Za-z0-9_-])${targetName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(attrs);
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
}

function trimTrailingPartialEntity(text: string): string {
  return text.replace(/&(?:#[0-9]{0,6}|#x[0-9a-f]{0,6}|[a-z]{1,10})$/i, "");
}

function countVisibleText(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 32 && c !== 0xa0) n++;
  }
  return n;
}

function findRawTextClose(
  src: string,
  fromIdx: number,
  tagLower: string,
): { contentEnd: number; afterClose: number } | null {
  const needle = `</${tagLower}`;
  const lower = src.toLowerCase();
  let pos = fromIdx;
  while (pos < src.length) {
    const hit = lower.indexOf(needle, pos);
    if (hit < 0) return null;
    const afterName = hit + needle.length;
    const boundary = src[afterName];
    if (boundary === undefined) return null;
    if (boundary === ">" || /\s/.test(boundary)) {
      const closeGt = src.indexOf(">", afterName);
      if (closeGt < 0) return null;
      return { contentEnd: hit, afterClose: closeGt + 1 };
    }
    pos = afterName;
  }
  return null;
}

interface OpenStackEntry {
  rawTag: string;
  tagLower: string;
  outTagIndex: number;
  startOutLen: number;
  isSvgRoot: boolean;
  isDefsInSvg: boolean;
  isDestructiveWidget: boolean;
  isRawTextWidget: boolean;
  isVisualWidget: boolean;
}

/**
 * Stabilizes an in-flight HTML/SVG stream prefix into safe, balanced CSS + HTML markup for live
 * incremental DOM morphing without executing partial scripts or flashing broken tags.
 */
export function stabilizeStreamingHtml(
  rawHtml: string,
  options?: StabilizeStreamingHtmlOptions,
): StabilizedStreamingHtml {
  const stripScripts = options?.stripScripts !== false;
  const markOpenWidgets = options?.markOpenWidgets !== false;

  const src = rawHtml.replace(/^\uFEFF/, "");
  const len = src.length;
  const styleChunks: string[] = [];
  const outParts: string[] = [];
  const openStack: OpenStackEntry[] = [];

  let i = 0;
  let inHead = false;
  let svgDepth = 0;
  let defsInSvgDepth = 0;
  let rawTextWidgetDepth = 0;
  let bodyClass = "";
  let bodyStyle = "";
  let hasScripts = false;
  let insideScript = false;
  let insideStyle = false;
  let truncatedTag = false;
  let visibleTextChars = 0;
  let hasVisualElement = false;
  let lastTextPartIdx = -1;

  const popEntry = (entry: OpenStackEntry, emitClose: boolean) => {
    if (emitClose) {
      outParts.push(`</${entry.rawTag}>`);
    }
    if (entry.isSvgRoot && svgDepth > 0) svgDepth--;
    if (entry.isDefsInSvg && defsInSvgDepth > 0) defsInSvgDepth--;
    if (entry.isRawTextWidget && rawTextWidgetDepth > 0) rawTextWidgetDepth--;
    if (entry.isVisualWidget) hasVisualElement = true;
  };

  while (i < len) {
    const lt = src.indexOf("<", i);
    if (lt < 0) {
      const text = src.slice(i);
      if (!inHead && defsInSvgDepth === 0) {
        const cleaned = trimTrailingPartialEntity(text);
        if (cleaned) {
          lastTextPartIdx = outParts.length;
          outParts.push(cleaned);
          if (rawTextWidgetDepth === 0) {
            visibleTextChars += countVisibleText(cleaned);
          }
        }
      }
      i = len;
      break;
    }

    if (lt > i) {
      const text = src.slice(i, lt);
      if (!inHead && defsInSvgDepth === 0) {
        lastTextPartIdx = outParts.length;
        outParts.push(text);
        if (rawTextWidgetDepth === 0) {
          visibleTextChars += countVisibleText(text);
        }
      }
      i = lt;
    }

    // Comment `<!-- ... -->`
    if (src.startsWith("<!--", i)) {
      const end = src.indexOf("-->", i + 4);
      if (end < 0) {
        truncatedTag = true;
        break;
      }
      i = end + 3;
      continue;
    }

    // Processing instruction `<? ... ?>`
    if (src.startsWith("<?", i)) {
      const end = src.indexOf("?>", i + 2);
      if (end < 0) {
        truncatedTag = true;
        break;
      }
      i = end + 2;
      continue;
    }

    // CDATA `<![CDATA[ ... ]]>`
    if (src.startsWith("<![CDATA[", i)) {
      const end = src.indexOf("]]>", i + 9);
      if (end < 0) {
        truncatedTag = true;
        break;
      }
      i = end + 3;
      continue;
    }

    // Doctype or declaration `<!...>`
    if (src.startsWith("<!", i)) {
      const end = src.indexOf(">", i + 2);
      if (end < 0) {
        truncatedTag = true;
        break;
      }
      i = end + 1;
      continue;
    }

    // Closing tag `</tag>`
    if (src[i + 1] === "/") {
      let j = i + 2;
      while (j < len && /\s/.test(src[j] ?? "")) j++;
      const nameStart = j;
      while (j < len && /[A-Za-z0-9:_-]/.test(src[j] ?? "")) j++;
      const rawTag = src.slice(nameStart, j);
      const closeGt = src.indexOf(">", j);
      if (closeGt < 0) {
        truncatedTag = true;
        break;
      }
      const tagLower = rawTag.toLowerCase();
      i = closeGt + 1;

      if (svgDepth === 0) {
        if (tagLower === "head") {
          inHead = false;
          continue;
        }
        if (tagLower === "html" || tagLower === "body") {
          continue;
        }
      }

      if (!tagLower) continue;

      // Match nearest open tag without crossing an outer `<svg>` boundary for non-SVG tags.
      let matchIdx = -1;
      for (let k = openStack.length - 1; k >= 0; k--) {
        const entry = openStack[k];
        if (!entry) continue;
        if (entry.tagLower === tagLower) {
          matchIdx = k;
          break;
        }
        if (entry.isSvgRoot && tagLower !== "svg") break;
      }
      if (matchIdx >= 0) {
        while (openStack.length > matchIdx) {
          const popped = openStack.pop();
          if (popped) popEntry(popped, true);
        }
      }
      continue;
    }

    // Bare `<` followed by non-tag character (e.g. `a < b` in prose): emit literal `&lt;` unless at EOF.
    const nextCh = src[i + 1];
    if (nextCh === undefined) {
      truncatedTag = true;
      break;
    }
    if (!/[A-Za-z]/.test(nextCh)) {
      if (!inHead && defsInSvgDepth === 0) {
        outParts.push("&lt;");
        if (rawTextWidgetDepth === 0) visibleTextChars += 1;
      }
      i += 1;
      continue;
    }

    // Opening tag `<tagName attrs...>`
    let j = i + 1;
    while (j < len && /[A-Za-z0-9:_-]/.test(src[j] ?? "")) j++;
    const rawTag = src.slice(i + 1, j);
    const tagLower = rawTag.toLowerCase();

    // Scan attributes respecting single/double quotes until unquoted `>`.
    let quote: '"' | "'" | null = null;
    let gt = -1;
    for (let k = j; k < len; k++) {
      const c = src[k];
      if (quote) {
        if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        continue;
      }
      if (c === ">") {
        gt = k;
        break;
      }
    }
    if (gt < 0) {
      truncatedTag = true;
      break;
    }

    const rawAttrsRegion = src.slice(j, gt);
    const trimmedRegion = rawAttrsRegion.trimEnd();
    const rawSelfClosing = trimmedRegion.endsWith("/");
    const attrsOnly = rawSelfClosing ? trimmedRegion.slice(0, -1) : rawAttrsRegion;
    i = gt + 1;

    // Document-level tags outside SVG
    if (svgDepth === 0) {
      if (tagLower === "html") continue;
      if (tagLower === "head") {
        inHead = true;
        continue;
      }
      if (tagLower === "body") {
        inHead = false;
        bodyClass = readAttrValue(attrsOnly, "class");
        bodyStyle = readAttrValue(attrsOnly, "style");
        continue;
      }
      if (tagLower === "title" || tagLower === "noscript") {
        const closed = findRawTextClose(src, i, tagLower);
        if (!closed) {
          i = len;
          break;
        }
        i = closed.afterClose;
        continue;
      }
    }

    // `<script>` raw-text handling
    if (tagLower === "script") {
      hasScripts = true;
      const closed = findRawTextClose(src, i, "script");
      if (!closed) {
        insideScript = true;
        i = len;
        break;
      }
      if (!stripScripts) {
        outParts.push(src.slice(lt, closed.afterClose));
      }
      i = closed.afterClose;
      continue;
    }

    // `<style>` raw-text handling
    if (tagLower === "style") {
      const closed = findRawTextClose(src, i, "style");
      if (!closed) {
        insideStyle = true;
        const safePrefix = extractCompleteCssPrefix(src.slice(i));
        if (safePrefix.trim()) styleChunks.push(safePrefix);
        i = len;
        break;
      }
      const css = src.slice(i, closed.contentEnd).replace(/@import\b[^;]*;?/gi, "");
      if (css.trim()) styleChunks.push(css);
      i = closed.afterClose;
      continue;
    }

    // Skip head-only or sandbox-blocked tags cleanly
    if (SKIPPED_STREAM_TAGS.has(tagLower)) {
      if (!HTML_VOID_TAGS.has(tagLower) && !rawSelfClosing) {
        const closed = findRawTextClose(src, i, tagLower);
        if (!closed) {
          i = len;
          break;
        }
        i = closed.afterClose;
      }
      continue;
    }

    // Any real body element automatically exits `<head>`
    if (inHead) inHead = false;

    const enteringSvg = tagLower === "svg";
    const inSvg = svgDepth > 0 || enteringSvg;
    const isVoid = !inSvg && HTML_VOID_TAGS.has(tagLower);
    const isSelfClosing = isVoid || (inSvg && rawSelfClosing);

    const safeAttrs = sanitizeStreamingAttrs(attrsOnly, stripScripts);
    const extraCanvasAttr =
      markOpenWidgets && tagLower === "canvas" && !/\bdata-rm-stream-pending\b/i.test(safeAttrs)
        ? ' data-rm-stream-pending="1"'
        : "";

    // `<textarea>` is raw-text in HTML
    if (!inSvg && tagLower === "textarea") {
      const closed = findRawTextClose(src, i, "textarea");
      if (!closed) {
        const openMarker = markOpenWidgets ? ' data-rm-stream-open="1"' : "";
        const body = trimTrailingPartialEntity(src.slice(i));
        outParts.push(`<${rawTag}${safeAttrs}${openMarker}>`, body, `</${rawTag}>`);
        openStack.push({
          rawTag,
          tagLower,
          outTagIndex: -1,
          startOutLen: outParts.length,
          isSvgRoot: false,
          isDefsInSvg: false,
          isDestructiveWidget: false,
          isRawTextWidget: false,
          isVisualWidget: false,
        });
        i = len;
        break;
      }
      outParts.push(`<${rawTag}${safeAttrs}>`, src.slice(i, closed.contentEnd), `</${rawTag}>`);
      hasVisualElement = true;
      i = closed.afterClose;
      continue;
    }

    const startOutLen = outParts.length;
    const outTagIndex = outParts.length;
    const openToken = isSelfClosing
      ? `<${rawTag}${safeAttrs}${extraCanvasAttr}${inSvg && rawSelfClosing ? " /" : ""}>`
      : `<${rawTag}${safeAttrs}${extraCanvasAttr}>`;
    outParts.push(openToken);

    if (isSelfClosing) {
      if (
        tagLower === "img" ||
        tagLower === "hr" ||
        tagLower === "input" ||
        tagLower === "progress" ||
        tagLower === "meter"
      ) {
        hasVisualElement = true;
      } else if (inSvg && defsInSvgDepth === 0 && SVG_VISUAL_SHAPE_TAGS.has(tagLower)) {
        hasVisualElement = true;
      } else if (VISUAL_WIDGET_ATTR_RE.test(safeAttrs)) {
        hasVisualElement = true;
      }
      continue;
    }

    const isDefsInSvg = inSvg && tagLower === "defs";
    const isDestructiveWidget = DESTRUCTIVE_WIDGET_ATTR_RE.test(safeAttrs);
    const isRawTextWidget = RAW_TEXT_WIDGET_ATTR_RE.test(safeAttrs);
    const isVisualWidget =
      VISUAL_WIDGET_ATTR_RE.test(safeAttrs) || (inSvg && defsInSvgDepth === 0 && SVG_VISUAL_SHAPE_TAGS.has(tagLower));

    if (enteringSvg) svgDepth++;
    if (isDefsInSvg) defsInSvgDepth++;
    if (isRawTextWidget) rawTextWidgetDepth++;

    openStack.push({
      rawTag,
      tagLower,
      outTagIndex,
      startOutLen,
      isSvgRoot: enteringSvg,
      isDefsInSvg,
      isDestructiveWidget,
      isRawTextWidget,
      isVisualWidget,
    });
  }

  // Trim incomplete entity if the very last emitted part was text
  if (lastTextPartIdx === outParts.length - 1 && lastTextPartIdx >= 0) {
    outParts[lastTextPartIdx] = trimTrailingPartialEntity(outParts[lastTextPartIdx] ?? "");
  }

  // Snapshot unclosed tags before synthetic closing for callers & diagnostics.
  const openTags = openStack.map((e) => e.tagLower);

  // If `<defs>` inside `<svg>` is still open at EOF, drop only the unfinished `<defs>` subtree so gradients/markers don't flash broken.
  const openDefsIdx = openStack.findIndex((e) => e.isDefsInSvg);
  if (openDefsIdx >= 0) {
    const defsEntry = openStack[openDefsIdx];
    if (defsEntry) {
      outParts.length = defsEntry.startOutLen;
      while (openStack.length > openDefsIdx) {
        const popped = openStack.pop();
        if (popped) {
          if (popped.isSvgRoot && svgDepth > 0) svgDepth--;
          if (popped.isDefsInSvg && defsInSvgDepth > 0) defsInSvgDepth--;
          if (popped.isRawTextWidget && rawTextWidgetDepth > 0) rawTextWidgetDepth--;
        }
      }
    }
  }

  // Annotate remaining unclosed elements with `data-rm-stream-open="1"` and close them in LIFO order.
  if (markOpenWidgets) {
    for (const entry of openStack) {
      if (entry.outTagIndex >= 0 && entry.outTagIndex < outParts.length) {
        const tok = outParts[entry.outTagIndex] ?? "";
        if (tok.endsWith(">") && !/\bdata-rm-stream-open\b/i.test(tok)) {
          outParts[entry.outTagIndex] = `${tok.slice(0, -1)} data-rm-stream-open="1">`;
        }
      }
    }
  }

  for (let k = openStack.length - 1; k >= 0; k--) {
    const entry = openStack[k];
    if (!entry || entry.outTagIndex < 0) continue;
    outParts.push(`</${entry.rawTag}>`);
  }

  return {
    styles: styleChunks.join("\n"),
    bodyHtml: outParts.join(""),
    bodyClass,
    bodyStyle,
    hasScripts,
    insideScript,
    insideStyle,
    truncatedTag,
    hasRenderableContent: visibleTextChars >= 2 || hasVisualElement,
    openTags,
  };
}

/**
 * Stabilizes an in-flight pure `<svg>` stream prefix into a valid standalone `<svg>...</svg>` string
 * suitable for `sanitizeUntrustedSvg()` and progressive `blob:` `<img>` rendering.
 * Returns `null` until a complete `<svg ...>` open tag and at least one completed SVG shape exist.
 */
export function stabilizeStreamingSvg(rawSvg: string): string | null {
  const trimmed = rawSvg.replace(/^\uFEFF/, "").trimStart();
  if (!/^<(?:svg|\?xml|!doctype|!--)/i.test(trimmed)) return null;
  const stabilized = stabilizeStreamingHtml(trimmed, { stripScripts: true, markOpenWidgets: false });
  if (!stabilized.hasRenderableContent) return null;
  const body = stabilized.bodyHtml.trim();
  if (!/^<svg[\s>]/i.test(body) || !/<\/svg>\s*$/i.test(body)) return null;
  if (stabilized.styles.trim()) {
    // Inject complete `<style>` safely right after `<svg ...>` opening tag.
    return body.replace(/^(<svg\b[^>]*>)/i, `$1<style>${stabilized.styles}</style>`);
  }
  return body;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "do",
  "else",
  "of",
  "await",
  "yield",
  "new",
]);

/**
 * Conservative lexical balance check for plain JS `<script>` bodies (never runs on JSX/Babel scripts).
 * Flags only unmistakable truncation at EOF: unclosed strings, template literals, block comments,
 * or unmatched `{` / `(` / `[`.
 */
function hasTruncatedPlainJsScript(code: string): boolean {
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let inBlockComment = false;
  let inLineComment = false;
  let quote: '"' | "'" | null = null;
  const tplBraceStack: number[] = [];
  let inTemplate = false;
  let inRegex = false;
  let inRegexClass = false;
  let regexAllowed = true;
  let lastWord = "";

  const len = code.length;
  for (let i = 0; i < len; i++) {
    const ch = code[i] ?? "";
    const next = code[i + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n" || ch === "\r") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        regexAllowed = false;
      }
      continue;
    }
    if (inRegex) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === "[") {
        inRegexClass = true;
        continue;
      }
      if (ch === "]") {
        inRegexClass = false;
        continue;
      }
      if (!inRegexClass && ch === "/") {
        inRegex = false;
        regexAllowed = false;
        while (i + 1 < len && /[a-z]/i.test(code[i + 1] ?? "")) i++;
        continue;
      }
      if (ch === "\n" || ch === "\r") {
        // Malformed regex or misdetected division: bail conservatively rather than false-positiving.
        return false;
      }
      continue;
    }
    if (inTemplate) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === "`") {
        inTemplate = false;
        regexAllowed = false;
        continue;
      }
      if (ch === "$" && next === "{") {
        tplBraceStack.push(brace);
        brace++;
        inTemplate = false;
        regexAllowed = true;
        i++;
        continue;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "/" && regexAllowed) {
      inRegex = true;
      inRegexClass = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      continue;
    }
    if (ch === "{") {
      brace++;
      regexAllowed = true;
      lastWord = "";
      continue;
    }
    if (ch === "}") {
      if (brace > 0) brace--;
      if (tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === brace) {
        tplBraceStack.pop();
        inTemplate = true;
        continue;
      }
      regexAllowed = true;
      lastWord = "";
      continue;
    }
    if (ch === "(") {
      paren++;
      regexAllowed = true;
      lastWord = "";
      continue;
    }
    if (ch === ")") {
      if (paren > 0) paren--;
      regexAllowed = false;
      lastWord = "";
      continue;
    }
    if (ch === "[") {
      bracket++;
      regexAllowed = true;
      lastWord = "";
      continue;
    }
    if (ch === "]") {
      if (bracket > 0) bracket--;
      regexAllowed = false;
      lastWord = "";
      continue;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[A-Za-z0-9_$]/.test(code[end] ?? "")) end++;
      lastWord = code.slice(i, end);
      regexAllowed = REGEX_PRECEDING_KEYWORDS.has(lastWord);
      i = end - 1;
      continue;
    }
    if (/\s/.test(ch)) continue;
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      regexAllowed = false;
      lastWord = "";
      i++;
      continue;
    }
    if ("=,:;!?&|+-*%^~<>/".includes(ch)) {
      regexAllowed = true;
      lastWord = "";
      continue;
    }
    regexAllowed = false;
    lastWord = "";
  }

  return (
    inBlockComment || quote !== null || inTemplate || tplBraceStack.length > 0 || brace > 0 || paren > 0 || bracket > 0
  );
}

const SCRIPT_BLOCK_SCAN_RE = /<script\b([^>]*)>([\s\S]*?)<\/script[^>]*>/gi;
const SCRIPT_TYPE_ATTR_RE = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const JSX_LIKE_RE =
  /(?:\breturn(?:[ \t]*\([ \t]*|[ \t]+)|=>(?:[ \t]*\([ \t]*|[ \t]+)|\.render[ \t]*\([ \t]*)(?:<[A-Za-z][A-Za-z0-9._-]*[\s/>]|<>)/;

/**
 * Pure structural completeness validator for settled GenUI, HTML, SVG, and React/JSX payloads.
 * Catches truncated streams (`fenceClosed === false`), unclosed `<script>`/`<style>`/`<svg>`,
 * truncated trailing tags/comments, unbalanced critical containers, and truncated plain JS blocks.
 */
export function checkGenuiCompleteness(
  raw: string,
  opts?: {
    fenceClosed?: boolean | undefined;
    isSvg?: boolean | undefined;
    isReact?: boolean | undefined;
  },
): GenuiCompletenessResult {
  const issues: GenuiCompletenessIssue[] = [];
  const unclosedTags: string[] = [];

  if (opts?.fenceClosed === false) {
    issues.push({
      code: "unclosed_fence",
      message: "Output ended before the closing code fence arrived",
    });
  }

  if (opts?.isReact) {
    // For React/JSX fences, avoid false-positives on JSX text apostrophes or glob strings like `"src/*"`;
    // completeness relies on fence closure, non-empty source, and live sandbox compiler/runtime errors.
    const trimmed = raw.trim();
    if (!trimmed) {
      issues.push({ code: "truncated_tag", message: "Component source is empty" });
    }
    return {
      complete: issues.length === 0,
      issues,
      unclosedTags,
    };
  }

  const stabilized = stabilizeStreamingHtml(raw, { stripScripts: false, markOpenWidgets: false });
  if (stabilized.truncatedTag) {
    issues.push({
      code: "truncated_tag",
      message: "HTML ended mid-tag or inside an unclosed comment",
    });
  }
  if (stabilized.insideScript) {
    issues.push({
      code: "unclosed_script",
      message: "An inline <script> block was not closed before output ended",
    });
  }
  if (stabilized.insideStyle) {
    issues.push({
      code: "unclosed_style",
      message: "An inline <style> block was not closed before output ended",
    });
  }

  const openStrict = stabilized.openTags.filter((tag) => STRICT_STRUCTURAL_CLOSE_TAGS.has(tag));
  unclosedTags.push(...openStrict);

  if (opts?.isSvg || openStrict.includes("svg")) {
    const hasSvgOpen = /<svg[\s>]/i.test(raw);
    const hasSvgClose = /<\/svg\s*>/i.test(raw) || /<svg\b[^>]*\/\s*>/i.test(raw);
    if (openStrict.includes("svg") || (opts?.isSvg && hasSvgOpen && !hasSvgClose)) {
      issues.push({
        code: "unclosed_svg",
        message: "SVG graphic ended before </svg>",
      });
    }
  }

  const nonSvgOpen = openStrict.filter((t) => t !== "svg" && t !== "g" && t !== "defs");
  if (nonSvgOpen.length > 0) {
    issues.push({
      code: "unbalanced_tags",
      message: `Unclosed structural HTML tags: ${[...new Set(nonSvgOpen)].map((t) => `<${t}>`).join(", ")}`,
    });
  }

  // Check closed plain-JS `<script>` blocks for obvious syntax truncation.
  if (!stabilized.insideScript && stabilized.hasScripts) {
    for (const m of raw.matchAll(SCRIPT_BLOCK_SCAN_RE)) {
      const attrs = m[1] ?? "";
      const body = m[2] ?? "";
      const typeMatch = SCRIPT_TYPE_ATTR_RE.exec(attrs);
      const rawType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? "").trim().toLowerCase();
      if (rawType && rawType !== "text/javascript" && rawType !== "application/javascript" && rawType !== "module") {
        continue;
      }
      if (JSX_LIKE_RE.test(body)) continue;
      if (hasTruncatedPlainJsScript(body)) {
        issues.push({
          code: "unbalanced_script_syntax",
          message: "Inline script has unclosed braces, brackets, strings, or comments",
        });
        break;
      }
    }
  }

  return {
    complete: issues.length === 0,
    issues,
    unclosedTags,
  };
}
