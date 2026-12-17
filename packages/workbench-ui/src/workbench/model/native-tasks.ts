import type { Agent, Item } from "@ramulus/core";

export interface Task {
  key: string;
  title: string;
  itemId?: string | undefined;
}

// The active native list can outlive the originating turn. Never promote a
// tool result or a command's output text into evidence of a running process.
export function taskCandidates(agent: Agent, items: readonly Item[]): Task[] {
  const tasks: Task[] = [];
  const native = agent.nativeTasks?.nativeId === agent.nativeRef?.nativeId ? agent.nativeTasks?.tasks : undefined;
  if (!native?.length) return tasks;

  // Only match calls identified by the session. Time, tool arguments and
  // terminal output cannot establish that a process is running in the background.
  const linked = new Set(native.flatMap((task) => (task.callId ? [task.callId] : [])));
  const calls = new Map<string, { id: string; title: string }>();
  for (let i = items.length - 1; i >= 0 && linked.size; i--) {
    const item = items[i];
    if (item?.kind !== "tool_call" || item.agentId !== agent.id) continue;
    if (linked.delete(item.callId)) calls.set(item.callId, item);
  }
  for (const task of native) {
    const item = task.callId ? calls.get(task.callId) : undefined;
    tasks.push({ key: `native:${task.id}`, title: item?.title || task.id, itemId: item?.id });
  }
  return tasks;
}
