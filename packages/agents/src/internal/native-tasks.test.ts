import type { AgentEvent } from "@ramulus/core";
import { expect, it } from "vitest";
import { NativeTaskList } from "./native-tasks.ts";

it("merges OMP partial job snapshots once per frame and ignores late progress until the next prompt", () => {
  const events: AgentEvent[] = [];
  const tasks = new NativeTaskList(
    () => "root",
    (event) => events.push(event),
  );
  const shells = {
    details: {
      backgroundJobs: [
        { id: "a", token: 1, label: "watch" },
        { id: "b", token: 2, label: "build" },
      ],
    },
  };
  tasks.ompResult("shell", shells);
  tasks.ompResult("wait", {
    details: {
      op: "wait",
      jobs: [
        { type: "bash", id: "a", status: "completed" },
        { type: "eval", id: "c", status: "running" },
        { type: "task", id: "agent", status: "running" },
      ],
    },
  });
  tasks.ompResult("shell", shells);
  tasks.ompResult("old", { details: { async: { type: "bash", jobId: "a", state: "running" } } });
  tasks.ompResult("eval", { details: { async: { type: "eval", jobId: "c", state: "running" } } });
  tasks.clear();
  tasks.ompResult("new", { details: { async: { type: "bash", jobId: "a", state: "running" } } });
  expect(events).toMatchObject([
    {
      tasks: [
        { id: "a", callId: "shell" },
        { id: "b", callId: "shell" },
      ],
    },
    {
      tasks: [
        { id: "b", callId: "shell" },
        { id: "c", callId: null },
      ],
    },
    {
      tasks: [
        { id: "b", callId: "shell" },
        { id: "c", callId: "eval" },
      ],
    },
    { tasks: [] },
    { tasks: [{ id: "a", callId: "new" }] },
  ]);
});
