import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type StudioClip,
  type StudioTimeline,
  studioBackdrop,
  studioBackdropPreset,
  studioPalettes,
  studioZoomAt,
} from "@ramulus/core";
import { expect, it } from "vitest";
import { cameraSurround, captions, frame } from "./layers.ts";
import { inspectStudio, renderStudio } from "./render.ts";
import { readStudioWallpaper } from "./wallpaper.ts";

const scene: StudioClip = {
  id: "p",
  take: "t",
  rate: 1,
  startMs: 0,
  endMs: 2000,
  zoom: { scale: 1.5, x: 0.8, y: 0.3, toX: 0.65, toY: 0.35 },
};
it("matches motion settings and hands off a continuous focus between adjacent shots", () => {
  const adjacent = { ...scene, id: "q", startMs: 2000, endMs: 4000, zoom: { scale: 1.5, x: 0.25, y: 0.6 } };
  expect(studioZoomAt(scene, 0)).toMatchObject({ scale: 1, x: 0.8, y: 0.3 });
  expect(studioZoomAt(scene, 270).scale).toBeCloseTo(1.25);
  expect(studioZoomAt(scene, 320, "focused").scale).toBe(1.5);
  expect(studioZoomAt(scene, 0, "instant").scale).toBe(1.5);
  const before = studioZoomAt(scene, 1999, "smooth", undefined, adjacent);
  const after = studioZoomAt(adjacent, 0, "smooth", scene);
  expect(before.scale).toBe(after.scale);
  expect(before.x).toBeCloseTo(after.x, 4);
  expect(before.y).toBeCloseTo(after.y, 4);
  expect(studioZoomAt(adjacent, 550, "smooth", scene)).toMatchObject({ x: 0.25, y: 0.6, scale: 1.5 });
  expect(studioZoomAt(adjacent, 2000)).toMatchObject({ scale: 1 });
});
it("keeps Latin product names and decimal units together", () => {
  const cards = captions("这次演示的主要内容包括全新的界面和 Ramulus Studio 1.25x 倍速功能", 0, 5000, "/out");
  expect(cards[0]?.lines.join("|")).toContain("Ramulus");
  expect(cards[0]?.lines.join("|")).toContain("1.25x");
});
it("generates distinct raster palettes, full opacity outside the card and no tint over the source", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "studio-art-"));
  try {
    const canvas = { x: 0, y: 0, w: 160, h: 90 },
      box = { x: 16, y: 9, w: 128, h: 72 };
    const t: StudioTimeline = { aspect: "16:9", fps: 30, clips: [scene], radius: 12 };
    const path = join(cwd, "frame.pam");
    const seen = new Set();
    for (const key of Object.keys(studioPalettes)) {
      const backdrop = key as keyof typeof studioPalettes;
      expect(studioBackdrop({ backdrop })).toContain("gradient");
      await frame(path, canvas, box, { ...t, backdrop });
      const rgba = (await readFile(path)).subarray(-160 * 90 * 4);
      expect(rgba[3]).toBe(255);
      expect(rgba[(160 * 50 + 92) * 4 + 3]).toBe(0);
      seen.add(rgba.readUInt32BE());
    }
    expect(seen.size).toBe(Object.keys(studioPalettes).length);
    expect(studioBackdropPreset({ background: "#aabbcc" })).toBe("solid");
    expect(studioBackdrop({ background: "#abcd00" })).toBe("#abcd00");
  } finally {
    await rm(cwd, { force: true, recursive: true });
  }
});
const ready = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 5000 }).stdout?.includes(
  "libx264",
);
it.runIf(ready)(
  "validates raster wallpaper files, preserves source cropping and renders a moving loupe",
  async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-walls-"));
    try {
      const job = { cwd, signal: undefined },
        w = 320,
        h = 180;
      const fake = join(cwd, "fake.png");
      await writeFile(fake, "ffconcat version 1.0\nfile 'payload.gif'");
      await expect(readStudioWallpaper(job, fake, w, h)).rejects.toThrow("studio_invalid_wallpaper");
      await expect(readStudioWallpaper(job, "relative.png", w, h)).rejects.toThrow("studio_invalid_wallpaper");
      const ff = (args: string[]) =>
        execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...args], { cwd, timeout: 15000 });
      const wallpaper = join(cwd, "image % 1.png");
      ff(["-f", "lavfi", "-i", "color=red:size=160x100", "-frames:v", "1", "-update", "1", wallpaper]);
      const bytes = await readStudioWallpaper(job, wallpaper, w, h, 18);
      expect(bytes.length).toBe(w * h * 4);
      expect(bytes[0]).toBeGreaterThan(220);
      expect(bytes[3]).toBe(255);
      const screen = join(cwd, "base.mp4");
      ff(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=2", "-c:v", "libx264", "-threads", "2", screen]);
      const result = await renderStudio({
        takes: [{ id: "t", screen, markers: [], ...(await inspectStudio(screen)) }],
        timeline: {
          clips: [{ ...scene, zoom: { scale: 2, x: 0.15, y: 0.18, toX: 0.87, toY: 0.74, style: "loupe" } }],
          fps: 30,
          aspect: "source",
          wallpaper,
          wallpaperBlur: 8,
          padding: 0.14,
        },
        outputDir: join(cwd, "out"),
      });
      const pixel = ff([
        "-ss",
        "1",
        "-i",
        result.outputs.master,
        "-vf",
        "crop=2:2:2:2,format=rgb24",
        "-frames:v",
        "1",
        "-f",
        "rawvideo",
        "pipe:1",
      ]);
      expect(pixel[0]).toBeGreaterThan(185);
      expect(pixel[1]).toBeLessThan(20);
      expect(await readFile(result.outputs.report!, "utf8")).not.toContain(cwd);
    } finally {
      await rm(cwd, { force: true, recursive: true });
    }
  },
  30000,
);

it("does not paint a bright camera rim when shadows are disabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "studio-edge-"));
  try {
    const file = join(dir, "edge.pam");
    await cameraSurround(file, 96, 10, false, 0);
    const bytes = await readFile(file);
    expect(bytes.subarray(-116 * 116 * 4).every((v) => v === 0)).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
