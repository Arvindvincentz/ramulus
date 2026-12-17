import { execFile } from "node:child_process";
import { stripHostInternalChildEnv } from "../util/child-env.ts";
import type { SynthesizedSpeech } from "./tts-service.ts";

/** Compress negotiated Relay clips without staging user speech on disk. Missing
 * encoders, tiny clips and unprofitable encodes keep the original playable WAV. */
export async function compressSpeech(
  clip: SynthesizedSpeech,
  ffmpeg: string | null,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<SynthesizedSpeech> {
  signal?.throwIfAborted();
  if (!ffmpeg || clip.mime !== "audio/wav" || clip.bytes.length < 16000) return clip;
  const bytes = await new Promise<Buffer | null>((resolve) => {
    const child = execFile(
      ffmpeg,
      [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "wav",
        "-i",
        "pipe:0",
        "-ac",
        "1",
        "-ar",
        "24000",
        "-codec:a",
        "libmp3lame",
        "-b:a",
        "64k",
        "-f",
        "mp3",
        "pipe:1",
      ],
      {
        env: stripHostInternalChildEnv(env),
        encoding: "buffer",
        timeout: 5000,
        windowsHide: true,
        maxBuffer: Math.min(clip.bytes.length, 8 * 1024 * 1024),
        signal,
      },
      (err, out) => resolve(err ? null : out),
    );
    child.stdin?.on("error", () => {}).end(clip.bytes);
  });
  signal?.throwIfAborted();
  return bytes && bytes.length > 0 && bytes.length < clip.bytes.length ? { ...clip, bytes, mime: "audio/mpeg" } : clip;
}
