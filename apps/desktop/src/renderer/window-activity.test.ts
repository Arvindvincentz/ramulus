import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectDesktopActivityLifecycle,
  createDesktopActivityLifecycle,
  WINDOW_HIDE_GRACE_MS,
} from "./window-activity.ts";

describe("desktop window activity lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("pauses visual work immediately but keeps observation across quick window switches", () => {
    const suspend = vi.fn();
    const resume = vi.fn();
    const onWindowInactive = vi.fn();
    const activity = createDesktopActivityLifecycle({ suspend, resume, onWindowInactive });
    for (let i = 0; i < 3; i++) {
      activity.setWindowInactive(true);
      expect(onWindowInactive).toHaveBeenLastCalledWith(true);
      vi.advanceTimersByTime(WINDOW_HIDE_GRACE_MS - 1);
      activity.setWindowInactive(false);
      expect(onWindowInactive).toHaveBeenLastCalledWith(false);
    }
    vi.advanceTimersByTime(WINDOW_HIDE_GRACE_MS);
    expect(suspend).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
  });

  it("suspends hidden windows and resumes their observation stream when shown", () => {
    const suspend = vi.fn();
    const resume = vi.fn(() => true);
    const onWindowInactive = vi.fn();
    const activity = createDesktopActivityLifecycle({ suspend, resume, onWindowInactive });

    activity.setWindowInactive(true);
    vi.advanceTimersByTime(WINDOW_HIDE_GRACE_MS - 1);
    activity.setWindowInactive(true);
    expect(suspend).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(suspend).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();
    expect(onWindowInactive).toHaveBeenLastCalledWith(true);

    activity.setWindowInactive(false);
    expect(resume).toHaveBeenCalledOnce();
    expect(onWindowInactive).toHaveBeenLastCalledWith(false);
  });

  it.each(["idle", "return", "sleep", "dispose"])("keeps an updating hidden conversation warm until %s", (end) => {
    const suspend = vi.fn();
    const resume = vi.fn(() => true);
    let progress = Date.now();
    const activity = createDesktopActivityLifecycle({ suspend, resume, activeConversationProgressAt: () => progress });
    activity.setWindowInactive(true);
    for (let i = 0; i < 3; i++) {
      vi.advanceTimersByTime(90_000);
      expect(suspend).not.toHaveBeenCalled();
      progress = Date.now();
    }
    if (end === "sleep") {
      activity.setPowerSuspended(true);
      expect(suspend).toHaveBeenCalledOnce();
      activity.setWindowInactive(false);
      expect(resume).not.toHaveBeenCalled();
      activity.setPowerSuspended(false);
    } else if (end === "return") activity.setWindowInactive(false);
    else if (end === "dispose") activity.dispose();
    vi.advanceTimersByTime(120_000);
    expect(suspend).toHaveBeenCalledTimes(end === "idle" || end === "sleep" ? 1 : 0);
    expect(resume).toHaveBeenCalledTimes(end === "sleep" ? 1 : 0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not resume while power suspension still holds the lifecycle", () => {
    const suspend = vi.fn();
    const resume = vi.fn(() => true);
    const activity = createDesktopActivityLifecycle({ suspend, resume });

    activity.setWindowInactive(true);
    activity.setPowerSuspended(true);
    expect(suspend).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(WINDOW_HIDE_GRACE_MS);
    activity.setWindowInactive(false);
    expect(suspend).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();

    expect(activity.setPowerSuspended(false)).toBe(true);
    expect(resume).toHaveBeenCalledOnce();
  });

  it("does not double-suspend when power sleep follows a hidden window", () => {
    const suspend = vi.fn();
    const resume = vi.fn(() => true);
    const activity = createDesktopActivityLifecycle({ suspend, resume });

    activity.setWindowInactive(true);
    vi.advanceTimersByTime(WINDOW_HIDE_GRACE_MS);
    activity.setPowerSuspended(true);
    activity.setPowerSuspended(false);
    expect(suspend).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();

    activity.setWindowInactive(false);
    expect(resume).toHaveBeenCalledOnce();
  });

  it("ignores late native events after disposal", () => {
    const suspend = vi.fn();
    const resume = vi.fn(() => true);
    const onWindowInactive = vi.fn();
    const activity = createDesktopActivityLifecycle({ suspend, resume, onWindowInactive });

    activity.setWindowInactive(true);
    activity.dispose();
    vi.advanceTimersByTime(WINDOW_HIDE_GRACE_MS);
    onWindowInactive.mockClear();
    activity.setWindowInactive(true);
    activity.setPowerSuspended(true);

    expect(suspend).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(onWindowInactive).not.toHaveBeenCalled();
  });

  it("connects native listeners to one Store suspend lease and removes them on disposal", () => {
    const suspend = vi.fn();
    const resume = vi.fn(() => true);
    const onWindowInactive = vi.fn();
    const onPowerResume = vi.fn();
    let windowActivity: ((inactive: boolean) => void) | undefined;
    let powerSuspend: (() => void) | undefined;
    let powerResume: (() => void) | undefined;
    const removeWindowActivity = vi.fn();
    const removePowerSuspend = vi.fn();
    const removePowerResume = vi.fn();
    const connected = connectDesktopActivityLifecycle({
      bridge: {
        onWindowActivity: (listener) => {
          windowActivity = listener;
          return removeWindowActivity;
        },
        onPowerSuspend: (listener) => {
          powerSuspend = listener;
          return removePowerSuspend;
        },
        onPowerResume: (listener) => {
          powerResume = listener;
          return removePowerResume;
        },
      },
      suspend,
      resume,
      onWindowInactive,
      onPowerResume,
    });

    windowActivity?.(true);
    powerSuspend?.();
    windowActivity?.(false);
    expect(suspend).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();
    powerResume?.();
    expect(resume).toHaveBeenCalledOnce();
    expect(onPowerResume).toHaveBeenCalledExactlyOnceWith(true);

    connected.dispose();
    connected.dispose();
    expect(removeWindowActivity).toHaveBeenCalledOnce();
    expect(removePowerSuspend).toHaveBeenCalledOnce();
    expect(removePowerResume).toHaveBeenCalledOnce();

    windowActivity?.(true);
    powerSuspend?.();
    powerResume?.();
    expect(suspend).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledOnce();
  });
});
