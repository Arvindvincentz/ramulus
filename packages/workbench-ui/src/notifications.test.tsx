import { createHostStore } from "@ramulus/client";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "./fixtures/fixture-client.ts";
import {
  deliverAlertWithSingleSound,
  deriveMutedNotificationKinds,
  deriveMutedPushEvents,
  isNotificationKindEnabled,
  shouldSuppressActiveTarget,
} from "./model/use-notifications.ts";
import { webPlatform } from "./platform.ts";
import { createUiStore, defaultNotificationPrefs, sanitizeNotificationPrefs } from "./state/ui-store.ts";
import { normalizeDeepLink, preloadSettings, Workbench } from "./Workbench.tsx";

describe("Notifications & multi-platform deep-link / routing upgrades", () => {
  afterEach(() => {
    vi.restoreAllMocks();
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

  it("renders converged Settings › Notifications with honest DND presets, Mobile Push, and unified Badges", async () => {
    await preloadSettings();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const updateRemoteSpy = vi.spyOn(client, "updateRemoteAccess");
    const store = createHostStore(client);
    const platform = webPlatform();
    const { unmount } = render(<Workbench store={store} platform={platform} storageKey={null} synthetic />);

    // Open Settings › Notifications via topbar/shortcut or UI state
    await waitFor(() => {
      expect(document.querySelector(".topbar")).toBeTruthy();
    });
    // Trigger Settings shortcut (Cmd+,) then navigate to Notifications tab
    await act(async () => {
      fireEvent.keyDown(window, { key: ",", metaKey: true });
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
  });
});
