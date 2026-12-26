// @vitest-environment happy-dom
import type { NativeDevice } from "@ramulus/core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyClientText } from "../platform-io.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { DeviceScreen } from "./DeviceScreen.tsx";

const { openSettings, menu, toast } = vi.hoisted(() => ({
  toast: vi.fn(),
  openSettings: vi.fn(),
  menu: vi.fn<(anchor: HTMLElement, items: MenuItem[]) => void>(),
}));
vi.mock("../shell/context.ts", () => {
  const api = { openSettings, overlays: { menu, toast } };
  return { useShell: () => api };
});
vi.mock("../i18n.tsx", () => ({ useT: () => (key: string) => key, useLocale: () => "en" }));
vi.mock("../platform-io.ts", () => ({ copyClientText: vi.fn() }));
vi.mock("./visual-context.ts", () => ({ sendVisualContextToAgent: vi.fn() }));

const base: NativeDevice = { kind: "simulator", id: "sim:A", name: "Test Phone", detail: "iOS", state: "ready" };
const sim: NativeDevice = { ...base, simulatorInput: "axe" };
beforeEach(() => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  openSettings.mockReset();
  menu.mockReset();
  toast.mockReset();
  vi.mocked(copyClientText).mockReset();
});

async function mount(device: NativeDevice, strict = false) {
  const perform = vi.fn(async () => {});
  const devices = {
    list: vi.fn(),
    screen: vi.fn(async () => new Blob()),
    logs: vi.fn(),
    perform: vi.fn(),
    result: vi.fn(),
  };
  const props = { device, devices, perform, visible: true, paneId: "test", workspace: null, capture: 0, busy: false };
  const view = render(<DeviceScreen {...props} />, { reactStrictMode: strict });
  const image = await screen.findByAltText(device.name);
  Object.defineProperties(image, {
    naturalWidth: { value: 1179, configurable: true },
    naturalHeight: { value: 2556, configurable: true },
    getBoundingClientRect: { value: () => ({ left: 10, top: 25, width: 393, height: 852 }) },
    setPointerCapture: { value: vi.fn() },
  });
  fireEvent.load(image);
  function pointer(type: "pointerdown" | "pointerup" | "pointercancel", x = 110, y = 225) {
    fireEvent(
      image,
      new PointerEvent(type, { pointerId: 1, isPrimary: true, button: 0, bubbles: true, clientX: x, clientY: y }),
    );
  }
  return {
    image,
    pointer,
    perform,
    devices,
    update: (busy: boolean) => view.rerender(<DeviceScreen {...props} busy={busy} />),
  };
}

describe("device screen input", () => {
  it("keeps the original image and capture loop while entering immersive mode and dismisses zoom first", async () => {
    const { image, devices, perform } = await mount(sim);
    const live = image.closest(".device-live");
    if (!live) throw new Error("missing");
    const show = vi.fn();
    Object.defineProperty(live, "showPopover", { value: show });
    fireEvent.click(screen.getByLabelText("computer.hud.immersiveEnter"));
    expect(show).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBe(live);
    fireEvent.click(screen.getByRole("button", { name: "mobileTools.zoom" }));
    expect(screen.getByRole("slider")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("slider")).toBeNull();
    expect(screen.getByRole("dialog")).toBe(live);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByAltText(sim.name)).toBe(image);
    expect(perform).not.toHaveBeenCalled();
    expect(devices.screen).toHaveBeenCalledTimes(1);
  });
  it("distinguishes fit from 1:1 even at equal scales and scopes keyboard focus to the zoom panel", async () => {
    const { image, perform } = await mount(sim);
    Object.defineProperties(image, { naturalWidth: { value: 100 }, naturalHeight: { value: 100 } });
    fireEvent.load(image);
    const zoom = screen.getByRole("button", { name: "mobileTools.zoom" });
    fireEvent.click(zoom, { detail: 0 });
    const slider = screen.getByRole("slider");
    expect(document.activeElement).toBe(slider);
    const fit = screen.getByRole("button", { name: "preview.fit" });
    const actual = screen.getByLabelText("media.lightbox.actualSize");
    const selected = () => [fit, actual].map((button) => button.getAttribute("aria-pressed"));
    expect(selected()).toEqual(["true", "false"]);
    fireEvent.click(actual);
    expect(selected()).toEqual(["false", "true"]);
    fireEvent.click(screen.getByLabelText("preview.zoomIn"));
    expect(selected()).toEqual(["false", "false"]);
    fireEvent.click(fit);
    expect(selected()).toEqual(["true", "false"]);
    fireEvent.keyDown(slider, { key: "Escape" });
    expect(document.activeElement).toBe(zoom);
    expect(perform).not.toHaveBeenCalled();
  });

  it("marks the effective pan mode, never forwarding a drag or a paused tap to the device", async () => {
    const { image, pointer, perform } = await mount(sim);
    fireEvent.click(screen.getByRole("button", { name: "mobileTools.zoom" }));
    fireEvent.click(screen.getByLabelText("preview.zoomIn"));
    fireEvent.keyDown(window, { key: "Escape" });
    const cursor = screen.getByLabelText("mobileTools.control");
    const hand = screen.getByLabelText("mobileTools.pan");
    expect(cursor.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(hand);
    expect(hand.getAttribute("aria-pressed")).toBe("true");
    expect(cursor.getAttribute("aria-pressed")).toBe("false");
    expect(image.dataset.move).toBe("true");
    pointer("pointerdown");
    pointer("pointerup", 200, 201);
    fireEvent.click(cursor);
    expect(image.dataset.input).toBe("true");
    fireEvent.click(screen.getByLabelText("mobileTools.pause"));
    expect(hand.getAttribute("aria-pressed")).toBe("true");
    expect(cursor.hasAttribute("disabled")).toBe(true);
    pointer("pointerdown");
    pointer("pointerup");
    expect(perform).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("media.lightbox.fit"));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "mobileTools.zoom" }));
  });

  it("filters locally, copies only matching log lines, and preserves the filter and last result across a failed refresh", async () => {
    const { devices } = await mount(sim, true);
    devices.logs.mockResolvedValueOnce({ text: "A ERR[1]\r\nB INFO\nC err[1]\n" });
    fireEvent.click(screen.getByRole("button", { name: "common.more" }));
    act(() => menu.mock.calls[0]?.[1].find((item) => item.label === "mobileTools.logs")?.run?.());
    await screen.findByText(/B INFO/);
    const filter = screen.getByRole("searchbox");
    fireEvent.change(filter, { target: { value: "eRr[1]" } });
    const content = () => document.querySelector(".device-logs")?.textContent;
    expect(content()).toBe("A ERR[1]\nC err[1]");
    const copy = screen.getByLabelText("mobileTools.copyMatches");
    vi.mocked(copyClientText).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    fireEvent.click(copy);
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith("preview.copied"));
    expect(copyClientText).toHaveBeenCalledWith("A ERR[1]\nC err[1]", undefined);
    fireEvent.click(copy);
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith("common.copyFailed"));
    expect(devices.logs).toHaveBeenCalledTimes(1);
    devices.logs.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByLabelText("right.refresh"));
    expect(content()).toBe("A ERR[1]\nC err[1]");
    await screen.findByText("mobileTools.logsStale");
    expect(content()).toBe("A ERR[1]\nC err[1]");
    devices.logs.mockResolvedValueOnce({ text: "D INFO" });
    fireEvent.click(screen.getByLabelText("common.retry"));
    await screen.findByText("term.searchNoMatch");
    expect(copy.hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(filter, { key: "Escape" });
    expect(content()).toBe("D INFO");
    expect(document.activeElement).toBe(filter);
    expect(screen.getByLabelText("mobileTools.copyLogs").hasAttribute("disabled")).toBe(false);
    expect(devices.logs).toHaveBeenCalledTimes(3);
    expect(devices.screen).toHaveBeenCalledTimes(1);
  });

  it("skips the discarded Strict Mode read and revalidates the mounted image after logs", async () => {
    const { devices, image, pointer, perform } = await mount(sim, true);
    expect(devices.screen).toHaveBeenCalledTimes(1);
    const frame = await devices.screen.mock.results[0]?.value;
    devices.logs.mockResolvedValueOnce({ text: "recent events" });
    fireEvent.click(screen.getByRole("button", { name: "common.more" }));
    act(() => {
      menu.mock.calls[0]?.[1].find((item) => item.label === "mobileTools.logs")?.run?.();
    });
    await screen.findByText("recent events");
    expect(image.closest(".device-surface")?.hasAttribute("hidden")).toBe(true);
    expect(devices.screen).toHaveBeenCalledTimes(1);
    let confirmFrame!: (frame: Blob) => void;
    devices.screen.mockReturnValueOnce(
      new Promise((resolve) => {
        confirmFrame = resolve;
      }),
    );
    fireEvent.click(screen.getByLabelText("mobileTools.screen"));
    await waitFor(() => expect(devices.screen).toHaveBeenLastCalledWith(sim.id, expect.anything(), frame));
    expect(screen.getByAltText(sim.name)).toBe(image);
    // Loading a cached image while the Host is still reading cannot unlock input.
    fireEvent.load(image);
    pointer("pointerdown");
    pointer("pointerup");
    expect(image.dataset.input).toBe("false");
    expect(perform).not.toHaveBeenCalled();
    await act(async () => confirmFrame(frame));
    expect(image.dataset.input).toBe("true");
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });
  it("preserves the paused viewport and zoom if a log read fails", async () => {
    const { image, devices } = await mount(sim);
    fireEvent.click(screen.getByLabelText("mobileTools.pause"));
    fireEvent.click(screen.getByRole("button", { name: "mobileTools.zoom" }));
    fireEvent.click(screen.getByLabelText("preview.zoomIn"));
    fireEvent.keyDown(window, { key: "Escape" });
    const fit = screen.getByLabelText("media.lightbox.fit");
    devices.logs.mockRejectedValueOnce(new Error("unavailable"));
    fireEvent.click(screen.getByRole("button", { name: "common.more" }));
    act(() => {
      menu.mock.calls[0]?.[1].find((item) => item.label === "mobileTools.logs")?.run?.();
    });
    await screen.findByRole("alert");
    fireEvent.click(screen.getByLabelText("mobileTools.screen"));
    expect(screen.getByAltText(sim.name)).toBe(image);
    expect(screen.getByLabelText("media.lightbox.fit")).toBe(fit);
    expect(image.dataset.input).toBe("false");
    expect(devices.screen).toHaveBeenCalledTimes(1);
  });
  it("combines wheel deltas at paint time and cancels pending movement on a new gesture", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 393, 852));
    const { image, pointer, perform } = await mount(sim);
    const canvas = image.parentElement;
    if (!canvas) throw new Error("missing canvas");
    const added = vi.spyOn(canvas, "addEventListener");
    const bounds = vi.spyOn(canvas, "getBoundingClientRect");
    const scroll = (deltaY: number, ctrlKey = false) => {
      // happy-dom ignores inherited mouse properties in WheelEventInit.
      const event = Object.assign(new WheelEvent("wheel", { deltaX: 0, deltaY, cancelable: true }), {
        ctrlKey,
        clientX: 196,
        clientY: 426,
      });
      fireEvent(canvas, event);
      return event.defaultPrevented;
    };
    vi.useFakeTimers();
    try {
      expect(image.style.transform).toContain("scale(1)");
      // Ordinary wheel input on a fitted image still belongs to the page.
      expect(scroll(8)).toBe(false);
      const initial = image.style.transform;
      bounds.mockClear();
      for (let i = 0; i < 8; i++) expect(scroll(-5, true)).toBe(true);
      expect(bounds).toHaveBeenCalledTimes(1);
      expect(image.style.transform).toBe(initial);
      act(() => {
        vi.advanceTimersToNextFrame();
      });
      const ratio = Number(image.style.transform.match(/scale\(([^)]+)/)?.[1]);
      expect(ratio).toBeCloseTo(Math.exp(0.32));
      expect(scroll(6)).toBe(true);
      expect(scroll(8)).toBe(true);
      act(() => {
        vi.advanceTimersToNextFrame();
      });
      expect(image.style.transform).toContain("-14px");
      expect(added.mock.calls.some(([name]) => name === "wheel")).toBe(false);
      const last = image.style.transform;
      scroll(-9, true);
      pointer("pointerdown");
      pointer("pointercancel");
      act(() => {
        vi.advanceTimersToNextFrame();
      });
      expect(image.style.transform).toBe(last);
      expect(perform).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("never treats a dismissing touch or a pinch as a gesture on the device", async () => {
    const { image, pointer, perform } = await mount(sim);
    fireEvent.click(screen.getByRole("button", { name: "mobileTools.zoom" }));
    pointer("pointerdown");
    pointer("pointerup");
    expect(screen.queryByRole("slider")).toBeNull();
    pointer("pointerdown");
    fireEvent(
      image,
      new PointerEvent("pointerdown", {
        pointerId: 2,
        isPrimary: false,
        button: 0,
        bubbles: true,
        clientX: 70,
        clientY: 81,
      }),
    );
    fireEvent(
      image,
      new PointerEvent("pointermove", {
        pointerId: 2,
        isPrimary: false,
        button: 0,
        bubbles: true,
        clientX: 40,
        clientY: 44,
      }),
    );
    fireEvent(image, new PointerEvent("pointerup", { pointerId: 2, button: 0, bubbles: true }));
    pointer("pointerup");
    expect(perform).not.toHaveBeenCalled();
  });
  it("accepts a validated unchanged frame after resuming without rebuilding the image URL", async () => {
    const { image, devices } = await mount(sim);
    const frame = await devices.screen.mock.results[0]?.value;
    fireEvent.click(screen.getByLabelText("mobileTools.pause"));
    expect(image.dataset.input).toBe("false");
    devices.screen.mockResolvedValueOnce(frame);
    fireEvent.click(screen.getByLabelText("mobileTools.resume"));
    await waitFor(() => expect(image.dataset.input).toBe("true"));
    expect(devices.screen).toHaveBeenLastCalledWith(sim.id, expect.anything(), frame);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  });
  it("keeps a paused screen available across logs and revalidates before allowing input", async () => {
    const { devices, perform } = await mount(sim);
    const frame = await devices.screen.mock.results[0]?.value;
    fireEvent.click(screen.getByLabelText("mobileTools.pause"));
    devices.logs.mockResolvedValueOnce({ text: "device log" });
    expect(screen.queryByLabelText("mobileTools.logs")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "common.more" }));
    const item = menu.mock.calls[0]?.[1].find((entry) => entry.label === "mobileTools.logs");
    expect(devices.logs).not.toHaveBeenCalled();
    act(() => item?.run?.());
    await screen.findByText("device log");
    fireEvent.click(screen.getByLabelText("mobileTools.screen"));
    const image = screen.getByAltText(sim.name);
    fireEvent.load(image);
    expect(image.dataset.input).toBe("false");
    expect(devices.screen).toHaveBeenCalledTimes(1);
    const resume = screen.getByLabelText("mobileTools.resume");
    expect(resume.hasAttribute("disabled")).toBe(false);
    devices.screen.mockResolvedValueOnce(frame);
    fireEvent.click(resume);
    await waitFor(() => expect(image.dataset.input).toBe("true"));
    expect(devices.screen).toHaveBeenLastCalledWith(sim.id, expect.anything(), frame);
    expect(perform).not.toHaveBeenCalled();
  });
  it("keeps legacy simulators view-only and never dispatches from an image alone", async () => {
    const { pointer, perform } = await mount(base);
    pointer("pointerdown");
    pointer("pointerup");
    expect(perform).not.toHaveBeenCalled();
    expect(screen.getByText("mobileTools.viewOnly")).toBeTruthy();
    expect(screen.queryByLabelText("mobileTools.home")).toBeNull();
  });
  it.each([
    ["setup", "enableInput"],
    ["incompatible", "checkInput"],
  ] as const)("links %s to AXe settings", async (simulatorInput, label) => {
    const { perform } = await mount({ ...base, simulatorInput });
    fireEvent.click(screen.getByText(`mobileTools.${label}`));
    expect(openSettings).toHaveBeenCalledWith("nativeCli", "nativeCli.axe");
    expect(perform).not.toHaveBeenCalled();
  });
  it("sends frame pixel coordinates with the underlying image size, including clamped swipes", async () => {
    const { pointer, perform } = await mount(sim);
    pointer("pointerdown");
    pointer("pointerup");
    pointer("pointerdown");
    pointer("pointerup", 600, -10);
    const frame = { width: 1179, height: 2556 };
    expect(perform.mock.calls).toEqual([
      [{ id: sim.id, kind: "tap", x: 300, y: 600, frame }],
      [{ id: sim.id, kind: "swipe", x: 300, y: 600, frame, endX: 1178, endY: 0, duration: expect.any(Number) }],
    ]);
  });
  it("discards cancelled, rotated and interrupted gestures and waits for a new frame", async () => {
    const { pointer, perform, image, update, devices } = await mount(sim);
    pointer("pointerdown");
    pointer("pointercancel");
    pointer("pointerup");
    pointer("pointerdown");
    Object.defineProperty(image, "naturalWidth", { value: 2556 });
    pointer("pointerup");
    pointer("pointerdown");
    update(true);
    pointer("pointerup");
    update(false);
    await waitFor(() => expect(devices.screen.mock.calls.length).toBeGreaterThan(1));
    const home = screen.getByLabelText("mobileTools.home");
    expect(home.hasAttribute("disabled")).toBe(true);
    expect(perform).not.toHaveBeenCalled();
    fireEvent.load(image);
    for (const label of ["edgeBack", "home", "switcher"])
      fireEvent.click(screen.getByLabelText(`mobileTools.${label}`));
    expect(perform.mock.calls).toEqual(["back", "home", "recent"].map((key) => [{ kind: "key", id: sim.id, key }]));
    fireEvent.click(screen.getByLabelText("mobileTools.pause"));
    expect(home.hasAttribute("disabled")).toBe(true);
    expect(image.dataset.input).toBe("false");
    pointer("pointerdown");
    pointer("pointerup");
    expect(perform).toHaveBeenCalledTimes(3);
  });
  it("recovers a transient screen read failure without submitting any input", async () => {
    const { image, devices, perform, update } = await mount(sim);
    update(true);
    vi.useFakeTimers();
    try {
      devices.screen.mockClear().mockRejectedValueOnce(new Error("timeout"));
      update(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(devices.screen).toHaveBeenCalledTimes(1);
      expect(image.dataset.input).toBe("false");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(550);
      });
      expect(devices.screen).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.load(image);
      expect(image.dataset.input).toBe("true");
      expect(perform).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("preserves Android keys and legacy gesture payloads", async () => {
    const android = { ...base, id: "android:2:device", kind: "android" } as const;
    const { pointer, perform } = await mount(android);
    pointer("pointerdown");
    pointer("pointerup");
    expect(perform.mock.calls).toEqual([[{ kind: "tap", id: android.id, x: 300, y: 600 }]]);
    expect(screen.getByLabelText("mobileTools.back")).toBeTruthy();
    expect(screen.getByLabelText("mobileTools.recent")).toBeTruthy();
  });
});
