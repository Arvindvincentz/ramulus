import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isStudioArt, StudioTimeline, studioArtSampler, studioBackdrop, studioPalettes } from "@ramulus/core";
import { expect, it } from "vitest";
import { frame } from "./layers.ts";

it("round-trips built-in artwork as preset names and keeps preview images self-contained", () => {
  const art = Object.keys(studioPalettes).filter(isStudioArt);
  expect(art).toContain("lagoon");
  for (const backdrop of art) {
    const timeline = StudioTimeline.parse({ clips: [], fps: 30, aspect: "source", backdrop });
    expect(timeline.backdrop).toBe(backdrop);
    const css = studioBackdrop(timeline);
    expect(studioBackdrop(timeline)).toBe(css);
    const source = decodeURIComponent(css.match(/"data:image\/svg\+xml,([^"]+)"/)?.[1] ?? "");
    expect(source).toContain('preserveAspectRatio="none"');
    expect(source).toContain("<linearGradient");
    expect(source).toContain("<path");
    expect(source).not.toMatch(/<script|<image|href=|<foreignObject/);
  }
  expect(isStudioArt("constructor")).toBe(false);
  expect(StudioTimeline.safeParse({ clips: [], fps: 30, aspect: "source", backdrop: "external" }).success).toBe(false);
});

it("samples curves and mountain ridges at export coordinates in portrait and landscape", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "studio-gallery-"));
  try {
    const out = join(cwd, "background.pam");
    for (const [w, h] of [
      [160, 90],
      [90, 160],
    ] as const) {
      for (const backdrop of ["lagoon", "alpenglow", "pulse", "ember", "blossom"] as const) {
        const sample = studioArtSampler(backdrop, w, h);
        const midX = Math.floor(w / 2),
          midY = Math.floor(h / 2);
        await frame(
          out,
          { x: 0, y: 0, w, h },
          { x: midX - 15, y: midY - 15, w: 30, h: 30 },
          {
            aspect: "source",
            fps: 30,
            clips: [],
            radius: 0,
            shadow: 0,
            backdrop,
          },
        );
        const rgba = (await readFile(out)).subarray(-w * h * 4);
        expect(rgba[(midY * w + midX) * 4 + 3]).toBe(0);
        const distinct = new Set<number>();
        for (const [x, y] of [
          [0, 0],
          [w - 1, h - 1],
          [midX, 0],
          [midX, h - 1],
          [1, midY],
          [w - 2, midY],
        ] as const) {
          const color = sample(x, y);
          const i = (y * w + x) * 4;
          expect(rgba.readUIntBE(i, 3)).toBe(color);
          expect(rgba[i + 3]).toBe(255);
          distinct.add(color);
        }
        expect(distinct.size).toBeGreaterThan(3);
      }
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
