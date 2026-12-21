import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LegacyDownloadCredits } from "./legacy-download.ts";

const BLOCK = 64 * 1024;
const FILE = 4 * 1024 * 1024;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe("legacy WebSocket download credits", () => {
  it("keeps credit for consumed bytes only and derives the silence guard from observed delivery time", () => {
    const group = new LegacyDownloadCredits();
    const send = vi.fn();
    const file = group.open(FILE, 150, send);
    file.received(BLOCK);
    vi.advanceTimersByTime(131);
    file.received(BLOCK);
    file.consumed(2 * BLOCK);
    expect(group.pacing).toBe(true);
    vi.advanceTimersByTime(131);
    expect(send).not.toHaveBeenCalled();
    file.received(BLOCK);
    vi.advanceTimersByTime(285);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledExactlyOnceWith(2 * BLOCK);
    vi.advanceTimersByTime(2000);
    expect(send).toHaveBeenCalledOnce();
    file.close();
    expect(group.pacing).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("releases a stuck opening, bounds queued requests and forgets a cancelled flow", async () => {
    const group = new LegacyDownloadCredits();
    expect(group.before(1)).toBeUndefined();
    const granted = vi.fn();
    const next = group.before(3)?.then(granted);
    await vi.advanceTimersByTimeAsync(399);
    expect(granted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await next;
    expect(granted).toHaveBeenCalledOnce();
    const send = vi.fn();
    const flow = group.open(FILE, 80, send);
    group.release(3);
    // A slow producer never writes the first block.
    const queued = group.before(5)?.then(granted);
    await vi.advanceTimersByTimeAsync(2999);
    expect(granted).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await queued;
    expect(granted).toHaveBeenCalledTimes(2);
    flow.received(BLOCK);
    vi.advanceTimersByTime(100);
    flow.received(BLOCK);
    flow.consumed(2 * BLOCK);
    flow.close();
    flow.consumed(2 * BLOCK);
    expect(vi.getTimerCount()).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
  it("rotates eligible consumers and preserves grants when a sibling has stopped reading", () => {
    const group = new LegacyDownloadCredits();
    const sends: number[] = [];
    const first = group.open(FILE, 80, () => sends.push(1));
    const unread = group.open(FILE, 80, () => sends.push(2));
    const last = group.open(FILE, 80, () => sends.push(3));
    for (let n = 0; n < 4; n++) {
      for (const flow of [first, unread, last]) {
        flow.received(BLOCK);
        vi.advanceTimersByTime(20);
      }
    }
    first.consumed(BLOCK * 4);
    last.consumed(BLOCK * 4);
    vi.advanceTimersByTime(1000);
    expect(sends).toEqual([1, 3, 1, 3]);
    first.close();
    unread.close();
    last.close();
    expect(vi.getTimerCount()).toBe(0);
  });
  it("immediately admits queued work on a fast sample and expires the session hint", async () => {
    const group = new LegacyDownloadCredits();
    const send = vi.fn();
    const file = group.open(FILE, 140, send);
    const admitted = vi.fn();
    const pending = group.before(1)?.then(admitted);
    file.received(BLOCK);
    vi.advanceTimersByTime(5);
    file.received(BLOCK);
    file.consumed(2 * BLOCK);
    await pending;
    expect(admitted).toHaveBeenCalledOnce();
    expect(group.pacing).toBe(false);
    expect(send).toHaveBeenCalledExactlyOnceWith(2 * BLOCK);
    file.close();
    expect(group.before(3)).toBeUndefined();
    expect(group.before(5)).toBeUndefined();
    vi.advanceTimersByTime(15000);
    expect(group.before(7)).toBeUndefined();
    const waiting = group.before(9);
    expect(waiting).toBeInstanceOf(Promise);
    group.release(7);
    await waiting;
    group.release(9);
    expect(vi.getTimerCount()).toBe(0);
  });
});
