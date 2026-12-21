import { afterEach, describe, expect, it, vi } from "vitest";
import { watchHostNetwork } from "./network-watch.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("Peer Host interface monitoring", () => {
  it("switches cadence for active peers and emits only changes, including sleep", () => {
    vi.useFakeTimers();
    let fast = true;
    let network = "wifi";
    const reader = vi.fn(() => network);
    const notify = vi.fn();
    const stop = watchHostNetwork(() => fast, notify, reader);
    try {
      vi.advanceTimersByTime(3000);
      expect(reader).toHaveBeenCalledTimes(2);
      expect(notify).not.toHaveBeenCalled();
      network = "vpn";
      fast = false;
      vi.advanceTimersByTime(3000);
      expect(notify).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(14999);
      expect(reader).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(1);
      expect(reader).toHaveBeenCalledTimes(4);
      expect(notify).toHaveBeenCalledOnce();
      vi.setSystemTime(Date.now() + 12_000);
      vi.advanceTimersByTime(15000);
      expect(notify).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
    expect(vi.getTimerCount()).toBe(0);
  });
  it("ignores an enumeration failure and samples again", () => {
    vi.useFakeTimers();
    const reader = vi
      .fn(() => "ethernet")
      .mockReturnValueOnce("wifi")
      .mockImplementationOnce(() => {
        throw new Error("not available");
      });
    const notify = vi.fn();
    const stop = watchHostNetwork(() => true, notify, reader);
    try {
      vi.advanceTimersByTime(3000);
      expect(notify).not.toHaveBeenCalled();
      vi.advanceTimersByTime(3000);
      expect(notify).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });
});
