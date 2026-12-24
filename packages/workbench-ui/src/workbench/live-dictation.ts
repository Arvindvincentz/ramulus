import type { HostClient } from "@ramulus/client";
import type { VoiceTranscribeResult } from "@ramulus/core";
import { type PcmBlock, wavFromPcm } from "./audio-wav.ts";
import { appendText, BYTES_PER_MS, type IncrementalDictation, MAX_PHRASE_BYTES } from "./incremental-dictation.ts";

const PREVIEW_BYTES = 240 * BYTES_PER_MS;
const MAX_CHUNK = 4000 * BYTES_PER_MS;
const MAX_CONSECUTIVE_PREVIEW_FAILURES = 3;

function isPermanentPreviewError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  if ("code" in error && error.code === "preview_unavailable") return true;
  return "status" in error && (error.status === 403 || error.status === 404 || error.status === 503);
}

/** One outstanding delta per recording. Pauses and the phrase limit rotate the stream,
 * while a separate queue replaces completed phrases with the selected model's final text. */
export function startLiveDictation(
  client: HostClient,
  language: string,
  modelId: string,
  show: (text: string) => void,
): IncrementalDictation | null {
  const send = client.previewVoiceDictation;
  const transcribe = client.transcribeVoiceAudio;
  if (!send || !transcribe || !globalThis.crypto?.randomUUID) return null;
  const onlyLive = modelId === "x-asr-160ms";
  const controller = new AbortController();
  const { signal } = controller;
  let stopped = false;
  let finalFailed = false;
  let previewUnavailable = false;
  let consecutivePreviewFailures = 0;
  let previewPending = false;
  let live = Promise.resolve(),
    final = Promise.resolve();
  let last: VoiceTranscribeResult | undefined;
  const segments: string[] = [];
  function emit() {
    if (!stopped && !signal.aborted) show(segments.reduce(appendText, ""));
  }
  function phrase() {
    return {
      session: crypto.randomUUID(),
      index: 0,
      position: segments.length,
      blocks: [] as PcmBlock[],
      bytes: 0,
      sent: 0,
      sentBytes: 0,
      lastVoice: 0,
      sealed: false,
      finalized: false,
      previewFailed: false,
    };
  }
  let current = phrase();
  function previewCurrent() {
    if (stopped || signal.aborted || !current.lastVoice) return;
    if (current.bytes - current.sentBytes >= PREVIEW_BYTES) enqueuePreview(current, false);
  }
  const enqueuePreview = (p: typeof current, seal: boolean) => {
    if (previewUnavailable || p.previewFailed || (!seal && previewPending)) return;
    if (!seal) previewPending = true;
    const blocks = p.blocks.slice(p.sent);
    p.sent = p.blocks.length;
    p.sentBytes = p.bytes;
    live = live
      .then(async () => {
        // A queued seal may follow a failed delta on the same stream.
        if (previewUnavailable || p.previewFailed || signal.aborted || (!onlyLive && stopped)) return;
        const pcm = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
        let offset = 0;
        for (const block of blocks) {
          pcm.set(block, offset);
          offset += block.length;
        }
        for (let start = 0; start < pcm.length || start === 0; start += MAX_CHUNK) {
          signal.throwIfAborted();
          const done = seal && start + MAX_CHUNK >= pcm.length;
          const started = Date.now();
          const response = await send(
            { session: p.session, index: p.index++, pcm: pcm.subarray(start, start + MAX_CHUNK), final: done },
            signal,
          );
          consecutivePreviewFailures = 0;
          const text = response.trim();
          if (!onlyLive && (p.finalized || (p.sealed && segments[p.position]))) continue;
          if (!text && !(onlyLive && done && segments[p.position])) continue;
          segments[p.position] = text;
          emit();
          if (onlyLive && done && text) {
            last = {
              text,
              modelId,
              language: language === "auto" ? null : language,
              engine: "sherpa_onnx",
              durationMs: Math.max(0, Date.now() - started),
            };
          }
        }
      })
      .catch((error: unknown) => {
        // X-ASR owns the final too. Resume captions on the next phrase, but never
        // submit an incomplete transcript if this stream lost any audio.
        if (onlyLive) finalFailed = true;
        p.previewFailed = true;
        consecutivePreviewFailures++;
        if (isPermanentPreviewError(error) || consecutivePreviewFailures >= MAX_CONSECUTIVE_PREVIEW_FAILURES) {
          previewUnavailable = true;
        }
      })
      .finally(() => {
        if (!seal) {
          previewPending = false;
          previewCurrent();
        }
      });
  };
  const sealPhrase = (p: typeof current) => {
    p.sealed = true;
    segments[p.position] ??= "";
    current = phrase();
    enqueuePreview(p, true);
    if (onlyLive || finalFailed || signal.aborted) return;
    final = final
      .then(async () => {
        if (finalFailed || signal.aborted) return;
        const result = await transcribe(
          {
            audioBlob: wavFromPcm(p.blocks),
            mime: "audio/wav",
            fileName: "dictation.wav",
            ...(language !== "auto" ? { language } : {}),
          },
          signal,
        );
        if (result.modelId !== modelId) throw new Error("Dictation model changed");
        p.finalized = true;
        const text = result.text.trim();
        segments[p.position] = text;
        if (text) last = result;
        emit();
      })
      .catch(() => {
        // Keep streaming captions. Done will recover from the recorder's complete WAV.
        finalFailed = true;
      });
  };
  void client.prepareVoiceDictation?.(signal).catch(() => {});
  return {
    append(pcm, rms) {
      if (stopped || signal.aborted || (onlyLive && previewUnavailable)) return;
      while (pcm.length) {
        const p = current;
        const room = MAX_PHRASE_BYTES - p.bytes;
        const block = pcm.length > room ? pcm.subarray(0, room) : pcm;
        p.blocks.push(block);
        p.bytes += block.length;
        if (rms >= 0.004) p.lastVoice = p.bytes;
        if (!p.lastVoice) {
          while (p.bytes > PREVIEW_BYTES && p.blocks.length > 1) p.bytes -= p.blocks.shift()?.length ?? 0;
          if (p.bytes === MAX_PHRASE_BYTES) current = phrase();
        } else if (p.bytes - p.lastVoice >= 560 * BYTES_PER_MS || p.bytes >= MAX_PHRASE_BYTES) {
          sealPhrase(p);
        }
        if (block === pcm) break;
        pcm = pcm.subarray(room);
      }
      previewCurrent();
    },
    async finish() {
      stopped = true;
      if (current.lastVoice && !signal.aborted) sealPhrase(current);
      await (onlyLive ? live : final);
      const text = segments.reduce(appendText, "").trim();
      if (finalFailed || signal.aborted || !last || !text) return null;
      return { ...last, text };
    },
    cancel() {
      controller.abort();
    },
  };
}
