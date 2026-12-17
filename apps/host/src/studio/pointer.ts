import { readFile, stat } from "node:fs/promises";
import { type StudioClip, type StudioCursorStyle, type StudioTimeline, studioCursorShapes } from "@ramulus/core";

export interface Point {
  ms: number;
  x: number;
  y: number;
  kind: "move" | "down" | "up";
}
type Sample = Point | { kind: "leave"; ms: number };

export async function readPointer(path: string): Promise<Sample[]> {
  const info = await stat(path);
  if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error("studio_events_unavailable");
  const samples: Sample[] = [];
  for (const line of (await readFile(path, "utf8")).split("\n")) {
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
      samples.push({ kind: event.kind, x: event.x, y: event.y, ms: event.ms });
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

export function clipPointer(samples: Sample[], clip: StudioClip) {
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
  return { events, clicks, masks };
}

export type ClipPointer = ReturnType<typeof clipPointer>;

function continuous(a: Sample | undefined, b: Point, masks: Mask[]): a is Point {
  return (
    !!a &&
    a.kind !== "leave" &&
    Math.abs(a.ms - b.ms) <= 50 &&
    Math.hypot(a.x - b.x, a.y - b.y) < 0.2 &&
    !masks.some((m) => touches(m, a, b))
  );
}

// Each command is in the original screen plane. Overlay before zoom, loupe,
// padding and split layout so the pointer hotspot and content never diverge.
export function pointerCommands(
  track: ClipPointer,
  clip: StudioClip,
  fps: number,
  frames: number,
  w: number,
  h: number,
  settings: Pick<StudioTimeline, "cursorStyle" | "cursorSmooth" | "cursorHideIdle"> = {},
) {
  const { events, masks } = track;
  const offset = studioCursorShapes[settings.cursorStyle ?? "classic"].hotspot / 100;
  const position = (n: number, axis: "w" | "h") => (offset && n >= 0 ? `${n}-${axis}*${offset}` : String(n));
  const points =
    settings.cursorSmooth === false
      ? events
      : events.map((b, i) => {
          const a = events[i - 1],
            c = events[i + 1];
          if (
            b.kind !== "move" ||
            !continuous(a, b, masks) ||
            !continuous(c, b, masks) ||
            masks.some((m) => touches(m, a, c))
          )
            return b;
          return { ...b, x: (a.x + 2 * b.x + c.x) / 4, y: (a.y + 2 * b.y + c.y) / 4 };
        });
  const commands: string[] = [];
  let cursor = -1,
    previous = "-4096 -4096";
  let lastActivity: Point | undefined;
  const step = (1000 * clip.rate) / fps;
  for (let frame = 0; frame < frames; frame++) {
    const now = clip.startMs + frame * step;
    let edge: Point | undefined;
    while (cursor + 1 < points.length && (points[cursor + 1]?.ms ?? Infinity) <= now) {
      const p = points[++cursor];
      if (!p || p.kind === "leave") {
        edge = undefined;
        lastActivity = undefined;
      } else {
        if (
          p.kind !== "move" ||
          !lastActivity ||
          Math.hypot((lastActivity.x - p.x) * w, (lastActivity.y - p.y) * h) >= 1
        )
          lastActivity = p;
        if (p.kind === "down" || p.kind === "up") edge = p;
      }
    }
    const from = edge ?? points[cursor],
      to = points[cursor + 1];
    let x = -4096,
      y = -4096;
    // Keep the legacy one-second gap cutoff for old projects. Explicit
    // idle hiding also handles recorders that repeat stationary samples.
    const idle = settings.cursorHideIdle === true && lastActivity && now - lastActivity.ms >= 1000 * clip.rate;
    if (from && from.kind !== "leave" && (settings.cursorHideIdle === undefined ? now - from.ms < 1000 : !idle)) {
      let px = from.x,
        py = from.y;
      if (!edge && continuous(to, from, masks) && to.ms > now) {
        const fraction = (now - from.ms) / (to.ms - from.ms);
        px += (to.x - from.x) * fraction;
        py += (to.y - from.y) * fraction;
      }
      x = Math.round(px * (w - 1));
      y = Math.round(py * (h - 1));
    }
    if (previous === `${x} ${y}`) continue;
    previous = `${x} ${y}`;
    // FFmpeg compares against PTS in microseconds; round down to the frame.
    commands.push(
      `${(Math.floor((frame * 1e6) / fps) / 1e6).toFixed(6)} overlay@cursor x ${position(x, "w")},overlay@cursor y ${position(y, "h")};`,
    );
  }
  return commands.join("\n");
}

// Build the same glyph as the style picker, once per style and source
// resolution. Color is accumulated with alpha to avoid fringe artifacts.
export function cursorImage(size: number, style: StudioCursorStyle = "classic") {
  const pixels = Buffer.alloc(size * size * 4);
  const { path, fill, outline } = studioCursorShapes[style];
  const body = Number.parseInt(fill.slice(1), 16),
    rim = Number.parseInt(outline.slice(1), 16);
  const edges = path.map(([x, y], i) => {
    const [u, v] = path[(i + 1) % path.length] ?? [0, 0];
    const vx = u - x,
      vy = v - y;
    return { x, y, vx, vy, yy: v, lengthSquared: vx * vx + vy * vy };
  });
  for (let row = 0; row < size; row++)
    for (let col = 0; col < size; col++) {
      let alpha = 0,
        r = 0,
        g = 0,
        b = 0;
      for (const dx of [0.25, 0.75])
        for (const dy of [0.25, 0.75]) {
          const x = ((col + dx) * 100) / size,
            y = ((row + dy) * 100) / size;
          let inside = false,
            distance = Infinity;
          if (style === "dot") {
            const radius = Math.hypot(x - 50, y - 50);
            inside = radius < 37;
            distance = Math.abs(radius - 37);
          } else {
            for (const e of edges) {
              const ax = x - e.x,
                ay = y - e.y;
              if (e.y > y !== e.yy > y && ax < (ay * e.vx) / e.vy) inside = !inside;
              const p = Math.min(1, Math.max(0, (ax * e.vx + ay * e.vy) / e.lengthSquared));
              distance = Math.min(distance, (ax - p * e.vx) ** 2 + (ay - p * e.vy) ** 2);
            }
            distance = Math.sqrt(distance);
          }
          const border = distance < 3.5;
          const opacity = border
            ? 1
            : inside
              ? style === "dot"
                ? 0.72
                : 1
              : style === "classic"
                ? 0
                : 0.38 * Math.max(0, 1 - (distance - 3.5) / 9) ** 2;
          const rgb = border ? rim : inside ? body : 0x151525;
          alpha += opacity;
          r += (rgb >> 16) * opacity;
          g += ((rgb >> 8) & 255) * opacity;
          b += (rgb & 255) * opacity;
        }
      if (alpha) {
        const i = 4 * (row * size + col);
        pixels[i] = Math.round(r / alpha);
        pixels[i + 1] = Math.round(g / alpha);
        pixels[i + 2] = Math.round(b / alpha);
        pixels[i + 3] = Math.round((255 * alpha) / 4);
      }
    }
  return Buffer.concat([
    Buffer.from(`P7\nWIDTH ${size}\nHEIGHT ${size}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`),
    pixels,
  ]);
}
