// Studio commands are a closed, opt-in vocabulary. They never execute actions,
// parse free-form instructions, or reinterpret text from an imported sidecar.
import type { StudioClip, StudioSpeech, StudioTake } from "@ramulus/core";

const commands = /^剪辑标记[，,。.:：、]?(上一句重来|放大这里|保留这一段|刚才是隐私)[。.!！]?$/u;
const nearbyMs = 3000;

function command(sentence: StudioSpeech) {
  return commands.exec(sentence.text.replace(/\s/gu, ""))?.[1];
}

function replacementText(sentence: StudioSpeech) {
  // Preserve all numbers, qualifiers, case and internal punctuation.
  return sentence.text
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/[。.!！]$/u, "");
}

// The rough-cut stage makes a clip exactly spanning each VAD sentence. If
// someone has since split, re-timed, reused or edited it, leave it for review.
function isolate(clips: StudioClip[], sentence: StudioSpeech) {
  const parts = clips.filter(
    (c) => c.take === sentence.take && c.startMs < sentence.endMs && c.endMs > sentence.startMs,
  );
  const c = parts[0];
  if (
    !c ||
    parts.length !== 1 ||
    c.startMs !== sentence.startMs ||
    c.endMs !== sentence.endMs ||
    c.rate !== 1 ||
    c.caption !== sentence.text ||
    c.muted ||
    c.reason
  )
    return;
  return c;
}

function silence(clip: StudioClip, reason: string) {
  // Keep every frame (including unique demonstrations) and the original source.
  // The source speech stays in the private project as evidence for undo.
  delete clip.caption;
  clip.muted = true;
  clip.locked = true;
  clip.reason = reason;
}

function localZoom(clips: StudioClip[], sentence: StudioSpeech) {
  // Only use already verified local click framing. Never invent a position.
  let focus: StudioClip["zoom"];
  for (const clip of clips) {
    const z = clip.zoom;
    if (!z || z.scale <= 1 || clip.take !== sentence.take) continue;
    const start = clip.startMs + (z.startMs ?? 0) * clip.rate;
    const end = z.endMs === undefined ? clip.endMs : clip.startMs + z.endMs * clip.rate;
    if (start > sentence.endMs + nearbyMs || end < sentence.startMs - nearbyMs) continue;
    if (focus && Math.hypot(focus.x - z.x, focus.y - z.y) > 0.08) return;
    focus = z;
  }
  return focus;
}

export function applyStudioMarkers(
  clips: StudioClip[],
  speech: StudioSpeech[],
  takes: StudioTake[],
): { clips: StudioClip[]; warnings: string[]; private: boolean } {
  // Only native microphone recordings have a capture clock. An import can
  // contain a microphone file and still derive its text from an external SRT.
  const source = new Map(takes.filter((t) => t.mic && t.screenStartedAtMs != null).map((t) => [t.id, t]));
  const byTake = new Map<string, StudioSpeech[]>();
  for (const sentence of speech) {
    if (!source.has(sentence.take)) continue;
    // Review the entire local project before exposing any transcript or derived
    // data. This also applies to locked, hidden or previously removed spans.
    if (command(sentence) === "刚才是隐私") return { clips, warnings: ["studio_marker_private"], private: true };
    const list = byTake.get(sentence.take) ?? [];
    list.push(sentence);
    byTake.set(sentence.take, list);
  }
  const result = clips.map((c) => ({ ...c }));
  let review = false;
  for (const [id, lines] of byTake) {
    const take = source.get(id);
    if (!take || !lines.some(command)) continue;
    if (
      lines.some(
        (s, i) =>
          !(
            s.startMs >= 0 &&
            s.startMs < s.endMs &&
            s.endMs <= take.durationMs &&
            (lines[i - 1]?.endMs ?? 0) <= s.startMs
          ),
      )
    ) {
      review = true;
      continue;
    }
    // Resolve "keep" before any retake, even if the keep instruction occurs later.
    for (const intent of ["保留这一段", "上一句重来", "放大这里"]) {
      for (const [index, s] of lines.entries()) {
        if (command(s) !== intent) continue;
        const marker = isolate(result, s);
        if (!marker || marker.locked) {
          if (
            !result.some(
              (c) =>
                c.take === id &&
                c.startMs === s.startMs &&
                c.endMs === s.endMs &&
                c.muted &&
                c.locked &&
                c.reason === "studio_spoken_marker",
            )
          )
            review = true;
          continue;
        }
        if (intent === "放大这里") {
          const z = localZoom(clips, s);
          if (!z) {
            review = true;
            continue;
          }
          marker.zoom ??= { x: z.x, y: z.y, scale: z.scale };
        } else {
          const previous = lines[index - 1];
          const prior = previous && isolate(result, previous);
          if (
            !previous ||
            !prior ||
            command(previous) ||
            s.startMs - previous.endMs > nearbyMs ||
            result.indexOf(prior) >= result.indexOf(marker)
          ) {
            review = true;
            continue;
          }
          if (intent === "保留这一段") {
            prior.locked = true;
          } else {
            const next = lines[index + 1];
            const replacement = next && isolate(result, next);
            if (
              !next ||
              !replacement ||
              command(next) ||
              prior.locked ||
              replacement.locked ||
              next.startMs - s.endMs > nearbyMs ||
              result.indexOf(replacement) <= result.indexOf(marker) ||
              !replacementText(previous) ||
              replacementText(previous) !== replacementText(next) ||
              take.markers.some((ms) => ms >= prior.startMs && ms < prior.endMs)
            ) {
              review = true;
              continue;
            }
            silence(prior, "studio_verified_retake");
            replacement.locked = true;
          }
        }
        silence(marker, "studio_spoken_marker");
      }
    }
  }
  return { clips: result, warnings: review ? ["studio_marker_review"] : [], private: false };
}
