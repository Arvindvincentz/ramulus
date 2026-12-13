import { useLayoutEffect, useRef, useState } from "react";
import { getKeyboardState, type KeyboardState, subscribeKeyboard } from "../shell/keyboard.ts";
import { isKeyboardAnimating, subscribeKeyboardAnimating } from "../shell/keyboard-anim-state.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { prefersReducedMotion } from "./use-smooth-stream.ts";

// Move the fixed phone actions as a unit. Only desktop bars mix them
// with controls that need to fade away when the editor folds.
const persistentControls =
  'textarea, .composer-editor-wrap, [data-composer-add], .cbar[data-mobile="true"] > .r, .voice-btn, .send, .send-split, .stopb';
const toolbarControls = '.cbar > .l > *, .cbar:not([data-mobile="true"]) > .r > *';
const openOverlay = '[aria-expanded="true"]';
const KB_BLUR_DEFER_MS = 170;

function isDismissing(kb: KeyboardState) {
  return kb.phase === "closing" && (kb.targetHeight === 0 || !kb.open);
}

// CSS minification turns 300ms into .3s. Web Animations expects milliseconds.
function milliseconds(value: string) {
  const time = value.trim();
  return Number.parseFloat(time) * (time.endsWith("ms") ? 1 : 1000);
}

function findScrollCompanion(box: HTMLElement) {
  const stage = box.closest<HTMLElement>(".conv, .pet-talk-stage, .mob-create-stage");
  if (!stage) return { scrollInner: null, jumpDock: null };
  const scrollInner = stage.querySelector<HTMLElement>(
    ":scope > .scroll-stage > .scroll > .col, :scope > .pet-stream-wrap > .pet-stream-scroll > .pet-stream-inner, :scope > .mob-create-scroll > .mob-create-body",
  );
  const jumpDock = stage.querySelector<HTMLElement>(
    ":scope > .scroll-stage > .jump-dock, :scope > .pet-stream-wrap > .pet-stream-jump-pill",
  );
  return { scrollInner, jumpDock };
}

interface Motion {
  stop: () => void;
  rest: ReturnType<typeof measureShape>;
}

// Follow the first line, not the wrapper's corner. Resting text is centered in a
// taller line box, and the empty editor paints its placeholder at a separate inset.
function firstLineOrigin(el: HTMLElement) {
  const field = el.querySelector(".composer-editor") ?? el;
  const placeholder = field.matches('[data-empty="true"]');
  const style = getComputedStyle(field, placeholder ? "::before" : null);
  const zoom = Number(style.getPropertyValue("--css-zoom")) || 1;
  const left = Number.parseFloat(placeholder ? style.left : style.paddingLeft) || 0;
  const top = Number.parseFloat(placeholder ? style.top : style.paddingTop) || 0;
  const line = Number.parseFloat(style.lineHeight) || 0;
  return { x: left * zoom, y: (top + line / 2) * zoom, bottom: (top + line) * zoom };
}

function measureShape(box: HTMLElement) {
  const surface = box.querySelector<HTMLElement>(".composer-surface") ?? box;
  const rect = surface.getBoundingClientRect();
  const top = box.querySelector(".composer-surface-top")?.getBoundingClientRect().top ?? rect.top;
  const dock = box.closest<HTMLElement>(".dock");
  const dockRect = dock?.getBoundingClientRect();
  // Anchor measurements to `.dock`'s bottom edge so bottom-pinned composers bloom upward
  // from their resting floor without upward frame-0 jumps, and remain invariant under simultaneous
  // GPU keyboard lifts on `.dock`.
  const originLeft = dockRect ? dockRect.left : 0;
  const originBottom = dockRect ? dockRect.bottom : 0;
  const controls = new Map(
    [...box.querySelectorAll<HTMLElement>(persistentControls)]
      .filter((el) => el.getClientRects().length && !el.parentElement?.closest(persistentControls))
      .map((el) => {
        const r = el.getBoundingClientRect();
        const line = el.matches("textarea, .composer-editor-wrap") ? firstLineOrigin(el) : null;
        return [
          el,
          {
            firstLineBottom: line?.bottom,
            x: r.left + (line?.x ?? r.width / 2) - originLeft,
            y: r.top + (line?.y ?? r.height / 2) - originBottom,
            width: r.width,
            height: r.height,
          },
        ] as const;
      }),
  );
  return {
    // Only the skin compresses at the tip of a reversal. Reserve the actual
    // layout box so that the pinned thread never moves by the scale delta.
    layoutHeight: box.getBoundingClientRect().height || rect.height,
    bottom: rect.bottom - originBottom,
    height: rect.bottom - top,
    controls,
  };
}

export interface UseCompactComposerOptions {
  /** Keep the composer in compact capsule mode across all container dimensions whenever `enabled` is true. */
  alwaysCompact?: boolean | undefined;
  /** Reset expansion back to the resting capsule whenever this key changes (e.g. switching Pets). */
  resetKey?: string | undefined;
}

export function useCompactComposer(enabled: boolean, options?: UseCompactComposerOptions) {
  const alwaysCompact = Boolean(options?.alwaysCompact);
  const resetKey = options?.resetKey;
  const box = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(() => Boolean(enabled && alwaysCompact));
  const [expanded, setExpanded] = useState(false);
  const wantsExpansion = useRef(false);
  const before = useRef<ReturnType<typeof measureShape> | null>(null);
  const prevResetKey = useRef(resetKey);
  const motion = useRef<Motion | null>(null);

  useLayoutEffect(() => {
    if (prevResetKey.current === resetKey) return;
    prevResetKey.current = resetKey;
    motion.current?.stop();
    wantsExpansion.current = false;
    before.current = null;
    setExpanded(false);
  }, [resetKey]);

  useLayoutEffect(() => {
    const composer = box.current;
    if (!enabled || !composer) {
      setCompact(false);
      return;
    }
    if (alwaysCompact) {
      setCompact(true);
      return;
    }
    const pane = composer.closest<HTMLElement>(".pane-body");
    const app = composer.closest<HTMLElement>(".app");
    const measure = () => {
      const width = composer.clientWidth;
      if (width <= 0) return;
      const paneHeight = pane?.clientHeight ?? 0;
      // Apply a 28px hysteresis deadband around the 480w / 420h thresholds so pane edges never oscillate.
      setCompact((prev) => {
        if (prev) {
          const stillNarrow = width < 508;
          const stillShort = paneHeight > 0 && paneHeight < 448;
          return stillNarrow || stillShort;
        }
        const short = paneHeight > 0 && paneHeight <= 420;
        return width <= 480 || short;
      });
    };
    let pendingResize = false;
    const flushDeferred = () => {
      if (!pendingResize || isShellResizing() || isKeyboardAnimating()) return;
      pendingResize = false;
      measure();
    };
    const onResize = () => {
      if (isShellResizing() || isKeyboardAnimating()) {
        pendingResize = true;
        return;
      }
      measure();
    };
    measure();
    const observer = new ResizeObserver(onResize);
    observer.observe(composer);
    if (pane) observer.observe(pane);
    const stopShellResize = subscribeShellResizing(flushDeferred);
    const stopKeyboardAnim = subscribeKeyboardAnimating(flushDeferred);
    const attrObserver = new MutationObserver(measure);
    attrObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-tier", "data-pointer"],
    });
    if (app) {
      attrObserver.observe(app, { attributes: true, attributeFilter: ["data-tier"] });
    }
    return () => {
      observer.disconnect();
      stopShellResize();
      stopKeyboardAnim();
      attrObserver.disconnect();
    };
  }, [alwaysCompact, enabled]);

  useLayoutEffect(() => {
    const composer = box.current;
    if (!compact || !composer) return;
    let deferredCollapse = false;
    let kbBlurTimer: ReturnType<typeof setTimeout> | null = null;
    const clearBlurTimer = () => {
      if (kbBlurTimer !== null) {
        clearTimeout(kbBlurTimer);
        kbBlurTimer = null;
      }
    };
    const animate = (value: boolean) => {
      if (value === wantsExpansion.current) return;
      wantsExpansion.current = value;
      // The resting Add button occupies the leading slot of the scrollable strip.
      if (!value) {
        const strip = composer.querySelector<HTMLElement>('.cbar[data-mobile="true"] > .l');
        if (strip?.scrollLeft) strip.scrollLeft = 0;
      }
      // The rim and controls move in dock-local coordinates, independent of
      // the parent lift. Both directions can run alongside the keyboard.
      if (!prefersReducedMotion()) {
        before.current = measureShape(composer);
      } else {
        before.current = null;
      }
      setExpanded(value);
    };
    const reconcile = () => {
      clearBlurTimer();
      const next = composer.contains(document.activeElement) || !!composer.querySelector(openOverlay);
      // Blur often precedes the first keyboard callback. Join the dismissal
      // once confirmed, without collapsing on a switch to another input/menu.
      if (!next && wantsExpansion.current) {
        const kb = getKeyboardState();
        if (isDismissing(kb)) {
          deferredCollapse = false;
          animate(false);
          return;
        }
        if (isKeyboardAnimating()) {
          deferredCollapse = true;
          return;
        }
        if (kb.open || kb.phase === "closing") {
          deferredCollapse = true;
          kbBlurTimer = setTimeout(() => {
            kbBlurTimer = null;
            if (!deferredCollapse || isKeyboardAnimating()) return;
            deferredCollapse = false;
            animate(composer.contains(document.activeElement) || !!composer.querySelector(openOverlay));
          }, KB_BLUR_DEFER_MS);
          return;
        }
      }
      deferredCollapse = false;
      animate(next);
    };
    const stopKeyboardAnim = subscribeKeyboardAnimating((animating) => {
      if (animating) {
        // Let any already-committed child GPU FLIP (`.composer-surface` & controls inside `.dock`)
        // finish smoothly in `.dock`'s local coordinate space instead of snapping mid-bloom when
        // the OS keyboard starts rising 20–50ms after `focusin`.
        return;
      }
      if (deferredCollapse) {
        clearBlurTimer();
        deferredCollapse = false;
        reconcile();
      }
    });
    // Android Back can dismiss the IME without blurring its contenteditable.
    // Only release the field that actually opened a keyboard. A smaller
    // suggestion bar or a focus handoff must leave the new selection alone.
    let keyboardEditor: HTMLElement | null = null;
    const stopKeyboardState = subscribeKeyboard((kb) => {
      if (kb.open && (kb.phase === "opening" || kb.phase === "open")) {
        const field = document.activeElement;
        keyboardEditor =
          field instanceof HTMLElement && composer.contains(field) && field.matches(".composer-editor, textarea")
            ? field
            : null;
      } else if (keyboardEditor && (kb.phase === "closed" || (kb.phase === "closing" && kb.targetHeight === 0))) {
        const field = keyboardEditor;
        keyboardEditor = null;
        if (field === document.activeElement && !composer.querySelector(openOverlay)) {
          field.blur();
          reconcile();
          return;
        }
      }
      if (!deferredCollapse) return;
      if (isDismissing(kb) || (kb.phase === "closed" && !isKeyboardAnimating())) reconcile();
    });
    let frame = 0;
    const onLeave = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(reconcile);
    };
    reconcile();
    const observer = new MutationObserver(onLeave);
    observer.observe(composer, { subtree: true, attributes: true, attributeFilter: ["aria-expanded"] });
    composer.addEventListener("focusin", reconcile);
    composer.addEventListener("focusout", onLeave);
    return () => {
      cancelAnimationFrame(frame);
      clearBlurTimer();
      stopKeyboardAnim();
      stopKeyboardState();
      observer.disconnect();
      composer.removeEventListener("focusin", reconcile);
      composer.removeEventListener("focusout", onLeave);
      before.current = null;
      motion.current?.stop();
    };
  }, [compact]);

  useLayoutEffect(() => {
    const from = before.current;
    const composer = box.current;
    before.current = null;
    const previousRest = motion.current?.rest;
    motion.current?.stop();
    if (!from || !composer || !compact || prefersReducedMotion()) return;
    const surface = composer.querySelector<HTMLElement>(".composer-surface");
    if (!surface || typeof surface.animate !== "function") return;
    const to = measureShape(composer);
    if (!to.height || !from.height || Math.abs(from.height - to.height) < 1) return;

    const style = getComputedStyle(composer);
    const kb = getKeyboardState();
    const withKeyboard = expanded ? kb.phase === "opening" : isDismissing(kb);
    const keyboardDuration = withKeyboard ? kb.viewportDurationMs || (kb.targetHeight !== null ? kb.durationMs : 0) : 0;
    const duration =
      keyboardDuration || milliseconds(style.getPropertyValue(expanded ? "--motion-sheet" : "--motion-sheet-exit"));
    if (!(duration > 0)) return;
    const easing = withKeyboard ? kb.easing : style.getPropertyValue("--ease-standard").trim() || kb.easing;
    // offsetHeight rounds multiline drafts to whole pixels and shifts the rim on reversal.
    const zoom = Number(style.getPropertyValue("--css-zoom")) || 1;
    const distance = Math.abs(from.height - to.height);

    // Reserve empty space immediately so the keyboard sees only the gap
    // left beneath a short thread. Keep the rest of the change out of flow
    // until the rim arrives, or scrollTop clamps a whole toolbar too early.
    const rest = expanded ? (previousRest ?? from) : to;
    const { scrollInner, jumpDock } = findScrollCompanion(composer);
    const scroller = scrollInner?.parentElement;
    const pinned =
      scroller &&
      (scroller.dataset.pin === "latest" ||
        (!scroller.dataset.pin && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 2));
    const margin = composer.style.marginTop;
    const fullHeight = expanded ? to.layoutHeight : from.layoutHeight;
    const growth = (fullHeight - rest.height) / zoom;
    const gap =
      pinned && scrollInner && scroller
        ? Math.max(0, scroller.clientHeight + (expanded ? growth : 0) - scrollInner.offsetHeight)
        : 0;
    const shift = Math.max(0, growth - gap);
    composer.dataset.morphing = "true";
    composer.style.marginTop = `${-shift}px`;
    const layout = expanded ? to : measureShape(composer);

    // Sample the same path in both directions. On reversal only its remaining
    // segment plays, even if the toolbar hasn't appeared yet.
    const travel = Math.max(distance, layout.height - rest.height);
    const remaining = distance / travel;
    const timing = { duration: duration * Math.sqrt(remaining), easing, fill: "both" } as const;
    const start = expanded ? 1 - remaining : remaining;
    const end = expanded ? 1 : 0;
    const along = <T extends Keyframe>(stops: number[], frame: (open: number) => T) => {
      const between = stops.filter((p) => p > Math.min(start, end) && p < Math.max(start, end));
      return [start, ...between.sort((a, b) => (expanded ? a - b : b - a)), end].map((p) => ({
        ...frame(p),
        offset: (p - start) / (end - start),
      }));
    };

    const toolbar = [...composer.querySelectorAll<HTMLElement>(toolbarControls)]
      .filter((el) => !layout.controls.has(el) && el.getClientRects().length)
      .map((el) => [el, Number(getComputedStyle(el).opacity)] as const);

    // Static slices keep the outline on the compositor. Animating a crop
    // alongside a transform can leave the two halves a frame apart on Android.
    const upper = surface.cloneNode(false) as HTMLElement;
    upper.classList.add("composer-surface-top");
    const middle = surface.cloneNode(false) as HTMLElement;
    surface.after(upper, middle);
    const translate = (x: number, y: number) => `translate3d(${x}px, ${y}px, 0)`;
    const height = layout.height / zoom;
    const radius = Math.min(
      height / 2,
      Number.parseFloat(style.getPropertyValue("--radius-composer")) || rest.height / (2 * zoom),
    );
    const tangent = (2 * radius * zoom - rest.height) / travel;
    const originalClip = surface.style.clipPath;
    surface.style.clipPath = `inset(calc(100% - ${radius}px) -100% -100%)`;
    upper.style.clipPath = `inset(-100% -100% calc(100% - ${radius}px))`;
    middle.style.clipPath = `inset(${radius}px -100%)`;
    middle.style.transformOrigin = `center calc(100% - ${radius}px)`;
    const rims = (part: "top" | "middle" | "bottom") =>
      along([tangent], (open) => {
        const visible = (rest.height + travel * open) / zoom;
        const dy = ((rest.bottom - layout.bottom) * (1 - open)) / zoom;
        // Only compress the corners when the capsule is shorter than their diameter.
        const scale =
          part === "middle"
            ? Math.max(0, visible - 2 * radius) / (height - 2 * radius)
            : Math.min(1, visible / (2 * radius));
        const shift = part === "top" ? height * scale - visible : 0;
        return { transform: translate(0, dy + shift) + (scale < 1 ? ` scaleY(${scale})` : "") };
      });
    const surfaceAnim = upper.animate(rims("top"), timing);
    const nextAnims = [surfaceAnim, surface.animate(rims("bottom"), timing)];
    if (height > 2 * radius) nextAnims.push(middle.animate(rims("middle"), timing));
    const active: Motion = { stop: () => finish(), rest };
    for (const [el, base] of layout.controls) {
      const old = from.controls.get(el);
      const next = to.controls.get(el);
      if (!old || !next) continue;
      const closed = rest.controls.get(el);
      if (!base.firstLineBottom || !closed || closed.y <= base.y) {
        const frame = (pos: typeof base) => ({
          transform: translate((pos.x - base.x) / zoom, (pos.y - base.y) / zoom),
        });
        nextAnims.push(el.animate([frame(old), frame(next)], timing));
        continue;
      }

      // Lift the first line clear of Add and the mic before widening the text.
      // Keep subsequent lines above the toolbar as the editor slides past it.
      const rise = closed.y - base.y;
      const extra = Math.max(0, base.height - base.firstLineBottom);
      const clear = Math.min(0.5, base.firstLineBottom / rise);
      const frames = along([clear / 2, clear, 1 - extra / rise, (1 + clear) / 2], (open) => {
        const tucked = Math.min(1, (1 - open) / (1 - clear));
        const x = open === start ? old.x - base.x : (closed.x - base.x) * (1 - open * open);
        const y = rise * (1 - open);
        const right = Math.max(0, base.width - closed.width) * tucked;
        const bottom = Math.min(extra, y);
        return {
          transform: translate(x / zoom, y / zoom),
          clipPath: `inset(0 ${right / zoom}px ${bottom / zoom}px 0)`,
          maskPosition: `calc(${tucked * 100}% - ${right / zoom}px) 0, 0 calc(${tucked * 70}% - ${bottom / zoom}px)`,
        };
      });
      // Keep the caret and placeholder moving with the buttons even when
      // a multiline draft's feathered mask needs a main-thread paint.
      nextAnims.push(
        el.animate(
          frames.map(({ transform, offset }) => ({ transform, offset })),
          timing,
        ),
      );
      const field = el.querySelector<HTMLElement>(".composer-editor") ?? el;
      nextAnims.push(
        field.animate(
          frames.map(({ clipPath, offset }) => ({ clipPath, offset })),
          timing,
        ),
      );
      if (composer.dataset.hasDraft) {
        nextAnims.push(
          el.animate(
            frames.map(({ maskPosition, offset }) => ({ maskPosition, offset })),
            timing,
          ),
        );
      }
    }
    const revealStart = 0.4;
    for (const [el, opacity] of toolbar) {
      const frames = along([revealStart], (open) => {
        const reveal = Math.max(0, (open - revealStart) / (1 - revealStart));
        return { opacity: opacity * reveal, transform: translate(0, 4 * (1 - reveal)) };
      });
      nextAnims.push(el.animate(frames, timing));
    }
    // The keyboard owns transform on these elements. Individual translate
    // composes with both its native frame stream and its timed animations.
    const followRim = (el: HTMLElement, clearance: number) => {
      if (clearance >= travel / zoom) return;
      const frames = along([(clearance * zoom) / travel], (open) => ({
        translate: `0 ${Math.min(0, clearance - (travel * open) / zoom)}px`,
      }));
      nextAnims.push(el.animate(frames, timing));
    };
    if (pinned && scrollInner) followRim(scrollInner, gap);
    if (jumpDock) followRim(jumpDock, 0);
    let stopWaiting: (() => void) | undefined;
    const finish = () => {
      if (motion.current !== active) return;
      motion.current = null;
      stopWaiting?.();
      for (const animation of nextAnims) animation.cancel();
      upper.remove();
      middle.remove();
      surface.style.clipPath = originalClip;
      composer.style.marginTop = margin;
      delete composer.dataset.morphing;
      if (expanded && shift > 0 && pinned && scroller && scroller.dataset.pin !== "reading" && composer.isConnected) {
        // Commit the remaining height without treating it as a manual scroll.
        scroller.dataset.kbScrollWriteAt = String(Date.now());
        scroller.scrollTop = scroller.scrollHeight;
      }
    };
    motion.current = active;
    surfaceAnim.onfinish = () => {
      // A late IME can still be lifting the thread when the capsule reaches
      // full size. Changing scrollTop now can cancel its pinned scroll.
      if (motion.current !== active) return;
      if (expanded && shift > 0 && pinned && isKeyboardAnimating()) {
        stopWaiting = subscribeKeyboardAnimating((moving) => {
          if (!moving) finish();
        });
      } else finish();
    };
    surfaceAnim.oncancel = finish;
  }, [compact, expanded]);

  return { box, compact, expanded };
}
