// Desktop runtime power guard backed by Electron's `powerSaveBlocker`.
// Keeps the Host, background Companion triggers, and long-running turns alive without sleep stalls.
import type { DesktopKeepAwakeMode } from "@ramulus/workbench-ui";

export interface PowerSaveBlockerLike {
  start(type: "prevent-app-suspension" | "prevent-display-sleep"): number;
  stop(id: number): void;
  isStarted(id: number): boolean;
}

export interface DesktopRuntimePowerController {
  readonly mode: DesktopKeepAwakeMode;
  setMode(mode: DesktopKeepAwakeMode | undefined): DesktopKeepAwakeMode;
  isActive(): boolean;
  dispose(): void;
}

export function createDesktopRuntimePowerController(
  blocker: PowerSaveBlockerLike | undefined,
): DesktopRuntimePowerController {
  let currentMode: DesktopKeepAwakeMode = "off";
  let blockerId: number | null = null;

  const stopBlocker = () => {
    if (blockerId === null || !blocker) {
      blockerId = null;
      return;
    }
    const id = blockerId;
    blockerId = null;
    try {
      if (blocker.isStarted(id)) {
        blocker.stop(id);
      }
    } catch {
      // Ignore Electron powerSaveBlocker errors during teardown or headless test runs.
    }
  };

  const apply = (nextMode: DesktopKeepAwakeMode): DesktopKeepAwakeMode => {
    if (nextMode === currentMode && (nextMode === "off" || (blockerId !== null && blocker?.isStarted(blockerId)))) {
      return currentMode;
    }
    stopBlocker();
    currentMode = nextMode;
    if (nextMode === "off" || !blocker) {
      return currentMode;
    }
    const kind = nextMode === "prevent_lock" ? "prevent-display-sleep" : "prevent-app-suspension";
    try {
      blockerId = blocker.start(kind);
    } catch {
      blockerId = null;
    }
    return currentMode;
  };

  return {
    get mode() {
      return currentMode;
    },
    setMode(mode) {
      return apply(mode ?? "off");
    },
    isActive() {
      if (blockerId === null || !blocker) return false;
      try {
        return blocker.isStarted(blockerId);
      } catch {
        return false;
      }
    },
    dispose() {
      stopBlocker();
      currentMode = "off";
    },
  };
}
