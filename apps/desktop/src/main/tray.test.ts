import type { DesktopTrayState } from "@ramulus/workbench-ui";
import { describe, expect, it, vi } from "vitest";
import { buildTrayMenuTemplate, createDesktopTrayController, resolveTrayVisualState } from "./tray.ts";
import { buildTrayPanelHtml, createTrayPanelController } from "./tray-panel.ts";

const createWindow = vi.hoisted(() => vi.fn<(options: unknown) => void>());
const mockTheme = vi.hoisted(() => ({
  shouldUseDarkColors: false,
  on: vi.fn<(event: string, listener: () => void) => void>(),
  removeListener: vi.fn(),
}));
const mockTrayPanelWin = vi.hoisted(() => ({
  webContents: {
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
    send: vi.fn(),
    isLoading: vi.fn(() => false),
    session: { setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn() },
  },
  isDestroyed: vi.fn(() => false),
  isVisible: vi.fn(() => false),
  on: vi.fn(),
  once: vi.fn(),
  show: vi.fn(),
  hide: vi.fn(),
  focus: vi.fn(),
  destroy: vi.fn(),
  loadURL: vi.fn(),
  setBounds: vi.fn(),
  setVibrancy: vi.fn(),
  setBackgroundColor: vi.fn(),
  setVisibleOnAllWorkspaces: vi.fn(),
  setAlwaysOnTop: vi.fn(),
}));

const mockTray = vi.hoisted(() => ({
  on: vi.fn<(event: string, listener: () => void) => void>(),
  popUpContextMenu: vi.fn(),
}));

vi.mock("electron", () => ({
  app: {
    dock: {
      setBadge: vi.fn(),
      bounce: vi.fn(),
    },
    setBadgeCount: vi.fn(),
  },
  BrowserWindow: class MockBrowserWindow {
    constructor(options: unknown) {
      createWindow(options);
      Object.assign(this, mockTrayPanelWin);
    }
  },
  ipcMain: {
    handle: vi.fn(),
    removeHandler: vi.fn(),
  },
  Menu: {
    buildFromTemplate: vi.fn(() => ({})),
  },
  nativeImage: {
    createEmpty: vi.fn(() => ({ addRepresentation: vi.fn(), setTemplateImage: vi.fn(), isEmpty: () => false })),
    createFromBuffer: vi.fn(() => ({ setTemplateImage: vi.fn(), isEmpty: () => false })),
    createFromPath: vi.fn(() => ({ setTemplateImage: vi.fn(), isEmpty: () => false })),
  },
  nativeTheme: mockTheme,
  screen: {
    getDisplayMatching: vi.fn(() => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } })),
    getPrimaryDisplay: vi.fn(() => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } })),
  },
  Tray: class MockTray {
    setImage = vi.fn();
    setToolTip = vi.fn();
    setTitle = vi.fn();
    setContextMenu = vi.fn();
    on = mockTray.on;
    popUpContextMenu = mockTray.popUpContextMenu;
    destroy = vi.fn();
    isDestroyed = () => false;
  },
}));

function makeState(patch: Partial<DesktopTrayState> = {}): DesktopTrayState {
  return {
    locale: "en",
    connection: "live",
    runningCount: 0,
    attentionCount: 0,
    unreadCount: 0,
    badgeCount: 0,
    dndUntil: null,
    dndActive: false,
    items: [],
    ...patch,
  };
}

describe("Desktop tray controller visual state", () => {
  it.each(["darwin", "win32"] as const)("uses the native tray menu when the Workbench is closed on %s", (platform) => {
    mockTray.on.mockClear();
    mockTray.popUpContextMenu.mockClear();
    const onTogglePanel = vi.fn();
    const ctrl = createDesktopTrayController({
      platform,
      onTogglePanel,
      onQuickEntry: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
      onCheckForUpdates: vi.fn(),
      onQuit: vi.fn(),
    });
    const click = mockTray.on.mock.calls.find(([event]) => event === "click")?.[1];
    expect(click).toBeTypeOf("function");

    ctrl.updateState(makeState(), true);
    click?.();
    expect(ctrl.active).toBe(true);
    expect(mockTray.popUpContextMenu).toHaveBeenCalledOnce();
    expect(onTogglePanel).not.toHaveBeenCalled();

    ctrl.updateState(makeState());
    click?.();
    expect(onTogglePanel).toHaveBeenCalledOnce();
    ctrl.destroy();
  });

  it("tracks running visual state without setting an OS taskbar/dock progress bar", () => {
    for (const platform of ["darwin", "win32"] as const) {
      const setProgressBar = vi.fn();
      const fakeWin = {
        isDestroyed: () => false,
        setProgressBar,
        isFocused: () => false,
      };

      const ctrl = createDesktopTrayController({
        platform,
        getMainWindow: () => fakeWin as never,
        onQuickEntry: vi.fn(),
        onOpenMainWindow: vi.fn(),
        onOpenSettings: vi.fn(),
        onCheckForUpdates: vi.fn(),
        onQuit: vi.fn(),
      });

      ctrl.updateState(makeState({ runningCount: 1 }));
      expect(ctrl.getVisualState()).toBe("running");

      ctrl.updateState(makeState({ connection: "offline", runningCount: 2 }));
      expect(ctrl.getVisualState()).toBe("offline");

      ctrl.updateState(makeState({ connection: "live", runningCount: 0 }));
      expect(ctrl.getVisualState()).toBe("idle");

      ctrl.destroy();
      expect(setProgressBar).not.toHaveBeenCalled();
    }
  });

  it("prioritizes attention over running in tray visual state", () => {
    expect(resolveTrayVisualState({ connection: "live", attentionCount: 1, runningCount: 2 })).toBe("attention");
    expect(resolveTrayVisualState({ connection: "live", attentionCount: 0, runningCount: 1 })).toBe("running");
    expect(resolveTrayVisualState({ connection: "offline", attentionCount: 2, runningCount: 1 })).toBe("offline");
  });

  it("keeps macOS menu bar badge count strictly aligned with badgeCount (including badgeMode=off)", () => {
    const ctrl = createDesktopTrayController({
      platform: "darwin",
      showTrayCount: true,
      onQuickEntry: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
      onCheckForUpdates: vi.fn(),
      onQuit: vi.fn(),
    });
    // badgeMode = "off" -> badgeCount = 0 even while attentionCount = 2
    ctrl.updateState(makeState({ attentionCount: 2, unreadCount: 5, badgeCount: 0 }));
    expect(ctrl.getBadgeCount()).toBe(0);
    // badgeMode = "all" -> badgeCount = 5 even while attentionCount = 2
    ctrl.updateState(makeState({ attentionCount: 2, unreadCount: 5, badgeCount: 5 }));
    expect(ctrl.getBadgeCount()).toBe(5);
    ctrl.destroy();
  });

  it("surfaces local Host deferred upgrade and auto-upgrade failure notices in tray menu", () => {
    const onOpenSettings = vi.fn();
    const deferredMenu = buildTrayMenuTemplate({
      pendingCount: 0,
      locale: "zh-CN",
      localHostNotice: { kind: "deferred_upgrade", busyCount: 2 },
      onQuickEntry: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings,
      onCheckForUpdates: vi.fn(),
      onQuit: vi.fn(),
    });
    const deferredItem = deferredMenu.find((item) => item.label?.includes("本机 Host 升级待机中"));
    expect(deferredItem?.label).toContain("2");
    deferredItem?.click?.(undefined as never, undefined as never, undefined as never);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    const failedMenu = buildTrayMenuTemplate({
      pendingCount: 0,
      locale: "en",
      localHostNotice: { kind: "upgrade_failed", busyCount: 0 },
      onQuickEntry: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings,
      onCheckForUpdates: vi.fn(),
      onQuit: vi.fn(),
    });
    expect(failedMenu.some((item) => item.label === "Host auto-upgrade needs attention…")).toBe(true);

    const crashedMenu = buildTrayMenuTemplate({
      pendingCount: 0,
      locale: "zh-CN",
      localHostNotice: { kind: "host_crashed", busyCount: 0 },
      onQuickEntry: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings,
      onCheckForUpdates: vi.fn(),
      onQuit: vi.fn(),
    });
    const crashedItem = crashedMenu.find((item) => item.label === "本机 Host 异常中断 — 点击恢复…");
    expect(crashedItem).toBeTruthy();
    crashedItem?.click?.(undefined as never, undefined as never, undefined as never);
    expect(onOpenSettings).toHaveBeenCalledTimes(2);
  });

  it("keeps tray popover running pulse GPU-composited and pauses animations when hidden", () => {
    const html = buildTrayPanelHtml({
      dark: false,
      nonce: "test-nonce",
      transparent: true,
      nativeVibrancy: true,
    });
    const pulseBlock = html.match(/@keyframes\s+pulse-running\s*\{[\s\S]*?\n\s*\}/)?.[0] ?? "";
    expect(pulseBlock).toContain("transform:");
    expect(pulseBlock).toContain("opacity:");
    expect(pulseBlock).not.toContain("box-shadow");
    expect(html).toContain(':root[data-page-hidden="true"]');
    expect(html).toContain("animation-play-state: paused !important");
    expect(html).toContain("visibilitychange");
  });

  it("shows the isolated Nightly identity in the tray panel and menu", () => {
    const html = buildTrayPanelHtml({
      dark: false,
      nonce: "test-nonce",
      transparent: false,
      productName: `Ramulus <Nightly>`,
    });
    expect(html).toContain("<title>Ramulus &lt;Nightly&gt;</title>");
    expect(html).toContain('data-product-name="Ramulus &lt;Nightly&gt;"');
    expect(html).toContain('(document.documentElement.dataset.productName || "Ramulus") + " v" + ver');

    const menu = buildTrayMenuTemplate({
      pendingCount: 0,
      productName: "Ramulus Nightly",
      onQuickEntry: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
      onCheckForUpdates: vi.fn(),
      onQuit: vi.fn(),
    });
    expect(menu.at(-1)?.label).toBe("Quit Ramulus Nightly Desktop");
  });

  it("sets skipTransformProcessType on macOS tray popover so Electron never hides the Dock icon", () => {
    mockTrayPanelWin.setVisibleOnAllWorkspaces.mockClear();
    const panel = createTrayPanelController({
      preloadPath: "/tmp/preload.cjs",
      isQuitting: () => false,
      onCommand: vi.fn(),
    });
    panel.open({ x: 1200, y: 0, width: 28, height: 24 });
    if (process.platform === "darwin") {
      expect(mockTrayPanelWin.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    } else {
      expect(mockTrayPanelWin.setVisibleOnAllWorkspaces).not.toHaveBeenCalled();
    }
    panel.dispose();
  });

  it("restores tray glass after an opaque launch and sends the matching material on appearance changes", () => {
    const panel = createTrayPanelController({
      platform: "darwin",
      preloadPath: "/tmp/preload.cjs",
      isQuitting: () => false,
      onCommand: vi.fn(),
    });
    try {
      panel.updateState(makeState({ glass: 0, darkGlass: 65 }), null);
      panel.open({ x: 1200, y: 0, width: 28, height: 24 });
      expect(createWindow).toHaveBeenLastCalledWith(
        expect.objectContaining({ transparent: true, backgroundColor: "#ffffff" }),
      );
      const update = mockTheme.on.mock.calls.at(-1)?.[1];
      for (const dark of [true, false]) {
        mockTheme.shouldUseDarkColors = dark;
        update?.();
        expect(mockTrayPanelWin.webContents.send).toHaveBeenLastCalledWith(
          "ramulus:tray-panel-state",
          expect.objectContaining({ dark, nativeVibrancy: dark }),
        );
      }
    } finally {
      mockTheme.shouldUseDarkColors = false;
      panel.dispose();
    }
  });

  it("uses macOS under-window vibrancy and non-flashing order when toggling tray translucency", () => {
    mockTrayPanelWin.setVibrancy.mockClear();
    mockTrayPanelWin.setBackgroundColor.mockClear();
    const panel = createTrayPanelController({
      preloadPath: "/tmp/preload.cjs",
      isQuitting: () => false,
      onCommand: vi.fn(),
    });
    panel.updateState(makeState({ glass: 0 }), null);
    panel.open({ x: 1200, y: 0, width: 28, height: 24 });
    panel.updateState(makeState(), null);
    if (process.platform === "darwin") {
      expect(mockTrayPanelWin.setVibrancy).toHaveBeenLastCalledWith("under-window");
      expect(mockTrayPanelWin.setBackgroundColor).toHaveBeenLastCalledWith("#00000000");
      expect(mockTrayPanelWin.setVibrancy.mock.invocationCallOrder.at(-1)).toBeLessThan(
        mockTrayPanelWin.setBackgroundColor.mock.invocationCallOrder.at(-1) ?? Number.POSITIVE_INFINITY,
      );
    }
    panel.updateState(makeState({ glass: 0 }), null);
    if (process.platform === "darwin") {
      expect(mockTrayPanelWin.setBackgroundColor).toHaveBeenLastCalledWith("#ffffff");
      expect(mockTrayPanelWin.setVibrancy).toHaveBeenLastCalledWith(null);
      expect(mockTrayPanelWin.setBackgroundColor.mock.invocationCallOrder.at(-1)).toBeLessThan(
        mockTrayPanelWin.setVibrancy.mock.invocationCallOrder.at(-1) ?? Number.POSITIVE_INFINITY,
      );
    }
    panel.dispose();
  });
});
