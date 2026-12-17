// @vitest-environment happy-dom
import { createHostStore, encodeHostInvitation, type InspectedInvitation } from "@ramulus/client";
import type { HostInvitation } from "@ramulus/core";
import { createI18n, type Locale, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { type WorkbenchPlatform, webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { NightlyFirstRun } from "./NightlyFirstRun.tsx";

const FIRST_RUN_STORAGE_KEY = "ramulus.nightly.first-run.v1";

afterEach(() => {
  cleanup();
  localStorage.removeItem(FIRST_RUN_STORAGE_KEY);
});

function NightlyHarness({
  locale,
  platform,
  onUi,
  onApi,
}: {
  locale: Locale;
  platform: WorkbenchPlatform;
  onUi?: (ui: ReturnType<typeof createUiStore>) => void;
  onApi?: (api: ShellApi) => void;
}) {
  const i18n = createI18n(locale);
  const rawClient = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore(rawClient, { reconnectDelayMs: 10 });
  const ui = createUiStore(null);
  onUi?.(ui);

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
    onApi?.(api);
    return (
      <ShellContext.Provider value={api}>
        <StrictMode>
          <NightlyFirstRun />
        </StrictMode>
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

function mobileNightlyPlatform(): WorkbenchPlatform {
  return {
    ...webPlatform(),
    kind: "mobile",
    distribution: "nightly",
    remoteHosts: {
      inspect: async () => {
        throw new Error("Invitation inspection is not part of this test");
      },
      pair: async () => {
        throw new Error("Pairing is not part of this test");
      },
      pending: () => null,
      pendingRotation: () => null,
      resume: async () => {
        throw new Error("Pairing recovery is not part of this test");
      },
      discardPending: async () => {},
      rotate: async () => {},
    },
  };
}

describe("Nightly first-run setup", () => {
  it.each([
    [
      "en",
      "Welcome to Ramulus Nightly",
      "Start with a fresh profile",
      "Import preferences",
      "Connect an existing Host",
      "Choose a fresh profile, import preferences once, or connect a Host. Nightly keeps its own profile; a connected Host remains live shared data.",
    ],
    [
      "zh-CN",
      "欢迎使用 Ramulus Nightly",
      "使用全新配置",
      "导入偏好",
      "连接现有 Host",
      "选择全新配置、一次性导入偏好，或连接 Host。Nightly 使用独立配置；连接后的 Host 仍是实时共享数据。",
    ],
  ] as const)(
    "shows all three choices in %s once under StrictMode on a pairing-capable platform",
    async (locale, title, fresh, importTitle, pair, sub) => {
      render(<NightlyHarness locale={locale} platform={mobileNightlyPlatform()} />);
      expect(await screen.findAllByText(title, { exact: true })).toHaveLength(1);
      expect(screen.getAllByText(sub, { exact: true })).toHaveLength(1);
      expect(screen.getAllByText(fresh, { exact: true })).toHaveLength(1);
      expect(screen.getAllByText(importTitle, { exact: true })).toHaveLength(1);
      expect(screen.getAllByText(pair, { exact: true })).toHaveLength(1);
      expect(screen.getByRole("radio", { name: new RegExp(fresh) })).toBeTruthy();
      expect(screen.getByRole("radio", { name: new RegExp(importTitle) })).toBeTruthy();
      expect(screen.getByRole("radio", { name: new RegExp(pair) })).toBeTruthy();
    },
  );

  it("continues into regular onboarding for a fresh Nightly profile", async () => {
    let ui: ReturnType<typeof createUiStore> | undefined;
    render(
      <NightlyHarness
        locale="en"
        platform={{ ...webPlatform(), distribution: "nightly" }}
        onUi={(state) => (ui = state)}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Start fresh" }));
    await waitFor(() => expect(ui?.getState().onboarding).toBe(true));
    expect(localStorage.getItem(FIRST_RUN_STORAGE_KEY)).toBe("fresh");
  });

  it("sends the preference import choice to Sync & data", async () => {
    const platform = { ...webPlatform(), distribution: "nightly" as const };
    let ui: ReturnType<typeof createUiStore> | undefined;
    render(<NightlyHarness locale="en" platform={platform} onUi={(state) => (ui = state)} />);
    fireEvent.click(await screen.findByRole("radio", { name: /Import preferences/ }));
    fireEvent.click(screen.getByRole("button", { name: "Open preference import" }));
    await waitFor(() => expect(ui?.getState().settings).toBe("data"));
    expect(ui?.getState().settingsTarget).toBe("set.backup.import");
    expect(localStorage.getItem(FIRST_RUN_STORAGE_KEY)).toBe("import");
  });

  it("opens remote pairing on a fresh mobile profile and confirms live access before pairing", async () => {
    const invitation: HostInvitation = {
      id: "nightly-invite",
      code: "A".repeat(43),
      hostId: "host-a",
      dataEpoch: "epoch-1",
      publicKey: "MCowBQYDK2VwAyEAabcd1234EFGH5678ijkl9012MNOP3456qrst7890",
      routes: [{ kind: "lan", origin: "https://192.168.1.42:4317" }],
      expiresAt: Date.now() + 10 * 60_000,
    };
    const inspected: InspectedInvitation = {
      invitation,
      preview: {
        id: invitation.id,
        hostId: invitation.hostId,
        name: "Mac Studio",
        scope: "selected_workspaces",
        workspaceIds: ["ws-1"],
        workspaces: [{ id: "ws-1", name: "ramulus" }],
        capabilities: ["read", "operate"],
        paths: ["lan"],
        expiresAt: invitation.expiresAt,
      },
    };
    const inspect = vi.fn(async () => inspected);
    const pair = vi.fn(async () => "host-a");
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "mobile",
      distribution: "nightly",
      device: { readClipboardText: vi.fn(async () => encodeHostInvitation(invitation)) },
      remoteHosts: {
        inspect,
        pair,
        pending: () => null,
        pendingRotation: () => null,
        resume: vi.fn(async () => "host-a"),
        discardPending: vi.fn(async () => {}),
        rotate: vi.fn(async () => {}),
      },
    };

    let capturedApi: ShellApi | undefined;
    render(<NightlyHarness locale="en" platform={platform} onApi={(api) => (capturedApi = api)} />);
    expect(await screen.findByRole("dialog", { name: "Nightly setup" })).toBeTruthy();
    expect(capturedApi?.platform.remoteHosts).toBe(platform.remoteHosts);
    const openDialog = vi.spyOn(capturedApi!.overlays, "dialog");
    fireEvent.click(await screen.findByRole("radio", { name: /Connect an existing Host/ }));
    fireEvent.click(screen.getByRole("button", { name: "Review Host access" }));
    await waitFor(() => expect(openDialog).toHaveBeenCalledTimes(1));

    expect(await screen.findByRole("dialog", { name: "Connect remote Host" })).toBeTruthy();
    const clipboardInvite = await screen.findByRole("button", { name: /Host invitation found in clipboard/ });
    fireEvent.click(clipboardInvite);
    await waitFor(() => expect(inspect).toHaveBeenCalledTimes(1));
    expect(
      await screen.findByText(
        "Nightly will connect to this Host’s live data. Review the listed workspace scope and capabilities; conversations, edits and commands affect the original Host.",
      ),
    ).toBeTruthy();
    const deviceName = "Nightly test phone";
    fireEvent.change(screen.getByRole("textbox", { name: "This device name" }), { target: { value: deviceName } });
    fireEvent.click(screen.getByRole("button", { name: "Register device" }));
    await waitFor(() => expect(pair).toHaveBeenCalledWith(inspected, deviceName));
    expect(await screen.findByText("Mac Studio is ready")).toBeTruthy();
    expect(localStorage.getItem(FIRST_RUN_STORAGE_KEY)).toBe("pair");
  });

  it("continues into regular onboarding when the welcome dialog is closed", async () => {
    let ui: ReturnType<typeof createUiStore> | undefined;
    render(
      <NightlyHarness
        locale="en"
        platform={{ ...webPlatform(), distribution: "nightly" }}
        onUi={(state) => (ui = state)}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Close" }));
    await waitFor(() => expect(ui?.getState().onboarding).toBe(true));
    expect(localStorage.getItem(FIRST_RUN_STORAGE_KEY)).toBe("fresh");
    expect(screen.queryByRole("dialog", { name: "Nightly setup" })).toBeNull();
  });

  it("hides Host pairing when a Web platform has no remote pairing capability", async () => {
    render(<NightlyHarness locale="en" platform={{ ...webPlatform(), distribution: "nightly" }} />);
    expect(await screen.findByRole("radio", { name: /Start with a fresh profile/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Import preferences/ })).toBeTruthy();
    expect(
      screen.getByText("Choose a fresh profile or import preferences once. Nightly keeps its own profile."),
    ).toBeTruthy();
    expect(screen.queryByRole("radio", { name: /Connect an existing Host/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Review Host access" })).toBeNull();
  });

  it("does not show the Nightly wizard on the regular Stable or Beta Workbench", () => {
    render(<NightlyHarness locale="en" platform={webPlatform()} />);
    expect(screen.queryByText("Welcome to Ramulus Nightly")).toBeNull();
  });
});
