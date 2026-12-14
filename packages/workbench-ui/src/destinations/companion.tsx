// Companion destination lazy shell: keeps CompanionAvatar (17-species SVGs + 45 KB CSS), use-companion.ts (85 KB),
// and @ramulus/companion (315 KB 10-language catalog) completely out of initial Workbench cold boot.
import type { HostState } from "@ramulus/client";
import { parseCompanionFsWorkspaceId } from "@ramulus/core";
import { formatList, resolveLocalePreference } from "@ramulus/i18n/runtime";
import { useMemo } from "react";
import { attachRefToCompanionComposer } from "../companion/companion-composer-refs.ts";
import { computeCompanionPose, useCompanionChromeSummary, useCompanionSlice } from "../companion/companion-ref.ts";
import { resolveCompanionWorkspaceAccess } from "../companion/companion-workspaces-model.ts";
import { resolveCompanionDisplayStatus } from "../companion/display-status.ts";
import {
  COMPANION_EMPTY_KEY,
  COMPANION_FLEX_TYPES,
  companionIdOfTabKey,
  companionTalkKey,
  companionTurnTarget,
  isBorrowedWorkbenchTabKey,
  openCompanionViewTab,
} from "../companion/keys.ts";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { FileIcon, type IconName } from "../icons.tsx";
import { agentStatusFilter } from "../model/tree.ts";
import { keyType, type ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import type { DestDef, RightDef, TabInfo } from "../shell/types.ts";
import type { CompanionViewId } from "../state/ui-store.ts";
import { deferredSurface, lazyModule, SurfacePending } from "../ui/lazy-chunk.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";
import { useWorkbenchTabInfo, workbenchTabSlotFamily } from "../workbench/index.tsx";
import { wsAndRest } from "../workbench/keys.ts";
import { prefetchWorkbenchTab } from "../workbench/model/file-preload.ts";
import {
  clearFileSession,
  describeDirtyFileKey,
  dirtyFileKeysOf,
  useFileDirty,
} from "../workbench/model/file-sessions.ts";

const companionViews = lazyModule(() => import("./companion-views.tsx"));
const CompanionSidebar = companionViews.pick("CompanionSidebar", null);
const NewCompanionAction = companionViews.pick("NewCompanionAction", null);
const CompanionTabRender = companionViews.pick("CompanionTabRender", <SurfacePending />);
const CompanionCrumb = companionViews.pick("CompanionCrumb", null);
const CompanionTopActions = companionViews.pick("CompanionTopActions", null);
const CompanionPanel = companionViews.pick("CompanionPanel", null);
const LazyCompanionAvatar = deferredSurface(
  () => import("../companion/CompanionAvatar.tsx").then((m) => ({ default: m.CompanionAvatar })),
  null,
);

export function preloadCompanionDestination(): Promise<void> {
  return companionViews.preload();
}

const COMPANION_PANEL_TABS: RightDef["tabs"] = [
  { id: "overview", icon: "inbox", title: "companion.panel.overview" },
  { id: "workspaces", icon: "branch", title: "companion.panel.workspaces" },
  { id: "work", icon: "goal", title: "companion.panel.work" },
  { id: "memory", icon: "read", title: "companion.panel.memoryTriggers" },
  { id: "files", icon: "folder", title: "companion.panel.filesComputer" },
];

function useCompanionPanelCount(tab: string): number {
  const { companion, primaryCompanion } = useCompanionChromeSummary();
  const activeCompanion = companion ?? primaryCompanion;
  const companionId = activeCompanion?.companionId ?? null;
  const companionHostId = activeCompanion?.hostId ?? null;
  const pendingPermissions = useCompanionSlice(companionId, (s) =>
    companionId ? (s.companionPermissions?.[companionId]?.length ?? 0) : 0,
  );
  const pendingMemoryConflicts = useCompanionSlice(companionId, (s) =>
    companionId
      ? (s.companionMemoryRuns?.[companionId] ?? []).reduce(
          (sum, run) =>
            sum +
            (run.status === "needs_confirmation" ? run.conflicts.filter((c) => c.status === "pending").length : 0),
          0,
        )
      : 0,
  );
  const activeWorkCount = (activeCompanion?.activeWorkerCount ?? 0) + (activeCompanion?.activeDelegationCount ?? 0);
  const companionGrants = useCompanionSlice(companionId, (s) =>
    companionId ? (s.companionConfigs?.[companionId]?.workspaceGrants ?? null) : null,
  );
  const defaultPolicy = useHostTree((s) => s.companionDefaults?.defaultWorkspacePolicy ?? "readonly_all");
  const workspaceAlertCount = useHostTree((s) => {
    if (tab !== "workspaces" || !companionHostId) return 0;
    const accessibleWsIds = new Set<string>();
    for (const w of s.workspaces) {
      if (w.archived || w.role === "companion") continue;
      if (w.hostId && w.hostId !== companionHostId) continue;
      if (resolveCompanionWorkspaceAccess(w, companionGrants, defaultPolicy).effective !== "none") {
        accessibleWsIds.add(w.id);
      }
    }
    if (accessibleWsIds.size === 0) return 0;
    let count = 0;
    for (const a of s.agents) {
      if (!a.archived && accessibleWsIds.has(a.workspaceId) && agentStatusFilter(a) === "needs") {
        count += 1;
      }
    }
    return count;
  });
  const computerAlertCount = useHostTree(
    (s) =>
      (s.computerSessions ?? []).filter((sess) => sess.state === "handoff_waiting" || sess.state === "agent_acting")
        .length,
  );
  if (tab === "overview" || tab === "activity")
    return (activeCompanion?.blockingCount ?? 0) + pendingPermissions + pendingMemoryConflicts;
  if (tab === "workspaces") return workspaceAlertCount;
  if (tab === "work") return activeWorkCount;
  if (tab === "memory") return pendingMemoryConflicts;
  if (tab === "files" || tab === "computer") return computerAlertCount;
  return 0;
}

function openCompanionCreateWizardLazy(api: ShellApi, opts?: { onCreated?: () => void }) {
  void import("../companion/CompanionCreateWizard.tsx").then((m) => m.openCompanionCreateWizard(api, opts));
}

const COMPANION_VIEW_NAV = [
  { id: "talk", icon: "comment", labelKey: "companion.view.talk" },
  { id: "matters", icon: "goal", labelKey: "companion.view.matters" },
  { id: "triggers", icon: "bolt", labelKey: "companion.view.triggers" },
  { id: "workspace", icon: "read", labelKey: "companion.view.workspace" },
  { id: "settings", icon: "sliders", labelKey: "companion.view.settings" },
] as const satisfies ReadonlyArray<{
  id: CompanionViewId;
  icon: IconName;
  labelKey:
    | "companion.view.talk"
    | "companion.view.matters"
    | "companion.view.triggers"
    | "companion.view.workspace"
    | "companion.view.settings";
}>;

function resolveCompanionIdForGroup(host: HostState, targetCompanionId: string | null): string | null {
  const list = host.allCompanions ?? host.companions ?? [];
  if (targetCompanionId && list.some((p) => p.companionId === targetCompanionId)) return targetCompanionId;
  const primary =
    list.find((p) => p.companionId === host.primaryCompanionId && p.status !== "archived") ??
    list.find((p) => p.status !== "archived") ??
    list[0];
  return primary?.companionId ?? targetCompanionId ?? null;
}

function seedCompanionGroup(host: HostState, targetCompanionId: string | null): string[] {
  const companionId = resolveCompanionIdForGroup(host, targetCompanionId);
  return [companionId ? companionTalkKey(companionId) : COMPANION_EMPTY_KEY];
}

function fillCompanionGroup(host: HostState, targetCompanionId: string | null): string {
  const companionId = resolveCompanionIdForGroup(host, targetCompanionId);
  return companionId ? companionTalkKey(companionId) : COMPANION_EMPTY_KEY;
}

function appendFileMentionToCompanionTalk(api: ShellApi, companionId: string, relPath: string): void {
  const name = relPath.split("/").pop() || relPath;
  attachRefToCompanionComposer(api, companionId, {
    ref: { kind: "file", workspaceId: null, path: relPath },
    label: name,
    sub: relPath !== name ? relPath : undefined,
    icon: "file",
  });
}

export function useCompanionTabInfo(key: string): TabInfo {
  const t = useT();
  const type = keyType(key);
  const isBorrowed = isBorrowedWorkbenchTabKey(key);
  const wbInfo = useWorkbenchTabInfo(isBorrowed ? key : "");
  const tabCompanionId = companionIdOfTabKey(key);
  const companion = useHostTree((s) => {
    const list = s.allCompanions ?? s.companions ?? [];
    if (tabCompanionId) return list.find((p) => p.companionId === tabCompanionId);
    return list.find((p) => p.companionId === s.primaryCompanionId) ?? list[0];
  });
  const companionId = companion?.companionId ?? null;
  const phase = useCompanionSlice(companionId, (s) =>
    companionId ? (s.companionPhases?.[companionId] ?? null) : null,
  );
  const activeTurn = useCompanionSlice(companionId, (s) =>
    companionId
      ? ((s.companionTurns?.[companionId] ?? []).find(
          (item) => item.status === "running" || item.status === "queued",
        ) ?? null)
      : null,
  );
  const quiet = useCompanionSlice(companionId, (s) =>
    companionId ? Boolean(s.companionConfigs?.[companionId]?.quiet) : false,
  );
  const pendingPermissions = useCompanionSlice(companionId, (s) =>
    companionId ? (s.companionPermissions?.[companionId]?.length ?? 0) : 0,
  );
  const effectivePhase =
    phase ??
    (companionId && activeTurn
      ? {
          type: "companion.phase" as const,
          companionId,
          turnId: activeTurn.turnId,
          phase: (activeTurn.status === "queued" ? "queued" : "thinking") as "queued" | "thinking",
          startedAt: activeTurn.startedAt ?? activeTurn.queuedAt,
        }
      : null);
  const fileDirty = useFileDirty(type === "file" && !isBorrowed ? key : "");

  if (isBorrowed) {
    const baseMenu = wbInfo.menu;
    return {
      ...wbInfo,
      menu: (api, paneId) => [
        {
          label: t("companion.ws.openInWorkbench"),
          icon: "panels",
          run: () => api.openTab(key, { dest: "workbench", beside: true }),
        },
        ...(baseMenu ? [{ sep: true as const }, ...baseMenu(api, paneId)] : []),
      ],
    };
  }

  switch (type) {
    case "companion-talk": {
      const pose = computeCompanionPose(companion ?? null, effectivePhase, quiet);
      const status = resolveCompanionDisplayStatus(companion ?? null, {
        phase: effectivePhase,
        quiet,
        pendingPermissions,
      });
      return {
        title: companion?.name || t("companion.view.talk"),
        tip: companion ? `${companion.name} · ${t(status.labelKey)}` : t("companion.view.talk"),
        unread: Boolean(
          companion && (companion.unreadCount > 0 || companion.blockingCount > 0 || pendingPermissions > 0),
        ),
        ...(companion
          ? {
              mark: (
                <span className="companion-tab-av" aria-hidden="true">
                  <LazyCompanionAvatar appearance={companion.appearance} state={pose} size={18} />
                </span>
              ),
            }
          : { icon: "comment" as const }),
      };
    }
    case "companion-matters":
      return { title: t("companion.view.matters"), icon: "goal" };
    case "companion-triggers":
      return { title: t("companion.view.triggers"), icon: "bolt" };
    case "companion-memory":
      return { title: t("companion.view.workspace"), icon: "read" };
    case "companion-settings":
      return { title: t("companion.view.settings"), icon: "sliders" };
    case "companion-studio":
      return { title: t("companion.studio.title"), icon: "palette" };
    case "companion-turn": {
      const { turnId } = companionTurnTarget(key);
      return {
        title: t("companion.turn.detail"),
        ...(turnId ? { badge: turnId.slice(-6) } : {}),
        tip: turnId ? `${t("companion.turn.detail")} · ${turnId}` : t("companion.turn.detail"),
        icon: "inspect",
      };
    }
    case "file": {
      const { ws, rest } = wsAndRest(key);
      const name = rest.split("/").pop() ?? key;
      const ownerCompanionId = parseCompanionFsWorkspaceId(ws);
      const prefix = companion ? `${companion.name} · ` : "";
      const tip = fileDirty ? `${prefix}${rest} · ${t("file.unsaved")}` : `${prefix}${rest}`;
      return {
        title: name,
        tip,
        dirty: fileDirty,
        mark: (
          <span className="fmark" aria-hidden="true">
            <FileIcon name={name} />
          </span>
        ),
        menu: (api) => {
          const allCompanions = api.host.getState().allCompanions ?? api.host.getState().companions ?? [];
          const owner = ownerCompanionId ? allCompanions.find((p) => p.companionId === ownerCompanionId) : undefined;
          const isLocal = api.host.isLocalWorkspace?.(ws) !== false;
          const reveal = isLocal ? api.platform.revealPath : undefined;
          const fullPath = owner?.workspacePath ? `${owner.workspacePath.replace(/\/+$/, "")}/${rest}` : rest;
          return [
            ...(owner
              ? [
                  {
                    label: t("companion.view.talk"),
                    icon: "comment" as const,
                    disabled: owner.status === "archived",
                    run: () => appendFileMentionToCompanionTalk(api, owner.companionId, rest),
                  },
                ]
              : []),
            {
              label: t("file.copyPath"),
              icon: "copy" as const,
              run: () =>
                void writeClipboardText(rest).then((ok) => {
                  api.overlays.toast(ok ? t("ws.pathCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
                }),
            },
            ...(reveal && owner?.workspacePath
              ? [
                  {
                    label: t("ws.reveal"),
                    icon: "folder" as const,
                    run: () => reveal(fullPath),
                  },
                ]
              : []),
          ];
        },
      };
    }
    case "companion-empty":
      return { title: t("companion.space"), icon: "companion" };
    default:
      return { title: t("companion.space"), icon: "companion" };
  }
}

export const companionDestination: DestDef = {
  id: "companion",
  label: "rail.companion",
  railLabel: "rail.companion.short",
  icon: "companion",
  tree: "folder",
  SidebarBody: CompanionSidebar,
  HeaderAction: NewCompanionAction,
  tabs: {
    seed: seedCompanionGroup,
    fill: fillCompanionGroup,
    useInfo: useCompanionTabInfo,
    Render: CompanionTabRender,
    bodyFlex: (key) => COMPANION_FLEX_TYPES.has(keyType(key)),
    beforeClose: (api, keys) => {
      const dirtyKeys = dirtyFileKeysOf(keys);
      if (!dirtyKeys.length) return true;
      const names = dirtyKeys.map((k) => describeDirtyFileKey(k));
      return api.overlays
        .confirm({
          title: api.t("file.unsavedCloseTitle"),
          body:
            names.length === 1
              ? api.t("file.unsavedCloseOne", { path: names[0] ?? "" })
              : api.t("file.unsavedCloseMany", {
                  n: names.length,
                  list: formatList(names.slice(0, 4), resolveLocalePreference(api.ui.getState().prefs.locale)),
                }),
          ok: api.t("file.discardAndClose"),
          danger: true,
        })
        .then((ok) => {
          if (ok) {
            for (const k of dirtyKeys) clearFileSession(k);
          }
          return ok;
        });
    },
    prefetch: (host, key, priority) => {
      if (key.startsWith("file:") || key.startsWith("diff:") || key.startsWith("wtdiff:")) {
        prefetchWorkbenchTab(host, key, priority);
      }
    },
    slotFamily: (key) => workbenchTabSlotFamily(key),
    newTabItems: (api: ShellApi, paneId: string): MenuItem[] => {
      const t = api.t;
      const companions = api.host.getState().allCompanions ?? api.host.getState().companions ?? [];
      if (companions.length === 0) {
        return [
          {
            label: t("companion.create.title"),
            icon: "plus",
            run: () => openCompanionCreateWizardLazy(api, { onCreated: () => openCompanionViewTab(api, "talk") }),
          },
        ];
      }
      return [
        { label: t("companion.view.talk"), icon: "comment", run: () => openCompanionViewTab(api, "talk", { paneId }) },
        {
          label: t("companion.view.matters"),
          icon: "goal",
          run: () => openCompanionViewTab(api, "matters", { paneId }),
        },
        {
          label: t("companion.view.triggers"),
          icon: "bolt",
          run: () => openCompanionViewTab(api, "triggers", { paneId }),
        },
        {
          label: t("companion.view.workspace"),
          icon: "read",
          run: () => openCompanionViewTab(api, "workspace", { paneId }),
        },
        { sep: true },
        {
          label: t("companion.studio.title"),
          icon: "palette",
          run: () => openCompanionViewTab(api, "studio", { paneId }),
        },
        {
          label: t("companion.view.settings"),
          icon: "sliders",
          run: () => openCompanionViewTab(api, "settings", { paneId }),
        },
        {
          label: t("companion.panel.workspaces"),
          icon: "branch",
          run: () => {
            api.setRtab("workspaces");
            api.setRight(true);
          },
        },
        {
          label: t("companion.panel.files"),
          icon: "folder",
          run: () => {
            api.setRtab("files");
            api.setRight(true);
          },
        },
        { sep: true },
        {
          label: t("companion.create.title"),
          icon: "plus",
          run: () => openCompanionCreateWizardLazy(api, { onCreated: () => openCompanionViewTab(api, "talk") }),
        },
      ];
    },
  },
  Crumb: CompanionCrumb,
  TopActions: CompanionTopActions,
  preload: () => {
    void import("./companion-views.tsx").then((m) => m.preloadCompanionSurfaces());
    void companionViews.preload();
  },
  right: {
    tabs: COMPANION_PANEL_TABS,
    Render: CompanionPanel,
    useCount: useCompanionPanelCount,
  },
  useCommands() {
    const api = useShell();
    const t = useT();

    return useMemo(
      () => [
        ...COMPANION_VIEW_NAV.map((item) => ({
          id: `companion.view.${item.id}`,
          group: "companion.space" as const,
          label: `${t("companion.space")}: ${t(item.labelKey)}`,
          icon: item.icon,
          run: () => openCompanionViewTab(api, item.id),
        })),
        {
          id: "companion.view.studio",
          group: "companion.space" as const,
          label: `${t("companion.space")}: ${t("companion.studio.title")}`,
          icon: "palette" as IconName,
          run: () => openCompanionViewTab(api, "studio"),
        },
        {
          id: "companion.create",
          group: "companion.space" as const,
          label: t("companion.create.title"),
          icon: "plus" as IconName,
          run: () => openCompanionCreateWizardLazy(api, { onCreated: () => openCompanionViewTab(api, "talk") }),
        },
      ],
      [api, t],
    );
  },
};
