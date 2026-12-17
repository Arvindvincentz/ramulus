// Companion sidebar list & mobile switcher: ramulbot-inspired Pinned Companion portrait showcase
// with optimistic FLIP pin-switching choreography + serene Host-grouped rows,
// preserving each Companion's scoped Workbench window group (`companion@<companionId>`) on switch.
import { companionCopyItems } from "../model/entity-copy.ts";
import "./companion-dest-styles.ts";
import { resolveCompanionPalette } from "@ramulus/companion";
import type { CompanionSummary } from "@ramulus/core";
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { SidebarFilter } from "../shell/TreeRow.tsx";
import { foldSubmenu, type MenuItem } from "../ui/overlays.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { openCompanionCreateWizard } from "./CompanionCreateWizard.tsx";
import { useLiveCompanionPose } from "./companion-motion.ts";
import { useCompanionPhase } from "./companion-ref.ts";
import { type CompanionDisplayStatus, resolveCompanionDisplayStatus } from "./display-status.ts";
import { openCompanionViewTab } from "./keys.ts";
import {
  type HostCompanionGroup,
  sameCompanionRef,
  toCompanionRef,
  useCompanionActions,
  useCompanionSlice,
  useCompanionsDirectory,
} from "./use-companion.ts";

/** Rounded 5-point star glyph for pinned companion showcase & toggles (crisp filled/outlined states). */
export function PinStarIcon({ filled = false, size = 13 }: { filled?: boolean; size?: number }) {
  return (
    <svg
      className="companion-star-svg"
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={filled ? 1.1 : 1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M8 1.9l1.85 3.76 4.15.6-3 2.93.71 4.13L8 11.37l-3.71 1.95.71-4.13-3-2.93 4.15-.6L8 1.9Z" />
    </svg>
  );
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function companionMotionKey(companion: Pick<CompanionSummary, "hostId" | "companionId">): string {
  return `${companion.hostId}:${companion.companionId}`;
}

/** Live status of one Companion, subscribing granularly via `subscribeCompanion` so status & phases never go stale. */
export function useCompanionStatus(companion: CompanionSummary | null | undefined): CompanionDisplayStatus {
  const { connectionForHost } = useCompanionsDirectory();
  const companionId = companion?.companionId ?? null;
  const phase = useCompanionPhase(companionId);
  const quiet = useCompanionSlice(companionId, (s) =>
    companionId ? Boolean(s.companionConfigs?.[companionId]?.quiet) : false,
  );
  const pendingPermissions = useCompanionSlice(companionId, (s) =>
    companionId ? (s.companionPermissions?.[companionId]?.length ?? 0) : 0,
  );
  const online = companion ? connectionForHost(companion.hostId) === "live" : true;
  return resolveCompanionDisplayStatus(companion, { online, phase, quiet, pendingPermissions });
}

function formatCompactActivityTime(ts: number | null | undefined, locale: string, t: ReturnType<typeof useT>): string {
  if (!ts) return "";
  const now = new Date();
  const target = new Date(ts);
  const diffMin = Math.max(0, Math.floor((now.getTime() - ts) / 60_000));
  if (diffMin < 1) return "";
  const sameDay =
    now.getFullYear() === target.getFullYear() &&
    now.getMonth() === target.getMonth() &&
    now.getDate() === target.getDate();
  if (sameDay) {
    try {
      return target.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
    } catch {
      return "";
    }
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (
    yesterday.getFullYear() === target.getFullYear() &&
    yesterday.getMonth() === target.getMonth() &&
    yesterday.getDate() === target.getDate()
  ) {
    return t("companion.stream.yesterday");
  }
  try {
    return target.toLocaleDateString(locale, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

/** The status word with its dot: color is never the only signal. */
export function CompanionStatusLabel({
  status,
  className = "",
}: {
  status: CompanionDisplayStatus;
  className?: string;
}) {
  const t = useT();
  return (
    <span className={`companion-status${className ? ` ${className}` : ""}`} data-tone={status.tone}>
      <span className={`companion-status-dot${status.live ? " is-live" : ""}`} aria-hidden="true" />
      <span className="companion-status-word">{t(status.labelKey, status.labelValues)}</span>
    </span>
  );
}

function HostStatusLabel({ group }: { group: HostCompanionGroup }) {
  const t = useT();
  if (group.connection !== "live") {
    const reconnecting = group.connection === "connecting" || group.connection === "reconnecting";
    return (
      <span className="companion-status" data-tone={reconnecting ? "muted" : "offline"}>
        <span className={`companion-status-dot${reconnecting ? " is-live" : ""}`} aria-hidden="true" />
        <span className="companion-status-word">
          {t(reconnecting ? "companion.host.reconnecting" : "companion.displayStatus.offline")}
        </span>
      </span>
    );
  }
  const label = group.route ? t(`companion.route.${group.route}`) : group.local ? t("companion.host.local") : null;
  if (!label) return null;
  return (
    <span className="companion-status" data-tone="ready">
      <span className="companion-status-dot" aria-hidden="true" />
      <span className="companion-status-word">{label}</span>
    </span>
  );
}

function usePreview(companion: CompanionSummary, hostName: string) {
  const t = useT();
  const draft = useCompanionSlice(
    companion.companionId,
    (s) => s.companionDrafts?.[companion.companionId]?.text.trim() ?? "",
  );
  const queued = useCompanionSlice(
    companion.companionId,
    (s) =>
      (s.companionOutbox?.[companion.companionId] ?? []).filter(
        (item) => item.status === "queued_offline" || item.status === "sending",
      ).length,
  );
  if (draft) return { label: t("companion.list.draft"), text: draft.replace(/\s+/g, " "), tone: "draft" as const };
  if (queued > 0)
    return { label: null, text: t("companion.list.queued", { n: queued, host: hostName }), tone: "queued" as const };
  const latest = companion.latestMessage;
  if (!latest) return null;
  return {
    label: latest.role === "user" ? t("companion.list.you") : null,
    text: latest.text || latest.attachment || "",
    attachment: !latest.text && Boolean(latest.attachment),
    tone: "message" as const,
  };
}

function rowMenu(
  api: ReturnType<typeof useShell>,
  companion: CompanionSummary,
  isPinned: boolean,
  pinBusy: boolean,
  open: (
    view?: "talk" | "settings" | "studio" | null,
    panel?: "overview" | "workspaces" | "work" | "memory" | "files",
  ) => void,
  actions: {
    setPrimary: (companionId: string) => void;
    togglePin: (companion: CompanionSummary, nextPinned: boolean) => void;
    pauseCompanion: (companionId: string) => void;
    resumeCompanion: (companionId: string) => void;
    resetSession: (companionId: string) => void;
    markRead: (companionId: string, seq: number) => void;
    deleteCompanion: (companion: CompanionSummary) => void;
  },
): MenuItem[] {
  const { t } = api;
  const items: MenuItem[] = [];
  if (companion.unreadCount > 0) {
    items.push({
      label: t("companion.list.markRead"),
      icon: "check",
      run: () => actions.markRead(companion.companionId, 0),
    });
  }
  items.push({
    label: isPinned ? t("companion.list.unpin") : t("companion.list.pin"),
    icon: "pin",
    disabled: pinBusy,
    run: () => actions.togglePin(companion, !isPinned),
  });
  if (!companion.isPrimary && companion.status !== "archived") {
    items.push({
      label: t("companion.primary.set"),
      icon: "spark",
      run: () => actions.setPrimary(companion.companionId),
    });
  }
  items.push(
    { sep: true },
    ...companionCopyItems(api, companion),
    { sep: true },
    ...foldSubmenu(t("companion.menu.openView"), "panels", [
      { label: t("companion.studio.title"), icon: "palette", run: () => open("studio") },
      { label: t("companion.panel.overview"), icon: "inbox", run: () => open(null, "overview") },
      { label: t("companion.panel.workspaces"), icon: "branch", run: () => open(null, "workspaces") },
      { label: t("companion.panel.work"), icon: "goal", run: () => open(null, "work") },
      { label: t("companion.panel.memoryTriggers"), icon: "read", run: () => open(null, "memory") },
      { label: t("companion.panel.filesComputer"), icon: "folder", run: () => open(null, "files") },
    ]),
    { label: t("companion.view.settings"), icon: "sliders", run: () => open("settings") },
    { sep: true },
  );
  if (companion.status === "paused") {
    items.push({
      label: t("companion.enableNow"),
      icon: "play",
      run: () => actions.resumeCompanion(companion.companionId),
    });
  } else if (companion.status !== "archived") {
    items.push({
      label: t("companion.cfg.pauseAction"),
      icon: "pause",
      run: () => actions.pauseCompanion(companion.companionId),
    });
  }
  if (companion.hasNativeSession || companion.nativeSessionState === "live") {
    items.push({
      label: t("companion.session.reset"),
      icon: "reload",
      run: () => actions.resetSession(companion.companionId),
    });
  }
  items.push(
    { sep: true },
    {
      label: t("common.delete"),
      icon: "trash",
      danger: true,
      run: () => actions.deleteCompanion(companion),
    },
  );
  return items;
}

function useCompanionOpener(onNavigate?: () => void) {
  const api = useShell();
  const { selectCompanion } = useCompanionsDirectory();
  const { openPanel } = useCompanionActions();
  return (
    companion: CompanionSummary,
    view?: "talk" | "settings" | "studio" | null,
    panel?: "overview" | "workspaces" | "work" | "memory" | "files",
  ) => {
    triggerHaptic(api.platform, api.ui, "selection");
    selectCompanion(toCompanionRef(companion));
    if (view) {
      openCompanionViewTab(api, view, { companionId: companion.companionId });
    } else if (api.ui.getState().dest !== "companion") {
      api.go("companion");
    } else if (onNavigate) {
      openCompanionViewTab(api, "talk", { companionId: companion.companionId });
    }
    if (panel) {
      openPanel(panel);
      api.setRight(true);
    }
    onNavigate?.();
  };
}

function CompanionBadge({ companion, className = "" }: { companion: CompanionSummary; className?: string }) {
  const count = companion.blockingCount > 0 ? companion.blockingCount : companion.unreadCount;
  if (count <= 0) return null;
  return (
    <span
      className={`companion-row-badge num${companion.blockingCount > 0 ? " is-blocking" : ""}${className ? ` ${className}` : ""}`}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

/** Portrait tile inside the top Pinned Showcase shelf (inspired by ramulbot's starred showcase). */
function CompanionPinTile({
  companion,
  hostName,
  showHost,
  active,
  pinBusy,
  onTogglePin,
  onNavigate,
}: {
  companion: CompanionSummary;
  hostName: string;
  showHost: boolean;
  active: boolean;
  pinBusy: boolean;
  onTogglePin: (companion: CompanionSummary, nextPinned: boolean) => void;
  onNavigate?: (() => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const status = useCompanionStatus(companion);
  const turns = useCompanionSlice(active ? companion.companionId : null, (state) =>
    active ? state.companionTurns?.[companion.companionId] : undefined,
  );
  const pose = useLiveCompanionPose(companion.companionId, status.pose, turns ?? []);
  const open = useCompanionOpener(onNavigate);
  const { setPrimary, pauseCompanion, resumeCompanion, resetSession, markRead, deleteCompanion } =
    useCompanionActions();
  const palette = resolveCompanionPalette(companion.appearance);
  const statusText = status.announce ? t(status.labelKey, status.labelValues) : "";
  const timeLabel = formatCompactActivityTime(
    companion.latestMessage?.createdAt ?? companion.latestActivityAt,
    locale,
    t,
  );
  const subText =
    showHost && hostName ? hostName : timeLabel || (companion.isPrimary ? t("companion.primary.badge") : hostName);

  const confirmDelete = (target: CompanionSummary) => {
    void api.overlays
      .confirm({
        title: t("companion.dir.deleteTitle", { name: target.name }),
        body: t(target.isPrimary ? "companion.dir.deletePrimaryBody" : "companion.dir.deleteBody"),
        ok: t("common.delete"),
        danger: true,
      })
      .then((ok) => {
        if (ok)
          void deleteCompanion(target.companionId, false, {
            successToast: t("companion.dir.deleted", { name: target.name }),
          });
      });
  };

  const openTileMenu = (anchor: HTMLElement, point?: { x: number; y: number }) =>
    api.overlays.menu(
      anchor,
      rowMenu(api, companion, true, pinBusy, (view, panel) => open(companion, view, panel), {
        setPrimary: (id) => void setPrimary(id),
        togglePin: onTogglePin,
        pauseCompanion: (id) => void pauseCompanion(id),
        resumeCompanion: (id) => void resumeCompanion(id),
        resetSession: (id) => void resetSession(id),
        markRead: (id, seq) => void markRead(id, seq),
        deleteCompanion: confirmDelete,
      }),
      point ? { point } : { align: "end" },
    );

  return (
    <li
      className="companion-pin-item"
      data-companion-motion-id={companionMotionKey(companion)}
      data-active={active ? "true" : undefined}
      style={{ "--companion-tint": palette.coat, "--companion-tint-2": palette.accent } as CSSProperties}
    >
      <button
        type="button"
        className="companion-pin-tile"
        aria-current={active ? "page" : undefined}
        aria-label={[companion.name, t("companion.list.pinned"), statusText].filter(Boolean).join(" · ")}
        onClick={() => open(companion)}
        onContextMenu={(e) => {
          e.preventDefault();
          openTileMenu(e.currentTarget, { x: e.clientX, y: e.clientY });
        }}
      >
        <span className="companion-pin-face">
          <CompanionAvatar
            companionId={companion.companionId}
            followWork
            motion={active ? "hero" : "calm"}
            appearance={companion.appearance}
            state={active ? pose : status.pose}
            size={58}
          />
          <span className="companion-pin-corner-star" aria-hidden="true">
            <PinStarIcon filled size={10} />
          </span>
          <CompanionBadge companion={companion} className="companion-pin-unread-badge" />
        </span>

        <span className="companion-pin-copy">
          <span className="companion-pin-name-line">
            <span className="companion-pin-name">{companion.name}</span>
          </span>
          {status.announce ? (
            <CompanionStatusLabel status={status} className="companion-pin-status" />
          ) : subText ? (
            <span className="companion-pin-sub">{subText}</span>
          ) : null}
        </span>
      </button>

      <button
        type="button"
        className="ibtn companion-pin-act is-unpin"
        disabled={pinBusy}
        aria-pressed={true}
        aria-label={`${companion.name} · ${t("companion.list.unpin")}`}
        data-tip={t("companion.list.unpin")}
        onClick={(e) => {
          e.stopPropagation();
          onTogglePin(companion, false);
        }}
      >
        <PinStarIcon filled size={12} />
      </button>

      <button
        type="button"
        className="ibtn companion-pin-act is-more"
        aria-label={`${companion.name} · ${t("common.more")}`}
        aria-haspopup="menu"
        onClick={(e) => {
          e.stopPropagation();
          openTileMenu(e.currentTarget);
        }}
      >
        <Icon name="more" cls="xs" />
      </button>
    </li>
  );
}

function CompanionRow({
  drawer,
  companion,
  hostName,
  active,
  isPinned,
  pinBusy,
  onTogglePin,
  onNavigate,
}: {
  companion: CompanionSummary;
  hostName: string;
  active: boolean;
  drawer: boolean;
  isPinned: boolean;
  pinBusy: boolean;
  onTogglePin: (companion: CompanionSummary, nextPinned: boolean) => void;
  onNavigate?: (() => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const status = useCompanionStatus(companion);
  const preview = usePreview(companion, hostName);
  const open = useCompanionOpener(onNavigate);
  const { setPrimary, pauseCompanion, resumeCompanion, resetSession, markRead, deleteCompanion } =
    useCompanionActions();
  const palette = resolveCompanionPalette(companion.appearance);
  const confirmDelete = (target: CompanionSummary) => {
    void api.overlays
      .confirm({
        title: t("companion.dir.deleteTitle", { name: target.name }),
        body: t(target.isPrimary ? "companion.dir.deletePrimaryBody" : "companion.dir.deleteBody"),
        ok: t("common.delete"),
        danger: true,
      })
      .then((ok) => {
        if (ok)
          void deleteCompanion(target.companionId, false, {
            successToast: t("companion.dir.deleted", { name: target.name }),
          });
      });
  };
  const menu = (anchor: HTMLElement, point?: { x: number; y: number }) =>
    api.overlays.menu(
      anchor,
      rowMenu(api, companion, isPinned, pinBusy, (view, panel) => open(companion, view, panel), {
        setPrimary: (id) => void setPrimary(id),
        togglePin: onTogglePin,
        pauseCompanion: (id) => void pauseCompanion(id),
        resumeCompanion: (id) => void resumeCompanion(id),
        resetSession: (id) => void resetSession(id),
        markRead: (id, seq) => void markRead(id, seq),
        deleteCompanion: confirmDelete,
      }),
      point ? { point } : { align: "end" },
    );
  const statusText = status.announce ? t(status.labelKey, status.labelValues) : "";
  const timeLabel = !status.announce
    ? formatCompactActivityTime(companion.latestMessage?.createdAt ?? companion.latestActivityAt, locale, t)
    : "";
  return (
    <div
      className="companion-row-wrap"
      data-companion-motion-id={companionMotionKey(companion)}
      data-active={active ? "true" : undefined}
      style={{ "--companion-tint": palette.coat, "--companion-tint-2": palette.accent } as CSSProperties}
    >
      <button
        type="button"
        className="row companion-row"
        aria-current={active ? "page" : undefined}
        aria-label={[companion.name, statusText].filter(Boolean).join(" · ")}
        onClick={() => open(companion)}
        onContextMenu={(e) => {
          e.preventDefault();
          menu(e.currentTarget, { x: e.clientX, y: e.clientY });
        }}
      >
        <span className="companion-row-av">
          <CompanionAvatar
            companionId={companion.companionId}
            appearance={companion.appearance}
            state={status.pose}
            size={drawer ? 56 : 34}
          />
        </span>
        <span className="companion-row-copy">
          <span className="companion-row-top">
            <span className="companion-row-name">{companion.name}</span>
            {drawer && isPinned ? (
              <Icon name="pin" cls="xs" />
            ) : companion.isPrimary && !drawer ? (
              <span className="companion-row-primary-mark" title={t("companion.primary.badge")} aria-hidden="true">
                <Icon name="spark" cls="xs" />
              </span>
            ) : null}
            {status.announce && !(drawer && companion.blockingCount > 0) ? (
              <CompanionStatusLabel status={status} className="companion-row-status" />
            ) : timeLabel && !(drawer && active) ? (
              <span className="companion-row-time num">{timeLabel}</span>
            ) : null}
            <CompanionBadge companion={companion} />
            {drawer && active ? <Icon name="check" cls="sm companion-selected" /> : null}
          </span>
          <span className="companion-row-preview" data-tone={preview?.tone ?? "empty"}>
            {preview ? (
              <>
                {preview.label ? <b>{preview.label}</b> : null}
                {"attachment" in preview && preview.attachment ? <Icon name="clip" cls="xs" /> : null}
                <span className="companion-row-preview-text">{preview.text}</span>
              </>
            ) : (
              <span className="companion-row-preview-text">{t("companion.list.noMessages")}</span>
            )}
          </span>
        </span>
      </button>

      <div className="companion-row-acts" data-active={active ? "true" : undefined}>
        <button
          type="button"
          className={`ibtn sm companion-row-pin-btn${isPinned ? " is-pinned" : ""}`}
          disabled={pinBusy}
          aria-pressed={isPinned}
          aria-label={`${companion.name} · ${isPinned ? t("companion.list.unpin") : t("companion.list.pin")}`}
          data-tip={isPinned ? t("companion.list.unpin") : t("companion.list.pin")}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin(companion, !isPinned);
          }}
        >
          <PinStarIcon filled={isPinned} size={13} />
        </button>
        <button
          type="button"
          className="ibtn sm companion-row-more-btn"
          aria-label={`${companion.name} · ${t("common.more")}`}
          aria-haspopup="menu"
          onClick={(e) => {
            e.stopPropagation();
            menu(e.currentTarget);
          }}
        >
          <Icon name="more" cls="xs" />
        </button>
      </div>

      <button
        type="button"
        className="ibtn sm companion-row-touch-more"
        aria-label={`${companion.name} · ${t("common.more")}`}
        aria-haspopup="menu"
        onClick={(e) => {
          e.stopPropagation();
          menu(e.currentTarget);
        }}
      >
        <Icon name="more" cls="xs" />
      </button>
    </div>
  );
}

interface FlipSnapshot {
  rects: Map<string, DOMRect>;
  movedId: string | null;
  movedToPinned: boolean;
}

/** Companion sidebar list & mobile switcher. `onNavigate` closes the containing sheet or popover after a pick. */
export function CompanionList({
  onNavigate,
  inPopover = false,
  drawer = false,
}: {
  onNavigate?: () => void;
  inPopover?: boolean;
  drawer?: boolean;
}) {
  const api = useShell();
  const t = useT();
  const { allCompanions, hostGroups, primaryCompanion, selectedCompanion } = useCompanionsDirectory();
  const { togglePin } = useCompanionActions();
  const [query, setQuery] = useState("");
  const [pendingPins, setPendingPins] = useState<Record<string, boolean>>({});
  const pinOpRevRef = useRef<Map<string, number>>(new Map());
  const listRef = useRef<HTMLDivElement>(null);
  const flipSnapshotRef = useRef<FlipSnapshot | null>(null);
  const needle = query.trim().toLowerCase();

  // Reconcile optimistic pin overrides once authoritative Host state reflects the target value.
  useEffect(() => {
    setPendingPins((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next = { ...prev };
      for (const companionId of keys) {
        const live = allCompanions.find((p) => p.companionId === companionId);
        if (!live || Boolean(live.pinned) === prev[companionId]) {
          delete next[companionId];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [allCompanions]);

  const effectivePinned = useCallback(
    (p: CompanionSummary): boolean =>
      p.companionId in pendingPins ? Boolean(pendingPins[p.companionId]) : Boolean(p.pinned),
    [pendingPins],
  );

  const captureFlipSnapshot = useCallback((movedId: string, movedToPinned: boolean) => {
    const root = listRef.current;
    if (!root || prefersReducedMotion()) {
      flipSnapshotRef.current = null;
      return;
    }
    const rects = new Map<string, DOMRect>();
    for (const el of root.querySelectorAll<HTMLElement>("[data-companion-motion-id], [data-host-motion-id]")) {
      const key = el.dataset.companionMotionId
        ? `companion:${el.dataset.companionMotionId}`
        : `host:${el.dataset.hostMotionId}`;
      rects.set(key, el.getBoundingClientRect());
    }
    flipSnapshotRef.current = { rects, movedId: `companion:${movedId}`, movedToPinned };
  }, []);

  const handleTogglePin = useCallback(
    (companion: CompanionSummary, nextPinned: boolean) => {
      const rev = (pinOpRevRef.current.get(companion.companionId) ?? 0) + 1;
      pinOpRevRef.current.set(companion.companionId, rev);
      triggerHaptic(api.platform, api.ui, "selection");
      captureFlipSnapshot(companionMotionKey(companion), nextPinned);
      setPendingPins((prev) => ({ ...prev, [companion.companionId]: nextPinned }));
      void togglePin(companion.companionId, nextPinned)
        .then((res) => {
          if (pinOpRevRef.current.get(companion.companionId) !== rev) return;
          if (!res || res.error) {
            captureFlipSnapshot(companionMotionKey(companion), !nextPinned);
            setPendingPins((prev) => {
              const next = { ...prev };
              delete next[companion.companionId];
              return next;
            });
          }
        })
        .catch(() => {
          if (pinOpRevRef.current.get(companion.companionId) !== rev) return;
          captureFlipSnapshot(companionMotionKey(companion), !nextPinned);
          setPendingPins((prev) => {
            const next = { ...prev };
            delete next[companion.companionId];
            return next;
          });
          api.overlays.toast(t("companion.list.pinFailed"), { kind: "err" });
        });
    },
    [api.overlays, api.platform, api.ui, captureFlipSnapshot, t, togglePin],
  );

  const active = selectedCompanion ?? primaryCompanion;
  const isActive = (p: CompanionSummary) =>
    Boolean(active && sameCompanionRef(toCompanionRef(active), toCompanionRef(p)));
  const showSearch = allCompanions.length >= 3;
  const groups = useMemo(
    () => hostGroups.filter((g) => g.companions.length > 0 || g.connection === "live"),
    [hostGroups],
  );
  const multiHost = groups.length > 1;
  const singleDrawerHost = drawer && !multiHost && groups[0]?.connection === "live" ? groups[0] : null;

  const pinnedCompanions = useMemo(() => {
    if (needle) return [];
    const list: { companion: CompanionSummary; hostName: string }[] = [];
    for (const group of groups) {
      for (const p of group.companions) {
        if (!effectivePinned(p)) continue;
        list.push({ companion: p, hostName: group.hostName });
      }
    }
    // Keep Primary Companion leading in the pinned showcase if pinned, otherwise preserve Host/registry order.
    list.sort((a, b) => Number(b.companion.isPrimary) - Number(a.companion.isPrimary));
    return list;
  }, [effectivePinned, groups, needle]);

  const pinnedKeySet = useMemo(
    () => new Set(pinnedCompanions.map((item) => companionMotionKey(item.companion))),
    [pinnedCompanions],
  );
  const layoutSignature = useMemo(
    () => `${pinnedCompanions.map((item) => companionMotionKey(item.companion)).join(",")}|${needle}`,
    [needle, pinnedCompanions],
  );

  // GPU FLIP choreography for smooth pin/unpin glide & sibling reflow.
  useLayoutEffect(() => {
    if (!layoutSignature) return;
    const snap = flipSnapshotRef.current;
    if (!snap) return;
    flipSnapshotRef.current = null;
    const root = listRef.current;
    if (!root || prefersReducedMotion()) return;

    for (const el of root.querySelectorAll<HTMLElement>("[data-companion-motion-id], [data-host-motion-id]")) {
      const key = el.dataset.companionMotionId
        ? `companion:${el.dataset.companionMotionId}`
        : `host:${el.dataset.hostMotionId}`;
      const prev = snap.rects.get(key);
      if (!prev || typeof el.animate !== "function") continue;
      const next = el.getBoundingClientRect();
      const dx = prev.left + prev.width / 2 - (next.left + next.width / 2);
      const dy = prev.top + prev.height / 2 - (next.top + next.height / 2);
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;

      if (key === snap.movedId) {
        const sx = next.width > 0 ? clamp(prev.width / next.width, 0.78, 1.24) : 1;
        const sy = next.height > 0 ? clamp(prev.height / next.height, 0.78, 1.24) : 1;
        el.style.zIndex = "4";
        const anim = el.animate(
          [
            { transform: `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`, opacity: 0.84 },
            { transform: "translate3d(0, 0, 0) scale(1, 1)", opacity: 1 },
          ],
          {
            duration: 360,
            easing: "cubic-bezier(0.22, 1.12, 0.36, 1)",
          },
        );
        const clear = () => {
          el.style.zIndex = "";
        };
        anim.addEventListener("finish", clear, { once: true });
        anim.addEventListener("cancel", clear, { once: true });

        if (snap.movedToPinned) {
          const face = el.querySelector<HTMLElement>(".companion-pin-face");
          if (face && typeof face.animate === "function") {
            face.animate(
              [{ transform: "scale(0.86)" }, { transform: "scale(1.06)", offset: 0.65 }, { transform: "scale(1)" }],
              { duration: 360, easing: "cubic-bezier(0.22, 1.25, 0.36, 1)" },
            );
          }
        }
      } else {
        el.animate([{ transform: `translate3d(${dx}px, ${dy}px, 0)` }, { transform: "translate3d(0, 0, 0)" }], {
          duration: 280,
          easing: "cubic-bezier(0.16, 1, 0.3, 1)",
        });
      }
    }
  }, [layoutSignature]);

  const visibleGroups = useMemo(
    () =>
      groups.flatMap((group) => {
        const companions = group.companions.filter((p) => {
          if (!drawer && !needle && pinnedKeySet.has(companionMotionKey(p))) return false;
          if (!needle) return true;
          return (
            p.name.toLowerCase().includes(needle) ||
            p.slug.toLowerCase().includes(needle) ||
            group.hostName.toLowerCase().includes(needle)
          );
        });
        if (needle && companions.length === 0) return [];
        if (drawer && !needle) {
          companions.sort((a, b) => Number(effectivePinned(b)) - Number(effectivePinned(a)));
        }
        // Single-Host setup where every Companion is currently pinned in the showcase above: keep sidebar clean.
        if (!multiHost && companions.length === 0 && group.companions.length > 0) return [];
        return [{ group, companions }];
      }),
    [drawer, effectivePinned, groups, multiHost, needle, pinnedKeySet],
  );

  return (
    <div ref={listRef} className="companion-list">
      {showSearch ? (
        <SidebarFilter label={t("companion.list.filterPlaceholder")} value={query} onChange={setQuery} />
      ) : null}

      {drawer && needle && visibleGroups.length === 0 ? (
        <p role="status" className="companion-host-empty">
          {t("companion.search.noMatches")}
        </p>
      ) : null}
      {!drawer && pinnedCompanions.length > 0 ? (
        <ul className="companion-pin-shelf" aria-label={t("companion.list.pinned")}>
          {pinnedCompanions.map(({ companion: p, hostName }) => (
            <CompanionPinTile
              key={`pin:${companionMotionKey(p)}`}
              companion={p}
              hostName={hostName}
              showHost={multiHost}
              active={isActive(p)}
              pinBusy={false}
              onTogglePin={handleTogglePin}
              onNavigate={onNavigate}
            />
          ))}
        </ul>
      ) : null}

      {visibleGroups.map(({ group, companions }) => (
        <section
          key={group.hostId}
          data-host-motion-id={group.hostId}
          className="sb-section companion-host"
          aria-label={group.hostName}
        >
          {!singleDrawerHost ? (
            <div className="sh">
              <span className="t">{group.hostName}</span>
              <HostStatusLabel group={group} />
              <button
                type="button"
                className="ibtn sm companion-host-add"
                aria-label={t("companion.list.newOnHost", { host: group.hostName })}
                data-tip={t("companion.list.newOnHost", { host: group.hostName })}
                disabled={group.connection !== "live"}
                onClick={() => {
                  onNavigate?.();
                  openCompanionCreateWizard(api, { hostId: group.hostId });
                }}
              >
                <Icon name="plus" cls="xs" />
              </button>
            </div>
          ) : null}
          {companions.length > 0 ? (
            <div className="companion-rows">
              {companions.map((p) => (
                <CompanionRow
                  key={companionMotionKey(p)}
                  drawer={drawer}
                  companion={p}
                  hostName={group.hostName}
                  active={isActive(p)}
                  isPinned={effectivePinned(p)}
                  pinBusy={false}
                  onTogglePin={handleTogglePin}
                  onNavigate={onNavigate}
                />
              ))}
            </div>
          ) : (
            <p className="companion-host-empty">
              {t(group.companions.length > 0 ? "companion.list.primaryAbove" : "companion.list.emptyHost")}
            </p>
          )}
        </section>
      ))}

      {(singleDrawerHost || (inPopover && visibleGroups.length === 0)) && !needle ? (
        <button
          type="button"
          className="companion-list-add-btn"
          onClick={() => {
            onNavigate?.();
            openCompanionCreateWizard(api, {
              ...(singleDrawerHost ? { hostId: singleDrawerHost.hostId } : {}),
              onCreated: () => openCompanionViewTab(api, "talk"),
            });
          }}
        >
          <span className="companion-list-add-ic" aria-hidden="true">
            <Icon name="plus" cls="xs" />
          </span>
          <span>{t("companion.create.title")}</span>
        </button>
      ) : null}
    </div>
  );
}

/** Phone and narrow layouts: the header capsule opens the same list as a popover sheet. */
export function openCompanionSwitcher(api: ShellApi, anchor: HTMLElement) {
  api.overlays.popover(
    anchor,
    (close) => (
      <div className="companion-switcher-pop" role="dialog" aria-label={api.t("companion.switcher.label")}>
        <CompanionList onNavigate={close} inPopover />
      </div>
    ),
    { role: "dialog", side: "bottom", align: "center" },
  );
}
