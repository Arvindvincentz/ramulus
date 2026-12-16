// Lightweight Markdown helpers for Spec: frontmatter, headings, interactive checklists,
// Mermaid syntax checks, relative doc links & workspace code anchors, and slug/role classification.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import type { SpecFileRole } from "@ramulus/core";

export interface SpecHeading {
  id: string;
  level: number;
  text: string;
  line: number;
}

export interface SpecTask {
  key: string;
  explicitId: string | null;
  text: string;
  checked: boolean;
  line: number;
  indent: number;
}

export interface SpecMermaidBlock {
  lineStart: number;
  lineEnd: number;
  diagramType: string | null;
  valid: boolean;
  error: string | null;
}

export interface ParsedSpecMarkdown {
  title: string;
  frontmatter: Record<string, unknown>;
  headings: SpecHeading[];
  tasks: SpecTask[];
  mermaidBlocks: SpecMermaidBlock[];
  words: number;
}

export interface SpecDocLink {
  raw: string;
  targetPath: string | null;
  line: number;
}

export interface SpecCodeAnchor {
  raw: string;
  targetPath: string;
  lineStart: number | null;
  lineEnd: number | null;
  line: number;
}

const SUPPORTED_MERMAID_TYPES = new Set([
  "flowchart",
  "graph",
  "sequencediagram",
  "statediagram",
  "statediagram-v2",
  "classdiagram",
  "erdiagram",
  "xychart-beta",
]);

const EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:|tel:|data:|ramulus:)/i;
const DOC_EXT_RE = /\.(?:md|mdx|markdown)$/i;
const CODE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|rs|go|py|java|kt|kts|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|zsh|bash|sql|css|scss|less|html|htm|json|jsonc|yaml|yml|toml|xml|gradle|dockerfile|prisma|graphql|proto|vue|svelte|astro)$/i;

function unquote(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    const inner = s.slice(1, -1);
    return s.startsWith('"')
      ? inner.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\")
      : inner.replace(/''/g, "'");
  }
  return s;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    return inner ? inner.split(",").map(unquote) : [];
  }
  return unquote(s);
}

function formatScalar(val: unknown): string {
  if (val === null || val === undefined) return "null";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  const str = String(val);
  if (
    str === "" ||
    /[:#[\]{}&*!|>'"%@`,?]/.test(str) ||
    /^\s|\s$/.test(str) ||
    str === "true" ||
    str === "false" ||
    str === "null" ||
    /^-?\d+(?:\.\d+)?$/.test(str)
  ) {
    return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
  }
  return str;
}

export function parseFrontmatter(src: string): {
  hasFrontmatter: boolean;
  rawBlock: string;
  data: Record<string, unknown>;
  body: string;
  bodyStartLine: number;
  eol: "\n" | "\r\n";
} {
  const eol: "\n" | "\r\n" = src.includes("\r\n") ? "\r\n" : "\n";
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(src);
  if (!match) {
    return { hasFrontmatter: false, rawBlock: "", data: {}, body: src, bodyStartLine: 1, eol };
  }
  const rawBlock = match[1] ?? "";
  const data: Record<string, unknown> = {};
  for (const line of rawBlock.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const keyMatch = /^([A-Za-z0-9_.-]+):(.*)$/.exec(line);
    if (!keyMatch?.[1]) continue;
    const rest = (keyMatch[2] ?? "").trim();
    if (rest.length > 0) data[keyMatch[1]] = parseScalar(rest);
  }
  const prefixLines = match[0].split(/\r?\n/).length - 1;
  return {
    hasFrontmatter: true,
    rawBlock,
    data,
    body: src.slice(match[0].length),
    bodyStartLine: prefixLines + 1,
    eol,
  };
}

export function updateFrontmatter(src: string, patch: Record<string, unknown>): string {
  const parsed = parseFrontmatter(src);
  const eol = parsed.eol;
  const patchKeys = Object.keys(patch).filter((k) => patch[k] !== undefined);
  if (patchKeys.length === 0) return src;
  if (!parsed.hasFrontmatter) {
    const block = patchKeys.map((k) => `${k}: ${formatScalar(patch[k])}`).join(eol);
    return `---${eol}${block}${eol}---${eol}${parsed.body}`;
  }
  const lines = parsed.rawBlock.split(/\r?\n/);
  const out: string[] = [];
  const handled = new Set<string>();
  for (const line of lines) {
    const m = /^([A-Za-z0-9_.-]+):(.*)$/.exec(line);
    if (m?.[1] && Object.hasOwn(patch, m[1])) {
      handled.add(m[1]);
      if (patch[m[1]] !== undefined) out.push(`${m[1]}: ${formatScalar(patch[m[1]])}`);
    } else {
      out.push(line);
    }
  }
  for (const key of patchKeys) {
    if (!handled.has(key)) out.push(`${key}: ${formatScalar(patch[key])}`);
  }
  return `---${eol}${out.join(eol)}${eol}---${eol}${parsed.body}`;
}

export function stringFromFrontmatter(data: Record<string, unknown>, key: string): string | null {
  const val = data[key];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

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
      .replace(/`([^`]+)`/g, "$1")
      .trim()
      .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-") || "section";
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

function countWords(text: string): number {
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
  return cjk + latin;
}

export function validateMermaidCode(code: string): {
  diagramType: string | null;
  valid: boolean;
  error: string | null;
} {
  const lines = code
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("%%"));
  if (lines.length === 0) return { diagramType: null, valid: false, error: "Empty mermaid block" };
  const token = (lines[0] ?? "").split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!SUPPORTED_MERMAID_TYPES.has(token)) {
    return {
      diagramType: token || null,
      valid: false,
      error: `Unsupported mermaid diagram type "${token}"`,
    };
  }
  for (const line of lines.slice(1)) {
    if (/<\/?(?:div|span|br|script|img|a)\b/i.test(line)) {
      return { diagramType: token, valid: false, error: "HTML tags are not permitted inside mermaid diagrams" };
    }
    const quoteCount = (line.match(/(?<!\\)"/g) ?? []).length;
    if (quoteCount % 2 !== 0) {
      return { diagramType: token, valid: false, error: `Unbalanced quotes in mermaid line: ${line.slice(0, 80)}` };
    }
  }
  return { diagramType: token, valid: true, error: null };
}

function stableTaskFingerprint(text: string): string {
  const normalized = text
    .replace(/\[#[A-Za-z0-9_-]+\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return `t_${createHash("sha256").update(normalized).digest("hex").slice(0, 10)}`;
}

export function parseSpecMarkdown(src: string, fallbackTitle = "Untitled"): ParsedSpecMarkdown {
  const fm = parseFrontmatter(src);
  const allLines = src.split(/\r?\n/);
  const startIdx = Math.max(0, fm.bodyStartLine - 1);

  const headings: SpecHeading[] = [];
  const tasks: SpecTask[] = [];
  const mermaidBlocks: SpecMermaidBlock[] = [];
  const seenSlugs = new Map<string, number>();
  const seenTaskKeys = new Map<string, number>();

  let inFence = false;
  let fenceCloseRe: RegExp | null = null;
  let fenceLang = "";
  let fenceStartLine = 0;
  let fenceLines: string[] = [];

  for (let i = startIdx; i < allLines.length; i++) {
    const lineNum = i + 1;
    const raw = allLines[i] ?? "";

    if (!inFence) {
      const openFence = /^\s*(`{3,}|~{3,})(.*)$/.exec(raw);
      if (openFence) {
        inFence = true;
        const marker = openFence[1] ?? "```";
        fenceCloseRe = new RegExp(`^\\s*${marker[0] ?? "`"}{${marker.length},}\\s*$`);
        fenceLang = (openFence[2] ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        fenceStartLine = lineNum;
        fenceLines = [];
        continue;
      }
    } else {
      if (fenceCloseRe?.test(raw)) {
        if (fenceLang === "mermaid") {
          const check = validateMermaidCode(fenceLines.join("\n"));
          mermaidBlocks.push({
            lineStart: fenceStartLine,
            lineEnd: lineNum,
            diagramType: check.diagramType,
            valid: check.valid,
            error: check.error,
          });
        }
        inFence = false;
        fenceCloseRe = null;
        fenceLang = "";
        fenceLines = [];
        continue;
      }
      fenceLines.push(raw);
      continue;
    }

    const headingMatch = /^(#{1,6})[ \t]+(\S.*)$/.exec(raw);
    if (headingMatch) {
      const level = (headingMatch[1] ?? "#").length;
      let text = (headingMatch[2] ?? "").trim();
      while (text.endsWith("#")) text = text.slice(0, -1);
      text = text.trim();
      headings.push({ id: slugifyHeading(text, seenSlugs), level, text, line: lineNum });
      continue;
    }

    const taskMatch = /^([ \t]*)[-*+][ \t]+\[([ xX])\][ \t]+(\S.*)$/.exec(raw);
    if (taskMatch) {
      const indent = (taskMatch[1] ?? "").length;
      const checked = (taskMatch[2] ?? " ").toLowerCase() === "x";
      const text = (taskMatch[3] ?? "").trim();
      const explicitId = /\[#([A-Za-z0-9_-]+)\]/.exec(text)?.[1] ?? null;
      const baseKey = explicitId ?? stableTaskFingerprint(text);
      const dup = seenTaskKeys.get(baseKey) ?? 0;
      seenTaskKeys.set(baseKey, dup + 1);
      const key = dup === 0 ? baseKey : `${baseKey}-${dup + 1}`;
      tasks.push({ key, explicitId, text, checked, line: lineNum, indent });
    }
  }

  const title =
    stringFromFrontmatter(fm.data, "title") ??
    headings.find((h) => h.level === 1)?.text ??
    headings[0]?.text ??
    fallbackTitle;

  return { title, frontmatter: fm.data, headings, tasks, mermaidBlocks, words: countWords(fm.body) };
}

/** Toggles a Markdown checklist task by key, explicit ID (`T1`), or 1-based line number. */
export function toggleSpecTask(
  src: string,
  target: { taskKey?: string; line?: number },
  checked: boolean,
): { updated: boolean; content: string; task: SpecTask | null } {
  const { tasks } = parseSpecMarkdown(src);
  const needle = target.taskKey?.replace(/^#/, "");
  const task =
    (needle ? tasks.find((t) => t.key === needle || t.explicitId === needle) : undefined) ??
    (target.line ? tasks.find((t) => t.line === target.line) : undefined) ??
    null;
  if (!task) return { updated: false, content: src, task: null };

  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  const lines = src.split(/\r?\n/);
  const idx = task.line - 1;
  const line = lines[idx];
  if (line === undefined) return { updated: false, content: src, task: null };

  const mark = checked ? "x" : " ";
  const replaced = line.replace(/^(\s*[-*+]\s+\[)[ xX](\])/, `$1${mark}$2`);
  if (replaced === line) return { updated: false, content: src, task };
  lines[idx] = replaced;
  return { updated: true, content: lines.join(eol), task: { ...task, checked } };
}

function parseLineFragment(fragment: string | null): { lineStart: number | null; lineEnd: number | null } {
  if (!fragment) return { lineStart: null, lineEnd: null };
  const m = /^L(\d+)(?:-L?(\d+))?$/i.exec(fragment.trim());
  if (!m?.[1]) return { lineStart: null, lineEnd: null };
  const start = Number.parseInt(m[1], 10);
  const end = m[2] ? Number.parseInt(m[2], 10) : start;
  if (!Number.isFinite(start) || start <= 0) return { lineStart: null, lineEnd: null };
  return { lineStart: start, lineEnd: Number.isFinite(end) && end >= start ? end : start };
}

function resolveRelativeDocPath(fromRelPath: string, rawTarget: string): string | null {
  const cleaned = rawTarget.trim().replace(/\\/g, "/");
  if (!cleaned || cleaned.startsWith("#")) return null;
  if (cleaned.startsWith("/")) {
    const normalized = posix.normalize(cleaned.replace(/^\/+/, ""));
    return normalized.startsWith("..") ? null : normalized;
  }
  const baseDir = posix.dirname(fromRelPath.replace(/\\/g, "/"));
  const joined = baseDir === "." ? cleaned : posix.join(baseDir, cleaned);
  const normalized = posix.normalize(joined);
  return normalized === ".." || normalized.startsWith("../") ? null : normalized;
}

function normalizeCodeAnchorPath(rawTarget: string): string | null {
  let cleaned = rawTarget.trim();
  if (cleaned.startsWith("code:")) cleaned = cleaned.slice("code:".length);
  cleaned = cleaned.replace(/^\/+/, "").replace(/^\.\//, "").replace(/\\/g, "/");
  if (!cleaned) return null;
  const normalized = posix.normalize(cleaned);
  return normalized === "." || normalized === ".." || normalized.startsWith("../") ? null : normalized;
}

/** Extracts relative Spec Markdown links and workspace source code anchors (ignoring fenced/inline code). */
export function extractSpecLinks(
  src: string,
  fromRelPath: string,
): {
  docLinks: SpecDocLink[];
  codeAnchors: SpecCodeAnchor[];
} {
  const fm = parseFrontmatter(src);
  const lines = src.split(/\r?\n/);
  const startIdx = Math.max(0, fm.bodyStartLine - 1);
  const docLinks: SpecDocLink[] = [];
  const codeAnchors: SpecCodeAnchor[] = [];

  let inFence = false;
  let fenceCloseRe: RegExp | null = null;

  for (let i = startIdx; i < lines.length; i++) {
    const lineNum = i + 1;
    const raw = lines[i] ?? "";
    if (!inFence) {
      const open = /^\s*(`{3,}|~{3,})/.exec(raw);
      if (open?.[1]) {
        inFence = true;
        fenceCloseRe = new RegExp(`^\\s*${open[1][0] ?? "`"}{${open[1].length},}\\s*$`);
        continue;
      }
    } else {
      if (fenceCloseRe?.test(raw)) {
        inFence = false;
        fenceCloseRe = null;
      }
      continue;
    }

    const masked = raw.replace(/`[^`]*`/g, (m) => " ".repeat(m.length));
    const mdRe = /(?<!!)\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    for (const m of masked.matchAll(mdRe)) {
      const href = (m[2] ?? "").trim();
      if (!href || href.startsWith("#") || EXTERNAL_SCHEME_RE.test(href)) continue;

      const hashIdx = href.indexOf("#");
      const rawPath = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
      const fragment = hashIdx >= 0 ? href.slice(hashIdx + 1) : null;
      const decodedPath = (() => {
        try {
          return decodeURIComponent(rawPath);
        } catch {
          return rawPath;
        }
      })();
      if (!decodedPath) continue;

      const lineRange = parseLineFragment(fragment);
      const isCodeScheme = decodedPath.startsWith("code:");
      const isDoc = !isCodeScheme && lineRange.lineStart === null && DOC_EXT_RE.test(decodedPath);
      const isCode = isCodeScheme || lineRange.lineStart !== null || (!isDoc && CODE_EXT_RE.test(decodedPath));

      if (isCode) {
        const stripped = decodedPath.replace(/^(?:\.\.\/)+/, "");
        const targetPath = normalizeCodeAnchorPath(isCodeScheme ? decodedPath : stripped);
        if (targetPath) {
          codeAnchors.push({
            raw: href,
            targetPath,
            lineStart: lineRange.lineStart,
            lineEnd: lineRange.lineEnd,
            line: lineNum,
          });
        }
        continue;
      }

      if (DOC_EXT_RE.test(decodedPath)) {
        docLinks.push({
          raw: href,
          targetPath: resolveRelativeDocPath(fromRelPath, decodedPath),
          line: lineNum,
        });
      }
    }
  }

  return { docLinks, codeAnchors };
}

export function classifySpecFileRole(relPath: string): SpecFileRole {
  const base = posix.basename(relPath.replace(/\\/g, "/")).toLowerCase();
  if (base === "proposal.md") return "proposal";
  if (base === "design.md") return "design";
  if (base === "spec.md" || base === "readme.md") return "spec";
  if (base === "tasks.md" || base === "checklist.md") return "tasks";
  return "other";
}

const ROLE_ORDER: Record<SpecFileRole, number> = {
  proposal: 0,
  design: 1,
  spec: 2,
  tasks: 3,
  other: 4,
};

export function sortSpecFiles<T extends { relPath: string; role: SpecFileRole }>(files: T[]): T[] {
  return [...files].sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.relPath.localeCompare(b.relPath));
}

export function slugifySpecName(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned.slice(0, 64) || `spec-${Date.now().toString(36)}`;
}
