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
