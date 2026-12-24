import { type StudioClip, StudioCursorStyle, type StudioTimeline } from "@ramulus/core";
import { expect, it } from "vitest";
import { clipPointer, cursorAtlas, cursorImage, type Point, pointerLayers } from "./pointer.ts";

const pointerCommands = (
  track: ReturnType<typeof clipPointer>,
  clip: StudioClip,
  fps: 30 | 60,
  frames: number,
  w: number,
  h: number,
  settings: Partial<StudioTimeline> = {},
) =>
  pointerLayers(
    track,
    clip,
    fps,
    frames,
    w,
    h,
    { clips: [clip], aspect: "source", fps, ...settings },
    track.events,
    0,
    48,
  ).positions;

const clip: StudioClip = { id: "clip", take: "take", startMs: 1000, endMs: 3000, rate: 1 };
const move = (ms: number, x: number, kind: Point["kind"] = "move"): Point => ({ ms, x, y: 0.25, kind });
const commands = (...points: Parameters<typeof clipPointer>[0]) =>
  pointerCommands(clipPointer(points, clip), clip, 30, 60, 1001, 1001).split("\n");

it("smooths only consecutive local moves, pins click edges, and hides on leave", () => {
  const path = commands(
    move(997, 0.1),
    move(1000, 0.15),
    move(1033, 0.25),
    move(1066, 0.15, "down"),
    move(1080, 0.18),
    { ms: 1090, kind: "leave" },
    move(3000, 0.5),
  );
  expect(path).toEqual([
    "0.000000 overlay@cursor x 150,overlay@cursor y 250;",
    "0.033333 overlay@cursor x 199,overlay@cursor y 250;",
    "0.066666 overlay@cursor x 150,overlay@cursor y 250;",
    "0.100000 overlay@cursor x -4096,overlay@cursor y -4096;",
  ]);
});

it("does not interpolate across silent gaps, through masks, or into other cuts", () => {
  expect(commands(move(1000, 0.1), move(1200, 0.25))).toEqual([
    "0.000000 overlay@cursor x 100,overlay@cursor y 250;",
    "0.200000 overlay@cursor x 250,overlay@cursor y 250;",
    "1.200000 overlay@cursor x -4096,overlay@cursor y -4096;",
  ]);
  const covered: StudioClip = { ...clip, masks: [{ kind: "cover", x: 0.19, y: 0.1, width: 0.04, height: 0.5 }] };
  const track = clipPointer(
    [
      move(999, 0.5, "down"),
      move(1000, 0.15),
      move(1040, 0.25),
      move(1070, 0.2, "down"),
      move(1200, 0.75, "up"),
      move(3000, 0.8, "down"),
    ],
    covered,
  );
  expect(track.clicks).toEqual([]);
  expect(pointerCommands(track, covered, 30, 60, 1001, 1001)).toBe(
    [
      "0.000000 overlay@cursor x 150,overlay@cursor y 250;",
      "0.066666 overlay@cursor x 250,overlay@cursor y 250;",
      "0.100000 overlay@cursor x -4096,overlay@cursor y -4096;",
      "0.200000 overlay@cursor x 750,overlay@cursor y 250;",
      "1.200000 overlay@cursor x -4096,overlay@cursor y -4096;",
    ].join("\n"),
  );
});

it("maps event time through clip retiming and rejects outside-camera sentinel moves", () => {
  const fast = { ...clip, rate: 2 };
  const path = clipPointer([{ ms: 1100, kind: "leave" }, move(1400, 0.1, "up")], fast);
  expect(pointerCommands(path, fast, 60, 60, 1001, 1001)).toBe(
    [
      "0.200000 overlay@cursor x 100,overlay@cursor y 250;",
      "0.700000 overlay@cursor x -4096,overlay@cursor y -4096;",
    ].join("\n"),
  );
});

it("redraws five distinct textures and places each dot about its hotspot", () => {
  const textures = StudioCursorStyle.options.map((style) => cursorImage(64, style));
  expect(new Set(textures.map((texture) => texture.toString("base64"))).size).toBe(5);
  expect(cursorImage(64)).toEqual(cursorImage(64, "classic"));
  const center = cursorImage(64, "dot").subarray(-64 * 64 * 4);
  expect(center[3]).toBe(0);
  expect(center[(32 * 64 + 32) * 4 + 3]).toBeGreaterThan(160);
  const yellow = cursorImage(64, "sunny").subarray(-64 * 64 * 4);
  expect(yellow.subarray((23 * 64 + 23) * 4, (23 * 64 + 24) * 4).toString("hex")).toBe("ffdd38ff");
  const track = clipPointer([move(1000, 0.35)], clip);
  expect(pointerCommands(track, clip, 30, 30, 1001, 1001, { cursorStyle: "dot" })).toContain(
    "x 350-w*0.5,overlay@cursor y 250-h*0.5;",
  );
});

it("can bypass smoothing and hides stationary samples after one output second until movement", () => {
  const path = clipPointer([move(1000, 0.15), move(1033, 0.25), move(1066, 0.15)], clip);
  expect(pointerCommands(path, clip, 30, 30, 1001, 1001, { cursorSmooth: false })).toContain(
    "0.033333 overlay@cursor x 249,",
  );
  const fast = { ...clip, rate: 2, endMs: 4500 };
  const still = clipPointer(
    [move(1000, 0.2), move(1900, 0.2), move(2800, 0.2), move(3100, 0.2, "down"), { kind: "leave", ms: 3200 }],
    fast,
  );
  const toggled = pointerCommands(still, fast, 30, 45, 1001, 1001, { cursorHideIdle: true });
  expect(toggled.split("\n")).toEqual([
    "0.000000 overlay@cursor x 200,overlay@cursor y 250;",
    "1.000000 overlay@cursor x -4096,overlay@cursor y -4096;",
    "1.066666 overlay@cursor x 200,overlay@cursor y 250;",
    "1.100000 overlay@cursor x -4096,overlay@cursor y -4096;",
  ]);
  expect(pointerCommands(still, fast, 30, 45, 1001, 1001, { cursorHideIdle: false }).split("\n")).toHaveLength(2);
});

it("uses the pointing hand's own hotspot, preserving transparent margins and adjacent atlas tiles", () => {
  const pixels = Buffer.alloc(20 * 18 * 4);
  pixels.writeUInt32BE(0x123456ff, (5 * 20 + 7) * 4);
  const art = { width: 20, height: 18, x: 7, y: 5, pixels };
  const tile = 48;
  const atlas = cursorAtlas(20, tile, ["arrow", "hand", "text"], "classic", art).subarray(-4 * tile * tile * 3);
  expect(atlas.readUInt32BE(4 * (72 * tile + 24))).toBe(0x123456ff);
  expect(atlas.subarray(tile * tile * 4, 2 * tile * tile * 4).filter((x) => x !== 0)).toHaveLength(4);
  const portable = cursorImage(100, "rounded", "hand").subarray(-4 * 100 * 100);
  const red = (x: number, y: number) => portable[4 * (100 * y + x)]!;
  expect(red(54, 64)).toBeGreaterThan(245);
  expect(red(49, 64)).toBeLessThan(220);
  expect(red(38, 10)).toBeLessThan(60);
  expect(portable[3]).toBe(0);
});
