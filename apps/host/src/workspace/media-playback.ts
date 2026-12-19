import { spawn } from "node:child_process";
import {
  binaryFilePreview,
  binaryFileStreamMaxBytes,
  MEDIA_PART_MAX_BYTES,
  MEDIA_PART_SECONDS,
  MediaPlaybackInfo,
} from "@ramulus/core";
import { FileAccessError, openWorkspaceFile, previewIdentity } from "./files.ts";

const input = [
  "-v",
  "error",
  "-protocol_whitelist",
  "fd",
  "-format_whitelist",
  "mov,matroska,wav,mp3,flac,ogg,aac",
  "-max_streams",
  "32",
];
let running = 0;

async function run(
  tool: "ffprobe" | "ffmpeg",
  fd: number,
  args: string[],
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
) {
  signal.throwIfAborted();
  if (running >= 2) throw new FileAccessError(503, "Media preview is busy");
  running++;
  try {
    const probe = tool === "ffprobe";
    const bytes = await new Promise<Buffer | null>((resolve) => {
      const child = spawn(tool, args, {
        stdio: [fd, "pipe", "ignore"],
        env,
        windowsHide: true,
        timeout: probe ? 5000 : 15000,
        killSignal: "SIGKILL",
      });
      const cancel = () => child.kill("SIGKILL");
      signal.addEventListener("abort", cancel, { once: true });
      const chunks: Buffer[] = [];
      let size = 0;
      const limit = probe ? 65536 : MEDIA_PART_MAX_BYTES;
      child.stdout?.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) cancel();
        else chunks.push(chunk);
      });
      child.stdout?.once("error", cancel);
      child.once("error", () => resolve(null));
      child.once("close", (code) => {
        signal.removeEventListener("abort", cancel);
        resolve(code === 0 && size > 0 && size <= limit ? Buffer.concat(chunks) : null);
      });
    });
    signal.throwIfAborted();
    return bytes;
  } finally {
    running--;
  }
}

export async function readMediaPlayback(
  root: string,
  path: string,
  options: {
    signal: AbortSignal;
    env: NodeJS.ProcessEnv;
    autoLimit: number;
    requireConfirmation: boolean;
    largeOnly: boolean;
    part?: { index: number; etag: string } | undefined;
  },
): Promise<MediaPlaybackInfo | Uint8Array | null> {
  const kind = binaryFilePreview(path)?.kind;
  if (kind !== "audio" && kind !== "video") throw new FileAccessError(400, "Expected audio or video");
  const { signal, env, part } = options;
  const { fh } = await openWorkspaceFile(root, path);
  try {
    const maxBytes = binaryFileStreamMaxBytes(kind);
    const identity = await previewIdentity(fh, maxBytes);
    if (identity.size > options.autoLimit && options.requireConfirmation) {
      throw new FileAccessError(413, "Large media requires confirmation over Free Relay", {
        code: "relay_large_media",
      });
    }
    if (!part) {
      if (!identity.size || (options.largeOnly && identity.size <= options.autoLimit)) return null;
      const metadata = await run(
        "ffprobe",
        fh.fd,
        [
          ...input,
          "-show_entries",
          "format=duration:stream=codec_type:stream_disposition=attached_pic",
          "-of",
          "json",
          "-i",
          "fd:",
        ],
        signal,
        env,
      );
      if (!metadata) return null;
      const info = JSON.parse(metadata.toString()) as {
        format?: { duration?: string };
        streams?: { codec_type: string; disposition?: { attached_pic?: number } }[];
      };
      if (!info.streams?.some((track) => track.codec_type === kind && !track.disposition?.attached_pic)) return null;
      const result = MediaPlaybackInfo.safeParse({
        ...identity,
        duration: Number(info.format?.duration),
        hasAudio: info.streams.some((track) => track.codec_type === "audio"),
        partSeconds: MEDIA_PART_SECONDS,
      });
      return result.success ? result.data : null;
    }
    if (part.etag !== identity.etag) throw new FileAccessError(409, "Media changed during playback");
    const video =
      kind === "video"
        ? [
            "-map",
            "0:V:0",
            "-vf",
            "fps=30,scale=w='min(iw,1280)':h='min(ih,720)':force_original_aspect_ratio=decrease:force_divisible_by=2",
            "-c:v",
            "libx264",
            "-threads:v",
            "2",
            "-preset",
            "veryfast",
            "-profile:v",
            "baseline",
            "-level:v",
            "3.1",
            "-pix_fmt",
            "yuv420p",
            "-g",
            "96",
            "-maxrate",
            "1800k",
            "-bufsize",
            "1800k",
          ]
        : [];
    const bytes = await run(
      "ffmpeg",
      fh.fd,
      [
        "-nostdin",
        ...input,
        "-threads",
        "2",
        "-filter_threads",
        "2",
        "-ss",
        (part.index * MEDIA_PART_SECONDS).toFixed(3),
        "-i",
        "fd:",
        "-t",
        String(MEDIA_PART_SECONDS),
        ...video,
        "-map",
        kind === "audio" ? "0:a:0" : "0:a:0?",
        "-c:a",
        "aac",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-b:a",
        "128k",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-movflags",
        "+delay_moov+default_base_moof+frag_keyframe",
        "-f",
        "mp4",
        "pipe:1",
      ],
      signal,
      env,
    );
    if (!bytes) throw new FileAccessError(400, "Media conversion unavailable", { code: "media_conversion_failed" });
    if ((await previewIdentity(fh, maxBytes)).etag !== part.etag) {
      throw new FileAccessError(409, "Media changed during playback");
    }
    return bytes;
  } finally {
    await fh.close();
  }
}
