import type { BrowserWindow, TitleBarOverlay } from "electron";

export function titleBarOverlay(dark: boolean) {
  return {
    color: "#00000000",
    symbolColor: dark ? "#ffffff" : "#000000",
    height: 44,
  } satisfies TitleBarOverlay;
}

// A hidden Electron frame keeps menu accelerators but has no native menu bar
// for autoHideMenuBar to reveal. Show the current application menu on Alt up.
export function installOverlayMenu(win: BrowserWindow, show: () => void) {
  let pending = false;
  const cancel = () => {
    pending = false;
  };
  win.on("blur", cancel);
  win.webContents.on("before-mouse-event", (_event, mouse) => {
    if (mouse.type === "mouseDown" || mouse.type === "mouseWheel") cancel();
  });
  win.webContents.on("before-input-event", (_event, input) => {
    const alt =
      input.key === "Alt" &&
      !input.shift &&
      !input.control &&
      !input.meta &&
      !input.isComposing &&
      !input.modifiers.includes("altGr");
    const open = pending && alt && input.type === "keyUp";
    pending = alt && input.type === "keyDown" && !input.isAutoRepeat;
    if (open && win.isFocused()) show();
  });
}
