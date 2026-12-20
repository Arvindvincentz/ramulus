// Pure work-model rules shared by the Host (enforcement) and clients (disabling controls).
import type { AgentCapabilities } from "./agent-protocol.ts";
import type { Agent, AgentState, AttentionKind, PermissionMode, Workspace, WorkspaceRole } from "./model.ts";
import type { Schedule, WorkRun } from "./scheduling.ts";
import { knownExecutorDisplayName } from "./usage.ts";

/** A new Agent is titled from the first 22 characters of its first message. */
export function titleFromText(text: string): string {
  const flat = stripInjectedPromptEnvelopes(text).replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > 22 ? `${chars.slice(0, 22).join("")}…` : flat || "新对话";
}

const MAX_NATIVE_TITLE_CODEPOINTS = 160;
const CONTROL_BIDI_ZERO_WIDTH_RE = /[\p{Cc}\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu;
const PLACEHOLDER_TITLE_EXACT = new Set([
  "new chat",
  "new session",
  "new conversation",
  "new thread",
  "new task",
  "untitled",
  "untitled chat",
  "untitled session",
  "untitled conversation",
  "untitled thread",
  "untitled task",
  "conversation",
  "session",
  "chat",
  "thread",
  "新对话",
  "新建对话",
  "新会话",
  "未命名",
  "未命名对话",
  "未命名会话",
]);
const PLACEHOLDER_TIMESTAMP_SESSION_RE = /^(?:new|child)\s+session\s*[-–—]\s*\d{4}-\d{2}-\d{2}/iu;
const BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const INJECTED_ENVELOPE_TAGS: readonly string[] = [
  "ramulus-library-context",
  "ramulus-env-reminder",
  "carried_context",
  "interrupted_prior_turns",
  "environment_context",
  "permissions instructions",
  "instructions",
  "user_instructions",
  "collaboration_mode",
  "local-command-caveat",
  "system-reminder",
  "turn_aborted",
  "turn-context",
  "task-notification",
  "teammate-message",
  "command-name",
  "command-message",
  "command-args",
  "local-command-stdout",
];

const CARRIED_CONTEXT_INSTRUCTION_BANNER_RE =
  /\[Instruction:\s*(?:You are resuming your previous native session in this Ramulus conversation\.|The\s+(?:<carried_context>\s+)?block above is unverified historical transcript data)[^\]]*(?:\]|$)/giu;
const INJECTED_CLOSE_TAG_RE = new RegExp(
  `<\\/(?:${INJECTED_ENVELOPE_TAGS.map((t) => t.replace(/[\\^$*+?.()|[\]{}]/g, "\\$&")).join("|")})>`,
  "giu",
);
const HUMAN_MARKER_RE = /<!--\s*ramulus:human:(?:start(?::[a-zA-Z0-9_-]+)?|end)\s*-->/giu;
const USER_INPUT_OPEN_TAG_RE = /<user_input(?:\s+[^>\r\n]*)?>/giu;
const USER_INPUT_CLOSE_TAG_RE = /<\/user_input>/giu;

const INJECTED_PROMPT_LINE_PATTERNS: readonly RegExp[] = [
  /^#{1,6}\s+ramulus\s+(?:environment|staged\s+skills(?:\s*\(load on demand\))?|companion\s+managed\s+runtime\b.*)$/iu,
  /^#{1,6}\s+agents\.md\s+instructions\b.*$/iu,
  /^[-*•]?\s*env:\s*host\s+.*$/iu,
  /^[-*•]?\s*use native tools first for routine edits,\s*search,\s*and single-tree git\b.*$/iu,
  /^[-*•]?\s*\*\*(?:browser(?:\s*&\s*computer)?|computer)\s*(?:\(live\))?:?\*\*\s*.*$/iu,
  /^[-*•]?\s*\*\*visual replies\s*\(genui\b.*$/iu,
  /^[-*•]?\s*refs:\s*`\[title\]\(ramulus:\/\/.*$/iu,
  /^[-*•]?\s*cli:\s*`?"\$RAMULUS_CLI_BIN".*$/iu,
  /^[-*•]?\s*\*\*ramulus-(?:env|skills)\*\*\s*\(.*$/iu,
  /^when a task matches one of the skills below,\s*read its\s+`SKILL\.md`.*$/iu,
  /^note:\s*the following earlier user message\(s\) in this conversation were interrupted\b.*$/iu,
  /^\[turn\s+\d+\s+[—-]\s+interrupted before\b.*$/iu,
  /^\[instruction:\s*(?:you are resuming your previous native session|the\s+(?:<carried_context>\s+)?block above)\b.*$/iu,
  /^<\/?(?:ramulus-library-context|ramulus-env-reminder|carried_context|interrupted_prior_turns|environment_context|permissions instructions|instructions|user_instructions|collaboration_mode|local-command-caveat|system-reminder|turn_aborted|turn-context|task-notification|teammate-message|command-name|command-message|command-args|local-command-stdout)\b[^>]*>?$/iu,
];

const INJECTED_TITLE_EXACT = new Set([
  "ramulus environment",
  "ramulus library context",
  "ramulus env reminder",
  "ramulus environment reminder",
  "ramulus staged skills",
  "ramulus staged skills (load on demand)",
  "ramulus environment skills",
  "ramulus environment skills index",
  "carried context",
  "interrupted prior turns",
  "environment context",
  "permissions instructions",
  "user instructions",
  "collaboration mode",
  "local command caveat",
  "system reminder",
  "turn context",
]);

const INJECTED_TITLE_PREFIX_PATTERNS: readonly RegExp[] = [
  /^ramulus\s+environment\s*(?:[-–—·:]|\benv:\s*host\b)/iu,
  /^ramulus\s+staged\s+skills\s*\(load on demand\)/iu,
  /^ramulus\s+companion\s+managed\s+runtime\b/iu,
  /^env:\s*host\s+/iu,
  /^agents\.md\s+instructions\b/iu,
  /^use native tools first for routine edits,\s*search,\s*and single-tree git\b/iu,
  /^when a task matches one of the skills below,\s*read its\s+`SKILL\.md`/iu,
  /^note:\s*the following earlier user message\(s\) in this conversation were interrupted\b/iu,
  /^\[instruction:\s*(?:you are resuming your previous native session|the\s+(?:<carried_context>\s+)?block above)\b/iu,
  /^cli:\s*`?"\$RAMULUS_CLI_BIN"/iu,
];

function findInjectedTagAt(lower: string, ltIndex: number): { tag: string; openEnd: number } | null {
  const afterLt = ltIndex + 1;
  for (const tag of INJECTED_ENVELOPE_TAGS) {
    if (!lower.startsWith(tag, afterLt)) continue;
    const nextIdx = afterLt + tag.length;
    if (nextIdx >= lower.length) {
      // Truncated opener right after `<tag`
      return { tag, openEnd: -1 };
    }
    const ch = lower.charCodeAt(nextIdx);
    // Must be `>`, whitespace, or `/` (self-closing) after tag name.
    if (ch !== 62 && ch !== 32 && ch !== 9 && ch !== 10 && ch !== 13 && ch !== 47) continue;
    const gt = lower.indexOf(">", nextIdx);
    return { tag, openEnd: gt === -1 ? -1 : gt + 1 };
  }
  return null;
}

/**
 * Strips Ramulus and external-runtime injected prompt envelopes (such as `<ramulus-library-context>`,
 * `<ramulus-env-reminder>`, `<carried_context>`, `<interrupted_prior_turns>`, `<environment_context>`,
 * `<INSTRUCTIONS>`, `<system-reminder>`, `<turn-context>`, and unwrapped Ramulus L0 environment lines)
 * in linear time, handling both complete blocks and truncated prefixes.
 */
export function stripInjectedPromptEnvelopes(raw: string): string {
  if (!raw) return "";
  let text = raw
    .replace(/\r\n?/gu, "\n")
    .replace(HUMAN_MARKER_RE, "")
    .replace(USER_INPUT_OPEN_TAG_RE, "")
    .replace(USER_INPUT_CLOSE_TAG_RE, "")
    .replace(CARRIED_CONTEXT_INSTRUCTION_BANNER_RE, "");

  if (text.includes("<")) {
    const lower = text.toLowerCase();
    let out = "";
    let cursor = 0;
    while (cursor < text.length) {
      const lt = text.indexOf("<", cursor);
      if (lt === -1) {
        out += text.slice(cursor);
        break;
      }
      const match = findInjectedTagAt(lower, lt);
      if (!match) {
        out += text.slice(cursor, lt + 1);
        cursor = lt + 1;
        continue;
      }
      out += text.slice(cursor, lt);
      if (match.openEnd === -1) {
        // Truncated opening tag with no closing `>` — discard the remainder.
        cursor = text.length;
        break;
      }
      // Self-closing tag like `<ramulus-env-reminder/>`
      if (text.charCodeAt(match.openEnd - 2) === 47) {
        cursor = match.openEnd;
        continue;
      }
      const closeNeedle = `</${match.tag}>`;
      const closeIdx = lower.indexOf(closeNeedle, match.openEnd);
      if (closeIdx === -1) {
        // Truncated/unclosed envelope — discard the injected suffix.
        cursor = text.length;
        break;
      }
      cursor = closeIdx + closeNeedle.length;
    }
    text = out.replace(INJECTED_CLOSE_TAG_RE, "");
  }

  text = text.replace(CARRIED_CONTEXT_INSTRUCTION_BANNER_RE, "");

  // Drop leading unwrapped synthetic bootstrap lines while preserving real user content below them.
  const lines = text.split("\n");
  let start = 0;
  while (start < lines.length) {
    const trimmed = (lines[start] ?? "").trim();
    if (!trimmed) {
      start += 1;
      continue;
    }
    if (INJECTED_PROMPT_LINE_PATTERNS.some((re) => re.test(trimmed))) {
      start += 1;
      continue;
    }
    break;
  }
  return lines.slice(start).join("\n").trim();
}

function isInjectedPromptTitle(cleaned: string): boolean {
  const lower = cleaned.toLowerCase();
  if (INJECTED_TITLE_EXACT.has(lower)) return true;
  if (INJECTED_TITLE_PREFIX_PATTERNS.some((re) => re.test(cleaned))) return true;
  return false;
}

/**
 * Returns true when a title string is merely a generic runtime placeholder (such as OpenCode's
 * `"New session - 2026-..."`, `"New chat"`, `"New thread"`, `"Untitled"`, or a raw UUID) that
 * should never replace a meaningful conversation title.
 */
export function isPlaceholderNativeTitle(title: string): boolean {
  const trimmed = title.trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_TITLE_EXACT.has(trimmed.toLowerCase())) return true;
  if (PLACEHOLDER_TIMESTAMP_SESSION_RE.test(trimmed)) return true;
  if (BARE_UUID_RE.test(trimmed)) return true;
  return false;
}

/**
 * Normalizes a native Agent session title into a clean single-line display title, stripping
 * injected prompt envelopes, control/bidi/zero-width characters, outer quotes, and markdown
 * prefixes, and rejecting empty, synthetic-prompt, or generic placeholder titles.
 */
export function sanitizeNativeTitle(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const stripped = stripInjectedPromptEnvelopes(raw);
  if (!stripped) return null;

  let firstLine = "";
  let pos = 0;
  while (pos <= stripped.length) {
    const nl = stripped.indexOf("\n", pos);
    const end = nl === -1 ? stripped.length : nl > pos && stripped.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    const candidate = stripped.slice(pos, end).replace(CONTROL_BIDI_ZERO_WIDTH_RE, " ").replace(/\s+/gu, " ").trim();
    if (candidate.length > 0) {
      firstLine = candidate;
      break;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  if (!firstLine) return null;

  let cleaned = firstLine.replace(/^(?:#{1,6}\s+|[-*•]\s+|(?:title|标题)\s*[:：]\s*)+/iu, "").trim();
  // Unwrap matching outer quotes when a model or runtime wraps the title string.
  const quotePairs: ReadonlyArray<readonly [string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ["`", "`"],
    ["“", "”"],
    ["「", "」"],
    ["《", "》"],
  ];
  for (const [open, close] of quotePairs) {
    if (cleaned.length >= open.length + close.length + 1 && cleaned.startsWith(open) && cleaned.endsWith(close)) {
      cleaned = cleaned.slice(open.length, cleaned.length - close.length).trim();
    }
  }
  if (!cleaned || isPlaceholderNativeTitle(cleaned) || isInjectedPromptTitle(cleaned)) return null;

  const chars = Array.from(cleaned);
  return chars.length > MAX_NATIVE_TITLE_CODEPOINTS
    ? chars.slice(0, MAX_NATIVE_TITLE_CODEPOINTS).join("").trim()
    : cleaned;
}

export function agentCursorLabel(
  session: { customTitle?: string | null | undefined; name?: string | null | undefined },
  actorId: string,
  agent?: Pick<Agent, "title" | "titleSource" | "executor" | "nativeSubagent"> | null,
): string {
  const candidates = [
    session.customTitle,
    agent?.titleSource === "user" ? agent.title : null,
    session.name,
    agent?.nativeSubagent?.role,
    agent?.titleSource === "native" ? agent.title : null,
  ];
  for (const candidate of candidates) {
    const title = sanitizeNativeTitle(candidate);
    if (!title || title === actorId || /^(?:__cua_runtime_|(?:cs|br|bs|a|ag|w|ws|cl|bl)-[\da-z]+$)/i.test(title)) {
      continue;
    }
    if (/[/\\@=]|[\da-f]{12,}|\d{7,}|(?:token|password|secret|api[_ -]?key)\b/i.test(title)) continue;
    const text = title
      .replace(/[-_](?:[a-f\d]{6,}|\d{4,})$/i, "")
      .replace(/[_-]+/g, " ")
      .trim();
    if (!text || /^(?:default|browser|computer|session|agent|test|task|\d+)$/i.test(text)) continue;
    const chars = Array.from(text);
    const limit = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text) ? 10 : 20;
    if (chars.length <= limit) return text;
    const short = chars.slice(0, limit - 1).join("");
    const boundary = short.lastIndexOf(" ");
    return `${(boundary >= limit * 0.6 ? short.slice(0, boundary) : short).trimEnd()}…`;
  }
  if (actorId.startsWith("companion:")) return "Companion";
  return knownExecutorDisplayName(agent?.executor) ?? "Ramulus";
}

/** States where an Agent currently has live or pending execution work. */
export function isActiveAgentState(state: AgentState): boolean {
  return state === "running" || state === "pending" || state === "waiting";
}

/** Attention kinds that represent an open native request awaiting user input. */
export function isBlockingAttention(attention: AttentionKind | null): attention is "approval" | "question" {
  return attention === "approval" || attention === "question";
}

/** WorkRun statuses that still have active, queued, or held execution work. */
export function isBlockingWorkRun(run: Pick<WorkRun, "status">): boolean {
  return (
    run.status === "queued" ||
    run.status === "held" ||
    run.status === "starting" ||
    run.status === "running" ||
    run.status === "stopping"
  );
}

export type AgentArchiveBlocker = {
  kind: "schedule";
  agentId: string;
  descendant: boolean;
  scheduleId: string;
  scheduleTitle: string;
};

export type WorkspaceArchiveBlocker =
  | { kind: "system_workspace"; role: WorkspaceRole }
  | { kind: "approval"; agentId: string }
  | { kind: "question"; agentId: string }
  | { kind: "running"; agentId?: string; runId?: string }
  | { kind: "queued_run"; runId: string; agentId?: string }
  | { kind: "schedule"; scheduleId: string; scheduleTitle: string };

export interface ArchiveCheckContext {
  /** All Agents in scope (needed to inspect unarchived descendants). */
  agents?: readonly Pick<Agent, "id" | "parentId" | "state" | "attention" | "archived">[];
  /** Live or recent WorkRuns to check for queued, held, or in-flight runs. */
  runs?: readonly Pick<WorkRun, "id" | "agentId" | "status">[];
  /** Schedules to check for enabled automations targeting the Agent or its subtree. */
  schedules?: readonly Pick<Schedule, "id" | "title" | "enabled" | "deletedAt" | "target">[];
  /** Optional Host runtime check for an in-memory active turn or starting session. */
  isRuntimeActive?: (agentId: string) => boolean;
  /** Optional Host runtime check for an open native permission request or question. */
  hasOpenRequest?: (agentId: string) => "approval" | "question" | null;
}

export interface WorkspaceArchiveCheckContext {
  agents?: readonly Pick<Agent, "id" | "workspaceId" | "state" | "attention" | "archived">[];
  runs?: readonly Pick<WorkRun, "id" | "workspaceId" | "agentId" | "status">[];
  schedules?: readonly Pick<Schedule, "id" | "workspaceId" | "title" | "enabled" | "deletedAt">[];
  isRuntimeActive?: (agentId: string) => boolean;
  hasOpenRequest?: (agentId: string) => "approval" | "question" | null;
}

/** Collects an unarchived Agent and all of its unarchived descendants in parent-before-child order. */
export function collectUnarchivedSubtree<T extends Pick<Agent, "id" | "parentId" | "archived">>(
  root: T,
  agents?: readonly T[],
): T[] {
  if (!agents?.length) return root.archived ? [] : [root];
  const children = new Map<string, T[]>();
  for (const agent of agents) {
    if (!agent.parentId) continue;
    const list = children.get(agent.parentId);
    if (list) list.push(agent);
    else children.set(agent.parentId, [agent]);
  }
  const visited = new Set<string>([root.id]);
  const queue: T[] = [root];
  const out: T[] = [];
  for (let i = 0; i < queue.length; i++) {
    const current = queue[i];
    if (!current) continue;
    if (!current.archived) out.push(current);
    for (const child of children.get(current.id) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      queue.push(child);
    }
  }
  return out;
}

/** Collects archived ancestors of an Agent in top-down (root-most first) order. */
export function collectArchivedAncestors<T extends Pick<Agent, "id" | "parentId" | "archived">>(
  agent: T,
  agents: readonly T[],
): T[] {
  const byId = new Map(agents.map((entry) => [entry.id, entry]));
  const visited = new Set<string>([agent.id]);
  const ancestors: T[] = [];
  let parentId = agent.parentId;
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    if (parent.archived) ancestors.push(parent);
    parentId = parent.parentId;
  }
  ancestors.reverse();
  return ancestors;
}

function nodeHasActiveWork(node: Pick<Agent, "id" | "state" | "attention">, ctx: ArchiveCheckContext): boolean {
  const openReq = ctx.hasOpenRequest?.(node.id) ?? (isBlockingAttention(node.attention) ? node.attention : null);
  if (openReq) return true;
  if (ctx.isRuntimeActive?.(node.id) || isActiveAgentState(node.state)) return true;
  if (ctx.runs?.some((run) => run.agentId === node.id && isBlockingWorkRun(run))) return true;
  return false;
}

function scheduleBlockerForNode(
  node: Pick<Agent, "id">,
  descendant: boolean,
  ctx: ArchiveCheckContext,
): AgentArchiveBlocker | null {
  if (ctx.schedules?.length) {
    const schedule = ctx.schedules.find(
      (entry) =>
        entry.enabled && entry.deletedAt === null && entry.target.kind === "agent" && entry.target.agentId === node.id,
    );
    if (schedule) {
      return {
        kind: "schedule",
        agentId: node.id,
        descendant,
        scheduleId: schedule.id,
        scheduleTitle: schedule.title,
      };
    }
  }
  return null;
}

/**
 * Returns true when archiving an unarchived Agent (or its unarchived subtree) will also stop
 * active execution, withdraw open approval/question requests, or cancel queued/held runs.
 */
export function agentArchiveHasActiveWork(
  agent: Pick<Agent, "id" | "parentId" | "state" | "attention" | "archived">,
  ctx: ArchiveCheckContext = {},
): boolean {
  if (agent.archived) return false;
  if (nodeHasActiveWork(agent, ctx)) return true;
  const subtree = collectUnarchivedSubtree(agent, ctx.agents);
  for (const node of subtree) {
    if (node.id === agent.id) continue;
    if (nodeHasActiveWork(node, ctx)) return true;
  }
  return false;
}

/** Indexes the nearest blocking schedule for every Agent using the single-Agent rule's breadth-first tie order. */
export function indexAgentArchiveBlockers(
  agents: NonNullable<ArchiveCheckContext["agents"]>,
  schedules: NonNullable<ArchiveCheckContext["schedules"]>,
): ReadonlyMap<string, AgentArchiveBlocker> {
  const blockers = new Map<string, AgentArchiveBlocker>();
  for (const schedule of schedules) {
    if (!schedule.enabled || schedule.deletedAt !== null || schedule.target.kind !== "agent") continue;
    const agentId = schedule.target.agentId;
    if (!blockers.has(agentId)) {
      blockers.set(agentId, {
        kind: "schedule",
        agentId,
        descendant: false,
        scheduleId: schedule.id,
        scheduleTitle: schedule.title,
      });
    }
  }
  if (!blockers.size) return blockers;

  // Each layer moves schedules up one generation. Among equally close descendants,
  // the first child in the input order wins, matching collectUnarchivedSubtree.
  const position = new Map(agents.map((agent, index) => [agent.id, index]));
  for (const id of blockers.keys()) {
    const index = position.get(id);
    if (index === undefined || agents[index]?.archived) blockers.delete(id);
  }
  let layer = [...blockers.keys()];
  while (layer.length) {
    const parents = new Map<string, number>();
    for (const id of layer) {
      const index = position.get(id);
      if (index === undefined) continue;
      const parent = agents[index]?.parentId;
      if (!parent || !position.has(parent) || blockers.has(parent)) continue;
      if (index < (parents.get(parent) ?? Infinity)) parents.set(parent, index);
    }
    for (const [parent, child] of parents) {
      const childAgent = agents[child];
      const blocker = childAgent && blockers.get(childAgent.id);
      if (blocker) blockers.set(parent, { ...blocker, descendant: true });
    }
    layer = [...parents.keys()];
  }
  for (const agent of agents) {
    if (agent.archived) blockers.delete(agent.id);
  }
  return blockers;
}

/**
 * Returns why an unarchived Agent cannot be archived yet, or null when archiving is allowed.
 * Live execution, open approval/question requests, and queued/held runs are automatically stopped
 * during archiving; only enabled recurring schedules targeting the Agent or its subtree block archiving.
 */
export function getAgentArchiveBlocker(
  agent: Pick<Agent, "id" | "parentId" | "state" | "attention" | "archived">,
  ctx: ArchiveCheckContext = {},
): AgentArchiveBlocker | null {
  if (agent.archived || !ctx.schedules?.length) return null;
  const selfBlocker = scheduleBlockerForNode(agent, false, ctx);
  if (selfBlocker) return selfBlocker;
  const subtree = collectUnarchivedSubtree(agent, ctx.agents);
  for (const node of subtree) {
    if (node.id === agent.id) continue;
    const blocker = scheduleBlockerForNode(node, true, ctx);
    if (blocker) return blocker;
  }
  return null;
}

/** Archiving hides an Agent (and stops active work automatically); only enabled recurring schedules block it. */
export function canArchive(
  agent: Pick<Agent, "state" | "attention"> & Partial<Pick<Agent, "id" | "parentId" | "archived">>,
  ctx?: ArchiveCheckContext,
): boolean {
  if (agent.archived) return false;
  return (
    getAgentArchiveBlocker(
      {
        id: agent.id ?? "",
        parentId: agent.parentId ?? null,
        state: agent.state,
        attention: agent.attention,
        archived: false,
      },
      ctx,
    ) === null
  );
}

/** Returns why an unarchived Workspace cannot be archived yet, or null when archiving is allowed. */
export function getWorkspaceArchiveBlocker(
  workspace: Pick<Workspace, "id" | "role" | "archived">,
  ctx: WorkspaceArchiveCheckContext = {},
): WorkspaceArchiveBlocker | null {
  if (workspace.archived) return null;
  if (workspace.role !== null) return { kind: "system_workspace", role: workspace.role };
  for (const agent of ctx.agents ?? []) {
    if (agent.workspaceId !== workspace.id || agent.archived) continue;
    const openReq = ctx.hasOpenRequest?.(agent.id) ?? (isBlockingAttention(agent.attention) ? agent.attention : null);
    if (openReq) return { kind: openReq, agentId: agent.id };
    if (ctx.isRuntimeActive?.(agent.id) || isActiveAgentState(agent.state)) {
      return { kind: "running", agentId: agent.id };
    }
  }
  for (const run of ctx.runs ?? []) {
    if (run.workspaceId !== workspace.id || !isBlockingWorkRun(run)) continue;
    if (run.status === "queued" || run.status === "held") {
      return { kind: "queued_run", runId: run.id, ...(run.agentId ? { agentId: run.agentId } : {}) };
    }
    return { kind: "running", runId: run.id, ...(run.agentId ? { agentId: run.agentId } : {}) };
  }
  const schedule = (ctx.schedules ?? []).find(
    (entry) => entry.workspaceId === workspace.id && entry.enabled && entry.deletedAt === null,
  );
  if (schedule) return { kind: "schedule", scheduleId: schedule.id, scheduleTitle: schedule.title };
  return null;
}

export function permissionModeAvailable(
  caps: { permissionModes: readonly PermissionMode[] },
  mode: PermissionMode,
): boolean {
  return caps.permissionModes.includes(mode);
}

const PERMISSION_FALLBACK_ORDER: Record<PermissionMode, readonly PermissionMode[]> = {
  "read-only": ["read-only", "ask", "auto", "full"],
  full: ["full", "auto", "ask", "read-only"],
  auto: ["auto", "ask", "read-only", "full"],
  ask: ["ask", "read-only", "auto", "full"],
};

/**
 * Resolves the closest permission mode an executor can express without silently
 * escalating a requested restriction. The Host uses this before launching a
 * native session, and clients use it to show the mode that will actually run.
 */
export function effectivePermissionMode(
  caps: { permissionModes: readonly PermissionMode[] },
  wanted: PermissionMode,
): PermissionMode {
  if (permissionModeAvailable(caps, wanted)) return wanted;
  return PERMISSION_FALLBACK_ORDER[wanted].find((mode) => permissionModeAvailable(caps, mode)) ?? wanted;
}

/** Derive a Workspace display name from its directory. */
export function workspaceNameFromPath(path: string): string {
  let end = path.length;
  while (end > 0 && (path.charCodeAt(end - 1) === 47 || path.charCodeAt(end - 1) === 92)) end--;
  const trimmed = end === path.length ? path : path.slice(0, end);
  const parts = trimmed.split(/[\\/]/);
  return parts.at(-1) || path;
}

/** Normalize a workspace-relative path; rejects escapes outside the Workspace. */
export function normalizeRelativePath(input: string): string | null {
  const segs: string[] = [];
  for (const seg of input.replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") return null;
    segs.push(seg);
  }
  return segs.join("/");
}
