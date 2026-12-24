// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { bindVideoGestures } from "./video-gestures.ts";

it("keeps inline recordings clear when paused and reveals the controls without a touch pausing playback", async () => {
  vi.useFakeTimers();
  const stage = document.createElement("div");
  const video = document.createElement("video");
  const controls = document.createElement("div");
  const more = document.createElement("button");
  controls.append(more);
  stage.append(video, controls);
  document.body.append(stage);
  const click = vi.fn();
  video.addEventListener("click", click);
  const resting = () => stage.hasAttribute("data-resting");
  const unbind = bindVideoGestures(stage, video, controls, vi.fn());
  try {
    expect(resting()).toBe(true);
    stage.dispatchEvent(new PointerEvent("pointermove", { pointerType: "mouse" }));
    expect(resting()).toBe(false);
    vi.advanceTimersByTime(2500);
    expect(resting()).toBe(true);
    stage.dispatchEvent(new KeyboardEvent("keydown", { key: "h" }));
    expect(resting()).toBe(false);
    more.setAttribute("aria-expanded", "true");
    await vi.advanceTimersByTimeAsync(3000);
    expect(resting()).toBe(false);
    more.setAttribute("aria-expanded", "false");
    await vi.advanceTimersByTimeAsync(3000);
    expect(resting()).toBe(true);

    Object.defineProperty(video, "paused", { value: false });
    controls.style.pointerEvents = "none";
    video.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    stage.dispatchEvent(new FocusEvent("focusin"));
    video.dispatchEvent(new MouseEvent("click"));
    expect(click).not.toHaveBeenCalled();
    expect(resting()).toBe(false);
    video.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    video.dispatchEvent(new PointerEvent("click", { pointerType: "touch" }));
    expect(click).toHaveBeenCalledOnce();
    controls.classList.add("is-scrubbing");
    stage.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    vi.advanceTimersByTime(3000);
    expect(resting()).toBe(false);
    controls.classList.remove("is-scrubbing");
    controls.dispatchEvent(new PointerEvent("pointerup"));
    vi.advanceTimersByTime(3000);
    expect(resting()).toBe(true);
  } finally {
    unbind();
    stage.remove();
    vi.useRealTimers();
  }
});

it("treats touch double taps as one play or pause, never the mouse expand shortcut", () => {
  const stage = document.createElement("div");
  const video = document.createElement("video");
  const controls = document.createElement("div");
  stage.append(video, controls);
  document.body.append(stage);
  const unbind = bindVideoGestures(stage, video, controls, vi.fn());
  const expand = vi.fn();
  const toggle = vi.fn();
  video.addEventListener("dblclick", expand);
  video.addEventListener("click", toggle);
  const tap = () => {
    for (const type of ["pointerdown", "pointerup", "click"]) {
      video.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch" }));
    }
  };
  try {
    tap();
    tap();
    video.dispatchEvent(new MouseEvent("dblclick"));
    expect(toggle).toHaveBeenCalledOnce();
    expect(expand).not.toHaveBeenCalled();
    video.dispatchEvent(new PointerEvent("dblclick", { pointerType: "mouse" }));
    expect(expand).toHaveBeenCalledOnce();
  } finally {
    unbind();
    stage.remove();
  }
});

it("keeps fullscreen touches local, restores held speed and commits a swipe once", () => {
  vi.useFakeTimers();
  const stage = document.createElement("div");
  const video = document.createElement("video");
  const controls = document.createElement("div");
  stage.append(video, controls);
  stage.className = "is-fullscreen";
  Object.defineProperties(video, { duration: { value: 60 }, paused: { value: false } });
  video.playbackRate = 1.25;
  video.currentTime = 10;
  vi.spyOn(video, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 640));
  const unbind = bindVideoGestures(stage, video, controls, vi.fn());
  const touch = (type: string, x = 500) =>
    video.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerType: "touch",
        pointerId: 7,
        isPrimary: true,
        clientX: x,
        clientY: 200,
      }),
    );
  try {
    vi.advanceTimersByTime(2500);
    expect(stage.hasAttribute("data-resting")).toBe(true);
    touch("pointerdown");
    vi.advanceTimersByTime(500);
    expect(video.playbackRate).toBe(2);
    touch("pointercancel");
    expect(video.playbackRate).toBe(1.25);
    expect(stage.hasAttribute("data-resting")).toBe(false);
    touch("pointerdown");
    touch("pointermove", 700);
    expect(video.currentTime).toBe(10);
    touch("pointerup", 700);
    expect(video.currentTime).toBe(22);
    for (let i = 0; i < 2; i++) {
      touch("pointerdown", 900);
      touch("pointerup", 900);
    }
    expect(video.currentTime).toBe(32);
    touch("pointerdown");
    vi.advanceTimersByTime(500);
  } finally {
    unbind();
    vi.useRealTimers();
  }
  expect(video.playbackRate).toBe(1.25);
  expect(stage.querySelector("output")).toBeNull();
});

function fullscreenPlayer(paused: boolean) {
  const stage = document.createElement("div");
  const video = document.createElement("video");
  const controls = document.createElement("div");
  const button = document.createElement("button");
  controls.append(button);
  stage.append(video, controls);
  stage.className = "is-fullscreen";
  Object.defineProperties(video, {
    duration: { value: 60, configurable: true },
    paused: { value: paused, configurable: true },
    currentTime: { value: 10, writable: true },
  });
  vi.spyOn(video, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1000, 640));
  const preview = { show: vi.fn(), hide: vi.fn(), reset: vi.fn() };
  const closePanel = vi.fn(() => button.setAttribute("aria-expanded", "false"));
  const unbind = bindVideoGestures(stage, video, controls, closePanel, preview);
  const touch = (type: string, x = 500, y = 300, id = 1) =>
    video.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerId: id,
        isPrimary: id === 1,
        pointerType: "touch",
        clientX: x,
        clientY: y,
      }),
    );
  const tap = (x = 500) => {
    touch("pointerdown", x);
    touch("pointerup", x);
  };
  return { stage, video, controls, button, preview, closePanel, unbind, touch, tap };
}

it("toggles paused controls, closes menus first and suppresses compatibility clicks", () => {
  vi.useFakeTimers();
  const { stage, button, video, tap, closePanel, unbind } = fullscreenPlayer(true);
  const click = vi.fn();
  video.addEventListener("click", click);
  try {
    button.setAttribute("aria-expanded", "true");
    tap();
    expect(closePanel).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(300);
    expect(stage.hasAttribute("data-resting")).toBe(false);
    tap();
    video.dispatchEvent(new MouseEvent("click"));
    expect(click).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(stage.hasAttribute("data-resting")).toBe(true);
    tap();
    vi.advanceTimersByTime(300);
    expect(stage.hasAttribute("data-resting")).toBe(false);
    stage.dispatchEvent(new KeyboardEvent("keydown", { key: "h" }));
    expect(stage.hasAttribute("data-resting")).toBe(true);
    stage.dispatchEvent(new KeyboardEvent("keydown", { key: "H" }));
    expect(stage.hasAttribute("data-resting")).toBe(false);
    vi.advanceTimersByTime(2500);
    expect(stage.hasAttribute("data-resting")).toBe(true);
    stage.classList.remove("is-fullscreen");
    video.click();
    expect(click).toHaveBeenCalledOnce();
  } finally {
    unbind();
    vi.useRealTimers();
  }
});

it("keeps menus, mouse hover and active drags visible then re-arms the fullscreen timer", async () => {
  vi.useFakeTimers();
  const { stage, button, controls, unbind } = fullscreenPlayer(false);
  const resting = () => stage.hasAttribute("data-resting");
  try {
    button.setAttribute("aria-expanded", "true");
    vi.advanceTimersByTime(3000);
    expect(resting()).toBe(false);
    button.setAttribute("aria-expanded", "false");
    await vi.advanceTimersByTimeAsync(3000);
    expect(resting()).toBe(true);
    controls.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    vi.advanceTimersByTime(3000);
    expect(resting()).toBe(false);
    controls.dispatchEvent(new PointerEvent("pointerleave"));
    button.className = "is-scrubbing";
    vi.advanceTimersByTime(3000);
    expect(resting()).toBe(false);
    button.className = "";
    controls.dispatchEvent(new PointerEvent("pointerup"));
    vi.advanceTimersByTime(3000);
    expect(resting()).toBe(true);
    stage.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    expect(resting()).toBe(false);
  } finally {
    unbind();
    vi.useRealTimers();
  }
});

it("discards vertical, multi-touch and interrupted swipes without committing the thumb", () => {
  vi.useFakeTimers();
  const { stage, video, controls, preview, touch, unbind } = fullscreenPlayer(false);
  try {
    touch("pointerdown");
    touch("pointermove", 503, 318);
    vi.advanceTimersByTime(500);
    expect(video.playbackRate).toBe(1);
    touch("pointermove", 800, 320);
    touch("pointerup", 800, 320);
    expect(preview.show).not.toHaveBeenCalled();
    for (const interrupt of [
      () => touch("pointercancel"),
      () => touch("lostpointercapture"),
      () => touch("pointerdown", 600, 300, 2),
      () => window.dispatchEvent(new Event("blur")),
      () => document.dispatchEvent(new Event("visibilitychange")),
    ]) {
      touch("pointerdown");
      touch("pointermove", 250);
      expect(preview.show).toHaveBeenLastCalledWith(stage.querySelector("output"), 0);
      expect(controls.style.getPropertyValue("--swipe-position")).toBe("0%");
      interrupt();
      touch("pointerup", 250);
      expect(controls.style.getPropertyValue("--swipe-position")).toBe("");
      expect(video.currentTime).toBe(10);
    }
    expect(preview.hide).toHaveBeenCalledTimes(5);
  } finally {
    unbind();
    vi.useRealTimers();
  }
  expect(preview.reset).toHaveBeenCalledOnce();
});

it("separates distant taps, clamps both ends, and limits long video swipes to two minutes", () => {
  vi.useFakeTimers();
  const { stage, video, tap, touch, unbind } = fullscreenPlayer(true);
  const play = vi.spyOn(video, "play").mockResolvedValue();
  try {
    tap(80);
    tap(910);
    expect(video.currentTime).toBe(10);
    vi.advanceTimersByTime(300);
    tap(500);
    tap(503);
    expect(play).toHaveBeenCalledOnce();
    tap(80);
    tap(80);
    expect(video.currentTime).toBe(0);
    video.currentTime = 58;
    tap(910);
    tap(910);
    expect(video.currentTime).toBe(60);
    video.currentTime = 2;
    touch("pointerdown", 500);
    touch("pointermove", 560);
    expect(stage.querySelector("output")?.textContent).toBe("0:05  +3s");
    touch("pointerup", 560);
    expect(video.currentTime).toBeCloseTo(5.6);
    Object.defineProperty(video, "duration", { value: 7200 });
    video.currentTime = 3590;
    touch("pointerdown", 10);
    touch("pointermove", 510);
    expect(stage.querySelector("output")?.textContent).toContain("1:00:50");
    touch("pointerup", 510);
    expect(video.currentTime).toBe(3650);
  } finally {
    unbind();
    vi.useRealTimers();
  }
});
