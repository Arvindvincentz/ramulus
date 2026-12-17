// Incremental disk-transcript hydrator for Antigravity (`agy`) native background subagents.
// `agy acp` (1.5.x) launches `invoke_subagent` asynchronously without streaming child steps over ACP;
// this tracker correlates parent `invoke_subagent` calls to real child `conversationId`s via the parent's
// `transcript_full.jsonl` / `transcript.jsonl`, then tails each child transcript incrementally to project
// reasoning, tool calls, plans, nested subagents, final reports, and truthful completion status.
import { realpathSync, statSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, FileDiff, Location, PlanEntry, ToolKind } from "@ramulus/core";
import { arr, type JsonObject, num, obj, parseLine, str } from "./json.ts";
import { NativeTaskList } from "./native-tasks.ts";
import { normalizeWorkspacePath } from "./paths.ts";
import { compactSubagentSummary } from "./subagent-detect.ts";

const SAFE_AGY_CONVERSATION_ID = /^[a-zA-Z0-9_-]{8,128}$/;
const INITIAL_POLL_MS = 400;
const MAX_POLL_MS = 2_000;
const MAX_READ_BYTES_PER_POLL = 2 * 1024 * 1024;
const TURN_END_FLUSH_TIMEOUT_MS = 1_500;
const TURN_END_SETTLE_RETRY_MS = 150;
const MAX_NESTED_DEPTH = 4;

export interface AgyPendingSpawnInput {
  subagentId: string;
  callId: string;
  title: string;
  role: string | null;
  prompt: string | null;
  model: string | null;
}

export interface AgySubagentTrackerCallbacks {
  emit: (event: AgentEvent) => void;
  ensureSubagent: (
    subagentId: string,
    opts: {
      title?: string | null;
      role?: string | null;
      prompt?: string | null;
      model?: string | null;
      parentToolCallId?: string | null;
      parentSubagentId?: string | null;
      background?: boolean;
      asyncToolLaunch?: boolean;
    },
  ) => void;
  finishSubagent: (
    subagentId: string,
    status: "completed" | "failed" | "interrupted",
    output: string | null,
    title?: string | null,
  ) => void;
  isClosing: () => boolean;
}

export interface AgySubagentTrackerOptions {
  appDataPath: string;
  cwd: string;
  callbacks: AgySubagentTrackerCallbacks;
  pollMs?: number;
  maxPollMs?: number;
  turnEndFlushTimeoutMs?: number;
  turnEndRetryMs?: number;
}

interface TranscriptTailState {
  path: string | null;
  isCompact: boolean;
  ino: number | null;
  offset: number;
  highestStepIndex: number;
}

interface PendingSpawnRecord {
  subagentId: string;
  callId: string;
  title: string;
  role: string | null;
  prompt: string | null;
  model: string | null;
  launchCompleted: boolean;
  launchFailed: boolean;
  launchOutput: string | null;
}

interface QueuedToolCall {
  callId: string;
  name: string;
  rawArgs: JsonObject;
  isInvokeSubagent: boolean;
  isParentSendMessage: boolean;
  parentReportText: string | null;
  nestedSubagentId: string | null;
  diffs: FileDiff[] | null;
}

interface TrackedChildState {
  conversationId: string;
  subagentId: string;
  parentConversationId: string;
  parentSubagentId: string | null;
  parentToolCallId: string | null;
  depth: number;
  title: string;
  role: string | null;
  model: string | null;
  active: boolean;
  promptEmitted: boolean;
  tail: TranscriptTailState;
  explicitTranscriptPath: string | null;
  pendingToolQueue: QueuedToolCall[];
  pendingBgTasks: Map<string, { callId: string; name: string }>;
  pendingNestedSubagents: Set<string>;
  deliveredReport: string | null;
  deliveredReportEmitted: boolean;
  parentDeliveredReport: string | null;
  lastAssistantText: string | null;
  stepCount: number;
  turnEpoch: number;
}

interface ParentToolExpectation {
  command: string;
  ambiguous?: boolean;
  name: string;
  role: string | null;
  prompt: string | null;
  typeName: string | null;
  model: string | null;
}

interface ParsedSpawnOutput {
  conversationId: string;
  logAbsoluteUri: string | null;
}

interface ParsedSystemMessage {
  sender: string;
  priority: string | null;
  content: string;
}

function createTailState(): TranscriptTailState {
  return { path: null, isCompact: false, ino: null, offset: 0, highestStepIndex: -1 };
}

function normalizeAgyToolName(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:default_api:|functions\.)/i, "")
    .toLowerCase();
}

/** Unwraps JSON-stringified argument values emitted in compact `transcript.jsonl`. */
function unwrapArg(value: unknown, isCompact: boolean): unknown {
  if (!isCompact || typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith('"') ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      if (trimmed.startsWith('"')) {
        return trimmed.slice(1).replace(/"$/, "");
      }
    }
  }
  return value;
}

function unwrapArgs(raw: unknown, isCompact: boolean): JsonObject {
  const rec = obj(raw);
  if (!isCompact) return rec;
  const out: JsonObject = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = unwrapArg(v, true);
  }
  return out;
}

function firstLine(text: string, maxLen = 80): string {
  const line =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  if (!line) return "";
  return line.length > maxLen ? `${line.slice(0, maxLen - 1).trimEnd()}…` : line;
}

/** Strips AGY's `Created At:` / `Completed At:` / `Duration:` header lines from `GENERIC` step outputs. */
export function stripAgyStepHeader(raw: string): string {
  let rest = raw.replace(/\r\n/g, "\n");
  while (true) {
    const m = /^(?:Created At|Completed At|Duration):[^\n]*\n?/.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length);
  }
  return rest.trim();
}

/** Parses AGY's `<SYSTEM_MESSAGE> [Message] ... sender=... content=...` envelope. */
export function parseAgySystemMessage(raw: string): ParsedSystemMessage | null {
  if (!raw) return null;
  const match = /\[Message\]\s+(?:timestamp=\S+\s+)?sender=([^\s]+)(?:\s+priority=([^\s]+))?\s+content=([\s\S]*)$/.exec(
    raw,
  );
  if (!match?.[1]) return null;
  const sender = match[1].trim();
  const priority = match[2]?.trim() || null;
  const content = (match[3] ?? "").replace(/\s*<\/SYSTEM_MESSAGE>\s*$/i, "").trim();
  return { sender, priority, content };
}

/** Extracts `{ conversationId, logAbsoluteUri }` from AGY's `invoke_subagent` result text. */
export function parseAgySpawnOutput(raw: string): ParsedSpawnOutput | null {
  if (!raw) return null;
  const blockMatch = /Created the following subagent:\s*(\{[\s\S]*?\})/i.exec(raw);
  if (blockMatch?.[1]) {
    try {
      const parsed = obj(JSON.parse(blockMatch[1]));
      const conversationId = str(parsed.conversationId).trim();
      if (SAFE_AGY_CONVERSATION_ID.test(conversationId)) {
        return {
          conversationId,
          logAbsoluteUri: str(parsed.logAbsoluteUri).trim() || null,
        };
      }
    } catch {
      // Fall through to regex extraction for truncated compact lines.
    }
  }
  const idMatch = /"conversationId"\s*:\s*"([a-zA-Z0-9_-]{8,128})"/.exec(raw);
  if (!idMatch?.[1] || !SAFE_AGY_CONVERSATION_ID.test(idMatch[1])) return null;
  const uriMatch = /"logAbsoluteUri"\s*:\s*"([^"]+)"/.exec(raw);
  return {
    conversationId: idMatch[1],
    logAbsoluteUri: uriMatch?.[1]?.trim() || null,
  };
}

function parseExitCode(text: string): number | null {
  const m = /(?:^|\n)Command exited with code (-?\d+)\.?/i.exec(text);
  if (!m?.[1]) return null;
  const code = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(code) ? code : null;
}

function backgroundCommandId(rec: JsonObject, sessionId: string | null, output: string): string | null {
  if (!sessionId || rec.source !== "MODEL" || rec.status !== "RUNNING" || !Number.isSafeInteger(rec.step_index)) {
    return null;
  }
  // The notice occupies the first line. AGY can append a description and a log URL.
  const id = `${sessionId}/task-${rec.step_index}`;
  return output.split("\n", 1)[0] === `Tool is running as a background task with task id: ${id}` ? id : null;
}

function parseBackgroundTaskCompletion(content: string): { output: string; exitCode: number | null; failed: boolean } {
  const resultMatch = /finished with result:\s*([\s\S]*)$/i.exec(content);
  const body = (resultMatch?.[1] ?? content).trim();
  const exitCode = parseExitCode(body);
  const failed = (exitCode !== null && exitCode !== 0) || /\bfailed\b/i.test(content.split("\n")[0] ?? "");
  return { output: body, exitCode, failed };
}

function isTrivialDeliveryAck(text: string, report: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (trimmed.length > 320) return false;
  if (
    /\b(?:sent|delivered|dispatched|forwarded|reported|submitted)\b/i.test(trimmed) &&
    /\b(?:parent|report|summary|findings|audit|analysis|results?)\b/i.test(trimmed)
  ) {
    return true;
  }
  // Language-agnostic check: short single-paragraph confirmation trailing a larger `send_message` report.
  const cleanReport = report.trim();
  return (
    cleanReport.length > 0 && trimmed.length <= 160 && !trimmed.includes("\n\n") && cleanReport.length >= trimmed.length
  );
}

function mapUpdateSteps(rawArgs: JsonObject): PlanEntry[] | null {
  const rawSteps = arr(rawArgs.steps);
  if (rawSteps.length === 0) return null;
  const entries: PlanEntry[] = [];
  for (const rawStep of rawSteps) {
    const s = obj(rawStep);
    const title = str(s.title).trim();
    if (!title) continue;
    const rawStatus = str(s.status).trim().toLowerCase();
    const status: PlanEntry["status"] =
      rawStatus === "done" || rawStatus === "completed" || rawStatus === "skipped"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "running"
          ? "in_progress"
          : "pending";
    entries.push({ text: title, status });
  }
  return entries.length > 0 ? entries : null;
}

function describeAgyToolCall(
  rawName: string,
  args: JsonObject,
  cwd: string,
): {
  toolKind: ToolKind;
  title: string;
  input: unknown;
  locations: Location[];
  diffs: FileDiff[] | null;
} {
  const name = normalizeAgyToolName(rawName);
  const pathArg =
    str(args.Path) ||
    str(args.path) ||
    str(args.TargetFile) ||
    str(args.AbsolutePath) ||
    str(args.DirectoryPath) ||
    str(args.SearchPath);
  const normPath = pathArg ? normalizeWorkspacePath(pathArg, cwd) : null;
  const startLine = num(args.StartLine) ?? num(args.startLine);
  const locations: Location[] = normPath?.path
    ? [
        {
          path: normPath.path,
          line: startLine === null ? null : Math.trunc(startLine),
          ...(normPath.external ? { external: true } : {}),
        },
      ]
    : [];

  switch (name) {
    case "read_file":
    case "view_file":
    case "view_file_outline":
    case "view_code_item":
    case "list_dir":
      return {
        toolKind: "read",
        title: normPath?.path ? `File ${normPath.path}` : `Run ${rawName}`,
        input: args,
        locations,
        diffs: null,
      };
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content": {
      const diffs: FileDiff[] = [];
      if (normPath?.path) {
        const edits = arr(args.Edits);
        if (edits.length > 0) {
          for (const rawEdit of edits) {
            const e = obj(rawEdit);
            const target = typeof e.Target === "string" ? e.Target : null;
            const replacement = typeof e.Replacement === "string" ? e.Replacement : "";
            if (target !== null || replacement) {
              diffs.push({
                path: normPath.path,
                ...(normPath.external ? { external: true } : {}),
                changeKind: "edit",
                oldText: target,
                newText: replacement,
              });
            }
          }
        } else if (typeof args.Target === "string" || typeof args.Replacement === "string") {
          diffs.push({
            path: normPath.path,
            ...(normPath.external ? { external: true } : {}),
            changeKind: "edit",
            oldText: typeof args.Target === "string" ? args.Target : null,
            newText: typeof args.Replacement === "string" ? args.Replacement : "",
          });
        } else if (typeof args.TargetContent === "string" || typeof args.ReplacementContent === "string") {
          diffs.push({
            path: normPath.path,
            ...(normPath.external ? { external: true } : {}),
            changeKind: "edit",
            oldText: typeof args.TargetContent === "string" ? args.TargetContent : null,
            newText: typeof args.ReplacementContent === "string" ? args.ReplacementContent : "",
          });
        }
      }
      return {
        toolKind: "edit",
        title: normPath?.path ? `Edit ${normPath.path}` : `Run ${rawName}`,
        input: args,
        locations,
        diffs: diffs.length > 0 ? diffs : null,
      };
    }
    case "write_file":
    case "write_to_file": {
      const content =
        typeof args.Content === "string"
          ? args.Content
          : typeof args.CodeContent === "string"
            ? args.CodeContent
            : null;
      const diffs: FileDiff[] | null =
        normPath?.path && content !== null
          ? [
              {
                path: normPath.path,
                ...(normPath.external ? { external: true } : {}),
                changeKind: args.Overwrite === true ? "edit" : "create",
                oldText: null,
                newText: content,
              },
            ]
          : null;
      return {
        toolKind: "write",
        title: normPath?.path ? `Write ${normPath.path}` : `Run ${rawName}`,
        input: args,
        locations,
        diffs,
      };
    }
    case "run_command":
    case "command_status":
    case "send_command_input": {
      const cmd = str(args.CommandLine) || str(args.command);
      const summary = str(args.toolSummary).trim();
      const title = summary || (cmd ? firstLine(cmd, 80) : `Run ${rawName}`);
      return {
        toolKind: "execute",
        title,
        input: cmd ? { command: cmd, ...(summary ? { summary } : {}) } : args,
        locations: [],
        diffs: null,
      };
    }
    case "grep_search":
    case "find_by_name":
    case "search_web": {
      const query = str(args.Query) || str(args.query) || str(args.Pattern);
      return {
        toolKind: "search",
        title: query ? `Search ${firstLine(query, 70)}` : `Run ${rawName}`,
        input: args,
        locations,
        diffs: null,
      };
    }
    case "read_url_content":
    case "fetch_url": {
      const url = str(args.Url) || str(args.url);
      return {
        toolKind: "fetch",
        title: url ? `Fetch ${firstLine(url, 70)}` : `Run ${rawName}`,
        input: args,
        locations: [],
        diffs: null,
      };
    }
    case "call_mcp_tool":
    case "list_resources":
    case "read_resource": {
      const srv = str(args.ServerName);
      const tool = str(args.ToolName);
      return {
        toolKind: "mcp",
        title: srv && tool ? `MCP ${srv}/${tool}` : srv ? `MCP ${srv}` : `Run ${rawName}`,
        input: args,
        locations: [],
        diffs: null,
      };
    }
    case "invoke_subagent": {
      const role = str(args.Role).trim() || str(args.TypeName).trim();
      return {
        toolKind: "agent",
        title: role ? `Subagent · ${role}` : "Run invoke_subagent",
        input: args,
        locations: [],
        diffs: null,
      };
    }
    default:
      return {
        toolKind: "other",
        title: rawName ? `Run ${rawName}` : "Tool",
        input: args,
        locations,
        diffs: null,
      };
  }
}

function pathWithin(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.includes("\0"));
}

export class AgySubagentTracker {
  readonly #appDataPath: string;
  readonly #cwd: string;
  readonly #cb: AgySubagentTrackerCallbacks;
  readonly #basePollMs: number;
  readonly #maxPollMs: number;
  readonly #turnEndFlushTimeoutMs: number;
  readonly #turnEndRetryMs: number;

  #parentSessionId: string | null = null;
  #parentTail: TranscriptTailState = createTailState();
  #parentToolQueue: ParentToolExpectation[] = [];
  readonly #commands = new Map<string, string>();
  readonly #tasks = new NativeTaskList(
    () => this.#parentSessionId ?? undefined,
    (event) => this.#cb.emit(event),
  );
  #seedPromise: Promise<void> = Promise.resolve();

  /** Unbound ACP `invoke_subagent` calls waiting to be correlated with a real child `conversationId`. */
  #pendingSpawns = new Map<string, PendingSpawnRecord>();
  /** All bound children keyed by real AGY `conversationId`. */
  #childrenByConvId = new Map<string, TrackedChildState>();
  /** Lookup from emitted Ramulus `subagentId` → `conversationId`. */
  #convIdBySubagentId = new Map<string, string>();
  /** Historical child `conversationId`s already present before `resume()`. */
  #preexistingChildren = new Map<
    string,
    { title: string; role: string | null; model: string | null; logAbsoluteUri: string | null }
  >();

  #pollTimer: ReturnType<typeof setTimeout> | null = null;
  #pollDelay: number;
  #inFlight: Promise<boolean> | null = null;
  #dirty = false;
  #disposed = false;

  constructor(options: AgySubagentTrackerOptions) {
    this.#appDataPath = resolve(options.appDataPath);
    let resolvedCwd = options.cwd;
    try {
      if (resolvedCwd) resolvedCwd = realpathSync(resolvedCwd);
    } catch {
      // Keep original cwd when directory does not exist (e.g. pure unit tests with virtual paths).
    }
    this.#cwd = resolvedCwd;
    this.#cb = options.callbacks;
    this.#basePollMs = options.pollMs ?? INITIAL_POLL_MS;
    this.#maxPollMs = options.maxPollMs ?? MAX_POLL_MS;
    this.#turnEndFlushTimeoutMs = options.turnEndFlushTimeoutMs ?? TURN_END_FLUSH_TIMEOUT_MS;
    this.#turnEndRetryMs = options.turnEndRetryMs ?? TURN_END_SETTLE_RETRY_MS;
    this.#pollDelay = this.#basePollMs;
  }

  /** Attaches the tracker to a concrete AGY root sessionId (seeding existing lines on resume). */
  attachParent(sessionId: string, opts: { seedExisting: boolean }): Promise<void> {
    if (this.#disposed || !SAFE_AGY_CONVERSATION_ID.test(sessionId)) return Promise.resolve();
    if (this.#parentSessionId === sessionId) return this.#seedPromise;
    this.#commands.clear();
    this.#tasks.clear();
    this.#parentSessionId = sessionId;
    this.#parentTail = createTailState();
    this.#parentToolQueue = [];
    this.#preexistingChildren.clear();
    if (opts.seedExisting) {
      // Snapshot the current byte ceiling synchronously so lines written after attachParent()
      // are never swallowed into the pre-resume seed pass.
      const seedCaps = new Map<string, number>();
      for (const candidate of this.#transcriptCandidates(sessionId)) {
        try {
          const st = statSync(candidate.path);
          if (st.isFile() && st.size > 0) seedCaps.set(candidate.path, st.size);
        } catch {
          // Not present yet.
        }
      }
      this.#seedPromise = seedCaps.size > 0 ? this.#seedParentTranscript(seedCaps).catch(() => {}) : Promise.resolve();
    } else {
      this.#seedPromise = Promise.resolve();
    }
    return this.#seedPromise;
  }

  // Command identity only links the display to its ACP call. The transcript
  // must independently confirm a RUNNING step and a session-scoped task ID.
  observeRootCommand(callId: string, command: string) {
    if (!this.#parentSessionId || !callId || !command || this.#commands.has(callId)) return;
    this.#commands.set(callId, command);
    this.nudge();
  }

  /** Registers or enriches an ACP `invoke_subagent` launch so it can be correlated to its child transcript. */
  registerSpawn(input: AgyPendingSpawnInput): void {
    if (this.#disposed) return;
    const boundConvId = this.#convIdBySubagentId.get(input.subagentId);
    if (boundConvId) {
      const bound = this.#childrenByConvId.get(boundConvId);
      if (bound) {
        if (input.title && bound.title === "Run invoke_subagent") bound.title = input.title;
        if (input.role && !bound.role) bound.role = input.role;
        if (input.model && !bound.model) bound.model = input.model;
        if (input.prompt?.trim()) bound.promptEmitted = true;
      }
      return;
    }
    const existing = this.#pendingSpawns.get(input.callId);
    if (existing) {
      if (input.title && (existing.title === "Run invoke_subagent" || existing.title === "Subagent")) {
        existing.title = input.title;
      }
      if (input.role && !existing.role) existing.role = input.role;
      if (input.prompt && !existing.prompt) existing.prompt = input.prompt;
      if (input.model && !existing.model) existing.model = input.model;
      this.nudge();
      return;
    }
    this.#pendingSpawns.set(input.callId, {
      ...input,
      launchCompleted: false,
      launchFailed: false,
      launchOutput: null,
    });
    this.#pollDelay = this.#basePollMs;
    this.nudge();
  }

  /** Called when ACP reports `invoke_subagent` finished spawning the background child. */
  onLaunchToolCompleted(callId: string, output: string | null): void {
    if (this.#disposed) return;
    const pending = this.#pendingSpawns.get(callId);
    if (pending) {
      pending.launchCompleted = true;
      if (output) pending.launchOutput = output;
      const parsed = output ? parseAgySpawnOutput(output) : null;
      if (parsed) {
        this.#bindPendingSpawn(pending, parsed.conversationId, parsed.logAbsoluteUri);
      }
    }
    this.#pollDelay = this.#basePollMs;
    this.nudge();
  }

  /** Called when ACP reports `invoke_subagent` failed to launch. */
  onLaunchToolFailed(callId: string): void {
    const pending = this.#pendingSpawns.get(callId);
    if (pending) {
      pending.launchFailed = true;
      this.#pendingSpawns.delete(callId);
    }
  }

  /** Called when the parent invokes `send_message` targeting a child conversationId. */
  onParentMessageToChild(recipientId: string, message: string | null): void {
    if (this.#disposed || !SAFE_AGY_CONVERSATION_ID.test(recipientId)) return;
    const child = this.#childrenByConvId.get(recipientId);
    if (child) {
      this.#pollDelay = this.#basePollMs;
      this.nudge();
      return;
    }
    const preexisting = this.#preexistingChildren.get(recipientId);
    if (preexisting) {
      this.#preexistingChildren.delete(recipientId);
      const revived: TrackedChildState = {
        conversationId: recipientId,
        subagentId: recipientId,
        parentConversationId: this.#parentSessionId ?? "",
        parentSubagentId: null,
        parentToolCallId: null,
        depth: 1,
        title: preexisting.title,
        role: preexisting.role,
        model: preexisting.model,
        active: true,
        promptEmitted: Boolean(message?.trim()),
        tail: createTailState(),
        explicitTranscriptPath: preexisting.logAbsoluteUri,
        pendingToolQueue: [],
        pendingBgTasks: new Map(),
        pendingNestedSubagents: new Set(),
        deliveredReport: null,
        deliveredReportEmitted: false,
        parentDeliveredReport: null,
        lastAssistantText: null,
        stepCount: 0,
        turnEpoch: 1,
      };
      this.#childrenByConvId.set(recipientId, revived);
      this.#convIdBySubagentId.set(revived.subagentId, recipientId);
      this.#cb.ensureSubagent(revived.subagentId, {
        title: revived.title,
        role: revived.role,
        prompt: message?.trim() || null,
        model: revived.model,
        parentToolCallId: null,
        parentSubagentId: null,
        background: true,
        asyncToolLaunch: true,
      });
      this.#pollDelay = this.#basePollMs;
      this.nudge();
    }
  }

  /** Triggers an immediate poll (coalesced with any in-flight poll). */
  nudge(): void {
    if (this.#disposed || this.#cb.isClosing()) return;
    this.#pollDelay = this.#basePollMs;
    this.#clearTimer();
    if (this.#inFlight) {
      this.#dirty = true;
      return;
    }
    void this.#runPollLoop();
  }

  /** True if `subagentId` has been bound to a concrete AGY child conversationId on disk. */
  isBound(subagentId: string): boolean {
    return this.#convIdBySubagentId.has(subagentId);
  }

  /** True if any tracked child is still active or any launch is still waiting for binding. */
  hasActiveWork(): boolean {
    if (this.#pendingSpawns.size > 0 || this.#commands.size || this.#tasks.active) return true;
    for (const child of this.#childrenByConvId.values()) {
      if (child.active) return true;
    }
    return false;
  }

  /**
   * Drains pending parent & child transcript updates before the parent turn settles.
   * Bounded by `turnEndFlushTimeoutMs` so a slow filesystem can never stall turn completion.
   */
  async flushBeforeTurnEnd(opts: { stopReason: "completed" | "failed" | "interrupted" }): Promise<void> {
    if (this.#disposed || this.#cb.isClosing()) return;
    if (!this.hasActiveWork() && !this.#inFlight) return;
    const deadline = Date.now() + this.#turnEndFlushTimeoutMs;
    const runDrain = async () => {
      // Serialize with background polling so two reads cannot advance the same tail twice.
      await this.#runPollLoop();
      // Allow a brief settle window for late root command, spawn and report records.
      if (
        !this.#disposed &&
        !this.#cb.isClosing() &&
        Date.now() + this.#turnEndRetryMs < deadline &&
        (this.#commands.size > 0 || this.#pendingSpawns.size > 0 || this.#hasChildAwaitingFinalFlush())
      ) {
        await new Promise<void>((r) => {
          const timer = setTimeout(r, this.#turnEndRetryMs);
          timer.unref?.();
        });
        if (!this.#disposed && !this.#cb.isClosing()) {
          await this.#runPollLoop();
        }
      }
      if (this.#disposed || this.#cb.isClosing()) return;
      if (opts.stopReason === "completed") {
        // If the parent turn completed and a bound child already delivered its report to the parent
        // without flushing a trailing ack step, complete it cleanly with that report.
        for (const child of this.#childrenByConvId.values()) {
          if (
            child.active &&
            (child.deliveredReport || child.parentDeliveredReport) &&
            child.pendingBgTasks.size === 0
          ) {
            this.#completeChild(child, "completed", child.deliveredReport ?? child.parentDeliveredReport);
          }
        }
        // Any pending spawn that never bound to a disk transcript (e.g. non-disk fixture) is finalized by caller.
        this.#pendingSpawns.clear();
      } else {
        // Parent cancelled or failed: finalize all remaining active children truthfully.
        this.#pendingSpawns.clear();
        for (const child of this.#childrenByConvId.values()) {
          if (child.active) {
            this.#completeChild(child, opts.stopReason, child.deliveredReport ?? child.lastAssistantText);
          }
        }
      }
    };
    await Promise.race([
      runDrain().catch(() => {}),
      new Promise<void>((r) => {
        const timer = setTimeout(r, this.#turnEndFlushTimeoutMs);
        timer.unref?.();
      }),
    ]);
    this.#commands.clear();
    if (!this.#disposed && !this.#cb.isClosing() && this.hasActiveWork()) {
      this.#scheduleNextPoll();
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#clearTimer();
    this.#pendingSpawns.clear();
  }

  #hasChildAwaitingFinalFlush(): boolean {
    for (const child of this.#childrenByConvId.values()) {
      if (child.active && (child.deliveredReport || child.parentDeliveredReport)) return true;
    }
    return false;
  }

  #clearTimer(): void {
    if (this.#pollTimer) {
      clearTimeout(this.#pollTimer);
      this.#pollTimer = null;
    }
  }

  #scheduleNextPoll(): void {
    if (this.#disposed || this.#cb.isClosing() || this.#pollTimer || this.#inFlight) return;
    if (!this.hasActiveWork()) return;
    this.#pollTimer = setTimeout(() => {
      this.#pollTimer = null;
      void this.#runPollLoop();
    }, this.#pollDelay);
    this.#pollTimer.unref?.();
  }

  async #runPollLoop(): Promise<void> {
    if (this.#disposed || this.#cb.isClosing()) return;
    if (this.#inFlight) {
      this.#dirty = true;
      await this.#inFlight;
      return;
    }
    const task = (async (): Promise<boolean> => {
      await this.#seedPromise;
      let anyProgress = false;
      do {
        this.#dirty = false;
        if (this.#disposed || this.#cb.isClosing()) return anyProgress;
        const changed = await this.#pollOnce();
        if (changed) anyProgress = true;
      } while (this.#dirty && !this.#disposed && !this.#cb.isClosing());
      return anyProgress;
    })();
    this.#inFlight = task;
    let progressed = false;
    try {
      progressed = await task;
    } catch {
      // Never disturb active ACP session on transient filesystem errors.
    } finally {
      if (this.#inFlight === task) this.#inFlight = null;
    }
    if (this.#disposed || this.#cb.isClosing()) return;
    this.#pollDelay = progressed ? this.#basePollMs : Math.min(this.#maxPollMs, Math.round(this.#pollDelay * 1.7));
    if (this.hasActiveWork()) {
      this.#scheduleNextPoll();
    }
  }

  #transcriptCandidates(
    conversationId: string,
    explicitUri?: string | null,
  ): Array<{ path: string; isCompact: boolean }> {
    const logsDir = join(this.#appDataPath, "brain", conversationId, ".system_generated", "logs");
    const candidates: Array<{ path: string; isCompact: boolean }> = [
      { path: join(logsDir, "transcript_full.jsonl"), isCompact: false },
      { path: join(logsDir, "transcript.jsonl"), isCompact: true },
    ];
    if (explicitUri && explicitUri.startsWith("file://")) {
      try {
        const fsPath = fileURLToPath(explicitUri);
        if (pathWithin(this.#appDataPath, fsPath)) {
          const isCompact = fsPath.endsWith("transcript.jsonl") && !fsPath.endsWith("transcript_full.jsonl");
          if (isCompact) {
            const fullSibling = fsPath.replace(/transcript\.jsonl$/, "transcript_full.jsonl");
            if (!candidates.some((c) => c.path === fullSibling)) {
              candidates.unshift({ path: fullSibling, isCompact: false });
            }
          }
          if (!candidates.some((c) => c.path === fsPath)) {
            candidates.push({ path: fsPath, isCompact });
          }
        }
      } catch {
        // Ignore malformed file URIs.
      }
    }
    return candidates;
  }

  async #readNewRecords(
    tail: TranscriptTailState,
    conversationId: string,
    explicitUri?: string | null,
    maxByteCeiling?: ReadonlyMap<string, number>,
  ): Promise<JsonObject[]> {
    let targetPath = tail.path;
    let targetCompact = tail.isCompact;
    let fileStat: Awaited<ReturnType<typeof stat>> | null = null;

    if (targetPath) {
      try {
        const st = await stat(targetPath);
        if (st.isFile()) fileStat = st;
      } catch {
        targetPath = null;
      }
    }
    if (!fileStat) {
      for (const candidate of this.#transcriptCandidates(conversationId, explicitUri)) {
        try {
          const st = await stat(candidate.path);
          if (st.isFile() && st.size > 0) {
            targetPath = candidate.path;
            targetCompact = candidate.isCompact;
            fileStat = st;
            break;
          }
        } catch {
          // Try next candidate.
        }
      }
    }
    if (!fileStat || !targetPath || fileStat.size === 0) return [];

    const effectiveSize = maxByteCeiling ? Math.min(fileStat.size, maxByteCeiling.get(targetPath) ?? 0) : fileStat.size;
    if (effectiveSize === 0) return [];

    if (tail.path !== targetPath || (tail.ino !== null && fileStat.ino !== tail.ino) || effectiveSize < tail.offset) {
      tail.path = targetPath;
      tail.isCompact = targetCompact;
      tail.ino = fileStat.ino;
      tail.offset = 0;
    } else if (tail.ino === null) {
      tail.ino = fileStat.ino;
    }

    if (effectiveSize <= tail.offset) return [];

    const bytesToRead = Math.min(effectiveSize - tail.offset, MAX_READ_BYTES_PER_POLL);
    if (bytesToRead <= 0) return [];

    let rawChunk: Buffer;
    const fh = await open(targetPath, "r");
    try {
      const buf = Buffer.allocUnsafe(bytesToRead);
      const { bytesRead } = await fh.read(buf, 0, bytesToRead, tail.offset);
      if (bytesRead <= 0) return [];
      rawChunk = buf.subarray(0, bytesRead);
    } finally {
      await fh.close().catch(() => {});
    }

    const lastNewline = rawChunk.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      // If we hit EOF without a trailing newline, only consume if it parses as complete JSON.
      if (tail.offset + rawChunk.length < effectiveSize) return [];
      const single = parseLine(rawChunk.toString("utf8"));
      if (!single) return [];
      tail.offset += rawChunk.length;
      const stepIdx = num(single.step_index);
      if (stepIdx !== null) {
        if (stepIdx <= tail.highestStepIndex) return [];
        tail.highestStepIndex = stepIdx;
      }
      return [single];
    }

    const completeSlice = rawChunk.subarray(0, lastNewline + 1);
    tail.offset += completeSlice.length;

    const text = completeSlice.toString("utf8");
    const records: JsonObject[] = [];
    for (const line of text.split("\n")) {
      const rec = parseLine(line);
      if (!rec) continue;
      const stepIdx = num(rec.step_index);
      if (stepIdx !== null) {
        if (stepIdx <= tail.highestStepIndex) continue;
        tail.highestStepIndex = stepIdx;
      }
      records.push(rec);
    }
    return records;
  }

  async #seedParentTranscript(seedCaps: ReadonlyMap<string, number>): Promise<void> {
    if (!this.#parentSessionId || this.#disposed) return;
    while (!this.#disposed) {
      const records = await this.#readNewRecords(this.#parentTail, this.#parentSessionId, null, seedCaps);
      if (records.length === 0) break;
      for (const rec of records) {
        this.#processParentRecord(rec, true);
      }
    }
  }

  async #pollOnce(): Promise<boolean> {
    if (this.#disposed || this.#cb.isClosing() || !this.#parentSessionId) return false;
    let progressed = false;

    // 1. Poll parent transcript to bind new spawns and observe subagent messages/notices.
    while (!this.#disposed && !this.#cb.isClosing()) {
      const parentRecords = await this.#readNewRecords(this.#parentTail, this.#parentSessionId);
      if (parentRecords.length === 0) break;
      progressed = true;
      for (const rec of parentRecords) {
        this.#processParentRecord(rec, false);
      }
    }

    // 2. Poll every tracked child transcript (including nested subagents).
    // Snapshot keys because polling a child can spawn a nested level-2 child.
    const childQueue = [...this.#childrenByConvId.values()];
    for (let i = 0; i < childQueue.length; i++) {
      if (this.#disposed || this.#cb.isClosing()) break;
      const child = childQueue[i];
      if (!child) continue;
      const beforeCount = this.#childrenByConvId.size;
      const childProgressed = await this.#pollChild(child);
      if (childProgressed) progressed = true;
      if (this.#childrenByConvId.size > beforeCount) {
        for (const candidate of this.#childrenByConvId.values()) {
          if (!childQueue.includes(candidate)) childQueue.push(candidate);
        }
      }
    }

    return progressed;
  }

  #processParentRecord(rec: JsonObject, seeding: boolean): void {
    const type = str(rec.type).toUpperCase();
    const isCompact = this.#parentTail.isCompact;

    if (type === "PLANNER_RESPONSE") {
      this.#parentToolQueue = [];
      const commands = new Map<string, ParentToolExpectation>();
      for (const rawTc of arr(rec.tool_calls)) {
        const tc = obj(rawTc);
        const name = normalizeAgyToolName(str(tc.name));
        const args = unwrapArgs(tc.args, isCompact);
        const expected: ParentToolExpectation = {
          name,
          command: rec.source === "MODEL" ? str(args.CommandLine) : "",
          role: str(args.Role).trim() || null,
          prompt: str(args.Prompt).trim() || null,
          typeName: str(args.TypeName).trim() || null,
          model: str(args.Model).trim() || null,
        };
        if (name === "run_command" && expected.command) {
          const previous = commands.get(expected.command);
          if (previous) {
            previous.ambiguous = true;
            expected.ambiguous = true;
          }
          commands.set(expected.command, expected);
        }
        this.#parentToolQueue.push(expected);
      }
      return;
    }

    if (type === "GENERIC") {
      const expected = this.#parentToolQueue.shift() ?? null;
      const content = str(rec.content);
      if (!seeding && expected?.name === "run_command" && expected.command && rec.source === "MODEL") {
        // Parallel identical commands have no reliable one-to-one ACP mapping.
        const matches = [...this.#commands].filter(([, cmd]) => cmd === expected.command);
        for (const [key] of matches) this.#commands.delete(key);
        const callId = !expected.ambiguous && matches.length === 1 ? (matches[0]?.[0] ?? null) : null;
        const id = backgroundCommandId(rec, this.#parentSessionId, stripAgyStepHeader(content));
        if (id) this.#tasks.start(id, callId);
      }
      const spawn = parseAgySpawnOutput(content);
      if (spawn) {
        if (seeding) {
          this.#preexistingChildren.set(spawn.conversationId, {
            title:
              expected?.role ||
              (expected?.prompt ? firstLine(expected.prompt, 80) : "") ||
              expected?.typeName ||
              `Subagent ${spawn.conversationId.slice(0, 8)}`,
            role: expected?.role ?? expected?.typeName ?? null,
            model: expected?.model ?? null,
            logAbsoluteUri: spawn.logAbsoluteUri,
          });
          return;
        }
        this.#handleDiscoveredParentSpawn(spawn, expected);
      }
      return;
    }

    if (type === "SYSTEM_MESSAGE" && !seeding) {
      const parsed = parseAgySystemMessage(str(rec.content));
      if (!parsed) return;
      if (
        rec.source === "SYSTEM" &&
        parsed.sender.startsWith(`${this.#parentSessionId}/task-`) &&
        parsed.content.startsWith(`Task id "${parsed.sender}" finished with result:`)
      ) {
        this.#tasks.finish(parsed.sender);
        return;
      }
      if (
        parsed.sender === "system" &&
        /all your subagents and background tasks have been stopped/i.test(parsed.content)
      ) {
        if (rec.source === "SYSTEM") this.#tasks.clear();
        for (const child of this.#childrenByConvId.values()) {
          if (child.active) {
            this.#completeChild(child, "interrupted", child.deliveredReport ?? child.lastAssistantText);
          }
        }
        return;
      }
      const child = this.#childrenByConvId.get(parsed.sender);
      if (child && parsed.content) {
        child.parentDeliveredReport = parsed.content;
      }
    }
  }

  #handleDiscoveredParentSpawn(spawn: ParsedSpawnOutput, expected: ParentToolExpectation | null): void {
    if (this.#childrenByConvId.has(spawn.conversationId)) return;

    const match = this.#matchPendingSpawn(expected);
    if (match) {
      this.#bindPendingSpawn(match, spawn.conversationId, spawn.logAbsoluteUri);
      return;
    }

    // Fallback when a subagent appears in the parent transcript without a matching ACP tool_call
    // (e.g. batch spawn or post-resume revival).
    const title =
      expected?.role ||
      (expected?.prompt ? firstLine(expected.prompt, 80) : "") ||
      expected?.typeName ||
      `Subagent ${spawn.conversationId.slice(0, 8)}`;
    const child: TrackedChildState = {
      conversationId: spawn.conversationId,
      subagentId: spawn.conversationId,
      parentConversationId: this.#parentSessionId ?? "",
      parentSubagentId: null,
      parentToolCallId: null,
      depth: 1,
      title,
      role: expected?.role ?? expected?.typeName ?? null,
      model: expected?.model ?? null,
      active: true,
      promptEmitted: Boolean(expected?.prompt),
      tail: createTailState(),
      explicitTranscriptPath: spawn.logAbsoluteUri,
      pendingToolQueue: [],
      pendingBgTasks: new Map(),
      pendingNestedSubagents: new Set(),
      deliveredReport: null,
      deliveredReportEmitted: false,
      parentDeliveredReport: null,
      lastAssistantText: null,
      stepCount: 0,
      turnEpoch: 1,
    };
    this.#childrenByConvId.set(spawn.conversationId, child);
    this.#convIdBySubagentId.set(child.subagentId, spawn.conversationId);
    this.#cb.ensureSubagent(child.subagentId, {
      title: child.title,
      role: child.role,
      prompt: expected?.prompt ?? null,
      model: child.model,
      parentToolCallId: null,
      parentSubagentId: null,
      background: true,
      asyncToolLaunch: true,
    });
  }

  #matchPendingSpawn(expected: ParentToolExpectation | null): PendingSpawnRecord | null {
    const candidates = [...this.#pendingSpawns.values()].filter((p) => !p.launchFailed);
    if (candidates.length === 0) return null;
    if (expected) {
      if (expected.role && expected.prompt) {
        const exactBoth = candidates.find(
          (p) => p.role?.trim() === expected.role && p.prompt?.trim() === expected.prompt,
        );
        if (exactBoth) return exactBoth;
      }
      if (expected.prompt) {
        const exactPrompt = candidates.find((p) => p.prompt?.trim() === expected.prompt);
        if (exactPrompt) return exactPrompt;
      }
      if (expected.role) {
        const exactRole = candidates.find((p) => p.role?.trim() === expected.role || p.title.trim() === expected.role);
        if (exactRole) return exactRole;
      }
    }
    return candidates[0] ?? null;
  }

  #bindPendingSpawn(pending: PendingSpawnRecord, conversationId: string, logAbsoluteUri: string | null): void {
    this.#pendingSpawns.delete(pending.callId);
    if (this.#childrenByConvId.has(conversationId)) return;
    const child: TrackedChildState = {
      conversationId,
      subagentId: pending.subagentId,
      parentConversationId: this.#parentSessionId ?? "",
      parentSubagentId: null,
      parentToolCallId: pending.callId,
      depth: 1,
      title: pending.title,
      role: pending.role,
      model: pending.model,
      active: true,
      promptEmitted: Boolean(pending.prompt?.trim()),
      tail: createTailState(),
      explicitTranscriptPath: logAbsoluteUri,
      pendingToolQueue: [],
      pendingBgTasks: new Map(),
      pendingNestedSubagents: new Set(),
      deliveredReport: null,
      deliveredReportEmitted: false,
      parentDeliveredReport: null,
      lastAssistantText: null,
      stepCount: 0,
      turnEpoch: 1,
    };
    this.#childrenByConvId.set(conversationId, child);
    this.#convIdBySubagentId.set(child.subagentId, conversationId);
  }

  async #pollChild(child: TrackedChildState): Promise<boolean> {
    let progressed = false;
    while (!this.#disposed && !this.#cb.isClosing()) {
      const records = await this.#readNewRecords(child.tail, child.conversationId, child.explicitTranscriptPath);
      if (records.length === 0) break;
      progressed = true;
      for (const rec of records) {
        this.#processChildRecord(child, rec);
      }
    }
    return progressed;
  }

  #processChildRecord(child: TrackedChildState, rec: JsonObject): void {
    const type = str(rec.type).toUpperCase();
    const status = str(rec.status).toUpperCase();
    const stepIdx = num(rec.step_index) ?? child.stepCount;
    child.stepCount++;
    const isCompact = child.tail.isCompact;
    const subProp = { subagentId: child.subagentId };

    if (type === "CHECKPOINT") {
      child.pendingToolQueue = [];
      return;
    }

    if (type === "SYSTEM_MESSAGE") {
      const parsed = parseAgySystemMessage(str(rec.content));
      if (!parsed) return;

      // 1. Background shell task inside this child finished.
      const bgTask = child.pendingBgTasks.get(parsed.sender);
      if (bgTask) {
        child.pendingBgTasks.delete(parsed.sender);
        const done = parseBackgroundTaskCompletion(parsed.content);
        this.#cb.emit({
          type: "tool.done",
          callId: bgTask.callId,
          status: done.failed ? "failed" : "completed",
          output: done.output || null,
          exitCode: done.exitCode,
          diffs: null,
          ...subProp,
        });
        return;
      }

      // 2. Nested child subagent reported back to this child.
      if (child.pendingNestedSubagents.has(parsed.sender)) {
        const nested = this.#childrenByConvId.get(parsed.sender);
        if (nested && parsed.content) {
          nested.parentDeliveredReport = parsed.content;
        }
        return;
      }

      // 3. Initial delegated task or follow-up message from parent.
      if (parsed.sender === child.parentConversationId) {
        if (stepIdx === 0) {
          if (!child.promptEmitted && parsed.content) {
            child.promptEmitted = true;
            this.#cb.ensureSubagent(child.subagentId, {
              title: child.title,
              role: child.role,
              prompt: parsed.content,
              model: child.model,
              parentToolCallId: child.parentToolCallId,
              parentSubagentId: child.parentSubagentId,
              background: true,
              asyncToolLaunch: true,
            });
          }
          return;
        }
        // Follow-up message reviving an idle/completed subagent for another turn!
        if (!child.active && parsed.content) {
          child.active = true;
          child.turnEpoch++;
          child.deliveredReport = null;
          child.deliveredReportEmitted = false;
          child.parentDeliveredReport = null;
          child.pendingToolQueue = [];
          this.#cb.ensureSubagent(child.subagentId, {
            title: child.title,
            role: child.role,
            prompt: parsed.content,
            model: child.model,
            parentToolCallId: child.parentToolCallId,
            parentSubagentId: child.parentSubagentId,
            background: true,
            asyncToolLaunch: true,
          });
        }
      }
      return;
    }

    if (type === "PLANNER_RESPONSE") {
      child.pendingToolQueue = [];

      // Re-open if a previously settled child starts producing new planner steps.
      if (!child.active && status !== "CANCELED" && status !== "CANCELLED") {
        child.active = true;
        child.turnEpoch++;
        child.deliveredReport = null;
        child.deliveredReportEmitted = false;
        this.#cb.ensureSubagent(child.subagentId, {
          title: child.title,
          role: child.role,
          model: child.model,
          parentToolCallId: child.parentToolCallId,
          parentSubagentId: child.parentSubagentId,
          background: true,
          asyncToolLaunch: true,
        });
      }

      const stepModel = str(rec.model).trim();
      if (stepModel && !child.model) {
        child.model = stepModel;
        this.#cb.emit({
          type: "subagent.updated",
          subagentId: child.subagentId,
          model: stepModel,
          status: "running",
        });
      }

      const thinking = str(rec.thinking).trim();
      if (thinking) {
        const key = `agy-sub:${child.conversationId}:e${child.turnEpoch}:s${stepIdx}:reason`;
        this.#cb.emit({ type: "reasoning.delta", key, delta: thinking, ...subProp });
        this.#cb.emit({ type: "reasoning.done", key, text: thinking, ...subProp });
      }

      const toolCalls = arr(rec.tool_calls).map(obj);
      const content = str(rec.content).trim();

      if (toolCalls.length > 0) {
        // Intermediate commentary before invoking tools.
        if (content) {
          child.lastAssistantText = content;
          const key = `agy-sub:${child.conversationId}:e${child.turnEpoch}:s${stepIdx}:text`;
          this.#cb.emit({ type: "text.delta", key, delta: content, ...subProp });
          this.#cb.emit({ type: "text.done", key, text: content, ...subProp });
        }

        for (const [k, tc] of toolCalls.entries()) {
          const rawName = str(tc.name) || "tool";
          const normName = normalizeAgyToolName(rawName);
          const args = unwrapArgs(tc.args, isCompact);
          const callId = `agy-sub:${child.conversationId}:s${stepIdx}:t${k}`;

          if (normName === "update_steps") {
            const entries = mapUpdateSteps(args);
            if (entries) {
              this.#cb.emit({ type: "plan.updated", entries, ...subProp });
            }
            child.pendingToolQueue.push({
              callId,
              name: normName,
              rawArgs: args,
              isInvokeSubagent: false,
              isParentSendMessage: false,
              parentReportText: null,
              nestedSubagentId: null,
              diffs: null,
            });
            continue;
          }

          const recipient = str(args.Recipient).trim() || str(args.recipient).trim();
          const isParentSend =
            normName === "send_message" && (recipient === child.parentConversationId || recipient === "parent");
          const reportText = isParentSend ? str(args.Message) || str(args.message) || null : null;

          const isInvokeSub = normName === "invoke_subagent" && child.depth < MAX_NESTED_DEPTH;
          let nestedSubagentId: string | null = null;

          if (isInvokeSub) {
            nestedSubagentId = callId;
            const nestedRole = str(args.Role).trim() || str(args.TypeName).trim() || null;
            const nestedPrompt = str(args.Prompt).trim() || null;
            const nestedTitle =
              firstLine(str(args.Role).trim(), 80) ||
              (nestedPrompt ? firstLine(nestedPrompt, 80) : "") ||
              nestedRole ||
              "Subagent";
            this.#cb.ensureSubagent(nestedSubagentId, {
              title: nestedTitle,
              role: nestedRole,
              prompt: nestedPrompt,
              model: str(args.Model).trim() || null,
              parentToolCallId: callId,
              parentSubagentId: child.subagentId,
              background: true,
              asyncToolLaunch: true,
            });
          }

          const described = isParentSend
            ? {
                toolKind: "other" as ToolKind,
                title: "Send report to parent",
                input: {
                  recipient: child.parentConversationId,
                  ...(reportText ? { preview: compactSubagentSummary(reportText, 200) } : {}),
                },
                locations: [] as Location[],
                diffs: null as FileDiff[] | null,
              }
            : describeAgyToolCall(rawName, args, this.#cwd);

          this.#cb.emit({
            type: "tool.started",
            callId,
            toolKind: described.toolKind,
            title: described.title,
            input: described.input,
            locations: described.locations,
            ...subProp,
          });

          child.pendingToolQueue.push({
            callId,
            name: normName,
            rawArgs: args,
            isInvokeSubagent: isInvokeSub,
            isParentSendMessage: isParentSend,
            parentReportText: reportText,
            nestedSubagentId,
            diffs: described.diffs,
          });
        }
        return;
      }

      // No tool calls in this PLANNER_RESPONSE → evaluate terminal vs yield state.
      if (status === "CANCELED" || status === "CANCELLED") {
        this.#completeChild(child, "interrupted", child.deliveredReport ?? (content || child.lastAssistantText));
        return;
      }
      if (status === "ERROR" || status === "FAILED") {
        if (content) {
          const key = `agy-sub:${child.conversationId}:e${child.turnEpoch}:s${stepIdx}:text`;
          this.#cb.emit({ type: "text.delta", key, delta: content, ...subProp });
          this.#cb.emit({ type: "text.done", key, text: content, ...subProp });
        }
        this.#completeChild(child, "failed", content || child.deliveredReport || child.lastAssistantText);
        return;
      }

      // `DONE` with no tool calls: emit the full report (preferring `deliveredReport` over trivial ack).
      const finalText = this.#resolveFinalChildMessage(child, content);
      if (finalText) {
        child.lastAssistantText = finalText;
        const key = `agy-sub:${child.conversationId}:e${child.turnEpoch}:s${stepIdx}:final`;
        this.#cb.emit({ type: "text.delta", key, delta: finalText, ...subProp });
        this.#cb.emit({ type: "text.done", key, text: finalText, ...subProp });
        if (child.deliveredReport && finalText.includes(child.deliveredReport)) {
          child.deliveredReportEmitted = true;
        }
      }

      const deliveredFinalAck = Boolean(child.deliveredReport && isTrivialDeliveryAck(content, child.deliveredReport));
      if (
        status === "DONE" &&
        ((child.pendingBgTasks.size === 0 && child.pendingNestedSubagents.size === 0) || deliveredFinalAck)
      ) {
        this.#completeChild(child, "completed", finalText || child.deliveredReport || child.lastAssistantText);
      }
      return;
    }

    if (type === "GENERIC") {
      const queued = child.pendingToolQueue.shift() ?? null;
      if (!queued) return;
      if (queued.name === "update_steps") return;

      const cleanOutput = stripAgyStepHeader(str(rec.content));
      const bgTaskId =
        queued.name === "run_command" ? backgroundCommandId(rec, child.conversationId, cleanOutput) : null;
      if (bgTaskId) {
        child.pendingBgTasks.set(bgTaskId, { callId: queued.callId, name: queued.name });
        this.#cb.emit({
          type: "tool.updated",
          callId: queued.callId,
          title: null,
          outputDelta: cleanOutput,
          diffs: null,
          ...subProp,
        });
        return;
      }

      if (queued.isInvokeSubagent && queued.nestedSubagentId) {
        const spawn = parseAgySpawnOutput(str(rec.content));
        const failed = status === "ERROR" || status === "FAILED" || !spawn;
        this.#cb.emit({
          type: "tool.done",
          callId: queued.callId,
          status: failed ? "failed" : "completed",
          output: cleanOutput || null,
          exitCode: null,
          diffs: null,
          ...subProp,
        });
        if (spawn && !this.#childrenByConvId.has(spawn.conversationId)) {
          const nestedRole = str(queued.rawArgs.Role).trim() || str(queued.rawArgs.TypeName).trim() || null;
          const nestedPrompt = str(queued.rawArgs.Prompt).trim() || null;
          const nestedTitle =
            firstLine(str(queued.rawArgs.Role).trim(), 80) ||
            (nestedPrompt ? firstLine(nestedPrompt, 80) : "") ||
            nestedRole ||
            "Subagent";
          const nestedState: TrackedChildState = {
            conversationId: spawn.conversationId,
            subagentId: queued.nestedSubagentId,
            parentConversationId: child.conversationId,
            parentSubagentId: child.subagentId,
            parentToolCallId: queued.callId,
            depth: child.depth + 1,
            title: nestedTitle,
            role: nestedRole,
            model: str(queued.rawArgs.Model).trim() || null,
            active: true,
            promptEmitted: Boolean(nestedPrompt),
            tail: createTailState(),
            explicitTranscriptPath: spawn.logAbsoluteUri,
            pendingToolQueue: [],
            pendingBgTasks: new Map(),
            pendingNestedSubagents: new Set(),
            deliveredReport: null,
            deliveredReportEmitted: false,
            parentDeliveredReport: null,
            lastAssistantText: null,
            stepCount: 0,
            turnEpoch: 1,
          };
          child.pendingNestedSubagents.add(spawn.conversationId);
          this.#childrenByConvId.set(spawn.conversationId, nestedState);
          this.#convIdBySubagentId.set(nestedState.subagentId, spawn.conversationId);
        } else if (failed) {
          this.#cb.finishSubagent(queued.nestedSubagentId, "failed", cleanOutput || null);
        }
        return;
      }

      if (queued.name === "manage_task" && str(queued.rawArgs.Action).trim().toLowerCase() === "kill") {
        const killedTaskId = str(queued.rawArgs.TaskId).trim();
        const killed = killedTaskId ? child.pendingBgTasks.get(killedTaskId) : undefined;
        if (killed) {
          child.pendingBgTasks.delete(killedTaskId);
          this.#cb.emit({
            type: "tool.done",
            callId: killed.callId,
            status: "completed",
            output: "Background task stopped.",
            exitCode: null,
            diffs: null,
            ...subProp,
          });
        }
      }

      if (queued.isParentSendMessage && status !== "ERROR" && status !== "FAILED" && queued.parentReportText) {
        child.deliveredReport = queued.parentReportText;
        child.lastAssistantText = queued.parentReportText;
      }

      const exitCode = parseExitCode(cleanOutput);
      const failed =
        status === "ERROR" ||
        status === "FAILED" ||
        (queued.name === "run_command" && exitCode !== null && exitCode !== 0);

      this.#cb.emit({
        type: "tool.done",
        callId: queued.callId,
        status: failed ? "failed" : "completed",
        output: cleanOutput || null,
        exitCode,
        diffs: queued.diffs,
        ...subProp,
      });
    }
  }

  #resolveFinalChildMessage(child: TrackedChildState, plannerContent: string): string {
    const report = child.deliveredReport?.trim() || "";
    const content = plannerContent.trim();
    if (report && !child.deliveredReportEmitted) {
      if (!content || isTrivialDeliveryAck(content, report) || report.includes(content)) {
        return report;
      }
      if (content.includes(report)) return content;
      return `${report}\n\n${content}`;
    }
    return content;
  }

  #completeChild(
    child: TrackedChildState,
    status: "completed" | "failed" | "interrupted",
    rawOutput: string | null,
  ): void {
    if (!child.active) return;
    child.active = false;
    child.pendingToolQueue = [];
    child.pendingBgTasks.clear();

    // Release this child from its parent's pending nested set if applicable.
    if (child.parentSubagentId) {
      const parentConv = this.#convIdBySubagentId.get(child.parentSubagentId);
      const parentState = parentConv ? this.#childrenByConvId.get(parentConv) : undefined;
      parentState?.pendingNestedSubagents.delete(child.conversationId);
    }

    // If a report was delivered to the parent (via send_message or parent SYSTEM_MESSAGE)
    // and not yet emitted as an agent_message in the child thread, emit it before closing.
    const report = (child.deliveredReport ?? child.parentDeliveredReport)?.trim() || "";
    if (report && !child.deliveredReportEmitted) {
      child.deliveredReportEmitted = true;
      const key = `agy-sub:${child.conversationId}:e${child.turnEpoch}:report`;
      this.#cb.emit({ type: "text.delta", key, delta: report, subagentId: child.subagentId });
      this.#cb.emit({ type: "text.done", key, text: report, subagentId: child.subagentId });
    }

    const effectiveOutput = rawOutput?.trim() || report || child.lastAssistantText || null;
    this.#cb.finishSubagent(child.subagentId, status, effectiveOutput, child.title);
  }
}
