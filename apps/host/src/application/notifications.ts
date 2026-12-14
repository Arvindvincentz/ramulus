// Authoritative Host Notification Inbox service: SQLite persistence, group coalescing,
// cross-device read/dismiss sync via durable SSE events, and live badge count computation.
import { randomUUID } from "node:crypto";
import {
  defaultNotificationPriority,
  isUnreadNotification,
  type NotificationClearInput,
  type NotificationKind,
  type NotificationListResponse,
  type NotificationPriority,
  type NotificationReadAllInput,
  type NotificationRecord,
} from "@ramulus/core";
import type { Repo } from "../storage/repo.ts";

export interface RecordNotificationInput {
  kind: NotificationKind;
  priority?: NotificationPriority;
  title: string;
  body?: string;
  workspaceId?: string | null;
  agentId?: string | null;
  companionId?: string | null;
  scheduleId?: string | null;
  runId?: string | null;
  deepLink?: string | null;
  groupKey?: string | null;
  timestamp?: number;
}

export interface NotificationServiceOptions {
  repo: Repo;
  hostId: string;
  now?: () => number;
  maxRetained?: number;
}

const DEFAULT_MAX_RETAINED = 200;

export class NotificationService {
  private readonly repo: Repo;
  private readonly hostId: string;
  private readonly now: () => number;
  private readonly maxRetained: number;

  constructor(options: NotificationServiceOptions) {
    this.repo = options.repo;
    this.hostId = options.hostId;
    this.now = options.now ?? Date.now;
    this.maxRetained = options.maxRetained ?? DEFAULT_MAX_RETAINED;
  }

  record(input: RecordNotificationInput): NotificationRecord {
    const ts = Math.trunc(input.timestamp ?? this.now());
    const title = input.title.trim().slice(0, 160) || "Ramulus";
    const body = (input.body ?? "").trim().slice(0, 600);
    const priority = input.priority ?? defaultNotificationPriority(input.kind);
    const groupKey = input.groupKey?.trim().slice(0, 160) || null;
    const deepLink = input.deepLink?.trim().slice(0, 256) || null;

    return this.repo.write(() => {
      const existing = groupKey ? this.repo.activeUnreadNotificationByGroup(groupKey) : null;
      const next: NotificationRecord = existing
        ? {
            ...existing,
            kind: input.kind,
            priority,
            title,
            body,
            workspaceId: input.workspaceId ?? existing.workspaceId,
            agentId: input.agentId ?? existing.agentId,
            companionId: input.companionId ?? existing.companionId,
            scheduleId: input.scheduleId ?? existing.scheduleId,
            runId: input.runId ?? existing.runId,
            deepLink: deepLink ?? existing.deepLink,
            updatedAt: ts,
            readAt: null,
            dismissedAt: null,
          }
        : {
            id: `ntf_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
            kind: input.kind,
            priority,
            title,
            body,
            hostId: this.hostId,
            workspaceId: input.workspaceId ?? null,
            agentId: input.agentId ?? null,
            companionId: input.companionId ?? null,
            scheduleId: input.scheduleId ?? null,
            runId: input.runId ?? null,
            deepLink,
            groupKey,
            createdAt: ts,
            updatedAt: ts,
            readAt: null,
            dismissedAt: null,
          };
      const saved = this.repo.saveNotification(next);
      this.repo.pruneNotifications(this.maxRetained);
      return saved;
    });
  }

  list(
    opts: {
      limit?: number;
      unreadOnly?: boolean;
      includeDismissed?: boolean;
      filter?: (item: NotificationRecord) => boolean;
    } = {},
  ): NotificationListResponse {
    const all = this.repo.notifications({
      limit: opts.limit ?? this.maxRetained,
      ...(opts.unreadOnly !== undefined ? { unreadOnly: opts.unreadOnly } : {}),
      ...(opts.includeDismissed !== undefined ? { includeDismissed: opts.includeDismissed } : {}),
    });
    const notifications = opts.filter ? all.filter(opts.filter) : all;
    let unreadCount = 0;
    let urgentUnreadCount = 0;
    for (const item of notifications) {
      if (isUnreadNotification(item)) {
        unreadCount += 1;
        if (item.priority === "urgent") urgentUnreadCount += 1;
      }
    }
    return { notifications, unreadCount, urgentUnreadCount };
  }

  badgeCounts(filter?: (item: NotificationRecord) => boolean): { unreadCount: number; urgentUnreadCount: number } {
    if (!filter) {
      const row = this.repo.db
        .stmt<[number], { unreadCount: number; urgentUnreadCount: number }>(
          `SELECT
             COUNT(*) AS unreadCount,
             SUM(CASE WHEN priority = 'urgent' THEN 1 ELSE 0 END) AS urgentUnreadCount
           FROM (
             SELECT priority FROM notifications
             WHERE dismissed_at IS NULL AND read_at IS NULL
             ORDER BY updated_at DESC
             LIMIT ?
           )`,
        )
        .get(this.maxRetained);
      return {
        unreadCount: Number(row?.unreadCount ?? 0),
        urgentUnreadCount: Number(row?.urgentUnreadCount ?? 0),
      };
    }
    const res = this.list({ unreadOnly: true, limit: this.maxRetained, filter });
    return { unreadCount: res.unreadCount, urgentUnreadCount: res.urgentUnreadCount };
  }

  markRead(id: string): NotificationRecord | null {
    const existing = this.repo.notification(id);
    if (!existing) return null;
    if (existing.readAt !== null) return existing;
    const ts = Math.trunc(this.now());
    return this.repo.write(() =>
      this.repo.saveNotification({
        ...existing,
        readAt: ts,
      }),
    );
  }

  markAllRead(
    input: NotificationReadAllInput = {},
    filter?: (item: NotificationRecord) => boolean,
  ): { updated: number; notifications: NotificationRecord[] } {
    const activeUnread = this.repo.notifications({ unreadOnly: true, limit: this.maxRetained });
    const kindSet = input.kinds && input.kinds.length > 0 ? new Set(input.kinds) : null;
    const matches = activeUnread.filter((item) => {
      if (filter && !filter(item)) return false;
      if (input.agentId && item.agentId !== input.agentId) return false;
      if (input.companionId && item.companionId !== input.companionId) return false;
      if (input.scheduleId && item.scheduleId !== input.scheduleId) return false;
      if (input.groupKey && item.groupKey !== input.groupKey) return false;
      if (input.groupPrefix && (!item.groupKey || !item.groupKey.startsWith(input.groupPrefix))) return false;
      if (kindSet && !kindSet.has(item.kind)) return false;
      if (input.before !== undefined && item.updatedAt > input.before) return false;
      return true;
    });
    if (matches.length === 0) return { updated: 0, notifications: [] };
    const ts = Math.trunc(this.now());
    const saved = this.repo.write(() =>
      matches.map((item) =>
        this.repo.saveNotification({
          ...item,
          readAt: ts,
        }),
      ),
    );
    return { updated: saved.length, notifications: saved };
  }

  dismiss(id: string): NotificationRecord | null {
    const existing = this.repo.notification(id);
    if (!existing) return null;
    if (existing.dismissedAt !== null) return existing;
    const ts = Math.trunc(this.now());
    return this.repo.write(() =>
      this.repo.saveNotification({
        ...existing,
        readAt: existing.readAt ?? ts,
        dismissedAt: ts,
        updatedAt: Math.max(existing.updatedAt, ts),
      }),
    );
  }

  clear(
    input: NotificationClearInput = {},
    filter?: (item: NotificationRecord) => boolean,
  ): { cleared: number; ids: string[] } {
    const current = this.repo.notifications({ limit: this.maxRetained });
    const toRemove = current.filter((item) => {
      if (filter && !filter(item)) return false;
      if (input.readOnly && item.readAt === null) return false;
      return true;
    });
    if (toRemove.length === 0) return { cleared: 0, ids: [] };
    const ids = this.repo.write(() => this.repo.deleteNotifications(toRemove.map((i) => i.id)));
    return { cleared: ids.length, ids };
  }
}
