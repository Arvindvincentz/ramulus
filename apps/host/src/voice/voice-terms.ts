import type { VoiceTerm } from "@ramulus/core";

/** Match whole Latin names, including spelled-out letters, without guessing near misses.
 * A single pass keeps pronunciations from recursively replacing other names. */
export function applyVoiceTerms(text: string, terms: readonly VoiceTerm[] | undefined, mode: "dictation" | "speech") {
  if (!terms?.length) return text;
  const choices = [...terms].sort((a, b) => b.term.length - a.term.length);
  const branches = choices.map(({ term }) => {
    const pieces = term.split(/\s+/).map((token) => {
      const escaped = token.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
      const whole = mode === "dictation" ? escaped.replace(/([a-z])([A-Z])/g, "$1\\s*$2") : escaped;
      if (mode === "dictation" && /^[a-z]{2,16}$/i.test(token)) return `(?:${whole}|${token.split("").join("\\s+")})`;
      return whole;
    });
    return `(${pieces.join("\\s+")})`;
  });
  const re = new RegExp(
    `(?<![\\p{Script=Latin}\\p{N}_])(?:${branches.join("|")})(?![\\p{Script=Latin}\\p{N}_])`,
    "giu",
  );
  return text.replace(re, (match, ...values: unknown[]) => {
    const entry = choices[values.findIndex((value) => typeof value === "string")];
    return mode === "speech" ? entry?.pronunciation || match : (entry?.term ?? match);
  });
}
