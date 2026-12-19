// @vitest-environment node
// Tests for the fake HostClient over SYNTHETIC fixture data (illustrative only, not product facts).
import { createHostStore } from "@ramulus/client";
import {
  type BrowserCursorEvent,
  CarriedContextBundle,
  type CompanionStreamPhase,
  type CompanionTraceStreamEvent,
  type GitCloneProgressEvent,
  type HistoryIndexStreamEvent,
  type HostEvent,
  type ItemKind,
  type McpOAuthStreamEvent,
  type SlashCommandsStreamEvent,
  Snapshot,
  type SoftwareStreamEvent,
  type StreamDelta,
  type StreamDeltaBatch,
  type WorkspaceChangesStreamEvent,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient, type FixtureClient } from "./fixture-client.ts";
import { FIXTURE_SHOWCASE_AGENT } from "./fixture-data.ts";

const ALL_KINDS: ItemKind[] = [
  "user_message",
  "agent_message",
  "reasoning",
  "tool_call",
  "plan",
  "permission_request",
  "question",
  "error",
  "note",
  "delegation",
  "agent_report",
  "cross_question",
  "worktree_op",
];

let clients: FixtureClient[] = [];
const make = (o: Parameters<typeof createFixtureClient>[0] = {}) => {
  const c = createFixtureClient({ latencyMs: 0, script: false, streamIntervalMs: 5, ...o });
  clients.push(c);
  return c;
};
afterEach(() => {
  for (const c of clients) c.dispose();
  clients = [];
});

describe("fixture client", () => {
  it("returns a snapshot that satisfies the core schema", async () => {
    const client = make();
    const snap = Snapshot.parse(await client.snapshot());
    expect(snap.host.id).toBe("local");
    expect(snap.executors.map((e) => e.id)).toEqual([
      "codex",
      "claude",
      "agy",
      "pi",
      "opencode",
      "gemini",
      "copilot",
      "kiro",
      "kimi",
      "codebuddy",
      "hermes",
      "goose",
      "kilo",
      "factory-droid",
      "minimax-code",
    ]);
    expect(snap.executors.find((e) => e.id === "kilo")?.capabilities.readOnlyEnforcement).toBe("tools");
    expect(snap.vaultCredentials?.length).toBeGreaterThanOrEqual(2);
    expect(snap.agentProfiles?.length).toBeGreaterThanOrEqual(1);
    expect(Array.isArray(snap.executorBindings)).toBe(true);
    expect(snap.workspaces.some((w) => w.hostId !== snap.host.id && w.unavailable)).toBe(true);
    expect(snap.agents.some((a) => a.parentId && snap.agents.find((p) => p.id === a.parentId)?.parentId)).toBe(true);

    const vaultStatus = await client.vault?.status();
    expect(vaultStatus?.securityLevel).toBe("os_keychain");
    expect(vaultStatus?.localServices.some((s) => s.kind === "magpie")).toBe(true);
    const software = await client.agentSoftware?.list();
    expect(software?.some((s) => s.executor === "codex" && s.updateAvailable)).toBe(true);

    const doctor = await client.getSystemDoctor();
    expect(doctor.runtimes.map((r) => r.id)).toEqual(["bun", "uv", "rg", "git", "ffmpeg"]);
    expect(doctor.runtimes.find((r) => r.id === "ffmpeg")?.status).toBe("missing");

    const installed = await client.installManagedRuntime({ runtimeId: "ffmpeg", mirror: "cn" });
    expect(installed.ok).toBe(true);
    expect(installed.runtime.status).toBe("ready");
    expect(installed.runtime.source).toBe("managed");
    const afterDoctor = await client.getSystemDoctor();
    expect(afterDoctor.runtimes.find((r) => r.id === "ffmpeg")?.status).toBe("ready");
  });

  it("gives the showcase Agent every item kind and a running streaming turn", async () => {
    const conv = await make().conversation(FIXTURE_SHOWCASE_AGENT);
    expect(new Set(conv.items.map((i) => i.kind))).toEqual(new Set(ALL_KINDS));
    const running = conv.turns.find((t) => t.status === "running");
    expect(running).toBeDefined();
    const live = conv.items.filter((i) => i.turnId === running?.id);
    expect(live.some((i) => i.kind === "agent_message" && i.streaming)).toBe(true);
    expect(live.some((i) => i.kind === "permission_request" && i.status === "pending")).toBe(true);
    expect(live.some((i) => i.kind === "question" && i.status === "pending")).toBe(true);
  });

  it("keeps newly created conversations distinct across fixture reloads", async () => {
    const create = (text: string) =>
      make().command("agent.create", {
        workspaceId: "w-main",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text,
        mentions: [],
      });
    const first = await create("First draft");
    const next = await create("New draft after reload");
    expect(first.status).toBe("accepted");
    expect(next.status).toBe("accepted");
    expect(next.result?.agentId).not.toBe(first.result?.agentId);
  });

  it("rejects agent.create for an executor that is not ready", async () => {
    const r = await make().command("agent.create", {
      workspaceId: "w-main",
      executor: "opencode",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "你好",
      mentions: [],
    });
    expect(r.status).toBe("rejected");
    expect(r.error?.message).toBe("未找到 opencode 命令");
  });

  it("creates an Agent, emits events and streams a reply", async () => {
    const client = make();
    const abort = new AbortController();
    const seen: (
      | HostEvent
      | StreamDelta
      | StreamDeltaBatch
      | CompanionStreamPhase
      | CompanionTraceStreamEvent
      | SoftwareStreamEvent
      | BrowserCursorEvent
      | SlashCommandsStreamEvent
      | WorkspaceChangesStreamEvent
      | HistoryIndexStreamEvent
      | McpOAuthStreamEvent
      | GitCloneProgressEvent
      | { type: "worktree.discovery.updated"; projectIds: string[]; repoKey?: string | null | undefined; at: number }
    )[] = [];
    const reader = (async () => {
      for await (const e of client.observe(0, abort.signal)) seen.push(e);
    })();
    const r = await client.command("agent.create", {
      workspaceId: "w-main",
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "整理一下 README",
      mentions: [],
    });
    expect(r.status).toBe("accepted");
    const agentId = r.result?.agentId;
    expect(agentId).toBeTruthy();
    await vi.waitFor(
      () => {
        const done = seen.some(
          (e) => e.type === "turn.upserted" && e.turn.agentId === agentId && e.turn.status === "completed",
        );
        expect(done).toBe(true);
      },
      { timeout: 4000 },
    );
    expect(seen.some((e) => e.type === "item.delta" && e.agentId === agentId)).toBe(true);
    abort.abort();
    await reader;
  });

  it("feeds a HostStore to live and loads a conversation", async () => {
    const store = createHostStore(make(), { reconnectDelayMs: 10 });
    store.start();
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
    expect(store.getState().agents.length).toBeGreaterThan(10);
    await store.loadConversation(FIXTURE_SHOWCASE_AGENT);
    expect(store.getState().conversations[FIXTURE_SHOWCASE_AGENT]?.status).toBe("ready");
    store.stop();
  });

  it("auto-stops a running Agent on archive, allows archiving a failed Agent, and answers a pending request", async () => {
    const client = make();
    const ok = await client.command("agent.answer", {
      agentId: FIXTURE_SHOWCASE_AGENT,
      requestId: "req-wiki-gitlog",
      answer: { kind: "permission", optionId: "approved" },
    });
    expect(ok.status).toBe("accepted");
    const again = await client.command("agent.answer", {
      agentId: FIXTURE_SHOWCASE_AGENT,
      requestId: "req-wiki-gitlog",
      answer: { kind: "permission", optionId: "approved" },
    });
    expect(again.error?.code).toBe("request_closed");

    // Archiving a running Agent automatically stops its active turn and archives it
    const archRunning = await client.command("agent.archive", { agentId: FIXTURE_SHOWCASE_AGENT, archived: true });
    expect(archRunning.status).toBe("accepted");
    const afterRunningArch = (await client.snapshot()).agents.find((a) => a.id === FIXTURE_SHOWCASE_AGENT);
    expect(afterRunningArch).toMatchObject({ archived: true, state: "interrupted", attention: null, unread: false });

    const archFailed = await client.command("agent.archive", { agentId: "a-test", archived: true });
    expect(archFailed.status).toBe("accepted");
    const afterArch = (await client.snapshot()).agents.find((a) => a.id === "a-test");
    expect(afterArch).toMatchObject({ archived: true, state: "failed", attention: null, unread: false });
    const restoreFailed = await client.command("agent.archive", { agentId: "a-test", archived: false });
    expect(restoreFailed.status).toBe("accepted");
    expect((await client.snapshot()).agents.find((a) => a.id === "a-test")?.archived).toBe(false);
  });

  it("returns the same receipt for a repeated commandId", async () => {
    const client = make();
    const a = await client.command("project.create", { name: "试验" }, "c-repeat-0001");
    const b = await client.command("project.create", { name: "试验" }, "c-repeat-0001");
    expect(b).toEqual(a);
    expect((await client.snapshot()).projects.filter((p) => p.name === "试验")).toHaveLength(1);
  });

  it("lists and reads files with large and binary notices", async () => {
    const client = make();
    const root = await client.listFiles("w-main", "");
    expect(root[0]?.kind).toBe("dir");
    expect((await client.listFiles("w-main", "docs")).map((e) => e.name)).toEqual(["assets", "en"]);
    expect((await client.readFile("w-main", "README.md")).text).toContain("#");
    expect((await client.readFile("w-main", "logs/host-trace.log")).text).toBeNull();
    await expect(client.readFile("w-main", "nope.md")).rejects.toMatchObject({ status: 404 });
  });

  it("echoes terminal input and ends on close", async () => {
    const client = make();
    const t = await client.createTerminal("w-main", { cols: 80, rows: 24 });
    const abort = new AbortController();
    const out: string[] = [];
    let exit = false;
    const reader = (async () => {
      for await (const m of client.streamTerminal(t.id, abort.signal)) {
        if (m.type === "data") out.push(m.data);
        else exit = true;
      }
    })();
    await client.terminalInput(t.id, "pwd\r");
    await client.closeTerminal(t.id);
    await reader;
    expect(out.join("")).toContain("~/dev/ramulus");
    expect(exit).toBe(true);
  });

  it("streams scripted deltas at matching offsets", async () => {
    const client = make({ script: true });
    const abort = new AbortController();
    const deltas: StreamDelta[] = [];
    const reader = (async () => {
      for await (const e of client.observe(0, abort.signal)) if (e.type === "item.delta") deltas.push(e);
    })();
    await vi.waitFor(() => expect(deltas.length).toBeGreaterThan(3));
    abort.abort();
    await reader;
    const [first, second] = deltas.filter((d) => d.itemId === deltas[0]?.itemId);
    expect(second?.offset).toBe((first?.offset ?? 0) + (first?.delta.length ?? 0));
  });

  it("reads structured context bundles honoring upToTurnId and preset budgets", async () => {
    const client = make();
    const full = CarriedContextBundle.parse(await client.readAgentContextBundle?.("a-wiki", { preset: "full" }));
    const compact = CarriedContextBundle.parse(await client.readAgentContextBundle?.("a-wiki", { preset: "compact" }));
    const upToT1 = CarriedContextBundle.parse(
      await client.readAgentContextBundle?.("a-wiki", { upToTurnId: "a-wiki-t1", preset: "standard" }),
    );

    expect(full.sourceAgentId).toBe("a-wiki");
    expect(full.turnCount).toBe(3);
    expect(compact.preset).toBe("compact");
    expect(compact.markdown.length).toBeLessThan(full.markdown.length);
    expect(upToT1.upToTurnId).toBe("a-wiki-t1");
    expect(upToT1.upToTurnIndex).toBe(1);
    expect(upToT1.turnCount).toBe(1);
  });

  it("supports eager native fork, deferred Claude fork materialization, and context-carried fork fallback", async () => {
    const client = make();

    // 1. Eager native fork on idle Codex agent (a-fork) sliced at turn 1
    const srcForkConv = await client.conversation("a-fork");
    const firstTurnId = srcForkConv.turns.find((t) => t.index === 1)?.id;
    expect(firstTurnId).toBeTruthy();
    const eagerRes = await client.command("agent.fork", {
      agentId: "a-fork",
      fromTurnId: firstTurnId,
      title: "Codex 原生分支",
    });
    expect(eagerRes.status).toBe("accepted");
    expect(eagerRes.result?.forkMode).toBe("native");
    expect(eagerRes.result?.strategy).toBe("native_turn");
    const eagerId = eagerRes.result?.agentId ?? "";
    expect(eagerId).toBeTruthy();
    const eagerConv = await client.conversation(eagerId);
    expect(eagerConv.turns).toHaveLength(1);
    expect(eagerConv.items.some((i) => i.kind === "fork_marker" && i.sourceTurnIndex === 1)).toBe(true);

    // 2. Deferred native fork on idle Claude agent (a-ch3) -> materializes on first send
    const claudeRes = await client.command("agent.fork", { agentId: "a-ch3" });
    expect(claudeRes.status).toBe("accepted");
    expect(claudeRes.result?.forkMode).toBe("native");
    expect(claudeRes.result?.strategy).toBe("native_deferred");
    const claudeId = claudeRes.result?.agentId ?? "";
    expect(claudeId).toBeTruthy();
    const snapBefore = await client.snapshot();
    const claudeFork = snapBefore.agents.find((a) => a.id === claudeId);
    expect(claudeFork?.nativeRef).toBeNull();
    expect(claudeFork?.pendingNativeFork?.sourceNativeRef.nativeId).toBe("native-a-ch3");
    const claudeConvBefore = await client.conversation(claudeId);
    expect(claudeConvBefore.items.some((i) => i.kind === "fork_marker" && i.deferred === true)).toBe(true);

    const sendRes = await client.command("agent.send", {
      agentId: claudeId,
      text: "按新的思路重写开头",
      mentions: [],
      mode: "queue",
    });
    expect(sendRes.status).toBe("accepted");
    const snapAfter = await client.snapshot();
    const claudeAfter = snapAfter.agents.find((a) => a.id === claudeId);
    expect(claudeAfter?.pendingNativeFork).toBeNull();
    expect(claudeAfter?.nativeRef?.nativeId).toBe(`native-${claudeId}`);

    // 3. Running source (a-wiki) gracefully falls back to context_carry with honest reason
    const carryRes = await client.command("agent.fork", { agentId: "a-wiki", contextPreset: "compact" });
    expect(carryRes.status).toBe("accepted");
    expect(carryRes.result?.forkMode).toBe("context_carry");
    expect(carryRes.result?.fallbackReason).toBe("running_source");
    const carryId = carryRes.result?.agentId ?? "";
    expect(carryId).toBeTruthy();
    const carryConv = await client.conversation(carryId);
    const carryItem = carryConv.items.find((i) => i.kind === "carried_context");
    expect(carryItem?.kind).toBe("carried_context");
    if (carryItem?.kind === "carried_context") {
      expect(carryItem.deliveryStatus).toBe("pending");
      expect(carryItem.reason).toBe("running_source");
      expect(carryItem.bundle.preset).toBe("compact");
    }
  });

  it("updates pending carried_context, locks after first send, and honors pre-send executor switch & handoff create", async () => {
    const client = make();
    const before = await client.conversation("a-fork-carry");
    const item = before.items.find((i) => i.kind === "carried_context");
    expect(item?.kind).toBe("carried_context");
    const itemId = item?.id ?? "";
    expect(itemId).toBeTruthy();

    // Pre-send preset & markdown update succeeds
    const presetRes = await client.command("agent.carriedContext.update", {
      agentId: "a-fork-carry",
      itemId,
      preset: "compact",
    });
    expect(presetRes.status).toBe("accepted");

    const editRes = await client.command("agent.carriedContext.update", {
      agentId: "a-fork-carry",
      itemId,
      markdown: "# 自定义快照\n\n仅保留关键约束。",
    });
    expect(editRes.status).toBe("accepted");

    // Pre-send executor switch on unstarted context_carry fork succeeds
    const switchRes = await client.command("agent.configure", {
      agentId: "a-fork-carry",
      executor: "claude",
      model: "claude-sonnet-4-5",
      effort: "medium",
      permissionMode: "ask",
    });
    expect(switchRes.status).toBe("accepted");
    const switched = (await client.snapshot()).agents.find((a) => a.id === "a-fork-carry");
    expect(switched?.executor).toBe("claude");

    // First send marks carried_context as injected and locks executor
    const sendRes = await client.command("agent.send", {
      agentId: "a-fork-carry",
      text: "请基于上下文给出两套卡片布局方案",
      mentions: [],
      mode: "queue",
    });
    expect(sendRes.status).toBe("accepted");

    const after = await client.conversation("a-fork-carry");
    expect(sendRes.result).toMatchObject({ agentId: "a-fork-carry", turnId: after.turns.at(-1)?.id });
    const injectedItem = after.items.find((i) => i.id === itemId);
    expect(injectedItem?.kind === "carried_context" && injectedItem.deliveryStatus).toBe("injected");

    const lockedEdit = await client.command("agent.carriedContext.update", {
      agentId: "a-fork-carry",
      itemId,
      markdown: "尝试篡改已注入快照",
    });
    expect(lockedEdit.status).toBe("rejected");
    expect(lockedEdit.error?.code).toBe("already_injected");

    const lockedSwitch = await client.command("agent.configure", {
      agentId: "a-fork-carry",
      executor: "codex",
      model: "gpt-5-codex",
      effort: "medium",
      permissionMode: "ask",
    });
    expect(lockedSwitch.status).toBe("rejected");
    expect(lockedSwitch.error?.code).toBe("executor_locked");

    // agent.create with carriedContext attaches turn-0 handoff item without duplicating into user_message.text
    const handoffRes = await client.command("agent.create", {
      workspaceId: "w-main",
      executor: "claude",
      model: "claude-sonnet-4-5",
      effort: "medium",
      permissionMode: "ask",
      parentId: null,
      text: "接手并评审 Wiki 结构",
      mentions: [],
      carriedContext: {
        sourceAgentId: "a-wiki",
        upToTurnId: "a-wiki-t2",
        preset: "standard",
      },
    });
    expect(handoffRes.status).toBe("accepted");
    const handoffId = handoffRes.result?.agentId ?? "";
    expect(handoffId).toBeTruthy();
    const handoffConv = await client.conversation(handoffId);
    const handoffCard = handoffConv.items.find((i) => i.kind === "carried_context");
    const handoffUser = handoffConv.items.find((i) => i.kind === "user_message");
    expect(handoffCard?.kind === "carried_context" && handoffCard.reason).toBe("handoff");
    expect(handoffCard?.kind === "carried_context" && handoffCard.deliveryStatus).toBe("injected");
    expect(handoffUser?.kind === "user_message" && handoffUser.text).toBe("接手并评审 Wiki 结构");

    // /fork slash command is always available even for executors without native fork
    const cmds = await client.slashCommands?.("w-main", { executor: "gemini" });
    expect(cmds?.commands.some((c) => c.id === "host:fork")).toBe(true);
  });

  it("supports Companion v2.0 snapshot fields, companion creation, default transfer, direct default deletion with succession, and 0-Companion empty state", async () => {
    const client = make();
    const snap = Snapshot.parse(await client.snapshot());
    expect(snap.companionDefaults?.hostId).toBe("local");
    expect(snap.companions?.length).toBeGreaterThanOrEqual(1);
    expect(snap.primaryCompanionId).toBe(snap.companions?.[0]?.companionId);

    const created = await client.command("companion.create", { name: "Moss", slug: "moss", pinned: true });
    expect(created.status).toBe("accepted");
    const newCompanionId = created.result?.companionId ?? "";
    expect(newCompanionId).toBeTruthy();

    const primaryCompanionId = snap.primaryCompanionId ?? "";
    expect(primaryCompanionId).toBeTruthy();

    // Directly deleting the Default Companion succeeds and auto-promotes the pinned active Companion
    const deletedDefault = await client.command("companion.delete", {
      companionId: primaryCompanionId,
      deleteFiles: false,
    });
    expect(deletedDefault.status).toBe("accepted");
    expect(deletedDefault.result?.nextPrimaryCompanionId).toBe(newCompanionId);
    const afterDelete = Snapshot.parse(await client.snapshot());
    expect(afterDelete.primaryCompanionId).toBe(newCompanionId);

    // Delete all remaining Companions down to 0 Companions -> primaryCompanionId becomes null
    for (const p of afterDelete.companions ?? []) {
      const del = await client.command("companion.delete", { companionId: p.companionId, deleteFiles: false });
      expect(del.status).toBe("accepted");
    }
    const emptySnap = Snapshot.parse(await client.snapshot());
    expect(emptySnap.companions).toEqual([]);
    expect(emptySnap.primaryCompanionId).toBeNull();

    // Creating a new Companion from 0 Companions auto-assigns it as Default Companion
    const reborn = await client.command("companion.create", { name: "Mochi", slug: "mochi" });
    expect(reborn.status).toBe("accepted");
    const rebornSnap = Snapshot.parse(await client.snapshot());
    expect(rebornSnap.primaryCompanionId).toBe(reborn.result?.companionId);
    expect(rebornSnap.companions?.[0]?.isPrimary).toBe(true);
  });

  it("provides full Companion v2.0 interactive fixtures across stream, inspector, triggers, memory, market, and schedules", async () => {
    const client = make();
    const snap = Snapshot.parse(await client.snapshot());
    expect(snap.companions?.length).toBeGreaterThanOrEqual(3);
    expect(snap.schedules?.some((s) => s.target.kind === "companion_trigger")).toBe(true);
    expect(snap.runs?.some((r) => r.workspaceId === null && Boolean(r.companionId))).toBe(true);

    const companionId = snap.primaryCompanionId ?? "";
    expect(companionId).toBeTruthy();
    const page = await client.companion?.messages(companionId);
    expect(page?.messages.length).toBeGreaterThanOrEqual(5);
    expect(page?.messages.some((m) => m.intent === "progress")).toBe(true);
    expect(page?.messages.some((m) => m.intent === "question" && m.choices.length >= 2)).toBe(true);

    const answerRes = await client.command("companion.choice.answer", {
      companionId,
      messageId: "pm-ram-5",
      choiceId: "grant_write",
    });
    expect(answerRes.status).toBe("accepted");

    const artBlob = await client.companion?.artifact(companionId, "art-ram-summary-svg", { variant: "thumb" });
    expect(artBlob?.type).toContain("svg");

    const caps = await client.companion?.capabilities(companionId);
    expect(caps?.instructionBudget.status).toBe("warn_80");
    expect(new Set(caps?.discoveredSkills.map((s) => s.level))).toEqual(
      new Set(["configured", "prepared", "native_discovered", "recently_used", "pending_or_conflict"]),
    );

    const targets = await client.companion?.delegationTargets();
    expect(targets?.some((t) => t.transportMode === "peer_direct" && t.hostId === "mac-studio")).toBe(true);
    expect(targets?.some((t) => t.transportMode === "client_relay" && t.hostId === "ci-linux")).toBe(true);

    // Secret scanner blocks secret memory writes; clean writes, organize, and rollback succeed
    const blockedMem = await client.command("companion.memory.write", {
      companionId,
      tier: "warm",
      topic: "secrets",
      mode: "replace",
      content: "my token is sk-proj-1234567890abcdefghij1234567890",
    });
    expect(blockedMem.status).toBe("rejected");
    expect(blockedMem.error?.code).toBe("secret_rejected");

    const cleanMem = await client.command("companion.memory.write", {
      companionId,
      tier: "warm",
      topic: "release-notes",
      title: "Release Notes",
      mode: "replace",
      content: "- Keep release notes concise.",
    });
    expect(cleanMem.status).toBe("accepted");

    const organizeRes = await client.command("companion.memory.organize", {
      companionId,
      mode: "sweep",
      force: false,
    });
    expect(organizeRes.status).toBe("accepted");
    const runs = await client.companion?.memoryRuns(companionId);
    expect(runs?.length).toBeGreaterThan(0);
    const runId = runs?.[0]?.runId ?? "mrun-ram-1";
    const rollbackRes = await client.command("companion.memory.rollback", {
      companionId,
      runId,
    });
    expect(rollbackRes.status).toBe("accepted");
  });
});
