// Pure deterministic query parser, time-bucket resolver and highlight range helpers for History & Search.
import type { HighlightRange, HistoryHasFlag, HistoryLifecycleFilter, HistoryTimeBucket } from "./history.ts";

export interface ParsedHistoryQuery {
  raw: string;
  /** Positive search terms (both unquoted words and quoted phrases). */
  terms: string[];
  /** Positive terms with >= 3 code points (eligible for SQLite FTS5 trigram matching). */
  longTerms: string[];
  /** Positive terms with 1-2 code points (filtered post-recall or via bounded short-query fallback). */
  shortTerms: string[];
  /** Negative exclusion terms (`-foo` / `-"exact phrase"`). */
  excludeTerms: string[];
  /** Structured qualifiers extracted from `key:value` syntax. */
  filters: {
    inSpace: string[];
    project: string[];
    workspace: string[];
    host: string[];
    executor: string[];
    model: string[];
    branch: string[];
    lifecycle: HistoryLifecycleFilter | null;
    state: string[];
    files: string[];
    has: HistoryHasFlag[];
    afterMs: number | null;
    beforeMs: number | null;
    scopes: Array<"reasoning" | "tools">;
  };
  /** Normalized canonical query string for caching / deduplication. */
  normalized: string;
}

const VALID_HAS = new Set<HistoryHasFlag>([
  "diff",
  "tool",
  "error",
  "plan",
  "attachment",
  "fork",
  "report",
  "schedule",
]);

const KNOWN_QUALIFIERS = new Set([
  "in",
  "project",
  "ws",
  "workspace",
  "host",
  "exec",
  "by",
  "agent",
  "model",
  "branch",
  "is",
  "status",
  "state",
  "file",
  "path",
  "has",
  "after",
  "since",
  "before",
  "until",
  "scope",
]);

const RELATIVE_TIME_RE = /^(\d+)([hdwm])$/i;
const ISO_DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

function codePointLen(value: string): number {
  let n = 0;
  for (const _ch of value) n += 1;
  return n;
}

/** Parses relative durations (`24h`, `7d`, `2w`, `3m`) or ISO dates (`YYYY-MM-DD`). */
export function parseTimeSpec(raw: string, now = Date.now(), tzOffsetMin = 0, isBefore = false): number | null {
  const s = raw.trim();
  if (!s) return null;
  const rel = RELATIVE_TIME_RE.exec(s);
  if (rel) {
    const amount = Number.parseInt(rel[1] ?? "0", 10);
    const unit = (rel[2] ?? "d").toLowerCase();
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const unitMs =
      unit === "h" ? 3_600_000 : unit === "d" ? 86_400_000 : unit === "w" ? 7 * 86_400_000 : 30 * 86_400_000;
    return now - amount * unitMs;
  }
  const iso = ISO_DATE_RE.exec(s);
  if (iso) {
    const y = Number.parseInt(iso[1] ?? "0", 10);
    const m = Number.parseInt(iso[2] ?? "0", 10);
    const d = Number.parseInt(iso[3] ?? "0", 10);
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    // Interpret YYYY-MM-DD in caller's local timezone (tzOffsetMin = JS Date.getTimezoneOffset(), UTC - local).
    const utcMidnight = Date.UTC(y, m - 1, d, 0, 0, 0, 0) + tzOffsetMin * 60_000;
    return isBefore ? utcMidnight + 86_400_000 - 1 : utcMidnight;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Resolves a History time bucket into `[afterMs, beforeMs]` inclusive bounds (null = unbounded). */
export function resolveTimeBucketRange(
  bucket: HistoryTimeBucket,
  now = Date.now(),
  tzOffsetMin = 0,
): { afterMs: number | null; beforeMs: number | null } {
  if (bucket === "all") return { afterMs: null, beforeMs: null };
  // Compute start of today in caller's timezone (tzOffsetMin = UTC - local, e.g. -480 for UTC+8).
  const offsetMs = tzOffsetMin * 60_000;
  const localNow = now - offsetMs;
  const localMidnight = Math.floor(localNow / 86_400_000) * 86_400_000;
  const startOfTodayUtc = localMidnight + offsetMs;
  const startOfYesterdayUtc = startOfTodayUtc - 86_400_000;

  switch (bucket) {
    case "day":
      return { afterMs: now - 86_400_000, beforeMs: null };
    case "yesterday":
      return { afterMs: startOfYesterdayUtc, beforeMs: startOfTodayUtc - 1 };
    case "week":
      return { afterMs: now - 7 * 86_400_000, beforeMs: null };
    case "month":
      return { afterMs: now - 30 * 86_400_000, beforeMs: null };
    case "older":
      return { afterMs: null, beforeMs: now - 30 * 86_400_000 - 1 };
  }
}

/** Classifies a timestamp into the buckets it belongs to (note: `day`/`week`/`month` are cumulative windows). */
export function matchingTimeBuckets(ts: number, now = Date.now(), tzOffsetMin = 0): HistoryTimeBucket[] {
  const out: HistoryTimeBucket[] = ["all"];
  const day = resolveTimeBucketRange("day", now, tzOffsetMin);
  const yesterday = resolveTimeBucketRange("yesterday", now, tzOffsetMin);
  const week = resolveTimeBucketRange("week", now, tzOffsetMin);
  const month = resolveTimeBucketRange("month", now, tzOffsetMin);
  if (day.afterMs !== null && ts >= day.afterMs) out.push("day");
  if (
    yesterday.afterMs !== null &&
    yesterday.beforeMs !== null &&
    ts >= yesterday.afterMs &&
    ts <= yesterday.beforeMs
  ) {
    out.push("yesterday");
  }
  if (week.afterMs !== null && ts >= week.afterMs) out.push("week");
  if (month.afterMs !== null && ts >= month.afterMs) out.push("month");
  if (month.afterMs !== null && ts < month.afterMs) out.push("older");
  return out;
}

interface RawToken {
  text: string;
  quoted: boolean;
  negated: boolean;
  qualifier: string | null;
}

function tokenizeQuery(input: string): RawToken[] {
  const tokens: RawToken[] = [];
  const len = input.length;
  let i = 0;

  while (i < len) {
    while (i < len && /\s/.test(input.charAt(i))) i += 1;
    if (i >= len) break;

    let negated = false;
    if (input[i] === "-" && i + 1 < len && !/\s/.test(input.charAt(i + 1))) {
      negated = true;
      i += 1;
    }

    // Quoted phrase directly (e.g. "exact phrase" or -"exact phrase")
    if (input[i] === '"') {
      i += 1;
      let buf = "";
      while (i < len && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < len && (input[i + 1] === '"' || input[i + 1] === "\\")) {
          buf += input.charAt(i + 1);
          i += 2;
        } else {
          buf += input.charAt(i);
          i += 1;
        }
      }
      if (i < len && input[i] === '"') i += 1;
      const trimmed = buf.trim();
      if (trimmed) tokens.push({ text: trimmed, quoted: true, negated, qualifier: null });
      continue;
    }

    // Read until whitespace, handling optional `key:"quoted value"`
    const start = i;
    let colonIdx = -1;
    while (i < len && !/\s/.test(input.charAt(i))) {
      if (input[i] === ":" && colonIdx === -1) {
        colonIdx = i;
        const prefix = input.slice(start, colonIdx).toLowerCase();
        if (!negated && KNOWN_QUALIFIERS.has(prefix) && i + 1 < len && input[i + 1] === '"') {
          i += 2; // skip `:"`
          let buf = "";
          while (i < len && input[i] !== '"') {
            if (input[i] === "\\" && i + 1 < len && (input[i + 1] === '"' || input[i + 1] === "\\")) {
              buf += input.charAt(i + 1);
              i += 2;
            } else {
              buf += input.charAt(i);
              i += 1;
            }
          }
          if (i < len && input[i] === '"') i += 1;
          const val = buf.trim();
          if (val) tokens.push({ text: val, quoted: true, negated: false, qualifier: prefix });
          colonIdx = -2; // sentinel: already pushed
          break;
        }
      }
      i += 1;
    }
    if (colonIdx === -2) continue;

    const rawWord = input.slice(start, i);
    if (!rawWord) continue;

    if (!negated && colonIdx > start) {
      const qual = input.slice(start, colonIdx).toLowerCase();
      const val = input.slice(colonIdx + 1, i).trim();
      if (KNOWN_QUALIFIERS.has(qual) && val.length > 0) {
        tokens.push({ text: val, quoted: false, negated: false, qualifier: qual });
        continue;
      }
    }

    // Keep original `-word` if someone wrote just a standalone qualifier-like negative or literal
    tokens.push({ text: rawWord, quoted: false, negated, qualifier: null });
  }

  return tokens;
}

function pushUnique(arr: string[], val: string): void {
  if (!arr.includes(val)) arr.push(val);
}

/** Parses free text + structured qualifiers into a normalized AST. Never throws on malformed input. */
export function parseHistoryQuery(raw: string, now = Date.now(), tzOffsetMin = 0): ParsedHistoryQuery {
  const tokens = tokenizeQuery(raw);
  const terms: string[] = [];
  const excludeTerms: string[] = [];
  const filters: ParsedHistoryQuery["filters"] = {
    inSpace: [],
    project: [],
    workspace: [],
    host: [],
    executor: [],
    model: [],
    branch: [],
    lifecycle: null,
    state: [],
    files: [],
    has: [],
    afterMs: null,
    beforeMs: null,
    scopes: [],
  };

  for (const tok of tokens) {
    if (tok.qualifier) {
      const val = tok.text;
      const low = val.toLowerCase();
      switch (tok.qualifier) {
        case "in":
          pushUnique(filters.inSpace, val);
          break;
        case "project":
          pushUnique(filters.project, val);
          break;
        case "ws":
        case "workspace":
          pushUnique(filters.workspace, val);
          break;
        case "host":
          pushUnique(filters.host, val);
          break;
        case "exec":
        case "by":
        case "agent":
          pushUnique(filters.executor, low);
          break;
        case "model":
          pushUnique(filters.model, low);
          break;
        case "branch":
          pushUnique(filters.branch, val);
          break;
        case "is":
          if (low === "archived" || low === "active") filters.lifecycle = low;
          else pushUnique(filters.state, low);
          break;
        case "status":
        case "state":
          if (low === "archived" || low === "active") filters.lifecycle = low;
          else pushUnique(filters.state, low);
          break;
        case "file":
        case "path":
          pushUnique(filters.files, val);
          break;
        case "has":
          if (VALID_HAS.has(low as HistoryHasFlag)) {
            if (!filters.has.includes(low as HistoryHasFlag)) filters.has.push(low as HistoryHasFlag);
          } else {
            pushUnique(terms, `${tok.qualifier}:${val}`);
          }
          break;
        case "after":
        case "since": {
          const ms = parseTimeSpec(val, now, tzOffsetMin, false);
          if (ms !== null) filters.afterMs = filters.afterMs === null ? ms : Math.max(filters.afterMs, ms);
          else pushUnique(terms, `${tok.qualifier}:${val}`);
          break;
        }
        case "before":
        case "until": {
          const ms = parseTimeSpec(val, now, tzOffsetMin, true);
          if (ms !== null) filters.beforeMs = filters.beforeMs === null ? ms : Math.min(filters.beforeMs, ms);
          else pushUnique(terms, `${tok.qualifier}:${val}`);
          break;
        }
        case "scope":
          if (low === "reasoning" || low === "tools") {
            if (!filters.scopes.includes(low)) filters.scopes.push(low);
          } else {
            pushUnique(terms, `${tok.qualifier}:${val}`);
          }
          break;
        default:
          break;
      }
      continue;
    }

    if (tok.negated) {
      pushUnique(excludeTerms, tok.text);
    } else {
      pushUnique(terms, tok.text);
    }
  }

  const longTerms: string[] = [];
  const shortTerms: string[] = [];
  for (const term of terms) {
    if (codePointLen(term) >= 3) longTerms.push(term);
    else shortTerms.push(term);
  }

  return {
    raw,
    terms,
    longTerms,
    shortTerms,
    excludeTerms,
    filters,
    normalized: formatHistoryQuery({ terms, excludeTerms, filters }),
  };
}

function quoteIfSpaces(v: string): string {
  return /\s/.test(v) ? `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : v;
}

/** Formats structured query parts back into canonical search box text. */
export function formatHistoryQuery(parts: {
  terms?: readonly string[];
  excludeTerms?: readonly string[];
  filters?: Partial<ParsedHistoryQuery["filters"]>;
}): string {
  const segs: string[] = [];
  const f = parts.filters;
  if (f?.lifecycle && f.lifecycle !== "all") segs.push(`is:${f.lifecycle}`);
  for (const v of f?.host ?? []) segs.push(`host:${quoteIfSpaces(v)}`);
  for (const v of f?.project ?? []) segs.push(`project:${quoteIfSpaces(v)}`);
  for (const v of f?.workspace ?? []) segs.push(`ws:${quoteIfSpaces(v)}`);
  for (const v of f?.inSpace ?? []) segs.push(`in:${quoteIfSpaces(v)}`);
  for (const v of f?.branch ?? []) segs.push(`branch:${quoteIfSpaces(v)}`);
  for (const v of f?.executor ?? []) segs.push(`exec:${quoteIfSpaces(v)}`);
  for (const v of f?.model ?? []) segs.push(`model:${quoteIfSpaces(v)}`);
  for (const v of f?.state ?? []) segs.push(`status:${quoteIfSpaces(v)}`);
  for (const v of f?.files ?? []) segs.push(`file:${quoteIfSpaces(v)}`);
  for (const v of f?.has ?? []) segs.push(`has:${v}`);
  for (const v of f?.scopes ?? []) segs.push(`scope:${v}`);
  for (const t of parts.terms ?? []) segs.push(quoteIfSpaces(t));
  for (const e of parts.excludeTerms ?? []) segs.push(`-${quoteIfSpaces(e)}`);
  return segs.join(" ").trim();
}

/** Escapes a literal term for safe SQLite FTS5 trigram MATCH quoting. */
export function escapeFts5Literal(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/** Builds a safe SQLite FTS5 `MATCH` expression from >=3-char positive terms (AND). */
export function buildFts5MatchExpr(longTerms: readonly string[]): string | null {
  const usable = longTerms.filter((t) => codePointLen(t) >= 3);
  if (usable.length === 0) return null;
  return usable.map(escapeFts5Literal).join(" AND ");
}

/** Computes sorted, non-overlapping UTF-16 `[start, end)` highlight ranges for all needle matches in `text`. */
export function computeHighlightRanges(text: string, needles: readonly string[], maxRanges = 24): HighlightRange[] {
  if (!text || needles.length === 0) return [];
  const lowText = text.toLowerCase();
  const raw: HighlightRange[] = [];

  for (const needle of needles) {
    const lowNeedle = needle.trim().toLowerCase();
    if (!lowNeedle) continue;
    let pos = 0;
    while (pos < lowText.length) {
      const idx = lowText.indexOf(lowNeedle, pos);
      if (idx === -1) break;
      raw.push([idx, idx + lowNeedle.length]);
      pos = idx + Math.max(1, lowNeedle.length);
      if (raw.length >= maxRanges * 3) break;
    }
  }

  if (raw.length === 0) return [];
  raw.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  const merged: HighlightRange[] = [];
  for (const [start, end] of raw) {
    const prev = merged[merged.length - 1];
    if (prev && start <= prev[1]) {
      if (end > prev[1]) prev[1] = end;
    } else {
      merged.push([start, end]);
      if (merged.length >= maxRanges) break;
    }
  }
  return merged;
}

/**
 * Extracts a clean, whitespace-normalized excerpt centered around the first match
 * and returns exact `[start, end)` highlight ranges relative to the excerpt.
 */
export function extractSnippetWithHighlights(
  sourceText: string,
  needles: readonly string[],
  maxLength = 220,
): { text: string; highlights: HighlightRange[]; totalMatches: number } {
  const normalized = sourceText.replace(/\s+/g, " ").trim();
  if (!normalized) return { text: "", highlights: [], totalMatches: 0 };

  const allRanges = computeHighlightRanges(normalized, needles, 100);
  const first = allRanges[0];
  if (!first) {
    const clipped = normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1).trimEnd()}…` : normalized;
    return { text: clipped, highlights: [], totalMatches: 0 };
  }
  const leadPad = Math.floor(maxLength * 0.32);
  let sliceStart = Math.max(0, first[0] - leadPad);
  let sliceEnd = Math.min(normalized.length, sliceStart + maxLength);
  if (sliceEnd - sliceStart < maxLength && sliceStart > 0) {
    sliceStart = Math.max(0, sliceEnd - maxLength);
  }

  // Snap to word/punctuation boundary gently when slicing mid-text (for ASCII words).
  if (sliceStart > 0) {
    const nextSpace = normalized.indexOf(" ", sliceStart);
    if (nextSpace !== -1 && nextSpace - sliceStart <= 14 && nextSpace < first[0]) {
      sliceStart = nextSpace + 1;
    }
  }
  if (sliceEnd < normalized.length) {
    const prevSpace = normalized.lastIndexOf(" ", sliceEnd);
    if (prevSpace > first[1] && sliceEnd - prevSpace <= 14) {
      sliceEnd = prevSpace;
    }
  }

  const prefixEllipsis = sliceStart > 0 ? "…" : "";
  const suffixEllipsis = sliceEnd < normalized.length ? "…" : "";
  const body = normalized.slice(sliceStart, sliceEnd);
  const text = `${prefixEllipsis}${body}${suffixEllipsis}`;
  const shift = prefixEllipsis.length - sliceStart;

  const highlights: HighlightRange[] = [];
  for (const [s, e] of allRanges) {
    if (e <= sliceStart || s >= sliceEnd) continue;
    const cs = Math.max(s, sliceStart) + shift;
    const ce = Math.min(e, sliceEnd) + shift;
    if (ce > cs) highlights.push([cs, ce]);
  }

  return { text, highlights, totalMatches: allRanges.length };
}
