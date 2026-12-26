import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type AgentSession, type LibraryLaunch, SlashCommandCatalog } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { isPiGoalCommand, PiGoalBranch } from "./internal/pi-goal.ts";
import { binaryOverrideVar } from "./internal/process.ts";
import { discoveredSkillsFromCommands, parsePiCommands } from "./internal/slash-commands.ts";
import { getNativeSyncSpec } from "./native-sync-spec.ts";
import {
  createPiAdapter,
  derivePiThinkingLevels,
  PI_THINKING_LEVELS,
  piWireThinkingLevel,
  resolvePiModelChoice,
} from "./pi.ts";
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
const withoutPiFastExtension = (args: string[]) => {
  const index = args.indexOf("--extension");
  return index < 0 ? args : [...args.slice(0, index), ...args.slice(index + 2)];
};

describe("pi adapter", () => {
  it("changes thinking on a running prompt with no model or permission write", async () => {
    const { fx, session, events } = await open();
    const current = { model: "prov/m2", effort: "high" };
    await session.send(text("hang"));
    await events.waitFor("question.requested");
    const start = fx.inbound().length;
    expect(await session.updateSessionEffort?.("low", current)).toBe(true);
    expect(fx.inbound().slice(start)).toMatchObject([{ type: "set_thinking_level", level: "low" }]);
    await session.cancel();
    await events.waitFor("turn.done");
    expect(await session.updateSessionEffort?.("high", current)).toBe(false);
  });

  it("keeps discovery independent of local session defaults and applies overrides on resume", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_LOG_PROXY: "1" });
    tempDirs.push(fx.dir);
    for (const key of Object.keys(fx.env)) {
      if (key.toLowerCase() === "no_proxy") delete fx.env[key];
    }
    const adapter = createPiAdapter({ env: fx.env });
    await adapter.probe();
    expect(fx.log()).toContainEqual({ probe: true, exclusions: [null, null] });

    const env = { RAMULUS_HOST_URL: "http://127.0.0.1:4317" };
    const options = startOptions(fx.dir, { permissionMode: "auto", env });
    const session = await adapter.start(options);
    sessions.push(session);
    const loopback = "127.0.0.1,localhost,::1,[::1]";
    expect(fx.log()).toContainEqual({ probe: false, exclusions: [loopback, loopback] });
    const ref = session.nativeRef();
    if (!ref) throw new Error("Missing Pi session");
    await session.close();
    sessions.pop();
    const resumed = await adapter.resume(ref, { ...options, env: { ...env, NO_PROXY: "" } });
    sessions.push(resumed);
    expect(fx.log()).toContainEqual({ probe: false, exclusions: ["", ""] });
  });

  it("retains RPC models without guessing defaults or sign-out when state and provider checks fail", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_STATE_FAILURE: "1", FAKE_PI_AUTH_FAILURE: "1" });
    const result = await createPiAdapter({ env: fx.env }).probe();
    expect(result).toMatchObject({ status: "partial", auth: { state: "unknown" } });
    expect(result.models).toContainEqual(expect.objectContaining({ id: "prov/m2", isDefault: false }));
  });

  it("advertises Pi OpenAI Responses Fast models and injects service_tier on provider requests", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", {
      FAKE_PI_EXTRA_MODELS_JSON: JSON.stringify([
        {
          id: "gt-1",
          provider: "openai-codex",
          api: "openai-codex-responses",
          name: "GT-1",
          serviceTiers: ["standard", "priority"],
          additionalSpeedTiers: ["fast"],
          reasoning: true,
          contextWindow: 128000,
        },
      ]),
    });
    const adapter = createPiAdapter({ env: fx.env });
    const readiness = await adapter.probe();
    expect(readiness.models).toContainEqual(
      expect.objectContaining({ id: "openai-codex/gt-1", label: "GT-1", supportsFast: true }),
    );
    expect(readiness.models.find((model) => model.id === "openai-codex/gt-1")).not.toHaveProperty("serviceTiers");
    expect(adapter.capabilities()).toMatchObject({ fastTier: true });

    const session = await adapter.start(
      startOptions(fx.dir, { permissionMode: "auto", model: "prov/m1", effort: "high", fast: true }),
    );
    sessions.push(session);
    const args = fx
      .log()
      .filter((entry) => Array.isArray(entry.argv))
      .at(-1)?.argv as string[];
    const extensionIndex = args.indexOf("--extension");
    expect(extensionIndex).toBeGreaterThanOrEqual(0);
    const extensionPath = args[extensionIndex + 1];
    expect(extensionPath).toBeTruthy();

    type FastHook = (event: { payload: unknown }, context: { model?: { api?: string } }) => unknown;
    const hooks: Record<string, FastHook> = {};
    const extension = (await import(pathToFileURL(extensionPath!).href)).default as (pi: {
      on(name: string, handler: FastHook): void;
    }) => void;
    extension({
      on: (name, handler) => {
        hooks[name] = handler;
      },
    });
    const hook = hooks.before_provider_request;
    expect(hook).toBeDefined();
    expect(hook!({ payload: { model: "gt-1" } }, { model: { api: "openai-codex-responses" } })).toMatchObject({
      model: "gt-1",
      service_tier: "fast",
    });

    await session.configureModel!(
      { model: "prov/m1", effort: "high", fast: false },
      { model: "prov/m1", effort: "high", fast: true },
    );
    expect(hook!({ payload: { model: "gt-1" } }, { model: { api: "openai-codex-responses" } })).toBeUndefined();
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
    expect(withoutPiFastExtension(fx.argv())).toEqual(["--mode", "rpc"]);
    const inbound = fx.inbound();
    expect(inbound.find((f) => f.type === "set_model")).toMatchObject({ provider: "prov", modelId: "m2" });
    expect(inbound.find((f) => f.type === "set_thinking_level")).toMatchObject({ level: "high" });
  });

  it("restores each Pi model's native level after overrides and their echoes", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_M2_DEFAULT: "low" });
    tempDirs.push(fx.dir);
    const first = { model: "prov/m1", effort: "high" };
    const second = { model: "prov/m2", effort: "high" };
    const session = await createPiAdapter({ env: fx.env }).start(
      startOptions(fx.dir, { ...first, permissionMode: "auto" }),
    );
    sessions.push(session);
    const reset = { ...first, effort: null };
    await session.configureModel?.(reset, first);
    await session.configureModel?.(second, reset);
    await session.configureModel?.({ ...second, effort: "auto" }, second);
    expect(
      fx
        .inbound()
        .filter((frame) => frame.type === "set_thinking_level")
        .map((frame) => frame.level),
    ).toEqual(["high", "medium", "high", "low"]);
  });

  it("uses the configured Pi default when a resumed session still reports a previous override", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs");
    tempDirs.push(fx.dir);
    const dir = fx.env.PI_CODING_AGENT_DIR!;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.yml"), "defaultThinkingLevel: low\n");
    const initial = { model: "prov/m1", effort: "high" };
    const session = await createPiAdapter({ env: fx.env }).resume(
      { executor: "pi", nativeId: "pi-sess-1" },
      startOptions(fx.dir, { ...initial, permissionMode: "auto" }),
    );
    sessions.push(session);
    await session.configureModel?.({ ...initial, effort: null }, initial);
    expect(fx.inbound().at(-1)).toMatchObject({ type: "set_thinking_level", level: "low" });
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
      { type: "get_state" },
      { type: "set_thinking_level", level: "low" },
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

  it("retries a prompt as a follow-up when Pi is still processing the previous native run", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_DELAYED_HANDLED_RUN: "1" });
    const adapter = createPiAdapter({ env: fx.env });
    const session = await adapter.start(startOptions(fx.dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("/handled-delayed"));
    await events.waitFor("turn.done");
    await events.waitFor("text.delta");

    await expect(session.send(text("hello"))).resolves.toBeUndefined();
    expect(
      fx.inbound().find((frame) => frame.type === "prompt" && frame.streamingBehavior === "followUp"),
    ).toMatchObject({
      type: "prompt",
      message: "hello",
      streamingBehavior: "followUp",
    });
  });

  it("keeps retrying a busy follow-up through a transient Pi processing race", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", {
      FAKE_PI_DELAYED_HANDLED_RUN: "1",
      FAKE_PI_BUSY_FOLLOW_UP_COUNT: "2",
    });
    const adapter = createPiAdapter({ env: fx.env });
    const session = await adapter.start(startOptions(fx.dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("/handled-delayed"));
    await events.waitFor("turn.done");
    await events.waitFor("text.delta");

    await expect(session.send(text("hello"))).resolves.toBeUndefined();
    const prompts = fx
      .inbound()
      .filter((frame) => frame.type === "prompt" && frame.message === "hello")
      .map((frame) => frame.streamingBehavior);
    expect(prompts).toEqual([undefined, "followUp", "followUp", "followUp"]);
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

  it("skips a select without choosing the first value or aborting the turn", async () => {
    const { fx, session, events } = await open();
    await session.send(text("question"));
    const q = await events.waitFor("question.requested");
    expect(q.skipPolicy).toBe("request");
    await session.answer(q.requestId, { kind: "question", answers: null });
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "completed" });
    expect(fx.inbound().filter((f) => f.type === "extension_ui_response")).toEqual([
      { type: "extension_ui_response", id: "ui-2", cancelled: true },
    ]);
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

  it("delivers in-memory pictures only while Pi is running and waits for their actual message start", async () => {
    const { fx, session, events } = await open();
    const image = { mimeType: "image/jpeg" as const, data: "AQID" };
    expect(await session.observeLive!({ text: "idle", image })).toBe(false);
    await session.send(text("hang"));
    await events.waitFor("question.requested");
    expect(await session.observeLive!({ text: "echo", image })).toBe(true);
    expect(await session.observeLive!({ text: "queued", image })).toBe(true);
    expect(await session.observeLive!({ text: "superseded", image })).toBe(false);
    expect(await session.observeLive!({ text: "receipt", image, hasActionResult: true })).toBe(true);
    expect(await session.observeLive!({ text: "later", image, hasActionResult: true })).toBe(false);
    await session.steer!(text("prioritize this"));
    const frames = fx.inbound().filter((f) => f.type === "steer");
    expect(frames).toHaveLength(4);
    expect(frames[0]).toMatchObject({
      message: expect.stringContaining("echo"),
      images: [{ type: "image", ...image }],
    });
    expect(frames[2]).toMatchObject({ message: expect.stringContaining("receipt") });
    expect(frames[3]).toMatchObject({ message: "prioritize this" });
    await session.cancel();
    expect(
      fx
        .inbound()
        .map((f) => f.type)
        .filter((type) => type === "abort" || type === "clear_queue"),
    ).toEqual(["clear_queue", "abort"]);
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
    expect(withoutPiFastExtension(fx.argv())).toEqual(["--mode", "rpc", "--session", "pi-old"]);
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
    expect(events.of("subagent.started")).toHaveLength(1);
    expect(events.of("subagent.done")).toHaveLength(1);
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

  it.each(["high", "xhigh"])("reports the effective Pi default %s even when settings request xhigh", async (level) => {
    const fx = fixtureEnv("pi", "fake-pi.mjs", {
      FAKE_PI_THINKING_LEVEL: level,
      ...(level === "xhigh" ? { FAKE_PI_THINKING_MAP: JSON.stringify({ xhigh: "xhigh" }) } : {}),
    });
    tempDirs.push(fx.dir);
    const dir = join(fx.dir, ".pi", "agent");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ prov: { type: "api_key" } }));
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultThinkingLevel: "xhigh" }));
    const defaults = (await createPiAdapter({ env: fx.env }).probe()).models.find((m) => m.isDefault);
    expect(defaults?.defaultEffort).toBe(level);
    expect(defaults?.efforts.includes("xhigh")).toBe(level === "xhigh");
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

    // 3. read-only launches with `--tools read,grep,find,ls --no-mcp` and setPermissionMode signals relaunch on mode toggle
    const fxRo = fixtureEnv("pi", "fake-pi.mjs");
    const roSession = await createPiAdapter({ env: fxRo.env }).start(
      startOptions(fxRo.dir, { permissionMode: "read-only", model: "prov/m1", effort: "high" }),
    );
    sessions.push(roSession);
    expect(withoutPiFastExtension(fxRo.argv())).toEqual(["--mode", "rpc", "--tools", "read,grep,find,ls", "--no-mcp"]);
    expect(await roSession.setPermissionMode?.("read-only")).toBe(true);
    expect(await roSession.setPermissionMode?.("auto")).toBe(false);

    // 4. configureModel re-applies effort after model switch and restores default (never forces "off") when clearing effort
    const beforeCount = fxRo.inbound().length;
    await roSession.configureModel?.({ model: "prov/m2", effort: "high" }, { model: "prov/m1", effort: "high" });
    expect(fxRo.inbound().slice(beforeCount)).toMatchObject([
      { type: "set_model", provider: "prov", modelId: "m2" },
      { type: "get_state" },
      { type: "set_thinking_level", level: "high" },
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

  it("handles Pi 1.10.0 exitCode, compaction tokensAfter/auto-compaction usage, rolling output deltas, tool metadata/patches, slash steer, fork anchor stability, helper --no-mcp, env/models.json providers, pi-goal paths, and native-sync spec", async () => {
    // 1. native-sync-spec alignment for Pi 1.10.0
    const piSpec = getNativeSyncSpec("pi");
    expect(piSpec?.mcp).toMatchObject({
      supportsSse: false,
      supportsHttp: true,
      supportsDisabledTools: true,
      supportsStartupTimeout: true,
    });

    // 2. isPiGoalCommand accepts src/dist and .ts/.js/.mjs from local or global paths
    for (const p of [
      "/npm/node_modules/@schovest/pi-goal/src/index.ts",
      "/usr/local/lib/node_modules/@schovest/pi-goal/dist/index.js",
      "/home/u/.pi/agent/extensions/@schovest/pi-goal/dist/index.mjs",
      "C:\\Users\\dev\\node_modules\\@schovest\\pi-goal\\dist\\index.js",
    ]) {
      expect(isPiGoalCommand({ name: "goal", source: "extension", sourceInfo: { path: p } })).toBe(true);
    }
    expect(
      isPiGoalCommand({
        name: "goal",
        source: "extension",
        sourceInfo: { path: "/npm/node_modules/@other/pi-goal/dist/index.js" },
      }),
    ).toBe(false);
    expect(
      isPiGoalCommand({
        name: "goal",
        source: "extension",
        sourceInfo: { path: "/npm/fake@schovest/pi-goal/src/index.ts" },
      }),
    ).toBe(false);

    // 3. Helper spawns (--no-mcp on listCommands/forkOnly/listNativeSessions/readNativeHistory + -t in read-only)
    const dir = mkdtempSync(join(tmpdir(), "ramulus-pi-audit-b-"));
    tempDirs.push(dir);
    const traceFile = join(dir, "trace.jsonl");
    const fakePi = join(dir, "fake-pi-audit.mjs");
    writeFileSync(
      fakePi,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const trace = (entry) => appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify(entry) + "\\n");
if (args[0] === "--version") {
  process.stdout.write("1.10.0\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "check") {
  const pIdx = args.indexOf("--provider");
  const provider = pIdx >= 0 ? args[pIdx + 1] : "";
  trace({ kind: "auth-check", provider, argv: args });
  process.stdout.write(JSON.stringify({ authType: "api_key", provider }) + "\\n");
  process.exit(0);
}
trace({ kind: "spawn", argv: args });
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const respond = (id, command, data = {}) => send({ id, type: "response", command, success: true, data });
let sessionId = args.includes("--session") ? args[args.indexOf("--session") + 1] : "pi-audit-1";
const forkMessages = [];
let entryCounter = 0;
let compactCall = 0;
let inSteerTurn = false;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  trace({ kind: "in", frame: f });
  if (f.type === "get_state") {
    respond(f.id, f.type, {
      model: { id: "m1", provider: "anthropic", name: "M1", reasoning: true, contextWindow: 100000 },
      thinkingLevel: "medium",
      sessionId,
      messageCount: 1,
    });
  } else if (f.type === "get_available_models") {
    respond(f.id, f.type, {
      models: [
        { id: "m1", provider: "anthropic", name: "M1" },
        { id: "k1", provider: "kimi-coding", name: "Kimi" },
        { id: "vg1", provider: "vercel-ai-gateway", name: "VGW" },
        { id: "zc1", provider: "zai-coding-cn", name: "ZAI CN" },
        { id: "cf1", provider: "cloudflare-workers-ai", name: "CF" },
        { id: "gw1", provider: "custom-gw", name: "Custom GW" },
      ],
    });
  } else if (f.type === "get_commands") {
    respond(f.id, f.type, { commands: [{ name: "myext", description: "Ext cmd", source: "extension" }] });
  } else if (f.type === "clone") {
    sessionId = sessionId + "-clone";
    respond(f.id, f.type, { cancelled: false });
  } else if (f.type === "list_sessions") {
    respond(f.id, f.type, { sessions: [{ id: "rpc-s1", name: "RPC Sess", cwd: process.cwd(), updatedAt: 100, messageCount: 2 }] });
  } else if (f.type === "get_messages") {
    respond(f.id, f.type, {
      messages: [
        { role: "user", content: "hi", timestamp: 1 },
        { role: "assistant", content: "hello", timestamp: 2 },
      ],
    });
  } else if (f.type === "get_fork_messages") {
    respond(f.id, f.type, { messages: forkMessages });
  } else if (f.type === "compact") {
    compactCall += 1;
    if (compactCall === 1) {
      respond(f.id, f.type, { summary: "Compact 1", tokensBefore: 40000, estimatedTokensAfter: 9200 });
    } else {
      respond(f.id, f.type, { summary: "Compact 2", tokensBefore: 30000 });
    }
  } else if (f.type === "get_session_stats") {
    respond(f.id, f.type, { contextUsage: { tokens: 6400, contextWindow: 120000 }, tokens: { input: 99999 } });
  } else if (f.type === "steer") {
    forkMessages.push({ entryId: "entry-" + (++entryCounter), text: f.message });
    respond(f.id, f.type, { disposition: "queued" });
    if (inSteerTurn && f.message === "finish-steer") {
      inSteerTurn = false;
      send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop", usage: {} } });
      send({ type: "agent_end", messages: [], willRetry: false });
      send({ type: "agent_settled", aborted: false });
    }
  } else if (f.type === "prompt") {
    if (f.streamingBehavior === "steer") {
      respond(f.id, f.type, { disposition: "handled" });
      return;
    }
    forkMessages.push({ entryId: "entry-" + (++entryCounter), text: f.message });
    respond(f.id, f.type, { disposition: "started" });
    if (f.message === "steer-turn") {
      inSteerTurn = true;
      send({ type: "agent_start" });
      send({ type: "turn_start" });
      send({ type: "message_start", message: { role: "assistant", content: [] } });
      send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "working..." } });
      return;
    }
    if (f.message === "turn-two") {
      send({ type: "agent_start" });
      send({ type: "turn_start" });
      send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop", usage: {} } });
      send({ type: "agent_end", messages: [], willRetry: false });
      send({ type: "agent_settled", aborted: false });
      return;
    }
    if (f.message === "audit-events") {
      send({ type: "agent_start" });
      send({ type: "turn_start" });
      send({ type: "compaction_start", reason: "threshold" });
      send({ type: "summarization_retry_scheduled", attempt: 1, maxAttempts: 3, delayMs: 500, errorMessage: "rate limit 429" });
      send({ type: "summarization_retry_attempt_start", source: "compaction", reason: "threshold" });
      send({ type: "summarization_retry_finished" });
      send({
        type: "compaction_end",
        reason: "threshold",
        aborted: false,
        result: { summary: "Auto compacted", tokensBefore: 80000, estimatedTokensAfter: 12500 },
      });
      // Tools: read with offset, grep with pattern, powershell with structuredContent.exit_code, list_mcp_resources, edit_file with details.patch, write_file, rolling bash
      send({ type: "tool_execution_start", toolCallId: "t-read", toolName: "read", args: { path: ${JSON.stringify(join(dir, "a.ts"))}, offset: 25 } });
      send({ type: "tool_execution_end", toolCallId: "t-read", toolName: "read", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
      send({ type: "tool_execution_start", toolCallId: "t-grep", toolName: "grep", args: { pattern: "TODO", path: ${JSON.stringify(dir)} } });
      send({ type: "tool_execution_end", toolCallId: "t-grep", toolName: "grep", result: { content: [{ type: "text", text: "hit" }] }, isError: false });
      send({ type: "tool_execution_start", toolCallId: "t-mcp", toolName: "read_mcp_resource", args: { uri: "res://1" } });
      send({ type: "tool_execution_end", toolCallId: "t-mcp", toolName: "read_mcp_resource", result: { content: [{ type: "text", text: "data" }] }, isError: false });
      send({ type: "tool_execution_start", toolCallId: "t-ps", toolName: "powershell", args: { command: "Get-Date" } });
      send({ type: "tool_execution_end", toolCallId: "t-ps", toolName: "powershell", result: { content: [{ type: "text", text: "err" }], structuredContent: { exit_code: 9 } }, isError: true });
      send({ type: "tool_execution_start", toolCallId: "t-edit", toolName: "edit_file", args: { path: ${JSON.stringify(join(dir, "b.ts"))} } });
      send({ type: "tool_execution_end", toolCallId: "t-edit", toolName: "edit_file", result: { content: [{ type: "text", text: "ok" }], details: { patch: "@@ -1 +1 @@\\n-old\\n+new\\n" } }, isError: false });
      send({ type: "tool_execution_start", toolCallId: "t-write", toolName: "write_file", args: { path: ${JSON.stringify(join(dir, "c.ts"))}, content: "export const x = 1;" } });
      send({ type: "tool_execution_end", toolCallId: "t-write", toolName: "write_file", result: { content: [{ type: "text", text: "written" }] }, isError: false });
      // Rolling tail truncation updates (same length & shorter length!)
      send({ type: "tool_execution_start", toolCallId: "t-roll", toolName: "bash", args: { command: "seq 1 100" } });
      send({ type: "tool_execution_update", toolCallId: "t-roll", toolName: "bash", partialResult: { content: [{ type: "text", text: "line-1\\nline-2\\n" }] } });
      send({ type: "tool_execution_update", toolCallId: "t-roll", toolName: "bash", partialResult: { content: [{ type: "text", text: "line-2\\nline-3\\n" }] } });
      send({ type: "tool_execution_update", toolCallId: "t-roll", toolName: "bash", partialResult: { content: [{ type: "text", text: "line-3\\nx\\n" }] } });
      send({ type: "tool_execution_end", toolCallId: "t-roll", toolName: "bash", result: { content: [{ type: "text", text: "line-3\\nx\\n" }], details: { exit_code: 0 } }, isError: false });
      send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop", usage: {} } });
      send({ type: "agent_end", messages: [], willRetry: false });
      send({ type: "agent_settled", aborted: false });
    }
  } else {
    respond(f.id, f.type, {});
  }
});
`,
    );
    chmodSync(fakePi, 0o755);

    const piAgentDir = join(dir, "pi-agent");
    mkdirSync(piAgentDir, { recursive: true });
    writeFileSync(
      join(piAgentDir, "models.json"),
      JSON.stringify({
        providers: {
          "custom-gw": { baseUrl: "https://gw.example.com/v1", apiKey: "$CUSTOM_GW_SECRET" },
          "unset-gw": { baseUrl: "https://unset.example.com/v1", apiKey: `\${MISSING_GW_SECRET}` },
        },
      }),
      "utf8",
    );

    const baseEnv: NodeJS.ProcessEnv = {
      PATH: "/nonexistent",
      HOME: dir,
      PI_CODING_AGENT_DIR: piAgentDir,
      [binaryOverrideVar("pi")]: fakePi,
      ANTHROPIC_AUTH_TOKEN: "tok-anth-123",
      KIMI_API_KEY: "tok-kimi-123",
      AI_GATEWAY_API_KEY: "tok-vgw-123",
      ZAI_CODING_CN_API_KEY: "tok-zai-123",
      CLOUDFLARE_API_KEY: "tok-cf-123",
      CUSTOM_GW_SECRET: "sk-custom-gw-real",
    };
    const adapter = createPiAdapter({ env: baseEnv });

    // Probe discovers env providers & resolves $ENV_VAR in models.json (excluding unset ${MISSING_GW_SECRET}).
    const probed = await adapter.probe();
    const probedProviders = new Set(probed.auth?.accounts.map((a) => a.provider));
    expect(probedProviders.has("anthropic")).toBe(true);
    expect(probedProviders.has("kimi-coding")).toBe(true);
    expect(probedProviders.has("vercel-ai-gateway")).toBe(true);
    expect(probedProviders.has("zai-coding-cn")).toBe(true);
    expect(probedProviders.has("cloudflare-workers-ai")).toBe(true);
    expect(probedProviders.has("custom-gw")).toBe(true);
    expect(probedProviders.has("unset-gw")).toBe(false);

    // listCommands strips servers (unset MCP env var does NOT throw!) and passes --no-mcp.
    const libraryWithUnsetMcp: LibraryLaunch = {
      directory: join(dir, "pi-lib"),
      instructions: "",
      guidanceScenario: "default",
      skills: [],
      hooks: [],
      servers: [
        {
          name: "broken-mcp",
          server: {
            transport: "stdio",
            command: "node",
            args: [],
            env: [{ name: "SECRET", variable: "UNSET_MCP_ENV_VAR_XYZ" }],
          },
        },
      ],
    };
    const cmds = await adapter.listCommands?.(dir, { library: libraryWithUnsetMcp });
    expect(cmds?.map((c) => c.name)).toContain("myext");

    // forkOnly, listNativeSessions RPC fallback, and readNativeHistory RPC fallback all pass --no-mcp.
    const forked = await adapter.fork!(
      { executor: "pi", nativeId: "pi-src" },
      { ...startOptions(dir, { permissionMode: "auto" }), forkOnly: true },
    );
    sessions.push(forked);
    const listedSessions = await adapter.listNativeSessions?.(dir);
    expect(listedSessions?.[0]?.nativeId).toBe("rpc-s1");
    const history = await adapter.readNativeHistory?.({ executor: "pi", nativeId: "rpc-s1" }, dir);
    expect(history).toHaveLength(1);

    // read-only with `-t read` respects `-t` (does not append duplicate `--tools`) and still adds `--no-mcp`!
    const roShort = await adapter.start(
      startOptions(dir, { permissionMode: "read-only", extraArgs: ["-t", "read"], library: libraryWithUnsetMcp }),
    );
    sessions.push(roShort);

    const readTrace = () =>
      readFileSync(traceFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { kind: string; argv?: string[]; frame?: Record<string, unknown> });

    const spawns = readTrace()
      .filter((e) => e.kind === "spawn")
      .map((e) => e.argv ?? []);
    // Verify listCommands, forkOnly, listNativeSessions, readNativeHistory, and read-only(-t) all passed --no-mcp!
    const helperSpawns = spawns.slice(1); // skip probe catalog (also --no-mcp)
    expect(helperSpawns.every((argv) => argv.includes("--no-mcp"))).toBe(true);
    const roShortArgv = spawns.at(-1) ?? [];
    expect(roShortArgv).toContain("-t");
    expect(roShortArgv).not.toContain("--tools");
    expect(roShortArgv).toContain("--no-mcp");

    // Live session: compaction (estimatedTokensAfter + contextUsage.tokens), auto-compaction usage, rolling output, tools, slash steer, fork anchor!
    const session = await adapter.start(startOptions(dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);

    // Manual compact #1: estimatedTokensAfter
    await session.compact?.();
    await EventLog.until(() => events.of("context.compacted").length === 1);
    expect(events.of("usage").at(-1)).toMatchObject({ scope: "context", contextTokens: 9200, inputTokens: 9200 });
    expect(events.of("context.compacted").at(-1)).toMatchObject({ tokensBefore: 40000, tokensAfter: 9200 });

    // Manual compact #2: falls back to get_session_stats contextUsage.tokens (6400, NOT cumulative tokens.input 99999)
    await session.compact?.();
    await EventLog.until(() => events.of("context.compacted").length === 2);
    expect(events.of("usage").at(-1)).toMatchObject({ scope: "context", contextTokens: 6400, contextWindow: 120000 });
    expect(events.of("context.compacted").at(-1)).toMatchObject({ tokensBefore: 30000, tokensAfter: 6400 });

    // Tool mapping, patches, exitCodes, rolling tail deltas, compaction_start/end, summarization_retry_*
    events.events.length = 0;
    await session.send(text("audit-events"));
    await events.waitFor("turn.done");

    expect(events.of("status.notice")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: "info", title: "Compacting context" }),
        expect.objectContaining({
          level: "retry",
          title: "Summarization retry",
          attempt: 1,
          maxAttempts: 3,
          retryDelayMs: 500,
        }),
        expect.objectContaining({ level: "info", title: "Summarization retry" }),
      ]),
    );
    expect(events.of("usage")).toContainEqual(
      expect.objectContaining({ scope: "context", contextTokens: 12500, inputTokens: 12500 }),
    );
    expect(events.of("context.compacted")).toContainEqual(
      expect.objectContaining({ summary: "Auto compacted", tokensBefore: 80000, tokensAfter: 12500 }),
    );
    expect(events.of("tool.started")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ callId: "t-read", locations: [{ path: "a.ts", line: 25 }] }),
        expect.objectContaining({ callId: "t-grep", title: "grep: TODO" }),
        expect.objectContaining({ callId: "t-mcp", toolKind: "mcp" }),
        expect.objectContaining({ callId: "t-ps", toolKind: "execute", title: "powershell: Get-Date" }),
      ]),
    );
    expect(
      events
        .of("tool.updated")
        .filter((u) => u.callId === "t-roll")
        .map((u) => u.outputDelta),
    ).toEqual(["line-1\nline-2\n", "line-3\n", "x\n"]);
    expect(events.of("tool.done")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ callId: "t-ps", status: "failed", exitCode: 9 }),
        expect.objectContaining({ callId: "t-roll", status: "completed", exitCode: 0 }),
        expect.objectContaining({
          callId: "t-edit",
          diffs: [{ path: "b.ts", changeKind: "edit", oldText: null, newText: "", patch: "@@ -1 +1 @@\n-old\n+new\n" }],
        }),
        expect.objectContaining({
          callId: "t-write",
          diffs: [{ path: "c.ts", changeKind: "create", oldText: null, newText: "export const x = 1;" }],
        }),
      ]),
    );

    // Steer with ANY /command routes via prompt(streamingBehavior: "steer"); mid-turn steer does NOT overwrite fork anchor!
    events.events.length = 0;
    await session.send(text("steer-turn"));
    await events.waitFor("text.delta");
    await session.steer?.(text("/myext run"));
    await session.steer?.(text("/usr/local/bin/tool check"));
    await session.steer?.(text("finish-steer"));
    await events.waitFor("turn.done");

    const inFrames = readTrace()
      .filter((e) => e.kind === "in")
      .map((e) => e.frame ?? {});
    expect(inFrames).toContainEqual(
      expect.objectContaining({ type: "prompt", message: "/myext run", streamingBehavior: "steer" }),
    );
    expect(inFrames).toContainEqual(expect.objectContaining({ type: "steer", message: "/usr/local/bin/tool check" }));
    // Turn 1 had entry-1 ("audit-events"), Turn 2 opened with entry-2 ("steer-turn") and steers added entry-3 & entry-4.
    // Anchor for Turn 2 MUST remain entry-2 (NOT entry-4)!
    expect(events.of("turn.nativeAnchor")).toEqual([{ type: "turn.nativeAnchor", nativeEntryId: "entry-2" }]);

    // Next turn ("turn-two", entry-5) advances cleanly to entry-5!
    events.events.length = 0;
    await session.send(text("turn-two"));
    await events.waitFor("turn.done");
    expect(events.of("turn.nativeAnchor")).toEqual([{ type: "turn.nativeAnchor", nativeEntryId: "entry-5" }]);
  });

  it("declares mcpCapabilities, preserves extension_ui_request placeholder/prefill/message/notify metadata, and keeps nested/subagent message_end isolated from root usage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-pi-110-"));
    tempDirs.push(dir);
    const uiReplyFile = join(dir, "ui-replies.jsonl");
    const fakePi = join(dir, "fake-pi-110.mjs");
    writeFileSync(
      fakePi,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const respond = (id, command, data = {}) => send({ id, type: "response", command, success: true, data });
const uiCallbacks = new Map();
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.type === "extension_ui_response") {
    appendFileSync(${JSON.stringify(uiReplyFile)}, JSON.stringify(f) + "\\n");
    const cb = uiCallbacks.get(f.id);
    uiCallbacks.delete(f.id);
    cb?.(f);
    return;
  }
  if (f.type === "get_state") {
    respond(f.id, f.type, { model: { id: "m1", provider: "prov", contextWindow: 128000 }, sessionId: "pi-110-s1" });
  } else if (f.type === "get_commands") {
    respond(f.id, f.type, { commands: [] });
  } else if (f.type === "get_fork_messages") {
    respond(f.id, f.type, { messages: [] });
  } else if (f.type === "prompt") {
    respond(f.id, f.type, { disposition: "started" });
    send({ type: "agent_start" });
    send({ type: "turn_start" });
    if (f.message === "ui-audit") {
      // Decorative TUI-only methods must not crash or emit spurious status notices.
      send({ type: "extension_ui_request", id: "u-st", method: "setStatus", statusKey: "git", statusText: "main" });
      send({ type: "extension_ui_request", id: "u-wg", method: "setWidget", widgetKey: "ctx", widgetLines: ["10%"] });
      send({ type: "extension_ui_request", id: "u-ti", method: "setTitle", title: "π - demo" });
      send({ type: "extension_ui_request", id: "u-ed", method: "set_editor_text", text: "draft" });
      send({
        type: "extension_ui_request",
        id: "u-nt",
        method: "notify",
        title: "Build Hook",
        notifyType: "warning",
        message: "Cache miss",
      });
      uiCallbacks.set("u-input", () => {
        uiCallbacks.set("u-editor", () => {
          uiCallbacks.set("u-select", () => {
            send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "stop", usage: {} } });
            send({ type: "agent_end", messages: [], willRetry: false });
            send({ type: "agent_settled", aborted: false });
          });
          send({
            type: "extension_ui_request",
            id: "u-select",
            method: "select",
            title: "Deploy target",
            message: "Choose cluster",
            options: ["staging", "prod"],
          });
        });
        send({
          type: "extension_ui_request",
          id: "u-editor",
          method: "editor",
          title: "Release notes",
          prefill: "Line 1\\nLine 2",
        });
      });
      send({
        type: "extension_ui_request",
        id: "u-input",
        method: "input",
        title: "API Endpoint",
        placeholder: "https://api.example.com",
      });
      return;
    }
    if (f.message === "subagent-and-nested-usage") {
      send({ type: "message_start", message: { role: "assistant", content: [] } });
      // Real subagent emits child assistant message_end with provider/model + large usage (must NOT pollute root usage!).
      send({ type: "tool_execution_start", toolCallId: "sub-u1", toolName: "subagent", args: { task: "Check logs" } });
      send({ type: "message_start", parentToolCallId: "sub-u1", message: { role: "assistant", content: [] } });
      send({
        type: "message_end",
        parentToolCallId: "sub-u1",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "Child done" }],
          stopReason: "error",
          errorMessage: "child transient error must not fail root turn",
          usage: { input: 9000, output: 1000, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } },
        },
      });
      send({
        type: "tool_execution_end",
        toolCallId: "sub-u1",
        toolName: "subagent",
        result: { content: [{ type: "text", text: "Subagent finished" }] },
        isError: false,
      });
      // Non-spawn codemode nested parentToolCallId message_end must ALSO never pollute root usage or #lastAssistant!
      send({ type: "tool_execution_start", toolCallId: "cm-u1", toolName: "codemode", args: { code: "return 1" } });
      send({
        type: "message_end",
        parentToolCallId: "cm-u1",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "nested error must not overwrite root",
          usage: { input: 5000, output: 500, cost: { total: 0.2 } },
        },
      });
      send({
        type: "tool_execution_end",
        toolCallId: "cm-u1",
        toolName: "codemode",
        result: { content: [{ type: "text", text: "1" }] },
        isError: false,
      });
      // Root assistant message_end has exact root usage only.
      send({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Root done" }],
          stopReason: "stop",
          usage: { input: 100, output: 25, cacheRead: 10, cacheWrite: 0, cost: { total: 0.002 } },
        },
      });
      send({ type: "agent_end", messages: [], willRetry: false });
      send({ type: "agent_settled", aborted: false });
    }
  } else {
    respond(f.id, f.type, {});
  }
});
`,
    );
    chmodSync(fakePi, 0o755);

    const adapter = createPiAdapter({ env: { ...process.env, [binaryOverrideVar("pi")]: fakePi } });
    expect(adapter.capabilities()).toMatchObject({
      mcpCapabilities: { http: true, sse: false },
      portableCwdFork: false,
    });

    const session = await adapter.start(startOptions(dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);

    // 1. extension_ui_request: placeholder, prefill, message, notify title, and silent TUI-only methods.
    await session.send(text("ui-audit"));
    await EventLog.until(() => events.of("question.requested").length === 1);
    const qInput = events.of("question.requested")[0]!;
    expect(qInput.questions).toEqual([
      {
        id: "value",
        header: null,
        prompt: "API Endpoint",
        description: "https://api.example.com",
        options: [],
        multiSelect: false,
        allowOther: true,
      },
    ]);
    await session.answer(qInput.requestId, { kind: "question", answers: { value: ["https://prod.example.com"] } });

    await EventLog.until(() => events.of("question.requested").length === 2);
    const qEditor = events.of("question.requested")[1]!;
    expect(qEditor.questions).toEqual([
      {
        id: "value",
        header: null,
        prompt: "Release notes",
        description: "Initial text:\nLine 1\nLine 2",
        options: [],
        multiSelect: false,
        allowOther: true,
      },
    ]);
    await session.answer(qEditor.requestId, { kind: "question", answers: { value: ["Updated notes"] } });

    await EventLog.until(() => events.of("question.requested").length === 3);
    const qSelect = events.of("question.requested")[2]!;
    expect(qSelect.questions).toEqual([
      {
        id: "value",
        header: null,
        prompt: "Deploy target",
        description: "Choose cluster",
        options: [
          { label: "staging", description: null },
          { label: "prod", description: null },
        ],
        multiSelect: false,
        allowOther: false,
      },
    ]);
    await session.answer(qSelect.requestId, { kind: "question", answers: { value: ["prod"] } });
    await events.waitFor("turn.done");

    expect(events.of("status.notice")).toEqual([
      { type: "status.notice", level: "warning", title: "Build Hook", message: "Cache miss" },
    ]);
    expect(events.of("session.title")).toEqual([]);

    // 2. Subagent & nested message_end isolation + subagent model update.
    events.events.length = 0;
    await session.send(text("subagent-and-nested-usage"));
    expect(await events.waitFor("turn.done")).toEqual({ type: "turn.done", status: "completed", message: null });
    expect(events.of("subagent.updated")).toContainEqual({
      type: "subagent.updated",
      subagentId: "sub-u1",
      model: "anthropic/claude-sonnet-4-6",
    });
    expect(events.of("usage")).toEqual([
      {
        type: "usage",
        scope: "turn",
        inputTokens: 110,
        outputTokens: 25,
        cacheReadTokens: 10,
        contextTokens: 135,
        contextWindow: 128000,
        costUsd: 0.002,
      },
    ]);
  });

  it("resolves Magpie/bare/prefixed Pi models via cached get_available_models and clamps thinking levels cleanly", async () => {
    // 1. Unit checks for resolvePiModelChoice & piWireThinkingLevel
    const catalog = [
      {
        provider: "magpie",
        id: "codex/gpt-6.1-terra",
        reasoning: true,
        thinkingLevelMap: { low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
      },
      { provider: "openai", id: "gpt-5-mini", reasoning: true },
      { provider: "anthropic", id: "claude-opus-4-6", reasoning: true },
    ];
    expect(resolvePiModelChoice("magpie/codex/gpt-6.1-terra", catalog)).toMatchObject({
      provider: "magpie",
      modelId: "codex/gpt-6.1-terra",
    });
    expect(resolvePiModelChoice("codex/gpt-6.1-terra", catalog)).toMatchObject({
      provider: "magpie",
      modelId: "codex/gpt-6.1-terra",
    });
    expect(resolvePiModelChoice("gpt-6.1-terra", catalog)).toMatchObject({
      provider: "magpie",
      modelId: "codex/gpt-6.1-terra",
    });
    expect(resolvePiModelChoice("gpt-5-mini", catalog)).toMatchObject({
      provider: "openai",
      modelId: "gpt-5-mini",
    });
    // Ambiguous bare model across two providers returns null
    expect(
      resolvePiModelChoice("shared-model", [
        { provider: "a", id: "shared-model" },
        { provider: "b", id: "shared-model" },
      ]),
    ).toBeNull();

    expect(piWireThinkingLevel("auto")).toBeNull();
    expect(piWireThinkingLevel("default")).toBeNull();
    expect(piWireThinkingLevel("")).toBeNull();
    expect(piWireThinkingLevel("on")).toBe("medium");
    expect(piWireThinkingLevel("high-fast")).toBe("high");
    expect(piWireThinkingLevel("ultra")).toBe("max");
    expect(piWireThinkingLevel("max", ["off", "minimal", "low", "medium", "high", "xhigh"])).toBe("xhigh");
    expect(piWireThinkingLevel("minimal", ["low", "medium", "high"])).toBe("low");

    // 2. End-to-end Pi RPC session resolving bare & codex/-prefixed gpt-6.1-terra against provider="magpie"
    const dir = mkdtempSync(join(tmpdir(), "ramulus-pi-magpie-"));
    tempDirs.push(dir);
    const logFile = join(dir, "rpc.jsonl");
    const fakePi = join(dir, "fake-pi-magpie.mjs");
    writeFileSync(
      fakePi,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const models = [
  {
    provider: "magpie",
    id: "codex/gpt-6.1-terra",
    name: "GPT-6.1 Terra",
    reasoning: true,
    contextWindow: 200000,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  },
  {
    provider: "openai",
    id: "gpt-5-mini",
    name: "GPT-5 Mini",
    reasoning: true,
    contextWindow: 128000,
  },
];
let currentModel = models[1];
let currentThinking = "medium";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(f) + "\\n");
  const ok = (data) => send({ id: f.id, type: "response", command: f.type, success: true, ...(data === undefined ? {} : { data }) });
  const fail = (error) => send({ id: f.id, type: "response", command: f.type, success: false, error });
  if (f.type === "get_available_models") return ok({ models });
  if (f.type === "set_model") {
    const found = models.find((m) => m.provider === f.provider && m.id === f.modelId);
    if (!found) return fail("Model not found: " + f.provider + "/" + f.modelId);
    currentModel = found;
    return ok(found);
  }
  if (f.type === "set_thinking_level") {
    currentThinking = f.level;
    return ok();
  }
  if (f.type === "get_state") {
    return ok({
      model: currentModel,
      thinkingLevel: currentThinking,
      sessionId: "pi-magpie-1",
      messageCount: 0,
    });
  }
  if (f.type === "get_commands") return ok({ commands: [] });
  return fail("Unknown command: " + f.type);
});
`,
    );
    chmodSync(fakePi, 0o755);

    const adapter = createPiAdapter({ env: { ...process.env, [binaryOverrideVar("pi")]: fakePi } });
    const readRpc = () =>
      readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);

    // 2a. Start with bare "gpt-6.1-terra" and effort "auto" -> resolves via get_available_models, omits set_thinking_level
    const s1 = await adapter.start(
      startOptions(dir, { permissionMode: "auto", model: "gpt-6.1-terra", effort: "auto" }),
    );
    sessions.push(s1);
    const cmds1 = readRpc();
    expect(cmds1.filter((c) => c.type === "get_available_models")).toHaveLength(1);
    expect(cmds1.find((c) => c.type === "set_model")).toMatchObject({
      provider: "magpie",
      modelId: "codex/gpt-6.1-terra",
    });
    expect(cmds1.some((c) => c.type === "set_thinking_level")).toBe(false);

    // 2b. Switch to "gpt-5-mini" with effort "ultra" -> reuses cached get_available_models (no second call) and clamps "ultra" -> "high"
    expect(
      await s1.configureModel?.({ model: "gpt-5-mini", effort: "ultra" }, { model: "gpt-6.1-terra", effort: "auto" }),
    ).toBe(true);
    // 2c. Switch back via "codex/gpt-6.1-terra" with "minimal" -> clamps to "low" (since minimal is null in thinkingLevelMap!)
    expect(
      await s1.configureModel?.(
        { model: "codex/gpt-6.1-terra", effort: "minimal" },
        { model: "gpt-5-mini", effort: "ultra" },
      ),
    ).toBe(true);
    const allCmds1 = readRpc();
    expect(allCmds1.filter((c) => c.type === "get_available_models")).toHaveLength(1);
    expect(allCmds1.filter((c) => c.type === "set_model")).toMatchObject([
      { provider: "magpie", modelId: "codex/gpt-6.1-terra" },
      { provider: "openai", modelId: "gpt-5-mini" },
      { provider: "magpie", modelId: "codex/gpt-6.1-terra" },
    ]);
    expect(allCmds1.filter((c) => c.type === "set_thinking_level")).toMatchObject([
      { level: "high" },
      { level: "low" },
    ]);
    await s1.close();

    // 2d. Starting on the SAME warmed adapter reuses the adapter-scoped catalog cache (0 get_available_models RPCs, 1 direct set_model)
    writeFileSync(logFile, "");
    const s2 = await adapter.start(
      startOptions(dir, { permissionMode: "auto", model: "codex/gpt-6.1-terra", effort: "low" }),
    );
    sessions.push(s2);
    const cmds2 = readRpc();
    expect(cmds2.filter((c) => c.type === "get_available_models")).toHaveLength(0);
    expect(cmds2.filter((c) => c.type === "set_model")).toMatchObject([
      { provider: "magpie", modelId: "codex/gpt-6.1-terra" },
    ]);
    expect(cmds2.find((c) => c.type === "set_thinking_level")).toMatchObject({ level: "low" });
    await s2.close();

    // 2e. Starting on a cold adapter falls back to get_available_models and resolves provider="magpie"
    writeFileSync(logFile, "");
    const coldAdapter = createPiAdapter({ env: { ...process.env, [binaryOverrideVar("pi")]: fakePi } });
    const s3 = await coldAdapter.start(
      startOptions(dir, { permissionMode: "auto", model: "codex/gpt-6.1-terra", effort: "low" }),
    );
    sessions.push(s3);
    const cmds3 = readRpc();
    expect(cmds3.filter((c) => c.type === "get_available_models")).toHaveLength(1);
    expect(cmds3.filter((c) => c.type === "set_model")).toMatchObject([
      { provider: "codex", modelId: "gpt-6.1-terra" },
      { provider: "magpie", modelId: "codex/gpt-6.1-terra" },
    ]);
    expect(cmds3.find((c) => c.type === "set_thinking_level")).toMatchObject({ level: "low" });
  });
});
