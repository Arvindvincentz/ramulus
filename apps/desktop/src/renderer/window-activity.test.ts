import { describe, expect, it, vi } from "vitest";
import { connectDesktopActivityLifecycle, createDesktopActivityLifecycle } from "./window-activity.ts";

describe("desktop window activity lifecycle", () => {
  it("suspends hidden windows and resumes their observation stream when shown", () => {
    const suspend = vi.fn();
    const resume = vi.fn(() => true);
    const onWindowInactive = vi.fn();
    const activity = createDesktopActivityLifecycle({ suspend, resume, onWindowInactive });

    activity.setWindowInactive(true);
    activity.setWindowInactive(true);
    expect(suspend).toHaveBeenCalledOnce();
    expect(resume).not.toHaveBeenCalled();
    expect(onWindowInactive).toHaveBeenLastCalledWith(true);

    activity.setWindowInactive(false);
    expect(resume).toHaveBeenCalledOnce();
    expect(onWindowInactive).toHaveBeenLastCalledWith(false);
  });

  it("does not resume while power suspension still holds the lifecycle", () => {
    const suspend = vi.fn();
    const resume = vi.fn(() => true);
    const activity = createDesktopActivityLifecycle({ suspend, resume });

    activity.setWindowInactive(true);
    activity.setPowerSuspended(true);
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

    activity.dispose();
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
