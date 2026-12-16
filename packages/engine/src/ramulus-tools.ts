// Native typed Ramulus orchestration tools for @ramulus/engine.
// Exposed dynamically when running inside a Ramulus-managed session (RAMULUS_AGENT_TOKEN + RAMULUS_AGENT_ID)
// so built-in engine sessions report, inspect context/DAGs, delegate, and wait via Host IPC with zero shell spawns.
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import {
  type AgentReport,
  type Assignment,
  type CrossAgentQuestion,
  type HostEvent,
  type PermissionMode,
  type Receipt,
  Routes,
  type Snapshot,
} from "@ramulus/core";
import type { EngineToolDefinition } from "./types.ts";

const TERMINAL_ASSIGNMENT_STATUSES = new Set<Assignment["status"]>([
  "completed",
  "partial",
  "failed",
  "cancelled",
  "unknown",
]);

export const RAMULUS_READ_ONLY_TOOL_DEFINITIONS: EngineToolDefinition[] = [
  {
    name: "ramulus_context",
    description:
      "Inspect your live Ramulus Agent context (self), a coordination DAG summary (dag), or structured worker reports (reports) with zero shell overhead.",
    inputSchema: {
      type: "object",
      properties: {
        view: {
          type: "string",
          enum: ["self", "dag", "reports"],
          description: "What to inspect: self (default), dag, or reports",
        },
        coordination_id: {
          type: "string",
          description: "Coordination ID (required for view=dag; optional filter for reports)",
        },
        assignment_id: { type: "string", description: "Optional Assignment ID filter when view=reports" },
        report_id: { type: "string", description: "Optional Report ID filter when view=reports" },
        recursive: { type: "boolean", description: "Include descendant reports when view=reports" },
      },
    },
  },
  {
    name: "ramulus_report",
    description:
      "Submit your structured AgentReport directly to the Ramulus Host (zero shell spawn; unlocks dependent DAG nodes immediately).",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["done", "partial", "blocked", "failed"],
          description: "Report status (default: done)",
        },
        summary: { type: "string", description: "Concise summary of outcome or findings" },
        findings: {
          type: "array",
          description: "Optional structured findings",
          items: {
            type: "object",
            properties: {
              severity: { type: "string", enum: ["info", "warn", "error", "blocker"] },
              title: { type: "string" },
              detail: { type: "string" },
              location: { type: "string" },
            },
            required: ["title"],
          },
        },
        artifacts: {
          type: "array",
          description: "Optional artifact pointers",
          items: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["file", "diff", "commit", "branch", "command", "link"] },
              label: { type: "string" },
              ref: { type: "string" },
            },
            required: ["label", "ref"],
          },
        },
        next_action: { type: "string", description: "Optional recommended next action for coordinator" },
        assignment_id: { type: "string", description: "Optional explicit Assignment ID" },
      },
      required: ["summary"],
    },
  },
  {
    name: "ramulus_wait",
    description:
      "Block via Host SSE until delegated Assignment(s) or a coordination DAG settle or need attention (returns inline reports and worktree deliverables with zero polling).",
    inputSchema: {
      type: "object",
      properties: {
        assignment_ids: {
          type: "array",
          items: { type: "string" },
          description: "Assignment ID(s) to wait for",
        },
        coordination_id: { type: "string", description: "Wait for all assignments in this coordination ID" },
        mode: { type: "string", enum: ["all", "any"], description: "Wait mode: all (default) | any" },
        timeout_sec: { type: "integer", description: "Max wait seconds (default 300, max 3600)" },
        ignore_attention: {
          type: "boolean",
          description: "Do not wake early when a child needs permission/question attention",
        },
      },
    },
  },
];

export const RAMULUS_WRITE_TOOL_DEFINITIONS: EngineToolDefinition[] = [
  {
    name: "ramulus_delegate",
    description:
      "Delegate a bounded task to a worker Agent (same workspace, new isolated Git worktree, or peered Host). Set wait=true to wait for settlement and receive the inline report in a single call.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short task title" },
        objective: { type: "string", description: "Bounded task objective" },
        background: { type: "string", description: "Optional background context" },
        workspace_id: { type: "string", description: "Target Workspace ID (defaults to current workspace)" },
        executor: { type: "string", description: "Optional Executor ID override (defaults to current executor)" },
        model: { type: "string", description: "Optional model ID override" },
        effort: { type: "string", description: "Optional reasoning effort override" },
        profile: { type: "string", description: "Optional Role Profile (e.g. researcher, builder, reviewer)" },
        permission_mode: {
          type: "string",
          enum: ["read-only", "ask", "auto", "full"],
          description: "Permission mode (capped by parent)",
        },
        new_worktree_branch: {
          type: "string",
          description: "Create an isolated Git worktree on this new branch before launching the worker",
        },
        base_ref: { type: "string", description: "Optional base Git ref for new_worktree_branch" },
        depends_on: {
          type: "array",
          items: { type: "string" },
          description: "Optional upstream Assignment IDs that must complete first",
        },
        gate: { type: "string", enum: ["auto", "human", "coordinator"], description: "Launch gate (default: auto)" },
        confirm_graph: {
          type: "boolean",
          description: "Stage without launching or creating local worktrees until the user confirms the graph",
        },
        timeout_sec: {
          type: "integer",
          description: "Optional server-side execution timeout in seconds (off by default)",
        },
        max_retries: { type: "integer", description: "Optional automatic retry count on definite failure (0..10)" },
        fallback_executor: { type: "string", description: "Optional fallback executor used on auto-retry" },
        coordination_id: { type: "string", description: "Optional coordination group ID" },
        wait: { type: "boolean", description: "Block via SSE until this assignment settles or needs attention" },
        wait_timeout_sec: { type: "integer", description: "Max wait seconds when wait=true (default 300)" },
      },
      required: ["title", "objective"],
    },
  },
  {
    name: "ramulus_apply_dag",
    description:
      "Atomically validate and launch a multi-node task DAG (parallel branches or sequential pipelines). Set wait=true to submit and wait for all nodes in one call.",
    inputSchema: {
      type: "object",
      properties: {
        coordination_id: { type: "string", description: "Optional coordination ID (reuses/appends to existing DAG)" },
        suite: { type: "string", description: "Optional Suite name" },
        confirm_graph: {
          type: "boolean",
          description: "Stage the entire DAG for user review & editing before creating local worktrees or launching",
        },
        max_concurrency: {
          type: "integer",
          description: "Optional max concurrent running workers (1..64; unbounded by default)",
        },
        nodes: {
          type: "array",
          description: "DAG node specifications",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              title: { type: "string" },
              objective: { type: "string" },
              background: { type: "string" },
              workspace_id: { type: "string" },
              executor: { type: "string" },
              model: { type: "string" },
              effort: { type: "string" },
              profile: { type: "string" },
              permission_mode: { type: "string", enum: ["read-only", "ask", "auto", "full"] },
              depends_on: { type: "array", items: { type: "string" } },
              gate: { type: "string", enum: ["auto", "human", "coordinator"] },
              new_worktree_branch: { type: "string" },
              base_ref: { type: "string" },
              timeout_sec: { type: "integer" },
              max_retries: { type: "integer" },
              fallback_executor: { type: "string" },
            },
            required: ["key", "title", "objective"],
          },
        },
        wait: { type: "boolean", description: "Block via SSE until submitted nodes settle or need attention" },
        wait_mode: { type: "string", enum: ["all", "any"], description: "Wait mode when wait=true (default: all)" },
        wait_timeout_sec: { type: "integer", description: "Max wait seconds when wait=true (default 300)" },
      },
      required: ["nodes"],
    },
  },
];

export const RAMULUS_READ_ONLY_TOOL_NAMES = new Set(RAMULUS_READ_ONLY_TOOL_DEFINITIONS.map((t) => t.name));
export const RAMULUS_ORCHESTRATION_TOOL_NAMES = new Set([
  ...RAMULUS_READ_ONLY_TOOL_DEFINITIONS.map((t) => t.name),
  ...RAMULUS_WRITE_TOOL_DEFINITIONS.map((t) => t.name),
]);

export function hasRamulusSessionEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.RAMULUS_AGENT_TOKEN?.trim() && env.RAMULUS_AGENT_ID?.trim());
}

export function ramulusToolsForSession(env: NodeJS.ProcessEnv, mode: PermissionMode): EngineToolDefinition[] {
  if (!hasRamulusSessionEnv(env)) return [];
  if (mode === "read-only") return [...RAMULUS_READ_ONLY_TOOL_DEFINITIONS];
  return [...RAMULUS_READ_ONLY_TOOL_DEFINITIONS, ...RAMULUS_WRITE_TOOL_DEFINITIONS];
}

interface HostRequestOptions {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  customFetch?: typeof globalThis.fetch | undefined;
}

async function hostJsonRequest(opts: HostRequestOptions): Promise<{ status: number; data: unknown; text: string }> {
  const token = opts.env.RAMULUS_AGENT_TOKEN?.trim();
  if (!token) throw new Error("Missing RAMULUS_AGENT_TOKEN");
  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const socketPath = opts.env.RAMULUS_HOST_SOCKET?.trim();

  if (socketPath && !opts.customFetch) {
    const raw = await new Promise<{ status: number; text: string }>((resolveReq, rejectReq) => {
      const headers: Record<string, string> = {
        authorization: `Ramulus-Agent ${token}`,
        accept: "application/json",
      };
      if (bodyStr !== undefined) {
        headers["content-type"] = "application/json";
        headers["content-length"] = String(Buffer.byteLength(bodyStr, "utf8"));
      }
      const req = httpRequest(
        {
          socketPath,
          path: opts.path,
          method: opts.method,
          headers,
          signal: opts.signal,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => {
            resolveReq({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") });
          });
        },
      );
      req.on("error", rejectReq);
      if (bodyStr !== undefined) req.write(bodyStr);
      req.end();
    });
    let data: unknown = null;
    try {
      data = raw.text ? JSON.parse(raw.text) : null;
    } catch {
      data = raw.text;
    }
    return { status: raw.status, data, text: raw.text };
  }

  const baseUrl = (opts.env.RAMULUS_HOST_URL?.trim() || "http://127.0.0.1:4317").replace(/\/+$/, "");
  const fetchImpl = opts.customFetch ?? globalThis.fetch;
  const res = await fetchImpl(`${baseUrl}${opts.path}`, {
    method: opts.method,
    headers: {
      authorization: `Ramulus-Agent ${token}`,
      accept: "application/json",
      ...(bodyStr !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(bodyStr !== undefined ? { body: bodyStr } : {}),
    signal: opts.signal,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, text };
}

async function hostCommand(
  type: string,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  customFetch?: typeof globalThis.fetch,
): Promise<Receipt> {
  const commandId = `eng-${randomUUID()}`;
  const res = await hostJsonRequest({
    method: "POST",
    path: Routes.commands,
    body: { type, commandId, ...payload },
    env,
    signal,
    customFetch,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Host command ${type} failed (${res.status}): ${res.text.slice(0, 320)}`);
  }
  const receipt = res.data as Receipt;
  if (receipt.status !== "accepted") {
    throw new Error(
      `Host rejected ${type}: ${receipt.error?.code ?? "rejected"} — ${receipt.error?.message ?? res.text.slice(0, 240)}`,
    );
  }
  return receipt;
}

async function waitForSseEvents(opts: {
  since: number;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  customFetch?: typeof globalThis.fetch | undefined;
  onEvent: (ev: HostEvent) => unknown | null;
}): Promise<{ timedOut: boolean; result: unknown }> {
  const token = opts.env.RAMULUS_AGENT_TOKEN?.trim();
  if (!token) throw new Error("Missing RAMULUS_AGENT_TOKEN");
  const path = `${Routes.events}?since=${encodeURIComponent(String(opts.since))}&profile=local`;
  const ac = new AbortController();
  const onOuterAbort = () => ac.abort(opts.signal.reason);
  if (opts.signal.aborted) {
    return { timedOut: true, result: null };
  }
  opts.signal.addEventListener("abort", onOuterAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, opts.timeoutMs);
  timer.unref();

  let buffer = "";
  let settledResult: unknown = null;
  let hasResult = false;
  const processChunk = (chunk: string): boolean => {
    buffer += chunk;
    for (;;) {
      const sep = buffer.indexOf("\n\n");
      if (sep === -1) break;
      const block = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
      if (!dataLines.length) continue;
      try {
        const parsed = JSON.parse(dataLines.join("\n")) as HostEvent;
        const matched = opts.onEvent(parsed);
        if (matched !== null && matched !== undefined) {
          settledResult = matched;
          hasResult = true;
          ac.abort();
          return true;
        }
      } catch {
        // Ignore malformed SSE comment/heartbeat frames.
      }
    }
    return false;
  };

  try {
    const socketPath = opts.env.RAMULUS_HOST_SOCKET?.trim();
    if (socketPath && !opts.customFetch) {
      await new Promise<void>((resolveStream, rejectStream) => {
        const req = httpRequest(
          {
            socketPath,
            path,
            method: "GET",
            headers: { authorization: `Ramulus-Agent ${token}`, accept: "text/event-stream" },
            signal: ac.signal,
          },
          (res) => {
            if ((res.statusCode ?? 0) >= 400) {
              rejectStream(new Error(`SSE stream failed (${res.statusCode})`));
              return;
            }
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              if (processChunk(chunk)) resolveStream();
            });
            res.on("end", () => resolveStream());
            res.on("error", () => resolveStream());
          },
        );
        req.on("error", () => resolveStream());
        req.end();
      });
    } else {
      const baseUrl = (opts.env.RAMULUS_HOST_URL?.trim() || "http://127.0.0.1:4317").replace(/\/+$/, "");
      const fetchImpl = opts.customFetch ?? globalThis.fetch;
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method: "GET",
        headers: { authorization: `Ramulus-Agent ${token}`, accept: "text/event-stream" },
        signal: ac.signal,
      }).catch(() => null);
      if (res?.ok && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
          if (done) break;
          if (value && processChunk(decoder.decode(value, { stream: true }))) break;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    opts.signal.removeEventListener("abort", onOuterAbort);
  }
  return { timedOut: !hasResult && (timedOut || opts.signal.aborted), result: settledResult };
}

async function waitAssignmentsViaHost(opts: {
  explicitIds: string[];
  coordinationId: string | null;
  mode: "all" | "any";
  ignoreAttention: boolean;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  customFetch?: typeof globalThis.fetch | undefined;
}): Promise<Record<string, unknown>> {
  const snapRes = await hostJsonRequest({
    method: "GET",
    path: Routes.snapshot,
    env: opts.env,
    signal: opts.signal,
    customFetch: opts.customFetch,
  });
  if (snapRes.status < 200 || snapRes.status >= 300) {
    throw new Error(`Failed to read Host snapshot (${snapRes.status})`);
  }
  const snap = snapRes.data as Snapshot;
  const explicitSet = new Set(opts.explicitIds);
  const callerAgentId = opts.env.RAMULUS_AGENT_ID?.trim() ?? null;
  const watched = new Map<string, Assignment>();
  const agentStates = new Map<string, { state: string; attention: string | null }>();
  const openQuestions = new Map<string, CrossAgentQuestion>();
  const reportsById = new Map<string, AgentReport>();

  const isWatched = (a: Assignment) =>
    explicitSet.has(a.id) || (opts.coordinationId !== null && a.coordinationId === opts.coordinationId);

  for (const a of snap.assignments ?? []) if (isWatched(a)) watched.set(a.id, a);
  for (const ag of snap.agents ?? []) agentStates.set(ag.id, { state: ag.state, attention: ag.attention });
  for (const r of snap.reports ?? []) reportsById.set(r.id, r);
  const isRelevantQ = (q: CrossAgentQuestion) =>
    q.status === "open" &&
    ((q.assignmentId && watched.has(q.assignmentId)) ||
      (opts.coordinationId !== null && q.coordinationId === opts.coordinationId) ||
      (callerAgentId !== null && q.toAgent.agentId === callerAgentId));
  for (const q of snap.crossQuestions ?? []) if (isRelevantQ(q)) openQuestions.set(q.id, q);

  if (watched.size === 0) {
    throw new Error(
      opts.coordinationId
        ? `No assignments found for coordination ${opts.coordinationId}`
        : `Assignments not found: ${opts.explicitIds.join(", ")}`,
    );
  }

  const evaluate = (): Record<string, unknown> | null => {
    const assignments: Record<string, unknown> = {};
    const settled: string[] = [];
    const pending: string[] = [];
    const attention: unknown[] = [];
    for (const [id, asgn] of watched) {
      const aid = asgn.toAgent?.agentId ?? null;
      const ag = aid ? agentStates.get(aid) : undefined;
      const rep = asgn.latestReportId ? reportsById.get(asgn.latestReportId) : undefined;
      assignments[id] = {
        status: asgn.status,
        title: asgn.title,
        toAgentId: aid,
        latestReportId: asgn.latestReportId,
        latestReport: rep ? { id: rep.id, status: rep.status, summary: rep.summary } : null,
        deliverable: asgn.deliverable ?? null,
        attention: ag?.attention ?? null,
        blockerDetail: asgn.blockerDetail ?? null,
      };
      if (TERMINAL_ASSIGNMENT_STATUSES.has(asgn.status)) settled.push(id);
      else pending.push(id);
      if (
        asgn.status === "blocked" ||
        asgn.status === "pending_gate" ||
        ag?.attention === "approval" ||
        ag?.attention === "question"
      ) {
        attention.push({
          assignmentId: id,
          status: asgn.status,
          agentId: aid,
          attention: ag?.attention ?? null,
          blockerDetail: asgn.blockerDetail ?? null,
        });
      }
    }
    const questions = [...openQuestions.values()].map((q) => ({
      id: q.id,
      fromAgentId: q.fromAgent.agentId,
      question: q.question,
      options: q.options,
    }));
    if (!opts.ignoreAttention) {
      if (questions.length > 0) return { wakeReason: "question", assignments, settled, pending, attention, questions };
      if (attention.length > 0) return { wakeReason: "attention", assignments, settled, pending, attention, questions };
    }
    const done = opts.mode === "any" ? settled.length > 0 : settled.length === watched.size;
    if (done) return { wakeReason: "settled", assignments, settled, pending, attention, questions };
    return null;
  };

  const immediate = evaluate();
  if (immediate) return { timedOut: false, ...immediate };

  const waited = await waitForSseEvents({
    since: snap.seq,
    timeoutMs: opts.timeoutMs,
    env: opts.env,
    signal: opts.signal,
    customFetch: opts.customFetch,
    onEvent: (ev) => {
      if (ev.type === "report.created") {
        reportsById.set(ev.report.id, ev.report);
      } else if (ev.type === "assignment.upserted" && isWatched(ev.assignment)) {
        watched.set(ev.assignment.id, ev.assignment);
        return evaluate();
      } else if (ev.type === "agent.upserted") {
        agentStates.set(ev.agent.id, { state: ev.agent.state, attention: ev.agent.attention });
        for (const a of watched.values()) {
          if (a.toAgent?.agentId === ev.agent.id) return evaluate();
        }
      } else if (ev.type === "crossQuestion.upserted") {
        if (isRelevantQ(ev.question)) openQuestions.set(ev.question.id, ev.question);
        else openQuestions.delete(ev.question.id);
        return evaluate();
      }
      return null;
    },
  });
  if (waited.timedOut || !waited.result) {
    return {
      timedOut: true,
      wakeReason: "timeout",
      assignments: Object.fromEntries(
        [...watched.entries()].map(([id, a]) => [
          id,
          { status: a.status, title: a.title, latestReportId: a.latestReportId },
        ]),
      ),
    };
  }
  return { timedOut: false, ...(waited.result as Record<string, unknown>) };
}

export async function executeRamulusTool(
  name: string,
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  customFetch?: typeof globalThis.fetch,
): Promise<{ output: string; isError: boolean }> {
  const agentId = env.RAMULUS_AGENT_ID?.trim() ?? "";
  const defaultWorkspaceId = env.RAMULUS_WORKSPACE_ID?.trim() ?? "";
  if (!agentId || !env.RAMULUS_AGENT_TOKEN?.trim()) {
    return {
      output: `${name} requires an active Ramulus-managed session (RAMULUS_AGENT_TOKEN + RAMULUS_AGENT_ID).`,
      isError: true,
    };
  }

  try {
    if (name === "ramulus_context") {
      const view = typeof args.view === "string" ? args.view : "self";
      if (view === "dag") {
        const cordId = typeof args.coordination_id === "string" ? args.coordination_id.trim() : "";
        if (!cordId) return { output: "ramulus_context(view=dag) requires coordination_id.", isError: true };
        const res = await hostJsonRequest({
          method: "GET",
          path: Routes.graphDag(cordId),
          env,
          signal,
          customFetch,
        });
        if (res.status < 200 || res.status >= 300) {
          return { output: `Failed to fetch DAG (${res.status}): ${res.text.slice(0, 240)}`, isError: true };
        }
        return { output: JSON.stringify(res.data, null, 2), isError: false };
      }
      if (view === "reports") {
        const params = new URLSearchParams();
        if (typeof args.coordination_id === "string" && args.coordination_id.trim()) {
          params.set("coordinationId", args.coordination_id.trim());
        }
        if (typeof args.assignment_id === "string" && args.assignment_id.trim()) {
          params.set("assignmentId", args.assignment_id.trim());
        }
        if (typeof args.report_id === "string" && args.report_id.trim()) {
          params.set("reportId", args.report_id.trim());
        }
        if (args.recursive === true) params.set("recursive", "1");
        const qs = params.toString();
        const res = await hostJsonRequest({
          method: "GET",
          path: qs ? `${Routes.orchestrationReports}?${qs}` : Routes.orchestrationReports,
          env,
          signal,
          customFetch,
        });
        if (res.status < 200 || res.status >= 300) {
          return { output: `Failed to fetch reports (${res.status}): ${res.text.slice(0, 240)}`, isError: true };
        }
        return { output: JSON.stringify(res.data, null, 2), isError: false };
      }
      const res = await hostJsonRequest({
        method: "GET",
        path: Routes.agentContext(agentId),
        env,
        signal,
        customFetch,
      });
      if (res.status < 200 || res.status >= 300) {
        return { output: `Failed to fetch agent context (${res.status}): ${res.text.slice(0, 240)}`, isError: true };
      }
      return { output: JSON.stringify(res.data, null, 2), isError: false };
    }

    if (name === "ramulus_report") {
      const summary = typeof args.summary === "string" ? args.summary.trim() : "";
      if (!summary) return { output: "ramulus_report requires a non-empty summary.", isError: true };
      const rawStatus = typeof args.status === "string" ? args.status.trim().toLowerCase() : "done";
      const status = rawStatus === "partial" || rawStatus === "blocked" || rawStatus === "failed" ? rawStatus : "done";
      const findings = Array.isArray(args.findings)
        ? args.findings.flatMap((f) => {
            if (!f || typeof f !== "object") return [];
            const rec = f as Record<string, unknown>;
            const title = typeof rec.title === "string" ? rec.title.trim() : "";
            if (!title) return [];
            const sev =
              rec.severity === "warn" || rec.severity === "error" || rec.severity === "blocker" ? rec.severity : "info";
            return [
              {
                severity: sev,
                title: title.slice(0, 200),
                detail: typeof rec.detail === "string" ? rec.detail.slice(0, 2000) : "",
                ...(typeof rec.location === "string" && rec.location.trim()
                  ? { location: rec.location.trim().slice(0, 300) }
                  : {}),
              },
            ];
          })
        : [];
      const artifacts = Array.isArray(args.artifacts)
        ? args.artifacts.flatMap((a) => {
            if (!a || typeof a !== "object") return [];
            const rec = a as Record<string, unknown>;
            const label = typeof rec.label === "string" ? rec.label.trim() : "";
            const ref = typeof rec.ref === "string" ? rec.ref.trim() : "";
            if (!label || !ref) return [];
            const kind =
              rec.kind === "diff" ||
              rec.kind === "commit" ||
              rec.kind === "branch" ||
              rec.kind === "command" ||
              rec.kind === "link"
                ? rec.kind
                : "file";
            return [{ kind, label: label.slice(0, 160), ref: ref.slice(0, 512) }];
          })
        : [];
      const receipt = await hostCommand(
        "agent.report",
        {
          agentId,
          assignmentId:
            typeof args.assignment_id === "string" && args.assignment_id.trim() ? args.assignment_id.trim() : null,
          status,
          summary,
          findings,
          artifacts,
          nextAction: typeof args.next_action === "string" && args.next_action.trim() ? args.next_action.trim() : null,
        },
        env,
        signal,
        customFetch,
      );
      return { output: JSON.stringify(receipt.result ?? { ok: true }), isError: false };
    }

    if (name === "ramulus_wait") {
      const explicitIds = Array.isArray(args.assignment_ids)
        ? args.assignment_ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
        : [];
      const coordinationId =
        typeof args.coordination_id === "string" && args.coordination_id.trim() ? args.coordination_id.trim() : null;
      if (explicitIds.length === 0 && !coordinationId) {
        return { output: "ramulus_wait requires assignment_ids or coordination_id.", isError: true };
      }
      const mode = args.mode === "any" ? "any" : "all";
      const timeoutSec =
        typeof args.timeout_sec === "number" && Number.isFinite(args.timeout_sec)
          ? Math.min(3_600, Math.max(5, Math.floor(args.timeout_sec)))
          : 300;
      const waited = await waitAssignmentsViaHost({
        explicitIds,
        coordinationId,
        mode,
        ignoreAttention: args.ignore_attention === true,
        timeoutMs: timeoutSec * 1_000,
        env,
        signal,
        customFetch,
      });
      return { output: JSON.stringify(waited, null, 2), isError: false };
    }

    if (name === "ramulus_delegate") {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      const objective = typeof args.objective === "string" ? args.objective.trim() : "";
      const workspaceId = (typeof args.workspace_id === "string" && args.workspace_id.trim()) || defaultWorkspaceId;
      if (!title || !objective || !workspaceId) {
        return {
          output: "ramulus_delegate requires title, objective, and workspace_id (or RAMULUS_WORKSPACE_ID).",
          isError: true,
        };
      }
      const newBranch = typeof args.new_worktree_branch === "string" ? args.new_worktree_branch.trim() : "";
      const timeoutSec =
        typeof args.timeout_sec === "number" && Number.isFinite(args.timeout_sec)
          ? Math.floor(args.timeout_sec)
          : undefined;
      const maxRetries =
        typeof args.max_retries === "number" && Number.isFinite(args.max_retries)
          ? Math.floor(args.max_retries)
          : undefined;
      const fallbackExecutor =
        typeof args.fallback_executor === "string" && args.fallback_executor.trim()
          ? args.fallback_executor.trim()
          : undefined;
      const receipt = await hostCommand(
        "agent.delegate",
        {
          fromAgentId: agentId,
          coordinationId:
            typeof args.coordination_id === "string" && args.coordination_id.trim()
              ? args.coordination_id.trim()
              : null,
          targetWorkspaceId: workspaceId,
          ...(newBranch
            ? {
                createWorktree: {
                  sourceWorkspaceId: workspaceId,
                  branch: newBranch,
                  createBranch: true,
                  baseRef: typeof args.base_ref === "string" && args.base_ref.trim() ? args.base_ref.trim() : null,
                },
              }
            : {}),
          title,
          ...(typeof args.profile === "string" && args.profile.trim() ? { profile: args.profile.trim() } : {}),
          ...(typeof args.executor === "string" && args.executor.trim() ? { executor: args.executor.trim() } : {}),
          model: typeof args.model === "string" && args.model.trim() ? args.model.trim() : null,
          effort: typeof args.effort === "string" && args.effort.trim() ? args.effort.trim() : null,
          permissionMode: typeof args.permission_mode === "string" ? args.permission_mode : "auto",
          dependsOn: Array.isArray(args.depends_on)
            ? args.depends_on.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
            : [],
          gate: args.gate === "human" || args.gate === "coordinator" ? args.gate : "auto",
          ...(typeof args.confirm_graph === "boolean" ? { confirmGraph: args.confirm_graph } : {}),
          ...(timeoutSec !== undefined ? { timeoutSec } : {}),
          ...(maxRetries !== undefined || fallbackExecutor
            ? { retryPolicy: { maxRetries: maxRetries ?? 1, ...(fallbackExecutor ? { fallbackExecutor } : {}) } }
            : {}),
          context: {
            objective,
            background: typeof args.background === "string" ? args.background : "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
        env,
        signal,
        customFetch,
      );
      if (receipt.result?.awaitingGraphConfirmation === "true") {
        return {
          output: JSON.stringify(
            {
              ...(receipt.result ?? {}),
              awaitingGraphConfirmation: true,
              hint: "Graph staged for user review and confirmation. Summarize briefly and end your turn without waiting.",
            },
            null,
            2,
          ),
          isError: false,
        };
      }
      if (args.wait === true && typeof receipt.result?.assignmentId === "string") {
        const waitSec =
          typeof args.wait_timeout_sec === "number" && Number.isFinite(args.wait_timeout_sec)
            ? Math.min(3_600, Math.max(5, Math.floor(args.wait_timeout_sec)))
            : 300;
        const waited = await waitAssignmentsViaHost({
          explicitIds: [receipt.result.assignmentId],
          coordinationId: null,
          mode: "all",
          ignoreAttention: false,
          timeoutMs: waitSec * 1_000,
          env,
          signal,
          customFetch,
        });
        return { output: JSON.stringify({ ...(receipt.result ?? {}), wait: waited }, null, 2), isError: false };
      }
      return { output: JSON.stringify(receipt.result ?? { ok: true }, null, 2), isError: false };
    }

    if (name === "ramulus_apply_dag") {
      if (!Array.isArray(args.nodes) || args.nodes.length === 0) {
        return { output: "ramulus_apply_dag requires a non-empty nodes array.", isError: true };
      }
      const nodes = args.nodes.map((raw, idx) => {
        const n = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
        const wsId =
          (typeof n.workspace_id === "string" && n.workspace_id.trim()) ||
          (typeof n.targetWorkspaceId === "string" && n.targetWorkspaceId.trim()) ||
          defaultWorkspaceId;
        const key = (typeof n.key === "string" && n.key.trim()) || `n${idx + 1}`;
        const objective = (typeof n.objective === "string" && n.objective.trim()) || "";
        const title = ((typeof n.title === "string" && n.title.trim()) || objective || key).slice(0, 160);
        const newBranch = typeof n.new_worktree_branch === "string" ? n.new_worktree_branch.trim() : "";
        const timeoutSec =
          typeof n.timeout_sec === "number" && Number.isFinite(n.timeout_sec) ? Math.floor(n.timeout_sec) : undefined;
        const maxRetries =
          typeof n.max_retries === "number" && Number.isFinite(n.max_retries) ? Math.floor(n.max_retries) : undefined;
        const fallbackExecutor =
          typeof n.fallback_executor === "string" && n.fallback_executor.trim()
            ? n.fallback_executor.trim()
            : undefined;
        return {
          key,
          title,
          targetWorkspaceId: wsId,
          ...(newBranch
            ? {
                createWorktree: {
                  sourceWorkspaceId: wsId,
                  branch: newBranch,
                  createBranch: true,
                  baseRef: typeof n.base_ref === "string" && n.base_ref.trim() ? n.base_ref.trim() : null,
                },
              }
            : {}),
          ...(typeof n.profile === "string" && n.profile.trim() ? { profile: n.profile.trim() } : {}),
          ...(typeof n.executor === "string" && n.executor.trim() ? { executor: n.executor.trim() } : {}),
          model: typeof n.model === "string" && n.model.trim() ? n.model.trim() : null,
          effort: typeof n.effort === "string" && n.effort.trim() ? n.effort.trim() : null,
          permissionMode: typeof n.permission_mode === "string" ? n.permission_mode : "auto",
          dependsOnKeys: Array.isArray(n.depends_on)
            ? n.depends_on.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
            : [],
          gate: n.gate === "human" || n.gate === "coordinator" ? n.gate : "auto",
          ...(timeoutSec !== undefined ? { timeoutSec } : {}),
          ...(maxRetries !== undefined || fallbackExecutor
            ? { retryPolicy: { maxRetries: maxRetries ?? 1, ...(fallbackExecutor ? { fallbackExecutor } : {}) } }
            : {}),
          context: {
            objective,
            background: typeof n.background === "string" ? n.background : "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        };
      });
      const maxConcurrency =
        typeof args.max_concurrency === "number" && Number.isFinite(args.max_concurrency)
          ? Math.floor(args.max_concurrency)
          : undefined;
      const receipt = await hostCommand(
        "assignment.apply",
        {
          fromAgentId: agentId,
          coordinationId:
            typeof args.coordination_id === "string" && args.coordination_id.trim()
              ? args.coordination_id.trim()
              : null,
          suite: typeof args.suite === "string" && args.suite.trim() ? args.suite.trim() : null,
          ...(typeof args.confirm_graph === "boolean" ? { confirmGraph: args.confirm_graph } : {}),
          ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
          nodes,
        },
        env,
        signal,
        customFetch,
      );
      if (receipt.result?.awaitingGraphConfirmation === "true") {
        return {
          output: JSON.stringify(
            {
              ...(receipt.result ?? {}),
              awaitingGraphConfirmation: true,
              hint: "Graph staged for user review and confirmation. Summarize briefly and end your turn without waiting.",
            },
            null,
            2,
          ),
          isError: false,
        };
      }
      if (args.wait === true) {
        const createdIds =
          typeof receipt.result?.assignmentIds === "string"
            ? receipt.result.assignmentIds
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
        const cordId = typeof receipt.result?.coordinationId === "string" ? receipt.result.coordinationId : null;
        if (createdIds.length > 0 || cordId) {
          const waitSec =
            typeof args.wait_timeout_sec === "number" && Number.isFinite(args.wait_timeout_sec)
              ? Math.min(3_600, Math.max(5, Math.floor(args.wait_timeout_sec)))
              : 300;
          const waited = await waitAssignmentsViaHost({
            explicitIds: createdIds,
            coordinationId: createdIds.length > 0 ? null : cordId,
            mode: args.wait_mode === "any" ? "any" : "all",
            ignoreAttention: false,
            timeoutMs: waitSec * 1_000,
            env,
            signal,
            customFetch,
          });
          return { output: JSON.stringify({ ...(receipt.result ?? {}), wait: waited }, null, 2), isError: false };
        }
      }
      return { output: JSON.stringify(receipt.result ?? { ok: true }, null, 2), isError: false };
    }

    return { output: `Unknown Ramulus tool: ${name}`, isError: true };
  } catch (err) {
    return {
      output: err instanceof Error ? err.message : String(err),
      isError: true,
    };
  }
}
