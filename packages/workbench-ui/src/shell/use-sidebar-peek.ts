import {
  type DragEvent as RDragEvent,
  type RefObject,
  type FocusEvent as RFocusEvent,
  type PointerEvent as RPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { prefersReducedMotion } from "../workbench/use-smooth-stream.ts";
import { getActiveCssZoom } from "./context.ts";

/** Hover dwell on the inner left edge band when the destination rail is shown. */
export const PEEK_RAIL_EDGE_OPEN_DELAY_MS = 115;
/** Snappier dwell when the pointer reaches the outermost seam right beside the destination rail. */
const PEEK_RAIL_SEAM_OPEN_DELAY_MS = 75;
/** Hover dwell on the inner left window edge band. */
export const PEEK_EDGE_OPEN_DELAY_MS = 85;
/** Near-instant dwell when the pointer reaches the outermost left window edge gutter. */
export const PEEK_SEAM_OPEN_DELAY_MS = 50;
/** Require a deliberate pause on both the right edge and the inspector toggle. */
export const PEEK_RIGHT_OPEN_DELAY_MS = 550;
/** Hover dwell on the topbar sidebar toggle button (lets quick clicks dock cleanly without flashing peek). */
export const PEEK_TOGGLE_OPEN_DELAY_MS = 115;
/** Snappy re-catch dwell when re-entering while the floating sidebar is still mid-retract. */
export const PEEK_RECATCH_DELAY_MS = 35;
/** Grace period after leaving the floating sidebar before retracting. */
export const PEEK_CLOSE_DELAY_MS = 300;
/** Anti-bounce cooldown right after explicitly collapsing a sidebar. */
export const PEEK_COLLAPSE_COOLDOWN_MS = 400;
/** Quiet window after wheel scrolling so resting near a stage scrollbar never pops the sidebar open. */
export const PEEK_WHEEL_QUIET_MS = 320;
/** Brief quiet window after releasing a pressed pointer drag (scrollbar drag or text selection) near an edge. */
export const PEEK_DRAG_QUIET_MS = 260;
/** Keeps the peek header & frosted backdrop mounted through the exit glide so neither layout nor glass snaps. */
export const PEEK_EXIT_UNMOUNT_MS = 230;

const APPROACH_REACH_PX = 96;
const RIGHT_APPROACH_REACH_PX = 64;
const OUTER_SEAM_PX = 14;
const RIGHT_DWELL_SETTLE_Y_PX = 6;
const HANDLE_EDGE_INSET_PX = 40;

export interface UseSidebarPeekOptions {
  side: "left" | "right";
  enabled: boolean;
  /** Whether the sidebar is docked or shown as a modal sheet. */
  shown: boolean;
  /** Whether the fixed destination rail is visible. */
  railVisible: boolean;
  sidebarRef: RefObject<HTMLElement | null>;
  edgeRef: RefObject<HTMLElement | null>;
  rootRef: RefObject<HTMLElement | null>;
  hasOverlay: () => boolean;
  /** Optional callback fired right before this side opens (e.g. to dismiss the opposite floating peek). */
  onOpen?: () => void;
}

export interface SidebarPeekController {
  /** True while the floating peek sidebar is open. */
  peek: boolean;
  /** Stays true slightly longer than `peek` during close animation so `.sb-peek-head` exits without layout jump. */
  peekRendered: boolean;
  /** Immediately dismisses peek (and clears any pending open/close timers). */
  dismiss: (instant?: boolean) => void;
  toggleHandlers: {
    onPointerEnter: (e: RPointerEvent<HTMLElement>) => void;
    onPointerLeave: (e: RPointerEvent<HTMLElement>) => void;
  };
  sidebarHandlers: {
    onPointerEnter: (e: RPointerEvent<HTMLElement>) => void;
    onPointerLeave: (e: RPointerEvent<HTMLElement>) => void;
    onBlur: (e: RFocusEvent<HTMLElement>) => void;
    onDragStart: (e: RDragEvent<HTMLElement>) => void;
  };
}

function isFinePointer(pointerType: string | undefined): boolean {
  return pointerType !== "touch" && pointerType !== "pen";
}

function isEditableEl(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  const ce = el.getAttribute("contenteditable");
  if (ce === "" || ce === "true") return true;
  return Boolean(
    el.closest?.("input, textarea, select, [contenteditable='true'], [contenteditable=''], .ProseMirror, .cm-editor"),
  );
}

function isTabDragging(): boolean {
  return typeof document !== "undefined" && document.documentElement.classList.contains("tab-dragging");
}

function hasModalDialogOpen(): boolean {
  return typeof document !== "undefined" && Boolean(document.querySelector(".veil"));
}

function hasPopoverOpen(): boolean {
  return typeof document !== "undefined" && Boolean(document.querySelector(".pop"));
}

function rectContains(
  rect: DOMRect,
  x: number,
  y: number,
  pad: { l?: number; r?: number; t?: number; b?: number } = {},
): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  const l = pad.l ?? 0;
  const r = pad.r ?? 0;
  const t = pad.t ?? 0;
  const b = pad.b ?? 0;
  return x >= rect.left - l && x <= rect.right + r && y >= rect.top - t && y <= rect.bottom + b;
}

/**
 * Coordinates hover-to-peek for the collapsed sidebars on fine-pointer desktop/web shells:
 * deliberate edge/toggle hover dwell, post-collapse anti-bounce cooldown, popover & filter-input
 * hold guards, drag-to-stage auto-tuck, and smooth exit without layout shifts.
 */
export function useSidebarPeek({
  side,
  enabled,
  shown,
  railVisible,
  sidebarRef,
  edgeRef,
  rootRef,
  hasOverlay,
  onOpen,
}: UseSidebarPeekOptions): SidebarPeekController {
  const [peek, setPeek] = useState(false);
  const [peekRendered, setPeekRendered] = useState(false);

  const peekRef = useRef(false);
  const peekRenderedRef = useRef(false);
  const enabledRef = useRef(enabled);
  const byRail = side === "left" && railVisible;
  const hasOverlayRef = useRef(hasOverlay);
  const onOpenRef = useRef(onOpen);
  enabledRef.current = enabled;
  hasOverlayRef.current = hasOverlay;
  onOpenRef.current = onOpen;

  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const exitTimerRef = useRef<number | null>(null);
  const prevShownRef = useRef(shown);
  const collapsedAtRef = useRef<number>(-Infinity);
  const lastWheelAtRef = useRef<number>(-Infinity);
  const lastDragEndAtRef = useRef<number>(-Infinity);
  const lastOriginPctRef = useRef<number>(50);
  const exitReasonRef = useRef<"leave" | "explicit" | null>(null);
  const draggingFromSidebarRef = useRef(false);
  const pointerInRegionRef = useRef(false);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);

  const setEdgeArmedDom = useCallback(
    (armed: boolean) => {
      const edge = edgeRef.current;
      if (!edge) return;
      if (armed) edge.dataset.armed = "true";
      else delete edge.dataset.armed;
    },
    [edgeRef],
  );

  const clearEdgeNearDom = useCallback(() => {
    const edge = edgeRef.current;
    if (!edge) return;
    delete edge.dataset.near;
    edge.style.removeProperty("--peek-dy");
    edge.style.removeProperty("--peek-prox");
  }, [edgeRef]);

  const syncSidebarOriginDom = useCallback(
    (source: "edge" | "toggle") => {
      const sb = sidebarRef.current;
      if (!sb) return;
      sb.dataset.peekSource = source;
      if (source === "edge") {
        sb.style.setProperty("--peek-origin-y", `${lastOriginPctRef.current}%`);
      } else {
        sb.style.removeProperty("--peek-origin-y");
      }
    },
    [sidebarRef],
  );

  const clearSidebarOriginDom = useCallback(() => {
    const sb = sidebarRef.current;
    if (!sb) return;
    delete sb.dataset.peekSource;
    sb.style.removeProperty("--peek-origin-y");
  }, [sidebarRef]);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    setEdgeArmedDom(false);
  }, [setEdgeArmedDom]);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const clearExitTimer = useCallback(() => {
    if (exitTimerRef.current !== null) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
  }, []);

  const getToggleButton = useCallback((): HTMLElement | null => {
    return rootRef.current?.querySelector<HTMLElement>(`.topbar [data-act="toggle-${side}"]`) ?? null;
  }, [rootRef, side]);

  const isNodeInPeekRegion = useCallback(
    (node: EventTarget | null): boolean => {
      if (!(node instanceof Node)) return false;
      if (sidebarRef.current?.contains(node)) return true;
      if (edgeRef.current?.contains(node)) return true;
      if (getToggleButton()?.contains(node)) return true;
      if (node instanceof Element && node.closest(".pop")) return true;
      return false;
    },
    [sidebarRef, edgeRef, getToggleButton],
  );

  const isPointInPeekRegion = useCallback(
    (x: number, y: number): boolean => {
      const sidebar = sidebarRef.current;
      const sbRect = sidebar ? sidebar.getBoundingClientRect() : null;
      const padding = side === "left" ? { l: 18, r: 10, t: 12, b: 8 } : { l: 10, r: 18, t: 12, b: 8 };
      if (sbRect && rectContains(sbRect, x, y, padding)) {
        return true;
      }
      const edge = edgeRef.current;
      if (edge && rectContains(edge.getBoundingClientRect(), x, y)) {
        return true;
      }
      const toggle = getToggleButton();
      const toggleRect = toggle ? toggle.getBoundingClientRect() : null;
      if (toggleRect && rectContains(toggleRect, x, y, { l: 6, r: 6, t: 4, b: 16 })) {
        return true;
      }
      // Convex hover corridor between the topbar toggle and the open peek panel so diagonal
      // pointer movement down into top-row tabs or actions never triggers an accidental close.
      if (sbRect && sbRect.width > 0 && sbRect.height > 0 && toggleRect && toggleRect.width > 0) {
        const bridgeLeft = Math.min(sbRect.left, toggleRect.left) - 8;
        const bridgeRight = Math.max(sbRect.right, toggleRect.right) + 8;
        const bridgeTop = toggleRect.top - 4;
        const bridgeBottom = sbRect.top + 12;
        if (x >= bridgeLeft && x <= bridgeRight && y >= bridgeTop && y <= bridgeBottom) {
          return true;
        }
      }
      if (typeof document !== "undefined") {
        for (const pop of document.querySelectorAll<HTMLElement>(".pop")) {
          if (rectContains(pop.getBoundingClientRect(), x, y, { l: 4, r: 4, t: 4, b: 4 })) return true;
        }
      }
      return false;
    },
    [sidebarRef, edgeRef, getToggleButton, side],
  );

  const isHeldOpen = useCallback((): boolean => {
    if (draggingFromSidebarRef.current) return true;
    const sb = sidebarRef.current;
    if (sb && typeof document !== "undefined" && sb.contains(document.activeElement)) {
      if (isEditableEl(document.activeElement)) return true;
    }
    if (!hasModalDialogOpen() && hasPopoverOpen()) return true;
    return false;
  }, [sidebarRef]);

  const dismissInternal = useCallback(
    (instant = false, reason: "leave" | "explicit" = "explicit") => {
      clearOpenTimer();
      clearCloseTimer();
      clearEdgeNearDom();
      draggingFromSidebarRef.current = false;
      pointerInRegionRef.current = false;
      lastPointerPosRef.current = null;
      exitReasonRef.current = reason;
      if (peekRef.current) {
        peekRef.current = false;
        setPeek(false);
      }
      clearExitTimer();
      if (instant || prefersReducedMotion()) {
        exitReasonRef.current = null;
        peekRenderedRef.current = false;
        setPeekRendered(false);
        clearSidebarOriginDom();
      } else {
        exitTimerRef.current = window.setTimeout(() => {
          exitTimerRef.current = null;
          if (!peekRef.current) {
            exitReasonRef.current = null;
            peekRenderedRef.current = false;
            setPeekRendered(false);
            clearSidebarOriginDom();
          }
        }, PEEK_EXIT_UNMOUNT_MS);
      }
    },
    [clearCloseTimer, clearEdgeNearDom, clearExitTimer, clearOpenTimer, clearSidebarOriginDom],
  );

  const dismiss = useCallback(
    (instant = false) => {
      dismissInternal(instant, "explicit");
    },
    [dismissInternal],
  );

  const scheduleClose = useCallback(
    (delay = PEEK_CLOSE_DELAY_MS) => {
      clearOpenTimer();
      if (!peekRef.current) return;
      if (isHeldOpen()) return;
      if (closeTimerRef.current !== null) return;
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        if (!peekRef.current || isHeldOpen()) return;
        dismissInternal(false, "leave");
      }, delay);
    },
    [clearOpenTimer, dismissInternal, isHeldOpen],
  );

  const scheduleOpen = useCallback(
    (source: "edge" | "toggle", atOuterSeam = false): boolean => {
      if (!enabledRef.current) return false;
      if (isTabDragging() || hasOverlayRef.current()) return false;
      const now = performance.now();
      if (now - collapsedAtRef.current < PEEK_COLLAPSE_COOLDOWN_MS) return false;
      if (
        source === "edge" &&
        (now - lastWheelAtRef.current < PEEK_WHEEL_QUIET_MS || now - lastDragEndAtRef.current < PEEK_DRAG_QUIET_MS)
      ) {
        return false;
      }
      pointerInRegionRef.current = true;
      clearCloseTimer();
      if (peekRef.current) return false;
      clearOpenTimer();
      // Position the closed resting transform at the exact source vector before opening so
      // edge-summon glides laterally from the cursor while toggle-summon unfurls from the top corner.
      syncSidebarOriginDom(source);
      if (source === "edge") setEdgeArmedDom(true);
      const isSoftRecatch = peekRenderedRef.current && exitReasonRef.current === "leave";
      let delay: number;
      if (side === "right") delay = PEEK_RIGHT_OPEN_DELAY_MS;
      else if (isSoftRecatch) delay = PEEK_RECATCH_DELAY_MS;
      else if (source === "toggle") delay = PEEK_TOGGLE_OPEN_DELAY_MS;
      else if (atOuterSeam) delay = byRail ? PEEK_RAIL_SEAM_OPEN_DELAY_MS : PEEK_SEAM_OPEN_DELAY_MS;
      else delay = byRail ? PEEK_RAIL_EDGE_OPEN_DELAY_MS : PEEK_EDGE_OPEN_DELAY_MS;
      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = null;
        setEdgeArmedDom(false);
        clearEdgeNearDom();
        if (!enabledRef.current || isTabDragging() || hasOverlayRef.current()) return;
        clearExitTimer();
        onOpenRef.current?.();
        exitReasonRef.current = null;
        peekRef.current = true;
        peekRenderedRef.current = true;
        setPeek(true);
        setPeekRendered(true);
      }, delay);
      return true;
    },
    [
      byRail,
      clearCloseTimer,
      clearEdgeNearDom,
      clearExitTimer,
      clearOpenTimer,
      setEdgeArmedDom,
      side,
      syncSidebarOriginDom,
    ],
  );

  // Track explicit sidebar collapse (`true -> false`) to engage anti-bounce cooldown,
  // and immediately clear peek when eligibility turns off (e.g. docked, settings, mobile).
  useEffect(() => {
    if (prevShownRef.current && !shown) {
      collapsedAtRef.current = performance.now();
    }
    prevShownRef.current = shown;
    if (!enabled) {
      dismiss(true);
    }
  }, [enabled, shown, dismiss]);

  useEffect(() => {
    return () => {
      clearOpenTimer();
      clearCloseTimer();
      clearExitTimer();
    };
  }, [clearCloseTimer, clearExitTimer, clearOpenTimer]);

  // Lightweight global guards active ONLY while the floating peek card is open.
  useEffect(() => {
    if (!peek) return;
    let hadPop = hasPopoverOpen();

    const onDocPointerDown = (e: PointerEvent) => {
      if (isNodeInPeekRegion(e.target)) {
        clearCloseTimer();
        return;
      }
      dismiss(false);
    };

    const onDocPointerMove = (e: PointerEvent) => {
      if (!isFinePointer(e.pointerType)) return;
      lastPointerPosRef.current = { x: e.clientX, y: e.clientY };
      const inRegion = isNodeInPeekRegion(e.target) || isPointInPeekRegion(e.clientX, e.clientY);
      pointerInRegionRef.current = inRegion;
      if (inRegion) {
        clearCloseTimer();
      } else {
        scheduleClose();
      }
    };

    const onDocMouseLeave = () => {
      pointerInRegionRef.current = false;
      scheduleClose();
    };

    const onWindowBlur = () => {
      pointerInRegionRef.current = false;
      if (!isHeldOpen()) dismiss(false);
    };

    const onDocKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        if (e.defaultPrevented || hasOverlayRef.current()) return;
        const active = document.activeElement;
        if (sidebarRef.current?.contains(active) && active instanceof HTMLElement) {
          active.blur();
        }
        e.preventDefault();
        dismiss(false);
        return;
      }
      if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const stage = rootRef.current?.querySelector(".stage");
        if (stage && e.target instanceof Node && stage.contains(e.target)) {
          dismiss(false);
        }
      }
    };

    const onDocDragOver = (e: DragEvent) => {
      if (!draggingFromSidebarRef.current) return;
      const stage = rootRef.current?.querySelector(".stage");
      if (stage && e.target instanceof Node && stage.contains(e.target)) {
        dismiss(false);
      }
    };

    const onWindowDragEnd = () => {
      if (!draggingFromSidebarRef.current) return;
      draggingFromSidebarRef.current = false;
      if (!pointerInRegionRef.current) scheduleClose();
    };

    document.addEventListener("pointerdown", onDocPointerDown, true);
    document.addEventListener("pointermove", onDocPointerMove, { passive: true });
    document.addEventListener("mouseleave", onDocMouseLeave);
    document.addEventListener("keydown", onDocKeyDown);
    document.addEventListener("dragover", onDocDragOver, true);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("dragend", onWindowDragEnd);

    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && document.body) {
      observer = new MutationObserver(() => {
        if (hasModalDialogOpen()) {
          dismiss(false);
          return;
        }
        const nowPop = hasPopoverOpen();
        if (hadPop && !nowPop) {
          const pos = lastPointerPosRef.current;
          const stillInside = pos ? isPointInPeekRegion(pos.x, pos.y) : pointerInRegionRef.current;
          if (!stillInside && !isHeldOpen()) {
            scheduleClose(160);
          }
        }
        hadPop = nowPop;
      });
      observer.observe(document.body, { childList: true });
    }

    return () => {
      document.removeEventListener("pointerdown", onDocPointerDown, true);
      document.removeEventListener("pointermove", onDocPointerMove);
      document.removeEventListener("mouseleave", onDocMouseLeave);
      document.removeEventListener("keydown", onDocKeyDown);
      document.removeEventListener("dragover", onDocDragOver, true);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("dragend", onWindowDragEnd);
      observer?.disconnect();
    };
  }, [
    clearCloseTimer,
    dismiss,
    isHeldOpen,
    isNodeInPeekRegion,
    isPointInPeekRegion,
    peek,
    rootRef,
    scheduleClose,
    sidebarRef,
  ]);

  // The wider hover band leaves the underlying stage available for clicks, scrolling and selection,
  // while magnetic proximity gently wakes and vertically aligns the edge handle toward the cursor.
  useEffect(() => {
    if (!enabled) return;
    let wasAtEdge = false;
    let wasAtOuterSeam = false;
    let wasNear = false;
    let armedClientY = Number.NaN;
    let hadPressedMove = false;
    let lastPressedMoveAt = -Infinity;
    let lastDy = Number.NaN;
    let lastProx = Number.NaN;

    const resetEdge = () => {
      wasAtEdge = false;
      wasAtOuterSeam = false;
      armedClientY = Number.NaN;
      if (wasNear) {
        wasNear = false;
        lastDy = Number.NaN;
        lastProx = Number.NaN;
        clearEdgeNearDom();
      }
      clearOpenTimer();
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!isFinePointer(e.pointerType)) return;
      if (e.buttons !== 0) {
        hadPressedMove = true;
        lastPressedMoveAt = performance.now();
      } else if (hadPressedMove) {
        hadPressedMove = false;
        const now = performance.now();
        if (now - lastPressedMoveAt < 1000) {
          lastDragEndAtRef.current = now;
          resetEdge();
          return;
        }
      }
      const edge = edgeRef.current;
      if (!edge) return;
      // Arithmetic band check avoids calling getBoundingClientRect() on pointer moves over the stage.
      const zoom = Math.max(1, getActiveCssZoom());
      const vw = typeof window !== "undefined" ? window.innerWidth : 0;
      const nearEdge =
        side === "right" ? vw <= 0 || e.clientX >= vw - 104 * zoom : e.clientX <= (byRail ? 200 : 140) * zoom;
      if (!nearEdge && !wasNear && !wasAtEdge) return;

      const inRoot = e.target instanceof Node && Boolean(rootRef.current?.contains(e.target));
      const rect = nearEdge && inRoot ? edge.getBoundingClientRect() : null;
      const inBand = !!rect && rectContains(rect, e.clientX, e.clientY);
      const atOuterSeam = side === "left" && inBand && e.clientX - rect.left <= OUTER_SEAM_PX * zoom;
      const overTabChromeButton =
        inBand && !atOuterSeam && e.target instanceof Element && Boolean(e.target.closest(".tabs button"));
      const atEdge = inBand && !overTabChromeButton;

      if (!peekRef.current && rect && rect.width > 0 && rect.height > 0) {
        const now = performance.now();
        const coolingDown =
          now - collapsedAtRef.current < PEEK_COLLAPSE_COOLDOWN_MS ||
          now - lastWheelAtRef.current < PEEK_WHEEL_QUIET_MS ||
          now - lastDragEndAtRef.current < PEEK_DRAG_QUIET_MS;
        const reach = (side === "right" ? RIGHT_APPROACH_REACH_PX : APPROACH_REACH_PX) * zoom;
        const inVertBand = e.clientY >= rect.top - 32 * zoom && e.clientY <= rect.bottom + 32 * zoom;
        const distX = side === "left" ? Math.max(0, e.clientX - rect.right) : Math.max(0, rect.left - e.clientX);
        const notOverRail = side === "right" || e.clientX >= rect.left - 4 * zoom;
        const isNear =
          !coolingDown &&
          e.buttons === 0 &&
          !isTabDragging() &&
          !hasOverlayRef.current() &&
          inVertBand &&
          notOverRail &&
          (atEdge || distX <= reach);

        if (isNear) {
          const halfCssH = rect.height / (2 * zoom);
          const maxDy = Math.max(0, halfCssH - HANDLE_EDGE_INSET_PX);
          const rawDy = (e.clientY - (rect.top + rect.height / 2)) / zoom;
          const dy = Math.round(Math.max(-maxDy, Math.min(maxDy, rawDy)) * 2) / 2;
          const linearProx = atEdge ? 1 : Math.max(0, Math.min(1, 1 - distX / reach));
          const prox = Math.round(linearProx * linearProx * 20) / 20;
          lastOriginPctRef.current = Math.round(
            Math.max(16, Math.min(84, ((e.clientY - rect.top) / rect.height) * 100)),
          );
          if (!wasNear) {
            edge.dataset.near = "true";
            wasNear = true;
          }
          if (dy !== lastDy) {
            lastDy = dy;
            edge.style.setProperty("--peek-dy", `${dy}px`);
          }
          if (prox !== lastProx) {
            lastProx = prox;
            edge.style.setProperty("--peek-prox", String(prox));
          }
        } else if (wasNear) {
          wasNear = false;
          lastDy = Number.NaN;
          lastProx = Number.NaN;
          clearEdgeNearDom();
        }
      } else if (wasNear) {
        wasNear = false;
        lastDy = Number.NaN;
        lastProx = Number.NaN;
        clearEdgeNearDom();
      }

      if (peekRef.current) {
        wasAtEdge = atEdge;
        wasAtOuterSeam = atOuterSeam;
        return;
      }

      if (atEdge) {
        // Arm on edge entry, retry if an earlier cooldown/wheel/drag/button guard just cleared,
        // accelerate to the outer-seam dwell when pushing flush to the window border,
        // or defer on the right edge while the pointer is still travelling vertically along it.
        const movedAlongRightEdge =
          side === "right" &&
          wasAtEdge &&
          openTimerRef.current !== null &&
          Number.isFinite(armedClientY) &&
          Math.abs(e.clientY - armedClientY) > RIGHT_DWELL_SETTLE_Y_PX * zoom;
        const shouldArm =
          !wasAtEdge || (atOuterSeam && !wasAtOuterSeam && openTimerRef.current !== null) || movedAlongRightEdge;
        if (shouldArm && e.buttons === 0) {
          const armed = scheduleOpen("edge", atOuterSeam);
          wasAtEdge = armed;
          wasAtOuterSeam = armed && atOuterSeam;
          armedClientY = armed ? e.clientY : Number.NaN;
        }
      } else if (wasAtEdge) {
        wasAtEdge = false;
        wasAtOuterSeam = false;
        armedClientY = Number.NaN;
        if (!(e.target instanceof Node && getToggleButton()?.contains(e.target))) {
          clearOpenTimer();
        }
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      // Keep the left handle under the pointer. The narrow right trigger stays put
      // even when disarmed, so a press there can cancel the pending preview.
      if (side === "left" && e.target instanceof Node && edgeRef.current?.contains(e.target)) return;
      resetEdge();
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!hadPressedMove) return;
      hadPressedMove = false;
      if (side === "left" && e.target instanceof Node && edgeRef.current?.contains(e.target)) return;
      lastDragEndAtRef.current = performance.now();
      resetEdge();
    };

    const onWindowBlur = () => {
      hadPressedMove = false;
      resetEdge();
    };

    const onWheel = () => {
      lastWheelAtRef.current = performance.now();
      resetEdge();
    };

    // A move directly into an embedded page has no next pointermove in this document.
    const rightEdge = side === "right" ? edgeRef.current : null;
    const onEdgeLeave = () => {
      if (wasAtEdge && !peekRef.current) resetEdge();
    };
    rightEdge?.addEventListener("pointerleave", onEdgeLeave);
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("wheel", onWheel, { passive: true, capture: true });
    document.addEventListener("mouseleave", resetEdge);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("resize", resetEdge);
    return () => {
      resetEdge();
      rightEdge?.removeEventListener("pointerleave", onEdgeLeave);
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("wheel", onWheel, true);
      document.removeEventListener("mouseleave", resetEdge);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("resize", resetEdge);
    };
  }, [byRail, enabled, edgeRef, rootRef, getToggleButton, scheduleOpen, clearOpenTimer, clearEdgeNearDom, side]);

  const onToggleEnter = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      if (!isFinePointer(e.pointerType) || e.buttons !== 0) return;
      scheduleOpen("toggle");
    },
    [scheduleOpen],
  );

  const onToggleLeave = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      if (!isFinePointer(e.pointerType)) return;
      clearOpenTimer();
      if (
        isNodeInPeekRegion(e.relatedTarget) ||
        ((e.clientX !== 0 || e.clientY !== 0) && isPointInPeekRegion(e.clientX, e.clientY))
      ) {
        pointerInRegionRef.current = true;
        clearCloseTimer();
        return;
      }
      pointerInRegionRef.current = false;
      scheduleClose();
    },
    [clearCloseTimer, clearOpenTimer, isNodeInPeekRegion, isPointInPeekRegion, scheduleClose],
  );

  const onSidebarEnter = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      if (!isFinePointer(e.pointerType)) return;
      if (!peekRef.current) return;
      pointerInRegionRef.current = true;
      clearCloseTimer();
    },
    [clearCloseTimer],
  );

  const onSidebarLeave = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      if (!isFinePointer(e.pointerType)) return;
      if (!peekRef.current) return;
      if (
        isNodeInPeekRegion(e.relatedTarget) ||
        ((e.clientX !== 0 || e.clientY !== 0) && isPointInPeekRegion(e.clientX, e.clientY))
      ) {
        pointerInRegionRef.current = true;
        clearCloseTimer();
        return;
      }
      pointerInRegionRef.current = false;
      scheduleClose();
    },
    [clearCloseTimer, isNodeInPeekRegion, isPointInPeekRegion, scheduleClose],
  );

  const onSidebarFocusOut = useCallback(
    (e: RFocusEvent<HTMLElement>) => {
      if (!peekRef.current) return;
      if (isNodeInPeekRegion(e.relatedTarget)) return;
      window.requestAnimationFrame(() => {
        if (!peekRef.current) return;
        if (!pointerInRegionRef.current && !isHeldOpen()) {
          scheduleClose(160);
        }
      });
    },
    [isHeldOpen, isNodeInPeekRegion, scheduleClose],
  );

  const onSidebarDragStart = useCallback(() => {
    if (!peekRef.current) return;
    draggingFromSidebarRef.current = true;
    clearCloseTimer();
  }, [clearCloseTimer]);

  return {
    peek,
    peekRendered,
    dismiss,
    toggleHandlers: {
      onPointerEnter: onToggleEnter,
      onPointerLeave: onToggleLeave,
    },
    sidebarHandlers: {
      onPointerEnter: onSidebarEnter,
      onPointerLeave: onSidebarLeave,
      onBlur: onSidebarFocusOut,
      onDragStart: onSidebarDragStart,
    },
  };
}
