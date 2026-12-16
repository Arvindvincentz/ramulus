import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultCompanionInstanceConfig } from "@ramulus/core";
import { zipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { CompanionAvatarAssetStore } from "./avatar-store.ts";

// Minimal valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);

const CLEAN_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 208"><circle cx="96" cy="104" r="48" fill="#e8ebf1"/></svg>',
  "utf8",
);

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-companion-avatar-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("CompanionAvatarAssetStore", () => {
  it("ingests multi-state stickers with magic-byte verification, serves immutable slots, and round-trips .rmcompanion export/import", () => {
    const store = new CompanionAvatarAssetStore(makeTempDir());
    const { customAvatar } = store.ingestUpload({
      kind: "stickers",
      label: "Porcelain Otter",
      frameMode: "medallion",
      crop: { scale: 1.15, offsetX: 2, offsetY: -4 },
      motionStyle: "poised",
      dominantGlow: "#8ba79c",
      files: {
        idle: { bytes: TINY_PNG, mime: "image/png", name: "idle.png" },
        wave: { bytes: TINY_PNG, mime: "image/png", name: "wave.png" },
        thumb: { bytes: TINY_PNG, mime: "image/png", name: "thumb.png" },
      },
    });

    expect(customAvatar.kind).toBe("stickers");
    expect(customAvatar.slots).toEqual(["idle", "wave"]);
    expect(customAvatar.hasThumb).toBe(true);
    expect(customAvatar.dominantGlow).toBe("#8ba79c");

    const readIdle = store.readSlot(customAvatar.assetId, "idle");
    expect(readIdle.mime).toBe("image/png");
    expect(readIdle.etag).toMatch(/^"[a-f0-9]{24}"$/);

    const companion = createDefaultCompanionInstanceConfig({
      companionId: "companion_1",
      hostId: "host_1",
      dataEpoch: "ep_1",
      workspacePath: "/tmp/companion-1",
      slug: "otter",
    });
    companion.appearance = { ...companion.appearance, customAvatar };

    const exported = store.exportPack(companion);
    expect(exported.filename).toBe("otter-avatar.rmcompanion");

    const reimported = store.ingestZip(Buffer.from(exported.bytes));
    expect(reimported.kind).toBe("custom");
    if (reimported.kind !== "custom") return;
    expect(reimported.customAvatar.kind).toBe("stickers");
    expect(reimported.customAvatar.slots).toEqual(["idle", "wave"]);
    expect(reimported.customAvatar.frameMode).toBe("medallion");
  });

  it("sanitizes layered SVG layers and rejects invalid binaries and path-traversal zips", () => {
    const store = new CompanionAvatarAssetStore(makeTempDir());
    const dirtySvg = Buffer.from(
      '<svg viewBox="0 0 192 208" onload="evil()"><script>alert(1)</script><circle cx="96" cy="100" r="30" fill="#eee"/></svg>',
      "utf8",
    );
    const { customAvatar } = store.ingestUpload({
      kind: "layered_svg",
      files: {
        body: { bytes: dirtySvg, mime: "image/svg+xml", name: "body.svg" },
        head: { bytes: CLEAN_SVG, mime: "image/svg+xml", name: "head.svg" },
      },
    });
    expect(customAvatar.slots).toEqual(["body", "head"]);

    // Reject spoofed non-image bytes
    expect(() =>
      store.ingestUpload({
        kind: "still",
        files: { idle: { bytes: Buffer.from("not an image at all"), mime: "image/png", name: "evil.png" } },
      }),
    ).toThrow(/unsupported image format/i);

    // Reject zip-slip traversal
    const evilZip = zipSync({
      "../escape.png": new Uint8Array(TINY_PNG),
      "manifest.json": new TextEncoder().encode(
        JSON.stringify({ version: 1, kind: "still", files: { idle: "../escape.png" } }),
      ),
    });
    expect(() => store.ingestZip(Buffer.from(evilZip))).toThrow(/unsafe/i);
  });

  it("exports and re-imports built-in parametric looks as .rmcompanion packs", () => {
    const store = new CompanionAvatarAssetStore(makeTempDir());
    const companion = createDefaultCompanionInstanceConfig({
      companionId: "companion_2",
      hostId: "host_1",
      dataEpoch: "ep_1",
      workspacePath: "/tmp/companion-2",
      slug: "ramulus",
    });
    companion.appearance = {
      ...companion.appearance,
      speciesId: "cat",
      colorwayId: "ragdoll",
      accessoryIds: ["glasses", "flower"],
      eyeStyle: "gentle",
      motionStyle: "floaty",
    };

    const exported = store.exportPack(companion);
    const reimported = store.ingestZip(Buffer.from(exported.bytes));
    expect(reimported.kind).toBe("parametric");
    if (reimported.kind !== "parametric") return;
    expect(reimported.parametric.speciesId).toBe("cat");
    expect(reimported.parametric.accessoryIds).toEqual(["flower", "glasses"]);
    expect(reimported.parametric.eyeStyle).toBe("gentle");
  });
});

it("defaults new portraits to subject isolation, honors legacy frames and preserves the edited mask on export", () => {
  const store = new CompanionAvatarAssetStore(makeTempDir());
  const input = { kind: "still" as const, files: { idle: { bytes: TINY_PNG, name: "idle.png" } } };
  const { customAvatar } = store.ingestUpload(input);
  expect(customAvatar.crop.mask).toBe("subject");
  expect(store.ingestUpload({ ...input, frameMode: "cutout" }).customAvatar.crop.mask).toBeUndefined();
  const plain = zipSync({
    "manifest.json": new TextEncoder().encode(JSON.stringify({ kind: "still", files: { idle: "x.png" } })),
    "x.png": TINY_PNG,
  });
  expect(store.ingestZip(Buffer.from(plain))).toMatchObject({ customAvatar: { crop: { mask: "subject" } } });
  const companion = createDefaultCompanionInstanceConfig({
    companionId: "c1",
    hostId: "h1",
    dataEpoch: "e1",
    workspacePath: makeTempDir(),
    slug: "fox",
  });
  companion.appearance.customAvatar = {
    ...customAvatar,
    crop: {
      ...customAvatar.crop,
      sourceThumb: true,
      mask: "subject",
      outline: [
        [0, 0],
        [1, 0],
        [1, 1],
      ],
    },
    pivots: {
      portraitEyes: [
        [0.3, 0.5],
        [0.7, 0.45],
      ],
    },
  };
  const next = store.ingestZip(Buffer.from(store.exportPack(companion).bytes));
  expect(next).toMatchObject({
    kind: "custom",
    customAvatar: { crop: companion.appearance.customAvatar.crop, pivots: companion.appearance.customAvatar.pivots },
  });
  companion.appearance.customAvatar = null;
  companion.appearance.frameStyle = "square";
  expect(store.ingestZip(Buffer.from(store.exportPack(companion).bytes))).toMatchObject({
    kind: "parametric",
    parametric: { frameStyle: "square" },
  });
});

it("reuses only the current single portrait, keeps the old asset immutable and exports its cutout mapping", () => {
  const store = new CompanionAvatarAssetStore(makeTempDir());
  const { customAvatar: source } = store.ingestUpload({ kind: "still", files: { idle: { bytes: TINY_PNG } } });
  const input = {
    kind: "still" as const,
    files: { thumb: { bytes: TINY_PNG } },
    crop: {
      mask: "subject" as const,
      subjectThumb: {
        version: 1 as const,
        selection: "fedcba99",
        rect: [-0.2, -0.3, 1.4, 1.4] as [number, number, number, number],
      },
    },
  };
  const { customAvatar: next } = store.ingestSubjectThumb(source, source.assetId, input);
  expect(next.assetId).not.toBe(source.assetId);
  expect(next.hasThumb).toBe(true);
  expect(next.crop.subjectThumb).toEqual(input.crop.subjectThumb);
  expect(store.readSlot(next.assetId, "idle").sha256).toBe(store.readSlot(source.assetId, "idle").sha256);
  expect(() => store.readSlot(source.assetId, "thumb")).toThrow();
  expect(() => store.ingestSubjectThumb(next, source.assetId, input)).toThrow(/changed/);
  expect(() => store.ingestSubjectThumb(null, source.assetId, input)).toThrow(/changed/);
  expect(() =>
    store.ingestSubjectThumb(source, source.assetId, {
      ...input,
      files: { ...input.files, idle: { bytes: TINY_PNG } },
    }),
  ).toThrow();
  expect(() => store.ingestSubjectThumb({ ...source, slots: ["wave", "idle"] }, source.assetId, input)).toThrow();
  const companion = createDefaultCompanionInstanceConfig({
    companionId: "abc",
    hostId: "h1",
    dataEpoch: "e1",
    workspacePath: makeTempDir(),
    slug: "cat",
  });
  companion.appearance.customAvatar = next;
  expect(store.ingestZip(Buffer.from(store.exportPack(companion).bytes))).toMatchObject({
    customAvatar: { hasThumb: true, crop: input.crop },
  });
});
