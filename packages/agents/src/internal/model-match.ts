import { canonicalizeEffort, isCanonicalEffortLevel, type ModelOption } from "@ramulus/core";
import { arr, type JsonObject, obj, str } from "./json.ts";

/** Native catalogs can advertise the same Fast mode through several fields. Only expose the capability. */
export function nativeFastSupport(model: JsonObject): boolean | undefined {
  if (model.supportsFast === true || model.supportsFastMode === true) return true;
  if (model.supportsFast === false || model.supportsFastMode === false) return false;
  const sources = [model.serviceTiers, model.additionalSpeedTiers, model.supportedServiceTiers];
  if (!sources.some(Array.isArray)) return undefined;
  return sources.flatMap(arr).some((tier) => {
    const info = obj(tier);
    const value = str(tier) || str(info.id) || str(info.value) || str(info.name);
    return /^(fast|priority|ultrafast|highspeed|turbo|lightning)$/i.test(value.trim());
  });
}

const POSITIVE_GRADED_RANK: Readonly<Record<string, number>> = {
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
  ultra: 7,
};

/**
 * Resolves a requested model ID against an advertised list of wire model IDs:
 * 1. Exact match
 * 2. Unique case-insensitive exact match
 * 3. Unique slash-delimited suffix / prefix-stripped match
 *    (e.g. `gpt-6.1-terra` or `codex/gpt-6.1-terra` <-> `magpie/codex/gpt-6.1-terra`,
 *    or `codex/gpt-6.1-terra` -> `gpt-6.1-terra`).
 */
export function matchWireModelId(requested: string, candidates: readonly string[]): string | null {
  const trimmed = requested.trim();
  if (!trimmed || candidates.length === 0) return null;

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    unique.push(candidate);
  }
  if (unique.length === 0) return null;

  const exact = unique.find((c) => c === trimmed);
  if (exact) return exact;

  const reqLower = trimmed.toLowerCase();
  const ciMatches = unique.filter((c) => c.toLowerCase() === reqLower);
  if (ciMatches.length === 1) return ciMatches[0] ?? null;

  const suffixMatches = unique.filter((c) => {
    const candLower = c.toLowerCase();
    return (
      candLower.endsWith(`/${reqLower}`) ||
      candLower.endsWith(`:${reqLower}`) ||
      reqLower.endsWith(`/${candLower}`) ||
      reqLower.endsWith(`:${candLower}`)
    );
  });
  if (suffixMatches.length === 1) return suffixMatches[0] ?? null;

  return null;
}

/** Matches a requested model ID against a catalog of `ModelOption` entries. */
export function matchModelOption(requested: string, catalog: readonly ModelOption[]): ModelOption | null {
  const matchedId = matchWireModelId(
    requested,
    catalog.map((m) => m.id),
  );
  if (!matchedId) return null;
  return catalog.find((m) => m.id === matchedId) ?? null;
}

/**
 * Clamps a canonical Ramulus effort level to the nearest supported effort token in `supported`.
 * Returns `null` when `requested` is not a canonical effort level, when `requested` is `"auto"`
 * and `"auto"` is absent from `supported` (allowing callers to leave the default untouched), or
 * when `supported` has no mappable canonical levels.
 */
export function clampCanonicalEffort(
  requested: string,
  supported: readonly string[],
  options?: { preferHigherOnTie?: boolean },
): string | null {
  const canonical = canonicalizeEffort(requested);
  if (!canonical || !isCanonicalEffortLevel(canonical)) return null;

  const entries: Array<{ raw: string; canonical: string }> = [];
  const seenCanonical = new Set<string>();
  for (const raw of supported) {
    const norm = canonicalizeEffort(raw);
    if (!norm || seenCanonical.has(norm)) continue;
    seenCanonical.add(norm);
    entries.push({ raw, canonical: norm });
  }
  if (entries.length === 0) return null;

  const exact = entries.find((e) => e.canonical === canonical);
  if (exact) return exact.raw;

  if (canonical === "auto") return null;

  const graded = entries
    .map((e) => ({ ...e, rank: POSITIVE_GRADED_RANK[e.canonical] }))
    .filter((e): e is { raw: string; canonical: string; rank: number } => e.rank !== undefined);

  if (canonical === "on") {
    for (const preferred of ["medium", "high", "low"]) {
      const hit = graded.find((e) => e.canonical === preferred);
      if (hit) return hit.raw;
    }
    if (graded.length > 0) {
      return graded.reduce((best, cur) => (Math.abs(cur.rank - 3) < Math.abs(best.rank - 3) ? cur : best)).raw;
    }
    return entries.find((e) => e.canonical === "auto")?.raw ?? null;
  }

  if (canonical === "off") {
    if (graded.length > 0) {
      return graded.reduce((best, cur) => (cur.rank < best.rank ? cur : best)).raw;
    }
    return entries.find((e) => e.canonical === "auto")?.raw ?? null;
  }

  const targetRank = POSITIVE_GRADED_RANK[canonical];
  if (targetRank !== undefined) {
    if (graded.length > 0) {
      const preferHigher = options?.preferHigherOnTie === true;
      return graded.reduce((best, cur) => {
        const curDist = Math.abs(cur.rank - targetRank);
        const bestDist = Math.abs(best.rank - targetRank);
        if (curDist < bestDist) return cur;
        if (curDist === bestDist && (preferHigher ? cur.rank > best.rank : cur.rank < best.rank)) {
          return cur;
        }
        return best;
      }).raw;
    }
    const binaryOn = entries.find((e) => e.canonical === "on");
    if (binaryOn) return binaryOn.raw;
    return entries.find((e) => e.canonical === "auto")?.raw ?? null;
  }

  return null;
}
