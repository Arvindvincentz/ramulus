import { memo, useSyncExternalStore } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import "./christmas-trim.css";

// One opt-out across conversations and windows on this client.
const dismissalKey = "ramulus.christmas.dismissed";
const listeners = new Set<() => void>();
let dismissedInMemory = false;
let midnight: number | undefined;

// Recompute local midnights on resume in case the time zone changed.
function christmas2026() {
  const now = Date.now();
  const start = new Date(2026, 11, 24).getTime();
  const end = new Date(2026, 11, 26).getTime();
  return { active: now >= start && now < end, nextChange: (now < start ? start : end) - now };
}

function isVisible() {
  if (dismissedInMemory || !christmas2026().active) return false;
  try {
    return localStorage.getItem(dismissalKey) !== "1";
  } catch {
    return false;
  }
}

function refresh() {
  window.clearTimeout(midnight);
  const { nextChange } = christmas2026();
  // Bound long waits to avoid timer overflow, and stop scheduling after Dec 25.
  if (nextChange > 0) midnight = window.setTimeout(refresh, Math.min(nextChange, 86_400_000));
  for (const notify of listeners) notify();
}

function onStorage(event: StorageEvent) {
  if (event.key === dismissalKey || event.key === null) refresh();
}

function subscribe(notify: () => void) {
  if (listeners.size === 0) {
    refresh();
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
  }
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
    if (listeners.size > 0) return;
    window.clearTimeout(midnight);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("pageshow", refresh);
    window.removeEventListener("focus", refresh);
    document.removeEventListener("visibilitychange", refresh);
  };
}

function dismiss() {
  try {
    localStorage.setItem(dismissalKey, "1");
  } catch {
    // A full storage quota must not prevent dismissal in this window.
    dismissedInMemory = true;
  }
  refresh();
}

function Holly() {
  return (
    <g fill="var(--fir)">
      <path d="M0 0Q-6 0-11-6Q-7-6-9-13Q-4-10-2-13Q2-7 0 0" />
      <path d="M0 0Q4-8 11-8Q10-5 16-4Q11-2 13 1Q6 4 0 0" />
      <path d="M0 0Q-7-6-15-3Q-13 0-19 2Q-13 2-14 5Q-5 6 0 0" opacity=".78" />
      <g fill="var(--berry)" stroke="var(--raised)" strokeWidth=".6">
        <circle cx="-3" cy="-1" r="3.3" />
        <circle cx="2" cy="-3" r="3" />
        <circle cx="2" cy="2" r="3.4" />
      </g>
    </g>
  );
}

function Stars() {
  return (
    <g fill="var(--gold)">
      <path d="M0 0Q1 6 5 7Q1 8 0 14Q-1 8-5 7Q-1 6 0 0M26 12q.6 4 4 5q-3.4 1-4 5q-.6-4-4-5q3.4-1 4-5" />
      <circle cx="14" cy="4" r="1.6" />
      <circle cx="44" cy="13" r="1.3" />
    </g>
  );
}

export const ChristmasTrim = memo(function ChristmasTrim() {
  const t = useT();
  const visible = useSyncExternalStore(subscribe, isVisible, () => false);
  if (!visible) return null;
  const label = t("composer.dismissChristmas");
  return (
    <div className="christmas-trim">
      <svg aria-hidden="true" viewBox="0 0 148 48" preserveAspectRatio="xMinYMax meet">
        <g transform="translate(22 41) rotate(-10)">
          <Holly />
        </g>
        <g transform="translate(98 15)">
          <Stars />
        </g>
        {/* A snowman peeking over the rim, with a folded hat and two mittens. */}
        <g transform="rotate(-8 55 32)" strokeLinejoin="round">
          <ellipse cx="55" cy="31" rx="16" ry="13" fill="var(--snow)" stroke="var(--frost)" />
          <path d="M39 22Q44-4 64 6Q71 9 76 17Q68 13 65 16L70 22Z" fill="var(--berry)" />
          <path d="M65 16Q62 12 57 11Q62 11 68 15Z" fill="var(--ink)" opacity=".18" />
          <g stroke="var(--frost)" fill="var(--snow)">
            <circle cx="76" cy="17" r="4.7" />
            <path d="M39 18Q54 13 70 18C75 19 74 26 69 25Q54 21 40 25C35 27 34 20 39 18Z" />
          </g>
          <g fill="var(--ink)">
            <circle cx="50" cy="30" r="1.45" />
            <circle cx="62" cy="30" r="1.45" />
          </g>
          <path d="M55 34Q53 32 56 32L62 33Q57 36 55 34" fill="var(--gold)" />
          <path d="M53 37Q56 39 59 37" fill="none" stroke="var(--ink)" strokeLinecap="round" />
          <path d="M45 33h2M65 33h2" stroke="var(--berry)" strokeWidth="2.6" strokeLinecap="round" opacity=".35" />
        </g>
        <path d="M39 40Q55 45 71 39L72 44H39Z" fill="var(--fir)" />
        <path
          d="M31 43C31 35 40 35 41 40C45 38 46 43 42 45Q34 51 31 43M68 45C64 43 65 38 69 40C70 35 79 35 79 43Q76 51 68 45"
          fill="var(--berry)"
        />
      </svg>
      <svg aria-hidden="true" viewBox="0 0 110 48" preserveAspectRatio="xMaxYMax meet">
        <g transform="translate(49 17) scale(-1 1)">
          <Stars />
        </g>
        <g transform="translate(82 40) rotate(12)">
          <Holly />
        </g>
      </svg>
      <button
        type="button"
        className="ibtn"
        aria-label={label}
        data-tip={label}
        onMouseDown={(event) => event.preventDefault()}
        onClick={dismiss}
      >
        <Icon name="x" cls="sm" />
      </button>
    </div>
  );
});
