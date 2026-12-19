import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEDIA_PART_MAX_BYTES } from "@ramulus/core";
import { afterEach, expect, it } from "vitest";
import { readMediaPlayback } from "./media-playback.ts";

const supported =
  ["ffmpeg", "ffprobe"].every((tool) =>
    spawnSync(tool, ["-protocols"], { encoding: "utf8", timeout: 5000 }).stdout?.includes("  fd\n"),
  ) && spawnSync("ffmpeg", ["-encoders"], { encoding: "utf8", timeout: 5000 }).stdout?.includes("libx264");
const roots: string[] = [];
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "playback-"));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const options = {
  signal: new AbortController().signal,
  env: process.env,
  autoLimit: 1024,
  largeOnly: true,
  requireConfirmation: false,
};

it("avoids launching tools for small files, unauthorized paths and cancelled reads", async () => {
  const dir = workspace();
  writeFileSync(join(dir, "small.wav"), "data");
  expect(await readMediaPlayback(dir, "small.wav", options)).toBeNull();
  await expect(readMediaPlayback(dir, "../outside.wav", options)).rejects.toThrow();
  await expect(
    readMediaPlayback(dir, "small.wav", { ...options, largeOnly: false, signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ name: "AbortError" });
});

it.skipIf(!supported).each(["clip.mov", "clip.mkv", "sound.wav"])(
  "converts an arbitrary part of %s and rejects stale versions",
  async (path) => {
    const dir = workspace();
    const video = !path.endsWith(".wav");
    const file = join(dir, path);
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        ...(video
          ? ["-f", "lavfi", "-i", "testsrc2=size=160x120:rate=15", "-c:v", "mpeg4"]
          : ["-f", "lavfi", "-i", "sine"]),
        "-t",
        "8",
        file,
      ],
      { timeout: 8000 },
    );
    const info = await readMediaPlayback(dir, path, options);
    if (!info || info instanceof Uint8Array) throw new Error("Missing playback metadata");
    expect(info.duration).toBeCloseTo(8);
    expect(info.hasAudio).toBe(!video);
    const request = { ...options, part: { index: 1, etag: info.etag } };
    const part = await readMediaPlayback(dir, path, request);
    if (!(part instanceof Uint8Array)) throw new Error("Missing media part");
    expect(part.byteLength).toBeLessThanOrEqual(MEDIA_PART_MAX_BYTES);
    expect(Buffer.from(part).includes("moof")).toBe(true);
    const result = execFileSync(
      "ffprobe",
      ["-v", "error", "-count_packets", "-show_entries", "stream=codec_name,duration", "-of", "json", "pipe:0"],
      { input: part, timeout: 5000 },
    );
    const track = JSON.parse(result.toString()).streams[0];
    expect(track.codec_name).toBe(video ? "h264" : "aac");
    expect(Number(track.duration)).toBeCloseTo(info.partSeconds, 1);
    writeFileSync(file, "replacement");
    await expect(readMediaPlayback(dir, path, request)).rejects.toMatchObject({ status: 409 });
  },
);
