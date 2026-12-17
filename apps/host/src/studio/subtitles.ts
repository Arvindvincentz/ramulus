// Import a plain-text transcript. Reject the entire file on ambiguity: a
// partially imported timeline could incorrectly classify speech as silence.
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_CUES = 900;
const MAX_TEXT = 1200;
const FINAL_FRAME_MS = 40;

type Cue = { take: string; startMs: number; endMs: number; text: string };

function invalid(): never {
  // Never echo a producer-controlled string, caption or path in Host errors.
  throw new Error("invalid_studio_subtitles");
}

function timestamp(value: string, vtt: boolean) {
  const match = /^(?:(\d{1,6}):)?([0-5]\d):([0-5]\d)([.,])(\d{3})$/.exec(value);
  if (!match || (vtt ? match[4] !== "." : !match[1])) invalid();
  return ((Number(match[1] ?? 0) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number(match[5]);
}

// Only accept inert layout hints from VTT. Studio computes its own safe
// placement. Timestamps, regions, script and stylesheet metadata cannot alter it.
const layout =
  /^(?:align:(?:start|center|middle|end|left|right)|(?:position|size|line):(?:100|\d{1,2})(?:\.\d{1,3})?%|line:-?\d{1,4})$/;
const metadata = /^(?:NOTE|REGION|STYLE|WEBVTT)(?:\s|$)|^X-TIMESTAMP-MAP/i;
const markup = /<\/?[a-zA-Z!?]|<\d+:|\{\\|-->/;

export function parseStudioSubtitles(text: string, take: string, durationMs: number): Cue[] {
  const duration = Math.floor(durationMs);
  if (!take.trim() || !Number.isSafeInteger(duration) || duration <= 0 || Buffer.byteLength(text, "utf8") > MAX_BYTES)
    invalid();
  const body = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // Tabs and line breaks are the only supported control characters. Reject
  // invalid UTF-8 replacement markers, unpaired surrogates and bidi overrides.
  if (/[\p{Cs}\p{Bidi_Control}\uFEFF\uFFFD\u2028\u2029]/u.test(body) || /\p{Cc}/u.test(body.replace(/[\t\n]/g, "")))
    invalid();

  const vtt = /^WEBVTT(?:[ \t]|\n|$)/.test(body);
  const result: Cue[] = [];
  let first = true;
  let block: string[] = [];
  let blockUnits = 0;

  const flush = () => {
    if (!block.length) return;
    const lines = block;
    block = [];
    blockUnits = 0;
    const head = lines[0] ?? "";
    if (first && vtt) {
      if (lines.length !== 1 || head.length > 256 || markup.test(head)) invalid();
      first = false;
      return;
    }
    first = false;
    if (vtt && /^NOTE(?:\s|$)/.test(head) && lines.every((line) => !markup.test(line))) return;
    if (metadata.test(head) || result.length >= MAX_CUES) invalid();

    let at = 0;
    if (!head.includes("-->")) {
      if (vtt ? !/^[\p{L}\p{N}_. -]{1,128}$/u.test(head) : !/^\d{1,10}$/.test(head)) invalid();
      at++;
    }
    const timing = lines[at++];
    if (!timing || timing.length > 256) invalid();
    const [from, arrow, to, ...hints] = timing.split(/[ \t]+/);
    if (!from || arrow !== "-->" || !to || hints.some((hint) => !vtt || !layout.test(hint))) invalid();
    const startMs = timestamp(from, vtt);
    const end = timestamp(to, vtt);
    // Container duration may round down by one frame. Never move a start or
    // trim overlapping dialogue to accommodate a mismatched sidecar.
    if (
      startMs >= duration ||
      end <= startMs ||
      end > duration + FINAL_FRAME_MS ||
      startMs < (result.at(-1)?.endMs ?? 0)
    )
      invalid();
    const caption = lines
      .slice(at)
      .join(" ")
      .replace(/[ \t]+/g, " ");
    if (!caption || caption.length > MAX_TEXT || markup.test(caption)) invalid();
    result.push({ take, startMs, endMs: Math.min(end, duration), text: caption });
  };

  // Bound per-cue work even for adversarial files with millions of line breaks.
  for (const match of body.matchAll(/^.*$/gm)) {
    const line = match[0].trim();
    if (!line) flush();
    else {
      blockUnits += line.length;
      if (line.length > MAX_TEXT || blockUnits > MAX_TEXT + 384) invalid();
      block.push(line);
    }
  }
  flush();
  if (result.length === 0) invalid();
  return result;
}
