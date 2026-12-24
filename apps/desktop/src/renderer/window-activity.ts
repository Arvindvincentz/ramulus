import { type HostStore, scheduleBackgroundSuspend } from "@ramulus/client";

// Keep the event cursor and shared stream intact across brief hide/show cycles.
export const WINDOW_HIDE_GRACE_MS = 5_000;

/** Coordinates native window visibility with the Renderer Host observation lifecycle.
 *
 * Keep a progressing conversation warm while the window is hidden. Power
 * suspension takes effect immediately and shares the same suspend lease so
 * showing a window cannot resume a stream while the machine is asleep.
 */
export interface DesktopActivityLifecycle {
  setWindowInactive(inactive: boolean): void;
  /** Returns true when this transition resumed a previously suspended observation. */
  setPowerSuspended(suspended: boolean): boolean;
  dispose(): void;
}

interface DesktopActivityOptions extends Pick<HostStore, "activeConversationProgressAt"> {
  suspend: () => void;
  resume: () => boolean | void;
  onWindowInactive?: (inactive: boolean) => void;
}

export function createDesktopActivityLifecycle(input: DesktopActivityOptions): DesktopActivityLifecycle {
  let windowInactive = false;
  let powerSuspended = false;
  let observationSuspended = false;
  let disposed = false;
  let cancelHide: (() => void) | undefined;

  const reconcile = (): boolean => {
    cancelHide?.();
    cancelHide = undefined;
    if (disposed) return false;
    const shouldSuspend = windowInactive || powerSuspended;
    if (shouldSuspend) {
      if (!observationSuspended) {
        input.suspend();
        observationSuspended = true;
      }
      return false;
    }
    if (!observationSuspended) return false;
    observationSuspended = false;
    return input.resume() === true;
  };

  return {
    setWindowInactive(inactive) {
      if (disposed) return;
      input.onWindowInactive?.(inactive);
      if (windowInactive === inactive) return;
      windowInactive = inactive;
      if (inactive && !powerSuspended && !observationSuspended) {
        cancelHide = scheduleBackgroundSuspend(input, reconcile, WINDOW_HIDE_GRACE_MS);
        return;
      }
      reconcile();
    },
    setPowerSuspended(suspended) {
      if (disposed || powerSuspended === suspended) return false;
      powerSuspended = suspended;
      return reconcile();
    },
    dispose() {
      disposed = true;
      cancelHide?.();
    },
  };
}

export interface DesktopActivityBridge {
  onWindowActivity?: (listener: (inactive: boolean) => void) => () => void;
  onPowerSuspend?: (listener: () => void) => () => void;
  onPowerResume?: (listener: () => void) => () => void;
}

export interface ConnectedDesktopActivityLifecycle {
  activity: DesktopActivityLifecycle;
  dispose(): void;
}

/** Connects native visibility and power events to one shared observation lease. */
export function connectDesktopActivityLifecycle(
  input: DesktopActivityOptions & {
    bridge: DesktopActivityBridge;
    onPowerResume?: (resumed: boolean) => void;
  },
): ConnectedDesktopActivityLifecycle {
  const activity = createDesktopActivityLifecycle(input);
  const unsubWindowActivity = input.bridge.onWindowActivity?.((inactive) => {
    activity.setWindowInactive(inactive);
  });
  const unsubPowerSuspend = input.bridge.onPowerSuspend?.(() => {
    activity.setPowerSuspended(true);
  });
  const unsubPowerResume = input.bridge.onPowerResume?.(() => {
    input.onPowerResume?.(activity.setPowerSuspended(false));
  });
  let disposed = false;
  return {
    activity,
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubWindowActivity?.();
      unsubPowerSuspend?.();
      unsubPowerResume?.();
      activity.dispose();
    },
  };
}
