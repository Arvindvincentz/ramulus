import { afterEach, describe, expect, it, vi } from "vitest";
import { watchComputerFrames } from "./frame-recovery.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Computer first-frame recovery", () => {
  it("requests an early Live preview once and never paints a late one after recovery", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const showPreview = vi.fn((_signal: AbortSignal) => Promise.resolve());
    const requestKeyframe = vi.fn();
    const recovery = watchComputerFrames({ firstPreviewMs: 650, showPreview, requestKeyframe, onError: vi.fn() });
    try {
      recovery.wait();
      await vi.advanceTimersByTimeAsync(649);
      expect(showPreview).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(showPreview).toHaveBeenCalledOnce();
      expect(requestKeyframe).toHaveBeenCalledOnce();
      recovery.stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(showPreview).toHaveBeenCalledOnce();
    } finally {
      recovery.dispose();
    }
  });

  it("starts one preview at a time and cancels it when the stream paints", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const requestKeyframe = vi.fn();
    const onError = vi.fn();
    let finish = () => {};
    const showPreview = vi.fn(
      (_signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const recovery = watchComputerFrames({ requestKeyframe, showPreview, onError });
    try {
      recovery.wait();
      recovery.wait();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(showPreview).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_001);
      expect(requestKeyframe).toHaveBeenCalledOnce();
      expect(showPreview).toHaveBeenCalledOnce();
      finish();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(showPreview).toHaveBeenCalledTimes(2);
      recovery.stop();
      expect(showPreview.mock.calls[1]?.[0].aborted).toBe(true);
      finish();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(showPreview).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      recovery.dispose();
    }
  });

  it("retries a temporary capture failure and stops retrying when a live frame arrives", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const onError = vi.fn(() => true);
    const showPreview = vi.fn().mockRejectedValueOnce(new Error("Host busy")).mockResolvedValue(undefined);
    const recovery = watchComputerFrames({ requestKeyframe: vi.fn(), showPreview, onError });
    try {
      recovery.wait();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(onError).toHaveBeenCalledOnce();
      expect(showPreview).toHaveBeenCalledTimes(2);
      recovery.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(showPreview).toHaveBeenCalledTimes(2);
    } finally {
      recovery.dispose();
    }
  });

  it("leaves healthy and hidden views idle, and surfaces a timed-out preview on return", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const onError = vi.fn();
    const showPreview = vi.fn((_signal: AbortSignal) => new Promise<void>(() => {}));
    const recovery = watchComputerFrames({ requestKeyframe: vi.fn(), showPreview, onError });
    try {
      recovery.wait();
      recovery.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      hidden.mockReturnValue(true);
      recovery.wait();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(showPreview).not.toHaveBeenCalled();
      hidden.mockReturnValue(false);
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(showPreview.mock.calls[0]?.[0].aborted).toBe(true);
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ name: "TimeoutError" }));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(showPreview).toHaveBeenCalledOnce();
    } finally {
      recovery.dispose();
    }
  });
});
