// Interruptible pure-GPU FLIP bloom/fold motion for the Companion floating resting capsule (Desktop & Tablet).
// Keeps `.companion-stream-scroll` and `.composer-surface` free of per-frame layout reflow and shadow repaint:
// `.composer` commits its new box once, while `.composer-surface` and persistent controls animate strictly
// on the GPU compositor thread via `transform` (`translate3d` + `scale`) and `opacity`, using dock-relative
// geometry so simultaneous keyboard lift on tablets composes cleanly at 60/120fps.
import { type RefObject, useCallback, useLayoutEffect, useRef, useState } from "react";
import { getActiveCssZoom } from "../shell/context.ts";
import { findDockThread, threadContentHeight } from "../shell/dock-thread.ts";
import { getKeyboardState } from "../shell/keyboard.ts";
import {
  bumpComposerMorphCount,
  isKeyboardAnimating,
  type MorphFinishOptions,
  registerPendingMorphFinish,
  subscribeKeyboardAnimating,
} from "../shell/keyboard-anim-state.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { prefersReducedMotion } from "../workbench/use-smooth-stream.ts";

const PERSISTENT_CONTROLS = ".composer-editor-wrap, [data-composer-add], .voice-btn, .send, .send-split, .stopb";
const REST_IDLE_TRIGGERS = "[data-composer-add], .stopb, .voice-btn, .send, .send-split";
const TOOLBAR_CONTROLS = ".cbar > .l > *, .cbar > .r > *";

const EXPAND_DURATION_MS = 210;
const COLLAPSE_DURATION_MS = 170;
const CAPSULE_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const KB_BLUR_DEFER_MS = 65;

interface CapsuleSnapshot {
  surface: { left: number; top: number; width: number; height: number };
  controls: Map<HTMLElement, { left: number; top: number; width: number; height: number }>;
  shown: Set<Element>;
}

function measureCapsule(box: HTMLElement): CapsuleSnapshot | null {
  const surface = box.querySelector<HTMLElement>(".composer-surface");
  if (!surface) return null;
  const rect = surface.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const dock = box.closest<HTMLElement>(".dock");
  const dockRect = dock?.getBoundingClientRect();
  const originLeft = dockRect ? dockRect.left : 0;
  // The bottom of the dock stays put as a multiline draft folds. Measuring
  // from the moving top sent the toolbar below the window during submission.
  const originTop = dockRect ? dockRect.bottom : 0;
  const controls = new Map<HTMLElement, { left: number; top: number; width: number; height: number }>();
  for (const el of box.querySelectorAll<HTMLElement>(PERSISTENT_CONTROLS)) {
    if (el.getClientRects().length === 0) continue;
    if (el.parentElement?.closest(PERSISTENT_CONTROLS)) continue;
    const r = el.getBoundingClientRect();
    controls.set(el, { left: r.left - originLeft, top: r.top - originTop, width: r.width, height: r.height });
  }
  const shown = new Set<Element>();
  for (const el of box.querySelectorAll(TOOLBAR_CONTROLS)) {
    if (el.getClientRects().length > 0) shown.add(el);
  }
  return {
    surface: {
      left: rect.left - originLeft,
      top: rect.top - originTop,
      width: rect.width,
      height: rect.height,
    },
    controls,
    shown,
  };
}

export interface UseCompanionCapsuleMotionOptions {
  /** Active on the desktop Companion capsule. Phones use `useCompactComposer` + native IME choreography, while tablets use the regular multiline editor. */
  enabled: boolean;
  /** Expand from focus. Companion keeps this false and expands when its single-line content overflows. */
  expandOnFocus?: boolean | undefined;
  /** True only when explicit user-attached materials, quote, error, voice, drag, trigger, or tall mode require expanded UI. */
  forceExpanded: boolean;
  /** Reset engagement back to the resting capsule whenever this key changes (e.g. switching Companions). */
  resetKey?: string | undefined;
  /** Fired once whenever the resting capsule transitions into its expanded state via user engagement. */
  onExpand?: (() => void) | undefined;
}

export function useCompanionCapsuleMotion(
  boxRef: RefObject<HTMLDivElement | null>,
  { enabled, expandOnFocus = true, forceExpanded, resetKey, onExpand }: UseCompanionCapsuleMotionOptions,
): { expanded: boolean; interruptMotion: () => void } {
  const [engaged, setEngaged] = useState(false);
  const expanded = !enabled || forceExpanded || engaged;

  const engagedRef = useRef(engaged);
  engagedRef.current = engaged;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const forceExpandedRef = useRef(forceExpanded);
  forceExpandedRef.current = forceExpanded;
  const onExpandRef = useRef(onExpand);
  onExpandRef.current = onExpand;

  const prevExpandedRef = useRef(expanded);
  const prevResetKeyRef = useRef(resetKey);
  const pendingSnapshotRef = useRef<CapsuleSnapshot | null>(null);
  const settledSnapshotRef = useRef<CapsuleSnapshot | null>(null);
  const animationsRef = useRef<Animation[]>([]);
  const promotedElsRef = useRef<HTMLElement[]>([]);
  const finishActiveRef = useRef<((opts?: MorphFinishOptions) => void) | null>(null);

  // Reset to resting capsule immediately when switching Companions so every Companion opens in capsule form.
  useLayoutEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    pendingSnapshotRef.current = null;
    engagedRef.current = false;
    setEngaged(false);
  }, [resetKey]);

  // Track focus + portaled popover/menu state (`aria-expanded="true"`) on the composer.
  useLayoutEffect(() => {
    const composer = boxRef.current;
    if (!enabled || !composer) {
      engagedRef.current = false;
      setEngaged(false);
      return;
    }

    const cleanupMorphLayers = () => {
      delete composer.dataset.morphing;
      for (const el of promotedElsRef.current) {
        el.style.willChange = "";
      }
      promotedElsRef.current = [];
    };

    const captureBeforeFlip = (nextExpanded: boolean) => {
      if (prefersReducedMotion() || (!nextExpanded && isKeyboardAnimating())) {
        pendingSnapshotRef.current = null;
        return;
      }
      pendingSnapshotRef.current = measureCapsule(composer);
    };

    const setNextEngaged = (next: boolean) => {
      if (next === engagedRef.current) return;
      const wasExpanded = forceExpandedRef.current || engagedRef.current;
      engagedRef.current = next;
      const nextExpanded = forceExpandedRef.current || next;
      if (wasExpanded !== nextExpanded) {
        captureBeforeFlip(nextExpanded);
      }
      setEngaged(next);
      if (nextExpanded && !wasExpanded) {
        onExpandRef.current?.();
      }
    };

    let blurFrame = 0;
    let deferredCollapse = false;
    let kbBlurTimer: ReturnType<typeof setTimeout> | null = null;
    const clearBlurTimer = () => {
      if (kbBlurTimer !== null) {
        clearTimeout(kbBlurTimer);
        kbBlurTimer = null;
      }
    };

    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Element | null;
      // While resting as a capsule, clicking `+` (attach menu), Stop, or Mic should not jolt the
      // capsule before its menu anchors or action runs — picking a file/mention or starting voice
      // immediately promotes `forceExpanded` and blooms cleanly.
      if (!expandedRef.current && target?.closest(REST_IDLE_TRIGGERS)) {
        return;
      }
      if (!expandOnFocus) {
        scheduleReconcile();
        return;
      }
      clearBlurTimer();
      deferredCollapse = false;
      setNextEngaged(true);
    };

    const reconcile = () => {
      clearBlurTimer();
      const active = document.activeElement;
      const focusInside = Boolean(active && composer.contains(active));
      const openOverlay = Boolean(composer.querySelector('[aria-expanded="true"]'));
      const next = openOverlay || (expandOnFocus && focusInside);
      if (!expandedRef.current) {
        deferredCollapse = false;
        if (next && !(active instanceof Element && active.closest(REST_IDLE_TRIGGERS))) {
          setNextEngaged(true);
        }
        return;
      }
      if (!next) {
        if (isKeyboardAnimating()) {
          deferredCollapse = true;
          return;
        }
        const kb = getKeyboardState();
        if (kb.open || kb.phase === "closing") {
          deferredCollapse = true;
          kbBlurTimer = setTimeout(() => {
            kbBlurTimer = null;
            if (!deferredCollapse || isKeyboardAnimating()) return;
            deferredCollapse = false;
            const liveActive = document.activeElement;
            const liveFocus = Boolean(liveActive && composer.contains(liveActive));
            const liveOverlay = Boolean(composer.querySelector('[aria-expanded="true"]'));
            setNextEngaged(liveFocus || liveOverlay);
          }, KB_BLUR_DEFER_MS);
          return;
        }
      }
      deferredCollapse = false;
      setNextEngaged(next);
    };

    const scheduleReconcile = () => {
      cancelAnimationFrame(blurFrame);
      blurFrame = requestAnimationFrame(reconcile);
    };

    const attrObserver = new MutationObserver(scheduleReconcile);
    attrObserver.observe(composer, { subtree: true, attributes: true, attributeFilter: ["aria-expanded"] });

    // Keep settled geometry fresh when pane/window resizes so prop-driven expansions (e.g. reply quote,
    // starter fill, file drop) animate from the exact live capsule footprint.
    let deferredMeasure = false;
    const refreshSettled = () => {
      if (animationsRef.current.length > 0) return;
      settledSnapshotRef.current = measureCapsule(composer);
    };
    const onResize = () => {
      if (isShellResizing() || isKeyboardAnimating()) {
        deferredMeasure = true;
        return;
      }
      refreshSettled();
    };
    const flushDeferred = () => {
      if (isShellResizing() || isKeyboardAnimating()) return;
      if (deferredMeasure) {
        deferredMeasure = false;
        refreshSettled();
      }
      if (deferredCollapse) {
        clearBlurTimer();
        deferredCollapse = false;
        reconcile();
      }
    };
    const stopShellResize = subscribeShellResizing(flushDeferred);
    const stopKeyboardAnim = subscribeKeyboardAnimating((animating) => {
      if (animating) {
        // Keep any already-committed pure-GPU child FLIP alive inside `.dock`'s local coordinate space
        // so tapping the Companion capsule on tablets never snaps mid-bloom when the OS keyboard starts rising.
        return;
      }
      flushDeferred();
    });
    const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
    resizeObserver?.observe(composer);
    refreshSettled();

    composer.addEventListener("focusin", onFocusIn);
    composer.addEventListener("focusout", scheduleReconcile);

    return () => {
      cancelAnimationFrame(blurFrame);
      clearBlurTimer();
      attrObserver.disconnect();
      resizeObserver?.disconnect();
      stopShellResize();
      stopKeyboardAnim();
      composer.removeEventListener("focusin", onFocusIn);
      composer.removeEventListener("focusout", scheduleReconcile);
      pendingSnapshotRef.current = null;
      finishActiveRef.current?.({ aborted: true });
      for (const anim of animationsRef.current) anim.cancel();
      animationsRef.current = [];
      cleanupMorphLayers();
    };
  }, [boxRef, enabled, expandOnFocus]);

  // Run post-commit pure-GPU FLIP choreography whenever `expanded` flips between resting capsule and full composer.
  useLayoutEffect(() => {
    const composer = boxRef.current;
    const prevExpanded = prevExpandedRef.current;
    prevExpandedRef.current = expanded;

    if (!enabled || !composer) {
      pendingSnapshotRef.current = null;
      settledSnapshotRef.current = null;
      return;
    }

    const cleanupMorphLayers = () => {
      delete composer.dataset.morphing;
      for (const el of promotedElsRef.current) {
        el.style.willChange = "";
      }
      promotedElsRef.current = [];
    };

    if (prevExpanded === expanded) {
      if (animationsRef.current.length === 0) {
        settledSnapshotRef.current = measureCapsule(composer);
      }
      return;
    }

    const from = pendingSnapshotRef.current ?? settledSnapshotRef.current;
    pendingSnapshotRef.current = null;

    finishActiveRef.current?.({ aborted: true });
    for (const anim of animationsRef.current) anim.cancel();
    animationsRef.current = [];
    cleanupMorphLayers();

    if (!from || prefersReducedMotion() || (!expanded && isKeyboardAnimating())) {
      settledSnapshotRef.current = measureCapsule(composer);
      return;
    }

    const surface = composer.querySelector<HTMLElement>(".composer-surface");
    if (!surface || typeof surface.animate !== "function") {
      settledSnapshotRef.current = measureCapsule(composer);
      return;
    }

    const to = measureCapsule(composer);
    if (!to) return;

    const widthDelta = Math.abs(from.surface.width - to.surface.width);
    const heightDelta = Math.abs(from.surface.height - to.surface.height);
    if (widthDelta < 1 && heightDelta < 1) {
      settledSnapshotRef.current = to;
      return;
    }

    const zoom = getActiveCssZoom() || 1;
    const duration = expanded ? EXPAND_DURATION_MS : COLLAPSE_DURATION_MS;
    const timing: KeyframeAnimationOptions = { duration, easing: CAPSULE_EASE, fill: "both" };

    // Keep siblings above `.composer` inside `.dock-in` (`.companion-composer-notices`), the floating jump pill,
    // and pinned `.companion-stream-inner` messages gliding in 1:1 physical lockstep with the blooming capsule.
    const dock = composer.closest<HTMLElement>(".dock");
    const stage = composer.closest<HTMLElement>(".companion-talk-stage");
    const {
      scroller,
      scrollInner,
      floatingPills: [jumpPill],
    } = findDockThread(stage);
    const dockAbove: HTMLElement[] = [];
    if (dock && composer.parentElement?.classList.contains("dock-in")) {
      let node = composer.previousElementSibling;
      while (node) {
        if (node instanceof HTMLElement) dockAbove.push(node);
        node = node.previousElementSibling;
      }
    }
    const growthPx = Math.abs(to.surface.height - from.surface.height) / zoom;
    const pinned = Boolean(
      scroller &&
        (scroller.dataset.pin === "latest" ||
          (!scroller.dataset.pin && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 24)),
    );
    const scrollTopBefore = scroller?.scrollTop ?? 0;
    const gap =
      expanded && pinned && scrollInner && scroller
        ? Math.max(0, scroller.clientHeight + growthPx - threadContentHeight(scroller, scrollInner))
        : 0;
    const shift = expanded ? Math.max(0, growthPx - gap) : 0;
    const origDockMarginTop = dock?.style.marginTop ?? "";
    const baseDockMarginTop = dock ? Number.parseFloat(getComputedStyle(dock).marginTop) || 0 : 0;
    if (dock && shift > 0.5) {
      dock.style.marginTop = `${baseDockMarginTop - shift}px`;
    }

    const sx = to.surface.width > 0 ? from.surface.width / to.surface.width : 1;
    // The sent bubble already occupies the vacated editor. Keep the folding
    // rim inside the gap below it instead of stretching across the new text.
    const startHeight = expanded ? from.surface.height : Math.min(from.surface.height, to.surface.height + 6 * zoom);
    const sy = to.surface.height > 0 ? startHeight / to.surface.height : 1;
    const dx = (from.surface.left - to.surface.left) / zoom;
    const dy = (from.surface.top + from.surface.height - startHeight - to.surface.top) / zoom;

    const promoted: HTMLElement[] = [surface];
    composer.dataset.morphing = "true";
    surface.style.willChange = "transform";

    const nextAnims: Animation[] = [];
    // Pure GPU compositor-thread transform (zero main-thread `width`/`height`/`borderRadius` reflow or shadow repaint).
    const surfaceAnim = surface.animate(
      [
        { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})` },
        { transform: "translate3d(0, 0, 0) scale(1, 1)" },
      ],
      timing,
    );
    nextAnims.push(surfaceAnim);

    if (growthPx >= 1) {
      const aboveStartY = expanded ? growthPx : -growthPx;
      for (const sibling of dockAbove) {
        if (typeof sibling.animate !== "function") continue;
        nextAnims.push(
          sibling.animate([{ translate: `0 ${aboveStartY.toFixed(2)}px` }, { translate: "0 0px" }], timing),
        );
      }
      if (jumpPill && typeof jumpPill.animate === "function") {
        const pillStartY = expanded ? growthPx - shift : -growthPx;
        const pillEndY = expanded ? -shift : 0;
        nextAnims.push(
          jumpPill.animate(
            [{ translate: `0 ${pillStartY.toFixed(2)}px` }, { translate: `0 ${pillEndY.toFixed(2)}px` }],
            timing,
          ),
        );
      }
      if (scrollInner && scroller && typeof scrollInner.animate === "function") {
        if (expanded && pinned && shift > 0.5) {
          nextAnims.push(
            scrollInner.animate([{ translate: "0 0px" }, { translate: `0 ${(-shift).toFixed(2)}px` }], timing),
          );
        } else if (!expanded) {
          const drop = Math.max(0, scrollTopBefore - scroller.scrollTop);
          if (drop > 0.5) {
            nextAnims.push(
              scrollInner.animate([{ translate: `0 ${(-drop).toFixed(2)}px` }, { translate: "0 0px" }], timing),
            );
          }
        }
      }
    }

    for (const [el, oldPos] of from.controls) {
      const editor = el.matches(".composer-editor-wrap");
      if (!expanded && editor) continue;
      const nextPos = to.controls.get(el);
      if (!nextPos || typeof el.animate !== "function") continue;
      const cx = (oldPos.left - nextPos.left) / zoom;
      const cy = (oldPos.top - nextPos.top) / zoom;
      if (Math.abs(cx) > 0.75 || Math.abs(cy) > 0.75) {
        el.style.willChange = "transform";
        promoted.push(el);
        const start: Keyframe = { transform: `translate3d(${cx}px, ${cy}px, 0)` };
        const end: Keyframe = { transform: "translate3d(0, 0, 0)" };
        if (editor) {
          // A multiline paste lays out all lines before the rim expands. Reveal
          // only the space the toolbar has already vacated, without scaling type.
          const right = Math.max(0, nextPos.width - oldPos.width) / zoom;
          const bottom = Math.max(0, nextPos.height - oldPos.height) / zoom;
          start.clipPath = `inset(0 ${right}px ${bottom}px 0)`;
          end.clipPath = "inset(0 0px 0px 0)";
        }
        nextAnims.push(el.animate([start, end], timing));
      }
    }

    if (expanded) {
      for (const el of to.shown) {
        if (from.shown.has(el) || typeof (el as HTMLElement).animate !== "function") continue;
        const htmlEl = el as HTMLElement;
        htmlEl.style.willChange = "transform, opacity";
        promoted.push(htmlEl);
        nextAnims.push(
          htmlEl.animate(
            [
              { opacity: 0, transform: "translate3d(0, 4px, 0) scale(0.97)" },
              { opacity: 0, transform: "translate3d(0, 4px, 0) scale(0.97)", offset: 0.2 },
              { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
            ],
            { duration: duration + 15, easing: CAPSULE_EASE },
          ),
        );
      }
    }

    bumpComposerMorphCount(1);
    let morphCountReleased = false;
    const releaseMorphCount = () => {
      if (morphCountReleased) return;
      morphCountReleased = true;
      bumpComposerMorphCount(-1);
    };
    let stopWaiting: (() => void) | undefined;

    promotedElsRef.current = promoted;
    animationsRef.current = nextAnims;
    const clearFinished = (opts?: MorphFinishOptions) => {
      if (animationsRef.current !== nextAnims) return;
      finishActiveRef.current = null;
      stopWaiting?.();
      animationsRef.current = [];
      for (const anim of nextAnims) anim.cancel();
      if (dock && shift > 0.5) dock.style.marginTop = origDockMarginTop;
      cleanupMorphLayers();
      if (
        !opts?.aborted &&
        expanded &&
        shift > 0.5 &&
        pinned &&
        scroller &&
        scroller.dataset.pin !== "reading" &&
        composer.isConnected &&
        !opts?.skipScrollScrollers?.has(scroller)
      ) {
        scroller.dataset.kbScrollWriteAt = String(Date.now());
        if (scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > 1)
          scroller.scrollTop = scroller.scrollHeight;
      }
      releaseMorphCount();
      if (!opts?.aborted) settledSnapshotRef.current = measureCapsule(composer);
    };
    finishActiveRef.current = clearFinished;
    surfaceAnim.onfinish = () => {
      if (animationsRef.current !== nextAnims) return;
      if (shift > 0.5 && isKeyboardAnimating()) {
        const unregister = registerPendingMorphFinish(clearFinished);
        const stopSub = subscribeKeyboardAnimating((moving) => {
          if (!moving) clearFinished();
        });
        stopWaiting = () => {
          unregister();
          stopSub();
        };
      } else {
        clearFinished();
      }
    };
    surfaceAnim.oncancel = () => clearFinished({ aborted: true });
  }, [boxRef, enabled, expanded]);

  const interruptMotion = useCallback(() => finishActiveRef.current?.({ aborted: true }), []);
  return { expanded, interruptMotion };
}
