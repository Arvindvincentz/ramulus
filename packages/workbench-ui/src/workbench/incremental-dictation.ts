import type { HostClient } from "@ramulus/client";
import type { VoiceTranscribeResult } from "@ramulus/core";
import { type PcmBlock, wavFromPcm } from "./audio-wav.ts";

const BYTES_PER_MS = 32; // mono 16 kHz PCM16
const PAUSE_MS = 560;
const PREVIEW_MS = 800;

export function appendText(previous: string, next: string) {
  if (!previous || !next) return previous || next;
  const separate = /[\p{Script=Latin}\d.!?]$/u.test(previous) && /^[\p{Script=Latin}\d]/u.test(next);
  return previous + (separate ? " " : "") + next;
}

/**
 * Stream speech segments through the selected authenticated SDK client. A preview is replaceable.
 * Only a pause seals the phrase. The recorder retains the full WAV for failure recovery.
 */
export function startIncrementalDictation(
  client: HostClient,
  language: string,
  modelId: string,
  preview: (text: string) => void,
) {
  const prepare = client.prepareVoiceDictation;
  const transcribe = client.transcribeVoiceAudio;
  if (!prepare || !transcribe) return null;
  const controller = new AbortController();
  const signal = controller.signal;
  let ready = false;
  let failed = false;
  let finishing = false;
  let flight: Promise<void> | undefined;
  let sealed: VoiceTranscribeResult | undefined;
  let blocks: PcmBlock[] = [];
  let bytes = 0;
  let lastVoice = 0;
  let voicedBytes = 0;
  let lastSent = 0;
  let boundary = 0;
  const finalOnly = modelId === "qwen3-asr-0.6b" || modelId === "fun-asr-nano";
  const interval = (modelId.startsWith("whisper") ? 2200 : PREVIEW_MS) * BYTES_PER_MS;

  const recognize = async (parts: PcmBlock[]) => {
    const result = await transcribe(
      {
        audioBlob: wavFromPcm(parts),
        mime: "audio/wav",
        fileName: "dictation.wav",
        ...(language !== "auto" ? { language } : {}),
      },
      signal,
    );
    if (result.modelId !== modelId) throw new Error("Dictation model changed");
    return { ...result, text: result.text.trim() };
  };

  function pump() {
    if (!ready || signal.aborted || finishing || failed || flight || !lastVoice) return;
    if (!boundary && finalOnly) return;
    if (!boundary && (bytes - lastSent < interval || lastVoice <= lastSent || voicedBytes < 400 * BYTES_PER_MS)) return;
    const count = boundary || blocks.length;
    const final = boundary !== 0;
    const parts = blocks.slice(0, count);
    // Bound speculative work on uninterrupted speech. Never truncate a final phrase.
    let size = bytes;
    let offset = 0;
    if (!final) {
      while (size > 8000 * BYTES_PER_MS && offset < count - 1) size -= parts[offset++]?.byteLength ?? 0;
    }
    lastSent = bytes;
    if (final) {
      const oldBytes = bytes;
      blocks = blocks.slice(count);
      bytes = blocks.reduce((sum, p) => sum + p.byteLength, 0);
      lastVoice = Math.max(0, lastVoice - (oldBytes - bytes));
      voicedBytes = lastVoice;
      boundary = lastSent = 0;
    }
    flight = recognize(parts.slice(offset))
      .then((result) => {
        if (signal.aborted) return;
        if (!result.text) {
          if (final) failed = true;
          return;
        }
        const text = appendText(sealed?.text ?? "", result.text);
        if (final) sealed = { ...result, text };
        if (!finishing) preview(text);
      })
      .catch(() => {
        failed = true;
      })
      .finally(() => {
        flight = undefined;
        pump();
      });
  }

  void prepare(signal)
    .then((ok) => {
      ready = ok;
      pump();
    })
    .catch(() => {
      failed = true;
    });

  return {
    append(pcm: PcmBlock, rms: number) {
      if (failed || finishing || signal.aborted) return;
      blocks.push(pcm);
      bytes += pcm.byteLength;
      if (rms >= 0.004) {
        lastVoice = bytes;
        voicedBytes += pcm.byteLength;
      }
      if (lastVoice && !boundary && bytes - lastVoice >= PAUSE_MS * BYTES_PER_MS) boundary = blocks.length;
      pump();
    },
    async finish(): Promise<VoiceTranscribeResult | null> {
      finishing = true;
      await flight;
      if (!ready || failed || signal.aborted) return null;
      if (!lastVoice && sealed) return sealed;
      if (!blocks.length) return sealed ?? null;
      const tail = await recognize(blocks);
      if (!tail.text) return null;
      return { ...tail, text: appendText(sealed?.text ?? "", tail.text) };
    },
    cancel: () => controller.abort(),
  };
}

export type IncrementalDictation = NonNullable<ReturnType<typeof startIncrementalDictation>>;
