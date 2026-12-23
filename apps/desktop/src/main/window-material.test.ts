import { expect, it, vi } from "vitest";
import { createMicaMaterial, supportsMica } from "./window-material.ts";

it("only offers the system backdrop on Windows 11 22H2 and newer", () => {
  expect(supportsMica("win32", "10.0.19045")).toBe(false);
  expect(supportsMica("win32", "10.0.22000")).toBe(false);
  expect(supportsMica("win32", "10.0.22621")).toBe(true);
  expect(supportsMica("win32", "10.0.26100")).toBe(true);
  expect(supportsMica("win32", "unknown")).toBe(false);
  expect(supportsMica("linux", "10.0.26100")).toBe(false);
});

it("keeps an opaque base through material changes without repeating native calls", () => {
  const ops: string[] = [];
  const win = {
    setBackgroundMaterial: (mode: string) => {
      ops.push(mode);
    },
    setBackgroundColor: (color: string) => {
      ops.push(color);
    },
  };
  const material = createMicaMaterial(win, "#eeeeee");
  expect(material.update("#eeeeee", false)).toBe(false);
  expect(ops).toEqual([]);
  expect(material.update("#eeeeee", true)).toBe(true);
  expect(material.update("#131418")).toBe(true);
  expect(material.update("#131418", true)).toBe(true);
  expect(ops).toEqual(["mica", "#00000000"]);
  expect(material.update(material.background, false)).toBe(false);
  expect(ops).toEqual(["mica", "#00000000", "#131418", "none"]);
});

it("restores a solid palette when Windows cannot attach the backdrop", () => {
  const win = {
    setBackgroundMaterial: vi.fn(() => {
      throw new Error("No compositor");
    }),
    setBackgroundColor: vi.fn(),
  };
  expect(createMicaMaterial(win, "#ffffff").update("#131418", true)).toBe(false);
  expect(win.setBackgroundColor).toHaveBeenCalledExactlyOnceWith("#131418");
});
