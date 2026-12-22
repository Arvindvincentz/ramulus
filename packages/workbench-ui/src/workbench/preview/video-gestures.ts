// Also embedded in the sandbox. Keep this function independent of module scope.
export function bindVideoGestures(
  stage: HTMLElement,
  video: HTMLVideoElement,
  controls: HTMLElement,
  closePanel: () => void,
) {
  const events = new AbortController();
  const { signal } = events;
  const badge = document.createElement("output");
  badge.className = "video-gesture-badge";
  badge.hidden = true;
  stage.appendChild(badge);
  let idle: ReturnType<typeof setTimeout>;
  let flash: ReturnType<typeof setTimeout>;
  let hold: ReturnType<typeof setTimeout>;
  let tap: ReturnType<typeof setTimeout> | undefined;
  let heldRate: number | undefined;
  let touch: { id: number; x: number; y: number; start: number; resting: boolean; target?: number } | undefined;
  let pointerOver = false;
  let lastTouch = -Infinity;
  const fullscreen = () => stage.classList.contains("is-fullscreen");
  const hide = () => {
    if (fullscreen() && !video.paused && !pointerOver && !touch && !controls.querySelector('[aria-expanded="true"]')) {
      stage.setAttribute("data-resting", "");
    }
  };
  const wake = () => {
    clearTimeout(idle);
    stage.removeAttribute("data-resting");
    if (!video.paused && fullscreen()) idle = setTimeout(hide, 2400);
  };
  const show = (text: string, sticky = false) => {
    clearTimeout(flash);
    badge.textContent = text;
    badge.hidden = false;
    if (!sticky)
      flash = setTimeout(() => {
        badge.hidden = true;
      }, 650);
  };
  const reset = () => {
    clearTimeout(hold);
    if (heldRate !== undefined) {
      video.playbackRate = heldRate;
      heldRate = undefined;
    }
    touch = undefined;
    badge.hidden = true;
  };
  const cancel = () => {
    reset();
    clearTimeout(tap);
    tap = undefined;
    pointerOver = false;
    wake();
  };
  for (const event of ["play", "pause", "ended"]) video.addEventListener(event, wake, { signal });
  document.addEventListener("visibilitychange", cancel, { signal });
  stage.addEventListener("toggle", cancel, { signal });
  for (const event of ["fullscreenchange", "webkitfullscreenchange"])
    document.addEventListener(event, cancel, { signal });
  window.addEventListener("blur", cancel, { signal });
  stage.addEventListener("focusin", wake, { signal });
  stage.addEventListener("keydown", wake, { signal });
  stage.addEventListener(
    "pointermove",
    (ev) => {
      if (ev.pointerType !== "touch") wake();
    },
    { signal },
  );
  controls.addEventListener(
    "pointerenter",
    (ev) => {
      pointerOver = ev.pointerType === "mouse";
      wake();
    },
    { signal },
  );
  controls.addEventListener(
    "pointerleave",
    () => {
      pointerOver = false;
      wake();
    },
    { signal },
  );
  video.addEventListener(
    "contextmenu",
    (ev) => {
      if (touch) ev.preventDefault();
    },
    { signal },
  );
  video.addEventListener(
    "pointerdown",
    (ev) => {
      if (ev.pointerType !== "touch" || !fullscreen() || !ev.isPrimary) return;
      touch = {
        id: ev.pointerId,
        x: ev.clientX,
        y: ev.clientY,
        start: video.currentTime,
        resting: stage.hasAttribute("data-resting"),
      };
      if (!video.paused && video.playbackRate < 2)
        hold = setTimeout(() => {
          heldRate = video.playbackRate;
          video.playbackRate = 2;
          show("2×", true);
        }, 420);
    },
    { signal },
  );
  video.addEventListener(
    "pointermove",
    (ev) => {
      if (!touch || ev.pointerId !== touch.id || heldRate !== undefined) return;
      const dx = ev.clientX - touch.x;
      if (Math.abs(dx) < 10 && touch.target === undefined) return;
      clearTimeout(hold);
      if (!Number.isFinite(video.duration) || !video.duration) return;
      const delta = (dx / video.getBoundingClientRect().width) * Math.min(120, video.duration);
      const target = Math.min(video.duration, Math.max(0, touch.start + delta));
      touch.target = target;
      const seconds = Math.floor(target);
      show(
        Math.floor(seconds / 60) +
          ":" +
          String(seconds % 60).padStart(2, "0") +
          "  " +
          (target >= touch.start ? "+" : "−") +
          Math.round(Math.abs(target - touch.start)) +
          "s",
        true,
      );
    },
    { signal },
  );
  video.addEventListener("pointercancel", cancel, { signal });
  video.addEventListener(
    "pointerup",
    (ev) => {
      if (!touch || ev.pointerId !== touch.id) return;
      lastTouch = performance.now();
      const { target, y, resting } = touch;
      const wasHeld = heldRate !== undefined;
      reset();
      if (wasHeld || Math.abs(ev.clientY - y) > 60) {
        wake();
        return;
      }
      if (target !== undefined) {
        video.currentTime = target;
        wake();
        return;
      }
      if (controls.querySelector('[aria-expanded="true"]')) {
        closePanel();
        wake();
        return;
      }
      if (tap !== undefined) {
        clearTimeout(tap);
        tap = undefined;
        const rect = video.getBoundingClientRect();
        const x = (ev.clientX - rect.left) / rect.width;
        if (x > 0.33 && x < 0.67) {
          if (video.paused) void video.play().catch(() => {});
          else video.pause();
        } else if (Number.isFinite(video.duration)) {
          video.currentTime = Math.min(video.duration, Math.max(0, video.currentTime + (x < 0.5 ? -10 : 10)));
          show(x < 0.5 ? "−10s" : "+10s");
        }
        wake();
      } else {
        tap = setTimeout(() => {
          tap = undefined;
          if (resting || video.paused) wake();
          else hide();
        }, 250);
      }
    },
    { signal },
  );
  // Suppress the synthetic clicks generated after a fullscreen touch.
  for (const event of ["click", "dblclick"])
    video.addEventListener(
      event,
      (ev) => {
        if (
          fullscreen() &&
          ((ev as PointerEvent).pointerType === "touch" ||
            (ev.type === "dblclick" && performance.now() - lastTouch < 500))
        )
          ev.stopImmediatePropagation();
      },
      { capture: true, signal },
    );
  wake();
  return () => {
    events.abort();
    cancel();
    clearTimeout(idle);
    clearTimeout(flash);
    badge.remove();
  };
}
