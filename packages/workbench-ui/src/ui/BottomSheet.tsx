// Unified GPU-composited interactive bottom sheet (`transform: translateY(...)` only; never animates `height`).
// Supports multi-detent (`peek` / `half` / `full`) and content-fit (`autoHeight`) modes,
// drag from `.rsheet-grab`, `.rsheet-head`, and seamless scroll-top handoff from `.rsheet-body`,
// logarithmic rubber-band overscroll, live scrim scrubbing, EMA velocity fling snapping,
// and strict `pointercancel` reset safety.
import {
  type CSSProperties,
  type ReactNode,
  type PointerEvent as RPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useOptionalT } from "../i18n.tsx";
import { getKeyboardState, isEditableElement, subscribeKeyboard } from "../shell/keyboard.ts";
import { isKeyboardAnimating, subscribeKeyboardAnimating } from "../shell/keyboard-anim-state.ts";
import { isTouchDragging } from "../shell/touch-drag.ts";
import { prefersReducedMotion } from "../workbench/use-smooth-stream.ts";
import { releaseTiming, releaseVelocity } from "./gesture-motion.ts";
import { watchSingleTouch } from "./single-touch.ts";
import { usePresence } from "./use-presence.ts";

export type SheetDetent = "peek" | "half" | "full";
type SheetHapticCue = "selection" | "light";
type SheetLayer = "sheet" | "modal" | "popover";

export interface BottomSheetProps {
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  cls?: string;
  layer?: SheetLayer;
  detents?: readonly SheetDetent[];
  initialDetent?: SheetDetent;
  detent?: SheetDetent;
  onDetentChange?: (detent: SheetDetent) => void;
  header?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  closeOnScrim?: boolean;
  closeOnEscape?: boolean;
  showGrabber?: boolean;
  autoHeight?: boolean;
  onHaptic?: (cue: SheetHapticCue) => void;
  closeLabel?: string;
  grabberLabel?: string;
  role?: "dialog" | "menu" | "region";
  keepMounted?: boolean;
}

const DETENT_ORDER: readonly SheetDetent[] = ["peek", "half", "full"];

/**
 * Resting downward translation as a fraction of the 92dvh sheet container height.
 * `full` shows 100% of the 92dvh sheet (0% translateY),
 * `half` shows ~64dvh (30% translateY),
 * `peek` shows ~33dvh (64% translateY).
 */
const DETENT_OFFSET_FRACTION: Record<SheetDetent, number> = {
  full: 0,
  half: 0.3,
  peek: 0.64,
};

const DEFAULT_DETENTS: readonly SheetDetent[] = ["half", "full"];

/** Logarithmic rubber-band resistance for overscroll past the top detent. */
export function rubberBandOffset(overshootPx: number): number {
  if (overshootPx <= 0) return 0;
  return Math.log1p(overshootPx / 24) * 18;
}

function normalizeDetents(detents?: readonly SheetDetent[]): SheetDetent[] {
  const source = detents && detents.length > 0 ? detents : DEFAULT_DETENTS;
  const set = new Set<SheetDetent>(source);
  const ordered = DETENT_ORDER.filter((d) => set.has(d));
  return ordered.length > 0 ? ordered : ["half", "full"];
}

function eventTimestamp(e: RPointerEvent): number {
  return e.timeStamp && e.timeStamp > 0 ? e.timeStamp : performance.now();
}

function toElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function hasScrolledInnerContainer(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node = toElement(target);
  while (node && node !== boundary) {
    if (node.scrollTop > 0) return true;
    node = node.parentElement;
  }
  return boundary.scrollTop > 0;
}

function detentTransform(percent: number): string {
  return `translateY(var(--rsheet-y, ${percent}%))`;
}

function sheetPosition(basePercent: number, delta: number, height: number, lowestFraction: number) {
  const px = Math.round(delta * 10) / 10;
  const below = (basePercent / 100 - lowestFraction) * height + delta;
  const progress = below / Math.max(1, height * (1 - lowestFraction));
  return {
    transform: basePercent ? `translateY(calc(${basePercent}% + ${px}px))` : `translateY(${px}px)`,
    opacity: String(1 - Math.min(1, Math.max(0, progress))),
  };
}

interface DragState {
  pointerId: number;
  height: number;
  zoom: number;
  source: "grab" | "head" | "body";
  startX: number;
  startY: number;
  lastY: number;
  lastTime: number;
  velocity: number;
  engaged: boolean;
  moved: boolean;
  startedOnPill: boolean;
  offsetY: number;
}

export function BottomSheet({
  open,
  onClose,
  ariaLabel,
  cls,
  layer = "sheet",
  detents,
  initialDetent,
  detent: controlledDetent,
  onDetentChange,
  header,
  footer,
  children,
  closeOnScrim = true,
  closeOnEscape = true,
  showGrabber = true,
  autoHeight = false,
  onHaptic,
  closeLabel = "Close",
  grabberLabel,
  role = "dialog",
  keepMounted = false,
}: BottomSheetProps) {
  const sortedDetents = useMemo(() => normalizeDetents(detents), [detents]);
  const defaultDetent = useMemo<SheetDetent>(() => {
    if (initialDetent && sortedDetents.includes(initialDetent)) return initialDetent;
    if (sortedDetents.includes("half")) return "half";
    return sortedDetents[0] ?? "half";
  }, [initialDetent, sortedDetents]);

  const [uncontrolledDetent, setUncontrolledDetent] = useState<SheetDetent>(defaultDetent);
  const activeDetent: SheetDetent =
    controlledDetent && sortedDetents.includes(controlledDetent)
      ? controlledDetent
      : sortedDetents.includes(uncontrolledDetent)
        ? uncontrolledDetent
        : defaultDetent;

  const draggingRef = useRef(false);
  const dragRafRef = useRef<number | null>(null);
  const [measuredHeight, setMeasuredHeight] = useState(0);

  const scrimRef = useRef<HTMLButtonElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const contacts = useRef<AbortController | undefined>(undefined);
  const activeAnimsRef = useRef<Animation[]>([]);

  const cancelSheetAnims = useCallback(() => {
    for (const anim of activeAnimsRef.current) {
      try {
        anim.cancel();
      } catch {
        // Animation already finished/cancelled
      }
    }
    activeAnimsRef.current = [];
    if (sheetRef.current) delete sheetRef.current.dataset.sheetAnimating;
    if (scrimRef.current) scrimRef.current.style.removeProperty("transition");
  }, []);

  useEffect(
    () => () => {
      contacts.current?.abort();
      if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
      cancelSheetAnims();
    },
    [cancelSheetAnims],
  );
  const justDraggedRef = useRef(false);
  const prevOpenRef = useRef(open);

  const setDraggingAttr = useCallback((active: boolean) => {
    if (draggingRef.current === active) return;
    draggingRef.current = active;
    if (sheetRef.current) {
      if (active) sheetRef.current.dataset.dragging = "true";
      else delete sheetRef.current.dataset.dragging;
    }
    if (scrimRef.current) {
      if (active) scrimRef.current.dataset.dragging = "true";
      else delete scrimRef.current.dataset.dragging;
    }
  }, []);

  const baseFraction = autoHeight ? 0 : DETENT_OFFSET_FRACTION[activeDetent];
  const basePercent = Math.round(baseFraction * 100);
  const restingTransform = open
    ? detentTransform(basePercent)
    : "translateY(calc(100% + var(--sheet-float, 0px) + 32px))";
  const restingTransformRef = useRef(restingTransform);
  restingTransformRef.current = restingTransform;

  // Sync resting transform imperatively without clobbering active drag or GPU keyboard glides on React re-renders.
  useLayoutEffect(() => {
    const el = sheetRef.current;
    if (!el || draggingRef.current || el.dataset.kbGlide === "true") return;
    if (activeAnimsRef.current.length && el.style.transform !== restingTransform) {
      // A button or external navigation can interrupt a velocity-driven snap.
      const scrim = scrimRef.current;
      const liveTransform = getComputedStyle(el).transform;
      const liveOpacity = scrim && getComputedStyle(scrim).opacity;
      el.style.transform = liveTransform;
      if (scrim && liveOpacity) scrim.style.opacity = liveOpacity;
      void el.offsetHeight;
      cancelSheetAnims();
      scrim?.style.removeProperty("opacity");
    }
    el.style.transform = restingTransform;
  }, [restingTransform, cancelSheetAnims]);

  useEffect(
    () =>
      subscribeKeyboardAnimating((animating) => {
        if (animating || draggingRef.current) return;
        const el = sheetRef.current;
        if (el && el.dataset.kbGlide !== "true") {
          el.style.transform = restingTransformRef.current;
        }
      }),
    [],
  );

  // CSS owns both directions, including a reversal in mid-flight. Pausing glass
  // must never disable the transition that is keeping the closing sheet visible.
  useLayoutEffect(() => {
    const el = sheetRef.current;
    if (!el) return;
    const trackSlide = (event: TransitionEvent) => {
      if (event.target !== el || event.propertyName !== "transform") return;
      if (event.type === "transitionrun") el.dataset.sliding = "true";
      else delete el.dataset.sliding;
    };
    el.addEventListener("transitionrun", trackSlide);
    el.addEventListener("transitionend", trackSlide);
    el.addEventListener("transitioncancel", trackSlide);
    return () => {
      el.removeEventListener("transitionrun", trackSlide);
      el.removeEventListener("transitionend", trackSlide);
      el.removeEventListener("transitioncancel", trackSlide);
      delete el.dataset.sliding;
    };
  }, []);

  const animateSnap = useCallback(
    (
      fromTransform: string,
      toTransform: string,
      opts: { fromScrimOpacity?: string | undefined; distPx: number; vy: number; closing: boolean },
    ) => {
      const el = sheetRef.current;
      const scrim = scrimRef.current;
      if (!el || el.offsetHeight <= 0 || typeof el.animate !== "function" || prefersReducedMotion()) return;
      if (Math.abs(opts.distPx) <= 1) return;
      cancelSheetAnims();
      const style = getComputedStyle(el);
      const { duration, easing } = releaseTiming(style, opts.distPx, el.offsetHeight, opts.vy, opts.closing);
      el.dataset.sheetAnimating = "true";
      const anim = el.animate([{ transform: fromTransform }, { transform: toTransform }], { duration, easing });
      const anims: Animation[] = [anim];
      if (scrim && typeof scrim.animate === "function") {
        const startOp =
          opts.fromScrimOpacity !== undefined && opts.fromScrimOpacity !== ""
            ? Number.parseFloat(opts.fromScrimOpacity)
            : 1;
        const endOp = opts.closing ? 0 : 1;
        if (Number.isFinite(startOp) && Math.abs(startOp - endOp) > 0.01) {
          scrim.style.transition = "none";
          anims.push(
            scrim.animate([{ opacity: startOp }, { opacity: endOp }], {
              duration,
              easing,
            }),
          );
        }
      }
      for (const animation of anims) void animation.finished?.catch(() => {});
      activeAnimsRef.current = anims;
      const done = () => {
        if (activeAnimsRef.current !== anims) return;
        activeAnimsRef.current = [];
        delete el.dataset.sheetAnimating;
        scrim?.style.removeProperty("transition");
      };
      anim.onfinish = done;
      anim.oncancel = done;
    },
    [cancelSheetAnims],
  );

  const resetDrag = useCallback(
    (
      targetTransform?: string,
      snapOpts?: {
        fromTransform: string;
        fromScrimOpacity?: string | undefined;
        distPx: number;
        vy: number;
        closing: boolean;
      },
    ) => {
      contacts.current?.abort();
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      dragRef.current = null;
      const nextTransform = targetTransform ?? restingTransform;
      if (sheetRef.current) sheetRef.current.style.transform = nextTransform;
      if (scrimRef.current) scrimRef.current.style.removeProperty("opacity");
      setDraggingAttr(false);
      if (snapOpts) {
        animateSnap(snapOpts.fromTransform, nextTransform, snapOpts);
      }
    },
    [restingTransform, setDraggingAttr, animateSnap],
  );

  const setDetent = useCallback(
    (next: SheetDetent, emitHaptic = true) => {
      if (controlledDetent === undefined) {
        setUncontrolledDetent(next);
      }
      if (next !== activeDetent) {
        onDetentChange?.(next);
        if (emitHaptic) onHaptic?.("light");
      }
    },
    [controlledDetent, activeDetent, onDetentChange, onHaptic],
  );

  // Reset drag state and initial uncontrolled detent when reopening or closing.
  useEffect(() => {
    if (open !== prevOpenRef.current) {
      prevOpenRef.current = open;
      resetDrag();
      if (open && controlledDetent === undefined) {
        setUncontrolledDetent(defaultDetent);
      }
    }
  }, [open, controlledDetent, defaultDetent, resetDrag]);

  // A rotation changes the detent geometry. End any old drag or snap
  // without treating a size change as a finger release or an IME frame.
  useEffect(() => {
    if (!open) return;
    let width = window.innerWidth;
    const onResize = () => {
      if (width === window.innerWidth) return;
      width = window.innerWidth;
      if (!dragRef.current && !activeAnimsRef.current.length) return;
      cancelSheetAnims();
      resetDrag();
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open, cancelSheetAnims, resetDrag]);

  // Escape key closes open sheet unless an inner control already handled it.
  useEffect(() => {
    if (!open || !closeOnEscape) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, closeOnEscape, onClose]);

  // Track rendered multi-detent height so `--rsheet-hidden-y` publishes the exact occluded bottom px
  // and `.rsheet-body` always lets users scroll the very last item cleanly into view at any detent.
  // Pause ResizeObserver updates while GPU keyboard motion is active so React never overwrites
  // `.rsheet`'s live compositor transform mid-glide.
  useEffect(() => {
    if (!open || autoHeight) {
      setMeasuredHeight(0);
      return;
    }
    const el = sheetRef.current;
    if (!el) return;
    let pendingSync = false;
    const sync = () => {
      if (isKeyboardAnimating()) {
        pendingSync = true;
        return;
      }
      pendingSync = false;
      const h = Math.round(el.offsetHeight);
      if (h > 0) setMeasuredHeight((prev) => (prev === h ? prev : h));
    };
    sync();
    const stopKb = subscribeKeyboardAnimating((animating) => {
      if (!animating && pendingSync) sync();
    });
    if (typeof ResizeObserver === "undefined") return () => stopKb();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => {
      stopKb();
      ro.disconnect();
    };
  }, [open, autoHeight]);

  // Auto-promote a multi-detent sheet (`peek` / `half`) to `full` whenever an editable input inside
  // the sheet receives focus OR the soft keyboard opens while the sheet is visible, so the bottom
  // portion (e.g. Changes commit dock or filtered rows) is never pushed behind the rising keyboard.
  useEffect(() => {
    if (!open || autoHeight || activeDetent === "full" || !sortedDetents.includes("full")) return;
    const el = sheetRef.current;
    if (!el) return;
    const promote = () => setDetent("full", false);
    const curKb = getKeyboardState();
    if (curKb.open || curKb.inset > 0) {
      promote();
      return;
    }
    const onFocusIn = (ev: FocusEvent) => {
      if (isEditableElement(ev.target as Element | null)) {
        promote();
      }
    };
    const stopKb = subscribeKeyboard((kb) => {
      if (kb.open || kb.inset > 0 || (kb.phase === "opening" && (kb.targetHeight ?? 0) > 0)) {
        promote();
      }
    });
    el.addEventListener("focusin", onFocusIn);
    return () => {
      stopKb();
      el.removeEventListener("focusin", onFocusIn);
    };
  }, [open, autoHeight, activeDetent, sortedDetents, setDetent]);

  const measureSheetHeight = useCallback((): number => {
    const el = sheetRef.current;
    if (el && el.offsetHeight > 0) return el.offsetHeight;
    const vh = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 844;
    return autoHeight ? Math.min(Math.round(vh * 0.82), 420) : Math.round(vh * 0.92);
  }, [autoHeight]);

  const topDetent = sortedDetents[sortedDetents.length - 1] ?? "full";
  const lowestDetent = sortedDetents[0] ?? "half";
  const lowestFraction = autoHeight ? 0 : DETENT_OFFSET_FRACTION[lowestDetent];

  const computeEffectiveDragY = useCallback(
    (rawDy: number, sheetH: number): number => {
      const basePx = autoHeight ? 0 : DETENT_OFFSET_FRACTION[activeDetent] * sheetH;
      const topPx = autoHeight ? 0 : DETENT_OFFSET_FRACTION[topDetent] * sheetH;
      const rawTargetPx = basePx + rawDy;
      if (rawTargetPx < topPx) {
        const damped = rubberBandOffset(topPx - rawTargetPx);
        return topPx - damped - basePx;
      }
      const maxDownPx = sheetH + 48;
      if (rawTargetPx > maxDownPx) {
        return maxDownPx - basePx;
      }
      return rawDy;
    },
    [autoHeight, activeDetent, topDetent],
  );

  const cycleOrClose = useCallback(() => {
    if (autoHeight || sortedDetents.length <= 1) {
      onHaptic?.("light");
      onClose();
      return;
    }
    const idx = sortedDetents.indexOf(activeDetent);
    const next = sortedDetents[(idx + 1) % sortedDetents.length] ?? sortedDetents[0] ?? "half";
    setDetent(next, true);
  }, [autoHeight, sortedDetents, activeDetent, setDetent, onHaptic, onClose]);

  const beginDrag = useCallback(
    (e: RPointerEvent<HTMLElement>, source: "grab" | "head" | "body") => {
      if (!open) return;
      if (dragRef.current || (e.pointerType === "touch" && e.isPrimary === false)) {
        resetDrag();
        return;
      }
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (isTouchDragging()) return;
      const target = toElement(e.target);
      if (source === "head" && target?.closest("button, a, input, textarea, select, [role='tab']")) {
        return;
      }
      if (source === "body") {
        if (
          target?.closest(
            'input, textarea, select, [contenteditable], [data-gesture-lock], [data-drag-armed="true"], .ptr-root, .swipe-row, .xterm',
          )
        )
          return;
        const bodyEl = bodyRef.current;
        if (!bodyEl || hasScrolledInnerContainer(e.target, bodyEl)) return;
      }
      if (e.pointerType === "touch" || source === "body") {
        const guard = watchSingleTouch(resetDrag);
        contacts.current = guard;
        if (source === "body") {
          const body: HTMLElement = e.currentTarget;
          const { signal } = guard;
          const cancelIfUnengaged = () => {
            if (dragRef.current && !dragRef.current.engaged) resetDrag();
          };
          // Yield immediately the moment any inner container or the body itself starts scrolling.
          body.addEventListener("scroll", cancelIfUnengaged, { capture: true, passive: true, signal });
          // Clean up if an unengaged pointer (which holds no pointer capture) finishes outside `.rsheet-body`.
          const finishUnengaged = (ev: PointerEvent) => {
            const drag = dragRef.current;
            if (drag && !drag.engaged && drag.pointerId === ev.pointerId) resetDrag();
          };
          window.addEventListener("pointerup", finishUnengaged, { passive: true, signal });
          window.addEventListener("pointercancel", finishUnengaged, { passive: true, signal });
          // Keep a downward body handoff alive when Chromium would otherwise cancel
          // its pointer stream. Horizontal gestures and normal scrolling stay native.
          if (e.pointerType === "touch") {
            window.addEventListener(
              "touchend",
              (event) => {
                if (event.touches.length === 0) cancelIfUnengaged();
              },
              { passive: true, signal },
            );
            window.addEventListener("touchcancel", cancelIfUnengaged, { passive: true, signal });
            body.addEventListener(
              "touchmove",
              (event) => {
                const point = event.touches[0];
                const drag = dragRef.current;
                if (!drag || !point || event.touches.length !== 1) return;
                if (!drag.engaged) {
                  if (
                    !event.cancelable ||
                    isTouchDragging() ||
                    toElement(event.target)?.closest('[data-drag-armed="true"]') ||
                    hasScrolledInnerContainer(event.target, body)
                  ) {
                    resetDrag();
                    return;
                  }
                  const dx = point.clientX - drag.startX;
                  const dy = point.clientY - drag.startY;
                  if (dy < -6 || (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy))) {
                    resetDrag();
                    return;
                  }
                  if (dy > 8 && dy > Math.abs(dx) * 1.2) {
                    event.preventDefault();
                  }
                  return;
                }
                if (event.cancelable) {
                  event.preventDefault();
                }
              },
              { passive: false, signal },
            );
          }
        }
      }
      const engaged = source !== "body";
      if (engaged) {
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic events in tests may not support pointer capture
        }
      }
      const now = eventTimestamp(e);
      const height = measureSheetHeight();
      const zoom = (sheetRef.current?.getBoundingClientRect().height || height) / height;
      dragRef.current = {
        pointerId: e.pointerId,
        source,
        height,
        zoom,
        startX: e.clientX,
        startY: e.clientY,
        lastY: e.clientY,
        lastTime: now,
        velocity: 0,
        engaged,
        moved: false,
        offsetY: 0,
        startedOnPill: source === "grab" && Boolean(target?.closest(".rsheet-grab-pill")),
      };
    },
    [open, resetDrag, measureSheetHeight],
  );

  // Claim the rendered position only after axis lock. A tap or native scroll
  // during entry should leave the running animation alone.
  const takeDrag = useCallback(
    (d: DragState) => {
      const el = sheetRef.current;
      if (el && el.getAnimations?.().length && typeof DOMMatrixReadOnly !== "undefined") {
        const transform = getComputedStyle(el).transform;
        if (transform !== "none") {
          d.offsetY = new DOMMatrixReadOnly(transform).m42 - baseFraction * d.height;
          el.style.transform = transform;
        }
      }
      cancelSheetAnims();
      setDraggingAttr(true);
    },
    [baseFraction, cancelSheetAnims, setDraggingAttr],
  );

  const onDragMove = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      const d = dragRef.current;
      if (!d || d.pointerId !== e.pointerId) return;

      if (!d.engaged) {
        // Pending scroll-top handoff from `.rsheet-body`
        const bodyEl = bodyRef.current;
        if (
          !bodyEl ||
          isTouchDragging() ||
          toElement(e.target)?.closest('[data-drag-armed="true"]') ||
          hasScrolledInnerContainer(e.target, bodyEl)
        ) {
          resetDrag();
          return;
        }
        const dx = e.clientX - d.startX;
        const dy = e.clientY - d.startY;
        if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
          resetDrag();
          return;
        }
        if (dy < -6) {
          // User is scrolling body content upward; yield to native scrolling.
          resetDrag();
          return;
        }
        if (dy > 8 && dy > Math.abs(dx) * 1.2) {
          d.engaged = true;
          d.moved = true;
          d.startY = e.clientY;
          d.lastY = e.clientY;
          d.lastTime = eventTimestamp(e);
          d.velocity = 0;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // Synthetic events in tests may not support pointer capture
          }
          takeDrag(d);
        }
        return;
      }

      const now = eventTimestamp(e);
      const dt = Math.max(1, now - d.lastTime);
      const instantV = (e.clientY - d.lastY) / dt;
      // Weight by elapsed time so 60 Hz and 120 Hz drags retain the same amount of momentum.
      const weight = d.moved && d.velocity * instantV > 0 ? 1 - Math.exp(-dt / 18) : 1;
      d.velocity += (instantV - d.velocity) * weight;
      d.lastY = e.clientY;
      d.lastTime = now;

      const rawDy = (e.clientY - d.startY) / d.zoom;
      if (!d.moved && Math.abs(rawDy) > 6) {
        d.moved = true;
        takeDrag(d);
      }
      if (!d.moved) return;
      const dragY = computeEffectiveDragY(rawDy + d.offsetY, d.height);
      const position = sheetPosition(basePercent, dragY, d.height, lowestFraction);
      const applyFrame = () => {
        dragRafRef.current = null;
        if (dragRef.current !== d) return;
        if (sheetRef.current) sheetRef.current.style.transform = position.transform;
        if (scrimRef.current) scrimRef.current.style.opacity = position.opacity;
      };
      if (typeof requestAnimationFrame === "function") {
        if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = requestAnimationFrame(applyFrame);
      } else {
        applyFrame();
      }
    },
    [computeEffectiveDragY, resetDrag, takeDrag, basePercent, lowestFraction],
  );

  const onDragEnd = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      const d = dragRef.current;
      if (!d || d.pointerId !== e.pointerId) return;
      if (!d.engaged) {
        resetDrag();
        return;
      }

      const rawDy = (e.clientY - d.startY) / d.zoom;
      const effectiveDy = computeEffectiveDragY(rawDy + d.offsetY, d.height);
      const vy = releaseVelocity(d.velocity / d.zoom, eventTimestamp(e) - d.lastTime);
      const moved = d.moved;

      if (moved) {
        justDraggedRef.current = true;
        setTimeout(() => {
          justDraggedRef.current = false;
        }, 60);
      }

      if (!moved) {
        resetDrag();
        if (d.source === "grab" && !d.startedOnPill) {
          cycleOrClose();
        }
        return;
      }

      const closedTransform = "translateY(calc(100% + var(--sheet-float, 0px) + 32px))";

      const sheetH = d.height;
      const basePx = autoHeight ? 0 : DETENT_OFFSET_FRACTION[activeDetent] * sheetH;
      const lowestPx = lowestFraction * sheetH;
      const finalPx = basePx + effectiveDy;
      // The final pointer sample may arrive before the pending paint.
      const { transform: liveTransform, opacity: liveScrimOpacity } = sheetPosition(
        basePercent,
        effectiveDy,
        sheetH,
        lowestFraction,
      );

      const snapBack = () => {
        resetDrag(undefined, {
          fromTransform: liveTransform,
          fromScrimOpacity: liveScrimOpacity,
          distPx: -effectiveDy,
          vy,
          closing: false,
        });
      };

      const commitClose = () => {
        const el = sheetRef.current;
        const inPopHost = Boolean(el?.closest(".pop-rsheet-host"));
        if (inPopHost && el) {
          // Hand exact finger release transform, scrim opacity & velocity to OverlayProvider's detached exit clone.
          contacts.current?.abort();
          if (dragRafRef.current !== null) {
            cancelAnimationFrame(dragRafRef.current);
            dragRafRef.current = null;
          }
          dragRef.current = null;
          el.style.transform = liveTransform;
          if (scrimRef.current) scrimRef.current.style.opacity = liveScrimOpacity;
          el.dataset.exitVy = String(Math.round(vy * 1000) / 1000);
          setDraggingAttr(false);
          onHaptic?.("light");
          onClose();
          return;
        }
        resetDrag(closedTransform, {
          fromTransform: liveTransform,
          fromScrimOpacity: liveScrimOpacity,
          distPx: Math.max(24, sheetH + 32 - finalPx),
          vy,
          closing: true,
        });
        onHaptic?.("light");
        onClose();
      };
      const commitDetent = (next: SheetDetent) => {
        const targetPx = DETENT_OFFSET_FRACTION[next] * sheetH;
        resetDrag(detentTransform(Math.round(DETENT_OFFSET_FRACTION[next] * 100)), {
          fromTransform: liveTransform,
          fromScrimOpacity: liveScrimOpacity,
          distPx: targetPx - finalPx,
          vy,
          closing: false,
        });
        setDetent(next, true);
      };

      const activeIdx = sortedDetents.indexOf(activeDetent);
      const dismissDistance = autoHeight
        ? Math.min(100, Math.round(sheetH * 0.28))
        : Math.min(110, Math.round((sheetH - lowestPx) * 0.34));

      // A fling from a higher stop should usually land at the next stop.
      // Dismiss only after passing the low stop or deliberately pulling it down.
      const pastBottom = finalPx - lowestPx;
      const flingDown = vy > 0.55 && rawDy > 24;
      if (
        vy >= 0 &&
        rawDy > 0 &&
        (pastBottom > dismissDistance || (flingDown && (activeIdx === 0 || (vy > 1.5 && pastBottom > 0))))
      ) {
        commitClose();
        return;
      }
      if (autoHeight || sortedDetents.length === 1) {
        snapBack();
        return;
      }

      // Project a short coast, then choose the nearest allowed stop. A new grab
      // during a snap starts at the live offset, not the previous target.
      // Cap the projection below half a detent gap: a quick flick cannot
      // jump over the stop already under the finger.
      const coast = Math.min(sheetH * 0.12, Math.abs(vy) * 90);
      const projected = finalPx + Math.sign(vy) * coast;
      const upward = (vy < -0.45 && rawDy < -18) || (vy <= 0 && effectiveDy < -56);
      const downward = flingDown || (vy >= 0 && effectiveDy > 64);
      const candidates = sortedDetents.filter((_, index) =>
        upward ? index > activeIdx : downward ? index < activeIdx : true,
      );
      const distance = (stop: SheetDetent) => Math.abs(DETENT_OFFSET_FRACTION[stop] * sheetH - projected);
      const next = candidates.reduce<SheetDetent | undefined>(
        (best, stop) => (!best || distance(stop) < distance(best) ? stop : best),
        undefined,
      );
      if (next && next !== activeDetent) commitDetent(next);
      else snapBack();
    },
    [
      computeEffectiveDragY,
      cycleOrClose,
      resetDrag,
      setDraggingAttr,
      autoHeight,
      activeDetent,
      basePercent,
      lowestFraction,
      sortedDetents,
      onHaptic,
      onClose,
      setDetent,
    ],
  );

  // Strict pointercancel reset: NEVER closes, snaps, or fires haptics!
  const onDragCancel = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      const d = dragRef.current;
      if (!d || d.pointerId !== e.pointerId) return;
      if (!d.engaged || !d.moved) {
        resetDrag();
        return;
      }
      const fromTransform = sheetRef.current?.style.transform || restingTransform;
      const fromScrimOpacity = scrimRef.current?.style.opacity;
      const rawDy = (d.lastY - d.startY) / d.zoom;
      const effectiveDy = computeEffectiveDragY(rawDy + d.offsetY, d.height);
      resetDrag(undefined, {
        fromTransform,
        fromScrimOpacity,
        distPx: Math.abs(effectiveDy),
        vy: 0,
        closing: false,
      });
    },
    [computeEffectiveDragY, resetDrag, restingTransform],
  );

  // Compute live GPU-composited hidden bottom offset (transform is synced imperatively via useLayoutEffect
  // so React re-renders never clobber active drag or GPU keyboard glides).
  const isMultiDetent = !autoHeight && (sortedDetents.length > 1 || baseFraction > 0);
  const hiddenY =
    baseFraction === 0
      ? "0px"
      : measuredHeight > 0
        ? `${Math.round(measuredHeight * baseFraction)}px`
        : `calc(var(--rsheet-h, min(calc(var(--vp-h) * 0.9), calc(var(--vp-h) - var(--sat-eff) - var(--sheet-float, 0px) * 2 - 12px))) * ${baseFraction})`;
  const sheetStyle: CSSProperties & { "--rsheet-hidden-y": string } = {
    "--rsheet-hidden-y": hiddenY,
  };

  const optT = useOptionalT();
  const singleMode = autoHeight || sortedDetents.length <= 1;
  const resolvedGrabberLabel =
    grabberLabel ??
    (singleMode ? (optT ? optT("sheet.close") : "Close sheet") : optT ? optT("sheet.resize") : "Resize sheet");

  const bodyPresence = usePresence(open, 240);

  const sheetContent = (
    <>
      {showGrabber ? (
        <div
          className="rsheet-grab"
          onPointerDown={(e) => beginDrag(e, "grab")}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onPointerCancel={onDragCancel}
        >
          <button
            type="button"
            className="rsheet-grab-pill"
            aria-label={resolvedGrabberLabel}
            onClick={(e) => {
              e.stopPropagation();
              if (justDraggedRef.current) return;
              cycleOrClose();
            }}
          />
        </div>
      ) : null}
      {header !== undefined && header !== null ? (
        <div
          className="rsheet-head"
          onPointerDown={(e) => beginDrag(e, "head")}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onPointerCancel={onDragCancel}
        >
          {header}
        </div>
      ) : null}
      <div
        ref={bodyRef}
        className="rsheet-body"
        onPointerDown={(e) => beginDrag(e, "body")}
        onPointerMove={onDragMove}
        onPointerUp={onDragEnd}
        onPointerCancel={onDragCancel}
      >
        {open || keepMounted || bodyPresence.mounted ? children : null}
      </div>
      {footer !== undefined && footer !== null && (open || keepMounted || bodyPresence.mounted) ? (
        <div className="rsheet-foot">{footer}</div>
      ) : null}
    </>
  );

  const sharedSheetProps = {
    ref: sheetRef,
    className: `rsheet${open ? " is-on" : ""}${autoHeight ? " is-auto" : ""}${isMultiDetent ? " is-multi-detent" : ""}${cls ? ` ${cls}` : ""}`,
    "aria-label": ariaLabel,
    "aria-hidden": !open || undefined,
    inert: !open ? true : undefined,
    "data-layer": layer,
    "data-open": open ? "true" : "false",
    "data-detent": autoHeight ? "auto" : activeDetent,
    "data-auto-height": autoHeight ? "true" : undefined,
    style: sheetStyle,
  };

  return (
    <>
      <button
        type="button"
        className={`rsheet-scrim${open ? " is-on" : ""}`}
        data-layer={layer}
        data-open={open ? "true" : "false"}
        aria-label={closeLabel}
        aria-hidden={!open || undefined}
        tabIndex={-1}
        ref={scrimRef}
        onClick={() => {
          if (open && closeOnScrim) onClose();
        }}
      />
      {role === "dialog" ? (
        <div {...sharedSheetProps} role="dialog" aria-modal={open ? true : undefined}>
          {sheetContent}
        </div>
      ) : (
        <div {...sharedSheetProps} role={role}>
          {sheetContent}
        </div>
      )}
    </>
  );
}
