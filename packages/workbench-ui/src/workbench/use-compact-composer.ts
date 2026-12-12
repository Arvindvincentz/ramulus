import { useLayoutEffect, useRef, useState } from "react";
import { getKeyboardState, type KeyboardState, subscribeKeyboard } from "../shell/keyboard.ts";
import { isKeyboardAnimating, subscribeKeyboardAnimating } from "../shell/keyboard-anim-state.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { prefersReducedMotion } from "./use-smooth-stream.ts";

const persistentControls =
  "textarea, .composer-editor-wrap, [data-composer-add], .voice-btn, .send, .send-split, .stopb";
const toolbarControls = ".cbar > .l > *, .cbar > .r > *";
const KB_BLUR_DEFER_MS = 170;

function isDismissing(kb: KeyboardState) {
  return kb.phase === "closing" && (kb.targetHeight === 0 || !kb.open);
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
  travel: number;
  editorSize?: () => { width: number; height: number };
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
  return { x: left * zoom, y: (top + line / 2) * zoom };
}

function measureShape(box: HTMLElement, motion?: Motion | null) {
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
  // Bounding rects include transforms, but not the animated editor crop.
  const crop = motion?.editorSize?.();
  const controls = new Map(
    [...box.querySelectorAll<HTMLElement>(persistentControls)]
      .filter((el) => el.getClientRects().length && !el.parentElement?.closest(persistentControls))
      .map((el) => {
        const r = el.getBoundingClientRect();
        const line = el.matches("textarea, .composer-editor-wrap") ? firstLineOrigin(el) : null;
        return [
          el,
          {
            editor: !!line,
            x: r.left + (line?.x ?? r.width / 2) - originLeft,
            y: r.top + (line?.y ?? r.height / 2) - originBottom,
            width: line && crop ? crop.width : r.width,
            height: line && crop ? crop.height : r.height,
          },
        ] as const;
      }),
  );
  const shown = new Map(
    [...box.querySelectorAll<HTMLElement>(toolbarControls)]
      .filter((el) => !controls.has(el) && el.getClientRects().length)
      .map((el) => [el, Number(getComputedStyle(el).opacity)] as const),
  );
  const { scrollInner, jumpDock } = findScrollCompanion(box);
  return {
    layoutHeight: rect.height,
    bottom: rect.bottom - originBottom,
    height: rect.bottom - top,
    controls,
    shown,
    scrollInner,
    scrollInnerTop: scrollInner ? scrollInner.getBoundingClientRect().top : null,
    jumpDock,
    jumpDockTop: jumpDock ? jumpDock.getBoundingClientRect().top : null,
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
      const paneHeight = pane?.clientHeight ?? 0;
      if (width <= 0) return;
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
      // The rim and controls move in dock-local coordinates, independent of
      // the parent lift. Both directions can run alongside the keyboard.
      if (!prefersReducedMotion()) {
        before.current = measureShape(composer, motion.current);
      } else {
        before.current = null;
      }
      setExpanded(value);
    };
    const reconcile = () => {
      clearBlurTimer();
      const next = composer.contains(document.activeElement) || !!composer.querySelector('[aria-expanded="true"]');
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
            animate(composer.contains(document.activeElement) || !!composer.querySelector('[aria-expanded="true"]'));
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
    const stopKeyboardState = subscribeKeyboard((kb) => {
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
    const previousTravel = motion.current?.travel ?? 0;
    motion.current?.stop();
    if (!from || !composer || !compact || prefersReducedMotion()) return;
    const surface = composer.querySelector<HTMLElement>(".composer-surface");
    if (!surface || typeof surface.animate !== "function") return;
    const to = measureShape(composer);
    if (!to.height || !from.height || Math.abs(from.height - to.height) < 1) return;

    const style = getComputedStyle(composer);
    const kb = getKeyboardState();
    const closing = !expanded && isDismissing(kb);
    const keyboardDuration = closing ? kb.viewportDurationMs || (kb.targetHeight === 0 ? kb.durationMs : 0) : 0;
    const duration =
      keyboardDuration ||
      Number.parseFloat(style.getPropertyValue(expanded ? "--motion-sheet" : "--motion-sheet-exit"));
    if (!(duration > 0)) return;
    const easing = closing ? kb.easing : style.getPropertyValue("--ease-standard").trim();
    const zoom = to.height / (surface.offsetHeight || to.height);
    const distance = Math.abs(from.height - to.height);
    const travel = Math.max(distance, previousTravel);
    const timing = { duration: duration * Math.sqrt(distance / travel), easing, fill: "both" } as const;
    // Both directions use the expanded editor and toolbar. Reserve only the target
    // height in the dock, so the thread commits once and multiline text stays wrapped.
    composer.dataset.morphing = "true";
    const margin = composer.style.marginTop;
    if (!expanded) composer.style.marginTop = `${(to.height - from.layoutHeight) / zoom}px`;
    const layout = expanded ? to : measureShape(composer);

    // Slide the full-size upper rim past a stationary lower rim. The join stays
    // in the straight section, so neither the corners nor the shadow stretch.
    const upper = surface.cloneNode(false) as HTMLElement;
    upper.classList.add("composer-surface-top");
    surface.after(upper);
    const seam = Math.min(from.height, to.height) / (2 * zoom);
    const translate = (x: number, y: number) => `translate3d(${x}px, ${y}px, 0)`;
    const rim = (h: number, dy: number) => {
      const shift = (layout.height - h) / zoom;
      return {
        transform: translate(0, shift + dy),
        clipPath: `inset(-100% -100% ${shift + seam}px)`,
      };
    };
    const surfaceDy = (from.bottom - to.bottom) / zoom;
    const surfaceAnim = upper.animate([rim(from.height, surfaceDy), rim(to.height, 0)], timing);
    const lowerClip = `inset(calc(100% - ${seam}px) -100% -100%)`;
    const nextAnims = [
      surfaceAnim,
      surface.animate(
        [
          { clipPath: lowerClip, transform: translate(0, surfaceDy) },
          { clipPath: lowerClip, transform: translate(0, 0) },
        ],
        timing,
      ),
    ];
    const active: Motion = { stop: () => finish(), travel };
    for (const [el, base] of layout.controls) {
      const old = from.controls.get(el);
      const next = to.controls.get(el);
      if (!old || !next) continue;
      const frame = (pos: typeof base): Keyframe => {
        const x = (pos.x - base.x) / zoom;
        const y = (pos.y - base.y) / zoom;
        if (!base.editor) return { transform: translate(x, y) };
        const right = Math.max(0, base.width - pos.width) / zoom;
        const bottom = Math.max(0, base.height - pos.height) / zoom;
        return { transform: translate(x, y), clipPath: `inset(0 ${right}px ${bottom}px 0)` };
      };
      const animation = el.animate([frame(old), frame(next)], timing);
      nextAnims.push(animation);
      if (base.editor) {
        active.editorSize = () => {
          const progress = animation.effect?.getComputedTiming().progress ?? 0;
          return {
            width: old.width + (next.width - old.width) * progress,
            height: old.height + (next.height - old.height) * progress,
          };
        };
      }
    }
    for (const [el, opacity] of layout.shown) {
      const start = from.shown.get(el) ?? 0;
      const end = to.shown.get(el) ?? 0;
      // Reversing before the reveal must keep the toolbar hidden until the grid takes over.
      if (start === end && end === opacity) continue;
      const hidden = { opacity: 0, transform: translate(0, 4) };
      const visible = { opacity: end, transform: translate(0, 0) };
      const first = { opacity: start, transform: translate(0, 4 * (1 - start / (opacity || 1))) };
      const frames = expanded
        ? [first, { ...first, offset: 0.45 }, visible]
        : [first, { ...hidden, offset: 0.45 }, hidden];
      nextAnims.push(el.animate(frames, timing));
    }
    // Keep pinned message stream & floating jump pill gliding in lockstep with the composer height change
    // whenever keyboard-motion isn't simultaneously driving those containers.
    if (!isKeyboardAnimating()) {
      if (
        from.scrollInner &&
        from.scrollInner === to.scrollInner &&
        from.scrollInnerTop !== null &&
        to.scrollInnerTop !== null &&
        typeof from.scrollInner.animate === "function"
      ) {
        const scrollDy = (from.scrollInnerTop - to.scrollInnerTop) / zoom;
        if (Math.abs(scrollDy) > 1 && Math.abs(scrollDy) <= 260) {
          nextAnims.push(
            from.scrollInner.animate(
              [{ transform: `translate3d(0, ${scrollDy}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
              timing,
            ),
          );
        }
      }
      if (
        from.jumpDock &&
        from.jumpDock === to.jumpDock &&
        from.jumpDockTop !== null &&
        to.jumpDockTop !== null &&
        typeof from.jumpDock.animate === "function"
      ) {
        const jumpDy = (from.jumpDockTop - to.jumpDockTop) / zoom;
        if (Math.abs(jumpDy) > 1 && Math.abs(jumpDy) <= 260) {
          nextAnims.push(
            from.jumpDock.animate(
              [{ transform: `translate3d(0, ${jumpDy}px, 0)` }, { transform: "translate3d(0, 0, 0)" }],
              timing,
            ),
          );
        }
      }
    }
    const finish = () => {
      if (motion.current !== active) return;
      motion.current = null;
      for (const animation of nextAnims) animation.cancel();
      upper.remove();
      if (!expanded) composer.style.marginTop = margin;
      delete composer.dataset.morphing;
    };
    motion.current = active;
    surfaceAnim.onfinish = finish;
    surfaceAnim.oncancel = finish;
  }, [compact, expanded]);

  return { box, compact, expanded };
}
