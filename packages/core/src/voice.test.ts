import { describe, expect, it } from "vitest";
import {
  requiresExtendedVocabulary,
  VOICE_ASR_HOTWORDS_MAX,
  VOICE_TERM_MAX_ALIASES,
  VOICE_TERM_MAX_CHARS,
  VOICE_TERMS_MAX,
  VoiceTerm,
  VoiceTerms,
} from "./voice.ts";

describe("voice vocabulary contracts", () => {
  it("keeps regular legacy vocabularies editable and detects each extended feature", () => {
    const terms = Array.from({ length: 48 }, (_, i) => ({ term: String(i).padStart(48, "a") }));
    expect(requiresExtendedVocabulary(terms)).toBe(false);
    expect(requiresExtendedVocabulary([...terms, { term: "one more" }])).toBe(true);
    expect(requiresExtendedVocabulary([{ term: "a".repeat(49) }])).toBe(true);
    expect(requiresExtendedVocabulary([{ term: "issue", aliases: ["衣袖"] }])).toBe(true);
  });
  it("accepts the expanded limits and keeps legacy records compatible", () => {
    const terms = Array.from({ length: VOICE_TERMS_MAX }, (_, index) => ({ term: `Term-${index}` }));
    expect(VoiceTerms.safeParse(terms).success).toBe(true);
    expect(VoiceTerms.safeParse([...terms, { term: "overflow" }]).success).toBe(false);
    expect(VoiceTerm.safeParse({ term: "Legacy", pronunciation: "L E G" }).data).toEqual({
      term: "Legacy",
      pronunciation: "L E G",
    });
  });

  it("trims aliases, removes case-insensitive duplicates and excludes the canonical term", () => {
    const parsed = VoiceTerm.safeParse({
      term: "  Magpie ",
      aliases: [" Mac泰 ", "mACTAI", "Mac泰", " MAGPIE "],
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ term: "Magpie", aliases: ["Mac泰", "mACTAI"] });
    expect(VoiceTerm.parse({ term: "No aliases", aliases: ["NO ALIASES"] })).toEqual({ term: "No aliases" });
  });

  it("rejects invalid term characters and overlong aliases", () => {
    expect(VoiceTerm.safeParse({ term: "a,b" }).success).toBe(false);
    expect(VoiceTerm.safeParse({ term: "a".repeat(VOICE_TERM_MAX_CHARS + 1) }).success).toBe(false);
    expect(VoiceTerm.safeParse({ term: "valid", aliases: ["x".repeat(VOICE_TERM_MAX_CHARS + 1)] }).success).toBe(false);
    expect(
      VoiceTerm.safeParse({
        term: "valid",
        aliases: Array.from({ length: VOICE_TERM_MAX_ALIASES + 1 }, (_, i) => `a${i}`),
      }).success,
    ).toBe(false);
    expect(VOICE_ASR_HOTWORDS_MAX).toBe(64);
  });
});
