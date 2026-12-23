import { EventEmitter } from "node:events";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const electronMock = vi.hoisted(() => {
  const sessions = new Map<
    string,
    {
      on: ReturnType<typeof vi.fn>;
      setPermissionRequestHandler: ReturnType<typeof vi.fn>;
      setPermissionCheckHandler: ReturnType<typeof vi.fn>;
      cookies: { set: ReturnType<typeof vi.fn> };
      clearCache: ReturnType<typeof vi.fn>;
      clearStorageData: ReturnType<typeof vi.fn>;
      extensions: {
        getAllExtensions: ReturnType<typeof vi.fn>;
        loadExtension: ReturnType<typeof vi.fn>;
        removeExtension: ReturnType<typeof vi.fn>;
      };
    }
  >();
  return {
    sessions,
    fromPartition: vi.fn((partition: string) => {
      let ses = sessions.get(partition);
      if (!ses) {
        ses = {
          on: vi.fn(),
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          cookies: { set: vi.fn(async () => {}) },
          clearCache: vi.fn(async () => {}),
          clearStorageData: vi.fn(async () => {}),
          extensions: {
            getAllExtensions: vi.fn(() => []),
            loadExtension: vi.fn(),
            removeExtension: vi.fn(),
          },
        };
        sessions.set(partition, ses);
      }
      return ses;
    }),
    clipboardWrite: vi.fn(async () => {}),
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  };
});

vi.mock("electron", () => ({
  session: { fromPartition: electronMock.fromPartition },
  clipboard: { write: electronMock.clipboardWrite },
  ClipboardItem: class {
    readonly items: Record<string, unknown>;
    constructor(items: Record<string, unknown>) {
      this.items = items;
    }
  },
  dialog: { showOpenDialog: electronMock.showOpenDialog, showSaveDialog: electronMock.showSaveDialog },
}));

import {
  browserPartition,
  createDesktopBrowserController,
  extractHtmlHeadMeta,
  isAllowedBrowserPartition,
  isDevToolsPartition,
  parseCookiesInput,
  parseLsofCwd,
  parseLsofListening,
  parseWindowsNetstatListening,
  parseWindowsProcessJson,
  parseWindowsTasklistCsv,
  shouldForwardWebviewInput,
} from "./browser.ts";

describe("browser controller helpers", () => {
  it("validates browser profile partitions strictly", () => {
    expect(browserPartition("default")).toBe("persist:ramulus-browser-default");
    expect(browserPartition("Work_QA-1")).toBe("persist:ramulus-browser-work_qa-1");
    expect(browserPartition("../escape")).toBeNull();
    expect(browserPartition("")).toBeNull();
    expect(isAllowedBrowserPartition("persist:ramulus-browser-default")).toBe(true);
    expect(isAllowedBrowserPartition("persist:other")).toBe(false);
    expect(isAllowedBrowserPartition("")).toBe(false);
    expect(isDevToolsPartition("persist:ramulus-devtools")).toBe(true);
    expect(isDevToolsPartition("persist:ramulus-browser-default")).toBe(false);
  });

  it("forwards DevTools shortcuts (F12, Option+Cmd+I, Ctrl+Shift+I) out of webview while preserving page edit keys", () => {
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "F12", meta: false, control: false, alt: false, shift: false },
        true,
      ),
    ).toBe(true);
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "i", meta: true, control: false, alt: true, shift: false },
        true,
      ),
    ).toBe(true);
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "I", meta: false, control: true, alt: false, shift: true },
        false,
      ),
    ).toBe(true);
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "c", meta: true, control: false, alt: false, shift: false },
        true,
      ),
    ).toBe(false);
    expect(
      shouldForwardWebviewInput(
        { type: "keyDown", key: "c", meta: true, control: false, alt: false, shift: true },
        true,
      ),
    ).toBe(true);
  });

  it("parses copied cURL commands and raw Cookie headers cleanly", () => {
    const curlRes = parseCookiesInput(
      `curl 'https://api.github.com/user' \\\n  -H 'accept: application/json' \\\n  -H 'cookie: _gh_sess=abc; logged_in=yes'`,
    );
    expect(curlRes.errors).toEqual([]);
    expect(curlRes.cookies).toEqual([
      { url: "https://api.github.com/", name: "_gh_sess", value: "abc", path: "/", secure: true },
      { url: "https://api.github.com/", name: "logged_in", value: "yes", path: "/", secure: true },
    ]);

    const headerRes = parseCookiesInput("Cookie: sid=xyz; theme=dark", "https://linear.app/team");
    expect(headerRes.errors).toEqual([]);
    expect(headerRes.cookies).toEqual([
      { url: "https://linear.app/", name: "sid", value: "xyz", path: "/", secure: true },
      { url: "https://linear.app/", name: "theme", value: "dark", path: "/", secure: true },
    ]);

    const headerNoUrl = parseCookiesInput("Cookie: sid=xyz");
    expect(headerNoUrl.cookies).toEqual([]);
    expect(headerNoUrl.errors.length).toBe(1);
  });

  it("parses JSON and Netscape cookies cleanly", () => {
    const json = parseCookiesInput(
      JSON.stringify([
        {
          name: "sid",
          value: "abc123",
          domain: ".example.com",
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "lax",
        },
        { name: "", value: "missing-name", domain: "example.com" },
      ]),
    );
    expect(json.errors).toEqual([]);
    expect(json.skipped).toBe(1);
    expect(json.cookies).toEqual([
      {
        url: "https://example.com/",
        name: "sid",
        value: "abc123",
        domain: ".example.com",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
      },
    ]);

    const netscape = parseCookiesInput(
      [
        "# Netscape HTTP Cookie File",
        "#HttpOnly_.github.com\tTRUE\t/\tTRUE\t1893456000\t_gh_sess\ttokenval",
        "localhost\tFALSE\t/app\tFALSE\t0\tdev\t1",
        "bad-line",
      ].join("\n"),
    );
    expect(netscape.skipped).toBe(1);
    expect(netscape.cookies).toHaveLength(2);
    expect(netscape.cookies[0]).toMatchObject({
      url: "https://github.com/",
      name: "_gh_sess",
      value: "tokenval",
      httpOnly: true,
      secure: true,
    });
    expect(netscape.cookies[1]).toMatchObject({
      url: "http://localhost/app",
      name: "dev",
      value: "1",
      httpOnly: false,
      secure: false,
    });
  });

  it("parses lsof listening sockets, cwds, and HTML head metadata", () => {
    const listen = parseLsofListening(
      [
        "p101",
        "cnode",
        "f17",
        "n127.0.0.1:4317",
        "p202",
        "cvite",
        "f18",
        "n[::1]:5173",
        "f19",
        "n*:3000",
        "f20",
        "n10.0.0.2:8080",
      ].join("\n"),
    );
    expect(listen).toEqual([
      { pid: 101, process: "node", host: "127.0.0.1", port: 4317, rawName: "127.0.0.1:4317" },
      { pid: 202, process: "vite", host: "[::1]", port: 5173, rawName: "[::1]:5173" },
      { pid: 202, process: "vite", host: "127.0.0.1", port: 3000, rawName: "*:3000" },
    ]);

    const cwds = parseLsofCwd(
      ["p101", "fcwd", "n/Users/me/dev/ramulus", "p202", "fcwd", "n/Users/me/dev/other"].join("\n"),
    );
    expect(cwds.get(101)).toBe("/Users/me/dev/ramulus");
    expect(cwds.get(202)).toBe("/Users/me/dev/other");

    const meta = extractHtmlHeadMeta(
      '<html><head><title>Ramul &amp; Friends</title><link rel="shortcut icon" href="/favicon.svg"></head></html>',
      "http://127.0.0.1:4317/",
    );
    expect(meta).toEqual({ title: "Ramul & Friends", favicon: "http://127.0.0.1:4317/favicon.svg" });
  });

  it("parses Windows netstat TCP listening sockets and process maps cleanly", () => {
    const netstatOut = [
      "",
      "Active Connections",
      "",
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       1234",
      "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       5678",
      "  TCP    127.0.0.1:5173         127.0.0.1:50120        ESTABLISHED     5678",
      "  TCP    192.168.1.25:8080      0.0.0.0:0              LISTENING       9012",
      "  TCP    [::]:4317              [::]:0                 LISTENING       3456",
      "  TCP    [::1]:8000             [::]:0                 LISTENING       5678",
      "  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       1234",
      "  UDP    0.0.0.0:5353           *:*                                    444",
    ].join("\r\n");

    const procNames = new Map<number, string>([
      [1234, "node"],
      [5678, "vite"],
    ]);
    expect(parseWindowsNetstatListening(netstatOut, procNames)).toEqual([
      { pid: 1234, process: "node", host: "127.0.0.1", port: 3000, rawName: "0.0.0.0:3000" },
      { pid: 5678, process: "vite", host: "127.0.0.1", port: 5173, rawName: "127.0.0.1:5173" },
      { pid: 3456, process: "process", host: "[::1]", port: 4317, rawName: "[::]:4317" },
      { pid: 5678, process: "vite", host: "[::1]", port: 8000, rawName: "[::1]:8000" },
    ]);

    // Single-object PowerShell ConvertTo-Json output
    const singleProc = parseWindowsProcessJson(
      JSON.stringify({
        ProcessId: 1234,
        ParentProcessId: 42,
        Name: "node.exe",
        CommandLine: "node C:\\dev\\app\\server.js",
      }),
    );
    expect(singleProc.get(1234)).toEqual({
      pid: 1234,
      ppid: 42,
      name: "node.exe",
      commandLine: "node C:\\dev\\app\\server.js",
    });

    // Array PowerShell ConvertTo-Json output
    const multiProc = parseWindowsProcessJson(
      JSON.stringify([
        { ProcessId: 1234, Name: "node.exe", CommandLine: "node server.js" },
        { ProcessId: 5678, ParentProcessId: 100, Name: "bun.exe", CommandLine: "bun dev" },
      ]),
    );
    expect(multiProc.get(5678)).toEqual({
      pid: 5678,
      ppid: 100,
      name: "bun.exe",
      commandLine: "bun dev",
    });

    // tasklist CSV fallback
    const csv = ['"node.exe","1234","Console","1","45,120 K"', '"svchost.exe","888","Services","0","12,000 K"'].join(
      "\r\n",
    );
    const taskMap = parseWindowsTasklistCsv(csv);
    expect(taskMap.get(1234)).toBe("node.exe");
    expect(taskMap.get(888)).toBe("svchost.exe");
  });
});

describe("browser tab media playback", () => {
  function setup() {
    const handlers = new Map<string, (win: unknown, ...args: unknown[]) => unknown>();
    const controller = createDesktopBrowserController({
      desktopData: "/tmp/ramulus-browser-test",
      handle: (channel, fn) => handlers.set(channel, fn as (win: unknown, ...args: unknown[]) => unknown),
      isQuitting: () => false,
    });
    controller.registerHandlers();
    const visibility = handlers.get("ramulus:browser-set-visibility")!;
    function openWindow() {
      const webContents = Object.assign(new EventEmitter(), { send: vi.fn() });
      const win = Object.assign(new EventEmitter(), { webContents, isDestroyed: () => false });
      controller.attachWindow(win as never);
      return (id: number, visible?: boolean) => {
        const frame = {
          url: "https://player.example/",
          isDestroyed: () => false,
          detached: false,
          executeJavaScript: vi.fn(async (_code: string) => {}),
        };
        const mainFrame = { ...frame, framesInSubtree: [] as (typeof frame)[] };
        mainFrame.framesInSubtree.push(mainFrame);
        let audible = false;
        const guest = Object.assign(new EventEmitter(), {
          id,
          mainFrame,
          isDestroyed: () => false,
          isCurrentlyAudible: () => audible,
          setWindowOpenHandler: vi.fn(),
          executeJavaScriptInIsolatedWorld: vi.fn(async (_world: number, _scripts: { code: string }[]) => {}),
        });
        webContents.emit("did-attach-webview", {}, guest);
        const show = (value: boolean) => visibility(win, id, value);
        const sound = (value: boolean) => {
          audible = value;
          guest.emit("audio-state-changed", { audible });
        };
        if (visible !== undefined) show(visible);
        return { guest, show, sound, send: webContents.send, pause: guest.executeJavaScriptInIsolatedWorld };
      };
    }
    return { tab: openWindow(), openWindow };
  }

  it("keeps playing across switches and muted previews, then pauses only hidden siblings on sound", () => {
    const { tab, openWindow } = setup();
    const first = tab(1, true);
    const second = tab(2, false);
    const split = tab(3, true);
    const unregistered = tab(4);
    const separate = openWindow()(5, false);
    first.sound(true);
    split.sound(true);
    unregistered.sound(true);
    separate.sound(true);
    first.show(false);
    second.show(true);
    second.guest.emit("media-started-playing");
    expect(second.send).not.toHaveBeenCalledWith("ramulus:browser-media-changed", { guestId: 2, audible: true });
    expect(first.pause).not.toHaveBeenCalled();
    second.sound(true);
    expect(second.send).toHaveBeenLastCalledWith("ramulus:browser-media-changed", { guestId: 2, audible: true });
    expect(first.pause).toHaveBeenCalledOnce();
    expect(split.pause).not.toHaveBeenCalled();
    expect(unregistered.pause).not.toHaveBeenCalled();
    expect(separate.pause).not.toHaveBeenCalled();
    first.sound(false);
    expect(first.send).toHaveBeenLastCalledWith("ramulus:browser-media-changed", { guestId: 1, audible: false });
    first.show(true);
    second.show(false);
    expect(second.pause).not.toHaveBeenCalled();
    first.sound(true);
    expect(second.pause).toHaveBeenCalledOnce();
  });

  it("does not let background sound take over or target a closed or silent tab", () => {
    const { tab } = setup();
    const hidden = tab(1, false);
    const closed = tab(2, false);
    const silent = tab(3, false);
    closed.sound(true);
    hidden.sound(true);
    expect(closed.pause).not.toHaveBeenCalled();
    closed.guest.emit("destroyed");
    tab(4, true).sound(true);
    expect(hidden.pause).toHaveBeenCalledOnce();
    expect(closed.pause).not.toHaveBeenCalled();
    expect(silent.pause).not.toHaveBeenCalled();
  });

  it("still pauses a movie during a quiet passage, but forgets paused and navigated players", () => {
    const { tab } = setup();
    const movie = tab(1, true);
    movie.guest.emit("media-started-playing");
    movie.sound(true);
    movie.show(false);
    movie.sound(false);
    const paused = tab(2, false);
    paused.guest.emit("media-started-playing");
    paused.guest.emit("media-paused");
    const replaced = tab(3, false);
    replaced.guest.emit("media-started-playing");
    replaced.guest.emit("did-navigate");
    tab(4, true).sound(true);
    expect(movie.pause).toHaveBeenCalledOnce();
    expect(paused.pause).not.toHaveBeenCalled();
    expect(replaced.pause).not.toHaveBeenCalled();
  });

  it("pauses playing elements in pages and embedded frames without touching muted media or calls", () => {
    const { tab } = setup();
    const background = tab(1, false);
    background.sound(true);
    const { mainFrame } = background.guest;
    const embed = { ...mainFrame, url: "https://embed.example/", executeJavaScript: vi.fn(async () => {}) };
    mainFrame.framesInSubtree.push(embed);
    tab(2, true).sound(true);
    const code = background.pause.mock.calls[0]![1][0]!.code;
    expect(embed.executeJavaScript).toHaveBeenCalledWith(code);
    const player = { volume: 1, pause: vi.fn() };
    const skip = vi.fn();
    const media = [
      player,
      { volume: 1, muted: true, pause: skip },
      { volume: 0, pause: skip },
      { volume: 1, paused: true, pause: skip },
      { volume: 1, ended: true, pause: skip },
      { volume: 1, srcObject: {}, pause: skip },
    ];
    runInContext(code, createContext({ document: { querySelectorAll: () => media } }));
    expect(player.pause).toHaveBeenCalledOnce();
    expect(skip).not.toHaveBeenCalled();
  });
});

describe("browser webview security boundary", () => {
  it("strips guest preload, enforces sandbox/isolation, validates partition/src, and guards owned guests", async () => {
    const handlers = new Map<string, (win: unknown, ...args: unknown[]) => unknown>();
    const controller = createDesktopBrowserController({
      desktopData: "/tmp/ramulus-browser-test",
      handle: (channel, fn) => handlers.set(channel, fn as (win: unknown, ...args: unknown[]) => unknown),
      isQuitting: () => false,
    });
    controller.registerHandlers();

    const winEvents = new Map<string, (...args: unknown[]) => void>();
    const win = {
      isDestroyed: () => false,
      once: vi.fn(),
      webContents: {
        on: vi.fn((event: string, cb: (...args: unknown[]) => void) => winEvents.set(event, cb)),
        send: vi.fn(),
      },
    };
    controller.attachWindow(win as never);

    const willAttach = winEvents.get("will-attach-webview");
    expect(willAttach).toBeDefined();

    // Legitimate guest attachment: preload must be stripped and security flags forced.
    const preventOk = vi.fn();
    const prefs: Record<string, unknown> = {
      preload: "/evil/preload.js",
      nodeIntegration: true,
      contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      webviewTag: true,
    };
    willAttach?.({ preventDefault: preventOk }, prefs, {
      partition: "persist:ramulus-browser-default",
      src: "https://github.com/anomalyco/opencode",
    });
    expect(preventOk).not.toHaveBeenCalled();
    expect(prefs.preload).toBeUndefined();
    expect(prefs).toMatchObject({
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      backgroundThrottling: true,
      focusOnNavigation: false,
      safeDialogs: true,
      navigateOnDragDrop: false,
      spellcheck: false,
      v8CacheOptions: "code",
    });

    // Invalid partition is rejected.
    const preventBadPartition = vi.fn();
    willAttach?.(
      { preventDefault: preventBadPartition },
      {},
      { partition: "persist:host", src: "https://example.com" },
    );
    expect(preventBadPartition).toHaveBeenCalledOnce();

    // Non-web src is rejected.
    const preventFileSrc = vi.fn();
    willAttach?.(
      { preventDefault: preventFileSrc },
      {},
      { partition: "persist:ramulus-browser-default", src: "file:///etc/passwd" },
    );
    expect(preventFileSrc).toHaveBeenCalledOnce();

    // Guest attachment & ownership check.
    const didAttach = winEvents.get("did-attach-webview");
    const guestEvents = new Map<string, (...args: unknown[]) => void>();
    let popupHandler: ((details: { url: string }) => unknown) | undefined;
    const guest = {
      id: 77,
      isDestroyed: () => false,
      once: vi.fn(),
      on: vi.fn((event: string, cb: (...args: unknown[]) => void) => guestEvents.set(event, cb)),
      setWindowOpenHandler: vi.fn((cb: (details: { url: string }) => unknown) => {
        popupHandler = cb;
      }),
      capturePage: vi.fn(async () => ({
        toDataURL: () => "data:image/png;base64,AA==",
        getSize: () => ({ width: 100, height: 50 }),
      })),
      getZoomFactor: () => 1.25,
      setZoomMode: vi.fn(),
      setBackgroundThrottling: vi.fn(),
      sendInputEvent: vi.fn(),
      isDevToolsOpened: vi.fn(() => false),
      setDevToolsWebContents: vi.fn(),
      openDevTools: vi.fn(),
      closeDevTools: vi.fn(),
      executeJavaScriptInIsolatedWorld: vi.fn(async (_world: number, [{ code }]: [{ code: string }]) =>
        runInContext(code, guestContext),
      ),
    };
    didAttach?.({}, guest);
    expect(guest.setZoomMode).toHaveBeenCalledWith("isolated");

    // Owned-guest visibility IPC always keeps backgroundThrottling enabled (never disables window-wide throttling).
    const setVis = handlers.get("ramulus:browser-set-visibility");
    expect(setVis).toBeDefined();
    setVis?.(win, 77, false);
    setVis?.(win, 77, true);
    expect(guest.setBackgroundThrottling).toHaveBeenCalledWith(true);
    expect(guest.setBackgroundThrottling).not.toHaveBeenCalledWith(false);
    expect(() => setVis?.(win, 999, false)).toThrow("Unknown browser guest");

    // Console error bursts coalesce on a 250ms trailing timer and reset immediately on did-navigate.
    vi.useFakeTimers();
    try {
      const consoleHandler = guestEvents.get("console-message");
      const didNavHandler = guestEvents.get("did-navigate");
      win.webContents.send.mockClear();
      for (let i = 0; i < 20; i += 1) {
        consoleHandler?.({}, 3, `err-${i}`);
      }
      expect(win.webContents.send).not.toHaveBeenCalledWith("ramulus:browser-error-count", expect.anything());
      vi.advanceTimersByTime(260);
      expect(win.webContents.send).toHaveBeenCalledWith("ramulus:browser-error-count", {
        guestId: 77,
        errors: 20,
        warnings: 0,
      });
      win.webContents.send.mockClear();
      didNavHandler?.({}, "https://example.com/next");
      expect(win.webContents.send).toHaveBeenCalledWith("ramulus:browser-error-count", {
        guestId: 77,
        errors: 0,
        warnings: 0,
      });
    } finally {
      vi.useRealTimers();
      win.webContents.send.mockClear();
    }

    // DevTools host webview is permitted ONLY for about:blank on persist:ramulus-devtools
    const preventDtOk = vi.fn();
    willAttach?.({ preventDefault: preventDtOk }, {}, { partition: "persist:ramulus-devtools", src: "about:blank" });
    expect(preventDtOk).not.toHaveBeenCalled();
    const preventDtBadSrc = vi.fn();
    willAttach?.(
      { preventDefault: preventDtBadSrc },
      {},
      { partition: "persist:ramulus-devtools", src: "https://evil.example" },
    );
    expect(preventDtBadSrc).toHaveBeenCalledOnce();

    const dtGuest = {
      id: 88,
      isDestroyed: () => false,
      once: vi.fn(),
      on: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    };
    didAttach?.({}, dtGuest);
    expect(handlers.get("ramulus:browser-devtools")?.(win, 77, "open", { devToolsGuestId: 88 })).toBe(true);
    expect(guest.setDevToolsWebContents).toHaveBeenCalledWith(dtGuest);
    expect(guest.openDevTools).toHaveBeenCalledWith({ mode: "detach", activate: false });

    // Popups are always denied and valid HTTP(S) links are forwarded to the owning window.
    expect(popupHandler?.({ url: "https://example.com/docs" })).toEqual({ action: "deny" });
    expect(win.webContents.send).toHaveBeenCalledWith("ramulus:browser-open-tab", {
      guestId: 77,
      url: "https://example.com/docs",
    });
    expect(popupHandler?.({ url: "file:///etc/passwd" })).toEqual({ action: "deny" });
    expect(win.webContents.send).toHaveBeenCalledTimes(1);

    // Non-HTTP(S) guest navigation is blocked.
    const preventNav = vi.fn();
    guestEvents.get("will-navigate")?.({ preventDefault: preventNav }, "javascript:alert(1)");
    expect(preventNav).toHaveBeenCalledOnce();

    const bind = handlers.get("ramulus:browser-bind-session");
    expect(() => bind?.(win, 999, null)).not.toThrow();
    expect(() => bind?.(win, 999, "other")).toThrow("Unknown browser guest");
    const targetEvents = new Map<string, (...args: unknown[]) => void>();
    const target = {
      ...win,
      webContents: {
        ...win.webContents,
        on: (name: string, callback: (...args: unknown[]) => void) => targetEvents.set(name, callback),
      },
    };
    const recipient = { ...guest, id: 91, on: vi.fn(), setWindowOpenHandler: vi.fn() };
    controller.attachWindow(target as never);
    targetEvents.get("did-attach-webview")?.({}, recipient);
    bind?.(win, 77, "controlled");
    expect(() => bind?.(target, 91, "controlled")).toThrow("Browser session in use");
    const failed = controller.reserveSessions(win as never, target as never, ["controlled"]);
    expect(failed.ready()).toBe(false);
    bind?.(target, 91, "controlled");
    expect(failed.ready()).toBe(true);
    expect(controller.getBoundGuest("controlled")).toBe(guest);
    failed.release(false);
    bind?.(target, 91, null);
    expect(controller.getBoundGuest("controlled")).toBe(guest);
    const success = controller.reserveSessions(win as never, target as never, ["controlled"]);
    bind?.(target, 91, "controlled");
    success.release(true);
    bind?.(win, 77, null);
    expect(controller.getBoundGuest("controlled")).toBe(recipient);
    // Owned guest succeeds; foreign guest id is rejected.
    const captureHandler = handlers.get("ramulus:browser-capture");
    await expect(captureHandler?.(win, 77, undefined)).resolves.toEqual({
      dataUrl: "data:image/png;base64,AA==",
      width: 100,
      height: 50,
    });
    await expect(Promise.resolve().then(() => captureHandler?.(win, 999, undefined))).rejects.toThrow(
      "Unknown browser guest",
    );
    await captureHandler?.(win, 77, { x: -10, y: 20, width: 50, height: 50 });
    expect(guest.capturePage).toHaveBeenLastCalledWith({ x: 0, y: 25, width: 50, height: 63 });
    handlers.get("ramulus:browser-wheel")?.(win, 77, 12, 24, 0, 32);
    expect(guest.sendInputEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "mouseWheel", x: 15, y: 30, deltaY: -32 }),
    );
    await expect(handlers.get("ramulus:browser-measure-locked")?.(win, 999, 0)).rejects.toThrow(
      "Unknown browser guest",
    );
    expect(guest.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();

    const body = { tagName: "BODY", nodeType: 1, parentElement: null, children: [], isConnected: true };
    const rect = { x: 10, y: 25, width: 40, height: 30 };
    const getComputedStyleSpy = vi.fn(() => ({ fontSize: "14px" }));
    const button = {
      id: "go",
      tagName: "BUTTON",
      nodeType: 1,
      parentElement: body,
      isConnected: true,
      textContent: "Submit",
      outerHTML: '<button id="go">Submit</button>',
      getBoundingClientRect: () => rect,
      getAttribute: () => null,
    };
    const elementFromPoint = vi.fn<() => typeof body | typeof button>(() => button);
    const guestContext = createContext({
      document: { body, elementFromPoint },
      getComputedStyle: getComputedStyleSpy,
    });
    const warm = handlers.get("ramulus:browser-warm-inspector");
    const hover = handlers.get("ramulus:browser-inspect-hover");
    const inspect = handlers.get("ramulus:browser-inspect-at");
    const measure = handlers.get("ramulus:browser-measure-locked");

    // Pre-warm + fast hover path never calls getComputedStyle and short-circuits repeat hovers on same element
    await warm?.(win, 77);
    await expect(hover?.(win, 77, 10, 25)).resolves.toEqual({ tagName: "button", selector: "#go", rect });
    expect(getComputedStyleSpy).not.toHaveBeenCalled();
    await expect(hover?.(win, 77, 11, 25)).resolves.toMatchObject({ selector: "#go", unchanged: true });
    expect(getComputedStyleSpy).not.toHaveBeenCalled();

    // Lazy cachedHover resolves full element details on demand
    await expect(inspect?.(win, 77, { cachedHover: true })).resolves.toMatchObject({
      selector: "#go",
      text: "Submit",
      styles: expect.objectContaining({ fontSize: "14px" }),
    });
    expect(getComputedStyleSpy).toHaveBeenCalledTimes(1);

    await expect(inspect?.(win, 77, { x: 10, y: 25, lock: true })).resolves.toMatchObject({ selector: "#go", rect });
    elementFromPoint.mockReturnValue(body);
    rect.y = 6;
    await expect(measure?.(win, 77, 0)).resolves.toEqual({ ...rect, y: 6 });
    button.isConnected = false;
    await expect(measure?.(win, 77, 0)).resolves.toBeNull();
  });
});
