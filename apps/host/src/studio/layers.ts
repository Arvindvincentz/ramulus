import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToHost } from "node:timers/promises";
import { promisify } from "node:util";
import {
  isStudioArt,
  type StudioTimeline,
  studioArtSampler,
  studioBackdropPreset,
  studioPalettes,
} from "@ramulus/core";
import type { MediaJob } from "./media.ts";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export const even = (n: number) => Math.max(2, 2 * Math.floor(n / 2));

export function fitBox(width: number, height: number, area: Box, padding = 0): Box {
  const scale = Math.min(area.w / width, area.h / height) * (1 - 2 * padding);
  const w = even(width * scale),
    h = even(height * scale);
  return { x: area.x + 2 * Math.floor((area.w - w) / 4), y: area.y + 2 * Math.floor((area.h - h) / 4), w, h };
}

// A 4K still can take many event-loop turns. Keep cancellation and other
// Host requests responsive without scheduling a promise per pixel or row.
async function paintRows(height: number, signal: AbortSignal | undefined, paintRow: (y: number) => void) {
  let deadline = performance.now() + 6;
  for (let y = 0; y < height; y++) {
    if (performance.now() >= deadline) {
      await yieldToHost();
      deadline = performance.now() + 6;
    }
    signal?.throwIfAborted();
    paintRow(y);
  }
}

// Generate small, reusable PAM/PGM stills directly. No per-frame JavaScript,
// external graphics libraries, arbitrary SVG or font inputs.
export async function matte(file: string, w: number, h: number, round: boolean, signal?: AbortSignal) {
  const m = Buffer.alloc(w * h, 255);
  const r = (round ? 0.5 : 0.18) * Math.min(w, h);
  // The four corners are identical, including their antialiased edges.
  await paintRows(h / 2, signal, (y) => {
    const dy = Math.max(0, r - y);
    const limit = dy > r - 1 ? w / 2 : Math.min(w / 2, r);
    for (let x = 0; x < limit; x++) {
      const d = Math.hypot(Math.max(0, r - x), dy);
      if (d <= r - 1) continue;
      const value = Math.round(255 * Math.max(0, r - d));
      const top = y * w,
        bottom = (h - y - 1) * w;
      m[top + x] = m[top + w - 1 - x] = m[bottom + x] = m[bottom + w - 1 - x] = value;
    }
  });
  await writeFile(file, Buffer.concat([Buffer.from(`P5\n${w} ${h}\n255\n`), m]));
}

// A transparent padded surround is combined with the speaker once, so its
// soft contact shadow scales about the same anchor without outlining the image.
export async function cameraSurround(
  path: string,
  size: number,
  gap: number,
  round: boolean,
  shadow: number,
  signal?: AbortSignal,
) {
  const side = size + 2 * gap;
  const header = `P7\nWIDTH ${side}\nHEIGHT ${side}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`;
  const image = Buffer.alloc(header.length + side * side * 4);
  image.write(header);
  const pixels = image.subarray(header.length);
  const r = (round ? 0.5 : 0.18) * size;
  const shift = gap * 0.19;

  const distance = (dx: number, dy: number) =>
    Math.hypot(Math.max(0, dx - size * 0.5 + r), Math.max(0, dy - size * 0.5 + r)) - r;
  await paintRows(side, signal, (y) => {
    const dy = y + 0.5 - side / 2;
    for (let x = 0; x < side / 2; x++) {
      const dx = Math.abs(x + 0.5 - side / 2);
      const d = distance(dx, Math.abs(dy));
      if (d < 0) break;
      const drop = clamp(1 - Math.max(0, distance(dx, Math.abs(dy - shift))) / (gap - shift)) ** 2 * shadow * 0.88;
      const alpha = drop * clamp(d + 0.5);
      if (!alpha) continue;
      const at = 4 * (y * side + x);
      const reflected = 4 * (y * side + side - x - 1);
      pixels[at] = pixels[at + 1] = pixels[at + 2] = 16;
      pixels[reflected] = pixels[reflected + 1] = pixels[reflected + 2] = 16;
      pixels[at + 3] = pixels[reflected + 3] = Math.round(alpha * 255);
    }
  });
  await writeFile(path, image, { signal });
}

const clamp = (v: number) => Math.min(1, Math.max(0, v));
function color(hex: string) {
  const n = Number.parseInt(hex.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255] as const;
}

const blend = (a: number, b: number, t: number) => a + (b - a) * t;

// Use the same color stops and ellipse dimensions as the preview. The blur
// falloff is measured along a rounded rectangle, so there is no square halo.
export async function frame(
  file: string,
  canvas: Box,
  screen: Box,
  timeline: StudioTimeline,
  wallpaper?: Buffer,
  signal?: AbortSignal,
) {
  const { w, h } = canvas;
  const side = Math.min(w, h);
  const r = Math.min(timeline.radius ?? 22, screen.w / 2, screen.h / 2);
  const name = studioBackdropPreset(timeline);
  const art = isStudioArt(name) ? studioArtSampler(name, w, h) : null;
  const solid = name === "solid";
  const palette = solid ? studioPalettes.mint : studioPalettes[name];
  const top = color(solid ? (timeline.background ?? "#557e79") : palette[0]);
  const mid = solid ? top : color(palette[1]),
    bottom = solid ? top : color(palette[2]);
  const a = color(palette[3]),
    b = color(palette[4]);
  const shadow = timeline.shadow ?? 0.48;
  const header = `P7\nWIDTH ${w}\nHEIGHT ${h}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`;
  const image = Buffer.alloc(header.length + w * h * 4);
  image.write(header);
  const p = image.subarray(header.length);
  const stroke = Math.max(0.55, side / 1080);
  const inset = Math.ceil(r + stroke);
  const left = screen.x + inset,
    right = screen.x + screen.w - inset;
  // Along straight edges every pixel center is a half-integer distance
  // from the edge. Evaluate the two shadow curves once per distance.
  const falloff = (d: number) => 0.46 * Math.exp(-d / (side * 0.047)) + 0.36 * Math.exp(-d / (side * 0.009));
  const shadows = Float64Array.from({ length: Math.max(w, h) }, (_, i) => falloff(i + 0.5));
  await paintRows(h, signal, (y) => {
    const dy = Math.abs(y + 0.5 - screen.y - screen.h / 2) - screen.h / 2 + r;
    const v = (y + 0.5) / h;
    const nearY = v < 0.54 ? top : mid,
      farY = v < 0.54 ? mid : bottom;
    const base = nearY.map((c, i) => blend(c, farY[i] ?? 0, v < 0.54 ? v / 0.54 : (v - 0.54) / 0.46));
    const y1 = ((v + 0.05) / 0.95) ** 2;
    const y2 = ((v - 0.92) / 1.05) ** 2;
    const direction = clamp((y + 0.5 - screen.y) / screen.h);
    // Leave the transparent center zero-filled. Visit only the two exposed
    // strips on interior rows, including the complete rim and corner radii.
    const skip = dy < -stroke && right > left;
    for (let x = 0; x < w; x++) {
      if (skip && x === left) x = right;
      const dx = Math.abs(x + 0.5 - screen.x - screen.w / 2) - screen.w / 2 + r;
      if (Math.max(dx, dy) < -stroke) continue;
      const dist = Math.sqrt(Math.max(0, dx) ** 2 + Math.max(0, dy) ** 2) + Math.min(0, Math.max(dx, dy)) - r;
      if (dist < -stroke) continue;
      const u = (x + 0.5) / w;
      const highlight = solid || art ? 0 : 0.702 * clamp(1 - Math.sqrt(((u - 0.12) / 0.85) ** 2 + y1));
      const edge = solid || art ? 0 : 0.549 * clamp(1 - Math.sqrt(((u - 1) / 0.62) ** 2 + y2));
      const glow = name === "glow";
      const sun = glow ? 0.85 * clamp(1 - Math.hypot((u - 0.78) / 0.69, (v + 0.06) / 0.63)) : 0;
      const flame = glow ? 0.77 * clamp(1 - Math.hypot((u - 0.06) / 0.38, (v - 0.97) / 0.72)) : 0;
      const reef = name === "waves" ? Math.hypot((u - 0.76) / 0.89, (v - 1.33) / 0.86) : 2;
      const surf = name === "waves" ? Math.hypot((u - 0.6) / 1.07, (v - 1.2) / 1.05) : 2;
      const t = (u + v) / 2;
      const ribbon = name === "ribbons";
      const strip1 = ribbon ? 0.44 * clamp((t - 0.22) / 0.103) * clamp((0.33 - t) / 0.007) : 0;
      const strip2 = ribbon ? 0.41 * clamp((t - 0.53) / 0.14) * clamp((0.679 - t) / 0.007) : 0;
      const band = ribbon
        ? 0.13 * clamp((t - 0.323) / 0.007) * clamp((0.38 - t) / 0.05) +
          0.27 * clamp((t - 0.672) / 0.006) * clamp((0.74 - t) / 0.062)
        : 0;
      const shade = dx <= 0 || dy <= 0 ? shadows[dist - 0.5] : undefined;
      const opacity = shadow * (0.44 + 0.56 * direction) * (shade ?? falloff(Math.max(0, dist)));
      const rim = clamp(1 - Math.abs(dist + 0.15 * stroke) / stroke) * (0.5 - 0.3 * direction);
      const alpha = clamp(0.5 + dist) + rim * (1 - clamp(0.5 + dist));
      const i = (y * w + x) * 4;
      const paint = art?.(x, y);
      for (let k = 0; k < 3; k++) {
        let rgb =
          paint === undefined
            ? blend(blend(base[k] ?? 0, b[k] ?? 0, edge), a[k] ?? 0, highlight)
            : (paint >> (16 - 8 * k)) & 255;
        if (glow)
          rgb = blend(blend(rgb, k === 0 ? 255 : k === 1 ? 130 : 155, flame), k === 0 ? 255 : k === 1 ? 252 : 188, sun);
        if (surf < 1.003) {
          rgb = blend(rgb, k === 0 ? 84 : k === 1 ? 180 : 206, (0.65 - 0.25 * surf) * clamp((1.003 - surf) / 0.008));
          rgb = blend(rgb, 240, 0.52 * clamp(1 - Math.abs(surf - 0.999) / 0.004));
        }
        if (reef < 1.003) {
          rgb = blend(rgb, k === 0 ? 58 : k === 1 ? 101 : 161, (0.79 - 0.14 * reef) * clamp((1.003 - reef) / 0.008));
          rgb = blend(rgb, k === 0 ? 189 : 240, 0.4 * clamp(1 - Math.abs(reef - 0.999) / 0.004));
        }
        if (ribbon)
          rgb = blend(
            blend(blend(rgb, 251, strip1), k === 0 ? 250 : k === 1 ? 207 : 203, strip2),
            k === 2 ? 98 : 38,
            band,
          );
        if (wallpaper) rgb = blend(rgb, wallpaper[i + k] ?? 0, (wallpaper[i + 3] ?? 0) / 255);
        p[i + k] = Math.round(blend(blend(rgb, k === 2 ? 37 : 15, opacity), 255, alpha > 0 ? rim / alpha : 0));
      }
      p[i + 3] = Math.round(255 * alpha);
    }
  });
  await writeFile(file, image, { signal });
}

// Read JSON as data in a fixed AppKit program. Even when the host's FFmpeg
// has no libass/drawtext, macOS supplies native shaping and CJK fallback.
const paint = `
ObjC.import('AppKit');
function run(argv) {
  const json = $.NSString.stringWithContentsOfFileEncodingError($(argv[0]), $.NSUTF8StringEncoding, null);
  const cards = JSON.parse(ObjC.unwrap(json));
  const attrs = $.NSMutableDictionary.alloc.init;
  attrs.setObjectForKey($.NSColor.whiteColor, $.NSForegroundColorAttributeName);
  for (let card of cards) {
    const img = $.NSImage.alloc.initWithSize($.NSMakeSize(1000, 154));
    img.lockFocus;
    let size = 42;
    const lines = card.lines.map(line => $(line));
    let w, h;
    do {
      attrs.setObjectForKey($.NSFont.boldSystemFontOfSize(size), $.NSFontAttributeName);
      w = Math.max(...lines.map(line => line.sizeWithAttributes(attrs).width));
      h = Math.max(...lines.map(line => line.sizeWithAttributes(attrs).height));
      size--;
    } while ((w > 948 || h > 62) && size > 5);
    const total = h * lines.length;
    $.NSColor.colorWithCalibratedRedGreenBlueAlpha(.055,.06,.09,.87).setFill;
    $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius($.NSMakeRect((1000-w)/2-22,4,w+44,total+22),20,20).fill;
    lines.forEach((line,i) => line.drawAtPointWithAttributes($.NSMakePoint((1000-line.sizeWithAttributes(attrs).width)/2,15+total-h*(i+1)),attrs));
    img.unlockFocus;
    const rep = $.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation);
    if (!rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG,$.NSDictionary.alloc.init).writeToFileAtomically($(card.file),true)) throw Error("caption");
  }
}
`;

export interface Subtitle {
  lines: string[];
  startMs: number;
  endMs: number;
  file: string;
}

export function captions(text: string, startMs: number, endMs: number, cwd: string): Subtitle[] {
  const lines: string[] = [];
  let line = "",
    used = 0;
  const clean = text.replace(/\s+/gu, " ").trim();
  // Keep names, decimal numbers and punctuation together, falling back to
  // graphemes only for a single term wider than an entire line.
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const width = (word: string) =>
    [...graphemes.segment(word)].reduce((n, { segment }) => n + (segment.charCodeAt(0) < 128 ? 1 : 2), 0);
  function push(word: string, units: number) {
    if (used + units > 40 && line.trim()) {
      lines.push(line.trim());
      line = "";
      used = 0;
    }
    if (!line && !word.trim()) return;
    line += word;
    used += units;
  }
  for (const { segment: word } of new Intl.Segmenter(undefined, { granularity: "word" }).segment(clean)) {
    const units = width(word);
    if (units <= 40) push(word, units);
    else for (const { segment } of graphemes.segment(word)) push(segment, width(segment));
  }
  if (line) lines.push(line.trim());
  const count = Math.ceil(lines.length / 2);
  const time = (i: number) => Math.round(startMs + ((endMs - startMs) * i) / count);
  return Array.from({ length: count }, (_, i) => ({
    lines: lines.slice(i * 2, i * 2 + 2),
    startMs: time(i),
    endMs: time(i + 1),
    file: join(cwd, `caption-${time(i)}.png`),
  }));
}

export async function paintCaptions(job: MediaJob, cards: Subtitle[]) {
  if (!cards.length) return true;
  if (process.platform !== "darwin") return false;
  const file = join(job.cwd, "captions.json");
  try {
    await writeFile(file, JSON.stringify(cards), { mode: 0o600 });
    await promisify(execFile)("/usr/bin/osascript", ["-l", "JavaScript", "-e", paint, file], {
      signal: job.signal,
      timeout: 120000,
      maxBuffer: 256 * 1024,
    });
    return true;
  } catch {
    job.signal?.throwIfAborted();
    return false;
  }
}

function timecode(ms: number) {
  const two = (n: number) => String(Math.floor(n)).padStart(2, "0");
  return `${two(ms / 3600000)}:${two((ms / 60000) % 60)}:${two((ms / 1000) % 60)},${String(ms % 1000).padStart(3, "0")}`;
}

export function srt(cards: Subtitle[]) {
  return cards
    .map((c, i) => `${i + 1}\n${timecode(c.startMs)} --> ${timecode(c.endMs)}\n${c.lines.join("\n")}\n`)
    .join("\n");
}
