import { describe, expect, it } from "vitest";
import { CompanionAvatarPackManifest, CompanionCustomAvatar } from "./companion.ts";

describe("Companion portrait pivots", () => {
  const avatar = { assetId: "portrait", rev: "1", kind: "still", slots: ["idle"] };
  it("preserves the same uncropped pupil centers on a saved avatar and a version one pack", () => {
    const pivots = {
      portraitEyes: [
        [0.32, 0.46],
        [0.68, 0.48],
      ],
    };
    expect(CompanionCustomAvatar.parse({ ...avatar, pivots }).pivots).toEqual(pivots);
    expect(CompanionAvatarPackManifest.parse({ kind: "still", pivots }).pivots).toEqual(pivots);
  });
  it("accepts old packs without anchors and rejects incomplete or out of range centers", () => {
    expect(CompanionCustomAvatar.parse(avatar).pivots).toBeUndefined();
    const pivots = { eyes: [96, 120] };
    expect(CompanionAvatarPackManifest.parse({ kind: "layered_svg", pivots }).pivots).toEqual(pivots);
    for (const portraitEyes of [
      [[0, 0]],
      [
        [-0.1, 0.5],
        [0.5, 1],
      ],
      [
        [1, 0],
        [0, 1.1],
      ],
    ]) {
      expect(CompanionCustomAvatar.safeParse({ ...avatar, pivots: { portraitEyes } }).success).toBe(false);
    }
  });
});
