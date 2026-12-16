import { describe, expect, it } from "vitest";
import { type PortraitEyes, portraitFit } from "./portrait-depth.ts";
import { modelInkFace } from "./portrait-ink.ts";

const width = 128;
const fit = portraitFit(width, width, width, false);
const pair: PortraitEyes = [
  [0.32, 0.38],
  [0.67, 0.45],
];
const straight = { head: { x: 0, y: 0 }, eyes: { x: 0, y: 0 } };

function illustration() {
  const data = new Uint8ClampedArray(width * width * 4);
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < width; x++) {
      const eye = pair.some(([a, b]) => ((x - width * a) / 6) ** 2 + ((y - width * b) / 8) ** 2 < 1);
      const color = eye ? [37, 31, 35] : y >= 80 ? [x, 211 - y, 152] : [100, 168, 194];
      data.set([...color, 255], (y * width + x) * 4);
    }
  }
  return { width, height: width, data } as ImageData;
}

function eyeStats(img: ImageData) {
  let count = 0,
    xs = 0;
  for (let y = 25; y < 70; y++) {
    for (let x = 15; x < 65; x++) {
      if (Number(img.data[(width * y + x) * 4 + 1]) < 75) {
        count++;
        xs += x;
      }
    }
  }
  return { count, x: xs / count };
}

describe("marked painted portraits", () => {
  it("moves intact ink in either direction and leaves the foreground and source unchanged", () => {
    const source = illustration();
    const output = illustration();
    const draw = modelInkFace(source, fit, pair)!;
    draw(output, { ...straight, eyes: { x: 1, y: 0 } });
    const right = eyeStats(output);
    draw(output, { ...straight, eyes: { x: -1, y: 0 } });
    const left = eyeStats(output);
    expect(left.x).toBeLessThan(eyeStats(source).x - 1);
    expect(right.x).toBeGreaterThan(eyeStats(source).x + 1);
    expect(Math.abs(right.count - left.count)).toBeLessThan(8);
    draw(output, { head: { x: -0.85, y: 0.4 }, eyes: { x: -1, y: 0 } });
    expect(output.data.slice(80 * width * 4)).toEqual(source.data.slice(80 * width * 4));
    expect(source.data).toEqual(illustration().data);
  });

  it("closes along a tilted baseline, supports smiling and restores both eyes regardless of marking order", () => {
    const source = illustration();
    const output = illustration();
    const draw = modelInkFace(source, fit, [pair[1], pair[0]])!;
    draw(output, straight);
    const opened = output.data.slice();
    draw(output, straight, 1);
    const closed = output.data.slice();
    expect(eyeStats(output).count).toBeGreaterThan(0);
    expect(eyeStats(output).count).toBeLessThan(eyeStats(source).count / 4);
    draw(output, straight, 1, true);
    expect(output.data).not.toEqual(closed);
    draw(output, straight);
    expect(output.data).toEqual(opened);
  });

  it("declines clipped, coincident, translucent and low-contrast marks", () => {
    const image = illustration();
    expect(modelInkFace(image, fit, [[0, 0.3], pair[1]])).toBeNull();
    expect(modelInkFace(image, fit, [pair[0], pair[0]])).toBeNull();
    expect(
      modelInkFace(image, fit, [
        [0.22, 0.65],
        [0.76, 0.65],
      ]),
    ).toBeNull();
    image.data[(48 * width + 40) * 4 + 3] = 0;
    expect(modelInkFace(image, fit, pair)).toBeNull();
  });
});

it("contains every changed pixel within the upload rectangle, even on a blink", () => {
  const source = illustration();
  const output = illustration();
  const draw = modelInkFace(source, fit, pair)!;
  const prev = output.data.slice();
  for (const x of [-1, 0, 1])
    for (const y of [-1, 0, 1])
      for (const lid of [1, 0]) {
        const [left, top, w, h] = draw(output, { head: { x, y }, eyes: { x: -x, y: -y } }, lid, true);
        expect(w * h).toBeLessThan(width * width);
        let outside = 0;
        for (let i = 0; i < prev.length; i++) {
          if (prev[i] === output.data[i]) continue;
          const px = (i >> 2) % width,
            py = Math.floor((i >> 2) / width);
          if (px < left || py < top || px >= left + w || py >= top + h) outside++;
        }
        expect(outside).toBe(0);
        prev.set(output.data);
      }
});
