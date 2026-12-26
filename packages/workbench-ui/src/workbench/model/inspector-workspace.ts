// Lightweight active-workspace selector for the Workbench Inspector, split out of the 120 KB
// `Right.tsx` bundle so Desktop/Web cold boot stays free of inspector UI until opened.
import type { Project, Workspace } from "@ramulus/core";
import { useMemo } from "react";
import { useHostTree } from "../../host.tsx";
import { MOBILE_CREATE_TARGET } from "../../shell/mobile-shell-meta.ts";
import { useUi } from "../../state/ui-store.ts";
import { keyArg, keyType, wsAndRest } from "../keys.ts";
import { sidebarAgentWorktrees } from "./agent-ownership.ts";

export function resolveDefaultCreateWorkspace(
  workspaces: readonly Workspace[],
  projects: readonly Project[],
  preferredWsId: string | null,
): Workspace | undefined {
  const active = workspaces.filter((w) => !w.archived && w.role !== "companion");
  if (!active.length) return undefined;
  if (preferredWsId) {
    const exact = active.find((w) => w.id === preferredWsId);
    if (exact) return exact;
  }
  const usable = active.filter((w) => !w.unavailable);
  const personal = new Set(projects.filter((p) => p.personal).map((p) => p.id));
  const work = usable.filter((w) => !personal.has(w.projectId));
  return work.find((w) => w.primary) ?? work[0] ?? usable[0] ?? active[0];
}

const EMPTY_WORKSPACES: Workspace[] = [];
const EMPTY_PROJECTS: Project[] = [];

function useActiveWorkspaceId(activeKey: string | null, enabled = true): string | null {
  const uiWs = useUi((s) => (enabled ? s.ws : null));
  const uiFocusedWs = useUi((s) => {
    if (!enabled || !activeKey) return null;
    if (activeKey === MOBILE_CREATE_TARGET) return s.comp[activeKey]?.workspaceId ?? s.ws;
    const type = keyType(activeKey);
    if (type === "new") return s.comp[activeKey]?.workspaceId ?? wsAndRest(activeKey).ws;
    if (type === "term") return s.terms[keyArg(activeKey)]?.workspaceId ?? null;
    return null;
  });
  const hostFocusedWs = useHostTree((s) => {
    if (!enabled || !activeKey) return null;
    const type = keyType(activeKey);
    const arg = keyArg(activeKey);
    if (type === "agent" || type === "context" || type === "goal") {
      const home = s.agents.find((a) => a.id === arg)?.workspaceId;
      if (!home || type !== "agent") return home ?? null;
      // Match the conversation's placement in the tree. Keep the runtime,
      // composer and explicitly opened file tabs in their own workspaces.
      const linked = sidebarAgentWorktrees(s.agents, s.workspaces).get(arg);
      if (!linked) return home;
      const source = s.workspaces.find((w) => w.id === home);
      const target = s.workspaces.find((w) => w.id === linked);
      return source?.git?.repoKey && target?.hostId === source.hostId && target?.git?.repoKey === source.git.repoKey
        ? linked
        : home;
    }
    if (type === "graph") {
      const asgn = s.assignments?.find((a) => a.coordinationId === arg);
      return asgn?.rootAgent.workspaceId ?? asgn?.targetWorkspaceId ?? null;
    }
    if (type === "file" || type === "diff") return wsAndRest(activeKey).ws;
    if (type === "wtdiff") {
      const pair = keyArg(activeKey).split(":")[0] ?? "";
      const parts = pair.split("|");
      return parts[1] || parts[0] || null;
    }
    if (type === "browser")
      return s.browserSessions?.find((b) => b.id === arg)?.workspaceId ?? (wsAndRest(activeKey).ws || null);
    if (type === "computer") return s.computerSessions?.find((sess) => sess.id === arg)?.workspaceId ?? null;
    if (type === "term") return s.terminals?.find((term) => term.id === arg)?.workspaceId ?? null;
    return null;
  });
  const workspaces = useHostTree((s) => (enabled ? s.workspaces : EMPTY_WORKSPACES));
  const projects = useHostTree((s) => (enabled ? s.projects : EMPTY_PROJECTS));
  const focusedWs = uiFocusedWs ?? hostFocusedWs;
  return useMemo(() => {
    if (!enabled) return null;
    if (activeKey === MOBILE_CREATE_TARGET)
      return resolveDefaultCreateWorkspace(workspaces, projects, focusedWs)?.id ?? null;
    if (focusedWs && workspaces.some((w) => w.id === focusedWs && !w.archived)) return focusedWs;
    if (uiWs && workspaces.some((w) => w.id === uiWs && !w.archived)) return uiWs;
    const usable = workspaces.filter((w) => !w.archived && !w.unavailable);
    const personal = new Set(projects.filter((p) => p.personal).map((p) => p.id));
    const work = usable.filter((w) => !personal.has(w.projectId));
    return work.find((w) => w.primary)?.id ?? work[0]?.id ?? usable[0]?.id ?? workspaces[0]?.id ?? null;
  }, [enabled, activeKey, focusedWs, uiWs, workspaces, projects]);
}

export function useWorkbenchInspectorWorkspace(activeKey: string | null, enabled = true) {
  const activeWsId = useActiveWorkspaceId(activeKey, enabled);
  const workspaces = useHostTree((s) => (enabled ? s.workspaces : EMPTY_WORKSPACES));
  const browsedWsId = useUi((s) => {
    const preview = s.inspectedWorktree;
    return enabled && preview?.tabKey === activeKey && preview.source === activeWsId ? preview.target : null;
  });

  const activeWs = enabled ? workspaces.find((w) => w.id === activeWsId) : undefined;
  // Only accept a sibling override in the active workspace's repository family.
  const effectiveBrowsedWs = useMemo(() => {
    if (!enabled || !browsedWsId || browsedWsId === activeWsId) return null;
    const candidate = workspaces.find((w) => w.id === browsedWsId && !w.archived);
    if (!candidate) return null;
    if (
      activeWs?.git?.repoKey &&
      candidate.hostId === activeWs.hostId &&
      candidate.git?.repoKey === activeWs.git.repoKey
    ) {
      return candidate;
    }
    return null;
  }, [activeWs?.git?.repoKey, activeWs?.hostId, activeWsId, browsedWsId, enabled, workspaces]);

  return { activeWsId, workspaces, ws: effectiveBrowsedWs ?? activeWs, isBrowsingSibling: Boolean(effectiveBrowsedWs) };
}
