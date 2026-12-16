// Global shortcut & floating Quick Entry companion window.
// Uses macOS native vibrancy + full 6-palette Workbench theme sync, an isolated ephemeral partition,
// secure `ramulus-quick-entry://` document loading for microphone dictation, strict nonce CSP,
// and sender-pinned IPC channels completely separate from the main Workbench window's `renderers` WeakSet.
import { randomBytes } from "node:crypto";
import type { Locale } from "@ramulus/i18n/runtime";
import type {
  DesktopQuickEntryPayload,
  DesktopScreenCaptureResult,
  DesktopTrayPalette,
  DesktopTrayState,
} from "@ramulus/workbench-ui";
import { BRAND_EMBLEM_VIEWBOX, BRAND_MARK_BRANCH_PATH, ICON_PATHS } from "@ramulus/workbench-ui/tray-icons";
import { BrowserWindow, globalShortcut, ipcMain, nativeTheme, screen, systemPreferences } from "electron";
import { normalizeDesktopLocale, QUICK_ENTRY_COPY } from "./i18n.ts";
import { validateQuickEntryShortcut } from "./preferences.ts";

export const QUICK_ENTRY_SCHEME = "ramulus-quick-entry";
const QUICK_ENTRY_DOC_URL = `${QUICK_ENTRY_SCHEME}://app/index.html`;
const QUICK_ENTRY_WIDTH = 640;
const QUICK_ENTRY_HEIGHT = 194;
const MAX_TEXT_LENGTH = 32_000;
const MAX_IMAGE_DATA_URL_BYTES = 24 * 1024 * 1024;
const MAX_VOICE_AUDIO_BYTES = 30 * 1024 * 1024;
const DEFAULT_VOICE_SHORTCUT = "⌥⌘V";

const QUICK_ENTRY_PRELOAD_ARG = "--ramulus-quick-entry";
const QUICK_ENTRY_CHANNELS = {
  submit: "ramulus:quick-entry-submit",
  close: "ramulus:quick-entry-close",
  snap: "ramulus:quick-entry-snap",
  transcribe: "ramulus:quick-entry-voice-transcribe",
  openSettings: "ramulus:quick-entry-open-settings",
  getState: "ramulus:quick-entry-get-state",
  statePush: "ramulus:quick-entry-state",
  theme: "ramulus:quick-entry-theme",
  locale: "ramulus:quick-entry-locale",
  show: "ramulus:quick-entry-show",
} as const;

const PALETTE_OPAQUE_BG: Record<DesktopTrayPalette, { light: string; dark: string }> = {
  neutral: { light: "#ffffff", dark: "#18191e" },
  ramulus: { light: "#fbfcfa", dark: "#171d1a" },
  paper: { light: "#fdfbf7", dark: "#1c1814" },
  rose: { light: "#fdfafb", dark: "#1d171c" },
  iris: { light: "#fbfafd", dark: "#191722" },
  slate: { light: "#f9fbfd", dark: "#161c25" },
};

const RAMULUS_EMBLEM_SVG = `<svg viewBox="${BRAND_EMBLEM_VIEWBOX}" fill="currentColor" aria-hidden="true"><path d="${BRAND_MARK_BRANCH_PATH}"/></svg>`;

type QuickEntryIconName = "mic" | "stop" | "check" | "x" | "camera" | "sliders" | "lock" | "info";

function qeIcon(name: QuickEntryIconName, size = 14, strokeWidth = 1.9): string {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICON_PATHS[name]}"/></svg>`;
}

export interface QuickEntryVoiceInput {
  audio: Uint8Array;
  mime: string;
  fileName: string;
}

export interface QuickEntryVoiceResult {
  ok: boolean;
  text?: string;
  modelLabel?: string | null;
  code?: "host_offline" | "no_model" | "no_engine" | "empty_audio" | "empty_transcript" | "transcribe_failed";
  message?: string;
}

export interface QuickEntryThemeState {
  locale: Locale;
  theme?: DesktopTrayPalette;
  darkTheme?: DesktopTrayPalette;
  customPalette?: DesktopTrayState["customPalette"];
  glass?: number;
  darkGlass?: number;
  voiceDictateShortcut?: string;
}

interface QuickEntryStatePayload {
  locale: Locale;
  dark: boolean;
  platform: NodeJS.Platform;
  nativeVibrancy: boolean;
  theme?: DesktopTrayPalette;
  darkTheme?: DesktopTrayPalette;
  customPalette?: DesktopTrayState["customPalette"];
  glass?: number;
  darkGlass?: number;
  voiceDictateShortcut: string;
}

interface ShortcutRegistrationResult {
  registered: boolean;
  error: string | null;
}

export interface QuickEntryControllerOptions {
  preloadPath: string;
  platform?: NodeJS.Platform;
  initialLocale?: Locale;
  isQuitting: () => boolean;
  captureScreen: () => Promise<DesktopScreenCaptureResult | null>;
  transcribeAudio?: (input: QuickEntryVoiceInput) => Promise<QuickEntryVoiceResult>;
  onOpenSettings?: (target: "voice" | "systemPermissions") => void;
  onSubmit: (payload: DesktopQuickEntryPayload) => void;
}

export interface QuickEntryController {
  registerShortcut(accelerator: string): ShortcutRegistrationResult;
  unregisterShortcut(): void;
  setLocale(locale: Locale): void;
  updateState(state: Partial<QuickEntryThemeState>): void;
  open(): void;
  hide(): void;
  toggle(): void;
  dispose(): void;
}

function resolveActivePalette(state: QuickEntryThemeState, dark: boolean): DesktopTrayPalette {
  const candidate = dark ? (state.darkTheme ?? state.theme) : state.theme;
  return candidate && candidate in PALETTE_OPAQUE_BG ? candidate : "neutral";
}

function resolveOpaqueBg(state: QuickEntryThemeState, dark: boolean): string {
  const customSurface = dark ? state.customPalette?.dark?.surface : state.customPalette?.light?.surface;
  if (customSurface && /^#[0-9a-fA-F]{6}$/.test(customSurface)) return customSurface;
  const palette = resolveActivePalette(state, dark);
  return dark ? PALETTE_OPAQUE_BG[palette].dark : PALETTE_OPAQUE_BG[palette].light;
}

function formatChordForHtml(chord: string, isMac: boolean): string {
  const trimmed = chord.trim();
  if (!trimmed) return "";
  if (isMac) return trimmed;
  const mods: string[] = [];
  let rest = trimmed;
  while (rest.length > 0 && "⌃⌥⇧⌘".includes(rest[0] as string)) {
    mods.push(rest[0] as string);
    rest = rest.slice(1);
  }
  const out: string[] = [];
  if (mods.includes("⌘") || mods.includes("⌃")) out.push("Ctrl");
  if (mods.includes("⌘") && mods.includes("⌃")) out.push("Win");
  if (mods.includes("⌥")) out.push("Alt");
  if (mods.includes("⇧")) out.push("Shift");
  out.push(rest);
  return out.join("+");
}

function buildQuickEntryCsp(nonce: string): string {
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${nonce}'`,
    "img-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

export function buildQuickEntryHtml(options: {
  dark: boolean;
  nonce: string;
  transparent: boolean;
  nativeVibrancy?: boolean;
  theme?: DesktopTrayPalette;
  locale?: Locale;
  platform?: NodeJS.Platform;
  voiceDictateShortcut?: string;
}): string {
  const appearance = options.dark ? "dark" : "light";
  const initialTheme = options.theme ?? "neutral";
  const initialLocale = normalizeDesktopLocale(options.locale);
  const platform = options.platform ?? process.platform;
  const isMac = platform === "darwin";
  const isNativeVibrancy = Boolean(options.nativeVibrancy);
  const isFloatingCard = options.transparent && !isNativeVibrancy;
  const initCopy = QUICK_ENTRY_COPY[initialLocale];
  const initialVoiceChord =
    options.voiceDictateShortcut === undefined ? DEFAULT_VOICE_SHORTCUT : options.voiceDictateShortcut;
  const initialVoiceKbd = formatChordForHtml(initialVoiceChord, isMac);
  const initTabKbd = isMac ? "⇥" : "Tab";
  const bodyPad = isFloatingCard ? "10px" : "0px";
  const csp = buildQuickEntryCsp(options.nonce);

  return `<!doctype html>
<html lang="${initialLocale}" data-appearance="${appearance}" data-theme="${initialTheme}"${isNativeVibrancy ? ' data-native-vibrancy="true"' : ""}${isFloatingCard ? ' data-floating="true"' : ""}>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<title>${initCopy.title}</title>
<style>
  :root {
    --radius-dialog: 28px;
    --radius-control: 14px;
    --radius-pill: 999px;
    --radius-round: 50%;
    --motion-feedback: 120ms;
    --motion-surface: 180ms;
    --ease-standard: cubic-bezier(0.2, 0, 0, 1);
    --font-sans: -apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;

    /* Default neutral light palette (synced live with Workbench palettes.css) */
    --p-surface: #ffffff;
    --p-raised: #ffffff;
    --p-inset: #eceef2;
    --p-text: #18191d;
    --p-secondary: #5e626c;
    --p-muted: #6d727d;
    --p-border: #e2e5ea;
    --p-selection: #ebedf2;
    --p-accent: #2e3138;
    --p-button: #1b1d22;
    --p-button-text: #ffffff;
    --status-err: #c93b42;

    --glass: 0.3;
    --glass-curve: calc(var(--glass) * (2 - var(--glass)));

    --surface-bg: var(--p-surface);
    --surface-sheen: linear-gradient(166deg, rgba(255, 255, 255, 0.45) 0%, transparent 48%, rgba(22, 35, 43, 0.025) 100%);
    --seg-bg: color-mix(in srgb, var(--p-inset) 86%, transparent);
    --seg-active-bg: color-mix(in srgb, var(--p-raised) 96%, transparent);
    --pill-bg: color-mix(in srgb, var(--p-surface) 44%, transparent);
    --border-hairline: color-mix(in srgb, var(--p-border) 86%, transparent);
    --divider: color-mix(in srgb, var(--p-text) 10%, transparent);
    --hover: color-mix(in srgb, var(--p-text) 6%, transparent);
    --accent-soft: color-mix(in srgb, var(--p-accent) 11%, transparent);
    --err-soft: color-mix(in srgb, var(--status-err) 11%, transparent);
    --err-border: color-mix(in srgb, var(--status-err) 28%, transparent);
    --kbd-bg: color-mix(in srgb, var(--p-text) 5.5%, transparent);
    --kbd-border: color-mix(in srgb, var(--p-text) 11%, transparent);
    --rim: rgba(255, 255, 255, 0.92);
    --rim-bottom: rgba(22, 35, 43, 0.06);
    --edge: rgba(255, 255, 255, 0.56);
    --outer-hairline: rgba(24, 25, 29, 0.11);
    --focus-glow: 0 0 0 2.5px color-mix(in srgb, var(--p-accent) 20%, transparent);
    --shadow: 0 2px 10px rgba(22, 35, 43, 0.08), 0 18px 38px -8px rgba(22, 35, 43, 0.22);
  }

  /* ── Six curated palettes (Light) ── */
  :root[data-theme="ramulus"][data-appearance="light"] {
    --p-surface: #fbfcfa; --p-raised: #ffffff; --p-inset: #e8eee8;
    --p-text: #1d2722; --p-secondary: #57655e; --p-muted: #65746c;
    --p-border: #d6e0d8; --p-selection: #deece4; --p-accent: #276952;
    --p-button: #276952; --p-button-text: #ffffff;
  }
  :root[data-theme="paper"][data-appearance="light"] {
    --p-surface: #fdfbf7; --p-raised: #fffefa; --p-inset: #ece5d8;
    --p-text: #29231c; --p-secondary: #695d4f; --p-muted: #776b5c;
    --p-border: #e0d6c5; --p-selection: #ebe0cf; --p-accent: #8b5328;
    --p-button: #8b5328; --p-button-text: #ffffff;
  }
  :root[data-theme="rose"][data-appearance="light"] {
    --p-surface: #fdfafb; --p-raised: #ffffff; --p-inset: #efe5e8;
    --p-text: #2d1f23; --p-secondary: #6d585e; --p-muted: #7a656b;
    --p-border: #e3d3d8; --p-selection: #f1dfe4; --p-accent: #a13d56;
    --p-button: #a13d56; --p-button-text: #ffffff;
  }
  :root[data-theme="iris"][data-appearance="light"] {
    --p-surface: #fbfafd; --p-raised: #ffffff; --p-inset: #e8e5f3;
    --p-text: #211e30; --p-secondary: #5f5a75; --p-muted: #6d6884;
    --p-border: #d9d4e8; --p-selection: #e6e0f5; --p-accent: #5e4796;
    --p-button: #5e4796; --p-button-text: #ffffff;
  }
  :root[data-theme="slate"][data-appearance="light"] {
    --p-surface: #f9fbfd; --p-raised: #ffffff; --p-inset: #e6edf5;
    --p-text: #1a2535; --p-secondary: #536378; --p-muted: #627287;
    --p-border: #d3dde8; --p-selection: #dde8f5; --p-accent: #2e5c91;
    --p-button: #2e5c91; --p-button-text: #ffffff;
  }

  /* ── Six curated palettes (Dark) ── */
  :root[data-appearance="dark"] {
    color-scheme: dark;
    --p-surface: #18191e; --p-raised: #22242c; --p-inset: #101114;
    --p-text: #edeff4; --p-secondary: #9fa5b2; --p-muted: #8c93a2;
    --p-border: #2a2d36; --p-selection: #282c36; --p-accent: #d5dae5;
    --p-button: #e4e7ee; --p-button-text: #141519;
    --status-err: #f0898d;

    --surface-sheen: linear-gradient(166deg, rgba(255, 255, 255, 0.065) 0%, transparent 45%, rgba(0, 0, 0, 0.2) 100%);
    --seg-bg: color-mix(in srgb, var(--p-inset) 72%, transparent);
    --seg-active-bg: color-mix(in srgb, var(--p-raised) 92%, transparent);
    --pill-bg: color-mix(in srgb, #ffffff 4.5%, transparent);
    --border-hairline: rgba(255, 255, 255, 0.11);
    --divider: rgba(255, 255, 255, 0.09);
    --hover: rgba(255, 255, 255, 0.08);
    --accent-soft: color-mix(in srgb, var(--p-accent) 14%, transparent);
    --err-soft: color-mix(in srgb, var(--status-err) 14%, transparent);
    --err-border: color-mix(in srgb, var(--status-err) 34%, transparent);
    --kbd-bg: rgba(255, 255, 255, 0.075);
    --kbd-border: rgba(255, 255, 255, 0.13);
    --rim: rgba(255, 255, 255, 0.19);
    --rim-bottom: rgba(0, 0, 0, 0.34);
    --edge: rgba(255, 255, 255, 0.085);
    --outer-hairline: rgba(255, 255, 255, 0.12);
    --shadow: 0 2px 12px rgba(0, 0, 0, 0.38), 0 18px 42px -6px rgba(0, 0, 0, 0.66);
  }
  :root[data-theme="ramulus"][data-appearance="dark"] {
    --p-surface: #171d1a; --p-raised: #202924; --p-inset: #0f1411;
    --p-text: #e8efe9; --p-secondary: #9fb0a5; --p-muted: #8a9c91;
    --p-border: #2b3630; --p-selection: #243b30; --p-accent: #84cfa8;
    --p-button: #84cfa8; --p-button-text: #121815;
  }
  :root[data-theme="paper"][data-appearance="dark"] {
    --p-surface: #1c1814; --p-raised: #26211b; --p-inset: #13100d;
    --p-text: #f1eadc; --p-secondary: #b5a998; --p-muted: #a09381;
    --p-border: #362e24; --p-selection: #3a2e20; --p-accent: #e2b77b;
    --p-button: #e2b77b; --p-button-text: #1a1510;
  }
  :root[data-theme="rose"][data-appearance="dark"] {
    --p-surface: #1d171c; --p-raised: #282026; --p-inset: #141013;
    --p-text: #f3eaee; --p-secondary: #b8a3ac; --p-muted: #a38f98;
    --p-border: #3a2d36; --p-selection: #3c2632; --p-accent: #eaa5b6;
    --p-button: #eaa5b6; --p-button-text: #1c1419;
  }
  :root[data-theme="iris"][data-appearance="dark"] {
    --p-surface: #191722; --p-raised: #23202f; --p-inset: #111017;
    --p-text: #eeecf8; --p-secondary: #aba6c4; --p-muted: #9791b3;
    --p-border: #302c3f; --p-selection: #2e2747; --p-accent: #c0adf2;
    --p-button: #c0adf2; --p-button-text: #171422;
  }
  :root[data-theme="slate"][data-appearance="dark"] {
    --p-surface: #161c25; --p-raised: #1f2734; --p-inset: #0e1218;
    --p-text: #ebf2fb; --p-secondary: #a2b3c9; --p-muted: #8d9fb8;
    --p-border: #2a3545; --p-selection: #23344c; --p-accent: #93bef2;
    --p-button: #93bef2; --p-button-text: #121923;
  }

  /* Native macOS vibrancy material: NSVisualEffectView blurs desktop content cleanly behind the window,
     while a calibrated translucent palette wash + soft directional sheen let macOS's native rounded bezel
     and glass refraction shine continuously around every corner with zero sharp text bleed-through. */
  :root[data-native-vibrancy="true"]:not([data-glass="off"]) {
    --surface-bg: color-mix(in srgb, var(--p-surface) calc(100% - var(--glass-curve) * 54%), transparent);
    --surface-sheen:
      radial-gradient(120% 85% at 50% 0%, rgba(255, 255, 255, calc(0.24 + var(--glass-curve) * 0.24)) 0%, transparent 56%),
      linear-gradient(
        166deg,
        rgba(255, 255, 255, calc(0.14 + var(--glass-curve) * 0.2)) 0%,
        transparent 48%,
        rgba(22, 35, 43, calc(var(--glass-curve) * 0.04)) 100%
      );
    --seg-bg: color-mix(in srgb, var(--p-text) 6%, transparent);
    --seg-active-bg: color-mix(in srgb, var(--p-raised) 84%, transparent);
    --pill-bg: color-mix(in srgb, var(--p-raised) 48%, transparent);
  }
  :root[data-native-vibrancy="true"][data-appearance="dark"]:not([data-glass="off"]) {
    --surface-bg: color-mix(in srgb, var(--p-surface) calc(100% - var(--glass-curve) * 42%), transparent);
    --surface-sheen:
      radial-gradient(120% 85% at 50% 0%, rgba(255, 255, 255, calc(0.055 + var(--glass-curve) * 0.06)) 0%, transparent 54%),
      linear-gradient(
        166deg,
        rgba(255, 255, 255, calc(0.03 + var(--glass-curve) * 0.045)) 0%,
        transparent 44%,
        rgba(0, 0, 0, calc(var(--glass-curve) * 0.18)) 100%
      );
    --seg-bg: rgba(0, 0, 0, 0.28);
    --seg-active-bg: color-mix(in srgb, var(--p-raised) 82%, transparent);
    --pill-bg: rgba(255, 255, 255, 0.055);
  }

  @media (prefers-reduced-transparency: reduce) {
    :root {
      --surface-bg: var(--p-surface) !important;
      --surface-sheen: none !important;
      --seg-bg: var(--p-inset) !important;
      --seg-active-bg: var(--p-raised) !important;
      --rim: transparent !important;
      --rim-bottom: transparent !important;
      --edge: transparent !important;
    }
  }

  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: var(--font-sans);
    color: var(--p-text);
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }
  button {
    font-family: inherit;
    color: inherit;
    -webkit-tap-highlight-color: transparent;
  }
  button:focus:not(:focus-visible) {
    outline: none;
  }
  button:focus-visible {
    outline: none;
    box-shadow: var(--focus-glow);
  }
  .num { font-variant-numeric: tabular-nums; }

  .frame {
    width: 100%;
    height: 100%;
    padding: ${bodyPad};
    display: flex;
  }
  .card {
    flex: 1;
    display: flex;
    flex-direction: column;
    position: relative;
    background: var(--surface-sheen), var(--surface-bg);
    padding: 15px 17px 12px;
    -webkit-app-region: drag;
    box-shadow:
      inset 0 1px 0 var(--rim),
      inset 0 -1px 0 var(--rim-bottom),
      inset 0 0 0 1px var(--edge);
  }
  :root[data-floating="true"] .card {
    border-radius: var(--radius-dialog);
    border: 1px solid var(--outer-hairline);
    box-shadow:
      inset 0 1px 0 var(--rim),
      inset 0 -1px 0 var(--rim-bottom),
      inset 0 0 0 1px var(--edge),
      var(--shadow);
  }
  :root[data-native-vibrancy="true"] .card {
    border-radius: 0;
    border: none;
    box-shadow: inset 0 1px 0 var(--rim), inset 0 -1px 0 var(--rim-bottom);
  }

  .input-row {
    flex: 1;
    display: flex;
    align-items: flex-start;
    gap: 10px;
    min-height: 0;
  }

  /* Seamless inverted Ramulus brand emblem: accent ink directly on the frosted glass surface. */
  .brand-mark {
    width: 26px;
    height: 26px;
    margin-top: 1px;
    border-radius: var(--radius-round);
    background: transparent;
    color: var(--p-accent);
    opacity: 0.9;
    display: grid;
    place-items: center;
    flex-shrink: 0;
    transition: opacity var(--motion-feedback) var(--ease-standard), transform var(--motion-feedback) var(--ease-standard);
  }
  .brand-mark svg {
    width: 21px;
    height: 21px;
    display: block;
  }
  .card[data-voice="listening"] .brand-mark {
    opacity: 1;
  }

  textarea {
    flex: 1;
    width: 100%;
    height: 100%;
    border: none;
    outline: none;
    resize: none;
    background: transparent;
    color: var(--p-text);
    font-family: inherit;
    font-size: 15.5px;
    font-weight: 400;
    line-height: 1.5;
    letter-spacing: -0.008em;
    padding: 2px 0;
    -webkit-app-region: no-drag;
    user-select: text;
  }
  textarea::placeholder {
    color: var(--p-secondary);
    opacity: 0.85;
  }

  /* ── Compact inline voice recording / transcribing / error dock ── */
  .voice-bar {
    display: none;
    align-items: center;
    gap: 8px;
    min-height: 30px;
    margin: 4px 0 8px;
    padding: 4px 6px 4px 10px;
    border-radius: var(--radius-pill);
    background: var(--seg-bg);
    border: 1px solid var(--border-hairline);
    box-shadow: inset 0 1px 0 var(--edge);
    font-size: 12px;
    color: var(--p-text);
    -webkit-app-region: no-drag;
    animation: voice-bar-in var(--motion-surface) var(--ease-standard);
  }
  .voice-bar.visible {
    display: flex;
  }
  .voice-bar[data-state="error"] {
    background: var(--err-soft);
    border-color: var(--err-border);
    color: var(--status-err);
  }
  @keyframes voice-bar-in {
    from { opacity: 0; transform: translateY(3px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .voice-lead {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    flex-shrink: 0;
  }
  .voice-dot {
    width: 7px;
    height: 7px;
    border-radius: var(--radius-round);
    background: var(--status-err);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--status-err) 22%, transparent);
    animation: voice-pulse 1.2s ease-in-out infinite;
  }
  .voice-bar[data-silence="true"] .voice-dot {
    opacity: 0.55;
    animation: none;
  }
  @keyframes voice-pulse {
    0%, 100% { transform: scale(1); opacity: 1; }
    50% { transform: scale(0.84); opacity: 0.65; }
  }
  .voice-wave {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    height: 14px;
  }
  .voice-wave-bar {
    width: 2.5px;
    height: 14px;
    border-radius: 99px;
    background: var(--p-accent);
    opacity: 0.85;
    transform-origin: center;
    transform: scaleY(var(--lvl, 0.2));
    transition: transform 65ms linear;
  }
  .voice-timer {
    font-size: 11.5px;
    font-weight: 500;
    color: var(--p-secondary);
  }
  .voice-msg {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--p-secondary);
  }
  .voice-bar[data-state="error"] .voice-msg {
    color: var(--status-err);
  }
  .voice-acts {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }
  .voice-mini-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 22px;
    padding: 0 8px;
    border: 1px solid var(--border-hairline);
    border-radius: var(--radius-pill);
    background: var(--seg-active-bg);
    color: var(--p-text);
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    transition: background var(--motion-feedback) var(--ease-standard), transform var(--motion-feedback) var(--ease-standard);
  }
  .voice-mini-btn:hover {
    background: var(--hover);
  }
  .voice-mini-btn.primary {
    border-color: transparent;
    background: var(--p-button);
    color: var(--p-button-text);
  }
  .voice-mini-btn.primary:hover {
    opacity: 0.92;
  }
  .voice-mini-btn.icon-only {
    width: 22px;
    padding: 0;
    justify-content: center;
    border-color: transparent;
    background: transparent;
    color: var(--p-secondary);
  }
  .voice-mini-btn.icon-only:hover {
    background: var(--hover);
    color: var(--p-text);
  }
  .voice-mini-btn:active {
    transform: scale(0.95);
  }

  /* Soft tapered glass divider */
  .divider {
    height: 1px;
    flex-shrink: 0;
    background: linear-gradient(90deg, transparent 0%, var(--divider) 8%, var(--divider) 92%, transparent 100%);
    margin-bottom: 10px;
  }

  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    -webkit-app-region: drag;
  }
  .group {
    display: flex;
    align-items: center;
    gap: 7px;
    -webkit-app-region: no-drag;
    min-width: 0;
  }

  /* Concentric segmented switcher + integrated Tab keycap */
  .seg {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 3px 6px 3px 3px;
    border-radius: var(--radius-pill);
    background: var(--seg-bg);
    border: 1px solid var(--border-hairline);
    box-shadow: inset 0 1px 0 var(--edge);
  }
  .seg button.seg-opt {
    border: none;
    background: transparent;
    color: var(--p-secondary);
    font-size: 12.5px;
    font-weight: 500;
    padding: 5px 11px;
    border-radius: var(--radius-pill);
    cursor: pointer;
    white-space: nowrap;
    transition: background var(--motion-feedback) var(--ease-standard), color var(--motion-feedback) var(--ease-standard), box-shadow var(--motion-feedback) var(--ease-standard);
  }
  .seg button.seg-opt:hover:not([aria-pressed="true"]) {
    color: var(--p-text);
  }
  .seg button.seg-opt[aria-pressed="true"] {
    background: var(--seg-active-bg);
    color: var(--p-text);
    box-shadow: 0 1px 2.5px rgba(0, 0, 0, 0.08), inset 0 1px 0 var(--rim);
  }
  .seg-kbd-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    margin-left: 3px;
    margin-right: 1px;
    padding: 0;
    border: none;
    background: transparent;
    cursor: pointer;
    border-radius: 6px;
  }

  /* Keycap chips */
  .kbd-chip {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 6px;
    background: var(--kbd-bg);
    border: 1px solid var(--kbd-border);
    color: var(--p-secondary);
    font-family: var(--font-sans);
    font-size: 10.5px;
    font-weight: 500;
    line-height: 1;
    letter-spacing: 0.01em;
    white-space: nowrap;
  }
  .kbd-chip[hidden] {
    display: none;
  }
  .voice-mini-btn.primary .kbd-chip {
    height: 16px;
    padding: 0 4px;
    font-size: 10px;
    background: color-mix(in srgb, var(--p-button-text) 16%, transparent);
    border-color: color-mix(in srgb, var(--p-button-text) 24%, transparent);
    color: var(--p-button-text);
  }

  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    border: 1px solid var(--border-hairline);
    background: var(--pill-bg);
    color: var(--p-secondary);
    font-size: 12.5px;
    font-weight: 500;
    padding: 0 11px;
    border-radius: var(--radius-pill);
    cursor: pointer;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 var(--edge);
    transition: background var(--motion-feedback) var(--ease-standard), color var(--motion-feedback) var(--ease-standard), border-color var(--motion-feedback) var(--ease-standard), transform var(--motion-feedback) var(--ease-standard);
  }
  .pill:hover:not(:disabled) {
    background: var(--hover);
    color: var(--p-text);
  }
  .pill:active:not(:disabled) {
    transform: scale(0.97);
  }
  .pill:disabled {
    opacity: 0.52;
    cursor: default;
  }
  .pill[aria-pressed="true"] {
    background: var(--accent-soft);
    border-color: color-mix(in srgb, var(--p-accent) 44%, transparent);
    color: var(--p-accent);
  }
  .pill svg {
    flex-shrink: 0;
    display: block;
  }

  .voice-pill {
    padding: 0 8px 0 10px;
    gap: 6px;
  }
  .voice-pill.is-listening {
    background: var(--err-soft);
    border-color: var(--err-border);
    color: var(--status-err);
  }
  .voice-pill.is-listening .kbd-chip {
    background: color-mix(in srgb, var(--status-err) 14%, transparent);
    border-color: color-mix(in srgb, var(--status-err) 28%, transparent);
    color: var(--status-err);
  }
  .voice-pill.is-busy {
    color: var(--p-accent);
  }
  .voice-pill.is-error {
    border-color: var(--err-border);
    color: var(--status-err);
  }

  .spin {
    width: 13px;
    height: 13px;
    border-radius: var(--radius-round);
    border: 1.7px solid currentColor;
    border-top-color: transparent;
    display: inline-block;
    flex-shrink: 0;
    animation: spin 680ms linear infinite;
  }
  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  .thumb {
    width: 22px;
    height: 14px;
    border-radius: 4px;
    object-fit: cover;
    display: none;
  }
  .thumb.visible {
    display: inline-block;
  }

  .esc-hint {
    opacity: 0.78;
  }

  .send {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 30px;
    border: none;
    background: var(--p-button);
    color: var(--p-button-text);
    font-size: 12.5px;
    font-weight: 600;
    padding: 0 15px;
    border-radius: var(--radius-pill);
    cursor: pointer;
    white-space: nowrap;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);
    transition: opacity var(--motion-feedback) var(--ease-standard), transform var(--motion-feedback) var(--ease-standard);
  }
  .send:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .send:not(:disabled):active {
    transform: scale(0.97);
  }

  @media (prefers-reduced-motion: reduce) {
    .voice-bar, .voice-dot, .spin { animation: none !important; }
    * { transition: none !important; }
  }
</style>
</head>
<body>
  <div class="frame">
    <div id="card" class="card" data-voice="idle">
      <div class="input-row">
        <div class="brand-mark" aria-hidden="true">${RAMULUS_EMBLEM_SVG}</div>
        <textarea id="prompt" rows="2" placeholder="${initCopy.placeholder}" autocomplete="off" autofocus></textarea>
      </div>

      <div id="voice-bar" class="voice-bar" data-state="idle" role="status" aria-live="polite">
        <div id="voice-lead" class="voice-lead">
          <span id="voice-dot" class="voice-dot" aria-hidden="true"></span>
          <span id="voice-spin" class="spin" aria-hidden="true" hidden></span>
          <span id="voice-err-ic" aria-hidden="true" hidden>${qeIcon("info", 13)}</span>
          <span id="voice-wave" class="voice-wave" aria-hidden="true">
            <span class="voice-wave-bar"></span>
            <span class="voice-wave-bar"></span>
            <span class="voice-wave-bar"></span>
            <span class="voice-wave-bar"></span>
            <span class="voice-wave-bar"></span>
            <span class="voice-wave-bar"></span>
            <span class="voice-wave-bar"></span>
          </span>
          <span id="voice-timer" class="voice-timer num">0:00</span>
        </div>
        <span id="voice-msg" class="voice-msg"></span>
        <div class="voice-acts">
          <button type="button" id="voice-settings-btn" class="voice-mini-btn" hidden>
            <span id="voice-settings-ic" aria-hidden="true">${qeIcon("sliders", 12)}</span>
            <span id="voice-settings-lbl">${initCopy.voiceOpenSettings}</span>
          </button>
          <button type="button" id="voice-cancel-btn" class="voice-mini-btn icon-only" aria-label="${initCopy.voiceCancel}" title="${initCopy.voiceCancel} (Esc)">
            ${qeIcon("x", 12)}
          </button>
          <button type="button" id="voice-done-btn" class="voice-mini-btn primary" aria-label="${initCopy.voiceDone}" hidden>
            ${qeIcon("check", 12)}
            <span id="voice-done-lbl">${initCopy.voiceDone}</span>
            <kbd id="voice-done-kbd" class="kbd-chip" aria-hidden="true"${initialVoiceKbd ? "" : " hidden"}>${initialVoiceKbd}</kbd>
          </button>
        </div>
      </div>

      <div class="divider" aria-hidden="true"></div>

      <div class="toolbar">
        <div class="group">
          <div id="target-group" class="seg" role="group" aria-label="${initCopy.destinationAria}" title="${initCopy.switchTargetTitle}">
            <button type="button" id="target-new" class="seg-opt" aria-pressed="true">${initCopy.newChat}</button>
            <button type="button" id="target-companion" class="seg-opt" aria-pressed="false">${initCopy.companion}</button>
            <button type="button" id="target-toggle-kbd" class="seg-kbd-btn" tabindex="-1" title="${initCopy.switchTargetTitle}" aria-label="${initCopy.switchTargetTitle}">
              <kbd id="seg-kbd" class="kbd-chip">${initTabKbd}</kbd>
            </button>
          </div>
          <button type="button" id="snap-btn" class="pill" aria-pressed="false" title="${initCopy.snapTitle}">
            <span id="snap-ic" aria-hidden="true">${qeIcon("camera", 14)}</span>
            <img id="snap-thumb" class="thumb" alt="" />
            <span id="snap-label">${initCopy.snap}</span>
          </button>
        </div>
        <div class="group">
          <button type="button" id="voice-btn" class="pill voice-pill" aria-pressed="false" aria-label="${initCopy.voiceStart}" title="${initCopy.voiceStart}${initialVoiceKbd ? ` (${initialVoiceKbd})` : ""}">
            <span id="voice-btn-ic" aria-hidden="true">${qeIcon("mic", 14)}</span>
            <span id="voice-btn-spin" class="spin" aria-hidden="true" hidden></span>
            <kbd id="voice-kbd" class="kbd-chip" aria-hidden="true"${initialVoiceKbd ? "" : " hidden"}>${initialVoiceKbd}</kbd>
          </button>
          <kbd class="kbd-chip esc-hint" aria-hidden="true">Esc</kbd>
          <button type="button" id="send-btn" class="send" disabled>${initCopy.send}</button>
        </div>
      </div>
    </div>
  </div>
  <template id="tpl-mic">${qeIcon("mic", 14)}</template>
  <template id="tpl-stop">${qeIcon("stop", 14)}</template>
  <template id="tpl-sliders">${qeIcon("sliders", 12)}</template>
  <template id="tpl-lock">${qeIcon("lock", 12)}</template>
  <script nonce="${options.nonce}">
    (() => {
      const api = window.ramulusQuickEntry;
      const rootEl = document.documentElement;
      const cardEl = document.getElementById("card");
      const promptEl = document.getElementById("prompt");
      const targetGroupEl = document.getElementById("target-group");
      const targetNewBtn = document.getElementById("target-new");
      const targetCompanionBtn = document.getElementById("target-companion");
      const targetToggleKbdBtn = document.getElementById("target-toggle-kbd");
      const segKbdEl = document.getElementById("seg-kbd");
      const snapBtn = document.getElementById("snap-btn");
      const snapIc = document.getElementById("snap-ic");
      const snapThumb = document.getElementById("snap-thumb");
      const snapLabel = document.getElementById("snap-label");
      const voiceBtn = document.getElementById("voice-btn");
      const voiceBtnIc = document.getElementById("voice-btn-ic");
      const voiceBtnSpin = document.getElementById("voice-btn-spin");
      const voiceKbdEl = document.getElementById("voice-kbd");
      const voiceBar = document.getElementById("voice-bar");
      const voiceDot = document.getElementById("voice-dot");
      const voiceSpin = document.getElementById("voice-spin");
      const voiceErrIc = document.getElementById("voice-err-ic");
      const voiceWave = document.getElementById("voice-wave");
      const voiceWaveBars = Array.from(voiceWave ? voiceWave.querySelectorAll(".voice-wave-bar") : []);
      const voiceTimer = document.getElementById("voice-timer");
      const voiceMsg = document.getElementById("voice-msg");
      const voiceSettingsBtn = document.getElementById("voice-settings-btn");
      const voiceSettingsIc = document.getElementById("voice-settings-ic");
      const voiceSettingsLbl = document.getElementById("voice-settings-lbl");
      const voiceCancelBtn = document.getElementById("voice-cancel-btn");
      const voiceDoneBtn = document.getElementById("voice-done-btn");
      const voiceDoneLbl = document.getElementById("voice-done-lbl");
      const voiceDoneKbd = document.getElementById("voice-done-kbd");
      const sendBtn = document.getElementById("send-btn");
      const tplMic = document.getElementById("tpl-mic");
      const tplStop = document.getElementById("tpl-stop");
      const tplSliders = document.getElementById("tpl-sliders");
      const tplLock = document.getElementById("tpl-lock");

      const COPY = ${JSON.stringify(QUICK_ENTRY_COPY)};
      const DEFAULT_VOICE = ${JSON.stringify(DEFAULT_VOICE_SHORTCUT)};
      const BAR_WEIGHTS = [0.62, 0.84, 1.0, 0.96, 1.0, 0.82, 0.6];
      const CUSTOM_PROP_MAP = [
        ["surface", "--p-surface"],
        ["raised", "--p-raised"],
        ["inset", "--p-inset"],
        ["text", "--p-text"],
        ["secondary", "--p-secondary"],
        ["muted", "--p-muted"],
        ["border", "--p-border"],
        ["selection", "--p-selection"],
        ["accent", "--p-accent"],
        ["button", "--p-button"],
        ["buttonText", "--p-button-text"],
      ];
      const CODE_TO_KEY = {
        Comma: ",", Period: ".", Slash: "/", Semicolon: ";", Quote: "'",
        BracketLeft: "[", BracketRight: "]", Backslash: "\\\\", Minus: "-",
        Equal: "=", Backquote: "\`", Space: "Space", Tab: "Tab",
      };
      for (let i = 65; i <= 90; i++) CODE_TO_KEY["Key" + String.fromCharCode(i)] = String.fromCharCode(i);
      for (let i = 0; i <= 9; i++) CODE_TO_KEY["Digit" + String(i)] = String(i);

      let isMac = ${JSON.stringify(isMac)};
      let locale = ${JSON.stringify(initialLocale)};
      let voiceShortcutChord = ${JSON.stringify(initialVoiceChord)};
      let target = "new";
      let imageDataUrl = null;
      let busy = false;
      let lastState = null;

      // Voice dictation state
      let voicePhase = "idle"; // idle | starting | listening | transcribing | error
      let voiceErrCode = null;
      let voiceErrText = "";
      let voiceSessionSeq = 0;
      let voiceStartedAt = 0;
      let voiceElapsedMs = 0;
      let voicePeak = 0;
      let voiceSilence = false;
      let voiceTimerId = null;
      let voiceStream = null;
      let voiceCtx = null;
      let voiceProcessor = null;
      let voiceSource = null;
      let voiceGain = null;
      let voiceChunks = [];
      let voiceTotalSamples = 0;
      let voiceSampleRate = 16000;
      let voiceLevels = new Array(BAR_WEIGHTS.length).fill(0);

      function currentCopy() {
        return COPY[locale] || COPY.en;
      }

      function swapIcon(container, tpl) {
        if (!container || !tpl) return;
        container.textContent = "";
        container.appendChild(tpl.content.cloneNode(true));
      }

      function parseChord(raw) {
        const s = typeof raw === "string" ? raw.trim() : "";
        if (!s) return null;
        const mods = [];
        let i = 0;
        while (i < s.length && "⌃⌥⇧⌘".includes(s[i])) {
          if (!mods.includes(s[i])) mods.push(s[i]);
          i++;
        }
        const key = s.slice(i);
        if (!key) return null;
        return { mods, key: key.length === 1 ? key.toUpperCase() : key };
      }

      function formatChord(raw) {
        const parsed = parseChord(raw);
        if (!parsed) return "";
        if (isMac) return parsed.mods.join("") + parsed.key;
        const out = [];
        if (parsed.mods.includes("⌘") || parsed.mods.includes("⌃")) out.push("Ctrl");
        if (parsed.mods.includes("⌘") && parsed.mods.includes("⌃")) out.push("Win");
        if (parsed.mods.includes("⌥")) out.push("Alt");
        if (parsed.mods.includes("⇧")) out.push("Shift");
        out.push(parsed.key);
        return out.join("+");
      }

      function eventMatchesVoiceChord(event) {
        if (!voiceShortcutChord || event.isComposing || event.keyCode === 229) return false;
        const parsed = parseChord(voiceShortcutChord);
        if (!parsed) return false;
        const fromCode = event.code ? CODE_TO_KEY[event.code] : undefined;
        let key = null;
        if (event.altKey && fromCode) key = fromCode;
        else if (event.key === " ") key = "Space";
        else if (event.key && event.key.length === 1) key = event.key.toUpperCase();
        else key = fromCode || event.key || null;
        if (!key || key !== parsed.key) return false;
        const needCtrl = parsed.mods.includes("⌃");
        const needAlt = parsed.mods.includes("⌥");
        const needShift = parsed.mods.includes("⇧");
        const needMeta = parsed.mods.includes("⌘");
        if (event.altKey !== needAlt || event.shiftKey !== needShift) return false;
        if (isMac) return event.metaKey === needMeta && event.ctrlKey === needCtrl;
        if (needMeta && !needCtrl) return (event.ctrlKey || event.metaKey) && !(event.ctrlKey && event.metaKey);
        return event.metaKey === needMeta && event.ctrlKey === needCtrl;
      }

      function formatDuration(ms) {
        const sec = Math.max(0, Math.floor(ms / 1000));
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        return m + ":" + (s < 10 ? "0" : "") + s;
      }

      function formatSwitchTitle() {
        const c = currentCopy();
        if (isMac) return c.switchTargetTitle;
        return c.switchTargetTitle.replace(/⌘/g, "Ctrl+");
      }

      function applyPaletteAndGlass(state) {
        if (!state || typeof state !== "object") return;
        lastState = state;
        if (typeof state.platform === "string") isMac = state.platform === "darwin";
        const dark = Boolean(state.dark);
        rootEl.dataset.appearance = dark ? "dark" : "light";
        const palette = (dark ? state.darkTheme || state.theme : state.theme) || "neutral";
        rootEl.dataset.theme = palette;
        if (state.nativeVibrancy) rootEl.dataset.nativeVibrancy = "true";
        else delete rootEl.dataset.nativeVibrancy;

        const glassPct = dark ? state.darkGlass : state.glass;
        const effGlass = typeof glassPct === "number" && Number.isFinite(glassPct) ? Math.max(0, Math.min(100, glassPct)) : 30;
        rootEl.style.setProperty("--glass", (effGlass / 100).toFixed(2));
        if (effGlass <= 0) rootEl.dataset.glass = "off";
        else delete rootEl.dataset.glass;

        const customVariant = state.customPalette ? (dark ? state.customPalette.dark : state.customPalette.light) : null;
        for (const [k, cssVar] of CUSTOM_PROP_MAP) {
          const val = customVariant && typeof customVariant[k] === "string" ? customVariant[k] : "";
          if (/^#[0-9a-fA-F]{6}$/.test(val)) rootEl.style.setProperty(cssVar, val);
          else rootEl.style.removeProperty(cssVar);
        }

        if (typeof state.voiceDictateShortcut === "string") {
          voiceShortcutChord = state.voiceDictateShortcut;
        }
        if (typeof state.locale === "string" && COPY[state.locale]) {
          locale = state.locale;
        }
        applyLocale();
        syncState();
      }

      function applyLocale() {
        const c = currentCopy();
        const switchTitle = formatSwitchTitle();
        const kbdText = formatChord(voiceShortcutChord);
        rootEl.lang = locale;
        document.title = c.title;
        if (targetGroupEl) {
          targetGroupEl.setAttribute("aria-label", c.destinationAria);
          targetGroupEl.title = switchTitle;
        }
        if (targetToggleKbdBtn) {
          targetToggleKbdBtn.title = switchTitle;
          targetToggleKbdBtn.setAttribute("aria-label", switchTitle);
        }
        if (segKbdEl) segKbdEl.textContent = isMac ? "⇥" : "Tab";
        promptEl.placeholder = c.placeholder;
        targetNewBtn.textContent = c.newChat;
        targetCompanionBtn.textContent = c.companion;
        snapBtn.title = c.snapTitle;
        sendBtn.textContent = c.send;
        voiceDoneLbl.textContent = c.voiceDone;
        voiceDoneBtn.setAttribute("aria-label", c.voiceDone);
        voiceCancelBtn.title = c.voiceCancel + " (Esc)";
        voiceCancelBtn.setAttribute("aria-label", c.voiceCancel);
        voiceKbdEl.textContent = kbdText;
        voiceKbdEl.hidden = !kbdText;
        voiceDoneKbd.textContent = kbdText;
        voiceDoneKbd.hidden = !kbdText;
      }

      function syncVoiceUi() {
        const c = currentCopy();
        const kbdText = formatChord(voiceShortcutChord);
        const listening = voicePhase === "listening";
        const busyVoice = voicePhase === "starting" || voicePhase === "transcribing";
        const isErr = voicePhase === "error";

        cardEl.dataset.voice = voicePhase;
        voiceBtn.classList.toggle("is-listening", listening);
        voiceBtn.classList.toggle("is-busy", busyVoice);
        voiceBtn.classList.toggle("is-error", isErr);
        voiceBtn.setAttribute("aria-pressed", String(listening));
        voiceBtn.disabled = busy || voicePhase === "transcribing";

        const btnLabel = listening
          ? c.voiceStop
          : voicePhase === "transcribing"
            ? c.voiceTranscribing
            : voicePhase === "starting"
              ? c.voiceStarting
              : c.voiceStart;
        voiceBtn.setAttribute("aria-label", btnLabel);
        voiceBtn.title = kbdText ? btnLabel + " (" + kbdText + ")" : btnLabel;

        voiceBtnIc.hidden = busyVoice;
        voiceBtnSpin.hidden = !busyVoice;
        if (!busyVoice) {
          swapIcon(voiceBtnIc, listening ? tplStop : tplMic);
        }

        const showBar = voicePhase !== "idle";
        voiceBar.classList.toggle("visible", showBar);
        voiceBar.dataset.state = voicePhase;
        if (voiceSilence && listening) voiceBar.dataset.silence = "true";
        else delete voiceBar.dataset.silence;
        voiceBar.setAttribute("role", isErr ? "alert" : "status");

        voiceDot.hidden = !listening;
        voiceWave.hidden = !listening;
        voiceSpin.hidden = !busyVoice;
        voiceErrIc.hidden = !isErr;
        voiceTimer.hidden = !(listening || (voicePhase === "transcribing" && voiceElapsedMs >= 1000));
        voiceTimer.textContent = formatDuration(voiceElapsedMs);

        if (listening) {
          for (let i = 0; i < voiceWaveBars.length; i++) {
            const lvl = voiceLevels[i] || 0;
            const scaled = Math.max(0.18, Math.min(1, 0.18 + lvl * BAR_WEIGHTS[i] * 0.92));
            voiceWaveBars[i].style.setProperty("--lvl", scaled.toFixed(3));
          }
        }

        voiceMsg.textContent = listening
          ? voiceSilence
            ? c.voiceSilenceHint
            : c.voiceListening
          : voicePhase === "starting"
            ? c.voiceStarting
            : voicePhase === "transcribing"
              ? c.voiceTranscribing
              : voiceErrText;

        voiceDoneBtn.hidden = !listening;
        voiceCancelBtn.hidden = !showBar;

        const showMicPerm = isErr && voiceErrCode === "mic_denied";
        const showVoiceSet = isErr && (voiceErrCode === "no_model" || voiceErrCode === "no_engine");
        voiceSettingsBtn.hidden = !(showMicPerm || showVoiceSet);
        if (showMicPerm) {
          swapIcon(voiceSettingsIc, tplLock);
          voiceSettingsLbl.textContent = c.voiceOpenMicPermission;
          voiceSettingsBtn.dataset.target = "systemPermissions";
        } else if (showVoiceSet) {
          swapIcon(voiceSettingsIc, tplSliders);
          voiceSettingsLbl.textContent = c.voiceOpenSettings;
          voiceSettingsBtn.dataset.target = "voice";
        }
      }

      function syncState() {
        const c = currentCopy();
        targetNewBtn.setAttribute("aria-pressed", String(target === "new"));
        targetCompanionBtn.setAttribute("aria-pressed", String(target === "companion"));
        const hasSnap = typeof imageDataUrl === "string" && imageDataUrl.length > 0;
        snapBtn.setAttribute("aria-pressed", String(hasSnap));
        snapLabel.textContent = hasSnap ? c.snapped : c.snap;
        if (hasSnap) {
          snapThumb.src = imageDataUrl;
          snapThumb.classList.add("visible");
          snapIc.hidden = true;
        } else {
          snapThumb.removeAttribute("src");
          snapThumb.classList.remove("visible");
          snapIc.hidden = false;
        }
        const canSend = !busy && voicePhase !== "transcribing" && (promptEl.value.trim().length > 0 || hasSnap);
        sendBtn.disabled = !canSend;
        syncVoiceUi();
      }

      function cleanupVoiceHardware() {
        if (voiceTimerId !== null) {
          clearInterval(voiceTimerId);
          voiceTimerId = null;
        }
        try { if (voiceProcessor) voiceProcessor.onaudioprocess = null; } catch {}
        try { if (voiceProcessor) voiceProcessor.disconnect(); } catch {}
        try { if (voiceSource) voiceSource.disconnect(); } catch {}
        try { if (voiceGain) voiceGain.disconnect(); } catch {}
        voiceProcessor = null;
        voiceSource = null;
        voiceGain = null;
        if (voiceStream) {
          try {
            for (const track of voiceStream.getTracks()) track.stop();
          } catch {}
          voiceStream = null;
        }
        if (voiceCtx) {
          try {
            if (voiceCtx.state !== "closed") void voiceCtx.close().catch(() => {});
          } catch {}
          voiceCtx = null;
        }
        voiceChunks = [];
        voiceTotalSamples = 0;
        voiceLevels = new Array(BAR_WEIGHTS.length).fill(0);
      }

      function cancelVoice() {
        voiceSessionSeq += 1;
        cleanupVoiceHardware();
        voicePhase = "idle";
        voiceErrCode = null;
        voiceErrText = "";
        voiceElapsedMs = 0;
        voiceSilence = false;
        syncState();
        promptEl.focus();
      }

      function setVoiceError(code, fallbackMsg) {
        const c = currentCopy();
        cleanupVoiceHardware();
        voicePhase = "error";
        voiceErrCode = code;
        const map = {
          mic_denied: c.voiceMicDenied,
          no_mic: c.voiceNoMic,
          host_offline: c.voiceHostOffline,
          no_model: c.voiceNoModel,
          no_engine: c.voiceNoEngine,
          empty_audio: c.voiceEmptyAudio,
          empty_transcript: c.voiceEmptyTranscript,
        };
        voiceErrText = map[code] || fallbackMsg || c.voiceFailed;
        syncState();
      }

      function encodeWav16k(chunks, totalLen, inputRate) {
        const merged = new Float32Array(totalLen);
        let pos = 0;
        for (const ch of chunks) {
          merged.set(ch, pos);
          pos += ch.length;
        }
        const targetRate = 16000;
        let samples = merged;
        if (Number.isFinite(inputRate) && inputRate > 0 && inputRate !== targetRate) {
          const ratio = inputRate / targetRate;
          const outLen = Math.max(1, Math.round(merged.length / ratio));
          const down = new Float32Array(outLen);
          for (let i = 0; i < outLen; i++) {
            const idx = i * ratio;
            const lo = Math.floor(idx);
            const hi = Math.min(merged.length - 1, lo + 1);
            const frac = idx - lo;
            down[i] = merged[lo] * (1 - frac) + merged[hi] * frac;
          }
          samples = down;
        }
        const dataSize = samples.length * 2;
        const buf = new ArrayBuffer(44 + dataSize);
        const view = new DataView(buf);
        const putStr = (off, str) => {
          for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
        };
        putStr(0, "RIFF");
        view.setUint32(4, 36 + dataSize, true);
        putStr(8, "WAVE");
        putStr(12, "fmt ");
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, targetRate, true);
        view.setUint32(28, targetRate * 2, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        putStr(36, "data");
        view.setUint32(40, dataSize, true);
        let off = 44;
        for (let i = 0; i < samples.length; i++) {
          const s = Math.max(-1, Math.min(1, samples[i]));
          view.setInt16(off, s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff), true);
          off += 2;
        }
        return new Uint8Array(buf);
      }

      function insertTranscript(text) {
        const clean = String(text || "").trim();
        if (!clean) return;
        const cur = promptEl.value;
        const start = typeof promptEl.selectionStart === "number" ? promptEl.selectionStart : cur.length;
        const end = typeof promptEl.selectionEnd === "number" ? promptEl.selectionEnd : cur.length;
        const before = cur.slice(0, start);
        const after = cur.slice(end);
        const needSpaceBefore = before.length > 0 && !/[\\s\\n([{“‘「『（【]$/.test(before);
        const needSpaceAfter = after.length > 0 && !/^[\\s\\n.,!?;:)\\]}”’」』）】]/.test(after);
        const insert = (needSpaceBefore ? " " : "") + clean + (needSpaceAfter ? " " : "");
        promptEl.value = before + insert + after;
        const caret = before.length + insert.length;
        promptEl.setSelectionRange(caret, caret);
        promptEl.focus();
      }

      async function finishVoice() {
        if (voicePhase !== "listening") return;
        const seq = voiceSessionSeq;
        const chunks = voiceChunks.slice();
        const total = voiceTotalSamples;
        const rate = voiceSampleRate;
        const peak = voicePeak;
        const elapsed = Date.now() - voiceStartedAt;
        cleanupVoiceHardware();

        if (total < 1600 || (elapsed >= 450 && peak < 0.008)) {
          setVoiceError("empty_audio");
          return;
        }

        voicePhase = "transcribing";
        voiceElapsedMs = elapsed;
        syncState();

        try {
          const wavBytes = encodeWav16k(chunks, total, rate);
          const res = await api?.transcribeAudio?.({
            audio: wavBytes,
            mime: "audio/wav",
            fileName: "dictation.wav",
          });
          if (seq !== voiceSessionSeq) return;
          if (!res || !res.ok) {
            setVoiceError(res?.code || "transcribe_failed", res?.message);
            return;
          }
          const text = typeof res.text === "string" ? res.text.trim() : "";
          if (!text) {
            setVoiceError("empty_transcript");
            return;
          }
          voicePhase = "idle";
          voiceErrCode = null;
          voiceErrText = "";
          voiceElapsedMs = 0;
          insertTranscript(text);
          syncState();
        } catch (err) {
          if (seq !== voiceSessionSeq) return;
          setVoiceError("transcribe_failed", err && err.message ? err.message : "");
        }
      }

      async function startVoice() {
        if (busy || !api?.transcribeAudio) return;
        const seq = ++voiceSessionSeq;
        cleanupVoiceHardware();
        voiceErrCode = null;
        voiceErrText = "";
        voicePeak = 0;
        voiceElapsedMs = 0;
        voiceSilence = false;
        voicePhase = "starting";
        syncState();

        // Pre-unlock AudioContext synchronously inside user gesture.
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        let ctx = null;
        if (AudioCtx) {
          try {
            ctx = new AudioCtx();
            if (ctx.state === "suspended" && typeof ctx.resume === "function") {
              void ctx.resume().catch(() => {});
            }
          } catch {
            ctx = null;
          }
        }

        if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
          if (ctx) try { void ctx.close().catch(() => {}); } catch {}
          setVoiceError("no_mic");
          return;
        }

        try {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          });
          if (seq !== voiceSessionSeq) {
            for (const track of stream.getTracks()) track.stop();
            if (ctx) try { void ctx.close().catch(() => {}); } catch {}
            return;
          }
          if (!ctx && AudioCtx) ctx = new AudioCtx();
          if (!ctx || typeof ctx.createMediaStreamSource !== "function" || typeof ctx.createScriptProcessor !== "function") {
            for (const track of stream.getTracks()) track.stop();
            setVoiceError("no_mic");
            return;
          }
          if (ctx.state === "suspended") {
            await ctx.resume().catch(() => {});
          }
          voiceStream = stream;
          voiceCtx = ctx;
          voiceSampleRate = ctx.sampleRate || 48000;
          voiceChunks = [];
          voiceTotalSamples = 0;
          const maxSamples = voiceSampleRate * 180; // 3 min cap
          let lastEmit = 0;

          voiceSource = ctx.createMediaStreamSource(stream);
          voiceProcessor = ctx.createScriptProcessor(4096, 1, 1);
          voiceGain = ctx.createGain();
          voiceGain.gain.value = 0;

          voiceProcessor.onaudioprocess = (ev) => {
            if (seq !== voiceSessionSeq || voicePhase !== "listening") return;
            const input = ev.inputBuffer.getChannelData(0);
            if (!input || input.length === 0) return;
            let sumSq = 0;
            for (let i = 0; i < input.length; i++) sumSq += input[i] * input[i];
            const rms = Math.sqrt(sumSq / input.length);
            const lvl = Math.min(1, Math.pow(rms * 5.2, 0.72));
            if (lvl > voicePeak) voicePeak = lvl;

            const remaining = maxSamples - voiceTotalSamples;
            if (remaining > 0) {
              const slice = input.length <= remaining ? new Float32Array(input) : new Float32Array(input.subarray(0, remaining));
              voiceChunks.push(slice);
              voiceTotalSamples += slice.length;
            }
            const now = Date.now();
            if (now - lastEmit >= 55) {
              lastEmit = now;
              voiceLevels = voiceLevels.slice(1).concat(lvl);
              syncVoiceUi();
            }
            if (voiceTotalSamples >= maxSamples) {
              void finishVoice();
            }
          };

          voiceSource.connect(voiceProcessor);
          voiceProcessor.connect(voiceGain);
          voiceGain.connect(ctx.destination);

          voiceStartedAt = Date.now();
          voicePhase = "listening";
          voiceTimerId = setInterval(() => {
            if (seq !== voiceSessionSeq || voicePhase !== "listening") return;
            voiceElapsedMs = Date.now() - voiceStartedAt;
            voiceSilence = voiceElapsedMs >= 4500 && voicePeak < 0.03;
            syncVoiceUi();
          }, 200);
          syncState();
        } catch (err) {
          if (ctx) try { void ctx.close().catch(() => {}); } catch {}
          if (seq !== voiceSessionSeq) return;
          const name = err && err.name ? String(err.name) : "";
          if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
            setVoiceError("mic_denied");
          } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
            setVoiceError("no_mic");
          } else {
            setVoiceError("transcribe_failed", err && err.message ? err.message : "");
          }
        }
      }

      function toggleVoice() {
        if (voicePhase === "listening") {
          void finishVoice();
          return;
        }
        if (voicePhase === "starting") {
          cancelVoice();
          return;
        }
        if (voicePhase === "transcribing") return;
        void startVoice();
      }

      function setTarget(next) {
        target = next === "companion" ? "companion" : "new";
        syncState();
        promptEl.focus();
      }

      function toggleTarget() {
        setTarget(target === "new" ? "companion" : "new");
      }

      function resetForm() {
        cancelVoice();
        promptEl.value = "";
        imageDataUrl = null;
        busy = false;
        syncState();
        promptEl.focus();
      }

      async function submit() {
        if (busy || !api) return;
        if (voicePhase === "listening") {
          await finishVoice();
          return;
        }
        if (voicePhase === "transcribing") return;
        if (voicePhase === "starting") cancelVoice();
        const text = promptEl.value.trim();
        if (!text && !imageDataUrl) return;
        busy = true;
        syncState();
        try {
          const payload = { text, target };
          if (imageDataUrl) payload.imageDataUrl = imageDataUrl;
          await api.submit(payload);
          resetForm();
        } catch {
          busy = false;
          syncState();
        }
      }

      targetNewBtn.addEventListener("click", () => setTarget("new"));
      targetCompanionBtn.addEventListener("click", () => setTarget("companion"));
      targetToggleKbdBtn?.addEventListener("click", () => toggleTarget());

      snapBtn.addEventListener("click", async () => {
        if (busy || !api) return;
        if (imageDataUrl) {
          imageDataUrl = null;
          syncState();
          promptEl.focus();
          return;
        }
        busy = true;
        snapLabel.textContent = currentCopy().capturing;
        syncState();
        try {
          const captured = await api.snapScreen();
          imageDataUrl = captured && typeof captured.dataUrl === "string" ? captured.dataUrl : null;
        } catch {
          imageDataUrl = null;
        } finally {
          busy = false;
          syncState();
          promptEl.focus();
        }
      });

      voiceBtn.addEventListener("mousedown", (e) => e.preventDefault());
      voiceBtn.addEventListener("click", () => toggleVoice());
      voiceCancelBtn.addEventListener("mousedown", (e) => e.preventDefault());
      voiceCancelBtn.addEventListener("click", () => cancelVoice());
      voiceDoneBtn.addEventListener("mousedown", (e) => e.preventDefault());
      voiceDoneBtn.addEventListener("click", () => void finishVoice());
      voiceSettingsBtn.addEventListener("click", () => {
        const dest = voiceSettingsBtn.dataset.target === "systemPermissions" ? "systemPermissions" : "voice";
        cancelVoice();
        void api?.openSettings?.(dest);
      });

      sendBtn.addEventListener("click", () => void submit());
      promptEl.addEventListener("input", syncState);

      function handleKeyDown(event) {
        if (event.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          if (voicePhase !== "idle") {
            cancelVoice();
            return;
          }
          void api?.close();
          return;
        }
        if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
          event.preventDefault();
          toggleTarget();
          return;
        }
        const primaryMod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
        if (primaryMod && !event.altKey && !event.shiftKey) {
          if (event.key === "1" || event.code === "Digit1") {
            event.preventDefault();
            setTarget("new");
            return;
          }
          if (event.key === "2" || event.code === "Digit2") {
            event.preventDefault();
            setTarget("companion");
            return;
          }
        }
        if (!event.repeat && eventMatchesVoiceChord(event)) {
          event.preventDefault();
          toggleVoice();
          return;
        }
        if (event.target === promptEl && event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          void submit();
        }
      }

      window.addEventListener("keydown", handleKeyDown, true);
      window.addEventListener("pagehide", () => cleanupVoiceHardware());
      document.addEventListener("visibilitychange", () => {
        if (document.hidden && (voicePhase === "listening" || voicePhase === "starting")) {
          cancelVoice();
        }
      });

      api?.onState?.((state) => applyPaletteAndGlass(state));
      api?.onThemeChange?.((dark) => {
        rootEl.dataset.appearance = dark ? "dark" : "light";
        if (lastState) applyPaletteAndGlass({ ...lastState, dark });
      });
      api?.onLocaleChange?.((nextLocale) => {
        locale = COPY[nextLocale] ? nextLocale : "en";
        applyLocale();
        syncState();
      });
      api?.onShow?.(() => {
        promptEl.focus();
      });

      applyLocale();
      syncState();
      promptEl.focus();
      void api?.getState?.().then((state) => applyPaletteAndGlass(state));
    })();
  </script>
</body>
</html>`;
}

function sanitizeQuickEntryPayload(raw: unknown): DesktopQuickEntryPayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const text = typeof rec.text === "string" ? rec.text.trim().slice(0, MAX_TEXT_LENGTH) : "";
  let imageDataUrl: string | undefined;
  if (typeof rec.imageDataUrl === "string") {
    const trimmed = rec.imageDataUrl.trim();
    if (
      (trimmed.startsWith("data:image/png;base64,") || trimmed.startsWith("data:image/jpeg;base64,")) &&
      Buffer.byteLength(trimmed) <= MAX_IMAGE_DATA_URL_BYTES
    ) {
      imageDataUrl = trimmed;
    }
  }
  if (!text && !imageDataUrl) return null;
  const target: "new" | "companion" = rec.target === "companion" ? "companion" : "new";
  return {
    text,
    ...(imageDataUrl ? { imageDataUrl } : {}),
    target,
  };
}

function sanitizeVoiceInput(raw: unknown): QuickEntryVoiceInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  let bytes: Uint8Array | null = null;
  if (rec.audio instanceof Uint8Array) {
    bytes = rec.audio;
  } else if (rec.audio instanceof ArrayBuffer) {
    bytes = new Uint8Array(rec.audio);
  } else if (ArrayBuffer.isView(rec.audio)) {
    bytes = new Uint8Array(rec.audio.buffer, rec.audio.byteOffset, rec.audio.byteLength);
  }
  if (!bytes || bytes.byteLength <= 44 || bytes.byteLength > MAX_VOICE_AUDIO_BYTES) return null;
  const rawMime = typeof rec.mime === "string" ? rec.mime.trim().toLowerCase() : "audio/wav";
  const mime = /^audio\/[a-z0-9.+-]{1,32}$/.test(rawMime) ? rawMime : "audio/wav";
  const rawName = typeof rec.fileName === "string" ? rec.fileName.trim() : "dictation.wav";
  const fileName = rawName.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 64) || "dictation.wav";
  return { audio: bytes, mime, fileName };
}

function isMicOnlyPermission(permission: string, details?: { mediaTypes?: readonly string[] }): boolean {
  if (permission === "microphone" || permission === "audioCapture") return true;
  if (permission !== "media") return false;
  const mediaTypes = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
  if (mediaTypes.includes("video")) return false;
  return mediaTypes.length === 0 || mediaTypes.includes("audio");
}

export function createQuickEntryController(options: QuickEntryControllerOptions): QuickEntryController {
  const platform = options.platform ?? process.platform;
  const isMac = platform === "darwin";
  let quickEntryWin: BrowserWindow | null = null;
  let registeredAccelerator: string | null = null;
  let themeState: QuickEntryThemeState = {
    locale: normalizeDesktopLocale(options.initialLocale),
    voiceDictateShortcut: DEFAULT_VOICE_SHORTCUT,
  };
  let activeVibrancy: boolean | null = null;
  let activeOpaqueBg: string | null = null;
  let activeHtml = "";
  let activeNonce = "";
  let capturing = false;
  let requestingMic = false;
  let disposed = false;

  const shouldUseNativeVibrancy = (): boolean => {
    if (!isMac || nativeTheme?.prefersReducedTransparency) return false;
    const dark = Boolean(nativeTheme?.shouldUseDarkColors);
    const activeGlass = (dark ? themeState.darkGlass : themeState.glass) ?? 30;
    return activeGlass > 0;
  };

  const syncWindowMaterial = (targetWin: BrowserWindow): void => {
    if (!targetWin || targetWin.isDestroyed?.()) return;
    const dark = Boolean(nativeTheme?.shouldUseDarkColors);
    if (isMac) {
      const wantVibrancy = shouldUseNativeVibrancy();
      if (wantVibrancy) {
        if (activeVibrancy !== true) {
          targetWin.setVibrancy?.("under-window");
          targetWin.setBackgroundColor?.("#00000000");
          activeVibrancy = true;
          activeOpaqueBg = null;
        }
      } else {
        const bg = resolveOpaqueBg(themeState, dark);
        if (activeVibrancy !== false) {
          targetWin.setBackgroundColor?.(bg);
          targetWin.setVibrancy?.(null);
          activeVibrancy = false;
          activeOpaqueBg = bg;
        } else if (activeOpaqueBg !== bg) {
          targetWin.setBackgroundColor?.(bg);
          activeOpaqueBg = bg;
        }
      }
      return;
    }
    const bg = resolveOpaqueBg(themeState, dark);
    if (activeOpaqueBg !== bg) {
      targetWin.setBackgroundColor?.(bg);
      activeOpaqueBg = bg;
    }
  };

  const buildStatePayload = (): QuickEntryStatePayload => ({
    locale: themeState.locale,
    dark: Boolean(nativeTheme?.shouldUseDarkColors),
    platform,
    nativeVibrancy: shouldUseNativeVibrancy(),
    ...(themeState.theme ? { theme: themeState.theme } : {}),
    ...(themeState.darkTheme ? { darkTheme: themeState.darkTheme } : {}),
    ...(themeState.customPalette ? { customPalette: themeState.customPalette } : {}),
    ...(themeState.glass !== undefined ? { glass: themeState.glass } : {}),
    ...(themeState.darkGlass !== undefined ? { darkGlass: themeState.darkGlass } : {}),
    voiceDictateShortcut:
      themeState.voiceDictateShortcut === undefined ? DEFAULT_VOICE_SHORTCUT : themeState.voiceDictateShortcut,
  });

  const pushState = (): void => {
    if (!quickEntryWin || quickEntryWin.isDestroyed?.()) return;
    syncWindowMaterial(quickEntryWin);
    quickEntryWin.webContents.send?.(QUICK_ENTRY_CHANNELS.statePush, buildStatePayload());
  };

  const isTrustedQuickEntrySender = (e: { sender: unknown; senderFrame: unknown }): boolean => {
    if (disposed || options.isQuitting()) return false;
    if (!quickEntryWin || quickEntryWin.isDestroyed?.()) return false;
    const wc = quickEntryWin.webContents;
    return e.sender === wc && e.senderFrame === wc.mainFrame;
  };

  if (typeof ipcMain?.handle === "function") {
    ipcMain.handle(QUICK_ENTRY_CHANNELS.getState, (e) => {
      if (!isTrustedQuickEntrySender(e)) {
        throw new Error("untrusted sender");
      }
      return buildStatePayload();
    });

    ipcMain.handle(QUICK_ENTRY_CHANNELS.submit, (e, rawPayload: unknown) => {
      if (!isTrustedQuickEntrySender(e)) {
        throw new Error("untrusted sender");
      }
      const payload = sanitizeQuickEntryPayload(rawPayload);
      if (!payload) return false;
      hide();
      options.onSubmit(payload);
      return true;
    });

    ipcMain.handle(QUICK_ENTRY_CHANNELS.close, (e) => {
      if (!isTrustedQuickEntrySender(e)) {
        throw new Error("untrusted sender");
      }
      hide();
    });

    ipcMain.handle(QUICK_ENTRY_CHANNELS.snap, async (e) => {
      if (!isTrustedQuickEntrySender(e)) {
        throw new Error("untrusted sender");
      }
      capturing = true;
      const wasVisible = Boolean(quickEntryWin && !quickEntryWin.isDestroyed?.() && quickEntryWin.isVisible?.());
      try {
        if (wasVisible) {
          quickEntryWin?.hide?.();
          await new Promise((resolve) => setTimeout(resolve, 75));
        }
        return await options.captureScreen();
      } finally {
        capturing = false;
        if (wasVisible && quickEntryWin && !quickEntryWin.isDestroyed?.() && !options.isQuitting()) {
          quickEntryWin.show?.();
          quickEntryWin.focus?.();
        }
      }
    });

    ipcMain.handle(QUICK_ENTRY_CHANNELS.transcribe, async (e, rawInput: unknown): Promise<QuickEntryVoiceResult> => {
      if (!isTrustedQuickEntrySender(e)) {
        throw new Error("untrusted sender");
      }
      if (!options.transcribeAudio) {
        return { ok: false, code: "host_offline" };
      }
      const input = sanitizeVoiceInput(rawInput);
      if (!input) {
        return { ok: false, code: "empty_audio" };
      }
      return await options.transcribeAudio(input);
    });

    ipcMain.handle(QUICK_ENTRY_CHANNELS.openSettings, (e, rawTarget: unknown) => {
      if (!isTrustedQuickEntrySender(e)) {
        throw new Error("untrusted sender");
      }
      if (rawTarget !== "voice" && rawTarget !== "systemPermissions") return;
      hide();
      options.onOpenSettings?.(rawTarget);
    });
  }

  const onThemeUpdated = () => {
    if (!quickEntryWin || quickEntryWin.isDestroyed?.()) return;
    syncWindowMaterial(quickEntryWin);
    quickEntryWin.webContents.send?.(QUICK_ENTRY_CHANNELS.theme, Boolean(nativeTheme?.shouldUseDarkColors));
    quickEntryWin.webContents.send?.(QUICK_ENTRY_CHANNELS.statePush, buildStatePayload());
  };
  nativeTheme?.on?.("updated", onThemeUpdated);

  function positionWindow(win: BrowserWindow): void {
    try {
      const point = screen?.getCursorScreenPoint?.();
      const display = point ? screen?.getDisplayNearestPoint?.(point) : screen?.getPrimaryDisplay?.();
      const area = display?.workArea;
      if (area && typeof win.setPosition === "function") {
        const x = Math.round(area.x + (area.width - QUICK_ENTRY_WIDTH) / 2);
        const y = Math.round(area.y + Math.max(24, area.height * 0.2));
        win.setPosition(x, y, false);
      }
    } catch {
      // Fall back to default OS window centering.
    }
  }

  function ensureWindow(): BrowserWindow | null {
    if (disposed || options.isQuitting()) return null;
    if (quickEntryWin && !quickEntryWin.isDestroyed?.()) return quickEntryWin;

    const dark = Boolean(nativeTheme?.shouldUseDarkColors);
    const useVibrancy = shouldUseNativeVibrancy();
    const initialBg = useVibrancy ? "#00000000" : resolveOpaqueBg(themeState, dark);
    const win = new BrowserWindow({
      width: QUICK_ENTRY_WIDTH,
      height: QUICK_ENTRY_HEIGHT,
      title: QUICK_ENTRY_COPY[themeState.locale].title,
      frame: false,
      transparent: false,
      roundedCorners: true,
      backgroundColor: initialBg,
      ...(useVibrancy ? { vibrancy: "under-window" as const, visualEffectState: "active" as const } : {}),
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: true,
      show: false,
      webPreferences: {
        preload: options.preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        spellcheck: false,
        partition: "ramulus-quick-entry",
        additionalArguments: [QUICK_ENTRY_PRELOAD_ARG],
      },
    });

    quickEntryWin = win;
    activeVibrancy = isMac ? useVibrancy : null;
    activeOpaqueBg = useVibrancy ? null : initialBg;
    if (isMac) {
      // Keep `skipTransformProcessType: true` so Electron never calls `DockHide()` and turns
      // the main Desktop app into a Dock-less `UIElement` accessory process.
      win.setVisibleOnAllWorkspaces?.(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      win.setAlwaysOnTop?.(true, "floating");
    }

    activeNonce = randomBytes(16).toString("base64");
    activeHtml = buildQuickEntryHtml({
      dark,
      nonce: activeNonce,
      transparent: false,
      nativeVibrancy: useVibrancy,
      theme: resolveActivePalette(themeState, dark),
      locale: themeState.locale,
      platform,
      ...(themeState.voiceDictateShortcut !== undefined
        ? { voiceDictateShortcut: themeState.voiceDictateShortcut }
        : {}),
    });

    const ses = win.webContents.session;
    let loadUrl = `data:text/html;charset=utf-8,${encodeURIComponent(activeHtml)}`;
    if (typeof ses?.protocol?.handle === "function") {
      try {
        ses.protocol.unhandle?.(QUICK_ENTRY_SCHEME);
      } catch {
        // Ignore if scheme was not previously registered on this session.
      }
      ses.protocol.handle(QUICK_ENTRY_SCHEME, (request: Request) => {
        const method = request.method.toUpperCase();
        if (method !== "GET" && method !== "HEAD") {
          return new Response("Method Not Allowed", { status: 405 });
        }
        if (request.url !== QUICK_ENTRY_DOC_URL) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response(method === "HEAD" ? null : activeHtml, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy": buildQuickEntryCsp(activeNonce),
            "x-content-type-options": "nosniff",
            "referrer-policy": "no-referrer",
          },
        });
      });
      loadUrl = QUICK_ENTRY_DOC_URL;
    }

    const isAllowedOrigin = (url: string | undefined): boolean =>
      !url || url === loadUrl || url === `${QUICK_ENTRY_SCHEME}://app/` || url === `${QUICK_ENTRY_SCHEME}://app`;

    // Strict navigation, popup, and audio-only microphone permission lockdown for Quick Entry.
    win.webContents.setWindowOpenHandler?.(() => ({ action: "deny" }));
    win.webContents.on?.("will-navigate", (e) => {
      if (e.url !== loadUrl) e.preventDefault();
    });
    win.webContents.on?.("will-frame-navigate", (e) => {
      if (!e.isMainFrame || e.url !== loadUrl) e.preventDefault();
    });
    win.webContents.on?.("will-redirect", (e) => {
      e.preventDefault();
    });

    ses?.setPermissionRequestHandler?.((wc, permission, cb, details) => {
      const det = details as
        | { isMainFrame?: boolean; requestingUrl?: string; mediaTypes?: readonly string[] }
        | undefined;
      if (
        wc !== win.webContents ||
        det?.isMainFrame === false ||
        !isAllowedOrigin(det?.requestingUrl) ||
        !isMicOnlyPermission(permission, det)
      ) {
        cb(false);
        return;
      }
      if (isMac && typeof systemPreferences?.getMediaAccessStatus === "function") {
        try {
          const status = systemPreferences.getMediaAccessStatus("microphone");
          if (status === "denied" || status === "restricted") {
            cb(false);
            return;
          }
          if (status === "not-determined" && typeof systemPreferences.askForMediaAccess === "function") {
            requestingMic = true;
            void systemPreferences
              .askForMediaAccess("microphone")
              .then((granted) => {
                requestingMic = false;
                cb(Boolean(granted));
                if (!disposed && !options.isQuitting() && quickEntryWin === win && !win.isDestroyed?.()) {
                  win.show?.();
                  win.focus?.();
                }
              })
              .catch(() => {
                requestingMic = false;
                cb(false);
              });
            return;
          }
        } catch {
          // Fall through to Chromium permission callback if macOS status probe fails.
        }
      }
      cb(true);
    });
    ses?.setPermissionCheckHandler?.((wc, permission, requestingOrigin, details) => {
      const det = details as { isMainFrame?: boolean; mediaTypes?: readonly string[] } | undefined;
      if (wc !== win.webContents || det?.isMainFrame === false) return false;
      if (requestingOrigin && !isAllowedOrigin(requestingOrigin)) return false;
      return isMicOnlyPermission(permission, det);
    });

    win.on?.("blur", () => {
      if (!capturing && !requestingMic && !win.isDestroyed?.()) {
        win.hide?.();
        scheduleIdleDestroy();
      }
    });
    win.on?.("close", (e) => {
      if (!options.isQuitting() && !disposed) {
        e?.preventDefault?.();
        win.hide?.();
        scheduleIdleDestroy();
      }
    });
    win.on?.("closed", () => {
      clearIdleDestroy();
      if (quickEntryWin === win) {
        quickEntryWin = null;
        quickEntryReady = false;
        activeVibrancy = null;
        activeOpaqueBg = null;
      }
    });

    quickEntryReady = false;
    const markReady = () => {
      if (quickEntryWin === win) quickEntryReady = true;
    };
    win.once?.("ready-to-show", markReady);
    win.webContents.once?.("did-finish-load", markReady);

    void Promise.resolve(win.loadURL?.(loadUrl)).catch(() => {});
    return win;
  }

  let quickEntryReady = false;
  let idleDestroyTimer: ReturnType<typeof setTimeout> | null = null;
  const IDLE_DESTROY_MS = 5 * 60_000;

  function clearIdleDestroy(): void {
    if (idleDestroyTimer !== null) {
      clearTimeout(idleDestroyTimer);
      idleDestroyTimer = null;
    }
  }

  function scheduleIdleDestroy(): void {
    clearIdleDestroy();
    if (disposed || options.isQuitting()) return;
    idleDestroyTimer = setTimeout(() => {
      idleDestroyTimer = null;
      if (disposed || capturing || requestingMic || !quickEntryWin || quickEntryWin.isDestroyed?.()) return;
      if (typeof quickEntryWin.isVisible === "function" && quickEntryWin.isVisible()) return;
      try {
        quickEntryWin.destroy?.();
      } catch {
        // Ignore teardown errors.
      }
      quickEntryWin = null;
      quickEntryReady = false;
      activeVibrancy = null;
      activeOpaqueBg = null;
    }, IDLE_DESTROY_MS);
    idleDestroyTimer.unref?.();
  }

  function revealQuickEntry(win: BrowserWindow): void {
    if (disposed || win.isDestroyed?.()) return;
    syncWindowMaterial(win);
    positionWindow(win);
    win.show?.();
    win.focus?.();
    win.webContents.send?.(QUICK_ENTRY_CHANNELS.statePush, buildStatePayload());
    win.webContents.send?.(QUICK_ENTRY_CHANNELS.theme, Boolean(nativeTheme?.shouldUseDarkColors));
    win.webContents.send?.(QUICK_ENTRY_CHANNELS.locale, themeState.locale);
    win.webContents.send?.(QUICK_ENTRY_CHANNELS.show);
  }

  function open(): void {
    clearIdleDestroy();
    const win = ensureWindow();
    if (!win || win.isDestroyed?.()) return;
    const isLoading =
      !quickEntryReady && typeof win.webContents?.isLoading === "function" && win.webContents.isLoading();
    if (isLoading && typeof win.once === "function") {
      win.once("ready-to-show", () => {
        if (quickEntryWin === win) revealQuickEntry(win);
      });
      return;
    }
    revealQuickEntry(win);
  }

  function setLocale(locale: Locale): void {
    themeState = { ...themeState, locale: normalizeDesktopLocale(locale) };
    if (quickEntryWin && !quickEntryWin.isDestroyed?.()) {
      quickEntryWin.webContents.send?.(QUICK_ENTRY_CHANNELS.locale, themeState.locale);
      quickEntryWin.webContents.send?.(QUICK_ENTRY_CHANNELS.statePush, buildStatePayload());
    }
  }

  function updateState(patch: Partial<QuickEntryThemeState>): void {
    themeState = {
      ...themeState,
      ...(patch.locale ? { locale: normalizeDesktopLocale(patch.locale) } : {}),
      ...(patch.theme !== undefined ? { theme: patch.theme } : {}),
      ...(patch.darkTheme !== undefined ? { darkTheme: patch.darkTheme } : {}),
      ...(patch.customPalette !== undefined ? { customPalette: patch.customPalette } : {}),
      ...(patch.glass !== undefined ? { glass: patch.glass } : {}),
      ...(patch.darkGlass !== undefined ? { darkGlass: patch.darkGlass } : {}),
      ...(patch.voiceDictateShortcut !== undefined ? { voiceDictateShortcut: patch.voiceDictateShortcut } : {}),
    };
    pushState();
  }

  function hide(): void {
    if (!quickEntryWin || quickEntryWin.isDestroyed?.()) return;
    quickEntryWin.hide?.();
    scheduleIdleDestroy();
  }

  function toggle(): void {
    if (quickEntryWin && !quickEntryWin.isDestroyed?.() && quickEntryWin.isVisible?.()) {
      hide();
      return;
    }
    open();
  }

  function unregisterShortcut(): void {
    if (!registeredAccelerator) return;
    const prev = registeredAccelerator;
    registeredAccelerator = null;
    try {
      globalShortcut?.unregister?.(prev);
    } catch {
      // Ignore unregister errors during shutdown or test mocks.
    }
  }

  function registerShortcut(accelerator: string): ShortcutRegistrationResult {
    const validated = validateQuickEntryShortcut(accelerator, themeState.locale);
    if (!validated.ok) {
      return { registered: false, error: validated.error };
    }

    if (registeredAccelerator === validated.accelerator) {
      return { registered: true, error: null };
    }

    unregisterShortcut();

    const zh = themeState.locale === "zh-CN";
    if (typeof globalShortcut?.register !== "function") {
      return {
        registered: false,
        error: zh ? "当前环境不支持全局快捷键。" : "Global shortcuts are unavailable in this environment.",
      };
    }

    try {
      const ok = globalShortcut.register(validated.accelerator, () => {
        if (!disposed && !options.isQuitting()) {
          toggle();
        }
      });
      if (!ok) {
        return {
          registered: false,
          error: zh
            ? `快捷键“${validated.accelerator}”已被其他应用占用。`
            : `Shortcut "${validated.accelerator}" is already in use by another application.`,
        };
      }
      registeredAccelerator = validated.accelerator;
      return { registered: true, error: null };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        registered: false,
        error:
          msg ||
          (zh
            ? `注册快捷键“${validated.accelerator}”失败。`
            : `Failed to register shortcut "${validated.accelerator}".`),
      };
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearIdleDestroy();
    unregisterShortcut();
    nativeTheme?.removeListener?.("updated", onThemeUpdated);
    if (typeof ipcMain?.removeHandler === "function") {
      ipcMain.removeHandler(QUICK_ENTRY_CHANNELS.getState);
      ipcMain.removeHandler(QUICK_ENTRY_CHANNELS.submit);
      ipcMain.removeHandler(QUICK_ENTRY_CHANNELS.close);
      ipcMain.removeHandler(QUICK_ENTRY_CHANNELS.snap);
      ipcMain.removeHandler(QUICK_ENTRY_CHANNELS.transcribe);
      ipcMain.removeHandler(QUICK_ENTRY_CHANNELS.openSettings);
    }
    if (quickEntryWin && !quickEntryWin.isDestroyed?.()) {
      try {
        quickEntryWin.webContents?.session?.protocol?.unhandle?.(QUICK_ENTRY_SCHEME);
      } catch {
        // Ignore teardown errors.
      }
      try {
        quickEntryWin.destroy?.();
      } catch {
        // Ignore teardown errors.
      }
    }
    quickEntryWin = null;
    activeVibrancy = null;
    activeOpaqueBg = null;
  }

  return {
    registerShortcut,
    unregisterShortcut,
    setLocale,
    updateState,
    open,
    hide,
    toggle,
    dispose,
  };
}
