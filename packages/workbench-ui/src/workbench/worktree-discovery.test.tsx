import { createHostStore } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { WorktreeDiscoverySection } from "../settings/WorktreeDiscoverySection.tsx";
import { createShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import type { DestDef } from "../shell/types.ts";
import { createUiStore } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "./actions.tsx";
import { workbenchDest } from "./index.tsx";
import { openWorktreeDiscoveryDialog, ProjectWorktreeDiscoveryCard } from "./WorktreeDiscoveryDialog.tsx";

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

describe("Workbench Worktree Auto-Discovery UI (Streamlined Unified Settings)", () => {
  it("supports candidate review, ignore/restore, batch add, safe auto-add confirmation, detached toggle, and Settings jump", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const host = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    const i18n = createI18n("en");
    host.start();
    await waitFor(() => expect(host.getState().connection).toBe("live"));
    const project = host.getState().projects.find((p) => p.id === "p-ramulus")!;

    let capturedApi: ReturnType<typeof createShellApi> | null = null;
    const openSettingsSpy = vi.fn();

    function Harness() {
      const overlays = useOverlays();
      const singleDest = (id: DestDef["id"]): DestDef => ({
        id,
        label: "rail.workbench",
        icon: "panels",
        Crumb: () => null,
        Single: () => null,
      });
      const baseApi = createShellApi({
        ui,
        host,
        overlays,
        platform: webPlatform(),
        dests: {
          workbench: workbenchDest(),
          computer: singleDest("computer"),
          companion: singleDest("companion"),
          history: singleDest("history"),
          plans: singleDest("plans"),
          spec: singleDest("spec"),
          library: singleDest("library"),
        },
        t: (k, v) => translate(i18n, k, v),
        actions: createWorkbenchActions,
      });
      const api = { ...baseApi, openSettings: openSettingsSpy };
      capturedApi = api;
      return (
        <ShellContext.Provider value={api}>
          <ProjectWorktreeDiscoveryCard project={project} />
          <WorktreeDiscoverySection />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    render(
      <I18nProvider i18n={i18n}>
        <HostProvider store={host}>
          <OverlayProvider>
            <Harness />
          </OverlayProvider>
        </HostProvider>
      </I18nProvider>,
    );

    try {
      const autoButton = screen.getByRole("button", { name: "Auto-add" });
      expect(screen.queryByText("Watch live changes")).toBeNull();
      fireEvent.click(screen.getByText("Worktree discovery options").closest("summary")!);
      const detachedSwitch = screen.getByRole("switch", { name: "Include worktrees without a branch" });
      expect(autoButton.getAttribute("aria-pressed")).toBe("true");
      expect(detachedSwitch.getAttribute("aria-checked")).toBe("true");

      // Switch to manual review and opt out of detached HEAD before reviewing the two branches.
      fireEvent.click(screen.getByRole("button", { name: "Suggest" }));
      await waitFor(() => {
        expect(host.getState().worktreeDiscoverySettings?.mode).toBe("suggest");
        expect(screen.getByText("ramulus-bisect")).toBeTruthy();
      });
      fireEvent.click(detachedSwitch);

      // Discovered fixture candidates render with zero rule-filtering inputs or sections
      await waitFor(() => {
        expect(screen.queryByText("ramulus-bisect")).toBeNull();
        expect(screen.getByText("fix/session-timeout")).toBeTruthy();
        expect(screen.getByText("verify/smoke-run")).toBeTruthy();
      });
      expect(screen.queryByText(/Filtered by rules/i)).toBeNull();
      expect(screen.queryByLabelText(/Exclude path patterns/i)).toBeNull();

      // Clicking "Settings" on ProjectWorktreeDiscoveryCard navigates straight to Settings › General
      fireEvent.click(screen.getByRole("button", { name: "Settings" }));
      expect(openSettingsSpy).toHaveBeenCalledWith("general", "set.wtDisc.section");

      // Clicking "Auto-add" in Settings while candidates exist opens the safe inline backlog confirmation bar
      fireEvent.click(autoButton);
      await waitFor(() => {
        expect(screen.getByText(/2 unmanaged worktrees already exist on disk/i)).toBeTruthy();
        expect(screen.getByRole("button", { name: "Future only" })).toBeTruthy();
      });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      // Ignore first candidate -> updates unified ignoredPaths, then restore it
      const ignoreButtons = screen.getAllByRole("button", { name: "Ignore" });
      fireEvent.click(ignoreButtons[0]!);
      await waitFor(() => {
        expect(host.getState().worktreeDiscoverySettings?.ignoredPaths).toHaveLength(1);
        expect(screen.getAllByText(/Ignored \(1\)/).length).toBeGreaterThanOrEqual(1);
      });
      const ignoredSummaries = screen.getAllByText(/Ignored \(1\)/);
      fireEvent.click(ignoredSummaries[0]!);
      fireEvent.click(screen.getAllByRole("button", { name: "Restore" })[0]!);

      // Wait for Restore to finish, then batch adopt both candidates via "Add all 2"
      const addAllBtn = await waitFor(() => {
        const btn = screen.getByRole("button", { name: /Add all 2/i }) as HTMLButtonElement;
        expect(btn.disabled).toBe(false);
        return btn;
      });
      fireEvent.click(addAllBtn);
      await waitFor(() => {
        expect(host.getState().workspaces.some((w) => w.path === "~/dev/ramulus-hotfix-auth")).toBe(true);
      });

      // Focused review dialog opens cleanly with native edge-to-edge WizardFooter
      openWorktreeDiscoveryDialog(capturedApi!, project);
      const dialog = await waitFor(() => screen.getByRole("dialog"));
      expect(dialog.textContent).toContain("Worktree auto-discovery");
      const footerCloseBtn = [...dialog.querySelectorAll<HTMLButtonElement>(".dlg-f.wiz-f button")].find(
        (el) => el.textContent?.trim() === "Close",
      );
      expect(footerCloseBtn).toBeTruthy();
      fireEvent.click(footerCloseBtn!);

      // Toggling "Include worktrees without a branch" surfaces the detached fixture worktree
      fireEvent.click(detachedSwitch);
      await waitFor(() => {
        expect(host.getState().worktreeDiscoverySettings?.includeDetached).toBe(true);
        expect(screen.getByText("ramulus-bisect")).toBeTruthy();
      });
    } finally {
      host.dispose?.();
    }
  });
});
