import { motionTime } from "../ui/gesture-motion.ts";
import type { Point } from "./device-viewport.ts";
import { prefersReducedMotion } from "./use-smooth-stream.ts";

export function imageTransform({ x, y }: Point, scale: number) {
  return `translate3d(${x}px, ${y}px, 0) scale(${scale})`;
}

function bounds(node: HTMLElement) {
  const { left, top, width, height } = node.getBoundingClientRect();
  return { x: left + width / 2, y: top + height / 2, width };
}

// Keep the popover above pane clipping until the fitted screen has landed.
// A new enter, a cancelled animation or an unmount releases it immediately.
export function returnToPane(shell: HTMLElement, resize: () => void) {
  const pane = shell.parentElement?.getBoundingClientRect();
  let released = false;
  function release() {
    if (released) return;
    released = true;
    shell.removeAttribute("popover");
    for (const key of ["left", "top", "width", "height"]) shell.style.removeProperty(key);
  }
  if (pane?.width && pane.height && !prefersReducedMotion()) {
    Object.assign(shell.style, {
      left: `${pane.left}px`,
      top: `${pane.top}px`,
      width: `${pane.width}px`,
      height: `${pane.height}px`,
    });
  } else {
    release();
  }
  resize();
  queueMicrotask(() => {
    if (released) return;
    const running = shell.querySelector(".device-canvas img")?.getAnimations?.() ?? [];
    void Promise.allSettled(running.map((animation) => animation.finished)).then(release);
  });
  return release;
}

// Read the current presentation before cancelling a previous transition. A rapid
// reversal then starts exactly where the screen and controls were last drawn.
export function captureDeviceMotion(image: HTMLImageElement | null, zoomButton: HTMLButtonElement | null) {
  const rail = zoomButton?.parentElement;
  if (!image?.animate || !zoomButton || !rail?.animate || prefersReducedMotion()) return;
  const from = bounds(image);
  // Adding Exit changes the rail's length. Track a button shared by both layouts.
  const controls = bounds(zoomButton);
  if (!from.width) return;
  return (view: Point, scale: number) => {
    const to = bounds(image);
    const target = bounds(zoomButton);
    if (!to.width || prefersReducedMotion()) return [];
    const style = getComputedStyle(image);
    const options = {
      duration: motionTime(style, "--motion-overlay", 220),
      easing: style.getPropertyValue("--ease-standard").trim() || "ease-out",
    };
    const origin = { x: view.x + from.x - to.x, y: view.y + from.y - to.y };
    const animations: Animation[] = [];
    if (from.width !== to.width || from.x !== to.x || from.y !== to.y) {
      animations.push(
        image.animate(
          [
            { transform: imageTransform(origin, (scale * from.width) / to.width) },
            { transform: imageTransform(view, scale) },
          ],
          options,
        ),
      );
    }
    if (controls.x !== target.x || controls.y !== target.y) {
      animations.push(
        rail.animate(
          [{ translate: `${controls.x - target.x}px ${controls.y - target.y}px` }, { translate: "0px 0px" }],
          options,
        ),
      );
    }
    return animations;
  };
}
