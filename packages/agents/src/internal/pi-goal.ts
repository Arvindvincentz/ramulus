// @schovest/pi-goal 0.2.1 persists custom entries. Its setStatus text is presentation only.
// Pi 1.9.1 get_entries returns an append log, including abandoned branches, and the current leaf.
import { NativeGoal, type NativeGoalAction, type NativeGoalControls } from "@ramulus/core";
import { type JsonObject, num, obj, str } from "./json.ts";

const PI_GOAL_CONTROLS: NativeGoalControls = {
  edit: true,
  pause: true,
  resume: true,
  clear: true,
  budget: true,
  refresh: true,
};

function toEpochMs(value: unknown): number | undefined {
  const n = num(value);
  if (n === null || n <= 0) return undefined;
  return Math.floor(n < 1e12 ? n * 1000 : n);
}

/** Build the exact `/goal` extension command string for `@schovest/pi-goal` RPC execution. */
export function formatPiGoalCommand(action: NativeGoalAction, currentObjective?: string | null): string | null {
  switch (action.kind) {
    case "refresh":
      return null;
    case "pause":
      return "/goal pause";
    case "resume":
      return "/goal resume";
    case "clear":
      return "/goal clear";
    case "set": {
      const objText = action.objective.trim();
      if (!objText || objText.length > 4_000) return null;
      if (action.tokenBudget && action.tokenBudget > 0) {
        return `/goal --tokens ${Math.floor(action.tokenBudget)} ${objText}`;
      }
      return `/goal ${objText}`;
    }
    case "edit": {
      const objText = action.objective.trim();
      if (!objText || objText.length > 4_000) return null;
      if (action.tokenBudget && action.tokenBudget > 0) {
        return `/goal edit --tokens ${Math.floor(action.tokenBudget)} ${objText}`;
      }
      return `/goal edit ${objText}`;
    }
    case "budget": {
      const objText = currentObjective?.trim() ?? "";
      if (!objText || !action.tokenBudget || action.tokenBudget <= 0) return null;
      return `/goal edit --tokens ${Math.floor(action.tokenBudget)} ${objText}`;
    }
  }
}

const PI_GOAL_ENTRY_RE = /(?:^|\/)@schovest\/pi-goal\/(?:src|dist)\/index\.(?:ts|js|mjs)$/;

export function isPiGoalCommand(raw: unknown): boolean {
  const command = obj(raw);
  return (
    command.name === "goal" &&
    command.source === "extension" &&
    command.enabled !== false &&
    PI_GOAL_ENTRY_RE.test(str(obj(command.sourceInfo).path).replaceAll("\\", "/"))
  );
}

function parseGoal(data: JsonObject, nativeId: string): NativeGoal | null | undefined {
  if ("queue" in data || "pendingAction" in data) return undefined;
  if (data.goal === null) return null;
  const goal = obj(data.goal);
  const seconds = num(goal.timeUsedSeconds);
  if (
    !str(goal.id).trim() ||
    str(goal.id).trim() !== goal.id ||
    str(goal.text).length > 4000 ||
    seconds === null ||
    seconds < 0 ||
    [goal.startedAt, goal.updatedAt, goal.iteration, goal.baselineTokens].some((n) => num(n) === null)
  )
    return undefined;
  const status =
    goal.status === "usage_limited"
      ? "usageLimited"
      : goal.status === "budget_limited"
        ? "budgetLimited"
        : ["active", "paused", "blocked", "complete"].includes(str(goal.status))
          ? goal.status
          : undefined;
  const createdAt = toEpochMs(goal.startedAt);
  const updatedAt = toEpochMs(goal.updatedAt);
  const parsed = NativeGoal.safeParse({
    nativeId,
    objective: goal.text,
    status,
    tokensUsed: goal.tokensUsed,
    tokenBudget: goal.tokenBudget ?? null,
    timeUsedSeconds: Math.floor(seconds),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(status === "complete" && updatedAt !== undefined ? { completedAt: updatedAt } : {}),
    controls: PI_GOAL_CONTROLS,
  });
  return parsed.success ? parsed.data : undefined;
}

type BranchState = NativeGoal | null | undefined;

/** In append order every entry inherits its parent's projection, including an explicit clear.
 * Keep only the shared projection references, never message bodies or tool results. */
export class PiGoalBranch {
  readonly #entries = new Map<string, BranchState>();
  cursor: string | undefined;

  apply(snapshot: JsonObject, nativeId: string): NativeGoal | null | undefined {
    if (!Array.isArray(snapshot.entries) || (snapshot.leafId !== null && !str(snapshot.leafId))) return undefined;
    const batch = new Map<string, BranchState>();
    for (const raw of snapshot.entries) {
      const entry = obj(raw);
      const id = str(entry.id);
      const parentId = entry.parentId === null ? null : str(entry.parentId);
      if (!id || parentId === "" || batch.has(id) || this.#entries.has(id)) return undefined;
      if (parentId && !batch.has(parentId) && !this.#entries.has(parentId)) return undefined;
      const inherited =
        parentId === null ? null : batch.has(parentId) ? batch.get(parentId) : this.#entries.get(parentId);
      batch.set(
        id,
        entry.type === "custom" && entry.customType === "goal-state" ? parseGoal(obj(entry.data), nativeId) : inherited,
      );
    }
    const leafId = snapshot.leafId === null ? null : str(snapshot.leafId);
    if (leafId && !batch.has(leafId) && !this.#entries.has(leafId)) return undefined;
    for (const [id, state] of batch) {
      this.#entries.set(id, state);
      this.cursor = id;
    }
    return leafId === null ? null : this.#entries.get(leafId);
  }
}
