import { readFile, stat } from "node:fs/promises";
import {
  studioClipPointer as clipPointer,
  type StudioPointerPoint as Point,
  parseStudioPointer,
  type StudioClip,
  type StudioCursorGlyph,
  type StudioCursorStyle,
  type StudioTimeline,
  studioCursorMotion,
  studioCursorShapes,
  studioPointerLimit,
  studioSystemCursors,
} from "@ramulus/core";

import type { handTexture } from "./pointing-hand.ts";

export { clipPointer, type Point };
export type ClipPointer = ReturnType<typeof clipPointer>;

export async function readPointer(path: string) {
  const info = await stat(path);
  if (!info.isFile() || info.size > studioPointerLimit) throw new Error("studio_events_unavailable");
  return parseStudioPointer(await readFile(path, "utf8"));
}

// Each command is in the original screen plane. Overlay before zoom, loupe,
// padding and split layout so the pointer hotspot and content never diverge.
export function pointerLayers(
  track: ClipPointer,
  clip: StudioClip,
  fps: StudioTimeline["fps"],
  frames: number,
  w: number,
  h: number,
  timeline: StudioTimeline,
  samples: Parameters<typeof clipPointer>[0],
  index: number,
  size: number,
) {
  const sample = studioCursorMotion(samples, track, clip, timeline, w, h, index);
  const effects = timeline.cursorEffects;
  // A cut can leave only arrows in the last clip while the loop
  // still has to land on a hand or caret from the opening clip.
  const finalShape = effects?.ending === "loop" ? sample(frames - 1)?.shape : undefined;
  const dynamic =
    timeline.cursorStyle !== "dot" &&
    effects?.followShape !== false &&
    ((finalShape !== undefined && finalShape !== "arrow") ||
      track.events.some((e) => e.kind !== "leave" && e.shape && e.shape !== "arrow"));
  const rotating =
    !!effects?.rotate && timeline.cursorStyle !== "dot" && !clip.cursorRaw && timeline.motion !== "instant";
  const blurring = !!effects?.blur && !clip.cursorRaw && timeline.motion !== "instant";
  const padded = dynamic || rotating || blurring;
  const tile = padded ? 2 * Math.ceil(size * 1.2) : size;
  const offset = padded ? 0.5 : studioCursorShapes[timeline.cursorStyle ?? "classic"].hotspot / 100;
  const transforms: string[] = [];
  let previousPose = "";
  const slots: StudioCursorGlyph[] = ["arrow"];
  const position = (n: number, axis: "w" | "h") => (offset && n >= 0 ? `${n}-${axis}*${offset}` : String(n));

  const commands: string[] = [];
  let previous = "-4096 -4096";
  for (let frame = 0; frame < frames; frame++) {
    const pose = sample(frame);
    const { x, y } = pose ?? { x: -4096, y: -4096 };
    const t = (Math.floor((frame * 1e6) / fps) / 1e6).toFixed(6);
    if (padded && pose) {
      const ops: string[] = [];
      if (dynamic) {
        if (!slots.includes(pose.shape)) slots.push(pose.shape);
        ops.push(`crop@glyph y ${slots.indexOf(pose.shape) * tile}`);
      }
      if (rotating) ops.push(`rotate@tilt angle ${((pose.angle * Math.PI) / 180).toFixed(4)}`);
      if (blurring) {
        const radius = Math.min(size * 0.24, pose.blur);
        ops.push(
          `dblur@motion radius ${radius.toFixed(2)}`,
          `dblur@motion angle ${radius ? pose.direction.toFixed(1) : "0"}`,
        );
      }
      const next = ops.join(",");
      if (previousPose !== next) transforms.push(`${t} ${next};`);
      previousPose = next;
    }
    if (previous === `${x} ${y}`) continue;
    previous = `${x} ${y}`;
    // FFmpeg compares against PTS in microseconds; round down to the frame.
    commands.push(`${t} overlay@cursor x ${position(x, "w")},overlay@cursor y ${position(y, "h")};`);
  }
  return { positions: commands.join("\n"), transforms: transforms.join("\n"), tile, slots, rotating, blurring };
}

// A single, centered texture strip keeps the hotspot fixed through every
// change in glyph, tilt or scale. No application-supplied image is stored.
export function cursorAtlas(
  size: number,
  tile: number,
  slots: StudioCursorGlyph[],
  style: StudioCursorStyle = "classic",
  hand?: Awaited<ReturnType<typeof handTexture>>,
) {
  const pixels = Buffer.alloc(tile * tile * slots.length * 4);
  for (const [row, shape] of slots.entries()) {
    if (shape === "hand" && hand) {
      const dx = tile / 2 - hand.x,
        dy = row * tile + tile / 2 - hand.y;
      for (let j = 0; j < hand.height; j++)
        hand.pixels.copy(pixels, 4 * ((j + dy) * tile + dx), 4 * j * hand.width, 4 * (j + 1) * hand.width);
      continue;
    }
    const tip = studioCursorShapes[style].hotspot;
    const [x, y] = shape === "arrow" ? [tip, tip] : studioSystemCursors[shape].tip;
    const dx = tile / 2 - Math.round((size * x) / 100),
      dy = row * tile + tile / 2 - Math.round((size * y) / 100);
    const image = cursorImage(size, style, shape).subarray(-size * size * 4);
    for (let j = 0; j < size; j++) image.copy(pixels, 4 * ((j + dy) * tile + dx), 4 * j * size, 4 * (j + 1) * size);
  }
  return Buffer.concat([
    Buffer.from(`P7\nWIDTH ${tile}\nHEIGHT ${tile * slots.length}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`),
    pixels,
  ]);
}

// Build the same glyph as the style picker, once per style and source
// resolution. Color is accumulated with alpha to avoid fringe artifacts.
export function cursorImage(size: number, style: StudioCursorStyle = "classic", shape: StudioCursorGlyph = "arrow") {
  const pixels = Buffer.alloc(size * size * 4);
  const hand = shape === "hand" ? studioSystemCursors.hand : undefined;
  const { fill, outline } = hand ?? studioCursorShapes[style];
  const stroke = hand ? hand.stroke / 2 : 3.5;
  const path = shape === "arrow" ? studioCursorShapes[style].path : studioSystemCursors[shape].path;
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
          const border = distance < stroke;
          let crease = 0;
          if (hand && inside && !border) {
            for (const [a, b, c, d] of hand.folds) {
              const vx = c - a,
                vy = d - b;
              const t = Math.max(0, Math.min(1, ((x - a) * vx + (y - b) * vy) / (vx * vx + vy * vy)));
              const dist = Math.hypot(x - a - t * vx, y - b - t * vy);
              crease = Math.max(crease, 0.28 * Math.min(1, Math.max(0, 2.5 - dist)));
            }
          }
          const opacity = border
            ? 1
            : inside
              ? style === "dot"
                ? 0.72
                : 1
              : !hand && style === "classic"
                ? 0
                : 0.38 * Math.max(0, 1 - (distance - stroke) / 9) ** 2;
          const rgb = border ? rim : inside ? body : 0x151525;
          alpha += opacity;
          r += ((rgb >> 16) * (1 - crease) + (rim >> 16) * crease) * opacity;
          g += (((rgb >> 8) & 255) * (1 - crease) + ((rim >> 8) & 255) * crease) * opacity;
          b += ((rgb & 255) * (1 - crease) + (rim & 255) * crease) * opacity;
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
