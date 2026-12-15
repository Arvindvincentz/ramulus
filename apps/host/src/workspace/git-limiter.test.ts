import { describe, expect, it } from "vitest";
import { GitCommandLimiter } from "./git-limiter.ts";

describe("GitCommandLimiter", () => {
  it("bounds concurrent executions, cancels queued tasks on AbortSignal, and tracks wait/exec latency", async () => {
    const limiter = new GitCommandLimiter({ maxConcurrent: 2 });
    let running = 0;
    let maxRunning = 0;
    const releases: Array<() => void> = [];

    const startTask = (label: string, signal?: AbortSignal) =>
      limiter.run(async () => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await new Promise<void>((resolve) => {
          releases.push(() => {
            running -= 1;
            resolve();
          });
        });
        return label;
      }, signal);

    const p1 = startTask("t1");
    const p2 = startTask("t2");
    const abortCtrl = new AbortController();
    const pAborted = startTask("aborted", abortCtrl.signal);
    const p3 = startTask("t3");

    expect(limiter.getMetrics().active).toBe(2);
    expect(limiter.getMetrics().queued).toBe(2);
    expect(limiter.getMetrics().peakQueued).toBe(2);

    // Abort the queued task before it ever acquires a slot.
    abortCtrl.abort(new Error("cancelled"));
    await expect(pAborted).rejects.toThrow("cancelled");
    expect(limiter.getMetrics().queued).toBe(1);
    expect(limiter.getMetrics().totalAborted).toBe(1);

    // Release first slot -> t3 should enter without exceeding maxConcurrent=2.
    releases.shift()?.();
    await expect(p1).resolves.toBe("t1");
    await new Promise((r) => setTimeout(r, 10));
    expect(maxRunning).toBe(2);

    while (releases.length > 0) releases.shift()?.();
    await expect(p2).resolves.toBe("t2");
    await expect(p3).resolves.toBe("t3");

    const metrics = limiter.getMetrics();
    expect(metrics.active).toBe(0);
    expect(metrics.queued).toBe(0);
    expect(metrics.totalStarted).toBe(3);
    expect(metrics.totalCompleted).toBe(3);
    expect(metrics.queueWait.count).toBe(3);
    expect(metrics.execution.count).toBe(3);
  });

  it("handles 20 concurrent callers with mid-queue aborts without exceeding maxConcurrent or leaking slots", async () => {
    const limiter = new GitCommandLimiter({ maxConcurrent: 4 });
    let activeNow = 0;
    let peakActive = 0;

    const tasks = Array.from({ length: 20 }, (_, i) => {
      const ctrl = new AbortController();
      const promise = limiter.run(async () => {
        activeNow += 1;
        peakActive = Math.max(peakActive, activeNow);
        await new Promise((r) => setTimeout(r, 15));
        activeNow -= 1;
        return i;
      }, ctrl.signal);
      if (i >= 10 && i < 15) ctrl.abort(new Error(`abort-${i}`));
      return { i, promise };
    });

    const settled = await Promise.allSettled(tasks.map((t) => t.promise));
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");
    expect(peakActive).toBeLessThanOrEqual(4);
    expect(fulfilled.length).toBe(15);
    expect(rejected.length).toBe(5);
    const m = limiter.getMetrics();
    expect(m.active).toBe(0);
    expect(m.queued).toBe(0);
    expect(m.totalAborted).toBe(5);
    expect(m.totalCompleted).toBe(15);
  });
});
