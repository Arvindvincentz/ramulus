import type { VoiceTerm } from "@ramulus/core";

const WORD_BOUNDARY_CHAR = /^[\p{Script=Latin}\p{N}_]$/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function codePointBefore(value: string, index: number): string {
  if (index <= 0) return "";
  const start = index >= 2 && (value.codePointAt(index - 2) ?? 0) > 0xffff ? index - 2 : index - 1;
  return value.slice(start, index);
}

function codePointAfter(value: string, index: number): string {
  if (index >= value.length) return "";
  const codePoint = value.codePointAt(index);
  return codePoint === undefined ? "" : String.fromCodePoint(codePoint);
}

function isWordBoundaryChar(value: string): boolean {
  return Boolean(value) && WORD_BOUNDARY_CHAR.test(value);
}

/** Keep per-word spelling alternatives for names such as "Claude C O D E". */
function textPattern(value: string, canonical: boolean): string {
  const tokens = value.split(/\s+/u).map((token) => {
    const escaped = escapeRegExp(token);
    if (!canonical) return escaped;
    const whole = escaped.replace(/([a-z])([A-Z])/g, "$1\\s*$2");
    return /^[a-z]{2,16}$/i.test(token) ? `(?:${whole}|${token.split("").join("\\s+")})` : whole;
  });
  return `^${tokens.join("\\s+")}`;
}

type CandidateKind = "canonical" | "alias";

interface Candidate {
  readonly regex: RegExp;
  readonly first: string;
  readonly output: string;
  readonly kind: CandidateKind;
  readonly entryIndex: number;
  readonly boundaryBefore: boolean;
  readonly boundaryAfter: boolean;
}

function addCandidate(buckets: Map<string, Candidate[]>, candidate: Candidate): void {
  const bucket = buckets.get(candidate.first) ?? [];
  bucket.push(candidate);
  buckets.set(candidate.first, bucket);
}

function candidateFor(source: string, output: string, kind: CandidateKind, entryIndex: number): Candidate {
  const chars = Array.from(source);
  return {
    regex: new RegExp(textPattern(source, kind === "canonical"), "iu"),
    first: codePointAfter(source, 0).toLowerCase(),
    output,
    kind,
    entryIndex,
    boundaryBefore: isWordBoundaryChar(chars[0] ?? ""),
    boundaryAfter: isWordBoundaryChar(chars.at(-1) ?? ""),
  };
}

function matchesAt(text: string, index: number, candidate: Candidate): number | null {
  if (candidate.boundaryBefore && isWordBoundaryChar(codePointBefore(text, index))) return null;
  const match = candidate.regex.exec(text.slice(index));
  if (!match?.[0]) return null;
  const end = index + match[0].length;
  if (candidate.boundaryAfter && isWordBoundaryChar(codePointAfter(text, end))) return null;
  return end;
}

function shouldReplace(candidate: Candidate, end: number, best: { candidate: Candidate; end: number } | null): boolean {
  if (!best || end > best.end) return true;
  if (end < best.end) return false;
  if (candidate.kind !== best.candidate.kind) return candidate.kind === "canonical";
  return candidate.entryIndex < best.candidate.entryIndex;
}

function bucketsFor(terms: readonly VoiceTerm[]): Map<string, Candidate[]> {
  const buckets = new Map<string, Candidate[]>();
  for (const [entryIndex, entry] of terms.entries()) {
    addCandidate(buckets, candidateFor(entry.term, entry.term, "canonical", entryIndex));
    for (const alias of entry.aliases ?? []) {
      addCandidate(buckets, candidateFor(alias, entry.term, "alias", entryIndex));
    }
  }
  return buckets;
}

// The Host reads a fresh array from SQLite for each preview. Retain just the last
// compiled dictionary per voice manager, including across equal config snapshots.
export function createDictationMatcher() {
  let key: string | undefined;
  let buckets = new Map<string, Candidate[]>();
  return (text: string, terms: readonly VoiceTerm[] | undefined) => {
    if (!terms?.length) {
      buckets.clear();
      key = undefined;
      return text;
    }
    const next = JSON.stringify(terms);
    if (next !== key) {
      buckets = bucketsFor(terms);
      key = next;
    }
    return applyDictationTerms(text, buckets);
  };
}

function applyDictationTerms(text: string, buckets: Map<string, Candidate[]>): string {
  let result = "";
  let index = 0;
  while (index < text.length) {
    const first = codePointAfter(text, index).toLowerCase();
    let best: { candidate: Candidate; end: number } | null = null;
    for (const candidate of buckets.get(first) ?? []) {
      const end = matchesAt(text, index, candidate);
      if (end !== null && shouldReplace(candidate, end, best)) best = { candidate, end };
    }
    if (best) {
      result += best.candidate.output;
      index = best.end;
    } else {
      const codePoint = text.codePointAt(index);
      const width = codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
      result += text.slice(index, index + width);
      index += width;
    }
  }
  return result;
}

/** Match whole Latin names, including spelled-out letters, without guessing near misses. */
function applySpeechTerms(text: string, terms: readonly VoiceTerm[]): string {
  const choices = [...terms].sort((a, b) => b.term.length - a.term.length);
  const branches = choices.map(({ term }) => {
    const pieces = term.split(/\s+/u).map((token) => escapeRegExp(token));
    return `(${pieces.join("\\s+")})`;
  });
  if (!branches.length) return text;
  const re = new RegExp(
    `(?<![\\p{Script=Latin}\\p{N}_])(?:${branches.join("|")})(?![\\p{Script=Latin}\\p{N}_])`,
    "giu",
  );
  return text.replace(re, (match, ...values: unknown[]) => {
    const entry = choices[values.findIndex((value) => typeof value === "string")];
    return entry?.pronunciation || match;
  });
}

export function applyVoiceTerms(text: string, terms: readonly VoiceTerm[] | undefined, mode: "dictation" | "speech") {
  if (!terms?.length) return text;
  return mode === "speech" ? applySpeechTerms(text, terms) : applyDictationTerms(text, bucketsFor(terms));
}
