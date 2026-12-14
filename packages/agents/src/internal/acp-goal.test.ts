import { describe, expect, it } from "vitest";
import {
  acpGoalCommandForAction,
  parseCodeBuddyGoalMeta,
  parseDevinGoalMeta,
  parseGrokGoalUpdate,
} from "./acp-goal.ts";

describe("acp-goal parsers & commands", () => {
  it("parses Grok _x.ai/session/update goal_updated payloads across active, paused, complete, and cleared states", () => {
    const active = parseGrokGoalUpdate(
      {
        sessionUpdate: "goal_updated",
        goal_id: "g-1",
        objective: "Make all CI checks pass",
        phase: "active",
        token_budget: 250_000,
        finished_subagent_tokens: 1200,
        live_subagent_tokens: 340,
        live_turn_count: 3,
        max_turns: 12,
        current_deliverable_title: "Running vitest suite",
        elapsed_seconds: 19,
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_019_000,
      },
      "grok-sess-1",
      null,
    );
    expect(active).toEqual({
      nativeId: "grok-sess-1",
      objective: "Make all CI checks pass",
      status: "active",
      tokensUsed: 1540,
      tokenBudget: 250_000,
      timeUsedSeconds: 19,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_019_000,
      turnsUsed: 3,
      maxTurns: 12,
      progressNote: "Running vitest suite",
      controls: {
        edit: false,
        pause: true,
        resume: true,
        clear: true,
        budget: false,
        refresh: true,
      },
    });

    const paused = parseGrokGoalUpdate(
      {
        sessionUpdate: "goal_updated",
        phase: "paused",
        pause_message: "Waiting for user review",
        finished_subagent_tokens: 1600,
      },
      "grok-sess-1",
      active ?? null,
    );
    expect(paused).toMatchObject({
      nativeId: "grok-sess-1",
      objective: "Make all CI checks pass",
      status: "paused",
      tokensUsed: 1600,
      progressNote: "Waiting for user review",
    });

    const completed = parseGrokGoalUpdate(
      {
        sessionUpdate: "goal_updated",
        phase: "completed",
        result_summary: "All tests green",
      },
      "grok-sess-1",
      paused ?? null,
    );
    expect(completed).toMatchObject({
      status: "complete",
      progressNote: "All tests green",
    });
    expect(completed?.completedAt).toBeTypeOf("number");

    expect(
      parseGrokGoalUpdate({ sessionUpdate: "goal_updated", phase: "cleared" }, "grok-sess-1", completed ?? null),
    ).toBeNull();
    expect(parseGrokGoalUpdate({ sessionUpdate: "goal_updated" }, "grok-sess-1", null)).toBeNull();
    expect(parseGrokGoalUpdate({ unrelated: true }, "grok-sess-1", null)).toBeUndefined();
  });

  it("parses CodeBuddy session_info_update _meta goalStatus, goalProgress, goalResult, and goalRecap frames", () => {
    const running = parseCodeBuddyGoalMeta(
      {
        "codebuddy.ai/goalStatus": {
          kind: "set",
          condition: "Verify build and fix lint",
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_011_000,
        },
      },
      "cb-1",
      null,
      1_700_000_011_000,
    );
    expect(running).toEqual({
      nativeId: "cb-1",
      objective: "Verify build and fix lint",
      status: "active",
      tokensUsed: 0,
      tokenBudget: null,
      timeUsedSeconds: 11,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_011_000,
      controls: {
        edit: true,
        pause: true,
        resume: true,
        clear: true,
        budget: false,
        refresh: false,
      },
    });

    const progressed = parseCodeBuddyGoalMeta(
      {
        "codebuddy.ai/goalProgress": {
          condition: "Verify build and fix lint",
          turnCount: 2,
          reason: "Fixing biome warnings",
        },
      },
      "cb-1",
      running ?? null,
      1_700_000_014_000,
    );
    expect(progressed).toMatchObject({
      status: "active",
      turnsUsed: 2,
      progressNote: "Fixing biome warnings",
      timeUsedSeconds: 14,
    });

    const paused = parseCodeBuddyGoalMeta(
      { "codebuddy.ai/goalStatus": { kind: "paused", condition: "Verify build and fix lint" } },
      "cb-1",
      progressed ?? null,
      1_700_000_016_000,
    );
    expect(paused).toMatchObject({
      objective: "Verify build and fix lint",
      status: "paused",
    });

    const achieved = parseCodeBuddyGoalMeta(
      {
        "codebuddy.ai/goalResult": {
          ok: true,
          condition: "Verify build and fix lint",
          durationMs: 18_000,
          tokenDelta: 800,
          turnCount: 3,
          reason: "Build clean",
        },
      },
      "cb-1",
      paused ?? null,
      1_700_000_018_000,
    );
    expect(achieved).toMatchObject({
      status: "complete",
      tokensUsed: 800,
      timeUsedSeconds: 18,
      turnsUsed: 3,
      progressNote: "Build clean",
    });

    const recap = parseCodeBuddyGoalMeta(
      {
        "codebuddy.ai/goalRecap": {
          active: {
            condition: "Replayed objective",
            paused: true,
            createdAt: 1_700_000_000_000,
            turnCount: 4,
          },
        },
      },
      "cb-1",
      null,
      1_700_000_020_000,
    );
    expect(recap).toMatchObject({
      objective: "Replayed objective",
      status: "paused",
      turnsUsed: 4,
    });

    expect(
      parseCodeBuddyGoalMeta({ "codebuddy.ai/goalStatus": { kind: "cleared" } }, "cb-1", achieved ?? null),
    ).toBeNull();
    expect(parseCodeBuddyGoalMeta({ unrelated: 1 }, "cb-1", null)).toBeUndefined();
  });

  it("parses Devin _meta['cognition.ai/goal'] payloads and rejects unrelated meta", () => {
    const active = parseDevinGoalMeta(
      {
        "cognition.ai/goal": {
          objective: "Upgrade TypeScript to 5.9",
          status: "running",
          tokensUsed: 420,
          tokenBudget: 5000,
          timeUsedSeconds: 6,
          step: "Updating tsconfig",
        },
      },
      "devin-1",
      null,
    );
    expect(active).toMatchObject({
      nativeId: "devin-1",
      objective: "Upgrade TypeScript to 5.9",
      status: "active",
      tokensUsed: 420,
      tokenBudget: 5000,
      timeUsedSeconds: 6,
      progressNote: "Updating tsconfig",
      controls: {
        edit: false,
        pause: true,
        resume: true,
        clear: true,
        budget: false,
        refresh: false,
      },
    });

    expect(parseDevinGoalMeta({ "cognition.ai/goal": null }, "devin-1", active ?? null)).toBeNull();
    expect(parseDevinGoalMeta({ other: "x" }, "devin-1", active ?? null)).toBeUndefined();
  });

  it("maps only natively supported actions to ACP slash commands", () => {
    expect(acpGoalCommandForAction("grok", { kind: "pause" })).toBe("/goal pause");
    expect(acpGoalCommandForAction("grok", { kind: "resume" })).toBe("/goal resume");
    expect(acpGoalCommandForAction("grok", { kind: "clear" })).toBe("/goal clear");
    expect(acpGoalCommandForAction("grok", { kind: "refresh" })).toBe("/goal status");
    expect(acpGoalCommandForAction("grok", { kind: "edit", objective: "x" })).toBeNull();

    expect(acpGoalCommandForAction("codebuddy", { kind: "pause" })).toBe("/goal pause");
    expect(acpGoalCommandForAction("codebuddy", { kind: "refresh" })).toBeNull();

    expect(acpGoalCommandForAction("devin", { kind: "clear" })).toBe("/goal clear");
    expect(acpGoalCommandForAction("devin", { kind: "budget", tokenBudget: 1000 })).toBeNull();

    expect(acpGoalCommandForAction("goose", { kind: "pause" })).toBeNull();
  });
});
