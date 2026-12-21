import { z } from "zod";

export type BinaryPreviewKind = "image" | "audio" | "video" | "pdf" | "docx" | "xlsx" | "pptx";

const formats: Record<string, readonly [BinaryPreviewKind, string]> = {
  png: ["image", "image/png"],
  jpg: ["image", "image/jpeg"],
  jpeg: ["image", "image/jpeg"],
  gif: ["image", "image/gif"],
  webp: ["image", "image/webp"],
  avif: ["image", "image/avif"],
  bmp: ["image", "image/bmp"],
  ico: ["image", "image/x-icon"],
  svg: ["image", "image/svg+xml"],
  mp3: ["audio", "audio/mpeg"],
  m4a: ["audio", "audio/mp4"],
  aac: ["audio", "audio/aac"],
  wav: ["audio", "audio/wav"],
  flac: ["audio", "audio/flac"],
  ogg: ["audio", "audio/ogg"],
  opus: ["audio", "audio/ogg"],
  weba: ["audio", "audio/webm"],
  mp4: ["video", "video/mp4"],
  m4v: ["video", "video/mp4"],
  mov: ["video", "video/quicktime"],
  mkv: ["video", "video/x-matroska"],
  webm: ["video", "video/webm"],
  ogv: ["video", "video/ogg"],
  pdf: ["pdf", "application/pdf"],
  docx: ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  xlsx: ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  pptx: ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
};

/** Maximum original workspace file size for explicit downloads, independent of preview limits. */
export const MAX_WORKSPACE_DOWNLOAD_BYTES = 4 * 1024 * 1024 * 1024;
/** Full in-memory downloads must also fit the Desktop IPC boundary. */
export const MAX_BUFFERED_DOWNLOAD_BYTES = 100 * 1024 * 1024;

const maxMiB: Record<BinaryPreviewKind, number> = {
  image: 32,
  audio: 64,
  video: 128,
  pdf: 48,
  docx: 24,
  xlsx: 24,
  pptx: 24,
};

const streamMaxBytes: Record<BinaryPreviewKind, number> = {
  video: MAX_WORKSPACE_DOWNLOAD_BYTES,
  audio: 512 * 1024 * 1024,
  pdf: 256 * 1024 * 1024,
  image: 64 * 1024 * 1024,
  docx: 48 * 1024 * 1024,
  xlsx: 48 * 1024 * 1024,
  pptx: 48 * 1024 * 1024,
};

export function binaryFilePreview(path: string): { kind: BinaryPreviewKind; mime: string; maxBytes: number } | null {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  if (!extension || !Object.hasOwn(formats, extension)) return null;
  const format = formats[extension];
  if (!format) return null;
  const [kind, mime] = format;
  return { kind, mime, maxBytes: maxMiB[kind] * 1024 * 1024 };
}

export function binaryFileStreamMaxBytes(kind: BinaryPreviewKind): number {
  return streamMaxBytes[kind];
}

export const MediaStreamTicket = z.object({
  ticket: z.string(),
  path: z.string(),
  size: z.number().int().nonnegative(),
  mime: z.string(),
  etag: z.string(),
  expiresAt: z.number().int().positive(),
});
export type MediaStreamTicket = z.infer<typeof MediaStreamTicket>;

export const RELAY_FREE_AUTO_PREVIEW_MAX_BYTES = 5 * 1024 * 1024;
/** Optional RFC 9530 representation digest on an authorized Relay suffix.
 * The entire object must be eligible, not just the requested range. */
export const RELAY_RESUME_DIGEST_PREFERENCE = "sha-256=10";
export function resumableBinarySize(bytes: number): boolean {
  return Number.isSafeInteger(bytes) && bytes >= 1024 * 1024 && bytes <= RELAY_FREE_AUTO_PREVIEW_MAX_BYTES;
}
export function resumableBinarySuffix(size: number, start: number, end: number): boolean {
  return (
    resumableBinarySize(size) &&
    Number.isSafeInteger(start) &&
    start > 0 &&
    start < Math.ceil((3 * size) / 4) &&
    end === size - 1
  );
}
export const MEDIA_PART_SECONDS = 3.2;
export const MEDIA_PART_MAX_BYTES = 2 * 1024 * 1024;
export const MediaPlaybackInfo = z.object({
  etag: z.string().min(1),
  size: z.number().int().positive(),
  duration: z.number().positive().max(86400),
  hasAudio: z.boolean(),
  partSeconds: z.literal(MEDIA_PART_SECONDS),
});
export type MediaPlaybackInfo = z.infer<typeof MediaPlaybackInfo>;
