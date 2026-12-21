// Pure O(1) in-RAM Workspace environment snapshot for L0 Environment Guidance injection.
// Never spawns subprocesses, never touches disk, and never makes network calls.
import type {
  BrowserSession,
  ComputerSession,
  ComputerSettings,
  PeerHostSummary,
  Project,
  RamulusEnvContext,
  Schedule,
  Spec,
  TerminalInfo,
  Workspace,
} from "@ramulus/core";

export interface EnvContextStore {
  project?(id: string): Project | null;
  workspaces?(): Workspace[];
  specs?(): Spec[];
  schedules?(): Schedule[];
  peerHosts?(): PeerHostSummary[];
  browserSessions?(): BrowserSession[];
  computerSessions?(): ComputerSession[];
  computerSettings?(): ComputerSettings;
  workspaceEnvAssetCounts?(
    workspaceId: string,
    repoKey: string | null,
  ): {
    activeSpecCount: number;
    peerHostCount: number;
  };
}

export interface CollectWorkspaceEnvContextOptions {
  schedules?: readonly Schedule[] | undefined;
  terminals?: readonly TerminalInfo[] | undefined;
  browserReady?: boolean | undefined;
  computerReady?: boolean | undefined;
  computerLiveReady?: boolean | undefined;
  boundBrowserSessionId?: string | null | undefined;
  boundComputerSessionId?: string | null | undefined;
}

export function computeWorktreeDepth(
  workspace: Workspace,
  allWorkspaces: readonly Workspace[],
): { depth: number; originWorkspaceName: string | null } {
  if (!workspace.worktree) return { depth: 0, originWorkspaceName: null };
  const byId = new Map(allWorkspaces.map((w) => [w.id, w]));
  const origin = workspace.originWorkspaceId ? (byId.get(workspace.originWorkspaceId) ?? null) : null;
  let depth = 1;
  let cur = origin;
  const seen = new Set<string>([workspace.id]);
  while (cur && cur.worktree && !seen.has(cur.id)) {
    seen.add(cur.id);
    depth += 1;
    cur = cur.originWorkspaceId ? (byId.get(cur.originWorkspaceId) ?? null) : null;
  }
  return { depth, originWorkspaceName: origin?.name ?? null };
}

export function collectWorkspaceEnvContext(
  repo: EnvContextStore,
  hostName: string | null | undefined,
  workspace: Workspace,
  options?: CollectWorkspaceEnvContextOptions,
): RamulusEnvContext {
  const allWorkspaces = repo.workspaces?.() ?? [];
  const gitCommonDir = workspace.git?.gitCommonDir ?? null;
  const repoKey = workspace.git?.repoKey ?? null;
  const project = repo.project?.(workspace.projectId) ?? null;

  const projectWorkspaceCount = allWorkspaces.filter((w) => !w.archived && w.projectId === workspace.projectId).length;
  const siblingWorktreeCount = gitCommonDir
    ? allWorkspaces.filter((w) => w.id !== workspace.id && !w.archived && w.git?.gitCommonDir === gitCommonDir).length
    : 0;
  const { depth: worktreeDepth, originWorkspaceName } = computeWorktreeDepth(workspace, allWorkspaces);

  const schedules = options?.schedules ?? repo.schedules?.() ?? [];
  const planCount = schedules.filter((s) => s.workspaceId === workspace.id && s.enabled && s.deletedAt == null).length;

  let activeSpecCount: number;
  let peerHostCount: number;

  if (repo.workspaceEnvAssetCounts) {
    const counts = repo.workspaceEnvAssetCounts(workspace.id, repoKey);
    activeSpecCount = counts.activeSpecCount;
    peerHostCount = counts.peerHostCount;
  } else {
    activeSpecCount = (repo.specs?.() ?? []).filter(
      (s) => s.status === "active" && (s.workspaceId === workspace.id || (!!repoKey && s.repoKey === repoKey)),
    ).length;
    peerHostCount = (repo.peerHosts?.() ?? []).filter((p) => p.enabled).length;
  }

  const familyWsIds = new Set<string>([workspace.id]);
  if (gitCommonDir) {
    for (const w of allWorkspaces) {
      if (!w.archived && w.git?.gitCommonDir === gitCommonDir) familyWsIds.add(w.id);
    }
  }
  const activeTerminalCount = (options?.terminals ?? []).filter(
    (t) => t.running && t.workspaceId === workspace.id,
  ).length;
  const allBrowsers = repo.browserSessions?.() ?? [];
  const activeBrowserCount = allBrowsers.filter(
    (b) => (b.workspaceId === null || familyWsIds.has(b.workspaceId)) && b.state !== "hibernated",
  ).length;
  const allComputers = repo.computerSessions?.() ?? [];
  const activeComputerCount = allComputers.filter(
    (c) => (c.workspaceId === null || familyWsIds.has(c.workspaceId)) && c.state !== "closed" && c.state !== "stopped",
  ).length;
  const boundBrowser = options?.boundBrowserSessionId
    ? (allBrowsers.find((b) => b.id === options.boundBrowserSessionId) ?? null)
    : null;
  const boundComputer = options?.boundComputerSessionId
    ? (allComputers.find(
        (c) => c.id === options.boundComputerSessionId && c.state !== "closed" && c.state !== "stopped",
      ) ?? null)
    : null;

  const resolvedComputerLiveReady =
    options?.computerLiveReady !== undefined
      ? options.computerLiveReady
      : options?.computerReady !== undefined && typeof repo.computerSettings === "function"
        ? Boolean(options.computerReady && repo.computerSettings().live.enabled)
        : undefined;

  return {
    hostName: hostName?.trim() || null,
    projectName: project && !project.personal ? project.name : null,
    projectWorkspaceCount,
    workspaceName: workspace.name,
    isGit: Boolean(workspace.git),
    gitBranch: workspace.branch ?? null,
    isWorktree: Boolean(workspace.worktree),
    worktreeDepth,
    originWorkspaceName,
    baseRef: workspace.baseRef ?? null,
    siblingWorktreeCount,
    activeSpecCount,
    planCount,
    peerHostCount,
    activeTerminalCount,
    activeBrowserCount,
    activeComputerCount,
    ...(options?.browserReady !== undefined ? { browserReady: options.browserReady } : {}),
    ...(options?.computerReady !== undefined ? { computerReady: options.computerReady } : {}),
    ...(resolvedComputerLiveReady !== undefined ? { computerLiveReady: resolvedComputerLiveReady } : {}),
    ...(boundBrowser
      ? {
          boundBrowserSession: {
            id: boundBrowser.id,
            url: boundBrowser.url,
            ...(boundBrowser.title ? { title: boundBrowser.title } : {}),
            backend: boundBrowser.backend,
          },
        }
      : {}),
    ...(boundComputer
      ? {
          boundComputerSession: {
            id: boundComputer.id,
            targetLabel: boundComputer.target.label,
            targetKind: boundComputer.target.kind,
            displayId: boundComputer.target.displayId,
            ...(boundComputer.mode ? { mode: boundComputer.mode } : {}),
          },
        }
      : {}),
  };
}
