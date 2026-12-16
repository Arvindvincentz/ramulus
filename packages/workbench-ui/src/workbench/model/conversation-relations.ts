import type { Agent, Assignment } from "@ramulus/core";
import { resolveParentAgentId } from "../../model/tree.ts";

// A Host refresh may replace the array and its rows without changing a single
// relationship. Check the layout once across panes and retain only a weak link
// to the previous array. Hidden tabs must not pin a retired Host snapshot.
interface Snapshot<T> {
  source: WeakRef<readonly T[]>;
  layout: symbol;
}

const agentSnapshots = new WeakMap<readonly Agent[], Snapshot<Agent>>();
const assignmentSnapshots = new WeakMap<readonly Assignment[], Snapshot<Assignment>>();
const EMPTY: readonly Assignment[] = [];

function snapshot<T>(
  snapshots: WeakMap<readonly T[], Snapshot<T>>,
  rows: readonly T[],
  prior: Snapshot<T> | undefined,
  samePosition: (a: T, b: T) => boolean,
): Snapshot<T> {
  const cached = snapshots.get(rows);
  if (cached) return cached;
  const previous = prior?.source.deref();
  let layout = prior && previous && previous.length === rows.length ? prior.layout : undefined;
  if (previous && layout) {
    for (let i = 0; i < rows.length; i++) {
      const a = rows[i];
      const b = previous[i];
      if (a !== b && (a === undefined || b === undefined || !samePosition(a, b))) {
        layout = undefined;
        break;
      }
    }
  }
  const next = { source: new WeakRef(rows), layout: layout ?? Symbol() };
  snapshots.set(rows, next);
  return next;
}

function sameAgentPosition(a: Agent, b: Agent) {
  return a.id === b.id && a.parentId === b.parentId && a.forkOf === b.forkOf;
}

function sameAssignmentPosition(a: Assignment, b: Assignment) {
  // resolveParentAgentId prefers the latest non-cancelled incoming assignment.
  return (
    a.coordinationId === b.coordinationId &&
    a.fromAgent.agentId === b.fromAgent.agentId &&
    a.toAgent?.agentId === b.toAgent?.agentId &&
    (a.status === "cancelled") === (b.status === "cancelled")
  );
}

function locateRows(agents: readonly Agent[], agentId: string, assignments: readonly Assignment[], hint: number) {
  const current = hint >= 0 && agents[hint]?.id === agentId ? hint : agents.findIndex((a) => a.id === agentId);
  const agent = current < 0 ? undefined : agents[current];
  const parentId = resolveParentAgentId(agent, assignments);
  const forkOf = agent?.forkOf;
  const siblingParent = agent?.parentId;
  const outgoing: number[] = [];
  let assigned: Set<string> | undefined;
  let incoming: Assignment | undefined;
  for (let i = 0; i < assignments.length; i++) {
    const row = assignments[i];
    if (!row) continue;
    if (row.toAgent?.agentId === agentId && row.status !== "cancelled") {
      incoming = row;
    }
    if (row.fromAgent.agentId !== agentId) continue;
    outgoing.push(i);
    if (row.toAgent?.agentId) {
      assigned ??= new Set();
      assigned.add(row.toAgent.agentId);
    }
  }
  let delegatedSiblings: Set<string> | undefined;
  if (incoming?.coordinationId) {
    for (let i = 0; i < assignments.length; i++) {
      const row = assignments[i];
      if (
        row &&
        row.status !== "cancelled" &&
        row.coordinationId === incoming.coordinationId &&
        row.fromAgent.agentId === incoming.fromAgent.agentId &&
        row.toAgent?.agentId
      ) {
        delegatedSiblings ??= new Set();
        delegatedSiblings.add(row.toAgent.agentId);
      }
    }
  }
  let parent = -1;
  let forkSrc = -1;
  const related: number[] = [];
  // Collect in snapshot order. No map of unrelated IDs or final sort is needed.
  for (let i = 0; i < agents.length; i++) {
    const row = agents[i];
    if (!row) continue;
    if (parentId && row.id === parentId) parent = i;
    if (forkOf && row.id === forkOf) forkSrc = i;
    if (
      i === current ||
      row.forkOf === agentId ||
      row.parentId === agentId ||
      (forkOf && (i === forkSrc || row.forkOf === forkOf)) ||
      (siblingParent && row.parentId === siblingParent) ||
      delegatedSiblings?.has(row.id) ||
      assigned?.has(row.id)
    ) {
      related.push(i);
    }
  }
  return { current, parent, forkSrc, related, outgoing, delegatedSiblingIds: delegatedSiblings ?? null };
}

function sameRelatedAgent(p: Agent, n: Agent | undefined): boolean {
  return (
    p === n ||
    (n !== undefined &&
      p.id === n.id &&
      p.title === n.title &&
      p.archived === n.archived &&
      p.state === n.state &&
      p.attention === n.attention &&
      p.forkOf === n.forkOf &&
      p.forkReason === n.forkReason &&
      p.forkSourceTurnId === n.forkSourceTurnId &&
      p.parentId === n.parentId &&
      p.assignmentId === n.assignmentId &&
      p.createdAt === n.createdAt &&
      p.nativeSubagent?.nativeId === n.nativeSubagent?.nativeId)
  );
}

// Reuse derived lists only when all displayed values remain equivalent.
// Always read the current snapshot at these positions, even for a shared layout.
function selectRows<T>(
  rows: readonly T[],
  positions: readonly number[],
  previous: readonly T[] | undefined,
  equal: (prior: T, current: T | undefined) => boolean,
): readonly T[] {
  if (
    previous &&
    positions.length === previous.length &&
    previous.every((p, i) => equal(p, rows[positions[i] ?? -1]))
  ) {
    return previous;
  }
  const selected: T[] = [];
  for (const index of positions) {
    const row = rows[index];
    if (row !== undefined) selected.push(row);
  }
  return selected;
}

interface Relations {
  agent: Agent | undefined;
  parent: Agent | undefined;
  forkSrc: Agent | undefined;
  allAgents: readonly Agent[];
  assignments: readonly Assignment[];
  delegatedSiblingIds: ReadonlySet<string> | null;
}

export function createConversationRelationsSelector(agentId: string) {
  let lastAgents: Snapshot<Agent> | undefined;
  let lastAssignments: Snapshot<Assignment> | undefined;
  let rows: ReturnType<typeof locateRows> | undefined;
  let previous: Relations | undefined;

  return ({
    agents,
    assignments = EMPTY,
  }: {
    agents: readonly Agent[];
    assignments?: readonly Assignment[];
  }): Relations => {
    const nextAgents = snapshot(agentSnapshots, agents, lastAgents, sameAgentPosition);
    const nextAssignments = snapshot(assignmentSnapshots, assignments, lastAssignments, sameAssignmentPosition);
    if (previous && lastAgents === nextAgents && lastAssignments === nextAssignments) return previous;
    if (!rows || lastAgents?.layout !== nextAgents.layout || lastAssignments?.layout !== nextAssignments.layout) {
      rows = locateRows(agents, agentId, assignments, rows?.current ?? -1);
    }
    lastAgents = nextAgents;
    lastAssignments = nextAssignments;
    const agent = rows.current < 0 ? undefined : agents[rows.current];
    const parent = rows.parent < 0 ? undefined : agents[rows.parent];
    const forkSrc = rows.forkSrc < 0 ? undefined : agents[rows.forkSrc];
    const allAgents = selectRows(agents, rows.related, previous?.allAgents, sameRelatedAgent);
    const selected = selectRows(assignments, rows.outgoing, previous?.assignments, Object.is);
    if (
      !previous ||
      agent !== previous.agent ||
      parent !== previous.parent ||
      forkSrc !== previous.forkSrc ||
      allAgents !== previous.allAgents ||
      selected !== previous.assignments ||
      rows.delegatedSiblingIds !== previous.delegatedSiblingIds
    ) {
      previous = {
        agent,
        parent,
        forkSrc,
        allAgents,
        assignments: selected,
        delegatedSiblingIds: rows.delegatedSiblingIds,
      };
    }
    return previous;
  };
}
