// Shell actions shared by destinations: tabs and window groups, navigation, panels and overlays.

import type { HostStore } from "@ramulus/client";
import { isBlockingAttention, isCompanionFsWorkspaceId } from "@ramulus/core";
import {
  companionIdOfTabKey,
  companionTalkKey,
  companionViewOfTabKey,
  isCompanionViewTabKey,
} from "../companion/keys.ts";
import { runCommand } from "../host.tsx";
import type { T } from "../i18n.tsx";
import { isVirtualFileRoot } from "../model/file-reference.ts";
import type { WorkbenchPlatform } from "../platform.ts";
import type { SettingPageId } from "../settings/registry.ts";
import { preloadSettingsPage } from "../settings/SettingsPages.tsx";
import { revokeDraftMaterialUrls } from "../state/draft-store.ts";
import type { NativeExecutor } from "../state/executor-names.ts";
import {
  activeKey,
  adjacentPanes,
  allKeys,
  closeAllOtherTabs,
  closeOtherTabs,
  closePane,
  closeTab,
  createGroup,
  cycleActiveTab,
  cycleFocusPane,
  findPane,
  focusedPane,
  type Group,
  type LayoutNode,
  mergePane,
  moveTab,
  openTab,
  openTabInPane,
  PANE_PAIR_WIDTH,
  type PaneNode,
  paneOfKey,
  panes,
  prune,
  replaceKey,
  type Side,
  STACK_HEIGHT,
  selectTab,
  splitEmptyPane,
  splitMobileAware,
  splitWith,
  undoTabRemoval,
} from "../state/layout.ts";
import {
  type DestId,
  groupOf,
  mobileTabForDest,
  newId,
  type StashedNewDraft,
  type UiState,
  type UiStore,
} from "../state/ui-store.ts";
import type { Overlays } from "../ui/overlays.tsx";
import { exitFullscreen, fullscreenElement } from "../workbench/preview/video-fullscreen.ts";
import { CompanionPreviewMark } from "./CompanionPreview.tsx";
import {
  computeSeats,
  currentFormTier,
  currentStageSplitCapability,
  getActiveCssZoom,
  getViewport,
  RAIL,
} from "./context.ts";
import type { DestDef } from "./types.ts";

export type OpenBesideOption = boolean | { paneId?: string; force?: boolean };

export interface ShellApi {
  ui: UiStore;
  host: HostStore;
  overlays: Overlays;
  platform: WorkbenchPlatform;
  dests: Readonly<Record<DestId, DestDef>>;
  t: T;
  /** True when backed by the in-memory synthetic fixture client. */
  synthetic?: boolean;
  scope(s?: UiState, dest?: DestId): string;
  group(s?: UiState, dest?: DestId): Group;
  updateGroup(fn: (g: Group) => Group, dest?: DestId): void;
  activeKey(): string | null;
  requestCompanionPreview(enter: () => void, cancel?: () => void): void;
  go(dest: DestId): void;
  splitPane(side: Side, paneId?: string): void;
  openTab(
    key: string,
    o?: { dest?: DestId; split?: Side; paneId?: string; beside?: OpenBesideOption; forceWorkspace?: boolean },
  ): void;
  closeTab(key: string, paneId?: string, o?: { silent?: boolean }): void;
  closeOtherTabs(paneId?: string, o?: { keepKey?: string; allPanes?: boolean }): void;
  closeGroup(paneId: string): void;
  collapsePane(paneId: string): void;
  cycleTab(dir: -1 | 1): void;
  focusAdjacentGroup(dir: -1 | 1): void;
  navigateHistory(dir: -1 | 1): void;
  reopenClosed(): void;
  replaceKey(from: string, to: string): void;
  setWs(ws: string): void;
  setRight(open: boolean): void;
  setRtab(tab: string, options?: { reveal?: boolean }): void;
  openSettings(page?: SettingPageId, target?: string | null): void;
  openPalette(mode: NonNullable<UiState["palette"]>, opts?: { paneId?: string }): void;
  openCheatsheet(): void;
  focusComposer(): boolean;
  toggleVoiceDictation(): boolean;
  stopActiveAgent(): boolean;
  jumpNextAttention(): boolean;
  openOnboarding(step?: "welcome" | "connect"): void;
  closeOnboarding(markComplete?: boolean): void;
  /** Navigates back cleanly inside the mobile Master–Detail stack (handles Plans overview, Computer deck, History origin). */
  goBackMobile(): boolean;
  /** Unified LIFO back handler for Android hardware back button & layered dismissal. Returns true if consumed. */
  handleBackNavigation(): boolean;
  /** Workbench actions registered by the Workbench destination. */
  actions: WorkbenchActions;
}

export interface WorkbenchActions {
  newAgent(ws?: string | null, opts?: { paneId?: string; executor?: NativeExecutor }): void;
  newTerminal(ws?: string | null, opts?: { paneId?: string }): void;
  newBrowser(
    ws?: string | null,
    opts?: {
      hostKey?: string;
      url?: string;
      name?: string;
      paneId?: string;
      beside?: OpenBesideOption;
      dest?: "companion" | "workbench";
    },
  ): void;
  createProject(): void;
  addWorkspace(
    projectId?: string | null,
    opts?: {
      initialPath?: string | null;
      initialMode?: "local" | "scan" | "clone" | "empty";
      initialCloneUrl?: string | null;
      initialCloneBranch?: string | null;
    },
  ): void;
}

/**
 * Resolves the target pane for Workbench creation actions (`newTerminal`, `newBrowser`, `openComputerWizard`):
 * - Explicit `paneId` (from a pane's `+` menu, empty split start, or in-pane button) always targets that pane.
 * - When Workbench is already split into 2+ window groups, creation stays inside the user's focused pane
 *   rather than letting smart-split (`beside: true`) bounce the new tab into another pane.
 * - When Workbench has a single pane (or the user is on another destination), returns `undefined` so
 *   `beside: true` can smart-split beside the active Agent when `openMode === "split"`.
 */
export function resolveCreationTargetPaneId(api: ShellApi, explicitPaneId?: string): string | undefined {
  if (explicitPaneId) return explicitPaneId;
  const uiState = api.ui.getState();
  if (uiState.dest !== "workbench") return undefined;
  const currentGroup = api.group(uiState, "workbench");
  if (panes(currentGroup.root).length >= 2) {
    return focusedPane(currentGroup).id;
  }
  return undefined;
}

export const DRAFT_PREFIX = "new:";
export const draftKey = (ws: string) => `new:${ws}:${newId("d")}`;

function pruneRecord<T>(record: Record<string, T>, keep: (key: string) => boolean): Record<string, T> | null {
  let pruned = false;
  for (const key of Object.keys(record)) {
    if (!keep(key)) {
      pruned = true;
      break;
    }
  }
  if (!pruned) return null;
  const next: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    if (keep(key)) next[key] = value;
  }
  return next;
}

function draftWorkspaceOf(key: string, st: UiState): string | null {
  if (!key.startsWith(DRAFT_PREFIX)) return null;
  const override = st.comp[key]?.workspaceId;
  if (override) return override;
  const arg = key.slice(DRAFT_PREFIX.length);
  const sep = arg.indexOf(":");
  const ws = sep < 0 ? arg : arg.slice(0, sep);
  return ws || null;
}

/** Unsaved work belongs to the resource. Only its last open view may discard or stash it. */
function lastViewKeys(s: UiState, scope: string, paneId: string, keys: readonly string[]): string[] {
  const closing = new Set(keys);
  for (const [otherScope, group] of Object.entries(s.groups)) {
    for (const pane of panes(group.root)) {
      if (otherScope === scope && pane.id === paneId) continue;
      for (const key of pane.tabs) closing.delete(key);
    }
  }
  return [...closing];
}

/** Last-view check when closing every tab in `scope` except `keepKey` across all panes. */
function lastViewKeysForScope(
  s: UiState,
  scope: string,
  keepKey: string | undefined,
  keys: readonly string[],
): string[] {
  const closing = new Set(keys);
  if (keepKey) closing.delete(keepKey);
  for (const [otherScope, group] of Object.entries(s.groups)) {
    if (otherScope === scope) continue;
    for (const key of allKeys(group)) closing.delete(key);
  }
  return [...closing];
}

function isCompanionHomeTabKey(key: string | null | undefined): boolean {
  return Boolean(key && (key.startsWith("companion-talk:") || key.startsWith("companion-empty:")));
}

function mobilePostClosePatch(
  st: UiState,
  closedDest: DestId,
  closedScope: string,
  activeScope: string,
  nextGroup: Group,
): Partial<UiState> {
  if (st.dest !== closedDest || closedScope !== activeScope || st.mobileView !== "detail") return {};
  if (closedDest === "workbench" && allKeys(nextGroup).length === 0) {
    return {
      mobileView: "hub",
      mobileTab: st.mobileReturnTab ?? "workbench",
      mobileReturnTab: null,
      rightSheet: false,
    };
  }
  if (closedDest === "companion") {
    const nextKey = activeKey(nextGroup);
    if (!nextKey || isCompanionHomeTabKey(nextKey)) {
      return {
        mobileView: nextKey?.startsWith("companion-talk:") && st.mobileReturnTab !== "companion" ? "detail" : "hub",
        mobileTab: "companion",
        mobileReturnTab: null,
        rightSheet: false,
        companionView: "talk",
      };
    }
  }
  return {};
}

/**
 * Stashes any closed `new:` tabs that hold unsent text or materials into `newDraftStash[wsId]`
 * so closing a draft tab never permanently loses work.
 */
function stashClosedNewDrafts(
  st: UiState,
  closedKeys: readonly string[],
  replacedByFill: boolean,
): { stash: Record<string, StashedNewDraft> | null; stashedWorkspaces: string[] } {
  let nextStash: Record<string, StashedNewDraft> | null = null;
  const stashedWorkspaces: string[] = [];
  for (const key of closedKeys) {
    if (!key.startsWith(DRAFT_PREFIX) || st.submissions[key]) continue;
    const text = st.drafts[key] ?? "";
    const materials = st.draftMaterials[key] ?? [];
    if (!text.trim() && materials.length === 0) continue;
    const wsId = draftWorkspaceOf(key, st);
    if (!wsId) continue;
    const comp = st.comp[key];
    if (!nextStash) nextStash = { ...st.newDraftStash };
    nextStash[wsId] = {
      text,
      materials,
      ...(comp?.suite ? { suite: comp.suite } : {}),
      ...(comp?.profile ? { profile: comp.profile } : {}),
      ...(replacedByFill ? { requirePrompt: true } : {}),
      savedAt: Date.now(),
    };
    stashedWorkspaces.push(wsId);
  }
  return { stash: nextStash, stashedWorkspaces };
}

/** Removes orphaned tab-owned metadata once a tab is absent from all open groups and the reopen stack. */
function pruneOrphanedTabState(
  st: UiState,
  nextGroups: Record<string, Group>,
  nextClosed: UiState["closed"],
): Partial<UiState> {
  const liveKeys = new Set<string>();
  for (const g of Object.values(nextGroups)) {
    for (const key of allKeys(g)) liveKeys.add(key);
  }
  const patch: Partial<UiState> = {};
  // A reopened device tab must ask for a selection again.
  const deviceTabs = pruneRecord(st.deviceTabs, (k) => liveKeys.has(k));
  if (deviceTabs) patch.deviceTabs = deviceTabs;
  for (const entry of nextClosed) liveKeys.add(entry.key);

  const browsers = pruneRecord(st.browsers, (k) => liveKeys.has(k));
  if (browsers) patch.browsers = browsers;
  const terms = pruneRecord(st.terms, (id) => liveKeys.has(`term:${id}`));
  if (terms) patch.terms = terms;
  const fileSrc = pruneRecord(st.fileSrc, (k) => liveKeys.has(k));
  if (fileSrc) patch.fileSrc = fileSrc;
  // Preserve non-tab composer targets (e.g. `companion-main:*`, `companion-matter:*`) while pruning closed tab composer prefs.
  const comp = pruneRecord(st.comp, (k) => liveKeys.has(k) || (!k.startsWith("new:") && !k.startsWith("agent:")));
  if (comp) patch.comp = comp;
  // Prune truly orphaned `new:*` draft buffers once evicted from both open groups and reopen stack (keep `agent:` / `companion-*`).
  const drafts = pruneRecord(
    st.drafts,
    (k) => !k.startsWith(DRAFT_PREFIX) || liveKeys.has(k) || Boolean(st.submissions[k]),
  );
  if (drafts) patch.drafts = drafts;
  const draftMaterials = pruneRecord(
    st.draftMaterials,
    (k) => !k.startsWith(DRAFT_PREFIX) || liveKeys.has(k) || Boolean(st.submissions[k]),
  );
  if (draftMaterials) {
    for (const [k, list] of Object.entries(st.draftMaterials)) {
      if (!(k in draftMaterials)) revokeDraftMaterialUrls(list);
    }
    patch.draftMaterials = draftMaterials;
  }
  return patch;
}

function tabBelongsToArchivedWorkspace(
  key: string,
  archivedWsIds: ReadonlySet<string>,
  hostState?: import("@ramulus/client").HostState,
  uiState?: UiState,
): boolean {
  if (!archivedWsIds.size) return false;
  if (key.startsWith("new:")) {
    const rest = key.slice("new:".length);
    const sep = rest.indexOf(":");
    const wsId = sep < 0 ? rest : rest.slice(0, sep);
    return archivedWsIds.has(wsId);
  }
  if (key.startsWith("file:") || key.startsWith("diff:")) {
    const rest = key.slice(key.indexOf(":") + 1);
    const sep = rest.indexOf(":");
    const wsId = sep < 0 ? rest : rest.slice(0, sep);
    return archivedWsIds.has(wsId);
  }
  if (key.startsWith("wtdiff:")) {
    const rest = key.slice("wtdiff:".length);
    const sep = rest.indexOf(":");
    const pair = sep < 0 ? rest : rest.slice(0, sep);
    const bar = pair.indexOf("|");
    if (bar < 0) return archivedWsIds.has(pair);
    return archivedWsIds.has(pair.slice(0, bar)) || archivedWsIds.has(pair.slice(bar + 1));
  }
  if (key.startsWith("term:")) {
    const id = key.slice("term:".length);
    const wsId = hostState?.terminals?.find((t) => t.id === id)?.workspaceId ?? uiState?.terms[id]?.workspaceId ?? null;
    return Boolean(wsId && archivedWsIds.has(wsId));
  }
  if (key.startsWith("browser:")) {
    const arg = key.slice("browser:".length);
    const hostWs = hostState?.browserSessions?.find((b) => b.id === arg)?.workspaceId;
    if (hostWs) return archivedWsIds.has(hostWs);
    const colon = arg.indexOf(":");
    const legacyWs = colon >= 0 ? arg.slice(0, colon) : "";
    return Boolean(legacyWs && archivedWsIds.has(legacyWs));
  }
  if (key.startsWith("computer:")) {
    const sid = key.slice("computer:".length);
    const wsId = hostState?.computerSessions?.find((c) => c.id === sid)?.workspaceId ?? null;
    return Boolean(wsId && archivedWsIds.has(wsId));
  }
  if (key.startsWith("context:")) {
    const arg = key.slice("context:".length);
    if (archivedWsIds.has(arg)) return true;
    const agWs = hostState?.agents.find((a) => a.id === arg)?.workspaceId;
    return Boolean(agWs && archivedWsIds.has(agWs));
  }
  return false;
}

/** Reacts to committed Agent, Workspace, and Project archives/deletions across all Workbench groups without changing the current destination. */
export function observeArchivedAgentTabs(
  host: HostStore,
  ui: UiStore,
  fillTab: NonNullable<DestDef["tabs"]>["fill"],
  api?: ShellApi,
): () => void {
  let previousProjects = host.getState().projects;
  let previousAgents = host.getState().agents;
  let previousWorkspaces = host.getState().workspaces;
  let previousTerminals = host.getState().terminals ?? [];
  let previousBrowsers = host.getState().browserSessions ?? [];
  let previousComputers = host.getState().computerSessions ?? [];
  const subscribe = host.subscribeTree ?? host.subscribe;
  return subscribe(() => {
    const state = host.getState();
    const curTerminals = state.terminals ?? [];
    const curBrowsers = state.browserSessions ?? [];
    const curComputers = state.computerSessions ?? [];
    if (
      state.projects === previousProjects &&
      state.agents === previousAgents &&
      state.workspaces === previousWorkspaces &&
      curTerminals === previousTerminals &&
      curBrowsers === previousBrowsers &&
      curComputers === previousComputers
    ) {
      return;
    }
    const beforeProjects = previousProjects;
    const beforeAgents = previousAgents;
    const beforeWorkspaces = previousWorkspaces;
    const beforeTerminals = previousTerminals;
    const beforeBrowsers = previousBrowsers;
    const beforeComputers = previousComputers;
    previousProjects = state.projects;
    previousAgents = state.agents;
    previousWorkspaces = state.workspaces;
    previousTerminals = curTerminals;
    previousBrowsers = curBrowsers;
    previousComputers = curComputers;
    const s = ui.getState();

    const removedSessionKeys = new Set<string>();
    const deletedProjectIds = new Set<string>();
    const deletedWsIds = new Set<string>();
    if (state.projects !== beforeProjects && beforeProjects.length > 0) {
      const liveProjectIds = new Set(state.projects.map((p) => p.id));
      for (const old of beforeProjects) {
        if (!liveProjectIds.has(old.id)) {
          deletedProjectIds.add(old.id);
          removedSessionKeys.add(`project:${old.id}`);
        }
      }
    }
    if (state.workspaces !== beforeWorkspaces && beforeWorkspaces.length > 0) {
      const liveWsIds = new Set(state.workspaces.map((w) => w.id));
      for (const old of beforeWorkspaces) {
        if (!liveWsIds.has(old.id)) deletedWsIds.add(old.id);
      }
    }
    if (state.agents !== beforeAgents && beforeAgents.length > 0) {
      const liveAgentIds = new Set(state.agents.map((a) => a.id));
      for (const old of beforeAgents) {
        if (!liveAgentIds.has(old.id)) {
          removedSessionKeys.add(`agent:${old.id}`);
          removedSessionKeys.add(`context:${old.id}`);
        }
      }
    }
    if (curTerminals !== beforeTerminals && beforeTerminals.length > 0) {
      const liveIds = new Set(curTerminals.map((t) => t.id));
      for (const old of beforeTerminals) {
        if (!liveIds.has(old.id)) removedSessionKeys.add(`term:${old.id}`);
      }
    }
    if (curBrowsers !== beforeBrowsers && beforeBrowsers.length > 0) {
      const liveIds = new Set(curBrowsers.map((b) => b.id));
      for (const old of beforeBrowsers) {
        if (!liveIds.has(old.id)) removedSessionKeys.add(`browser:${old.id}`);
      }
    }
    if (curComputers !== beforeComputers && beforeComputers.length > 0) {
      const liveIds = new Set(curComputers.filter((c) => c.state !== "closed").map((c) => c.id));
      for (const old of beforeComputers) {
        if (old.state !== "closed" && !liveIds.has(old.id)) removedSessionKeys.add(`computer:${old.id}`);
      }
    }

    const archivedKeys = new Set<string>(removedSessionKeys);
    const newlyArchivedWsIds = new Set<string>(deletedWsIds);
    if (s.prefs.closeTabsOnArchive) {
      const previousArchiveTimes = new Map(beforeAgents.map((agent) => [agent.id, agent.archivedAt ?? null]));
      for (const agent of state.agents) {
        const oldTime = previousArchiveTimes.get(agent.id);
        if (oldTime !== undefined && agent.archivedAt != null && oldTime !== agent.archivedAt) {
          archivedKeys.add(`agent:${agent.id}`);
        }
      }

      const previousWsArchived = new Map(beforeWorkspaces.map((ws) => [ws.id, Boolean(ws.archived)]));
      for (const ws of state.workspaces) {
        const wasArchived = previousWsArchived.get(ws.id);
        if (wasArchived === false && ws.archived) {
          newlyArchivedWsIds.add(ws.id);
        }
      }
      if (newlyArchivedWsIds.size > 0) {
        for (const agent of state.agents) {
          if (newlyArchivedWsIds.has(agent.workspaceId)) {
            archivedKeys.add(`agent:${agent.id}`);
          }
        }
      }
    }

    const wsNeedsReassign = Boolean(s.ws && deletedWsIds.has(s.ws));
    if (
      !archivedKeys.size &&
      !newlyArchivedWsIds.size &&
      !wsNeedsReassign &&
      !deletedProjectIds.size &&
      !deletedWsIds.size
    ) {
      return;
    }

    const isMobile = currentFormTier(undefined, api) === "mobile";
    const activeWbScope = `workbench@${s.ws ?? "-"}`;
    const groups = { ...s.groups };
    const newlyClosed: UiState["closed"] = [];
    let mobilePatch: Partial<UiState> = {};
    let groupsChanged = false;
    for (const [scope, group] of Object.entries(s.groups)) {
      const isWbScope = scope.startsWith("workbench@");
      const isCompanionScope = scope.startsWith("companion@");
      if (!isWbScope && !isCompanionScope) continue;
      const ws = isWbScope ? scope.slice("workbench@".length) : "";
      if (isWbScope && deletedWsIds.has(ws)) {
        delete groups[scope];
        groupsChanged = true;
        if (isMobile && scope === activeWbScope && s.dest === "workbench" && s.mobileView === "detail") {
          mobilePatch = {
            mobileView: "hub",
            mobileTab: s.mobileReturnTab ?? "workbench",
            mobileReturnTab: null,
            rightSheet: false,
          };
        }
        continue;
      }
      // On mobile, never spawn a phantom `new:` Detail tab when archiving empties a Workbench scope;
      // let the empty scope return smoothly to Mobile Hub if it is the currently viewed Detail screen.
      const companionIdForScope = isCompanionScope ? scope.slice("companion@".length) : "";
      const fill = isCompanionScope
        ? () => (companionIdForScope && companionIdForScope !== "-" ? companionTalkKey(companionIdForScope) : null)
        : isMobile
          ? undefined
          : () => fillTab?.(state, ws === "-" || deletedWsIds.has(ws) ? null : ws) ?? null;
      const closedKeys = new Set<string>();
      let next = group;
      for (const pane of panes(group.root)) {
        for (const key of pane.tabs) {
          const matchedDeletedWs = tabBelongsToArchivedWorkspace(key, deletedWsIds, state, s);
          if (
            !archivedKeys.has(key) &&
            !matchedDeletedWs &&
            !tabBelongsToArchivedWorkspace(key, newlyArchivedWsIds, state, s)
          ) {
            continue;
          }
          next = closeTab(next, key, pane.id, fill);
          closedKeys.add(key);
        }
      }
      if (!closedKeys.size) continue;
      groupsChanged = true;
      groups[scope] = next;
      if (isMobile && isWbScope && scope === activeWbScope) {
        mobilePatch = mobilePostClosePatch(s, "workbench", scope, activeWbScope, next);
      }
      for (const key of closedKeys) {
        if (!removedSessionKeys.has(key) && !tabBelongsToArchivedWorkspace(key, deletedWsIds, state, s)) {
          newlyClosed.push({ scope, key });
        }
      }
    }
    const nextWsPatch: Partial<UiState> = wsNeedsReassign
      ? {
          ws:
            state.workspaces.find((w) => !w.archived && !w.unavailable)?.id ??
            state.workspaces.find((w) => !w.archived)?.id ??
            null,
        }
      : {};
    const filteredExistingClosed =
      removedSessionKeys.size > 0 || deletedWsIds.size > 0
        ? s.closed.filter((entry) => {
            if (removedSessionKeys.has(entry.key)) return false;
            if (tabBelongsToArchivedWorkspace(entry.key, deletedWsIds, state, s)) return false;
            if (entry.scope.startsWith("workbench@") && deletedWsIds.has(entry.scope.slice("workbench@".length))) {
              return false;
            }
            return true;
          })
        : s.closed;
    const closedChanged = filteredExistingClosed.length !== s.closed.length || newlyClosed.length > 0;
    const closed = closedChanged ? [...filteredExistingClosed, ...newlyClosed].slice(-20) : s.closed;

    const stashPatch: Partial<UiState> = {};
    if (deletedWsIds.size > 0) {
      const nextStash = pruneRecord(s.newDraftStash, (wsKey) => !deletedWsIds.has(wsKey));
      if (nextStash) stashPatch.newDraftStash = nextStash;
    }
    const openPatch: Partial<UiState> = {};
    if (s.mobileScopeId && deletedWsIds.has(s.mobileScopeId)) openPatch.mobileScopeId = null;
    if (deletedWsIds.size > 0 || deletedProjectIds.size > 0) {
      const nextOpen = pruneRecord(s.open, (foldKey) => {
        if (foldKey.startsWith("workbench:w:")) return !deletedWsIds.has(foldKey.slice("workbench:w:".length));
        if (foldKey.startsWith("workbench:p:")) return !deletedProjectIds.has(foldKey.slice("workbench:p:".length));
        if (foldKey.startsWith("mobile:w:")) return !deletedWsIds.has(foldKey.slice("mobile:w:".length));
        if (foldKey.startsWith("mobile:p:")) return !deletedProjectIds.has(foldKey.slice("mobile:p:".length));
        if (foldKey.startsWith("threads:p:")) return !deletedProjectIds.has(foldKey.slice("threads:p:".length));
        return true;
      });
      if (nextOpen) openPatch.open = nextOpen;
    }
    const orphanPatch = pruneOrphanedTabState(s, groups, closed);
    if (deletedWsIds.size > 0) {
      const baseComp = orphanPatch.comp ?? s.comp;
      let compAdjusted = false;
      const nextComp: UiState["comp"] = {};
      for (const [k, v] of Object.entries(baseComp)) {
        if (v?.workspaceId && deletedWsIds.has(v.workspaceId)) {
          compAdjusted = true;
          nextComp[k] = { ...v, workspaceId: null };
        } else {
          nextComp[k] = v;
        }
      }
      if (compAdjusted) orphanPatch.comp = nextComp;
    }

    if (
      !groupsChanged &&
      !wsNeedsReassign &&
      !closedChanged &&
      !stashPatch.newDraftStash &&
      !openPatch.open &&
      openPatch.mobileScopeId === undefined &&
      Object.keys(orphanPatch).length === 0
    ) {
      return;
    }
    s.set(() => ({
      ...(groupsChanged ? { groups } : {}),
      ...(closedChanged ? { closed } : {}),
      ...nextWsPatch,
      ...mobilePatch,
      ...stashPatch,
      ...openPatch,
      ...orphanPatch,
    }));
  });
}

export function createShellApi(o: {
  ui: UiStore;
  host: HostStore;
  overlays: Overlays;
  platform: WorkbenchPlatform;
  dests: Readonly<Record<DestId, DestDef>>;
  t: T;
  synthetic?: boolean;
  actions: (api: ShellApi) => WorkbenchActions;
}): ShellApi {
  const { ui, host, dests } = o;
  const get = () => ui.getState();
  const companionScopeId = (s: UiState): string => {
    const ref = s.selectedCompanionRef;
    if (ref?.companionId) return ref.companionId;
    const st = host.getState();
    const list = st.allCompanions ?? st.companions ?? [];
    const first = list.find((p) => p.companionId === st.primaryCompanionId) ?? list[0];
    return first?.companionId ?? "-";
  };
  const scope = (s = get(), dest: DestId = s.dest) =>
    dest === "workbench"
      ? `workbench@${s.ws ?? "-"}`
      : dest === "companion"
        ? `companion@${companionScopeId(s)}`
        : dest;
  const scopeTarget = (s: UiState, dest: DestId): string | null => {
    if (dest === "companion") {
      const id = companionScopeId(s);
      return id === "-" ? null : id;
    }
    return s.ws;
  };
  const fillOf = (s: UiState, dest: DestId) => {
    const t = dests[dest].tabs;
    return () => t?.fill?.(host.getState(), scopeTarget(s, dest)) ?? null;
  };
  const group = (s = get(), dest: DestId = s.dest) =>
    groupOf(s, scope(s, dest), () => dests[dest].tabs?.seed(host.getState(), scopeTarget(s, dest)) ?? []);
  const updateGroup = (fn: (g: Group) => Group, dest?: DestId) => {
    ui.getState().set((s) => {
      const d = dest ?? s.dest;
      const k = scope(s, d);
      return { groups: { ...s.groups, [k]: prune(fn(group(s, d)), fillOf(s, d)) } };
    });
  };

  let confirmingCompanion = false;
  const api: ShellApi = {
    ...o,
    actions: undefined as unknown as WorkbenchActions,
    scope,
    group,
    updateGroup,
    activeKey: () => (dests[get().dest].Single ? null : activeKey(group())),
    requestCompanionPreview(enter, cancel) {
      if (get().companionPreviewAccepted) return enter();
      if (confirmingCompanion) return cancel?.();
      confirmingCompanion = true;
      // A cold launch can request the preview during mount. Let StrictMode finish
      // replaying effects before registering the confirmation with the overlay.
      queueMicrotask(async () => {
        const accepted = await o.overlays.confirm({
          title: o.t("companion.preview.title"),
          illustration: CompanionPreviewMark,
          body: o.t("companion.preview.prompt"),
          ok: o.t("companion.preview.try"),
        });
        confirmingCompanion = false;
        if (!accepted) return cancel?.();
        get().set(() => ({ companionPreviewAccepted: true }));
        enter();
      });
    },
    go(dest) {
      if (dest === "companion" && !get().companionPreviewAccepted) {
        return api.requestCompanionPreview(() => api.go(dest));
      }
      const mtab = mobileTabForDest(dest);
      get().set(() => ({
        dest,
        settings: null,
        palette: null,
        palettePaneId: null,
        onboarding: false,
        sheet: false,
        rightSheet: false,
        browsing: null,
        mobileTab: mtab,
        mobileReturnTab: null,
        mobileView: mtab === "more" ? "detail" : "hub",
      }));
    },
    splitPane(side, paneId) {
      if (dests[get().dest].Single) return;
      const cap = currentStageSplitCapability(undefined, api);
      const g = group();
      if (panes(g.root).length >= cap.maxPanes) return;
      const direction = !cap.allowRow ? "down" : !cap.allowCol ? "right" : side;
      updateGroup((current) => splitEmptyPane(current, paneId ?? current.focus, direction, newId));
    },
    openTab(key, opt = {}) {
      const dest = opt.dest ?? (key.includes(":") ? destOfKey(key) : get().dest);
      if (dest === "companion" && !get().companionPreviewAccepted) {
        return api.requestCompanionPreview(() => api.openTab(key, opt));
      }
      const def = dests[dest];
      if (def.Single && !def.tabs) {
        api.go(dest);
        return;
      }
      // Kick off lazy chunk, grammar, and Host data fetches immediately before React commits.
      def.tabs?.prefetch?.(host, key, "commit");
      const ws = def.tabs?.wsOf?.(key, host.getState(), get()) ?? null;
      const current = get();
      const focus = current.dest === dest ? api.activeKey() : null;
      const focusedWorkspace = focus ? def.tabs?.wsOf?.(focus, host.getState(), current) : null;
      const isMobile = currentFormTier(undefined, api) === "mobile";
      const splitCap = currentStageSplitCapability(undefined, api);
      const normalizedSplit: Side | undefined = opt.split
        ? splitCap.mode === "single"
          ? undefined
          : splitCap.mode === "mobile-pair"
            ? !splitCap.allowRow && (opt.split === "left" || opt.split === "right")
              ? opt.split === "left"
                ? "up"
                : "down"
              : !splitCap.allowCol && (opt.split === "up" || opt.split === "down")
                ? opt.split === "up"
                  ? "left"
                  : "right"
                : opt.split
            : opt.split
        : undefined;
      const allowSplit = Boolean(normalizedSplit);
      const besideOpt = opt.beside === true ? {} : opt.beside && typeof opt.beside === "object" ? opt.beside : null;
      const allowBeside =
        Boolean(besideOpt) &&
        ((!isMobile &&
          (Boolean(besideOpt?.force) ||
            ((dest === "workbench" || dest === "companion") && current.prefs.openMode === "split"))) ||
          (isMobile && splitCap.mode === "mobile-pair" && Boolean(besideOpt?.force)));
      const tabCompanionId = dest === "companion" ? companionIdOfTabKey(key) : null;
      const currentCompanionId = dest === "companion" ? companionScopeId(current) : null;
      const matchedCompanion =
        tabCompanionId && tabCompanionId !== current.selectedCompanionRef?.companionId
          ? (host.getState().allCompanions ?? host.getState().companions ?? []).find(
              (p) => p.companionId === tabCompanionId,
            )
          : undefined;
      const mountedGroup = current.groups[scope(current, dest)];
      const explicitPane = opt.paneId && mountedGroup ? findPane(mountedGroup, opt.paneId) : undefined;
      const sourcePane = explicitPane || (mountedGroup ? focusedPane(mountedGroup) : undefined);
      const manualTarget = sourcePane?.keepEmpty;
      const keepCurrentGroup =
        !opt.forceWorkspace &&
        dest === "workbench" &&
        current.dest === dest &&
        (Boolean(explicitPane) ||
          allowSplit ||
          allowBeside ||
          manualTarget ||
          Boolean(besideOpt && ws && ws === focusedWorkspace));
      // Keep the file's virtual root in its tab key, never in the workspace selection.
      const nextWs = ws && !keepCurrentGroup && !isVirtualFileRoot(ws) ? ws : current.ws;
      const sameMountedStage =
        current.dest === dest &&
        (dest !== "workbench" || nextWs === current.ws) &&
        (dest !== "companion" || !tabCompanionId || tabCompanionId === currentCompanionId);
      const computeNextGroup = (g: Group, state: UiState): Group => {
        if (allowSplit && normalizedSplit) {
          const target = (opt.paneId && findPane(g, opt.paneId)) || focusedPane(g);
          if (splitCap.mode === "mobile-pair") {
            return splitMobileAware({ ...g, focus: target.id }, key, normalizedSplit, target.id, newId, {
              keepSource: true,
            }).group;
          }
          return splitWith(g, key, normalizedSplit, target.id, newId, { keepSource: true });
        }
        if (opt.paneId) {
          const target = findPane(g, opt.paneId);
          if (target) return openTabInPane(g, target, key);
        }
        const target = (besideOpt?.paneId && findPane(g, besideOpt.paneId)) || focusedPane(g);
        if (
          !besideOpt &&
          !isMobile &&
          dest === "workbench" &&
          key.startsWith("agent:") &&
          target.auxiliary &&
          !target.keepEmpty &&
          !paneOfKey(g, key)
        ) {
          const primary = panes(g.root).find((p) => !p.auxiliary && !p.keepEmpty && isPrimaryTab(state, p.tabs[p.act]));
          if (primary) return openTabInPane(g, primary, key);
        }
        if (besideOpt) {
          const displayed = panes(g.root).filter((p) => p.tabs[p.act] === key);
          const currentView = displayed.find((p) => p.id === g.focus) ?? displayed[0];
          if (currentView && !target.keepEmpty) return selectTab(g, currentView.id, key);
        }
        if (target.keepEmpty && !besideOpt?.force && (!besideOpt?.paneId || !target.tabs.length)) {
          return openTabInPane(g, target, key);
        }
        if (allowBeside && besideOpt) {
          if (isMobile && splitCap.mode === "mobile-pair") {
            const focused = focusedPane(g);
            const side: Side = splitCap.defaultDir === "col" ? "down" : "right";
            return splitMobileAware(g, key, side, focused.id, newId, { keepSource: true }).group;
          }
          return openBeside(g, key, besideOpt, state, sameMountedStage);
        }
        // On mobile when the user has already entered a 2-pane split, opening an auxiliary item
        // reuses the companion pane so browsing files never overwrites the paired Agent conversation.
        if (isMobile && besideOpt && panes(g.root).length >= 2) {
          const src = (besideOpt.paneId ? findPane(g, besideOpt.paneId) : undefined) ?? focusedPane(g);
          const all = panes(g.root);
          const srcActive = src.tabs[src.act];
          const existingOther = all.find((p) => p.id !== src.id && p.tabs.includes(key));
          if (existingOther) return selectTab(g, existingOther.id, key);
          if (srcActive !== key && isPrimaryTab(state, srcActive)) {
            const neighbors = adjacentPanes(g.root, src.id) ?? [];
            const companion = neighbors[0] ?? all.find((p) => p.id !== src.id);
            if (companion) return openTabInPane(g, companion, key);
          }
        }
        if (besideOpt?.paneId && findPane(g, besideOpt.paneId)) {
          return openTab({ ...g, focus: besideOpt.paneId }, key);
        }
        return openTab(g, key);
      };

      // Commit navigation, workspace scope, overlay dismissal, and window-group mutation atomically
      // in a single store update so subscribers render once per openTab call.
      ui.getState().set((s) => {
        const basePatch: Partial<UiState> = {
          dest,
          settings: null,
          palette: null,
          palettePaneId: null,
          onboarding: false,
          sheet: false,
          rightSheet: false,
          browsing: null,
          mobileTab: mobileTabForDest(dest),
          mobileView: key.startsWith("companion-empty:") ? "hub" : "detail",
          ...(dest === "companion"
            ? {
                mobileReturnTab:
                  isMobile && s.dest === "companion" && s.mobileView === "hub" && !isCompanionHomeTabKey(key)
                    ? ("companion" as const)
                    : null,
              }
            : {}),
          ...(nextWs !== s.ws ? { ws: nextWs, inspectedWorktree: null } : {}),
          ...(matchedCompanion
            ? {
                selectedCompanionRef: {
                  hostId: matchedCompanion.hostId,
                  dataEpoch: matchedCompanion.dataEpoch,
                  companionId: matchedCompanion.companionId,
                },
              }
            : {}),
          ...(dest === "companion" && isCompanionViewTabKey(key) ? { companionView: companionViewOfTabKey(key) } : {}),
        };
        if (def.Single) return basePatch;
        const nextState: UiState = { ...s, ...basePatch };
        const scopeKey = scope(nextState, dest);
        // On mobile, opening a Workbench item into an uninitialized scope starts cleanly with only that tab.
        // On desktop/tablet, opening a New Agent draft into an uninitialized empty workspace avoids
        // pre-seeding a duplicate blank `new:<ws>:initial` tab behind the requested draft.
        const seededGroup = !s.groups[scopeKey] && dest === "workbench" ? group(nextState, dest) : null;
        const seededSoleTab =
          seededGroup?.root.kind === "pane" && seededGroup.root.tabs.length === 1 ? seededGroup.root.tabs[0] : null;
        const isSoleBlankInitialDraft = Boolean(
          seededSoleTab?.startsWith(DRAFT_PREFIX) && !(s.drafts[seededSoleTab] ?? "").trim(),
        );
        const currentGroup =
          dest === "workbench" &&
          !s.groups[scopeKey] &&
          (isMobile || (key.startsWith(DRAFT_PREFIX) && isSoleBlankInitialDraft))
            ? createGroup([])
            : (seededGroup ?? group(nextState, dest));
        const fill = isMobile && dest === "workbench" ? undefined : fillOf(nextState, dest);
        const nextGroup = prune(computeNextGroup(currentGroup, nextState), fill);
        return {
          ...basePatch,
          groups: { ...s.groups, [scopeKey]: nextGroup },
        };
      });
    },
    closeTab(key, paneId, closeOpts) {
      const s = get();
      const closedDest = s.dest;
      const sc = scope(s, closedDest);
      const id = paneId ?? paneOfKey(group(s, closedDest), key)?.id;
      if (!id) return;
      const windows = api.platform.desktop?.windows;
      if (
        !closeOpts?.silent &&
        windows?.identity.kind === "float" &&
        allKeys(group(s)).length === 1 &&
        findPane(group(s), id)?.tabs.includes(key)
      ) {
        void windows.send({ type: "close" });
        return;
      }
      const run = () => {
        let stashedWs: string | null = null;
        let replacedByFill = false;
        let lastViewClosed: string[] = [];
        let didClose = false;
        const isMobile = currentFormTier(undefined, api) === "mobile";
        ui.getState().set((st) => {
          const prevGroup = st.groups[sc] ?? group(st, closedDest);
          if (!findPane(prevGroup, id)?.tabs.includes(key)) return {};
          didClose = true;
          const prevKeySet = new Set(allKeys(prevGroup));
          const fill = isMobile && closedDest === "workbench" ? undefined : fillOf(st, closedDest);
          const nextGroup = closeTab(prevGroup, key, id, fill);
          replacedByFill = allKeys(nextGroup).some((k) => k.startsWith(DRAFT_PREFIX) && !prevKeySet.has(k));
          lastViewClosed = lastViewKeys(st, sc, id, [key]);
          const { stash, stashedWorkspaces } = stashClosedNewDrafts(st, lastViewClosed, replacedByFill);
          stashedWs = stashedWorkspaces[0] ?? null;
          const closed = [...st.closed, { scope: sc, key }].slice(-20);
          const groups = { ...st.groups, [sc]: nextGroup };
          const mobilePatch = isMobile ? mobilePostClosePatch(st, closedDest, sc, scope(st, st.dest), nextGroup) : {};
          return {
            closed,
            groups,
            ...mobilePatch,
            ...(stash ? { newDraftStash: stash } : {}),
            ...pruneOrphanedTabState(st, groups, closed),
          };
        });
        if (!didClose) return;
        // Tab = Viewport, Session = Host Entity. Auto-clean only cleanly-exited (exit 0) terminals
        // and blank user Start-Page browsers when their last viewport tab closes.
        if (lastViewClosed.includes(key)) {
          const hostState = host.getState();
          if (key.startsWith("term:")) {
            const tid = key.slice("term:".length);
            const term = hostState.terminals?.find((tm) => tm.id === tid);
            if (term && !term.running && term.exitCode === 0) {
              void host.client.closeTerminal(term.id).catch(() => {});
            }
          } else if (key.startsWith("browser:")) {
            const bid = key.slice("browser:".length);
            const br = hostState.browserSessions?.find((b) => b.id === bid);
            if (br && !br.url && br.ownerKind === "user") {
              void host.client.browser?.closeSession(br.id).catch(() => {});
            }
          }
        }
        if (stashedWs && !replacedByFill) {
          const targetWs = stashedWs;
          o.overlays.toast(o.t("draft.stashedToast"), {
            kind: "info",
            ms: 4500,
            action: {
              label: o.t("draft.discardSaved"),
              run: () => {
                ui.getState().set((st) => {
                  if (!st.newDraftStash[targetWs]) return {};
                  const next = { ...st.newDraftStash };
                  delete next[targetWs];
                  return { newDraftStash: next };
                });
              },
            },
          });
        } else if (isMobile && !closeOpts?.silent && !replacedByFill) {
          o.overlays.toast(o.t("shell.tabClosed"), {
            ms: 3600,
            action: {
              label: o.t("common.undo"),
              run: () => {
                ui.getState().set((st) => {
                  const idx = st.closed.findLastIndex((c) => c.scope === sc && c.key === key);
                  const nextClosed = idx >= 0 ? st.closed.filter((_, i) => i !== idx) : st.closed;
                  const wsId = draftWorkspaceOf(key, st);
                  let nextStash = st.newDraftStash;
                  if (wsId && st.newDraftStash[wsId]) {
                    nextStash = { ...st.newDraftStash };
                    delete nextStash[wsId];
                  }
                  return {
                    ...(nextClosed !== st.closed ? { closed: nextClosed } : {}),
                    ...(nextStash !== st.newDraftStash ? { newDraftStash: nextStash } : {}),
                  };
                });
                api.openTab(key, { dest: closedDest });
              },
            },
          });
        }
      };
      const guard = dests[closedDest].tabs?.beforeClose?.(api, lastViewKeys(s, sc, id, [key]));
      if (guard === false) return;
      if (guard && typeof guard !== "boolean") {
        void guard.then((ok) => {
          if (ok) run();
        });
        return;
      }
      run();
    },
    closeOtherTabs(paneId, closeOpts) {
      const s = get();
      const closedDest = s.dest;
      if (dests[closedDest].Single) return;
      const sc = scope(s, closedDest);
      const cur = group(s, closedDest);
      const targetId = paneId ?? focusedPane(cur).id;
      const allPanes = Boolean(closeOpts?.allPanes);
      const keepKey = closeOpts?.keepKey;
      const preview = allPanes ? closeAllOtherTabs(cur, targetId, keepKey) : closeOtherTabs(cur, targetId, keepKey);
      if (!preview.closed.length) return;
      const run = () => {
        let closedCount = 0;
        let snapshot: Group | null = null;
        let after: Group | null = null;
        let closedBatch: string[] = [];
        const isMobile = currentFormTier(undefined, api) === "mobile";
        ui.getState().set((st) => {
          const prevGroup = st.groups[sc] ?? cur;
          const latest = allPanes
            ? closeAllOtherTabs(prevGroup, targetId, keepKey)
            : closeOtherTabs(prevGroup, targetId, keepKey);
          if (!latest.closed.length) return {};
          snapshot = prevGroup;
          after = latest.group;
          closedBatch = latest.closed;
          closedCount = latest.closed.length;
          const kept = activeKey(latest.group) ?? undefined;
          const closingLast = allPanes
            ? lastViewKeysForScope(st, sc, kept, latest.closed)
            : lastViewKeys(st, sc, targetId, latest.closed);
          const { stash } = stashClosedNewDrafts(st, closingLast, false);
          const nextClosed = [...st.closed, ...latest.closed.map((key) => ({ scope: sc, key }))].slice(-20);
          const groups = { ...st.groups, [sc]: latest.group };
          return {
            closed: nextClosed,
            groups,
            ...(stash ? { newDraftStash: stash } : {}),
            ...pruneOrphanedTabState(st, groups, nextClosed),
          };
        });
        if (isMobile && closedCount > 0 && snapshot && after) {
          const afterClose = after;
          const restoreSnapshot = snapshot;
          const batchSet = new Set(closedBatch);
          o.overlays.toast(o.t("shell.otherTabsClosed", { n: closedCount }), {
            ms: 4000,
            action: {
              label: o.t("common.undo"),
              run: () =>
                ui.getState().set((st) => ({
                  groups: {
                    ...st.groups,
                    [sc]: undoTabRemoval(st.groups[sc] ?? afterClose, restoreSnapshot, afterClose),
                  },
                  closed: st.closed.filter((c) => c.scope !== sc || !batchSet.has(c.key)),
                })),
            },
          });
        }
      };
      const keptPreview = activeKey(preview.group) ?? undefined;
      const checkKeys = allPanes
        ? lastViewKeysForScope(s, sc, keptPreview, preview.closed)
        : lastViewKeys(s, sc, targetId, preview.closed);
      const guard = dests[closedDest].tabs?.beforeClose?.(api, checkKeys);
      if (guard === false) return;
      if (guard && typeof guard !== "boolean") {
        void guard.then((ok) => {
          if (ok) run();
        });
        return;
      }
      run();
    },
    collapsePane(paneId) {
      const s = get();
      const sc = scope(s);
      const next = mergePane(group(s), paneId);
      s.set(() => ({
        groups: { ...s.groups, [sc]: next },
        ...(currentFormTier(undefined, api) === "mobile" ? mobilePostClosePatch(s, s.dest, sc, sc, next) : {}),
      }));
    },
    closeGroup(paneId) {
      const s = get();
      const windows = api.platform.desktop?.windows;
      if (windows?.identity.kind === "float" && group(s).root.id === paneId) {
        void windows.send({ type: "close" });
        return;
      }
      const closedDest = s.dest;
      const sc = scope(s, closedDest);
      const isMobileNow = currentFormTier(undefined, api) === "mobile";
      const previewFill = isMobileNow && closedDest === "workbench" ? undefined : fillOf(s, closedDest);
      const preview = closePane(group(s, closedDest), paneId, previewFill);
      if (!preview.closed.length && preview.group === group(s, closedDest)) return;
      const run = () => {
        const curState = get();
        const isMobile = currentFormTier(undefined, api) === "mobile";
        const snapshot = curState.groups[sc] ?? group(curState, closedDest);
        const prevKeySet = new Set(allKeys(snapshot));
        const fill = isMobile && closedDest === "workbench" ? undefined : fillOf(curState, closedDest);
        const { group: g, closed } = closePane(snapshot, paneId, fill);
        if (!closed.length && g === snapshot) return;
        const replacedByFill = allKeys(g).some((k) => k.startsWith(DRAFT_PREFIX) && !prevKeySet.has(k));
        ui.getState().set((st) => {
          const { stash } = stashClosedNewDrafts(st, lastViewKeys(st, sc, paneId, closed), replacedByFill);
          const nextClosed = [...st.closed, ...closed.map((key) => ({ scope: sc, key }))].slice(-20);
          const groups = { ...st.groups, [sc]: g };
          const mobilePatch = isMobile ? mobilePostClosePatch(st, closedDest, sc, scope(st, st.dest), g) : {};
          return {
            closed: nextClosed,
            groups,
            ...mobilePatch,
            ...(stash ? { newDraftStash: stash } : {}),
            ...pruneOrphanedTabState(st, groups, nextClosed),
          };
        });
        const batch = new Set(closed);
        o.overlays.toast(closed.length ? o.t("shell.groupRemoved", { n: closed.length }) : o.t("shell.groupClosed"), {
          action: {
            label: o.t("common.undo"),
            run: () =>
              ui.getState().set((st) => ({
                groups: { ...st.groups, [sc]: undoTabRemoval(st.groups[sc] ?? g, snapshot, g) },
                closed: st.closed.filter((c) => c.scope !== sc || !batch.has(c.key)),
                ...(isMobile && st.dest === closedDest ? { mobileView: "detail" as const } : {}),
              })),
          },
        });
      };
      const guard = dests[closedDest].tabs?.beforeClose?.(api, lastViewKeys(s, sc, paneId, preview.closed));
      if (guard === false) return;
      if (guard && typeof guard !== "boolean") {
        void guard.then((ok) => {
          if (ok) run();
        });
        return;
      }
      run();
    },
    cycleTab(dir) {
      const s = get();
      if (dests[s.dest].Single) return;
      updateGroup((g) => cycleActiveTab(g, dir));
    },
    focusAdjacentGroup(dir) {
      const s = get();
      if (dests[s.dest].Single) return;
      updateGroup((g) => cycleFocusPane(g, dir));
    },
    navigateHistory(dir) {
      const s = get();
      const stack = [...s.nav.stack];
      let cursor = s.nav.i;
      for (;;) {
        const i = cursor + dir;
        const to = stack[i];
        if (!to) {
          s.set(() => ({ nav: { stack, i: cursor } }));
          return;
        }
        if (to.dest === "companion" && !s.companionPreviewAccepted) {
          return api.requestCompanionPreview(() => api.navigateHistory(dir));
        }
        const st = host.getState();
        const patch: Partial<UiState> = {
          dest: to.dest,
          settings: null,
          palette: null,
          palettePaneId: null,
          sheet: false,
          rightSheet: false,
          browsing: null,
        };
        let valid = true;
        if (to.scope?.startsWith("workbench@")) {
          const ws = to.scope.slice("workbench@".length);
          valid = ws === "-" || st.workspaces.some((w) => w.id === ws && !w.archived);
          patch.ws = ws === "-" ? null : ws;
          patch.inspectedWorktree = null;
        } else if (to.scope?.startsWith("companion@")) {
          const id = to.scope.slice("companion@".length);
          const match = (st.allCompanions ?? st.companions ?? []).find(
            (p) => p.companionId === id && p.status !== "archived",
          );
          valid = !!match;
          if (match) {
            patch.selectedCompanionRef = { hostId: match.hostId, dataEpoch: match.dataEpoch, companionId: id };
            if (to.key && isCompanionViewTabKey(to.key)) patch.companionView = companionViewOfTabKey(to.key);
          }
        }
        if (s.dest !== to.dest && currentFormTier(undefined, api) === "mobile") {
          const tab = mobileTabForDest(to.dest);
          patch.mobileTab = tab;
          patch.mobileReturnTab = null;
          patch.mobileView = tab === "more" ? "detail" : "hub";
        }
        if (valid && !dests[to.dest].Single) {
          const g = group({ ...s, ...patch }, to.dest);
          const p = to.paneId ? findPane(g, to.paneId) : focusedPane(g);
          if (!p || (to.key ? !p.tabs.includes(to.key) : p.tabs.length > 0)) valid = false;
          else
            patch.groups = {
              ...s.groups,
              [to.scope ?? scope(s, to.dest)]: to.key ? selectTab(g, p.id, to.key) : { ...g, focus: p.id },
            };
        }
        if (valid) {
          s.set(() => ({ ...patch, nav: { stack, i } }));
          return;
        }
        stack.splice(i, 1);
        if (dir < 0) cursor--;
      }
    },
    reopenClosed() {
      const s = get();
      const sc = scope(s);
      const last = [...s.closed].reverse().find((c) => c.scope === sc);
      if (!last) return;
      ui.getState().set((st) => {
        const wsId = draftWorkspaceOf(last.key, st);
        let nextStash = st.newDraftStash;
        if (wsId && st.newDraftStash[wsId]) {
          nextStash = { ...st.newDraftStash };
          delete nextStash[wsId];
        }
        return {
          closed: st.closed.filter((c) => c !== last),
          ...(nextStash !== st.newDraftStash ? { newDraftStash: nextStash } : {}),
        };
      });
      api.openTab(last.key, { dest: s.dest });
    },
    replaceKey(from, to) {
      const curDest = get().dest;
      const curGroup = group(get(), curDest);
      const dest = allKeys(curGroup).includes(from) ? curDest : to.includes(":") ? destOfKey(to) : curDest;
      dests[dest]?.tabs?.prefetch?.(host, to, "commit");
      ui.getState().set((s) => {
        const groups: Record<string, Group> = {};
        for (const [k, g] of Object.entries(s.groups)) groups[k] = replaceKey(g, from, to);
        return { groups };
      });
    },
    setWs(ws) {
      get().set((s) => (s.ws === ws && s.inspectedWorktree === null ? {} : { ws, inspectedWorktree: null }));
    },
    setRight(open) {
      const tier = currentFormTier(undefined, api);
      if (tier === "wide" || tier === "medium-dock") {
        get().set(() => ({
          right: open,
          rightSheet: false,
          ...(open ? { dockPriority: "right" as const, sheet: false, browsing: null } : {}),
        }));
      } else {
        get().set((s) => ({
          rightSheet: open,
          ...(open && tier === "mobile" && s.mobileView === "hub" && s.mobileTab === "workbench" && s.mobileScopeId
            ? { ws: s.mobileScopeId, inspectedWorktree: null }
            : {}),
          ...(open ? { sheet: false, browsing: null } : {}),
        }));
      }
    },
    setRtab(tab, { reveal = true } = {}) {
      if (!reveal) {
        get().set((s) => ({ rtab: { ...s.rtab, [s.dest]: tab } }));
        return;
      }
      const tier = currentFormTier(undefined, api);
      if (tier === "wide" || tier === "medium-dock") {
        get().set((s) => ({
          rtab: { ...s.rtab, [s.dest]: tab },
          right: true,
          rightSheet: false,
          dockPriority: "right",
          sheet: false,
          browsing: null,
        }));
      } else {
        get().set((s) => ({
          rtab: { ...s.rtab, [s.dest]: tab },
          rightSheet: true,
          sheet: false,
          browsing: null,
        }));
      }
    },
    openSettings(page = "general", target = null) {
      // Start a direct destination alongside the lazy dialog. The mobile root only needs its menu.
      if (page !== "general" && (page !== "systemPermissions" || o.platform.systemPermissions)) {
        preloadSettingsPage(page);
      }
      get().set((s) => ({
        settings: page,
        settingsTarget: target ?? null,
        sheet: false,
        rightSheet: false,
        browsing: null,
        palette: null,
        palettePaneId: null,
        cheatsheet: false,
        onboarding: false,
        ...(s.onboarding ? { onboarded: true } : {}),
      }));
    },
    openPalette(mode, opts) {
      get().set(() => ({ palette: mode, palettePaneId: opts?.paneId ?? null, cheatsheet: false }));
    },
    openCheatsheet() {
      get().set((s) => ({ cheatsheet: !s.cheatsheet, palette: null, palettePaneId: null }));
    },
    focusComposer() {
      if (typeof document === "undefined") return false;
      const createHub = document.querySelector<HTMLElement>(".mob-create:not([aria-hidden='true'])");
      if (createHub) {
        const createTarget = createHub.querySelector<HTMLElement>(".composer-editor, .ProseMirror");
        if (createTarget) {
          createTarget.focus({ preventScroll: true });
          return true;
        }
      }
      const activeStage = document.querySelector<HTMLElement>('[data-stage-active="true"]') ?? document.body;
      const focused = activeStage.querySelector<HTMLElement>(
        '.pane[data-focus="true"] .composer-editor, .pane[data-focus="true"] .ProseMirror',
      );
      const fallback = activeStage.querySelector<HTMLElement>(".composer-editor, .ProseMirror");
      const target = focused ?? fallback;
      if (!target) return false;
      target.focus({ preventScroll: true });
      return true;
    },
    toggleVoiceDictation() {
      if (typeof document === "undefined") return false;
      const isUsableVoiceBtn = (el: HTMLButtonElement | null): el is HTMLButtonElement =>
        Boolean(el && !el.disabled && !el.closest('[aria-hidden="true"]'));
      // 1. Always prioritize an actively listening/starting voice button so re-pressing finishes recording.
      const activeRec = document.querySelector<HTMLButtonElement>(
        '.voice-btn[data-voice-state="listening"]:not(:disabled), .voice-btn[data-voice-state="starting"]:not(:disabled)',
      );
      if (isUsableVoiceBtn(activeRec)) {
        activeRec.click();
        return true;
      }
      // 2. Mobile Create tab takes precedence when visible.
      const createHub = document.querySelector<HTMLElement>(".mob-create:not([aria-hidden='true'])");
      if (createHub) {
        const createBtn = createHub.querySelector<HTMLButtonElement>(".voice-btn:not(:disabled)");
        if (isUsableVoiceBtn(createBtn)) {
          createBtn.click();
          return true;
        }
      }
      // 3. Respect the currently focused composer or pane if it owns a voice button.
      const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
      const focusedScope = activeEl?.closest<HTMLElement>(".composer, .pane, .comp-composer, .set-body");
      if (focusedScope) {
        const scopedBtn = focusedScope.querySelector<HTMLButtonElement>(".voice-btn:not(:disabled)");
        if (isUsableVoiceBtn(scopedBtn)) {
          scopedBtn.click();
          return true;
        }
      }
      // 4. Fall back to the focused pane or first visible voice button on the active stage.
      const activeStage = document.querySelector<HTMLElement>('[data-stage-active="true"]') ?? document.body;
      const focusedPaneBtn = activeStage.querySelector<HTMLButtonElement>(
        '.pane[data-focus="true"] .voice-btn:not(:disabled)',
      );
      const targetBtn =
        (isUsableVoiceBtn(focusedPaneBtn) ? focusedPaneBtn : null) ??
        activeStage.querySelector<HTMLButtonElement>(".voice-btn:not(:disabled)");
      if (!isUsableVoiceBtn(targetBtn)) return false;
      targetBtn.click();
      return true;
    },
    stopActiveAgent() {
      const key = api.activeKey();
      if (!key?.startsWith("agent:")) return false;
      const agentId = key.slice(6);
      const st = host.getState();
      const agent = st.agents.find((a) => a.id === agentId);
      if (!agent || (agent.state !== "running" && agent.state !== "pending")) return false;
      void runCommand(host, "agent.stop", { agentId });
      return true;
    },
    jumpNextAttention() {
      const st = host.getState();
      const activeWsIds = new Set(st.workspaces.filter((w) => !w.archived).map((w) => w.id));
      const targets: Array<{ key: string; workspaceId: string | null }> = [];
      const seenKeys = new Set<string>();
      for (const a of st.agents) {
        if (
          !a.archived &&
          activeWsIds.has(a.workspaceId) &&
          (isBlockingAttention(a.attention) || a.state === "waiting")
        ) {
          const k = `agent:${a.id}`;
          seenKeys.add(k);
          targets.push({ key: k, workspaceId: a.workspaceId });
        }
      }
      for (const asgn of st.assignments ?? []) {
        if (asgn.status !== "pending_gate") continue;
        const parentId = asgn.fromAgent.agentId !== "operator" ? asgn.fromAgent.agentId : null;
        const k = parentId ? `agent:${parentId}` : `graph:${asgn.coordinationId}`;
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          targets.push({ key: k, workspaceId: asgn.fromAgent.workspaceId });
        }
      }
      for (const q of st.crossQuestions ?? []) {
        if (q.status !== "open" || !q.blocking) continue;
        const k = `agent:${q.fromAgent.agentId}`;
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          targets.push({ key: k, workspaceId: q.fromAgent.workspaceId });
        }
      }
      if (!targets.length) return false;
      const curKey = api.activeKey();
      const idx = curKey ? targets.findIndex((t) => t.key === curKey) : -1;
      const next = targets[(idx + 1) % targets.length];
      if (!next) return false;
      const curWs = get().ws;
      const crossWs = Boolean(next.workspaceId && curWs && next.workspaceId !== curWs);
      api.openTab(next.key, { dest: "workbench", ...(crossWs ? { beside: true } : {}) });
      return true;
    },
    openOnboarding(step?: "welcome" | "connect") {
      get().set(() => ({
        onboarding: true,
        onboardingStep: step ?? null,
        settings: null,
        palette: null,
        palettePaneId: null,
        sheet: false,
        rightSheet: false,
        browsing: null,
      }));
    },
    closeOnboarding(markComplete = true) {
      get().set((s) => ({
        onboarding: false,
        onboardingStep: null,
        onboarded: markComplete ? true : s.onboarded,
      }));
    },
    goBackMobile() {
      const s = get();
      if (s.mobileView === "hub" && s.mobileTab === "create") {
        s.set(() => ({ dest: "workbench", mobileTab: "workbench", mobileReturnTab: null, rightSheet: false }));
        return true;
      }
      if (s.mobileTab === "companion" && s.mobileView === "hub" && typeof window !== "undefined") {
        const event = new CustomEvent("ramulus:companion-inbox-back", { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      }
      // 1. Plans detail views restore their overview tab before popping back to More Hub.
      if (s.dest === "plans") {
        const overviewKey = "plans:overview";
        const curKey = api.activeKey();
        if (curKey && curKey !== overviewKey) {
          updateGroup((g) => openTab(g, overviewKey), s.dest);
          s.set(() => ({ mobileTab: "more", mobileReturnTab: "more", mobileView: "detail", rightSheet: false }));
          return true;
        }
      }
      // A secondary Companion view returns to its conversation, then Back reveals the inbox.
      if (s.dest === "companion" && s.mobileView === "detail" && s.mobileReturnTab !== "companion") {
        const pid = companionScopeId(s);
        const talkKey = pid !== "-" ? `companion-talk:${pid}` : null;
        const curKey = api.activeKey();
        if (talkKey && curKey && !isCompanionHomeTabKey(curKey)) {
          api.openTab(talkKey, { dest: "companion" });
          return true;
        }
      }
      // 2. Computer Session -> Device Deck pop (works even after Desktop -> Phone resize)
      if (s.dest === "computer" && typeof window !== "undefined") {
        const ev = new CustomEvent("ramulus:computer-back", { cancelable: true });
        window.dispatchEvent(ev);
        if (ev.defaultPrevented) return true;
      }
      if (s.mobileView !== "detail") return false;
      const returnTab = s.mobileReturnTab ?? mobileTabForDest(s.dest);
      s.set(() => ({
        mobileView: "hub",
        mobileTab: returnTab,
        mobileReturnTab: null,
        rightSheet: false,
      }));
      return true;
    },
    handleBackNavigation() {
      // 1. Leave video fullscreen before dismissing its viewer or navigating the underlying conversation.
      if (typeof document !== "undefined") {
        if (
          fullscreenElement(document)?.matches(".preview-video-shell, iframe.genui-frame, iframe.genui-modal-frame")
        ) {
          void exitFullscreen(document).catch(() => o.overlays.toast(o.t("fullscreen.failed"), { kind: "err" }));
          return true;
        }
        if (
          document.querySelector(
            ".preview-video-shell[popover], .img-lightbox, .att-preview-backdrop, [data-media-preview-modal=true], .genui-modal",
          )
        ) {
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          return true;
        }
      }
      // 2. Topmost OverlayProvider popover / dialog / confirm
      if (o.overlays.hasOverlay()) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        return true;
      }
      const s = get();
      // 3. Command palette / shortcut cheatsheet
      if (s.cheatsheet) {
        s.set(() => ({ cheatsheet: false }));
        return true;
      }
      if (s.palette) {
        s.set(() => ({ palette: null, palettePaneId: null }));
        return true;
      }
      // 4. Onboarding overlay
      if (s.onboarding) {
        api.closeOnboarding(true);
        return true;
      }
      // 5. Settings overlay (allow push subpage -> root before closing Settings)
      if (s.settings !== null) {
        if (typeof window !== "undefined") {
          const ev = new CustomEvent("ramulus:settings-back", { cancelable: true });
          window.dispatchEvent(ev);
          if (ev.defaultPrevented) return true;
        }
        s.set(() => ({ settings: null }));
        return true;
      }
      // 6. Temporary side sheets / mobile inspector sheet
      if (s.rightSheet || s.sheet) {
        s.set(() => ({ rightSheet: false, sheet: false, browsing: null }));
        return true;
      }
      // 6.5. Manual Computer Cinema Immersion -> exit immersion before popping session
      if (s.dest === "computer" && s.computerPrefs.immersive) {
        s.set((st) => ({ computerPrefs: { ...st.computerPrefs, immersive: false } }));
        return true;
      }
      // 7. Mobile Detail -> Hub / internal destination pop
      if (currentFormTier(undefined, api) === "mobile" && api.goBackMobile()) {
        return true;
      }
      // 8. Navigation history back
      if (s.nav.i > 0) {
        api.navigateHistory(-1);
        return true;
      }
      return false;
    },
  };
  api.actions = o.actions(api);
  return api;

  function isEmptyDraftTab(state: UiState, key: string | undefined): boolean {
    if (!key || !key.startsWith(DRAFT_PREFIX)) return false;
    if ((state.drafts[key] ?? "").trim().length > 0) return false;
    if ((state.draftMaterials[key]?.length ?? 0) > 0) return false;
    if (state.submissions[key]) return false;
    return true;
  }

  function isPrimaryTab(state: UiState, key: string | undefined): boolean {
    if (!key) return false;
    if (key.startsWith("agent:") || key.startsWith("companion-talk:")) return true;
    return key.startsWith(DRAFT_PREFIX) && !isEmptyDraftTab(state, key);
  }

  function openBeside(
    g: Group,
    key: string,
    opt: { paneId?: string; force?: boolean },
    state: UiState,
    sameMountedStage: boolean,
  ): Group {
    const force = Boolean(opt.force);
    const hasExplicitSource = Boolean(opt.paneId);
    const src = (opt.paneId ? findPane(g, opt.paneId) : undefined) ?? focusedPane(g);
    const cssZoom = getActiveCssZoom();
    // Mobile stays single-pane; tabs remain accessible via the Mobile Open-Tabs sheet.
    if (currentFormTier(cssZoom, api) === "mobile") return openTab({ ...g, focus: src.id }, key);

    const all = panes(g.root);
    const srcActive = src.tabs[src.act];

    if (srcActive === key) return selectTab(g, src.id, key);
    const existing = all.find((p) => p.id !== src.id && p.tabs.includes(key));
    if (existing) {
      // A file left behind the conversation belongs in the auto-created reading pane.
      if (
        !force &&
        !existing.keepEmpty &&
        src.auxiliary &&
        !isPrimaryTab(state, srcActive) &&
        isPrimaryTab(state, existing.tabs[existing.act]) &&
        !isPrimaryTab(state, key)
      ) {
        return moveTab(g, key, existing.id, src.id);
      }
      return selectTab(g, existing.id, key);
    }
    if (!force) {
      // Successive file opens are browsing, not an implicit comparison.
      if (
        !isPrimaryTab(state, srcActive) &&
        (all.length === 1 || src.auxiliary) &&
        /^(file|diff|wtdiff|browser|term):/.test(srcActive ?? "") &&
        /^(file|diff|wtdiff|browser|term):/.test(key)
      )
        return openTabInPane(g, src, key);

      // An empty pane or untouched blank New-Agent draft opens in place rather than splitting an empty screen.
      if (src.tabs.length === 0 || isEmptyDraftTab(state, srcActive)) {
        return openTab({ ...g, focus: src.id }, key);
      }

      // External triggers (Files/Changes/Structure/Palette/Toolbar/Cross-destination) reuse the focused
      // auxiliary pane when a split already exists so browsing multiple files never covers a companion Agent.
      if (!hasExplicitSource && all.length >= 2 && !isPrimaryTab(state, srcActive)) {
        return openTab({ ...g, focus: src.id }, key);
      }
    }

    const stage =
      sameMountedStage && typeof document !== "undefined"
        ? (document.querySelector<HTMLElement>('.stage > [data-stage-active="true"]') ??
          document.querySelector<HTMLElement>(".stage"))
        : null;
    const domRect = (id: string): RectBox | undefined => {
      const r = stage?.querySelector(`.pane[data-pane="${CSS.escape(id)}"]`)?.getBoundingClientRect();
      if (!r || (r.width <= 0 && r.height <= 0)) return undefined;
      return {
        left: r.left / cssZoom,
        top: r.top / cssZoom,
        right: r.right / cssZoom,
        bottom: r.bottom / cssZoom,
        width: r.width / cssZoom,
        height: r.height / cssZoom,
      };
    };
    const domSource = domRect(src.id);
    const hasMeasuredStage = Boolean(stage && domSource && stage.clientWidth > 0 && stage.clientHeight > 0);

    let stageW: number;
    let stageH: number;
    let rectOf: (id: string) => RectBox | undefined;
    if (hasMeasuredStage && stage) {
      stageW = stage.clientWidth;
      stageH = stage.clientHeight;
      rectOf = domRect;
    } else {
      const vp = getViewport();
      const effW = vp.w / cssZoom;
      const effH = vp.h / cssZoom;
      const railVisible = state.prefs.rail.visible;
      const seats = computeSeats(effW, effH, {
        sbw: state.sbw,
        rbw: state.rbw,
        left: state.left,
        right: state.right,
        dockPriority: state.dockPriority,
        railVisible,
      });
      stageW = Math.max(0, effW - (railVisible ? RAIL : 0) - seats.leftW - seats.rightW);
      stageH = Math.max(0, effH - 44);
      const estimated = new Map<string, RectBox>();
      layoutPaneRects(g.root, 0, 0, stageW, stageH, estimated);
      rectOf = (id) => estimated.get(id);
    }

    const source = rectOf(src.id);
    if (!source || (source.width <= 0 && source.height <= 0)) return openTab({ ...g, focus: src.id }, key);

    // Match the Stage projection so short windows never split into unusable rows.
    const stacked = stageW < PANE_PAIR_WIDTH && stageH >= STACK_HEIGHT;
    if (!force && /^companion-(studio|settings):/.test(key) && all.length === 1 && stageW < 880)
      return openTabInPane(g, src, key);
    const isAuxiliaryPane = (pane: PaneNode): boolean => {
      const active = pane.tabs[pane.act];
      return pane.tabs.length === 0 || !isPrimaryTab(state, active);
    };
    const neighbors = adjacentPanes(g.root, src.id) ?? [];
    const sideNeighbors = neighbors.filter((pane) => {
      const other = rectOf(pane.id);
      return Boolean(other && (other.right <= source.left + 2 || other.left >= source.right - 2));
    });
    const auxSide = sideNeighbors.find(isAuxiliaryPane);
    const auxNeighbor = neighbors.find(isAuxiliaryPane);
    const side = auxSide ?? sideNeighbors[0];
    const split = (direction: Side) => splitWith(g, key, direction, src.id, newId, { fromId: src.id, auxiliary: true });
    const place = (p: PaneNode) => (src.tabs.includes(key) ? moveTab(g, key, src.id, p.id) : openTabInPane(g, p, key));

    // An auto-created neighbor may itself contain a borrowed conversation. Prefer
    // another tab there over splitting the originating chat out of sight.
    const autoNeighbor = neighbors.find((p) => p.auxiliary && !p.keepEmpty);
    if (autoNeighbor && !src.auxiliary && isPrimaryTab(state, srcActive))
      return place(auxSide ?? auxNeighbor ?? autoNeighbor);
    if (src.auxiliary && all.length >= 3 && autoNeighbor) return place(autoNeighbor);

    // For external triggers (`!hasExplicitSource`, `!force`) in an existing multi-pane layout where
    // every neighbor also holds a primary conversation/draft, keep the user's focused pane rather
    // than overwriting a different primary pane.
    if (!force && !hasExplicitSource && all.length >= 2) {
      if (auxSide) return place(auxSide);
      if (auxNeighbor) return place(auxNeighbor);
      return openTab({ ...g, focus: src.id }, key);
    }

    const reusable = auxSide ?? auxNeighbor;
    if (reusable) return place(reusable);
    // When inspecting a borrowed conversation, keep the partner visible. Narrow
    // stages can fold the related items into one tab strip without losing their layout.
    const companionNearby = neighbors.some((p) => p.tabs[p.act]?.startsWith("companion-talk:"));
    if (companionNearby && src.auxiliary && isPrimaryTab(state, srcActive)) {
      if (force || source.width >= PANE_PAIR_WIDTH) return split("right");
      return openTabInPane(g, src, key);
    }
    if (!stacked && source.width >= PANE_PAIR_WIDTH) return split("right");
    const adjacent = side ?? neighbors[0];
    if (adjacent && force && isPrimaryTab(state, adjacent.tabs[adjacent.act])) return split("right");
    if (adjacent) return place(adjacent);
    if (stacked || force) return split("right");
    if (source.height >= STACK_HEIGHT) return split("down");
    return openTab({ ...g, focus: src.id }, key);
  }
}

type RectBox = { left: number; top: number; right: number; bottom: number; width: number; height: number };

function layoutPaneRects(
  node: LayoutNode,
  x: number,
  y: number,
  w: number,
  h: number,
  out: Map<string, RectBox>,
): void {
  if (node.kind === "pane") {
    out.set(node.id, { left: x, top: y, right: x + w, bottom: y + h, width: w, height: h });
    return;
  }
  if (node.dir === "row") {
    const aw = w * node.ratio;
    layoutPaneRects(node.a, x, y, aw, h, out);
    layoutPaneRects(node.b, x + aw, y, w - aw, h, out);
  } else {
    const ah = h * node.ratio;
    layoutPaneRects(node.a, x, y, w, ah, out);
    layoutPaneRects(node.b, x, y + ah, w, h - ah, out);
  }
}

/** Destination that owns a tab key, by prefix. */
function destOfKey(key: string): DestId {
  const t = key.slice(0, key.indexOf(":"));
  if (t === "file") {
    const rest = key.slice(5);
    const colon = rest.indexOf(":");
    const ws = colon < 0 ? rest : rest.slice(0, colon);
    return isCompanionFsWorkspaceId(ws) ? "companion" : "workbench";
  }
  if (t.startsWith("companion-")) return "companion";
  if (
    [
      "agent",
      "new",
      "diff",
      "wtdiff",
      "term",
      "browser",
      "computer",
      "devices",
      "graph",
      "context",
      "goal",
      "project",
    ].includes(t)
  ) {
    return "workbench";
  }
  if (t === "history") return "history";
  if (t === "plans" || t === "schedule" || t === "run") return "plans";
  if (t === "spec") return "spec";
  return "workbench";
}

export const keyType = (k: string) => k.slice(0, Math.max(0, k.indexOf(":")));
export const keyArg = (k: string) => k.slice(k.indexOf(":") + 1);
