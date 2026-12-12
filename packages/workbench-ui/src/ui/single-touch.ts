export const LONG_PRESS_MS = 420;

/** A second contact can land outside the component that owns the first one. */
export function watchSingleTouch(cancel: () => void): AbortController {
  const controller = new AbortController();
  document.addEventListener(
    "touchstart",
    (event) => {
      if (event.touches.length > 1) cancel();
    },
    { capture: true, passive: true, signal: controller.signal },
  );
  window.addEventListener("blur", cancel, { signal: controller.signal });
  return controller;
}

/** Pointer capture can move to a parent (e.g. a swipe tray) before the row sees pointerup. */
export function watchPress(pointerId: number, cancel: () => void, onScroll: () => void): () => void {
  const controller = watchSingleTouch(cancel);
  const { signal } = controller;
  const finish = (event: PointerEvent) => {
    if (event.pointerId === pointerId) cancel();
  };
  window.addEventListener(
    "pointerdown",
    (event) => {
      if (event.pointerId !== pointerId) cancel();
    },
    { signal },
  );
  window.addEventListener("pointerup", finish, { signal });
  window.addEventListener("pointercancel", finish, { signal });
  window.addEventListener("lostpointercapture", finish, { signal, capture: true });
  window.addEventListener("scroll", onScroll, { signal, capture: true, passive: true });
  return () => controller.abort();
}

/**
 * The compatibility click can land on a newly mounted portal, even after the
 * initiating row unmounts. Own only this release. A fresh press, keyboard or
 * assistive activation must remain usable immediately.
 */
export function consumePressClick(pointerId: number, released = false): void {
  const controller = new AbortController();
  const opts = { capture: true, signal: controller.signal };
  let timer: ReturnType<typeof setTimeout>;
  const clear = () => {
    clearTimeout(timer);
    controller.abort();
  };
  const afterRelease = () => {
    clearTimeout(timer);
    timer = setTimeout(clear, 500);
  };
  if (released) afterRelease();
  else {
    timer = setTimeout(clear, 30000);
    window.addEventListener(
      "pointerup",
      (event) => {
        if (event.pointerId === pointerId) afterRelease();
      },
      opts,
    );
  }
  window.addEventListener("pointerdown", clear, opts);
  window.addEventListener("pointercancel", clear, opts);
  // Focusing the menu blurs a descendant just before the compatibility click.
  window.addEventListener("blur", clear, { signal: controller.signal });
  window.addEventListener(
    "click",
    (event) => {
      if (event.detail === 0) return;
      if (
        "pointerId" in event &&
        typeof event.pointerId === "number" &&
        event.pointerId > 0 &&
        event.pointerId !== pointerId
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      clear();
    },
    opts,
  );
}
