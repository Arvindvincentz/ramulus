import type { CompanionMatter, CompanionTurn } from "@ramulus/core";

export const COMPANION_RECENT_TURN_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export function unarchivedCompanionMatters(matters: readonly CompanionMatter[]): CompanionMatter[] {
  return matters.filter((matter) => matter.status !== "archived");
}

export function companionTurnTimestamp(turn: Pick<CompanionTurn, "queuedAt" | "startedAt" | "endedAt">): number {
  return turn.endedAt ?? turn.startedAt ?? turn.queuedAt;
}

/** Keeps the rolling recent window used by both the overview card and its drill-in history page. */
export function recentCompanionTurns(
  turns: readonly CompanionTurn[],
  now = Date.now(),
  days = COMPANION_RECENT_TURN_DAYS,
): CompanionTurn[] {
  const cutoff = now - days * DAY_MS;
  return turns.filter((turn) => companionTurnTimestamp(turn) >= cutoff);
}
