// No edits based solely on silence: a silent screen may contain the only demonstration.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type StudioClip, type StudioSpeech, type StudioTake, studioClipPointer } from "@ramulus/core";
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

// Select one verified cluster per editable clip. An adjacent take, cut
// or covered click must never pull the camera toward discarded material.
export function focusClicks(clips: StudioClip[], take: string, events: { ms: number; x: number; y: number }[]) {
  const presses = events.map((e) => ({ ...e, kind: "down" as const }));
  for (const clip of clips) {
    if (clip.take !== take || clip.locked || clip.zoom) continue;
    type Group = { start: number; end: number; x: number; y: number; count: number };
    let current: Group | undefined, best: Group | undefined;
    const consider = (group: Group | undefined) => {
      if (!group || (best && group.count <= best.count)) return best;
      const start = Math.max(clip.startMs, group.start - 450 * clip.rate);
      const end = Math.min(clip.endMs, group.end + 1300 * clip.rate);
      return end - start >= 300 * clip.rate ? group : best;
    };
    for (const click of studioClipPointer(presses, clip).clicks) {
      if (
        current &&
        (click.ms - current.end) / clip.rate < 1250 &&
        Math.hypot(current.x - click.x, current.y - click.y) < 0.16
      ) {
        current.end = click.ms;
        current.count++;
      } else {
        best = consider(current);
        current = { start: click.ms, end: click.ms, x: click.x, y: click.y, count: 1 };
      }
    }
    best = consider(current);
    if (!best) continue;
    clip.zoom = {
      scale: 1.45,
      x: best.x,
      y: best.y,
      startMs: Math.max(0, (best.start - clip.startMs) / clip.rate - 450),
      endMs: Math.min((clip.endMs - clip.startMs) / clip.rate, (best.end - clip.startMs) / clip.rate + 1300),
    };
  }
}
