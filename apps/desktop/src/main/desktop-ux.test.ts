import { describe, expect, it, vi } from "vitest";
import { shouldForwardWebviewInput } from "./browser.ts";
import { buildDesktopMenuTemplate } from "./menu.ts";
import { sanitizeWindowBounds } from "./window-bounds.ts";

// These tests exercise pure helpers without running Electron.
vi.mock("electron", () => ({}));

describe("Desktop menu, webview forwarding, and window bounds", () => {
  it.each(["en", "zh-CN"] as const)("registers the localized native macOS Window menu in %s", (locale) => {
    const options = { locale, onAction: vi.fn() };
    const template = buildDesktopMenuTemplate({ platform: "darwin", ...options });
    const windows = template.filter((item) => item.role === "windowMenu");
    expect(windows).toHaveLength(1);
    const submenu = windows[0]?.submenu;
    expect(Array.isArray(submenu) && submenu.map((item) => item.role)).toEqual([
      "minimize",
      "zoom",
      undefined,
      "front",
    ]);
    for (const platform of ["win32", "linux"] as const) {
      expect(buildDesktopMenuTemplate({ platform, ...options }).some((item) => item.role === "windowMenu")).toBe(false);
    }
  });

  it.each(["darwin", "win32", "linux"] as const)("drops obsolete menu keys on %s", (platform) => {
    const template = buildDesktopMenuTemplate({
      platform,
      bindings: { "new-agent": [], "command-palette": ["⇧⌘P"] },
      onAction: vi.fn(),
    });
    const keys = template.flatMap((item) =>
      Array.isArray(item.submenu) ? item.submenu.map((entry) => entry.accelerator) : [],
    );
    expect(keys).not.toContain("CmdOrCtrl+T");
    expect(keys).not.toContain("CmdOrCtrl+K");
    expect(keys).toContain("CmdOrCtrl+O");
  });

  it.each([true, false])("preserves unbound guest keys and forwards only active shortcuts (mac %s)", (mac) => {
    const key = { type: "keyDown", key: "k", meta: mac, control: !mac, alt: false, shift: false };
    const prefs = { bindings: { "command-palette": ["⌘U"], "browser-reload": [] }, terminalPolicy: "app" as const };
    expect(shouldForwardWebviewInput(key, mac, prefs)).toBe(false);
    expect(shouldForwardWebviewInput({ ...key, key: "u" }, mac, prefs)).toBe(true);
    expect(shouldForwardWebviewInput({ ...key, key: "r" }, mac, prefs)).toBe(false);
    for (const edit of ["ArrowLeft", "ArrowRight", "Backspace", "Delete", "Home", "End", "s"]) {
      expect(shouldForwardWebviewInput({ ...key, key: edit }, mac)).toBe(false);
    }
    expect(shouldForwardWebviewInput({ ...key, key: "y" }, mac)).toBe(mac);
    expect(shouldForwardWebviewInput({ ...key, key: "v", alt: true, modifiers: ["altGr"] }, mac)).toBe(false);
    expect(
      shouldForwardWebviewInput({ ...key, key: "PageUp", meta: false, control: true, modifiers: ["fn"] }, mac),
    ).toBe(false);
  });

  it.each([
    ["⇧⌘J", "Shift+CmdOrCtrl+J"],
    [null, undefined],
  ] as const)(
    "uses the configured window shortcut %s without registering a second handler",
    (newWindowChord, expected) => {
      const windows = { newWindowChord, create: vi.fn(), close: vi.fn(), reopen: vi.fn(), items: [] };
      const items = buildDesktopMenuTemplate({ windows, platform: "darwin", onAction: vi.fn() }).flatMap((top) =>
        Array.isArray(top.submenu) ? top.submenu : [],
      );
      const item = items.find((option) => option.click === windows.create);
      expect(item?.registerAccelerator).toBe(false);
      expect(item?.accelerator).toBe(expected);
    },
  );

  it("builds a controlled macOS menu without window-killing Cmd+W, reload, or webFrame zoom roles", () => {
    const onAction = vi.fn();
    const template = buildDesktopMenuTemplate({ platform: "darwin", isDev: false, onAction });
    const allItems = template.flatMap((top) => (Array.isArray(top.submenu) ? top.submenu : []));

    // Never register native close/reload/zoom roles that hijack Workbench tabs or CSS zoom.
    const forbiddenRoles = new Set(["close", "reload", "forceReload", "zoomIn", "zoomOut", "resetZoom"]);
    for (const item of allItems) {
      if (item.role) expect(forbiddenRoles.has(item.role)).toBe(false);
    }

    // Settings item exists in App menu with registerAccelerator: false so custom rebindings stay authoritative.
    const settingsItem = allItems.find((i) => i.label === "Settings…");
    expect(settingsItem).toBeTruthy();
    expect(settingsItem?.registerAccelerator).toBe(false);
    settingsItem?.click?.({} as never, undefined, {} as never);
    expect(onAction).toHaveBeenCalledWith("open-settings", undefined);
  });

  it("includes a localized Help menu linking to ramulus.dev, ramulus.app, and GitHub", () => {
    const onOpenExternal = vi.fn();
    const enTemplate = buildDesktopMenuTemplate({
      platform: "darwin",
      locale: "en",
      onAction: vi.fn(),
      onOpenExternal,
    });
    const helpMenu = enTemplate.find((m) => m.role === "help");
    expect(helpMenu).toBeTruthy();
    const helpItems = Array.isArray(helpMenu?.submenu) ? helpMenu.submenu : [];
    helpItems.find((i) => i.label?.includes("ramulus.dev"))?.click?.({} as never, undefined, {} as never);
    helpItems.find((i) => i.label === "Documentation")?.click?.({} as never, undefined, {} as never);
    helpItems.find((i) => i.label?.includes("ramulus.app"))?.click?.({} as never, undefined, {} as never);
    helpItems.find((i) => i.label === "GitHub Repository")?.click?.({} as never, undefined, {} as never);
    expect(onOpenExternal).toHaveBeenNthCalledWith(1, "https://ramulus.dev");
    expect(onOpenExternal).toHaveBeenNthCalledWith(2, "https://ramulus.dev/docs/");
    expect(onOpenExternal).toHaveBeenNthCalledWith(3, "https://ramulus.app");
    expect(onOpenExternal).toHaveBeenNthCalledWith(4, "https://github.com/ramulus-ai/ramulus");

    const zhOpen = vi.fn();
    const zhTemplate = buildDesktopMenuTemplate({
      platform: "darwin",
      locale: "zh-CN",
      onAction: vi.fn(),
      onOpenExternal: zhOpen,
    });
    const zhHelp = zhTemplate.find((m) => m.role === "help");
    const zhItems = Array.isArray(zhHelp?.submenu) ? zhHelp.submenu : [];
    zhItems.find((i) => i.label?.includes("ramulus.dev"))?.click?.({} as never, undefined, {} as never);
    zhItems.find((i) => i.label === "使用文档")?.click?.({} as never, undefined, {} as never);
    expect(zhOpen).toHaveBeenNthCalledWith(1, "https://ramulus.dev/zh-CN/");
    expect(zhOpen).toHaveBeenNthCalledWith(2, "https://ramulus.dev/zh-CN/docs/");
  });

  it.each(["darwin", "win32", "linux"] as const)("routes the quit shortcut to Workbench closure on %s", (platform) => {
    const onAction = vi.fn();
    const windowActions = { closeWorkbench: vi.fn(), quitDesktop: vi.fn() };
    const menuItems = buildDesktopMenuTemplate({ platform, onAction, windowActions }).flatMap((item) =>
      Array.isArray(item.submenu) ? item.submenu : [],
    );
    const shortcut = menuItems.find((item) => item.accelerator === "CmdOrCtrl+Q");
    expect(shortcut?.label).toBe("Close Workbench");
    expect(shortcut?.click).toBe(windowActions.closeWorkbench);
    expect(menuItems.find((item) => item.label === "Quit Ramulus Desktop")?.click).toBe(windowActions.quitDesktop);
    expect(menuItems.find((item) => item.role === "quit")).toBeUndefined();

    const optOut = buildDesktopMenuTemplate({ platform, onAction });
    expect(
      optOut.some((item) => Array.isArray(item.submenu) && item.submenu.some((child) => child.role === "quit")),
    ).toBe(true);
  });

  it.each(["PageUp", "PageDown"])("forwards macOS Control+%s from the guest without stealing scrolling", (key) => {
    const input = { type: "keyDown", key, meta: false, control: true, alt: false, shift: false };
    expect(shouldForwardWebviewInput(input, true)).toBe(true);
    expect(shouldForwardWebviewInput({ ...input, control: false }, true)).toBe(false);
    expect(shouldForwardWebviewInput({ ...input, shift: true }, true)).toBe(false);
    expect(shouldForwardWebviewInput({ ...input, isComposing: true }, true)).toBe(false);
    expect(shouldForwardWebviewInput({ ...input, type: "keyUp" }, true)).toBe(false);
  });

  it("forwards Ramulus global & browser chrome shortcuts from webviews while preserving webpage text editing", () => {
    // macOS Cmd+K, Cmd+L, Cmd+W, Shift+Cmd+C forward to host
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "k", meta: true, control: false, alt: false, shift: false },
        true,
      ),
    ).toBe(true);
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "l", meta: true, control: false, alt: false, shift: false },
        true,
      ),
    ).toBe(true);
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "w", meta: true, control: false, alt: false, shift: false },
        true,
      ),
    ).toBe(true);
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "C", meta: true, control: false, alt: false, shift: true },
        true,
      ),
    ).toBe(true);

    // Webpage text editing stays in webview
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "c", meta: true, control: false, alt: false, shift: false },
        true,
      ),
    ).toBe(false);
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "v", meta: true, control: false, alt: false, shift: false },
        true,
      ),
    ).toBe(false);
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "z", meta: true, control: false, alt: false, shift: false },
        true,
      ),
    ).toBe(false);
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "a", meta: false, control: false, alt: false, shift: false },
        true,
      ),
    ).toBe(false);

    // Ctrl+Tab forwards on both platforms
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "Tab", code: "Tab", meta: false, control: true, alt: false, shift: false },
        true,
      ),
    ).toBe(true);

    // Windows/Linux Ctrl+K forwards while Ctrl+C stays inside webpage
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "k", meta: false, control: true, alt: false, shift: false },
        false,
      ),
    ).toBe(true);
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "c", meta: false, control: true, alt: false, shift: false },
        false,
      ),
    ).toBe(false);
  });

  it("sanitizes saved window bounds against connected display work areas", () => {
    const displays = [{ x: 0, y: 0, width: 1920, height: 1080 }];
    expect(sanitizeWindowBounds({ x: 100, y: 80, width: 1280, height: 820 }, displays)).toEqual({
      x: 100,
      y: 80,
      width: 1280,
      height: 820,
    });
    // Off-screen external monitor coordinate drops x/y while keeping clamped dimensions
    expect(sanitizeWindowBounds({ x: 3200, y: 100, width: 1200, height: 800, maximized: true }, displays)).toEqual({
      width: 1200,
      height: 800,
      maximized: true,
    });
    // Undersized bounds clamp to minimums
    expect(sanitizeWindowBounds({ width: 120, height: 200 }, displays)).toEqual({
      width: 390,
      height: 560,
    });
  });
});
