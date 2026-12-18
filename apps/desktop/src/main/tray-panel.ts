// Tier-4 frosted glass Tray Popover panel for macOS & Windows.
// Native macOS popover vibrancy (zero unblurred bleed-through), full 6-palette Workbench theme sync,
// isolated ephemeral partition, strict nonce CSP, zero network access, and sender-pinned IPC.
import { randomBytes } from "node:crypto";
import type { Locale } from "@ramulus/i18n/runtime";
import type {
  DesktopTrayAction,
  DesktopTrayItem,
  DesktopTrayPalette,
  DesktopTrayState,
  DesktopUpdateStatus,
} from "@ramulus/workbench-ui";
import {
  BRAND_EMBLEM_VIEWBOX,
  BRAND_MARK_BRANCH_PATH,
  ICON_PATHS,
  trayExecutorLogo,
} from "@ramulus/workbench-ui/tray-icons";
import { BrowserWindow, ipcMain, nativeTheme, type Rectangle, screen } from "electron";
import { DEFAULT_WINDOW_GLASS } from "../shared/floating-theme.ts";
import { normalizeDesktopLocale, TRAY_PANEL_COPY } from "./i18n.ts";

const TRAY_PANEL_WIDTH = 368;
const TRAY_PANEL_MIN_HEIGHT = 240;
const TRAY_PANEL_MAX_HEIGHT = 560;
const TRAY_PANEL_PRELOAD_ARG = "--ramulus-tray-panel";

const TRAY_PANEL_CHANNELS = {
  getState: "ramulus:tray-panel-get-state",
  action: "ramulus:tray-panel-action",
  resize: "ramulus:tray-panel-resize",
  close: "ramulus:tray-panel-close",
  statePush: "ramulus:tray-panel-state",
  themePush: "ramulus:tray-panel-theme",
} as const;

export type TrayPanelHostCommand =
  | DesktopTrayAction
  | { kind: "quick-entry" }
  | { kind: "video-studio" }
  | { kind: "open-main" }
  | { kind: "open-settings" }
  | { kind: "open-updates" }
  | { kind: "quit" };

interface TrayPanelPayload {
  tray: Omit<DesktopTrayState, "items"> & {
    items: (DesktopTrayItem & { logo?: ReturnType<typeof trayExecutorLogo> })[];
  };
  update: DesktopUpdateStatus | null;
  dark: boolean;
  platform: NodeJS.Platform;
  nativeVibrancy: boolean;
}

export interface TrayPanelControllerOptions {
  preloadPath: string;
  productName?: string;
  platform?: NodeJS.Platform;
  initialLocale?: Locale;
  isQuitting: () => boolean;
  onCommand: (cmd: TrayPanelHostCommand) => void;
}

export interface TrayPanelController {
  updateState(tray: DesktopTrayState, update: DesktopUpdateStatus | null): void;
  toggle(anchorBounds?: Rectangle | null): void;
  open(anchorBounds?: Rectangle | null): void;
  hide(): void;
  isVisible(): boolean;
  dispose(): void;
}

const PALETTE_OPAQUE_BG: Record<DesktopTrayPalette, { light: string; dark: string }> = {
  neutral: { light: "#ffffff", dark: "#18191e" },
  ramulus: { light: "#fbfcfa", dark: "#171d1a" },
  paper: { light: "#fdfbf7", dark: "#1c1814" },
  rose: { light: "#fdfafb", dark: "#1d171c" },
  iris: { light: "#fbfafd", dark: "#191722" },
  slate: { light: "#f9fbfd", dark: "#161c25" },
};

function resolveActivePalette(tray: DesktopTrayState, dark: boolean): DesktopTrayPalette {
  const candidate = dark ? (tray.darkTheme ?? tray.theme) : tray.theme;
  return candidate && candidate in PALETTE_OPAQUE_BG ? candidate : "neutral";
}

function resolveOpaqueBg(tray: DesktopTrayState, dark: boolean): string {
  const customSurface = dark ? tray.customPalette?.dark?.surface : tray.customPalette?.light?.surface;
  if (customSurface && /^#[0-9a-fA-F]{6}$/.test(customSurface)) return customSurface;
  const palette = resolveActivePalette(tray, dark);
  return dark ? PALETTE_OPAQUE_BG[palette].dark : PALETTE_OPAQUE_BG[palette].light;
}

const RAMULUS_MARK_SVG = `<svg viewBox="${BRAND_EMBLEM_VIEWBOX}" fill="currentColor" aria-hidden="true"><path d="${BRAND_MARK_BRANCH_PATH}"/></svg>`;

type TrayIconName =
  | "agent"
  | "folder"
  | "companion"
  | "sched"
  | "bell"
  | "bellOff"
  | "film"
  | "bolt"
  | "plus"
  | "check"
  | "chev"
  | "panels"
  | "gear";

function trayIcon(name: TrayIconName, strokeWidth = 1.9): string {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICON_PATHS[name]}"/></svg>`;
}

export function computeTrayPanelPosition(options: {
  anchorBounds?: Rectangle | null;
  workArea: Rectangle;
  width: number;
  height: number;
  platform: NodeJS.Platform;
}): { x: number; y: number } {
  const { anchorBounds, workArea, width, height, platform } = options;
  const margin = 8;

  if (!anchorBounds || (anchorBounds.width === 0 && anchorBounds.height === 0)) {
    const x = Math.round(workArea.x + workArea.width - width - margin);
    const y =
      platform === "darwin"
        ? Math.round(workArea.y + margin)
        : Math.round(workArea.y + workArea.height - height - margin);
    return { x, y };
  }

  const centeredX = Math.round(anchorBounds.x + anchorBounds.width / 2 - width / 2);
  const x = Math.max(workArea.x + margin, Math.min(workArea.x + workArea.width - width - margin, centeredX));

  const anchorCenterY = anchorBounds.y + anchorBounds.height / 2;
  const workCenterY = workArea.y + workArea.height / 2;
  const placeBelow = platform === "darwin" || anchorCenterY < workCenterY;
  const rawY = placeBelow ? anchorBounds.y + anchorBounds.height + 6 : anchorBounds.y - height - 6;
  const y = Math.max(workArea.y + margin, Math.min(workArea.y + workArea.height - height - margin, Math.round(rawY)));

  return { x, y };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export function buildTrayPanelHtml(options: {
  dark: boolean;
  nonce: string;
  transparent: boolean;
  productName?: string;
  nativeVibrancy?: boolean;
  theme?: DesktopTrayPalette;
  locale?: Locale;
}): string {
  const appearance = options.dark ? "dark" : "light";
  const initialTheme = options.theme ?? "neutral";
  const initialLocale = normalizeDesktopLocale(options.locale);
  const initCopy = TRAY_PANEL_COPY[initialLocale];
  const isNativeVibrancy = Boolean(options.nativeVibrancy);
  const productName = escapeHtml(options.productName ?? "Ramulus");
  const isFloatingCard = options.transparent && !isNativeVibrancy;
  const pad = isFloatingCard ? "8px" : "0px";
  const csp = [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `script-src 'nonce-${options.nonce}'`,
    "img-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");

  return `<!doctype html>
<html lang="${initialLocale}" data-product-name="${productName}" data-appearance="${appearance}" data-theme="${initialTheme}"${isNativeVibrancy ? ' data-native-vibrancy="true"' : ""}${isFloatingCard ? ' data-floating="true"' : ""}>
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<title>${productName}</title>
<style>
  :root {
    --radius-dialog: 24px;
    --radius-control: 15px;
    --radius-nav: 10px;
    --radius-pill: 999px;
    --radius-round: 50%;
    --motion-feedback: 120ms;
    --motion-surface: 180ms;
    --ease-standard: cubic-bezier(0.2, 0, 0, 1);
    --ease-expo: cubic-bezier(0.16, 1, 0.3, 1);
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

    --status-running: #2e5f94;
    --status-ok: #236c45;
    --status-att: #9a5514;
    --status-err: #b63b40;

    --glass: ${DEFAULT_WINDOW_GLASS / 100};
    --glass-curve: calc(var(--glass) * (2 - var(--glass)));

    --surface-bg: var(--p-surface);
    --surface-sheen: none;
    --card-bg: color-mix(in srgb, var(--p-raised) 94%, var(--p-inset));
    --inset-bg: color-mix(in srgb, var(--p-inset) 92%, transparent);
    --tile-ring: var(--p-surface);
    --row-hover: color-mix(in srgb, var(--p-text) 5%, transparent);
    --row-hover-border: color-mix(in srgb, var(--p-border) 78%, transparent);
    --border-hairline: color-mix(in srgb, var(--p-border) 82%, transparent);
    --divider: color-mix(in srgb, var(--p-border) 68%, transparent);
    --chip-bg: color-mix(in srgb, var(--p-text) 5.5%, transparent);
    --chip-border: color-mix(in srgb, var(--p-text) 7%, transparent);
    --rim: rgba(255, 255, 255, 0.72);
    --rim-bottom: rgba(22, 35, 43, 0.05);
    --focus-glow: 0 0 0 3px color-mix(in srgb, var(--p-accent) 18%, transparent);
    --shadow: 0 2px 10px rgba(22, 35, 43, 0.08), 0 16px 36px -8px rgba(22, 35, 43, 0.2);

    --running-soft: color-mix(in srgb, var(--status-running) 12%, transparent);
    --ok-soft: color-mix(in srgb, var(--status-ok) 13%, transparent);
    --att-soft: color-mix(in srgb, var(--status-att) 12%, transparent);
    --att-row: color-mix(in srgb, var(--status-att) 6%, transparent);
    --att-border: color-mix(in srgb, var(--status-att) 26%, transparent);
    --err-soft: color-mix(in srgb, var(--status-err) 12%, transparent);
    --accent-soft: color-mix(in srgb, var(--p-accent) 11%, transparent);
    --scrollbar-thumb: color-mix(in srgb, var(--p-text) 14%, transparent);
    --scrollbar-thumb-hover: color-mix(in srgb, var(--p-text) 28%, transparent);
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
    --glass: ${DEFAULT_WINDOW_GLASS / 100};
    --p-surface: #18191e; --p-raised: #202229; --p-inset: #101114;
    --p-text: #edeff4; --p-secondary: #9fa5b2; --p-muted: #8c93a2;
    --p-border: #2a2d36; --p-selection: #282c36; --p-accent: #d5dae5;
    --p-button: #e4e7ee; --p-button-text: #141519;

    --status-running: #82b7f2;
    --status-ok: #77d19b;
    --status-att: #ebb36a;
    --status-err: #f0898d;

    --card-bg: color-mix(in srgb, var(--p-raised) 94%, transparent);
    --inset-bg: color-mix(in srgb, var(--p-inset) 90%, transparent);
    --tile-ring: var(--p-surface);
    --row-hover: color-mix(in srgb, #ffffff 6%, transparent);
    --row-hover-border: color-mix(in srgb, #ffffff 9%, transparent);
    --border-hairline: color-mix(in srgb, #ffffff 10%, transparent);
    --divider: color-mix(in srgb, #ffffff 8.5%, transparent);
    --chip-bg: color-mix(in srgb, #ffffff 6.5%, transparent);
    --chip-border: color-mix(in srgb, #ffffff 7.5%, transparent);
    --rim: rgba(255, 255, 255, 0.12);
    --rim-bottom: rgba(0, 0, 0, 0.22);
    --att-row: color-mix(in srgb, var(--status-att) 8%, transparent);
    --att-border: color-mix(in srgb, var(--status-att) 28%, transparent);
    --shadow: 0 2px 12px rgba(0, 0, 0, 0.38), 0 18px 40px -6px rgba(0, 0, 0, 0.65);
    --scrollbar-thumb: color-mix(in srgb, #ffffff 18%, transparent);
    --scrollbar-thumb-hover: color-mix(in srgb, #ffffff 32%, transparent);
  }
  :root[data-theme="ramulus"][data-appearance="dark"] {
    --p-surface: #171d1a; --p-raised: #1f2723; --p-inset: #0f1411;
    --p-text: #e8efe9; --p-secondary: #9fb0a5; --p-muted: #8a9c91;
    --p-border: #2b3630; --p-selection: #243b30; --p-accent: #84cfa8;
    --p-button: #84cfa8; --p-button-text: #121815;
  }
  :root[data-theme="paper"][data-appearance="dark"] {
    --p-surface: #1c1814; --p-raised: #25201a; --p-inset: #13100d;
    --p-text: #f1eadc; --p-secondary: #b5a998; --p-muted: #a09381;
    --p-border: #362e24; --p-selection: #3a2e20; --p-accent: #e2b77b;
    --p-button: #e2b77b; --p-button-text: #1a1510;
  }
  :root[data-theme="rose"][data-appearance="dark"] {
    --p-surface: #1d171c; --p-raised: #271f25; --p-inset: #141013;
    --p-text: #f3eaee; --p-secondary: #b8a3ac; --p-muted: #a38f98;
    --p-border: #3a2d36; --p-selection: #3c2632; --p-accent: #eaa5b6;
    --p-button: #eaa5b6; --p-button-text: #1c1419;
  }
  :root[data-theme="iris"][data-appearance="dark"] {
    --p-surface: #191722; --p-raised: #221f2d; --p-inset: #111017;
    --p-text: #eeecf8; --p-secondary: #aba6c4; --p-muted: #9791b3;
    --p-border: #302c3f; --p-selection: #2e2747; --p-accent: #c0adf2;
    --p-button: #c0adf2; --p-button-text: #171422;
  }
  :root[data-theme="slate"][data-appearance="dark"] {
    --p-surface: #161c25; --p-raised: #1e2632; --p-inset: #0e1218;
    --p-text: #ebf2fb; --p-secondary: #a2b3c9; --p-muted: #8d9fb8;
    --p-border: #2a3545; --p-selection: #23344c; --p-accent: #93bef2;
    --p-button: #93bef2; --p-button-text: #121923;
  }

  /* Native macOS vibrancy tint: real NSVisualEffectView blurs behind the window so a calm
     palette-tinted wash delivers authentic frosted depth with zero unblurred text bleed-through. */
  :root[data-native-vibrancy="true"]:not([data-glass="off"]) {
    --surface-bg: color-mix(in srgb, var(--p-surface) calc(100% - var(--glass-curve) * 34%), transparent);
    --surface-sheen: linear-gradient(
      166deg,
      rgba(255, 255, 255, calc(var(--glass-curve) * 0.24)) 0%,
      transparent 48%,
      rgba(22, 35, 43, calc(var(--glass-curve) * 0.03)) 100%
    );
    --card-bg: color-mix(in srgb, var(--p-raised) 92%, transparent);
    --inset-bg: color-mix(in srgb, var(--p-inset) 88%, transparent);
  }
  :root[data-native-vibrancy="true"][data-appearance="dark"]:not([data-glass="off"]) {
    --surface-bg: color-mix(in srgb, var(--p-surface) calc(100% - var(--glass-curve) * 24%), transparent);
    --surface-sheen: linear-gradient(
      166deg,
      rgba(255, 255, 255, calc(var(--glass-curve) * 0.045)) 0%,
      transparent 44%,
      rgba(0, 0, 0, calc(var(--glass-curve) * 0.14)) 100%
    );
    --card-bg: color-mix(in srgb, var(--p-raised) 93%, transparent);
    --inset-bg: color-mix(in srgb, var(--p-inset) 90%, transparent);
  }

  @media (prefers-reduced-transparency: reduce) {
    :root {
      --surface-bg: var(--p-surface) !important;
      --surface-sheen: none !important;
      --card-bg: var(--p-raised) !important;
      --inset-bg: var(--p-inset) !important;
      --rim: transparent !important;
    }
  }

  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    background: transparent;
    font-family: var(--font-sans);
    color: var(--p-text);
    -webkit-font-smoothing: antialiased;
    user-select: none;
    overflow: hidden;
  }
  .num { font-variant-numeric: tabular-nums; }
  button {
    font-family: inherit;
    color: inherit;
    -webkit-tap-highlight-color: transparent;
  }
  button:focus:not(:focus-visible) {
    outline: none;
    box-shadow: none;
  }
  button:focus-visible {
    outline: none;
    box-shadow: var(--focus-glow);
  }

  .shell {
    padding: ${pad};
    max-height: 100vh;
    display: flex;
    flex-direction: column;
  }
  .panel {
    background: var(--surface-sheen), var(--surface-bg);
    padding: 14px 14px 10px;
    display: flex;
    flex-direction: column;
    gap: 11px;
    position: relative;
    max-height: 100%;
    min-height: 0;
  }
  .head, .dnd-strip, .update-bar, .quick-row, .sec-head, .foot {
    flex-shrink: 0;
  }
  :root[data-native-vibrancy="true"] .panel {
    box-shadow: inset 0 1px 0 var(--rim);
  }
  :root[data-floating="true"] .panel {
    border-radius: var(--radius-dialog);
    border: 1px solid var(--border-hairline);
    box-shadow:
      inset 0 1px 0 var(--rim),
      inset 0 -1px 0 var(--rim-bottom),
      var(--shadow);
  }

  /* ── Header ── */
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 1px 2px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .mark {
    width: 24px;
    height: 24px;
    color: var(--p-accent);
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }
  .mark svg { width: 22px; height: 22px; display: block; }
  .brand-meta {
    display: flex;
    flex-direction: column;
    min-width: 0;
    gap: 2px;
  }
  .brand-title {
    font-size: 14px;
    font-weight: 600;
    line-height: 1.2;
    letter-spacing: -0.015em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .host-sub {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 11.5px;
    line-height: 1.25;
    color: var(--p-secondary);
    min-width: 0;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: var(--radius-round);
    background: var(--status-ok);
    flex-shrink: 0;
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--status-ok) 18%, transparent);
  }
  .dot.warn {
    background: var(--status-att);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--status-att) 20%, transparent);
    animation: pulse-dot 1.4s ease-in-out infinite;
  }
  .dot.off {
    background: var(--p-muted);
    box-shadow: none;
  }
  .dot.err {
    background: var(--status-err);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--status-err) 20%, transparent);
  }
  #conn-text { flex-shrink: 0; white-space: nowrap; }
  .host-name {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--p-muted);
  }
  .host-name:not([hidden])::before {
    content: "·";
    margin-right: 5px;
    opacity: 0.7;
  }

  .dnd-btn {
    border: 1px solid var(--border-hairline);
    background: var(--card-bg);
    color: var(--p-secondary);
    border-radius: var(--radius-pill);
    height: 30px;
    padding: 0 11px 0 9px;
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
    transition:
      background var(--motion-feedback) var(--ease-standard),
      color var(--motion-feedback) var(--ease-standard),
      border-color var(--motion-feedback) var(--ease-standard),
      transform var(--motion-feedback) var(--ease-standard);
  }
  .dnd-btn svg { width: 13px; height: 13px; flex-shrink: 0; display: block; }
  #dnd-icon { display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0; }
  .dnd-btn:hover { background: var(--row-hover); color: var(--p-text); }
  .dnd-btn:active { transform: scale(0.97); }
  .dnd-btn[aria-expanded="true"] {
    border-color: color-mix(in srgb, var(--p-accent) 32%, var(--border-hairline));
    color: var(--p-text);
  }
  .dnd-btn.active {
    background: var(--att-soft);
    border-color: var(--att-border);
    color: var(--status-att);
  }
  .dnd-btn.active:hover {
    background: color-mix(in srgb, var(--status-att) 18%, transparent);
  }

  /* ── DND Drawer ── */
  .dnd-strip {
    display: none;
    flex-direction: column;
    gap: 8px;
    padding: 10px 11px;
    border-radius: var(--radius-control);
    background: var(--inset-bg);
    border: 1px solid var(--border-hairline);
    animation: surface-in var(--motion-surface) var(--ease-expo);
  }
  .dnd-strip.open { display: flex; }
  .dnd-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .dnd-caption {
    font-size: 11.5px;
    font-weight: 500;
    color: var(--p-secondary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dnd-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .dnd-chips .chip {
    flex: 1 0 auto;
    justify-content: center;
    padding: 0 8px;
    font-size: 11px;
  }
  .chip {
    border: 1px solid var(--border-hairline);
    background: var(--card-bg);
    color: var(--p-secondary);
    border-radius: var(--radius-pill);
    height: 26px;
    padding: 0 10px;
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    transition:
      background var(--motion-feedback) var(--ease-standard),
      color var(--motion-feedback) var(--ease-standard),
      border-color var(--motion-feedback) var(--ease-standard),
      transform var(--motion-feedback) var(--ease-standard);
  }
  .chip:hover { background: var(--row-hover); color: var(--p-text); }
  .chip:active { transform: scale(0.97); }
  .chip.primary {
    background: var(--p-button);
    border-color: transparent;
    color: var(--p-button-text);
    height: 24px;
    padding: 0 10px;
    font-size: 11px;
    font-weight: 600;
    flex-shrink: 0;
  }
  .chip.primary:hover { opacity: 0.92; color: var(--p-button-text); }

  /* ── Update Banner ── */
  .update-bar {
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 8px 10px 8px 12px;
    border-radius: var(--radius-control);
    background: var(--ok-soft);
    border: 1px solid color-mix(in srgb, var(--status-ok) 24%, transparent);
    color: var(--status-ok);
    font-size: 12px;
    font-weight: 500;
  }
  .update-bar.visible { display: flex; }
  .update-bar button {
    border: none;
    background: var(--status-ok);
    color: #fff;
    border-radius: var(--radius-pill);
    height: 26px;
    padding: 0 11px;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    flex-shrink: 0;
    transition: opacity var(--motion-feedback) var(--ease-standard), transform var(--motion-feedback) var(--ease-standard);
  }
  .update-bar button:hover { opacity: 0.92; }
  .update-bar button:active { transform: scale(0.97); }

  /* ── Quiet Secondary Utility Actions ── */
  .quick-row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    align-items: center;
    gap: 6px;
    padding-top: 2px;
  }
  #btn-quick { grid-column: 1 / -1; }
  .act-btn [id^="lbl-"] { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .act-btn {
    border: 1px solid var(--border-hairline);
    background: transparent;
    color: var(--p-secondary);
    border-radius: var(--radius-pill);
    height: 28px;
    padding: 0 10px;
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-width: 0;
    transition:
      background var(--motion-feedback) var(--ease-standard),
      color var(--motion-feedback) var(--ease-standard),
      border-color var(--motion-feedback) var(--ease-standard),
      transform var(--motion-feedback) var(--ease-standard);
  }
  .act-btn:hover {
    background: var(--row-hover);
    border-color: var(--row-hover-border);
    color: var(--p-text);
  }
  .act-btn:active { transform: scale(0.98); }
  .act-btn-lead {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    white-space: nowrap;
  }
  .act-btn svg { width: 12.5px; height: 12.5px; flex-shrink: 0; opacity: 0.78; }
  .act-btn:hover svg { opacity: 1; }
  .act-btn.has-kbd { padding-right: 7px; }
  .kbd {
    font-size: 10px;
    font-weight: 500;
    line-height: 1;
    padding: 2.5px 5.5px;
    border-radius: var(--radius-pill);
    background: var(--chip-bg);
    color: var(--p-muted);
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.01em;
    flex-shrink: 0;
  }

  /* ── Section Header ── */
  .sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 2px 4px 0;
    min-height: 22px;
  }
  .sec-summary {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--p-secondary);
    letter-spacing: -0.005em;
  }
  .sec-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .sec-pill-dot {
    width: 6px;
    height: 6px;
    border-radius: var(--radius-round);
    background: var(--status-running);
    flex-shrink: 0;
  }
  .sec-pill-dot.att { background: var(--status-att); }
  .sec-pill-dot.idle { background: var(--p-muted); opacity: 0.6; }
  .sec-link {
    border: none;
    background: transparent;
    color: var(--p-secondary);
    font-size: 11.5px;
    font-weight: 500;
    height: 24px;
    padding: 0 8px;
    border-radius: var(--radius-pill);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    transition: background var(--motion-feedback) var(--ease-standard), color var(--motion-feedback) var(--ease-standard);
  }
  .sec-link svg { width: 12px; height: 12px; }
  .sec-link:hover { background: var(--accent-soft); color: var(--p-text); }

  /* ── Scrollable Activity List with Graceful Edge Fade ── */
  .list-wrap {
    position: relative;
    margin: 0 -5px;
    flex: 0 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: 3px;
    max-height: 274px;
    min-height: 0;
    flex: 0 1 auto;
    overflow-y: auto;
    padding: 4px 5px 6px;
    scrollbar-width: thin;
    scrollbar-color: var(--scrollbar-thumb) transparent;
  }
  .list[data-fade="bottom"] {
    -webkit-mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 22px), transparent 100%);
    mask-image: linear-gradient(to bottom, #000 0%, #000 calc(100% - 22px), transparent 100%);
  }
  .list[data-fade="top"] {
    -webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 18px, #000 100%);
    mask-image: linear-gradient(to bottom, transparent 0%, #000 18px, #000 100%);
  }
  .list[data-fade="both"] {
    -webkit-mask-image: linear-gradient(to bottom, transparent 0%, #000 18px, #000 calc(100% - 22px), transparent 100%);
    mask-image: linear-gradient(to bottom, transparent 0%, #000 18px, #000 calc(100% - 22px), transparent 100%);
  }
  .list::-webkit-scrollbar { width: 4px; }
  .list::-webkit-scrollbar-track { background: transparent; }
  .list::-webkit-scrollbar-thumb {
    background: var(--scrollbar-thumb);
    border-radius: var(--radius-pill);
  }
  .list::-webkit-scrollbar-thumb:hover { background: var(--scrollbar-thumb-hover); }

  /* ── Activity Row ── */
  .item {
    --activity-ink: var(--p-secondary);
    --activity-soft: var(--chip-bg);
    border: 1px solid transparent;
    background: transparent;
    color: var(--p-text);
    border-radius: var(--radius-control);
    padding: 8px 9px;
    display: flex;
    align-items: center;
    gap: 11px;
    cursor: pointer;
    text-align: left;
    width: 100%;
    transition:
      background var(--motion-feedback) var(--ease-standard),
      border-color var(--motion-feedback) var(--ease-standard),
      transform var(--motion-feedback) var(--ease-standard);
  }
  .item:hover {
    background: var(--row-hover);
    border-color: var(--row-hover-border);
  }
  .item:focus-visible {
    box-shadow:
      inset 0 0 0 1.5px color-mix(in srgb, var(--p-accent) 52%, transparent),
      0 0 0 2px color-mix(in srgb, var(--p-accent) 16%, transparent);
  }
  .item:active { transform: scale(0.99); }
  .item[data-kind="running"] {
    --activity-ink: var(--status-running);
    --activity-soft: var(--running-soft);
  }
  .item[data-kind="approval"],
  .item[data-kind="question"] {
    --activity-ink: var(--status-att);
    --activity-soft: var(--att-soft);
    --tile-ring: color-mix(in srgb, var(--status-att) 6%, var(--p-surface));
    background: var(--att-row);
    border-color: var(--att-border);
  }
  :root[data-appearance="dark"] .item[data-kind="approval"],
  :root[data-appearance="dark"] .item[data-kind="question"] {
    --tile-ring: color-mix(in srgb, var(--status-att) 8%, var(--p-surface));
  }
  .item[data-kind="approval"]:hover,
  .item[data-kind="question"]:hover {
    background: color-mix(in srgb, var(--status-att) 11%, transparent);
    border-color: color-mix(in srgb, var(--status-att) 36%, transparent);
  }
  .item[data-kind="failed"],
  .item[data-kind="plan"] {
    --activity-ink: var(--status-err);
    --activity-soft: var(--err-soft);
  }
  .item[data-kind="completed"] {
    --activity-ink: var(--status-ok);
    --activity-soft: var(--ok-soft);
  }
  .item[data-kind="companion"] {
    --activity-ink: var(--p-accent);
    --activity-soft: var(--accent-soft);
  }

  .item-mark {
    position: relative;
    width: 26px;
    height: 26px;
    display: grid;
    place-items: center;
    flex-shrink: 0;
    color: var(--p-accent);
  }
  .item-mark > svg,
  .item-mark > img {
    width: 20px;
    height: 20px;
    display: block;
  }
  .item-mark > img.mono { opacity: 0.84; }
  :root[data-appearance="dark"] .item-mark > img.mono { filter: invert(1); }
  .item-mark.ramulus { color: var(--p-accent); }

  .item-state-badge {
    position: absolute;
    right: -1px;
    bottom: -1px;
    width: 8px;
    height: 8px;
    border-radius: var(--radius-round);
    background: var(--activity-ink);
    box-shadow: 0 0 0 1.8px var(--tile-ring);
  }
  .item[data-kind="running"] .item-state-badge::after {
    content: "";
    position: absolute;
    inset: -2px;
    border-radius: inherit;
    border: 2px solid var(--status-running);
    pointer-events: none;
    animation: pulse-running 1.8s ease-in-out infinite;
    will-change: transform, opacity;
  }

  .item-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .item-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px;
    min-width: 0;
  }
  .item-title {
    font-size: 13px;
    font-weight: 600;
    line-height: 1.25;
    letter-spacing: -0.01em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }
  .item-time {
    font-size: 10.5px;
    font-weight: 500;
    color: var(--p-muted);
    flex-shrink: 0;
    white-space: nowrap;
  }
  .item-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--p-secondary);
    line-height: 1.2;
    min-width: 0;
  }
  .item-status {
    color: var(--activity-ink);
    font-weight: 500;
    flex-shrink: 0;
    white-space: nowrap;
  }
  .item-status.badge {
    padding: 1.5px 6.5px;
    border-radius: var(--radius-pill);
    background: var(--activity-soft);
    font-weight: 600;
    font-size: 10.5px;
  }
  .item-project {
    display: inline-flex;
    align-items: center;
    gap: 3.5px;
    min-width: 0;
    padding: 1.5px 6.5px;
    border-radius: var(--radius-pill);
    background: var(--chip-bg);
    border: 1px solid var(--chip-border);
    color: var(--p-secondary);
    font-size: 10.5px;
    font-weight: 500;
  }
  .item-project svg { width: 10px; height: 10px; flex: none; opacity: 0.78; }
  .item-project-name,
  .item-sub {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .item-project:has(+ .item-sub) { max-width: 52%; }
  .item-sub {
    flex: 1 0 42px;
    color: var(--p-muted);
  }
  .item-sub::before { content: "·"; margin-right: 5px; opacity: 0.7; }

  .item-tail {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
  }
  .unread-dot {
    width: 6.5px;
    height: 6.5px;
    border-radius: var(--radius-round);
    background: var(--p-accent);
    flex-shrink: 0;
  }
  .unread-dot.att { background: var(--status-att); }
  .item-chev {
    width: 13px;
    height: 13px;
    color: var(--p-muted);
    opacity: 0.28;
    display: grid;
    place-items: center;
    transition:
      opacity var(--motion-feedback) var(--ease-standard),
      transform var(--motion-feedback) var(--ease-standard),
      color var(--motion-feedback) var(--ease-standard);
  }
  .item-chev svg { width: 13px; height: 13px; display: block; }
  .item:hover .item-chev,
  .item:focus-visible .item-chev {
    opacity: 0.85;
    color: var(--p-text);
    transform: translateX(1.5px);
  }

  /* ── Empty State ── */
  .empty {
    padding: 24px 16px;
    border-radius: var(--radius-control);
    background: var(--inset-bg);
    border: 1px solid var(--border-hairline);
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 6px;
  }
  .empty-mark {
    width: 28px;
    height: 28px;
    color: var(--p-accent);
    display: grid;
    place-items: center;
    margin-bottom: 2px;
  }
  .empty-mark svg { width: 24px; height: 24px; opacity: 0.72; }
  .empty-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--p-text);
  }
  .empty-sub {
    font-size: 11.5px;
    color: var(--p-secondary);
    line-height: 1.4;
  }

  /* ── Footer ── */
  .foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
    padding-top: 9px;
    border-top: 1px solid var(--divider);
  }
  .foot-group {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .foot-btn {
    border: none;
    background: transparent;
    color: var(--p-secondary);
    border-radius: var(--radius-pill);
    height: 28px;
    padding: 0 9px;
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
    transition:
      background var(--motion-feedback) var(--ease-standard),
      color var(--motion-feedback) var(--ease-standard),
      transform var(--motion-feedback) var(--ease-standard);
  }
  .foot-btn svg { width: 13px; height: 13px; flex-shrink: 0; opacity: 0.82; }
  .foot-btn:hover { background: var(--row-hover); color: var(--p-text); }
  .foot-btn:hover svg { opacity: 1; }
  .foot-btn:active { transform: scale(0.97); }
  .foot-btn.danger:hover { background: var(--err-soft); color: var(--status-err); }

  @keyframes surface-in {
    from { opacity: 0; transform: translateY(-4px); }
    to { opacity: 1; transform: translateY(0); }
  }
  @keyframes pulse-running {
    0% { transform: scale(1); opacity: 0.55; }
    65%, 100% { transform: scale(1.65); opacity: 0; }
  }
  @keyframes pulse-dot {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.45; }
  }
  :root[data-page-hidden="true"] *,
  :root[data-page-hidden="true"] *::before,
  :root[data-page-hidden="true"] *::after {
    animation-play-state: paused !important;
    will-change: auto !important;
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition: none !important; animation: none !important; will-change: auto !important; }
  }
</style>
</head>
<body>
  <div class="shell">
    <div class="panel" id="panel">
      <div class="head">
        <div class="brand">
          <div class="mark">${RAMULUS_MARK_SVG}</div>
          <div class="brand-meta">
            <div class="brand-title">${productName}</div>
            <div class="host-sub">
              <span class="dot" id="conn-dot"></span><span id="conn-text" class="num">Online</span>
              <span class="host-name" id="host-name" hidden></span>
            </div>
          </div>
        </div>
        <button type="button" class="dnd-btn" id="dnd-toggle" aria-expanded="false">
          <span id="dnd-icon">${trayIcon("bell", 2)}</span>
          <span id="dnd-label">Alerts</span>
        </button>
      </div>

      <div class="dnd-strip" id="dnd-strip">
        <div class="dnd-head">
          <span class="dnd-caption num" id="dnd-caption">Pause alerts</span>
          <button type="button" class="chip primary" data-dnd="off" id="dnd-resume" style="display:none">Resume</button>
        </div>
        <div class="dnd-chips">
          <button type="button" class="chip" data-dnd="30m">30m</button>
          <button type="button" class="chip" data-dnd="1h">1h</button>
          <button type="button" class="chip" data-dnd="2h">2h</button>
          <button type="button" class="chip" data-dnd="tomorrow">Tomorrow</button>
          <button type="button" class="chip" data-dnd="indefinite">Always</button>
        </div>
      </div>

      <div class="update-bar" id="update-bar">
        <span id="update-label"></span>
        <button type="button" id="update-view"></button>
      </div>

      <div class="sec-head">
        <span class="sec-summary num" id="sec-summary"></span>
        <button type="button" class="sec-link" id="btn-read-all" style="display:none">
          ${trayIcon("check", 2.2)}<span id="lbl-read-all">${initCopy.markAllRead}</span>
        </button>
      </div>

      <div class="list-wrap">
        <div class="list" id="item-list"></div>
      </div>

      <div class="quick-row">
        <button type="button" class="act-btn" id="btn-quick">
          <span class="act-btn-lead">${trayIcon("bolt", 2)}<span id="lbl-quick">${initCopy.quickEntry}</span></span>
          <span class="kbd" id="kbd-quick"></span>
        </button>
        <button type="button" class="act-btn" id="btn-new">
          ${trayIcon("plus", 2.1)}<span id="lbl-new">${initCopy.newAgent}</span>
        </button>
        <button type="button" class="act-btn" id="btn-studio">
          ${trayIcon("film", 2)}<span id="lbl-studio">${initCopy.studio}</span>
        </button>
      </div>

      <div class="foot">
        <div class="foot-group">
          <button type="button" class="foot-btn" id="btn-open">${trayIcon("panels", 1.9)}<span id="lbl-open">${initCopy.open}</span></button>
          <button type="button" class="foot-btn" id="btn-settings">${trayIcon("gear", 1.9)}<span id="lbl-settings">${initCopy.settings}</span></button>
        </div>
        <button type="button" class="foot-btn danger" id="btn-quit">${initCopy.quit}</button>
      </div>
    </div>
  </div>

  <template id="icon-ramulus">${RAMULUS_MARK_SVG}</template>
  <template id="icon-agent">${trayIcon("agent")}</template>
  <template id="icon-folder">${trayIcon("folder")}</template>
  <template id="icon-companion">${trayIcon("companion")}</template>
  <template id="icon-sched">${trayIcon("sched")}</template>
  <template id="icon-bell">${trayIcon("bell", 2)}</template>
  <template id="icon-bellOff">${trayIcon("bellOff", 2)}</template>
  <template id="icon-chev">${trayIcon("chev", 2.1)}</template>

  <script nonce="${options.nonce}">
    (() => {
      const api = window.ramulusTrayPanel;
      const RAW_COPY = ${JSON.stringify(TRAY_PANEL_COPY)};
      function resolvePanelCopy(loc) {
        const base = RAW_COPY[loc] || RAW_COPY.en;
        return {
          ...base,
          hostsOnline: (o, t) => base.hostsOnlineTpl.replace("{o}", String(o)).replace("{t}", String(t)),
          dndMutedUntil: (time) => base.dndMutedUntilTpl.replace("{time}", String(time)),
          pendingLabel: (n) => base.pendingTpl.replace("{n}", String(n)),
          runningLabel: (n) => base.runningTpl.replace("{n}", String(n)),
          minutesAgo: (n) => base.minTpl.replace("{n}", String(n)),
          hoursAgo: (n) => base.hrTpl.replace("{n}", String(n)),
          daysAgo: (n) => base.dayTpl.replace("{n}", String(n)),
          updateReady: (v) => (v ? base.updateReadyVerTpl.replace("{v}", String(v)) : base.updateReadyPlain),
        };
      }

      const el = {
        panel: document.getElementById("panel"),
        hostName: document.getElementById("host-name"),
        connDot: document.getElementById("conn-dot"),
        connText: document.getElementById("conn-text"),
        dndToggle: document.getElementById("dnd-toggle"),
        dndIcon: document.getElementById("dnd-icon"),
        dndLabel: document.getElementById("dnd-label"),
        dndStrip: document.getElementById("dnd-strip"),
        dndCaption: document.getElementById("dnd-caption"),
        dndResume: document.getElementById("dnd-resume"),
        updateBar: document.getElementById("update-bar"),
        updateLabel: document.getElementById("update-label"),
        updateView: document.getElementById("update-view"),
        btnQuick: document.getElementById("btn-quick"),
        lblQuick: document.getElementById("lbl-quick"),
        kbdQuick: document.getElementById("kbd-quick"),
        btnStudio: document.getElementById("btn-studio"),
        lblStudio: document.getElementById("lbl-studio"),
        btnNew: document.getElementById("btn-new"),
        lblNew: document.getElementById("lbl-new"),
        secSummary: document.getElementById("sec-summary"),
        btnReadAll: document.getElementById("btn-read-all"),
        lblReadAll: document.getElementById("lbl-read-all"),
        itemList: document.getElementById("item-list"),
        btnOpen: document.getElementById("btn-open"),
        lblOpen: document.getElementById("lbl-open"),
        btnSettings: document.getElementById("btn-settings"),
        lblSettings: document.getElementById("lbl-settings"),
        btnQuit: document.getElementById("btn-quit"),
      };

      let dndOpen = false;
      let latest = null;

      function formatShortcut(raw, isMac) {
        if (!raw) return "";
        if (!isMac) return raw;
        return raw
          .replace(/CommandOrControl|CmdOrCtrl|Command|Cmd/gi, "⌘")
          .replace(/Option|Alt/gi, "⌥")
          .replace(/Shift/gi, "⇧")
          .replace(/Control|Ctrl/gi, "⌃")
          .replace(/Space/gi, " Space")
          .split("+")
          .join("")
          .trim();
      }

      function formatRelativeTime(ts, c) {
        if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
        const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
        if (diffSec < 60) return c.justNow;
        const diffMin = Math.floor(diffSec / 60);
        if (diffMin < 60) return c.minutesAgo(diffMin);
        const diffHr = Math.floor(diffMin / 60);
        if (diffHr < 24) return c.hoursAgo(diffHr);
        const diffDay = Math.floor(diffHr / 24);
        return c.daysAgo(diffDay);
      }

      function formatDndUntil(ts, locale) {
        if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= Date.now()) return "";
        try {
          const d = new Date(ts);
          return d.toLocaleTimeString(locale || "en-US", {
            hour: "2-digit",
            minute: "2-digit",
            hour12: false,
          });
        } catch {
          return "";
        }
      }

      function icon(name) {
        return document.getElementById("icon-" + name).content.cloneNode(true);
      }

      function applyThemeTokens(payload) {
        if (!payload) return;
        const dark = Boolean(payload.dark);
        const tray = payload.tray || {};
        const activeTheme = dark ? (tray.darkTheme || tray.theme || "neutral") : (tray.theme || "neutral");
        const glassPct = dark
          ? (typeof tray.darkGlass === "number" && Number.isFinite(tray.darkGlass) ? tray.darkGlass : ${DEFAULT_WINDOW_GLASS})
          : (typeof tray.glass === "number" && Number.isFinite(tray.glass) ? tray.glass : ${DEFAULT_WINDOW_GLASS});
        const glass = matchMedia("(prefers-reduced-transparency: reduce)").matches ? 0 : Math.max(0, Math.min(1, glassPct / 100));
        const root = document.documentElement;
        root.dataset.appearance = dark ? "dark" : "light";
        root.dataset.theme = activeTheme;
        const customSlot = dark ? tray.customPalette?.dark : tray.customPalette?.light;
        const customProps = [
          ["--p-surface", "surface"],
          ["--p-raised", "raised"],
          ["--p-inset", "inset"],
          ["--p-text", "text"],
          ["--p-secondary", "secondary"],
          ["--p-muted", "muted"],
          ["--p-border", "border"],
          ["--p-selection", "selection"],
          ["--p-accent", "accent"],
          ["--p-button", "button"],
          ["--p-button-text", "buttonText"],
        ];
        for (const [cssVar, field] of customProps) {
          const val = customSlot && typeof customSlot[field] === "string" ? customSlot[field] : "";
          if (val) root.style.setProperty(cssVar, val);
          else root.style.removeProperty(cssVar);
        }
        root.style.setProperty("--glass", String(glass));
        if (payload.nativeVibrancy) {
          root.dataset.nativeVibrancy = "true";
        } else {
          delete root.dataset.nativeVibrancy;
        }
        if (glass <= 0) {
          root.dataset.glass = "off";
        } else {
          delete root.dataset.glass;
        }
      }

      function updateScrollFade() {
        const list = el.itemList;
        const overflow = list.scrollHeight - list.clientHeight;
        if (overflow <= 2) {
          delete list.dataset.fade;
          return;
        }
        const top = list.scrollTop > 4;
        const bottom = list.scrollTop < overflow - 4;
        if (top && bottom) list.dataset.fade = "both";
        else if (top) list.dataset.fade = "top";
        else if (bottom) list.dataset.fade = "bottom";
        else delete list.dataset.fade;
      }

      function activityMark(item) {
        const mark = document.createElement("span");
        mark.className = "item-mark";
        mark.setAttribute("aria-hidden", "true");
        if (item.logo?.ramulus) {
          mark.classList.add("ramulus");
          mark.append(icon("ramulus"));
        } else if (item.logo?.src) {
          const img = document.createElement("img");
          img.alt = "";
          img.draggable = false;
          if (item.logo.mono) img.className = "mono";
          img.src = item.logo.src;
          mark.append(img);
        } else {
          const fallback = item.kind === "companion" ? "companion"
            : item.kind === "plan" && !item.agentId ? "sched"
            : item.agentId ? "agent" : "bell";
          mark.append(icon(fallback));
        }
        const badge = document.createElement("span");
        badge.className = "item-state-badge";
        mark.append(badge);
        return mark;
      }

      function activityMeta(item, statusText) {
        const meta = document.createElement("span");
        meta.className = "item-meta";
        const isUrgent = item.kind === "approval" || item.kind === "question" || item.kind === "failed" || item.kind === "plan";
        const status = document.createElement("span");
        status.className = isUrgent ? "item-status badge" : "item-status";
        status.textContent = statusText;
        meta.append(status);
        if (item.projectName) {
          const project = document.createElement("span");
          project.className = "item-project";
          const name = document.createElement("span");
          name.className = "item-project-name";
          name.textContent = item.projectName;
          project.append(icon("folder"), name);
          meta.append(project);
        }
        if (item.subtitle) {
          const sub = document.createElement("span");
          sub.className = "item-sub";
          sub.textContent = item.subtitle;
          meta.append(sub);
        }
        return meta;
      }

      function renderSectionSummary(tray, c) {
        el.secSummary.textContent = "";
        const addPill = (text, dotClass) => {
          const span = document.createElement("span");
          span.className = "sec-pill";
          const dot = document.createElement("span");
          dot.className = "sec-pill-dot" + (dotClass ? " " + dotClass : "");
          span.append(dot, document.createTextNode(text));
          el.secSummary.append(span);
        };
        if (tray.attentionCount > 0 && tray.runningCount > 0) {
          addPill(c.pendingLabel(tray.attentionCount), "att");
          const sep = document.createElement("span");
          sep.textContent = "·";
          sep.style.opacity = "0.45";
          el.secSummary.append(sep);
          addPill(c.runningLabel(tray.runningCount), "");
        } else if (tray.attentionCount > 0) {
          addPill(c.pendingLabel(tray.attentionCount), "att");
        } else if (tray.runningCount > 0) {
          addPill(c.runningLabel(tray.runningCount), "");
        } else {
          addPill(c.activity, "idle");
        }
      }

      let lastDesiredHeight = 0;

      function syncHeight() {
        requestAnimationFrame(() => {
          updateScrollFade();
          const shell = document.querySelector(".shell");
          if (!shell) return;
          const shellStyle = getComputedStyle(shell);
          const padY = (parseFloat(shellStyle.paddingTop) || 0) + (parseFloat(shellStyle.paddingBottom) || 0);
          const panelRect = el.panel.getBoundingClientRect();
          const listRect = el.itemList.getBoundingClientRect();
          const listWant = Math.min(274, el.itemList.scrollHeight);
          const desired = Math.ceil(panelRect.height - listRect.height + listWant + padY);
          if (desired > 0 && desired !== lastDesiredHeight) {
            lastDesiredHeight = desired;
            void api?.resize(desired);
          }
        });
      }

      function render(payload) {
        if (!payload) return;
        latest = payload;
        const { tray, update, platform } = payload;
        const isMac = platform === "darwin";
        applyThemeTokens(payload);
        const activeLoc = RAW_COPY[tray.locale] ? tray.locale : "en";
        document.documentElement.lang = activeLoc;
        const c = resolvePanelCopy(activeLoc);

        el.hostName.textContent = tray.hostName || "";
        el.hostName.hidden = !tray.hostName;
        el.hostName.title = tray.hostName || "";
        const hasMultiHosts = typeof tray.totalHosts === "number" && tray.totalHosts > 1;
        if (hasMultiHosts && tray.connection === "live") {
          el.connText.textContent = c.hostsOnline(tray.onlineHosts ?? tray.totalHosts, tray.totalHosts);
        } else {
          el.connText.textContent = c[tray.connection] || c.online;
        }
        el.connDot.className =
          tray.connection === "live"
            ? "dot"
            : tray.connection === "connecting" || tray.connection === "reconnecting"
              ? "dot warn"
              : tray.connection === "unauthorized"
                ? "dot err"
                : "dot off";

        el.dndIcon.textContent = "";
        el.dndIcon.append(icon(tray.dndActive ? "bellOff" : "bell"));
        el.dndLabel.textContent = tray.dndActive ? c.dndOn : c.alertsOn;
        el.dndToggle.classList.toggle("active", Boolean(tray.dndActive));
        el.dndToggle.setAttribute("aria-expanded", String(dndOpen));
        el.dndStrip.classList.toggle("open", dndOpen);
        el.dndResume.style.display = tray.dndActive ? "" : "none";
        el.dndResume.textContent = c.dndResume;
        if (tray.dndActive) {
          const until = formatDndUntil(tray.dndUntil, tray.locale);
          el.dndCaption.textContent = until ? c.dndMutedUntil(until) : c.dndMutedForever;
        } else {
          el.dndCaption.textContent = c.dndPausePrompt;
        }
        const presetMap = {
          "30m": c.dnd30m,
          "1h": c.dnd1h,
          "2h": c.dnd2h,
          tomorrow: c.dndTomorrow,
          indefinite: c.dndAlways,
        };
        for (const btn of el.dndStrip.querySelectorAll("button[data-dnd]")) {
          const key = btn.getAttribute("data-dnd");
          if (key && presetMap[key]) btn.textContent = presetMap[key];
        }

        if (update && (update.state === "available" || update.state === "downloaded") && update.shouldNotify !== false) {
          const ver = (update.availableVersion || "").replace(/^v/i, "");
          el.updateLabel.textContent = update.state === "available" ? (document.documentElement.dataset.productName || "Ramulus") + " v" + ver : c.updateReady(ver);
          el.updateView.textContent = c.viewUpdate;
          el.updateBar.classList.add("visible");
        } else {
          el.updateBar.classList.remove("visible");
        }

        el.lblQuick.textContent = c.quickEntry;
        const formattedKbd = formatShortcut(tray.quickEntryShortcut || "", isMac);
        el.kbdQuick.textContent = formattedKbd;
        el.kbdQuick.style.display = formattedKbd ? "" : "none";
        el.btnQuick.classList.toggle("has-kbd", Boolean(formattedKbd));
        el.lblNew.textContent = c.newAgent;
        el.lblStudio.textContent = c.studio;
        renderSectionSummary(tray, c);
        el.lblReadAll.textContent = c.markAllRead;
        el.btnReadAll.style.display = tray.unreadCount > 0 ? "" : "none";

        el.itemList.textContent = "";
        const items = Array.isArray(tray.items) ? tray.items.slice(0, 8) : [];
        if (items.length === 0) {
          const empty = document.createElement("div");
          empty.className = "empty";
          const emark = document.createElement("div");
          emark.className = "empty-mark";
          emark.append(icon("ramulus"));
          const etitle = document.createElement("div");
          etitle.className = "empty-title";
          etitle.textContent = c.emptyTitle;
          const esub = document.createElement("div");
          esub.className = "empty-sub";
          esub.textContent = c.emptySub;
          empty.append(emark, etitle, esub);
          el.itemList.appendChild(empty);
        } else {
          for (const item of items) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "item";
            btn.dataset.kind = item.kind;

            const body = document.createElement("div");
            body.className = "item-body";

            const top = document.createElement("div");
            top.className = "item-top";

            const title = document.createElement("div");
            title.className = "item-title";
            title.textContent = item.title || "Ramulus";
            top.append(title);

            const rel = formatRelativeTime(item.updatedAt, c);
            if (rel) {
              const time = document.createElement("span");
              time.className = "item-time num";
              time.textContent = rel;
              top.append(time);
            }

            const kindText = c.kindLabel[item.kind] || "";
            btn.title = [title.textContent, kindText, item.projectName, item.subtitle].filter(Boolean).join("\\n");
            body.append(top, activityMeta(item, kindText));

            const tail = document.createElement("span");
            tail.className = "item-tail";
            if (item.unread || item.kind === "approval" || item.kind === "question") {
              const udot = document.createElement("span");
              udot.className =
                item.kind === "approval" || item.kind === "question" ? "unread-dot att" : "unread-dot";
              tail.append(udot);
            }
            const chev = document.createElement("span");
            chev.className = "item-chev";
            chev.setAttribute("aria-hidden", "true");
            chev.append(icon("chev"));
            tail.append(chev);

            btn.append(activityMark(item), body, tail);

            btn.addEventListener("click", () => {
              if (
                typeof item.deepLink === "string" &&
                (item.deepLink.startsWith("ramulus://computer/") || item.deepLink.startsWith("ramulus://browser/"))
              ) {
                void api?.dispatch({
                  kind: "open-uri",
                  url: item.deepLink,
                  ...(item.notificationId ? { notificationId: item.notificationId } : {}),
                });
              } else if (item.kind === "companion") {
                void api?.dispatch({
                  kind: "open-companion",
                  ...(item.companionId ? { companionId: item.companionId } : {}),
                  ...(item.hostId ? { hostId: item.hostId } : {}),
                  ...(item.notificationId ? { notificationId: item.notificationId } : {}),
                });
              } else if (item.kind === "plan" && !item.agentId) {
                void api?.dispatch({
                  kind: "open-plans",
                  ...(item.scheduleId ? { scheduleId: item.scheduleId } : {}),
                  ...(item.notificationId ? { notificationId: item.notificationId } : {}),
                });
              } else if (item.agentId) {
                void api?.dispatch({
                  kind: "open-agent",
                  agentId: item.agentId,
                  ...(item.hostId ? { hostId: item.hostId } : {}),
                  ...(item.notificationId ? { notificationId: item.notificationId } : {}),
                });
              } else {
                void api?.dispatch({ kind: "open-main" });
              }
            });
            el.itemList.appendChild(btn);
          }
        }

        el.lblOpen.textContent = c.open;
        el.lblSettings.textContent = c.settings;
        el.btnQuit.textContent = c.quit;
        syncHeight();
      }

      el.itemList.addEventListener("scroll", updateScrollFade, { passive: true });
      window.addEventListener("resize", updateScrollFade, { passive: true });

      el.dndToggle.addEventListener("click", () => {
        dndOpen = !dndOpen;
        el.dndToggle.setAttribute("aria-expanded", String(dndOpen));
        el.dndStrip.classList.toggle("open", dndOpen);
        syncHeight();
      });

      for (const btn of el.dndStrip.querySelectorAll("button[data-dnd]")) {
        btn.addEventListener("click", () => {
          const preset = btn.getAttribute("data-dnd");
          if (!preset) return;
          dndOpen = false;
          el.dndToggle.setAttribute("aria-expanded", "false");
          el.dndStrip.classList.remove("open");
          void api?.dispatch({ kind: "set-dnd", preset });
        });
      }

      el.updateView.addEventListener("click", () => void api?.dispatch({ kind: "open-updates" }));
      el.btnQuick.addEventListener("click", () => void api?.dispatch({ kind: "quick-entry" }));
      el.btnStudio.addEventListener("click", () => void api?.dispatch({ kind: "video-studio" }));
      el.btnNew.addEventListener("click", () => void api?.dispatch({ kind: "new-agent" }));
      el.btnReadAll.addEventListener("click", () => void api?.dispatch({ kind: "mark-all-read" }));
      el.btnOpen.addEventListener("click", () => void api?.dispatch({ kind: "open-main" }));
      el.btnSettings.addEventListener("click", () => void api?.dispatch({ kind: "open-settings" }));
      el.btnQuit.addEventListener("click", () => void api?.dispatch({ kind: "quit" }));

      window.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          if (dndOpen) {
            dndOpen = false;
            el.dndToggle.setAttribute("aria-expanded", "false");
            el.dndStrip.classList.remove("open");
            syncHeight();
          } else {
            void api?.close();
          }
          return;
        }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          const rows = Array.from(el.itemList.querySelectorAll("button.item"));
          if (rows.length === 0) return;
          event.preventDefault();
          const idx = rows.indexOf(document.activeElement);
          const next =
            idx === -1
              ? event.key === "ArrowDown"
                ? 0
                : rows.length - 1
              : (idx + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
          rows[next]?.focus();
        }
      });

      const syncPageHidden = () => {
        if (document.visibilityState === "hidden") {
          document.documentElement.dataset.pageHidden = "true";
        } else {
          delete document.documentElement.dataset.pageHidden;
        }
      };
      syncPageHidden();
      document.addEventListener("visibilitychange", syncPageHidden);

      api?.onState?.((payload) => render(payload));
      api?.onThemeChange?.((dark) => {
        if (latest) {
          latest = { ...latest, dark };
          applyThemeTokens(latest);
        } else {
          document.documentElement.dataset.appearance = dark ? "dark" : "light";
        }
      });
      void api?.getState?.().then((initial) => render(initial));
    })();
  </script>
</body>
</html>`;
}

function defaultTrayState(initialLocale: Locale = "en"): DesktopTrayState {
  return {
    locale: initialLocale,
    connection: "connecting",
    runningCount: 0,
    attentionCount: 0,
    unreadCount: 0,
    badgeCount: 0,
    dndUntil: null,
    dndActive: false,
    items: [],
  };
}

export function createTrayPanelController(options: TrayPanelControllerOptions): TrayPanelController {
  const platform = options.platform ?? process.platform;
  const isMac = platform === "darwin";
  let win: BrowserWindow | null = null;
  let disposed = false;
  let lastAnchor: Rectangle | null = null;
  let currentHeight = 320;
  let trayState: DesktopTrayState = defaultTrayState(options.initialLocale);
  let updateStateValue: DesktopUpdateStatus | null = null;
  let lastBlurAt = 0;
  let activeVibrancy: boolean | null = null;
  let activeOpaqueBg: string | null = null;

  const isTrustedSender = (e: { sender: unknown; senderFrame: unknown }): boolean => {
    if (disposed || options.isQuitting()) return false;
    if (!win || win.isDestroyed?.()) return false;
    const wc = win.webContents;
    return e.sender === wc && e.senderFrame === wc.mainFrame;
  };

  const shouldUseNativeVibrancy = (): boolean => {
    if (!isMac || nativeTheme.prefersReducedTransparency) return false;
    const dark = Boolean(nativeTheme.shouldUseDarkColors);
    const activeGlass = (dark ? trayState.darkGlass : trayState.glass) ?? DEFAULT_WINDOW_GLASS;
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
        const bg = resolveOpaqueBg(trayState, dark);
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
    const bg = resolveOpaqueBg(trayState, dark);
    if (activeOpaqueBg !== bg) {
      targetWin.setBackgroundColor?.(bg);
      activeOpaqueBg = bg;
    }
  };

  const buildPayload = (): TrayPanelPayload => ({
    tray: {
      ...trayState,
      items: trayState.items.map((item) => ({
        ...item,
        logo: typeof item.executor === "string" ? trayExecutorLogo(item.executor) : undefined,
      })),
    },
    update: updateStateValue,
    dark: Boolean(nativeTheme?.shouldUseDarkColors),
    platform,
    nativeVibrancy: shouldUseNativeVibrancy(),
  });

  function position(targetWin: BrowserWindow, anchor?: Rectangle | null): void {
    try {
      const bounds = anchor ?? lastAnchor;
      const display = bounds
        ? (screen?.getDisplayMatching?.(bounds) ?? screen?.getPrimaryDisplay?.())
        : screen?.getPrimaryDisplay?.();
      const workArea = display?.workArea;
      if (!workArea) return;
      const pos = computeTrayPanelPosition({
        anchorBounds: bounds,
        workArea,
        width: TRAY_PANEL_WIDTH,
        height: currentHeight,
        platform,
      });
      targetWin.setBounds?.({ x: pos.x, y: pos.y, width: TRAY_PANEL_WIDTH, height: currentHeight }, false);
    } catch {
      // Ignore display positioning issues in mocked/headless tests.
    }
  }

  if (typeof ipcMain?.handle === "function") {
    ipcMain.handle(TRAY_PANEL_CHANNELS.getState, (e) => {
      if (!isTrustedSender(e)) throw new Error("untrusted sender");
      return buildPayload();
    });

    ipcMain.handle(TRAY_PANEL_CHANNELS.close, (e) => {
      if (!isTrustedSender(e)) throw new Error("untrusted sender");
      hide();
    });

    ipcMain.handle(TRAY_PANEL_CHANNELS.resize, (e, height: unknown) => {
      if (!isTrustedSender(e)) throw new Error("untrusted sender");
      if (typeof height !== "number" || !Number.isFinite(height)) return;
      const next = Math.max(TRAY_PANEL_MIN_HEIGHT, Math.min(TRAY_PANEL_MAX_HEIGHT, Math.round(height)));
      if (Math.abs(next - currentHeight) <= 1) return;
      currentHeight = next;
      if (win && !win.isDestroyed?.()) {
        position(win, lastAnchor);
      }
    });

    ipcMain.handle(TRAY_PANEL_CHANNELS.action, (e, raw: unknown) => {
      if (!isTrustedSender(e)) throw new Error("untrusted sender");
      if (!raw || typeof raw !== "object" || typeof (raw as { kind?: unknown }).kind !== "string") return false;
      const cmd = raw as TrayPanelHostCommand;
      if (cmd.kind !== "set-dnd" && cmd.kind !== "mark-all-read") {
        hide();
      }
      options.onCommand(cmd);
      return true;
    });
  }

  const onThemeUpdated = () => {
    if (!win || win.isDestroyed?.()) return;
    const previousVibrancy = activeVibrancy;
    syncWindowMaterial(win);
    // Light and dark can have different zero points. The theme-only message
    // cannot update the renderer's nativeVibrancy flag when crossing one.
    if (previousVibrancy !== activeVibrancy) {
      win.webContents.send?.(TRAY_PANEL_CHANNELS.statePush, buildPayload());
    } else {
      win.webContents.send?.(TRAY_PANEL_CHANNELS.themePush, Boolean(nativeTheme?.shouldUseDarkColors));
    }
  };
  nativeTheme?.on?.("updated", onThemeUpdated);

  function ensureWindow(): BrowserWindow | null {
    if (disposed || options.isQuitting()) return null;
    if (win && !win.isDestroyed?.()) return win;

    const dark = Boolean(nativeTheme?.shouldUseDarkColors);
    const useVibrancy = shouldUseNativeVibrancy();
    const initialBg = useVibrancy ? "#00000000" : resolveOpaqueBg(trayState, dark);
    const created = new BrowserWindow({
      width: TRAY_PANEL_WIDTH,
      height: currentHeight,
      title: options.productName ?? "Ramulus",
      frame: false,
      transparent: isMac,
      roundedCorners: true,
      backgroundColor: initialBg,
      ...(useVibrancy ? { vibrancy: "under-window" as const, visualEffectState: "followWindow" as const } : {}),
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
        partition: "ramulus-tray-panel",
        additionalArguments: [TRAY_PANEL_PRELOAD_ARG],
      },
    });

    win = created;
    activeVibrancy = isMac ? useVibrancy : null;
    activeOpaqueBg = useVibrancy ? null : initialBg;
    if (isMac) {
      // Keep `skipTransformProcessType: true` so Electron never calls `DockHide()` and turns
      // the main Desktop app into a Dock-less `UIElement` accessory process.
      created.setVisibleOnAllWorkspaces?.(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      created.setAlwaysOnTop?.(true, "pop-up-menu");
    }

    const nonce = randomBytes(16).toString("base64");
    const html = buildTrayPanelHtml({
      dark,
      nonce,
      transparent: false,
      ...(options.productName ? { productName: options.productName } : {}),
      nativeVibrancy: useVibrancy,
      theme: resolveActivePalette(trayState, dark),
      locale: normalizeDesktopLocale(trayState.locale),
    });
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

    created.webContents.setWindowOpenHandler?.(() => ({ action: "deny" }));
    created.webContents.on?.("will-navigate", (e) => {
      if (e.url !== dataUrl) e.preventDefault();
    });
    created.webContents.on?.("will-frame-navigate", (e) => {
      if (!e.isMainFrame || e.url !== dataUrl) e.preventDefault();
    });
    created.webContents.on?.("will-redirect", (e) => e.preventDefault());
    created.webContents.session?.setPermissionRequestHandler?.((_wc, _permission, cb) => cb(false));
    created.webContents.session?.setPermissionCheckHandler?.(() => false);

    created.on?.("blur", () => {
      lastBlurAt = Date.now();
      if (!created.isDestroyed?.()) {
        created.hide?.();
        scheduleIdleDestroy();
      }
    });
    created.on?.("close", (e) => {
      if (!options.isQuitting() && !disposed) {
        e?.preventDefault?.();
        created.hide?.();
        scheduleIdleDestroy();
      }
    });
    created.on?.("closed", () => {
      clearIdleDestroy();
      if (win === created) {
        win = null;
        winReady = false;
        activeVibrancy = null;
        activeOpaqueBg = null;
      }
    });

    winReady = false;
    const markReady = () => {
      if (win === created) winReady = true;
    };
    created.once?.("ready-to-show", markReady);
    created.webContents.once?.("did-finish-load", markReady);

    void Promise.resolve(created.loadURL?.(dataUrl)).catch(() => {});
    return created;
  }

  let winReady = false;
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
      if (disposed || !win || win.isDestroyed?.()) return;
      if (typeof win.isVisible === "function" && win.isVisible()) return;
      try {
        win.destroy?.();
      } catch {
        // Ignore teardown errors.
      }
      win = null;
      winReady = false;
      activeVibrancy = null;
      activeOpaqueBg = null;
    }, IDLE_DESTROY_MS);
    idleDestroyTimer.unref?.();
  }

  function revealWindow(target: BrowserWindow): void {
    if (disposed || target.isDestroyed?.()) return;
    syncWindowMaterial(target);
    position(target, lastAnchor);
    target.show?.();
    target.focus?.();
    target.webContents.send?.(TRAY_PANEL_CHANNELS.statePush, buildPayload());
  }

  function open(anchorBounds?: Rectangle | null): void {
    if (anchorBounds) lastAnchor = anchorBounds;
    clearIdleDestroy();
    const target = ensureWindow();
    if (!target || target.isDestroyed?.()) return;
    const isLoading =
      !winReady && typeof target.webContents?.isLoading === "function" && target.webContents.isLoading();
    if (isLoading && typeof target.once === "function") {
      target.once("ready-to-show", () => {
        if (win === target) revealWindow(target);
      });
      return;
    }
    revealWindow(target);
  }

  function hide(): void {
    if (!win || win.isDestroyed?.()) return;
    win.hide?.();
    scheduleIdleDestroy();
  }

  function toggle(anchorBounds?: Rectangle | null): void {
    if (win && !win.isDestroyed?.() && win.isVisible?.()) {
      hide();
      return;
    }
    // Avoid immediate reopen when clicking the tray icon itself triggered blur < 180ms ago.
    if (Date.now() - lastBlurAt < 180) return;
    open(anchorBounds);
  }

  function updateState(nextTray: DesktopTrayState, nextUpdate: DesktopUpdateStatus | null): void {
    trayState = nextTray;
    updateStateValue = nextUpdate;
    if (win && !win.isDestroyed?.()) {
      syncWindowMaterial(win);
      // Skip DOM rebuild + resize IPC while the popover window is hidden; `open()` always pushes fresh state.
      if (typeof win.isVisible !== "function" || win.isVisible()) {
        win.webContents.send?.(TRAY_PANEL_CHANNELS.statePush, buildPayload());
      }
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearIdleDestroy();
    nativeTheme?.removeListener?.("updated", onThemeUpdated);
    if (typeof ipcMain?.removeHandler === "function") {
      ipcMain.removeHandler(TRAY_PANEL_CHANNELS.getState);
      ipcMain.removeHandler(TRAY_PANEL_CHANNELS.action);
      ipcMain.removeHandler(TRAY_PANEL_CHANNELS.resize);
      ipcMain.removeHandler(TRAY_PANEL_CHANNELS.close);
    }
    if (win && !win.isDestroyed?.()) {
      try {
        win.destroy?.();
      } catch {
        // Ignore teardown errors.
      }
    }
    win = null;
  }

  return {
    updateState,
    toggle,
    open,
    hide,
    isVisible: () => Boolean(win && !win.isDestroyed?.() && win.isVisible?.()),
    dispose,
  };
}
