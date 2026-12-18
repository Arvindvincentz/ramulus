import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { Repo } from "../storage/repo.ts";
import {
  resolveOnlineSttModel,
  resolveSileroVadModelPath,
  type SherpaNodeAddon,
  type SherpaOnlineRecognizerLike,
  type SherpaOnlineStreamLike,
} from "./sherpa-runtime.ts";
import {
  createStreamingVoiceWsHandler,
  SherpaOnlineRecognizerBackend,
  SlidingWindowOfflineSttBackend,
  type StreamingBargeInEvent,
  type StreamingRecognizerBackend,
  StreamingSttSession,
  StreamingVoiceCoordinator,
  type StreamingVoiceEvent,
  VOICE_STREAM_WS_PATH,
} from "./streaming-stt.ts";
import { LocalVoiceManager } from "./stt-manager.ts";
import { int16ToPcm16Bytes, type SileroVadBackend, VAD_DEFAULT_SAMPLE_RATE, VoiceActivityDetector } from "./vad.ts";

function createFakeRepo(): Repo {
  const kv = new Map<string, unknown>();
  return {
    getKv: <T>(key: string) => kv.get(key) as T | undefined,
    setKv: (key: string, value: unknown) => {
      kv.set(key, value);
    },
  } as unknown as Repo;
}

function samplesForMs(durationMs: number, sampleRate = VAD_DEFAULT_SAMPLE_RATE): number {
  return Math.round((sampleRate * durationMs) / 1000);
}

function makeSilence(durationMs: number, sampleRate = VAD_DEFAULT_SAMPLE_RATE): Int16Array {
  return new Int16Array(samplesForMs(durationMs, sampleRate));
}

function makeSpeechTone(
  durationMs: number,
  amplitude = 0.28,
  freqHz = 440,
  sampleRate = VAD_DEFAULT_SAMPLE_RATE,
): Int16Array {
  const len = samplesForMs(durationMs, sampleRate);
  const out = new Int16Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sampleRate;
    // Fundamental + 2nd harmonic resembles voiced speech spectrum (ZCR ~0.055)
    const sample =
      amplitude * (0.75 * Math.sin(2 * Math.PI * freqHz * t) + 0.25 * Math.sin(2 * Math.PI * freqHz * 2 * t));
    out[i] = Math.max(-32768, Math.min(32767, Math.round(sample * 32767)));
  }
  return out;
}

function makeBroadbandNoise(durationMs: number, amplitude = 0.035, sampleRate = VAD_DEFAULT_SAMPLE_RATE): Int16Array {
  const len = samplesForMs(durationMs, sampleRate);
  const out = new Int16Array(len);
  // Deterministic LCG white noise (ZCR ~0.50)
  let seed = 0x12345678;
  for (let i = 0; i < len; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const unit = (seed / 0xffffffff) * 2 - 1;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(unit * amplitude * 32767)));
  }
  return out;
}

function makeDcOffset(durationMs: number, amplitude = 0.25, sampleRate = VAD_DEFAULT_SAMPLE_RATE): Int16Array {
  const len = samplesForMs(durationMs, sampleRate);
  const out = new Int16Array(len);
  out.fill(Math.round(amplitude * 32767));
  return out;
}

function createFakeStreamingRecognizer(
  phrases: { interims: string[]; finalText: string; language?: string } = {
    interims: ["stop", "stop clicking"],
    finalText: "stop clicking that button",
    language: "en",
  },
): StreamingRecognizerBackend & {
  acceptedSamples: number;
  finalizeCalls: number;
  resetCalls: number;
  disposed: boolean;
} {
  let callIndex = 0;
  let acceptedSamples = 0;
  let finalizeCalls = 0;
  let resetCalls = 0;
  let disposed = false;

  return {
    mode: "custom",
    modelId: "fake-streaming-v1",
    get acceptedSamples() {
      return acceptedSamples;
    },
    get finalizeCalls() {
      return finalizeCalls;
    },
    get resetCalls() {
      return resetCalls;
    },
    get disposed() {
      return disposed;
    },
    acceptSamples(samples) {
      acceptedSamples += samples.length;
      const text = phrases.interims[callIndex];
      callIndex += 1;
      if (!text) return null;
      return { text, isFinal: false };
    },
    finalize() {
      finalizeCalls += 1;
      callIndex = 0;
      return {
        text: phrases.finalText,
        isFinal: true,
        ...(phrases.language ? { language: phrases.language } : {}),
      };
    },
    reset() {
      resetCalls += 1;
      callIndex = 0;
    },
    dispose() {
      disposed = true;
    },
  };
}

describe("VoiceActivityDetector (16 kHz PCM16 VAD)", () => {
  it("triggers speech_start within < 100 ms (40 ms default) and endpoints after minSilenceMs (550 ms)", () => {
    const vad = new VoiceActivityDetector({
      frameDurationMs: 20,
      minSpeechFrames: 2,
      minSilenceMs: 550,
    });

    // Warm up with 100 ms silence
    const silenceResults = vad.processAudio(makeSilence(100), 1000);
    expect(silenceResults.every((r) => r.transition === "silence")).toBe(true);
    expect(vad.inSpeech).toBe(false);

    // Speech begins at t = 1100 ms: onset must trigger on 2nd 20 ms frame (40 ms < 100 ms)
    const speechStartAudioTs = 1100;
    const speechResults = vad.processAudio(makeSpeechTone(200), speechStartAudioTs);
    const startEvt = speechResults.find((r) => r.transition === "speech_start");
    expect(startEvt).toBeDefined();
    const onsetLatencyMs = startEvt!.tsMs - speechStartAudioTs + vad.frameDurationMs;
    expect(onsetLatencyMs).toBeLessThan(100);
    expect(onsetLatencyMs).toBe(40);
    expect(speechResults.filter((r) => r.transition === "speech_continue").length).toBe(8);
    expect(vad.inSpeech).toBe(true);

    // Trailing silence < 550 ms stays in speech_continue
    const shortPause = vad.processAudio(makeSilence(500), 1300);
    expect(shortPause.some((r) => r.transition === "speech_end")).toBe(false);
    expect(vad.inSpeech).toBe(true);

    // Additional 80 ms reaches 580 ms >= 550 ms -> speech_end
    const endFrames = vad.processAudio(makeSilence(80), 1800);
    const endEvt = endFrames.find((r) => r.transition === "speech_end");
    expect(endEvt).toBeDefined();
    expect(endEvt!.silenceDurationMs).toBeGreaterThanOrEqual(550);
    expect(endEvt!.speechDurationMs).toBeGreaterThanOrEqual(160);
    expect(vad.inSpeech).toBe(false);

    // Subsequent silence stays silent
    const trailing = vad.processAudio(makeSilence(60), 1880);
    expect(trailing.every((r) => r.transition === "silence")).toBe(true);
  });

  it("rejects adaptive ambient noise floor, broadband hiss, DC rail, and single-frame impulse clicks", () => {
    const vad = new VoiceActivityDetector({
      frameDurationMs: 20,
      minSpeechFrames: 2,
      speechThreshold: 0.018,
    });

    // 1. Feed 600 ms of steady ambient low hum (RMS ~0.011) so noise floor adapts upward
    const humResults = vad.processAudio(makeSpeechTone(600, 0.016, 120), 0);
    expect(humResults.every((r) => r.transition === "silence")).toBe(true);
    expect(vad.noiseFloorRms).toBeGreaterThan(0.008);
    expect(vad.effectiveThreshold).toBeGreaterThan(0.02);

    // 2. A small bump just above base speechThreshold (RMS ~0.019) is now rejected by adapted noise floor
    const smallBump = vad.processAudio(makeSpeechTone(120, 0.024, 300), 600);
    expect(smallBump.every((r) => r.transition === "silence")).toBe(true);

    // 3. Broadband white noise hiss (high ZCR ~0.50) is rejected
    const hiss = vad.processAudio(makeBroadbandNoise(300, 0.045), 720);
    expect(hiss.every((r) => r.transition === "silence")).toBe(true);

    // 4. Pure DC offset (ZCR = 0) is rejected
    const dc = vad.processAudio(makeDcOffset(100, 0.3), 1020);
    expect(dc.every((r) => r.transition === "silence")).toBe(true);

    // 5. Single 20 ms speech click followed by silence is rejected (minSpeechFrames = 2)
    expect(vad.processFrame(makeSpeechTone(20, 0.3), 1120).transition).toBe("silence");
    expect(vad.processFrame(makeSilence(20), 1140).transition).toBe("silence");
    expect(vad.inSpeech).toBe(false);

    // 6. Clear voiced speech well above adapted floor still triggers immediately in 2 frames
    const realSpeech = vad.processAudio(makeSpeechTone(80, 0.3, 440), 1160);
    expect(realSpeech.some((r) => r.transition === "speech_start")).toBe(true);
  });

  it("supports pluggable SileroVadBackend seamlessly and falls back cleanly when absent", () => {
    let prob = 0.05;
    let resetCount = 0;
    let disposed = false;
    const silero: SileroVadBackend = {
      name: "fake-silero",
      processFrame() {
        return prob;
      },
      reset() {
        resetCount += 1;
      },
      dispose() {
        disposed = true;
      },
    };

    const vad = new VoiceActivityDetector({
      frameDurationMs: 20,
      minSpeechFrames: 2,
      minSilenceMs: 60,
      sileroBackend: silero,
    });
    expect(vad.mode).toBe("silero");

    expect(vad.processFrame(makeSilence(20), 0).transition).toBe("silence");
    prob = 0.92;
    expect(vad.processFrame(makeSilence(20), 20).transition).toBe("silence");
    const onset = vad.processFrame(makeSilence(20), 40);
    expect(onset.transition).toBe("speech_start");
    expect(onset.vadMode).toBe("silero");
    expect(onset.metrics.probability).toBeCloseTo(0.92, 4);

    prob = 0.05;
    expect(vad.processFrame(makeSilence(20), 60).transition).toBe("speech_continue");
    expect(vad.processFrame(makeSilence(20), 80).transition).toBe("speech_continue");
    expect(vad.processFrame(makeSilence(20), 100).transition).toBe("speech_end");

    vad.reset();
    expect(resetCount).toBe(1);
    vad.dispose();
    expect(disposed).toBe(true);
  });
});

describe("StreamingSttSession & StreamingVoiceCoordinator", () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeModelsDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-stream-voice-"));
    tempDirs.push(dir);
    return dir;
  }

  it("waits through a mid-sentence hesitation and keeps listening after each Live final", async () => {
    let text = "帮我把这个";
    const events: StreamingVoiceEvent[] = [];
    const session = new StreamingSttSession({
      computerSessionId: "live",
      onEvent: (e) => events.push(e),
      recognizer: {
        mode: "custom",
        acceptSamples: () => ({ text, isFinal: false }),
        finalize: () => ({ text, isFinal: true }),
        reset: () => {},
      },
    });
    session.pushAudio(makeSpeechTone(220));
    await session.drain();
    session.pushAudio(makeSilence(600));
    await session.drain();
    expect(events.some((e) => e.type === "final")).toBe(false);
    text = "帮我把这个放到右边。";
    session.pushAudio(makeSpeechTone(180));
    await session.drain();
    session.pushAudio(makeSilence(300));
    await session.drain();
    expect(events.filter((e) => e.type === "final")).toHaveLength(1);
    text = "等等，改到左边。";
    session.pushAudio(makeSpeechTone(180));
    await session.drain();
    session.pushAudio(makeSilence(300));
    await session.drain();
    expect(events.filter((e) => e.type === "final").map((e) => e.text)).toEqual(["帮我把这个放到右边。", text]);
    expect(events.filter((e) => e.type === "barge_in")).toHaveLength(2);
    expect(session.closed).toBe(false);
    await session.close();
  });

  it("discards a just-completed preview at endpoint without killing the warmed recognizer", async () => {
    const aborted = vi.fn();
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const recognizer = new SlidingWindowOfflineSttBackend({
      transcriber: {
        transcribeAudio: async (input) => {
          const preview = input.fileName === "stream-interim.wav";
          if (preview) {
            input.signal?.addEventListener("abort", aborted);
            await ready;
          }
          return {
            text: preview ? "interim" : "final",
            language: "en",
            durationMs: 1,
            engine: "sherpa_onnx",
            modelId: "sensevoice-small-int8",
          };
        },
      },
    });
    const preview = recognizer.acceptSamples(makeSpeechTone(400));
    recognizer.prioritizeFinal();
    release();
    expect(await preview).toBeNull();
    expect((await recognizer.finalize())?.text).toBe("final");
    expect(aborted).not.toHaveBeenCalled();
    recognizer.dispose();
  });

  it("abandons obsolete previews on endpoint without dropping queued speech", async () => {
    let bytes = 0,
      previews = 0;
    const events: StreamingVoiceEvent[] = [];
    const recognizer = new SlidingWindowOfflineSttBackend({
      transcriber: {
        transcribeAudio: async (input) => {
          if (input.fileName === "stream-interim.wav") {
            previews++;
            await new Promise<void>((resolve) =>
              input.signal!.addEventListener("abort", () => resolve(), { once: true }),
            );
          } else bytes = input.bytes.length;
          return {
            text: "final",
            language: "zh",
            durationMs: 1,
            engine: "sherpa_onnx",
            modelId: "sensevoice-small-int8",
          };
        },
      },
    });
    const s = new StreamingSttSession({
      computerSessionId: "live",
      recognizer,
      maxQueuedFrames: 8,
      onEvent: (e) => events.push(e),
    });
    s.pushAudio(makeSpeechTone(400));
    await vi.waitFor(() => expect(previews).toBe(1));
    s.pushAudio(makeSpeechTone(260));
    s.pushAudio(makeSilence(600));
    await s.drain();
    expect(s.getStats().droppedFrames).toBe(0);
    expect(bytes).toBeGreaterThanOrEqual(660 * 32);
    expect(previews).toBe(1);
    expect(events.filter((e) => e.type === "interim")).toHaveLength(0);
    expect(events.filter((e) => e.type === "final")).toHaveLength(1);
    await s.close();
  });

  it("fires barge_in immediately on speech_start when bound to a Live Computer session", async () => {
    const events: StreamingVoiceEvent[] = [];
    const bargeIns: StreamingBargeInEvent[] = [];
    const recognizer = createFakeStreamingRecognizer();
    const coordinator = new StreamingVoiceCoordinator({
      onBargeIn: (evt) => {
        bargeIns.push(evt);
      },
      createRecognizer: () => recognizer,
    });

    const session = await coordinator.createSession({
      sessionId: "vs-live-1",
      computerSessionId: "comp-live-42",
      onEvent: (evt) => events.push(evt),
    });

    // Feed 2 frames (40 ms) of speech starting at t = 5000 ms
    session.pushAudio(int16ToPcm16Bytes(makeSpeechTone(40)), 5000);

    // Synchronous — no await required for barge-in!
    expect(bargeIns).toHaveLength(1);
    expect(bargeIns[0]).toEqual({
      type: "barge_in",
      sessionId: "vs-live-1",
      tsMs: 5020,
      reason: "vad_speech_onset",
      computerSessionId: "comp-live-42",
    });

    const speechStartIdx = events.findIndex((e) => e.type === "speech_start");
    const bargeInIdx = events.findIndex((e) => e.type === "barge_in");
    expect(speechStartIdx).toBe(0);
    expect(bargeInIdx).toBe(1);
    // Onset occurred after 40 ms of audio (< 100 ms budget)
    expect(bargeIns[0]!.tsMs - 5000 + 20).toBeLessThan(100);

    await coordinator.close();
  });

  it("emits streaming interim and final transcripts with latency < 200 ms", async () => {
    const events: StreamingVoiceEvent[] = [];
    const recognizer = createFakeStreamingRecognizer({
      interims: ["open", "open settings"],
      finalText: "open settings please",
      language: "en",
    });
    const session = new StreamingSttSession({
      sessionId: "vs-latency",
      recognizer,
      vad: { frameDurationMs: 20, minSpeechFrames: 2, minSilenceMs: 550 },
      onEvent: (evt) => events.push(evt),
    });

    // Pre-roll silence + 120 ms speech + 600 ms trailing silence
    session.pushAudio(makeSilence(60), 0);
    session.pushAudio(makeSpeechTone(120), 60);
    session.pushAudio(makeSilence(600), 180);
    await session.drain();

    const interims = events.filter((e): e is Extract<StreamingVoiceEvent, { type: "interim" }> => e.type === "interim");
    const finals = events.filter((e): e is Extract<StreamingVoiceEvent, { type: "final" }> => e.type === "final");
    const speechEnds = events.filter((e) => e.type === "speech_end");

    expect(interims.map((i) => i.text)).toEqual(["open", "open settings"]);
    for (const interim of interims) {
      expect(interim.latencyMs).toBeLessThan(200);
    }

    expect(speechEnds).toHaveLength(1);
    expect(finals).toHaveLength(1);
    expect(finals[0]!.text).toBe("open settings please");
    expect(finals[0]!.language).toBe("en");
    expect(finals[0]!.latencyMs).toBeLessThan(200);
    expect(finals[0]!.durationMs).toBeGreaterThanOrEqual(80);
    expect(recognizer.finalizeCalls).toBe(1);

    await session.close();
    expect(recognizer.disposed).toBe(true);
  });

  it("integrates with Sherpa-ONNX OnlineRecognizer when streaming Zipformer model + addon are present", async () => {
    const modelsDir = makeModelsDir();
    const zipformerDir = join(modelsDir, "streaming", "sherpa-onnx-streaming-zipformer-bilingual-zh-en");
    mkdirSync(zipformerDir, { recursive: true });
    writeFileSync(join(zipformerDir, "encoder-epoch-99.int8.onnx"), Buffer.from("enc"));
    writeFileSync(join(zipformerDir, "decoder-epoch-99.int8.onnx"), Buffer.from("dec"));
    writeFileSync(join(zipformerDir, "joiner-epoch-99.int8.onnx"), Buffer.from("join"));
    writeFileSync(join(zipformerDir, "tokens.txt"), "a 0\n");

    const sileroPath = join(modelsDir, "silero_vad.onnx");
    writeFileSync(sileroPath, Buffer.from("silero"));

    expect(resolveOnlineSttModel(modelsDir)?.kind).toBe("zipformer_transducer");
    expect(resolveSileroVadModelPath(modelsDir)).toBe(sileroPath);

    let capturedConfig: Record<string, unknown> | null = null;
    let decodedChunks = 0;

    class FakeOnlineRecognizer implements SherpaOnlineRecognizerLike {
      constructor(config: Record<string, unknown>) {
        capturedConfig = config;
      }
      createStream(): SherpaOnlineStreamLike {
        let ready = false;
        return {
          acceptWaveform() {
            ready = true;
          },
          inputFinished() {
            ready = true;
          },
          free() {
            ready = false;
          },
          get _ready() {
            return ready;
          },
          set _ready(v: boolean) {
            ready = v;
          },
        } as SherpaOnlineStreamLike;
      }
      isReady(stream: SherpaOnlineStreamLike): boolean {
        return Boolean((stream as unknown as { _ready?: boolean })._ready);
      }
      decode(stream: SherpaOnlineStreamLike): void {
        decodedChunks += 1;
        (stream as unknown as { _ready?: boolean })._ready = false;
      }
      getResult(): { text: string } {
        return { text: decodedChunks < 3 ? "你好" : "你好世界" };
      }
      isEndpoint(): boolean {
        return false;
      }
      reset(): void {
        decodedChunks = 0;
      }
    }

    const fakeAddon: SherpaNodeAddon = {
      moduleName: "fake-sherpa-onnx-node",
      OnlineRecognizer: FakeOnlineRecognizer,
    };

    const manager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      autoInstallRuntime: false,
      loadOnlineAddonFn: async () => fakeAddon,
    });

    const status = manager.getStatus();
    expect(status.streamingSupported).toBe(true);
    expect(status.onlineModelReady).toBe(true);
    expect(status.vadMode).toBe("silero");
    expect(status.onlineModelId).toBe("sherpa-onnx-streaming-zipformer-bilingual-zh-en");

    const coordinator = new StreamingVoiceCoordinator({ voice: manager });
    const events: StreamingVoiceEvent[] = [];
    const session = await coordinator.createSession({
      onEvent: (e) => events.push(e),
    });

    expect(session.recognizerMode).toBe("sherpa_online");
    expect(capturedConfig).not.toBeNull();
    expect((capturedConfig!.modelConfig as Record<string, unknown>).transducer).toBeDefined();

    session.pushAudio(makeSpeechTone(100), 0);
    await session.flush();

    expect(events.some((e) => e.type === "interim" && e.text === "你好" && e.mode === "sherpa_online")).toBe(true);
    expect(events.some((e) => e.type === "final" && e.text === "你好世界" && e.mode === "sherpa_online")).toBe(true);

    await coordinator.close();
    await manager.close();
  });

  it("streams only new PCM and drains the unsent tail once per utterance", async () => {
    const push = vi.fn<LocalVoiceManager["previewDictation"]>(async (_owner, chunk) =>
      chunk.final ? "done" : "speaking",
    );
    const transcribeAudio = vi.fn();
    const backend = new SlidingWindowOfflineSttBackend({
      transcriber: { transcribeAudio },
      livePreview: { push, useFinal: true },
    });
    const speech = makeSpeechTone(160);
    const tail = makeSilence(60);
    for (let n = 0; n < 2; n++) {
      expect(await backend.acceptSamples(speech)).toMatchObject({ text: "speaking", isFinal: false });
      await backend.acceptSamples(speech);
      backend.prioritizeFinal();
      await backend.acceptSamples(tail);
      expect(await backend.finalize()).toEqual({ text: "done", isFinal: true });
    }
    const chunks = push.mock.calls.map(([, chunk]) => chunk);
    expect(chunks.map((c) => [c.index, c.final, Buffer.from(c.pcm, "base64").length])).toEqual([
      [0, false, 5120],
      [1, false, 5120],
      [2, true, 1920],
      [0, false, 5120],
      [1, false, 5120],
      [2, true, 1920],
    ]);
    expect(new Set(chunks.map((c) => c.session)).size).toBe(2);
    expect(transcribeAudio).not.toHaveBeenCalled();
    backend.dispose();
  });

  it("waits for speech after pre-roll and keeps first-caption padding out of both decoders' subsequent audio", async () => {
    const push = vi.fn<LocalVoiceManager["previewDictation"]>(async () => "点左边");
    const transcribeAudio = vi.fn<LocalVoiceManager["transcribeAudio"]>().mockImplementation(async (input) => ({
      text: input.fileName === "stream-interim.wav" ? "点左" : "点右边",
      engine: "sherpa_onnx",
      language: "zh",
      durationMs: 1,
      modelId: "sensevoice-small-int8",
    }));
    const backend = new SlidingWindowOfflineSttBackend({
      transcriber: { transcribeAudio },
      livePreview: { push, useFinal: false, earlySenseVoice: true },
      now: () => 0,
    });
    const preRoll = makeSilence(240);
    const audio = makeSpeechTone(580);
    expect(await backend.acceptSamples(preRoll, 16000, true, 0)).toBeNull();
    expect(transcribeAudio).not.toHaveBeenCalled();
    expect(await backend.acceptSamples(audio.subarray(0, 6400), 16000, true, 400)).toMatchObject({ text: "点左" });
    expect(await backend.acceptSamples(audio.subarray(6400, 6720))).toMatchObject({ text: "点左边" });
    await backend.acceptSamples(audio.subarray(6720));
    expect(transcribeAudio).toHaveBeenCalledOnce();
    const pcm = Buffer.concat([int16ToPcm16Bytes(preRoll), int16ToPcm16Bytes(audio)]);
    expect(Buffer.concat(push.mock.calls.map(([, c]) => Buffer.from(c.pcm, "base64")))).toEqual(pcm);
    expect(await backend.finalize()).toMatchObject({ text: "点右边", isFinal: true });
    expect(Buffer.from(transcribeAudio.mock.calls[1]![0].bytes).subarray(44)).toEqual(pcm);
    backend.dispose();
  });

  function liveSenseVoice(hint = "left", minSilenceMs?: number) {
    const events: StreamingVoiceEvent[] = [];
    const transcript = {
      text: "left",
      engine: "sherpa_onnx",
      language: "en",
      durationMs: 1,
      modelId: "sensevoice-small-int8",
    } as const;
    const transcribeAudio = vi.fn<LocalVoiceManager["transcribeAudio"]>().mockResolvedValue(transcript);
    const senseVoiceKey = vi.fn(() => "initial");
    const recognizer = new SlidingWindowOfflineSttBackend({
      transcriber: { transcribeAudio },
      livePreview: { push: async () => hint, useFinal: false, senseVoiceKey },
    });
    const session = new StreamingSttSession({
      computerSessionId: "live",
      recognizer,
      maxQueuedFrames: 8,
      ...(minSilenceMs && { vad: { minSilenceMs } }),
      onEvent: (e) => events.push(e),
    });
    const feed = async (samples: Int16Array) => {
      session.pushAudio(samples);
      await session.drain();
    };
    return {
      session,
      feed,
      transcribeAudio,
      transcript,
      senseVoiceKey,
      events,
      finals: () => events.filter((e) => e.type === "final").map((e) => e.text),
    };
  }

  it.each([
    ["left", 360],
    ["left!", 260],
    ["left and", 900],
  ] as const)("decodes once during digital silence and waits for the actual endpoint (%s)", async (hint, ms) => {
    const { session, feed, transcribeAudio, events, finals } = liveSenseVoice(hint);
    const speech = makeSpeechTone(400);
    await feed(speech);
    await feed(makeSilence(ms - 140));
    expect(transcribeAudio).toHaveBeenCalledOnce();
    const expected = Buffer.concat([int16ToPcm16Bytes(speech), int16ToPcm16Bytes(makeSilence(ms - 20))]);
    expect(Buffer.from(transcribeAudio.mock.calls[0]![0].bytes).subarray(44).equals(expected)).toBe(true);
    await feed(makeSilence(120));
    expect(finals()).toEqual([]);
    await feed(makeSilence(20));
    expect(events.slice(-2).map((e) => e.type)).toEqual(["speech_end", "final"]);
    expect(finals()).toEqual(["left"]);
    expect(transcribeAudio).toHaveBeenCalledOnce();
    await session.close();
  });

  it.each(["one sample", "correction", "config", "failed", "empty", "flush", "model"])(
    "uses the actual recording when the prepared final cannot be reused (%s)",
    async (reason) => {
      const { session, feed, transcribeAudio, transcript, senseVoiceKey, finals } = liveSenseVoice();
      if (reason === "failed") transcribeAudio.mockRejectedValueOnce(new Error("decode failed"));
      if (reason === "empty") transcribeAudio.mockResolvedValueOnce({ ...transcript, text: " " });
      if (reason === "model") transcribeAudio.mockResolvedValueOnce({ ...transcript, modelId: "x-asr-160ms" });
      await feed(makeSpeechTone(400));
      await feed(makeSilence(220));
      expect(transcribeAudio).toHaveBeenCalledOnce();
      transcribeAudio.mockResolvedValue({ ...transcript, text: "right" });
      if (reason === "config") senseVoiceKey.mockReturnValue("terms changed");
      const tail = makeSilence(140);
      if (reason === "one sample") tail[1] = 1;
      if (reason === "correction") await feed(makeSpeechTone(320));
      if (reason === "flush") await session.flush();
      else await feed(reason === "correction" ? makeSilence(360) : tail);
      expect(transcribeAudio).toHaveBeenCalledTimes(2);
      expect(finals()).toEqual(["right"]);
      if (reason === "one sample")
        expect(Buffer.from(transcribeAudio.mock.calls[1]![0].bytes).readInt16LE(44 + 620 * 32 + 2)).toBe(1);
      await session.close();
    },
  );

  it.each([true, false])("prepares a correction only when the earlier decode has settled (%s)", async (settled) => {
    const { session, feed, transcribeAudio, transcript, finals } = liveSenseVoice();
    let release = () => {};
    if (!settled)
      transcribeAudio.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve(transcript);
          }),
      );
    await feed(makeSpeechTone(400));
    await feed(makeSilence(220));
    transcribeAudio.mockResolvedValue({ ...transcript, text: "right" });
    await feed(makeSpeechTone(1100));
    await feed(makeSilence(220));
    expect(transcribeAudio).toHaveBeenCalledTimes(settled ? 2 : 1);
    expect(finals()).toEqual([]);
    await feed(makeSilence(140));
    release();
    await session.drain();
    expect(finals()).toEqual(["right"]);
    expect(transcribeAudio).toHaveBeenCalledTimes(2);
    await session.close();
  });

  it.each(["language", "target", "close"])("retires pending local work on %s", async (reason) => {
    const { session, feed, transcribeAudio, transcript, finals } = liveSenseVoice();
    let release!: () => void;
    transcribeAudio.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(transcript);
        }),
    );
    await feed(makeSpeechTone(400));
    await feed(makeSilence(220));
    const signal = transcribeAudio.mock.calls[0]![0].signal;
    if (reason === "target") session.bindComputerSession("other");
    else if (reason === "language") session.setLanguage("zh");
    else await session.close();
    expect(signal?.aborted).toBe(true);
    release();
    await feed(makeSilence(360));
    expect(finals()).toEqual([]);
    await session.close();
  });

  it.each(["explicit", "noise", "long"])("avoids extra work for %s input", async (reason) => {
    const { session, feed, transcribeAudio, finals } = liveSenseVoice("left", reason === "explicit" ? 360 : undefined);
    for (let n = 0; n < (reason === "long" ? 11 : 1); n++) await feed(makeSpeechTone(400));
    await feed(reason === "noise" ? makeBroadbandNoise(260, 0.001) : makeSilence(260));
    expect(transcribeAudio).not.toHaveBeenCalled();
    await feed(makeSilence(100));
    expect(finals()).toEqual(["left"]);
    expect(transcribeAudio).toHaveBeenCalledOnce();
    await session.close();
  });

  it("drops a Live command with missing audio and recovers on the next phrase", async () => {
    const { session, feed, events, transcribeAudio, transcript, finals } = liveSenseVoice();
    await feed(makeSpeechTone(400));
    await feed(makeSilence(220));
    session.pushAudio(makeSpeechTone(2000));
    await feed(makeSilence(360));
    expect(session.getStats().droppedFrames).toBeGreaterThan(0);
    expect(events.filter((e) => e.type === "error")).toMatchObject([{ recoverable: true }]);
    expect(finals()).toEqual([]);
    transcribeAudio.mockResolvedValue({ ...transcript, text: "new" });
    await feed(makeSpeechTone(400));
    await feed(makeSilence(360));
    expect(finals()).toEqual(["new"]);
    await session.close();
  });

  it("lets the selected model finish while a separate preview is still pending", async () => {
    let release!: (text: string) => void;
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    const transcribeAudio = vi.fn<LocalVoiceManager["transcribeAudio"]>().mockResolvedValue({
      text: "new target",
      language: "en",
      engine: "sherpa_onnx",
      modelId: "sensevoice-small-int8",
      durationMs: 1,
    });
    const backend = new SlidingWindowOfflineSttBackend({
      transcriber: { transcribeAudio },
      livePreview: { push: async (_owner, c) => (c.final ? "" : pending), useFinal: false },
    });
    const draft = backend.acceptSamples(makeSpeechTone(320));
    backend.prioritizeFinal();
    expect(await draft).toBeNull();
    expect(await backend.finalize()).toMatchObject({ text: "new target", isFinal: true });
    release("old target");
    backend.dispose();
  });

  it("advances online lookahead during silence and waits when the connective really is unfinished", async () => {
    for (const complete of [true, false]) {
      const events: StreamingVoiceEvent[] = [];
      const recognizer = new SlidingWindowOfflineSttBackend({
        transcriber: { transcribeAudio: vi.fn() },
        livePreview: {
          useFinal: true,
          push: async (_owner, chunk) => (complete && chunk.index > 0 ? "use the button" : "use the"),
        },
      });
      const session = new StreamingSttSession({
        computerSessionId: "live",
        recognizer,
        onEvent: (e) => events.push(e),
      });
      session.pushAudio(makeSpeechTone(200));
      await session.drain();
      session.pushAudio(makeSilence(180));
      await session.drain();
      session.pushAudio(makeSilence(220));
      await session.drain();
      expect(events.filter((e) => e.type === "final")).toHaveLength(complete ? 1 : 0);
      await session.close();
    }
  });

  it.each(["correction", "segment", "reset", "empty"])(
    "never sends a late Live phrase as a separate action (%s)",
    async (scenario) => {
      const events: StreamingVoiceEvent[] = [];
      let release!: () => void;
      const first = new Promise<void>((resolve) => {
        release = resolve;
      });
      let calls = 0;
      const recognizer = new SlidingWindowOfflineSttBackend({
        transcriber: {
          transcribeAudio: async () => {
            if (++calls === 1) await first;
            return {
              text: calls === 1 ? "use the left one" : scenario === "empty" ? "" : "actually the right one",
              engine: "sherpa_onnx",
              modelId: "sensevoice-small-int8",
              language: "en",
              durationMs: 1,
            };
          },
        },
      });
      const session = new StreamingSttSession({
        computerSessionId: "live",
        recognizer,
        maxUtteranceMs: 1000,
        onEvent: (e) => events.push(e),
      });
      if (scenario === "segment") session.pushAudio(makeSpeechTone(1020));
      else {
        session.pushAudio(makeSpeechTone(200));
        session.pushAudio(makeSilence(600));
      }
      await vi.waitFor(() => expect(calls).toBe(1));
      session.pushAudio(makeSpeechTone(180));
      release();
      await session.drain();
      expect(session.getStats().finalCount).toBe(0);
      if (scenario === "reset") {
        session.bindComputerSession("new");
        session.pushAudio(makeSpeechTone(180));
      }
      session.pushAudio(makeSilence(600));
      await session.drain();
      expect(events.filter((event) => event.type === "final").map((event) => event.text)).toEqual(
        scenario === "empty"
          ? []
          : [scenario === "reset" ? "actually the right one" : "use the left one\nactually the right one"],
      );
      await session.close();
    },
  );

  it.each(["end", "flush", "resume"])("keeps one Live command at a long speech boundary (%s)", async (scenario) => {
    const events: StreamingVoiceEvent[] = [];
    const lengths: number[] = [];
    const recognizer = new SlidingWindowOfflineSttBackend({
      transcriber: {
        transcribeAudio: async ({ bytes }) => {
          lengths.push((bytes.byteLength - 44) / 32);
          return {
            text: lengths.length === 1 ? "first" : "second",
            engine: "sherpa_onnx",
            modelId: "sensevoice-small-int8",
            language: "en",
            durationMs: 1,
          };
        },
      },
    });
    const session = new StreamingSttSession({
      computerSessionId: "live",
      recognizer,
      maxUtteranceMs: 1000,
      onEvent: (e) => events.push(e),
    });
    session.pushAudio(makeSpeechTone(scenario === "resume" ? 800 : 1000));
    session.pushAudio(makeSilence(120));
    if (scenario === "resume") session.pushAudio(makeSpeechTone(240));
    if (scenario === "flush") await session.flush();
    else session.pushAudio(makeSilence(600));
    await session.drain();
    expect(events.filter((e) => e.type === "final").map((e) => e.text)).toEqual([
      scenario === "resume" ? "first\nsecond" : "first",
    ]);
    if (scenario === "resume") expect(lengths[0]).toBe(920);
    else expect(lengths).toHaveLength(1);
    await session.close();
  });

  it.each(["expired", "empty", "separate final"])(
    "retains all audio for the selected recognizer (%s)",
    async (reason) => {
      const push = vi.fn<LocalVoiceManager["previewDictation"]>(async (_owner, chunk) => {
        if (chunk.final && reason === "expired") throw Error("expired");
        if (chunk.final && reason === "empty") return "";
        return "draft";
      });
      const transcribeAudio = vi.fn<LocalVoiceManager["transcribeAudio"]>().mockResolvedValue({
        text: "confirmed",
        engine: "sherpa_onnx",
        language: "zh",
        durationMs: 1,
        modelId: "sensevoice-small-int8",
      });
      const backend = new SlidingWindowOfflineSttBackend({
        transcriber: { transcribeAudio },
        livePreview: { push, useFinal: reason !== "separate final" },
      });
      const audio = makeSpeechTone(320);
      await backend.acceptSamples(audio.subarray(0, 2560));
      await backend.acceptSamples(audio.subarray(2560));
      expect(await backend.finalize()).toMatchObject({ text: "confirmed", isFinal: true });
      expect(transcribeAudio).toHaveBeenCalledOnce();
      expect(Buffer.from(transcribeAudio.mock.calls[0]![0].bytes).subarray(44)).toEqual(int16ToPcm16Bytes(audio));
      backend.dispose();
    },
  );

  it.each(["reset", "language", "target"])("drops pending speech and finalization after %s changes", async (action) => {
    const recognizer = createFakeStreamingRecognizer();
    const events: StreamingVoiceEvent[] = [];
    const session = new StreamingSttSession({ recognizer, computerSessionId: "a", onEvent: (e) => events.push(e) });
    session.pushAudio(makeSpeechTone(400));
    session.pushAudio(makeSilence(1000));
    if (action === "reset") session.reset();
    if (action === "language") session.setLanguage("ja");
    if (action === "target") session.bindComputerSession("b");
    await session.drain();
    expect(recognizer.acceptedSamples).toBe(0);
    expect(recognizer.finalizeCalls).toBe(0);
    session.pushAudio(makeSpeechTone(300));
    session.pushAudio(makeSilence(1000));
    await session.drain();
    expect(events.filter((e) => e.type === "final")).toHaveLength(1);
    await session.close();
  });

  it("uses the managed stream only with Live, a compatible language and preview consent", async () => {
    const voice = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir: makeModelsDir(),
      autoInstallRuntime: false,
      getEnv: () => ({}),
      loadOnlineAddonFn: async () => null,
    });
    const config = { ...voice.getConfig(), livePreview: true, activeModelId: "x-asr-160ms" as const };
    vi.spyOn(voice, "getConfig").mockReturnValue(config);
    const warm = vi.spyOn(voice, "prepareLivePreview").mockReturnValue(true);
    vi.spyOn(voice, "getStreamingReadiness").mockReturnValue({
      ...voice.getStreamingReadiness(),
      offlineFallbackReady: true,
    });
    const push = vi
      .spyOn(voice, "previewDictation")
      .mockImplementation(async (_o, c) => (c.final ? "finished" : "preview"));
    const coord = new StreamingVoiceCoordinator({ voice });
    try {
      const events: StreamingVoiceEvent[] = [];
      const live = await coord.createSession({
        computerSessionId: "one",
        language: "zh",
        onEvent: (e) => events.push(e),
      });
      expect(live.recognizerMode).toBe("sherpa_online");
      live.pushAudio(makeSpeechTone(400));
      await live.drain();
      live.pushAudio(makeSilence(1000));
      await live.drain();
      expect(events.filter((e) => e.type === "final")).toMatchObject([{ text: "finished" }]);
      expect(push).toHaveBeenCalled();
      push.mockClear();
      live.bindComputerSession(undefined);
      expect(live.recognizerMode).toBe("offline_fallback");
      live.bindComputerSession("one");
      expect(live.recognizerMode).toBe("sherpa_online");
      live.setLanguage("ja");
      const selected = vi.spyOn(voice, "transcribeAudio").mockResolvedValue({
        text: "こんにちは",
        language: "ja",
        engine: "sherpa_onnx",
        durationMs: 1,
        modelId: "sensevoice-small-int8",
      });
      live.pushAudio(makeSpeechTone(400));
      live.pushAudio(makeSilence(1000));
      await live.drain();
      expect(selected).toHaveBeenCalledWith(expect.objectContaining({ language: "ja" }));
      expect(push).not.toHaveBeenCalled();
      expect((await coord.createSession()).recognizerMode).toBe("offline_fallback");
      expect((await coord.createSession({ computerSessionId: "two", language: "ja" })).recognizerMode).toBe(
        "offline_fallback",
      );
      expect((await coord.createSession({ computerSessionId: "three", sampleRate: 8000 })).recognizerMode).toBe(
        "offline_fallback",
      );
      config.livePreview = false;
      expect((await coord.createSession({ computerSessionId: "off" })).recognizerMode).toBe("offline_fallback");
      expect(warm).toHaveBeenCalledOnce();
    } finally {
      await coord.close();
      await voice.close();
    }
  });

  it("falls back cleanly to sliding-window offline SttManager when online model is not downloaded, and runs VAD-only when no models exist", async () => {
    const modelsDir = makeModelsDir();

    // Case A: Zero models downloaded -> clean status reporting + VAD-only without crashing
    const emptyManager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      autoInstallRuntime: false,
      getEnv: () => ({}),
      loadOnlineAddonFn: async () => null,
    });

    const emptyStatus = emptyManager.getStatus();
    expect(emptyStatus.streamingSupported).toBe(true);
    expect(emptyStatus.onlineModelReady).toBe(false);
    expect(emptyStatus.offlineFallbackReady).toBe(false);
    expect(emptyStatus.vadMode).toBe("adaptive_energy");

    const emptyCoord = new StreamingVoiceCoordinator({ voice: emptyManager });
    const emptyEvents: StreamingVoiceEvent[] = [];
    const vadOnlySession = await emptyCoord.createSession({
      computerSessionId: "comp-nomodel",
      onEvent: (e) => emptyEvents.push(e),
    });
    expect(vadOnlySession.recognizerMode).toBe("vad_only");
    expect(vadOnlySession.vadMode).toBe("adaptive_energy");

    vadOnlySession.pushAudio(makeSpeechTone(100), 0);
    vadOnlySession.pushAudio(makeSilence(600), 100);
    await vadOnlySession.drain();

    // Barge-in & speech_end still worked cleanly; recoverable error explains missing model once
    expect(emptyEvents.some((e) => e.type === "barge_in" && e.computerSessionId === "comp-nomodel")).toBe(true);
    expect(emptyEvents.some((e) => e.type === "speech_end")).toBe(true);
    expect(
      emptyEvents.filter((e) => e.type === "error" && e.code === "stt_model_not_installed" && e.recoverable),
    ).toHaveLength(1);
    await emptyCoord.close();
    await emptyManager.close();

    // Case B: Offline SenseVoice model installed (no online model) -> sliding-window fallback
    const svDir = join(modelsDir, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09");
    mkdirSync(svDir, { recursive: true });
    writeFileSync(join(svDir, "model.int8.onnx"), Buffer.from("onnx"));
    writeFileSync(join(svDir, "tokens.txt"), "a\n");
    const fakeBin = join(modelsDir, "fake-sherpa-offline");
    writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 });

    let transcribeCalls = 0;
    const offlineManager = new LocalVoiceManager({
      repo: createFakeRepo(),
      modelsDir,
      autoInstallRuntime: false,
      getEnv: () => ({ RAMULUS_SHERPA_ONNX_BIN: fakeBin }),
      loadOnlineAddonFn: async () => null,
      execFileFn: async () => {
        transcribeCalls += 1;
        return {
          stdout:
            transcribeCalls === 1
              ? '{"lang":"<|en|>","text":"<|en|>click save"}'
              : '{"lang":"<|en|>","text":"<|en|>click save now"}',
          stderr: "",
        };
      },
    });

    const fallbackStatus = offlineManager.getStatus();
    expect(fallbackStatus.onlineModelReady).toBe(false);
    expect(fallbackStatus.offlineFallbackReady).toBe(true);
    expect(fallbackStatus.vadMode).toBe("adaptive_energy");

    let clock = 10_000;
    const fallbackCoord = new StreamingVoiceCoordinator({
      voice: offlineManager,
      offlineFallbackOptions: { interimIntervalMs: 100, minInterimAudioMs: 120 },
      now: () => clock,
    });

    const fbEvents: StreamingVoiceEvent[] = [];
    const fbSession = await fallbackCoord.createSession({ onEvent: (e) => fbEvents.push(e) });
    expect(fbSession.recognizerMode).toBe("offline_fallback");

    // Push 200 ms speech -> triggers interim offline transcription
    fbSession.pushAudio(makeSpeechTone(200), clock);
    clock += 200;
    await fbSession.drain();

    // Push trailing silence -> triggers final offline transcription
    fbSession.pushAudio(makeSilence(600), clock);
    clock += 600;
    await fbSession.drain();

    expect(fbEvents.some((e) => e.type === "interim" && e.text === "click save" && e.mode === "offline_fallback")).toBe(
      true,
    );
    expect(
      fbEvents.some((e) => e.type === "final" && e.text === "click save now" && e.mode === "offline_fallback"),
    ).toBe(true);

    await fallbackCoord.close();
    await offlineManager.close();
  });

  it("enforces strict buffer bounds and clean teardown on long streams (no memory leaks)", async () => {
    const fakeTranscriber = {
      transcribeAudio: vi.fn(async () => ({
        text: "segmented chunk",
        language: "en",
        durationMs: 2,
        engine: "sherpa_onnx" as const,
        modelId: "sensevoice-small-int8" as const,
      })),
    };

    // Directly verify SlidingWindowOfflineSttBackend caps bufferedBytes strictly to maxUtteranceMs
    const sliding = new SlidingWindowOfflineSttBackend({
      transcriber: fakeTranscriber,
      sampleRate: 16_000,
      maxUtteranceMs: 2_000, // 2s = 64,000 bytes cap
      interimWindowMs: 1_000,
      interimIntervalMs: 60_000, // avoid interim calls during tight loop
    });
    for (let i = 0; i < 30; i++) {
      await sliding.acceptSamples(makeSpeechTone(500)); // 15 seconds total pushed
    }
    expect(sliding.bufferedBytes).toBeLessThanOrEqual(16_000 * 2 * 2);
    sliding.dispose();
    expect(sliding.bufferedBytes).toBe(0);

    // Verify StreamingSttSession keeps pre-roll bounded across 60 s silence and auto-segments long speech
    const recognizer = createFakeStreamingRecognizer({ interims: [], finalText: "segment" });
    const events: StreamingVoiceEvent[] = [];
    const session = new StreamingSttSession({
      sessionId: "vs-long",
      recognizer,
      maxPreRollMs: 100, // 100 ms = 3,200 bytes max
      maxUtteranceMs: 1_000, // auto-segment every 1 second of continuous speech
      onEvent: (e) => events.push(e),
    });

    // 60 seconds of silence in 1-second chunks
    for (let s = 0; s < 60; s++) {
      session.pushAudio(makeSilence(1_000), s * 1_000);
    }
    const statsAfterSilence = session.getStats();
    expect(statsAfterSilence.framesProcessed).toBe(3_000);
    expect(statsAfterSilence.preRollBytes).toBeLessThanOrEqual(3_200);

    // 3.5 seconds of continuous speech without pause -> auto-segments >= 3 times
    for (let i = 0; i < 7; i++) {
      session.pushAudio(makeSpeechTone(500), 60_000 + i * 500);
    }
    await session.drain();
    const finals = events.filter((e) => e.type === "final");
    expect(finals.length).toBeGreaterThanOrEqual(3);

    await session.close();
    const closedStats = session.getStats();
    expect(closedStats.closed).toBe(true);
    expect(closedStats.preRollBytes).toBe(0);
    expect(closedStats.queuedFrames).toBe(0);
    expect(recognizer.disposed).toBe(true);

    // Pushing after close is a safe no-op
    expect(session.pushAudio(makeSpeechTone(40))).toEqual([]);
  });

  it("mounts createStreamingVoiceWsHandler on /api/voice/stream supporting binary PCM16, base64 JSON, barge-in, and teardown", async () => {
    const bargeIns: StreamingBargeInEvent[] = [];
    const coordinator = new StreamingVoiceCoordinator({
      onBargeIn: (evt) => {
        bargeIns.push(evt);
      },
      createRecognizer: () =>
        createFakeStreamingRecognizer({
          interims: ["pause"],
          finalText: "pause the run",
          language: "en",
        }),
    });

    const wsHandler = createStreamingVoiceWsHandler({
      coordinator,
      pingIntervalMs: 0,
    });
    expect(wsHandler.path).toBe(VOICE_STREAM_WS_PATH);

    const server = createServer();
    servers.push(server);
    let unhandledPaths = 0;
    server.on("upgrade", (req, socket, head) => {
      if (!wsHandler.handleUpgrade(req, socket, head)) {
        unhandledPaths += 1;
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    // 1. Non-matching path falls through cleanly
    const wrongWs = new WebSocket(`ws://127.0.0.1:${port}/api/other/stream`);
    await new Promise<void>((resolve) => wrongWs.once("error", () => resolve()));
    expect(unhandledPaths).toBe(1);

    // 2. Matching /api/voice/stream connects and streams events
    const received: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/voice/stream?computerSessionId=comp-ws-7&language=en`);
    ws.on("message", (raw) => {
      received.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    // Wait for initial `ready` frame
    await vi.waitFor(() => {
      expect(received.some((m) => m.type === "ready")).toBe(true);
    });
    const ready = received.find((m) => m.type === "ready")!;
    expect(ready.computerSessionId).toBe("comp-ws-7");
    expect((ready.readiness as Record<string, unknown>).streamingSupported).toBe(true);
    expect(wsHandler.activeConnectionCount).toBe(1);

    // Send raw binary PCM16 speech (60 ms) + base64 JSON speech (40 ms) + flush + ping
    ws.send(int16ToPcm16Bytes(makeSpeechTone(60)));
    ws.send(
      JSON.stringify({
        type: "audio",
        pcm16Base64: int16ToPcm16Bytes(makeSpeechTone(40)).toString("base64"),
      }),
    );
    ws.send(JSON.stringify({ type: "flush" }));
    ws.send(JSON.stringify({ type: "ping", tsMs: 12345 }));

    await vi.waitFor(() => {
      expect(received.some((m) => m.type === "final")).toBe(true);
      expect(received.some((m) => m.type === "pong")).toBe(true);
    });

    expect(received.some((m) => m.type === "speech_start")).toBe(true);
    expect(received.some((m) => m.type === "barge_in" && m.computerSessionId === "comp-ws-7")).toBe(true);
    expect(received.some((m) => m.type === "interim" && m.text === "pause")).toBe(true);
    expect(received.some((m) => m.type === "final" && m.text === "pause the run")).toBe(true);
    expect(received.some((m) => m.type === "pong" && m.tsMs === 12345)).toBe(true);
    expect(bargeIns).toHaveLength(1);

    // Clean disconnect releases connection & session
    ws.close();
    await vi.waitFor(() => {
      expect(wsHandler.activeConnectionCount).toBe(0);
      expect(coordinator.listSessions()).toHaveLength(0);
    });

    await wsHandler.close();
    await coordinator.close();
  });

  it("SherpaOnlineRecognizerBackend handles endpointing and streaming Paraformer configs", () => {
    const configs: Array<Record<string, unknown>> = [];
    let resets = 0;

    class FakeParaformerRecognizer implements SherpaOnlineRecognizerLike {
      constructor(cfg: Record<string, unknown>) {
        configs.push(cfg);
      }
      createStream(): SherpaOnlineStreamLike {
        return {
          acceptWaveform() {},
          inputFinished() {},
          free() {},
        };
      }
      isReady(): boolean {
        return false;
      }
      decode(): void {}
      getResult(): { text: string } {
        return { text: "hello world" };
      }
      isEndpoint(): boolean {
        return true;
      }
      reset(): void {
        resets += 1;
      }
    }

    const backend = new SherpaOnlineRecognizerBackend({
      model: {
        kind: "paraformer",
        dir: "/tmp/paraformer",
        modelId: "streaming-paraformer",
        encoder: "/tmp/paraformer/encoder.int8.onnx",
        decoder: "/tmp/paraformer/decoder.int8.onnx",
        joiner: null,
        tokens: "/tmp/paraformer/tokens.txt",
      },
      OnlineRecognizer: FakeParaformerRecognizer,
    });

    expect((configs[0]!.modelConfig as Record<string, unknown>).paraformer).toEqual({
      encoder: "/tmp/paraformer/encoder.int8.onnx",
      decoder: "/tmp/paraformer/decoder.int8.onnx",
    });

    const res = backend.acceptSamples(makeSpeechTone(40), 16_000);
    expect(res).toEqual({ text: "hello world", isFinal: true });
    expect(resets).toBe(1);

    backend.dispose();
  });

  it("enforces WS authorize callback, supports dynamic config binding, invalid JSON recovery, and reset()", async () => {
    const coordinator = new StreamingVoiceCoordinator({
      createRecognizer: () =>
        createFakeStreamingRecognizer({
          interims: ["hello"],
          finalText: "hello computer",
        }),
    });
    const wsHandler = createStreamingVoiceWsHandler({
      coordinator,
      pingIntervalMs: 0,
      authorize: ({ url }) =>
        url.searchParams.get("token") === "valid"
          ? { ok: true, computerSessionId: "comp-auth-1" }
          : { ok: false, status: 401, message: "Unauthorized" },
    });

    const server = createServer();
    servers.push(server);
    server.on("upgrade", (req, socket, head) => {
      wsHandler.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    // Unauthorized request rejected with 401
    const deniedWs = new WebSocket(`ws://127.0.0.1:${port}/api/voice/stream?token=bad`);
    const statusCode = await new Promise<number>((resolve) => {
      deniedWs.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      deniedWs.once("error", () => resolve(0));
    });
    expect(statusCode).toBe(401);

    // Authorized request succeeds, recovers from malformed JSON, supports dynamic rebind + reset
    const received: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/voice/stream?token=valid`);
    ws.on("message", (raw) => {
      received.push(JSON.parse(raw.toString("utf8")) as Record<string, unknown>);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    await vi.waitFor(() => {
      expect(received.some((m) => m.type === "ready" && m.computerSessionId === "comp-auth-1")).toBe(true);
    });

    ws.send("{not-valid-json");
    ws.send(JSON.stringify({ type: "config", computerSessionId: "comp-auth-2", language: "zh" }));
    ws.send(int16ToPcm16Bytes(makeSpeechTone(60)));
    ws.send(JSON.stringify({ type: "reset" }));

    await vi.waitFor(() => {
      expect(received.some((m) => m.type === "error" && m.code === "invalid_json" && m.recoverable === true)).toBe(
        true,
      );
      expect(received.some((m) => m.type === "configured" && m.computerSessionId === "comp-auth-2")).toBe(true);
      expect(received.some((m) => m.type === "barge_in" && m.computerSessionId === "comp-auth-2")).toBe(true);
    });
    expect(received.some((m) => m.type === "final")).toBe(false);

    ws.close();
    await vi.waitFor(() => {
      expect(wsHandler.activeConnectionCount).toBe(0);
    });
    await wsHandler.close();
    await coordinator.close();
  });
});
