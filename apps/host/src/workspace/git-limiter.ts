// Global bounded concurrency limiter and latency telemetry for Host `git` subprocesses.
// Prevents simultaneous workspace/worktree refreshes from spawning unbounded git processes
// that starve interactive terminals, SSE streams, and libuv's shared threadpool.

export interface LatencySummary {
  readonly count: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface GitLimiterMetrics {
  readonly maxConcurrent: number;
  readonly active: number;
  readonly queued: number;
  readonly peakQueued: number;
  readonly totalStarted: number;
  readonly totalCompleted: number;
  readonly totalAborted: number;
  readonly queueWait: LatencySummary;
  readonly execution: LatencySummary;
}

const MAX_SAMPLES = 128;

function summarizeSamples(samples: readonly number[]): LatencySummary {
  if (samples.length === 0) {
    return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))] ?? 0;
  return {
    count: sorted.length,
    p50Ms: Math.round(at(0.5) * 100) / 100,
    p95Ms: Math.round(at(0.95) * 100) / 100,
    maxMs: Math.round((sorted[sorted.length - 1] ?? 0) * 100) / 100,
  };
}

function pushSample(buf: number[], value: number): void {
  if (!Number.isFinite(value) || value < 0) return;
  if (buf.length >= MAX_SAMPLES) buf.shift();
  buf.push(value);
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "The operation was aborted");
  err.name = "AbortError";
  return err;
}

interface Waiter {
  enqueuedAt: number;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
  resolve: () => void;
  reject: (err: Error) => void;
}

export class GitCommandLimiter {
  private readonly maxConcurrent: number;
  private readonly now: () => number;
  private active = 0;
  private readonly queue: Waiter[] = [];
  private peakQueued = 0;
  private totalStarted = 0;
  private totalCompleted = 0;
  private totalAborted = 0;
  private readonly queueWaitSamples: number[] = [];
  private readonly execSamples: number[] = [];

  constructor(options: { maxConcurrent?: number; now?: () => number } = {}) {
    const envCap = Number.parseInt(process.env.RAMULUS_GIT_MAX_CONCURRENCY ?? "", 10);
    const defaultCap = Number.isFinite(envCap) && envCap >= 1 && envCap <= 32 ? envCap : 4;
    this.maxConcurrent = Math.max(1, Math.min(32, Math.floor(options.maxConcurrent ?? defaultCap)));
    this.now = options.now ?? (() => performance.now());
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      this.totalAborted += 1;
      throw abortError(signal);
    }

    const waitStart = this.now();
    await this.acquire(signal);
    if (signal?.aborted) {
      this.totalAborted += 1;
      this.release();
      throw abortError(signal);
    }
    const waitMs = Math.max(0, this.now() - waitStart);
    pushSample(this.queueWaitSamples, waitMs);

    this.totalStarted += 1;
    const execStart = this.now();
    try {
      return await task();
    } finally {
      const execMs = Math.max(0, this.now() - execStart);
      pushSample(this.execSamples, execMs);
      this.totalCompleted += 1;
      this.release();
    }
  }

  getMetrics(): GitLimiterMetrics {
    return {
      maxConcurrent: this.maxConcurrent,
      active: this.active,
      queued: this.queue.length,
      peakQueued: this.peakQueued,
      totalStarted: this.totalStarted,
      totalCompleted: this.totalCompleted,
      totalAborted: this.totalAborted,
      queueWait: summarizeSamples(this.queueWaitSamples),
      execution: summarizeSamples(this.execSamples),
    };
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        enqueuedAt: this.now(),
        signal,
        onAbort: undefined,
        resolve,
        reject,
      };
      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            this.totalAborted += 1;
            reject(abortError(signal));
          }
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.queue.push(waiter);
      if (this.queue.length > this.peakQueued) {
        this.peakQueued = this.queue.length;
      }
    });
  }

  private release(): void {
    const next = this.queue.shift();
    if (!next) {
      this.active = Math.max(0, this.active - 1);
      return;
    }
    if (next.signal && next.onAbort) {
      next.signal.removeEventListener("abort", next.onAbort);
    }
    if (next.signal?.aborted) {
      this.totalAborted += 1;
      next.reject(abortError(next.signal));
      this.release();
      return;
    }
    next.resolve();
  }
}

export const hostGitLimiter = new GitCommandLimiter();
