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
  const closeBlurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelSheetAnims = useCallback(() => {
    for (const anim of activeAnimsRef.current) {
      try {
        anim.cancel();
      } catch {
        // Animation already finished/cancelled
      }
    }
    activeAnimsRef.current = [];
    if (closeBlurTimerRef.current !== null) {
      clearTimeout(closeBlurTimerRef.current);
      closeBlurTimerRef.current = null;
    }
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
  const wasOpenAnimRef = useRef(false);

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
    ? `translateY(${basePercent}%)`
    : "translateY(calc(100% + var(--sheet-float, 0px) + 32px))";
  const restingTransformRef = useRef(restingTransform);
  restingTransformRef.current = restingTransform;

  // Sync resting transform imperatively without clobbering active drag or GPU keyboard glides on React re-renders.
  useLayoutEffect(() => {
    const el = sheetRef.current;
    if (!el || draggingRef.current || el.dataset.kbGlide === "true") return;
    el.style.transform = restingTransform;
  }, [restingTransform]);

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

  // Smooth GPU entry animation on mount-open (mobile Popover sheets) and open transitions,
  // pausing backdrop-filter via `data-sheet-animating="true"` so the rise stays locked at 60/120fps.
  useLayoutEffect(() => {
    const wasOpen = wasOpenAnimRef.current;
    wasOpenAnimRef.current = open;
    const el = sheetRef.current;
    const scrim = scrimRef.current;
    if (!el) return;

    if (open && !wasOpen) {
      cancelSheetAnims();
      const sheetH = el.offsetHeight;
      if (sheetH > 0 && typeof el.animate === "function" && !prefersReducedMotion() && !isKeyboardAnimating()) {
        const visibleH = Math.max(120, sheetH * (1 - baseFraction));
        const duration = Math.round(Math.min(340, Math.max(240, 210 + visibleH * 0.2)));
        el.dataset.sheetAnimating = "true";
        const enterAnim = el.animate(
          [
            { transform: "translate3d(0, calc(100% + var(--sheet-float, 0px) + 28px), 0)" },
            { transform: `translate3d(0, ${basePercent}%, 0)` },
          ],
          { id: "rm-sheet-enter", duration, easing: "cubic-bezier(0.32, 0.72, 0, 1)" },
        );
        const anims: Animation[] = [enterAnim];
        if (scrim && typeof scrim.animate === "function") {
          scrim.style.transition = "none";
          anims.push(
            scrim.animate([{ opacity: 0 }, { opacity: 1 }], {
              id: "rm-sheet-enter",
              duration: Math.round(duration * 0.78),
              easing: "cubic-bezier(0.2, 0, 0, 1)",
            }),
          );
        }
        activeAnimsRef.current = anims;
        const done = () => {
          if (activeAnimsRef.current !== anims) return;
          activeAnimsRef.current = [];
          delete el.dataset.sheetAnimating;
          scrim?.style.removeProperty("transition");
        };
        enterAnim.onfinish = done;
        enterAnim.oncancel = done;
      }
      return;
    }

    if (!open && wasOpen && !prefersReducedMotion() && el.offsetHeight > 0) {
      // Pause backdrop-filter during persistent sheet close CSS transition.
      if (activeAnimsRef.current.length === 0) {
        el.dataset.sheetAnimating = "true";
        const clear = () => {
          if (closeBlurTimerRef.current !== null) {
            clearTimeout(closeBlurTimerRef.current);
            closeBlurTimerRef.current = null;
          }
          delete el.dataset.sheetAnimating;
        };
        closeBlurTimerRef.current = setTimeout(clear, 240);
      }
    }
  }, [open, baseFraction, basePercent, cancelSheetAnims]);

  const animateSnap = useCallback(
    (
      fromTransform: string,
      toTransform: string,
      opts: { fromScrimOpacity?: string | undefined; distPx: number; vy: number; closing: boolean },
    ) => {
      const el = sheetRef.current;
      const scrim = scrimRef.current;
      if (!el || el.offsetHeight <= 0 || typeof el.animate !== "function" || prefersReducedMotion()) return;
      if (opts.distPx <= 1) return;
      cancelSheetAnims();
      const speed = Math.abs(opts.vy);
      const duration = opts.closing
        ? Math.round(Math.min(240, Math.max(140, opts.distPx / Math.max(0.85, speed * 1.15))))
        : Math.round(Math.min(300, Math.max(190, 185 + opts.distPx * 0.25 - Math.min(55, speed * 24))));
      const easing = opts.closing
        ? speed > 0.45
          ? "cubic-bezier(0.18, 0.82, 0.3, 1)"
          : "cubic-bezier(0.2, 0, 0, 1)"
        : "cubic-bezier(0.32, 0.72, 0, 1)";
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
              duration: Math.round(duration * 0.85),
              easing: "cubic-bezier(0.2, 0, 0, 1)",
            }),
          );
        }
      }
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
      cancelSheetAnims();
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
        startedOnPill: source === "grab" && Boolean(target?.closest(".rsheet-grab-pill")),
      };
    },
    [open, cancelSheetAnims, resetDrag, measureSheetHeight],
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
          setDraggingAttr(true);
        }
        return;
      }

      const now = eventTimestamp(e);
      const dt = Math.max(1, now - d.lastTime);
      const instantV = (e.clientY - d.lastY) / dt;
      d.velocity = d.moved ? d.velocity * 0.35 + instantV * 0.65 : instantV;
      d.lastY = e.clientY;
      d.lastTime = now;

      const rawDy = (e.clientY - d.startY) / d.zoom;
      if (Math.abs(rawDy) > 6) {
        d.moved = true;
        setDraggingAttr(true);
      }
      if (!d.moved) return;
      const dragY = computeEffectiveDragY(rawDy, d.height);
      const px = Math.round(dragY * 10) / 10;
      const lowestPx = autoHeight ? 0 : DETENT_OFFSET_FRACTION[lowestDetent] * d.height;
      const progress = (baseFraction * d.height + dragY - lowestPx) / Math.max(120, d.height - lowestPx);
      const applyFrame = () => {
        dragRafRef.current = null;
        if (!dragRef.current) return;
        if (sheetRef.current) {
          sheetRef.current.style.transform = basePercent
            ? `translateY(calc(${basePercent}% + ${px}px))`
            : `translateY(${px}px)`;
        }
        if (scrimRef.current) scrimRef.current.style.opacity = String(1 - Math.min(1, Math.max(0, progress)));
      };
      if (typeof requestAnimationFrame === "function") {
        if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = requestAnimationFrame(applyFrame);
      } else {
        applyFrame();
      }
    },
    [computeEffectiveDragY, resetDrag, setDraggingAttr, basePercent, baseFraction, lowestDetent, autoHeight],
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
      const effectiveDy = computeEffectiveDragY(rawDy, d.height);
      const vy = d.velocity / d.zoom;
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
      const detentTransform = (detent: SheetDetent) =>
        `translateY(${Math.round(DETENT_OFFSET_FRACTION[detent] * 100)}%)`;

      const sheetH = d.height;
      const basePx = autoHeight ? 0 : DETENT_OFFSET_FRACTION[activeDetent] * sheetH;
      const lowestPx = autoHeight ? 0 : DETENT_OFFSET_FRACTION[lowestDetent] * sheetH;
      const finalPx = basePx + effectiveDy;
      const pxSnap = Math.round(effectiveDy * 10) / 10;
      const liveTransform =
        sheetRef.current?.style.transform ||
        (basePercent ? `translateY(calc(${basePercent}% + ${pxSnap}px))` : `translateY(${pxSnap}px)`);
      const liveScrimOpacity = scrimRef.current?.style.opacity;

      const snapBack = () => {
        resetDrag(undefined, {
          fromTransform: liveTransform,
          fromScrimOpacity: liveScrimOpacity,
          distPx: Math.abs(effectiveDy),
          vy: 0,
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
        resetDrag(detentTransform(next), {
          fromTransform: liveTransform,
          fromScrimOpacity: liveScrimOpacity,
          distPx: Math.abs(targetPx - finalPx),
          vy,
          closing: false,
        });
        setDetent(next, true);
      };

      const activeIdx = sortedDetents.indexOf(activeDetent);
      const dismissDistance = autoHeight
        ? Math.min(100, Math.round(sheetH * 0.28))
        : Math.min(110, Math.round((sheetH - lowestPx) * 0.34));

      // 1. Velocity-based fling snapping
      if (vy > 0.55 && rawDy > 24) {
        if (autoHeight || activeIdx <= 0 || (vy > 1.5 && finalPx > lowestPx)) {
          commitClose();
        } else {
          const lower = sortedDetents[activeIdx - 1];
          if (lower) commitDetent(lower);
          else snapBack();
        }
        return;
      }

      if (vy < -0.45 && rawDy < -18) {
        if (!autoHeight && activeIdx >= 0 && activeIdx < sortedDetents.length - 1) {
          const higher = sortedDetents[activeIdx + 1];
          if (higher) commitDetent(higher);
          else snapBack();
        } else {
          snapBack();
        }
        return;
      }

      // 2. Distance threshold snapping
      if (autoHeight || sortedDetents.length === 1) {
        if (rawDy > dismissDistance) commitClose();
        else snapBack();
        return;
      }

      if (finalPx > lowestPx + dismissDistance || (activeIdx === 0 && rawDy > dismissDistance)) {
        commitClose();
        return;
      }

      if (rawDy < -56 && activeIdx >= 0 && activeIdx < sortedDetents.length - 1) {
        // Snap up to nearest detent at or above finalPx (at least one step up)
        let target = sortedDetents[activeIdx + 1] ?? topDetent;
        let bestDist = Math.abs(DETENT_OFFSET_FRACTION[target] * sheetH - finalPx);
        for (let i = activeIdx + 2; i < sortedDetents.length; i++) {
          const cand = sortedDetents[i];
          if (!cand) continue;
          const dist = Math.abs(DETENT_OFFSET_FRACTION[cand] * sheetH - finalPx);
          if (dist < bestDist) {
            bestDist = dist;
            target = cand;
          }
        }
        commitDetent(target);
        return;
      }

      if (rawDy > 64 && activeIdx > 0) {
        // Snap down to nearest detent at or below finalPx (at least one step down)
        let target = sortedDetents[activeIdx - 1] ?? lowestDetent;
        let bestDist = Math.abs(DETENT_OFFSET_FRACTION[target] * sheetH - finalPx);
        for (let i = activeIdx - 2; i >= 0; i--) {
          const cand = sortedDetents[i];
          if (!cand) continue;
          const dist = Math.abs(DETENT_OFFSET_FRACTION[cand] * sheetH - finalPx);
          if (dist < bestDist) {
            bestDist = dist;
            target = cand;
          }
        }
        commitDetent(target);
        return;
      }

      // Nearest detent fallback
      let nearest = activeDetent;
      let minDiff = Number.POSITIVE_INFINITY;
      for (const cand of sortedDetents) {
        const diff = Math.abs(DETENT_OFFSET_FRACTION[cand] * sheetH - finalPx);
        if (diff < minDiff) {
          minDiff = diff;
          nearest = cand;
        }
      }
      if (nearest !== activeDetent) {
        commitDetent(nearest);
      } else {
        snapBack();
      }
    },
    [
      computeEffectiveDragY,
      cycleOrClose,
      resetDrag,
      setDraggingAttr,
      autoHeight,
      activeDetent,
      basePercent,
      lowestDetent,
      topDetent,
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
      const rawDy = (e.clientY - d.startY) / d.zoom;
      const effectiveDy = computeEffectiveDragY(rawDy, d.height);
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
