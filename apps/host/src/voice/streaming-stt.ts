// Host streaming voice STT + VAD + ultra-fast barge-in coordinator and WebSocket handler (`/api/voice/stream`).
// Supports:
// 1. In-process `sherpa-onnx-online` (`OnlineRecognizer`) with streaming Zipformer/Paraformer models
// 2. Bounded sliding-window incremental transcription fallback via `LocalVoiceManager.transcribeAudio(...)`
// 3. Pluggable `StreamingRecognizerBackend` for custom engines & deterministic tests
// 4. Graceful VAD-only degradation when no STT model is installed yet (barge-in still fires < 100 ms).
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { VoiceTranscribeResult } from "@ramulus/core";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import {
  type OnlineSttModelFiles,
  type SherpaOnlineRecognizerCtor,
  type SherpaOnlineRecognizerLike,
  type SherpaOnlineStreamLike,
  type SherpaRuntimeManager,
  tryCreateSileroVadBackend,
} from "./sherpa-runtime.ts";
import {
  type LocalVoiceManager,
  type StreamingVoiceReadiness,
  type TranscribeAudioInput,
  VoiceError,
  wrapPcm16kMonoWav,
} from "./stt-manager.ts";
import {
  int16ToPcm16Bytes,
  pcm16ToFloat32,
  type SileroVadBackend,
  VAD_DEFAULT_SAMPLE_RATE,
  type VadFrameResult,
  type VadMode,
  VoiceActivityDetector,
  type VoiceActivityDetectorOptions,
} from "./vad.ts";

export const VOICE_STREAM_WS_PATH = "/api/voice/stream";

const DEFAULT_MAX_PRE_ROLL_MS = 120;
const DEFAULT_MAX_UTTERANCE_MS = 30_000;
const DEFAULT_MAX_QUEUED_FRAMES = 256;
const DEFAULT_INTERIM_INTERVAL_MS = 500;
const DEFAULT_INTERIM_WINDOW_MS = 4_000;
const DEFAULT_MIN_INTERIM_AUDIO_MS = 240;
const DEFAULT_MIN_FINAL_AUDIO_MS = 100;
const DEFAULT_MAX_CONCURRENT_SESSIONS = 16;
const DEFAULT_WS_MAX_PAYLOAD_BYTES = 256 * 1024;
const DEFAULT_WS_PING_INTERVAL_MS = 25_000;
const MAX_WS_PRE_READY_MESSAGES = 64;

export type StreamingVoiceMode = "sherpa_online" | "offline_fallback" | "custom" | "vad_only";

export type StreamingVoiceEvent =
  | {
      readonly type: "speech_start";
      readonly sessionId: string;
      readonly tsMs: number;
      readonly vadMode: VadMode;
      readonly rms: number;
      readonly probability: number;
    }
  | {
      readonly type: "barge_in";
      readonly sessionId: string;
      readonly tsMs: number;
      readonly reason: "vad_speech_onset";
      readonly computerSessionId?: string;
    }
  | {
      readonly type: "interim";
      readonly sessionId: string;
      readonly tsMs: number;
      readonly text: string;
      readonly latencyMs: number;
      readonly mode: StreamingVoiceMode;
    }
  | {
      readonly type: "final";
      readonly sessionId: string;
      readonly tsMs: number;
      readonly text: string;
      readonly latencyMs: number;
      readonly durationMs: number;
      readonly language?: string | null;
      readonly mode: StreamingVoiceMode;
    }
  | {
      readonly type: "speech_end";
      readonly sessionId: string;
      readonly tsMs: number;
      readonly durationMs: number;
      readonly silenceDurationMs: number;
    }
  | {
      readonly type: "error";
      readonly sessionId: string;
      readonly tsMs: number;
      readonly code: string;
      readonly message: string;
      readonly recoverable: boolean;
    };

export type StreamingBargeInEvent = Extract<StreamingVoiceEvent, { type: "barge_in" }>;

export interface StreamingAudioChunkEvent {
  readonly sessionId: string;
  readonly computerSessionId?: string | null;
  readonly pcm16Base64: string;
  readonly sampleRate: number;
}

export interface StreamingRecognitionResult {
  readonly text: string;
  readonly isFinal: boolean;
  readonly language?: string | null;
}

/** Pluggable streaming ASR interface implemented by Sherpa online, offline sliding-window fallback, and test fakes. */
export interface StreamingRecognizerBackend {
  readonly mode: StreamingVoiceMode;
  readonly modelId?: string | null;
  acceptSamples(
    samples: Int16Array,
    sampleRate: number,
  ): Promise<StreamingRecognitionResult | null> | StreamingRecognitionResult | null;
  finalize(): Promise<StreamingRecognitionResult | null> | StreamingRecognitionResult | null;
  reset(): void;
  dispose?(): Promise<void> | void;
}

export interface OfflineTranscriber {
  transcribeAudio(input: TranscribeAudioInput): Promise<VoiceTranscribeResult>;
}

export interface SherpaOnlineBackendOptions {
  model: OnlineSttModelFiles;
  OnlineRecognizer: SherpaOnlineRecognizerCtor;
  sampleRate?: number;
  numThreads?: number;
  minTrailingSilenceSec?: number;
}

/** In-process Sherpa-ONNX streaming recognizer (`OnlineRecognizer`) supporting Zipformer transducer & streaming Paraformer. */
export class SherpaOnlineRecognizerBackend implements StreamingRecognizerBackend {
  readonly mode: StreamingVoiceMode = "sherpa_online";
  readonly modelId: string;
  readonly #recognizer: SherpaOnlineRecognizerLike;
  readonly #sampleRate: number;
  #stream: SherpaOnlineStreamLike;
  #lastInterimText = "";
  #disposed = false;

  constructor(options: SherpaOnlineBackendOptions) {
    this.modelId = options.model.modelId;
    this.#sampleRate = options.sampleRate ?? VAD_DEFAULT_SAMPLE_RATE;

    const modelConfig: Record<string, unknown> = {
      tokens: options.model.tokens,
      numThreads: options.numThreads ?? 2,
      provider: "cpu",
      debug: 0,
    };
    if (options.model.kind === "zipformer_transducer" && options.model.joiner) {
      modelConfig.transducer = {
        encoder: options.model.encoder,
        decoder: options.model.decoder,
        joiner: options.model.joiner,
      };
    } else {
      modelConfig.paraformer = {
        encoder: options.model.encoder,
        decoder: options.model.decoder,
      };
    }

    this.#recognizer = new options.OnlineRecognizer({
      featConfig: { sampleRate: this.#sampleRate, featureDim: 80 },
      modelConfig,
      decodingMethod: "greedy_search",
      enableEndpoint: 1,
      rule1MinTrailingSilence: 2.4,
      rule2MinTrailingSilence: options.minTrailingSilenceSec ?? 0.55,
      rule3MinUtteranceLength: 20,
    });
    this.#stream = this.#recognizer.createStream();
  }

  acceptSamples(samples: Int16Array, sampleRate: number): StreamingRecognitionResult | null {
    if (this.#disposed || samples.length === 0) return null;
    const float32 = pcm16ToFloat32(samples);
    this.#stream.acceptWaveform({ sampleRate, samples: float32 });
    while (this.#recognizer.isReady(this.#stream)) {
      this.#recognizer.decode(this.#stream);
    }
    const text = (this.#recognizer.getResult(this.#stream)?.text ?? "").trim();
    const isEndpoint = Boolean(this.#recognizer.isEndpoint?.(this.#stream));
    if (isEndpoint) {
      this.#recognizer.reset(this.#stream);
      this.#lastInterimText = "";
      return text ? { text, isFinal: true } : null;
    }
    if (text && text !== this.#lastInterimText) {
      this.#lastInterimText = text;
      return { text, isFinal: false };
    }
    return null;
  }

  finalize(): StreamingRecognitionResult | null {
    if (this.#disposed) return null;
    const tailPadding = new Float32Array(Math.round(this.#sampleRate * (this.modelId.includes("x-asr") ? 1.4 : 0.2)));
    this.#stream.acceptWaveform({ sampleRate: this.#sampleRate, samples: tailPadding });
    this.#stream.inputFinished?.();
    while (this.#recognizer.isReady(this.#stream)) {
      this.#recognizer.decode(this.#stream);
    }
    const text = (this.#recognizer.getResult(this.#stream)?.text ?? "").trim();
    this.#recreateStream();
    return text ? { text, isFinal: true } : null;
  }

  reset(): void {
    if (this.#disposed) return;
    this.#lastInterimText = "";
    this.#recognizer.reset(this.#stream);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#lastInterimText = "";
    this.#stream.free?.();
    this.#recognizer.free?.();
  }

  #recreateStream(): void {
    this.#lastInterimText = "";
    this.#stream.free?.();
    this.#stream = this.#recognizer.createStream();
  }
}

export interface SlidingWindowOfflineSttOptions {
  transcriber: OfflineTranscriber;
  language?: string;
  sampleRate?: number;
  interimIntervalMs?: number;
  interimWindowMs?: number;
  minInterimAudioMs?: number;
  minFinalAudioMs?: number;
  maxUtteranceMs?: number;
  now?: () => number;
}

/**
 * Bounded sliding-window incremental transcription fallback backed by existing offline `LocalVoiceManager.transcribeAudio`.
 * Guarantees single-flight interim calls and strict memory bounds across arbitrarily long utterances.
 */
export class SlidingWindowOfflineSttBackend implements StreamingRecognizerBackend {
  readonly mode: StreamingVoiceMode = "offline_fallback";
  readonly modelId: string | null = null;
  readonly #transcriber: OfflineTranscriber;
  readonly #sampleRate: number;
  readonly #interimIntervalMs: number;
  readonly #interimWindowBytes: number;
  readonly #minInterimBytes: number;
  readonly #minFinalBytes: number;
  readonly #maxUtteranceBytes: number;
  readonly #now: () => number;

  #language: string | undefined;
  #chunks: Buffer[] = [];
  #bufferedBytes = 0;
  #lastInterimAt = 0;
  #lastInterimText = "";
  #interimInFlight = false;
  #interimDisabled = false;
  #interimAbort: AbortController | null = null;
  #retirePreview: ReturnType<typeof setTimeout> | undefined;
  #finalAbort: AbortController | null = null;
  #disposed = false;

  constructor(options: SlidingWindowOfflineSttOptions) {
    this.#transcriber = options.transcriber;
    this.#language = options.language;
    this.#sampleRate = options.sampleRate ?? VAD_DEFAULT_SAMPLE_RATE;
    const bytesPerMs = (this.#sampleRate * 2) / 1000;
    this.#interimIntervalMs = Math.max(100, options.interimIntervalMs ?? DEFAULT_INTERIM_INTERVAL_MS);
    this.#interimWindowBytes = alignEven(
      Math.max(320 * 2, Math.round((options.interimWindowMs ?? DEFAULT_INTERIM_WINDOW_MS) * bytesPerMs)),
    );
    this.#minInterimBytes = alignEven(
      Math.max(320 * 2, Math.round((options.minInterimAudioMs ?? DEFAULT_MIN_INTERIM_AUDIO_MS) * bytesPerMs)),
    );
    this.#minFinalBytes = alignEven(
      Math.max(160 * 2, Math.round((options.minFinalAudioMs ?? DEFAULT_MIN_FINAL_AUDIO_MS) * bytesPerMs)),
    );
    this.#maxUtteranceBytes = alignEven(
      Math.max(this.#interimWindowBytes, Math.round((options.maxUtteranceMs ?? DEFAULT_MAX_UTTERANCE_MS) * bytesPerMs)),
    );
    this.#now = options.now ?? Date.now;
  }

  get bufferedBytes(): number {
    return this.#bufferedBytes;
  }

  setLanguage(language: string | undefined): void {
    this.#language = language;
  }

  /** Interim text is disposable. Keep appending queued PCM until finalize
   * drains the full utterance, but never make it wait for another preview. */
  prioritizeFinal(): void {
    this.#interimDisabled = true;
    const current = this.#interimAbort;
    if (!current || this.#retirePreview) return;
    // Killing the resident recognizer also discards its loaded model. Give
    // only an already-running preview a short chance to return and suppress
    // its result immediately. Cancellation and disposal still abort at once.
    this.#retirePreview = setTimeout(() => current.abort(), 100);
    this.#retirePreview.unref?.();
  }

  async acceptSamples(
    samples: Int16Array,
    _sampleRate?: number,
    preview = true,
  ): Promise<StreamingRecognitionResult | null> {
    if (this.#disposed || samples.length === 0) return null;
    this.#appendPcm(int16ToPcm16Bytes(samples));

    if (!preview || this.#interimDisabled || this.#interimInFlight || this.#bufferedBytes < this.#minInterimBytes) {
      return null;
    }
    const now = this.#now();
    if (this.#lastInterimAt > 0 && now - this.#lastInterimAt < this.#interimIntervalMs) {
      return null;
    }

    this.#lastInterimAt = now;
    this.#interimInFlight = true;
    const abort = new AbortController();
    this.#interimAbort = abort;
    const windowPcm = this.#sliceLatestPcm(this.#interimWindowBytes);

    try {
      const result = await this.#transcriber.transcribeAudio({
        bytes: wrapPcm16kMonoWav(windowPcm),
        mime: "audio/wav",
        fileName: "stream-interim.wav",
        ...(this.#language ? { language: this.#language } : {}),
        signal: abort.signal,
      });
      if (abort.signal.aborted || this.#disposed || this.#interimDisabled) return null;
      const text = result.text.trim();
      if (!text || text === this.#lastInterimText) return null;
      this.#lastInterimText = text;
      return {
        text,
        isFinal: false,
        language: result.language,
      };
    } catch (err) {
      if (abort.signal.aborted || this.#disposed || this.#interimDisabled) return null;
      if (
        err instanceof VoiceError &&
        (err.code === "stt_model_not_installed" || err.code === "stt_binary_unavailable")
      ) {
        this.#interimDisabled = true;
        return null;
      }
      throw err;
    } finally {
      if (this.#interimAbort === abort) {
        clearTimeout(this.#retirePreview);
        this.#retirePreview = undefined;
        this.#interimAbort = null;
      }
      this.#interimInFlight = false;
    }
  }

  async finalize(): Promise<StreamingRecognitionResult | null> {
    if (this.#disposed) return null;
    this.#interimAbort?.abort();
    this.#interimAbort = null;

    const pcm = this.#drainPcm();
    this.#lastInterimAt = 0;
    this.#lastInterimText = "";
    this.#interimDisabled = false;

    if (pcm.byteLength < this.#minFinalBytes) return null;

    const abort = new AbortController();
    this.#finalAbort = abort;
    try {
      const result = await this.#transcriber.transcribeAudio({
        bytes: wrapPcm16kMonoWav(pcm),
        mime: "audio/wav",
        fileName: "stream-final.wav",
        ...(this.#language ? { language: this.#language } : {}),
        signal: abort.signal,
      });
      if (abort.signal.aborted || this.#disposed) return null;
      const text = result.text.trim();
      if (!text) return null;
      return {
        text,
        isFinal: true,
        language: result.language,
      };
    } finally {
      if (this.#finalAbort === abort) this.#finalAbort = null;
    }
  }

  reset(): void {
    clearTimeout(this.#retirePreview);
    this.#retirePreview = undefined;
    this.#interimAbort?.abort();
    this.#interimAbort = null;
    this.#finalAbort?.abort();
    this.#finalAbort = null;
    this.#chunks = [];
    this.#bufferedBytes = 0;
    this.#lastInterimAt = 0;
    this.#lastInterimText = "";
    this.#interimDisabled = false;
  }

  dispose(): void {
    this.#disposed = true;
    this.reset();
  }

  #appendPcm(bytes: Buffer): void {
    if (bytes.byteLength === 0) return;
    if (bytes.byteLength >= this.#maxUtteranceBytes) {
      const tail = bytes.subarray(bytes.byteLength - this.#maxUtteranceBytes);
      this.#chunks = [Buffer.from(tail)];
      this.#bufferedBytes = tail.byteLength;
      return;
    }
    this.#chunks.push(bytes);
    this.#bufferedBytes += bytes.byteLength;

    while (this.#bufferedBytes > this.#maxUtteranceBytes && this.#chunks.length > 0) {
      const excess = this.#bufferedBytes - this.#maxUtteranceBytes;
      const head = this.#chunks[0];
      if (!head) break;
      if (head.byteLength <= excess) {
        this.#chunks.shift();
        this.#bufferedBytes -= head.byteLength;
      } else {
        const drop = alignEven(excess);
        this.#chunks[0] = head.subarray(drop);
        this.#bufferedBytes -= drop;
        break;
      }
    }
  }

  #sliceLatestPcm(maxBytes: number): Buffer {
    if (this.#bufferedBytes <= maxBytes) {
      return Buffer.concat(this.#chunks, this.#bufferedBytes);
    }
    let needed = maxBytes;
    const picked: Buffer[] = [];
    for (let i = this.#chunks.length - 1; i >= 0 && needed > 0; i--) {
      const chunk = this.#chunks[i];
      if (!chunk) continue;
      if (chunk.byteLength <= needed) {
        picked.push(chunk);
        needed -= chunk.byteLength;
      } else {
        picked.push(chunk.subarray(chunk.byteLength - needed));
        needed = 0;
      }
    }
    picked.reverse();
    return Buffer.concat(picked);
  }

  #drainPcm(): Buffer {
    if (this.#bufferedBytes === 0) return Buffer.alloc(0);
    const out = Buffer.concat(this.#chunks, this.#bufferedBytes);
    this.#chunks = [];
    this.#bufferedBytes = 0;
    return out;
  }
}

export interface StreamingSttSessionOptions {
  sessionId?: string;
  computerSessionId?: string;
  sampleRate?: number;
  language?: string;
  vad?: VoiceActivityDetectorOptions;
  sileroBackend?: SileroVadBackend | null;
  recognizer?: StreamingRecognizerBackend | null;
  maxPreRollMs?: number;
  maxUtteranceMs?: number;
  maxQueuedFrames?: number;
  onEvent?: (event: StreamingVoiceEvent) => void;
  onBargeIn?: (event: StreamingBargeInEvent) => void | Promise<void>;
  onAudioChunk?: (event: StreamingAudioChunkEvent) => void;
  onClose?: () => void;
  now?: () => number;
}

export interface StreamingSttSessionStats {
  readonly sessionId: string;
  readonly computerSessionId: string | null;
  readonly sampleRate: number;
  readonly vadMode: VadMode;
  readonly recognizerMode: StreamingVoiceMode;
  readonly activeSpeech: boolean;
  readonly framesProcessed: number;
  readonly audioDurationMs: number;
  readonly preRollBytes: number;
  readonly queuedFrames: number;
  readonly droppedFrames: number;
  readonly interimCount: number;
  readonly finalCount: number;
  readonly bargeInCount: number;
  readonly closed: boolean;
}

/**
 * Per-connection streaming STT + VAD + barge-in session.
 * Runs `VoiceActivityDetector` synchronously on every 20–40 ms PCM16 frame so `speech_start` and
 * `barge_in` fire within `< 100 ms` of user speech onset, independently of async ASR latency.
 */
export class StreamingSttSession {
  readonly #sessionId: string;
  readonly #sampleRate: number;
  readonly #vad: VoiceActivityDetector;
  readonly #recognizer: StreamingRecognizerBackend | null;
  readonly #maxPreRollSamples: number;
  readonly #maxUtteranceMs: number;
  readonly #maxQueuedFrames: number;
  readonly #now: () => number;
  readonly #listeners = new Set<(event: StreamingVoiceEvent) => void>();
  readonly #bargeInListeners = new Set<(event: StreamingBargeInEvent) => void | Promise<void>>();
  readonly #onAudioChunk?: (event: StreamingAudioChunkEvent) => void;
  readonly #onClose?: () => void;

  #computerSessionId: string | undefined;
  #language: string | undefined;
  #preRollFrames: Int16Array[] = [];
  #preRollSamples = 0;
  #framesProcessed = 0;
  #audioDurationMs = 0;
  #utteranceAudioMs = 0;
  #utterance = 0;
  readonly #adaptiveEndpoint: boolean;
  // One bounded tail per utterance. Merge only samples that have not yet
  // entered the offline recognizer. The first block never waits for a timer.
  #offlineTail: { chunks: Int16Array[]; preview: boolean } | null = null;
  #queuedFrames = 0;
  #droppedFrames = 0;
  #interimCount = 0;
  #finalCount = 0;
  #bargeInCount = 0;
  #reportedMissingModel = false;
  #pendingWork: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(options: StreamingSttSessionOptions = {}) {
    this.#sessionId = options.sessionId ?? randomUUID();
    this.#computerSessionId = options.computerSessionId;
    this.#adaptiveEndpoint = options.vad?.minSilenceMs === undefined;
    this.#language = options.language;
    this.#sampleRate = options.sampleRate ?? options.vad?.sampleRate ?? VAD_DEFAULT_SAMPLE_RATE;
    this.#now = options.now ?? options.vad?.now ?? Date.now;
    this.#vad = new VoiceActivityDetector({
      ...options.vad,
      sampleRate: this.#sampleRate,
      ...(options.sileroBackend !== undefined ? { sileroBackend: options.sileroBackend } : {}),
      now: this.#now,
    });
    this.#recognizer = options.recognizer ?? null;
    const preRollMs = Math.max(0, options.maxPreRollMs ?? (options.computerSessionId ? 240 : DEFAULT_MAX_PRE_ROLL_MS));
    this.#maxPreRollSamples = Math.round((this.#sampleRate * preRollMs) / 1000);
    this.#maxUtteranceMs = Math.max(1_000, options.maxUtteranceMs ?? DEFAULT_MAX_UTTERANCE_MS);
    this.#maxQueuedFrames = Math.max(8, options.maxQueuedFrames ?? DEFAULT_MAX_QUEUED_FRAMES);
    if (options.onEvent) this.#listeners.add(options.onEvent);
    if (options.onBargeIn) this.#bargeInListeners.add(options.onBargeIn);
    if (options.onAudioChunk) this.#onAudioChunk = options.onAudioChunk;
    if (options.onClose) this.#onClose = options.onClose;
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  get computerSessionId(): string | undefined {
    return this.#computerSessionId;
  }

  get language(): string | undefined {
    return this.#language;
  }

  get sampleRate(): number {
    return this.#sampleRate;
  }

  get vadMode(): VadMode {
    return this.#vad.mode;
  }

  get recognizerMode(): StreamingVoiceMode {
    return this.#recognizer?.mode ?? "vad_only";
  }

  get closed(): boolean {
    return this.#closed;
  }

  bindComputerSession(computerSessionId: string | undefined): void {
    this.#computerSessionId = computerSessionId;
  }

  setLanguage(language: string | undefined): void {
    this.#language = language;
    if (this.#recognizer instanceof SlidingWindowOfflineSttBackend) {
      this.#recognizer.setLanguage(language);
    }
  }

  subscribe(listener: (event: StreamingVoiceEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  onBargeIn(listener: (event: StreamingBargeInEvent) => void | Promise<void>): () => void {
    this.#bargeInListeners.add(listener);
    return () => {
      this.#bargeInListeners.delete(listener);
    };
  }

  getStats(): StreamingSttSessionStats {
    return {
      sessionId: this.#sessionId,
      computerSessionId: this.#computerSessionId ?? null,
      sampleRate: this.#sampleRate,
      vadMode: this.#vad.mode,
      recognizerMode: this.recognizerMode,
      activeSpeech: this.#vad.inSpeech,
      framesProcessed: this.#framesProcessed,
      audioDurationMs: Math.round(this.#audioDurationMs),
      preRollBytes: this.#preRollSamples * 2,
      queuedFrames: this.#queuedFrames,
      droppedFrames: this.#droppedFrames,
      interimCount: this.#interimCount,
      finalCount: this.#finalCount,
      bargeInCount: this.#bargeInCount,
      closed: this.#closed,
    };
  }

  /**
   * Feeds incremental 16 kHz mono PCM16 bytes (`Uint8Array`) or samples (`Int16Array`).
   * VAD transitions (`speech_start`, `barge_in`, `speech_end`) fire synchronously on every frame;
   * ASR decoding executes asynchronously on a bounded serialized queue.
   */
  pushAudio(chunk: Uint8Array | Int16Array, tsMs?: number): VadFrameResult[] {
    if (this.#closed) return [];
    if (this.#onAudioChunk && chunk.byteLength >= 2) {
      try {
        const pcm16Base64 = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("base64");
        this.#onAudioChunk({
          sessionId: this.#sessionId,
          computerSessionId: this.#computerSessionId ?? null,
          pcm16Base64,
          sampleRate: this.#sampleRate,
        });
      } catch {
        // Isolate audio tap errors from VAD/STT pipeline.
      }
    }
    const processed = this.#vad.processAudioWithFrames(chunk, tsMs);
    const results: VadFrameResult[] = [];

    for (const { frame, result } of processed) {
      this.#framesProcessed += 1;
      this.#audioDurationMs += result.metrics.durationMs;
      results.push(result);
      this.#handleVadFrame(frame, result);
    }
    return results;
  }

  /** Decodes a base64-encoded PCM16 audio chunk and pushes it into the streaming pipeline. */
  pushBase64(pcm16Base64: string, tsMs?: number): VadFrameResult[] {
    if (this.#closed || !pcm16Base64) return [];
    const bytes = Buffer.from(pcm16Base64, "base64");
    if (bytes.byteLength < 2) return [];
    return this.pushAudio(bytes, tsMs);
  }

  /** Waits for all currently queued recognizer tasks to settle without ending an active utterance. */
  async drain(): Promise<void> {
    await this.#pendingWork;
  }

  /** Finalizes any active utterance immediately (emitting `speech_end` + `final`) and awaits pending work. */
  async flush(): Promise<void> {
    if (this.#closed) {
      await this.#pendingWork;
      return;
    }
    const ended = this.#vad.forceEnd(this.#now());
    if (ended) {
      this.#emit({
        type: "speech_end",
        sessionId: this.#sessionId,
        tsMs: ended.tsMs,
        durationMs: ended.speechDurationMs,
        silenceDurationMs: ended.silenceDurationMs,
      });
      this.#scheduleFinalize(Math.max(ended.speechDurationMs, Math.round(this.#utteranceAudioMs)), ended.tsMs);
      this.#utteranceAudioMs = 0;
      this.#clearPreRoll();
    }
    await this.#pendingWork;
  }

  /** Resets VAD, pre-roll, and recognizer state for a clean restart without emitting a final transcript. */
  reset(): void {
    if (this.#closed) return;
    this.#offlineTail = null;
    this.#vad.reset();
    this.#clearPreRoll();
    this.#utteranceAudioMs = 0;
    this.#recognizer?.reset();
  }

  /** Idempotent teardown releasing all buffers, timers, listeners, VAD, and recognizer resources. */
  async close(): Promise<void> {
    if (this.#closed) {
      await this.#pendingWork;
      return;
    }
    this.#closed = true;
    this.#clearPreRoll();
    this.#utteranceAudioMs = 0;
    this.#vad.dispose();
    this.#recognizer?.reset();
    await this.#pendingWork;
    try {
      await this.#recognizer?.dispose?.();
    } catch {
      // ignore teardown errors
    }
    this.#listeners.clear();
    this.#bargeInListeners.clear();
    this.#onClose?.();
  }

  #handleVadFrame(frame: Int16Array, result: VadFrameResult): void {
    switch (result.transition) {
      case "speech_start": {
        this.#utterance++;
        this.#utteranceAudioMs = result.speechDurationMs;
        this.#emit({
          type: "speech_start",
          sessionId: this.#sessionId,
          tsMs: result.tsMs,
          vadMode: result.vadMode,
          rms: result.metrics.rms,
          probability: result.metrics.probability,
        });

        const bargeInEvent: StreamingBargeInEvent = {
          type: "barge_in",
          sessionId: this.#sessionId,
          tsMs: result.tsMs,
          reason: "vad_speech_onset",
          ...(this.#computerSessionId ? { computerSessionId: this.#computerSessionId } : {}),
        };
        this.#bargeInCount += 1;
        this.#emit(bargeInEvent);
        this.#dispatchBargeIn(bargeInEvent);

        const combined = this.#consumePreRollWith(frame);
        this.#scheduleAcceptSamples(combined, this.#now());
        break;
      }
      case "speech_continue": {
        this.#utteranceAudioMs += result.metrics.durationMs;
        this.#scheduleAcceptSamples(frame, this.#now(), result.silenceDurationMs === 0);
        // Enforce strict per-utterance bound so continuous long speech never leaks memory.
        if (this.#utteranceAudioMs >= this.#maxUtteranceMs) {
          this.#scheduleFinalize(Math.round(this.#utteranceAudioMs), this.#now());
          this.#utteranceAudioMs = 0;
        }
        break;
      }
      case "speech_end": {
        const durationMs = result.speechDurationMs > 0 ? result.speechDurationMs : Math.round(this.#utteranceAudioMs);
        this.#emit({
          type: "speech_end",
          sessionId: this.#sessionId,
          tsMs: result.tsMs,
          durationMs,
          silenceDurationMs: result.silenceDurationMs,
        });
        this.#scheduleFinalize(durationMs, this.#now());
        this.#utteranceAudioMs = 0;
        this.#clearPreRoll();
        break;
      }
      case "silence": {
        this.#pushPreRoll(frame);
        break;
      }
    }
  }

  #pushPreRoll(frame: Int16Array): void {
    if (this.#maxPreRollSamples <= 0) return;
    this.#preRollFrames.push(frame);
    this.#preRollSamples += frame.length;
    while (this.#preRollSamples > this.#maxPreRollSamples && this.#preRollFrames.length > 1) {
      const dropped = this.#preRollFrames.shift();
      if (dropped) this.#preRollSamples -= dropped.length;
    }
  }

  #consumePreRollWith(currentFrame: Int16Array): Int16Array {
    if (this.#preRollFrames.length === 0) return currentFrame;
    const total = this.#preRollSamples + currentFrame.length;
    const combined = new Int16Array(total);
    let offset = 0;
    for (const chunk of this.#preRollFrames) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }
    combined.set(currentFrame, offset);
    this.#clearPreRoll();
    return combined;
  }

  #clearPreRoll(): void {
    this.#preRollFrames = [];
    this.#preRollSamples = 0;
  }

  #scheduleAcceptSamples(samples: Int16Array, receivedAtMs: number, preview = true): void {
    const recognizer = this.#recognizer;
    if (!recognizer || this.#closed) return;
    const offline = this.#computerSessionId && recognizer instanceof SlidingWindowOfflineSttBackend;
    if (offline && this.#offlineTail && this.#offlineTail.chunks.length < 10) {
      this.#offlineTail.chunks.push(samples);
      this.#offlineTail.preview = preview;
      return;
    }
    if (this.#queuedFrames >= this.#maxQueuedFrames) {
      this.#droppedFrames += 1;
      return;
    }
    const utterance = this.#utterance;
    const tail = offline ? { chunks: [samples], preview } : null;
    this.#offlineTail = tail;
    this.#queuedFrames += 1;
    this.#enqueueWork(async () => {
      try {
        if (this.#closed) return;
        if (this.#offlineTail === tail) this.#offlineTail = null;
        if (tail && tail.chunks.length > 1) {
          samples = new Int16Array(tail.chunks.reduce((n, c) => n + c.length, 0));
          let offset = 0;
          for (const chunk of tail.chunks) {
            samples.set(chunk, offset);
            offset += chunk.length;
          }
        }
        // Keep trailing samples for the final decode without scheduling a
        // speculative decode during the short Live endpoint window.
        const result =
          this.#computerSessionId && recognizer instanceof SlidingWindowOfflineSttBackend
            ? await recognizer.acceptSamples(
                samples,
                this.#sampleRate,
                (tail?.preview ?? preview) && utterance === this.#utterance && this.#now() - receivedAtMs < 200,
              )
            : await recognizer.acceptSamples(samples, this.#sampleRate);
        if (this.#closed || !result) return;
        const text = result.text.trim();
        if (!text) return;
        const now = this.#now();
        const latencyMs = Math.max(0, Math.round(now - receivedAtMs));
        if (result.isFinal) {
          this.#finalCount += 1;
          this.#emit({
            type: "final",
            sessionId: this.#sessionId,
            tsMs: now,
            text,
            latencyMs,
            durationMs: Math.max(0, Math.round(this.#utteranceAudioMs)),
            ...(result.language !== undefined ? { language: result.language } : {}),
            mode: recognizer.mode,
          });
        } else {
          if (this.#computerSessionId && this.#adaptiveEndpoint && utterance === this.#utterance) {
            // A trailing connective is a reason to wait. Punctuation alone
            // never executes a draft, and a native final needs no VAD timeout.
            const unfinished =
              /(?:[，,、:：…]|然后|还有|但是|如果|帮我把|把这个|把那个|\b(?:and|but|then|with|to|the))$/iu.test(text);
            this.#vad.setEndpointHint(unfinished ? 900 : /[。！？!?]$/u.test(text) ? 260 : 360);
          }
          this.#interimCount += 1;
          this.#emit({
            type: "interim",
            sessionId: this.#sessionId,
            tsMs: now,
            text,
            latencyMs,
            mode: recognizer.mode,
          });
        }
      } finally {
        this.#queuedFrames = Math.max(0, this.#queuedFrames - 1);
      }
    });
  }

  #scheduleFinalize(durationMs: number, requestedAtMs: number): void {
    this.#offlineTail = null;
    const recognizer = this.#recognizer;
    if (!recognizer) {
      if (!this.#reportedMissingModel) {
        this.#reportedMissingModel = true;
        this.#emit({
          type: "error",
          sessionId: this.#sessionId,
          tsMs: this.#now(),
          code: "stt_model_not_installed",
          message: "No streaming or offline STT model is installed; running in VAD-only mode.",
          recoverable: true,
        });
      }
      return;
    }

    if (this.#computerSessionId && recognizer instanceof SlidingWindowOfflineSttBackend) {
      recognizer.prioritizeFinal();
    }
    this.#enqueueWork(async () => {
      if (this.#closed) return;
      const result = await recognizer.finalize();
      if (this.#closed || !result) return;
      const text = result.text.trim();
      if (!text) return;
      const now = this.#now();
      const latencyMs = Math.max(0, Math.round(now - requestedAtMs));
      this.#finalCount += 1;
      this.#emit({
        type: "final",
        sessionId: this.#sessionId,
        tsMs: now,
        text,
        latencyMs,
        durationMs: Math.max(0, Math.round(durationMs)),
        ...(result.language !== undefined ? { language: result.language } : {}),
        mode: recognizer.mode,
      });
    });
  }

  #enqueueWork(task: () => Promise<void>): void {
    const next = this.#pendingWork.then(task).catch((err) => {
      if (this.#closed) return;
      const code = err instanceof VoiceError ? err.code : "streaming_stt_error";
      const message = err instanceof Error ? err.message : String(err);
      this.#emit({
        type: "error",
        sessionId: this.#sessionId,
        tsMs: this.#now(),
        code,
        message,
        recoverable: true,
      });
    });
    this.#pendingWork = next;
  }

  #emit(event: StreamingVoiceEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber exceptions so VAD/barge-in never breaks.
      }
    }
  }

  #dispatchBargeIn(event: StreamingBargeInEvent): void {
    for (const listener of this.#bargeInListeners) {
      try {
        const res = listener(event);
        if (res && typeof res.then === "function") {
          void res.catch(() => {});
        }
      } catch {
        // Isolate callback exceptions.
      }
    }
  }
}

export interface StreamingVoiceHostAdapter extends OfflineTranscriber {
  readonly modelsDir: string;
  readonly sherpaRuntime: SherpaRuntimeManager;
  getStreamingReadiness(): StreamingVoiceReadiness;
  getConfig(): { language: string };
}

export interface CreateRecognizerContext {
  readonly sessionId: string;
  readonly sampleRate: number;
  readonly language?: string;
  readonly readiness: StreamingVoiceReadiness;
}

export interface StreamingVoiceCoordinatorOptions {
  voice?: LocalVoiceManager | StreamingVoiceHostAdapter;
  createRecognizer?: (
    ctx: CreateRecognizerContext,
  ) => Promise<StreamingRecognizerBackend | null> | StreamingRecognizerBackend | null;
  createSileroVad?: () => Promise<SileroVadBackend | null> | SileroVadBackend | null;
  onBargeIn?: (event: StreamingBargeInEvent) => void | Promise<void>;
  onAudioChunk?: (event: StreamingAudioChunkEvent) => void;
  onEvent?: (event: StreamingVoiceEvent & { readonly computerSessionId?: string }) => void;
  maxConcurrentSessions?: number;
  vadDefaults?: VoiceActivityDetectorOptions;
  offlineFallbackOptions?: Omit<SlidingWindowOfflineSttOptions, "transcriber" | "language" | "sampleRate" | "now">;
  now?: () => number;
}

export interface CreateStreamingSessionOptions {
  sessionId?: string;
  computerSessionId?: string;
  sampleRate?: number;
  language?: string;
  vad?: VoiceActivityDetectorOptions;
  recognizer?: StreamingRecognizerBackend | null;
  sileroBackend?: SileroVadBackend | null;
  maxPreRollMs?: number;
  maxUtteranceMs?: number;
  onEvent?: (event: StreamingVoiceEvent) => void;
  onBargeIn?: (event: StreamingBargeInEvent) => void | Promise<void>;
}

/**
 * Host coordinator managing concurrent streaming voice sessions, runtime backend resolution
 * (`sherpa-onnx-online` -> offline `LocalVoiceManager` sliding window -> graceful VAD-only),
 * and global Live Computer barge-in subscriptions.
 */
export class StreamingVoiceCoordinator {
  readonly #voice: StreamingVoiceHostAdapter | null;
  readonly #createRecognizer?: StreamingVoiceCoordinatorOptions["createRecognizer"];
  readonly #createSileroVad?: StreamingVoiceCoordinatorOptions["createSileroVad"];
  readonly #maxConcurrentSessions: number;
  readonly #vadDefaults?: VoiceActivityDetectorOptions;
  readonly #offlineFallbackOptions?: StreamingVoiceCoordinatorOptions["offlineFallbackOptions"];
  readonly #now: () => number;
  readonly #sessions = new Map<string, StreamingSttSession>();
  readonly #bargeInListeners = new Set<(event: StreamingBargeInEvent) => void | Promise<void>>();
  readonly #onAudioChunk?: StreamingVoiceCoordinatorOptions["onAudioChunk"];
  readonly #onEvent?: StreamingVoiceCoordinatorOptions["onEvent"];
  #closed = false;

  constructor(options: StreamingVoiceCoordinatorOptions = {}) {
    this.#voice = options.voice ?? null;
    if (options.createRecognizer) this.#createRecognizer = options.createRecognizer;
    if (options.createSileroVad) this.#createSileroVad = options.createSileroVad;
    this.#maxConcurrentSessions = Math.max(1, options.maxConcurrentSessions ?? DEFAULT_MAX_CONCURRENT_SESSIONS);
    if (options.vadDefaults) this.#vadDefaults = options.vadDefaults;
    if (options.offlineFallbackOptions) this.#offlineFallbackOptions = options.offlineFallbackOptions;
    this.#now = options.now ?? Date.now;
    if (options.onBargeIn) this.#bargeInListeners.add(options.onBargeIn);
    if (options.onAudioChunk) this.#onAudioChunk = options.onAudioChunk;
    if (options.onEvent) this.#onEvent = options.onEvent;
  }

  getReadiness(): StreamingVoiceReadiness {
    if (this.#voice) {
      return this.#voice.getStreamingReadiness();
    }
    return {
      streamingSupported: true,
      onlineModelReady: false,
      offlineFallbackReady: false,
      vadMode: "adaptive_energy",
      onlineModelId: null,
      sileroVadPath: null,
    };
  }

  subscribeBargeIn(listener: (event: StreamingBargeInEvent) => void | Promise<void>): () => void {
    this.#bargeInListeners.add(listener);
    return () => {
      this.#bargeInListeners.delete(listener);
    };
  }

  getSession(sessionId: string): StreamingSttSession | undefined {
    return this.#sessions.get(sessionId);
  }

  listSessions(): readonly StreamingSttSessionStats[] {
    return [...this.#sessions.values()].map((s) => s.getStats());
  }

  async createSession(options: CreateStreamingSessionOptions = {}): Promise<StreamingSttSession> {
    if (this.#closed) {
      throw new VoiceError(503, "voice_stream_closed", "Streaming voice coordinator is closed");
    }
    if (this.#sessions.size >= this.#maxConcurrentSessions) {
      throw new VoiceError(409, "voice_stream_limit", "Too many concurrent voice streaming sessions");
    }

    const sessionId = options.sessionId ?? randomUUID();
    const sampleRate = options.sampleRate ?? this.#vadDefaults?.sampleRate ?? VAD_DEFAULT_SAMPLE_RATE;
    const defaultLang = this.#voice?.getConfig().language;
    const language = options.language ?? (defaultLang && defaultLang !== "auto" ? defaultLang : undefined);
    const readiness = this.getReadiness();

    const sileroBackend =
      options.sileroBackend !== undefined
        ? options.sileroBackend
        : await this.#resolveSileroVad(sampleRate, options.vad);

    const recognizer =
      options.recognizer !== undefined
        ? options.recognizer
        : await this.#resolveRecognizer(
            {
              sessionId,
              sampleRate,
              ...(language ? { language } : {}),
              readiness,
            },
            Boolean(options.computerSessionId),
          );

    const mergedVad: VoiceActivityDetectorOptions = {
      ...this.#vadDefaults,
      ...options.vad,
      sampleRate,
    };

    const session = new StreamingSttSession({
      sessionId,
      ...(options.computerSessionId ? { computerSessionId: options.computerSessionId } : {}),
      sampleRate,
      ...(language ? { language } : {}),
      vad: mergedVad,
      sileroBackend,
      recognizer,
      ...(options.maxPreRollMs !== undefined ? { maxPreRollMs: options.maxPreRollMs } : {}),
      ...(options.maxUtteranceMs !== undefined ? { maxUtteranceMs: options.maxUtteranceMs } : {}),
      ...(this.#onAudioChunk ? { onAudioChunk: this.#onAudioChunk } : {}),
      ...(options.onEvent || this.#onEvent
        ? {
            onEvent: (event) => {
              options.onEvent?.(event);
              if (this.#onEvent) {
                try {
                  const cid = session.computerSessionId;
                  this.#onEvent(cid ? { ...event, computerSessionId: cid } : event);
                } catch {
                  // ignore global observer errors
                }
              }
            },
          }
        : {}),
      onBargeIn: (event) => {
        if (options.onBargeIn) {
          const r = options.onBargeIn(event);
          if (r && typeof r.then === "function") void r.catch(() => {});
        }
        for (const listener of this.#bargeInListeners) {
          try {
            const r = listener(event);
            if (r && typeof r.then === "function") void r.catch(() => {});
          } catch {
            // ignore
          }
        }
      },
      onClose: () => {
        this.#sessions.delete(sessionId);
      },
      now: this.#now,
    });

    this.#sessions.set(sessionId, session);
    return session;
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.#sessions.get(sessionId);
    if (!session) return;
    await session.close();
  }

  async close(): Promise<void> {
    this.#closed = true;
    const active = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.allSettled(active.map((session) => session.close()));
    this.#bargeInListeners.clear();
  }

  async #resolveSileroVad(
    sampleRate: number,
    vadOptions?: VoiceActivityDetectorOptions,
  ): Promise<SileroVadBackend | null> {
    if (this.#createSileroVad) {
      try {
        return await this.#createSileroVad();
      } catch {
        return null;
      }
    }
    const voice = this.#voice;
    if (!voice) return null;
    const modelPath = voice.sherpaRuntime.resolveSileroVadModel(voice.modelsDir);
    if (!modelPath) return null;
    return tryCreateSileroVadBackend({
      modelPath,
      sampleRate,
      ...(vadOptions?.sileroThreshold !== undefined ? { threshold: vadOptions.sileroThreshold } : {}),
      ...(vadOptions?.minSilenceMs !== undefined ? { minSilenceDurationSec: vadOptions.minSilenceMs / 1000 } : {}),
      loadAddon: () => voice.sherpaRuntime.loadOnlineAddon(),
    });
  }

  async #resolveRecognizer(ctx: CreateRecognizerContext, live: boolean): Promise<StreamingRecognizerBackend | null> {
    if (this.#createRecognizer) {
      return await this.#createRecognizer(ctx);
    }
    if (!this.#voice) return null;

    // 1. Prefer native in-process Sherpa-ONNX `OnlineRecognizer` when a streaming model + addon are available.
    const onlineModel = this.#voice.sherpaRuntime.resolveOnlineModel(this.#voice.modelsDir);
    if (onlineModel) {
      const addon = await this.#voice.sherpaRuntime.loadOnlineAddon();
      if (addon?.OnlineRecognizer) {
        try {
          return new SherpaOnlineRecognizerBackend({
            model: onlineModel,
            OnlineRecognizer: addon.OnlineRecognizer,
            sampleRate: ctx.sampleRate,
          });
        } catch {
          // Fall through cleanly to offline fallback or VAD-only if model init fails.
        }
      }
    }

    // 2. Clean sliding-window incremental transcription fallback via installed offline STT model.
    if (ctx.readiness.offlineFallbackReady) {
      return new SlidingWindowOfflineSttBackend({
        transcriber: this.#voice,
        ...(ctx.language ? { language: ctx.language } : {}),
        sampleRate: ctx.sampleRate,
        ...(live ? { interimIntervalMs: 320 } : {}),
        ...this.#offlineFallbackOptions,
        now: this.#now,
      });
    }

    // 3. No streaming or offline model installed yet -> graceful VAD-only mode (zero crashes).
    return null;
  }
}

export interface StreamingVoiceWsAuthContext {
  readonly req: IncomingMessage;
  readonly url: URL;
}

export type StreamingVoiceWsAuthorizeResult =
  | { readonly ok: true; readonly computerSessionId?: string; readonly language?: string; readonly sessionId?: string }
  | { readonly ok: false; readonly status: 401 | 403 | 429 | 503; readonly message: string };

export interface StreamingVoiceWsSessionInit {
  readonly sessionId?: string;
  readonly computerSessionId?: string;
  readonly language?: string;
  readonly sampleRate?: number;
}

export interface StreamingVoiceWsHandlerOptions {
  coordinator: StreamingVoiceCoordinator;
  /** WebSocket route pathname to handle (default `"/api/voice/stream"`). */
  path?: string;
  /** Optional Host-level upgrade authorization hook. */
  authorize?: (ctx: StreamingVoiceWsAuthContext) => StreamingVoiceWsAuthorizeResult;
  /** Allowed browser origins when `authorize` is not provided. */
  allowedOrigins?: () => readonly string[];
  /** Maximum single WebSocket frame size in bytes (default `256 KiB`). */
  maxPayloadBytes?: number;
  /** Periodic WS ping interval in ms (`0` to disable; default `25_000`). */
  pingIntervalMs?: number;
  now?: () => number;
}

export interface StreamingVoiceWsHandler {
  readonly path: string;
  readonly activeConnectionCount: number;
  /** Mounts directly inside `server.ts` `attachServerUpgrade(...)`: returns `false` for non-matching paths. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  /** Attaches an already-upgraded WebSocket to a streaming voice session. */
  attachWebSocket(ws: WebSocket, init?: StreamingVoiceWsSessionInit): Promise<StreamingSttSession | null>;
  /** Closes all active WebSocket connections and releases underlying sessions. */
  close(): Promise<void>;
}

function isTrustedOrigin(
  originHeader: string | undefined,
  hostHeader: string | undefined,
  extraOrigins: readonly string[],
): boolean {
  if (!originHeader) return true;
  if (originHeader === "null" || originHeader === "file://") return true;
  if (originHeader === "capacitor://localhost" || originHeader === "ionic://localhost") return true;
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (["127.0.0.1", "localhost", "[::1]", "::1"].includes(parsed.hostname)) return true;
  if (hostHeader && parsed.host === hostHeader) return true;
  if (extraOrigins.includes(parsed.origin)) return true;
  return false;
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
  } catch {
    // ignore socket write error
  }
  socket.destroy();
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBufferLike);
}

function alignEven(n: number): number {
  return n - (n % 2);
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // ignore closed/broken socket write
  }
}

/**
 * Creates a self-contained WebSocket handler mountable onto `/api/voice/stream` in `apps/host/src/server.ts`.
 * Accepts both raw binary PCM16 frames and JSON control/base64-audio frames, emitting typed `StreamingVoiceEvent` JSON.
 */
export function createStreamingVoiceWsHandler(options: StreamingVoiceWsHandlerOptions): StreamingVoiceWsHandler {
  const path = options.path ?? VOICE_STREAM_WS_PATH;
  const allowedOrigins = options.allowedOrigins ?? (() => []);
  const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_WS_PING_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const activeSockets = new Set<WebSocket>();
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: options.maxPayloadBytes ?? DEFAULT_WS_MAX_PAYLOAD_BYTES,
  });
  let closed = false;

  const attachWebSocket = async (
    ws: WebSocket,
    init: StreamingVoiceWsSessionInit = {},
  ): Promise<StreamingSttSession | null> => {
    if (closed || ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
      try {
        ws.close(1001, "Server shutting down");
      } catch {
        // ignore
      }
      return null;
    }

    activeSockets.add(ws);
    let session: StreamingSttSession | null = null;
    let unsubscribe: (() => void) | null = null;
    let socketClosed = false;
    const preReadyQueue: Array<{ data: RawData; isBinary: boolean }> = [];
    let pingTimer: NodeJS.Timeout | null = null;

    const cleanup = () => {
      if (socketClosed) return;
      socketClosed = true;
      activeSockets.delete(ws);
      preReadyQueue.length = 0;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      unsubscribe?.();
      unsubscribe = null;
      if (session) {
        const toClose = session;
        session = null;
        void toClose.close();
      }
    };

    const handleControlOrAudioMessage = (activeSession: StreamingSttSession, data: RawData, isBinary: boolean) => {
      if (isBinary) {
        const bytes = rawDataToBuffer(data);
        if (bytes.byteLength >= 2) {
          activeSession.pushAudio(bytes);
        }
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToBuffer(data).toString("utf8"));
      } catch {
        sendJson(ws, {
          type: "error",
          sessionId: activeSession.sessionId,
          tsMs: now(),
          code: "invalid_json",
          message: "Expected binary PCM16 frame or valid JSON control message",
          recoverable: true,
        });
        return;
      }

      if (!parsed || typeof parsed !== "object") {
        sendJson(ws, {
          type: "error",
          sessionId: activeSession.sessionId,
          tsMs: now(),
          code: "invalid_message",
          message: "Control message must be a JSON object",
          recoverable: true,
        });
        return;
      }

      const msg = parsed as Record<string, unknown>;
      const msgType = typeof msg.type === "string" ? msg.type : "";
      switch (msgType) {
        case "audio": {
          const b64 =
            typeof msg.pcm16Base64 === "string" ? msg.pcm16Base64 : typeof msg.data === "string" ? msg.data : "";
          const tsMs = typeof msg.tsMs === "number" && Number.isFinite(msg.tsMs) ? msg.tsMs : undefined;
          if (!b64) {
            sendJson(ws, {
              type: "error",
              sessionId: activeSession.sessionId,
              tsMs: now(),
              code: "empty_audio",
              message: "Audio message is missing base64 PCM16 payload",
              recoverable: true,
            });
            return;
          }
          activeSession.pushBase64(b64, tsMs);
          break;
        }
        case "start":
        case "config": {
          if (typeof msg.computerSessionId === "string" && msg.computerSessionId.trim()) {
            activeSession.bindComputerSession(msg.computerSessionId.trim());
          } else if (msg.computerSessionId === null) {
            activeSession.bindComputerSession(undefined);
          }
          if (typeof msg.language === "string" && msg.language.trim()) {
            activeSession.setLanguage(msg.language.trim());
          }
          sendJson(ws, {
            type: "configured",
            sessionId: activeSession.sessionId,
            computerSessionId: activeSession.computerSessionId ?? null,
            language: activeSession.language ?? null,
          });
          break;
        }
        case "flush":
        case "stop": {
          void activeSession.flush();
          break;
        }
        case "reset": {
          activeSession.reset();
          break;
        }
        case "ping": {
          sendJson(ws, {
            type: "pong",
            tsMs: typeof msg.tsMs === "number" && Number.isFinite(msg.tsMs) ? msg.tsMs : now(),
          });
          break;
        }
        default: {
          sendJson(ws, {
            type: "error",
            sessionId: activeSession.sessionId,
            tsMs: now(),
            code: "unknown_message_type",
            message: `Unsupported streaming voice message type: ${msgType || "(missing)"}`,
            recoverable: true,
          });
          break;
        }
      }
    };

    // Attach listeners synchronously before any `await` so early client frames are never dropped.
    ws.on("message", (data, isBinary) => {
      if (socketClosed) return;
      if (session) {
        handleControlOrAudioMessage(session, data, isBinary);
      } else if (preReadyQueue.length < MAX_WS_PRE_READY_MESSAGES) {
        preReadyQueue.push({ data, isBinary });
      }
    });
    ws.on("close", cleanup);
    ws.on("error", cleanup);

    if (pingIntervalMs > 0) {
      pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.ping();
          } catch {
            cleanup();
          }
        }
      }, pingIntervalMs);
      pingTimer.unref?.();
    }

    try {
      const created = await options.coordinator.createSession({
        ...(init.sessionId ? { sessionId: init.sessionId } : {}),
        ...(init.computerSessionId ? { computerSessionId: init.computerSessionId } : {}),
        ...(init.language ? { language: init.language } : {}),
        ...(init.sampleRate ? { sampleRate: init.sampleRate } : {}),
      });

      if (socketClosed || closed) {
        await created.close();
        return null;
      }

      session = created;
      unsubscribe = created.subscribe((event) => {
        sendJson(ws, event);
      });

      sendJson(ws, {
        type: "ready",
        sessionId: created.sessionId,
        computerSessionId: created.computerSessionId ?? null,
        sampleRate: created.sampleRate,
        vadMode: created.vadMode,
        recognizerMode: created.recognizerMode,
        readiness: options.coordinator.getReadiness(),
      });

      const queued = preReadyQueue.splice(0, preReadyQueue.length);
      for (const item of queued) {
        if (socketClosed || !session) break;
        handleControlOrAudioMessage(session, item.data, item.isBinary);
      }
      return created;
    } catch (err) {
      const code = err instanceof VoiceError ? err.code : "voice_stream_init_failed";
      const message = err instanceof Error ? err.message : String(err);
      sendJson(ws, {
        type: "error",
        sessionId: init.sessionId ?? "",
        tsMs: now(),
        code,
        message,
        recoverable: false,
      });
      try {
        ws.close(1011, message.slice(0, 120));
      } catch {
        // ignore
      }
      cleanup();
      return null;
    }
  };

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    let parsed: URL;
    try {
      parsed = new URL(req.url ?? "", "http://127.0.0.1");
    } catch {
      return false;
    }
    if (parsed.pathname !== path) return false;
    if (closed) {
      rejectUpgrade(socket, 503, "Service Unavailable");
      return true;
    }

    let authMeta: { computerSessionId?: string; language?: string; sessionId?: string } = {};
    if (options.authorize) {
      const auth = options.authorize({ req, url: parsed });
      if (!auth.ok) {
        rejectUpgrade(socket, auth.status, auth.message);
        return true;
      }
      authMeta = {
        ...(auth.computerSessionId ? { computerSessionId: auth.computerSessionId } : {}),
        ...(auth.language ? { language: auth.language } : {}),
        ...(auth.sessionId ? { sessionId: auth.sessionId } : {}),
      };
    } else if (!isTrustedOrigin(req.headers.origin, req.headers.host, allowedOrigins())) {
      rejectUpgrade(socket, 403, "Forbidden");
      return true;
    }

    const queryComputerId = parsed.searchParams.get("computerSessionId")?.trim() || undefined;
    const queryLanguage = parsed.searchParams.get("language")?.trim() || undefined;
    const querySessionId = parsed.searchParams.get("sessionId")?.trim() || undefined;
    const querySampleRateRaw = parsed.searchParams.get("sampleRate");
    const querySampleRateParsed = querySampleRateRaw ? Number.parseInt(querySampleRateRaw, 10) : Number.NaN;
    const querySampleRate =
      Number.isFinite(querySampleRateParsed) && querySampleRateParsed >= 8_000 && querySampleRateParsed <= 48_000
        ? querySampleRateParsed
        : undefined;

    const resolvedSessionId = authMeta.sessionId ?? querySessionId;
    const resolvedComputerSessionId = authMeta.computerSessionId ?? queryComputerId;
    const resolvedLanguage = authMeta.language ?? queryLanguage;
    const init: StreamingVoiceWsSessionInit = {
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(resolvedComputerSessionId ? { computerSessionId: resolvedComputerSessionId } : {}),
      ...(resolvedLanguage ? { language: resolvedLanguage } : {}),
      ...(querySampleRate ? { sampleRate: querySampleRate } : {}),
    };

    wss.handleUpgrade(req, socket, head, (ws) => {
      void attachWebSocket(ws, init);
    });
    return true;
  };

  const close = async (): Promise<void> => {
    closed = true;
    for (const ws of [...activeSockets]) {
      try {
        ws.close(1001, "Server shutting down");
      } catch {
        // ignore
      }
    }
    activeSockets.clear();
    await new Promise<void>((resolveClose) => {
      wss.close(() => resolveClose());
    });
  };

  return {
    path,
    get activeConnectionCount() {
      return activeSockets.size;
    },
    handleUpgrade,
    attachWebSocket,
    close,
  };
}
