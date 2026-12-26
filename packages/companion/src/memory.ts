// Strictly single-Companion private three-tier Markdown memory helpers (browser-safe; zero node:* imports):
// - Architecture invariant: memory files belong strictly to ONE Companion instance (`<companionDir>`)
//   and are never shared across Companions or Workbench agents.
// - L1 Hot (`MEMORY.md`, <= 4096 bytes): core preferences + lightweight topic index
// - L2 Warm (`memory/<topic>.md`, <= 16384 bytes): free-form Markdown with lightweight YAML frontmatter
// - L3 Cold (`memory/.archive/YYYY-MM.md`): archived expired or retired notes
// - Native Agentic Search (`rg`/`glob`/`read`) + L0 Guidance injection replace all legacy HTML-comment
//   metadata, backend substring search, and 3-gram Jaccard heuristics.
// - Preserves secret/credential scanner (11 patterns + Shannon entropy >= 3.8).
import type { CompanionMemoryFrontmatter, CompanionMemoryTier } from "@ramulus/core";
import { utf8ByteLength } from "./workspace-files.ts";

export const COMPANION_HOT_MEMORY_MAX_BYTES = 4096;
export const COMPANION_HOT_MEMORY_WARN_BYTES = 3584; // 3.5 KiB soft threshold for silent organize
export const COMPANION_WARM_MEMORY_MAX_BYTES = 16_384;
export const COMPANION_WARM_MEMORY_WARN_BYTES = 14_336; // 14 KiB soft threshold for silent organize

const UNSAFE_SEGMENT = /(?:^|\/)\.\.(?:\/|$)|[<>:"|?*\0\\]/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Normalizes a topic name or memory path into `memory/<slug>.md`.
 * Rejects traversal, nested subdirectories and empty stems.
 */
export function normalizeMemoryPath(input: string): string | null {
  const trimmed = input.trim().replace(/^\/+/, "");
  if (!trimmed || UNSAFE_SEGMENT.test(trimmed)) return null;
  const withoutPrefix = trimmed.startsWith("memory/") ? trimmed.slice("memory/".length) : trimmed;
  if (!withoutPrefix || withoutPrefix.includes("/")) return null;
  const stem = withoutPrefix.replace(/\.md$/i, "").trim();
  if (!stem || stem === "." || stem === ".." || stem.startsWith(".")) return null;
  let clean = stem.replace(/\s+/g, "-").replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]+/g, "-");
  while (clean.startsWith("-")) clean = clean.slice(1);
  while (clean.endsWith("-")) clean = clean.slice(0, -1);
  if (!clean) return null;
  return `memory/${clean}.md`;
}

/** Normalizes any 3-tier memory file path (`MEMORY.md`, `memory/<topic>.md`, `memory/.archive/YYYY-MM.md`). */
export function normalizeMemoryFilePath(input: string): string | null {
  const trimmed = input.trim().replace(/^\/+/, "");
  if (!trimmed || UNSAFE_SEGMENT.test(trimmed)) return null;
  if (trimmed.toUpperCase() === "MEMORY.MD") return "MEMORY.md";
  const archiveMatch = /^memory\/\.archive\/(\d{4}-\d{2})(?:\.md)?$/i.exec(trimmed);
  if (archiveMatch?.[1]) return `memory/.archive/${archiveMatch[1]}.md`;
  return normalizeMemoryPath(trimmed);
}

export function inferMemoryTier(filePath: string): CompanionMemoryTier {
  if (filePath === "MEMORY.md") return "hot";
  if (filePath.startsWith("memory/.archive/")) return "archive";
  return "warm";
}

export function inferMemoryTopic(filePath: string): string {
  if (filePath === "MEMORY.md") return "core";
  const base = filePath.split("/").pop() ?? filePath;
  return base.replace(/\.md$/i, "") || "notes";
}

// ── Secret & Credential Scanner ───────────────────────────────────────────────

const KNOWN_SECRET_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: "aws_access_key", regex: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { label: "openai_key", regex: /(?<![A-Za-z0-9])sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: "anthropic_key", regex: /(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{16,}\b/ },
  { label: "github_token", regex: /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { label: "slack_token", regex: /(?<![A-Za-z0-9])xox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { label: "google_api_key", regex: /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}\b/ },
  { label: "stripe_key", regex: /(?<![A-Za-z0-9])[rs]k_(?:live|test)_[0-9a-zA-Z]{16,}\b/ },
  { label: "bearer_token", regex: /(?<![A-Za-z0-9])Bearer\s+[A-Za-z0-9._~+/=-]{16,}(?![A-Za-z0-9._~+/=-])/i },
  {
    label: "jwt",
    regex: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*(?![A-Za-z0-9_-])/,
  },
  { label: "pem_private_key", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: "url_embedded_creds", regex: /\bhttps?:\/\/[^\s:/@]+:[^\s/@]+@[^\s/]+/i },
];

const SENSITIVE_LABEL_RE =
  /(?:(?<![A-Za-z0-9])(?:[a-z0-9]+[_-])?key(?![A-Za-z0-9])|secret|token|password|passwd|pwd|cookie|authorization|auth[_-]?header|credential|密钥|密码|令牌|口令)/i;

const MULTI_SEGMENT_PATH_RE = /^\/?[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/;

export function shannonEntropy(value: string): number {
  if (!value.length) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = value.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export type SecretScanResult = { ok: true } | { ok: false; code: "secret_rejected"; reason: string; matches: string[] };

export function scanMemorySecrets(text: string): SecretScanResult {
  const matches: string[] = [];
  for (const { label, regex } of KNOWN_SECRET_PATTERNS) {
    if (regex.test(text)) {
      matches.push(label);
    }
  }
  // High-entropy token (>= 20 chars, >= 3.8 Shannon bits/char, including dot-separated tokens) near sensitive labels
  const candidateRe = /[A-Za-z0-9+/=_.-]{20,}/g;
  for (const match of text.matchAll(candidateRe)) {
    const token = match[0];
    if (token.includes("/") && MULTI_SEGMENT_PATH_RE.test(token)) continue;
    const idx = match.index ?? 0;
    const contextStart = Math.max(0, idx - 48);
    const contextEnd = Math.min(text.length, idx + token.length + 24);
    const windowText = text.slice(contextStart, contextEnd);
    if (SENSITIVE_LABEL_RE.test(windowText) && shannonEntropy(token) >= 3.8) {
      if (!matches.includes("high_entropy_secret")) matches.push("high_entropy_secret");
    }
  }
  if (matches.length > 0) {
    return {
      ok: false,
      code: "secret_rejected",
      reason: `Refused to store sensitive credential or high-entropy secret (${matches.join(", ")}).`,
      matches,
    };
  }
  return { ok: true };
}

// ── Lightweight YAML Frontmatter & Free-Form Markdown ─────────────────────────

export interface ParsedMemoryFile {
  frontmatter: CompanionMemoryFrontmatter;
  body: string;
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      return s.startsWith('"') ? JSON.parse(s) : s.slice(1, -1);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

export function parseMemoryFrontmatter(markdown: string): ParsedMemoryFile {
  const normalized = markdown.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { frontmatter: {}, body: normalized.trim() };
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  const split = endIdx >= 0 ? endIdx : normalized.endsWith("\n---") ? normalized.length - 4 : -1;
  if (split < 0) {
    return { frontmatter: {}, body: normalized.trim() };
  }
  const rawYaml = normalized.slice(4, split);
  const body = (endIdx >= 0 ? normalized.slice(split + 5) : "").trim();
  const frontmatter: CompanionMemoryFrontmatter = {};
  for (const line of rawYaml.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const val = unquoteYamlScalar(line.slice(colon + 1));
    if (!val) continue;
    if (key === "title") frontmatter.title = val.slice(0, 160);
    else if (key === "updated" && ISO_DATE_RE.test(val)) frontmatter.updated = val;
    else if (key === "pinned") frontmatter.pinned = val === "true";
    else if (key === "expires" && ISO_DATE_RE.test(val)) frontmatter.expires = val;
  }
  return { frontmatter, body };
}

function formatYamlValue(val: string): string {
  if (/[:#\n"'`[\]{}]/.test(val) || /^\s|\s$/.test(val)) {
    return JSON.stringify(val);
  }
  return val;
}

export function renderMemoryFrontmatter(frontmatter: CompanionMemoryFrontmatter, body: string): string {
  const lines: string[] = [];
  if (frontmatter.title?.trim()) lines.push(`title: ${formatYamlValue(frontmatter.title.trim())}`);
  if (frontmatter.updated && ISO_DATE_RE.test(frontmatter.updated)) lines.push(`updated: ${frontmatter.updated}`);
  if (frontmatter.pinned) lines.push("pinned: true");
  if (frontmatter.expires && ISO_DATE_RE.test(frontmatter.expires)) lines.push(`expires: ${frontmatter.expires}`);
  const cleanBody = body.replace(/\r\n/g, "\n").trim();
  if (lines.length === 0) {
    return cleanBody ? `${cleanBody}\n` : "";
  }
  const fm = `---\n${lines.join("\n")}\n---`;
  return cleanBody ? `${fm}\n\n${cleanBody}\n` : `${fm}\n`;
}

export function memoryTitleFromContent(path: string, content: string): string {
  const parsed = parseMemoryFrontmatter(content);
  if (parsed.frontmatter.title?.trim()) return parsed.frontmatter.title.trim();
  const heading = /^#\s+(.+?)\s*$/m.exec(parsed.body)?.[1]?.trim();
  if (heading) return heading;
  return inferMemoryTopic(path);
}

export function extractMemorySummary(content: string, maxLen = 140): string {
  const { body } = parseMemoryFrontmatter(content);
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line
      .replace(/^[-*+]\s+/, "")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[*_`~]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!stripped) continue;
    return stripped.length > maxLen ? `${stripped.slice(0, maxLen - 1)}…` : stripped;
  }
  return "";
}

export function renderDefaultMemoryMd(): string {
  return "# Memory\n\n## Core Preferences\n\n## Topics\n";
}

export function isMemoryFileExpired(frontmatter: CompanionMemoryFrontmatter, todayIso: string): boolean {
  return Boolean(frontmatter.expires && ISO_DATE_RE.test(frontmatter.expires) && frontmatter.expires < todayIso);
}

// ── MEMORY.md Topic Index Maintenance ─────────────────────────────────────────

const TOPIC_SECTION_RE = /^##\s+(?:Topics|Topic Index|主题索引|主题)\s*$/im;

/** Keep the managed index out of the preference editor. Custom Markdown stays editable as written. */
export function memoryPreferenceSection(markdown: string) {
  const text = markdown.replace(/\r\n/g, "\n");
  const header = /^# Memory\n+## (?:Core Preferences|核心偏好)\n/i.exec(text)?.[0];
  const start = TOPIC_SECTION_RE.exec(text)?.index;
  if (!header || start === undefined || start < header.length) return null;
  const content = text.slice(header.length, start);
  if (/^## /m.test(content)) return null;
  return {
    content: content.trim(),
    replace: (edited: string) => header + (edited.trim() ? `${edited.trim()}\n\n` : "\n") + text.slice(start),
  };
}

export function upsertMemoryIndexEntry(
  memoryMd: string,
  entry: { relPath: string; topic: string; summary: string; keywords?: readonly string[] },
): string {
  const normalized = (memoryMd || renderDefaultMemoryMd()).replace(/\r\n/g, "\n");
  const kwSuffix = entry.keywords && entry.keywords.length > 0 ? ` (${entry.keywords.join(" / ")})` : "";
  const bullet = `- [${entry.topic}](${entry.relPath}) — ${entry.summary.trim()}${kwSuffix}`;
  const escapedPath = entry.relPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const existingLineRe = new RegExp(`^[-*]\\s+\\[[^\\]]+\\]\\(${escapedPath}\\).*$`, "m");

  if (existingLineRe.test(normalized)) {
    const replaced = normalized.replace(existingLineRe, bullet);
    return replaced.endsWith("\n") ? replaced : `${replaced}\n`;
  }

  const sectionMatch = TOPIC_SECTION_RE.exec(normalized);
  if (sectionMatch && sectionMatch.index !== undefined) {
    const afterHeader = sectionMatch.index + sectionMatch[0].length;
    const rest = normalized.slice(afterHeader);
    const nextH2 = /\n##\s+/.exec(rest);
    if (nextH2 && nextH2.index !== undefined) {
      const beforeNext = normalized.slice(0, afterHeader + nextH2.index).trimEnd();
      const tail = normalized.slice(afterHeader + nextH2.index);
      return `${beforeNext}\n${bullet}\n${tail.startsWith("\n") ? tail : `\n${tail}`}`;
    }
    return `${normalized.trimEnd()}\n${bullet}\n`;
  }

  return `${normalized.trimEnd()}\n\n## Topics\n${bullet}\n`;
}

export function removeMemoryIndexEntry(memoryMd: string, relPath: string): string {
  const normalized = memoryMd.replace(/\r\n/g, "\n");
  const escapedPath = relPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lineRe = new RegExp(`^[-*]\\s+\\[[^\\]]+\\]\\(${escapedPath}\\).*$\\n?`, "gm");
  return normalized.replace(lineRe, "");
}

/** Only objective protection rules belong here. The Companion interprets user intent in context. */
export type MemoryRiskFinding = {
  kind: "mass_delete" | "pinned_edit" | "secret_rejected";
  summary: string;
};

export function detectMemoryChangeRisk(input: {
  relPath: string;
  prevContent: string;
  nextContent: string;
  automated: boolean;
}): MemoryRiskFinding | null {
  const scan = scanMemorySecrets(input.nextContent);
  if (!scan.ok) {
    return {
      kind: "secret_rejected",
      summary: scan.reason,
    };
  }

  const prevParsed = parseMemoryFrontmatter(input.prevContent);
  const nextParsed = parseMemoryFrontmatter(input.nextContent);

  if (input.automated && prevParsed.frontmatter.pinned && input.prevContent.trim() !== input.nextContent.trim()) {
    return {
      kind: "pinned_edit",
      summary: "Leave pinned memory in place during maintenance",
    };
  }

  const prevBytes = utf8ByteLength(prevParsed.body);
  const nextBytes = utf8ByteLength(nextParsed.body);
  if (input.automated && prevBytes >= 200 && nextBytes < prevBytes * 0.5) {
    return {
      kind: "mass_delete",
      summary: `Skipped a large deletion in ${input.relPath} (${prevBytes} B to ${nextBytes} B)`,
    };
  }

  return null;
}
