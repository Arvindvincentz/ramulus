import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UploadPacer } from "./upload-pacer.ts";

const data = 24 * 1024;
const signal = new AbortController().signal;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

function feedback(pacer: UploadPacer, age: number, bytes = 128 * 1024) {
  for (let n = 0; n < 4; n++) {
    vi.advanceTimersByTime(125);
    pacer.grant(bytes, performance.now() - age, data);
  }
}
describe("WebSocket upload spacing", () => {
  it.each(["unknown", "fast", "fresh", "expired"] as const)("skips pacing when evidence is %s", (scenario) => {
    const pacer = new UploadPacer();
    if (scenario !== "unknown") pacer.sample(140);
    if (scenario === "expired") vi.advanceTimersByTime(61000);
    pacer.start();
    feedback(pacer, scenario === "fresh" ? 170 : 360, scenario === "fast" ? 2 * 1024 * 1024 : undefined);
    expect(pacer.wait(data, signal)).toBeUndefined();
    expect(pacer.wait(data, signal)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("paces only after sustained queueing, honors cancellation, and drops debt on a new group", async () => {
    const pacer = new UploadPacer();
    pacer.sample(80);
    pacer.start();
    feedback(pacer, 360);
    expect(pacer.wait(data, signal)).toBeUndefined();
    const stop = new AbortController();
    const waiting = pacer.wait(data, stop.signal);
    expect(waiting).toBeInstanceOf(Promise);
    stop.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(vi.getTimerCount()).toBe(0);
    const finished = vi.fn();
    const sibling = pacer.wait(data, signal)?.then(finished);
    await vi.advanceTimersByTimeAsync(2);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    await sibling;
    expect(finished).toHaveBeenCalledOnce();
    pacer.start();
    expect(pacer.wait(data, signal)).toBeUndefined();
    expect(pacer.wait(data, signal)).toBeUndefined();
  });

  it("uses a recent idle reference and increases the rate as a queue drains", async () => {
    const pacer = new UploadPacer();
    for (const rtt of [20, 100, 110, 105]) pacer.sample(rtt);
    pacer.start();
    feedback(pacer, 145);
    expect(pacer.wait(data, signal)).toBeUndefined();
    expect(pacer.wait(data, signal)).toBeUndefined();
    feedback(pacer, 380);
    const gap = async () => {
      const start = performance.now();
      expect(pacer.wait(data, signal)).toBeUndefined();
      const measured = pacer.wait(data, signal)?.then(() => performance.now() - start);
      await vi.advanceTimersByTimeAsync(200);
      return measured;
    };
    const congested = await gap();
    feedback(pacer, 110);
    const recovered = await gap();
    expect(congested).toBeGreaterThan(0);
    expect(recovered).toBeLessThan(congested ?? 0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
