import type { HostClient } from "@ramulus/client";
import type { VoiceTranscribeResult } from "@ramulus/core";
import { type PcmBlock, wavFromPcm } from "./audio-wav.ts";
import { appendText, type IncrementalDictation } from "./incremental-dictation.ts";

const BYTES_PER_MS = 32;
const PREVIEW_BYTES = 240 * BYTES_PER_MS;
const MAX_CHUNK = 4000 * BYTES_PER_MS;

/** One outstanding delta per recording. Pauses rotate the stream, while a separate
 * serialized queue replaces completed phrases with the selected model's final text. */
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
  let stopped = false,
    failed = false;
  let previewUnavailable = false;
  let previewPending = false;
  let live = Promise.resolve(),
    final = Promise.resolve();
  let last: VoiceTranscribeResult | undefined;
  const segments: string[] = [];
  function emit() {
    if (!stopped && !failed && !signal.aborted) show(segments.reduce(appendText, ""));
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
    };
  }
  let current = phrase();
  const enqueue = (p: typeof current, seal: boolean) => {
    if (!seal && (previewPending || previewUnavailable)) return;
    if (!seal) previewPending = true;
    const blocks = p.blocks.slice(p.sent);
    p.sent = p.blocks.length;
    p.sentBytes = p.bytes;
    if (seal) {
      p.sealed = true;
      segments[p.position] ??= "";
      current = phrase();
    }
    live = live
      .then(async () => {
        if (failed || previewUnavailable || signal.aborted || (!onlyLive && stopped)) return;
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
          const text = await send(
            { session: p.session, index: p.index++, pcm: pcm.subarray(start, start + MAX_CHUNK), final: done },
            signal,
          );
          if (done && onlyLive && !text.trim()) throw new Error("Empty dictation");
          if (text.trim() && (!p.sealed || onlyLive || !segments[p.position])) {
            segments[p.position] = text.trim();
            emit();
          }
          if (done && onlyLive)
            last = {
              text,
              modelId: "x-asr-160ms",
              language: language === "auto" ? null : language,
              engine: "sherpa_onnx",
              durationMs: Math.max(0, Date.now() - started),
            };
        }
      })
      .catch(() => {
        if (onlyLive) failed = true;
        else previewUnavailable = true;
      })
      .finally(() => {
        if (!seal) previewPending = false;
      });
    if (seal && !onlyLive) {
      final = final
        .then(async () => {
          if (failed || signal.aborted) return;
          const result = await transcribe(
            {
              audioBlob: wavFromPcm(p.blocks),
              mime: "audio/wav",
              fileName: "dictation.wav",
              ...(language !== "auto" ? { language } : {}),
            },
            signal,
          );
          if (result.modelId !== modelId || !result.text.trim()) throw new Error("Dictation unavailable");
          segments[p.position] = result.text.trim();
          last = result;
          emit();
        })
        .catch(() => {
          failed = true;
        });
    }
  };
  void client.prepareVoiceDictation?.(signal).catch(() => {});
  return {
    append(block, rms) {
      if (stopped || failed || signal.aborted) return;
      const p = current;
      p.blocks.push(block);
      p.bytes += block.length;
      if (rms >= 0.004) p.lastVoice = p.bytes;
      if (!p.lastVoice) {
        while (p.bytes > PREVIEW_BYTES && p.blocks.length > 1) p.bytes -= p.blocks.shift()?.length ?? 0;
        return;
      }
      const pause = p.bytes - p.lastVoice >= 560 * BYTES_PER_MS;
      if (pause || p.bytes >= 30000 * BYTES_PER_MS) enqueue(p, true);
      else if (p.bytes - p.sentBytes >= PREVIEW_BYTES) enqueue(p, false);
    },
    async finish() {
      stopped = true;
      if (current.lastVoice && !failed && !signal.aborted) enqueue(current, true);
      await (onlyLive ? live : final);
      if (failed || signal.aborted || !last) return null;
      return { ...last, text: segments.reduce(appendText, "") };
    },
    cancel() {
      controller.abort();
    },
  };
}
