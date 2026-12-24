import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type StudioClip,
  type StudioTake,
  type StudioTimeline,
  studioCursorSize,
  studioLoupeDiameter,
  studioRipple,
  studioZoomAt,
  studioZoomPlan,
} from "@ramulus/core";
import { personMatte } from "./cutout.ts";
import { type Box, cameraSurround, even, fitBox, frame, matte, type Subtitle } from "./layers.ts";
import { encode, fileInput, type MediaJob } from "./media.ts";
import { type ClipPointer, clipPointer, cursorAtlas, cursorImage, pointerLayers, type readPointer } from "./pointer.ts";
import { handTexture } from "./pointing-hand.ts";

export interface Segment {
  clip: StudioClip;
  take: StudioTake;
  startMs: number;
  frames: number;
  cards: Subtitle[];
  repositioned?: { x: number; y: number };
  file: string;
}

export interface Plan extends MediaJob {
  canvas: Box;
  wallpaper?: Buffer;
  timeline: StudioTimeline;
  segments: Segment[];
  warnings: Set<string>;
  tracks: Map<string, Awaited<ReturnType<typeof readPointer>>>;
  layers: Set<string>;
}

// FFmpeg samples a continuous curve on the output clock, after any trim
// and rate changes. The same endpoints and hold intervals drive the draft.
function zoomCurve(plan: Plan, index: number, segment: Segment) {
  const { clip } = segment;
  const { fps, motion } = plan.timeline;
  const curve = studioZoomPlan(clip, motion, plan.segments[index - 1]?.clip, plan.segments[index + 1]?.clip);
  if (!curve) return { progress: "0", x: "0.5", y: "0.5" };
  const { start, end, ease, instant, entering, exiting, blend } = curve;
  const now = `(on*1000/${fps})`;
  const smooth = (value: string) => `(0.5-0.5*cos(PI*clip(${value},0,1)))`;
  const up = entering ? `(${now}-${start})/${ease}` : "1";
  const down = exiting ? `(${end}-${now})/${ease}` : "1";
  const progress = instant ? `(gte(${now},${start})*lt(${now},${end}))` : smooth(`min(${up},${down})`);
  const axis = (from: number, at: number, to: number) => {
    const move = blend && from !== at ? `+(${at - from})*${smooth(`(${now}-${start})/${blend}`)}` : "";
    const pan = to !== at ? `+(${to - at})*${smooth(`(${now}-${start + blend})/${end - start - blend}`)}` : "";
    return `(${move ? from : at}${move}${pan})`;
  };
  return { progress, x: axis(curve.fromX, curve.x, curve.toX), y: axis(curve.fromY, curve.y, curve.toY) };
}

function drawMasks(clip: StudioClip) {
  return (clip.masks ?? []).map((m) => {
    const cover = m.kind === "cover";
    return `drawbox=x=floor(iw*${m.x}):y=floor(ih*${m.y}):w=ceil(iw*${m.width})+1:h=ceil(ih*${m.height})+1:color=${cover ? "black" : "0xFFCE60"}:t=${cover ? "fill" : 4}`;
  });
}

// FFmpeg sees only numeric expressions, fixed identifiers and local inputs.
// Keep text and all user paths outside the filter graph.
class Graph {
  args: string[] = [];
  filters: string[] = [];
  inputs = 0;
  input(path: string, startMs?: number) {
    if (startMs !== undefined) this.args.push(...fileInput, "-ss", String(startMs / 1000), "-noaccurate_seek");
    this.args.push("-threads", "2", "-i", path);
    return String(this.inputs++);
  }
  add(source: string, filter: string) {
    const tag = `s${this.filters.length}`;
    this.filters.push(`[${source}]${filter}[${tag}]`);
    return tag;
  }
  combine(a: string, b: string, filter: string) {
    return this.add(`${a}][${b}`, filter);
  }
}

function audioGraph(g: Graph, segment: Segment, fps: number, sounds: ClipPointer["clicks"]) {
  const { clip, take, frames } = segment;
  const samples = (frames * 48000) / fps;
  const audio = (src: string) => {
    const chain = [
      `atrim=start=0:end=${(clip.endMs - clip.startMs) / 1000}`,
      "aresample=48000:first_pts=0",
      "asetpts=PTS-STARTPTS",
      "aformat=channel_layouts=stereo",
    ];
    let rate = clip.rate;
    while (rate > 2) {
      chain.push("atempo=2");
      rate /= 2;
    }
    while (rate < 0.5) {
      chain.push("atempo=0.5");
      rate *= 2;
    }
    if (rate !== 1) chain.push(`atempo=${rate}`);
    return g.add(src, chain.join(","));
  };
  let a: string | undefined;
  if (!clip.muted) {
    if (take.mic) a = audio(`${g.input(take.mic, clip.startMs)}:a:0`);
    else if (take.hasAudio) a = audio("0:a:0");
    if (take.system) {
      const system = audio(`${g.input(take.system, clip.startMs)}:a:0`);
      a = a ? g.combine(a, system, "amix=inputs=2:duration=longest:weights='1 0.24':normalize=0") : system;
    }
  }
  if (!clip.muted && sounds.length) {
    // Synthesize a brief damped two-tone tap for each accepted button down.
    const labels = sounds.slice(0, 64).map((e, i) => {
      const delay = Math.round((e.ms - clip.startMs) / clip.rate);
      g.filters.push(
        `aevalsrc='0.052*exp(-160*t)*(sin(2*PI*1150*t)+sin(2*PI*2270*t))':s=48000:d=0.04,adelay=${delay},aformat=channel_layouts=stereo[tap${i}]`,
      );
      return `tap${i}`;
    });
    if (a) labels.unshift(a);
    a = g.add(labels.join("]["), `amix=inputs=${labels.length}:duration=longest:normalize=0`);
  }
  const silence = "anullsrc=r=48000:cl=stereo";
  // Segment boundaries are on the same frame grid as video. Keep PCM until
  // after concatenation to avoid an AAC encoder delay at every cut.
  g.filters.push(
    `${a ? `[${a}]apad=whole_len=${samples}` : silence},atrim=end_sample=${samples},asetpts=PTS-STARTPTS[a]`,
  );
}

async function rounded(g: Graph, plan: Plan, src: string, w: number, h: number, round: boolean) {
  const path = join(plan.cwd, `mask-${w}-${h}-${round}.pgm`);
  if (!plan.layers.has(path)) {
    await matte(path, w, h, round, plan.signal);
    plan.layers.add(path);
  }
  return g.combine(src, `${g.input(path)}:v`, "alphamerge");
}

async function ringImage(plan: Plan, size: number, lens: boolean) {
  const path = join(plan.cwd, `${lens ? "lens" : "click"}-${size}.pam`);
  if (!plan.layers.has(path)) {
    const pixels = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const d = Math.hypot(x - size / 2, y - size / 2) / size;
        if (lens) {
          if (d > 0.488 && d < 0.5) pixels.writeUInt32BE(0xffffffd9, 4 * (y * size + x));
        } else if (d < 0.49) pixels.writeUInt32BE(d > 0.455 ? 0xffc156ff : 0xffc15630, 4 * (y * size + x));
      }
    await writeFile(
      path,
      Buffer.concat([
        Buffer.from(`P7\nWIDTH ${size}\nHEIGHT ${size}\nDEPTH 4\nMAXVAL 255\nTUPLTYPE RGB_ALPHA\nENDHDR\n`),
        pixels,
      ]),
    );
    plan.layers.add(path);
  }
  return path;
}

async function pointer(g: Graph, plan: Plan, src: string, segment: Segment, track: ClipPointer) {
  const { timeline } = plan;
  const { clip, take } = segment;
  if (clip.cursorHidden || !timeline.clickEffect || timeline.clickEffect === "none") return src;
  const { clicks } = track;
  if (!clicks.length) return src;
  if (clicks.length > studioRipple.limit) plan.warnings.add("clicks_limited");
  const size = even(Math.max(12, Math.min(take.width, take.height) * 0.06));
  const path = await ringImage(plan, size, false);
  const ring = g.input(path);
  for (const click of clicks.slice(0, studioRipple.limit)) {
    const t = (click.ms - clip.startMs) / clip.rate / 1000;
    let effect = `${ring}:v`;
    if (timeline.clickEffect === "ripple") {
      effect = g.add(
        effect,
        `loop=loop=${Math.ceil(timeline.fps * 0.42)}:size=1:start=0,settb=AVTB,setpts=N/(${timeline.fps}*TB),format=rgba,fade=t=out:alpha=1:st=0.08:d=0.32,scale=w='2*trunc(${size}*(1.3-0.95*pow(1-clip(t/0.4,0,1),2))/2)':h=-2:eval=frame,setpts=PTS+${t}/TB`,
      );
    }
    src = g.combine(src, effect, `overlay=x=W*${click.x}-w/2:y=H*${click.y}-h/2:enable='between(t,${t},${t + 0.4})'`);
  }
  return src;
}

async function redraw(
  g: Graph,
  plan: Plan,
  src: string,
  segment: Segment,
  track: ClipPointer,
  box: Box,
  progress: string,
  index: number,
) {
  const { take, clip, frames } = segment;
  if (clip.cursorHidden || take.cursorEmbedded !== false || !track.events.length) return src;
  const size = studioCursorSize(take.width, take.height, box.w, plan.timeline.cursorScale);
  const { positions, transforms, tile, slots, rotating, blurring } = pointerLayers(
    track,
    clip,
    plan.timeline.fps,
    frames,
    take.width,
    take.height,
    plan.timeline,
    plan.tracks.get(take.id) ?? [],
    index,
    size,
  );
  if (!positions) return src;
  const file = join(
    plan.cwd,
    `pointer-${plan.timeline.cursorStyle ?? "classic"}-${size}-${tile}-${slots.join("-")}.pam`,
  );
  if (!plan.layers.has(file)) {
    await writeFile(
      file,
      tile === size
        ? cursorImage(size, plan.timeline.cursorStyle)
        : cursorAtlas(
            size,
            tile,
            slots,
            plan.timeline.cursorStyle,
            slots.includes("hand") ? await handTexture(plan, size) : undefined,
          ),
    );
    plan.layers.add(file);
  }
  await writeFile(join(plan.cwd, "cursor.cmd"), positions, { mode: 0o600 });
  const move = g.add(src, "sendcmd=f=cursor.cmd");
  let arrow = `${g.input(file)}:v`;
  const fps = plan.timeline.fps;
  const clock = `loop=loop=${frames - 1}:size=1,settb=1/${fps},setpts=N`;
  if (transforms) {
    await writeFile(join(plan.cwd, "motion.cmd"), transforms, { mode: 0o600 });
    const filters = [clock, "sendcmd=f=motion.cmd", `crop@glyph=w=${tile}:h=${tile}:x=0:y=0:exact=1`];
    if (rotating || blurring) {
      filters.push("format=gbrap", "premultiply=inplace=1");
      if (rotating) filters.push("rotate@tilt=angle=0:c=black@0");
      if (blurring) filters.push("dblur@motion=radius=0:angle=0");
      filters.push("unpremultiply=inplace=1");
    }
    arrow = g.add(arrow, filters.join(","));
  }
  const zoom = clip.zoom?.style !== "loupe" && clip.zoom && clip.zoom.scale > 1 ? clip.zoom : undefined;
  const presses =
    plan.timeline.clickEffect === "ripple" && plan.timeline.motion !== "instant"
      ? track.clicks.slice(0, studioRipple.limit)
      : [];
  if (zoom || presses.length) {
    // Resize the texture about its hotspot. The screen-space position
    // remains independent of zoom and click feedback.
    const curve = progress.replaceAll("on", `(t*${fps})`);
    const counterZoom = zoom ? `/(1+${zoom.scale - 1}*${curve})` : "";
    // Same bounded sine envelope as studioPressScale, in output seconds.
    const pulses = presses.map((click) => {
      const t = (click.ms - clip.startMs) / clip.rate / 1000;
      return `pow(sin(PI*clip((t-${t})/${studioRipple.pressSeconds},0,1)),2)`;
    });
    const press = pulses.length ? `*(1-${studioRipple.shrink}*min(1,${pulses.join("+")}))` : "";
    arrow = g.add(
      arrow,
      `${transforms ? "" : `${clock},`}scale=w='max(2,2*round(${tile / 2}${press}${counterZoom}))':h=-2:eval=frame`,
    );
  }
  return g.combine(move, arrow, "overlay@cursor=x=-4096:y=-4096:format=yuv444");
}

async function addZoom(
  g: Graph,
  plan: Plan,
  src: string,
  segment: Segment,
  box: Box,
  curve: ReturnType<typeof zoomCurve>,
) {
  const { progress, x, y } = curve;
  const { clip, take } = segment;
  const zoom = clip.zoom;
  const fitScreen = `scale=${box.w}:${box.h}:flags=lanczos,setsar=1`;
  if (!zoom || zoom.scale === 1) return g.add(src, fitScreen);
  const { fps } = plan.timeline;
  if (zoom.style === "loupe") {
    const d = studioLoupeDiameter(box.w, box.h);
    const clock = (expr: string) => expr.replaceAll("on", `(t*${fps})`);
    // Clamp the lens and its sampled region together. Near an edge, place
    // the same source point under the tip rather than letting the crop drift.
    const left = `clip(${box.w}*${clock(x)}-${d / 2},0,${box.w - d})`;
    const top = `clip(${box.h}*${clock(y)}-${d / 2},0,${box.h - d})`;
    const srcX = `(${clock(x)}*${box.w}*(1-${1 / zoom.scale})+${left}/${zoom.scale})*iw/${box.w}`;
    const srcY = `(${clock(y)}*${box.h}*(1-${1 / zoom.scale})+${top}/${zoom.scale})*ih/${box.h}`;
    g.filters.push(`[${src}]split[base][sample]`);
    const screen = g.add("base", fitScreen);
    const sample = g.add(
      "sample",
      `crop=w='max(2,iw*${d / box.w / zoom.scale})':h='max(2,ih*${d / box.h / zoom.scale})':x='${srcX}':y='${srcY}':exact=1,scale=${d}:${d}:flags=lanczos,setsar=1`,
    );
    const border = g.input(await ringImage(plan, d, true));
    const rimmed = g.combine(sample, `${border}:v`, "overlay");
    let lens = await rounded(g, plan, rimmed, d, d, true);
    if (plan.timeline.motion !== "instant") {
      const p = clock(progress);
      lens = g.add(lens, `scale=w='max(2,2*round(${d / 2}*(0.6+0.4*${p})))':h=-2:eval=frame`);
    }
    return g.combine(
      screen,
      lens,
      `overlay=x='${left}+(${d}-w)/2':y='${top}+(${d}-h)/2':enable='gt(${clock(progress)},0)'`,
    );
  }
  // zoompan rounds subsampled crop origins to even source pixels. Use a
  // full-chroma working plane to halve those jumps, and supersample small
  // sources within a fixed working-set bound before resampling the shot.
  const upscale = take.width * take.height <= 1300000 ? 2 : 1;
  const precision = upscale === 2 ? "scale=2*iw:2*ih:flags=lanczos,format=yuv444p," : "format=yuv444p,";
  return g.add(
    src,
    precision +
      `zoompan=z='1+${zoom.scale - 1}*${progress}':x='(iw-iw/zoom)*${x}':y='(ih-ih/zoom)*${y}':d=1:s=${box.w}x${box.h}:fps=${fps},setsar=1`,
  );
}

// Preserve explicit manual placements. For an unlocked default corner, move
// once at the cut if it would obscure a focus point or a confirmed click.
function safeCamera(
  plan: Plan,
  segment: Segment,
  box: Box,
  size: number,
  margin: number,
  cutout: boolean,
  track: ClipPointer,
) {
  const { clip } = segment;
  const target = clip.camera;
  if (!target) throw new Error("studio_camera_unavailable");
  const { w, h } = plan.canvas;
  const index = plan.segments.indexOf(segment);
  const previous = plan.segments[index - 1];
  const points = track.clicks.flatMap(({ x, y, ms }) => {
    // Also test the location the audience actually sees after the crop.
    const focus = studioZoomAt(
      clip,
      (ms - clip.startMs) / clip.rate,
      plan.timeline.motion,
      previous?.clip,
      plan.segments[index + 1]?.clip,
    );
    const mapped = { x: focus.x + (x - focus.x) * focus.scale, y: focus.y + (y - focus.y) * focus.scale };
    return clip.zoom?.style !== "loupe" && mapped.x >= 0 && mapped.x <= 1 && mapped.y >= 0 && mapped.y <= 1
      ? [{ x, y }, mapped]
      : [{ x, y }];
  });
  if (clip.zoom) {
    const z = clip.zoom;
    for (let k = 0; k <= 4; k++)
      points.push({ x: z.x + (((z.toX ?? z.x) - z.x) * k) / 4, y: z.y + (((z.toY ?? z.y) - z.y) * k) / 4 });
  }
  const clear = ({ x, y }: { x: number; y: number }) => {
    const left = margin + (w - size - 2 * margin) * x,
      top = cutout ? h - size : margin + (h - size - 2 * margin) * y;
    return points.every((p) => {
      const px = box.x + p.x * box.w,
        py = box.y + p.y * box.h;
      return px < left - margin || px > left + size + margin || py < top - margin || py > top + size + margin;
    });
  };
  // Stick with a safe alternate corner through related, uninterrupted
  // actions, so the presenter doesn't pop between corners at every cut.
  const auto = !clip.locked && target.x >= 0.95 && target.y >= 0.95;
  if (
    auto &&
    previous?.repositioned &&
    previous.clip.take === clip.take &&
    previous.clip.camera?.layout === target.layout &&
    previous.clip.endMs === clip.startMs &&
    clear(previous.repositioned)
  ) {
    segment.repositioned = previous.repositioned;
    return previous.repositioned;
  }
  if (clear(target)) return target;
  if (auto) {
    const other = [
      { x: 0, y: 1 },
      { x: 1, y: 0 },
      { x: 0, y: 0 },
    ].find(clear);
    if (other) {
      segment.repositioned = other;
      return other;
    }
  }
  plan.warnings.add("camera_overlap");
  return target;
}

async function cameraGraph(
  g: Graph,
  plan: Plan,
  segment: Segment,
  src: string,
  area: Box,
  box: Box,
  progress: string,
  track: ClipPointer,
) {
  const { clip, take } = segment,
    { canvas, timeline } = plan;
  const camera = clip.camera;
  if (!camera || camera.layout === "hidden") return src;
  if (!take.camera) {
    plan.warnings.add("camera_unavailable");
    return src;
  }
  const fill = camera.layout === "split" || camera.layout === "fullscreen";

  const size = even(Math.max(12, Math.min(canvas.w * camera.size, 0.92 * Math.min(canvas.w, canvas.h))));
  const w = fill ? area.w : size,
    h = fill ? area.h : size;
  const cameraAt = clip.startMs - (take.cameraOffsetMs ?? 0);
  if (cameraAt + clip.endMs - clip.startMs <= 0) return src;
  const cameraSource = g.input(take.camera, Math.max(0, cameraAt));
  // A camera opened after the screen has no earlier frames. Delay the overlay
  // without freezing its first image into the gap.
  const delay = Math.max(0, -cameraAt) / (1000 * clip.rate);
  const chain = [
    `settb=AVTB,setpts=PTS/${clip.rate},fps=${timeline.fps}:start_time=0,setpts=PTS+${delay}/TB`,
    `scale=${w}:${h}:force_original_aspect_ratio=increase`,
    `crop=${w}:${h}`,
    "setsar=1",
  ];
  if (camera.mirror) chain.push("hflip");
  let layer = g.add(`${cameraSource}:v:0`, chain.join(","));
  let x = String(area.x),
    y = String(area.y);
  if (!fill) {
    let mask: string | undefined;
    if (camera.layout === "cutout") {
      mask = await personMatte(plan, take.camera, Math.max(0, cameraAt), clip.rate, timeline.fps, segment.frames);
      if (!mask) plan.warnings.add("camera_cutout_fallback");
    }
    const gap = mask ? 0 : even(size * 0.12);
    const outer = size + gap * 2;
    if (mask) {
      const alpha = g.add(
        `${g.input(mask)}:v`,
        `fps=${timeline.fps},setpts=PTS+${delay}/TB,scale=${w}:${h},format=gray${camera.mirror ? ",hflip" : ""}`,
      );
      layer = g.combine(layer, alpha, "alphamerge=shortest=1");
    } else {
      layer = await rounded(g, plan, layer, w, h, camera.round ?? false);
      const surround = join(plan.cwd, `camera-${size}-${camera.round ?? false}.pam`);
      if (!plan.layers.has(surround)) {
        await cameraSurround(surround, size, gap, camera.round ?? false, timeline.shadow ?? 0.48, plan.signal);
        plan.layers.add(surround);
      }
      layer = g.add(layer, `format=rgba,pad=${outer}:${outer}:${gap}:${gap}:color=black@0`);
      layer = g.combine(layer, `${g.input(surround)}:v`, "overlay=format=auto");
    }
    if (clip.zoom && clip.zoom.scale > 1) {
      const curve = progress.replaceAll("on", `(t*${timeline.fps})`);
      const shrink = 1 - (camera.zoomFactor ?? 0.67);
      layer = g.add(layer, `scale=w='max(2,2*round(${outer / 2}*(1-${shrink}*${curve})))':h=-2:eval=frame`);
    }
    const margin = even(0.025 * Math.min(canvas.w, canvas.h));
    const anchor = safeCamera(plan, segment, box, size, margin, !!mask, track);
    x = `${margin}+(W-w-${margin * 2})*${anchor.x}+w*(${((anchor.x * 2 - 1) * gap) / outer})`;
    y = mask ? "H-h" : `${margin}+(H-h-${margin * 2})*${anchor.y}+h*(${((anchor.y * 2 - 1) * gap) / outer})`;
  }
  return g.combine(src, layer, `overlay=x='${x}':y='${y}':repeatlast=0:eof_action=pass`);
}

export async function compose(plan: Plan, index: number, segment: Segment) {
  const { clip, take, frames } = segment;
  const { canvas, timeline } = plan;
  const { w, h } = canvas;
  const { fps } = timeline;
  const curve = zoomCurve(plan, index, segment);
  const { progress } = curve;
  const screenArea = { ...canvas },
    faceArea = { ...canvas };
  if (clip.camera?.layout === "split" && take.camera) {
    if (w >= h) {
      screenArea.w = even(w * 0.66);
      faceArea.x = screenArea.w;
      faceArea.w = w - faceArea.x;
    } else {
      screenArea.h = even(h * 0.66);
      faceArea.y = screenArea.h;
      faceArea.h = h - faceArea.y;
    }
  }
  const box = fitBox(take.width, take.height, screenArea, timeline.padding ?? 0.05);
  const g = new Graph();
  g.input(take.screen, clip.startMs);
  // Keep keyframe preroll so an idle VFR desktop has a valid image at
  // the requested in-point. Resample by PTS before applying frame curves.
  let src = g.add(
    "0:v:0",
    [
      "settb=AVTB",
      `setpts=PTS/${clip.rate}`,
      `fps=${fps}:start_time=0`,
      `tpad=stop_mode=clone:stop=${frames}`,
      `trim=end_frame=${frames}`,
      "setpts=PTS-STARTPTS",
      ...drawMasks(clip),
    ].join(","),
  );
  const track = clipPointer(plan.tracks.get(take.id) ?? [], clip);
  src = await pointer(g, plan, src, segment, track);
  src = await redraw(g, plan, src, segment, track, box, progress, index);
  src = await addZoom(g, plan, src, segment, box, curve);
  if (box.w !== w || box.h !== h || timeline.radius !== 0) {
    src = g.add(src, `pad=${w}:${h}:${box.x}:${box.y}`);
    const path = join(plan.cwd, `frame-${box.x}-${box.y}-${box.w}-${box.h}.pam`);
    if (!plan.layers.has(path)) {
      await frame(path, canvas, box, timeline, plan.wallpaper, plan.signal);
      plan.layers.add(path);
    }
    src = g.combine(src, `${g.input(path)}:v`, "overlay");
  }
  src = await cameraGraph(g, plan, segment, src, faceArea, box, progress, track);
  const width = even(Math.min(w * 0.84, h * 0.9));
  // Prefer the lower safe area. Switch edges only when the rendered text
  // would actually compete with the speaker or a bottom-screen focus.
  const camera = clip.camera;
  const anchor = segment.repositioned ?? camera;
  const presenter = !!(take.camera && camera && camera.layout !== "hidden" && camera.layout !== "fullscreen");
  const bottomFocus = clip.zoom && (clip.zoom.y > 0.75 || (clip.zoom.toY ?? 0) > 0.75);
  const glyphs = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const units = (line: string) =>
    [...glyphs.segment(line)].reduce((v, { segment: s }) => v + (s.charCodeAt(0) < 128 ? 0.64 : 1), 0);
  const textWidth = Math.min(
    width,
    width * (0.05 + 0.044 * Math.max(0, ...segment.cards.flatMap((c) => c.lines.map(units)))),
  );
  const presenterOverlap =
    presenter &&
    camera &&
    anchor &&
    anchor.y > 0.5 &&
    (camera.layout === "split" ||
      Math.abs(anchor.x - 0.5) * (w - camera.size * w - 0.05 * Math.min(w, h)) <
        (textWidth + camera.size * w) / 2 + width * 0.03);
  const upper = !!bottomFocus || (presenterOverlap && !(clip.zoom && clip.zoom.y < 0.25));
  for (const card of segment.cards) {
    const caption = g.add(`${g.input(card.file)}:v`, `scale=${width}:-2:flags=lanczos`);
    const begin = (card.startMs - segment.startMs) / 1000;
    const end = (card.endMs - segment.startMs) / 1000;
    src = g.combine(
      src,
      caption,
      `overlay=x=(W-w)/2:y=${upper ? "H*0.08" : "H*0.92-h"}:enable='gte(t,${begin})*lt(t,${end})'`,
    );
  }
  audioGraph(g, segment, fps, timeline.clickSound ? track.clicks : []);
  await encode(plan, [
    ...g.args,
    "-filter_complex",
    g.filters.join(";"),
    "-map",
    `[${src}]`,
    "-map",
    "[a]",
    "-pix_fmt",
    "yuv420p",
    "-c:v",
    "libx264",
    "-threads",
    "3",
    "-preset",
    "veryfast",
    "-crf",
    "17",
    "-c:a",
    "pcm_s16le",
    "-map_metadata",
    "-1",
    "-map_chapters",
    "-1",
    segment.file,
  ]);
}
