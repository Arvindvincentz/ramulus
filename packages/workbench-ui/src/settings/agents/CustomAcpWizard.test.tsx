import { createHostStore } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useMemo } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import type { WorkbenchPlatform } from "../../platform.ts";
import { createShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import type { DestDef } from "../../shell/types.ts";
import { createUiStore, type DestId, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { createWorkbenchActions } from "../../workbench/actions.tsx";
import { AgentsPage } from "./AgentsPage.tsx";
import { parseArgsString } from "./CustomAcpWizard.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderAgentsPage(locale: "zh-CN" | "en" = "en") {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const store = createHostStore({
    ...client,
    baseUrl: "http://127.0.0.1:4317",
  });
  store.start();
  const ui = createUiStore(null);
  const i18n = createI18n(locale);
  const platform: WorkbenchPlatform = { kind: "desktop", openExternal: vi.fn() };

  function Harness() {
    const overlays = useOverlays();
    const api = useMemo(
      () =>
        createShellApi({
          host: store,
          ui,
          overlays,
          platform,
          t: (key, values) => translate(i18n, key, values),
          dests: {} as Record<DestId, DestDef>,
          actions: (shellApi) => createWorkbenchActions(shellApi),
        }),
      [overlays],
    );
    return (
      <ShellContext.Provider value={api}>
        <div className="set-stage">
          <div className="set-main">
            <AgentsPage />
          </div>
        </div>
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  const view = render(
    <I18nProvider i18n={i18n}>
      <UiContext.Provider value={ui}>
        <HostProvider store={store}>
          <OverlayProvider>
            <Harness />
          </OverlayProvider>
        </HostProvider>
      </UiContext.Provider>
    </I18nProvider>,
  );

  return {
    view,
    client,
    store,
    close() {
      view.unmount();
      store.stop();
      client.dispose();
    },
  };
}

describe("parseArgsString", () => {
  it("parses space-separated and quoted arguments cleanly", () => {
    expect(parseArgsString("--acp --model \"kimi k2.5\" --tag 'dev mode'")).toEqual([
      "--acp",
      "--model",
      "kimi k2.5",
      "--tag",
      "dev mode",
    ]);
    expect(parseArgsString("  ")).toEqual([]);
  });
});

describe("AgentsPage: new built-ins, Custom ACP Wizard & Official ACP Registry", () => {
  it("shows installed and available-to-install Agents together in one unified list without tabs", async () => {
    const harness = renderAgentsPage("en");
    try {
      await waitFor(() => expect(harness.store.getState().connection).toBe("live"));

      expect(screen.queryByRole("tablist")).toBeNull();
      expect(await screen.findByText("Kimi Code")).toBeTruthy();
      expect(screen.getAllByText("Kiro").length).toBeGreaterThan(0);
      expect(screen.getByText("CodeBuddy Code")).toBeTruthy();
      expect(screen.getByText("Hermes Agent")).toBeTruthy();
    } finally {
      harness.close();
    }
  });

  it("creates, tests handshake, inspects, and removes a Custom ACP Agent via the 3-step wizard", async () => {
    const harness = renderAgentsPage("en");
    try {
      await waitFor(() => expect(harness.store.getState().connection).toBe("live"));

      fireEvent.click(await screen.findByRole("button", { name: /Custom ACP Agent/ }));

      // Step 1: Launch command & env var
      const cmdInput = await screen.findByLabelText("Command");
      fireEvent.change(cmdInput, { target: { value: "my-local-acp" } });
      fireEvent.change(screen.getByLabelText("Arguments"), { target: { value: "--acp --stdio" } });
      fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

      // Step 2: Identity
      const nameInput = await screen.findByLabelText("Display name");
      fireEvent.change(nameInput, { target: { value: "My Custom Coder" } });
      const idInput = screen.getByLabelText("Executor ID") as HTMLInputElement;
      expect(idInput.value).toBe("my-custom-coder");
      fireEvent.change(screen.getByLabelText("Short description"), {
        target: { value: "Internal ACP assistant" },
      });
      fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

      // Step 3: Live ACP handshake test + Save
      fireEvent.click(await screen.findByRole("button", { name: "Test ACP Handshake" }));
      expect(await screen.findByText(/ACP handshake verified/)).toBeTruthy();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Add Agent" }));
      });
      expect(await screen.findByText("My Custom Coder is ready")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Done" }));

      // Newly created agent shows up in My Agents with Custom ACP badge
      const customRow = await waitFor(() => {
        const el = harness.view.container.querySelector<HTMLElement>('[data-setting="agents.my-custom-coder"]');
        expect(el).toBeTruthy();
        return el!;
      });
      expect(within(customRow).getByText("My Custom Coder")).toBeTruthy();
      expect(within(customRow).getByText("Custom ACP")).toBeTruthy();

      // Open detail sheet and verify launch command + Remove action in header overflow menu
      fireEvent.click(within(customRow).getByRole("button", { name: /My Custom Coder/ }));
      const sheet = await screen.findByRole("dialog", { name: "My Custom Coder" });
      expect(within(sheet).getByText("my-local-acp --acp --stdio")).toBeTruthy();

      fireEvent.click(within(sheet).getByRole("button", { name: "More actions" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Remove Custom Agent" }));
      const confirmBtn = await screen.findByRole("button", { name: "Remove Custom Agent" });
      await act(async () => {
        fireEvent.click(confirmBtn);
      });

      await waitFor(() => {
        expect(harness.view.container.querySelector('[data-setting="agents.my-custom-coder"]')).toBeNull();
      });
    } finally {
      harness.close();
    }
  });

  it("browses the Official ACP Registry slide-over sheet, links built-ins, and installs a community agent in one click", async () => {
    const harness = renderAgentsPage("en");
    try {
      await waitFor(() => expect(harness.store.getState().connection).toBe("live"));

      fireEvent.click(await screen.findByRole("button", { name: /Official ACP Registry/ }));
      const sheet = await screen.findByRole("dialog", { name: "Official ACP Registry" });

      // Wait for registry rows to load inside the slide-over sheet
      expect(await within(sheet).findByText("Qwen Code")).toBeTruthy();
      expect(within(sheet).getByText("Kimi CLI")).toBeTruthy();
      expect(within(sheet).getByText("Factory Droid")).toBeTruthy();

      // Built-in linked agent shows Built-in badge
      const kimiRow = within(sheet).getByText("Kimi CLI").closest("article");
      expect(kimiRow).toBeTruthy();
      expect(within(kimiRow!).getByText("Built-in")).toBeTruthy();

      // Filter to npx channel
      fireEvent.click(within(sheet).getByRole("button", { name: "npx" }));
      expect(within(sheet).getByText("Qwen Code")).toBeTruthy();
      for (const name of ["Factory Droid", "Kilo", "MiniMax Code"]) {
        const row = within(sheet).getByText(name).closest("article");
        expect(within(row!).getByText("Built-in")).toBeTruthy();
        expect(within(row!).getByRole("button", { name: "Open" })).toBeTruthy();
      }
      expect(within(sheet).queryByText("Mistral Vibe")).toBeNull();

      // Install Qwen Code in one click
      const qwenRow = within(sheet).getByText("Qwen Code").closest("article")!;
      await act(async () => {
        fireEvent.click(within(qwenRow).getByRole("button", { name: "Add" }));
      });

      // Badge flips to Added, and closing sheet shows Qwen Code directly in the unified Agents list
      expect(await within(qwenRow).findByText("Added")).toBeTruthy();

      fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
      const mainQwenRow = await waitFor(() => {
        const el = harness.view.container.querySelector<HTMLElement>('[data-setting="agents.qwen-code"]');
        expect(el).toBeTruthy();
        return el!;
      });
      expect(within(mainQwenRow).getByText("ACP Registry")).toBeTruthy();
    } finally {
      harness.close();
    }
  });
});
