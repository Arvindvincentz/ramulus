import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { obj, parseLine, str } from "./json.ts";
import { readTaskFile, type TaskSource } from "./task-files.ts";

const READ_LIMIT = 1024 * 1024;

// Workspace grouping can move the session outside the slug derived from cwd.
// Only follow Kimi's own index into the requested workspace's main agent.
async function mainJournal(home: string, nativeId: string, cwd: string) {
  const root = await realpath(home);
  const index = await readTaskFile(join(root, "session_index.jsonl"), READ_LIMIT, 0);
  if (!index) return null;
  const matches = new Set<string>();
  const lines = index.bytes.toString("utf8").split("\n");
  for (const line of lines.slice(index.start ? 1 : 0)) {
    if (!line.includes(nativeId)) continue;
    const row = parseLine(line);
    if (row?.sessionId !== nativeId || !str(row.sessionDir) || !str(row.workDir)) continue;
    if ((await realpath(str(row.workDir))) !== (await realpath(cwd))) continue;
    const dir = await realpath(str(row.sessionDir));
    if (basename(dir) === nativeId && dirname(dirname(dir)) === join(root, "sessions")) matches.add(dir);
  }
  const [dir] = matches;
  if (matches.size !== 1 || !dir) return null;
  const path = join(dir, "agents", "main", "wire.jsonl");
  return (await realpath(path)) === path ? path : null;
}

/** Track only detached process records paired with a live ACP root tool call.
 * Kimi retains previous runs in the journal, including lost jobs on resume. */
export function kimiTasks(home: string, nativeId: string, cwd: string): TaskSource {
  const calls = new Map<string, string>();
  const active = new Map<string, string>();
  let path: string | null = null;
  let offset = 0;
  let ino: number | undefined;
  return {
    observe(callId) {
      // Kimi's ACP id prefixes the native parentToolCallId with the turn number.
      calls.set(callId.replace(/^\d+:/, ""), callId);
      if (calls.size > 256) calls.delete(calls.keys().next().value ?? "");
    },
    async read() {
      try {
        path ??= await mainJournal(home, nativeId, cwd);
        if (!path) return [];
        const file = await readTaskFile(path, READ_LIMIT, offset);
        if (!file || (ino !== undefined && file.ino !== ino)) {
          active.clear();
          calls.clear();
          offset = 0;
          ino = undefined;
          return [];
        }
        ino = file.ino;
        const { start, bytes } = file;
        // Never splice an incomplete record or keep a task across a gap in the journal.
        if (start !== offset) active.clear();
        const from = start === offset ? 0 : bytes.indexOf(10) + 1;
        const end = bytes.lastIndexOf(10) + 1;
        offset = start + end;
        for (const line of bytes.toString("utf8", from, end).split("\n")) {
          if (!line.includes('"task.started"') && !line.includes('"task.terminated"')) continue;
          const record = parseLine(line);
          if (record?.agentId !== "main") continue;
          const info = obj(record.info);
          const id = str(info.taskId);
          if (info.kind !== "process" || info.detached !== true || !id) continue;
          const callId = calls.get(str(info.parentToolCallId));
          if (record.type === "task.started" && info.status === "running" && callId) active.set(id, callId);
          if (record.type === "task.terminated") active.delete(id);
        }
        return Array.from(active, ([id, callId]) => ({ id, callId }));
      } catch {
        active.clear();
        path = null;
        return [];
      }
    },
  };
}
