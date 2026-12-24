/** Read the same timeline as CSS, including themes that express durations in seconds. */
export function motionTime(style: CSSStyleDeclaration, token: string, fallback: number) {
  const time = style.getPropertyValue(token).trim();
  const ms = Number.parseFloat(time) * (time.endsWith("ms") ? 1 : 1000);
  return Number.isFinite(ms) ? ms : fallback;
}

/** CSS pixels per millisecond. A stationary finger must not retain an earlier fling. */
export function releaseVelocity(velocity: number, idleMs: number) {
  const decay = Math.max(0, Math.min(1, (100 - idleMs) / 80));
  return Math.max(-4, Math.min(4, velocity)) * decay;
}

/** Use the remaining fraction of travel and only momentum toward the destination.
 * Match the initial slope to finger velocity, then reach the edge at rest without overshoot. */
export function releaseTiming(
  style: CSSStyleDeclaration,
  delta: number,
  travel: number,
  velocity: number,
  exiting: boolean,
) {
  const distance = Math.abs(delta);
  const speed = Math.max(0, Math.sign(delta) * velocity);
  const max = exiting ? motionTime(style, "--motion-sheet-exit", 220) : motionTime(style, "--motion-sheet", 300);
  const min = Math.min(max, motionTime(style, "--motion-feedback", 120));
  const fraction = Math.min(1, distance / Math.max(1, travel));
  const coast = min + (max - min) * Math.sqrt(fraction);
  const duration = Math.round(Math.max(min, coast / (1 + 0.24 * speed)));
  const slope = (speed * duration) / Math.max(1, distance);
  const easing =
    slope < 0.1
      ? style.getPropertyValue("--ease-standard").trim() || "ease-out"
      : `cubic-bezier(0.24, ${Math.min(0.85, slope * 0.24).toFixed(3)}, 0.2, 1)`;
  return { duration, easing };
}
