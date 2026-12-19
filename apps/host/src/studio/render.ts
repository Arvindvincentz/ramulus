import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { type StudioProject, StudioTake, StudioTimeline, studioTimelineValid } from "@ramulus/core";
import { compose, type Plan, type Segment } from "./compose.ts";
import { captions, even, paintCaptions, srt } from "./layers.ts";
import { encode, fileInput, probe, waveform } from "./media.ts";
import { readPointer } from "./pointer.ts";
import { readStudioWallpaper } from "./wallpaper.ts";

interface Request {
  takes: StudioTake[];
  timeline: StudioTimeline;
  outputDir: string;
  signal?: AbortSignal | undefined;
}
type Outputs = NonNullable<StudioProject["outputs"]>;

export async function inspectStudio(
  path: string,
  signal?: AbortSignal,
): Promise<Pick<StudioTake, "durationMs" | "width" | "height" | "hasAudio" | "waveform">> {
  const job = { cwd: dirname(path), signal };
  const { durationMs, width, height, video, audio } = await probe(job, path);
  if (!video) throw new Error("studio_missing_screen");
  return {
    durationMs,
    width,
    height,
    hasAudio: !!audio,
    ...(audio ? { waveform: await waveform(job, path, durationMs) } : {}),
  };
}

function dimensions(aspect: StudioTimeline["aspect"], take: StudioTake) {
  const scale = Math.min(1, 3840 / Math.max(take.width, take.height), 2160 / Math.min(take.width, take.height));
  switch (aspect) {
    case "16:9":
      return { w: 1920, h: 1080 };
    case "9:16":
      return { w: 1080, h: 1920 };
    case "1:1":
      return { w: 1080, h: 1080 };
    case "source":
      return { w: even(take.width * scale), h: even(take.height * scale) };
  }
}

function planSegments(cwd: string, timeline: StudioTimeline, takes: StudioTake[]) {
  const byId = new Map(takes.map((t) => [t.id, t]));
  // Quantize cumulative time, never the individual clip lengths. A long list
  // of non-integer frame cuts should still finish within half a frame.
  let elapsedMs = 0;
  const { fps } = timeline;
  return timeline.clips.map((clip, i): Segment => {
    const take = byId.get(clip.take);
    if (!take) throw new Error("studio_unknown_take");
    const startFrame = Math.round((elapsedMs * fps) / 1000);
    elapsedMs += (clip.endMs - clip.startMs) / clip.rate;
    const endFrame = Math.round((elapsedMs * fps) / 1000);
    if (endFrame <= startFrame) throw new Error("studio_clip_too_short");
    const startMs = Math.round((startFrame * 1000) / fps),
      endMs = Math.round((endFrame * 1000) / fps);
    const cards = timeline.subtitles === false ? [] : captions(clip.caption ?? "", startMs, endMs, cwd);
    return { clip, take, startMs, frames: endFrame - startFrame, cards, file: `part${i}.mov` };
  });
}

async function prepare(request: Request, cwd: string): Promise<Plan> {
  const takes = request.takes.map((t) => StudioTake.parse(t));
  const timeline = StudioTimeline.parse(request.timeline);
  if (!studioTimelineValid(timeline, takes)) throw new Error("studio_invalid_timeline");
  const segments = planSegments(cwd, timeline, takes);
  const first = segments[0];
  if (!first) throw new Error("studio_empty_timeline");
  const plan: Plan = {
    cwd,
    signal: request.signal,
    timeline,
    segments,
    canvas: { x: 0, y: 0, ...dimensions(timeline.aspect, first.take) },
    warnings: new Set(),
    layers: new Set(),
    tracks: new Map(),
  };
  if (timeline.wallpaper)
    plan.wallpaper = await readStudioWallpaper(
      plan,
      timeline.wallpaper,
      plan.canvas.w,
      plan.canvas.h,
      timeline.wallpaperBlur,
    );
  for (const take of new Set(segments.map((s) => s.take))) {
    if (
      take.cursorEmbedded !== false &&
      ((timeline.cursorScale ?? 1) !== 1 ||
        (timeline.cursorStyle ?? "classic") !== "classic" ||
        timeline.cursorSmooth === false ||
        timeline.cursorHideIdle !== undefined)
    )
      plan.warnings.add("cursor_embedded");
    for (const path of [take.screen, take.mic, take.system, take.camera]) {
      if (path !== undefined && (!isAbsolute(path) || !(await stat(path)).isFile()))
        throw new Error("studio_invalid_path");
    }
    if (take.events) {
      if (!isAbsolute(take.events)) throw new Error("studio_invalid_path");
      try {
        plan.tracks.set(take.id, await readPointer(take.events));
      } catch {
        plan.warnings.add("clicks_unavailable");
      }
    }
    if (!plan.tracks.get(take.id)?.some((e) => e.kind !== "leave")) {
      if (take.cursorEmbedded === false) plan.warnings.add("cursor_unavailable");
      if (timeline.clickSound || (timeline.clickEffect && timeline.clickEffect !== "none"))
        plan.warnings.add("clicks_unavailable");
    }
  }
  return plan;
}

const NORMALIZE = "loudnorm=I=-16:TP=-1.5:LRA=11";

async function joinSegments(plan: Plan) {
  const list = plan.segments
    .map(({ file, frames }) => `file '${file}'\nduration ${frames / plan.timeline.fps}`)
    .join("\n");
  await writeFile(join(plan.cwd, "parts.ffconcat"), list);
  const input = ["-f", "concat", "-safe", "1", "-protocol_whitelist", "file", "-i", "parts.ffconcat"];
  const audio: string[] = [];
  if (plan.timeline.normalize !== false) {
    // The short-clip path in loudnorm can produce non-finite samples on
    // digital silence. Measure first and leave an ungated signal untouched.
    const { stderr } = await encode(
      plan,
      [...input, "-vn", "-af", `${NORMALIZE}:print_format=json`, "-f", "null", "-"],
      true,
    );
    const values = Object.fromEntries(
      Array.from(stderr.matchAll(/"([a-z_]+)"\s*:\s*"([^"]+)"/g), (m) => [m[1], Number(m[2])]),
    );
    const read = (key: string) => values[key];
    const i = read("input_i"),
      tp = read("input_tp"),
      lra = read("input_lra"),
      threshold = read("input_thresh"),
      offset = read("target_offset");
    if ([i, tp, lra, threshold, offset].every(Number.isFinite)) {
      audio.push(
        "-af",
        `${NORMALIZE}:measured_I=${i}:measured_TP=${tp}:measured_LRA=${lra}:measured_thresh=${threshold}:offset=${offset}:linear=true`,
      );
    }
  }
  await encode(plan, [
    ...input,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0",
    "-c:v",
    "copy",
    ...audio,
    "-c:a",
    "aac",
    "-ar",
    "48000",
    "-b:a",
    "192k",
    "-movflags",
    "+faststart",
    "master.mp4",
  ]);
}

async function review(plan: Plan, master: string, outputs: Outputs) {
  const { durationMs, width, height, audio, video } = await probe(plan, master);
  const expectedMs = Math.round((plan.segments.reduce((sum, s) => sum + s.frames, 0) * 1000) / plan.timeline.fps);
  if (
    video?.codec_name !== "h264" ||
    audio?.codec_name !== "aac" ||
    width !== plan.canvas.w ||
    height !== plan.canvas.h ||
    Math.abs(durationMs - expectedMs) > 80
  )
    throw new Error("studio_invalid_master");
  const skew = Math.round((Number(audio.duration) - Number(video.duration)) * 1000);
  if (!Number.isFinite(skew) || Math.abs(skew) > 80) plan.warnings.add("audio_duration_mismatch");
  const { stderr } = await checkAndPreview(plan, master, durationMs, outputs);
  const loudness = Number(stderr.match(/"input_i"\s*:\s*"([^"]+)"/)?.[1]);
  const peak = Number(stderr.match(/"input_tp"\s*:\s*"([^"]+)"/)?.[1]);
  const blackFrames = Array.from(stderr.matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g), (m) => [
    Number(m[1]),
    Number(m[2]),
  ]);
  if (blackFrames.length) plan.warnings.add("black_intervals");
  if (!Number.isFinite(loudness)) plan.warnings.add("silent_audio");
  else if (plan.timeline.normalize !== false && (Math.abs(loudness + 16) > 1 || peak > -1))
    plan.warnings.add("check_loudness");
  return {
    durationMs,
    expectedMs,
    width,
    height,
    streamLengthDifferenceMs: skew,
    integratedLufs: loudness,
    truePeakDbtp: peak,
    blackFrames,
  };
}

const previewLimit = 22 * 1024 * 1024;
function previewOutput(plan: Plan, durationMs: number, retry = false) {
  const { fps } = plan.timeline;
  const side = Math.min(960, Math.max(plan.canvas.w, plan.canvas.h));
  const budget = Math.floor(((previewLimit * 8) / durationMs) * 0.9) - 80;
  const kbps = Math.floor(Math.min(fps === 60 ? 2600 : 1700, budget) * (retry ? 0.65 : 1));
  if (kbps < 90) return [];
  return [
    "-vf",
    `scale=${side}:${side}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1,fps=${fps}`,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-threads",
    "2",
    "-b:v",
    `${kbps}k`,
    "-maxrate",
    `${kbps}k`,
    "-bufsize",
    `${kbps * 2}k`,
    "-c:a",
    "aac",
    "-b:a",
    "80k",
    "-movflags",
    "+faststart",
    join(plan.cwd, "preview.mp4"),
  ];
}

// Check encoded loudness and black intervals while generating the optional
// proxy from the same full decode. A failed proxy never skips master review.
async function checkAndPreview(plan: Plan, master: string, durationMs: number, outputs: Outputs) {
  const input = [...fileInput, "-threads", "2", "-i", master];
  const checks = [
    ...input,
    "-vf",
    "blackdetect=d=0.5:pic_th=0.98",
    "-af",
    `${NORMALIZE}:print_format=json`,
    "-f",
    "null",
    "-",
  ];
  const proxy = previewOutput(plan, durationMs);
  const path = join(plan.cwd, "preview.mp4");
  if (!proxy.length) {
    plan.warnings.add("preview_oversized");
    return encode(plan, checks, true);
  }
  let result: Awaited<ReturnType<typeof encode>>;
  try {
    result = await encode(plan, [...checks, ...proxy], true);
  } catch {
    plan.signal?.throwIfAborted();
    plan.warnings.add("preview_failed");
    return encode(plan, checks, true);
  }
  try {
    let { size } = await stat(path);
    if (size >= previewLimit) {
      const retry = previewOutput(plan, durationMs, true);
      if (retry.length) {
        await encode(plan, [...input, ...retry]);
        size = (await stat(path)).size;
      }
    }
    if (size < previewLimit) outputs.preview = path;
    else plan.warnings.add("preview_oversized");
  } catch {
    plan.signal?.throwIfAborted();
    plan.warnings.add("preview_failed");
  }
  return result;
}

async function deliver(plan: Plan, outputDir: string, started: number) {
  const master = join(plan.cwd, "master.mp4");
  const report = join(plan.cwd, "review.json");
  const cover = join(plan.cwd, "cover.png");
  const outputs: Outputs = { master, report, cover };
  const cards = plan.segments.flatMap((s) => s.cards);
  if (cards.length) {
    outputs.subtitles = join(plan.cwd, "subtitles.srt");
    await writeFile(outputs.subtitles, srt(cards));
    if (!(await paintCaptions(plan, cards))) {
      plan.warnings.add("captions_external");
      for (const segment of plan.segments) segment.cards = [];
    }
  }
  for (const [i, segment] of plan.segments.entries()) {
    plan.signal?.throwIfAborted();
    await compose(plan, i, segment);
  }
  await joinSegments(plan);
  const stats = await review(plan, master, outputs);
  await encode(plan, [...fileInput, "-i", master, "-frames:v", "1", cover]);
  if (plan.timeline.format === "gif") {
    const gif = join(plan.cwd, "master.gif");
    await encode(plan, [
      ...fileInput,
      "-i",
      master,
      "-vf",
      "fps=12,scale=800:800:force_original_aspect_ratio=decrease:flags=lanczos",
      "-loop",
      "0",
      gif,
    ]);
    outputs.master = gif;
    plan.warnings.add("gif_no_audio");
  }
  const warnings = [...plan.warnings];
  await writeFile(
    report,
    JSON.stringify(
      {
        ...stats,
        warnings,
        elapsedMs: Date.now() - started,
        subtitles: cards.length,
        clips: plan.segments.map(({ clip, startMs, frames, repositioned }) => ({
          id: clip.id,
          startMs,
          frames,
          repositioned,
        })),
      },
      null,
      2,
    ),
  );
  plan.signal?.throwIfAborted();
  for (const k of Object.keys(outputs) as (keyof Outputs)[]) {
    const path = outputs[k];
    if (path) {
      outputs[k] = join(outputDir, basename(path));
      await rename(path, outputs[k]);
    }
  }
  return { outputs, warnings };
}

// Host owns the workspace boundary and allocates a per-version output
// directory. Only validated artifacts escape the private staging directory.
export async function renderStudio(request: Request): Promise<{ outputs: Outputs; warnings: string[] }> {
  request.signal?.throwIfAborted();
  if (!isAbsolute(request.outputDir)) throw new Error("studio_invalid_path");
  const started = Date.now();
  await mkdir(request.outputDir, { recursive: true });
  const cwd = await mkdtemp(join(request.outputDir, ".studio-"));
  try {
    return await deliver(await prepare(request, cwd), request.outputDir, started);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
