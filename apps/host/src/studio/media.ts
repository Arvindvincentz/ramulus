import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

export interface MediaJob {
  cwd: string;
  signal: AbortSignal | undefined;
}

// Imported files are regular, Host-authorized local assets. In particular, do
// not let playlist or concat demuxers make nested file or network requests.
export const fileInput = [
  "-protocol_whitelist",
  "file",
  "-format_whitelist",
  "mov,matroska,avi,mp4,wav,mp3,flac,ogg,mpegts,aac",
];

async function run(command: "ffmpeg" | "ffprobe", args: string[], { cwd, signal }: MediaJob, timeout: number) {
  signal?.throwIfAborted();
  try {
    return await execute(command, args, {
      signal,
      cwd,
      timeout,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      killSignal: "SIGKILL",
    });
  } catch (e) {
    signal?.throwIfAborted();
    // Never expose source paths, arbitrary metadata or filter arguments in
    // errors that can cross the Host boundary.
    throw new Error(
      (e as NodeJS.ErrnoException).code === "ENOENT" ? `studio_${command}_unavailable` : `studio_${command}_failed`,
      { cause: e },
    );
  }
}

export function encode(job: MediaJob, args: string[], verbose = false) {
  return run(
    "ffmpeg",
    [
      "-hide_banner",
      "-nostdin",
      "-nostats",
      "-xerror",
      "-v",
      verbose ? "info" : "error",
      "-y",
      "-filter_complex_threads",
      "2",
      "-filter_threads",
      "2",
      ...args,
    ],
    job,
    30 * 60_000,
  );
}

interface Stream {
  codec_type: string;
  codec_name: string;
  width?: number;
  height?: number;
  duration?: string;
  side_data_list?: { rotation?: number }[];
}

export async function probe(job: MediaJob, path: string) {
  if (!isAbsolute(path)) throw new Error("studio_invalid_path");
  const { stdout } = await run(
    "ffprobe",
    [
      "-v",
      "error",
      ...fileInput,
      "-show_entries",
      "stream=codec_type,codec_name,width,height,duration:stream_side_data=rotation:format=duration",
      "-of",
      "json",
      path,
    ],
    job,
    30_000,
  );
  const { streams, format } = JSON.parse(stdout) as { streams: Stream[]; format: { duration?: string } };
  const video = streams.find((s) => s.codec_type === "video");
  const audio = streams.find((s) => s.codec_type === "audio");
  const durationMs = Math.round(Number(format?.duration ?? video?.duration ?? audio?.duration) * 1000);
  const rotation = video?.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation ?? 0;
  const width = (rotation % 180 ? video?.height : video?.width) ?? 0;
  const height = (rotation % 180 ? video?.width : video?.height) ?? 0;
  if (
    !Number.isSafeInteger(durationMs) ||
    durationMs < 1 ||
    durationMs > 24 * 3600_000 ||
    width * height > 80_000_000 ||
    (video && (width < 2 || height < 2))
  )
    throw new Error("studio_invalid_media");
  return { durationMs, width, height, video, audio };
}

export async function waveform(job: MediaJob, path: string, durationMs: number) {
  const samples = Math.max(1, Math.ceil((durationMs * 16) / 512));
  const { stdout } = await encode(job, [
    ...fileInput,
    "-i",
    path,
    "-map",
    "0:a:0",
    "-af",
    `aformat=channel_layouts=mono,aresample=16000,asetnsamples=n=${samples}:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level,ametadata=print:key=lavfi.astats.Overall.Peak_level:file=-`,
    "-f",
    "null",
    "-",
  ]);
  return Array.from(stdout.matchAll(/Peak_level=([^\s]+)/g), (m) => {
    const level = Number(m[1]);
    return Number.isFinite(level) ? Math.min(1, Math.round(1000 * 10 ** (level / 20)) / 1000) : 0;
  });
}
