import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { avatarStyle } from "@ramulus/companion";
import { CompanionAppearance, CompanionCustomAvatar } from "@ramulus/core";
import { unzipSync, zipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArgv } from "../framework/args.ts";
import {
  avatarCatalog,
  buildAvatarPack,
  generateVariants,
  optimizeAppearance,
  saveAvatarFile,
} from "./companion-avatar.ts";

const args = (...argv: string[]) => parseArgv(argv);
const png = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
let root: string;
let photo: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rm-avatar-"));
  photo = join(root, "pic.png");
  writeFileSync(photo, png);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("Agent avatar tools", () => {
  it("defaults to subject isolation, preserves eyes, and makes four importable versions without overwriting", () => {
    const source = buildAvatarPack(photo, args("--eyes", "0.35,0.5,0.68,0.48", "--crop", "1.1,2,-4"));
    expect(avatarCatalog().defaultFrame).toBe("subject");
    expect(avatarStyle(source.manifest)).toBe("subject");
    const file = saveAvatarFile(join(root, "portrait.rmcompanion"), source.bytes);
    expect(() => saveAvatarFile(file, png)).toThrow();
    const dir = join(root, "four");
    const flags = args("--source", file);
    const variants = generateVariants(dir, flags);
    expect(variants.map((v) => v.style)).toEqual(["blend", "circle", "square", "subject"]);
    for (const variant of variants) {
      const { manifest } = buildAvatarPack(variant.path, args());
      expect(avatarStyle(manifest)).toBe(variant.style);
      expect(manifest.pivots?.portraitEyes).toEqual([
        [0.35, 0.5],
        [0.68, 0.48],
      ]);
      expect(manifest.crop.scale).toBe(1.1);
      expect(Buffer.from(unzipSync(readFileSync(variant.path))["assets/idle.png"] ?? [])).toEqual(png);
    }
    expect(() => generateVariants(dir, flags)).toThrow();
    expect(readFileSync(photo)).toEqual(png);
  });
  it("supports every preset, shareable colors, original frame aliases and explicit positions", () => {
    for (const s of avatarCatalog().species) {
      const preset = buildAvatarPack(undefined, args("--species", s.id));
      expect(preset.manifest.parametric).toMatchObject({ speciesId: s.id, frameStyle: "subject" });
    }
    expect(
      buildAvatarPack(undefined, args("--species", "otter", "--accessories", "flower,glasses", "--frame", "square"))
        .manifest.parametric,
    ).toMatchObject({ accessoryIds: ["flower", "glasses"], frameStyle: "square" });
    for (const frame of ["medallion", "squircle", "cutout"]) {
      const { manifest } = buildAvatarPack(photo, args("--frame", frame));
      expect(manifest.frameMode).toBe(frame);
      expect(manifest.crop.mask).toBeUndefined();
    }
    expect(buildAvatarPack(photo, args("--frame", "subject", "--crop", "1.3,-5,4")).manifest.crop).toMatchObject({
      mask: "subject",
      scale: 1.3,
      offsetX: -5,
      offsetY: 4,
    });
  });
  it("changes only editable metadata, keeps the same asset, and lets automatic selection replace a trace", () => {
    const customAvatar = CompanionCustomAvatar.parse({
      kind: "still",
      slots: ["idle"],
      assetId: "cav-xyz",
      rev: "v1",
      pivots: {
        portraitEyes: [
          [0.2, 0.3],
          [0.7, 0.3],
        ],
      },
    });
    const base = CompanionAppearance.parse({
      customImage: null,
      customImageKind: null,
      customCoatColor: null,
      speciesId: "ramulus",
      colorwayId: "alabaster",
      accessoryId: "none",
      customAvatar,
    });
    const trace = [
      [0, 0],
      [1, 0],
      [1, 1],
    ];
    const edit = optimizeAppearance(base, args("--outline", JSON.stringify(trace), "--motion", "floaty"));
    expect(edit.customAvatar).toMatchObject({
      assetId: customAvatar.assetId,
      rev: "v1",
      pivots: customAvatar.pivots,
      crop: { mask: "subject", outline: trace },
      motionStyle: "floaty",
    });
    const reset = optimizeAppearance(
      { ...base, ...edit },
      args("--eyes", "none", "--focus", "auto", "--frame", "blend"),
    );
    expect(reset.customAvatar?.crop.mask).toBe("blend");
    expect(reset.customAvatar?.crop.outline).toBeUndefined();
    expect(reset.customAvatar?.pivots?.portraitEyes).toBeUndefined();
    expect(base.customAvatar).toEqual(customAvatar);
  });
  it("rejects invalid geometry, unreadable sources and escaping assets", () => {
    for (const flags of [
      ["--frame", "no"],
      ["--eyes", "0,0,0,0"],
      ["--eyes", "1,0,3,1"],
      ["--outline", "[[0,0],[0.5,0.5],[1,1]]"],
      ["--focus", "0,0", "--outline", "auto"],
      ["--focus", "-1,2"],
      ["--motion", "no"],
    ]) {
      expect(() => buildAvatarPack(photo, args(...flags))).toThrow();
    }
    const pack = join(root, "invalid.rmcompanion");
    writeFileSync(pack, zipSync({ "../outside.png": png }));
    expect(() => buildAvatarPack(pack, args())).toThrow();
    const invalid = join(root, "invalid.png");
    writeFileSync(invalid, "bad");
    expect(() => buildAvatarPack(invalid, args())).toThrow();
    const dir = mkdtempSync(join(root, "assets"));
    symlinkSync(photo, join(dir, "idle.png"));
    expect(() => buildAvatarPack(dir, args())).toThrow();
  });
});
