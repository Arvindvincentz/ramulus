import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import type {
  Command,
  CommandInput,
  CommandType,
  Conversation,
  ExecutorModelsCatalog,
  Item,
  Snapshot,
  Turn,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost, type HostInstance } from "./host.ts";
import { createApp } from "./server.ts";
import { type ControlledAdapter, createControlledAdapter } from "./testing/controlled-adapter.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

function setup(dir = mkdtempSync(join(tmpdir(), "ramulus-compact-")), adapter = createControlledAdapter()) {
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
    runtime: { flushMs: 5, stopTimeoutMs: 50 },
  });
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => host.close(),
  );
  let n = 0;
  const cmd = <T extends CommandType>(type: T, input: CommandInput<T>, commandId = `cmp-${++n}-cmd`) =>
    executeCommand(host, { ...input, type, commandId } as unknown as Command);
  return { dir, host, adapter, cmd };
}

async function createIdleAgent(
  h: {
    host: HostInstance;
    adapter: ControlledAdapter;
    cmd: ReturnType<typeof setup>["cmd"];
  },
  workspaceId: string,
  sendIndex: number,
) {
  const created = await h.cmd("agent.create", {
    workspaceId,
    executor: "fake",
    model: null,
    effort: null,
    permissionMode: "ask",
    parentId: null,
    text: "seed",
    mentions: [],
  });
  expect(created.status).toBe("accepted");
  const agentId = created.result?.agentId ?? "";
  expect(agentId).toBeTruthy();
  const s = await h.adapter.waitForSend(sendIndex);
  s.emit({ type: "turn.done", status: "completed", message: null });
  await new Promise((r) => setTimeout(r, 25));
  return agentId;
}

async function seedWorkspaceAndAgent(h: {
  host: HostInstance;
  adapter: ControlledAdapter;
  dir: string;
  cmd: ReturnType<typeof setup>["cmd"];
}) {
  await h.host.executors.refresh();
  const project = await h.cmd("project.create", { name: "CompactDemo" });
  const repoPath = join(h.dir, "repo");
  mkdirSync(repoPath, { recursive: true });
  writeFileSync(join(repoPath, "app.ts"), "export const v = 1;\n");
  const ws = await h.cmd("workspace.add", {
    projectId: project.result?.projectId ?? "",
    path: repoPath,
    name: null,
  });
  const workspaceId = ws.result?.workspaceId ?? "";
  const agentId = await createIdleAgent(h, workspaceId, 1);
  return { projectId: project.result?.projectId ?? "", workspaceId, agentId };
}

function makeBigLines(count: number, modifiedIndex: number): { oldText: string; newText: string } {
  const base = Array.from({ length: count }, (_, i) => `export const row_${i} = "${"x".repeat(60)}";`);
  const next = [...base];
  next[modifiedIndex] = `export const row_${modifiedIndex} = "UPDATED";`;
  return { oldText: `${base.join("\n")}\n`, newText: `${next.join("\n")}\n` };
}

function saveTurnAndItem(host: HostInstance, turn: Turn, item: Item) {
  host.repo.write(() => {
    host.repo.saveTurn(turn);
    host.repo.saveItem(item);
  });
}

describe("Compact conversation projection, incremental delta sync, on-demand hydration, SSE & gzip", () => {
  it("compacts legacy full-file diffs on read, strips settled tool_call bodies on ?compact=1, and hydrates via /items/:itemId", async () => {
    const h = setup();
    const { agentId } = await seedWorkspaceAndAgent(h);
    const app = createApp(h.host);
    const headers = { authorization: `Bearer ${h.host.token}` };

    const { oldText, newText } = makeBigLines(4_000, 2_000);
    expect(oldText.length + newText.length).toBeGreaterThan(500_000);

    const turn: Turn = {
      id: "t-big-1",
      agentId,
      index: 2,
      status: "completed",
      startedAt: 1_000,
      endedAt: 2_000,
      message: null,
    };
    const editItem: Item = {
      id: "i-edit-1",
      agentId,
      turnId: turn.id,
      order: 1,
      createdAt: 1_100,
      completedAt: 1_500,
      kind: "tool_call",
      callId: "call-edit-1",
      toolKind: "edit",
      title: "Edit app.ts",
      status: "completed",
      input: { path: "app.ts", old_string: "a".repeat(2_000), new_string: "b".repeat(2_000) },
      output: "L".repeat(4_000),
      exitCode: 0,
      locations: [{ path: "app.ts", line: 2_001 }],
      diffs: [{ path: "app.ts", changeKind: "edit", oldText, newText }],
    };
    saveTurnAndItem(h.host, turn, editItem);

    // 1. Compact conversation read strips heavy diff/output/input while preserving exact +N/-M counts.
    const compactRes = await app.request(`/api/agents/${agentId}/conversation?compact=1`, { headers });
    expect(compactRes.status).toBe(200);
    const compactText = await compactRes.text();
    expect(compactText.length).toBeLessThan(4_000);
    const compactBody = JSON.parse(compactText) as Conversation;
    const compactItem = compactBody.items.find((it) => it.id === editItem.id)!;
    expect(compactItem).toBeTruthy();
    expect(compactItem.kind).toBe("tool_call");
    if (compactItem.kind === "tool_call") {
      expect(compactItem.detailOmitted).toBe(true);
      expect(compactItem.diffs).toHaveLength(1);
      expect(compactItem.diffs[0]).toMatchObject({
        path: "app.ts",
        changeKind: "edit",
        oldText: null,
        newText: "",
        addedLines: 1,
        removedLines: 1,
      });
      expect(compactItem.diffs[0]?.patch).toBeUndefined();
      expect(compactItem.output.length).toBeLessThanOrEqual(520);
      expect(compactItem.input).toEqual({ path: "app.ts" });
    }

    // 2. Non-compact read still compacts legacy full-file diffs into unified patches (no 500 KB oldText/newText).
    const fullRes = await app.request(`/api/agents/${agentId}/conversation`, { headers });
    expect(fullRes.status).toBe(200);
    const fullText = await fullRes.text();
    expect(fullText.length).toBeLessThan(20_000);
    const fullBody = JSON.parse(fullText) as Conversation;
    const fullConvItem = fullBody.items.find((it) => it.id === editItem.id)!;
    expect(fullConvItem).toBeTruthy();
    if (fullConvItem.kind === "tool_call") {
      expect(fullConvItem.detailOmitted).toBeUndefined();
      expect(fullConvItem.diffs[0]?.patch).toContain('+export const row_2000 = "UPDATED";');
      expect(fullConvItem.diffs[0]?.addedLines).toBe(1);
      expect(fullConvItem.diffs[0]?.removedLines).toBe(1);
    }

    // 3. Single-item hydration endpoint returns the full compacted patch + full output/input.
    const itemRes = await app.request(`/api/agents/${agentId}/items/${editItem.id}`, { headers });
    expect(itemRes.status).toBe(200);
    const hydrated = (await itemRes.json()) as Item;
    expect(hydrated.kind).toBe("tool_call");
    if (hydrated.kind === "tool_call") {
      expect(hydrated.detailOmitted).toBeUndefined();
      expect(hydrated.output).toBe("L".repeat(4_000));
      expect(hydrated.diffs[0]?.patch).toContain('+export const row_2000 = "UPDATED";');
    }

    // 4. Missing item returns 404.
    const missingRes = await app.request(`/api/agents/${agentId}/items/does-not-exist`, { headers });
    expect(missingRes.status).toBe(404);
  });

  it("supports true ?sinceSeq=&incremental=1 delta sync including item removals and unchanged fast path", async () => {
    const h = setup();
    const { agentId } = await seedWorkspaceAndAgent(h);
    const app = createApp(h.host);
    const headers = { authorization: `Bearer ${h.host.token}` };

    const t1: Turn = { id: "t1", agentId, index: 2, status: "completed", startedAt: 100, endedAt: 200, message: null };
    const i1: Item = {
      id: "i1",
      agentId,
      turnId: "t1",
      order: 1,
      createdAt: 110,
      kind: "user_message",
      text: "hello",
      mentions: [],
    };
    const i2: Item = {
      id: "i2",
      agentId,
      turnId: "t1",
      order: 2,
      createdAt: 120,
      kind: "agent_message",
      text: "world",
      streaming: false,
    };
    saveTurnAndItem(h.host, t1, i1);
    h.host.repo.write(() => h.host.repo.saveItem(i2));

    const firstRes = await app.request(`/api/agents/${agentId}/conversation?compact=1`, { headers });
    const first = (await firstRes.json()) as Conversation;
    expect(first.turns.some((t) => t.id === "t1")).toBe(true);
    expect(first.items.some((it) => it.id === "i2")).toBe(true);
    const seq1 = first.seq!;

    // Unchanged fast path when seq hasn't moved for this agent.
    const unchangedRes = await app.request(
      `/api/agents/${agentId}/conversation?compact=1&sinceSeq=${seq1}&incremental=1`,
      { headers },
    );
    const unchanged = (await unchangedRes.json()) as Conversation;
    expect(unchanged.unchanged).toBe(true);
    expect(unchanged.turns).toEqual([]);
    expect(unchanged.items).toEqual([]);

    // Append turn 3 + item 3 and remove item 2.
    const t2: Turn = { id: "t2", agentId, index: 3, status: "completed", startedAt: 300, endedAt: 400, message: null };
    const i3: Item = {
      id: "i3",
      agentId,
      turnId: "t2",
      order: 1,
      createdAt: 310,
      kind: "agent_message",
      text: "follow-up reply",
      streaming: false,
    };
    saveTurnAndItem(h.host, t2, i3);
    expect(h.host.repo.write(() => h.host.repo.deleteItem(agentId, "i2"))).toBe(true);

    const deltaRes = await app.request(`/api/agents/${agentId}/conversation?compact=1&sinceSeq=${seq1}&incremental=1`, {
      headers,
    });
    const delta = (await deltaRes.json()) as Conversation;
    expect(delta.incremental).toBe(true);
    expect(delta.unchanged).toBeUndefined();
    expect(delta.turns.map((t) => t.id)).toEqual(["t2"]);
    expect(delta.items.map((it) => it.id)).toEqual(["i3"]);
    expect(delta.removedItemIds).toEqual(["i2"]);
    expect(delta.seq).toBeGreaterThan(seq1);
  });

  it("supports ?sinceSeq=&incremental=1 on GET /api/companions/:companionId/messages", async () => {
    const h = setup();
    const app = createApp(h.host);
    const headers = { authorization: `Bearer ${h.host.token}` };

    const createdCompanion = await h.cmd("companion.create", { name: "Mochi", isPrimary: true });
    const companionId = createdCompanion.result?.companionId ?? "";
    expect(companionId).toBeTruthy();

    const hostId = h.host.snapshot().host.id;
    h.host.repo.write(() =>
      h.host.repo.saveCompanionMessage({
        messageId: "pm-1",
        companionId,
        hostId,
        seq: 1,
        turnId: null,
        matterId: null,
        role: "user",
        intent: null,
        text: "hi companion",
        sourceKind: "chat",
        sourceLabel: null,
        urgency: "normal",
        choices: [],
        refs: [],
        artifacts: [],
        execSummary: null,
        clientCommandId: null,
        createdAt: 1000,
      }),
    );

    const page1Res = await app.request(`/api/companions/${companionId}/messages`, { headers });
    expect(page1Res.status).toBe(200);
    const page1 = (await page1Res.json()) as { messages: { messageId: string }[]; seq?: number };
    expect(page1.messages.some((m) => m.messageId === "pm-1")).toBe(true);
    expect(typeof page1.seq).toBe("number");

    const unchangedRes = await app.request(
      `/api/companions/${companionId}/messages?sinceSeq=${page1.seq}&incremental=1`,
      {
        headers,
      },
    );
    const unchanged = (await unchangedRes.json()) as { unchanged?: boolean; messages: unknown[] };
    expect(unchanged.unchanged).toBe(true);
    expect(unchanged.messages).toEqual([]);

    h.host.repo.write(() =>
      h.host.repo.saveCompanionMessage({
        messageId: "pm-2",
        companionId,
        hostId,
        seq: 2,
        turnId: null,
        matterId: null,
        role: "companion",
        intent: null,
        text: "hello human",
        sourceKind: "chat",
        sourceLabel: null,
        urgency: "normal",
        choices: [],
        refs: [],
        artifacts: [],
        execSummary: null,
        clientCommandId: null,
        createdAt: 2000,
      }),
    );

    const deltaRes = await app.request(`/api/companions/${companionId}/messages?sinceSeq=${page1.seq}&incremental=1`, {
      headers,
    });
    const delta = (await deltaRes.json()) as {
      incremental?: boolean;
      messages: { messageId: string }[];
      seq?: number;
    };
    expect(delta.incremental).toBe(true);
    expect(delta.messages.map((m) => m.messageId)).toEqual(["pm-2"]);
    expect(delta.seq!).toBeGreaterThan(page1.seq!);
  });

  it("enables gzip over reverse-proxy / Tailscale Serve forwarding headers and tunnels", async () => {
    const h = setup();
    const { agentId } = await seedWorkspaceAndAgent(h);
    const app = createApp(h.host);
    const headers = {
      authorization: `Bearer ${h.host.token}`,
      "accept-encoding": "gzip",
    };

    const t1: Turn = { id: "t-gz", agentId, index: 2, status: "completed", startedAt: 1, endedAt: 2, message: null };
    const i1: Item = {
      id: "i-gz",
      agentId,
      turnId: "t-gz",
      order: 1,
      createdAt: 1,
      kind: "agent_message",
      text: "compressible prose ".repeat(200),
      streaming: false,
    };
    saveTurnAndItem(h.host, t1, i1);

    const loopbackEnv = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

    // Direct loopback without forwarding headers skips gzip.
    const directRes = await app.request(`/api/agents/${agentId}/conversation`, { headers }, loopbackEnv);
    expect(directRes.headers.get("content-encoding")).toBeNull();

    // Reverse proxy / Tailscale Serve forwarding headers trigger gzip even on a loopback socket.
    const proxiedRes = await app.request(
      `/api/agents/${agentId}/conversation`,
      {
        headers: { ...headers, "x-forwarded-proto": "https" },
      },
      loopbackEnv,
    );
    expect(proxiedRes.headers.get("content-encoding")).toBe("gzip");
    const unzipped = JSON.parse(
      gunzipSync(Buffer.from(await proxiedRes.arrayBuffer())).toString("utf8"),
    ) as Conversation;
    expect(unzipped.items.some((it) => it.id === "i-gz")).toBe(true);

    // RFC 7239 Forwarded and Cloudflare Tunnel CF-Visitor headers also trigger gzip on loopback sockets.
    const forwardedRes = await app.request(
      `/api/agents/${agentId}/conversation`,
      { headers: { ...headers, forwarded: "for=100.64.0.10;proto=https" } },
      loopbackEnv,
    );
    expect(forwardedRes.headers.get("content-encoding")).toBe("gzip");

    const cfRes = await app.request(
      `/api/agents/${agentId}/conversation`,
      { headers: { ...headers, "cf-visitor": '{"scheme":"https"}' } },
      loopbackEnv,
    );
    expect(cfRes.headers.get("content-encoding")).toBe("gzip");
  });

  it("suppresses unfocused durable item events and compacts focused tool_call frames on non-local SSE, and enforces 410 replay cap", async () => {
    const h = setup();
    const { workspaceId, agentId: focusedId } = await seedWorkspaceAndAgent(h);
    const unfocusedId = await createIdleAgent(h, workspaceId, 2);

    const app = createApp(h.host);
    const headers = { authorization: `Bearer ${h.host.token}` };
    const startSeq = h.host.repo.lastSeq();

    // Seed one event on unfocused agent and one large settled tool_call on focused agent.
    saveTurnAndItem(
      h.host,
      { id: "t-unfoc", agentId: unfocusedId, index: 2, status: "completed", startedAt: 10, endedAt: 20, message: null },
      {
        id: "i-unfoc",
        agentId: unfocusedId,
        turnId: "t-unfoc",
        order: 1,
        createdAt: 15,
        kind: "agent_message",
        text: "huge unfocused",
        streaming: false,
      },
    );
    saveTurnAndItem(
      h.host,
      { id: "t-foc", agentId: focusedId, index: 2, status: "completed", startedAt: 30, endedAt: 40, message: null },
      {
        id: "i-foc",
        agentId: focusedId,
        turnId: "t-foc",
        order: 1,
        createdAt: 35,
        completedAt: 40,
        kind: "tool_call",
        callId: "call-foc-1",
        toolKind: "execute",
        title: "Run tests",
        status: "completed",
        input: { command: "pnpm test", extra: "z".repeat(2_000) },
        output: "O".repeat(4_000),
        exitCode: 0,
        locations: [],
        diffs: [],
      },
    );

    const ac = new AbortController();
    const sseRes = await app.request(
      `/api/events?since=${startSeq}&profile=lan&focus=${encodeURIComponent(focusedId)}&streamId=test-s1`,
      { headers, signal: ac.signal },
    );
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && !collected.includes("i-foc")) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    ac.abort();
    await reader.cancel().catch(() => {});

    // Unfocused durable item was suppressed; focused settled tool_call was compacted.
    expect(collected).not.toContain("i-unfoc");
    expect(collected).toContain("i-foc");
    expect(collected).toContain('"detailOmitted":true');
    expect(collected).not.toContain("O".repeat(2_000));

    // Non-local SSE replay cap (>400 events -> 410 cursor_expired).
    const capStartSeq = h.host.repo.lastSeq();
    h.host.repo.write(() => {
      for (let i = 0; i < 405; i++) {
        h.host.repo.saveItem({
          id: `i-spam-${i}`,
          agentId: unfocusedId,
          turnId: "t-unfoc",
          order: 10 + i,
          createdAt: 100 + i,
          kind: "agent_message",
          text: "x",
          streaming: false,
        });
      }
    });
    const expiredRes = await app.request(`/api/events?since=${capStartSeq}&profile=lan`, { headers });
    expect(expiredRes.status).toBe(410);
  });

  it("serves compact /api/snapshot with decoupled structural ETag 304 + X-Ramulus-Seq, lazy /api/executors/models, and cached Brotli static assets", async () => {
    const adapter = createControlledAdapter();
    const extraModels = Array.from({ length: 24 }, (_, idx) => ({
      id: `model-${idx}`,
      label: `Model ${idx}`,
      efforts: ["low", "high"],
      defaultEffort: "low",
      isDefault: idx === 0,
    }));
    adapter.probe = async () => ({
      status: "ready" as const,
      version: "1.0.0",
      binary: "/usr/local/bin/claude",
      message: null,
      loginCommand: null,
      models: extraModels,
    });
    const h = setup(undefined, adapter);
    const { workspaceId, agentId } = await seedWorkspaceAndAgent(h);
    // Seed 4 archived agents with heavy nativeSessions so archivedLimit=2 caps returned archived agents
    // while keeping archivedAgentTotal=4 and compacting archived agent records.
    h.host.repo.write(() => {
      for (let i = 0; i < 4; i++) {
        h.host.repo.saveAgent({
          id: `a-arch-${i}`,
          workspaceId,
          title: `Archived ${i}`,
          executor: adapter.id,
          model: "model-1",
          effort: null,
          permissionMode: "ask",
          parentId: null,
          forkOf: null,
          state: "idle",
          attention: null,
          unread: false,
          archived: true,
          archivedAt: 1000 + i,
          pinned: false,
          nativeRef: { executor: adapter.id, nativeId: `n-${i}` },
          nativeSessions: [{ executor: adapter.id, nativeId: `n-${i}`, lastSyncedTurnIndex: 5, updatedAt: 1000 + i }],
          createdAt: 100 + i,
          updatedAt: 1000 + i,
        });
      }
    });
    const dist = join(h.dir, "web-dist");
    mkdirSync(join(dist, "assets"), { recursive: true });
    const jsPayload = Buffer.from(`export const payload = "${"ramulus-brotli-check-".repeat(400)}";\n`, "utf8");
    writeFileSync(join(dist, "index.html"), "<main>Ramulus</main>");
    writeFileSync(join(dist, "assets", "main-abc123.js"), jsPayload);
    h.host.config.webDist = dist;

    const app = createApp(h.host);
    const headers = { authorization: `Bearer ${h.host.token}` };

    // 1. Compact snapshot projects executors down to default + active models and honors archivedLimit.
    const snapRes = await app.request("/api/snapshot?compact=1&archivedLimit=2", { headers });
    expect(snapRes.status).toBe(200);
    const etag1 = snapRes.headers.get("etag");
    const seq1 = Number(snapRes.headers.get("x-ramulus-seq"));
    expect(etag1).toBeTruthy();
    expect(Number.isSafeInteger(seq1) && seq1 > 0).toBe(true);
    const snap1 = (await snapRes.json()) as Snapshot;
    expect(snap1.seq).toBe(seq1);
    const execInfo = snap1.executors.find((e) => e.id === adapter.id);
    expect(execInfo?.readiness.modelsOmitted).toBe(true);
    expect(execInfo?.readiness.modelCount).toBe(24);
    expect(execInfo?.readiness.models.length).toBeLessThanOrEqual(2);
    const archivedSnapAgents = snap1.agents.filter((a) => a.archived);
    expect(archivedSnapAgents).toHaveLength(2);
    expect(archivedSnapAgents.every((a) => a.nativeSessions === undefined)).toBe(true);
    expect(snap1.archivedAgentTotal).toBe(4);

    // 2. Appending chat turn/items advances seq while keeping structural ETag unchanged -> 304 + updated X-Ramulus-Seq!
    saveTurnAndItem(
      h.host,
      { id: "t-etag", agentId, index: 2, status: "completed", startedAt: 50, endedAt: 60, message: null },
      {
        id: "i-etag",
        agentId,
        turnId: "t-etag",
        order: 1,
        createdAt: 55,
        kind: "agent_message",
        text: "chat message without structural tree change",
        streaming: false,
      },
    );
    const seqAfterChat = h.host.repo.lastSeq();
    expect(seqAfterChat).toBeGreaterThan(seq1);
    const notModRes = await app.request("/api/snapshot?compact=1&archivedLimit=2", {
      headers: { ...headers, "if-none-match": etag1! },
    });
    expect(notModRes.status).toBe(304);
    expect(notModRes.headers.get("etag")).toBe(etag1);
    expect(Number(notModRes.headers.get("x-ramulus-seq"))).toBe(seqAfterChat);

    // 3. Structural mutation (renaming an agent) invalidates the ETag -> 200 with new ETag.
    await h.cmd("agent.rename", { agentId, title: "Renamed Agent" });
    const changedRes = await app.request("/api/snapshot?compact=1&archivedLimit=2", {
      headers: { ...headers, "if-none-match": etag1! },
    });
    expect(changedRes.status).toBe(200);
    expect(changedRes.headers.get("etag")).not.toBe(etag1);

    // 4. Lazy GET /api/executors/models returns full 24 models and honors If-None-Match 304 + Brotli.
    const loopbackEnv = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
    const modelsRes = await app.request(
      "/api/executors/models",
      { headers: { ...headers, "accept-encoding": "br, gzip", "x-forwarded-proto": "https" } },
      loopbackEnv,
    );
    expect(modelsRes.status).toBe(200);
    expect(modelsRes.headers.get("content-encoding")).toBe("br");
    const modelsEtag = modelsRes.headers.get("etag");
    expect(modelsEtag).toBeTruthy();
    const modelsBody = JSON.parse(
      brotliDecompressSync(Buffer.from(await modelsRes.arrayBuffer())).toString("utf8"),
    ) as ExecutorModelsCatalog;
    expect(modelsBody.executors[adapter.id]).toHaveLength(24);

    const scopedPath = `/api/executors/models?executor=${encodeURIComponent(adapter.id)}`;
    const single = await app.request(scopedPath, { headers });
    expect(Object.keys(((await single.json()) as ExecutorModelsCatalog).executors)).toEqual([adapter.id]);
    const conditional = await app.request(scopedPath, {
      headers: { ...headers, "if-none-match": single.headers.get("etag")! },
    });
    expect(conditional.status).toBe(304);
    const unknown = await app.request("/api/executors/models?executor=unknown", { headers });
    expect(unknown.status).toBe(404);
    const models304 = await app.request("/api/executors/models", {
      headers: { ...headers, "if-none-match": modelsEtag! },
    });
    expect(models304.status).toBe(304);

    // Refreshing in the background must invalidate an unchanged-count catalog.
    extraModels[2] = { ...extraModels[2]!, label: "Renamed" };
    const refreshed = await app.request(`/api/executors/${adapter.id}/refresh`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(refreshed.status).toBe(200);
    expect(await refreshed.json()).toMatchObject({ seq: h.host.repo.lastSeq(), executor: { id: adapter.id } });
    const changedSingle = await app.request(scopedPath, {
      headers: { ...headers, "if-none-match": single.headers.get("etag")! },
    });
    expect(changedSingle.status).toBe(200);
    const replaced = await app.request("/api/executors/models", {
      headers: { ...headers, "if-none-match": modelsEtag! },
    });
    expect(replaced.status).toBe(200);
    const latestCatalog = (await replaced.json()) as ExecutorModelsCatalog;
    expect(latestCatalog.executors[adapter.id]?.[2]?.label).toBe("Renamed");
    expect(latestCatalog.revisions?.[adapter.id]).not.toBe(modelsBody.revisions?.[adapter.id]);

    // 5. Static /assets/* prefers Brotli (`br`) with cached exact Content-Length.
    const staticBr = await app.request("/assets/main-abc123.js", {
      headers: { "accept-encoding": "gzip, deflate, br" },
    });
    expect(staticBr.status).toBe(200);
    expect(staticBr.headers.get("content-encoding")).toBe("br");
    const brBuf = Buffer.from(await staticBr.arrayBuffer());
    expect(staticBr.headers.get("content-length")).toBe(String(brBuf.byteLength));
    expect(brBuf.byteLength).toBeLessThan(jsPayload.byteLength / 4);
    expect(brotliDecompressSync(brBuf).equals(jsPayload)).toBe(true);
  });

  it("compresses dynamic API reads with Brotli, serves ETag 304 on stable conversation reads, and defers heavy snapshot slices", async () => {
    const h = setup();
    const { agentId } = await seedWorkspaceAndAgent(h);
    const app = createApp(h.host);
    const headers = { authorization: `Bearer ${h.host.token}` };
    const loopbackEnv = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

    saveTurnAndItem(
      h.host,
      { id: "t-br-1", agentId, index: 2, status: "completed", startedAt: 10, endedAt: 20, message: null },
      {
        id: "i-br-1",
        agentId,
        turnId: "t-br-1",
        order: 1,
        createdAt: 15,
        kind: "agent_message",
        text: "brotli compressible dynamic conversation payload ".repeat(150),
        streaming: false,
      },
    );

    // 1. Dynamic conversation read prefers Brotli over forwarded proxy headers and returns ETag + X-Ramulus-Seq.
    const convBrRes = await app.request(
      `/api/agents/${agentId}/conversation?compact=1&limit=15`,
      { headers: { ...headers, "accept-encoding": "gzip, deflate, br", "x-forwarded-proto": "https" } },
      loopbackEnv,
    );
    expect(convBrRes.status).toBe(200);
    expect(convBrRes.headers.get("content-encoding")).toBe("br");
    const convEtag = convBrRes.headers.get("etag");
    expect(convEtag).toBeTruthy();
    const convBody = JSON.parse(
      brotliDecompressSync(Buffer.from(await convBrRes.arrayBuffer())).toString("utf8"),
    ) as Conversation;
    expect(convBody.items.some((it) => it.id === "i-br-1")).toBe(true);

    // 2. Re-reading unchanged conversation with If-None-Match returns 304 + X-Ramulus-Seq.
    const conv304 = await app.request(`/api/agents/${agentId}/conversation?compact=1&limit=15`, {
      headers: { ...headers, "if-none-match": convEtag! },
    });
    expect(conv304.status).toBe(304);
    expect(Number(conv304.headers.get("x-ramulus-seq"))).toBeGreaterThanOrEqual(convBody.seq ?? 0);

    // 3. ?compact=1&deferHeavy=1 marks deferredSlices=true and omits heavy secondary slices; /api/snapshot/deferred hydrates + 304s.
    const defSnapRes = await app.request("/api/snapshot?compact=1&deferHeavy=1&archivedLimit=10", { headers });
    expect(defSnapRes.status).toBe(200);
    const defSnap = (await defSnapRes.json()) as Snapshot;
    expect(defSnap.deferredSlices).toBe(true);
    expect(defSnap.library).toEqual([]);
    expect(defSnap.runs).toEqual([]);
    expect(defSnap.reports).toEqual([]);
    expect(defSnap.specChanges).toEqual([]);

    const agentScan = vi.spyOn(h.host.repo, "snapshotAgents");
    const deferredRes = await app.request(
      "/api/snapshot/deferred",
      { headers: { ...headers, "accept-encoding": "br, gzip", "x-forwarded-proto": "https" } },
      loopbackEnv,
    );
    expect(deferredRes.status).toBe(200);
    expect(agentScan).not.toHaveBeenCalled();
    expect(deferredRes.headers.get("x-ramulus-seq")).toBe(String(h.host.repo.lastSeq()));
    const deferredEtag = deferredRes.headers.get("etag");
    expect(deferredEtag).toBeTruthy();

    const deferred304 = await app.request("/api/snapshot/deferred", {
      headers: { ...headers, "if-none-match": deferredEtag! },
    });
    expect(deferred304.status).toBe(304);
    expect(deferred304.headers.get("x-ramulus-seq")).toBe(deferredRes.headers.get("x-ramulus-seq"));
  });

  it("embeds compact pendingPreviews on /api/snapshot and serves weak ETag 304 on continuity, notifications, companion, and history reads", async () => {
    const h = setup();
    const { agentId } = await seedWorkspaceAndAgent(h);
    const app = createApp(h.host);
    const headers = { authorization: `Bearer ${h.host.token}` };

    // 1. Pending permission_request appears directly in /api/snapshot.pendingPreviews (0 extra HTTP reads for Mobile Hub).
    saveTurnAndItem(
      h.host,
      { id: "t-p4-1", agentId, index: 2, status: "running", startedAt: 10, endedAt: null, message: null },
      {
        id: "i-p4-perm",
        agentId,
        turnId: "t-p4-1",
        order: 1,
        createdAt: 12,
        kind: "permission_request",
        requestId: "req-p4-1",
        toolCallId: null,
        title: "Run production deploy",
        detail: "pnpm deploy --prod",
        options: [
          { id: "allow_once", label: "Allow once", kind: "allow_once" },
          { id: "reject_once", label: "Reject", kind: "reject_once" },
        ],
        status: "pending",
        decision: null,
        decidedAt: null,
      },
    );

    const snap1Res = await app.request("/api/snapshot?compact=1&deferHeavy=1", { headers });
    expect(snap1Res.status).toBe(200);
    const snap1 = (await snap1Res.json()) as Snapshot;
    expect(snap1.pendingPreviews?.[agentId]).toMatchObject({
      kind: "permission_request",
      requestId: "req-p4-1",
      title: "Run production deploy",
    });

    // Resolving the item clears pendingPreviews automatically.
    h.host.repo.write(() =>
      h.host.repo.saveItem({
        id: "i-p4-perm",
        agentId,
        turnId: "t-p4-1",
        order: 1,
        createdAt: 12,
        kind: "permission_request",
        requestId: "req-p4-1",
        toolCallId: null,
        title: "Run production deploy",
        detail: "pnpm deploy --prod",
        options: [
          { id: "allow_once", label: "Allow once", kind: "allow_once" },
          { id: "reject_once", label: "Reject", kind: "reject_once" },
        ],
        status: "answered",
        decision: "Allow once",
        decidedAt: 20,
      }),
    );
    const snap2 = (await (await app.request("/api/snapshot?compact=1&deferHeavy=1", { headers })).json()) as Snapshot;
    expect(snap2.pendingPreviews?.[agentId]).toBeUndefined();

    // 2. Weak ETag + 304 on high-frequency Continuity, Notifications, and History reads.
    for (const route of [
      "/api/continuity/recent-tabs",
      "/api/notifications",
      "/api/history/sessions",
      "/api/history/status",
    ]) {
      const first = await app.request(route, { headers });
      expect(first.status).toBe(200);
      const etag = first.headers.get("etag");
      expect(etag).toBeTruthy();
      const second = await app.request(route, { headers: { ...headers, "if-none-match": etag! } });
      expect(second.status).toBe(304);
    }

    // 3. Companion messages ETag stays stable (304 + updated x-ramulus-seq) even after unrelated Agent traffic bumps global seq!
    const createdCompanion = await h.cmd("companion.create", { name: "Nori", isPrimary: true });
    const companionId = createdCompanion.result?.companionId ?? "";
    expect(companionId).toBeTruthy();

    const companionMsg1 = await app.request(`/api/companions/${companionId}/messages?limit=30`, { headers });
    expect(companionMsg1.status).toBe(200);
    const companionEtag = companionMsg1.headers.get("etag");
    expect(companionEtag).toBeTruthy();
    const seqBefore = Number(companionMsg1.headers.get("x-ramulus-seq"));

    // Bump global Host seq via an unrelated Agent item write.
    h.host.repo.write(() =>
      h.host.repo.saveItem({
        id: "i-p4-unrelated",
        agentId,
        turnId: "t-p4-1",
        order: 2,
        createdAt: 30,
        kind: "agent_message",
        text: "unrelated agent output",
        streaming: false,
      }),
    );

    const companionMsg304 = await app.request(`/api/companions/${companionId}/messages?limit=30`, {
      headers: { ...headers, "if-none-match": companionEtag! },
    });
    expect(companionMsg304.status).toBe(304);
    expect(Number(companionMsg304.headers.get("x-ramulus-seq"))).toBeGreaterThanOrEqual(seqBefore);

    const matters1 = await app.request(`/api/companions/${companionId}/matters`, { headers });
    expect(matters1.status).toBe(200);
    const mattersEtag = matters1.headers.get("etag");
    expect(mattersEtag).toBeTruthy();
    const matters304 = await app.request(`/api/companions/${companionId}/matters`, {
      headers: { ...headers, "if-none-match": mattersEtag! },
    });
    expect(matters304.status).toBe(304);
  });
});
