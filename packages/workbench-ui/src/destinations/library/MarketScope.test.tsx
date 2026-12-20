import { createHostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { ComposioLoginWizard } from "./ConnectorsPanel.tsx";
import { MarketView } from "./MarketView.tsx";

it("keeps Market installs private to the current workspace and Agent and clears manual choices on scope changes", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const install = vi.spyOn(client, "librarySkillsInstall");
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  const update = (scope: string, agent: string) =>
    ui.getState().set((s) => ({ filter: { ...s.filter, "library:scope": scope, "library:agentFilter": agent } }));
  const done = vi.fn();
  function Inner() {
    const api = { ui, host: store, overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <MarketView nativeStatus={null} onAfterInstall={done} />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    update("w-main", "codex");
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    const summary = () => document.querySelector(".lib-mkt-targets .lib-pick-summary")?.textContent;
    expect(summary()).toMatch(/^1\//);
    expect(document.querySelector(".lib-mkt-targets [aria-label*='Companion']")).toBeNull();
    const button = (await screen.findAllByRole("button", { name: "Install" }))[0];
    if (!button) throw Error("No fixture skills");
    fireEvent.click(button);
    await waitFor(() => expect(done).toHaveBeenCalledOnce());
    expect(install.mock.calls[0]?.[0].targets).toEqual([{ executor: "codex", workspaceId: "w-main", mode: "enable" }]);
    const all = document.querySelector(".lib-mkt-targets .lib-pick-all");
    if (!all) throw Error("Missing selection control");
    fireEvent.click(all);
    expect(summary()).not.toMatch(/^1\//);
    act(() => update("global", ""));
    expect(summary()).toMatch(/^0\//);
    expect(document.querySelector(".lib-mkt-targets [aria-label*='Companion']")?.getAttribute("aria-pressed")).toBe(
      "false",
    );
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
});

it("passes the selected plugin name when importing from a marketplace repository", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const install = vi.spyOn(client, "libraryPluginsInstall");
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  ui.getState().set((s) => ({ filter: { ...s.filter, "library:marketKind": "plugins" } }));
  function Inner() {
    const api = { ui, host: store, overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <MarketView nativeStatus={null} onAfterInstall={vi.fn()} />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );

    await screen.findByRole("button", { name: /Agent SDK Dev/ });
    fireEvent.click(await screen.findByRole("button", { name: /Assign to all/ }));
    fireEvent.click((await screen.findAllByRole("button", { name: "Import plugin" }))[0]!);

    await waitFor(() => expect(install).toHaveBeenCalledOnce());
    expect(install.mock.calls[0]?.[0]).toMatchObject({
      source: "anthropics/claude-plugins-official",
      names: ["agent-sdk-dev"],
    });
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
});

it("connects a Library gateway to the selected workspace Agent without adding Companion bindings", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const connect = vi.spyOn(client, "libraryComposioConnectOAuth").mockRejectedValue(new Error("Offline fixture"));
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  function Inner() {
    const api = { ui, host: store, overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <ComposioLoginWizard
          scope={{ kind: "library", targetExecutors: ["codex", "claude"] }}
          close={vi.fn()}
          onConnected={vi.fn()}
        />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    ui.getState().set((s) => ({ filter: { ...s.filter, "library:scope": "w-main", "library:agentFilter": "codex" } }));
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    const start = document.querySelector(".conn-wiz-primary-row button");
    if (!start) throw Error("Missing connection action");
    fireEvent.click(start);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(connect.mock.calls[0]?.[0]).toEqual({
      targets: [{ executor: "codex", workspaceId: "w-main", mode: "enable" }],
      companionTarget: "none",
    });
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
});
