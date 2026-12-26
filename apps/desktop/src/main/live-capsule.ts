// Keep the native canvas transparent around the composer and its optional controls.
import { randomBytes } from "node:crypto";
import { isLocale, type Locale } from "@ramulus/i18n/locales";

import { BrowserWindow, ipcMain, nativeTheme, type Rectangle, screen } from "electron";
import type { ComputerEmergencyStopPayload } from "./computer-live-safety.ts";

import {
  type CapsuleMaterial,
  type CapsuleTheme,
  capsuleMaterial,
  FLOATING_PALETTES,
  FLOATING_SURFACE,
  FLOATING_SURFACE_MS,
} from "./floating-palettes.ts";
import { LIVE_CAPSULE_COPY, normalizeDesktopLocale } from "./i18n.ts";
import capsuleCss from "./live-capsule.css?raw";
import capsuleScript from "./live-capsule-renderer.js?raw";
import { liveTarget } from "./live-stop.ts";

export const LIVE_CAPSULE_WIDTH = 340;
export const LIVE_CAPSULE_HEIGHT = 62;
// Includes the space between the menu and the composer.
const CONTROLS_HEIGHT = 88;
// Reserve both lines only while a caption is present. Streaming across
// a line break must not resize a transparent native window.
const CAPTION_HEIGHT = 60;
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
  submitted: "computer:live-capsule-submitted",
} as const;

export type LiveCapsuleStatus = "guide" | "act" | "preempted" | "stopping" | "unconfirmed" | "stopped";
export type LiveCapsuleSubMode = "guide" | "act";

export type LiveCapsuleAction =
  | { kind: "submit"; sessionId: string; liveRunId: string; text: string; submissionId?: string }
  | { kind: "open-task"; sessionId: string; liveRunId: string }
  | { kind: "microphone"; sessionId: string; liveRunId: string }
  | { kind: "toggle-submode"; targetSubMode: LiveCapsuleSubMode; sessionId?: string | null }
  | { kind: "handoff-bg"; sessionId?: string | null }
  | { kind: "emergency-stop"; sessionId: string };

export interface LiveCapsuleState {
  sessionId: string | null;
  liveRunId?: string | null;
  canSubmit?: boolean;
  canSelectAgent?: boolean;
  canTalk?: boolean;
  micOpen?: boolean;
  status: LiveCapsuleStatus;
  subMode: LiveCapsuleSubMode;
  voiceLevel: number;
  voiceActive: boolean;
  label: string | null;
  transcript?: string | null;
  providerLabel?: string | null;
  progressLabel?: string | null;
  avoidBounds?: Rectangle | null;
  locale: Locale;
  displayId: number | null;
}

export type LiveCapsuleStatePatch = Partial<LiveCapsuleState>;

export interface LiveCapsuleSubmission {
  sessionId: string;
  liveRunId: string;
  submissionId: string;
  status: "accepted" | "rejected" | "unknown" | "discarded";
}
export { capsuleMaterial } from "./floating-palettes.ts";

export interface LiveCapsuleRenderPayload {
  controlsOpen: boolean;
  below: boolean;
  material: CapsuleMaterial;
  submission?: LiveCapsuleSubmission;
  state: LiveCapsuleState;
  editing?: boolean;
  dark: boolean;
  platform: NodeJS.Platform;
}

export interface LiveCapsuleControllerOptions {
  preloadPath: string;
  platform?: NodeJS.Platform;
  initialLocale?: Locale;
  isQuitting: () => boolean;
  onAction: (action: LiveCapsuleAction) => boolean | void;
  /** Optional BrowserWindow constructor override for unit tests. */
  BrowserWindowCtor?: typeof BrowserWindow;
}

export interface LiveCapsuleController {
  show(initialState?: LiveCapsuleStatePatch): LiveCapsuleState;
  focusInput(): boolean;
  setTheme(theme: CapsuleTheme): void;
  resolveSubmission(receipt: LiveCapsuleSubmission): void;
  hide(): void;
  updateState(patch: LiveCapsuleStatePatch): LiveCapsuleState;
  applyEmergencyStop(event: ComputerEmergencyStopPayload): void;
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
    progressLabel: null,
    avoidBounds: null,
    locale: normalizeDesktopLocale(locale),
    displayId: null,
  };
}

export function sanitizeLiveCapsuleStatePatch(raw: unknown): LiveCapsuleStatePatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const patch: LiveCapsuleStatePatch = {};
  if (rec.liveRunId === null) patch.liveRunId = null;
  else if (typeof rec.liveRunId === "string" && rec.liveRunId.length <= 128)
    patch.liveRunId = rec.liveRunId.trim() || null;
  for (const k of ["canSubmit", "canSelectAgent", "canTalk", "micOpen"] as const)
    if (typeof rec[k] === "boolean") patch[k] = rec[k];

  if (rec.sessionId === null) {
    patch.sessionId = null;
  } else if (typeof rec.sessionId === "string") {
    patch.sessionId = liveTarget(rec.sessionId)?.sessionId ?? null;
  }

  if (
    rec.status === "guide" ||
    rec.status === "act" ||
    rec.status === "preempted" ||
    rec.status === "stopping" ||
    rec.status === "unconfirmed" ||
    rec.status === "stopped"
  ) {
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
      .slice(-160)
      .replace(/^[\uDC00-\uDFFF]/u, "");
    patch.transcript = trimmed || null;
  }

  if (rec.avoidBounds === null) patch.avoidBounds = null;
  else if (typeof rec.avoidBounds === "object" && rec.avoidBounds) {
    const { x, y, width, height } = rec.avoidBounds as Rectangle;
    if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0)
      patch.avoidBounds = { x, y, width, height };
  }
  if (rec.progressLabel === null) patch.progressLabel = null;
  else if (typeof rec.progressLabel === "string")
    patch.progressLabel = rec.progressLabel.replace(/\s+/g, " ").trim().slice(0, 100) || null;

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
  const sessionId = liveTarget(rec.sessionId)?.sessionId;
  if (!sessionId) return null;

  if (rec.kind === "submit" || rec.kind === "microphone" || rec.kind === "open-task") {
    if (typeof rec.liveRunId !== "string" || !rec.liveRunId.trim() || rec.liveRunId.length > 128) return null;
    const liveRunId = rec.liveRunId.trim();
    if (rec.kind === "open-task") return { kind: "open-task", sessionId, liveRunId };
    if (rec.kind === "microphone") return { kind: "microphone", sessionId, liveRunId };
    if (typeof rec.text !== "string" || !rec.text.trim() || rec.text.length > 4000) return null;
    return { kind: "submit", sessionId, liveRunId, text: rec.text.trim() };
  }
  if (rec.kind === "toggle-submode") {
    if (rec.targetSubMode !== "guide" && rec.targetSubMode !== "act") return null;
    return {
      kind: "toggle-submode",
      targetSubMode: rec.targetSubMode,
      sessionId,
    };
  }
  if (rec.kind === "handoff-bg") {
    return {
      kind: "handoff-bg",
      sessionId,
    };
  }
  if (rec.kind === "emergency-stop") {
    return {
      kind: "emergency-stop",
      sessionId,
    };
  }
  return null;
}

export function computeLiveCapsulePosition(options: {
  workArea: Rectangle;
  avoidBounds?: Rectangle | null;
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

  const marginBottom = Math.max(0, options.marginBottom ?? 22);
  const minTop = Math.max(0, options.marginTop ?? 10);
  const minY = workArea.y + minTop;
  const desiredY = Math.round(workArea.y + workArea.height - height - marginBottom);
  const maxY = Math.max(minY, Math.round(workArea.y + workArea.height - height));
  const bottom = Math.max(minY, Math.min(maxY, desiredY));
  const y = options.marginBottom === undefined ? minY : bottom;
  const opposite = y === minY ? bottom : minY;

  const target = options.avoidBounds;
  if (!target) return { x, y };
  const left = workArea.x + marginX;
  const right = Math.max(left, maxX);
  const overlap = (a: number, b: number) =>
    Math.max(0, Math.min(a + width, target.x + target.width) - Math.max(a, target.x)) *
    Math.max(0, Math.min(b + height, target.y + target.height) - Math.max(b, target.y));
  // Prefer the requested anchor in a tie, including a full-screen target.
  const positions = [
    { x, y },
    { x: right, y },
    { x: left, y },
    { x, y: opposite },
    { x: right, y: opposite },
    { x: left, y: opposite },
  ];
  return positions.reduce((best, p) => (overlap(p.x, p.y) < overlap(best.x, best.y) ? p : best));
}

function resolveInitialStatusText(
  status: LiveCapsuleStatus,
  label: string | null | undefined,
  copy: (typeof LIVE_CAPSULE_COPY)[Locale],
): string {
  if (status === "stopping") return copy.statusStopping;
  if (status === "unconfirmed") return copy.statusUnconfirmed;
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
  material?: CapsuleMaterial;
  below?: boolean;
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
  const material = options.material ?? capsuleMaterial({}, options.dark, false);
  const initStatusText = resolveInitialStatusText(initStatus, initialSanitized.label, copy);
  const initTranscript = initialSanitized.transcript || initialSanitized.progressLabel || "";
  const stopped = initStatus === "stopping" || initStatus === "unconfirmed" || initStatus === "stopped";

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

  // The bootstrap data is inert and never interpolated into JavaScript.
  const bootstrap = JSON.stringify({
    copy: LIVE_CAPSULE_COPY,
    initial: { ...initialSanitized, subMode: initSubMode },
    material,
  }).replace(/</g, "\\u003c");
  const initialPrompt = initialSanitized.canSubmit ? copy.instruction : copy.chooseAgent;
  return `<!doctype html>
<html lang="${escapeHtmlAttr(initialLocale)}" data-appearance="${appearance}" data-below="${options.below ?? true}" data-theme="${escapeHtmlAttr(material.theme)}" data-status="${initStatus}" data-submode="${initSubMode}" data-stopped="${stopped}" style="--glass:${material.glass / 100}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<title>${escapeHtmlText(copy.title)}</title>
<style>${FLOATING_PALETTES}
${FLOATING_SURFACE}
${capsuleCss}</style>
</head>
<body>
  <div id="shell" role="region" aria-label="${escapeHtmlAttr(copy.regionAria)}">
    <div class="glass caption" id="caption" data-visible="${!!initTranscript}" role="status">
      <span id="caption-text">${escapeHtmlText(initTranscript)}</span>
    </div>
    <div id="controls" class="glass" role="group" aria-label="${escapeHtmlAttr(copy.modeGroupAria)}" hidden inert>
      <div class="dock-row">
        <button type="button" id="btn-task"><span id="target" class="ell"></span><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6 14 14 6M6 6h8v8"/></svg></button>
        <button type="button" id="dock-top" aria-label="${escapeHtmlAttr(copy.dockTop)}"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 3h14M5 11l5-5 5 5M10 6v11"/></svg></button>
        <button type="button" id="dock-bottom" aria-label="${escapeHtmlAttr(copy.dockBottom)}"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 17h14M5 9l5 5 5-5M10 14V3"/></svg></button>
      </div>
      <button type="button" id="btn-handoff-bg" data-action="handoff-bg" aria-label="${escapeHtmlAttr(copy.handoffBgTitle)}">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="13.5" height="10.5" rx="2.5"/><path d="M7.5 19h10.5a3 3 0 0 0 3-3V8.5"/></svg>
        <span class="ell" id="label-handoff">${escapeHtmlText(copy.handoffBg)}</span>
      </button>
    </div>
    <div class="glass capsule">
      <button id="summary" type="button" class="icon" aria-controls="controls" aria-expanded="false">
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 10L6.8 6.5Q8 5.4 9.2 6.5L13 10"/></svg>
      </button>
      <div class="composer">
        <button id="btn-write" type="button" aria-label="${escapeHtmlAttr(initialPrompt)}" aria-controls="field" aria-expanded="false">
          <span class="ell" id="prompt">${escapeHtmlText(initialPrompt)}</span>
        </button>
        <div class="editor">
          <input id="field" type="text" maxlength="4000" autocomplete="off" spellcheck="false" aria-label="${escapeHtmlAttr(copy.instruction)}" />
          <button type="button" class="icon" id="btn-send" aria-label="${escapeHtmlAttr(copy.send)}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4M5 11l7-7 7 7"/></svg>
          </button>
        </div>
      </div>
      <button type="button" class="icon" id="btn-mic" aria-pressed="${Boolean(initialSanitized.micOpen)}" aria-label="${escapeHtmlAttr(initialSanitized.micOpen ? copy.mute : copy.unmute)}">
        <svg viewBox="0 0 24 24">
          <g class="mic-off"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5M9 22h6"/></g>
        </svg>
        <span id="wave" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span>
      </button>
      <div id="receipt" role="status">
        <b class="ell" id="receipt-label">${escapeHtmlText(initStatusText)}</b>
        <span class="ell" id="receipt-detail">${escapeHtmlText(initialSanitized.label || copy.stopCaption)}</span>
      </div>
      <button type="button" class="icon stop" id="btn-emergency-stop" data-action="emergency-stop" aria-label="${escapeHtmlAttr(copy.emergencyStopTitle)}">
        <svg viewBox="0 0 20 20"><rect x="5" y="5" width="10" height="10" rx="2.6" fill="currentColor" stroke="none"/></svg>
      </button>
    </div>
  </div>
  <script type="application/json" id="boot">${bootstrap}</script>
  <script nonce="${escapeHtmlAttr(options.nonce)}">${capsuleScript}</script>
</body>
</html>`;
}

export function createLiveCapsuleController(options: LiveCapsuleControllerOptions): LiveCapsuleController {
  const platform = options.platform ?? process.platform;
  const isMac = platform === "darwin";
  const WindowCtor = options.BrowserWindowCtor ?? BrowserWindow;

  let capsuleWin: BrowserWindow | null = null;
  let capsuleReady = false;
  let wantsVisible = false;
  let stopEvent: ComputerEmergencyStopPayload | null = null;
  let theme: CapsuleTheme = {};
  let editing = false;
  let controlsOpen = false;
  let below = true;
  let shrinkTimer: ReturnType<typeof setTimeout> | undefined;
  let edge: "top" | "bottom" | null = null;
  let returnFocus: BrowserWindow | null = null;
  let pending:
    | (Omit<LiveCapsuleSubmission, "status"> & { settle: (status: LiveCapsuleSubmission["status"]) => void })
    | null = null;
  let submission: LiveCapsuleSubmission | undefined;
  let manualPosition = false;
  let placed: Rectangle | null = null;
  let disposed = false;
  let state: LiveCapsuleState = defaultLiveCapsuleState(normalizeDesktopLocale(options.initialLocale));
  let dismissTimer: ReturnType<typeof setTimeout> | undefined;

  function cancelDismiss() {
    clearTimeout(dismissTimer);
    dismissTimer = undefined;
  }

  const isTrustedCapsuleSender = (e: { sender: unknown; senderFrame: unknown }): boolean => {
    if (disposed || options.isQuitting()) return false;
    if (!capsuleWin || capsuleWin.isDestroyed?.()) return false;
    const wc = capsuleWin.webContents;
    return e.sender === wc && e.senderFrame === wc.mainFrame;
  };

  const material = () =>
    capsuleMaterial(theme, Boolean(nativeTheme?.shouldUseDarkColors), Boolean(nativeTheme?.prefersReducedTransparency));
  function setTheme({ theme: light, darkTheme, glass, darkGlass, customPalette }: CapsuleTheme) {
    const previous = material();
    theme = {
      ...(light !== undefined ? { theme: light } : {}),
      ...(darkTheme !== undefined ? { darkTheme } : {}),
      ...(glass !== undefined ? { glass } : {}),
      ...(darkGlass !== undefined ? { darkGlass } : {}),
      ...(customPalette ? { customPalette } : {}),
    };
    if (JSON.stringify(previous) !== JSON.stringify(material())) pushState();
  }

  const buildPayload = (): LiveCapsuleRenderPayload => ({
    controlsOpen,
    below,
    material: material(),
    ...(submission ? { submission } : {}),
    state: { ...state },
    editing,
    dark: Boolean(nativeTheme?.shouldUseDarkColors),
    platform,
  });

  const pushState = (): void => {
    if (!capsuleWin || capsuleWin.isDestroyed?.()) return;
    capsuleWin.webContents.send?.(LIVE_CAPSULE_INTERNAL_CHANNELS.statePush, buildPayload());
  };

  function finishEditing(restore = false) {
    if (!editing) return;
    editing = false;
    if (wantsVisible && capsuleWin && !capsuleWin.isDestroyed()) positionWindow(capsuleWin);
    const previous = returnFocus;
    returnFocus = null;
    if (capsuleWin && !capsuleWin.isDestroyed?.()) {
      const ownsFocus = capsuleWin.isFocused?.();
      if (ownsFocus) capsuleWin.blur?.();
      capsuleWin.setFocusable?.(false);
      // A user-initiated switch to another app wins over our return target.
      if (
        restore &&
        ownsFocus &&
        previous &&
        !previous.isDestroyed() &&
        previous.isVisible() &&
        !BrowserWindow.getFocusedWindow?.()
      )
        previous.focus();
    }
    pushState();
  }

  function submit(action: Extract<LiveCapsuleAction, { kind: "submit" }>) {
    // Bound the time waiting on a renderer that might be closing. Never
    // infer delivery from successful IPC, nor retry a possible Host write.
    const submissionId = randomBytes(16).toString("hex");
    submission = undefined;
    return new Promise<LiveCapsuleSubmission["status"]>((resolve) => {
      const settle = (status: LiveCapsuleSubmission["status"]) => {
        if (pending?.submissionId !== submissionId) return;
        clearTimeout(timeout);
        pending = null;
        submission = { submissionId, sessionId: action.sessionId, liveRunId: action.liveRunId, status };
        resolve(status);
      };
      const timeout = setTimeout(() => settle("unknown"), 15_000);
      pending = { submissionId, sessionId: action.sessionId, liveRunId: action.liveRunId, settle };
      try {
        if (options.onAction({ ...action, submissionId }) === false) settle("rejected");
      } catch {
        settle("unknown");
      }
    });
  }

  function resolveSubmission(receipt: LiveCapsuleSubmission) {
    const expected = pending ?? (submission?.status === "unknown" ? submission : null);
    if (
      !expected ||
      !receipt ||
      receipt.submissionId !== expected.submissionId ||
      receipt.liveRunId !== expected.liveRunId ||
      receipt.sessionId !== expected.sessionId ||
      !["accepted", "rejected", "unknown", "discarded"].includes(receipt.status)
    )
      return;
    if (pending) pending.settle(receipt.status);
    else if (submission && receipt.status !== "unknown") {
      // Late Workbench checks can resolve an earlier timeout. Only the
      // original submission can unlock this editor.
      submission = { ...submission, status: receipt.status };
      pushState();
    }
  }

  // The window owns the disclosure size. No arbitrary renderer-supplied bounds.
  function setControlsOpen(open: boolean) {
    if (controlsOpen === open) return;
    controlsOpen = open;
    if (!capsuleWin || capsuleWin.isDestroyed() || !wantsVisible) return;
    positionWindow(capsuleWin);
    pushState();
  }

  function focusInput() {
    const win = capsuleWin;
    if (
      !win ||
      win.isDestroyed?.() ||
      !win.isVisible?.() ||
      !state.canSubmit ||
      submission?.status === "unknown" ||
      !state.liveRunId ||
      (state.status !== "guide" && state.status !== "act")
    )
      return false;
    setControlsOpen(false);
    if (!editing) {
      const previous = BrowserWindow.getFocusedWindow?.();
      returnFocus = previous && previous !== win ? previous : null;
    }
    editing = true;
    positionWindow(win);
    win.setFocusable?.(true);
    win.focus?.();
    pushState();
    return true;
  }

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
      const rec = rawAction as {
        kind?: unknown;
        sessionId?: unknown;
        liveRunId?: unknown;
        open?: unknown;
        edge?: unknown;
      } | null;
      if (rec?.kind === "controls" || rec?.kind === "dock") {
        if (
          (rec.kind === "controls" && typeof rec.open !== "boolean") ||
          !state.sessionId ||
          rec.sessionId !== state.sessionId ||
          (rec.liveRunId ?? null) !== (state.liveRunId ?? null) ||
          !wantsVisible ||
          !capsuleWin?.isVisible?.() ||
          (state.status !== "guide" && state.status !== "act")
        )
          return false;
        if (rec.kind === "dock") {
          if (!controlsOpen || (rec.edge !== "top" && rec.edge !== "bottom")) return false;
          edge = rec.edge;
          manualPosition = false;
          setControlsOpen(false);
        } else {
          setControlsOpen(rec.open === true);
        }
        return true;
      }
      if (rec?.kind === "edit" || rec?.kind === "dismiss") {
        if (rec.sessionId !== state.sessionId || rec.liveRunId !== state.liveRunId) return false;
        if (rec.kind === "edit") return focusInput();
        setControlsOpen(false);
        finishEditing(true);
        return true;
      }
      const action = sanitizeLiveCapsuleAction(rawAction);
      if (!action) return false;
      if (
        !wantsVisible ||
        !capsuleWin?.isVisible?.() ||
        !state.sessionId ||
        action.sessionId !== state.sessionId ||
        (rec?.liveRunId ?? null) !== (state.liveRunId ?? null)
      )
        return false;
      if (state.status === "stopping" || state.status === "stopped") return false;
      if (action.kind !== "emergency-stop" && (state.status === "preempted" || state.status === "unconfirmed"))
        return false;
      if (action.kind === "microphone" || action.kind === "submit") {
        if (action.kind === "microphone" ? !state.canTalk : !editing || !state.canSubmit) return false;
      }
      if (
        action.kind === "open-task" &&
        !state.canSubmit &&
        state.canSelectAgent === false &&
        submission?.status !== "unknown"
      )
        return false;
      if (action.kind !== "emergency-stop") setControlsOpen(false);
      if (action.kind === "submit") return pending || submission?.status === "unknown" ? false : submit(action);
      finishEditing();
      return options.onAction(action) !== false;
    });
  }

  const onThemeUpdated = () => {
    if (!capsuleWin || capsuleWin.isDestroyed?.()) return;
    capsuleWin.webContents.send?.(LIVE_CAPSULE_INTERNAL_CHANNELS.themePush, Boolean(nativeTheme?.shouldUseDarkColors));
    pushState();
  };
  nativeTheme?.on?.("updated", onThemeUpdated);

  function resolveWorkArea(): Rectangle | null {
    try {
      if (state.displayId !== null) {
        const match = screen?.getAllDisplays?.().find((d) => d.id === state.displayId);
        if (match?.workArea) return match.workArea;
      }
      if (state.avoidBounds && screen?.getDisplayMatching) return screen.getDisplayMatching(state.avoidBounds).workArea;
      const point = screen?.getCursorScreenPoint?.();
      const display = point ? screen?.getDisplayNearestPoint?.(point) : screen?.getPrimaryDisplay?.();
      return display?.workArea ?? screen?.getAllDisplays?.()[0]?.workArea ?? null;
    } catch {
      return null;
    }
  }

  function windowHeight() {
    const active = state.status === "guide" || state.status === "act";
    const caption = active && (state.transcript || state.progressLabel);
    return LIVE_CAPSULE_HEIGHT + (controlsOpen ? CONTROLS_HEIGHT : 0) + (caption ? CAPTION_HEIGHT : 0);
  }

  function positionWindow(win: BrowserWindow, newTarget = false, settled = false): void {
    const workArea = resolveWorkArea();
    if (!workArea) return;
    const width = Math.min(LIVE_CAPSULE_WIDTH, Math.max(1, workArea.width - 24));
    let height = windowHeight();
    const current = win.getBounds?.();
    // Give withdrawing surfaces room to finish. Reopening mid-transition
    // reuses the existing canvas. Stops and target changes clear immediately.
    if (
      !settled &&
      !newTarget &&
      current &&
      current.height > height &&
      (state.status === "act" || state.status === "guide")
    ) {
      height = current.height;
      shrinkTimer ??= setTimeout(() => {
        shrinkTimer = undefined;
        if (capsuleWin === win && !win.isDestroyed() && wantsVisible) positionWindow(win, false, true);
      }, FLOATING_SURFACE_MS);
    } else {
      clearTimeout(shrinkTimer);
      shrinkTimer = undefined;
    }
    if (newTarget) manualPosition = false;
    else if (placed && current && (Math.abs(placed.x - current.x) > 1 || Math.abs(placed.y - current.y) > 1)) {
      manualPosition = true;
      edge = null;
    }
    const auto = computeLiveCapsulePosition({ workArea, width, height, avoidBounds: state.avoidBounds ?? null });
    // Keep the composer (especially its Stop button) pinned in screen space.
    // If dragged to the top edge, reveal tools below it instead.
    let x = auto.x;
    let y = auto.y;
    const extra = height - LIVE_CAPSULE_HEIGHT;
    if (edge) {
      const area = !newTarget && current ? (screen.getDisplayMatching?.(current)?.workArea ?? workArea) : workArea;
      below = edge === "top";
      x = Math.round(area.x + (area.width - width) / 2);
      y = below ? area.y + 10 : Math.max(area.y, area.y + area.height - height - 22);
    } else if (!newTarget && current && (manualPosition || (placed && current.height !== height))) {
      const area = screen.getDisplayMatching?.(current)?.workArea ?? workArea;
      const anchorY = current.y + (below ? 0 : current.height - LIVE_CAPSULE_HEIGHT);
      // Pick a stable direction from the bar itself. A growing transcript
      // must not flip the menu each time it wraps to another line.
      const offset = anchorY + LIVE_CAPSULE_HEIGHT / 2 - (area.y + area.height / 2);
      // Keep a narrow dead band around the centre to avoid chattering during a drag.
      if (Math.abs(offset) > 8) below = offset < 0;
      x = Math.max(area.x, Math.min(current.x, area.x + area.width - width));
      y = Math.max(area.y, Math.min(anchorY - (below ? 0 : extra), area.y + area.height - height));
    } else {
      below = y + height / 2 < workArea.y + workArea.height / 2;
    }
    placed = { x, y, width, height };
    if (current && (current.width !== width || current.height !== height)) win.setBounds(placed, false);
    else if (!current || current.x !== x || current.y !== y) win.setPosition(x, y, false);
  }

  const onDisplayChanged = () => {
    if (capsuleWin && !capsuleWin.isDestroyed() && wantsVisible) {
      positionWindow(capsuleWin);
      pushState();
    }
  };

  function ensureWindow(): BrowserWindow | null {
    if (disposed || options.isQuitting()) return null;
    if (capsuleWin && !capsuleWin.isDestroyed?.()) return capsuleWin;

    const dark = Boolean(nativeTheme?.shouldUseDarkColors);
    const win = new WindowCtor({
      width: LIVE_CAPSULE_WIDTH,
      height: windowHeight(),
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
      // A transparent macOS window adds its own shadow around the CSS
      // shadow, leaving a second outline beneath the rounded capsule.
      hasShadow: false,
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
    positionWindow(win, true);
    screen.on?.("display-metrics-changed", onDisplayChanged);
    screen.on?.("display-removed", onDisplayChanged);
    // A drag may end without a transcript or a resize. Ignore echoes of
    // our own moves and reflow around the composer on its actual display.
    const onMoved = () => {
      if (capsuleWin !== win || !wantsVisible || !placed || win.isDestroyed()) return;
      const bounds = win.getBounds();
      if (Math.abs(bounds.x - placed.x) <= 1 && Math.abs(bounds.y - placed.y) <= 1) return;
      const previousDirection = below;
      positionWindow(win);
      if (previousDirection !== below) pushState();
    };
    if (process.platform === "linux") win.on?.("move", onMoved);
    else win.on?.("moved", onMoved);
    win.on?.("blur", () => {
      if (capsuleWin !== win) return;
      setControlsOpen(false);
      finishEditing();
    });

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
      material: material(),
      below,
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
        hide();
      }
    });
    win.on?.("closed", () => {
      screen.removeListener?.("display-metrics-changed", onDisplayChanged);
      screen.removeListener?.("display-removed", onDisplayChanged);
      if (capsuleWin === win) {
        pending?.settle("unknown");
        editing = false;
        returnFocus = null;
        controlsOpen = false;
        capsuleWin = null;
        capsuleReady = false;
      }
    });

    capsuleReady = false;
    const markReady = () => {
      if (capsuleWin !== win || capsuleReady || win.isDestroyed()) return;
      capsuleReady = true;
      if (wantsVisible) revealFocusless(win);
    };
    win.once?.("ready-to-show", markReady);
    win.webContents.once?.("did-finish-load", markReady);

    void Promise.resolve(win.loadURL?.(dataUrl)).catch(() => {});
    return win;
  }

  function revealFocusless(win: BrowserWindow): void {
    if (disposed || options.isQuitting() || win.isDestroyed?.()) return;
    if (win.isVisible?.()) {
      pushState();
      return;
    }
    if (typeof win.showInactive === "function") {
      win.showInactive();
    } else {
      win.show?.();
    }
    pushState();
  }

  function applyPatch(rawPatch?: LiveCapsuleStatePatch): { displayChanged: boolean } {
    const patch = sanitizeLiveCapsuleStatePatch(rawPatch);
    const prev = state;
    const replaced =
      (patch.sessionId !== undefined && patch.sessionId !== state.sessionId) ||
      (patch.liveRunId !== undefined && patch.liveRunId !== state.liveRunId);
    const stopping = patch.status === "stopped" || patch.status === "stopping" || patch.status === "unconfirmed";
    if (replaced || stopping || patch.status === "preempted") controlsOpen = false;
    if (replaced || stopping) {
      pending?.settle("unknown");
      submission = undefined;
    }
    if (replaced || stopping || patch.status === "preempted" || patch.canSubmit === false) finishEditing();
    if (patch.sessionId !== undefined && patch.sessionId !== state.sessionId) {
      cancelDismiss();
      state = defaultLiveCapsuleState(state.locale);
    }
    const nextStatus = patch.status ?? state.status;
    // Desktop also receives the receipt if the Workbench can't render.
    // Pending and unconfirmed stops must stay visible for recovery.
    if (nextStatus !== "stopped") {
      cancelDismiss();
    } else if (wantsVisible && dismissTimer === undefined) {
      dismissTimer = setTimeout(hide, 1600);
    }
    let nextSubMode = patch.subMode ?? state.subMode;
    if (patch.subMode === undefined && (patch.status === "guide" || patch.status === "act")) {
      nextSubMode = patch.status;
    }
    state = {
      ...state,
      ...patch,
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
    return { displayChanged: prev.displayId !== state.displayId || prev.sessionId !== state.sessionId };
  }

  function show(initialState?: LiveCapsuleStatePatch): LiveCapsuleState {
    if (disposed || options.isQuitting()) return { ...state };
    wantsVisible = true;
    if (initialState?.sessionId !== state.sessionId) stopEvent = null;
    const { displayChanged } = applyPatch(initialState);
    const existing = capsuleWin;
    const win = ensureWindow();
    if (!win || win.isDestroyed?.()) return { ...state };
    if (win === existing) positionWindow(win, displayChanged);
    // Both native readiness events converge on one reveal. A second show
    // during startup updates the projection without queuing a second reveal.
    if (capsuleReady || !win.webContents.isLoading?.()) revealFocusless(win);
    return { ...state };
  }

  function hide(): void {
    pending?.settle("unknown");
    cancelDismiss();
    clearTimeout(shrinkTimer);
    shrinkTimer = undefined;
    wantsVisible = false;
    controlsOpen = false;
    stopEvent = null;
    if (!capsuleWin || capsuleWin.isDestroyed?.()) return;
    finishEditing();
    capsuleWin.hide?.();
  }

  function updateState(patch: LiveCapsuleStatePatch): LiveCapsuleState {
    if (stopEvent) {
      // Delayed renderer projections must not turn a pending stop into success
      // or make the stopped window interactive again.
      const resumed = stopEvent.delivery === "confirmed" && (patch.status === "guide" || patch.status === "act");
      if (resumed) stopEvent = null;
      else if (patch.status !== state.status || stopEvent.delivery === "pending") return { ...state };
    }
    const previous = state.avoidBounds;
    const previousHeight = windowHeight();
    const { displayChanged } = applyPatch(patch);
    const bounds = state.avoidBounds;
    const moved =
      previous?.x !== bounds?.x ||
      previous?.y !== bounds?.y ||
      previous?.width !== bounds?.width ||
      previous?.height !== bounds?.height;
    if (capsuleWin && !capsuleWin.isDestroyed?.()) {
      if ((displayChanged || moved || previousHeight !== windowHeight()) && wantsVisible) {
        positionWindow(capsuleWin, displayChanged);
      }
      pushState();
    }
    return { ...state };
  }

  function applyEmergencyStop(event: ComputerEmergencyStopPayload): void {
    const target = liveTarget(state.sessionId);
    if (!target || !wantsVisible) return;
    if (
      event.sessionId === "all"
        ? target.grantId !== null || event.source !== "global_shortcut"
        : event.sessionId !== target.sessionId
    )
      return;
    if (event.delivery === "pending") {
      if (stopEvent && event.triggeredAt <= stopEvent.triggeredAt) return;
    } else if (event.requestId !== stopEvent?.requestId || stopEvent.delivery !== "pending") return;
    stopEvent = event;
    applyPatch({
      status: event.delivery === "confirmed" ? "stopped" : event.delivery === "pending" ? "stopping" : "unconfirmed",
      canSubmit: false,
      canTalk: false,
      micOpen: false,
      voiceActive: false,
      voiceLevel: 0,
      transcript: null,
      providerLabel: null,
      progressLabel: null,
    });
    if (capsuleWin && !capsuleWin.isDestroyed?.() && placed?.height !== windowHeight()) positionWindow(capsuleWin);
    pushState();
  }

  function setLocale(locale: Locale): void {
    const next = normalizeDesktopLocale(locale);
    if (next === state.locale) return;
    state = { ...state, locale: next };
    pushState();
  }

  function destroy(): void {
    pending?.settle("unknown");
    returnFocus = null;
    editing = false;
    submission = undefined;
    cancelDismiss();
    clearTimeout(shrinkTimer);
    shrinkTimer = undefined;
    wantsVisible = false;
    controlsOpen = false;
    stopEvent = null;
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
    setTheme,
    resolveSubmission,
    focusInput,
    hide,
    updateState,
    applyEmergencyStop,
    setLocale,
    getState: () => ({ ...state }),
    isVisible: () => Boolean(capsuleWin && !capsuleWin.isDestroyed?.() && capsuleWin.isVisible?.()),
    destroy,
    dispose,
  };
}
