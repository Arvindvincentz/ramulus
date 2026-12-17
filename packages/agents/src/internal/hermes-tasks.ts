import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { matchesBirth, processBirths } from "./hermes-processes.ts";
import { obj, str } from "./json.ts";
import { readTaskFile, type TaskSource } from "./task-files.ts";

async function readSnapshot(path: string, limit: number) {
  const file = await readTaskFile(path, limit);
  return file ? JSON.parse(file.bytes.toString("utf8")) : null;
}

function alive(pid: unknown): pid is number {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Hermes ACP is a viewer. The local gateway atomically replaces processes.json
// on background start and exit. Foreign worker handoffs may remain after exit.
// Only an owned registry entry can add a task. PID checks only reject stale rows.
async function running(home: string, nativeId: string) {
  const root = await realpath(home);
  const owner = obj(await readSnapshot(join(root, "gateway.pid"), 16384));
  if (owner.kind !== "hermes-gateway" || owner.hermes_home !== root || !alive(owner.pid)) return [];
  const rows = await readSnapshot(join(root, "processes.json"), 512 * 1024);
  if (!Array.isArray(rows) || rows.length > 512) return [];
  const candidates: { id: string; pid: number; start: unknown }[] = [];
  for (const raw of rows) {
    const row = obj(raw);
    const id = str(row.session_id);
    // Delegates may share the root container's task_id. Require their
    // original owner and the gateway's session context to agree.
    if (
      row.parent_session_id === nativeId &&
      row.owner_task_id === nativeId &&
      row.owner_pid === owner.pid &&
      row.pid_scope === "host" &&
      /^proc_[a-f0-9]{12}$/.test(id) &&
      alive(row.pid)
    )
      candidates.push({ id, pid: row.pid, start: row.host_start_time });
  }
  if (!candidates.length) return [];
  const pids = new Set(candidates.filter((row) => row.start != null).map((row) => row.pid));
  if (owner.start_time != null) pids.add(owner.pid);
  const births = await processBirths([...pids], owner.pidns);
  if (!births || !matchesBirth(births, owner.pid, owner.start_time)) return [];
  const ids = new Set(candidates.filter((row) => matchesBirth(births, row.pid, row.start)).map((row) => row.id));
  return [...ids].sort();
}

export function hermesTasks(home: string, nativeId: string): TaskSource {
  return { read: async () => (await running(home, nativeId)).map((id) => ({ id, callId: null })) };
}
