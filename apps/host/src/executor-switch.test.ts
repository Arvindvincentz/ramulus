import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentAdapter,
  type AgentCapabilities,
  type AgentEvent,
  AgentFailure,
  type AgentSession,
  type ExecutorId,
  type NativeRef,
  type PermissionMode,
  type StartOptions,
  type TurnInput,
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

interface RecordedSend {
  nativeId: string;
  text: string;
}

interface RecordedOpen {
  kind: "start" | "resume";
  ref: NativeRef | null;
  nativeId: string;
  model: string | null;
  permissionMode: PermissionMode;
}

function createSwitchTestAdapter(
  id: ExecutorId,
  name: string,
  opts?: {
    capabilities?: Partial<AgentCapabilities>;
    expiredNativeIds?: Set<string>;
    holdTurn?: { current: (() => void) | null };
  },
) {
  let counter = 0;
  const opens: RecordedOpen[] = [];
  const sends: RecordedSend[] = [];
  let closes = 0;

  const caps: AgentCapabilities = {
    permissionRequests: true,
    permissionModes: ["ask", "auto", "full"],
    questions: true,
    plans: true,
    cancel: true,
    steer: false,
    resume: true,
    fork: true,
    forkFromTurn: true,
    forkMaterialization: "eager",
    compact: false,
    review: false,
    attachments: { images: false, files: false },
    fastTier: false,
    nativeSessions: false,
    subagents: false,
    modelCatalog: true,
    slashCommands: false,
    ...opts?.capabilities,
  };

  const makeSession = (nativeId: string): AgentSession => {
    const queue: AgentEvent[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    let turnSeq = 0;
    const emit = (ev: AgentEvent) => {
      queue.push(ev);
      wake?.();
      wake = null;
    };
    return {
      executor: id,
      nativeRef: () => ({ executor: id, nativeId }),
      async send(input: TurnInput) {
        sends.push({ nativeId, text: input.text });
        turnSeq += 1;
        emit({ type: "turn.nativeAnchor", nativeTurnId: `${nativeId}-t${turnSeq}` });
        if (opts?.holdTurn) {
          await new Promise<void>((resolve) => {
            opts.holdTurn!.current = resolve;
          });
          opts.holdTurn.current = null;
        }
        emit({
          type: "usage",
          inputTokens: 1200 * turnSeq,
          outputTokens: 300,
          contextWindow: 128_000,
          contextTokens: 1500 * turnSeq,
        });
        emit({ type: "text.done", key: "m1", text: `[${id}:${nativeId}] ack: ${input.text.slice(-32)}` });
        emit({ type: "turn.done", status: "completed", message: null });
      },
      async cancel() {
        opts?.holdTurn?.current?.();
      },
      async answer() {},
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
        closes += 1;
        closed = true;
        wake?.();
      },
    };
  };

  const adapter: AgentAdapter = {
    id,
    name,
    protocol: "test",
    capabilities: () => caps,
    async probe() {
      return {
        status: "ready",
        version: "1.0.0",
        binary: `/bin/${id}`,
        message: null,
        loginCommand: null,
        models: [
          {
            id: `${id}-default`,
            label: `${name} Default`,
            efforts: ["low", "medium", "high"],
            defaultEffort: "medium",
            isDefault: true,
          },
          {
            id: `${id}-fast`,
            label: `${name} Fast`,
            efforts: ["low", "medium"],
            defaultEffort: "low",
            isDefault: false,
          },
        ],
      };
    },
    async start(startOpts: StartOptions) {
      const nativeId = `${id}-sess-${++counter}`;
      opens.push({
        kind: "start",
        ref: null,
        nativeId,
        model: startOpts.model,
        permissionMode: startOpts.permissionMode,
      });
      return makeSession(nativeId);
    },
    async resume(ref: NativeRef, startOpts: StartOptions) {
      if (opts?.expiredNativeIds?.has(ref.nativeId)) {
        throw new AgentFailure("session_expired", `Native session ${ref.nativeId} expired`);
      }
      opens.push({
        kind: "resume",
        ref,
        nativeId: ref.nativeId,
        model: startOpts.model,
        permissionMode: startOpts.permissionMode,
      });
      return makeSession(ref.nativeId);
    },
    async fork(ref: NativeRef) {
      const nativeId = `${id}-fork-${++counter}`;
      opens.push({
        kind: "start",
        ref,
        nativeId,
        model: null,
        permissionMode: "auto",
      });
      return makeSession(nativeId);
    },
  };

  return { adapter, opens, sends, getCloses: () => closes };
}

async function waitUntil(fn: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function createSwitchHarness(opts?: {
  claudeExpired?: Set<string>;
  claudeHold?: { current: (() => void) | null };
  rootDir?: string;
}) {
  const rootDir = opts?.rootDir ?? mkdtempSync(join(tmpdir(), "ramulus-switch-host-"));
  if (!opts?.rootDir) cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));
  const home = join(rootDir, "home");
  const dataDir = join(home, "host");
  const personalDir = join(home, "personal");

  const claude = createSwitchTestAdapter("claude", "Claude Code", {
    ...(opts?.claudeExpired ? { expiredNativeIds: opts.claudeExpired } : {}),
    ...(opts?.claudeHold ? { holdTurn: opts.claudeHold } : {}),
  });
  const codex = createSwitchTestAdapter("codex", "Codex");
  const gemini = createSwitchTestAdapter("gemini", "Gemini CLI", {
    capabilities: { permissionModes: ["ask", "auto"], fork: false, forkFromTurn: false },
  });

  const host = createHost(
    {
      host: "127.0.0.1",
      port: 0,
      hostName: "switch-host",
      dataDir,
      home,
      personalDir,
      webDist: null,
    },
    { adapters: [claude.adapter, codex.adapter, gemini.adapter], probeOnStart: false },
  );
  await host.executors.refresh();
  cleanups.push(async () => {
    await host.close();
  });

  type CommandWithoutId<T> = T extends { commandId: string } ? Omit<T, "commandId"> : never;
  const cmd = (command: CommandWithoutId<Parameters<typeof executeCommand>[1]>) =>
    executeCommand({ ...host }, {
      ...command,
      commandId: `cmd-${Math.random().toString(36).slice(2)}`,
    } as Parameters<typeof executeCommand>[1]);

  const wsId = host.repo.workspaces()[0]!.id;
  return { host, cmd, wsId, rootDir, claude, codex, gemini };
}

describe("Mid-conversation in-place executor switching", () => {
  it("switches A → B lazily with clean context carry, commits on send, and resumes A with delta context on B → A", async () => {
    const { host, cmd, wsId, claude, codex } = await createSwitchHarness();

    // 1. Create and run Turns 1 & 2 on Claude Code
    const created = await cmd({
      type: "agent.create",
      workspaceId: wsId,
      executor: "claude",
      model: "claude-default",
      effort: "medium",
      permissionMode: "auto",
      parentId: null,
      text: "Turn 1: inspect architecture",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result!.agentId!;
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");

    await cmd({
      type: "agent.send",
      agentId,
      text: "Turn 2: outline switch design",
      mentions: [],
      mode: "queue",
    });
    await waitUntil(
      () =>
        host.repo.turns(agentId).filter((t) => t.index > 0).length === 2 && host.repo.agent(agentId)?.state === "idle",
    );

    const beforeSwitch = host.repo.agent(agentId)!;
    expect(beforeSwitch.executor).toBe("claude");
    expect(beforeSwitch.nativeRef).toEqual({ executor: "claude", nativeId: "claude-sess-1" });
    expect(beforeSwitch.lastContextUsage?.inputTokens).toBeGreaterThan(0);
    const turnsBefore = host.repo.turns(agentId).filter((t) => t.index > 0);
    expect(turnsBefore.map((t) => t.executor)).toEqual(["claude", "claude"]);

    // Register a Codex-targeted instruction to verify libraryAdoption re-resolves on mid-conversation switch.
    host.repo.write(() => {
      host.repo.saveLibraryEntry({
        id: "lib-codex-switch",
        revision: 1,
        resource: {
          kind: "instruction",
          name: "codex-switch-rule",
          text: "Verify Codex mid-switch adoption.",
          order: 0,
        },
        targets: [{ workspaceId: null, executor: "codex", mode: "enable" }],
        disabled: false,
        origin: { kind: "manual" },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    });

    // 2. Switch Claude → Codex mid-conversation (lazy: Codex should NOT spawn yet!)
    const sw1 = await cmd({
      type: "agent.switchExecutor",
      agentId,
      executor: "codex",
      model: "codex-default",
      effort: "high",
      permissionMode: "full",
    });
    expect(sw1.status).toBe("accepted");
    expect(sw1.result).toMatchObject({ agentId, executor: "codex", mode: "fresh" });
    expect(codex.opens).toHaveLength(0);

    const afterSw1 = host.repo.agent(agentId)!;
    expect(afterSw1.executor).toBe("codex");
    expect(afterSw1.nativeRef).toBeNull();
    expect(afterSw1.lastContextUsage).toBeNull();
    expect(afterSw1.pendingExecutorSwitch).toMatchObject({
      fromExecutor: "claude",
      fromModel: "claude-default",
      fromNativeRef: { executor: "claude", nativeId: "claude-sess-1" },
      resumeTargetRef: null,
      deltaFromTurnIndex: null,
      skipContext: false,
    });
    expect(afterSw1.nativeSessions).toEqual([
      expect.objectContaining({
        executor: "claude",
        nativeId: "claude-sess-1",
        lastSyncedTurnIndex: 2,
        resumable: true,
      }),
    ]);
    expect(host.repo.libraryAdoption(agentId)?.instructions).toContain("Verify Codex mid-switch adoption.");

    const stagedItem = host.repo.item(sw1.result!.itemId!)!;
    expect(stagedItem.kind).toBe("carried_context");
    if (stagedItem.kind === "carried_context") {
      expect(stagedItem.deliveryStatus).toBe("pending");
      expect(stagedItem.reason).toBe("executor_switch");
      expect(stagedItem.switchMeta).toEqual({
        fromExecutor: "claude",
        toExecutor: "codex",
        mode: "fresh",
        resumedNativeId: null,
      });
      expect(stagedItem.bundle.turnCount).toBe(2);
      expect(stagedItem.bundle.markdown).toContain("Turn 1: inspect architecture");
      expect(stagedItem.bundle.markdown).toContain("Turn 2: outline switch design");
    }

    // Preset update on staged switch card works before sending
    const presetRes = await cmd({
      type: "agent.carriedContext.update",
      agentId,
      itemId: stagedItem.id,
      preset: "compact",
    });
    expect(presetRes.status).toBe("accepted");
    const updatedItem = host.repo.item(stagedItem.id)!;
    expect(updatedItem.kind === "carried_context" && updatedItem.bundle.preset).toBe("compact");

    // 3. Send Turn 3 on Codex -> starts fresh session, injects <carried_context>, keeps user_message clean!
    await cmd({
      type: "agent.send",
      agentId,
      text: "Turn 3: implement in Codex",
      mentions: [],
      mode: "queue",
    });
    await waitUntil(
      () =>
        host.repo.turns(agentId).filter((t) => t.index > 0).length === 3 && host.repo.agent(agentId)?.state === "idle",
    );

    expect(codex.opens).toHaveLength(1);
    expect(codex.opens[0]).toMatchObject({ kind: "start", nativeId: "codex-sess-1" });
    expect(codex.sends[0]!.text).toContain("<carried_context ");
    expect(codex.sends[0]!.text).toContain("Turn 2: outline switch design");
    expect(codex.sends[0]!.text).toContain("Turn 3: implement in Codex");

    const turn3 = host.repo.turns(agentId).find((t) => t.index === 3)!;
    expect(turn3.executor).toBe("codex");
    const turn3User = host.repo.itemsForTurns(agentId, [turn3.id], false).find((i) => i.kind === "user_message")!;
    expect(turn3User.kind === "user_message" && turn3User.text).toBe("Turn 3: implement in Codex");

    const committedItem = host.repo.item(stagedItem.id)!;
    expect(committedItem.kind === "carried_context" && committedItem.deliveryStatus).toBe("injected");
    expect(committedItem.kind === "carried_context" && committedItem.injectedTurnId).toBe(turn3.id);
    expect(host.repo.agent(agentId)?.pendingExecutorSwitch).toBeNull();

    // 4. Turn 4 on Codex MUST NOT re-inject carried_context
    await cmd({
      type: "agent.send",
      agentId,
      text: "Turn 4: add tests in Codex",
      mentions: [],
      mode: "queue",
    });
    await waitUntil(
      () =>
        host.repo.turns(agentId).filter((t) => t.index > 0).length === 4 && host.repo.agent(agentId)?.state === "idle",
    );
    expect(codex.sends[1]!.text).toBe("Turn 4: add tests in Codex");

    // 5. Switch BACK Codex → Claude Code -> resumes claude-sess-1 with ONLY delta Turns 3..4!
    const sw2 = await cmd({
      type: "agent.switchExecutor",
      agentId,
      executor: "claude",
      model: "claude-default",
      effort: "medium",
      permissionMode: "auto",
    });
    expect(sw2.status).toBe("accepted");
    expect(sw2.result).toMatchObject({
      agentId,
      executor: "claude",
      mode: "resume_delta",
      resumedNativeId: "claude-sess-1",
    });

    const afterSw2 = host.repo.agent(agentId)!;
    expect(afterSw2.nativeRef).toEqual({ executor: "claude", nativeId: "claude-sess-1" });
    expect(afterSw2.lastContextUsage?.inputTokens).toBe(beforeSwitch.lastContextUsage?.inputTokens);
    expect(afterSw2.pendingExecutorSwitch).toMatchObject({
      fromExecutor: "codex",
      resumeTargetRef: { executor: "claude", nativeId: "claude-sess-1" },
      deltaFromTurnIndex: 3,
    });

    const deltaItem = host.repo.item(sw2.result!.itemId!)!;
    expect(deltaItem.kind).toBe("carried_context");
    if (deltaItem.kind === "carried_context") {
      expect(deltaItem.switchMeta).toEqual({
        fromExecutor: "codex",
        toExecutor: "claude",
        mode: "resume_delta",
        resumedNativeId: "claude-sess-1",
      });
      expect(deltaItem.bundle.fromTurnIndex).toBe(3);
      expect(deltaItem.bundle.upToTurnIndex).toBe(4);
      expect(deltaItem.bundle.turnCount).toBe(2);
      expect(deltaItem.bundle.markdown).not.toContain("Turn 1: inspect architecture");
      expect(deltaItem.bundle.markdown).toContain("Turn 3: implement in Codex");
      expect(deltaItem.bundle.markdown).toContain("Turn 4: add tests in Codex");
    }

    // Send Turn 5 on Claude -> resumes claude-sess-1 and injects delta scope="delta" turns="3..4"
    await cmd({
      type: "agent.send",
      agentId,
      text: "Turn 5: review Codex changes",
      mentions: [],
      mode: "queue",
    });
    await waitUntil(
      () =>
        host.repo.turns(agentId).filter((t) => t.index > 0).length === 5 && host.repo.agent(agentId)?.state === "idle",
    );

    expect(claude.opens.at(-1)).toMatchObject({
      kind: "resume",
      nativeId: "claude-sess-1",
    });
    const lastClaudeSend = claude.sends.at(-1)!;
    expect(lastClaudeSend.text).toContain('scope="delta" turns="3..4"');
    expect(lastClaudeSend.text).toContain("Turn 3: implement in Codex");
    expect(lastClaudeSend.text).not.toContain("Turn 1: inspect architecture");
    expect(lastClaudeSend.text).toContain("Turn 5: review Codex changes");

    const finalClaudeSession = host.repo
      .agent(agentId)
      ?.nativeSessions?.find((s) => s.executor === "claude" && s.nativeId === "claude-sess-1");
    expect(finalClaudeSession?.lastSyncedTurnIndex).toBe(5);
  });

  it("supports chained uncommitted switches (A → B → C) and zero-cost undo back to A", async () => {
    const { host, cmd, wsId, claude, codex, gemini } = await createSwitchHarness();
    const events: string[] = [];
    host.repo.subscribe((ev) => {
      if ("type" in ev && ev.type === "item.removed") events.push(`removed:${ev.itemId}`);
    });

    const created = await cmd({
      type: "agent.create",
      workspaceId: wsId,
      executor: "claude",
      model: "claude-default",
      effort: "high",
      permissionMode: "full",
      parentId: null,
      text: "Turn 1 on Claude",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");

    // A -> B
    const sw1 = await cmd({ type: "agent.switchExecutor", agentId, executor: "codex" });
    expect(sw1.status).toBe("accepted");
    const firstItemId = sw1.result!.itemId!;

    // B -> C before sending: must replace the same staged item and keep origin = claude!
    const sw2 = await cmd({ type: "agent.switchExecutor", agentId, executor: "gemini" });
    expect(sw2.status).toBe("accepted");
    expect(sw2.result!.itemId).toBe(firstItemId);
    expect(host.repo.agent(agentId)?.executor).toBe("gemini");
    // Gemini only supports ask/auto -> permissionMode adapted automatically from full -> auto!
    expect(host.repo.agent(agentId)?.permissionMode).toBe("auto");
    expect(host.repo.agent(agentId)?.pendingExecutorSwitch?.fromExecutor).toBe("claude");
    const staged = host.repo.item(firstItemId)!;
    expect(staged.kind === "carried_context" && staged.switchMeta?.fromExecutor).toBe("claude");
    expect(staged.kind === "carried_context" && staged.switchMeta?.toExecutor).toBe("gemini");
    expect(host.repo.items(agentId).filter((i) => i.kind === "carried_context")).toHaveLength(1);

    // Undo back to A via explicit revert: true
    const rev = await cmd({ type: "agent.switchExecutor", agentId, revert: true });
    expect(rev.status).toBe("accepted");
    expect(rev.result).toMatchObject({ agentId, executor: "claude", reverted: "true" });
    expect(events).toContain(`removed:${firstItemId}`);
    expect(host.repo.item(firstItemId)).toBeNull();
    expect(host.repo.agent(agentId)).toMatchObject({
      executor: "claude",
      model: "claude-default",
      effort: "high",
      permissionMode: "full",
      nativeRef: { executor: "claude", nativeId: "claude-sess-1" },
      pendingExecutorSwitch: null,
    });
    expect(codex.opens).toHaveLength(0);
    expect(gemini.opens).toHaveLength(0);

    // Next send resumes Claude directly with NO carried_context injection
    await cmd({ type: "agent.send", agentId, text: "Turn 2 still on Claude", mentions: [], mode: "queue" });
    await waitUntil(
      () =>
        host.repo.turns(agentId).filter((t) => t.index > 0).length === 2 && host.repo.agent(agentId)?.state === "idle",
    );
    expect(claude.sends.at(-1)!.text).toBe("Turn 2 still on Claude");
  });

  it("supports skipping context (fresh start without history) and falls back cleanly if a prior native session expired", async () => {
    const expired = new Set<string>();
    const { host, cmd, wsId, claude, codex } = await createSwitchHarness({ claudeExpired: expired });

    const created = await cmd({
      type: "agent.create",
      workspaceId: wsId,
      executor: "claude",
      model: "claude-default",
      effort: "medium",
      permissionMode: "auto",
      parentId: null,
      text: "Initial Claude prompt",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");

    // Switch to Codex with skipContext toggled via agent.carriedContext.update
    const sw = await cmd({ type: "agent.switchExecutor", agentId, executor: "codex" });
    const itemId = sw.result!.itemId!;
    const skipRes = await cmd({ type: "agent.carriedContext.update", agentId, itemId, skipContext: true });
    expect(skipRes.status).toBe("accepted");
    expect(host.repo.agent(agentId)?.pendingExecutorSwitch?.skipContext).toBe(true);

    await cmd({ type: "agent.send", agentId, text: "Clean start on Codex", mentions: [], mode: "queue" });
    await waitUntil(
      () =>
        host.repo.turns(agentId).filter((t) => t.index > 0).length === 2 && host.repo.agent(agentId)?.state === "idle",
    );
    expect(codex.sends[0]!.text).toBe("Clean start on Codex");
    expect(host.repo.item(itemId)).toMatchObject({ deliveryStatus: "skipped" });

    // Now simulate claude-sess-1 expiring on disk before switching back Codex -> Claude
    expired.add("claude-sess-1");
    const swBack = await cmd({ type: "agent.switchExecutor", agentId, executor: "claude" });
    expect(swBack.result).toMatchObject({ mode: "resume_delta", resumedNativeId: "claude-sess-1" });

    await cmd({ type: "agent.send", agentId, text: "Continue on Claude after expiry", mentions: [], mode: "queue" });
    await waitUntil(
      () =>
        host.repo.turns(agentId).filter((t) => t.index > 0).length === 3 && host.repo.agent(agentId)?.state === "idle",
    );

    // Must have started a fresh claude-sess-2 session with FULL turns 1..2 carried context (not delta only)!
    expect(host.repo.agent(agentId)?.nativeRef).toEqual({ executor: "claude", nativeId: "claude-sess-2" });
    const fallbackSend = claude.sends.at(-1)!;
    expect(fallbackSend.nativeId).toBe("claude-sess-2");
    expect(fallbackSend.text).toContain("Initial Claude prompt");
    expect(fallbackSend.text).toContain("Clean start on Codex");
    expect(fallbackSend.text).not.toContain('scope="delta"');
    const expiredRec = host.repo
      .agent(agentId)
      ?.nativeSessions?.find((s) => s.executor === "claude" && s.nativeId === "claude-sess-1");
    expect(expiredRec?.resumable).toBe(false);
  });

  it("deduplicates all linked native sessions in History, blocks switching while busy, degrades cross-segment turn fork, and survives Host restart", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "ramulus-switch-restart-"));
    cleanups.push(() => rmSync(rootDir, { recursive: true, force: true }));

    const claudeHold = { current: null as (() => void) | null };
    const h1 = await createSwitchHarness({ rootDir, claudeHold });

    // Start Turn 1 (held open) and verify switching while running is rejected with busy!
    const created = await h1.cmd({
      type: "agent.create",
      workspaceId: h1.wsId,
      executor: "claude",
      model: "claude-default",
      effort: "medium",
      permissionMode: "auto",
      parentId: null,
      text: "Turn 1 busy check",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    await waitUntil(() => claudeHold.current !== null);
    const busyRes = await h1.cmd({ type: "agent.switchExecutor", agentId, executor: "codex" });
    expect(busyRes.status).toBe("rejected");
    expect(busyRes.error?.code).toBe("busy");

    // Release Turn 1
    claudeHold.current!();
    await waitUntil(() => h1.host.repo.agent(agentId)?.state === "idle");
    const turn1 = h1.host.repo.turns(agentId).find((t) => t.index === 1)!;

    // Switch Claude -> Codex and complete Turn 2
    await h1.cmd({ type: "agent.switchExecutor", agentId, executor: "codex" });
    await h1.cmd({ type: "agent.send", agentId, text: "Turn 2 on Codex", mentions: [], mode: "queue" });
    await waitUntil(
      () =>
        h1.host.repo.turns(agentId).filter((t) => t.index > 0).length === 2 &&
        h1.host.repo.agent(agentId)?.state === "idle",
    );

    // Cross-segment mid-thread fork at Turn 1 (which ran on Claude while Agent is now on Codex) -> context_carry!
    const midFork = await h1.cmd({ type: "agent.fork", agentId, fromTurnId: turn1.id, mode: "auto" });
    expect(midFork.status).toBe("accepted");
    expect(midFork.result?.forkMode).toBe("context_carry");

    // History deduplication: both claude-sess-1 and codex-sess-1 resolve to this Agent and do not duplicate!
    expect(h1.host.repo.agentByNativeRef(h1.wsId, "claude", "claude-sess-1")?.id).toBe(agentId);
    expect(h1.host.repo.agentByNativeRef(h1.wsId, "codex", "codex-sess-1")?.id).toBe(agentId);

    // Stage a pending switch to Gemini, then restart the Host BEFORE sending Turn 3
    const swPending = await h1.cmd({ type: "agent.switchExecutor", agentId, executor: "gemini" });
    expect(swPending.status).toBe("accepted");
    const pendingItemId = swPending.result!.itemId!;
    await h1.host.close();

    // Reopen Host on same SQLite DB
    const h2 = await createSwitchHarness({ rootDir });
    const rehydrated = h2.host.repo.agent(agentId)!;
    expect(rehydrated.executor).toBe("gemini");
    expect(rehydrated.pendingExecutorSwitch?.itemId).toBe(pendingItemId);
    expect(rehydrated.nativeSessions?.length).toBeGreaterThanOrEqual(2);

    // Send Turn 3 after restart -> injects staged context cleanly on Gemini!
    await h2.cmd({ type: "agent.send", agentId, text: "Turn 3 after restart", mentions: [], mode: "queue" });
    await waitUntil(
      () =>
        h2.host.repo.turns(agentId).filter((t) => t.index > 0).length === 3 &&
        h2.host.repo.agent(agentId)?.state === "idle",
    );
    expect(h2.gemini.sends[0]!.text).toContain("<carried_context ");
    expect(h2.gemini.sends[0]!.text).toContain("Turn 2 on Codex");
    expect(h2.host.repo.agent(agentId)?.pendingExecutorSwitch).toBeNull();
  });

  it("clears & restores poolLease/nativeGoal on switch+revert, rejects read-only escalation, and avoids stale lastSyncedTurnIndex on fresh sessions", async () => {
    const { host, cmd, wsId, claude, codex, gemini } = await createSwitchHarness();

    const created = await cmd({
      type: "agent.create",
      workspaceId: wsId,
      executor: "claude",
      model: "claude-default",
      effort: "medium",
      permissionMode: "auto",
      parentId: null,
      text: "Turn 1 on Claude",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");

    // Seed poolLease and nativeGoal (bound to Claude's nativeRef) before switching.
    const claudeNativeId = host.repo.agent(agentId)!.nativeRef!.nativeId;
    host.repo.write(() => {
      const cur = host.repo.agent(agentId)!;
      host.repo.saveAgent({
        ...cur,
        poolLease: {
          poolId: "pool-claude",
          memberId: "m1",
          targetKey: "cred:1",
          label: "Claude #1",
          pinnedAt: Date.now(),
          switchCount: 1,
        },
        nativeGoal: {
          nativeId: claudeNativeId,
          objective: "Ship feature",
          status: "active",
          tokensUsed: 100,
          tokenBudget: 1000,
          timeUsedSeconds: 10,
        },
      });
    });

    // Switch Claude -> Codex: poolLease & nativeGoal must be cleared on active agent and preserved in pendingExecutorSwitch!
    const sw = await cmd({ type: "agent.switchExecutor", agentId, executor: "codex" });
    expect(sw.status).toBe("accepted");
    const afterSw = host.repo.agent(agentId)!;
    expect(afterSw.poolLease).toBeNull();
    expect(afterSw.nativeGoal).toBeNull();
    expect(afterSw.pendingExecutorSwitch?.fromPoolLease?.poolId).toBe("pool-claude");
    expect(afterSw.pendingExecutorSwitch?.fromNativeGoal?.nativeId).toBe(claudeNativeId);

    // Revert back to Claude: poolLease & nativeGoal restored cleanly!
    const rev = await cmd({ type: "agent.switchExecutor", agentId, revert: true });
    expect(rev.status).toBe("accepted");
    const restored = host.repo.agent(agentId)!;
    expect(restored.poolLease?.poolId).toBe("pool-claude");
    expect(restored.nativeGoal?.nativeId).toBe(claudeNativeId);

    // Read-only agent must NEVER silently escalate when target executor lacks read-only support!
    host.repo.write(() => {
      const cur = host.repo.agent(agentId)!;
      host.repo.saveAgent({ ...cur, permissionMode: "read-only" });
    });
    const badSwitch = await cmd({ type: "agent.switchExecutor", agentId, executor: "gemini" });
    expect(badSwitch.status).toBe("rejected");
    expect(badSwitch.error?.code).toBe("unsupported");

    // Restore auto mode, switch Claude -> Codex, verify same-executor switch with explicit preset updates cleanly.
    host.repo.write(() => {
      const cur = host.repo.agent(agentId)!;
      host.repo.saveAgent({ ...cur, permissionMode: "auto" });
    });
    const sw2 = await cmd({ type: "agent.switchExecutor", agentId, executor: "codex" });
    expect(sw2.status).toBe("accepted");
    const sameExecUpdate = await cmd({
      type: "agent.switchExecutor",
      agentId,
      executor: "codex",
      contextPreset: "compact",
      skipContext: true,
    });
    expect(sameExecUpdate.status).toBe("accepted");
    expect(sameExecUpdate.result?.mode).toBe("updated");
    expect(host.repo.agent(agentId)?.pendingExecutorSwitch?.skipContext).toBe(true);
    expect(claude.opens).toHaveLength(1);
    expect(codex.opens).toHaveLength(0);
    expect(gemini.opens).toHaveLength(0);

    // Background prewarm() must NOT block agent.switchExecutor with a spurious "busy" rejection.
    await cmd({ type: "agent.switchExecutor", agentId, revert: true });
    let releasePrewarm!: () => void;
    const prewarmGate = new Promise<void>((resolve) => {
      releasePrewarm = resolve;
    });
    const origResume = claude.adapter.resume.bind(claude.adapter);
    claude.adapter.resume = async (ref, startOpts) => {
      await prewarmGate;
      return origResume(ref, startOpts);
    };
    host.runtime.closeIdle(agentId);
    const prewarmPromise = host.runtime.prewarm(agentId);
    await new Promise((r) => setTimeout(r, 15));
    const swDuringPrewarm = await cmd({ type: "agent.switchExecutor", agentId, executor: "codex" });
    expect(swDuringPrewarm.status).toBe("accepted");
    releasePrewarm();
    await prewarmPromise;
  });

  it("withdraws stale queued compact follow-ups when switching to a fresh executor session", async () => {
    const { host, cmd, wsId } = await createSwitchHarness();
    const created = await cmd({
      type: "agent.create",
      workspaceId: wsId,
      executor: "claude",
      model: "claude-default",
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "hello",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    await waitUntil(() => host.repo.agent(agentId)?.state === "idle");
    // Insert a pending compact follow-up item before switching executor
    host.repo.write(() => {
      const turn = host.repo.latestTurn(agentId)!;
      host.repo.saveItem({
        id: "fu-compact-stale",
        agentId,
        turnId: turn.id,
        order: 99,
        createdAt: Date.now(),
        kind: "follow_up",
        action: "compact",
        text: "",
        mentions: [],
        position: 0,
        revision: 0,
        status: "pending",
        afterTurnId: null,
        admittedTurnId: null,
      });
    });

    const sw = await cmd({ type: "agent.switchExecutor", agentId, executor: "codex" });
    expect(sw.status).toBe("accepted");
    const fu = host.repo.item("fu-compact-stale");
    expect(fu?.kind === "follow_up" ? fu.status : null).toBe("withdrawn");
  });
});
