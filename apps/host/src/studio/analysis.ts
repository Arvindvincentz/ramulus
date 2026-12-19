// No edits based solely on silence: a silent screen may contain the only demonstration.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { StudioClip, StudioSpeech, StudioTake } from "@ramulus/core";
import { type LocalVoiceManager, wrapPcm16kMonoWav } from "../voice/stt-manager.ts";
import { VoiceActivityDetector } from "../voice/vad.ts";
import { fileInput } from "./media.ts";

const run = promisify(execFile);
const byteMs = 32;
export function speechRanges(pcm: Buffer) {
  const detector = new VoiceActivityDetector();
  const ranges: { start: number; end: number }[] = [];
  let start = -1;
  for (const frame of detector.processAudio(pcm, 0)) {
    if (frame.transition === "speech_start") start = Math.max(0, frame.tsMs - frame.speechDurationMs - 120);
    if (start >= 0 && frame.transition === "speech_end") {
      ranges.push({ start, end: Math.min(frame.tsMs, frame.tsMs - frame.silenceDurationMs + 160) });
      start = -1;
    }
  }
  const end = Math.floor(pcm.byteLength / byteMs);
  if (start >= 0 && start < end) ranges.push({ start, end });
  return ranges;
}

export async function transcribeTake(
  take: StudioTake,
  voice: Pick<LocalVoiceManager, "transcribeAudio">,
  signal: AbortSignal,
) {
  const out: StudioSpeech[] = [];
  if (!take.hasAudio && !take.mic) return out;
  for (let base = 0; base < take.durationMs; base += 45000) {
    signal.throwIfAborted();
    const { stdout } = await run(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-ss",
        String(base / 1000),
        ...fileInput,
        "-i",
        take.mic ?? take.screen,
        "-t",
        "45",
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "s16le",
        "pipe:1",
      ],
      { encoding: "buffer", signal, timeout: 60000, maxBuffer: 2 * 1024 * 1024 },
    );
    for (const range of speechRanges(stdout)) {
      for (let a = range.start; a < range.end; a += 15000) {
        const b = Math.min(a + 15000, range.end, take.durationMs - base);
        if (b - a < 100) continue;
        signal.throwIfAborted();
        const r = await voice.transcribeAudio({
          bytes: wrapPcm16kMonoWav(stdout.subarray(a * byteMs, b * byteMs)),
          mime: "audio/wav",
          fileName: "studio.wav",
          signal,
        });
        if (r.text.trim())
          out.push({ take: take.id, startMs: base + a, endMs: base + b, text: r.text.trim().slice(0, 1200) });
      }
    }
  }
  return out;
}

export function roughCut(takes: StudioTake[], speech: StudioSpeech[]): StudioClip[] {
  const clips: StudioClip[] = [];
  for (const take of takes) {
    let start = 0;
    function add(endMs: number, caption?: string) {
      if (endMs <= start) return;
      const clip: StudioClip = { id: `clip-${clips.length}`, take: take.id, startMs: start, endMs, rate: 1 };
      if (caption) clip.caption = caption;
      if (take.camera)
        clip.camera = { layout: take.cameraCutout ? "cutout" : "overlay", size: 0.21, x: 1, y: 1, zoomFactor: 0.67 };
      clips.push(clip);
      start = endMs;
    }
    for (const sentence of speech.filter((s) => s.take === take.id)) {
      add(sentence.startMs);
      add(sentence.endMs, sentence.text);
    }
    add(take.durationMs);
  }
  return clips;
}

// One close-up per local cluster. A click is evidence for framing, never for removing dialogue.
export function focusClicks(clips: StudioClip[], take: string, events: { ms: number; x: number; y: number }[]) {
  const groups: { start: number; end: number; x: number; y: number }[] = [];
  for (const click of events) {
    const last = groups.at(-1);
    if (last && click.ms - last.end < 1250 && Math.hypot(last.x - click.x, last.y - click.y) < 0.16)
      last.end = click.ms;
    else groups.push({ start: click.ms, end: click.ms, x: click.x, y: click.y });
  }
  for (const clip of clips) {
    if (clip.take !== take || clip.locked || clip.zoom) continue;
    const group = groups.find((g) => g.start - 450 < clip.endMs && g.end + 1300 > clip.startMs);
    if (!group) continue;
    const a = Math.max(clip.startMs, group.start - 450),
      b = Math.min(clip.endMs, group.end + 1300);
    if (b - a < 300) continue;
    clip.zoom = {
      scale: 1.45,
      x: group.x,
      y: group.y,
      startMs: (a - clip.startMs) / clip.rate,
      endMs: (b - clip.startMs) / clip.rate,
    };
  }
}
