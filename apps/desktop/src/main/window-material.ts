import type { BrowserWindow } from "electron";

export const MAC_WINDOW_VIBRANCY = "popover" as const;

/** DWM system backdrops require Windows 11 22H2 (build 22621). */
export function supportsMica(platform: NodeJS.Platform, release: string): boolean {
  return platform === "win32" && Number(release.split(".")[2]) >= 22621;
}

/** The renderer keeps its solid canvas until the window has accepted Mica.
 * On exit, restore the palette before withdrawing the system backdrop. */
export function createMicaMaterial(
  win: Pick<BrowserWindow, "setBackgroundMaterial" | "setBackgroundColor">,
  initial: string,
) {
  let background = initial;
  let active = false;
  return {
    get background() {
      return background;
    },
    update(color: string, enabled = active): boolean {
      const changed = color !== background;
      background = color;
      if (active === enabled) {
        if (changed && !active) win.setBackgroundColor(color);
        return active;
      }
      if (enabled) {
        try {
          win.setBackgroundMaterial("mica");
          win.setBackgroundColor("#00000000");
          active = true;
          return true;
        } catch {
          // Some desktop sessions do not provide a compositor.
        }
      }
      win.setBackgroundColor(background);
      active = false;
      try {
        win.setBackgroundMaterial("none");
      } catch {
        // The opaque window background already covers the material.
      }
      return false;
    },
  };
}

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
