// Pure browser 16kHz Mono PCM16 WAV microphone recorder for zero-ffmpeg offline Sherpa-ONNX STT.
// Supports gesture-bound AudioContext pre-unlocking (Safari/iOS/WKWebView), real-time RMS level metering,
// silence detection, and bounded max duration so remote Relay/WAN uploads stay compact and reliable.

const TARGET_SAMPLE_RATE = 16_000;
const DEFAULT_MAX_DURATION_MS = 5 * 60 * 1000; // 5 min (~9.6 MB 16kHz PCM16 WAV)
const LEVEL_EMIT_INTERVAL_MS = 50;

/** Linearly resamples mono Float32 PCM samples to 16kHz for Sherpa-ONNX / Whisper ASR. */
export function downsampleTo16k(samples: Float32Array, inputSampleRate: number): Float32Array {
  if (!Number.isFinite(inputSampleRate) || inputSampleRate <= 0 || inputSampleRate === TARGET_SAMPLE_RATE) {
    return samples;
  }
  const ratio = inputSampleRate / TARGET_SAMPLE_RATE;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcIdx = i * ratio;
    const low = Math.floor(srcIdx);
    const high = Math.min(samples.length - 1, low + 1);
    const frac = srcIdx - low;
    out[i] = (samples[low] ?? 0) * (1 - frac) + (samples[high] ?? 0) * frac;
  }
  return out;
}

/** Encodes mono Float32 PCM samples into a standard RIFF/WAVE 16-bit signed PCM Blob. */
export function encodeWavPcm16(samples: Float32Array, sampleRate = TARGET_SAMPLE_RATE): Blob {
  const pcm = new Uint8Array(samples.length * 2);
  const view = new DataView(pcm.buffer);
  for (let i = 0; i < samples.length; i++) writeSample(view, i, samples[i] ?? 0);
  return wavFromPcm([pcm], sampleRate);
}

function writeSample(view: DataView, index: number, raw: number) {
  const s = Math.max(-1, Math.min(1, raw));
  view.setInt16(index * 2, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
}

export type PcmBlock = Uint8Array<ArrayBuffer>;

export function wavFromPcm(parts: readonly PcmBlock[], sampleRate = TARGET_SAMPLE_RATE): Blob {
  const dataSize = parts.reduce((total, part) => total + part.byteLength, 0);
  const buffer = new ArrayBuffer(44);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  return new Blob([buffer, ...parts], { type: "audio/wav" });
}

// 320 ms of mono 16 kHz PCM16. A stalled stream must not replay arbitrarily old speech.
export const LIVE_PCM_QUEUE_BYTES = (TARGET_SAMPLE_RATE * 2 * 320) / 1000;

// One encoder per microphone activation. Keep its phase through pauses and transcript boundaries.
// Track absolute sample positions so callback boundaries never duplicate or skip a fractional sample.
// Defer interpolation across a boundary until the next block supplies its first sample.
export function createPcmEncoder(rate: number) {
  const ratio = rate / TARGET_SAMPLE_RATE;
  let inputCount = 0;
  let outputCount = 0;
  let last = 0;
  return (samples: Float32Array): PcmBlock => {
    const end = inputCount + samples.length;
    const target = Math.floor((end - 1) / ratio) + 1;
    const bytes = new Uint8Array(Math.max(0, target - outputCount) * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; outputCount < target; outputCount++, i++) {
      const pos = outputCount * ratio - inputCount;
      const low = Math.floor(pos);
      const fraction = pos - low;
      const left = low < 0 ? last : (samples[low] ?? 0);
      writeSample(view, i, Math.fround(left * (1 - fraction) + (samples[low + 1] ?? left) * fraction));
    }
    inputCount = end;
    last = samples[samples.length - 1] ?? last;
    return bytes;
  };
}

export interface WavRecorderStats {
  sampleCount: number;
  peakLevel: number;
  durationMs: number;
  contextState: AudioContextState | "closed";
}

export interface WavRecorderHandle {
  stop(): Promise<Blob>;
  abort(): void;
  getStats(): WavRecorderStats;
}

export interface StartWavRecorderOptions {
  /** Pre-created AudioContext unlocked synchronously inside a user click/tap gesture (critical for Safari/iOS). */
  audioContext?: AudioContext | null;
  /** Throttled normalized microphone amplitude callback (`0..1`) for live waveform meters. */
  onLevel?: (level: number) => void;
  onPcm?: (pcm: PcmBlock, rms: number) => void;
  /** Maximum recording length before auto-stopping (defaults to 5 minutes). */
  maxDurationMs?: number;
  /** Called when `maxDurationMs` is reached so the UI can transition cleanly into transcription. */
  onMaxDuration?: () => void;
}

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

/**
 * Creates and immediately resumes an `AudioContext` synchronously inside a user gesture.
 * Call this BEFORE any `await` (such as `getUserMedia` or remote Host lookups) so Safari, iOS WKWebView,
 * and mobile Chrome do not freeze the context in `"suspended"` state.
 */
export function createUnlockedAudioContext(): AudioContext | null {
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;
  try {
    const ctx = new Ctor();
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      void ctx.resume().catch(() => {});
    }
    return ctx;
  } catch {
    return null;
  }
}

export function closeAudioContextQuietly(ctx: AudioContext | null | undefined): void {
  if (!ctx) return;
  try {
    if (ctx.state !== "closed") {
      void ctx.close().catch(() => {});
    }
  } catch {
    // ignore
  }
}

/**
 * Starts a direct 16kHz PCM16 WAV capture on an active microphone `MediaStream`.
 * Returns `null` when Web Audio APIs are unavailable so callers can fall back to `MediaRecorder`.
 */
export function startWavRecorder(stream: MediaStream, options: StartWavRecorderOptions = {}): WavRecorderHandle | null {
  let ctx: AudioContext | null = options.audioContext ?? null;
  const ownsCtx = !options.audioContext;
  if (!ctx) {
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
    } catch {
      return null;
    }
  }

  let source: MediaStreamAudioSourceNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let muteGain: GainNode | null = null;
  try {
    if (typeof ctx.createMediaStreamSource !== "function" || typeof ctx.createScriptProcessor !== "function") {
      if (ownsCtx) closeAudioContextQuietly(ctx);
      return null;
    }
    const sampleRate = ctx.sampleRate || 48_000;
    const maxSamples = Math.max(
      sampleRate,
      Math.round((sampleRate * (options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS)) / 1000),
    );
    const chunks: PcmBlock[] = [];
    const encode = createPcmEncoder(sampleRate);
    let totalLen = 0;
    let peakLevel = 0;
    let lastEmitAt = 0;
    let closed = false;
    let maxTriggered = false;

    source = ctx.createMediaStreamSource(stream);
    processor = ctx.createScriptProcessor(4096, 1, 1);
    muteGain = ctx.createGain();
    muteGain.gain.value = 0;

    processor.onaudioprocess = (ev) => {
      if (closed) return;
      const input = ev.inputBuffer.getChannelData(0);
      if (!input || input.length === 0) return;

      let sumSq = 0;
      for (let i = 0; i < input.length; i++) {
        const s = input[i] ?? 0;
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / input.length);
      const level = Math.min(1, (rms * 5.2) ** 0.72);
      if (level > peakLevel) peakLevel = level;

      if (options.onLevel) {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (now - lastEmitAt >= LEVEL_EMIT_INTERVAL_MS) {
          lastEmitAt = now;
          options.onLevel(level);
        }
      }

      const remaining = maxSamples - totalLen;
      if (remaining > 0) {
        const take = Math.min(input.length, remaining);
        const pcm = encode(take === input.length ? input : input.subarray(0, take));
        chunks.push(pcm);
        totalLen += take;
        options.onPcm?.(pcm, rms);
      }
      if (totalLen >= maxSamples && !maxTriggered) {
        maxTriggered = true;
        options.onMaxDuration?.();
      }
    };

    const resumeIfInterrupted = () => {
      if (closed || !ctx) return;
      const st = ctx.state as string;
      if ((st === "suspended" || st === "interrupted") && typeof ctx.resume === "function") {
        void ctx.resume().catch(() => {});
      }
    };
    const onStateChange = () => resumeIfInterrupted();
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        resumeIfInterrupted();
      }
    };
    ctx.addEventListener?.("statechange", onStateChange);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    source.connect(processor);
    processor.connect(muteGain);
    muteGain.connect(ctx.destination);
    resumeIfInterrupted();

    const teardown = () => {
      if (closed) return;
      closed = true;
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      try {
        ctx?.removeEventListener?.("statechange", onStateChange);
      } catch {
        // ignore
      }
      try {
        if (processor) processor.onaudioprocess = null;
        processor?.disconnect();
      } catch {
        // ignore
      }
      try {
        source?.disconnect();
      } catch {
        // ignore
      }
      try {
        muteGain?.disconnect();
      } catch {
        // ignore
      }
      if (ctx) {
        const toClose = ctx;
        ctx = null;
        closeAudioContextQuietly(toClose);
      }
    };

    return {
      async stop(): Promise<Blob> {
        teardown();
        if (totalLen === 0) return new Blob([], { type: "audio/wav" });
        const blob = wavFromPcm(chunks);
        chunks.length = 0;
        return blob;
      },
      abort(): void {
        teardown();
        chunks.length = 0;
      },
      getStats(): WavRecorderStats {
        return {
          sampleCount: totalLen,
          peakLevel,
          durationMs: Math.round((totalLen / sampleRate) * 1000),
          contextState: ctx ? ctx.state : "closed",
        };
      },
    };
  } catch {
    closeAudioContextQuietly(ctx);
    return null;
  }
}

/**
 * Attaches a lightweight read-only Web Audio `AnalyserNode` to a `MediaStream` for live waveform levels
 * when capturing via `MediaRecorder` instead of `startWavRecorder`.
 */
export function startStreamLevelMeter(
  stream: MediaStream,
  onLevel: (level: number) => void,
  audioContext?: AudioContext | null,
): (() => void) | null {
  let ctx: AudioContext | null = audioContext ?? null;
  if (!ctx) {
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
    } catch {
      return null;
    }
  }
  if (typeof ctx.createMediaStreamSource !== "function" || typeof ctx.createAnalyser !== "function") {
    closeAudioContextQuietly(ctx);
    return null;
  }
  try {
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.65;
    const resumeMeterCtx = () => {
      if (stopped || !ctx) return;
      const st = ctx.state as string;
      if ((st === "suspended" || st === "interrupted") && typeof ctx.resume === "function") {
        void ctx.resume().catch(() => {});
      }
    };
    let stopped = false;
    const onMeterStateChange = () => resumeMeterCtx();
    const onMeterVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        resumeMeterCtx();
      }
    };
    ctx.addEventListener?.("statechange", onMeterStateChange);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onMeterVisibility);
    }
    source.connect(analyser);
    resumeMeterCtx();
    const buf = new Uint8Array(analyser.fftSize);
    const timer = window.setInterval(() => {
      analyser.getByteTimeDomainData(buf);
      let sumSq = 0;
      for (let i = 0; i < buf.length; i++) {
        const centered = ((buf[i] ?? 128) - 128) / 128;
        sumSq += centered * centered;
      }
      const rms = Math.sqrt(sumSq / buf.length);
      onLevel(Math.min(1, (rms * 5.2) ** 0.72));
    }, LEVEL_EMIT_INTERVAL_MS);
    return () => {
      if (stopped) return;
      stopped = true;
      window.clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onMeterVisibility);
      }
      try {
        ctx?.removeEventListener?.("statechange", onMeterStateChange);
      } catch {
        // ignore
      }
      try {
        source.disconnect();
        analyser.disconnect();
      } catch {
        // ignore
      }
      const toClose = ctx;
      ctx = null;
      closeAudioContextQuietly(toClose);
    };
  } catch {
    closeAudioContextQuietly(ctx);
    return null;
  }
}
