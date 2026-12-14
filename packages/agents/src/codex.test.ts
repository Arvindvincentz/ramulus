import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, type LibraryLaunch, SlashCommandCatalog } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAcpAdapter, opencodeConfig } from "./acp.ts";
import { createClaudeAdapter } from "./claude.ts";
import { codexPermissionMode, createCodexAdapter } from "./codex.ts";
import { binaryOverrideVar } from "./internal/process.ts";
import {
  discoveredSkillsFromCommands,
  parseAcpCommandsWithSkills,
  parseClaudeCommandsWithSkills,
  parseCodexSkills,
} from "./internal/slash-commands.ts";
import { EventLog, fixtureEnv, startOptions } from "./testing/harness.ts";

const sessions: AgentSession[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function open(extra: NodeJS.ProcessEnv = {}, mode: "ask" | "auto" | "full" = "ask") {
  const fx = fixtureEnv("codex", "fake-codex.mjs", extra);
  const adapter = createCodexAdapter({ env: fx.env });
  const session = await adapter.start(startOptions(fx.dir, { permissionMode: mode, model: "m-a", effort: "low" }));
  sessions.push(session);
  return { fx, adapter, session, events: new EventLog(session) };
}

const text = (t: string) => ({ text: t, mentions: [] });

describe("codex adapter", () => {
  it("reports a managed preferences failure before dispatch as a retryable startup error", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_MANAGED_PREFERENCES: "1" });
    const adapter = createCodexAdapter({ env: fx.env });
    await expect(adapter.start(startOptions(fx.dir))).rejects.toMatchObject({
      code: "start_failed",
      nativeCode: "-32600",
      retryable: true,
      message: expect.stringMatching(/managed preferences/i),
    });
    expect(fx.inbound().some((frame) => frame.method === "turn/start")).toBe(false);
  });

  it("uses the native goal protocol and adopts its turns without sending prompts", async () => {
    const { session, fx, events, adapter } = await open();
    expect(adapter.capabilities().goals).toBe(true);
    const threadId = session.nativeRef()?.nativeId;
    const user = { threadId, origin: "user" };
    expect(await session.updateGoal!({ kind: "set", objective: "ship", tokenBudget: 5000 })).toMatchObject({
      nativeId: threadId,
      status: "active",
      objective: "ship",
    });
    expect(await events.waitFor("turn.nativeAnchor")).toMatchObject({ nativeTurnId: "turn-1", goalContinuation: true });
    await events.waitFor("turn.done");
    await session.updateGoal!({ kind: "pause" });
    expect(await session.updateGoal!({ kind: "budget", tokenBudget: null })).toMatchObject({
      status: "paused",
      tokenBudget: null,
    });
    expect(await session.updateGoal!({ kind: "edit", objective: "ship v2" })).toMatchObject({
      status: "paused",
      objective: "ship v2",
      controls: {
        edit: true,
        pause: true,
        resume: true,
        clear: true,
        budget: true,
        refresh: true,
      },
    });
    expect(await session.updateGoal!({ kind: "refresh" })).toMatchObject({ objective: "ship v2", status: "paused" });
    await session.updateGoal!({ kind: "resume" });
    await EventLog.until(() => events.of("turn.done").length === 2);
    expect(await session.updateGoal!({ kind: "clear" })).toBeNull();
    await EventLog.until(() => events.of("goal.updated").at(-1)?.goal === null);
    expect(
      fx
        .inbound()
        .filter((e) => String(e.method).startsWith("thread/goal/"))
        .map((e) => e.params),
    ).toEqual([
      { ...user, status: "active", objective: "ship", tokenBudget: 5000 },
      { ...user, status: "paused" },
      { ...user, tokenBudget: null },
      { ...user, objective: "ship v2" },
      { threadId },
      { ...user, status: "active" },
      user,
    ]);
    expect(fx.inbound().some((e) => e.method === "turn/start")).toBe(false);
  });

  it("hydrates a resumed goal, ignoring other threads, malformed events and stale replies", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_GOAL_RACE: "1" });
    const adapter = createCodexAdapter({ env: fx.env });
    const session = await adapter.resume({ executor: "codex", nativeId: "thread-42" }, startOptions(fx.dir));
    sessions.push(session);
    const events = new EventLog(session);
    await events.waitFor("goal.updated");
    await session.send(text("hello"));
    await events.waitFor("turn.done");
    expect(events.of("goal.updated").map((e) => e.goal?.objective)).toEqual(["new"]);
  });

  it("interrupts a goal cancelled before the native start and ignores unrelated turn events", async () => {
    const { session, events, fx } = await open({ FAKE_GOAL_STARTED_FIRST: "1" });
    const setting = session.updateGoal!({ kind: "set", objective: "ship" });
    await session.cancel();
    await setting;
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "interrupted" });
    expect(events.of("text.delta")).toHaveLength(0);
    expect(events.of("goal.updated")).toHaveLength(1);
    expect(events.of("turn.nativeAnchor")).toEqual([
      { type: "turn.nativeAnchor", nativeTurnId: "turn-1", goalContinuation: true },
    ]);
    expect(
      fx
        .inbound()
        .filter((e) => e.method === "turn/interrupt")
        .map((e) => e.params),
    ).toEqual([{ threadId: session.nativeRef()?.nativeId, turnId: "turn-1" }]);
  });

  it("ignores replayed, threadless and unsolicited anchors after goal continuation", async () => {
    const { session, events } = await open({ FAKE_GOAL_REPLAY: "1" });
    await session.updateGoal!({ kind: "set", objective: "ship" });
    await events.waitFor("turn.done");
    await session.updateGoal!({ kind: "pause" });
    await session.updateGoal!({ kind: "resume" });
    await EventLog.until(() => events.of("turn.done").length >= 2);
    await session.updateGoal!({ kind: "clear" });
    await EventLog.until(() => events.of("goal.updated").at(-1)?.goal === null);
    expect(events.of("turn.nativeAnchor").map((e) => e.nativeTurnId)).toEqual(["turn-1", "turn-2"]);
    expect(events.of("turn.done")).toHaveLength(2);
  });

  it("requires the new settings to reach the native thread before starting a goal", async () => {
    const { session, events, fx } = await open();
    await session.setPermissionMode!("auto");
    expect(session.goalNeedsResume!()).toBe(true);
    await expect(session.updateGoal!({ kind: "set", objective: "ship" })).rejects.toMatchObject({
      code: "protocol_error",
    });
    expect(fx.inbound().some((e) => e.method === "thread/goal/set")).toBe(false);
    await session.send(text("hello"));
    await events.waitFor("turn.done");
    expect(session.goalNeedsResume!()).toBe(false);
    await session.configureModel!({ model: "m-b", effort: "low" }, { model: "m-a", effort: "low" });
    expect(session.goalNeedsResume!()).toBe(true);
  });

  it("keeps a new mutation when the last reply is echoed ahead of it", async () => {
    const { session, events } = await open({ FAKE_GOAL_DELAYED_ECHO: "1" });
    await session.updateGoal!({ kind: "set", objective: "ship", tokenBudget: 5000 });
    await events.waitFor("turn.done");
    expect(await session.updateGoal!({ kind: "pause" })).toMatchObject({ status: "paused" });
    expect(await session.updateGoal!({ kind: "budget", tokenBudget: null })).toMatchObject({
      status: "paused",
      tokenBudget: null,
    });
  });

  it.each(["finish", "continue"])("preserves child hydration at goal turn boundaries (%s)", async (mode) => {
    const { session, events } = await open({ FAKE_GOAL_HYDRATE: mode });
    await session.updateGoal!({ kind: "set", objective: "ship" });
    await events.waitFor("subagent.done");
    await events.waitFor("turn.done");
    if (mode === "finish") {
      expect(events.events.indexOf(events.of("subagent.done")[0]!)).toBeLessThan(
        events.events.indexOf(events.of("turn.done")[0]!),
      );
      return;
    }
    await EventLog.until(() => events.of("turn.nativeAnchor").length === 2);
    expect(events.of("turn.done")).toHaveLength(1);
    await session.cancel();
    await EventLog.until(() => events.of("turn.done").length === 2);
    expect(events.of("turn.done").map((event) => event.status)).toEqual(["completed", "interrupted"]);
  });

  it.each(["", "1"])("rejects malformed goal mutation results even after a valid push (%s)", async (push) => {
    const { session } = await open({ FAKE_GOAL_INVALID: "1", FAKE_GOAL_PUSH_FIRST: push });
    await expect(session.updateGoal!({ kind: "set", objective: "ship" })).rejects.toMatchObject({
      code: "protocol_error",
    });
  });

  it("probes version, login and the model catalog", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_VERSION: "codex-cli 0.172.0" });
    const readiness = await createCodexAdapter({ env: fx.env }).probe();
    expect(readiness).toMatchObject({ status: "ready", version: "0.172.0", loginCommand: "codex login" });
    expect(readiness.models).toEqual([
      { id: "m-a", label: "Model A", efforts: ["low", "medium"], defaultEffort: "medium", isDefault: true },
    ]);
    const loggedOut = await createCodexAdapter({ env: { ...fx.env, FAKE_LOGGED_OUT: "1" } }).probe();
    expect(loggedOut.status).toBe("needs-login");
  });

  it("reports not-installed without throwing", async () => {
    const readiness = await createCodexAdapter({ env: { PATH: "/nonexistent" } }).probe();
    expect(readiness.status).toBe("not-installed");
  });

  it("checks an isolated account without querying the model catalog", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_PROFILE_ACCOUNT: "profile@example.invalid" });
    const adapter = createCodexAdapter({ env: fx.env });
    const probe = adapter.auth!.probeProfile!;
    await expect(probe({}, [])).resolves.toMatchObject({
      state: "authenticated",
      account: { email: "profile@example.invalid", plan: "pro" },
    });
    expect(fx.inbound().filter(({ method }) => method === "initialize")).toHaveLength(1);
    expect(fx.inbound().filter(({ method }) => method === "account/read")).toHaveLength(1);
    expect(fx.inbound().some(({ method }) => method === "model/list")).toBe(false);
  });

  it("still probes version, login and models when TMPDIR/TMP point at a deleted directory", async () => {
    const deletedTmp = join(tmpdir(), `ramulus-codex-deleted-tmp-${Date.now()}`);
    const fx = fixtureEnv("codex", "fake-codex.mjs", {
      FAKE_VERSION: "codex-cli 0.172.0",
      TMPDIR: deletedTmp,
      TMP: deletedTmp,
      TEMP: deletedTmp,
    });
    const readiness = await createCodexAdapter({ env: fx.env }).probe();
    expect(readiness).toMatchObject({ status: "ready", version: "0.172.0" });
    expect(readiness.models.map((m) => m.id)).toEqual(["m-a"]);
    expect(readiness.auth?.state).toBe("authenticated");
  });

  it("recovers the model catalog via fallback probe when the combined login handshake fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-fallback-"));
    tempDirs.push(dir);
    const stateFile = join(dir, "count.txt");
    const script = join(dir, "fake-codex-flaky.mjs");
    writeFileSync(
      script,
      `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("codex-cli 0.172.0"); process.exit(0); }
const count = existsSync(${JSON.stringify(stateFile)}) ? Number(readFileSync(${JSON.stringify(stateFile)}, "utf8")) : 0;
writeFileSync(${JSON.stringify(stateFile)}, String(count + 1));
if (count === 0) {
  // First app-server spawn (combined login+models probe) crashes before replying.
  process.exit(1);
}
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const f = JSON.parse(line);
  if (f.id === undefined) return;
  if (f.method === "initialize") {
    console.log(JSON.stringify({ id: f.id, result: { userAgent: "fake/0.172.0" } }));
  } else if (f.method === "model/list") {
    console.log(JSON.stringify({
      id: f.id,
      result: { data: [{ id: "gpt-fallback", model: "gpt-fallback", displayName: "GPT Fallback", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high" }], defaultReasoningEffort: "high" }], nextCursor: null }
    }));
  }
});
`,
    );
    chmodSync(script, 0o755);
    const readiness = await createCodexAdapter({
      env: { ...process.env, [binaryOverrideVar("codex")]: script },
    }).probe();
    expect(readiness.status).toBe("ready");
    expect(readiness.models.map((m) => m.id)).toEqual(["gpt-fallback"]);
  });

  it("sends the updated model and effort on the next turn in the same thread", async () => {
    const { fx, session, events } = await open();
    const ref = session.nativeRef();
    const selection = { model: "m-b", effort: "medium" };
    expect(await session.configureModel?.(selection, { model: "m-a", effort: "low" })).toBe(true);
    await session.send(text("hello"));
    await events.waitFor("turn.done");
    expect(fx.inbound().find(({ method }) => method === "turn/start")?.params).toMatchObject({
      threadId: ref?.nativeId,
      ...selection,
    });
  });

  it.each([false, true])("trusts only the matching session-flags Hook (wrong key %s)", async (wrongKey) => {
    const fx = fixtureEnv("codex", "fake-codex.mjs", wrongKey ? { FAKE_WRONG_HOOK_KEY: "1" } : {});
    const adapter = createCodexAdapter({ env: fx.env });
    const start = adapter.start(
      startOptions(fx.dir, {
        library: {
          directory: fx.dir,
          instructions: "",
          guidanceScenario: "default",
          skills: [],
          servers: [],
          hooks: [
            {
              id: "lib-hook",
              hook: {
                kind: "hook",
                name: "Fixture",
                event: "session-start",
                command: "printf witness",
                matcher: "",
                timeout: 6,
              },
            },
          ],
        },
      }),
    );
    if (wrongKey) {
      await expect(start).rejects.toMatchObject({ code: "library_configuration" });
      expect(fx.inbound().some(({ method }) => method === "thread/start")).toBe(false);
      return;
    }
    sessions.push(await start);
    expect(fx.argv()).toContain(
      'hooks.SessionStart=[{matcher="",hooks=[{type="command",command="printf witness",timeout=6}]}]',
    );
    expect(fx.inbound().find(({ method }) => method === "thread/start")?.params).toMatchObject({
      config: {
        "hooks.state": {
          "/<session-flags>/config.toml:session_start:0:0": { trusted_hash: `sha256:${"a".repeat(64)}` },
        },
      },
    });
  });

  it("starts a thread with native mode settings and streams one turn", async () => {
    const { fx, session, events } = await open();
    expect(session.nativeRef()).toEqual({ executor: "codex", nativeId: "019a0000-0000-7000-8000-00000000000a" });
    const start = fx.inbound().find((f) => f.method === "thread/start");
    expect(start?.params).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "read-only",
      model: "m-a",
      config: { model_reasoning_effort: "low" },
    });
    await session.send(text("hello"));
    const done = await events.waitFor("turn.done");
    expect(done).toEqual({ type: "turn.done", status: "completed", message: null });
    // Skill discovery runs in parallel with the first turn and can finish on either side of its anchor.
    await events.waitFor("commands.updated");
    expect(events.events[0]?.type).toBe("session.ref");
    expect(events.of("commands.updated")).toHaveLength(1);
    const kinds = events.events.map((e) => e.type);
    expect(kinds.filter((kind) => kind !== "commands.updated")).toEqual([
      "session.ref",
      "turn.nativeAnchor",
      "reasoning.delta",
      "reasoning.done",
      "plan.updated",
      "tool.started",
      "tool.updated",
      "tool.done",
      "text.delta",
      "text.delta",
      "text.done",
      "usage",
      "turn.done",
    ]);
    expect(events.of("turn.nativeAnchor")).toEqual([{ type: "turn.nativeAnchor", nativeTurnId: "turn-1" }]);
    expect(events.of("text.done")[0]).toEqual({ type: "text.done", key: "m1", text: "Hello" });
    expect(events.of("plan.updated")[0]?.entries).toEqual([
      { text: "Read code", status: "completed" },
      { text: "Write code", status: "in_progress" },
      { text: "Test", status: "pending" },
    ]);
    expect(events.of("tool.started")[0]).toMatchObject({ callId: "c1", toolKind: "execute", title: "ls" });
    expect(events.of("tool.done")[0]).toMatchObject({
      callId: "c1",
      status: "completed",
      exitCode: 0,
      output: "a.txt\n",
    });
    expect(events.of("usage")[0]).toEqual({ type: "usage", inputTokens: 10, outputTokens: 5, contextWindow: 200000 });
    const turnStart = fx.inbound().find((f) => f.method === "turn/start");
    expect(turnStart?.params).toMatchObject({
      input: [{ type: "text", text: "hello", text_elements: [] }],
      effort: "low",
    });
  });

  it("settles web search from the final query, action, and results", async () => {
    const { session, events } = await open();
    await session.send(text("web search"));
    await events.waitFor("turn.done");

    expect(events.of("tool.started")).toMatchObject([
      { callId: "search-1", toolKind: "search", input: null },
      { callId: "open-1", toolKind: "fetch" },
      { callId: "find-1", toolKind: "search" },
    ]);
    expect(events.of("tool.done")).toMatchObject([
      {
        callId: "search-1",
        status: "completed",
        details: {
          toolKind: "search",
          title: "Electron Linux sandbox",
          input: { query: "Electron Linux sandbox", queries: ["Electron Linux sandbox", "Chromium user namespaces"] },
        },
        output:
          "1. Chromium Linux Sandbox\n   https://example.com/linux-sandbox\n   How Chromium isolates processes on Linux.",
      },
      {
        callId: "open-1",
        details: { toolKind: "fetch", input: { url: "https://example.com/linux-sandbox" } },
        output: null,
      },
      {
        callId: "find-1",
        details: {
          toolKind: "search",
          input: { url: "https://example.com/linux-sandbox", pattern: "user namespaces" },
        },
        output: null,
      },
    ]);
  });

  it.each([
    ["accept", { decision: "accept" }, "completed"],
    ["decline", { decision: "decline" }, "failed"],
  ])("answers a command approval with %s", async (optionId, native, toolStatus) => {
    const { fx, session, events } = await open();
    await session.send(text("approve"));
    const request = await events.waitFor("permission.requested");
    expect(request.toolCallId).toBe("c2");
    expect(request.title).toBe("rm -rf build");
    expect(request.riskView).toMatchObject({
      riskTier: "high_risk",
      actionKind: "run_command",
      command: "rm -rf build",
      cwd: "/w",
    });
    expect(request.riskView?.technicalDetail).toContain('"command": "rm -rf build"');
    expect(request.options.map((o) => [o.id, o.label, o.kind])).toEqual([
      ["accept", "Allow once", "allow_once"],
      ["acceptForSession", "Allow for session", "allow_always"],
      ["decline", "Deny", "reject_once"],
      ["cancel", "Deny and stop turn", "reject_once"],
    ]);
    await session.answer(request.requestId, { kind: "permission", optionId });
    await events.waitFor("turn.done");
    const reply = fx.inbound().find((f) => f.id === 100 && !f.method);
    expect(reply).toEqual({ id: 100, result: native });
    expect(events.of("tool.done")[0]?.status).toBe(toolStatus);
  });

  it("enriches Codex permission.requested events with structured riskView across execute, write, and read", async () => {
    const { session, events } = await open();
    await session.send(text("approve-tiers"));
    const requests: Array<{ title: string; riskView: unknown }> = [];
    const answers = ["accept", "accept", "turn"];
    for (let i = 0; i < 3; i++) {
      await EventLog.until(() => events.of("permission.requested").length === i + 1);
      const req = events.of("permission.requested")[i];
      const optionId = answers[i];
      if (!req || !optionId) throw new Error(`Missing permission.requested event #${i}`);
      requests.push({ title: req.title, riskView: req.riskView });
      await session.answer(req.requestId, { kind: "permission", optionId });
    }
    await events.waitFor("turn.done");
    expect(requests[0]?.riskView).toMatchObject({
      riskTier: "execute",
      actionKind: "run_command",
      command: "pnpm test",
      cwd: "/w",
    });
    expect(requests[1]?.title).toBe("Modify files");
    expect(requests[1]?.riskView).toMatchObject({
      riskTier: "write",
      actionKind: "edit_file",
      targetPaths: ["/w/src/app.ts"],
    });
    expect(requests[2]?.title).toBe("Grant additional permissions");
    expect(requests[2]?.riskView).toMatchObject({
      riskTier: "read",
      actionKind: "read_file",
      targetPaths: ["/w/docs/guide.md"],
    });
  });

  it("maps requestUserInput to a question and sends the native answer", async () => {
    const { fx, session, events } = await open();
    await session.send(text("question"));
    const q = await events.waitFor("question.requested");
    expect(q.questions).toEqual([
      {
        id: "color",
        header: "Color",
        prompt: "Pick a color",
        options: [
          { label: "Red", description: "warm" },
          { label: "Blue", description: "cool" },
        ],
        multiSelect: false,
        allowOther: true,
      },
    ]);
    await session.answer(q.requestId, { kind: "question", answers: { color: ["Blue"] } });
    await events.waitFor("turn.done");
    expect(fx.inbound().find((f) => f.id === 100 && !f.method)).toEqual({
      id: 100,
      result: { answers: { color: { answers: ["Blue"] } } },
    });
  });

  it("cancels with turn/interrupt and withdraws the pending approval", async () => {
    const { fx, session, events } = await open();
    await session.send(text("hang"));
    const request = await events.waitFor("permission.requested");
    await session.cancel();
    expect(await events.waitFor("request.cancelled")).toEqual({
      type: "request.cancelled",
      requestId: request.requestId,
    });
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "interrupted" });
    expect(fx.inbound().find((f) => f.method === "turn/interrupt")?.params).toEqual({
      threadId: "019a0000-0000-7000-8000-00000000000a",
      turnId: "turn-1",
    });
  });

  it("correlates numeric and string server request IDs independently", async () => {
    const { fx, session, events } = await open();
    await session.send(text("mixed-request-ids"));
    const cancelled = await events.waitFor("request.cancelled");
    const [numericRequest, stringRequest] = events.of("permission.requested");
    expect(numericRequest).toMatchObject({ requestId: cancelled.requestId, toolCallId: "edit-1" });
    if (!stringRequest) throw new Error("Missing approval with a string ID");
    expect(stringRequest.toolCallId).toBe("edit-2");
    expect(stringRequest.requestId).not.toBe(cancelled.requestId);
    await session.answer(stringRequest.requestId, { kind: "permission", optionId: "decline" });
    await events.waitFor("turn.done");
    expect(fx.inbound().filter((f) => !f.method)).toEqual([{ id: "100", result: { decision: "decline" } }]);
  });

  it("maps MCP form elicitation to a structured question and submits typed content", async () => {
    const { fx, session, events } = await open();
    await session.send(text("required-form"));
    const request = await events.waitFor("question.requested");
    expect(request.questions).toEqual([
      {
        id: "label",
        header: "fixture",
        prompt: "Enter a label (label)",
        options: [],
        multiSelect: false,
        allowOther: true,
        fieldKind: "text",
        required: true,
      },
    ]);
    await expect(session.answer(request.requestId, { kind: "permission", optionId: "accept" })).rejects.toMatchObject({
      code: "protocol_error",
    });
    await session.answer(request.requestId, { kind: "question", answers: { label: ["Release v1"] } });
    await events.waitFor("turn.done");
    expect(fx.inbound().filter((f) => !f.method)).toEqual([
      { id: 100, result: { action: "accept", content: { label: "Release v1" }, _meta: null } },
    ]);
  });

  it("resumes by native thread id and reports a missing thread as session_expired", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const session = await adapter.resume({ executor: "codex", nativeId: "thread-42" }, startOptions(fx.dir));
    sessions.push(session);
    expect(session.nativeRef()?.nativeId).toBe("thread-42");
    expect(fx.inbound().find((f) => f.method === "thread/resume")?.params).toMatchObject({
      threadId: "thread-42",
      excludeTurns: true,
    });
    await expect(
      adapter.resume({ executor: "codex", nativeId: "missing" }, startOptions(fx.dir)),
    ).rejects.toMatchObject({
      code: "session_expired",
    });
  });

  it("turns a process exit mid-turn into one transport_lost error and ends the stream", async () => {
    const { session, events } = await open();
    await session.send(text("crash"));
    const error = await events.waitFor("error");
    expect(error).toMatchObject({ code: "transport_lost", retryable: true });
    await events.waitEnd();
    expect(events.of("error")).toHaveLength(1);
    expect(events.of("turn.done")).toHaveLength(0);
  });

  it("maps an unauthorized turn failure to auth_required", async () => {
    const { session, events } = await open();
    await session.send(text("fail-auth"));
    expect(await events.waitFor("error")).toMatchObject({ code: "auth_required" });
    expect(events.of("turn.done")).toHaveLength(0);
  });

  it("applies a permission mode change on the next turn and retains the updated mode across later turns", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const session = await adapter.start({
      ...startOptions(fx.dir, { permissionMode: "ask" }),
      writableRoots: ["/repo/.git"],
    });
    sessions.push(session);
    const events = new EventLog(session);

    await session.setPermissionMode?.("auto");
    await session.send(text("other"));
    await events.waitFor("turn.done");
    const turnStarts1 = fx.inbound().filter((f) => f.method === "turn/start");
    expect(turnStarts1[0]?.params).toMatchObject({
      approvalPolicy: "on-request",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo/.git"] },
    });

    // Turn 2 without another setPermissionMode must remember `auto` (not fall back to launch-time `ask`).
    await session.send(text("other"));
    await EventLog.until(() => events.of("turn.done").length === 2);
    const turnStarts2 = fx.inbound().filter((f) => f.method === "turn/start");
    expect(turnStarts2[1]?.params).toMatchObject({
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo/.git"] },
    });

    expect(JSON.stringify(fx.inbound())).not.toMatch(/never|danger/);
    expect(codexPermissionMode("full")).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
  });

  it("injects linked-worktree gitCommonDir into Codex writableRoots on thread/start and turn/start", async () => {
    expect(codexPermissionMode("auto", ["/repo/.git", "/repo/.git"])).toMatchObject({
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo/.git"] },
    });
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const session = await adapter.start({
      ...startOptions(fx.dir),
      permissionMode: "auto",
      writableRoots: ["/repo/.git"],
    });
    sessions.push(session);
    const events = new EventLog(session);
    await session.send(text("other"));
    await events.waitFor("turn.done");
    expect(fx.inbound().find((f) => f.method === "thread/start")?.params).toMatchObject({
      sandbox: "workspace-write",
      config: { "sandbox_workspace_write.writable_roots": ["/repo/.git"] },
    });
    expect(fx.inbound().find((f) => f.method === "turn/start")?.params).toMatchObject({
      sandboxPolicy: { type: "workspaceWrite", writableRoots: ["/repo/.git"] },
    });
  });

  it("allowlists only the Host Agent Unix socket in Codex ask/auto profiles and relaunches across the full boundary", async () => {
    if (process.platform === "win32") return;
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const socketPath = "/tmp/ramulus-test-agent.sock";
    const session = await adapter.start({
      ...startOptions(fx.dir),
      permissionMode: "auto",
      writableRoots: ["/repo/.git"],
      env: { RAMULUS_HOST_SOCKET: socketPath },
    });
    sessions.push(session);
    const events = new EventLog(session);

    expect(fx.inbound().find((f) => f.method === "initialize")?.params).toMatchObject({
      capabilities: { experimentalApi: true },
    });
    const startParams = fx.inbound().find((f) => f.method === "thread/start")?.params as Record<string, unknown>;
    expect(startParams.sandbox).toBeUndefined();
    expect(startParams.approvalPolicy).toBe("on-request");
    expect(startParams.config).toMatchObject({
      "features.network_proxy": true,
      default_permissions: "ramulus_auto",
      "permissions.ramulus_ask.extends": ":read-only",
      "permissions.ramulus_ask.network.enabled": true,
      "permissions.ramulus_ask.network.unix_sockets": { [socketPath]: "allow" },
      "permissions.ramulus_auto.extends": ":workspace",
      "permissions.ramulus_auto.filesystem": { "/repo/.git": "write" },
      "permissions.ramulus_auto.network.enabled": true,
      "permissions.ramulus_auto.network.unix_sockets": { [socketPath]: "allow" },
    });

    // Switching ask <-> auto applies live on the next turn via `permissions`, never wiping the profile with `sandboxPolicy`.
    expect(await session.setPermissionMode?.("ask")).toBe(true);
    await session.send(text("other"));
    await events.waitFor("turn.done");
    const turnParams = fx.inbound().find((f) => f.method === "turn/start")?.params as Record<string, unknown>;
    expect(turnParams).toMatchObject({ approvalPolicy: "on-request", permissions: "ramulus_ask" });
    expect(turnParams.sandboxPolicy).toBeUndefined();

    // Crossing to `full` signals runtime to resume cleanly without `features.network_proxy`.
    expect(await session.setPermissionMode?.("full")).toBe(false);

    // Starting directly in `full` never enables `features.network_proxy` and keeps unrestricted sandbox.
    const fullFx = fixtureEnv("codex", "fake-codex.mjs");
    const fullAdapter = createCodexAdapter({ env: fullFx.env });
    const fullSession = await fullAdapter.start({
      ...startOptions(fullFx.dir),
      permissionMode: "full",
      env: { RAMULUS_HOST_SOCKET: socketPath },
    });
    sessions.push(fullSession);
    const fullStart = fullFx.inbound().find((f) => f.method === "thread/start")?.params as Record<string, unknown>;
    expect(fullStart.sandbox).toBe("danger-full-access");
    expect(fullStart.config).toBeUndefined();
    expect(await fullSession.setPermissionMode?.("auto")).toBe(false);
  });

  it("captures recomputed windows across automatic compactions without billing them as turns", async () => {
    const { session, events } = await open();
    await session.send(text("auto-compact"));
    await events.waitFor("turn.done");
    await vi.waitFor(() => expect(events.of("usage")).toHaveLength(2));
    expect(events.of("usage")).toMatchObject([
      { inputTokens: 386660, outputTokens: 861 },
      { scope: "context", contextTokens: 4200, contextWindow: 475000 },
    ]);
    expect(events.of("context.compacted")).toMatchObject([
      { tokensBefore: 387521, tokensAfter: 6198 },
      { tokensBefore: 6198, tokensAfter: null },
    ]);
  });

  it("drops stale tokenUsage replays on interrupted turns, wrong turnIds, and unchanged cumulative totals", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: { ...fx.env, FAKE_REPLAY_USAGE_ON_INTERRUPT: "1" } });
    const session = await adapter.start(startOptions(fx.dir));
    sessions.push(session);
    const events = new EventLog(session);

    // Turn 1: interrupted before any model output — Codex replays parent usage on abort; must NOT emit `usage`.
    await session.send(text("stale-usage-interrupt"));
    await session.cancel();
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "interrupted" });
    expect(events.of("usage")).toHaveLength(0);

    // Turn 2: emits wrong turnId (dropped), then valid turn usage (kept), then duplicate unchanged total (dropped).
    events.events.length = 0;
    await session.send(text("wrong-turn-usage"));
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "completed" });
    expect(events.of("usage")).toEqual([{ type: "usage", inputTokens: 100, outputTokens: 20, contextWindow: 200000 }]);
  });

  it("discovers Codex skills, passes trusted UserInput.skill paths on turn/start, and runs native review/start", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });

    // Cold listCommands discovery returns only enabled skills with nativePath populated for Host-internal use.
    const listed = await adapter.listCommands!(fx.dir);
    expect(listed.map((c) => c.name)).toEqual(["ramulus-review"]);
    expect(listed[0]).toMatchObject({
      source: "agent_skill",
      execution: "structured_skill",
      nativePath: "/trusted/skills/ramulus-review/SKILL.md",
    });

    const session = await adapter.start(startOptions(fx.dir));
    sessions.push(session);
    const events = new EventLog(session);

    // Opening a session emits `commands.updated` from `skills/list`.
    const cmdEv = await events.waitFor("commands.updated");
    expect(cmdEv.commands.map((c) => c.name)).toEqual(["ramulus-review"]);

    // Sending a prompt with a skill mention includes structured UserInput { type: "skill", name, path } from trusted map.
    await session.send({
      text: "/ramulus-review check diff",
      mentions: [{ kind: "skill", ref: "ramulus-review", label: "ramulus-review" }],
    });
    await events.waitFor("turn.done");
    const turnParams = fx.inbound().find((f) => f.method === "turn/start")?.params as {
      input: Array<Record<string, unknown>>;
    };
    expect(turnParams.input).toContainEqual({
      type: "skill",
      name: "ramulus-review",
      path: "/trusted/skills/ramulus-review/SKILL.md",
    });

    // Native review/start RPC streams exitedReviewMode summary and completes turn cleanly.
    events.events.length = 0;
    await session.review!({ type: "baseBranch", branch: "main" });
    await events.waitFor("turn.done");
    const reviewReq = fx.inbound().find((f) => f.method === "review/start")?.params as Record<string, unknown>;
    expect(reviewReq).toMatchObject({ delivery: "inline", target: { type: "baseBranch", branch: "main" } });
    expect(
      events
        .of("text.done")
        .map((d) => d.text)
        .join(""),
    ).toContain("Review summary for baseBranch");
  });

  it("supports head and turn-level native fork, rejects duplicate threadId, and captures turn anchors", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    expect(adapter.capabilities()).toMatchObject({
      fork: true,
      forkFromTurn: true,
      forkMaterialization: "eager",
    });

    // Head fork sends excludeTurns: true and deferGoalContinuation: true without lastTurnId.
    if (!adapter.fork) throw new Error("codex fork unavailable");
    const headFork = await adapter.fork({ executor: "codex", nativeId: "thread-42" }, startOptions(fx.dir));
    sessions.push(headFork);
    expect(headFork.nativeRef()).toEqual({ executor: "codex", nativeId: "thread-42-fork" });
    const headInit = fx.inbound().find((f) => f.method === "initialize")?.params as Record<string, unknown> | undefined;
    expect(headInit?.capabilities).toMatchObject({ experimentalApi: true });
    const headParams = fx.inbound().find((f) => f.method === "thread/fork")?.params as Record<string, unknown>;
    expect(headParams).toMatchObject({
      threadId: "thread-42",
      excludeTurns: true,
      deferGoalContinuation: true,
    });
    expect(headParams.lastTurnId).toBeUndefined();

    // Turn-level fork forwards lastTurnId along with excludeTurns and deferGoalContinuation.
    const turnFx = fixtureEnv("codex", "fake-codex.mjs");
    const turnAdapter = createCodexAdapter({ env: turnFx.env });
    if (!turnAdapter.fork) throw new Error("codex fork unavailable");
    const turnFork = await turnAdapter.fork(
      { executor: "codex", nativeId: "thread-42" },
      { ...startOptions(turnFx.dir), fromNativeTurnId: "turn-2" },
    );
    sessions.push(turnFork);
    expect(turnFork.nativeRef()).toEqual({ executor: "codex", nativeId: "thread-42-fork" });
    const turnInit = turnFx.inbound().find((f) => f.method === "initialize")?.params as
      | Record<string, unknown>
      | undefined;
    expect(turnInit?.capabilities).toMatchObject({ experimentalApi: true });
    expect(turnFx.inbound().find((f) => f.method === "thread/fork")?.params).toMatchObject({
      threadId: "thread-42",
      excludeTurns: true,
      deferGoalContinuation: true,
      lastTurnId: "turn-2",
    });

    // Duplicate threadId returned by thread/fork is strictly rejected.
    const dupFx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_CODEX_DUPLICATE_FORK_ID: "1" });
    await expect(
      createCodexAdapter({ env: dupFx.env }).fork?.(
        { executor: "codex", nativeId: "thread-42" },
        startOptions(dupFx.dir),
      ),
    ).rejects.toMatchObject({ code: "protocol_error" });

    // Missing rollout maps to session_expired.
    await expect(adapter.fork({ executor: "codex", nativeId: "missing" }, startOptions(fx.dir))).rejects.toMatchObject({
      code: "session_expired",
    });

    // Fallback: when turn/started omits turn.id, turn/completed still emits turn.nativeAnchor.
    const compFx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_CODEX_OMIT_START_TURN_ID: "1" });
    const compSession = await createCodexAdapter({ env: compFx.env }).start(startOptions(compFx.dir));
    sessions.push(compSession);
    const compEvents = new EventLog(compSession);
    await compSession.send(text("other"));
    await compEvents.waitFor("turn.done");
    expect(compEvents.of("turn.nativeAnchor")).toEqual([{ type: "turn.nativeAnchor", nativeTurnId: "turn-1" }]);
  });

  it("supports warm in-session forkSession and lightweight forkOnly skipping skills/list and MCP config", async () => {
    const warmFx = fixtureEnv("codex", "fake-codex.mjs");
    const warmAdapter = createCodexAdapter({ env: warmFx.env });
    const warmSession = await warmAdapter.start(startOptions(warmFx.dir));
    sessions.push(warmSession);
    const parentRef = warmSession.nativeRef();
    expect(parentRef).toBeTruthy();
    expect(warmSession.forkSession).toBeTypeOf("function");

    const warmForked = await warmSession.forkSession!(parentRef!, {
      cwd: warmFx.dir,
      fromNativeTurnId: "turn-2",
    });
    expect(warmForked.executor).toBe("codex");
    expect(warmForked.nativeId).toBe(`${parentRef!.nativeId}-fork`);
    expect(warmFx.inbound().filter((f) => f.method === "initialize")).toHaveLength(1);
    expect(warmFx.inbound().find((f) => f.method === "thread/fork")?.params).toMatchObject({
      threadId: parentRef!.nativeId,
      excludeTurns: true,
      deferGoalContinuation: true,
      lastTurnId: "turn-2",
    });

    const coldFx = fixtureEnv("codex", "fake-codex.mjs");
    const coldAdapter = createCodexAdapter({ env: coldFx.env });
    const coldForked = await coldAdapter.fork!(
      { executor: "codex", nativeId: "thread-99" },
      { ...startOptions(coldFx.dir), forkOnly: true },
    );
    sessions.push(coldForked);
    expect(coldForked.nativeRef()).toEqual({ executor: "codex", nativeId: "thread-99-fork" });
    expect(coldFx.inbound().some((f) => f.method === "skills/list")).toBe(false);
    expect(coldFx.inbound().some((f) => f.method === "skills/extraRoots/set")).toBe(false);
    expect(coldFx.inbound().find((f) => f.method === "thread/fork")?.params).toEqual({
      cwd: coldFx.dir,
      threadId: "thread-99",
      excludeTurns: true,
      deferGoalContinuation: true,
    });
  });

  it("stages runtime Library subagents into TOML files and registers agents.<name> in thread/start config", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const libDir = join(fx.dir, "codex-lib");
    const session = await adapter.start(
      startOptions(fx.dir, {
        library: {
          directory: libDir,
          instructions: "",
          guidanceScenario: "default",
          skills: [],
          servers: [],
          hooks: [],
          subagents: [
            {
              name: "sec-reviewer",
              description: "Security reviewer",
              text: "# Security\nAudit auth boundaries.",
              model: "gpt-6-luna",
              effort: "high",
            },
          ],
        },
      }),
    );
    sessions.push(session);
    const startReq = fx.inbound().find((f) => f.method === "thread/start")?.params as {
      config?: Record<string, unknown>;
    };
    expect(startReq.config?.["agents.sec-reviewer"]).toEqual({
      description: "Security reviewer",
      config_file: join(libDir, "agents", "sec-reviewer.toml"),
    });
  });

  it("projects Codex collabAgentToolCall, thread/started, subAgentActivity, and child thread deltas", async () => {
    const { session, events } = await open();
    await session.send(text("subagent-collab"));
    await events.waitFor("turn.done");
    const childId = "019a0000-0000-7000-8000-0000000000bb";
    expect(events.of("subagent.started")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        prompt: "Audit database migrations",
        model: "gpt-6-luna",
      }),
    );
    expect(events.of("subagent.updated")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        title: "Migration Auditor",
        role: "reviewer",
      }),
    );
    expect(events.of("text.delta")).toContainEqual(
      expect.objectContaining({ subagentId: childId, delta: "All migrations valid." }),
    );
    // Duplicate item/started + item/completed for subAgentActivity(completed) must only emit ONE subagent.done.
    expect(events.of("subagent.done").filter((e) => e.subagentId === childId)).toHaveLength(1);
    expect(events.of("subagent.done")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        status: "completed",
        summary: "All migrations valid.",
      }),
    );
  });

  it("reads a reopened child in chronological pages when its new turn has no pushed messages", async () => {
    const { fx, session, events } = await open({ FAKE_PAGED_CHILD: "1", FAKE_REOPEN_CHILD: "1" });
    await session.send(text("subagent-collab"));
    await events.waitFor("turn.done");
    const start = events.events.length;
    await session.send(text("subagent-activity-hydrate"));
    await vi.waitFor(() => expect(events.of("turn.done")).toHaveLength(2));
    const deltas = events.events
      .slice(start)
      .flatMap((e) => (e.type === "text.delta" && e.subagentId ? [e.delta] : []));
    expect(deltas).toEqual(["Previous child turn", "Newest child turn"]);
    const calls = fx.inbound().filter((f) => f.method === "thread/turns/list");
    expect(calls.map((f) => (f.params as { cursor: string | null }).cursor)).toEqual([null, "older"]);
    expect(fx.inbound().some((f) => f.method === "thread/read")).toBe(false);
  });

  it("cleans Codex /root/<name> subAgentActivity paths, suppresses noisy wait tool calls, and hydrates userMessage + summary", async () => {
    const { session, events } = await open();
    await session.send(text("subagent-activity-hydrate"));
    await events.waitFor("turn.done");
    const childId = "019a0000-0000-7000-8000-0000000000dd";

    // Root thread self-activity (`/root`) must never be projected as a phantom subagent.
    expect(new Set(events.of("subagent.started").map((e) => e.subagentId))).toEqual(new Set([childId]));

    expect(events.of("subagent.started")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        title: "read_witness",
        model: "gpt-6-luna",
      }),
    );
    expect(events.of("subagent.started")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        prompt: "Read witness.txt and report value",
      }),
    );
    expect(events.of("tool.started").some((e) => e.callId === "wait-1")).toBe(false);
    expect(events.of("tool.started")).toContainEqual(expect.objectContaining({ subagentId: childId, callId: "ce1" }));
    // Duplicate item/started + item/completed for subAgentActivity(completed) must only emit ONE subagent.done.
    expect(events.of("subagent.done").filter((e) => e.subagentId === childId)).toHaveLength(1);
    expect(events.of("subagent.done")).toContainEqual(
      expect.objectContaining({
        subagentId: childId,
        status: "completed",
        summary: "Hydrated child message",
        output: "Hydrated child message",
      }),
    );
  });

  it("supports native thread titles on open, live thread/name/updated, thread/name/set, and thread/list", async () => {
    const { fx, adapter, session, events } = await open({ FAKE_CODEX_THREAD_NAME: "Initial Codex Title" });
    expect(adapter.capabilities()).toMatchObject({ nativeTitles: true, renameNativeSession: true });
    expect(await events.waitFor("session.title")).toEqual({
      type: "session.title",
      title: "Initial Codex Title",
      source: "native",
    });

    // Live root + subagent thread/name/updated notifications (root duplicate must be deduplicated).
    await session.send(text("title-flow"));
    await events.waitFor("turn.done");
    expect(events.of("session.title").map((e) => e.title)).toEqual(["Initial Codex Title", "Debug SQLite Lock"]);
    expect(events.of("subagent.updated")).toContainEqual(
      expect.objectContaining({
        subagentId: "019a0000-0000-7000-8000-0000000000cc",
        title: "Inspect Index Queries",
      }),
    );

    // Bidirectional write-back via thread/name/set.
    expect(await session.setTitle?.("Renamed From Host")).toBe(true);
    const renameReq = fx.inbound().find((f) => f.method === "thread/name/set") as {
      params?: { threadId?: string; name?: string };
    };
    expect(renameReq?.params).toEqual({
      threadId: session.nativeRef()?.nativeId,
      name: "Renamed From Host",
    });

    // RPC fallback thread/list reads Codex v2 Thread.name (not t.title).
    const emptyHome = fixtureEnv("codex", "fake-codex.mjs", {
      CODEX_HOME: join(fx.dir, "empty-codex-home"),
      FAKE_CODEX_THREAD_NAME: "Listed From Thread Name",
    });
    const listed = await createCodexAdapter({ env: emptyHome.env }).listNativeSessions?.(emptyHome.dir);
    expect(listed?.[0]).toMatchObject({
      executor: "codex",
      title: "Listed From Thread Name",
    });
  });

  it("captures Codex skills/list into SkillDiscoveryEntry[] on session.listDiscoveredSkills() and SlashCommandCatalog", async () => {
    const { fx, adapter, session, events } = await open();
    await events.waitFor("commands.updated");

    const skillsListCallsBefore = fx.inbound().filter((f) => f.method === "skills/list").length;
    expect(skillsListCallsBefore).toBe(1);

    // Live session.listDiscoveredSkills() queries skills/list and retains disabled skills with enabled: false.
    const discovered = await session.listDiscoveredSkills?.();
    expect(discovered).toEqual([
      {
        name: "ramulus-review",
        nativePath: "/trusted/skills/ramulus-review/SKILL.md",
        scope: "repo",
        enabled: true,
      },
      {
        name: "disabled-skill",
        nativePath: "/trusted/skills/disabled/SKILL.md",
        scope: "user",
        enabled: false,
      },
    ]);
    expect(fx.inbound().filter((f) => f.method === "skills/list")).toHaveLength(2);
    // Polling listDiscoveredSkills() must not spam duplicate commands.updated events.
    expect(events.of("commands.updated")).toHaveLength(1);

    // After session.close(), listDiscoveredSkills() cleanly returns the last discovered snapshot.
    await session.close();
    expect(await session.listDiscoveredSkills?.()).toEqual(discovered);

    // Adapter listCommands() + discoveredSkillsFromCommands() aligns with SlashCommandCatalog.discoveredSkills.
    const commands = (await adapter.listCommands?.(fx.dir)) ?? [];
    const catalog = SlashCommandCatalog.parse({
      workspaceId: "ws-1",
      executor: "codex",
      agentId: null,
      commands,
      discoveredSkills: discoveredSkillsFromCommands(commands),
      origin: "workspace_probe",
      probedAt: Date.now(),
    });
    expect(catalog.discoveredSkills).toEqual([
      {
        name: "ramulus-review",
        nativePath: "/trusted/skills/ramulus-review/SKILL.md",
        scope: "repo",
        enabled: true,
      },
    ]);

    // Parser upgrades a disabled entry when a subsequent enabled entry has the same name.
    const parsed = parseCodexSkills({
      data: [
        {
          cwd: fx.dir,
          skills: [
            { name: "companion-main", path: "", scope: "user", enabled: false },
            {
              name: "companion-main",
              path: "/repo/.agents/skills/companion-main/SKILL.md",
              scope: "repo",
              enabled: true,
            },
          ],
        },
      ],
    });
    expect(parsed.discoveredSkills).toEqual([
      {
        name: "companion-main",
        nativePath: "/repo/.agents/skills/companion-main/SKILL.md",
        scope: "repo",
        enabled: true,
      },
    ]);
  });

  it("captures Claude initialize and ACP available_commands_update skills into SkillDiscoveryEntry[]", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-m1c-claude-acp-"));
    tempDirs.push(dir);

    // 1. Deterministic fake Claude CLI returning commands + skills on initialize and system:init.
    const fakeClaude = join(dir, "fake-claude.mjs");
    writeFileSync(
      fakeClaude,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.type === "control_request" && frame.request?.subtype === "initialize") {
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: frame.request_id,
        response: {
          commands: [
            { name: "compact", description: "Compact context", builtin: true },
            { name: "ramulus-companion-main", description: "Companion main discipline (project)", path: "/companion/.claude/skills/ramulus-companion-main/SKILL.md" },
            { name: "legacy-disabled", description: "Old skill (user)", enabled: false }
          ],
          skills: [{ name: "workspace-audit", scope: "project", path: "/companion/.claude/skills/workspace-audit/SKILL.md", enabled: true }]
        }
      }
    });
  } else if (frame.type === "user") {
    send({ type: "system", subtype: "init", session_id: "claude-s1", skills: ["ramulus-companion-main", "runtime-extra"] });
    send({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "claude-s1" });
  }
});
`,
    );
    chmodSync(fakeClaude, 0o755);

    const claudeAdapter = createClaudeAdapter({ env: { ...process.env, [binaryOverrideVar("claude")]: fakeClaude } });
    const claudeSession = await claudeAdapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(claudeSession);

    expect(await claudeSession.listDiscoveredSkills?.()).toEqual([
      {
        name: "ramulus-companion-main",
        nativePath: "/companion/.claude/skills/ramulus-companion-main/SKILL.md",
        scope: "project",
        enabled: true,
      },
      {
        name: "legacy-disabled",
        nativePath: null,
        scope: "user",
        enabled: false,
      },
      {
        name: "workspace-audit",
        nativePath: "/companion/.claude/skills/workspace-audit/SKILL.md",
        scope: "project",
        enabled: true,
      },
    ]);

    const claudeEvents = new EventLog(claudeSession);
    await claudeSession.send(text("hi"));
    await claudeEvents.waitFor("turn.done");
    expect(await claudeSession.listDiscoveredSkills?.()).toEqual([
      {
        name: "ramulus-companion-main",
        nativePath: "/companion/.claude/skills/ramulus-companion-main/SKILL.md",
        scope: "project",
        enabled: true,
      },
      {
        name: "legacy-disabled",
        nativePath: null,
        scope: "user",
        enabled: false,
      },
      {
        name: "workspace-audit",
        nativePath: "/companion/.claude/skills/workspace-audit/SKILL.md",
        scope: "project",
        enabled: true,
      },
      {
        name: "runtime-extra",
        nativePath: null,
        scope: null,
        enabled: true,
      },
    ]);

    // 2. Deterministic fake ACP agent emitting available_commands_update before and after session/new.
    const fakeAcp = join(dir, "fake-acp-skills.mjs");
    writeFileSync(
      fakeAcp,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  if (frame.method === "initialize") {
    send({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });
  } else if (frame.method === "session/new") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-s1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "plan", description: "Create a plan", _meta: { commandType: "builtin" } },
            {
              name: "skill:ramulus-companion-main",
              description: "Companion skill (project)",
              _meta: { commandType: "skill", path: "/companion/.opencode/skills/ramulus-companion-main/SKILL.md" }
            },
            {
              name: "custom-skill",
              description: "Custom skill",
              _meta: { commandType: "skill", scope: "user", enabled: false }
            }
          ]
        }
      }
    });
    send({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "acp-s1", modes: { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }] } } });
  }
});
`,
    );
    chmodSync(fakeAcp, 0o755);

    const acpWork = join(dir, "acp-ws");
    mkdirSync(acpWork, { recursive: true });
    const acpAdapter = createAcpAdapter(opencodeConfig, {
      env: { ...process.env, [binaryOverrideVar("opencode")]: fakeAcp },
    });
    const acpSession = await acpAdapter.start(startOptions(acpWork, { permissionMode: "auto" }));
    sessions.push(acpSession);

    expect(await acpSession.listDiscoveredSkills?.()).toEqual([
      {
        name: "ramulus-companion-main",
        nativePath: "/companion/.opencode/skills/ramulus-companion-main/SKILL.md",
        scope: "project",
        enabled: true,
      },
      {
        name: "custom-skill",
        nativePath: null,
        scope: "user",
        enabled: false,
      },
    ]);

    // Parser unit assertions for Claude & ACP helpers.
    const claudeParsed = parseClaudeCommandsWithSkills([
      { name: "help", description: "Help", builtin: true },
      { name: "my-skill", description: "Do thing (user)" },
    ]);
    expect(claudeParsed.discoveredSkills).toEqual([
      { name: "my-skill", nativePath: null, scope: "user", enabled: true },
    ]);
    const acpParsed = parseAcpCommandsWithSkills("devin", [
      { name: "workspace", description: "System cmd", _meta: { "cognition.ai/category": "System" } },
      { name: "skill:deploy", description: "Deploy app (repo)", _meta: { commandType: "skill" } },
    ]);
    expect(acpParsed.discoveredSkills).toEqual([{ name: "deploy", nativePath: null, scope: "repo", enabled: true }]);
  }, 15_000);

  it("listCommands stages Codex library skills with executor:'codex' (ramulus-env without stubs + user agents/openai.yaml stubs)", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const libDir = join(fx.dir, "codex-list-lib");
    await adapter.listCommands?.(fx.dir, {
      library: {
        directory: libDir,
        instructions: "L0 guidance",
        guidanceScenario: "default",
        skillRouter: { enabled: true, generateSlashStubs: true },
        skills: [
          {
            kind: "skill",
            name: "ramulus-core",
            description: "Core Ramulus skill",
            text: "# Core",
            source: "builtin",
          },
          {
            kind: "skill",
            name: "user-deploy",
            description: "Deploy workflow",
            text: "# Deploy",
            source: "library",
          },
        ],
        servers: [],
        hooks: [],
      },
    });
    const skillsRoot = join(libDir, "skills");
    // Built-in skill staged under ramulus-env/.skills with zero top-level stub
    expect(readFileSync(join(skillsRoot, "ramulus-env", "SKILL.md"), "utf8")).toContain("ramulus-core");
    expect(existsSync(join(skillsRoot, "ramulus-core"))).toBe(false);
    // User routed skill received Codex-specific `agents/openai.yaml` stub because executor:"codex" was passed!
    expect(readFileSync(join(skillsRoot, "user-deploy", "agents", "openai.yaml"), "utf8")).toContain(
      "allow_implicit_invocation: false",
    );
  });

  it("clears the staged system skill router when resuming with no adopted skills", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    const adapter = createCodexAdapter({ env: fx.env });
    const library: LibraryLaunch = {
      directory: join(fx.dir, "library"),
      instructions: "",
      guidanceScenario: "default",
      skills: [{ kind: "skill", name: "ramulus-core", description: "Core CLI", text: "# Core", source: "builtin" }],
      servers: [],
      hooks: [],
    };
    const first = await adapter.start(startOptions(fx.dir, { library }));
    sessions.push(first);
    const ref = first.nativeRef()!;
    const router = join(library.directory, "skills", "ramulus-env", "SKILL.md");
    expect(existsSync(router)).toBe(true);
    await first.close();

    const resumed = await adapter.resume!(ref, startOptions(fx.dir, { library: { ...library, skills: [] } }));
    sessions.push(resumed);
    expect(existsSync(router)).toBe(false);
    expect(fx.inbound().filter((frame) => frame.method === "skills/extraRoots/set")).toHaveLength(1);
  });

  it("allows child subagent server requests with subagentId, withdraws on child resolve, and rejects unknown threads", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-child-req-"));
    tempDirs.push(dir);
    const logFile = join(dir, "rpc.jsonl");
    const fakeCodex = join(dir, "fake-codex-child-req.mjs");
    const rootId = "019a0000-0000-7000-8000-0000000000a1";
    const childId = "019a0000-0000-7000-8000-0000000000c1";
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const record = (f) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(f) + "\\n");
const rootId = ${JSON.stringify(rootId)};
const childId = ${JSON.stringify(childId)};
let answered = 0;
let rejectedUnknown = false;
const maybeComplete = () => {
  if (answered === 2 && rejectedUnknown) {
    send({ method: "turn/completed", params: { threadId: rootId, turn: { id: "turn-1", status: "completed", items: [] } } });
  }
};
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  record(f);
  if (f.method === "initialize") {
    send({ id: f.id, result: { userAgent: "fake/0.172.0" } });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: rootId } } });
  } else if (f.method === "turn/start") {
    send({ id: f.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: rootId, turn: { id: "turn-1", status: "inProgress" } } });
    send({
      method: "thread/started",
      params: { thread: { id: childId, parentThreadId: rootId, agentNickname: "Child Worker" } },
    });
    // 1. Unknown/unrelated thread must be rejected with -32601.
    send({
      id: 201,
      method: "item/commandExecution/requestApproval",
      params: { threadId: "unknown-thread-999", itemId: "bad-cmd", command: "whoami", cwd: "/w" },
    });
    // 2. Known child thread command approval must surface with subagentId.
    send({
      id: 202,
      method: "item/commandExecution/requestApproval",
      params: { threadId: childId, itemId: "child-cmd", command: "pnpm test", cwd: "/w" },
    });
    // 3. Known child thread question must surface with subagentId.
    send({
      id: 203,
      method: "item/tool/requestUserInput",
      params: {
        threadId: childId,
        itemId: "child-q",
        questions: [{ id: "env", header: "Env", question: "Which env?", options: [{ label: "dev", description: "" }] }],
      },
    });
    // 4. Child request resolved notification must withdraw the pending request.
    send({
      id: 204,
      method: "item/fileChange/requestApproval",
      params: { threadId: childId, itemId: "child-fc", reason: "edit" },
    });
    setTimeout(() => {
      send({ method: "serverRequest/resolved", params: { threadId: childId, requestId: 204 } });
    }, 15);
  } else if (!f.method) {
    if (f.id === 201 && f.error?.code === -32601) {
      rejectedUnknown = true;
      maybeComplete();
    } else if (f.id === 202 || f.id === 203) {
      answered += 1;
      maybeComplete();
    }
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const adapter = createCodexAdapter({ env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex } });
    const session = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("go"));
    await EventLog.until(
      () =>
        events.of("permission.requested").length === 2 &&
        events.of("question.requested").length === 1 &&
        events.of("request.cancelled").length === 1,
    );

    const perms = events.of("permission.requested");
    expect(perms.map((p) => p.toolCallId)).toEqual(["child-cmd", "child-fc"]);
    expect(perms[0]?.subagentId).toBe(childId);
    expect(perms[1]?.subagentId).toBe(childId);
    expect(events.of("request.cancelled")[0]?.requestId).toBe(perms[1]?.requestId);

    const q = events.of("question.requested")[0]!;
    expect(q.subagentId).toBe(childId);

    await session.answer(perms[0]!.requestId, { kind: "permission", optionId: "accept" });
    await session.answer(q.requestId, { kind: "question", answers: { env: ["dev"] } });
    await events.waitFor("turn.done");

    const logged = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(logged).toContainEqual(
      expect.objectContaining({ id: 201, error: expect.objectContaining({ code: -32601 }) }),
    );
    expect(logged).toContainEqual({ id: 202, result: { decision: "accept" } });
    expect(logged).toContainEqual({ id: 203, result: { answers: { env: { answers: ["dev"] } } } });
  });

  it("accepts empty optional MCP elicitation forms and declines when required fields are missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-elicit-"));
    tempDirs.push(dir);
    const logFile = join(dir, "rpc.jsonl");
    const fakeCodex = join(dir, "fake-codex-elicit.mjs");
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const record = (f) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(f) + "\\n");
const rootId = "thread-elicit";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  record(f);
  if (f.method === "initialize") {
    send({ id: f.id, result: { userAgent: "fake/0.172.0" } });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: rootId } } });
  } else if (f.method === "turn/start") {
    send({ id: f.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: rootId, turn: { id: "turn-1", status: "inProgress" } } });
    send({
      id: 301,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: rootId,
        mode: "form",
        serverName: "optional-srv",
        message: "Optional notes",
        requestedSchema: { type: "object", properties: { note: { type: "string" } } },
      },
    });
  } else if (!f.method && f.id === 301) {
    send({
      id: 302,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: rootId,
        mode: "form",
        serverName: "required-srv",
        message: "Required label",
        requestedSchema: {
          type: "object",
          properties: { label: { type: "string" }, note: { type: "string" } },
          required: ["label"],
        },
      },
    });
  } else if (!f.method && f.id === 302) {
    send({ method: "turn/completed", params: { threadId: rootId, turn: { id: "turn-1", status: "completed", items: [] } } });
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const adapter = createCodexAdapter({ env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex } });
    const session = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("elicit"));
    const first = await events.waitFor("question.requested");
    await session.answer(first.requestId, { kind: "question", answers: {} });

    await EventLog.until(() => events.of("question.requested").length === 2);
    const second = events.of("question.requested")[1]!;
    await session.answer(second.requestId, { kind: "question", answers: { note: ["only optional"] } });
    await events.waitFor("turn.done");

    const responses = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((f) => !f.method);
    expect(responses).toEqual([
      { id: 301, result: { action: "accept", content: {}, _meta: null } },
      { id: 302, result: { action: "decline", content: null, _meta: null } },
    ]);
  });

  it("passes includeTurns: true on thread/read RPC history fallback, preserves reasoningTokens, forwards probe binaryOverride, and wakes child read waiters on close()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-rpc-fixes-"));
    tempDirs.push(dir);
    const fakeCodex = join(dir, "fake-codex-fixes.mjs");
    writeFileSync(
      fakeCodex,
      `#!${process.execPath}
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.172.0\\n");
  process.exit(0);
}
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const rootId = "thread-root-fix";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.method === "initialize") {
    send({ id: f.id, result: { userAgent: "fake/0.172.0" } });
  } else if (f.method === "account/read") {
    send({ id: f.id, result: { account: { type: "apiKey" }, requiresOpenaiAuth: true } });
  } else if (f.method === "model/list") {
    send({ id: f.id, result: { data: [{ id: "m-override", model: "m-override", displayName: "Override Model", isDefault: true, supportedReasoningEfforts: [] }], nextCursor: null } });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/read") {
    if (f.params?.includeTurns === true) {
      send({
        id: f.id,
        result: {
          thread: {
            id: f.params.threadId,
            turns: [
              {
                status: "completed",
                startedAt: 1700000000,
                items: [
                  { type: "userMessage", text: "Hello RPC" },
                  { type: "agentMessage", text: "Hi from thread/read" },
                ],
              },
            ],
          },
        },
      });
    } else {
      send({ id: f.id, result: { thread: { id: f.params.threadId, turns: [] } } });
    }
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: rootId } } });
  } else if (f.method === "turn/start") {
    const turnId = "turn-" + f.id;
    const prompt = f.params?.input?.[0]?.text || "";
    send({ id: f.id, result: { turn: { id: turnId, status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: rootId, turn: { id: turnId, status: "inProgress" } } });
    if (prompt === "reasoning-usage") {
      send({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: rootId,
          turnId,
          tokenUsage: {
            total: { totalTokens: 200, inputTokens: 100, outputTokens: 100, reasoningOutputTokens: 42 },
            last: { totalTokens: 200, inputTokens: 100, cachedInputTokens: 20, outputTokens: 100, reasoningOutputTokens: 42 },
            modelContextWindow: 200000,
          },
        },
      });
      send({ method: "turn/completed", params: { threadId: rootId, turn: { id: turnId, status: "completed", items: [] } } });
    } else if (prompt === "stall-child-reads") {
      // Spawn and complete 3 child threads without live stream so 2 fill MAX_CHILD_READS and the 3rd queues in #finalReadWaiters.
      for (const cid of ["child-1", "child-2", "child-3"]) {
        send({ method: "item/started", params: { threadId: rootId, turnId, item: { type: "subAgentActivity", id: "s-" + cid, agentThreadId: cid, agentPath: "/root/" + cid, kind: "started" } } });
        send({ method: "item/started", params: { threadId: rootId, turnId, item: { type: "subAgentActivity", id: "c-" + cid, agentThreadId: cid, agentPath: "/root/" + cid, kind: "completed" } } });
      }
    }
  } else if (f.method === "thread/turns/list") {
    // Intentionally never reply to keep child read slots occupied until close().
  } else if (f.id !== undefined) {
    send({ id: f.id, error: { code: -32601, message: "not implemented" } });
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    // 1. probeOptions.binaryOverride works even when PATH has no codex binary.
    const probeOnlyAdapter = createCodexAdapter({ env: { PATH: "/nonexistent" } });
    expect((await probeOnlyAdapter.probe()).status).toBe("not-installed");
    const readiness = await probeOnlyAdapter.probe(undefined, undefined, { binaryOverride: fakeCodex });
    expect(readiness).toMatchObject({ status: "ready", version: "0.172.0", binary: fakeCodex });
    expect(readiness.models.map((m) => m.id)).toEqual(["m-override"]);

    // 2. readCodexHistoryViaRpc passes includeTurns: true on thread/read.
    const adapter = createCodexAdapter({
      env: { ...process.env, CODEX_HOME: join(dir, "empty-codex"), [binaryOverrideVar("codex")]: fakeCodex },
    });
    const turns = await adapter.readNativeHistory?.({ executor: "codex", nativeId: "t-rpc-1" }, dir);
    expect(turns).toEqual([
      {
        turnIndex: 1,
        userText: "Hello RPC",
        assistantText: "Hi from thread/read",
        status: "completed",
        timestamp: 1700000000,
      },
    ]);

    // 3. reasoningTokens is preserved on usage events.
    const session = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(session);
    const events = new EventLog(session);
    await session.send(text("reasoning-usage"));
    await events.waitFor("turn.done");
    expect(events.of("usage")).toEqual([
      {
        type: "usage",
        inputTokens: 100,
        outputTokens: 100,
        cacheReadTokens: 20,
        reasoningTokens: 42,
        contextWindow: 200000,
      },
    ]);

    // 4. close() resolves promptly even when 3rd child hydration is waiting in #finalReadWaiters.
    await session.send(text("stall-child-reads"));
    await EventLog.until(() => events.of("subagent.started").length === 3);
    await expect(
      Promise.race([
        session.close().then(() => "closed"),
        new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 4_000)),
      ]),
    ).resolves.toBe("closed");
    await events.waitEnd();
  });

  it("awaits Codex thread/compact/start completion, sends only { threadId }, captures post-compact tokenUsage, deduplicates thread/compacted, and rejects failed turns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-codex-compact-"));
    tempDirs.push(dir);
    const logFile = join(dir, "rpc.jsonl");
    const fakeCodex = join(dir, "fake-codex-compact.mjs");
    const rootId = "thread-compact-1";
    writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const record = (f) => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(f) + "\\n");
let compactCall = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  record(f);
  if (f.method === "initialize") {
    send({ id: f.id, result: { userAgent: "fake/0.174.0" } });
  } else if (f.method === "skills/list") {
    send({ id: f.id, result: { data: [] } });
  } else if (f.method === "thread/start") {
    send({ id: f.id, result: { thread: { id: ${JSON.stringify(rootId)} } } });
  } else if (f.method === "turn/start") {
    send({ id: f.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId: ${JSON.stringify(rootId)}, turn: { id: "turn-1", status: "inProgress" } } });
    send({
      method: "thread/tokenUsage/updated",
      params: { threadId: ${JSON.stringify(rootId)}, turnId: "turn-1", tokenUsage: { modelContextWindow: 200000, last: { inputTokens: 62000, outputTokens: 800, cachedInputTokens: 10000 } } },
    });
    send({ method: "turn/completed", params: { threadId: ${JSON.stringify(rootId)}, turn: { id: "turn-1", status: "completed", items: [] } } });
  } else if (f.method === "thread/compact/start") {
    compactCall += 1;
    send({ id: f.id, result: {} });
    const tid = "compact-turn-" + compactCall;
    if (compactCall === 2) {
      const base = {threadId: ${JSON.stringify(rootId)}, turnId: tid};
      send({method: "turn/started", params: {...base, turn: {id: tid, status: "inProgress"}}});
      const item = {type: "contextCompaction", id: "cmp-2"};
      send({method: "item/started", params: {...base,item}});
      for(const last of [{inputTokens: 15200, outputTokens: 69, totalTokens: 15269}, {inputTokens: 0, outputTokens: 0, totalTokens: 8000}]) {
        send({method: "thread/tokenUsage/updated", params: {...base,tokenUsage: {total: {totalTokens: 78069}, last, modelContextWindow: 200000}}});
      }
      send({method: "item/completed", params:{...base,item}});
      send({method: "turn/completed", params: {...base,turn: {id:tid, status:"completed",items:[]}}});
    } else if (compactCall === 1) {
      setTimeout(() => {
        send({ method: "turn/started", params: { threadId: ${JSON.stringify(rootId)}, turn: { id: tid, status: "inProgress" } } });
        send({ method: "item/completed", params: { threadId: ${JSON.stringify(rootId)}, turnId: tid, item: { type: "contextCompaction", id: "cmp-1" } } });
        // Also send deprecated thread/compacted for the same turn to verify deduplication.
        send({ method: "thread/compacted", params: { threadId: ${JSON.stringify(rootId)}, turnId: tid } });
        send({
          method: "thread/tokenUsage/updated",
          params: { threadId: ${JSON.stringify(rootId)}, turnId: tid, tokenUsage: { modelContextWindow: 200000, last: { inputTokens: 14500, outputTokens: 0 } } },
        });
        send({ method: "turn/completed", params: { threadId: ${JSON.stringify(rootId)}, turn: { id: tid, status: "completed", items: [] } } });
      }, 30);
    } else {
      setTimeout(() => {
        send({ method: "turn/started", params: { threadId: ${JSON.stringify(rootId)}, turn: { id: tid, status: "inProgress" } } });
        send({ method: "turn/completed", params: { threadId: ${JSON.stringify(rootId)}, turn: { id: tid, status: "failed", error: { message: "context too short to compact" }, items: [] } } });
      }, 20);
    }
  }
});
`,
    );
    chmodSync(fakeCodex, 0o755);

    const adapter = createCodexAdapter({ env: { ...process.env, [binaryOverrideVar("codex")]: fakeCodex } });
    const session = await adapter.start(startOptions(dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("hi"));
    await events.waitFor("turn.done");
    events.events.length = 0;

    // 1. Compaction sends ONLY { threadId }, awaits turn/completed, updates usage, emits ONE context.compacted, and leaks NO turn.done.
    await session.compact?.("ignored by schema");
    const logged = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { method?: string; params?: Record<string, unknown> });
    const compactReq = logged.find((m) => m.method === "thread/compact/start");
    expect(compactReq?.params).toEqual({ threadId: rootId });

    const compactedEv = await events.waitFor("context.compacted");
    expect(events.of("turn.done")).toHaveLength(0);
    expect(events.of("usage")).toEqual([
      expect.objectContaining({ scope: "context", inputTokens: 14500, outputTokens: 0, contextWindow: 200000 }),
    ]);
    expect(events.of("context.compacted")).toHaveLength(1);
    expect(compactedEv).toMatchObject({
      tokensBefore: 62800,
      tokensAfter: 14500,
    });

    events.events.length = 0;
    await session.compact?.();
    expect(await events.waitFor("context.compacted")).toMatchObject({ tokensBefore: 14500, tokensAfter: 8000 });
    expect(events.of("usage")).toMatchObject([{ scope: "context", contextTokens: 8000 }]);

    // Failed compaction turn rejects honestly without emitting context.compacted.
    events.events.length = 0;
    await expect(session.compact?.()).rejects.toThrow(/context too short to compact/i);
    expect(events.of("context.compacted")).toHaveLength(0);
    expect(events.of("turn.done")).toHaveLength(0);
  });
});
