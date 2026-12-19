// Maintains rolling window snapshots (reset every 5s so a single startup spike or OS sleep never
// permanently poisons `exceeds100msCount` or `maxMs`) and exposes a System Doctor health check.
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { DoctorCheckItem } from "@ramulus/core";

export interface EventLoopDelaySnapshot {
  readonly enabled: boolean;
  readonly resolutionMs: number;
  readonly sampleCount: number;
  readonly minMs: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly exceeds100msCount: number;
  readonly updatedAt: number;
}

const NS_PER_MS = 1_000_000;
const ROLLING_WINDOW_MS = 5_000;
const IDLE_AFTER_MS = 30_000;

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns <= 0) return 0;
  return Math.round((ns / NS_PER_MS) * 100) / 100;
}

export class EventLoopMonitor {
  private readonly resolutionMs: number;
  private readonly histogram: ReturnType<typeof monitorEventLoopDelay>;
  private enabled = false;
  private exceeds100msCount = 0;
  private pollTimer: NodeJS.Timeout | null = null;
  private lastWindowWallMs = 0;
  private lastCompletedSnapshot: EventLoopDelaySnapshot | null = null;
  private lastActivityMs = 0;
  private running = false;
  private hasWork: (() => boolean) | undefined;

  constructor(options: { resolutionMs?: number } = {}) {
    this.resolutionMs = Math.max(10, Math.min(250, Math.round(options.resolutionMs ?? 20)));
    this.histogram = monitorEventLoopDelay({ resolution: this.resolutionMs });
  }

  private captureHistogram(): EventLoopDelaySnapshot | null {
    const count = this.histogram.count;
    if (count <= 0) return null;
    return {
      enabled: this.enabled,
      resolutionMs: this.resolutionMs,
      sampleCount: count,
      minMs: nsToMs(this.histogram.min),
      meanMs: nsToMs(this.histogram.mean),
      p50Ms: nsToMs(this.histogram.percentile(50)),
      p95Ms: nsToMs(this.histogram.percentile(95)),
      p99Ms: nsToMs(this.histogram.percentile(99)),
      maxMs: nsToMs(this.histogram.max),
      exceeds100msCount: this.exceeds100msCount,
      updatedAt: Date.now(),
    };
  }

  start(hasWork?: () => boolean): void {
    this.running = true;
    this.hasWork = hasWork;
    this.noteActivity();
  }

  noteActivity(): void {
    if (!this.running) return;
    this.lastActivityMs = performance.now();
    if (this.enabled) return;
    this.enabled = true;
    this.lastWindowWallMs = Date.now();
    this.histogram.enable();
    // Roll the histogram every 5s so a single transient spike or OS sleep never poisons metrics forever.
    this.pollTimer = setInterval(() => {
      const nowWall = Date.now();
      const wallElapsed = nowWall - this.lastWindowWallMs;
      this.lastWindowWallMs = nowWall;
      const likelyOsSleep = wallElapsed > ROLLING_WINDOW_MS * 3;
      if (!likelyOsSleep && this.histogram.count > 0) {
        if (this.histogram.max / NS_PER_MS >= 100) {
          this.exceeds100msCount += 1;
        }
        this.lastCompletedSnapshot = this.captureHistogram();
      }
      this.histogram.reset();
      if (this.hasWork && performance.now() - this.lastActivityMs >= IDLE_AFTER_MS) {
        if (this.hasWork()) this.lastActivityMs = performance.now();
        else this.pause();
      }
    }, ROLLING_WINDOW_MS);
    this.pollTimer.unref?.();
  }

  stop(): void {
    this.running = false;
    this.hasWork = undefined;
    this.pause();
  }

  private pause(): void {
    if (!this.enabled) return;
    this.enabled = false;
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.histogram.disable();
    this.histogram.reset();
    this.lastCompletedSnapshot = null;
  }

  async prepareDiagnostics(): Promise<void> {
    this.noteActivity();
    if (this.enabled && !this.histogram.count && !this.lastCompletedSnapshot) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.resolutionMs * 2));
    }
  }

  reset(): void {
    this.histogram.reset();
    this.exceeds100msCount = 0;
    this.lastCompletedSnapshot = null;
  }

  snapshot(): EventLoopDelaySnapshot {
    const live = this.captureHistogram();
    if (live) return live;
    if (this.lastCompletedSnapshot) {
      return { ...this.lastCompletedSnapshot, enabled: this.enabled, exceeds100msCount: this.exceeds100msCount };
    }
    return {
      enabled: this.enabled,
      resolutionMs: this.resolutionMs,
      sampleCount: 0,
      minMs: 0,
      meanMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      exceeds100msCount: this.exceeds100msCount,
      updatedAt: Date.now(),
    };
  }

  toDoctorCheck(): DoctorCheckItem {
    const snap = this.snapshot();
    const status = snap.p99Ms >= 250 ? "warn" : "ok";
    return {
      id: "runtime.event_loop",
      category: "runtime",
      status,
      code: status === "ok" ? "runtime.event_loop.healthy" : "runtime.event_loop.lagging",
      detail: `p50 ${snap.p50Ms}ms · p99 ${snap.p99Ms}ms · max ${snap.maxMs}ms`,
      action: null,
      runtimeId: null,
    };
  }
}
