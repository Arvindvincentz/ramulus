import { type CommandOf, type LibraryEntry, type NativeSyncStatus, resolveLibraryTarget } from "@ramulus/core";
import { type LibraryAgent, targetEligibility } from "./target-catalog.ts";

export type Assignment = CommandOf<"library.assign">["changes"][number];

export function rowChanges(
  entry: LibraryEntry,
  agents: ReadonlyMap<string, LibraryAgent>,
  workspaceId: string | null,
  status: NativeSyncStatus | null | undefined,
  enabled: boolean,
) {
  const changes: Assignment[] = [];
  if (entry.disabled || entry.offHere || entry.resource.kind === "suite") return changes;
  for (const agent of agents.values()) {
    if (enabled && targetEligibility(agent, entry.resource, workspaceId, status)) continue;
    if (resolveLibraryTarget(entry, workspaceId, agent.id).enabled !== enabled)
      changes.push({ executor: agent.id, enabled });
  }
  if (!enabled)
    for (const id of new Set(entry.targets.map((t) => t.executor))) {
      if (!agents.has(id) && resolveLibraryTarget(entry, workspaceId, id).enabled)
        changes.push({ executor: id, enabled: false });
    }
  return changes;
}

/** One in-flight write per row, followed by the last intent for each touched slot. */
export class AssignmentQueue {
  private queued = new Map<string, Assignment>();
  private running = false;
  private readonly write: (changes: Assignment[]) => Promise<boolean>;
  private readonly finish: () => void;
  constructor(write: (changes: Assignment[]) => Promise<boolean>, finish: () => void) {
    this.write = write;
    this.finish = finish;
  }
  async push(changes: Assignment[]) {
    for (const change of changes) this.queued.set(change.executor, change);
    if (this.running) return;
    this.running = true;
    try {
      while (this.queued.size) {
        const batch = Array.from(this.queued.values()).slice(0, 256);
        for (const item of batch) this.queued.delete(item.executor);
        if (!(await this.write(batch))) break;
      }
    } finally {
      this.queued.clear();
      this.running = false;
      this.finish();
    }
  }
}
