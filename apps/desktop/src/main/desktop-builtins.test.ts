import { trayExecutorLogo } from "@ramulus/workbench-ui/tray-icons";
import { describe, expect, it, vi } from "vitest";
import { parseDesktopDeepLink } from "./deep-links.ts";
import { buildDesktopMenuTemplate } from "./menu.ts";
import { officialFixture } from "./official-update-fixture.ts";
import { buildQuickEntryHtml } from "./quick-entry.ts";
import {
  buildTrayMenuTemplate,
  formatTrayTooltip,
  renderWindowsOverlayBadgePng,
  resolveTrayIconPath,
  resolveTrayVisualState,
} from "./tray.ts";
import { buildTrayPanelHtml, computeTrayPanelPosition } from "./tray-panel.ts";
import { createDesktopUpdaterController, type ElectronAutoUpdaterLike } from "./updater.ts";

// These tests exercise pure helpers without running Electron.
vi.mock("electron", () => ({}));

describe("Desktop tray menu, glass panel, multi-platform icons, Quick Entry HTML, and auto-updater", () => {
  it("formats localized tray tooltip, resolves semantic visual states, and builds dynamic menu items", () => {
    expect(formatTrayTooltip(0)).toBe("Ramulus");
    expect(formatTrayTooltip(-3)).toBe("Ramulus");
    expect(formatTrayTooltip(2)).toBe("Ramulus (2 pending)");
    expect(formatTrayTooltip(3, { locale: "zh-CN", runningCount: 2, dndActive: true })).toBe(
      "Ramulus (3 项待处理 · 2 项运行中 · 免打扰)",
    );

    expect(resolveTrayVisualState({ connection: "offline", attentionCount: 2, runningCount: 1 })).toBe("offline");
    expect(resolveTrayVisualState({ connection: "live", attentionCount: 1, runningCount: 2 })).toBe("attention");
    expect(resolveTrayVisualState({ connection: "live", attentionCount: 0, runningCount: 2 })).toBe("running");
    expect(resolveTrayVisualState({ connection: "live", attentionCount: 0, runningCount: 0 })).toBe("idle");

    const callbacks = {
      onQuickEntry: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
      onCheckForUpdates: vi.fn(),
      onViewUpdate: vi.fn(),
      onTrayAction: vi.fn(),
      onQuit: vi.fn(),
    };

    const idleMenu = buildTrayMenuTemplate({ pendingCount: 0, ...callbacks });
    expect(idleMenu.map((i) => i.label).filter(Boolean)).toEqual([
      "Quick Entry",
      "New Agent",
      "Open Main Window",
      "Mute Notifications (1h)",
      "Do Not Disturb",
      "Settings…",
      "Check for Updates…",
      "Quit Ramulus Desktop",
    ]);

    const readyMenu = buildTrayMenuTemplate({
      pendingCount: 0,
      updateStatus: { state: "downloaded", channel: "stable", currentVersion: "0.1.0", availableVersion: "0.2.0" },
      ...callbacks,
    });
    readyMenu.find((item) => item.label === "View Update (v0.2.0)…")?.click?.({} as never, undefined, {} as never);
    expect(callbacks.onViewUpdate).toHaveBeenCalledOnce();
    expect(callbacks.onCheckForUpdates).not.toHaveBeenCalled();

    const zhMenu = buildTrayMenuTemplate({
      pendingCount: 2,
      runningCount: 1,
      locale: "zh-CN",
      dndActive: true,
      items: [{ id: "n1", kind: "approval", title: "Deploy Prod", agentId: "ag-1" }],
      ...callbacks,
    });
    expect(zhMenu[0]?.label).toBe("2 项待处理 · 1 项运行中");
    expect(zhMenu[0]?.enabled).toBe(false);
    expect(zhMenu.some((i) => i.label === "恢复通知")).toBe(true);

    const approvalItem = zhMenu.find((i) => i.label?.includes("Deploy Prod"));
    approvalItem?.click?.({} as never, undefined, {} as never);
    expect(callbacks.onTrayAction).toHaveBeenCalledWith({ kind: "open-agent", agentId: "ag-1" });

    const quickEntryItem = zhMenu.find((i) => i.label === "快捷输入");
    quickEntryItem?.click?.({} as never, undefined, {} as never);
    expect(callbacks.onQuickEntry).toHaveBeenCalledTimes(1);
  });

  it("resolves dedicated transparent silhouette tray icons on macOS and adaptive icons on Win/Linux", () => {
    const macIdle = resolveTrayIconPath({ platform: "darwin", state: "idle" });
    const macRun = resolveTrayIconPath({ platform: "darwin", state: "running" });
    const macAtt = resolveTrayIconPath({ platform: "darwin", state: "attention" });
    const macOff = resolveTrayIconPath({ platform: "darwin", state: "offline" });
    const winDark = resolveTrayIconPath({ platform: "win32", state: "attention", dark: true });
    const winLight = resolveTrayIconPath({ platform: "win32", state: "idle", dark: false });
    const linuxRun = resolveTrayIconPath({ platform: "linux", state: "running", dark: true });

    expect(macIdle).toMatch(/ramulus-tray-template\.png$/);
    // macOS running state keeps the pure Ramulus silhouette without a hollow ring artifact
    expect(macRun).toMatch(/ramulus-tray-template\.png$/);
    expect(macAtt).toMatch(/ramulus-tray-attention-template\.png$/);
    expect(macOff).toMatch(/ramulus-tray-offline-template\.png$/);
    expect(winDark).toMatch(/ramulus-tray-light-attention\.png$/);
    expect(winLight).toMatch(/ramulus-tray-dark\.png$/);
    expect(linuxRun).toMatch(/ramulus-tray-light-running\.png$/);

    // Windows taskbar overlay badge produces a valid 32x32 PNG
    const badgePng = renderWindowsOverlayBadgePng(7, true);
    expect(badgePng.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(badgePng.readUInt32BE(16)).toBe(32);
    expect(badgePng.readUInt32BE(20)).toBe(32);
  });

  it.each([
    ["en", "Video Studio"],
    ["zh-CN", "视频工作室"],
    ["zh-TW", "影片工作室"],
  ] as const)("opens the same Studio launcher from the %s file menu and both tray surfaces", (locale, label) => {
    const open = vi.fn();
    const menu = buildDesktopMenuTemplate({ platform: "darwin", locale, onAction: vi.fn(), onStudio: open }).flatMap(
      (top) => (Array.isArray(top.submenu) ? top.submenu : []),
    );
    const fileEntry = menu.find((item) => item.label === label);
    expect(fileEntry?.click).toBe(open);
    expect(fileEntry?.accelerator).toBeUndefined();
    const tray = buildTrayMenuTemplate({
      locale,
      pendingCount: 0,
      workbenchClosed: true,
      onStudio: open,
      onQuickEntry: vi.fn(),
      onOpenMainWindow: vi.fn(),
      onOpenSettings: vi.fn(),
      onCheckForUpdates: vi.fn(),
      onQuit: vi.fn(),
    });
    expect(tray.find((item) => item.label === label)?.click).toBe(open);
    const panel = buildTrayPanelHtml({ dark: true, nonce: "studio", transparent: false, locale });
    expect(panel).toContain(`id="lbl-studio">${label}</span>`);
    expect(panel).toContain('dispatch({ kind: "video-studio" })');
  });

  it("renders strict-CSP zero-network Tray Panel and computes clamped multi-platform coordinates", () => {
    const html = buildTrayPanelHtml({
      dark: true,
      nonce: "trayNonce456",
      transparent: false,
      nativeVibrancy: true,
      theme: "ramulus",
    });
    expect(html).toContain('data-appearance="dark"');
    expect(html).toContain('data-theme="ramulus"');
    expect(html).toContain('data-native-vibrancy="true"');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("script-src 'nonce-trayNonce456'");
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain("img-src data:");
    expect(html).toContain('<template id="icon-agent">');
    expect(html).toContain('<template id="icon-bellOff">');
    expect(html).not.toContain("btn-inbox");
    expect(html).not.toContain("open-notifications");
    expect(html).not.toMatch(/https?:\/\//i);
    const trayScript = /<script nonce="trayNonce456">([\s\S]*?)<\/script>/.exec(html);
    expect(trayScript?.[1]).toBeTruthy();
    expect(() => new Function(trayScript?.[1] ?? "")).not.toThrow();

    // macOS top menu bar clamps near right edge without overflowing display workArea
    const macPos = computeTrayPanelPosition({
      anchorBounds: { x: 1380, y: 0, width: 28, height: 24 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
      width: 368,
      height: 360,
      platform: "darwin",
    });
    expect(macPos.x).toBe(1440 - 368 - 8);
    expect(macPos.y).toBe(33);

    // Windows bottom taskbar places popover directly above tray icon
    const winPos = computeTrayPanelPosition({
      anchorBounds: { x: 1200, y: 860, width: 24, height: 40 },
      workArea: { x: 0, y: 0, width: 1440, height: 860 },
      width: 368,
      height: 360,
      platform: "win32",
    });
    expect(winPos.y).toBe(860 - 360 - 8);
  });

  it("uses bundled tray artwork for native executor aliases and falls back for unknown executors", () => {
    const codex = trayExecutorLogo("host~openai-codex");
    expect(codex).toEqual(trayExecutorLogo("codex"));
    expect(codex).toEqual({ src: expect.stringMatching(/^data:image\/svg\+xml,%3Csvg/), mono: false });
    const pi = trayExecutorLogo("pi");
    expect(pi).toEqual(trayExecutorLogo("host~pi-acp"));
    expect(pi).toEqual({ src: expect.stringMatching(/^data:image\/svg\+xml,%3Csvg/), mono: false });
    if (pi && "src" in pi) {
      expect(decodeURIComponent(pi.src)).toContain("#F09082");
      expect(decodeURIComponent(pi.src)).toContain("#4D9ABF");
      expect(decodeURIComponent(pi.src)).toContain("#F1BE58");
    }
    expect(trayExecutorLogo("copilot")).toMatchObject({ mono: true });
    expect(trayExecutorLogo("ramulus")).toEqual({ ramulus: true });
    expect(trayExecutorLogo("unknown-executor")).toBeUndefined();
  });

  it("localizes Desktop Application Menu, Quick Entry HTML, and parses Companion/Plans deep links", () => {
    const zhAppMenu = buildDesktopMenuTemplate({ platform: "darwin", locale: "zh-CN", onAction: vi.fn() });
    expect(zhAppMenu.find((m) => m.label === "文件")).toBeTruthy();

    const html = buildQuickEntryHtml({
      dark: true,
      nonce: "testNonce123",
      transparent: true,
      locale: "zh-CN",
      platform: "darwin",
      voiceDictateShortcut: "⌥⌘V",
    });
    expect(html).toContain('data-appearance="dark"');
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("script-src 'nonce-testNonce123'");
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain("--radius-dialog: 28px");
    expect(html).toContain("随时问 Ramulus 任何事…");
    expect(html).toContain('class="brand-mark"');
    expect(html).not.toContain('class="brand-dot"');
    expect(html).toContain('id="seg-kbd" class="kbd-chip">⇥</kbd>');
    expect(html).toContain('id="voice-kbd" class="kbd-chip" aria-hidden="true">⌥⌘V</kbd>');
    expect(html).toContain('id="voice-bar"');
    expect(html).not.toMatch(/https?:\/\//i);
    const qeScript = /<script nonce="testNonce123">([\s\S]*?)<\/script>/.exec(html);
    expect(qeScript?.[1]).toBeTruthy();
    expect(() => new Function(qeScript?.[1] ?? "")).not.toThrow();

    const winVibrancyHtml = buildQuickEntryHtml({
      dark: false,
      nonce: "winNonce",
      transparent: false,
      nativeVibrancy: true,
      theme: "ramulus",
      locale: "en",
      platform: "win32",
      voiceDictateShortcut: "⌥⌘V",
    });
    expect(winVibrancyHtml).toContain('data-native-vibrancy="true"');
    expect(winVibrancyHtml).toContain('data-theme="ramulus"');
    expect(winVibrancyHtml).toContain('id="seg-kbd" class="kbd-chip">Tab</kbd>');
    expect(winVibrancyHtml).toContain('id="voice-kbd" class="kbd-chip" aria-hidden="true">Ctrl+Alt+V</kbd>');

    expect(parseDesktopDeepLink("ramulus://companion/host-1/companion-9")).toEqual({
      url: "ramulus://companion/host-1/companion-9",
      hostId: "host-1",
      companionId: "companion-9",
    });
    expect(parseDesktopDeepLink("ramulus://plans/sched-42")).toEqual({
      url: "ramulus://plans/sched-42",
      scheduleId: "sched-42",
    });
  });

  it("manages auto-updater lifecycle transitions, channel switching, and dev unsupported fallback", async () => {
    // Unpackaged dev build always reports unsupported without crashing
    const devUpdater = createDesktopUpdaterController({ isPackaged: false, currentVersion: "0.1.0" });
    expect(devUpdater.status().state).toBe("unsupported");
    expect((await devUpdater.check()).state).toBe("unsupported");
    expect(await devUpdater.install()).toBe(false);

    // Packaged build with mocked electron-updater walks full lifecycle
    const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    const quitAndInstall = vi.fn();
    const fixture = officialFixture("0.2.0", true);
    const fakeAutoUpdater: ElectronAutoUpdaterLike = {
      setFeedURL: vi.fn(),
      on(event, listener) {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
      },
      async checkForUpdates() {
        for (const cb of listeners.get("update-available") ?? []) cb(fixture.info);
      },
      async downloadUpdate() {
        for (const cb of listeners.get("download-progress") ?? []) cb({ percent: 48.6 });
        return [fixture.asset.name];
      },
      quitAndInstall,
    };

    const states: string[] = [];
    const onBeforeInstall = vi.fn();
    const prodUpdater = createDesktopUpdaterController({
      ...fixture.options,
      isPackaged: true,
      currentVersion: "0.1.0",
      initialPolicy: { updateChannel: "stable" },
      platform: "win32",
      onStatusChange: (status) => states.push(status.state),
      onBeforeInstall,
      loadAutoUpdater: async () => fakeAutoUpdater,
    });

    expect(prodUpdater.status().state).toBe("idle");
    prodUpdater.setPolicy({ updateChannel: "beta" });
    expect(prodUpdater.status().channel).toBe("beta");

    expect(await prodUpdater.check()).toMatchObject({ state: "available", shouldNotify: true });
    expect(states).not.toContain("downloading");
    expect(prodUpdater.install()).toBe(false);
    const finalStatus = await prodUpdater.download("beta", "0.2.0");
    expect(fakeAutoUpdater.channel).toBe("latest");
    expect(fakeAutoUpdater.allowPrerelease).toBe(false);
    expect(fakeAutoUpdater.allowDowngrade).toBe(false);
    expect(finalStatus).toMatchObject({
      state: "downloaded",
      currentVersion: "0.1.0",
      availableVersion: "0.2.0",
      progressPercent: 100,
      urgency: "normal",
      shouldNotify: true,
      channel: "beta",
    });
    expect(states).toContain("checking");
    expect(states).toContain("available");
    expect(states).toContain("downloading");
    expect(states).toContain("downloaded");

    expect(await prodUpdater.revalidateForInstall()).toBe(true);
    expect(prodUpdater.install()).toBe(true);
    expect(onBeforeInstall).toHaveBeenCalledTimes(1);
    expect(quitAndInstall).toHaveBeenCalledWith(true, true);
  });

  it("respects the background check interval and pause while allowing manual checks and important notices", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-10T00:00:00Z"));
      const hours = (n: number) => n * 60 * 60 * 1000;
      const fixture = officialFixture("0.2.0");
      let releaseName = "v0.2.0";
      let available: ((info: unknown) => void) | undefined;
      const backend: ElectronAutoUpdaterLike = {
        setFeedURL: vi.fn(),
        on(event, listener) {
          if (event === "update-available") available = listener;
        },
        checkForUpdates: vi.fn(async () =>
          available?.({ ...fixture.info, releaseName, ramulusSummary: "Restore reconnect" }),
        ),
        downloadUpdate: vi.fn(async () => [fixture.asset.name]),
        quitAndInstall: vi.fn(),
      };
      const update = createDesktopUpdaterController({
        ...fixture.options,
        isPackaged: true,
        currentVersion: "0.1.0",
        initialPolicy: { updateChannel: "stable", updateMode: "notify" },
        platform: "darwin",
        loadAutoUpdater: async () => backend,
      });
      update.start();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(backend.checkForUpdates).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(update.status()).toMatchObject({ state: "available", shouldNotify: true });
      expect(backend.downloadUpdate).not.toHaveBeenCalled();
      expect(backend.autoInstallOnAppQuit).toBe(false);
      expect(update.installOnQuit()).toBe(false);

      update.setPolicy({ updateChannel: "stable", updateMode: "auto", updatePausedUntil: Date.now() + hours(24) });
      await vi.advanceTimersByTimeAsync(hours(12));
      expect(backend.checkForUpdates).toHaveBeenCalledTimes(1);
      expect(backend.autoInstallOnAppQuit).toBe(false);
      expect(update.installOnQuit()).toBe(false);

      releaseName = "[important] v0.2.0";
      expect(await update.check()).toMatchObject({
        urgency: "important",
        releaseSummary: "Restore reconnect",
        shouldNotify: false,
      });
      expect(backend.downloadUpdate).not.toHaveBeenCalled();
      expect((await update.download("stable", "0.2.0")).state).toBe("downloaded");
      expect(update.dismiss().shouldNotify).toBe(false);
      update.setPolicy({ updateChannel: "stable", updateMode: "manual" });
      await vi.advanceTimersByTimeAsync(hours(48));
      expect(backend.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(backend.autoInstallOnAppQuit).toBe(false);
      expect(update.installOnQuit()).toBe(false);
      update.setPolicy({ updateChannel: "stable", updateMode: "auto" });
      expect(update.installOnQuit()).toBe(false);
      expect(await update.revalidateForInstall()).toBe(true);
      expect(update.install()).toBe(true);
      expect(backend.autoRunAppAfterInstall).toBe(true);
      expect(backend.quitAndInstall).toHaveBeenCalledOnce();
      expect(backend.quitAndInstall).toHaveBeenCalledWith(false, true);
      update.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks the new channel after an older download finishes without installing the older candidate", async () => {
    const fixture = officialFixture("0.2.0-beta.1");
    fixture.options.fetchOfficialManifest
      .mockResolvedValueOnce(fixture.manifest)
      .mockResolvedValue(officialFixture("0.2.0").manifest);
    let signalDownloading!: () => void;
    const downloading = new Promise<void>((resolve) => {
      signalDownloading = resolve;
    });
    let finishDownload!: () => void;
    const download = new Promise<void>((resolve) => {
      finishDownload = resolve;
    });
    let available: ((info: unknown) => void) | undefined;
    const backend: ElectronAutoUpdaterLike = {
      setFeedURL: vi.fn(),
      on(event, listener) {
        if (event === "update-available") available = listener;
      },
      async checkForUpdates() {
        if (this.allowPrerelease) available?.(fixture.info);
      },
      async downloadUpdate() {
        signalDownloading();
        await download;
      },
      quitAndInstall: vi.fn(),
    };
    const update = createDesktopUpdaterController({
      ...fixture.options,
      isPackaged: true,
      currentVersion: "0.1.0",
      initialPolicy: { updateChannel: "beta" },
      loadAutoUpdater: async () => backend,
    });
    await update.check();
    const beta = update.download("beta", "0.2.0-beta.1");
    await downloading;
    update.setPolicy({ updateChannel: "stable" });
    const stable = update.check();
    finishDownload();
    expect(await beta).toMatchObject({ state: "idle", channel: "stable" });
    expect(await stable).toMatchObject({ state: "not_available", channel: "stable" });
    expect(backend.channel).toBe("latest");
    expect(backend.allowPrerelease).toBe(false);
    expect(backend.allowDowngrade).toBe(false);
    expect(update.install()).toBe(false);
    expect(backend.quitAndInstall).not.toHaveBeenCalled();
  });
});
