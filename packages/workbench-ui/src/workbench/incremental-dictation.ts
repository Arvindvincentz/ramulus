import type { HostClient } from "@ramulus/client";
import type { VoiceTranscribeResult } from "@ramulus/core";
import { type PcmBlock, wavFromPcm } from "./audio-wav.ts";

export const BYTES_PER_MS = 32; // mono 16 kHz PCM16
const PAUSE_MS = 560;
const PREVIEW_MS = 800;
const MAX_PHRASE_MS = 25_000; // Bound recognizer input even without a pause.
export const MAX_PHRASE_BYTES = MAX_PHRASE_MS * BYTES_PER_MS;

export function appendText(previous: string, next: string) {
  if (!previous || !next) return previous || next;
  const separate = /[\p{Script=Latin}\d.!?]$/u.test(previous) && /^[\p{Script=Latin}\d]/u.test(next);
  return previous + (separate ? " " : "") + next;
}

/**
 * Stream speech segments through the selected authenticated SDK client. A preview is replaceable.
 * Pauses and the phrase limit seal audio. The recorder retains the full WAV for failure recovery.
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
  let finalFailed = false;
  let finishing = false;
  let flight: Promise<void> | undefined;
  let sealed: VoiceTranscribeResult | undefined;
  let blocks: PcmBlock[] = [];
  let bytes = 0;
  let lastVoice = 0;
  let voicedBytes = 0;
  let lastSent = 0;
  const pending: PcmBlock[][] = [];
  const finalOnly = modelId === "qwen3-asr-0.6b";
  const interval = PREVIEW_MS * BYTES_PER_MS;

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

  // Rotate on capture even when an earlier decode is still running.
  function sealPhrase() {
    if (lastVoice) pending.push(blocks);
    blocks = [];
    bytes = lastVoice = voicedBytes = lastSent = 0;
  }

  function pump() {
    if (!ready || signal.aborted || flight) return;
    const phrase = pending.shift();
    let parts = phrase;
    if (!parts) {
      if (
        finishing ||
        finalOnly ||
        bytes - lastSent < interval ||
        lastVoice <= lastSent ||
        voicedBytes < 400 * BYTES_PER_MS
      )
        return;
      // Bound speculative work on uninterrupted speech. Never truncate a final phrase.
      let size = bytes;
      let offset = 0;
      while (size > 8000 * BYTES_PER_MS && offset < blocks.length - 1) size -= blocks[offset++]?.byteLength ?? 0;
      parts = blocks.slice(offset);
      lastSent = bytes;
    }
    flight = recognize(parts)
      .then((result) => {
        if (signal.aborted) return;
        if (!result.text) {
          if (phrase && !finishing) preview(sealed?.text ?? "");
          return;
        }
        const text = appendText(sealed?.text ?? "", result.text);
        if (phrase) sealed = { ...result, text };
        if (!finishing) preview(text);
      })
      .catch(() => {
        // A speculative decode is replaceable. A missing final needs full audio on Done.
        if (phrase) finalFailed = true;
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
      ready = false;
    });

  return {
    append(pcm: PcmBlock, rms: number) {
      if (finishing || signal.aborted) return;
      while (pcm.length) {
        const room = MAX_PHRASE_BYTES - bytes;
        const block = pcm.length > room ? pcm.subarray(0, room) : pcm;
        blocks.push(block);
        bytes += block.byteLength;
        if (rms >= 0.004) {
          lastVoice = bytes;
          voicedBytes += block.byteLength;
        }
        if ((lastVoice && bytes - lastVoice >= PAUSE_MS * BYTES_PER_MS) || bytes >= MAX_PHRASE_BYTES) sealPhrase();
        if (block === pcm) break;
        pcm = pcm.subarray(room);
      }
      pump();
    },
    async finish(): Promise<VoiceTranscribeResult | null> {
      finishing = true;
      sealPhrase();
      await flight;
      pump();
      while (flight) await flight;
      if (!ready || finalFailed || signal.aborted) return null;
      return sealed ?? null;
    },
    cancel: () => controller.abort(),
  };
}

export type IncrementalDictation = NonNullable<ReturnType<typeof startIncrementalDictation>>;
