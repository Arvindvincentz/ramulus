import type { StudioClip, StudioTimeline } from "./studio.ts";

export const studioPointerLimit = 32 * 1024 * 1024;
export type CursorGlyph = "arrow" | "hand" | "text";
type Smoothing = NonNullable<StudioTimeline["cursorEffects"]>["smoothing"];
export interface Point {
  shape?: CursorGlyph;
  ms: number;
  x: number;
  y: number;
  kind: "move" | "down" | "up";
}
export type Sample = Point | { kind: "leave"; ms: number };

export function parseStudioPointer(text: string): Sample[] {
  const samples: Sample[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const event = JSON.parse(line) as Sample;
    if (!Number.isSafeInteger(event.ms) || event.ms < (samples.at(-1)?.ms ?? 0))
      throw new Error("studio_events_invalid");
    if (event.kind === "leave") {
      samples.push({ kind: "leave", ms: event.ms });
    } else if (
      (event.kind === "down" || event.kind === "move" || event.kind === "up") &&
      Number.isFinite(event.x) &&
      Number.isFinite(event.y) &&
      event.x >= 0 &&
      event.y >= 0 &&
      event.x <= 1 &&
      event.y <= 1
    ) {
      const { shape } = event;
      if (shape !== undefined && shape !== "arrow" && shape !== "hand" && shape !== "text")
        throw new Error("studio_events_invalid");
      samples.push({ kind: event.kind, x: event.x, y: event.y, ms: event.ms, ...(shape ? { shape } : {}) });
    } else throw new Error("studio_events_invalid");
  }
  return samples;
}

type Mask = NonNullable<StudioClip["masks"]>[number];
function touches(mask: Mask, a: Point, b: Point) {
  // The bounding box is conservative, including when adjacent samples are on
  // opposite sides of the same protected region.
  return (
    Math.min(a.x, b.x) <= mask.x + mask.width &&
    Math.max(a.x, b.x) >= mask.x &&
    Math.min(a.y, b.y) <= mask.y + mask.height &&
    Math.max(a.y, b.y) >= mask.y
  );
}

export function studioClipPointer(samples: Sample[], clip: Pick<StudioClip, "startMs" | "endMs" | "masks">) {
  function lowerBound(ms: number) {
    let l = 0,
      r = samples.length;
    while (l < r) {
      const i = (l + r) >>> 1;
      if ((samples[i]?.ms ?? Infinity) < ms) l = i + 1;
      else r = i;
    }
    return l;
  }
  const masks = clip.masks?.filter((m) => m.kind === "cover") ?? [];
  const events = samples
    .slice(lowerBound(clip.startMs), lowerBound(clip.endMs))
    .map((e): Sample => (e.kind !== "leave" && masks.some((m) => touches(m, e, e)) ? { ms: e.ms, kind: "leave" } : e));
  const clicks = events.filter((s): s is Point => s.kind === "down");
  const boundaries = events.filter((e) => e.kind !== "move").map((e) => e.ms);
  return { events, clicks, masks, boundaries };
}

export type ClipPointer = ReturnType<typeof studioClipPointer>;

function continuous(a: Sample | undefined, b: Point, masks: Mask[]): a is Point {
  return (
    !!a &&
    a.kind !== "leave" &&
    Math.abs(a.ms - b.ms) <= 50 &&
    Math.hypot(a.x - b.x, a.y - b.y) < 0.2 &&
    !masks.some((m) => touches(m, a, b))
  );
}

export function studioCursorSize(w: number, h: number, screenWidth: number, scale = 1) {
  const size = Math.min(384, Math.max(14, Math.min(w, h) * 0.046 * scale, (14 * w) / screenWidth));
  return 2 * Math.floor(size / 2);
}

// Symmetric time-weighted averages remove small reversals without adding a
// trailing delay. Each pair estimates the position at the actual sample time,
// so even an uneven sampling cadence preserves straight constant-speed moves.
// Limit the window to seven neighbours per side even for dense input files.
function soften(events: Sample[], index: number, point: Point, masks: Mask[], radius: number): Point {
  let x = point.x,
    y = point.y,
    total = 1;
  let left = point,
    right = point;
  for (let k = 1; k <= 7; k++) {
    const a = events[index - k],
      b = events[index + k];
    if (!continuous(a, left, masks) || !continuous(b, right, masks)) break;
    const before = point.ms - a.ms,
      after = b.ms - point.ms;
    const span = Math.max(before, after);
    if (
      before <= 0 ||
      after <= 0 ||
      span >= radius ||
      masks.some((m) => touches(m, a, b) || touches(m, a, point) || touches(m, point, b))
    )
      break;
    const weight = 1 + Math.cos((Math.PI * span) / radius);
    x += (weight * (a.x * after + b.x * before)) / (before + after);
    y += (weight * (a.y * after + b.y * before)) / (before + after);
    total += weight;
    if (a.kind !== "move" || b.kind !== "move") break;
    left = a;
    right = b;
  }
  if (total === 1) return point;
  const candidate = { ...point, x: x / total, y: y / total };
  return masks.some((mask) => touches(mask, point, candidate)) ? point : candidate;
}

// Index activity once per clip. Preview seeks (including backward scrubbing)
// and sequential export use the same output-frame boundaries and click pins.
export function studioPointerSampler(track: ClipPointer, w: number, h: number, smooth = true, level?: Smoothing) {
  const radius = level === "light" ? 36 : level === "strong" ? 112 : 66;
  const { events, masks } = track;
  const held = new Uint8Array(events.length);
  let press = -1;
  const points = events.map((p, i) => {
    // An interrupted track can be missing its release. Follow recorded
    // drags exactly, but suppress idle hiding only for a verified hold.
    if (p.kind === "up" && press >= 0) held.fill(2, press, i);
    if (p.kind !== "move") press = p.kind === "down" ? i : -1;
    held[i] = Number(press >= 0);
    // During a drag the content under the hotspot has already been filmed.
    // Keep it aligned, including fast direction changes and long holds.
    return smooth && press < 0 && p.kind === "move" ? soften(events, i, p, masks, radius) : p;
  });

  const activity = new Float64Array(points.length);
  let last: Point | undefined;
  for (const [i, p] of points.entries()) {
    if (p.kind === "leave") last = undefined;
    else if (p.kind !== "move" || !last || Math.hypot((last.x - p.x) * w, (last.y - p.y) * h) >= 1) last = p;
    activity[i] = last?.ms ?? -Infinity;
  }
  return (clip: StudioClip, frame: number, settings: Pick<StudioTimeline, "fps" | "cursorHideIdle">) => {
    const step = (1000 * clip.rate) / settings.fps;
    const now = clip.startMs + frame * step;
    let lo = 0,
      hi = points.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((points[mid]?.ms ?? Infinity) <= now) lo = mid + 1;
      else hi = mid;
    }
    const cursor = lo - 1;
    const lastActivity = activity[cursor] ?? -Infinity;
    let edge: Point | undefined;
    for (let i = cursor; i >= 0; i--) {
      const p = points[i];
      if (!p || p.kind === "leave" || p.ms <= clip.startMs + (frame - 1) * step) break;
      // If a full click fits between output frames, show its press position
      // on the first frame of the ripple, even if release was elsewhere.
      if (p.kind === "down") {
        edge = p;
        break;
      }
      if (p.kind === "up") edge ??= p;
    }
    const from = edge ?? points[cursor],
      to = points[cursor + 1];

    // Keep the legacy one-second gap cutoff for old projects. Explicit
    // idle hiding also handles recorders that repeat stationary samples.
    const idle = settings.cursorHideIdle === true && now - lastActivity >= 1000 * clip.rate;
    const dragging = held[cursor];
    if (
      from &&
      from.kind !== "leave" &&
      (dragging === 2 || (settings.cursorHideIdle === undefined ? now - from.ms < 1000 : !idle))
    ) {
      let px = from.x,
        py = from.y;
      if (!edge && continuous(to, from, masks) && to.ms > now) {
        let fraction = (now - from.ms) / (to.ms - from.ms);
        if (smooth && !dragging) {
          const start = from.kind !== "move" || !continuous(points[cursor - 1], from, masks);
          const stop = to.kind !== "move" || !continuous(points[cursor + 2], to, masks);
          // Hermite endpoints with zero velocity at rest, unit velocity
          // in motion. The fraction stays inside the verified segment.
          const u = fraction;
          if (start) fraction -= u * (1 - u) * (1 - u);
          if (stop) fraction += u * u * (1 - u);
        }
        px += (to.x - from.x) * fraction;
        py += (to.y - from.y) * fraction;
      }
      return { x: Math.round(px * (w - 1)), y: Math.round(py * (h - 1)), ...(from.shape ? { shape: from.shape } : {}) };
    }
    return undefined;
  };
}

// Click effects run on the output clock. Overlapping presses may reinforce
// each other, but a rapid double click must not shrink the pointer twice.
export const studioRipple = { limit: 64, pressSeconds: 0.2, shrink: 0.14 } as const;

export function studioPressScale(clicks: readonly Point[], clip: StudioClip, seconds: number) {
  let amount = 0;
  for (const click of clicks) {
    const age = seconds - (click.ms - clip.startMs) / clip.rate / 1000;
    if (age < 0) break;
    if (age < studioRipple.pressSeconds) amount += Math.sin((Math.PI * age) / studioRipple.pressSeconds) ** 2;
  }
  return 1 - studioRipple.shrink * Math.min(1, amount);
}

type Spot = { x: number; y: number; shape?: CursorGlyph };
export interface CursorPose extends Spot {
  shape: CursorGlyph;
  angle: number;
  direction: number;
  blur: number;
}

// Both draft seeks and offline rendering are random-access. Use a short
// history of output frames, never a stateful animation or a wall clock.
export function studioCursorMotion(
  samples: Sample[],
  track: ClipPointer,
  clip: StudioClip,
  timeline: StudioTimeline,
  width: number,
  height: number,
  index: number,
  positions?: ReturnType<typeof studioPointerSampler>,
) {
  const effects = timeline.cursorEffects;
  const { fps } = timeline;
  const sample =
    positions ??
    studioPointerSampler(track, width, height, !clip.cursorRaw && timeline.cursorSmooth !== false, effects?.smoothing);
  const at = (n: number) => (n < 0 ? undefined : sample(clip, n, timeline));
  const origin = timeline.clips[0];
  const ending = index === timeline.clips.length - 1 ? effects?.ending : undefined;
  // Match the render planner's cumulative rounding across fractional cuts.
  let prior = 0;
  for (let i = 0; i < index; i++) {
    const c = timeline.clips[i];
    if (c) prior += (c.endMs - c.startMs) / c.rate;
  }
  const frames =
    Math.round(((prior + (clip.endMs - clip.startMs) / clip.rate) * fps) / 1000) - Math.round((prior * fps) / 1000);
  const start = frames - 1 - Math.min(Math.floor((frames - 1) / 3), Math.round(fps * (ending === "loop" ? 0.65 : 0.5)));
  const anchor = ending && start >= 0 ? at(start) : undefined;
  const msAt = (n: number) => clip.startMs + (n * 1000 * clip.rate) / fps;
  // Never interpolate out of an exit or a covered area. Do not replace
  // a real press/release with a synthetic end gesture.
  const safeEnd =
    anchor &&
    !track.events.some((e) => e.ms >= msAt(start) && e.kind !== "move") &&
    track.events.findLast((e) => e.ms < msAt(start) && e.kind !== "move")?.kind !== "down";
  let target: Spot | undefined;
  if (safeEnd && ending === "loop" && origin && !origin.cursorHidden && origin.take === clip.take) {
    const first = (origin === clip ? track : studioClipPointer(samples, origin)).events[0];
    if (
      first &&
      first.kind !== "leave" &&
      !track.masks.some((m) => touches(m, first, { ...anchor, ms: 0, kind: "move" }))
    ) {
      target = {
        x: Math.round(first.x * (width - 1)),
        y: Math.round(first.y * (height - 1)),
        ...(first.shape ? { shape: first.shape } : {}),
      };
    }
  }
  const position = (n: number): Spot | undefined => {
    if (anchor && safeEnd && n >= start) {
      if (ending === "freeze") return anchor;
      if (target && frames - 1 > start) {
        const u = Math.min(1, (n - start) / (frames - 1 - start));
        const k = u * u * (3 - 2 * u);
        return {
          ...(u === 1 ? target : anchor),
          x: Math.round(anchor.x + (target.x - anchor.x) * k),
          y: Math.round(anchor.y + (target.y - anchor.y) * k),
        };
      }
    }
    return at(n);
  };
  const follow = timeline.cursorStyle !== "dot" && effects?.followShape !== false;
  const moving = !clip.cursorRaw && timeline.motion !== "instant" && !!(effects?.rotate || effects?.blur);
  const { boundaries } = track;
  // A leave can occur between two visible output frames at high playback
  // rates. Also break the velocity history at presses, masks and releases.

  const interrupted = (a: number, b: number) => {
    let lo = 0,
      hi = boundaries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((boundaries[mid] ?? Infinity) <= a) lo = mid + 1;
      else hi = mid;
    }
    return (boundaries[lo] ?? Infinity) <= b;
  };
  return (n: number): CursorPose | undefined => {
    if (clip.cursorHidden || n < 0 || frames < 1) return;
    n = Math.min(n, frames - 1);
    const p = position(n);
    if (!p) return;
    const shape = follow ? (p.shape ?? "arrow") : "arrow";
    const pose = { x: p.x, y: p.y, shape, angle: 0, blur: 0, direction: 0 };
    if (!moving || (safeEnd && ending === "freeze" && n >= start) || (target && n === frames - 1)) return pose;
    let current = p;
    const history = Math.ceil(0.08 * fps);
    let velocity = 0,
      weight = 0;
    for (let i = 1; i <= history; i++) {
      const k = n - i;
      const previous = position(k);
      if (!previous || current.shape !== previous.shape || interrupted(msAt(k), msAt(k + 1))) break;
      const dx = current.x - previous.x,
        dy = current.y - previous.y;
      const normalized = (point: Spot): Point => ({
        x: point.x / Math.max(1, width - 1),
        y: point.y / Math.max(1, height - 1),
        ms: 0,
        kind: "move",
      });
      if (
        Math.hypot(dx / width, dy / height) >= 0.2 ||
        track.masks.some((m) => touches(m, normalized(current), normalized(previous)))
      )
        break;
      if (i === 1 && effects?.blur) {
        pose.direction = ((Math.atan2(dy, dx) * 180) / Math.PI + 360) % 180;
        // Thin text carets must remain legible during a quick crossing.
        pose.blur =
          Math.min(Math.hypot(dx, dy) * 0.45, Math.min(width, height) * 0.025) *
          effects.blur *
          (shape === "text" ? 0.15 : shape === "hand" ? 0.65 : 1);
      }
      const w = history + 1 - i;
      velocity += ((dx * fps) / width) * w;
      weight += w;
      current = previous;
    }
    if (effects?.rotate && shape === "arrow" && timeline.cursorStyle !== "dot" && weight > 0) {
      pose.angle = 12 * Math.tanh(velocity / weight);
    }
    return pose;
  };
}
