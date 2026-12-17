import type { NativeTasks } from "@ramulus/core";
import { type JsonObject, obj, str } from "./json.ts";
import { withTimeout } from "./process.ts";

/** Grok's live notifications and task/list use different row shapes. Never forward output or paths. */
export class GrokTasks {
  readonly #sessionId: string;
  readonly #list: () => Promise<JsonObject>;
  readonly #publish: (tasks: NativeTasks) => void;
  #calls = new Map<string, string | null>();
  #revision = 0;
  #reading = false;
  #dirty = false;

  constructor(sessionId: string, list: () => Promise<JsonObject>, publish: (tasks: NativeTasks) => void) {
    this.#sessionId = sessionId;
    this.#list = list;
    this.#publish = publish;
  }

  #replace(next: Map<string, string | null>) {
    if (next.size === this.#calls.size && Array.from(next).every(([id, call]) => this.#calls.get(id) === call)) return;
    this.#calls = next;
    this.#publish({ nativeId: this.#sessionId, tasks: Array.from(next, ([id, callId]) => ({ id, callId })) });
  }

  update(params: JsonObject) {
    if (params.sessionId !== this.#sessionId) return;
    const frame = obj(params.update);
    switch (frame.sessionUpdate) {
      case "task_backgrounded": {
        const id = str(frame.task_id).trim();
        if (!id || frame.monitor_description != null) return;
        this.#revision++;
        const callId = this.#calls.get(id) ?? (str(frame.tool_call_id).trim() || null);
        this.#replace(new Map(this.#calls).set(id, callId));
        break;
      }
      case "task_completed": {
        const task = obj(frame.task_snapshot);
        if (task.completed !== true || (task.owner_session_id != null && task.owner_session_id !== this.#sessionId))
          return;
        const id = str(task.task_id).trim();
        if (!id) return;
        this.#revision++;
        const next = new Map(this.#calls);
        next.delete(id);
        this.#replace(next);
        break;
      }
      case "background_tasks": {
        if (!Array.isArray(frame.tasks) || (frame.truncated !== undefined && typeof frame.truncated !== "boolean"))
          return;
        // Grok caps notifications by byte size. Absence only means removal in a complete snapshot.
        const next = new Map(frame.truncated ? this.#calls : []);
        for (const raw of frame.tasks) {
          const row = obj(raw);
          const id = str(row.task_id).trim();
          if (!id || !["running", "completed", "failed"].includes(str(row.status))) return;
          if (row.kind === "monitor") continue;
          if (row.kind !== "bash") return;
          if (row.status === "running") next.set(id, this.#calls.get(id) ?? null);
          else next.delete(id);
        }
        this.#revision++;
        this.#replace(next);
        if (frame.truncated) void this.refresh();
      }
    }
  }

  /** Read once on resume or truncation. Never let a slow read undo a newer notification. */
  async refresh() {
    if (this.#reading) {
      this.#dirty = true;
      return;
    }
    this.#reading = true;
    const revision = this.#revision;
    try {
      const response = await withTimeout(this.#list(), 3000, "Grok task list");
      const rows = obj(response.result).tasks;
      if (revision !== this.#revision || response.error || !Array.isArray(rows)) return;
      const next = new Map<string, string | null>();
      for (const raw of rows) {
        const row = obj(raw);
        if (row.owner_session_id != null && row.owner_session_id !== this.#sessionId) continue;
        if (row.kind === "monitor" || row.completed === true || row.is_backgrounded === false) continue;
        const id = str(row.task_id).trim();
        if (!id || row.kind !== "bash" || row.is_backgrounded !== true || row.completed !== false) return;
        next.set(id, this.#calls.get(id) ?? null);
      }
      this.#replace(next);
    } catch {
      // Older builds may not expose this extension. Live updates remain authoritative.
    } finally {
      this.#reading = false;
      if (this.#dirty) {
        this.#dirty = false;
        void this.refresh();
      }
    }
  }
}
