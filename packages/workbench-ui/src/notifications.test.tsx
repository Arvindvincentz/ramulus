import { createHostStore, type HostState, type HostStore } from "@ramulus/client";
import type { NotificationRecord } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "./fixtures/fixture-client.ts";
import { HostProvider } from "./host.tsx";
import { I18nProvider } from "./i18n.tsx";
import {
  deliverAlertWithSingleSound,
  deriveMutedNotificationKinds,
  deriveMutedPushEvents,
  isNotificationKindEnabled,
  shouldSuppressActiveTarget,
  useAgentNotifications,
} from "./model/use-notifications.ts";
import { isWindowInForeground, useWindowForeground } from "./model/window-foreground.ts";
import { type WorkbenchPlatform, webPlatform } from "./platform.ts";
import { primaryModifier } from "./shell/navigation.test-support.ts";
import { createUiStore, defaultNotificationPrefs, sanitizeNotificationPrefs, UiContext } from "./state/ui-store.ts";
import { normalizeDeepLink, preloadSettings, Workbench } from "./Workbench.tsx";

describe("Notifications & multi-platform deep-link / routing upgrades", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("parses host-scoped Agent, Companion, and Plans deep links accurately", () => {
    expect(normalizeDeepLink({ url: "ramulus://agent/host-remote/agent-42" })).toEqual({
      url: "ramulus://agent/host-remote/agent-42",
      hostId: "host-remote",
      agentId: "agent-42",
    });
    expect(normalizeDeepLink({ url: "ramulus://agent/agent-solo?host=h-2" })).toEqual({
      url: "ramulus://agent/agent-solo?host=h-2",
      hostId: "h-2",
      agentId: "agent-solo",
    });
    expect(normalizeDeepLink({ url: "ramulus://companion/host-remote/companion-ram" })).toEqual({
      url: "ramulus://companion/host-remote/companion-ram",
      hostId: "host-remote",
      companionId: "companion-ram",
    });
    expect(normalizeDeepLink({ url: "ramulus://plans/sched-daily" })).toEqual({
      url: "ramulus://plans/sched-daily",
      scheduleId: "sched-daily",
    });
  });

  it("sanitizes extended notification preferences including DND, quiet hours, and badge mode", () => {
    const clean = sanitizeNotificationPrefs({
      enabled: true,
      onCompanion: false,
      onPlanFailed: false,
      dndUntil: -1,
      quietHours: { enabled: true, start: "23:15", end: "07:30", allowUrgent: false },
      badgeMode: "all",
    });
    expect(clean.onCompanion).toBe(false);
    expect(clean.onPlanFailed).toBe(false);
    expect(clean.dndUntil).toBe(-1);
    expect(clean.quietHours).toEqual({ enabled: true, start: "23:15", end: "07:30", allowUrgent: false });
    expect(clean.badgeMode).toBe("all");

    const invalid = sanitizeNotificationPrefs({
      dndUntil: -999,
      quietHours: { enabled: true, start: "99:99", end: "bad", allowUrgent: "yes" },
      badgeMode: "bogus",
    });
    expect(invalid.dndUntil).toBeNull();
    expect(invalid.quietHours).toEqual({ enabled: true, start: "23:00", end: "08:00", allowUrgent: true });
    expect(invalid.badgeMode).toBe("attention");
  });

  it("always suppresses alerts when user is actively viewing the exact Agent, Companion, or Plan in foreground", () => {
    const ui = createUiStore(null);
    ui.getState().set(() => ({
      dest: "workbench",
      ws: "w-1",
      groups: {
        "workbench@w-1": {
          root: { kind: "pane", id: "p1", tabs: ["agent:a-1", "agent:a-2"], act: 0 },
          focus: "p1",
        },
        plans: {
          root: { kind: "pane", id: "p2", tabs: ["schedule:sched-1"], act: 0 },
          focus: "p2",
        },
      },
    }));

    expect(shouldSuppressActiveTarget(true, ui.getState(), "companion-1", { agentId: "a-1" })).toBe(true);
    expect(shouldSuppressActiveTarget(true, ui.getState(), "companion-1", { agentId: "a-2" })).toBe(false);
    expect(shouldSuppressActiveTarget(false, ui.getState(), "companion-1", { agentId: "a-1" })).toBe(false);

    ui.getState().set(() => ({ dest: "companion" }));
    expect(shouldSuppressActiveTarget(true, ui.getState(), "companion-1", { companionId: "companion-1" })).toBe(true);
    ui.getState().set(() => ({ mobileTab: "companion", mobileView: "hub" }));
    expect(shouldSuppressActiveTarget(true, ui.getState(), "companion-1", { companionId: "companion-1" }, true)).toBe(
      false,
    );
    ui.getState().set(() => ({ mobileView: "detail" }));
    expect(shouldSuppressActiveTarget(true, ui.getState(), "companion-1", { companionId: "companion-1" }, true)).toBe(
      true,
    );

    ui.getState().set(() => ({ dest: "plans" }));
    expect(shouldSuppressActiveTarget(true, ui.getState(), "companion-1", { scheduleId: "sched-1" })).toBe(true);
    expect(shouldSuppressActiveTarget(true, ui.getState(), "companion-1", { scheduleId: "sched-2" })).toBe(false);
  });

  it("derives muted push events and per-kind push filters from NotificationPrefs", () => {
    const base = defaultNotificationPrefs();
    expect(deriveMutedPushEvents(base)).toEqual([]);
    expect(deriveMutedNotificationKinds(base)).toEqual([]);
    expect(deriveMutedPushEvents({ ...base, onCompleted: false })).toEqual(["completed"]);
    expect(deriveMutedNotificationKinds({ ...base, onCompanion: false, onPlanFailed: false })).toEqual([
      "companion.message",
      "plan.failed",
    ]);
    expect(deriveMutedPushEvents({ ...base, enabled: false })).toEqual([
      "needs_approval",
      "needs_answer",
      "completed",
      "failed",
    ]);
    expect(deriveMutedNotificationKinds({ ...base, enabled: false })).toEqual([
      "agent.approval",
      "agent.question",
      "agent.completed",
      "agent.failed",
      "companion.message",
      "plan.failed",
    ]);
    expect(isNotificationKindEnabled("companion.message", base)).toBe(true);
    expect(isNotificationKindEnabled("companion.message", { ...base, onCompanion: false })).toBe(false);
    expect(isNotificationKindEnabled("companion.message", { ...base, enabled: false })).toBe(false);
  });

  it("prevents double-sound playback on Desktop/Web while delegating native sound on Mobile", async () => {
    const desktopNotify = vi.fn(async () => true);
    const desktopPlatform = {
      ...webPlatform(),
      kind: "desktop" as const,
      notifications: { notify: desktopNotify },
    };
    await deliverAlertWithSingleSound(desktopPlatform, true, { title: "Ramulus", body: "Done" });
    expect(desktopNotify).toHaveBeenCalledWith(expect.objectContaining({ silent: true }));

    const mobileNotify = vi.fn(async () => true);
    const mobilePlatform = {
      ...webPlatform(),
      kind: "mobile" as const,
      notifications: { notify: mobileNotify },
    };
    await deliverAlertWithSingleSound(mobilePlatform, true, { title: "Ramulus", body: "Done" });
    expect(mobileNotify).toHaveBeenCalledWith(expect.objectContaining({ silent: false }));
  });

  it("does not render a Notification Center bell trigger in the Workbench shell", async () => {
    const client = createFixtureClient();
    const store = createHostStore(client);
    const platform = webPlatform();
    const { unmount } = render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);

    await waitFor(() => {
      expect(document.querySelector(".topbar")).toBeTruthy();
    });

    expect(document.querySelector('[data-act="open-notifications"]')).toBeNull();
    expect(document.querySelector(".notif-bell")).toBeNull();
    expect(document.querySelector(".nc")).toBeNull();

    unmount();
    store.stop();
  });

  it("updates PWA app badge without adding a count prefix to document.title", async () => {
    const prevTitle = document.title;
    const setAppBadge = vi.fn(async () => {});
    const clearAppBadge = vi.fn(async () => {});
    const prevSetDescriptor = Object.getOwnPropertyDescriptor(navigator, "setAppBadge");
    const prevClearDescriptor = Object.getOwnPropertyDescriptor(navigator, "clearAppBadge");
    Object.defineProperty(navigator, "setAppBadge", { configurable: true, writable: true, value: setAppBadge });
    Object.defineProperty(navigator, "clearAppBadge", { configurable: true, writable: true, value: clearAppBadge });
    document.title = "Ramulus";

    try {
      const platform = webPlatform();
      await platform.notifications?.setBadgeCount?.(1);
      expect(document.title).toBe("Ramulus");
      expect(setAppBadge).toHaveBeenCalledWith(1);

      await platform.notifications?.setBadgeCount?.(120);
      expect(document.title).toBe("Ramulus");
      expect(setAppBadge).toHaveBeenLastCalledWith(120);

      await platform.notifications?.setBadgeCount?.(0);
      expect(document.title).toBe("Ramulus");
      expect(clearAppBadge).toHaveBeenCalledTimes(1);
    } finally {
      document.title = prevTitle;
      if (prevSetDescriptor) Object.defineProperty(navigator, "setAppBadge", prevSetDescriptor);
      else Reflect.deleteProperty(navigator, "setAppBadge");
      if (prevClearDescriptor) Object.defineProperty(navigator, "clearAppBadge", prevClearDescriptor);
      else Reflect.deleteProperty(navigator, "clearAppBadge");
    }
  });

  it.each(["desktop", "web"] as const)(
    "shows badge settings only outside Desktop and keeps DND and push on %s",
    async (kind) => {
      await preloadSettings();
      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const updateRemoteSpy = vi.spyOn(client, "updateRemoteAccess");
      const store = createHostStore(client);
      const platform = { ...webPlatform(), kind };
      const { unmount } = render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);

      // Open Settings › Notifications via topbar/shortcut or UI state
      await waitFor(() => {
        expect(document.querySelector(".topbar")).toBeTruthy();
      });
      // Trigger Settings shortcut (Cmd+,) then navigate to Notifications tab
      await act(async () => {
        fireEvent.keyDown(window, { key: ",", ...primaryModifier() });
      });
      const notifTab = await waitFor(() => {
        const btn = Array.from(document.querySelectorAll<HTMLButtonElement>(".set-nav button")).find((b) =>
          /Notifications|通知/.test(b.textContent ?? ""),
        );
        expect(btn).toBeTruthy();
        return btn!;
      });
      await act(async () => {
        fireEvent.click(notifTab);
      });

      // Wait for converged NotificationsPage sections to render
      const settings = within(await screen.findByRole("dialog", { name: /Settings|设置/ }));
      const dnd30m = await settings.findByRole("button", { name: /^(30m|30 分钟)$/ }, { timeout: 5_000 });
      expect(Boolean(document.querySelector('[data-setting="set.notify.badgeMode"]'))).toBe(kind === "web");
      expect(document.querySelector('[data-setting="set.desktop.showTrayCount"]')).toBeNull();
      const dnd1h = settings.getByRole("button", { name: /^(1h|1 小时)$/ });
      await act(async () => {
        fireEvent.click(dnd30m);
      });
      expect(dnd30m.getAttribute("aria-pressed")).toBe("true");
      expect(dnd1h.getAttribute("aria-pressed")).toBe("false");

      // Removed micro-knobs are no longer exposed in Settings
      expect(
        screen.queryByRole("switch", { name: /Only when window is in background|仅后台时发送系统通知/i }),
      ).toBeNull();
      expect(screen.queryByRole("switch", { name: /Suppress alerts in active chat|当前会话免打扰/i })).toBeNull();
      expect(screen.queryByRole("switch", { name: /Coalesce rapid alerts|合并高频通知/i })).toBeNull();

      // Mobile background push toggle now lives cleanly inside Settings › Notifications
      const pushSwitch = await waitFor(() =>
        screen.getByRole("switch", { name: /Mobile background push notifications|移动端后台推送通知/i }),
      );
      await act(async () => {
        fireEvent.click(pushSwitch);
      });
      await waitFor(() => expect(updateRemoteSpy).toHaveBeenCalledWith({ pushEnabled: true }));

      unmount();
      store.stop();
    },
  );
});

interface MockNotificationHostStore {
  store: HostStore;
  update(patch: Partial<HostState>): void;
}

function createMockNotificationHostStore(initial?: Partial<HostState>): MockNotificationHostStore {
  const listeners = new Set<() => void>();
  let state: HostState = {
    connection: "live",
    host: { id: "h-1", name: "Local Host" },
    hostSources: [{ key: "h-1", name: "Local Host", connection: "live", enabled: true }],
    primaryCompanionId: "companion-1",
    notifications: [],
    ...initial,
  } as unknown as HostState;

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const store = {
    getState: () => state,
    subscribe,
    subscribeTree: subscribe,
    client: {
      markAllNotificationsRead: vi.fn(async () => ({ ok: true, updated: 0 })),
    },
  } as unknown as HostStore;

  return {
    store,
    update(patch: Partial<HostState>) {
      state = { ...state, ...patch };
      for (const listener of listeners) listener();
    },
  };
}

function makeNotification(overrides: Partial<NotificationRecord> & { id: string }): NotificationRecord {
  const now = Date.now();
  return {
    kind: "agent.completed",
    priority: "normal",
    title: "Agent finished",
    body: "Completed task",
    hostId: "h-1",
    workspaceId: "w-1",
    agentId: "a-2",
    companionId: null,
    scheduleId: null,
    runId: null,
    deepLink: null,
    groupKey: null,
    createdAt: now,
    updatedAt: now,
    readAt: null,
    dismissedAt: null,
    ...overrides,
  };
}

const mockOscillatorStart = vi.fn();

function installMockAudioContext(): void {
  if (typeof globalThis.AudioContext !== "undefined") return;
  class FakeAudioContext {
    state = "running";
    currentTime = 0;
    destination = {};
    resume = vi.fn(async () => {});
    createOscillator = () => ({
      type: "sine",
      frequency: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      start: mockOscillatorStart,
      stop: vi.fn(),
    });
    createGain = () => ({
      gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
    });
  }
  Object.defineProperty(globalThis, "AudioContext", {
    configurable: true,
    writable: true,
    value: FakeAudioContext,
  });
}

describe("window-foreground reactive store", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("tracks window focus/blur and document visibilitychange reactively", () => {
    let focused = true;
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);

    const { result } = renderHook(() => useWindowForeground());
    expect(isWindowInForeground()).toBe(true);
    expect(result.current).toBe(true);

    act(() => {
      focused = false;
      window.dispatchEvent(new Event("blur"));
    });
    expect(isWindowInForeground()).toBe(false);
    expect(result.current).toBe(false);

    act(() => {
      focused = true;
      window.dispatchEvent(new Event("focus"));
    });
    expect(result.current).toBe(true);

    act(() => {
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(isWindowInForeground()).toBe(false);
    expect(result.current).toBe(false);

    act(() => {
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current).toBe(true);
  });
});

describe("useAgentNotifications foreground routing, coalescing & host.alert quietness", () => {
  afterEach(() => {
    cleanup();
    mockOscillatorStart.mockClear();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function mountNotificationHarness(opts: { platformKind: "desktop" | "mobile"; sound?: boolean }) {
    installMockAudioContext();
    mockOscillatorStart.mockClear();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

    const notify = vi.fn(async () => true);
    const dismissByTag = vi.fn(async () => {});
    const platform: WorkbenchPlatform = {
      ...webPlatform(),
      kind: opts.platformKind,
      notifications: { notify, dismissByTag },
    };
    const ui = createUiStore(null);
    ui.getState().set((s) => ({
      dest: "workbench",
      ws: "w-1",
      groups: {
        "workbench@w-1": {
          root: { kind: "pane", id: "p1", tabs: ["agent:a-1", "agent:a-2"], act: 0 },
          focus: "p1",
        },
      },
      prefs: {
        ...s.prefs,
        locale: "en",
        notifications: {
          ...s.prefs.notifications,
          enabled: true,
          onCompleted: true,
          onCompanion: true,
          onHostAlert: true,
          sound: opts.sound ?? true,
        },
      },
    }));
    const mockHost = createMockNotificationHostStore();
    const i18n = createI18n("en");
    const onOpenAgent = vi.fn();

    function Wrapper({ children }: { children: ReactNode }) {
      return (
        <I18nProvider i18n={i18n}>
          <HostProvider store={mockHost.store}>
            <UiContext.Provider value={ui}>{children}</UiContext.Provider>
          </HostProvider>
        </I18nProvider>
      );
    }

    const hook = renderHook(() => useAgentNotifications(platform, ui, onOpenAgent), { wrapper: Wrapper });
    return { ...hook, notify, dismissByTag, mockHost, ui };
  }

  it("fires foreground notification with single-sound semantics when viewing Agent A and Agent B completes (desktop & mobile)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);

    // Desktop: silent OS banner + gentle Web Audio chime
    const desktop = mountNotificationHarness({ platformKind: "desktop", sound: true });
    await act(async () => {
      desktop.mockHost.update({
        notifications: [
          makeNotification({ id: "n-b", agentId: "a-2", title: "Agent B completed", body: "Ready for review" }),
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(desktop.notify).toHaveBeenCalledTimes(1);
    expect(desktop.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "n-b",
        agentId: "a-2",
        title: "Agent B completed",
        silent: true,
      }),
    );
    expect(mockOscillatorStart).toHaveBeenCalledTimes(2);
    // Non-active Companion message while viewing Agent A in foreground also fires notify
    await act(async () => {
      vi.advanceTimersByTime(2_000);
      desktop.mockHost.update({
        notifications: [
          makeNotification({
            id: "n-comp-2",
            kind: "companion.message",
            agentId: null,
            companionId: "companion-2",
            title: "Companion reply",
            body: "Morning summary ready",
            updatedAt: Date.now(),
          }),
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(desktop.notify).toHaveBeenCalledTimes(2);
    expect(desktop.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "n-comp-2",
        companionId: "companion-2",
        silent: true,
      }),
    );
    expect(mockOscillatorStart).toHaveBeenCalledTimes(4);
    desktop.unmount();

    // Mobile: native OS notification sound (`silent: false`) and no Web Audio chime
    const mobile = mountNotificationHarness({ platformKind: "mobile", sound: true });
    await act(async () => {
      mobile.mockHost.update({
        notifications: [
          makeNotification({ id: "n-b-mob", agentId: "a-2", title: "Agent B completed", body: "Ready for review" }),
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mobile.notify).toHaveBeenCalledTimes(1);
    expect(mobile.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "n-b-mob",
        agentId: "a-2",
        silent: false,
      }),
    );
    expect(mockOscillatorStart).not.toHaveBeenCalled();
    mobile.unmount();
  });

  it("stays silent in foreground when the actively viewed Agent A itself completes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);

    const ctx = mountNotificationHarness({ platformKind: "desktop", sound: true });
    act(() => {
      ctx.mockHost.update({
        notifications: [makeNotification({ id: "n-a", agentId: "a-1", title: "Agent A completed" })],
      });
    });
    expect(ctx.notify).not.toHaveBeenCalled();
    expect(mockOscillatorStart).not.toHaveBeenCalled();
    ctx.unmount();
  });

  it("coalesces rapid completions from Agents B, C, and D within 1.5s while viewing Agent A", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);

    const ctx = mountNotificationHarness({ platformKind: "desktop", sound: true });
    const notifB = makeNotification({ id: "n-b", agentId: "a-2", title: "Agent B completed", updatedAt: 100_000 });
    const notifC = makeNotification({ id: "n-c", agentId: "a-3", title: "Agent C completed", updatedAt: 100_200 });
    const notifD = makeNotification({ id: "n-d", agentId: "a-4", title: "Agent D completed", updatedAt: 100_400 });

    // B arrives -> leading edge delivers immediately
    act(() => {
      ctx.mockHost.update({ notifications: [notifB] });
    });
    expect(ctx.notify).toHaveBeenCalledTimes(1);
    expect(ctx.notify).toHaveBeenLastCalledWith(expect.objectContaining({ id: "n-b", agentId: "a-2" }));

    // C arrives 200ms later -> queued inside burst window
    act(() => {
      vi.advanceTimersByTime(200);
      ctx.mockHost.update({ notifications: [notifB, notifC] });
    });
    expect(ctx.notify).toHaveBeenCalledTimes(1);

    // D arrives 200ms later -> also queued inside the same burst window
    act(() => {
      vi.advanceTimersByTime(200);
      ctx.mockHost.update({ notifications: [notifB, notifC, notifD] });
    });
    expect(ctx.notify).toHaveBeenCalledTimes(1);

    // After the 1.5s burst window settles, C and D fire as one coalesced summary banner
    act(() => {
      vi.advanceTimersByTime(1_500);
    });
    expect(ctx.notify).toHaveBeenCalledTimes(2);
    expect(ctx.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tag: "ramulus:burst",
        title: expect.stringContaining("2"),
        silent: true,
      }),
    );
    ctx.unmount();
  });

  it.each([true, false])(
    "keeps a dropped stream quiet during background grace, even with a transport error (directory %s)",
    (directory) => {
      vi.useFakeTimers();
      vi.setSystemTime(100_000);
      const ctx = mountNotificationHarness({ platformKind: "desktop", sound: false });
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      const update = (connection: HostState["connection"], silentReconnectGrace: boolean) => {
        const source = {
          key: "h-1",
          name: "Host",
          connection,
          enabled: true,
          silentReconnectGrace,
          error: "Failed to fetch",
        };
        act(() =>
          ctx.mockHost.update({
            connection,
            silentReconnectGrace,
            connectionError: source.error,
            hostSources: directory ? ([source] as NonNullable<HostState["hostSources"]>) : [],
          }),
        );
      };
      update("reconnecting", true);
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(ctx.notify).not.toHaveBeenCalled();
      update("reconnecting", false);
      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      update("unauthorized", false);
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(ctx.notify).toHaveBeenCalledTimes(1);
      expect(ctx.notify).toHaveBeenCalledWith(expect.objectContaining({ priority: "urgent", hostId: "h-1" }));
      ctx.unmount();
    },
  );

  it.each([true, false])("does not report intentional suspension as a Host outage (directory %s)", (directory) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const ctx = mountNotificationHarness({ platformKind: "mobile", sound: false });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const update = (connection: HostState["connection"]) => {
      const silentReconnectGrace = connection !== "unauthorized";
      const source = { key: "h-1", name: "Host", connection, enabled: true, silentReconnectGrace, error: null };
      act(() => {
        ctx.mockHost.update({
          connection,
          silentReconnectGrace,
          connectionError: null,
          hostSources: directory ? ([source] as NonNullable<HostState["hostSources"]>) : [],
        });
      });
    };
    update("reconnecting");
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(ctx.notify).not.toHaveBeenCalled();
    update("connecting");
    update("unauthorized");
    expect(ctx.notify).toHaveBeenCalledWith(expect.objectContaining({ priority: "urgent", hostId: "h-1" }));
  });

  it("keeps foreground non-urgent host.alert suppressed while still alerting on urgent unauthorized transitions", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);

    const ctx = mountNotificationHarness({ platformKind: "desktop", sound: true });

    // Non-urgent offline/reconnecting transition while window is in foreground stays quiet past grace period
    act(() => {
      ctx.mockHost.update({
        connection: "reconnecting",
        hostSources: [{ key: "h-1", name: "Local Host", connection: "reconnecting", enabled: true }] as NonNullable<
          HostState["hostSources"]
        >,
      });
    });
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(ctx.notify).not.toHaveBeenCalled();

    // Recover to live, then drop to urgent unauthorized -> fires immediately even in foreground
    act(() => {
      ctx.mockHost.update({
        connection: "live",
        hostSources: [{ key: "h-1", name: "Local Host", connection: "live", enabled: true }] as NonNullable<
          HostState["hostSources"]
        >,
      });
    });
    act(() => {
      ctx.mockHost.update({
        connection: "unauthorized",
        hostSources: [{ key: "h-1", name: "Local Host", connection: "unauthorized", enabled: true }] as NonNullable<
          HostState["hostSources"]
        >,
      });
    });
    expect(ctx.notify).toHaveBeenCalledTimes(1);
    expect(ctx.notify).toHaveBeenCalledWith(expect.objectContaining({ priority: "urgent", hostId: "h-1" }));
    ctx.unmount();
  });
});
