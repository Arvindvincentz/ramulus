import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { getRequestListener } from "@hono/node-server";
import { createHostClient, createHostStore } from "@ramulus/client";
import {
  AgentFailure,
  type Command,
  type CommandInput,
  type CommandType,
  type DeviceCapability,
  deviceProofPayload,
  type HostEvent,
  type Item,
  type Receipt,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeError } from "./application/agents/runtime.ts";
import { executeCommand } from "./application/commands.ts";
import { loadToken, SESSION_MAX_AGE } from "./auth.ts";
import { type HostConfig, loadConfig } from "./config.ts";
import { createHost, type HostInstance } from "./host.ts";
import { createApp } from "./server.ts";
import { type ControlledAdapter, createControlledAdapter, fullCaps } from "./testing/controlled-adapter.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

function setup(
  dir = mkdtempSync(join(tmpdir(), "ramulus-host-")),
  adapter = createControlledAdapter(),
  goalStartTimeoutMs = 30_000,
) {
  const config: HostConfig = {
    home: dir,
    dataDir: join(dir, "host"),
    personalDir: join(dir, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "测试机",
  };
  const host = createHost(config, {
    adapters: [adapter],
    probeOnStart: false,
    runtime: { flushMs: 5, stopTimeoutMs: 50, goalStartTimeoutMs },
  });
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => host.close(),
  );
  let n = 0;
  const cmd = <T extends CommandType>(type: T, input: CommandInput<T>, commandId = `test-${++n}-cmd`) =>
    executeCommand(host, { ...input, type, commandId } as unknown as Command);
  return { dir, host, adapter, cmd };
}

async function ready(h: {
  host: HostInstance;
  adapter: ControlledAdapter;
  dir: string;
  cmd: ReturnType<typeof setup>["cmd"];
}) {
  await h.host.executors.refresh();
  const project = await h.cmd("project.create", { name: "Demo" });
  const path = join(h.dir, "repo");
  mkdirSync(path);
  writeFileSync(join(path, "README.md"), "# hi\n");
  const ws = await h.cmd("workspace.add", { projectId: project.result?.projectId ?? "", path, name: null });
  return { projectId: project.result?.projectId ?? "", workspaceId: ws.result?.workspaceId ?? "" };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

const items = (host: HostInstance, agentId: string): Item[] => host.runtime.items(agentId);

describe("native user input", () => {
  const prompt = {
    id: "target",
    header: null,
    prompt: "Which environment?",
    multiSelect: false,
    allowOther: true,
    required: true,
    options: [{ label: "Staging", description: null }],
  };
  const name = { ...prompt, id: "name", prompt: "Release name?", options: [] };
  const request = {
    type: "question.requested" as const,
    requestId: "msg-a",
    questions: [prompt, name],
    mode: "message" as const,
    skipPolicy: "individual" as const,
  };
  const skip = { kind: "question" as const, answers: null };
  const answers = { name: ["Robin"], target: ["Preview"] };
  const text = "> Which environment?\n\nPreview\n\n> Release name?\n\nRobin";

  async function start() {
    const h = setup();
    const { workspaceId } = await ready(h);
    const created = await h.cmd("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "full",
      parentId: null,
      text: "ask",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    const session = await h.adapter.waitForSend(1);
    const question = (id = request.requestId) =>
      items(h.host, agentId)
        .filter((i) => i.kind === "question")
        .find((i) => i.requestId === id);
    const reply = { agentId, requestId: request.requestId, answer: { kind: "question" as const, answers } };
    session.emit(request);
    await until(() => question()?.status === "pending");
    return { h, agentId, session, question, reply };
  }

  it("keeps pending question reads fresh until the answer is recorded", async () => {
    const { h, agentId, question, reply } = await start();
    const app = createApp(h.host);
    const read = () =>
      app.request(`/api/agents/${agentId}/items/${question()!.id}`, {
        headers: { authorization: `Bearer ${h.host.token}` },
      });
    const pending = await read();
    expect(pending.headers.get("cache-control")).toBe("no-store");
    expect(await pending.json()).toMatchObject({ status: "pending" });
    expect((await h.cmd("agent.answer", reply)).status).toBe("accepted");
    expect(await (await read()).json()).toMatchObject({ status: "answered", answers });
  });

  it.each(["running", "completed"])(
    "dismisses just the selected async request on a %s turn without sending input",
    async (state) => {
      const { h, agentId, session, question, reply } = await start();
      session.emit({ ...request, requestId: "msg-b", questions: [name] });
      await until(() => question("msg-b")?.status === "pending");
      if (state === "completed") {
        session.emit({ type: "turn.done", status: "completed", message: null });
        await until(() => !h.host.runtime.isActive(agentId));
      }
      const input = { ...reply, answer: skip };
      const receipt = await h.cmd("agent.answer", input, "skip-message");
      expect(receipt.status).toBe("accepted");
      expect(await h.cmd("agent.answer", input, "skip-message")).toEqual(receipt);
      expect((await h.cmd("agent.answer", reply)).error?.code).toBe("request_closed");
      expect(question()).toMatchObject({ status: "cancelled", skipped: true, answers: null });
      expect(question("msg-b")?.status).toBe("pending");
      expect(
        h.host.repo
          .notifications({ unreadOnly: true })
          .filter((n) => n.kind === "agent.question")
          .map((n) => n.groupKey),
      ).toEqual([`agent.question:${question("msg-b")?.id}`]);
      expect(session.steered).toEqual([]);
      expect(session.answers).toEqual([]);
      expect(session.sent).toHaveLength(1);
      expect(h.host.repo.turns(agentId)).toHaveLength(1);
      if (state === "running") {
        session.emit({ type: "turn.done", status: "completed", message: null });
        await until(() => !h.host.runtime.isActive(agentId));
      }
    },
  );

  it.each(["running", "completed"])("sends only answered prompts when skipping part of a %s message", async (state) => {
    const { h, agentId, session, question, reply } = await start();
    if (state === "completed") {
      session.emit({ type: "turn.done", status: "completed", message: null });
      await until(() => !h.host.runtime.isActive(agentId));
    }
    const partial = { target: [], name: ["Robin"] };
    const result = await h.cmd("agent.answer", { ...reply, answer: { kind: "question", answers: partial } });
    expect(result.status).toBe("accepted");
    if (state === "completed") await h.adapter.waitForSend(1, 2);
    const delivered = state === "completed" ? session.sent.slice(1) : session.steered;
    expect(delivered).toEqual([{ text: "> Release name?\n\nRobin", mentions: [] }]);
    expect(question()).toMatchObject({ status: "answered", answers: partial });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
  });

  it("relays RPC skips once, resumes the agent and leaves unrelated question notifications unread", async () => {
    const { h, agentId, session, question } = await start();
    session.emit({ ...request, requestId: "rpc", mode: "blocking" });
    session.emit({ ...request, requestId: "background", mode: "non_blocking", skipPolicy: "request" });
    await until(() => question("background")?.status === "pending");
    expect(h.host.repo.openPendingPreviews()[agentId]).toMatchObject({ requestId: "rpc", skipPolicy: "individual" });
    for (const requestId of ["background", "rpc"]) {
      const input = { agentId, requestId, answer: skip };
      const receipt = await h.cmd("agent.answer", input, `skip-${requestId}`);
      expect(receipt.status).toBe("accepted");
      expect(await h.cmd("agent.answer", input, `skip-${requestId}`)).toEqual(receipt);
      expect((await h.cmd("agent.answer", input)).error?.code).toBe("request_closed");
      expect(question(requestId)).toMatchObject({ status: "cancelled", skipped: true, answers: null });
      expect(h.host.repo.agent(agentId)?.state).toBe(requestId === "rpc" ? "running" : "waiting");
    }
    expect(session.answers).toEqual(["background", "rpc"].map((requestId) => ({ requestId, answer: skip })));
    expect(
      h.host.repo
        .notifications({ unreadOnly: true })
        .filter((n) => n.kind === "agent.question")
        .map((n) => n.groupKey),
    ).toEqual([`agent.question:${question()?.id}`]);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
  });

  it("rejects unsupported and implicit skips before consuming the native request", async () => {
    const { h, agentId, session, question, reply } = await start();
    session.emit({ type: "question.requested", requestId: "legacy", questions: [prompt] });
    session.emit({
      ...request,
      mode: "blocking",
      requestId: "form",
      skipPolicy: "request",
      questions: [{ ...prompt, required: false }, name],
    });
    session.emit({ ...request, mode: "blocking", requestId: "rpc" });
    await until(() => question("rpc")?.status === "pending");
    const partial = { target: [], name: ["Robin"] };
    const invalid: Omit<CommandInput<"agent.answer">, "agentId">[] = [
      { requestId: "legacy", answer: skip },
      { requestId: "form", answer: { kind: "question", answers: partial } },
      { requestId: reply.requestId, answer: { kind: "question", answers: { target: [] } } },
      { requestId: "rpc", answer: { kind: "question", answers: { target: [], name: [] } } },
      { requestId: "rpc", answer: { kind: "question", answers: { name: ["Robin"] } } },
    ];
    for (const { requestId, answer } of invalid) {
      expect((await h.cmd("agent.answer", { agentId, requestId, answer })).error?.code).toBe("invalid");
      expect(question(requestId)?.status).toBe("pending");
    }
    expect(session.answers).toEqual([]);
    expect(session.steered).toEqual([]);
    const answer = { kind: "question" as const, answers: partial };
    expect((await h.cmd("agent.answer", { agentId, requestId: "rpc", answer })).status).toBe("accepted");
    expect(session.answers).toEqual([{ requestId: "rpc", answer }]);
    expect(question("rpc")).toMatchObject({ status: "answered", answers: partial });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
  });

  it("handles message and nonblocking questions without pausing progress or displacing a blocking RPC", async () => {
    const { h, agentId, session, question, reply } = await start();
    expect(h.host.repo.agent(agentId)).toMatchObject({ state: "running", attention: null });
    expect(h.host.repo.notifications({ unreadOnly: true })).toContainEqual(
      expect.objectContaining({ kind: "agent.question", agentId, body: prompt.prompt, priority: "normal" }),
    );
    expect(h.host.runtime.openRequestKind(agentId)).toBeNull();
    session.emit({
      type: "question.requested",
      requestId: "secret",
      mode: "non_blocking",
      questions: [{ ...name, fieldKind: "secret" }],
    });
    session.emit({ type: "text.done", key: "progress", text: "Working" });
    await until(() => items(h.host, agentId).some((i) => i.kind === "agent_message" && i.text === "Working"));
    expect(h.host.repo.agent(agentId)).toMatchObject({ state: "running", attention: null });
    expect(h.host.repo.openPendingPreviews()[agentId]).toBeUndefined();
    session.emit({ type: "question.requested", requestId: "blocking", questions: [prompt] });
    await until(() => h.host.repo.agent(agentId)?.state === "waiting");
    expect(h.host.repo.openPendingPreviews()[agentId]?.requestId).toBe("blocking");
    expect(
      (await h.cmd("agent.answer", { ...reply, answer: { kind: "question", answers: { target: ["Staging"] } } })).error
        ?.code,
    ).toBe("invalid");
    expect(session.steered).toHaveLength(0);
    expect(question()?.status).toBe("pending");
    const ack = await h.cmd("agent.answer", reply, "message-answer");
    expect(ack.status).toBe("accepted");
    expect(await h.cmd("agent.answer", reply, "message-answer")).toEqual(ack);
    expect((await h.cmd("agent.answer", reply)).error?.code).toBe("request_closed");
    expect(session.steered).toEqual([{ text, mentions: [] }]);
    expect(session.answers).toHaveLength(0);
    expect(question()).toMatchObject({ status: "answered", answers });
    expect(
      h.host.repo.notifications({ unreadOnly: true }).some((n) => n.groupKey === `agent.question:${question()?.id}`),
    ).toBe(false);
    const secret = { kind: "question" as const, answers: { name: ["private-example"] } };
    expect((await h.cmd("agent.answer", { agentId, requestId: "secret", answer: secret })).status).toBe("accepted");
    expect(session.answers).toEqual([{ requestId: "secret", answer: secret }]);
    expect(JSON.stringify(h.host.repo.items(agentId))).not.toContain("private-example");
    expect(question("secret")?.status).toBe("answered");
    expect(h.host.repo.agent(agentId)).toMatchObject({ state: "waiting", attention: "question" });
    session.emit({ type: "request.cancelled", requestId: "blocking" });
    await until(() => h.host.repo.agent(agentId)?.state === "running");
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
    expect(h.host.repo.turns(agentId)).toHaveLength(1);
  });

  it("accepts a late reply through the scheduler in the same native thread after restart, once", async () => {
    const { h, agentId, session, question, reply } = await start();
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
    expect(question()?.status).toBe("pending");
    expect(h.host.runtime.openRequestKind(agentId)).toBeNull();
    await h.host.close();
    const next = setup(h.dir);
    await next.host.executors.refresh();
    const ack = await next.cmd("agent.answer", reply, "late-reply");
    expect(ack.status).toBe("accepted");
    expect(ack.result?.turnId).toBeTruthy();
    expect(await next.cmd("agent.answer", reply, "late-reply")).toEqual(ack);
    expect((await next.cmd("agent.answer", reply, "second-reply")).error?.code).toBe("request_closed");
    const resumed = await next.adapter.waitForSend(1);
    expect(resumed.resumedFrom).toEqual(session.nativeRef());
    expect(resumed.sent).toEqual([{ text, mentions: [] }]);
    expect(resumed.steered).toEqual([]);
    expect(next.host.repo.turns(agentId)).toHaveLength(2);
    expect(next.host.repo.items(agentId).find((i) => i.kind === "question")).toMatchObject({
      status: "answered",
      answers,
    });
    resumed.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !next.host.runtime.isActive(agentId));
  });

  it("does not send twice if the turn finishes while steer is being acknowledged", async () => {
    const { h, agentId, session, question, reply } = await start();
    let acknowledge!: () => void;
    const gate = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    const steer = vi.fn(() => gate);
    session.steer = steer;
    const first = h.cmd("agent.answer", reply);
    await until(() => steer.mock.calls.length === 1);
    expect(question()?.replyPending).toBe(true);
    expect((await h.cmd("agent.answer", { ...reply, answer: skip })).error?.code).toBe("request_closed");
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
    expect((await h.cmd("agent.answer", reply)).error?.code).toBe("request_closed");
    acknowledge();
    expect((await first).status).toBe("accepted");
    expect(question()).toMatchObject({ status: "answered", answers });
    expect(h.host.repo.turns(agentId)).toHaveLength(1);
    expect(steer).toHaveBeenCalledTimes(1);
  });

  it("allows a corrected submission following an explicit rejection, but closes uncertain deliveries", async () => {
    const { h, agentId, session, question, reply } = await start();
    const steer = vi
      .spyOn(session, "steer")
      .mockRejectedValueOnce(new AgentFailure("invalid_request", "Rejected"))
      .mockRejectedValueOnce(new AgentFailure("transport_lost", "Connection closed"));
    expect((await h.cmd("agent.answer", reply)).error?.code).toBe("invalid_request");
    expect(question()).toMatchObject({ status: "pending", replyPending: false, answers: null });
    const unknown = await h.cmd("agent.answer", reply, "no-ack");
    expect(unknown.error?.code).toBe("outcome_unknown");
    expect(await h.cmd("agent.answer", reply, "no-ack")).toEqual(unknown);
    expect(question()).toMatchObject({ status: "expired", answers: null });
    expect((await h.cmd("agent.answer", reply)).error?.code).toBe("request_closed");
    expect(steer).toHaveBeenCalledTimes(2);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
  });

  it("never reopens a reply reserved before a restart even when the turn completed", async () => {
    const { h, agentId, session, question, reply } = await start();
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
    h.host.repo.write(() => h.host.repo.saveItem({ ...question()!, replyPending: true }));
    await h.host.close();
    const restarted = setup(h.dir);
    expect(restarted.host.repo.openRequests(agentId)).toEqual([]);
    expect((await restarted.cmd("agent.answer", reply, "after-loss")).error?.code).toBe("request_closed");
    expect(restarted.adapter.sessions).toHaveLength(0);
  });

  it("keeps independent message questions open across a late reply and steers the second one into that continuation", async () => {
    const { h, agentId, session, question, reply } = await start();
    session.emit({ ...request, requestId: "msg-b", questions: [name] });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
    expect((await h.cmd("agent.answer", reply)).status).toBe("accepted");
    await h.adapter.waitForSend(1, 2);
    expect(question("msg-b")?.status).toBe("pending");
    expect(
      (
        await h.cmd("agent.answer", {
          agentId,
          requestId: "msg-b",
          answer: { kind: "question", answers: { name: ["Renamed"] } },
        })
      ).status,
    ).toBe("accepted");
    expect(session.steered).toEqual([{ text: "> Release name?\n\nRenamed", mentions: [] }]);
    expect(question("msg-b")?.status).toBe("answered");
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
  });

  it.each(["interrupted", "failed", "reset", "next"] as const)("closes stale messages on %s", async (end) => {
    const { h, agentId, session, question, reply } = await start();
    session.emit({ type: "turn.done", status: end === "reset" || end === "next" ? "completed" : end, message: null });
    await until(() => !h.host.runtime.isActive(agentId));
    if (end === "reset") expect((await h.cmd("agent.resetNativeSession", { agentId })).status).toBe("accepted");
    if (end === "next") {
      expect((await h.cmd("agent.send", { agentId, text: "New task", mentions: [], mode: "queue" })).status).toBe(
        "accepted",
      );
      await h.adapter.waitForSend(1, 2);
    }
    expect(question()?.status).toBe("expired");
    expect((await h.cmd("agent.answer", reply)).error?.code).toBe("request_closed");
    expect(session.steered).toHaveLength(0);
    expect(h.host.repo.turns(agentId)[0]?.interruptedWaitingForHuman).not.toBe(true);
    if (end === "next") {
      session.emit({ type: "turn.done", status: "completed", message: null });
      await until(() => !h.host.runtime.isActive(agentId));
    }
  });
});

describe("native session goals", () => {
  const input = {
    executor: "fake",
    model: null,
    effort: null,
    permissionMode: "ask",
    parentId: null,
    text: "/goal ship",
    mentions: [],
    startAsGoal: true,
  } as const;
  const projection = (nativeId: string) => ({
    nativeId,
    objective: "ship",
    status: "active" as const,
    tokensUsed: 24,
    timeUsedSeconds: 2,
    tokenBudget: null,
  });

  function goalAdapter() {
    const adapter = createControlledAdapter("fake", { ...fullCaps, goals: true });
    const { start, resume } = adapter;
    const attach = () => {
      const session = adapter.sessions.at(-1)!;
      const nativeId = session.nativeRef()!.nativeId;
      session.updateGoal = async (action) => {
        const goal =
          action.kind === "clear"
            ? null
            : {
                ...projection(nativeId),
                status: action.kind === "pause" ? ("paused" as const) : ("active" as const),
              };
        session.emit({ type: "goal.updated", nativeId, goal });
        return goal;
      };
      return session;
    };
    adapter.start = async (opts) => {
      await start(opts);
      return attach();
    };
    adapter.resume = async (ref, opts) => {
      await resume(ref, opts);
      return attach();
    };
    return adapter;
  }

  it.each(["pause", "clear"] as const)("settles an accepted but unstarted goal on %s", async (kind) => {
    const h = setup(undefined, goalAdapter());
    const { workspaceId } = await ready(h);
    const created = await h.cmd("agent.create", { ...input, mentions: [], workspaceId });
    const agentId = created.result!.agentId!;
    await until(() => h.host.repo.agent(agentId)?.nativeGoal?.status === "active");
    const session = h.adapter.sessions[0]!;
    const nativeId = session.nativeRef()!.nativeId;
    expect((await h.cmd("agent.goal", { agentId, nativeId, action: { kind } })).status).toBe("accepted");
    await until(() => !h.host.runtime.isActive(agentId));
    expect(h.host.repo.latestTurn(agentId)).toMatchObject({ status: "interrupted", nativeDispatched: true });
    session.emit({ type: "turn.nativeAnchor", nativeTurnId: "stale", goalContinuation: true });
    await until(() => session.cancels === 1);
    expect(h.host.repo.turns(agentId)).toHaveLength(1);
    expect(session.sent).toHaveLength(0);
  });

  it("bounds a missing native start and restores the last confirmed goal after restart without replay", async () => {
    const h = setup(undefined, goalAdapter(), 40);
    const { workspaceId } = await ready(h);
    const created = await h.cmd("agent.create", { ...input, mentions: [], workspaceId });
    const agentId = created.result!.agentId!;
    await until(() => h.host.repo.agent(agentId)?.state === "unknown");
    const session = h.adapter.sessions[0]!;
    expect(session.closed).toBe(true);
    expect(session.sent).toHaveLength(0);
    expect(h.host.repo.latestTurn(agentId)).toMatchObject({ status: "unknown", nativeDispatched: true });
    const nativeId = session.nativeRef()!.nativeId;
    await h.host.close();
    const restarted = setup(h.dir, goalAdapter());
    expect(restarted.host.repo.agent(agentId)?.nativeGoal).toEqual(projection(nativeId));
    expect(restarted.adapter.sessions).toHaveLength(0);
    await restarted.host.executors.refresh();
    const cleared = await restarted.cmd(
      "agent.goal",
      { agentId, nativeId, action: { kind: "clear" } },
      "after-restart",
    );
    expect(cleared.status).toBe("accepted");
    await until(() => restarted.host.repo.agent(agentId)?.nativeGoal === null);
    expect(restarted.adapter.sessions[0]!.resumedFrom).toEqual(session.nativeRef());
    expect(restarted.adapter.sessions[0]!.sent).toHaveLength(0);
    expect(restarted.host.repo.turns(agentId)).toHaveLength(1);
  });

  it("serializes pending initial goal mutations and keeps stop available", async () => {
    const adapter = goalAdapter();
    const start = adapter.start;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const mutate = vi.fn(async () => {
      await gate;
      return projection(adapter.sessions[0]!.nativeRef()!.nativeId);
    });
    adapter.start = async (opts) => {
      const session = await start(opts);
      session.updateGoal = mutate;
      return session;
    };
    const h = setup(undefined, adapter);
    const { workspaceId } = await ready(h);
    const created = await h.cmd("agent.create", { ...input, mentions: [], workspaceId });
    const agentId = created.result!.agentId!;
    await until(() => mutate.mock.calls.length === 1);
    const session = adapter.sessions[0]!;
    const nativeId = session.nativeRef()!.nativeId;
    expect((await h.cmd("agent.goal", { agentId, nativeId, action: { kind: "clear" } })).status).toBe("rejected");
    const cancel = session.cancel;
    session.cancel = async () => {
      throw new RuntimeError("busy", "Interrupt rejected");
    };
    await expect(h.host.runtime.stop(agentId)).rejects.toMatchObject({ code: "busy" });
    expect(h.host.runtime.isStopping(agentId)).toBe(false);
    session.cancel = cancel;
    await h.host.runtime.stop(agentId);
    expect(session.cancels).toBe(1);
    session.emit({ type: "turn.done", status: "interrupted", message: null });
    release();
    await until(() => !h.host.runtime.isActive(agentId));
    expect(h.host.repo.latestTurn(agentId)?.status).toBe("interrupted");
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it("resumes the same native thread with the new permissions before launching an automatic goal turn", async () => {
    const h = setup(undefined, goalAdapter());
    const { workspaceId } = await ready(h);
    const created = await h.cmd("agent.create", { ...input, mentions: [], workspaceId });
    const agentId = created.result!.agentId!;
    await until(() => h.host.repo.agent(agentId)?.nativeGoal?.status === "active");
    const session = h.adapter.sessions[0]!;
    const nativeId = session.nativeRef()!.nativeId;
    session.emit({ type: "turn.nativeAnchor", nativeTurnId: "first", goalContinuation: true });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
    session.setPermissionMode = async () => true;
    session.goalNeedsResume = () => true;
    expect(
      (await h.cmd("agent.configure", { agentId, model: null, effort: null, permissionMode: "auto" })).status,
    ).toBe("accepted");
    session.emit({ type: "turn.nativeAnchor", nativeTurnId: "obsolete", goalContinuation: true });
    await until(() => session.cancels === 1);
    expect((await h.cmd("agent.goal", { agentId, nativeId, action: { kind: "resume" } })).status).toBe("accepted");
    const resumed = h.adapter.sessions[1]!;
    expect(resumed.resumedFrom).toEqual(session.nativeRef());
    expect(resumed.options.permissionMode).toBe("auto");
    expect(session.closed).toBe(true);
    expect(resumed.sent).toHaveLength(0);
    expect(h.host.repo.turns(agentId)).toHaveLength(1);
  });

  it.each([false, true])(
    "accepts only advertised goal projections and keeps reporting separate from control (%s)",
    async (goalState) => {
      const h = setup(undefined, createControlledAdapter("fake", { ...fullCaps, goalState }));
      const { workspaceId } = await ready(h);
      const created = await h.cmd("agent.create", {
        ...input,
        startAsGoal: false,
        text: "hello",
        mentions: [],
        workspaceId,
      });
      const agentId = created.result!.agentId!;
      const session = await h.adapter.waitForSend(1);
      const nativeId = session.nativeRef()!.nativeId;
      session.emit({ type: "goal.updated", nativeId, goal: projection(nativeId) });
      session.emit({ type: "turn.nativeAnchor", nativeTurnId: "ordinary" });
      session.emit({ type: "turn.nativeAnchor", nativeTurnId: "unrelated", goalContinuation: true });
      session.emit({ type: "turn.done", status: "completed", message: null });
      await until(() => !h.host.runtime.isActive(agentId));
      expect(h.host.repo.latestTurn(agentId)?.nativeTurnId).toBe("ordinary");
      expect(h.host.repo.agent(agentId)?.nativeGoal ?? null).toEqual(goalState ? projection(nativeId) : null);
      expect((await h.cmd("agent.goal", { agentId, nativeId, action: { kind: "pause" } })).status).toBe("rejected");
      session.emit({ type: "turn.nativeAnchor", nativeTurnId: "unexpected", goalContinuation: true });
      await until(() => session.cancels === 1);
      expect(h.host.repo.turns(agentId)).toHaveLength(1);
    },
  );

  it("binds goal commands and events to the native thread and adopts continuations exactly once", async () => {
    const adapter = createControlledAdapter("fake", { ...fullCaps, goals: true });
    const start = adapter.start;
    const set = vi.fn();
    adapter.start = async (opts) => {
      const session = await start(opts);
      session.updateGoal = async (action) => {
        set(action);
        const nativeId = session.nativeRef()!.nativeId;
        const goal = {
          nativeId,
          objective: "ship",
          status: action.kind === "pause" ? ("paused" as const) : ("active" as const),
          tokensUsed: 24,
          timeUsedSeconds: 2,
          tokenBudget: null,
        };
        adapter.sessions[0]!.emit({ type: "goal.updated", nativeId, goal });
        return goal;
      };
      return session;
    };
    const h = setup(undefined, adapter);
    const { workspaceId } = await ready(h);
    const created = await h.cmd("agent.create", { ...input, mentions: [], workspaceId });
    const agentId = created.result?.agentId ?? "";
    expect(created.status).toBe("accepted");
    await until(() => h.host.repo.agent(agentId)?.nativeGoal?.status === "active");
    const s = adapter.sessions[0]!;
    const nativeId = s.nativeRef()!.nativeId;
    expect(h.host.repo.agent(agentId)?.title).toBe("ship");
    expect(set).toHaveBeenCalledWith({ kind: "set", objective: "ship" });
    s.emit({ type: "turn.nativeAnchor", nativeTurnId: "first", goalContinuation: true });
    s.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
    const pause = { agentId, nativeId, action: { kind: "pause" as const } };
    s.emit({ type: "turn.nativeAnchor", nativeTurnId: "first", goalContinuation: true });
    s.emit({ type: "session.title", title: "after duplicate anchor" });
    await until(() => h.host.repo.agent(agentId)?.title === "after duplicate anchor");
    expect(h.host.repo.turns(agentId)).toHaveLength(1);
    const principal = h.host.agentAccess.principalForAgent(agentId)!;
    expect(
      h.host.agentAccess.checkCommand(principal, { type: "agent.goal", commandId: "denied", ...pause })?.code,
    ).toBe("human_only");
    expect(
      h.host.agentAccess.checkCommand(principal, {
        type: "agent.create",
        ...input,
        mentions: [],
        workspaceId,
        commandId: "also-denied",
      })?.code,
    ).toBe("human_only");
    expect((await h.cmd("agent.goal", { ...pause, nativeId: "different" })).status).toBe("rejected");
    const paused = await h.cmd("agent.goal", pause, "pause-cmd");
    expect(paused.status).toBe("accepted");
    expect(await h.cmd("agent.goal", pause, "pause-cmd")).toEqual(paused);
    expect(set).toHaveBeenCalledTimes(2);
    await until(() => h.host.repo.agent(agentId)?.nativeGoal?.status === "paused");
    s.emit({ type: "goal.updated", nativeId: "foreign", goal: null });
    s.emit({ type: "session.title", title: "after stale event" });
    await until(() => h.host.repo.agent(agentId)?.title === "after stale event");
    expect(h.host.repo.agent(agentId)?.nativeGoal?.status).toBe("paused");
    expect((await h.cmd("agent.goal", { agentId, nativeId, action: { kind: "resume" } })).status).toBe("accepted");
    s.emit({ type: "turn.nativeAnchor", nativeTurnId: "continued", goalContinuation: true });
    await until(() => h.host.runtime.isActive(agentId));
    expect(h.host.repo.latestTurn(agentId)).toMatchObject({ index: 2, nativeTurnId: "continued" });
    s.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
    expect(items(h.host, agentId).filter((i) => i.kind === "user_message")).toHaveLength(1);
    const next = await h.cmd("agent.goal", { agentId, nativeId, action: { kind: "set", objective: "ship" } });
    expect(next.result?.runId).toBeTruthy();
    await until(() => set.mock.calls.length === 4);
    s.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
    expect(items(h.host, agentId).filter((i) => i.kind === "user_message")).toHaveLength(2);
    expect(s.sent).toHaveLength(0);
    expect((await h.cmd("agent.resetNativeSession", { agentId })).status).toBe("accepted");
    expect(h.host.repo.agent(agentId)?.nativeGoal).toBeNull();
  });

  it("rejects an unsupported first-turn goal before the adapter can start", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    expect((await h.cmd("agent.create", { ...input, mentions: [], workspaceId })).status).toBe("rejected");
    expect(h.adapter.sessions).toHaveLength(0);
  });

  it("permits advertised goalState controls, stamps completedTurnId on completion, and allows explicit goal resume adoption", async () => {
    const adapter = createControlledAdapter("fake", { ...fullCaps, goals: false, goalState: true });
    const actionsSeen: string[] = [];
    const origStart = adapter.start;
    adapter.start = async (opts) => {
      const session = await origStart(opts);
      const controlled = adapter.sessions.at(-1)!;
      const nativeId = session.nativeRef()!.nativeId;
      session.updateGoal = async (action) => {
        actionsSeen.push(action.kind);
        if (action.kind === "resume") {
          controlled.emit({ type: "turn.nativeAnchor", nativeTurnId: "resumed-1", goalContinuation: true });
          const resumed = {
            ...projection(nativeId),
            status: "active" as const,
            controls: { pause: true, resume: true, clear: true, edit: false, budget: false, refresh: false },
          };
          controlled.emit({ type: "goal.updated", nativeId, goal: resumed });
          return resumed;
        }
        const paused = {
          ...projection(nativeId),
          status: "paused" as const,
          controls: { pause: true, resume: true, clear: true, edit: false, budget: false, refresh: false },
        };
        controlled.emit({ type: "goal.updated", nativeId, goal: paused });
        return paused;
      };
      return session;
    };
    const h = setup(undefined, adapter);
    const { workspaceId } = await ready(h);
    const created = await h.cmd("agent.create", {
      ...input,
      startAsGoal: false,
      text: "start",
      mentions: [],
      workspaceId,
    });
    const agentId = created.result!.agentId!;
    await until(() => adapter.sessions.length === 1);
    const session = adapter.sessions[0]!;
    const nativeId = session.nativeRef()!.nativeId;
    session.emit({
      type: "goal.updated",
      nativeId,
      goal: {
        ...projection(nativeId),
        controls: { pause: true, resume: true, clear: true, edit: false, budget: false, refresh: false },
      },
    });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));

    // Advertised pause succeeds; unadvertised edit & set are rejected.
    expect((await h.cmd("agent.goal", { agentId, nativeId, action: { kind: "pause" } })).status).toBe("accepted");
    expect((await h.cmd("agent.goal", { agentId, nativeId, action: { kind: "edit", objective: "nope" } })).status).toBe(
      "rejected",
    );
    expect((await h.cmd("agent.goal", { agentId, nativeId, action: { kind: "set", objective: "nope" } })).status).toBe(
      "rejected",
    );

    // Explicit resume adopts the resumed turn cleanly and stamps completedTurnId on complete.
    expect((await h.cmd("agent.goal", { agentId, nativeId, action: { kind: "resume" } })).status).toBe("accepted");
    await until(() => h.host.runtime.isActive(agentId));
    const resumedTurnId = h.host.repo.latestTurn(agentId)!.id;
    session.emit({
      type: "goal.updated",
      nativeId,
      goal: { ...projection(nativeId), status: "complete", timeUsedSeconds: 7 },
    });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
    expect(h.host.repo.agent(agentId)?.nativeGoal).toMatchObject({
      status: "complete",
      timeUsedSeconds: 7,
      completedTurnId: resumedTurnId,
    });
    expect(actionsSeen).toEqual(["pause", "resume"]);
  });
});

describe("work model", () => {
  it("reads native model efforts for one workspace and shares concurrent lookups until refresh", async () => {
    const adapter = createControlledAdapter("opencode");
    const read = vi.fn(async (cwd: string, model: string) => {
      expect(cwd).toBe(realpathSync(join(h.dir, "repo")));
      return { efforts: [model], defaultEffort: model };
    });
    adapter.modelEffortOptions = read;
    const h = setup(undefined, adapter);
    const { workspaceId } = await ready(h);
    const app = createApp(h.host);
    const options = (model: string, id = workspaceId, authenticate = true, refresh = false) =>
      app.request(`/api/workspaces/${id}/model-effort-options`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authenticate ? { authorization: `Bearer ${h.host.token}` } : {}),
        },
        body: JSON.stringify({ executor: "opencode", model, refresh }),
      });

    expect((await options("first", "missing")).status).toBe(404);
    expect((await options("first", workspaceId, false)).status).toBe(401);
    expect(read).not.toHaveBeenCalled();
    const versions = await Promise.all([options("first"), options("first")]);
    for (const response of versions)
      expect(await response.json()).toEqual({ efforts: ["first"], defaultEffort: "first" });
    expect(read).toHaveBeenCalledTimes(1);
    expect(await (await options("second")).json()).toEqual({ efforts: ["second"], defaultEffort: "second" });
    // Unchanged executor identity preserves cached effort options across routine refreshes.
    await h.host.executors.refresh();
    expect((await options("first")).status).toBe(200);
    expect(read).toHaveBeenCalledTimes(2);
    // Changing executor identity (e.g. upgraded binary version) invalidates cached effort options.
    const prevProbe = adapter.probe;
    adapter.probe = async (...args) => ({ ...(await prevProbe(...args)), version: "1.0.1" });
    await h.host.executors.refresh();
    expect((await options("first")).status).toBe(200);
    expect(read).toHaveBeenCalledTimes(3);
    expect((await options("first", workspaceId, true, true)).status).toBe(200);
    expect(read).toHaveBeenCalledTimes(4);
  });

  it.each(["m", null])(
    "publishes an effort change to the anchored turn with model %s and keeps the next-turn preference",
    async (model) => {
      const adapter = createControlledAdapter();
      const open = adapter.start;
      const update = vi.fn(async () => "applied" as const);
      adapter.start = async (options) => {
        const session = await open(options);
        session.updateTurnEffort = update;
        return session;
      };
      const h = setup(undefined, adapter);
      const { workspaceId } = await ready(h);
      const created = await h.cmd("agent.create", {
        workspaceId,
        executor: "fake",
        model,
        effort: "low",
        permissionMode: "ask",
        parentId: null,
        text: "Start",
        mentions: [],
      });
      const agentId = created.result?.agentId ?? "";
      const first = await adapter.waitForSend(1);
      first.emit({ type: "turn.nativeAnchor", nativeTurnId: "native-1" });
      await until(() => h.host.repo.latestTurn(agentId)?.nativeTurnId === "native-1");
      const receipt = await h.cmd("agent.configure", { agentId, model, effort: "high", permissionMode: "ask" });
      expect(receipt.result?.effortEffect).toBe("applied");
      expect(update).toHaveBeenCalledExactlyOnceWith("native-1", "high");
      expect(h.host.repo.agent(agentId)).toMatchObject({ model, effort: "high" });
      await h.cmd("agent.configure", { agentId, model: "other", effort: "low", permissionMode: "ask" });
      expect(update).toHaveBeenCalledTimes(1);
    },
  );

  it.each([true, false])(
    "applies model configuration at the next turn boundary (native update %s)",
    async (nativeUpdate) => {
      const adapter = createControlledAdapter();
      const configure = vi.fn(async () => nativeUpdate);
      const open = adapter.start;
      adapter.start = async (options) => {
        const session = await open(options);
        session.configureModel = configure;
        return session;
      };
      const h = setup(undefined, adapter);
      const { workspaceId } = await ready(h);
      const original = { model: "old-model", effort: "low" };
      const selected = { model: "new-model", effort: "high" };
      const created = await h.cmd("agent.create", {
        workspaceId,
        executor: "fake",
        ...original,
        permissionMode: "ask",
        parentId: null,
        text: "Start",
        mentions: [],
      });
      expect(created.status).toBe("accepted");
      const agentId = created.result?.agentId ?? "";
      const first = await adapter.waitForSend(1);
      expect(first.options).toMatchObject(original);
      expect((await h.cmd("agent.configure", { agentId, ...selected, permissionMode: "ask" })).status).toBe("accepted");
      expect(configure).not.toHaveBeenCalled();

      first.emit({ type: "turn.done", status: "completed", message: null });
      await until(() => !h.host.runtime.isActive(agentId));
      expect((await h.cmd("agent.send", { agentId, text: "Next", mode: "queue", mentions: [] })).status).toBe(
        "accepted",
      );
      const next = nativeUpdate ? await adapter.waitForSend(1, 2) : await adapter.waitForSend(2);
      expect(configure).toHaveBeenCalledExactlyOnceWith(selected, original);
      expect(next.nativeRef()).toEqual(first.nativeRef());
      expect(first.closed).toBe(!nativeUpdate);
      if (!nativeUpdate) expect(next.options).toMatchObject(selected);
    },
  );

  it("starts with the personal project and registers a directory once", async () => {
    const h = setup();
    const snap = h.host.snapshot();
    expect(snap.projects.map((p) => p.name)).toEqual(["Personal"]);
    expect(snap.workspaces[0]?.role).toBe("home");
    const { projectId, workspaceId } = await ready(h);
    const again: Receipt = await h.cmd("workspace.add", { projectId, path: join(h.dir, "repo"), name: null });
    expect(again.status).toBe("rejected");
    expect(again.error?.code).toBe("already_registered");
    expect(again.result?.workspaceId).toBe(workspaceId);
    const personalId = snap.projects[0]?.id ?? "";
    expect((await h.cmd("project.delete", { projectId: personalId })).error?.code).toBe("forbidden");
    const del = await h.cmd("project.delete", { projectId });
    expect(del.status).toBe("accepted");
    expect(del.result?.deletedWorkspaces).toBe("1");
    expect(h.host.snapshot().projects.some((p) => p.id === projectId)).toBe(false);
    expect(h.host.snapshot().workspaces.some((w) => w.id === workspaceId)).toBe(false);
    expect(existsSync(join(h.dir, "repo"))).toBe(true);
  });

  it("cascade-deletes a project with active and archived workspaces, running agents, schedules, and FTS without touching primary repo files", async () => {
    const adapter = createControlledAdapter();
    const h = setup(undefined, adapter);
    const { projectId, workspaceId } = await ready(h);
    const secondDir = join(h.dir, "archived-ws");
    mkdirSync(secondDir);
    const secondRes = await h.cmd("workspace.add", { projectId, path: secondDir, name: "Archived WS" });
    expect(secondRes.status).toBe("accepted");
    const secondWsId = secondRes.result?.workspaceId ?? "";
    expect((await h.cmd("workspace.archive", { workspaceId: secondWsId, archived: true })).status).toBe("accepted");

    const created = await h.cmd("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Running work in doomed project",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result?.agentId ?? "";
    await adapter.waitForSend(1);
    expect(h.host.runtime.isActive(agentId)).toBe(true);

    const sched = await h.cmd("schedule.create", {
      workspaceId,
      enabled: true,
      spec: {
        title: "Nightly check",
        cadence: { kind: "daily", hour: 9, minute: 0 },
        timeZone: "UTC",
        missedPolicy: "skip",
        target: {
          kind: "new",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "ask",
          text: "Run check",
        },
      },
    });
    expect(sched.status).toBe("accepted");
    const scheduleId = sched.result?.scheduleId ?? "";

    const beforeSeq = h.host.snapshot().seq;
    const del = await h.cmd("project.delete", { projectId });
    expect(del.status, del.error?.message).toBe("accepted");
    expect(del.result?.deletedWorkspaces).toBe("2");
    expect(del.result?.deletedAgents).toBe("1");
    expect(h.host.runtime.isActive(agentId)).toBe(false);

    const after = h.host.snapshot();
    expect(after.projects.some((p) => p.id === projectId)).toBe(false);
    expect(after.workspaces.some((w) => w.projectId === projectId)).toBe(false);
    expect(after.agents.some((a) => a.id === agentId)).toBe(false);
    expect((after.schedules ?? []).some((s) => s.id === scheduleId)).toBe(false);
    expect(h.host.repo.eventsSince(beforeSeq).map((e) => e.type)).toEqual(
      expect.arrayContaining(["workspace.deleted", "project.deleted"]),
    );
    // Primary workspace directories on disk are untouched.
    expect(existsSync(join(h.dir, "repo"))).toBe(true);
    expect(existsSync(secondDir)).toBe(true);
    // FTS5 search remains healthy after cascade deletion.
    const res = h.host.history.search({ q: "doomed project" }, { kind: "operator" });
    expect(res.hits).toHaveLength(0);
  });

  it("returns the original receipt for a repeated commandId", async () => {
    const h = setup();
    const a = await h.cmd("project.create", { name: "Once" }, "same-command-id");
    const b = await h.cmd("project.create", { name: "Once" }, "same-command-id");
    expect(b).toEqual(a);
    expect(h.host.snapshot().projects.filter((p) => p.name === "Once")).toHaveLength(1);
  });

  it("creates the folder's Project only when its Workspace can be registered", async () => {
    const h = setup();
    const path = join(h.dir, "new project");
    const input = { projectId: null, path, name: "Local checkout" };
    const before = h.host.snapshot();
    expect((await h.cmd("workspace.add", input)).error?.code).toBe("invalid_path");
    expect(h.host.snapshot()).toEqual(before);

    mkdirSync(path);
    const added = await h.cmd("workspace.add", input, "same-workspace-command");
    expect(added.status).toBe("accepted");
    expect(await h.cmd("workspace.add", input, "same-workspace-command")).toEqual(added);
    const after = h.host.snapshot();
    expect(after.projects.slice(1)).toMatchObject([{ id: added.result?.projectId, name: "new project" }]);
    expect(after.workspaces.slice(1)).toMatchObject([
      { id: added.result?.workspaceId, projectId: added.result?.projectId, name: "Local checkout" },
    ]);
    expect(h.host.repo.eventsSince(before.seq).map((event) => event.type)).toEqual([
      "project.upserted",
      "workspace.upserted",
    ]);
  });

  it("excludes settled failure/review attention from observeLocalActivity pendingAgents while counting running/waiting/approval work", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const created = await h.cmd("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Check activity observation",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result?.agentId ?? "";
    const session = await h.adapter.waitForSend(1);

    // While running, activeAgents is 1 and pendingAgents is 0.
    expect(h.host.observeLocalActivity()).toMatchObject({ activeAgents: 1, pendingAgents: 0, busyJobs: 0 });

    // Failed turn sets attention = "failure" and state = "failed": must NOT keep pendingAgents > 0!
    session.emit({ type: "turn.done", status: "failed", message: "boom" });
    await until(() => !h.host.runtime.isActive(agentId));
    expect(h.host.repo.agent(agentId)?.attention).toBe("failure");
    expect(h.host.observeLocalActivity()).toMatchObject({ activeAgents: 0, pendingAgents: 0, busyJobs: 0 });

    // Blocking approval attention MUST count in pendingAgents.
    const failedAgent = h.host.repo.agent(agentId);
    if (!failedAgent) throw new Error("Missing agent");
    h.host.repo.write(() => h.host.repo.saveAgent({ ...failedAgent, state: "waiting", attention: "approval" }));
    expect(h.host.observeLocalActivity()).toMatchObject({ activeAgents: 1, pendingAgents: 1 });

    // Non-blocking review attention MUST NOT block idle restart.
    h.host.repo.write(() => h.host.repo.saveAgent({ ...failedAgent, state: "idle", attention: "review" }));
    expect(h.host.observeLocalActivity()).toMatchObject({ activeAgents: 0, pendingAgents: 0 });
  });
});

describe("agent runtime", () => {
  it("streams a turn into persisted items", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const r = await h.cmd("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "整理一下 README",
      mentions: [],
    });
    expect(r.status).toBe("accepted");
    const agentId = r.result?.agentId ?? "";
    const s = await h.adapter.waitForSend(1);
    expect(s.options.cwd).toContain("repo");
    expect(s.options.permissionMode).toBe("ask");
    const deltas: string[] = [];
    h.host.repo.subscribe((e) => {
      if (e.type === "item.delta") deltas.push(e.delta);
    });
    s.emit({ type: "text.delta", key: "m1", delta: "好的，" });
    s.emit({ type: "text.delta", key: "m1", delta: "已整理。" });
    s.emit({ type: "tool.started", callId: "c1", toolKind: "read", title: "README.md", input: {}, locations: [] });
    s.emit({ type: "tool.done", callId: "c1", status: "completed", output: "# hi", exitCode: null, diffs: null });
    s.emit({
      type: "tool.started",
      callId: "web",
      toolKind: "search",
      title: "Web search",
      input: null,
      locations: [],
    });
    s.emit({
      type: "tool.done",
      callId: "web",
      status: "completed",
      details: { toolKind: "fetch", title: "https://example.com/", input: { url: "https://example.com/" } },
      output: null,
      exitCode: null,
      diffs: null,
    });
    s.emit({ type: "plan.updated", entries: [{ text: "读取", status: "completed" }] });
    s.emit({ type: "text.done", key: "m1", text: "好的，已整理。" });
    s.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => h.host.repo.agent(agentId)?.state === "idle");
    expect(deltas).toEqual(["已整理。"]);
    const threadItems = items(h.host, agentId);
    expect(threadItems.map((i) => i.kind)).toEqual(["user_message", "agent_message", "tool_call", "tool_call", "plan"]);
    expect(threadItems[2]).toMatchObject({ callId: "c1", title: "README.md", input: {}, output: "# hi" });
    expect(threadItems[3]).toMatchObject({
      callId: "web",
      toolKind: "fetch",
      title: "https://example.com/",
      input: { url: "https://example.com/" },
      status: "completed",
    });
    const agent = h.host.repo.agent(agentId);
    expect(agent?.title).toBe("整理一下 README");
    expect(agent?.unread).toBe(true);
    expect(agent?.nativeRef?.nativeId).toBe("native-1");
  });

  it("waits for the user on a native permission request", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const r = await h.cmd("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "运行测试",
      mentions: [],
    });
    const agentId = r.result?.agentId ?? "";
    const s = await h.adapter.waitForSend(1);
    s.emit({
      type: "permission.requested",
      requestId: "req-1",
      toolCallId: null,
      title: "运行 pnpm test",
      detail: null,
      options: [
        { id: "approved", label: "允许一次", kind: "allow_once" },
        { id: "denied", label: "拒绝", kind: "reject_once" },
      ],
    });
    await until(() => h.host.repo.agent(agentId)?.attention === "approval");
    expect(h.host.repo.agent(agentId)?.state).toBe("waiting");
    await new Promise((r) => setTimeout(r, 30));
    expect(s.answers).toEqual([]); // nothing answered automatically
    expect(
      (await h.cmd("agent.answer", { agentId, requestId: "req-1", answer: { kind: "question", answers: null } })).error
        ?.code,
    ).toBe("invalid");
    const bad = await h.cmd("agent.answer", {
      agentId,
      requestId: "req-1",
      answer: { kind: "permission", optionId: "made-up" },
    });
    expect(bad.status).toBe("rejected");
    const ok = await h.cmd("agent.answer", {
      agentId,
      requestId: "req-1",
      answer: { kind: "permission", optionId: "denied" },
    });
    expect(ok.status).toBe("accepted");
    expect(s.answers).toEqual([{ requestId: "req-1", answer: { kind: "permission", optionId: "denied" } }]);
    const req = items(h.host, agentId).find((i) => i.kind === "permission_request");
    expect(req?.kind === "permission_request" && [req.status, req.decision]).toEqual(["answered", "拒绝"]);
    expect(h.host.repo.agent(agentId)?.attention).toBeNull();
  });

  it("keeps native questions answerable after invalid input and submits a corrected answer exactly once", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const created = await h.cmd("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "questions",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    const session = await h.adapter.waitForSend(1);
    const choice = {
      id: "env",
      header: null,
      prompt: "Environment",
      multiSelect: false,
      allowOther: false,
      options: [
        { label: "Test", description: null },
        { label: "Production", description: null },
      ],
    };
    session.emit({
      type: "question.requested",
      requestId: "form",
      questions: [
        { ...choice, required: true },
        { ...choice, id: "tags", allowOther: true, multiSelect: true, required: false },
        { ...choice, id: "note", options: [], required: false },
        { ...choice, id: "count", options: [], fieldKind: "number", required: false },
      ],
    });
    session.emit({ type: "question.requested", requestId: "other", questions: [choice] });
    const status = (id: string) =>
      items(h.host, agentId)
        .filter((item) => item.kind === "question")
        .find((item) => item.requestId === id)?.status;
    await until(() => status("other") === "pending");
    const submit = (answers: Record<string, string[]>, requestId = "form", commandId?: string) =>
      h.cmd("agent.answer", { agentId, requestId, answer: { kind: "question", answers } }, commandId);
    const invalid: Record<string, string[]>[] = [
      {},
      { env: [] },
      { env: ["  "] },
      { env: ["Test"], unknown: ["extra"] },
      { tags: ["Test"] },
      { env: ["Unlisted"] },
      { env: ["Test", "Production"] },
      { env: ["Test"], count: ["NaN"] },
    ];
    for (const answers of invalid) {
      expect((await submit(answers)).status).toBe("rejected");
      expect(status("form")).toBe("pending");
    }
    expect(session.answers).toEqual([]);
    expect((await submit({}, "other")).status).toBe("accepted");
    expect(status("other")).toBe("answered");
    expect(h.host.repo.agent(agentId)?.attention).toBe("question");
    const answers = { env: ["Test"], tags: ["Production", "custom"], note: ["arbitrary text"], count: ["3.5"] };
    const accepted = await submit(answers, "form", "corrected");
    expect(accepted.status).toBe("accepted");
    expect(await submit(answers, "form", "corrected")).toEqual(accepted);
    expect((await submit(answers)).status).toBe("rejected");
    expect(status("form")).toBe("answered");
    expect(session.answers).toEqual([
      { requestId: "other", answer: { kind: "question", answers: {} } },
      { requestId: "form", answer: { kind: "question", answers } },
    ]);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !h.host.runtime.isActive(agentId));
  });

  it("deduplicates repeated tool.started and permission.requested events for the same callId/requestId", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const r = await h.cmd("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "检查重复事件",
      mentions: [],
    });
    const agentId = r.result?.agentId ?? "";
    const s = await h.adapter.waitForSend(1);
    const toolEv = {
      type: "tool.started" as const,
      callId: "call-dup-1",
      toolKind: "execute" as const,
      title: "pnpm test",
      input: { command: "pnpm test" },
      locations: [],
    };
    const permEv = {
      type: "permission.requested" as const,
      requestId: "req-dup-1",
      toolCallId: "call-dup-1",
      title: "pnpm test",
      detail: null,
      options: [
        { id: "allow", label: "允许本次", kind: "allow_once" as const },
        { id: "deny", label: "拒绝", kind: "reject_once" as const },
      ],
    };
    s.emit(toolEv);
    s.emit(toolEv);
    s.emit(permEv);
    s.emit(permEv);
    await until(() => h.host.repo.agent(agentId)?.attention === "approval");
    await new Promise((res) => setTimeout(res, 20));

    const toolItems = items(h.host, agentId).filter((i) => i.kind === "tool_call" && i.callId === "call-dup-1");
    const permItems = items(h.host, agentId).filter(
      (i) => i.kind === "permission_request" && i.requestId === "req-dup-1",
    );
    expect(toolItems).toHaveLength(1);
    expect(permItems).toHaveLength(1);
  });

  it("stops through the native interrupt and marks unconfirmed stops unknown", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const base = {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask" as const,
      parentId: null,
      mentions: [],
    };
    const a = (await h.cmd("agent.create", { ...base, text: "one" })).result?.agentId ?? "";
    const s = await h.adapter.waitForSend(1);
    await h.cmd("agent.stop", { agentId: a });
    expect(s.cancels).toBe(1);
    s.emit({ type: "turn.done", status: "interrupted", message: null });
    await until(() => h.host.repo.agent(a)?.state === "interrupted");
    expect(h.host.repo.turns(a)[0]).toMatchObject({ status: "interrupted", interruptionKind: "user_stop" });
    expect(h.host.repo.items(a).some((i) => i.kind === "note" && i.text === "Stop requested")).toBe(false);

    const b = (await h.cmd("agent.create", { ...base, text: "two" })).result?.agentId ?? "";
    await h.adapter.waitForSend(2);
    await h.cmd("agent.stop", { agentId: b });
    await until(() => h.host.repo.agent(b)?.state === "unknown"); // Agent never confirmed
  });

  it("marks a turn unknown when the Agent process dies and resumes the native session after review", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const a =
      (
        await h.cmd("agent.create", {
          workspaceId,
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "ask",
          parentId: null,
          text: "hi",
          mentions: [],
        })
      ).result?.agentId ?? "";
    const s = await h.adapter.waitForSend(1);
    s.crash();
    await until(() => h.host.repo.agent(a)?.state === "unknown");
    expect(h.host.repo.turns(a)[0]?.status).toBe("unknown");
    const retry = { agentId: a, text: "again", mentions: [], mode: "queue" } as const;
    expect((await h.cmd("agent.send", { ...retry, mentions: [] })).error?.code).toBe("run_conflict");
    const run = h.host.scheduler.recentRuns().find((entry) => entry.agentId === a);
    if (!run) throw new Error("Missing unresolved run");
    expect((await h.cmd("workRun.release", { runId: run.id, revision: run.revision })).status).toBe("accepted");
    expect((await h.cmd("agent.send", { ...retry, mentions: [] })).status).toBe("accepted");
    const s2 = await h.adapter.waitForSend(2);
    expect(s2.resumedFrom?.nativeId).toBe("native-1");
  });

  it("queues, edits, moves, and withdraws follow-ups in order", async () => {
    const plain = createControlledAdapter("plain", { ...fullCaps });
    const h = setup(undefined, plain);
    const { workspaceId } = await ready(h);
    const a =
      (
        await h.cmd("agent.create", {
          workspaceId,
          executor: "plain",
          model: null,
          effort: null,
          permissionMode: "ask",
          parentId: null,
          text: "first",
          mentions: [],
        })
      ).result?.agentId ?? "";
    const s = await plain.waitForSend(1);
    const queue = async (text: string) =>
      (await h.cmd("agent.send", { agentId: a, text, mentions: [], mode: "queue" })).result?.followUpId ?? "";
    const second = await queue("second");
    const third = await queue("third");
    const withdrawn = await queue("withdrawn");
    expect(second && third && withdrawn).toBeTruthy();
    expect(
      (
        await h.cmd("agent.followUp.edit", {
          agentId: a,
          itemId: third,
          revision: 0,
          text: "updated third",
          mentions: [],
        })
      ).status,
    ).toBe("accepted");
    expect(
      (
        await h.cmd("agent.followUp.edit", {
          agentId: a,
          itemId: third,
          revision: 0,
          text: "stale edit",
          mentions: [],
        })
      ).error?.code,
    ).toBe("follow_up_changed");
    expect(
      (
        await h.cmd("agent.followUp.move", {
          agentId: a,
          itemId: third,
          relativeToId: second,
          side: "before",
        })
      ).status,
    ).toBe("accepted");
    expect((await h.cmd("agent.followUp.withdraw", { agentId: a, itemId: withdrawn })).status).toBe("accepted");
    s.emit({ type: "turn.done", status: "completed", message: null });
    await plain.waitForSend(1, 2);
    expect(s.sent.map((i) => i.text)).toEqual(["first", "updated third"]);
    s.emit({ type: "turn.done", status: "completed", message: null });
    await plain.waitForSend(1, 3);
    expect(s.sent.map((i) => i.text)).toEqual(["first", "updated third", "second"]);
    s.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => h.host.repo.agent(a)?.state === "idle");
    expect(h.host.repo.turns(a)).toHaveLength(3);
  });

  it("settles running work as unknown after a Host restart", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const a =
      (
        await h.cmd("agent.create", {
          workspaceId,
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "ask",
          parentId: null,
          text: "long",
          mentions: [],
        })
      ).result?.agentId ?? "";
    await h.adapter.waitForSend(1);
    const second = setup(h.dir, createControlledAdapter());
    expect(second.host.repo.agent(a)?.state).toBe("unknown");
    expect(second.host.repo.turns(a)[0]?.message).toContain("Host restarted");
  });
});

describe("send receipt replay", () => {
  async function running() {
    const h = setup();
    const { workspaceId } = await ready(h);
    const created = await h.cmd("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "initial",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    const session = await h.adapter.waitForSend(1);
    return { h, agentId, session, input: { agentId, text: "Follow up", mentions: [] } };
  }

  it("replays a queue receipt once and rejects a changed payload", async () => {
    const { h, input } = await running();
    const enqueue = vi.spyOn(h.host.runtime, "enqueue");
    const send = () => h.cmd("agent.send", { ...input, mode: "queue" }, "queued");
    const receipt = await send();
    expect(receipt.status).toBe("accepted");
    expect(h.host.repo.receipt("queued")).toEqual(receipt);
    expect(await send()).toEqual(receipt);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((await h.cmd("agent.send", { ...input, text: "Different", mode: "queue" }, "queued")).error?.code).toBe(
      "command_conflict",
    );
    await h.host.close();
    const reopened = setup(h.dir);
    expect(reopened.host.repo.receipt("queued")).toEqual(receipt);
  });

  it("shares an in-flight native acknowledgement with a concurrent replay", async () => {
    const { h, session, input } = await running();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let acknowledge!: () => void;
    const ack = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    const steer = vi.spyOn(session, "steer").mockImplementation(async () => {
      markStarted();
      await ack;
    });
    const pending = h.cmd("agent.send", { ...input, mode: "steer" }, "steered");
    await started;
    const replay = h.cmd("agent.send", { ...input, mode: "steer" }, "steered");
    acknowledge();
    expect((await pending).status).toBe("accepted");
    expect(steer).toHaveBeenCalledTimes(1);
    expect(await replay).toEqual(await pending);
  });

  it.each(["rejected", "outcome_unknown"])("retains the receipt after a %s native send and replay", async (status) => {
    const { h, session, input } = await running();
    const failure = status === "rejected" ? new RuntimeError("rejected", "Refused") : new Error("Lost acknowledgement");
    const steer = vi.spyOn(session, "steer").mockRejectedValue(failure);
    const send = () => h.cmd("agent.send", { ...input, mode: "steer" }, "failed-steer");
    if (status === "rejected") expect((await send()).status).toBe("rejected");
    else await expect(send()).rejects.toThrow("Lost acknowledgement");
    const original = h.host.repo.receipt("failed-steer");
    expect(original?.error?.code).toBe(status);
    expect(await send()).toEqual(original);
    expect(steer).toHaveBeenCalledTimes(1);
  });
});

describe("http", () => {
  it("validates listener settings and retains an owner-only token across reads", () => {
    expect(loadConfig({}).host).toBe("127.0.0.1");
    expect(loadConfig({}, ["--port", "0"]).port).toBe(0);
    expect(() => loadConfig({ RAMULUS_HOST_LISTEN: " " })).toThrow("listen address");
    expect(() => loadConfig({ RAMULUS_HOST_PORT: "" })).toThrow("Host port");
    expect(() => loadConfig({}, ["--listen", "--port", "0"])).toThrow("Missing value");

    const dir = mkdtempSync(join(tmpdir(), "ramulus-token-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const token = loadToken(dir);
    expect(token).toMatch(/^[\w-]{43}$/);
    expect(loadToken(dir)).toBe(token);
    if (process.platform !== "win32") expect(statSync(join(dir, "token")).mode & 0o777).toBe(0o600);
    writeFileSync(join(dir, "token"), "\n");
    expect(() => loadToken(dir)).toThrow("Host token is empty");
  });

  it("requires the token or a paired browser session", async () => {
    const h = setup();
    const app = createApp(h.host);
    expect((await app.request("/api/snapshot")).status).toBe(401);
    const auth = { authorization: `Bearer ${h.host.token}` };
    expect((await app.request("/api/snapshot", { headers: auth })).status).toBe(200);

    const { code } = (await (await app.request("/api/pair-codes", { method: "POST", headers: auth })).json()) as {
      code: string;
    };
    const paired = await app.request("/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(paired.status).toBe(200);
    expect(paired.headers.get("cache-control")).toBe("no-store");
    const cookie = (paired.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(paired.headers.get("set-cookie")).toMatch(/HttpOnly/i);
    expect((await app.request("/api/snapshot", { headers: { cookie } })).status).toBe(200);
    // Single use.
    const reuse = await app.request("/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(reuse.status).toBe(401);
    // Cross-site write with the cookie is refused.
    const cross = await app.request("http://localhost/api/commands", {
      method: "POST",
      headers: { cookie, origin: "https://evil.example", host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ type: "project.create", commandId: "c-cross-site", name: "x" }),
    });
    expect(cross.status).toBe(403);
    const cookiePost = (origin: string, contentType: string) =>
      app.request("http://localhost/api/commands", {
        method: "POST",
        headers: { cookie, origin, "content-type": contentType },
        body: JSON.stringify({ type: "project.create", commandId: "c-browser-post", name: "Browser" }),
      });
    expect((await cookiePost("https://localhost", "application/json")).status).toBe(403);
    expect((await cookiePost("null", "application/json")).status).toBe(403);
    expect((await cookiePost("http://localhost", "text/plain")).status).toBe(400);
    expect((await cookiePost("http://localhost", "application/json; charset=utf-8")).status).toBe(200);
    const invalidBearer = await app.request("/api/snapshot", { headers: { cookie, authorization: "Bearer invalid" } });
    expect(invalidBearer.status).toBe(401);
    // Token requests are allowed cross-origin; cookie sessions are never offered to other origins.
    const pre = await app.request("/api/snapshot", { method: "OPTIONS", headers: { origin: "http://localhost:5173" } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-credentials")).toBeNull();
    const tok = await app.request("/api/snapshot", { headers: { ...auth, origin: "http://localhost:5173" } });
    expect(tok.headers.get("access-control-allow-origin")).toBe("*");
    const ck = await app.request("/api/snapshot", { headers: { cookie, origin: "http://localhost:5173" } });
    expect(ck.headers.get("access-control-allow-origin")).toBeNull();
    // A browser session cannot mint pairing codes.
    expect(
      (
        await app.request("/api/pair-codes", {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
        })
      ).status,
    ).toBe(403);
  });

  it("expires pairing codes and browser sessions at their advertised deadlines", () => {
    const { auth } = setup().host;
    const now = Date.now();
    const expired = auth.createPairCode(now);
    const live = auth.createPairCode(now);
    if (!expired || !live) throw new Error("pairing codes unavailable");
    expect(auth.redeem(expired.code, expired.expiresAt)).toBeNull();
    const id = auth.redeem(live.code, now) ?? undefined;
    const limit = now + SESSION_MAX_AGE * 1000;
    expect(auth.checkSession(id, limit - 1)).toBe(true);
    expect(auth.checkSession(id, limit)).toBe(false);
  });

  it("rejects oversized JSON before executing commands or consuming pairing codes", async () => {
    const h = setup();
    const app = createApp(h.host);
    const headers = { authorization: `Bearer ${h.host.token}`, "content-type": "application/json" };
    const seq = h.host.repo.lastSeq();
    const command = { type: "project.create", commandId: "c-large-name", name: "x".repeat(1024 * 1024) };
    const oversized = await app.request("/api/commands", { method: "POST", headers, body: JSON.stringify(command) });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({ error: { code: "body_too_large" } });
    expect(h.host.repo.lastSeq()).toBe(seq);

    const pair = h.host.auth.createPairCode();
    if (!pair) throw new Error("pairing code unavailable");
    const redeem = (body: string) =>
      app.request("/api/pair", { method: "POST", headers: { "content-type": "application/json" }, body });
    expect((await redeem(JSON.stringify({ code: pair.code, extra: "x".repeat(4096) }))).status).toBe(413);
    expect((await redeem(JSON.stringify({ code: pair.code }))).status).toBe(200);
  });

  it("streams events after a command over SSE", async () => {
    const h = setup();
    const app = createApp(h.host);
    const auth = { authorization: `Bearer ${h.host.token}` };
    const since = h.host.snapshot().seq;
    const ctrl = new AbortController();
    const res = await app.request(`/api/events?since=${since}`, { headers: auth, signal: ctrl.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    await app.request("/api/commands", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ type: "project.create", commandId: "c-sse-test-1", name: "SSE" }),
    });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    let text = "";
    while (!text.includes('"SSE"')) text += new TextDecoder().decode((await reader.read()).value);
    ctrl.abort();
    await reader.cancel();
    expect(text).toContain("event: host");
    expect((await app.request("/api/events?since=999999", { headers: auth })).status).toBe(410);
  });

  it("keeps HEAD passive and unsubscribes after a Node HTTP disconnect", async () => {
    const h = setup();
    const repo = h.host.repo;
    const detached = vi.fn();
    const subscribe = repo.subscribe.bind(repo);
    const subscribed = vi.spyOn(repo, "subscribe").mockImplementation((listener) => {
      const off = subscribe(listener);
      return () => {
        off();
        detached();
      };
    });
    const server = createServer(getRequestListener(createApp(h.host).fetch, { overrideGlobalObjects: false }));
    server.listen(0, "127.0.0.1");
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
          server.closeAllConnections();
        }),
    );
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("HTTP server address unavailable");
    const headers = { authorization: `Bearer ${h.host.token}` };
    const origin = `http://127.0.0.1:${address.port}`;
    const url = `${origin}/api/events?since=${repo.lastSeq()}`;
    const head = await fetch(url, { method: "HEAD", headers, signal: AbortSignal.timeout(2000) });
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(subscribed).not.toHaveBeenCalled();

    const abort = new AbortController();
    cleanup.push(() => abort.abort());
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(2000)]),
    });
    expect(response.status).toBe(200);
    expect(subscribed).toHaveBeenCalledTimes(1);
    abort.abort();
    await until(() => detached.mock.calls.length === 1);

    const pair = h.host.auth.createPairCode();
    if (!pair) throw new Error("pairing code unavailable");
    const redeem = (body: string) =>
      fetch(`${origin}/api/pair`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(2000),
      });
    const oversized = await redeem(JSON.stringify({ code: pair.code, extra: "x".repeat(4096) }));
    expect(oversized.status).toBe(413);
    await oversized.text();
    const paired = await redeem(JSON.stringify({ code: pair.code }));
    expect(paired.status).toBe(200);
    expect(paired.headers.get("set-cookie")).toContain("SameSite=Lax");
    await paired.text();
  });

  it("disconnects a lagging event reader and replays its durable event on reconnect", async () => {
    const h = setup();
    const app = createApp(h.host);
    const headers = { authorization: `Bearer ${h.host.token}` };
    const since = h.host.repo.lastSeq();
    const url = `/api/events?since=${since}`;
    const signal = AbortSignal.timeout(2000);
    const res = await app.request(url, { headers, signal });
    await h.cmd("project.create", { name: "Replay" });
    // Publish a burst of ordinary deltas while the response has no reader.
    for (let offset = 0; offset < 260; offset++) {
      h.host.repo.delta({ type: "item.delta", agentId: "agent", itemId: "item", field: "text", offset, delta: "x" });
    }
    await res.text();
    expect(signal.aborted).toBe(false);

    const replay = await app.request(url, { headers, signal: AbortSignal.timeout(2000) });
    const reader = replay.body?.getReader();
    if (!reader) throw new Error("event stream unavailable");
    try {
      const { value } = await reader.read();
      const frame = new TextDecoder().decode(value);
      expect(frame).toContain(`id: ${since + 1}\n`);
      expect(frame).toContain('"name":"Replay"');
    } finally {
      await reader.cancel();
    }
  });

  it("reads workspace files without escaping the workspace", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const app = createApp(h.host);
    const auth = { authorization: `Bearer ${h.host.token}` };
    const list = (await (
      await app.request(`/api/workspaces/${workspaceId}/files?path=`, { headers: auth })
    ).json()) as {
      name: string;
    }[];
    expect(list.map((e) => e.name)).toEqual(["README.md"]);
    const file = (await (
      await app.request(`/api/workspaces/${workspaceId}/file?path=README.md`, { headers: auth })
    ).json()) as {
      text: string;
    };
    expect(file.text).toBe("# hi\n");
    expect(
      (await app.request(`/api/workspaces/${workspaceId}/file?path=../host/token`, { headers: auth })).status,
    ).toBe(400);
  });

  it("streams authorized preview bytes as an attachment and enforces the format size limit", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const root = join(h.dir, "repo");
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';
    writeFileSync(join(root, "diagram.svg"), svg);
    writeFileSync(join(root, "oversize.svg"), "");
    truncateSync(join(root, "oversize.svg"), 32 * 1024 * 1024 + 1);
    const app = createApp(h.host);
    const headers = { authorization: `Bearer ${h.host.token}`, origin: "http://renderer.invalid" };
    const preview = (path: string) => `/api/workspaces/${workspaceId}/file-preview?path=${encodeURIComponent(path)}`;
    expect((await app.request(preview("diagram.svg"))).status).toBe(401);
    const response = await app.request(preview("diagram.svg"), { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toBe("attachment");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(await response.text()).toBe(svg);
    const head = await app.request(preview("diagram.svg"), { headers, method: "HEAD" });
    expect(head.headers.get("content-length")).toBe(String(svg.length));
    expect(await head.text()).toBe("");
    const etag = response.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(head.headers.get("etag")).toBe(etag);
    const conditional = { ...headers, "if-none-match": etag! };
    const unchanged = await app.request(preview("diagram.svg"), { headers: conditional });
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe("");
    expect((await app.request(preview("diagram.svg"), { headers: { "if-none-match": etag! } })).status).toBe(401);
    const replacement = svg.replace('width="1"', 'width="2"');
    writeFileSync(join(root, "replacement.svg"), replacement);
    renameSync(join(root, "replacement.svg"), join(root, "diagram.svg"));
    const changed = await app.request(preview("diagram.svg"), { headers: conditional });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
    expect(await changed.text()).toBe(replacement);
    expect((await app.request(preview("oversize.svg"), { headers })).status).toBe(413);
    expect((await app.request(preview("README.md"), { headers })).status).toBe(400);
    expect((await app.request(preview("../diagram.svg"), { headers })).status).toBe(400);
  });

  it.skipIf(process.platform === "win32")(
    "lists only in-workspace file targets and accepts names starting with dots",
    async () => {
      const h = setup();
      const { workspaceId } = await ready(h);
      const root = join(h.dir, "repo");
      const marker = join(h.dir, "marker.txt");
      writeFileSync(marker, "marker");
      writeFileSync(join(root, "..notes"), "notes");
      symlinkSync("README.md", join(root, "local-link"));
      symlinkSync(marker, join(root, "external-link"));
      const app = createApp(h.host);
      const headers = { authorization: `Bearer ${h.host.token}` };
      const base = `/api/workspaces/${workspaceId}`;
      const list = await app.request(`${base}/files`, { headers });
      const entries = (await list.json()) as { name: string }[];
      expect(entries.map((entry) => entry.name).sort()).toEqual(["..notes", "README.md", "local-link"]);
      expect(await (await app.request(`${base}/file?path=..notes`, { headers })).json()).toMatchObject({
        text: "notes",
      });
      expect(await (await app.request(`${base}/file?path=local-link`, { headers })).json()).toMatchObject({
        text: "# hi\n",
      });
      expect((await app.request(`${base}/file?path=external-link`, { headers })).status).toBe(403);
    },
  );

  it("requires the local Host to own the workspace used for files and terminals", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const ws = h.host.repo.workspace(workspaceId);
    if (!ws) throw new Error("workspace unavailable");
    h.host.repo.write(() => h.host.repo.saveWorkspace({ ...ws, id: "w-other-host", hostId: "other" }));
    const app = createApp(h.host);
    const headers = { authorization: `Bearer ${h.host.token}`, "content-type": "application/json" };
    expect((await app.request("/api/workspaces/w-other-host/files", { headers })).status).toBe(404);
    const terminal = (id: string, body: string) =>
      app.request(`/api/workspaces/${id}/terminals`, { method: "POST", headers, body });
    expect((await terminal("w-other-host", '{"cols":80,"rows":24}')).status).toBe(404);
    expect((await terminal(ws.id, '{"cols":0,"rows":24}')).status).toBe(400);
  });

  it.skipIf(process.platform === "win32")(
    "keeps an archived workspace terminal attachable, then replays its exit and closes SSE",
    { timeout: 15_000 },
    async () => {
      const h = setup();
      const { workspaceId } = await ready(h);
      expect((await h.cmd("workspace.archive", { workspaceId })).status).toBe("accepted");
      const shell = join(h.dir, "test-shell");
      writeFileSync(
        shell,
        `#!/bin/sh
stty icanon icrnl -echo || exit 91
printf 'terminal-ready\\n'
IFS= read -r input || exit 92
[ "$input" = "run-terminal-check" ] || exit 93
printf 'terminal-executed\\n'
exit 7
`,
        { mode: 0o700 },
      );
      vi.stubEnv("SHELL", shell);
      cleanup.push(() => vi.unstubAllEnvs());

      const app = createApp(h.host);
      const headers = { authorization: `Bearer ${h.host.token}`, "content-type": "application/json" };
      const create = () =>
        app.request(`/api/workspaces/${workspaceId}/terminals`, {
          method: "POST",
          headers,
          body: '{"cols":80,"rows":24}',
        });
      const created = await create();
      expect(created.status).toBe(200);
      const { id } = (await created.json()) as { id: string };
      const base = `/api/terminals/${id}`;
      const terminalDeadline = () => AbortSignal.timeout(6_000);
      const startupSignal = terminalDeadline();
      const first = await app.request(`${base}/stream`, { headers, signal: startupSignal });
      if (!first.body) throw new Error("Missing terminal SSE body");
      const reader = first.body.getReader();
      const decoder = new TextDecoder();
      let startup = "";
      try {
        while (!startup.includes("terminal-ready")) {
          const { value, done } = await reader.read();
          if (done) {
            const reason = startupSignal.aborted ? "timed out" : "ended";
            throw new Error(`Terminal stream ${reason} before the fixture was ready: ${startup}`);
          }
          startup += decoder.decode(value, { stream: true });
        }
      } finally {
        await reader.cancel();
      }
      expect(h.host.terminals.get(id)?.info.running).toBe(true);

      const stream = await app.request(`${base}/stream`, { headers, signal: terminalDeadline() });
      const input = (data: string) =>
        app.request(`${base}/input`, { method: "POST", headers, body: JSON.stringify({ data }) });
      expect((await input("run-terminal-check\r")).status).toBe(200);
      const events = await stream.text();
      expect(events).toContain("terminal-executed");
      expect(events).toContain("event: exit\ndata: 7\n\n");
      expect((await input("\r")).status).toBe(404);
      const replay = await app.request(`${base}/stream`, { headers, signal: terminalDeadline() });
      expect(await replay.text()).toContain("event: exit\ndata: 7\n\n");
      expect((await app.request(base, { method: "DELETE", headers })).status).toBe(200);
      expect((await app.request(`${base}/stream`, { headers })).status).toBe(404);

      const next = await create();
      expect(next.status).toBe(200);
      const { id: nextId } = (await next.json()) as { id: string };
      const nextBase = `/api/terminals/${nextId}`;
      const live = await app.request(`${nextBase}/stream`, { headers, signal: terminalDeadline() });
      expect((await app.request(nextBase, { method: "DELETE", headers })).status).toBe(200);
      expect(await live.text()).toContain("event: exit\n");
    },
  );

  it("serves a missing lazy chunk from the previous build without replacing current files or the app shell", async () => {
    const h = setup();
    const dist = join(h.dir, "web");
    mkdirSync(join(dist, "assets"), { recursive: true });
    writeFileSync(join(dist, "index.html"), "<main>Current</main>");
    writeFileSync(join(dist, "assets", "current-Rq4bth4P.js"), "current");
    h.host.config.webDist = dist;
    const previousAsset = vi.fn(async () => Buffer.from("previous"));
    const app = createApp(h.host, { previousAsset });
    expect(await (await app.request("/assets/current-Rq4bth4P.js")).text()).toBe("current");
    expect(await (await app.request("/")).text()).toBe("<main>Current</main>");
    expect((await app.request("/sw.js")).status).toBe(404);
    expect(previousAsset).not.toHaveBeenCalled();
    const path = "/assets/MobileShell-DU-pBqmP.js";
    const asset = await app.request(path);
    expect(asset.headers.get("content-type")).toContain("text/javascript");
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect(await asset.text()).toBe("previous");
    const head = await app.request(path, { method: "HEAD" });
    expect(head.headers.get("content-length")).toBe("8");
    expect(await head.text()).toBe("");
    expect(previousAsset).toHaveBeenCalledTimes(2);
  });

  it("serves assets from a relative Web/H5 build directory, returns 404 for missing/escaped assets, and keeps SPA fallback for app routes", async () => {
    const h = setup();
    const dist = join(h.dir, "web");
    mkdirSync(join(dist, "assets"), { recursive: true });
    writeFileSync(join(dist, "index.html"), "<main>Ramulus</main>");
    writeFileSync(join(dist, "assets", "app.js"), "export {};");
    writeFileSync(join(dist, "robots.txt"), "User-agent: *");
    writeFileSync(join(dist, "manifest.webmanifest"), '{"name":"Ramulus"}');
    writeFileSync(join(dist, "apple-touch-icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(dist, "favicon.ico"), Buffer.from([0x00, 0x00, 0x01, 0x00]));
    const fallbackPaths = ["/", "/pair", "/pair/host.local", "/workbench/deep-link"];
    const missingAssetPaths = [
      "/assets/missing.js",
      "/assets/DocumentPreview-DU-pBqmP.js",
      "/assets/",
      "/missing.css",
      "/missing.txt",
    ];
    if (process.platform !== "win32") {
      const marker = join(h.dir, "marker.js");
      writeFileSync(marker, "outside the build");
      symlinkSync(marker, join(dist, "assets", "linked.js"));
      missingAssetPaths.push("/assets/linked.js");
    }
    h.host.config.webDist = loadConfig({ RAMULUS_WEB_DIST: `./${relative(process.cwd(), dist)}` }).webDist;
    expect(h.host.config.webDist).toBe(dist);
    const app = createApp(h.host);
    const asset = await app.request("/assets/app.js");
    expect(asset.headers.get("content-type")).toContain("text/javascript");
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect(await asset.text()).toBe("export {};");
    const large = randomBytes(384 * 1024);
    writeFileSync(join(dist, "assets", "large.js"), large);
    const headers = { "accept-encoding": "gzip" };
    const gzipped = await app.request("/assets/large.js", { headers });
    expect(gzipped.headers.get("content-encoding")).toBe("gzip");
    const gzippedBuf = Buffer.from(await gzipped.arrayBuffer());
    expect(gzipped.headers.get("content-length")).toBe(String(gzippedBuf.byteLength));
    expect(gunzipSync(gzippedBuf).equals(large)).toBe(true);
    const plain = await app.request("/assets/large.js", { headers: { "accept-encoding": "gzip;q=0, identity" } });
    expect(plain.headers.has("content-encoding")).toBe(false);
    expect(plain.headers.get("content-length")).toBe(String(large.length));
    expect(Buffer.from(await plain.arrayBuffer()).equals(large)).toBe(true);
    const robots = await app.request("/robots.txt");
    expect(robots.headers.get("content-type")).toContain("text/plain");
    expect(await robots.text()).toBe("User-agent: *");
    const manifest = await app.request("/manifest.webmanifest");
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("content-type")).toContain("application/manifest+json");
    expect(manifest.headers.get("cache-control")).toBe("no-cache");
    const touchIcon = await app.request("/apple-touch-icon.png");
    expect(touchIcon.status).toBe(200);
    expect(touchIcon.headers.get("content-type")).toBe("image/png");
    const favIco = await app.request("/favicon.ico");
    expect(favIco.status).toBe(200);
    expect(favIco.headers.get("content-type")).toBe("image/x-icon");
    for (const path of fallbackPaths) {
      const page = await app.request(path);
      expect(page.status).toBe(200);
      expect(page.headers.get("cache-control")).toBe("no-cache");
      expect(page.headers.get("x-robots-tag")).toContain("noindex");
      expect(await page.text()).toBe("<main>Ramulus</main>");
    }
    for (const path of missingAssetPaths) {
      const missing = await app.request(path);
      expect(missing.status, `expected 404 for ${path}`).toBe(404);
      expect(missing.headers.get("cache-control")).toBe("no-store");
      expect(missing.headers.get("content-type")).not.toContain("text/html");
    }

    // Swapping a webDist symlink to a new build generation is picked up immediately without stale realpath caching.
    if (process.platform !== "win32") {
      const gen1 = join(h.dir, "gen1");
      const gen2 = join(h.dir, "gen2");
      const activeLink = join(h.dir, "web-active");
      mkdirSync(join(gen1, "assets"), { recursive: true });
      mkdirSync(join(gen2, "assets"), { recursive: true });
      writeFileSync(join(gen1, "index.html"), '<script type="module" src="/assets/main-v1.js"></script>');
      writeFileSync(join(gen1, "assets", "DocumentPreview-v1.js"), "export const v = 1;");
      writeFileSync(join(gen2, "index.html"), '<script type="module" src="/assets/main-v2.js"></script>');
      writeFileSync(join(gen2, "assets", "DocumentPreview-v2.js"), "export const v = 2;");
      symlinkSync(gen1, activeLink);

      h.host.config.webDist = activeLink;
      const swapApp = createApp(h.host);
      expect((await swapApp.request("/assets/DocumentPreview-v1.js")).status).toBe(200);
      expect((await swapApp.request("/assets/DocumentPreview-v2.js")).status).toBe(404);

      rmSync(activeLink);
      symlinkSync(gen2, activeLink);
      // Even paths that exist in both generations (GET /) must immediately resolve to gen2 without needing a miss first.
      const freshIndex = await swapApp.request("/");
      expect(freshIndex.status).toBe(200);
      expect(await freshIndex.text()).toContain("/assets/main-v2.js");
      const staleChunk = await swapApp.request("/assets/DocumentPreview-v1.js");
      expect(staleChunk.status).toBe(404);
      expect(staleChunk.headers.get("cache-control")).toBe("no-store");
      const freshChunk = await swapApp.request("/assets/DocumentPreview-v2.js");
      expect(freshChunk.status).toBe(200);
      expect(await freshChunk.text()).toBe("export const v = 2;");
    }
  });

  it("auto-stops active work and open requests on archive, enforces device stop capability and subtree invariants, and heals stale stop state", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const base = {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask" as const,
      mentions: [],
    };

    // 1. Failed agent (state="failed", attention="failure") can be archived directly and clears unread/attention
    const failedId = (await h.cmd("agent.create", { ...base, parentId: null, text: "fail me" })).result?.agentId ?? "";
    const failedSession = await h.adapter.waitForSend(1);
    failedSession.emit({ type: "error", code: "internal", message: "boom", retryable: true });
    await until(() => h.host.repo.agent(failedId)?.state === "failed");
    expect(h.host.repo.agent(failedId)).toMatchObject({ state: "failed", attention: "failure", unread: true });

    const archFailed = await h.cmd("agent.archive", { agentId: failedId, archived: true });
    expect(archFailed.status).toBe("accepted");
    expect(archFailed.result).toEqual({ affectedCount: "1", affectedIds: failedId });
    expect(h.host.repo.agent(failedId)).toMatchObject({
      archived: true,
      state: "failed",
      attention: null,
      unread: false,
    });
    expect(failedSession.closed).toBe(true);

    // 2. Archiving a parent while a descendant is running with a pending approval auto-stops the child and archives both
    const parentId = (await h.cmd("agent.create", { ...base, parentId: null, text: "parent" })).result?.agentId ?? "";
    const parentSession = await h.adapter.waitForSend(2);
    parentSession.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => h.host.repo.agent(parentId)?.state === "idle");

    const childId = (await h.cmd("agent.create", { ...base, parentId, text: "child" })).result?.agentId ?? "";
    const childSession = await h.adapter.waitForSend(3);
    childSession.emit({
      type: "permission.requested",
      requestId: "req-arch-1",
      toolCallId: null,
      title: "Approve",
      detail: null,
      options: [{ id: "ok", label: "Allow", kind: "allow_once" }],
    });
    await until(() => h.host.repo.agent(childId)?.attention === "approval");

    // A read-only remote DeviceGrant cannot archive an active agent
    const readOnlyGrant = {
      id: "dg-ro-archive",
      name: "Read only",
      scope: "all_workspaces" as const,
      workspaceIds: [] as string[],
      capabilities: ["read"] as ("read" | "operate")[],
      devicePublicKey: "pk-test",
      paths: [] as ("lan" | "tailscale" | "relay")[],
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
    };
    const deniedActiveArchive = await executeCommand(
      {
        ...h.host,
        authority: { id: "device:dg-ro-archive", deviceGrant: readOnlyGrant, capabilities: ["read"] },
      },
      { type: "agent.archive", commandId: "arch-no-stop-cap", agentId: parentId, archived: true },
    );
    expect(deniedActiveArchive.status).toBe("rejected");
    expect(deniedActiveArchive.error?.code).toBe("forbidden");
    expect(h.host.repo.agent(parentId)?.archived).toBe(false);

    // Local operator archiving parent automatically stops the running child, expires the pending approval, and archives the subtree
    const archTree = await h.cmd("agent.archive", { agentId: parentId, archived: true });
    expect(archTree.status).toBe("accepted");
    expect(archTree.result).toMatchObject({ affectedCount: "2", affectedIds: `${parentId},${childId}` });
    expect(Number(archTree.result?.stoppedCount)).toBeGreaterThanOrEqual(1);
    expect(h.host.repo.agent(parentId)?.archived).toBe(true);
    expect(h.host.repo.agent(childId)).toMatchObject({ archived: true, attention: null, unread: false });
    expect(h.host.repo.agent(childId)?.state).not.toBe("running");
    expect(h.host.repo.agent(childId)?.state).not.toBe("waiting");
    expect(h.host.repo.openRequests(childId)).toHaveLength(0);
    expect(childSession.closed).toBe(true);

    // Cannot create a new child under an archived parent
    const childUnderArchived = await h.cmd("agent.create", { ...base, parentId, text: "nope" });
    expect(childUnderArchived.status).toBe("rejected");
    expect(childUnderArchived.error?.code).toBe("archived");

    // Restoring child also restores its archived parent
    const restoreChild = await h.cmd("agent.archive", { agentId: childId, archived: false });
    expect(restoreChild.status).toBe("accepted");
    expect(restoreChild.result).toEqual({ affectedCount: "2", affectedIds: `${parentId},${childId}` });
    expect(h.host.repo.agent(parentId)?.archived).toBe(false);
    expect(h.host.repo.agent(childId)?.archived).toBe(false);

    // An operate DeviceGrant CAN archive an idle agent
    const operateGrant = {
      ...readOnlyGrant,
      id: "dg-op-archive",
      capabilities: ["read", "operate"] as ("read" | "operate")[],
    };
    const allowedIdleArchive = await executeCommand(
      {
        ...h.host,
        authority: { id: "device:dg-op-archive", deviceGrant: operateGrant, capabilities: ["read", "operate"] },
      },
      { type: "agent.archive", commandId: "arch-idle-no-stop-cap", agentId: parentId, archived: true },
    );
    expect(allowedIdleArchive.status).toBe("accepted");
    expect(h.host.repo.agent(parentId)?.archived).toBe(true);
    await h.cmd("agent.archive", { agentId: parentId, archived: false });

    // 3. Stale DB running state without an in-memory runtime turn is healed by agent.stop instead of stuck not_running
    const staleAgent = h.host.repo.agent(parentId);
    if (!staleAgent) throw new Error("Expected parent agent");
    h.host.repo.write(() => {
      h.host.repo.saveAgent({ ...staleAgent, state: "running", updatedAt: Date.now() });
      h.host.repo.saveTurn({
        id: "t-stale-running",
        agentId: parentId,
        index: 99,
        status: "running",
        startedAt: Date.now() - 10_000,
        endedAt: null,
        message: null,
      });
    });
    const healStop = await h.cmd("agent.stop", { agentId: parentId });
    expect(healStop.status).toBe("accepted");
    expect(h.host.repo.agent(parentId)?.state).toBe("interrupted");
    expect(h.host.repo.runningTurns().filter((t) => t.agentId === parentId)).toHaveLength(0);

    // 4. System workspace cannot be archived; regular workspace supports archive & restore
    const homeWs = h.host.repo.workspaces().find((w) => w.role === "home");
    expect(homeWs).toBeTruthy();
    const archHome = await h.cmd("workspace.archive", { workspaceId: homeWs?.id ?? "" });
    expect(archHome.status).toBe("rejected");
    expect(archHome.error?.code).toBe("forbidden");

    expect((await h.cmd("workspace.archive", { workspaceId, archived: true })).status).toBe("accepted");
    // Restoring an archived agent inside an archived workspace is blocked until workspace is restored
    const restoreInArchivedWs = await h.cmd("agent.archive", { agentId: failedId, archived: false });
    expect(restoreInArchivedWs.status).toBe("rejected");
    expect(restoreInArchivedWs.error?.code).toBe("archived");

    expect((await h.cmd("workspace.archive", { workspaceId, archived: false })).status).toBe("accepted");
    expect((await h.cmd("agent.archive", { agentId: failedId, archived: false })).status).toBe("accepted");
    expect(h.host.repo.agent(failedId)).toMatchObject({ archived: false, state: "failed" });
  });

  it("prevents stored XSS on HTML attachments and sanitizes zero/NaN contextWindow usage", async () => {
    const h = setup();
    const { workspaceId: wsId } = await ready(h);
    const app = createApp(h.host);
    const auth = { authorization: `Bearer ${h.host.token}` };

    // Upload an HTML file attachment and verify GET forces sandboxed download (no inline text/html XSS)
    const htmlBytes = Buffer.from("<html><script>alert(1)</script></html>", "utf8");
    const up = await app.request(`/api/workspaces/${wsId}/attachments`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "file",
        name: "evil.html",
        mime: "text/html",
        dataBase64: htmlBytes.toString("base64"),
      }),
    });
    expect(up.status).toBe(201);
    const ref = (await up.json()) as { id: string };
    const dl = await app.request(`/api/attachments/${ref.id}`, { headers: auth });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("application/octet-stream");
    expect(dl.headers.get("content-disposition")).toBe(`attachment; filename="evil.html"; filename*=UTF-8''evil.html`);
    expect(dl.headers.get("content-security-policy")).toContain("sandbox");

    // Emit malformed usage (contextWindow: 0) and confirm /api/snapshot still validates cleanly
    const created = await h.cmd("agent.create", {
      workspaceId: wsId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      text: "usage safety check",
      mentions: [],
      parentId: null,
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result?.agentId ?? "";
    await until(() => h.adapter.sessions.length > 0);
    const session = h.adapter.sessions.at(-1)!;
    session.emit({ type: "usage", inputTokens: 1200, outputTokens: 50, contextWindow: 0 });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => h.host.repo.agent(agentId)?.state === "idle");
    const snapRes = await app.request("/api/snapshot", { headers: auth });
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as { agents: { id: string; usage?: { contextWindow: number | null } }[] };
    expect(snap.agents.find((a) => a.id === agentId)?.usage?.contextWindow).toBeNull();
  });

  it("discards pre-compaction telemetry until the runtime reports the new window", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const created = await h.cmd("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      text: "compact me",
      mentions: [],
      parentId: null,
    });
    const agentId = created.result?.agentId ?? "";
    await until(() => h.adapter.sessions.length > 0);
    const session = h.adapter.sessions.at(-1)!;
    const agent = () => h.host.repo.agent(agentId);
    const app = createApp(h.host);
    const detail = async () =>
      (
        await app.request(`/api/agents/${agentId}/context-detail`, {
          headers: { authorization: `Bearer ${h.host.token}` },
        })
      ).json() as Promise<import("@ramulus/core").AgentContextDetail>;
    session.emit({
      type: "usage",
      inputTokens: 386660,
      outputTokens: 861,
      cacheReadTokens: 386000,
      contextWindow: 475000,
    });
    for (const inputTokens of [387521, 387522]) {
      session.emit({ type: "usage", scope: "context", inputTokens, outputTokens: 0, contextWindow: 475000 });
    }
    session.emit({ type: "context.compacted", tokensBefore: 387522, tokensAfter: null, summary: null });
    await until(() => !!agent()?.lastContextUsage?.compaction);
    expect(agent()?.usage).toBeNull();
    expect((await detail()).accounting).toMatchObject({
      windowUsed: 0,
      cacheHitRatio: null,
      segments: { conversationTokens: 0 },
    });
    session.emit({ type: "usage", scope: "context", inputTokens: 6198, outputTokens: 0, contextWindow: 475000 });
    await until(() => agent()?.lastContextUsage?.contextTokens === 6198);
    expect(agent()?.lastContextUsage).toMatchObject({
      compaction: { tokensBefore: 387522 },
      breakdownAvailable: false,
    });
    expect((await detail()).accounting.cacheHitRatio).toBeNull();
    session.emit({ type: "usage", scope: "context", inputTokens: 7000, outputTokens: 0, contextWindow: 475000 });
    session.emit({ type: "context.compacted", tokensBefore: 7000, tokensAfter: 3900, summary: null });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => agent()?.state === "idle");
    expect(agent()?.lastContextUsage).toMatchObject({ compaction: { tokensBefore: 7000 }, contextTokens: 3900 });
    expect((await detail()).accounting).toMatchObject({ windowUsed: 3900, cacheHitRatio: null, compactionCount: 2 });
  });

  it("supports agent.followUp.pause, agent.followUp.steer (with attachments & revision check), and idle agent.compact note persistence", async () => {
    const h = setup();
    const { workspaceId: wsId } = await ready(h);
    const app = createApp(h.host);
    const auth = { authorization: `Bearer ${h.host.token}` };

    // Upload an attachment to verify steerFollowUp & attachment-only edit preserve attachments.
    const up = await app.request(`/api/workspaces/${wsId}/attachments`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "file",
        name: "notes.txt",
        mime: "text/plain",
        dataBase64: Buffer.from("follow-up attachment payload", "utf8").toString("base64"),
      }),
    });
    expect(up.status).toBe(201);
    const attRef = (await up.json()) as {
      id: string;
      kind: "file";
      name: string;
      mime: string;
      size: number;
      sha256: string;
    };

    const created = await h.cmd("agent.create", {
      workspaceId: wsId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      text: "turn 1 running",
      mentions: [],
      parentId: null,
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result?.agentId ?? "";
    await until(() => h.adapter.sessions.length > 0 && h.adapter.sessions.at(-1)!.sent.length > 0);
    const session = h.adapter.sessions.at(-1)!;
    const activeTurnId = h.host.repo.latestTurn(agentId)?.id ?? "";

    // Enqueue 2 follow-ups while running (2nd is attachment-only!)
    const q1 = await h.cmd("agent.send", {
      agentId,
      text: "first queued step",
      mentions: [],
      attachments: [attRef],
      mode: "queue",
    });
    expect(q1.status).toBe("accepted");
    const q1Id = q1.result?.followUpId ?? "";

    const q2 = await h.cmd("agent.send", {
      agentId,
      text: "",
      mentions: [],
      attachments: [attRef],
      mode: "queue",
    });
    expect(q2.status).toBe("accepted");
    const q2Id = q2.result?.followUpId ?? "";

    // Attachment-only followUp.edit with omitted attachments succeeds; clearing attachments with empty text fails
    const editOk = await h.cmd("agent.followUp.edit", {
      agentId,
      itemId: q2Id,
      revision: 0,
      text: "",
      mentions: [],
    });
    expect(editOk.status).toBe("accepted");

    // Pause queue while running: does NOT cancel active turn, sets afterTurnId: null
    const paused = await h.cmd("agent.followUp.pause", { agentId, paused: true });
    expect(paused.status).toBe("accepted");
    expect(h.host.repo.agent(agentId)?.state).toBe("running");
    expect(h.host.repo.pendingFollowUps(agentId).every((i) => i.afterTurnId === null)).toBe(true);

    // Unpause queue while running: restores afterTurnId to activeTurnId
    const resumed = await h.cmd("agent.followUp.pause", { agentId, paused: false });
    expect(resumed.status).toBe("accepted");
    expect(h.host.repo.pendingFollowUps(agentId).every((i) => i.afterTurnId === activeTurnId)).toBe(true);

    // Steer q1 with stale revision -> rejected with follow_up_changed
    const q1Item = h.host.repo.pendingFollowUps(agentId).find((i) => i.id === q1Id)!;
    const staleSteer = await h.cmd("agent.followUp.steer", {
      agentId,
      itemId: q1Id,
      revision: q1Item.revision + 5,
    });
    expect(staleSteer.status).toBe("rejected");
    expect(staleSteer.error?.code).toBe("follow_up_changed");

    // Steer q1 with matching revision -> promotes into active turn with attachment
    const steered = await h.cmd("agent.followUp.steer", {
      agentId,
      itemId: q1Id,
      revision: q1Item.revision,
    });
    expect(steered.status).toBe("accepted");
    expect(session.steered.at(-1)?.text).toBe("first queued step");
    expect(session.steered.at(-1)?.attachments?.[0]?.id).toBe(attRef.id);
    expect(h.host.repo.pendingFollowUps(agentId).map((i) => i.id)).toEqual([q2Id]);
    const turnItems = h.host.repo.itemsForTurns(agentId, [activeTurnId], false);
    expect(turnItems.some((i) => i.kind === "user_message" && i.text === "first queued step")).toBe(true);

    // Pause again before turn completes -> remaining q2 MUST NOT auto-dispatch!
    expect((await h.cmd("agent.followUp.pause", { agentId, paused: true })).status).toBe("accepted");
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => h.host.repo.agent(agentId)?.state === "idle");
    expect(h.host.repo.turns(agentId)).toHaveLength(1);
    expect(h.host.repo.pendingFollowUps(agentId).map((i) => i.id)).toEqual([q2Id]);

    // Resuming auto-dispatch while idle is rejected (must use agent.followUp.continue)
    const resumeIdle = await h.cmd("agent.followUp.pause", { agentId, paused: false });
    expect(resumeIdle.status).toBe("rejected");
    expect(resumeIdle.error?.code).toBe("not_running");

    // Idle agent.compact persists note onto latest turn, updates usage, and returns receipt metrics
    const compacted = await h.cmd("agent.compact", {
      agentId,
      instructions: "keep API contract",
    });
    expect(compacted.status).toBe("accepted");
    expect(compacted.result).toMatchObject({ compacted: "true", tokensAfter: "200" });
    expect(session.compacts).toContain("keep API contract");
    expect(h.host.repo.agent(agentId)?.usage?.inputTokens).toBe(200);
    const itemsAfterCompact = h.host.repo.itemsForTurns(agentId, [activeTurnId], false);
    expect(itemsAfterCompact.some((i) => i.kind === "note" && i.text.includes("keep API contract"))).toBe(true);

    // 0-turn agent rejects manual compact with invalid_request instead of falsely succeeding
    const existing = h.host.repo.agent(agentId)!;
    h.host.repo.write(() => {
      h.host.repo.saveAgent({
        ...existing,
        id: "a-empty-compact-0",
        title: "Empty 0-turn Agent",
        state: "idle",
        usage: null,
        lastContextUsage: null,
      });
    });
    const emptyCompact = await h.cmd("agent.compact", { agentId: "a-empty-compact-0" });
    expect(emptyCompact.status).toBe("rejected");
    expect(emptyCompact.error?.code).toBe("invalid_request");
  });

  it("queues agent.compact while running, runs compaction before trailing follow-ups on turn completion, and continues held compacts after stop", async () => {
    const adapter = createControlledAdapter("ctrl-compact-q", fullCaps);
    const h = setup(undefined, adapter);
    const { workspaceId: wsId } = await ready(h);

    const created = await h.cmd("agent.create", {
      workspaceId: wsId,
      executor: "ctrl-compact-q",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "turn 1",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result!.agentId!;
    const turn1Id = created.result!.turnId!;
    await until(() => adapter.sessions.length === 1 && adapter.sessions[0]!.sent.length === 1);
    const session = adapter.sessions[0]!;

    // 1. Trigger compact while Turn 1 is actively running -> durably queued as follow_up(action="compact")
    const qCompact = await h.cmd("agent.compact", { agentId, instructions: "keep design" });
    expect(qCompact.status).toBe("accepted");
    expect(qCompact.result?.queued).toBe("true");
    const compactItemId = qCompact.result?.followUpId ?? "";
    expect(compactItemId).toBeTruthy();

    // Calling compact again right away updates the trailing queued compact idempotently (no duplicate row)
    const qCompact2 = await h.cmd("agent.compact", { agentId, instructions: "keep API + tests" });
    expect(qCompact2.status).toBe("accepted");
    expect(qCompact2.result?.followUpId).toBe(compactItemId);
    expect(h.host.repo.pendingFollowUps(agentId)).toHaveLength(1);
    expect(h.host.repo.pendingFollowUps(agentId)[0]).toMatchObject({
      id: compactItemId,
      action: "compact",
      text: "keep API + tests",
      afterTurnId: turn1Id,
    });

    // Mid-turn steer on a queued compact is rejected cleanly as unsupported
    const steerCompact = await h.cmd("agent.followUp.steer", {
      agentId,
      itemId: compactItemId,
      revision: h.host.repo.pendingFollowUps(agentId)[0]!.revision,
    });
    expect(steerCompact.status).toBe("rejected");
    expect(steerCompact.error?.code).toBe("unsupported");

    // Queue a regular follow-up message AFTER the queued compact
    const qMsg = await h.cmd("agent.send", { agentId, text: "turn 2 after compact", mentions: [], mode: "queue" });
    expect(qMsg.status).toBe("accepted");

    // Complete Turn 1 -> Host runs compaction FIRST, then automatically starts Turn 2!
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => session.compacts.includes("keep API + tests"));
    await until(() => session.sent.length === 2);
    expect(session.sent[1]?.text).toBe("turn 2 after compact");
    expect(h.host.repo.pendingFollowUps(agentId)).toHaveLength(0);
    expect(h.host.repo.agent(agentId)?.compacting).toBeFalsy();

    // 2. Queue compact during Turn 2, edit focus instructions to empty, then STOP Turn 2 -> compact is held!
    const qCompact3 = await h.cmd("agent.compact", { agentId, instructions: "temporary note" });
    expect(qCompact3.status).toBe("accepted");
    const heldCompactId = qCompact3.result?.followUpId ?? "";
    expect(heldCompactId).toBeTruthy();
    const clearedEdit = await h.cmd("agent.followUp.edit", {
      agentId,
      itemId: heldCompactId,
      revision: 0,
      text: "",
      mentions: [],
    });
    expect(clearedEdit.status).toBe("accepted");

    const stopped = await h.cmd("agent.stop", { agentId });
    expect(stopped.status).toBe("accepted");
    session.emit({ type: "turn.done", status: "interrupted", message: null });
    await until(() => h.host.repo.agent(agentId)?.state === "interrupted");
    expect(h.host.repo.pendingFollowUps(agentId)).toMatchObject([
      { id: heldCompactId, action: "compact", text: "", afterTurnId: null },
    ]);

    // Continue the held compact item -> executes compaction directly and clears queue
    const prevCompacts = session.compacts.length;
    const contCompact = await h.cmd("agent.followUp.continue", { agentId, itemId: heldCompactId });
    expect(contCompact.status).toBe("accepted");
    expect(contCompact.result?.compacted).toBe("true");
    expect(session.compacts.length).toBe(prevCompacts + 1);
    expect(h.host.repo.pendingFollowUps(agentId)).toHaveLength(0);
    expect(h.host.repo.agent(agentId)?.compacting).toBeFalsy();
  });

  it("supports agent.followUp.steer(interruptIfUnsupported) on non-steer executors and promoting any held item via continue", async () => {
    const adapter = createControlledAdapter("non-steer", { ...fullCaps, steer: false, cancel: true });
    const h = setup(undefined, adapter);
    const { workspaceId: wsId } = await ready(h);

    const created = await h.cmd("agent.create", {
      workspaceId: wsId,
      executor: "non-steer",
      model: null,
      effort: null,
      permissionMode: "ask",
      text: "initial slow task",
      mentions: [],
      parentId: null,
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result?.agentId ?? "";
    const session = await adapter.waitForSend(1, 1);

    // Queue two follow-ups while running
    const q1 = await h.cmd("agent.send", { agentId, text: "queued first", mentions: [], mode: "queue" });
    const q2 = await h.cmd("agent.send", { agentId, text: "queued second", mentions: [], mode: "queue" });
    const q1Id = q1.result?.followUpId ?? "";
    const q2Id = q2.result?.followUpId ?? "";

    // Strict steer without interruptIfUnsupported still returns unsupported
    const strictSteer = await h.cmd("agent.followUp.steer", { agentId, itemId: q2Id, revision: 0 });
    expect(strictSteer.status).toBe("rejected");
    expect(strictSteer.error?.code).toBe("unsupported");

    // Clicking ↑ (interruptIfUnsupported: true) on 2nd queued item interrupts turn 1 and starts turn 2 with q2
    const interruptSendP = h.cmd("agent.followUp.steer", {
      agentId,
      itemId: q2Id,
      revision: 0,
      interruptIfUnsupported: true,
    });
    await until(() => session.cancels > 0);
    session.emit({ type: "turn.done", status: "interrupted", message: "Stopped" });

    const interruptRes = await interruptSendP;
    expect(interruptRes.status).toBe("accepted");
    const turn2Id = interruptRes.result?.turnId ?? "";
    expect(turn2Id).toBeTruthy();
    await adapter.waitForSend(1, 2);
    expect(session.sent[1]?.text).toBe("queued second");
    expect(h.host.repo.pendingFollowUps(agentId).map((i) => ({ id: i.id, afterTurnId: i.afterTurnId }))).toEqual([
      { id: q1Id, afterTurnId: turn2Id },
    ]);

    // Pause and finish turn 2 so q1 and q3 are held while idle, then continue specifically q3 (non-first item)
    const q3 = await h.cmd("agent.send", { agentId, text: "queued third", mentions: [], mode: "queue" });
    const q3Id = q3.result?.followUpId ?? "";
    expect((await h.cmd("agent.followUp.pause", { agentId, paused: true })).status).toBe("accepted");
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => h.host.repo.agent(agentId)?.state === "idle");

    const cont = await h.cmd("agent.followUp.continue", { agentId, itemId: q3Id });
    expect(cont.status).toBe("accepted");
    const turn3Id = cont.result?.turnId ?? "";
    await adapter.waitForSend(1, 3);
    expect(session.sent[2]?.text).toBe("queued third");
    expect(h.host.repo.pendingFollowUps(agentId).map((i) => ({ id: i.id, afterTurnId: i.afterTurnId }))).toEqual([
      { id: q1Id, afterTurnId: turn3Id },
    ]);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await adapter.waitForSend(1, 4);
    expect(session.sent[3]?.text).toBe("queued first");
  });

  it("sets SameSite=Lax on browser pairing cookies so PWA/standalone navigation retains sessions", async () => {
    const h = setup();
    const app = createApp(h.host);
    const pairCode = h.host.auth.createPairCode();
    expect(pairCode).toBeTruthy();
    const res = await app.request("http://127.0.0.1:4321/api/pair", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://127.0.0.1:4321",
      },
      body: JSON.stringify({ code: pairCode!.code }),
    });
    expect(res.status).toBe(200);
    const setCookieHeader = res.headers.get("set-cookie") ?? "";
    expect(setCookieHeader).toContain("SameSite=Lax");
    expect(setCookieHeader).toContain("HttpOnly");
  });

  it("lists Host directories for operators and full-access devices while blocking scoped devices", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-host-dirs-"));
    const host = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        host: "127.0.0.1",
        port: 4321,
        webDist: null,
        hostName: "测试机",
      },
      {
        adapters: [createControlledAdapter()],
        probeOnStart: false,
        routes: [{ kind: "lan", origin: "https://host.invalid" }],
      },
    );
    cleanup.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => host.close(),
    );
    const h = { dir, host };
    const rootA = join(h.dir, "allowed-root");
    const repoChild = join(rootA, "alpha-repo");
    const plainChild = join(rootA, "beta-dir");
    const hiddenChild = join(rootA, ".secret");
    const outsideDir = join(h.dir, "outside-secret");
    mkdirSync(join(repoChild, ".git"), { recursive: true });
    mkdirSync(plainChild, { recursive: true });
    mkdirSync(hiddenChild, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(rootA, "file.txt"), "not a dir");

    const app = createApp(h.host);
    const bearer = `Bearer ${loadToken(h.host.config.dataDir)}`;

    const redeemTestDevice = async (invite: ReturnType<typeof h.host.devices.issue>, name: string): Promise<string> => {
      if (!invite) throw new Error("Missing invite");
      const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
      if (!("publicKey" in key)) throw new Error("Expected Ed25519 key pair");
      const input = {
        id: invite.id,
        code: invite.code,
        name,
        deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
        devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
      };
      const proof = Buffer.from(
        await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
      ).toString("base64url");
      const grant = h.host.devices.redeem({ ...input, proof }, false);
      if (!grant) throw new Error("Failed to redeem device invite");
      return input.deviceToken;
    };

    // Operator can browse rootA, sees only directories with isGitRepo flagged, hidden omitted by default
    const opRes = await app.request(`/api/host/fs/list?path=${encodeURIComponent(rootA)}`, {
      headers: { authorization: bearer },
    });
    expect(opRes.status).toBe(200);
    const opJson = (await opRes.json()) as {
      path: string;
      parent: string | null;
      entries: Array<{ name: string; path: string; isGitRepo: boolean }>;
    };
    expect(opJson.path).toBe(realpathSync(rootA));
    expect(opJson.parent).toBe(realpathSync(h.dir));
    expect(opJson.entries.map((e) => [e.name, e.isGitRepo])).toEqual([
      ["alpha-repo", true],
      ["beta-dir", false],
    ]);

    // Hidden directories included when showHidden=1
    const hiddenRes = await app.request(`/api/host/fs/list?path=${encodeURIComponent(rootA)}&showHidden=1`, {
      headers: { authorization: bearer },
    });
    const hiddenJson = (await hiddenRes.json()) as { entries: Array<{ name: string }> };
    expect(hiddenJson.entries.map((e) => e.name)).toContain(".secret");

    // Device WITH full scope + admin capability: can browse Host directories freely
    const inviteOk = h.host.devices.issue({
      scope: "full",
      capabilities: ["read", "admin"],
      workspaceIds: [],
      relay: false,
    });
    const tokenOk = await redeemTestDevice(inviteOk, "Test iPad");
    const deviceHeaders = {
      authorization: `Ramulus-Device ${tokenOk}`,
      "x-ramulus-host": h.host.hostId,
      "x-ramulus-epoch": h.host.identity.identity.dataEpoch,
    };

    const devRoot = await app.request(`/api/host/fs/list?path=${encodeURIComponent(rootA)}`, {
      headers: deviceHeaders,
    });
    expect(devRoot.status).toBe(200);
    const devRootJson = (await devRoot.json()) as {
      path: string;
      parent: string | null;
      entries: Array<{ name: string }>;
    };
    expect(devRootJson.path).toBe(realpathSync(rootA));
    expect(devRootJson.parent).toBe(realpathSync(h.dir));
    expect(devRootJson.entries.map((e) => e.name)).toEqual(["alpha-repo", "beta-dir"]);

    // Full-access device with register can also browse sibling directories on the Host
    const devOutside = await app.request(`/api/host/fs/list?path=${encodeURIComponent(outsideDir)}`, {
      headers: deviceHeaders,
    });
    expect(devOutside.status).toBe(200);

    // Full-access device WITHOUT register/manage_auth must be 403
    const inviteReadOnly = h.host.devices.issue({
      scope: "full",
      capabilities: ["read"],
      workspaceIds: [],
      relay: false,
    });
    const tokenRO = await redeemTestDevice(inviteReadOnly, "RO Phone");
    const devDenied = await app.request("/api/host/fs/list", {
      headers: {
        authorization: `Ramulus-Device ${tokenRO}`,
        "x-ramulus-host": h.host.hostId,
        "x-ramulus-epoch": h.host.identity.identity.dataEpoch,
      },
    });
    expect(devDenied.status).toBe(403);

    // all_workspaces device must be 403 even if issued directly with admin
    const inviteAllWs = h.host.devices.issue({
      scope: "all_workspaces",
      capabilities: ["read", "admin"],
      workspaceIds: [],
      relay: false,
    });
    const tokenAllWs = await redeemTestDevice(inviteAllWs, "All WS Phone");
    const devAllWsDenied = await app.request("/api/host/fs/list", {
      headers: {
        authorization: `Ramulus-Device ${tokenAllWs}`,
        "x-ramulus-host": h.host.hostId,
        "x-ramulus-epoch": h.host.identity.identity.dataEpoch,
      },
    });
    expect(devAllWsDenied.status).toBe(403);
  });

  it("serves Host filesystem files outside registered workspaces only to owner-level principals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-hostfs-"));
    const host = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        host: "127.0.0.1",
        port: 4321,
        webDist: null,
        hostName: "测试机",
      },
      {
        adapters: [createControlledAdapter()],
        probeOnStart: false,
        routes: [{ kind: "lan", origin: "https://host.invalid" }],
      },
    );
    cleanup.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => host.close(),
    );
    const outsideDir = join(dir, "verification", "pelican");
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, "notes.md");
    writeFileSync(outsideFile, "# pelican\n");
    const rel = realpathSync(outsideFile).replace(/^\/+/, "");
    const fileUrl = (path: string) => `/api/workspaces/hostfs_root/file?path=${encodeURIComponent(path)}`;

    const app = createApp(host);
    const bearer = `Bearer ${loadToken(host.config.dataDir)}`;

    // Locate reports the entry kind so clients can open files and offer folders as workspaces.
    const located = await app.request(`/api/workspaces/locate?path=${encodeURIComponent(outsideFile)}`, {
      headers: { authorization: bearer },
    });
    expect(located.status).toBe(200);
    expect(((await located.json()) as { entryKind: string; matchedWorkspace: unknown }).entryKind).toBe("file");
    const locatedDir = await app.request(`/api/workspaces/locate?path=${encodeURIComponent(outsideDir)}`, {
      headers: { authorization: bearer },
    });
    expect(((await locatedDir.json()) as { entryKind: string }).entryKind).toBe("directory");

    // Operator reads, previews and saves the file through the shared file endpoints.
    const read = await app.request(fileUrl(rel), { headers: { authorization: bearer } });
    expect(read.status).toBe(200);
    const content = (await read.json()) as { text: string; version: string };
    expect(content.text).toBe("# pelican\n");
    const png = join(outsideDir, "pelican.png");
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const preview = await app.request(
      `/api/workspaces/hostfs_root/file-preview?path=${encodeURIComponent(realpathSync(png).replace(/^\/+/, ""))}`,
      { headers: { authorization: bearer } },
    );
    expect(preview.status).toBe(200);
    expect((await preview.arrayBuffer()).byteLength).toBe(8);
    const saved = await app.request("/api/workspaces/hostfs_root/file", {
      method: "PUT",
      headers: { authorization: bearer, "content-type": "application/json" },
      body: JSON.stringify({ path: rel, text: "# pelican v2\n", expectedVersion: content.version }),
    });
    expect(saved.status).toBe(200);
    expect(readFileSync(outsideFile, "utf8")).toBe("# pelican v2\n");

    // Recursive trees over the whole filesystem are refused; unknown roots are not found.
    const tree = await app.request("/api/workspaces/hostfs_root/tree", { headers: { authorization: bearer } });
    expect(tree.status).toBe(400);
    const otherRoot = await app.request(
      `/api/workspaces/${process.platform === "win32" ? "hostfs_root" : "hostfs_c"}/file?path=x`,
      { headers: { authorization: bearer } },
    );
    expect(otherRoot.status).toBe(404);

    const redeem = async (
      capabilities: DeviceCapability[],
      scope: "full" | "all_workspaces" | "selected_workspaces",
    ) => {
      const invite = host.devices.issue({ scope, capabilities, workspaceIds: [], relay: false });
      if (!invite) throw new Error("Missing invite");
      const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
      if (!("publicKey" in key)) throw new Error("Expected Ed25519 key pair");
      const input = {
        id: invite.id,
        code: invite.code,
        name: `dev-${capabilities.join("-")}-${scope}`,
        deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
        devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
      };
      const proof = Buffer.from(
        await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
      ).toString("base64url");
      if (!host.devices.redeem({ ...input, proof }, false)) throw new Error("Failed to redeem device invite");
      return {
        authorization: `Ramulus-Device ${input.deviceToken}`,
        "x-ramulus-host": host.hostId,
        "x-ramulus-epoch": host.identity.identity.dataEpoch,
      };
    };

    const previewUrl = `/api/workspaces/hostfs_root/file-preview?path=${encodeURIComponent(realpathSync(png).replace(/^\/+/, ""))}`;

    // Paired human devices with `read` (regardless of scope or `admin`) may read & preview Host files,
    // while writes still require `operate`.
    const reader = await redeem(["read", "admin"], "full");
    expect((await app.request(fileUrl(rel), { headers: reader })).status).toBe(200);
    expect((await app.request(previewUrl, { headers: reader })).status).toBe(200);
    const readerWrite = await app.request("/api/workspaces/hostfs_root/file", {
      method: "PUT",
      headers: { ...reader, "content-type": "application/json" },
      body: JSON.stringify({ path: rel, text: "nope\n", expectedVersion: null }),
    });
    expect(readerWrite.status).toBe(403);

    const readOnly = await redeem(["read"], "full");
    expect((await app.request(fileUrl(rel), { headers: readOnly })).status).toBe(200);
    expect((await app.request(previewUrl, { headers: readOnly })).status).toBe(200);
    expect(
      (
        await app.request("/api/workspaces/hostfs_root/file", {
          method: "PUT",
          headers: { ...readOnly, "content-type": "application/json" },
          body: JSON.stringify({ path: rel, text: "nope-readonly\n", expectedVersion: null }),
        })
      ).status,
    ).toBe(403);

    const scopedRead = await redeem(["read"], "all_workspaces");
    expect((await app.request(fileUrl(rel), { headers: scopedRead })).status).toBe(200);
    expect((await app.request(previewUrl, { headers: scopedRead })).status).toBe(200);

    const scopedOperate = await redeem(["read", "operate"], "selected_workspaces");
    const scopedReadBefore = await app.request(fileUrl(rel), { headers: scopedOperate });
    expect(scopedReadBefore.status).toBe(200);
    expect((await app.request(previewUrl, { headers: scopedOperate })).status).toBe(200);
    const scopedMeta = (await scopedReadBefore.json()) as { version: string };
    const scopedWrite = await app.request("/api/workspaces/hostfs_root/file", {
      method: "PUT",
      headers: { ...scopedOperate, "content-type": "application/json" },
      body: JSON.stringify({ path: rel, text: "# pelican v3\n", expectedVersion: scopedMeta.version }),
    });
    expect(scopedWrite.status).toBe(200);
    expect(readFileSync(outsideFile, "utf8")).toBe("# pelican v3\n");

    // Agent tokens never escape registered workspaces through `hostfs_*`.
    await host.executors.refresh();
    const personalWs = host.repo.workspaces()[0];
    expect(personalWs).toBeTruthy();
    const agentRes = await executeCommand(host, {
      commandId: "cmd-hostfs-agent",
      type: "agent.create",
      workspaceId: personalWs!.id,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "hello",
      mentions: [],
    });
    expect(agentRes.status).toBe("accepted");
    const agentId = agentRes.result?.agentId ?? "";
    const agentToken = host.agentAccess.issueSessionToken(agentId);
    expect(agentToken).toBeTruthy();
    const agentRead = await app.request(fileUrl(rel), {
      headers: { authorization: `Ramulus-Agent ${agentToken}` },
    });
    expect(agentRead.status).toBe(403);

    expect(readFileSync(outsideFile, "utf8")).toBe("# pelican v3\n");
  });

  it("publishes durable events in strictly monotonic seq order across nested afterCommit and subscriber writes", () => {
    const h = setup();
    const repo = h.host.repo;
    const seenByLaterSubscriber: HostEvent[] = [];
    let inMemoryInstalled = false;
    let sawInstalledBeforePublish = false;

    // Earlier subscriber triggers a re-entrant repo.write() on the first project.upserted event
    // (mirroring host.ts unsubscribeNotificationFeed calling notifications.record()).
    let triggeredSubscriberWrite = false;
    const offEarly = repo.subscribe((ev) => {
      if ("seq" in ev && ev.type === "project.upserted" && ev.project.name === "Outer" && !triggeredSubscriberWrite) {
        triggeredSubscriberWrite = true;
        repo.write(() => {
          repo.saveProject({
            id: "p-sub",
            name: "FromSubscriber",
            personal: false,
            groupKey: null,
            avatar: null,
            createdAt: 3,
          });
        });
      }
    });
    const offLate = repo.subscribe((ev) => {
      if (!("seq" in ev)) return;
      if (ev.type === "project.upserted" && ev.project.name === "Outer") {
        sawInstalledBeforePublish = inMemoryInstalled;
      }
      seenByLaterSubscriber.push(ev);
    });
    cleanup.push(offEarly, offLate);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    cleanup.push(() => errSpy.mockRestore());

    // Outer write emits two events, registers a failing afterCommit hook, an in-memory state hook,
    // and a nested repo.write() inside afterCommit (mirroring endTurn -> onTurnFinished -> notifications.record()).
    repo.write(() => {
      repo.saveProject({
        id: "p-outer-1",
        name: "Outer",
        personal: false,
        groupKey: null,
        avatar: null,
        createdAt: 1,
      });
      repo.saveProject({
        id: "p-outer-2",
        name: "Outer2",
        personal: false,
        groupKey: null,
        avatar: null,
        createdAt: 2,
      });
      repo.afterCommit(() => {
        throw new Error("boom in afterCommit");
      });
      repo.afterCommit(() => {
        inMemoryInstalled = true;
        repo.write(() => {
          repo.saveProject({
            id: "p-after",
            name: "FromAfterCommit",
            personal: false,
            groupKey: null,
            avatar: null,
            createdAt: 4,
          });
        });
      });
    });

    expect(sawInstalledBeforePublish).toBe(true);
    expect(seenByLaterSubscriber.map((e) => (e.type === "project.upserted" ? e.project.name : e.type))).toEqual([
      "Outer",
      "Outer2",
      "FromAfterCommit",
      "FromSubscriber",
    ]);
    for (let i = 1; i < seenByLaterSubscriber.length; i++) {
      const curr = seenByLaterSubscriber[i];
      const prev = seenByLaterSubscriber[i - 1];
      expect(curr && prev && curr.seq > prev.seq).toBe(true);
    }
  });

  it("delivers approval, turn completion, and subsequent turns over live SSE without dropping turn.upserted behind notifications", async () => {
    const h = setup();
    const { workspaceId } = await ready(h);
    const server = createServer(getRequestListener(createApp(h.host).fetch, { overrideGlobalObjects: false }));
    server.listen(0, "127.0.0.1");
    cleanup.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
          server.closeAllConnections();
        }),
    );
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("HTTP server address unavailable");
    const origin = `http://127.0.0.1:${address.port}`;

    // Real @ramulus/client HostStore over real HTTP + live SSE.
    const store = createHostStore(createHostClient({ baseUrl: origin, token: h.host.token }));
    cleanup.push(() => store.dispose?.());
    store.start();
    await until(() => store.getState().connection === "live");

    const created = await store.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Investigate turn completion",
      mentions: [],
    });
    const agentId = created.result?.agentId ?? "";
    const turn1Id = created.result?.turnId ?? "";
    expect(agentId).toBeTruthy();
    expect(turn1Id).toBeTruthy();

    store.setObservedAgents?.([agentId]);
    await store.loadConversation(agentId);
    const session = await h.adapter.waitForSend(1, 1);

    // 1. Trigger permission request -> triggers onAgentStateChanged -> notifications.record() inside afterCommit.
    session.emit({
      type: "permission.requested",
      requestId: "req-1",
      toolCallId: null,
      title: "Run diagnostic",
      detail: "Read local DB",
      options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
    });
    await until(() => {
      const st = store.getState();
      const ag = st.agents.find((a) => a.id === agentId);
      const conv = st.conversations[agentId];
      const hasReq = conv?.items.some((i) => i.kind === "permission_request" && i.requestId === "req-1");
      const hasNotif = (st.notifications ?? []).some((n) => n.kind === "agent.approval" && n.agentId === agentId);
      return ag?.state === "waiting" && Boolean(hasReq) && hasNotif;
    });

    await store.command("agent.answer", {
      agentId,
      requestId: "req-1",
      answer: { kind: "permission", optionId: "allow" },
    });
    await until(() => store.getState().agents.find((a) => a.id === agentId)?.state === "running");

    // 2. Finish assistant text (own transaction -> streaming: false), then finish Turn 1
    //    (triggers endTurn -> afterCommit -> onTurnFinished -> notifications.record()).
    session.emit({ type: "text.delta", key: "m1", delta: "Turn 1 answer" });
    session.emit({ type: "text.done", key: "m1", text: "Turn 1 answer" });
    session.emit({ type: "turn.done", status: "completed", message: null });

    await until(() => {
      const st = store.getState();
      const ag = st.agents.find((a) => a.id === agentId);
      const conv = st.conversations[agentId];
      const t1 = conv?.turns.find((t) => t.id === turn1Id);
      const hasCompletedNotif = (st.notifications ?? []).some(
        (n) => n.kind === "agent.completed" && n.agentId === agentId,
      );
      return ag?.state === "idle" && ag.unread === true && t1?.status === "completed" && hasCompletedNotif;
    });

    // 3. Send Turn 2 immediately and confirm Turn 1 stays completed while Turn 2 runs and completes.
    const sent2 = await store.command("agent.send", {
      agentId,
      text: "Follow up question",
      mentions: [],
      mode: "queue",
    });
    const turn2Id = sent2.result?.turnId ?? "";
    expect(turn2Id).toBeTruthy();
    await h.adapter.waitForSend(1, 2);
    session.emit({ type: "text.delta", key: "m2", delta: "Turn 2 answer" });
    session.emit({ type: "text.done", key: "m2", text: "Turn 2 answer" });
    session.emit({ type: "turn.done", status: "completed", message: null });

    await until(() => {
      const st = store.getState();
      const conv = st.conversations[agentId];
      return (
        st.agents.find((a) => a.id === agentId)?.state === "idle" &&
        conv?.turns.find((t) => t.id === turn1Id)?.status === "completed" &&
        conv?.turns.find((t) => t.id === turn2Id)?.status === "completed"
      );
    });
  });

  it("preserves agent.updatedAt across passive/metadata operations and mid-turn telemetry while advancing it on real activity", async () => {
    const h = setup();
    const { workspaceId: wsId } = await ready(h);

    const created = await h.cmd("agent.create", {
      workspaceId: wsId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "ask",
      text: "activity timestamp check",
      mentions: [],
      parentId: null,
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result?.agentId ?? "";
    await until(() => h.adapter.sessions.length > 0 && h.adapter.sessions.at(-1)!.sent.length > 0);
    const session = h.adapter.sessions.at(-1)!;

    // Mid-turn usage, session.ref and session.title telemetry MUST NOT advance agent.updatedAt
    const duringTurnTs = h.host.repo.agent(agentId)!.updatedAt;
    await new Promise((r) => setTimeout(r, 15));
    session.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-quiet-1" } });
    session.emit({ type: "session.title", title: "Quiet Title", source: "native" });
    session.emit({
      type: "usage",
      inputTokens: 1_500,
      outputTokens: 300,
      contextWindow: 128_000,
    });
    session.emit({
      type: "usage",
      scope: "context",
      inputTokens: 2_200,
      outputTokens: 0,
      contextWindow: 128_000,
    });
    await until(
      () =>
        h.host.repo.agent(agentId)?.title === "Quiet Title" && h.host.repo.agent(agentId)?.usage?.inputTokens === 2_200,
    );
    expect(h.host.repo.agent(agentId)?.updatedAt).toBe(duringTurnTs);

    // Real turn completion DOES advance agent.updatedAt
    await new Promise((r) => setTimeout(r, 15));
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => h.host.repo.agent(agentId)?.state === "idle");
    const afterTurnTs = h.host.repo.agent(agentId)!.updatedAt;
    expect(afterTurnTs).toBeGreaterThan(duringTurnTs);

    // Passive/metadata commands (markRead, pin, rename, configure) MUST NOT advance agent.updatedAt
    await new Promise((r) => setTimeout(r, 15));
    expect((await h.cmd("agent.markRead", { agentId })).status).toBe("accepted");
    expect(h.host.repo.agent(agentId)?.unread).toBe(false);
    expect(h.host.repo.agent(agentId)?.updatedAt).toBe(afterTurnTs);

    await new Promise((r) => setTimeout(r, 15));
    expect((await h.cmd("agent.pin", { agentId, pinned: true })).status).toBe("accepted");
    expect(h.host.repo.agent(agentId)?.pinned).toBe(true);
    expect(h.host.repo.agent(agentId)?.updatedAt).toBe(afterTurnTs);

    await new Promise((r) => setTimeout(r, 15));
    expect((await h.cmd("agent.rename", { agentId, title: "Renamed Agent" })).status).toBe("accepted");
    expect(h.host.repo.agent(agentId)?.title).toBe("Renamed Agent");
    expect(h.host.repo.agent(agentId)?.updatedAt).toBe(afterTurnTs);

    await new Promise((r) => setTimeout(r, 15));
    expect(
      (
        await h.cmd("agent.configure", {
          agentId,
          model: "fake-model",
          effort: null,
          permissionMode: "ask",
        })
      ).status,
    ).toBe("accepted");
    expect(h.host.repo.agent(agentId)?.model).toBe("fake-model");
    expect(h.host.repo.agent(agentId)?.updatedAt).toBe(afterTurnTs);

    // Starting a new turn DOES advance agent.updatedAt
    await new Promise((r) => setTimeout(r, 15));
    const sent = await h.cmd("agent.send", {
      agentId,
      text: "second turn",
      mentions: [],
      mode: "queue",
    });
    expect(sent.status).toBe("accepted");
    expect(h.host.repo.agent(agentId)!.updatedAt).toBeGreaterThan(afterTurnTs);
  });
});
