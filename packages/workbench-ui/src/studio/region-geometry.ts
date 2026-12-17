import type { StudioCapture } from "@ramulus/core";

type Rect = NonNullable<StudioCapture["region"]>;
export type Size = Pick<Rect, "width" | "height">;
type Point = Pick<Rect, "x" | "y">;
export const ratios = ["16:9", "4:3", "1:1", "3:4", "9:16"];
export const handles = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
type Handle = (typeof handles)[number];
export type Gesture = { from: Point; kind: "draw" | "move" | Handle; initial: Rect; pointerId: number };
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(v, max));
export const minSize = 4;

export function translate(r: Rect, dx: number, dy: number, size: Size): Rect {
  return { ...r, x: clamp(r.x + dx, 0, size.width - r.width), y: clamp(r.y + dy, 0, size.height - r.height) };
}

// Keep the opposite edge or corner fixed. With a locked aspect, edge handles
// resize their other dimension symmetrically around the original center.
export function dragRegion({ initial: r, from, kind }: Gesture, to: Point, size: Size, ratio: number): Rect {
  const dx = to.x - from.x,
    dy = to.y - from.y;
  if (kind === "move") return translate(r, dx, dy, size);
  const draw = kind === "draw";
  const sx = draw ? Math.sign(dx) || 1 : kind.includes("w") ? -1 : kind.includes("e") ? 1 : 0;
  const sy = draw ? Math.sign(dy) || 1 : kind.includes("n") ? -1 : kind.includes("s") ? 1 : 0;
  const ox = draw ? from.x : r.x + ((1 - sx) * r.width) / 2;
  const oy = draw ? from.y : r.y + ((1 - sy) * r.height) / 2;
  const maxWidth = sx > 0 ? size.width - ox : sx < 0 ? ox : 2 * Math.min(ox, size.width - ox);
  const maxHeight = sy > 0 ? size.height - oy : sy < 0 ? oy : 2 * Math.min(oy, size.height - oy);
  if (maxWidth < minSize || maxHeight < minSize) return r;
  let width = clamp(draw ? Math.abs(dx) : r.width + sx * dx, minSize, maxWidth);
  let height = clamp(draw ? Math.abs(dy) : r.height + sy * dy, minSize, maxHeight);
  if (ratio) {
    const max = Math.min(maxWidth, maxHeight * ratio);
    const min = Math.max(minSize, minSize * ratio);
    if (min > max) return r;
    const useX = sx !== 0 && (!sy || Math.abs(dx) >= Math.abs(dy) * ratio);
    width = clamp(useX ? width : height * ratio, min, max);
    height = width / ratio;
  }
  width = Math.round(width);
  height = Math.round(height);
  const x = Math.round(ox - ((1 - sx) * width) / 2);
  const y = Math.round(oy - ((1 - sy) * height) / 2);
  return translate({ x, y, width, height }, 0, 0, size);
}

export function ratioOf(label: string) {
  if (!ratios.includes(label)) return 0;
  const [w, h] = label.split(":").map(Number);
  return (w ?? 1) / (h ?? 1);
}

export function fitSelection(size: Size, width: number, height: number, ratio: number) {
  if (ratio) {
    width = clamp(width, Math.max(minSize, minSize * ratio), Math.min(size.width, size.height * ratio));
    height = width / ratio;
  }
  return {
    width: clamp(Math.round(width), minSize, size.width),
    height: clamp(Math.round(height), minSize, size.height),
  };
}

export function normalized(r: Rect, size: Size): Rect {
  return { x: r.x / size.width, y: r.y / size.height, width: r.width / size.width, height: r.height / size.height };
}
