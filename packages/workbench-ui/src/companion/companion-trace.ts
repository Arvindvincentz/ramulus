// Pure Companion turn trace normalizer & Workbench ThreadView adapter:
// coalesces fragmented `text.delta` / `reasoning.delta` chunks, pairs `tool.started` + `tool.done`
// by `callId`, infers semantic ToolKind & readable titles/locations, extracts token usage, and
// projects the turn into standard Workbench `Entry[]` for unified `<ThreadView>` rendering.
import type { CompanionPublicMessage, CompanionTurn, ItemOf, Location, ToolKind, Turn, TurnUsage } from "@ramulus/core";
import {
  type Activity,
  type Entry,
  type ToolCallItem,
  textExcerpt,
  type WorkStats,
} from "../workbench/model/entries.ts";

export type TraceFilterKind = "all" | "thinking" | "tools" | "replies" | "errors";
type NormalizedTraceStepKind = "thinking" | "tool" | "reply" | "error" | "event";

export interface NormalizedTraceStep {
  id: string;
  kind: NormalizedTraceStepKind;
  title: string;
  ts: number | null;
  endedAt?: number | null;
  durationMs?: number | null;
  toolKind?: string | null;
  status?: "running" | "completed" | "failed" | null;
  exitCode?: number | null;
  rawInput?: unknown;
  inputText?: string | null;
  outputText?: string | null;
  spillRelPath?: string | null;
  text?: string | null;
  code?: string | null;
  raw: Record<string, unknown>;
}

export interface NormalizedTraceUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number | null;
  cacheWriteTokens?: number | null;
  reasoningTokens?: number | null;
  contextWindow?: number | null;
  costUsd: number | null;
}

export interface NormalizedCompanionTrace {
  steps: NormalizedTraceStep[];
  usage: NormalizedTraceUsage | null;
  counts: {
    all: number;
    thinking: number;
    tools: number;
    replies: number;
    errors: number;
  };
}

function readTs(entry: Record<string, unknown>): number | null {
  if (typeof entry.ts === "number" && Number.isFinite(entry.ts)) return entry.ts;
  if (typeof entry.at === "number" && Number.isFinite(entry.at)) return entry.at;
  return null;
}

function cleanToolTitle(raw: string): string {
  const trimmed = raw.trim();
  const shellMatch = /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+-[a-z]*c\s+(['"])([\s\S]+)\1$/.exec(trimmed);
  if (shellMatch?.[2]) return shellMatch[2].trim();
  return trimmed;
}

function formatInputPreview(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  if (typeof input === "string") {
    const trimmed = input.trim();
    return trimmed || null;
  }
  if (typeof input === "object" && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    const command = typeof obj.command === "string" ? obj.command : typeof obj.cmd === "string" ? obj.cmd : null;
    if (command && Object.keys(obj).length <= 2) return command;
    const path = typeof obj.path === "string" ? obj.path : typeof obj.file_path === "string" ? obj.file_path : null;
    if (path && Object.keys(obj).length <= 2) return path;
  }
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

function normalizeExplicitToolKind(rawKind?: string | null): ToolKind | null {
  switch ((rawKind ?? "").toLowerCase()) {
    case "read":
      return "read";
    case "search":
    case "grep":
    case "glob":
      return "search";
    case "edit":
      return "edit";
    case "write":
      return "write";
    case "bash":
    case "shell":
    case "exec":
    case "execute":
      return "execute";
    case "web":
    case "fetch":
      return "fetch";
    case "mcp":
      return "mcp";
    case "agent":
      return "agent";
    default:
      return null;
  }
}

function stripQuotes(value: string): string {
  const t = value.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function relativizeCompanionPath(
  rawPath: string,
  companionWorkspacePath?: string | null,
): { display: string; inWorkspace: boolean } {
  const cleaned = stripQuotes(rawPath).replace(/\/+$/, "");
  if (!cleaned) return { display: cleaned, inWorkspace: false };
  if (companionWorkspacePath) {
    const base = companionWorkspacePath.replace(/\/+$/, "");
    if (cleaned === base) return { display: ".", inWorkspace: true };
    if (cleaned.startsWith(`${base}/`)) {
      return { display: cleaned.slice(base.length + 1), inWorkspace: true };
    }
  }
  // Shorten common managed Companion directory paths like /Users/.../.ramulus/companions/<slug>/SOUL.md → SOUL.md
  const managedMatch = /\/\.ramulus\/(?:host\/)?companions\/[^/]+\/(.+)$/.exec(cleaned);
  if (managedMatch?.[1]) {
    return { display: managedMatch[1], inWorkspace: true };
  }
  // Shorten home directory paths cleanly
  const homeMatch = /^\/(?:Users|home)\/[^/]+\/(.+)$/.exec(cleaned);
  if (homeMatch?.[1]) {
    return { display: `~/${homeMatch[1]}`, inWorkspace: false };
  }
  return { display: cleaned, inWorkspace: !cleaned.startsWith("/") };
}

function shortenPathsInText(text: string, companionWorkspacePath?: string | null): string {
  let out = text;
  if (companionWorkspacePath) {
    const base = companionWorkspacePath.replace(/\/+$/, "");
    if (base) {
      const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`(^|[\\s'"=])${escaped}/`, "g"), "$1");
    }
  }
  return out.replace(
    /(^|[\s'"=])(\/(?:Users|home)\/[^/\s'"]+\/[^\s'"]+)/g,
    (_, prefix: string, matchedPath: string) =>
      `${prefix}${relativizeCompanionPath(matchedPath, companionWorkspacePath).display}`,
  );
}

function extraStructuredShellInput(rawInputObj: Record<string, unknown> | null): unknown {
  if (!rawInputObj) return null;
  const extraKeys = Object.keys(rawInputObj).filter((k) => k !== "command" && k !== "cmd");
  return extraKeys.length > 0 ? rawInputObj : null;
}

function resolveSemanticTool(
  step: NormalizedTraceStep,
  companionWorkspacePath?: string | null,
): { toolKind: ToolKind; title: string; locations: Location[]; input: unknown } {
  const explicitKind = normalizeExplicitToolKind(step.toolKind);
  const rawTitle = cleanToolTitle(step.title || "");
  const locations: Location[] = [];
  const rawInputObj =
    step.rawInput && typeof step.rawInput === "object" && !Array.isArray(step.rawInput)
      ? (step.rawInput as Record<string, unknown>)
      : null;

  const inputPath =
    typeof rawInputObj?.path === "string"
      ? rawInputObj.path
      : typeof rawInputObj?.file_path === "string"
        ? rawInputObj.file_path
        : null;

  const inputCmd =
    typeof rawInputObj?.command === "string"
      ? cleanToolTitle(rawInputObj.command)
      : typeof rawInputObj?.cmd === "string"
        ? cleanToolTitle(rawInputObj.cmd)
        : "";
  const effectiveCmd =
    inputCmd && (!rawTitle || /^(?:bash|sh|zsh|shell|exec|terminal|run_command|execute_command)$/i.test(rawTitle))
      ? inputCmd
      : rawTitle;

  // If this is a shell/execute call or untyped tool, inspect simple read/search/CLI invocations for clean UX.
  // Avoid copying `effectiveCmd` back into `input` — `title` already presents the command, and duplicating it
  // into `input` causes `ThreadView` (`toolInputPreview`) to render the raw command a second time beside `title`.
  const isShellLike = explicitKind === null || explicitKind === "execute" || explicitKind === "other";
  if (isShellLike && effectiveCmd) {
    const shellInput = extraStructuredShellInput(rawInputObj);
    // Simple single-file read commands: `cat <file>`, `head -n 50 <file>`, `tail -n 50 <file>` (no pipes/redirects)
    if (!/[|&;<>]/.test(effectiveCmd)) {
      const catMatch = /^(?:cat|head(?:\s+-[nc]\s+\d+|\s+-\d+)?|tail(?:\s+-[nc]\s+\d+|\s+-\d+)?)\s+(.+)$/.exec(
        effectiveCmd,
      );
      if (catMatch?.[1]) {
        const target = stripQuotes(catMatch[1]);
        if (target && !target.includes(" ")) {
          const rel = relativizeCompanionPath(target, companionWorkspacePath);
          locations.push({ path: rel.inWorkspace ? rel.display : target, line: null, external: !rel.inWorkspace });
          return {
            toolKind: "read",
            title: rel.display,
            locations,
            input: shellInput,
          };
        }
      }
      const searchMatch = /^(?:rg|grep|fd|find|ls)\b(.*)$/.exec(effectiveCmd);
      if (searchMatch) {
        const shortened = shortenPathsInText(effectiveCmd, companionWorkspacePath);
        return {
          toolKind: "search",
          title: shortened.length > 96 ? `${shortened.slice(0, 95)}…` : shortened,
          locations,
          input: shellInput,
        };
      }
    }

    // Ramulus CLI calls: `"$RAMULUS_CLI_BIN" companion publish ...` → `ramulus companion publish ...`
    const cliMatch = /^(?:["']?\$RAMULUS_CLI_BIN["']?|ramulus)\s+([\s\S]+)$/.exec(effectiveCmd);
    if (cliMatch?.[1]) {
      const rest = cliMatch[1].trim().replace(/\s+/g, " ");
      const compact = rest.length > 88 ? `${rest.slice(0, 87)}…` : rest;
      return {
        toolKind: "execute",
        title: `ramulus ${compact}`,
        locations,
        input: shellInput,
      };
    }

    // Shorten long absolute home/companion paths inside generic shell commands
    const cleanedCmd = shortenPathsInText(effectiveCmd, companionWorkspacePath);
    return {
      toolKind: explicitKind ?? "execute",
      title: cleanedCmd.length > 110 ? `${cleanedCmd.slice(0, 109)}…` : cleanedCmd,
      locations,
      input: shellInput,
    };
  }

  if (inputPath) {
    const rel = relativizeCompanionPath(inputPath, companionWorkspacePath);
    locations.push({ path: rel.inWorkspace ? rel.display : inputPath, line: null, external: !rel.inWorkspace });
  }

  let displayTitle = rawTitle ? shortenPathsInText(rawTitle, companionWorkspacePath) : (explicitKind ?? "Tool");
  if (explicitKind === "read") {
    displayTitle = displayTitle.replace(/^(?:read|open|view)\s+/i, "") || displayTitle;
  }

  return {
    toolKind: explicitKind ?? "other",
    title: displayTitle,
    locations,
    input: step.rawInput ?? step.inputText ?? null,
  };
}

export function normalizeCompanionTraceEntries(entries: readonly Record<string, unknown>[]): NormalizedCompanionTrace {
  const steps: NormalizedTraceStep[] = [];
  const textByKey = new Map<string, NormalizedTraceStep>();
  const reasoningByKey = new Map<string, NormalizedTraceStep>();
  const toolByCallId = new Map<string, NormalizedTraceStep>();

  let latestTurnUsage: NormalizedTraceUsage | null = null;
  let contextFallbackUsage: NormalizedTraceUsage | null = null;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const rawType = String(entry.type ?? entry.kind ?? entry.event ?? "").trim();
    const lower = rawType.toLowerCase();
    const ts = readTs(entry);

    if (lower === "usage") {
      const scope = typeof entry.scope === "string" ? entry.scope.toLowerCase() : "both";
      const inTok = typeof entry.inputTokens === "number" && Number.isFinite(entry.inputTokens) ? entry.inputTokens : 0;
      const outTok =
        typeof entry.outputTokens === "number" && Number.isFinite(entry.outputTokens) ? entry.outputTokens : 0;
      const rawCached =
        typeof entry.cacheReadTokens === "number" && Number.isFinite(entry.cacheReadTokens)
          ? entry.cacheReadTokens
          : typeof entry.cachedTokens === "number" && Number.isFinite(entry.cachedTokens)
            ? entry.cachedTokens
            : null;
      const rawCacheWrite =
        typeof entry.cacheWriteTokens === "number" && Number.isFinite(entry.cacheWriteTokens)
          ? entry.cacheWriteTokens
          : null;
      const rawReasoning =
        typeof entry.reasoningTokens === "number" && Number.isFinite(entry.reasoningTokens)
          ? entry.reasoningTokens
          : null;
      const rawContextWindow =
        typeof entry.contextWindow === "number" && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0
          ? entry.contextWindow
          : null;
      const rawCost = typeof entry.costUsd === "number" && Number.isFinite(entry.costUsd) ? entry.costUsd : null;

      // Mirror Host AgentRuntime usage semantics: `scope: "context"` is mid-turn context fallback only,
      // while each non-context usage event reflects the latest turn/step snapshot (preventing 5x prompt
      // double-counting across multi-step Codex turns or ACP context+turn pairs).
      const snapshot: NormalizedTraceUsage = {
        inputTokens: inTok,
        outputTokens: outTok,
        cachedTokens: rawCached !== null && rawCached > 0 ? rawCached : null,
        ...(rawCacheWrite !== null && rawCacheWrite > 0 ? { cacheWriteTokens: rawCacheWrite } : {}),
        ...(rawReasoning !== null && rawReasoning > 0 ? { reasoningTokens: rawReasoning } : {}),
        ...(rawContextWindow !== null ? { contextWindow: rawContextWindow } : {}),
        costUsd: rawCost,
      };
      if (scope === "context") {
        contextFallbackUsage = snapshot;
      } else {
        const prev = latestTurnUsage as NormalizedTraceUsage | null;
        latestTurnUsage = {
          ...snapshot,
          ...(snapshot.contextWindow == null && prev?.contextWindow != null
            ? { contextWindow: prev.contextWindow }
            : {}),
          ...(snapshot.costUsd == null && prev?.costUsd != null ? { costUsd: prev.costUsd } : {}),
        };
      }
      continue;
    }

    if (lower === "turn.done" || lower === "turn.queued" || lower === "plan.updated") {
      textByKey.delete("__default__");
      reasoningByKey.delete("__default__");
      continue;
    }

    // Coalesce reasoning.delta & reasoning.done
    if (lower === "reasoning.delta" || lower === "reasoning.done" || lower.includes("think")) {
      textByKey.delete("__default__");
      const key = typeof entry.key === "string" && entry.key ? entry.key : "__default__";
      const piece = typeof entry.text === "string" ? entry.text : typeof entry.delta === "string" ? entry.delta : "";
      const existing = reasoningByKey.get(key);
      if (existing) {
        if (lower === "reasoning.done") {
          if (piece) existing.text = piece;
          reasoningByKey.delete(key);
        } else {
          existing.text = `${existing.text ?? ""}${piece}`;
        }
        if (ts !== null) existing.endedAt = ts;
      } else {
        const step: NormalizedTraceStep = {
          id: `think:${key}:${i}`,
          kind: "thinking",
          title: "Reasoning",
          ts,
          endedAt: ts,
          text: piece,
          raw: entry,
        };
        if (lower !== "reasoning.done") reasoningByKey.set(key, step);
        steps.push(step);
      }
      continue;
    }

    // Coalesce text.delta & text.done
    if (lower === "text.delta" || lower === "text.done") {
      reasoningByKey.delete("__default__");
      const key = typeof entry.key === "string" && entry.key ? entry.key : "__default__";
      const piece = typeof entry.text === "string" ? entry.text : typeof entry.delta === "string" ? entry.delta : "";
      const existing = textByKey.get(key);
      if (existing) {
        if (lower === "text.done") {
          if (piece) existing.text = piece;
          textByKey.delete(key);
        } else {
          existing.text = `${existing.text ?? ""}${piece}`;
        }
        if (ts !== null) existing.endedAt = ts;
      } else {
        const step: NormalizedTraceStep = {
          id: `reply:${key}:${i}`,
          kind: "reply",
          title: "Output",
          ts,
          endedAt: ts,
          text: piece,
          raw: entry,
        };
        if (lower !== "text.done") textByKey.set(key, step);
        steps.push(step);
      }
      continue;
    }

    // Any non-text/non-reasoning event closes open keyless delta streams so later segments start fresh.
    textByKey.delete("__default__");
    reasoningByKey.delete("__default__");

    // Pair tool.started + tool.done by callId
    if (lower === "tool.started") {
      const callId = typeof entry.callId === "string" && entry.callId ? entry.callId : `call-${i}`;
      const toolKind = typeof entry.toolKind === "string" ? entry.toolKind : null;
      const rawTitle =
        (typeof entry.title === "string" && entry.title.trim()) ||
        (typeof entry.tool === "string" && entry.tool.trim()) ||
        (typeof entry.name === "string" && entry.name.trim()) ||
        toolKind ||
        "Tool";
      const title = cleanToolTitle(rawTitle);
      const step: NormalizedTraceStep = {
        id: `tool:${callId}`,
        kind: "tool",
        title,
        ts,
        toolKind,
        status: "running",
        rawInput: entry.input,
        inputText: formatInputPreview(entry.input),
        outputText: null,
        spillRelPath: null,
        raw: entry,
      };
      toolByCallId.set(callId, step);
      steps.push(step);
      continue;
    }

    if (lower === "tool.done") {
      const callId = typeof entry.callId === "string" && entry.callId ? entry.callId : `call-${i}`;
      const rawStatus = String(entry.status ?? "completed").toLowerCase();
      const status: "completed" | "failed" =
        rawStatus === "failed" || rawStatus === "error" || (typeof entry.exitCode === "number" && entry.exitCode !== 0)
          ? "failed"
          : "completed";
      const outputText = typeof entry.output === "string" && entry.output.trim() ? entry.output : null;
      const spillRelPath = typeof entry.spillRelPath === "string" ? entry.spillRelPath : null;
      const exitCode = typeof entry.exitCode === "number" ? entry.exitCode : null;
      const existing = toolByCallId.get(callId);
      if (existing) {
        existing.status = status;
        existing.exitCode = exitCode;
        existing.outputText = outputText;
        existing.spillRelPath = spillRelPath;
        existing.endedAt = ts;
        if (existing.ts !== null && ts !== null && ts >= existing.ts) {
          existing.durationMs = ts - existing.ts;
        }
      } else {
        const toolKind = typeof entry.toolKind === "string" ? entry.toolKind : null;
        const rawTitle =
          (typeof entry.title === "string" && entry.title.trim()) ||
          (typeof entry.tool === "string" && entry.tool.trim()) ||
          toolKind ||
          "Tool";
        const title = cleanToolTitle(rawTitle);
        const step: NormalizedTraceStep = {
          id: `tool:${callId}:${i}`,
          kind: "tool",
          title,
          ts,
          endedAt: ts,
          toolKind,
          status,
          exitCode,
          outputText,
          spillRelPath,
          raw: entry,
        };
        toolByCallId.set(callId, step);
        steps.push(step);
      }
      continue;
    }

    if (lower === "error" || lower.includes("err") || entry.error) {
      const message =
        (typeof entry.message === "string" && entry.message) ||
        (typeof entry.error === "string" && entry.error) ||
        JSON.stringify(entry);
      const code = typeof entry.code === "string" ? entry.code : null;
      steps.push({
        id: `err:${i}`,
        kind: "error",
        title: code || "Error",
        ts,
        code,
        text: message,
        raw: entry,
      });
      continue;
    }

    if (lower.includes("tool") || lower.includes("cli") || lower.includes("exec")) {
      const title =
        (typeof entry.tool === "string" && entry.tool) ||
        (typeof entry.title === "string" && entry.title) ||
        rawType ||
        "Tool";
      const pathOrIntent =
        typeof entry.path === "string" ? entry.path : typeof entry.intent === "string" ? entry.intent : null;
      steps.push({
        id: `tool-misc:${i}`,
        kind: "tool",
        title: pathOrIntent ? `${title} · ${pathOrIntent}` : title,
        ts,
        status: "completed",
        rawInput: entry.input,
        inputText: formatInputPreview(entry.input),
        outputText: typeof entry.output === "string" ? entry.output : null,
        raw: entry,
      });
      continue;
    }

    // Other notable events (e.g. skill.loaded, permission.auto_allowed)
    const detail =
      typeof entry.skill === "string"
        ? entry.skill
        : typeof entry.title === "string"
          ? entry.title
          : typeof entry.message === "string"
            ? entry.message
            : typeof entry.text === "string"
              ? entry.text
              : null;
    steps.push({
      id: `ev:${i}`,
      kind: "event",
      title: rawType || "Event",
      ts,
      text: detail,
      raw: entry,
    });
  }

  // Drop empty coalesced reasoning/reply placeholders
  const cleaned = steps.filter((s) => {
    if ((s.kind === "thinking" || s.kind === "reply") && !(s.text ?? "").trim()) return false;
    return true;
  });

  const counts = {
    all: cleaned.length,
    thinking: cleaned.filter((s) => s.kind === "thinking").length,
    tools: cleaned.filter((s) => s.kind === "tool").length,
    replies: cleaned.filter((s) => s.kind === "reply").length,
    errors: cleaned.filter((s) => s.kind === "error" || s.status === "failed").length,
  };

  return {
    steps: cleaned,
    usage: latestTurnUsage ?? contextFallbackUsage,
    counts,
  };
}

export function matchesTraceQuery(step: NormalizedTraceStep, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [step.title, step.toolKind, step.text, step.inputText, step.outputText, step.code, step.spillRelPath]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return hay.includes(q);
}

/** Projects a Companion turn + filtered trace steps into Workbench `Entry[]` for direct `<ThreadView>` reuse. */
export function buildCompanionTurnThreadEntries(input: {
  turn: CompanionTurn;
  steps: readonly NormalizedTraceStep[];
  publishedMessages?: readonly CompanionPublicMessage[];
  usage?: NormalizedTraceUsage | null;
  companionWorkspacePath?: string | null;
  includePrompt?: boolean;
  isLive?: boolean;
}): Entry[] {
  const {
    turn,
    steps,
    publishedMessages = [],
    usage,
    companionWorkspacePath,
    includePrompt = true,
    isLive = false,
  } = input;
  const agentId = `companion-turn:${turn.turnId}`;
  const turnId = turn.turnId;
  const baseTs = turn.startedAt ?? turn.queuedAt;
  const entries: Entry[] = [];
  let order = 0;

  if (includePrompt && turn.inputPreview?.trim()) {
    const userItem: ItemOf<"user_message"> = {
      id: `${turnId}:user`,
      agentId,
      turnId,
      order: order++,
      createdAt: turn.queuedAt,
      kind: "user_message",
      text: turn.inputPreview.trim(),
      mentions: [],
    };
    entries.push({ k: "user", id: userItem.id, item: userItem });
  }

  if (turn.plan && turn.plan.length > 0) {
    const planItem: ItemOf<"plan"> = {
      id: `${turnId}:plan`,
      agentId,
      turnId,
      order: order++,
      createdAt: baseTs,
      kind: "plan",
      entries: turn.plan.map((p) => ({
        text: p.label,
        status: p.status === "completed" ? "completed" : p.status === "in_progress" ? "in_progress" : "pending",
      })),
    };
    entries.push({ k: "plan", id: planItem.id, item: planItem });
  }

  const normalizedPublished = publishedMessages.filter((m) => m.role === "companion" && m.text.trim().length > 0);
  const lastReplyIdx = steps.reduce((acc, s, idx) => (s.kind === "reply" ? idx : acc), -1);
  // Pre-tool commentary must never carry the turn-closing footer (`usage` + copy/TTS): only a trailing
  // reply (with no subsequent tools/thinking) or a published Companion message at the bottom receives `foot`.
  const hasWorkAfterLastTraceReply =
    lastReplyIdx >= 0 && steps.slice(lastReplyIdx + 1).some((s) => s.kind === "tool" || s.kind === "thinking");
  const footOnTraceReplyIdx =
    !isLive && normalizedPublished.length === 0 && lastReplyIdx >= 0 && !hasWorkAfterLastTraceReply ? lastReplyIdx : -1;
  const turnStatus: Turn["status"] =
    turn.status === "completed"
      ? "completed"
      : turn.status === "failed"
        ? "failed"
        : turn.status === "cancelled"
          ? "interrupted"
          : turn.status === "unknown"
            ? "unknown"
            : "running";

  const mappedUsage: TurnUsage | null = usage
    ? {
        turnId: turn.turnId,
        agentId: `companion:${turn.companionId}`,
        executor: turn.executor ?? "companion",
        model: turn.model ?? null,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cachedTokens ?? 0,
        cacheWriteTokens: usage.cacheWriteTokens ?? 0,
        ...(usage.reasoningTokens ? { reasoningTokens: usage.reasoningTokens } : {}),
        contextWindow: usage.contextWindow ?? null,
        costUsd: usage.costUsd ?? null,
        updatedAt: turn.endedAt ?? turn.startedAt ?? turn.queuedAt,
      }
    : null;

  const toolItemsForLive: ToolCallItem[] = [];
  let lastRunningTool: ToolCallItem | null = null;
  let lastStreamingReasoning: ItemOf<"reasoning"> | undefined;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step) continue;
    const createdAt = step.ts ?? baseTs;

    if (step.kind === "thinking") {
      const streaming = isLive && i === steps.length - 1;
      const text = step.text ?? "";
      const reasoningItem: ItemOf<"reasoning"> = {
        id: `${turnId}:${step.id}`,
        agentId,
        turnId,
        order: order++,
        createdAt,
        kind: "reasoning",
        text,
        streaming,
      };
      if (streaming) lastStreamingReasoning = reasoningItem;
      const seconds =
        step.ts !== null && step.endedAt && step.endedAt > step.ts
          ? Math.max(1, Math.round((step.endedAt - step.ts) / 1000))
          : null;
      entries.push({
        k: "think",
        id: reasoningItem.id,
        item: reasoningItem,
        seconds,
        preview: textExcerpt(text),
      });
      continue;
    }

    if (step.kind === "tool") {
      const resolved = resolveSemanticTool(step, companionWorkspacePath);
      const status: ToolCallItem["status"] =
        step.status === "failed" ? "failed" : step.status === "running" && isLive ? "running" : "completed";
      const outputParts = [step.outputText ?? "", step.spillRelPath ? `Spill: ${step.spillRelPath}` : ""].filter(
        Boolean,
      );
      const toolItem: ToolCallItem = {
        id: `${turnId}:${step.id}`,
        agentId,
        turnId,
        order: order++,
        createdAt,
        kind: "tool_call",
        callId: step.id,
        toolKind: resolved.toolKind,
        title: resolved.title,
        input: resolved.input,
        output: outputParts.join("\n"),
        status,
        exitCode: step.exitCode ?? null,
        locations: resolved.locations,
        diffs: [],
        completedAt: step.endedAt ?? (step.durationMs ? createdAt + step.durationMs : null),
      };
      toolItemsForLive.push(toolItem);
      if (status === "running") lastRunningTool = toolItem;
      const stats: WorkStats = {
        counts: [{ kind: toolItem.toolKind, n: 1 }],
        stepCount: 1,
        diffStats: { add: 0, del: 0 },
      };
      // Emit each tool as a 1-item entry so ThreadView renders them cleanly inside one connected
      // `.activity-stack` timeline where every step is directly scannable and 1-click expandable.
      entries.push({
        k: "tools",
        id: toolItem.id,
        items: [toolItem],
        live: status === "running",
        stats,
      });
      continue;
    }

    if (step.kind === "reply") {
      const streaming = isLive && i === steps.length - 1 && normalizedPublished.length === 0;
      const msgItem: ItemOf<"agent_message"> = {
        id: `${turnId}:${step.id}`,
        agentId,
        turnId,
        order: order++,
        createdAt,
        kind: "agent_message",
        text: step.text ?? "",
        streaming,
      };
      const attachFoot = i === footOnTraceReplyIdx;
      entries.push({
        k: "prose",
        id: msgItem.id,
        item: msgItem,
        foot: attachFoot
          ? {
              latest: true,
              status: turnStatus,
              message: turn.error ?? null,
              usage: mappedUsage,
            }
          : null,
      });
      continue;
    }

    if (step.kind === "error") {
      const errItem: ItemOf<"error"> = {
        id: `${turnId}:${step.id}`,
        agentId,
        turnId,
        order: order++,
        createdAt,
        kind: "error",
        code: step.code ?? "error",
        message: step.text ?? step.title,
        retryable: true,
      };
      entries.push({ k: "fail", id: errItem.id, item: errItem });
      continue;
    }

    const noteText = step.text ? `${step.title} · ${step.text}` : step.title;
    const noteItem: ItemOf<"note"> = {
      id: `${turnId}:${step.id}`,
      agentId,
      turnId,
      order: order++,
      createdAt,
      kind: "note",
      text: noteText,
    };
    entries.push({ k: "note", id: noteItem.id, item: noteItem });
  }

  // Dual-plane published Companion replies belong at the closing end of the turn timeline, carrying the turn footer.
  for (let i = 0; i < normalizedPublished.length; i++) {
    const pub = normalizedPublished[i];
    if (!pub) continue;
    const msgItem: ItemOf<"agent_message"> = {
      id: `${turnId}:pub:${pub.messageId}`,
      agentId,
      turnId,
      order: order++,
      createdAt: pub.createdAt,
      kind: "agent_message",
      text: pub.text,
      streaming: false,
    };
    const isFinalPublished = i === normalizedPublished.length - 1 && !isLive;
    entries.push({
      k: "prose",
      id: msgItem.id,
      item: msgItem,
      foot: isFinalPublished
        ? {
            latest: true,
            status: turnStatus,
            message: turn.error ?? null,
            usage: mappedUsage,
          }
        : null,
    });
  }

  if (isLive) {
    const activity: Activity = lastRunningTool
      ? { kind: "tool", title: lastRunningTool.title, toolKind: lastRunningTool.toolKind, detail: null }
      : lastStreamingReasoning
        ? { kind: "thinking", preview: textExcerpt(lastStreamingReasoning.text, true, 72) }
        : turn.activeTool
          ? { kind: "tool", title: turn.activeTool, toolKind: "execute", detail: null }
          : turn.status === "queued"
            ? { kind: "sending" }
            : { kind: "working" };

    const coreTurn: Turn = {
      id: turnId,
      agentId,
      index: 1,
      status: "running",
      startedAt: baseTs,
      endedAt: null,
      message: null,
      executor: turn.executor ?? null,
      model: turn.model ?? null,
    };

    entries.push({
      k: "live",
      id: `${turnId}:live`,
      turn: coreTurn,
      activity,
      ...(lastStreamingReasoning ? { reasoning: lastStreamingReasoning } : {}),
      startedAt: baseTs,
      stats: {
        counts: [],
        stepCount: toolItemsForLive.length,
        diffStats: { add: 0, del: 0 },
      },
    });
  }

  return entries;
}

export function matchesTraceQueryForPrompt(prompt: string | null | undefined, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return Boolean(prompt && prompt.toLowerCase().includes(q));
}
