// Pure projection index mapping Runtime Sessions (Terminals, Browsers, Computer sessions)
// and Git Worktrees to their owning / creating / supervising Agents, plus M:N Constellation clusters.
import {
  type Agent,
  type Assignment,
  type BrowserSession,
  type ComputerSession,
  type TerminalInfo,
  unscopeIdentifier,
  type Workspace,
} from "@ramulus/core";
import type { T } from "../../i18n.tsx";
import { agentStatusFilter, resolveParentAgentId } from "../../model/tree.ts";
import {
  type RuntimeSessionView,
  sortRuntimeSessions,
  toBrowserSessionView,
  toComputerSessionView,
  toTerminalSessionView,
} from "./runtime-sessions.ts";

export interface WorktreeOwnershipInfo {
  workspaceId: string;
  creatorAgent: Agent | null;
  residentAgents: Agent[];
  supervisors: Agent[];
  /** Constellation cluster keys associated with this worktree (supports M:N relationships). */
  clusterKeys: Set<string>;
}

export interface AgentOwnershipIndex {
  resolveAgent(agentId: string | null | undefined): Agent | null;
  clusterOfAgent(agentId: string | null | undefined): string | null;
  /** All active runtime sessions owned by an Agent (keyed by canonical `agent.id`). */
  sessionsByAgent: Map<string, RuntimeSessionView[]>;
  /** Worktrees created by or cross-tree-delegated from an Agent (excluding `agent.workspaceId`). */
  relatedWorktreesByAgent: Map<string, Workspace[]>;
  /** Per-Worktree ownership & constellation metadata (keyed by `workspace.id`). */
  worktreeInfo: Map<string, WorktreeOwnershipInfo>;
}

export interface AgentOwnershipInput {
  agents: readonly Agent[];
  workspaces: readonly Workspace[];
  assignments?: readonly Assignment[] | undefined;
  terminals?: readonly TerminalInfo[] | undefined;
  browserSessions?: readonly BrowserSession[] | undefined;
  computerSessions?: readonly ComputerSession[] | undefined;
  t: T;
}

function residentPriority(agent: Agent): number {
  const status = agentStatusFilter(agent);
  if (status === "needs") return 0;
  if (status === "progress") return 1;
  if (status === "done") return 2;
  return 3;
}

/**
 * Resolves an Agent by exact ID first, then by unambiguous unscoped raw ID fallback
 * (matching the same host prefix when both IDs are scoped).
 */
export function resolveAgentById(
  agentId: string | null | undefined,
  byId: ReadonlyMap<string, Agent>,
  byRawId: ReadonlyMap<string, readonly Agent[]>,
): Agent | null {
  if (!agentId) return null;
  const direct = byId.get(agentId);
  if (direct) return direct;
  const raw = unscopeIdentifier(agentId);
  const candidates = byRawId.get(raw);
  if (!candidates || candidates.length === 0) return null;
  const tildeIdx = agentId.indexOf("~");
  if (tildeIdx > 0) {
    const prefix = agentId.slice(0, tildeIdx + 1);
    const sameHost = candidates.find((a) => a.id.startsWith(prefix));
    if (sameHost) return sameHost;
    // Never match an Agent explicitly scoped to a different host prefix;
    // only allow unambiguous unscoped fallback when the sole candidate has no host prefix.
    const unscoped = candidates.filter((a) => !a.id.includes("~"));
    return unscoped.length === 1 ? (unscoped[0] ?? null) : null;
  }
  const unscoped = candidates.find((a) => !a.id.includes("~"));
  if (unscoped) return unscoped;
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

/** Place each conversation tree once, without changing the workspace used to open its tabs. */
export function sidebarAgentWorktrees(agents: readonly Agent[], workspaces: readonly Workspace[]): Map<string, string> {
  const latest = new Map<string, Workspace>();
  for (const ws of workspaces) {
    if (!ws.worktree || ws.primary || ws.archived || ws.unavailable || !ws.createdByAgentId) continue;
    const previous = latest.get(ws.createdByAgentId);
    if (
      !previous ||
      ws.createdAt > previous.createdAt ||
      (ws.createdAt === previous.createdAt && ws.id > previous.id)
    ) {
      latest.set(ws.createdByAgentId, ws);
    }
  }
  const result = new Map<string, string>();
  if (!latest.size) return result;
  const byId = new Map(workspaces.map((ws) => [ws.id, ws]));
  const children = new Map<string, string[]>();
  for (const agent of agents) {
    if (agent.parentId) {
      const siblings = children.get(agent.parentId);
      if (siblings) siblings.push(agent.id);
      else children.set(agent.parentId, [agent.id]);
      continue;
    }
    const target = latest.get(agent.id);
    if (!target || target.id === agent.workspaceId) continue;
    const home = byId.get(agent.workspaceId);
    if (!home || home.archived || home.hostId !== target.hostId || home.projectId !== target.projectId) continue;
    result.set(agent.id, target.id);
  }
  // Map iteration also visits newly appended descendants, regardless of snapshot order.
  for (const [id, workspaceId] of result) {
    for (const child of children.get(id) ?? []) result.set(child, workspaceId);
  }
  return result;
}

export function buildAgentOwnershipIndex({
  agents,
  workspaces,
  assignments,
  terminals,
  browserSessions,
  computerSessions,
  t,
}: AgentOwnershipInput): AgentOwnershipIndex {
  const byId = new Map<string, Agent>();
  const byRawId = new Map<string, Agent[]>();
  for (const agent of agents) {
    byId.set(agent.id, agent);
    const raw = unscopeIdentifier(agent.id);
    const list = byRawId.get(raw);
    if (list) list.push(agent);
    else byRawId.set(raw, [agent]);
  }

  const resolveAgent = (agentId: string | null | undefined): Agent | null => resolveAgentById(agentId, byId, byRawId);

  // Compute stable root constellation cluster per Agent (walks parentId & cross-tree Assignment).
  const clusterCache = new Map<string, string>();
  const clusterOfAgent = (agentId: string | null | undefined): string | null => {
    const start = resolveAgent(agentId);
    if (!start) return null;
    const cached = clusterCache.get(start.id);
    if (cached) return cached;
    const visited = new Set<string>([start.id]);
    let cur = start;
    while (true) {
      const parentId = resolveParentAgentId(cur, assignments);
      if (!parentId || parentId === "operator") break;
      const parent = resolveAgent(parentId);
      if (!parent || visited.has(parent.id)) break;
      visited.add(parent.id);
      cur = parent;
    }
    const rootId = cur.id;
    for (const id of visited) clusterCache.set(id, rootId);
    return rootId;
  };

  // Index runtime sessions owned by each Agent (terminals, browsers, active computers).
  const sessionsByAgent = new Map<string, RuntimeSessionView[]>();
  const addOwnedSession = (view: RuntimeSessionView) => {
    const owner = resolveAgent(view.agentId);
    if (!owner) return;
    const list = sessionsByAgent.get(owner.id);
    if (list) list.push(view);
    else sessionsByAgent.set(owner.id, [view]);
  };
  for (const term of terminals ?? []) {
    if (term.agentId) addOwnedSession(toTerminalSessionView(term, t));
  }
  for (const b of browserSessions ?? []) {
    if (b.agentId) addOwnedSession(toBrowserSessionView(b, t));
  }
  for (const c of computerSessions ?? []) {
    if (c.state !== "closed" && c.agentId) addOwnedSession(toComputerSessionView(c, t));
  }
  for (const list of sessionsByAgent.values()) {
    sortRuntimeSessions(list);
  }

  // Group active resident agents by workspaceId.
  const residentsByWs = new Map<string, Agent[]>();
  for (const agent of agents) {
    if (agent.archived) continue;
    const list = residentsByWs.get(agent.workspaceId);
    if (list) list.push(agent);
    else residentsByWs.set(agent.workspaceId, [agent]);
  }
  for (const list of residentsByWs.values()) {
    list.sort((a, b) => residentPriority(a) - residentPriority(b) || b.updatedAt - a.updatedAt);
  }

  // Group cross-tree supervisors by target workspaceId, and cross-tree target workspaces by supervisor Agent.
  const supervisorsByWs = new Map<string, Agent[]>();
  const supervisorSeenByWs = new Map<string, Set<string>>();
  const wsById = new Map(workspaces.map((w) => [w.id, w]));
  const relatedWorktreesByAgent = new Map<string, Workspace[]>();
  const relatedSeenByAgent = new Map<string, Set<string>>();

  const linkAgentWorktree = (agent: Agent, ws: Workspace) => {
    if (ws.archived || !ws.worktree || ws.id === agent.workspaceId) return;
    let seen = relatedSeenByAgent.get(agent.id);
    if (!seen) {
      seen = new Set();
      relatedSeenByAgent.set(agent.id, seen);
    }
    if (seen.has(ws.id)) return;
    seen.add(ws.id);
    const list = relatedWorktreesByAgent.get(agent.id);
    if (list) list.push(ws);
    else relatedWorktreesByAgent.set(agent.id, [ws]);
  };

  for (const asgn of assignments ?? []) {
    if (asgn.status === "cancelled" || asgn.scope === "same-workspace") continue;
    const from = resolveAgent(asgn.fromAgent.agentId);
    if (!from) continue;
    const targetWsId = asgn.toAgent?.workspaceId ?? asgn.targetWorkspaceId;
    if (!targetWsId) continue;
    const targetWs = wsById.get(targetWsId);
    if (targetWs) linkAgentWorktree(from, targetWs);
    let seen = supervisorSeenByWs.get(targetWsId);
    if (!seen) {
      seen = new Set();
      supervisorSeenByWs.set(targetWsId, seen);
    }
    if (!seen.has(from.id)) {
      seen.add(from.id);
      const list = supervisorsByWs.get(targetWsId);
      if (list) list.push(from);
      else supervisorsByWs.set(targetWsId, [from]);
    }
  }

  // Build WorktreeOwnershipInfo for every non-archived workspace (primarily worktrees, plus any workspace with creator).
  const worktreeInfo = new Map<string, WorktreeOwnershipInfo>();
  for (const ws of workspaces) {
    if (ws.archived) continue;
    // The SDK scopes both IDs. A raw-ID fallback could open a different Host's conversation.
    const creatorAgent = ws.createdByAgentId ? (byId.get(ws.createdByAgentId) ?? null) : null;
    if (creatorAgent) linkAgentWorktree(creatorAgent, ws);

    const residentAgents = residentsByWs.get(ws.id) ?? [];
    const supervisors = supervisorsByWs.get(ws.id) ?? [];
    const clusterKeys = new Set<string>();
    const addCluster = (a: Agent | null) => {
      if (!a) return;
      const ck = clusterOfAgent(a.id);
      if (ck) clusterKeys.add(ck);
    };
    addCluster(creatorAgent);
    for (const a of residentAgents) addCluster(a);
    for (const a of supervisors) addCluster(a);

    worktreeInfo.set(ws.id, {
      workspaceId: ws.id,
      creatorAgent,
      residentAgents,
      supervisors,
      clusterKeys,
    });
  }

  return {
    resolveAgent,
    clusterOfAgent,
    sessionsByAgent,
    relatedWorktreesByAgent,
    worktreeInfo,
  };
}

/** Summarizes an Agent's owned runtime sessions for compact collapsed-row micro-badges. */
export interface OwnedSessionSummary {
  terminals: number;
  browsers: number;
  computers: number;
  attention: boolean;
  error: boolean;
}

export function summarizeOwnedSessions(sessions: readonly RuntimeSessionView[]): OwnedSessionSummary {
  let terminals = 0;
  let browsers = 0;
  let computers = 0;
  let attention = false;
  let error = false;
  for (const s of sessions) {
    if (s.kind === "terminal") terminals += 1;
    else if (s.kind === "browser") browsers += 1;
    else computers += 1;
    if (s.tone === "error") error = true;
    else if (s.needsAttention) attention = true;
  }
  return { terminals, browsers, computers, attention, error };
}

export function formatWorktreeCreator(creator: Agent, t: T): string {
  return creator.archived
    ? t("wt.owner.createdByArchived", { name: creator.title })
    : t("wt.owner.createdBy", { name: creator.title });
}

/** Formats a rich full-name tooltip describing a Worktree's creator, resident Agents, and supervisors. */
export function formatWorktreeOwnershipTooltip(info: WorktreeOwnershipInfo | undefined, t: T): string | null {
  if (!info) return null;
  const parts: string[] = [];
  if (info.creatorAgent) parts.push(formatWorktreeCreator(info.creatorAgent, t));
  const creatorIsSoleResident =
    info.residentAgents.length === 1 && info.residentAgents[0]?.id === info.creatorAgent?.id;
  if (info.residentAgents.length > 0 && !creatorIsSoleResident) {
    const names = info.residentAgents
      .slice(0, 3)
      .map((a) => a.title)
      .join(", ");
    const suffix = info.residentAgents.length > 3 ? ` +${info.residentAgents.length - 3}` : "";
    parts.push(t("wt.owner.residents", { names: `${names}${suffix}` }));
  }
  if (info.supervisors.length > 0) {
    const sup = info.supervisors
      .filter((s) => s.id !== info.creatorAgent?.id)
      .slice(0, 2)
      .map((s) => s.title)
      .join(", ");
    if (sup) parts.push(t("wt.owner.supervisedBy", { names: sup }));
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Returns true when two optional constellation cluster sets intersect. */
export function clustersIntersect(
  a: ReadonlySet<string> | string | null | undefined,
  b: ReadonlySet<string> | string | null | undefined,
): boolean {
  if (!a || !b) return false;
  if (typeof a === "string") return typeof b === "string" ? a === b : b.has(a);
  if (typeof b === "string") return a.has(b);
  for (const k of a) {
    if (b.has(k)) return true;
  }
  return false;
}
