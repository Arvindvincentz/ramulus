import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderMemoryFrontmatter } from "@ramulus/companion";
import { Command, CompanionRoutes, Routes } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { type ControlledAdapter, createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";

describe("Stage 2 Companion Subsystems (M2A)", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  async function setup(opts: { adapters?: ControlledAdapter[]; now?: () => number; wakeCoalesceMs?: number } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-companion-stage2-"));
    const adapter = opts.adapters?.[0] ?? createControlledAdapter("claude");
    const host = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        companionsDir: join(dir, "companions"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Stage2 Test Mac",
      },
      {
        adapters: [adapter],
        probeOnStart: false,
        runtime: {
          ...(opts.now ? { now: opts.now } : {}),
        },
      },
    );
    await host.executors.refresh();
    const app = createApp(host);
    const agentApp = createApp(host, { agentSocket: true });
    const operatorHeaders = {
      authorization: `Bearer ${host.token}`,
      "content-type": "application/json",
    };

    cleanups.push(async () => {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const cmd = (type: Parameters<typeof executeCommand>[1]["type"], payload: Record<string, unknown>, id?: string) =>
      executeCommand(
        host,
        Command.parse({
          type,
          commandId: id ?? `cmd-${Math.random().toString(36).slice(2)}-${Date.now()}`,
          ...payload,
        }),
      );

    const http = (path: string, init: RequestInit = {}) =>
      app.request(path, {
        ...init,
        headers: {
          ...operatorHeaders,
          ...(init.headers ?? {}),
        },
      });

    return { dir, host, app, agentApp, adapter, cmd, http, operatorHeaders };
  }

  it("enforces secret scanning on memory.write, clean 3-tier Markdown frontmatter, L1 4 KiB budget, passive access stats, and symlink containment", async () => {
    const { dir, host, cmd, http } = await setup();
    const primaryId = host.snapshot().primaryCompanionId!;
    const companionDir = join(dir, "companions", "ramulus");

    // 1. Secret scanner blocks API keys/tokens in companion.memory.write
    const badMem = await cmd("companion.memory.write", {
      companionId: primaryId,
      tier: "warm",
      topic: "auth",
      content:
        "Production Stripe key is sk-live-1234567890abcdefghijklmnop and token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    });
    expect(badMem.status).toBe("rejected");
    expect(badMem.error?.code).toBe("secret_rejected");

    // 2. Write clean warm topic file (zero HTML comments) + auto-index in MEMORY.md
    const w1 = await cmd("companion.memory.write", {
      companionId: primaryId,
      tier: "warm",
      topic: "deploy",
      title: "Deploy Policy",
      content: "- Always deploy Ramulus backend releases on Tuesday mornings after running smoke checks.",
      indexSummary: "Tuesday morning deploy checks",
    });
    expect(w1.status).toBe("accepted");
    const deployPath = join(companionDir, "memory", "deploy.md");
    expect(existsSync(deployPath)).toBe(true);
    const rawDeploy = readFileSync(deployPath, "utf8");
    expect(rawDeploy).not.toContain("<!-- id:");
    expect(rawDeploy).toContain("title: Deploy Policy");
    expect(readFileSync(join(companionDir, "MEMORY.md"), "utf8")).toContain("memory/deploy.md");

    // 3. Overview & readFile increment passive SQLite companion_memory_stats without rewriting Markdown
    const mtimeBeforeRead = readFileSync(deployPath, "utf8");
    const readRes = await http(`${CompanionRoutes.companionMemoryFile(primaryId)}?path=memory/deploy.md`);
    expect(readRes.status).toBe(200);
    const readBody = (await readRes.json()) as { relPath: string; body: string; frontmatter: { title?: string } };
    expect(readBody.relPath).toBe("memory/deploy.md");
    expect(readBody.frontmatter.title).toBe("Deploy Policy");
    expect(readFileSync(deployPath, "utf8")).toBe(mtimeBeforeRead);

    const overviewRes = await http(`${CompanionRoutes.companionMemory(primaryId)}?tier=warm`);
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      files: Array<{ relPath: string; pinned: boolean; accessCount: number }>;
    };
    const deployItem = overview.files.find((f) => f.relPath === "memory/deploy.md");
    expect(deployItem).toBeDefined();
    expect(deployItem!.accessCount).toBeGreaterThanOrEqual(1);

    // 4. Pin & unpin
    const pinRes = await cmd("companion.memory.pin", {
      companionId: primaryId,
      relPath: "memory/deploy.md",
      pinned: true,
    });
    expect(pinRes.status).toBe("accepted");
    expect(pinRes.result!.pinned).toBe("true");
    expect(readFileSync(deployPath, "utf8")).toContain("pinned: true");

    // 5. L1 Hot (MEMORY.md) 4 KiB hard budget enforcement
    const overBudget = await cmd("companion.memory.write", {
      companionId: primaryId,
      tier: "hot",
      content: `# Memory\n\n${"alpha beta gamma ".repeat(300)}\n`,
    });
    expect(overBudget.status).toBe("rejected");
    expect(overBudget.error?.code).toBe("hot_budget_exceeded");

    // 6. Explicit corrections are applied immediately, with the original recoverable.
    const baseRule = { companionId: primaryId, tier: "warm", topic: "style-rule" };
    await cmd("companion.memory.write", {
      ...baseRule,
      content: "- Always run pnpm typecheck locally before committing.",
    });
    const correction = await cmd("companion.memory.write", {
      ...baseRule,
      content: "- Never run pnpm typecheck locally before committing.",
    });
    expect(correction.result?.status).toBe("applied");
    const ruleFile = join(companionDir, "memory", "style-rule.md");
    expect(readFileSync(ruleFile, "utf8")).toContain("Never run pnpm typecheck");
    await cmd("companion.memory.rollback", { companionId: primaryId, runId: correction.result!.runId });
    expect(readFileSync(ruleFile, "utf8")).toContain("Always run pnpm typecheck");

    // 7. Symlink escaping Companion workspace boundary inside memory/ is blocked on read/list
    const outsideFile = join(dir, "outside-secret.md");
    writeFileSync(outsideFile, "# Outside\n- Leaked outside note", "utf8");
    symlinkSync(outsideFile, join(companionDir, "memory", "evil.md"));
    const evilListRes = await http(CompanionRoutes.companionMemory(primaryId));
    expect(evilListRes.status).toBe(403);
    rmSync(join(companionDir, "memory", "evil.md"), { force: true });

    // 8. Delete cleans up file & MEMORY.md topic index
    const delRes = await cmd("companion.memory.delete", { companionId: primaryId, relPath: "memory/deploy.md" });
    expect(delRes.status).toBe("accepted");
    expect(existsSync(deployPath)).toBe(false);
    expect(readFileSync(join(companionDir, "MEMORY.md"), "utf8")).not.toContain("memory/deploy.md");

    // 9. Secret-tainted MEMORY.md is quarantined from L0 Guidance injection and reported via secretWarnings
    writeFileSync(
      join(companionDir, "MEMORY.md"),
      "# Memory\nToken: ghp_abcdefghijklmnopqrstuvwxyz0123456789\n",
      "utf8",
    );
    const safeHot = host.companion.sync.readSafeHotMemory(companionDir);
    expect(safeHot.secretWarning).toBeTruthy();
    expect(safeHot.content).toBeNull();
    writeFileSync(join(companionDir, "MEMORY.md"), "# Memory\n\n## Core Preferences\n- Clean preference\n", "utf8");

    // 10. Secret scanner still rejects SOUL.md secrets on sync
    writeFileSync(join(companionDir, "SOUL.md"), "# Soul\nToken: ghp_abcdefghijklmnopqrstuvwxyz0123456789\n", "utf8");
    const companionCfg = host.companion.getCompanion(primaryId)!;
    expect(() => host.companion.sync.syncWorkspace(companionCfg, host.companion.getDefaults())).toThrow(/secret/i);
  });

  it("saves overlapping rules, rejects sensitive index metadata and retires old proposals without applying stale content", async () => {
    const { host, cmd, http } = await setup();
    const companionId = host.snapshot().primaryCompanionId!;
    const input = { companionId, topic: "reports", tier: "warm" };
    const first = "- Always make a backup before sending reports.";
    const second = "- Never include passwords when sending logs, even if they make debugging easier.";
    const relPath = "memory/reports.md";
    const read = () => host.companion.memory.readFile(companionId, relPath);
    await cmd("companion.memory.write", { ...input, content: first });
    const appended = await cmd("companion.memory.write", { ...input, content: second, mode: "append" });
    expect(appended.result?.status).toBe("applied");
    const before = read();
    expect(before.body).toBe(`${first}\n\n${second}`);
    const repeat = await cmd("companion.memory.write", { ...input, content: before.body });
    expect(repeat.result?.status).toBe("noop");
    const rejected = await cmd("companion.memory.write", {
      ...input,
      content: "Changed",
      indexSummary: "Bearer abcdefghijklmnopqrstuvwxyz123456",
    });
    expect(rejected.error?.code).toBe("secret_rejected");
    expect(read().content).toBe(before.content);
    expect(JSON.stringify(host.companion.memory.overview(companionId))).not.toContain(
      "abcdefghijklmnopqrstuvwxyz123456",
    );

    const ids = { companionId, runId: "legacy-run", conflictId: "legacy-proposal" };
    host.repo.write(() =>
      host.repo.saveCompanionMemoryRun({
        companionId,
        runId: ids.runId,
        status: "needs_confirmation",
        kind: "write",
        createdAt: Date.now(),
        summary: "Old conflict",
        snapshotId: null,
        changedFiles: [],
        archivedFiles: [],
        conflicts: [
          {
            conflictId: ids.conflictId,
            kind: "contradiction",
            title: "Old conflict",
            summary: "Old conflict",
            status: "pending",
            relPath,
            existingSnippet: first,
            proposedSnippet: second,
            proposedContent: before.content,
          },
        ],
      }),
    );
    await cmd("companion.memory.write", { ...input, mode: "append", content: "- Timezone is UTC." });
    const overview = await (await http(CompanionRoutes.companionMemory(companionId))).json();
    expect(overview).toMatchObject({ pendingConflicts: [] });
    for (const view of [overview, await (await http(CompanionRoutes.companionMemoryRuns(companionId))).json()]) {
      expect(JSON.stringify(view)).not.toMatch(/needs_confirmation|proposedContent/);
    }
    const stale = await cmd("companion.memory.resolve_conflict", { ...ids, decision: "accept_proposed" });
    expect(stale.error?.code).toBe("invalid_state");
    expect(read().body).toContain("Timezone is UTC");
    const keep = await cmd("companion.memory.resolve_conflict", { ...ids, decision: "keep_existing" });
    expect(keep.result?.status).toBe("noop");
    expect(read().body).toContain("Timezone is UTC");
  });

  it("drops stale index hints on replacement and checks the whole snapshot before restoring it", async () => {
    const { dir, host, cmd } = await setup();
    const companionId = host.snapshot().primaryCompanionId!;
    const note = { companionId, topic: "morning" };
    const memory = host.companion.memory;
    const overview = () => memory.overview(companionId);
    await cmd("companion.memory.write", {
      ...note,
      content: "Use Japanese.\nShow three points.",
      indexSummary: "Use Japanese",
    });
    const forget = await cmd("companion.memory.write", { ...note, content: "Show three points." });
    expect(overview().hotContent).toContain("Show three points.");
    expect(overview().hotContent).not.toContain("Japanese");
    const { runId, snapshotId } = forget.result!;
    const folder = join(dir, "host", "state", "companions", companionId, "memory-snapshots", snapshotId!);
    rmSync(join(folder, "file-1.md"));
    const failed = await cmd("companion.memory.rollback", { companionId, runId });
    expect(failed.error?.code).toBe("not_found");
    expect(memory.readFile(companionId, "memory/morning.md").body).toBe("Show three points.");
    expect(overview().recentRuns.find((run) => run.runId === runId)?.status).toBe("applied");
    // Deleting an unindexed file used to snapshot the index too. Never replace unrelated edits.
    await cmd("companion.memory.write", { companionId, topic: "local", content: "Draft" });
    const removed = await cmd("companion.memory.delete", { companionId, relPath: "memory/local.md" });
    await cmd("companion.memory.write", { companionId, tier: "hot", mode: "append", content: "Another preference" });
    await cmd("companion.memory.rollback", { companionId, runId: removed.result!.runId });
    expect(overview().hotContent).toContain("Another preference");
    expect(memory.readFile(companionId, "memory/local.md").body).toBe("Draft");
  });

  it("executes deterministic hard-expiry sweep + silent organize + atomic memory-snapshots rollback without changing runtimeRevision", async () => {
    const clockMs = Date.UTC(2026, 11, 4, 12, 0, 0);
    const { dir, host, cmd, http } = await setup({ now: () => clockMs });
    const primaryId = host.snapshot().primaryCompanionId!;
    const companionDir = join(dir, "companions", "ramulus");

    const expiredPath = join(companionDir, "memory", "oct-deploy.md");
    const pinnedPath = join(companionDir, "memory", "audit.md");
    const activePath = join(companionDir, "memory", "cluster.md");

    writeFileSync(
      expiredPath,
      renderMemoryFrontmatter(
        { title: "Oct Deploy Window", updated: "2026-10-01", expires: "2026-10-15" },
        "- Temp deploy freeze.",
      ),
      "utf8",
    );
    writeFileSync(
      pinnedPath,
      renderMemoryFrontmatter(
        { title: "Audit Trail", updated: "2026-05-01", pinned: true, expires: "2026-06-01" },
        "- Always keep audit trail enabled.",
      ),
      "utf8",
    );
    writeFileSync(
      activePath,
      renderMemoryFrontmatter(
        { title: "Primary Cluster", updated: "2026-12-01" },
        "- Primary cluster runs in us-west-2.",
      ),
      "utf8",
    );

    const syncBefore = host.companion.sync.syncWorkspace(
      host.companion.getCompanion(primaryId)!,
      host.companion.getDefaults(),
    );
    const runtimeRevBefore = syncBefore.runtimeRevision;
    const memoryRevBefore = syncBefore.memoryRevision;

    // Run deterministic sweep (zero LLM calls!)
    const runRes = await cmd("companion.memory.organize", { companionId: primaryId, mode: "sweep" });
    expect(runRes.status).toBe("accepted");
    const runId = runRes.result!.runId!;
    const snapshotId = runRes.result!.snapshotId!;
    expect(
      existsSync(join(dir, "host", "state", "companions", primaryId, "memory-snapshots", snapshotId, "manifest.json")),
    ).toBe(true);

    // Expired non-pinned file archived to .archive/2026-12.md; pinned & active files preserved!
    expect(existsSync(expiredPath)).toBe(false);
    expect(existsSync(pinnedPath)).toBe(true);
    expect(existsSync(activePath)).toBe(true);
    const archivePath = join(companionDir, "memory", ".archive", "2026-12.md");
    expect(existsSync(archivePath)).toBe(true);
    expect(readFileSync(archivePath, "utf8")).toContain("Temp deploy freeze.");

    // Split revision invariant: memoryRevision changed, runtimeRevision stayed IDENTICAL!
    const afterOrganize = host.companion.getCompanion(primaryId)!;
    expect(afterOrganize.runtimeRevision).toBe(runtimeRevBefore);
    expect(afterOrganize.memoryRevision).not.toBe(memoryRevBefore);

    // Expired pinned notes stay put without creating a confirmation task.
    const runsRes = await http(CompanionRoutes.companionMemoryRuns(primaryId));
    expect(runsRes.status).toBe(200);
    const runs = (await runsRes.json()) as Array<{
      runId: string;
      status: string;
      snapshotId: string | null;
      conflicts: Array<{ kind: string; relPath: string }>;
    }>;
    const foundRun = runs.find((r) => r.runId === runId);
    expect(foundRun?.status).toBe("applied");
    expect(foundRun?.conflicts).toEqual([]);

    // 1-click Rollback restores expired file cleanly and preserves runtimeRevision
    const rbRes = await cmd("companion.memory.rollback", { companionId: primaryId, runId });
    expect(rbRes.status).toBe("accepted");
    expect(rbRes.result!.status).toBe("rolled_back");
    expect(existsSync(expiredPath)).toBe(true);
    expect(readFileSync(expiredPath, "utf8")).toContain("Temp deploy freeze.");
    expect(host.companion.getCompanion(primaryId)!.runtimeRevision).toBe(runtimeRevBefore);
    expect(host.companion.getCompanion(primaryId)!.memoryRevision).toBe(memoryRevBefore);
  });

  it("reports 5-level discoveredSkills (configured, prepared, native_discovered, recently_used, pending_or_conflict)", async () => {
    const { dir, host, adapter, cmd, http } = await setup();
    const primaryId = host.snapshot().primaryCompanionId!;
    const companionDir = join(dir, "companions", "ramulus");

    // Install Library skills: one clean (custom-deploy -> prepared -> recently_used)
    // and one colliding with an unmanaged folder on disk (conflict-skill -> pending_or_conflict)
    const ts = Date.now();
    host.repo.write(() => {
      host.repo.saveLibraryEntry({
        id: "lib_skill_custom_deploy",
        revision: 1,
        createdAt: ts,
        resource: {
          kind: "skill",
          name: "custom-deploy",
          description: "Deploy workflow skill",
          text: "# Custom Deploy\nRun checks before deploying.",
          source: "library",
        },
        targets: [],
      });
      host.repo.saveLibraryEntry({
        id: "lib_skill_conflict",
        revision: 1,
        createdAt: ts,
        resource: {
          kind: "skill",
          name: "conflict-skill",
          description: "Library skill colliding with unmanaged local dir",
          text: "# Library Conflict Skill\nManaged content.",
          source: "library",
        },
        targets: [],
      });
    });

    // Inject unmanaged folder BEFORE binding conflict-skill so skill-ledger detects collision
    const conflictSkillDir = join(companionDir, ".claude", "skills", "conflict-skill");
    mkdirSync(conflictSkillDir, { recursive: true });
    writeFileSync(join(conflictSkillDir, "SKILL.md"), "# User custom override", "utf8");

    const userSkillDir = join(companionDir, ".claude", "skills", "user-extra-skill");
    mkdirSync(userSkillDir, { recursive: true });
    writeFileSync(
      join(userSkillDir, "SKILL.md"),
      "---\nname: user-extra-skill\ndescription: User\n---\n# User\n",
      "utf8",
    );

    await cmd("companion.configure", {
      companionId: primaryId,
      patch: {
        libraryBindings: [
          { entryId: "lib_skill_custom_deploy", mode: "enable", pinnedRevision: null },
          { entryId: "lib_skill_conflict", mode: "enable", pinnedRevision: null },
        ],
      },
    });

    // Initial capabilities check: prepared & pending_or_conflict
    let capRes = await http(CompanionRoutes.companionCapabilities(primaryId));
    expect(capRes.status).toBe(200);
    let caps = (await capRes.json()) as {
      discoveredSkills: Array<{ name: string; source: string; level: string; conflictReason?: string | null }>;
    };
    expect(caps.discoveredSkills.find((s) => s.name === "custom-deploy")?.level).toBe("prepared");
    expect(caps.discoveredSkills.find((s) => s.name === "conflict-skill")?.level).toBe("pending_or_conflict");

    // Trigger a main turn where adapter exposes native_discovered & fires tool.started for custom-deploy -> recently_used
    const sendRes = await cmd("companion.send", { companionId: primaryId, text: "Check skills" });
    expect(sendRes.status).toBe("accepted");
    const session = await adapter.waitForSend(1);
    session.listDiscoveredSkills = async () => [
      {
        name: "custom-deploy",
        nativePath: join(companionDir, ".claude", "skills", "custom-deploy", "SKILL.md"),
        scope: "project",
        enabled: true,
      },
      {
        name: "user-extra-skill",
        nativePath: join(userSkillDir, "SKILL.md"),
        scope: "project",
        enabled: true,
      },
    ];
    session.emit({
      type: "tool.started",
      callId: "call_sk_1",
      toolKind: "execute",
      title: "skill:custom-deploy",
      input: { skill: "custom-deploy" },
      locations: [],
    });
    session.emit({ type: "turn.done", status: "completed", message: null });

    // Poll until turn finishes and post-turn listDiscoveredSkills() settles
    await new Promise((r) => setTimeout(r, 80));

    capRes = await http(CompanionRoutes.companionCapabilities(primaryId));
    caps = (await capRes.json()) as typeof caps;
    expect(caps.discoveredSkills.find((s) => s.name === "custom-deploy")?.level).toBe("recently_used");
    expect(caps.discoveredSkills.find((s) => s.name === "user-extra-skill")?.level).toBe("native_discovered");
  });

  it("runs >= 2 concurrent Workers in isolated scratch/ dirs, coalesces P2 private_wake, and surfaces Companion nodes in coordinationId DAG", async () => {
    const { dir, host, adapter, cmd, http } = await setup();
    const primaryId = host.snapshot().primaryCompanionId!;
    const coordId = "coord_companion_stage2_1";

    // Create Matter linked to coordinationId
    const matterRes = await cmd("companion.matter.create", {
      companionId: primaryId,
      title: "Parallel Code Investigation",
      coordinationId: coordId,
    });
    expect(matterRes.status).toBe("accepted");
    const matterId = matterRes.result!.matterId!;

    // Start 2 concurrent Workers in separate scratch/ dirs sharing coordinationId
    const w1 = await cmd("companion.worker.start", {
      companionId: primaryId,
      matterId,
      coordinationId: coordId,
      title: "Inspect API routes",
      brief: "Audit companion routes",
    });
    const w2 = await cmd("companion.worker.start", {
      companionId: primaryId,
      matterId,
      coordinationId: coordId,
      title: "Inspect storage indices",
      brief: "Audit SQLite tables",
    });
    expect(w1.status).toBe("accepted");
    expect(w2.status).toBe("accepted");

    const s1 = await adapter.waitForSend(1);
    const s2 = await adapter.waitForSend(2);
    expect(w1.result!.scratchRelDir).not.toBe(w2.result!.scratchRelDir);
    expect(existsSync(join(dir, "companions", "ramulus", w1.result!.scratchRelDir!))).toBe(true);
    expect(existsSync(join(dir, "companions", "ramulus", w2.result!.scratchRelDir!))).toBe(true);

    // Check coordinationId orchestration DAG includes CompanionMatter and both CompanionWorkerSession nodes
    const dagRes = await http(Routes.graphDag(coordId));
    expect(dagRes.status).toBe(200);
    const dag = (await dagRes.json()) as {
      nodes: Array<{ id: string; profile: string }>;
      edges: Array<{ from: string; to: string; kind: string }>;
    };
    expect(dag.nodes.some((n) => n.id === matterId && n.profile === "companion-matter")).toBe(true);
    expect(dag.nodes.some((n) => n.id === w1.result!.workerId && n.profile === "companion-worker")).toBe(true);
    expect(dag.nodes.some((n) => n.id === w2.result!.workerId && n.profile === "companion-worker")).toBe(true);

    // Both Workers report within coalesce window -> single coalesced P2 private_wake Main turn
    const w1Token = (s1.options.env as Record<string, string>).RAMULUS_AGENT_TOKEN!;
    const w2Token = (s2.options.env as Record<string, string>).RAMULUS_AGENT_TOKEN!;
    expect(w1Token).toBeTruthy();
    expect(w2Token).toBeTruthy();

    const agentApp = createApp(host, { agentSocket: true });
    const ctx1 = await agentApp.request(CompanionRoutes.companionTurnContext(primaryId), {
      headers: { authorization: `Ramulus-Agent ${w1Token}` },
    });
    const ctx2 = await agentApp.request(CompanionRoutes.companionTurnContext(primaryId), {
      headers: { authorization: `Ramulus-Agent ${w2Token}` },
    });
    expect(ctx1.status).toBe(200);
    expect(ctx2.status).toBe(200);
    expect(((await ctx1.json()) as { scratchRelDir: string }).scratchRelDir).toBe(w1.result!.scratchRelDir);
    expect(((await ctx2.json()) as { scratchRelDir: string }).scratchRelDir).toBe(w2.result!.scratchRelDir);
    const rep1 = await appFetchCmd(host, agentApp, w1Token, "companion.worker.report", {
      companionId: primaryId,
      workerId: w1.result!.workerId,
      opId: `wrep1-${Date.now()}`,
      status: "partial",
      summary: "API routes verified cleanly.\nRemaining checks pending.",
    });
    expect(rep1.status).toBe(200);
    const rep2 = await appFetchCmd(host, agentApp, w2Token, "companion.worker.report", {
      companionId: primaryId,
      workerId: w2.result!.workerId,
      opId: `wrep2-${Date.now()}`,
      status: "done",
      summary: "Storage indices verified cleanly.",
    });
    expect(rep2.status).toBe(200);

    expect(host.repo.companionWorker(w1.result!.workerId!)?.status).toBe("running");
    expect(host.repo.companionSummary(primaryId)?.activeWorkerCount).toBe(1);
    s2.emit({ type: "turn.done", status: "completed", message: null });

    // Wait for Main coalesced P2 private_wake turn (3rd session or first main session)
    const wakeSession = await adapter.waitForSend(3);
    expect(wakeSession.sent[0]!.text).toContain("API routes verified cleanly.");
    expect(wakeSession.sent[0]!.text).toContain("Storage indices verified cleanly.");
    const wakeLines = wakeSession.sent[0]!.text.split("\n");
    expect(JSON.parse(wakeLines[1]!)).toMatchObject([
      {
        workerId: w1.result!.workerId,
        status: "partial",
        summary: "API routes verified cleanly.\nRemaining checks pending.",
      },
      { workerId: w2.result!.workerId, status: "done" },
    ]);
    expect(wakeLines[2]).toContain("companion publish --intent answer");
    expect(wakeLines[2]).toContain("--intent progress");
    expect(wakeLines[2]).toContain("Report each completed part even when another part was blocked");
    expect(wakeSession.sent[0]!.text).not.toContain("companion turn silence");
    expect(wakeSession.sent[0]!.text).toContain("Send one message for this wake");
    expect(wakeSession.sent[0]!.text).toContain("Reconcile changed definitions");
    expect(wakeSession.sent[0]!.text).toContain("retry blocked dispatch on a partial report");
    expect(wakeSession.sent[0]!.text).toContain("2 free Worker slots");
    wakeSession.emit({ type: "turn.done", status: "completed", message: null });

    // Confirm exactly ONE P2 internal_wake turn was enqueued for both worker reports
    const turns = host.repo
      .companionTurns(primaryId)
      .filter((t) => t.priority === "P2" && t.sourceKind === "internal_wake");
    expect(turns).toHaveLength(1);
    // Finishing after a partial report must wake Main again, including on failure.
    s1.emit({ type: "error", code: "internal", message: "Audit interrupted", retryable: false });
    const failureWake = await adapter.waitForSend(3, 2);
    expect(failureWake.sent[1]!.text).toContain("Audit interrupted");
    expect(failureWake.sent[1]!.text).toContain('"status":"failed"');
    expect(failureWake.sent[1]!.text).toContain("3 free Worker slots");
    expect(host.repo.companionSummary(primaryId)?.activeWorkerCount).toBe(0);
    failureWake.emit({ type: "turn.done", status: "completed", message: null });
    void createHash;
  });

  it("pins Workers to their dispatching turn across queued questions, reports and stops", async () => {
    const { host, cmd, adapter, agentApp, http } = await setup();
    const companionId = host.snapshot().primaryCompanionId!;
    const request = await cmd("companion.send", { companionId, text: "Check the entire batch" });
    const main = await adapter.waitForSend(1);
    const token = main.options.env!.RAMULUS_AGENT_TOKEN!;
    const start = async (title: string) => {
      const response = await appFetchCmd(host, agentApp, token, "companion.worker.start", {
        companionId,
        title,
        brief: "Private input",
        originMessageId: "forged",
      });
      const receipt = (await response.json()) as { status: string; result: { workerId: string } };
      expect(receipt.status).toBe("accepted");
      return receipt.result.workerId;
    };
    const first = await start("Batch A");
    const firstSession = await adapter.waitForSend(2);
    expect(host.repo.companionWorker(first)?.originMessageId).toBe(request.result!.messageId);
    const progress = await appFetchCmd(host, agentApp, token, "companion.publish", {
      companionId,
      opId: "batch-progress",
      intent: "progress",
      text: "Checking the second batch",
    });
    const { result } = (await progress.json()) as { result: { messageId: string } };
    await cmd("companion.send", { companionId, text: "Unrelated question", mode: "queue" });
    const second = await start("Batch B");
    await adapter.waitForSend(3);
    const partial = await appFetchCmd(
      host,
      agentApp,
      firstSession.options.env!.RAMULUS_AGENT_TOKEN!,
      "companion.worker.report",
      {
        companionId,
        workerId: first,
        status: "partial",
        summary: "One row checked",
      },
    );
    expect(await partial.json()).toMatchObject({ status: "accepted" });
    firstSession.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.companionWorker(first)?.status).toBe("idle");
    await cmd("companion.worker.stop", { companionId, workerId: second });
    const standalone = await cmd("companion.worker.start", { companionId, title: "Manual", brief: "Standalone" });
    expect(host.repo.companionWorker(standalone.result!.workerId!)?.originMessageId).toBeUndefined();
    const workers = await http(CompanionRoutes.companionWorkers(companionId));
    expect(await workers.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workerId: second, originMessageId: result.messageId, status: "stopped" }),
        expect.objectContaining({
          workerId: first,
          originMessageId: request.result!.messageId,
          latestProgress: "One row checked",
          reportSummary: null,
        }),
      ]),
    );
    expect(host.repo.companionMessages(companionId).messages).toHaveLength(3);
  });

  it("keeps distinct chat follow-ups attached to their own evidence in a private wake", async () => {
    const { host, cmd, adapter, agentApp } = await setup();
    const companionId = host.snapshot().primaryCompanionId!;
    await cmd("companion.send", { companionId, text: "Watch registrations" });
    const main = await adapter.waitForSend(1);
    const launch = await appFetchCmd(host, agentApp, main.options.env!.RAMULUS_AGENT_TOKEN!, "companion.worker.start", {
      companionId,
      title: "Registrations",
      brief: "Private assignment",
    });
    const {
      result: { workerId },
    } = (await launch.json()) as { result: { workerId: string } };
    const worker = await adapter.waitForSend(2);
    const handoff = await appFetchCmd(host, agentApp, main.options.env!.RAMULUS_AGENT_TOKEN!, "companion.publish", {
      companionId,
      opId: "watch-started",
      intent: "answer",
      text: "Watching registrations",
    });
    expect(await handoff.json()).toMatchObject({ status: "accepted" });
    const questions = ["Morning total?", "Afternoon total?"];
    for (const text of questions) await cmd("companion.worker.send", { companionId, workerId, text });
    for (let n = 1; n <= 3; n++) {
      await adapter.waitForSend(2, n);
      const reply = await appFetchCmd(
        host,
        agentApp,
        worker.options.env!.RAMULUS_AGENT_TOKEN!,
        "companion.worker.report",
        {
          companionId,
          workerId,
          status: "done",
          summary: "18",
        },
      );
      expect(await reply.json()).toMatchObject({ status: "accepted" });
      worker.emit({ type: "turn.done", status: "completed", message: null });
    }
    main.emit({ type: "turn.done", status: "completed", message: null });
    await adapter.waitForSend(1, 2);
    const prompt = main.sent[1]!.text;
    const reports = JSON.parse(prompt.split("\n")[1]!);
    expect(reports.map((r: { followUp?: string }) => r.followUp)).toEqual([undefined, ...questions]);
    expect(prompt).not.toContain("Private assignment");
    expect(host.repo.companionTurns(companionId).find((t) => t.priority === "P2")?.inputPreview).toBe("Registrations");
    expect(host.repo.companionMessages(companionId).messages.map((m) => m.text)).toEqual([
      "Watch registrations",
      "Watching registrations",
    ]);
  });

  it("batches late Worker findings behind a foreground turn without mixing them into the chat prompt", async () => {
    const { host, cmd, adapter } = await setup();
    const companionId = host.snapshot().primaryCompanionId!;
    const dispatcher = host.companion.dispatcher;
    await cmd("companion.send", { companionId, text: "Quick question" });
    const main = await adapter.waitForSend(1);
    const checkpoint = { workerId: "first", title: "Totals", status: "partial", summary: "January checked" } as const;
    dispatcher.schedulePrivateWake(companionId, checkpoint);
    const wakes = () => host.repo.companionTurns(companionId).filter((turn) => turn.priority === "P2");
    await expect.poll(() => wakes()[0]?.status).toBe("queued");

    // The original timer already elapsed. Another foreground prompt takes priority.
    await cmd("companion.send", { companionId, text: "One more question", mode: "queue" });
    dispatcher.schedulePrivateWake(companionId, checkpoint);
    dispatcher.schedulePrivateWake(companionId, { ...checkpoint, status: "done", summary: "All months checked" });
    dispatcher.schedulePrivateWake(companionId, {
      workerId: "second",
      title: "Receipts",
      status: "failed",
      summary: "Missing file",
    });
    main.emit({ type: "turn.done", status: "completed", message: null });
    await adapter.waitForSend(1, 2);
    expect(main.sent[1]!.text).toBe("One more question");
    main.emit({ type: "turn.done", status: "completed", message: null });
    await adapter.waitForSend(1, 3);
    const prompt = main.sent[2]!.text;
    expect(JSON.parse(prompt.split("\n")[1]!)).toMatchObject([
      checkpoint,
      { workerId: "first", status: "done", summary: "All months checked" },
      { workerId: "second", status: "failed", summary: "Missing file" },
    ]);
    expect(wakes()).toHaveLength(1);
    expect(wakes()[0]?.inputPreview).not.toContain(checkpoint.summary);
    dispatcher.schedulePrivateWake(companionId, { ...checkpoint, workerId: "third", summary: "March checked" });
    main.emit({ type: "turn.done", status: "completed", message: null });
    await adapter.waitForSend(1, 4);
    const next = main.sent[3]!.text;
    expect(next).toContain("March checked");
    expect(next).not.toContain("January checked");
    expect(next).toContain("companion publish --intent progress");
    expect(next).toContain("companion turn silence");
    main.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("keeps an explicitly published Worker update visible in delivery status after a late silence", async () => {
    const { host, agentApp, adapter } = await setup();
    const companionId = host.snapshot().primaryCompanionId!;
    host.companion.dispatcher.schedulePrivateWake(companionId, {
      workerId: "check",
      title: "Audit",
      status: "partial",
      summary: "One discrepancy",
    });
    const main = await adapter.waitForSend(1);
    const token = main.options.env!.RAMULUS_AGENT_TOKEN!;
    const turnId = host.repo.companionTurns(companionId).find((turn) => turn.priority === "P2")!.turnId;
    const publish = await appFetchCmd(host, agentApp, token, "companion.publish", {
      companionId,
      turnId,
      opId: "publish-wake",
      intent: "progress",
      text: "One discrepancy",
    });
    expect(publish.status).toBe(200);
    for (let i = 0; i < 2; i++) {
      const silence = await appFetchCmd(host, agentApp, token, "companion.turn.silence", {
        companionId,
        turnId,
        opId: "silence-wake",
        reason: "No further update",
      });
      expect(await silence.json()).toMatchObject({ status: "accepted", result: { publicDelivery: "published" } });
    }
    main.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.companionTurn(turnId)?.status).toBe("completed");
    expect(host.repo.companionTurn(turnId)).toMatchObject({ publicDelivery: "published", silenceReason: null });
    expect(
      host.repo.companionMessages(companionId, { limit: 10 }).messages.filter((m) => m.turnId === turnId),
    ).toHaveLength(1);
  });

  it("keeps a slot through checkpoints and queued follow-ups, then reuses it without archiving", async () => {
    const { host, adapter, cmd, agentApp } = await setup();
    const companionId = host.snapshot().primaryCompanionId!;
    await cmd("companion.defaults.update", { patch: { maxConcurrentWorkersPerCompanion: 1 } });
    const counts: number[] = [];
    const unsubscribe = host.repo.subscribe((event) => {
      if (event.type === "companion.upserted" && event.companion.companionId === companionId) {
        counts.push(event.companion.activeWorkerCount);
      }
    });
    const start = () => cmd("companion.worker.start", { companionId, title: "Check", brief: "Read reports" });
    const workerId = (await start()).result!.workerId!;
    const first = await adapter.waitForSend(1);
    const report = async (status: "partial" | "done" | "failed") => {
      const res = await appFetchCmd(
        host,
        agentApp,
        first.options.env!.RAMULUS_AGENT_TOKEN!,
        "companion.worker.report",
        {
          companionId,
          workerId,
          status,
          summary: `Evidence for ${status}`,
        },
      );
      expect(res.status).toBe(200);
    };
    const send = () => cmd("companion.worker.send", { companionId, workerId, text: "Check another file" });
    await report("partial");
    const blocked = await start();
    expect(blocked.error?.code).toBe("slot_limit");
    expect(blocked.error?.message).toContain("Slots free automatically");
    const followUp = await send();
    expect(followUp.status).toBe("accepted");
    await report("done");
    expect((await start()).error?.code).toBe("slot_limit");
    first.emit({ type: "turn.done", status: "completed", message: null });
    await adapter.waitForSend(1, 2);
    expect(host.repo.companionWorker(workerId)?.reportSummary).toBeNull();
    await report("failed");
    first.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.companionTurn(followUp.result!.turnId!)?.status).toBe("completed");
    expect(host.repo.companionWorker(workerId)?.status).toBe("failed");
    expect(host.repo.companionSummary(companionId)?.activeWorkerCount).toBe(0);
    expect(counts).toContain(1);
    expect(counts.at(-1)).toBe(0);
    unsubscribe();
    expect((await start()).status).toBe("accepted");
    expect((await send()).error?.code).toBe("slot_limit");
  });

  it("releases a finished Worker's slot and guards reactivation at capacity", async () => {
    const { host, adapter, cmd, agentApp } = await setup();
    const companionId = host.snapshot().primaryCompanionId!;
    await cmd("companion.defaults.update", { patch: { maxConcurrentWorkersPerCompanion: 1 } });
    const start = () => cmd("companion.worker.start", { companionId, title: "Audit", brief: "Check one file" });
    const workerId = (await start()).result!.workerId!;
    const first = await adapter.waitForSend(1);
    const done = await appFetchCmd(host, agentApp, first.options.env!.RAMULUS_AGENT_TOKEN!, "companion.worker.report", {
      companionId,
      workerId,
      status: "done",
      summary: "No anomalies",
    });
    expect(done.status).toBe(200);
    const late = await appFetchCmd(host, agentApp, first.options.env!.RAMULUS_AGENT_TOKEN!, "companion.worker.report", {
      companionId,
      workerId,
      status: "partial",
      summary: "Late checkpoint",
    });
    expect((await late.json()) as unknown).toMatchObject({ status: "rejected", error: { code: "invalid_state" } });
    first.emit({ type: "turn.done", status: "completed", message: null });
    expect(host.repo.companionWorker(workerId)?.status).toBe("idle");
    expect(host.repo.companionSummary(companionId)?.activeWorkerCount).toBe(0);
    expect((await start()).status).toBe("accepted");
    const retry = await cmd("companion.worker.send", { companionId, workerId, text: "Check another file" });
    expect(retry.error?.code).toBe("slot_limit");
    expect(host.repo.companionWorker(workerId)?.reportSummary).toBe("No anomalies");
  });

  it("releases the last cancelled queued slot and settles all pending turns when stopping a Worker", async () => {
    const { host, adapter, cmd } = await setup();
    const companionId = host.snapshot().primaryCompanionId!;
    await cmd("companion.defaults.update", {
      patch: { maxHostCompanionSlots: 2, reservedForegroundSlots: 1, maxConcurrentWorkersPerCompanion: 2 },
    });
    const start = (brief: string) => cmd("companion.worker.start", { companionId, title: brief, brief });
    await start("Busy");
    await adapter.waitForSend(1);
    const queuedId = (await start("Queued")).result!.workerId!;
    const queuedTurn = host.repo.companionTurns(companionId).find((t) => t.inputPreview === "Queued")!;
    expect(queuedTurn.status).toBe("queued");
    await cmd("companion.turn.cancel", { companionId, turnId: queuedTurn.turnId });
    expect(host.repo.companionSummary(companionId)?.activeWorkerCount).toBe(1);
    expect(host.repo.companionWorker(queuedId)?.status).toBe("idle");
    const workerId = (await start("Replacement")).result!.workerId!;
    const followUp = await cmd("companion.worker.send", { companionId, workerId, text: "Follow-up" });
    expect((await cmd("companion.worker.stop", { companionId, workerId })).status).toBe("accepted");
    expect(host.repo.companionWorker(workerId)?.status).toBe("stopped");
    expect(host.repo.companionTurn(followUp.result!.turnId!)?.status).toBe("cancelled");
    expect(host.repo.companionTurns(companionId).some((t) => t.status === "queued")).toBe(false);
    expect(host.repo.companionSummary(companionId)?.activeWorkerCount).toBe(1);
    expect(host.companion.dispatcher.getCapacityCounts()).toEqual({ active: 1, queued: 0 });
  });

  it("logs bounded tool input previews, propagates tool metadata to tool.done, and supports semantic readTurnTrace filters & search", async () => {
    const { host, adapter, cmd, http } = await setup();
    const primaryId = host.snapshot().primaryCompanionId!;

    const sent = await cmd("companion.send", {
      companionId: primaryId,
      text: "Check Companion trace filters",
      mode: "queue",
    });
    expect(sent.status).toBe("accepted");
    const turnId = sent.result!.turnId!;

    const session = await adapter.waitForSend(1);
    session.emit({ type: "reasoning.delta", key: "r1", delta: "Checking workspace memory files." });
    session.emit({
      type: "tool.started",
      callId: "call-read-1",
      toolKind: "read",
      title: "Read SOUL.md",
      input: { path: "SOUL.md", limit: 200 },
      locations: [],
    });
    session.emit({
      type: "tool.done",
      callId: "call-read-1",
      status: "completed",
      output: "# Ramulus Companion",
      exitCode: null,
      diffs: null,
    });
    session.emit({ type: "text.delta", key: "t1", delta: "All clear on SOUL.md!" });
    session.emit({ type: "error", code: "rate_limited", message: "Minor retryable note", retryable: true });

    await expect.poll(() => host.repo.companionTurn(turnId)?.status, { timeout: 15_000 }).toBe("failed");

    // All entries
    const allRes = await http(CompanionRoutes.companionTurnTrace(primaryId, turnId));
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { entries: Array<Record<string, unknown>> };
    const started = allBody.entries.find((e) => e.type === "tool.started");
    const done = allBody.entries.find((e) => e.type === "tool.done");
    expect(started?.input).toEqual({ path: "SOUL.md", limit: 200 });
    expect(done?.title).toBe("Read SOUL.md");
    expect(done?.toolKind).toBe("read");

    // Semantic filters: thinking -> reasoning.*, tools -> tool.*, errors -> error, replies -> text.*
    const thinkingRes = await http(`${CompanionRoutes.companionTurnTrace(primaryId, turnId)}?filter=thinking`);
    const thinkingBody = (await thinkingRes.json()) as { entries: Array<Record<string, unknown>> };
    expect(thinkingBody.entries.length).toBeGreaterThanOrEqual(1);
    expect(thinkingBody.entries.every((e) => String(e.type).startsWith("reasoning."))).toBe(true);

    const toolsRes = await http(`${CompanionRoutes.companionTurnTrace(primaryId, turnId)}?filter=tools`);
    const toolsBody = (await toolsRes.json()) as { entries: Array<Record<string, unknown>> };
    expect(toolsBody.entries.map((e) => e.type)).toEqual(["tool.started", "tool.done"]);

    const errorsRes = await http(`${CompanionRoutes.companionTurnTrace(primaryId, turnId)}?filter=errors`);
    const errorsBody = (await errorsRes.json()) as { entries: Array<Record<string, unknown>> };
    expect(errorsBody.entries).toHaveLength(1);
    expect(errorsBody.entries[0]?.code).toBe("rate_limited");

    const repliesRes = await http(`${CompanionRoutes.companionTurnTrace(primaryId, turnId)}?filter=replies`);
    const repliesBody = (await repliesRes.json()) as { entries: Array<Record<string, unknown>> };
    expect(repliesBody.entries.length).toBeGreaterThanOrEqual(1);
    expect(repliesBody.entries.every((e) => String(e.type).startsWith("text."))).toBe(true);

    // Free-text query matches inside tool input & title
    const searchRes = await http(`${CompanionRoutes.companionMemory(primaryId)}`);
    expect(searchRes.status).toBe(200);
    const traceSearchRes = await http(`${CompanionRoutes.companionTurnTrace(primaryId, turnId)}?filter=SOUL.md`);
    const searchBody = (await traceSearchRes.json()) as { entries: Array<Record<string, unknown>> };
    expect(searchBody.entries.some((e) => e.type === "tool.started")).toBe(true);
    expect(searchBody.entries.some((e) => e.type === "tool.done")).toBe(true);
  });

  it("enforces strict single-Companion memory privacy, L0 MEMORY.md delivery, split revision warm-session preservation with delta hint, passive tool heat stats, and chat-only plain-text fallback", async () => {
    const { dir, host, agentApp, adapter, cmd } = await setup();
    const primaryId = host.snapshot().primaryCompanionId!;
    const companionADir = join(dir, "companions", "ramulus");

    // Seed MEMORY.md and memory/workflow.md for Companion A
    writeFileSync(
      join(companionADir, "MEMORY.md"),
      "# Memory\n\n## Core Preferences\n- Always reply concisely in bullet points.\n\n## Topics\n- [workflow](memory/workflow.md) — Build split\n",
      "utf8",
    );
    const wfPath = join(companionADir, "memory", "workflow.md");
    const wfInitial = renderMemoryFrontmatter({ title: "Workflow", updated: "2026-12-01" }, "- Run typecheck locally.");
    writeFileSync(wfPath, wfInitial, "utf8");

    // Create a second Companion B to verify strict single-Companion memory isolation
    const createdB = await cmd("companion.create", { name: "Owl", slug: "owl" });
    expect(createdB.status).toBe("accepted");
    const companionBId = createdB.result!.companionId!;

    // Companion A token MUST NOT read or mutate Companion B memory
    const tokA = host.agentAccess.issueCompanionToken({
      companionId: primaryId,
      turnId: "cturn_iso_a",
      role: "main",
      grantCap: "standard",
    });
    const crossRead = await agentApp.request(CompanionRoutes.companionMemory(companionBId), {
      headers: { authorization: `Ramulus-Agent ${tokA.token}` },
    });
    expect(crossRead.status).toBe(403);
    const crossWrite = await appFetchCmd(host, agentApp, tokA.token, "companion.memory.write", {
      companionId: companionBId,
      tier: "warm",
      topic: "stolen",
      mode: "replace",
      content: "- cross companion leak",
    });
    expect(crossWrite.status).toBe(403);

    // 1. Send user chat turn 1 -> verify L0 Guidance carries MEMORY.md, passive tool heat increments without rewriting file,
    //    and plain-text fallback publishes ONLY final post-tool assistant text (zero reasoning / pre-tool leakage!)
    const send1 = await cmd("companion.send", { companionId: primaryId, text: "How should we build?" });
    expect(send1.status).toBe("accepted");
    const turn1Id = send1.result!.turnId!;
    const s1 = await adapter.waitForSend(1, 1);

    // L0 Guidance on launch MUST contain MEMORY.md content
    expect(s1.options.library?.l0Bootstrap ?? s1.options.library?.instructions ?? "").toContain(
      "Always reply concisely in bullet points.",
    );

    // Emit reasoning + pre-tool chatter + tool reading memory/workflow.md + post-tool final text (NO companion.publish call!)
    s1.emit({ type: "reasoning.delta", key: "r1", delta: "PRIVATE REASONING MUST NEVER LEAK" });
    s1.emit({ type: "text.delta", key: "pre", delta: "PRE-TOOL CHATTER MUST NOT LEAK" });
    s1.emit({
      type: "tool.started",
      callId: "read-wf",
      toolKind: "read",
      title: "Read memory/workflow.md",
      input: { path: "memory/workflow.md" },
      locations: [{ path: wfPath, line: null }],
    });
    s1.emit({
      type: "tool.done",
      callId: "read-wf",
      status: "completed",
      output: wfInitial,
      exitCode: 0,
      diffs: null,
    });
    // Also verify shell-based reads (e.g. Codex `execute` with `cat`) record passive heat,
    // while shell mutations targeting memory files do NOT inflate read heat.
    s1.emit({
      type: "tool.started",
      callId: "exec-cat-mem",
      toolKind: "execute",
      title: "cat MEMORY.md && cat memory/workflow.md",
      input: { command: "/bin/zsh -lc 'cat MEMORY.md && cat memory/workflow.md'" },
      locations: [],
    });
    s1.emit({
      type: "tool.done",
      callId: "exec-cat-mem",
      status: "completed",
      output: wfInitial,
      exitCode: 0,
      diffs: null,
    });
    s1.emit({
      type: "tool.started",
      callId: "exec-write-mem",
      toolKind: "execute",
      title: "append memory/workflow.md",
      input: { command: "/bin/zsh -lc 'cat <<EOF >> memory/workflow.md\ntest\nEOF'" },
      locations: [],
    });
    s1.emit({
      type: "tool.done",
      callId: "exec-write-mem",
      status: "completed",
      output: "",
      exitCode: 0,
      diffs: null,
    });
    s1.emit({ type: "text.delta", key: "final", delta: "Run `pnpm typecheck` locally on Mac." });
    s1.emit({ type: "turn.done", status: "completed", message: null });

    await expect.poll(() => host.repo.companionTurn(turn1Id)?.status, { timeout: 5000 }).toBe("completed");
    const completedTurn1 = host.repo.companionTurn(turn1Id)!;
    expect(completedTurn1.publicDelivery).toBe("fallback_published");

    // Verify published message has ONLY final post-tool text (no reasoning, no pre-tool text)
    const msgsAfter1 = host.repo.companionMessages(primaryId, { limit: 10 }).messages;
    const reply1 = msgsAfter1.find((m) => m.turnId === turn1Id && m.role === "companion");
    expect(reply1).toBeDefined();
    expect(reply1!.intent).toBe("answer");
    expect(reply1!.text).toBe("Run `pnpm typecheck` locally on Mac.");
    expect(reply1!.text).not.toContain("PRIVATE REASONING");
    expect(reply1!.text).not.toContain("PRE-TOOL CHATTER");

    // Verify passive SQLite companion_memory_stats recorded both read and shell-cat reads
    // WITHOUT touching memory/workflow.md on disk and WITHOUT counting the mutating redirect.
    expect(readFileSync(wfPath, "utf8")).toBe(wfInitial);
    const statsAfterTool = host.repo.companionMemoryStats(primaryId);
    expect(statsAfterTool.find((st) => st.relPath === "memory/workflow.md")?.accessCount).toBe(2);
    expect(statsAfterTool.find((st) => st.relPath === "MEMORY.md")?.accessCount).toBe(1);

    // 2. External memory edit updates memoryRevision ONLY -> next warm turn MUST NOT reset session
    //    AND MUST prepend `[Memory updated since last turn: ...]` delta hint!
    const runtimeRevBeforeEdit = host.repo.companion(primaryId)!.runtimeRevision;
    const memRevBeforeEdit = host.repo.companion(primaryId)!.memoryRevision;
    const extWrite = await cmd("companion.memory.write", {
      companionId: primaryId,
      tier: "hot",
      mode: "replace",
      content: "# Memory\n\n## Core Preferences\n- Always reply concisely in bullet points.\n- Prefer dark theme.\n",
    });
    expect(extWrite.status).toBe("accepted");
    expect(host.repo.companion(primaryId)!.runtimeRevision).toBe(runtimeRevBeforeEdit);
    expect(host.repo.companion(primaryId)!.memoryRevision).not.toBe(memRevBeforeEdit);

    const send2 = await cmd("companion.send", { companionId: primaryId, text: "What theme do I prefer?" });
    expect(send2.status).toBe("accepted");
    const turn2Id = send2.result!.turnId!;
    const s2 = await adapter.waitForSend(1, 2);
    // Warm session reused without resetting!
    expect(s2).toBe(s1);
    expect(adapter.sessions).toHaveLength(1);
    const turn2Prompt = s2.sent[1]!.text;
    expect(turn2Prompt).toContain("[Memory updated since last turn:");
    expect(turn2Prompt).toContain("MEMORY.md");
    // Emit a mid-turn tool + explicit companion.publish and verify execSummary.toolCount is live (not 0!)
    s2.emit({
      type: "tool.started",
      callId: "pub-call-2",
      toolKind: "execute",
      title: "ramulus companion publish",
      input: { command: "ramulus companion publish --intent answer 'You prefer dark theme.'" },
      locations: [],
    });
    await expect.poll(() => host.repo.companionTurn(turn2Id)?.toolCount, { timeout: 2000 }).toBe(1);
    const turn2Tok = s2.options.env?.RAMULUS_AGENT_TOKEN ?? "";
    expect(turn2Tok).not.toBe("");
    const pub2Res = await agentApp.request("/api/commands", {
      method: "POST",
      headers: {
        authorization: `Ramulus-Agent ${turn2Tok}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "companion.publish",
        commandId: `cmd-pub2-${Date.now()}`,
        companionId: primaryId,
        turnId: turn2Id,
        opId: "op-stage2-live-toolcount",
        intent: "answer",
        text: "You prefer dark theme.",
        urgency: "normal",
      }),
    });
    expect(pub2Res.status).toBe(200);
    s2.emit({
      type: "tool.done",
      callId: "pub-call-2",
      status: "completed",
      output: "Published",
      exitCode: 0,
      diffs: null,
    });
    s2.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.companionTurn(turn2Id)?.status, { timeout: 5000 }).toBe("completed");
    expect(host.repo.companionTurn(turn2Id)?.sessionResetReason).toBeNull();
    const reply2 = host.repo
      .companionMessages(primaryId, { limit: 10 })
      .messages.find((m) => m.turnId === turn2Id && m.role === "companion");
    expect(reply2?.execSummary?.publicDelivery).toBe("published");
    expect(reply2?.execSummary?.toolCount).toBe(1);

    // 3. Background schedule turn emitting plain text without explicit publish MUST NOT auto-publish!
    const msgCountBeforeBg = host.repo.companionMessages(primaryId, { limit: 50 }).messages.length;
    const bgTurn = host.companion.dispatcher.enqueueMainTurn({
      companionId: primaryId,
      priority: "P3",
      sourceKind: "schedule",
      promptText: "Silent background check",
    });
    const s3 = await adapter.waitForSend(1, 3);
    s3.emit({ type: "text.delta", key: "bg", delta: "Background plain text must stay private." });
    s3.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.companionTurn(bgTurn.turnId)?.status, { timeout: 5000 }).toBe("completed");
    expect(host.repo.companionTurn(bgTurn.turnId)?.publicDelivery).toBe("missing");
    expect(host.repo.companionMessages(primaryId, { limit: 50 }).messages.length).toBe(msgCountBeforeBg);
  });
});

async function appFetchCmd(
  _host: unknown,
  app: ReturnType<typeof createApp>,
  token: string,
  type: string,
  payload: Record<string, unknown>,
) {
  return app.request(Routes.commands, {
    method: "POST",
    headers: {
      authorization: `Ramulus-Agent ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      type,
      commandId: `tok-${Math.random().toString(36).slice(2)}-${Date.now()}`,
      ...payload,
    }),
  });
}
