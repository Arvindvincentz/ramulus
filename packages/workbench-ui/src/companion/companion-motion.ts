// Organic visibility-aware Companion micro-motion hooks:
// - `useOrganicBlink`: natural randomized blinking with occasional double-blink, zero CPU when hidden
// - `companionListeningBus`: lightweight per-Companion composer focus/typing signal (`listening` pose)
import type { CompanionPoseState, CompanionTurn } from "@ramulus/core";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePrefersReducedMotion } from "../model/use-resolved-theme.ts";
import { useTabHidden } from "../shell/context.ts";
import { usePageHidden } from "../workbench/use-now.ts";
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

/** Match an observed running turn to its own outcome. Losing a phase, cancelling,
 * clearing a permission or opening a conversation with history is never a win. */
export function useLiveCompanionPose(
  companionId: string,
  pose: CompanionPoseState,
  turns: readonly Pick<CompanionTurn, "turnId" | "status" | "sourceKind" | "publicDelivery">[],
): CompanionPoseState {
  const listening = useCompanionComposerListening(companionId);
  const tabHidden = useTabHidden();
  const pageHidden = usePageHidden();
  const reduced = usePrefersReducedMotion();
  const hidden = tabHidden || pageHidden || reduced;
  const observed = useRef<{ id: string; turn: string } | null>(null);
  const [reaction, setReaction] = useState<{ id: string; pose: "celebrate" | "failed" } | null>(null);
  const running = turns.find(
    (turn) => turn.status === "running" && (turn.sourceKind === "chat" || turn.sourceKind === "cli"),
  )?.turnId;
  useEffect(() => {
    const turn = turns.find((entry) => entry.turnId === observed.current?.turn);
    const outcome = turn?.status;
    if (hidden || pose === "sleeping" || pose === "failed") {
      observed.current = null;
      setReaction(null);
    } else if (running) {
      observed.current = { id: companionId, turn: running };
      setReaction(null);
    } else if (
      observed.current?.id === companionId &&
      (pose === "idle" || pose === "waiting" || !outcome || outcome === "cancelled" || outcome === "unknown")
    ) {
      observed.current = null;
      const delivered = turn?.publicDelivery === "published" || turn?.publicDelivery === "fallback_published";
      if (pose === "idle" && ((outcome === "completed" && delivered) || outcome === "failed")) {
        setReaction({ id: companionId, pose: outcome === "completed" ? "celebrate" : "failed" });
      }
    } else if (pose !== "idle" || (observed.current && observed.current.id !== companionId)) {
      setReaction(null);
    }
  }, [companionId, hidden, turns, pose, running]);

  useEffect(() => {
    if (!reaction) return;
    const timer = setTimeout(() => setReaction(null), reaction.pose === "celebrate" ? 1350 : 2200);
    return () => clearTimeout(timer);
  }, [reaction]);

  if (pose !== "idle") return pose;
  if (!hidden && reaction?.id === companionId && !running) return reaction.pose;
  return listening ? "listening" : "idle";
}
