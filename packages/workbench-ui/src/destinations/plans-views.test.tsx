import {
  createHostStore,
  type HostClient,
  type HostDirectory,
  type HostSourceSummary,
  type HostStore,
} from "@ramulus/client";
import type { HostCapacitySnapshot, Schedule, WorkRun } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { PlansRender } from "./plans-views.tsx";

const disposers: (() => void)[] = [];
afterEach(() => {
  cleanup();
  while (disposers.length) disposers.pop()?.();
});

function makeRemoteSource(capabilities: HostSourceSummary["capabilities"]): HostSourceSummary {
  return {
    key: "remote-mac",
    reference: "h-mac",
    host: null,
    local: false,
    enabled: true,
    name: "This Mac",
    paths: ["tailscale"],
    mode: "auto",
    path: "tailscale",
    observations: [],
    observedAt: Date.now(),
    capabilities,
    authorization: { device: "iPhone", expiresAt: Date.now() + 86_400_000, scope: "all_workspaces", workspaces: 0 },
    connection: "live",
    error: null,
    rttMs: 12,
  };
}

async function mountPlans(
  opts: {
    tabKey?: string;
    locale?: "zh-CN" | "en";
    remoteCapabilities?: HostSourceSummary["capabilities"] | null;
    extraRuns?: WorkRun[];
    slots?: HostCapacitySnapshot["slots"];
    scheduleOverrides?: Partial<Schedule>;
    empty?: boolean;
    commandOverride?: HostClient["command"];
  } = {},
) {
  const locale = opts.locale ?? "en";
  const i18n = createI18n(locale);
  const fixture = createFixtureClient({ script: false, latencyMs: 0 });
  const commandSpy = vi.fn(async (type: string, payload: unknown, commandId?: string) => {
    if (opts.commandOverride) return opts.commandOverride(type as never, payload as never, commandId);
    return fixture.command(type as never, payload as never, commandId);
  }) as unknown as HostClient["command"];

  const origSnapshot = fixture.snapshot.bind(fixture);
  const client: HostClient = {
    ...fixture,
    snapshot: async (signal) => {
      const snap = await origSnapshot(signal);
      if (opts.empty) return { ...snap, schedules: [], runs: [] };
      return {
        ...snap,
        ...(opts.slots ? { capacity: { ...(await fixture.capacity!()), slots: opts.slots } } : {}),
        ...(opts.scheduleOverrides
          ? { schedules: (snap.schedules ?? []).map((schedule) => ({ ...schedule, ...opts.scheduleOverrides })) }
          : {}),
        ...(opts.extraRuns?.length ? { runs: [...opts.extraRuns, ...(snap.runs ?? [])] } : {}),
      };
    },
    command: commandSpy,
  };

  const baseStore = createHostStore(client);
  baseStore.start();
  disposers.push(() => {
    baseStore.stop();
    fixture.dispose();
  });
  await waitFor(() => expect(baseStore.getState().connection).toBe("live"));
  await waitFor(() => expect(baseStore.getState().workspaces.length).toBeGreaterThan(0));

  const remoteSource =
    opts.remoteCapabilities !== undefined && opts.remoteCapabilities !== null
      ? makeRemoteSource(opts.remoteCapabilities)
      : null;

  const host: HostStore = remoteSource
    ? Object.assign(Object.create(baseStore), {
        isLocalWorkspace: () => false,
        canWriteWorkspace: () => remoteSource.capabilities?.includes("operate") ?? false,
        directory: {
          sourceForWorkspace: () => remoteSource,
        } as unknown as HostDirectory,
      })
    : baseStore;

  const ui = createUiStore(null);
  const openTab = vi.fn();

  function Inner() {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays,
      openTab,
      platform: { kind: "web", capabilities: {} },
      t: (key: never, values?: never) => translate(i18n, key, values),
    } as unknown as ShellApi;

    return (
      <ShellContext.Provider value={api}>
        <PlansRender tabKey={opts.tabKey ?? "plans:overview"} />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );

  return { host, ui, commandSpy, openTab };
}

describe("Plans Workbench queue & RunDetail unknown-run controls", () => {
  it("shows actual Host activity even above the scheduling estimate", async () => {
    await mountPlans({ slots: { hostUsed: 11, hostLimit: 10, queueUsed: 2, queueLimit: 32 } });
    const filter = screen.getByRole("button", { name: "Host activity" });
    fireEvent.click(filter);
    fireEvent.click(await screen.findByText("11 active · 2 queued"));
    await waitFor(() => expect(filter.textContent).toContain("11 active"));
    expect(filter.textContent).not.toContain("/10");
  });

  it("offers a single compact action in an empty overview and opens the existing editor", async () => {
    await mountPlans({ empty: true });
    expect(screen.getByText(translate(createI18n("en"), "plans.none"))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "New Plan" }));
    expect(await screen.findByRole("dialog", { name: "New scheduled automation" })).toBeTruthy();
  });

  it("explains missing operate access instead of offering a disabled empty-state action", async () => {
    await mountPlans({ empty: true, remoteCapabilities: [] });
    expect(screen.getByText(translate(createI18n("en"), "plans.createOnly"))).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New Plan" })).toBeNull();
  });

  it("enables + New Plan and Close & release on paired remote devices with operate access, clearing the unknown run cleanly", async () => {
    const { commandSpy } = await mountPlans({
      locale: "en",
      remoteCapabilities: ["read", "operate"],
    });

    // + New Plan is enabled for remote devices carrying operate capability
    const newPlanBtn = screen.getByRole("button", { name: "New scheduled automation" });
    expect(newPlanBtn.hasAttribute("disabled")).toBe(false);

    // Workbench queue shows Close & release + Details (not the misleading "View original record")
    await waitFor(() => expect(screen.getByText("Workbench queue")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "View original record" })).toBeNull();
    const dismissBtn = screen.getByRole("button", { name: "Close & release" });
    expect(dismissBtn.hasAttribute("disabled")).toBe(false);
    expect(screen.getByRole("button", { name: "Details" })).toBeTruthy();

    // Click Close & release -> confirm -> reconciles Agent and removes the item from Workbench queue without redundant workRun.release
    fireEvent.click(dismissBtn);
    await waitFor(() => expect(screen.getByText("Close and release this run?")).toBeTruthy());
    const confirmBtns = screen.getAllByRole("button", { name: "Close & release" });
    fireEvent.click(confirmBtns[confirmBtns.length - 1] as HTMLButtonElement);

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.reconcileUnknown",
        { agentId: "a-linux", mode: "settle" },
        expect.any(String),
      ),
    );
    await waitFor(() => expect(screen.queryByText("Workbench queue")).toBeNull());
    expect(commandSpy).not.toHaveBeenCalledWith("workRun.release", expect.anything(), expect.anything());
  });

  it("falls back to workRun.release for detached unknown runs without an Agent", async () => {
    const detachedRun: WorkRun = {
      id: "run-detached-unknown",
      workspaceId: "w-main",
      companionId: null,
      triggerId: null,
      scheduleId: null,
      scheduleRevision: null,
      trigger: "interactive",
      commandId: "cmd-detached",
      agentId: null,
      turnId: null,
      status: "unknown",
      revision: 2,
      createdAt: Date.now() - 60_000,
      scheduledAt: null,
      scheduledLocalTime: null,
      timeZone: null,
      utcOffsetMinutes: null,
      missedThroughAt: null,
      admittedAt: null,
      dispatchAt: null,
      startedAt: null,
      endedAt: Date.now() - 30_000,
      releasedAt: null,
      reason: "Host restarted while this turn was in progress; outcome unknown",
      title: "Detached unknown run",
    };

    const { commandSpy } = await mountPlans({
      tabKey: "run:run-detached-unknown",
      locale: "en",
      remoteCapabilities: ["read", "operate"],
      extraRuns: [detachedRun],
    });

    await waitFor(() => expect(screen.getByText("Detached unknown run")).toBeTruthy());
    const releaseBtn = screen.getByRole("button", { name: "Release unresolved run" });
    fireEvent.click(releaseBtn);
    await waitFor(() =>
      expect(
        screen.getByText(
          "Confirm that you checked the original run. This allows new work to start. The original outcome stays unknown.",
        ),
      ).toBeTruthy(),
    );
    const confirmBtns = screen.getAllByRole("button", { name: "Release unresolved run" });
    fireEvent.click(confirmBtns[confirmBtns.length - 1] as HTMLButtonElement);

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "workRun.release",
        { runId: "run-detached-unknown", revision: 2 },
        expect.any(String),
      ),
    );
  });

  it("hides mutating controls and explains read-only scope on paired devices without operate access", async () => {
    await mountPlans({
      tabKey: "run:run-wb-unknown-1",
      locale: "en",
      remoteCapabilities: ["read"],
    });

    await waitFor(() =>
      expect(screen.getByText("This device cannot close or release runs in this Workspace.")).toBeTruthy(),
    );
    expect(screen.queryByRole("button", { name: "Close & release" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Release unresolved run" })).toBeNull();
  });

  it("offers an enabled schedule switch in the overview and pauses it from the row", async () => {
    const { commandSpy } = await mountPlans({ locale: "en" });

    const toggle = (await screen.findAllByRole("switch", { name: "Pause" }))[0]!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.hasAttribute("disabled")).toBe(false);

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "schedule.enable",
        { scheduleId: "sched-wb-nightly", revision: 1, enabled: false },
        expect.any(String),
      ),
    );
  });

  it("offers an enable switch for paused schedules and keeps unauthorized schedules disabled", async () => {
    const { commandSpy } = await mountPlans({
      locale: "en",
      scheduleOverrides: { enabled: false },
    });

    const toggle = (await screen.findAllByRole("switch", { name: "Enable" }))[0]!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.hasAttribute("disabled")).toBe(false);

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "schedule.enable",
        { scheduleId: "sched-wb-nightly", revision: 1, enabled: true },
        expect.any(String),
      ),
    );

    cleanup();
    await mountPlans({
      locale: "en",
      scheduleOverrides: { enabled: false, executionAuthorized: false },
    });
    const unauthorizedToggle = (await screen.findAllByRole("switch", { name: "Enable" }))[0]!;
    expect(unauthorizedToggle.hasAttribute("disabled")).toBe(true);
  });

  it("disables overview schedule switches without operate access", async () => {
    await mountPlans({ locale: "en", remoteCapabilities: ["read"] });

    const toggle = (await screen.findAllByRole("switch", { name: "Pause" }))[0]!;
    expect(toggle.hasAttribute("disabled")).toBe(true);
  });
});
