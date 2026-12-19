import { afterEach, describe, expect, it, vi } from "vitest";
import { createHolderIdleTimer } from "./holder-idle.ts";

describe("Holder idle timeout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries an ignored notice and rechecks for work before exiting on detach", () => {
    vi.useFakeTimers();
    let empty = true;
    const requestDetach = vi.fn(() => true);
    const exit = vi.fn();
    const timer = createHolderIdleTimer({ idleExitMs: 100, empty: () => empty, requestDetach, exit });
    timer.refreshIdleTimer();
    vi.advanceTimersByTime(200);
    expect(requestDetach).toHaveBeenCalledTimes(2);
    expect(exit).not.toHaveBeenCalled();
    empty = false;
    timer.onClientDetached();
    vi.advanceTimersByTime(200);
    expect(exit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    empty = true;
    requestDetach.mockReturnValue(false);
    timer.refreshIdleTimer();
    vi.advanceTimersByTime(100);
    expect(exit).toHaveBeenCalledOnce();
  });

  it("keeps zero timeout disabled even after a client disconnects", () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    const timer = createHolderIdleTimer({ idleExitMs: 0, empty: () => true, requestDetach: () => false, exit });
    timer.refreshIdleTimer();
    timer.onClientDetached();
    expect(vi.getTimerCount()).toBe(0);
    expect(exit).not.toHaveBeenCalled();
  });
});
