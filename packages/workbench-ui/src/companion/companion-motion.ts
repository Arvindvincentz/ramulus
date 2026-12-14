// Organic visibility-aware Companion micro-motion hooks:
// - `useOrganicBlink`: natural randomized blinking with occasional double-blink, zero CPU when hidden
// - `useCompanionGaze`: zero-rerender pointer gaze parallax writing CSS vars `--gaze-x` / `--gaze-y` via rAF
// - `useTurnCelebrate`: brief poised victory settle on turn completion
// - `companionListeningBus`: lightweight per-Companion composer focus/typing signal (`listening` pose)
import { type RefObject, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTabHidden } from "../shell/context.ts";
import { prefersReducedMotion } from "../workbench/use-smooth-stream.ts";

/**
 * Visibility-gated organic blink controller.
 * Schedules natural irregular blink intervals (3.1s–6.5s) with a 15% soft double-blink chance,
 * and stops all timers when hidden, reduced-motion, or inactive.
 */
export function useOrganicBlink(enabled: boolean): boolean {
  const tabHidden = useTabHidden();
  const [closed, setClosed] = useState(false);

  useEffect(() => {
    if (!enabled || tabHidden || prefersReducedMotion() || typeof window === "undefined") {
      setClosed(false);
      return;
    }

    let disposed = false;
    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    let openTimer: ReturnType<typeof setTimeout> | null = null;
    let secondTimer: ReturnType<typeof setTimeout> | null = null;

    const clearAll = () => {
      if (waitTimer !== null) clearTimeout(waitTimer);
      if (openTimer !== null) clearTimeout(openTimer);
      if (secondTimer !== null) clearTimeout(secondTimer);
      waitTimer = null;
      openTimer = null;
      secondTimer = null;
    };

    const scheduleNext = () => {
      if (disposed || document.visibilityState === "hidden") return;
      const delay = 3100 + Math.round(Math.random() * 3400);
      waitTimer = setTimeout(() => {
        if (disposed || document.visibilityState === "hidden") return;
        setClosed(true);
        openTimer = setTimeout(() => {
          if (disposed) return;
          setClosed(false);
          if (Math.random() < 0.15) {
            secondTimer = setTimeout(() => {
              if (disposed || document.visibilityState === "hidden") return;
              setClosed(true);
              openTimer = setTimeout(() => {
                if (disposed) return;
                setClosed(false);
                scheduleNext();
              }, 115);
            }, 175);
          } else {
            scheduleNext();
          }
        }, 125);
      }, delay);
    };

    const onVis = () => {
      clearAll();
      setClosed(false);
      if (document.visibilityState === "visible") scheduleNext();
    };

    document.addEventListener("visibilitychange", onVis);
    if (document.visibilityState === "visible") scheduleNext();

    return () => {
      disposed = true;
      clearAll();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [enabled, tabHidden]);

  return closed;
}

/**
 * Zero-rerender pointer gaze controller for Hero stages.
 * Writes bounded `--gaze-x` and `--gaze-y` in `[-1, 1]` directly on the stage DOM element via rAF.
 */
export function useCompanionGaze(stageRef: RefObject<HTMLElement | null>, enabled: boolean): void {
  const tabHidden = useTabHidden();

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    if (!enabled || tabHidden || prefersReducedMotion()) {
      el.style.removeProperty("--gaze-x");
      el.style.removeProperty("--gaze-y");
      return;
    }

    let rafId = 0;
    let nextX = 0;
    let nextY = 0;

    const flush = () => {
      rafId = 0;
      el.style.setProperty("--gaze-x", nextX.toFixed(3));
      el.style.setProperty("--gaze-y", nextY.toFixed(3));
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      nextX = Math.max(-1, Math.min(1, (e.clientX - cx) / (rect.width * 0.52)));
      nextY = Math.max(-1, Math.min(1, (e.clientY - cy) / (rect.height * 0.52)));
      if (!rafId) rafId = requestAnimationFrame(flush);
    };

    const onLeave = () => {
      nextX = 0;
      nextY = 0;
      if (!rafId) rafId = requestAnimationFrame(flush);
    };

    el.addEventListener("pointermove", onMove, { passive: true });
    el.addEventListener("pointerleave", onLeave, { passive: true });

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerleave", onLeave);
      el.style.removeProperty("--gaze-x");
      el.style.removeProperty("--gaze-y");
    };
  }, [enabled, stageRef, tabHidden]);
}

/**
 * Triggers a poised 1.35s celebratory pose when active work completes cleanly (`true -> false`).
 */
export function useTurnCelebrate(activeWork: boolean, eligible = true): boolean {
  const prevWorkRef = useRef(activeWork);
  const [celebrating, setCelebrating] = useState(false);

  useEffect(() => {
    const wasWorking = prevWorkRef.current;
    prevWorkRef.current = activeWork;
    if (activeWork) {
      setCelebrating(false);
      return;
    }
    if (wasWorking && !activeWork && eligible && !prefersReducedMotion()) {
      setCelebrating(true);
      const timer = setTimeout(() => setCelebrating(false), 1350);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [activeWork, eligible]);

  return celebrating;
}

// ── Lightweight per-Companion composer focus/typing signal (`listening` pose) ────────

const listeningState = new Map<string, boolean>();
const listeningSubs = new Map<string, Set<() => void>>();

export function setCompanionComposerListening(companionId: string | null | undefined, active: boolean): void {
  if (!companionId) return;
  const prev = listeningState.get(companionId) ?? false;
  if (prev === active) return;
  if (active) listeningState.set(companionId, true);
  else listeningState.delete(companionId);
  const subs = listeningSubs.get(companionId);
  if (!subs) return;
  for (const fn of subs) fn();
}

export function useCompanionComposerListening(companionId: string | null | undefined): boolean {
  const key = companionId ?? "";
  return useSyncExternalStore(
    (listener) => {
      if (!key) return () => {};
      let set = listeningSubs.get(key);
      if (!set) {
        set = new Set();
        listeningSubs.set(key, set);
      }
      set.add(listener);
      return () => {
        set?.delete(listener);
        if (set?.size === 0) listeningSubs.delete(key);
      };
    },
    () => (key ? (listeningState.get(key) ?? false) : false),
    () => false,
  );
}
