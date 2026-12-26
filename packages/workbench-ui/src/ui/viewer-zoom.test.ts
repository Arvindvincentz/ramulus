import { describe, expect, it } from "vitest";
import { boundViewerPan, stepViewerZoom, VIEWER_ZOOMS } from "./viewer-zoom.ts";

describe("stream zoom", () => {
  it("steps from a continuous pinch, resets and stops at the supported range", () => {
    expect(stepViewerZoom(1.34, -1)).toBe(1.25);
    expect(stepViewerZoom(1.34, 1)).toBe(1.5);
    expect(stepViewerZoom(3.85, 0)).toBe(1);
    expect(stepViewerZoom(1, -1)).toBe(1);
    expect(stepViewerZoom(4, 1)).toBe(4);
    for (const [i, level] of VIEWER_ZOOMS.entries()) {
      if (i > 0) expect(stepViewerZoom(level, -1)).toBe(VIEWER_ZOOMS[i - 1]);
    }
  });

  it("keeps each axis reachable, centered in unused space, and bounded at both edges", () => {
    expect(boundViewerPan(900, 374, 390, 2)).toBe(179);
    expect(boundViewerPan(-900, 374, 390, 2)).toBe(-179);
    expect(boundViewerPan(100, 374, 390, 2)).toBe(100);
    expect(boundViewerPan(400, 234, 695, 2)).toBe(0);
    expect(boundViewerPan(-0.7, 1, 1, 1.5)).toBe(-0.25);
  });
});
