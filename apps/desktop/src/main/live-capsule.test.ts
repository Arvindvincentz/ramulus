import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RamulusDesktopBridge, RamulusLiveCapsuleBridge } from "../preload/index.ts";
import {
  COMPUTER_LIVE_SAFETY_CHANNELS,
  createComputerLiveSafetyController,
  DEFAULT_COMPUTER_EMERGENCY_SHORTCUT,
  DESKTOP_GLOBAL_EMERGENCY_STOP_REASON,
} from "./computer-live-safety.ts";
import {
  buildLiveCapsuleHtml,
  computeLiveCapsulePosition,
  createLiveCapsuleController,
  LIVE_CAPSULE_HEIGHT,
  LIVE_CAPSULE_INTERNAL_CHANNELS,
  LIVE_CAPSULE_PARTITION,
  LIVE_CAPSULE_PRELOAD_ARG,
  LIVE_CAPSULE_RENDERER_CHANNELS,
  LIVE_CAPSULE_WIDTH,
  sanitizeLiveCapsuleAction,
  sanitizeLiveCapsuleStatePatch,
} from "./live-capsule.ts";

interface MockBrowserWindowInstance {
  options: Electron.BrowserWindowConstructorOptions;
  webContents: {
    mainFrame: { url: string };
    on: ReturnType<typeof vi.fn>;
    once: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
    isLoading: ReturnType<typeof vi.fn>;
    setWindowOpenHandler: ReturnType<typeof vi.fn>;
    session: {
      setPermissionRequestHandler: ReturnType<typeof vi.fn>;
      setPermissionCheckHandler: ReturnType<typeof vi.fn>;
    };
  };
  isDestroyed: ReturnType<typeof vi.fn>;
  isVisible: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  once: ReturnType<typeof vi.fn>;
  show: ReturnType<typeof vi.fn>;
  showInactive: ReturnType<typeof vi.fn>;
  hide: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  loadURL: ReturnType<typeof vi.fn>;
  setPosition: ReturnType<typeof vi.fn>;
  setVisibleOnAllWorkspaces: ReturnType<typeof vi.fn>;
  setAlwaysOnTop: ReturnType<typeof vi.fn>;
  _listeners: Map<string, ((...args: unknown[]) => void)[]>;
  _wcListeners: Map<string, ((...args: unknown[]) => void)[]>;
}

const mocks = vi.hoisted(() => {
  const ipcHandlers = new Map<string, (e: { sender: unknown; senderFrame: unknown }, ...args: unknown[]) => unknown>();
  const ipcRendererListeners = new Map<string, ((event: unknown, ...args: unknown[]) => void)[]>();
  const themeListeners = new Set<() => void>();
  const windows: MockBrowserWindowInstance[] = [];

  const nativeTheme = {
    shouldUseDarkColors: false,
    on: vi.fn((ev: string, fn: () => void) => {
      if (ev === "updated") themeListeners.add(fn);
    }),
    removeListener: vi.fn((ev: string, fn: () => void) => {
      if (ev === "updated") themeListeners.delete(fn);
    }),
  };

  const screen = {
    getCursorScreenPoint: vi.fn(() => ({ x: 400, y: 200 })),
    getDisplayNearestPoint: vi.fn(() => ({ id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } })),
    getPrimaryDisplay: vi.fn(() => ({ id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } })),
    getAllDisplays: vi.fn(() => [
      { id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } },
      { id: 2, workArea: { x: 1440, y: 0, width: 1920, height: 1080 } },
    ]),
  };

  const globalShortcut = {
    register: vi.fn<(acc: string, cb: () => void) => boolean>(() => true),
    unregister: vi.fn<(acc: string) => void>(),
  };

  const ipcRenderer = {
    invoke: vi.fn(async () => undefined),
    on: vi.fn((channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      const list = ipcRendererListeners.get(channel) ?? [];
      list.push(listener);
      ipcRendererListeners.set(channel, list);
    }),
    removeListener: vi.fn((channel: string, listener: (event: unknown, ...args: unknown[]) => void) => {
      const list = ipcRendererListeners.get(channel);
      if (!list) return;
      const idx = list.indexOf(listener);
      if (idx >= 0) list.splice(idx, 1);
    }),
  };

  const exposeInMainWorld = vi.fn();

  function createWindowMock(opts: Electron.BrowserWindowConstructorOptions): MockBrowserWindowInstance {
    let destroyed = false;
    let visible = false;
    const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    const wcListeners = new Map<string, ((...args: unknown[]) => void)[]>();
    const mainFrame = { url: "data:text/html;charset=utf-8,capsule" };

    const win: MockBrowserWindowInstance = {
      options: opts,
      _listeners: listeners,
      _wcListeners: wcListeners,
      webContents: {
        mainFrame,
        on: vi.fn((ev: string, fn: (...args: unknown[]) => void) => {
          const list = wcListeners.get(ev) ?? [];
          list.push(fn);
          wcListeners.set(ev, list);
        }),
        once: vi.fn((ev: string, fn: (...args: unknown[]) => void) => {
          const list = wcListeners.get(ev) ?? [];
          list.push(fn);
          wcListeners.set(ev, list);
        }),
        send: vi.fn(),
        isLoading: vi.fn(() => false),
        setWindowOpenHandler: vi.fn(),
        session: {
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
        },
      },
      isDestroyed: vi.fn(() => destroyed),
      isVisible: vi.fn(() => visible && !destroyed),
      on: vi.fn((ev: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      }),
      once: vi.fn((ev: string, fn: (...args: unknown[]) => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      }),
      show: vi.fn(() => {
        visible = true;
      }),
      showInactive: vi.fn(() => {
        visible = true;
      }),
      hide: vi.fn(() => {
        visible = false;
      }),
      focus: vi.fn(),
      destroy: vi.fn(() => {
        visible = false;
        destroyed = true;
        for (const cb of listeners.get("closed") ?? []) cb();
      }),
      loadURL: vi.fn((url: string) => {
        mainFrame.url = url;
        return Promise.resolve();
      }),
      setPosition: vi.fn(),
      setVisibleOnAllWorkspaces: vi.fn(),
      setAlwaysOnTop: vi.fn(),
    };
    windows.push(win);
    return win;
  }

  return {
    ipcHandlers,
    ipcRendererListeners,
    themeListeners,
    windows,
    nativeTheme,
    screen,
    globalShortcut,
    ipcRenderer,
    exposeInMainWorld,
    createWindowMock,
  };
});

vi.mock("electron", () => ({
  BrowserWindow: class {
    constructor(opts: Electron.BrowserWindowConstructorOptions) {
      Object.assign(this, mocks.createWindowMock(opts));
    }
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: Parameters<typeof mocks.ipcHandlers.set>[1]) => {
      mocks.ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      mocks.ipcHandlers.delete(channel);
    }),
  },
  ipcRenderer: mocks.ipcRenderer,
  contextBridge: { exposeInMainWorld: mocks.exposeInMainWorld },
  webFrame: { setZoomFactor: vi.fn() },
  nativeTheme: mocks.nativeTheme,
  screen: mocks.screen,
  globalShortcut: mocks.globalShortcut,
}));

describe("Desktop Focusless Live Capsule (#T13) & Global Emergency Stop (#T5)", () => {
  beforeEach(() => {
    mocks.ipcHandlers.clear();
    mocks.ipcRendererListeners.clear();
    mocks.themeListeners.clear();
    mocks.windows.length = 0;
    mocks.nativeTheme.shouldUseDarkColors = false;
    mocks.nativeTheme.on.mockClear();
    mocks.nativeTheme.removeListener.mockClear();
    mocks.globalShortcut.register.mockReset();
    mocks.globalShortcut.register.mockReturnValue(true);
    mocks.globalShortcut.unregister.mockReset();
    mocks.ipcRenderer.invoke.mockReset();
    mocks.ipcRenderer.on.mockClear();
    mocks.ipcRenderer.removeListener.mockClear();
    mocks.exposeInMainWorld.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("LiveCapsuleController window configuration, positioning, and lifecycle", () => {
    it("creates a focusless, always-on-top, transparent pill BrowserWindow on macOS without ever stealing focus", () => {
      const onAction = vi.fn();
      const ctrl = createLiveCapsuleController({
        preloadPath: "/app/out/preload/index.cjs",
        platform: "darwin",
        initialLocale: "en",
        isQuitting: () => false,
        onAction,
      });

      // Lazy window creation: no BrowserWindow allocated until show() is called.
      expect(mocks.windows).toHaveLength(0);
      expect(ctrl.isVisible()).toBe(false);

      const state = ctrl.show({ sessionId: "cs-live-1", status: "guide", voiceLevel: 0.35, voiceActive: true });
      expect(state).toMatchObject({
        sessionId: "cs-live-1",
        status: "guide",
        subMode: "guide",
        voiceLevel: 0.35,
        voiceActive: true,
        locale: "en",
      });
      expect(mocks.windows).toHaveLength(1);

      const win = mocks.windows[0]!;
      expect(win.options).toMatchObject({
        width: LIVE_CAPSULE_WIDTH,
        height: LIVE_CAPSULE_HEIGHT,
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
        webPreferences: expect.objectContaining({
          preload: "/app/out/preload/index.cjs",
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          webviewTag: false,
          spellcheck: false,
          partition: LIVE_CAPSULE_PARTITION,
          additionalArguments: [LIVE_CAPSULE_PRELOAD_ARG],
        }),
      });

      // macOS fullscreen workspace visibility without turning Desktop into a Dock-less UIElement.
      expect(win.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
      expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, "status");

      // Reveals via showInactive() and NEVER calls focus().
      expect(win.showInactive).toHaveBeenCalledTimes(1);
      expect(win.focus).not.toHaveBeenCalled();
      expect(ctrl.isVisible()).toBe(true);

      expect(LIVE_CAPSULE_WIDTH).toBe(468);
      expect(LIVE_CAPSULE_HEIGHT).toBe(112);

      // Bottom-center placement on primary display workArea (1440x875 starting at y=25, marginBottom=22).
      expect(win.setPosition).toHaveBeenCalledWith(
        Math.round((1440 - LIVE_CAPSULE_WIDTH) / 2),
        25 + 875 - LIVE_CAPSULE_HEIGHT - 22,
        false,
      );

      // Strict popup, navigation, and permission lockdown.
      const popupPolicy = win.webContents.setWindowOpenHandler.mock.calls[0]?.[0] as
        | (() => { action: string })
        | undefined;
      expect(popupPolicy?.()).toEqual({ action: "deny" });
      const navPrevent = vi.fn();
      for (const cb of win._wcListeners.get("will-navigate") ?? []) {
        cb({ url: "https://evil.invalid", preventDefault: navPrevent });
      }
      expect(navPrevent).toHaveBeenCalledTimes(1);
      const redirPrevent = vi.fn();
      for (const cb of win._wcListeners.get("will-redirect") ?? []) {
        cb({ url: win.webContents.mainFrame.url, preventDefault: redirPrevent });
      }
      expect(redirPrevent).toHaveBeenCalledTimes(1);
      const permReq = win.webContents.session.setPermissionRequestHandler.mock.calls[0]?.[0] as
        | ((wc: unknown, perm: string, cb: (allowed: boolean) => void) => void)
        | undefined;
      let permAllowed: boolean | undefined;
      permReq?.(win.webContents, "media", (ok) => {
        permAllowed = ok;
      });
      expect(permAllowed).toBe(false);

      ctrl.dispose();
    });

    it("uses floating always-on-top without macOS workspace API on Windows/Linux", () => {
      const ctrl = createLiveCapsuleController({
        preloadPath: "/app/out/preload/index.cjs",
        platform: "win32",
        isQuitting: () => false,
        onAction: vi.fn(),
      });
      ctrl.show();
      const win = mocks.windows[0]!;
      expect(win.setVisibleOnAllWorkspaces).not.toHaveBeenCalled();
      expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, "floating");
      expect(win.options.focusable).toBe(false);
      ctrl.dispose();
    });

    it("computes clamped bottom-center coordinates across primary, secondary, narrow, and short displays (with marginTop compatibility)", () => {
      // Primary display workArea (1440x875 starting at y=25), default bottom-center marginBottom=22.
      expect(
        computeLiveCapsulePosition({
          workArea: { x: 0, y: 25, width: 1440, height: 875 },
          width: LIVE_CAPSULE_WIDTH,
          height: LIVE_CAPSULE_HEIGHT,
        }),
      ).toEqual({ x: 486, y: 766 });

      // Secondary display workArea (1920x1080 starting at x=1440, y=0).
      expect(
        computeLiveCapsulePosition({
          workArea: { x: 1440, y: 0, width: 1920, height: 1080 },
          width: LIVE_CAPSULE_WIDTH,
          height: LIVE_CAPSULE_HEIGHT,
        }),
      ).toEqual({ x: 2166, y: 946 });

      // Narrow display clamps cleanly to left margin while staying bottom-anchored.
      expect(
        computeLiveCapsulePosition({
          workArea: { x: 0, y: 0, width: 420, height: 400 },
          width: LIVE_CAPSULE_WIDTH,
          height: LIVE_CAPSULE_HEIGHT,
        }),
      ).toEqual({ x: 12, y: 266 });

      // Ultra-short display clamps top cleanly below menu bar instead of clipping negative.
      expect(
        computeLiveCapsulePosition({
          workArea: { x: 0, y: 25, width: 1024, height: 100 },
          width: LIVE_CAPSULE_WIDTH,
          height: LIVE_CAPSULE_HEIGHT,
        }),
      ).toEqual({ x: 278, y: 35 });

      // Explicit marginBottom override.
      expect(
        computeLiveCapsulePosition({
          workArea: { x: 0, y: 25, width: 1440, height: 875 },
          marginBottom: 30,
        }),
      ).toEqual({ x: 486, y: 758 });

      // Legacy marginTop-only parameter remains compatible when passed explicitly.
      expect(
        computeLiveCapsulePosition({
          workArea: { x: 0, y: 25, width: 1440, height: 875 },
          width: LIVE_CAPSULE_WIDTH,
          height: LIVE_CAPSULE_HEIGHT,
          marginTop: 14,
        }),
      ).toEqual({ x: 486, y: 39 });
    });

    it("supports full show, updateState, voice level clamping, markEmergencyStopped, hide, destroy, and dispose lifecycle", () => {
      const ctrl = createLiveCapsuleController({
        preloadPath: "/app/out/preload/index.cjs",
        platform: "darwin",
        initialLocale: "en",
        isQuitting: () => false,
        onAction: vi.fn(),
      });

      ctrl.show({ sessionId: "s-1", status: "guide" });
      const win1 = mocks.windows[0]!;
      expect(ctrl.isVisible()).toBe(true);

      // Update state, voice level (with out-of-range clamping), transcript, and providerLabel
      const sAct = ctrl.updateState({
        status: "act",
        voiceLevel: 1.75,
        voiceActive: true,
        displayId: 2,
        transcript: "Opening System Settings…",
        providerLabel: "Gemini Live",
      });
      expect(sAct).toMatchObject({
        status: "act",
        subMode: "act",
        voiceLevel: 1,
        voiceActive: true,
        displayId: 2,
        transcript: "Opening System Settings…",
        providerLabel: "Gemini Live",
      });
      expect(win1.setPosition).toHaveBeenLastCalledWith(
        1440 + Math.round((1920 - LIVE_CAPSULE_WIDTH) / 2),
        1080 - LIVE_CAPSULE_HEIGHT - 22,
        false,
      );
      expect(win1.webContents.send).toHaveBeenLastCalledWith(
        LIVE_CAPSULE_INTERNAL_CHANNELS.statePush,
        expect.objectContaining({
          state: expect.objectContaining({
            status: "act",
            voiceLevel: 1,
            transcript: "Opening System Settings…",
            providerLabel: "Gemini Live",
          }),
        }),
      );

      // Preempted preserves subMode while changing status
      const sPreempt = ctrl.updateState({ status: "preempted", voiceLevel: -0.4 });
      expect(sPreempt).toMatchObject({ status: "preempted", subMode: "act", voiceLevel: 0 });

      // Locale & nativeTheme sync
      ctrl.setLocale("zh-CN");
      expect(ctrl.getState().locale).toBe("zh-CN");
      mocks.nativeTheme.shouldUseDarkColors = true;
      for (const cb of mocks.themeListeners) cb();
      expect(win1.webContents.send).toHaveBeenCalledWith(LIVE_CAPSULE_INTERNAL_CHANNELS.themePush, true);

      // Emergency stopped updates capsule state immediately
      const stopped = ctrl.markEmergencyStopped("desktop_global_shortcut");
      expect(stopped).toMatchObject({
        status: "stopped",
        voiceLevel: 0,
        voiceActive: false,
        label: "desktop_global_shortcut",
      });

      // Hide & re-show reuses existing window without reallocating
      ctrl.hide();
      expect(win1.hide).toHaveBeenCalledTimes(1);
      expect(ctrl.isVisible()).toBe(false);
      ctrl.show({ status: "guide" });
      expect(mocks.windows).toHaveLength(1);
      expect(win1.showInactive).toHaveBeenCalledTimes(2);

      // Destroy tears down the window, allowing a clean fresh window on next show()
      ctrl.destroy();
      expect(win1.destroy).toHaveBeenCalledTimes(1);
      expect(ctrl.isVisible()).toBe(false);
      ctrl.show({ status: "guide" });
      expect(mocks.windows).toHaveLength(2);
      const win2 = mocks.windows[1]!;

      // Dispose removes IPC handlers, theme listener, destroys window, and is idempotent
      ctrl.dispose();
      expect(win2.destroy).toHaveBeenCalledTimes(1);
      expect(mocks.ipcHandlers.has(LIVE_CAPSULE_INTERNAL_CHANNELS.getState)).toBe(false);
      expect(mocks.ipcHandlers.has(LIVE_CAPSULE_INTERNAL_CHANNELS.action)).toBe(false);
      expect(mocks.themeListeners.size).toBe(0);
      expect(() => ctrl.dispose()).not.toThrow();
    });

    it("enforces sender-pinned IPC for capsule getState & actions and rejects untrusted senders", () => {
      const onAction = vi.fn();
      const ctrl = createLiveCapsuleController({
        preloadPath: "/app/out/preload/index.cjs",
        platform: "darwin",
        isQuitting: () => false,
        onAction,
      });

      ctrl.show({ sessionId: "live-42", status: "guide" });
      const win = mocks.windows[0]!;
      const getStateHandler = mocks.ipcHandlers.get(LIVE_CAPSULE_INTERNAL_CHANNELS.getState);
      const actionHandler = mocks.ipcHandlers.get(LIVE_CAPSULE_INTERNAL_CHANNELS.action);
      expect(getStateHandler).toBeTypeOf("function");
      expect(actionHandler).toBeTypeOf("function");

      const trustedEvent = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
      expect(getStateHandler?.(trustedEvent)).toMatchObject({
        state: expect.objectContaining({ sessionId: "live-42", status: "guide" }),
        dark: false,
        platform: "darwin",
      });

      // Valid capsule actions are forwarded
      expect(
        actionHandler?.(trustedEvent, { kind: "toggle-submode", targetSubMode: "act", sessionId: "live-42" }),
      ).toBe(true);
      expect(actionHandler?.(trustedEvent, { kind: "handoff-bg", sessionId: "live-42" })).toBe(true);
      expect(actionHandler?.(trustedEvent, { kind: "emergency-stop", sessionId: "live-42" })).toBe(true);
      expect(onAction.mock.calls.map(([a]) => a)).toEqual([
        { kind: "toggle-submode", targetSubMode: "act", sessionId: "live-42" },
        { kind: "handoff-bg", sessionId: "live-42" },
        { kind: "emergency-stop", sessionId: "live-42" },
      ]);

      // Malformed actions are ignored safely
      expect(actionHandler?.(trustedEvent, { kind: "toggle-submode", targetSubMode: "invalid" })).toBe(false);
      expect(actionHandler?.(trustedEvent, { kind: "shell-exec" })).toBe(false);
      expect(onAction).toHaveBeenCalledTimes(3);

      // Foreign WebContents and subframes are rejected with untrusted sender
      expect(() => getStateHandler?.({ sender: {}, senderFrame: win.webContents.mainFrame })).toThrow(
        "untrusted sender",
      );
      expect(() =>
        actionHandler?.({ sender: win.webContents, senderFrame: { url: "about:blank" } }, { kind: "handoff-bg" }),
      ).toThrow("untrusted sender");

      ctrl.dispose();
    });

    it("sanitizes arbitrary state patches (including transcript and providerLabel) and actions defensively", () => {
      const longTranscript = `${"a".repeat(200)}\nnext line`;
      const longProvider = `  ${"P".repeat(70)}  `;
      expect(
        sanitizeLiveCapsuleStatePatch({
          sessionId: "  sess-9  ",
          status: "invalid",
          subMode: "act",
          voiceLevel: Number.NaN,
          voiceActive: "yes",
          transcript: longTranscript,
          providerLabel: longProvider,
          displayId: 1.5,
          locale: "xx-INVALID",
        }),
      ).toEqual({
        sessionId: "sess-9",
        subMode: "act",
        transcript: "a".repeat(160),
        providerLabel: "P".repeat(48),
      });
      expect(
        sanitizeLiveCapsuleStatePatch({
          transcript: "  first\n\tsecond  ",
          providerLabel: "   ",
        }),
      ).toEqual({
        transcript: "first second",
        providerLabel: null,
      });
      expect(sanitizeLiveCapsuleStatePatch({ transcript: null, providerLabel: null })).toEqual({
        transcript: null,
        providerLabel: null,
      });
      expect(sanitizeLiveCapsuleAction(null)).toBeNull();
      expect(sanitizeLiveCapsuleAction({ kind: "handoff-bg", sessionId: " s-1 " })).toEqual({
        kind: "handoff-bg",
        sessionId: "s-1",
      });
    });
  });

  describe("buildLiveCapsuleHtml bilingual liquid-glass rendering, whisper pill, accessibility, and strict CSP", () => {
    it("renders English and Simplified Chinese liquid-glass capsule UI with organic orb, whisper subtitle pill, segmented controls, and valid inline script", () => {
      const enHtml = buildLiveCapsuleHtml({
        dark: false,
        nonce: "capsuleNonceEn1",
        locale: "en",
        initialState: {
          status: "guide",
          subMode: "guide",
          providerLabel: "Gemini Live",
          transcript: "Click the network tab to inspect requests",
        },
      });
      expect(enHtml).toContain('lang="en"');
      expect(enHtml).toContain('data-appearance="light"');
      expect(enHtml).toContain("height: 56px");
      expect(enHtml).toContain("border-radius: 9999px");
      expect(enHtml).toContain("prefers-reduced-motion: reduce");
      expect(enHtml).toContain("prefers-reduced-transparency: reduce");
      expect(enHtml).toContain("default-src 'none'");
      expect(enHtml).toContain("script-src 'nonce-capsuleNonceEn1'");
      expect(enHtml).toContain("connect-src 'none'");
      expect(enHtml).toContain('class="orb"');
      expect(enHtml).toContain('class="whisper"');
      expect(enHtml).toContain('data-visible="true"');
      expect(enHtml).toContain("Click the network tab to inspect requests");
      expect(enHtml).toContain(">Guide<");
      expect(enHtml).toContain(">Act<");
      expect(enHtml).toContain(">Gemini Live<");
      expect(enHtml).toContain('role="meter"');
      expect(enHtml).toContain('id="btn-toggle-submode"');
      expect(enHtml).toContain('data-action="toggle-submode"');
      expect(enHtml).toContain('id="btn-handoff-bg"');
      expect(enHtml).toContain('data-action="handoff-bg"');
      expect(enHtml).toContain("Move session to Background mode");
      expect(enHtml).toContain('id="btn-emergency-stop"');
      expect(enHtml).toContain('data-action="emergency-stop"');
      expect(enHtml).toContain("Emergency Stop (Esc × 2)");
      // True-circle stop button carries only an icon (no noisy text/kbd inside the button).
      const stopBtnMatch = /<button[^>]*id="btn-emergency-stop"[^>]*>([\s\S]*?)<\/button>/.exec(enHtml);
      expect(stopBtnMatch?.[1]).toContain("<svg");
      expect(stopBtnMatch?.[1]).not.toContain("<kbd");
      expect(enHtml).not.toMatch(/https?:\/\//i);
      expect(enHtml).not.toMatch(/<details|<select|[▸▾▶▼]/);

      const enScript = /<script nonce="capsuleNonceEn1">([\s\S]*?)<\/script>/.exec(enHtml);
      expect(enScript?.[1]).toBeTruthy();
      expect(() => new Function(enScript?.[1] ?? "")).not.toThrow();

      const zhHtml = buildLiveCapsuleHtml({
        dark: true,
        nonce: "capsuleNonceZh2",
        locale: "zh-CN",
        initialState: { status: "preempted", subMode: "act" },
      });
      expect(zhHtml).toContain('lang="zh-CN"');
      expect(zhHtml).toContain('data-appearance="dark"');
      expect(zhHtml).toContain('data-status="preempted"');
      expect(zhHtml).toContain('data-visible="false"');
      expect(zhHtml).toContain(">已让权<");
      expect(zhHtml).toContain(">Esc×2 随时停<");
      expect(zhHtml).toContain(">指路<");
      expect(zhHtml).toContain(">动手<");
      expect(zhHtml).toContain("正在引导");
      expect(zhHtml).toContain("正在操作");
      expect(zhHtml).toContain("将会话转入后台模式");
      expect(zhHtml).toContain("紧急停止（Esc × 2）");
      expect(zhHtml).toContain("已急停");

      const zhScript = /<script nonce="capsuleNonceZh2">([\s\S]*?)<\/script>/.exec(zhHtml);
      expect(zhScript?.[1]).toBeTruthy();
      expect(() => new Function(zhScript?.[1] ?? "")).not.toThrow();
    });
  });

  describe("ComputerLiveSafetyController global emergency stop (#T5)", () => {
    it("registers default CommandOrControl+Shift+., rebinds cleanly, triggers Host emergencyStop + broadcast, and cleans up on dispose", async () => {
      const invokeEmergencyStop = vi.fn(async () => ({ stoppedCount: 2 }));
      const onTriggered = vi.fn();
      const callbacks = new Map<string, () => void>();
      const gs = {
        register: vi.fn((acc: string, cb: () => void) => {
          callbacks.set(acc, cb);
          return true;
        }),
        unregister: vi.fn((acc: string) => {
          callbacks.delete(acc);
        }),
      };

      const safety = createComputerLiveSafetyController({
        globalShortcut: gs,
        getLocale: () => "en",
        isQuitting: () => false,
        invokeEmergencyStop,
        onEmergencyStopTriggered: onTriggered,
      });

      expect(safety.configuredShortcut()).toBe(DEFAULT_COMPUTER_EMERGENCY_SHORTCUT);
      expect(safety.registerDefaultShortcut()).toEqual({
        registered: true,
        accelerator: "CommandOrControl+Shift+.",
        error: null,
      });
      expect(safety.registeredShortcut()).toBe("CommandOrControl+Shift+.");
      expect(gs.register).toHaveBeenCalledTimes(1);

      // Idempotent re-registration with same shortcut does not flicker OS registration
      expect(safety.setShortcut("CommandOrControl+Shift+.")).toEqual({
        registered: true,
        accelerator: "CommandOrControl+Shift+.",
        error: null,
      });
      expect(gs.unregister).not.toHaveBeenCalled();

      // Rebinding unregisters previous shortcut and registers the new one
      expect(safety.setShortcut("CommandOrControl+Shift+Escape")).toEqual({
        registered: true,
        accelerator: "CommandOrControl+Shift+Escape",
        error: null,
      });
      expect(gs.unregister).toHaveBeenCalledWith("CommandOrControl+Shift+.");
      expect(gs.register).toHaveBeenLastCalledWith("CommandOrControl+Shift+Escape", expect.any(Function));

      // Firing the OS global shortcut from any app invokes Host emergencyStop("all", "desktop_global_shortcut")
      // immediately AND broadcasts computer:emergency-stop-triggered payload.
      const osCallback = callbacks.get("CommandOrControl+Shift+Escape");
      expect(osCallback).toBeTypeOf("function");
      osCallback?.();

      expect(invokeEmergencyStop).toHaveBeenCalledWith("all", DESKTOP_GLOBAL_EMERGENCY_STOP_REASON);
      expect(onTriggered).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "all",
          reason: DESKTOP_GLOBAL_EMERGENCY_STOP_REASON,
          source: "global_shortcut",
          accelerator: "CommandOrControl+Shift+Escape",
        }),
      );

      // Direct trigger returns full outcome
      const outcome = await safety.trigger("live_capsule", "live_capsule_emergency_stop");
      expect(outcome).toMatchObject({
        ok: true,
        stoppedCount: 2,
        error: null,
        payload: expect.objectContaining({
          sessionId: "all",
          reason: "live_capsule_emergency_stop",
          source: "live_capsule",
        }),
      });

      // Dispose (called on will-quit) cleanly unregisters and is idempotent
      safety.dispose();
      expect(gs.unregister).toHaveBeenLastCalledWith("CommandOrControl+Shift+Escape");
      expect(safety.registeredShortcut()).toBeNull();
      expect(() => safety.dispose()).not.toThrow();
    });

    it("handles shortcut registration conflicts and OS throws without throwing and preserves prior working shortcut", () => {
      const gs = {
        register: vi.fn((acc: string) => {
          if (acc === "CommandOrControl+Shift+K") return false;
          if (acc === "CommandOrControl+Shift+J") throw new Error("os_hotkey_busy");
          return true;
        }),
        unregister: vi.fn(),
      };

      const safety = createComputerLiveSafetyController({
        globalShortcut: gs,
        getLocale: () => "zh-CN",
        invokeEmergencyStop: vi.fn(async () => ({ stoppedCount: 0 })),
        onEmergencyStopTriggered: vi.fn(),
      });

      expect(safety.registerDefaultShortcut().registered).toBe(true);

      // Conflict (register returns false) restores previous shortcut without throwing
      const conflict = safety.setShortcut("CommandOrControl+Shift+K");
      expect(conflict.registered).toBe(false);
      expect(conflict.accelerator).toBe("CommandOrControl+Shift+.");
      expect(conflict.error).toContain("CommandOrControl+Shift+K");

      // OS exception restores previous shortcut without throwing
      const thrown = safety.setShortcut("CommandOrControl+Shift+J");
      expect(thrown.registered).toBe(false);
      expect(thrown.accelerator).toBe("CommandOrControl+Shift+.");
      expect(thrown.error).toBe("os_hotkey_busy");

      // Invalid / OS-reserved accelerators are rejected while leaving active shortcut intact
      const invalid = safety.setShortcut("Escape");
      expect(invalid.registered).toBe(false);
      expect(invalid.accelerator).toBe("CommandOrControl+Shift+.");
      expect(invalid.error).toBeTruthy();

      const reserved = safety.setShortcut("Command+Q");
      expect(reserved.registered).toBe(false);
      expect(reserved.accelerator).toBe("CommandOrControl+Shift+.");

      safety.dispose();
    });

    it("broadcasts immediately and never rejects when local Host emergencyStop fails", async () => {
      const onTriggered = vi.fn();
      const safety = createComputerLiveSafetyController({
        globalShortcut: { register: () => true, unregister: () => {} },
        invokeEmergencyStop: vi.fn(async () => {
          throw new Error("local_host_offline");
        }),
        onEmergencyStopTriggered: onTriggered,
      });

      const outcome = await safety.trigger("global_shortcut", DESKTOP_GLOBAL_EMERGENCY_STOP_REASON);
      expect(onTriggered).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({
        ok: false,
        stoppedCount: 0,
        error: "local_host_offline",
      });
    });
  });

  describe("Preload bridge isolation and Computer Live IPC contract", () => {
    it("exposes ONLY ramulusLiveCapsule when launched with --ramulus-live-capsule", async () => {
      vi.resetModules();
      const prevArgv = [...process.argv];
      Reflect.set(process, "isMainFrame", true);
      process.argv = [...prevArgv, LIVE_CAPSULE_PRELOAD_ARG];
      try {
        await import("../preload/index.ts");
      } finally {
        process.argv = prevArgv;
        Reflect.deleteProperty(process, "isMainFrame");
      }

      expect(mocks.exposeInMainWorld).toHaveBeenCalledTimes(1);
      const [key, api] = mocks.exposeInMainWorld.mock.calls[0] as [string, RamulusLiveCapsuleBridge];
      expect(key).toBe("ramulusLiveCapsule");
      expect(Object.keys(api).sort()).toEqual(["dispatchAction", "getState", "onState", "onThemeChange"]);

      await api.getState();
      expect(mocks.ipcRenderer.invoke).toHaveBeenCalledWith(LIVE_CAPSULE_INTERNAL_CHANNELS.getState);
      await api.dispatchAction({ kind: "handoff-bg", sessionId: "s-1" });
      expect(mocks.ipcRenderer.invoke).toHaveBeenCalledWith(LIVE_CAPSULE_INTERNAL_CHANNELS.action, {
        kind: "handoff-bg",
        sessionId: "s-1",
      });

      const states: unknown[] = [];
      const unsubState = api.onState((p) => states.push(p));
      for (const cb of mocks.ipcRendererListeners.get(LIVE_CAPSULE_INTERNAL_CHANNELS.statePush) ?? []) {
        cb({}, { state: { status: "act" }, dark: true, platform: "darwin" });
        cb({}, "ignored");
      }
      expect(states).toHaveLength(1);
      unsubState();
      expect(mocks.ipcRendererListeners.get(LIVE_CAPSULE_INTERNAL_CHANNELS.statePush)).toHaveLength(0);
    });

    it("exposes narrow computerLive channels on ramulusDesktop with clean event filtering and unsubscribe", async () => {
      vi.resetModules();
      Reflect.set(process, "isMainFrame", true);
      try {
        await import("../preload/index.ts");
      } finally {
        Reflect.deleteProperty(process, "isMainFrame");
      }

      const call = mocks.exposeInMainWorld.mock.calls.find(([k]) => k === "ramulusDesktop");
      expect(call).toBeDefined();
      const bridge = call![1] as RamulusDesktopBridge;
      expect(Object.keys(bridge.computerLive).sort()).toEqual([
        "hideCapsule",
        "onCapsuleAction",
        "onEmergencyStop",
        "setEmergencyShortcut",
        "showCapsule",
        "updateCapsuleState",
      ]);

      await bridge.computerLive.showCapsule({ status: "guide" });
      expect(mocks.ipcRenderer.invoke).toHaveBeenCalledWith(LIVE_CAPSULE_RENDERER_CHANNELS.show, { status: "guide" });
      await bridge.computerLive.updateCapsuleState({ voiceLevel: 0.7 });
      expect(mocks.ipcRenderer.invoke).toHaveBeenCalledWith(LIVE_CAPSULE_RENDERER_CHANNELS.update, {
        voiceLevel: 0.7,
      });
      await bridge.computerLive.hideCapsule();
      expect(mocks.ipcRenderer.invoke).toHaveBeenCalledWith(LIVE_CAPSULE_RENDERER_CHANNELS.hide);
      await bridge.computerLive.setEmergencyShortcut("CommandOrControl+Shift+.");
      expect(mocks.ipcRenderer.invoke).toHaveBeenCalledWith(
        COMPUTER_LIVE_SAFETY_CHANNELS.setEmergencyShortcut,
        "CommandOrControl+Shift+.",
      );

      const actions: unknown[] = [];
      const unsubAction = bridge.computerLive.onCapsuleAction((a) => actions.push(a));
      for (const cb of mocks.ipcRendererListeners.get(LIVE_CAPSULE_RENDERER_CHANNELS.action) ?? []) {
        cb({}, { kind: "handoff-bg", sessionId: "live-1" });
        cb({}, { kind: "unknown" });
      }
      expect(actions).toEqual([{ kind: "handoff-bg", sessionId: "live-1" }]);
      unsubAction();
      expect(mocks.ipcRendererListeners.get(LIVE_CAPSULE_RENDERER_CHANNELS.action)).toHaveLength(0);

      const stops: unknown[] = [];
      const unsubStop = bridge.computerLive.onEmergencyStop((e) => stops.push(e));
      for (const cb of mocks.ipcRendererListeners.get(COMPUTER_LIVE_SAFETY_CHANNELS.emergencyStopTriggered) ?? []) {
        cb({}, { sessionId: "all", reason: "desktop_global_shortcut", source: "global_shortcut", triggeredAt: 1 });
        cb({}, { bad: true });
      }
      expect(stops).toEqual([
        { sessionId: "all", reason: "desktop_global_shortcut", source: "global_shortcut", triggeredAt: 1 },
      ]);
      unsubStop();
      expect(mocks.ipcRendererListeners.get(COMPUTER_LIVE_SAFETY_CHANNELS.emergencyStopTriggered)).toHaveLength(0);
    });
  });
});
