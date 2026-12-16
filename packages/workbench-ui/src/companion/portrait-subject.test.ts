import type { CompanionAvatarCrop } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import type { PortraitEyes } from "./portrait-depth.ts";
import { preparedSubject, selectionTag, selectSubject, subjectKey } from "./portrait-subject.ts";

function scene(color: (x: number, y: number) => number[]) {
  const data = new Uint8ClampedArray(80 * 60 * 4);
  for (let i = 0; i < 80 * 60; i++) data.set(color(i % 80, Math.floor(i / 80)), i * 4);
  return { width: 80, height: 60, data } as ImageData;
}
const fur = [64, 174, 209, 255],
  background = [114, 64, 28, 255],
  ink = [15, 15, 15, 255];
describe("portrait subject masks", () => {
  it("preserves markings and excludes a separate matching object and a foreground prop", () => {
    const img = scene((x, y) => {
      if (x <= 6 && y <= 6) return fur;
      if (x < 18 || x > 62 || y < 7 || y > 50) return background;
      if ((x === 31 || x === 49) && y === 25) return ink;
      if (y >= 40 && x > 30 && x < 50) return ink;
      return fur;
    });
    for (const mask of [
      selectSubject(img),
      selectSubject(img, [0.4, 0.3]),
      selectSubject(img, undefined, [
        [31 / 80, 25 / 60],
        [49 / 80, 25 / 60],
      ]),
    ]) {
      expect(mask?.[25 * 80 + 31]).toBe(1);
      expect(mask?.[25 * 80 + 40]).toBe(1);
      expect(mask?.[0]).toBe(0);
      expect(mask?.[45 * 80 + 40]).toBe(0);
    }
  });
  it("prefers transparent artwork and fails safely for ambiguous or empty selections", () => {
    const img = scene((x, y) => (x > 20 && y > 10 ? fur : [0, 0, 0, 0]));
    expect(selectSubject(img)?.[0]).toBe(0);
    expect(selectSubject(img)?.[35 * 80 + 45]).toBe(1);
    expect(selectSubject(img, [0, 0])).toBeNull();
    expect(selectSubject(scene(() => background))).toBeNull();
  });
  it("reuses geometry across crops but invalidates it for new artwork and selection changes", () => {
    const crop = { scale: 1, offsetX: 0, offsetY: 0 };
    const key = subjectKey("blob:1", crop);
    expect(subjectKey("blob:1", { ...crop, scale: 1.2 })).toBe(key);
    expect(subjectKey("blob:2", crop)).not.toBe(key);
    expect(subjectKey("blob:1", { ...crop, focus: [0.5, 0.4] })).not.toBe(key);
    expect(
      subjectKey("blob:1", {
        ...crop,
        outline: [
          [0, 0],
          [0, 1],
          [1, 1],
        ],
      }),
    ).not.toBe(key);
  });
});

it("reuses a foreground across zoom, frame and gaze edits, but rejects a stale selection", () => {
  const crop: CompanionAvatarCrop = {
    mask: "subject",
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    outline: [
      [0, 0],
      [0.7, 0.1],
      [0.2, 0.9],
    ],
  };
  crop.subjectThumb = { version: 1, selection: selectionTag(crop), rect: [-0.25, 0.125, 1.5, 0.75] };
  const marks: PortraitEyes = [
    [0.25, 0.5],
    [0.75, 0.5],
  ];
  expect(preparedSubject({ ...crop, scale: 1.2, offsetX: 5 }, marks)?.eyes).toEqual([
    [0.125, 0.5],
    [0.875, 0.5],
  ]);
  expect(preparedSubject({ ...crop, mask: "blend" }, marks)).toBeNull();
  expect(preparedSubject({ ...crop, outline: undefined, focus: [0.42, 0.4] }, marks)).toBeNull();
  expect(
    preparedSubject(
      {
        ...crop,
        outline: [
          [0.1, 0],
          [0.7, 0.1],
          [0.2, 0.9],
        ],
      },
      marks,
    ),
  ).toBeNull();
  expect(
    preparedSubject(crop, [
      [0, 0],
      [1, 1],
    ])?.eyes,
  ).toBeUndefined();
  expect(selectionTag({ ...crop, outline: undefined }, marks)).not.toBe(selectionTag({ ...crop, outline: undefined }));
});
