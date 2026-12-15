// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { type WorkbenchPlatform, type WorkbenchSystemPermissionsAdapter, webPlatform } from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { ComputerPermissionsCard } from "./ComputerPermissionsCard.tsx";

afterEach(cleanup);

const testI18n = createI18n("zh-CN");

describe("ComputerPermissionsCard reconciliation", () => {
  it("prefers live Computer daemon TCC probe over stale Electron snapshot and surfaces app relaunch CTA", async () => {
    const relaunchApp = vi.fn(async () => true);
    const sysPerm: WorkbenchSystemPermissionsAdapter = {
      inspect: vi.fn(async () => ({
        platform: "darwin" as const,
        checkedAt: Date.now(),
        inheritsPrivacyEnvelope: true,
        canRelaunch: true,
        liveTccProbed: false,
        permissions: [
          { id: "accessibility" as const, status: "not_determined" as const, canRequest: true, canOpenSettings: true },
          { id: "screen_recording" as const, status: "denied" as const, canRequest: true, canOpenSettings: true },
        ],
      })),
      request: vi.fn(async (id) => ({
        id,
        action: "open_settings" as const,
        triggered: true,
        status: "not_determined" as const,
      })),
      openSettings: vi.fn(async () => true),
      testLocalNetwork: vi.fn(async () => ({
        ok: false,
        target: "",
        latencyMs: null,
        checkedAt: Date.now(),
        message: "mdns_no_reply",
      })),
      relaunchApp,
    };

    const client = createFixtureClient({ script: false, latencyMs: 0 });
    client.computer.status = vi.fn(async () => ({
      ready: false,
      status: "permissions-required" as const,
      version: "0.1.0",
      message: null,
      connected: true,
      platform: "macos",
      arch: "aarch64",
      encoders: [],
      capabilities: { virtualDisplay: true, targetedRecording: true, pointerShape: true, backgroundInput: true },
      permissions: { accessibility: true, screenRecording: true, restartRequired: true },
      activeSessions: 0,
    }));
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: "desktop",
      systemPermissions: sysPerm,
      refreshComputerRuntime: vi.fn(async () => true),
    };

    function Harness() {
      useEffect(() => {
        store.start();
        return () => {
          store.stop();
        };
      }, []);

      function Inner() {
        const overlays = useOverlays();
        const api = createShellApi({
          ui,
          host: store,
          overlays,
          platform,
          dests: { workbench: workbenchDest() } as ShellApi["dests"],
          t: (k, values) => translate(testI18n, k, values),
          actions: createWorkbenchActions,
        });
        return (
          <ShellContext.Provider value={api}>
            <ComputerPermissionsCard />
            <OverlayLayer />
          </ShellContext.Provider>
        );
      }

      return (
        <I18nProvider i18n={testI18n}>
          <HostProvider store={store}>
            <UiContext.Provider value={ui}>
              <OverlayProvider>
                <Inner />
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>
      );
    }

    const rendered = render(<Harness />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      // Both Accessibility and Screen Recording reconciled to granted (2/2) despite stale Electron snapshot!
      await waitFor(() => expect(screen.getByText("2/2")).toBeTruthy());
      // App relaunch CTA is shown because Electron's own snapshot needed restart_required.
      const relaunchBtn = await screen.findByRole("button", { name: "退出并重新打开" });
      fireEvent.click(relaunchBtn);
      const confirmDlg = await screen.findByRole("dialog", { name: "退出并重新打开 Ramulus？" });
      fireEvent.click(within(confirmDlg).getByRole("button", { name: "退出并重新打开" }));
      await waitFor(() => expect(relaunchApp).toHaveBeenCalledTimes(1));
    } finally {
      rendered.unmount();
      client.dispose();
    }
  });
});
