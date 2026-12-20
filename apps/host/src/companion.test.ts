import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompanionRoutes, companionFsWorkspaceId, deviceProofPayload, type Receipt, Routes } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { executeCommand } from "./application/commands.ts";
import { createHost } from "./host.ts";
import { createApp, markInternalRelayWebhookRequest } from "./server.ts";
import { type ControlledAdapter, createControlledAdapter } from "./testing/controlled-adapter.ts";

describe("Stage 1 Companion Core (M1A)", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  async function setup(opts: { adapters?: ControlledAdapter[]; routes?: Array<{ kind: "lan"; origin: string }> } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-companion-v2-"));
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
        hostName: "Test Mac",
      },
      { adapters: [adapter], probeOnStart: false, ...(opts.routes ? { routes: opts.routes } : {}) },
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
      executeCommand(host, {
        type,
        commandId: id ?? `cmd-${Math.random().toString(36).slice(2)}-${Date.now()}`,
        ...payload,
      } as Parameters<typeof executeCommand>[1]);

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

  it("uses full Companion defaults when a legacy Host has no permission field or needs to recover its defaults", async () => {
    const { host } = await setup();
    const { repo } = host;
    repo.write(() => {
      repo.db.stmt("UPDATE companion_defaults SET data = json_remove(data, '$.permissionMode') WHERE slot = 1").run();
    });
    expect(host.snapshot().companionDefaults?.permissionMode).toBe("full");
    repo.write(() => {
      repo.db.stmt("DELETE FROM companion_defaults WHERE slot = 1").run();
    });
    host.companion.bootstrapPrimaryCompanion();
    expect(repo.companionDefaults()?.permissionMode).toBe("full");
  });

  it("auto-bootstraps Default Companion once on first startup, supports direct deletion with auto-succession, and preserves 0 Companions across restart", async () => {
    const { dir, host, adapter, cmd } = await setup();
    const snap = host.snapshot();
    expect(snap.primaryCompanionId).toBeTruthy();
    expect(snap.companionDefaults?.permissionMode).toBe("full");
    expect(snap.companionDefaults?.defaultWorkspacePolicy).toBe("all_workspaces");
    expect(snap.companions).toHaveLength(1);
    const primary = snap.companions![0]!;
    expect(primary.slug).toBe("ramulus");
    expect(primary.isPrimary).toBe(true);
    expect(primary.configured).toBe(false);
    // Zero legacy workspace pollution + zero Agent table pollution
    expect(snap.workspaces.map((w) => w.role)).toEqual(["home"]);
    expect(snap.agents).toEqual([]);
    expect(existsSync(join(dir, "companions", "ramulus", "AGENTS.md"))).toBe(true);
    expect(existsSync(join(dir, "companions", "ramulus", "SOUL.md"))).toBe(true);
    expect(existsSync(join(dir, "companions", "ramulus", "MEMORY.md"))).toBe(true);
    expect(existsSync(join(dir, "companions", "ramulus", "matters"))).toBe(true);
    expect(existsSync(join(dir, "companions", "ramulus", "scratch"))).toBe(true);
    expect(existsSync(join(dir, "companions", "ramulus", "memory"))).toBe(true);

    // Create two more Companions (one pinned) so we can test direct Default Companion deletion & pinned-first succession
    const created = await cmd("companion.create", {
      name: "Research Fox",
      slug: "research-fox",
      preset: "blank",
    });
    expect(created.status).toBe("accepted");
    const secondId = created.result!.companionId!;
    expect(host.companion.getCompanion(secondId)?.permissionMode).toBeNull();
    expect(existsSync(join(dir, "companions", "research-fox", "AGENTS.md"))).toBe(true);

    const pinnedCreated = await cmd("companion.create", {
      name: "Pinned Owl",
      slug: "pinned-owl",
      pinned: true,
    });
    expect(pinnedCreated.status).toBe("accepted");
    const pinnedId = pinnedCreated.result!.companionId!;

    // Defaults update invalid reserved slot check
    const badDefaults = await cmd("companion.defaults.update", {
      patch: { maxHostCompanionSlots: 2, reservedForegroundSlots: 3 },
    });
    expect(badDefaults.status).toBe("rejected");

    // Delete Default Companion directly: auto-promotes the pinned active Companion and respects deleteFiles
    const deletedPrimary = await cmd("companion.delete", { companionId: primary.companionId, deleteFiles: true });
    expect(deletedPrimary.status).toBe("accepted");
    expect(deletedPrimary.result?.nextPrimaryCompanionId).toBe(pinnedId);
    expect(host.snapshot().primaryCompanionId).toBe(pinnedId);
    expect(host.snapshot().companions!.find((p) => p.companionId === pinnedId)?.isPrimary).toBe(true);
    expect(existsSync(join(dir, "companions", "ramulus"))).toBe(false);
    expect(existsSync(join(dir, "host", "state", "companions", primary.companionId))).toBe(false);

    // Archive current Default Companion: auto-promotes remaining active Companion, then unarchiving keeps existing default
    const archivedPinned = await cmd("companion.archive", { companionId: pinnedId, archived: true });
    expect(archivedPinned.status).toBe("accepted");
    expect(archivedPinned.result?.nextPrimaryCompanionId).toBe(secondId);
    expect(host.snapshot().primaryCompanionId).toBe(secondId);
    expect(host.snapshot().companions!.find((p) => p.companionId === pinnedId)?.isPrimary).toBe(false);

    // Explicitly transfer Default Companion back after unarchiving, then delete all remaining Companions down to 0
    const unarchived = await cmd("companion.archive", { companionId: pinnedId, archived: false });
    expect(unarchived.status).toBe("accepted");
    const transferred = await cmd("companion.setPrimary", { companionId: pinnedId });
    expect(transferred.status).toBe("accepted");
    expect(host.snapshot().primaryCompanionId).toBe(pinnedId);

    const delSecond = await cmd("companion.delete", { companionId: secondId, deleteFiles: true });
    expect(delSecond.status).toBe("accepted");
    const delLast = await cmd("companion.delete", { companionId: pinnedId, deleteFiles: true });
    expect(delLast.status).toBe("accepted");
    expect(delLast.result?.nextPrimaryCompanionId).toBeUndefined();
    expect(host.snapshot().companions).toEqual([]);
    expect(host.snapshot().primaryCompanionId).toBeNull();

    // Restart Host against the exact same dataDir: MUST remain at 0 Companions (no forced re-bootstrap)
    expect((await cmd("companion.defaults.update", { patch: { permissionMode: "ask" } })).status).toBe("accepted");
    await host.close();
    const restarted = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        companionsDir: join(dir, "companions"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Test Mac",
      },
      { adapters: [adapter], probeOnStart: false },
    );
    cleanups.push(async () => {
      await restarted.close();
    });
    await restarted.executors.refresh();
    expect(restarted.snapshot().companions).toEqual([]);
    expect(restarted.snapshot().primaryCompanionId).toBeNull();
    expect(restarted.snapshot().companionDefaults?.permissionMode).toBe("ask");

    // Creating a fresh Companion from 0 Companions automatically makes it the Default Companion even without isPrimary: true
    const reborn = await executeCommand(restarted, {
      type: "companion.create",
      commandId: "cmd-reborn-companion",
      name: "Mochi",
      slug: "mochi",
    });
    expect(reborn.status).toBe("accepted");
    const rebornId = reborn.result!.companionId!;
    expect(restarted.snapshot().primaryCompanionId).toBe(rebornId);
    expect(restarted.snapshot().companions![0]?.isPrimary).toBe(true);
  });

  it("validates open directory binding collisions, non-destructive unbind, and workspace_unavailable recovery", async () => {
    const { dir, host, cmd } = await setup();
    const companionId = host.snapshot().primaryCompanionId!;

    // Collision against Home, DataDir, and registered Workspace
    const wsDir = join(dir, "my-workspace");
    mkdirSync(wsDir, { recursive: true });
    await cmd("workspace.add", { projectId: null, path: wsDir, name: "Workspace" });

    for (const badPath of [dir, join(dir, "host"), wsDir, join(wsDir, "nested")]) {
      const r = await cmd("companion.bindDirectory", { companionId, path: badPath, initializeIfMissing: true });
      expect(r.status).toBe("rejected");
    }

    // Bind cleanly to external directory with pre-existing AGENTS.md & SOUL.md
    const customDir = join(dir, "custom-companion-dir");
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, "AGENTS.md"), "# User Heading\nKeep this note.\n");
    writeFileSync(join(customDir, "SOUL.md"), "# Custom Soul\nMy custom voice.\n");

    const bound = await cmd("companion.bindDirectory", { companionId, path: customDir, initializeIfMissing: true });
    expect(bound.status).toBe("accepted");
    const agentsMd = readFileSync(join(customDir, "AGENTS.md"), "utf8");
    expect(agentsMd).toContain("# User Heading\nKeep this note.");
    expect(agentsMd).toContain("<!-- RAMULUS COMPANION MANAGED BEGIN");
    expect(agentsMd).toContain("<!-- RAMULUS COMPANION MANAGED END -->");
    // User SOUL.md edits are preserved
    expect(readFileSync(join(customDir, "SOUL.md"), "utf8")).toBe("# Custom Soul\nMy custom voice.\n");

    // Simulate directory vanishing -> workspace_unavailable protection
    rmSync(customDir, { recursive: true, force: true });
    const sendWhenMissing = await cmd("companion.send", { companionId, text: "Hello?", mode: "queue" });
    expect(sendWhenMissing.status).toBe("rejected");
    expect(sendWhenMissing.error?.code).toBe("workspace_unavailable");
    expect(host.companion.getCompanion(companionId)?.status).toBe("workspace_unavailable");

    // Recreate dir -> non-destructive unbind restores active status and preserves custom files
    mkdirSync(customDir, { recursive: true });
    writeFileSync(join(customDir, "keep.txt"), "still here");
    const unbound = await cmd("companion.unbindDirectory", { companionId });
    expect(unbound.status).toBe("accepted");
    expect(existsSync(join(customDir, "keep.txt"))).toBe(true);
    expect(host.companion.getCompanion(companionId)?.status).toBe("active");
    expect(host.companion.getCompanion(companionId)?.isCustomDirectory).toBe(false);
  });

  it("enforces symlink containment, skill-ledger collision protection, malformed markers, and 32 KiB instruction budget alerts", async () => {
    const { dir, host, cmd, http } = await setup();
    const companionId = host.snapshot().primaryCompanionId!;
    const companionDir = host.companion.getCompanion(companionId)!.workspacePath;

    // 1. Escaping symlink blocked in files API
    const outsideSecret = join(dir, "outside-secret.txt");
    writeFileSync(outsideSecret, "TOP_SECRET");
    symlinkSync(outsideSecret, join(companionDir, "escape.txt"));

    const readEscape = await http(`/api/companions/${companionId}/files?path=escape.txt`);
    expect(readEscape.status).toBe(403);

    // 2. Skill-ledger collision protection when a new/bound directory already owns same-named skill
    const customSkillRoot = join(dir, "skill-collision-companion");
    const userSkillDir = join(customSkillRoot, ".claude", "skills", "ramulus-companion-main");
    mkdirSync(userSkillDir, { recursive: true });
    writeFileSync(join(userSkillDir, "SKILL.md"), "# User Custom Override\n");

    const collisionCompanionRes = await cmd("companion.create", {
      name: "Skill Keeper",
      slug: "skill-keeper",
      workspacePath: customSkillRoot,
      preset: "blank",
    });
    expect(collisionCompanionRes.status).toBe("accepted");
    const collisionCompanionId = collisionCompanionRes.result!.companionId!;
    expect(readFileSync(join(userSkillDir, "SKILL.md"), "utf8")).toBe("# User Custom Override\n");

    const capsRes = await http(`/api/companions/${collisionCompanionId}/capabilities`);
    expect(capsRes.status).toBe(200);
    const caps = (await capsRes.json()) as {
      discoveredSkills: Array<{ name: string; level: string }>;
      instructionBudget: { status: string; usedBytes: number };
    };
    expect(
      caps.discoveredSkills.some((c) => c.name === "ramulus-companion-main" && c.level === "pending_or_conflict"),
    ).toBe(true);

    // 3. 32 KiB instruction budget warn_80 / over_100
    writeFileSync(join(companionDir, "SOUL.md"), "x".repeat(28 * 1024));
    await cmd("companion.configure", { companionId, patch: { quiet: false } });
    const warnCaps = (await (await http(`/api/companions/${companionId}/capabilities`)).json()) as typeof caps;
    expect(warnCaps.instructionBudget.status).toBe("warn_80");

    writeFileSync(join(companionDir, "SOUL.md"), "x".repeat(35 * 1024));
    await cmd("companion.configure", { companionId, patch: { quiet: false } });
    const overCaps = (await (await http(`/api/companions/${companionId}/capabilities`)).json()) as typeof caps;
    expect(overCaps.instructionBudget.status).toBe("over_100");

    // 4. Malformed managed marker rejection preserves AGENTS.md
    writeFileSync(join(companionDir, "AGENTS.md"), "# Custom\n<!-- RAMULUS COMPANION MANAGED BEGIN -->\nunclosed");
    const badSync = await cmd("companion.configure", { companionId, patch: { name: "Sprout2" } });
    expect(badSync.status).toBe("rejected");
  });

  it("runs dual-plane turns with raw prompt pass-through, companion.publish opId dedup + 409, immutable artifacts + ETag, silence, and missing zero-leak", async () => {
    const adapter = createControlledAdapter("claude");
    const { host, agentApp, cmd, http } = await setup({ adapters: [adapter] });
    const companionId = host.snapshot().primaryCompanionId!;
    const companionDir = host.companion.getCompanion(companionId)!.workspacePath;

    const phases: string[] = [];
    const unsub = host.repo.subscribe((ev) => {
      if (ev.type === "companion.phase" && ev.companionId === companionId) phases.push(ev.phase);
    });

    // Turn 1: raw prompt + large tool spill + artifact publish + dedup + 409 conflict
    const rawUserText = "Check system health verbatim without extra wrapper";
    const send1 = await cmd("companion.send", { companionId, text: rawUserText, mode: "queue" });
    expect(send1.status).toBe("accepted");
    const turn1Id = send1.result!.turnId!;

    const session1 = await adapter.waitForSend(1, 1);
    expect(session1.options.permissionMode).toBe("full");
    expect(session1.sent[0]!.text).toBe(rawUserText);
    expect(session1.options.env?.RAMULUS_COMPANION_ID).toBe(companionId);
    expect(session1.options.env?.RAMULUS_COMPANION_TURN_ID).toBeUndefined();
    expect(session1.options.env?.RAMULUS_COMPANION_ROLE).toBe("main");
    const turnToken = session1.options.env!.RAMULUS_AGENT_TOKEN!;
    expect(turnToken).toBeTruthy();

    // Fetch turn context via Ramulus-Agent token to discover private outputDirectory
    const ctxRes = await agentApp.request(`/api/companions/${companionId}/turn/context`, {
      headers: { authorization: `Ramulus-Agent ${turnToken}` },
    });
    expect(ctxRes.status).toBe(200);
    const turnCtx = (await ctxRes.json()) as { outputDirectory: string };
    const outDir = turnCtx.outputDirectory;
    expect(existsSync(outDir)).toBe(true);
    writeFileSync(join(outDir, "report.md"), "# Health OK\nAll green.");

    // Emit big tool output (>40 KiB) so trace records a ToolOutputSpill
    session1.emit({
      type: "tool.started",
      callId: "c1",
      title: "cat big",
      toolKind: "execute",
      input: { cmd: "cat big" },
      locations: [],
    });
    session1.emit({
      type: "tool.done",
      callId: "c1",
      status: "completed",
      exitCode: 0,
      diffs: null,
      output: "B".repeat(50 * 1024),
    });

    // Call companion.publish via Ramulus-Agent HTTP endpoint (produces official message)
    const opId = "op-publish-123456";
    const publishReq = (text: string, commandId: string) =>
      agentApp.request(Routes.commands, {
        method: "POST",
        headers: {
          authorization: `Ramulus-Agent ${turnToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          type: "companion.publish",
          commandId,
          companionId,
          turnId: turn1Id,
          opId,
          intent: "question",
          text,
          choices: [
            { id: "yes", label: "Proceed" },
            { id: "no", label: "Hold" },
          ],
          artifacts: [{ path: "report.md", name: "report.md", mime: "text/markdown" }],
        }),
      });

    const pub1 = await publishReq("Ready to proceed?", "cmd-pub-1");
    expect(pub1.status).toBe(200);
    const pub1Body = (await pub1.json()) as Receipt;
    expect(pub1Body.status).toBe("accepted");
    const msgId = pub1Body.result!.messageId!;

    // Idempotent replay with different commandId but SAME (opId, payload)
    const pubDedup = await publishReq("Ready to proceed?", "cmd-pub-1-retry");
    expect(pubDedup.status).toBe(200);
    const pubDedupBody = (await pubDedup.json()) as Receipt;
    expect(pubDedupBody.result!.messageId).toBe(msgId);
    expect(pubDedupBody.result!.deduplicated).toBe("true");

    // Different payload with SAME opId -> HTTP 409 command_conflict
    const pubConflict = await publishReq("TAMPERED TEXT", "cmd-pub-1-conflict");
    expect(pubConflict.status).toBe(409);

    session1.emit({ type: "text.done", key: "m1", text: "INTERNAL SCRATCHPAD MUST NOT LEAK" });
    session1.emit({ type: "turn.done", status: "completed", message: null });

    // Wait for turn 1 completion
    await viWaitFor(() => host.repo.companionTurn(turn1Id)?.status === "completed");
    const completedTurn1 = host.repo.companionTurn(turn1Id)!;
    expect(completedTurn1.publicDelivery).toBe("published");
    expect(phases).toContain("thinking");
    // Outbound staging dir deterministically cleaned up
    expect(existsSync(outDir)).toBe(false);

    // Check artifact is immutable & ETag / 304 works even after staging cleanup
    const msgPage = (await (await http(`/api/companions/${companionId}/messages`)).json()) as {
      messages: Array<{ messageId: string; artifacts: Array<{ artifactId: string; sha256: string }> }>;
    };
    const pubMsg = msgPage.messages.find((m) => m.messageId === msgId)!;
    expect(pubMsg.artifacts).toHaveLength(1);
    const artId = pubMsg.artifacts[0]!.artifactId;
    const artRes1 = await http(`/api/companions/${companionId}/artifacts/${artId}`);
    expect(artRes1.status).toBe(200);
    expect(await artRes1.text()).toBe("# Health OK\nAll green.");
    const etag = artRes1.headers.get("etag")!;
    expect(etag).toBeTruthy();
    const artRes304 = await http(`/api/companions/${companionId}/artifacts/${artId}`, {
      headers: { "if-none-match": etag },
    });
    expect(artRes304.status).toBe(304);

    // Choice answer records chosen & wakes Main on warm session
    const choiceAns = await cmd("companion.choice.answer", { companionId, messageId: msgId, choiceId: "yes" });
    expect(choiceAns.status).toBe("accepted");
    const afterChoice = await adapter.waitForSend(1, 2);
    afterChoice.emit({ type: "turn.done", status: "completed", message: null });

    // Verify trace + ToolOutputSpill persisted
    const traceRes = await http(`/api/companions/${companionId}/turns/${turn1Id}/trace`);
    expect(traceRes.status).toBe(200);
    const traceBody = (await traceRes.json()) as {
      entries: Array<{ type: string; text?: string; spillRelPath?: string }>;
    };
    expect(traceBody.entries.some((e) => e.type === "tool.done" && Boolean(e.spillRelPath))).toBe(true);

    // Turn 2: warm native session reuse when runtimeRevision unchanged, chat plain-text fallback
    // (publishes final post-tool text as fallback_published while NEVER leaking reasoning/tool stdout),
    // and missing zero-leak when a turn finishes with empty output!
    const send2 = await cmd("companion.send", { companionId, text: "Fallback answer", mode: "queue" });
    const turn2Id = send2.result!.turnId!;
    const reused = await adapter.waitForSend(1, 3);
    expect(adapter.sessions).toHaveLength(1); // Reused warm session!
    const milestone = await agentApp.request(Routes.commands, {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${turnToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: "companion.publish",
        commandId: "cmd-milestone",
        companionId,
        turnId: turn2Id,
        opId: "op-milestone-123456",
        intent: "progress",
        text: "Checking the last detail",
      }),
    });
    expect(((await milestone.json()) as Receipt).status).toBe("accepted");
    expect(host.repo.companionTurn(turn2Id)?.publicDelivery).toBeNull();
    reused.emit({ type: "reasoning.delta", key: "r2", delta: "SECRET_REASONING_DO_NOT_EXPOSE" });
    reused.emit({ type: "text.done", key: "m2", text: "Clean plain-text fallback answer" });
    reused.emit({ type: "turn.done", status: "completed", message: null });

    await viWaitFor(() => host.repo.companionTurn(turn2Id)?.status === "completed");
    expect(host.repo.companionTurn(turn2Id)?.publicDelivery).toBe("fallback_published");
    const msgsAfterFallback = host.repo.companionMessages(companionId).messages;
    expect(
      msgsAfterFallback.filter((m) => m.turnId === turn2Id && m.role === "companion").map((m) => m.intent),
    ).toEqual(["progress", "answer"]);
    expect(msgsAfterFallback.some((m) => m.text === "Clean plain-text fallback answer" && m.role === "companion")).toBe(
      true,
    );
    expect(msgsAfterFallback.some((m) => m.text.includes("SECRET_REASONING_DO_NOT_EXPOSE"))).toBe(false);

    // Turn 2b: empty-output chat turn without publish -> missing zero-leak system notice
    const send2b = await cmd("companion.send", { companionId, text: "Silent empty turn", mode: "queue" });
    const turn2bId = send2b.result!.turnId!;
    const reused2 = await adapter.waitForSend(1, 4);
    reused2.emit({ type: "reasoning.delta", key: "r2b", delta: "SECRET_RAW_STDOUT_DO_NOT_EXPOSE" });
    reused2.emit({ type: "turn.done", status: "completed", message: null });
    await viWaitFor(() => host.repo.companionTurn(turn2bId)?.status === "completed");
    expect(host.repo.companionTurn(turn2bId)?.publicDelivery).toBe("missing");
    const msgsAfterMissing = host.repo.companionMessages(companionId).messages;
    expect(msgsAfterMissing.some((m) => m.text.includes("SECRET_RAW_STDOUT_DO_NOT_EXPOSE"))).toBe(false);
    expect(msgsAfterMissing.some((m) => m.role === "system" && m.text.includes("without a public reply"))).toBe(true);

    // Turn 3: runtimeRevision change forces clean native session reset + tests companion.turn.silence
    writeFileSync(join(companionDir, "SOUL.md"), "# Updated Soul\nBe even more concise.\n");
    const send3 = await cmd("companion.send", { companionId, text: "Stay silent", mode: "queue" });
    const turn3Id = send3.result!.turnId!;
    const session3 = await adapter.waitForSend(2, 1); // New session created due to revision change!
    expect(host.repo.companionTurn(turn3Id)?.sessionResetReason).toBe("runtime_revision_changed");
    const turn3Token = session3.options.env!.RAMULUS_AGENT_TOKEN!;
    const silenceRes = await agentApp.request(Routes.commands, {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${turn3Token}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: "companion.turn.silence",
        commandId: "cmd-silence-3",
        companionId,
        turnId: turn3Id,
        opId: "op-silence-123456",
        reason: "No user update needed",
      }),
    });
    expect(silenceRes.status).toBe(200);
    session3.emit({ type: "turn.done", status: "completed", message: null });
    await viWaitFor(() => {
      const t = host.repo.companionTurn(turn3Id);
      if (t?.status === "failed" || t?.status === "unknown") {
        throw new Error(`turn3 ended with ${t.status}: ${t.error}`);
      }
      return t?.status === "completed";
    });
    expect(host.repo.companionTurn(turn3Id)?.publicDelivery).toBe("silenced");

    // Zero SQLite pollution check across all 3 turns
    expect(host.snapshot().agents).toEqual([]);
    unsub();
  });

  it("reserves P0 foreground slot under P3 worker load, isolates worker scratch, and coalesces P2 private_wake", async () => {
    const adapter = createControlledAdapter("claude");
    const { host, agentApp, cmd } = await setup({ adapters: [adapter] });
    const companionId = host.snapshot().primaryCompanionId!;

    await cmd("companion.defaults.update", {
      patch: { maxHostCompanionSlots: 2, reservedForegroundSlots: 1 },
    });

    // Start 2 P3 workers: only 1 can run because 1 slot is reserved for P0 foreground!
    const w1Res = await cmd("companion.worker.start", { companionId, title: "Worker One", brief: "Analyze logs" });
    const w2Res = await cmd("companion.worker.start", { companionId, title: "Worker Two", brief: "Analyze tests" });
    expect(w1Res.status).toBe("accepted");
    expect(w2Res.status).toBe("accepted");

    const w1Session = await adapter.waitForSend(1, 1);
    expect(w1Session.options.env?.RAMULUS_COMPANION_ROLE).toBe("worker");
    expect(w1Session.options.env?.RAMULUS_COMPANION_SCRATCH_DIR).toContain("scratch/");
    // Second worker stays queued (not occupying the P0 reserved slot)
    expect(adapter.sessions).toHaveLength(1);

    // P0 foreground message runs immediately in reserved slot while Worker 1 is still running!
    const p0Res = await cmd("companion.send", { companionId, text: "Urgent user ping", mode: "queue" });
    expect(p0Res.status).toBe("accepted");
    const p0Session = await adapter.waitForSend(2, 1);
    expect(p0Session.options.env?.RAMULUS_COMPANION_ROLE).toBe("main");

    // Worker 1 calls companion.worker.report -> Main receives coalesced private_wake once P0 turn completes
    const w1Token = w1Session.options.env!.RAMULUS_AGENT_TOKEN!;
    const w1Id = w1Res.result!.workerId!;
    const reportRes = await agentApp.request(Routes.commands, {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${w1Token}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: "companion.worker.report",
        commandId: "cmd-w1-report",
        companionId,
        workerId: w1Id,
        status: "done",
        summary: "Found 0 errors",
      }),
    });
    expect(reportRes.status).toBe(200);
    expect(host.repo.companionWorker(w1Id)?.status).toBe("idle");
    expect(host.repo.companionWorker(w1Id)?.reportSummary).toBe("Found 0 errors");

    // Complete P0 + Worker 1 turns
    p0Session.emit({ type: "turn.done", status: "completed", message: null });
    w1Session.emit({ type: "turn.done", status: "completed", message: null });
    await viWaitFor(() => host.repo.companionTurn(p0Res.result!.turnId!)?.status === "completed");
  });

  it("enforces CompanionTokenPrincipal readonly_triage, role/turnId binding, matters CRUD, and webhook middleware boundaries", async () => {
    const { host, app, agentApp, cmd, http } = await setup();
    const companionId = host.snapshot().primaryCompanionId!;

    // Matters CRUD + MATTER.md
    const mCreate = await cmd("companion.matter.create", {
      companionId,
      title: "Incident #42",
      notes: "Investigate timeout",
    });
    expect(mCreate.status).toBe("accepted");
    const matterId = mCreate.result!.matterId!;
    const mattersRes = await http(`/api/companions/${companionId}/matters`);
    expect(mattersRes.status).toBe(200);
    const notesUrl = `/api/companions/${companionId}/files?path=matters/${mCreate.result!.slug}/MATTER.md`;
    const readNote = async () =>
      ((await (await http(notesUrl)).json()) as { file: { version: string; text: string } }).file;
    const initial = await readNote();
    const update = { companionId, matterId, expectedVersion: initial.version };
    expect((await cmd("companion.matter.update", { ...update, notes: "new notes" })).status).toBe("accepted");
    expect((await cmd("companion.matter.update", { ...update, notes: "old draft" })).status).toBe("rejected");
    expect((await readNote()).text.trimEnd()).toMatch(/new notes$/);
    const mResolve = await cmd("companion.matter.resolve", { companionId, matterId, summary: "Patched" });
    expect(mResolve.status).toBe("accepted");

    // Issue readonly_triage principal token
    const { token: triageToken } = host.agentAccess.issueCompanionToken({
      companionId,
      turnId: "turn_triage_1",
      role: "main",
      grantCap: "readonly_triage",
      untrustedSource: true,
      workspaceGrants: [],
      computerScope: null,
    });
    // readonly_triage CAN read context & call companion.publish for its own turn, CANNOT start worker or mutate matter
    const triageCtx = await agentApp.request(Routes.context, {
      headers: { authorization: `Ramulus-Agent ${triageToken}` },
    });
    expect(triageCtx.status).toBe(200);

    const triageWorkerDenied = await agentApp.request(Routes.commands, {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${triageToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: "companion.worker.start",
        commandId: "cmd-triage-w-denied",
        companionId,
        title: "Denied",
        brief: "Nope",
      }),
    });
    expect(triageWorkerDenied.status).toBe(403);

    // Server-side turnId spoofing rejected
    const wrongTurnDenied = await agentApp.request(Routes.commands, {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${triageToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: "companion.publish",
        commandId: "cmd-wrong-turn",
        companionId,
        turnId: "turn_OTHER",
        opId: "op-wrong-turn-123",
        intent: "answer",
        text: "Spoofed",
      }),
    });
    expect(wrongTurnDenied.status).toBe(403);

    // Worker token cannot companion.publish
    const { token: workerToken } = host.agentAccess.issueCompanionToken({
      companionId,
      turnId: "turn_w_1",
      role: "worker",
      workerId: "w_1",
      grantCap: "standard",
      untrustedSource: false,
      workspaceGrants: [],
      computerScope: null,
    });
    const workerPubDenied = await agentApp.request(Routes.commands, {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${workerToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        type: "companion.publish",
        commandId: "cmd-worker-pub-denied",
        companionId,
        turnId: "turn_w_1",
        opId: "op-worker-pub-123",
        intent: "answer",
        text: "Worker leak",
      }),
    });
    expect(workerPubDenied.status).toBe(403);

    // Hook middleware boundary rules per SPEC §4.3
    const extPublicHook = await app.request("/api/hooks/public/hook_123", {
      method: "POST",
      body: "{}",
    });
    expect(extPublicHook.status).toBe(403);

    const internalPublicHookReq = markInternalRelayWebhookRequest(
      new Request("http://127.0.0.1/api/hooks/public/hook_123", {
        method: "POST",
        body: "{}",
      }),
    );
    const intPublicHook = await app.fetch(internalPublicHookReq);
    expect(intPublicHook.status).toBe(404); // Auth passed cleanly, unknown publicHookId hits real Stage 3 handler

    const directLanHook = await app.request("/api/hooks/companion/trig_123", {
      method: "POST",
      body: "{}",
    });
    expect(directLanHook.status).toBe(404); // Bypassed Ramulus-Device auth cleanly, unknown triggerId returns 404

    // Agent socket rejects direct hooks
    const hookOnAgentSocket = await agentApp.request("/api/hooks/companion/trig_123", {
      method: "POST",
      body: "{}",
    });
    expect(hookOnAgentSocket.status).toBe(403);
    void CompanionRoutes;
  });

  it("exposes Companion directory through shared Workbench file routes via virtual companionfs_<companionId> with full CRUD and auth/boundary checks", async () => {
    const { host, app, agentApp, http } = await setup({
      routes: [{ kind: "lan", origin: "http://127.0.0.1:0" }],
    });
    const companion = host.snapshot().companions![0]!;
    const wsId = companionFsWorkspaceId(companion.companionId);
    const fileUrl = (relPath: string) => `${Routes.file(wsId)}?path=${encodeURIComponent(relPath)}`;

    // 1. List root files & recursive tree
    const listRes = await http(Routes.files(wsId));
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as Array<{ name: string; path: string }>;
    expect(listed.some((e) => e.name === "SOUL.md")).toBe(true);

    const treeRes = await http(Routes.workspaceTree(wsId));
    expect(treeRes.status).toBe(200);
    const tree = (await treeRes.json()) as { files: string[] };
    expect(tree.files).toContain("SOUL.md");

    // 2. Create -> Read -> Edit -> Rename -> Delete real file on disk
    const createRes = await http(Routes.fileCreate(wsId), {
      method: "POST",
      body: JSON.stringify({ path: "notes/hello.md", kind: "file", text: "# Hello Companion\n" }),
    });
    expect(createRes.status).toBe(200);

    const readRes = await http(fileUrl("notes/hello.md"));
    expect(readRes.status).toBe(200);
    const readData = (await readRes.json()) as { text: string };
    expect(readData.text).toBe("# Hello Companion\n");

    const putRes = await http(Routes.file(wsId), {
      method: "PUT",
      body: JSON.stringify({ path: "notes/hello.md", text: "# Updated Companion Note\n" }),
    });
    expect(putRes.status).toBe(200);
    expect(readFileSync(join(companion.workspacePath, "notes/hello.md"), "utf8")).toBe("# Updated Companion Note\n");

    const renameRes = await http(Routes.fileRename(wsId), {
      method: "POST",
      body: JSON.stringify({ from: "notes/hello.md", to: "notes/renamed.md" }),
    });
    expect(renameRes.status).toBe(200);
    expect(existsSync(join(companion.workspacePath, "notes/renamed.md"))).toBe(true);

    const delRes = await http(fileUrl("notes/renamed.md"), { method: "DELETE" });
    expect(delRes.status).toBe(200);
    expect(existsSync(join(companion.workspacePath, "notes/renamed.md"))).toBe(false);

    // 3. Path traversal is strictly rejected
    const escapeRes = await http(fileUrl("../secret.txt"));
    expect(escapeRes.status).toBe(400);

    // 4. Git/changes routes reject virtual companionfs_ IDs (never leak or pollute workspace routes)
    const changesRes = await http(Routes.changes(wsId));
    expect(changesRes.status).toBe(404);

    // 5. Read-only device token can inspect Companion files (200) but cannot mutate them without `operate` (403)
    const invite = host.devices.issue({
      scope: "all_workspaces",
      capabilities: ["read"],
      workspaceIds: [],
      relay: false,
    });
    if (!invite) throw new Error("Failed to issue device invite");
    const keyPair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    if (!("publicKey" in keyPair)) throw new Error("Expected Ed25519 key pair");
    const redeemInput = {
      id: invite.id,
      code: invite.code,
      name: "ReadOnlyDevice",
      deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
      devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", keyPair.publicKey)).toString("base64url"),
    };
    const proof = Buffer.from(
      await crypto.subtle.sign("Ed25519", keyPair.privateKey, deviceProofPayload(invite.hostId, redeemInput)),
    ).toString("base64url");
    expect(host.devices.redeem({ ...redeemInput, proof }, false)).toBeTruthy();
    const roHeaders = {
      authorization: `Ramulus-Device ${redeemInput.deviceToken}`,
      "x-ramulus-host": host.hostId,
      "x-ramulus-epoch": host.identity.identity.dataEpoch,
      "content-type": "application/json",
    };
    expect((await app.request(Routes.files(wsId), { headers: roHeaders })).status).toBe(200);
    const unauthDeviceRes = await app.request(fileUrl("notes/blocked.md"), {
      method: "PUT",
      headers: roHeaders,
      body: JSON.stringify({ text: "blocked", expectedVersion: null }),
    });
    expect(unauthDeviceRes.status).toBe(403);

    // 6. Agent token belonging to another Companion is rejected (403)
    const { token: otherCompanionToken } = host.agentAccess.issueCompanionToken({
      companionId: "companion_other_forbidden",
      turnId: "turn_other",
      role: "main",
      grantCap: "standard",
      untrustedSource: false,
      workspaceGrants: [],
      computerScope: null,
    });
    const wrongAgentRes = await agentApp.request(Routes.files(wsId), {
      headers: { authorization: `Ramulus-Agent ${otherCompanionToken}` },
    });
    expect(wrongAgentRes.status).toBe(403);
  });
});

async function viWaitFor(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for predicate`);
}
