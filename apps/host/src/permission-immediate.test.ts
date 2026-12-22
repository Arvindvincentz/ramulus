import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentAdapter,
  type AgentEvent,
  AgentFailure,
  type AgentSession,
  type NativeRef,
  type PermissionMode,
  type RequestAnswer,
  type StartOptions,
} from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "./application/commands.ts";
import { createHost } from "./host.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function until(pred: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition");
}

function makeControlledAdapter(config?: {
  modeSwitchResult?: (mode: PermissionMode) => boolean | "reject";
  autoApproveCheck?: (requestId: string, mode: PermissionMode) => boolean;
  onAnswer?: (requestId: string) => Promise<void>;
  delayStart?: () => Promise<void>;
}) {
  let seq = 0;
  const starts: Array<{ kind: "start" | "resume"; permissionMode: PermissionMode }> = [];
  const modeCalls: PermissionMode[] = [];
  const answers: Array<{ requestId: string; answer: RequestAnswer }> = [];
  const closes: number[] = [];

  let currentEmit: ((ev: AgentEvent) => void) | null = null;
  let currentSendCount = 0;

  const makeSession = (nativeId: string, _opts: StartOptions): AgentSession => {
    const queue: AgentEvent[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    const emit = (ev: AgentEvent) => {
      queue.push(ev);
      wake?.();
      wake = null;
    };
    currentEmit = emit;

    return {
      executor: "codex",
      nativeRef: () => ({ executor: "codex", nativeId }),
      async send() {
        currentSendCount += 1;
      },
      async cancel() {},
      async answer(requestId, answer) {
        answers.push({ requestId, answer });
        await config?.onAnswer?.(requestId);
      },
      async setPermissionMode(mode) {
        modeCalls.push(mode);
        const verdict = config?.modeSwitchResult?.(mode);
        if (verdict === "reject") throw new AgentFailure("unsupported", "rejected by adapter");
        return verdict ?? true;
      },
      ...(config?.autoApproveCheck
        ? {
            shouldAutoApprovePending(requestId: string, mode: PermissionMode) {
              return config.autoApproveCheck?.(requestId, mode) ?? false;
            },
          }
        : {}),
      async *events() {
        while (!closed || queue.length > 0) {
          const next = queue.shift();
          if (next) yield next;
          else
            await new Promise<void>((r) => {
              wake = r;
            });
        }
      },
      async close() {
        closed = true;
        closes.push(Date.now());
        wake?.();
      },
    };
  };

  const adapter: AgentAdapter = {
    id: "codex",
    name: "Codex",
    protocol: "test",
    capabilities: () => ({
      permissionRequests: true,
      permissionModes: ["ask", "auto", "full"],
      questions: true,
      plans: false,
      cancel: true,
      steer: false,
      resume: true,
      fork: false,
      compact: false,
      review: false,
      attachments: { images: false, files: false },
      fastTier: false,
      nativeSessions: false,
      subagents: false,
      modelCatalog: false,
      effortOptions: false,
      mcp: false,
      hooks: false,
      slashCommands: false,
    }),
    probe: async () => ({
      status: "ready",
      version: "1.0.0",
      binary: null,
      message: null,
      loginCommand: null,
      models: [],
      defaultModel: null,
      checkedAt: Date.now(),
    }),
    start: async (opts) => {
      if (config?.delayStart) await config.delayStart();
      starts.push({ kind: "start", permissionMode: opts.permissionMode });
      return makeSession(`native-${++seq}`, opts);
    },
    resume: async (ref: NativeRef, opts) => {
      starts.push({ kind: "resume", permissionMode: opts.permissionMode });
      return makeSession(ref.nativeId, opts);
    },
  };

  return {
    adapter,
    starts,
    modeCalls,
    answers,
    closes,
    emit: (ev: AgentEvent) => currentEmit?.(ev),
    sendCount: () => currentSendCount,
  };
}

function setupHost(adapter: AgentAdapter) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ramulus-perm-imm-"));
  const home = join(root, "home");
  const host = createHost(
    {
      host: "127.0.0.1",
      port: 0,
      hostName: "perm-imm-host",
      dataDir: join(home, "host"),
      home,
      personalDir: join(home, "personal"),
      webDist: null,
    },
    { adapters: [adapter], probeOnStart: false },
  );
  cleanups.push(async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  return host;
}

function seedAgent(host: ReturnType<typeof createHost>, permissionMode: PermissionMode = "ask") {
  const ws = host.repo.workspaces()[0];
  if (!ws) throw new Error("expected workspace");
  const now = Date.now();
  const agentId = "a-perm-imm";
  host.repo.write(() => {
    host.repo.saveAgent({
      id: agentId,
      workspaceId: ws.id,
      title: "Immediate Perm Agent",
      executor: "codex",
      model: null,
      effort: null,
      permissionMode,
      parentId: null,
      forkOf: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: null,
      createdAt: now,
      updatedAt: now,
    });
  });
  return agentId;
}

describe("Immediate permission mode switching (Host runtime + agent.configure)", () => {
  it("immediately auto-approves pending approval requests on switch to full, auto-approves residual in-turn requests, and stops on downgrade", async () => {
    const ctl = makeControlledAdapter();
    const host = setupHost(ctl.adapter);
    await host.executors.refresh();
    const agentId = seedAgent(host, "ask");

    host.runtime.startTurn(agentId, { text: "run work", mentions: [] });
    await until(() => ctl.sendCount() === 1);

    // Agent emits a pending permission request while in `ask`.
    ctl.emit({
      type: "permission.requested",
      requestId: "req-1",
      toolCallId: null,
      title: "Run shell command",
      detail: "rm -rf build",
      options: [
        { id: "allow", label: "Allow once", kind: "allow_once" },
        { id: "deny", label: "Deny", kind: "reject_once" },
      ],
    });
    await until(() => host.repo.agent(agentId)?.attention === "approval");

    // User switches to `full` via agent.configure -> immediately applies & approves req-1!
    const receipt = await executeCommand(
      { ...host },
      {
        type: "agent.configure",
        commandId: "cmd-perm-1",
        agentId,
        model: null,
        effort: null,
        permissionMode: "full",
      },
    );

    expect(receipt.status).toBe("accepted");
    expect(receipt.result).toEqual({ permissionEffect: "applied", autoApprovedCount: "1" });
    expect(host.repo.agent(agentId)?.permissionMode).toBe("full");
    expect(host.repo.agent(agentId)?.attention).toBeNull();
    expect(ctl.answers).toEqual([{ requestId: "req-1", answer: { kind: "permission", optionId: "allow" } }]);
    const req1Item = host.repo.items(agentId).find((i) => i.kind === "permission_request" && i.requestId === "req-1");
    expect(req1Item?.kind === "permission_request" && req1Item.status).toBe("answered");

    const changes: string[] = [];
    const unsubscribe = host.repo.subscribe((ev) => {
      if (ev.type === "item.upserted" && ev.item.kind === "permission_request") changes.push(ev.item.status);
      if (ev.type === "agent.upserted" && ev.agent.attention === "approval") changes.push(ev.agent.state);
    });
    // A residual approval arriving later in the SAME already-running turn also auto-approves immediately.
    ctl.emit({
      type: "permission.requested",
      requestId: "req-2",
      toolCallId: null,
      title: "Modify file",
      detail: "src/a.ts",
      options: [
        { id: "accept", label: "Accept", kind: "allow_once" },
        { id: "decline", label: "Decline", kind: "reject_once" },
      ],
    });
    await until(() => ctl.answers.length === 2);
    expect(ctl.answers[1]).toEqual({ requestId: "req-2", answer: { kind: "permission", optionId: "accept" } });
    expect(host.repo.agent(agentId)?.attention).toBeNull();

    unsubscribe();
    expect(changes).toEqual(["answered"]);

    // Downgrading back to `ask` mid-turn immediately stops auto-approval for subsequent requests.
    const downReceipt = await executeCommand(
      { ...host },
      {
        type: "agent.configure",
        commandId: "cmd-perm-2",
        agentId,
        model: null,
        effort: null,
        permissionMode: "ask",
      },
    );
    expect(downReceipt.result).toEqual({ permissionEffect: "applied" });

    ctl.emit({
      type: "permission.requested",
      requestId: "req-3",
      toolCallId: null,
      title: "Need explicit confirmation",
      detail: "curl https://example.com",
      options: [
        { id: "allow", label: "Allow once", kind: "allow_once" },
        { id: "deny", label: "Deny", kind: "reject_once" },
      ],
    });
    await until(() => host.repo.agent(agentId)?.attention === "approval");
    expect(ctl.answers).toHaveLength(2);

    ctl.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(agentId)?.state === "idle");
  });

  it("keeps automatic replies private through slow delivery, cancellation and failure", async () => {
    let release!: () => void;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ctl = makeControlledAdapter({
      modeSwitchResult: () => false,
      autoApproveCheck: (id) => id !== "manual",
      onAnswer: async (id) => {
        if (id === "slow") await slow;
        if (id === "failed") throw new Error("transport closed");
      },
    });
    const host = setupHost(ctl.adapter);
    await host.executors.refresh();
    const agentId = seedAgent(host);
    host.runtime.startTurn(agentId, { text: "run work", mentions: [] });
    await until(() => ctl.sendCount() === 1);
    const result = await host.runtime.applyPermissionMode(agentId, "full", () =>
      host.repo.write(() => host.repo.saveAgent({ ...host.repo.agent(agentId)!, permissionMode: "full" })),
    );
    expect(result.effect).toBe("deferred_to_next_turn");
    const request = {
      type: "permission.requested",
      toolCallId: null,
      title: "Edit file",
      detail: null,
      options: [
        { id: "always", label: "Always allow", kind: "allow_always" },
        { id: "once", label: "Allow once", kind: "allow_once" },
      ],
    } as const;
    const statuses: string[] = [];
    host.repo.subscribe((ev) => {
      if (ev.type === "item.upserted" && ev.item.kind === "permission_request") {
        statuses.push(`${ev.item.requestId}/${ev.item.status}`);
      }
    });
    ctl.emit({ ...request, requestId: "slow", options: [...request.options] });
    await until(() => ctl.answers.length === 1);
    expect(host.runtime.openRequestKind(agentId)).toBeNull();
    expect(host.repo.openRequests(agentId)).toEqual([]);
    expect(host.repo.agent(agentId)?.state).toBe("running");
    ctl.emit({ type: "request.cancelled", requestId: "slow" });
    ctl.emit({ ...request, requestId: "failed", options: [...request.options] });
    await until(() => statuses.includes("failed/expired"));
    release();
    ctl.emit({ ...request, requestId: "manual", options: [...request.options] });
    ctl.emit({ ...request, requestId: "persistent", options: [request.options[0]] });
    ctl.emit({ ...request, requestId: "login", options: [{ ...request.options[1], requiresUserInput: true }] });
    ctl.emit({ ...request, requestId: "deny", options: [{ id: "no", label: "Deny", kind: "reject_once" }] });
    await until(() => host.repo.openRequests(agentId).length === 4);
    expect(host.repo.agent(agentId)?.attention).toBe("approval");
    expect(statuses).toEqual([
      "slow/cancelled",
      "failed/expired",
      "manual/pending",
      "persistent/pending",
      "login/pending",
      "deny/pending",
    ]);
    expect(ctl.answers).toEqual(
      ["slow", "failed"].map((requestId) => ({
        requestId,
        answer: { kind: "permission", optionId: "once" },
      })),
    );
    ctl.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(agentId)?.state === "idle");
  });

  it("uses session.shouldAutoApprovePending to approve only eligible pending requests on ask -> auto", async () => {
    const ctl = makeControlledAdapter({
      autoApproveCheck: (requestId, mode) => mode === "full" || (mode === "auto" && requestId === "req-write"),
    });
    const host = setupHost(ctl.adapter);
    await host.executors.refresh();
    const agentId = seedAgent(host, "ask");

    host.runtime.startTurn(agentId, { text: "two tools", mentions: [] });
    await until(() => ctl.sendCount() === 1);

    ctl.emit({
      type: "permission.requested",
      requestId: "req-write",
      toolCallId: null,
      title: "Write inside workspace",
      detail: "notes.md",
      options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
    });
    ctl.emit({
      type: "permission.requested",
      requestId: "req-shell",
      toolCallId: null,
      title: "Run command",
      detail: "npm test",
      options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
    });
    await until(() => host.repo.openRequests(agentId).length === 2);

    const receipt = await executeCommand(
      { ...host },
      {
        type: "agent.configure",
        commandId: "cmd-auto",
        agentId,
        model: null,
        effort: null,
        permissionMode: "auto",
      },
    );
    expect(receipt.result).toEqual({ permissionEffect: "applied", autoApprovedCount: "1" });
    expect(ctl.answers).toEqual([{ requestId: "req-write", answer: { kind: "permission", optionId: "allow" } }]);
    expect(host.repo.openRequests(agentId).map((r) => r.requestId)).toEqual(["req-shell"]);

    ctl.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(agentId)?.state === "idle");
  });

  it("recycles idle session immediately when setPermissionMode returns false, and reports deferred_to_next_turn while busy", async () => {
    const ctl = makeControlledAdapter({ modeSwitchResult: (m) => m !== "full" });
    const host = setupHost(ctl.adapter);
    await host.executors.refresh();
    const agentId = seedAgent(host, "auto");

    // Turn 1 starts and completes -> session is idle.
    host.runtime.startTurn(agentId, { text: "turn 1", mentions: [] });
    await until(() => ctl.sendCount() === 1);
    ctl.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(agentId)?.state === "idle");

    // Switching idle session to `full` immediately closes the stale-flag session and reports `applied`.
    const idleReceipt = await executeCommand(
      { ...host },
      {
        type: "agent.configure",
        commandId: "cmd-idle-full",
        agentId,
        model: null,
        effort: null,
        permissionMode: "full",
      },
    );
    expect(idleReceipt.result).toEqual({ permissionEffect: "applied" });
    expect(ctl.closes).toHaveLength(1);

    // Next turn resumes directly with `full`.
    host.runtime.startTurn(agentId, { text: "turn 2", mentions: [] });
    await until(() => ctl.sendCount() === 2);
    expect(ctl.starts.at(-1)).toEqual({ kind: "resume", permissionMode: "full" });

    // Downgrade to `auto` mid-turn succeeds live, then upgrade back to `full` mid-turn reports deferred_to_next_turn
    // while still immediately auto-approving a pending approval card.
    await executeCommand(
      { ...host },
      {
        type: "agent.configure",
        commandId: "cmd-busy-auto",
        agentId,
        model: null,
        effort: null,
        permissionMode: "auto",
      },
    );
    ctl.emit({
      type: "permission.requested",
      requestId: "req-busy",
      toolCallId: null,
      title: "Needs approval",
      detail: null,
      options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
    });
    await until(() => host.repo.agent(agentId)?.attention === "approval");

    const busyReceipt = await executeCommand(
      { ...host },
      {
        type: "agent.configure",
        commandId: "cmd-busy-full",
        agentId,
        model: null,
        effort: null,
        permissionMode: "full",
      },
    );
    expect(busyReceipt.result).toEqual({ permissionEffect: "deferred_to_next_turn", autoApprovedCount: "1" });
    expect(ctl.answers).toEqual([{ requestId: "req-busy", answer: { kind: "permission", optionId: "allow" } }]);

    ctl.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(agentId)?.state === "idle");

    // Turn 3 cleanly resumes with `full`.
    host.runtime.startTurn(agentId, { text: "turn 3", mentions: [] });
    await until(() => ctl.sendCount() === 3);
    expect(ctl.starts.at(-1)).toEqual({ kind: "resume", permissionMode: "full" });
    ctl.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(agentId)?.state === "idle");
  });

  it("reconciles permission changes that race with session startup and preserves DB on adapter rejection", async () => {
    let releaseStart!: () => void;
    const startGate = new Promise<void>((r) => {
      releaseStart = r;
    });
    cleanups.push(() => releaseStart());
    const ctl = makeControlledAdapter({
      delayStart: () => startGate,
      modeSwitchResult: (m) => (m === "ask" ? "reject" : true),
    });
    const host = setupHost(ctl.adapter);
    await host.executors.refresh();
    const agentId = seedAgent(host, "auto");

    // Start turn (adapter.start is still awaiting startGate with permissionMode = "auto").
    host.runtime.startTurn(agentId, { text: "race turn", mentions: [] });
    await new Promise((r) => setTimeout(r, 20));

    // Change permission to `full` while session is still starting!
    const raceReceipt = await executeCommand(
      { ...host },
      {
        type: "agent.configure",
        commandId: "cmd-race-full",
        agentId,
        model: null,
        effort: null,
        permissionMode: "full",
      },
    );
    expect(raceReceipt.status).toBe("accepted");
    expect(raceReceipt.result).toEqual({ permissionEffect: "applied" });

    // Unblock startup -> ensureSession must push `full` to the session BEFORE sending the turn!
    releaseStart();
    await until(() => ctl.sendCount() === 1);
    expect(ctl.modeCalls).toContain("full");

    // Negative check: adapter rejects `ask` -> command fails and DB remains `full` (no split-brain).
    const rejected = await executeCommand(
      { ...host },
      {
        type: "agent.configure",
        commandId: "cmd-reject-ask",
        agentId,
        model: null,
        effort: null,
        permissionMode: "ask",
      },
    );
    expect(rejected.status).toBe("rejected");
    expect(host.repo.agent(agentId)?.permissionMode).toBe("full");

    ctl.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(agentId)?.state === "idle");
  });
});
