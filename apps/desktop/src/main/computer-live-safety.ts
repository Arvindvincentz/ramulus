// OS-level Electron globalShortcut emergency stop dual-safety layer for Ramulus Computer Live.
// Works from any focused application (including third-party fullscreen apps), triggers local Host
// emergencyStop("all", "desktop_global_shortcut") immediately, broadcasts to renderers & Live capsule,
// handles shortcut registration conflicts gracefully without throwing, and unregisters cleanly on quit.
import type { Locale } from "@ramulus/i18n/locales";
import { globalShortcut as electronGlobalShortcut } from "electron";
import { DESKTOP_MISC_COPY, normalizeDesktopLocale } from "./i18n.ts";
import { validateQuickEntryShortcut } from "./preferences.ts";

export const DEFAULT_COMPUTER_EMERGENCY_SHORTCUT = "CommandOrControl+Shift+.";
export const DESKTOP_GLOBAL_EMERGENCY_STOP_REASON = "desktop_global_shortcut";

export const COMPUTER_LIVE_SAFETY_CHANNELS = {
  setEmergencyShortcut: "computer:set-emergency-shortcut",
  emergencyStopTriggered: "computer:emergency-stop-triggered",
} as const;

export interface EmergencyShortcutResult {
  registered: boolean;
  accelerator: string | null;
  error: string | null;
}

export type ComputerEmergencyStopSource = "global_shortcut" | "live_capsule";

export interface ComputerEmergencyStopPayload {
  sessionId: string | "all";
  reason: string;
  source: ComputerEmergencyStopSource;
  triggeredAt: number;
  accelerator?: string | null;
}

export interface EmergencyStopTriggerOutcome {
  ok: boolean;
  stoppedCount: number;
  error: string | null;
  payload: ComputerEmergencyStopPayload;
}

export interface GlobalShortcutLike {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export interface ComputerLiveSafetyControllerOptions {
  /** Initial global emergency stop accelerator (defaults to `"CommandOrControl+Shift+."`). */
  initialShortcut?: string;
  /** Electron `globalShortcut` API (injectable for deterministic unit testing). */
  globalShortcut?: GlobalShortcutLike | null | undefined;
  /** Current Desktop locale for validation and conflict messages. */
  getLocale?: () => Locale;
  /** Guard returning true once Desktop begins quitting. */
  isQuitting?: () => boolean;
  /** Invokes the local Host `emergencyStop(sessionId, reason)` endpoint immediately. */
  invokeEmergencyStop: (sessionId: string | "all", reason: string) => Promise<{ stoppedCount?: number } | void>;
  /** Broadcasts the triggered emergency stop event to main renderers and the Live floating capsule. */
  onEmergencyStopTriggered: (payload: ComputerEmergencyStopPayload) => void;
}

export interface ComputerLiveSafetyController {
  /** Registers the initial/default emergency shortcut without throwing on conflict. */
  registerDefaultShortcut(): EmergencyShortcutResult;
  /** Validates and rebinds the global emergency stop shortcut, restoring the previous one on conflict. */
  setShortcut(accelerator: unknown): EmergencyShortcutResult;
  /** Immediately triggers local Host emergencyStop("all", reason) and broadcasts the stop event. */
  trigger(source?: ComputerEmergencyStopSource, reason?: string): Promise<EmergencyStopTriggerOutcome>;
  /** Currently active registered Electron accelerator, or null when unregistered. */
  registeredShortcut(): string | null;
  /** Configured target shortcut string. */
  configuredShortcut(): string;
  /** Unregisters the active OS global shortcut safely (idempotent). */
  unregister(): void;
  /** Disposes the controller and unregisters any active global shortcut (idempotent). */
  dispose(): void;
}

export function createComputerLiveSafetyController(
  options: ComputerLiveSafetyControllerOptions,
): ComputerLiveSafetyController {
  const gs = options.globalShortcut === undefined ? electronGlobalShortcut : options.globalShortcut;
  let configuredAccelerator =
    typeof options.initialShortcut === "string" && options.initialShortcut.trim().length > 0
      ? options.initialShortcut.trim()
      : DEFAULT_COMPUTER_EMERGENCY_SHORTCUT;
  let registeredAccelerator: string | null = null;
  let disposed = false;

  const currentLocale = (): Locale => normalizeDesktopLocale(options.getLocale?.() ?? "en");
  const isInactive = (): boolean => disposed || Boolean(options.isQuitting?.());

  function safeUnregister(accelerator: string | null): void {
    if (!accelerator) return;
    try {
      gs?.unregister?.(accelerator);
    } catch {
      // Ignore unregister errors during shutdown, restricted environments, or test mocks.
    }
  }

  function onShortcutPressed(): void {
    if (isInactive()) return;
    void trigger("global_shortcut", DESKTOP_GLOBAL_EMERGENCY_STOP_REASON);
  }

  function tryRegisterRaw(accelerator: string): { ok: boolean; error: string | null } {
    const copy = DESKTOP_MISC_COPY[currentLocale()];
    if (typeof gs?.register !== "function") {
      return { ok: false, error: copy.shortcutGlobalUnavailable };
    }
    try {
      const ok = gs.register(accelerator, onShortcutPressed);
      if (!ok) {
        return { ok: false, error: copy.shortcutInUse(accelerator) };
      }
      return { ok: true, error: null };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, error: msg || copy.shortcutRegisterFailed(accelerator) };
    }
  }

  function setShortcut(accelerator: unknown): EmergencyShortcutResult {
    const locale = currentLocale();
    if (isInactive()) {
      return {
        registered: false,
        accelerator: null,
        error: DESKTOP_MISC_COPY[locale].shortcutGlobalUnavailable,
      };
    }

    const validated = validateQuickEntryShortcut(accelerator, locale);
    if (!validated.ok) {
      return {
        registered: false,
        accelerator: registeredAccelerator,
        error: validated.error,
      };
    }

    if (registeredAccelerator === validated.accelerator) {
      configuredAccelerator = validated.accelerator;
      return {
        registered: true,
        accelerator: registeredAccelerator,
        error: null,
      };
    }

    const previousRegistered = registeredAccelerator;
    if (previousRegistered) {
      registeredAccelerator = null;
      safeUnregister(previousRegistered);
    }

    const attempt = tryRegisterRaw(validated.accelerator);
    if (attempt.ok) {
      registeredAccelerator = validated.accelerator;
      configuredAccelerator = validated.accelerator;
      return {
        registered: true,
        accelerator: registeredAccelerator,
        error: null,
      };
    }

    // Conflict or OS failure: best-effort restore the previous working emergency stop shortcut
    // so the user is never left without a global kill switch.
    if (previousRegistered && previousRegistered !== validated.accelerator) {
      const restored = tryRegisterRaw(previousRegistered);
      if (restored.ok) {
        registeredAccelerator = previousRegistered;
      }
    }

    return {
      registered: false,
      accelerator: registeredAccelerator,
      error: attempt.error,
    };
  }

  function registerDefaultShortcut(): EmergencyShortcutResult {
    return setShortcut(configuredAccelerator);
  }

  async function trigger(
    source: ComputerEmergencyStopSource = "global_shortcut",
    reason: string = DESKTOP_GLOBAL_EMERGENCY_STOP_REASON,
  ): Promise<EmergencyStopTriggerOutcome> {
    const payload: ComputerEmergencyStopPayload = {
      sessionId: "all",
      reason,
      source,
      triggeredAt: Date.now(),
      accelerator: registeredAccelerator,
    };

    // Start the Host emergency stop RPC synchronously on this tick so input halts with zero delay.
    let hostPromise: Promise<{ stoppedCount?: number } | void>;
    try {
      hostPromise = Promise.resolve(options.invokeEmergencyStop("all", reason));
    } catch (error) {
      hostPromise = Promise.reject(error);
    }

    // Broadcast immediately to main renderers and the Live floating capsule so UI feedback
    // never stalls waiting on local network round-trips or an unreachable Host.
    try {
      options.onEmergencyStopTriggered(payload);
    } catch {
      // Never let a UI notification error abort or hide the Host emergency stop call.
    }

    try {
      const res = await hostPromise;
      const stoppedCount =
        res && typeof res === "object" && typeof res.stoppedCount === "number" && Number.isFinite(res.stoppedCount)
          ? Math.max(0, Math.trunc(res.stoppedCount))
          : 0;
      return {
        ok: true,
        stoppedCount,
        error: null,
        payload,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        stoppedCount: 0,
        error: message || "emergency_stop_failed",
        payload,
      };
    }
  }

  function unregister(): void {
    const prev = registeredAccelerator;
    registeredAccelerator = null;
    safeUnregister(prev);
  }

  function dispose(): void {
    disposed = true;
    unregister();
  }

  return {
    registerDefaultShortcut,
    setShortcut,
    trigger,
    registeredShortcut: () => registeredAccelerator,
    configuredShortcut: () => configuredAccelerator,
    unregister,
    dispose,
  };
}
