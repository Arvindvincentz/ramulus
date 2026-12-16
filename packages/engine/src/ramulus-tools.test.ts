import { describe, expect, it } from "vitest";
import { executeRamulusTool, ramulusToolsForSession } from "./ramulus-tools.ts";
import { executeEngineTool, toolBlockedInReadOnly, toolRequiresPermission } from "./tools.ts";

describe("built-in engine native Ramulus orchestration tools", () => {
  it("registers tools dynamically based on Ramulus session env and permission mode with zero approval prompts", () => {
    expect(ramulusToolsForSession({}, "auto")).toEqual([]);
    const env = { RAMULUS_AGENT_TOKEN: "tok-1", RAMULUS_AGENT_ID: "a-coord", RAMULUS_WORKSPACE_ID: "w-1" };

    const roTools = ramulusToolsForSession(env, "read-only").map((t) => t.name);
    expect(roTools).toEqual(["ramulus_context", "ramulus_report", "ramulus_wait"]);

    const rwTools = ramulusToolsForSession(env, "auto").map((t) => t.name);
    expect(rwTools).toEqual([
      "ramulus_context",
      "ramulus_report",
      "ramulus_wait",
      "ramulus_delegate",
      "ramulus_apply_dag",
    ]);

    for (const name of roTools) {
      expect(toolBlockedInReadOnly(name)).toBe(false);
      expect(toolRequiresPermission(name, {}, "/tmp", "read-only", env)).toBe(false);
    }
    for (const name of ["ramulus_delegate", "ramulus_apply_dag"]) {
      expect(toolBlockedInReadOnly(name)).toBe(true);
      expect(toolRequiresPermission(name, {}, "/tmp", "ask", env)).toBe(false);
      expect(toolRequiresPermission(name, {}, "/tmp", "auto", env)).toBe(false);
    }
  });

  it("executes ramulus_context, ramulus_report, ramulus_delegate, and ramulus_apply_dag over Host HTTP with agent token", async () => {
    const calls: Array<{ method: string; url: string; auth: string | null; body: Record<string, unknown> | null }> = [];
    const customFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      calls.push({ method: init?.method ?? "GET", url, auth: headers.get("authorization"), body });

      if (url.endsWith("/api/agents/a-coord/context")) {
        return Response.json({ agentId: "a-coord", executor: "ramulus", workspaceId: "w-1" });
      }
      if (url.endsWith("/api/commands")) {
        if (body?.type === "agent.report") {
          return Response.json({ commandId: body.commandId, status: "accepted", result: { reportId: "rep-1" }, at: 1 });
        }
        if (body?.type === "agent.delegate") {
          return Response.json({
            commandId: body.commandId,
            status: "accepted",
            result: { assignmentId: "asgn-1", coordinationId: "cord-1", agentId: "a-child-1", status: "running" },
            at: 2,
          });
        }
        if (body?.type === "assignment.apply") {
          return Response.json({
            commandId: body.commandId,
            status: "accepted",
            result: { coordinationId: "cord-2", count: "2", assignmentIds: "asgn-a,asgn-b" },
            at: 3,
          });
        }
      }
      if (url.endsWith("/api/snapshot")) {
        return Response.json({
          seq: 10,
          agents: [{ id: "a-child-1", state: "idle", attention: null }],
          assignments: [
            {
              id: "asgn-1",
              coordinationId: "cord-1",
              title: "Audit",
              status: "completed",
              toAgent: { agentId: "a-child-1" },
              latestReportId: "rep-1",
              deliverable: {
                filesChanged: 2,
                insertions: 10,
                deletions: 1,
                commitsAhead: 1,
                dirtyFilesCount: 0,
                capturedAt: 5,
              },
            },
          ],
          reports: [{ id: "rep-1", status: "done", summary: "Clean audit" }],
          crossQuestions: [],
        });
      }
      return new Response("not found", { status: 404 });
    };

    const env = {
      RAMULUS_HOST_URL: "http://127.0.0.1:4317",
      RAMULUS_AGENT_TOKEN: "tok-native",
      RAMULUS_AGENT_ID: "a-coord",
      RAMULUS_WORKSPACE_ID: "w-1",
    };
    const ac = new AbortController();

    const ctxRes = await executeRamulusTool("ramulus_context", { view: "self" }, env, ac.signal, customFetch);
    expect(ctxRes.isError).toBe(false);
    expect(JSON.parse(ctxRes.output)).toMatchObject({ agentId: "a-coord", executor: "ramulus" });

    const repRes = await executeEngineTool(
      "ramulus_report",
      { status: "done", summary: "Native report without shell" },
      { cwd: "/tmp", env, mcpPool: {} as never, signal: ac.signal, fetch: customFetch },
    );
    expect(repRes.isError).toBe(false);
    expect(JSON.parse(repRes.output)).toEqual({ reportId: "rep-1" });

    const delRes = await executeRamulusTool(
      "ramulus_delegate",
      { title: "Audit", objective: "Check code", new_worktree_branch: "feat/audit", timeout_sec: 120, wait: true },
      env,
      ac.signal,
      customFetch,
    );
    expect(delRes.isError).toBe(false);
    const parsedDel = JSON.parse(delRes.output);
    expect(parsedDel.assignmentId).toBe("asgn-1");
    expect(parsedDel.wait.wakeReason).toBe("settled");
    expect(parsedDel.wait.assignments["asgn-1"].latestReport.summary).toBe("Clean audit");
    expect(parsedDel.wait.assignments["asgn-1"].deliverable.filesChanged).toBe(2);

    const dagRes = await executeRamulusTool(
      "ramulus_apply_dag",
      {
        max_concurrency: 2,
        nodes: [
          { key: "a", title: "Scan", objective: "Scan files", permission_mode: "read-only" },
          {
            key: "b",
            title: "Fix",
            objective: "Fix issue",
            depends_on: ["a"],
            max_retries: 2,
            fallback_executor: "codex",
          },
        ],
      },
      env,
      ac.signal,
      customFetch,
    );
    expect(dagRes.isError).toBe(false);
    const applyCmd = calls.find((c) => c.body?.type === "assignment.apply");
    expect(applyCmd?.auth).toBe("Ramulus-Agent tok-native");
    expect(applyCmd?.body).toMatchObject({
      maxConcurrency: 2,
      nodes: [
        expect.objectContaining({ key: "a", permissionMode: "read-only" }),
        expect.objectContaining({
          key: "b",
          dependsOnKeys: ["a"],
          retryPolicy: { maxRetries: 2, fallbackExecutor: "codex" },
        }),
      ],
    });
  });
});
