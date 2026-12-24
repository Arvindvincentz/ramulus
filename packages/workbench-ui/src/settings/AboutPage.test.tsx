// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { createI18n, type Locale, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { type WorkbenchPlatform, webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { hasMobileUpdateAttention, hasWebUpdateAttention, UpdateNotice } from "../shell/UpdateNotice.tsx";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { hydrateFileSession, resetFileSessionsForTest, setFileDraft } from "../workbench/model/file-sessions.ts";
import { AboutPage } from "./AboutPage.tsx";

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-kb-open");
  resetFileSessionsForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function AboutHarness({
  locale,
  platform,
  floating = false,
  slot = null,
}: {
  locale: Locale;
  platform: WorkbenchPlatform;
  floating?: boolean;
  slot?: HTMLSpanElement | null;
}) {
  const i18n = createI18n(locale);
  const rawClient = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(rawClient, { reconnectDelayMs: 10 });
  const ui = createUiStore(null);

  useEffect(() => {
    store.start();
    return () => {
      store.stop();
      rawClient.dispose();
    };
  }, [rawClient, store]);

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform,
      dests: { workbench: workbenchDest() } as ShellApi["dests"],
      t: (k, values) => translate(i18n, k, values),
      actions: createWorkbenchActions,
    });
    return (
      <ShellContext.Provider value={api}>
        {floating ? <UpdateNotice placement="floating" slot={slot} /> : <AboutPage />}
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  return (
    <I18nProvider i18n={i18n}>
      <UiContext.Provider value={ui}>
        <HostProvider store={store}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </HostProvider>
      </UiContext.Provider>
    </I18nProvider>
  );
}

describe("AboutPage official cross-links", () => {
  it("shows installed and available mobile versions with separate download and website controls", () => {
    const openUpdate = vi.fn(async () => {});
    const state = {
      state: "available" as const,
      currentVersion: "1.2.3",
      availableVersion: "1.2.4",
      checkedAt: Date.now(),
      channel: "stable" as const,
      source: "download" as const,
      releaseSummary: null,
      deferred: false,
    };
    const mobileUpdates = {
      getState: () => state,
      subscribe: () => () => {},
      check: vi.fn(async () => state),
      openUpdate,
      openWebsite: vi.fn(),
      defer: vi.fn(),
      skip: vi.fn(),
    };
    render(<AboutHarness locale="zh-CN" platform={{ ...webPlatform(), kind: "mobile", mobileUpdates }} />);

    expect(screen.getByText("v1.2.3")).toBeTruthy();
    expect(screen.getByText("v1.2.4")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "跳过此版本" }));
    expect(mobileUpdates.skip).toHaveBeenCalledOnce();
    expect(mobileUpdates.defer).not.toHaveBeenCalled();
    expect(hasMobileUpdateAttention({ ...state, deferred: true, skipped: true })).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "下载" }));
    expect(openUpdate).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "官网下载页" }));
    expect(mobileUpdates.openWebsite).toHaveBeenCalledOnce();
  });

  it("keeps a paused APK cancellable and separates installation from viewing the saved file", async () => {
    const state = {
      state: "available" as const,
      currentVersion: "1.2.3-nightly.7",
      availableVersion: "1.2.3-nightly.8",
      channel: "nightly" as const,
      source: "download" as const,
      releaseSummary: null,
      deferred: false,
    };
    const running = {
      ...state,
      download: { phase: "downloading" as const, bytes: 100, total: 100, stalled: false, waiting: true },
    };
    const mobileUpdates = {
      getState: () => running,
      subscribe: () => () => {},
      check: vi.fn(async () => state),
      openUpdate: vi.fn(async () => {}),
      openWebsite: vi.fn(),
      cancelDownload: vi.fn(async () => {}),
      showDownloads: vi.fn(async () => {}),
      defer: vi.fn(),
    };
    const view = render(<AboutHarness locale="zh-CN" platform={{ ...webPlatform(), kind: "mobile", mobileUpdates }} />);
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("99");
    expect(screen.getByText("系统将在稍后自动重试。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "安装更新" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(mobileUpdates.cancelDownload).toHaveBeenCalledOnce();
    const ready = { ...state, download: { phase: "ready" as const, name: "update.apk" } };
    view.rerender(
      <AboutHarness
        locale="zh-CN"
        platform={{ ...webPlatform(), kind: "mobile", mobileUpdates: { ...mobileUpdates, getState: () => ready } }}
      />,
    );
    expect(screen.getByText(/update\.apk/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开下载目录" }));
    expect(mobileUpdates.showDownloads).toHaveBeenCalledOnce();
    expect(mobileUpdates.openUpdate).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "安装更新" }));
    });
    expect(mobileUpdates.openUpdate).toHaveBeenCalledOnce();
  });

  it("keeps the system downloads and website available when the manifest check fails", () => {
    const openUpdate = vi.fn(async () => {});
    const state = {
      state: "error" as const,
      currentVersion: "1.2.3",
      checkedAt: Date.now(),
      channel: "stable" as const,
    };
    const mobileUpdates = {
      getState: () => state,
      subscribe: () => () => {},
      check: vi.fn(async () => state),
      openUpdate,
      openWebsite: vi.fn(),
      showDownloads: vi.fn(async () => {}),
      defer: vi.fn(),
    };
    render(<AboutHarness locale="zh-CN" platform={{ ...webPlatform(), kind: "mobile", mobileUpdates }} />);

    fireEvent.click(screen.getByRole("button", { name: "打开下载目录" }));
    expect(mobileUpdates.showDownloads).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "官网下载页" }));
    expect(mobileUpdates.openWebsite).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
  });

  it("distinguishes installed Web notes from a newer waiting release and links to the source range", () => {
    const openExternal = vi.fn();
    const webRelease = {
      version: "2026.12.12.1",
      revision: "a".repeat(40),
      previous: "b".repeat(40),
      level: "feature" as const,
      notes: [{ en: "Installed change", "zh-CN": "当前版本的改进" }],
    };
    const hosted = {
      ...webRelease,
      version: "2026.12.13.1",
      previous: webRelease.revision,
      revision: "c".repeat(40),
      level: "quiet" as const,
      notes: [{ en: "Pending change", "zh-CN": "新版本的改进" }],
    };
    const status = {
      state: "ready" as const,
      release: { version: hosted.version, summary: "Pending change", important: false, hosted },
    };
    const webUpdates = {
      getState: () => status,
      subscribe: () => () => {},
      check: vi.fn(),
      defer: vi.fn(),
      apply: vi.fn(),
    };
    render(<AboutHarness locale="zh-CN" platform={{ ...webPlatform(), openExternal, webRelease, webUpdates }} />);
    expect(screen.getByText("v2026.12.12.1")).toBeTruthy();
    expect(screen.getByText(/ · aaaaaaaa$/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: translate(createI18n("zh-CN"), "updater.later") })).toBeNull();
    expect(screen.getByText("v2026.12.13.1")).toBeTruthy();
    expect(screen.getByText("新版本的改进")).toBeTruthy();
    const t = (key: "wb.viewChanges" | "about.changelogOpen") => translate(createI18n("zh-CN"), key);
    fireEvent.click(screen.getByRole("button", { name: t("wb.viewChanges") }));
    expect(openExternal).toHaveBeenCalledWith(
      `https://github.com/ramulus-ai/ramulus/compare/${hosted.previous}...${hosted.revision}`,
    );
    fireEvent.click(screen.getByRole("button", { name: t("about.changelogOpen") }));
    expect(screen.getByText("当前版本的改进")).toBeTruthy();
  });

  it.each([
    ["quiet", false, false],
    ["feature", false, true],
    ["important", false, true],
    ["important", true, false],
  ] as const)("shows the %s floating Web notice when appropriate (deferred %s)", (level, deferred, visible) => {
    const hosted = {
      version: "2026.12.13.2",
      previous: "a".repeat(40),
      revision: "b".repeat(40),
      level,
      notes: [
        { en: "Changed connection handling", "zh-CN": "改进了连接处理" },
        { en: "New shortcut", "zh-CN": "新快捷键" },
      ],
    };
    const state = {
      state: "ready" as const,
      deferred,
      release: { version: hosted.version, summary: "", important: level === "important", hosted },
    };
    const webUpdates = {
      getState: () => state,
      subscribe: () => () => {},
      check: vi.fn(),
      defer: vi.fn(),
      apply: vi.fn(),
    };
    expect(hasWebUpdateAttention(state)).toBe(visible);
    render(<AboutHarness locale="en" floating platform={{ ...webPlatform(), webUpdates }} />);
    expect(!!screen.queryByText(hosted.notes[0]!.en)).toBe(visible);
    if (!visible) return;
    expect(document.querySelector(".update-notice")?.hasAttribute("data-important")).toBe(level === "important");
    const details = screen.getByText("Release notes").closest("details");
    expect(details?.open).toBe(false);
    fireEvent.click(screen.getByText("Release notes"));
    expect(details?.contains(screen.getByText("New shortcut"))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Refresh now" }));
    expect(webUpdates.apply).toHaveBeenCalledOnce();
  });

  it("keeps a deferred release actionable and opens the notes for the waiting build", () => {
    const openExternal = vi.fn();
    const apply = vi.fn();
    const status = {
      state: "ready" as const,
      deferred: true,
      release: { version: "1.5.2-beta.3", summary: "Restore reconnect", important: true },
    };
    const webUpdates = { getState: () => status, subscribe: () => () => {}, check: vi.fn(), defer: vi.fn(), apply };
    render(<AboutHarness locale="en" platform={{ ...webPlatform(), openExternal, webUpdates }} />);
    expect(screen.getByText("Restore reconnect")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Release notes" }));
    expect(openExternal).toHaveBeenCalledWith("https://github.com/ramulus-ai/ramulus/releases/tag/v1.5.2-beta.3");
    act(() => {
      hydrateFileSession("ws", { path: "draft", text: "", version: "1", size: 0, truncated: false });
      setFileDraft("ws", "draft", "unsaved");
    });
    expect(screen.getByText("Save your file edits before updating.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Refresh now" }));
    expect(apply).not.toHaveBeenCalled();
    act(() => setFileDraft("ws", "draft", ""));
    fireEvent.click(screen.getByRole("button", { name: "Refresh now" }));
    expect(apply).toHaveBeenCalledOnce();
  });

  it("opens canonical ramulus.dev, docs, cloud, ramulus.app, GitHub, and legal links in English", () => {
    const openExternal = vi.fn();
    render(<AboutHarness locale="en" platform={{ ...webPlatform(), kind: "desktop", openExternal }} />);

    fireEvent.click(screen.getByRole("button", { name: /Official website.*ramulus\.dev/i }));
    fireEvent.click(screen.getByRole("button", { name: /Documentation.*ramulus\.dev\/docs/i }));
    fireEvent.click(screen.getByRole("button", { name: /Ramulus Cloud.*ramulus\.dev\/cloud/i }));
    fireEvent.click(screen.getByRole("button", { name: /Web workbench.*ramulus\.app/i }));
    fireEvent.click(screen.getByRole("button", { name: /GitHub.*github\.com/i }));
    fireEvent.click(screen.getByRole("button", { name: "Security" }));
    fireEvent.click(screen.getByRole("button", { name: "Privacy" }));
    fireEvent.click(screen.getByRole("button", { name: "Terms" }));

    expect(openExternal).toHaveBeenNthCalledWith(1, "https://ramulus.dev");
    expect(openExternal).toHaveBeenNthCalledWith(2, "https://ramulus.dev/docs/");
    expect(openExternal).toHaveBeenNthCalledWith(3, "https://ramulus.dev/cloud/");
    expect(openExternal).toHaveBeenNthCalledWith(4, "https://ramulus.app");
    expect(openExternal).toHaveBeenNthCalledWith(5, "https://github.com/ramulus-ai/ramulus");
    expect(openExternal).toHaveBeenNthCalledWith(6, "https://ramulus.dev/security/");
    expect(openExternal).toHaveBeenNthCalledWith(7, "https://ramulus.dev/privacy/");
    expect(openExternal).toHaveBeenNthCalledWith(8, "https://ramulus.dev/terms/");
  });

  it("localizes ramulus.dev links for Simplified Chinese", () => {
    const openExternal = vi.fn();
    render(<AboutHarness locale="zh-CN" platform={{ ...webPlatform(), kind: "desktop", openExternal }} />);

    fireEvent.click(screen.getByRole("button", { name: /官方网站.*ramulus\.dev/i }));
    fireEvent.click(screen.getByRole("button", { name: /文档.*ramulus\.dev\/docs/i }));
    fireEvent.click(screen.getByRole("button", { name: /Ramulus 云服务.*ramulus\.dev\/cloud/i }));
    fireEvent.click(screen.getByRole("button", { name: "安全说明" }));

    expect(openExternal).toHaveBeenNthCalledWith(1, "https://ramulus.dev/zh-CN/");
    expect(openExternal).toHaveBeenNthCalledWith(2, "https://ramulus.dev/zh-CN/docs/");
    expect(openExternal).toHaveBeenNthCalledWith(3, "https://ramulus.dev/zh-CN/cloud/");
    expect(openExternal).toHaveBeenNthCalledWith(4, "https://ramulus.dev/zh-CN/security/");
  });

  it("shows Nightly build details, a fixed updater channel and separate installer links", async () => {
    const openExternal = vi.fn();
    const prefs = {
      closeToTray: false,
      launchAtLogin: false,
      quickEntryShortcut: "",
      updateChannel: "stable" as const,
      updateMode: "notify" as const,
      updatePausedUntil: 0,
    };
    const desktop = {
      getPreferences: vi.fn(async () => prefs),
      setPreferences: vi.fn(async () => ({ prefs })),
      updater: {
        status: vi.fn(async () => ({
          state: "idle" as const,
          currentVersion: "0.1.3-nightly.8",
          channel: "nightly" as const,
        })),
        onStatus: vi.fn(() => () => {}),
      },
    } as unknown as NonNullable<WorkbenchPlatform["desktop"]>;
    const platform = {
      ...webPlatform(),
      kind: "desktop" as const,
      distribution: "nightly" as const,
      buildSha: "a".repeat(40),
      buildDate: "2026-12-13T03:23:00.000Z",
      buildSummary: "Improve Nightly pairing",
      desktop,
      openExternal,
    };
    render(<AboutHarness locale="en" platform={platform} />);

    expect(await screen.findByText(/v0\.1\.3-nightly\.8/)).toBeTruthy();
    expect(screen.getByText("a".repeat(40))).toBeTruthy();
    expect(screen.getByText("Improve Nightly pairing")).toBeTruthy();
    expect(screen.getByText(/Install ramulus-nightly & ramulus-computer-nightly/)).toBeTruthy();
    expect(screen.getByText(/from any browser at nightly\.ramulus\.app/)).toBeTruthy();
    expect(screen.getByText(/UTC/)).toBeTruthy();
    expect(screen.getByText(/This Host does not report compatibility details yet/)).toBeTruthy();
    const nightlyInstaller = await screen.findByRole("button", { name: "Ramulus Nightly" });
    expect(screen.queryByText("Beta")).toBeNull();

    fireEvent.click(nightlyInstaller);
    expect(openExternal).toHaveBeenCalledWith("https://releases.ramulus.dev/nightly/");
    fireEvent.click(screen.getByRole("button", { name: "Ramulus Stable" }));
    expect(openExternal).toHaveBeenCalledWith("https://ramulus.dev/download/");
    fireEvent.click(screen.getByText("nightly.ramulus.app"));
    expect(openExternal).toHaveBeenCalledWith("https://nightly.ramulus.app");
    fireEvent.click(screen.getByRole("button", { name: createI18n("en").t("updater.notes") }));
    expect(openExternal).toHaveBeenCalledWith(`https://github.com/ramulus-ai/ramulus/commit/${"a".repeat(40)}`);
  });

  it("pauses floating update auto-collapse while the virtual keyboard is open", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const hosted = {
      version: "2026.12.17.1",
      previous: "a".repeat(40),
      revision: "b".repeat(40),
      level: "feature" as const,
      notes: [{ en: "Fresh build ready", "zh-CN": "新版本已就绪" }],
    };
    const state = {
      state: "ready" as const,
      deferred: false,
      release: { version: hosted.version, summary: "", important: false, hosted },
    };
    const slot = document.createElement("span");
    document.body.append(slot);
    const webUpdates = {
      getState: () => state,
      subscribe: () => () => {},
      check: vi.fn(),
      defer: vi.fn(),
      apply: vi.fn(),
    };
    try {
      document.documentElement.setAttribute("data-kb-open", "true");
      render(<AboutHarness locale="en" platform={{ ...webPlatform(), webUpdates }} floating slot={slot} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(25_000);
      });
      expect(screen.getByText("Fresh build ready")).toBeTruthy();

      await act(async () => {
        document.documentElement.removeAttribute("data-kb-open");
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(screen.queryByText("Fresh build ready")).toBeNull();
      expect(slot.querySelector(".update-entry")).toBeTruthy();
    } finally {
      slot.remove();
    }
  });
});

it("lets a Nightly APK user opt out of background downloads", () => {
  const state = { state: "current" as const, currentVersion: "1.0.0-nightly.3", channel: "nightly" as const };
  const mobileUpdates = {
    getState: () => state,
    subscribe: () => () => {},
    autoDownload: () => true,
    setAutoDownload: vi.fn(),
    check: vi.fn(),
    openUpdate: vi.fn(),
    openWebsite: vi.fn(),
    defer: vi.fn(),
  };
  render(
    <AboutHarness
      locale="zh-CN"
      platform={{ ...webPlatform(), kind: "mobile", distribution: "nightly", mobileUpdates }}
    />,
  );
  expect(screen.getByText(/非计费网络/)).toBeTruthy();
  fireEvent.click(screen.getByText("有更新时提醒"));
  expect(mobileUpdates.setAutoDownload).toHaveBeenCalledWith(false);
});

it("persists direct interface patch preferences separately from APK downloads", async () => {
  const frontendPatches = {
    status: vi.fn(async () => ({ enabled: true })),
    setEnabled: vi.fn(async ({ enabled }: { enabled: boolean }) => ({ enabled })),
  };
  render(<AboutHarness locale="zh-CN" platform={{ ...webPlatform(), kind: "mobile", frontendPatches }} />);
  const option = await screen.findByRole("switch", { name: "自动更新界面" });
  await act(async () => {
    await Promise.resolve();
  });
  expect(option.getAttribute("aria-checked")).toBe("true");
  await act(async () => {
    fireEvent.click(option);
  });
  expect(frontendPatches.setEnabled).toHaveBeenCalledWith({ enabled: false });
  expect(option.getAttribute("aria-checked")).toBe("false");
  expect(screen.queryByText("有更新时提醒")).toBeNull();
});
