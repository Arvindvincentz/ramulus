// Canonical reasoning-effort and Fast-tier normalization shared across adapters, Host, and Workbench.
// Native Agents expose diverse dialects ("none" vs "off", "default" vs "auto", "thinking" vs "on",
// or combined "high-fast" effort tokens). Adapters normalize catalogs into this single canonical
// vocabulary and map selections back to each Agent's wire values on apply.

export const CANONICAL_EFFORT_LEVELS = [
  "off",
  "auto",
  "minimal",
  "low",
  "medium",
  "on",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;

export type CanonicalEffortLevel = (typeof CANONICAL_EFFORT_LEVELS)[number];

const CANONICAL_EFFORT_RANK: Record<CanonicalEffortLevel, number> = {
  off: 0,
  auto: 1,
  minimal: 2,
  low: 3,
  medium: 4,
  on: 5,
  high: 6,
  xhigh: 7,
  max: 8,
  ultra: 9,
};

const CANONICAL_EFFORT_ALIASES: Record<string, CanonicalEffortLevel> = {
  off: "off",
  none: "off",
  disabled: "off",
  false: "off",
  "0": "off",
  auto: "auto",
  default: "auto",
  adaptive: "auto",
  minimal: "minimal",
  min: "minimal",
  tiny: "minimal",
  lowest: "minimal",
  low: "low",
  light: "low",
  quick: "low",
  brief: "low",
  medium: "medium",
  med: "medium",
  mid: "medium",
  normal: "medium",
  standard: "medium",
  balanced: "medium",
  on: "on",
  thinking: "on",
  enabled: "on",
  true: "on",
  high: "high",
  deep: "high",
  strong: "high",
  heavy: "high",
  xhigh: "xhigh",
  extra_high: "xhigh",
  very_high: "xhigh",
  higher: "xhigh",
  extended: "xhigh",
  max: "max",
  maximum: "max",
  peak: "max",
  highest: "max",
  full: "max",
  ultra: "ultra",
  extreme: "ultra",
};

const FAST_EFFORT_SUFFIX_WORDS = ["ultrafast", "highspeed", "lightning", "priority", "fast"] as const;

function extractFastEffortBase(trimmed: string): string | null {
  const lower = trimmed.toLowerCase();
  for (const word of FAST_EFFORT_SUFFIX_WORDS) {
    if (!lower.endsWith(word) || trimmed.length <= word.length) continue;
    let cut = trimmed.length - word.length;
    const sep = trimmed.charAt(cut - 1);
    if (sep !== "-" && sep !== "_" && sep !== " ") continue;
    while (cut > 0) {
      const ch = trimmed.charAt(cut - 1);
      if (ch === "-" || ch === "_" || ch === " ") cut--;
      else break;
    }
    return cut > 0 ? trimmed.slice(0, cut) : null;
  }
  return null;
}

function normalizeAliasKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

export function isCanonicalEffortLevel(value: string): value is CanonicalEffortLevel {
  return value in CANONICAL_EFFORT_RANK;
}

/** Maps a native effort alias (e.g. "none", "default", "thinking", "extra-high") to its canonical Ramulus ID. */
export function canonicalizeEffort(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const alias = CANONICAL_EFFORT_ALIASES[normalizeAliasKey(trimmed)];
  return alias ?? trimmed;
}

/**
 * Splits a combined fast-effort token (e.g. OpenCode's "high-fast" or "ultra_fast") into its
 * canonical base effort and orthogonal `fast` flag. Unrecognized base prefixes are left intact.
 */
export function splitFastEffortToken(raw: string): { effort: string; fast: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { effort: "", fast: false };
  const baseCandidate = extractFastEffortBase(trimmed);
  if (baseCandidate) {
    const baseAlias = CANONICAL_EFFORT_ALIASES[normalizeAliasKey(baseCandidate)];
    if (baseAlias) return { effort: baseAlias, fast: true };
  }
  return { effort: canonicalizeEffort(trimmed), fast: false };
}

/** Ascending intensity sort rank for canonical effort IDs (unknown custom IDs preserve trailing order). */
export function canonicalEffortRank(effortId: string): number {
  const canonical = canonicalizeEffort(effortId);
  if (isCanonicalEffortLevel(canonical)) return CANONICAL_EFFORT_RANK[canonical];
  return 100;
}

export interface NormalizedCanonicalEfforts {
  efforts: string[];
  defaultEffort: string | null;
  supportsFast: boolean;
  defaultFast: boolean;
}

const GRADED_EFFORT_LEVELS = new Set<CanonicalEffortLevel>([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

function mapInContext(effort: string, hasGradedLevels: boolean): string {
  // When an Agent exposes `"enabled"` / `"on"` alongside graded stops (`low`/`medium`/`high`/...),
  // e.g. CodeBuddy's `"enabled"` ("On (default) — Use the model default effort"), it represents
  // automatic/default reasoning rather than a binary on/off toggle.
  if (hasGradedLevels && effort === "on") return "auto";
  return effort;
}

/**
 * Normalizes native effort options into Ramulus's canonical ascending vocabulary and factors any
 * combined `*-fast` / `*-priority` / `*-lightning` tokens into the orthogonal `supportsFast` flag.
 */
export function normalizeCanonicalEfforts(
  rawEfforts: readonly string[],
  rawDefaultEffort: string | null = null,
  options: { emptyIsAuto?: boolean } = {},
): NormalizedCanonicalEfforts {
  const parsed: Array<{ effort: string; fast: boolean }> = [];
  let supportsFast = false;
  let hasGradedLevels = false;
  for (const raw of rawEfforts) {
    if (raw === "" && options.emptyIsAuto) {
      parsed.push({ effort: "auto", fast: false });
      continue;
    }
    const split = splitFastEffortToken(raw);
    if (!split.effort) continue;
    if (split.fast) supportsFast = true;
    if (isCanonicalEffortLevel(split.effort) && GRADED_EFFORT_LEVELS.has(split.effort)) {
      hasGradedLevels = true;
    }
    parsed.push(split);
  }
  const deduped: string[] = [];
  for (const item of parsed) {
    const mapped = mapInContext(item.effort, hasGradedLevels);
    if (!deduped.includes(mapped)) deduped.push(mapped);
  }
  const efforts = deduped
    .map((val, idx) => ({ val, idx, rank: canonicalEffortRank(val) }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((entry) => entry.val);

  let defaultEffort: string | null = null;
  let defaultFast = false;
  if (rawDefaultEffort === "" && options.emptyIsAuto) {
    defaultEffort = efforts.includes("auto") ? "auto" : null;
  } else if (rawDefaultEffort !== null && rawDefaultEffort !== undefined) {
    const split = splitFastEffortToken(rawDefaultEffort);
    defaultFast = split.fast;
    const mappedDefault = mapInContext(split.effort, hasGradedLevels);
    if (mappedDefault) {
      defaultEffort = mappedDefault;
    }
  }
  return { efforts, defaultEffort, supportsFast, defaultFast };
}
