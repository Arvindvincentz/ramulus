import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentSession, SlashCommandCatalog } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { PiGoalBranch } from "./internal/pi-goal.ts";
import { binaryOverrideVar } from "./internal/process.ts";
import { discoveredSkillsFromCommands, parsePiCommands } from "./internal/slash-commands.ts";
import { createPiAdapter, derivePiThinkingLevels, PI_THINKING_LEVELS } from "./pi.ts";
import { EventLog, fixtureEnv, startOptions } from "./testing/harness.ts";

const sessions: AgentSession[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function open(model: string | null = "prov/m2") {
  const fx = fixtureEnv("pi", "fake-pi.mjs");
  const adapter = createPiAdapter({ env: fx.env });
  const session = await adapter.start(startOptions(fx.dir, { permissionMode: "auto", model, effort: "high" }));
  sessions.push(session);
  return { fx, adapter, session, events: new EventLog(session) };
}

const text = (t: string) => ({ text: t, mentions: [] });

describe("pi adapter", () => {
  it("retains RPC models without guessing defaults or sign-out when state and provider checks fail", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_STATE_FAILURE: "1", FAKE_PI_AUTH_FAILURE: "1" });
    const result = await createPiAdapter({ env: fx.env }).probe();
    expect(result).toMatchObject({ status: "partial", auth: { state: "unknown" } });
    expect(result.models).toContainEqual(expect.objectContaining({ id: "prov/m2", isDefault: false }));
  });

  it("reads only the selected branch and rejects malformed or legacy goal entries", () => {
    const branch = new PiGoalBranch();
    const goal = {
      id: "g",
      text: "A",
      status: "budget_limited",
      startedAt: 10,
      updatedAt: 15,
      iteration: 1,
      tokensUsed: 2,
      tokenBudget: 1,
      baselineTokens: 0,
      timeUsedSeconds: 0.5,
    };
    const entry = { type: "custom", customType: "goal-state", id: "a", parentId: null, data: { goal } };
    const entries = [
      entry,
      { id: "b", type: "message", parentId: "a" },
      { ...entry, id: "c", parentId: "a", data: { goal: null } },
    ];
    expect(branch.apply({ entries, leafId: "b" }, "session")).toMatchObject({
      nativeId: "session",
      objective: "A",
      status: "budgetLimited",
      timeUsedSeconds: 0,
    });
    expect(branch.cursor).toBe("c");
    expect(branch.apply({ entries: [], leafId: "c" }, "session")).toBeNull();
    expect(branch.apply({ entries: [], leafId: "missing" }, "session")).toBeUndefined();
    for (const data of [
      { goal, queue: [] },
      { goal: { ...goal, tokensUsed: -1 } },
      { goal: { ...goal, status: "queued" } },
      { goal: { ...goal, text: " " } },
    ]) {
      expect(new PiGoalBranch().apply({ entries: [{ ...entry, data }], leafId: "a" }, "session")).toBeUndefined();
    }
  });

  it("projects verified pi-goal entries and keeps extension-started runs alive through native pause", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_GOAL: "@schovest" });
    const session = await createPiAdapter({ env: fx.env }).start(startOptions(fx.dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);
    const initial = await events.waitFor("goal.updated");
    expect(initial).toMatchObject({ nativeId: "pi-sess-1", goal: null });
    expect(events.events[0]?.type).toBe("session.ref");
    await session.send(text("/goal --tokens 100k Fix Case"));
    await EventLog.until(() => events.of("goal.updated").at(-1)?.goal?.status === "active");
    expect(events.of("goal.updated").at(-1)?.goal).toMatchObject({
      nativeId: "pi-sess-1",
      objective: "Fix Case",
      tokensUsed: 40,
      tokenBudget: 100000,
      timeUsedSeconds: 2,
    });
    expect(events.of("turn.done")).toHaveLength(0);
    await session.steer?.(text("/goal pause"));
    await events.waitFor("turn.done");
    expect(events.of("goal.updated").at(-1)?.goal?.status).toBe("paused");
    await session.send(text("/goal status"));
    expect(await events.waitFor("status.notice")).toMatchObject({ level: "info", message: "Goal status" });
    await session.send(text("/goal clear"));
    await EventLog.until(() => events.of("turn.done").length === 3);
    expect(events.of("goal.updated").map((event) => event.goal?.status)).toEqual([
      undefined,
      "active",
      "paused",
      undefined,
    ]);
    expect(
      fx
        .inbound()
        .filter((frame) => frame.type === "prompt")
        .map((frame) => frame.message),
    ).toEqual(["/goal --tokens 100k Fix Case", "/goal pause", "/goal status", "/goal clear"]);
    expect(fx.inbound()).toContainEqual(expect.objectContaining({ type: "get_entries", since: "s0" }));
  });

  it("supports native updateGoal controls (pause, edit, budget, resume with continuation, clear) for pi-goal", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_GOAL: "@schovest" });
    const session = await createPiAdapter({ env: fx.env }).start(startOptions(fx.dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);
    await events.waitFor("goal.updated");
    await session.send(text("/goal --tokens 100k Fix Case"));
    await EventLog.until(() => events.of("goal.updated").at(-1)?.goal?.status === "active");
    expect(events.of("goal.updated").at(-1)?.goal?.controls).toEqual({
      edit: true,
      pause: true,
      resume: true,
      clear: true,
      budget: true,
      refresh: true,
    });
    const paused = await session.updateGoal!({ kind: "pause" });
    expect(paused).toMatchObject({ status: "paused", objective: "Fix Case" });
    await EventLog.until(() => events.of("turn.done").length === 1);
    const edited = await session.updateGoal!({ kind: "edit", objective: "Fix Case v2" });
    expect(edited).toMatchObject({ status: "paused", objective: "Fix Case v2" });
    await expect(session.updateGoal!({ kind: "budget", tokenBudget: null })).rejects.toThrow(/positive token budget/i);
    const budgeted = await session.updateGoal!({ kind: "budget", tokenBudget: 250000 });
    expect(budgeted).toMatchObject({ status: "paused", tokenBudget: 250000, objective: "Fix Case v2" });
    const resumed = await session.updateGoal!({ kind: "resume" });
    expect(resumed).toMatchObject({ status: "active" });
    await EventLog.until(() => events.of("turn.nativeAnchor").some((e) => e.goalContinuation === true));
    await EventLog.until(() => events.of("turn.done").length === 2);
    expect(await session.updateGoal!({ kind: "clear" })).toBeNull();
  });

  it("does not query goal history for unrelated extensions named goal", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_GOAL: "@other" });
    const session = await createPiAdapter({ env: fx.env }).start(startOptions(fx.dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);
    await session.send(text("/goal clear"));
    await events.waitFor("turn.done");
    expect(events.of("goal.updated")).toEqual([]);
    expect(fx.inbound().some((frame) => frame.type === "get_entries")).toBe(false);
  });

  it("publishes a new Pi ref only after the file exists and then reads the first goal snapshot", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_GOAL: "@schovest", FAKE_PI_DELAYED_SESSION: "1" });
    const adapter = createPiAdapter({ env: fx.env });
    const readOnly = await adapter.start(startOptions(fx.dir, { permissionMode: "read-only" }));
    sessions.push(readOnly);
    const first = new EventLog(readOnly);
    await readOnly.send(text("/goal status"));
    await first.waitFor("turn.done");
    expect(readOnly.nativeRef()).toBeNull();
    expect(first.of("session.ref")).toEqual([]);
    expect(first.of("goal.updated")).toEqual([]);
    expect(fx.inbound().some((frame) => frame.type === "get_entries")).toBe(false);
    await readOnly.close();

    const auto = await adapter.start(startOptions(fx.dir, { permissionMode: "auto" }));
    sessions.push(auto);
    const events = new EventLog(auto);
    await auto.send(text("/goal --tokens 100k Fix Case"));
    expect(await events.waitFor("goal.updated")).toMatchObject({
      nativeId: "pi-sess-1",
      goal: { objective: "Fix Case", status: "active" },
    });
    expect(
      events.events
        .filter((event) => event.type === "session.ref" || event.type === "goal.updated")
        .map((event) => event.type),
    ).toEqual(["session.ref", "goal.updated"]);
    expect(auto.nativeRef()?.nativeId).toBe("pi-sess-1");
    expect(fx.inbound().find((frame) => frame.type === "get_entries")).not.toHaveProperty("since");
    await auto.steer?.(text("/goal pause"));
    await events.waitFor("turn.done");
    expect(events.of("session.ref")).toHaveLength(1);
  });

  it("probes login with `pi auth check` for the current model and lists models", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_VERSION: "1.6.0" });
    const readiness = await createPiAdapter({ env: fx.env }).probe();
    expect(readiness).toMatchObject({ status: "ready", version: "1.6.0" });
    expect(readiness.models).toEqual([
      {
        id: "prov/m1",
        label: "M1",
        efforts: ["off", "minimal", "low", "medium", "high"],
        defaultEffort: "medium",
        isDefault: true,
      },
      { id: "prov/m2", label: "M2", efforts: [], defaultEffort: null, effortsKnown: true, isDefault: false },
    ]);
    expect(
      fx.log().some((e) => JSON.stringify(e.argv) === JSON.stringify(["--mode", "rpc", "--no-session", "--no-mcp"])),
    ).toBe(true);
    expect((await createPiAdapter({ env: { ...fx.env, FAKE_LOGGED_OUT: "1" } }).probe()).status).toBe("needs-login");
  });

  it("starts in rpc mode, selects the model natively and reports the session id", async () => {
    const { fx, session } = await open();
    expect(session.nativeRef()).toEqual({ executor: "pi", nativeId: "pi-sess-1" });
    expect(fx.argv()).toEqual(["--mode", "rpc"]);
    const inbound = fx.inbound();
    expect(inbound.find((f) => f.type === "set_model")).toMatchObject({ provider: "prov", modelId: "m2" });
    expect(inbound.find((f) => f.type === "set_thinking_level")).toMatchObject({ level: "high" });
  });

  it("switches a warm session's model and thinking level before prompting", async () => {
    const { fx, session, events } = await open();
    const ref = session.nativeRef();
    expect(
      await session.configureModel?.({ model: "prov/m1", effort: "low" }, { model: "prov/m2", effort: "high" }),
    ).toBe(true);
    await session.send(text("hello"));
    await events.waitFor("turn.done");
    expect(session.nativeRef()).toEqual(ref);
    expect(fx.inbound().slice(-6)).toMatchObject([
      { type: "set_model", provider: "prov", modelId: "m1" },
      { type: "set_thinking_level", level: "low" },
      { type: "get_state" },
      { type: "prompt", message: "hello" },
      { type: "get_fork_messages" },
      { type: "get_state" },
    ]);
  });

  it("rejects an unknown model as model_unavailable and modes Pi cannot express", async () => {
    await expect(open("prov/nope")).rejects.toMatchObject({ code: "model_unavailable" });
    const fx = fixtureEnv("pi", "fake-pi.mjs");
    await expect(
      createPiAdapter({ env: fx.env }).start(startOptions(fx.dir, { permissionMode: "ask" })),
    ).rejects.toMatchObject({
      code: "unsupported",
    });
  });

  it("streams thinking, text and a tool with its edit diff", async () => {
    const { session, events } = await open();
    await session.send(text("hello"));
    expect(await events.waitFor("turn.done")).toEqual({ type: "turn.done", status: "completed", message: null });
    expect(events.events.map((e) => e.type)).toEqual([
      "session.ref",
      "reasoning.delta",
      "reasoning.done",
      "text.delta",
      "text.delta",
      "text.done",
      "tool.started",
      "tool.done",
      "usage",
      "turn.nativeAnchor",
      "turn.done",
    ]);
    expect(events.of("turn.nativeAnchor")).toEqual([{ type: "turn.nativeAnchor", nativeEntryId: "entry-1" }]);
    expect(events.of("text.done")[0]).toEqual({ type: "text.done", key: "1:1:1", text: "Hi!" });
    expect(events.of("tool.done")[0]).toMatchObject({
      status: "completed",
      output: "edited",
      diffs: [{ path: "/w/a.ts", oldText: "x", newText: "y" }],
    });
    expect(events.of("usage")[0]).toEqual({
      type: "usage",
      scope: "turn",
      inputTokens: 6,
      outputTokens: 6,
      cacheReadTokens: 1,
      contextTokens: 12,
      contextWindow: 128000,
    });
  });

  it("completes handled input without a native run and admits the next turn", async () => {
    const { session, events } = await open();
    await session.send(text("/handled"));
    const completed = { type: "turn.done", status: "completed", message: null };
    expect(await events.waitFor("turn.done", 1_000)).toEqual(completed);
    expect(events.events.map((event) => event.type)).toEqual(["session.ref", "turn.done"]);

    await session.send(text("hello"));
    await EventLog.until(() => events.of("turn.done").length === 2);
    expect(events.of("turn.done")).toEqual([completed, completed]);
    expect(events.of("text.done")).toEqual([{ type: "text.done", key: "2:1:1", text: "Hi!" }]);
  });

  it.each([
    ["confirm", { type: "extension_ui_response", id: "ui-1", confirmed: true }, "completed"],
    ["reject", { type: "extension_ui_response", id: "ui-1", confirmed: false }, "failed"],
  ])("answers an extension confirm with %s", async (optionId, native, toolStatus) => {
    const { fx, session, events } = await open();
    await session.send(text("approve"));
    const request = await events.waitFor("permission.requested");
    expect(request).toMatchObject({
      title: "Allow bash?",
      detail: "rm -rf build",
      options: [
        { id: "confirm", label: "Allow once", kind: "allow_once" },
        { id: "reject", label: "Deny", kind: "reject_once" },
      ],
      riskView: {
        riskTier: "high_risk",
      },
    });
    await session.answer(request.requestId, { kind: "permission", optionId });
    await events.waitFor("turn.done");
    expect(fx.inbound().find((f) => f.type === "extension_ui_response")).toEqual(native);
    expect(events.of("tool.done")[0]?.status).toBe(toolStatus);
  });

  it("enriches Pi confirm permission requests with structured riskView across read, write, and execute", async () => {
    const { session, events } = await open();
    await session.send(text("approve-tiers"));
    const views: Array<{ riskView: unknown }> = [];
    for (let i = 0; i < 3; i++) {
      await EventLog.until(() => events.of("permission.requested").length === i + 1);
      const req = events.of("permission.requested")[i];
      if (!req) throw new Error(`Missing permission.requested event #${i}`);
      views.push({ riskView: req.riskView });
      await session.answer(req.requestId, { kind: "permission", optionId: "confirm" });
    }
    await events.waitFor("turn.done");
    expect(views[0]?.riskView).toMatchObject({
      riskTier: "read",
      actionKind: "read_file",
      targetPaths: ["/w/README.md"],
    });
    expect(views[1]?.riskView).toMatchObject({
      riskTier: "write",
      actionKind: "edit_file",
      targetPaths: ["/w/src/app.ts"],
    });
    expect(views[2]?.riskView).toMatchObject({
      riskTier: "execute",
      actionKind: "run_command",
      command: "pnpm test",
    });
  });

  it("maps an extension select to a question", async () => {
    const { fx, session, events } = await open();
    await session.send(text("question"));
    const q = await events.waitFor("question.requested");
    expect(q.questions).toEqual([
      {
        id: "value",
        header: null,
        prompt: "Pick one",
        options: [
          { label: "A", description: null },
          { label: "B", description: null },
        ],
        multiSelect: false,
        allowOther: false,
      },
    ]);
    await expect(session.answer(q.requestId, { kind: "question", answers: { value: ["C"] } })).rejects.toMatchObject({
      code: "protocol_error",
    });
    await expect(session.answer(q.requestId, { kind: "question", answers: { q0: ["A"] } })).rejects.toMatchObject({
      code: "protocol_error",
    });
    await session.answer(q.requestId, { kind: "question", answers: { value: ["B"] } });
    await events.waitFor("turn.done");
    expect(fx.inbound().find((f) => f.type === "extension_ui_response")).toEqual({
      type: "extension_ui_response",
      id: "ui-2",
      value: "B",
    });
  });

  it("aborts a turn waiting on an extension dialog", async () => {
    const { fx, session, events } = await open();
    await session.send(text("hang"));
    const q = await events.waitFor("question.requested");
    await session.cancel();
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "interrupted" });
    expect(events.of("request.cancelled")).toEqual([{ type: "request.cancelled", requestId: q.requestId }]);
    const inbound = fx.inbound();
    const abort = inbound.findIndex((f) => f.type === "abort");
    expect(abort).toBeGreaterThanOrEqual(0);
    expect(inbound[abort + 1]).toEqual({ type: "extension_ui_response", id: "ui-3", cancelled: true });
    await expect(session.answer(q.requestId, { kind: "question", answers: { value: ["late"] } })).rejects.toMatchObject(
      {
        code: "protocol_error",
      },
    );
  });

  it("steers a running turn with the native steer command", async () => {
    const { fx, session, events } = await open();
    await session.send(text("hang"));
    await events.waitFor("question.requested");
    await session.steer?.(text("also check tests"));
    expect(fx.inbound().find((f) => f.type === "steer")).toMatchObject({ message: "also check tests" });
  });

  it("resumes by session id and reports a missing session as session_expired", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs");
    const adapter = createPiAdapter({ env: fx.env });
    const opts = startOptions(fx.dir, { permissionMode: "auto" });
    const session = await adapter.resume({ executor: "pi", nativeId: "pi-old" }, opts);
    sessions.push(session);
    expect(session.nativeRef()?.nativeId).toBe("pi-old");
    expect(fx.argv()).toEqual(["--mode", "rpc", "--session", "pi-old"]);
    await expect(adapter.resume({ executor: "pi", nativeId: "missing" }, opts)).rejects.toMatchObject({
      code: "session_expired",
    });
    for (const selection of [{ model: "prov/m1" }, { effort: "high" }]) {
      await expect(
        adapter.resume({ executor: "pi", nativeId: "missing" }, { ...opts, ...selection }),
      ).rejects.toMatchObject({ code: "session_expired", message: expect.stringContaining("No session found") });
    }
    await expect(
      adapter.resume({ executor: "pi", nativeId: "pi-old" }, { ...opts, model: "prov/nope" }),
    ).rejects.toMatchObject({ code: "model_unavailable" });
  });

  it("turns a process exit mid-turn into one transport_lost error", async () => {
    const { session, events } = await open();
    await session.send(text("crash"));
    expect(await events.waitFor("error")).toMatchObject({ code: "transport_lost" });
    await events.waitEnd();
    expect(events.of("error")).toHaveLength(1);
  });

  it("reports a failed assistant message as a structured error event", async () => {
    const { session, events } = await open();
    await session.send(text("fail"));
    expect(await events.waitFor("error")).toMatchObject({
      type: "error",
      code: "internal",
      message: "model exploded",
      retryable: true,
    });
  });

  it("supports clone and entry-level fork, rejects cancelled or duplicate sessionId, and captures turn.nativeAnchor", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs");
    const adapter = createPiAdapter({ env: fx.env });
    const opts = startOptions(fx.dir, { permissionMode: "auto" });
    expect(adapter.capabilities()).toMatchObject({
      fork: true,
      forkFromTurn: true,
      forkMaterialization: "eager",
    });

    // Head fork uses clone and returns a strictly distinct sessionId.
    if (!adapter.fork) throw new Error("pi fork unavailable");
    const cloned = await adapter.fork({ executor: "pi", nativeId: "pi-parent" }, opts);
    sessions.push(cloned);
    expect(cloned.nativeRef()).toEqual({ executor: "pi", nativeId: "pi-parent-clone" });
    expect(fx.inbound().some((f) => f.type === "clone")).toBe(true);

    // Entry-level fork passes entryId from fromNativeEntryId (or legacy fromEntryId).
    const entryFx = fixtureEnv("pi", "fake-pi.mjs");
    const entryAdapter = createPiAdapter({ env: entryFx.env });
    if (!entryAdapter.fork) throw new Error("pi fork unavailable");
    const entryFork = await entryAdapter.fork(
      { executor: "pi", nativeId: "pi-parent" },
      { ...opts, cwd: entryFx.dir, fromNativeEntryId: "entry-2" },
    );
    sessions.push(entryFork);
    expect(entryFork.nativeRef()).toEqual({ executor: "pi", nativeId: "pi-parent-fork-entry-2" });
    expect(entryFx.inbound().find((f) => f.type === "fork")).toMatchObject({ type: "fork", entryId: "entry-2" });

    // Extension cancellation on clone or fork is rejected with protocol_error.
    const cancelCloneFx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_CANCEL_CLONE: "1" });
    await expect(
      createPiAdapter({ env: cancelCloneFx.env }).fork?.(
        { executor: "pi", nativeId: "pi-parent" },
        { ...opts, cwd: cancelCloneFx.dir },
      ),
    ).rejects.toMatchObject({ code: "protocol_error" });

    const cancelForkFx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_CANCEL_FORK: "1" });
    await expect(
      createPiAdapter({ env: cancelForkFx.env }).fork?.(
        { executor: "pi", nativeId: "pi-parent" },
        { ...opts, cwd: cancelForkFx.dir, fromNativeEntryId: "entry-2" },
      ),
    ).rejects.toMatchObject({ code: "protocol_error" });

    // Duplicate sessionId after clone/fork is strictly rejected.
    const dupFx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_DUPLICATE_FORK_ID: "1" });
    await expect(
      createPiAdapter({ env: dupFx.env }).fork?.(
        { executor: "pi", nativeId: "pi-parent" },
        { ...opts, cwd: dupFx.dir },
      ),
    ).rejects.toMatchObject({ code: "protocol_error" });

    // Captures distinct turn.nativeAnchor across turns and stays non-fatal if get_fork_messages fails.
    const anchorFx = fixtureEnv("pi", "fake-pi.mjs");
    const anchorSession = await createPiAdapter({ env: anchorFx.env }).start({ ...opts, cwd: anchorFx.dir });
    sessions.push(anchorSession);
    const anchorEvents = new EventLog(anchorSession);
    await anchorSession.send(text("other"));
    await EventLog.until(() => anchorEvents.of("turn.done").length === 1);
    await anchorSession.send(text("other"));
    await EventLog.until(() => anchorEvents.of("turn.done").length === 2);
    expect(anchorEvents.of("turn.nativeAnchor")).toEqual([
      { type: "turn.nativeAnchor", nativeEntryId: "entry-1" },
      { type: "turn.nativeAnchor", nativeEntryId: "entry-2" },
    ]);

    const nonFatalFx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_FAIL_FORK_MESSAGES: "1" });
    const nonFatalSession = await createPiAdapter({ env: nonFatalFx.env }).start({ ...opts, cwd: nonFatalFx.dir });
    sessions.push(nonFatalSession);
    const nonFatalEvents = new EventLog(nonFatalSession);
    await nonFatalSession.send(text("other"));
    expect(await nonFatalEvents.waitFor("turn.done")).toMatchObject({ status: "completed" });
    expect(nonFatalEvents.of("turn.nativeAnchor")).toHaveLength(0);
  });

  it("skips set_model and get_commands during lightweight forkOnly", async () => {
    const fastFx = fixtureEnv("pi", "fake-pi.mjs");
    const fastAdapter = createPiAdapter({ env: fastFx.env });
    const fastFork = await fastAdapter.fork!(
      { executor: "pi", nativeId: "pi-parent" },
      { ...startOptions(fastFx.dir, { permissionMode: "auto" }), model: "anthropic/claude-sonnet-4-5", forkOnly: true },
    );
    sessions.push(fastFork);
    expect(fastFork.nativeRef()).toEqual({ executor: "pi", nativeId: "pi-parent-clone" });
    expect(fastFx.inbound().some((f) => f.type === "get_commands")).toBe(false);
    expect(fastFx.inbound().some((f) => f.type === "set_model")).toBe(false);
  });

  it("streams Pi native subagent tool calls and child parentToolCallId traffic", async () => {
    const { session, events } = await open();
    await session.send(text("subagent-flow"));
    await events.waitFor("turn.done");
    expect(events.of("subagent.started")).toContainEqual(
      expect.objectContaining({
        subagentId: "pi-sub-1",
        parentToolCallId: "pi-sub-1",
        title: "Inspect config files",
        role: "research",
        model: "prov/m2",
      }),
    );
    expect(events.of("tool.started")).toContainEqual(
      expect.objectContaining({
        callId: "pi-child-tool-1",
        subagentId: "pi-sub-1",
      }),
    );
    expect(events.of("subagent.done")).toContainEqual(
      expect.objectContaining({
        subagentId: "pi-sub-1",
        status: "completed",
        output: "Config verified OK.",
      }),
    );
  });

  it("reads initial sessionName, syncs set_session_name, and refreshes title after turns and /name", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_SESSION_NAME: "Initial Pi Title" });
    const adapter = createPiAdapter({ env: fx.env });
    expect(adapter.capabilities()).toMatchObject({ nativeTitles: true, renameNativeSession: true });

    const session = await adapter.start(
      startOptions(fx.dir, { permissionMode: "auto", model: "prov/m2", effort: "high" }),
    );
    sessions.push(session);
    const events = new EventLog(session);

    expect(await events.waitFor("session.title")).toEqual({
      type: "session.title",
      title: "Initial Pi Title",
      source: "native",
    });

    // Post-turn refresh picks up a changed sessionName from get_state().
    await session.send(text("title-turn"));
    await EventLog.until(() => events.of("turn.done").length === 1);
    expect(events.of("session.title").at(-1)).toEqual({
      type: "session.title",
      title: "Pi Refactor Plan",
      source: "native",
    });

    // Handled native /name slash command refreshes sessionName immediately.
    await session.send(text("/name Slash Renamed Pi"));
    await EventLog.until(() => events.of("turn.done").length === 2);
    expect(events.of("session.title").at(-1)).toEqual({
      type: "session.title",
      title: "Slash Renamed Pi",
      source: "native",
    });

    // Bidirectional write-back via set_session_name.
    expect(await session.setTitle?.("Host Renamed Pi")).toBe(true);
    expect(fx.inbound().find((f) => f.type === "set_session_name")).toMatchObject({
      type: "set_session_name",
      name: "Host Renamed Pi",
    });
  });

  it("captures Pi get_commands skill entries into SkillDiscoveryEntry[] on session.listDiscoveredSkills() and SlashCommandCatalog", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-m1c-pi-skills-"));
    tempDirs.push(dir);
    const fakePi = join(dir, "fake-pi-commands.mjs");
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
let commands = [
  { name: "websearch", description: "Web search", source: "extension", sourceInfo: { scope: "user" } },
  { name: "council", description: "Council prompt", source: "prompt", sourceInfo: { scope: "project" } },
  {
    name: "skill:ramulus-companion-main",
    description: "Main Companion skill",
    source: "skill",
    sourceInfo: { scope: "project", path: "/companion/.agents/skills/ramulus-companion-main/SKILL.md" }
  },
  {
    name: "skill:disabled-pi-skill",
    description: "Disabled skill",
    source: "skill",
    enabled: false,
    sourceInfo: { scope: "user", path: "/home/.pi/skills/disabled/SKILL.md" }
  }
];
let getCommandsCount = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  const reply = (data) => send({ id: frame.id, type: "response", command: frame.type, success: true, data });
  if (frame.type === "get_state") {
    reply({
      model: { id: "m1", provider: "prov", name: "M1", reasoning: true, contextWindow: 128000 },
      sessionId: "pi-skills-sess"
    });
  } else if (frame.type === "get_commands") {
    getCommandsCount += 1;
    if (getCommandsCount >= 2) {
      // Simulate a newly discovered native skill on subsequent live refresh.
      commands = [
        ...commands.slice(0, 3),
        commands[3],
        {
          name: "skill:cua-driver",
          description: "Drive GUI",
          source: "skill",
          sourceInfo: { scope: "user", path: "/home/.pi/skills/cua-driver/SKILL.md" }
        }
      ];
    }
    reply({ commands });
  } else if (frame.type === "prompt") {
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop", usage: {} } });
    send({ type: "agent_end", messages: [], willRetry: false });
    send({ type: "agent_settled", aborted: false });
  } else if (frame.type === "get_fork_messages") {
    reply({ messages: [] });
  } else {
    reply({});
  }
});
`,
    );
    chmodSync(fakePi, 0o755);

    const env = { ...process.env, [binaryOverrideVar("pi")]: fakePi };
    const adapter = createPiAdapter({ env });

    const coldCommands = (await adapter.listCommands?.(dir)) ?? [];
    expect(coldCommands.map((c) => ({ name: c.name, source: c.source, invokeText: c.invokeText }))).toEqual([
      { name: "websearch", source: "agent_extension", invokeText: undefined },
      { name: "council", source: "agent_prompt", invokeText: undefined },
      { name: "ramulus-companion-main", source: "agent_skill", invokeText: "/skill:ramulus-companion-main" },
    ]);
    const catalog = SlashCommandCatalog.parse({
      workspaceId: "ws-pi",
      executor: "pi",
      agentId: null,
      commands: coldCommands,
      discoveredSkills: discoveredSkillsFromCommands(coldCommands),
      origin: "workspace_probe",
      probedAt: Date.now(),
    });
    expect(catalog.discoveredSkills).toEqual([
      {
        name: "ramulus-companion-main",
        nativePath: "/companion/.agents/skills/ramulus-companion-main/SKILL.md",
        scope: "project",
        enabled: true,
      },
    ]);

    const session = await adapter.start(startOptions(dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);
    const cmdEv = await events.waitFor("commands.updated");
    expect(cmdEv.commands.map((c) => c.name)).toEqual(["websearch", "council", "ramulus-companion-main"]);

    // Live session.listDiscoveredSkills() refreshes via get_commands and includes disabled entries accurately.
    const liveDiscovered = await session.listDiscoveredSkills?.();
    expect(liveDiscovered).toEqual([
      {
        name: "ramulus-companion-main",
        nativePath: "/companion/.agents/skills/ramulus-companion-main/SKILL.md",
        scope: "project",
        enabled: true,
      },
      {
        name: "disabled-pi-skill",
        nativePath: "/home/.pi/skills/disabled/SKILL.md",
        scope: "user",
        enabled: false,
      },
      {
        name: "cua-driver",
        nativePath: "/home/.pi/skills/cua-driver/SKILL.md",
        scope: "user",
        enabled: true,
      },
    ]);

    // Closing the session still returns the cached discovered skills snapshot without failing.
    await session.close();
    expect(await session.listDiscoveredSkills?.()).toEqual(liveDiscovered);

    // Direct parser test for Pi get_commands with both sourceInfo.path and omitted path.
    const parsed = parsePiCommands([
      { name: "skill:alpha", description: "Alpha", source: "skill", sourceInfo: { scope: "user" } },
      {
        name: "skill:beta",
        description: "Beta",
        source: "skill",
        sourceInfo: { scope: "project", path: "/p/SKILL.md" },
      },
    ]);
    expect(parsed.discoveredSkills).toEqual([
      { name: "alpha", nativePath: null, scope: "user", enabled: true },
      { name: "beta", nativePath: "/p/SKILL.md", scope: "project", enabled: true },
    ]);
  });

  it("passes --no-mcp in probe, prioritizes configured auth.json/env providers without a 6-provider cap, bounds auth check concurrency, and forwards probeOptions.binaryOverride", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-pi-probe-smart-"));
    tempDirs.push(dir);
    const agentDir = join(dir, "pi-agent");
    mkdirSync(agentDir, { recursive: true });
    // Configure 8 providers in auth.json (more than the old cap of 6).
    const authJson: Record<string, unknown> = {};
    for (let i = 1; i <= 8; i++) authJson[`p${i}`] = { type: "api_key", key: `k-${i}` };
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify(authJson), "utf8");

    const activeDir = join(dir, "active-checks");
    mkdirSync(activeDir, { recursive: true });
    const traceFile = join(dir, "probe-trace.jsonl");
    const fakePi = join(dir, "fake-pi-smart-probe.mjs");
    writeFileSync(
      fakePi,
      `#!${process.execPath}
import { appendFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const trace = (entry) => appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify(entry) + "\\n");
if (args[0] === "--version") {
  process.stdout.write("1.6.0\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "check") {
  const pIdx = args.indexOf("--provider");
  const provider = pIdx >= 0 ? args[pIdx + 1] : "";
  const marker = join(${JSON.stringify(activeDir)}, process.pid + "-" + provider);
  writeFileSync(marker, "1");
  const concurrent = readdirSync(${JSON.stringify(activeDir)}).length;
  trace({ kind: "auth-check", provider, argv: args, concurrent });
  setTimeout(() => {
    rmSync(marker, { force: true });
    process.stdout.write(JSON.stringify({ status: "ready", provider, authType: "api_key" }) + "\\n");
    process.exit(0);
  }, 50);
} else {
  trace({ kind: "catalog", argv: args });
  const rl = createInterface({ input: process.stdin });
  rl.on("close", () => process.exit(0));
  const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const f = JSON.parse(line);
    const reply = (data) => send({ id: f.id, type: "response", command: f.type, success: true, data });
    if (f.type === "get_state") {
      reply({ model: { id: "m-cur", provider: "cur", name: "Cur", reasoning: false }, sessionId: "s-probe" });
    } else if (f.type === "get_available_models") {
      const models = [
        { id: "m-cur", provider: "cur", name: "Cur" },
        ...Array.from({ length: 8 }, (_, i) => ({ id: "m" + (i + 1), provider: "p" + (i + 1), name: "M" + (i + 1) })),
        { id: "or-1", provider: "openrouter", name: "OR" },
        { id: "u1", provider: "unconfigured-1", name: "U1" },
        { id: "u2", provider: "unconfigured-2", name: "U2" },
        { id: "u3", provider: "unconfigured-3", name: "U3" },
      ];
      reply({ models });
    }
  });
}
`,
    );
    chmodSync(fakePi, 0o755);

    // Probe using PATH: "/nonexistent" + explicit probeOptions.binaryOverride + OPENROUTER_API_KEY env var.
    const readiness = await createPiAdapter({
      env: { PATH: "/nonexistent", PI_CODING_AGENT_DIR: agentDir, OPENROUTER_API_KEY: "test-key" },
    }).probe(undefined, undefined, { binaryOverride: fakePi });

    expect(readiness).toMatchObject({ status: "ready", version: "1.6.0", binary: fakePi });
    const checkedProviders = readiness.auth?.accounts.map((a) => a.provider) ?? [];
    // Active provider first, plus all 8 from auth.json + env-configured openrouter (10 total, > old cap of 6).
    expect(checkedProviders[0]).toBe("cur");
    expect(new Set(checkedProviders)).toEqual(
      new Set(["cur", "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "openrouter"]),
    );

    const trace = readFileSync(traceFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { kind: string; provider?: string; argv: string[]; concurrent?: number });
    const catalogEntry = trace.find((t) => t.kind === "catalog");
    expect(catalogEntry?.argv).toEqual(["--mode", "rpc", "--no-session", "--no-mcp"]);

    const authChecks = trace.filter((t) => t.kind === "auth-check");
    expect(authChecks.every((c) => c.argv.includes("--no-mcp"))).toBe(true);
    expect(authChecks.some((c) => c.provider?.startsWith("unconfigured-"))).toBe(false);
    expect(Math.max(...authChecks.map((c) => c.concurrent ?? 0))).toBeLessThanOrEqual(3);
  });

  it("isolates concurrent parent/subagent message keys, closes orphan subagents on non-aborted settle, and replies cancelled on local UI timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-pi-session-fixes-"));
    tempDirs.push(dir);
    const uiResponsesFile = join(dir, "ui-responses.jsonl");
    const fakePi = join(dir, "fake-pi-fixes.mjs");
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const respond = (id, command, data = {}) => send({ id, type: "response", command, success: true, data });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.type === "extension_ui_response") {
    appendFileSync(${JSON.stringify(uiResponsesFile)}, JSON.stringify(f) + "\\n");
    if (f.id === "ui-timeout-1" && f.cancelled === true) {
      send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop", usage: {} } });
      send({ type: "agent_end", messages: [], willRetry: false });
      send({ type: "agent_settled", aborted: false });
    }
    return;
  }
  if (f.type === "get_state") {
    respond(f.id, f.type, { model: { id: "m1", provider: "prov", contextWindow: 128000 }, sessionId: "pi-fix-1" });
  } else if (f.type === "get_commands") {
    respond(f.id, f.type, { commands: [] });
  } else if (f.type === "get_fork_messages") {
    respond(f.id, f.type, { messages: [] });
  } else if (f.type === "prompt") {
    respond(f.id, f.type, { disposition: "started" });
    if (f.message === "concurrent-and-orphan-ok") {
      send({ type: "agent_start" });
      send({ type: "turn_start" });
      // Start root assistant message and subagent without ending the subagent tool before settle.
      send({ type: "message_start", message: { role: "assistant", content: [] } });
      send({ type: "tool_execution_start", toolCallId: "sub-a", toolName: "subagent", args: { task: "Task A" } });
      send({ type: "message_start", parentToolCallId: "sub-a", message: { role: "assistant", content: [] } });
      send({ type: "tool_execution_start", toolCallId: "sub-b", toolName: "subagent", args: { task: "Task B" } });
      send({ type: "message_start", parentToolCallId: "sub-b", message: { role: "assistant", content: [] } });
      // Interleaved updates on contentIndex 0 across root, sub-a, and sub-b must keep distinct keys.
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "root" } });
      send({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "root" } });
      send({ type: "message_update", parentToolCallId: "sub-a", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "alpha" } });
      send({ type: "message_update", parentToolCallId: "sub-a", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "alpha" } });
      send({ type: "message_update", parentToolCallId: "sub-b", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "beta" } });
      send({ type: "message_update", parentToolCallId: "sub-b", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "beta" } });
      // Settle without tool_execution_end for sub-a / sub-b -> adapter must emit subagent.done(completed).
      send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop", usage: {} } });
      send({ type: "agent_end", messages: [], willRetry: false });
      send({ type: "agent_settled", aborted: false });
    } else if (f.message === "orphan-fail") {
      send({ type: "agent_start" });
      send({ type: "turn_start" });
      send({ type: "tool_execution_start", toolCallId: "sub-fail", toolName: "subagent", args: { task: "Failing task" } });
      send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "boom", usage: {} } });
      send({ type: "agent_end", messages: [], willRetry: false });
      send({ type: "agent_settled", aborted: false });
    } else if (f.message === "ui-timeout") {
      send({ type: "agent_start" });
      send({ type: "turn_start" });
      send({ type: "extension_ui_request", id: "ui-timeout-1", method: "input", title: "Slow input", timeout: 40 });
    }
  } else {
    respond(f.id, f.type);
  }
});
`,
    );
    chmodSync(fakePi, 0o755);

    const adapter = createPiAdapter({ env: { ...process.env, [binaryOverrideVar("pi")]: fakePi } });
    const session = await adapter.start(startOptions(dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);

    // 1. Concurrent parent/subagent keys + orphan subagent completion on non-aborted settle.
    await session.send(text("concurrent-and-orphan-ok"));
    await events.waitFor("turn.done");
    expect(events.of("text.done")).toEqual([
      { type: "text.done", key: "1:1:0", text: "root" },
      { type: "text.done", key: "sub-a:1:1:0", text: "alpha", subagentId: "sub-a" },
    ]);
    expect(events.of("reasoning.done")).toEqual([
      { type: "reasoning.done", key: "sub-b:1:1:0", text: "beta", subagentId: "sub-b" },
    ]);
    expect(events.of("subagent.done")).toEqual([
      { type: "subagent.done", subagentId: "sub-a", status: "completed", summary: null },
      { type: "subagent.done", subagentId: "sub-b", status: "completed", summary: null },
    ]);

    // 2. Orphan subagent emits subagent.done(failed) when turn settles with stopReason: "error".
    events.events.length = 0;
    await session.send(text("orphan-fail"));
    const failedErr = await events.waitFor("error");
    expect(failedErr).toMatchObject({ type: "error", code: "internal", message: "boom", retryable: true });
    expect(events.of("subagent.done")).toEqual([
      { type: "subagent.done", subagentId: "sub-fail", status: "failed", summary: null },
    ]);

    // 3. Local UI timeout withdraws the request AND sends { cancelled: true } back to Pi so Pi settles cleanly.
    events.events.length = 0;
    await session.send(text("ui-timeout"));
    const q = await events.waitFor("question.requested");
    const cancelled = await events.waitFor("request.cancelled");
    expect(cancelled).toEqual({ type: "request.cancelled", requestId: q.requestId });
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "completed" });
    const uiResponses = readFileSync(uiResponsesFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(uiResponses).toContainEqual({ type: "extension_ui_response", id: "ui-timeout-1", cancelled: true });
  });

  it("keeps Pi codemode nested tool calls inside tool_call without spawning phantom subagents, while preserving real subagents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-pi-codemode-"));
    tempDirs.push(dir);
    const fakePi = join(dir, "fake-pi-codemode.mjs");
    writeFileSync(
      fakePi,
      `#!${process.execPath}
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const respond = (id, command, data = {}) => send({ id, type: "response", command, success: true, data });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.type === "extension_ui_response") {
    if (f.id === "ui-cm-1") {
      send({
        type: "tool_execution_end",
        toolCallId: "cm-ui/1",
        parentToolCallId: "cm-ui",
        toolName: "bash",
        result: { content: [{ type: "text", text: "confirmed" }] },
        isError: false,
        durationMs: 12,
      });
      send({
        type: "tool_execution_end",
        toolCallId: "cm-ui",
        toolName: "codemode",
        result: {
          content: [
            { type: "text", text: "Script completed\\nWall time 0.1 seconds\\nOutput:\\n" },
            { type: "text", text: "confirmed" },
          ],
          details: { calls: [{ id: "cm-ui/1", name: "bash", args: "{\\"command\\":\\"ls\\"}", status: "ok", durationMs: 12 }] },
        },
        isError: false,
      });
      send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop", usage: {} } });
      send({ type: "agent_end", messages: [], willRetry: false });
      send({ type: "agent_settled", aborted: false });
    }
    return;
  }
  if (f.type === "get_state") {
    respond(f.id, f.type, { model: { id: "m1", provider: "prov", contextWindow: 128000 }, sessionId: "pi-cm-1" });
  } else if (f.type === "get_commands") {
    respond(f.id, f.type, { commands: [] });
  } else if (f.type === "get_fork_messages") {
    respond(f.id, f.type, { messages: [] });
  } else if (f.type === "prompt") {
    respond(f.id, f.type, { disposition: "started" });
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    send({ type: "message_start", message: { role: "assistant", content: [] } });
    if (f.message === "codemode-basic") {
      const code = "const r = await tools.bash({ command: 'git status --short' });\\nawait tools.edit({ path: '/w/src/app.ts', oldText: 'old', newText: 'new' });\\nreturn r;";
      send({ type: "tool_execution_start", toolCallId: "cm-1", toolName: "codemode", args: { code } });
      // Pi codemode publishes placeholder id 'cm-1/?' right before ctx.executeTool emits tool_execution_start 'cm-1/1'.
      send({
        type: "tool_execution_update",
        toolCallId: "cm-1",
        toolName: "codemode",
        args: { code },
        partialResult: {
          content: [],
          details: { calls: [{ id: "cm-1/?", name: "bash", args: "{\\"command\\":\\"git status --short\\"}", status: "running" }] },
        },
      });
      send({
        type: "tool_execution_start",
        toolCallId: "cm-1/1",
        parentToolCallId: "cm-1",
        toolName: "bash",
        args: { command: "git status --short" },
      });
      send({
        type: "tool_execution_end",
        toolCallId: "cm-1/1",
        parentToolCallId: "cm-1",
        toolName: "bash",
        result: { content: [{ type: "text", text: " M src/app.ts" }] },
        isError: false,
        durationMs: 119,
      });
      send({
        type: "tool_execution_start",
        toolCallId: "cm-1/2",
        parentToolCallId: "cm-1",
        toolName: "edit",
        args: { path: "/w/src/app.ts", oldText: "old", newText: "new" },
      });
      send({
        type: "tool_execution_end",
        toolCallId: "cm-1/2",
        parentToolCallId: "cm-1",
        toolName: "edit",
        result: { content: [{ type: "text", text: "edited" }] },
        isError: false,
        durationMs: 8,
      });
      send({
        type: "tool_execution_update",
        toolCallId: "cm-1",
        toolName: "codemode",
        args: { code },
        partialResult: {
          content: [],
          details: {
            calls: [
              { id: "cm-1/1", name: "bash", args: "{\\"command\\":\\"git status --short\\"}", status: "ok", durationMs: 119 },
              { id: "cm-1/2", name: "edit", args: "{\\"path\\":\\"/w/src/app.ts\\"}", status: "ok", durationMs: 8 },
              { id: "cm-1/models.classify/1", name: "models.classify", args: "openai/gpt-6-luna", status: "ok", durationMs: 420, cost: 0.0021 },
            ],
          },
        },
      });
      send({
        type: "tool_execution_end",
        toolCallId: "cm-1",
        toolName: "codemode",
        result: {
          content: [
            { type: "text", text: "Script completed\\nWall time 0.6 seconds\\nOutput:\\n" },
            { type: "text", text: " M src/app.ts" },
          ],
          details: {
            calls: [
              { id: "cm-1/1", name: "bash", args: "{\\"command\\":\\"git status --short\\"}", status: "ok", durationMs: 119 },
              { id: "cm-1/2", name: "edit", args: "{\\"path\\":\\"/w/src/app.ts\\"}", status: "ok", durationMs: 8 },
              { id: "cm-1/models.classify/1", name: "models.classify", args: "openai/gpt-6-luna", status: "ok", durationMs: 420, cost: 0.0021 },
            ],
          },
        },
        isError: false,
        durationMs: 600,
      });
      send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop", usage: {} } });
      send({ type: "agent_end", messages: [], willRetry: false });
      send({ type: "agent_settled", aborted: false });
    } else if (f.message === "codemode-and-subagent") {
      // 1. Codemode invokes a real subagent tool inside mode: 'only'.
      send({ type: "tool_execution_start", toolCallId: "cm-2", toolName: "codemode", args: { code: "await tools.subagent({ role: 'reviewer', task: 'Check PR' });" } });
      send({ type: "tool_execution_start", toolCallId: "cm-2/1", parentToolCallId: "cm-2", toolName: "subagent", args: { role: "reviewer", task: "Check PR" } });
      send({ type: "tool_execution_start", toolCallId: "cm-2/1/1", parentToolCallId: "cm-2/1", toolName: "read", args: { path: "/w/README.md" } });
      send({ type: "tool_execution_end", toolCallId: "cm-2/1/1", parentToolCallId: "cm-2/1", toolName: "read", result: { content: [{ type: "text", text: "# hi" }] }, isError: false });
      send({ type: "tool_execution_end", toolCallId: "cm-2/1", parentToolCallId: "cm-2", toolName: "subagent", result: { content: [{ type: "text", text: "LGTM" }] }, isError: false, durationMs: 85 });
      send({ type: "tool_execution_end", toolCallId: "cm-2", toolName: "codemode", result: { content: [{ type: "text", text: "LGTM" }] }, isError: false });
      // 2. A real subagent invokes codemode which runs a nested read.
      send({ type: "tool_execution_start", toolCallId: "sub-outer", toolName: "subagent", args: { role: "research", task: "Audit" } });
      send({ type: "tool_execution_start", toolCallId: "sub-cm", parentToolCallId: "sub-outer", toolName: "codemode", args: { code: "return await tools.read({ path: '/w/a.ts' });" } });
      send({ type: "tool_execution_start", toolCallId: "sub-cm/1", parentToolCallId: "sub-cm", toolName: "read", args: { path: "/w/a.ts" } });
      send({ type: "tool_execution_end", toolCallId: "sub-cm/1", parentToolCallId: "sub-cm", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false, durationMs: 4 });
      send({ type: "tool_execution_end", toolCallId: "sub-cm", parentToolCallId: "sub-outer", toolName: "codemode", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
      send({ type: "tool_execution_end", toolCallId: "sub-outer", toolName: "subagent", result: { content: [{ type: "text", text: "Audited" }] }, isError: false });
      send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop", usage: {} } });
      send({ type: "agent_end", messages: [], willRetry: false });
      send({ type: "agent_settled", aborted: false });
    } else if (f.message === "codemode-confirm") {
      send({ type: "tool_execution_start", toolCallId: "cm-ui", toolName: "codemode", args: { code: "await tools.bash({ command: 'ls' });" } });
      send({ type: "tool_execution_start", toolCallId: "cm-ui/1", parentToolCallId: "cm-ui", toolName: "bash", args: { command: "ls" } });
      send({ type: "extension_ui_request", id: "ui-cm-1", parentToolCallId: "cm-ui", method: "confirm", title: "Allow ls?", message: "ls" });
    }
  } else {
    respond(f.id, f.type);
  }
});
`,
    );
    chmodSync(fakePi, 0o755);

    const adapter = createPiAdapter({ env: { ...process.env, [binaryOverrideVar("pi")]: fakePi } });
    const session = await adapter.start(startOptions(dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);

    // 1. Plain codemode with nested bash, edit, and models.classify -> zero subagents, rich nestedCalls + diffs.
    await session.send(text("codemode-basic"));
    await events.waitFor("turn.done");
    expect(events.of("subagent.started")).toHaveLength(0);
    expect(events.of("subagent.done")).toHaveLength(0);
    expect(events.of("tool.started")).toHaveLength(1);
    expect(events.of("tool.started")[0]).toMatchObject({
      callId: "cm-1",
      toolKind: "execute",
      title: "codemode",
    });
    const finalDone = events.of("tool.done")[0];
    expect(finalDone).toMatchObject({
      callId: "cm-1",
      status: "completed",
      diffs: [{ path: "/w/src/app.ts", changeKind: "edit", oldText: "old", newText: "new" }],
      locations: [{ path: "/w/src/app.ts", line: null, external: true }],
    });
    expect(finalDone?.nestedCalls).toEqual([
      {
        id: "cm-1/1",
        name: "bash",
        toolKind: "execute",
        summary: "git status --short",
        status: "completed",
        durationMs: 119,
      },
      {
        id: "cm-1/2",
        name: "edit",
        toolKind: "edit",
        summary: "/w/src/app.ts",
        status: "completed",
        durationMs: 8,
        locations: [{ path: "/w/src/app.ts", line: null, external: true }],
      },
      {
        id: "cm-1/models.classify/1",
        name: "models.classify",
        toolKind: "other",
        summary: "openai/gpt-6-luna",
        status: "completed",
        durationMs: 420,
        costUsd: 0.0021,
      },
    ]);

    // 2. Real subagent invoked from inside codemode AND codemode invoked from inside a real subagent.
    events.events.length = 0;
    await session.send(text("codemode-and-subagent"));
    await events.waitFor("turn.done");
    expect(events.of("subagent.started").map((s) => s.subagentId)).toEqual(["cm-2/1", "sub-outer"]);
    expect(events.of("subagent.started")[0]).toMatchObject({
      subagentId: "cm-2/1",
      parentToolCallId: null,
      role: "reviewer",
      title: "Check PR",
    });
    expect(events.of("tool.started")).toContainEqual(
      expect.objectContaining({ callId: "cm-2/1/1", subagentId: "cm-2/1" }),
    );
    expect(events.of("tool.done")).toContainEqual(
      expect.objectContaining({
        callId: "sub-cm",
        subagentId: "sub-outer",
        nestedCalls: [expect.objectContaining({ id: "sub-cm/1", name: "read", status: "completed", durationMs: 4 })],
      }),
    );

    // 3. Confirmation dialog triggered by a nested call inside codemode routes to root agent (no phantom subagent).
    events.events.length = 0;
    await session.send(text("codemode-confirm"));
    const perm = await events.waitFor("permission.requested");
    expect(perm.subagentId).toBeUndefined();
    expect(events.of("subagent.started")).toHaveLength(0);
    await session.answer(perm.requestId, { kind: "permission", optionId: "confirm" });
    await events.waitFor("turn.done");
    expect(events.of("subagent.started")).toHaveLength(0);
    expect(events.of("tool.done")[0]?.nestedCalls).toEqual([
      expect.objectContaining({ id: "cm-ui/1", name: "bash", status: "completed", durationMs: 12 }),
    ]);
  });

  it("derives per-model thinking levels from thinkingLevelMap, preserves extension providers, enforces read-only --tools, and fixes configureModel/streaming/multi-step usage", async () => {
    // 1. Unit verification of Pi's thinkingLevelMap algorithm
    expect(PI_THINKING_LEVELS).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(derivePiThinkingLevels({ reasoning: false })).toEqual([]);
    expect(derivePiThinkingLevels({ reasoning: true })).toEqual(["off", "minimal", "low", "medium", "high"]);
    expect(
      derivePiThinkingLevels({
        reasoning: true,
        thinkingLevelMap: {
          off: null,
          minimal: null,
          low: "low",
          medium: "medium",
          high: "high",
          xhigh: "xhigh",
          max: "max",
        },
      }),
    ).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(
      derivePiThinkingLevels({
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null },
      }),
    ).toEqual(["high"]);

    // 2. Probe parses thinkingLevelMap, settings.json defaultThinkingLevel, and retains extension-registered providers on `provider_not_found`
    const piDir = mkdtempSync(join(tmpdir(), "ramulus-pi-ext-"));
    tempDirs.push(piDir);
    const authStateFile = join(piDir, "auth-state.json");
    writeFileSync(join(piDir, "auth.json"), JSON.stringify({ prov: { type: "api_key" }, devin: { type: "oauth" } }));
    writeFileSync(join(piDir, "settings.json"), JSON.stringify({ defaultThinkingLevel: "high" }));
    writeFileSync(authStateFile, JSON.stringify({ providers: { prov: "api_key", devin: "__provider_not_found__" } }));
    const fxProbe = fixtureEnv("pi", "fake-pi.mjs", {
      PI_CODING_AGENT_DIR: piDir,
      FAKE_PI_AUTH_STATE_FILE: authStateFile,
      FAKE_PI_EXTRA_MODELS_JSON: JSON.stringify([
        {
          id: "swe-2",
          provider: "devin",
          name: "SWE-2",
          reasoning: true,
          thinkingLevelMap: {
            off: null,
            minimal: null,
            low: "low",
            medium: "medium",
            high: "high",
            xhigh: "xhigh",
            max: "max",
          },
        },
      ]),
    });
    const readiness = await createPiAdapter({ env: fxProbe.env }).probe();
    expect(readiness.status).toBe("ready");
    expect(readiness.auth?.accounts.map((a) => [a.provider, a.authKind])).toEqual([
      ["prov", "api_key"],
      ["devin", "subscription_oauth"],
    ]);
    expect(readiness.models.find((m) => m.id === "devin/swe-2")).toEqual({
      id: "devin/swe-2",
      label: "SWE-2",
      efforts: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "high",
      isDefault: false,
    });

    // 3. read-only launches with `--tools read,grep,find,ls` and setPermissionMode signals relaunch on mode toggle
    const fxRo = fixtureEnv("pi", "fake-pi.mjs");
    const roSession = await createPiAdapter({ env: fxRo.env }).start(
      startOptions(fxRo.dir, { permissionMode: "read-only", model: "prov/m1", effort: "high" }),
    );
    sessions.push(roSession);
    expect(fxRo.argv()).toEqual(["--mode", "rpc", "--tools", "read,grep,find,ls"]);
    expect(await roSession.setPermissionMode?.("read-only")).toBe(true);
    expect(await roSession.setPermissionMode?.("auto")).toBe(false);

    // 4. configureModel re-applies effort after model switch and restores default (never forces "off") when clearing effort
    const beforeCount = fxRo.inbound().length;
    await roSession.configureModel?.({ model: "prov/m2", effort: "high" }, { model: "prov/m1", effort: "high" });
    expect(fxRo.inbound().slice(beforeCount)).toMatchObject([
      { type: "set_model", provider: "prov", modelId: "m2" },
      { type: "set_thinking_level", level: "high" },
      { type: "get_state" },
    ]);
    const beforeClear = fxRo.inbound().length;
    await roSession.configureModel?.({ model: "prov/m2", effort: null }, { model: "prov/m2", effort: "high" });
    expect(fxRo.inbound().slice(beforeClear)).toEqual([
      { type: "set_thinking_level", level: "medium", id: expect.any(String) },
    ]);

    // 5. tool_execution_update streams incremental outputDelta, exitCode captured, live session_info_changed, and multi-step usage accumulated
    const events = new EventLog(roSession);
    await roSession.send(text("live-stream-and-multistep"));
    await events.waitFor("turn.done");
    expect(events.of("session.title")).toEqual([{ type: "session.title", title: "Live Pi Title", source: "native" }]);
    expect(events.of("tool.updated").map((e) => e.outputDelta)).toEqual(["line1\n", "line2\n"]);
    expect(events.of("tool.done")[0]).toMatchObject({ callId: "tc-stream", status: "failed", exitCode: 2 });
    expect(events.of("usage").at(-1)).toEqual({
      type: "usage",
      scope: "turn",
      inputTokens: 285,
      outputTokens: 50,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
      reasoningTokens: 20,
      contextTokens: 200,
      contextWindow: 128000,
      costUsd: 0.003,
    });
  });
});
