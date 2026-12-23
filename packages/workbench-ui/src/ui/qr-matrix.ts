// Zero-dependency ISO/IEC 18004 QR Code generator (Byte mode, Versions 1–40 up to 2,953 UTF-8 bytes).
// Uses ECC Level M for payloads up to Version 20 (666 bytes), and switches to ECC Level L for larger payloads
// (Versions 18–40, up to 2,953 bytes) so multi-route Host invitations stay scannable without overflowing.
export type QrEccLevel = "L" | "M";

export interface QrMatrix {
  version: number;
  size: number;
  mask: number;
  ecc: QrEccLevel;
  modules: boolean[][];
}

const MIN_VERSION = 1;
const MAX_LEVEL_M_VERSION = 20;
const MAX_VERSION = 40;

// ISO/IEC 18004 Table 9 · Error Correction Codewords per Block (index = version, 1..40)
const ECC_CODEWORDS_PER_BLOCK: Record<QrEccLevel, readonly number[]> = {
  L: [
    -1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30,
    30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30,
  ],
  M: [
    -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28,
    28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  ],
};

// ISO/IEC 18004 Table 9 · Total Number of Error Correction Blocks (index = version, 1..40)
const NUM_ECC_BLOCKS: Record<QrEccLevel, readonly number[]> = {
  L: [
    -1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19,
    19, 20, 21, 22, 24, 25,
  ],
  M: [
    -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31,
    33, 35, 37, 38, 40, 43, 45, 47, 49,
  ],
};

// ECC Level format indicator bits (ISO/IEC 18004 Table 12: L=01, M=00, Q=11, H=10)
const ECC_FORMAT_BITS: Record<QrEccLevel, number> = {
  L: 0b01,
  M: 0b00,
};

/** Returns sorted alignment pattern center coordinates for QR version 1..40 (ISO/IEC 18004 Annex E Table E.1). */
export function alignmentPatternPositions(version: number): number[] {
  if (version <= 1) return [];
  const size = 17 + version * 4;
  const numAlign = Math.floor(version / 7) + 2;
  // ISO/IEC 18004 Annex E special case: Version 32 uses step 26 ([6, 34, 60, 86, 112, 138]) rather than ceil->28.
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (numAlign - 1) / 2) * 2;
  const result: number[] = [6];
  const tail: number[] = [];
  for (let pos = size - 7; tail.length < numAlign - 1; pos -= step) {
    tail.push(pos);
  }
  tail.reverse();
  for (const pos of tail) result.push(pos);
  return result;
}

/** Total raw data + ECC module bits available in the matrix for `version`. */
function numRawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

/** Total data codewords available at `ecc` for `version`. */
function numDataCodewords(version: number, ecc: QrEccLevel): number {
  const totalCw = Math.floor(numRawDataModules(version) / 8);
  const ecPerBlock = ECC_CODEWORDS_PER_BLOCK[ecc][version] ?? 0;
  const numBlocks = NUM_ECC_BLOCKS[ecc][version] ?? 1;
  return totalCw - ecPerBlock * numBlocks;
}

// ── GF(256) & Reed-Solomon (primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 = 0x11d) ──

function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

/**
 * Computes the Reed-Solomon generator polynomial coefficients (excluding leading x^degree term)
 * for roots alpha^0, alpha^1, ..., alpha^(degree - 1) in GF(256).
 */
function rsComputeDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1; // alpha^0
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      const cur = result[j] ?? 0;
      let next = gfMultiply(cur, root);
      if (j + 1 < result.length) {
        next ^= result[j + 1] ?? 0;
      }
      result[j] = next;
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function rsComputeRemainder(data: readonly number[], divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (const b of data) {
    const factor = b ^ (result[0] ?? 0);
    for (let i = 0; i < result.length - 1; i++) {
      result[i] = result[i + 1] ?? 0;
    }
    result[result.length - 1] = 0;
    for (let i = 0; i < divisor.length; i++) {
      result[i] = (result[i] ?? 0) ^ gfMultiply(divisor[i] ?? 0, factor);
    }
  }
  return result;
}

// ── Bit buffer & Byte-mode encoding ──────────────────────────────────────────

function appendBits(bits: number[], val: number, len: number): void {
  for (let i = len - 1; i >= 0; i--) {
    bits.push((val >>> i) & 1);
  }
}

function chooseVersionAndEcc(byteLen: number): { version: number; ecc: QrEccLevel } {
  for (let v = MIN_VERSION; v <= MAX_LEVEL_M_VERSION; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const requiredBits = 4 + countBits + byteLen * 8;
    if (requiredBits <= numDataCodewords(v, "M") * 8) return { version: v, ecc: "M" };
  }
  for (let v = MIN_VERSION; v <= MAX_VERSION; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const requiredBits = 4 + countBits + byteLen * 8;
    if (requiredBits <= numDataCodewords(v, "L") * 8) return { version: v, ecc: "L" };
  }
  throw new RangeError(
    `QR payload (${byteLen} bytes) exceeds maximum Level L capacity for Versions ${MIN_VERSION}-${MAX_VERSION}`,
  );
}

function encodeDataCodewords(bytes: Uint8Array, version: number, ecc: QrEccLevel): number[] {
  const dataCapacityCw = numDataCodewords(version, ecc);
  const dataCapacityBits = dataCapacityCw * 8;
  const countBits = version <= 9 ? 8 : 16;

  const bits: number[] = [];
  // Byte mode indicator (0100)
  appendBits(bits, 0b0100, 4);
  appendBits(bits, bytes.length, countBits);
  for (const b of bytes) appendBits(bits, b, 8);

  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, dataCapacityBits - bits.length);
  appendBits(bits, 0, terminatorLen);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  // Convert bits to codewords
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) {
      byte = (byte << 1) | (bits[i + j] ?? 0);
    }
    codewords.push(byte);
  }

  // Pad with alternating 0xEC / 0x11
  let padToggle = false;
  while (codewords.length < dataCapacityCw) {
    codewords.push(padToggle ? 0x11 : 0xec);
    padToggle = !padToggle;
  }
  return codewords;
}

function interleaveWithEcc(dataCodewords: readonly number[], version: number, ecc: QrEccLevel): number[] {
  const totalCw = Math.floor(numRawDataModules(version) / 8);
  const numBlocks = NUM_ECC_BLOCKS[ecc][version] ?? 1;
  const ecPerBlock = ECC_CODEWORDS_PER_BLOCK[ecc][version] ?? 10;
  const numShortBlocks = numBlocks - (totalCw % numBlocks);
  const shortBlockTotalLen = Math.floor(totalCw / numBlocks);
  const shortDataLen = shortBlockTotalLen - ecPerBlock;

  const rsDiv = rsComputeDivisor(ecPerBlock);
  const dataBlocks: number[][] = [];
  const eccBlocks: Uint8Array[] = [];

  let offset = 0;
  for (let b = 0; b < numBlocks; b++) {
    const datLen = shortDataLen + (b < numShortBlocks ? 0 : 1);
    const slice = dataCodewords.slice(offset, offset + datLen);
    offset += datLen;
    dataBlocks.push(slice);
    eccBlocks.push(rsComputeRemainder(slice, rsDiv));
  }

  const out: number[] = [];
  const maxDataLen = shortDataLen + (numShortBlocks < numBlocks ? 1 : 0);
  for (let i = 0; i < maxDataLen; i++) {
    for (let b = 0; b < numBlocks; b++) {
      const block = dataBlocks[b];
      if (block && i < block.length) {
        out.push(block[i] ?? 0);
      }
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (let b = 0; b < numBlocks; b++) {
      const ecc = eccBlocks[b];
      if (ecc) out.push(ecc[i] ?? 0);
    }
  }
  return out;
}

// ── Matrix construction, masking & ISO penalty scoring ───────────────────────

function maskCondition(mask: number, row: number, col: number): boolean {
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

function finderLikePenalty(runHistory: readonly number[]): number {
  const n = runHistory[1] ?? 0;
  if (n !== 1) return 0;
  const core =
    (runHistory[2] ?? 0) === 1 &&
    (runHistory[3] ?? 0) === 3 &&
    (runHistory[4] ?? 0) === 1 &&
    (runHistory[5] ?? 0) === 1;
  if (!core) return 0;
  let count = 0;
  if ((runHistory[0] ?? 0) >= 4) count++;
  if ((runHistory[6] ?? 0) >= 4) count++;
  return count * 40;
}

function computePenalty(modules: boolean[][], size: number): number {
  let result = 0;

  // Rule 1 & Rule 3 along rows
  for (let r = 0; r < size; r++) {
    const row = modules[r] ?? [];
    let runColor = false;
    let runX = 0;
    const runHistory = [0, 0, 0, 0, 0, 0, 0];
    for (let c = 0; c < size; c++) {
      const dark = Boolean(row[c]);
      if (dark === runColor) {
        runX++;
        if (runX === 5) result += 3;
        else if (runX > 5) result += 1;
      } else {
        if (!runColor) {
          // Ending a light run: push and test finder-like 1:1:3:1:1
          runHistory.pop();
          runHistory.unshift(runX);
          result += finderLikePenalty(runHistory);
        } else {
          runHistory.pop();
          runHistory.unshift(runX);
        }
        runColor = dark;
        runX = 1;
      }
    }
    runHistory.pop();
    runHistory.unshift(runX);
    if (runColor) {
      runHistory.pop();
      runHistory.unshift(0);
    }
    result += finderLikePenalty(runHistory);
  }

  // Rule 1 & Rule 3 along columns
  for (let c = 0; c < size; c++) {
    let runColor = false;
    let runY = 0;
    const runHistory = [0, 0, 0, 0, 0, 0, 0];
    for (let r = 0; r < size; r++) {
      const dark = Boolean(modules[r]?.[c]);
      if (dark === runColor) {
        runY++;
        if (runY === 5) result += 3;
        else if (runY > 5) result += 1;
      } else {
        if (!runColor) {
          runHistory.pop();
          runHistory.unshift(runY);
          result += finderLikePenalty(runHistory);
        } else {
          runHistory.pop();
          runHistory.unshift(runY);
        }
        runColor = dark;
        runY = 1;
      }
    }
    runHistory.pop();
    runHistory.unshift(runY);
    if (runColor) {
      runHistory.pop();
      runHistory.unshift(0);
    }
    result += finderLikePenalty(runHistory);
  }

  // Rule 2: 2x2 blocks of the same color
  for (let r = 0; r < size - 1; r++) {
    const row0 = modules[r] ?? [];
    const row1 = modules[r + 1] ?? [];
    for (let c = 0; c < size - 1; c++) {
      const color = Boolean(row0[c]);
      if (color === Boolean(row0[c + 1]) && color === Boolean(row1[c]) && color === Boolean(row1[c + 1])) {
        result += 3;
      }
    }
  }

  // Rule 4: balance of dark and light modules
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    const row = modules[r] ?? [];
    for (let c = 0; c < size; c++) {
      if (row[c]) darkCount++;
    }
  }
  const total = size * size;
  const k = Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1;
  result += Math.max(0, k) * 10;

  return result;
}

/** Encodes a UTF-8 string into an ISO/IEC 18004 QR Code matrix (Byte mode, Versions 1–40, Level M <=666B / Level L <=2953B). */
export function encodeQrMatrix(value: string): QrMatrix {
  const bytes = new TextEncoder().encode(value);
  const { version, ecc } = chooseVersionAndEcc(bytes.length);
  const size = 17 + version * 4;

  const dataCw = encodeDataCodewords(bytes, version, ecc);
  const allCodewords = interleaveWithEcc(dataCw, version, ecc);

  const modules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  const setFn = (row: number, col: number, dark: boolean) => {
    const mRow = modules[row];
    const fRow = isFunction[row];
    if (!mRow || !fRow || col < 0 || col >= size) return;
    mRow[col] = dark;
    fRow[col] = true;
  };

  // 1. Timing patterns
  for (let i = 0; i < size; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }

  // 2. Three 7x7 finder patterns + 1-module light separators
  const drawFinder = (centerRow: number, centerCol: number) => {
    for (let dr = -4; dr <= 4; dr++) {
      for (let dc = -4; dc <= 4; dc++) {
        const r = centerRow + dr;
        const c = centerCol + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        setFn(r, c, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(3, size - 4);
  drawFinder(size - 4, 3);

  // 3. Alignment patterns (Version >= 2)
  const alignPos = alignmentPatternPositions(version);
  for (let i = 0; i < alignPos.length; i++) {
    for (let j = 0; j < alignPos.length; j++) {
      // Skip the three corners overlapping finder patterns
      if ((i === 0 && j === 0) || (i === 0 && j === alignPos.length - 1) || (i === alignPos.length - 1 && j === 0)) {
        continue;
      }
      const cr = alignPos[i] ?? 0;
      const cc = alignPos[j] ?? 0;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // 4. Format information (placeholder with mask 0, overwritten after mask selection)
  const eccFormatBits = ECC_FORMAT_BITS[ecc];
  const drawFormatBits = (mask: number) => {
    const data5 = (eccFormatBits << 3) | (mask & 0b111);
    let rem = data5;
    for (let i = 0; i < 10; i++) {
      rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    }
    const bits = ((data5 << 10) | rem) ^ 0x5412;

    // First copy around top-left finder
    for (let i = 0; i <= 5; i++) setFn(i, 8, ((bits >>> i) & 1) !== 0);
    setFn(7, 8, ((bits >>> 6) & 1) !== 0);
    setFn(8, 8, ((bits >>> 7) & 1) !== 0);
    setFn(8, 7, ((bits >>> 8) & 1) !== 0);
    for (let i = 9; i < 15; i++) setFn(8, 14 - i, ((bits >>> i) & 1) !== 0);

    // Second copy along top-right & bottom-left finders
    for (let i = 0; i < 8; i++) setFn(8, size - 1 - i, ((bits >>> i) & 1) !== 0);
    for (let i = 8; i < 15; i++) setFn(size - 15 + i, 8, ((bits >>> i) & 1) !== 0);

    // Fixed dark module at (4 * version + 9, 8) === (size - 8, 8)
    setFn(size - 8, 8, true);
  };
  drawFormatBits(0);

  // 5. Version information blocks (Version >= 7)
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const vBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(b, a, dark); // top-right 6x3 block
      setFn(a, b, dark); // bottom-left 3x6 block
    }
  }

  // 6. Place interleaved data + ECC bits in standard upward/downward zigzag
  let bitIdx = 0;
  const totalDataBits = allCodewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const col = right - j;
        if (isFunction[row]?.[col]) continue;
        let dark = false;
        if (bitIdx < totalDataBits) {
          const cw = allCodewords[bitIdx >>> 3] ?? 0;
          dark = ((cw >>> (7 - (bitIdx & 7))) & 1) !== 0;
          bitIdx++;
        }
        const mRow = modules[row];
        if (mRow) mRow[col] = dark;
      }
    }
    upward = !upward;
  }

  // 7. Evaluate all 8 mask patterns and apply the one with the lowest ISO penalty score
  const toggleMask = (mask: number) => {
    for (let r = 0; r < size; r++) {
      const mRow = modules[r];
      const fRow = isFunction[r];
      if (!mRow || !fRow) continue;
      for (let c = 0; c < size; c++) {
        if (!fRow[c] && maskCondition(mask, r, c)) {
          mRow[c] = !mRow[c];
        }
      }
    }
  };

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    toggleMask(mask);
    drawFormatBits(mask);
    const penalty = computePenalty(modules, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
    }
    toggleMask(mask); // Undo mask via XOR involution
  }

  toggleMask(bestMask);
  drawFormatBits(bestMask);

  return { version, size, mask: bestMask, ecc, modules };
}
