import { arr, obj, str } from "./json.ts";
import type { NativeTaskList } from "./native-tasks.ts";

/** These adapters return a process handle before the detached command finishes.
 * Only consume structured results in the current root prompt. The ordinary ACP
 * tool status says nothing about completion of the process behind the handle. */
export function observeAcpProcess(
  tasks: NativeTaskList,
  executor: string,
  callId: string,
  status: string | null,
  rawOutput: unknown,
  tool?: { name?: string | null; title?: string | null; rawInput?: unknown },
) {
  if (!callId || (status !== "completed" && status !== "failed")) return;
  const output = obj(rawOutput);
  if (executor === "opencode") {
    const metadata = obj(output.metadata);
    const id = str(metadata.shellID);
    if (!/^sh_[\w-]+$/.test(id)) return;
    // OpenCode can deliver a synthetic shell notice before the launch result.
    const ended = metadata.source === "shell" && ["completed", "cancelled", "error"].includes(str(metadata.state));
    if (
      ended ||
      metadata.interrupted === true ||
      metadata.status === "completed" ||
      typeof metadata.exit === "number" ||
      metadata.signal ||
      metadata.timeout === true ||
      metadata.killed === true
    ) {
      tasks.finish(id, true);
    } else if (status === "completed" && metadata.status === "running") tasks.start(id, callId);
  } else if (executor === "kilo" && status === "completed") {
    const metadata = obj(output.metadata);
    const id = str(metadata.processID);
    if (!/^bgp[\w-]+$/.test(id)) return;
    const state = str(metadata.status);
    if (["exited", "failed", "stopped"].includes(state)) tasks.finish(id);
    // Status/log queries can see persistent processes from other sessions.
    // Only the originating launch can establish ownership in this prompt.
    const input = obj(tool?.rawInput);
    if (input.action === "start" && !input.inherit && ["starting", "running", "ready"].includes(state)) {
      tasks.start(id, callId);
    }
  } else if (executor === "minimax-code" && status === "completed") {
    const details = obj(output.details);
    if (output.isError === true) return;
    const name = tool?.name || tool?.title;
    if (name === "task_query") {
      // Queries may be filtered or paginated. Only reconcile the rows present.
      for (const entry of details.task ? [details.task] : arr(details.tasks)) {
        const row = obj(entry);
        if (row.kind === "bash" && !row.parent_task_id) miniMaxTask(tasks, row, null);
      }
    } else if (name === "bash" || name === "task_output" || name === "task_stop") {
      miniMaxTask(tasks, details, name === "bash" ? callId : undefined);
    }
  }
}

function miniMaxTask(tasks: NativeTaskList, details: Record<string, unknown>, callId: string | null | undefined) {
  const id = str(details.task_id);
  if (!/^[\w-]+$/.test(id)) return;
  const state = str(details.status);
  if (["succeeded", "failed", "canceled", "lost"].includes(state)) tasks.finish(id);
  else if (callId === null && state === "running") tasks.start(id, null);
  else if (callId && (state === "started" || state === "auto_promoted")) tasks.start(id, callId);
}
