import type { Rectangle } from "electron";
export interface StudioTargetCard {
  id: string;
  label: string;
  kind: "window" | "display";
  appName?: string | null;
  displayId?: number | null;
  bounds: Rectangle;
  onCurrentSpace?: boolean | null;
}
export type PickRegion = { x: number; y: number; width: number; height: number };
export interface PickerState {
  targets: StudioTargetCard[];
  workspace: string;
  selected: string | null;
  region?: PickRegion;
  fps: 30 | 60;
  delay: number;
  mic: boolean;
  micLabel: string;
  spoken: boolean;
  canCursor: boolean;
  separateCursor: boolean;
  cameras: { id: string; label: string }[];
  cameraId: string;
  resolution: number;
  cameraActual: string;
  camera: boolean;
  system: boolean;
  applicationAudio?: boolean;
  supportsApplicationAudio?: boolean;
  canCamera: boolean;
  canCutout?: boolean;
  cutout?: boolean;
  canMic: boolean;
  canSystem: boolean;
  canRegion: boolean;
  previewHidden: boolean;
  pending: boolean;
  loading: boolean;
  remaining: number | null;
  error: string;
  agentId: string;
  agents: { id: string; title: string }[];
}
export type SourceKind = "display" | "window" | "area";
export interface PickMessage {
  action: string;
  id?: string;
  value?: number;
  region?: PickRegion;
}
const isBox = (b: Rectangle | undefined) =>
  !!b && [b.width, b.height, b.x, b.y].every(Number.isFinite) && b.width > 0 && b.height > 0;
export function validPickerState(value: unknown): value is PickerState {
  if (typeof value !== "object" || !value) return false;
  const s = value as PickerState;
  return (
    typeof s.workspace === "string" &&
    typeof s.error === "string" &&
    Array.isArray(s.cameras) &&
    s.cameras.length <= 128 &&
    s.cameras.every((c) => c && typeof c.id === "string" && typeof c.label === "string") &&
    typeof s.cameraId === "string" &&
    typeof s.cameraActual === "string" &&
    [720, 1080, 2160].includes(s.resolution) &&
    typeof s.micLabel === "string" &&
    Array.isArray(s.targets) &&
    s.targets.length <= 2048 &&
    s.targets.every(
      (t) =>
        t &&
        typeof t.id === "string" &&
        typeof t.label === "string" &&
        (t.kind === "display" || t.kind === "window") &&
        isBox(t.bounds),
    ) &&
    Array.isArray(s.agents) &&
    s.agents.length <= 2048 &&
    s.agents.every((a) => a && typeof a.id === "string" && typeof a.title === "string") &&
    (s.selected === null || typeof s.selected === "string") &&
    Number.isFinite(s.delay) &&
    Number.isFinite(s.fps)
  );
}
export function hitWindow(targets: StudioTargetCard[], x: number, y: number) {
  return targets.find(
    (t) =>
      t.kind === "window" &&
      t.onCurrentSpace !== false &&
      x >= t.bounds.x &&
      y >= t.bounds.y &&
      x < t.bounds.x + t.bounds.width &&
      y < t.bounds.y + t.bounds.height,
  );
}
export function normalizedSelection(
  a: { x: number; y: number },
  b: { x: number; y: number },
  w: number,
  h: number,
): PickRegion | null {
  if (!(w > 0 && h > 0)) return null;
  const left = Math.max(0, Math.min(a.x, b.x)),
    top = Math.max(0, Math.min(a.y, b.y));
  const width = Math.min(w, Math.max(a.x, b.x)) - left,
    height = Math.min(h, Math.max(a.y, b.y)) - top;
  if (!(width >= 8 && height >= 8)) return null;
  return { x: left / w, y: top / h, width: width / w, height: height / h };
}

// Keep the confirmation outline on the same integer boundaries that the
// native display crop uses. Never round the requested rectangle outwards.
export function confirmedBounds(target: StudioTargetCard, region?: PickRegion): Rectangle | null {
  const b = target.bounds;
  if (!isBox(b)) return null;
  let x = Math.ceil(b.x),
    y = Math.ceil(b.y),
    width = Math.floor(b.width),
    height = Math.floor(b.height);
  if (region) {
    const r = region;
    if (
      target.kind !== "display" ||
      !isBox(r) ||
      r.x < 0 ||
      r.y < 0 ||
      r.x + r.width > 1.000001 ||
      r.y + r.height > 1.000001
    )
      return null;
    const dx = Math.ceil(b.width * r.x),
      dy = Math.ceil(b.height * r.y);
    x += dx;
    y += dy;
    width = Math.floor(b.width * (r.x + r.width)) - dx;
    height = Math.floor(b.height * (r.y + r.height)) - dy;
  }
  if (width < 2 || height < 2 || width > 32768 || height > 32768 || Math.abs(x) > 1e6 || Math.abs(y) > 1e6) return null;
  return { x, y, width, height };
}
