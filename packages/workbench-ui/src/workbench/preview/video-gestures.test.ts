// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { bindVideoGestures } from "./video-gestures.ts";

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
