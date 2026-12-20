import type { CompanionMatter, CompanionTurn } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  COMPANION_RECENT_TURN_DAYS,
  companionTurnTimestamp,
  recentCompanionTurns,
  unarchivedCompanionMatters,
} from "./companion-panel-model.ts";

const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);

function turn(turnId: string, at: number, overrides: Partial<CompanionTurn> = {}): CompanionTurn {
  return {
    turnId,
    companionId: "companion-1",
    priority: "P0",
    sourceKind: "chat",
    triggerId: null,
    triggerRunId: null,
    untrustedSource: false,
    grantCap: null,
    status: "completed",
    publicDelivery: "published",
    silenceReason: null,
    executor: "codex",
    model: null,
    nativeSessionId: null,
    sessionResetReason: null,
    runtimeRevision: null,
    memoryRevision: null,
    inputPreview: turnId,
    traceRelPath: null,
    toolCount: 0,
    error: null,
    queuedAt: at,
    startedAt: at,
    endedAt: at,
    ...overrides,
  };
}

describe("Companion panel view models", () => {
  it("excludes archived matters while keeping resolved, unarchived matters addressable", () => {
    const matters = [
      { matterId: "active", status: "active" },
      { matterId: "resolved", status: "resolved" },
      { matterId: "archived", status: "archived" },
    ] as CompanionMatter[];

    expect(unarchivedCompanionMatters(matters).map((matter) => matter.matterId)).toEqual(["active", "resolved"]);
  });

  it("uses the latest available turn timestamp and keeps a rolling seven-day window", () => {
    expect(companionTurnTimestamp(turn("queued", NOW, { startedAt: null, endedAt: null }))).toBe(NOW);
    expect(companionTurnTimestamp(turn("started", NOW, { endedAt: null }))).toBe(NOW);
    expect(companionTurnTimestamp(turn("ended", NOW, { endedAt: NOW + 1 }))).toBe(NOW + 1);

    const recent = turn("recent", NOW - 6 * 24 * 60 * 60 * 1000);
    const boundary = turn("boundary", NOW - COMPANION_RECENT_TURN_DAYS * 24 * 60 * 60 * 1000);
    const old = turn("old", NOW - 8 * 24 * 60 * 60 * 1000);

    expect(recentCompanionTurns([recent, boundary, old], NOW).map((item) => item.turnId)).toEqual([
      "recent",
      "boundary",
    ]);
  });
});
