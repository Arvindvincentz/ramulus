import { expect, it } from "vitest";
import {
  parseStudioPointer,
  type StudioClip,
  type StudioPointerSample,
  StudioTimeline,
  studioClipPointer,
  studioCursorMotion,
} from "./studio.ts";

const clip: StudioClip = { id: "a", take: "t", startMs: 0, endMs: 2000, rate: 1 };
const moves: StudioPointerSample[] = [
  { ms: 0, x: 0.1, y: 0.3, kind: "move", shape: "text" },
  { ms: 700, x: 0.4, y: 0.4, kind: "move", shape: "hand" },
  { ms: 1200, x: 0.7, y: 0.4, kind: "move" },
  { ms: 1600, x: 0.8, y: 0.4, kind: "move" },
  { ms: 1900, x: 0.88, y: 0.4, kind: "move" },
];
function sample(
  events: StudioPointerSample[],
  effects: StudioTimeline["cursorEffects"],
  c = clip,
  extra: Partial<StudioTimeline> = {},
) {
  const timeline: StudioTimeline = {
    clips: [c],
    fps: 60,
    aspect: "source",
    cursorHideIdle: false,
    cursorEffects: effects,
    ...extra,
  };
  return studioCursorMotion(events, studioClipPointer(events, c), c, timeline, 1001, 1001, timeline.clips.length - 1);
}

it("reads legacy and typed pointer events with no bitmap or unrelated payload", () => {
  const events = parseStudioPointer(
    '{"ms":0,"kind":"move","x":0.1,"y":0.2,"shape":"text","extra":true}\n{"ms":200,"kind":"move","x":0.1,"y":0.2,"shape":"hand"}\n{"ms":400,"kind":"move","x":0.1,"y":0.2}',
  );
  expect(events[0]).toEqual({ ms: 0, kind: "move", x: 0.1, y: 0.2, shape: "text" });
  const pose = sample(events, {});
  expect([pose(0)?.shape, pose(12)?.shape, pose(24)?.shape]).toEqual(["text", "hand", "arrow"]);
  expect(sample(events, { followShape: false })(12)?.shape).toBe("arrow");
  expect(sample(events, {}, clip, { cursorStyle: "dot" })(12)?.shape).toBe("arrow");
  expect(() => parseStudioPointer('{"ms":0,"kind":"move","x":0.1,"y":0.2,"shape":"unknown"}')).toThrow(
    "studio_events_invalid",
  );
});

it("keeps exact landing points while smoothing, tilting and blurring only continuous motion", () => {
  const events = Array.from({ length: 24 }, (_, i) => ({
    ms: Math.round((i * 1000) / 60),
    x: 0.1 + 0.025 * i,
    y: i === 10 ? 0.6 : 0.5,
    kind: "move" as const,
  }));
  const settings = { rotate: true, blur: 0.8 };
  const levels = (["light", "balanced", "strong"] as const).map(
    (smoothing) => sample(events, { ...settings, smoothing })(10)!.y,
  );
  expect(levels[0]).toBeGreaterThan(levels[1]!);
  expect(levels[1]).toBeGreaterThan(levels[2]!);
  const pose = sample(events, settings);
  expect(pose(8)!.angle).toBeGreaterThan(0);
  expect(pose(8)!.blur).toBeGreaterThan(0);
  expect(pose(60)).toMatchObject({ angle: 0, blur: 0 });
  expect(sample(events, settings, { ...clip, cursorRaw: true })(10)).toMatchObject({ angle: 0, blur: 0, y: 598 });
  expect(sample(events, settings, clip, { motion: "instant" })(8)).toMatchObject({ angle: 0, blur: 0 });
  expect(sample(events, settings, { ...clip, cursorHidden: true })(8)).toBeUndefined();
  const barrier: StudioPointerSample[] = [
    { ms: 0, x: 0.2, y: 0.1, kind: "move" },
    { ms: 8, kind: "leave" },
    { ms: 15, x: 0.24, y: 0.1, kind: "move" },
  ];
  expect(sample(barrier, settings)(1)).toMatchObject({ angle: 0, blur: 0 });
});

it("applies endings only in the final clip, preserving clicks, hidden areas and exits", () => {
  const loop = sample(moves, { ending: "loop", rotate: true });
  expect(loop(119)).toMatchObject({ x: 100, y: 300, shape: "text", angle: 0 });
  expect(loop(100)!.x).toBeGreaterThan(100);
  expect(loop(100)!.x).toBeLessThan(700);
  expect(loop(119)).toEqual(loop(0));
  expect(sample(moves, { ending: "freeze" })(119)?.x).toBe(700);
  const last = { ...clip, id: "last", startMs: 1000 };
  const split = sample(moves, { ending: "loop" }, last, { clips: [{ ...clip, endMs: 1000 }, last] });
  expect(split(59)).toMatchObject({ x: 100, y: 300 });
  expect(sample(moves, { ending: "loop" }, last, { clips: [{ ...clip, take: "other" }, last] })(59)?.x).toBe(880);
  const cover = { kind: "cover" as const, x: 0.32, y: 0.28, width: 0.15, height: 0.25 };
  expect(sample(moves, { ending: "loop" }, { ...clip, masks: [cover] })(119)?.x).toBe(880);
  expect(sample([...moves, { ms: 1950, kind: "leave" }], { ending: "loop" })(119)).toBeUndefined();
  expect(sample([...moves, { ms: 1950, kind: "down", x: 0.9, y: 0.45 }], { ending: "freeze" })(119)?.x).toBe(900);
  expect(
    StudioTimeline.safeParse({ fps: 30, aspect: "source", clips: [clip], cursorEffects: { blur: 1.1 } }).success,
  ).toBe(false);
});
