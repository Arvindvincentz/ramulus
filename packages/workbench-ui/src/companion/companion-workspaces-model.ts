// Pure view-model helpers for Companion's right-sidebar Workspaces / Projects territory tab:
// resolves effective Companion workspace access (explicit workspace grant > project grant > host default),
// groups Projects & Worktree families cleanly by authorization tier, and aggregates live Agent/change signals.
import type {
  Agent,
  CompanionDefaultWorkspacePolicy,
  CompanionWorkspaceAccess,
  CompanionWorkspaceGrant,
  HostCompanionDefaults,
  Project,
  Workspace,
  WorkspaceChanges,
} from "@ramulus/core";
import {
  agentStatusFilter,
  indexAgents,
  orderWorkspacesAsFamilies,
  sortProjects,
  workspaceSignals,
  workspacesOf,
} from "../model/tree.ts";
import { sidebarAgentWorktrees } from "../workbench/model/agent-ownership.ts";

export type EffectiveCompanionWorkspaceAccess = CompanionWorkspaceAccess | "none";

export interface ResolvedCompanionWorkspaceAccess {
  effective: EffectiveCompanionWorkspaceAccess;
  /** Explicit workspace-level override when set (null means inheriting project grant or Host default). */
  workspaceGrant: CompanionWorkspaceAccess | null;
  /** Explicit project-level override when set. */
  projectGrant: CompanionWorkspaceAccess | null;
  source: "workspace_grant" | "project_grant" | "default";
}

export interface CompanionWorkspaceEntry {
  ws: Workspace;
  project: Project;
  isFamilyChild: boolean;
  depth: number;
  parentBranch: string | null;
  access: ResolvedCompanionWorkspaceAccess;
  agentCount: number;
  runningCount: number;
  attentionCount: number;
  changedFilesCount: number;
}

export interface CompanionProjectBucket {
  project: Project;
  workspaces: CompanionWorkspaceEntry[];
}

export interface CompanionAccessGroup {
  tier: EffectiveCompanionWorkspaceAccess;
  projects: CompanionProjectBucket[];
  workspaceCount: number;
  attentionCount: number;
  runningCount: number;
}

export interface CompanionAttentionAgentItem {
  agent: Agent;
  workspace: Workspace;
  project: Project;
  access: ResolvedCompanionWorkspaceAccess;
}

export interface CompanionWorkspacesModel {
  defaultPolicy: CompanionDefaultWorkspacePolicy;
  totalWorkspaces: number;
  authorizedCount: number;
  groups: CompanionAccessGroup[];
  attentionAgents: CompanionAttentionAgentItem[];
}

function defaultPolicyAccess(policy: CompanionDefaultWorkspacePolicy): EffectiveCompanionWorkspaceAccess {
  switch (policy) {
    case "all_workspaces":
      return "workspace";
    case "readonly_all":
      return "read-only";
    case "deny_all":
      return "none";
  }
}

/** Resolves a Companion's effective access to a single Workspace following Host precedence. */
export function resolveCompanionWorkspaceAccess(
  ws: Pick<Workspace, "id" | "projectId">,
  grants: readonly CompanionWorkspaceGrant[] | null | undefined,
  defaultPolicy: CompanionDefaultWorkspacePolicy = "readonly_all",
): ResolvedCompanionWorkspaceAccess {
  let workspaceGrant: CompanionWorkspaceAccess | null = null;
  let projectGrant: CompanionWorkspaceAccess | null = null;
  for (const g of grants ?? []) {
    if (g.scopeKind === "workspace" && g.scopeId === ws.id) {
      workspaceGrant = g.access;
    } else if (g.scopeKind === "project" && g.scopeId === ws.projectId) {
      projectGrant = g.access;
    }
  }
  if (workspaceGrant) {
    return { effective: workspaceGrant, workspaceGrant, projectGrant, source: "workspace_grant" };
  }
  if (projectGrant) {
    return { effective: projectGrant, workspaceGrant: null, projectGrant, source: "project_grant" };
  }
  return {
    effective: defaultPolicyAccess(defaultPolicy),
    workspaceGrant: null,
    projectGrant: null,
    source: "default",
  };
}

function uniqueChangedFilesCount(changes: WorkspaceChanges | null | undefined): number {
  const files = changes?.files;
  if (!files?.length) return 0;
  const paths = new Set<string>();
  for (const f of files) paths.add(f.path);
  return paths.size;
}

function workspaceMatchesQuery(entry: CompanionWorkspaceEntry, needle: string): boolean {
  if (!needle) return true;
  return (
    entry.ws.name.toLowerCase().includes(needle) ||
    (entry.ws.branch?.toLowerCase().includes(needle) ?? false) ||
    entry.ws.path.toLowerCase().includes(needle) ||
    entry.project.name.toLowerCase().includes(needle)
  );
}

/**
 * Builds the grouped Companion Workspaces model scoped to the Companion's owning Host.
 * Groups workspaces by effective access (`workspace` > `read-only` > `none`),
 * preserving Project and Worktree family hierarchy inside every group.
 */
export function buildCompanionWorkspacesModel(input: {
  companionHostId: string;
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  agents: readonly Agent[];
  changesByWorkspace?: Readonly<Record<string, { data?: WorkspaceChanges | null } | undefined>>;
  grants?: readonly CompanionWorkspaceGrant[] | null;
  hostDefaults?: Pick<HostCompanionDefaults, "defaultWorkspacePolicy"> | null;
  projectOrder?: readonly string[];
  workspaceOrder?: Readonly<Record<string, readonly string[]>>;
  query?: string;
}): CompanionWorkspacesModel {
  const defaultPolicy: CompanionDefaultWorkspacePolicy = input.hostDefaults?.defaultWorkspacePolicy ?? "readonly_all";
  const needle = (input.query ?? "").trim().toLowerCase();

  // Filter to non-archived, non-companion workspaces belonging to this Companion's owning Host.
  const hostWorkspaces = input.workspaces.filter(
    (w) => !w.archived && w.role !== "companion" && (!w.hostId || w.hostId === input.companionHostId),
  );
  const hostWsById = new Map(hostWorkspaces.map((w) => [w.id, w]));
  const hostProjectIds = new Set(hostWorkspaces.map((w) => w.projectId));

  const orderedProjects = sortProjects(
    input.projects.filter((p) => hostProjectIds.has(p.id)),
    input.projectOrder,
  );
  const projectById = new Map(orderedProjects.map((p) => [p.id, p]));

  // A top-level Agent keeps its original checkout as `workspaceId`. When it
  // creates or owns a Worktree, the Workbench presents the conversation tree
  // under that Worktree through this display projection. Companion must use
  // the same projection so counts, live signals, and attention links stay
  // attached to the workspace row users can see.
  const displayWorktrees = sidebarAgentWorktrees(input.agents, hostWorkspaces);
  const agentIdx = indexAgents(input.agents, undefined, undefined, undefined, undefined, displayWorktrees);
  const activeAgentCountByWs = new Map<string, number>();
  for (const a of input.agents) {
    if (a.archived || a.parentId || !hostWsById.has(a.workspaceId)) continue;
    const displayWorkspaceId = displayWorktrees.get(a.id) ?? a.workspaceId;
    if (!hostWsById.has(displayWorkspaceId)) continue;
    activeAgentCountByWs.set(displayWorkspaceId, (activeAgentCountByWs.get(displayWorkspaceId) ?? 0) + 1);
  }

  const tierBuckets: Record<EffectiveCompanionWorkspaceAccess, CompanionProjectBucket[]> = {
    workspace: [],
    "read-only": [],
    none: [],
  };

  let totalWorkspaces = 0;
  let authorizedCount = 0;
  const accessByWsId = new Map<string, ResolvedCompanionWorkspaceAccess>();

  for (const project of orderedProjects) {
    const projectWs = workspacesOf(project.id, hostWorkspaces, input.workspaceOrder?.[project.id]);
    const familyEntries = orderWorkspacesAsFamilies(projectWs);
    const byTierInProject: Record<EffectiveCompanionWorkspaceAccess, CompanionWorkspaceEntry[]> = {
      workspace: [],
      "read-only": [],
      none: [],
    };

    for (const fam of familyEntries) {
      const access = resolveCompanionWorkspaceAccess(fam.ws, input.grants, defaultPolicy);
      accessByWsId.set(fam.ws.id, access);
      totalWorkspaces += 1;
      if (access.effective !== "none") authorizedCount += 1;

      const sig = workspaceSignals(agentIdx, fam.ws.id);
      const entry: CompanionWorkspaceEntry = {
        ws: fam.ws,
        project,
        isFamilyChild: fam.isFamilyChild,
        depth: fam.depth,
        parentBranch: fam.parentBranch,
        access,
        agentCount: activeAgentCountByWs.get(fam.ws.id) ?? 0,
        runningCount: sig.running,
        attentionCount: sig.attention,
        changedFilesCount: uniqueChangedFilesCount(input.changesByWorkspace?.[fam.ws.id]?.data),
      };
      if (!workspaceMatchesQuery(entry, needle)) continue;
      byTierInProject[access.effective].push(entry);
    }

    for (const tier of ["workspace", "read-only", "none"] as const) {
      const list = byTierInProject[tier];
      if (list.length > 0) {
        tierBuckets[tier].push({ project, workspaces: list });
      }
    }
  }

  const groups: CompanionAccessGroup[] = [];
  for (const tier of ["workspace", "read-only", "none"] as const) {
    const projects = tierBuckets[tier];
    if (projects.length === 0) continue;
    let workspaceCount = 0;
    let attentionCount = 0;
    let runningCount = 0;
    for (const bucket of projects) {
      for (const entry of bucket.workspaces) {
        workspaceCount += 1;
        attentionCount += entry.attentionCount;
        runningCount += entry.runningCount;
      }
    }
    groups.push({ tier, projects, workspaceCount, attentionCount, runningCount });
  }

  const attentionAgents: CompanionAttentionAgentItem[] = [];
  for (const agent of input.agents) {
    if (agent.archived) continue;
    if (agentStatusFilter(agent) !== "needs") continue;
    const displayWorkspaceId = displayWorktrees.get(agent.id) ?? agent.workspaceId;
    const ws = hostWsById.get(displayWorkspaceId);
    if (!ws) continue;
    const project = projectById.get(ws.projectId);
    if (!project) continue;
    const access = accessByWsId.get(ws.id) ?? resolveCompanionWorkspaceAccess(ws, input.grants, defaultPolicy);
    if (access.effective === "none") continue;
    attentionAgents.push({ agent, workspace: ws, project, access });
  }
  attentionAgents.sort((a, b) => b.agent.updatedAt - a.agent.updatedAt);

  return {
    defaultPolicy,
    totalWorkspaces,
    authorizedCount,
    groups,
    attentionAgents,
  };
}
