import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { installOverlayMenu, titleBarOverlay } from "./title-bar-overlay.ts";

it("keeps the caption transparent with contrasting native buttons", () => {
  expect(titleBarOverlay(false)).toEqual({ color: "#00000000", symbolColor: "#000000", height: 44 });
  expect(titleBarOverlay(true)).toEqual({ color: "#00000000", symbolColor: "#ffffff", height: 44 });
});

it("opens the menu only on a standalone Alt release in the focused window", () => {
  const webContents = new EventEmitter();
  const win = Object.assign(new EventEmitter(), { webContents, isFocused: vi.fn(() => true) });
  const show = vi.fn();
  installOverlayMenu(win as unknown as BrowserWindow, show);
  const key = (type: "keyDown" | "keyUp", input = {}) =>
    webContents.emit("before-input-event", {}, { type, key: "Alt", modifiers: [], ...input });

  key("keyUp");
  key("keyDown");
  key("keyDown", { key: "ArrowLeft" });
  key("keyUp");
  key("keyDown", { control: true });
  key("keyUp");
  key("keyDown", { modifiers: ["altGr"] });
  key("keyUp");
  key("keyDown");
  webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
  key("keyUp");
  key("keyDown");
  win.emit("blur");
  key("keyUp");
  key("keyDown");
  expect(show).not.toHaveBeenCalled();
  key("keyUp");
  expect(show).toHaveBeenCalledOnce();
});
