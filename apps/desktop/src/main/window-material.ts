import type { BrowserWindow } from "electron";

export const MAC_WINDOW_VIBRANCY = "popover" as const;

export function createWindowMaterial(
  win: Pick<BrowserWindow, "setVibrancy" | "setBackgroundColor">,
  requested: boolean,
  background: string,
  reduced: boolean,
) {
  let active = requested && !reduced;

  function update(reduceTransparency: boolean, next: { enabled?: boolean; bgColor?: string } = {}) {
    requested = next.enabled ?? requested;
    const enabled = requested && !reduceTransparency;
    const color = next.bgColor ?? background;
    if (enabled && !active) {
      win.setVibrancy(MAC_WINDOW_VIBRANCY);
      win.setBackgroundColor("#00000000");
    } else if (!enabled) {
      if (active || color !== background) win.setBackgroundColor(color);
      if (active) win.setVibrancy(null);
    }
    active = enabled;
    background = color;
  }

  function refresh(reduceTransparency: boolean) {
    if (active && !reduceTransparency) win.setVibrancy(MAC_WINDOW_VIBRANCY);
  }

  return {
    update,
    refresh,
    get background() {
      return background;
    },
  };
}
