import type { Agent } from "@ramulus/core";
import type { Entry, ToolCallItem } from "./entries.ts";

export interface ThreadTasks {
  byItem: ReadonlyMap<string, number>;
  unlinked: string[];
  live: boolean;
}

export function sameThreadTasks(previous: ThreadTasks | undefined, next: ThreadTasks | undefined): boolean {
  if (previous === next) return true;
  if (!previous || !next || previous.live !== next.live || previous.byItem.size !== next.byItem.size) return false;
  for (const [itemId, count] of previous.byItem) {
    if (next.byItem.get(itemId) !== count) return false;
  }
  if (previous.unlinked.length !== next.unlinked.length) return false;
  for (let i = 0; i < previous.unlinked.length; i++) {
    if (previous.unlinked[i] !== next.unlinked[i]) return false;
  }
  return true;
}

// A native task can outlive its call and turn. Match the newest rendered call
// in this session, leaving unloaded or suppressed calls out of unrelated turns.
export function threadTasks(agent: Agent, entries: readonly Entry[], live: boolean): ThreadTasks | undefined {
  const snapshot = agent.nativeTasks;
  if (agent.archived || !snapshot?.tasks.length || snapshot.nativeId !== agent.nativeRef?.nativeId) return;

  const pending = new Set(snapshot.tasks.flatMap((task) => (task.callId ? [task.callId] : [])));
  const calls = new Map<string, string>();
  function match(item: ToolCallItem) {
    if (item.agentId === agent.id && pending.delete(item.callId)) calls.set(item.callId, item.id);
  }
  for (let i = entries.length - 1; i >= 0 && pending.size; i--) {
    const entry = entries[i];
    if (entry?.k === "tool") match(entry.item);
    if (entry?.k !== "process") continue;
    for (let j = entry.steps.length - 1; j >= 0 && pending.size; j--) {
      const step = entry.steps[j];
      if (step?.k === "tool") match(step.item);
    }
  }
  const byItem = new Map<string, number>();
  const unlinked: string[] = [];
  for (const task of snapshot.tasks) {
    const id = task.callId && calls.get(task.callId);
    if (id) byItem.set(id, (byItem.get(id) ?? 0) + 1);
    else unlinked.push(task.id);
  }
  return { byItem, unlinked, live };
}
