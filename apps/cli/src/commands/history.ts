// Unified `ramulus history` CLI command family routing exclusively through @ramulus/client.
// Supports browsing, full-text search, read-only transcript inspection, export, index status, and reindex.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { HistoryClient, HistorySearchQuery, HistorySessionsQuery, HostClient } from "@ramulus/client";
import {
  type Conversation,
  formatSessionKey,
  HistoryHasFlag,
  type HistoryIndexStatus,
  type HistoryLifecycleFilter,
  type HistorySearchResponse,
  type HistorySessionSummary,
  type HistorySessionsResponse,
  HistorySortBy,
  HistoryTimeBucket,
  type Item,
  parseSessionIdentifier,
} from "@ramulus/core";
import { flagBool, flagInt, flagList, flagStr, type ParsedArgs } from "../framework/args.ts";
import { isAgentMode, resolveSingleTarget } from "../framework/client.ts";
import { CliError, EXIT_AUTH, EXIT_ERROR, EXIT_USAGE } from "../framework/envelope.ts";
import { outputMode, preview } from "../framework/output.ts";
import type { CommandRegistry } from "../framework/registry.ts";

const LIST_SORT_OPTIONS: readonly HistorySortBy[] = ["updated", "created", "turns", "cost"];
const SEARCH_SORT_OPTIONS: readonly HistorySortBy[] = ["relevance", "updated", "created", "turns", "cost"];
const REINDEX_TARGETS = ["all", "ramulus"] as const;
type ReindexTarget = (typeof REINDEX_TARGETS)[number];

export type ParsedSessionTarget = { kind: "ramulus"; agentId: string };

function requireOperatorMode(env: NodeJS.ProcessEnv, action: string): void {
  if (isAgentMode(env)) {
    throw new CliError({
      exitCode: EXIT_AUTH,
      code: "human_only",
      message: `Command "${action}" is restricted to human operators in Pinned Agent Mode.`,
    });
  }
}

function requireHistoryClient(client: HostClient): HistoryClient {
  if (!client.history) {
    throw new CliError({
      exitCode: EXIT_ERROR,
      code: "history_unavailable",
      message: "Connected Host client does not expose the History API.",
    });
  }
  return client.history;
}

export function formatSearchQualifier(key: string, value: string): string {
  const trimmed = value.trim();
  const escaped = trimmed.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return /\s/.test(trimmed) ? `${key}:"${escaped}"` : `${key}:${trimmed}`;
}

export function parseHistorySessionTarget(raw: string): ParsedSessionTarget {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "missing_argument",
      message: "Provide a Ramulus session key (`ramulus:<agentId>`, `ramulus://agent/<agentId>`) or `<agentId>`.",
    });
  }
  const parsed = parseSessionIdentifier(trimmed, {
    allowBareAgentId: true,
    allowUnknownExecutorPrefix: false,
  });
  if (!parsed || parsed.kind !== "ramulus") {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_session_key",
      message: `Invalid Ramulus session key "${raw}". Expected ramulus:<agentId>, ramulus://agent/<agentId>, or <agentId>.`,
    });
  }
  return { kind: "ramulus", agentId: parsed.agentId };
}

export function normalizeExportSessionKey(raw: string): string {
  const target = parseHistorySessionTarget(raw);
  return formatSessionKey({ kind: "ramulus", agentId: target.agentId });
}

function parseLifecycle(parsed: ParsedArgs): HistoryLifecycleFilter | undefined {
  const archived = flagBool(parsed, "archived");
  const active = flagBool(parsed, "active");
  if (archived && active) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "conflicting_flags",
      message: "Cannot combine --archived and --active.",
    });
  }
  if (archived) return "archived";
  if (active) return "active";
  return undefined;
}

function parseBucket(parsed: ParsedArgs): HistoryTimeBucket | undefined {
  const raw = flagStr(parsed, "bucket");
  if (raw === undefined) return undefined;
  const parsedBucket = HistoryTimeBucket.safeParse(raw.trim().toLowerCase());
  if (!parsedBucket.success) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_bucket",
      message: `--bucket must be one of ${HistoryTimeBucket.options.join(", ")} (got "${raw}")`,
    });
  }
  return parsedBucket.data;
}

function parseHasFlags(parsed: ParsedArgs): HistoryHasFlag[] | undefined {
  const rawItems = flagList(parsed, "has")
    .flatMap((s) => s.split(","))
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (rawItems.length === 0) return undefined;
  const out: HistoryHasFlag[] = [];
  for (const item of rawItems) {
    const parsedFlag = HistoryHasFlag.safeParse(item);
    if (!parsedFlag.success) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_has_flag",
        message: `Invalid --has flag "${item}" (expected one of: ${HistoryHasFlag.options.join(", ")})`,
      });
    }
    if (!out.includes(parsedFlag.data)) out.push(parsedFlag.data);
  }
  return out;
}

function parseSort(parsed: ParsedArgs, allowed: readonly HistorySortBy[]): HistorySortBy | undefined {
  const raw = flagStr(parsed, "sort");
  if (raw === undefined) return undefined;
  const low = raw.trim().toLowerCase();
  const parsedSort = HistorySortBy.safeParse(low);
  if (!parsedSort.success || !allowed.includes(parsedSort.data)) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_sort",
      message: `--sort must be one of ${allowed.join(", ")} (got "${raw}")`,
    });
  }
  return parsedSort.data;
}

function parsePositiveInt(parsed: ParsedArgs, name: string, max?: number): number | undefined {
  const val = flagInt(parsed, name);
  if (val === undefined) return undefined;
  if (val < 1 || (max !== undefined && val > max)) {
    const range = max !== undefined ? `between 1 and ${max}` : ">= 1";
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_flag",
      message: `--${name} must be an integer ${range} (got ${val})`,
    });
  }
  return val;
}

function compactLine(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function formatUtcTimestamp(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "never";
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")}Z`;
}

function sessionBadge(s: Pick<HistorySessionSummary, "archived">): string {
  return s.archived ? "[archived]" : "[active]";
}

function sessionWorkspaceLabel(s: Pick<HistorySessionSummary, "workspaceName" | "branch">): string {
  if (!s.workspaceName) return "(workspace)";
  return s.branch ? `${s.workspaceName}:${s.branch}` : s.workspaceName;
}

function renderSessionTable(res: HistorySessionsResponse): string {
  if (res.items.length === 0) return "No history sessions found.";

  const rows = res.items.map((s) => ({
    key: s.key,
    badge: sessionBadge(s),
    executor: s.executor,
    workspace: compactLine(sessionWorkspaceLabel(s), 24),
    turns: `${s.turnCount}t`,
    updated: formatUtcTimestamp(s.updatedAt),
    title: compactLine(s.title, 72),
  }));

  const keyW = Math.min(40, Math.max(3, ...rows.map((r) => r.key.length)));
  const badgeW = Math.max(5, ...rows.map((r) => r.badge.length));
  const execW = Math.max(8, ...rows.map((r) => r.executor.length));
  const wsW = Math.max(9, ...rows.map((r) => r.workspace.length));
  const turnsW = Math.max(5, ...rows.map((r) => r.turns.length));
  const updW = 17;

  const header = [
    "KEY".padEnd(keyW),
    "BADGE".padEnd(badgeW),
    "EXECUTOR".padEnd(execW),
    "WORKSPACE".padEnd(wsW),
    "TURNS".padStart(turnsW),
    "UPDATED".padEnd(updW),
    "TITLE",
  ].join("  ");

  const lines = [
    header,
    ...rows.map((r) =>
      [
        r.key.padEnd(keyW),
        r.badge.padEnd(badgeW),
        r.executor.padEnd(execW),
        r.workspace.padEnd(wsW),
        r.turns.padStart(turnsW),
        r.updated.padEnd(updW),
        r.title,
      ].join("  "),
    ),
  ];

  if (res.nextCursor) {
    lines.push("", `Next page: --cursor ${res.nextCursor}`);
  }
  return lines.join("\n");
}

function renderSearchResults(res: HistorySearchResponse): string {
  if (res.hits.length === 0) return "No matching history sessions found.";

  const lines: string[] = [];
  for (const hit of res.hits) {
    const s = hit.session;
    const matchLabel = `${hit.matchCount} ${hit.matchCount === 1 ? "match" : "matches"}`;
    lines.push(
      `${s.key}  ${sessionBadge(s)}  ${s.executor}  ${sessionWorkspaceLabel(s)}  ${s.turnCount}t  ${formatUtcTimestamp(s.updatedAt)}  ${compactLine(s.title, 80)}  (${matchLabel})`,
    );
    for (const sn of hit.snippets) {
      const turnPrefix = sn.turnIndex != null ? `#T${sn.turnIndex} ` : "";
      const ctxSuffix = sn.contextLabel ? ` (${sn.contextLabel})` : "";
      lines.push(`  ${turnPrefix}[${sn.field}]${ctxSuffix} ${compactLine(sn.text, 200)}`);
    }
  }

  if (res.truncated) {
    lines.push(
      "",
      "Note: results were truncated; narrow your filters or use >=3 character terms for full trigram search.",
    );
  }
  if (res.nextCursor) {
    lines.push("", `Next page: --cursor ${res.nextCursor}`);
  }
  return lines.join("\n");
}

function renderConversationItem(item: Item): string | null {
  switch (item.kind) {
    case "user_message":
      return `User: ${item.text}`;
    case "follow_up":
      return `Follow-up [${item.status}]: ${item.text}`;
    case "agent_message":
      return `Assistant: ${item.text}`;
    case "reasoning":
      return `[reasoning] ${compactLine(item.text, 240)}`;
    case "tool_call": {
      const files = [...new Set([...item.locations.map((l) => l.path), ...item.diffs.map((d) => d.path)])];
      const fileInfo = files.length
        ? ` (${files.slice(0, 4).join(", ")}${files.length > 4 ? `, +${files.length - 4}` : ""})`
        : "";
      return `[tool:${item.toolKind}/${item.status}] ${item.title}${fileInfo}`;
    }
    case "subagent":
      return `[subagent:${item.status}] ${item.title}${item.summary ? ` — ${compactLine(item.summary, 160)}` : ""}`;
    case "plan":
      return `[plan] ${item.entries.map((e) => `${e.status}: ${e.text}`).join("; ")}`;
    case "permission_request":
      return item.status === "pending" ? `[permission:${item.status}] ${item.title}` : null;
    case "question":
      return `[question:${item.status}] ${item.questions.map((q) => q.prompt).join("; ")}`;
    case "error":
      return `[error:${item.code}] ${item.message}`;
    case "note":
      return `[note] ${item.text}`;
    case "delegation":
      return `[delegation:${item.status}] ${item.title} (${item.scope}, ${item.executor})`;
    case "agent_report":
      return `[report:${item.status}] ${item.summary}`;
    case "cross_question":
      return `[cross_question:${item.status}] ${item.fromAgentId} -> ${item.toAgentId}: ${item.question}${item.reply ? ` => ${item.reply}` : ""}`;
    case "worktree_op":
      return `[worktree:${item.opKind}/${item.status}] ${item.branch ?? item.targetPath}${item.message ? ` — ${item.message}` : ""}`;
    case "computer_activity":
      return `[computer:${item.status}] ${item.targetLabel} (${item.actionCount} actions, last: ${item.lastAction})`;
    case "fork_marker":
      return `[fork:${item.forkMode}] from ${item.sourceAgentId} (${item.sourceTitle})`;
    case "carried_context":
      return `[carried_context:${item.deliveryStatus}] from ${item.bundle.sourceAgentId} (${item.bundle.turnCount} turns)`;
  }
}

function renderRamulusConversation(conv: Conversation): string {
  const lines: string[] = [];
  const agent = conv.agent;
  const headerBadge = agent
    ? `  [${agent.archived ? "ramulus/archived" : agent.state}]  ${agent.executor}${agent.model ? ` (${agent.model})` : ""}`
    : "";
  lines.push(`Session:  ramulus:${conv.agentId}${headerBadge}`);
  if (agent?.title) lines.push(`Title:    ${agent.title}`);
  const turnRange =
    conv.oldestTurnIndex != null && conv.newestTurnIndex != null
      ? ` (#T${conv.oldestTurnIndex}..#T${conv.newestTurnIndex})`
      : "";
  const pageHints: string[] = [];
  if (conv.hasMore && conv.oldestTurnIndex != null) pageHints.push(`older: --before-turn ${conv.oldestTurnIndex}`);
  if (conv.hasNewer) pageHints.push("newer turns available");
  lines.push(`Turns:    ${conv.turns.length}${turnRange}${pageHints.length ? `  [${pageHints.join("; ")}]` : ""}`);

  if (conv.turns.length === 0 && conv.items.length === 0) {
    lines.push("", "(empty conversation)");
    return lines.join("\n");
  }

  const itemsByTurn = new Map<string, Item[]>();
  for (const item of conv.items) {
    const arr = itemsByTurn.get(item.turnId);
    if (arr) arr.push(item);
    else itemsByTurn.set(item.turnId, [item]);
  }
  for (const arr of itemsByTurn.values()) arr.sort((a, b) => a.order - b.order);

  const sortedTurns = [...conv.turns].sort((a, b) => a.index - b.index);
  const renderedTurnIds = new Set<string>();
  for (const turn of sortedTurns) {
    renderedTurnIds.add(turn.id);
    lines.push("", `--- Turn #T${turn.index} [${turn.status}] ${formatUtcTimestamp(turn.startedAt)} ---`);
    const turnItems = itemsByTurn.get(turn.id) ?? [];
    for (const item of turnItems) {
      const rendered = renderConversationItem(item);
      if (rendered !== null) lines.push(rendered);
    }
    if (turnItems.length === 0 && turn.message) {
      lines.push(turn.message);
    }
  }

  const orphanItems = conv.items.filter((i) => !renderedTurnIds.has(i.turnId)).sort((a, b) => a.order - b.order);
  const renderedOrphans = orphanItems
    .map((item) => renderConversationItem(item))
    .filter((line): line is string => line !== null);
  if (renderedOrphans.length > 0) {
    lines.push("", "--- Items ---");
    for (const line of renderedOrphans) {
      lines.push(line);
    }
  }

  return lines.join("\n");
}

function renderHistoryStatus(status: HistoryIndexStatus): string {
  const lines = [
    `Ramulus index:  ${status.ramulusIndexedAgents} agents / ${status.ramulusIndexedDocs} docs`,
    `State:          reindexing=${status.reindexing ? "yes" : "no"}`,
    `Last reindex:   ${formatUtcTimestamp(status.lastReindexAt)}`,
  ];
  if (status.lastError) lines.push(`Last error:     ${status.lastError}`);
  return lines.join("\n");
}

export function registerHistoryCommands(registry: CommandRegistry): void {
  // ── history list ──
  registry.register({
    family: "history",
    subcommand: "list",
    view: "summary",
    summary: "List Ramulus Agent conversation history with filters and pagination",
    usage:
      "ramulus history list [--bucket all|day|yesterday|week|month|older] [--workspace <id>] [--project <id>] [--branch <name>] [--executor <id>] [--archived|--active] [--has <flag>] [--sort updated|created|turns|cost] [--limit <n>] [--cursor <c>] [--json]",
    flags: [
      { name: "bucket", type: "string", description: "Time bucket: all | day | yesterday | week | month | older" },
      { name: "workspace", type: "string", description: "Filter by Workspace ID" },
      { name: "project", type: "string", description: "Filter by Project ID" },
      { name: "branch", type: "string", description: "Filter by Git branch name" },
      { name: "executor", type: "string", description: "Filter by Executor ID (e.g. claude, codex, pi, ramulus)" },
      { name: "archived", type: "boolean", description: "Only show archived sessions" },
      { name: "active", type: "boolean", description: "Only show active (non-archived) sessions" },
      {
        name: "has",
        type: "string[]",
        description:
          "Filter by content flags (diff, tool, error, plan, attachment, fork, report, schedule; repeatable or CSV)",
      },
      { name: "sort", type: "string", description: "Sort order: updated | created | turns | cost" },
      { name: "limit", type: "integer", description: "Maximum sessions per page (1-100)" },
      { name: "cursor", type: "string", description: "Pagination cursor from a previous page" },
    ],
    requiredCapabilities: ["agent.observe", "context.read"],
    examples: [
      "ramulus history list --bucket week --limit 20",
      "ramulus history list --workspace ws-1 --archived --has diff,error --json",
    ],
    handler: async ({ parsed, env }) => {
      const bucket = parseBucket(parsed);
      const workspaceId = flagStr(parsed, "workspace");
      const projectId = flagStr(parsed, "project");
      const branch = flagStr(parsed, "branch");
      const executor = flagStr(parsed, "executor");
      const lifecycle = parseLifecycle(parsed);
      const has = parseHasFlags(parsed);
      const sort = parseSort(parsed, LIST_SORT_OPTIONS);
      const limit = parsePositiveInt(parsed, "limit", 100) ?? (outputMode(parsed, env).summary ? 10 : undefined);
      const cursor = flagStr(parsed, "cursor");

      const query: HistorySessionsQuery = {
        tzOffsetMin: new Date().getTimezoneOffset(),
        ...(bucket ? { bucket } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(branch ? { branch } : {}),
        ...(executor ? { executor } : {}),
        ...(lifecycle ? { lifecycle } : {}),
        ...(has ? { has } : {}),
        ...(sort ? { sort } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      };

      const target = await resolveSingleTarget(parsed, env);
      try {
        const res = await requireHistoryClient(target.client).sessions(query);
        return {
          data: res,
          summary: () => ({
            data: {
              items: res.items.map((s) => ({
                key: s.key,
                hostId: s.hostId,
                agentId: s.agentId,
                title: preview(s.title),
                state: s.state,
                workspaceId: s.workspaceId,
                updatedAt: s.updatedAt,
              })),
              nextCursor: res.nextCursor,
              hostStates: res.hostStates,
            },
          }),
          quietValue: () => res.items.map((s) => s.key).join("\n"),
          renderText: () => renderSessionTable(res),
        };
      } finally {
        target.close();
      }
    },
  });

  // ── history search ──
  registry.register({
    family: "history",
    subcommand: "search",
    view: "summary",
    summary: "Full-text search across Ramulus conversation history with structured qualifiers",
    usage:
      "ramulus history search <query> [--q <query>] [--workspace <id>] [--project <id>] [--branch <name>] [--executor <id>] [--archived|--active] [--file <path>] [--has <flag>] [--after <t>] [--before <t>] [--sort relevance|updated|created|turns|cost] [--include-aux|--no-aux] [--limit <n>] [--cursor <c>] [--json]",
    flags: [
      {
        name: "q",
        type: "string",
        description: "Search query text (alternative to positional <query>, alias --query)",
      },
      { name: "workspace", type: "string", description: "Filter by Workspace ID" },
      { name: "project", type: "string", description: "Filter by Project ID" },
      { name: "branch", type: "string", description: "Filter by Git branch name" },
      { name: "executor", type: "string", description: "Filter by Executor ID" },
      { name: "archived", type: "boolean", description: "Only search archived sessions" },
      { name: "active", type: "boolean", description: "Only search active sessions" },
      { name: "file", type: "string[]", description: "Filter sessions mentioning or editing a file path (repeatable)" },
      {
        name: "has",
        type: "string[]",
        description:
          "Filter by content flags (diff, tool, error, plan, attachment, fork, report, schedule; repeatable or CSV)",
      },
      { name: "after", type: "string", description: "Only include sessions after time (e.g. 7d, 24h, 2026-11-01)" },
      { name: "before", type: "string", description: "Only include sessions before time (e.g. 2026-12-01)" },
      { name: "sort", type: "string", description: "Sort order: relevance | updated | created | turns | cost" },
      { name: "include-aux", type: "boolean", description: "Always include reasoning and tool output in search" },
      { name: "no-aux", type: "boolean", description: "Strictly exclude reasoning and tool output from search" },
      { name: "limit", type: "integer", description: "Maximum hits per page (1-100)" },
      { name: "cursor", type: "string", description: "Pagination cursor from a previous page" },
    ],
    requiredCapabilities: ["agent.observe", "context.read"],
    examples: [
      'ramulus history search "sqlite lock" --workspace ws-1 --archived',
      "ramulus history search --file apps/host/src/storage/repo.ts --has diff --after 7d --json",
    ],
    handler: async ({ parsed, args, env }) => {
      const flagQuery = flagStr(parsed, "q", "query")?.trim() ?? "";
      const posQuery = args.join(" ").trim();
      const files = flagList(parsed, "file")
        .map((f) => f.trim())
        .filter(Boolean);
      const fileQualifiers = files.map((f) => formatSearchQualifier("file", f));
      const composedQuery = [flagQuery, posQuery, ...fileQualifiers].filter(Boolean).join(" ").trim();

      const workspaceId = flagStr(parsed, "workspace");
      const projectId = flagStr(parsed, "project");
      const branch = flagStr(parsed, "branch");
      const executor = flagStr(parsed, "executor");
      const lifecycle = parseLifecycle(parsed);
      const has = parseHasFlags(parsed);
      const after = flagStr(parsed, "after")?.trim();
      const before = flagStr(parsed, "before")?.trim();
      const sort = parseSort(parsed, SEARCH_SORT_OPTIONS);
      const includeAux = flagBool(parsed, "include-aux");
      const noAux = flagBool(parsed, "no-aux");
      const limit = parsePositiveInt(parsed, "limit", 100) ?? (outputMode(parsed, env).summary ? 10 : undefined);
      const cursor = flagStr(parsed, "cursor");

      const hasAnyFilter = Boolean(
        workspaceId || projectId || branch || executor || lifecycle || has || after || before,
      );
      if (!composedQuery && !hasAnyFilter) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide a search <query> (or --q <query> / filter flags such as --file, --has, --after).",
        });
      }

      const query: HistorySearchQuery = {
        q: composedQuery,
        tzOffsetMin: new Date().getTimezoneOffset(),
        ...(workspaceId ? { workspaceId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(branch ? { branch } : {}),
        ...(executor ? { executor } : {}),
        ...(lifecycle ? { lifecycle } : {}),
        ...(has ? { has } : {}),
        ...(after ? { after } : {}),
        ...(before ? { before } : {}),
        ...(sort ? { sort } : {}),
        ...(noAux
          ? { includeReasoning: false, includeToolOutput: false }
          : includeAux
            ? { includeReasoning: true, includeToolOutput: true }
            : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      };

      const target = await resolveSingleTarget(parsed, env);
      try {
        const res = await requireHistoryClient(target.client).search(query);
        return {
          data: res,
          summary: () => ({
            data: {
              hits: res.hits.map((h) => ({
                key: h.session.key,
                title: preview(h.session.title),
                matchCount: h.matchCount,
                snippet: h.snippets[0] && {
                  field: h.snippets[0].field,
                  turnIndex: h.snippets[0].turnIndex,
                  text: preview(h.snippets[0].text, 160),
                },
              })),
              nextCursor: res.nextCursor,
              totalHits: res.totalHits,
              truncated: res.truncated,
              hostStates: res.hostStates,
            },
          }),
          quietValue: () => res.hits.map((h) => h.session.key).join("\n"),
          renderText: () => renderSearchResults(res),
        };
      } finally {
        target.close();
      }
    },
  });

  // ── history show ──
  registry.register({
    family: "history",
    subcommand: "show",
    summary: "Show a read-only transcript for a Ramulus conversation",
    usage: "ramulus history show <sessionKey-or-agentId> [--turn <n>] [--before-turn <n>] [--limit <n>] [--json]",
    flags: [
      {
        name: "turn",
        type: "integer",
        description: "Center window around 1-based turn index",
      },
      { name: "before-turn", type: "integer", description: "Load turns strictly older than this 1-based turn index" },
      { name: "limit", type: "integer", description: "Maximum number of turns to load (1-200)" },
    ],
    requiredCapabilities: ["agent.observe", "context.read"],
    examples: [
      "ramulus history show ramulus:a-123 --turn 12 --limit 20",
      "ramulus history show a-123 --before-turn 20 --json",
    ],
    handler: async ({ parsed, args, env }) => {
      const rawKey = args[0] ?? flagStr(parsed, "key", "agent", "id");
      if (!rawKey) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus history show <sessionKey-or-agentId> [--turn <n>] [--before-turn <n>] [--limit <n>]",
        });
      }
      const turn = parsePositiveInt(parsed, "turn");
      const beforeTurn = parsePositiveInt(parsed, "before-turn");
      if (turn !== undefined && beforeTurn !== undefined) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "conflicting_flags",
          message: "Cannot combine --turn and --before-turn.",
        });
      }
      const limit = parsePositiveInt(parsed, "limit", 200);
      const parsedKey = parseHistorySessionTarget(rawKey);

      const target = await resolveSingleTarget(parsed, env);
      try {
        const conv = await target.client.conversation(parsedKey.agentId, {
          ...(turn !== undefined ? { aroundTurn: turn } : {}),
          ...(beforeTurn !== undefined ? { beforeTurn } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return {
          data: conv,
          renderText: () => renderRamulusConversation(conv),
        };
      } finally {
        target.close();
      }
    },
  });

  // ── history export ──
  registry.register({
    family: "history",
    subcommand: "export",
    summary: "Export a clean, redacted history session as Markdown or JSON",
    usage:
      "ramulus history export <sessionKey-or-agentId> [--format markdown|json] [--no-tools] [--reasoning] [--out <file>] [--json]",
    flags: [
      { name: "format", type: "string", description: "Export format: markdown (default) | json" },
      { name: "no-tools", type: "boolean", description: "Omit tool calls and diffs from the export" },
      { name: "reasoning", type: "boolean", description: "Include reasoning blocks in the export" },
      {
        name: "out",
        type: "string",
        description: "Write exported content to a file path (creates parent directories)",
      },
    ],
    requiredCapabilities: ["agent.observe", "context.read"],
    examples: [
      "ramulus history export ramulus:a-123 --format markdown --out ./transcripts/a-123.md",
      "ramulus history export a-123 --format json --no-tools",
    ],
    handler: async ({ parsed, args, env }) => {
      const rawKey = args[0] ?? flagStr(parsed, "key", "agent", "id");
      if (!rawKey) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus history export <sessionKey-or-agentId> [--format markdown|json] [--out <file>]",
        });
      }
      const key = normalizeExportSessionKey(rawKey);
      const formatRaw = (flagStr(parsed, "format") ?? "markdown").trim().toLowerCase();
      if (formatRaw !== "markdown" && formatRaw !== "json") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_format",
          message: `--format must be "markdown" or "json" (got "${formatRaw}")`,
        });
      }
      const format: "markdown" | "json" = formatRaw;
      const includeTools = !flagBool(parsed, "no-tools");
      const includeReasoning = flagBool(parsed, "reasoning");
      const outArg = flagStr(parsed, "out");

      const target = await resolveSingleTarget(parsed, env);
      try {
        const exported = await requireHistoryClient(target.client).exportSession({
          key,
          format,
          includeTools,
          includeReasoning,
        });
        if (outArg) {
          const outPath = resolve(outArg);
          mkdirSync(dirname(outPath), { recursive: true });
          writeFileSync(outPath, exported.content, "utf8");
          const bytes = Buffer.byteLength(exported.content, "utf8");
          return {
            data: {
              key,
              format,
              filename: exported.filename,
              mime: exported.mime,
              outPath,
              bytes,
            },
            renderText: () => `Exported ${key} (${format}, ${bytes} bytes) -> ${outPath}`,
          };
        }
        return {
          data: exported,
          renderText: () => exported.content.replace(/\n$/, ""),
        };
      } finally {
        target.close();
      }
    },
  });

  // ── history status ──
  registry.register({
    family: "history",
    subcommand: "status",
    summary: "Show History FTS5 index counts and reindex state",
    usage: "ramulus history status [--json]",
    requiredCapabilities: ["agent.observe", "context.read"],
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const status = await requireHistoryClient(target.client).status();
        return {
          data: status,
          renderText: () => renderHistoryStatus(status),
        };
      } finally {
        target.close();
      }
    },
  });

  // ── history reindex ──
  registry.register({
    family: "history",
    subcommand: "reindex",
    summary: "Rebuild derived History FTS5 search indexes on the local Host (operator-only)",
    usage: "ramulus history reindex [--target all|ramulus] [--json]",
    flags: [{ name: "target", type: "string", description: "Index scope to rebuild: all (default) | ramulus" }],
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, env }) => {
      requireOperatorMode(env, "history reindex");
      const targetRaw = flagStr(parsed, "target");
      let reindexTarget: ReindexTarget | undefined;
      if (targetRaw !== undefined) {
        const low = targetRaw.trim().toLowerCase();
        if (!REINDEX_TARGETS.includes(low as ReindexTarget)) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_target",
            message: `--target must be "all" or "ramulus" (got "${targetRaw}")`,
          });
        }
        reindexTarget = low as ReindexTarget;
      }

      const target = await resolveSingleTarget(parsed, env);
      try {
        const res = await requireHistoryClient(target.client).reindex({
          ...(reindexTarget ? { target: reindexTarget } : {}),
        });
        return {
          data: res,
          renderText: () =>
            [
              `History reindex (${reindexTarget ?? "ramulus"}) ${res.started ? "started" : "already in progress"}`,
              renderHistoryStatus(res.status),
            ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });
}
