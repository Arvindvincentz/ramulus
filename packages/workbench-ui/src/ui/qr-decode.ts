// Cross-browser QR code decoding helper with native BarcodeDetector priority and a
// zero-dependency pure-JS ISO/IEC 18004 fallback so Safari/iOS WebKit and Firefox
// can decode QR screenshots, camera frames, and clipboard images without crashing.
import { readClientText } from "../platform-io.ts";
import { alignmentPatternPositions } from "./qr-matrix.ts";

interface WebBarcodeDetector {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>;
}
type WebBarcodeDetectorCtor = new (options?: { formats?: string[] }) => WebBarcodeDetector;

export type QrDecodeResult =
  | { ok: true; value: string; engine: "native" | "js" | "text" }
  | { ok: false; reason: "not_found" | "unsupported" | "decode_failed" };

function getNativeBarcodeDetectorCtor(): WebBarcodeDetectorCtor | null {
  try {
    const ctor = (globalThis as { BarcodeDetector?: WebBarcodeDetectorCtor }).BarcodeDetector;
    return typeof ctor === "function" ? ctor : null;
  } catch {
    return null;
  }
}

function hasNativeBarcodeDetector(): boolean {
  return getNativeBarcodeDetectorCtor() !== null;
}

/** Returns true when browser getUserMedia camera scanning is available (native BarcodeDetector or canvas JS fallback). */
export function canUseBrowserCameraQrScanner(): boolean {
  try {
    return (
      typeof navigator !== "undefined" &&
      typeof navigator.mediaDevices?.getUserMedia === "function" &&
      (hasNativeBarcodeDetector() || typeof document !== "undefined")
    );
  } catch {
    return false;
  }
}

// ── Pure-JS ISO/IEC 18004 QR matrix decoder (clean screenshots & camera frames) ──

type EccId = "L" | "M" | "Q" | "H";

const ECC_CODEWORDS_PER_BLOCK: Record<EccId, readonly number[]> = {
  L: [
    -1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30,
    30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  M: [
    -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28,
    28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  ],
  Q: [
    -1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30,
    30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  H: [
    -1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30,
    30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
};

const NUM_ECC_BLOCKS: Record<EccId, readonly number[]> = {
  L: [
    -1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19,
    19, 20, 21, 22, 24, 25,
  ],
  M: [
    -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31,
    33, 35, 37, 38, 40, 43, 45, 47, 49,
  ],
  Q: [
    -1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43,
    45, 48, 51, 53, 56, 59, 62, 65, 68,
  ],
  H: [
    -1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48,
    51, 54, 57, 60, 63, 66, 70, 74, 77, 81,
  ],
};

const FORMAT_BITS_TO_ECC: readonly EccId[] = ["M", "L", "H", "Q"];
const ALPHANUMERIC_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

function maskBit(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function popcount15(n: number): number {
  let x = n & 0x7fff;
  let c = 0;
  while (x) {
    c += x & 1;
    x >>>= 1;
  }
  return c;
}

const VALID_FORMAT_CODES: readonly { code: number; ecc: EccId; mask: number }[] = (() => {
  const list: Array<{ code: number; ecc: EccId; mask: number }> = [];
  for (let eccIdx = 0; eccIdx < 4; eccIdx++) {
    for (let mask = 0; mask < 8; mask++) {
      const data5 = (eccIdx << 3) | mask;
      let rem = data5;
      for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
      const code = ((data5 << 10) | rem) ^ 0x5412;
      const ecc = FORMAT_BITS_TO_ECC[eccIdx];
      if (ecc) list.push({ code, ecc, mask });
    }
  }
  return list;
})();

function decodeFormatInfo(bitsA: number, bitsB: number): { ecc: EccId; mask: number } | null {
  let bestDist = 4;
  let best: { ecc: EccId; mask: number } | null = null;
  for (const cand of VALID_FORMAT_CODES) {
    const dA = popcount15(bitsA ^ cand.code);
    const dB = popcount15(bitsB ^ cand.code);
    const d = Math.min(dA, dB);
    if (d < bestDist) {
      bestDist = d;
      best = { ecc: cand.ecc, mask: cand.mask };
    }
  }
  return best;
}

function buildFunctionMask(version: number, size: number): Uint8Array {
  const fn = new Uint8Array(size * size);
  const mark = (r: number, c: number) => {
    if (r >= 0 && r < size && c >= 0 && c < size) fn[r * size + c] = 1;
  };
  for (let i = 0; i < size; i++) {
    mark(6, i);
    mark(i, 6);
  }
  const markFinder = (cr: number, cc: number) => {
    for (let dr = -4; dr <= 4; dr++) {
      for (let dc = -4; dc <= 4; dc++) mark(cr + dr, cc + dc);
    }
  };
  markFinder(3, 3);
  markFinder(3, size - 4);
  markFinder(size - 4, 3);

  const align = alignmentPatternPositions(version);
  for (let i = 0; i < align.length; i++) {
    const cr = align[i];
    if (cr === undefined) continue;
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) continue;
      const cc = align[j];
      if (cc === undefined) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) mark(cr + dr, cc + dc);
      }
    }
  }
  for (let i = 0; i <= 8; i++) {
    mark(i, 8);
    mark(8, i);
  }
  for (let i = 0; i < 8; i++) {
    mark(8, size - 1 - i);
    mark(size - 1 - i, 8);
  }
  if (version >= 7) {
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      mark(b, a);
      mark(a, b);
    }
  }
  return fn;
}

function numRawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

class BitReader {
  private bitPos = 0;
  private readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  remaining(): number {
    return this.bytes.length * 8 - this.bitPos;
  }
  read(count: number): number {
    if (count <= 0 || count > this.remaining()) return -1;
    let out = 0;
    for (let i = 0; i < count; i++) {
      const byteIdx = this.bitPos >>> 3;
      const shift = 7 - (this.bitPos & 7);
      out = (out << 1) | (((this.bytes[byteIdx] ?? 0) >>> shift) & 1);
      this.bitPos++;
    }
    return out;
  }
}

/** Decodes a sampled boolean QR module matrix (dark = true) directly into UTF-8 text. */
function decodeQrMatrix(modules: readonly (readonly boolean[])[]): string | null {
  const size = modules.length;
  if (size < 21 || size > 177 || (size - 17) % 4 !== 0) return null;
  const version = (size - 17) / 4;

  const at = (r: number, c: number): boolean => Boolean(modules[r]?.[c]);
  let bitsA = 0;
  for (let i = 0; i <= 5; i++) if (at(i, 8)) bitsA |= 1 << i;
  if (at(7, 8)) bitsA |= 1 << 6;
  if (at(8, 8)) bitsA |= 1 << 7;
  if (at(8, 7)) bitsA |= 1 << 8;
  for (let i = 9; i < 15; i++) if (at(8, 14 - i)) bitsA |= 1 << i;

  let bitsB = 0;
  for (let i = 0; i < 8; i++) if (at(8, size - 1 - i)) bitsB |= 1 << i;
  for (let i = 8; i < 15; i++) if (at(size - 15 + i, 8)) bitsB |= 1 << i;

  const fmt = decodeFormatInfo(bitsA, bitsB);
  if (!fmt) return null;

  const fnMask = buildFunctionMask(version, size);
  const totalCw = Math.floor(numRawDataModules(version) / 8);
  const rawCw = new Uint8Array(totalCw);
  let cwIdx = 0;
  let curByte = 0;
  let bitCount = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (fnMask[r * size + c]) continue;
        const bit = at(r, c) !== maskBit(fmt.mask, r, c) ? 1 : 0;
        curByte = (curByte << 1) | bit;
        bitCount++;
        if (bitCount === 8) {
          if (cwIdx < totalCw) rawCw[cwIdx++] = curByte;
          curByte = 0;
          bitCount = 0;
        }
      }
    }
    upward = !upward;
  }

  const numBlocks = NUM_ECC_BLOCKS[fmt.ecc][version];
  const ecPerBlock = ECC_CODEWORDS_PER_BLOCK[fmt.ecc][version];
  if (!numBlocks || !ecPerBlock || numBlocks < 1 || ecPerBlock < 1) return null;

  const numShortBlocks = numBlocks - (totalCw % numBlocks);
  const shortBlockTotalLen = Math.floor(totalCw / numBlocks);
  const shortDataLen = shortBlockTotalLen - ecPerBlock;
  const maxDataLen = shortDataLen + (numShortBlocks < numBlocks ? 1 : 0);
  const dataCapacity = totalCw - numBlocks * ecPerBlock;
  if (dataCapacity <= 0) return null;

  const blocks: number[][] = Array.from({ length: numBlocks }, () => []);
  let srcIdx = 0;
  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < numBlocks; b++) {
      const blockLen = shortDataLen + (b < numShortBlocks ? 0 : 1);
      const block = blocks[b];
      if (block && i < blockLen && srcIdx < totalCw) {
        block.push(rawCw[srcIdx++] ?? 0);
      }
    }
  }
  const dataBytes = new Uint8Array(dataCapacity);
  let outOffset = 0;
  for (const block of blocks) {
    for (const byte of block) {
      if (outOffset < dataCapacity) dataBytes[outOffset++] = byte;
    }
  }

  const reader = new BitReader(dataBytes);
  const chunks: string[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });

  while (reader.remaining() >= 4) {
    const mode = reader.read(4);
    if (mode <= 0) break;
    if (mode === 0b0100) {
      // Byte mode
      const countBits = version <= 9 ? 8 : 16;
      const len = reader.read(countBits);
      if (len < 0 || reader.remaining() < len * 8) return null;
      const bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        const b = reader.read(8);
        if (b < 0) return null;
        bytes[i] = b;
      }
      chunks.push(decoder.decode(bytes));
    } else if (mode === 0b0010) {
      // Alphanumeric mode
      const countBits = version <= 9 ? 9 : version <= 26 ? 11 : 13;
      let len = reader.read(countBits);
      if (len < 0) return null;
      let str = "";
      while (len >= 2) {
        const pair = reader.read(11);
        if (pair < 0) return null;
        const hi = Math.floor(pair / 45);
        const lo = pair % 45;
        if (hi >= ALPHANUMERIC_CHARS.length || lo >= ALPHANUMERIC_CHARS.length) return null;
        str += ALPHANUMERIC_CHARS.charAt(hi) + ALPHANUMERIC_CHARS.charAt(lo);
        len -= 2;
      }
      if (len === 1) {
        const single = reader.read(6);
        if (single < 0 || single >= ALPHANUMERIC_CHARS.length) return null;
        str += ALPHANUMERIC_CHARS.charAt(single);
      }
      chunks.push(str);
    } else if (mode === 0b0001) {
      // Numeric mode
      const countBits = version <= 9 ? 10 : version <= 26 ? 12 : 14;
      let len = reader.read(countBits);
      if (len < 0) return null;
      let str = "";
      while (len >= 3) {
        const v = reader.read(10);
        if (v < 0 || v >= 1000) return null;
        str += String(v).padStart(3, "0");
        len -= 3;
      }
      if (len === 2) {
        const v = reader.read(7);
        if (v < 0 || v >= 100) return null;
        str += String(v).padStart(2, "0");
      } else if (len === 1) {
        const v = reader.read(4);
        if (v < 0 || v >= 10) return null;
        str += String(v);
      }
      chunks.push(str);
    } else if (mode === 0b0111) {
      // ECI assignment: skip 8/16/24-bit header
      const b0 = reader.read(8);
      if (b0 < 0) return null;
      if ((b0 & 0x80) !== 0) {
        if ((b0 & 0xc0) === 0x80) reader.read(8);
        else reader.read(16);
      }
    } else {
      break;
    }
  }

  const text = chunks.join("").trim();
  return text.length > 0 ? text : null;
}

interface FinderCenter {
  x: number;
  y: number;
  moduleSize: number;
  count: number;
}

function isFinderRatio(runs: readonly [number, number, number, number, number]): boolean {
  const total = runs[0] + runs[1] + runs[2] + runs[3] + runs[4];
  if (total < 7) return false;
  const unit = total / 7;
  const maxVar = unit * 0.55;
  return (
    Math.abs(unit - runs[0]) <= maxVar &&
    Math.abs(unit - runs[1]) <= maxVar &&
    Math.abs(3 * unit - runs[2]) <= 3 * maxVar &&
    Math.abs(unit - runs[3]) <= maxVar &&
    Math.abs(unit - runs[4]) <= maxVar
  );
}

function crossCheckAxis(
  bin: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  vertical: boolean,
  estUnit: number,
): { center: number; unit: number } | null {
  const maxSpan = Math.max(4, Math.ceil(estUnit * 4.5));
  const get = (x: number, y: number) => x >= 0 && x < width && y >= 0 && y < height && bin[y * width + x] === 1;
  const start = vertical ? cy : cx;
  const limit = vertical ? height : width;
  const isDark = (pos: number) => (vertical ? get(cx, pos) : get(pos, cy));
  if (!isDark(start)) return null;

  const runs: [number, number, number, number, number] = [0, 0, 0, 0, 0];
  let i = start;
  while (i >= 0 && isDark(i) && start - i <= maxSpan) {
    runs[2]++;
    i--;
  }
  while (i >= 0 && !isDark(i) && runs[1] <= maxSpan) {
    runs[1]++;
    i--;
  }
  while (i >= 0 && isDark(i) && runs[0] <= maxSpan) {
    runs[0]++;
    i--;
  }
  if (runs[0] === 0 || runs[1] === 0) return null;

  i = start + 1;
  while (i < limit && isDark(i) && i - start <= maxSpan) {
    runs[2]++;
    i++;
  }
  while (i < limit && !isDark(i) && runs[3] <= maxSpan) {
    runs[3]++;
    i++;
  }
  while (i < limit && isDark(i) && runs[4] <= maxSpan) {
    runs[4]++;
    i++;
  }
  if (runs[3] === 0 || runs[4] === 0) return null;
  if (!isFinderRatio(runs)) return null;

  const total = runs[0] + runs[1] + runs[2] + runs[3] + runs[4];
  const center = i - runs[4] - runs[3] - runs[2] / 2;
  return { center, unit: total / 7 };
}

function binarizeImageData(rgba: Uint8ClampedArray, width: number, height: number): Uint8Array {
  const count = width * height;
  const lum = new Uint8Array(count);
  const hist = new Uint32Array(256);
  for (let i = 0; i < count; i++) {
    const off = i * 4;
    const r = rgba[off] ?? 0;
    const g = rgba[off + 1] ?? 0;
    const b = rgba[off + 2] ?? 0;
    const y = ((r * 77 + g * 150 + b * 29) >>> 8) & 0xff;
    lum[i] = y;
    hist[y] = (hist[y] ?? 0) + 1;
  }
  // Otsu global threshold
  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * (hist[t] ?? 0);
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let threshold = 128;
  for (let t = 0; t < 256; t++) {
    const countAtT = hist[t] ?? 0;
    wB += countAtT;
    if (wB === 0) continue;
    const wF = count - wB;
    if (wF === 0) break;
    sumB += t * countAtT;
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > maxVar) {
      maxVar = between;
      threshold = t;
    }
  }
  const bin = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    bin[i] = (lum[i] ?? 0) <= threshold ? 1 : 0;
  }
  return bin;
}

/** Pure-JS QR decoder over RGBA pixel data. Never throws; returns null if no QR code is detected. */
export function decodeQrFromImageData(rgba: Uint8ClampedArray, width: number, height: number): string | null {
  try {
    if (width < 21 || height < 21 || rgba.length < width * height * 4) return null;
    const bin = binarizeImageData(rgba, width, height);
    const centers: FinderCenter[] = [];
    const rowStep = height > 480 ? 2 : 1;

    for (let y = 0; y < height; y += rowStep) {
      const runs: [number, number, number, number, number] = [0, 0, 0, 0, 0];
      let state = 0;
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const dark = bin[rowOff + x] === 1;
        if (dark) {
          if (state % 2 === 1) state++;
          runs[state] = (runs[state] ?? 0) + 1;
        } else {
          if (state % 2 === 0) {
            if (state === 4) {
              if (isFinderRatio(runs)) {
                const total = runs[0] + runs[1] + runs[2] + runs[3] + runs[4];
                const estX = Math.round(x - runs[4] - runs[3] - runs[2] / 2);
                const estUnit = total / 7;
                const vert = crossCheckAxis(bin, width, height, estX, y, true, estUnit);
                if (vert) {
                  const horiz = crossCheckAxis(bin, width, height, estX, Math.round(vert.center), false, vert.unit);
                  if (horiz) {
                    const fx = horiz.center;
                    const fy = vert.center;
                    const fUnit = (estUnit + vert.unit + horiz.unit) / 3;
                    let merged = false;
                    for (const existing of centers) {
                      if (
                        Math.abs(existing.x - fx) <= fUnit * 2 &&
                        Math.abs(existing.y - fy) <= fUnit * 2 &&
                        Math.abs(existing.moduleSize - fUnit) <= Math.max(1.5, fUnit * 0.5)
                      ) {
                        const n = existing.count + 1;
                        existing.x = (existing.x * existing.count + fx) / n;
                        existing.y = (existing.y * existing.count + fy) / n;
                        existing.moduleSize = (existing.moduleSize * existing.count + fUnit) / n;
                        existing.count = n;
                        merged = true;
                        break;
                      }
                    }
                    if (!merged) {
                      centers.push({ x: fx, y: fy, moduleSize: fUnit, count: 1 });
                    }
                  }
                }
              }
              runs[0] = runs[2];
              runs[1] = runs[3];
              runs[2] = runs[4];
              runs[3] = 1;
              runs[4] = 0;
              state = 3;
            } else {
              state++;
              runs[state] = (runs[state] ?? 0) + 1;
            }
          } else {
            runs[state] = (runs[state] ?? 0) + 1;
          }
        }
      }
    }

    if (centers.length < 3) return null;
    centers.sort((a, b) => b.count - a.count);
    const [p0, p1, p2] = centers as [FinderCenter, FinderCenter, FinderCenter];

    const dist = (a: FinderCenter, b: FinderCenter) => Math.hypot(a.x - b.x, a.y - b.y);
    const d01 = dist(p0, p1);
    const d12 = dist(p1, p2);
    const d02 = dist(p0, p2);

    let tl: FinderCenter;
    let a: FinderCenter;
    let b: FinderCenter;
    if (d12 >= d01 && d12 >= d02) {
      tl = p0;
      a = p1;
      b = p2;
    } else if (d02 >= d01 && d02 >= d12) {
      tl = p1;
      a = p0;
      b = p2;
    } else {
      tl = p2;
      a = p0;
      b = p1;
    }

    // In screen coordinates (y down), (tr - tl) x (bl - tl) > 0
    const cross = (a.x - tl.x) * (b.y - tl.y) - (a.y - tl.y) * (b.x - tl.x);
    const tr = cross > 0 ? a : b;
    const bl = cross > 0 ? b : a;

    const avgUnit = (tl.moduleSize + tr.moduleSize + bl.moduleSize) / 3;
    const estDim = Math.round((dist(tl, tr) + dist(tl, bl)) / 2 / avgUnit + 7);
    const baseVersion = Math.max(1, Math.min(40, Math.round((estDim - 17) / 4)));

    // Try exact version and +/-1 neighbor to absorb minor sub-pixel pitch rounding
    const candidateVersions = [baseVersion];
    if (baseVersion > 1) candidateVersions.push(baseVersion - 1);
    if (baseVersion < 40) candidateVersions.push(baseVersion + 1);

    for (const version of candidateVersions) {
      const size = 17 + version * 4;
      const span = size - 7;
      const dxX = (tr.x - tl.x) / span;
      const dxY = (tr.y - tl.y) / span;
      const dyX = (bl.x - tl.x) / span;
      const dyY = (bl.y - tl.y) / span;
      const modules: boolean[][] = Array.from({ length: size }, (_, r) => {
        const dr = r - 3;
        return Array.from({ length: size }, (_, c) => {
          const dc = c - 3;
          const sx = Math.round(tl.x + dc * dxX + dr * dyX);
          const sy = Math.round(tl.y + dc * dxY + dr * dyY);
          if (sx < 0 || sx >= width || sy < 0 || sy >= height) return false;
          return bin[sy * width + sx] === 1;
        });
      });
      const decoded = decodeQrMatrix(modules);
      if (decoded) return decoded;
    }
    return null;
  } catch {
    return null;
  }
}

async function renderSourceToImageData(
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<ImageData | null> {
  if (typeof document === "undefined" || width <= 0 || height <= 0) return null;
  const maxDim = 1280;
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

/** Decodes a QR code from a live `<video>` element: tries native BarcodeDetector first, then pure-JS canvas fallback. */
export async function decodeQrFromVideoFrame(video: HTMLVideoElement): Promise<string | null> {
  if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return null;
  const Detector = getNativeBarcodeDetectorCtor();
  if (Detector) {
    try {
      const detector = new Detector({ formats: ["qr_code"] });
      const codes = await detector.detect(video);
      const raw = codes.find((c) => c.rawValue?.trim())?.rawValue?.trim();
      if (raw) return raw;
    } catch {
      // Fall through cleanly to pure-JS frame decode.
    }
  }
  try {
    const imgData = await renderSourceToImageData(video, video.videoWidth, video.videoHeight);
    if (!imgData) return null;
    return decodeQrFromImageData(imgData.data, imgData.width, imgData.height);
  } catch {
    return null;
  }
}

/** Decodes a QR image file (or plain-text/JSON invite file) without ever throwing on Safari/iOS WebKit or Firefox. */
export async function decodeQrFromFile(file: File | Blob): Promise<QrDecodeResult> {
  const mime = (file.type || "").toLowerCase();
  if (mime.startsWith("text/") || mime === "application/json") {
    try {
      const text = (await file.text()).trim();
      if (text) return { ok: true, value: text, engine: "text" };
      return { ok: false, reason: "not_found" };
    } catch {
      return { ok: false, reason: "decode_failed" };
    }
  }

  const Detector = getNativeBarcodeDetectorCtor();

  // 1. Try ImageBitmap path first (fast, works off-DOM when available)
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      try {
        if (Detector) {
          try {
            const detector = new Detector({ formats: ["qr_code"] });
            const codes = await detector.detect(bitmap);
            const raw = codes.find((c) => c.rawValue?.trim())?.rawValue?.trim();
            if (raw) return { ok: true, value: raw, engine: "native" };
          } catch {
            // Fall through to pure-JS canvas decode.
          }
        }
        const imgData = await renderSourceToImageData(bitmap, bitmap.width, bitmap.height);
        if (imgData) {
          const decoded = decodeQrFromImageData(imgData.data, imgData.width, imgData.height);
          if (decoded) return { ok: true, value: decoded, engine: "js" };
          return { ok: false, reason: "not_found" };
        }
      } finally {
        bitmap.close?.();
      }
    } catch {
      // Fall through to HTMLImageElement path.
    }
  }

  // 2. Fallback via ObjectURL + HTMLImageElement (Safari/WebKit & Firefox safe)
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function" || typeof Image === "undefined") {
    return { ok: false, reason: "unsupported" };
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Image decode failed"));
      el.src = url;
    });
    if (Detector) {
      try {
        const detector = new Detector({ formats: ["qr_code"] });
        const codes = await detector.detect(img);
        const raw = codes.find((c) => c.rawValue?.trim())?.rawValue?.trim();
        if (raw) return { ok: true, value: raw, engine: "native" };
      } catch {
        // Fall through to pure-JS canvas decode.
      }
    }
    const imgData = await renderSourceToImageData(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
    if (!imgData) return { ok: false, reason: "unsupported" };
    const decoded = decodeQrFromImageData(imgData.data, imgData.width, imgData.height);
    return decoded ? { ok: true, value: decoded, engine: "js" } : { ok: false, reason: "not_found" };
  } catch {
    return { ok: false, reason: "decode_failed" };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Reads an invite/pairing token from clipboard text or a copied QR screenshot image, never throwing on unsupported browsers. */
export async function readQrOrTextFromClipboard(nativeReadText?: () => Promise<string | null>): Promise<string | null> {
  const text = await readClientText(nativeReadText ? { device: { readClipboardText: nativeReadText } } : undefined);
  if (text?.trim()) return text.trim();
  if (typeof navigator === "undefined" || !navigator.clipboard) return null;
  if (typeof navigator.clipboard.read === "function") {
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imgType = item.types.find((type) => type.startsWith("image/"));
        if (!imgType) continue;
        const blob = await item.getType(imgType);
        const decoded = await decodeQrFromFile(blob);
        if (decoded.ok) return decoded.value;
      }
    } catch {
      // Clipboard image reading not permitted or unavailable.
    }
  }
  return null;
}
