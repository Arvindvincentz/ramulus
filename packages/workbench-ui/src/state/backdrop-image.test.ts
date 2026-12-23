import { afterEach, describe, expect, it, vi } from "vitest";
import { canCachePhotoBlur, normalizeBackdropImage } from "./backdrop-image.ts";

describe("backdrop image normalization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("does not freeze animated backgrounds or assume unsupported images are static", async () => {
    const photo = (type: string) => new Blob(["sample"], { type });
    const close = vi.fn();
    let animated = true;
    vi.stubGlobal(
      "ImageDecoder",
      class {
        tracks = { ready: Promise.resolve(), selectedTrack: { animated } };
        close = close;
      },
    );
    expect(await canCachePhotoBlur(photo("image/jpeg"))).toBe(true);
    expect(await canCachePhotoBlur(photo("image/gif"))).toBe(false);
    expect(await canCachePhotoBlur(photo("image/svg+xml"))).toBe(false);
    expect(await canCachePhotoBlur(photo("image/webp"))).toBe(false);
    expect(await canCachePhotoBlur(photo("image/png"))).toBe(false);
    animated = false;
    expect(await canCachePhotoBlur(photo("image/png"))).toBe(true);
    expect(close).toHaveBeenCalledTimes(3);
    vi.stubGlobal("ImageDecoder", undefined);
    expect(await canCachePhotoBlur(photo("image/webp"))).toBe(false);
  });

  it("downsizes oversized static raster images to the configured edge budget", async () => {
    class FakeImage {
      naturalWidth = 8000;
      naturalHeight = 4000;
      width = 8000;
      height = 4000;
      src = "";
      decode = vi.fn(async () => undefined);
    }
    vi.stubGlobal("Image", FakeImage);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:backdrop");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const context = {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low" as ImageSmoothingQuality,
      drawImage: vi.fn(),
    };
    const resized = new Blob(["resized"], { type: "image/webp" });
    const canvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => context),
      toBlob: vi.fn((callback: BlobCallback) => callback(resized)),
    } as unknown as HTMLCanvasElement;
    const createElement = vi.spyOn(document, "createElement").mockImplementation((tagName: string) => {
      if (tagName === "canvas") return canvas;
      return document.createElementNS("http://www.w3.org/1999/xhtml", tagName);
    });

    const result = await normalizeBackdropImage(new Blob(["original"], { type: "image/jpeg" }), {
      maxBytes: 1024 * 1024,
      maxEdge: 4096,
      maxPixels: 12_000_000,
    });

    expect(result).toBe(resized);
    expect(canvas.width).toBe(4096);
    expect(canvas.height).toBe(2048);
    expect(context.drawImage).toHaveBeenCalledOnce();
    expect(createElement).toHaveBeenCalledWith("canvas");
  });

  it("keeps vector and animated formats untouched", async () => {
    class FakeImage {
      naturalWidth = 8000;
      naturalHeight = 4000;
      width = 8000;
      height = 4000;
      src = "";
      decode = vi.fn(async () => undefined);
    }
    vi.stubGlobal("Image", FakeImage);
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:backdrop");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const createElement = vi.spyOn(document, "createElement");
    const original = new Blob(["original"], { type: "image/gif" });

    await expect(
      normalizeBackdropImage(original, { maxBytes: 1024 * 1024, maxEdge: 512, maxPixels: 100_000 }),
    ).resolves.toBe(original);
    expect(createElement).not.toHaveBeenCalledWith("canvas");
  });
});
