import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAgentAdapters, createFakeAdapter } from "@ramulus/agents";
import type { Command, CommandInput, CommandType } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repairCodexSubagents } from "./application/agents/codex-subagent-repair.ts";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost, type HostInstance } from "./host.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

function setupHost(dir = mkdtempSync(join(tmpdir(), "ramulus-subagent-host-")), adapter = createControlledAdapter()) {
  const config: HostConfig = {
    home: dir,
    dataDir: join(dir, "host"),
    spacesDir: join(dir, "spaces"),
    personalDir: join(dir, "spaces", "Personal"),
    worktreesDir: join(dir, "spaces", "Worktrees"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Subagent Test Host",
  };
  const host = createHost(config, {
    adapters: [adapter],
    probeOnStart: false,
    runtime: { flushMs: 5, stopTimeoutMs: 50 },
  });
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => host.close(),
  );
  let seq = 0;
  const cmd = <T extends CommandType>(type: T, input: CommandInput<T>, commandId = `sub-${++seq}-cmd`) =>
    executeCommand(host, { ...input, type, commandId } as unknown as Command);
  return { dir, config, host, adapter, cmd };
}

const until = async (cond: () => boolean, ms = 2500) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
};

async function createParentAgent(h: ReturnType<typeof setupHost>) {
  await h.host.executors.refresh();
  const project = await h.cmd("project.create", { name: "Demo" });
  const repoDir = join(h.dir, "repo");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Demo\n");
  const ws = await h.cmd("workspace.add", {
    projectId: project.result?.projectId ?? "",
    path: repoDir,
    name: null,
  });
  const created = await h.cmd("agent.create", {
    workspaceId: ws.result?.workspaceId ?? "",
    parentId: null,
    executor: h.adapter.id,
    model: null,
    effort: null,
    permissionMode: "auto",
    text: "Run parallel subagents",
    mentions: [],
  });
  const parentId = created.result?.agentId ?? "";
  await until(() => h.adapter.sessions.length === 1 && h.adapter.sessions[0]!.sent.length === 1);
  return { workspaceId: ws.result?.workspaceId ?? "", parentId, session: h.adapter.sessions[0]! };
}

describe("Host native subagent child-Agent projection", () => {
  it("scopes live tasks to the current session and clears them after late completion and close", async () => {
    const h = setupHost();
    const { parentId, session } = await createParentAgent(h);
    const nativeId = session.nativeRef()!.nativeId;
    const tasks = [{ id: "term", callId: "call" }];
    session.emit({ type: "tasks.updated", nativeId, tasks });
    session.emit({ type: "tasks.updated", nativeId: "foreign", tasks: [] });
    session.emit({ type: "turn.done", status: "completed", message: null });
    const agent = () => h.host.repo.agent(parentId);
    await until(() => agent()?.state !== "running");
    expect(agent()?.nativeTasks).toEqual({ nativeId, tasks });
    session.emit({ type: "tasks.updated", nativeId, tasks: [] });
    await until(() => !agent()?.nativeTasks);
    session.emit({ type: "tasks.updated", nativeId, tasks });
    await until(() => !!agent()?.nativeTasks);
    await session.close();
    await until(() => !agent()?.nativeTasks);

    // A crash can leave an idle Agent's last nonempty snapshot on disk.
    const idle = agent()!;
    h.host.repo.write(() => h.host.repo.saveAgent({ ...idle, nativeTasks: { nativeId, tasks } }));
    await h.host.close();
    const restarted = createHost(h.config, { adapters: [createControlledAdapter()], probeOnStart: false });
    cleanup.push(() => restarted.close());
    expect(restarted.repo.agent(parentId)).toMatchObject({
      nativeTasks: null,
      state: idle.state,
      updatedAt: idle.updatedAt,
    });
  });

  it("projects multi-level native subagents into child Agents, isolates streaming, and enforces command guards + context-carry fork", async () => {
    const h = setupHost();
    const { parentId, session } = await createParentAgent(h);

    // 1. Spawn primary native subagent and stream reasoning + tool + text + plan into it.
    session.emit({
      type: "subagent.started",
      subagentId: "native-sub-1",
      parentToolCallId: "tc-sub-1",
      title: "Audit auth routes",
      role: "reviewer",
      prompt: "Inspect auth middleware for expiry checks",
      model: "claude-sonnet-4-6",
    });

    await until(() => h.host.repo.agents().some((a) => a.nativeSubagent?.nativeId === "native-sub-1"));
    const sub1 = h.host.repo.agents().find((a) => a.nativeSubagent?.nativeId === "native-sub-1")!;
    expect(sub1.parentId).toBe(parentId);
    expect(sub1.nativeSubagent).toMatchObject({
      nativeId: "native-sub-1",
      ownerAgentId: parentId,
      parentToolCallId: "tc-sub-1",
      role: "reviewer",
    });
    expect(sub1.state).toBe("running");

    // Parent conversation has a linked `subagent` item pointing to `sub1.id`.
    const parentSubCard = h.host.runtime.items(parentId).find((i) => i.kind === "subagent");
    expect(parentSubCard).toMatchObject({
      kind: "subagent",
      subagentId: "native-sub-1",
      childAgentId: sub1.id,
      role: "reviewer",
      model: "claude-sonnet-4-6",
      status: "running",
    });

    // Stream child activity (must land in `sub1`, NEVER pollute `parentId`).
    session.emit({ type: "reasoning.delta", key: "r1", delta: "Checking middleware", subagentId: "native-sub-1" });
    session.emit({ type: "reasoning.done", key: "r1", text: "Checking middleware", subagentId: "native-sub-1" });
    session.emit({
      type: "tool.started",
      callId: "child-call-1",
      toolKind: "read",
      title: "Read auth.ts",
      input: { path: "src/auth.ts" },
      locations: [],
      subagentId: "native-sub-1",
    });
    session.emit({
      type: "tool.done",
      callId: "child-call-1",
      status: "completed",
      output: "export function verify() {}",
      exitCode: 0,
      diffs: null,
      subagentId: "native-sub-1",
    });
    session.emit({
      type: "plan.updated",
      entries: [{ text: "Check JWT", status: "completed" }],
      subagentId: "native-sub-1",
    });
    session.emit({ type: "text.delta", key: "m1", delta: "Token expiry verified.", subagentId: "native-sub-1" });
    session.emit({ type: "text.done", key: "m1", text: "Token expiry verified.", subagentId: "native-sub-1" });

    // 2. Spawn nested level-2 sub-subagent under native-sub-1 (non-streaming output-only).
    session.emit({
      type: "subagent.started",
      subagentId: "native-sub-2",
      parentSubagentId: "native-sub-1",
      parentToolCallId: "tc-sub-2",
      title: "Check JWT skew",
      role: "explore",
    });
    session.emit({
      type: "subagent.done",
      subagentId: "native-sub-2",
      status: "completed",
      summary: "Clock skew tolerance is 30s",
      output: "Clock skew tolerance is configured to 30 seconds in jwt.ts.",
    });

    // Complete level-1 subagent and parent turn.
    session.emit({
      type: "subagent.done",
      subagentId: "native-sub-1",
      status: "completed",
      summary: "All auth checks pass",
    });
    session.emit({ type: "text.done", key: "p1", text: "Parent summary done." });
    session.emit({ type: "turn.done", status: "completed", message: null });

    await until(() => h.host.repo.agent(parentId)?.state === "idle");

    // Verify nested child tree & isolated transcripts.
    const sub2 = h.host.repo.agents().find((a) => a.nativeSubagent?.nativeId === "native-sub-2")!;
    expect(sub2.parentId).toBe(sub1.id);
    expect(sub2.nativeSubagent?.ownerAgentId).toBe(parentId);
    expect(sub2.state).toBe("done");
    expect(h.host.repo.agent(sub1.id)?.state).toBe("done");

    const parentItems = h.host.runtime.items(parentId);
    expect(parentItems.some((i) => i.kind === "tool_call" && i.callId === "child-call-1")).toBe(false);
    expect(parentItems.some((i) => i.kind === "agent_message" && i.text.includes("Token expiry verified"))).toBe(false);
    expect(parentItems.find((i) => i.kind === "subagent")).toMatchObject({
      childAgentId: sub1.id,
      status: "completed",
      summary: "All auth checks pass",
    });

    const sub1Items = h.host.runtime.items(sub1.id);
    expect(sub1Items.map((i) => i.kind)).toEqual(
      expect.arrayContaining(["user_message", "reasoning", "tool_call", "plan", "agent_message", "subagent"]),
    );
    expect(sub1Items.find((i) => i.kind === "user_message")).toMatchObject({
      text: "Inspect auth middleware for expiry checks",
    });
    expect(sub1Items.find((i) => i.kind === "subagent")).toMatchObject({
      childAgentId: sub2.id,
      status: "completed",
    });

    // Output-only sub-subagent synthesized an `agent_message` from `output`.
    const sub2Items = h.host.runtime.items(sub2.id);
    expect(sub2Items.find((i) => i.kind === "agent_message")).toMatchObject({
      text: "Clock skew tolerance is configured to 30 seconds in jwt.ts.",
    });

    // 3. Managed-by-parent command guards reject independent mutations & attaching child Agents.
    for (const bad of [
      h.cmd("agent.send", { agentId: sub1.id, text: "hi", mentions: [], mode: "steer" }),
      h.cmd("agent.stop", { agentId: sub1.id }),
      h.cmd("agent.configure", { agentId: sub1.id, model: "other", effort: null, permissionMode: "auto" }),
      h.cmd("agent.compact", { agentId: sub1.id }),
      h.cmd("agent.resetNativeSession", { agentId: sub1.id }),
      h.cmd("agent.carriedContext.update", { agentId: sub1.id, itemId: "i-fake", markdown: "no" }),
      h.cmd("agent.create", {
        workspaceId: sub1.workspaceId,
        parentId: sub1.id,
        executor: h.adapter.id,
        model: null,
        effort: null,
        permissionMode: "auto",
        text: "child under native subagent",
        mentions: [],
      }),
    ]) {
      const receipt = await bad;
      expect(receipt.status).toBe("rejected");
      expect(receipt.error?.code).toBe("unsupported");
    }

    // 3b. User rename persists and is not overwritten by subsequent runtime updates.
    const renamed = await h.cmd("agent.rename", { agentId: sub1.id, title: "Pinned Auth Name" });
    expect(renamed.status).toBe("accepted");
    session.emit({ type: "subagent.updated", subagentId: "sub-1", title: "Runtime Overwrite Attempt" });
    await until(() => h.host.repo.agent(sub1.id)?.title === "Pinned Auth Name");
    expect(h.host.repo.agent(sub1.id)?.title).toBe("Pinned Auth Name");

    // 4. Forking a native subagent rejects `native` mode and uses `context_carry` to create a standalone interactive Agent.
    const nativeFork = await h.cmd("agent.fork", { agentId: sub1.id, mode: "native" });
    expect(nativeFork.status).toBe("rejected");
    expect(nativeFork.error?.code).toBe("unsupported");

    const autoFork = await h.cmd("agent.fork", { agentId: sub1.id, title: "Continue auth audit" });
    expect(autoFork.status).toBe("accepted");
    expect(autoFork.result?.forkMode).toBe("context_carry");
    const forkedAgent = h.host.repo.agent(autoFork.result?.agentId ?? "")!;
    expect(forkedAgent.nativeSubagent).toBeNull();
    expect(forkedAgent.parentId).toBeNull();
    expect(forkedAgent.forkOf).toBe(sub1.id);
  });

  it("promotes the exact provisional child without splitting a live transcript or merging siblings", async () => {
    const h = setupHost();
    const { parentId, session } = await createParentAgent(h);
    for (const id of ["tool-a", "tool-b"]) {
      session.emit({
        type: "subagent.started",
        subagentId: id,
        parentToolCallId: id,
        title: "Reviewer",
        prompt: "Inspect",
      });
      session.emit({ type: "text.done", key: "first", text: id, subagentId: id });
    }
    await until(() => Boolean(h.host.repo.nativeSubagentAgent(parentId, "tool-b")));
    const before = h.host.repo.nativeSubagentAgent(parentId, "tool-a")!;
    const firstCard = h.host.repo.items(parentId).find((i) => i.kind === "subagent" && i.childAgentId === before.id)!;
    session.emit({
      type: "subagent.started",
      subagentId: "session-a",
      parentToolCallId: "tool-a",
      title: "Reviewer",
      prompt: "Inspect",
    });
    session.emit({ type: "text.done", key: "next", text: "Answer", subagentId: "session-a" });
    session.emit({ type: "subagent.done", subagentId: "session-a", status: "completed", summary: "Answer" });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => h.host.repo.agent(parentId)?.state === "idle");
    await h.host.close();
    const after = createHost(h.config, { adapters: [createControlledAdapter()], probeOnStart: false });
    cleanup.push(() => after.close());
    expect(after.repo.nativeSubagentAgent(parentId, "session-a")?.id).toBe(before.id);
    expect(after.repo.nativeSubagentAgent(parentId, "tool-a")).toBeNull();
    expect(after.repo.nativeSubagentAgent(parentId, "tool-b")?.id).not.toBe(before.id);
    expect(after.repo.item(firstCard.id)).toMatchObject({
      subagentId: "session-a",
      childAgentId: before.id,
      status: "completed",
    });
    expect(after.repo.items(parentId).filter((i) => i.kind === "subagent")).toHaveLength(2);
    expect(after.repo.turns(before.id)).toHaveLength(1);
    expect(after.repo.items(before.id).sort((a, b) => a.order - b.order)).toMatchObject([
      { text: "Inspect" },
      { text: "tool-a" },
      { text: "Answer" },
    ]);
  });

  it("keeps the original Codex child name on resume and honors manual names on late updates", async () => {
    const h = setupHost(undefined, createControlledAdapter("codex"));
    const { parentId, session } = await createParentAgent(h);
    const subagentId = "thread";
    const child = () => h.host.repo.nativeSubagentAgent(parentId, subagentId);
    const card = () => h.host.runtime.items(parentId).find((i) => i.kind === "subagent");
    session.emit({ type: "subagent.started", subagentId, parentToolCallId: "launch", title: "Review" });
    session.emit({ type: "subagent.done", subagentId, status: "completed", summary: "First" });
    await until(() => child()?.state === "done");
    session.emit({
      type: "subagent.started",
      subagentId,
      parentToolCallId: null,
      title: "Subagent",
      prompt: "Continue",
    });
    await until(() => child()?.state === "running");
    expect(child()?.title).toBe("Review");
    expect(card()?.title).toBe("Review");
    h.host.repo.write(() => h.host.repo.saveAgent({ ...child()!, title: "Custom", titleSource: "user" }));
    session.emit({ type: "subagent.updated", subagentId, title: "Native", summary: "Second" });
    await until(() => card()?.summary === "Second");
    expect(card()?.title).toBe("Custom");
    session.emit({ type: "subagent.done", subagentId, title: "Native", status: "completed", summary: "Finish" });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => h.host.repo.agent(parentId)?.state === "idle");
    expect(card()?.title).toBe("Custom");
    expect(child()?.title).toBe("Custom");
  });

  it("repairs only proven Codex spawn placeholders on restart and preserves real transcripts and manual names", async () => {
    const h = setupHost(undefined, createControlledAdapter("codex"));
    const { parentId, session } = await createParentAgent(h);
    for (const key of ["linked", "reopened", "renamed", "different", "output", "pinned", "unlinked"]) {
      const callId = `exec-${key}`;
      const prompt = `Review ${key}`;
      session.emit({ type: "subagent.started", subagentId: callId, parentToolCallId: callId, title: prompt, prompt });
      if (key === "output") session.emit({ type: "text.done", subagentId: callId, key: "msg", text: "Keep me" });
      session.emit({ type: "subagent.done", subagentId: callId, status: "completed", summary: null });
      session.emit({
        type: "tool.started",
        callId,
        title: key === "unlinked" ? "resumeAgent" : "spawnAgent",
        toolKind: "agent",
        input: { prompt, receiverThreadIds: [] },
        locations: [],
      });
      session.emit({ type: "tool.done", callId, status: "completed", output: null, diffs: null, exitCode: null });
      const subagentId = `thread-${key}`;
      session.emit({
        type: "subagent.started",
        subagentId,
        parentToolCallId: key === "reopened" || key === "unlinked" ? "later-call" : callId,
        title: "wait",
        prompt: key === "different" ? "Another task" : prompt,
      });
      session.emit({ type: "text.done", subagentId, key: "answer", text: `Result ${key}` });
      session.emit({ type: "subagent.done", subagentId, status: "completed", summary: `Result ${key}` });
    }
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => h.host.repo.agent(parentId)?.state === "idle");
    const find = (id: string) => h.host.repo.nativeSubagentAgent(parentId, id)!;
    const real = find("thread-linked");
    const transcript = h.host.repo.items(real.id);
    h.host.repo.write(() => {
      h.host.repo.saveAgent({ ...find("thread-renamed"), title: "My review", titleSource: "user" });
      h.host.repo.saveAgent({ ...find("exec-pinned"), pinned: true });
    });
    const removal = vi.spyOn(h.host.repo, "deleteItem").mockReturnValueOnce(false);
    expect(() => repairCodexSubagents(h.host.repo)).toThrow("Missing Codex placeholder card");
    removal.mockRestore();
    expect(find("thread-linked").title).toBe("wait");
    expect(h.host.repo.items(parentId).filter((i) => i.kind === "subagent")).toHaveLength(14);
    await h.host.close();

    const after = createHost(h.config, { adapters: [createControlledAdapter("codex")], probeOnStart: false });
    cleanup.push(() => after.close());
    const child = (id: string) => after.repo.nativeSubagentAgent(parentId, id)!;
    const cards = () => after.repo.items(parentId).filter((i) => i.kind === "subagent");
    expect(cards()).toHaveLength(11);
    for (const key of ["linked", "reopened", "renamed"]) {
      const title = key === "renamed" ? "My review" : `Review ${key}`;
      expect(child(`exec-${key}`).archived).toBe(true);
      expect(child(`thread-${key}`)).toMatchObject({
        title,
        archived: false,
        nativeSubagent: { parentToolCallId: `exec-${key}` },
      });
      expect(cards().find((c) => c.subagentId === `thread-${key}`)).toMatchObject({
        title,
        summary: `Result ${key}`,
        parentToolCallId: `exec-${key}`,
      });
    }
    for (const key of ["different", "output", "pinned", "unlinked"]) expect(child(`exec-${key}`).archived).toBe(false);
    expect(after.repo.items(real.id).sort((a, b) => a.order - b.order)).toEqual(
      transcript.sort((a, b) => a.order - b.order),
    );
    const before = cards();
    repairCodexSubagents(after.repo);
    expect(cards()).toEqual(before);
  });

  it("keeps background native subagents alive past parent turn.done and recovers cleanly as interrupted after Host restart", async () => {
    const h = setupHost();
    const { parentId, session } = await createParentAgent(h);

    session.emit({
      type: "subagent.started",
      subagentId: "bg-sub-1",
      parentToolCallId: "tc-bg-1",
      title: "Background indexer",
      role: "explore",
      background: true,
    });
    session.emit({ type: "text.done", key: "p1", text: "Launched background task." });
    session.emit({ type: "turn.done", status: "completed", message: null });

    await until(() => h.host.repo.agent(parentId)?.state === "idle");

    const bgSub = h.host.repo.agents().find((a) => a.nativeSubagent?.nativeId === "bg-sub-1")!;
    expect(bgSub.state).toBe("running");
    expect(h.host.runtime.isActive(bgSub.id)).toBe(true);

    // Background subagent streams text after parent turn ended.
    session.emit({ type: "text.delta", key: "bg-m1", delta: "Indexed 42 files", subagentId: "bg-sub-1" });
    await until(() =>
      h.host.runtime.items(bgSub.id).some((i) => i.kind === "agent_message" && i.text.includes("Indexed 42 files")),
    );

    // Flush & simulate abrupt Host restart: recovery must mark native subagent `interrupted` (NOT `unknown`).
    h.host.runtime.flushLiveState();
    await h.host.close();

    const restarted: HostInstance = createHost(h.config, {
      adapters: [createControlledAdapter()],
      probeOnStart: false,
      runtime: { flushMs: 5, stopTimeoutMs: 50 },
    });
    cleanup.push(() => restarted.close());

    const recovered = restarted.repo.agent(bgSub.id)!;
    expect(recovered.state).toBe("interrupted");
    expect(recovered.nativeSubagent?.nativeId).toBe("bg-sub-1");
    expect(restarted.repo.items(bgSub.id).some((i) => i.kind === "agent_message")).toBe(true);
  });

  const startWorker = {
    type: "subagent.started",
    subagentId: "worker",
    parentToolCallId: "launch",
    title: "Worker",
    background: true,
  } as const;

  it.each(["agent.archive", "agent.archiveBatch"] as const)(
    "%s interrupts nested background work and closes its idle owner's session",
    async (command) => {
      const h = setupHost();
      const { repo, runtime } = h.host;
      const { parentId, session } = await createParentAgent(h);
      session.emit(startWorker);
      session.emit({
        type: "subagent.started",
        subagentId: "nested",
        parentSubagentId: "worker",
        parentToolCallId: "review",
        title: "Reviewer",
        background: true,
      });
      session.emit({ type: "turn.done", status: "completed", message: null });
      await until(() => repo.agent(parentId)?.state === "idle");
      const worker = repo.agents().find((a) => a.parentId === parentId)!;
      const nested = repo.agents().find((a) => a.parentId === worker.id)!;
      session.emit({
        type: "tool.started",
        subagentId: "worker",
        callId: "read",
        toolKind: "read",
        title: "Read file",
        input: {},
        locations: [],
      });
      session.emit({ type: "text.delta", subagentId: "worker", key: "partial", delta: "Progress" });
      session.emit({
        type: "permission.requested",
        subagentId: "nested",
        requestId: "approval",
        toolCallId: null,
        title: "Review",
        detail: null,
        options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
      });
      await until(() => repo.agent(nested.id)?.attention === "approval");
      expect(session.closed).toBe(false);

      const receipt =
        command === "agent.archive"
          ? await h.cmd(command, { agentId: parentId, archived: true })
          : await h.cmd(command, { agentIds: [parentId], archived: true });
      expect(receipt.status).toBe("accepted");
      expect(receipt.result?.affectedCount).toBe("3");
      expect(receipt.result?.stoppedCount).toBe("1");
      expect(session.closed).toBe(true);
      expect(repo.agent(parentId)?.archived).toBe(true);
      expect(repo.latestTurn(parentId)?.status).toBe("completed");
      for (const child of [worker, nested]) {
        expect(runtime.isActive(child.id)).toBe(false);
        expect(runtime.hasLiveConversationState(child.id)).toBe(false);
        expect(repo.latestTurn(child.id)?.status).toBe("interrupted");
        expect(repo.agent(child.id)).toMatchObject({
          archived: true,
          state: "interrupted",
          attention: null,
          unread: false,
        });
        expect(repo.items(child.parentId!).find((i) => i.kind === "subagent")).toMatchObject({ status: "interrupted" });
      }
      expect(repo.items(worker.id).find((i) => i.kind === "agent_message")).toMatchObject({
        text: "Progress",
        streaming: false,
      });
      expect(repo.items(worker.id).find((i) => i.kind === "tool_call")).toMatchObject({ status: "failed" });
      expect(repo.items(nested.id).find((i) => i.kind === "permission_request")).toMatchObject({ status: "expired" });
      expect(runtime.openRequestKind(parentId)).toBeNull();
    },
  );

  it("releases background work when the parent completes during archive cancellation", async () => {
    const h = setupHost();
    const { repo, runtime } = h.host;
    const { parentId, session } = await createParentAgent(h);
    session.emit(startWorker);
    await until(() => repo.agents().some((a) => a.parentId === parentId));
    const child = repo.agents().find((a) => a.parentId === parentId)!;
    const cancel = vi.spyOn(session, "cancel").mockImplementationOnce(async () => {
      session.emit({ type: "turn.done", status: "completed", message: null });
    });
    const close = vi.spyOn(session, "close");
    const receipt = await h.cmd("agent.archive", { agentId: parentId, archived: true });
    expect(receipt.status).toBe("accepted");
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(repo.latestTurn(parentId)?.status).toBe("completed");
    expect(repo.latestTurn(child.id)?.status).toBe("interrupted");
    expect(runtime.isActive(child.id)).toBe(false);
  });

  it("releases the owner's session even if its background child was archived separately", async () => {
    const h = setupHost();
    const { repo, runtime } = h.host;
    const { parentId, session } = await createParentAgent(h);
    session.emit(startWorker);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => repo.agent(parentId)?.state === "idle");
    const child = repo.agents().find((a) => a.parentId === parentId)!;
    expect((await h.cmd("agent.archive", { agentId: child.id, archived: true })).status).toBe("accepted");
    expect(session.closed).toBe(false);
    const receipt = await h.cmd("agent.archiveBatch", { agentIds: [parentId], archived: true });
    expect(receipt.result?.affectedCount).toBe("1");
    expect(session.closed).toBe(true);
    expect(runtime.isActive(child.id)).toBe(false);
    expect(repo.latestTurn(child.id)?.status).toBe("interrupted");
    expect(repo.agent(child.id)).toMatchObject({ archived: true, unread: false });
  });

  it("detaches the archived owner during compaction before late events can reopen children", async () => {
    const h = setupHost();
    const { repo } = h.host;
    const { parentId, session } = await createParentAgent(h);
    session.emit(startWorker);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => repo.agent(parentId)?.state === "idle");
    const child = repo.agents().find((a) => a.parentId === parentId)!;
    const compact = vi.spyOn(session, "compact").mockResolvedValueOnce(undefined);
    const compacting = h.cmd("agent.compact", { agentId: parentId });
    await until(() => compact.mock.calls.length > 0);
    const receipt = await h.cmd("agent.archive", { agentId: parentId, archived: true });
    session.emit(startWorker);
    expect(receipt.status).toBe("accepted");
    expect(session.closed).toBe(true);
    expect((await compacting).status).toBe("rejected");
    expect(repo.agent(child.id)).toMatchObject({ archived: true, state: "interrupted" });
    expect(repo.latestTurn(child.id)?.status).toBe("interrupted");
  });

  it("detaches late child events on archive even when a delta reopened the child after the parent finished", async () => {
    const h = setupHost();
    const { repo, runtime } = h.host;
    const { parentId, session } = await createParentAgent(h);
    const start = {
      type: "subagent.started",
      subagentId: "child",
      parentToolCallId: "launch",
      title: "Child",
    } as const;
    session.emit(start);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => repo.agent(parentId)?.state === "idle");
    const child = repo.agents().find((a) => a.parentId === parentId)!;
    expect(repo.latestTurn(child.id)?.status).toBe("completed");
    session.emit({ type: "text.delta", subagentId: "child", key: "message", delta: "Before" });
    await until(() => runtime.isActive(child.id));
    const close = session.close.bind(session);
    const closing = vi.spyOn(session, "close").mockImplementationOnce(async () => {
      // Simulate a native transport with buffered output during shutdown.
      session.emit(start);
      session.emit({ type: "text.delta", subagentId: "child", key: "message", delta: "After" });
      await close();
    });
    const receipt = await h.cmd("agent.archive", { agentId: parentId, archived: true });
    expect(receipt.status).toBe("accepted");
    expect(closing).toHaveBeenCalledTimes(1);
    expect(repo.agent(child.id)).toMatchObject({ archived: true, state: "interrupted" });
    expect(repo.turns(child.id).map((turn) => turn.status)).toEqual(["completed", "interrupted"]);
    expect(repo.items(child.id).find((item) => item.kind === "agent_message")).toMatchObject({
      text: "Before",
      streaming: false,
    });
    expect(runtime.isActive(child.id)).toBe(false);

    expect((await h.cmd("agent.archive", { agentId: child.id, archived: false })).result?.affectedCount).toBe("2");
    await h.cmd("agent.send", { agentId: parentId, text: "Resume", mentions: [], mode: "queue" });
    const resumed = await h.adapter.waitForSend(2);
    resumed.emit(start);
    await until(() => runtime.isActive(child.id));
    expect(repo.turns(child.id).map((turn) => turn.status)).toEqual(["completed", "interrupted", "running"]);
    resumed.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => !runtime.isActive(child.id));
  });

  it("projects Antigravity async invoke_subagent transcripts end-to-end through createAcpAdapter and survives Host restart", async () => {
    const fakeAcpBin = resolve(import.meta.dirname, "../../../packages/agents/fixtures/fake-acp.mjs");
    const agyAppData = mkdtempSync(join(tmpdir(), "ramulus-host-agy-sub-"));
    cleanup.push(() => rmSync(agyAppData, { recursive: true, force: true }));

    // Headless Linux has no desktop credential store. Keep the fixture independent of local accounts.
    writeFileSync(join(agyAppData, "antigravity-oauth-token"), "fixture");
    const agyAdapter = createAgentAdapters({
      env: {
        ...process.env,
        HOME: agyAppData,
        RAMULUS_AGENT_AGY_BIN: fakeAcpBin,
        FAKE_ACP_AGY_STYLE: "1",
        FAKE_ACP_SESSION_ID: "agy-host-e2e-parent-0001",
        ANTIGRAVITY_APP_DATA_DIR: agyAppData,
      },
    }).find((a) => a.id === "agy");
    expect(agyAdapter).toBeDefined();

    const dir = mkdtempSync(join(tmpdir(), "ramulus-subagent-agy-host-"));
    const config: HostConfig = {
      home: dir,
      dataDir: join(dir, "host"),
      spacesDir: join(dir, "spaces"),
      personalDir: join(dir, "spaces", "Personal"),
      worktreesDir: join(dir, "spaces", "Worktrees"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "AGY Subagent E2E Host",
    };
    const host = createHost(config, {
      adapters: [agyAdapter!],
      probeOnStart: false,
      runtime: { flushMs: 5, stopTimeoutMs: 50 },
    });
    cleanup.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => host.close(),
    );
    let seq = 0;
    const cmd = <T extends CommandType>(type: T, input: CommandInput<T>) =>
      executeCommand(host, { ...input, type, commandId: `agy-e2e-${++seq}` } as unknown as Command);

    await host.executors.refresh();
    const project = await cmd("project.create", { name: "AGY Demo" });
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "# Demo\n");
    const ws = await cmd("workspace.add", {
      projectId: project.result?.projectId ?? "",
      path: repoDir,
      name: null,
    });
    const created = await cmd("agent.create", {
      workspaceId: ws.result?.workspaceId ?? "",
      parentId: null,
      executor: "agy",
      model: null,
      effort: null,
      permissionMode: "auto",
      text: "agy-subagent-async",
      mentions: [],
    });
    const parentId = created.result?.agentId ?? "";
    expect(parentId, JSON.stringify(created.error)).toBeTruthy();

    await until(() => host.repo.agent(parentId)?.state === "idle", 10_000);

    const sub = host.repo.agents().find((a) => a.nativeSubagent?.ownerAgentId === parentId);
    expect(sub).toBeDefined();
    expect(sub!.title).toBe("Project Import Auditor");
    expect(sub!.state).toBe("done");
    expect(sub!.nativeSubagent?.background).toBe(true);

    const subItems = host.runtime.items(sub!.id);
    expect(subItems.map((i) => i.kind)).toEqual(
      expect.arrayContaining(["user_message", "reasoning", "plan", "tool_call", "agent_message"]),
    );
    expect(subItems.find((i) => i.kind === "agent_message")).toMatchObject({
      text: "# Import Flow Audit\n\nVerified multi-folder workspace registration and nested path guards.",
    });

    const parentSubCard = host.runtime.items(parentId).find((i) => i.kind === "subagent");
    expect(parentSubCard).toMatchObject({
      kind: "subagent",
      childAgentId: sub!.id,
      status: "completed",
      summary: "# Import Flow Audit Verified multi-folder workspace registration and nested path guards.",
    });

    // Restart Host and verify persisted subagent transcript survives reload from SQLite.
    host.runtime.flushLiveState();
    await host.close();
    const restarted = createHost(config, {
      adapters: [agyAdapter!],
      probeOnStart: false,
      runtime: { flushMs: 5, stopTimeoutMs: 50 },
    });
    cleanup.push(() => restarted.close());
    const reloadedItems = restarted.repo.items(sub!.id);
    expect(reloadedItems.map((i) => i.kind)).toEqual(
      expect.arrayContaining(["user_message", "reasoning", "plan", "tool_call", "agent_message"]),
    );
  }, 15_000);

  it("persists codemode nestedCalls across Host restart without spawning child subagents and cancels running nested calls on stop", async () => {
    const adapter = createFakeAdapter({
      id: "pi",
      name: "Pi",
      protocol: "RPC",
      capabilities: { permissionModes: ["auto"], subagents: true },
      turns: [
        [
          {
            kind: "event",
            event: {
              type: "tool.started",
              callId: "cm-1",
              toolKind: "execute",
              title: "codemode",
              input: { code: "return await tools.read({ path: 'README.md' });" },
              locations: [],
            },
          },
          {
            kind: "event",
            event: {
              type: "tool.updated",
              callId: "cm-1",
              title: null,
              outputDelta: null,
              diffs: null,
              locations: [{ path: "README.md", line: 1 }],
              nestedCalls: [
                {
                  id: "cm-1/1",
                  name: "read",
                  toolKind: "read",
                  summary: "README.md",
                  status: "running",
                  locations: [{ path: "README.md", line: 1 }],
                },
              ],
            },
          },
          {
            kind: "event",
            event: {
              type: "tool.done",
              callId: "cm-1",
              status: "completed",
              output: "Script completed\nWall time 0.2 seconds\nOutput:\n# Demo",
              exitCode: null,
              diffs: null,
              locations: [{ path: "README.md", line: 1 }],
              nestedCalls: [
                {
                  id: "cm-1/1",
                  name: "read",
                  toolKind: "read",
                  summary: "README.md",
                  status: "completed",
                  durationMs: 14,
                  locations: [{ path: "README.md", line: 1 }],
                },
              ],
            },
          },
          { kind: "event", event: { type: "text.done", key: "m1", text: "Done." } },
        ],
        [
          {
            kind: "event",
            event: {
              type: "tool.started",
              callId: "cm-2",
              toolKind: "execute",
              title: "codemode",
              input: { code: "await tools.bash({ command: 'sleep 30' });" },
              locations: [],
            },
          },
          {
            kind: "event",
            event: {
              type: "tool.updated",
              callId: "cm-2",
              title: null,
              outputDelta: null,
              diffs: null,
              nestedCalls: [
                { id: "cm-2/1", name: "bash", toolKind: "execute", summary: "sleep 30", status: "running" },
              ],
            },
          },
          { kind: "hang" },
        ],
      ],
    });

    const dir = mkdtempSync(join(tmpdir(), "ramulus-codemode-host-"));
    const config: HostConfig = {
      home: dir,
      dataDir: join(dir, "host"),
      spacesDir: join(dir, "spaces"),
      personalDir: join(dir, "spaces", "Personal"),
      worktreesDir: join(dir, "spaces", "Worktrees"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Codemode Host",
    };
    const host = createHost(config, {
      adapters: [adapter],
      probeOnStart: false,
      runtime: { flushMs: 5, stopTimeoutMs: 50 },
    });
    cleanup.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => host.close(),
    );
    let seq = 0;
    const cmd = <T extends CommandType>(type: T, input: CommandInput<T>) =>
      executeCommand(host, { ...input, type, commandId: `cm-e2e-${++seq}` } as unknown as Command);

    await host.executors.refresh();
    const project = await cmd("project.create", { name: "Pi Codemode" });
    const repoDir = join(dir, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "README.md"), "# Demo\n");
    const ws = await cmd("workspace.add", {
      projectId: project.result?.projectId ?? "",
      path: repoDir,
      name: null,
    });
    const created = await cmd("agent.create", {
      workspaceId: ws.result?.workspaceId ?? "",
      parentId: null,
      executor: "pi",
      model: null,
      effort: null,
      permissionMode: "auto",
      text: "Run codemode",
      mentions: [],
    });
    const agentId = created.result?.agentId ?? "";

    await until(() => host.repo.agent(agentId)?.state === "idle", 5_000);
    expect(host.repo.agents().filter((a) => a.nativeSubagent?.ownerAgentId === agentId)).toHaveLength(0);
    const tc1 = host.runtime.items(agentId).find((i) => i.kind === "tool_call" && i.callId === "cm-1");
    expect(tc1).toMatchObject({
      kind: "tool_call",
      status: "completed",
      nestedCalls: [
        { id: "cm-1/1", name: "read", toolKind: "read", summary: "README.md", status: "completed", durationMs: 14 },
      ],
    });

    // Turn 2: interrupt mid-codemode -> running nestedCalls settle to "cancelled".
    await cmd("agent.send", { agentId, text: "Run hanging codemode", mentions: [], mode: "queue" });
    await until(
      () =>
        host.runtime
          .items(agentId)
          .some((i) => i.kind === "tool_call" && i.callId === "cm-2" && (i.nestedCalls?.length ?? 0) === 1),
      5_000,
    );
    await cmd("agent.stop", { agentId });
    await until(() => host.repo.agent(agentId)?.state === "interrupted", 5_000);
    const tc2 = host.runtime.items(agentId).find((i) => i.kind === "tool_call" && i.callId === "cm-2");
    expect(tc2?.kind === "tool_call" && tc2.nestedCalls?.[0]?.status).toBe("cancelled");

    // Restart Host and verify nestedCalls persisted cleanly in SQLite.
    host.runtime.flushLiveState();
    await host.close();
    const restarted = createHost(config, {
      adapters: [adapter],
      probeOnStart: false,
      runtime: { flushMs: 5, stopTimeoutMs: 50 },
    });
    cleanup.push(() => restarted.close());
    const reloaded = restarted.repo.items(agentId).find((i) => i.kind === "tool_call" && i.callId === "cm-1");
    expect(reloaded?.kind === "tool_call" && reloaded.nestedCalls).toEqual([
      {
        id: "cm-1/1",
        name: "read",
        toolKind: "read",
        summary: "README.md",
        status: "completed",
        durationMs: 14,
        locations: [{ path: "README.md", line: 1 }],
      },
    ]);
  });
});
