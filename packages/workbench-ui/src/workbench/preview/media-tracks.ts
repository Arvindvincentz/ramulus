// Lightweight ISO-BMFF (MP4/MOV/M4V) & HTMLVideoElement audio-track detection.
// Walks only container headers (`moov -> trak -> mdia -> hdlr`) and skips `mdat` payloads in O(1),
// allowing video players to cleanly omit dead/grayed-out volume controls on silent screen recordings.

const MAX_BOX_STEPS = 4096;
const MAX_MOOV_BYTES = 8 * 1024 * 1024;
const ISO_TOP_TYPES = new Set(["ftyp", "moov", "mdat", "free", "skip", "wide", "pdin", "meta", "styp", "uuid"]);

function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) * 0x1000000 +
    (((bytes[offset + 1] ?? 0) << 16) | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0))
  );
}

function readBoxHeader(
  bytes: Uint8Array,
  offset: number,
  end: number,
): { type: string; size: number; headerSize: number } | null {
  if (offset + 8 > end) return null;
  let size = readUint32BE(bytes, offset);
  const type = readFourCC(bytes, offset + 4);
  let headerSize = 8;
  if (size === 1) {
    if (offset + 16 > end) return null;
    const hi = readUint32BE(bytes, offset + 8);
    const lo = readUint32BE(bytes, offset + 12);
    size = hi * 0x100000000 + lo;
    headerSize = 16;
  } else if (size === 0) {
    size = end - offset;
  }
  if (!Number.isFinite(size) || size < headerSize || offset + size > end) return null;
  return { type, size, headerSize };
}

function inspectMoovBox(bytes: Uint8Array, start: number, end: number): boolean | null {
  let pos = start;
  let steps = 0;
  let sawTrack = false;
  let hasAudio = false;

  while (pos + 8 <= end && steps++ < MAX_BOX_STEPS) {
    const trak = readBoxHeader(bytes, pos, end);
    if (!trak) break;
    if (trak.type === "trak") {
      sawTrack = true;
      let tPos = pos + trak.headerSize;
      const tEnd = pos + trak.size;
      while (tPos + 8 <= tEnd && steps++ < MAX_BOX_STEPS) {
        const mdia = readBoxHeader(bytes, tPos, tEnd);
        if (!mdia) break;
        if (mdia.type === "mdia") {
          let mPos = tPos + mdia.headerSize;
          const mEnd = tPos + mdia.size;
          while (mPos + 8 <= mEnd && steps++ < MAX_BOX_STEPS) {
            const box = readBoxHeader(bytes, mPos, mEnd);
            if (!box) break;
            if (box.type === "hdlr") {
              // FullBox: version(1) + flags(3) + pre_defined(4) + handler_type(4)
              const handlerOffset = mPos + box.headerSize + 8;
              if (handlerOffset + 4 <= mPos + box.size) {
                if (readFourCC(bytes, handlerOffset) === "soun") {
                  hasAudio = true;
                  return true;
                }
              }
            }
            mPos += box.size;
          }
        }
        tPos += mdia.size;
      }
    }
    pos += trak.size;
  }

  return sawTrack ? hasAudio : null;
}

/**
 * Inspects an in-memory ISO-BMFF (MP4 / MOV / M4V) buffer and returns:
 * - `true` if a `soun` audio track is present
 * - `false` if a valid `moov` with tracks is present and none is audio
 * - `null` if the buffer is not an ISO-BMFF file or metadata is incomplete
 */
export function detectMp4AudioTrack(data: ArrayBuffer | Uint8Array): boolean | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.byteLength < 12) return null;
  const firstType = readFourCC(bytes, 4);
  if (!ISO_TOP_TYPES.has(firstType)) return null;

  let pos = 0;
  let steps = 0;
  const end = bytes.byteLength;
  while (pos + 8 <= end && steps++ < MAX_BOX_STEPS) {
    const box = readBoxHeader(bytes, pos, end);
    if (!box) break;
    if (box.type === "moov") {
      return inspectMoovBox(bytes, pos + box.headerSize, pos + box.size);
    }
    pos += box.size;
  }
  return null;
}

/**
 * Inspects a local `Blob` for MP4/MOV audio tracks by reading ONLY top-level 16-byte headers
 * and the `moov` box via `blob.slice()` (never reading `mdat` video frames into memory).
 */
export async function detectBlobMp4AudioTrack(blob: Blob, signal?: AbortSignal): Promise<boolean | null> {
  if (blob.size < 12) return null;
  const mime = (blob.type || "").toLowerCase();
  if (
    mime &&
    !mime.includes("mp4") &&
    !mime.includes("quicktime") &&
    !mime.includes("m4v") &&
    mime !== "application/octet-stream"
  ) {
    return null;
  }

  let pos = 0;
  let steps = 0;
  const total = blob.size;
  while (pos + 8 <= total && steps++ < MAX_BOX_STEPS) {
    if (signal?.aborted) return null;
    const headEnd = Math.min(total, pos + 16);
    const headBuf = await blob.slice(pos, headEnd).arrayBuffer();
    if (signal?.aborted) return null;
    const head = new Uint8Array(headBuf);
    if (head.byteLength < 8) return null;
    const type = readFourCC(head, 4);
    if (pos === 0 && !ISO_TOP_TYPES.has(type)) return null;

    let size = readUint32BE(head, 0);
    let headerSize = 8;
    if (size === 1) {
      if (head.byteLength < 16) return null;
      size = readUint32BE(head, 8) * 0x100000000 + readUint32BE(head, 12);
      headerSize = 16;
    } else if (size === 0) {
      size = total - pos;
    }
    if (!Number.isFinite(size) || size < headerSize || pos + size > total) return null;

    if (type === "moov") {
      if (size > MAX_MOOV_BYTES) return null;
      const moovBuf = await blob.slice(pos, pos + size).arrayBuffer();
      if (signal?.aborted) return null;
      const moovBytes = new Uint8Array(moovBuf);
      return inspectMoovBox(moovBytes, headerSize, moovBytes.byteLength);
    }
    pos += size;
  }
  return null;
}

const STREAM_HEAD_PROBE_BYTES = 65_536;
const STREAM_MAX_MOOV_TAIL_BYTES = 4 * 1024 * 1024;

function isLikelyIsoBmffMedia(mime?: string | null, name?: string | null): boolean {
  const lowerMime = (mime || "").toLowerCase();
  if (lowerMime.includes("mp4") || lowerMime.includes("quicktime") || lowerMime.includes("m4v")) return true;
  if (lowerMime && lowerMime !== "application/octet-stream") return false;
  return /\.(?:mp4|mov|m4v)$/i.test(name || "");
}

function findNextTopLevelBoxOffset(head: Uint8Array, totalSize: number): { offset: number; type: string } | null {
  let pos = 0;
  let steps = 0;
  while (pos + 8 <= head.byteLength && steps++ < MAX_BOX_STEPS) {
    let size = readUint32BE(head, pos);
    const type = readFourCC(head, pos + 4);
    let headerSize = 8;
    if (pos === 0 && !ISO_TOP_TYPES.has(type)) return null;
    if (size === 1) {
      if (pos + 16 > head.byteLength) return null;
      size = readUint32BE(head, pos + 8) * 0x100000000 + readUint32BE(head, pos + 12);
      headerSize = 16;
    } else if (size === 0) {
      size = totalSize - pos;
    }
    if (!Number.isFinite(size) || size < headerSize) return null;
    const next = pos + size;
    if (next >= head.byteLength && next < totalSize) {
      return { offset: next, type };
    }
    pos = next;
  }
  return null;
}

/**
 * Probes an HTTP Range-capable MP4/MOV stream URL (reading at most the initial 64 KiB
 * faststart header, or jumping directly to a trailing `moov` box when `mdat` comes first)
 * so silent streamed recordings hide unused volume controls from frame 0.
 */
export async function detectStreamMp4AudioTrack(
  url: string,
  opts?: {
    mime?: string | null | undefined;
    name?: string | null | undefined;
    size?: number | null | undefined;
    signal?: AbortSignal | undefined;
  },
): Promise<boolean | null> {
  if (!url || typeof fetch !== "function" || !isLikelyIsoBmffMedia(opts?.mime, opts?.name)) return null;
  try {
    const headRes = await fetch(url, {
      headers: { Range: `bytes=0-${STREAM_HEAD_PROBE_BYTES - 1}` },
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    if (!headRes.ok || opts?.signal?.aborted) return null;
    const headBuf = await headRes.arrayBuffer();
    if (opts?.signal?.aborted) return null;
    const direct = detectMp4AudioTrack(headBuf);
    if (direct !== null) return direct;

    const contentRange = headRes.headers.get("content-range") || "";
    const rangeMatch = /\/(\d+)$/.exec(contentRange);
    const totalSize = rangeMatch ? Number(rangeMatch[1]) : (opts?.size ?? 0);
    if (!Number.isFinite(totalSize) || totalSize <= headBuf.byteLength) return null;

    const nextBox = findNextTopLevelBoxOffset(new Uint8Array(headBuf), totalSize);
    if (!nextBox) return null;
    const tailLen = totalSize - nextBox.offset;
    if (tailLen < 16 || tailLen > STREAM_MAX_MOOV_TAIL_BYTES) return null;

    const tailRes = await fetch(url, {
      headers: { Range: `bytes=${nextBox.offset}-${totalSize - 1}` },
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });
    if (!tailRes.ok || opts?.signal?.aborted) return null;
    const tailBuf = await tailRes.arrayBuffer();
    if (opts?.signal?.aborted) return null;
    return detectMp4AudioTrack(tailBuf);
  } catch {
    return null;
  }
}

interface ExtendedVideoElement extends HTMLVideoElement {
  audioTracks?: { readonly length: number } | undefined;
  mozHasAudio?: boolean | undefined;
  webkitAudioDecodedByteCount?: number | undefined;
  webkitVideoDecodedByteCount?: number | undefined;
}

/**
 * Runtime detection on a mounted `<video>` element across WebKit, Firefox, and Chromium.
 * Returns `null` when inconclusive (e.g. Chromium before frames have decoded).
 */
export function detectVideoElementAudio(video: HTMLVideoElement): boolean | null {
  const v = video as ExtendedVideoElement;
  if (v.audioTracks && typeof v.audioTracks.length === "number") {
    return v.audioTracks.length > 0;
  }
  if (typeof v.mozHasAudio === "boolean") {
    return v.mozHasAudio;
  }
  if (typeof v.webkitAudioDecodedByteCount === "number") {
    if (v.webkitAudioDecodedByteCount > 0) return true;
    if (
      typeof v.webkitVideoDecodedByteCount === "number" &&
      v.webkitVideoDecodedByteCount > 0 &&
      v.currentTime > 0.15
    ) {
      return false;
    }
  }
  return null;
}
