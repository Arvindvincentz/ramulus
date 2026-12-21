import { describe, expect, it } from "vitest";
import { resumableBinarySize, resumableBinarySuffix } from "./file-preview.ts";

const size = 1024 * 1024;
describe("binary suffix limits", () => {
  it("uses the entire representation size, including the preview consent boundary", () => {
    expect(resumableBinarySize(size - 1)).toBe(false);
    expect(resumableBinarySize(size)).toBe(true);
    expect(resumableBinarySize(5 * size)).toBe(true);
    expect(resumableBinarySize(5 * size + 1)).toBe(false);
    expect(resumableBinarySize(size + 0.5)).toBe(false);
    expect(resumableBinarySuffix(5 * size + 1, 2 * size, 5 * size)).toBe(false);
  });
  it("requires a real prefix, an exact end and more than one quarter left", () => {
    expect(resumableBinarySuffix(size, 0, size - 1)).toBe(false);
    expect(resumableBinarySuffix(size, 1, size - 1)).toBe(true);
    expect(resumableBinarySuffix(size, 1, size)).toBe(false);
    expect(resumableBinarySuffix(size, 1, size - 2)).toBe(false);
    expect(resumableBinarySuffix(size, size * 0.75 - 1, size - 1)).toBe(true);
    expect(resumableBinarySuffix(size, size * 0.75, size - 1)).toBe(false);
    expect(resumableBinarySuffix(size + 1, size * 0.75, size)).toBe(true);
  });
});
