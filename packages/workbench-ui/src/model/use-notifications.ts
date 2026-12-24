// Unified client notification engine:
// - Consumes authoritative Host `notifications` stream (`agent.*`, `companion.*`, `plan.*`, handoffs, gates)
// - Synthesizes client-side Host connectivity alerts (`host.alert`) when a Host drops offline/unauthorized
// - Enforces DND, Quiet Hours, active-target suppression, foreground non-urgent host.alert quietness, and leading-edge burst coalescing
// - Guarantees single-sound playback (never double chime + OS beep, never chimes when suppressed)
// - Syncs per-device push preferences (`mutedKinds`, `mutedEvents`, `locale`, `dndUntil`, `quietHours`)
// - Auto-dismisses OS banners and auto-marks notifications read when viewing the target in foreground
import {
  type CompanionSummary,
  isActiveNotification,
  isNotificationSuppressedByDnd,
  isUnreadNotification,
  isUrgentNotificationKind,
  type NotificationKind,
  notificationTagForTarget,
} from "@ramulus/core";
import { useCallback, useEffect, useRef } from "react";
import { useHostStore, useHostTree } from "../host.tsx";
import { useResolvedLocale, useT } from "../i18n.tsx";
import type { WorkbenchNotificationPayload, WorkbenchPlatform } from "../platform.ts";
import { useFormTier } from "../shell/context.ts";
import { activeKey as groupActiveKey } from "../state/layout.ts";
import { type NotificationPrefs, type UiState, type UiStore, useUi } from "../state/ui-store.ts";
import { isWindowInForeground } from "./window-foreground.ts";

let sharedAudioCtx: AudioContext | null = null;

/** Plays a soft, warm two-note harmonic chime using the Web Audio API (no external audio assets). */
export function playGentleChime(): void {
  try {
    const AudioCtor =
      globalThis.AudioContext ??
      (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtor) return;
    if (!sharedAudioCtx) sharedAudioCtx = new AudioCtor();
    const ctx = sharedAudioCtx;
    if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    const now = ctx.currentTime;
    const notes = [587.33, 880]; // D5 -> A5 calm fifth interval
    notes.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + i * 0.085);
      gain.gain.setValueAtTime(0.0001, now + i * 0.085);
      gain.gain.exponentialRampToValueAtTime(0.055, now + i * 0.085 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.085 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + i * 0.085);
      osc.stop(now + i * 0.085 + 0.3);
    });
  } catch {
    // Ignore audio context restrictions when autoplay is blocked
  }
}

export type NotificationPermissionState = "granted" | "denied" | "prompt" | "unsupported";

export function getNotificationPermissionState(platform: WorkbenchPlatform): NotificationPermissionState {
  if (platform.kind === "desktop") return "granted";
  if (typeof globalThis.Notification !== "undefined") {
    if (globalThis.Notification.permission === "granted") return "granted";
    if (globalThis.Notification.permission === "denied") return "denied";
    return "prompt";
  }
  if (platform.notifications) return "prompt";
  return "unsupported";
}

export async function checkNotificationPermission(platform: WorkbenchPlatform): Promise<NotificationPermissionState> {
  if (platform.notifications?.checkPermission) {
    try {
      return await platform.notifications.checkPermission();
    } catch {
      return getNotificationPermissionState(platform);
    }
  }
  return getNotificationPermissionState(platform);
}

export async function requestNotificationPermission(platform: WorkbenchPlatform): Promise<NotificationPermissionState> {
  if (platform.notifications?.requestPermission) {
    return platform.notifications.requestPermission();
  }
  if (platform.kind === "desktop") return "granted";
  if (typeof globalThis.Notification === "undefined") return "unsupported";
  try {
    const res = await globalThis.Notification.requestPermission();
    return res === "granted" ? "granted" : res === "denied" ? "denied" : "prompt";
  } catch {
    return "denied";
  }
}

export interface NotificationOpenTarget {
  agentId?: string;
  hostId?: string;
  companionId?: string;
  scheduleId?: string;
  notificationId?: string;
  deepLink?: string;
}

export async function dispatchSystemNotification(
  platform: WorkbenchPlatform,
  payload: Omit<WorkbenchNotificationPayload, "id"> & { id?: string },
  onOpen?: (target: NotificationOpenTarget) => void,
): Promise<boolean> {
  const id = payload.id ?? payload.tag ?? `ramulus:${Date.now()}`;
  const full: WorkbenchNotificationPayload = { ...payload, id };
  if (platform.notifications?.notify) {
    const result = await platform.notifications.notify(full);
    return result !== false;
  }
  if (typeof globalThis.Notification === "undefined" || globalThis.Notification.permission !== "granted") {
    return false;
  }
  try {
    const n = new globalThis.Notification(full.title, {
      body: full.body,
      ...(full.tag ? { tag: full.tag } : {}),
      silent: full.silent ?? true,
    });
    n.onclick = () => {
      try {
        window.focus();
      } catch {
        // Ignore window focus restrictions.
      }
      onOpen?.({
        ...(full.agentId ? { agentId: full.agentId } : {}),
        ...(full.hostId ? { hostId: full.hostId } : {}),
        ...(full.companionId ? { companionId: full.companionId } : {}),
        ...(full.scheduleId ? { scheduleId: full.scheduleId } : {}),
        ...(full.notificationId ? { notificationId: full.notificationId } : {}),
        ...(full.deepLink ? { deepLink: full.deepLink } : {}),
      });
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

/**
 * Delivers one system alert with guaranteed single-sound semantics:
 * - On Desktop & Web, plays Ramulus's gentle Web Audio chime and marks the OS banner `silent: true`
 *   so the user never hears both the chime and a jarring OS ping together.
 * - On Mobile (Capacitor), delegates audio cleanly to the native notification channel (`silent: !sound`).
 */
export async function deliverAlertWithSingleSound(
  platform: WorkbenchPlatform,
  sound: boolean,
  payload: Omit<WorkbenchNotificationPayload, "id" | "silent"> & { id?: string },
  onOpen?: (target: NotificationOpenTarget) => void,
): Promise<boolean> {
  const useNativeSound = platform.kind === "mobile" && sound;
  const ok = await dispatchSystemNotification(platform, { ...payload, silent: !useNativeSound }, onOpen);
  if (sound && platform.kind !== "mobile" && (ok || !platform.desktop?.windows)) {
    playGentleChime();
  }
  return ok;
}

/** Reads the currently focused tab key for a destination from UiState without needing ShellApi. */
function resolveActiveDestTabKey(uiState: UiState, dest: "workbench" | "plans"): string | null {
  if (uiState.dest !== dest) return null;
  if (dest === "plans") {
    const group = uiState.groups.plans;
    return group ? groupActiveKey(group) : null;
  }
  const ws = uiState.ws;
  const scope = ws ? `workbench@${ws}` : "workbench@-";
  const group = uiState.groups[scope];
  return group ? groupActiveKey(group) : null;
}

/**
 * Pure check for active-target suppression: always avoids buzzing or popping banners for
 * the exact Agent, Companion, or Plan the user is actively reading in the foreground.
 */
export function shouldSuppressActiveTarget(
  inForeground: boolean,
  uiState: UiState,
  primaryCompanionId: string | null | undefined,
  target: { agentId?: string | null; companionId?: string | null; scheduleId?: string | null },
  phone = false,
): boolean {
  if (!inForeground) return false;
  if (target.agentId) {
    const activeKey = resolveActiveDestTabKey(uiState, "workbench");
    if (activeKey === `agent:${target.agentId}`) return true;
  }
  if (target.companionId && !(phone && uiState.mobileView === "hub")) {
    const activeCompanionId = uiState.selectedCompanionRef?.companionId ?? primaryCompanionId ?? null;
    if (uiState.dest === "companion" && (!activeCompanionId || activeCompanionId === target.companionId)) {
      return true;
    }
  }
  if (target.scheduleId) {
    const activeKey = resolveActiveDestTabKey(uiState, "plans");
    if (activeKey === `schedule:${target.scheduleId}`) return true;
  }
  return false;
}

/** Checks whether a specific `NotificationKind` is enabled in user notification preferences. */
export function isNotificationKindEnabled(kind: NotificationKind, prefs: NotificationPrefs): boolean {
  if (!prefs.enabled) return false;
  switch (kind) {
    case "agent.approval":
    case "agent.question":
      return prefs.onAttention;
    case "agent.completed":
      return prefs.onCompleted;
    case "agent.failed":
      return prefs.onFailed;
    case "companion.message":
      return prefs.onCompanion;
    case "plan.failed":
      return prefs.onPlanFailed;
    case "host.alert":
      return prefs.onHostAlert;
  }
}

export type MutedPushEvent = "needs_approval" | "needs_answer" | "completed" | "failed";

/** Derives legacy muted push event names for remote Host push registration from `NotificationPrefs`. */
export function deriveMutedPushEvents(
  prefs: Pick<NotificationPrefs, "enabled" | "onAttention" | "onCompleted" | "onFailed">,
): MutedPushEvent[] {
  const muted: MutedPushEvent[] = [];
  if (!prefs.enabled) {
    return ["needs_approval", "needs_answer", "completed", "failed"];
  }
  if (!prefs.onAttention) muted.push("needs_approval", "needs_answer");
  if (!prefs.onCompleted) muted.push("completed");
  if (!prefs.onFailed) muted.push("failed");
  return muted;
}

/** Derives exact muted `NotificationKind` entries for per-device Host push registration. */
export function deriveMutedNotificationKinds(
  prefs: Pick<
    NotificationPrefs,
    "enabled" | "onAttention" | "onCompleted" | "onFailed" | "onCompanion" | "onPlanFailed"
  >,
): NotificationKind[] {
  if (!prefs.enabled) {
    return ["agent.approval", "agent.question", "agent.completed", "agent.failed", "companion.message", "plan.failed"];
  }
  const muted: NotificationKind[] = [];
  if (!prefs.onAttention) muted.push("agent.approval", "agent.question");
  if (!prefs.onCompleted) muted.push("agent.completed");
  if (!prefs.onFailed) muted.push("agent.failed");
  if (!prefs.onCompanion) muted.push("companion.message");
  if (!prefs.onPlanFailed) muted.push("plan.failed");
  return muted;
}

interface QueuedBurstItem {
  payload: Omit<WorkbenchNotificationPayload, "id" | "silent"> & { id?: string };
  onOpen?: (target: NotificationOpenTarget) => void;
}

const BURST_WINDOW_MS = 1_500;
const HOST_ALERT_COOLDOWN_MS = 15_000;
const HOST_OFFLINE_GRACE_MS = 12_000;

/**
 * Unified notification engine:
 * - Watches authoritative Host `notifications` stream (`agent.*`, `companion.*`, `plan.*`, handoffs, gates)
 * - Watches client-observed Host disconnect / unauthorized transitions (`host.alert`)
 * - Enforces DND, Quiet Hours, active-target suppression, foreground non-urgent host.alert quietness, and leading-edge burst coalescing
 * - Auto-dismisses OS banners and marks unread notifications read when focusing the target in foreground
 * - Syncs device push preferences (`locale`, `mutedKinds`, `mutedEvents`, `dndUntil`, `quietHours`) to connected Hosts
 */
export function useAgentNotifications(
  platform: WorkbenchPlatform,
  ui: UiStore,
  onOpenAgent: (agentId: string, hostId?: string) => void,
  onOpenCompanion?: (companion: CompanionSummary | { companionId?: string; hostId?: string }) => void,
  onOpenPlans?: (scheduleId?: string) => void,
  onOpenHost?: (hostId?: string) => void,
  onOpenUri?: (url: string) => void,
): void {
  const t = useT();
  const store = useHostStore();
  const primaryCompanionId = useHostTree((s) => s.primaryCompanionId);
  const notifications = useHostTree((s) => s.notifications);
  const hostSources = useHostTree((s) => s.hostSources);
  const host = useHostTree((s) => s.host);
  const connection = useHostTree((s) => s.connection);
  const silentPause = useHostTree((s) => Boolean(s.silentReconnectGrace));
  const localePref = useUi((s) => s.prefs.locale);
  const locale = useResolvedLocale(localePref);
  const notifPrefs = useUi((s) => s.prefs.notifications);

  const prevNotifRef = useRef<Map<string, number> | null>(null);
  const prevHostConnRef = useRef<Map<string, string> | null>(null);
  const pendingOfflineTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const lastFiredRef = useRef<Map<string, number>>(new Map());
  const lastNonUrgentSentAtRef = useRef<number>(0);
  const burstQueueRef = useRef<QueuedBurstItem[]>([]);
  const burstTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onOpenRef = useRef(onOpenAgent);
  onOpenRef.current = onOpenAgent;
  const onOpenCompanionRef = useRef(onOpenCompanion);
  onOpenCompanionRef.current = onOpenCompanion;
  const onOpenPlansRef = useRef(onOpenPlans);
  onOpenPlansRef.current = onOpenPlans;
  const onOpenHostRef = useRef(onOpenHost);
  onOpenHostRef.current = onOpenHost;
  const onOpenUriRef = useRef(onOpenUri);
  onOpenUriRef.current = onOpenUri;

  const openTarget = useCallback((target: NotificationOpenTarget) => {
    if (
      target.deepLink &&
      (target.deepLink.startsWith("ramulus://computer/") || target.deepLink.startsWith("ramulus://browser/")) &&
      onOpenUriRef.current
    ) {
      onOpenUriRef.current(target.deepLink);
      return;
    }
    if (target.agentId) onOpenRef.current(target.agentId, target.hostId);
    else if (target.companionId) {
      onOpenCompanionRef.current?.({
        companionId: target.companionId,
        ...(target.hostId ? { hostId: target.hostId } : {}),
      });
    } else if (target.scheduleId) onOpenPlansRef.current?.(target.scheduleId);
    else if (target.deepLink && onOpenUriRef.current) onOpenUriRef.current(target.deepLink);
    else if (target.hostId) onOpenHostRef.current?.(target.hostId);
  }, []);

  // Cleanup burst timer on unmount.
  useEffect(() => {
    return () => {
      if (burstTimerRef.current) {
        clearTimeout(burstTimerRef.current);
        burstTimerRef.current = null;
      }
      burstQueueRef.current = [];
    };
  }, []);

  // Auto-dismiss OS banners AND auto-resolve unread Host notifications when actively viewing the target in foreground.
  const activeAgentId = useUi((s) => {
    const key = resolveActiveDestTabKey(s, "workbench");
    return key?.startsWith("agent:") ? key.slice("agent:".length) : null;
  });
  const activeCompanionId = useUi((s) =>
    s.dest === "companion" ? (s.selectedCompanionRef?.companionId ?? null) : null,
  );
  const activePlanId = useUi((s) => {
    const key = resolveActiveDestTabKey(s, "plans");
    return key?.startsWith("schedule:") ? key.slice("schedule:".length) : null;
  });
  // The phone inbox covers its cached conversation. Only an open thread can clear its alerts.
  const phone = useFormTier() === "mobile";
  const inCompanionDest = useUi((s) => s.dest === "companion" && (!phone || s.mobileView === "detail"));
  const resolvedActiveCompanionId = inCompanionDest ? (activeCompanionId ?? primaryCompanionId ?? null) : null;

  useEffect(() => {
    if (!isWindowInForeground()) return;
    if (activeAgentId) {
      void platform.notifications?.dismissByTag?.(notificationTagForTarget({ agentId: activeAgentId })).catch(() => {});
      const hasUnread = (notifications ?? []).some((n) => isUnreadNotification(n) && n.agentId === activeAgentId);
      if (hasUnread) {
        void store.client.markAllNotificationsRead?.({ agentId: activeAgentId }).catch(() => {});
      }
    }
  }, [activeAgentId, notifications, platform, store]);

  useEffect(() => {
    if (!isWindowInForeground()) return;
    if (resolvedActiveCompanionId) {
      void platform.notifications
        ?.dismissByTag?.(notificationTagForTarget({ companionId: resolvedActiveCompanionId }))
        .catch(() => {});
      const hasUnread = (notifications ?? []).some(
        (n) => isUnreadNotification(n) && n.companionId === resolvedActiveCompanionId,
      );
      if (hasUnread) {
        void store.client.markAllNotificationsRead?.({ companionId: resolvedActiveCompanionId }).catch(() => {});
      }
    }
  }, [notifications, platform, resolvedActiveCompanionId, store]);

  useEffect(() => {
    if (!isWindowInForeground()) return;
    if (activePlanId) {
      void platform.notifications
        ?.dismissByTag?.(notificationTagForTarget({ scheduleId: activePlanId }))
        .catch(() => {});
      const hasUnread = (notifications ?? []).some((n) => isUnreadNotification(n) && n.scheduleId === activePlanId);
      if (hasUnread) {
        void store.client.markAllNotificationsRead?.({ scheduleId: activePlanId }).catch(() => {});
      }
    }
  }, [activePlanId, notifications, platform, store]);

  // Sync device push routing preferences (locale, mutedKinds, mutedEvents, DND, Quiet Hours) to connected Hosts.
  const {
    enabled: notifEnabled,
    onAttention,
    onCompleted,
    onFailed,
    onCompanion,
    onPlanFailed,
    dndUntil,
    quietHours,
  } = notifPrefs;
  useEffect(() => {
    const syncPush = platform.notifications?.syncPushPreferences;
    if (!syncPush || connection !== "live") return;
    const timer = setTimeout(() => {
      void syncPush({
        locale,
        mutedEvents: deriveMutedPushEvents({ enabled: notifEnabled, onAttention, onCompleted, onFailed }),
        mutedKinds: deriveMutedNotificationKinds({
          enabled: notifEnabled,
          onAttention,
          onCompleted,
          onFailed,
          onCompanion,
          onPlanFailed,
        }),
        dndUntil,
        quietHours,
      }).catch(() => {});
    }, 500);
    return () => clearTimeout(timer);
  }, [
    connection,
    dndUntil,
    locale,
    notifEnabled,
    onAttention,
    onCompleted,
    onFailed,
    onCompanion,
    onPlanFailed,
    platform.notifications,
    quietHours,
  ]);

  const emitOrCoalesce = useCallback(
    (item: QueuedBurstItem, urgent: boolean, prefs: NotificationPrefs) => {
      if (!urgent) {
        const now = Date.now();
        // Leading-edge burst coalescing: deliver the first non-urgent alert immediately with zero lag,
        // and coalesce any rapid follow-ups within BURST_WINDOW_MS into one clean summary banner.
        if (!burstTimerRef.current && now - lastNonUrgentSentAtRef.current >= BURST_WINDOW_MS) {
          lastNonUrgentSentAtRef.current = now;
          void deliverAlertWithSingleSound(platform, prefs.sound, item.payload, item.onOpen);
          return;
        }
        burstQueueRef.current.push(item);
        if (!burstTimerRef.current) {
          burstTimerRef.current = setTimeout(() => {
            burstTimerRef.current = null;
            const batch = burstQueueRef.current.splice(0);
            const latest = batch.at(-1);
            if (!latest) return;
            lastNonUrgentSentAtRef.current = Date.now();
            if (batch.length === 1) {
              void deliverAlertWithSingleSound(platform, prefs.sound, latest.payload, latest.onOpen);
            } else {
              void deliverAlertWithSingleSound(
                platform,
                prefs.sound,
                {
                  id: `ramulus:burst:${Date.now()}`,
                  tag: "ramulus:burst",
                  title: t("notif.coalescedTitle", { n: batch.length }),
                  body: t("notif.coalescedBody"),
                  priority: "normal",
                },
                latest.onOpen,
              );
            }
          }, BURST_WINDOW_MS);
        }
        return;
      }

      void deliverAlertWithSingleSound(platform, prefs.sound, item.payload, item.onOpen);
    },
    [platform, t],
  );

  // 1. Authoritative Host notifications stream watcher (single source of truth for Agent, Companion, Plan, Handoff & Gate alerts).
  useEffect(() => {
    if (connection !== "live" || !notifications) return;
    const prev = prevNotifRef.current;
    const nextMap = new Map<string, number>();
    for (const n of notifications) {
      nextMap.set(n.id, n.updatedAt);
    }
    prevNotifRef.current = nextMap;
    // Skip initial hydration snapshot so launching the Workbench never replays historical alerts.
    if (!prev) return;

    const now = Date.now();
    const inForeground = isWindowInForeground();
    const uiState = ui.getState();

    for (const n of notifications) {
      if (!isActiveNotification(n) || !isUnreadNotification(n)) continue;
      const prevUpdatedAt = prev.get(n.id);
      if (prevUpdatedAt !== undefined && prevUpdatedAt >= n.updatedAt) continue;

      if (!isNotificationKindEnabled(n.kind, notifPrefs)) continue;
      if (
        isNotificationSuppressedByDnd({
          dndUntil: notifPrefs.dndUntil,
          quietHours: notifPrefs.quietHours,
          priority: n.priority,
          nowMs: now,
        })
      ) {
        continue;
      }
      if (
        shouldSuppressActiveTarget(
          inForeground,
          uiState,
          primaryCompanionId,
          {
            agentId: n.agentId,
            companionId: n.companionId,
            scheduleId: n.scheduleId,
          },
          phone,
        )
      ) {
        continue;
      }

      const dedupeKey = `notif:${n.id}:${n.updatedAt}`;
      if (now - (lastFiredRef.current.get(dedupeKey) ?? 0) < 3000) continue;
      lastFiredRef.current.set(dedupeKey, now);

      const urgent = n.priority === "urgent" || isUrgentNotificationKind(n.kind);
      const tag = notificationTagForTarget({
        agentId: n.agentId,
        companionId: n.companionId,
        scheduleId: n.scheduleId,
        groupKey: n.groupKey,
        notificationId: n.id,
      });

      emitOrCoalesce(
        {
          payload: {
            id: n.id,
            updatedAt: n.updatedAt,
            tag,
            title: n.title || "Ramulus",
            body: n.body || "",
            priority: n.priority,
            notificationId: n.id,
            ...(n.agentId ? { agentId: n.agentId } : {}),
            ...(n.hostId ? { hostId: n.hostId } : {}),
            ...(n.companionId ? { companionId: n.companionId } : {}),
            ...(n.scheduleId ? { scheduleId: n.scheduleId } : {}),
            ...(n.deepLink ? { deepLink: n.deepLink } : {}),
          },
          onOpen: openTarget,
        },
        urgent,
        notifPrefs,
      );
    }
  }, [connection, emitOrCoalesce, notifPrefs, notifications, openTarget, phone, primaryCompanionId, ui]);

  // 2. Client-side Host disconnect / unauthorized alert watcher (a disconnected Host cannot emit SSE about itself).
  useEffect(() => {
    const timers = pendingOfflineTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    const entries =
      hostSources && hostSources.length > 0
        ? hostSources
            .filter((s) => s.enabled)
            .map((s) => ({
              key: s.key,
              name: s.name || s.key,
              status: s.connection,
              silentPause: s.silentReconnectGrace,
            }))
        : host
          ? [{ key: host.id, name: host.name || "Ramulus", status: connection, silentPause }]
          : [];

    const prev = prevHostConnRef.current;
    const next = new Map(entries.map((e) => [e.key, e.status]));
    prevHostConnRef.current = next;
    const timers = pendingOfflineTimersRef.current;
    // Cancel pending offline timers for hosts that were removed or paused.
    for (const [key, timer] of timers) {
      if (!next.has(key)) {
        clearTimeout(timer);
        timers.delete(key);
      }
    }
    if (!prev) return;

    const emitHostAlert = (entry: { key: string; name: string; status: string }, urgent: boolean) => {
      const now = Date.now();
      const priority = urgent ? "urgent" : "normal";
      if (
        isNotificationSuppressedByDnd({
          dndUntil: notifPrefs.dndUntil,
          quietHours: notifPrefs.quietHours,
          priority,
          nowMs: now,
        })
      ) {
        return;
      }
      if (isWindowInForeground() && !urgent) return;

      const cooldownKey = `host:${entry.key}:${urgent ? "unauthorized" : "offline"}`;
      if (now - (lastFiredRef.current.get(cooldownKey) ?? 0) < HOST_ALERT_COOLDOWN_MS) return;
      lastFiredRef.current.set(cooldownKey, now);

      const tag = notificationTagForTarget({ hostId: entry.key });
      void deliverAlertWithSingleSound(
        platform,
        notifPrefs.sound,
        {
          id: tag,
          tag,
          title: urgent ? t("notif.hostUnauthorizedTitle") : t("notif.hostOfflineTitle"),
          body: urgent
            ? t("notif.hostUnauthorizedBody", { name: entry.name })
            : t("notif.hostOfflineBody", { name: entry.name }),
          hostId: entry.key,
          priority,
        },
        () => onOpenHostRef.current?.(entry.key),
      );
    };

    for (const entry of entries) {
      const oldStatus = prev.get(entry.key);
      const tag = notificationTagForTarget({ hostId: entry.key });
      // Auto-dismiss stale disconnect banner and cancel pending offline alert as soon as the Host recovers.
      if (entry.status === "live") {
        const pending = timers.get(entry.key);
        if (pending) {
          clearTimeout(pending);
          timers.delete(entry.key);
        }
        if (oldStatus && oldStatus !== "live") {
          void platform.notifications?.dismissByTag?.(tag).catch(() => {});
        }
        continue;
      }
      if (!notifPrefs.enabled || !notifPrefs.onHostAlert) continue;
      if (!oldStatus || oldStatus === "unauthorized") continue;

      // A hidden socket can close with a transport error before the OS
      // suspends the app. Wait for the SDK's visible recovery window.
      if (entry.silentPause && entry.status !== "unauthorized") {
        const pending = timers.get(entry.key);
        if (pending) clearTimeout(pending);
        timers.delete(entry.key);
        if (oldStatus === "live" || pending) next.set(entry.key, "live");
        continue;
      }

      if (entry.status === "unauthorized") {
        const pending = timers.get(entry.key);
        if (pending) {
          clearTimeout(pending);
          timers.delete(entry.key);
        }
        emitHostAlert(entry, true);
        continue;
      }

      if (oldStatus === "live" && entry.status === "reconnecting" && !timers.has(entry.key)) {
        const entrySnapshot = { ...entry };
        const timer = setTimeout(() => {
          timers.delete(entrySnapshot.key);
          const currentStatus = prevHostConnRef.current?.get(entrySnapshot.key);
          if (currentStatus === "reconnecting") {
            emitHostAlert(entrySnapshot, false);
          }
        }, HOST_OFFLINE_GRACE_MS);
        timers.set(entry.key, timer);
      }
    }
  }, [connection, host, hostSources, notifPrefs, platform, silentPause, t]);
}
