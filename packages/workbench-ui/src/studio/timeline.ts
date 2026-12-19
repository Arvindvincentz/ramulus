import type { StudioClip, StudioSpeech, StudioTimeline } from "@ramulus/core";

export const duration = (clip: StudioClip) => (clip.endMs - clip.startMs) / clip.rate;

export function segments(clips: StudioClip[]) {
  let total = 0;
  const spans = clips.map((clip) => {
    const start = total;
    total += duration(clip);
    return { clip, start, end: total };
  });
  return { spans, total };
}

// Keep effects anchored to source frames when trimming and retiming. The
// renderer interprets zoom offsets in the local output clock of each clip.
export function trim(clip: StudioClip, startMs: number, endMs: number, rate = clip.rate): StudioClip {
  const { zoom, ...base } = clip;
  const next = { ...base, startMs, endMs, rate };
  if (!zoom) return next;
  const map = (ms: number) => Math.round((ms * clip.rate + clip.startMs - startMs) / rate);
  const from = Math.max(0, map(zoom.startMs ?? 0));
  const to = Math.min(duration(next), map(zoom.endMs ?? duration(clip)));
  if (from >= to) return next;
  return { ...next, zoom: { ...zoom, startMs: from, endMs: to } };
}

export function cutSpeech(clips: StudioClip[], index: number, speech: StudioSpeech, newId: string) {
  const clip = clips[index];
  if (!clip || clip.locked || clip.take !== speech.take || clip.startMs >= speech.endMs || clip.endMs <= speech.startMs)
    return clips;
  const keep: StudioClip[] = [];
  if (clip.startMs < speech.startMs) keep.push(trim(clip, clip.startMs, speech.startMs));
  if (speech.endMs < clip.endMs)
    keep.push({ ...trim(clip, speech.endMs, clip.endMs), id: keep.length ? newId : clip.id });
  if (keep.length === 0 && clips.length === 1) return clips;
  return clips.toSpliced(
    index,
    1,
    ...keep.map((part) => {
      const { caption, ...rest } = part;
      return caption && caption.includes(speech.text) ? rest : part;
    }),
  );
}

export function splitClip(clips: StudioClip[], index: number, sourceMs: number, id: string) {
  const clip = clips[index];
  if (!clip || clip.locked || sourceMs <= clip.startMs || sourceMs >= clip.endMs) return clips;
  return clips.toSpliced(index, 1, trim(clip, clip.startMs, sourceMs), { ...trim(clip, sourceMs, clip.endMs), id });
}

export type StudioHistory = { past: StudioTimeline[]; present: StudioTimeline; future: StudioTimeline[] };
export function historyOf(present: StudioTimeline): StudioHistory {
  return { past: [], present, future: [] };
}
type Adjustment = { start: StudioTimeline; adjusted: StudioTimeline };
export function edit(state: StudioHistory, action: StudioTimeline | Adjustment | "undo" | "redo"): StudioHistory {
  const { past, present, future } = state;
  if (action === "undo") {
    const prev = past.at(-1);
    return prev ? { past: past.slice(0, -1), present: prev, future: [present, ...future] } : state;
  }
  if (action === "redo") {
    const next = future[0];
    return next ? { past: [...past, present], present: next, future: future.slice(1) } : state;
  }
  // A drag previews every input but owns just one undo step. Never merge across an intervening edit.
  if ("adjusted" in action) {
    if (past.at(-1) === action.start && !future.length) return { ...state, present: action.adjusted };
    return edit(state, action.adjusted);
  }
  return action === present ? state : { past: [...past.slice(-49), present], present: action, future: [] };
}

export function position(clientX: number, clientY: number, rect: DOMRect) {
  const ratio = (value: number) => Math.max(0, Math.min(1, value));
  return {
    x: ratio((clientX - rect.left) / Math.max(1, rect.width)),
    y: ratio((clientY - rect.top) / Math.max(1, rect.height)),
  };
}

export const defaultCamera = { layout: "overlay", x: 0.96, y: 0.96, size: 0.21, zoomFactor: 0.67 } as const;

/** Resolve a position on the whole edit. Only the final right edge is inclusive while scrubbing. */
export function locate(spans: ReturnType<typeof segments>["spans"], time: number) {
  const index = spans.findIndex((s) => time < s.end);
  const i = index < 0 ? spans.length - 1 : index;
  const span = spans[i];
  if (!span) return;
  const { clip, start } = span;
  return { index: i, ms: Math.max(clip.startMs, Math.min(clip.endMs, clip.startMs + (time - start) * clip.rate)) };
}

/** Source trim and independent zoom handles share the output ruler, not the same units. */
export function dragTrim(clip: StudioClip, limit: number, edge: "left" | "right", delta: number, fps: 30 | 60) {
  const minimum = Math.min(clip.endMs - clip.startMs, Math.ceil((1000 / fps) * clip.rate));
  const d = Math.round(delta * clip.rate);
  if (clip.locked || !d) return clip;
  const left = edge === "left" ? Math.max(0, Math.min(clip.endMs - minimum, clip.startMs + d)) : clip.startMs;
  const right = edge === "right" ? Math.min(limit, Math.max(clip.startMs + minimum, clip.endMs + d)) : clip.endMs;
  return left === clip.startMs && right === clip.endMs ? clip : trim(clip, left, right);
}

export function dragZoom(clip: StudioClip, part: "left" | "right" | "move", delta: number) {
  const z = clip.zoom;
  if (!z || clip.locked || !delta) return clip;
  const length = duration(clip);
  const start = z.startMs ?? 0,
    end = z.endMs ?? length;
  const shortest = Math.min(120, end - start);
  const shift = Math.max(-start, Math.min(length - end, delta));
  const startMs =
    part === "move" ? start + shift : part === "left" ? Math.max(0, Math.min(start + delta, end - shortest)) : start;
  const endMs =
    part === "move"
      ? Math.min(length, end + shift)
      : part === "right"
        ? Math.min(length, Math.max(end + delta, start + shortest))
        : end;
  if (startMs === start && endMs === end) return clip;
  return { ...clip, zoom: { ...z, startMs, endMs } };
}

const digits = new Map<string, Intl.NumberFormat>();
export function timecode(ms: number, locale: string, centis = true) {
  const n = Math.max(0, Math.round(ms / 10));
  let format = digits.get(locale);
  if (!format) {
    format = new Intl.NumberFormat(locale, { minimumIntegerDigits: 2, useGrouping: false });
    digits.set(locale, format);
  }
  const d = format.format;
  const hours = Math.floor(n / 360000);
  return `${hours ? `${d(hours)}:` : ""}${d(Math.floor(n / 6000) % 60)}:${d(Math.floor(n / 100) % 60)}${centis ? `.${d(n % 100)}` : ""}`;
}
