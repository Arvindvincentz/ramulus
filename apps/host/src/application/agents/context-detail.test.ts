import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentContextDetail, Command, defaultPermissionPrefs, Routes } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_AUTHOR_NAME: "Ramulus Test",
      GIT_AUTHOR_EMAIL: "test@ramulus.local",
      GIT_COMMITTER_NAME: "Ramulus Test",
      GIT_COMMITTER_EMAIL: "test@ramulus.local",
    },
    encoding: "utf8",
  });
}

function initRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Ramulus Test"]);
  git(dir, ["config", "user.email", "test@ramulus.local"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "init"]);
}

describe("AgentContextDetail service & GET /api/agents/:id/context-detail", () => {
  async function bootFixture() {
    const root = mkdtempSync(join(tmpdir(), "ramulus-ctx-detail-"));
    const home = join(root, "home");
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");

    initRepo(repoA, {
      "AGENTS.md": "# Repo A Guidelines\nAlways validate inputs at the boundary and keep SQLite transactions atomic.\n",
      "src/engine.ts": `${"// line of code\n".repeat(120)}export const ready = true;\n`,
    });
    initRepo(repoB, {
      "README.md": "# Repo B\nIsolated workspace for negative auth boundary checks.\n",
    });

    const codex = createControlledAdapter("codex");
    const claude = createControlledAdapter("claude");
    const host = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        home,
        dataDir: join(home, "host"),
        personalDir: join(home, "personal"),
        hostName: "Context Test Host",
        webDist: null,
      },
      { adapters: [codex, claude], probeOnStart: false },
    );
    await host.executors.refresh();
    const app = createApp(host);

    cleanups.push(async () => {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    });

    const send = (input: z.input<typeof Command>) => executeCommand(host, Command.parse(input));
    const wsA = await send({
      type: "workspace.add",
      commandId: "ctx-ws-a",
      path: repoA,
      name: "repo-a",
      projectId: null,
    });
    const wsB = await send({
      type: "workspace.add",
      commandId: "ctx-ws-b",
      path: repoB,
      name: "repo-b",
      projectId: null,
    });

    const auth = { authorization: `Bearer ${host.token}` };
    const appFetch = (path: string, init: RequestInit = {}) =>
      Promise.resolve(
        app.fetch(new Request(`http://127.0.0.1:4317${path}`, init), {
          incoming: { socket: { remoteAddress: "127.0.0.1" } },
        }),
      );
    return {
      host,
      app,
      appFetch,
      auth,
      send,
      wsAId: wsA.result?.workspaceId ?? "",
      wsBId: wsB.result?.workspaceId ?? "",
      repoA,
    };
  }

  it("attributes L1 occupancy, post-compaction buckets, L2 instruction sources, drift, capabilities, timeline, and top consumers", async () => {
    const { host, app, auth, send, wsAId } = await bootFixture();

    // Seed workspace-scoped Library instruction & MCP server before creating the Agent.
    const instAdded = await send({
      type: "library.add",
      commandId: "ctx-lib-inst",
      resource: {
        kind: "instruction",
        name: "Security Checklist",
        text: "Never print credentials or access tokens in logs or error payloads.",
        order: 10,
      },
      targets: [{ executor: "codex", workspaceId: wsAId }],
    });
    const instEntryId = instAdded.result?.entryId ?? "";
    expect(instEntryId).toBeTruthy();

    await send({
      type: "library.add",
      commandId: "ctx-lib-mcp",
      resource: {
        kind: "mcp",
        name: "docs-search",
        server: {
          transport: "stdio",
          command: "node",
          args: ["-e", "process.exit(0)"],
          env: [],
        },
      },
      targets: [{ executor: "codex", workspaceId: wsAId }],
    });

    const created = await send({
      type: "agent.create",
      commandId: "ctx-agent-1",
      workspaceId: wsAId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Inspect engine startup before compaction.",
      mentions: [],
    });
    const agentId = created.result?.agentId ?? "";
    expect(agentId).toBeTruthy();

    // Enrich inside an authoritative Repo.write transaction with compaction, turn 2, file mention, tool output, and turn_usage rows.
    const existingTurns = host.repo.turns(agentId);
    const t1Id = existingTurns[0]?.id ?? "turn-ctx-1";
    const t2Id = "turn-ctx-2";
    const now = Date.now();
    host.repo.write(() => {
      if (!existingTurns[0]) {
        host.repo.saveTurn({
          id: t1Id,
          agentId,
          index: 1,
          status: "completed",
          startedAt: now - 120_000,
          endedAt: now - 90_000,
          message: null,
        });
      }
      host.repo.saveTurn({
        id: t2Id,
        agentId,
        index: 2,
        status: "completed",
        startedAt: now - 60_000,
        endedAt: now - 15_000,
        message: null,
      });

      host.repo.saveItem({
        id: "item-cmp1",
        agentId,
        turnId: t1Id,
        order: 99,
        createdAt: now - 95_000,
        kind: "note",
        text: "Context compacted (64000 → 18500 tokens)",
      });
      host.repo.saveItem({
        id: "item-u2",
        agentId,
        turnId: t2Id,
        order: 0,
        createdAt: now - 60_000,
        kind: "user_message",
        text: "Audit src/engine.ts and verify output boundaries.",
        mentions: [{ kind: "file", ref: "src/engine.ts", label: "src/engine.ts" }],
      });
      host.repo.saveItem({
        id: "item-tool2",
        agentId,
        turnId: t2Id,
        order: 1,
        createdAt: now - 45_000,
        kind: "tool_call",
        callId: "call-tool2",
        toolKind: "execute",
        title: "pnpm vitest run context-detail",
        input: { command: "pnpm vitest run context-detail" },
        output: `${"PASS test case line\n".repeat(160)}All tests green.`,
        outputTruncated: true,
        outputTotalBytes: 24_576,
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      });

      host.repo.saveTurnUsage(t1Id, agentId, {
        turnId: t1Id,
        agentId,
        executor: "codex",
        model: "gpt-5",
        inputTokens: 64_000,
        outputTokens: 1_800,
        cacheReadTokens: 48_000,
        cacheWriteTokens: 0,
        contextWindow: 200_000,
        costUsd: 0.042,
        updatedAt: now - 120_000,
      });
      host.repo.saveTurnUsage(t2Id, agentId, {
        turnId: t2Id,
        agentId,
        executor: "codex",
        model: "gpt-5",
        inputTokens: 28_400,
        outputTokens: 1_100,
        cacheReadTokens: 21_300,
        cacheWriteTokens: 0,
        contextWindow: 200_000,
        costUsd: 0.019,
        updatedAt: now - 40_000,
      });
      const current = host.repo.agent(agentId);
      if (current) {
        host.repo.saveAgent({
          ...current,
          lastContextUsage: {
            contextTokens: 28_400,
            inputTokens: 28_400,
            outputTokens: 1_100,
            cacheReadTokens: 21_300,
            contextWindow: 200_000,
            costUsd: 0.019,
            breakdownAvailable: true,
            updatedAt: now,
          },
        });
      }
    });

    // Unauthenticated request must fail closed with 401
    const unauthRes = await app.request(Routes.agentContextDetail(agentId));
    expect(unauthRes.status).toBe(401);

    const res1 = await app.request(Routes.agentContextDetail(agentId), { headers: auth });
    expect(res1.status).toBe(200);
    const detail = AgentContextDetail.parse(await res1.json());

    // L1 accounting
    expect(detail.isBuiltInExecutor).toBe(false);
    expect(detail.snapshotDrifted).toBe(false);
    expect(detail.accounting.windowUsed).toBe(28_400);
    expect(detail.accounting.contextWindow).toBe(200_000);
    expect(detail.accounting.cacheHitRatio).toBeCloseTo(21_300 / 28_400, 3);
    expect(detail.accounting.totalCostUsd).toBeCloseTo(0.061, 4);
    expect(detail.accounting.turnCount).toBe(2);
    expect(detail.accounting.compactionCount).toBe(1);
    expect(detail.accounting.segments.instructionsTokens).toBeGreaterThan(0);
    expect(detail.accounting.segments.toolOutputsTokens).toBeGreaterThan(0);
    expect(detail.accounting.segments.externalRuntimeTokens).toBeGreaterThan(0);

    // L2 startup rules & guidance (including bounded sanitized previews)
    expect(detail.instructionSources.some((s) => s.kind === "l0_guidance" && Boolean(s.preview))).toBe(true);
    const agentsMd = detail.instructionSources.find((s) => s.kind === "workspace_file" && s.relPath === "AGENTS.md");
    expect(agentsMd).toBeDefined();
    expect(agentsMd?.tokens).toBeGreaterThan(0);
    expect(agentsMd?.preview).toContain("Repo A Guidelines");
    expect(
      detail.instructionSources.some(
        (s) => s.kind === "library_workspace" && s.label === "Security Checklist" && Boolean(s.preview),
      ),
    ).toBe(true);

    // L2 capabilities
    expect(detail.capabilities.builtinRouterEnabled).toBe(true);
    expect(detail.capabilities.builtinSkillsCount).toBeGreaterThan(0);
    expect((detail.capabilities.builtinSkillDetails ?? []).length).toBe(detail.capabilities.builtinSkillsCount);
    expect(detail.capabilities.mcpServers.some((m) => m.name === "docs-search" && m.transport === "stdio")).toBe(true);

    // L2 timeline & top consumers
    expect(detail.timeline).toHaveLength(2);
    expect(detail.timeline[0]?.compacted).toBe(true);
    expect(detail.timeline[1]?.inputTokens).toBe(28_400);
    const toolConsumer = detail.topConsumers.find((c) => c.kind === "tool_output");
    expect(toolConsumer?.spilledBytes).toBe(24_576);
    expect(toolConsumer?.turnIndex).toBe(2);
    const fileConsumer = detail.topConsumers.find((c) => c.kind === "file_mention");
    expect(fileConsumer?.relPath).toBe("src/engine.ts");

    // Mutate Library instruction after session creation -> snapshotDrifted must flip to true
    await send({
      type: "library.update",
      commandId: "ctx-lib-inst-v2",
      entryId: instEntryId,
      revision: 1,
      resource: {
        kind: "instruction",
        name: "Security Checklist",
        text: "Never print credentials, tokens, or private keys; always enforce fail-closed auth.",
        order: 10,
      },
    });
    const res2 = await app.request(Routes.agentContextDetail(agentId), { headers: auth });
    expect(res2.status).toBe(200);
    const detailAfterEdit = AgentContextDetail.parse(await res2.json());
    expect(detailAfterEdit.snapshotDrifted).toBe(true);
  });

  it("disconnects built-in ramulus from Host snapshots, discovers .claude/rules, and enforces negative auth boundaries", async () => {
    const { host, appFetch, auth, send, wsAId, wsBId } = await bootFixture();

    // Built-in ramulus harness must never be auto-registered or exposed in Host snapshots
    expect(host.snapshot().executors.some((e) => e.id === "ramulus" || e.kind === "builtin")).toBe(false);

    const agentACreated = await send({
      type: "agent.create",
      commandId: "ctx-agent-codex-a",
      workspaceId: wsAId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Verify external executor context attribution.",
      mentions: [],
    });
    const agentAId = agentACreated.result?.agentId ?? "";

    const other = await send({
      type: "agent.create",
      commandId: "ctx-agent-other",
      workspaceId: wsBId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Check isolation in repo B.",
      mentions: [],
    });
    const agentBId = other.result?.agentId ?? "";

    host.repo.write(() => {
      const current = host.repo.agent(agentAId);
      if (current) {
        host.repo.saveAgent({
          ...current,
          lastContextUsage: {
            contextTokens: 4_000,
            inputTokens: 4_000,
            outputTokens: 300,
            contextWindow: 128_000,
            breakdownAvailable: true,
            updatedAt: Date.now(),
          },
        });
      }
    });

    const codexRes = await appFetch(Routes.agentContextDetail(agentAId), { headers: auth });
    expect(codexRes.status).toBe(200);
    const codexDetail = AgentContextDetail.parse(await codexRes.json());
    expect(codexDetail.isBuiltInExecutor).toBe(false);
    expect(codexDetail.instructionDelivery).toBe("native_system_append");
    const segs = codexDetail.accounting.segments;
    expect(
      segs.instructionsTokens +
        segs.carriedContextTokens +
        segs.conversationTokens +
        segs.toolOutputsTokens +
        segs.externalRuntimeTokens,
    ).toBe(codexDetail.accounting.windowUsed);

    // Claude agent discovers `.claude/rules/*.md` workspace files and reports native_system_append delivery.
    mkdirSync(join(host.repo.workspace(wsAId)?.path ?? "", ".claude", "rules"), { recursive: true });
    writeFileSync(
      join(host.repo.workspace(wsAId)?.path ?? "", ".claude", "rules", "security.md"),
      "# Security Rule\nNever log bearer tokens.\n",
      "utf8",
    );
    const claudeCreated = await send({
      type: "agent.create",
      commandId: "ctx-agent-claude-rules",
      workspaceId: wsAId,
      executor: "claude",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Check Claude workspace rules discovery.",
      mentions: [],
    });
    const claudeId = claudeCreated.result?.agentId ?? "";
    const claudeRes = await appFetch(Routes.agentContextDetail(claudeId), { headers: auth });
    expect(claudeRes.status).toBe(200);
    const claudeDetail = AgentContextDetail.parse(await claudeRes.json());
    expect(claudeDetail.instructionDelivery).toBe("native_system_append");
    expect(claudeDetail.instructionSources.some((s) => s.relPath === ".claude/rules/security.md")).toBe(true);

    // Negative boundary 1: nonexistent agent -> 404
    const missingRes = await appFetch(Routes.agentContextDetail("a-does-not-exist"), { headers: auth });
    expect(missingRes.status).toBe(404);

    // Negative boundary 2: out-of-scope Ramulus-Agent token from workspace B -> 403 under current_project, 200 under all_projects
    const agentBToken = host.agentAccess.issueSessionToken(agentBId);
    host.repo.write(() =>
      host.repo.savePermissionSettings({ ...defaultPermissionPrefs(), agentProjectScope: "current_project" }),
    );
    const forbiddenRes = await appFetch(Routes.agentContextDetail(agentAId), {
      headers: { Authorization: `Ramulus-Agent ${agentBToken}` },
    });
    expect(forbiddenRes.status).toBe(403);
    const forbiddenBody = (await forbiddenRes.json()) as { error?: { code?: string } | string };
    const errCode = typeof forbiddenBody.error === "string" ? forbiddenBody.error : forbiddenBody.error?.code;
    expect(errCode).toBe("agent_scope_forbidden");

    host.repo.write(() =>
      host.repo.savePermissionSettings({ ...defaultPermissionPrefs(), agentProjectScope: "all_projects" }),
    );
    const crossAllowedRes = await appFetch(Routes.agentContextDetail(agentAId), {
      headers: { Authorization: `Ramulus-Agent ${agentBToken}` },
    });
    expect(crossAllowedRes.status).toBe(200);

    // Same-workspace Ramulus-Agent token -> 200
    const agentAToken = host.agentAccess.issueSessionToken(agentAId);
    const allowedRes = await appFetch(Routes.agentContextDetail(agentAId), {
      headers: { Authorization: `Ramulus-Agent ${agentAToken}` },
    });
    expect(allowedRes.status).toBe(200);
  });
});
