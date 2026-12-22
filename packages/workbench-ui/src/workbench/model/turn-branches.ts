import type { Agent, Item, ItemOf, Turn } from "@ramulus/core";
import type { TurnBranchInfo } from "../Thread.tsx";

// Session registry tracking Turn-1 edit sibling groups (where no prior turn exists for `agent.fork`).
const MAX_TURN1_SIBLING_ENTRIES = 128;
const turn1SiblingGroups = new Map<string, string[]>();

export function recordTurn1Sibling(existingAgentId: string, newAgentId: string): void {
  const group = turn1SiblingGroups.get(existingAgentId) ?? [existingAgentId];
  if (!group.includes(newAgentId)) group.push(newAgentId);
  for (const id of group) {
    turn1SiblingGroups.delete(id);
    turn1SiblingGroups.set(id, group);
  }
  while (turn1SiblingGroups.size > MAX_TURN1_SIBLING_ENTRIES) {
    const oldest = turn1SiblingGroups.keys().next().value;
    if (oldest === undefined) break;
    turn1SiblingGroups.delete(oldest);
  }
}

export function getTurn1Siblings(agentId: string): readonly string[] {
  return turn1SiblingGroups.get(agentId) ?? [];
}

function isVersionBranchFork(agent: Agent): boolean {
  return agent.forkReason === "edit_resend";
}

/**
 * Derives per-turn `< 1 / N >` sibling version switcher state strictly from Edit & Resend
 * branches (`forkReason === "edit_resend"`) plus Turn-1 sibling edits.
 * Standalone conversation forks (`forkReason === "fork"` or legacy unmarked forks) stay independent.
 */
export function deriveTurnBranches(input: {
  agent: Agent;
  allAgents: readonly Agent[];
  turns: readonly Turn[];
  items: readonly Item[];
  conversations?: Readonly<Record<string, { turns: readonly Turn[] } | undefined>> | undefined;
  turn1Siblings?: readonly string[] | undefined;
}): Map<string, TurnBranchInfo> {
  const { agent, allAgents, turns, items, conversations, turn1Siblings } = input;
  const result = new Map<string, TurnBranchInfo>();
  const realTurns = [...turns].filter((tr) => tr.index > 0).sort((a, b) => a.index - b.index);
  if (realTurns.length === 0) return result;

  const visibleAgents = allAgents.filter((a) => !a.archived || a.id === agent.id);
  const byId = new Map(visibleAgents.map((a) => [a.id, a]));

  const setBranch = (turnId: string, branchIds: readonly string[]) => {
    const unique = [...new Set(branchIds)].filter((id) => byId.has(id));
    if (unique.length < 2) return;
    const idx = unique.indexOf(agent.id);
    if (idx < 0) return;
    const existing = result.get(turnId);
    if (existing && existing.total >= unique.length) return;
    result.set(turnId, {
      current: idx + 1,
      total: unique.length,
      prevAgentId: idx > 0 ? (unique[idx - 1] ?? null) : null,
      nextAgentId: idx + 1 < unique.length ? (unique[idx + 1] ?? null) : null,
      branchIds: unique,
    });
  };

  // 1. Turn-1 sibling group (when Turn 1 was edited into a fresh sibling agent).
  if (turn1Siblings && turn1Siblings.length >= 2 && realTurns[0]) {
    setBranch(realTurns[0].id, turn1Siblings);
  }

  // 2. Edit version branches forked directly FROM this agent, grouped by `forkSourceTurnId`.
  const childGroups = new Map<string, Agent[]>();
  for (const candidate of visibleAgents) {
    if (candidate.forkOf !== agent.id || candidate.id === agent.id) continue;
    if (!isVersionBranchFork(candidate)) continue;
    const key = candidate.forkSourceTurnId ?? "__head__";
    const list = childGroups.get(key);
    if (list) list.push(candidate);
    else childGroups.set(key, [candidate]);
  }
  for (const [sourceTurnKey, children] of childGroups) {
    children.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    let targetTurn: Turn | undefined;
    if (sourceTurnKey === "__head__") {
      targetTurn = realTurns.at(-1);
    } else {
      const srcIdx = realTurns.findIndex((tr) => tr.id === sourceTurnKey);
      if (srcIdx >= 0) targetTurn = realTurns[srcIdx + 1] ?? realTurns[srcIdx];
    }
    if (targetTurn) {
      setBranch(targetTurn.id, [agent.id, ...children.map((c) => c.id)]);
    }
  }

  // 3. When this agent itself is an edit version branch, group with parent + siblings at the same turn.
  if (agent.forkOf && isVersionBranchFork(agent)) {
    const parentAgent = byId.get(agent.forkOf);
    const samePointSiblings = visibleAgents
      .filter(
        (candidate) =>
          candidate.forkOf === agent.forkOf &&
          isVersionBranchFork(candidate) &&
          (candidate.forkSourceTurnId ?? null) === (agent.forkSourceTurnId ?? null),
      )
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const orderedIds = [...(parentAgent ? [parentAgent.id] : []), ...samePointSiblings.map((s) => s.id)];
    if (orderedIds.length >= 2) {
      let targetTurn: Turn | undefined;
      if (agent.forkMode === "context_carry") {
        targetTurn = realTurns[0];
      } else {
        const marker = items.find((it): it is ItemOf<"fork_marker"> => it.kind === "fork_marker");
        if (marker) {
          const markerTurnIdx = realTurns.findIndex((tr) => tr.id === marker.turnId);
          if (markerTurnIdx >= 0) {
            targetTurn = realTurns[markerTurnIdx + 1] ?? realTurns[markerTurnIdx];
          }
        }
        if (!targetTurn && agent.pendingNativeFork?.capturedTurnCount != null) {
          targetTurn = realTurns[agent.pendingNativeFork.capturedTurnCount] ?? realTurns.at(-1);
        }
        if (!targetTurn && agent.forkSourceTurnId && parentAgent) {
          const parentTurns = conversations?.[parentAgent.id]?.turns;
          const srcTurn = parentTurns?.find((tr) => tr.id === agent.forkSourceTurnId);
          if (srcTurn) {
            targetTurn =
              realTurns.find((tr) => tr.index === srcTurn.index + 1) ??
              realTurns.find((tr) => tr.index === srcTurn.index);
          }
        }
        if (!targetTurn) {
          targetTurn = realTurns.at(-1) ?? realTurns[0];
        }
      }
      if (targetTurn) {
        setBranch(targetTurn.id, orderedIds);
      }
    }
  }

  return result;
}
