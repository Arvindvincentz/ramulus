// Pet sidebar list & mobile switcher: ramulbot-inspired Pinned Pet portrait showcase
// with optimistic FLIP pin-switching choreography + serene Host-grouped rows,
// preserving each Pet's scoped Workbench window group (`pet@<petId>`) on switch.
import "./pet-dest-styles.ts";
import type { PetStreamPhase, PetSummary } from "@ramulus/core";
import { resolvePetPalette } from "@ramulus/pet";
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { SidebarFilter } from "../shell/TreeRow.tsx";
import { foldSubmenu, type MenuItem } from "../ui/overlays.tsx";
import { type PetDisplayStatus, resolvePetDisplayStatus } from "./display-status.ts";
import { openPetViewTab } from "./keys.ts";
import { PetAvatar } from "./PetAvatar.tsx";
import { openPetCreateWizard } from "./PetCreateWizard.tsx";
import { type HostPetGroup, samePetRef, toPetRef, usePetActions, usePetSlice, usePetsDirectory } from "./use-pet.ts";

/** Rounded 5-point star glyph for pinned companion showcase & toggles (crisp filled/outlined states). */
export function PinStarIcon({ filled = false, size = 13 }: { filled?: boolean; size?: number }) {
  return (
    <svg
      className="pet-star-svg"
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

function petMotionKey(pet: Pick<PetSummary, "hostId" | "petId">): string {
  return `${pet.hostId}:${pet.petId}`;
}

/** Live status of one Pet, subscribing granularly via `subscribePet` so status & phases never go stale. */
export function usePetStatus(pet: PetSummary | null | undefined): PetDisplayStatus {
  const { connectionForHost } = usePetsDirectory();
  const petId = pet?.petId ?? null;
  const phase = usePetSlice(petId, (s) => (petId ? (s.petPhases?.[petId] ?? null) : null));
  const activeTurn = usePetSlice(petId, (s) =>
    petId ? ((s.petTurns?.[petId] ?? []).find((t) => t.status === "running" || t.status === "queued") ?? null) : null,
  );
  const quiet = usePetSlice(petId, (s) => (petId ? Boolean(s.petConfigs?.[petId]?.quiet) : false));
  const pendingPermissions = usePetSlice(petId, (s) => (petId ? (s.petPermissions?.[petId]?.length ?? 0) : 0));
  const online = pet ? connectionForHost(pet.hostId) === "live" : true;
  const effectivePhase: PetStreamPhase | null =
    phase ??
    (petId && activeTurn
      ? {
          type: "pet.phase",
          petId,
          turnId: activeTurn.turnId,
          phase: activeTurn.status === "queued" ? "queued" : "thinking",
          startedAt: activeTurn.startedAt ?? activeTurn.queuedAt,
        }
      : null);
  return resolvePetDisplayStatus(pet, { online, phase: effectivePhase, quiet, pendingPermissions });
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
    return t("pet.stream.yesterday");
  }
  try {
    return target.toLocaleDateString(locale, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}

/** The status word with its dot: color is never the only signal. */
export function PetStatusLabel({ status, className = "" }: { status: PetDisplayStatus; className?: string }) {
  const t = useT();
  return (
    <span className={`pet-status${className ? ` ${className}` : ""}`} data-tone={status.tone}>
      <span className={`pet-status-dot${status.live ? " is-live" : ""}`} aria-hidden="true" />
      <span className="pet-status-word">{t(status.labelKey, status.labelValues)}</span>
    </span>
  );
}

function HostStatusLabel({ group }: { group: HostPetGroup }) {
  const t = useT();
  if (group.connection !== "live") {
    const reconnecting = group.connection === "connecting" || group.connection === "reconnecting";
    return (
      <span className="pet-status" data-tone={reconnecting ? "muted" : "offline"}>
        <span className={`pet-status-dot${reconnecting ? " is-live" : ""}`} aria-hidden="true" />
        <span className="pet-status-word">
          {t(reconnecting ? "pet.host.reconnecting" : "pet.displayStatus.offline")}
        </span>
      </span>
    );
  }
  const label = group.route ? t(`pet.route.${group.route}`) : group.local ? t("pet.host.local") : null;
  if (!label) return null;
  return (
    <span className="pet-status" data-tone="ready">
      <span className="pet-status-dot" aria-hidden="true" />
      <span className="pet-status-word">{label}</span>
    </span>
  );
}

function usePreview(pet: PetSummary, hostName: string) {
  const t = useT();
  const draft = usePetSlice(pet.petId, (s) => s.petDrafts?.[pet.petId]?.text.trim() ?? "");
  const queued = usePetSlice(
    pet.petId,
    (s) =>
      (s.petOutbox?.[pet.petId] ?? []).filter((item) => item.status === "queued_offline" || item.status === "sending")
        .length,
  );
  if (draft) return { label: t("pet.list.draft"), text: draft.replace(/\s+/g, " "), tone: "draft" as const };
  if (queued > 0)
    return { label: null, text: t("pet.list.queued", { n: queued, host: hostName }), tone: "queued" as const };
  const latest = pet.latestMessage;
  if (!latest) return null;
  return {
    label: latest.role === "user" ? t("pet.list.you") : null,
    text: latest.text || latest.attachment || "",
    attachment: !latest.text && Boolean(latest.attachment),
    tone: "message" as const,
  };
}

function rowMenu(
  t: ReturnType<typeof useT>,
  pet: PetSummary,
  isPinned: boolean,
  pinBusy: boolean,
  open: (
    view?: "talk" | "settings" | "studio" | null,
    panel?: "activity" | "workspaces" | "files" | "computer",
  ) => void,
  actions: {
    setPrimary: (petId: string) => void;
    togglePin: (pet: PetSummary, nextPinned: boolean) => void;
    pausePet: (petId: string) => void;
    resumePet: (petId: string) => void;
    resetSession: (petId: string) => void;
    markRead: (petId: string, seq: number) => void;
    deletePet: (pet: PetSummary) => void;
  },
): MenuItem[] {
  const items: MenuItem[] = [];
  if (pet.unreadCount > 0) {
    items.push({
      label: t("pet.list.markRead"),
      icon: "check",
      run: () => actions.markRead(pet.petId, 0),
    });
  }
  items.push({
    label: isPinned ? t("pet.list.unpin") : t("pet.list.pin"),
    icon: "pin",
    disabled: pinBusy,
    run: () => actions.togglePin(pet, !isPinned),
  });
  if (!pet.isPrimary && pet.status !== "archived") {
    items.push({ label: t("pet.primary.set"), icon: "spark", run: () => actions.setPrimary(pet.petId) });
  }
  items.push(
    { sep: true },
    ...foldSubmenu(t("pet.menu.openView"), "panels", [
      { label: t("pet.studio.title"), icon: "palette", run: () => open("studio") },
      { label: t("pet.panel.activity"), icon: "inbox", run: () => open(null, "activity") },
      { label: t("pet.panel.workspaces"), icon: "branch", run: () => open(null, "workspaces") },
      { label: t("pet.panel.files"), icon: "folder", run: () => open(null, "files") },
      { label: t("pet.panel.computer"), icon: "monitor", run: () => open(null, "computer") },
    ]),
    { label: t("pet.view.settings"), icon: "sliders", run: () => open("settings") },
    { sep: true },
  );
  if (pet.status === "paused") {
    items.push({ label: t("pet.enableNow"), icon: "play", run: () => actions.resumePet(pet.petId) });
  } else if (pet.status !== "archived") {
    items.push({ label: t("pet.status.paused"), icon: "pause", run: () => actions.pausePet(pet.petId) });
  }
  if (pet.hasNativeSession || pet.nativeSessionState === "live") {
    items.push({ label: t("pet.session.reset"), icon: "reload", run: () => actions.resetSession(pet.petId) });
  }
  items.push(
    { sep: true },
    {
      label: t("common.delete"),
      icon: "trash",
      danger: true,
      run: () => actions.deletePet(pet),
    },
  );
  return items;
}

function usePetOpener(onNavigate?: () => void) {
  const api = useShell();
  const { selectPet } = usePetsDirectory();
  const { openPanel } = usePetActions();
  return (
    pet: PetSummary,
    view?: "talk" | "settings" | "studio" | null,
    panel?: "activity" | "workspaces" | "files" | "computer",
  ) => {
    triggerHaptic(api.platform, api.ui, "selection");
    selectPet(toPetRef(pet));
    if (view) {
      openPetViewTab(api, view, { petId: pet.petId });
    } else if (api.ui.getState().dest !== "pet") {
      api.go("pet");
    } else if (onNavigate) {
      openPetViewTab(api, "talk", { petId: pet.petId });
    }
    if (panel) {
      openPanel(panel);
      api.setRight(true);
    }
    onNavigate?.();
  };
}

function PetBadge({ pet, className = "" }: { pet: PetSummary; className?: string }) {
  const count = pet.blockingCount > 0 ? pet.blockingCount : pet.unreadCount;
  if (count <= 0) return null;
  return (
    <span
      className={`pet-row-badge num${pet.blockingCount > 0 ? " is-blocking" : ""}${className ? ` ${className}` : ""}`}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

/** Portrait tile inside the top Pinned Showcase shelf (inspired by ramulbot's starred showcase). */
function PetPinTile({
  pet,
  hostName,
  showHost,
  active,
  pinBusy,
  onTogglePin,
  onNavigate,
}: {
  pet: PetSummary;
  hostName: string;
  showHost: boolean;
  active: boolean;
  pinBusy: boolean;
  onTogglePin: (pet: PetSummary, nextPinned: boolean) => void;
  onNavigate?: (() => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const status = usePetStatus(pet);
  const open = usePetOpener(onNavigate);
  const { setPrimary, pausePet, resumePet, resetSession, markRead, deletePet } = usePetActions();
  const palette = resolvePetPalette(pet.appearance);
  const statusText = status.announce ? t(status.labelKey, status.labelValues) : "";
  const timeLabel = formatCompactActivityTime(pet.latestMessage?.createdAt ?? pet.latestActivityAt, locale, t);
  const subText = showHost && hostName ? hostName : timeLabel || (pet.isPrimary ? t("pet.primary.badge") : hostName);

  const confirmDelete = (target: PetSummary) => {
    void api.overlays
      .confirm({
        title: t("pet.dir.deleteTitle", { name: target.name }),
        body: t(target.isPrimary ? "pet.dir.deletePrimaryBody" : "pet.dir.deleteBody"),
        ok: t("common.delete"),
        danger: true,
      })
      .then((ok) => {
        if (ok) void deletePet(target.petId, false, { successToast: t("pet.dir.deleted", { name: target.name }) });
      });
  };

  const openTileMenu = (anchor: HTMLElement, point?: { x: number; y: number }) =>
    api.overlays.menu(
      anchor,
      rowMenu(t, pet, true, pinBusy, (view, panel) => open(pet, view, panel), {
        setPrimary: (id) => void setPrimary(id),
        togglePin: onTogglePin,
        pausePet: (id) => void pausePet(id),
        resumePet: (id) => void resumePet(id),
        resetSession: (id) => void resetSession(id),
        markRead: (id, seq) => void markRead(id, seq),
        deletePet: confirmDelete,
      }),
      point ? { point } : { align: "end" },
    );

  return (
    <li
      className="pet-pin-item"
      data-pet-motion-id={petMotionKey(pet)}
      data-active={active ? "true" : undefined}
      style={{ "--pet-tint": palette.coat, "--pet-tint-2": palette.accent } as CSSProperties}
    >
      <button
        type="button"
        className="pet-pin-tile"
        aria-current={active ? "page" : undefined}
        aria-label={[pet.name, t("pet.list.pinned"), statusText].filter(Boolean).join(" · ")}
        onClick={() => open(pet)}
        onContextMenu={(e) => {
          e.preventDefault();
          openTileMenu(e.currentTarget, { x: e.clientX, y: e.clientY });
        }}
      >
        <span className={`pet-pin-face${status.live ? " is-live" : ""}`} data-tone={status.tone}>
          <PetAvatar appearance={pet.appearance} state={status.pose} size={52} />
          <span className="pet-pin-corner-star" aria-hidden="true">
            <PinStarIcon filled size={10} />
          </span>
          <PetBadge pet={pet} className="pet-pin-unread-badge" />
        </span>

        <span className="pet-pin-copy">
          <span className="pet-pin-name-line">
            <span className="pet-pin-name">{pet.name}</span>
          </span>
          {status.announce ? (
            <PetStatusLabel status={status} className="pet-pin-status" />
          ) : subText ? (
            <span className="pet-pin-sub">{subText}</span>
          ) : null}
        </span>
      </button>

      <button
        type="button"
        className="ibtn pet-pin-act is-unpin"
        disabled={pinBusy}
        aria-pressed={true}
        aria-label={`${pet.name} · ${t("pet.list.unpin")}`}
        data-tip={t("pet.list.unpin")}
        onClick={(e) => {
          e.stopPropagation();
          onTogglePin(pet, false);
        }}
      >
        <PinStarIcon filled size={12} />
      </button>

      <button
        type="button"
        className="ibtn pet-pin-act is-more"
        aria-label={`${pet.name} · ${t("common.more")}`}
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

function PetRow({
  pet,
  hostName,
  active,
  isPinned,
  pinBusy,
  onTogglePin,
  onNavigate,
}: {
  pet: PetSummary;
  hostName: string;
  active: boolean;
  isPinned: boolean;
  pinBusy: boolean;
  onTogglePin: (pet: PetSummary, nextPinned: boolean) => void;
  onNavigate?: (() => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const status = usePetStatus(pet);
  const preview = usePreview(pet, hostName);
  const open = usePetOpener(onNavigate);
  const { setPrimary, pausePet, resumePet, resetSession, markRead, deletePet } = usePetActions();
  const palette = resolvePetPalette(pet.appearance);
  const confirmDelete = (target: PetSummary) => {
    void api.overlays
      .confirm({
        title: t("pet.dir.deleteTitle", { name: target.name }),
        body: t(target.isPrimary ? "pet.dir.deletePrimaryBody" : "pet.dir.deleteBody"),
        ok: t("common.delete"),
        danger: true,
      })
      .then((ok) => {
        if (ok) void deletePet(target.petId, false, { successToast: t("pet.dir.deleted", { name: target.name }) });
      });
  };
  const menu = (anchor: HTMLElement, point?: { x: number; y: number }) =>
    api.overlays.menu(
      anchor,
      rowMenu(t, pet, isPinned, pinBusy, (view, panel) => open(pet, view, panel), {
        setPrimary: (id) => void setPrimary(id),
        togglePin: onTogglePin,
        pausePet: (id) => void pausePet(id),
        resumePet: (id) => void resumePet(id),
        resetSession: (id) => void resetSession(id),
        markRead: (id, seq) => void markRead(id, seq),
        deletePet: confirmDelete,
      }),
      point ? { point } : { align: "end" },
    );
  const statusText = status.announce ? t(status.labelKey, status.labelValues) : "";
  const timeLabel = !status.announce
    ? formatCompactActivityTime(pet.latestMessage?.createdAt ?? pet.latestActivityAt, locale, t)
    : "";
  return (
    <div
      className="pet-row-wrap"
      data-pet-motion-id={petMotionKey(pet)}
      data-active={active ? "true" : undefined}
      style={{ "--pet-tint": palette.coat, "--pet-tint-2": palette.accent } as CSSProperties}
    >
      <button
        type="button"
        className="row pet-row"
        aria-current={active ? "page" : undefined}
        aria-label={[pet.name, statusText].filter(Boolean).join(" · ")}
        onClick={() => open(pet)}
        onContextMenu={(e) => {
          e.preventDefault();
          menu(e.currentTarget, { x: e.clientX, y: e.clientY });
        }}
      >
        <span className={`pet-row-av${status.live ? " is-live" : ""}`} data-tone={status.tone}>
          <PetAvatar appearance={pet.appearance} state={status.pose} size={34} />
        </span>
        <span className="pet-row-copy">
          <span className="pet-row-top">
            <span className="pet-row-name">{pet.name}</span>
            {pet.isPrimary ? (
              <span className="pet-row-primary-mark" title={t("pet.primary.badge")} aria-hidden="true">
                <Icon name="spark" cls="xs" />
              </span>
            ) : null}
            {status.announce ? (
              <PetStatusLabel status={status} className="pet-row-status" />
            ) : timeLabel ? (
              <span className="pet-row-time num">{timeLabel}</span>
            ) : null}
            <PetBadge pet={pet} />
          </span>
          <span className="pet-row-preview" data-tone={preview?.tone ?? "empty"}>
            {preview ? (
              <>
                {preview.label ? <b>{preview.label}</b> : null}
                {"attachment" in preview && preview.attachment ? <Icon name="clip" cls="xs" /> : null}
                <span className="pet-row-preview-text">{preview.text}</span>
              </>
            ) : (
              <span className="pet-row-preview-text">{t("pet.list.noMessages")}</span>
            )}
          </span>
        </span>
      </button>

      <div className="pet-row-acts" data-active={active ? "true" : undefined}>
        <button
          type="button"
          className={`ibtn sm pet-row-pin-btn${isPinned ? " is-pinned" : ""}`}
          disabled={pinBusy}
          aria-pressed={isPinned}
          aria-label={`${pet.name} · ${isPinned ? t("pet.list.unpin") : t("pet.list.pin")}`}
          data-tip={isPinned ? t("pet.list.unpin") : t("pet.list.pin")}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin(pet, !isPinned);
          }}
        >
          <PinStarIcon filled={isPinned} size={13} />
        </button>
        <button
          type="button"
          className="ibtn sm pet-row-more-btn"
          aria-label={`${pet.name} · ${t("common.more")}`}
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
        className="ibtn sm pet-row-touch-more"
        aria-label={`${pet.name} · ${t("common.more")}`}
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

/** Pet sidebar list & mobile switcher. `onNavigate` closes the containing sheet or popover after a pick. */
export function PetList({ onNavigate, inPopover = false }: { onNavigate?: () => void; inPopover?: boolean }) {
  const api = useShell();
  const t = useT();
  const { allPets, hostGroups, primaryPet, selectedPet } = usePetsDirectory();
  const { togglePin } = usePetActions();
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
      for (const petId of keys) {
        const live = allPets.find((p) => p.petId === petId);
        if (!live || Boolean(live.pinned) === prev[petId]) {
          delete next[petId];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [allPets]);

  const effectivePinned = useCallback(
    (p: PetSummary): boolean => (p.petId in pendingPins ? Boolean(pendingPins[p.petId]) : Boolean(p.pinned)),
    [pendingPins],
  );

  const captureFlipSnapshot = useCallback((movedId: string, movedToPinned: boolean) => {
    const root = listRef.current;
    if (!root || prefersReducedMotion()) {
      flipSnapshotRef.current = null;
      return;
    }
    const rects = new Map<string, DOMRect>();
    for (const el of root.querySelectorAll<HTMLElement>("[data-pet-motion-id], [data-host-motion-id]")) {
      const key = el.dataset.petMotionId ? `pet:${el.dataset.petMotionId}` : `host:${el.dataset.hostMotionId}`;
      rects.set(key, el.getBoundingClientRect());
    }
    flipSnapshotRef.current = { rects, movedId: `pet:${movedId}`, movedToPinned };
  }, []);

  const handleTogglePin = useCallback(
    (pet: PetSummary, nextPinned: boolean) => {
      const rev = (pinOpRevRef.current.get(pet.petId) ?? 0) + 1;
      pinOpRevRef.current.set(pet.petId, rev);
      triggerHaptic(api.platform, api.ui, "selection");
      captureFlipSnapshot(petMotionKey(pet), nextPinned);
      setPendingPins((prev) => ({ ...prev, [pet.petId]: nextPinned }));
      void togglePin(pet.petId, nextPinned)
        .then((res) => {
          if (pinOpRevRef.current.get(pet.petId) !== rev) return;
          if (!res || res.error) {
            captureFlipSnapshot(petMotionKey(pet), !nextPinned);
            setPendingPins((prev) => {
              const next = { ...prev };
              delete next[pet.petId];
              return next;
            });
          }
        })
        .catch(() => {
          if (pinOpRevRef.current.get(pet.petId) !== rev) return;
          captureFlipSnapshot(petMotionKey(pet), !nextPinned);
          setPendingPins((prev) => {
            const next = { ...prev };
            delete next[pet.petId];
            return next;
          });
          api.overlays.toast(t("pet.list.pinFailed"), { kind: "err" });
        });
    },
    [api.overlays, api.platform, api.ui, captureFlipSnapshot, t, togglePin],
  );

  const active = selectedPet ?? primaryPet;
  const isActive = (p: PetSummary) => Boolean(active && samePetRef(toPetRef(active), toPetRef(p)));
  const showSearch = allPets.length >= 3;
  const groups = useMemo(() => hostGroups.filter((g) => g.pets.length > 0 || g.connection === "live"), [hostGroups]);
  const multiHost = groups.length > 1;

  const pinnedPets = useMemo(() => {
    if (needle) return [];
    const list: { pet: PetSummary; hostName: string }[] = [];
    for (const group of groups) {
      for (const p of group.pets) {
        if (!effectivePinned(p)) continue;
        list.push({ pet: p, hostName: group.hostName });
      }
    }
    // Keep Primary Pet leading in the pinned showcase if pinned, otherwise preserve Host/registry order.
    list.sort((a, b) => Number(b.pet.isPrimary) - Number(a.pet.isPrimary));
    return list;
  }, [effectivePinned, groups, needle]);

  const pinnedKeySet = useMemo(() => new Set(pinnedPets.map((item) => petMotionKey(item.pet))), [pinnedPets]);
  const layoutSignature = useMemo(
    () => `${pinnedPets.map((item) => petMotionKey(item.pet)).join(",")}|${needle}`,
    [needle, pinnedPets],
  );

  // GPU FLIP choreography for smooth pin/unpin glide & sibling reflow.
  useLayoutEffect(() => {
    if (!layoutSignature) return;
    const snap = flipSnapshotRef.current;
    if (!snap) return;
    flipSnapshotRef.current = null;
    const root = listRef.current;
    if (!root || prefersReducedMotion()) return;

    for (const el of root.querySelectorAll<HTMLElement>("[data-pet-motion-id], [data-host-motion-id]")) {
      const key = el.dataset.petMotionId ? `pet:${el.dataset.petMotionId}` : `host:${el.dataset.hostMotionId}`;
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
          const face = el.querySelector<HTMLElement>(".pet-pin-face");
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
        const pets = group.pets.filter((p) => {
          if (!needle && pinnedKeySet.has(petMotionKey(p))) return false;
          if (!needle) return true;
          return (
            p.name.toLowerCase().includes(needle) ||
            p.slug.toLowerCase().includes(needle) ||
            group.hostName.toLowerCase().includes(needle)
          );
        });
        if (needle && pets.length === 0) return [];
        // Single-Host setup where every Pet is currently pinned in the showcase above: keep sidebar clean.
        if (!multiHost && pets.length === 0 && group.pets.length > 0) return [];
        return [{ group, pets }];
      }),
    [groups, multiHost, needle, pinnedKeySet],
  );

  return (
    <div ref={listRef} className="pet-list">
      {showSearch ? <SidebarFilter label={t("pet.list.filterPlaceholder")} value={query} onChange={setQuery} /> : null}

      {pinnedPets.length > 0 ? (
        <ul className="pet-pin-shelf" aria-label={t("pet.list.pinned")}>
          {pinnedPets.map(({ pet: p, hostName }) => (
            <PetPinTile
              key={`pin:${petMotionKey(p)}`}
              pet={p}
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

      {visibleGroups.map(({ group, pets }) => (
        <section
          key={group.hostId}
          data-host-motion-id={group.hostId}
          className="sb-section pet-host"
          aria-label={group.hostName}
        >
          <div className="sh">
            <span className="t">{group.hostName}</span>
            <HostStatusLabel group={group} />
            <button
              type="button"
              className="ibtn sm pet-host-add"
              aria-label={t("pet.list.newOnHost", { host: group.hostName })}
              data-tip={t("pet.list.newOnHost", { host: group.hostName })}
              disabled={group.connection !== "live"}
              onClick={() => {
                onNavigate?.();
                openPetCreateWizard(api, { hostId: group.hostId });
              }}
            >
              <Icon name="plus" cls="xs" />
            </button>
          </div>
          {pets.length > 0 ? (
            <div className="pet-rows">
              {pets.map((p) => (
                <PetRow
                  key={petMotionKey(p)}
                  pet={p}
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
            <p className="pet-host-empty">
              {t(group.pets.length > 0 ? "pet.list.primaryAbove" : "pet.list.emptyHost")}
            </p>
          )}
        </section>
      ))}

      {inPopover && !needle && visibleGroups.length === 0 ? (
        <button
          type="button"
          className="pet-list-add-btn"
          onClick={() => {
            onNavigate?.();
            openPetCreateWizard(api, { onCreated: () => openPetViewTab(api, "talk") });
          }}
        >
          <span className="pet-list-add-ic" aria-hidden="true">
            <Icon name="plus" cls="xs" />
          </span>
          <span>{t("pet.create.title")}</span>
        </button>
      ) : null}
    </div>
  );
}

/** Phone and narrow layouts: the header capsule opens the same list as a popover sheet. */
export function openPetSwitcher(api: ShellApi, anchor: HTMLElement) {
  api.overlays.popover(
    anchor,
    (close) => (
      <div className="pet-switcher-pop" role="dialog" aria-label={api.t("pet.switcher.label")}>
        <PetList onNavigate={close} inPopover />
      </div>
    ),
    { role: "dialog", side: "bottom", align: "center" },
  );
}
