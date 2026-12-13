// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import type { LocalHostDeferRestartResult, LocalHostReview, LocalHostStatus } from "@ramulus/host-service";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { type WorkbenchPlatform, webPlatform } from "../../platform.ts";
import { createShellApi, type ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { createWorkbenchActions } from "../../workbench/actions.tsx";
import { workbenchDest } from "../../workbench/index.tsx";
import { LocalHostCard } from "./LocalHostCard.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const testI18n = createI18n("en");

function makeStatus(overrides?: Partial<LocalHostStatus>): LocalHostStatus {
  return {
    state: "running",
    startup: "allowed",
    connection: "connected",
    home: "/Users/demo/.ramulus",
    baseUrl: "http://127.0.0.1:4317",
    observedAt: Date.now(),
    instance: {
      id: "inst-1",
      hostId: "host-1",
      version: "0.0.1",
      pid: 1234,
      startedAt: Date.now() - 60_000,
      managed: true,
      entryRevision: "sha256:old",
    },
    candidate: { entry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs", revision: "sha256:new" },
    actions: ["restart", "stop"],
    operation: null,
    message: null,
    deferredRestart: null,
    diagnostics: {
      issue: "build_outdated",
      checkedAt: Date.now(),
      port: 4317,
      defaultPort: 4317,
      portPinnedByEnv: false,
      autoFallbackFromPort: null,
      occupant: null,
      suggestedPort: null,
      buildOutdated: true,
      recentLogs: [],
      recoveryOptions: [],
      summary: "A newer local Host build is available",
    },
    ...overrides,
  };
}

function HarnessInner({
  manager,
  desktop,
  store,
  ui,
}: {
  manager: NonNullable<WorkbenchPlatform["localHost"]>;
  desktop?: WorkbenchPlatform["desktop"];
  store: ReturnType<typeof createHostStore>;
  ui: ReturnType<typeof createUiStore>;
}) {
  const overlays = useOverlays();
  const api = createShellApi({
    ui,
    host: store,
    overlays,
    platform: { ...webPlatform(), kind: "desktop", localHost: manager, ...(desktop ? { desktop } : {}) },
    dests: { workbench: workbenchDest() } as ShellApi["dests"],
    t: (k, values) => translate(testI18n, k, values),
    actions: createWorkbenchActions,
  });
  return (
    <ShellContext.Provider value={api}>
      <div className="set-stage">
        <LocalHostCard manager={manager} />
      </div>
      <OverlayLayer />
    </ShellContext.Provider>
  );
}

function Harness({
  manager,
  desktop,
}: {
  manager: NonNullable<WorkbenchPlatform["localHost"]>;
  desktop?: WorkbenchPlatform["desktop"];
}) {
  const [{ client, store, ui }] = useState(() => {
    const c = createFixtureClient({ latencyMs: 0, script: false });
    return { client: c, store: createHostStore(c, { reconnectDelayMs: 10 }), ui: createUiStore(null) };
  });

  useEffect(() => {
    store.start();
    return () => {
      store.stop();
      client.dispose();
    };
  }, [client, store]);

  return (
    <I18nProvider i18n={testI18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <HarnessInner manager={manager} desktop={desktop} store={store} ui={ui} />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
}

describe("LocalHostCard deferred idle restart", () => {
  it("opens a visual restart choice dialog when Agents are running, schedules idle restart, and allows cancellation", async () => {
    const summaries = [
      { id: "a-agy-1", title: "Ramulus Codex Issue Troubleshooting", executor: "agy", state: "running" as const },
    ];
    let current = makeStatus();
    const deferRestart = vi.fn(
      async (req?: { reason?: "build_outdated" | "operator" }): Promise<LocalHostDeferRestartResult> => {
        const deferred = {
          id: "def-1",
          requestedAt: Date.now(),
          reason: req?.reason ?? "operator",
          targetBuild: current.candidate,
          activeAgents: 1,
          pendingAgents: 0,
          activeAgentSummaries: summaries,
        };
        current = makeStatus({ deferredRestart: deferred });
        return { mode: "deferred", status: current, operation: null, deferred };
      },
    );
    const cancelDeferredRestart = vi.fn(async () => {
      current = makeStatus({ deferredRestart: null });
      return current;
    });
    const review = vi.fn(
      async (): Promise<LocalHostReview> => ({
        id: "rev-1",
        action: "restart",
        createdAt: Date.now(),
        expiresAt: Date.now() + 90_000,
        target: current,
        impact: {
          activeAgents: 1,
          pendingAgents: 0,
          activeAgentSummaries: summaries,
          coverage: "partial",
        },
      }),
    );
    const apply = vi.fn();

    const manager: NonNullable<WorkbenchPlatform["localHost"]> = {
      status: vi.fn(async () => current),
      diagnose: vi.fn(async () => current),
      review,
      apply,
      deferRestart,
      cancelDeferredRestart,
      operation: vi.fn(async () => null),
    };

    render(<Harness manager={manager} />);

    // Top action bar "Restart" triggers visual choice dialog when an Agent is active.
    const restartBtn = await screen.findByRole("button", { name: "Restart" });
    fireEvent.click(restartBtn);

    expect(await screen.findByText("Agents are still running — how should Host restart?")).toBeTruthy();
    expect(screen.getByText("Ramulus Codex Issue Troubleshooting")).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Restart when idle/i }).getAttribute("aria-checked")).toBe("true");

    // Confirm default recommended option -> calls deferRestart, NOT apply.
    const confirmBtns = screen.getAllByRole("button", { name: "Restart when idle" });
    const dialogConfirm = confirmBtns.at(-1);
    if (!dialogConfirm) throw new Error("Missing dialog confirm button");
    fireEvent.click(dialogConfirm);

    await waitFor(() => expect(deferRestart).toHaveBeenCalledWith({ reason: "build_outdated" }));
    expect(apply).not.toHaveBeenCalled();

    // Deferred waiting card renders live active Agent and allows cancelling wait.
    expect(await screen.findByText("Waiting to restart when idle")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel wait" }));
    await waitFor(() => expect(cancelDeferredRestart).toHaveBeenCalledTimes(1));
  });

  it("keeps RestartModeDialog open and submittable across parent re-renders", async () => {
    const summaries = [
      { id: "a-agy-1", title: "Ramulus Codex Issue Troubleshooting", executor: "agy", state: "running" as const },
    ];
    let current = makeStatus();
    const deferRestart = vi.fn(
      async (req?: { reason?: "build_outdated" | "operator" }): Promise<LocalHostDeferRestartResult> => {
        const deferred = {
          id: "def-2",
          requestedAt: Date.now(),
          reason: req?.reason ?? "operator",
          targetBuild: current.candidate,
          activeAgents: 1,
          pendingAgents: 0,
          activeAgentSummaries: summaries,
        };
        current = makeStatus({ deferredRestart: deferred });
        return { mode: "deferred", status: current, operation: null, deferred };
      },
    );
    const manager: NonNullable<WorkbenchPlatform["localHost"]> = {
      status: vi.fn(async () => current),
      diagnose: vi.fn(async () => current),
      review: vi.fn(
        async (): Promise<LocalHostReview> => ({
          id: "rev-2",
          action: "restart",
          createdAt: Date.now(),
          expiresAt: Date.now() + 90_000,
          target: current,
          impact: {
            activeAgents: 1,
            pendingAgents: 0,
            activeAgentSummaries: summaries,
            coverage: "partial",
          },
        }),
      ),
      apply: vi.fn(),
      deferRestart,
      cancelDeferredRestart: vi.fn(async () => current),
      operation: vi.fn(async () => null),
    };

    const view = render(<Harness manager={manager} />);
    fireEvent.click(await screen.findByRole("button", { name: "Restart" }));
    expect(await screen.findByText("Agents are still running — how should Host restart?")).toBeTruthy();

    // Force a parent re-render (e.g. viewport resize or theme update) while the dialog stays open.
    view.rerender(<Harness manager={{ ...manager }} />);
    expect(screen.getByText("Agents are still running — how should Host restart?")).toBeTruthy();

    const confirmBtns = screen.getAllByRole("button", { name: "Restart when idle" });
    const dialogConfirm = confirmBtns.at(-1);
    if (!dialogConfirm) throw new Error("Missing dialog confirm button");
    fireEvent.click(dialogConfirm);

    await waitFor(() => expect(deferRestart).toHaveBeenCalledTimes(1));
  });

  it("shows auto-upgrade queued banner with busyJobs, surfaces auto-upgrade failure, and persists autoUpgradeLocalHost toggle", async () => {
    const current = makeStatus({
      deferredRestart: {
        id: "def-auto-1",
        requestedAt: Date.now(),
        reason: "build_outdated",
        trigger: "auto",
        targetBuild: { entry: "/Applications/Ramulus.app/Contents/Resources/host/main.mjs", revision: "sha256:new" },
        activeAgents: 0,
        pendingAgents: 0,
        busyJobs: 2,
      },
      autoUpgrade: {
        attemptedRevision: "sha256:new",
        failedRevision: "sha256:new",
        failedMessage: "Host exited before readiness",
        dismissedRevision: null,
        updatedAt: Date.now(),
      },
    });
    const manager: NonNullable<WorkbenchPlatform["localHost"]> = {
      status: vi.fn(async () => current),
      diagnose: vi.fn(async () => current),
      review: vi.fn(),
      apply: vi.fn(),
      deferRestart: vi.fn(),
      cancelDeferredRestart: vi.fn(async () => current),
      operation: vi.fn(async () => null),
    };
    const setPreferences = vi.fn(async (patch: Record<string, unknown>) => ({
      prefs: {
        closeToTray: true,
        launchAtLogin: false,
        quickEntryShortcut: "Option+Space",
        updateChannel: "stable" as const,
        showTrayCount: true,
        keepAwakeMode: "off" as const,
        autoUpgradeLocalHost: patch.autoUpgradeLocalHost !== false,
      },
    }));
    const desktop = {
      getPreferences: vi.fn(async () => ({
        closeToTray: true,
        launchAtLogin: false,
        quickEntryShortcut: "Option+Space",
        updateChannel: "stable" as const,
        showTrayCount: true,
        keepAwakeMode: "off" as const,
        autoUpgradeLocalHost: true,
      })),
      setPreferences,
      setBadgeCount: vi.fn(async () => {}),
      captureScreen: vi.fn(async () => null),
      openQuickEntry: vi.fn(async () => {}),
      exportDiagnostics: vi.fn(async () => null),
      updater: {
        status: vi.fn(),
        check: vi.fn(),
        install: vi.fn(),
        onStatus: vi.fn(() => () => {}),
      },
    };

    render(<Harness manager={manager} desktop={desktop} />);

    expect(await screen.findByText("Auto-upgrade queued until idle")).toBeTruthy();
    const progress = screen.getByText("View progress").closest("summary")!;
    expect(progress.closest("details")?.open).toBe(false);
    fireEvent.click(progress);
    expect(progress.closest("details")?.open).toBe(true);
    expect(screen.getByText(/2 background tasks/i)).toBeTruthy();
    expect(screen.getByText(/Automatic upgrade did not complete/i)).toBeTruthy();

    const toggle = await screen.findByRole("switch", { name: /Auto-upgrade local Host when idle/i });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);

    await waitFor(() => expect(setPreferences).toHaveBeenCalledWith({ autoUpgradeLocalHost: false }));
  });

  it("keeps live migration details behind View progress and hides technical step text", async () => {
    const current = makeStatus({
      operation: {
        id: "op-mig-1",
        action: "restart",
        outcome: "pending",
        settled: false,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        steps: [
          { action: "stop", state: "closed", instanceId: "inst-old", message: null },
          {
            action: "start",
            state: "starting",
            instanceId: "inst-new",
            message: "Backing up database before migrating v17 -> v18",
            migration: { phase: "backup", completed: 0, total: 1 },
          },
        ],
      },
    });
    const manager: NonNullable<WorkbenchPlatform["localHost"]> = {
      status: vi.fn(async () => current),
      diagnose: vi.fn(async () => current),
      review: vi.fn(),
      apply: vi.fn(),
      deferRestart: vi.fn(),
      cancelDeferredRestart: vi.fn(async () => current),
      operation: vi.fn(async () => current.operation),
    };

    render(<Harness manager={manager} />);
    const button = await screen.findByRole("button", { name: "View progress" });
    expect(screen.queryByText("Backing up data")).toBeNull();
    fireEvent.click(button);
    expect(await screen.findByText("Backing up data")).toBeTruthy();
    expect(screen.queryByText(/migrating v17/)).toBeNull();
    fireEvent.click(button);
    expect(screen.queryByText("Backing up data")).toBeNull();
  });

  it("renders completed operations as a compact summary row that expands on demand and dismisses cleanly", async () => {
    const completedOp = {
      id: "5e133cca-9820-4a8e-9b21-1f8e7a6d5c4b",
      action: "start" as const,
      outcome: "complete" as const,
      settled: true,
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now() - 5_000,
      steps: [
        {
          action: "start" as const,
          state: "ready" as const,
          instanceId: "186a8d33-247d-4ebd-bd50-dbc5b783ff59",
          message: null,
        },
      ],
    };
    const current = makeStatus({
      diagnostics: {
        issue: "none",
        checkedAt: Date.now(),
        port: 4317,
        defaultPort: 4317,
        portPinnedByEnv: false,
        autoFallbackFromPort: null,
        occupant: null,
        suggestedPort: null,
        buildOutdated: false,
        recentLogs: [],
        recoveryOptions: [],
        summary: null,
      },
      operation: completedOp,
    });
    const operationLookup = vi.fn(async (id: string) => (id === completedOp.id ? completedOp : null));
    const manager: NonNullable<WorkbenchPlatform["localHost"]> = {
      status: vi.fn(async () => current),
      diagnose: vi.fn(async () => current),
      review: vi.fn(),
      apply: vi.fn(),
      deferRestart: vi.fn(),
      cancelDeferredRestart: vi.fn(async () => current),
      operation: operationLookup,
    };

    render(<Harness manager={manager} />);

    // Compact summary appears without raw full UUIDs or expanded timeline steps.
    expect(await screen.findByText(/Last operation · Start/i)).toBeTruthy();
    expect(screen.queryByText("186a8d33-247d-4ebd-bd50-dbc5b783ff59")).toBeNull();
    expect(screen.queryByRole("button", { name: "Check original result" })).toBeNull();

    // Expanding shows concise short IDs and receipt lookup button.
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    expect(screen.getByText("186a8d33")).toBeTruthy();
    expect(screen.getByText("5e133cca")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check original result" })).toBeTruthy();

    // Dismissing hides the completed footer cleanly while preserving receipt access inside Service details.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/Last operation · Start/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Check original result" })).toBeTruthy();
  });

  it("allows closing the healthy diagnostics panel after troubleshooting", async () => {
    const current = makeStatus({
      diagnostics: {
        issue: "none",
        checkedAt: Date.now(),
        port: 4317,
        defaultPort: 4317,
        portPinnedByEnv: false,
        autoFallbackFromPort: null,
        occupant: null,
        suggestedPort: null,
        buildOutdated: false,
        recentLogs: [],
        recoveryOptions: [],
        summary: null,
      },
    });
    const manager: NonNullable<WorkbenchPlatform["localHost"]> = {
      status: vi.fn(async () => current),
      diagnose: vi.fn(async () => current),
      review: vi.fn(),
      apply: vi.fn(),
      deferRestart: vi.fn(),
      cancelDeferredRestart: vi.fn(async () => current),
      operation: vi.fn(async () => null),
    };

    render(<Harness manager={manager} />);
    const diagBtn = await screen.findByRole("button", { name: "Troubleshoot" });
    fireEvent.click(diagBtn);

    expect(await screen.findByText("Local Host is healthy with no port or lock conflicts.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close diagnostics" }));
    expect(screen.queryByText("Local Host is healthy with no port or lock conflicts.")).toBeNull();
  });
});
