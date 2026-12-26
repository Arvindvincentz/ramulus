import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, LibraryLaunch, ResolvedAttachment } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  claudeArgs,
  claudeDiffs,
  claudeToolKind,
  claudeWireEffort,
  createClaudeAdapter,
  toClaudeModels,
} from "./claude.ts";
import { ClaudeShells } from "./internal/claude-shells.ts";
import { ClaudeTaskPlan } from "./internal/claude-tasks.ts";
import { binaryOverrideVar } from "./internal/process.ts";
import { EventLog, fixtureEnv, startOptions } from "./testing/harness.ts";

const sessions: AgentSession[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function open(mode: "ask" | "auto" | "full" = "ask") {
  const fx = fixtureEnv("claude", "fake-claude.mjs");
  const adapter = createClaudeAdapter({ env: fx.env });
  const session = await adapter.start(startOptions(fx.dir, { permissionMode: mode, model: "sonnet", effort: "high" }));
  sessions.push(session);
  return { fx, adapter, session, events: new EventLog(session) };
}

const text = (t: string) => ({ text: t, mentions: [] });

describe("claude adapter", () => {
  it("publishes only effort during a prompt and declines changes after interruption", async () => {
    const { fx, session, events } = await open();
    const current = { model: "sonnet", effort: "high", fast: true };
    expect(await session.updateSessionEffort?.("low", current)).toBe(false);
    await session.send(text("hang"));
    await events.waitFor("permission.requested");
    expect(await session.updateSessionEffort?.("low", current)).toBe(true);
    expect(fx.inbound().at(-1)?.request).toEqual({ subtype: "apply_flag_settings", settings: { effortLevel: "low" } });
    await session.cancel();
    await events.waitFor("turn.done");
    expect(await session.updateSessionEffort?.("high", current)).toBe(false);
  });

  it("reconciles xhigh with the initialized catalog and preserves Fast on later effort edits", async () => {
    const fx = fixtureEnv("claude", "fake-claude.mjs", { FAKE_CLAUDE_XHIGH: "1" });
    tempDirs.push(fx.dir);
    const initial = { model: null, effort: "xhigh", fast: true };
    const session = await createClaudeAdapter({ env: fx.env }).start(startOptions(fx.dir, initial));
    sessions.push(session);
    expect(fx.inbound().at(-1)).toMatchObject({
      request: { subtype: "apply_flag_settings", settings: { effortLevel: "xhigh", fastMode: true } },
    });
    expect(await session.configureModel?.({ ...initial, effort: "max" }, initial)).toBe(true);
    expect(fx.inbound().at(-1)?.request).toEqual({ subtype: "apply_flag_settings", settings: { effortLevel: "max" } });
  });

  it("updates model and effort in the native flag settings of its existing session", async () => {
    const { fx, session } = await open();
    const native = session.nativeRef();
    expect(await session.configureModel?.({ model: "opus", effort: "high" }, { model: "sonnet", effort: "low" })).toBe(
      true,
    );
    expect(session.nativeRef()).toEqual(native);
    expect(fx.inbound().at(-1)).toMatchObject({
      type: "control_request",
      request: { subtype: "apply_flag_settings", settings: { model: "opus", effortLevel: "high" } },
    });
  });
  it("probes login via `claude auth status --json` and models via initialize", async () => {
    const fx = fixtureEnv("claude", "fake-claude.mjs", { FAKE_VERSION: "2.1.332 (Claude Code)" });
    const readiness = await createClaudeAdapter({ env: fx.env }).probe();
    expect(readiness).toMatchObject({ status: "ready", version: "2.1.332", loginCommand: "claude auth login" });
    expect(readiness.models).toEqual([
      { id: "default", label: "Default (recommended)", efforts: ["low", "high"], defaultEffort: null, isDefault: true },
      { id: "haiku", label: "Haiku", efforts: [], defaultEffort: null, effortsKnown: true, isDefault: false },
    ]);
    const probeArgs = fx
      .log()
      .filter((e) => e.argv)
      .map((e) => e.argv as string[]);
    expect(probeArgs.some((a) => a.includes("--no-session-persistence"))).toBe(true);
    expect((await createClaudeAdapter({ env: { ...fx.env, FAKE_LOGGED_OUT: "1" } }).probe()).status).toBe(
      "needs-login",
    );
  });

  it("reports the advertised gateway default and only its supported native effort", async () => {
    const fx = fixtureEnv("claude", "fake-claude.mjs", { FAKE_CLAUDE_GATEWAY: "1" });
    tempDirs.push(fx.dir);
    const dir = join(fx.dir, ".claude");
    mkdirSync(dir);
    const settings = JSON.stringify({ model: "remote/auto/route", effortLevel: "xhigh" });
    writeFileSync(join(dir, "settings.json"), settings);
    const adapter = createClaudeAdapter({ env: fx.env });
    const probe = await adapter.probe();
    expect(probe.models.filter((entry) => entry.isDefault)).toMatchObject([
      { id: "remote/auto/route", defaultEffort: null, nativeDefaultEffort: "xhigh" },
    ]);
    expect(probe.models.find((entry) => entry.id === "default")?.defaultEffort).toBeNull();
    const session = await adapter.start(startOptions(fx.dir, { model: "haiku", effort: null }));
    sessions.push(session);
    const selection = { model: null, effort: "high" };
    await session.configureModel?.(selection, { model: "haiku", effort: null });
    expect(fx.inbound().slice(-2)).toMatchObject([
      { request: { subtype: "set_model", model: "remote/auto/route" } },
      { request: { subtype: "apply_flag_settings", settings: { effortLevel: "high" } } },
    ]);
    await session.configureModel?.({ model: null, effort: null }, selection);
    expect(fx.inbound().at(-1)?.request).toEqual({
      subtype: "apply_flag_settings",
      settings: { effortLevel: "xhigh" },
    });
    writeFileSync(join(dir, "settings.local.json"), JSON.stringify({ effortLevel: "high" }));
    expect((await adapter.probe()).models.find((m) => m.isDefault)?.nativeDefaultEffort).toBe("high");
    const override = await adapter.probe(undefined, { ANTHROPIC_MODEL: "haiku", CLAUDE_CODE_EFFORT_LEVEL: "high" });
    expect(override.models.filter((entry) => entry.isDefault)).toMatchObject([{ id: "haiku", defaultEffort: null }]);
    expect(override.models.some((entry) => entry.nativeDefaultEffort)).toBe(false);
    expect(toClaudeModels([{ value: "default" }], { model: "unlisted", effortLevel: "high" })[0]?.isDefault).toBe(
      false,
    );
    expect(readFileSync(join(dir, "settings.json"), "utf8")).toBe(settings);
  });

  it("requests a reopen before resetting to an unlisted Claude gateway model", async () => {
    const fx = fixtureEnv("claude", "fake-claude.mjs", { ANTHROPIC_MODEL: "remote/unlisted" });
    tempDirs.push(fx.dir);
    const previous = { model: "haiku", effort: null };
    const session = await createClaudeAdapter({ env: fx.env }).start(startOptions(fx.dir, previous));
    sessions.push(session);
    const before = fx.inbound();
    expect(await session.configureModel?.({ model: null, effort: null }, previous)).toBe(false);
    expect(fx.inbound()).toEqual(before);
  });

  it("resolves the concrete model name for Claude's default alias from description or resolvedModel", () => {
    expect(
      toClaudeModels([
        {
          value: "default",
          resolvedModel: "auto/claude-opus-5-5",
          displayName: "Default (recommended)",
          description: "Use the default model (currently Opus 5.5) · $4/$20 per Mtok",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
        },
        {
          value: "opus",
          resolvedModel: "auto/claude-opus-5-5",
          displayName: "Opus 5.5",
          supportsEffort: true,
          supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
        },
      ]),
    ).toEqual([
      {
        id: "default",
        label: "Opus 5.5",
        resolvedModel: "auto/claude-opus-5-5",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: null,
        isDefault: true,
      },
      {
        id: "opus",
        label: "Opus 5.5",
        resolvedModel: "auto/claude-opus-5-5",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultEffort: null,
        isDefault: false,
      },
    ]);

    expect(
      toClaudeModels([
        {
          value: "default",
          resolvedModel: "claude-sonnet-4-6",
          displayName: "Default (recommended)",
          description: "",
          supportsEffort: false,
        },
        {
          value: "claude-sonnet-4-6",
          displayName: "Sonnet 4.6",
          supportsEffort: false,
        },
      ])[0],
    ).toMatchObject({ id: "default", label: "Sonnet 4.6", resolvedModel: "claude-sonnet-4-6", isDefault: true });

    expect(
      toClaudeModels([
        {
          value: "default",
          resolvedModel: "group/swe-2",
          displayName: "Default (recommended)",
          description: "",
          supportsEffort: false,
        },
      ])[0],
    ).toMatchObject({ id: "default", label: "group/swe-2", resolvedModel: "group/swe-2", isDefault: true });
  });

  it("launches with host permission prompts, allow-dangerously-skip-permissions for non-read-only, and strict read-only", async () => {
    const { fx, session } = await open("ask");
    const argv = fx.argv();
    const nativeId = session.nativeRef()?.nativeId ?? "";
    expect(argv).toEqual([
      "--print",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--forward-subagent-text",
      "--permission-prompts",
      "host",
      "--permission-prompt-tool",
      "stdio",
      "--permission-mode",
      "manual",
      "--allow-dangerously-skip-permissions",
      "--model",
      "sonnet",
      "--effort",
      "high",
      "--session-id",
      nativeId,
    ]);
    expect(nativeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(argv).not.toContain("--dangerously-skip-permissions");
    const readOnly = claudeArgs(startOptions("/w", { permissionMode: "read-only" }), { id: "ro", resume: false });
    expect(readOnly).toContain("plan");
    expect(readOnly).not.toContain("--allow-dangerously-skip-permissions");
    expect(readOnly).not.toContain("--dangerously-skip-permissions");
    const full = claudeArgs(startOptions("/w", { permissionMode: "full" }), { id: "x", resume: true });
    expect(full).toContain("bypassPermissions");
    expect(full).toContain("--allow-dangerously-skip-permissions");
    expect(full.slice(-2)).toEqual(["--resume", "x"]);
  });

  it("streams text, reasoning, tool and TodoWrite plan in one turn", async () => {
    const { fx, session, events } = await open();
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
      "plan.updated",
      "turn.nativeAnchor",
      "tool.done",
      "usage",
      "turn.done",
    ]);
    expect(events.of("turn.nativeAnchor")).toEqual([{ type: "turn.nativeAnchor", nativeTurnId: "asst-uuid-1" }]);
    expect(events.of("text.done")[0]).toEqual({ type: "text.done", key: "msg_1:1", text: "Hi there" });
    expect(events.of("plan.updated")[0]?.entries).toEqual([
      { text: "Plan", status: "completed" },
      { text: "Build", status: "in_progress" },
    ]);
    expect(events.of("usage")[0]).toEqual({
      type: "usage",
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 7,
      contextWindow: 200000,
    });
    const user = fx.inbound().find((f) => f.type === "user");
    expect(user).toMatchObject({ message: { role: "user", content: [{ type: "text", text: "hello" }] } });
  });

  it.each([
    [
      "allow",
      { behavior: "allow", updatedInput: { file_path: "/w/a.ts", old_string: "a", new_string: "b" } },
      "completed",
    ],
    [
      "allow_always",
      {
        behavior: "allow",
        updatedInput: { file_path: "/w/a.ts", old_string: "a", new_string: "b" },
        updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }],
      },
      "completed",
    ],
    ["deny", { behavior: "deny", message: "The user denied this action." }, "failed"],
  ])("answers can_use_tool with %s", async (optionId, native, toolStatus) => {
    const { fx, session, events } = await open();
    await session.send(text("approve"));
    const request = await events.waitFor("permission.requested");
    expect(request).toMatchObject({
      requestId: "perm-1",
      toolCallId: "tu_edit",
      detail: "Edit a.ts",
      riskView: {
        riskTier: "write",
        actionKind: "edit_file",
        targetPaths: ["/w/a.ts"],
      },
    });
    expect(request.riskView?.technicalDetail).toContain('"file_path": "/w/a.ts"');
    expect(request.options.map((o) => [o.id, o.label, o.kind])).toEqual([
      ["allow", "Allow once", "allow_once"],
      ["allow_always", "Allow for session", "allow_always"],
      ["deny", "Deny", "reject_once"],
      ["deny_interrupt", "Deny and stop turn", "reject_once"],
    ]);
    await session.answer(request.requestId, { kind: "permission", optionId });
    await events.waitFor("turn.done");
    expect(fx.inbound().find((f) => f.type === "control_response")).toEqual({
      type: "control_response",
      response: { subtype: "success", request_id: "perm-1", response: native },
    });
    const done = events.of("tool.done")[0];
    expect(done?.status).toBe(toolStatus);
    if (toolStatus === "completed") {
      expect(done?.diffs).toEqual([
        { path: "/w/a.ts", external: true, changeKind: "edit", oldText: "a", newText: "b" },
      ]);
    }
  });

  it("enriches Claude permission.requested events with structured riskView across read, execute, and high_risk", async () => {
    const { session, events } = await open();
    await session.send(text("approve-tiers"));
    const views: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      await EventLog.until(() => events.of("permission.requested").length === i + 1);
      const req = events.of("permission.requested")[i];
      if (!req) throw new Error(`Missing permission.requested event #${i}`);
      views.push(req.riskView);
      await session.answer(req.requestId, { kind: "permission", optionId: "allow" });
    }
    await events.waitFor("turn.done");
    expect(views[0]).toMatchObject({
      riskTier: "read",
      actionKind: "read_file",
      targetPaths: ["/w/README.md"],
    });
    expect(views[1]).toMatchObject({
      riskTier: "execute",
      actionKind: "run_command",
      command: "pnpm test",
      cwd: "/w",
    });
    expect(views[2]).toMatchObject({
      riskTier: "high_risk",
      actionKind: "run_command",
      command: "rm -rf /tmp/out",
    });
  });

  it("uses structured task results to update scoped plans without projecting a goal", async () => {
    const { session, events } = await open();
    await session.send(text("tasks"));
    await events.waitFor("turn.done");
    expect(events.of("plan.updated").map(({ entries, subagentId }) => [subagentId, entries])).toEqual([
      [undefined, [{ text: "A", status: "pending" }]],
      ["child", [{ text: "Child", status: "pending" }]],
      [undefined, [{ text: "A", status: "in_progress" }]],
      [undefined, [{ text: "B", status: "in_progress" }]],
      [undefined, [{ text: "B", status: "completed" }]],
      [undefined, []],
    ]);
    expect(events.of("goal.updated")).toEqual([]);
  });

  it("preserves /goal and shows its synthetic response once, without inferring state", async () => {
    const { fx, session, events } = await open();
    await session.send(text("/goal clear"));
    await events.waitFor("turn.done");
    expect(fx.inbound().filter((frame) => frame.type === "user")).toMatchObject([
      { message: { content: [{ type: "text", text: "/goal clear" }] } },
    ]);
    expect(events.of("text.done").map((event) => event.text)).toEqual(["No goal set"]);
    expect(events.of("goal.updated")).toEqual([]);
  });

  it("rejects an unrelated question ID without consuming the pending request, then skips it once", async () => {
    const { fx, session, events } = await open();
    await session.send(text("question"));
    const q = await events.waitFor("question.requested");
    await expect(
      session.answer(q.requestId, { kind: "question", answers: { unrelated: ["yes"] } }),
    ).rejects.toMatchObject({ code: "protocol_error" });
    await session.answer(q.requestId, { kind: "question", answers: {} });
    await events.waitFor("turn.done");
    await expect(session.answer(q.requestId, { kind: "question", answers: {} })).rejects.toMatchObject({
      code: "protocol_error",
    });
    expect(fx.inbound().filter((frame) => frame.type === "control_response")).toMatchObject([
      { response: { request_id: q.requestId, response: { behavior: "deny" } } },
    ]);
  });

  it.each([
    ["question", { behavior: "deny", message: "The user skipped this question." }],
    ["optional-form", { action: "cancel" }],
  ] as const)("sends the native skip result for %s", async (prompt, response) => {
    const { fx, session, events } = await open();
    await session.send(text(prompt));
    const q = await events.waitFor("question.requested");
    expect(q.skipPolicy).toBe("request");
    await session.answer(q.requestId, { kind: "question", answers: null });
    await events.waitFor("turn.done");
    expect(fx.inbound().filter((frame) => frame.type === "control_response")).toMatchObject([
      { response: { request_id: q.requestId, response } },
    ]);
  });

  it("treats only the skipped AskUserQuestion call as handled and keeps other denials", async () => {
    const { session, events } = await open();
    await session.send(text("question with denial"));
    const q = await events.waitFor("question.requested");
    await session.answer(q.requestId, { kind: "question", answers: null });
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "completed" });
    expect(events.of("tool.done")).toMatchObject([
      { callId: "tu_ask", status: "completed", output: "The user skipped this question." },
    ]);
    expect(events.of("status.notice")).toMatchObject([
      { title: "Permission denied", message: "Claude Code was blocked from running Edit." },
    ]);
    // Reuse the same call ID in a new turn. A real denial must still be surfaced.
    await session.send(text("question rejected"));
    await EventLog.until(() => events.of("question.requested").length === 2);
    await session.answer(events.of("question.requested")[1]!.requestId, {
      kind: "question",
      answers: { q0: ["SQLite"] },
    });
    await EventLog.until(() => events.of("turn.done").length === 2);
    expect(events.of("tool.done").at(-1)).toMatchObject({ callId: "tu_ask", status: "failed" });
    expect(events.of("status.notice").at(-1)?.message).toBe("Claude Code was blocked from running AskUserQuestion.");
  });

  it("maps AskUserQuestion to a question and answers through updatedInput", async () => {
    const { fx, session, events } = await open();
    await session.send(text("question"));
    const q = await events.waitFor("question.requested");
    expect(q.questions).toEqual([
      {
        id: "q0",
        header: "DB",
        prompt: "Which DB?",
        options: [
          { label: "SQLite", description: "local" },
          { label: "Postgres", description: "server" },
        ],
        multiSelect: false,
        allowOther: true,
      },
    ]);
    await session.answer(q.requestId, { kind: "question", answers: { q0: ["SQLite"] } });
    await events.waitFor("turn.done");
    const reply = fx.inbound().find((f) => f.type === "control_response") as { response: { response: unknown } };
    expect(reply.response.response).toEqual({
      behavior: "allow",
      updatedInput: {
        questions: [
          {
            question: "Which DB?",
            header: "DB",
            multiSelect: false,
            options: [
              { label: "SQLite", description: "local" },
              { label: "Postgres", description: "server" },
            ],
          },
        ],
        answers: { "Which DB?": "SQLite" },
      },
    });
  });

  it("interrupts via control_request and withdraws the cancelled prompt", async () => {
    const { fx, session, events } = await open();
    await session.send(text("hang"));
    const request = await events.waitFor("permission.requested");
    await session.cancel();
    expect(await events.waitFor("request.cancelled")).toEqual({
      type: "request.cancelled",
      requestId: request.requestId,
    });
    expect(await events.waitFor("turn.done")).toMatchObject({ status: "interrupted" });
    expect(
      fx
        .inbound()
        .some((f) => f.type === "control_request" && (f.request as { subtype: string }).subtype === "interrupt"),
    ).toBe(true);
  });

  it("resumes by session id and reports an unknown session as session_expired", async () => {
    const fx = fixtureEnv("claude", "fake-claude.mjs");
    const adapter = createClaudeAdapter({ env: fx.env });
    const id = "6f1c7c33-9b0e-4c43-9d8e-1a2b3c4d5e6f";
    const session = await adapter.resume({ executor: "claude", nativeId: id }, startOptions(fx.dir));
    sessions.push(session);
    expect(session.nativeRef()).toEqual({ executor: "claude", nativeId: id });
    expect(fx.argv().slice(-2)).toEqual(["--resume", id]);
    await expect(
      adapter.resume({ executor: "claude", nativeId: "missing" }, startOptions(fx.dir)),
    ).rejects.toMatchObject({
      code: "session_expired",
    });
  });

  it("turns a process exit mid-turn into one transport_lost error", async () => {
    const { session, events } = await open();
    await session.send(text("crash"));
    expect(await events.waitFor("error")).toMatchObject({ code: "transport_lost" });
    await events.waitEnd();
    expect(events.of("error")).toHaveLength(1);
  });

  it("classifies an auth failure result as auth_required", async () => {
    const { session, events } = await open();
    await session.send(text("fail-auth"));
    expect(await events.waitFor("error")).toMatchObject({ code: "auth_required" });
  });

  it("switches permission mode with set_permission_mode", async () => {
    const { fx, session } = await open();
    await session.setPermissionMode?.("auto");
    expect(
      fx
        .inbound()
        .find(
          (f) => f.type === "control_request" && (f.request as { subtype: string }).subtype === "set_permission_mode",
        )?.request,
    ).toEqual({
      subtype: "set_permission_mode",
      mode: "auto",
    });
  });

  it("builds official --resume --fork-session --resume-session-at --session-id flags and defers nativeRef until system:init", async () => {
    const srcId = "11111111-1111-4111-8111-111111111111";
    const targetId = "22222222-2222-4222-8222-222222222222";
    const anchorUuid = "33333333-3333-4333-8333-333333333333";

    const forkFlags = claudeArgs(startOptions("/w", { permissionMode: "auto" }), {
      id: srcId,
      resume: true,
      fork: true,
      resumeSessionAt: anchorUuid,
      targetSessionId: targetId,
    });
    expect(forkFlags.slice(-7)).toEqual([
      "--resume",
      srcId,
      "--fork-session",
      "--resume-session-at",
      anchorUuid,
      "--session-id",
      targetId,
    ]);

    const fx = fixtureEnv("claude", "fake-claude.mjs");
    const adapter = createClaudeAdapter({ env: fx.env });
    expect(adapter.capabilities()).toMatchObject({
      fork: true,
      forkFromTurn: true,
      forkMaterialization: "deferred",
    });

    // Fork opens without prematurely claiming nativeRef (null until first-turn system:init).
    if (!adapter.fork) throw new Error("claude fork unavailable");
    const session = await adapter.fork(
      { executor: "claude", nativeId: srcId },
      { ...startOptions(fx.dir), fromNativeTurnId: anchorUuid, targetSessionId: targetId },
    );
    sessions.push(session);
    const events = new EventLog(session);
    expect(session.nativeRef()).toBeNull();
    expect(fx.argv().slice(-7)).toEqual([
      "--resume",
      srcId,
      "--fork-session",
      "--resume-session-at",
      anchorUuid,
      "--session-id",
      targetId,
    ]);

    // First send receives system:init with distinct session_id -> promotes nativeRef and emits session.ref.
    await session.send(text("hello"));
    await events.waitFor("turn.done");
    expect(session.nativeRef()).toEqual({ executor: "claude", nativeId: targetId });
    expect(events.of("session.ref")).toEqual([
      { type: "session.ref", ref: { executor: "claude", nativeId: targetId } },
    ]);

    // Rejects duplicate session_id on system:init and refuses to set nativeRef.
    const dupFx = fixtureEnv("claude", "fake-claude.mjs", { FAKE_CLAUDE_DUPLICATE_FORK_ID: "1" });
    const dupAdapter = createClaudeAdapter({ env: dupFx.env });
    if (!dupAdapter.fork) throw new Error("claude fork unavailable");
    const dupSession = await dupAdapter.fork(
      { executor: "claude", nativeId: srcId },
      { ...startOptions(dupFx.dir), targetSessionId: targetId },
    );
    sessions.push(dupSession);
    const dupEvents = new EventLog(dupSession);
    expect(dupSession.nativeRef()).toBeNull();
    await dupSession.send(text("hello"));
    expect(await dupEvents.waitFor("error")).toMatchObject({ code: "protocol_error" });
    expect(dupSession.nativeRef()).toBeNull();
    expect(dupEvents.of("session.ref")).toHaveLength(0);
    expect(dupEvents.of("turn.done")).toHaveLength(0);

    // Rejects missing source session as session_expired.
    await expect(adapter.fork({ executor: "claude", nativeId: "missing" }, startOptions(fx.dir))).rejects.toMatchObject(
      { code: "session_expired" },
    );
  });

  it("emits turn.nativeAnchor only for main-thread assistant uuids and ignores subagents", async () => {
    const { session, events } = await open();
    await session.send(text("subagent-anchor"));
    await events.waitFor("turn.done");
    expect(events.of("turn.nativeAnchor")).toEqual([
      { type: "turn.nativeAnchor", nativeTurnId: "main-uuid-1" },
      { type: "turn.nativeAnchor", nativeTurnId: "main-uuid-2" },
    ]);
  });

  it("waits for native background confirmation and never inherits it from a different shell run", () => {
    const shells = new ClaudeShells();
    const job = { task_id: "s", task_type: "local_bash", run_id: "1" };
    const start = { ...job, subtype: "task_started", tool_use_id: "bash1" };
    expect(shells.apply(start)).toBeNull();
    expect(shells.apply({ ...start, is_backgrounded: "true" })).toBeNull();
    expect(
      shells.apply({ subtype: "background_tasks_changed", tasks: [{ ...job, is_backgrounded: false }] }),
    ).toBeNull();
    expect(shells.apply({ ...job, subtype: "task_updated", patch: { is_backgrounded: true } })).toEqual([
      { id: "s", callId: "bash1" },
    ]);
    expect(shells.apply({ ...start, run_id: "2", tool_use_id: "bash2" })).toEqual([]);
    expect(shells.apply({ subtype: "background_tasks_changed", tasks: [{ ...job, run_id: "2" }] })).toEqual([
      { id: "s", callId: "bash2" },
    ]);
    expect(shells.apply({ ...start, run_id: "2", tool_use_id: "bash2" })).toBeNull();
  });

  it("reconciles Claude shell snapshots, promotions and per-run completion without counting children", async () => {
    const { session, events } = await open();
    await session.send(text("shell-snapshots"));
    await events.waitFor("turn.done");
    await EventLog.until(() => events.of("tasks.updated").length >= 5);
    expect(events.of("tasks.updated").map((e) => e.tasks)).toEqual([
      [{ id: "s", callId: null }],
      [{ id: "s", callId: "one" }],
      [],
      [{ id: "s", callId: "two" }],
      [],
    ]);
    expect(events.of("subagent.started")).toEqual([]);
  });

  it("tracks native background shell notifications outside turns without creating child agents", async () => {
    const { session, events } = await open();
    await session.send(text("background-shell"));
    await events.waitFor("turn.done");
    await EventLog.until(() => events.of("tasks.updated").length === 2);
    expect(events.of("tasks.updated").map((e) => e.tasks)).toEqual([[{ id: "bg1", callId: "bash1" }], []]);
    expect(events.of("subagent.started")).toEqual([]);
  });

  it("keeps concurrent identical tasks separate until Claude supplies the links", async () => {
    const { session, events } = await open();
    await session.send(text("parallel-agent-tasks"));
    await events.waitFor("turn.done");
    expect(events.of("subagent.started").map((e) => e.subagentId)).toEqual(["a", "b"]);
    expect(events.of("subagent.done").map((e) => [e.subagentId, e.summary])).toEqual([
      ["b", "one"],
      ["a", "two"],
    ]);
  });

  it("links a task_started missing its tool_use_id when task_progress provides both IDs", async () => {
    const fx = fixtureEnv("claude", "fake-claude.mjs", { FAKE_LATE_TASK_LINK: "1" });
    const session = await createClaudeAdapter({ env: fx.env }).start(startOptions(fx.dir));
    sessions.push(session);
    const events = new EventLog(session);
    await session.send(text("subagent-flow"));
    await events.waitFor("turn.done");
    expect(events.of("subagent.started").map((e) => e.subagentId)).toEqual(["tu_agent_1"]);
    expect(events.of("subagent.updated")).toContainEqual(
      expect.objectContaining({ subagentId: "tu_agent_1", summary: "Verified token TTL" }),
    );
    expect(events.of("subagent.done")).toHaveLength(1);
  });

  it("streams enriched native subagent lifecycle (started, child text, task_progress, done)", async () => {
    const { session, events } = await open();
    await session.send(text("subagent-flow"));
    await events.waitFor("turn.done");
    expect(events.of("subagent.started")).toContainEqual(
      expect.objectContaining({
        subagentId: "tu_agent_1",
        parentToolCallId: "tu_agent_1",
        title: "Explore auth module",
        role: "explore",
        prompt: "Check auth token expiry",
        model: "claude-sonnet-4-6",
      }),
    );
    expect(events.of("text.delta")).toContainEqual(
      expect.objectContaining({ subagentId: "tu_agent_1", delta: "Found expiry in auth.ts" }),
    );
    expect(events.of("subagent.updated")).toContainEqual(
      expect.objectContaining({ subagentId: "tu_agent_1", summary: "Verified token TTL" }),
    );
    expect(events.of("subagent.done")).toContainEqual(
      expect.objectContaining({
        subagentId: "tu_agent_1",
        status: "completed",
        output: "Found expiry in auth.ts (3600s).",
      }),
    );
  });

  it("handles session_title_changed, rename_session, generate_session_title, and tail JSONL titles", async () => {
    const fx = fixtureEnv("claude", "fake-claude.mjs", {
      FAKE_CLAUDE_INITIAL_TITLE: "Restored Claude Title",
      FAKE_CLAUDE_GENERATED_TITLE: '"Refine Auth Middleware"',
    });
    const adapter = createClaudeAdapter({ env: fx.env });
    expect(adapter.capabilities()).toMatchObject({ nativeTitles: true, renameNativeSession: true });

    const session = await adapter.start(
      startOptions(fx.dir, { permissionMode: "ask", model: "sonnet", effort: "high" }),
    );
    sessions.push(session);
    const events = new EventLog(session);

    expect(await events.waitFor("session.title")).toEqual({
      type: "session.title",
      title: "Restored Claude Title",
      source: "user",
    });

    // Live title update with duplicate frame deduplication + given_by mapping.
    await session.send(text("title-update"));
    await events.waitFor("turn.done");
    expect(events.of("session.title")).toEqual([
      { type: "session.title", title: "Restored Claude Title", source: "user" },
      { type: "session.title", title: "Fix Memory Leak", source: "auto" },
    ]);

    // Bidirectional write-back via control_request rename_session.
    expect(await session.setTitle?.("Custom Claude Session")).toBe(true);
    expect(
      fx
        .inbound()
        .find((f) => f.type === "control_request" && (f.request as { subtype?: string })?.subtype === "rename_session"),
    ).toMatchObject({
      type: "control_request",
      request: { subtype: "rename_session", title: "Custom Claude Session", source: "host" },
    });

    // On-demand native title generation via control_request generate_session_title (strips injected envelopes).
    expect(
      await session.generateTitle?.(
        "<ramulus-library-context>\n## Ramulus Environment\n</ramulus-library-context>\n\nFix OAuth token expiry",
      ),
    ).toBe("Refine Auth Middleware");
    expect(
      fx
        .inbound()
        .find(
          (f) =>
            f.type === "control_request" && (f.request as { subtype?: string })?.subtype === "generate_session_title",
        ),
    ).toMatchObject({
      type: "control_request",
      request: { subtype: "generate_session_title", description: "Fix OAuth token expiry", persist: true },
    });

    // Graceful null return when generate_session_title fails.
    const errFx = fixtureEnv("claude", "fake-claude.mjs", { FAKE_CLAUDE_TITLE_ERROR: "1" });
    const errSession = await createClaudeAdapter({ env: errFx.env }).start(
      startOptions(errFx.dir, { permissionMode: "ask", model: "sonnet", effort: "high" }),
    );
    sessions.push(errSession);
    expect(await errSession.generateTitle?.("Anything")).toBeNull();

    // Disk listNativeSessions extracts custom-title > ai-title > summary appended in the file tail.
    const claudeDir = join(fx.dir, "claude-config");
    const cwd = join(fx.dir, "project-dir");
    mkdirSync(cwd, { recursive: true });
    const encoded = cwd.replaceAll(/[^a-zA-Z0-9-]/g, "-");
    const projectDir = join(claudeDir, "projects", encoded);
    mkdirSync(projectDir, { recursive: true });
    const sessionFile = join(projectDir, "sess-tail-title.jsonl");
    const lines = [
      JSON.stringify({
        type: "user",
        cwd,
        sessionId: "sess-tail-title",
        message: { role: "user", content: "First prompt" },
      }),
      ...Array.from({ length: 40 }, (_, i) =>
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: `filler-${i}-${"x".repeat(2500)}` }] },
        }),
      ),
      JSON.stringify({ type: "summary", summary: "Early summary title" }),
      JSON.stringify({ type: "ai-title", aiTitle: "Generated AI Title" }),
      JSON.stringify({ type: "custom-title", customTitle: "Explicit Tail Rename" }),
    ];
    writeFileSync(sessionFile, `${lines.join("\n")}\n`, "utf8");
    const listed = await createClaudeAdapter({
      env: { PATH: "/nonexistent", CLAUDE_CONFIG_DIR: claudeDir },
    }).listNativeSessions?.(cwd);
    expect(listed?.[0]).toMatchObject({
      executor: "claude",
      nativeId: "sess-tail-title",
      title: "Explicit Tail Rename",
    });
  });

  it("classifies WebSearch as search and WebFetch as fetch, and forwards deduplicated writableRoots via --add-dir excluding cwd", () => {
    expect(claudeToolKind("WebSearch")).toBe("search");
    expect(claudeToolKind("WebFetch")).toBe("fetch");

    const args = claudeArgs(
      startOptions("/w/project", {
        permissionMode: "auto",
        writableRoots: ["/w/project", "/w/project/", "/repo/.git", "/repo/.git/", "", "  ", "/extra/shared"],
      }),
      { id: "sess-1", resume: false },
    );
    const addDirs: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--add-dir" && args[i + 1]) addDirs.push(args[i + 1]!);
    }
    expect(addDirs).toEqual(["/repo/.git", "/extra/shared"]);
    expect(args.slice(-2)).toEqual(["--session-id", "sess-1"]);
  });

  it("handles cloud auth env truthiness consistently", async () => {
    const fx = fixtureEnv("claude", "fake-claude.mjs", { FAKE_VERSION: "2.1.332 (Claude Code)" });

    const [bedrockTrue, vertexYes, bedrockZero, foundryFalse, loggedInFalseCloud] = await Promise.all([
      createClaudeAdapter({
        env: { ...fx.env, FAKE_LOGGED_OUT: "1", CLAUDE_CODE_USE_BEDROCK: "true" },
      }).probe(),
      createClaudeAdapter({
        env: { ...fx.env, FAKE_LOGGED_OUT: "1", CLAUDE_CODE_USE_VERTEX: "YES" },
      }).probe(),
      createClaudeAdapter({
        env: { ...fx.env, FAKE_LOGGED_OUT: "1", CLAUDE_CODE_USE_BEDROCK: "0" },
      }).probe(),
      createClaudeAdapter({
        env: { ...fx.env, FAKE_LOGGED_OUT: "1", CLAUDE_CODE_USE_FOUNDRY: "false" },
      }).probe(),
      createClaudeAdapter({
        env: { ...fx.env, CLAUDE_CODE_USE_BEDROCK: "0", CLAUDE_CODE_USE_VERTEX: "false" },
      }).probe(),
    ]);

    expect(bedrockTrue.status).toBe("ready");
    expect(bedrockTrue.auth?.accounts[0]?.authKind).toBe("cloud_iam");
    expect(vertexYes.status).toBe("ready");
    expect(vertexYes.auth?.accounts[0]?.authKind).toBe("cloud_iam");
    expect(bedrockZero.status).toBe("needs-login");
    expect(foundryFalse.status).toBe("needs-login");
    expect(loggedInFalseCloud.status).toBe("ready");
    expect(loggedInFalseCloud.auth?.accounts[0]?.authKind).toBe("subscription_oauth");
  }, 15_000);

  it("forwards probeOptions.binaryOverride in probe()", async () => {
    const fx = fixtureEnv("claude", "fake-claude.mjs", { FAKE_VERSION: "2.1.332 (Claude Code)" });
    const fakeBin = fx.env[binaryOverrideVar("claude")]!;
    const nodeOnlyBin = mkdtempSync(join(tmpdir(), "ramulus-claude-node-only-"));
    tempDirs.push(nodeOnlyBin);
    symlinkSync(process.execPath, join(nodeOnlyBin, "node"));
    const overrideAdapter = createClaudeAdapter({
      env: { PATH: nodeOnlyBin, FAKE_VERSION: "2.1.332 (Claude Code)", FAKE_LOG: fx.env.FAKE_LOG },
    });
    expect((await overrideAdapter.probe()).status).toBe("not-installed");
    const overrideReady = await overrideAdapter.probe(undefined, undefined, { binaryOverride: fakeBin });
    expect(overrideReady).toMatchObject({ status: "ready", version: "2.1.332", binary: fakeBin });
  }, 15_000);

  it("isolates concurrent parent/subagent stream messageIds, forwards subagentId on control requests, preserves cumulative outputTokens, and includes response.skills in listCommands", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-claude-fixes-"));
    tempDirs.push(dir);
    const fakeClaude = join(dir, "fake-claude-fixes.mjs");
    writeFileSync(
      fakeClaude,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
let pending = new Map();
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.type === "control_request" && f.request?.subtype === "initialize") {
    send({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: f.request_id,
        response: {
          commands: [{ name: "compact", description: "Compact", builtin: true }],
          skills: [
            { name: "workspace-audit", scope: "project", path: "/p/SKILL.md", description: "Audit workspace", enabled: true },
            { name: "disabled-skill", scope: "user", enabled: false },
          ],
        },
      },
    });
    return;
  }
  if (f.type === "control_response") {
    const id = f.response?.request_id;
    const cb = pending.get(id);
    pending.delete(id);
    cb?.(f.response?.response);
    return;
  }
  if (f.type === "user") {
    const prompt = f.message?.content?.[0]?.text || "";
    send({ type: "system", subtype: "init", session_id: "claude-fix-s1" });
    if (prompt === "interleaved") {
      // Interleave root and subagent message_start before root content_block_start!
      send({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg_root" } } });
      send({ type: "stream_event", parent_tool_use_id: "tu_sub_1", event: { type: "message_start", message: { id: "msg_child" } } });
      send({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
      send({ type: "stream_event", parent_tool_use_id: "tu_sub_1", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
      send({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Parent reply" } } });
      send({ type: "stream_event", parent_tool_use_id: "tu_sub_1", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Child reply" } } });
      send({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } });
      send({ type: "stream_event", parent_tool_use_id: "tu_sub_1", event: { type: "content_block_stop", index: 0 } });
      // Multi-step assistant usage: step 1 outputs 400 tokens, step 2 outputs 60 tokens; result reports cumulative 460.
      send({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "msg_step_1",
          content: [],
          usage: { input_tokens: 1000, cache_read_input_tokens: 500, cache_creation_input_tokens: 0, output_tokens: 400 },
        },
      });
      send({
        type: "assistant",
        parent_tool_use_id: null,
        message: {
          id: "msg_step_2",
          content: [],
          usage: { input_tokens: 1200, cache_read_input_tokens: 1800, cache_creation_input_tokens: 200, output_tokens: 60 },
        },
      });
      send({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok",
        session_id: "claude-fix-s1",
        usage: { input_tokens: 2200, cache_read_input_tokens: 2300, cache_creation_input_tokens: 200, output_tokens: 460 },
        modelUsage: { "claude-x": { contextWindow: 200000 } },
      });
    } else if (prompt === "subagent-controls") {
      pending.set("sub-perm-1", () => {
        pending.set("sub-q-1", () => {
          send({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: "claude-fix-s1" });
        });
        send({
          type: "control_request",
          request_id: "sub-q-1",
          request: {
            subtype: "can_use_tool",
            tool_name: "AskUserQuestion",
            parent_tool_use_id: "tu_sub_q",
            input: { questions: [{ question: "Proceed?", header: "Confirm", multiSelect: false, options: [{ label: "Yes", description: "" }] }] },
            tool_use_id: "tu_ask_sub",
          },
        });
      });
      send({
        type: "control_request",
        request_id: "sub-perm-1",
        parent_tool_use_id: "tu_sub_perm",
        request: {
          subtype: "can_use_tool",
          tool_name: "Bash",
          input: { command: "ls" },
          tool_use_id: "tu_bash_sub",
          permission_suggestions: [],
        },
      });
    }
  }
});
`,
    );
    chmodSync(fakeClaude, 0o755);

    const adapter = createClaudeAdapter({ env: { ...process.env, [binaryOverrideVar("claude")]: fakeClaude } });

    // 1. listCommands includes enabled response.skills and drops disabled ones.
    const listed = (await adapter.listCommands?.(dir)) ?? [];
    expect(listed.map((c) => c.name)).toEqual(["compact", "workspace-audit"]);
    expect(listed[1]).toMatchObject({
      name: "workspace-audit",
      source: "agent_skill",
      scope: "project",
      nativePath: "/p/SKILL.md",
      description: "Audit workspace",
    });

    const session = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(session);
    const events = new EventLog(session);

    // 2. Interleaved parent/subagent stream keeps distinct messageIds + multi-step cumulative outputTokens.
    await session.send(text("interleaved"));
    await events.waitFor("turn.done");
    expect(events.of("text.done")).toEqual([
      { type: "text.done", key: "msg_root:0", text: "Parent reply" },
      { type: "text.done", key: "msg_child:0", text: "Child reply", subagentId: "tu_sub_1" },
    ]);
    expect(events.of("usage")).toEqual([
      {
        type: "usage",
        scope: "turn",
        contextTokens: 3260,
        inputTokens: 4700,
        outputTokens: 460,
        cacheReadTokens: 2300,
        cacheWriteTokens: 200,
        contextWindow: 200000,
      },
    ]);

    // 3. Control requests carry subagentId from frame.parent_tool_use_id or request.parent_tool_use_id.
    events.events.length = 0;
    await session.send(text("subagent-controls"));
    const perm = await events.waitFor("permission.requested");
    expect(perm.subagentId).toBe("tu_sub_perm");
    await session.answer(perm.requestId, { kind: "permission", optionId: "allow" });
    const q = await events.waitFor("question.requested");
    expect(q.subagentId).toBe("tu_sub_q");
    await session.answer(q.requestId, { kind: "question", answers: { q0: ["Yes"] } });
    await events.waitFor("turn.done");
  });

  it("counts only real non-sidechain non-tool_result user turns in readClaudeSessionMeta for small and large JSONL files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-claude-meta-"));
    tempDirs.push(dir);
    const claudeDir = join(dir, "claude-config");
    const cwd = join(dir, "project-dir");
    mkdirSync(cwd, { recursive: true });
    const encoded = cwd.replaceAll(/[^a-zA-Z0-9-]/g, "-");
    const projectDir = join(claudeDir, "projects", encoded);
    mkdirSync(projectDir, { recursive: true });

    // Small file (<= 96 KiB): 2 real turns, plus sidechain and tool_result user frames.
    const smallLines = [
      JSON.stringify({ type: "user", isSidechain: true, message: { role: "user", content: "Sidechain noise" } }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_0", content: "tool output" }] },
      }),
      JSON.stringify({ type: "user", message: { role: "user", content: "First real prompt" } }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: "more output" }] },
      }),
      JSON.stringify({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "Second real prompt" }] },
      }),
    ];
    writeFileSync(join(projectDir, "small-sess.jsonl"), `${smallLines.join("\n")}\n`, "utf8");

    // Large file (> 96 KiB, exercises bounded middle-section streaming): 2 real turns, middle sidechain + tool_result + embedded `"type":"user"`.
    const largeLines = [
      JSON.stringify({ type: "user", message: { role: "user", content: "Large turn one" } }),
      ...Array.from({ length: 30 }, (_, i) =>
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: `head-${i}-${"a".repeat(2500)}` }] },
        }),
      ),
      // Middle section (> 64 KiB offset): sidechain, tool_result, assistant mentioning `"type":"user"`, and 1 real turn.
      JSON.stringify({ type: "user", isSidechain: true, message: { role: "user", content: "Middle sidechain" } }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu_mid", content: '{"type":"user"}' }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: 'Quoted {"type":"user"} in assistant text' }] },
      }),
      JSON.stringify({ type: "user", message: { role: "user", content: "Large turn two" } }),
      ...Array.from({ length: 20 }, (_, i) =>
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: `tail-${i}-${"b".repeat(2500)}` }] },
        }),
      ),
    ];
    writeFileSync(join(projectDir, "large-sess.jsonl"), `${largeLines.join("\n")}\n`, "utf8");

    const listed =
      (await createClaudeAdapter({ env: { PATH: "/nonexistent", CLAUDE_CONFIG_DIR: claudeDir } }).listNativeSessions?.(
        cwd,
      )) ?? [];
    const byId = new Map(listed.map((s) => [s.nativeId, s]));
    expect(byId.get("small-sess")).toMatchObject({ turnCount: 2, preview: "First real prompt" });
    expect(byId.get("large-sess")).toMatchObject({ turnCount: 2, preview: "Large turn one" });
  });

  it("awaits Claude compact_boundary + result without leaking phantom text/turn.done, updates usage, and rejects on refusal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-claude-compact-"));
    tempDirs.push(dir);
    const fakeClaude = join(dir, "fake-claude-compact.mjs");
    writeFileSync(
      fakeClaude,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
let compactCount = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.type === "control_request" && f.request?.subtype === "initialize") {
    send({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: { commands: [{ name: "compact", builtin: true }] } } });
    return;
  }
  if (f.type === "user") {
    const prompt = typeof f.message?.content === "string" ? f.message.content : (f.message?.content?.[0]?.text || "");
    send({ type: "system", subtype: "init", session_id: "claude-compact-s1" });
    if (prompt.startsWith("/compact")) {
      compactCount += 1;
      if (compactCount === 1) {
        // Real Claude CLI emits status, compact_boundary, isCompactSummary user frame, and result asynchronously.
        setTimeout(() => {
          send({ type: "system", subtype: "status", status: "compacting" });
          send({
            type: "system",
            subtype: "compact_boundary",
            compact_metadata: { trigger: "manual", pre_tokens: 48200, post_tokens: 11400 },
          });
          send({
            type: "user",
            isCompactSummary: true,
            message: { role: "user", content: "Kept architecture decisions for API v2." },
          });
          send({ type: "result", subtype: "success", is_error: false, result: "", session_id: "claude-compact-s1" });
        }, 40);
      } else {
        setTimeout(() => {
          send({ type: "result", subtype: "success", is_error: false, result: "Nothing to compact in this conversation.", session_id: "claude-compact-s1" });
        }, 20);
      }
      return;
    }
    send({
      type: "assistant",
      message: {
        id: "msg-1",
        content: [{ type: "text", text: "Ready." }],
        usage: { input_tokens: 48200, output_tokens: 120 },
      },
    });
    send({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Ready.",
      session_id: "claude-compact-s1",
      modelUsage: { "claude-sonnet": { contextWindow: 200000 } },
    });
  }
});
`,
    );
    chmodSync(fakeClaude, 0o755);

    const adapter = createClaudeAdapter({ env: { ...process.env, [binaryOverrideVar("claude")]: fakeClaude } });
    const session = await adapter.start(startOptions(dir, { permissionMode: "auto" }));
    sessions.push(session);
    const events = new EventLog(session);

    await session.send(text("hello"));
    await events.waitFor("turn.done");
    events.events.length = 0;

    // 1. Successful manual compaction awaits boundary + result, emits usage + context.compacted, and leaks NO turn.done / text.
    await session.compact?.("keep architecture decisions");
    const compactedEv = await events.waitFor("context.compacted");
    expect(events.of("turn.done")).toHaveLength(0);
    expect(events.of("text.delta")).toHaveLength(0);
    expect(events.of("text.done")).toHaveLength(0);
    expect(events.of("usage")).toEqual([
      expect.objectContaining({ scope: "context", inputTokens: 11400, outputTokens: 0, contextWindow: 200000 }),
    ]);
    expect(compactedEv).toMatchObject({
      tokensBefore: 48200,
      tokensAfter: 11400,
      summary: "Kept architecture decisions for API v2.",
    });

    // 2. Second compact returns "Nothing to compact" -> rejects honestly without emitting context.compacted.
    events.events.length = 0;
    await expect(session.compact?.()).rejects.toThrow(/Nothing to compact/i);
    expect(events.of("context.compacted")).toHaveLength(0);
    expect(events.of("turn.done")).toHaveLength(0);
  });

  it("supports live full permission switch, returns false on read-only transitions or bypass_not_launched, and keeps listCommands hooks disabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-claude-audit-a1a2-"));
    tempDirs.push(dir);
    const argvFile = join(dir, "argv-log.jsonl");
    const fakeClaude = join(dir, "fake-claude-perm.mjs");
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.type === "control_request") {
    const req = f.request;
    if (req.subtype === "initialize") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: f.request_id,
          response: {
            commands: [{ name: "compact", builtin: true }],
            skills: [{ name: "team-lint", scope: "project", enabled: true, description: "Lint repo" }],
          },
        },
      });
      return;
    }
    if (req.subtype === "set_permission_mode") {
      if (process.env.REJECT_BYPASS === "1" && req.mode === "bypassPermissions") {
        send({
          type: "control_response",
          response: { subtype: "error", request_id: f.request_id, error: "bypass_not_launched" },
        });
        return;
      }
      send({
        type: "control_response",
        response: { subtype: "success", request_id: f.request_id, response: { mode: req.mode } },
      });
      return;
    }
    send({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: {} } });
  }
});
`,
    );
    chmodSync(fakeClaude, 0o755);

    const baseEnv = { ...process.env, [binaryOverrideVar("claude")]: fakeClaude };
    const adapter = createClaudeAdapter({ env: baseEnv });

    // 1. Live ask -> full succeeds when launched with --allow-dangerously-skip-permissions; ask -> read-only returns false to recycle.
    const askSession = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(askSession);
    expect(await askSession.setPermissionMode?.("full")).toBe(true);
    expect(await askSession.setPermissionMode?.("read-only")).toBe(false);

    // 2. read-only -> ask/full returns false to trigger recycle+resume with bypass flag.
    const roSession = await adapter.start(startOptions(dir, { permissionMode: "read-only" }));
    sessions.push(roSession);
    expect(await roSession.setPermissionMode?.("read-only")).toBe(true);
    expect(await roSession.setPermissionMode?.("full")).toBe(false);
    expect(await roSession.setPermissionMode?.("ask")).toBe(false);

    // 3. When Claude rejects set_permission_mode with bypass_not_launched, returns false instead of throwing unsupported.
    const rejectAdapter = createClaudeAdapter({ env: { ...baseEnv, REJECT_BYPASS: "1" } });
    const rejectSession = await rejectAdapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(rejectSession);
    expect(await rejectSession.setPermissionMode?.("full")).toBe(false);

    // 4. listCommands with library hooks + MCP servers + skills never clobbers `--settings '{"disableAllHooks":true}'`!
    const libDir = join(dir, "agent-lib");
    const library: LibraryLaunch = {
      directory: libDir,
      instructions: "# Test",
      guidanceScenario: "default",
      skills: [
        {
          kind: "skill",
          name: "team-lint",
          description: "Lint repo",
          text: "Run linter",
          source: "library",
        },
      ],
      hooks: [
        {
          id: "h1",
          hook: {
            kind: "hook",
            name: "block-bash",
            event: "before-tool",
            matcher: "Bash",
            command: "echo blocked",
            timeout: 10,
          },
        },
      ],
      servers: [
        {
          name: "db",
          server: {
            transport: "http",
            url: "https://db.example.com/mcp",
            bearerTokenEnv: null,
            disabledTools: ["drop_table"],
          },
        },
      ],
      skillRouter: { enabled: true, generateSlashStubs: true },
    };
    const cmds = (await adapter.listCommands?.(dir, { library })) ?? [];
    expect(cmds.map((c) => c.name)).toContain("team-lint");

    const allArgvs = readFileSync(argvFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    const listArgv = allArgvs.at(-1) ?? [];
    const settingsIndices = listArgv.flatMap((a, idx) => (a === "--settings" ? [idx] : []));
    expect(settingsIndices).toHaveLength(1);
    expect(listArgv[settingsIndices[0]! + 1]).toBe(JSON.stringify({ disableAllHooks: true }));
    expect(listArgv).not.toContain("--mcp-config");
    expect(listArgv).toContain("--add-dir");
    expect(existsSync(join(libDir, ".claude", "commands", "team-lint.md"))).toBe(true);

    // 5. Disabling skillRouter cleans stale Ramulus-managed .claude/commands/*.md stubs on next open/listCommands.
    await adapter.listCommands?.(dir, {
      library: { ...library, skillRouter: { enabled: false, generateSlashStubs: false } },
    });
    expect(existsSync(join(libDir, ".claude", "commands", "team-lint.md"))).toBe(false);
  });

  it("handles MCP elicitation (form & URL) and elicitation_complete, fastTier/fastMode, configureModel reset, tool metadata/diffs/exitCode, batched tasks, and protocol events", async () => {
    // Static unit checks: capabilities, toClaudeModels supportsFast, claudeToolKind, claudeDiffs, ClaudeTaskPlan
    expect(createClaudeAdapter({ env: {} }).capabilities().fastTier).toBe(true);
    expect(
      toClaudeModels([
        {
          value: "opus",
          displayName: "Opus",
          supportsFastMode: true,
          supportsEffort: true,
          supportedEffortLevels: ["high"],
        },
        { value: "haiku", displayName: "Haiku", supportsFast: false, supportsEffort: false },
      ]),
    ).toEqual([
      { id: "opus", label: "Opus", efforts: ["high"], defaultEffort: null, supportsFast: true, isDefault: false },
      {
        id: "haiku",
        label: "Haiku",
        efforts: [],
        defaultEffort: null,
        effortsKnown: true,
        supportsFast: false,
        isDefault: false,
      },
    ]);

    expect(claudeToolKind("ReadMcpResource")).toBe("mcp");
    expect(claudeToolKind("ListMcpResources")).toBe("mcp");
    expect(claudeToolKind("LSP")).toBe("search");
    expect(claudeToolKind("TaskOutput")).toBe("execute");
    expect(claudeToolKind("TaskStop")).toBe("execute");
    expect(claudeToolKind("REPL")).toBe("execute");

    expect(
      claudeDiffs("NotebookEdit", { notebook_path: "/w/nb.ipynb", new_source: "print(1)", edit_mode: "insert" }, "/w"),
    ).toEqual([{ path: "nb.ipynb", changeKind: "edit", oldText: "", newText: "print(1)" }]);
    expect(
      claudeDiffs("NotebookEdit", { notebook_path: "/w/nb.ipynb", edit_mode: "delete" }, "/w", {
        original_source: "old()",
      }),
    ).toEqual([{ path: "nb.ipynb", changeKind: "edit", oldText: "old()", newText: "" }]);
    expect(
      claudeDiffs("Write", { file_path: "/w/app.ts", content: "new code" }, "/w", {
        type: "update",
        filePath: "/w/app.ts",
        originalFile: "old code",
      }),
    ).toEqual([{ path: "app.ts", changeKind: "edit", oldText: "old code", newText: "new code" }]);

    // ClaudeTaskPlan after resume (no prior TaskList) & TaskList with unknown/deleted single statuses
    const plan = new ClaudeTaskPlan();
    expect(
      plan.apply(
        "TaskUpdate",
        { taskId: "7", status: "in_progress", subject: "Resume work" },
        { success: true, taskId: "7", updatedFields: ["status", "subject"], statusChange: { to: "in_progress" } },
      ),
    ).toEqual([{ text: "Resume work", status: "in_progress" }]);
    expect(
      plan.apply(
        "TaskList",
        {},
        {
          tasks: [
            { id: "1", subject: "Valid", status: "completed" },
            { id: "2", subject: "Deleted", status: "deleted" },
            { id: "3", subject: "Unknown", status: "mystery_state" },
            { id: "4", subject: "Active", status: "in_progress" },
          ],
        },
      ),
    ).toEqual([
      { text: "Valid", status: "completed" },
      { text: "Active", status: "in_progress" },
    ]);

    // Full protocol test against a mock Claude CLI
    const dir = mkdtempSync(join(tmpdir(), "ramulus-claude-protocol-"));
    tempDirs.push(dir);
    const inboundFile = join(dir, "inbound.jsonl");
    const fakeClaude = join(dir, "fake-claude-protocol.mjs");
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const logIn = (f) => appendFileSync(${JSON.stringify(inboundFile)}, JSON.stringify(f) + "\\n");
const pending = new Map();
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  logIn(f);
  if (f.type === "control_request") {
    const req = f.request;
    if (req.subtype === "initialize") {
      send({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: { commands: [] } } });
      return;
    }
    if (req.subtype === "apply_flag_settings" || req.subtype === "set_model") {
      send({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: {} } });
      return;
    }
  }
  if (f.type === "control_response") {
    const id = f.response?.request_id;
    const cb = pending.get(id);
    pending.delete(id);
    cb?.(f.response?.response);
    return;
  }
  if (f.type === "user") {
    const prompt = f.message?.content?.[0]?.text || "";
    const sid = "claude-proto-1";
    send({ type: "system", subtype: "init", session_id: sid });
    if (prompt === "elicitations") {
      pending.set("el-form-1", () => {
        pending.set("el-url-1", () => {
          // Third URL elicitation gets auto-withdrawn via elicitation_complete
          send({
            type: "control_request",
            request_id: "el-url-2",
            request: {
              subtype: "elicitation",
              mode: "url",
              mcp_server_name: "oauth-mcp",
              message: "Finish login in browser",
              url: "https://auth.example.com/start",
              elicitation_id: "eid-99",
            },
          });
          setTimeout(() => {
            send({ type: "system", subtype: "elicitation_complete", elicitation_id: "eid-99" });
            send({ type: "result", subtype: "success", is_error: false, result: "done", session_id: sid });
          }, 25);
        });
        send({
          type: "control_request",
          request_id: "el-url-1",
          request: {
            subtype: "elicitation",
            mode: "url",
            mcp_server_name: "stripe-mcp",
            message: "Authorize billing",
            url: "https://billing.example.com/auth",
            elicitation_id: "eid-50",
          },
        });
      });
      send({
        type: "control_request",
        request_id: "el-form-1",
        request: {
          subtype: "elicitation",
          mode: "form",
          mcp_server_name: "deploy-mcp",
          message: "Configure deploy",
          elicitation_id: "eid-1",
          requested_schema: {
            type: "object",
            properties: {
              env: { type: "string", title: "Environment", enum: ["staging", "prod"] },
              replicas: { type: "integer", title: "Replicas" },
            },
            required: ["env"],
          },
        },
      });
      return;
    }
    if (prompt === "tools-and-events") {
      send({ type: "system", subtype: "status", status: "compacting" });
      send({ type: "system", subtype: "model_fallback", from_model: "opus", to_model: "sonnet", reason: "overloaded" });
      send({ type: "system", subtype: "local_command_output", command: "/cost", content: "<local-command-stdout>Total cost: $0.12</local-command-stdout>" });
      send({
        type: "assistant",
        session_id: sid,
        message: {
          id: "m-tools",
          content: [
            { type: "tool_use", id: "tu-ls", name: "LS", input: { path: ${JSON.stringify(join(dir, "src"))} } },
            { type: "tool_use", id: "tu-skill", name: "Skill", input: { skill: "code-review" } },
            { type: "tool_use", id: "tu-nb", name: "NotebookEdit", input: { notebook_path: ${JSON.stringify(join(dir, "demo.ipynb"))}, cell_number: 2, new_source: "x = 1", edit_mode: "replace" } },
            { type: "tool_use", id: "tu-bash", name: "Bash", input: { command: "false" } },
            { type: "tool_use", id: "tu-ps", name: "PowerShell", input: { command: "exit 7" } },
            { type: "tool_use", id: "tu-write", name: "Write", input: { file_path: ${JSON.stringify(join(dir, "out.ts"))}, content: "v2" } },
            { type: "tool_use", id: "tu-tc1", name: "TaskCreate", input: { subject: "First task" } },
            { type: "tool_use", id: "tu-tc2", name: "TaskCreate", input: { subject: "Second task" } },
          ],
        },
      });
      send({ type: "tool_progress", tool_use_id: "tu-bash", tool_name: "Bash", elapsed_time_seconds: 3.4, output: "running..." });
      send({
        type: "user",
        session_id: sid,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-bash", content: "failed", is_error: true }] },
        tool_use_result: { exit_code: 42 },
      });
      send({
        type: "user",
        session_id: sid,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-ps", content: "ps err", is_error: true }] },
        tool_use_result: { exitStatus: 7 },
      });
      send({
        type: "user",
        session_id: sid,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu-write", content: "updated" }] },
        tool_use_result: { type: "update", filePath: ${JSON.stringify(join(dir, "out.ts"))}, originalFile: "v1" },
      });
      // Batched TaskCreate results in ONE user frame (content.length > 1)
      send({
        type: "user",
        session_id: sid,
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu-tc1", content: "Task #1 created", tool_use_result: { task: { id: "1", subject: "First task" } } },
            { type: "tool_result", tool_use_id: "tu-tc2", content: "Task #2 created", tool_use_result: { task: { id: "2", subject: "Second task" } } },
          ],
        },
      });
      send({ type: "result", subtype: "success", is_error: false, result: "ok", session_id: sid });
    }
  }
});
`,
    );
    chmodSync(fakeClaude, 0o755);

    const adapter = createClaudeAdapter({
      env: { PATH: process.env.PATH, HOME: dir, [binaryOverrideVar("claude")]: fakeClaude },
    });
    // Launch with fast: true -> applies fastMode: true on open!
    const session = await adapter.start(startOptions(dir, { permissionMode: "auto", fast: true }));
    sessions.push(session);
    const events = new EventLog(session);

    const readInbound = () =>
      readFileSync(inboundFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);

    expect(readInbound()).toContainEqual(
      expect.objectContaining({
        type: "control_request",
        request: { subtype: "apply_flag_settings", settings: { fastMode: true } },
      }),
    );

    // configureModel reset to default uses set_model("default") and forwards fastMode change!
    expect(
      await session.configureModel?.(
        { model: null, effort: "medium", fast: false },
        { model: "opus", effort: "high", fast: true },
      ),
    ).toBe(true);
    const afterCfg = readInbound();
    expect(afterCfg).toContainEqual(
      expect.objectContaining({ type: "control_request", request: { subtype: "set_model", model: "default" } }),
    );
    expect(afterCfg).toContainEqual(
      expect.objectContaining({
        type: "control_request",
        request: { subtype: "apply_flag_settings", settings: { effortLevel: "medium", fastMode: false } },
      }),
    );

    // MCP elicitation: form -> question.requested, URL -> permission.requested, elicitation_complete -> request.cancelled
    await session.send(text("elicitations"));
    const qReq = await events.waitFor("question.requested");
    expect(qReq.requestId).toBe("el-form-1");
    expect(qReq.questions.map((q) => [q.id, q.header, q.fieldKind])).toEqual([
      ["env", "deploy-mcp", "choice"],
      ["replicas", "deploy-mcp", "number"],
    ]);
    await session.answer(qReq.requestId, { kind: "question", answers: { env: ["prod"], replicas: ["3"] } });

    const pReq = await events.waitFor("permission.requested");
    expect(pReq.options[0]?.requiresUserInput).toBe(true);
    expect(pReq).toMatchObject({
      requestId: "el-url-1",
      title: "stripe-mcp: Authorize billing",
      detail: "https://billing.example.com/auth",
    });
    await session.answer(pReq.requestId, { kind: "permission", optionId: "accept" });

    const cancelled = await events.waitFor("request.cancelled");
    expect(cancelled).toEqual({ type: "request.cancelled", requestId: "el-url-2" });
    await events.waitFor("turn.done");

    const responses = readInbound()
      .filter((f) => f.type === "control_response")
      .map((f) => f.response as { request_id: string; response: unknown });
    expect(responses).toContainEqual(
      expect.objectContaining({
        request_id: "el-form-1",
        response: { action: "accept", content: { env: "prod", replicas: 3 } },
      }),
    );
    expect(responses).toContainEqual(
      expect.objectContaining({ request_id: "el-url-1", response: { action: "accept" } }),
    );

    // Tool titles/locations, exitCode, Write overwrite diff, batched TaskCreate, tool_progress, status/fallback/local_command_output
    events.events.length = 0;
    await session.send(text("tools-and-events"));
    await events.waitFor("turn.done");

    expect(events.of("status.notice")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ level: "info", title: "Compacting context" }),
        expect.objectContaining({
          level: "warning",
          title: "Model fallback",
          message: expect.stringContaining("opus to sonnet"),
        }),
        expect.objectContaining({ level: "info", title: "/cost", message: "Total cost: $0.12" }),
      ]),
    );
    expect(events.of("tool.started")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ callId: "tu-ls", title: "LS: src", locations: [{ path: "src", line: null }] }),
        expect.objectContaining({ callId: "tu-skill", title: "Skill: code-review" }),
        expect.objectContaining({
          callId: "tu-nb",
          title: "NotebookEdit: demo.ipynb",
          locations: [{ path: "demo.ipynb", line: 2 }],
        }),
        expect.objectContaining({ callId: "tu-tc1", title: "TaskCreate: First task" }),
      ]),
    );
    expect(events.of("tool.updated")).toContainEqual(
      expect.objectContaining({ callId: "tu-bash", outputDelta: "running...", title: "Bash: false (3s)" }),
    );
    expect(events.of("tool.done")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ callId: "tu-bash", status: "failed", exitCode: 42 }),
        expect.objectContaining({ callId: "tu-ps", status: "failed", exitCode: 7 }),
        expect.objectContaining({
          callId: "tu-write",
          status: "completed",
          diffs: [{ path: "out.ts", changeKind: "edit", oldText: "v1", newText: "v2" }],
        }),
      ]),
    );
    expect(events.of("plan.updated").at(-1)?.entries).toEqual([
      { text: "First task", status: "pending" },
      { text: "Second task", status: "pending" },
    ]);
  });

  it("resolves symlinked cwd via realpath, skips pure-sidechain jsonl files, and reads middle-chunk titles in listNativeSessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-claude-sessions-a8-"));
    tempDirs.push(dir);
    const claudeDir = join(dir, "claude-config");
    const realWorkspace = join(dir, "real-workspace");
    const symlinkWorkspace = join(dir, "linked-workspace");
    mkdirSync(realWorkspace, { recursive: true });
    symlinkSync(realWorkspace, symlinkWorkspace);
    const canonicalReal = realpathSync(realWorkspace);
    const encoded = canonicalReal.replace(/[^A-Za-z0-9]/g, "-");
    const projectDir = join(claudeDir, "projects", encoded);
    mkdirSync(projectDir, { recursive: true });

    // 1. Pure-sidechain file should be skipped!
    writeFileSync(
      join(projectDir, "agent-sidechain-only.jsonl"),
      `${[
        JSON.stringify({ type: "user", isSidechain: true, message: { role: "user", content: "Warmup sidechain" } }),
        JSON.stringify({
          type: "assistant",
          isSidechain: true,
          message: { role: "assistant", content: [{ type: "text", text: "Warmup ok" }] },
        }),
      ].join("\n")}\n`,
      "utf8",
    );

    // 2. Large file (96 KiB–2 MiB) where custom-title sits in the MIDDLE chunk (between 64 KiB and size - 32 KiB)!
    const middleTitleLines = [
      JSON.stringify({ type: "user", message: { role: "user", content: "Start big session" } }),
      ...Array.from({ length: 30 }, (_, i) =>
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: `head-${i}-${"x".repeat(2500)}` }] },
        }),
      ),
      JSON.stringify({ type: "custom-title", customTitle: "Middle Chunk Renamed Title" }),
      ...Array.from({ length: 20 }, (_, i) =>
        JSON.stringify({
          type: "assistant",
          message: { role: "assistant", content: [{ type: "text", text: `tail-${i}-${"y".repeat(2500)}` }] },
        }),
      ),
    ];
    writeFileSync(join(projectDir, "sess-mid-title.jsonl"), `${middleTitleLines.join("\n")}\n`, "utf8");

    const listed =
      (await createClaudeAdapter({ env: { PATH: "/nonexistent", CLAUDE_CONFIG_DIR: claudeDir } }).listNativeSessions?.(
        symlinkWorkspace,
      )) ?? [];
    expect(listed.map((s) => s.nativeId)).toEqual(["sess-mid-title"]);
    expect(listed[0]).toMatchObject({
      nativeId: "sess-mid-title",
      title: "Middle Chunk Renamed Title",
      turnCount: 1,
    });
  });

  it("declares mcpCapabilities, attaches readable PDFs natively as document blocks (with fallback for oversized/missing PDFs), and preserves non-PDF attachments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-claude-pdf-"));
    tempDirs.push(dir);
    const pdfPath = join(dir, "spec.pdf");
    const pdfBytes = Buffer.from("%PDF-1.4\n%fake-pdf-body\n%%EOF\n", "utf8");
    writeFileSync(pdfPath, pdfBytes);

    const bigPdfPath = join(dir, "huge.pdf");
    writeFileSync(bigPdfPath, "");
    truncateSync(bigPdfPath, 20 * 1024 * 1024 + 1024);

    const imgPath = join(dir, "shot.png");
    const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    writeFileSync(imgPath, imgBytes);

    const notesPath = join(dir, "notes.txt");
    writeFileSync(notesPath, "plain notes", "utf8");

    const fx = fixtureEnv("claude", "fake-claude.mjs");
    const adapter = createClaudeAdapter({ env: fx.env });
    expect(adapter.capabilities().mcpCapabilities).toEqual({ http: true, sse: true });

    const session = await adapter.start(startOptions(fx.dir, { permissionMode: "ask" }));
    sessions.push(session);
    const events = new EventLog(session);

    const makeAtt = (overrides: Partial<ResolvedAttachment>): ResolvedAttachment => ({
      id: "att-1",
      kind: "file",
      name: "spec.pdf",
      mime: "application/pdf",
      size: pdfBytes.byteLength,
      sha256: "a".repeat(64),
      ...overrides,
    });

    // 1. Readable PDF + image + text file -> PDF attached natively as document block without duplicating huge extractedText!
    await session.send({
      text: "Review these files",
      mentions: [],
      attachments: [
        makeAtt({
          id: "att-pdf",
          name: "spec.pdf",
          mime: "application/pdf",
          size: pdfBytes.byteLength,
          filePath: pdfPath,
          extractedText: "HUGE_EXTRACTED_PDF_EXCERPT_DO_NOT_DUPLICATE",
          extractedSummary: "3 pages",
        }),
        makeAtt({
          id: "att-img",
          kind: "image",
          name: "shot.png",
          mime: "image/png",
          size: imgBytes.byteLength,
          filePath: imgPath,
        }),
        makeAtt({
          id: "att-txt",
          name: "notes.txt",
          mime: "text/plain",
          size: 11,
          filePath: notesPath,
          extractedText: "KEEP_PLAIN_TEXT_EXCERPT",
        }),
      ],
    });
    await events.waitFor("turn.done");

    const firstUser = fx.inbound().filter((f) => f.type === "user")[0] as {
      message: { content: Array<Record<string, unknown>> };
    };
    const textBlock = firstUser.message.content.find((b) => b.type === "text");
    expect(String(textBlock?.text)).toContain("Review these files");
    expect(String(textBlock?.text)).toContain("KEEP_PLAIN_TEXT_EXCERPT");
    expect(String(textBlock?.text)).toContain(`[Attached PDF: spec.pdf (${pdfPath}) — 3 pages]`);
    expect(String(textBlock?.text)).not.toContain("HUGE_EXTRACTED_PDF_EXCERPT_DO_NOT_DUPLICATE");
    expect(firstUser.message.content).toContainEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: imgBytes.toString("base64") },
    });
    expect(firstUser.message.content).toContainEqual({
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: pdfBytes.toString("base64") },
    });

    // 2. Oversized PDF (>20 MiB) and unreadable PDF fall back cleanly to composeTurnText excerpts with NO document block.
    events.events.length = 0;
    await session.send({
      text: "Fallback check",
      mentions: [],
      attachments: [
        makeAtt({
          id: "att-big",
          name: "huge.pdf",
          mime: "application/pdf",
          size: 20 * 1024 * 1024 + 1024,
          filePath: bigPdfPath,
          extractedText: "OVERSIZED_PDF_FALLBACK_EXCERPT",
        }),
        makeAtt({
          id: "att-missing",
          name: "missing.pdf",
          mime: "application/pdf",
          size: 100,
          filePath: join(dir, "does-not-exist.pdf"),
          extractedText: "MISSING_PDF_FALLBACK_EXCERPT",
        }),
      ],
    });
    await events.waitFor("turn.done");

    const secondUser = fx.inbound().filter((f) => f.type === "user")[1] as {
      message: { content: Array<Record<string, unknown>> };
    };
    expect(secondUser.message.content.some((b) => b.type === "document")).toBe(false);
    const fallbackText = String(secondUser.message.content[0]?.text ?? "");
    expect(fallbackText).toContain("OVERSIZED_PDF_FALLBACK_EXCERPT");
    expect(fallbackText).toContain("MISSING_PDF_FALLBACK_EXCERPT");
  });

  it("handles ExitPlanMode plan surfacing, server_tool_use/results, redacted_thinking, permission_denials, rate_limit_event notices, and unknown system subtypes", async () => {
    expect(claudeToolKind("web_search")).toBe("search");
    expect(claudeToolKind("web_fetch")).toBe("fetch");
    expect(claudeToolKind("code_execution")).toBe("execute");
    expect(claudeToolKind("bash_code_execution")).toBe("execute");
    expect(claudeToolKind("text_editor_code_execution")).toBe("edit");

    const dir = mkdtempSync(join(tmpdir(), "ramulus-claude-21346-"));
    tempDirs.push(dir);
    const fakeClaude = join(dir, "fake-claude-21346.mjs");
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
const pending = new Map();
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  if (f.type === "control_request" && f.request?.subtype === "initialize") {
    send({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: { commands: [] } } });
    return;
  }
  if (f.type === "control_response") {
    const id = f.response?.request_id;
    const cb = pending.get(id);
    pending.delete(id);
    cb?.(f.response?.response);
    return;
  }
  if (f.type === "user") {
    const prompt = f.message?.content?.[0]?.text || "";
    const sid = "claude-21346-s1";
    send({ type: "system", subtype: "init", session_id: sid });
    if (prompt === "server-tools-and-plan") {
      // Unknown system subtype (e.g. active_goal) must not crash or emit false goals.
      send({ type: "system", subtype: "active_goal", goal: { objective: "Keep tests green" } });
      // Streamed redacted_thinking + server_tool_use (web_search & web_fetch) + server results + ExitPlanMode!
      send({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m-srv" } } });
      send({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "SECRET_CIPHERTEXT_PAYLOAD" } } });
      send({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } });
      send({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 1, content_block: { type: "server_tool_use", id: "srv_ws_1", name: "web_search", input: {} } } });
      send({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"query":"claude code stream-json"}' } } });
      send({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 1 } });
      send({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_start",
          index: 2,
          content_block: {
            type: "web_search_tool_result",
            tool_use_id: "srv_ws_1",
            content: [{ type: "web_search_result", title: "Anthropic Docs", url: "https://docs.anthropic.com/cc" }],
          },
        },
      });
      send({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 2 } });
      // Assistant message repeats server_tool_use + web_search_tool_result (must deduplicate!) plus web_fetch error & ExitPlanMode.
      const planBody = "# Refactor Auth\\n1. Split token parser\\n2. Add unit tests";
      send({
        type: "assistant",
        session_id: sid,
        message: {
          id: "m-srv",
          content: [
            { type: "redacted_thinking", data: "SECRET_CIPHERTEXT_PAYLOAD" },
            { type: "server_tool_use", id: "srv_ws_1", name: "web_search", input: { query: "claude code stream-json" } },
            {
              type: "web_search_tool_result",
              tool_use_id: "srv_ws_1",
              content: [{ type: "web_search_result", title: "Anthropic Docs", url: "https://docs.anthropic.com/cc" }],
            },
            { type: "server_tool_use", id: "srv_wf_1", name: "web_fetch", input: { url: "https://example.com/404" } },
            {
              type: "web_fetch_tool_result",
              tool_use_id: "srv_wf_1",
              content: { type: "web_fetch_tool_result_error", error_code: "url_not_accessible" },
            },
            { type: "tool_use", id: "tu_exit_plan", name: "ExitPlanMode", input: { plan: planBody } },
          ],
        },
      });
      pending.set("perm-exit-plan", () => {
        send({
          type: "user",
          session_id: sid,
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tu_exit_plan", content: "User approved plan." }],
          },
        });
        send({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "ok",
          session_id: sid,
          permission_denials: [
            { tool_name: "Bash", tool_use_id: "tu_d1", tool_input: { command: "rm -rf /" } },
            { tool_name: "Write", tool_use_id: "tu_d2", tool_input: { file_path: "/etc/hosts" } },
            { tool_name: "Bash", tool_use_id: "tu_d3", tool_input: { command: "sudo reboot" } },
          ],
        });
      });
      send({
        type: "control_request",
        request_id: "perm-exit-plan",
        request: {
          subtype: "can_use_tool",
          tool_name: "ExitPlanMode",
          tool_use_id: "tu_exit_plan",
          input: { plan: planBody },
          permission_suggestions: [],
        },
      });
      return;
    }
    if (prompt === "rate-limits-and-error") {
      // Allowed -> silent; allowed_warning repeated twice -> single warning notice; recovery -> resets dedupe; rejected -> warning + retryAfterSec on failed result (and permission_denials suppressed on failed turn!).
      const nowSec = Math.floor(Date.now() / 1000);
      send({ type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour" } });
      send({
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.85, resetsAt: nowSec + 180 },
      });
      send({
        type: "rate_limit_event",
        rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.86, resetsAt: nowSec + 175 },
      });
      send({
        type: "rate_limit_event",
        rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: nowSec + 90 },
      });
      send({
        type: "result",
        subtype: "error",
        is_error: true,
        errors: ["Rate limit exceeded"],
        session_id: sid,
        permission_denials: [{ tool_name: "Bash", tool_use_id: "tu_ignored", tool_input: {} }],
      });
    }
  }
});
`,
    );
    chmodSync(fakeClaude, 0o755);

    const adapter = createClaudeAdapter({ env: { ...process.env, [binaryOverrideVar("claude")]: fakeClaude } });
    expect(adapter.capabilities().goalState).toBeUndefined();
    const session = await adapter.start(startOptions(dir, { permissionMode: "ask" }));
    sessions.push(session);
    const events = new EventLog(session);

    // 1. Server tools, redacted_thinking, ExitPlanMode approval + result, and permission_denials on completed turn.
    await session.send(text("server-tools-and-plan"));
    const exitPerm = await events.waitFor("permission.requested");
    expect(exitPerm).toMatchObject({
      requestId: "perm-exit-plan",
      toolCallId: "tu_exit_plan",
      title: "ExitPlanMode: Refactor Auth",
      detail: "# Refactor Auth\n1. Split token parser\n2. Add unit tests",
    });
    await session.answer(exitPerm.requestId, { kind: "permission", optionId: "allow" });
    await events.waitFor("turn.done");

    expect(events.of("goal.updated")).toEqual([]);
    expect(events.of("reasoning.delta")).toEqual([]);
    expect(events.of("reasoning.done")).toEqual([]);
    expect(events.of("tool.started")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          callId: "srv_ws_1",
          toolKind: "search",
          title: "web_search: claude code stream-json",
        }),
        expect.objectContaining({ callId: "srv_wf_1", toolKind: "fetch", title: "web_fetch: https://example.com/404" }),
        expect.objectContaining({ callId: "tu_exit_plan", title: "ExitPlanMode: Refactor Auth" }),
      ]),
    );
    // Deduplicated server tool results (exactly one tool.done for srv_ws_1!).
    expect(events.of("tool.done").filter((e) => e.callId === "srv_ws_1")).toEqual([
      expect.objectContaining({
        callId: "srv_ws_1",
        status: "completed",
        output: "Anthropic Docs (https://docs.anthropic.com/cc)",
      }),
    ]);
    expect(events.of("tool.done").filter((e) => e.callId === "srv_wf_1")).toEqual([
      expect.objectContaining({
        callId: "srv_wf_1",
        status: "failed",
        output: "url_not_accessible",
      }),
    ]);
    expect(events.of("tool.done").find((e) => e.callId === "tu_exit_plan")?.output).toContain("# Refactor Auth");
    expect(events.of("status.notice")).toContainEqual(
      expect.objectContaining({
        level: "warning",
        title: "Permission denied",
        message: "Claude Code was blocked from running 3 tool calls: Bash (×2), Write.",
      }),
    );

    // 2. Rate limit warnings deduplicated + escalated to rejected, and failed turns suppress duplicate permission_denials notice.
    events.events.length = 0;
    await session.send(text("rate-limits-and-error"));
    const err = await events.waitFor("error");
    expect(err.code).toBe("rate_limited");
    expect(err.retryAfterSec).toBeGreaterThan(0);

    const notices = events.of("status.notice");
    expect(notices).toHaveLength(2);
    expect(notices[0]).toMatchObject({
      level: "warning",
      title: "Rate limit warning",
      code: "rate_limited",
      message: expect.stringMatching(/Approaching Claude Code 5-hour rate limit \(85% used\), resets in /),
    });
    expect(notices[1]).toMatchObject({
      level: "warning",
      title: "Rate limit reached",
      code: "rate_limited",
      message: expect.stringMatching(/Claude Code 5-hour rate limit reached \(resets in /),
    });
    expect(notices.some((n) => n.title === "Permission denied")).toBe(false);
  });

  it("canonicalizes/clamps --effort tokens, skips apply_flag_settings(fastMode:false) on open, and falls back (returns false) on unsupported configureModel RPCs", async () => {
    // 1. claudeWireEffort & claudeArgs canonicalization and clamping
    expect(claudeWireEffort("auto")).toBeNull();
    expect(claudeWireEffort("off")).toBeNull();
    expect(claudeWireEffort("none")).toBeNull();
    expect(claudeWireEffort("")).toBeNull();
    expect(claudeWireEffort("not-valid")).toBeNull();
    expect(claudeWireEffort("minimal")).toBe("low");
    expect(claudeWireEffort("low")).toBe("low");
    expect(claudeWireEffort("medium")).toBe("medium");
    expect(claudeWireEffort("on")).toBe("medium");
    expect(claudeWireEffort("high")).toBe("high");
    expect(claudeWireEffort("high-fast")).toBe("high");
    expect(claudeWireEffort("xhigh")).toBe("max");
    expect(claudeWireEffort("ultra")).toBe("max");
    expect(claudeWireEffort("xhigh", ["low", "medium", "high"])).toBe("high");
    expect(claudeWireEffort("xhigh", ["low", "medium", "high", "max"])).toBe("max");
    expect(claudeWireEffort("xhigh", ["low", "medium", "high", "xhigh", "max"])).toBe("xhigh");

    for (const omitted of ["auto", "off", "none", "", "bogus-effort"]) {
      expect(claudeArgs(startOptions("/w", { effort: omitted }), { id: "s1", resume: false })).not.toContain(
        "--effort",
      );
    }
    const minArgs = claudeArgs(startOptions("/w", { effort: "minimal" }), { id: "s2", resume: false });
    expect(minArgs.slice(minArgs.indexOf("--effort"), minArgs.indexOf("--effort") + 2)).toEqual(["--effort", "low"]);
    const xhighArgs = claudeArgs(startOptions("/w", { effort: "xhigh" }), { id: "s3", resume: false });
    expect(xhighArgs.slice(xhighArgs.indexOf("--effort"), xhighArgs.indexOf("--effort") + 2)).toEqual([
      "--effort",
      "max",
    ]);

    // 2. Skip apply_flag_settings({ fastMode: false }) during open(), and return false on unsupported configureModel RPCs
    const dir = mkdtempSync(join(tmpdir(), "ramulus-claude-ft-"));
    tempDirs.push(dir);
    const inboundFile = join(dir, "inbound.jsonl");
    const fakeClaude = join(dir, "fake-claude-ft.mjs");
    writeFileSync(
      fakeClaude,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
const send = (f) => process.stdout.write(JSON.stringify(f) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const f = JSON.parse(line);
  appendFileSync(${JSON.stringify(inboundFile)}, JSON.stringify(f) + "\\n");
  if (f.type === "control_request") {
    const sub = f.request?.subtype;
    if (sub === "initialize") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: f.request_id,
          response: {
            models: [
              { value: "sonnet", displayName: "Sonnet", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
            ],
            commands: [],
          },
        },
      });
    } else if (sub === "apply_flag_settings" || sub === "set_model") {
      if (process.env.REJECT_MODE === "unsupported") {
        send({
          type: "control_response",
          response: { subtype: "error", request_id: f.request_id, error: "Unsupported control request subtype: " + sub },
        });
      } else if (process.env.REJECT_MODE === "unknown_model") {
        send({
          type: "control_response",
          response: { subtype: "error", request_id: f.request_id, error: "Unknown model: nope-model" },
        });
      } else {
        send({ type: "control_response", response: { subtype: "success", request_id: f.request_id, response: {} } });
      }
    }
  }
});
`,
    );
    chmodSync(fakeClaude, 0o755);

    const readInbound = () =>
      readFileSync(inboundFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>);

    // 2a. Open with fast: false -> MUST NOT call apply_flag_settings even though server would reject it!
    const unsupAdapter = createClaudeAdapter({
      env: { ...process.env, [binaryOverrideVar("claude")]: fakeClaude, REJECT_MODE: "unsupported" },
    });
    const s1 = await unsupAdapter.start(
      startOptions(dir, { permissionMode: "auto", model: "codex/gpt-6.1-terra", effort: "low", fast: false }),
    );
    sessions.push(s1);
    const openFrames = readInbound();
    expect(
      openFrames.some(
        (f) =>
          f.type === "control_request" && (f.request as Record<string, unknown>)?.subtype === "apply_flag_settings",
      ),
    ).toBe(false);

    // 2b. configureModel returns false on unsupported control RPC so runtime.ts can reopen cleanly.
    expect(
      await s1.configureModel?.(
        { model: "sonnet", effort: "xhigh", fast: false },
        { model: "codex/gpt-6.1-terra", effort: "low", fast: false },
      ),
    ).toBe(false);
    // Also verify effort clamping used the initialize catalog ("xhigh" -> "high" for sonnet)
    const lastAttempt = readInbound().at(-1) as { request?: { settings?: Record<string, unknown> } };
    expect(lastAttempt.request?.settings).toEqual({ model: "sonnet", effortLevel: "high" });
    await s1.close();

    // 2c. Genuine unknown-model error still throws model_unavailable.
    writeFileSync(inboundFile, "");
    const unknownAdapter = createClaudeAdapter({
      env: { ...process.env, [binaryOverrideVar("claude")]: fakeClaude, REJECT_MODE: "unknown_model" },
    });
    const s2 = await unknownAdapter.start(
      startOptions(dir, { permissionMode: "auto", model: "sonnet", effort: "low" }),
    );
    sessions.push(s2);
    await expect(
      s2.configureModel?.({ model: "nope-model", effort: "low" }, { model: "sonnet", effort: "low" }),
    ).rejects.toMatchObject({ code: "model_unavailable" });
  });
});
