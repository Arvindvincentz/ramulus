import type { VoiceTerm } from "@ramulus/core";

const WORD_BOUNDARY_CHAR = /^[\p{Script=Latin}\p{N}_]$/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function firstCodePoint(value: string): string {
  return Array.from(value)[0] ?? "";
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

/** Build a case-insensitive pattern while treating every whitespace run as equivalent. */
function textPattern(value: string, allowCamelCaseSpacing: boolean): string {
  const chars = Array.from(value);
  let result = "";
  let previous = "";
  for (const char of chars) {
    if (/\s/u.test(char)) {
      if (!result.endsWith("\\s+")) result += "\\s+";
      previous = char;
      continue;
    }
    if (allowCamelCaseSpacing && /^[a-z]$/u.test(previous) && /^[A-Z]$/u.test(char) && !result.endsWith("\\s+")) {
      result += "\\s*";
    }
    result += escapeRegExp(char);
    previous = char;
  }
  return `^${result}`;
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

function candidateFor(
  source: string,
  output: string,
  kind: CandidateKind,
  entryIndex: number,
  allowCamelCaseSpacing: boolean,
): Candidate {
  const chars = Array.from(source);
  return {
    regex: new RegExp(textPattern(source, allowCamelCaseSpacing), "iu"),
    first: firstCodePoint(source).toLowerCase(),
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

function addCanonicalCandidates(buckets: Map<string, Candidate[]>, entry: VoiceTerm, entryIndex: number): void {
  addCandidate(buckets, candidateFor(entry.term, entry.term, "canonical", entryIndex, true));
  const tokens = entry.term.split(/\s+/u);
  if (tokens.length === 0 || !tokens.every((token) => /^[a-z]{2,16}$/iu.test(token))) return;
  // Preserve the legacy normalization for names such as `type script` and initialisms.
  const spaced = tokens.join(" ");
  if (spaced !== entry.term) addCandidate(buckets, candidateFor(spaced, entry.term, "canonical", entryIndex, false));
  const spelled = tokens.map((token) => token.split("").join(" ")).join(" ");
  addCandidate(buckets, candidateFor(spelled, entry.term, "canonical", entryIndex, false));
}

const matcherCache = new WeakMap<readonly VoiceTerm[], Map<string, Candidate[]>>();

function bucketsFor(terms: readonly VoiceTerm[]): Map<string, Candidate[]> {
  const cached = matcherCache.get(terms);
  if (cached) return cached;
  const buckets = new Map<string, Candidate[]>();
  for (const [entryIndex, entry] of terms.entries()) {
    addCanonicalCandidates(buckets, entry, entryIndex);
    for (const alias of entry.aliases ?? []) {
      addCandidate(buckets, candidateFor(alias, entry.term, "alias", entryIndex, false));
    }
  }
  matcherCache.set(terms, buckets);
  return buckets;
}

function applyDictationTerms(text: string, terms: readonly VoiceTerm[]): string {
  const buckets = bucketsFor(terms);

  let result = "";
  let index = 0;
  while (index < text.length) {
    const first = firstCodePoint(text.slice(index, index + 2)).toLowerCase();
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
  return mode === "speech" ? applySpeechTerms(text, terms) : applyDictationTerms(text, terms);
}
