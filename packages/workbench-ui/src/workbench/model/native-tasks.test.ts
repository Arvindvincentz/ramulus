import { describe, expect, it } from "vitest";
import { createFixtureState } from "../../fixtures/fixture-data.ts";
import { buildEntries, type Entry } from "./entries.ts";
import { sameThreadTasks, threadTasks } from "./native-tasks.ts";

describe("native tasks in the conversation", () => {
  const state = createFixtureState();
  const parent = state.agents.find((a) => a.id === "a-scroll")!;
  const { items, turns } = state.conversations[parent.id]!;
  const cmd = items.find((item) => item.kind === "tool_call" && item.toolKind === "execute")!;
  if (cmd.kind !== "tool_call") throw Error("Expected execute tool");
  const snapshot = { nativeId: parent.nativeRef!.nativeId, tasks: [{ id: "terminal", callId: cmd.callId }] };
  const agent = { ...parent, nativeTasks: snapshot };
  const entries = buildEntries(turns, items);

  it("keeps confirmed jobs on the newest matching call across turn completion and reconnect", () => {
    expect(threadTasks(agent, entries, true)?.byItem.get(cmd.id)).toBe(1);
    const completed: Entry = { k: "tool", id: cmd.id, item: { ...cmd, status: "completed" }, live: false };
    const earlier = { ...completed, id: "earlier", item: { ...completed.item, id: "earlier" } };
    const other = { ...completed, id: "other", item: { ...completed.item, id: "other", agentId: "other" } };
    expect(threadTasks(agent, [earlier, completed, other], false)).toEqual({
      byItem: new Map([[cmd.id, 1]]),
      unlinked: [],
      live: false,
    });
    expect(threadTasks({ ...agent, nativeTasks: null }, entries, true)).toBeUndefined();
    expect(threadTasks({ ...agent, nativeRef: null }, entries, true)).toBeUndefined();
    expect(threadTasks({ ...agent, archived: true }, entries, true)).toBeUndefined();
  });

  it("recognizes equivalent projections so streaming deltas can retain task metadata", () => {
    const first = threadTasks(agent, entries, true);
    const second = threadTasks(agent, entries, true);
    expect(first).not.toBe(second);
    expect(sameThreadTasks(first, second)).toBe(true);
    expect(sameThreadTasks(first, first ? { ...first, live: false } : undefined)).toBe(false);
  });

  it("counts jobs per call and keeps unlinked jobs separate until the call loads", () => {
    const tasks = [...snapshot.tasks, { id: "second", callId: cmd.callId }, { id: "other", callId: null }];
    const multi = { ...agent, nativeTasks: { ...snapshot, tasks } };
    expect(threadTasks(multi, [], true)?.unlinked).toEqual(["terminal", "second", "other"]);
    expect(threadTasks(multi, entries, true)).toEqual({
      byItem: new Map([[cmd.id, 2]]),
      unlinked: ["other"],
      live: true,
    });
  });

  it("ignores long foreground commands and unconfirmed launch options", () => {
    for (const input of [{ background: true }, { run_in_background: true }, { runInBackground: true }, null]) {
      const item = { ...cmd, input, createdAt: 1, output: "background task started" };
      expect(threadTasks({ ...parent, nativeTasks: null }, buildEntries(turns, [item]), true)).toBeUndefined();
    }
  });

  it("keeps native child activity in its dedicated conversation UI", () => {
    const review = state.agents.find((a) => a.id === "a-review")!;
    const conversation = state.conversations[review.id]!;
    expect(threadTasks(review, buildEntries(conversation.turns, conversation.items), true)).toBeUndefined();
  });
});
