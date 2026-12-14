// Global shortcut & floating Quick Entry companion window.
// Uses an isolated ephemeral partition, strict nonce CSP, and sender-pinned IPC channels
// completely separate from the main Workbench window's `renderers` WeakSet.
import { randomBytes } from "node:crypto";
import type { Locale } from "@ramulus/i18n/runtime";
import type { DesktopQuickEntryPayload, DesktopScreenCaptureResult } from "@ramulus/workbench-ui";
import { BrowserWindow, globalShortcut, ipcMain, nativeTheme, screen } from "electron";
import { normalizeDesktopLocale, QUICK_ENTRY_COPY } from "./i18n.ts";
import { validateQuickEntryShortcut } from "./preferences.ts";

const QUICK_ENTRY_WIDTH = 620;
const QUICK_ENTRY_HEIGHT = 184;
const MAX_TEXT_LENGTH = 32_000;
const MAX_IMAGE_DATA_URL_BYTES = 24 * 1024 * 1024;

const QUICK_ENTRY_PRELOAD_ARG = "--ramulus-quick-entry";
const QUICK_ENTRY_CHANNELS = {
  submit: "ramulus:quick-entry-submit",
  close: "ramulus:quick-entry-close",
  snap: "ramulus:quick-entry-snap",
  theme: "ramulus:quick-entry-theme",
  locale: "ramulus:quick-entry-locale",
  show: "ramulus:quick-entry-show",
} as const;

interface ShortcutRegistrationResult {
  registered: boolean;
  error: string | null;
}

export interface QuickEntryControllerOptions {
  preloadPath: string;
  initialLocale?: Locale;
  isQuitting: () => boolean;
  captureScreen: () => Promise<DesktopScreenCaptureResult | null>;
  onSubmit: (payload: DesktopQuickEntryPayload) => void;
}

export interface QuickEntryController {
  registerShortcut(accelerator: string): ShortcutRegistrationResult;
  unregisterShortcut(): void;
  setLocale(locale: Locale): void;
  open(): void;
  hide(): void;
  toggle(): void;
  dispose(): void;
}

export function buildQuickEntryHtml(options: {
  dark: boolean;
  nonce: string;
  transparent: boolean;
  locale?: Locale;
}): string {
  const appearance = options.dark ? "dark" : "light";
  const initialLocale = normalizeDesktopLocale(options.locale);
  const initCopy = QUICK_ENTRY_COPY[initialLocale];
  const bodyPad = options.transparent ? "8px" : "0px";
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
<html lang="${initialLocale}" data-appearance="${appearance}">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<title>${initCopy.title}</title>
<style>
  :root {
    --radius-dialog: 28px;
    --radius-pill: 999px;
    --font-sans: -apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
    --surface: rgba(255, 255, 255, 0.94);
    --surface-sheen: linear-gradient(168deg, rgba(255, 255, 255, 0.42) 0%, transparent 48%, rgba(22, 35, 43, 0.025) 100%);
    --inset: #eceef2;
    --text: #18191d;
    --secondary: #5e626c;
    --border: rgba(24, 25, 29, 0.11);
    --rim: rgba(255, 255, 255, 0.88);
    --rim-bottom: rgba(22, 35, 43, 0.05);
    --edge: rgba(255, 255, 255, 0.56);
    --hover: rgba(24, 25, 29, 0.06);
    --accent: #2e3138;
    --accent-soft: rgba(46, 49, 56, 0.1);
    --button: #1b1d22;
    --button-text: #ffffff;
    --shadow: 0 2px 8px rgba(22, 35, 43, 0.08), 0 14px 30px -6px rgba(22, 35, 43, 0.18);
  }
  :root[data-appearance="dark"] {
    color-scheme: dark;
    --surface: rgba(24, 25, 30, 0.96);
    --surface-sheen: linear-gradient(168deg, rgba(255, 255, 255, 0.05) 0%, transparent 46%, rgba(0, 0, 0, 0.18) 100%);
    --inset: #101114;
    --text: #edeff4;
    --secondary: #9fa5b2;
    --border: rgba(255, 255, 255, 0.11);
    --rim: rgba(255, 255, 255, 0.14);
    --rim-bottom: rgba(255, 255, 255, 0.04);
    --edge: rgba(255, 255, 255, 0.06);
    --hover: rgba(237, 239, 244, 0.08);
    --accent: #d5dae5;
    --accent-soft: rgba(213, 218, 229, 0.14);
    --button: #e4e7ee;
    --button-text: #141519;
    --shadow: 0 2px 10px rgba(0, 0, 0, 0.36), 0 16px 34px -6px rgba(0, 0, 0, 0.6);
  }
  @media (prefers-reduced-transparency: reduce) {
    :root { --surface: #ffffff; --surface-sheen: none; --rim: transparent; --rim-bottom: transparent; --edge: transparent; }
    :root[data-appearance="dark"] { --surface: #18191e; --surface-sheen: none; }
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
    background: var(--surface-sheen), var(--surface);
    border-radius: var(--radius-dialog);
    border: 1px solid var(--border);
    box-shadow:
      inset 0 1px 0 var(--rim),
      inset 0 -1px 0 var(--rim-bottom),
      inset 0 0 0 1px var(--edge),
      var(--shadow);
    padding: 14px 16px 12px;
    -webkit-app-region: drag;
  }
  .input-row {
    flex: 1;
    display: flex;
    align-items: flex-start;
    gap: 10px;
    min-height: 0;
  }
  .brand-dot {
    width: 24px;
    height: 24px;
    margin-top: 3px;
    border-radius: 50%;
    background: var(--button);
    color: var(--button-text);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 13px;
    font-weight: 700;
    flex-shrink: 0;
  }
  textarea {
    flex: 1;
    width: 100%;
    height: 100%;
    border: none;
    outline: none;
    resize: none;
    background: transparent;
    color: var(--text);
    font-family: inherit;
    font-size: 15px;
    line-height: 1.5;
    padding: 2px 0;
    -webkit-app-region: no-drag;
    user-select: text;
  }
  textarea::placeholder {
    color: var(--secondary);
  }
  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--border);
    -webkit-app-region: drag;
  }
  .group {
    display: flex;
    align-items: center;
    gap: 6px;
    -webkit-app-region: no-drag;
  }
  .seg {
    display: inline-flex;
    align-items: center;
    padding: 3px;
    border-radius: var(--radius-pill);
    background: var(--inset);
    border: 1px solid var(--border);
  }
  .seg button {
    border: none;
    background: transparent;
    color: var(--secondary);
    font-family: inherit;
    font-size: 12.5px;
    font-weight: 500;
    padding: 5px 12px;
    border-radius: var(--radius-pill);
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease;
  }
  .seg button[aria-pressed="true"] {
    background: var(--surface);
    color: var(--text);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    border: 1px solid var(--border);
    background: transparent;
    color: var(--secondary);
    font-family: inherit;
    font-size: 12.5px;
    font-weight: 500;
    padding: 5px 12px;
    border-radius: var(--radius-pill);
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
  }
  .pill:hover {
    background: var(--hover);
    color: var(--text);
  }
  .pill[aria-pressed="true"] {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent);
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
  .hint {
    font-size: 12px;
    color: var(--secondary);
    margin-right: 4px;
  }
  .send {
    border: none;
    background: var(--button);
    color: var(--button-text);
    font-family: inherit;
    font-size: 13px;
    font-weight: 600;
    padding: 7px 16px;
    border-radius: var(--radius-pill);
    cursor: pointer;
    transition: opacity 120ms ease, transform 120ms ease;
  }
  .send:disabled {
    opacity: 0.42;
    cursor: default;
  }
  .send:not(:disabled):active {
    transform: scale(0.97);
  }
</style>
</head>
<body>
  <div class="frame">
    <div class="card">
      <div class="input-row">
        <div class="brand-dot" aria-hidden="true">
          <svg viewBox="0 0 100 100" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M 46.8 80 C 43.4 80, 41.2 77.6, 41.4 73.6 C 41.9 59, 45.6 43.2, 53.6 32.4 C 59.4 24.6, 67.2 20.8, 76.2 19.6 C 77.8 19.4, 78.7 20.4, 78.4 22 C 76.4 33.8, 70.6 44.4, 61.8 50.8 C 55.2 55.6, 51.6 60.4, 51.2 73.6 C 51 77.6, 49.4 80, 46.8 80 Z M 37 54.6 C 29.4 49.8, 24 40.4, 23.4 28.4 C 23.3 26.8, 24.4 25.8, 26 26.2 C 35.4 28.8, 41.2 35.8, 41.8 46.8 C 42 51.4, 39.8 56.2, 37 54.6 Z"/></svg>
        </div>
        <textarea id="prompt" rows="2" placeholder="${initCopy.placeholder}" autocomplete="off" autofocus></textarea>
      </div>
      <div class="toolbar">
        <div class="group">
          <div id="target-group" class="seg" role="group" aria-label="${initCopy.destinationAria}">
            <button type="button" id="target-new" aria-pressed="true">${initCopy.newChat}</button>
            <button type="button" id="target-companion" aria-pressed="false">${initCopy.companion}</button>
          </div>
          <button type="button" id="snap-btn" class="pill" aria-pressed="false" title="${initCopy.snapTitle}">
            <img id="snap-thumb" class="thumb" alt="" />
            <span id="snap-label">${initCopy.snap}</span>
          </button>
        </div>
        <div class="group">
          <span class="hint">Esc</span>
          <button type="button" id="send-btn" class="send" disabled>${initCopy.send}</button>
        </div>
      </div>
    </div>
  </div>
  <script nonce="${options.nonce}">
    (() => {
      const api = window.ramulusQuickEntry;
      const promptEl = document.getElementById("prompt");
      const targetGroupEl = document.getElementById("target-group");
      const targetNewBtn = document.getElementById("target-new");
      const targetCompanionBtn = document.getElementById("target-companion");
      const snapBtn = document.getElementById("snap-btn");
      const snapThumb = document.getElementById("snap-thumb");
      const snapLabel = document.getElementById("snap-label");
      const sendBtn = document.getElementById("send-btn");

      const COPY = ${JSON.stringify(QUICK_ENTRY_COPY)};
      let locale = ${JSON.stringify(initialLocale)};
      let target = "new";
      let imageDataUrl = null;
      let busy = false;

      function currentCopy() {
        return COPY[locale] || COPY.en;
      }

      function applyLocale() {
        const c = currentCopy();
        document.documentElement.lang = locale;
        document.title = c.title;
        if (targetGroupEl) targetGroupEl.setAttribute("aria-label", c.destinationAria);
        promptEl.placeholder = c.placeholder;
        targetNewBtn.textContent = c.newChat;
        targetCompanionBtn.textContent = c.companion;
        snapBtn.title = c.snapTitle;
        sendBtn.textContent = c.send;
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
        } else {
          snapThumb.removeAttribute("src");
          snapThumb.classList.remove("visible");
        }
        const canSend = !busy && (promptEl.value.trim().length > 0 || hasSnap);
        sendBtn.disabled = !canSend;
      }

      function resetForm() {
        promptEl.value = "";
        imageDataUrl = null;
        busy = false;
        syncState();
        promptEl.focus();
      }

      async function submit() {
        if (busy || !api) return;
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

      targetNewBtn.addEventListener("click", () => {
        target = "new";
        syncState();
        promptEl.focus();
      });

      targetCompanionBtn.addEventListener("click", () => {
        target = "companion";
        syncState();
        promptEl.focus();
      });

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

      sendBtn.addEventListener("click", () => {
        void submit();
      });

      promptEl.addEventListener("input", syncState);
      promptEl.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          void api?.close();
          return;
        }
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          void submit();
        }
      });

      window.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          void api?.close();
        }
      });

      api?.onThemeChange?.((dark) => {
        document.documentElement.dataset.appearance = dark ? "dark" : "light";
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

export function createQuickEntryController(options: QuickEntryControllerOptions): QuickEntryController {
  let quickEntryWin: BrowserWindow | null = null;
  let registeredAccelerator: string | null = null;
  let currentLocale: Locale = normalizeDesktopLocale(options.initialLocale);
  let capturing = false;
  let disposed = false;

  const isTrustedQuickEntrySender = (e: { sender: unknown; senderFrame: unknown }): boolean => {
    if (disposed || options.isQuitting()) return false;
    if (!quickEntryWin || quickEntryWin.isDestroyed?.()) return false;
    const wc = quickEntryWin.webContents;
    return e.sender === wc && e.senderFrame === wc.mainFrame;
  };

  if (typeof ipcMain?.handle === "function") {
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
  }

  const onThemeUpdated = () => {
    if (!quickEntryWin || quickEntryWin.isDestroyed?.()) return;
    quickEntryWin.webContents.send?.(QUICK_ENTRY_CHANNELS.theme, Boolean(nativeTheme?.shouldUseDarkColors));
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

    const isMac = process.platform === "darwin";
    const dark = Boolean(nativeTheme?.shouldUseDarkColors);
    const win = new BrowserWindow({
      width: QUICK_ENTRY_WIDTH,
      height: QUICK_ENTRY_HEIGHT,
      title: currentLocale === "zh-CN" ? "Ramulus 快捷入口" : "Ramulus Quick Entry",
      frame: false,
      transparent: isMac,
      backgroundColor: isMac ? "#00000000" : dark ? "#2b332d" : "#fcfcf9",
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: !isMac,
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
    if (isMac) {
      // Keep `skipTransformProcessType: true` so Electron never calls `DockHide()` and turns
      // the main Desktop app into a Dock-less `UIElement` accessory process.
      win.setVisibleOnAllWorkspaces?.(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      win.setAlwaysOnTop?.(true, "floating");
    }

    const nonce = randomBytes(16).toString("base64");
    const html = buildQuickEntryHtml({ dark, nonce, transparent: isMac, locale: currentLocale });
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

    // Strict navigation, popup, and permission lockdown for the companion surface.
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

    win.on?.("blur", () => {
      if (!capturing && !win.isDestroyed?.()) {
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
      }
    });

    quickEntryReady = false;
    const markReady = () => {
      if (quickEntryWin === win) quickEntryReady = true;
    };
    win.once?.("ready-to-show", markReady);
    win.webContents.once?.("did-finish-load", markReady);

    void Promise.resolve(win.loadURL?.(dataUrl)).catch(() => {});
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
      if (disposed || capturing || !quickEntryWin || quickEntryWin.isDestroyed?.()) return;
      if (typeof quickEntryWin.isVisible === "function" && quickEntryWin.isVisible()) return;
      try {
        quickEntryWin.destroy?.();
      } catch {
        // Ignore teardown errors.
      }
      quickEntryWin = null;
      quickEntryReady = false;
    }, IDLE_DESTROY_MS);
    idleDestroyTimer.unref?.();
  }

  function revealQuickEntry(win: BrowserWindow): void {
    if (disposed || win.isDestroyed?.()) return;
    positionWindow(win);
    win.show?.();
    win.focus?.();
    win.webContents.send?.(QUICK_ENTRY_CHANNELS.theme, Boolean(nativeTheme?.shouldUseDarkColors));
    win.webContents.send?.(QUICK_ENTRY_CHANNELS.locale, currentLocale);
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
    currentLocale = normalizeDesktopLocale(locale);
    if (quickEntryWin && !quickEntryWin.isDestroyed?.()) {
      quickEntryWin.webContents.send?.(QUICK_ENTRY_CHANNELS.locale, currentLocale);
    }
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
    const validated = validateQuickEntryShortcut(accelerator, currentLocale);
    if (!validated.ok) {
      return { registered: false, error: validated.error };
    }

    if (registeredAccelerator === validated.accelerator) {
      return { registered: true, error: null };
    }

    unregisterShortcut();

    const zh = currentLocale === "zh-CN";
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
      ipcMain.removeHandler(QUICK_ENTRY_CHANNELS.submit);
      ipcMain.removeHandler(QUICK_ENTRY_CHANNELS.close);
      ipcMain.removeHandler(QUICK_ENTRY_CHANNELS.snap);
    }
    if (quickEntryWin && !quickEntryWin.isDestroyed?.()) {
      try {
        quickEntryWin.destroy?.();
      } catch {
        // Ignore teardown errors.
      }
    }
    quickEntryWin = null;
  }

  return {
    registerShortcut,
    unregisterShortcut,
    setLocale,
    open,
    hide,
    toggle,
    dispose,
  };
}
