// Claude Code 2.1.341 stream-json attaches tool_use_result to the user frame,
// not the tool_result text block. TaskList is a full snapshot, the others are deltas.
import type { PlanEntry } from "@ramulus/core";
import { arr, type JsonObject, obj, str } from "./json.ts";

function status(value: unknown): PlanEntry["status"] | null {
  if (value === "pending" || value === "in_progress" || value === "completed") return value;
  if (value === "in-progress") return "in_progress";
  if (value === "done") return "completed";
  return null;
}

function extractCreatedTaskId(outputText: string): string {
  const m = /Task\s*#?([^\s:]+)\s+created/i.exec(outputText);
  return m?.[1]?.trim() ?? "";
}

export class ClaudeTaskPlan {
  #tasks = new Map<string, PlanEntry>();

  apply(name: string, input: JsonObject, result: JsonObject, outputText = ""): PlanEntry[] | null {
    if (name === "TaskList" && Array.isArray(result.tasks)) {
      const next = new Map<string, PlanEntry>();
      for (const item of result.tasks) {
        const task = obj(item);
        const id = str(task.id);
        const text = str(task.subject).trim();
        const rawStatus = str(task.status);
        if (
          !id ||
          !text ||
          next.has(id) ||
          rawStatus === "deleted" ||
          rawStatus === "cancelled" ||
          rawStatus === "canceled"
        ) {
          continue;
        }
        const state = status(rawStatus);
        if (!state) continue;
        next.set(id, { text, status: state });
      }
      this.#tasks = next;
    } else if (name === "TaskCreate") {
      const task = obj(result.task);
      const id = str(task.id) || str(result.taskId) || extractCreatedTaskId(outputText);
      const text = str(task.subject).trim() || str(input.subject).trim();
      if (!id || !text) return null;
      const existing = this.#tasks.get(id);
      if (existing && existing.text === text && existing.status === "pending") return null;
      this.#tasks.set(id, { text, status: "pending" });
    } else if (name === "TaskUpdate" && result.success !== false) {
      const resultId = str(result.taskId);
      const inputId = str(input.taskId);
      if (resultId && inputId && resultId !== inputId) return null;
      const id = resultId || inputId;
      if (!id) return null;
      const previous = this.#tasks.get(id);
      const fields = arr(result.updatedFields);
      const change = obj(result.statusChange);
      const deleted =
        (fields.includes("deleted") && change.to === "deleted") ||
        str(change.to) === "deleted" ||
        str(input.status) === "deleted";
      if (deleted) {
        if (!previous) return null;
        this.#tasks.delete(id);
      } else {
        const hasStatusUpdate = fields.includes("status") || change.to !== undefined || input.status !== undefined;
        const state = hasStatusUpdate ? (status(change.to) ?? status(input.status)) : (previous?.status ?? "pending");
        const inputSubject = str(input.subject).trim();
        const resultSubject = str(obj(result.task).subject).trim() || str(result.subject).trim();
        const text = fields.includes("subject")
          ? inputSubject || resultSubject
          : inputSubject || resultSubject || previous?.text || `Task #${id}`;
        if (!state || !text) return null;
        if (previous && state === previous.status && text === previous.text) return null;
        this.#tasks.set(id, { text, status: state });
      }
    } else {
      return null;
    }
    return [...this.#tasks.values()];
  }
}
