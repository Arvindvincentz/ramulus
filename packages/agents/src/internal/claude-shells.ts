import type { NativeTasks } from "@ramulus/core";
import { type JsonObject, obj, str } from "./json.ts";

interface Shell {
  run: string;
  callId: string | null;
  background: boolean;
}

function rootShell(row: JsonObject) {
  return (
    row.task_type === "local_bash" && !row.ambient && !row.skip_transcript && !row.parent_task_id && !row.subagent_type
  );
}

// A full list can precede the start frame that supplies the tool link.
// A foreground shell can also be promoted later by a task_updated patch.
export class ClaudeShells {
  #shells = new Map<string, Shell>();
  #last = "[]";

  clear() {
    this.#shells.clear();
    this.#last = "[]";
  }

  endTurn() {
    for (const [id, shell] of this.#shells) if (!shell.background) this.#shells.delete(id);
  }

  #snapshot(rows: unknown[]) {
    const next = new Map<string, Shell>();
    for (const value of rows) {
      const row = obj(value);
      const id = str(row.task_id);
      if (!id || !str(row.task_type)) return;
      if (!rootShell(row) || row.is_backgrounded === false) continue;
      const previous = this.#shells.get(id);
      const run = str(row.run_id);
      const same = !run || !previous?.run || previous.run === run;
      next.set(id, {
        run: run || previous?.run || "",
        callId: same ? (previous?.callId ?? null) : null,
        background: true,
      });
    }
    // A foreground registration is deliberately absent from a background-only list.
    for (const [id, shell] of this.#shells) {
      if (!shell.background && !next.has(id)) next.set(id, shell);
    }
    this.#shells = next;
  }

  apply(frame: JsonObject): NativeTasks["tasks"] | null {
    const id = str(frame.task_id);
    const previous = this.#shells.get(id);
    const run = str(frame.run_id);
    const same = !run || !previous?.run || previous.run === run;
    if (frame.subtype === "background_tasks_changed") {
      if (!Array.isArray(frame.tasks)) return null;
      this.#snapshot(frame.tasks);
    } else if (frame.subtype === "task_started") {
      if (!id || !rootShell(frame)) return null;
      this.#shells.set(id, {
        run: run || previous?.run || "",
        callId: str(frame.tool_use_id) || (same ? (previous?.callId ?? null) : null),
        // A start can supply only the tool link. Keep prior confirmation for
        // the same run, otherwise wait for a background snapshot or promotion.
        background:
          typeof frame.is_backgrounded === "boolean" ? frame.is_backgrounded : same && previous?.background === true,
      });
    } else {
      if (!previous || !same) return null;
      const patch = obj(frame.patch);
      if (frame.subtype === "task_notification" || ["completed", "failed", "killed"].includes(str(patch.status))) {
        this.#shells.delete(id);
      } else if (typeof patch.is_backgrounded === "boolean") {
        previous.background = patch.is_backgrounded;
        if (run) previous.run = run;
      } else return null;
    }

    const tasks: NativeTasks["tasks"] = [];
    for (const [taskId, shell] of this.#shells) {
      if (shell.background) tasks.push({ id: taskId, callId: shell.callId });
    }
    const key = JSON.stringify(tasks);
    if (this.#last === key) return null;
    this.#last = key;
    return tasks;
  }
}
