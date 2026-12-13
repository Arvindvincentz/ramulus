import { createHostStore } from "@ramulus/client";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { defaultPrefs, extractSyncedPrefs } from "../state/ui-store.ts";
import { Workbench } from "../Workbench.tsx";
import { setNativeDisplayCorners, setNativeSafeAreaInsets } from "./environment.ts";

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true, writable: true });
  window.dispatchEvent(new Event("resize"));
}

describe("mobile large-corner adaptation, floating sheets & H5 fullscreen controls", () => {
  const prevW = window.innerWidth;
  const prevH = window.innerHeight;

  afterEach(() => {
    cleanup();
    setViewport(prevW, prevH);
    setNativeDisplayCorners(null);
    setNativeSafeAreaInsets({ top: 0, right: 0, bottom: 0, left: 0 });
    localStorage.clear();
  });

  it("keeps cornerFit device-local (excluded from Host-synced portable preferences)", () => {
    const portable = extractSyncedPrefs({ ...defaultPrefs(), cornerFit: "large" }).data as Record<string, unknown>;
    expect("cornerFit" in portable).toBe(false);
  });

  it("exposes screen corner fit presets and quick H5 fullscreen toggle in Mobile More Hub and syncs :root tokens", async () => {
    setViewport(393, 873);
    let fullscreen = false;
    const fsEvents = new EventTarget();
    const setFullscreen = (active: boolean) => {
      fullscreen = active;
      fsEvents.dispatchEvent(new Event("change"));
    };

    const client = createFixtureClient();
    const store = createHostStore(client);
    store.start();
    const basePlatform = webPlatform();
    const platform = {
      ...basePlatform,
      window: {
        ...basePlatform.window,
        fullscreen: {
          isActive: () => fullscreen,
          subscribe: (onChange: () => void) => {
            fsEvents.addEventListener("change", onChange);
            return () => fsEvents.removeEventListener("change", onChange);
          },
          toggle: async () => setFullscreen(!fullscreen),
        },
      },
    };

    try {
      render(<Workbench store={store} platform={platform} synthetic />);
      const root = document.documentElement;
      expect(root.dataset.tier).toBe("mobile");
      expect(root.dataset.cornerFit).toBe("off");
      expect(root.dataset.sheetFloat).toBeUndefined();
      expect(root.dataset.fullscreen).toBeUndefined();

      // Switch to More tab -> verify Screen Corner Fit + quick H5 Fullscreen controls appear
      fireEvent.click(screen.getByRole("button", { name: "更多" }));
      expect(screen.getByText("屏幕圆角避让")).toBeTruthy();

      // Entering fullscreen keeps corner fit off until the user opts in.
      expect(screen.getByRole("button", { name: "关闭", pressed: true })).toBeTruthy();
      const enterFsBtn = screen.getByRole("button", { name: "进入全屏" });
      await act(async () => {
        fireEvent.click(enterFsBtn);
      });
      expect(root.dataset.fullscreen).toBe("true");
      expect(root.dataset.cornerFit).toBe("off");
      expect(root.dataset.sheetFloat).toBeUndefined();
      expect(screen.getByRole("button", { name: "退出全屏" })).toBeTruthy();

      // Switch preset to Large -> 54px nominal bezel -> 44px concentric sheet bottom radius
      fireEvent.click(screen.getByRole("button", { name: "大圆角" }));
      expect(root.dataset.cornerFit).toBe("large");
      expect(root.style.getPropertyValue("--screen-r-bl-raw")).toBe("54px");
      expect(root.style.getPropertyValue("--sheet-float-raw")).toBe("10px");
      expect(root.style.getPropertyValue("--sheet-bottom-r-raw")).toBe("44px");
      expect(Number.parseInt(root.style.getPropertyValue("--sat-corner-raw"), 10)).toBeGreaterThanOrEqual(16);
      expect(Number.parseInt(root.style.getPropertyValue("--sab-corner-raw"), 10)).toBeGreaterThanOrEqual(16);

      // Switch preset to Off -> disables corner avoidance and restores flush sheets
      fireEvent.click(screen.getByRole("button", { name: "关闭" }));
      expect(root.dataset.cornerFit).toBe("off");
      expect(root.dataset.sheetFloat).toBeUndefined();
      expect(root.style.getPropertyValue("--sheet-float-raw")).toBe("0px");
      expect(root.style.getPropertyValue("--sheet-bottom-r-raw")).toBe("0px");
      expect(root.style.getPropertyValue("--sat-corner-raw")).toBe("0px");
      expect(root.style.getPropertyValue("--sab-corner-raw")).toBe("0px");

      // Back to Auto with native Android 12+ RoundedCorner reported -> tracks exact hardware corners
      fireEvent.click(screen.getByRole("button", { name: "自动" }));
      expect(root.dataset.cornerFit).toBe("auto");
      expect(root.dataset.sheetFloat).toBe("on");
      act(() => {
        setNativeDisplayCorners({ topLeft: 50, topRight: 50, bottomRight: 50, bottomLeft: 50 });
      });
      expect(root.style.getPropertyValue("--screen-r-br-raw")).toBe("50px");
      expect(root.style.getPropertyValue("--sheet-bottom-r-raw")).toBe("40px");
    } finally {
      store.stop();
      client.dispose();
    }
  });
});
