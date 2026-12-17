import { describe, expect, it } from "vitest";
import { createFixtureState } from "../../fixtures/fixture-data.ts";
import { taskCandidates } from "./native-tasks.ts";

describe("native task shelf", () => {
  const state = createFixtureState();
  const parent = state.agents.find((a) => a.id === "a-scroll")!;
  const { items } = state.conversations[parent.id]!;
  const cmd = items.find((item) => item.kind === "tool_call" && item.toolKind === "execute")!;
  if (cmd.kind !== "tool_call") throw Error("Expected execute tool");
  const snapshot = { nativeId: parent.nativeRef!.nativeId, tasks: [{ id: "terminal", callId: cmd.callId }] };

  it("deduplicates list and tool signals and respects session ownership after the turn", () => {
    const agent = { ...parent, nativeTasks: snapshot };
    expect(taskCandidates(agent, items)).toMatchObject([{ itemId: cmd.id, title: cmd.title }]);
    expect(taskCandidates(agent, [{ ...cmd, status: "completed" }])).toHaveLength(1);
    expect(taskCandidates({ ...agent, nativeTasks: null }, items)).toEqual([]);
    expect(taskCandidates({ ...agent, nativeRef: null }, items)).toEqual([]);
    expect(taskCandidates(agent, [])).toMatchObject([{ title: "terminal", itemId: undefined }]);
  });

  it("ignores long foreground commands and unconfirmed launch options", () => {
    for (const input of [{ background: true }, { run_in_background: true }, { runInBackground: true }, null]) {
      expect(taskCandidates(parent, [{ ...cmd, input, createdAt: 1, output: "background task started" }])).toEqual([]);
    }
  });

  it("keeps native child activity in its dedicated conversation UI", () => {
    const review = state.agents.find((a) => a.id === "a-review")!;
    expect(taskCandidates(review, state.conversations[review.id]!.items)).toEqual([]);
  });
});
