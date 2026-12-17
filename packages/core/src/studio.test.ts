import { expect, it } from "vitest";
import { StudioRequest, StudioTimeline, studioDuration, studioSourceAt } from "./studio.ts";

it("maps source and output boundaries without frame rounding", () => {
  const t = StudioTimeline.parse({
    aspect: "16:9",
    fps: 30,
    clips: [
      [6, 14, 1],
      [14, 20, 1],
      [20, 32, 6],
      [32, 42, 1],
    ].map(([a, b, rate], i) => ({ id: String(i), take: "t", startMs: a! * 1000, endMs: b! * 1000, rate })),
  });
  expect(studioDuration(t)).toBe(26000);
  expect(studioSourceAt(t, 10000)).toEqual({ ms: 16000, clip: "1", take: "t" });
  expect(studioSourceAt(t, 15000)?.ms).toBe(26000);
  expect(studioSourceAt(t, 16000)?.ms).toBe(32000);
  expect(studioSourceAt(t, 26000)).toBeNull();
  expect(StudioTimeline.safeParse({ ...t, clips: [...t.clips, t.clips[0]] }).success).toBe(false);
});
it("rejects out-of-bounds or implicit capture options", () => {
  const capture = { targetId: "display:1", camera: false, microphone: false, systemAudio: false, fps: 30 };
  expect(
    StudioRequest.safeParse({
      action: "start",
      capture: { ...capture, region: { x: 0.5, y: 0, width: 0.51, height: 0.2 } },
    }).success,
  ).toBe(false);
  expect(StudioRequest.safeParse({ action: "start", capture: { ...capture, unknown: true } }).success).toBe(false);
});
