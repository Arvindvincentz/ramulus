import { describe, expect, it } from "vitest";
import {
  computeDndUntilPreset,
  DEFAULT_QUIET_HOURS_SCHEDULE,
  isDndActive,
  isNotificationSuppressedByDnd,
  isWithinQuietHours,
  NotificationReadAllInput,
  NotificationRecord,
  notificationKindToPushEvent,
  notificationTagForTarget,
  parseQuietMinutes,
  resolveActiveDndState,
} from "./notifications.ts";

function localTs(hours: number, minutes: number): number {
  const d = new Date(2026, 5, 15, hours, minutes, 0, 0);
  return d.getTime();
}

describe("notifications domain rules", () => {
  it("parses HH:MM strings safely", () => {
    expect(parseQuietMinutes("00:00")).toBe(0);
    expect(parseQuietMinutes("23:59")).toBe(23 * 60 + 59);
    expect(parseQuietMinutes("24:00")).toBeNull();
    expect(parseQuietMinutes("bad")).toBeNull();
  });

  it("evaluates overnight and same-day quiet hours accurately", () => {
    const overnight = { enabled: true, start: "23:00", end: "08:00", allowUrgent: true };
    expect(isWithinQuietHours(overnight, localTs(22, 59))).toBe(false);
    expect(isWithinQuietHours(overnight, localTs(23, 0))).toBe(true);
    expect(isWithinQuietHours(overnight, localTs(2, 30))).toBe(true);
    expect(isWithinQuietHours(overnight, localTs(7, 59))).toBe(true);
    expect(isWithinQuietHours(overnight, localTs(8, 0))).toBe(false);

    const sameDay = { enabled: true, start: "12:30", end: "14:00", allowUrgent: false };
    expect(isWithinQuietHours(sameDay, localTs(12, 29))).toBe(false);
    expect(isWithinQuietHours(sameDay, localTs(13, 15))).toBe(true);
    expect(isWithinQuietHours(sameDay, localTs(14, 0))).toBe(false);

    expect(isWithinQuietHours({ ...overnight, enabled: false }, localTs(2, 0))).toBe(false);
  });

  it("enforces manual/timed DND and urgent breakthrough during quiet hours", () => {
    const now = localTs(2, 0);
    const qh = { enabled: true, start: "23:00", end: "08:00", allowUrgent: true };

    // Quiet hours mute normal notifications but allow urgent approvals when allowUrgent is true
    expect(isNotificationSuppressedByDnd({ dndUntil: null, quietHours: qh, priority: "normal", nowMs: now })).toBe(
      true,
    );
    expect(isNotificationSuppressedByDnd({ dndUntil: null, quietHours: qh, priority: "urgent", nowMs: now })).toBe(
      false,
    );

    // Explicit manual DND (-1) or active timed DND suppresses everything, including urgent
    expect(isNotificationSuppressedByDnd({ dndUntil: -1, quietHours: qh, priority: "urgent", nowMs: now })).toBe(true);
    expect(
      isNotificationSuppressedByDnd({ dndUntil: now + 60_000, quietHours: qh, priority: "urgent", nowMs: now }),
    ).toBe(true);
    expect(
      isNotificationSuppressedByDnd({
        dndUntil: now - 1000,
        quietHours: DEFAULT_QUIET_HOURS_SCHEDULE,
        priority: "normal",
        nowMs: now,
      }),
    ).toBe(false);
  });

  it("computes DND presets cleanly", () => {
    const now = localTs(21, 15);
    expect(computeDndUntilPreset("off", now)).toBeNull();
    expect(computeDndUntilPreset("indefinite", now)).toBe(-1);
    expect(isDndActive(-1, now)).toBe(true);
    expect(computeDndUntilPreset("30m", now)).toBe(now + 30 * 60_000);
    expect(computeDndUntilPreset("1h", now)).toBe(now + 60 * 60_000);
    expect(computeDndUntilPreset("2h", now)).toBe(now + 120 * 60_000);
    const tomorrow = computeDndUntilPreset("tomorrow", now);
    expect(tomorrow).not.toBeNull();
    const tomorrowDate = new Date(tomorrow as number);
    expect(tomorrowDate.getDate()).toBe(16);
    expect(tomorrowDate.getHours()).toBe(9);
    expect(tomorrowDate.getMinutes()).toBe(0);
  });

  it("validates NotificationRecord payloads with sensible defaults", () => {
    const parsed = NotificationRecord.parse({
      id: "notif-1",
      kind: "agent.approval",
      priority: "urgent",
      title: "Approval requested",
      hostId: "host-1",
      agentId: "agent-1",
      createdAt: 1000,
      updatedAt: 1000,
    });
    expect(parsed.body).toBe("");
    expect(parsed.readAt).toBeNull();
    expect(parsed.dismissedAt).toBeNull();
  });

  it("derives canonical cross-channel tags, DND display states, and read-all filters", () => {
    expect(notificationTagForTarget({ agentId: "ag-1", notificationId: "n-1" })).toBe("ramulus:ag-1");
    expect(notificationTagForTarget({ companionId: "companion-1" })).toBe("ramulus:companion:companion-1");
    expect(notificationTagForTarget({ scheduleId: "sched-1" })).toBe("ramulus:plan:sched-1");
    expect(notificationTagForTarget({ groupKey: "computer.handoff:h1" })).toBe("ramulus:group:computer.handoff:h1");
    expect(notificationTagForTarget({ hostId: "h-1" })).toBe("ramulus:host:h-1");

    const now = localTs(15, 0);
    expect(resolveActiveDndState(null, now)).toBe("off");
    expect(resolveActiveDndState(now - 1000, now)).toBe("off");
    expect(resolveActiveDndState(-1, now)).toBe("indefinite");
    expect(resolveActiveDndState(now + 1800_000, now)).toBe("timed");

    expect(notificationKindToPushEvent("agent.approval")).toBe("needs_approval");
    expect(notificationKindToPushEvent("agent.question")).toBe("needs_answer");
    expect(notificationKindToPushEvent("plan.failed")).toBe("failed");
    expect(notificationKindToPushEvent("companion.message", { hasChoices: true })).toBe("needs_answer");
    expect(notificationKindToPushEvent("companion.message")).toBe("completed");
    expect(notificationKindToPushEvent("host.alert")).toBeNull();

    expect(
      NotificationReadAllInput.parse({
        scheduleId: "sched-1",
        groupPrefix: "computer.handoff:",
        kinds: ["agent.approval", "agent.question"],
      }),
    ).toEqual({
      scheduleId: "sched-1",
      groupPrefix: "computer.handoff:",
      kinds: ["agent.approval", "agent.question"],
    });
  });
});
