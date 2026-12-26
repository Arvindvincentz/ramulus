import { describe, expect, it } from "vitest";
import { boundView, fitScale, frameDelay, zoomAround } from "./device-viewport.ts";

describe("device viewport", () => {
  const frame = { width: 1200, height: 2400 },
    viewport = { width: 400, height: 600 };
  it("fits on both axes and clamps panning without leaving empty canvas beyond an edge", () => {
    expect(fitScale(viewport, frame)).toBe(0.25);
    expect(fitScale(viewport, { width: 2400, height: 1200 })).toBeCloseTo(1 / 6);
    expect(boundView(viewport, frame, { x: -900, y: 2, scale: 0.18 })).toEqual({ x: 0, y: 0, scale: 0.25 });
    expect(boundView(viewport, frame, { x: 900, y: -1100, scale: 1 })).toEqual({ x: 400, y: -900, scale: 1 });
  });
  it("keeps the same image pixel under a moving pinch center", () => {
    const old = { scale: 0.5, x: 15, y: -25 },
      from = { x: 40, y: 75 },
      to = { x: 80, y: 90 };
    const after = zoomAround(old, 1, from, to);
    expect(after).toEqual({ x: 30, y: -110, scale: 1 });
    const reset = zoomAround(after, 0.5, to, from);
    expect(reset).toEqual(old);
  });
  it("samples right after input then reduces polling while idle", () => {
    expect(frameDelay(160, 0, true)).toBeLessThan(frameDelay(160, 0, false));
    expect(frameDelay(160, 6, false)).toBeGreaterThan(2500);
    expect(frameDelay(4000, 0, false)).toBeGreaterThan(1000);
  });
});
