// Shared multi-engine Read-Aloud coordinator for Thread replies and Voice Settings preview:
// 1. Offline TTS on the Host via Sherpa-ONNX (Kokoro by default) or Qwen on Apple Silicon
// 2. Optional Edge Neural TTS via the Host
// 3. Language-aware System TTS (`window.speechSynthesis`) with novelty-voice filtering & chunked playback
import type { HostClient } from "@ramulus/client";
import {
  hasKokoroPair,
  KOKORO_TTS_MODEL_ID,
  QWEN_TTS_MODEL_ID,
  usesKokoroDefaults,
  VoiceConfig,
  type VoiceSynthesizeRequest,
} from "@ramulus/core";
import { useSyncExternalStore } from "react";
import { playQwenStream } from "./qwen-playback.ts";
import { stripMarkdownForSpeech } from "./rich-copy.ts";
import { peekVoiceStatus, readVoiceStatus } from "./voice-status.ts";

export interface ActiveSpeechState {
  id: string | null;
  loading: boolean;
}

type VoiceClientSlice = Pick<
  HostClient,
  "getVoiceStatus" | "synthesizeVoiceSpeech" | "streamQwenSpeech" | "getRouteKind"
>;

const VOICE_CONFIG_TTL_MS = 15_000;

let speechSnapshot: ActiveSpeechState = { id: null, loading: false };
let speechSessionSeq = 0;
let activeAbortController: AbortController | null = null;
let activeAudioEl: HTMLAudioElement | null = null;
let activeAudioUrl: string | null = null;
const speechListeners = new Set<() => void>();

const voiceConfigCache = new WeakMap<object, { config: VoiceConfig; fetchedAt: number }>();
const pendingVoiceConfigs = new WeakMap<object, Promise<void>>();
const voiceConfigListeners = new Set<() => void>();

/** Robotic 1990s Eloquence & novelty macOS voices that should never be chosen automatically. */
const NOVELTY_VOICE_NAMES = new Set([
  "albert",
  "bad news",
  "bahh",
  "bells",
  "boing",
  "bubbles",
  "cellos",
  "eddy",
  "flo",
  "fred",
  "good news",
  "grandma",
  "grandpa",
  "jester",
  "junior",
  "kathy",
  "organ",
  "ralph",
  "reed",
  "rocko",
  "sandy",
  "shelley",
  "superstar",
  "trinoids",
  "whisper",
  "wobble",
  "zarvox",
]);

function baseVoiceName(name: string): string {
  return name
    .replace(/\s*\(.*$/, "")
    .trim()
    .toLowerCase();
}

export function isNoveltySystemVoice(name: string): boolean {
  return NOVELTY_VOICE_NAMES.has(baseVoiceName(name));
}

/** Detects spoken language for mixed CJK/English text so Chinese replies never get read by an English voice. */
export function detectSpeechLang(text: string): "zh-CN" | "ja-JP" | "ko-KR" | "en-US" {
  const kana = (text.match(/[\u3040-\u30ff]/g) ?? []).length;
  if (kana >= 3) return "ja-JP";
  const hangul = (text.match(/[\uac00-\ud7af]/g) ?? []).length;
  if (hangul >= 3) return "ko-KR";
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  if (cjk >= 4 || (cjk > 0 && cjk * 4 >= latin)) return "zh-CN";
  return "en-US";
}

function scoreSystemVoice(voice: SpeechSynthesisVoice, targetLang: string): number {
  const vLang = (voice.lang || "").replace(/_/g, "-").toLowerCase();
  const tLang = targetLang.replace(/_/g, "-").toLowerCase();
  const tBase = tLang.split("-")[0] ?? tLang;
  const vBase = vLang.split("-")[0] ?? vLang;

  if (vBase !== tBase) return -1_000;

  let score = vLang === tLang ? 40 : 20;
  const nameLower = (voice.name || "").toLowerCase();

  if (isNoveltySystemVoice(voice.name)) {
    score -= 200;
  }
  if (/premium|siri|neural|natural/.test(nameLower)) score += 100;
  else if (/enhanced/.test(nameLower)) score += 70;
  else if (/tingting|meijia|sinji|xiaoxiao|yunxi|samantha|daniel|kyoko|yuna|google/.test(nameLower)) score += 35;

  if (voice.localService) score += 5;
  return score;
}

/** Picks the best installed system voice matching the spoken text's language while avoiding robotic novelty voices. */
export function pickBestSystemVoice(
  voices: readonly SpeechSynthesisVoice[],
  targetLang: string,
  preferredName?: string | null,
): SpeechSynthesisVoice | null {
  if (!voices.length) return null;
  if (preferredName) {
    const exact = voices.find((v) => v.name === preferredName);
    if (exact) return exact;
  }
  let best: SpeechSynthesisVoice | null = null;
  let bestScore = -999;
  for (const voice of voices) {
    const score = scoreSystemVoice(voice, targetLang);
    if (score > bestScore) {
      bestScore = score;
      best = voice;
    }
  }
  return best;
}

/** Splits cleaned speech prose into natural sentence chunks for fast time-to-first-audio and reliable Chromium TTS. */
export function splitSpeechChunks(plain: string, maxChars = 320, openingChars = maxChars): string[] {
  const trimmed = plain.trim();
  if (!trimmed) return [];
  let limit = Math.min(maxChars, openingChars);

  const chunks: string[] = [];
  let rest = trimmed;
  while (rest.length > limit) {
    const slice = rest.slice(0, limit);
    let cut = -1;
    for (const sep of ["。", "！", "？", ". ", "! ", "? ", "；", "; ", "，", ", ", " "]) {
      const idx = slice.lastIndexOf(sep);
      if (idx >= Math.floor(limit * 0.35)) {
        cut = idx + sep.length;
        break;
      }
    }
    if (cut <= 0) {
      cut = limit;
      // Let a short first clip finish an identifier instead of reading two broken names.
      if (limit < maxChars && /[a-z0-9]/i.test(rest[cut - 1] ?? "")) {
        while (cut < maxChars && /[a-z0-9._+#-]/i.test(rest[cut] ?? "")) cut++;
      }
    }
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1] ?? "")) cut++;
    const part = rest.slice(0, cut).trim();
    if (part) chunks.push(part);
    rest = rest.slice(cut).trim();
    // Grow gradually so synthesis of the next paragraph can keep up with a short first clip.
    limit = Math.min(maxChars, limit * 2);
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** Switch packs between complete sentences, keeping inline English terms in Chinese prose. */
export function splitKokoroSpeech(plain: string, maxChars: number, opening: number): string[] {
  if (!/\p{Script=Han}/u.test(plain) || !/[a-z]/i.test(plain) || typeof Intl.Segmenter !== "function")
    return splitSpeechChunks(plain, maxChars, opening);
  const runs: string[] = [];
  let lastChinese: boolean | undefined;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(plain)) {
    const chinese = /\p{Script=Han}/u.test(segment);
    if (chinese === lastChinese) runs[runs.length - 1] += segment;
    else runs.push(segment);
    lastChinese = chinese;
  }
  return runs.flatMap((run, i) => splitSpeechChunks(run, maxChars, i === 0 ? opening : maxChars));
}

function setSpeechState(next: ActiveSpeechState): void {
  if (speechSnapshot.id === next.id && speechSnapshot.loading === next.loading) return;
  speechSnapshot = next;
  for (const listener of speechListeners) listener();
}

function subscribeSpeechState(listener: () => void): () => void {
  speechListeners.add(listener);
  return () => {
    speechListeners.delete(listener);
  };
}

const IDLE_SPEECH_STATE: ActiveSpeechState = { id: null, loading: false };
const getSpeechSnapshot = () => speechSnapshot;
const getIdleSpeechSnapshot = () => IDLE_SPEECH_STATE;

export function useActiveSpeechState(): ActiveSpeechState {
  return useSyncExternalStore(subscribeSpeechState, getSpeechSnapshot, getIdleSpeechSnapshot);
}

/** Per-entry speech state subscription: toggling Read Aloud only re-renders the affected entry. */
export function useEntrySpeechPhase(entryId: string): "idle" | "loading" | "speaking" {
  const getPhase = () => {
    if (speechSnapshot.id !== entryId) return "idle";
    return speechSnapshot.loading ? "loading" : "speaking";
  };
  return useSyncExternalStore(subscribeSpeechState, getPhase, () => "idle");
}

function subscribeVoiceConfig(listener: () => void): () => void {
  voiceConfigListeners.add(listener);
  return () => {
    voiceConfigListeners.delete(listener);
  };
}

function emitVoiceConfigChanged(): void {
  for (const listener of voiceConfigListeners) listener();
}

function getCachedVoiceConfig(client: object | null | undefined): VoiceConfig | null {
  if (!client) return null;
  return voiceConfigCache.get(client)?.config ?? null;
}

export function notifyVoiceConfigUpdated(client: object | null | undefined, config: VoiceConfig): void {
  if (!client) return;
  voiceConfigCache.set(client, { config, fetchedAt: Date.now() });
  emitVoiceConfigChanged();
}

export function primeVoiceConfig(client: VoiceClientSlice | null | undefined): Promise<void> | undefined {
  if (!client || typeof client.getVoiceStatus !== "function") return;
  const cached = voiceConfigCache.get(client);
  if (cached && Date.now() - cached.fetchedAt < VOICE_CONFIG_TTL_MS) return;
  const pending = pendingVoiceConfigs.get(client);
  if (pending) return pending;
  const read = readVoiceStatus(client, VOICE_CONFIG_TTL_MS)
    .then((entry) => {
      if (
        entry?.status.config &&
        voiceConfigCache.get(client) === cached &&
        (!cached || entry.fetchedAt > cached.fetchedAt)
      ) {
        voiceConfigCache.set(client, { config: entry.status.config, fetchedAt: entry.fetchedAt });
        emitVoiceConfigChanged();
      }
    })
    .catch(() => {})
    .finally(() => pendingVoiceConfigs.delete(client));
  pendingVoiceConfigs.set(client, read);
  return read;
}

export function useVoiceTtsEnabled(client: VoiceClientSlice | null | undefined): boolean {
  return useSyncExternalStore(
    subscribeVoiceConfig,
    () => getCachedVoiceConfig(client)?.ttsEnabled ?? true,
    () => true,
  );
}

function teardownAudioElement(): void {
  const el = activeAudioEl;
  activeAudioEl = null;
  if (el) {
    try {
      el.onended = null;
      el.onerror = null;
      el.pause();
      el.removeAttribute("src");
    } catch {
      // ignore
    }
  }
  const url = activeAudioUrl;
  activeAudioUrl = null;
  if (url && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
}

export function stopSpeechIfActive(entryId?: string): void {
  if (entryId !== undefined && speechSnapshot.id !== entryId) return;
  speechSessionSeq += 1;
  if (activeAbortController) {
    try {
      activeAbortController.abort();
    } catch {
      // ignore
    }
    activeAbortController = null;
  }
  teardownAudioElement();
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
  }
  setSpeechState({ id: null, loading: false });
}

function playBlobAudio(blob: Blob, sessionSeq: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted || speechSessionSeq !== sessionSeq) {
      resolve();
      return;
    }
    if (typeof Audio === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
      reject(new Error("Audio playback is unavailable in this environment"));
      return;
    }
    teardownAudioElement();
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    activeAudioEl = audio;
    activeAudioUrl = url;

    const finish = (err?: Error) => {
      signal.removeEventListener("abort", onAbort);
      if (activeAudioEl === audio) teardownAudioElement();
      else {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore
        }
      }
      if (err) reject(err);
      else resolve();
    };

    const onAbort = () => finish();
    signal.addEventListener("abort", onAbort, { once: true });
    audio.onended = () => finish();
    audio.onerror = () => finish(new Error("Audio playback failed"));

    const playResult = audio.play();
    if (playResult && typeof playResult.catch === "function") {
      playResult.catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
    }
  });
}

function speakWithSystemSpeech(
  entryId: string,
  chunks: readonly string[],
  config: VoiceConfig | null,
  sessionSeq: number,
  onUnsupported: () => void,
  onFallback?: () => void,
): void {
  if (
    typeof window === "undefined" ||
    !("speechSynthesis" in window) ||
    typeof SpeechSynthesisUtterance === "undefined"
  ) {
    if (speechSessionSeq === sessionSeq) setSpeechState({ id: null, loading: false });
    onUnsupported();
    return;
  }
  const synth = window.speechSynthesis;
  const rate = Math.min(1.75, Math.max(0.75, config?.ttsRate ?? 1.0));
  const allVoices = typeof synth.getVoices === "function" ? synth.getVoices() : [];
  // A browser can offer network-backed voices. An offline selection must stay on device.
  const localOnly = config?.ttsProvider === "local_neural";
  const voices = localOnly ? allVoices.filter((voice) => voice.localService) : allVoices;

  const speakIndex = (idx: number) => {
    if (speechSessionSeq !== sessionSeq) return;
    const chunk = chunks[idx];
    if (!chunk) {
      setSpeechState({ id: null, loading: false });
      return;
    }
    try {
      const utter = new SpeechSynthesisUtterance(chunk);
      const targetLang = detectSpeechLang(chunk);
      utter.lang = targetLang;
      utter.rate = rate;
      const chosen = pickBestSystemVoice(voices, targetLang, config?.ttsVoice);
      if (localOnly && !chosen) {
        setSpeechState({ id: null, loading: false });
        onUnsupported();
        return;
      }
      if (chosen) utter.voice = chosen;
      if (idx === 0) onFallback?.();
      utter.onend = () => {
        if (speechSessionSeq !== sessionSeq) return;
        speakIndex(idx + 1);
      };
      utter.onerror = () => {
        if (speechSessionSeq !== sessionSeq) return;
        setSpeechState({ id: null, loading: false });
      };
      setSpeechState({ id: entryId, loading: false });
      synth.speak(utter);
    } catch {
      if (speechSessionSeq === sessionSeq) setSpeechState({ id: null, loading: false });
      onUnsupported();
    }
  };

  try {
    synth.cancel();
  } catch {
    // ignore
  }
  speakIndex(0);
}

export interface SpeakEntryOptions {
  entryId: string;
  markdown: string;
  client?: VoiceClientSlice | null | undefined;
  configOverride?: Partial<VoiceConfig> | null | undefined;
  onUnsupported: () => void;
  onFallback?: () => void;
  onError?: (error: unknown) => void;
  voiceOverride?: string | null;
}

export async function speakEntryMarkdown(options: SpeakEntryOptions): Promise<void> {
  const { entryId, markdown, client, configOverride, onUnsupported, onFallback } = options;

  if (speechSnapshot.id === entryId) {
    stopSpeechIfActive(entryId);
    return;
  }

  const plain = stripMarkdownForSpeech(markdown);
  if (!plain) return;

  stopSpeechIfActive();
  const sessionSeq = ++speechSessionSeq;

  const pendingConfig = !configOverride && client?.synthesizeVoiceSpeech ? primeVoiceConfig(client) : undefined;
  if (pendingConfig) {
    setSpeechState({ id: entryId, loading: true });
    await pendingConfig;
    if (speechSessionSeq !== sessionSeq) return;
  }
  const cached = getCachedVoiceConfig(client);
  const effectiveConfig = configOverride ? { ...(cached ?? VoiceConfig.parse({})), ...configOverride } : cached;
  const provider = effectiveConfig?.ttsProvider ?? (client?.synthesizeVoiceSpeech ? "local_neural" : "system");

  const useQwen = provider === "local_neural" && effectiveConfig?.ttsLocalModelId === QWEN_TTS_MODEL_ID;
  const local = provider === "local_neural";
  const cjk = detectSpeechLang(plain) !== "en-US";
  const relay = client?.getRouteKind?.() === "relay";
  const maxChars = useQwen ? 80 : local && cjk ? 96 : 320;
  const opening = provider === "system" ? maxChars : relay && local ? (cjk ? 20 : 64) : cjk ? 32 : 96;
  const models = client && peekVoiceStatus(client, VOICE_CONFIG_TTL_MS)?.status.ttsModels;
  const usePair =
    local &&
    effectiveConfig &&
    usesKokoroDefaults(effectiveConfig) &&
    (!models || hasKokoroPair(models.filter((model) => model.installed)));
  let chunks = usePair ? splitKokoroSpeech(plain, maxChars, opening) : splitSpeechChunks(plain, maxChars, opening);
  if (useQwen && typeof Intl.Segmenter === "function") {
    const [opening] = new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(plain);
    if (opening && opening.segment.length <= (relay && cjk ? 20 : 48) && opening.segment.length < plain.length) {
      // Finish a short opening sentence while the listener starts hearing it.
      chunks = [opening.segment.trim(), ...splitSpeechChunks(plain.slice(opening.segment.length), 80)];
    }
  }

  // A fresh Host already tells us when the default pack is absent. Avoid a failed synthesis round trip.
  const missingKokoro =
    local &&
    effectiveConfig?.ttsLocalModelId === KOKORO_TTS_MODEL_ID &&
    models?.find((m) => m.id === KOKORO_TTS_MODEL_ID)?.installed === false;
  if (missingKokoro || provider === "system" || !client?.synthesizeVoiceSpeech) {
    speakWithSystemSpeech(
      entryId,
      chunks,
      effectiveConfig,
      sessionSeq,
      onUnsupported,
      missingKokoro ? onFallback : undefined,
    );
    return;
  }

  const ctrl = new AbortController();
  activeAbortController = ctrl;
  setSpeechState({ id: entryId, loading: true });

  const requestFor = (chunkText: string): VoiceSynthesizeRequest => ({
    text: chunkText,
    ...(effectiveConfig ? { provider, rate: effectiveConfig.ttsRate } : {}),
    ...(provider === "edge_neural" && effectiveConfig?.ttsEdgeVoice ? { voice: effectiveConfig.ttsEdgeVoice } : {}),
    ...(options.voiceOverride ? { voice: options.voiceOverride } : {}),
    ...(!usePair && provider === "local_neural" && effectiveConfig?.ttsLocalModelId
      ? { modelId: effectiveConfig.ttsLocalModelId, speakerId: effectiveConfig.ttsLocalSpeakerId }
      : {}),
  });
  const synthesizeSpeech = client.synthesizeVoiceSpeech.bind(client);
  const synthesizeChunk = (text: string) =>
    relay && local
      ? synthesizeSpeech(requestFor(text), ctrl.signal, { preferCompact: true })
      : synthesizeSpeech(requestFor(text), ctrl.signal);

  void (async () => {
    let nextPromise: ReturnType<typeof synthesizeChunk> | null = null;
    let played = 0;
    try {
      const streamQwenSpeech = client.streamQwenSpeech?.bind(client);
      // Over Relay, avoid streaming uncompressed 24kHz PCM (~48 KB/s); fall through to compressed audio synthesis.
      if (useQwen && !relay && streamQwenSpeech && typeof AudioContext !== "undefined") {
        await playQwenStream(
          chunks,
          (text) => streamQwenSpeech(requestFor(text), ctrl.signal),
          ctrl.signal,
          () => {
            if (sessionSeq === speechSessionSeq) setSpeechState({ id: entryId, loading: false });
          },
        );
      } else {
        for (const [i, chunk] of chunks.entries()) {
          if (ctrl.signal.aborted || speechSessionSeq !== sessionSeq) return;
          const currentPromise = nextPromise ?? synthesizeChunk(chunk);
          const audio = await currentPromise;
          if (ctrl.signal.aborted || speechSessionSeq !== sessionSeq) return;

          // Prefetch the next chunk while the current one plays for gapless reading.
          const nextChunk = chunks[i + 1];
          nextPromise = nextChunk === undefined ? null : synthesizeChunk(nextChunk);
          if (nextPromise) nextPromise.catch(() => {});

          setSpeechState({ id: entryId, loading: false });
          await playBlobAudio(audio.blob, sessionSeq, ctrl.signal);
          played++;
        }
      }
      if (speechSessionSeq === sessionSeq) {
        activeAbortController = null;
        setSpeechState({ id: null, loading: false });
      }
    } catch (error) {
      if (ctrl.signal.aborted || speechSessionSeq !== sessionSeq) return;
      activeAbortController = null;
      ctrl.abort();
      if (useQwen) {
        setSpeechState({ id: null, loading: false });
        options.onError?.(error);
        return;
      }
      // Graceful fallback to repaired language-aware system speechSynthesis.
      speakWithSystemSpeech(entryId, chunks.slice(played), effectiveConfig, sessionSeq, onUnsupported, onFallback);
    }
  })();
}
