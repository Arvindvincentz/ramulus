// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { canModelPortrait, forgetPortrait, portraitModel } from "./portrait-model.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shares in-flight sampling, isolates pose buffers and retires models with their URL", async () => {
  const fetch = vi.fn(async () => new Response(new Uint8Array(32), { headers: { "content-type": "image/png" } }));
  vi.stubGlobal("fetch", fetch);
  const decode = vi.fn(async () => {});
  vi.stubGlobal(
    "Image",
    class {
      naturalWidth = 16;
      naturalHeight = 16;
      decode = decode;
    },
  );
  const pixels = new Uint8ClampedArray(16 * 16 * 4).fill(220);
  const read = vi.fn(() => ({ width: 16, height: 16, data: pixels }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
    getImageData: read,
  } as unknown as CanvasRenderingContext2D);
  const source = { src: "blob:test-still", cover: false, size: 16 };
  const [a, b, ok] = await Promise.all([
    portraitModel(source),
    portraitModel({ ...source }),
    canModelPortrait(source.src),
  ]);
  expect(ok).toBe(true);
  expect(a).toBeTruthy();
  expect(a).toBe(b);
  const out = { data: pixels.slice(), width: 16, height: 16 } as ImageData;
  a!.draw(out, { eyes: { x: 0, y: 0 }, head: { x: 0.7, y: 0.1 } });
  const copy = out.data.slice();
  b!.draw({ ...out, data: out.data.slice() } as ImageData, { eyes: { x: 0, y: 0 }, head: { x: -0.7, y: -0.2 } });
  expect(out.data).toEqual(copy);
  expect(await portraitModel(source)).toBe(a);
  expect(read).toHaveBeenCalledTimes(1);
  expect(await portraitModel({ ...source, cover: true })).not.toBe(a);
  expect(fetch).toHaveBeenCalledTimes(1);
  forgetPortrait(source.src);
  expect(await portraitModel(source)).not.toBe(a);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(decode).toHaveBeenCalledTimes(3);
  forgetPortrait(source.src);
});
it("avoids freezing animated files and never fetches remote URLs to inspect images", async () => {
  const fetch = vi.fn(async () => new Response("GIF89a", { headers: { "content-type": "image/gif" } }));
  vi.stubGlobal("fetch", fetch);
  expect(await canModelPortrait("https://example.test/image")).toBe(false);
  expect(await canModelPortrait("blob:test-animated")).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
  forgetPortrait("blob:test-animated");
});
