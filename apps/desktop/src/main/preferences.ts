// Atomic Desktop shell preferences persistence (`<desktopData>/shell-prefs.json`)
// and strict validation for global Quick Entry accelerators.
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DESKTOP_PREFS_FILE } from "@ramulus/host-service/paths";
import type { Locale } from "@ramulus/i18n/runtime";
import type { DesktopShellPreferences } from "@ramulus/workbench-ui";
import type { DesktopDistribution } from "./distribution.ts";
import { DESKTOP_MISC_COPY, normalizeDesktopLocale } from "./i18n.ts";
import { parseDesktopUpgradeAttempt } from "./update-install.ts";
import type { DesktopUpdateHistory } from "./updater.ts";

export const SHELL_PREFS_FILENAME = DESKTOP_PREFS_FILE;
const UPDATE_HISTORY_FILENAME = "update-history.json";
const MAX_QUICK_ENTRY_SHORTCUT_LENGTH = 40;

const PRIMARY_MODIFIERS = new Map<string, string>([
  ["command", "Command"],
  ["cmd", "Cmd"],
  ["control", "Control"],
  ["ctrl", "Ctrl"],
  ["commandorcontrol", "CommandOrControl"],
  ["cmdorctrl", "CmdOrCtrl"],
  ["alt", "Alt"],
  ["option", "Option"],
  ["altgr", "AltGr"],
  ["super", "Super"],
  ["meta", "Meta"],
]);

const ALL_MODIFIERS = new Map<string, string>([...PRIMARY_MODIFIERS, ["shift", "Shift"]]);

const CANONICAL_MODIFIER_GROUP = new Map<string, string>([
  ["command", "cmd"],
  ["cmd", "cmd"],
  ["control", "ctrl"],
  ["ctrl", "ctrl"],
  ["commandorcontrol", "cmdorctrl"],
  ["cmdorctrl", "cmdorctrl"],
  ["alt", "alt"],
  ["option", "alt"],
  ["altgr", "altgr"],
  ["super", "super"],
  ["meta", "super"],
  ["shift", "shift"],
]);

const NAMED_KEYS = new Map<string, string>([
  ["space", "Space"],
  ["tab", "Tab"],
  ["return", "Return"],
  ["enter", "Enter"],
  ["escape", "Escape"],
  ["esc", "Esc"],
  ["backspace", "Backspace"],
  ["delete", "Delete"],
  ["insert", "Insert"],
  ["home", "Home"],
  ["end", "End"],
  ["pageup", "PageUp"],
  ["pagedown", "PageDown"],
  ["up", "Up"],
  ["down", "Down"],
  ["left", "Left"],
  ["right", "Right"],
  ["plus", "Plus"],
  ["minus", "Minus"],
  ["period", "Period"],
  ["comma", "Comma"],
  ["slash", "Slash"],
  ["backslash", "Backslash"],
  ["bracketleft", "BracketLeft"],
  ["bracketright", "BracketRight"],
  ["backquote", "Backquote"],
  ["semicolon", "Semicolon"],
  ["quote", "Quote"],
  ["equal", "Equal"],
]);

const ALLOWED_PUNCTUATION_KEYS = new Set(["`", "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/"]);

// OS-critical accelerators that must never be hijacked globally.
const RESERVED_COMBOS = new Set([
  "cmd+q",
  "cmdorctrl+q",
  "cmd+tab",
  "alt+tab",
  "alt+f4",
  "alt+ctrl+delete",
  "cmd+w",
  "cmdorctrl+w",
  "cmd+c",
  "cmd+v",
  "cmd+x",
  "cmd+z",
  "ctrl+c",
  "ctrl+v",
  "ctrl+x",
  "ctrl+z",
  "cmdorctrl+c",
  "cmdorctrl+v",
  "cmdorctrl+x",
  "cmdorctrl+z",
]);

export type ShortcutValidationResult = { ok: true; accelerator: string } | { ok: false; error: string };

function defaultQuickEntryShortcut(platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? "Option+Space" : "Ctrl+Alt+Space";
}

// Only the first launch of an installed app supplies a distribution. Legacy, missing and
// unreadable preferences retain the old defaults and cannot opt in through sanitization.
export function defaultDesktopShellPreferences(
  platform: NodeJS.Platform = process.platform,
  newProfile?: DesktopDistribution,
): DesktopShellPreferences {
  return {
    closeToTray: true,
    launchAtLogin: false,
    quickEntryShortcut: defaultQuickEntryShortcut(platform),
    updateChannel: newProfile === "beta" ? "beta" : "stable",
    updateMode: newProfile ? "auto" : "notify",
    ...(newProfile ? { silentHostPatches: true } : {}),
    updatePausedUntil: 0,
    keepAwakeMode: "off",
    autoUpgradeLocalHost: true,
  };
}

function normalizeKeyToken(token: string): { canonical: string; isFunctionKey: boolean } | null {
  const lower = token.toLowerCase();
  const named = NAMED_KEYS.get(lower);
  if (named) return { canonical: named, isFunctionKey: false };
  if (/^[a-z]$/i.test(token)) return { canonical: token.toUpperCase(), isFunctionKey: false };
  if (/^[0-9]$/.test(token)) return { canonical: token, isFunctionKey: false };
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(token)) return { canonical: token.toUpperCase(), isFunctionKey: true };
  if (token.length === 1 && ALLOWED_PUNCTUATION_KEYS.has(token)) return { canonical: token, isFunctionKey: false };
  return null;
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(value);
}

/**
 * Validates an Electron global accelerator string for Quick Entry.
 * Rejects empty, overly long (>40 chars), malformed, control-character, modifier-less,
 * Shift-only typing-hijack, duplicate-modifier, and OS-reserved shortcuts.
 */
export function validateQuickEntryShortcut(value: unknown, locale: Locale = "en"): ShortcutValidationResult {
  const copy = DESKTOP_MISC_COPY[normalizeDesktopLocale(locale)];
  if (typeof value !== "string") {
    return { ok: false, error: copy.shortcutMustBeString };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, error: copy.shortcutEmpty };
  }
  if (trimmed.length > MAX_QUICK_ENTRY_SHORTCUT_LENGTH) {
    return {
      ok: false,
      error: copy.shortcutTooLong(MAX_QUICK_ENTRY_SHORTCUT_LENGTH),
    };
  }
  if (hasControlOrWhitespace(trimmed)) {
    return {
      ok: false,
      error: copy.shortcutControlChars,
    };
  }

  const rawParts = trimmed.split("+");
  if (rawParts.length < 2 || rawParts.some((part) => !part)) {
    return {
      ok: false,
      error: copy.shortcutMinParts,
    };
  }

  const seenGroups = new Set<string>();
  const modifiers: string[] = [];
  let hasPrimaryModifier = false;
  let mainKey: { canonical: string; isFunctionKey: boolean } | null = null;

  for (let i = 0; i < rawParts.length; i += 1) {
    const part = rawParts[i] as string;
    const lower = part.toLowerCase();
    const isLast = i === rawParts.length - 1;
    const canonicalMod = ALL_MODIFIERS.get(lower);

    if (canonicalMod && !isLast) {
      const group = CANONICAL_MODIFIER_GROUP.get(lower) ?? lower;
      if (seenGroups.has(group)) {
        return {
          ok: false,
          error: copy.shortcutDupModifier(part),
        };
      }
      seenGroups.add(group);
      if (PRIMARY_MODIFIERS.has(lower)) hasPrimaryModifier = true;
      modifiers.push(canonicalMod);
      continue;
    }

    if (!isLast) {
      return {
        ok: false,
        error: copy.shortcutInvalidModifier(part),
      };
    }

    if (canonicalMod) {
      return {
        ok: false,
        error: copy.shortcutEndNonModifier,
      };
    }

    const parsedKey = normalizeKeyToken(part);
    if (!parsedKey) {
      return {
        ok: false,
        error: copy.shortcutUnsupportedKey(part),
      };
    }
    mainKey = parsedKey;
  }

  if (!mainKey) {
    return { ok: false, error: copy.shortcutNeedsKey };
  }

  if (!hasPrimaryModifier && !mainKey.isFunctionKey) {
    return {
      ok: false,
      error: copy.shortcutNeedsPrimary,
    };
  }

  const normalizedCombo = `${[...seenGroups].sort().join("+")}+${mainKey.canonical.toLowerCase()}`;
  const windowNavigation =
    seenGroups.has("super") && ["Up", "Down", "Left", "Right", "Tab"].includes(mainKey.canonical);
  if (windowNavigation || RESERVED_COMBOS.has(normalizedCombo)) {
    return {
      ok: false,
      error: copy.shortcutReserved(trimmed),
    };
  }

  return { ok: true, accelerator: `${modifiers.join("+")}+${mainKey.canonical}` };
}

function sanitizeKeepAwakeMode(
  raw: unknown,
  fallback: DesktopShellPreferences["keepAwakeMode"],
): NonNullable<DesktopShellPreferences["keepAwakeMode"]> {
  if (raw === "prevent_sleep" || raw === "prevent_lock" || raw === "off") return raw;
  return fallback ?? "off";
}

function sanitizeDesktopShellPreferences(
  raw: unknown,
  platform: NodeJS.Platform = process.platform,
): DesktopShellPreferences {
  const defaults = defaultDesktopShellPreferences(platform);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;
  const rec = raw as Record<string, unknown>;
  const shortcutResult = validateQuickEntryShortcut(rec.quickEntryShortcut);
  return {
    closeToTray: typeof rec.closeToTray === "boolean" ? rec.closeToTray : defaults.closeToTray,
    launchAtLogin: typeof rec.launchAtLogin === "boolean" ? rec.launchAtLogin : defaults.launchAtLogin,
    quickEntryShortcut: shortcutResult.ok ? shortcutResult.accelerator : defaults.quickEntryShortcut,
    updateChannel:
      rec.updateChannel === "beta" ? "beta" : rec.updateChannel === "stable" ? "stable" : defaults.updateChannel,
    ...readUpdatePolicy(rec, defaults),
    keepAwakeMode: sanitizeKeepAwakeMode(rec.keepAwakeMode, defaults.keepAwakeMode),
  };
}

function readUpdatePolicy(raw: Record<string, unknown>, fallback: DesktopShellPreferences) {
  const { updateMode, updatePausedUntil } = raw;
  const autoUpgradeLocalHost =
    typeof raw.autoUpgradeLocalHost === "boolean" ? raw.autoUpgradeLocalHost : (fallback.autoUpgradeLocalHost ?? true);
  const silentHostPatches =
    typeof raw.silentHostPatches === "boolean" ? raw.silentHostPatches : fallback.silentHostPatches;
  return {
    autoUpgradeLocalHost,
    ...(silentHostPatches !== undefined ? { silentHostPatches: autoUpgradeLocalHost && silentHostPatches } : {}),
    updateMode:
      updateMode === "auto" || updateMode === "notify" || updateMode === "manual"
        ? updateMode
        : (fallback.updateMode ?? "notify"),
    updatePausedUntil:
      typeof updatePausedUntil === "number" && Number.isSafeInteger(updatePausedUntil) && updatePausedUntil >= 0
        ? Math.min(updatePausedUntil, Date.now() + 7 * 24 * 60 * 60 * 1000)
        : (fallback.updatePausedUntil ?? 0),
  } as const;
}

export function mergeDesktopShellPreferences(
  current: DesktopShellPreferences,
  patch: unknown,
  platform: NodeJS.Platform = process.platform,
): { prefs: DesktopShellPreferences; shortcutError: string | null } {
  const base = sanitizeDesktopShellPreferences(current, platform);
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { prefs: base, shortcutError: null };
  }
  const rec = patch as Record<string, unknown>;
  let quickEntryShortcut = base.quickEntryShortcut;
  let shortcutError: string | null = null;
  if ("quickEntryShortcut" in rec && rec.quickEntryShortcut !== undefined) {
    const validated = validateQuickEntryShortcut(rec.quickEntryShortcut);
    if (validated.ok) {
      quickEntryShortcut = validated.accelerator;
    } else {
      shortcutError = validated.error;
    }
  }
  const prefs: DesktopShellPreferences = {
    closeToTray: typeof rec.closeToTray === "boolean" ? rec.closeToTray : base.closeToTray,
    launchAtLogin: typeof rec.launchAtLogin === "boolean" ? rec.launchAtLogin : base.launchAtLogin,
    quickEntryShortcut,
    updateChannel:
      rec.updateChannel === "beta" ? "beta" : rec.updateChannel === "stable" ? "stable" : base.updateChannel,
    ...readUpdatePolicy(rec, base),
    keepAwakeMode: sanitizeKeepAwakeMode(rec.keepAwakeMode, base.keepAwakeMode),
  };
  return { prefs, shortcutError };
}

export function loadDesktopShellPreferences(
  desktopData: string,
  platform: NodeJS.Platform = process.platform,
  newProfile?: DesktopDistribution,
): DesktopShellPreferences {
  const file = join(desktopData, SHELL_PREFS_FILENAME);
  if (newProfile) {
    // The supervisor reads the persisted policy even when Desktop has quit.
    const initial = defaultDesktopShellPreferences(platform, newProfile);
    try {
      writeFileSync(file, JSON.stringify(initial), { mode: 0o600, flag: "wx" });
      return initial;
    } catch {
      // Another launch may have won the race. Read its choices below.
    }
  }
  try {
    const raw = readFileSync(file, "utf8");
    return sanitizeDesktopShellPreferences(JSON.parse(raw), platform);
  } catch {
    return defaultDesktopShellPreferences(platform);
  }
}

export async function saveDesktopShellPreferences(desktopData: string, prefs: DesktopShellPreferences): Promise<void> {
  const sanitized = sanitizeDesktopShellPreferences(prefs);
  await mkdir(desktopData, { recursive: true, mode: 0o700 });
  const targetPath = join(desktopData, SHELL_PREFS_FILENAME);
  const tmpPath = join(desktopData, `.${SHELL_PREFS_FILENAME}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(tmpPath, `${JSON.stringify(sanitized, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await rename(tmpPath, targetPath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export function loadDesktopUpdateHistory(desktopData: string): DesktopUpdateHistory {
  try {
    const data = JSON.parse(readFileSync(join(desktopData, UPDATE_HISTORY_FILENAME), "utf8"));
    const now = Date.now();
    const validTime = (value: unknown): value is number =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= now;
    const installAttempt = parseDesktopUpgradeAttempt(data.installAttempt);
    return {
      ...(validTime(data.checkedAt) ? { checkedAt: data.checkedAt } : {}),
      ...(data.channel === "stable" || data.channel === "beta" || data.channel === "nightly"
        ? { channel: data.channel }
        : {}),
      ...(typeof data.pending === "string" ? { pending: data.pending } : {}),
      ...(typeof data.reviewed === "string" ? { reviewed: data.reviewed } : {}),
      ...(typeof data.dismissed === "string" ? { dismissed: data.dismissed } : {}),
      ...(installAttempt ? { installAttempt } : {}),
    };
  } catch {
    return {};
  }
}

export function saveDesktopUpdateHistory(desktopData: string, history: DesktopUpdateHistory): boolean {
  const target = join(desktopData, UPDATE_HISTORY_FILENAME);
  const temporary = join(desktopData, `.update-history.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(history), { mode: 0o600, flag: "wx" });
    renameSync(temporary, target);
    return true;
  } catch {
    // Keep the in-memory cooldown when this device's profile cannot be written.
    try {
      rmSync(temporary, { force: true });
    } catch {
      // A later launch reads only the committed history file.
    }
    return false;
  }
}
