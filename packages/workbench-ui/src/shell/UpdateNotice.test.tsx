// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { createI18n, type Locale, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { type DesktopUpdateStatus, type WorkbenchPlatform, webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { UpdateNotice } from "./UpdateNotice.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function UpdateHarness({ locale, platform }: { locale: Locale; platform: WorkbenchPlatform }) {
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
      t: (key, values) => translate(i18n, key, values),
      actions: createWorkbenchActions,
    });
    return (
      <ShellContext.Provider value={api}>
        <UpdateNotice placement="floating" />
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

function nightlyPlatform(
  options: {
    openExternal?: (url: string) => void;
    result?: "pending" | "success" | "unchanged" | "unexpected" | "unknown";
  } = {},
) {
  const sourceSha = "a".repeat(40);
  const targetSha = "b".repeat(40);
  const attempt = {
    result: options.result ?? "unchanged",
    source: { version: "1.2.3-nightly.3", sha: sourceSha, channel: "nightly" as const, architecture: "darwin-arm64" },
    target: { version: "1.2.3-nightly.4", sha: targetSha, channel: "nightly" as const, architecture: "darwin-arm64" },
    validatedDigest: { sha256: "c".repeat(64), sha512: Buffer.alloc(64, 4).toString("base64") },
    attemptedAt: 100,
    completedAt: 200,
    message: "更新未生效。请重新检查后重试。",
  };
  const next = {
    state: "available" as const,
    currentVersion: "1.2.3-nightly.3",
    availableVersion: "1.2.3-nightly.4",
    availableBuildSha: targetSha,
    channel: "nightly" as const,
    urgency: "normal" as const,
    shouldNotify: false,
    upgradeAttempt: attempt,
  };
  const check = vi.fn(async () => next);
  const download = vi.fn(async () => ({ ...next, state: "downloaded" as const }));
  const desktop = {
    updater: {
      status: vi.fn(async () => ({ ...next, state: "idle" as const, availableVersion: null })),
      check,
      download,
      install: vi.fn(async () => true),
      dismiss: vi.fn(),
      onStatus: vi.fn(() => () => {}),
    },
  } as unknown as NonNullable<WorkbenchPlatform["desktop"]>;
  return {
    platform: {
      ...webPlatform(),
      kind: "desktop" as const,
      distribution: "nightly" as const,
      buildSha: sourceSha,
      desktop,
      ...(options.openExternal ? { openExternal: options.openExternal } : {}),
    },
    attempt,
    check,
    download,
  };
}

describe("Desktop Nightly update notice", () => {
  it("keeps progress on reconnect and offers a fresh check after verification fails", async () => {
    const fixture = nightlyPlatform();
    const updater = fixture.platform.desktop.updater;
    let publish: (status: DesktopUpdateStatus) => void = () => {};
    updater.onStatus = (listener) => {
      publish = listener;
      return () => {};
    };
    const status = {
      channel: "nightly",
      currentVersion: "1.2.3-nightly.3",
      availableVersion: "1.2.3-nightly.4",
      state: "downloading",
      progressPercent: 34,
      downloadBytes: 194000000,
    } as const;
    render(<UpdateHarness locale="zh-CN" platform={fixture.platform} />);
    act(() => publish({ ...status, downloadPhase: "retrying" }));
    expect(screen.getByText("正在重新连接…")).toBeTruthy();
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("34");
    act(() => publish({ ...status, downloadPhase: "verifying", progressPercent: 100 }));
    expect(screen.getByText("正在校验安装包")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText("下载期间可以继续工作。")).toBeNull();
    act(() => publish({ ...status, state: "available", downloadFailed: true, downloadFailure: "verification" }));
    expect(screen.getByRole("alert").textContent).toContain("安装包校验失败");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    });
    expect(fixture.check).toHaveBeenCalledOnce();
    expect(fixture.download).not.toHaveBeenCalled();
    act(() =>
      publish({
        ...status,
        state: "available",
        downloadFailed: true,
        downloadFailure: "unavailable",
        message: "此更新已不可用。",
      }),
    );
    expect(screen.getByRole("alert").textContent).toContain("此更新已不可用");
    expect(screen.getByRole("button", { name: "检查更新" })).toBeTruthy();
    act(() => publish({ ...status, state: "available", downloadFailed: true, downloadFailure: "network" }));
    expect(screen.getByText("网络连接异常")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /重试/ }));
    });
    expect(fixture.download).toHaveBeenCalledWith("nightly", status.availableVersion);
    const restored = { ...status, state: "available", transfer: { transferred: 67108864, total: 194040386 } } as const;
    act(() => publish({ ...restored, downloadFailed: true, downloadFailure: "network" }));
    expect(screen.getByRole("alert").textContent).toBe("已保留 67.1 MB，还需下载 126.9 MB。");
    act(() => publish(restored));
    expect(screen.getByText("已保留 67.1 MB，还需下载 126.9 MB。")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "继续下载" }));
    });
    expect(fixture.download).toHaveBeenCalledTimes(2);
    expect(fixture.download).toHaveBeenLastCalledWith("nightly", status.availableVersion);
  });

  it("shows failed startup confirmation, links to the immutable SHA comparison, and permits manual recovery", async () => {
    const openExternal = vi.fn();
    const fixture = nightlyPlatform({ openExternal });
    fixture.attempt.message = "The update did not take effect. Check again to retry.";
    render(<UpdateHarness locale="en" platform={fixture.platform} />);

    expect((await screen.findByRole("alert")).textContent).toBe(
      "The update did not take effect. Check again to retry.",
    );
    expect(screen.getByText("v1.2.3-nightly.4")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Release notes" }));
    expect(openExternal).toHaveBeenCalledWith(
      `https://github.com/ramulus-ai/ramulus/compare/${fixture.attempt.source.sha}...${fixture.attempt.target.sha}`,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });
    expect(fixture.check).toHaveBeenCalledOnce();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });
    expect(fixture.download).toHaveBeenCalledWith("nightly", "1.2.3-nightly.4");
  });

  it("uses the commit link for a same-SHA rebuild and rejects an unsafe SHA", async () => {
    const openExternal = vi.fn();
    const fixture = nightlyPlatform({ openExternal });
    const sameSha = {
      ...fixture.attempt,
      target: { ...fixture.attempt.target, sha: fixture.attempt.source.sha },
    };
    const samePlatform = {
      ...fixture.platform,
      desktop: {
        ...fixture.platform.desktop!,
        updater: {
          ...fixture.platform.desktop!.updater,
          status: vi.fn(async () => ({
            state: "idle" as const,
            currentVersion: sameSha.source.version,
            channel: "nightly" as const,
            upgradeAttempt: sameSha,
          })),
        },
      },
    };
    render(<UpdateHarness locale="zh-CN" platform={samePlatform} />);
    expect((await screen.findByRole("alert")).textContent).toContain("更新");
    fireEvent.click(screen.getByRole("button", { name: "查看更新说明" }));
    expect(openExternal).toHaveBeenCalledWith(`https://github.com/ramulus-ai/ramulus/commit/${sameSha.target.sha}`);

    cleanup();
    const unsafePlatform = {
      ...fixture.platform,
      buildSha: "https://untrusted.example",
      desktop: {
        ...fixture.platform.desktop!,
        updater: {
          ...fixture.platform.desktop!.updater,
          status: vi.fn(async () => ({
            state: "idle" as const,
            currentVersion: "1.2.3-nightly.3",
            channel: "nightly" as const,
            upgradeAttempt: {
              ...fixture.attempt,
              source: { ...fixture.attempt.source, sha: "https://untrusted.example" },
              target: { ...fixture.attempt.target, sha: "https://untrusted.example" },
            },
          })),
        },
      },
    };
    render(<UpdateHarness locale="en" platform={unsafePlatform} />);
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Release notes" })).toBeNull();
    expect(openExternal).toHaveBeenCalledTimes(1);
  });
});
