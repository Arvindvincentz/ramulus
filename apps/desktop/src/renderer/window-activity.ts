// Keep the event cursor and shared stream intact across brief hide/show cycles.
export const WINDOW_HIDE_GRACE_MS = 5_000;

/** Coordinates native window visibility with the Renderer Host observation lifecycle.
 *
 * Hidden Electron windows keep their DOM and React state, but do not need to
 * decode or project live Host events until they are shown again. Power
 * suspension and native window hiding share one suspend lease so either event
 * can arrive first without prematurely resuming a stream.
 */
export interface DesktopActivityLifecycle {
  setWindowInactive(inactive: boolean): void;
  /** Returns true when this transition resumed a previously suspended observation. */
  setPowerSuspended(suspended: boolean): boolean;
  dispose(): void;
}

export function createDesktopActivityLifecycle(input: {
  suspend: () => void;
  resume: () => boolean | void;
  onWindowInactive?: (inactive: boolean) => void;
}): DesktopActivityLifecycle {
  let windowInactive = false;
  let powerSuspended = false;
  let observationSuspended = false;
  let disposed = false;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;

  const reconcile = (): boolean => {
    clearTimeout(hideTimer);
    hideTimer = undefined;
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
        hideTimer = setTimeout(reconcile, WINDOW_HIDE_GRACE_MS);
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
      clearTimeout(hideTimer);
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
export function connectDesktopActivityLifecycle(input: {
  bridge: DesktopActivityBridge;
  suspend: () => void;
  resume: () => boolean | void;
  onWindowInactive?: (inactive: boolean) => void;
  onPowerResume?: (resumed: boolean) => void;
}): ConnectedDesktopActivityLifecycle {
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
