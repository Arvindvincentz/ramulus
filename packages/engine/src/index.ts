// Public entry for @ramulus/engine — built-in direct-provider Agent executor.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type AccountSummary,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentEvent,
  AgentEventQueue,
  AgentFailure,
  type AgentSession,
  type AssistantMode,
  type AuthMethodDescriptor,
  classifyAgentFailure,
  classifyApprovalRisk,
  type ExecutorAuthInfo,
  estimateTokens,
  isRetryableAgentErrorCode,
  type ModelOption,
  type ModelSelection,
  type NativeRef,
  PERMISSION_MODE_RANK,
  type PermissionMode,
  type PermissionOption,
  type QuestionSpec,
  type Readiness,
  type RequestAnswer,
  type ResolvedAttachment,
  type SkillDiscoveryEntry,
  type SlashCommand,
  type StartOptions,
  sanitizeNativeTitle,
  type TurnInput,
  unwrapErrorPayload,
} from "@ramulus/core";
import { McpClientPool } from "@ramulus/mcp-client";
import {
  COMPUTER_ACTION_TOOL_DEFINITION,
  createDirectComputerTransport,
  hasDirectComputerContext,
} from "./computer-tool.ts";
import { EngineHookRunner } from "./hooks.ts";
import { estimateContextWindow, isContextLengthFailure, probeProviderModels, streamProviderTurn } from "./providers.ts";
import { ramulusToolsForSession } from "./ramulus-tools.ts";
import { deriveMaxTurnIndex, EngineSessionStore, truncateMessagesToTurn } from "./session-store.ts";
import {
  BUILTIN_TOOL_DEFINITIONS,
  type BuiltinToolResult,
  computePermissionGrant,
  engineToolKind,
  engineToolTitle,
  executeEngineTool,
  isToolParallelSafe,
  isToolReadOnly,
  LOAD_SKILL_TOOL_DEFINITION,
  MCP_RESOURCE_TOOL_DEFINITIONS,
  SPAWN_SUBAGENT_TOOL_DEFINITION,
  toolBlockedInReadOnly,
  toolRequiresPermission,
} from "./tools.ts";
import type {
  DirectComputerTransport,
  EngineAdapterOptions,
  EngineDocumentPart,
  EngineImagePart,
  EngineMessage,
  EngineProviderConfig,
  EngineToolCall,
  EngineToolDefinition,
} from "./types.ts";

export {
  COMPUTER_ACTION_KINDS,
  COMPUTER_ACTION_TOOL_DEFINITION,
  COMPUTER_ACTION_TOOL_NAME,
  createDirectComputerTransport,
  type DirectComputerActionKind,
  type DirectComputerHttpRequest,
  type DirectComputerHttpResponse,
  type DirectComputerToolResult,
  type DirectComputerTransport,
  type DirectComputerTransportOptions,
  type ExecuteComputerActionOptions,
  executeComputerAction,
  hasDirectComputerContext,
  isComputerActionReadOnlyArgs,
} from "./computer-tool.ts";
export {
  DEFAULT_HOOK_TIMEOUT_SEC,
  EngineHookRunner,
  hookMatchesSessionStart,
  hookMatchesTool,
  MAX_HOOK_TIMEOUT_SEC,
  resolveHookTimeoutMs,
} from "./hooks.ts";
export {
  createRealtimeAdapter,
  createWebSocketRealtimeTransport,
  GeminiLiveAdapter,
  isRealtimeProviderKind,
  type LiveCapabilityNegotiationMode,
  type LiveCapabilityNegotiationResult,
  type LiveExecutorCapabilityInput,
  listRealtimeAdapterKinds,
  type NegotiateLiveCapabilityOptions,
  negotiateLiveCapability,
  OpenAiRealtimeAdapter,
  OpenStreamingVlmAdapter,
  REALTIME_PROVIDER_KINDS,
  type RealtimeActionEvent,
  type RealtimeActionPhase,
  type RealtimeAudioChunk,
  RealtimeEventQueue,
  type RealtimeInterruptReason,
  type RealtimeOutputEvent,
  type RealtimeProviderKind,
  type RealtimeSession,
  type RealtimeSessionAdapter,
  type RealtimeSessionConfig,
  type RealtimeToolResultInput,
  type RealtimeTransport,
  type RealtimeTransportConnectOptions,
  type RealtimeTransportFactory,
  type RealtimeVideoFrame,
} from "./realtime.ts";
export {
  buildBwrapArgs,
  buildSeatbeltProfile,
  canonicalizePathSync,
  isCanonicalPathInsideRootSync,
  isSensitiveHostPath,
  resolveBinaryOnPath,
  type SandboxCommandOptions,
  stripSensitiveEnv,
  type WrappedSandboxCommand,
  wrapSandboxedCommand,
} from "./sandbox.ts";
export {
  type EngineHistoryPageOptions,
  type EngineHistoryPageResult,
  EngineSessionStore,
  type LoadedEngineSession,
  type ScanEngineSessionsOptions,
  type StoredCompactionRecord,
  type StoredSessionHeader,
  type StoredSessionInfoRecord,
  sanitizeMessageForDisk,
  scanEngineSessions,
} from "./session-store.ts";
export type {
  EngineAdapterOptions,
  EngineBeforeMutateContext,
  EngineDocumentPart,
  EngineImagePart,
  EngineMessage,
  EngineProviderConfig,
  EngineProviderKind,
} from "./types.ts";

const ID = "ramulus" as const;
const NAME = "Ramulus Built-in Engine";
const MAX_TOOL_STEPS = 48;
const MAX_SUBAGENT_STEPS = 20;
const MAX_SUBAGENT_DEPTH = 2;
const MAX_SUBAGENTS_PER_TURN = 16;
const DEFAULT_SUBAGENT_TIMEOUT_MS = 5 * 60_000;
const MIN_SUBAGENT_TIMEOUT_MS = 10_000;
const MAX_SUBAGENT_TIMEOUT_MS = 10 * 60_000;
const MAX_PARALLEL_TOOLS = 4;
const MAX_NATIVE_PDF_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_ATTACHMENT_TEXT_BUDGET = 48_000;
const MAX_WORKSPACE_AGENTS_MD_CHARS = 12_000;
const MAX_INLINE_SKILL_CHARS = 8_000;
const MAX_INLINE_SKILL_COUNT = 3;
const MAX_RECENT_MEDIA_TURNS = 3;
const MAX_MEDIA_CACHE_ENTRIES = 16;
const AUTO_COMPACT_THRESHOLD_RATIO = 0.85;
const MAX_COMPACT_TRANSCRIPT_CHARS = 100_000;
const MAX_SESSION_ATTACHMENTS = 32;

function compactEngineSummary(raw: string | null | undefined, maxLen = 280): string | null {
  if (!raw) return null;
  const clean = raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ");
  if (!clean) return null;
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
}

export const engineCapabilities: AgentCapabilities = {
  permissionRequests: true,
  permissionModes: ["read-only", "ask", "auto", "full"],
  questions: true,
  plans: true,
  cancel: true,
  steer: true,
  resume: true,
  fork: true,
  forkFromTurn: true,
  forkMaterialization: "eager",
  portableCwdFork: true,
  modelCatalog: true,
  skillInjectionMode: "builtin",
  compact: true,
  imageInput: true,
  fileAttachment: true,
  attachments: { images: true, files: true },
  nativeSessions: true,
  nativeSubagents: true,
  subagents: true,
  slashCommands: true,
  nativeTitles: true,
  renameNativeSession: true,
};

export const engineAuthMethods: AuthMethodDescriptor[] = [
  {
    id: "api_key_openai",
    channel: "api_key",
    label: "OpenAI / Compatible Gateway (Magpie / Ollama / OpenRouter)",
    description: "Connect directly to OpenAI or any OpenAI-compatible endpoint or local gateway.",
    provider: "openai",
    remoteCompatible: true,
    recommendedForLocal: true,
    recommendedForRemote: true,
    fields: [
      {
        key: "apiKey",
        label: "API Key (optional for local gateways)",
        kind: "secret",
        required: false,
        placeholder: "sk-...",
      },
      {
        key: "baseUrl",
        label: "Custom Base URL (optional)",
        kind: "url",
        required: false,
        placeholder: "https://api.openai.com/v1 or http://127.0.0.1:11434/v1",
      },
    ],
  },
  {
    id: "api_key_anthropic",
    channel: "api_key",
    label: "Anthropic API Key",
    description: "Connect directly to the Anthropic Messages API; keys are stored encrypted in the Host vault.",
    provider: "anthropic",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: false,
    fields: [
      { key: "apiKey", label: "API Key", kind: "secret", required: true, placeholder: "sk-ant-..." },
      {
        key: "baseUrl",
        label: "Custom Base URL (optional)",
        kind: "url",
        required: false,
        placeholder: "https://api.anthropic.com",
      },
    ],
  },
  {
    id: "api_key_gemini",
    channel: "api_key",
    label: "Google Gemini API Key",
    description: "Connect directly to the Google Gemini API.",
    provider: "google",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: false,
    fields: [
      { key: "apiKey", label: "API Key", kind: "secret", required: true, placeholder: "AIza..." },
      {
        key: "baseUrl",
        label: "Custom Base URL (optional)",
        kind: "url",
        required: false,
        placeholder: "https://generativelanguage.googleapis.com",
      },
    ],
  },
];

function resolveModelTarget(
  modelId: string | null,
  providers: EngineProviderConfig[],
): { provider: EngineProviderConfig; model: string } {
  const first = providers[0];
  if (!first) {
    throw new AgentFailure(
      "auth_required",
      "No model provider is configured for the Ramulus built-in engine. Add an API key or local gateway in Accounts & Providers.",
    );
  }
  if (modelId) {
    const slash = modelId.indexOf("/");
    if (slash > 0) {
      const pid = modelId.slice(0, slash);
      const rest = modelId.slice(slash + 1);
      const matched = providers.find((p) => p.id === pid || p.provider === pid);
      if (matched && rest) return { provider: matched, model: rest };
      // If the prefix looks like a removed Host Vault credential ID (e.g. "cred_xxx/model"), fail clearly
      // instead of silently sending a malformed model ID to an unrelated provider.
      if (/^(cred|vault)[_-]/i.test(pid)) {
        throw new AgentFailure(
          "model_unavailable",
          `Configured provider "${pid}" for model "${modelId}" is no longer available. Select an active provider/model in Settings.`,
        );
      }
    }
    // Allow gateway-qualified IDs (e.g. Magpie "codex/gpt-6-luna") on the primary provider.
    return { provider: first, model: modelId };
  }
  const fallbackModel =
    first.defaultModels?.[0] ??
    (first.kind === "anthropic" ? "claude-sonnet-4-5" : first.kind === "gemini" ? "gemini-2.5-pro" : "gpt-4.1");
  return { provider: first, model: fallbackModel };
}

export function resolveAssistantMode(options: Pick<StartOptions, "cwd" | "assistantMode">): AssistantMode {
  if (options.assistantMode === "general" || options.assistantMode === "coding") {
    return options.assistantMode;
  }
  return existsSync(join(options.cwd, ".git")) ? "coding" : "general";
}

function readWorkspaceAgentsMd(cwd: string): string | null {
  try {
    const candidate = join(cwd, "AGENTS.md");
    if (!existsSync(candidate)) return null;
    const raw = readFileSync(candidate, "utf8").trim();
    if (!raw) return null;
    return raw.length > MAX_WORKSPACE_AGENTS_MD_CHARS
      ? `${raw.slice(0, MAX_WORKSPACE_AGENTS_MD_CHARS)}\n[... AGENTS.md truncated; use read_file on "AGENTS.md" for full text]`
      : raw;
  } catch {
    return null;
  }
}

export function shouldUseProgressiveSkills(
  library?: Pick<NonNullable<StartOptions["library"]>, "skills" | "skillRouter"> | undefined,
): boolean {
  const userSkills = (library?.skills ?? []).filter((s) => s.source !== "builtin" && s.disableModelInvocation !== true);
  if (userSkills.length === 0) return false;
  if (library?.skillRouter?.enabled) return true;
  if (userSkills.length > MAX_INLINE_SKILL_COUNT) return true;
  const totalChars = userSkills.reduce((sum, s) => sum + s.text.length, 0);
  return totalChars > MAX_INLINE_SKILL_CHARS;
}

function buildBaseSystemPromptText(cwd: string, mode: "coding" | "general"): string {
  const parts =
    mode === "general"
      ? [
          `You are Ramulus, a warm, capable everyday knowledge-work and creative assistant operating inside workspace: ${cwd}.`,
          "Help the user analyze attached PDF, Word, Excel, PowerPoint, CSV, and text files (using read_attachment_section for deep reads), research up-to-date facts with web_search and fetch_url, run Python scripts via run_python to clean data, plot charts, or produce PDF/Word/PowerPoint/Excel deliverables, inspect charts or images with read_image, generate images with generate_image, present interactive visual explanations, charts, comparisons, diagrams, or mini-tools natively inline with create_genui (ramulus-genui), ask clarifying questions with ask_user when genuinely ambiguous, and read or edit workspace files cleanly.",
          'Whenever a visual genuinely improves clarity (numeric trends/charts, >=3-option comparisons, timelines, diagrams, short video replays for animations or complex interactive flows, screenshots/comparisons for frontend or style changes, supporting images when visuals aid understanding, or interactive calculators/pickers), call create_genui and embed its returned `::genui{id="..." title="..."}` line on a bare Markdown line outside code fences (or emit a quick fenced `genui` block for small zero-tool cards) rather than ASCII art or raw HTML fences. For local images/videos/audio in GenUI, always pass exact absolute paths via `data-rm-img` / `data-src` / `data-rm-video` (never raw `<img src>` / `<video src>` or relative `./` paths). Skip GenUI for simple prose, 1-3 bullets, or routine confirmations, and never repeat the card content verbatim in prose.',
          "Respond clearly and helpfully in the user's language, verify created files and key results before presenting them, and keep outputs well-structured and easy to act on.",
        ]
      : [
          `You are Ramulus built-in coding agent operating inside workspace: ${cwd}.`,
          "Use the available tools carefully (including glob_files, grep_search, read_file, read_image, edit_file, write_file, delete_file, move_file, run_command, run_python, web_search, fetch_url, create_genui for interactive inline charts/diagrams/visual explanations, and ask_user when requirements are ambiguous), verify changes thoroughly, and be concise and accurate.",
          'Whenever an architecture/data-flow diagram, benchmark chart, >=3-option trade-off matrix, state machine, timeline, short video replay (`data-rm-video`) for animations, complex interactions, or dynamic UI flows, screenshot/before-after showcase (`data-rm-showcase`/`data-rm-compare`) for frontend or styling changes, supporting images that aid understanding, or interactive explainer genuinely clarifies the answer, call create_genui and embed its returned `::genui{id="..." title="..."}` line on a bare Markdown line outside code fences (or emit a concise fenced `genui` block with declarative data-rm-* primitives) rather than raw HTML fences or ASCII diagrams. For local images/videos/audio in GenUI, always pass exact absolute paths via `data-rm-img` / `data-src` / `data-rm-video` (never raw `<img src>` / `<video src>`, `file://`, or relative `./` paths); for workspace files/data use `data-rm-code`/`data-rm-diff`/`ramulus.readFile`/`ramulus.readJson` instead of `fetch("./...")` or `<a href="./...">`. Skip GenUI for brief Q&A, short code snippets, or routine edit summaries, and keep prose complementary without duplicating the card.',
        ];
  return parts.join("\n\n");
}

function buildEngineCapabilityRoutingLines(builtinSkills: readonly { name: string }[]): string[] {
  const hasBrowser = builtinSkills.some((s) => s.name === "ramulus-browser");
  const hasComputer = builtinSkills.some((s) => s.name === "ramulus-computer");
  const lines = [
    "Capability routing:",
    "1. Code, files, single-tree git, and CLI tests → use your native tools first.",
  ];
  if (hasBrowser) {
    lines.push(
      `${lines.length}. Web pages, local dev servers, DOM \`@eN\` controls, Console/Network/HAR, and responsive themes → always use \`ramulus-browser\` (\`ramulus browser\`) first.`,
    );
  }
  if (hasComputer) {
    lines.push(
      `${lines.length}. Native desktop apps, OS dialogs and screen recording → use \`ramulus-computer\` (\`ramulus computer\`). Match the existing window, prefer background input and never substitute the primary display.`,
    );
  }
  if (hasBrowser || hasComputer) {
    lines.push(
      `${lines.length}. Logins, 2FA, CAPTCHAs, password prompts, or destructive approvals → pause and request a human \`handoff --wait\`; never bypass security gates.`,
    );
  }
  return lines;
}

function buildSkillPromptParts(
  library: Pick<NonNullable<StartOptions["library"]>, "skills" | "skillRouter"> | undefined,
): string[] {
  const parts: string[] = [];
  const skills = (library?.skills ?? []).filter((s) => s.disableModelInvocation !== true);
  const builtinSkills = skills.filter((s) => s.source === "builtin");
  const userSkills = skills.filter((s) => s.source !== "builtin");

  // Built-in Ramulus skills ALWAYS render in compact progressive-disclosure catalog mode (1 line per skill).
  if (builtinSkills.length > 0) {
    const envLines: string[] = [
      "## Ramulus Environment Skills (call `load_skill` on demand)",
      ...buildEngineCapabilityRoutingLines(builtinSkills),
    ];
    for (const skill of builtinSkills) {
      const refKeys = Object.keys(skill.references ?? {});
      const refSuffix = refKeys.length > 0 ? ` [references: ${refKeys.join(", ")}]` : "";
      const desc = skill.description.replace(/\s+/g, " ").trim();
      envLines.push(`- \`${skill.name}\`: ${desc}${refSuffix}`);
    }
    parts.push(envLines.join("\n"));
  }

  // User Library skills retain inline-when-small / progressive-when-large behavior independently of built-ins.
  if (userSkills.length > 0) {
    const progressive = shouldUseProgressiveSkills(library ? { ...library, skills: userSkills } : undefined);
    if (progressive) {
      const catalogLines: string[] = [
        "## Available Skills (call `load_skill` on demand before applying a matching skill)",
      ];
      for (const skill of userSkills) {
        if (skill.routerPolicy === "direct") {
          parts.push(`## Skill: ${skill.name}\n${skill.description}\n\n${skill.text}`);
          continue;
        }
        const refKeys = Object.keys(skill.references ?? {});
        const refSuffix = refKeys.length > 0 ? ` [references: ${refKeys.join(", ")}]` : "";
        catalogLines.push(`- \`${skill.name}\`: ${skill.description}${refSuffix}`);
      }
      if (catalogLines.length > 1) parts.push(catalogLines.join("\n"));
    } else {
      for (const skill of userSkills) {
        const refKeys = Object.keys(skill.references ?? {});
        const refHint =
          refKeys.length > 0
            ? `\n\n_Reference files (load via \`load_skill\` with \`name: "${skill.name}"\`): ${refKeys.join(", ")}_`
            : "";
        parts.push(`## Skill: ${skill.name}\n${skill.description}\n\n${skill.text}${refHint}`);
      }
    }
  }
  return parts;
}

export interface BuiltInSystemPromptInspection {
  mode: "coding" | "general";
  basePromptText: string;
  skillCatalogText: string | null;
  subagentRolesText: string | null;
  toolNames: string[];
  toolSchemasText: string;
  toolSchemasBytes: number;
  toolSchemasTokens: number;
}

/**
 * Inspects the exact built-in `@ramulus/engine` system prompt, skill catalog, subagent role table,
 * and tool JSON schema definitions for Context Inspector attribution without drifting from `buildSystemPrompt`.
 */
export function inspectBuiltInSystemPrompt(input: {
  cwd: string;
  assistantMode?: AssistantMode | null | undefined;
  library?: Pick<NonNullable<StartOptions["library"]>, "skills" | "subagents" | "skillRouter"> | undefined;
  hasMcpServers?: boolean | undefined;
  hasDirectComputer?: boolean | undefined;
}): BuiltInSystemPromptInspection {
  const mode = resolveAssistantMode({
    cwd: input.cwd,
    ...(input.assistantMode ? { assistantMode: input.assistantMode } : {}),
  });
  const basePromptText = buildBaseSystemPromptText(input.cwd, mode);
  const skillParts = buildSkillPromptParts(input.library);
  const skillCatalogText = skillParts.length > 0 ? skillParts.join("\n\n") : null;
  const subagentRolesText = input.library?.subagents?.length
    ? `## Available Subagent Roles (via spawn_subagent)\n${input.library.subagents
        .map((s) => `- \`${s.name}\`: ${s.description}`)
        .join("\n")}`
    : null;

  const tools: EngineToolDefinition[] = [...BUILTIN_TOOL_DEFINITIONS];
  if (input.hasDirectComputer) {
    tools.push(COMPUTER_ACTION_TOOL_DEFINITION);
  }
  if ((input.library?.skills?.length ?? 0) > 0) {
    tools.push(LOAD_SKILL_TOOL_DEFINITION);
  }
  if (input.hasMcpServers) {
    tools.push(...MCP_RESOURCE_TOOL_DEFINITIONS);
  }
  const serializedTools = JSON.stringify(tools);
  const toolSchemasBytes = Buffer.byteLength(serializedTools, "utf8");
  const toolSchemasTokens = estimateTokens(serializedTools);
  const toolNames = tools.map((t) => t.name);
  const toolSchemasText = tools.map((t) => `- ${t.name}: ${t.description.replace(/\s+/g, " ").trim()}`).join("\n");

  return {
    mode,
    basePromptText,
    skillCatalogText,
    subagentRolesText,
    toolNames,
    toolSchemasText,
    toolSchemasBytes,
    toolSchemasTokens,
  };
}

export function buildSystemPrompt(
  options: StartOptions,
  extra?: {
    mcpInstructions?: Array<{ serverName: string; instructions: string }>;
    degradedMcpServers?: Array<{ serverName: string; error: string }>;
    hookNotes?: string[];
  },
): string {
  const mode = resolveAssistantMode(options);
  const parts: string[] = [buildBaseSystemPromptText(options.cwd, mode)];

  if (options.library?.instructions?.trim()) {
    parts.push(options.library.instructions.trim());
  }
  if (mode === "coding") {
    const workspaceAgentsMd = readWorkspaceAgentsMd(options.cwd);
    if (workspaceAgentsMd && !options.library?.instructions?.includes(workspaceAgentsMd.slice(0, 120))) {
      parts.push(`## Workspace Instructions (AGENTS.md)\n${workspaceAgentsMd}`);
    }
  }

  parts.push(...buildSkillPromptParts(options.library));

  if (options.library?.subagents?.length) {
    const roleLines = options.library.subagents.map((s) => `- \`${s.name}\`: ${s.description}`).join("\n");
    parts.push(`## Available Subagent Roles (via spawn_subagent)\n${roleLines}`);
  }

  if (extra?.mcpInstructions?.length) {
    const lines = extra.mcpInstructions.map((m) => `### MCP Server: ${m.serverName}\n${m.instructions}`);
    parts.push(`## Connected MCP Server Instructions\n${lines.join("\n\n")}`);
  }

  if (extra?.degradedMcpServers?.length) {
    const lines = extra.degradedMcpServers.map((d) => `- \`${d.serverName}\`: unavailable (${d.error})`);
    parts.push(`## Unavailable MCP Servers (degraded)\n${lines.join("\n")}`);
  }

  if (extra?.hookNotes?.length) {
    parts.push(`## Session Hook Context\n${extra.hookNotes.join("\n\n")}`);
  }

  return parts.join("\n\n");
}

function allocateAttachmentCharBudgets(lengths: number[], totalBudget: number): number[] {
  const caps = new Array<number>(lengths.length).fill(0);
  const indexed = lengths.map((len, idx) => ({ len, idx })).sort((a, b) => a.len - b.len);
  let remainingBudget = Math.max(0, totalBudget);
  let remainingItems = indexed.length;

  for (const item of indexed) {
    if (remainingItems <= 0) break;
    const share = Math.floor(remainingBudget / remainingItems);
    const alloc = Math.min(item.len, share);
    caps[item.idx] = alloc;
    remainingBudget -= alloc;
    remainingItems -= 1;
  }
  return caps;
}

/**
 * Format document attachments (`file` and `snippet`) into clean structured context blocks
 * budgeted to at most `totalBudget` characters (default 48,000) across all attachments in a turn,
 * and include compact metadata context lines for captured images (`browser_capture` / `image`)
 * carrying URL or selector provenance while keeping image bytes delivered natively.
 */
export function formatAttachmentsForEngine(
  attachments: readonly ResolvedAttachment[],
  totalBudget = MAX_ATTACHMENT_TEXT_BUDGET,
): string {
  const docs = attachments.filter((att) => att.kind === "file" || att.kind === "snippet");
  const textEntries = docs.map((att) => att.extractedText ?? att.inlineText ?? null);
  const nonEmptyIndices: number[] = [];
  const nonEmptyLengths: number[] = [];
  for (let i = 0; i < textEntries.length; i++) {
    const t = textEntries[i];
    if (typeof t === "string" && t.length > 0) {
      nonEmptyIndices.push(i);
      nonEmptyLengths.push(t.length);
    }
  }
  const allocated = allocateAttachmentCharBudgets(nonEmptyLengths, totalBudget);
  const capByDoc = new Map<ResolvedAttachment, number>();
  for (let i = 0; i < nonEmptyIndices.length; i++) {
    const docIdx = nonEmptyIndices[i];
    const cap = allocated[i];
    const doc = docIdx !== undefined ? docs[docIdx] : undefined;
    if (doc && cap !== undefined) capByDoc.set(doc, cap);
  }

  const blocks: string[] = [];
  for (const att of attachments) {
    if (att.kind === "file" || att.kind === "snippet") {
      const metaParts: string[] = [att.mime, `${att.size} bytes`];
      const summary = att.extractedSummary?.trim() || "";
      if (summary) metaParts.push(summary);
      if (typeof att.pageCount === "number" && att.pageCount > 0 && !summary.includes(`${att.pageCount}`)) {
        metaParts.push(`${att.pageCount} pages`);
      }
      const firstSheet = att.sheetNames?.[0];
      if (att.sheetNames && firstSheet && !summary.includes(firstSheet)) {
        metaParts.push(`sheets: ${att.sheetNames.join(", ")}`);
      }
      if (typeof att.lineStart === "number" && typeof att.lineEnd === "number") {
        metaParts.push(`lines ${att.lineStart}-${att.lineEnd}`);
      }
      if (att.url) {
        metaParts.push(att.url);
      }
      if (att.selector) {
        metaParts.push(`selector: ${att.selector}`);
      }

      const displayPath = att.filePath ?? att.sourcePath ?? null;
      const header = `[Attached Document: ${att.name} (id: ${att.id}, ${metaParts.join(", ")})${displayPath ? ` | Path: ${displayPath}` : ""}]`;
      const rawText = att.extractedText ?? att.inlineText ?? null;

      if (typeof rawText === "string" && rawText.length > 0) {
        const cap = capByDoc.get(att) ?? 0;
        const sliced = rawText.length > cap ? rawText.slice(0, cap) : rawText;
        const budgetTruncated = rawText.length > cap;
        if (budgetTruncated || att.truncated) {
          const sectionHint = ` Use read_attachment_section with attachment_id="${att.id}"${att.filePath ? ` (or run_python on "${att.filePath}")` : ""} for full deep reads.`;
          const reason =
            budgetTruncated && att.truncated
              ? `${sliced.length} / ${rawText.length} chars shown; source extraction also truncated`
              : budgetTruncated
                ? `${sliced.length} / ${rawText.length} chars shown`
                : "source extraction truncated";
          blocks.push(`${header}\n${sliced}\n[... truncated (${reason}).${sectionHint}]`);
        } else {
          blocks.push(`${header}\n${sliced}`);
        }
      } else {
        const readHint = att.filePath
          ? `Use run_python or read_file on "${att.filePath}" to inspect the full file.`
          : "No extracted text available.";
        blocks.push(`${header}\n(${readHint})`);
      }
      continue;
    }

    if ((att.kind === "browser_capture" || att.kind === "image") && (att.url || att.selector)) {
      const headerParts: string[] = [att.name];
      if (att.url) headerParts.push(att.url);
      if (att.selector) headerParts.push(`selector: ${att.selector}`);
      blocks.push(`[Captured image context: ${headerParts.join(" · ")}]`);
    }
  }

  return blocks.join("\n\n");
}

export function formatMentionsForEngine(input: TurnInput, library?: StartOptions["library"]): string {
  const prefixes: string[] = [];
  const skillNames: string[] = [];
  const skillByName = new Map((library?.skills ?? []).map((s) => [s.name, s]));
  for (const m of input.mentions) {
    if (m.kind === "file" && m.ref && !input.text.includes(m.ref)) {
      prefixes.push(`@${m.ref}`);
    } else if (m.kind === "skill" && m.ref) {
      skillNames.push(m.ref);
    }
  }
  const blocks: string[] = [];
  if (skillNames.length > 0) {
    const unique = [...new Set(skillNames)];
    const active = unique.filter((name) => skillByName.has(name));
    const list = (active.length > 0 ? active : unique).join(", ");
    blocks.push(
      `[Active Skills Requested: ${list} — Follow the corresponding skill instructions carefully for this turn.]`,
    );
    // When skills are progressively disclosed (all built-ins, routed/large user skills, or disableModelInvocation),
    // inline explicitly requested skill text right away.
    const progressive = shouldUseProgressiveSkills(library);
    for (const name of active) {
      const skill = skillByName.get(name);
      if (skill && (skill.source === "builtin" || progressive || skill.disableModelInvocation)) {
        blocks.push(`## Requested Skill: ${skill.name}\n${skill.text}`);
      }
    }
  }
  if (prefixes.length > 0) blocks.push(prefixes.join(" "));
  const attachmentsBlock = input.attachments?.length ? formatAttachmentsForEngine(input.attachments) : "";
  if (attachmentsBlock) blocks.push(attachmentsBlock);
  blocks.push(input.text);
  return blocks.filter(Boolean).join("\n\n");
}

type EngineForkOptions = Parameters<NonNullable<AgentAdapter["fork"]>>[1];

function resolveForkTurnIndex(opts: Pick<EngineForkOptions, "fromTurnIndex" | "fromNativeTurnId">): number | null {
  if (opts.fromTurnIndex !== undefined) {
    if (typeof opts.fromTurnIndex === "number" && Number.isInteger(opts.fromTurnIndex) && opts.fromTurnIndex >= 1) {
      return opts.fromTurnIndex;
    }
    throw new AgentFailure("protocol_error", `Invalid built-in engine fork turn index: ${String(opts.fromTurnIndex)}`);
  }
  if (typeof opts.fromNativeTurnId === "string" && opts.fromNativeTurnId.trim().length > 0) {
    const raw = opts.fromNativeTurnId.trim();
    if (/^\d+$/.test(raw)) {
      const idx = Number.parseInt(raw, 10);
      if (Number.isSafeInteger(idx) && idx >= 1) return idx;
    }
    throw new AgentFailure("protocol_error", `Invalid built-in engine fork native turn ID: ${opts.fromNativeTurnId}`);
  }
  return null;
}

/**
 * Guarantee strict assistant(toolCalls) <-> tool(toolCallId) pairing before sending messages to
 * any LLM provider so cancelled turns, legacy sessions, or crash-recovered logs never trigger HTTP 400.
 */
export function sanitizeMessageHistory(messages: readonly EngineMessage[]): EngineMessage[] {
  const out: EngineMessage[] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (!msg) break;
    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      out.push(msg);
      const expected = new Map(msg.toolCalls.map((tc) => [tc.id, tc]));
      const seen = new Set<string>();
      let j = i + 1;
      while (j < messages.length) {
        const toolMsg = messages[j];
        if (!toolMsg || toolMsg.role !== "tool") break;
        if (expected.has(toolMsg.toolCallId) && !seen.has(toolMsg.toolCallId)) {
          out.push(toolMsg);
          seen.add(toolMsg.toolCallId);
        }
        j += 1;
      }
      for (const tc of msg.toolCalls) {
        if (!seen.has(tc.id)) {
          out.push({
            role: "tool",
            toolCallId: tc.id,
            name: tc.name,
            content: "Tool call was interrupted before completion.",
            isError: true,
            timestamp: msg.timestamp,
            ...(msg.turnIndex !== undefined ? { turnIndex: msg.turnIndex } : {}),
          });
        }
      }
      i = j;
      continue;
    }
    if (msg.role === "tool") {
      // Orphan tool result without a preceding assistant tool call -> drop safely.
      i += 1;
      continue;
    }
    out.push(msg);
    i += 1;
  }
  return out;
}

/**
 * Split messages at a safe `role: "user"` turn boundary so compaction NEVER cuts between an
 * `assistant(toolCalls)` message and its paired `role: "tool"` responses.
 */
export function splitMessagesForCompaction(
  messages: readonly EngineMessage[],
  keepRecentTurns = 2,
  opts?: { allowSingleTurn?: boolean },
): { older: EngineMessage[]; keepRecent: EngineMessage[]; keepFromIndex: number } | null {
  const safe = sanitizeMessageHistory(messages);
  const userTurnStarts: number[] = [];
  for (const [i, msg] of safe.entries()) {
    if (msg.role === "user" && !msg.isCompactionSummary) {
      userTurnStarts.push(i);
    }
  }
  if (userTurnStarts.length <= 1) {
    if (opts?.allowSingleTurn && safe.length >= 2) {
      const est = estimateMessagesTokens("", safe);
      if (safe.length >= 4 || est >= 600) {
        return {
          older: safe,
          keepRecent: [],
          keepFromIndex: safe.length,
        };
      }
    }
    return null;
  }
  const keepCount = Math.min(keepRecentTurns, Math.max(1, userTurnStarts.length - 1));
  const splitIdx = userTurnStarts[userTurnStarts.length - keepCount];
  if (splitIdx === undefined || splitIdx <= 0) return null;
  return {
    older: safe.slice(0, splitIdx),
    keepRecent: safe.slice(splitIdx),
    keepFromIndex: splitIdx,
  };
}

function estimateMessagesTokens(systemPrompt: string, messages: readonly EngineMessage[]): number {
  let chars = systemPrompt.length;
  for (const m of messages) {
    if (m.role === "system") chars += m.content.length;
    else if (m.role === "user") {
      chars += m.text.length;
      chars += (m.images?.length ?? 0) * 4_000;
      chars += (m.documents?.length ?? 0) * 12_000;
    } else if (m.role === "assistant") {
      chars += m.text.length + (m.reasoning?.length ?? 0);
      for (const tc of m.toolCalls ?? []) chars += tc.name.length + tc.argumentsJson.length;
    } else if (m.role === "tool") {
      chars += m.content.length;
      chars += (m.images?.length ?? 0) * 4_000;
    }
  }
  return Math.ceil(chars / 4);
}

function formatTranscriptForCompaction(messages: readonly EngineMessage[]): string {
  const lines = messages.map((m) =>
    m.role === "user"
      ? `User: ${m.text.slice(0, 4_000)}`
      : m.role === "assistant"
        ? `Assistant: ${m.text.slice(0, 4_000)}${m.toolCalls?.length ? ` [called tools: ${m.toolCalls.map((t) => t.name).join(", ")}]` : ""}`
        : m.role === "tool"
          ? `Tool(${m.name}${m.isError ? ", error" : ""}): ${m.content.slice(0, 800)}`
          : `System: ${m.content.slice(0, 2_000)}`,
  );
  const full = lines.join("\n");
  if (full.length <= MAX_COMPACT_TRANSCRIPT_CHARS) return full;
  const half = Math.floor(MAX_COMPACT_TRANSCRIPT_CHARS / 2);
  return `${full.slice(0, half)}\n\n[... ${full.length - MAX_COMPACT_TRANSCRIPT_CHARS} chars omitted from middle ...]\n\n${full.slice(-half)}`;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const iterator = items.entries();
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (const [idx, item] of iterator) {
      results[idx] = await worker(item, idx);
    }
  });
  await Promise.all(workers);
  return results;
}

const PERMISSION_RANK = PERMISSION_MODE_RANK;

interface PendingPermissionEntry {
  toolName: string;
  args: Record<string, unknown>;
  resolve: (answer: RequestAnswer | null) => void;
}

class EngineSession implements AgentSession {
  readonly executor = ID;
  readonly #sessionId: string;
  readonly #options: StartOptions;
  readonly #env: NodeJS.ProcessEnv;
  readonly #store: EngineSessionStore;
  readonly #resolveProviders: EngineAdapterOptions["resolveProviders"];
  readonly #onBeforeMutateFile: EngineAdapterOptions["onBeforeMutateFile"];
  readonly #onPublishGenui: EngineAdapterOptions["onPublishGenui"];
  readonly #directComputerTransport: DirectComputerTransport | undefined;
  readonly #ownsDirectComputerTransport: boolean;
  readonly #fetch: typeof globalThis.fetch | undefined;
  readonly #streamIdleTimeoutMs: number | undefined;
  readonly #maxRetries: number | undefined;
  readonly #queue = new AgentEventQueue();
  readonly #mcpPool = new McpClientPool();
  readonly #hookRunner: EngineHookRunner;
  readonly #sessionStartSource: "startup" | "resume" | "fork";
  readonly #allowedGrants = new Set<string>();
  readonly #pendingPermissions = new Map<string, PendingPermissionEntry>();
  readonly #pendingQuestions = new Map<string, (answer: RequestAnswer | null) => void>();
  readonly #mediaCache = new Map<string, string>();
  readonly #sessionAttachments = new Map<string, ResolvedAttachment>();
  #degradedMcpServers: Array<{ serverName: string; error: string }> = [];
  #sessionHookNotes: string[] = [];
  #messages: EngineMessage[] = [];
  #allMessageCount = 0;
  #lastReportedInputTokens = 0;
  #mode: PermissionMode;
  #modelSelection: ModelSelection;
  #turnActive = false;
  #compacting = false;
  #turnCounter = 0;
  #turnSubagentSpawns = 0;
  #abortController: AbortController | null = null;
  #titleAbortController: AbortController | null = null;
  #title: string | null = null;
  #steeredInputs: TurnInput[] = [];
  #closed = false;

  constructor(
    sessionId: string,
    options: StartOptions,
    env: NodeJS.ProcessEnv,
    store: EngineSessionStore,
    resolveProviders: EngineAdapterOptions["resolveProviders"],
    initialMessages: EngineMessage[] = [],
    initialTurnIndex?: number,
    initialAllMessageCount?: number,
    hooks?: {
      onBeforeMutateFile?: EngineAdapterOptions["onBeforeMutateFile"];
      onPublishGenui?: EngineAdapterOptions["onPublishGenui"];
      directComputerTransport?: DirectComputerTransport | undefined;
      fetch?: typeof globalThis.fetch | undefined;
      streamIdleTimeoutMs?: number | undefined;
      maxRetries?: number | undefined;
      initialTitle?: string | null;
      sessionStartSource?: "startup" | "resume" | "fork";
    },
  ) {
    this.#sessionId = sessionId;
    this.#options = options;
    this.#env = env;
    this.#store = store;
    this.#resolveProviders = resolveProviders;
    this.#onBeforeMutateFile = hooks?.onBeforeMutateFile;
    this.#onPublishGenui = hooks?.onPublishGenui;
    if (hooks?.directComputerTransport) {
      this.#directComputerTransport = hooks.directComputerTransport;
      this.#ownsDirectComputerTransport = false;
    } else if (hasDirectComputerContext(env)) {
      this.#directComputerTransport = createDirectComputerTransport({
        baseUrl: env.RAMULUS_HOST_URL,
        token: env.RAMULUS_AGENT_TOKEN,
        socketPath: env.RAMULUS_HOST_SOCKET,
        fetch: hooks?.fetch,
      });
      this.#ownsDirectComputerTransport = true;
    } else {
      this.#directComputerTransport = undefined;
      this.#ownsDirectComputerTransport = false;
    }
    this.#fetch = hooks?.fetch;
    this.#streamIdleTimeoutMs = hooks?.streamIdleTimeoutMs;
    this.#maxRetries = hooks?.maxRetries;
    this.#title = sanitizeNativeTitle(hooks?.initialTitle);
    this.#sessionStartSource = hooks?.sessionStartSource ?? "startup";
    this.#hookRunner = new EngineHookRunner(options.library?.hooks, options.cwd, env, sessionId);
    this.#messages = sanitizeMessageHistory(initialMessages);
    this.#allMessageCount = initialAllMessageCount ?? initialMessages.length;
    this.#turnCounter = initialTurnIndex ?? deriveMaxTurnIndex(initialMessages);
    this.#mode = options.permissionMode;
    this.#modelSelection = { model: options.model, effort: options.effort };
  }

  async open(): Promise<void> {
    const vaultVar = (credentialId: string, field = "bearerToken") =>
      `RAMULUS_VAULT_${credentialId.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}_${field.replace(/[^A-Za-z0-9]/g, "_").toUpperCase()}`;

    // Validate Library MCP variable configuration synchronously first (fail-fast on missing env/vault config),
    // then connect all servers concurrently with per-server fault isolation so one unreachable MCP server
    // degrades gracefully instead of bricking the entire session.
    const preparedServers: Array<{
      name: string;
      connect: () => Promise<void>;
    }> = [];

    for (const { name, server } of this.#options.library?.servers ?? []) {
      const disabledTools = server.disabledTools?.length ? new Set(server.disabledTools) : undefined;
      const timeoutMs = server.startupTimeoutSec ? server.startupTimeoutSec * 1000 : undefined;
      if (server.transport === "stdio") {
        const envMap: Record<string, string> = {};
        for (const item of server.env) {
          const val = this.#env[item.variable];
          if (!val) {
            throw new AgentFailure(
              "library_configuration",
              `Library MCP environment variable is not set: ${item.variable}`,
            );
          }
          envMap[item.name] = val;
        }
        preparedServers.push({
          name,
          connect: () =>
            this.#mcpPool.addServer(
              name,
              { transport: "stdio", command: server.command, args: server.args, env: envMap, cwd: this.#options.cwd },
              {
                baseEnv: this.#env,
                ...(timeoutMs ? { timeoutMs } : {}),
                ...(disabledTools ? { disabledTools } : {}),
              },
            ),
        });
      } else {
        const headers: Record<string, string> = {};
        for (const h of server.headers ?? []) {
          if (h.credentialId) {
            const key = vaultVar(h.credentialId, h.credentialField ?? "apiKey");
            const val = this.#env[key];
            if (!val) {
              throw new AgentFailure("library_configuration", `Library MCP vault credential is not loaded: ${h.name}`);
            }
            headers[h.name] = val;
          } else {
            headers[h.name] = h.value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, k: string) => {
              const val = this.#env[k];
              if (!val)
                throw new AgentFailure("library_configuration", `Library MCP environment variable is not set: ${k}`);
              return val;
            });
          }
        }
        const bearerVar =
          server.bearerTokenEnv ??
          (server.bearerCredentialId ? vaultVar(server.bearerCredentialId, "bearerToken") : null);
        if (bearerVar && !headers.Authorization) {
          const token = this.#env[bearerVar];
          if (!token) {
            throw new AgentFailure(
              "library_configuration",
              `Library MCP environment variable is not set: ${bearerVar}`,
            );
          }
          headers.Authorization = `Bearer ${token}`;
        }
        preparedServers.push({
          name,
          connect: () =>
            this.#mcpPool.addServer(
              name,
              { transport: server.transport === "sse" ? "sse" : "http", url: server.url, headers },
              {
                ...(timeoutMs ? { timeoutMs } : {}),
                ...(disabledTools ? { disabledTools } : {}),
              },
            ),
        });
      }
    }

    // Overlap MCP server connections with `session-start` hook execution.
    const mcpTask =
      preparedServers.length > 0
        ? Promise.allSettled(preparedServers.map((s) => s.connect())).then((settled) => {
            const degraded: Array<{ serverName: string; error: string }> = [];
            for (const [i, outcome] of settled.entries()) {
              if (outcome.status === "rejected") {
                const errMsg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
                const server = preparedServers[i];
                if (server) {
                  degraded.push({ serverName: server.name, error: errMsg });
                }
              }
            }
            this.#degradedMcpServers = degraded;
          })
        : Promise.resolve();

    const hookTask = this.#hookRunner.hasEvent("session-start")
      ? this.#hookRunner
          .run(
            "session-start",
            { session_start_source: this.#sessionStartSource },
            { sessionStartSource: this.#sessionStartSource },
          )
          .then((hookRes) => {
            if (hookRes.contextNotes.length > 0) {
              this.#sessionHookNotes = hookRes.contextNotes;
            }
          })
      : Promise.resolve();

    await Promise.all([mcpTask, hookTask]);

    this.#queue.push({ type: "session.ref", ref: { executor: ID, nativeId: this.#sessionId } });
    if (this.#title) {
      this.#queue.push({ type: "session.title", title: this.#title, source: "native" });
    }
  }

  nativeRef(): NativeRef | null {
    return { executor: ID, nativeId: this.#sessionId };
  }

  events(): AsyncIterable<AgentEvent> {
    return this.#queue;
  }

  async listDiscoveredSkills(): Promise<SkillDiscoveryEntry[]> {
    const skills = this.#options.library?.skills ?? [];
    const out: SkillDiscoveryEntry[] = [];
    const seen = new Set<string>();
    for (const skill of skills) {
      const key = skill.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        name: skill.name,
        nativePath: skill.linkedDir ?? null,
        scope: skill.source ?? "library",
        enabled: skill.disableModelInvocation !== true,
      });
    }
    return out;
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    const prev = this.#mode;
    this.#mode = mode;
    if (PERMISSION_RANK[mode] < PERMISSION_RANK[prev]) {
      this.#allowedGrants.clear();
    }
  }

  shouldAutoApprovePending(requestId: string, mode: PermissionMode): boolean {
    const entry = this.#pendingPermissions.get(requestId);
    if (!entry) return false;
    return !toolRequiresPermission(entry.toolName, entry.args, this.#options.cwd, mode, this.#env);
  }

  async configureModel(selection: ModelSelection): Promise<boolean> {
    this.#modelSelection = selection;
    return true;
  }

  async setTitle(title: string): Promise<boolean> {
    const clean = title.trim();
    if (!clean || this.#closed) return false;
    const saved = await this.#store.setTitle(this.#sessionId, clean);
    if (saved) this.#title = clean;
    return saved;
  }

  async generateTitle(prompt: string, assistantPreview?: string | null): Promise<string | null> {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt || this.#closed) return null;
    this.#titleAbortController?.abort();
    const controller = new AbortController();
    this.#titleAbortController = controller;
    const timer = setTimeout(() => controller.abort(), 12_000);
    timer.unref?.();
    try {
      const providers = await this.#resolveProviders(this.#env);
      if (providers.length === 0 || this.#closed || controller.signal.aborted) return null;
      const target = resolveModelTarget(this.#modelSelection.model, providers);
      const userSnippet = cleanPrompt.slice(0, 1_500);
      const replySnippet = assistantPreview?.trim()
        ? `\n\nAssistant reply excerpt:\n${assistantPreview.trim().slice(0, 500)}`
        : "";
      const res = await streamProviderTurn({
        provider: target.provider,
        model: target.model,
        effort: null,
        systemPrompt:
          "Generate a concise conversation title (3 to 8 words, or up to 16 Chinese/Japanese/Korean characters) in the same language as the user's message. Output ONLY the plain title with no quotes, markdown, numbering, or trailing punctuation.",
        messages: [
          {
            role: "user",
            text: `User message:\n${userSnippet}${replySnippet}`,
            timestamp: Date.now(),
          },
        ],
        tools: [],
        signal: controller.signal,
        onTextDelta: () => {},
        onReasoningDelta: () => {},
        fetch: this.#fetch,
        idleTimeoutMs: 12_000,
        maxRetries: 0,
      });
      if (this.#closed || controller.signal.aborted) return null;
      const generated = sanitizeNativeTitle(res.text);
      if (!generated) return null;
      await this.#store.setTitle(this.#sessionId, generated).catch(() => {});
      this.#title = generated;
      return generated;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      if (this.#titleAbortController === controller) {
        this.#titleAbortController = null;
      }
    }
  }

  async steer(input: TurnInput): Promise<void> {
    if (!this.#turnActive) throw new AgentFailure("unsupported", "No built-in engine turn is currently running");
    this.#steeredInputs.push(input);
  }

  async cancel(): Promise<void> {
    if (!this.#turnActive) return;
    this.#abortController?.abort();
    for (const [reqId, entry] of this.#pendingPermissions) {
      this.#queue.push({ type: "request.cancelled", requestId: reqId });
      entry.resolve(null);
    }
    this.#pendingPermissions.clear();
    for (const [reqId, resolve] of this.#pendingQuestions) {
      this.#queue.push({ type: "request.cancelled", requestId: reqId });
      resolve(null);
    }
    this.#pendingQuestions.clear();
  }

  async answer(requestId: string, answer: RequestAnswer): Promise<void> {
    const permEntry = this.#pendingPermissions.get(requestId);
    if (permEntry) {
      this.#pendingPermissions.delete(requestId);
      permEntry.resolve(answer);
      return;
    }
    const qWaiter = this.#pendingQuestions.get(requestId);
    if (qWaiter) {
      this.#pendingQuestions.delete(requestId);
      qWaiter(answer);
      return;
    }
    throw new AgentFailure("protocol_error", `No pending request found for ${requestId}`);
  }

  async #performCompaction(instructions?: string, signal?: AbortSignal, opts?: { manual?: boolean }): Promise<boolean> {
    const manual = opts?.manual === true;
    const split = splitMessagesForCompaction(this.#messages, manual ? 1 : 2, { allowSingleTurn: manual });
    if (!split || split.older.length === 0) {
      return false;
    }
    const providers = await this.#resolveProviders(this.#env);
    const target = resolveModelTarget(this.#modelSelection.model, providers);
    const systemPrompt = buildSystemPrompt(this.#options, {
      mcpInstructions: this.#mcpPool.listServerInstructions(),
      degradedMcpServers: this.#degradedMcpServers,
      hookNotes: this.#sessionHookNotes,
    });
    const transcript = formatTranscriptForCompaction(split.older);
    const tokensBefore = Math.max(this.#lastReportedInputTokens, estimateMessagesTokens(systemPrompt, this.#messages));
    const controller = new AbortController();
    const effectiveSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const res = await streamProviderTurn({
      provider: target.provider,
      model: target.model,
      effort: null,
      systemPrompt:
        "Summarize the following conversation concisely, preserving key file paths, user goals, decisions, constraints, tool findings, and open tasks so work can continue seamlessly.",
      messages: [
        {
          role: "user",
          text: `${instructions ? `Focus: ${instructions}\n\n` : ""}${transcript}`,
          timestamp: Date.now(),
        },
      ],
      tools: [],
      signal: effectiveSignal,
      onTextDelta: () => {},
      onReasoningDelta: () => {},
      fetch: this.#fetch,
      idleTimeoutMs: this.#streamIdleTimeoutMs,
      maxRetries: this.#maxRetries,
    });
    const summary = res.text.trim() || "Compacted conversation history.";
    const now = Date.now();
    // Non-destructive compaction: keep all original turns intact on disk and append a compaction checkpoint.
    const keepFromAllIndex = Math.max(0, this.#allMessageCount - split.keepRecent.length);
    this.#messages = sanitizeMessageHistory([
      {
        role: "user",
        text: `[Compacted context summary]\n${summary}`,
        isCompactionSummary: true,
        timestamp: now,
      },
      ...split.keepRecent,
    ]);
    await this.#store.appendCompaction(this.#sessionId, summary, keepFromAllIndex, now);
    this.#lastReportedInputTokens = estimateMessagesTokens(systemPrompt, this.#messages);
    this.#queue.push({
      type: "context.compacted",
      summary,
      tokensBefore,
      tokensAfter: this.#lastReportedInputTokens,
    });
    this.#queue.push({
      type: "usage",
      scope: "context",
      inputTokens: this.#lastReportedInputTokens,
      outputTokens: 0,
      contextTokens: this.#lastReportedInputTokens,
      contextWindow: estimateContextWindow(target.model),
    });
    return true;
  }

  async compact(instructions?: string): Promise<void> {
    if (this.#turnActive || this.#compacting) {
      throw new AgentFailure("invalid_request", "Agent is busy; wait for the current turn or compaction to finish");
    }
    if (this.#closed) {
      throw new AgentFailure("transport_lost", "Built-in engine session is closed");
    }
    this.#compacting = true;
    try {
      const compacted = await this.#performCompaction(instructions, undefined, { manual: true });
      if (!compacted) {
        throw new AgentFailure("invalid_request", "Conversation is too short to compact yet");
      }
    } finally {
      this.#compacting = false;
    }
  }

  #registerAttachments(attachments?: readonly ResolvedAttachment[]): void {
    for (const att of attachments ?? []) {
      if (att.kind !== "file" && att.kind !== "snippet") continue;
      if (this.#sessionAttachments.has(att.id)) {
        this.#sessionAttachments.delete(att.id);
      }
      this.#sessionAttachments.set(att.id, att);
      while (this.#sessionAttachments.size > MAX_SESSION_ATTACHMENTS) {
        const oldest = this.#sessionAttachments.keys().next().value;
        if (oldest === undefined) break;
        this.#sessionAttachments.delete(oldest);
      }
    }
  }

  #collectImageRefs(input: TurnInput): EngineImagePart[] {
    const out: EngineImagePart[] = [];
    for (const att of input.attachments ?? []) {
      if (att.kind !== "image" && att.kind !== "browser_capture") continue;
      if (!att.filePath) continue;
      const mime =
        att.mime === "image/png" || att.mime === "image/jpeg" || att.mime === "image/webp" || att.mime === "image/gif"
          ? att.mime
          : null;
      if (!mime) continue;
      out.push({ mimeType: mime, filePath: att.filePath, name: att.name });
    }
    return out;
  }

  #collectPdfRefs(input: TurnInput): EngineDocumentPart[] {
    const out: EngineDocumentPart[] = [];
    for (const att of input.attachments ?? []) {
      if (att.kind !== "file" && att.kind !== "snippet") continue;
      if (att.mime.toLowerCase() !== "application/pdf") continue;
      if (!att.filePath) continue;
      if (att.size > MAX_NATIVE_PDF_BYTES) continue;
      out.push({ mimeType: "application/pdf", filePath: att.filePath, name: att.name });
    }
    return out;
  }

  async #readCachedBase64(filePath: string, maxBytes: number): Promise<string | null> {
    const cached = this.#mediaCache.get(filePath);
    if (cached !== undefined) {
      this.#mediaCache.delete(filePath);
      this.#mediaCache.set(filePath, cached);
      return cached;
    }
    try {
      const buf = await readFile(filePath);
      if (buf.byteLength === 0 || buf.byteLength > maxBytes) return null;
      const b64 = buf.toString("base64");
      this.#mediaCache.set(filePath, b64);
      while (this.#mediaCache.size > MAX_MEDIA_CACHE_ENTRIES) {
        const oldest = this.#mediaCache.keys().next().value;
        if (oldest === undefined) break;
        this.#mediaCache.delete(oldest);
      }
      return b64;
    } catch {
      return null;
    }
  }

  /**
   * Build a provider-ready message array with sanitized tool pairings and bounded lazy media
   * rehydration (only the most recent `MAX_RECENT_MEDIA_TURNS` turns carry base64 payloads so
   * long conversations never re-upload stale images forever and JSONL stays compact).
   */
  async #prepareProviderMessages(
    rawMessages: readonly EngineMessage[],
    supportsNativePdf: boolean,
  ): Promise<EngineMessage[]> {
    const clean = sanitizeMessageHistory(rawMessages);
    // Find the last N message indices containing media (images or PDFs).
    const mediaIndices: number[] = [];
    for (const [i, m] of clean.entries()) {
      if (
        (m.role === "user" && ((m.images?.length ?? 0) > 0 || (supportsNativePdf && (m.documents?.length ?? 0) > 0))) ||
        (m.role === "tool" && (m.images?.length ?? 0) > 0)
      ) {
        mediaIndices.push(i);
      }
    }
    const activeMediaSet = new Set(mediaIndices.slice(-MAX_RECENT_MEDIA_TURNS));

    const out: EngineMessage[] = [];
    for (const [i, m] of clean.entries()) {
      if (m.role === "user") {
        if (!activeMediaSet.has(i)) {
          out.push({
            role: "user",
            text: m.text,
            ...(m.isCompactionSummary ? { isCompactionSummary: true } : {}),
            timestamp: m.timestamp,
            ...(m.turnIndex !== undefined ? { turnIndex: m.turnIndex } : {}),
          });
          continue;
        }
        const [hydratedImages, hydratedDocs] = await Promise.all([
          Promise.all(
            (m.images ?? []).map(async (img): Promise<EngineImagePart | null> => {
              if (img.base64) return img;
              if (!img.filePath) return null;
              const b64 = await this.#readCachedBase64(img.filePath, MAX_IMAGE_BYTES);
              return b64 ? { ...img, base64: b64 } : null;
            }),
          ).then((arr) => arr.filter((x): x is EngineImagePart => x !== null)),
          supportsNativePdf
            ? Promise.all(
                (m.documents ?? []).map(async (doc): Promise<EngineDocumentPart | null> => {
                  if (doc.base64) return doc;
                  if (!doc.filePath) return null;
                  const b64 = await this.#readCachedBase64(doc.filePath, MAX_NATIVE_PDF_BYTES);
                  return b64 ? { ...doc, base64: b64 } : null;
                }),
              ).then((arr) => arr.filter((x): x is EngineDocumentPart => x !== null))
            : Promise.resolve([] as EngineDocumentPart[]),
        ]);
        out.push({
          ...m,
          images: hydratedImages.length > 0 ? hydratedImages : undefined,
          documents: hydratedDocs.length > 0 ? hydratedDocs : undefined,
        });
      } else if (m.role === "tool") {
        if (!activeMediaSet.has(i) || !m.images?.length) {
          out.push({
            role: "tool",
            toolCallId: m.toolCallId,
            name: m.name,
            content: m.content,
            ...(m.isError !== undefined ? { isError: m.isError } : {}),
            timestamp: m.timestamp,
            ...(m.turnIndex !== undefined ? { turnIndex: m.turnIndex } : {}),
          });
          continue;
        }
        const hydratedImages = (
          await Promise.all(
            m.images.map(async (img): Promise<EngineImagePart | null> => {
              if (img.base64) return img;
              if (!img.filePath) return null;
              const b64 = await this.#readCachedBase64(img.filePath, MAX_IMAGE_BYTES);
              return b64 ? { ...img, base64: b64 } : null;
            }),
          )
        ).filter((x): x is EngineImagePart => x !== null);
        out.push({
          ...m,
          images: hydratedImages.length > 0 ? hydratedImages : undefined,
        });
      } else {
        out.push(m);
      }
    }
    return out;
  }

  async #appendMessage(message: EngineMessage): Promise<void> {
    this.#messages.push(message);
    this.#allMessageCount += 1;
    await this.#store.append(this.#sessionId, message);
  }

  async #closeDanglingToolCalls(
    turnNo: number,
    toolCalls: readonly EngineToolCall[],
    completedIds: ReadonlySet<string>,
    reason: string,
  ): Promise<void> {
    for (const tc of toolCalls) {
      if (completedIds.has(tc.id)) continue;
      await this.#appendMessage({
        role: "tool",
        toolCallId: tc.id,
        name: tc.name,
        content: reason,
        isError: true,
        timestamp: Date.now(),
        turnIndex: turnNo,
      });
    }
  }

  async send(input: TurnInput): Promise<void> {
    if (this.#closed) throw new AgentFailure("transport_lost", "Built-in engine session is closed", true);
    if (this.#turnActive || this.#compacting)
      throw new AgentFailure("protocol_error", "Previous built-in engine turn or compaction has not finished");
    this.#turnActive = true;
    this.#steeredInputs = [];
    const controller = new AbortController();
    this.#abortController = controller;

    let turnIndex: number;
    let blockedByHook: string | null = null;
    try {
      this.#registerAttachments(input.attachments);
      const images = this.#collectImageRefs(input);
      const documents = this.#collectPdfRefs(input);

      let promptHookSuffix = "";
      if (this.#hookRunner.hasEvent("on-prompt")) {
        const hookRes = await this.#hookRunner.run("on-prompt", { prompt: input.text }, { signal: controller.signal });
        if (hookRes.blocked) {
          blockedByHook = hookRes.blockReason ?? "Blocked by Library Hook.";
        } else if (hookRes.contextNotes.length > 0) {
          promptHookSuffix = `\n\n${hookRes.contextNotes.join("\n\n")}`;
        }
      }

      turnIndex = ++this.#turnCounter;
      const userMsg: EngineMessage = {
        role: "user",
        text: `${formatMentionsForEngine(input, this.#options.library)}${promptHookSuffix}`,
        ...(images.length > 0 ? { images } : {}),
        ...(documents.length > 0 ? { documents } : {}),
        timestamp: Date.now(),
        turnIndex,
      };
      await this.#appendMessage(userMsg);
    } catch (error) {
      this.#turnActive = false;
      this.#abortController = null;
      throw error;
    }

    this.#queue.push({ type: "turn.nativeAnchor", nativeTurnId: String(turnIndex) });
    if (blockedByHook !== null) {
      const key = `t${turnIndex}-hook-block`;
      this.#queue.push({ type: "text.delta", key, delta: blockedByHook });
      this.#queue.push({ type: "text.done", key, text: blockedByHook });
      await this.#appendMessage({
        role: "assistant",
        text: blockedByHook,
        timestamp: Date.now(),
        turnIndex,
      });
      this.#turnActive = false;
      this.#abortController = null;
      this.#queue.push({ type: "turn.done", status: "completed", message: blockedByHook });
      return;
    }

    void this.#runTurn(turnIndex, controller.signal);
  }

  #isGrantedForSession(toolName: string, args: Record<string, unknown>): boolean {
    const grant = computePermissionGrant(toolName, args, this.#options.cwd, this.#env);
    return grant !== null && this.#allowedGrants.has(grant.key);
  }

  async #requestPermission(
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
    subagentTitle?: string,
  ): Promise<"allow" | "deny" | "cancel"> {
    const requestId = `eng-perm-${randomUUID()}`;
    const grant = computePermissionGrant(toolName, args, this.#options.cwd, this.#env);
    const baseTitle = engineToolTitle(toolName, args);
    const title = subagentTitle ? `[Subagent: ${subagentTitle}] ${baseTitle}` : baseTitle;
    const detail = JSON.stringify(args, null, 2);
    const paths: string[] = [];
    for (const k of ["path", "output_path", "source", "destination", "cwd"] as const) {
      const v = args[k];
      if (typeof v === "string" && v.trim()) paths.push(resolve(this.#options.cwd, v.trim()));
    }
    const command =
      typeof args.command === "string"
        ? args.command
        : toolName === "run_python" && typeof args.code === "string" && args.code.trim()
          ? args.code.trim()
          : null;
    const riskView = classifyApprovalRisk({
      title: baseTitle,
      detail,
      toolKind: engineToolKind(toolName),
      command,
      cwd: this.#options.cwd,
      ...(paths.length > 0 || (toolName !== "run_command" && toolName !== "run_python") ? { paths } : {}),
    });

    const options: PermissionOption[] = [{ id: "allow", label: "Allow once", kind: "allow_once" }];
    if (grant) {
      options.push({ id: "allow_session", label: grant.label, kind: "allow_always" });
    }
    options.push(
      { id: "deny", label: "Deny", kind: "reject_once" },
      { id: "deny_stop", label: "Deny and stop turn", kind: "reject_once" },
    );

    return new Promise((resolveDecision) => {
      this.#pendingPermissions.set(requestId, {
        toolName,
        args,
        resolve: (answer) => {
          if (!answer || answer.kind !== "permission") return resolveDecision("cancel");
          if (answer.optionId === "allow_session") {
            if (grant) this.#allowedGrants.add(grant.key);
            return resolveDecision("allow");
          }
          if (answer.optionId === "allow") return resolveDecision("allow");
          if (answer.optionId === "deny_stop") return resolveDecision("cancel");
          resolveDecision("deny");
        },
      });
      this.#queue.push({
        type: "permission.requested",
        requestId,
        toolCallId,
        title,
        detail,
        riskView,
        options,
      });
    });
  }

  async #executeAskUser(args: Record<string, unknown>): Promise<BuiltinToolResult> {
    const rawList = Array.isArray(args.questions) ? args.questions : [];
    const questions: QuestionSpec[] = [];
    for (let i = 0; i < rawList.length; i++) {
      const item = rawList[i];
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const prompt = typeof rec.prompt === "string" ? rec.prompt.trim() : "";
      if (!prompt) continue;
      const rawOpts = Array.isArray(rec.options) ? rec.options : [];
      const options = rawOpts
        .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
        .map((o) => ({
          label: String(o.label ?? "").trim(),
          description: typeof o.description === "string" && o.description.trim() ? o.description.trim() : null,
        }))
        .filter((o) => Boolean(o.label));
      questions.push({
        id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `q${i + 1}`,
        header: typeof rec.header === "string" && rec.header.trim() ? rec.header.trim() : null,
        prompt,
        options,
        multiSelect: rec.multi_select === true,
        allowOther: rec.allow_other !== false,
      });
    }

    if (questions.length === 0) {
      return {
        output: "ask_user requires at least one question with a non-empty prompt.",
        isError: true,
        exitCode: null,
        diffs: null,
        locations: [],
      };
    }

    const requestId = `eng-q-${randomUUID()}`;
    const answer = await new Promise<RequestAnswer | null>((resolveAnswer) => {
      this.#pendingQuestions.set(requestId, resolveAnswer);
      this.#queue.push({
        type: "question.requested",
        requestId,
        skipPolicy: "individual",
        questions,
      });
    });

    if (!answer || answer.kind !== "question") {
      return {
        output: "User cancelled the question prompt.",
        isError: true,
        exitCode: null,
        diffs: null,
        locations: [],
      };
    }

    const answers = answer.answers;
    if (answers === null) {
      return { output: "The user skipped this request.", isError: false, exitCode: null, diffs: null, locations: [] };
    }
    const lines = questions.map((q) => {
      const vals = answers[q.id] ?? [];
      return `${q.header ?? q.id} (${q.prompt}): ${vals.length > 0 ? vals.join(", ") : "(no answer)"}`;
    });
    return {
      output: `User answered:\n${lines.join("\n")}`,
      isError: false,
      exitCode: null,
      diffs: null,
      locations: [],
    };
  }

  #executeLoadSkill(args: Record<string, unknown>): BuiltinToolResult {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    const reference = typeof args.reference === "string" ? args.reference.trim() : "";
    const skills = this.#options.library?.skills ?? [];
    if (!name) {
      return {
        output: `load_skill requires a skill name. Available skills: ${skills.map((s) => s.name).join(", ") || "(none)"}`,
        isError: true,
        exitCode: null,
        diffs: null,
        locations: [],
      };
    }
    if (name === "ramulus-env") {
      const builtins = skills.filter((s) => s.source === "builtin" && s.disableModelInvocation !== true);
      if (builtins.length > 0) {
        const lines = [
          "# Ramulus Environment Skills Index (`ramulus-env`)",
          "",
          ...buildEngineCapabilityRoutingLines(builtins),
          "",
          "Use `load_skill` for the matching guide. Reuse guidance already read. Request a named `reference` only when its condition applies. Keep required checks and approvals.",
          ...builtins.map((s) => {
            const refKeys = Object.keys(s.references ?? {}).sort();
            const refSuffix = refKeys.length > 0 ? ` [references: ${refKeys.join(", ")}]` : "";
            return `- \`${s.name}\`: ${s.description.replace(/\s+/g, " ").trim()}${refSuffix}`;
          }),
        ];
        return {
          output: lines.join("\n"),
          isError: false,
          exitCode: null,
          diffs: null,
          locations: [],
        };
      }
    }
    const skill = skills.find((s) => s.name === name);
    if (!skill) {
      return {
        output: `Skill "${name}" is not adopted in this session. Available skills: ${skills.map((s) => s.name).join(", ") || "(none)"}`,
        isError: true,
        exitCode: null,
        diffs: null,
        locations: [],
      };
    }
    if (reference) {
      const body = skill.references?.[reference];
      if (!body) {
        const availableRefs = Object.keys(skill.references ?? {});
        return {
          output: `Reference "${reference}" not found in skill "${name}". Available references: ${availableRefs.join(", ") || "(none)"}`,
          isError: true,
          exitCode: null,
          diffs: null,
          locations: [],
        };
      }
      return {
        output: `# Skill Reference: ${skill.name}/${reference}\n\n${body}`,
        isError: false,
        exitCode: null,
        diffs: null,
        locations: [],
      };
    }
    const refKeys = Object.keys(skill.references ?? {});
    const refFooter = refKeys.length > 0 ? `\n\nAvailable references: ${refKeys.join(", ")}` : "";
    return {
      output: `# Skill: ${skill.name}\n${skill.description}\n\n${skill.text}${refFooter}`,
      isError: false,
      exitCode: null,
      diffs: null,
      locations: [],
    };
  }

  #buildToolDefinitions(mcpToolDefs: EngineToolDefinition[]): EngineToolDefinition[] {
    const tools: EngineToolDefinition[] = [...BUILTIN_TOOL_DEFINITIONS];
    if (hasDirectComputerContext(this.#env, this.#directComputerTransport)) {
      tools.push(COMPUTER_ACTION_TOOL_DEFINITION);
    }
    const ramulusTools = ramulusToolsForSession(this.#env, this.#mode);
    if (ramulusTools.length > 0) {
      tools.push(...ramulusTools);
    }
    if ((this.#options.library?.skills?.length ?? 0) > 0) {
      tools.push(LOAD_SKILL_TOOL_DEFINITION);
    }
    if (this.#mcpPool.listServerNames().length > 0) {
      tools.push(...MCP_RESOURCE_TOOL_DEFINITIONS);
    }
    tools.push(...mcpToolDefs);
    return tools;
  }

  #emitUsage(
    model: string,
    usage: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      costUsd?: number | null | undefined;
    },
    opts?: { isSubagent?: boolean },
  ): void {
    if (usage.inputTokens <= 0 && usage.outputTokens <= 0) return;
    if (opts?.isSubagent) {
      // Subagent turns have their own isolated prompt context; report token/cost usage as `scope: "turn"`
      // while preserving the parent's context-window occupancy gauge and contextWindow.
      this.#queue.push({
        type: "usage",
        scope: "turn",
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        ...(usage.cacheReadTokens > 0 ? { cacheReadTokens: usage.cacheReadTokens } : {}),
        ...(usage.cacheWriteTokens > 0 ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
        contextTokens: this.#lastReportedInputTokens > 0 ? this.#lastReportedInputTokens : null,
        contextWindow: null,
        ...(usage.costUsd !== undefined && usage.costUsd !== null ? { costUsd: usage.costUsd } : {}),
      });
      return;
    }
    this.#queue.push({
      type: "usage",
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(usage.cacheReadTokens > 0 ? { cacheReadTokens: usage.cacheReadTokens } : {}),
      ...(usage.cacheWriteTokens > 0 ? { cacheWriteTokens: usage.cacheWriteTokens } : {}),
      contextWindow: estimateContextWindow(model),
      ...(usage.costUsd !== undefined && usage.costUsd !== null ? { costUsd: usage.costUsd } : {}),
    });
  }

  async #flushSteeredInputs(turnNo: number): Promise<boolean> {
    if (this.#steeredInputs.length === 0) return false;
    while (this.#steeredInputs.length > 0) {
      const steered = this.#steeredInputs.shift();
      if (!steered) break;
      this.#registerAttachments(steered.attachments);
      const sImages = this.#collectImageRefs(steered);
      const sDocs = this.#collectPdfRefs(steered);
      const storedSteerMsg: EngineMessage = {
        role: "user",
        text: formatMentionsForEngine(steered, this.#options.library),
        ...(sImages.length > 0 ? { images: sImages } : {}),
        ...(sDocs.length > 0 ? { documents: sDocs } : {}),
        timestamp: Date.now(),
        turnIndex: turnNo,
      };
      await this.#appendMessage(storedSteerMsg);
    }
    return true;
  }

  async #runTurn(turnNo: number, signal: AbortSignal): Promise<void> {
    let finalStatus: "completed" | "interrupted" | "failed" = "completed";
    let activeToolCalls: EngineToolCall[] | null = null;
    const completedToolIds = new Set<string>();

    try {
      const providers = await this.#resolveProviders(this.#env);
      const target = resolveModelTarget(this.#modelSelection.model, providers);
      const supportsNativePdf = target.provider.kind === "anthropic" || target.provider.kind === "gemini";
      const contextWindow = estimateContextWindow(target.model);

      const systemPrompt = buildSystemPrompt(this.#options, {
        mcpInstructions: this.#mcpPool.listServerInstructions(),
        degradedMcpServers: this.#degradedMcpServers,
        hookNotes: this.#sessionHookNotes,
      });
      const mcpToolDefs = this.#mcpPool.listTools().map((t) => ({
        name: t.qualifiedName,
        description: `[MCP ${t.serverName}] ${t.definition.description}`,
        inputSchema: t.definition.inputSchema,
      }));
      const allTools = this.#buildToolDefinitions(mcpToolDefs);

      let maxTokenContinuations = 0;
      let contextOverflowCompacted = false;
      this.#turnSubagentSpawns = 0;

      for (let step = 0; step < MAX_TOOL_STEPS; step++) {
        if (signal.aborted) {
          finalStatus = "interrupted";
          this.#turnActive = false;
          this.#queue.push({ type: "turn.done", status: "interrupted", message: null });
          return;
        }

        await this.#flushSteeredInputs(turnNo);

        // Proactive auto-compaction before hitting the context window ceiling.
        const estimatedTokens = Math.max(
          this.#lastReportedInputTokens,
          estimateMessagesTokens(systemPrompt, this.#messages),
        );
        if (estimatedTokens > contextWindow * AUTO_COMPACT_THRESHOLD_RATIO) {
          await this.#performCompaction(undefined, signal).catch(() => undefined);
        }

        const textKey = `t${turnNo}-s${step}-text`;
        const reasoningKey = `t${turnNo}-s${step}-reason`;
        let emittedText = false;
        let emittedReasoning = false;

        const callModel = async (toolsForStep: EngineToolDefinition[]) => {
          const providerMessages = await this.#prepareProviderMessages(this.#messages, supportsNativePdf);
          return streamProviderTurn({
            provider: target.provider,
            model: target.model,
            effort: this.#modelSelection.effort,
            systemPrompt,
            messages: providerMessages,
            tools: toolsForStep,
            signal,
            fetch: this.#fetch,
            idleTimeoutMs: this.#streamIdleTimeoutMs,
            maxRetries: this.#maxRetries,
            onTextDelta: (delta) => {
              emittedText = true;
              this.#queue.push({ type: "text.delta", key: textKey, delta });
            },
            onReasoningDelta: (delta) => {
              emittedReasoning = true;
              this.#queue.push({ type: "reasoning.delta", key: reasoningKey, delta });
            },
            onRetry: (info) => {
              this.#queue.push({
                type: "status.notice",
                level: "retry",
                message: info.message,
                code: info.code ?? null,
                attempt: info.attempt,
                maxAttempts: info.maxAttempts,
                retryDelayMs: info.delayMs,
              });
            },
          });
        };

        let result: Awaited<ReturnType<typeof callModel>>;
        try {
          result = await callModel(allTools);
        } catch (err) {
          if (!signal.aborted && !contextOverflowCompacted && !emittedText && isContextLengthFailure(err)) {
            contextOverflowCompacted = true;
            const didCompact = await this.#performCompaction(undefined, signal).catch(() => false);
            if (didCompact) {
              result = await callModel(allTools);
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }

        if (emittedReasoning) this.#queue.push({ type: "reasoning.done", key: reasoningKey, text: result.reasoning });
        if (emittedText) this.#queue.push({ type: "text.done", key: textKey, text: result.text });

        if (result.usage.inputTokens > 0) {
          this.#lastReportedInputTokens = result.usage.inputTokens;
        }
        this.#emitUsage(target.model, result.usage);

        const assistantMsg: EngineMessage = {
          role: "assistant",
          text: result.text,
          ...(result.reasoning ? { reasoning: result.reasoning } : {}),
          ...(result.reasoningSignature ? { reasoningSignature: result.reasoningSignature } : {}),
          ...(result.toolCalls.length > 0 ? { toolCalls: result.toolCalls } : {}),
          timestamp: Date.now(),
          turnIndex: turnNo,
        };
        await this.#appendMessage(assistantMsg);

        if (result.toolCalls.length === 0) {
          // Check if user steered mid-stream while the final text response was generating.
          if (await this.#flushSteeredInputs(turnNo)) {
            continue;
          }
          // Auto-continue once seamlessly if prose was cut off by max_tokens.
          if (result.stopReason === "max_tokens" && maxTokenContinuations < 1 && !signal.aborted) {
            maxTokenContinuations += 1;
            await this.#appendMessage({
              role: "user",
              text: "Continue from where your previous response was cut off due to token limit.",
              timestamp: Date.now(),
              turnIndex: turnNo,
            });
            continue;
          }
          finalStatus = "completed";
          this.#turnActive = false;
          this.#queue.push({ type: "turn.done", status: "completed", message: null });
          return;
        }

        // Phase 1: Parse arguments, emit tool.started, check permissions & before-tool hooks sequentially
        activeToolCalls = result.toolCalls;
        completedToolIds.clear();

        type PlannedToolCall =
          | { tc: EngineToolCall; status: "immediate"; result: BuiltinToolResult }
          | { tc: EngineToolCall; status: "run"; args: Record<string, unknown> };

        const planned: PlannedToolCall[] = [];
        let cancelledByUser = false;

        for (const tc of result.toolCalls) {
          if (signal.aborted) {
            cancelledByUser = true;
            break;
          }

          let parsedArgs: Record<string, unknown> | null = null;
          let parseError: string | null = null;
          try {
            const raw: unknown = JSON.parse(tc.argumentsJson || "{}");
            if (raw && typeof raw === "object" && !Array.isArray(raw)) {
              parsedArgs = raw as Record<string, unknown>;
            } else {
              parseError = "Tool arguments must be a JSON object.";
            }
          } catch (err) {
            parseError = err instanceof Error ? err.message : String(err);
          }

          const safeArgs = parsedArgs ?? {};
          const startedLocations =
            typeof safeArgs.path === "string"
              ? [{ path: safeArgs.path, line: null }]
              : typeof safeArgs.output_path === "string"
                ? [{ path: safeArgs.output_path, line: null }]
                : typeof safeArgs.source === "string"
                  ? [{ path: safeArgs.source, line: null }]
                  : [];

          this.#queue.push({
            type: "tool.started",
            callId: tc.id,
            toolKind: engineToolKind(tc.name),
            title: engineToolTitle(tc.name, safeArgs),
            input: safeArgs,
            locations: startedLocations,
          });

          if (parseError !== null) {
            planned.push({
              tc,
              status: "immediate",
              result: {
                output: `Invalid JSON arguments for tool "${tc.name}": ${parseError}. Please retry with valid JSON.`,
                isError: true,
                exitCode: null,
                diffs: null,
                locations: [],
              },
            });
            continue;
          }

          if (this.#mode === "read-only" && toolBlockedInReadOnly(tc.name, safeArgs)) {
            planned.push({
              tc,
              status: "immediate",
              result: {
                output: `Tool "${tc.name}" is disabled in read-only permission mode.`,
                isError: true,
                exitCode: null,
                diffs: null,
                locations: [],
              },
            });
            continue;
          }

          const needsApproval =
            !this.#isGrantedForSession(tc.name, safeArgs) &&
            toolRequiresPermission(tc.name, safeArgs, this.#options.cwd, this.#mode, this.#env);

          if (needsApproval) {
            const decision = await this.#requestPermission(tc.id, tc.name, safeArgs);
            if (decision === "cancel") {
              this.#queue.push({
                type: "tool.done",
                callId: tc.id,
                status: "failed",
                output: "Cancelled by user",
                exitCode: null,
                diffs: null,
              });
              cancelledByUser = true;
              break;
            }
            if (decision === "deny") {
              planned.push({
                tc,
                status: "immediate",
                result: {
                  output: "The user denied permission for this tool call.",
                  isError: true,
                  exitCode: null,
                  diffs: null,
                  locations: [],
                },
              });
              continue;
            }
          }

          if (this.#hookRunner.hasEvent("before-tool")) {
            const hookRes = await this.#hookRunner.run(
              "before-tool",
              { tool_name: tc.name, tool_input: safeArgs },
              { toolName: tc.name, signal },
            );
            if (hookRes.blocked) {
              planned.push({
                tc,
                status: "immediate",
                result: {
                  output: hookRes.blockReason ?? `Tool "${tc.name}" blocked by Library Hook.`,
                  isError: true,
                  exitCode: null,
                  diffs: null,
                  locations: [],
                },
              });
              continue;
            }
          }

          planned.push({ tc, status: "run", args: safeArgs });
        }

        if (cancelledByUser || signal.aborted) {
          await this.#closeDanglingToolCalls(
            turnNo,
            result.toolCalls,
            completedToolIds,
            "Tool call cancelled by user.",
          );
          activeToolCalls = null;
          finalStatus = "interrupted";
          this.#turnActive = false;
          this.#queue.push({ type: "turn.done", status: "interrupted", message: null });
          return;
        }

        // Phase 2: Execute planned tool calls — consecutive parallel-safe calls run concurrently (bounded),
        // while mutating / interactive / stateful calls remain strictly serialized.
        const executePlanned = async (item: PlannedToolCall): Promise<BuiltinToolResult> => {
          if (item.status === "immediate") return item.result;
          const { tc, args } = item;
          if (signal.aborted) {
            return {
              output: "Tool call interrupted.",
              isError: true,
              exitCode: null,
              diffs: null,
              locations: [],
            };
          }
          let res: BuiltinToolResult;
          if (tc.name === "spawn_subagent") {
            res = await this.#runSubagent({
              callId: tc.id,
              args,
              parentSubagentId: null,
              depth: 0,
              providers,
              baseTarget: target,
              mcpToolDefs,
              signal,
            });
          } else if (tc.name === "ask_user") {
            res = await this.#executeAskUser(args);
          } else if (tc.name === "load_skill") {
            res = this.#executeLoadSkill(args);
          } else {
            res = await executeEngineTool(tc.name, args, {
              cwd: this.#options.cwd,
              env: this.#env,
              mcpPool: this.#mcpPool,
              signal,
              sessionId: this.#sessionId,
              permissionMode: this.#mode,
              writableRoots: this.#options.writableRoots,
              providers,
              activeProvider: target.provider,
              attachments: [...this.#sessionAttachments.values()],
              onBeforeMutateFile: this.#onBeforeMutateFile,
              onPublishGenui: this.#onPublishGenui,
              directComputerTransport: this.#directComputerTransport,
              onOutputDelta: (delta) => {
                this.#queue.push({
                  type: "tool.updated",
                  callId: tc.id,
                  title: null,
                  outputDelta: delta,
                  diffs: null,
                });
                return this.#queue.drain;
              },
              fetch: this.#fetch,
            });
          }

          if (this.#hookRunner.hasEvent("after-tool") && !signal.aborted) {
            const afterHook = await this.#hookRunner.run(
              "after-tool",
              {
                tool_name: tc.name,
                tool_input: args,
                tool_response: { ok: !res.isError, exitCode: res.exitCode, output: res.output.slice(0, 4_000) },
              },
              { toolName: tc.name, signal },
            );
            if (afterHook.contextNotes.length > 0) {
              res = {
                ...res,
                output: `${res.output}\n\n${afterHook.contextNotes.join("\n")}`,
              };
            }
          }
          return res;
        };

        const resultsByIndex = new Array<BuiltinToolResult>(planned.length);
        let cursor = 0;
        while (cursor < planned.length) {
          const cur = planned[cursor];
          if (!cur) break;
          if (cur.status === "run" && isToolParallelSafe(cur.tc.name)) {
            let end = cursor + 1;
            while (end < planned.length) {
              const next = planned[end];
              if (!next || next.status !== "run" || !isToolParallelSafe(next.tc.name)) break;
              end += 1;
            }
            const batch = planned.slice(cursor, end);
            const batchResults = await mapWithConcurrency(batch, MAX_PARALLEL_TOOLS, (entry) => executePlanned(entry));
            for (const [k, batchRes] of batchResults.entries()) {
              resultsByIndex[cursor + k] = batchRes;
            }
            cursor = end;
          } else {
            resultsByIndex[cursor] = await executePlanned(cur);
            cursor += 1;
          }
        }

        // Phase 3: Emit tool.done & persist tool messages in exact original toolCalls order
        for (const [idx, entry] of planned.entries()) {
          const tc = entry.tc;
          const toolRes = resultsByIndex[idx];
          if (!toolRes) continue;
          if (toolRes.planEntries) {
            this.#queue.push({ type: "plan.updated", entries: toolRes.planEntries });
          }
          this.#queue.push({
            type: "tool.done",
            callId: tc.id,
            status: toolRes.isError ? "failed" : "completed",
            output: toolRes.output,
            exitCode: toolRes.exitCode,
            diffs: toolRes.diffs,
          });
          await this.#appendMessage({
            role: "tool",
            toolCallId: tc.id,
            name: tc.name,
            content: toolRes.output,
            isError: toolRes.isError,
            ...(toolRes.images?.length ? { images: toolRes.images } : {}),
            timestamp: Date.now(),
            turnIndex: turnNo,
          });
          completedToolIds.add(tc.id);
        }
        activeToolCalls = null;
      }

      // Reached MAX_TOOL_STEPS: perform one final tool-less wrap-up call so the user gets a coherent summary.
      if (!signal.aborted) {
        await this.#appendMessage({
          role: "user",
          text: "[System notice: Maximum tool steps reached for this turn. Summarize what you completed, key results, and any remaining next steps clearly without calling more tools.]",
          timestamp: Date.now(),
          turnIndex: turnNo,
        });
        const wrapKey = `t${turnNo}-wrap-text`;
        let emittedWrap = false;
        const wrapMessages = await this.#prepareProviderMessages(this.#messages, supportsNativePdf);
        const wrapRes = await streamProviderTurn({
          provider: target.provider,
          model: target.model,
          effort: null,
          systemPrompt,
          messages: wrapMessages,
          tools: [],
          signal,
          fetch: this.#fetch,
          idleTimeoutMs: this.#streamIdleTimeoutMs,
          maxRetries: this.#maxRetries,
          onTextDelta: (delta) => {
            emittedWrap = true;
            this.#queue.push({ type: "text.delta", key: wrapKey, delta });
          },
          onReasoningDelta: () => {},
        }).catch(() => null);
        if (wrapRes) {
          if (emittedWrap) this.#queue.push({ type: "text.done", key: wrapKey, text: wrapRes.text });
          if (wrapRes.usage.inputTokens > 0) {
            this.#lastReportedInputTokens = wrapRes.usage.inputTokens;
          }
          this.#emitUsage(target.model, wrapRes.usage);
          await this.#appendMessage({
            role: "assistant",
            text: wrapRes.text,
            timestamp: Date.now(),
            turnIndex: turnNo,
          });
        }
      }

      finalStatus = signal.aborted ? "interrupted" : "completed";
      this.#turnActive = false;
      this.#queue.push({
        type: "turn.done",
        status: finalStatus,
        message: finalStatus === "completed" ? "Reached maximum tool steps for this turn" : null,
      });
    } catch (error) {
      if (activeToolCalls) {
        await this.#closeDanglingToolCalls(
          turnNo,
          activeToolCalls,
          completedToolIds,
          signal.aborted ? "Tool call interrupted." : "Tool call aborted due to turn error.",
        ).catch(() => undefined);
      }
      this.#turnActive = false;
      if (signal.aborted) {
        finalStatus = "interrupted";
        this.#queue.push({ type: "turn.done", status: "interrupted", message: null });
        return;
      }
      finalStatus = "failed";
      if (error instanceof AgentFailure) {
        this.#queue.push(error.toEvent());
        return;
      }
      const unwrapped = unwrapErrorPayload(error);
      const rawMessage = unwrapped.message || (error instanceof Error ? error.message : String(error));
      const code = classifyAgentFailure(rawMessage, "internal", {
        statusCode: unwrapped.statusCode,
        nativeCode: unwrapped.nativeCode,
      });
      const failure = new AgentFailure(code, rawMessage, isRetryableAgentErrorCode(code), {
        ...(unwrapped.detail ? { detail: unwrapped.detail } : {}),
        ...(unwrapped.nativeCode ? { nativeCode: unwrapped.nativeCode } : {}),
        ...(unwrapped.retryAfterSec !== null ? { retryAfterSec: unwrapped.retryAfterSec } : {}),
      });
      this.#queue.push(failure.toEvent());
    } finally {
      this.#abortController = null;
      if (this.#hookRunner.hasEvent("turn-end") && !this.#closed) {
        await this.#hookRunner.run("turn-end", { status: finalStatus, stop_hook_active: false }).catch(() => undefined);
      }
    }
  }

  async #runSubagent(params: {
    callId: string;
    args: Record<string, unknown>;
    parentSubagentId: string | null;
    depth: number;
    providers: EngineProviderConfig[];
    baseTarget: { provider: EngineProviderConfig; model: string };
    mcpToolDefs: EngineToolDefinition[];
    signal: AbortSignal;
  }): Promise<BuiltinToolResult> {
    const { callId, args, parentSubagentId, depth, providers, baseTarget, mcpToolDefs, signal } = params;
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) {
      return {
        output: "spawn_subagent requires a non-empty prompt.",
        isError: true,
        exitCode: null,
        diffs: null,
        locations: [],
      };
    }
    if (depth >= MAX_SUBAGENT_DEPTH) {
      return {
        output: `Maximum native subagent nesting depth (${MAX_SUBAGENT_DEPTH}) reached.`,
        isError: true,
        exitCode: null,
        diffs: null,
        locations: [],
      };
    }
    if (this.#turnSubagentSpawns >= MAX_SUBAGENTS_PER_TURN) {
      return {
        output: `Maximum native subagent budget (${MAX_SUBAGENTS_PER_TURN} per turn) reached.`,
        isError: true,
        exitCode: null,
        diffs: null,
        locations: [],
      };
    }
    this.#turnSubagentSpawns += 1;

    const rawTimeoutSec =
      typeof args.timeout_sec === "number" && Number.isFinite(args.timeout_sec) ? args.timeout_sec : null;
    const timeoutMs =
      rawTimeoutSec !== null
        ? Math.min(MAX_SUBAGENT_TIMEOUT_MS, Math.max(MIN_SUBAGENT_TIMEOUT_MS, Math.round(rawTimeoutSec * 1_000)))
        : DEFAULT_SUBAGENT_TIMEOUT_MS;
    const childAbort = new AbortController();
    let timedOut = false;
    const onParentAbort = () => childAbort.abort(signal.reason);
    if (signal.aborted) {
      childAbort.abort(signal.reason);
    } else {
      signal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      childAbort.abort(new Error(`Subagent timed out after ${Math.round(timeoutMs / 1_000)}s`));
    }, timeoutMs);
    timeoutHandle.unref?.();
    const childSignal = childAbort.signal;

    const requestedRole = typeof args.role === "string" && args.role.trim() ? args.role.trim() : null;
    const roleDef = requestedRole
      ? (this.#options.library?.subagents?.find((s) => s.name === requestedRole) ?? null)
      : null;
    const requestedModel =
      typeof args.model === "string" && args.model.trim() ? args.model.trim() : roleDef?.model?.trim() || null;
    const childTarget = requestedModel ? resolveModelTarget(requestedModel, providers) : baseTarget;
    const childEffort = roleDef?.effort ?? this.#modelSelection.effort;
    const title =
      (typeof args.title === "string" && args.title.trim() ? args.title.trim().slice(0, 80) : "") ||
      roleDef?.name ||
      requestedRole ||
      prompt
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean)
        ?.slice(0, 80) ||
      "Subagent";

    const readOnlyInferred =
      args.read_only === true ||
      (args.read_only !== false &&
        requestedRole !== null &&
        /^(researcher|reviewer|explorer|auditor|analyst|reader)$/i.test(requestedRole));

    const subagentId = callId || `sub-${randomUUID()}`;
    this.#queue.push({
      type: "subagent.started",
      subagentId,
      parentToolCallId: callId,
      ...(parentSubagentId ? { parentSubagentId } : {}),
      title,
      ...(requestedRole ? { role: requestedRole } : {}),
      prompt,
      model: childTarget.model,
    });

    const childSystemParts = [
      `You are a delegated native subagent (${requestedRole ?? "helper"}) working inside workspace: ${this.#options.cwd}.`,
      readOnlyInferred
        ? "You are operating in read-only exploration mode. Investigate thoroughly using read/search tools and return a concise, verified report."
        : "Complete the delegated task thoroughly and return a clear, concise final response.",
    ];
    if (this.#options.library?.instructions?.trim()) {
      childSystemParts.push(this.#options.library.instructions.trim());
    }
    if (roleDef?.text?.trim()) childSystemParts.push(roleDef.text.trim());
    if (roleDef?.skills?.length && this.#options.library?.skills?.length) {
      for (const sName of roleDef.skills) {
        const sk = this.#options.library.skills.find((s) => s.name === sName);
        if (sk) childSystemParts.push(`## Skill: ${sk.name}\n${sk.description}\n\n${sk.text}`);
      }
    }
    const childSystemPrompt = childSystemParts.join("\n\n");

    // Scope tools according to readOnly & roleDef.mcpServers
    const allowedMcpPrefixes = roleDef?.mcpServers?.length
      ? new Set(roleDef.mcpServers.map((s) => `mcp__${s.replace(/[^A-Za-z0-9_]/g, "_")}__`))
      : null;
    const scopedMcpDefs = readOnlyInferred
      ? []
      : allowedMcpPrefixes
        ? mcpToolDefs.filter((t) => [...allowedMcpPrefixes].some((prefix) => t.name.startsWith(prefix)))
        : mcpToolDefs;
    const baseBuiltins = readOnlyInferred
      ? BUILTIN_TOOL_DEFINITIONS.filter((t) => isToolReadOnly(t.name))
      : BUILTIN_TOOL_DEFINITIONS.filter((t) => t.name !== "ask_user" && t.name !== "spawn_subagent");
    const childTools: EngineToolDefinition[] = [
      ...baseBuiltins,
      ...(hasDirectComputerContext(this.#env, this.#directComputerTransport) ? [COMPUTER_ACTION_TOOL_DEFINITION] : []),
      ...((this.#options.library?.skills?.length ?? 0) > 0 ? [LOAD_SKILL_TOOL_DEFINITION] : []),
      ...(depth + 1 < MAX_SUBAGENT_DEPTH ? [SPAWN_SUBAGENT_TOOL_DEFINITION] : []),
      ...scopedMcpDefs,
    ];

    const childMessages: EngineMessage[] = [{ role: "user", text: prompt, timestamp: Date.now() }];
    const seenChildEventCallIds = new Set<string>();
    let lastText = "";
    const supportsNativePdf = childTarget.provider.kind === "anthropic" || childTarget.provider.kind === "gemini";

    try {
      for (let step = 0; step < MAX_SUBAGENT_STEPS; step++) {
        if (childSignal.aborted) {
          const reasonMsg = timedOut
            ? `Subagent timed out after ${Math.round(timeoutMs / 1_000)}s.`
            : "Subagent interrupted.";
          this.#queue.push({
            type: "subagent.done",
            subagentId,
            status: "interrupted",
            summary: timedOut ? compactEngineSummary(reasonMsg) : null,
          });
          return {
            output: reasonMsg,
            isError: true,
            exitCode: null,
            diffs: null,
            locations: [],
          };
        }

        const textKey = `${subagentId}-s${step}-text`;
        const reasoningKey = `${subagentId}-s${step}-reason`;
        let emittedText = false;
        let emittedReasoning = false;

        const providerMessages = await this.#prepareProviderMessages(childMessages, supportsNativePdf);
        const res = await streamProviderTurn({
          provider: childTarget.provider,
          model: childTarget.model,
          effort: childEffort,
          systemPrompt: childSystemPrompt,
          messages: providerMessages,
          tools: childTools,
          signal: childSignal,
          fetch: this.#fetch,
          idleTimeoutMs: this.#streamIdleTimeoutMs,
          maxRetries: this.#maxRetries,
          onTextDelta: (delta) => {
            emittedText = true;
            this.#queue.push({ type: "text.delta", key: textKey, delta, subagentId });
          },
          onReasoningDelta: (delta) => {
            emittedReasoning = true;
            this.#queue.push({ type: "reasoning.delta", key: reasoningKey, delta, subagentId });
          },
        });

        if (emittedReasoning) {
          this.#queue.push({ type: "reasoning.done", key: reasoningKey, text: res.reasoning, subagentId });
        }
        if (emittedText) {
          this.#queue.push({ type: "text.done", key: textKey, text: res.text, subagentId });
        }
        // Roll up subagent token & cost usage into Host telemetry without overwriting parent context gauge.
        this.#emitUsage(childTarget.model, res.usage, { isSubagent: true });

        if (res.text.trim()) lastText = res.text;

        childMessages.push({
          role: "assistant",
          text: res.text,
          ...(res.reasoning ? { reasoning: res.reasoning } : {}),
          ...(res.reasoningSignature ? { reasoningSignature: res.reasoningSignature } : {}),
          ...(res.toolCalls.length > 0 ? { toolCalls: res.toolCalls } : {}),
          timestamp: Date.now(),
        });

        if (res.toolCalls.length === 0) {
          const finalOut = lastText.trim() || "Subagent completed.";
          this.#queue.push({
            type: "subagent.done",
            subagentId,
            status: "completed",
            summary: compactEngineSummary(finalOut),
            output: finalOut,
          });
          return { output: finalOut, isError: false, exitCode: null, diffs: null, locations: [] };
        }

        // Prepare and execute child tool calls (parallel-safe tools run concurrently; collision-free event callIds)
        const childPlanned: Array<{
          tc: EngineToolCall;
          eventCallId: string;
          args: Record<string, unknown>;
          immediate?: BuiltinToolResult;
        }> = [];

        for (const [tcIdx, tc] of res.toolCalls.entries()) {
          const rawEventCallId = tc.id || `${subagentId}-s${step}-${tcIdx}`;
          const eventCallId = seenChildEventCallIds.has(rawEventCallId)
            ? `${rawEventCallId}:s${step}:${tcIdx}`
            : rawEventCallId;
          seenChildEventCallIds.add(eventCallId);
          if (childSignal.aborted) {
            const reasonMsg = timedOut
              ? `Subagent timed out after ${Math.round(timeoutMs / 1_000)}s.`
              : "Subagent interrupted.";
            this.#queue.push({
              type: "subagent.done",
              subagentId,
              status: "interrupted",
              summary: timedOut ? compactEngineSummary(reasonMsg) : null,
            });
            return { output: reasonMsg, isError: true, exitCode: null, diffs: null, locations: [] };
          }
          let parsedChildArgs: Record<string, unknown> = {};
          let parseErr: string | null = null;
          try {
            const raw: unknown = JSON.parse(tc.argumentsJson || "{}");
            if (raw && typeof raw === "object" && !Array.isArray(raw)) {
              parsedChildArgs = raw as Record<string, unknown>;
            } else {
              parseErr = "Tool arguments must be a JSON object.";
            }
          } catch (err) {
            parseErr = err instanceof Error ? err.message : String(err);
          }

          const locs =
            typeof parsedChildArgs.path === "string"
              ? [{ path: parsedChildArgs.path, line: null }]
              : typeof parsedChildArgs.output_path === "string"
                ? [{ path: parsedChildArgs.output_path, line: null }]
                : [];
          this.#queue.push({
            type: "tool.started",
            callId: eventCallId,
            toolKind: engineToolKind(tc.name),
            title: engineToolTitle(tc.name, parsedChildArgs),
            input: parsedChildArgs,
            locations: locs,
            subagentId,
          });

          if (parseErr !== null) {
            childPlanned.push({
              tc,
              eventCallId,
              args: parsedChildArgs,
              immediate: {
                output: `Invalid JSON arguments for tool "${tc.name}": ${parseErr}`,
                isError: true,
                exitCode: null,
                diffs: null,
                locations: [],
              },
            });
            continue;
          }

          if ((readOnlyInferred || this.#mode === "read-only") && toolBlockedInReadOnly(tc.name, parsedChildArgs)) {
            childPlanned.push({
              tc,
              eventCallId,
              args: parsedChildArgs,
              immediate: {
                output: `Tool "${tc.name}" is disabled in read-only permission mode.`,
                isError: true,
                exitCode: null,
                diffs: null,
                locations: [],
              },
            });
            continue;
          }

          const needsApproval =
            !this.#isGrantedForSession(tc.name, parsedChildArgs) &&
            toolRequiresPermission(tc.name, parsedChildArgs, this.#options.cwd, this.#mode, this.#env);
          if (needsApproval) {
            const decision = await this.#requestPermission(eventCallId, tc.name, parsedChildArgs, title);
            if (decision === "cancel") {
              this.#queue.push({
                type: "tool.done",
                callId: eventCallId,
                status: "failed",
                output: "Cancelled by user",
                exitCode: null,
                diffs: null,
                subagentId,
              });
              this.#queue.push({
                type: "subagent.done",
                subagentId,
                status: "interrupted",
                summary: "Cancelled by user",
              });
              return { output: "Cancelled by user", isError: true, exitCode: null, diffs: null, locations: [] };
            }
            if (decision === "deny") {
              childPlanned.push({
                tc,
                eventCallId,
                args: parsedChildArgs,
                immediate: {
                  output: "The user denied permission for this tool call.",
                  isError: true,
                  exitCode: null,
                  diffs: null,
                  locations: [],
                },
              });
              continue;
            }
          }

          if (this.#hookRunner.hasEvent("before-tool")) {
            const hookRes = await this.#hookRunner.run(
              "before-tool",
              { tool_name: tc.name, tool_input: parsedChildArgs, subagent_id: subagentId },
              { toolName: tc.name, signal: childSignal },
            );
            if (hookRes.blocked) {
              childPlanned.push({
                tc,
                eventCallId,
                args: parsedChildArgs,
                immediate: {
                  output: hookRes.blockReason ?? `Tool "${tc.name}" blocked by Library Hook.`,
                  isError: true,
                  exitCode: null,
                  diffs: null,
                  locations: [],
                },
              });
              continue;
            }
          }

          childPlanned.push({ tc, eventCallId, args: parsedChildArgs });
        }

        const runOneChild = async (entry: (typeof childPlanned)[number]): Promise<BuiltinToolResult> => {
          if (entry.immediate) return entry.immediate;
          const { tc, eventCallId, args: cArgs } = entry;
          if (childSignal.aborted) {
            return {
              output: timedOut
                ? `Subagent timed out after ${Math.round(timeoutMs / 1_000)}s.`
                : "Tool call interrupted.",
              isError: true,
              exitCode: null,
              diffs: null,
              locations: [],
            };
          }
          let res: BuiltinToolResult;
          if (tc.name === "spawn_subagent") {
            res = await this.#runSubagent({
              callId: eventCallId,
              args: cArgs,
              parentSubagentId: subagentId,
              depth: depth + 1,
              providers,
              baseTarget: childTarget,
              mcpToolDefs: scopedMcpDefs,
              signal: childSignal,
            });
          } else if (tc.name === "load_skill") {
            res = this.#executeLoadSkill(cArgs);
          } else {
            res = await executeEngineTool(tc.name, cArgs, {
              cwd: this.#options.cwd,
              env: this.#env,
              mcpPool: this.#mcpPool,
              signal: childSignal,
              sessionId: this.#sessionId,
              permissionMode: this.#mode,
              readOnly: readOnlyInferred || this.#mode === "read-only",
              writableRoots: this.#options.writableRoots,
              providers,
              activeProvider: childTarget.provider,
              attachments: [...this.#sessionAttachments.values()],
              onBeforeMutateFile: this.#onBeforeMutateFile,
              onPublishGenui: this.#onPublishGenui,
              directComputerTransport: this.#directComputerTransport,
              onOutputDelta: (delta) => {
                this.#queue.push({
                  type: "tool.updated",
                  callId: eventCallId,
                  title: null,
                  outputDelta: delta,
                  diffs: null,
                  subagentId,
                });
                return this.#queue.drain;
              },
              fetch: this.#fetch,
            });
          }

          if (this.#hookRunner.hasEvent("after-tool") && !childSignal.aborted) {
            const afterHook = await this.#hookRunner.run(
              "after-tool",
              {
                tool_name: tc.name,
                tool_input: cArgs,
                subagent_id: subagentId,
                tool_response: { ok: !res.isError, exitCode: res.exitCode, output: res.output.slice(0, 4_000) },
              },
              { toolName: tc.name, signal: childSignal },
            );
            if (afterHook.contextNotes.length > 0) {
              res = {
                ...res,
                output: `${res.output}\n\n${afterHook.contextNotes.join("\n")}`,
              };
            }
          }
          return res;
        };

        const childResults = new Array<BuiltinToolResult>(childPlanned.length);
        let cCursor = 0;
        while (cCursor < childPlanned.length) {
          const cur = childPlanned[cCursor];
          if (!cur) break;
          if (!cur.immediate && isToolParallelSafe(cur.tc.name)) {
            let end = cCursor + 1;
            while (end < childPlanned.length) {
              const next = childPlanned[end];
              if (!next || next.immediate || !isToolParallelSafe(next.tc.name)) break;
              end += 1;
            }
            const batch = childPlanned.slice(cCursor, end);
            const batchRes = await mapWithConcurrency(batch, MAX_PARALLEL_TOOLS, runOneChild);
            for (const [k, itemRes] of batchRes.entries()) {
              childResults[cCursor + k] = itemRes;
            }
            cCursor = end;
          } else {
            childResults[cCursor] = await runOneChild(cur);
            cCursor += 1;
          }
        }

        for (const [idx, entry] of childPlanned.entries()) {
          const { tc, eventCallId } = entry;
          const childToolRes = childResults[idx];
          if (!childToolRes) continue;
          if (childToolRes.planEntries) {
            this.#queue.push({ type: "plan.updated", entries: childToolRes.planEntries, subagentId });
          }
          this.#queue.push({
            type: "tool.done",
            callId: eventCallId,
            status: childToolRes.isError ? "failed" : "completed",
            output: childToolRes.output,
            exitCode: childToolRes.exitCode,
            diffs: childToolRes.diffs,
            subagentId,
          });
          childMessages.push({
            role: "tool",
            toolCallId: tc.id,
            name: tc.name,
            content: childToolRes.output,
            isError: childToolRes.isError,
            ...(childToolRes.images?.length ? { images: childToolRes.images } : {}),
            timestamp: Date.now(),
          });
        }
      }

      // Final tool-less wrap-up for subagent reaching MAX_SUBAGENT_STEPS
      if (!childSignal.aborted) {
        childMessages.push({
          role: "user",
          text: "[Maximum subagent steps reached. Provide a concise final summary of your findings now without calling tools.]",
          timestamp: Date.now(),
        });
        const wrapMessages = await this.#prepareProviderMessages(childMessages, supportsNativePdf);
        const wrapRes = await streamProviderTurn({
          provider: childTarget.provider,
          model: childTarget.model,
          effort: null,
          systemPrompt: childSystemPrompt,
          messages: wrapMessages,
          tools: [],
          signal: childSignal,
          fetch: this.#fetch,
          idleTimeoutMs: this.#streamIdleTimeoutMs,
          maxRetries: this.#maxRetries,
          onTextDelta: () => {},
          onReasoningDelta: () => {},
        }).catch(() => null);
        if (wrapRes?.text.trim()) {
          lastText = wrapRes.text.trim();
          this.#emitUsage(childTarget.model, wrapRes.usage, { isSubagent: true });
        }
      }

      const finalOut = lastText.trim() || "Subagent reached maximum tool steps.";
      this.#queue.push({
        type: "subagent.done",
        subagentId,
        status: "completed",
        summary: compactEngineSummary(finalOut),
        output: finalOut,
      });
      return { output: finalOut, isError: false, exitCode: null, diffs: null, locations: [] };
    } catch (error) {
      if (childSignal.aborted) {
        const reasonMsg = timedOut
          ? `Subagent timed out after ${Math.round(timeoutMs / 1_000)}s.`
          : "Subagent interrupted.";
        this.#queue.push({
          type: "subagent.done",
          subagentId,
          status: "interrupted",
          summary: timedOut ? compactEngineSummary(reasonMsg) : null,
        });
        return { output: reasonMsg, isError: true, exitCode: null, diffs: null, locations: [] };
      }
      const message = error instanceof Error ? error.message : String(error);
      this.#queue.push({
        type: "subagent.done",
        subagentId,
        status: "failed",
        summary: compactEngineSummary(message),
        output: message,
      });
      return { output: `Subagent failed: ${message}`, isError: true, exitCode: null, diffs: null, locations: [] };
    } finally {
      clearTimeout(timeoutHandle);
      signal.removeEventListener("abort", onParentAbort);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#titleAbortController?.abort();
    this.#titleAbortController = null;
    this.#queue.releaseProducer();
    await this.cancel();
    await this.#mcpPool.closeAll();
    if (this.#ownsDirectComputerTransport) {
      await Promise.resolve(this.#directComputerTransport?.close?.()).catch(() => undefined);
    }
    this.#queue.end();
  }
}

export function createEngineAdapter(options: EngineAdapterOptions): AgentAdapter {
  const store = new EngineSessionStore(options.dataDir);
  const baseEnv = options.env ?? process.env;

  const openSession = async (
    opts: EngineForkOptions,
    resumeId: string | null,
    forkFromId: string | null = null,
  ): Promise<AgentSession> => {
    const env = opts.env ? { ...baseEnv, ...opts.env } : baseEnv;
    let sessionId: string;
    let messages: EngineMessage[] = [];
    let initialTurnIndex = 0;
    let initialAllMessageCount = 0;
    let initialTitle: string | null = null;

    if (forkFromId) {
      const fromTurnIndex = resolveForkTurnIndex(opts);
      let sourceMessages: EngineMessage[] | undefined;
      if (fromTurnIndex === null) {
        sourceMessages = (await store.loadActive(forkFromId))?.messages.map((message) => ({ ...message }));
      } else {
        const existing = await store.load(forkFromId);
        if (existing) sourceMessages = truncateMessagesToTurn(existing.allMessages, fromTurnIndex);
      }
      if (!sourceMessages) {
        throw new AgentFailure("session_expired", `Built-in engine session to fork was not found: ${forkFromId}`);
      }
      messages = sanitizeMessageHistory(sourceMessages);
      initialTurnIndex = deriveMaxTurnIndex(messages);
      initialAllMessageCount = messages.length;
      sessionId = `eng-${randomUUID()}`;
      if (!sessionId || sessionId === forkFromId) {
        throw new AgentFailure("protocol_error", "Built-in engine fork failed to allocate a distinct session ID");
      }
      await store.rewrite(sessionId, opts.cwd, messages);
    } else if (resumeId) {
      const existing = await store.loadActive(resumeId);
      if (!existing) throw new AgentFailure("session_expired", `Built-in engine session not found: ${resumeId}`);
      sessionId = resumeId;
      messages = existing.messages;
      initialTurnIndex = existing.maxTurnIndex;
      initialAllMessageCount = existing.messageCount;
      initialTitle = existing.header.title ?? null;
    } else {
      sessionId = `eng-${randomUUID()}`;
      await store.create(sessionId, opts.cwd);
    }

    const session = new EngineSession(
      sessionId,
      opts,
      env,
      store,
      options.resolveProviders,
      messages,
      initialTurnIndex,
      initialAllMessageCount,
      {
        onBeforeMutateFile: options.onBeforeMutateFile,
        onPublishGenui: options.onPublishGenui,
        directComputerTransport: options.directComputerTransport,
        fetch: options.fetch,
        streamIdleTimeoutMs: options.streamIdleTimeoutMs,
        maxRetries: options.maxRetries,
        initialTitle,
        sessionStartSource: forkFromId ? "fork" : resumeId ? "resume" : "startup",
      },
    );
    await session.open();
    return session;
  };

  return {
    id: ID,
    name: NAME,
    kind: "builtin",
    protocol: "Built-in Direct",
    capabilities: () => engineCapabilities,
    async probe(signal?: AbortSignal, envOverride?: NodeJS.ProcessEnv): Promise<Readiness> {
      const now = Date.now();
      const env = envOverride ? { ...baseEnv, ...envOverride } : baseEnv;
      const providers = await options.resolveProviders(env);
      const effectiveSignal = signal ?? AbortSignal.timeout(8_000);

      if (providers.length === 0) {
        const auth: ExecutorAuthInfo = {
          topology: "multi-provider",
          state: "unauthenticated",
          accounts: [],
          activeAccountId: null,
          canSwitchAccount: false,
          canLogout: false,
          supportsIsolatedProfiles: false,
          methods: engineAuthMethods,
          manualCommand: null,
          lastCheckedAt: now,
        };
        return {
          status: "needs-login",
          version: "builtin",
          binary: null,
          message:
            "No model provider configured. Add an API key or adopt a local gateway (such as Magpie or Ollama) in Settings -> Accounts & Providers.",
          loginCommand: null,
          models: [],
          auth,
        };
      }

      const probeResults = await Promise.all(
        providers.map((p) => probeProviderModels(p, effectiveSignal, options.fetch)),
      );
      const firstHealthyIdx = probeResults.findIndex((r) => !r.authFailed);
      const authFailedResults = probeResults.filter((r) => r.authFailed);
      const authErrors = authFailedResults.map((r) => r.authError).filter((msg): msg is string => Boolean(msg));

      const accounts: AccountSummary[] = providers.map((p, idx) => {
        const failed = probeResults[idx]?.authFailed === true;
        return {
          id: p.id,
          provider: p.provider,
          source: p.source,
          authKind: p.baseUrl.includes("127.0.0.1") || p.baseUrl.includes("localhost") ? "local_model" : "api_key",
          status: failed ? "invalid" : "active",
          email: null,
          displayName: p.label,
          orgOrWorkspace: null,
          plan: null,
          endpoint: p.baseUrl,
          expiresAt: null,
          rateLimits: null,
          isActive: !failed && idx === firstHealthyIdx,
        };
      });

      const authState: ExecutorAuthInfo["state"] =
        firstHealthyIdx === -1 ? "unauthenticated" : authFailedResults.length > 0 ? "partial" : "authenticated";
      const auth: ExecutorAuthInfo = {
        topology: "multi-provider",
        state: authState,
        accounts,
        activeAccountId: firstHealthyIdx >= 0 ? (accounts[firstHealthyIdx]?.id ?? null) : null,
        canSwitchAccount: false,
        canLogout: false,
        supportsIsolatedProfiles: false,
        methods: engineAuthMethods,
        manualCommand: null,
        lastCheckedAt: now,
      };

      if (firstHealthyIdx === -1) {
        return {
          status: "needs-login",
          version: "builtin",
          binary: null,
          message:
            authErrors.join("; ") ||
            "Authentication failed for all configured model providers. Check your API keys in Settings -> Accounts & Providers.",
          loginCommand: null,
          models: [],
          auth,
        };
      }

      const models: ModelOption[] = [];
      const seenModelIds = new Set<string>();
      let assignedDefault = false;
      for (const res of probeResults) {
        if (res.authFailed) continue;
        for (const m of res.models) {
          if (seenModelIds.has(m.id)) continue;
          seenModelIds.add(m.id);
          const isDefault = !assignedDefault && m.isDefault;
          if (isDefault) assignedDefault = true;
          models.push({ ...m, isDefault });
        }
      }
      if (!assignedDefault && models[0]) models[0].isDefault = true;

      return {
        status: "ready",
        version: "builtin",
        binary: null,
        message: authErrors.length > 0 ? authErrors.join("; ") : null,
        loginCommand: null,
        models,
        auth,
      };
    },
    start: (opts) => openSession(opts, null, null),
    resume: (ref, opts) => openSession(opts, ref.nativeId, null),
    fork: (ref, opts) => openSession(opts, null, ref.nativeId),
    async listCommands(_cwd, opts): Promise<SlashCommand[]> {
      const skills = opts?.library?.skills ?? [];
      const out: SlashCommand[] = [];
      const seen = new Set<string>();
      for (const skill of skills) {
        if (skill.source === "builtin" || skill.userInvocable === false) continue;
        const key = skill.name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          id: `library:skill:${skill.name}`,
          name: skill.name,
          description: skill.description || "",
          ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}),
          source: "library_skill",
          execution: "structured_skill",
          scope: skill.source ?? "library",
          behavior: "insert_chip",
          availableWhileRunning: true,
        });
      }
      return out;
    },
    renameNativeSession: (ref, title) => store.setTitle(ref.nativeId, title),
    listNativeSessions: (cwd, opts) => store.list(cwd, opts?.limit ?? 30),
    readNativeHistory: (ref) => store.readHistory(ref.nativeId),
    readNativeHistoryPage: (ref, _cwd, opts) =>
      store.readHistoryPage(ref.nativeId, {
        beforeTurn: opts?.beforeTurn,
        limit: opts?.limit,
      }),
  };
}
