// Positions are read once per transition. Pointer moves only update the
// transform and veil, never React state or the video's layout dimensions.
export function videoOriginTransform(body: HTMLElement, origin: DOMRect | null) {
  const parent = body.parentElement;
  if (!parent || !origin || !body.offsetWidth || !body.offsetHeight) return;
  const viewport = parent.getBoundingClientRect();
  if (!viewport.width || !viewport.height || !parent.offsetWidth) return;
  if (
    origin.right <= viewport.left ||
    origin.bottom <= viewport.top ||
    origin.left >= viewport.right ||
    origin.top >= viewport.bottom
  )
    return;
  const zoom = viewport.width / parent.offsetWidth;
  const scale = Math.min(origin.width / body.offsetWidth, origin.height / body.offsetHeight) / zoom;
  if (!Number.isFinite(scale) || scale < 0.04 || scale > 1.1) return;
  const x = (origin.left + origin.width / 2 - viewport.left - viewport.width / 2) / zoom;
  const y = (origin.top + origin.height / 2 - viewport.top - viewport.height / 2) / zoom;
  return `translate3d(${x}px,${y}px,0) scale(${scale})`;
}

/** Only a downward touch on the picture or its backdrop can dismiss the
 * windowed player. Fullscreen owns its own seeking and hold gestures. */
export function bindVideoPull(veil: HTMLElement, close: () => void) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  let touch: {
    id: number;
    x: number;
    y: number;
    height: number;
    zoom: number;
    lastY: number;
    lastTime: number;
    speed: number;
  } | null = null;
  let moved = false;
  const reset = () => {
    touch = null;
    veil.removeAttribute("data-pulling");
    veil.style.removeProperty("--video-pull");
    veil.style.removeProperty("--video-dim");
  };
  veil.addEventListener(
    "pointerdown",
    (event) => {
      if (touch) {
        reset();
        return;
      }
      moved = false;
      if (
        event.pointerType !== "touch" ||
        !event.isPrimary ||
        event.button !== 0 ||
        veil.querySelector('.is-fullscreen, [aria-expanded="true"], .is-scrubbing')
      )
        return;
      const target = event.target;
      if (
        target !== veil &&
        !(
          target instanceof Element &&
          target.matches(".preview-video-el, .preview-video-center-play, .preview-video-center-play *")
        )
      )
        return;
      const rect = veil.getBoundingClientRect();
      touch = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        height: rect.height,
        zoom: rect.width / veil.offsetWidth || 1,
        lastY: event.clientY,
        lastTime: event.timeStamp,
        speed: 0,
      };
    },
    options,
  );
  veil.addEventListener(
    "pointermove",
    (event) => {
      if (!touch || touch.id !== event.pointerId) return;
      const dx = Math.abs(event.clientX - touch.x);
      const dy = event.clientY - touch.y;
      if (!moved) {
        if (Math.max(dx, Math.abs(dy)) < 10) return;
        moved = true;
        if (dy <= dx) {
          reset();
          return;
        }
        try {
          veil.setPointerCapture(event.pointerId);
        } catch {
          /* synthetic or interrupted touch */
        }
        veil.setAttribute("data-pulling", "");
      }
      const dt = event.timeStamp - touch.lastTime;
      if (dt > 0) touch.speed = (event.clientY - touch.lastY) / dt;
      touch.lastY = event.clientY;
      touch.lastTime = event.timeStamp;
      const distance = Math.max(0, dy);
      const progress = Math.min(1, distance / (touch.height * 0.42));
      veil.style.setProperty(
        "--video-pull",
        `translate3d(0,${distance / touch.zoom}px,0) scale(${1 - progress * 0.18})`,
      );
      veil.style.setProperty("--video-dim", String(1 - progress * 0.78));
    },
    options,
  );
  veil.addEventListener(
    "pointerup",
    (event) => {
      if (!touch || touch.id !== event.pointerId) return;
      const dy = event.clientY - touch.y;
      const flick = dy > 36 && event.timeStamp - touch.lastTime < 100 && touch.speed > 0.65;
      const dismiss = moved && (dy > Math.min(120, touch.height * 0.16) || flick);
      reset();
      if (dismiss) close();
    },
    options,
  );
  // A cancelled pull can still generate a compatibility click. Never let
  // that click toggle playback or dismiss through the backdrop.
  veil.addEventListener(
    "click",
    (event) => {
      if (!moved || !event.detail) return;
      event.stopPropagation();
      event.preventDefault();
      moved = false;
    },
    options,
  );
  for (const type of ["pointercancel", "lostpointercapture"] as const) {
    veil.addEventListener(
      type,
      (event) => {
        // Touch devices implicitly capture on the video first. Transferring
        // capture to the veil fires a loss on the previous target.
        if (type === "lostpointercapture" && event.target !== veil && veil.hasPointerCapture?.(event.pointerId)) return;
        if (touch?.id === event.pointerId) reset();
      },
      options,
    );
  }
  for (const type of ["blur", "resize"] as const) window.addEventListener(type, reset, { signal: controller.signal });
  document.addEventListener("fullscreenchange", reset, { signal: controller.signal });
  return () => {
    controller.abort();
    reset();
  };
}
