import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command, CompanionRoutes } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";

async function waitFor(pred: () => boolean, timeoutMs = 4000, label = "predicate"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

describe("Companion Mode Ramulbot parity & experience overhaul (Host E2E)", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  async function setup(label: string) {
    const dir = mkdtempSync(join(tmpdir(), `ramulus-companion-parity-${label}-`));
    const adapter = createControlledAdapter("claude");
    const host = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        companionsDir: join(dir, "companions"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: `Parity ${label}`,
      },
      {
        adapters: [adapter],
        probeOnStart: false,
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
      await host.remoteAccess.getStatus().catch(() => {});
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const cmd = (type: Parameters<typeof executeCommand>[1]["type"], payload: Record<string, unknown>) =>
      executeCommand(
        host,
        Command.parse({
          commandId: `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          type,
          ...payload,
        }),
      );

    return { dir, adapter, host, app, agentApp, operatorHeaders, cmd };
  }

  it("uploads Companion-scoped attachments, persists user artifacts, streams Range 206, and tracks real SQLite unreadCount + companion.markRead", async () => {
    const { adapter, host, app, agentApp, operatorHeaders, cmd } = await setup("attachments-unread");

    const created = await cmd("companion.create", { name: "Mochi", isPrimary: true, pinned: true });
    const companionId = String(created.result?.companionId ?? "");
    expect(companionId).toBeTruthy();
    expect(host.repo.companion(companionId)?.pinned).toBe(true);

    // 1. Upload attachment directly via Companion-scoped endpoint (no Workbench workspace needed)
    const contentText = "0123456789abcdefghij";
    const uploadRes = await app.request(CompanionRoutes.companionAttachments(companionId), {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({
        kind: "file",
        name: "notes.txt",
        mime: "text/plain",
        dataBase64: Buffer.from(contentText, "utf8").toString("base64"),
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploadedRef = (await uploadRes.json()) as { id: string; name: string; mime: string };
    expect(uploadedRef.name).toBe("notes.txt");

    // 2. Send user message with uploaded attachment
    const sendReceipt = await cmd("companion.send", {
      companionId,
      text: "Check this attachment please",
      attachments: [uploadedRef],
    });
    const userMsgId = String(sendReceipt.result?.messageId ?? "");
    const storedMsg = host.repo
      .companionMessages(companionId, { limit: 10 })
      .messages.find((m) => m.messageId === userMsgId);
    expect(storedMsg?.artifacts).toHaveLength(1);
    const artId = storedMsg!.artifacts[0]!.artifactId;
    expect(storedMsg!.artifacts[0]!.name).toBe("notes.txt");

    // 3. List Companion artifacts & verify HTTP Range 206 partial content streaming
    const listRes = await app.request(CompanionRoutes.companionArtifacts(companionId), { headers: operatorHeaders });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as Array<{ artifactId: string }>;
    expect(listBody.some((a) => a.artifactId === artId)).toBe(true);

    const rangeRes = await app.request(CompanionRoutes.companionArtifact(companionId, artId), {
      headers: { authorization: `Bearer ${host.token}`, range: "bytes=0-4" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("accept-ranges")).toBe("bytes");
    expect(rangeRes.headers.get("content-range")).toBe(`bytes 0-4/${contentText.length}`);
    expect(await rangeRes.text()).toBe("01234");

    // 4. Publish via authenticated Companion turn token -> real SQLite unreadCount becomes 1
    const turn1Id = String(sendReceipt.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);
    const companionTok1 = s1.options.env?.RAMULUS_AGENT_TOKEN ?? "";
    expect(companionTok1).toBeTruthy();
    const pub1 = await agentApp.request("/api/commands", {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${companionTok1}`, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: "cmd-pub-0001",
        type: "companion.publish",
        companionId,
        turnId: turn1Id,
        opId: "op-publish-001",
        intent: "answer",
        text: "Got your notes!",
      }),
    });
    expect(pub1.status).toBe(200);
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => (host.repo.companionSummary(companionId)?.unreadCount ?? 0) === 1, 3000, "unreadCount === 1");

    // 5. Mark read with seq=0 (clamps to latestSeq) -> unreadCount becomes 0
    await cmd("companion.markRead", { companionId, lastReadSeq: 0 });
    expect(host.repo.companionSummary(companionId)?.unreadCount).toBe(0);

    // 6. Send a second turn -> new Companion reply still increments unreadCount back to 1 (never broken by clamping!)
    const send2Receipt = await cmd("companion.send", { companionId, text: "Second message" });
    const turn2Id = String(send2Receipt.result?.turnId ?? "");
    await adapter.waitForSend(1, 2);
    const pub2 = await agentApp.request("/api/commands", {
      method: "POST",
      headers: {
        authorization: `Ramulus-Agent ${adapter.sessions.at(-1)?.options.env?.RAMULUS_AGENT_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        commandId: "cmd-pub-0002",
        type: "companion.publish",
        companionId,
        turnId: turn2Id,
        opId: "op-publish-002",
        intent: "answer",
        text: "Second reply!",
      }),
    });
    expect(pub2.status).toBe(200);
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(
      () => (host.repo.companionSummary(companionId)?.unreadCount ?? 0) === 1,
      3000,
      "second unreadCount === 1",
    );
  });

  it("leaves native user confirmations pending even when Full access covers tool requests", async () => {
    const { adapter, app, operatorHeaders, cmd } = await setup("manual-input");
    const created = await cmd("companion.create", { name: "Kuro", isPrimary: true });
    const companionId = String(created.result?.companionId);
    await cmd("companion.configure", { companionId, patch: { permissionMode: "full" } });
    const sent = await cmd("companion.send", { companionId, text: "Check the connection" });
    const session = await adapter.waitForSend(1, 1);
    for (const id of ["login", "tool"]) {
      session.emit({
        type: "permission.requested",
        requestId: id,
        title: id,
        detail: null,
        toolCallId: null,
        options: [
          { id: "accept", kind: "allow_once", label: "Accept", requiresUserInput: id === "login" },
          { id: "deny", kind: "reject_once", label: "Deny" },
        ],
      });
    }
    await waitFor(() => session.answers.some((a) => a.requestId === "tool"));
    expect(session.answers.some((a) => a.requestId === "login")).toBe(false);
    const pending = await app.request(CompanionRoutes.companionPermissions(companionId), { headers: operatorHeaders });
    expect(await pending.json()).toMatchObject([{ requestId: "login" }]);
    await cmd("companion.permission.answer", {
      companionId,
      turnId: sent.result?.turnId,
      requestId: "login",
      decision: "deny",
    });
    session.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("handles native permission.requested -> human companion.permission.answer (rejecting Companion tokens) and non-deadlocking question.requested", async () => {
    const { adapter, host, app, agentApp, operatorHeaders, cmd } = await setup("permissions");
    const created = await cmd("companion.create", { name: "Kuro", isPrimary: true });
    const companionId = String(created.result?.companionId ?? "");
    await cmd("companion.configure", { companionId, patch: { permissionMode: "ask" } });

    const sent = await cmd("companion.send", { companionId, text: "Run a shell check" });
    const turnId = String(sent.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);

    // Native question.requested should be auto-answered immediately without blocking
    s1.emit({
      type: "question.requested",
      requestId: "q-native-1",
      questions: [
        {
          id: "q1",
          header: null,
          multiSelect: false,
          allowOther: false,
          prompt: "Pick one?",
          options: ["A", "B"].map((label) => ({ label, description: null })),
        },
      ],
    });
    await waitFor(() => s1.answers.some((a) => a.requestId === "q-native-1"), 2000, "question auto-answered");
    s1.emit({
      type: "question.requested",
      mode: "message",
      requestId: "q-message",
      questions: [
        { id: "q1", header: null, prompt: "Any preferences?", options: [], multiSelect: false, allowOther: true },
      ],
    });

    // Native permission.requested should pause and expose pending permission via HTTP & snapshot
    s1.emit({
      type: "permission.requested",
      requestId: "perm-1",
      toolCallId: null,
      title: "Run shell command",
      detail: "echo hello",
      options: [
        { id: "allow-once", kind: "allow_once", label: "Allow once" },
        { id: "allow-always", kind: "allow_always", label: "Always allow" },
        { id: "reject", kind: "reject_once", label: "Deny" },
      ],
    });
    const getPerms = async () => {
      const res = await app.request(CompanionRoutes.companionPermissions(companionId), { headers: operatorHeaders });
      return (await res.json()) as Array<{ requestId: string }>;
    };
    let perms: Array<{ requestId: string }> = [];
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      perms = await getPerms();
      if (perms.length === 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(perms).toHaveLength(1);
    expect(perms[0]!.requestId).toBe("perm-1");
    expect(s1.answers.some((a) => a.requestId === "q-message")).toBe(false);

    // Companion-scoped token MUST be rejected when trying to self-approve companion.permission.answer
    const companionToken = s1.options.env?.RAMULUS_AGENT_TOKEN;
    expect(companionToken).toBeTruthy();
    {
      const rejectRes = await agentApp.request("/api/commands", {
        method: "POST",
        headers: { authorization: `Ramulus-Agent ${companionToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          commandId: "cmd-companion-self-approve",
          type: "companion.permission.answer",
          companionId,
          turnId,
          requestId: "perm-1",
          decision: "allow",
        }),
      });
      expect(rejectRes.status).toBe(403);
    }

    // Human operator answers permission -> relays to native session & clears pending list
    await cmd("companion.permission.answer", { companionId, turnId, requestId: "perm-1", decision: "allow" });
    await waitFor(() => s1.answers.some((a) => a.requestId === "perm-1"), 2000, "permission relayed");
    expect(await getPerms()).toHaveLength(0);

    s1.emit({ type: "text.delta", key: "answer", delta: "Done!" });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(turnId)?.status === "completed", 3000, "turn completed");
  });

  it("resumes persisted nativeRef across idle/crash, supports companion.session.reset, and wires MCP library ONLY on standard Main sessions", async () => {
    const { adapter, host, cmd } = await setup("resume-mcp");

    // Register an MCP server in Host Library
    const libEntry = await cmd("library.add", {
      resource: {
        kind: "mcp",
        name: "github",
        server: {
          transport: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: [],
        },
      },
    });
    const entryId = String(libEntry.result?.entryId ?? libEntry.result?.id ?? "");
    expect(entryId).toBeTruthy();

    const created = await cmd("companion.create", { name: "Neko", isPrimary: true });
    const companionId = String(created.result?.companionId ?? "");
    await cmd("companion.configure", {
      companionId,
      patch: { libraryBindings: [{ entryId, mode: "enable" }] },
    });

    // Turn 1: starts fresh session with MCP library wired
    await cmd("companion.send", { companionId, text: "First turn" });
    const s1 = await adapter.waitForSend(1, 1);
    expect(s1.resumedFrom).toBeNull();
    const mcpNames = (s1.options.library?.servers ?? []).map((s) => s.name);
    expect(mcpNames.some((n) => n.includes("github"))).toBe(true);
    s1.emit({ type: "text.delta", key: "answer", delta: "Hello 1" });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companion(companionId)?.nativeRef !== null, 3000, "nativeRef persisted");
    const savedRef = host.repo.companion(companionId)!.nativeRef!;

    // Close warm session (simulates idle-close / restart) -> Turn 2 should resume(savedRef)
    host.companion.dispatcher.invalidateCompanionSession(companionId, "idle_close");
    await new Promise((r) => setTimeout(r, 20));
    expect(host.repo.companion(companionId)?.nativeRef).toEqual(savedRef);

    const send2 = await cmd("companion.send", { companionId, text: "Second turn after idle close" });
    const turn2Id = String(send2.result?.turnId ?? "");
    const s2 = await adapter.waitForSend(2, 1);
    expect(s2.resumedFrom).toEqual(savedRef);
    s2.emit({ type: "text.delta", key: "answer", delta: "Hello 2" });
    s2.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(turn2Id)?.status === "completed", 3000, "turn 2 completed");
    expect(host.repo.companionTurn(turn2Id)?.sessionContinuity).toBe("resumed");

    // Reset session explicitly -> Turn 3 starts fresh without resumedFrom
    await cmd("companion.session.reset", { companionId, reason: "user_reset" });
    expect(host.repo.companion(companionId)?.nativeRef).toBeNull();

    await cmd("companion.send", { companionId, text: "Third turn fresh" });
    const s3 = await adapter.waitForSend(3, 1);
    expect(s3.resumedFrom).toBeNull();
    s3.emit({ type: "text.delta", key: "answer", delta: "Hello 3" });
    s3.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("supports queued message withdrawal and retrying failed turns with structured failureCode", async () => {
    const { adapter, host, cmd } = await setup("withdraw-retry");
    const created = await cmd("companion.create", { name: "Sora", isPrimary: true });
    const companionId = String(created.result?.companionId ?? "");

    // Start turn 1 and hold it running
    const r1 = await cmd("companion.send", { companionId, text: "Long task 1" });
    const turn1Id = String(r1.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);

    // Queue turn 2 while turn 1 is running
    const r2 = await cmd("companion.send", { companionId, text: "Queued message to withdraw", mode: "queue" });
    const turn2Id = String(r2.result?.turnId ?? "");
    const msg2Id = String(r2.result?.messageId ?? "");

    // Cancel queued turn 2 with withdrawMessage=true -> removes public message!
    await cmd("companion.turn.cancel", { companionId, turnId: turn2Id, withdrawMessage: true });
    const msgsAfterWithdraw = host.repo.companionMessages(companionId, { limit: 20 }).messages;
    expect(msgsAfterWithdraw.some((m) => m.messageId === msg2Id)).toBe(false);

    // Fail turn 1 with rate limit error -> structured failureCode stored
    s1.emit({
      type: "error",
      code: "rate_limited",
      retryable: true,
      message: "429 rate_limit exceeded. Retry-After: 5",
    });
    await waitFor(() => host.repo.companionTurn(turn1Id)?.status === "failed", 3000, "turn 1 failed");
    expect(host.repo.companionTurn(turn1Id)?.failureCode).toBe("provider_rate_limit");

    // Retry turn 1 -> enqueues new turn with same input and completes
    const retryRes = await cmd("companion.turn.retry", { companionId, turnId: turn1Id });
    const retriedTurnId = String(retryRes.result?.turnId ?? "");
    const sRetry = await waitFor(
      () => adapter.sessions.some((sess) => sess.sent.length >= 2) || adapter.sessions.length >= 2,
      3000,
      "retry dispatched",
    ).then(() => adapter.sessions.at(-1)!);
    sRetry.emit({ type: "text.delta", key: "answer", delta: "Recovered cleanly!" });
    sRetry.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(retriedTurnId)?.status === "completed", 3000, "retried turn done");
  });

  it("wires ramulus-env built-in skills + L0 guidance, full Ramulus domain auth/SSE, and Computer/Browser companion_turn safety enforcement", async () => {
    const { adapter, host, agentApp, cmd } = await setup("ramulus-wiring");
    const ws = host.snapshot().workspaces[0]!;
    const created = await cmd("companion.create", { name: "Shiba", isPrimary: true });
    const companionId = String(created.result?.companionId ?? "");

    // Grant writable access on workspace + scoped Computer access
    await cmd("companion.grant.workspace", {
      companionId,
      scopeKind: "workspace",
      scopeId: ws.id,
      access: "workspace",
    });
    await cmd("companion.configure", {
      companionId,
      patch: {
        computerScope: {
          isolationMode: "background_only",
          allowedApps: ["Notes"],
          allowedAppsRestricted: true,
          blockedApps: ["1Password"],
          blockPasswordFields: true,
          maxActionsPerMinute: 10,
        },
      },
    });

    // 1. Standard Main turn receives `ramulus-env` built-ins + role-disjoint `ramulus-companion-main` + compact L0
    const sendRes = await cmd("companion.send", { companionId, text: "Inspect Ramulus capabilities" });
    const turnId = String(sendRes.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);
    const lib = s1.options.library;
    expect(lib).toBeDefined();
    expect(lib?.guidanceScenario).toBe("companion");
    expect(lib?.l0Bootstrap).toContain("ramulus-env");
    expect(lib?.l0Bootstrap).toContain("ramulus-companion-main");
    const skillNames = (lib?.skills ?? []).map((s) => s.name);
    expect(skillNames).toContain("ramulus-companion-main");
    expect(skillNames).toContain("ramulus-browser");
    expect(skillNames).toContain("ramulus-computer");
    expect(skillNames).toContain("ramulus-orchestration");
    expect(skillNames).toContain("ramulus-worktree");
    expect(skillNames).toContain("ramulus-plans");
    expect(skillNames).toContain("ramulus-spec");
    expect(skillNames).toContain("ramulus-history");
    expect(skillNames).toContain("ramulus-genui");
    expect(skillNames).not.toContain("ramulus-companion-worker");
    expect(skillNames).not.toContain("ramulus-companion-delegate");

    const companionToken = s1.options.env?.RAMULUS_AGENT_TOKEN ?? "";
    expect(companionToken).toBeTruthy();
    const companionHeaders = { authorization: `Ramulus-Agent ${companionToken}`, "content-type": "application/json" };

    // 2. GET /api/context reflects Companion scope accurately (no unscoped leak)
    const ctxRes = await agentApp.request("/api/context", { headers: companionHeaders });
    expect(ctxRes.status).toBe(200);
    const ctxJson = (await ctxRes.json()) as { scope: { allowedWorkspaceIds: string[] | null; readOnly?: boolean } };
    expect(ctxJson.scope.allowedWorkspaceIds).toContain(ws.id);
    expect(ctxJson.scope.readOnly).toBe(false);

    // 3. Agent lifecycle (create + send + stop + reports + SSE visibility) while keeping human-only agent.answer 403
    const createAg = await agentApp.request("/api/commands", {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({
        commandId: "cmd-companion-ag-create",
        type: "agent.create",
        workspaceId: ws.id,
        executor: "claude",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text: "Check repo",
        mentions: [],
      }),
    });
    expect(createAg.status).toBe(200);
    const createdAgBody = (await createAg.json()) as { result?: { agentId?: string } };
    const childAgentId = createdAgBody.result?.agentId ?? "";
    expect(childAgentId).toBeTruthy();

    const getAg = await agentApp.request(`/api/agents/${childAgentId}`, { headers: companionHeaders });
    expect(getAg.status).toBe(200);

    const stopAg = await agentApp.request("/api/commands", {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({ commandId: "cmd-companion-ag-stop", type: "agent.stop", agentId: childAgentId }),
    });
    expect(stopAg.status).toBe(200);

    const answerBlocked = await agentApp.request("/api/commands", {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({
        commandId: "cmd-companion-ag-answer-block",
        type: "agent.answer",
        agentId: childAgentId,
        requestId: "req-x",
        answer: { kind: "permission", optionId: "allow" },
      }),
    });
    expect(answerBlocked.status).toBe(403);

    const reportsRes = await agentApp.request("/api/orchestration/reports", { headers: companionHeaders });
    expect(reportsRes.status).toBe(200);

    // 4. History & Spec: scoped reads succeed; host-internal/human-only routes are 403
    expect((await agentApp.request("/api/history/sessions", { headers: companionHeaders })).status).toBe(200);
    expect((await agentApp.request("/api/history/status", { headers: companionHeaders })).status).toBe(403);
    expect((await agentApp.request("/api/history/native/codex/fake-id", { headers: companionHeaders })).status).toBe(
      403,
    );
    expect((await agentApp.request("/api/specs", { headers: companionHeaders })).status).toBe(200);
    expect((await agentApp.request("/api/specs/search?q=spec", { headers: companionHeaders })).status).toBe(200);

    // 5. Browser wiring: list/open/close allowed, sync & handoff/resume human-only 403
    expect((await agentApp.request("/api/browser/sessions", { headers: companionHeaders })).status).toBe(200);
    const openBr = await agentApp.request("/api/browser/sessions", {
      method: "POST",
      headers: companionHeaders,
      body: JSON.stringify({ workspaceId: ws.id, lazy: true }),
    });
    expect(openBr.status).toBe(201);
    const brSess = (await openBr.json()) as { id: string; agentId: string | null };
    expect(brSess.agentId).toBe(`companion:${companionId}`);

    const listBr = (await (
      await agentApp.request("/api/browser/sessions", { headers: companionHeaders })
    ).json()) as Array<{
      id: string;
    }>;
    expect(listBr.some((b) => b.id === brSess.id)).toBe(true);

    expect(
      (
        await agentApp.request(`/api/browser/sessions/${brSess.id}/sync`, {
          method: "POST",
          headers: companionHeaders,
          body: JSON.stringify({ title: "Spoof" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await agentApp.request(`/api/browser/sessions/${brSess.id}/handoff/resume`, {
          method: "POST",
          headers: companionHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (await agentApp.request(`/api/browser/sessions/${brSess.id}`, { method: "DELETE", headers: companionHeaders }))
        .status,
    ).toBe(204);

    // 6. Computer companion_turn wiring + computerScope & human-only guardrails
    const compListRes = await agentApp.request("/api/computer/sessions", { headers: companionHeaders });
    expect(compListRes.status).toBe(200);
    expect(
      (
        await agentApp.request("/api/computer/settings", {
          method: "PUT",
          headers: companionHeaders,
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await agentApp.request("/api/computer/emergency-stop", {
          method: "POST",
          headers: companionHeaders,
          body: JSON.stringify({ reason: "companion try" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await agentApp.request("/api/commands", {
          method: "POST",
          headers: companionHeaders,
          body: JSON.stringify({
            commandId: "cmd-companion-comp-fg",
            type: "computer.session.open",
            targetId: "screen:0",
            workspaceId: ws.id,
            isolationMode: "allow_foreground",
          }),
        })
      ).status,
    ).toBe(403);

    // 7. Trace preserves cacheReadTokens and scope on usage events
    s1.emit({
      type: "usage",
      scope: "turn",
      inputTokens: 12000,
      outputTokens: 320,
      cacheReadTokens: 9800,
      contextWindow: 200000,
    });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(turnId)?.status === "completed", 3000, "wiring turn completed");

    const tracePage = host.companion.dispatcher.readTurnTrace(companionId, turnId, { offset: 0, limit: 100 });
    const usageEntry = tracePage.entries.find(
      (e): e is Record<string, unknown> =>
        typeof e === "object" && e !== null && (e as { type?: unknown }).type === "usage",
    );
    expect(usageEntry).toMatchObject({
      type: "usage",
      scope: "turn",
      inputTokens: 12000,
      outputTokens: 320,
      cacheReadTokens: 9800,
      contextWindow: 200000,
    });
  });

  it("normalizes legacy SQLite companions and companion_defaults rows missing nativeRef and other newer fields without crashing turns", async () => {
    const { adapter, host, cmd } = await setup("legacy-companion-normalization");

    const created = await cmd("companion.create", { name: "Shiba", isPrimary: true });
    const companionId = String(created.result?.companionId ?? "");
    expect(companionId).toBeTruthy();

    // Sync workspace first so runtimeRevision is already up to date (reproduces the exact
    // condition where executeTurn skips runtimeRevisionChanged reset and hits canResumeNative).
    const before = host.repo.companion(companionId)!;
    const synced = host.companion.sync.syncWorkspace(before, host.companion.defaults.get());
    host.repo.write(() => {
      host.repo.saveCompanion({
        ...before,
        runtimeRevision: synced.runtimeRevision,
        memoryRevision: synced.memoryRevision,
      });
    });

    // Simulate pre-nativeRef SQLite JSON persisted before commit 1f8a0a6 (missing newer keys).
    const rawCompanionRow = host.repo.db
      .stmt<[string], { data: string }>("SELECT data FROM companions WHERE companion_id = ?")
      .get(companionId);
    expect(rawCompanionRow).toBeTruthy();
    const legacyCompanion = JSON.parse(rawCompanionRow!.data) as Record<string, unknown>;
    delete legacyCompanion.nativeRef;
    delete legacyCompanion.nativeSessionConfigHash;
    delete legacyCompanion.pinned;
    delete legacyCompanion.lastReadSeq;
    delete legacyCompanion.libraryBindings;
    delete legacyCompanion.workspaceGrants;
    host.repo.db
      .stmt<[string, string]>("UPDATE companions SET data = ? WHERE companion_id = ?")
      .run(JSON.stringify(legacyCompanion), companionId);

    // Simulate legacy companion_defaults row missing libraryBindings, voice, and quietHours.
    host.companion.defaults.ensureInitialized();
    const rawDefaultsRow = host.repo.db
      .stmt<[], { data: string }>("SELECT data FROM companion_defaults WHERE slot = 1")
      .get();
    expect(rawDefaultsRow).toBeTruthy();
    const legacyDefaults = JSON.parse(rawDefaultsRow!.data) as Record<string, unknown>;
    delete legacyDefaults.libraryBindings;
    delete legacyDefaults.voice;
    delete legacyDefaults.quietHours;
    host.repo.db
      .stmt<[string]>("UPDATE companion_defaults SET data = ? WHERE slot = 1")
      .run(JSON.stringify(legacyDefaults));

    // All read paths must backfill safe defaults immediately.
    const normalizedDefaults = host.repo.companionDefaults()!;
    expect(normalizedDefaults.libraryBindings).toEqual([]);
    expect(normalizedDefaults.quietHours).toEqual({
      enabled: true,
      start: "23:00",
      end: "08:00",
      timeZone: "UTC",
    });
    expect(normalizedDefaults.voice).toEqual({
      sttEnabled: true,
      ttsEnabled: false,
      autoReadReplies: false,
      defaultVoiceId: null,
    });

    for (const loaded of [
      host.repo.companion(companionId),
      host.repo.companions().find((p) => p.companionId === companionId) ?? null,
      host.repo.companionBySlug(before.slug),
      host.repo.companionByWorkspacePath(before.workspacePath),
      host.repo.primaryCompanion(),
    ]) {
      expect(loaded).not.toBeNull();
      expect(loaded!.nativeRef).toBeNull();
      expect(loaded!.nativeSessionConfigHash).toBeNull();
      expect(loaded!.pinned).toBe(false);
      expect(loaded!.lastReadSeq).toBe(0);
      expect(loaded!.libraryBindings).toEqual([]);
      expect(loaded!.workspaceGrants).toEqual([]);
    }

    // Sending a chat turn must start a fresh session cleanly instead of throwing
    // `Cannot read properties of undefined (reading 'executor')`.
    const sendRes = await cmd("companion.send", { companionId, text: "hello 你可以看见mcp吗" });
    const turnId = String(sendRes.result?.turnId ?? "");
    const s1 = await adapter.waitForSend(1, 1);
    expect(s1.resumedFrom).toBeNull();
    s1.emit({ type: "text.delta", key: "answer", delta: "可以看见！" });
    s1.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(
      () => host.repo.companionTurn(turnId)?.status === "completed",
      3000,
      "legacy companion turn completed",
    );
    expect(host.repo.companionTurn(turnId)?.error).toBeNull();
    expect(host.repo.companionTurn(turnId)?.sessionContinuity).toBe("fresh");

    // Stored SQLite row self-heals with normalized fields after write.
    const healedRaw = host.repo.db
      .stmt<[string], { data: string }>("SELECT data FROM companions WHERE companion_id = ?")
      .get(companionId);
    const healedParsed = JSON.parse(healedRaw!.data) as Record<string, unknown>;
    expect(healedParsed.pinned).toBe(false);
    expect(healedParsed.libraryBindings).toEqual([]);
    expect(healedParsed.nativeRef).toMatchObject({ executor: "claude" });

    // Malformed nativeRef object in SQLite also normalizes to null and recovers cleanly on next turn.
    host.companion.dispatcher.invalidateCompanionSession(companionId, "idle_close");
    await new Promise((r) => setTimeout(r, 20));
    const corruptedCompanion = { ...healedParsed, nativeRef: {} };
    host.repo.db
      .stmt<[string, string]>("UPDATE companions SET data = ? WHERE companion_id = ?")
      .run(JSON.stringify(corruptedCompanion), companionId);
    expect(host.repo.companion(companionId)?.nativeRef).toBeNull();

    const sendRes2 = await cmd("companion.send", { companionId, text: "second turn after malformed nativeRef" });
    const turnId2 = String(sendRes2.result?.turnId ?? "");
    const s2 = await adapter.waitForSend(2, 1);
    expect(s2.resumedFrom).toBeNull();
    s2.emit({ type: "text.delta", key: "answer", delta: "ok" });
    s2.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionTurn(turnId2)?.status === "completed", 3000, "corrupted ref turn completed");
    expect(host.repo.companionTurn(turnId2)?.error).toBeNull();
  });

  it("resets nativeSessionState from starting back to dormant on startup failure, classifies runtime crashes as unknown, and isolates worker native state", async () => {
    const { adapter, host, cmd } = await setup("startup-fail-and-worker-isolation");

    const created = await cmd("companion.create", { name: "Shiba", isPrimary: true });
    const companionId = String(created.result?.companionId ?? "");
    expect(host.repo.companion(companionId)?.nativeSessionState).toBe("dormant");

    // 1. Force adapter.start() to throw an unexpected runtime error before warm session is established.
    const origStart = adapter.start.bind(adapter);
    let shouldFailStart = true;
    adapter.start = async (opts) => {
      if (shouldFailStart) {
        shouldFailStart = false;
        throw new TypeError("Simulated adapter boot crash");
      }
      return origStart(opts);
    };

    const failedSend = await cmd("companion.send", { companionId, text: "hello crash" });
    const failedTurnId = String(failedSend.result?.turnId ?? "");
    await waitFor(() => host.repo.companionTurn(failedTurnId)?.status === "failed", 3000, "failed turn finalized");

    const failedTurn = host.repo.companionTurn(failedTurnId)!;
    expect(failedTurn.error).toContain("Simulated adapter boot crash");
    expect(failedTurn.failureCode).toBe("unknown");
    // Main Companion must NOT remain stuck in `starting` after startup throws.
    expect(host.repo.companion(companionId)?.nativeSessionState).toBe("dormant");

    // 2. Starting a background Companion Worker must NOT clobber the main Companion's dormant nativeSessionState.
    const workerStart = await cmd("companion.worker.start", {
      companionId,
      title: "Background check",
      brief: "Inspect logs quietly",
    });
    const workerId = String(workerStart.result?.workerId ?? "");
    expect(workerId).toBeTruthy();

    const workerSession = await adapter.waitForSend(1, 1);
    expect(host.repo.companion(companionId)?.nativeSessionState).toBe("dormant");
    workerSession.emit({ type: "turn.done", status: "completed", message: null });
    await waitFor(() => host.repo.companionWorker(workerId)?.status === "idle", 3000, "worker completed to idle");
    expect(host.repo.companion(companionId)?.nativeSessionState).toBe("dormant");
  });

  it("recovers stale Companion nativeSessionState, orphaned turns, and orphaned workers on Host restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-companion-parity-restart-recover-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const adapter1 = createControlledAdapter("claude");
    const host1 = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        companionsDir: join(dir, "companions"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Restart Recover 1",
      },
      { adapters: [adapter1], probeOnStart: false },
    );
    await host1.executors.refresh();

    const created = await executeCommand(
      host1,
      Command.parse({ commandId: "cmd-create-recover", type: "companion.create", name: "Shiba", isPrimary: true }),
    );
    const companionId = String(created.result?.companionId ?? "");

    // Simulate a sudden Host crash while a Companion had `starting` state, a persisted nativeRef,
    // an in-flight running turn, and an in-flight running worker.
    const existing = host1.repo.companion(companionId)!;
    const savedRef = { executor: "claude", nativeId: "native-persisted-1" };
    host1.repo.write(() => {
      host1.repo.saveCompanion(
        {
          ...existing,
          nativeSessionState: "starting",
          nativeRef: savedRef,
          nativeSessionConfigHash: "cfg-hash-1",
        },
        { emit: false },
      );
      host1.repo.saveCompanionTurn(
        {
          turnId: "cturn-orphaned-1",
          companionId,
          priority: "P0",
          sourceKind: "chat",
          triggerId: null,
          triggerRunId: null,
          untrustedSource: false,
          grantCap: "standard",
          status: "running",
          publicDelivery: null,
          silenceReason: null,
          executor: "claude",
          model: null,
          nativeSessionId: null,
          sessionResetReason: null,
          sessionContinuity: null,
          runtimeRevision: existing.runtimeRevision,
          memoryRevision: existing.memoryRevision,
          inputPreview: "orphaned turn",
          originMessageId: null,
          traceRelPath: "traces/cturn-orphaned-1.jsonl",
          toolCount: 0,
          activeTool: "shell",
          plan: [],
          thoughtDurationMs: null,
          lastEventAt: Date.now(),
          error: null,
          failureCode: null,
          retryAt: null,
          queuedAt: Date.now(),
          startedAt: Date.now(),
          endedAt: null,
        },
        { emit: false },
      );
      host1.repo.saveCompanionWorker(
        {
          workerId: "pwrk-orphaned-1",
          companionId,
          taskId: "task-orphaned-1",
          title: "Interrupted worker",
          brief: "Collect status",
          matterId: null,
          coordinationId: null,
          scratchRelDir: "scratch/task-orphaned-1/pwrk-orphaned-1",
          executor: "claude",
          model: null,
          status: "running",
          reportSummary: null,
          reportArtifacts: [],
          latestProgress: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          endedAt: null,
        },
        { emit: false },
      );
    });

    await host1.remoteAccess.getStatus().catch(() => {});
    await host1.close();

    // Reopen Host on the same SQLite DB: startup `companion.recover()` must heal all stale state.
    const adapter2 = createControlledAdapter("claude");
    const host2 = createHost(
      {
        home: dir,
        dataDir: join(dir, "host"),
        personalDir: join(dir, "personal"),
        companionsDir: join(dir, "companions"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Restart Recover 2",
      },
      { adapters: [adapter2], probeOnStart: false },
    );
    cleanups.push(async () => {
      await host2.remoteAccess.getStatus().catch(() => {});
      await host2.close();
    });
    await host2.executors.refresh();

    const recoveredCompanion = host2.repo.companion(companionId)!;
    expect(recoveredCompanion.nativeSessionState).toBe("dormant");
    // Persisted nativeRef & config hash stay intact for cross-restart resume.
    expect(recoveredCompanion.nativeRef).toEqual(savedRef);
    expect(recoveredCompanion.nativeSessionConfigHash).toBe("cfg-hash-1");

    const recoveredTurn = host2.repo.companionTurn("cturn-orphaned-1")!;
    expect(recoveredTurn.status).toBe("unknown");
    expect(recoveredTurn.activeTool).toBeNull();
    expect(recoveredTurn.endedAt).not.toBeNull();

    const recoveredWorker = host2.repo.companionWorker("pwrk-orphaned-1")!;
    expect(recoveredWorker.status).toBe("failed");
    expect(recoveredWorker.endedAt).not.toBeNull();
    expect(host2.repo.companionSummary(companionId)?.activeWorkerCount).toBe(0);

    // Unknown turn can be explicitly reconciled via companion.turn.check.
    const checked = await executeCommand(
      host2,
      Command.parse({
        commandId: "cmd-check-orphaned",
        type: "companion.turn.check",
        companionId,
        turnId: "cturn-orphaned-1",
      }),
    );
    expect(checked.result?.status).toBe("failed");
    expect(host2.repo.companionTurn("cturn-orphaned-1")?.status).toBe("failed");
  });
});
