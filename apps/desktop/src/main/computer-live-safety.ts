// OS-level Electron globalShortcut emergency stop dual-safety layer for Ramulus Computer Live.
// Works from any focused application (including third-party fullscreen apps), triggers local Host
// emergencyStop("all", "desktop_global_shortcut") immediately, broadcasts to renderers & Live capsule,
// handles shortcut registration conflicts gracefully without throwing, and unregisters cleanly on quit.
import { randomUUID } from "node:crypto";
import { type ComputerEmergencyStopResult, computerStopConfirmed } from "@ramulus/core";
import type { Locale } from "@ramulus/i18n/locales";
import { globalShortcut as electronGlobalShortcut } from "electron";
import { DESKTOP_MISC_COPY, normalizeDesktopLocale } from "./i18n.ts";
import { liveTarget } from "./live-stop.ts";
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
  requestId: string;
  delivery: "pending" | "confirmed" | "unknown";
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
  /** The deadline includes resolving the Host connection and any paired route. */
  invokeEmergencyStop: (
    sessionId: string,
    reason: string,
    signal: AbortSignal,
    requestId: string,
  ) => Promise<ComputerEmergencyStopResult>;
  /** Broadcasts the triggered emergency stop event to main renderers and the Live floating capsule. */
  onEmergencyStopTriggered: (payload: ComputerEmergencyStopPayload) => void;
  onEmergencyStopSettled?: (payload: ComputerEmergencyStopPayload) => void;
}

export interface ComputerLiveSafetyController {
  /** Registers the initial/default emergency shortcut without throwing on conflict. */
  registerDefaultShortcut(): EmergencyShortcutResult;
  /** Validates and rebinds the global emergency stop shortcut, restoring the previous one on conflict. */
  setShortcut(accelerator: unknown): EmergencyShortcutResult;
  trigger(source?: "global_shortcut", reason?: string): Promise<EmergencyStopTriggerOutcome>;
  trigger(source: "live_capsule", reason: string, sessionId: string): Promise<EmergencyStopTriggerOutcome>;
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

  let lastTrigger = 0;
  async function trigger(
    source: ComputerEmergencyStopSource = "global_shortcut",
    reason: string = DESKTOP_GLOBAL_EMERGENCY_STOP_REASON,
    selected?: string,
  ): Promise<EmergencyStopTriggerOutcome> {
    const requestId = randomUUID();
    const sessionId = source === "global_shortcut" ? "all" : liveTarget(selected)?.sessionId;
    // Never interpret a missing, invalid or reserved window ID as a fleet stop.
    if (!sessionId) throw new Error("live_capsule_inactive");
    lastTrigger = Math.max(Date.now(), lastTrigger + 1);
    const payload: ComputerEmergencyStopPayload = {
      sessionId,
      requestId,
      delivery: "pending",
      reason,
      source,
      triggeredAt: lastTrigger,
      accelerator: registeredAccelerator,
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_500);
    const expired = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(new Error("emergency_stop_timeout")), { once: true });
    });
    let invocation: Promise<ComputerEmergencyStopResult>;
    try {
      invocation = options.invokeEmergencyStop(sessionId, reason, controller.signal, requestId);
    } catch (error) {
      invocation = Promise.reject(error);
    }
    try {
      options.onEmergencyStopTriggered(payload);
    } catch {
      // A terminated renderer cannot prevent or confirm the Host request.
    }
    let result: ComputerEmergencyStopResult | undefined;
    let failure: string | null = null;
    try {
      result = await Promise.race([invocation, expired]);
    } catch (error) {
      failure = error instanceof Error ? error.message : "emergency_stop_failed";
    } finally {
      clearTimeout(timer);
    }
    const ok = computerStopConfirmed(result, sessionId, requestId);
    const settled: ComputerEmergencyStopPayload = { ...payload, delivery: ok ? "confirmed" : "unknown" };
    try {
      options.onEmergencyStopSettled?.(settled);
    } catch {
      // The settled state belongs to the Host, not the notification sink.
    }
    return {
      ok,
      stoppedCount: ok && result ? result.stoppedCount : 0,
      error: ok ? null : failure || "emergency_stop_unconfirmed",
      payload: settled,
    };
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
