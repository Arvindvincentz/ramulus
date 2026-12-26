// The multiplier applies to a fitted stream. Page zoom, device scale and capture size stay unchanged.
export const VIEWER_ZOOMS = [1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4] as const;
export const MAX_VIEWER_ZOOM = VIEWER_ZOOMS[VIEWER_ZOOMS.length - 1] ?? 4;
export type ZoomStep = -1 | 0 | 1;

export function stepViewerZoom(current: number, direction: ZoomStep): number {
  if (direction === 0) return 1;
  return direction === 1
    ? (VIEWER_ZOOMS.find((value) => value > current + 0.005) ?? MAX_VIEWER_ZOOM)
    : (VIEWER_ZOOMS.findLast((value) => value < current - 0.005) ?? 1);
}

// All distances on an axis use the same units. The smaller axis stays centered in the letterbox.
export function boundViewerPan(offset: number, frame: number, viewport: number, zoom: number): number {
  const limit = Math.max(0, (frame * zoom - viewport) / 2);
  return Math.max(-limit, Math.min(limit, offset));
}
