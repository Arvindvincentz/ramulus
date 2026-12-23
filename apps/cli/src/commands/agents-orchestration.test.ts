import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostClient } from "@ramulus/client/host-client";
import type { Agent, Assignment, CrossAgentQuestion, Snapshot, WorkRun } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../cli.ts";
import { parseArgv } from "../framework/args.ts";
import { waitUntilHostEvent } from "../framework/client.ts";
import { EXIT_CONFLICT, EXIT_OK, EXIT_USAGE } from "../framework/envelope.ts";

const fixtureRepoKey = "ab".repeat(8);
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function makeAgent(overrides: Partial<Agent> & { id: string }): Agent {
  return {
    workspaceId: "w-main",
    title: `Agent ${overrides.id}`,
    executor: "codex",
    model: null,
    effort: null,
    permissionMode: "auto",
    parentId: null,
    forkOf: null,
    state: "running",
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: null,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

function makeAssignment(overrides: Partial<Assignment> & { id: string }): Assignment {
  return {
    coordinationId: "cord-1",
    suiteName: null,
    suiteDigest: null,
    rootAgent: { hostId: "h-1", dataEpoch: "ep-1", agentId: "a-coord", workspaceId: "w-main" },
    parentAssignmentId: null,
    fromAgent: { hostId: "h-1", dataEpoch: "ep-1", agentId: "a-coord", workspaceId: "w-main" },
    toAgent: null,
    targetHostId: "h-1",
    targetWorkspaceId: "w-main",
    scope: "same-workspace",
    depth: 1,
    title: `Task ${overrides.id}`,
    profile: "builder",
    executor: "codex",
    model: null,
    effort: null,
    dependsOn: [],
    gate: "auto",
    context: {
      objective: "Complete subtask",
      background: "",
      decisions: [],
      constraints: [],
      acceptanceCriteria: [],
      refs: [],
    },
    status: "running",
    runId: null,
    latestReportId: null,
    hasExplicitReport: false,
    dispatchCommandId: null,
    reason: null,
    createdAt: 100,
    updatedAt: 100,
    completedAt: null,
    ...overrides,
  };
}

function makeSnapshot(partial: Partial<Snapshot> = {}): Snapshot {
  return {
    protocolVersion: 1,
    seq: 10,
    host: {
      id: "h-1",
      name: "Test Host",
      kind: "local",
      status: "online",
      version: "0.1.0",
      dataEpoch: "ep-1",
      instanceId: "inst-1",
      platform: "darwin",
      arch: "arm64",
    },
    executors: [],
    projects: [{ id: "p-1", name: "Repo", personal: false, createdAt: 1 }],
    workspaces: [
      {
        id: "w-main",
        projectId: "p-1",
        hostId: "h-1",
        name: "main",
        path: "/repo",
        branch: "main",
        primary: true,
        worktree: false,
        role: null,
        unavailable: null,
        archived: false,
        git: {
          gitCommonDir: "/repo/.git",
          repoKey: fixtureRepoKey,
          primaryPath: "/repo",
          headCommit: "abc1234",
          detached: false,
        },
        createdAt: 1,
      },
    ],
    agents: [makeAgent({ id: "a-coord", state: "idle" })],
    schedules: [],
    runs: [],
    notifications: [],
    library: [],
    assignments: [],
    reports: [],
    crossQuestions: [],
    ...partial,
  } as Snapshot;
}

async function startMockOrchestrationHost(options: {
  getSnapshot: () => Snapshot;
  onCommand?: (body: Record<string, unknown>) => Record<string, unknown>;
  rejection?: { code: string; message: string };
  onEvents?: (reqUrl: URL, res: ServerResponse) => void;
  onAgentContext?: (agentId: string) => { status?: number; body: unknown };
}) {
  const receivedCommands: Record<string, unknown>[] = [];
  const sseStreams: ServerResponse[] = [];
  const sseWaiters: Array<() => void> = [];
  const token = "test-local";

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.headers.authorization !== `Ramulus-Agent ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: "unauthorized", message: "bad token" }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/snapshot") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(options.getSnapshot()));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      sseStreams.push(res);
      if (options.onEvents) {
        options.onEvents(url, res);
      } else {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(": open\n\n");
      }
      while (sseWaiters.length) sseWaiters.shift()?.();
      return;
    }

    const ctxMatch = /^\/api\/agents\/([^/]+)\/context$/.exec(url.pathname);
    if (req.method === "GET" && ctxMatch?.[1] && options.onAgentContext) {
      const reply = options.onAgentContext(decodeURIComponent(ctxMatch[1]));
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/worktrees/diff") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          repoKey: fixtureRepoKey,
          baseWorkspaceId: url.searchParams.get("base") ?? "w-main",
          targetWorkspaceId: url.searchParams.get("target") ?? "w-wt",
          baseBranch: "main",
          targetBranch: "feat/x",
          mergeBase: "abc1234",
          targetHead: "def5678",
          stat: "1 file changed, 2 insertions(+)",
          patch: "+hello",
          files: [],
          targetDirtyFiles: [],
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/worktrees/check-conflicts") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          repoKey: fixtureRepoKey,
          sourceWorkspaceId: "w-wt",
          targetWorkspaceId: "w-main",
          clean: true,
          baseCommit: "abc1234",
          sourceCommit: "def5678",
          targetCommit: "abc1234",
          conflictedFiles: [],
          sourceDirty: false,
          targetDirty: false,
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/commands") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        receivedCommands.push(body);
        const result = options.onCommand?.(body) ?? { ok: "true" };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            commandId: body.commandId,
            status: options.rejection ? "rejected" : "accepted",
            result: options.rejection ? null : result,
            error: options.rejection ?? null,
            at: Date.now(),
          }),
        );
      });
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "not_found", message: url.pathname }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(async () => {
    for (const s of sseStreams) {
      if (!s.writableEnded) s.end();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const env: NodeJS.ProcessEnv = {
    RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
    RAMULUS_AGENT_TOKEN: token,
    RAMULUS_AGENT_ID: "a-coord",
    RAMULUS_WORKSPACE_ID: "w-main",
  };

  return {
    env,
    receivedCommands,
    waitForSseCount(count: number) {
      if (sseStreams.length >= count) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const check = () => {
          if (sseStreams.length >= count) resolve();
          else sseWaiters.push(check);
        };
        sseWaiters.push(check);
      });
    },
    emitEvent(ev: Record<string, unknown>) {
      const payload = `id: ${String(ev.seq ?? "")}\nevent: host\ndata: ${JSON.stringify(ev)}\n\n`;
      for (const s of sseStreams) {
        if (!s.writableEnded) s.write(payload);
      }
    },
  };
}

describe("CLI orchestration ergonomics & fault tolerance", () => {
  it("compacts the bound session or an explicit Agent and preserves queued and completed receipts", async () => {
    const host = await startMockOrchestrationHost({
      getSnapshot: () => makeSnapshot(),
      onCommand: ({ agentId }) =>
        agentId === "a-coord"
          ? { queued: "true", followUpId: "f-1" }
          : { compacted: "true", tokensBefore: "1200", tokensAfter: "500" },
    });
    const queued = await runCli(
      ["agent", "compact", "--instructions", "keep tasks", "--command-id", "c-compact", "--json"],
      host.env,
    );
    expect(queued.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(queued.stdout).data).toEqual({
      agentId: "a-coord",
      queued: "true",
      followUpId: "f-1",
      hint: expect.stringContaining("agent send"),
    });
    expect(host.receivedCommands[0]).toMatchObject({
      type: "agent.compact",
      agentId: "a-coord",
      instructions: "keep tasks",
      commandId: "c-compact",
    });
    const done = await runCli(["agent", "compact", "ramulus://agent/a-other", "--json"], host.env);
    expect(JSON.parse(done.stdout).data).toEqual({
      agentId: "a-other",
      compacted: "true",
      tokensBefore: "1200",
      tokensAfter: "500",
    });
    expect(host.receivedCommands).toHaveLength(2);
  });

  it("requires an unambiguous compaction target and propagates rejection without sending a follow-up", async () => {
    const host = await startMockOrchestrationHost({
      getSnapshot: () => makeSnapshot(),
      rejection: { code: "unsupported", message: "Compaction unavailable" },
    });
    for (const args of [[], ["a-one", "--agent", "a-two"], ["a-one", "a-two"]]) {
      const invalid = await runCli(["agent", "compact", ...args, "--json"], { ...host.env, RAMULUS_AGENT_ID: "" });
      expect(invalid.exitCode).toBe(EXIT_USAGE);
    }
    expect(host.receivedCommands).toHaveLength(0);
    const denied = await runCli(["agent", "compact", "--agent", "a-other", "--json"], host.env);
    expect(denied.exitCode).not.toBe(EXIT_OK);
    expect(JSON.parse(denied.stdout).error.code).toBe("unsupported");
    expect(host.receivedCommands).toHaveLength(1);
    expect(host.receivedCommands[0]).toMatchObject({ type: "agent.compact", agentId: "a-other" });
  });

  it("agent report rejects unknown --status, maps safe synonyms, parses --finding shorthand and --summary-file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-orch-report-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const summaryPath = join(dir, "summary.txt");
    writeFileSync(summaryPath, "Long detailed report summary from file.\n", "utf8");

    const host = await startMockOrchestrationHost({
      getSnapshot: () => makeSnapshot(),
      onCommand: () => ({ reportId: "rep-1" }),
    });

    // 1. Unknown status must be rejected with EXIT_USAGE (never coerced to "done")
    const badStatus = await runCli(
      ["agent", "report", "--status", "in_progress", "--summary", "Still working", "--json"],
      host.env,
    );
    expect(badStatus.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(badStatus.stdout).error.code).toBe("invalid_status");
    expect(host.receivedCommands).toHaveLength(0);

    // 2. Safe synonym mapping ("completed" -> "done", "error" -> "failed") + --finding shorthand + --summary-file + URI normalization
    const okSyn = await runCli(
      [
        "agent",
        "report",
        "--agent",
        "ramulus://agent/a-worker-1",
        "--status",
        "completed",
        "--summary-file",
        summaryPath,
        "--finding",
        "blocker:Migration failed:v17 check:db.ts",
        "--finding",
        "Missing test:Cover reconnect",
        "--finding",
        "Bare info note",
        "--finding-json",
        JSON.stringify({ severity: "warn", title: "Slow build", detail: "35s", location: "vite.config.ts:1" }),
        "--artifact",
        "src/app.ts",
        "--next-action",
        "Merge branch",
        "--json",
      ],
      host.env,
    );
    expect(okSyn.exitCode, okSyn.stderr || okSyn.stdout).toBe(EXIT_OK);
    const reportCmd = host.receivedCommands[0] as Record<string, unknown>;
    expect(reportCmd.type).toBe("agent.report");
    expect(reportCmd.agentId).toBe("a-worker-1");
    expect(reportCmd.status).toBe("done");
    expect(reportCmd.summary).toBe("Long detailed report summary from file.");
    expect(reportCmd.nextAction).toBe("Merge branch");
    expect(reportCmd.findings).toEqual([
      { severity: "blocker", title: "Migration failed", detail: "v17 check:db.ts" },
      { severity: "info", title: "Missing test", detail: "Cover reconnect" },
      { severity: "info", title: "Bare info note", detail: "" },
      { severity: "warn", title: "Slow build", detail: "35s", location: "vite.config.ts:1" },
    ]);
    expect(reportCmd.artifacts).toEqual([{ kind: "file", label: "app.ts", ref: "src/app.ts" }]);

    // 3. "error" synonym maps to "failed"
    const failSyn = await runCli(["agent", "report", "--status", "error", "--summary", "Crash", "--json"], host.env);
    expect(failSyn.exitCode, failSyn.stderr).toBe(EXIT_OK);
    expect((host.receivedCommands[1] as Record<string, unknown>).status).toBe("failed");
  });

  it("assignment apply supports inline JSON, missing file hint, forgiving DAG alias normalization, and strict schema", async () => {
    const host = await startMockOrchestrationHost({
      getSnapshot: () => makeSnapshot(),
      onCommand: () => ({ coordinationId: "cord-9", assignmentIds: "asgn-1,asgn-2" }),
    });

    // 1. Missing file throws file_not_found with inline JSON / stdin hint
    const missing = await runCli(["assignment", "apply", "--input", "/nonexistent/dag-404.json", "--json"], host.env);
    expect(missing.exitCode).toBe(EXIT_USAGE);
    const missingErr = JSON.parse(missing.stdout).error;
    expect(missingErr.code).toBe("file_not_found");
    expect(missingErr.hint).toContain("--input -");
    expect(missingErr.hint).toContain("inline JSON");

    // 2. Inline JSON with aliased keys (id, workspaceId, hostId, dependsOn, permission) & top-level objective hoisting
    const inlineDag = JSON.stringify({
      nodes: [
        {
          id: "plan",
          objective: "Map architecture and list constraints",
          decisions: ["Keep API stable"],
          permission: "read-only",
        },
        {
          workspaceId: "w-remote",
          hostId: "h-peer",
          dependsOn: ["plan"],
          objective: "Implement feature on remote peer",
          acceptanceCriteria: ["Tests green"],
          expectedOutput: "Markdown summary",
        },
      ],
    });
    const applied = await runCli(
      ["assignment", "apply", "--input", inlineDag, "--suite", "pipeline", "--json"],
      host.env,
    );
    expect(applied.exitCode, applied.stderr || applied.stdout).toBe(EXIT_OK);

    const cmd = host.receivedCommands[0] as {
      type: string;
      fromAgentId: string;
      suite: string;
      nodes: Array<Record<string, unknown>>;
    };
    expect(cmd.type).toBe("assignment.apply");
    expect(host.receivedCommands[0]?.wakeParent).toBe(true);
    expect(cmd.fromAgentId).toBe("a-coord");
    expect(cmd.suite).toBe("pipeline");
    expect(cmd.nodes).toHaveLength(2);
    expect(cmd.nodes[0]).toMatchObject({
      key: "plan",
      title: "Map architecture and list constraints",
      targetWorkspaceId: "w-main",
      permissionMode: "read-only",
      dependsOnKeys: [],
      context: {
        objective: "Map architecture and list constraints",
        decisions: ["Keep API stable"],
      },
    });
    expect(cmd.nodes[1]).toMatchObject({
      key: "n2",
      title: "Implement feature on remote peer",
      targetWorkspaceId: "w-remote",
      targetHostId: "h-peer",
      dependsOnKeys: ["plan"],
      context: {
        objective: "Implement feature on remote peer",
        acceptanceCriteria: ["Tests green"],
        expectedReportFormat: "Markdown summary",
      },
    });

    // 3. Schema exposes AssignmentDagNodeInput fields
    const schemaRes = await runCli(["schema", "assignment", "apply", "--json"], host.env);
    expect(schemaRes.exitCode).toBe(EXIT_OK);
    const schemaJson = JSON.stringify(JSON.parse(schemaRes.stdout).data.inputSchema);
    expect(schemaJson).toContain("dependsOnKeys");
    expect(schemaJson).toContain("targetWorkspaceId");
  });

  it("agent wait wakes immediately on attention & crossQuestion, guards active WorkRuns, falls back to agentContext, and reports timeout detail", async () => {
    const activeRun: WorkRun = {
      id: "run-1",
      workspaceId: "w-main",
      scheduleId: null,
      scheduleRevision: null,
      trigger: "interactive",
      commandId: "cmd-12345678",
      agentId: "a-1",
      turnId: null,
      status: "queued",
      revision: 1,
      createdAt: 100,
      scheduledAt: null,
      scheduledLocalTime: null,
      timeZone: null,
      utcOffsetMinutes: null,
      missedThroughAt: null,
      admittedAt: null,
      dispatchAt: null,
      startedAt: null,
      endedAt: null,
      releasedAt: null,
      reason: null,
      title: "Queued work",
    };

    const currentSnap = makeSnapshot({
      seq: 20,
      agents: [
        makeAgent({ id: "a-coord", state: "idle" }),
        makeAgent({ id: "a-1", state: "idle", attention: null }),
        makeAgent({ id: "a-2", state: "running", attention: null }),
      ],
      runs: [activeRun],
    });

    const host = await startMockOrchestrationHost({
      getSnapshot: () => currentSnap,
      onAgentContext: (agentId) =>
        agentId === "a-archived"
          ? {
              body: {
                hostId: "h-1",
                hostName: "Test Host",
                projectId: "p-1",
                projectName: "Repo",
                workspaceId: "w-main",
                workspaceName: "main",
                workspacePath: "/repo",
                branch: "main",
                repoKey: fixtureRepoKey,
                agentId: "a-archived",
                title: "Archived",
                executor: "codex",
                model: null,
                effort: null,
                permissionMode: "auto",
                state: "done",
                attention: null,
                adoption: null,
                access: {
                  readOnly: false,
                  depth: 1,
                  allowedPeerHostIds: [],
                  scopeFence: null,
                },
                assignment: null,
                latestReport: null,
              },
            }
          : { status: 404, body: { code: "not_found", message: "missing" } },
    });

    // 1. Invalid --mode / --until rejected with EXIT_USAGE
    const badMode = await runCli(["agent", "wait", "a-1", "--mode", "bogus", "--json"], host.env);
    expect(badMode.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(badMode.stdout).error.code).toBe("invalid_mode");

    const badUntil = await runCli(["agent", "wait", "a-1", "--until", "bogus", "--json"], host.env);
    expect(badUntil.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(badUntil.stdout).error.code).toBe("invalid_until");

    // 2. Archived agent outside snap.agents resolves via agentContext fallback
    const archivedWait = await runCli(["agent", "wait", "ramulus://agent/a-archived", "--json"], host.env);
    expect(archivedWait.exitCode, archivedWait.stderr || archivedWait.stdout).toBe(EXIT_OK);
    const archivedData = JSON.parse(archivedWait.stdout).data;
    expect(archivedData.wakeReason).toBe("settled");
    expect(archivedData.agents["a-archived"].state).toBe("done");

    // 3. Active WorkRun prevents premature settled; wakes on attention (approval) immediately under default --until settled
    const attentionPromise = runCli(
      ["agent", "wait", "a-1,ramulus://agent/a-2", "--timeout", "5s", "--json"],
      host.env,
    );
    await host.waitForSseCount(1);
    host.emitEvent({
      seq: 21,
      type: "agent.upserted",
      agent: makeAgent({ id: "a-2", state: "waiting", attention: "approval" }),
    });
    const attRes = await attentionPromise;
    expect(attRes.exitCode, attRes.stderr || attRes.stdout).toBe(EXIT_OK);
    const attData = JSON.parse(attRes.stdout).data;
    expect(attData.wakeReason).toBe("attention");
    expect(attData.attention).toEqual([{ agentId: "a-2", state: "waiting", attention: "approval" }]);

    // 4. Incoming open crossQuestion targeting caller wakes immediately with wakeReason: "question"
    const qPromise = runCli(["agent", "wait", "--agent", "a-2", "--timeout", "5s", "--json"], host.env);
    await host.waitForSseCount(2);
    const question: CrossAgentQuestion = {
      id: "q-1",
      coordinationId: "cord-1",
      assignmentId: "asgn-1",
      fromAgent: { hostId: "h-1", dataEpoch: "ep-1", agentId: "a-2", workspaceId: "w-main" },
      toAgent: { hostId: "h-1", dataEpoch: "ep-1", agentId: "a-coord", workspaceId: "w-main" },
      question: "Should I bump schema?",
      options: ["Yes", "No"],
      blocking: true,
      status: "open",
      reply: null,
      repliedBy: null,
      createdAt: 200,
      answeredAt: null,
    };
    host.emitEvent({ seq: 22, type: "crossQuestion.upserted", question });
    const qRes = await qPromise;
    expect(qRes.exitCode, qRes.stderr || qRes.stdout).toBe(EXIT_OK);
    const qData = JSON.parse(qRes.stdout).data;
    expect(qData.wakeReason).toBe("question");
    expect(qData.questions[0].id).toBe("q-1");

    // 5. WorkRun completion allows a-1 to settle; timeout includes full partial detail
    const timeoutRes = await runCli(
      ["agent", "wait", "a-1", "--ignore-attention", "--timeout", "150ms", "--json"],
      host.env,
    );
    expect(timeoutRes.exitCode).toBe(EXIT_CONFLICT);
    const timeoutErr = JSON.parse(timeoutRes.stdout).error;
    expect(timeoutErr.code).toBe("wait_timeout");
    expect(timeoutErr.detail).toMatchObject({
      settled: [],
      pending: ["a-1"],
      states: { "a-1": { state: "idle", attention: null } },
    });

    // Now finish run-1 over SSE -> a-1 settles!
    const runFinishPromise = runCli(["agent", "wait", "a-1", "--timeout", "5s", "--json"], host.env);
    await host.waitForSseCount(4);
    host.emitEvent({
      seq: 23,
      type: "run.upserted",
      run: { ...activeRun, status: "completed", endedAt: 300 },
    });
    const runDone = await runFinishPromise;
    expect(runDone.exitCode, runDone.stderr || runDone.stdout).toBe(EXIT_OK);
    expect(JSON.parse(runDone.stdout).data.wakeReason).toBe("settled");
    expect(JSON.parse(runDone.stdout).data.settled).toEqual(["a-1"]);

    // Keep currentSnap referenced cleanly
    expect(currentSnap.seq).toBe(20);
  });

  it("ignores transient browser cursors while waiting for Agent state", async () => {
    const client = {
      observe: async function* () {
        yield {
          type: "browser.cursor",
          sessionId: "br-1",
          leaseId: "lease-1",
          label: "Review",
          action: "move",
          nx: 0.5,
          ny: 0.5,
        };
        yield { seq: 11, type: "agent.upserted", agent: makeAgent({ id: "a-1", state: "done" }) };
      },
    } as unknown as HostClient;
    const result = await waitUntilHostEvent(client, { since: 10, timeoutMs: 2_000, check: (event) => event.type });
    expect(result).toEqual({ timedOut: false, result: "agent.upserted" });
  });

  it("waitUntilHostEvent reconnects on clean EOF and transient error and recovers missed state from snapshot()", async () => {
    let observeCalls = 0;
    let snapshotCalls = 0;
    const mockClient = {
      snapshot: async () => {
        snapshotCalls++;
        return makeSnapshot({
          seq: snapshotCalls === 1 ? 11 : 12,
          agents: [makeAgent({ id: "a-1", state: snapshotCalls >= 2 ? "done" : "running" })],
        });
      },
      observe: async function* () {
        observeCalls++;
        if (observeCalls === 1) {
          // Simulate abrupt clean EOF before any event
          return;
        }
        if (observeCalls === 2) {
          // Simulate transient network failure
          throw new Error("ECONNRESET");
        }
        yield { seq: 13, type: "agent.upserted", agent: makeAgent({ id: "a-1", state: "done" }) };
      },
    } as unknown as HostClient;

    const waited = await waitUntilHostEvent(mockClient, {
      since: 10,
      timeoutMs: 2_000,
      reconnectBaseMs: 15,
      reconnectMaxMs: 30,
      check: (ev) => (ev.type === "agent.upserted" && ev.agent.state === "done" ? "from_event" : null),
      checkSnapshot: (snap) => (snap.agents.find((a) => a.id === "a-1")?.state === "done" ? "from_snapshot" : null),
    });
    expect(waited).toEqual({ timedOut: false, result: "from_snapshot" });
    expect(observeCalls).toBe(2);
    expect(snapshotCalls).toBe(2);
  });

  it("assignment wait tracks pending_deps and cross-Host assignments and wakes on pending_gate / completion", async () => {
    const asgn1 = makeAssignment({ id: "asgn-1", status: "running", targetHostId: "h-peer" });
    const asgn2 = makeAssignment({ id: "asgn-2", status: "pending_deps", dependsOn: ["asgn-1"] });

    const host = await startMockOrchestrationHost({
      getSnapshot: () =>
        makeSnapshot({
          seq: 30,
          assignments: [asgn1, asgn2],
        }),
    });

    // 1. Wakes on pending_gate attention
    const gatePromise = runCli(
      ["assignment", "wait", "--coordination", "cord-1", "--timeout", "5s", "--json"],
      host.env,
    );
    await host.waitForSseCount(1);
    host.emitEvent({ seq: 31, type: "assignment.upserted", assignment: { ...asgn1, status: "completed" } });
    host.emitEvent({
      seq: 32,
      type: "assignment.upserted",
      assignment: { ...asgn2, status: "pending_gate", gate: "human" },
    });
    const gateRes = await gatePromise;
    expect(gateRes.exitCode, gateRes.stderr || gateRes.stdout).toBe(EXIT_OK);
    const gateData = JSON.parse(gateRes.stdout).data;
    expect(gateData.wakeReason).toBe("attention");
    expect(gateData.attention[0]).toMatchObject({ assignmentId: "asgn-2", status: "pending_gate", gate: "human" });

    // 2. Completes when all assignments settle and embeds inline latestReport from SSE report.created
    const settlePromise = runCli(
      ["assignment", "wait", "asgn-1", "asgn-2", "--ignore-attention", "--timeout", "5s", "--json"],
      host.env,
    );
    await host.waitForSseCount(2);
    host.emitEvent({
      seq: 33,
      type: "report.created",
      report: {
        id: "rpt-1",
        agentId: "a-worker-1",
        turnId: null,
        coordinationId: "cord-1",
        assignmentId: "asgn-1",
        status: "done",
        summary: "Scanned module exports cleanly",
        findings: [{ severity: "info", title: "Exports", detail: "3 functions" }],
        artifacts: [],
        nextAction: null,
        createdAt: 200,
      },
    });
    host.emitEvent({
      seq: 34,
      type: "assignment.upserted",
      assignment: { ...asgn1, status: "completed", latestReportId: "rpt-1" },
    });
    host.emitEvent({ seq: 35, type: "assignment.upserted", assignment: { ...asgn2, status: "completed" } });
    const settleRes = await settlePromise;
    expect(settleRes.exitCode, settleRes.stderr || settleRes.stdout).toBe(EXIT_OK);
    const settleData = JSON.parse(settleRes.stdout).data;
    expect(settleData.wakeReason).toBe("settled");
    expect(settleData.settled.sort()).toEqual(["asgn-1", "asgn-2"]);
    expect(settleData.assignments["asgn-1"].latestReport).toEqual({
      id: "rpt-1",
      status: "done",
      summary: "Scanned module exports cleanly",
      findings: [{ severity: "info", title: "Exports", detail: "3 functions" }],
    });
    expect(settleData.assignments["asgn-2"].latestReport).toBeNull();

    // 3. 3-stage pipeline (A -> B -> C): A completing before B transitions from pending_deps -> queued MUST NOT false-trigger stalled,
    //    whereas A settling as "partial" MUST wake immediately with wakeReason="stalled" pointing at A.
    const stageA = makeAssignment({ id: "asgn-a", coordinationId: "cord-3stage", status: "running" });
    const stageB = makeAssignment({
      id: "asgn-b",
      coordinationId: "cord-3stage",
      status: "pending_deps",
      dependsOn: ["asgn-a"],
    });
    const stageC = makeAssignment({
      id: "asgn-c",
      coordinationId: "cord-3stage",
      status: "pending_deps",
      dependsOn: ["asgn-b"],
    });
    const host3 = await startMockOrchestrationHost({
      getSnapshot: () =>
        makeSnapshot({
          seq: 50,
          assignments: [stageA, stageB, stageC],
        }),
    });
    const pipePromise = runCli(
      ["assignment", "wait", "--coordination", "cord-3stage", "--timeout", "5s", "--json"],
      host3.env,
    );
    await host3.waitForSseCount(1);
    // Emit A completed BEFORE B transitions to queued (while C still depends on pending_deps B)
    host3.emitEvent({ seq: 51, type: "assignment.upserted", assignment: { ...stageA, status: "completed" } });
    await new Promise((r) => setTimeout(r, 40));
    host3.emitEvent({ seq: 52, type: "assignment.upserted", assignment: { ...stageB, status: "completed" } });
    host3.emitEvent({ seq: 53, type: "assignment.upserted", assignment: { ...stageC, status: "completed" } });
    const pipeRes = await pipePromise;
    expect(pipeRes.exitCode, pipeRes.stderr || pipeRes.stdout).toBe(EXIT_OK);
    expect(JSON.parse(pipeRes.stdout).data.wakeReason).toBe("settled");

    // True stall: A ends partial -> wakes immediately with stalled citing asgn-a (not asgn-b)
    const stallPromise = runCli(
      ["assignment", "wait", "--coordination", "cord-3stage", "--timeout", "5s", "--json"],
      host3.env,
    );
    await host3.waitForSseCount(2);
    host3.emitEvent({ seq: 54, type: "assignment.upserted", assignment: { ...stageA, status: "partial" } });
    const stallRes = await stallPromise;
    expect(stallRes.exitCode, stallRes.stderr || stallRes.stdout).toBe(EXIT_OK);
    const stallData = JSON.parse(stallRes.stdout).data;
    expect(stallData.wakeReason).toBe("stalled");
    expect(stallData.stalled).toEqual([
      { assignmentId: "asgn-b", status: "pending_deps", reason: null, blockedBy: ["asgn-a"] },
    ]);
  });

  it("supports delegate aliases & ref shorthands, agent switch flags, send/reply positional safety, fuzzy flag hints, and -- prefixed values", async () => {
    const host = await startMockOrchestrationHost({
      getSnapshot: () =>
        makeSnapshot({
          agents: [
            makeAgent({ id: "a-coord", state: "idle" }),
            makeAgent({ id: "a-prior", title: "Prior Research", workspaceId: "w-main", state: "done" }),
          ],
        }),
      onCommand: () => ({ agentId: "a-child", assignmentId: "asgn-7" }),
    });

    // 1. agent delegate: --brief, --done-when, --expected-output, commit/diff/agent --ref shorthands
    const delOk = await runCli(
      [
        "agent",
        "delegate",
        "--workspace",
        "w-main",
        "--brief",
        "Verify new refs",
        "--timeout-sec",
        "120",
        "--max-retries",
        "2",
        "--fallback-executor",
        "codex",
        "--done-when",
        "All refs parsed",
        "--expected-output",
        "JSON summary",
        "--ref",
        "commit:abc1234",
        "--ref",
        "commit:custom-repo:def5678",
        "--ref",
        "diff:w-main..w-feat",
        "--ref",
        "agent:ramulus://agent/a-prior",
        "--json",
      ],
      host.env,
    );
    expect(delOk.exitCode, delOk.stderr || delOk.stdout).toBe(EXIT_OK);
    expect(host.receivedCommands[0]?.wakeParent).toBe(true);
    const delCmd = host.receivedCommands[0] as { context: Record<string, unknown> };
    expect(delCmd).toMatchObject({ timeoutSec: 120, retryPolicy: { maxRetries: 2, fallbackExecutor: "codex" } });
    expect(delCmd.context.objective).toBe("Verify new refs");
    expect(delCmd.context.acceptanceCriteria).toEqual(["All refs parsed"]);
    expect(delCmd.context.expectedReportFormat).toBe("JSON summary");
    expect(delCmd.context.refs).toEqual([
      { kind: "commit", repoKey: fixtureRepoKey, rev: "abc1234" },
      { kind: "commit", repoKey: "custom-repo", rev: "def5678" },
      { kind: "diff", baseWorkspaceId: "w-main", targetWorkspaceId: "w-feat" },
      {
        kind: "agent",
        agentRef: { hostId: "h-1", dataEpoch: "ep-1", agentId: "a-prior", workspaceId: "w-main" },
        summary: "Prior Research",
      },
    ]);

    // 2. Unknown --ref scheme fails with EXIT_USAGE
    const badRef = await runCli(
      ["agent", "delegate", "--workspace", "w-main", "--objective", "Test", "--ref", "bogus:xyz", "--json"],
      host.env,
    );
    expect(badRef.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(badRef.stdout).error.code).toBe("invalid_ref");

    // 3. agent switch supports --agent, --permission-mode read-only, URI normalization
    const swRes = await runCli(
      [
        "agent",
        "switch",
        "--agent",
        "ramulus://agent/a-prior",
        "--executor",
        "claude",
        "--permission-mode",
        "read-only",
        "--json",
      ],
      host.env,
    );
    expect(swRes.exitCode, swRes.stderr || swRes.stdout).toBe(EXIT_OK);
    const swCmd = host.receivedCommands[1] as Record<string, unknown>;
    expect(swCmd.type).toBe("agent.switchExecutor");
    expect(swCmd.agentId).toBe("a-prior");
    expect(swCmd.permissionMode).toBe("read-only");

    // 4. agent send & agent reply do not collide with positionals when --agent / --id is explicit
    const sendRes = await runCli(["agent", "send", "--agent", "a-prior", "hello", "world", "--json"], host.env);
    expect(sendRes.exitCode, sendRes.stderr || sendRes.stdout).toBe(EXIT_OK);
    expect(host.receivedCommands[2]).toMatchObject({ type: "agent.send", agentId: "a-prior", text: "hello world" });

    const replyRes = await runCli(["agent", "reply", "--id", "q-42", "yes", "go", "ahead", "--json"], host.env);
    expect(replyRes.exitCode, replyRes.stderr || replyRes.stdout).toBe(EXIT_OK);
    expect(host.receivedCommands[3]).toMatchObject({ type: "agent.reply", questionId: "q-42", reply: "yes go ahead" });

    const replyAliasRes = await runCli(["agent", "reply", "q-43", "--answer", "confirmed", "--json"], host.env);
    expect(replyAliasRes.exitCode, replyAliasRes.stderr || replyAliasRes.stdout).toBe(EXIT_OK);
    expect(host.receivedCommands[4]).toMatchObject({ type: "agent.reply", questionId: "q-43", reply: "confirmed" });

    // 5. Fuzzy flag suggestion on typo
    const typoRes = await runCli(["agent", "report", "--statuz", "done", "--summary", "hi", "--json"], host.env);
    expect(typoRes.exitCode).toBe(EXIT_USAGE);
    const typoErr = JSON.parse(typoRes.stdout).error;
    expect(typoErr.code).toBe("unknown_flag");
    expect(typoErr.message).toContain('Did you mean "--status"');
    expect(typoErr.hint).toContain("Valid flags:");

    // 6. parseArgv allows `--`-prefixed values for known VALUE_FLAGS when next is not a known flag, keeping `--` clean
    const parsedPrefixed = parseArgv(["agent", "report", "--summary", "--fixed race condition", "--json"]);
    expect(parsedPrefixed.flags.get("summary")).toEqual(["--fixed race condition"]);
    expect(parsedPrefixed.flags.get("json")).toEqual([true]);

    const parsedTerminator = parseArgv(["agent", "send", "a-1", "--", "--literal-positional"]);
    expect(parsedTerminator.positionals).toEqual(["agent", "send", "a-1", "--literal-positional"]);
  });

  it("assignment apply --wait and agent delegate --wait dispatch and await settlement in one single call", async () => {
    let phase: "apply" | "delegate" = "apply";
    const asgnApply = makeAssignment({ id: "asgn-apply-1", coordinationId: "cord-w1", status: "running" });
    const asgnDel = makeAssignment({ id: "asgn-del-1", coordinationId: "cord-w2", status: "running" });

    const host = await startMockOrchestrationHost({
      getSnapshot: () =>
        makeSnapshot({
          seq: 50,
          assignments: phase === "apply" ? [asgnApply] : [asgnDel],
        }),
      onCommand: (body) => {
        if (body.type === "assignment.apply") {
          return { coordinationId: "cord-w1", count: "1", assignmentIds: "asgn-apply-1" };
        }
        return { assignmentId: "asgn-del-1", coordinationId: "cord-w2", agentId: "a-worker-1", status: "running" };
      },
    });

    // 1. Invalid --wait-mode fails fast BEFORE sending assignment.apply
    const badMode = await runCli(
      [
        "assignment",
        "apply",
        "--input",
        JSON.stringify({ nodes: [{ key: "n1", objective: "Do work" }] }),
        "--wait",
        "--wait-mode",
        "bogus",
        "--json",
      ],
      host.env,
    );
    expect(badMode.exitCode).toBe(EXIT_USAGE);
    expect(host.receivedCommands).toHaveLength(0);

    // 2. assignment apply --wait settles via SSE and embeds inline latestReport in data.wait
    const applyPromise = runCli(
      [
        "assignment",
        "apply",
        "--input",
        JSON.stringify({ nodes: [{ key: "n1", objective: "Do work" }] }),
        "--wait",
        "--timeout",
        "5s",
        "--json",
      ],
      host.env,
    );
    await host.waitForSseCount(1);
    host.emitEvent({
      seq: 51,
      type: "report.created",
      report: {
        id: "rpt-apply-1",
        agentId: "a-worker-1",
        turnId: null,
        coordinationId: "cord-w1",
        assignmentId: "asgn-apply-1",
        status: "done",
        summary: "Applied and verified",
        findings: [],
        artifacts: [],
        nextAction: null,
        createdAt: 500,
      },
    });
    host.emitEvent({
      seq: 52,
      type: "assignment.upserted",
      assignment: { ...asgnApply, status: "completed", latestReportId: "rpt-apply-1" },
    });
    const applyRes = await applyPromise;
    expect(applyRes.exitCode, applyRes.stderr || applyRes.stdout).toBe(EXIT_OK);
    const applyData = JSON.parse(applyRes.stdout).data;
    expect(applyData.coordinationId).toBe("cord-w1");
    expect(applyData.wait.wakeReason).toBe("settled");
    expect(applyData.wait.assignments["asgn-apply-1"].latestReport).toMatchObject({
      id: "rpt-apply-1",
      status: "done",
      summary: "Applied and verified",
    });

    // 3. agent delegate --wait settles in one call
    phase = "delegate";
    const delPromise = runCli(
      [
        "agent",
        "delegate",
        "--workspace",
        "w-main",
        "--title",
        "Quick audit",
        "--objective",
        "Audit utils",
        "--wait",
        "--timeout",
        "5s",
        "--json",
      ],
      host.env,
    );
    await host.waitForSseCount(2);
    host.emitEvent({
      seq: 53,
      type: "report.created",
      report: {
        id: "rpt-del-1",
        agentId: "a-worker-1",
        turnId: null,
        coordinationId: "cord-w2",
        assignmentId: "asgn-del-1",
        status: "done",
        summary: "Audit clean",
        findings: [],
        artifacts: [],
        nextAction: null,
        createdAt: 510,
      },
    });
    host.emitEvent({
      seq: 54,
      type: "assignment.upserted",
      assignment: { ...asgnDel, status: "completed", latestReportId: "rpt-del-1" },
    });
    const delRes = await delPromise;
    expect(delRes.exitCode, delRes.stderr || delRes.stdout).toBe(EXIT_OK);
    const delData = JSON.parse(delRes.stdout).data;
    expect(host.receivedCommands.map((c) => c.wakeParent)).toEqual([undefined, undefined]);
    expect(delData.assignmentId).toBe("asgn-del-1");
    const silent = await runCli(["agent", "delegate", "Silent", "--no-wake", "--json"], host.env);
    expect(silent.exitCode, silent.stderr).toBe(EXIT_OK);
    expect(host.receivedCommands.at(-1)?.wakeParent).toBeUndefined();
    expect(delData.wait.wakeReason).toBe("settled");
    expect(delData.wait.assignments["asgn-del-1"].latestReport).toMatchObject({
      id: "rpt-del-1",
      summary: "Audit clean",
    });
  });

  it("assignment retry forwards overrides + --wait, and agent handoff supports --wait", async () => {
    const asgnRetry = makeAssignment({ id: "asgn-r1", coordinationId: "cord-r1", status: "running" });
    const handoffAgent = makeAgent({ id: "a-handoff-1", state: "running" });
    const host = await startMockOrchestrationHost({
      getSnapshot: () =>
        makeSnapshot({
          seq: 60,
          agents: [makeAgent({ id: "a-coord", state: "idle" }), handoffAgent],
          assignments: [asgnRetry],
        }),
      onCommand: (body) => {
        if (body.type === "assignment.retry") {
          return { assignmentId: "asgn-r1", agentId: "a-worker-2", status: "running", executor: "codex" };
        }
        return { agentId: "a-handoff-1", turnId: "t-1" };
      },
    });

    // 1. assignment retry with fallback overrides + --wait
    const retryPromise = runCli(
      [
        "assignment",
        "retry",
        "asgn-r1",
        "--executor",
        "codex",
        "--model",
        "gpt-6.1-terra",
        "--effort",
        "low",
        "--objective",
        "Revised retry objective",
        "--wait",
        "--timeout",
        "5s",
        "--json",
      ],
      host.env,
    );
    await host.waitForSseCount(1);
    host.emitEvent({
      seq: 61,
      type: "assignment.upserted",
      assignment: { ...asgnRetry, status: "completed" },
    });
    const retryRes = await retryPromise;
    expect(retryRes.exitCode, retryRes.stderr || retryRes.stdout).toBe(EXIT_OK);
    expect(host.receivedCommands[0]).toMatchObject({
      type: "assignment.retry",
      assignmentId: "asgn-r1",
      executor: "codex",
      model: "gpt-6.1-terra",
      effort: "low",
      objective: "Revised retry objective",
    });
    expect(JSON.parse(retryRes.stdout).data.wait.wakeReason).toBe("settled");

    // 2. agent handoff --wait blocks until target agent settles
    const handoffPromise = runCli(
      [
        "agent",
        "handoff",
        "--workspace",
        "w-main",
        "--summary",
        "Continue refactor",
        "--wait",
        "--timeout",
        "5s",
        "--json",
      ],
      host.env,
    );
    await host.waitForSseCount(2);
    host.emitEvent({
      seq: 62,
      type: "agent.upserted",
      agent: { ...handoffAgent, state: "idle" },
    });
    const handoffRes = await handoffPromise;
    expect(handoffRes.exitCode, handoffRes.stderr || handoffRes.stdout).toBe(EXIT_OK);
    expect(JSON.parse(handoffRes.stdout).data).toMatchObject({
      agentId: "a-handoff-1",
      wait: { timedOut: false, wakeReason: "settled", state: "idle" },
    });
  });

  it("supports assignment update, diff/conflicts/merge/cleanup, cancel --cleanup-worktree, apply --max-concurrency, handoff --new-worktree, and same-executor agent switch without --executor", async () => {
    const wtAsgn = makeAssignment({
      id: "asgn-wt",
      coordinationId: "cord-wt",
      targetWorkspaceId: "w-wt",
      originWorkspaceId: "w-main",
      scope: "sibling-worktree",
      status: "completed",
    });
    const host = await startMockOrchestrationHost({
      getSnapshot: () =>
        makeSnapshot({
          seq: 70,
          workspaces: [
            makeSnapshot().workspaces[0]!,
            {
              ...makeSnapshot().workspaces[0]!,
              id: "w-wt",
              name: "feat-x",
              path: "/repo-wt",
              branch: "feat/x",
              primary: false,
              worktree: true,
              originWorkspaceId: "w-main",
            },
          ],
          agents: [makeAgent({ id: "a-coord", executor: "codex", state: "idle" })],
          assignments: [wtAsgn],
        }),
      onAgentContext: () => ({
        body: {
          hostId: "h-1",
          hostName: "Test Host",
          projectId: "p-1",
          projectName: "Repo",
          workspaceId: "w-main",
          workspaceName: "main",
          workspacePath: "/repo",
          branch: "main",
          repoKey: fixtureRepoKey,
          agentId: "a-coord",
          title: "Coord",
          executor: "codex",
          model: "gpt-6.1-terra",
          effort: "low",
          permissionMode: "auto",
          state: "idle",
          attention: null,
          adoption: null,
          access: { depth: 0, permissionMode: "auto", allowedPeerHostIds: [], readOnly: false },
          assignment: null,
          latestReport: null,
        },
      }),
      onCommand: (body) => {
        if (body.type === "assignment.update") return { assignmentId: "asgn-wt", status: "pending_gate" };
        if (body.type === "assignment.cancel") return { cancelledCount: "1", cleanedWorktrees: "1" };
        if (body.type === "assignment.apply") return { coordinationId: "cord-mc", count: "1", assignmentIds: "asgn-1" };
        if (body.type === "worktree.merge") return { merged: "true" };
        if (body.type === "worktree.remove") return { removed: "true" };
        if (body.type === "agent.handoff") return { agentId: "a-h2", workspaceId: "w-h2", branch: "feat/handoff" };
        if (body.type === "agent.switchExecutor")
          return { agentId: "a-coord", executor: "codex", mode: "same_executor" };
        return { ok: "true" };
      },
    });

    // 1. assignment update
    const upd = await runCli(
      ["assignment", "update", "asgn-wt", "--title", "Updated", "--gate", "human", "--timeout-sec", "120", "--json"],
      host.env,
    );
    expect(upd.exitCode, upd.stderr).toBe(EXIT_OK);
    expect(host.receivedCommands[0]).toMatchObject({
      type: "assignment.update",
      assignmentId: "asgn-wt",
      title: "Updated",
      gate: "human",
      timeoutSec: 120,
    });

    // 2. assignment diff, conflicts, merge, cleanup
    const diffRes = await runCli(["assignment", "diff", "asgn-wt", "--stat", "--json"], host.env);
    expect(diffRes.exitCode, diffRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(diffRes.stdout).data.stat).toContain("1 file changed");

    const confRes = await runCli(["assignment", "conflicts", "asgn-wt", "--json"], host.env);
    expect(confRes.exitCode, confRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(confRes.stdout).data.clean).toBe(true);

    const mergeRes = await runCli(
      ["assignment", "merge", "asgn-wt", "--strategy", "squash", "--delete-worktree", "--json"],
      host.env,
    );
    expect(mergeRes.exitCode, mergeRes.stderr).toBe(EXIT_OK);
    expect(host.receivedCommands[1]).toMatchObject({
      type: "worktree.merge",
      sourceWorkspaceId: "w-wt",
      targetWorkspaceId: "w-main",
      strategy: "squash",
      deleteSource: true,
    });

    const cleanupRes = await runCli(["assignment", "cleanup", "asgn-wt", "--json"], host.env);
    expect(cleanupRes.exitCode, cleanupRes.stderr).toBe(EXIT_OK);
    expect(host.receivedCommands[2]).toMatchObject({
      type: "worktree.remove",
      workspaceId: "w-wt",
      deleteBranch: true,
    });

    // 3. assignment cancel --cleanup-worktree
    const cancelRes = await runCli(["assignment", "cancel", "asgn-wt", "--cleanup-worktree", "--json"], host.env);
    expect(cancelRes.exitCode, cancelRes.stderr).toBe(EXIT_OK);
    expect(host.receivedCommands[3]).toMatchObject({ type: "assignment.cancel", cleanupWorktree: true });

    // 4. assignment apply --max-concurrency
    const applyRes = await runCli(
      [
        "assignment",
        "apply",
        "--max-concurrency",
        "2",
        "--input",
        JSON.stringify([{ key: "a", title: "Step A", objective: "Run A", timeoutSec: 90 }]),
        "--json",
      ],
      host.env,
    );
    expect(applyRes.exitCode, applyRes.stderr).toBe(EXIT_OK);
    expect(host.receivedCommands[4]).toMatchObject({ type: "assignment.apply", maxConcurrency: 2 });

    // 5. agent handoff --new-worktree
    const handoffRes = await runCli(
      [
        "agent",
        "handoff",
        "--workspace",
        "w-main",
        "--new-worktree",
        "feat/handoff",
        "--summary",
        "Split work",
        "--json",
      ],
      host.env,
    );
    expect(handoffRes.exitCode, handoffRes.stderr).toBe(EXIT_OK);
    expect(host.receivedCommands[5]).toMatchObject({
      type: "agent.handoff",
      createWorktree: expect.objectContaining({ branch: "feat/handoff" }),
    });

    // 6. agent switch without --executor resolves current executor automatically
    const switchRes = await runCli(["agent", "switch", "a-coord", "--effort", "high", "--json"], host.env);
    expect(switchRes.exitCode, switchRes.stderr).toBe(EXIT_OK);
    expect(host.receivedCommands[6]).toMatchObject({
      type: "agent.switchExecutor",
      agentId: "a-coord",
      executor: "codex",
      effort: "high",
    });
  });
});

describe("progressive orchestration results", () => {
  it("bounds lists without silently changing old JSON, supports exact scope, and keeps status cheap to read", async () => {
    const agents = Array.from({ length: 107 }, (_, i) =>
      makeAgent({
        id: `a-${i}`,
        updatedAt: i,
        title: `test\n${"文".repeat(100)}`,
        attention: i === 55 ? "approval" : null,
      }),
    );
    const snap = makeSnapshot({ agents });
    const { env, receivedCommands } = await startMockOrchestrationHost({ getSnapshot: () => snap });
    const old = await runCli(["agent", "list", "--json"], env);
    expect(JSON.parse(old.stdout).data).toHaveLength(107);
    const v2 = { ...env, RAMULUS_CLI_OUTPUT_VERSION: "2" };
    const brief = await runCli(["agent", "list", "--workspace", "current", "--json"], v2);
    expect(brief.exitCode, brief.stdout).toBe(0);
    const r = JSON.parse(brief.stdout);
    expect(r).toMatchObject({ viewVersion: 2, data: { scope: "current", total: 107, truncated: true } });
    expect(r.data.items).toHaveLength(10);
    expect(r.data.items[0].id).toBe("a-55");
    expect(Buffer.byteLength(brief.stdout)).toBeLessThan(4096);
    const full = await runCli(["agent", "list", "--json", "--full"], v2);
    expect(full.stdout).toBe(old.stdout);
    const q = await runCli(["agent", "list", "--limit", "2", "-q"], env);
    expect(q.stdout).toBe("a-55\na-106\n");
    const stats = await runCli(["status", "--json", "--output-version", "2"], env);
    expect(JSON.parse(stats.stdout).data).toMatchObject({ attention: 1, running: 107 });
    expect(Buffer.byteLength(stats.stdout)).toBeLessThan(1024);
    const first = snap.workspaces[0];
    if (!first) throw Error("fixture");
    snap.workspaces.push({ ...first, id: "w-other" });
    const ambiguity = await runCli(["agent", "list", "--workspace", "branch:main", "--json"], env);
    expect(JSON.parse(ambiguity.stdout).error).toMatchObject({
      code: "ambiguous_workspace",
      detail: { candidates: ["w-main", "w-other"] },
    });
    expect(receivedCommands).toHaveLength(0);
  });
  it("keeps binding defaults, IDs, wait state, and only suggests a read after acceptance", async () => {
    const { env, receivedCommands } = await startMockOrchestrationHost({
      getSnapshot: () => makeSnapshot(),
      onCommand: () => ({ assignmentId: "asgn-new", agentId: "a-child" }),
    });
    const result = await runCli(
      ["agent", "delegate", "Review login", "--permission-mode", "read-only", "--json", "--output-version", "2"],
      env,
    );
    expect(result.exitCode, result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      viewVersion: 2,
      data: { next: ["assignment", "wait", "asgn-new"] },
      receipt: { status: "accepted", commandId: expect.any(String) },
    });
    expect(receivedCommands).toHaveLength(1);
    expect(receivedCommands[0]).toMatchObject({
      targetWorkspaceId: "w-main",
      title: "Review login",
      context: { objective: "Review login" },
    });
    const wait = await runCli(["agent", "wait", "a-coord", "--json", "--output-version", "2"], env);
    expect(JSON.parse(wait.stdout).data).toMatchObject({
      wakeReason: "settled",
      items: [{ id: "a-coord", status: "idle" }],
    });
  });
});
