import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentEvent } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { AgySubagentTracker, parseAgySpawnOutput, parseAgySystemMessage, stripAgyStepHeader } from "./agy-subagents.ts";
import { compactSubagentSummary } from "./subagent-detect.ts";

const cleanupDirs: string[] = [];

afterEach(async () => {
  for (const dir of cleanupDirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempAppData(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ramulus-agy-sub-"));
  cleanupDirs.push(dir);
  return dir;
}

async function writeTranscriptLine(
  appDataPath: string,
  conversationId: string,
  record: Record<string, unknown>,
  fileName: "transcript_full.jsonl" | "transcript.jsonl" = "transcript_full.jsonl",
): Promise<string> {
  const logsDir = join(appDataPath, "brain", conversationId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  const filePath = join(logsDir, fileName);
  await appendFile(filePath, `${JSON.stringify(record)}\n`, "utf8");
  return filePath;
}

function createHarness(appDataPath: string, cwd = "/repo") {
  const events: AgentEvent[] = [];
  const active = new Map<string, boolean>();
  const tracker = new AgySubagentTracker({
    appDataPath,
    cwd,
    pollMs: 15,
    maxPollMs: 40,
    turnEndFlushTimeoutMs: 500,
    turnEndRetryMs: 30,
    callbacks: {
      emit: (ev) => events.push(ev),
      ensureSubagent: (subagentId, opts) => {
        active.set(subagentId, true);
        events.push({
          type: "subagent.started",
          subagentId,
          parentToolCallId: opts.parentToolCallId ?? null,
          ...(opts.parentSubagentId ? { parentSubagentId: opts.parentSubagentId } : {}),
          title: opts.title ?? "Subagent",
          ...(opts.role ? { role: opts.role } : {}),
          ...(opts.prompt ? { prompt: opts.prompt } : {}),
          ...(opts.model ? { model: opts.model } : {}),
          ...(opts.background ? { background: true } : {}),
        });
      },
      finishSubagent: (subagentId, status, output, title) => {
        if (active.get(subagentId) === false && !output) return;
        active.set(subagentId, false);
        events.push({
          type: "subagent.done",
          subagentId,
          status,
          summary: compactSubagentSummary(output),
          ...(title ? { title } : {}),
          ...(output ? { output } : {}),
        });
      },
      isClosing: () => false,
    },
  });
  return { events, active, tracker };
}

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("Timed out waiting for AGY subagent condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe("agy-subagents helpers", () => {
  it("strips AGY step timestamps and parses system messages & spawn outputs", () => {
    expect(
      stripAgyStepHeader(
        "Created At: 2026-12-06T19:18:37+08:00\nCompleted At: 2026-12-06T19:18:39+08:00\nDuration: 2s\nShowing lines 1-10\n",
      ),
    ).toBe("Showing lines 1-10");

    expect(
      parseAgySystemMessage(
        "The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T11:25:05Z sender=0878f19b-4e99-407d-9649-93c874b61a4b priority=MESSAGE_PRIORITY_HIGH content=# Report\nLine 2\n</SYSTEM_MESSAGE>",
      ),
    ).toEqual({
      sender: "0878f19b-4e99-407d-9649-93c874b61a4b",
      priority: "MESSAGE_PRIORITY_HIGH",
      content: "# Report\nLine 2",
    });

    expect(
      parseAgySpawnOutput(
        'Created At: 2026-12-06T19:17:22+08:00\nCreated the following subagent:\n{\n  "conversationId":  "0878f19b-4e99-407d-9649-93c874b61a4b",\n  "logAbsoluteUri":  "file:///tmp/brain/0878f19b-4e99-407d-9649-93c874b61a4b/.system_generated/logs/transcript.jsonl"\n}',
      ),
    ).toEqual({
      conversationId: "0878f19b-4e99-407d-9649-93c874b61a4b",
      logAbsoluteUri: "file:///tmp/brain/0878f19b-4e99-407d-9649-93c874b61a4b/.system_generated/logs/transcript.jsonl",
    });

    // Rejects path traversal IDs.
    expect(parseAgySpawnOutput('{"conversationId":"../../etc/passwd"}')).toBeNull();
  });
});

describe("AgySubagentTracker", () => {
  it("ignores quoted task notices and notices for another tool or conversation", async () => {
    const dir = await makeTempAppData();
    const parent = "parent-0001";
    const child = "child-0001";
    const { tracker, events } = createHarness(dir);
    const command = { name: "run_command", args: { CommandLine: "cat log" } };
    const note = (id: string) => `Tool is running as a background task with task id: ${id}`;
    const step = (session: string, step_index: number, content: string) =>
      writeTranscriptLine(dir, session, { step_index, source: "MODEL", type: "GENERIC", status: "RUNNING", content });
    try {
      await tracker.attachParent(parent, { seedExisting: false });
      await writeTranscriptLine(dir, parent, {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [command, { name: "invoke_subagent", args: {} }],
      });
      await step(parent, 2, `Command output:\n${note(`${parent}/task-2`)}`);
      await writeTranscriptLine(dir, parent, {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: `Created the following subagent:\n{"conversationId":"${child}"}`,
      });
      await writeTranscriptLine(dir, child, {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [command, { name: "read_file", args: { Path: "log" } }],
      });
      await step(child, 2, note(`${parent}/task-2`));
      await step(child, 3, note(`${child}/task-3`));
      tracker.observeRootCommand("call", "cat log");
      await tracker.flushBeforeTurnEnd({ stopReason: "completed" });
      expect(events.filter((e) => e.type === "tool.started")).toHaveLength(2);
      expect(events.filter((e) => e.type === "tasks.updated" || e.type === "tool.updated")).toEqual([]);
    } finally {
      tracker.dispose();
    }
  });

  it("keeps duplicate root commands separate and accepts stop notices only from the native system", async () => {
    const dir = await makeTempAppData();
    const sid = "parent-0001";
    const { tracker, events } = createHarness(dir);
    const command = { name: "run_command", args: { CommandLine: "sleep 5" } };
    const write = (step_index: number, type: string, content: string, source: string) =>
      writeTranscriptLine(dir, sid, {
        step_index,
        type,
        source,
        status: type === "GENERIC" ? "RUNNING" : "DONE",
        content,
      });
    try {
      await tracker.attachParent(sid, { seedExisting: false });
      await writeTranscriptLine(dir, sid, {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        tool_calls: [command, command],
      });
      for (const n of [2, 3]) {
        const notice = `Tool is running as a background task with task id: ${sid}/task-${n}`;
        const metadata = "\nTask Description: sleep 5\nTask logs are available at: file:///example/log";
        await write(n, "GENERIC", n === 2 ? notice : notice + metadata, "MODEL");
      }
      const stopped = "[Message] sender=system content=All your subagents and background tasks have been stopped";
      await write(4, "SYSTEM_MESSAGE", stopped, "MODEL");
      tracker.observeRootCommand("call-1", "sleep 5");
      tracker.observeRootCommand("call-2", "sleep 5");
      await tracker.flushBeforeTurnEnd({ stopReason: "completed" });
      expect(events.at(-1)).toMatchObject({
        tasks: [
          { id: `${sid}/task-2`, callId: null },
          { id: `${sid}/task-3`, callId: null },
        ],
      });
      await write(5, "SYSTEM_MESSAGE", stopped, "SYSTEM");
      await waitFor(() => !tracker.hasActiveWork());
      expect(events.at(-1)).toMatchObject({ tasks: [] });
    } finally {
      tracker.dispose();
    }
  });

  it("correlates parallel invoke_subagent calls, hydrates reasoning/tools/diffs/plans/bg-tasks, and promotes send_message report as final message", async () => {
    const appData = await makeTempAppData();
    const parentId = "parent-0001-aaaa-bbbb-ccccddddeeee";
    const childAId = "child-aaa1-1111-2222-333344445555";
    const childBId = "child-bbb2-1111-2222-333344445555";
    const { events, tracker } = createHarness(appData, "/repo");

    try {
      await tracker.attachParent(parentId, { seedExisting: false });
      tracker.registerSpawn({
        subagentId: "call_1",
        callId: "call_1",
        title: "Host Auditor",
        role: "Host Auditor",
        prompt: "Audit host layer",
        model: null,
      });
      tracker.registerSpawn({
        subagentId: "call_2",
        callId: "call_2",
        title: "UI Auditor",
        role: "UI Auditor",
        prompt: "Audit UI layer",
        model: null,
      });
      // Real agy ACP completes invoke_subagent immediately with empty output.
      tracker.onLaunchToolCompleted("call_1", "");
      tracker.onLaunchToolCompleted("call_2", "");

      // Parent writes PLANNER_RESPONSE + 1:1 GENERIC spawn outputs.
      await writeTranscriptLine(appData, parentId, {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "read_file", args: { Path: "/repo/README.md" } },
          { name: "invoke_subagent", args: { TypeName: "research", Role: "Host Auditor", Prompt: "Audit host layer" } },
          { name: "invoke_subagent", args: { TypeName: "research", Role: "UI Auditor", Prompt: "Audit UI layer" } },
        ],
      });
      await writeTranscriptLine(appData, parentId, {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2026-12-06T19:00:00+08:00\n# README",
      });
      await writeTranscriptLine(appData, parentId, {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: `Created the following subagent:\n{\n  "conversationId": "${childAId}",\n  "logAbsoluteUri": "${pathToFileURL(join(appData, "brain", childAId, ".system_generated", "logs", "transcript.jsonl")).href}"\n}`,
      });
      await writeTranscriptLine(appData, parentId, {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: `Created the following subagent:\n{\n  "conversationId": "${childBId}"\n}`,
      });

      // Child A: reasoning + read_file + edit_file + bg run_command + update_steps + send_message report + trivial ack.
      await writeTranscriptLine(appData, childAId, {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T11:00:01Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Audit host layer\n</SYSTEM_MESSAGE>`,
      });
      await writeTranscriptLine(appData, childAId, {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-xhigh",
        thinking: "Checking host command boundaries first.",
        tool_calls: [
          { name: "update_steps", args: { steps: [{ title: "Inspect commands", status: "in_progress" }] } },
          { name: "read_file", args: { Path: "/repo/apps/host/src/server.ts", StartLine: 10, EndLine: 40 } },
          { name: "edit_file", args: { Path: "/repo/apps/host/src/server.ts", Target: "old()", Replacement: "new()" } },
          { name: "run_command", args: { CommandLine: "pnpm test", toolSummary: "Run host tests" } },
        ],
      });
      await writeTranscriptLine(appData, childAId, {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2026-12-06T19:00:02+08:00\nSteps updated.",
      });
      await writeTranscriptLine(appData, childAId, {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content:
          "Created At: 2026-12-06T19:00:02+08:00\nCompleted At: 2026-12-06T19:00:03+08:00\nShowing lines 10-40\nexport const app = 1;",
      });
      await writeTranscriptLine(appData, childAId, {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2026-12-06T19:00:03+08:00\nApplied 1 edit.",
      });
      await writeTranscriptLine(appData, childAId, {
        step_index: 5,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content: `Created At: 2026-12-06T19:00:03+08:00\nTool is running as a background task with task id: ${childAId}/task-5`,
      });
      // Child yields while waiting for background task — must NOT finish yet!
      await writeTranscriptLine(appData, childAId, {
        step_index: 6,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Waiting for host tests to complete.",
      });

      await waitFor(() => events.some((e) => e.type === "tool.done" && e.subagentId === "call_1"));
      expect(events.some((e) => e.type === "subagent.done" && e.subagentId === "call_1")).toBe(false);

      // Background task finishes via SYSTEM_MESSAGE.
      await writeTranscriptLine(appData, childAId, {
        step_index: 7,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T11:00:05Z sender=${childAId}/task-5 priority=MESSAGE_PRIORITY_HIGH content=Task id "${childAId}/task-5" finished with result:\nCommand exited with code 0.\n\nCommand output:\n42 tests passed\n</SYSTEM_MESSAGE>`,
      });
      await writeTranscriptLine(appData, childAId, {
        step_index: 8,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          {
            name: "send_message",
            args: {
              Recipient: parentId,
              Message: "# Host Audit Report\n\nAll 42 host tests pass and routes are verified.",
            },
          },
        ],
      });
      await writeTranscriptLine(appData, childAId, {
        step_index: 9,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: `Created At: 2026-12-06T19:00:06+08:00\nMessage sent to "${parentId}".`,
      });
      await writeTranscriptLine(appData, childAId, {
        step_index: 10,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Sent the line-referenced audit report to the parent agent.",
      });

      // Child B gets canceled mid-flight.
      await writeTranscriptLine(appData, childBId, {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=Audit UI layer\n</SYSTEM_MESSAGE>`,
      });
      await writeTranscriptLine(appData, childBId, {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "CANCELED",
        content: "",
      });

      await waitFor(
        () =>
          events.some((e) => e.type === "subagent.done" && e.subagentId === "call_1") &&
          events.some((e) => e.type === "subagent.done" && e.subagentId === "call_2"),
      );

      // Verify child A received model update, reasoning, plan, read/edit/bg-run tool calls, full report prose, and done!
      expect(events).toContainEqual(
        expect.objectContaining({ type: "subagent.updated", subagentId: "call_1", model: "gemini-4-neon-xhigh" }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "reasoning.done",
          subagentId: "call_1",
          text: "Checking host command boundaries first.",
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "plan.updated",
          subagentId: "call_1",
          entries: [{ text: "Inspect commands", status: "in_progress" }],
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "tool.started",
          subagentId: "call_1",
          toolKind: "read",
          title: "File apps/host/src/server.ts",
          locations: [{ path: "apps/host/src/server.ts", line: 10 }],
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "tool.done",
          subagentId: "call_1",
          status: "completed",
          diffs: [
            {
              path: "apps/host/src/server.ts",
              changeKind: "edit",
              oldText: "old()",
              newText: "new()",
            },
          ],
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "tool.done",
          subagentId: "call_1",
          status: "completed",
          exitCode: 0,
          output: expect.stringContaining("42 tests passed"),
        }),
      );
      // Full report from send_message is promoted as the final text.done (NOT overwritten by trivial ack!).
      const childATexts = events.filter((e) => e.type === "text.done" && e.subagentId === "call_1");
      expect(childATexts.at(-1)).toMatchObject({
        type: "text.done",
        subagentId: "call_1",
        text: "# Host Audit Report\n\nAll 42 host tests pass and routes are verified.",
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "subagent.done",
          subagentId: "call_1",
          status: "completed",
          output: "# Host Audit Report\n\nAll 42 host tests pass and routes are verified.",
          summary: "# Host Audit Report All 42 host tests pass and routes are verified.",
        }),
      );
      // Child B finished as interrupted.
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "subagent.done",
          subagentId: "call_2",
          status: "interrupted",
        }),
      );
    } finally {
      tracker.dispose();
    }
  });

  it("handles compact transcript.jsonl fallback, nested level-2 subagents, follow-up revival, and partial UTF-8 writes", async () => {
    const appData = await makeTempAppData();
    const parentId = "parent-0002-aaaa-bbbb-ccccddddeeee";
    const childId = "child-lvl1-1111-2222-333344445555";
    const grandChildId = "child-lvl2-1111-2222-333344445555";
    const { events, tracker } = createHarness(appData, "/repo");

    try {
      await tracker.attachParent(parentId, { seedExisting: false });
      tracker.registerSpawn({
        subagentId: "call_l1",
        callId: "call_l1",
        title: "Lead Researcher",
        role: "Lead Researcher",
        prompt: "Research modules",
        model: null,
      });
      tracker.onLaunchToolCompleted("call_l1", "");

      // Write compact transcript.jsonl ONLY (stringified JSON args).
      await writeTranscriptLine(
        appData,
        parentId,
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              name: "invoke_subagent",
              args: { TypeName: '"research"', Role: '"Lead Researcher"', Prompt: '"Research modules"' },
            },
          ],
        },
        "transcript.jsonl",
      );
      await writeTranscriptLine(
        appData,
        parentId,
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content: `Created the following subagent:\n{"conversationId":"${childId}"}`,
        },
        "transcript.jsonl",
      );

      // Level-1 child spawns a level-2 nested subagent.
      await writeTranscriptLine(
        appData,
        childId,
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              name: "invoke_subagent",
              args: { TypeName: '"research"', Role: '"Leaf Scanner"', Prompt: '"Scan leaf files"' },
            },
          ],
        },
        "transcript.jsonl",
      );
      await writeTranscriptLine(
        appData,
        childId,
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content: `Created the following subagent:\n{"conversationId":"${grandChildId}"}`,
        },
        "transcript.jsonl",
      );

      // Level-2 grandchild writes a multi-byte UTF-8 Chinese report split across two writes!
      const gcLogs = join(appData, "brain", grandChildId, ".system_generated", "logs");
      await mkdir(gcLogs, { recursive: true });
      const gcFile = join(gcLogs, "transcript_full.jsonl");
      const gcLine = Buffer.from(
        `${JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "叶子模块扫描完成：共发现 3 个边界问题。",
        })}\n`,
        "utf8",
      );
      // Split right in the middle of a multi-byte CJK character!
      const splitAt = gcLine.indexOf("边界") + 1;
      await writeFile(gcFile, gcLine.subarray(0, splitAt));
      tracker.nudge();
      await new Promise((r) => setTimeout(r, 40));
      await appendFile(gcFile, gcLine.subarray(splitAt));

      const nestedSubId = `agy-sub:${childId}:s1:t0`;
      await waitFor(() => events.some((e) => e.type === "subagent.done" && e.subagentId === nestedSubId));

      expect(events).toContainEqual(
        expect.objectContaining({
          type: "subagent.started",
          subagentId: nestedSubId,
          parentSubagentId: "call_l1",
          title: "Leaf Scanner",
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "text.done",
          subagentId: nestedSubId,
          text: "叶子模块扫描完成：共发现 3 个边界问题。",
        }),
      );

      // Now Level-1 finishes Turn 1.
      await writeTranscriptLine(
        appData,
        childId,
        {
          step_index: 3,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Level-1 synthesis done.",
        },
        "transcript.jsonl",
      );
      await waitFor(() => events.some((e) => e.type === "subagent.done" && e.subagentId === "call_l1"));

      // Parent sends a follow-up message reviving Level-1 for Turn 2!
      await writeTranscriptLine(
        appData,
        childId,
        {
          step_index: 4,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentId} content=Also check tests\n</SYSTEM_MESSAGE>`,
        },
        "transcript.jsonl",
      );
      await writeTranscriptLine(
        appData,
        childId,
        {
          step_index: 5,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Tests checked too.",
        },
        "transcript.jsonl",
      );
      tracker.onParentMessageToChild(childId, "Also check tests");

      await waitFor(() => events.filter((e) => e.type === "subagent.done" && e.subagentId === "call_l1").length === 2);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "subagent.started",
          subagentId: "call_l1",
          prompt: "Also check tests",
        }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "text.done",
          subagentId: "call_l1",
          text: "Tests checked too.",
        }),
      );
    } finally {
      tracker.dispose();
    }
  });

  it("seeds preexisting spawns on resume so historical subagents never hijack new invoke_subagent calls", async () => {
    const appData = await makeTempAppData();
    const parentId = "parent-0003-aaaa-bbbb-ccccddddeeee";
    const oldChildId = "child-old1-1111-2222-333344445555";
    const newChildId = "child-new2-1111-2222-333344445555";

    // Pre-existing turn on disk before resume.
    await writeTranscriptLine(appData, parentId, {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "invoke_subagent", args: { TypeName: "research", Role: "Old Auditor", Prompt: "Old" } }],
    });
    await writeTranscriptLine(appData, parentId, {
      step_index: 2,
      type: "GENERIC",
      status: "DONE",
      content: `Created the following subagent:\n{"conversationId":"${oldChildId}"}`,
    });

    const { events, tracker } = createHarness(appData, "/repo");
    try {
      await tracker.attachParent(parentId, { seedExisting: true });
      tracker.registerSpawn({
        subagentId: "call_new",
        callId: "call_new",
        title: "New Auditor",
        role: "New Auditor",
        prompt: "New task",
        model: null,
      });
      tracker.onLaunchToolCompleted("call_new", "");

      // Write new post-resume spawn + child completion.
      await writeTranscriptLine(appData, parentId, {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "invoke_subagent", args: { TypeName: "research", Role: "New Auditor", Prompt: "New task" } },
        ],
      });
      await writeTranscriptLine(appData, parentId, {
        step_index: 4,
        type: "GENERIC",
        status: "DONE",
        content: `Created the following subagent:\n{"conversationId":"${newChildId}"}`,
      });
      await writeTranscriptLine(appData, newChildId, {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "New audit done.",
      });

      await waitFor(() => events.some((e) => e.type === "subagent.done" && e.subagentId === "call_new"));
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "text.done",
          subagentId: "call_new",
          text: "New audit done.",
        }),
      );
      expect(events.some((e) => e.type === "subagent.started" && e.title === "Old Auditor")).toBe(false);
    } finally {
      tracker.dispose();
    }
  });
});
