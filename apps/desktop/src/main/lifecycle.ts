// Electron renderer lifecycle: load retries, crash recovery, preload errors, and dev console forwarding.
import type { BrowserWindow, Event, RenderProcessGoneDetails, WebContentsConsoleMessageEventParams } from "electron";

interface LifecycleLogger {
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface RendererLifecycleOptions {
  reveal?: () => void;
  devUrl: URL | null;
  rendererFile: string;
  isQuitting: () => boolean;
  log?: LifecycleLogger;
  retryDelaysMs?: readonly number[];
  maxCrashReloads?: number;
  crashWindowMs?: number;
  crashReloadDelayMs?: number;
  revealFallbackMs?: number;
}

export interface RendererLifecycleHandle {
  load(): void;
  dispose(): void;
}

const ERR_ABORTED = -3;
const DEFAULT_RETRY_DELAYS_MS = [250, 500, 1000, 1500, 2000] as const;
const DEFAULT_MAX_CRASH_RELOADS = 2;
const DEFAULT_CRASH_WINDOW_MS = 30_000;
const DEFAULT_CRASH_RELOAD_DELAY_MS = 200;
const DEFAULT_REVEAL_FALLBACK_MS = 4_000;

function isAbortedLoadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; errno?: unknown };
  return candidate.code === "ERR_ABORTED" || candidate.errno === ERR_ABORTED;
}

function isDevCspWarning(message: string): boolean {
  return message.includes("Electron Security Warning (Insecure Content-Security-Policy)");
}

function formatLocation(sourceId: string, lineNumber: number): string {
  if (!sourceId) return "";
  return lineNumber > 0 ? ` (${sourceId}:${lineNumber})` : ` (${sourceId})`;
}

export function attachRendererLifecycle(
  win: Pick<BrowserWindow, "webContents" | "isDestroyed" | "once" | "show" | "loadURL" | "loadFile">,
  options: RendererLifecycleOptions,
): RendererLifecycleHandle {
  const {
    devUrl,
    rendererFile,
    isQuitting,
    log = console,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    maxCrashReloads = DEFAULT_MAX_CRASH_RELOADS,
    crashWindowMs = DEFAULT_CRASH_WINDOW_MS,
    crashReloadDelayMs = DEFAULT_CRASH_RELOAD_DELAY_MS,
    revealFallbackMs = DEFAULT_REVEAL_FALLBACK_MS,
  } = options;

  let disposed = false;
  let shown = false;
  let loadRetries = 0;
  let loadAttempt: { failed: boolean } | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let crashTimer: ReturnType<typeof setTimeout> | undefined;
  let revealTimer: ReturnType<typeof setTimeout> | undefined;
  const crashTimestamps: number[] = [];

  function active(): boolean {
    return !disposed && !isQuitting() && !win.isDestroyed();
  }

  function clearTimers(): void {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    if (crashTimer !== undefined) {
      clearTimeout(crashTimer);
      crashTimer = undefined;
    }
    if (revealTimer !== undefined) {
      clearTimeout(revealTimer);
      revealTimer = undefined;
    }
  }

  function showWindow(): void {
    if (shown || !active()) return;
    shown = true;
    if (revealTimer !== undefined) {
      clearTimeout(revealTimer);
      revealTimer = undefined;
    }
    if (options.reveal) options.reveal();
    else if (typeof win.show === "function") win.show();
  }

  function load(): void {
    if (!active()) return;
    const attempt = { failed: false };
    loadAttempt = attempt;
    const pending = devUrl ? win.loadURL(devUrl.href) : win.loadFile(rendererFile);
    void Promise.resolve(pending)
      .catch((error: unknown) => {
        // Electron can report the same navigation through did-fail-load and this promise.
        if (!active() || attempt.failed || isAbortedLoadError(error)) return;
        log.error("[desktop:renderer] Load promise rejected:", error);
      })
      .finally(() => {
        if (loadAttempt === attempt) loadAttempt = undefined;
      });
  }

  function dispose(): void {
    disposed = true;
    clearTimers();
  }

  win.once("ready-to-show", showWindow);
  win.once("closed", dispose);

  if (revealFallbackMs > 0) {
    revealTimer = setTimeout(() => {
      revealTimer = undefined;
      showWindow();
    }, revealFallbackMs);
    revealTimer.unref?.();
  }

  win.webContents.on("did-navigate", (_event: Event, _url: string, httpResponseCode: number) => {
    // Chromium can finish loading its own error page after a failed dev navigation.
    if (httpResponseCode <= 0) return;
    loadRetries = 0;
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  });

  win.webContents.on(
    "did-fail-load",
    (_event: Event, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => {
      if (!active() || !isMainFrame || errorCode === ERR_ABORTED) return;
      if (loadAttempt) loadAttempt.failed = true;
      const location = validatedURL || (devUrl ? devUrl.href : rendererFile);
      const reason = `${errorCode}: ${errorDescription}`;
      if (devUrl && loadRetries < retryDelaysMs.length) {
        if (loadRetries === 0) log.warn(`[desktop:renderer] Waiting for the dev server at ${location} (${reason}).`);
        const delayMs = retryDelaysMs[loadRetries++] ?? 1000;
        if (retryTimer !== undefined) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          load();
        }, delayMs);
        retryTimer.unref?.();
        return;
      }
      const retries = loadRetries ? ` after ${loadRetries} retries` : "";
      log.error(`[desktop:renderer] Failed to load ${location}${retries} (${reason}).`);
      showWindow();
    },
  );

  win.webContents.on("preload-error", (_event: Event, preloadPath: string, error: Error) => {
    if (!active()) return;
    log.error(`[desktop:preload] Failed to execute ${preloadPath}:`, error);
    showWindow();
  });

  win.webContents.on("render-process-gone", (_event: Event, details: RenderProcessGoneDetails) => {
    if (!active() || details.reason === "clean-exit") return;
    log.error(
      `[desktop:renderer] Process exited unexpectedly (reason=${details.reason}, exitCode=${details.exitCode})`,
    );
    const now = Date.now();
    while (crashTimestamps.length > 0 && now - (crashTimestamps[0] ?? 0) > crashWindowMs) {
      crashTimestamps.shift();
    }
    if (crashTimestamps.length >= maxCrashReloads) {
      log.error("[desktop:renderer] Automatic reload paused after repeated crashes.");
      showWindow();
      return;
    }
    crashTimestamps.push(now);
    if (crashTimer !== undefined) clearTimeout(crashTimer);
    crashTimer = setTimeout(() => {
      crashTimer = undefined;
      load();
    }, crashReloadDelayMs);
    crashTimer.unref?.();
  });

  if (devUrl) {
    win.webContents.on("console-message", (details: Event<WebContentsConsoleMessageEventParams>) => {
      if (!active()) return;
      const level = details.level;
      const message = details.message;
      if (typeof message !== "string" || !message) return;
      if (level === "warning" && isDevCspWarning(message)) return;
      const loc = formatLocation(details.sourceId ?? "", details.lineNumber ?? 0);
      if (level === "error") {
        log.error(`[desktop:renderer:error] ${message}${loc}`);
      } else if (level === "warning") {
        log.warn(`[desktop:renderer:warn] ${message}${loc}`);
      }
    });
  }

  return { load, dispose };
}
