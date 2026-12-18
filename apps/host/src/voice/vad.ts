// Low-latency 16 kHz mono PCM16 Voice Activity Detector (VAD):
// - Adaptive noise-floor RMS + zero-crossing rate (ZCR) onset/offset detection
// - Ultra-fast barge-in onset (default 2 frames = 40 ms at 20 ms framing, < 100 ms)
// - Configurable endpointing silence window (default 550 ms)
// - Optional pluggable Silero ONNX VAD backend without hard native dependencies.

export const VAD_DEFAULT_SAMPLE_RATE = 16_000;
export const VAD_DEFAULT_FRAME_MS = 20;
export const VAD_DEFAULT_SPEECH_THRESHOLD = 0.018;
export const VAD_DEFAULT_SILERO_THRESHOLD = 0.5;
export const VAD_DEFAULT_MIN_SPEECH_FRAMES = 2;
export const VAD_DEFAULT_MIN_SILENCE_MS = 550;
export const VAD_DEFAULT_INITIAL_NOISE_FLOOR = 0.004;
export const VAD_DEFAULT_NOISE_FLOOR_MULTIPLIER = 2.6;
export const VAD_DEFAULT_MIN_NOISE_FLOOR = 0.001;
export const VAD_DEFAULT_MAX_NOISE_FLOOR = 0.12;
export const VAD_DEFAULT_CONTINUATION_FACTOR = 0.7;
export const VAD_DEFAULT_MIN_ZCR = 0.005;
export const VAD_DEFAULT_MAX_ZCR = 0.42;
export const VAD_DEFAULT_HIGH_ENERGY_MAX_ZCR = 0.62;

export type VadTransition = "speech_start" | "speech_continue" | "speech_end" | "silence";
export type VadMode = "silero" | "adaptive_energy";

export interface VadFrameMetrics {
  readonly rms: number;
  readonly peak: number;
  readonly zcr: number;
  readonly noiseFloorRms: number;
  readonly effectiveThreshold: number;
  readonly probability: number;
  readonly durationMs: number;
  readonly sampleCount: number;
}

export interface VadFrameResult {
  readonly transition: VadTransition;
  readonly isSpeech: boolean;
  readonly vadMode: VadMode;
  readonly tsMs: number;
  readonly speechDurationMs: number;
  readonly silenceDurationMs: number;
  readonly metrics: VadFrameMetrics;
}

export interface VadProcessedFrame {
  readonly frame: Int16Array;
  readonly result: VadFrameResult;
}

/**
 * Pluggable Silero ONNX VAD interface.
 * Drops into `VoiceActivityDetector` seamlessly when a Silero model + runtime are present,
 * while keeping the adaptive energy detector zero-dependency when absent.
 */
export interface SileroVadBackend {
  readonly name?: string;
  /** Evaluates a normalized float32 (`[-1, 1]`) mono audio frame and returns speech probability in `[0, 1]`. */
  processFrame(samples: Float32Array, sampleRate: number): number;
  /** Resets internal LSTM/RNN state between utterances or sessions. */
  reset(): void;
  /** Optional cleanup hook for native/ONNX resources. */
  dispose?(): void;
}

export interface VoiceActivityDetectorOptions {
  /** Audio sample rate in Hz (default `16_000`). */
  sampleRate?: number;
  /** Target frame duration in milliseconds for `processAudio` slicing (default `20`, typical `20–40`). */
  frameDurationMs?: number;
  /** Minimum RMS amplitude threshold in `[0, 1]` for speech onset in adaptive energy mode (default `0.018`). */
  speechThreshold?: number;
  /** Speech probability threshold in `[0, 1]` when a `SileroVadBackend` is active (default `0.5`). */
  sileroThreshold?: number;
  /** Consecutive speech-positive frames required to emit `speech_start` (default `2` = 40 ms at 20 ms frames). */
  minSpeechFrames?: number;
  /** Trailing silence duration in ms before emitting `speech_end` (default `550`). */
  minSilenceMs?: number;
  /** Starting estimate for ambient background noise RMS (default `0.004`). */
  initialNoiseFloor?: number;
  /** Multiplier applied to tracked `noiseFloorRms` to compute adaptive onset threshold (default `2.6`). */
  noiseFloorMultiplier?: number;
  /** Lower clamp for adaptive noise floor RMS (default `0.001`). */
  minNoiseFloor?: number;
  /** Upper clamp for adaptive noise floor RMS (default `0.12`). */
  maxNoiseFloor?: number;
  /** Hysteresis multiplier for speech continuation once already speaking (default `0.7`). */
  continuationFactor?: number;
  /** Minimum zero-crossing rate for voiced/unvoiced speech to reject DC offsets (default `0.005`). */
  minZcr?: number;
  /** Maximum zero-crossing rate for moderate-energy speech to reject broadband hiss/white noise (default `0.42`). */
  maxZcr?: number;
  /** Relaxed maximum ZCR allowed for very high-energy speech frames such as close-mic fricatives (default `0.62`). */
  highEnergyMaxZcr?: number;
  /** Optional pluggable Silero ONNX VAD backend. */
  sileroBackend?: SileroVadBackend | null;
  /** Monotonic/wall clock provider for timestamps when callers omit `tsMs`. */
  now?: () => number;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/** Decodes little-endian signed 16-bit PCM bytes into a fresh `Int16Array` (alignment- and endian-safe). */
export function pcm16BytesToInt16(bytes: Uint8Array): Int16Array {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const out = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const lo = bytes[i * 2] ?? 0;
    const hi = bytes[i * 2 + 1] ?? 0;
    out[i] = ((lo | (hi << 8)) << 16) >> 16;
  }
  return out;
}

/** Encodes `Int16Array` samples into little-endian PCM16 bytes. */
export function int16ToPcm16Bytes(samples: Int16Array): Buffer {
  const out = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    out.writeInt16LE(samples[i] ?? 0, i * 2);
  }
  return out;
}

/** Normalizes signed 16-bit PCM samples into `Float32Array` values in `[-1, 1]`. */
export function pcm16ToFloat32(samples: Int16Array): Float32Array {
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = (samples[i] ?? 0) / 32_768;
    out[i] = s < -1 ? -1 : s > 1 ? 1 : s;
  }
  return out;
}

/** Computes normalized RMS energy, peak amplitude, and zero-crossing rate for a PCM16 frame. */
export function computePcm16Metrics(
  samples: Int16Array,
  sampleRate = VAD_DEFAULT_SAMPLE_RATE,
): { rms: number; peak: number; zcr: number; durationMs: number; sampleCount: number } {
  const count = samples.length;
  if (count === 0) {
    return { rms: 0, peak: 0, zcr: 0, durationMs: 0, sampleCount: 0 };
  }
  let sumSq = 0;
  let peak = 0;
  let crossings = 0;
  let prev = samples[0] ?? 0;
  for (let i = 0; i < count; i++) {
    const raw = samples[i] ?? 0;
    const norm = raw / 32_768;
    const abs = Math.abs(norm);
    sumSq += norm * norm;
    if (abs > peak) peak = abs;
    if (i > 0 && ((prev >= 0 && raw < 0) || (prev < 0 && raw >= 0))) {
      crossings += 1;
    }
    prev = raw;
  }
  const rms = Math.sqrt(sumSq / count);
  const zcr = count > 1 ? crossings / (count - 1) : 0;
  const durationMs = (count / sampleRate) * 1000;
  return { rms, peak, zcr, durationMs, sampleCount: count };
}

export class VoiceActivityDetector {
  readonly #sampleRate: number;
  readonly #frameDurationMs: number;
  readonly #frameSizeSamples: number;
  readonly #speechThreshold: number;
  readonly #sileroThreshold: number;
  readonly #minSpeechFrames: number;
  readonly #minSilenceMs: number;
  #endpointHintMs: number | undefined;

  /** A recognition hint applies only to the current stretch of speech. */
  setEndpointHint(ms: number): void {
    if (this.#inSpeech && Number.isFinite(ms)) this.#endpointHintMs = clamp(ms, 240, 1000);
  }
  readonly #initialNoiseFloor: number;
  readonly #noiseFloorMultiplier: number;
  readonly #minNoiseFloor: number;
  readonly #maxNoiseFloor: number;
  readonly #continuationFactor: number;
  readonly #minZcr: number;
  readonly #maxZcr: number;
  readonly #highEnergyMaxZcr: number;
  readonly #silero: SileroVadBackend | null;
  readonly #now: () => number;

  #noiseFloorRms: number;
  #inSpeech = false;
  #consecutiveSpeechFrames = 0;
  #pendingSpeechMs = 0;
  #speechDurationMs = 0;
  #silenceAccumMs = 0;
  #pendingSamples = new Int16Array(0);

  constructor(options: VoiceActivityDetectorOptions = {}) {
    this.#sampleRate = Math.max(8_000, Math.round(options.sampleRate ?? VAD_DEFAULT_SAMPLE_RATE));
    this.#frameDurationMs = clamp(options.frameDurationMs ?? VAD_DEFAULT_FRAME_MS, 10, 60);
    this.#frameSizeSamples = Math.max(1, Math.round((this.#sampleRate * this.#frameDurationMs) / 1000));
    this.#speechThreshold = clamp(options.speechThreshold ?? VAD_DEFAULT_SPEECH_THRESHOLD, 0.001, 0.95);
    this.#sileroThreshold = clamp(options.sileroThreshold ?? VAD_DEFAULT_SILERO_THRESHOLD, 0.05, 0.99);
    this.#minSpeechFrames = Math.max(1, Math.round(options.minSpeechFrames ?? VAD_DEFAULT_MIN_SPEECH_FRAMES));
    this.#minSilenceMs = Math.max(20, Math.round(options.minSilenceMs ?? VAD_DEFAULT_MIN_SILENCE_MS));
    this.#minNoiseFloor = clamp(options.minNoiseFloor ?? VAD_DEFAULT_MIN_NOISE_FLOOR, 0.0001, 0.2);
    this.#maxNoiseFloor = clamp(options.maxNoiseFloor ?? VAD_DEFAULT_MAX_NOISE_FLOOR, this.#minNoiseFloor, 0.5);
    this.#initialNoiseFloor = clamp(
      options.initialNoiseFloor ?? VAD_DEFAULT_INITIAL_NOISE_FLOOR,
      this.#minNoiseFloor,
      this.#maxNoiseFloor,
    );
    this.#noiseFloorMultiplier = clamp(options.noiseFloorMultiplier ?? VAD_DEFAULT_NOISE_FLOOR_MULTIPLIER, 1.1, 10);
    this.#continuationFactor = clamp(options.continuationFactor ?? VAD_DEFAULT_CONTINUATION_FACTOR, 0.25, 1.0);
    this.#minZcr = clamp(options.minZcr ?? VAD_DEFAULT_MIN_ZCR, 0, 0.5);
    this.#maxZcr = clamp(options.maxZcr ?? VAD_DEFAULT_MAX_ZCR, this.#minZcr, 1.0);
    this.#highEnergyMaxZcr = clamp(options.highEnergyMaxZcr ?? VAD_DEFAULT_HIGH_ENERGY_MAX_ZCR, this.#maxZcr, 1.0);
    this.#silero = options.sileroBackend ?? null;
    this.#now = options.now ?? Date.now;
    this.#noiseFloorRms = this.#initialNoiseFloor;
  }

  get mode(): VadMode {
    return this.#silero ? "silero" : "adaptive_energy";
  }

  get sampleRate(): number {
    return this.#sampleRate;
  }

  get endpointMs(): number {
    return this.#endpointHintMs ?? this.#minSilenceMs;
  }

  get frameDurationMs(): number {
    return this.#frameDurationMs;
  }

  get frameSizeSamples(): number {
    return this.#frameSizeSamples;
  }

  get inSpeech(): boolean {
    return this.#inSpeech;
  }

  get noiseFloorRms(): number {
    return this.#noiseFloorRms;
  }

  get effectiveThreshold(): number {
    return Math.max(this.#speechThreshold, this.#noiseFloorRms * this.#noiseFloorMultiplier);
  }

  /** Evaluates a single PCM16 frame (typically 20–40 ms = 320–640 samples at 16 kHz) and returns the VAD transition. */
  processFrame(input: Int16Array | Uint8Array, tsMs?: number): VadFrameResult {
    const samples = input instanceof Int16Array ? input : pcm16BytesToInt16(input);
    const frameTs = tsMs ?? this.#now();
    const base = computePcm16Metrics(samples, this.#sampleRate);
    const effectiveThreshold = this.effectiveThreshold;

    let probability: number;
    let frameIsSpeech: boolean;

    if (this.#silero) {
      const float32 = pcm16ToFloat32(samples);
      probability = clamp(this.#silero.processFrame(float32, this.#sampleRate), 0, 1);
      const activeSileroThreshold = this.#inSpeech
        ? this.#sileroThreshold * this.#continuationFactor
        : this.#sileroThreshold;
      frameIsSpeech = samples.length > 0 && probability >= activeSileroThreshold;
    } else {
      const activeThreshold = this.#inSpeech ? effectiveThreshold * this.#continuationFactor : effectiveThreshold;
      const zcrCeiling = base.rms >= effectiveThreshold * 3.0 ? this.#highEnergyMaxZcr : this.#maxZcr;
      const zcrInSpeechBand = base.zcr >= this.#minZcr && base.zcr <= zcrCeiling;
      const ratio = activeThreshold > 0 ? base.rms / activeThreshold : 0;
      const energyProb = clamp(ratio / (1 + ratio), 0, 1);
      probability = zcrInSpeechBand ? energyProb : energyProb * 0.25;
      frameIsSpeech = samples.length > 0 && base.rms >= activeThreshold && zcrInSpeechBand;

      // Adapt ambient noise floor only outside active speech and exclude DC rails / extreme transients
      // so hardware bias or brief loud clacks never inflate the floor and deafen subsequent speech.
      if (!this.#inSpeech && !frameIsSpeech && samples.length > 0 && base.zcr >= this.#minZcr) {
        const cappedTarget =
          base.rms < this.#noiseFloorRms
            ? base.rms
            : Math.min(base.rms, this.#noiseFloorRms * 2.5, this.#maxNoiseFloor);
        const alpha = cappedTarget < this.#noiseFloorRms ? 0.15 : 0.06;
        this.#noiseFloorRms = clamp(
          this.#noiseFloorRms * (1 - alpha) + cappedTarget * alpha,
          this.#minNoiseFloor,
          this.#maxNoiseFloor,
        );
      }
    }

    let transition: VadTransition = "silence";
    let reportedSpeechDurationMs = this.#speechDurationMs;
    let reportedSilenceDurationMs = this.#silenceAccumMs;

    if (!this.#inSpeech) {
      if (frameIsSpeech) {
        this.#consecutiveSpeechFrames += 1;
        this.#pendingSpeechMs += base.durationMs;
        if (this.#consecutiveSpeechFrames >= this.#minSpeechFrames) {
          this.#inSpeech = true;
          this.#endpointHintMs = undefined;
          this.#silenceAccumMs = 0;
          this.#speechDurationMs = this.#pendingSpeechMs;
          this.#pendingSpeechMs = 0;
          transition = "speech_start";
          reportedSpeechDurationMs = this.#speechDurationMs;
          reportedSilenceDurationMs = 0;
        } else {
          transition = "silence";
          reportedSpeechDurationMs = 0;
          reportedSilenceDurationMs = 0;
        }
      } else {
        this.#consecutiveSpeechFrames = 0;
        this.#pendingSpeechMs = 0;
        transition = "silence";
        reportedSpeechDurationMs = 0;
        reportedSilenceDurationMs = 0;
      }
    } else if (frameIsSpeech) {
      this.#silenceAccumMs = 0;
      this.#speechDurationMs += base.durationMs;
      transition = "speech_continue";
      reportedSpeechDurationMs = this.#speechDurationMs;
      reportedSilenceDurationMs = 0;
    } else {
      this.#silenceAccumMs += base.durationMs;
      this.#speechDurationMs += base.durationMs;
      if (this.#silenceAccumMs >= this.endpointMs) {
        const spokenDuration = Math.max(0, Math.round(this.#speechDurationMs - this.#silenceAccumMs));
        const endedSilence = Math.round(this.#silenceAccumMs);
        this.#inSpeech = false;
        this.#consecutiveSpeechFrames = 0;
        this.#pendingSpeechMs = 0;
        this.#speechDurationMs = 0;
        this.#silenceAccumMs = 0;
        transition = "speech_end";
        reportedSpeechDurationMs = spokenDuration;
        reportedSilenceDurationMs = endedSilence;
      } else {
        transition = "speech_continue";
        reportedSpeechDurationMs = Math.round(this.#speechDurationMs);
        reportedSilenceDurationMs = Math.round(this.#silenceAccumMs);
      }
    }

    return {
      transition,
      isSpeech: this.#inSpeech,
      vadMode: this.mode,
      tsMs: frameTs,
      speechDurationMs: Math.round(reportedSpeechDurationMs),
      silenceDurationMs: Math.round(reportedSilenceDurationMs),
      metrics: {
        rms: base.rms,
        peak: base.peak,
        zcr: base.zcr,
        noiseFloorRms: this.#noiseFloorRms,
        effectiveThreshold,
        probability,
        durationMs: base.durationMs,
        sampleCount: base.sampleCount,
      },
    };
  }

  /**
   * Slices arbitrary-length PCM16 chunks into fixed `frameSizeSamples` frames (preserving any
   * sub-frame remainder across calls) and returns both each frame and its `VadFrameResult`.
   */
  processAudioWithFrames(input: Int16Array | Uint8Array, startTsMs?: number): VadProcessedFrame[] {
    const incoming = input instanceof Int16Array ? input : pcm16BytesToInt16(input);
    if (incoming.length === 0) return [];

    let combined: Int16Array;
    if (this.#pendingSamples.length > 0) {
      combined = new Int16Array(this.#pendingSamples.length + incoming.length);
      combined.set(this.#pendingSamples, 0);
      combined.set(incoming, this.#pendingSamples.length);
    } else {
      combined = incoming;
    }

    const frameSize = this.#frameSizeSamples;
    const fullFrames = Math.floor(combined.length / frameSize);
    const baseTs = startTsMs ?? this.#now();
    const results: VadProcessedFrame[] = [];

    for (let i = 0; i < fullFrames; i++) {
      const start = i * frameSize;
      const frame = combined.slice(start, start + frameSize);
      const frameTs = Math.round(baseTs + i * this.#frameDurationMs);
      results.push({
        frame,
        result: this.processFrame(frame, frameTs),
      });
    }

    const remainderStart = fullFrames * frameSize;
    this.#pendingSamples = remainderStart < combined.length ? combined.slice(remainderStart) : new Int16Array(0);
    return results;
  }

  /** Convenience wrapper returning only `VadFrameResult[]` for an arbitrary-length PCM16 chunk. */
  processAudio(input: Int16Array | Uint8Array, startTsMs?: number): VadFrameResult[] {
    return this.processAudioWithFrames(input, startTsMs).map((entry) => entry.result);
  }

  /** Forces an active speech segment to close immediately (e.g. on stream flush/stop). */
  forceEnd(tsMs?: number): VadFrameResult | null {
    if (!this.#inSpeech) return null;
    const spokenDuration = Math.max(0, Math.round(this.#speechDurationMs - this.#silenceAccumMs));
    const endedSilence = Math.round(this.#silenceAccumMs);
    this.#inSpeech = false;
    this.#consecutiveSpeechFrames = 0;
    this.#pendingSpeechMs = 0;
    this.#speechDurationMs = 0;
    this.#silenceAccumMs = 0;
    this.#pendingSamples = new Int16Array(0);
    return {
      transition: "speech_end",
      isSpeech: false,
      vadMode: this.mode,
      tsMs: tsMs ?? this.#now(),
      speechDurationMs: spokenDuration,
      silenceDurationMs: endedSilence,
      metrics: {
        rms: 0,
        peak: 0,
        zcr: 0,
        noiseFloorRms: this.#noiseFloorRms,
        effectiveThreshold: this.effectiveThreshold,
        probability: 0,
        durationMs: 0,
        sampleCount: 0,
      },
    };
  }

  /** Resets all internal speech/silence state, pending remainder samples, and noise-floor tracking. */
  reset(): void {
    this.#inSpeech = false;
    this.#consecutiveSpeechFrames = 0;
    this.#pendingSpeechMs = 0;
    this.#speechDurationMs = 0;
    this.#silenceAccumMs = 0;
    this.#noiseFloorRms = this.#initialNoiseFloor;
    this.#pendingSamples = new Int16Array(0);
    this.#silero?.reset();
  }

  /** Releases pending audio buffers and disposes an attached Silero backend if present. */
  dispose(): void {
    this.#pendingSamples = new Int16Array(0);
    this.#inSpeech = false;
    this.#consecutiveSpeechFrames = 0;
    this.#pendingSpeechMs = 0;
    this.#speechDurationMs = 0;
    this.#silenceAccumMs = 0;
    this.#silero?.dispose?.();
  }
}
