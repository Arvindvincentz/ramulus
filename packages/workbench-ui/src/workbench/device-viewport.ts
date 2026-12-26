export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
export type View = Point & { scale: number };
export const maxScale = 2;

export function screenPoint(image: HTMLImageElement, x: number, y: number, rect = image.getBoundingClientRect()) {
  const width = image.naturalWidth,
    height = image.naturalHeight;
  if (!width || !height || !rect.width || !rect.height) return null;
  return {
    x: Math.min(width - 1, Math.max(0, Math.floor(((x - rect.left) * width) / rect.width))),
    y: Math.min(height - 1, Math.max(0, Math.floor(((y - rect.top) * height) / rect.height))),
  };
}

export function fitScale(viewport: Size, frame: Size) {
  return viewport.width && viewport.height && frame.width && frame.height
    ? Math.min(1, viewport.width / frame.width, viewport.height / frame.height)
    : 1;
}

export function boundView(viewport: Size, frame: Size, view: View): View {
  const scale = Math.max(fitScale(viewport, frame), Math.min(maxScale, view.scale));
  function offset(delta: number, pixels: number, available: number) {
    const limit = Math.max(0, (pixels * scale - available) / 2);
    return limit === 0 ? 0 : Math.min(limit, Math.max(-limit, delta));
  }
  return { scale, x: offset(view.x, frame.width, viewport.width), y: offset(view.y, frame.height, viewport.height) };
}

// Keep the image point under the pinch midpoint / mouse, even off center.
export function zoomAround(view: View, next: number, from: Point, to = from): View {
  const ratio = next / view.scale;
  return { scale: next, x: to.x + (view.x - from.x) * ratio, y: to.y + (view.y - from.y) * ratio };
}

// Reads never overlap. Sample the settling animation quickly, then back off
// when successive frames agree, including on slow links.
export function frameDelay(elapsed: number, unchanged: number, burst: boolean) {
  if (burst) return Math.max(60, 175 - elapsed, Math.min(450, elapsed * 0.15));
  return Math.min(3200, Math.max(240, elapsed * 0.5) + Math.min(unchanged, 6) ** 2 * 90);
}
