// Lightweight WebCodecs Annex-B H.264 live stream decoder for Android `screenrecord` streams.
// Falls back cleanly via `onFallback()` when WebCodecs isn't available or the codec is rejected.

export interface H264PlayerOptions {
  canvas: HTMLCanvasElement;
  signal: AbortSignal;
  onFrameSize?: (width: number, height: number) => void;
  onFirstFrame?: () => void;
  onFallback?: (reason: string) => void;
}

export function isWebCodecsH264Supported(): boolean {
  return (
    typeof globalThis.VideoDecoder === "function" &&
    typeof globalThis.EncodedVideoChunk === "function"
  );
}

/** Splits an Annex-B byte stream into individual NAL units (without start codes). */
function extractNalUnits(buffer: Uint8Array): { nals: Uint8Array[]; remainder: Uint8Array } {
  const nals: Uint8Array[] = [];
  const starts: Array<{ pos: number; len: number }> = [];

  for (let i = 0; i < buffer.length - 3; i += 1) {
    if (buffer[i] === 0 && buffer[i + 1] === 0) {
      if (buffer[i + 2] === 1) {
        starts.push({ pos: i, len: 3 });
        i += 2;
      } else if (i + 3 < buffer.length && buffer[i + 2] === 0 && buffer[i + 3] === 1) {
        starts.push({ pos: i, len: 4 });
        i += 3;
      }
    }
  }

  if (starts.length === 0) {
    return { nals, remainder: buffer };
  }

  for (let i = 0; i < starts.length - 1; i += 1) {
    const cur = starts[i]!;
    const next = starts[i + 1]!;
    const start = cur.pos + cur.len;
    if (next.pos > start) {
      nals.push(buffer.subarray(start, next.pos));
    }
  }

  const last = starts[starts.length - 1]!;
  return { nals, remainder: buffer.slice(last.pos) };
}

function toHex2(n: number): string {
  return n.toString(16).padStart(2, "0");
}

function codecFromSps(sps: Uint8Array): string {
  if (sps.length >= 4) {
    return `avc1.${toHex2(sps[1]!)}${toHex2(sps[2]!)}${toHex2(sps[3]!)}`;
  }
  return "avc1.64002a";
}

function joinAnnexB(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += 4 + p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out[off] = 0;
    out[off + 1] = 0;
    out[off + 2] = 0;
    out[off + 3] = 1;
    off += 4;
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export async function playH264Stream(stream: ReadableStream<Uint8Array>, opts: H264PlayerOptions): Promise<void> {
  if (!isWebCodecsH264Supported()) {
    opts.onFallback?.("WebCodecs VideoDecoder unavailable");
    return;
  }

  const ctx = opts.canvas.getContext("2d", { alpha: false, desynchronized: true });
  if (!ctx) {
    opts.onFallback?.("Canvas 2D context unavailable");
    return;
  }

  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  let configured = false;
  let configuredCodec = "";
  let gotFirstFrame = false;
  let lastWidth = 0;
  let lastHeight = 0;
  let timestampUs = 0;
  let failed = false;

  const decoder = new VideoDecoder({
    output: (frame) => {
      try {
        const w = frame.displayWidth;
        const h = frame.displayHeight;
        if (w > 0 && h > 0 && (w !== lastWidth || h !== lastHeight)) {
          lastWidth = w;
          lastHeight = h;
          opts.canvas.width = w;
          opts.canvas.height = h;
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = "high";
          opts.onFrameSize?.(w, h);
        }
        ctx.drawImage(frame, 0, 0, opts.canvas.width, opts.canvas.height);
        if (!gotFirstFrame) {
          gotFirstFrame = true;
          opts.onFirstFrame?.();
        }
      } finally {
        frame.close();
      }
    },
    error: (err) => {
      if (!failed && !opts.signal.aborted) {
        failed = true;
        opts.onFallback?.(err instanceof Error ? err.message : "H.264 decode error");
      }
    },
  });

  const reader = stream.getReader();
  const abortHandler = () => {
    void reader.cancel().catch(() => {});
    try {
      if (decoder.state !== "closed") decoder.close();
    } catch {
      // ignore
    }
  };
  opts.signal.addEventListener("abort", abortHandler, { once: true });

  let pending = new Uint8Array(0);
  try {
    while (!opts.signal.aborted && !failed) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;

      const combined = new Uint8Array(pending.length + value.length);
      combined.set(pending, 0);
      combined.set(value, pending.length);

      const { nals, remainder } = extractNalUnits(combined);
      pending = new Uint8Array(remainder);

      for (const nal of nals) {
        if (nal.length === 0) continue;
        const nalType = nal[0]! & 0x1f;
        if (nalType === 7) {
          sps = nal.slice();
          continue;
        }
        if (nalType === 8) {
          pps = nal.slice();
          continue;
        }
        if (nalType === 6 || nalType === 9) {
          // SEI / AUD
          continue;
        }
        const isKey = nalType === 5;
        if (!configured && sps && pps && isKey) {
          configuredCodec = codecFromSps(sps);
          try {
            decoder.configure({
              codec: configuredCodec,
              optimizeForLatency: true,
              hardwareAcceleration: "prefer-hardware",
            });
            configured = true;
          } catch (err) {
            failed = true;
            opts.onFallback?.(err instanceof Error ? err.message : "Codec configure failed");
            return;
          }
        }
        if (!configured || decoder.state !== "configured") continue;
        if (decoder.decodeQueueSize > 3 && !isKey) {
          // Drop non-key frames under backpressure to keep latency ultra-low.
          continue;
        }
        const data = isKey && sps && pps ? joinAnnexB([sps, pps, nal]) : joinAnnexB([nal]);
        try {
          decoder.decode(
            new EncodedVideoChunk({
              type: isKey ? "key" : "delta",
              timestamp: timestampUs,
              data,
            }),
          );
          timestampUs += 16_667;
        } catch {
          // ignore transient decode error; next keyframe recovers
        }
      }
    }
  } finally {
    opts.signal.removeEventListener("abort", abortHandler);
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    try {
      if (decoder.state !== "closed") decoder.close();
    } catch {
      // ignore
    }
  }
}
