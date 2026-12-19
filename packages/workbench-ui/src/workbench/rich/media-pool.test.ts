import { afterEach, expect, it, vi } from "vitest";
import {
  clearDecodedImageCacheForTest,
  forgetDecodedImageUrl,
  getCachedImageDim,
  isUrlDecoded,
  markUrlDecoded,
  predecodeImageUrl,
} from "./image-decode-cache.ts";
import { mediaUrlPool } from "./media-pool.ts";
import { getPreparedImageBlobSync, prepareSvgTextBlob } from "./svg-utils.ts";

afterEach(() => {
  mediaUrlPool.purgeScope("*");
  clearDecodedImageCacheForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("shares a single expiry timer and gives a retained image its full grace period on release", () => {
  vi.useFakeTimers();
  let sequence = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:idle-${++sequence}`);
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const initialTimers = vi.getTimerCount();
  for (let index = 0; index < 32; index++) {
    mediaUrlPool.release(mediaUrlPool.acquire("host", String(index), new Blob(["x"])));
  }
  expect(vi.getTimerCount()).toBe(initialTimers + 1);
  vi.advanceTimersByTime(10_000);
  const first = mediaUrlPool.retain("host", "0")!;
  const second = mediaUrlPool.retain("host", "1")!;
  mediaUrlPool.release(first);
  vi.advanceTimersByTime(20_000);
  expect(revoke).toHaveBeenCalledTimes(30);
  expect(mediaUrlPool.peek("host", "0")).toBe(first);
  vi.advanceTimersByTime(10_000);
  expect(mediaUrlPool.peek("host", "0")).toBeNull();
  expect(mediaUrlPool.peek("host", "1")).toBe(second);
  expect(vi.getTimerCount()).toBe(initialTimers);
  mediaUrlPool.release(second);
  mediaUrlPool.trimUnused();
  expect(vi.getTimerCount()).toBe(initialTimers);
});

it("bounds retained URL characters even below the image count limit", () => {
  const prefix = `data:image/png;base64,${"a".repeat(1024 * 1024)}`;
  const sources = Array.from({ length: 8 }, (_, index) => `${prefix}${index}`);
  for (const src of sources) markUrlDecoded(src);
  expect(sources.map(isUrlDecoded)).toEqual([false, false, false, false, false, true, true, true]);
  const last = sources.at(-1)!;
  for (let count = 0; count < 5; count++) markUrlDecoded(last, { width: 4, height: 8 });
  markUrlDecoded(prefix.repeat(5));
  expect(sources.filter(isUrlDecoded)).toHaveLength(3);
  expect(getCachedImageDim(last)).toEqual({ width: 4, height: 8 });
  for (const src of sources) forgetDecodedImageUrl(src);
  for (const src of sources.slice(0, 3)) markUrlDecoded(src);
  expect(sources.slice(0, 3).every(isUrlDecoded)).toBe(true);
});

it("ignores a retired decode even when the same source is already being retried", async () => {
  const images: StubImage[] = [];
  class StubImage {
    naturalWidth = 12;
    naturalHeight = 8;
    onload: (() => void) | null = null;
    constructor() {
      images.push(this);
    }
  }
  vi.stubGlobal("Image", StubImage);
  const src = "blob:retry";
  const first = predecodeImageUrl(src);
  forgetDecodedImageUrl(src);
  const retry = predecodeImageUrl(src);
  images[0]!.onload!();
  expect(await first).toBeNull();
  expect(isUrlDecoded(src)).toBe(false);
  expect(predecodeImageUrl(src)).toBe(retry);
  images[1]!.onload!();
  expect(await retry).toEqual({ width: 12, height: 8 });
  expect(images).toHaveLength(2);
});

it("decodes an already complete image once even when load fires during decode", async () => {
  const decode = vi.fn(async () => {});
  class CompleteImage {
    naturalWidth = 12;
    naturalHeight = 8;
    complete = true;
    decode = decode;
    onload: (() => void) | null = null;
    set src(_src: string) {
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal("Image", CompleteImage);
  expect(await predecodeImageUrl("blob:warm")).toEqual({ width: 12, height: 8 });
  expect(decode).toHaveBeenCalledTimes(1);
});

it("keeps referenced versions alive, and purges every version of the retired scope", () => {
  vi.useFakeTimers();
  let sequence = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:test-${++sequence}`);
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const first = mediaUrlPool.acquire("first-host", "picture", new Blob(["a"]));
  const next = mediaUrlPool.acquire("first-host", "picture", new Blob(["b"]));
  expect(mediaUrlPool.isLeased(first)).toBe(true);
  const other = mediaUrlPool.acquire("second-host", "picture", new Blob(["c"]));
  vi.advanceTimersByTime(31_000);
  expect(revoke).not.toHaveBeenCalled();
  mediaUrlPool.release(first);
  expect(mediaUrlPool.isLeased(first)).toBe(false);
  expect(revoke.mock.calls).toEqual([[first]]);
  const latest = mediaUrlPool.acquire("first-host", "picture", new Blob(["d"]));
  mediaUrlPool.purgeScope("first-host");
  expect(revoke.mock.calls).toEqual([[first], [next], [latest]]);
  expect(mediaUrlPool.peek("second-host", "picture")).toBe(other);
});

it("drops an oversized idle Blob immediately and preserves the live thumbnail", () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  let sequence = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:test-${++sequence}`);
  const small = mediaUrlPool.acquire("host", "thumb", new Blob(["x"]));
  const warm = mediaUrlPool.acquire("host", "warm", new Blob(["y"]));
  mediaUrlPool.release(warm);
  const large = new Blob(["oversized"]);
  Object.defineProperty(large, "size", { value: 49 * 1024 * 1024 });
  const url = mediaUrlPool.acquire("host", "preview", large);
  mediaUrlPool.release(url);
  expect(revoke.mock.calls).toEqual([[url]]);
  expect(mediaUrlPool.peek("host", "thumb")).toBe(small);
  expect(mediaUrlPool.peek("host", "warm")).toBe(warm);
  expect(mediaUrlPool.peek("host", "preview")).toBeNull();
});

it("matches exact Blobs via peekBlob and evicts decodedImageCache entries when URLs drop", () => {
  let seq = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:decoded-${++seq}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

  const blobA = new Blob(["a"], { type: "image/png" });
  const blobB = new Blob(["b"], { type: "image/png" });
  const urlA = mediaUrlPool.acquire("file-preview", "ws1:a.png", blobA);

  expect(mediaUrlPool.peekBlob("file-preview", "ws1:a.png", blobA)).toBe(urlA);
  expect(mediaUrlPool.peekBlob("file-preview", "ws1:a.png", blobB)).toBeNull();

  markUrlDecoded(urlA, { width: 1200, height: 800 });
  expect(isUrlDecoded(urlA)).toBe(true);
  expect(getCachedImageDim(urlA)).toEqual({ width: 1200, height: 800 });

  mediaUrlPool.purgeScope("file-preview");
  expect(isUrlDecoded(urlA)).toBe(false);
  expect(getCachedImageDim(urlA)).toBeNull();
});

it("reuses prepared SVG Blob identity across prefetch and preview for Frame-0 peekBlob hits", () => {
  let seq = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:svg-${++seq}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

  const markup = '<svg viewBox="0 0 120 80"><rect width="120" height="80" fill="#3a6" /></svg>';
  const prefetched = prepareSvgTextBlob(markup);
  const rendered = prepareSvgTextBlob(markup);
  expect(prefetched).toBeInstanceOf(Blob);
  expect(rendered).toBe(prefetched);
  expect(getPreparedImageBlobSync(prefetched!)).toBe(prefetched);

  const url = mediaUrlPool.acquire("file-preview", "ws1:prism.svg", prefetched!);
  expect(mediaUrlPool.peekBlob("file-preview", "ws1:prism.svg", rendered!)).toBe(url);
});
