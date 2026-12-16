// Focusless floating Live Capsule window for Ramulus Computer Live mode.
// Uses `focusable: false`, `alwaysOnTop: true`, `transparent: true`, `frame: false`, `skipTaskbar: true`,
// `hasShadow: true`, isolated ephemeral partition, strict nonce CSP, and sender-pinned IPC so users can
// monitor Live status + organic voice orb + waveform + live whisper captions, switch Guide ↔ Act,
// move a session to Background (`handoff-bg`), or trigger Emergency Stop (`Esc × 2`) without ever
// stealing focus from their active application.
import { randomBytes } from "node:crypto";
import { isLocale, type Locale } from "@ramulus/i18n/locales";
import { BrowserWindow, ipcMain, nativeTheme, type Rectangle, screen } from "electron";
import { LIVE_CAPSULE_COPY, normalizeDesktopLocale } from "./i18n.ts";

export const LIVE_CAPSULE_WIDTH = 468;
export const LIVE_CAPSULE_HEIGHT = 112;
export const LIVE_CAPSULE_PRELOAD_ARG = "--ramulus-live-capsule";
export const LIVE_CAPSULE_WINDOW_TITLE = "Ramulus Live";
export const LIVE_CAPSULE_PARTITION = "ramulus-live-capsule";

export const LIVE_CAPSULE_INTERNAL_CHANNELS = {
  getState: "ramulus:live-capsule-get-state",
  action: "ramulus:live-capsule-action",
  statePush: "ramulus:live-capsule-state",
  themePush: "ramulus:live-capsule-theme",
} as const;

export const LIVE_CAPSULE_RENDERER_CHANNELS = {
  show: "computer:live-capsule-show",
  hide: "computer:live-capsule-hide",
  update: "computer:live-capsule-update",
  action: "computer:live-capsule-action",
} as const;

export type LiveCapsuleStatus = "guide" | "act" | "preempted" | "stopped";
export type LiveCapsuleSubMode = "guide" | "act";

export type LiveCapsuleAction =
  | { kind: "toggle-submode"; targetSubMode: LiveCapsuleSubMode; sessionId?: string | null }
  | { kind: "handoff-bg"; sessionId?: string | null }
  | { kind: "emergency-stop"; sessionId?: string | null };

export interface LiveCapsuleState {
  sessionId: string | null;
  status: LiveCapsuleStatus;
  subMode: LiveCapsuleSubMode;
  voiceLevel: number;
  voiceActive: boolean;
  label: string | null;
  transcript?: string | null;
  providerLabel?: string | null;
  locale: Locale;
  displayId: number | null;
}

export type LiveCapsuleStatePatch = Partial<LiveCapsuleState>;

export interface LiveCapsuleRenderPayload {
  state: LiveCapsuleState;
  dark: boolean;
  platform: NodeJS.Platform;
}

export interface LiveCapsuleControllerOptions {
  preloadPath: string;
  platform?: NodeJS.Platform;
  initialLocale?: Locale;
  isQuitting: () => boolean;
  onAction: (action: LiveCapsuleAction) => void;
  /** Optional BrowserWindow constructor override for unit tests. */
  BrowserWindowCtor?: typeof BrowserWindow;
}

export interface LiveCapsuleController {
  show(initialState?: LiveCapsuleStatePatch): LiveCapsuleState;
  hide(): void;
  updateState(patch: LiveCapsuleStatePatch): LiveCapsuleState;
  markEmergencyStopped(reason?: string | null): LiveCapsuleState;
  setLocale(locale: Locale): void;
  getState(): LiveCapsuleState;
  isVisible(): boolean;
  destroy(): void;
  dispose(): void;
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHtmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function defaultLiveCapsuleState(locale: Locale): LiveCapsuleState {
  return {
    sessionId: null,
    status: "guide",
    subMode: "guide",
    voiceLevel: 0,
    voiceActive: false,
    label: null,
    transcript: null,
    providerLabel: null,
    locale: normalizeDesktopLocale(locale),
    displayId: null,
  };
}

export function sanitizeLiveCapsuleStatePatch(raw: unknown): LiveCapsuleStatePatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const patch: LiveCapsuleStatePatch = {};

  if (rec.sessionId === null) {
    patch.sessionId = null;
  } else if (typeof rec.sessionId === "string") {
    const trimmed = rec.sessionId.trim().slice(0, 128);
    patch.sessionId = trimmed || null;
  }

  if (rec.status === "guide" || rec.status === "act" || rec.status === "preempted" || rec.status === "stopped") {
    patch.status = rec.status;
  }

  if (rec.subMode === "guide" || rec.subMode === "act") {
    patch.subMode = rec.subMode;
  }

  if (typeof rec.voiceLevel === "number" && Number.isFinite(rec.voiceLevel)) {
    patch.voiceLevel = Math.max(0, Math.min(1, rec.voiceLevel));
  }

  if (typeof rec.voiceActive === "boolean") {
    patch.voiceActive = rec.voiceActive;
  }

  if (rec.label === null) {
    patch.label = null;
  } else if (typeof rec.label === "string") {
    const trimmed = rec.label.trim().slice(0, 80);
    patch.label = trimmed || null;
  }

  if (rec.transcript === null) {
    patch.transcript = null;
  } else if (typeof rec.transcript === "string") {
    const trimmed = rec.transcript
      .replace(/[\r\n\t]+/g, " ")
      .trim()
      .slice(0, 160);
    patch.transcript = trimmed || null;
  }

  if (rec.providerLabel === null) {
    patch.providerLabel = null;
  } else if (typeof rec.providerLabel === "string") {
    const trimmed = rec.providerLabel
      .replace(/[\r\n\t]+/g, " ")
      .trim()
      .slice(0, 48);
    patch.providerLabel = trimmed || null;
  }

  if (isLocale(rec.locale)) {
    patch.locale = rec.locale;
  }

  if (rec.displayId === null) {
    patch.displayId = null;
  } else if (typeof rec.displayId === "number" && Number.isSafeInteger(rec.displayId)) {
    patch.displayId = rec.displayId;
  }

  return patch;
}

export function sanitizeLiveCapsuleAction(raw: unknown): LiveCapsuleAction | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const sessionId =
    rec.sessionId === null
      ? null
      : typeof rec.sessionId === "string"
        ? rec.sessionId.trim().slice(0, 128) || null
        : undefined;

  if (rec.kind === "toggle-submode") {
    if (rec.targetSubMode !== "guide" && rec.targetSubMode !== "act") return null;
    return {
      kind: "toggle-submode",
      targetSubMode: rec.targetSubMode,
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
  }
  if (rec.kind === "handoff-bg") {
    return {
      kind: "handoff-bg",
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
  }
  if (rec.kind === "emergency-stop") {
    return {
      kind: "emergency-stop",
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
  }
  return null;
}

export function computeLiveCapsulePosition(options: {
  workArea: Rectangle;
  width?: number;
  height?: number;
  marginBottom?: number;
  marginTop?: number;
}): { x: number; y: number } {
  const width = options.width ?? LIVE_CAPSULE_WIDTH;
  const height = options.height ?? LIVE_CAPSULE_HEIGHT;
  const marginX = 12;
  const { workArea } = options;

  const centeredX = Math.round(workArea.x + (workArea.width - width) / 2);
  const maxX = workArea.x + Math.max(marginX, workArea.width - width - marginX);
  const x = Math.max(workArea.x + marginX, Math.min(maxX, centeredX));

  if (options.marginBottom === undefined && options.marginTop !== undefined) {
    const marginTop = options.marginTop;
    const desiredY = Math.round(workArea.y + marginTop);
    const maxY = workArea.y + Math.max(marginTop, workArea.height - height - marginTop);
    const y = Math.max(workArea.y + marginTop, Math.min(maxY, desiredY));
    return { x, y };
  }

  const marginBottom = Math.max(0, options.marginBottom ?? 22);
  const minTop = Math.max(0, options.marginTop ?? 10);
  const minY = workArea.y + minTop;
  const desiredY = Math.round(workArea.y + workArea.height - height - marginBottom);
  const maxY = Math.max(minY, Math.round(workArea.y + workArea.height - height));
  const y = Math.max(minY, Math.min(maxY, desiredY));

  return { x, y };
}

function resolveInitialStatusText(
  status: LiveCapsuleStatus,
  label: string | null | undefined,
  copy: (typeof LIVE_CAPSULE_COPY)[Locale],
): string {
  if (label && !(status === "stopped" && /^[a-z0-9]+(?:_[a-z0-9]+)+$/u.test(label))) {
    return label;
  }
  if (status === "act") return copy.statusAct;
  if (status === "preempted") return copy.statusPreempted;
  if (status === "stopped") return copy.statusStopped;
  return copy.statusGuide;
}

export function buildLiveCapsuleHtml(options: {
  dark: boolean;
  nonce: string;
  locale?: Locale;
  initialState?: Partial<LiveCapsuleState>;
}): string {
  const appearance = options.dark ? "dark" : "light";
  const initialLocale = normalizeDesktopLocale(options.locale ?? options.initialState?.locale);
  const copy = LIVE_CAPSULE_COPY[initialLocale];
  const initialSanitized = {
    ...defaultLiveCapsuleState(initialLocale),
    ...sanitizeLiveCapsuleStatePatch(options.initialState),
    locale: initialLocale,
  };
  const initStatus: LiveCapsuleStatus = initialSanitized.status;
  const initSubMode: LiveCapsuleSubMode =
    options.initialState?.subMode !== undefined
      ? initialSanitized.subMode
      : initStatus === "act"
        ? "act"
        : initialSanitized.subMode;
  const initVoiceLevel = initialSanitized.voiceLevel;
  const initVoiceActive = Boolean(initialSanitized.voiceActive || initVoiceLevel > 0.03);
  const initStatusText = resolveInitialStatusText(initStatus, initialSanitized.label, copy);
  const initSubCaption = initialSanitized.providerLabel || copy.stopCaption;
  const initTranscript = initialSanitized.transcript ?? "";
  const isInitStopped = initStatus === "stopped";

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

  const safeCopyJson = JSON.stringify(LIVE_CAPSULE_COPY).replace(/</g, "\\u003c");
  const safeInitialStateJson = JSON.stringify({
    ...initialSanitized,
    subMode: initSubMode,
  }).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="${escapeHtmlAttr(initialLocale)}" data-appearance="${appearance}" data-status="${initStatus}" data-submode="${initSubMode}" data-voice-active="${initVoiceActive ? "true" : "false"}" style="--voice-level: ${initVoiceLevel.toFixed(3)};">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<title>${escapeHtmlAttr(copy.title)}</title>
<style>
  :root {
    --radius-capsule: 9999px;
    --font-sans: -apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
    --ease-standard: cubic-bezier(0.2, 0, 0, 1);
    --ease-spring: cubic-bezier(0.16, 1, 0.3, 1);
    --voice-level: 0;

    /* Warm alabaster liquid glass (light) */
    --surface: rgba(252, 250, 246, 0.84);
    --surface-sheen: linear-gradient(180deg, rgba(255, 255, 255, 0.74) 0%, rgba(255, 255, 255, 0.16) 44%, rgba(242, 237, 229, 0.08) 100%);
    --whisper-surface: rgba(252, 250, 246, 0.82);
    --whisper-sheen: linear-gradient(180deg, rgba(255, 255, 255, 0.68) 0%, rgba(255, 255, 255, 0.1) 100%);
    --text: #191816;
    --secondary: #5c5952;
    --border: rgba(28, 25, 21, 0.11);
    --rim: rgba(255, 255, 255, 0.94);
    --rim-bottom: rgba(28, 25, 21, 0.055);
    --inner-edge: rgba(255, 255, 255, 0.45);
    --divider: rgba(28, 25, 21, 0.1);

    /* Segmented mode control */
    --seg-track: rgba(28, 25, 21, 0.06);
    --seg-border: rgba(28, 25, 21, 0.075);
    --seg-inset-shadow: rgba(28, 25, 21, 0.06);
    --seg-thumb-guide: rgba(255, 255, 255, 0.94);
    --seg-thumb-guide-border: rgba(16, 148, 104, 0.28);
    --seg-thumb-guide-text: #116248;
    --seg-thumb-act: rgba(255, 255, 255, 0.94);
    --seg-thumb-act-border: rgba(224, 108, 34, 0.32);
    --seg-thumb-act-text: #a5430d;
    --seg-thumb-shadow: 0 1px 3px rgba(24, 21, 17, 0.1), 0 0 0 0.5px rgba(255, 255, 255, 0.8) inset;

    /* Icon buttons */
    --icon-bg: rgba(28, 25, 21, 0.055);
    --icon-border: rgba(28, 25, 21, 0.08);
    --icon-hover: rgba(28, 25, 21, 0.11);

    /* Organic Voice Orb palettes */
    --orb-bright: #5eead4;
    --orb-mid: #10b981;
    --orb-deep: #0f766e;
    --orb-glow: rgba(16, 185, 129, 0.42);
    --orb-halo: rgba(20, 184, 166, 0.34);
    --orb-accent: #138a63;

    --wave-idle: rgba(25, 24, 22, 0.2);

    /* Signature crimson stop circle */
    --stop-bg: linear-gradient(180deg, #ef4444 0%, #dc2626 100%);
    --stop-hover: linear-gradient(180deg, #dc2626 0%, #b91c1c 100%);
    --stop-text: #ffffff;
    --stop-shadow: 0 2px 8px rgba(220, 38, 38, 0.34), inset 0 1px 0 rgba(255, 255, 255, 0.28);

    --shadow: 0 2px 7px rgba(24, 21, 17, 0.08), 0 10px 24px -6px rgba(24, 21, 17, 0.2);
    --whisper-shadow: 0 2px 6px rgba(24, 21, 17, 0.07), 0 6px 16px -4px rgba(24, 21, 17, 0.14);
  }

  :root[data-appearance="dark"] {
    color-scheme: dark;
    /* Rich obsidian frosted glass (dark) */
    --surface: rgba(19, 21, 26, 0.82);
    --surface-sheen: linear-gradient(180deg, rgba(255, 255, 255, 0.13) 0%, rgba(255, 255, 255, 0.025) 42%, rgba(0, 0, 0, 0.22) 100%);
    --whisper-surface: rgba(20, 22, 28, 0.82);
    --whisper-sheen: linear-gradient(180deg, rgba(255, 255, 255, 0.11) 0%, rgba(255, 255, 255, 0.015) 100%);
    --text: #f3f4f7;
    --secondary: #9fa6b5;
    --border: rgba(255, 255, 255, 0.14);
    --rim: rgba(255, 255, 255, 0.24);
    --rim-bottom: rgba(0, 0, 0, 0.34);
    --inner-edge: rgba(255, 255, 255, 0.06);
    --divider: rgba(255, 255, 255, 0.12);

    --seg-track: rgba(255, 255, 255, 0.07);
    --seg-border: rgba(255, 255, 255, 0.09);
    --seg-inset-shadow: rgba(0, 0, 0, 0.28);
    --seg-thumb-guide: rgba(52, 211, 153, 0.2);
    --seg-thumb-guide-border: rgba(74, 222, 128, 0.38);
    --seg-thumb-guide-text: #86efac;
    --seg-thumb-act: rgba(251, 146, 60, 0.22);
    --seg-thumb-act-border: rgba(251, 191, 36, 0.4);
    --seg-thumb-act-text: #fdba74;
    --seg-thumb-shadow: 0 1px 4px rgba(0, 0, 0, 0.34), 0 1px 0 rgba(255, 255, 255, 0.12) inset;

    --icon-bg: rgba(255, 255, 255, 0.075);
    --icon-border: rgba(255, 255, 255, 0.1);
    --icon-hover: rgba(255, 255, 255, 0.14);

    --orb-bright: #6ee7b7;
    --orb-mid: #10b981;
    --orb-deep: #0d9488;
    --orb-glow: rgba(52, 211, 153, 0.46);
    --orb-halo: rgba(52, 211, 153, 0.34);
    --orb-accent: #4ade80;

    --wave-idle: rgba(243, 244, 247, 0.22);

    --stop-bg: linear-gradient(180deg, #f04b4b 0%, #dc2626 100%);
    --stop-hover: linear-gradient(180deg, #ef4444 0%, #b91c1c 100%);
    --stop-text: #ffffff;
    --stop-shadow: 0 2px 10px rgba(239, 68, 68, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.24);

    --shadow: 0 3px 10px rgba(0, 0, 0, 0.44), 0 12px 26px -6px rgba(0, 0, 0, 0.65);
    --whisper-shadow: 0 2px 8px rgba(0, 0, 0, 0.36), 0 6px 16px -4px rgba(0, 0, 0, 0.52);
  }

  /* State-specific orb & accent palettes */
  :root[data-status="act"] {
    --orb-bright: #fde68a;
    --orb-mid: #f97316;
    --orb-deep: #c2410c;
    --orb-glow: rgba(249, 115, 22, 0.46);
    --orb-halo: rgba(251, 146, 60, 0.36);
    --orb-accent: #ea580c;
  }
  :root[data-appearance="dark"][data-status="act"] {
    --orb-accent: #fb923c;
  }

  :root[data-status="preempted"] {
    --orb-bright: #fde68a;
    --orb-mid: #d97706;
    --orb-deep: #92400e;
    --orb-glow: rgba(217, 119, 6, 0.3);
    --orb-halo: rgba(245, 158, 11, 0.22);
    --orb-accent: #b45309;
  }
  :root[data-appearance="dark"][data-status="preempted"] {
    --orb-accent: #fbbf24;
  }

  :root[data-status="stopped"] {
    --orb-bright: #fca5a5;
    --orb-mid: #dc2626;
    --orb-deep: #991b1b;
    --orb-glow: rgba(220, 38, 38, 0.34);
    --orb-halo: rgba(239, 68, 68, 0.22);
    --orb-accent: #dc2626;
  }
  :root[data-appearance="dark"][data-status="stopped"] {
    --orb-accent: #f87171;
  }

  @media (prefers-reduced-transparency: reduce) {
    :root {
      --surface: #faf8f4;
      --surface-sheen: none;
      --whisper-surface: #faf8f4;
      --whisper-sheen: none;
      --rim: transparent;
      --rim-bottom: transparent;
      --inner-edge: transparent;
      --border: rgba(28, 25, 21, 0.22);
    }
    :root[data-appearance="dark"] {
      --surface: #16181d;
      --surface-sheen: none;
      --whisper-surface: #16181d;
      --whisper-sheen: none;
      --rim: transparent;
      --rim-bottom: transparent;
      --inner-edge: transparent;
      --border: rgba(255, 255, 255, 0.22);
    }
    .capsule, .whisper {
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }

  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: var(--font-sans);
    color: var(--text);
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }

  .shell {
    width: 100%;
    height: 100%;
    padding: 4px 10px 12px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
  }

  /* Upper floating translucent whisper subtitle pill */
  .whisper {
    max-width: calc(100% - 20px);
    min-height: 26px;
    max-height: 30px;
    padding: 4px 13px;
    border-radius: 9999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: var(--whisper-sheen), var(--whisper-surface);
    backdrop-filter: blur(22px) saturate(1.6);
    -webkit-backdrop-filter: blur(22px) saturate(1.6);
    border: 1px solid var(--border);
    box-shadow:
      inset 0 1px 0 var(--rim),
      var(--whisper-shadow);
    pointer-events: none;
    -webkit-app-region: no-drag;
    opacity: 0;
    transform: translateY(6px) scale(0.97);
    transition: opacity 210ms var(--ease-spring), transform 220ms var(--ease-spring);
  }
  .whisper[data-visible="true"] {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
  .whisper-text {
    font-size: 11.5px;
    font-weight: 500;
    line-height: 1.3;
    letter-spacing: -0.005em;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 400px;
  }

  /* Lower 56px liquid-glass pill */
  .capsule {
    width: 100%;
    height: 56px;
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 0 10px 0 11px;
    border-radius: 9999px;
    background: var(--surface-sheen), var(--surface);
    backdrop-filter: blur(28px) saturate(1.75);
    -webkit-backdrop-filter: blur(28px) saturate(1.75);
    border: 1px solid var(--border);
    box-shadow:
      inset 0 1px 0 var(--rim),
      inset 0 -1px 0 var(--rim-bottom),
      inset 0 0 0 1px var(--inner-edge),
      var(--shadow);
    -webkit-app-region: drag;
  }

  /* Living Organic Voice Orb (34x34px true circle) */
  .orb-wrap {
    position: relative;
    width: 34px;
    height: 34px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .orb-halo {
    position: absolute;
    inset: -5px;
    border-radius: 9999px;
    background: radial-gradient(circle, var(--orb-halo) 0%, transparent 72%);
    animation: orb-breathe 2.6s ease-in-out infinite;
    transform: scale(calc(1 + var(--voice-level, 0) * 0.28));
    transition: transform 90ms var(--ease-standard), opacity 180ms var(--ease-standard);
    pointer-events: none;
  }
  .orb {
    position: relative;
    width: 34px;
    height: 34px;
    border-radius: 9999px;
    overflow: hidden;
    background:
      radial-gradient(circle at 31% 27%, rgba(255, 255, 255, 0.78) 0%, rgba(255, 255, 255, 0.22) 22%, transparent 50%),
      radial-gradient(circle at 68% 72%, var(--orb-deep) 0%, var(--orb-mid) 52%, var(--orb-bright) 100%);
    box-shadow:
      inset 0 1px 2px rgba(255, 255, 255, 0.62),
      inset 0 -3px 6px rgba(0, 0, 0, 0.22),
      0 0 14px var(--orb-glow);
    transform: scale(calc(1 + var(--voice-level, 0) * 0.12));
    filter: brightness(calc(1 + var(--voice-level, 0) * 0.22));
    transition: transform 85ms var(--ease-standard), filter 110ms var(--ease-standard), box-shadow 180ms var(--ease-standard);
  }
  .orb-core {
    position: absolute;
    inset: 3px;
    border-radius: 9999px;
    background:
      radial-gradient(circle at 36% 32%, rgba(255, 255, 255, 0.56) 0%, transparent 48%),
      radial-gradient(circle at 70% 68%, rgba(255, 255, 255, 0.24) 0%, transparent 54%);
    animation: orb-shimmer 4.2s ease-in-out infinite;
    pointer-events: none;
  }
  :root[data-status="act"] .orb-halo {
    animation-duration: 1.65s;
  }
  :root[data-status="preempted"] .orb-halo {
    animation: none;
    opacity: 0.52;
  }
  :root[data-status="preempted"] .orb-core {
    animation: none;
    opacity: 0.65;
  }
  :root[data-status="stopped"] .orb-halo {
    animation: none;
    opacity: 0.4;
  }
  :root[data-status="stopped"] .orb-core {
    animation: none;
    opacity: 0.5;
  }

  /* Status + sub-caption */
  .status-meta {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 2px;
  }
  .status-text {
    font-size: 13px;
    font-weight: 600;
    line-height: 1.2;
    letter-spacing: -0.015em;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .status-sub {
    font-size: 10.5px;
    font-weight: 500;
    line-height: 1.2;
    letter-spacing: 0.005em;
    color: var(--secondary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* 5-bar fluid audio-reactive micro-waveform */
  .waveform {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 2.5px;
    height: 22px;
    padding: 0 2px;
    flex-shrink: 0;
  }
  .wf-bar {
    width: 2.5px;
    height: 4px;
    border-radius: 9999px;
    background: var(--wave-idle);
    transition: height 85ms var(--ease-standard), background-color 150ms var(--ease-standard);
  }
  .waveform[data-active="true"] .wf-bar {
    background: var(--orb-accent);
  }

  .divider {
    width: 1px;
    height: 22px;
    background: var(--divider);
    flex-shrink: 0;
  }

  /* Tactile Controls */
  .actions {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    flex-shrink: 0;
    -webkit-app-region: no-drag;
  }

  /* Segmented 2-choice mode pill */
  .mode-seg {
    height: 36px;
    padding: 3px;
    border-radius: 9999px;
    display: inline-flex;
    align-items: center;
    gap: 2px;
    background: var(--seg-track);
    border: 1px solid var(--seg-border);
    box-shadow: inset 0 1px 2px var(--seg-inset-shadow);
    flex-shrink: 0;
  }

  button {
    appearance: none;
    border: 1px solid transparent;
    border-radius: 9999px;
    font-family: inherit;
    font-size: 11.5px;
    font-weight: 600;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    white-space: nowrap;
    cursor: pointer;
    flex-shrink: 0;
    transition:
      background-color 130ms var(--ease-standard),
      color 130ms var(--ease-standard),
      border-color 130ms var(--ease-standard),
      box-shadow 130ms var(--ease-standard),
      transform 100ms var(--ease-standard),
      opacity 130ms var(--ease-standard);
  }
  button:active:not(:disabled) {
    transform: scale(0.95);
  }
  button:focus-visible {
    outline: 2px solid var(--orb-accent);
    outline-offset: 1px;
  }
  button:disabled {
    opacity: 0.42;
    cursor: default;
  }

  .seg-btn {
    height: 28px;
    padding: 0 10px;
    background: transparent;
    color: var(--secondary);
    letter-spacing: -0.005em;
  }
  .seg-btn:hover:not(:disabled):not([aria-pressed="true"]) {
    color: var(--text);
  }
  .seg-btn[data-target-submode="guide"][aria-pressed="true"] {
    background: var(--seg-thumb-guide);
    border-color: var(--seg-thumb-guide-border);
    color: var(--seg-thumb-guide-text);
    box-shadow: var(--seg-thumb-shadow);
  }
  .seg-btn[data-target-submode="act"][aria-pressed="true"] {
    background: var(--seg-thumb-act);
    border-color: var(--seg-thumb-act-border);
    color: var(--seg-thumb-act-text);
    box-shadow: var(--seg-thumb-shadow);
  }

  /* True-circle 36x36px icon buttons */
  .btn-circle {
    width: 36px;
    height: 36px;
    padding: 0;
    border-radius: 9999px;
  }
  .btn-bg {
    background: var(--icon-bg);
    border-color: var(--icon-border);
    color: var(--secondary);
  }
  .btn-bg:hover:not(:disabled) {
    background: var(--icon-hover);
    color: var(--text);
  }
  .btn-bg svg {
    width: 15.5px;
    height: 15.5px;
  }

  .btn-stop {
    background: var(--stop-bg);
    border-color: rgba(255, 255, 255, 0.14);
    color: var(--stop-text);
    box-shadow: var(--stop-shadow);
  }
  .btn-stop:hover:not(:disabled) {
    background: var(--stop-hover);
  }
  .btn-stop svg {
    width: 13px;
    height: 13px;
  }

  @keyframes orb-breathe {
    0%, 100% { opacity: 0.48; }
    50% { opacity: 0.96; }
  }
  @keyframes orb-shimmer {
    0%, 100% { transform: translate(0, 0) scale(1); opacity: 0.82; }
    50% { transform: translate(-1.5px, 1px) scale(1.06); opacity: 1; }
  }

  @media (prefers-reduced-motion: reduce) {
    .orb-halo, .orb-core {
      animation: none !important;
    }
    .orb-halo {
      transform: none !important;
      opacity: 0.55;
    }
    .orb {
      transform: none !important;
      filter: none !important;
    }
    .whisper {
      transform: none !important;
      transition: none !important;
    }
    .orb, .orb-halo, .wf-bar, button {
      transition: none !important;
    }
    button:active:not(:disabled) {
      transform: none;
    }
  }
</style>
</head>
<body>
  <div class="shell">
    <div
      class="whisper"
      id="whisper-pill"
      role="status"
      aria-live="polite"
      aria-label="${escapeHtmlAttr(copy.whisperAria)}"
      aria-hidden="${initTranscript ? "false" : "true"}"
      data-visible="${initTranscript ? "true" : "false"}"
    >
      <span class="whisper-text" id="whisper-text">${escapeHtmlText(initTranscript)}</span>
    </div>
    <div class="capsule" id="capsule-root" role="region" aria-label="${escapeHtmlAttr(copy.regionAria)}">
      <div class="orb-wrap" aria-hidden="true">
        <span class="orb-halo"></span>
        <span class="orb" id="voice-orb"><span class="orb-core"></span></span>
      </div>
      <div class="status-meta" id="status-pill" aria-live="polite">
        <span class="status-text" id="status-label">${escapeHtmlText(initStatusText)}</span>
        <span class="status-sub" id="status-sub">${escapeHtmlText(initSubCaption)}</span>
      </div>
      <div
        class="waveform"
        id="voice-waveform"
        role="meter"
        aria-label="${escapeHtmlAttr(copy.voiceAria)}"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-valuenow="${Math.round(initVoiceLevel * 100)}"
        data-active="${initVoiceActive ? "true" : "false"}"
      >
        <span class="wf-bar" id="wf-0"></span>
        <span class="wf-bar" id="wf-1"></span>
        <span class="wf-bar" id="wf-2"></span>
        <span class="wf-bar" id="wf-3"></span>
        <span class="wf-bar" id="wf-4"></span>
      </div>
      <span class="divider" aria-hidden="true"></span>
      <div class="actions">
        <div class="mode-seg" id="btn-toggle-submode" role="group" aria-label="${escapeHtmlAttr(copy.modeGroupAria)}" data-submode="${initSubMode}">
          <button
            type="button"
            class="seg-btn"
            id="btn-mode-guide"
            data-action="toggle-submode"
            data-target-submode="guide"
            aria-pressed="${initSubMode === "guide" ? "true" : "false"}"
            title="${escapeHtmlAttr(copy.switchToGuideTitle)}"
            ${isInitStopped ? "disabled" : ""}
          >
            <span id="lbl-mode-guide">${escapeHtmlText(copy.modeGuide)}</span>
          </button>
          <button
            type="button"
            class="seg-btn"
            id="btn-mode-act"
            data-action="toggle-submode"
            data-target-submode="act"
            aria-pressed="${initSubMode === "act" ? "true" : "false"}"
            title="${escapeHtmlAttr(copy.switchToActTitle)}"
            ${isInitStopped ? "disabled" : ""}
          >
            <span id="lbl-mode-act">${escapeHtmlText(copy.modeAct)}</span>
          </button>
        </div>
        <button
          type="button"
          class="btn-circle btn-bg"
          id="btn-handoff-bg"
          data-action="handoff-bg"
          title="${escapeHtmlAttr(copy.handoffBgTitle)}"
          aria-label="${escapeHtmlAttr(copy.handoffBgTitle)}"
          ${isInitStopped ? "disabled" : ""}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="13.5" height="10.5" rx="2.5"/><path d="M7.5 19h10.5a3 3 0 0 0 3-3V8.5"/></svg>
        </button>
        <button
          type="button"
          class="btn-circle btn-stop"
          id="btn-emergency-stop"
          data-action="emergency-stop"
          title="${escapeHtmlAttr(copy.emergencyStopTitle)}"
          aria-label="${escapeHtmlAttr(copy.emergencyStopTitle)}"
        >
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5.5" y="5.5" width="13" height="13" rx="3.2"/></svg>
        </button>
      </div>
    </div>
  </div>
  <script nonce="${options.nonce}">
    (() => {
      const api = window.ramulusLiveCapsule;
      const COPY = ${safeCopyJson};
      const WEIGHTS = [0.46, 0.82, 1.0, 0.84, 0.5];
      const IDLE_ACTIVE = [5, 7, 9, 7, 5];

      const rootEl = document.getElementById("capsule-root");
      const whisperEl = document.getElementById("whisper-pill");
      const whisperTextEl = document.getElementById("whisper-text");
      const statusLabelEl = document.getElementById("status-label");
      const statusSubEl = document.getElementById("status-sub");
      const waveformEl = document.getElementById("voice-waveform");
      const bars = [0, 1, 2, 3, 4].map((i) => document.getElementById("wf-" + i));
      const modeGroupEl = document.getElementById("btn-toggle-submode");
      const modeGuideBtn = document.getElementById("btn-mode-guide");
      const modeGuideLabelEl = document.getElementById("lbl-mode-guide");
      const modeActBtn = document.getElementById("btn-mode-act");
      const modeActLabelEl = document.getElementById("lbl-mode-act");
      const handoffBtn = document.getElementById("btn-handoff-bg");
      const stopBtn = document.getElementById("btn-emergency-stop");

      let currentState = ${safeInitialStateJson};

      function resolveCopy(loc) {
        return COPY[loc] || COPY.en;
      }

      function resolveStatusLabel(status, label, c) {
        if (typeof label === "string" && label.trim()) {
          const clean = label.trim();
          if (!(status === "stopped" && /^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(clean))) {
            return clean;
          }
        }
        return status === "act"
          ? c.statusAct
          : status === "preempted"
            ? c.statusPreempted
            : status === "stopped"
              ? c.statusStopped
              : c.statusGuide;
      }

      function renderState(state) {
        if (!state || typeof state !== "object") return;
        currentState = state;
        const loc = COPY[state.locale] ? state.locale : "en";
        const c = resolveCopy(loc);
        const status = state.status || "guide";
        const subMode = state.subMode === "act" ? "act" : "guide";
        const level = typeof state.voiceLevel === "number" && Number.isFinite(state.voiceLevel)
          ? Math.max(0, Math.min(1, state.voiceLevel))
          : 0;
        const voiceActive = Boolean(state.voiceActive || level > 0.03);
        const transcript = typeof state.transcript === "string" ? state.transcript.trim() : "";
        const providerLabel = typeof state.providerLabel === "string" ? state.providerLabel.trim() : "";

        document.documentElement.lang = loc;
        document.title = c.title;
        document.documentElement.dataset.status = status;
        document.documentElement.dataset.submode = subMode;
        document.documentElement.dataset.voiceActive = voiceActive ? "true" : "false";
        document.documentElement.style.setProperty("--voice-level", (voiceActive ? Math.max(level, 0.14) : 0).toFixed(3));

        if (rootEl) rootEl.setAttribute("aria-label", c.regionAria);

        if (whisperEl) {
          const hasTranscript = transcript.length > 0;
          whisperEl.dataset.visible = hasTranscript ? "true" : "false";
          whisperEl.setAttribute("aria-hidden", hasTranscript ? "false" : "true");
          whisperEl.setAttribute("aria-label", c.whisperAria);
        }
        if (whisperTextEl && transcript.length > 0) {
          whisperTextEl.textContent = transcript;
        }

        if (statusLabelEl) {
          statusLabelEl.textContent = resolveStatusLabel(status, state.label, c);
        }
        if (statusSubEl) {
          statusSubEl.textContent = providerLabel || c.stopCaption;
        }

        if (waveformEl) {
          waveformEl.setAttribute("aria-label", c.voiceAria);
          waveformEl.setAttribute("aria-valuenow", String(Math.round(level * 100)));
          waveformEl.dataset.active = voiceActive ? "true" : "false";
        }

        for (let i = 0; i < bars.length; i += 1) {
          const bar = bars[i];
          if (!bar) continue;
          const scaled = voiceActive
            ? Math.max(IDLE_ACTIVE[i], 4 + Math.round(level * WEIGHTS[i] * 14))
            : 4;
          bar.style.height = Math.max(4, Math.min(18, scaled)) + "px";
        }

        const isStopped = status === "stopped";
        if (modeGroupEl) {
          modeGroupEl.setAttribute("aria-label", c.modeGroupAria);
          modeGroupEl.dataset.submode = subMode;
        }
        if (modeGuideBtn) {
          modeGuideBtn.setAttribute("aria-pressed", String(subMode === "guide"));
          modeGuideBtn.title = c.switchToGuideTitle;
          modeGuideBtn.disabled = isStopped;
        }
        if (modeGuideLabelEl) modeGuideLabelEl.textContent = c.modeGuide;

        if (modeActBtn) {
          modeActBtn.setAttribute("aria-pressed", String(subMode === "act"));
          modeActBtn.title = c.switchToActTitle;
          modeActBtn.disabled = isStopped;
        }
        if (modeActLabelEl) modeActLabelEl.textContent = c.modeAct;

        if (handoffBtn) {
          handoffBtn.title = c.handoffBgTitle;
          handoffBtn.setAttribute("aria-label", c.handoffBgTitle);
          handoffBtn.disabled = isStopped;
        }

        if (stopBtn) {
          stopBtn.title = c.emergencyStopTitle;
          stopBtn.setAttribute("aria-label", c.emergencyStopTitle);
        }
      }

      function applyPayload(payload) {
        if (!payload || typeof payload !== "object") return;
        if (typeof payload.dark === "boolean") {
          document.documentElement.dataset.appearance = payload.dark ? "dark" : "light";
        }
        if (payload.state) renderState(payload.state);
      }

      function dispatchSubMode(targetSubMode) {
        if (!api || currentState.status === "stopped") return;
        if (currentState.subMode === targetSubMode && currentState.status === targetSubMode) return;
        void api.dispatchAction({
          kind: "toggle-submode",
          targetSubMode,
          sessionId: currentState.sessionId ?? null,
        });
      }

      modeGuideBtn?.addEventListener("click", () => dispatchSubMode("guide"));
      modeActBtn?.addEventListener("click", () => dispatchSubMode("act"));

      handoffBtn?.addEventListener("click", () => {
        if (!api || currentState.status === "stopped") return;
        void api.dispatchAction({
          kind: "handoff-bg",
          sessionId: currentState.sessionId ?? null,
        });
      });

      stopBtn?.addEventListener("click", () => {
        if (!api) return;
        void api.dispatchAction({
          kind: "emergency-stop",
          sessionId: currentState.sessionId ?? null,
        });
      });

      api?.onState?.((payload) => applyPayload(payload));
      api?.onThemeChange?.((dark) => {
        document.documentElement.dataset.appearance = dark ? "dark" : "light";
      });
      renderState(currentState);
      void api?.getState?.().then((initial) => applyPayload(initial));
    })();
  </script>
</body>
</html>`;
}

export function createLiveCapsuleController(options: LiveCapsuleControllerOptions): LiveCapsuleController {
  const platform = options.platform ?? process.platform;
  const isMac = platform === "darwin";
  const WindowCtor = options.BrowserWindowCtor ?? BrowserWindow;

  let capsuleWin: BrowserWindow | null = null;
  let capsuleReady = false;
  let disposed = false;
  let state: LiveCapsuleState = defaultLiveCapsuleState(normalizeDesktopLocale(options.initialLocale));

  const isTrustedCapsuleSender = (e: { sender: unknown; senderFrame: unknown }): boolean => {
    if (disposed || options.isQuitting()) return false;
    if (!capsuleWin || capsuleWin.isDestroyed?.()) return false;
    const wc = capsuleWin.webContents;
    return e.sender === wc && e.senderFrame === wc.mainFrame;
  };

  const buildPayload = (): LiveCapsuleRenderPayload => ({
    state: { ...state },
    dark: Boolean(nativeTheme?.shouldUseDarkColors),
    platform,
  });

  const pushState = (): void => {
    if (!capsuleWin || capsuleWin.isDestroyed?.()) return;
    capsuleWin.webContents.send?.(LIVE_CAPSULE_INTERNAL_CHANNELS.statePush, buildPayload());
  };

  if (typeof ipcMain?.handle === "function") {
    ipcMain.handle(LIVE_CAPSULE_INTERNAL_CHANNELS.getState, (e) => {
      if (!isTrustedCapsuleSender(e)) {
        throw new Error("untrusted sender");
      }
      return buildPayload();
    });

    ipcMain.handle(LIVE_CAPSULE_INTERNAL_CHANNELS.action, (e, rawAction: unknown) => {
      if (!isTrustedCapsuleSender(e)) {
        throw new Error("untrusted sender");
      }
      const action = sanitizeLiveCapsuleAction(rawAction);
      if (!action) return false;
      options.onAction(action);
      return true;
    });
  }

  const onThemeUpdated = () => {
    if (!capsuleWin || capsuleWin.isDestroyed?.()) return;
    capsuleWin.webContents.send?.(LIVE_CAPSULE_INTERNAL_CHANNELS.themePush, Boolean(nativeTheme?.shouldUseDarkColors));
  };
  nativeTheme?.on?.("updated", onThemeUpdated);

  function resolveWorkArea(): Rectangle | null {
    try {
      if (state.displayId !== null) {
        const match = screen?.getAllDisplays?.().find((d) => d.id === state.displayId);
        if (match?.workArea) return match.workArea;
      }
      const point = screen?.getCursorScreenPoint?.();
      const display = point ? screen?.getDisplayNearestPoint?.(point) : screen?.getPrimaryDisplay?.();
      return display?.workArea ?? screen?.getAllDisplays?.()[0]?.workArea ?? null;
    } catch {
      return null;
    }
  }

  function positionWindow(win: BrowserWindow): void {
    try {
      const workArea = resolveWorkArea();
      if (!workArea || typeof win.setPosition !== "function") return;
      const { x, y } = computeLiveCapsulePosition({
        workArea,
        width: LIVE_CAPSULE_WIDTH,
        height: LIVE_CAPSULE_HEIGHT,
      });
      win.setPosition(x, y, false);
    } catch {
      // Ignore display positioning errors in headless or test environments.
    }
  }

  function ensureWindow(): BrowserWindow | null {
    if (disposed || options.isQuitting()) return null;
    if (capsuleWin && !capsuleWin.isDestroyed?.()) return capsuleWin;

    const dark = Boolean(nativeTheme?.shouldUseDarkColors);
    const win = new WindowCtor({
      width: LIVE_CAPSULE_WIDTH,
      height: LIVE_CAPSULE_HEIGHT,
      title: LIVE_CAPSULE_WINDOW_TITLE,
      focusable: false,
      alwaysOnTop: true,
      transparent: true,
      backgroundColor: "#00000000",
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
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
        partition: LIVE_CAPSULE_PARTITION,
        additionalArguments: [LIVE_CAPSULE_PRELOAD_ARG],
      },
    });

    capsuleWin = win;

    if (isMac) {
      // Keep `skipTransformProcessType: true` so macOS never hides the main Desktop app's Dock icon.
      win.setVisibleOnAllWorkspaces?.(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      win.setAlwaysOnTop?.(true, "status");
    } else {
      win.setAlwaysOnTop?.(true, "floating");
    }

    const nonce = randomBytes(16).toString("base64");
    const html = buildLiveCapsuleHtml({
      dark,
      nonce,
      locale: state.locale,
      initialState: state,
    });
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

    // Strict navigation, popup, and permission lockdown for the floating capsule.
    win.webContents.setWindowOpenHandler?.(() => ({ action: "deny" }));
    win.webContents.on?.("will-navigate", (e) => {
      if (e.url !== dataUrl) e.preventDefault();
    });
    win.webContents.on?.("will-frame-navigate", (e) => {
      if (!e.isMainFrame || e.url !== dataUrl) e.preventDefault();
    });
    win.webContents.on?.("will-redirect", (e) => {
      e.preventDefault();
    });
    win.webContents.session?.setPermissionRequestHandler?.((_wc, _permission, cb) => cb(false));
    win.webContents.session?.setPermissionCheckHandler?.(() => false);

    win.on?.("close", (e) => {
      if (!options.isQuitting() && !disposed) {
        e?.preventDefault?.();
        win.hide?.();
      }
    });
    win.on?.("closed", () => {
      if (capsuleWin === win) {
        capsuleWin = null;
        capsuleReady = false;
      }
    });

    capsuleReady = false;
    const markReady = () => {
      if (capsuleWin === win) {
        capsuleReady = true;
        pushState();
      }
    };
    win.once?.("ready-to-show", markReady);
    win.webContents.once?.("did-finish-load", markReady);

    void Promise.resolve(win.loadURL?.(dataUrl)).catch(() => {});
    return win;
  }

  function revealFocusless(win: BrowserWindow, reposition: boolean): void {
    if (disposed || options.isQuitting() || win.isDestroyed?.()) return;
    if (reposition) positionWindow(win);
    if (typeof win.showInactive === "function") {
      win.showInactive();
    } else {
      win.show?.();
    }
    pushState();
  }

  function applyPatch(rawPatch?: LiveCapsuleStatePatch): { displayChanged: boolean } {
    const patch = sanitizeLiveCapsuleStatePatch(rawPatch);
    const prevDisplayId = state.displayId;
    const nextStatus = patch.status ?? state.status;
    let nextSubMode = patch.subMode ?? state.subMode;
    if (patch.subMode === undefined && (patch.status === "guide" || patch.status === "act")) {
      nextSubMode = patch.status;
    }
    state = {
      sessionId: patch.sessionId !== undefined ? patch.sessionId : state.sessionId,
      status: nextStatus,
      subMode: nextSubMode,
      voiceLevel: patch.voiceLevel !== undefined ? patch.voiceLevel : state.voiceLevel,
      voiceActive: patch.voiceActive !== undefined ? patch.voiceActive : state.voiceActive,
      label: patch.label !== undefined ? patch.label : state.label,
      transcript: patch.transcript !== undefined ? patch.transcript : (state.transcript ?? null),
      providerLabel: patch.providerLabel !== undefined ? patch.providerLabel : (state.providerLabel ?? null),
      locale: patch.locale !== undefined ? patch.locale : state.locale,
      displayId: patch.displayId !== undefined ? patch.displayId : state.displayId,
    };
    return { displayChanged: prevDisplayId !== state.displayId };
  }

  function show(initialState?: LiveCapsuleStatePatch): LiveCapsuleState {
    if (disposed || options.isQuitting()) return { ...state };
    const { displayChanged } = applyPatch(initialState);
    const wasVisible = Boolean(capsuleWin && !capsuleWin.isDestroyed?.() && capsuleWin.isVisible?.());
    const win = ensureWindow();
    if (!win || win.isDestroyed?.()) return { ...state };
    const shouldReposition = !wasVisible || displayChanged;
    const isLoading = !capsuleReady && typeof win.webContents?.isLoading === "function" && win.webContents.isLoading();
    if (isLoading && typeof win.once === "function") {
      win.once("ready-to-show", () => {
        if (capsuleWin === win) revealFocusless(win, shouldReposition);
      });
    } else {
      revealFocusless(win, shouldReposition);
    }
    return { ...state };
  }

  function hide(): void {
    if (!capsuleWin || capsuleWin.isDestroyed?.()) return;
    capsuleWin.hide?.();
  }

  function updateState(patch: LiveCapsuleStatePatch): LiveCapsuleState {
    const { displayChanged } = applyPatch(patch);
    if (capsuleWin && !capsuleWin.isDestroyed?.()) {
      if (displayChanged && capsuleWin.isVisible?.()) {
        positionWindow(capsuleWin);
      }
      pushState();
    }
    return { ...state };
  }

  function markEmergencyStopped(reason?: string | null): LiveCapsuleState {
    return updateState({
      status: "stopped",
      voiceActive: false,
      voiceLevel: 0,
      ...(typeof reason === "string" && reason.trim() ? { label: reason.trim().slice(0, 80) } : {}),
    });
  }

  function setLocale(locale: Locale): void {
    const next = normalizeDesktopLocale(locale);
    if (next === state.locale) return;
    state = { ...state, locale: next };
    pushState();
  }

  function destroy(): void {
    const win = capsuleWin;
    capsuleWin = null;
    capsuleReady = false;
    if (win && !win.isDestroyed?.()) {
      try {
        win.destroy?.();
      } catch {
        // Ignore teardown errors during shutdown.
      }
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    nativeTheme?.removeListener?.("updated", onThemeUpdated);
    if (typeof ipcMain?.removeHandler === "function") {
      try {
        ipcMain.removeHandler(LIVE_CAPSULE_INTERNAL_CHANNELS.getState);
        ipcMain.removeHandler(LIVE_CAPSULE_INTERNAL_CHANNELS.action);
      } catch {
        // Ignore handler cleanup errors.
      }
    }
    destroy();
  }

  return {
    show,
    hide,
    updateState,
    markEmergencyStopped,
    setLocale,
    getState: () => ({ ...state }),
    isVisible: () => Boolean(capsuleWin && !capsuleWin.isDestroyed?.() && capsuleWin.isVisible?.()),
    destroy,
    dispose,
  };
}
