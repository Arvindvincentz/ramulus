import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KOKORO_EN_TTS_MODEL_ID, KOKORO_TTS_MODEL_ID } from "@ramulus/core";

/** Only opt in to the two known defaults. Unrecognized languages keep the current selection. */
export async function kokoroModelForSpeech(text: string, language?: string) {
  const hint = language?.trim().toLowerCase().split(/[-_]/)[0];
  if (hint && hint !== "auto") {
    if (hint === "zh") return KOKORO_TTS_MODEL_ID;
    if (hint === "en") return KOKORO_EN_TTS_MODEL_ID;
    return null;
  }
  if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)) return null;
  if (/\p{Script=Han}/u.test(text)) return KOKORO_TTS_MODEL_ID;
  if (!/[a-z]/i.test(text)) return null;
  // Short greetings can be too brief for statistical detection.
  if (/^(?:hello|hi|hey|thanks|goodbye)\b/i.test(text.trim())) return KOKORO_EN_TTS_MODEL_ID;
  const { detect } = await import("tinyld");
  return detect(text) === "en" ? KOKORO_EN_TTS_MODEL_ID : null;
}

// Both packs include Chinese number rules. Expand English numerals before the
// rules run so an English sentence does not switch languages mid-number.
const SMALL =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " ",
  );
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

function cardinal(n: number): string {
  if (n < 20) return SMALL[n] ?? String(n);
  if (n < 100) return (TENS[Math.floor(n / 10)] ?? "") + (n % 10 ? ` ${SMALL[n % 10]}` : "");
  const unit = n < 1000 ? 100 : 1000;
  return (
    `${cardinal(Math.floor(n / unit))} ${unit === 100 ? "hundred" : "thousand"}` +
    (n % unit ? ` ${cardinal(n % unit)}` : "")
  );
}

function digits(input: string) {
  return Array.from(input, (d) => SMALL[Number(d)]).join(" ");
}

export function kokoroSpeechText(text: string, modelId: string): string {
  if (/\p{Script=Han}/u.test(text) || (modelId === KOKORO_TTS_MODEL_ID && !/[a-z]/i.test(text)))
    return text.replace(/(\d+(?:\.\d+)?)\s*[%％]/gu, "百分之$1");
  if (modelId !== KOKORO_EN_TTS_MODEL_ID) return text.replace(/(\d+(?:\.\d+)?)\s*[%％]/gu, "$1 percent");
  return text.replace(
    /(\d+)(?:\.(\d+))?(\s*[%％])?/gu,
    (_match, whole: string, fraction?: string, percent?: string) => {
      const units = whole.length > 6 || whole.startsWith("0") ? digits(whole) : cardinal(Number(whole));
      return units + (fraction ? ` point ${digits(fraction)}` : "") + (percent ? " percent" : "");
    },
  );
}

// Sherpa 2 uses a lexicon only and silently skips unknown words. Keep these
// product pronunciations separate from the downloaded dictionaries. User
// pronunciation overrides have already been applied to the input text.
const KOKORO_LEXICON = `ramulus ɹ ˈ æ m j ə l ə s
github ɡ ˈ ɪ t h ˌ ʌ b
gitlab ɡ ˈ ɪ t l ˌ æ b
worktree w ˈ ɜ ɹ k t ɹ ˌ i
openai ˈ O p ᵊ n ˌ A ˌ I
chatgpt ʧ ˈ æ t ʤ ˌ i p ˌ i t ˌ i
websocket w ˈ ɛ b s ˌ ɑ k ə t
lived l ˈ ɪ v d
else's ˈ ɛ l s ɪ z
`;

// The v1.1 Chinese pack uses a different phoneme alphabet from v1.0.
const KOKORO_ZH_LEXICON = `还得 ㄏ ㄞ 2 ㄉ ㄟ 3
还得起 ㄏ 万 2 ㄉ ㄜ 5 ㄑ ㄧ 3
`;

export function addKokoroPronunciations(modelDir: string, paths: string[], chinese: boolean) {
  // Use a stable path so the resident synthesis worker survives between chunks.
  const extra = join(modelDir, chinese ? "lexicon-ramulus-v2.txt" : "lexicon-ramulus-en-v2.txt");
  try {
    if (!existsSync(extra))
      writeFileSync(extra, chinese ? KOKORO_LEXICON + KOKORO_ZH_LEXICON : KOKORO_LEXICON, { flag: "wx", mode: 0o600 });
    paths.push(extra);
  } catch {
    // A manually provisioned read-only pack can still use its original lexicons.
  }
}
