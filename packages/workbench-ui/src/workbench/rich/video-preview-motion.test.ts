// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { bindVideoPull, videoOriginTransform } from "./video-preview-motion.ts";

it("maps the chat picture to the expanded frame at app zoom and ignores a lost origin", () => {
  const modal = document.createElement("div");
  const body = document.createElement("div");
  modal.append(body);
  modal.getBoundingClientRect = () => new DOMRect(100, 50, 1000, 800);
  Object.defineProperty(modal, "offsetWidth", { value: 800 });
  Object.defineProperties(body, { offsetWidth: { value: 800 }, offsetHeight: { value: 400 } });
  expect(videoOriginTransform(body, new DOMRect(150, 100, 500, 250))).toBe("translate3d(-160px,-180px,0) scale(0.5)");
  expect(videoOriginTransform(body, new DOMRect(10, 1000, 500, 250))).toBeUndefined();
  expect(videoOriginTransform(body, null)).toBeUndefined();
});

it("returns a short drag, ignores controls and fullscreen, and commits only a downward pull", () => {
  const veil = document.createElement("div");
  veil.innerHTML = '<section><video class="preview-video-el"></video><button></button></section>';
  const video = veil.querySelector("video")!;
  const button = veil.querySelector("button")!;
  const stage = veil.querySelector("section")!;
  veil.getBoundingClientRect = () => new DOMRect(0, 0, 390, 844);
  Object.defineProperty(veil, "offsetWidth", { value: 390 });
  const close = vi.fn();
  const dispose = bindVideoPull(veil, close);
  const touch = (target: HTMLElement, type: string, x: number, y: number, id = 1) =>
    target.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        button: 0,
        pointerType: "touch",
        pointerId: id,
        isPrimary: id === 1,
        clientX: x,
        clientY: y,
      }),
    );
  function drag(target: HTMLElement, x: number, y: number) {
    touch(target, "pointerdown", 0, 0);
    touch(target, "pointermove", x, y);
    touch(target, "pointerup", x, y);
  }
  drag(video, 0, 28);
  expect(veil.hasAttribute("data-pulling")).toBe(false);
  expect(veil.style.getPropertyValue("--video-pull")).toBe("");
  const click = vi.fn();
  video.addEventListener("click", click);
  video.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  expect(click).not.toHaveBeenCalled();
  drag(button, 0, 200);
  drag(video, 240, 130);
  drag(video, 0, -200);
  stage.className = "is-fullscreen";
  drag(video, 0, 200);
  stage.className = "";
  button.setAttribute("aria-expanded", "true");
  drag(video, 0, 200);
  button.removeAttribute("aria-expanded");
  expect(close).not.toHaveBeenCalled();
  for (const interrupt of ["pointercancel", "lostpointercapture", "pointerdown"]) {
    touch(video, "pointerdown", 0, 0);
    touch(video, "pointermove", 0, 140);
    expect(veil.hasAttribute("data-pulling")).toBe(true);
    if (interrupt === "lostpointercapture") {
      // The video's implicit capture is transferred to the veil upon drag.
      Object.defineProperty(veil, "hasPointerCapture", { value: () => true, configurable: true });
      touch(video, "lostpointercapture", 0, 140);
      expect(veil.hasAttribute("data-pulling")).toBe(true);
      touch(veil, "lostpointercapture", 0, 140);
    } else touch(video, interrupt, 0, 140, interrupt === "pointerdown" ? 2 : 1);
    expect(veil.hasAttribute("data-pulling"), interrupt).toBe(false);
    touch(video, "pointerup", 0, 180);
    expect(veil.hasAttribute("data-pulling")).toBe(false);
  }
  expect(close).not.toHaveBeenCalled();
  drag(video, 0, 160);
  expect(close).toHaveBeenCalledOnce();
  dispose();
  drag(veil, 0, 190);
  expect(close).toHaveBeenCalledOnce();
});
