// Zero-latency local cursor prediction & authoritative remote reconciliation
// for high-RTT / remote Host desktop sessions.
//
// Invariants:
// - Never activates on low-latency local loopback sessions (!isRemote && rttMs < 35)
//   so local control never displays a redundant reticle.
// - During active remote control, updates the predicted coordinate at 0 ms local pointer
//   cadence and smoothly reconciles / fades out as soon as authoritative remote `cursor.pose`
//   converges within `CONVERGENCE_EPSILON_NORM` or after `IDLE_FADE_MS` of stillness.

import type { ComputerPointerButton } from "@ramulus/core";

/** RTT threshold (ms) above which local cursor prediction activates automatically. */
export const CURSOR_PREDICTION_RTT_THRESHOLD_MS = 35;

/** Normalized Euclidean distance below which authoritative remote pose is considered caught up. */
export const CURSOR_CONVERGENCE_EPSILON_NORM = 0.004;

/** Idle duration (ms) after the last local pointer move before fading out the predicted reticle. */
export const CURSOR_PREDICTION_IDLE_MS = 450;

/** Smooth fade-out duration (ms) once idle or converged. */
export const CURSOR_PREDICTION_FADE_MS = 160;

/** Tactile predicted click ripple lifetime (ms). */
export const CURSOR_PREDICTION_RIPPLE_MS = 280;

export interface PredictedCursorSample {
  visible: boolean;
  nx: number;
  ny: number;
  opacity: number;
  pressed: boolean;
  driftNorm: number;
}

export interface PredictedClickRipple {
  id: number;
  nx: number;
  ny: number;
  kind: "left" | "double" | "right";
  createdAtMs: number;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function shouldEnableCursorPrediction(params: {
  interactive: boolean;
  isRemoteHost?: boolean | undefined;
  rttMs?: number | null | undefined;
  suppressForLocalVectorCursor?: boolean | undefined;
}): boolean {
  if (!params.interactive || params.suppressForLocalVectorCursor) return false;
  if (params.isRemoteHost) return true;
  return (
    typeof params.rttMs === "number" &&
    Number.isFinite(params.rttMs) &&
    params.rttMs >= CURSOR_PREDICTION_RTT_THRESHOLD_MS
  );
}

export class CursorPredictor {
  private localNx = 0.5;
  private localNy = 0.5;
  private hasLocal = false;
  private lastLocalAtMs = -Infinity;
  private pressed = false;

  private remoteNx = 0.5;
  private remoteNy = 0.5;
  private hasRemote = false;
  private lastRemoteAtMs = -Infinity;

  private convergedAtMs: number | null = null;
  private nextRippleId = 1;
  private ripples: PredictedClickRipple[] = [];

  reset(): void {
    this.hasLocal = false;
    this.lastLocalAtMs = -Infinity;
    this.pressed = false;
    this.hasRemote = false;
    this.lastRemoteAtMs = -Infinity;
    this.convergedAtMs = null;
    this.ripples = [];
  }

  updateLocalPointer(nx: number, ny: number, nowMs: number): void {
    this.localNx = clamp01(nx);
    this.localNy = clamp01(ny);
    this.hasLocal = true;
    this.lastLocalAtMs = nowMs;
    // Re-check divergence immediately so moving away from a converged remote pose wakes the reticle.
    if (this.hasRemote && this.currentDrift() > CURSOR_CONVERGENCE_EPSILON_NORM) {
      this.convergedAtMs = null;
    }
  }

  setPressed(pressed: boolean, nowMs: number): void {
    this.pressed = pressed;
    if (pressed) {
      this.lastLocalAtMs = nowMs;
      this.convergedAtMs = null;
    }
  }

  recordRemotePose(nx: number, ny: number, nowMs: number): void {
    this.remoteNx = clamp01(nx);
    this.remoteNy = clamp01(ny);
    this.hasRemote = true;
    this.lastRemoteAtMs = nowMs;
    if (this.hasLocal && !this.pressed && this.currentDrift() <= CURSOR_CONVERGENCE_EPSILON_NORM) {
      this.convergedAtMs ??= nowMs;
    } else {
      this.convergedAtMs = null;
    }
  }

  recordClick(
    nx: number,
    ny: number,
    button: ComputerPointerButton,
    clickCount: 1 | 2 | 3,
    nowMs: number,
  ): PredictedClickRipple {
    const cx = clamp01(nx);
    const cy = clamp01(ny);
    this.updateLocalPointer(cx, cy, nowMs);
    const kind: PredictedClickRipple["kind"] = button === "right" ? "right" : clickCount >= 2 ? "double" : "left";
    const ripple: PredictedClickRipple = {
      id: this.nextRippleId++,
      nx: cx,
      ny: cy,
      kind,
      createdAtMs: nowMs,
    };
    this.ripples = [
      ...this.ripples.filter((r) => nowMs - r.createdAtMs < CURSOR_PREDICTION_RIPPLE_MS).slice(-5),
      ripple,
    ];
    return ripple;
  }

  activeRipples(nowMs: number): PredictedClickRipple[] {
    this.ripples = this.ripples.filter((r) => nowMs - r.createdAtMs < CURSOR_PREDICTION_RIPPLE_MS);
    return this.ripples;
  }

  private currentDrift(): number {
    if (!this.hasLocal || !this.hasRemote) return 1;
    return Math.hypot(this.localNx - this.remoteNx, this.localNy - this.remoteNy);
  }

  sample(params: {
    nowMs: number;
    interactive: boolean;
    isRemoteHost?: boolean | undefined;
    rttMs?: number | null | undefined;
    suppressForLocalVectorCursor?: boolean | undefined;
  }): PredictedCursorSample {
    const enabled = shouldEnableCursorPrediction(params);
    if (!enabled || !this.hasLocal) {
      return { visible: false, nx: this.localNx, ny: this.localNy, opacity: 0, pressed: false, driftNorm: 0 };
    }

    const { nowMs } = params;
    const driftNorm = this.hasRemote ? this.currentDrift() : 1;

    // If authoritative remote pose caught up while not actively dragging, smoothly fade out.
    if (
      !this.pressed &&
      this.hasRemote &&
      this.lastRemoteAtMs >= this.lastLocalAtMs &&
      driftNorm <= CURSOR_CONVERGENCE_EPSILON_NORM
    ) {
      this.convergedAtMs ??= nowMs;
      const elapsed = Math.max(0, nowMs - this.convergedAtMs);
      if (elapsed >= CURSOR_PREDICTION_FADE_MS) {
        return { visible: false, nx: this.localNx, ny: this.localNy, opacity: 0, pressed: false, driftNorm };
      }
      return {
        visible: true,
        nx: this.localNx,
        ny: this.localNy,
        opacity: Number((1 - elapsed / CURSOR_PREDICTION_FADE_MS).toFixed(3)),
        pressed: false,
        driftNorm,
      };
    }

    // Idle timeout fade-out so stationary pointers never clutter the desktop view.
    const idleMs = Math.max(0, nowMs - this.lastLocalAtMs);
    if (!this.pressed && idleMs >= CURSOR_PREDICTION_IDLE_MS) {
      const fadeElapsed = idleMs - CURSOR_PREDICTION_IDLE_MS;
      if (fadeElapsed >= CURSOR_PREDICTION_FADE_MS) {
        return { visible: false, nx: this.localNx, ny: this.localNy, opacity: 0, pressed: false, driftNorm };
      }
      return {
        visible: true,
        nx: this.localNx,
        ny: this.localNy,
        opacity: Number((1 - fadeElapsed / CURSOR_PREDICTION_FADE_MS).toFixed(3)),
        pressed: false,
        driftNorm,
      };
    }

    // Scale reticle subtly with RTT/drift so tiny 5ms hops stay quiet while 80ms+ drags feel crisp.
    const rttBoost =
      typeof params.rttMs === "number" && Number.isFinite(params.rttMs)
        ? Math.min(1, Math.max(0.65, params.rttMs / 100))
        : 0.85;
    return {
      visible: true,
      nx: this.localNx,
      ny: this.localNy,
      opacity: this.pressed ? 1 : Number(rttBoost.toFixed(3)),
      pressed: this.pressed,
      driftNorm,
    };
  }
}
