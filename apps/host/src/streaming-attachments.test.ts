import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AttachmentRef,
  type Command,
  type CommandInput,
  type CommandType,
  type Conversation,
  defaultPermissionPrefs,
  type ToolOutputChunk,
} from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter, fullCaps } from "./testing/controlled-adapter.ts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function setup(now = Date.now) {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-stream-att-"));
  const adapter = createControlledAdapter("codex", { ...fullCaps, imageInput: true, fileAttachment: true });
  const config: HostConfig = {
    home: dir,
    dataDir: join(dir, "host"),
    personalDir: join(dir, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "TestHost",
  };
  const host = createHost(config, {
    adapters: [adapter],
    probeOnStart: false,
    runtime: { flushMs: 5, deltaCoalesceMs: 5, stopTimeoutMs: 50, now },
  });
  cleanup.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => host.close(),
  );
  await host.executors.refresh();
  let seq = 0;
  const cmd = <T extends CommandType>(type: T, input: CommandInput<T>) =>
    executeCommand(host, { ...input, type, commandId: `c-${++seq}` } as unknown as Command);
  const project = await cmd("project.create", { name: "Demo" });
  const repoA = join(dir, "repo-a");
  const repoB = join(dir, "repo-b");
  mkdirSync(repoA);
  mkdirSync(repoB);
  const wsA = (await cmd("workspace.add", { projectId: project.result!.projectId!, path: repoA, name: "A" })).result!
    .workspaceId!;
  const wsB = (await cmd("workspace.add", { projectId: project.result!.projectId!, path: repoB, name: "B" })).result!
    .workspaceId!;
  const app = createApp(host);
  const authHeaders = { authorization: `Bearer ${host.token}` };
  return { dir, host, adapter, cmd, wsA, wsB, app, authHeaders };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("Host streaming, pagination, tool spill & attachments", () => {
  it("supports attachment upload, hash dedupe, ETag 304, SVG sandbox CSP, binding, delivery & orphan GC", async () => {
    let clock = 1_000_000;
    const { host, adapter, cmd, wsA, wsB, app, authHeaders } = await setup(() => clock);

    // Upload image via JSON
    const uploadRes = await app.request(`/api/workspaces/${wsA}/attachments`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "image",
        name: "screen.png",
        mime: "image/png",
        dataBase64: PNG_1X1.toString("base64"),
        width: 1,
        height: 1,
        lqip: "data:image/png;base64,abc",
      }),
    });
    expect(uploadRes.status).toBe(201);
    const ref = (await uploadRes.json()) as AttachmentRef;
    expect(ref.kind).toBe("image");
    expect(ref.size).toBe(PNG_1X1.length);

    // Hash lookup dedupe (HEAD & GET)
    const headRes = await app.request(`/api/workspaces/${wsA}/attachments/hash/${ref.sha256}`, {
      method: "HEAD",
      headers: authHeaders,
    });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("x-ramulus-attachment-id")).toBe(ref.id);

    // Fetch with ETag & 304
    const getRes = await app.request(`/api/attachments/${ref.id}`, { headers: authHeaders });
    expect(getRes.status).toBe(200);
    const etag = getRes.headers.get("etag");
    expect(etag).toBeTruthy();
    expect(getRes.headers.get("cache-control")).toContain("immutable");
    const notMod = await app.request(`/api/attachments/${ref.id}`, {
      headers: { ...authHeaders, "if-none-match": etag! },
    });
    expect(notMod.status).toBe(304);

    // SVG receives sandbox CSP
    const svgRes = await app.request(`/api/workspaces/${wsA}/attachments`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "image",
        name: "icon.svg",
        mime: "image/svg+xml",
        dataBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString("base64"),
      }),
    });
    expect(svgRes.status).toBe(201);
    const svgRef = (await svgRes.json()) as AttachmentRef;
    const svgFetch = await app.request(`/api/attachments/${svgRef.id}`, { headers: authHeaders });
    expect(svgFetch.headers.get("content-security-policy")).toContain("sandbox");

    // Cross-workspace binding must be rejected
    const crossAgent = await cmd("agent.create", {
      workspaceId: wsB,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "steal",
      mentions: [],
      attachments: [ref],
    });
    expect(crossAgent.status).toBe("rejected");

    // Valid image-only agent creation binds attachment & passes resolved filePath to adapter
    const created = await cmd("agent.create", {
      workspaceId: wsA,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "",
      mentions: [],
      attachments: [ref],
    });
    expect(created.status).toBe("accepted");
    const s = await adapter.waitForSend(1);
    expect(s.sent[0]?.attachments?.[0]?.filePath).toBeTruthy();
    expect(existsSync(s.sent[0]!.attachments![0]!.filePath!)).toBe(true);
    s.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(created.result!.agentId!)?.state === "idle");

    // Orphan GC removes unbound SVG after 24h while retaining bound PNG
    const svgFile = host.attachments.get(svgRef.id)!.filePath;
    const pngFile = host.attachments.get(ref.id)!.filePath;
    clock += 25 * 60 * 60_000;
    const removed = host.attachments.gcOrphans();
    expect(removed).toBe(1);
    expect(existsSync(svgFile)).toBe(false);
    expect(existsSync(pngFile)).toBe(true);
  });

  it("retries a failed silent checkpoint without needing another delta", async () => {
    const { host, adapter, cmd, wsA } = await setup();
    const created = await cmd("agent.create", {
      workspaceId: wsA,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "stream",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    const stream = await adapter.waitForSend(1);
    stream.emit({ type: "text.delta", key: "m", delta: "initial" });
    await until(() => host.runtime.items(agentId).some((i) => i.kind === "agent_message"));
    const item = host.runtime.items(agentId).find((i) => i.kind === "agent_message")!;
    const checkpoint = vi.spyOn(host.repo, "checkpointItem").mockImplementationOnce(() => {
      throw new Error("injected checkpoint failure");
    });
    stream.emit({ type: "text.delta", key: "m", delta: " recovered" });
    await until(() => checkpoint.mock.calls.length >= 2, 5000);
    expect(host.repo.item(item.id)).toMatchObject({ text: "initial recovered" });
    stream.emit({ type: "text.done", key: "m", text: "final" });
    stream.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(agentId)?.state === "idle");
    expect(host.repo.item(item.id)).toMatchObject({ text: "final" });
  });

  it("bounds replay pages without skipping large rows or admitting new writes", async () => {
    const { host, cmd } = await setup();
    const repo = host.repo;
    const start = repo.lastSeq();
    for (let i = 0; i < 4; i++) await cmd("project.create", { name: `项目${i}` });
    const end = repo.lastSeq();
    const expected = repo.eventsSinceRaw(start);
    expect(expected.length).toBeGreaterThan(3);
    const first = repo.replayBatch(start, end, 500, 1);
    expect(first).toEqual(expected.slice(0, 1));
    await cmd("project.create", { name: "future" });
    const second = repo.replayBatch(first[0]!.seq, end, 2, 512 * 1024);
    expect(second).toEqual(expected.slice(1, 3));
    expect([...first, ...second, ...repo.replayBatch(second[1]!.seq, end, 500, 512 * 1024)]).toEqual(expected);
    expect(repo.replayBatch(end, end, 500, 512 * 1024)).toEqual([]);
  });

  it("checkpoints streaming silently without event bloat, persists usage & permission decisionId, and paginates large tool output", async () => {
    const { host, adapter, cmd, wsA, app, authHeaders } = await setup();
    const created = await cmd("agent.create", {
      workspaceId: wsA,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "run big command",
      mentions: [],
    });
    const agentId = created.result!.agentId!;
    const s = await adapter.waitForSend(1);

    // Emit initial text delta -> creates item
    s.emit({ type: "text.delta", key: "m1", delta: "Start " });
    await until(() => host.runtime.items(agentId).some((i) => i.kind === "agent_message"));
    const seqAfterCreate = host.repo.lastSeq();

    // Stream multiple deltas and allow flush timer (5ms) to checkpoint silently
    for (let i = 0; i < 10; i++) s.emit({ type: "text.delta", key: "m1", delta: `chunk-${i} ` });
    await new Promise((r) => setTimeout(r, 30));
    // Silent checkpoint must NOT have inflated the events log!
    expect(host.repo.lastSeq()).toBe(seqAfterCreate);

    // Permission decision records decisionId (B2 fix)
    s.emit({
      type: "permission.requested",
      requestId: "req-1",
      toolCallId: null,
      title: "Run cmd",
      detail: null,
      options: [
        { id: "accept", label: "允许本次", kind: "allow_once" },
        { id: "decline", label: "拒绝", kind: "reject_once" },
      ],
    });
    await until(() => host.runtime.items(agentId).some((i) => i.kind === "permission_request"));
    await cmd("agent.answer", { agentId, requestId: "req-1", answer: { kind: "permission", optionId: "decline" } });
    const perm = host.runtime.items(agentId).find((i) => i.kind === "permission_request");
    expect(perm?.kind === "permission_request" && [perm.decision, perm.decisionId]).toEqual(["拒绝", "decline"]);

    // Tool call exceeding 40 KiB spills to disk and supports paginated read
    s.emit({
      type: "tool.started",
      callId: "tc1",
      toolKind: "execute",
      title: "cat big.log",
      input: {},
      locations: [],
    });
    const bigOutput = `HEAD_MARKER\n${"x".repeat(60_000)}\nTAIL_MARKER`;
    s.emit({ type: "tool.done", callId: "tc1", status: "completed", output: bigOutput, exitCode: 0, diffs: null });
    s.emit({ type: "usage", inputTokens: 1200, outputTokens: 350, contextWindow: 200_000 });
    s.emit({ type: "text.done", key: "m1", text: "Done." });
    s.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.agent(agentId)?.state === "idle");

    // Verify usage persisted on Agent and Turn (B4 fix)
    const agent = host.repo.agent(agentId)!;
    expect(agent.usage).toMatchObject({ inputTokens: 1200, outputTokens: 350, contextWindow: 200_000 });
    expect(host.repo.turns(agentId)[0]?.usage).toMatchObject({ inputTokens: 1200, outputTokens: 350 });

    // Verify tool output truncated inline with completedAt, and full output readable via paged endpoint
    const tool = host.runtime.items(agentId).find((i) => i.kind === "tool_call");
    expect(tool?.kind).toBe("tool_call");
    if (tool?.kind === "tool_call") {
      expect(tool.outputTruncated).toBe(true);
      expect(tool.outputTotalBytes).toBe(Buffer.byteLength(bigOutput, "utf8"));
      expect(tool.completedAt).toBeTruthy();
      expect(tool.output).toContain("HEAD_MARKER");
      expect(tool.output).toContain("TAIL_MARKER");
      expect(tool.output.length).toBeLessThan(bigOutput.length);

      const page1 = (await (
        await app.request(`/api/agents/${agentId}/items/${tool.id}/output?offset=0&limit=32768`, {
          headers: authHeaders,
        })
      ).json()) as ToolOutputChunk;
      expect(page1.hasMore).toBe(true);
      expect(page1.text.startsWith("HEAD_MARKER")).toBe(true);

      const page2 = (await (
        await app.request(`/api/agents/${agentId}/items/${tool.id}/output?offset=32768&limit=65536`, {
          headers: authHeaders,
        })
      ).json()) as ToolOutputChunk;
      expect(page2.hasMore).toBe(false);
      expect(page1.text + page2.text).toBe(bigOutput);
    }

    // Add 2 more turns and verify conversation pagination + sinceSeq unchanged
    for (const prompt of ["turn 2", "turn 3"]) {
      const targetSend = s.sent.length + 1;
      await cmd("agent.send", { agentId, text: prompt, mentions: [], mode: "queue" });
      await adapter.waitForSend(1, targetSend);
      s.emit({ type: "turn.done", status: "completed", message: null });
      await until(() => host.repo.agent(agentId)?.state === "idle");
    }

    const latest = (await (
      await app.request(`/api/agents/${agentId}/conversation?limit=2`, { headers: authHeaders })
    ).json()) as Conversation;
    expect(latest.turns.map((t) => t.index)).toEqual([2, 3]);
    expect(latest.hasMore).toBe(true);
    expect(latest.oldestTurnIndex).toBe(2);

    const older = (await (
      await app.request(`/api/agents/${agentId}/conversation?limit=2&beforeTurn=2`, { headers: authHeaders })
    ).json()) as Conversation;
    expect(older.turns.map((t) => t.index)).toEqual([1]);
    expect(older.hasMore).toBe(false);

    for (const [direction, index, hasMore, hasNewer] of [
      ["", 3, true, false],
      ["&beforeTurn=3", 2, true, true],
      ["&afterTurn=1", 2, true, true],
      ["&aroundTurn=1", 1, false, true],
    ] as const) {
      const budgeted = (await (
        await app.request(`/api/agents/${agentId}/conversation?limit=3&maxBytes=1${direction}`, {
          headers: authHeaders,
        })
      ).json()) as Conversation;
      expect(budgeted.turns.map((turn) => turn.index)).toEqual([index]);
      expect(budgeted).toMatchObject({ hasMore, hasNewer, oldestTurnIndex: index, newestTurnIndex: index });
      expect(budgeted.items.length).toBeGreaterThan(0);
      expect(budgeted.items.every((item) => item.turnId === budgeted.turns[0]!.id)).toBe(true);
      if (index === 1) expect(budgeted.items).toContainEqual(tool);
    }

    const generousBudget = (await (
      await app.request(`/api/agents/${agentId}/conversation?limit=30&maxBytes=${1536 * 1024}`, {
        headers: authHeaders,
      })
    ).json()) as Conversation;
    expect(generousBudget.turns.map((turn) => turn.index)).toEqual([1, 2, 3]);
    expect(generousBudget).toMatchObject({ hasMore: false, hasNewer: false, oldestTurnIndex: 1, newestTurnIndex: 3 });

    expect(
      (
        await app.request(`/api/agents/${agentId}/conversation?limit=3&maxBytes=${4 * 1024 * 1024}`, {
          headers: authHeaders,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/api/agents/${agentId}/conversation?limit=3&maxBytes=${4 * 1024 * 1024 + 1}`, {
          headers: authHeaders,
        })
      ).status,
    ).toBe(400);

    const unchanged = (await (
      await app.request(`/api/agents/${agentId}/conversation?sinceSeq=${latest.seq}`, { headers: authHeaders })
    ).json()) as Conversation;
    expect(unchanged.unchanged).toBe(true);
    expect(unchanged.turns).toEqual([]);
  });

  it("carries interrupted pre-dispatch, pre-wire undelivered, and zero-output multimodal turns into the follow-up turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-carry-att-"));
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let startCalls = 0;
    const baseAdapter = createControlledAdapter("codex", { ...fullCaps, imageInput: true, fileAttachment: true });
    const slowStartAdapter = {
      ...baseAdapter,
      async start(opts: Parameters<typeof baseAdapter.start>[0]) {
        startCalls++;
        if (startCalls === 1) await startGate;
        return baseAdapter.start(opts);
      },
    };
    const config: HostConfig = {
      home: dir,
      dataDir: join(dir, "host"),
      personalDir: join(dir, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "TestHost",
    };
    const host = createHost(config, {
      adapters: [slowStartAdapter],
      probeOnStart: false,
      runtime: { flushMs: 5, deltaCoalesceMs: 5, stopTimeoutMs: 50 },
    });
    cleanup.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => host.close(),
    );
    await host.executors.refresh();

    let seq = 0;
    const cmd = <T extends CommandType>(type: T, input: CommandInput<T>) =>
      executeCommand(host, { ...input, type, commandId: `carry-${++seq}` } as unknown as Command);
    const project = await cmd("project.create", { name: "CarryDemo" });
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const wsId = (await cmd("workspace.add", { projectId: project.result!.projectId!, path: repo, name: "R" })).result!
      .workspaceId!;
    const app = createApp(host);
    const authHeaders = { authorization: `Bearer ${host.token}` };

    const uploadRes = await app.request(`/api/workspaces/${wsId}/attachments`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        kind: "image",
        name: "mobile-banner.png",
        mime: "image/png",
        dataBase64: PNG_1X1.toString("base64"),
        width: 687,
        height: 118,
      }),
    });
    expect(uploadRes.status).toBe(201);
    const imgRef = (await uploadRes.json()) as AttachmentRef;

    // 1. Send Turn 1 with text + image while native CLI cold-start is still booting, then stop before dispatch.
    const created = await cmd("agent.create", {
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      text: "我觉得这东西就不要显示了",
      mentions: [],
      attachments: [imgRef],
      parentId: null,
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result!.agentId!;
    await until(() => startCalls === 1);

    const stopped = await cmd("agent.stop", { agentId });
    expect(stopped.status).toBe("accepted");
    releaseStart();
    await until(() => host.repo.turns(agentId)[0]?.status === "interrupted");
    expect(host.repo.turns(agentId)[0]?.nativeDispatched).toBe(false);
    expect(baseAdapter.sessions[0]?.sent.length ?? 0).toBe(0);

    // 2. User sends follow-up clarification without re-attaching the screenshot.
    const followUp = await cmd("agent.send", {
      agentId,
      text: "这个是手机h5看到的",
      mentions: [],
      mode: "queue",
    });
    expect(followUp.status).toBe("accepted");
    const session = await baseAdapter.waitForSend(1, 1);
    expect(session.sent[0]?.text).toContain("<interrupted_prior_turns>");
    expect(session.sent[0]?.text).toContain("我觉得这东西就不要显示了");
    expect(session.sent[0]?.text).toContain("这个是手机h5看到的");
    expect(session.sent[0]?.attachments?.map((a) => a.id)).toEqual([imgRef.id]);
    expect(session.sent[0]?.attachments?.[0]?.filePath).toBeTruthy();

    // Complete Turn 2 so Turn 3 starts from a clean completed boundary.
    session.emit({ type: "text.delta", key: "m1", delta: "Removed the banner." });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.turns(agentId)[1]?.status === "completed");
    expect(host.repo.turns(agentId)[1]?.nativeDispatched).toBe(true);

    // 3. Simulate adapter pre-wire cancel (`turn.done` with `undelivered: true`) on Turn 3.
    const t3Send = await cmd("agent.send", {
      agentId,
      text: "再看下另一张图",
      mentions: [],
      attachments: [imgRef],
      mode: "queue",
    });
    expect(t3Send.status).toBe("accepted");
    await baseAdapter.waitForSend(1, 2);
    session.emit({ type: "turn.done", status: "interrupted", message: null, undelivered: true });
    await until(() => host.repo.turns(agentId)[2]?.status === "interrupted");
    expect(host.repo.turns(agentId)[2]?.nativeDispatched).toBe(false);

    // Turn 4 carries Turn 3's text & attachment forward automatically.
    const t4Send = await cmd("agent.send", {
      agentId,
      text: "在平板竖屏上",
      mentions: [],
      mode: "queue",
    });
    expect(t4Send.status).toBe("accepted");
    await baseAdapter.waitForSend(1, 3);
    expect(session.sent[2]?.text).toContain("再看下另一张图");
    expect(session.sent[2]?.text).toContain("在平板竖屏上");
    expect(session.sent[2]?.attachments?.map((a) => a.id)).toEqual([imgRef.id]);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await until(() => host.repo.turns(agentId)[3]?.status === "completed");
  });

  it("allows Ramulus-Agent tokens to read bound attachments in visible workspaces while blocking unbound drafts and foreign workspaces", async () => {
    const { host, adapter, cmd, wsA, wsB, app, authHeaders } = await setup();
    // Create a second independent project + workspace C outside wsA's visibility.
    const otherProj = await cmd("project.create", { name: "PrivateProject" });
    const repoC = join(host.config.home, "repo-c");
    mkdirSync(repoC);
    const wsC = (await cmd("workspace.add", { projectId: otherProj.result!.projectId!, path: repoC, name: "C" }))
      .result!.workspaceId!;

    const upload = async (wsId: string, name: string, bytes: Buffer) => {
      const res = await app.request(`/api/workspaces/${wsId}/attachments`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "image",
          name,
          mime: "image/png",
          dataBase64: bytes.toString("base64"),
        }),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as AttachmentRef;
    };

    const boundAtt = await upload(wsA, "bound.png", PNG_1X1);
    const unboundDraftAtt = await upload(wsA, "draft.png", Buffer.concat([PNG_1X1, Buffer.from([0x00])]));
    const foreignAtt = await upload(wsC, "foreign.png", PNG_1X1);

    // Bind boundAtt to Agent A in wsA, and foreignAtt to Agent C in wsC.
    const createdA = await cmd("agent.create", {
      workspaceId: wsA,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      text: "inspect bound image",
      mentions: [],
      attachments: [boundAtt],
      parentId: null,
    });
    const agentA = createdA.result!.agentId!;
    const sessionA = await adapter.waitForSend(1, 1);

    const createdC = await cmd("agent.create", {
      workspaceId: wsC,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      text: "inspect foreign image",
      mentions: [],
      attachments: [foreignAtt],
      parentId: null,
    });
    expect(createdC.status).toBe("accepted");
    const sessionC = await adapter.waitForSend(2, 1);

    const agentEnv = host.agentAccess.envForAgent(agentA)!;
    const agentHeaders = { authorization: `Ramulus-Agent ${agentEnv.RAMULUS_AGENT_TOKEN}` };
    const agentApp = createApp(host, { agentSocket: true });

    // 1. Agent A can GET and HEAD its own bound attachment.
    const getOwn = await agentApp.request(`/api/attachments/${boundAtt.id}`, { headers: agentHeaders });
    expect(getOwn.status).toBe(200);
    expect(Buffer.from(await getOwn.arrayBuffer())).toEqual(PNG_1X1);
    const headOwn = await agentApp.request(`/api/attachments/${boundAtt.id}`, {
      method: "HEAD",
      headers: agentHeaders,
    });
    expect(headOwn.status).toBe(200);

    // 2. Agent A CANNOT read an unbound draft attachment in the same workspace (404 fail-closed).
    const getDraft = await agentApp.request(`/api/attachments/${unboundDraftAtt.id}`, { headers: agentHeaders });
    expect(getDraft.status).toBe(404);

    // 3. Under current_project scope, Agent A CANNOT read a bound attachment in an unrelated project (404 fail-closed);
    // under all_projects (default), the bound attachment in the non-personal project IS readable while drafts stay 404.
    host.repo.write(() =>
      host.repo.savePermissionSettings({ ...defaultPermissionPrefs(), agentProjectScope: "current_project" }),
    );
    const getForeignScoped = await agentApp.request(`/api/attachments/${foreignAtt.id}`, { headers: agentHeaders });
    expect(getForeignScoped.status).toBe(404);

    host.repo.write(() =>
      host.repo.savePermissionSettings({ ...defaultPermissionPrefs(), agentProjectScope: "all_projects" }),
    );
    const getForeignAll = await agentApp.request(`/api/attachments/${foreignAtt.id}`, { headers: agentHeaders });
    expect(getForeignAll.status).toBe(200);
    expect((await agentApp.request(`/api/attachments/${unboundDraftAtt.id}`, { headers: agentHeaders })).status).toBe(
      404,
    );

    // 4. Agent A CANNOT call attachment upload or stream-ticket endpoints (403 agent_scope_forbidden).
    const postTicket = await agentApp.request(`/api/attachments/${boundAtt.id}/stream-ticket`, {
      method: "POST",
      headers: agentHeaders,
    });
    expect(postTicket.status).toBe(403);
    const postUpload = await agentApp.request(`/api/workspaces/${wsB}/attachments`, {
      method: "POST",
      headers: { ...agentHeaders, "content-type": "application/json" },
      body: JSON.stringify({ kind: "image", name: "x.png", mime: "image/png", dataBase64: PNG_1X1.toString("base64") }),
    });
    expect(postUpload.status).toBe(403);

    sessionA.emit({ type: "turn.done", status: "completed", message: null });
    sessionC.emit({ type: "turn.done", status: "completed", message: null });
  });
});
