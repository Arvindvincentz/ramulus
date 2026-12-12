// Unified touch/pen long-press gesture hook (context menu equivalent for mobile & tablet).
// - Activates strictly on `pointerType === "touch" || pointerType === "pen"` (leaves mouse right-click intact).
// - Visual anticipation `pressing = true` after 120ms (`data-pressing="true"`).
// - Fires `onLongPress` + optional `haptic` at `delayMs` (default 420ms) if movement <= `moveThresholdPx` (10px).
// - Cancels immediately on move > threshold, scroll, 2nd pointer landing, or `pointercancel`.
// - Suppresses the trailing synthetic `click` immediately after firing.
import { type PointerEvent as RPointerEvent, useCallback, useEffect, useRef, useState } from "react";
import { consumePressClick, LONG_PRESS_MS, watchPress } from "./single-touch.ts";

interface LongPressEvent {
  x: number;
  y: number;
  target: EventTarget | null;
}

export interface UseLongPressOptions {
  onLongPress: (event: LongPressEvent) => void;
  onPressChange?: (pressing: boolean) => void;
  delayMs?: number;
  moveThresholdPx?: number;
  enabled?: boolean;
  haptic?: () => void;
}

export interface UseLongPressResult {
  pressing: boolean;
  onPointerDown: (e: RPointerEvent<HTMLElement>) => void;
  onPointerMove: (e: RPointerEvent<HTMLElement>) => void;
  onPointerUp: (e: RPointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: RPointerEvent<HTMLElement>) => void;
}

const ANTICIPATION_MS = 120;

interface ActivePress {
  pointerId: number;
  x: number;
  y: number;
  target: EventTarget | null;
}

export function useLongPress({
  onLongPress,
  onPressChange,
  delayMs = LONG_PRESS_MS,
  moveThresholdPx = 10,
  enabled = true,
  haptic,
}: UseLongPressOptions): UseLongPressResult {
  const [pressing, setPressing] = useState(false);

  const onLongPressRef = useRef(onLongPress);
  onLongPressRef.current = onLongPress;
  const onPressChangeRef = useRef(onPressChange);
  onPressChangeRef.current = onPressChange;
  const hapticRef = useRef(haptic);
  hapticRef.current = haptic;

  const pressRef = useRef<ActivePress | null>(null);
  const pressingRef = useRef(false);
  const anticipationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollCleanupRef = useRef<(() => void) | null>(null);

  const updatePressing = useCallback((next: boolean) => {
    if (pressingRef.current === next) return;
    pressingRef.current = next;
    setPressing(next);
    onPressChangeRef.current?.(next);
  }, []);

  const clearTimersAndListeners = useCallback(() => {
    if (anticipationTimerRef.current !== null) {
      clearTimeout(anticipationTimerRef.current);
      anticipationTimerRef.current = null;
    }
    if (triggerTimerRef.current !== null) {
      clearTimeout(triggerTimerRef.current);
      triggerTimerRef.current = null;
    }
    if (scrollCleanupRef.current) {
      scrollCleanupRef.current();
      scrollCleanupRef.current = null;
    }
  }, []);

  const cancel = useCallback(() => {
    clearTimersAndListeners();
    pressRef.current = null;
    updatePressing(false);
  }, [clearTimersAndListeners, updatePressing]);

  useEffect(() => {
    if (!enabled) {
      cancel();
    }
  }, [enabled, cancel]);

  useEffect(() => {
    return () => {
      clearTimersAndListeners();
      pressRef.current = null;
    };
  }, [clearTimersAndListeners]);

  const onPointerDown = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      if (!enabled) return;
      if (e.pointerType !== "touch" && e.pointerType !== "pen") return;

      if (pressRef.current) {
        // Multi-touch (e.g. pinch zoom): cancel long-press immediately.
        cancel();
        return;
      }

      clearTimersAndListeners();
      const target = e.target;
      const startX = e.clientX;
      const startY = e.clientY;
      pressRef.current = { pointerId: e.pointerId, x: startX, y: startY, target };

      scrollCleanupRef.current = watchPress(e.pointerId, cancel, cancel);

      const anticipationDelay = Math.min(ANTICIPATION_MS, Math.max(0, Math.floor(delayMs * 0.4)));
      anticipationTimerRef.current = setTimeout(() => {
        anticipationTimerRef.current = null;
        if (pressRef.current && pressRef.current.pointerId === e.pointerId) {
          updatePressing(true);
        }
      }, anticipationDelay);

      triggerTimerRef.current = setTimeout(() => {
        triggerTimerRef.current = null;
        const current = pressRef.current;
        if (!current || current.pointerId !== e.pointerId) return;
        clearTimersAndListeners();
        pressRef.current = null;
        updatePressing(false);
        consumePressClick(current.pointerId);
        hapticRef.current?.();
        onLongPressRef.current({ x: current.x, y: current.y, target: current.target });
      }, delayMs);
    },
    [enabled, delayMs, cancel, clearTimersAndListeners, updatePressing],
  );

  const onPointerMove = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      const current = pressRef.current;
      if (!current || current.pointerId !== e.pointerId) return;
      const dist = Math.hypot(e.clientX - current.x, e.clientY - current.y);
      if (dist > moveThresholdPx) {
        cancel();
      }
    },
    [moveThresholdPx, cancel],
  );

  const onPointerUp = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      if (pressRef.current?.pointerId === e.pointerId) {
        cancel();
      }
    },
    [cancel],
  );

  return {
    pressing,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: cancel,
  };
}
