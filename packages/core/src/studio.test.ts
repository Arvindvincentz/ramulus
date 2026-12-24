import { expect, it } from "vitest";
import {
  parseStudioPointer,
  StudioRequest,
  StudioTimeline,
  studioClipPointer,
  studioCursorSize,
  studioDuration,
  studioLoupeFrame,
  studioPointerSampler,
  studioPressScale,
  studioSourceAt,
} from "./studio.ts";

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

it("keeps pointer sampling deterministic across scrubbing, zoom, cuts and protected areas", () => {
  const clip = {
    id: "c1",
    take: "t",
    startMs: 100,
    endMs: 3100,
    rate: 2,
    masks: [{ kind: "cover" as const, x: 0.6, y: 0.1, width: 0.1, height: 0.2 }],
  };
  const settings = { fps: 30 as const, cursorHideIdle: false };
  const events = parseStudioPointer(
    [
      { ms: 98, kind: "down", x: 0.2, y: 0.2 },
      { ms: 120, kind: "down", x: 0.35, y: 0.2 },
      { ms: 140, kind: "move", x: 0.42, y: 0.2 },
      { ms: 2520, kind: "down", x: 0.65, y: 0.2 },
      { ms: 2680, kind: "move", x: 0.75, y: 0.2 },
      { ms: 2820, kind: "leave" },
      { ms: 3100, kind: "move", x: 0.8, y: 0.2 },
    ]
      .map((p) => JSON.stringify(p))
      .join("\n"),
  );
  const track = studioClipPointer(events, clip);
  expect(track.clicks).toHaveLength(1);
  const sample = studioPointerSampler(track, 1001, 501);
  expect(sample(clip, 32, settings)).toEqual({ x: 420, y: 100 });
  expect(sample(clip, 32, { ...settings, cursorHideIdle: true })).toBeUndefined();
  expect(sample(clip, 1, settings)).toEqual({ x: 350, y: 100 });
  expect(sample(clip, 0, settings)).toBeUndefined();
  expect(sample(clip, 37, settings)).toBeUndefined();
  expect(sample(clip, 39, settings)).toEqual({ x: 750, y: 100 });
  expect(sample(clip, 41, settings)).toBeUndefined();
  expect(studioCursorSize(1440, 900, 1296, 1.45)).toBe(60);
  expect(() => parseStudioPointer('{"kind":"move","ms":1,"x":-1,"y":0}')).toThrow("studio_events_invalid");
  expect(() => parseStudioPointer('{"kind":"leave","ms":2}\n{"kind":"leave","ms":1}')).toThrow("studio_events_invalid");
});

it("suppresses small shakes, preserves non-uniform constant speed and never softens a drag", () => {
  const clip = { id: "motion", take: "t", startMs: 0, endMs: 3000, rate: 1 };
  const clock = { fps: 60 as const, cursorHideIdle: true };
  const move = (ms: number, x: number, y = 0.5) => ({ ms, x, y, kind: "move" as const });
  const uneven = studioClipPointer(
    [move(0, 0.1), move(10, 0.11), move(50, 0.15), move(65, 0.165), move(92, 0.192)],
    clip,
  );
  expect(studioPointerSampler(uneven, 1001, 1001)(clip, 3, clock)?.x).toBe(150);
  const moves = Array.from({ length: 13 }, (_, i) =>
    move(Math.round((i * 1000) / 60), 0.1 + 0.02 * i, 0.5 + 0.01 * Math.cos(i * 1.2)),
  );
  const shaky = studioClipPointer(moves, clip);
  const smooth = studioPointerSampler(shaky, 1001, 1001),
    raw = studioPointerSampler(shaky, 1001, 1001, false);
  expect(Math.abs(smooth(clip, 6, clock)!.y - 500)).toBeLessThan(Math.abs(raw(clip, 6, clock)!.y - 500));
  const held = studioClipPointer(
    [{ ...move(0, 0.1), kind: "down" }, ...moves.slice(1), { ...move(1800, 0.34), kind: "up" }],
    clip,
  );
  const drag = studioPointerSampler(held, 1001, 1001),
    precise = studioPointerSampler(held, 1001, 1001, false);
  for (let i = 0; i <= 12; i++) expect(drag(clip, i, clock)).toEqual(precise(clip, i, clock));
  expect(drag(clip, 95, clock)).toBeDefined();
  expect(drag(clip, 169, clock)).toBeUndefined();
});

it("eases from rest and into a click without overshoot, including sub-frame taps", () => {
  const clip = { id: "ease", take: "t", startMs: 0, endMs: 1000, rate: 1 };
  const clock = { fps: 60 as const };
  const sampler = studioPointerSampler(
    studioClipPointer(
      [
        { ms: 0, kind: "move", x: 0.1, y: 0.5 },
        { ms: 50, kind: "down", x: 0.2, y: 0.5 },
        { ms: 120, kind: "up", x: 0.2, y: 0.5 },
        { ms: 205, kind: "down", x: 0.3, y: 0.5 },
        { ms: 211, kind: "up", x: 0.32, y: 0.5 },
      ],
      clip,
    ),
    1001,
    1001,
  );
  expect([0, 1, 2, 3, 13, 14].map((i) => sampler(clip, i, clock)?.x)).toEqual([100, 126, 174, 200, 300, 320]);
});

it("keeps the press envelope bounded and indexed by retimed output seconds", () => {
  const clip = { id: "click", take: "t", startMs: 1000, endMs: 4000, rate: 2 };
  const click = { ms: 1400, x: 0.2, y: 0.5, kind: "down" as const };
  expect(studioPressScale([click], clip, 0.18)).toBe(1);
  expect(studioPressScale([click], clip, 0.3)).toBeCloseTo(0.86);
  expect(studioPressScale([click, { ...click, ms: 1450 }], clip, 0.3)).toBeCloseTo(0.86);
  expect(studioPressScale([click], clip, 0.41)).toBe(1);
});

it("fits the loupe at every edge and leaves the target fixed in the magnified crop", () => {
  for (const [width, height] of [
    [1280, 720],
    [720, 1280],
  ] as const) {
    for (const x of [0, 0.01, 0.5, 0.99, 1])
      for (const y of [0, 0.05, 0.95, 1]) {
        const lens = studioLoupeFrame(width, height, { x, y }, 2.5);
        const diameter = lens.width * width;
        expect(diameter).toBe(308);
        for (const [center, extent, focus, source] of [
          [lens.x, width, x, lens.crop.x],
          [lens.y, height, y, lens.crop.y],
        ] as const) {
          const left = center * extent - diameter / 2;
          expect(left).toBeGreaterThanOrEqual(-1e-6);
          expect(left + diameter).toBeLessThanOrEqual(extent + 1e-6);
          expect(left + (focus * extent - source) * 2.5).toBeCloseTo(focus * extent);
        }
      }
  }
});
