import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { StudioTake, StudioTimeline } from "@ramulus/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captions, fitBox, srt } from "./layers.ts";
import * as media from "./media.ts";
import { inspectStudio, renderStudio } from "./render.ts";

const encoders = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 5000 });
const mediaReady =
  encoders.stdout?.includes("libx264") && spawnSync("ffprobe", ["-version"], { timeout: 5000 }).status === 0;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "studio-render-"));
});
afterEach(async () => {
  await rm(dir, { force: true, recursive: true });
});

it("preserves text and source aspect without stretching or command interpretation", () => {
  const text = "字幕 \"%{filter:x}'; , [v]; a → b";
  const cues = captions(text, 500, 3723456, dir);
  expect(srt(cues)).toContain("00:00:00,500 --> 01:02:03,456");
  expect(srt(cues)).toContain(text);
  expect(captions("字幕".repeat(55), 0, 6000, dir)).toHaveLength(3);
  expect(fitBox(1920, 1080, { x: 0, y: 0, w: 640, h: 640 })).toEqual({ x: 0, y: 140, w: 640, h: 360 });
});

it("rejects invalid, fractional-frame and cancelled edits before media processing", async () => {
  const timeline: StudioTimeline = {
    clips: [{ id: "a", take: "t", startMs: 0, endMs: 1, rate: 1 }],
    fps: 30,
    aspect: "source",
  };
  const takes: StudioTake[] = [
    { id: "t", durationMs: 200, width: 64, height: 64, markers: [], hasAudio: false, screen: join(dir, "private.mp4") },
  ];
  const request = { takes, timeline, outputDir: dir };
  await expect(renderStudio(request)).rejects.toThrow("studio_clip_too_short");
  await expect(renderStudio({ ...request, signal: AbortSignal.abort() })).rejects.toThrow();
  await expect(renderStudio({ ...request, timeline: { ...timeline, clips: [] } })).rejects.toThrow(
    "studio_invalid_timeline",
  );
  await expect(readdir(dir)).resolves.toEqual([]);
});

describe.skipIf(!mediaReady)("local Studio media tools", () => {
  function fixture(file: string, duration: number, withAudio: boolean) {
    const video = withAudio ? "color=blue:size=320x180:rate=30000/1001" : "color=red:size=256x180:rate=30";
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        video,
        ...(withAudio
          ? [
              "-f",
              "lavfi",
              "-i",
              "sine=frequency=500:sample_rate=48000",
              "-c:a",
              "aac",
              "-vf",
              "drawbox=x=100:y=64:w=120:h=52:color=green:t=fill:enable='gte(t,16)'",
            ]
          : []),
        "-t",
        String(duration),
        "-threads",
        "2",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        file,
      ],
      { timeout: 30000 },
    );
  }

  function pixel(path: string, second: number, x: number, y: number) {
    return execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-nostdin",
        "-ss",
        String(second),
        "-i",
        path,
        "-vf",
        `crop=2:2:${x}:${y},format=rgb24`,
        "-frames:v",
        "1",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { timeout: 15000 },
    );
  }

  it.each([30, 60] as const)(
    "keeps the %i fps project clock in the master and small preview",
    async (fps) => {
      const screen = join(dir, "input.mp4");
      fixture(screen, 2, true);
      const take: StudioTake = { id: "take", screen, markers: [], ...(await inspectStudio(screen)) };
      const { outputs } = await renderStudio({
        takes: [take],
        outputDir: join(dir, "output"),
        timeline: {
          aspect: "source",
          fps,
          clips: [{ id: "one", take: take.id, startMs: 0, endMs: 1000, rate: 1 }],
        },
      });
      expect(outputs.preview).toBeDefined();
      for (const file of [outputs.master, outputs.preview!]) {
        const info = execFileSync(
          "ffprobe",
          [
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,nb_frames,avg_frame_rate",
            "-of",
            "json",
            file,
          ],
          { encoding: "utf8", timeout: 5000 },
        );
        expect(JSON.parse(info).streams[0]).toMatchObject({
          width: 320,
          height: 180,
          nb_frames: String(fps),
          avg_frame_rate: `${fps}/1`,
        });
      }
    },
    30000,
  );

  it("still reviews the complete master after a proxy encoder failure", async () => {
    const screen = join(dir, "demo.mp4");
    fixture(screen, 2, true);
    const take: StudioTake = { id: "take", screen, markers: [], ...(await inspectStudio(screen)) };
    const encode = media.encode;
    const spy = vi.spyOn(media, "encode").mockImplementation((job, args, verbose) => {
      if (args.includes(join(job.cwd, "preview.mp4"))) return Promise.reject(new Error("proxy"));
      return encode(job, args, verbose);
    });
    try {
      const { outputs, warnings } = await renderStudio({
        takes: [take],
        outputDir: join(dir, "output"),
        timeline: {
          aspect: "source",
          fps: 60,
          clips: [{ id: "clip", take: take.id, startMs: 0, endMs: 1000, rate: 1 }],
        },
      });
      expect(outputs.preview).toBeUndefined();
      expect(warnings).toContain("preview_failed");
      expect(spy.mock.calls.filter(([, args]) => args.some((arg) => arg.startsWith("blackdetect=")))).toHaveLength(2);
      expect(JSON.parse(await readFile(outputs.report!, "utf8")).integratedLufs).toEqual(expect.any(Number));
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it("renders a 42s fractional-fps input as 26s with the 16s action at 10s and a delayed camera", async () => {
    const screen = join(dir, "screen '1; [v].mp4"),
      camera = join(dir, "camera.mp4"),
      events = join(dir, "events.jsonl");
    fixture(screen, 42, true);
    fixture(camera, 36, false);
    await writeFile(
      events,
      [
        { ms: 16000, kind: "down", x: 0.82, y: 0.2 },
        { ms: 17000, kind: "down", x: 0.91, y: 0.94 },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
    );
    const meta = await inspectStudio(screen);
    expect(meta.waveform?.length).toBeGreaterThan(400);
    const take: StudioTake = { id: "take", screen, camera, cameraOffsetMs: 6500, events, markers: [], ...meta };
    const pip = { layout: "overlay" as const, x: 1, y: 1, size: 0.22, round: true };
    const timeline: StudioTimeline = {
      aspect: "source",
      fps: 30,
      clickEffect: "ripple",
      clips: [
        { id: "intro", take: "take", startMs: 6000, endMs: 14000, rate: 1, camera: pip, caption: "打开工作区" },
        {
          id: "action",
          take: "take",
          startMs: 14000,
          endMs: 20000,
          rate: 1,
          camera: pip,
          zoom: { x: 0.5, y: 0.5, scale: 1.45, startMs: 1550, endMs: 4800 },
          caption: "按钮 test",
        },
        { id: "wait", take: "take", startMs: 20000, endMs: 32000, rate: 6, muted: true, caption: "6×" },
        {
          id: "end",
          take: "take",
          startMs: 32000,
          endMs: 42000,
          rate: 1,
          masks: [{ x: 0.3, y: 0.3, width: 0.4, height: 0.4, kind: "cover" }],
        },
      ],
    };
    const outputDir = join(dir, "out");
    const { outputs, warnings } = await renderStudio({ takes: [take], timeline, outputDir });
    const report = JSON.parse(await readFile(join(outputDir, "review.json"), "utf8"));
    expect(report.durationMs).toBeCloseTo(26000, -1);
    expect(Math.abs(report.streamLengthDifferenceMs)).toBeLessThan(40);
    expect(report.clips.map((c: { startMs: number }) => c.startMs)).toEqual([0, 8000, 14000, 16000]);
    expect(Math.abs(report.integratedLufs + 16)).toBeLessThan(1);
    expect(report.clips[1].repositioned).toEqual({ x: 0, y: 1 });
    expect(report.truePeakDbtp).toBeLessThan(-1);
    expect((await stat(join(outputDir, "preview.mp4"))).size).toBeLessThan(22 * 1024 * 1024);
    expect(await readFile(join(outputDir, "subtitles.srt"), "utf8")).toContain("00:00:14,000 --> 00:00:16,000");
    expect(await readdir(outputDir)).not.toContainEqual(expect.stringMatching(/^\.studio-/));
    expect(pixel(outputs.master, 0.1, 280, 140)[2]).toBeGreaterThan(170);
    expect(pixel(outputs.master, 1, 280, 140)[0]).toBeGreaterThan(170);
    expect(pixel(outputs.master, 9.8, 160, 90)[2]).toBeGreaterThan(170);
    expect(pixel(outputs.master, 10.2, 160, 90)[1]).toBeGreaterThan(70);
    expect(Math.max(...pixel(outputs.master, 18, 160, 90))).toBeLessThan(16);
    expect(warnings.filter((w) => w !== "captions_external")).toEqual([]);
  }, 120000);

  it("handles split, loupe and silent vertical GIF, keeping the missing-camera warning", async () => {
    const screen = join(dir, "screen.mp4");
    fixture(screen, 2, false);
    const take = { id: "take", screen, camera: screen, markers: [], ...(await inspectStudio(screen)) };
    const absent = { ...take, id: "other" };
    const { camera: _camera, ...noCamera } = absent;
    const base = { take: "take", rate: 1, startMs: 0, endMs: 500 };
    const { outputs, warnings } = await renderStudio({
      takes: [take, noCamera],
      outputDir: join(dir, "gif"),
      timeline: {
        aspect: "9:16",
        fps: 30,
        format: "gif",
        clips: [
          {
            ...base,
            id: "a",
            camera: { layout: "split", x: 0, y: 0, size: 0.3 },
            zoom: { style: "loupe", scale: 2, x: 0.25, y: 0.7 },
          },
          { ...base, id: "b", take: "other", camera: { layout: "fullscreen", x: 0, y: 0, size: 1 } },
        ],
      },
    });
    expect(outputs.master.endsWith(".gif")).toBe(true);
    expect((await readFile(outputs.master)).subarray(0, 3).toString()).toBe("GIF");
    expect(warnings).toEqual(expect.arrayContaining(["camera_unavailable", "gif_no_audio"]));
  }, 60000);

  it("redraws only verified separate tracks, aligns a click with zoom and hides it on leave", async () => {
    const screen = join(dir, "silent.mp4"),
      events = join(dir, "pointer.jsonl");
    fixture(screen, 2, false);
    await writeFile(
      events,
      [
        { kind: "move", x: 0.44, y: 0.4, ms: 200 },
        { kind: "down", x: 0.5, y: 0.5, ms: 300 },
        { kind: "leave", ms: 750 },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
    );
    const take: StudioTake = { id: "take", screen, events, markers: [], ...(await inspectStudio(screen)) };
    const base = { take: "take", startMs: 0, endMs: 1000, rate: 1, zoom: { scale: 1.7, x: 0.5, y: 0.5 } };
    const { outputs, warnings } = await renderStudio({
      takes: [
        take,
        { ...take, id: "separate", cursorEmbedded: false },
        { ...take, id: "empty", events: join(dir, "absent"), cursorEmbedded: false },
      ],
      outputDir: join(dir, "export"),
      timeline: {
        aspect: "source",
        padding: 0,
        radius: 0,
        fps: 30,
        cursorScale: 3,
        clickSound: true,
        normalize: false,
        clips: [
          { ...base, id: "a", take: "separate" },
          { ...base, id: "b" },
          { ...base, id: "c", take: "empty" },
        ],
      },
    });
    expect(warnings).toEqual(expect.arrayContaining(["cursor_embedded", "cursor_unavailable"]));
    expect(pixel(outputs.master, 0.5, 132, 96)[0]).toBeLessThan(160);
    expect(pixel(outputs.master, 0.9, 132, 96)[0]).toBeGreaterThan(190);
    expect(pixel(outputs.master, 1.5, 132, 96)[0]).toBeGreaterThan(190);
    expect(pixel(outputs.master, 2.5, 132, 96)[0]).toBeGreaterThan(190);
    const sound = execFileSync(
      "ffmpeg",
      ["-v", "error", "-nostdin", "-i", outputs.master, "-vn", "-ac", "1", "-ar", "48000", "-f", "s16le", "-"],
      { timeout: 15000 },
    );
    const onset =
      new Int16Array(sound.buffer, sound.byteOffset, sound.length / 2).findIndex((x) => Math.abs(x) > 200) / 48000;
    expect(Math.abs(onset - 0.3)).toBeLessThan(0.01);
  }, 30000);

  it("animates a ripple press around the hotspot on the same output frame as the draft", async () => {
    const screen = join(dir, "press.mp4"),
      events = join(dir, "press.jsonl");
    fixture(screen, 1, false);
    await writeFile(
      events,
      [
        { kind: "move", ms: 0 },
        { kind: "down", ms: 400 },
        { kind: "up", ms: 450 },
      ]
        .map((e) => JSON.stringify({ ...e, x: 0.5, y: 0.5 }))
        .join("\n"),
    );
    const take = { id: "take", screen, events, cursorEmbedded: false, markers: [], ...(await inspectStudio(screen)) };
    const { outputs } = await renderStudio({
      takes: [take],
      outputDir: join(dir, "press-export"),
      timeline: {
        fps: 30,
        aspect: "source",
        padding: 0,
        radius: 0,
        cursorStyle: "rounded",
        cursorScale: 3.2,
        clickEffect: "ripple",
        clips: [{ id: "press", take: "take", startMs: 0, endMs: 1000, rate: 1 }],
      },
    });
    // The fixture is red. Count the dark arrow interior independently of
    // the expanding gold ring and white outline of the generated texture.
    const rgb = execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-nostdin",
        "-i",
        outputs.master,
        "-vf",
        "crop=48:48:116:78,format=rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { timeout: 15000 },
    );
    const area = (n: number) => {
      const start = n * 48 * 48 * 3;
      let count = 0;
      for (let i = start; i < start + 48 * 48 * 3; i += 3) {
        if (rgb[i]! < 70 && rgb[i + 1]! < 70 && rgb[i + 2]! < 70) count++;
      }
      return count;
    };
    // Maximum contraction is 100ms after the press, on frame 15.
    expect(area(15)).toBeGreaterThan(40);
    expect(area(15)).toBeLessThan(Math.min(area(14), area(16)));
    expect(area(18)).toBeGreaterThan(area(15) * 1.2);
  }, 30000);

  it("renders dynamic shapes, a loop to the first hotspot and no glyph or ripple on a hidden clip", async () => {
    const screen = join(dir, "source.mp4"),
      events = join(dir, "events.jsonl");
    fixture(screen, 3, false);
    await writeFile(
      events,
      [
        { ms: 0, x: 0.25, y: 0.5, kind: "move", shape: "text" },
        { ms: 500, x: 0.5, y: 0.5, kind: "move", shape: "hand" },
        { ms: 850, x: 0.8, y: 0.5, kind: "move", shape: "arrow" },
        { ms: 884, x: 0.84, y: 0.49, kind: "move", shape: "arrow" },
        { ms: 918, x: 0.88, y: 0.48, kind: "move", shape: "arrow" },
        { ms: 1020, x: 0.5, y: 0.5, kind: "down", shape: "hand" },
        { ms: 2000, x: 0.75, y: 0.5, kind: "move", shape: "arrow" },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
    );
    const take = { id: "take", screen, events, cursorEmbedded: false, markers: [], ...(await inspectStudio(screen)) };
    const { outputs } = await renderStudio({
      takes: [take],
      outputDir: join(dir, "out"),
      timeline: {
        fps: 30,
        aspect: "source",
        padding: 0,
        radius: 0,
        cursorScale: 4,
        cursorStyle: "rounded",
        cursorHideIdle: false,
        cursorEffects: { rotate: true, blur: 0.6, ending: "loop" },
        clickEffect: "ripple",
        clips: [
          { id: "a", take: "take", startMs: 0, endMs: 1000, rate: 1 },
          { id: "b", take: "take", startMs: 1000, endMs: 2000, rate: 1, cursorHidden: true },
          { id: "c", take: "take", startMs: 2000, endMs: 3000, rate: 1 },
        ],
      },
    });
    expect(pixel(outputs.master, 0.2, 64, 82)[0]).toBeLessThan(160);
    // The pointing hand has a light palm and dark rim over the red fixture.
    expect(pixel(outputs.master, 0.6, 132, 106)[1]).toBeGreaterThan(100);
    expect(pixel(outputs.master, 1.1, 128, 90)[1]).toBeLessThan(20);
    expect(pixel(outputs.master, 1.1, 132, 106)[0]).toBeGreaterThan(205);
    expect(pixel(outputs.master, 2.96, 64, 82)[0]).toBeLessThan(160);
  }, 30000);

  it("centers a separate cursor dot through zoom, then hides it after a second of still samples", async () => {
    const screen = join(dir, "silent.mp4"),
      events = join(dir, "dot.jsonl");
    fixture(screen, 2, false);
    await writeFile(
      events,
      [0, 550, 1000, 1500].map((ms) => JSON.stringify({ kind: "move", x: 0.5, y: 0.5, ms })).join("\n"),
    );
    const take: StudioTake = {
      id: "take",
      screen,
      events,
      cursorEmbedded: false,
      markers: [],
      ...(await inspectStudio(screen)),
    };
    const { outputs } = await renderStudio({
      takes: [take],
      outputDir: join(dir, "dot-export"),
      timeline: {
        aspect: "source",
        padding: 0,
        radius: 0,
        fps: 30,
        cursorScale: 4,
        cursorStyle: "dot",
        cursorHideIdle: true,
        clips: [{ id: "clip", take: "take", startMs: 0, endMs: 2000, rate: 1, zoom: { scale: 1.7, x: 0.5, y: 0.5 } }],
      },
    });
    for (const x of [122, 132]) expect(pixel(outputs.master, 0.8, x, 90)[0]).toBeLessThan(200);
    expect(pixel(outputs.master, 1.4, 128, 90)[0]).toBeGreaterThan(215);
  }, 30000);

  it("rejects playlists even when renamed with a media extension", async () => {
    const path = join(dir, "fake.mp4");
    await writeFile(path, "ffconcat version 1.0\nfile 'invalid.mp4'\n");
    await expect(inspectStudio(path)).rejects.toThrow("studio_ffprobe_failed");
  });
});
