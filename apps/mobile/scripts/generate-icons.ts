// Reproducible zero-dependency generator for Ramulus Desktop, Mobile (iOS, Android, Capacitor), and PWA/Web icons.
// Uses the canonical vector geometry from packages/workbench-ui/src/brand-mark.ts with optical balancing,
// platform-exact safe zones, Pure White / Indigo-Obsidian finishes, and 8x analytical supersampling.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { deflateSync } from "node:zlib";

type Point = readonly [number, number];
type CubicSegment = readonly [number, number, number, number, number, number];
type Subpath = { start: Point; cubics: readonly CubicSegment[] };
type RGBA = readonly [number, number, number, number];

// Canonical geometry mirroring packages/workbench-ui/src/brand-mark.ts (0..100 viewBox).
const SQUIRCLE_SUBPATHS: readonly Subpath[] = [
  {
    start: [50, 2],
    cubics: [
      [92, 2, 98, 8, 98, 50],
      [98, 92, 92, 98, 50, 98],
      [8, 98, 2, 92, 2, 50],
      [2, 8, 8, 2, 50, 2],
    ],
  },
];

const RIM_SUBPATHS: readonly Subpath[] = [
  {
    start: [50, 2.9],
    cubics: [
      [91.1, 2.9, 97.1, 8.9, 97.1, 50],
      [97.1, 91.1, 91.1, 97.1, 50, 97.1],
      [8.9, 97.1, 2.9, 91.1, 2.9, 50],
      [2.9, 8.9, 8.9, 2.9, 50, 2.9],
    ],
  },
];

const BRANCH_SUBPATHS: readonly Subpath[] = [
  {
    start: [46.8, 80],
    cubics: [
      [43.4, 80, 41.2, 77.6, 41.4, 73.6],
      [41.9, 59, 45.6, 43.2, 53.6, 32.4],
      [59.4, 24.6, 67.2, 20.8, 76.2, 19.6],
      [77.8, 19.4, 78.7, 20.4, 78.4, 22],
      [76.4, 33.8, 70.6, 44.4, 61.8, 50.8],
      [55.2, 55.6, 51.6, 60.4, 51.2, 73.6],
      [51, 77.6, 49.4, 80, 46.8, 80],
    ],
  },
  {
    start: [37, 54.6],
    cubics: [
      [29.4, 49.8, 24, 40.4, 23.4, 28.4],
      [23.3, 26.8, 24.4, 25.8, 26, 26.2],
      [35.4, 28.8, 41.2, 35.8, 41.8, 46.8],
      [42, 51.4, 39.8, 56.2, 37, 54.6],
    ],
  },
];

// Optical centering offsets in 0..100 unit space before scaling (shifts raw bboxCx 50.93 -> 50.0, comY 44.2 -> ~46.6).
const OPTICAL_DX = -0.98;
const OPTICAL_DY = 2.35;

export interface TransformSpec {
  scale: number;
  tx: number;
  ty: number;
}

export function opticalBranchTransform(scale: number): TransformSpec {
  return {
    scale,
    tx: +(OPTICAL_DX * scale).toFixed(3),
    ty: +(OPTICAL_DY * scale).toFixed(3),
  };
}

// Target framing constants (0..100 normalized canvas).
const IOS_FULL_BLEED = opticalBranchTransform(0.94); // 51.8% x 56.8%, maxDiam 72.7%
const SQUIRCLE_ANY = opticalBranchTransform(0.9); // 49.6% x 54.4% inside 2..98 squircle
const PWA_MASKABLE = opticalBranchTransform(0.86); // Keep both the leaves and Nightly crescent inside the 80% safe circle.
const ANDROID_ADAPTIVE = opticalBranchTransform(0.63); // 34.7% x 38.1% of 108dp = 52.1% x 57.1% of 72dp viewport (matches iOS 1:1; ~52.6dp < 66dp safe circle)
// Match the 48pt HTML emblem (viewBox 15 14 72 72) on both native launch screens.
const SPLASH_MARK = { scale: 100 / 72, tx: -100 / 72, ty: 0 };
const TRAY_MARK = opticalBranchTransform(1.28); // Crisp ~13-14pt optical silhouette inside 18pt macOS menu bar / 32px Win-Linux tray
const ANDROID_STAT_MARK = opticalBranchTransform(1.22); // Crisp 24dp Android status-bar notification silhouette

// ── Geometry helpers ──────────────────────────────────────────────────────────

function transformPoint(p: Point, t: TransformSpec): Point {
  return [(p[0] - 50) * t.scale + 50 + t.tx, (p[1] - 50) * t.scale + 50 + t.ty];
}

function transformSubpaths(subpaths: readonly Subpath[], t: TransformSpec, unitScale = 1): Subpath[] {
  const map = (x: number, y: number): Point => {
    const [nx, ny] = transformPoint([x, y], t);
    return [nx * unitScale, ny * unitScale];
  };
  return subpaths.map((sp) => ({
    start: map(sp.start[0], sp.start[1]),
    cubics: sp.cubics.map(([x1, y1, x2, y2, x3, y3]) => {
      const p1 = map(x1, y1);
      const p2 = map(x2, y2);
      const p3 = map(x3, y3);
      return [p1[0], p1[1], p2[0], p2[1], p3[0], p3[1]] as const;
    }),
  }));
}

function formatNum(n: number): string {
  return Number(n.toFixed(2)).toString();
}

function subpathsToSvgD(subpaths: readonly Subpath[]): string {
  return subpaths
    .map((sp) => {
      const segs = sp.cubics
        .map(
          ([x1, y1, x2, y2, x3, y3]) =>
            `C ${formatNum(x1)} ${formatNum(y1)}, ${formatNum(x2)} ${formatNum(y2)}, ${formatNum(x3)} ${formatNum(y3)}`,
        )
        .join(" ");
      return `M ${formatNum(sp.start[0])} ${formatNum(sp.start[1])} ${segs} Z`;
    })
    .join(" ");
}

function flattenSubpaths(subpaths: readonly Subpath[], pixelScale: number, stepsPerCubic = 96): Point[][] {
  return subpaths.map((sp) => {
    const pts: Point[] = [];
    let x0 = sp.start[0] * pixelScale;
    let y0 = sp.start[1] * pixelScale;
    pts.push([x0, y0]);
    for (const [cx1, cy1, cx2, cy2, cx3, cy3] of sp.cubics) {
      const x1 = cx1 * pixelScale;
      const y1 = cy1 * pixelScale;
      const x2 = cx2 * pixelScale;
      const y2 = cy2 * pixelScale;
      const x3 = cx3 * pixelScale;
      const y3 = cy3 * pixelScale;
      for (let i = 1; i <= stepsPerCubic; i++) {
        const t = i / stepsPerCubic;
        const mt = 1 - t;
        const mt2 = mt * mt;
        const t2 = t * t;
        pts.push([
          mt2 * mt * x0 + 3 * mt2 * t * x1 + 3 * mt * t2 * x2 + t2 * t * x3,
          mt2 * mt * y0 + 3 * mt2 * t * y1 + 3 * mt * t2 * y2 + t2 * t * y3,
        ]);
      }
      x0 = x3;
      y0 = y3;
    }
    return pts;
  });
}

// Analytical horizontal coverage x 8x vertical supersampling scanline rasterizer (even-odd / non-zero).
function rasterizeFillMask(polys: readonly Point[][], width: number, height: number, subRows = 8): Float32Array {
  const mask = new Float32Array(width * height);
  interface Edge {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    yMin: number;
    yMax: number;
    invSlope: number;
  }
  const edges: Edge[] = [];
  for (const poly of polys) {
    const n = poly.length;
    for (let i = 0; i < n; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % n];
      if (!a || !b) continue;
      if (Math.abs(a[1] - b[1]) < 1e-9) continue;
      const yMin = Math.min(a[1], b[1]);
      const yMax = Math.max(a[1], b[1]);
      edges.push({
        x0: a[0],
        y0: a[1],
        x1: b[0],
        y1: b[1],
        yMin,
        yMax,
        invSlope: (b[0] - a[0]) / (b[1] - a[1]),
      });
    }
  }
  const xs: number[] = [];
  const invSub = 1 / subRows;
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let s = 0; s < subRows; s++) {
      const sy = y + (s + 0.5) * invSub;
      xs.length = 0;
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        if (!e) continue;
        if (sy >= e.yMin && sy < e.yMax) {
          xs.push(e.x0 + (sy - e.y0) * e.invSlope);
        }
      }
      if (xs.length < 2) continue;
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const left = Math.max(0, xs[k] ?? 0);
        const right = Math.min(width, xs[k + 1] ?? 0);
        if (right <= left) continue;
        const xStart = Math.floor(left);
        const xEnd = Math.min(width - 1, Math.floor(right));
        if (xStart === xEnd) {
          mask[rowOff + xStart] = (mask[rowOff + xStart] ?? 0) + (right - left) * invSub;
        } else {
          mask[rowOff + xStart] = (mask[rowOff + xStart] ?? 0) + (xStart + 1 - left) * invSub;
          for (let x = xStart + 1; x < xEnd; x++) {
            mask[rowOff + x] = (mask[rowOff + x] ?? 0) + invSub;
          }
          if (right > xEnd) {
            mask[rowOff + xEnd] = (mask[rowOff + xEnd] ?? 0) + (right - xEnd) * invSub;
          }
        }
      }
    }
  }
  return mask;
}

// Smooth analytical SDF stroke mask for closed polylines (used for squircle hairline & inner rim).
function rasterizeStrokeMask(
  polys: readonly Point[][],
  width: number,
  height: number,
  strokeWidthPx: number,
): Float32Array {
  const mask = new Float32Array(width * height);
  const halfW = strokeWidthPx * 0.5;
  const maxCheck = halfW + 1.5;
  const maxCheckSq = maxCheck * maxCheck;

  interface Seg {
    x0: number;
    y0: number;
    dx: number;
    dy: number;
    lenSq: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }
  const segs: Seg[] = [];
  for (const poly of polys) {
    const n = poly.length;
    for (let i = 0; i < n; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % n];
      if (!a || !b) continue;
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const lenSq = dx * dx + dy * dy;
      if (lenSq < 1e-12) continue;
      segs.push({
        x0: a[0],
        y0: a[1],
        dx,
        dy,
        lenSq,
        minX: Math.min(a[0], b[0]) - maxCheck,
        maxX: Math.max(a[0], b[0]) + maxCheck,
        minY: Math.min(a[1], b[1]) - maxCheck,
        maxY: Math.max(a[1], b[1]) + maxCheck,
      });
    }
  }

  for (let y = 0; y < height; y++) {
    const py = y + 0.5;
    const rowSegs = segs.filter((s) => py >= s.minY && py <= s.maxY);
    if (rowSegs.length === 0) continue;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const px = x + 0.5;
      let bestSq = maxCheckSq;
      for (let i = 0; i < rowSegs.length; i++) {
        const s = rowSegs[i];
        if (!s || px < s.minX || px > s.maxX) continue;
        const t = Math.max(0, Math.min(1, ((px - s.x0) * s.dx + (py - s.y0) * s.dy) / s.lenSq));
        const ex = s.x0 + t * s.dx - px;
        const ey = s.y0 + t * s.dy - py;
        const dSq = ex * ex + ey * ey;
        if (dSq < bestSq) bestSq = dSq;
      }
      if (bestSq < maxCheckSq) {
        const d = Math.sqrt(bestSq);
        const cov = Math.max(0, Math.min(1, 0.5 + (halfW - d)));
        mask[rowOff + x] = cov;
      }
    }
  }
  return mask;
}

// Separable Gaussian blur for subtle calibrated elevation shadows.
function gaussianBlurMask(src: Float32Array, width: number, height: number, sigma: number): Float32Array {
  if (sigma <= 0.1) return new Float32Array(src);
  const radius = Math.max(1, Math.ceil(sigma * 3));
  const kernel = new Float32Array(radius * 2 + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + radius] = v;
    sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] = (kernel[i] ?? 0) / sum;

  const tmp = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const sx = Math.max(0, Math.min(width - 1, x + k));
        acc += (src[rowOff + sx] ?? 0) * (kernel[k + radius] ?? 0);
      }
      tmp[rowOff + x] = acc;
    }
  }
  const dst = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      let acc = 0;
      for (let k = -radius; k <= radius; k++) {
        const sy = Math.max(0, Math.min(height - 1, y + k));
        acc += (tmp[sy * width + x] ?? 0) * (kernel[k + radius] ?? 0);
      }
      dst[rowOff + x] = acc;
    }
  }
  return dst;
}

function shiftMask(src: Float32Array, width: number, height: number, dxPx: number, dyPx: number): Float32Array {
  const dst = new Float32Array(width * height);
  const ix = Math.round(dxPx);
  const iy = Math.round(dyPx);
  for (let y = 0; y < height; y++) {
    const sy = y - iy;
    if (sy < 0 || sy >= height) continue;
    const dstOff = y * width;
    const srcOff = sy * width;
    for (let x = 0; x < width; x++) {
      const sx = x - ix;
      if (sx < 0 || sx >= width) continue;
      dst[dstOff + x] = src[srcOff + sx] ?? 0;
    }
  }
  return dst;
}

// ── Compositor & gradients ────────────────────────────────────────────────────

interface Stop {
  offset: number;
  color: RGBA;
}

function sampleStops(stops: readonly Stop[], t: number): RGBA {
  const clamped = Math.max(0, Math.min(1, t));
  for (let i = 0; i + 1 < stops.length; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (!a || !b) continue;
    if (clamped <= b.offset) {
      const span = b.offset - a.offset;
      const u = span > 1e-9 ? (clamped - a.offset) / span : 0;
      return [
        a.color[0] + (b.color[0] - a.color[0]) * u,
        a.color[1] + (b.color[1] - a.color[1]) * u,
        a.color[2] + (b.color[2] - a.color[2]) * u,
        a.color[3] + (b.color[3] - a.color[3]) * u,
      ];
    }
  }
  const last = stops[stops.length - 1];
  return last ? last.color : [0, 0, 0, 1];
}

function linearGradAt(
  u: number,
  v: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  stops: readonly Stop[],
): RGBA {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const denom = dx * dx + dy * dy;
  const t = denom > 1e-9 ? ((u - x0) * dx + (v - y0) * dy) / denom : 0;
  return sampleStops(stops, t);
}

function radialGradAt(u: number, v: number, cx: number, cy: number, r: number, stops: readonly Stop[]): RGBA {
  const t = Math.hypot(u - cx, v - cy) / r;
  return sampleStops(stops, t);
}

class Canvas {
  readonly width: number;
  readonly height: number;
  // Straight (non-premultiplied) float RGBA in 0..255 for rgb, 0..1 for alpha.
  readonly data: Float32Array;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Float32Array(width * height * 4);
  }

  blendPixel(idx: number, sr: number, sg: number, sb: number, sa: number): void {
    if (sa <= 0) return;
    const o = idx * 4;
    const da = this.data[o + 3] ?? 0;
    const outA = sa + da * (1 - sa);
    if (outA <= 1e-7) return;
    const dr = this.data[o] ?? 0;
    const dg = this.data[o + 1] ?? 0;
    const db = this.data[o + 2] ?? 0;
    this.data[o] = (sr * sa + dr * da * (1 - sa)) / outA;
    this.data[o + 1] = (sg * sa + dg * da * (1 - sa)) / outA;
    this.data[o + 2] = (sb * sa + db * da * (1 - sa)) / outA;
    this.data[o + 3] = outA;
  }

  fill(shader: (u: number, v: number) => RGBA, mask?: Float32Array): void {
    const { width, height } = this;
    for (let y = 0; y < height; y++) {
      const v = (y + 0.5) / height;
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const idx = rowOff + x;
        const m = mask ? (mask[idx] ?? 0) : 1;
        if (m <= 1e-6) continue;
        const u = (x + 0.5) / width;
        const [r, g, b, a] = shader(u, v);
        this.blendPixel(idx, r, g, b, a * m);
      }
    }
  }

  // Deterministic 4x4 Bayer micro-dither (+/-0.35 LSB) prevents 8-bit gradient banding on OLED screens.
  toBuffer(opaque: boolean): Uint8Array {
    const bayer4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
    const bpp = opaque ? 3 : 4;
    const out = new Uint8Array(this.width * this.height * bpp);
    for (let y = 0; y < this.height; y++) {
      const rowOff = y * this.width;
      const by = (y & 3) * 4;
      for (let x = 0; x < this.width; x++) {
        const idx = rowOff + x;
        const o = idx * 4;
        const dither = (((bayer4[by + (x & 3)] ?? 0) + 0.5) / 16 - 0.5) * 0.7;
        const outOff = idx * bpp;
        out[outOff] = Math.max(0, Math.min(255, Math.round((this.data[o] ?? 0) + dither)));
        out[outOff + 1] = Math.max(0, Math.min(255, Math.round((this.data[o + 1] ?? 0) + dither)));
        out[outOff + 2] = Math.max(0, Math.min(255, Math.round((this.data[o + 2] ?? 0) + dither)));
        if (!opaque) {
          out[outOff + 3] = Math.max(0, Math.min(255, Math.round((this.data[o + 3] ?? 0) * 255)));
        }
      }
    }
    return out;
  }
}

// ── PNG & ICO encoders ────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (CRC_TABLE[(c ^ (buf[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function encodePng(width: number, height: number, pixels: Uint8Array, opaque: boolean): Buffer {
  const bpp = opaque ? 3 : 4;
  const stride = width * bpp;
  const raw = Buffer.allocUnsafe(height * (stride + 1));
  // Paeth filter per scanline for compact PNG output.
  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    const srcOff = y * stride;
    const prevOff = (y - 1) * stride;
    raw[rowOff] = 4; // Paeth
    for (let x = 0; x < stride; x++) {
      const v = pixels[srcOff + x] ?? 0;
      const a = x >= bpp ? (pixels[srcOff + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (pixels[prevOff + x] ?? 0) : 0;
      const c = x >= bpp && y > 0 ? (pixels[prevOff + x - bpp] ?? 0) : 0;
      raw[rowOff + 1 + x] = (v - paeth(a, b, c)) & 0xff;
    }
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = opaque ? 2 : 6; // RGB vs RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  // sRGB rendering intent (perceptual = 0)
  const srgb = Buffer.from([0]);
  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("sRGB", srgb),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function encodeIco(entries: readonly { size: number; png: Buffer }[]): Buffer {
  const header = Buffer.alloc(6 + entries.length * 16);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = ICO
  header.writeUInt16LE(entries.length, 4);
  let offset = header.length;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const base = 6 + i * 16;
    header[base] = entry.size >= 256 ? 0 : entry.size;
    header[base + 1] = entry.size >= 256 ? 0 : entry.size;
    header[base + 2] = 0;
    header[base + 3] = 0;
    header.writeUInt16LE(1, base + 4);
    header.writeUInt16LE(32, base + 6);
    header.writeUInt32LE(entry.png.length, base + 8);
    header.writeUInt32LE(offset, base + 12);
    offset += entry.png.length;
  }
  return Buffer.concat([header, ...entries.map((e) => e.png)]);
}

// ── Pure White & Indigo-Obsidian Surface Shaders ──────────────────────────────

// Crisp neutral white calibrated to native macOS/iOS white app icons: pure #ffffff across
// the upper and central field, settling softly to #fafafa at the base with zero blue/grey cast.
const ALABASTER_BG_STOPS: readonly Stop[] = [
  { offset: 0, color: [255, 255, 255, 1] }, // #ffffff crisp pure white
  { offset: 0.68, color: [255, 255, 255, 1] }, // #ffffff pure white across main field
  { offset: 1, color: [250, 250, 250, 1] }, // #fafafa whisper-soft neutral base
];

const OBSIDIAN_BG_STOPS: readonly Stop[] = [
  { offset: 0, color: [42, 44, 56, 1] }, // #2a2c38 cool indigo-obsidian slate
  { offset: 0.52, color: [28, 30, 40, 1] }, // #1c1e28
  { offset: 1, color: [17, 19, 26, 1] }, // #11131a
];

const OBSIDIAN_GLOW_STOPS: readonly Stop[] = [
  { offset: 0, color: [255, 255, 255, 0.09] },
  { offset: 1, color: [255, 255, 255, 0] },
];

const OBSIDIAN_INDIGO_WHISPER: readonly Stop[] = [
  { offset: 0, color: [104, 96, 196, 0.19] }, // #6860c4 subtle twilight-indigo ambient whisper
  { offset: 1, color: [104, 96, 196, 0] },
];

const TINTED_BG_STOPS: readonly Stop[] = [
  { offset: 0, color: [38, 38, 38, 1] }, // Neutral grayscale per Apple iOS 18+ Tinted HIG
  { offset: 1, color: [20, 20, 20, 1] },
];

const TINTED_GLOW_STOPS: readonly Stop[] = [
  { offset: 0, color: [255, 255, 255, 0.08] },
  { offset: 1, color: [255, 255, 255, 0] },
];

const DARK_BRANCH_STOPS: readonly Stop[] = [
  { offset: 0, color: [36, 39, 54, 1] }, // #242736 deep midnight-indigo charcoal
  { offset: 1, color: [19, 21, 32, 1] }, // #131520
];

const LIGHT_BRANCH_STOPS: readonly Stop[] = [
  { offset: 0, color: [255, 255, 255, 1] }, // #ffffff crisp neutral white
  { offset: 1, color: [244, 244, 246, 1] }, // #f4f4f6 subtle neutral highlight floor
];

const TINTED_BRANCH_STOPS: readonly Stop[] = [
  { offset: 0, color: [255, 255, 255, 1] },
  { offset: 1, color: [226, 226, 226, 1] },
];

const OBSIDIAN_RIM_STOPS: readonly Stop[] = [
  { offset: 0, color: [255, 255, 255, 0.22] },
  { offset: 0.48, color: [255, 255, 255, 0] },
  { offset: 1, color: [0, 0, 0, 0.45] },
];

function paintAlabasterBackground(
  canvas: Canvas,
  mask?: Float32Array,
  bounds?: { x0: number; y0: number; span: number },
): void {
  const mapV = (v: number) => (bounds ? (v - bounds.y0) / bounds.span : v);
  canvas.fill((_u, v) => linearGradAt(0.5, mapV(v), 0.5, 0, 0.5, 1, ALABASTER_BG_STOPS), mask);
}

function paintObsidianBackground(
  canvas: Canvas,
  mask?: Float32Array,
  bounds?: { x0: number; y0: number; span: number },
): void {
  const mapU = (u: number) => (bounds ? (u - bounds.x0) / bounds.span : u);
  const mapV = (v: number) => (bounds ? (v - bounds.y0) / bounds.span : v);
  canvas.fill((u, v) => linearGradAt(mapU(u), mapV(v), 0.14, 0.06, 0.86, 0.94, OBSIDIAN_BG_STOPS), mask);
  canvas.fill((u, v) => radialGradAt(mapU(u), mapV(v), 0.44, 0.14, 0.68, OBSIDIAN_GLOW_STOPS), mask);
  canvas.fill((u, v) => radialGradAt(mapU(u), mapV(v), 0.52, 1.0, 0.72, OBSIDIAN_INDIGO_WHISPER), mask);
}

function paintTintedBackground(canvas: Canvas, mask?: Float32Array): void {
  canvas.fill((u, v) => linearGradAt(u, v, 0.5, 0, 0.5, 1, TINTED_BG_STOPS), mask);
  canvas.fill((u, v) => radialGradAt(u, v, 0.46, 0.14, 0.68, TINTED_GLOW_STOPS), mask);
}

function paintBranch(
  canvas: Canvas,
  transform: TransformSpec,
  stops: readonly Stop[],
  shadow?: { dyFrac: number; blurFrac: number; color: readonly [number, number, number]; opacity: number },
): void {
  const { width, height } = canvas;
  const transformed = transformSubpaths(BRANCH_SUBPATHS, transform);
  const polys = flattenSubpaths(transformed, width / 100);
  const mask = rasterizeFillMask(polys, width, height);

  if (shadow && width >= 48) {
    const shifted = shiftMask(mask, width, height, 0, shadow.dyFrac * height);
    const blurred = gaussianBlurMask(shifted, width, height, shadow.blurFrac * width);
    const [sr, sg, sb] = shadow.color;
    canvas.fill(() => [sr, sg, sb, shadow.opacity], blurred);
  }
  canvas.fill((u, v) => linearGradAt(u, v, 0.32, 0.12, 0.72, 0.92, stops), mask);
}

// ── Icon renderers ────────────────────────────────────────────────────────────

function renderFullBleedAlabaster(size: number, transform: TransformSpec): Buffer {
  const canvas = new Canvas(size, size);
  paintAlabasterBackground(canvas);
  paintBranch(canvas, transform, DARK_BRANCH_STOPS, {
    dyFrac: 0.012,
    blurFrac: 0.017,
    color: [0, 0, 0],
    opacity: 0.1,
  });
  return encodePng(size, size, canvas.toBuffer(true), true);
}

function renderFullBleedObsidian(size: number, transform: TransformSpec): Buffer {
  const canvas = new Canvas(size, size);
  paintObsidianBackground(canvas);
  paintBranch(canvas, transform, LIGHT_BRANCH_STOPS, {
    dyFrac: 0.012,
    blurFrac: 0.018,
    color: [0, 0, 0],
    opacity: 0.34,
  });
  return encodePng(size, size, canvas.toBuffer(true), true);
}

function renderFullBleedTinted(size: number, transform: TransformSpec): Buffer {
  const canvas = new Canvas(size, size);
  paintTintedBackground(canvas);
  paintBranch(canvas, transform, TINTED_BRANCH_STOPS);
  return encodePng(size, size, canvas.toBuffer(true), true);
}

function renderAlabasterBackgroundOnly(size: number): Buffer {
  const canvas = new Canvas(size, size);
  paintAlabasterBackground(canvas);
  return encodePng(size, size, canvas.toBuffer(true), true);
}

function renderTransparentForeground(size: number, transform: TransformSpec, monochrome: boolean): Buffer {
  const canvas = new Canvas(size, size);
  const stops: readonly Stop[] = monochrome
    ? [
        { offset: 0, color: [0, 0, 0, 1] },
        { offset: 1, color: [0, 0, 0, 1] },
      ]
    : DARK_BRANCH_STOPS;
  // Strictly ZERO drop shadow on adaptive foreground & monochrome layers for crisp parallax and Material You tinting.
  paintBranch(canvas, transform, stops);
  return encodePng(size, size, canvas.toBuffer(false), false);
}

function rasterizeCircleMask(size: number, cx: number, cy: number, radius: number, subSamples = 4): Float32Array {
  const mask = new Float32Array(size * size);
  const scale = size / 100;
  const pxCx = cx * scale;
  const pxCy = cy * scale;
  const pxR = radius * scale;
  const r2 = pxR * pxR;
  const inv = 1 / subSamples;
  const invTotal = 1 / (subSamples * subSamples);
  for (let y = 0; y < size; y++) {
    const rowOff = y * size;
    for (let x = 0; x < size; x++) {
      let hits = 0;
      for (let sy = 0; sy < subSamples; sy++) {
        const dy = y + (sy + 0.5) * inv - pxCy;
        for (let sx = 0; sx < subSamples; sx++) {
          const dx = x + (sx + 0.5) * inv - pxCx;
          if (dx * dx + dy * dy <= r2) hits += 1;
        }
      }
      if (hits > 0) mask[rowOff + x] = hits * invTotal;
    }
  }
  return mask;
}

type TrayVisualState = "idle" | "attention" | "running" | "offline";
type TrayTone = "template" | "dark" | "light";

function renderTrayIcon(size: number, tone: TrayTone, state: TrayVisualState): Buffer {
  const canvas = new Canvas(size, size);
  const scale = size / 100;
  // On macOS monochrome template mode, keep `running` as the pure centered Ramulus silhouette
  // (never attach a hollow ring that reads as an artifact in the menu bar); only `attention`
  // adds a subtle, properly proportioned notification dot. Windows/Linux trays support color
  // so both `attention` (amber) and `running` (emerald) use a refined corner status dot.
  const hasDot = state === "attention" || (state === "running" && tone !== "template");
  const transform: TransformSpec = hasDot
    ? { scale: TRAY_MARK.scale * 0.96, tx: TRAY_MARK.tx - 2.2, ty: TRAY_MARK.ty - 1.2 }
    : TRAY_MARK;

  const branchPolys = flattenSubpaths(transformSubpaths(BRANCH_SUBPATHS, transform), scale);
  let branchMask = rasterizeFillMask(branchPolys, size, size);

  const dotSpec = hasDot
    ? state === "attention"
      ? { cx: 81, cy: 79, r: tone === "template" ? 9.2 : 9.5, knockout: 15.2 }
      : { cx: 81, cy: 79, r: 9.5, knockout: 15.2 }
    : null;

  if (dotSpec) {
    const ko = rasterizeCircleMask(size, dotSpec.cx, dotSpec.cy, dotSpec.knockout);
    const carved = new Float32Array(branchMask.length);
    for (let i = 0; i < branchMask.length; i++) {
      carved[i] = (branchMask[i] ?? 0) * Math.max(0, 1 - (ko[i] ?? 0));
    }
    branchMask = carved;
  }

  const baseAlpha = state === "offline" ? 0.42 : 1;
  const glyphRgb: readonly [number, number, number] =
    tone === "template" ? [0, 0, 0] : tone === "dark" ? [24, 28, 36] : [250, 250, 250];

  canvas.fill(() => [glyphRgb[0], glyphRgb[1], glyphRgb[2], baseAlpha], branchMask);

  if (dotSpec) {
    const dotMask = rasterizeCircleMask(size, dotSpec.cx, dotSpec.cy, dotSpec.r);
    const dotRgb: readonly [number, number, number] =
      tone === "template"
        ? [0, 0, 0]
        : state === "attention"
          ? tone === "dark"
            ? [217, 119, 6]
            : [251, 191, 36]
          : tone === "dark"
            ? [47, 107, 85]
            : [134, 239, 172];
    canvas.fill(() => [dotRgb[0], dotRgb[1], dotRgb[2], 1], dotMask);
  }

  return encodePng(size, size, canvas.toBuffer(false), false);
}

function generateAndroidNotificationSmallIconXml(): string {
  const statSubpaths = transformSubpaths(BRANCH_SUBPATHS, ANDROID_STAT_MARK, 24 / 100);
  const statD = subpathsToSvgD(statSubpaths);
  return `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24">
    <path
        android:fillColor="#FFFFFFFF"
        android:pathData="${statD}" />
</vector>
`;
}

function clipMask(target: Float32Array, clip: Float32Array): Float32Array {
  const out = new Float32Array(target.length);
  for (let i = 0; i < target.length; i++) {
    out[i] = (target[i] ?? 0) * (clip[i] ?? 0);
  }
  return out;
}

function renderSquircleAlabaster(size: number, transform: TransformSpec): Buffer {
  const canvas = new Canvas(size, size);
  const scale = size / 100;
  const squirclePolys = flattenSubpaths(SQUIRCLE_SUBPATHS, scale);
  const squircleMask = rasterizeFillMask(squirclePolys, size, size);

  paintAlabasterBackground(canvas, squircleMask);

  // Subtle neutral hairline clipped strictly inside the squircle edge so pure-white favicons
  // and web/Windows marks stay cleanly separated on white browser tabs without a grey bevel.
  const borderWidth = Math.max(1.0, 1.3 * scale); // Half-width sits inside squircle after clipping (~0.65 units inset)
  const borderMask = clipMask(rasterizeStrokeMask(squirclePolys, size, size, borderWidth), squircleMask);
  canvas.fill(() => [0, 0, 0, size <= 32 ? 0.14 : 0.07], borderMask);

  paintBranch(
    canvas,
    transform,
    DARK_BRANCH_STOPS,
    size >= 128 ? { dyFrac: 0.011, blurFrac: 0.016, color: [0, 0, 0], opacity: 0.1 } : undefined,
  );

  return encodePng(size, size, canvas.toBuffer(false), false);
}

function renderSquircleObsidian(size: number, transform: TransformSpec): Buffer {
  const canvas = new Canvas(size, size);
  const scale = size / 100;
  const squirclePolys = flattenSubpaths(SQUIRCLE_SUBPATHS, scale);
  const squircleMask = rasterizeFillMask(squirclePolys, size, size);

  paintObsidianBackground(canvas, squircleMask);

  if (size >= 48) {
    const rimPolys = flattenSubpaths(RIM_SUBPATHS, scale);
    const rimMask = clipMask(rasterizeStrokeMask(rimPolys, size, size, Math.max(1, 1.35 * scale)), squircleMask);
    canvas.fill((u, v) => linearGradAt(u, v, 0.5, 0, 0.5, 1, OBSIDIAN_RIM_STOPS), rimMask);
  }

  const borderWidth = Math.max(1.2, 2.0 * scale);
  const borderMask = clipMask(rasterizeStrokeMask(squirclePolys, size, size, borderWidth), squircleMask);
  canvas.fill(() => [0, 0, 0, 0.26], borderMask);

  paintBranch(
    canvas,
    transform,
    LIGHT_BRANCH_STOPS,
    size >= 128 ? { dyFrac: 0.012, blurFrac: 0.018, color: [0, 0, 0], opacity: 0.34 } : undefined,
  );

  return encodePng(size, size, canvas.toBuffer(false), false);
}

// Leave a short straight run between the continuous corners. A four-arc superellipse
// pulls away from the system mask at the shoulders and exposes a white seam on macOS.
const DESKTOP_TILE: readonly Subpath[] = [
  {
    start: [30, 2],
    cubics: [
      [30, 2, 70, 2, 70, 2],
      [90, 2, 98, 10, 98, 30],
      [98, 30, 98, 70, 98, 70],
      [98, 90, 90, 98, 70, 98],
      [70, 98, 30, 98, 30, 98],
      [10, 98, 2, 90, 2, 70],
      [2, 70, 2, 30, 2, 30],
      [2, 10, 10, 2, 30, 2],
    ],
  },
];
// Allow the tile to extend just past the system mask at every scale.
const DESKTOP_SQUIRCLE_TRANSFORM: TransformSpec = { scale: 0.848, tx: 0, ty: 0 };
const DESKTOP_BRANCH = opticalBranchTransform(SQUIRCLE_ANY.scale * DESKTOP_SQUIRCLE_TRANSFORM.scale);

function renderDesktopAppIcon(size: number, dark: boolean): Buffer {
  const canvas = new Canvas(size, size);
  const scale = size / 100;
  const sqSub = transformSubpaths(DESKTOP_TILE, DESKTOP_SQUIRCLE_TRANSFORM);
  const sqPolys = flattenSubpaths(sqSub, scale);
  const sqMask = rasterizeFillMask(sqPolys, size, size);

  if (size >= 32) {
    const ambient = gaussianBlurMask(shiftMask(sqMask, size, size, 0, 0.015 * size), size, size, 0.022 * size);
    const contact = gaussianBlurMask(shiftMask(sqMask, size, size, 0, 0.004 * size), size, size, 0.007 * size);
    if (dark) {
      canvas.fill(() => [10, 12, 24, 0.28], ambient);
      canvas.fill(() => [10, 12, 24, 0.18], contact);
    } else {
      // Neutral macOS HIG elevation shadow + whisper ambient lift keeps the pure-white tile crisp
      // on both dark docks and white Finder windows without baking a grey outline onto the tile.
      const lift = gaussianBlurMask(sqMask, size, size, 0.006 * size);
      canvas.fill(() => [0, 0, 0, 0.16], ambient);
      canvas.fill(() => [0, 0, 0, 0.09], contact);
      canvas.fill(() => [0, 0, 0, 0.05], lift);
    }
  }

  const span = 0.96 * DESKTOP_SQUIRCLE_TRANSFORM.scale;
  const bounds = { x0: (1 - span) / 2, y0: (1 - span) / 2, span };
  if (dark) {
    paintObsidianBackground(canvas, sqMask, bounds);
  } else {
    paintAlabasterBackground(canvas, sqMask, bounds);
  }

  if (!dark && size <= 32) {
    // Keep 16px/32px Finder list-view icons crisply delineated on pure-white backgrounds.
    const borderMask = clipMask(rasterizeStrokeMask(sqPolys, size, size, 1.2), sqMask);
    canvas.fill(() => [0, 0, 0, 0.12], borderMask);
  }

  paintBranch(
    canvas,
    DESKTOP_BRANCH,
    dark ? LIGHT_BRANCH_STOPS : DARK_BRANCH_STOPS,
    size >= 128
      ? {
          dyFrac: 0.01,
          blurFrac: 0.015,
          color: [0, 0, 0],
          opacity: dark ? 0.34 : 0.1,
        }
      : undefined,
  );

  return encodePng(size, size, canvas.toBuffer(false), false);
}

function generateBrandMarkSvg(dark: boolean): string {
  const squircleD = subpathsToSvgD(SQUIRCLE_SUBPATHS);
  const rimD = subpathsToSvgD(RIM_SUBPATHS);
  const rawBranchD = subpathsToSvgD(BRANCH_SUBPATHS);
  if (dark) {
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
      `<title>Ramulus</title>` +
      `<defs>` +
      `<linearGradient id="bg" x1="14%" y1="6%" x2="86%" y2="94%">` +
      `<stop offset="0%" stop-color="#2a2c38"/>` +
      `<stop offset="52%" stop-color="#1c1e28"/>` +
      `<stop offset="100%" stop-color="#11131a"/>` +
      `</linearGradient>` +
      `<radialGradient id="gl" cx="44%" cy="14%" r="68%">` +
      `<stop offset="0%" stop-color="#ffffff" stop-opacity="0.09"/>` +
      `<stop offset="100%" stop-color="#ffffff" stop-opacity="0"/>` +
      `</radialGradient>` +
      `<radialGradient id="wh" cx="52%" cy="100%" r="72%">` +
      `<stop offset="0%" stop-color="#6860c4" stop-opacity="0.19"/>` +
      `<stop offset="100%" stop-color="#6860c4" stop-opacity="0"/>` +
      `</radialGradient>` +
      `<linearGradient id="rm" x1="50%" y1="0%" x2="50%" y2="100%">` +
      `<stop offset="0%" stop-color="#ffffff" stop-opacity="0.22"/>` +
      `<stop offset="50%" stop-color="#ffffff" stop-opacity="0"/>` +
      `<stop offset="100%" stop-color="#000000" stop-opacity="0.45"/>` +
      `</linearGradient>` +
      `<linearGradient id="fg" x1="32%" y1="12%" x2="72%" y2="92%">` +
      `<stop offset="0%" stop-color="#ffffff"/>` +
      `<stop offset="100%" stop-color="#f4f4f6"/>` +
      `</linearGradient>` +
      `</defs>` +
      `<path fill="url(#bg)" d="${squircleD}"/>` +
      `<path fill="url(#gl)" d="${squircleD}"/>` +
      `<path fill="url(#wh)" d="${squircleD}"/>` +
      `<path fill="none" stroke="url(#rm)" stroke-width="1.35" d="${rimD}"/>` +
      `<path fill="url(#fg)" d="${rawBranchD}"/>` +
      `</svg>`
    );
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
    `<title>Ramulus</title>` +
    `<defs>` +
    `<linearGradient id="bg" x1="50%" y1="0%" x2="50%" y2="100%">` +
    `<stop offset="0%" stop-color="#ffffff"/>` +
    `<stop offset="68%" stop-color="#ffffff"/>` +
    `<stop offset="100%" stop-color="#fafafa"/>` +
    `</linearGradient>` +
    `<linearGradient id="fg" x1="32%" y1="12%" x2="72%" y2="92%">` +
    `<stop offset="0%" stop-color="#242736"/>` +
    `<stop offset="100%" stop-color="#131520"/>` +
    `</linearGradient>` +
    `</defs>` +
    `<path fill="url(#bg)" d="${squircleD}"/>` +
    `<path fill="none" stroke="#000000" stroke-opacity="0.07" stroke-width="1" d="${rimD}"/>` +
    `<path fill="url(#fg)" d="${rawBranchD}"/>` +
    `</svg>`
  );
}

function renderSplash(size: number, dark: boolean): Buffer {
  const canvas = new Canvas(size, size);
  const color: RGBA = dark ? [213, 217, 226, 1] : [50, 52, 58, 1];
  paintBranch(canvas, SPLASH_MARK, [
    { offset: 0, color },
    { offset: 1, color },
  ]);
  return encodePng(size, size, canvas.toBuffer(false), false);
}

// ── Vector asset generators (SVG & Android VectorDrawable XML) ────────────────

function generateFaviconSvg(): string {
  const branchD = subpathsToSvgD(transformSubpaths(BRANCH_SUBPATHS, SQUIRCLE_ANY));
  const squircleD = subpathsToSvgD(SQUIRCLE_SUBPATHS);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">` +
    `<title>Ramulus</title>` +
    `<defs>` +
    `<clipPath id="sq"><path d="${squircleD}"/></clipPath>` +
    `<linearGradient id="bg" x1="50%" y1="0%" x2="50%" y2="100%">` +
    `<stop offset="0%" stop-color="#ffffff"/>` +
    `<stop offset="68%" stop-color="#ffffff"/>` +
    `<stop offset="100%" stop-color="#fafafa"/>` +
    `</linearGradient>` +
    `<linearGradient id="fg" x1="32%" y1="12%" x2="72%" y2="92%">` +
    `<stop offset="0%" stop-color="#242736"/>` +
    `<stop offset="100%" stop-color="#131520"/>` +
    `</linearGradient>` +
    `</defs>` +
    `<g clip-path="url(#sq)">` +
    `<path fill="url(#bg)" d="${squircleD}"/>` +
    `<path fill="none" stroke="#000000" stroke-opacity="0.09" stroke-width="1.5" d="${squircleD}"/>` +
    `</g>` +
    `<path fill="url(#fg)" d="${branchD}"/>` +
    `</svg>\n`
  );
}

function generateAndroidResources(): Record<string, string> {
  const adaptiveD = subpathsToSvgD(transformSubpaths(BRANCH_SUBPATHS, ANDROID_ADAPTIVE, 1.08));
  const adaptiveXml = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@drawable/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_foreground" />
    <monochrome android:drawable="@drawable/ic_launcher_monochrome" />
</adaptive-icon>
`;

  const backgroundXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:aapt="http://schemas.android.com/aapt"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path android:pathData="M0,0h108v108h-108z">
        <aapt:attr name="android:fillColor">
            <gradient
                android:startX="54"
                android:startY="0"
                android:endX="54"
                android:endY="108"
                android:type="linear">
                <item android:offset="0.0" android:color="#FFFFFFFF" />
                <item android:offset="0.68" android:color="#FFFFFFFF" />
                <item android:offset="1.0" android:color="#FFFAFAFA" />
            </gradient>
        </aapt:attr>
    </path>
</vector>
`;

  const foregroundXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:aapt="http://schemas.android.com/aapt"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path android:pathData="${adaptiveD}">
        <aapt:attr name="android:fillColor">
            <gradient
                android:startX="34.56"
                android:startY="12.96"
                android:endX="77.76"
                android:endY="99.36"
                android:type="linear">
                <item android:offset="0.0" android:color="#FF242736" />
                <item android:offset="1.0" android:color="#FF131520" />
            </gradient>
        </aapt:attr>
    </path>
</vector>
`;

  const monochromeXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path
        android:fillColor="#FF000000"
        android:pathData="${adaptiveD}" />
</vector>
`;

  const colorsXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <!-- Crisp pure-white fallback matching ic_launcher_background.xml (never dark obsidian under dark foreground). -->
    <color name="ic_launcher_background">#FFFFFF</color>
</resources>
`;

  return {
    "mipmap-anydpi-v26/ic_launcher.xml": adaptiveXml,
    "mipmap-anydpi-v26/ic_launcher_round.xml": adaptiveXml,
    // Android centers a 288dp unbacked launch drawable. Keep the inner glyph at 48dp.
    "drawable/ic_launch_mark.xml": `<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="288dp" android:height="288dp" android:viewportWidth="432" android:viewportHeight="432">
    <group android:translateX="165" android:translateY="166">
        <path android:fillColor="@color/launch_mark" android:pathData="${subpathsToSvgD(BRANCH_SUBPATHS)}" />
    </group>
</vector>\n`,
    "drawable/ic_launcher_background.xml": backgroundXml,
    "drawable/ic_launcher_foreground.xml": foregroundXml,
    "drawable/ic_launcher_monochrome.xml": monochromeXml,
    "values/ic_launcher_colors.xml": colorsXml,
  };
}

// The original Nightly crescent, expressed in the same 100-unit coordinates as the leaves.
// Moving the whole mark together keeps the moon inside Android and PWA masks.
const CRESCENT_SUBPATHS: readonly Subpath[] = [
  {
    start: [38.792, 9.399],
    cubics: [
      [39.39, 9.306, 39.736, 9.957, 39.377, 10.409],
      [37.427, 13.06, 37.41, 16.664, 39.335, 19.333],
      [41.26, 22, 44.688, 23.121, 47.816, 22.105],
      [48.428, 21.893, 48.853, 22.61, 48.441, 23.089],
      [46.2, 26.353, 42.077, 27.751, 38.312, 26.526],
      [34.548, 25.299, 32.04, 21.741, 32.15, 17.783],
      [32.261, 13.825, 34.964, 10.413, 38.792, 9.399],
    ],
  },
];

const NIGHTLY_SKY: Stop[] = [
  { offset: 0, color: [25, 23, 64, 1] },
  { offset: 0.42, color: [43, 45, 130, 1] },
  { offset: 0.76, color: [74, 66, 178, 1] },
  { offset: 1, color: [131, 115, 198, 1] },
];
const NIGHTLY_LIGHTS = [
  {
    cx: 0.01,
    cy: 1.11,
    r: 0.77,
    stops: [
      { offset: 0, color: [128, 237, 238, 1] },
      { offset: 0.48, color: [64, 136, 236, 0.77] },
      { offset: 1, color: [40, 113, 254, 0] },
    ],
  },
  {
    cx: 0.94,
    cy: 1.16,
    r: 0.67,
    stops: [
      { offset: 0, color: [255, 218, 165, 1] },
      { offset: 0.38, color: [237, 158, 204, 0.76] },
      { offset: 1, color: [157, 106, 245, 0] },
    ],
  },
  {
    cx: 0.33,
    cy: 0.18,
    r: 0.49,
    stops: [
      { offset: 0, color: [197, 191, 255, 0.21] },
      { offset: 0.42, color: [165, 151, 255, 0.17] },
      { offset: 1, color: [155, 153, 255, 0] },
    ],
  },
] as const;
const NIGHTLY_LEAVES: Stop[] = [
  { offset: 0, color: [255, 255, 252, 1] },
  { offset: 0.65, color: [241, 250, 255, 1] },
  { offset: 1, color: [202, 234, 255, 1] },
];
const NIGHTLY_GOLD: Stop[] = [
  { offset: 0, color: [255, 249, 215, 1] },
  { offset: 1, color: [255, 218, 147, 1] },
];

type NightlyFrame = "desktop" | "any" | "maskable" | "monochrome" | "touch";
function renderNightly(size: number, frame: NightlyFrame): Buffer {
  const desktop = frame === "desktop";
  const mono = frame === "monochrome";
  const opaque = frame === "touch" || frame === "maskable";
  const tile = desktop ? DESKTOP_SQUIRCLE_TRANSFORM : { scale: 1, tx: 0, ty: 0 };
  const transform = {
    desktop: DESKTOP_BRANCH,
    touch: IOS_FULL_BLEED,
    any: SQUIRCLE_ANY,
    maskable: PWA_MASKABLE,
    monochrome: PWA_MASKABLE,
  }[frame];
  const canvas = new Canvas(size, size);
  const mask = (paths: readonly Subpath[], t: TransformSpec) =>
    rasterizeFillMask(flattenSubpaths(transformSubpaths(paths, t), size / 100), size, size);
  const black = (): RGBA => [0, 0, 0, 1];
  if (mono) {
    canvas.fill(black, mask([...BRANCH_SUBPATHS, ...CRESCENT_SUBPATHS], transform));
  } else {
    // Composite the sky first, then apply coverage once. Repainting a translucent edge
    // per gradient creates a hard fringe, especially at favicon sizes.
    const span = opaque ? 1 : 0.96 * tile.scale;
    const u = (x: number) => (x - 0.5) / span + 0.5;
    const v = (y: number) => (y - 0.5 - tile.ty / 100) / span + 0.5;
    canvas.fill((x, y) => linearGradAt(u(x), v(y), 0.27, 0, 0.63, 1, NIGHTLY_SKY));
    for (const { cx, cy, r, stops } of NIGHTLY_LIGHTS) {
      canvas.fill((x, y) => radialGradAt(u(x), v(y), cx, cy, r, stops));
    }
    paintBranch(canvas, transform, NIGHTLY_LEAVES, {
      dyFrac: 0.01,
      blurFrac: 0.015,
      color: [18, 17, 71],
      opacity: 0.32,
    });
    canvas.fill(
      (x, y) => linearGradAt(u(x), v(y), 0.4, 0.14, 0.49, 0.3, NIGHTLY_GOLD),
      mask(CRESCENT_SUBPATHS, transform),
    );
    if (!opaque) {
      const coverage = mask(desktop ? DESKTOP_TILE : SQUIRCLE_SUBPATHS, tile);
      for (let i = 0; i < coverage.length; i++) {
        const alpha = coverage[i] ?? 0;
        if (alpha === 0) canvas.data.fill(0, i * 4, i * 4 + 3);
        canvas.data[i * 4 + 3] = alpha;
      }
    }
  }
  return encodePng(size, size, canvas.toBuffer(opaque), opaque);
}

export function generateAndroidNightlyResources(): Record<string, string> {
  const adaptiveD = subpathsToSvgD(transformSubpaths(BRANCH_SUBPATHS, ANDROID_ADAPTIVE, 1.08));
  const moonD = subpathsToSvgD(transformSubpaths(CRESCENT_SUBPATHS, ANDROID_ADAPTIVE, 1.08));
  const backgroundXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:aapt="http://schemas.android.com/aapt"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path android:pathData="M0,0h108v108h-108z">
        <aapt:attr name="android:fillColor">
            <gradient android:startX="54" android:startY="0" android:endX="54" android:endY="108" android:type="linear">
                <item android:offset="0.0" android:color="#FF191740" />
                <item android:offset="0.42" android:color="#FF2B2D82" />
                <item android:offset="0.76" android:color="#FF4A42B2" />
                <item android:offset="1.0" android:color="#FF8373C6" />
            </gradient>
        </aapt:attr>
    </path>
</vector>
`;
  const foregroundXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:aapt="http://schemas.android.com/aapt"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path android:pathData="${adaptiveD}">
        <aapt:attr name="android:fillColor">
            <gradient android:startX="34.56" android:startY="12.96" android:endX="77.76" android:endY="99.36" android:type="linear">
                <item android:offset="0.0" android:color="#FFFFFE" />
                <item android:offset="0.65" android:color="#FFF1FAFF" />
                <item android:offset="1.0" android:color="#FFCAE9FF" />
            </gradient>
        </aapt:attr>
    </path>
    <path android:pathData="${moonD}">
        <aapt:attr name="android:fillColor">
            <gradient android:startX="45" android:startY="28" android:endX="52" android:endY="40" android:type="linear">
                <item android:offset="0.0" android:color="#FFFFF9D7" />
                <item android:offset="1.0" android:color="#FFFFDA93" />
            </gradient>
        </aapt:attr>
    </path>
</vector>
`;
  const monochromeXml = `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path android:fillColor="#FF000000" android:pathData="${adaptiveD}" />
    <path android:fillColor="#FF000000" android:pathData="${moonD}" />
</vector>
`;
  const colorsXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">#191740</color>
</resources>
`;

  return {
    "drawable/ic_launcher_background.xml": backgroundXml,
    "drawable/ic_launcher_foreground.xml": foregroundXml,
    "drawable/ic_launcher_monochrome.xml": monochromeXml,
    "values/ic_launcher_colors.xml": colorsXml,
  };
}

// ── File output orchestration ─────────────────────────────────────────────────

function writeOutput(filePath: string, data: Buffer | string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, data);
  const size = typeof data === "string" ? Buffer.byteLength(data) : data.length;
  console.log(`  wrote ${filePath} (${size} B)`);
}

function writeMacIcon(filePath: string, render: (size: number) => Buffer): void {
  if (process.platform !== "darwin") return;
  const images = new Map<number, Buffer>();
  const getDesktopPng = (size: number): Buffer => {
    const existing = images.get(size);
    if (existing) return existing;
    const rendered = render(size);
    images.set(size, rendered);
    return rendered;
  };
  const scratch = mkdtempSync(join(tmpdir(), "ramulus-icns-"));
  try {
    const iconset = join(scratch, "Ramulus.iconset");
    mkdirSync(iconset, { recursive: true });
    for (const size of [16, 32, 128, 256, 512]) {
      writeFileSync(join(iconset, `icon_${size}x${size}.png`), getDesktopPng(size));
      writeFileSync(join(iconset, `icon_${size}x${size}@2x.png`), getDesktopPng(size * 2));
    }

    execFileSync("iconutil", ["-c", "icns", iconset, "-o", filePath]);
    console.log(`  wrote ${filePath}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function writeNightlyIcons(brandDir: string): void {
  const desktop = renderNightly(1024, "desktop");
  writeOutput(resolve(brandDir, "ramulus-app-nightly.png"), desktop);
  writeMacIcon(resolve(brandDir, "ramulus-nightly.icns"), (size) =>
    size === 1024 ? desktop : renderNightly(size, "desktop"),
  );
  writeOutput(
    resolve(brandDir, "ramulus-nightly.ico"),
    encodeIco([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, png: renderNightly(size, "any") }))),
  );
  writeOutput(resolve(brandDir, "ramulus-app-nightly-180.png"), renderNightly(180, "touch"));
  for (const size of [192, 512]) {
    for (const frame of ["any", "maskable", "monochrome"] as const) {
      const suffix = frame === "any" ? "" : `-${frame}`;
      writeOutput(resolve(brandDir, `ramulus-app-nightly${suffix}-${size}.png`), renderNightly(size, frame));
    }
  }
}

export function generateAllMobileIcons(repoRoot: string): void {
  const brandDir = resolve(repoRoot, "design/assets/brand");
  const workbenchBrandDir = resolve(repoRoot, "packages/workbench-ui/src/assets/brand");
  const mobileAssetsDir = resolve(repoRoot, "apps/mobile/assets");
  const androidResDir = resolve(mobileAssetsDir, "android/res");
  const publicDirs = [resolve(repoRoot, "apps/mobile/public"), resolve(repoRoot, "apps/web/public")];

  console.log("Generating Ramulus desktop, mobile & PWA icons (Pure White / Indigo-Obsidian)...");

  // 0. Desktop app icons (macOS HIG squircle, Windows multi-res ICO, and brand marks)
  const desktopAlabaster = renderDesktopAppIcon(1024, false);
  const desktopObsidian = renderDesktopAppIcon(1024, true);
  const markDarkPng = renderSquircleObsidian(512, SQUIRCLE_ANY);
  const markLightPng = renderSquircleAlabaster(512, SQUIRCLE_ANY);
  const markDarkSvg = generateBrandMarkSvg(true);
  const markLightSvg = generateBrandMarkSvg(false);

  writeOutput(resolve(brandDir, "ramulus-app-alabaster.png"), desktopAlabaster);
  writeOutput(resolve(brandDir, "ramulus-app-obsidian.png"), desktopObsidian);
  writeOutput(resolve(brandDir, "ramulus-mark.png"), markDarkPng);
  writeOutput(resolve(brandDir, "ramulus-mark-light.png"), markLightPng);
  writeOutput(resolve(brandDir, "ramulus-mark.svg"), markDarkSvg);
  writeOutput(resolve(brandDir, "ramulus-mark-light.svg"), markLightSvg);
  writeOutput(resolve(workbenchBrandDir, "ramulus-mark.svg"), markLightSvg);

  // 0b. Multi-platform Desktop tray icons:
  // - macOS Menu Bar Template icons (18px 1x + 36px @2x Retina, transparent background, pure alpha silhouette;
  //   `running` shares the clean default sprout without an extra ring)
  // - Windows & Linux adaptive tray icons (32px dark/light silhouettes with refined semantic status dots)
  const trayStates: readonly TrayVisualState[] = ["idle", "attention", "running", "offline"];
  for (const state of trayStates) {
    const suffix = state === "idle" ? "" : `-${state}`;
    if (state !== "running") {
      writeOutput(resolve(brandDir, `ramulus-tray${suffix}-template.png`), renderTrayIcon(18, "template", state));
      writeOutput(resolve(brandDir, `ramulus-tray${suffix}-template@2x.png`), renderTrayIcon(36, "template", state));
    }
    writeOutput(resolve(brandDir, `ramulus-tray-dark${suffix}.png`), renderTrayIcon(32, "dark", state));
    writeOutput(resolve(brandDir, `ramulus-tray-light${suffix}.png`), renderTrayIcon(32, "light", state));
  }

  writeOutput(
    resolve(brandDir, "ramulus.ico"),
    encodeIco(
      [16, 24, 32, 48, 64, 128, 256].map((size) => ({
        size,
        png: renderSquircleAlabaster(size, SQUIRCLE_ANY),
      })),
    ),
  );
  writeMacIcon(resolve(brandDir, "ramulus.icns"), (size) =>
    size === 1024 ? desktopAlabaster : renderDesktopAppIcon(size, false),
  );
  writeNightlyIcons(brandDir);

  // 1. High-resolution 1024x1024 mobile brand masters & Capacitor @capacitor/assets inputs
  const mobileAlabaster = renderFullBleedAlabaster(1024, IOS_FULL_BLEED);
  const mobileObsidian = renderFullBleedObsidian(1024, IOS_FULL_BLEED);
  const mobileTinted = renderFullBleedTinted(1024, IOS_FULL_BLEED);
  const adaptiveBackground = renderAlabasterBackgroundOnly(1024);
  const adaptiveForeground = renderTransparentForeground(1024, ANDROID_ADAPTIVE, false);
  const adaptiveMonochrome = renderTransparentForeground(1024, ANDROID_ADAPTIVE, true);

  writeOutput(resolve(brandDir, "ramulus-app-mobile-alabaster.png"), mobileAlabaster);
  writeOutput(resolve(brandDir, "ramulus-app-mobile-obsidian.png"), mobileObsidian);

  writeOutput(resolve(mobileAssetsDir, "icon-only.png"), mobileAlabaster);
  writeOutput(resolve(mobileAssetsDir, "icon-dark.png"), mobileObsidian);
  writeOutput(resolve(mobileAssetsDir, "icon-tinted.png"), mobileTinted);
  writeOutput(resolve(mobileAssetsDir, "icon-background.png"), adaptiveBackground);
  writeOutput(resolve(mobileAssetsDir, "icon-foreground.png"), adaptiveForeground);
  writeOutput(resolve(mobileAssetsDir, "icon-monochrome.png"), adaptiveMonochrome);

  // 2. Transparent 3x artwork for the fixed 48pt iOS launch mark
  writeOutput(resolve(mobileAssetsDir, "splash.png"), renderSplash(144, false));
  writeOutput(resolve(mobileAssetsDir, "splash-dark.png"), renderSplash(144, true));

  // 3. Ready-to-sync Android Adaptive Icon VectorDrawables, notification small icon & color definitions
  for (const [rel, xml] of Object.entries(generateAndroidResources())) {
    writeOutput(resolve(androidResDir, rel), xml);
  }
  const androidStatIconXml = generateAndroidNotificationSmallIconXml();
  // apps/mobile/android/app/build.gradle includes ../../assets/android/res;
  // keep a single copy there so Gradle mergeDebugResources never hits duplicate resources.
  writeOutput(resolve(androidResDir, "drawable/ic_stat_ramulus.xml"), androidStatIconXml);
  const nightlyAndroidResDir = resolve(mobileAssetsDir, "android/nightly-res");
  for (const [rel, xml] of Object.entries(generateAndroidNightlyResources())) {
    writeOutput(resolve(nightlyAndroidResDir, rel), xml);
  }

  // 4. Web / H5 / Mobile PWA public icons (synced identically across apps/mobile/public and apps/web/public)
  const appleTouch = renderFullBleedAlabaster(180, IOS_FULL_BLEED);
  const any192 = renderSquircleAlabaster(192, SQUIRCLE_ANY);
  const any512 = renderSquircleAlabaster(512, SQUIRCLE_ANY);
  const maskable192 = renderFullBleedAlabaster(192, PWA_MASKABLE);
  const maskable512 = renderFullBleedAlabaster(512, PWA_MASKABLE);
  const mono192 = renderTransparentForeground(192, PWA_MASKABLE, true);
  const mono512 = renderTransparentForeground(512, PWA_MASKABLE, true);
  const faviconSvg = generateFaviconSvg();
  const faviconIco = encodeIco([
    { size: 16, png: renderSquircleAlabaster(16, SQUIRCLE_ANY) },
    { size: 32, png: renderSquircleAlabaster(32, SQUIRCLE_ANY) },
    { size: 48, png: renderSquircleAlabaster(48, SQUIRCLE_ANY) },
  ]);

  for (const dir of publicDirs) {
    writeOutput(resolve(dir, "apple-touch-icon.png"), appleTouch);
    writeOutput(resolve(dir, "icon-192.png"), any192);
    writeOutput(resolve(dir, "icon-512.png"), any512);
    writeOutput(resolve(dir, "icon-maskable-192.png"), maskable192);
    writeOutput(resolve(dir, "icon-maskable-512.png"), maskable512);
    writeOutput(resolve(dir, "icon-monochrome-192.png"), mono192);
    writeOutput(resolve(dir, "icon-monochrome-512.png"), mono512);
    writeOutput(resolve(dir, "favicon.svg"), faviconSvg);
    writeOutput(resolve(dir, "favicon.ico"), faviconIco);
  }

  console.log("Done.");
}

if (import.meta.main) {
  const repoRoot = resolve(import.meta.dirname, "../../..");
  generateAllMobileIcons(repoRoot);
}
