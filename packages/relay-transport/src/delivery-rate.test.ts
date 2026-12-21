import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeliveryRate, DuplexPacer, decodeCredit, encodeCredit } from "./delivery-rate.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("delivery rate on simultaneous Relay transfers", () => {
  it("preserves the original four bytes and accepts a bounded rate only if negotiated", () => {
    const plain = encodeCredit(131072);
    const extended = encodeCredit(131072, 1234);
    expect([...plain]).toEqual([0, 2, 0, 0]);
    expect(extended.slice(0, 4)).toEqual(plain);
    expect(decodeCredit(plain, false)?.bytes).toBe(131072);
    expect(decodeCredit(plain, true)?.rate).toBeUndefined();
    expect(decodeCredit(extended, false)).toBeUndefined();
    expect(decodeCredit(extended, true)).toEqual({ bytes: 131072, rate: 1234 });
    expect(decodeCredit(encodeCredit(1, 0), true)).toEqual({ bytes: 1, rate: 0 });
    const offset = new Uint8Array(20);
    offset.set(extended, 5);
    expect(decodeCredit(offset.subarray(5, 13), true)?.rate).toBe(1234);
    for (const length of [0, 1, 3, 5, 6, 7, 9, 12]) expect(decodeCredit(new Uint8Array(length), true)).toBeUndefined();
    expect(decodeCredit(encodeCredit(128, 65537), true)).toBeUndefined();
  });
  it("samples received bytes across streams, filters one burst and expires after idle", () => {
    const rate = new DeliveryRate();
    const batch = 192 * 1024;
    rate.record(4096);
    vi.advanceTimersByTime(192);
    rate.record(batch / 4);
    expect(rate.rate).toBe(0);
    rate.record((batch * 3) / 4);
    expect(rate.rate).toBe(1024);
    rate.record(batch);
    expect(rate.rate).toBe(1024);
    for (let n = 0; n < 7; n++) {
      vi.advanceTimersByTime(384);
      rate.record(batch);
    }
    expect(rate.rate).toBe(512);
    vi.advanceTimersByTime(1001);
    expect(rate.rate).toBe(0);
    rate.record(4096);
    expect(rate.rate).toBe(0);
    rate.record(batch);
    expect(rate.rate).toBe(65536);
  });
  it("bounds the flight despite compressed credits and never retains a slow schedule after expiry", async () => {
    const pacing = new DuplexPacer();
    expect(pacing.active).toBe(false);
    expect(pacing.feedback(0, undefined, Infinity)).toBe(512 * 1024);
    for (let n = 0; n < 20; n++) {
      expect(pacing.feedback(1000, undefined, 90)).toBeLessThanOrEqual(400 * 1024);
    }
    const signal = new AbortController().signal;
    expect(pacing.wait(48000, signal)).toBeUndefined();
    const done = vi.fn();
    const pending = pacing.wait(48000, signal)?.then(done);
    await vi.advanceTimersByTimeAsync(46);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3);
    await pending;
    expect(done).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1200);
    expect(pacing.active).toBe(false);
    expect(pacing.feedback(0, undefined, Infinity)).toBe(512 * 1024);
    expect(pacing.wait(48000, signal)).toBeUndefined();
    // A short RTT no longer needs the maximum flight at this rate.
    expect(pacing.feedback(65536, undefined, 10)).toBe(65536 * (10 + 28) + 96 * 1024);
    expect(pacing.feedback(65536, undefined, 100)).toBe(4 * 1024 * 1024);
    expect(pacing.wait(48000, signal)).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("keeps the established rate across one stall but reacts to a sustained step down", () => {
    const meter = new DeliveryRate();
    meter.record(1024);
    const sample = (ms: number) => {
      vi.advanceTimersByTime(ms);
      meter.record(192 * 1024);
      return meter.rate;
    };
    for (let i = 0; i < 6; i++) expect(sample(48)).toBe(4096);
    expect(sample(384)).toBe(4096);
    expect(sample(48)).toBe(4096);
    expect(sample(384)).toBe(4096);
    expect(sample(384)).toBe(512);
    expect(sample(48)).toBe(512);
    expect(sample(48)).toBe(4096);
  });

  it("uses the idle RTT and allows extra time only for an independently slow return path", () => {
    const pacer = new DuplexPacer();
    const short = pacer.feedback(3750, undefined, 80, 3750);
    const long = pacer.feedback(3750, undefined, 150, 3750);
    const unknown = pacer.feedback(3750, undefined, Infinity, 3750);
    expect(short).toBeLessThan(long);
    expect(long).toBeLessThan(unknown);
    // Both directions falling at once must not inflate the budget.
    expect(pacer.feedback(3750, undefined, 80, 500)).toBe(short);
    const asymmetric = new DuplexPacer().feedback(3750, undefined, 80, 500);
    expect(asymmetric).toBeGreaterThan(short);
    expect(asymmetric).toBeLessThanOrEqual(unknown);
    vi.advanceTimersByTime(1201);
    expect(pacer.feedback(3750, undefined, 80, 500)).toBe(asymmetric);
  });

  it("drains an old flight even before updated rate reports reach the sender", () => {
    const pacer = new DuplexPacer();
    const normal = pacer.feedback(4000, undefined, 120);
    vi.advanceTimersByTime(500);
    const delayed = pacer.feedback(4000, { at: 0, bytes: 48000 }, 120);
    expect(delayed).toBeLessThan(normal);
    expect(delayed).toBe(480000);
    expect(pacer.feedback(4000, { at: 360, bytes: 48000 }, 120)).toBe(normal);
    expect(pacer.feedback(1, { at: 0, bytes: 32768 }, 120)).toBe(128 * 1024);
  });

  it("probes the previous capacity after a queue drains, then forgets it on idle", async () => {
    const paced = new DuplexPacer();
    const signal = new AbortController().signal;
    paced.feedback(4000, undefined, 120);
    vi.advanceTimersByTime(300);
    paced.feedback(1000, { at: 0, bytes: 48000 }, 120);
    vi.advanceTimersByTime(300);
    const recovering = paced.feedback(1000, { at: 460, bytes: 48000 }, 120);
    expect(recovering).toBeGreaterThan(288 * 1024);
    expect(paced.wait(48000, signal)).toBeUndefined();
    const sent = vi.fn();
    void paced.wait(48000, signal)?.then(sent);
    await vi.advanceTimersByTimeAsync(20);
    expect(sent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4);
    expect(sent).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1200);
    expect(paced.feedback(1000, undefined, 120)).toBe(288 * 1024);
    expect(paced.wait(48000, signal)).toBeUndefined();
    void paced.wait(48000, signal)?.then(sent);
    await vi.advanceTimersByTimeAsync(30);
    expect(sent).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(20);
    expect(sent).toHaveBeenCalledTimes(2);
  });

  it("does not multiply a recovered delivery rate by a stale probe gain", async () => {
    const paced = new DuplexPacer();
    const steady = paced.feedback(4000, undefined, 120);
    vi.advanceTimersByTime(300);
    paced.feedback(1000, { at: 0, bytes: 48000 }, 120);
    vi.advanceTimersByTime(300);
    const probing = paced.feedback(1000, { at: 460, bytes: 48000 }, 120);
    expect(probing).toBeGreaterThan(288 * 1024);
    // A new sample arrives inside the recovery interval. The old peak
    // is the endpoint of the probe, not the base for another multiplier.
    expect(paced.feedback(4000, undefined, 120)).toBe(steady);
    const signal = new AbortController().signal;
    const sent = vi.fn();
    expect(paced.wait(48000, signal)).toBeUndefined();
    void paced.wait(48000, signal)?.then(sent);
    await vi.advanceTimersByTimeAsync(10);
    expect(sent).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3);
    expect(sent).toHaveBeenCalledOnce();
  });

  it("does not repeatedly reduce capacity when delivery follows the scheduled drain", () => {
    const paced = new DuplexPacer();
    const first = paced.feedback(4000, undefined, 120);
    let target = first;
    for (let n = 0; n < 6; n++) {
      const at = performance.now();
      vi.advanceTimersByTime(250);
      target = paced.feedback(4000 * 0.94 ** Math.min(n, 1), { at, bytes: 48000 }, 120);
    }
    expect(target).toBe(first);
    expect(paced.feedback(2000, undefined, 120)).toBeLessThan(target);
  });

  it("cancels a waiting file independently and bounds a near-zero delivery estimate", async () => {
    const pacing = new DuplexPacer();
    const stop = new AbortController();
    const signal = new AbortController().signal;
    expect(pacing.feedback(1, undefined, 100)).toBe(288 * 1024);
    expect(pacing.wait(58000, signal)).toBeUndefined();
    const cancelled = pacing.wait(58000, stop.signal);
    const completed = vi.fn();
    const sibling = pacing.wait(58000, signal)?.then(completed);
    stop.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(250);
    await sibling;
    expect(completed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
