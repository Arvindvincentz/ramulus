// Host streaming voice STT + VAD + ultra-fast barge-in coordinator and WebSocket handler (`/api/voice/stream`).
// Supports:
// 1. In-process `sherpa-onnx-online` (`OnlineRecognizer`) with streaming Zipformer/Paraformer models
// 2. Bounded sliding-window incremental transcription fallback via `LocalVoiceManager.transcribeAudio(...)`
// 3. Pluggable `StreamingRecognizerBackend` for custom engines & deterministic tests
// 4. Graceful VAD-only degradation when no STT model is installed yet (barge-in still fires < 100 ms).
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { VoiceConfig, VoiceTranscribeResult } from "@ramulus/core";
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
const LIVE_PRE_ROLL_MS = 240;
const LIVE_MAX_ENDPOINT_HINT_MS = 900;
// Keep the start of a long phrase while waiting to distinguish a pause from its end.
const LIVE_WINDOW_MS = DEFAULT_MAX_UTTERANCE_MS + LIVE_PRE_ROLL_MS + LIVE_MAX_ENDPOINT_HINT_MS;
const LIVE_FIRST_CAPTION_MS = 400;
const LIVE_DECODE_LEAD_MS = 140;
const LIVE_RETRY_AFTER_MS = 1000;
const FIRST_CAPTION_PADDING_MS = 120;
const PREVIEW_BYTES_PER_MS = 32;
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

function supportsLivePreview(language?: string) {
  return /^(auto|zh|en)(-|$)/i.test(language ?? "auto");
}

interface LivePreview {
  push: LocalVoiceManager["previewDictation"];
  discard?: LocalVoiceManager["discardPreview"];
  useFinal: boolean;
  earlySenseVoice?: boolean;
  senseVoiceKey?: () => string | undefined;
}

/** A new key per utterance keeps decoder history private even across reused socket IDs. */
class LivePhrase {
  readonly key = randomUUID();
  index = 0;
  sent = 0;
  failed = false;

  discard(preview?: LivePreview) {
    if (this.index) preview?.discard?.("computer-live", this.key);
  }

  async send(preview: LivePreview, bytes: Buffer, final: boolean, signal: AbortSignal) {
    if (this.failed || signal.aborted) return null;
    // Limit each IPC message to four seconds, including audio accumulated
    // during a cold start. An empty final still drains encoder lookahead.
    let text = "";
    try {
      do {
        const chunk = bytes.subarray(0, 4000 * PREVIEW_BYTES_PER_MS);
        bytes = bytes.subarray(chunk.length);
        text = await preview.push(
          "computer-live",
          {
            session: this.key,
            index: this.index++,
            pcm: chunk.toString("base64"),
            final: final && !bytes.length,
          },
          signal,
        );
        if (signal.aborted) return null;
        this.sent += chunk.length;
      } while (bytes.length);
      return text.trim();
    } catch {
      // Never resume from a guessed cursor or promote a partial to a final.
      this.failed = true;
      return null;
    }
  }
}

export interface SlidingWindowOfflineSttOptions {
  livePreview?: LivePreview;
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
  get mode(): StreamingVoiceMode {
    return this.#liveBound && this.#livePreview && supportsLivePreview(this.#language)
      ? "sherpa_online"
      : "offline_fallback";
  }
  get modelId() {
    return this.mode === "sherpa_online" && this.#livePreview?.useFinal ? "x-asr-160ms" : null;
  }
  readonly #livePreview: LivePreview | undefined;
  #liveBound = true;
  #phrase: LivePhrase | undefined;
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
  #lastInterimAt: number | undefined;
  #lastInterimText = "";
  #interimInFlight = false;
  #interimDisabled = false;
  #interimAbort: AbortController | null = null;
  #retirePreview: ReturnType<typeof setTimeout> | undefined;
  #finalAbort: AbortController | null = null;
  #prepared:
    | {
        pcm: Buffer;
        key: string;
        controller: AbortController;
        settled: boolean;
        result: Promise<VoiceTranscribeResult | null>;
      }
    | undefined;
  #disposed = false;

  constructor(options: SlidingWindowOfflineSttOptions) {
    this.#transcriber = options.transcriber;
    this.#livePreview = options.livePreview;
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
    if (this.#language !== language) this.#prepared = undefined;
    this.#language = language;
    if (this.#phrase && !supportsLivePreview(language)) this.#phrase.failed = true;
  }

  setLiveBound(bound: boolean): void {
    if (!bound) this.#prepared = undefined;
    this.#liveBound = bound;
  }

  get needsTrailingSamples(): boolean {
    return Boolean(this.#phrase && !this.#phrase.failed);
  }

  /** Interim text is disposable. Keep appending queued PCM until finalize
   * drains the full utterance, but never make it wait for another preview. */
  prioritizeFinal(): void {
    this.#interimDisabled = true;
    const current = this.#interimAbort;
    if (!current || this.#retirePreview) return;
    if (this.#phrase) {
      if (!this.#livePreview?.useFinal) current.abort();
      return;
    }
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
    speechMs?: number,
    paddingBytes = 0,
  ): Promise<StreamingRecognitionResult | null> {
    if (this.#disposed || samples.length === 0) return null;
    // A full-window rollover invalidates the incremental cursor.
    const rollover = this.#bufferedBytes + samples.byteLength > this.#maxUtteranceBytes;
    this.#appendPcm(int16ToPcm16Bytes(samples));
    const online = this.mode === "sherpa_online";
    if (online && paddingBytes > 0 && !rollover && !this.#interimDisabled) this.#prepareFinal(paddingBytes);
    // SenseVoice can caption the first short window before X-ASR has enough
    // lookahead. Keep its PCM in the first incremental packet, with no overlap.
    const early =
      online &&
      this.#livePreview?.earlySenseVoice &&
      !this.#phrase &&
      this.#lastInterimAt === undefined &&
      this.#bufferedBytes <= (LIVE_FIRST_CAPTION_MS + LIVE_PRE_ROLL_MS) * PREVIEW_BYTES_PER_MS;
    if (early && (speechMs ?? this.#bufferedBytes / PREVIEW_BYTES_PER_MS) < LIVE_FIRST_CAPTION_MS) return null;
    if (online && this.#livePreview && !early) {
      this.#phrase ??= new LivePhrase();
      const phrase = this.#phrase;
      if (rollover) phrase.failed = true;
      const pending = this.#bufferedBytes - phrase.sent;
      if (
        !preview ||
        this.#interimDisabled ||
        this.#interimInFlight ||
        phrase.failed ||
        pending < 160 * PREVIEW_BYTES_PER_MS
      )
        return null;
      const abort = new AbortController();
      this.#interimAbort = abort;
      this.#interimInFlight = true;
      try {
        const sent = phrase.send(this.#livePreview, this.#sliceLatestPcm(pending), false, abort.signal);
        const text = await Promise.race([
          sent,
          new Promise<null>((resolve) => abort.signal.addEventListener("abort", () => resolve(null), { once: true })),
        ]);
        if (!text || this.#interimDisabled || phrase !== this.#phrase || this.#lastInterimText.startsWith(text))
          return null;
        this.#lastInterimText = text;
        return { text, isFinal: false };
      } finally {
        if (this.#interimAbort === abort) {
          this.#interimAbort = null;
          this.#interimInFlight = false;
        }
      }
    }

    if (!preview || this.#interimDisabled || this.#interimInFlight || this.#bufferedBytes < this.#minInterimBytes) {
      return null;
    }
    const now = this.#now();
    if (this.#lastInterimAt !== undefined && now - this.#lastInterimAt < this.#interimIntervalMs) {
      return null;
    }

    this.#lastInterimAt = now;
    this.#interimInFlight = true;
    const abort = new AbortController();
    this.#interimAbort = abort;
    const windowPcm = this.#sliceLatestPcm(this.#interimWindowBytes);

    try {
      const result = await this.#transcriber.transcribeAudio({
        bytes: wrapPcm16kMonoWav(
          early ? Buffer.concat([windowPcm, Buffer.alloc(FIRST_CAPTION_PADDING_MS * PREVIEW_BYTES_PER_MS)]) : windowPcm,
        ),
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
        this.#interimInFlight = false;
      }
    }
  }

  async #transcribe(pcm: Buffer, signal: AbortSignal) {
    return this.#transcriber.transcribeAudio({
      bytes: wrapPcm16kMonoWav(pcm),
      mime: "audio/wav",
      fileName: "stream-final.wav",
      ...(this.#language ? { language: this.#language } : {}),
      signal,
    });
  }

  // Predict only digital silence. After a correction, wait for both the old
  // decode to settle and a second of fresh audio before trying again.
  #prepareFinal(paddingBytes: number) {
    const bytes = this.#bufferedBytes + paddingBytes;
    if (
      (this.#prepared &&
        (!this.#prepared.settled || bytes - this.#prepared.pcm.length < LIVE_RETRY_AFTER_MS * PREVIEW_BYTES_PER_MS)) ||
      this.#livePreview?.useFinal ||
      this.#bufferedBytes < this.#minFinalBytes ||
      bytes > Math.min(this.#maxUtteranceBytes, DEFAULT_INTERIM_WINDOW_MS * PREVIEW_BYTES_PER_MS)
    )
      return;
    const key = this.#livePreview?.senseVoiceKey?.();
    if (!key) return;
    const pcm = Buffer.concat(this.#chunks, bytes); // concat zero-fills the unused tail
    const controller = new AbortController();
    const result = this.#transcribe(pcm, controller.signal).catch(() => null);
    const prepared = { key, pcm, controller, result, settled: false };
    this.#prepared = prepared;
    void result.then(() => {
      prepared.settled = true;
    });
  }

  async finalize(): Promise<StreamingRecognitionResult | null> {
    if (this.#disposed) return null;
    this.#interimAbort?.abort();
    this.#interimAbort = null;
    this.#interimInFlight = false;

    const pcm = this.#drainPcm();
    const prepared = this.#prepared;
    this.#prepared = undefined;
    const phrase = this.#phrase;
    this.#phrase = undefined;
    this.#lastInterimAt = undefined;
    this.#lastInterimText = "";
    this.#interimDisabled = false;

    if (pcm.byteLength < this.#minFinalBytes) {
      phrase?.discard(this.#livePreview);
      return null;
    }

    const match = prepared?.pcm.equals(pcm) && this.mode === "sherpa_online" ? prepared : undefined;
    const abort = match?.controller ?? new AbortController();
    this.#finalAbort = abort;
    try {
      if (this.#livePreview?.useFinal && phrase && !phrase.failed) {
        const text = await phrase.send(this.#livePreview, pcm.subarray(phrase.sent), true, abort.signal);
        if (abort.signal.aborted || this.#disposed) return null;
        if (text) return { text, isFinal: true };
      }
      phrase?.discard(this.#livePreview);
      let result = match ? await match.result : null;
      if (abort.signal.aborted || this.#disposed) return null;
      if (
        !result?.text.trim() ||
        result.modelId !== "sensevoice-small-int8" ||
        match?.key !== this.#livePreview?.senseVoiceKey?.()
      ) {
        result = await this.#transcribe(pcm, abort.signal);
      }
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
    this.#prepared?.controller.abort();
    this.#prepared = undefined;
    this.#finalAbort?.abort();
    this.#finalAbort = null;
    this.#chunks = [];
    this.#bufferedBytes = 0;
    this.#phrase?.discard(this.#livePreview);
    this.#phrase = undefined;
    this.#interimInFlight = false;
    this.#lastInterimAt = undefined;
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
  #splitBeforeSpeech = false;
  #utterance = 0;
  #heldText = "";
  readonly #adaptiveEndpoint: boolean;
  // One bounded tail per utterance. Merge only samples that have not yet
  // entered the offline recognizer. The first block never waits for a timer.
  #offlineTail: { chunks: Int16Array[]; preview: boolean; speechMs: number; paddingBytes: number } | null = null;
  #incomplete = false;
  #queuedFrames = 0;
  #droppedFrames = 0;
  #interimCount = 0;
  #finalCount = 0;
  #bargeInCount = 0;
  #reportedMissingModel = false;
  #pendingWork: Promise<void> = Promise.resolve();
  #generation = 0;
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
    const preRollMs = Math.max(
      0,
      options.maxPreRollMs ?? (options.computerSessionId ? LIVE_PRE_ROLL_MS : DEFAULT_MAX_PRE_ROLL_MS),
    );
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
    if (this.#computerSessionId !== computerSessionId) this.reset();
    this.#computerSessionId = computerSessionId;
    if (this.#recognizer instanceof SlidingWindowOfflineSttBackend) {
      this.#recognizer.setLiveBound(Boolean(computerSessionId));
    }
  }

  setLanguage(language: string | undefined): void {
    if (this.#language !== language) this.reset();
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
    this.#generation++;
    this.#incomplete = false;
    this.#offlineTail = null;
    this.#heldText = "";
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
    this.#heldText = "";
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
        this.#splitBeforeSpeech = false;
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
        const live = this.#computerSessionId && this.#recognizer instanceof SlidingWindowOfflineSttBackend;
        const voiced = result.silenceDurationMs === 0;
        if (live && this.#splitBeforeSpeech && voiced) {
          this.#scheduleFinalize(Math.round(this.#utteranceAudioMs), this.#now(), true);
          this.#utteranceAudioMs = 0;
          this.#splitBeforeSpeech = false;
        }
        this.#utteranceAudioMs += result.metrics.durationMs;
        // The endpoint frame itself stays with the detector. If the hint
        // changes while decoding, the actual PCM length will no longer match.
        let paddingBytes = 0;
        if (live && this.#adaptiveEndpoint && !voiced && result.metrics.peak === 0) {
          const remaining = this.#vad.endpointMs - result.silenceDurationMs;
          if (remaining <= LIVE_DECODE_LEAD_MS) {
            paddingBytes = (Math.ceil(remaining / result.metrics.durationMs) - 1) * frame.byteLength;
          }
        }
        this.#scheduleAcceptSamples(frame, this.#now(), voiced, paddingBytes);
        if (live) {
          // Prefer a small gap near the buffer limit to cutting a word. Wait
          // for speech to resume so trailing silence alone never starts a segment.
          const remaining = this.#maxUtteranceMs - this.#utteranceAudioMs;
          if (
            remaining <= 0 ||
            (remaining <= Math.min(3000, this.#maxUtteranceMs / 4) && result.silenceDurationMs >= 100)
          )
            this.#splitBeforeSpeech = true;
        } else if (this.#utteranceAudioMs >= this.#maxUtteranceMs) {
          this.#scheduleFinalize(Math.round(this.#utteranceAudioMs), this.#now(), true);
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

  #scheduleAcceptSamples(samples: Int16Array, receivedAtMs: number, preview = true, paddingBytes = 0): void {
    const recognizer = this.#recognizer;
    if (!recognizer || this.#closed) return;
    const offline = this.#computerSessionId && recognizer instanceof SlidingWindowOfflineSttBackend;
    if (offline && this.#offlineTail && this.#offlineTail.chunks.length < 10) {
      this.#offlineTail.chunks.push(samples);
      this.#offlineTail.preview = preview;
      this.#offlineTail.paddingBytes = paddingBytes;
      this.#offlineTail.speechMs = this.#utteranceAudioMs;
      return;
    }
    if (this.#queuedFrames >= this.#maxQueuedFrames) {
      this.#droppedFrames += 1;
      if (offline) this.#incomplete = true;
      return;
    }
    const generation = this.#generation;
    const utterance = this.#utterance;
    const tail = offline ? { chunks: [samples], preview, speechMs: this.#utteranceAudioMs, paddingBytes } : null;
    this.#offlineTail = tail;
    this.#queuedFrames += 1;
    this.#enqueueWork(async () => {
      try {
        if (this.#closed || generation !== this.#generation) return;
        if (this.#offlineTail === tail) this.#offlineTail = null;
        if (tail && tail.chunks.length > 1) {
          samples = new Int16Array(tail.chunks.reduce((n, c) => n + c.length, 0));
          let offset = 0;
          for (const chunk of tail.chunks) {
            samples.set(chunk, offset);
            offset += chunk.length;
          }
        }
        // Trailing silence advances online lookahead without another offline decode.
        const result =
          this.#computerSessionId && recognizer instanceof SlidingWindowOfflineSttBackend
            ? await recognizer.acceptSamples(
                samples,
                this.#sampleRate,
                ((tail?.preview ?? preview) || recognizer.needsTrailingSamples) &&
                  utterance === this.#utterance &&
                  this.#now() - receivedAtMs < 200,
                tail?.speechMs,
                tail?.paddingBytes,
              )
            : await recognizer.acceptSamples(samples, this.#sampleRate);
        if (this.#closed || generation !== this.#generation || !result) return;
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
            this.#vad.setEndpointHint(unfinished ? LIVE_MAX_ENDPOINT_HINT_MS : /[。！？!?]$/u.test(text) ? 260 : 360);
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

  #scheduleFinalize(durationMs: number, requestedAtMs: number, segment = false): void {
    this.#offlineTail = null;
    const incomplete = this.#incomplete;
    if (!segment) this.#incomplete = false;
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
    const generation = this.#generation;
    const utterance = this.#utterance;
    this.#enqueueWork(async () => {
      if (this.#closed || generation !== this.#generation) return;
      const held = this.#heldText;
      this.#heldText = "";
      if (incomplete) {
        // A missing correction can reverse an instruction. Never dispatch a
        // partial Live command, even if it spans multiple window segments.
        recognizer.reset();
        if (!segment) throw new Error("Live audio queue overflow");
        return;
      }
      const result = await recognizer.finalize();
      if (this.#closed || generation !== this.#generation || !result) return;
      let text = result.text.trim();
      if (!text) return;
      if (this.#computerSessionId && recognizer instanceof SlidingWindowOfflineSttBackend) {
        // Neither a buffer boundary nor a late transcript during a correction
        // should launch a separate action. Keep only complete phrases that fit.
        if (held && held.length + 1 + text.length <= 4000) text = `${held}\n${text}`;
        if (segment || utterance !== this.#utterance) {
          this.#heldText = text;
          return;
        }
      }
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
    const generation = this.#generation;
    const next = this.#pendingWork.then(task).catch((err) => {
      if (this.#closed || generation !== this.#generation) return;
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
  getConfig(): {
    language: string;
    activeModelId?: string | null;
    livePreview?: boolean | undefined;
    terms?: VoiceConfig["terms"];
  };
  prepareLivePreview?: LocalVoiceManager["prepareLivePreview"];
  previewDictation?: LocalVoiceManager["previewDictation"];
  discardPreview?: LocalVoiceManager["discardPreview"];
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
  offlineFallbackOptions?: Omit<
    SlidingWindowOfflineSttOptions,
    "transcriber" | "language" | "sampleRate" | "now" | "livePreview"
  >;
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

    // Prefer managed X-ASR for Live when the same preview is enabled
    // for dictation. Preserve explicit language choices and custom loaders.
    const voice = this.#voice;
    const config = voice.getConfig();
    const compatible = ctx.sampleRate === 16000 && supportsLivePreview(ctx.language) && config.livePreview !== false;
    if (
      live &&
      compatible &&
      ctx.readiness.offlineFallbackReady &&
      voice.previewDictation &&
      voice.prepareLivePreview?.()
    ) {
      const push = voice.previewDictation.bind(voice);
      const useFinal = config.activeModelId === "x-asr-160ms";
      return new SlidingWindowOfflineSttBackend({
        transcriber: voice,
        maxUtteranceMs: LIVE_WINDOW_MS,
        ...(ctx.language ? { language: ctx.language } : {}),
        sampleRate: ctx.sampleRate,
        ...this.#offlineFallbackOptions,
        now: this.#now,
        livePreview: {
          discard: (owner, session) => voice.discardPreview?.(owner, session),
          async push(owner, chunk, signal) {
            const text = await push(owner, chunk, signal);
            // A change of final model while decoding must use the current selection.
            if (chunk.final && useFinal && voice.getConfig().activeModelId !== config.activeModelId) return "";
            return text;
          },
          useFinal,
          earlySenseVoice: config.activeModelId === "sensevoice-small-int8",
          senseVoiceKey() {
            if (config.activeModelId !== "sensevoice-small-int8") return;
            const current = voice.getConfig();
            if (current.activeModelId !== config.activeModelId || current.livePreview === false) return;
            return JSON.stringify([current.language, current.terms]);
          },
        },
      });
    }

    // 1. Prefer native in-process Sherpa-ONNX `OnlineRecognizer` when a streaming model + addon are available.
    const onlineModel = this.#voice.sherpaRuntime.resolveOnlineModel(this.#voice.modelsDir);
    if (onlineModel && !(live && /x-asr/i.test(onlineModel.modelId))) {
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
        ...(live ? { interimIntervalMs: 320, maxUtteranceMs: LIVE_WINDOW_MS } : {}),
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
