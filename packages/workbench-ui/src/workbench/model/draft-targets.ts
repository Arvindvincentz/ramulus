import type { HostSourceSummary } from "@ramulus/client";
import type { Host, Project, Workspace } from "@ramulus/core";
import { type HostLabels, sourceDisplayName } from "../../host/display-names.ts";
import { buildWorktreeForest, formatWorkspacePath, isRemote, sortProjects } from "../../model/tree.ts";

export interface OrderedWorkspaceItem {
  workspace: Workspace;
  isWorktreeChild: boolean;
  depth?: number;
  parentBranch?: string | null;
}

export interface WorkspaceTargetSection {
  project: Project;
  items: OrderedWorkspaceItem[];
}

export interface ProjectSummaryItem {
  displayName: string;
  project: Project;
  workspaces: OrderedWorkspaceItem[];
  availableWorkspace: Workspace | null;
  activeCount: number;
  unavailableCount: number;
  remoteHostNames: string[];
  previewLine: string;
}

/**
 * Orders a project's non-archived workspaces cleanly:
 * system spaces (`home`, `companion`) first, then primary repositories paired immediately with their child
 * Git worktrees (marked `isWorktreeChild`), then any remaining standalone workspaces.
 */
export function orderProjectWorkspaces(projectWorkspaces: readonly Workspace[]): OrderedWorkspaceItem[] {
  const active = projectWorkspaces.filter((w) => !w.archived);
  if (active.length === 0) return [];

  const systemRank = (w: Workspace) => (w.role === "home" ? 0 : w.role === "companion" ? 1 : 2);
  const sorted = [...active].sort((a, b) => {
    const sr = systemRank(a) - systemRank(b);
    if (sr !== 0) return sr;
    const pr = Number(Boolean(b.primary)) - Number(Boolean(a.primary));
    if (pr !== 0) return pr;
    const wt = Number(Boolean(a.worktree)) - Number(Boolean(b.worktree));
    if (wt !== 0) return wt;
    return a.createdAt - b.createdAt || a.name.localeCompare(b.name);
  });

  return buildWorktreeForest(sorted).map((node) => ({
    workspace: node.ws,
    isWorktreeChild: node.isFamilyChild,
    depth: node.depth,
    parentBranch: node.parentBranch,
  }));
}

/** Picks the best workspace when switching to a Project (current if already inside, else primary available, else first available). */
export function pickDefaultWorkspaceForProject(
  ordered: readonly OrderedWorkspaceItem[],
  currentWorkspaceId: string,
): Workspace | null {
  const current = ordered.find((x) => x.workspace.id === currentWorkspaceId && !x.workspace.unavailable);
  if (current) return current.workspace;
  const primary = ordered.find((x) => x.workspace.primary && !x.workspace.unavailable);
  if (primary) return primary.workspace;
  const firstAvailable = ordered.find((x) => !x.workspace.unavailable);
  return firstAvailable?.workspace ?? null;
}

export function buildWorkspaceTargetSections(opts: {
  hostLabels?: HostLabels;
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  host: Host | null;
  sourceForWorkspace?: ((wsId: string) => HostSourceSummary | undefined) | undefined;
  query: string;
  filterProjectId: string | null;
}): WorkspaceTargetSection[] {
  const needle = opts.query.trim().toLowerCase();
  const sortedProjects = sortProjects(opts.projects);
  const filterProj = opts.filterProjectId ? sortedProjects.find((p) => p.id === opts.filterProjectId) : undefined;
  const filterGroupKey = filterProj && !filterProj.personal ? filterProj.groupKey?.trim() || null : null;

  // Merge non-personal Projects sharing a canonical `groupKey` so cross-Host CompositeProjects appear once.
  const mergedBuckets: { project: Project; memberIds: string[] }[] = [];
  const byGroupKey = new Map<string, { project: Project; memberIds: string[] }>();
  for (const project of sortedProjects) {
    const gk = !project.personal ? project.groupKey?.trim() || null : null;
    if (opts.filterProjectId) {
      const matchesFilter = project.id === opts.filterProjectId || (Boolean(filterGroupKey) && gk === filterGroupKey);
      if (!matchesFilter) continue;
    }
    if (gk) {
      const existing = byGroupKey.get(gk);
      if (existing) {
        existing.memberIds.push(project.id);
        continue;
      }
      const bucket = { project, memberIds: [project.id] };
      byGroupKey.set(gk, bucket);
      mergedBuckets.push(bucket);
    } else {
      mergedBuckets.push({ project, memberIds: [project.id] });
    }
  }

  const sections: WorkspaceTargetSection[] = [];
  for (const { project, memberIds } of mergedBuckets) {
    const idSet = new Set(memberIds);
    const ordered = orderProjectWorkspaces(opts.workspaces.filter((w) => idSet.has(w.projectId)));
    if (ordered.length === 0) continue;

    const matched = needle
      ? ordered.filter(({ workspace: w }) => {
          const src = opts.sourceForWorkspace?.(w.id);
          const hostName =
            opts.hostLabels?.name(src) || sourceDisplayName(src) || (isRemote(w, opts.host) ? w.hostId : "");
          const haystack = [
            project.name,
            w.name,
            opts.hostLabels?.workspace(w),
            w.branch ?? "",
            w.path,
            formatWorkspacePath(w.path),
            hostName,
            src?.name,
            w.worktree ? "worktree" : "",
            w.role ?? "",
          ]
            .join(" ")
            .toLowerCase();
          return haystack.includes(needle);
        })
      : ordered;

    if (matched.length > 0) {
      sections.push({ project, items: matched });
    }
  }
  return sections;
}

export function buildProjectSummaries(opts: {
  hostLabels?: HostLabels;
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  host: Host | null;
  sourceForWorkspace?: ((wsId: string) => HostSourceSummary | undefined) | undefined;
  currentWorkspaceId: string;
  query: string;
}): ProjectSummaryItem[] {
  const needle = opts.query.trim().toLowerCase();
  const sortedProjects = sortProjects(opts.projects);
  const buckets: { project: Project; memberIds: string[] }[] = [];
  const byGroupKey = new Map<string, { project: Project; memberIds: string[] }>();
  for (const project of sortedProjects) {
    const gk = !project.personal ? project.groupKey?.trim() || null : null;
    if (gk) {
      const existing = byGroupKey.get(gk);
      if (existing) {
        existing.memberIds.push(project.id);
        continue;
      }
      const bucket = { project, memberIds: [project.id] };
      byGroupKey.set(gk, bucket);
      buckets.push(bucket);
    } else {
      buckets.push({ project, memberIds: [project.id] });
    }
  }
  const out: ProjectSummaryItem[] = [];

  for (const { project, memberIds } of buckets) {
    const idSet = new Set(memberIds);
    const ordered = orderProjectWorkspaces(opts.workspaces.filter((w) => idSet.has(w.projectId)));
    const remoteNames = new Set<string>();
    let personalName: string | undefined;
    let unavailableCount = 0;
    for (const { workspace: w } of ordered) {
      if (w.unavailable) unavailableCount++;
      const src = opts.sourceForWorkspace?.(w.id);
      const remote = src ? !src.local : isRemote(w, opts.host);
      const name = opts.hostLabels?.name(src) || sourceDisplayName(src);
      personalName ??= opts.hostLabels?.personal(project, src);
      if (remote || (memberIds.length > 1 && src)) remoteNames.add(name || w.hostId);
    }

    if (needle) {
      const haystack = [
        project.name,
        project.personal ? "personal" : "",
        personalName,
        ...ordered.flatMap(({ workspace: w }) => [
          w.name,
          opts.hostLabels?.workspace(w),
          w.branch ?? "",
          formatWorkspacePath(w.path),
        ]),
        ...remoteNames,
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(needle)) continue;
    }

    const previewParts = ordered.slice(0, 3).map(({ workspace: w }) => {
      const name = opts.hostLabels?.workspace(w) ?? w.name;
      if (ordered.length === 1 && w.branch) return `${name} · ${w.branch}`;
      return name;
    });
    const extraCount = ordered.length - previewParts.length;
    const previewLine = extraCount > 0 ? `${previewParts.join(" · ")} +${extraCount}` : previewParts.join(" · ");

    out.push({
      project,
      displayName: personalName ?? project.name,
      workspaces: ordered,
      availableWorkspace: pickDefaultWorkspaceForProject(ordered, opts.currentWorkspaceId),
      activeCount: ordered.length,
      unavailableCount,
      remoteHostNames: personalName ? [] : [...remoteNames],
      previewLine,
    });
  }
  return out;
}
