import type { VideoPreview } from "./video-preview.ts";

// Also embedded in the sandbox. Keep this function independent of module scope.
export function bindVideoGestures(
  stage: HTMLElement,
  video: HTMLVideoElement,
  controls: HTMLElement,
  closePanel: () => void,
  preview?: VideoPreview,
) {
  const events = new AbortController();
  const { signal } = events;
  const badge = document.createElement("output");
  badge.className = "video-gesture-badge";
  badge.hidden = true;
  const label = document.createElement("span");
  badge.appendChild(label);
  stage.appendChild(badge);
  let idle: ReturnType<typeof setTimeout>;
  let flash: ReturnType<typeof setTimeout>;
  let hold: ReturnType<typeof setTimeout>;
  let tap: ReturnType<typeof setTimeout> | undefined;
  let lastTapX = 0;
  let lastTapY = 0;
  let heldRate: number | undefined;
  let touch: { id: number; x: number; y: number; start: number; resting: boolean; target?: number } | undefined;
  let pointerOver = false;
  let lastTouch = -Infinity;
  const fullscreen = () => stage.classList.contains("is-fullscreen");
  const surface = stage.closest<HTMLElement>("[data-expanded-video]") ?? stage;
  const focused = () => surface.querySelector("button:focus-visible, [role=slider]:focus-visible, input:focus-visible");
  const busy = () =>
    surface.querySelector('[aria-expanded="true"], .is-scrubbing, [aria-busy="true"].file-quick-action');
  const hide = (manual = false) => {
    if (touch || busy()) return;
    if (!manual && ((fullscreen() && pointerOver) || focused())) return;
    // Keyboard dismissal must not leave focus on an invisible transport button.
    if (manual && focused()) stage.focus({ preventScroll: true });
    stage.setAttribute("data-resting", "");
  };
  // A paused recording still needs an unobstructed bottom edge for reading.
  const wake = () => {
    clearTimeout(idle);
    stage.removeAttribute("data-resting");
    idle = setTimeout(hide, 2400);
  };
  const show = (text: string, sticky = false) => {
    clearTimeout(flash);
    label.textContent = text;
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
    if (touch?.target !== undefined) {
      controls.style.removeProperty("--swipe-position");
      preview?.hide();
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
  for (const event of ["play", "volumechange"]) video.addEventListener(event, wake, { signal });
  video.addEventListener(
    "pause",
    () => {
      if (heldRate !== undefined) reset();
      wake();
    },
    { signal },
  );
  for (const event of ["ended", "emptied", "error"]) video.addEventListener(event, cancel, { signal });
  // React can commit the class after fullscreenchange. Re-arm idle hiding
  // on entry and when the last menu closes, even without another pointer move.
  let expanded = fullscreen();
  const observer = new MutationObserver((changes) => {
    if (expanded !== fullscreen()) {
      expanded = fullscreen();
      cancel();
    } else if (
      changes.some((change) => change.attributeName === "aria-expanded" || change.attributeName === "aria-busy")
    )
      wake();
  });
  observer.observe(stage, { attributes: true, attributeFilter: ["class"] });
  observer.observe(controls, { attributes: true, subtree: true, attributeFilter: ["aria-expanded"] });
  const header = surface.querySelector(".att-preview-head");
  if (header) observer.observe(header, { attributes: true, subtree: true, attributeFilter: ["aria-busy"] });
  document.addEventListener("visibilitychange", cancel, { signal });
  stage.addEventListener("toggle", cancel, { signal });
  for (const event of ["fullscreenchange", "webkitfullscreenchange"])
    document.addEventListener(event, cancel, { signal });
  window.addEventListener("blur", cancel, { signal });
  window.addEventListener("ramulus:motionchange", cancel, { signal });
  surface.addEventListener("focusin", wake, { signal });
  surface.addEventListener("focusout", wake, { signal });
  controls.addEventListener("pointerup", wake, { signal });
  controls.addEventListener("pointercancel", wake, { signal });
  stage.addEventListener(
    "pointerdown",
    (ev) => {
      if (touch && touch.id !== ev.pointerId) {
        cancel();
        ev.stopPropagation();
      }
    },
    { capture: true, signal },
  );
  stage.addEventListener(
    "keydown",
    (ev) => {
      if (ev.key.toLowerCase() === "h" && !ev.ctrlKey && !ev.altKey && !ev.metaKey && !busy()) {
        ev.preventDefault();
        if (ev.repeat) return;
        if (stage.hasAttribute("data-resting")) wake();
        else hide(true);
      } else wake();
    },
    { signal },
  );
  surface.addEventListener(
    "pointermove",
    (ev) => {
      if (ev.pointerType !== "touch" && !touch) wake();
    },
    { signal },
  );
  let revealTap = false;
  stage.addEventListener(
    "pointerdown",
    (ev) => {
      // Focus may wake the controls before click. Remember what was
      // visible at touch-down, including on WebKit's compatibility click.
      revealTap = false;
      if (ev.target !== video || ev.pointerType !== "touch" || fullscreen()) return;
      lastTouch = performance.now();
      revealTap =
        !video.paused && stage.hasAttribute("data-resting") && getComputedStyle(controls).pointerEvents === "none";
    },
    { capture: true, signal },
  );
  surface.addEventListener(
    "pointerleave",
    (ev) => {
      if (!fullscreen() && ev.pointerType === "mouse") hide();
    },
    { signal },
  );
  // Two taps should toggle playback once, whether the first tap only
  // revealed the controls or already paused/resumed the video.
  let toggledAt = -Infinity;
  video.addEventListener(
    "click",
    (ev) => {
      if (fullscreen() || !touchClick(ev)) return;
      const now = performance.now();
      const paired = now - toggledAt < 300 && Math.hypot(ev.clientX - lastTapX, ev.clientY - lastTapY) < 48;
      if (revealTap || paired) {
        revealTap = false;
        toggledAt = -Infinity;
        ev.stopImmediatePropagation();
        wake();
      } else if (!busy()) {
        toggledAt = now;
        lastTapX = ev.clientX;
        lastTapY = ev.clientY;
      }
    },
    { capture: true, signal },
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
      if (!stage.hasAttribute("data-resting")) wake();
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
      if (ev.pointerType !== "touch" || !fullscreen() || !ev.isPrimary || controls.querySelector(".is-scrubbing"))
        return;
      try {
        video.setPointerCapture?.(ev.pointerId);
      } catch {
        return;
      }
      lastTouch = performance.now();
      touch = {
        id: ev.pointerId,
        x: ev.clientX,
        y: ev.clientY,
        start: video.currentTime,
        resting: stage.hasAttribute("data-resting"),
      };
      if (controls.querySelector('[aria-expanded="true"]')) return;
      if (!video.paused && video.playbackRate < 2)
        hold = setTimeout(() => {
          if (video.paused || !fullscreen()) return;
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
      const dy = Math.abs(ev.clientY - touch.y);
      if (Math.max(Math.abs(dx), dy) < 10 && touch.target === undefined) return;
      clearTimeout(hold);
      clearTimeout(tap);
      tap = undefined;
      const width = video.getBoundingClientRect().width;
      if (
        (touch.target === undefined && dy > Math.abs(dx)) ||
        dy > 60 ||
        !(width > 0) ||
        !Number.isFinite(video.duration) ||
        video.duration <= 0 ||
        controls.querySelector('[aria-expanded="true"]')
      ) {
        cancel();
        return;
      }
      const delta = (dx / width) * Math.min(120, video.duration);
      const target = Math.min(video.duration, Math.max(0, touch.start + delta));
      touch.target = target;
      wake();
      controls.style.setProperty("--swipe-position", `${(target / video.duration) * 100}%`);
      const seconds = Math.floor(Math.round(target * 1000) / 1000);
      const shift = seconds - Math.floor(Math.round(touch.start * 1000) / 1000);
      const minutes = Math.floor(seconds / 60);
      const clock = minutes >= 60 ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}` : minutes;
      const stamp = `${clock}:${String(seconds % 60).padStart(2, "0")}`;
      show(shift === 0 ? stamp : `${stamp}  ${shift > 0 ? "+" : "−"}${Math.abs(shift)}s`, true);
      preview?.show(badge, target);
    },
    { signal },
  );
  for (const event of ["pointercancel", "lostpointercapture"])
    video.addEventListener(
      event,
      (ev) => {
        if (touch?.id === (ev as PointerEvent).pointerId) cancel();
      },
      { signal },
    );
  video.addEventListener(
    "pointerup",
    (ev) => {
      if (!touch || ev.pointerId !== touch.id) return;
      lastTouch = performance.now();
      const { target, x: startX, y, resting } = touch;
      const wasHeld = heldRate !== undefined;
      reset();
      if (
        !fullscreen() ||
        wasHeld ||
        Math.abs(ev.clientY - y) > 60 ||
        (target === undefined && Math.hypot(ev.clientX - startX, ev.clientY - y) >= 10)
      ) {
        wake();
        return;
      }
      if (target !== undefined) {
        if (video.currentTime !== target) video.currentTime = target;
        wake();
        return;
      }
      if (controls.querySelector('[aria-expanded="true"]')) {
        closePanel();
        wake();
        return;
      }
      const doubleTap = tap !== undefined && Math.hypot(lastTapX - ev.clientX, lastTapY - ev.clientY) < 48;
      clearTimeout(tap);
      tap = undefined;
      if (doubleTap) {
        const rect = video.getBoundingClientRect();
        if (rect.width <= 0) return;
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
        lastTapX = ev.clientX;
        lastTapY = ev.clientY;
        tap = setTimeout(() => {
          tap = undefined;
          if (resting) wake();
          else hide(true);
        }, 250);
      }
    },
    { signal },
  );
  function touchClick(ev: Event) {
    const type = (ev as PointerEvent).pointerType;
    return type === "touch" || (!type && performance.now() - lastTouch < 500);
  }
  // A touch double tap is never the mouse shortcut to expand the player.
  for (const event of ["click", "dblclick"])
    video.addEventListener(
      event,
      (ev) => {
        if ((fullscreen() || event === "dblclick") && touchClick(ev)) ev.stopImmediatePropagation();
      },
      { capture: true, signal },
    );
  if (stage === surface && !fullscreen()) hide();
  else wake();
  return () => {
    observer.disconnect();
    events.abort();
    cancel();
    clearTimeout(idle);
    clearTimeout(flash);
    preview?.reset();
    badge.remove();
  };
}
