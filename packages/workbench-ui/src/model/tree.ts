// Sidebar derivations: Project → Workspace → Agent → child Agent.
import type { Agent, AgentState, Assignment, Host, Project, Workspace } from "@ramulus/core";
import { type AgentSort, DEFAULT_AGENT_SORT, type StatusFilter } from "../state/ui-store.ts";

interface CrossKidEntry {
  agent: Agent;
  active: boolean;
}

export interface AgentIndex {
  byId: Map<string, Agent>;
  descendantAttentionCounts: Map<string, number>;
  kids: Map<string, Agent[]>;
  /** Non-cancelled cross-workspace Assignment targets per supervisor Agent. */
  crossKids: Map<string, CrossKidEntry[]>;
  /** Root (parentless) Agents per Workspace. */
  roots: Map<string, Agent[]>;
}

const TERMINAL_ASSIGNMENT_STATUSES = new Set<Assignment["status"]>(["completed", "cancelled", "failed"]);

/** Resolves an Agent's parent via same-workspace `parentId` or incoming cross-tree `Assignment`. */
export function resolveParentAgentId(agent: Agent | undefined, assignments?: readonly Assignment[]): string | null {
  if (!agent) return null;
  if (agent.parentId) return agent.parentId;
  if (!assignments?.length) return null;
  let fallback: string | null = null;
  for (let i = assignments.length - 1; i >= 0; i--) {
    const asgn = assignments[i];
    if (!asgn || asgn.toAgent?.agentId !== agent.id || asgn.fromAgent.agentId === agent.id) continue;
    if (asgn.status !== "cancelled") return asgn.fromAgent.agentId;
    if (!fallback) fallback = asgn.fromAgent.agentId;
  }
  return fallback;
}

/**
 * Picks the latest/active Assignment involving an Agent.
 * Prefers non-terminal assignments over historical ones, then non-cancelled over cancelled,
 * breaking ties by most recent timestamp (`updatedAt` / `createdAt`) and snapshot order.
 */
export function resolveLatestCoordinationAssignment(
  agent: Agent | undefined,
  assignments?: readonly Assignment[],
): Assignment | null {
  if (!agent || !assignments?.length) return null;
  let best: Assignment | null = null;
  let bestTier = -1;
  let bestTs = -1;
  for (let i = 0; i < assignments.length; i++) {
    const asgn = assignments[i];
    if (!asgn) continue;
    if (
      asgn.id !== agent.assignmentId &&
      asgn.fromAgent.agentId !== agent.id &&
      asgn.toAgent?.agentId !== agent.id &&
      asgn.rootAgent.agentId !== agent.id
    ) {
      continue;
    }
    const tier = !TERMINAL_ASSIGNMENT_STATUSES.has(asgn.status) ? 2 : asgn.status !== "cancelled" ? 1 : 0;
    const ts = asgn.updatedAt ?? asgn.createdAt ?? 0;
    if (tier > bestTier || (tier === bestTier && ts >= bestTs)) {
      best = asgn;
      bestTier = tier;
      bestTs = ts;
    }
  }
  return best;
}

/** Resolves the latest/active coordination ID associated with an Agent. */
export function resolveLatestCoordinationId(
  agent: Agent | undefined,
  assignments?: readonly Assignment[],
): string | null {
  if (!agent) return null;
  const best = resolveLatestCoordinationAssignment(agent, assignments);
  return best?.coordinationId ?? agent.coordinationId ?? null;
}

function attentionRank(a: Agent): number {
  if (a.attention) return 0;
  if (a.state === "waiting" || a.state === "failed" || a.state === "unknown") return 1;
  if (a.state === "running" || a.state === "pending") return 2;
  if (a.unread) return 3;
  if (a.state === "interrupted" || a.state === "paused") return 4;
  return 5;
}

function buildRankMap(order?: readonly string[]): Map<string, number> | undefined {
  if (!order?.length) return undefined;
  const map = new Map<string, number>();
  for (let i = 0; i < order.length; i++) {
    const id = order[i];
    if (id && !map.has(id)) map.set(id, i);
  }
  return map.size > 0 ? map : undefined;
}

export interface CompareAgentsOptions {
  /** Sort direction for `created` / `manual` fallback (`"desc"` newest-first for root Agents; `"asc"` dispatch-order for subagents). */
  createdDirection?: "desc" | "asc";
  /** Where newly created (unranked) items land within their bucket in `manual` mode (`"start"` for root Agents; `"end"` for subagents). */
  unrankedPlacement?: "start" | "end";
}

export function compareAgents(
  a: Agent,
  b: Agent,
  sort: AgentSort = DEFAULT_AGENT_SORT,
  rankMap?: ReadonlyMap<string, number>,
  recentUpdatedAt?: ReadonlyMap<string, number>,
  options?: CompareAgentsOptions,
): number {
  const arch = Number(a.archived) - Number(b.archived);
  if (arch !== 0) return arch;
  const pin = Number(b.pinned) - Number(a.pinned);
  if (pin !== 0) return pin;
  const createdCmp = options?.createdDirection === "asc" ? a.createdAt - b.createdAt : b.createdAt - a.createdAt;
  if (sort === "manual" && rankMap && rankMap.size > 0) {
    const ra = rankMap.get(a.id);
    const rb = rankMap.get(b.id);
    const unrankedGroup = options?.unrankedPlacement === "end" ? 2 : 0;
    const ga = ra === undefined ? unrankedGroup : 1;
    const gb = rb === undefined ? unrankedGroup : 1;
    if (ga !== gb) return ga - gb;
    if (ga === 1) return (ra as number) - (rb as number);
    // Both newly created / unranked: fall through to created order within the same (archived, pinned) bucket.
  }
  switch (sort) {
    case "attention": {
      const ua = recentUpdatedAt?.get(a.id) ?? a.updatedAt;
      const ub = recentUpdatedAt?.get(b.id) ?? b.updatedAt;
      return attentionRank(a) - attentionRank(b) || ub - ua || createdCmp || a.id.localeCompare(b.id);
    }
    case "created":
    case "manual":
      return createdCmp || a.id.localeCompare(b.id);
    case "name":
      return (
        a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" }) ||
        createdCmp ||
        a.id.localeCompare(b.id)
      );
    case "recent": {
      const ua = recentUpdatedAt?.get(a.id) ?? a.updatedAt;
      const ub = recentUpdatedAt?.get(b.id) ?? b.updatedAt;
      return ub - ua || createdCmp || a.id.localeCompare(b.id);
    }
  }
}

/** Returns whether an Agent is a top-level (level-1) tree node rather than a nested child Agent. */
export function isTopLevelAgent(agent: Agent, byId: ReadonlyMap<string, Agent>): boolean {
  return !agent.parentId || !byId.has(agent.parentId);
}

export function indexAgents(
  agents: readonly Agent[],
  sort: AgentSort = DEFAULT_AGENT_SORT,
  agentOrders?: Readonly<Record<string, readonly string[]>>,
  recentUpdatedAt?: ReadonlyMap<string, number>,
  assignments?: readonly Assignment[],
  rootWorkspaces?: ReadonlyMap<string, string>,
): AgentIndex {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const kids = new Map<string, Agent[]>();
  const crossKids = new Map<string, CrossKidEntry[]>();
  const roots = new Map<string, Agent[]>();
  for (const a of agents) {
    const topLevel = isTopLevelAgent(a, byId);
    const map = topLevel ? roots : kids;
    const k = topLevel ? (rootWorkspaces?.get(a.id) ?? a.workspaceId) : (a.parentId as string);
    const list = map.get(k);
    if (list) list.push(a);
    else map.set(k, [a]);
  }
  if (assignments?.length) {
    const seenByParent = new Map<string, Map<string, CrossKidEntry>>();
    for (const asgn of assignments) {
      if (asgn.scope === "same-workspace" || asgn.status === "cancelled") continue;
      const fromId = asgn.fromAgent.agentId;
      const toId = asgn.toAgent?.agentId;
      if (!toId || toId === fromId) continue;
      const target = byId.get(toId);
      if (!target || target.parentId === fromId) continue;
      const active = !TERMINAL_ASSIGNMENT_STATUSES.has(asgn.status);
      let seen = seenByParent.get(fromId);
      if (!seen) {
        seen = new Map();
        seenByParent.set(fromId, seen);
      }
      const existing = seen.get(toId);
      if (existing) {
        existing.active ||= active;
      } else {
        const entry: CrossKidEntry = { agent: target, active };
        seen.set(toId, entry);
        const list = crossKids.get(fromId);
        if (list) list.push(entry);
        else crossKids.set(fromId, [entry]);
      }
    }
  }
  const kidOrderOpts: CompareAgentsOptions = { createdDirection: "asc", unrankedPlacement: "end" };
  for (const [parentId, l] of kids.entries()) {
    const rankMap = sort === "manual" ? buildRankMap(agentOrders?.[`a:${parentId}`]) : undefined;
    l.sort((a, b) => compareAgents(a, b, sort, rankMap, recentUpdatedAt, kidOrderOpts));
  }
  for (const [wsId, l] of roots.entries()) {
    const rankMap = sort === "manual" ? buildRankMap(agentOrders?.[`w:${wsId}`]) : undefined;
    l.sort((a, b) => compareAgents(a, b, sort, rankMap, recentUpdatedAt));
  }
  return { byId, kids, crossKids, roots, descendantAttentionCounts: new Map() };
}

export function visibleKids(idx: AgentIndex, id: string, showArchived: boolean): Agent[] {
  return (idx.kids.get(id) ?? []).filter((k) => showArchived || !k.archived);
}

/** Open attention among an Agent's descendants (including cross-worktree/cross-Host delegated children). */
export function descendantAttention(idx: AgentIndex, id: string, visiting?: Set<string>): number {
  const cached = idx.descendantAttentionCounts.get(id);
  if (cached !== undefined) return cached;
  const activeVisit = visiting ?? new Set<string>();
  if (activeVisit.has(id)) return 0;
  activeVisit.add(id);
  const seen = new Set<string>();
  let n = 0;
  for (const k of idx.kids.get(id) ?? []) {
    if (k.archived || seen.has(k.id)) continue;
    seen.add(k.id);
    n += Number(agentStatusFilter(k) === "needs") + descendantAttention(idx, k.id, activeVisit);
  }
  for (const { agent: k } of idx.crossKids.get(id) ?? []) {
    if (k.archived || seen.has(k.id)) continue;
    seen.add(k.id);
    n += Number(agentStatusFilter(k) === "needs") + descendantAttention(idx, k.id, activeVisit);
  }
  activeVisit.delete(id);
  if (!visiting) idx.descendantAttentionCounts.set(id, n);
  return n;
}

/** Summary of active/attention agents inside a Workspace (including cross-tree delegated descendants). */
export function workspaceSignals(idx: AgentIndex, wsId: string): { attention: number; running: number } {
  let attention = 0;
  let running = 0;
  const visited = new Set<string>();
  const walk = (a: Agent, viaCross: boolean, crossActive: boolean) => {
    if (a.archived || visited.has(a.id)) return;
    visited.add(a.id);
    const status = agentStatusFilter(a);
    if (status === "needs") attention++;
    if (status === "progress" && (!viaCross || crossActive)) running++;
    for (const k of idx.kids.get(a.id) ?? []) walk(k, viaCross, crossActive);
    for (const { agent: k, active } of idx.crossKids.get(a.id) ?? []) {
      walk(k, true, crossActive && active);
    }
  };
  for (const r of idx.roots.get(wsId) ?? []) walk(r, false, true);
  return { attention, running };
}

function agentListState(agent: Agent): AgentState {
  if (agent.attention === "failure") return "failed";
  if (agent.attention) return "waiting";
  // A successful conversation turn returns to idle with an unread reply.
  if (agent.state === "idle" && agent.unread && !agent.archived) return "done";
  return agent.state;
}

export function agentForList(agent: Agent): Agent {
  const state = agentListState(agent);
  return state === agent.state ? agent : { ...agent, state };
}

export function agentStatusFilter(agent: Agent): Exclude<StatusFilter, "all"> | null {
  switch (agentListState(agent)) {
    case "waiting":
    case "failed":
    case "unknown":
      return "needs";
    case "running":
    case "pending":
      return "progress";
    case "idle":
      // Reading clears the completion badge, but the conversation still belongs in Done.
      return agent.archived ? null : "done";
    case "done":
      return "done";
    default:
      return null;
  }
}

export function isRemote(ws: Workspace, host: Host | null): boolean {
  return !!host && ws.hostId !== host.id;
}

export function workspacesOf(
  projectId: string,
  workspaces: readonly Workspace[],
  customOrder?: readonly string[],
): Workspace[] {
  const filtered = workspaces.filter((w) => w.projectId === projectId && !w.archived);
  const rank = buildRankMap(customOrder);
  if (!rank) return filtered;
  const origIdx = new Map(filtered.map((w, i) => [w.id, i]));
  return [...filtered].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return (origIdx.get(a.id) ?? 0) - (origIdx.get(b.id) ?? 0);
  });
}

export interface WorktreeForestNode {
  ws: Workspace;
  depth: number;
  parentWsId: string | null;
  parentBranch: string | null;
  childCount: number;
  isFamilyHead: boolean;
  isFamilyChild: boolean;
}

/**
 * Resolves the immediate parent workspace of a Worktree within its repository family:
 * prefers non-archived `originWorkspaceId`, falling back cleanly to the family's `primary` checkout.
 */
export function findWorktreeParent(ws: Workspace, workspaces: readonly Workspace[]): Workspace | null {
  if (!ws.worktree || !ws.git?.repoKey) return null;
  const family = workspaces.filter(
    (other) =>
      !other.archived && other.id !== ws.id && other.hostId === ws.hostId && other.git?.repoKey === ws.git?.repoKey,
  );
  if (ws.originWorkspaceId) {
    const direct = family.find((other) => other.id === ws.originWorkspaceId);
    if (direct) return direct;
  }
  return family.find((other) => other.primary) ?? null;
}

/** Builds the cycle-safe derivation chain from root ancestor down to `ws` (e.g. `main -> feat/auth -> feat/auth-oauth`). */
export function worktreeLineageChain(ws: Workspace, workspaces: readonly Workspace[]): Workspace[] {
  const chain: Workspace[] = [ws];
  const seen = new Set<string>([ws.id]);
  let cur: Workspace | null = ws;
  while (cur) {
    const parent = findWorktreeParent(cur, workspaces);
    if (!parent || seen.has(parent.id)) break;
    seen.add(parent.id);
    chain.unshift(parent);
    cur = parent;
  }
  return chain;
}

/**
 * Shared recursive Worktree Forest builder (cycle-safe, multi-level via `originWorkspaceId`).
 * Keeps each `(hostId, git.repoKey)` family grouped beneath its root while preserving relative input order among siblings.
 */
export function buildWorktreeForest(raw: readonly Workspace[]): WorktreeForestNode[] {
  if (raw.length === 0) return [];
  const byId = new Map(raw.map((w) => [w.id, w]));
  const familyKeyOf = (w: Workspace) => (w.git?.repoKey ? `${w.hostId}:${w.git.repoKey}` : null);
  const primaryByFamily = new Map<string, Workspace>();
  const firstByFamily = new Map<string, Workspace>();
  for (const w of raw) {
    const fk = familyKeyOf(w);
    if (!fk) continue;
    if (!firstByFamily.has(fk)) firstByFamily.set(fk, w);
    if (w.primary && !primaryByFamily.has(fk)) primaryByFamily.set(fk, w);
  }

  // Resolve parent ID for each worktree inside `raw`, breaking any cycle defensively.
  const parentOf = new Map<string, string | null>();
  for (const w of raw) {
    const fk = familyKeyOf(w);
    if (!w.worktree || !fk) {
      parentOf.set(w.id, null);
      continue;
    }
    const anchor = primaryByFamily.get(fk) ?? firstByFamily.get(fk) ?? null;
    let candidateId: string | null = null;
    if (w.originWorkspaceId && w.originWorkspaceId !== w.id) {
      const origin = byId.get(w.originWorkspaceId);
      if (origin && familyKeyOf(origin) === fk) candidateId = origin.id;
    }
    if (!candidateId && anchor && anchor.id !== w.id) {
      candidateId = anchor.id;
    }
    parentOf.set(w.id, candidateId);
  }

  // Break any cycle by detaching the link back to the family anchor (or root).
  for (const w of raw) {
    const visited = new Set<string>([w.id]);
    let cur = parentOf.get(w.id) ?? null;
    while (cur) {
      if (visited.has(cur)) {
        const fk = familyKeyOf(w);
        const primary = fk ? primaryByFamily.get(fk) : undefined;
        parentOf.set(w.id, primary && primary.id !== w.id && !visited.has(primary.id) ? primary.id : null);
        break;
      }
      visited.add(cur);
      cur = parentOf.get(cur) ?? null;
    }
  }

  const childrenByParent = new Map<string, Workspace[]>();
  const roots: Workspace[] = [];
  for (const w of raw) {
    const pid = parentOf.get(w.id) ?? null;
    if (pid && byId.has(pid)) {
      const list = childrenByParent.get(pid);
      if (list) list.push(w);
      else childrenByParent.set(pid, [w]);
    } else {
      roots.push(w);
    }
  }

  const ordered: WorktreeForestNode[] = [];
  const emitted = new Set<string>();
  const walk = (ws: Workspace, depth: number, parent: Workspace | null) => {
    if (emitted.has(ws.id)) return;
    emitted.add(ws.id);
    const kids = childrenByParent.get(ws.id) ?? [];
    ordered.push({
      ws,
      depth,
      parentWsId: parent?.id ?? null,
      parentBranch: parent ? (parent.branch ?? parent.name) : null,
      childCount: kids.length,
      isFamilyHead: depth === 0,
      isFamilyChild: depth > 0,
    });
    for (const kid of kids) {
      walk(kid, depth + 1, ws);
    }
  };

  for (const root of roots) walk(root, 0, null);
  for (const ws of raw) {
    if (!emitted.has(ws.id)) walk(ws, 0, null);
  }
  return ordered;
}

/** Keeps Worktree Family children grouped recursively beneath their parent/primary repository Workspace. */
export function orderWorkspacesAsFamilies(raw: readonly Workspace[]): WorktreeForestNode[] {
  return buildWorktreeForest(raw);
}

export function sortProjects(projects: readonly Project[], customOrder?: readonly string[]): Project[] {
  const rank = buildRankMap(customOrder);
  if (!rank) {
    return [...projects].sort(
      (a, b) => Number(b.personal) - Number(a.personal) || a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
  }
  const groupOf = (p: Project): number => {
    if (rank.has(p.id)) return 1;
    return p.personal ? 0 : 2;
  };
  return [...projects].sort((a, b) => {
    const ga = groupOf(a);
    const gb = groupOf(b);
    if (ga !== gb) return ga - gb;
    if (ga === 1) return (rank.get(a.id) as number) - (rank.get(b.id) as number);
    return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
  });
}

/**
 * Compacts OS home paths (`/Users/alice/dev/ramulus` → `~/dev/ramulus`, deep paths → `~/…/ramulus`)
 * so sidebar workspace rows show meaningful location context instead of truncating mid-prefix.
 */
export function formatWorkspacePath(raw: string): string {
  const normalized = raw.trim().replace(/\\/g, "/");
  if (!normalized) return "";
  const homeCompact = normalized
    .replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~")
    .replace(/^[A-Za-z]:\/Users\/[^/]+(?=\/|$)/, "~");
  const parts = homeCompact.split("/").filter(Boolean);
  if (homeCompact.startsWith("~/")) {
    if (parts.length <= 3) return homeCompact;
    return `~/…/${parts[parts.length - 1]}`;
  }
  if (parts.length <= 3) return homeCompact;
  return `…/${parts.slice(-2).join("/")}`;
}

export function rootOf(idx: AgentIndex, id: string): Agent | undefined {
  let a = idx.byId.get(id);
  while (a?.parentId && idx.byId.has(a.parentId)) a = idx.byId.get(a.parentId);
  return a;
}
