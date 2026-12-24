// Studio persists source time in milliseconds. All content coordinates are normalized.
import { z } from "zod";
import { artPalettes, artPreview, isStudioArt } from "./studio-art.ts";

export { isStudioArt, studioArtSampler } from "./studio-art.ts";
export {
  type CursorGlyph as StudioCursorGlyph,
  type CursorPose as StudioCursorPose,
  type Point as StudioPointerPoint,
  parseStudioPointer,
  type Sample as StudioPointerSample,
  studioClipPointer,
  studioCursorMotion,
  studioCursorSize,
  studioPointerLimit,
  studioPointerSampler,
  studioPressScale,
  studioRipple,
} from "./studio-pointer.ts";

const ms = z.number().finite().min(0).max(86400000);
const unit = z.number().min(0).max(1);
const pos = { x: unit, y: unit };
const rect = z.object({ ...pos, width: unit.positive(), height: unit.positive() }).strict();
const inside = (r: z.infer<typeof rect>) => r.x + r.width <= 1.000001 && r.y + r.height <= 1.000001;
const fps = z.union([z.literal(30), z.literal(60)]);
const key = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const path = z.string().min(1).max(2048);
const agentId = z.string().min(1).max(180).optional();
const title = z.string().trim().min(1).max(160).optional();
export const StudioLayout = z.enum(["overlay", "hidden", "split", "fullscreen", "cutout"]);
export type StudioLayout = z.infer<typeof StudioLayout>;
export const StudioClip = z
  .object({
    id: key,
    take: key,
    startMs: ms,
    endMs: ms,
    rate: z.number().min(0.25).max(16),
    muted: z.boolean().optional(),
    cursorHidden: z.boolean().optional(),
    cursorRaw: z.boolean().optional(),
    caption: z.string().max(1200).optional(),
    reason: z.string().max(1000).optional(),
    locked: z.boolean().optional(),
    camera: z
      .object({
        layout: StudioLayout,
        ...pos,
        size: unit.positive(),
        round: z.boolean().optional(),
        mirror: z.boolean().optional(),
        zoomFactor: unit.optional(),
      })
      .strict()
      .optional(),
    zoom: z
      .object({
        scale: z.number().min(1).max(6),
        toX: unit.optional(),
        toY: unit.optional(),
        ...pos,
        startMs: ms.optional(),
        endMs: ms.optional(),
        style: z.enum(["classic", "loupe", "instant"]).optional(),
      })
      .strict()
      .optional(),
    masks: z
      .array(rect.extend({ kind: z.enum(["cover", "highlight"]) }).refine(inside))
      .max(32)
      .optional(),
  })
  .strict()
  .refine(
    (c) =>
      c.startMs < c.endMs &&
      (!c.zoom ||
        ((c.zoom.startMs ?? 0) < (c.zoom.endMs ?? (c.endMs - c.startMs) / c.rate) &&
          (c.zoom.endMs ?? 0) <= (c.endMs - c.startMs) / c.rate + 0.001)),
  );
export type StudioClip = z.infer<typeof StudioClip>;
export const StudioCursorStyle = z.enum(["classic", "rounded", "dot", "sunny", "white"]);
export type StudioCursorStyle = z.infer<typeof StudioCursorStyle>;

// Coordinates in the 100 × 100 texture. A rounded polygon also gives both
// renderers the same shape at small scales. The dot anchors at its center.
type CursorShape = {
  path: readonly (readonly [number, number])[];
  fill: string;
  outline: string;
  hotspot: number;
};
const arrow = [
  [8, 8],
  [12, 76],
  [29, 58],
  [46, 89],
  [60, 82],
  [43, 51],
  [71, 49],
] as const;
export const studioCursorShapes: Record<StudioCursorStyle, CursorShape> = {
  classic: {
    path: [
      [0, 0],
      [9, 80],
      [28, 60],
      [48, 96],
      [64, 88],
      [44, 52],
      [75, 49],
    ],
    fill: "#171717",
    outline: "#ffffff",
    hotspot: 0,
  },
  rounded: {
    path: [
      [9, 8],
      [8, 12],
      [8, 72],
      [10, 77],
      [15, 78],
      [29, 66],
      [42, 88],
      [47, 91],
      [53, 91],
      [59, 87],
      [60, 82],
      [49, 59],
      [67, 59],
      [72, 56],
      [72, 51],
      [14, 8],
    ],
    fill: "#14151a",
    outline: "#ffffff",
    hotspot: 8,
  },
  dot: { path: [], fill: "#6b7081", outline: "#ffffff", hotspot: 50 },
  sunny: {
    path: [
      [9, 9],
      [28, 80],
      [40, 57],
      [66, 85],
      [79, 72],
      [51, 46],
      [77, 36],
    ],
    fill: "#ffdd38",
    outline: "#e35e25",
    hotspot: 9,
  },
  white: { path: arrow, fill: "#ffffff", outline: "#171720", hotspot: 8 },
};

// The Host can supply its standard system hand for this session. It is
// never part of a take, a saved edit or an agent's project data.
export const StudioPointingHand = z.object({
  png: z
    .string()
    .min(12)
    .max(96_000)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  width: z.number().int().min(8).max(512),
  height: z.number().int().min(8).max(512),
  x: unit,
  y: unit,
});
export type StudioPointingHand = z.infer<typeof StudioPointingHand>;

// AppKit includes the shadow and transparent margins in the nominal size.
// Fit the whole bitmap in the centered atlas tile, even for off-center tips.
export function studioHandFrame(hand: StudioPointingHand, size: number) {
  const span = size * Math.min(1.25, 1.15 / Math.max(hand.x, 1 - hand.x, hand.y, 1 - hand.y));
  const scale = span / Math.max(hand.width, hand.height);
  const width = Math.max(1, Math.round(hand.width * scale)),
    height = Math.max(1, Math.round(hand.height * scale));
  return { width, height, x: Math.round(width * hand.x), y: Math.round(height * hand.y) };
}

// Original fallback art, sampled once so SVG and the offline rasterizer
// share the rounded silhouette, finger spacing and index fingertip.
function handOutline() {
  const points: [number, number][] = [[38, 10]];
  function curve(cx: number, cy: number, x: number, y: number) {
    const [sx, sy] = points[points.length - 1] ?? [38, 10];
    for (let i = 1; i <= 5; i++) {
      const t = i / 5,
        u = 1 - t;
      points.push([u * u * sx + 2 * u * t * cx + t * t * x, u * u * sy + 2 * u * t * cy + t * t * y]);
    }
  }
  curve(44, 9, 45, 17);
  points.push([48, 39]);
  curve(49, 32, 55, 33);
  curve(61, 33, 61, 42);
  curve(63, 36, 68, 37);
  curve(74, 37, 75, 47);
  curve(76, 42, 81, 43);
  curve(87, 44, 87, 54);
  points.push([87, 62]);
  curve(86, 77, 78, 85);
  curve(73, 91, 60, 91);
  curve(45, 92, 36, 84);
  curve(28, 78, 15, 59);
  curve(9, 49, 17, 46);
  curve(22, 44, 28, 51);
  points.push([35, 58], [31, 18]);
  curve(30, 11, 38, 10);
  points.pop();
  return points;
}
export const studioSystemCursors = {
  hand: {
    tip: [38, 12],
    path: handOutline(),
    fill: "#fffefd",
    outline: "#182027",
    stroke: 5,
    folds: [
      [48, 57, 50, 72],
      [60, 55, 61, 71],
      [73, 56, 72, 69],
    ],
  },
  text: {
    tip: [50, 50],
    path: [
      [27, 6],
      [43, 6],
      [50, 10],
      [57, 6],
      [73, 6],
      [73, 18],
      [61, 18],
      [58, 21],
      [58, 79],
      [61, 82],
      [73, 82],
      [73, 94],
      [57, 94],
      [50, 90],
      [43, 94],
      [27, 94],
      [27, 82],
      [39, 82],
      [42, 79],
      [42, 21],
      [39, 18],
      [27, 18],
    ],
  },
} as const;

export const StudioTimeline = z
  .object({
    clips: z.array(StudioClip).max(2000),
    aspect: z.enum(["16:9", "9:16", "1:1", "source"]),
    fps,
    background: z
      .string()
      .regex(/^#[a-fA-F0-9]{6}$/)
      .optional(),
    wallpaper: path.optional(),
    wallpaperBlur: z.number().min(0).max(48).optional(),
    backdrop: z
      .enum([
        "mint",
        "dusk",
        "apricot",
        "ocean",
        "graphite",
        "glow",
        "waves",
        "ribbons",
        "solid",
        ...(Object.keys(artPalettes) as (keyof typeof artPalettes)[]),
      ])
      .optional(),
    motion: z.enum(["smooth", "focused", "instant"]).optional(),
    shadow: unit.optional(),
    padding: z.number().min(0).max(0.2).optional(),
    radius: z.number().min(0).max(120).optional(),
    subtitles: z.boolean().optional(),
    normalize: z.boolean().optional(),
    clickSound: z.boolean().optional(),
    cursorScale: z.number().min(0.5).max(4).optional(),
    cursorStyle: StudioCursorStyle.optional(),
    cursorSmooth: z.boolean().optional(),
    cursorHideIdle: z.boolean().optional(),
    cursorEffects: z
      .object({
        followShape: z.boolean().optional(),
        smoothing: z.enum(["light", "balanced", "strong"]).optional(),
        rotate: z.boolean().optional(),
        blur: unit.optional(),
        ending: z.enum(["freeze", "loop"]).optional(),
      })
      .strict()
      .optional(),
    clickEffect: z.enum(["none", "circle", "ripple"]).optional(),
    format: z.enum(["mp4", "gif"]).optional(),
  })
  .strict()
  .refine((t) => t.clips.length === new Set(t.clips.map((c) => c.id)).size);
export type StudioTimeline = z.infer<typeof StudioTimeline>;
export const StudioTake = z.object({
  id: key,
  screen: path,
  mic: path.optional(),
  camera: path.optional(),
  cameraCutout: z.boolean().optional(),
  cameraOffsetMs: z.number().int().min(-120000).max(120000).optional(),
  system: path.optional(),
  events: path.optional(),
  cursorEmbedded: z.boolean().optional(),
  screenStartedAtMs: z.number().optional(),
  durationMs: ms,
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  hasAudio: z.boolean(),
  markers: z.array(ms),
  waveform: z.array(z.number()).optional(),
});
export type StudioTake = z.infer<typeof StudioTake>;
export const StudioAsset = z.object({
  id: key,
  name: z.string().min(1).max(255),
  mime: z.string().min(1).max(160),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  size: z.number().int().nonnegative(),
  importedAt: z.number().finite(),
  kind: z.enum(["image", "video", "audio", "other"]),
  path: path,
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  durationMs: ms.optional(),
  hasAudio: z.boolean().optional(),
  referencedBy: z.number().int().nonnegative(),
});
export type StudioAsset = z.infer<typeof StudioAsset>;
export const StudioAssetList = z.object({ assets: z.array(StudioAsset) });
export type StudioAssetList = z.infer<typeof StudioAssetList>;
export const StudioSpeech = z.object({ take: key, startMs: ms, endMs: ms, text: z.string() });
export type StudioSpeech = z.infer<typeof StudioSpeech>;
const version = z.number().int().nonnegative();
export const StudioProject = z.object({
  id: key,
  workspaceId: z.string(),
  title: z.string(),
  updatedAt: z.number(),
  status: z.enum(["ready", "recording", "paused", "processing", "review", "complete", "failed", "cancelled"]),
  version,
  takes: z.array(StudioTake),
  speech: z.array(StudioSpeech),
  timeline: StudioTimeline,
  sessionId: z.string().optional(),
  captureStartedAt: z.number().optional(),
  pendingRecording: path.optional(),
  markers: z.array(ms),
  agentId,
  spokenMarkers: z.boolean().optional(),
  error: z.string().optional(),
  progress: z.string().optional(),
  outputs: z
    .object({
      master: path,
      preview: path.optional(),
      cover: path.optional(),
      subtitles: path.optional(),
      report: path.optional(),
    })
    .optional(),
  warnings: z.array(z.string()),
});
export type StudioProject = z.infer<typeof StudioProject>;
export const StudioCapture = z
  .object({
    spokenMarkers: z.boolean().optional(),
    separateCursor: z.boolean().optional(),
    targetId: z.string().min(1).max(160),
    microphone: z.boolean(),
    camera: z.boolean(),
    applicationAudio: z.boolean().optional(),
    notesWindowId: z.number().int().positive().max(4294967295).optional(),
    cameraCutout: z.boolean().optional(),
    controlsWindowId: z.number().int().positive().max(4294967295).optional(),
    cameraWindowId: z.number().int().positive().max(4294967295).optional(),
    systemAudio: z.boolean(),
    fps,
    region: rect.refine(inside).optional(),
  })
  .strict();
export type StudioCapture = z.infer<typeof StudioCapture>;
export const StudioRequest = z.discriminatedUnion("action", [
  z.object({ action: z.literal("scan"), autoEdit: z.boolean().optional() }).strict(),
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("get"), id: key, version: version.optional() }).strict(),
  z
    .object({
      action: z.literal("import"),
      screen: path,
      subtitles: path.optional(),
      mic: path.optional(),
      camera: path.optional(),
      system: path.optional(),
      title,
      agentId,
    })
    .strict(),
  z.object({ action: z.literal("start"), capture: StudioCapture, title, agentId }).strict(),
  z.object({ action: z.literal("resume"), id: key, capture: StudioCapture }).strict(),
  z.object({ action: z.enum(["pause", "mark", "cancel"]), id: key }).strict(),
  z.object({ action: z.literal("stop"), id: key, autoEdit: z.boolean(), agentId }).strict(),
  z.object({ action: z.literal("analyze"), id: key, agentId, instructions: z.string().max(4000).optional() }).strict(),
  z.object({ action: z.enum(["save", "render"]), id: key, version, timeline: StudioTimeline }).strict(),
]);
export type StudioRequest = z.infer<typeof StudioRequest>;
export const StudioResult = z.object({
  projects: z.array(StudioProject),
  scan: z.object({ skipped: z.number(), failed: z.number() }).optional(),
  capabilities: z.object({
    controlsExclusion: z.boolean().optional(),
    cameraCutout: z.boolean().optional(),
    cameraMp4: z.boolean().optional(),
    applicationAudio: z.boolean().optional(),
    cursorEvents: z.boolean().optional(),
    cursorEffects: z.boolean().optional(),
    pointingHand: StudioPointingHand.optional(),
    microphone: z.boolean(),
    camera: z.boolean(),
    systemAudio: z.boolean(),
    region: z.boolean(),
    recording: z.boolean(),
  }),
});
export type StudioResult = z.infer<typeof StudioResult>;

export const studioRoute = (workspaceId: string) => `/api/workspaces/${encodeURIComponent(workspaceId)}/studio`;
export const studioAssetsRoute = (workspaceId: string) =>
  `/api/workspaces/${encodeURIComponent(workspaceId)}/studio/assets`;
export function studioDuration(t: StudioTimeline) {
  return t.clips.reduce((s, c) => s + (c.endMs - c.startMs) / c.rate, 0);
}
export function studioSourceAt(t: StudioTimeline, at: number) {
  if (at < 0) return null;
  for (const c of t.clips) {
    const duration = (c.endMs - c.startMs) / c.rate;
    if (at < duration) return { clip: c.id, take: c.take, ms: c.startMs + at * c.rate };
    at -= duration;
  }
  return null;
}
export function studioTimelineValid(t: StudioTimeline, takes: StudioTake[]) {
  const span = studioDuration(t);
  return (
    t.clips.length > 0 &&
    span <= 86400000 &&
    t.clips.every((c) => takes.some((take) => take.id === c.take && c.endMs <= take.durationMs))
  );
}

// The two endpoints and center define a vertical gradient with soft
// highlights in the upper-left and lower-right. Colors are shared by the
// on-screen draft, the preset chips and the rasterized export frame.
export const studioPalettes = {
  ...artPalettes,
  mint: ["#9acfb9", "#73a8a0", "#386977", "#fff1cc", "#8fb1de"],
  dusk: ["#ada5d9", "#8a82bd", "#484671", "#ffd5cc", "#829bde"],
  apricot: ["#f3ce9d", "#dfa189", "#a35c68", "#fff3c3", "#b080bb"],
  ocean: ["#7cb0ed", "#6f98d9", "#275382", "#bdf1e7", "#a7a4df"],
  glow: ["#cc8bba", "#9066bb", "#373481", "#f6a493", "#708bff"],
  waves: ["#a9e1e9", "#69b7cf", "#246bb8", "#fff7d1", "#80d3cf"],
  ribbons: ["#9672ba", "#6657ae", "#362d78", "#f1cbbb", "#ee93b8"],
  graphite: ["#4a5364", "#303748", "#131926", "#797383", "#465e73"],
} as const;

type Background = Pick<StudioTimeline, "background" | "backdrop">;
export function studioBackdropPreset(t: Background) {
  return t.backdrop ?? (t.background ? "solid" : "mint");
}

export function studioBackdrop(t: Background) {
  const name = studioBackdropPreset(t);
  if (name === "solid") return t.background ?? "#557e79";
  if (isStudioArt(name)) return artPreview(name);
  const [top, mid, bottom, a, b] = studioPalettes[name];
  const wash = `radial-gradient(ellipse 85% 95% at 12% -5%, ${a}b3, transparent), radial-gradient(ellipse 62% 105% at 100% 92%, ${b}8c, transparent), linear-gradient(${top}, ${mid} 54%, ${bottom})`;
  if (name === "glow")
    return `radial-gradient(ellipse 69% 63% at 78% -6%, #fffcbcd9, transparent), radial-gradient(ellipse 38% 72% at 6% 97%, #ff829bc4, transparent), ${wash}`;
  if (name === "waves")
    return `radial-gradient(ellipse 89% 86% at 76% 133%, #224688c9, #3a65a1a6 99.5%, #bdeef066 99.9%, transparent 100.3%), radial-gradient(ellipse 107% 105% at 60% 120%, #3d83bba6, #54b4ce66 99.5%, #e8f9ff85 99.9%, transparent 100.3%), ${wash}`;
  if (name === "ribbons")
    return `linear-gradient(to bottom right, transparent 22%, #fbf7ff66 32%, #fff7 32.3%, #4a266922 33%, transparent 38%, transparent 53%, #facfcb55 67%, #ffedecac 67.2%, #29216245 67.8%, transparent 74%), ${wash}`;
  return wash;
}

export function studioShadow(t: Pick<StudioTimeline, "shadow">) {
  const intensity = t.shadow ?? 0.48;
  return `0 12px 28px rgba(12,19,37,${0.55 * intensity}),0 3px 7px rgba(12,19,37,${0.24 * intensity}), inset 0 0 0 1px rgba(255,255,255,.35)`;
}

type Motion = StudioTimeline["motion"];
const outputMs = (c: StudioClip) => (c.endMs - c.startMs) / c.rate;

function connectedZoom(prev: StudioClip | undefined, next: StudioClip | undefined) {
  if (
    !prev?.zoom ||
    !next?.zoom ||
    prev.take !== next.take ||
    prev.zoom.scale !== next.zoom.scale ||
    (prev.zoom.style ?? "classic") !== (next.zoom.style ?? "classic") ||
    next.zoom.startMs ||
    (prev.zoom.endMs ?? Infinity) < outputMs(prev) - 0.001
  )
    return false;
  return true;
}

// Adjacent magnifications on the same take retain scale. Interpolate to
// the next target instead of flashing a full-width frame at the seam.
export function studioZoomPlan(c: StudioClip, motion: Motion, prev?: StudioClip, next?: StudioClip) {
  const z = c.zoom;
  if (!z) return null;
  const start = z.startMs ?? 0,
    end = z.endMs ?? outputMs(c),
    span = end - start;
  const entering = !connectedZoom(prev, c);
  const exiting = !connectedZoom(c, next);
  const instant = z.style === "instant" || motion === "instant";
  const ease = Math.min(motion === "focused" ? 320 : 540, span / 2);
  const from = entering || !prev?.zoom || instant ? null : prev.zoom;
  return {
    start,
    end,
    entering,
    exiting,
    instant,
    ease,
    scale: z.scale,
    x: z.x,
    y: z.y,
    fromX: from?.toX ?? from?.x ?? z.x,
    fromY: from?.toY ?? from?.y ?? z.y,
    toX: z.toX ?? z.x,
    toY: z.toY ?? z.y,
    blend: from ? Math.min(ease, span * 0.33) : 0,
  };
}

function smooth(t: number) {
  const u = Math.min(1, Math.max(0, t));
  return 0.5 - 0.5 * Math.cos(Math.PI * u);
}
export function studioZoomAt(c: StudioClip, timeMs: number, motion?: Motion, prev?: StudioClip, next?: StudioClip) {
  const plan = studioZoomPlan(c, motion, prev, next);
  if (!plan) return { scale: 1, x: 0.5, y: 0.5, progress: 0 };
  const { start, end, ease, instant, entering, exiting, blend } = plan;
  const progress =
    timeMs < start || timeMs >= end
      ? 0
      : instant
        ? 1
        : smooth(Math.min(entering ? (timeMs - start) / ease : 1, exiting ? (end - timeMs) / ease : 1));
  const move = blend ? smooth((timeMs - start) / blend) : 1;
  const pan = smooth((timeMs - start - blend) / (end - start - blend));
  return {
    scale: 1 + (plan.scale - 1) * progress,
    progress,
    x: plan.fromX + (plan.x - plan.fromX) * move + (plan.toX - plan.x) * pan,
    y: plan.fromY + (plan.y - plan.fromY) * move + (plan.toY - plan.y) * pan,
  };
}

// Keep the entire lens in the screen plane. When its center has to move
// away from an edge, keep the sampled point under the same hotspot.
export function studioLoupeDiameter(width: number, height: number) {
  return Math.max(2, 2 * Math.floor((Math.min(width, height) * 0.43) / 2));
}

export function studioLoupeFrame(width: number, height: number, focus: { x: number; y: number }, scale: number) {
  const diameter = studioLoupeDiameter(width, height);
  const axis = (fraction: number, extent: number) => {
    const at = fraction * extent;
    const offset = Math.max(0, Math.min(extent - diameter, at - diameter / 2));
    return { center: (offset + diameter / 2) / extent, source: at + (offset - at) / scale };
  };
  const x = axis(focus.x, width),
    y = axis(focus.y, height);
  return {
    x: x.center,
    y: y.center,
    width: diameter / width,
    crop: { x: x.source, y: y.source, size: diameter / scale },
  };
}
