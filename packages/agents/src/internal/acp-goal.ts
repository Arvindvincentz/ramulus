// Native ACP structured goal state parsers & action command builders for verified runtimes:
// - Grok Build (`_x.ai/session/update` `goal_updated`)
// - CodeBuddy (`session_info_update` `_meta["codebuddy.ai/goalStatus" | "goalProgress" | "goalResult" | "goalRecap"]`)
// - Devin (`_meta["cognition.ai/goal"]` on `session/update` or `session/prompt` response)
import { NativeGoal, type NativeGoalAction, type NativeGoalControls } from "@ramulus/core";
import { type JsonObject, num, obj, str } from "./json.ts";

const GROK_CONTROLS: NativeGoalControls = {
  edit: false,
  pause: true,
  resume: true,
  clear: true,
  budget: false,
  refresh: true,
};

const CODEBUDDY_CONTROLS: NativeGoalControls = {
  edit: true,
  pause: true,
  resume: true,
  clear: true,
  budget: false,
  refresh: false,
};

const DEVIN_CONTROLS: NativeGoalControls = {
  edit: false,
  pause: true,
  resume: true,
  clear: true,
  budget: false,
  refresh: false,
};

function toEpochMs(raw: unknown): number | undefined {
  const n = num(raw);
  if (n === null || n <= 0) return undefined;
  return Math.floor(n < 1e12 ? n * 1000 : n);
}

function nonNegInt(raw: unknown): number | undefined {
  const n = num(raw);
  if (n === null || n < 0) return undefined;
  return Math.floor(n);
}

function posIntOrNull(raw: unknown): number | null {
  const n = num(raw);
  if (n === null || n <= 0) return null;
  return Math.floor(n);
}

function trimNote(raw: unknown): string | null | undefined {
  const s = str(raw).trim();
  if (!s) return undefined;
  return s.length > 500 ? `${s.slice(0, 497)}...` : s;
}

function normalizeGoalStatus(raw: unknown): NativeGoal["status"] | "cleared" | undefined {
  const s = str(raw).trim().toLowerCase();
  if (!s) return undefined;
  if (s === "cleared" || s === "cancelled" || s === "canceled" || s === "none" || s === "no-goal" || s === "off") {
    return "cleared";
  }
  if (
    s === "active" ||
    s === "running" ||
    s === "working" ||
    s === "verifying" ||
    s === "in_progress" ||
    s === "in-progress" ||
    s === "planning" ||
    s === "executing" ||
    s === "set" ||
    s === "started"
  ) {
    return "active";
  }
  if (s === "paused") return "paused";
  if (s === "blocked" || s === "failed" || s === "error") return "blocked";
  if (s === "budget_limited" || s === "budgetlimited" || s === "budget-limited") return "budgetLimited";
  if (s === "usage_limited" || s === "usagelimited" || s === "usage-limited") return "usageLimited";
  if (s === "complete" || s === "completed" || s === "achieved" || s === "done" || s === "met") return "complete";
  return undefined;
}

function finalizeGoal(candidate: Record<string, unknown>): NativeGoal | undefined {
  const parsed = NativeGoal.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

/** MiniMax's ACP extension returns a complete goal snapshot, including its session identity. */
export function parseMiniMaxGoal(raw: unknown, nativeId: string): NativeGoal | null | undefined {
  if (raw === null) return null;
  const goal = obj(raw);
  if (str(goal.sessionId) !== nativeId) return undefined;
  const status = normalizeGoalStatus(goal.status);
  if (!status || status === "cleared") return undefined;
  const updatedAt = toEpochMs(goal.updatedAt);
  return finalizeGoal({
    nativeId,
    objective: str(goal.objective),
    status,
    tokensUsed: goal.tokensUsed,
    tokenBudget: goal.tokenBudget,
    timeUsedSeconds: goal.timeUsedSeconds,
    turnsUsed: goal.turnsUsed,
    createdAt: toEpochMs(goal.createdAt),
    updatedAt,
    ...(status === "complete" && updatedAt ? { completedAt: updatedAt } : {}),
    controls: { edit: true, budget: true, pause: true, resume: true, refresh: true, clear: true },
  });
}

/** Parse Grok Build's `_x.ai/session/update` (`sessionUpdate: "goal_updated"`). */
export function parseGrokGoalUpdate(
  upd: JsonObject,
  nativeId: string,
  prev?: NativeGoal | null,
  now = Date.now(),
): NativeGoal | null | undefined {
  if (str(upd.sessionUpdate) !== "goal_updated") return undefined;
  const statusRaw = upd.status ?? upd.phase ?? upd.state;
  const status = normalizeGoalStatus(statusRaw);
  if (status === "cleared") return null;

  const objective = str(upd.objective).trim() || prev?.objective || "";
  if (!objective) {
    return status === undefined ? null : undefined;
  }

  const createdAt = toEpochMs(upd.created_at ?? upd.createdAt) ?? prev?.createdAt ?? now;
  const updatedAt = toEpochMs(upd.updated_at ?? upd.updatedAt) ?? now;
  const finishedSub = nonNegInt(upd.finished_subagent_tokens) ?? 0;
  const liveSub = nonNegInt(upd.live_subagent_tokens) ?? 0;
  const explicitTokens = nonNegInt(upd.tokens_used ?? upd.tokensUsed ?? upd.total_tokens);
  const tokensUsed = explicitTokens ?? (finishedSub + liveSub > 0 ? finishedSub + liveSub : (prev?.tokensUsed ?? 0));
  const tokenBudget =
    "token_budget" in upd || "tokenBudget" in upd
      ? posIntOrNull(upd.token_budget ?? upd.tokenBudget)
      : (prev?.tokenBudget ?? null);

  const explicitSecs = nonNegInt(upd.time_used_seconds ?? upd.timeUsedSeconds ?? upd.elapsed_seconds);
  const timeUsedSeconds =
    explicitSecs ??
    (prev?.timeUsedSeconds !== undefined && status !== "active"
      ? prev.timeUsedSeconds
      : Math.max(prev?.timeUsedSeconds ?? 0, Math.floor(Math.max(0, updatedAt - createdAt) / 1000)));

  const turnsUsed =
    nonNegInt(upd.live_turn_count ?? upd.total_worker_rounds ?? upd.turns_used ?? upd.turnsUsed) ?? prev?.turnsUsed;
  const maxTurns = nonNegInt(upd.max_turns ?? upd.maxTurns) ?? prev?.maxTurns;
  const progressNote =
    trimNote(upd.result_summary) ??
    trimNote(upd.pause_message) ??
    trimNote(upd.current_deliverable_title) ??
    prev?.progressNote ??
    null;

  return finalizeGoal({
    nativeId,
    objective,
    status: status ?? prev?.status ?? "active",
    tokensUsed,
    tokenBudget,
    timeUsedSeconds,
    createdAt,
    updatedAt,
    ...(status === "complete" ? { completedAt: updatedAt } : {}),
    ...(turnsUsed !== undefined ? { turnsUsed } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(progressNote ? { progressNote } : {}),
    controls: GROK_CONTROLS,
  });
}

/** Parse CodeBuddy's `session_info_update` `_meta` goal notifications (`goalStatus`, `goalProgress`, `goalResult`, `goalRecap`). */
export function parseCodeBuddyGoalMeta(
  meta: JsonObject,
  nativeId: string,
  prev?: NativeGoal | null,
  now = Date.now(),
): NativeGoal | null | undefined {
  if ("codebuddy.ai/goalStatus" in meta) {
    const gs = obj(meta["codebuddy.ai/goalStatus"]);
    const kind = str(gs.kind).trim().toLowerCase();
    if (kind === "cleared" || kind === "no-goal") return null;
    const objective = str(gs.condition ?? gs.objective).trim() || prev?.objective || "";
    if (!objective) return undefined;
    const status = kind === "paused" ? "paused" : (normalizeGoalStatus(kind) ?? "active");
    if (status === "cleared") return null;
    const createdAt = toEpochMs(gs.createdAt) ?? prev?.createdAt ?? now;
    const updatedAt = toEpochMs(gs.pausedAt ?? gs.updatedAt) ?? now;
    const timeUsedSeconds =
      prev?.objective === objective
        ? Math.max(prev.timeUsedSeconds, Math.floor(Math.max(0, updatedAt - createdAt) / 1000))
        : Math.floor(Math.max(0, updatedAt - createdAt) / 1000);
    return finalizeGoal({
      nativeId,
      objective,
      status,
      tokensUsed: prev?.objective === objective ? prev.tokensUsed : 0,
      tokenBudget: null,
      timeUsedSeconds,
      createdAt,
      updatedAt,
      ...(prev?.objective === objective && prev.turnsUsed !== undefined ? { turnsUsed: prev.turnsUsed } : {}),
      controls: CODEBUDDY_CONTROLS,
    });
  }

  if ("codebuddy.ai/goalProgress" in meta) {
    const gp = obj(meta["codebuddy.ai/goalProgress"]);
    const objective = str(gp.condition ?? gp.objective).trim() || prev?.objective || "";
    if (!objective) return undefined;
    const createdAt = toEpochMs(gp.createdAt) ?? prev?.createdAt ?? now;
    const updatedAt = now;
    const turnsUsed = nonNegInt(gp.turnCount) ?? prev?.turnsUsed;
    const progressNote = trimNote(gp.reason) ?? prev?.progressNote ?? null;
    return finalizeGoal({
      nativeId,
      objective,
      status: prev?.status === "paused" ? "paused" : "active",
      tokensUsed: prev?.tokensUsed ?? 0,
      tokenBudget: prev?.tokenBudget ?? null,
      timeUsedSeconds: Math.max(prev?.timeUsedSeconds ?? 0, Math.floor(Math.max(0, updatedAt - createdAt) / 1000)),
      createdAt,
      updatedAt,
      ...(turnsUsed !== undefined ? { turnsUsed } : {}),
      ...(progressNote ? { progressNote } : {}),
      controls: CODEBUDDY_CONTROLS,
    });
  }

  if ("codebuddy.ai/goalResult" in meta) {
    const gr = obj(meta["codebuddy.ai/goalResult"]);
    const objective = str(gr.condition ?? gr.objective).trim() || prev?.objective || "";
    if (!objective) return undefined;
    const ok = gr.ok === true;
    const durationMs = nonNegInt(gr.durationMs);
    const createdAt = prev?.createdAt ?? (durationMs ? Math.max(0, now - durationMs) : now);
    const timeUsedSeconds =
      durationMs !== undefined
        ? Math.max(0, Math.round(durationMs / 1000))
        : Math.max(prev?.timeUsedSeconds ?? 0, Math.floor(Math.max(0, now - createdAt) / 1000));
    const tokensUsed = nonNegInt(gr.tokenDelta) ?? prev?.tokensUsed ?? 0;
    const turnsUsed = nonNegInt(gr.turnCount) ?? prev?.turnsUsed;
    const progressNote = trimNote(gr.reason) ?? null;
    return finalizeGoal({
      nativeId,
      objective,
      status: ok ? "complete" : "blocked",
      tokensUsed,
      tokenBudget: prev?.tokenBudget ?? null,
      timeUsedSeconds,
      createdAt,
      updatedAt: now,
      ...(ok ? { completedAt: now } : {}),
      ...(turnsUsed !== undefined ? { turnsUsed } : {}),
      ...(progressNote ? { progressNote } : {}),
      controls: CODEBUDDY_CONTROLS,
    });
  }

  if ("codebuddy.ai/goalRecap" in meta) {
    const recap = obj(meta["codebuddy.ai/goalRecap"]);
    const active = recap.active && typeof recap.active === "object" ? obj(recap.active) : null;
    const latest = recap.latest && typeof recap.latest === "object" ? obj(recap.latest) : null;
    const entry = active ?? latest;
    if (!entry) return null;
    const objective = str(entry.condition ?? entry.objective).trim();
    if (!objective) return null;
    const status = active
      ? entry.paused === true || str(entry.status).toLowerCase() === "paused"
        ? "paused"
        : "active"
      : entry.ok === true
        ? "complete"
        : (normalizeGoalStatus(entry.status ?? entry.kind) ?? "blocked");
    if (status === "cleared") return null;
    const createdAt = toEpochMs(entry.createdAt) ?? prev?.createdAt ?? now;
    const durationMs = nonNegInt(entry.durationMs);
    const timeUsedSeconds =
      durationMs !== undefined
        ? Math.max(0, Math.round(durationMs / 1000))
        : Math.floor(Math.max(0, now - createdAt) / 1000);
    return finalizeGoal({
      nativeId,
      objective,
      status,
      tokensUsed: nonNegInt(entry.tokenDelta ?? entry.tokensUsed) ?? prev?.tokensUsed ?? 0,
      tokenBudget: null,
      timeUsedSeconds,
      createdAt,
      updatedAt: toEpochMs(entry.updatedAt ?? entry.pausedAt) ?? now,
      ...(status === "complete" ? { completedAt: now } : {}),
      ...(nonNegInt(entry.turnCount) !== undefined ? { turnsUsed: nonNegInt(entry.turnCount) } : {}),
      ...(trimNote(entry.reason) ? { progressNote: trimNote(entry.reason) } : {}),
      controls: CODEBUDDY_CONTROLS,
    });
  }

  return undefined;
}

/** Parse Devin's `_meta["cognition.ai/goal"]` payload when present on ACP updates or prompt responses. */
export function parseDevinGoalMeta(
  meta: JsonObject,
  nativeId: string,
  prev?: NativeGoal | null,
  now = Date.now(),
): NativeGoal | null | undefined {
  if (!("cognition.ai/goal" in meta)) return undefined;
  const raw = meta["cognition.ai/goal"];
  if (raw === null) return null;
  const g = obj(raw);
  const status = normalizeGoalStatus(g.status ?? g.state);
  if (status === "cleared") return null;
  const objective = str(g.objective ?? g.text ?? g.goal).trim() || prev?.objective || "";
  if (!objective) return undefined;
  const createdAt = toEpochMs(g.createdAt ?? g.created_at) ?? prev?.createdAt ?? now;
  const updatedAt = toEpochMs(g.updatedAt ?? g.updated_at) ?? now;
  const timeUsedSeconds =
    nonNegInt(g.timeUsedSeconds ?? g.time_used_seconds ?? g.durationSeconds) ??
    Math.max(prev?.timeUsedSeconds ?? 0, Math.floor(Math.max(0, updatedAt - createdAt) / 1000));
  return finalizeGoal({
    nativeId,
    objective,
    status: status ?? prev?.status ?? "active",
    tokensUsed: nonNegInt(g.tokensUsed ?? g.tokens_used) ?? prev?.tokensUsed ?? 0,
    tokenBudget:
      "tokenBudget" in g || "token_budget" in g
        ? posIntOrNull(g.tokenBudget ?? g.token_budget)
        : (prev?.tokenBudget ?? null),
    timeUsedSeconds,
    createdAt,
    updatedAt,
    ...(status === "complete" ? { completedAt: updatedAt } : {}),
    ...(trimNote(g.summary ?? g.reason ?? g.step) ? { progressNote: trimNote(g.summary ?? g.reason ?? g.step) } : {}),
    controls: DEVIN_CONTROLS,
  });
}

/** Translate a structured Host `NativeGoalAction` into the verified native slash command for an ACP runtime. */
export function acpGoalCommandForAction(executor: string, action: NativeGoalAction): string | null {
  switch (executor) {
    case "grok":
      switch (action.kind) {
        case "pause":
          return "/goal pause";
        case "resume":
          return "/goal resume";
        case "clear":
          return "/goal clear";
        case "refresh":
          return "/goal status";
        default:
          return null;
      }
    case "codebuddy":
      switch (action.kind) {
        case "pause":
          return "/goal pause";
        case "resume":
          return "/goal resume";
        case "clear":
          return "/goal clear";
        case "edit":
          return `/goal ${action.objective.trim()}`;
        default:
          return null;
      }
    case "devin":
      switch (action.kind) {
        case "pause":
          return "/goal pause";
        case "resume":
          return "/goal resume";
        case "clear":
          return "/goal clear";
        default:
          return null;
      }
    default:
      return null;
  }
}
