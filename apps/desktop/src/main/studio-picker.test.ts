import { describe, expect, it, vi } from "vitest";
import {
  confirmedBounds,
  hitWindow,
  normalizedSelection,
  type StudioTargetCard,
  validPickerState,
} from "../shared/studio-picker.ts";
import { studioDocument } from "./studio.ts";
import { pickerHTML, pickerSize, placePicker } from "./studio-picker.ts";

vi.mock("electron", () => ({ BrowserWindow: class {}, screen: {}, ipcMain: {}, globalShortcut: {}, Menu: {} }));
const target: StudioTargetCard = {
  id: "window:1",
  label: "Test",
  kind: "window",
  bounds: { x: -400, y: -30, width: 400, height: 180 },
};
describe("on-screen recording selector", () => {
  it("places both controls outside a window when there is room and fits a smaller second display", () => {
    const area = { x: -1200, y: -900, width: 1200, height: 900 };
    const target = { x: -990, y: -840, width: 810, height: 450 };
    const below = placePicker(area, target);
    expect(below.y - 66).toBeGreaterThan(target.y + target.height);
    const above = placePicker(area, { ...target, y: -520 });
    expect(above.y + above.height).toBeLessThan(-520);
    const small = placePicker({ ...area, width: 640 }, target);
    expect(small).toMatchObject({ width: 616, height: 96 });
    expect(small.x + small.width).toBeLessThanOrEqual(-560);
  });
  it("confirms the exact display-local crop even when the second screen has a negative origin", () => {
    const display = { ...target, kind: "display" as const };
    expect(confirmedBounds(display, { x: 0.251, y: 0.2, width: 0.5, height: 0.5 })).toEqual({
      x: -299,
      y: 6,
      width: 199,
      height: 89,
    });
    expect(confirmedBounds(target, { x: 0, y: 0, width: 1, height: 1 })).toBeNull();
    expect(confirmedBounds(display, { x: 0, y: 0.5, width: 1, height: 0.75 })).toBeNull();
  });
  it("maps either drag direction without reaching beyond a display", () => {
    const a = { x: 40, y: 20 },
      b = { x: 140, y: 70 };
    expect(normalizedSelection(a, b, 200, 100)).toEqual({ x: 0.2, y: 0.2, width: 0.5, height: 0.5 });
    expect(normalizedSelection(b, a, 200, 100)).toEqual(normalizedSelection(a, b, 200, 100));
    expect(normalizedSelection({ x: -20, y: -15 }, b, 200, 100)).toEqual({ x: 0, y: 0, width: 0.7, height: 0.7 });
    expect(normalizedSelection(a, a, 200, 100)).toBeNull();
  });
  it("preserves front-to-back order, space and half-open bounds", () => {
    const other = { ...target, id: "window:2" };
    expect(hitWindow([target, other], -200, 0)).toBe(target);
    expect(hitWindow([{ ...target, onCurrentSpace: false }, other], -200, 0)).toBe(other);
    expect(hitWindow([target], 0, 34)).toBeUndefined();
    expect(hitWindow([{ ...target, kind: "display" }], -1, 1)).toBeUndefined();
  });
  it("does not accept invalid window geometry or embed window names in HTML", () => {
    const s = {
      cameras: [],
      cameraId: "",
      cameraActual: "",
      resolution: 720,
      micLabel: "",
      workspace: "Test",
      targets: [target],
      agents: [],
      selected: null,
      delay: 3,
      fps: 30,
      error: "",
    };
    expect(validPickerState(s)).toBe(true);
    expect(validPickerState({ ...s, targets: [{ ...target, bounds: { width: 1 } }] })).toBe(false);
    const html = pickerHTML("zh-CN");
    expect(html).toContain("目标列表");
    expect(html).not.toContain('data-action="record"');
    expect(pickerSize(1440)).toEqual({ width: 968, height: 54 });
    expect(pickerSize(600)).toEqual({ width: 576, height: 96 });
    expect(html).not.toContain("undefined");
    expect(html).not.toMatch(/<script|getUserMedia|https?:/);
    for (const action of ["stop", "workbench", "save", "more"]) {
      expect(studioDocument("controls", "en")).toContain(`data-action="${action}"`);
    }
  });
});
it("gives explicit source choices, a disabled record button, and a cancel route on all desktop masks", () => {
  for (const locale of ["en", "zh-CN"] as const) {
    const html = pickerHTML(locale);
    for (const key of [
      "display",
      "window",
      "area",
      "mic",
      "camera",
      "system",
      "details",
      "cursor",
      "settings",
      "cameraMenu",
      "micMenu",
      "close",
    ])
      expect(html).toContain(`data-action="${key}"`);
    expect(pickerHTML(locale, "summary")).toMatch(/<button data-action="record"[^>]*disabled/);
    for (const kind of ["display", "window", "area"] as const) {
      const page = pickerHTML(locale, kind);
      expect(page).toContain('id="abort"');
      expect(page).not.toContain('data-action="record"');
    }
  }
});
