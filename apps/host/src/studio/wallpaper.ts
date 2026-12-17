import { lstat, readFile } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { probeImageDimensionsFromBytes } from "@ramulus/core";
import { encode, type MediaJob } from "./media.ts";

// The service resolves the asset in the project's workspace. Force an
// individual raster demuxer so a filename containing "%" is still literal.
export async function readStudioWallpaper(job: MediaJob, path: string, w: number, h: number, blur = 0) {
  const type = extname(path).toLowerCase();
  const codec =
    type === ".png" ? "png" : type === ".webp" ? "webp" : type === ".jpeg" || type === ".jpg" ? "jpeg" : null;
  if (!codec || !isAbsolute(path) || !Number.isFinite(blur) || blur < 0 || blur > 48)
    throw new Error("studio_invalid_wallpaper");
  const file = await lstat(path);
  if (!file.isFile() || file.size > 32 * 1024 * 1024) throw new Error("studio_invalid_wallpaper");
  const bytes = await readFile(path, { signal: job.signal });
  const dim = probeImageDimensionsFromBytes(bytes, `image/${codec}`);
  if (!dim || dim.width * dim.height > 48_000_000 || Math.min(dim.width, dim.height) < 2)
    throw new Error("studio_invalid_wallpaper");
  const frame = join(job.cwd, "wallpaper.rgba");
  const crop = `crop=w='max(2,min(iw,ih*${w / h}))':h='max(2,min(ih,iw*${h / w}))'`;
  const filters = [crop, `scale=${w}:${h}:flags=lanczos`, "format=gbrap"];
  if (blur) filters.push(`gblur=sigma=${blur}:steps=3`);
  await encode(job, [
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    `${codec}_pipe`,
    "-f",
    `${codec}_pipe`,
    "-max_pixels",
    "48000000",
    "-threads",
    "2",
    "-i",
    path,
    "-frames:v",
    "1",
    "-vf",
    filters.join(","),
    "-pix_fmt",
    "rgba",
    "-c:v",
    "rawvideo",
    "-threads",
    "1",
    "-f",
    "rawvideo",
    frame,
  ]);
  const rgba = await readFile(frame, { signal: job.signal });
  if (rgba.length !== w * h * 4) throw new Error("studio_invalid_wallpaper");
  return rgba;
}
