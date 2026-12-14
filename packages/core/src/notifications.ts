// Unified cross-platform notification contracts, quiet-hours / Do Not Disturb rules, and HTTP routes.
import { z } from "zod";
import { Id } from "./model.ts";
import { boundedNonEmptyString, boundedString, boundedTrimmedNullableString } from "./text-bounds.ts";

export const NotificationKind = z.enum([
  "agent.approval",
  "agent.question",
  "agent.completed",
  "agent.failed",
  "companion.message",
  "plan.failed",
  "host.alert",
]);
export type NotificationKind = z.infer<typeof NotificationKind>;

export const NotificationPriority = z.enum(["urgent", "normal", "low"]);
export type NotificationPriority = z.infer<typeof NotificationPriority>;

export const NotificationLocale = z.enum(["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-BR", "ru"]);
export type NotificationLocale = z.infer<typeof NotificationLocale>;

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const QuietHoursSchedule = z.object({
  enabled: z.boolean().default(false),
  /** Start of quiet window in 24h local time (`HH:MM`, e.g. `"23:00"`). */
  start: z.string().regex(HHMM_RE).default("23:00"),
  /** End of quiet window in 24h local time (`HH:MM`, e.g. `"08:00"`). */
  end: z.string().regex(HHMM_RE).default("08:00"),
  /** Allow urgent approval/question alerts to break through quiet hours. */
  allowUrgent: z.boolean().default(true),
});
export type QuietHoursSchedule = z.infer<typeof QuietHoursSchedule>;

export const DEFAULT_QUIET_HOURS_SCHEDULE: QuietHoursSchedule = {
  enabled: false,
  start: "23:00",
  end: "08:00",
  allowUrgent: true,
};

export const NotificationRecord = z.object({
  id: Id,
  kind: NotificationKind,
  priority: NotificationPriority,
  title: boundedNonEmptyString(160, "Ramulus"),
  body: boundedString(600).default(""),
  hostId: Id,
  workspaceId: Id.nullable().default(null),
  agentId: Id.nullable().default(null),
  companionId: Id.nullable().default(null),
  scheduleId: Id.nullable().default(null),
  runId: Id.nullable().default(null),
  deepLink: boundedTrimmedNullableString(256).default(null),
  groupKey: boundedTrimmedNullableString(160).default(null),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  readAt: z.number().int().nullable().default(null),
  dismissedAt: z.number().int().nullable().default(null),
});
export type NotificationRecord = z.infer<typeof NotificationRecord>;

export const NotificationListResponse = z.object({
  notifications: z.array(NotificationRecord),
  unreadCount: z.number().int().nonnegative(),
  urgentUnreadCount: z.number().int().nonnegative(),
});
export type NotificationListResponse = z.infer<typeof NotificationListResponse>;

export const NotificationReadAllInput = z.object({
  agentId: Id.optional(),
  companionId: Id.optional(),
  scheduleId: Id.optional(),
  groupKey: z.string().trim().min(1).max(160).optional(),
  groupPrefix: z.string().trim().min(1).max(160).optional(),
  kinds: z.array(NotificationKind).max(16).optional(),
  before: z.number().int().optional(),
});
export type NotificationReadAllInput = z.infer<typeof NotificationReadAllInput>;

export const NotificationClearInput = z.object({
  readOnly: z.boolean().optional(),
});
export type NotificationClearInput = z.infer<typeof NotificationClearInput>;

export const DndPreset = z.enum(["off", "30m", "1h", "2h", "tomorrow", "indefinite"]);
export type DndPreset = z.infer<typeof DndPreset>;

export function isUrgentNotificationKind(kind: NotificationKind): boolean {
  return kind === "agent.approval" || kind === "agent.question" || kind === "agent.failed" || kind === "plan.failed";
}

export function defaultNotificationPriority(kind: NotificationKind): NotificationPriority {
  if (kind === "agent.approval" || kind === "agent.question" || kind === "agent.failed" || kind === "plan.failed") {
    return "urgent";
  }
  return "normal";
}

export function isActiveNotification(item: Pick<NotificationRecord, "dismissedAt">): boolean {
  return item.dismissedAt === null;
}

export function isUnreadNotification(item: Pick<NotificationRecord, "readAt" | "dismissedAt">): boolean {
  return item.dismissedAt === null && item.readAt === null;
}

/**
 * Canonical cross-channel OS notification collapse/replacement tag shared by
 * Desktop Electron, Web/PWA local notifications, Service Worker Web Push,
 * Capacitor LocalNotifications, and FCM Android notifications.
 */
export function notificationTagForTarget(target: {
  agentId?: string | null | undefined;
  companionId?: string | null | undefined;
  scheduleId?: string | null | undefined;
  hostId?: string | null | undefined;
  notificationId?: string | null | undefined;
  groupKey?: string | null | undefined;
}): string {
  if (target.agentId) return `ramulus:${target.agentId}`;
  if (target.companionId) return `ramulus:companion:${target.companionId}`;
  if (target.scheduleId) return `ramulus:plan:${target.scheduleId}`;
  if (target.groupKey) return `ramulus:group:${target.groupKey}`;
  if (target.notificationId) return `ramulus:notif:${target.notificationId}`;
  if (target.hostId) return `ramulus:host:${target.hostId}`;
  return "ramulus:event";
}

/**
 * Resolves the UI display state for `dndUntil`: returns `"off"` when inactive,
 * `"indefinite"` for `-1`, and `"custom"` for an active finite timestamp so UI
 * controls never misreport a timed DND window (e.g. 30m or tomorrow) as another preset.
 */
export function resolveActiveDndState(
  dndUntil: number | null | undefined,
  nowMs = Date.now(),
): "off" | "indefinite" | "timed" {
  if (!isDndActive(dndUntil, nowMs)) return "off";
  return dndUntil === -1 ? "indefinite" : "timed";
}

/** Maps a canonical `NotificationKind` to the redacted stateless push wire event kind. */
export function notificationKindToPushEvent(
  kind: NotificationKind,
  opts?: { hasChoices?: boolean | undefined },
): "needs_approval" | "needs_answer" | "completed" | "failed" | null {
  switch (kind) {
    case "agent.approval":
      return "needs_approval";
    case "agent.question":
      return "needs_answer";
    case "agent.completed":
      return "completed";
    case "agent.failed":
    case "plan.failed":
      return "failed";
    case "companion.message":
      return opts?.hasChoices ? "needs_answer" : "completed";
    case "host.alert":
      return null;
  }
}

/** Parses `HH:MM` into minutes since midnight (`0..1439`), or `null` when malformed. */
export function parseQuietMinutes(hhmm: string): number | null {
  const m = HHMM_RE.exec(hhmm.trim());
  if (!m) return null;
  const h = Number.parseInt(m[1] ?? "", 10);
  const min = Number.parseInt(m[2] ?? "", 10);
  if (!Number.isFinite(h) || !Number.isFinite(min)) return null;
  return h * 60 + min;
}

/**
 * Evaluates whether `nowMs` falls inside a local-time quiet window.
 * Supports both same-day (`13:00–14:00`) and overnight wrap-around (`23:00–08:00`) ranges.
 */
export function isWithinQuietHours(schedule: QuietHoursSchedule | null | undefined, nowMs = Date.now()): boolean {
  if (!schedule?.enabled) return false;
  const start = parseQuietMinutes(schedule.start);
  const end = parseQuietMinutes(schedule.end);
  if (start === null || end === null || start === end) return false;
  const d = new Date(nowMs);
  const cur = d.getHours() * 60 + d.getMinutes();
  if (start < end) {
    return cur >= start && cur < end;
  }
  return cur >= start || cur < end;
}

/**
 * Returns `true` when `dndUntil` represents an active Do Not Disturb state (`-1` = manual indefinite,
 * or an epoch timestamp strictly in the future).
 */
export function isDndActive(dndUntil: number | null | undefined, nowMs = Date.now()): boolean {
  if (dndUntil === null || dndUntil === undefined) return false;
  if (dndUntil === -1) return true;
  return Number.isFinite(dndUntil) && dndUntil > nowMs;
}

/**
 * Returns `true` when delivery should be suppressed due to manual/timed DND or scheduled quiet hours.
 * Manual/timed DND mutes all notifications; scheduled quiet hours allow `urgent` alerts when `allowUrgent` is true.
 */
export function isNotificationSuppressedByDnd(opts: {
  dndUntil: number | null | undefined;
  quietHours: QuietHoursSchedule | null | undefined;
  priority: NotificationPriority;
  nowMs?: number;
}): boolean {
  const nowMs = opts.nowMs ?? Date.now();
  if (isDndActive(opts.dndUntil, nowMs)) return true;
  if (isWithinQuietHours(opts.quietHours, nowMs)) {
    if (opts.priority === "urgent" && opts.quietHours?.allowUrgent) return false;
    return true;
  }
  return false;
}

/** Computes a target `dndUntil` value (`null`, `-1`, or epoch ms) for a quick DND preset. */
export function computeDndUntilPreset(preset: DndPreset, nowMs = Date.now()): number | null {
  switch (preset) {
    case "off":
      return null;
    case "indefinite":
      return -1;
    case "30m":
      return Math.trunc(nowMs + 30 * 60_000);
    case "1h":
      return Math.trunc(nowMs + 60 * 60_000);
    case "2h":
      return Math.trunc(nowMs + 120 * 60_000);
    case "tomorrow": {
      const next = new Date(nowMs);
      next.setDate(next.getDate() + 1);
      next.setHours(9, 0, 0, 0);
      return next.getTime();
    }
  }
}

export const NotificationRoutes = {
  notifications: "/api/notifications",
  notificationRead: (id: string) => `/api/notifications/${encodeURIComponent(id)}/read`,
  notificationsReadAll: "/api/notifications/read-all",
  notificationDismiss: (id: string) => `/api/notifications/${encodeURIComponent(id)}/dismiss`,
  notificationsClear: "/api/notifications/clear",
} as const;
