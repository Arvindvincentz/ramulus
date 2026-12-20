// Shared Repo-Family Worktree telemetry, fast auto-discovery hook & 3-minute TTL coalesced PR status hooks.
import {
  DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
  type GitBranchListResult,
  type GitPrStatusResult,
  type ProjectWorktreeDiscovery,
  type Workspace,
  type WorktreeDiscoverySnapshot,
  type WorktreeEntry,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";

const PR_STATUS_TTL_MS = 180_000;
const WORKTREE_DISCOVERY_STALE_MS = 60_000;
const WORKTREE_DISCOVERY_TAGS = ["worktreeDiscovery"] as const;
const EMPTY_PROJECT_DISCOVERY_MAP: ReadonlyMap<string, ProjectWorktreeDiscovery> = new Map();

/**
 * Shared coalesced Worktree auto-discovery snapshot across Sidebar, ProjectDetail and Right inspector.
 * Uses a single resource key (`worktreeDiscovery:all`), ETag 304 on the Host, and SSE invalidation.
 * Never triggers `workspaceWorktrees` or any `git status` subprocesses.
 */
export function useWorktreeDiscovery(enabled = true) {
  const host = useHostStore();
  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const connection = useHostTree((s) => s.connection);
  const hostSources = useHostTree((s) => s.hostSources);
  const worktreeDiscovery = host.client.worktreeDiscovery;

  const hasLiveHost = useMemo(() => {
    if (hostSources && hostSources.length > 0) {
      return hostSources.some((src) => src.enabled && src.connection === "live");
    }
    return connection === "live";
  }, [connection, hostSources]);

  const hasGitProject = useMemo(() => {
    if (!workspaces.length) return false;
    const personalIds = new Set<string>();
    for (const p of projects) {
      if (p.personal) personalIds.add(p.id);
    }
    return workspaces.some(
      (w) =>
        !w.archived &&
        !w.unavailable &&
        !personalIds.has(w.projectId) &&
        Boolean(w.git?.repoKey || w.git?.gitCommonDir || w.branch !== null),
    );
  }, [projects, workspaces]);

  const canRead = Boolean(enabled && hasGitProject && worktreeDiscovery);
  const resource = useHostResource<WorktreeDiscoverySnapshot>(
    host,
    canRead ? "worktreeDiscovery:all" : null,
    (signal) => {
      if (!worktreeDiscovery) {
        return Promise.resolve({
          settings: DEFAULT_HOST_WORKTREE_DISCOVERY_SETTINGS,
          projects: [],
          scannedAt: Date.now(),
          scanDurationMs: 0,
        });
      }
      return worktreeDiscovery({ signal });
    },
    { staleTimeMs: WORKTREE_DISCOVERY_STALE_MS, tags: WORKTREE_DISCOVERY_TAGS, enabled: canRead && hasLiveHost },
  );

  const byProject = useMemo<ReadonlyMap<string, ProjectWorktreeDiscovery>>(() => {
    const list = resource.data?.projects;
    if (!list || list.length === 0) return EMPTY_PROJECT_DISCOVERY_MAP;
    const map = new Map<string, ProjectWorktreeDiscovery>();
    for (const item of list) map.set(item.projectId, item);
    return map;
  }, [resource.data]);

  const totalCandidates = useMemo(() => {
    let total = 0;
    for (const item of byProject.values()) {
      total += item.candidates.length;
    }
    return total;
  }, [byProject]);

  const forceRefresh = useCallback(
    async (projectId?: string): Promise<WorktreeDiscoverySnapshot | null> => {
      if (!worktreeDiscovery) return null;
      const fresh = await worktreeDiscovery({ ...(projectId ? { projectId } : {}), refresh: true });
      if (!projectId) {
        host.resources?.prime("worktreeDiscovery:all", fresh, {
          staleTimeMs: WORKTREE_DISCOVERY_STALE_MS,
          tags: WORKTREE_DISCOVERY_TAGS,
        });
      } else {
        const prev = host.resources?.peek<WorktreeDiscoverySnapshot>("worktreeDiscovery:all")?.data;
        if (prev) {
          const updatedByProject = new Map(fresh.projects.map((p) => [p.projectId, p]));
          const mergedProjects = prev.projects.map((p) => updatedByProject.get(p.projectId) ?? p);
          for (const p of fresh.projects) {
            if (!mergedProjects.some((existing) => existing.projectId === p.projectId)) mergedProjects.push(p);
          }
          host.resources?.prime(
            "worktreeDiscovery:all",
            { ...prev, settings: fresh.settings, scannedAt: fresh.scannedAt, projects: mergedProjects },
            { staleTimeMs: WORKTREE_DISCOVERY_STALE_MS, tags: WORKTREE_DISCOVERY_TAGS },
          );
        } else {
          await resource.refresh(true);
        }
      }
      return fresh;
    },
    [host.resources, resource.refresh, worktreeDiscovery],
  );

  return {
    data: resource.data,
    settings: resource.data?.settings ?? null,
    byProject,
    totalCandidates,
    loading: resource.loading,
    refreshing: resource.refreshing,
    error: resource.error,
    refresh: resource.refresh,
    forceRefresh,
    live: hasLiveHost,
  };
}

/** Per-Project slice over the single shared `useWorktreeDiscovery` resource. */
export function useProjectWorktreeDiscovery(projectId: string | null | undefined, enabled = true) {
  const all = useWorktreeDiscovery(enabled && Boolean(projectId));
  const discovery = projectId ? (all.byProject.get(projectId) ?? null) : null;
  const forceScan = useCallback(async (): Promise<ProjectWorktreeDiscovery | null> => {
    if (!projectId) return null;
    const snap = await all.forceRefresh(projectId);
    return snap?.projects.find((item) => item.projectId === projectId) ?? null;
  }, [all.forceRefresh, projectId]);

  return {
    discovery,
    settings: all.settings,
    loading: all.loading,
    refreshing: all.refreshing,
    error: all.error,
    refresh: all.refresh,
    forceScan,
    live: all.live,
  };
}

/** Shared deduplicated Worktree Family inventory (real ahead/behind, dirty count, upstream, cached PR). */
export function useWorktreeFamilyTelemetry(ws: Workspace | null | undefined, enabled = true) {
  const host = useHostStore();
  const wsId = ws?.id ?? null;
  const repoKey = ws?.git?.repoKey ?? null;
  const connection = useHostTree((s) => (wsId ? (host.connectionForWorkspace?.(wsId) ?? s.connection) : s.connection));
  const live = connection === "live";
  const workspaceWorktrees = host.client.workspaceWorktrees;
  const canRead = Boolean(enabled && wsId && repoKey && !ws?.unavailable && workspaceWorktrees);
  const resourceKey = canRead ? `wt-family:${ws?.hostId ?? "local"}:${repoKey}` : null;
  const tags = useMemo(() => (repoKey ? ["worktrees", `worktrees:${repoKey}`] : ["worktrees"]), [repoKey]);

  const resource = useHostResource<WorktreeEntry[]>(
    host,
    resourceKey,
    (signal) => {
      if (!wsId || !workspaceWorktrees) return Promise.resolve([]);
      return workspaceWorktrees(wsId, signal);
    },
    { staleTimeMs: 30_000, tags, enabled: canRead && live },
  );

  const entry = useMemo(() => {
    if (!wsId || !resource.data) return null;
    return resource.data.find((item) => item.workspaceId === wsId || item.path === ws?.path) ?? null;
  }, [resource.data, ws?.path, wsId]);

  const unmanaged = useMemo(
    () => (resource.data ?? []).filter((item) => !item.registered && !item.prunable),
    [resource.data],
  );

  return {
    entries: resource.data ?? null,
    entry,
    unmanaged,
    loading: resource.loading,
    refreshing: resource.refreshing,
    error: resource.error,
    refresh: resource.refresh,
    live,
  };
}

/** Local & remote Git branches + exact default worktree directory preview for a Git Workspace. */
export function useWorkspaceGitBranches(ws: Workspace | null | undefined, enabled = true) {
  const host = useHostStore();
  const wsId = ws?.id ?? null;
  const gitBranches = host.client.gitBranches;
  const canRead = Boolean(enabled && wsId && ws?.git && !ws?.unavailable && gitBranches);
  const connection = useHostTree((s) => (wsId ? (host.connectionForWorkspace?.(wsId) ?? s.connection) : s.connection));
  const live = connection === "live";
  const tags = useMemo(() => (wsId ? ["changes", "worktrees", `changes:${wsId}`] : ["worktrees"]), [wsId]);

  return useHostResource<GitBranchListResult>(
    host,
    canRead ? `git-branches:${wsId}` : null,
    (signal) => {
      if (!wsId || !gitBranches) return Promise.reject(new Error("Git branches unavailable"));
      return gitBranches(wsId, signal);
    },
    { staleTimeMs: 15_000, tags, enabled: canRead && live },
  );
}

/**
 * Select the repository's default branch as the base for a new worktree.
 * Prefer the origin-tracking ref when it is available, then the local default
 * branch. The current checkout is only a fallback for repositories whose
 * branch metadata has not loaded or has no default.
 */
export function defaultWorktreeBaseRef(
  data: Pick<GitBranchListResult, "defaultBranch" | "local" | "remote"> | null | undefined,
  current: string | null | undefined,
): string {
  const defaultBranch = data?.defaultBranch?.trim();
  if (defaultBranch) {
    const normalizedDefault = defaultBranch.replace(/^origin\//, "");
    const originRef = data?.remote.find((branch) => branch.name === `origin/${normalizedDefault}`)?.name;
    if (originRef) return originRef;
    if (data?.local.some((branch) => branch.name === normalizedDefault)) return normalizedDefault;
    const remoteRef = data?.remote.find((branch) => branch.name === defaultBranch)?.name;
    if (remoteRef) return remoteRef;
    return normalizedDefault;
  }
  return current?.trim() || "HEAD";
}

/**
 * Low-frequency PR status hook (Owner Locked Decision 5):
 * - Fetches immediately on open/mount, post-push, post-PR create, or manual refresh;
 * - While window is focused & Host is live, runs a coalesced 3-minute TTL refresh (Host batches per repo).
 */
export function useWorktreePrStatus(
  ws: Workspace | null | undefined,
  options?: { enabled?: boolean; backgroundPoll?: boolean },
) {
  const host = useHostStore();
  const wsId = ws?.id ?? null;
  const enabled = options?.enabled !== false;
  const backgroundPoll = options?.backgroundPoll !== false;
  const connection = useHostTree((s) => (wsId ? (host.connectionForWorkspace?.(wsId) ?? s.connection) : s.connection));
  const live = connection === "live";
  const gitPrStatus = host.client.gitPrStatus;
  const canRead = Boolean(enabled && wsId && ws?.git && !ws?.unavailable && gitPrStatus);
  const tags = useMemo(() => (wsId ? ["worktrees", `pr:${wsId}`] : ["worktrees"]), [wsId]);

  const resource = useHostResource<GitPrStatusResult>(
    host,
    canRead ? `git-pr:${wsId}` : null,
    (signal) => {
      if (!wsId || !gitPrStatus) return Promise.reject(new Error("Git PR status unavailable"));
      return gitPrStatus(wsId, { signal });
    },
    { staleTimeMs: PR_STATUS_TTL_MS, tags, enabled: canRead && live },
  );

  // Coalesced 3-minute low-frequency background refresh while document is visible & focused and Host is live.
  useEffect(() => {
    if (!canRead || !live || !backgroundPoll || typeof window === "undefined") return;
    const tick = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) {
        void resource.refresh(false);
      }
    };
    const timer = window.setInterval(tick, PR_STATUS_TTL_MS);
    return () => window.clearInterval(timer);
  }, [backgroundPoll, canRead, live, resource.refresh]);

  const forceRefresh = async () => {
    if (!wsId || !host.client.gitPrStatus) return null;
    const fresh = await host.client.gitPrStatus(wsId, { refresh: true });
    host.resources?.prime(`git-pr:${wsId}`, fresh, { staleTimeMs: PR_STATUS_TTL_MS, tags });
    return fresh;
  };

  return {
    data: resource.data,
    loading: resource.loading,
    refreshing: resource.refreshing,
    error: resource.error,
    refresh: resource.refresh,
    forceRefresh,
    live,
  };
}
