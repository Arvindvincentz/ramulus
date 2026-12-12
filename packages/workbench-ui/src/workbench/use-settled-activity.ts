// Calm presentation of the live activity strip: raw turn activity can flip between phases many times a
// second (a streamed sentence ends, a tool starts, a short idle gap shows the generic "working" fallback),
// so every flip would remount the label and swap the icon. This hook holds each settled phase for a short
// dwell and lets brief idle gaps keep the previous phase, while attention states switch immediately.
import { useEffect, useRef, useState } from "react";
import { useTabHidden } from "../shell/context.ts";
import type { Activity } from "./model/entries.ts";
import { usePageHidden } from "./use-now.ts";

/** Minimum time a settled phase stays on screen before a newer phase replaces it. */
export const LIVE_MIN_DWELL_MS = 700;
/** How long the generic "working" fallback must persist before it replaces a concrete phase. */
export const LIVE_IDLE_GRACE_MS = 1200;

/** Phase identity: changes here are visible transitions; other field changes (thinking preview) pass through. */
function activityIdentity(a: Activity): string {
  switch (a.kind) {
    case "tool":
      return `tool:${a.toolKind}:${a.title}`;
    case "approval":
      return `approval:${a.title ?? ""}`;
    case "question":
      return `question:${a.prompt ?? ""}`;
    case "retrying":
      return `retrying:${a.attempt ?? ""}:${a.message}`;
    default:
      return a.kind;
  }
}

function needsAttention(a: Activity): boolean {
  return a.kind === "approval" || a.kind === "question";
}

/** Show attention and reply phases as soon as the corresponding thread content changes. */
function switchesImmediately(shown: Activity, next: Activity): boolean {
  return (
    needsAttention(next) ||
    needsAttention(shown) ||
    shown.kind === "sending" ||
    shown.kind === "replying" ||
    next.kind === "replying" ||
    shown.kind === "retrying" ||
    next.kind === "retrying"
  );
}

/** Delay in ms before `next` should replace `shown`, given how long `shown` has been visible. */
export function settleDelay(shown: Activity, next: Activity, shownForMs: number): number {
  if (activityIdentity(shown) === activityIdentity(next) || switchesImmediately(shown, next)) return 0;
  const dwellLeft = Math.max(0, LIVE_MIN_DWELL_MS - shownForMs);
  return next.kind === "working" ? Math.max(dwellLeft, LIVE_IDLE_GRACE_MS) : dwellLeft;
}

interface Settled {
  activity: Activity;
  since: number;
}

/** Returns the activity to display for a live turn: the latest phase, debounced for calm transitions. */
export function useSettledActivity(target: Activity): Activity {
  const tabHidden = useTabHidden();
  const pageHidden = usePageHidden();
  const hidden = tabHidden || pageHidden;
  const wasHidden = useRef(hidden);
  const [settled, setSettled] = useState<Settled>(() => ({ activity: target, since: Date.now() }));
  const latest = useRef(target);
  latest.current = target;

  const targetId = activityIdentity(target);
  const shownId = activityIdentity(settled.activity);
  const immediate =
    !hidden && targetId !== shownId && (wasHidden.current || switchesImmediately(settled.activity, target));
  if (immediate) {
    // Reveal the current phase without replaying a previous dwell or idle grace period.
    setSettled({ activity: target, since: Date.now() });
  }

  useEffect(() => {
    wasHidden.current = hidden;
    if (hidden || targetId === shownId) return;
    const delay = settleDelay(settled.activity, latest.current, Date.now() - settled.since);
    const timer = setTimeout(() => setSettled({ activity: latest.current, since: Date.now() }), delay);
    return () => clearTimeout(timer);
  }, [hidden, targetId, shownId, settled]);

  return targetId === shownId || immediate ? target : settled.activity;
}
