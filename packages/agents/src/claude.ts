// Claude Code through `claude --print` stream-json with host-answered permission prompts.
// One long-lived process per session: stream-json input carries every turn, so the native
// session, its caches and its permission rules stay warm between turns.
import { randomUUID } from "node:crypto";
import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  type AccountSummary,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentEvent,
  type AgentSession,
  type AuthMethodDescriptor,
  canonicalizeEffort,
  type ExecutorAuthInfo,
  extractRetryAfterSec,
  type FileDiff,
  type ModelOption,
  type ModelSelection,
  type NativeHistoryTurn,
  type NativeRef,
  type NativeSessionSummary,
  normalizeCanonicalEfforts,
  type PermissionMode,
  type PermissionOption,
  type PlanEntry,
  type QuestionSpec,
  type Readiness,
  type RequestAnswer,
  type ResolvedAttachment,
  type SkillDiscoveryEntry,
  type SlashCommand,
  type StartOptions,
  sanitizeNativeTitle,
  splitFastEffortToken,
  stripInjectedPromptEnvelopes,
  type ToolKind,
  type TurnInput,
} from "@ramulus/core";
import {
  buildApprovalRiskView,
  extractApprovalCommand,
  extractApprovalCwd,
  extractApprovalPaths,
  normalizeApprovalToolKind,
} from "./internal/approval.ts";
import { composeTurnText, readImageBase64 } from "./internal/attachments.ts";
import { ClaudeShells } from "./internal/claude-shells.ts";
import { ClaudeTaskPlan } from "./internal/claude-tasks.ts";
import { buildElicitationContent, type ElicitationFieldMeta, parseElicitationForm } from "./internal/elicitation.ts";
import { AgentError, buildAgentError, errorMessage, transportLost } from "./internal/errors.ts";
import { arr, contentText, type JsonObject, num, obj, str } from "./internal/json.ts";
import { stageClaudeLibrary } from "./internal/library.ts";
import { formatPromptText } from "./internal/mentions.ts";
import { clampCanonicalEffort, matchModelOption, nativeFastSupport } from "./internal/model-match.ts";
import { readClaudeSettingsEnv } from "./internal/native-gateways.ts";
import { normalizeWorkspacePath } from "./internal/paths.ts";
import { type ProbeLoginReport, probeCli } from "./internal/probe.ts";
import {
  AgentProcess,
  captureInstallationDirs,
  resolveAgentLaunch,
  resolveSafeTempDir,
  runCommand,
  withTimeout,
} from "./internal/process.ts";
import { SessionCore } from "./internal/session.ts";
import { sessionEnv } from "./internal/session-env.ts";
import { cleanupClaudeCommandStubs, isBuiltinSystemSkill } from "./internal/skill-router.ts";
import { mergeClaudeSkillEntries, parseClaudeCommandsWithSkills, stripScopeSuffix } from "./internal/slash-commands.ts";
import { compactSubagentSummary, detectSubagentToolCall } from "./internal/subagent-detect.ts";
import { discoverDiskNativeSessions, readDiskNativeHistoryPage, resolveClaudeProjectsRoot } from "./native-history.ts";
import type { AdapterOptions } from "./types.ts";

const ID = "claude";
const NAME = "Claude Code";

const claudeCapabilities: AgentCapabilities = {
  permissionRequests: true,
  permissionModes: ["read-only", "ask", "auto", "full"],
  readOnlyEnforcement: "plan",
  questions: true,
  plans: true,
  cancel: true,
  steer: false,
  resume: true,
  fork: true,
  forkFromTurn: true,
  forkMaterialization: "deferred",
  portableCwdFork: false,
  modelCatalog: true,
  skillInjectionMode: "native-root",
  nativeSubagents: true,
  imageInput: true,
  fileAttachment: true,
  compact: true,
  attachments: { images: true, files: false },
  fastTier: true,
  nativeSessions: true,
  subagents: true,
  slashCommands: true,
  nativeTitles: true,
  renameNativeSession: true,
  mcpCapabilities: { http: true, sse: true },
};

const MAX_INLINE_PDF_BYTES = 20 * 1024 * 1024;

function isPdfAttachment(att: ResolvedAttachment): boolean {
  const mime = att.mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime === "application/pdf";
}

async function readPdfBase64(att: ResolvedAttachment): Promise<{ data: string; mimeType: "application/pdf" } | null> {
  if (!isPdfAttachment(att) || !att.filePath) return null;
  try {
    const info = await stat(att.filePath);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_INLINE_PDF_BYTES) return null;
    const buf = await readFile(att.filePath);
    if (buf.byteLength <= 0 || buf.byteLength > MAX_INLINE_PDF_BYTES) return null;
    return { data: buf.toString("base64"), mimeType: "application/pdf" };
  } catch {
    return null;
  }
}

function formatResetDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total >= 3600) {
    const hours = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  if (total >= 60) {
    const mins = Math.floor(total / 60);
    const secs = total % 60;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  return `${total}s`;
}

function formatClaudeRateLimitWindow(rawType: string): string {
  switch (rawType) {
    case "five_hour":
      return "5-hour";
    case "seven_day":
      return "7-day";
    case "seven_day_opus":
      return "7-day Opus";
    case "seven_day_sonnet":
      return "7-day Sonnet";
    case "overage":
      return "overage";
    default:
      return rawType ? rawType.replaceAll("_", " ") : "";
  }
}

function isServerToolResultBlock(blockType: string): boolean {
  return (
    blockType === "web_search_tool_result" ||
    blockType === "web_fetch_tool_result" ||
    (blockType !== "tool_result" && blockType.endsWith("_tool_result"))
  );
}

function serverToolResultFallbackMeta(blockType: string): { toolKind: ToolKind; title: string } {
  switch (blockType) {
    case "web_search_tool_result":
      return { toolKind: "search", title: "web_search" };
    case "web_fetch_tool_result":
      return { toolKind: "fetch", title: "web_fetch" };
    case "code_execution_tool_result":
    case "bash_code_execution_tool_result":
      return { toolKind: "execute", title: blockType.replace(/_tool_result$/, "") };
    case "text_editor_code_execution_tool_result":
      return { toolKind: "edit", title: "text_editor_code_execution" };
    default:
      return { toolKind: "other", title: blockType.replace(/_tool_result$/, "") || "server_tool" };
  }
}

function formatServerToolResult(block: JsonObject): { output: string | null; failed: boolean } {
  let failed = block.is_error === true;
  const rawContent = block.content;
  if (Array.isArray(rawContent)) {
    const lines: string[] = [];
    for (const item of rawContent) {
      const rec = obj(item);
      const itemType = str(rec.type);
      if (itemType.endsWith("_error") || str(rec.error_code)) {
        failed = true;
        lines.push(str(rec.message) || str(rec.error_code) || "Server tool error");
      } else if (itemType === "web_search_result") {
        const title = str(rec.title).trim();
        const url = str(rec.url).trim();
        if (title && url) lines.push(`${title} (${url})`);
        else if (url || title) lines.push(url || title);
      } else {
        const txt = contentText(item).trim();
        if (txt) lines.push(txt);
      }
    }
    return { output: lines.length > 0 ? lines.join("\n") : null, failed };
  }
  const contentObj = obj(rawContent);
  const contentType = str(contentObj.type);
  if (contentType.endsWith("_error") || str(contentObj.error_code)) {
    return {
      output: str(contentObj.message) || str(contentObj.error_code) || "Server tool error",
      failed: true,
    };
  }
  if (contentType === "web_fetch_result") {
    const url = str(contentObj.url).trim();
    const doc = obj(contentObj.content);
    const title = str(doc.title).trim();
    const src = obj(doc.source);
    const body = src.type === "text" ? str(src.data).trim() : contentText(doc).trim();
    const header = title && url ? `${title} (${url})` : url || title;
    const parts = [header, body].filter(Boolean);
    return { output: parts.length > 0 ? parts.join("\n\n") : null, failed };
  }
  const fallback = contentText(rawContent).trim();
  return { output: fallback || null, failed };
}

export const claudeAuthMethods: AuthMethodDescriptor[] = [
  {
    id: "claudeai_oauth",
    channel: "auth_pty",
    label: "Claude.ai Subscription Sign-In",
    description: "Authorize your Claude Pro / Max / Team subscription via native `claude auth login`.",
    provider: "anthropic",
    remoteCompatible: true,
    recommendedForLocal: true,
    recommendedForRemote: false,
    fields: [
      {
        key: "email",
        label: "Account Email (optional)",
        kind: "text",
        required: false,
        placeholder: "you@example.com",
      },
    ],
  },
  {
    id: "console_oauth",
    channel: "auth_pty",
    label: "Anthropic Console Sign-In",
    description: "Sign in to an Anthropic Console API billing account.",
    provider: "anthropic",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: false,
    fields: [
      {
        key: "email",
        label: "Account Email (optional)",
        kind: "text",
        required: false,
        placeholder: "you@example.com",
      },
    ],
  },
  {
    id: "sso_oauth",
    channel: "auth_pty",
    label: "Enterprise SSO Sign-In",
    description: "Sign in via your organization's SSO provider (`claude auth login --sso`).",
    provider: "anthropic",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: false,
    fields: [
      {
        key: "email",
        label: "Work Email (optional)",
        kind: "text",
        required: false,
        placeholder: "you@company.com",
      },
    ],
  },
  {
    id: "api_key",
    channel: "api_key",
    label: "Anthropic API Key / Custom Gateway",
    description:
      "Use an Anthropic API key or custom proxy gateway (such as Magpie), encrypted in the Host secret vault.",
    provider: "anthropic",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: true,
    fields: [
      { key: "apiKey", label: "API Key / Auth Token", kind: "secret", required: true, placeholder: "sk-ant-..." },
      {
        key: "baseUrl",
        label: "Custom ANTHROPIC_BASE_URL (optional)",
        kind: "url",
        required: false,
        placeholder: "https://api.anthropic.com",
      },
    ],
  },
];

const CLAUDE_VALID_EFFORTS = new Set(["low", "medium", "high", "max", "xhigh"]);

/**
 * Canonicalizes and clamps a Ramulus effort value to a valid Claude CLI `--effort` / `effortLevel` token.
 * Returns `null` when `--effort` should be omitted (`auto`, `off`, `none`, empty, or unrecognized).
 */
export function claudeWireEffort(
  effort: string | null | undefined,
  supportedEfforts?: readonly string[] | null,
): string | null {
  if (!effort) return null;
  const trimmed = splitFastEffortToken(effort).effort.trim();
  if (!trimmed) return null;
  const canonical = canonicalizeEffort(trimmed);
  if (!canonical || canonical === "auto" || canonical === "off") return null;

  const catalogEfforts = supportedEfforts?.filter((e) => CLAUDE_VALID_EFFORTS.has(e)) ?? [];
  if (catalogEfforts.length > 0) {
    if (catalogEfforts.includes(canonical)) return canonical;
    const target = canonical === "xhigh" ? "max" : canonical;
    const clamped = clampCanonicalEffort(target, catalogEfforts, { preferHigherOnTie: true });
    return clamped && CLAUDE_VALID_EFFORTS.has(clamped) ? clamped : null;
  }

  switch (canonical) {
    case "minimal":
    case "low":
      return "low";
    case "medium":
    case "on":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
    case "max":
    case "ultra":
      return "max";
    default:
      return CLAUDE_VALID_EFFORTS.has(canonical) ? canonical : null;
  }
}

function claudeModelEffort(effort: string | null, model: ModelOption | null): string | null {
  if (model?.effortsKnown && model.efforts.length === 0) return null;
  return claudeWireEffort(effort, model?.efforts);
}

function claudeSelectionEffort(selection: ModelSelection, model: ModelOption | null): string | null {
  const native = selection.model === null ? model?.nativeDefaultEffort : null;
  return claudeModelEffort(selection.effort ?? native ?? null, model);
}

function isUnsupportedClaudeControlError(message: string): boolean {
  const lower = message.toLowerCase();
  if (/\b(model not found|unknown model|invalid model|model .* unavailable|does not exist)\b/.test(lower)) {
    return false;
  }
  return (
    /\b(unsupported|not supported|not implemented|unimplemented|method not found|unknown subtype|unknown control|unknown request|unknown method|unknown command|unrecognized subtype|unrecognized control|unrecognized request|invalid subtype|not available in this version)\b/.test(
      lower,
    ) ||
    lower.includes("-32601") ||
    /\b(apply_flag_settings|set_model)\b.*\b(unsupported|unknown|unrecognized|not found|not implemented|disabled|unavailable)\b/.test(
      lower,
    )
  );
}

/** `--permission-mode` value (CLI spelling) and the control-protocol spelling. */
function claudePermissionMode(mode: PermissionMode): { flag: string; control: string } {
  switch (mode) {
    case "read-only":
      return { flag: "plan", control: "plan" };
    case "ask":
      return { flag: "manual", control: "default" };
    case "auto":
      return { flag: "auto", control: "auto" };
    case "full":
      return { flag: "bypassPermissions", control: "bypassPermissions" };
  }
}

export function claudeArgs(
  options: StartOptions,
  session: { id: string; resume: boolean; fork?: boolean; resumeSessionAt?: string; targetSessionId?: string },
): string[] {
  const args = [
    "--print",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--forward-subagent-text",
    "--permission-prompts",
    "host",
    // Route every native permission prompt to us as a `can_use_tool` control request (as the
    // Agent SDK does); without it Claude Code denies prompts itself in --print mode.
    "--permission-prompt-tool",
    "stdio",
    "--permission-mode",
    claudePermissionMode(options.permissionMode).flag,
  ];
  // Enable live switching into bypassPermissions without activating it by default;
  // keep read-only sessions strict without bypass capability.
  if (options.permissionMode !== "read-only") {
    args.push("--allow-dangerously-skip-permissions");
  }
  if (options.model) args.push("--model", options.model);
  const wireEffort = claudeWireEffort(options.effort);
  if (wireEffort) args.push("--effort", wireEffort);
  const seenRoots = new Set<string>(options.cwd ? [resolve(options.cwd)] : []);
  for (const rawRoot of options.writableRoots ?? []) {
    const trimmed = rawRoot.trim();
    if (!trimmed) continue;
    const resolvedRoot = resolve(trimmed);
    if (seenRoots.has(resolvedRoot)) continue;
    seenRoots.add(resolvedRoot);
    args.push("--add-dir", trimmed);
  }
  if (session.fork && session.resume) {
    args.push("--resume", session.id, "--fork-session");
    if (session.resumeSessionAt) args.push("--resume-session-at", session.resumeSessionAt);
    if (session.targetSessionId) args.push("--session-id", session.targetSessionId);
  } else {
    args.push(session.resume ? "--resume" : "--session-id", session.id);
  }
  return args;
}

/** A process plus control_request/control_response correlation. */
class ControlChannel {
  readonly proc: AgentProcess;
  #pending = new Map<string, { resolve: (v: JsonObject) => void; reject: (e: Error) => void }>();

  constructor(proc: AgentProcess) {
    this.proc = proc;
    void proc.exited.then(() => {
      for (const p of this.#pending.values()) p.reject(new Error("Claude Code exited"));
      this.#pending.clear();
    });
  }

  /** Returns true when the frame was a control response this channel consumed. */
  settle(frame: JsonObject): boolean {
    if (frame.type !== "control_response") return false;
    const response = obj(frame.response);
    const id = str(response.request_id);
    const pending = this.#pending.get(id);
    if (!pending) return true;
    this.#pending.delete(id);
    if (response.subtype === "error") pending.reject(new Error(str(response.error) || "control request failed"));
    else pending.resolve(obj(response.response));
    return true;
  }

  request(request: JsonObject, timeoutMs = 20_000): Promise<JsonObject> {
    const id = `ramulus-${randomUUID()}`;
    const result = new Promise<JsonObject>((resolve, reject) => this.#pending.set(id, { resolve, reject }));
    void this.proc.write({ type: "control_request", request_id: id, request }).catch((error: unknown) => {
      this.#pending.get(id)?.reject(error instanceof Error ? error : new Error(String(error)));
      this.#pending.delete(id);
    });
    return withTimeout(result, timeoutMs, `control_request ${str(request.subtype)}`).finally(() =>
      this.#pending.delete(id),
    );
  }

  respond(requestId: string, response: JsonObject): Promise<void> {
    return this.proc.write({
      type: "control_response",
      response: { subtype: "success", request_id: requestId, response },
    });
  }
}

const DEFAULT_CURRENT_MODEL_RE = /\(\s*currently\s+([^)]+?)\s*\)/i;

function resolveDefaultLabel(model: JsonObject, entries: readonly JsonObject[]): string {
  const fromDesc = str(model.description).match(DEFAULT_CURRENT_MODEL_RE)?.[1]?.trim();
  if (fromDesc) return fromDesc;
  const resolved = str(model.resolvedModel);
  if (resolved) {
    const exact = entries.find((e) => str(e.value) === resolved && str(e.displayName));
    if (exact) return str(exact.displayName);
    const sameResolved = entries.find(
      (e) => str(e.value) !== "default" && str(e.resolvedModel) === resolved && str(e.displayName),
    );
    if (sameResolved) return str(sameResolved.displayName);
    return resolved;
  }
  return str(model.displayName) || "default";
}

export function toClaudeModels(
  value: unknown,
  settings?: { model: string | null; effortLevel: string | null },
): ModelOption[] {
  const entries = arr(value).map((entry) => obj(entry));
  // The synthetic "default" entry can still point at the vendor's model when
  // the native settings select a gateway model. Only match advertised IDs.
  const configured = settings?.model;
  const selected =
    !configured || entries.some((m) => m.value === configured && m.disabled !== true)
      ? configured || "default"
      : entries.find((m) => m.resolvedModel === configured && m.disabled !== true)?.value;
  const effort = settings?.effortLevel ? canonicalizeEffort(settings.effortLevel) : null;
  return entries
    .map((model): ModelOption | null => {
      const id = str(model.value);
      if (!id || model.disabled === true) return null;
      const rawEfforts =
        model.supportsEffort === false ? [] : arr(model.supportedEffortLevels).map(str).filter(Boolean);
      const { efforts } = normalizeCanonicalEfforts(rawEfforts, null);
      const resolved = str(model.resolvedModel);
      const label = id === "default" ? resolveDefaultLabel(model, entries) : str(model.displayName) || id;
      const supportsFast = nativeFastSupport(model);
      return {
        id,
        label,
        ...(resolved && resolved !== id ? { resolvedModel: resolved } : {}),
        efforts,
        defaultEffort: null,
        ...(id === selected && effort && efforts.includes(effort) ? { nativeDefaultEffort: effort } : {}),
        ...(efforts.length === 0 ? { effortsKnown: true } : {}),
        ...(supportsFast !== undefined ? { supportsFast } : {}),
        isDefault: id === selected,
      };
    })
    .filter((m): m is ModelOption => m !== null);
}

async function listModels(
  binary: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  extraArgs: readonly string[] = [],
): Promise<ModelOption[]> {
  signal?.throwIfAborted();
  const proc = new AgentProcess(
    binary,
    [
      "--print",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--no-session-persistence",
      // Listing models loads the user's settings (model gateway, env) but must not run their hooks.
      "--settings",
      JSON.stringify({ disableAllHooks: true }),
      "--permission-prompts",
      "host",
      ...extraArgs,
    ],
    { cwd: resolveSafeTempDir(env), env },
  );
  const control = new ControlChannel(proc);
  proc.onFrame((frame) => void control.settle(frame));
  const onAbort = () => void proc.terminate(300).catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal?.aborted) return [];
    const response = await control.request({ subtype: "initialize" }, 15_000);
    return toClaudeModels(response.models, await readClaudeSettingsEnv(env));
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await proc.terminate(300);
  }
}

function normalizeClaudePlanName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "claude_pro" || lower === "pro") return "Pro";
  if (lower === "claude_max" || lower === "max") return "Max";
  if (lower === "claude_team" || lower === "team") return "Team";
  if (lower === "claude_enterprise" || lower === "enterprise") return "Enterprise";
  if (lower === "claude_free" || lower === "free") return "Free";
  if (lower.startsWith("claude_")) {
    const rest = trimmed.slice(7).replaceAll("_", " ").trim();
    return rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : trimmed;
  }
  return trimmed;
}

async function readClaudeOAuthAccountMeta(env: NodeJS.ProcessEnv): Promise<{
  email: string | null;
  displayName: string | null;
  orgName: string | null;
  plan: string | null;
} | null> {
  const candidates = env.CLAUDE_CONFIG_DIR
    ? [join(env.CLAUDE_CONFIG_DIR, ".claude.json"), join(env.CLAUDE_CONFIG_DIR, "claude.json")]
    : [join(env.HOME || homedir(), ".claude.json")];
  for (const filePath of candidates) {
    try {
      const parsed = obj(JSON.parse(await readFile(filePath, "utf8")));
      const acct = obj(parsed.oauthAccount);
      if (Object.keys(acct).length === 0) continue;
      const email = str(acct.emailAddress) || str(acct.email) || null;
      const displayName = str(acct.displayName) || str(acct.fullName) || email;
      const orgName = str(acct.organizationName) || null;
      const plan =
        normalizeClaudePlanName(str(acct.organizationType)) ||
        normalizeClaudePlanName(str(acct.seatTier)) ||
        normalizeClaudePlanName(str(acct.subscriptionType)) ||
        null;
      if (email || displayName || orgName || plan) {
        return { email, displayName, orgName, plan };
      }
    } catch {
      // ignore missing/unreadable state file
    }
  }
  return null;
}

function isTruthyEnv(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function claudeCommandsFromInit(
  rawCommands: unknown,
  rawSkills: unknown,
): { commands: SlashCommand[]; discoveredSkills: SkillDiscoveryEntry[] } {
  const { commands, discoveredSkills } = parseClaudeCommandsWithSkills(rawCommands, rawSkills);
  const seen = new Set(commands.map((cmd) => cmd.name));
  const rawSkillsByName = new Map<string, JsonObject>();
  for (const raw of arr(rawSkills)) {
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const rec = obj(raw);
      const name = str(rec.name).trim().replace(/^\/+/, "");
      if (name && !rawSkillsByName.has(name)) rawSkillsByName.set(name, rec);
    }
  }
  for (const skill of discoveredSkills) {
    if (!skill.enabled || seen.has(skill.name)) continue;
    seen.add(skill.name);
    const rec = rawSkillsByName.get(skill.name);
    const { description, scope: descScope } = stripScopeSuffix(rec ? str(rec.description) : "");
    commands.push({
      id: `claude:${skill.name}`,
      name: skill.name,
      description,
      source: "agent_skill",
      execution: "prompt",
      scope: skill.scope ?? descScope,
      ...(skill.nativePath ? { nativePath: skill.nativePath } : {}),
      behavior: "insert_chip",
    });
  }
  return { commands, discoveredSkills };
}

async function probeClaudeLogin(
  binary: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<ProbeLoginReport> {
  const now = Date.now();
  const [result, settingsGateway] = await Promise.all([
    runCommand(binary, ["auth", "status", "--json"], {
      env,
      timeoutMs: 8_000,
      ...(signal ? { signal } : {}),
    }),
    readClaudeSettingsEnv(env),
  ]);

  const baseAuth = (state: ExecutorAuthInfo["state"], accounts: AccountSummary[]): ExecutorAuthInfo => ({
    topology: "single-account",
    state,
    accounts,
    activeAccountId: accounts[0]?.id ?? null,
    canSwitchAccount: false,
    canLogout: state === "authenticated",
    supportsIsolatedProfiles: true,
    methods: claudeAuthMethods,
    manualCommand: "claude auth login",
    lastCheckedAt: now,
  });

  const hasCloudEnv =
    isTruthyEnv(env.CLAUDE_CODE_USE_BEDROCK) ||
    isTruthyEnv(env.CLAUDE_CODE_USE_VERTEX) ||
    isTruthyEnv(env.CLAUDE_CODE_USE_FOUNDRY) ||
    settingsGateway.hasCloudAuth;
  const effectiveBaseUrl = env.ANTHROPIC_BASE_URL?.trim() || settingsGateway.baseUrl || null;
  const hasSettingsOrEnvCred = Boolean(
    env.ANTHROPIC_API_KEY?.trim() ||
      env.ANTHROPIC_AUTH_TOKEN?.trim() ||
      env.CLAUDE_CODE_OAUTH_TOKEN?.trim() ||
      settingsGateway.hasApiKey ||
      settingsGateway.hasAuthToken ||
      settingsGateway.hasOAuthToken ||
      settingsGateway.hasApiKeyHelper ||
      settingsGateway.hasAuthHeader,
  );

  try {
    const status = obj(JSON.parse(result.stdout));
    if (status.loggedIn === true) {
      const apiProvider = str(status.apiProvider) || settingsGateway.cloudProvider || null;
      const authMethod = str(status.authMethod) || "";
      const isCloud = apiProvider === "bedrock" || apiProvider === "vertex" || apiProvider === "foundry" || hasCloudEnv;
      const isGateway = Boolean(effectiveBaseUrl);
      const isOAuth = authMethod.includes("oauth") || authMethod.includes("claudeai");
      let email = str(status.email) || null;
      let orgName = str(status.orgName) || null;
      let plan =
        normalizeClaudePlanName(str(status.subscriptionType)) ||
        normalizeClaudePlanName(str(status.billingType)) ||
        null;
      let displayNameFallback: string | null = null;
      if ((!email || !plan || !orgName) && !isCloud && (isOAuth || !authMethod)) {
        const meta = await readClaudeOAuthAccountMeta(env);
        if (meta) {
          email = email || meta.email;
          orgName = orgName || meta.orgName;
          plan = plan || meta.plan;
          displayNameFallback = meta.displayName;
        }
      }
      const authKind: AccountSummary["authKind"] = isCloud
        ? "cloud_iam"
        : isGateway
          ? "custom_gateway"
          : isOAuth
            ? "subscription_oauth"
            : "api_key";
      const account: AccountSummary = {
        id: email || str(status.orgId) || "claude-active",
        provider: apiProvider || "anthropic",
        source: env.CLAUDE_CONFIG_DIR
          ? "isolated_profile"
          : env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN
            ? "host_env"
            : "native_store",
        authKind,
        status: "active",
        email,
        displayName:
          email || displayNameFallback || orgName || (isCloud ? `Claude (${apiProvider || "Cloud"})` : "Claude"),
        orgOrWorkspace: orgName,
        plan,
        endpoint: effectiveBaseUrl,
        expiresAt: null,
        rateLimits: null,
        isActive: true,
      };
      return { state: "ready", auth: baseAuth("authenticated", [account]) };
    }
    if (status.loggedIn === false) {
      // Respect user environment or native `~/.claude/settings.json` gateway/API key/cloud auth even when OAuth is logged out.
      if (hasSettingsOrEnvCred || hasCloudEnv) {
        const isCloud = hasCloudEnv;
        const account: AccountSummary = {
          id: settingsGateway.fromSettingsFile ? "claude-settings-gateway" : "claude-env",
          provider: isCloud ? settingsGateway.cloudProvider || "cloud" : "anthropic",
          source: settingsGateway.fromSettingsFile ? "native_store" : "host_env",
          authKind: isCloud ? "cloud_iam" : effectiveBaseUrl ? "custom_gateway" : "api_key",
          status: "active",
          email: null,
          displayName: isCloud
            ? "Cloud Enterprise Auth"
            : effectiveBaseUrl
              ? "Claude Custom Gateway"
              : "Anthropic API Key",
          orgOrWorkspace: null,
          plan: null,
          endpoint: effectiveBaseUrl,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return { state: "ready", auth: baseAuth("authenticated", [account]) };
      }
      return { state: "needs-login", auth: baseAuth("unauthenticated", []) };
    }
  } catch {
    /* not JSON: fall back to settings/env check below */
  }
  if (hasSettingsOrEnvCred || hasCloudEnv) {
    const isCloud = hasCloudEnv;
    const account: AccountSummary = {
      id: settingsGateway.fromSettingsFile ? "claude-settings-gateway" : "claude-env",
      provider: isCloud ? settingsGateway.cloudProvider || "cloud" : "anthropic",
      source: settingsGateway.fromSettingsFile ? "native_store" : "host_env",
      authKind: isCloud ? "cloud_iam" : effectiveBaseUrl ? "custom_gateway" : "api_key",
      status: "active",
      email: null,
      displayName: isCloud ? "Cloud Enterprise Auth" : effectiveBaseUrl ? "Claude Custom Gateway" : "Anthropic API Key",
      orgOrWorkspace: null,
      plan: null,
      endpoint: effectiveBaseUrl,
      expiresAt: null,
      rateLimits: null,
      isActive: true,
    };
    return { state: "ready", auth: baseAuth("authenticated", [account]) };
  }
  return { state: "unknown", auth: baseAuth("unknown", []) };
}

export function claudeToolKind(name: string): ToolKind {
  if (name.startsWith("mcp__")) return "mcp";
  switch (name) {
    case "ReadMcpResource":
    case "ListMcpResources":
      return "mcp";
    case "Read":
    case "NotebookRead":
    case "LS":
      return "read";
    case "Grep":
    case "Glob":
    case "ToolSearch":
    case "WebSearch":
    case "web_search":
    case "LSP":
      return "search";
    case "Bash":
    case "PowerShell":
    case "BashOutput":
    case "KillShell":
    case "Monitor":
    case "TaskOutput":
    case "TaskStop":
    case "REPL":
    case "code_execution":
    case "bash_code_execution":
      return "execute";
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
    case "text_editor_code_execution":
      return "edit";
    case "Write":
      return "write";
    case "WebFetch":
    case "web_fetch":
      return "fetch";
    case "Agent":
    case "Task":
      return "agent";
    default:
      return "other";
  }
}

function toolTitle(name: string, input: JsonObject, cwd = ""): string {
  if (name === "LS") {
    const dir = str(input.path);
    return dir ? `${name}: ${normalizeWorkspacePath(dir, cwd).path}` : name;
  }
  if (name === "Skill") {
    const skill = str(input.skill);
    return skill ? `${name}: ${skill}` : name;
  }
  if (name === "TaskCreate") {
    const subject = str(input.subject);
    return subject ? `${name}: ${subject}` : name;
  }
  if (name === "TaskUpdate") {
    const detail = str(input.subject) || str(input.taskId);
    return detail ? `${name}: ${detail}` : name;
  }
  if (name === "ExitPlanMode") {
    const planLine = str(input.plan)
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find(Boolean);
    if (planLine) {
      const compact = planLine.length > 80 ? `${planLine.slice(0, 79).trimEnd()}…` : planLine;
      return `${name}: ${compact}`;
    }
    return name;
  }
  const file = str(input.file_path) || str(input.notebook_path);
  const rawPath = str(input.path);
  const detail =
    str(input.command) ||
    (file ? normalizeWorkspacePath(file, cwd).path : "") ||
    str(input.pattern) ||
    str(input.url) ||
    str(input.query) ||
    str(input.description) ||
    (rawPath ? normalizeWorkspacePath(rawPath, cwd).path : "");
  return detail ? `${name}: ${detail}` : name;
}

function toolLocations(
  name: string,
  input: JsonObject,
  cwd = "",
): { path: string; line: number | null; external?: boolean }[] {
  const raw =
    str(input.file_path) ||
    str(input.notebook_path) ||
    (name === "LS" || name === "Grep" || name === "Glob" ? str(input.path) : "");
  if (!raw) return [];
  const norm = normalizeWorkspacePath(raw, cwd);
  const line = name === "NotebookEdit" ? num(input.cell_number) : num(input.offset);
  return [
    { path: norm.path, line: line === null ? null : Math.trunc(line), ...(norm.external ? { external: true } : {}) },
  ];
}

/** Diffs from the native edit inputs (Edit/MultiEdit/Write/NotebookEdit). */
export function claudeDiffs(name: string, input: JsonObject, cwd = "", result?: JsonObject): FileDiff[] | null {
  const raw = name === "NotebookEdit" ? str(input.notebook_path) || str(input.file_path) : str(input.file_path);
  if (!raw) return null;
  const norm = normalizeWorkspacePath(raw, cwd);
  const base = { path: norm.path, ...(norm.external ? { external: true } : {}) };
  if (name === "Edit") {
    return [{ ...base, changeKind: "edit", oldText: str(input.old_string), newText: str(input.new_string) }];
  }
  if (name === "MultiEdit") {
    return arr(input.edits).map((e) => ({
      ...base,
      changeKind: "edit",
      oldText: str(obj(e).old_string),
      newText: str(obj(e).new_string),
    }));
  }
  if (name === "NotebookEdit") {
    const editMode = str(input.edit_mode).toLowerCase();
    const origSource =
      typeof result?.original_source === "string"
        ? result.original_source
        : typeof result?.old_source === "string"
          ? result.old_source
          : null;
    if (editMode === "delete") {
      return [{ ...base, changeKind: "edit", oldText: origSource, newText: "" }];
    }
    if (editMode === "insert") {
      return [{ ...base, changeKind: "edit", oldText: "", newText: str(input.new_source) }];
    }
    return [{ ...base, changeKind: "edit", oldText: origSource, newText: str(input.new_source) }];
  }
  if (name === "Write") {
    const matchingResult =
      result && (!str(result.filePath) || normalizeWorkspacePath(str(result.filePath), cwd).path === norm.path)
        ? result
        : undefined;
    const hasOriginal = typeof matchingResult?.originalFile === "string";
    const isUpdate = matchingResult?.type === "update" || hasOriginal;
    return [
      {
        ...base,
        changeKind: isUpdate ? "edit" : "create",
        oldText: hasOriginal ? (matchingResult.originalFile as string) : null,
        newText: str(input.content),
      },
    ];
  }
  return null;
}

/** TodoWrite input → plan entries. */
function claudeTodoPlan(input: JsonObject): PlanEntry[] | null {
  const todos = arr(input.todos);
  if (!Array.isArray(input.todos)) return null;
  return todos.map((t) => {
    const todo = obj(t);
    const status = str(todo.status);
    return {
      text: str(todo.content) || str(todo.activeForm),
      status: status === "completed" ? "completed" : status === "in_progress" ? "in_progress" : "pending",
    };
  });
}

type ClaudeElicitationField = ElicitationFieldMeta & { required: boolean };

const SKIPPED_QUESTION = "The user skipped this question.";

type Pending =
  | { kind: "permission"; input: JsonObject; suggestions: unknown[] }
  | { kind: "question"; input: JsonObject; questionIds: Map<string, string>; toolUseId: string }
  | {
      kind: "elicitation_form";
      elicitationId: string | null;
      serverName: string | null;
      fields: ClaudeElicitationField[];
    }
  | {
      kind: "elicitation";
      mode: "form" | "url";
      elicitationId: string | null;
      serverName: string | null;
      canAccept: boolean;
    };

interface Block {
  kind: "text" | "thinking" | "tool";
  key: string;
  text: string;
  toolName: string;
  subagentId: string | null;
  initialInput?: JsonObject;
}

interface ClaudeForkOptions {
  sourceSessionId: string;
  resumeSessionAt?: string;
  targetSessionId?: string;
}

class ClaudeSession implements AgentSession {
  readonly executor = ID;
  readonly #core = new SessionCore<Pending>(ID);
  readonly #proc: AgentProcess;
  readonly #control: ControlChannel;
  readonly #sourceSessionId: string | null;
  readonly #launchedPermissionMode: PermissionMode;
  readonly #initialSelection: ModelSelection;
  #sessionId: string;
  #forkIdentityRejected = false;
  readonly #cwd: string;
  #blocks = new Map<string, Block>();
  #messageIds = new Map<string, string>();
  #streamedMessages = new Set<string>();
  #tools = new Map<
    string,
    {
      name: string;
      input: JsonObject;
      isSubagent: boolean;
      background: boolean;
      subagentId: string | null;
      reported?: boolean;
    }
  >();
  #completedTools = new Set<string>();
  // Claude echoes an intentional AskUserQuestion skip as both a tool error and a permission denial.
  #skippedQuestions = new Set<string>();
  #taskPlans = new Map<string | null, ClaudeTaskPlan>();
  #activeSubagents = new Set<string>();
  #backgroundSubagents = new Set<string>();
  #taskToSubagent = new Map<string, string>();
  #backgroundTasks = new ClaudeShells();
  #lastTitle: string | null = null;
  #titleEpoch = 0;
  #discoveredSkills: SkillDiscoveryEntry[] = [];
  #interrupting = false;
  #lastContextTokens: number | null = null;
  #lastContextWindow: number | null = null;
  #compacting: {
    resolve: () => void;
    reject: (error: Error) => void;
    instructions: string | null;
    sawBoundary: boolean;
    preTokens: number | null;
    postTokens: number | null;
    summary: string | null;
    summaryBody: string | null;
    textParts: string[];
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  #lastAssistantUsage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  } | null = null;
  #lastAssistantError: {
    nativeCode: string | null;
    statusCode: number | null;
    message: string | null;
  } | null = null;
  #lastRateLimitResetSec: number | null = null;
  #lastRateLimitNoticeKey: string | null = null;
  #lastAuthError: string | null = null;
  #catalogModels: ModelOption[] = [];
  readonly #nativeSettings: ReturnType<typeof readClaudeSettingsEnv>;

  constructor(
    binary: string,
    options: StartOptions,
    env: NodeJS.ProcessEnv,
    resumeId: string | null,
    libraryArgs: string[],
    forkOpts?: ClaudeForkOptions,
  ) {
    this.#sourceSessionId = forkOpts?.sourceSessionId ?? null;
    this.#nativeSettings = readClaudeSettingsEnv(env);
    this.#launchedPermissionMode = options.permissionMode;
    this.#initialSelection = { model: options.model, effort: options.effort, fast: options.fast };
    this.#sessionId = forkOpts ? (forkOpts.targetSessionId ?? randomUUID()) : (resumeId ?? randomUUID());
    this.#cwd = options.cwd;
    const sessionArg = forkOpts
      ? {
          id: forkOpts.sourceSessionId,
          resume: true,
          fork: true,
          ...(forkOpts.resumeSessionAt ? { resumeSessionAt: forkOpts.resumeSessionAt } : {}),
          targetSessionId: this.#sessionId,
        }
      : { id: this.#sessionId, resume: resumeId !== null };
    this.#proc = new AgentProcess(
      binary,
      [...claudeArgs(options, sessionArg), ...libraryArgs, ...(options.extraArgs ?? [])],
      { cwd: options.cwd, env },
    );
    this.#core.bindOutput(this.#proc.child.stdout);
    this.#control = new ControlChannel(this.#proc);
    this.#proc.onFrame((frame) => this.#onFrame(frame));
    void this.#proc.exited.then((info) => {
      const loss = transportLost(NAME, this.#proc.stderrTail(300) || info.error || `exit ${info.code}`);
      this.#rejectCompacting(loss);
      this.#core.transportClosed(loss);
    });
  }

  async open(resuming: boolean): Promise<void> {
    try {
      if (this.#sourceSessionId && this.#sessionId === this.#sourceSessionId) {
        throw new AgentError("protocol_error", "Claude Code fork target session ID cannot match the source session");
      }
      // Startup barrier: a resume of an unknown session fails here instead of on first send.
      const initResponse = await this.#control.request({ subtype: "initialize" }, 30_000);
      this.#catalogModels = toClaudeModels(initResponse.models, await this.#nativeSettings);
      // The CLI launch flag uses the legacy vocabulary until initialize supplies the actual
      // model levels. Reconcile e.g. xhigh vs max before the first prompt, including resumes.
      const { model, effort, fast } = this.#initialSelection;
      const level = claudeModelEffort(effort, this.#findCatalogModel(model));
      const correctEffort = level !== null && level !== claudeWireEffort(effort);
      if (fast === true || correctEffort) {
        await this.#control.request({
          subtype: "apply_flag_settings",
          settings: { ...(fast === true ? { fastMode: true } : {}), ...(correctEffort ? { effortLevel: level } : {}) },
        });
      }
      if (!this.#sourceSessionId) {
        this.#core.setNativeId(this.#sessionId);
      }
      const { commands, discoveredSkills } = claudeCommandsFromInit(initResponse.commands, initResponse.skills);
      this.#discoveredSkills = discoveredSkills;
      if (commands.length > 0) {
        this.#core.emit({ type: "commands.updated", commands });
      }
    } catch (error) {
      const tail = this.#proc.stderrTail(400);
      await this.#proc.terminate(1_000);
      if (error instanceof AgentError) throw error;
      const message = tail || errorMessage(error);
      const targetId = this.#sourceSessionId ?? this.#sessionId;
      if (resuming && /no conversation found|could not continue|not found/i.test(message)) {
        throw new AgentError("session_expired", `Claude Code could not find session ${targetId}: ${message}`);
      }
      throw buildAgentError(message, {
        fallback: "transport_lost",
        prefix: "Claude Code failed to start",
      });
    }
  }

  nativeRef(): NativeRef | null {
    return this.#core.ref;
  }

  events(): AsyncIterable<AgentEvent> {
    return this.#core.queue;
  }

  async listDiscoveredSkills(): Promise<SkillDiscoveryEntry[]> {
    return [...this.#discoveredSkills];
  }

  async send(input: TurnInput): Promise<void> {
    this.#core.beginTurn();
    this.#interrupting = false;
    this.#lastAssistantUsage = null;
    this.#lastAssistantError = null;
    this.#lastRateLimitResetSec = null;
    this.#lastRateLimitNoticeKey = null;
    this.#lastAuthError = null;
    this.#completedTools.clear();
    this.#skippedQuestions.clear();
    try {
      const content: JsonObject[] = [];
      const attachments = input.attachments ?? [];
      const [encodedImages, encodedPdfs] = await Promise.all([
        Promise.all(attachments.map((att) => readImageBase64(att))),
        Promise.all(attachments.map((att) => readPdfBase64(att))),
      ]);
      const fallbackAttachments: ResolvedAttachment[] = [];
      const attachedPdfNotes: string[] = [];
      for (let i = 0; i < attachments.length; i++) {
        const att = attachments[i];
        if (!att) continue;
        if (encodedPdfs[i]) {
          const pathPart = att.filePath ? ` (${att.filePath})` : "";
          const summaryPart = att.extractedSummary ? ` — ${att.extractedSummary}` : "";
          attachedPdfNotes.push(`[Attached PDF: ${att.name}${pathPart}${summaryPart}]`);
        } else {
          fallbackAttachments.push(att);
        }
      }
      const baseText = formatPromptText({ text: input.text, mentions: input.mentions });
      const composedText = composeTurnText(baseText, fallbackAttachments);
      const text =
        attachedPdfNotes.length > 0
          ? [composedText.trim(), ...attachedPdfNotes].filter(Boolean).join("\n\n")
          : composedText;
      if (text) content.push({ type: "text", text });
      for (const img of encodedImages) {
        if (img) {
          content.push({
            type: "image",
            source: { type: "base64", media_type: img.mimeType, data: img.data },
          });
        }
      }
      for (const pdf of encodedPdfs) {
        if (pdf) {
          content.push({
            type: "document",
            source: { type: "base64", media_type: pdf.mimeType, data: pdf.data },
          });
        }
      }
      if (this.#interrupting) {
        this.#interrupting = false;
        this.#core.endTurn("interrupted", null, { undelivered: true });
        return;
      }
      if (content.length === 0) content.push({ type: "text", text: "" });
      await this.#proc.write({
        type: "user",
        session_id: this.#sessionId,
        parent_tool_use_id: null,
        message: { role: "user", content },
      });
    } catch (error) {
      this.#core.abortTurnStart();
      if (error instanceof AgentError) throw error;
      throw transportLost(NAME, errorMessage(error));
    }
  }

  #rejectCompacting(error: Error) {
    const active = this.#compacting;
    if (!active) return;
    this.#compacting = null;
    clearTimeout(active.timer);
    active.reject(error);
  }

  async compact(instructions?: string): Promise<void> {
    if (this.#core.turnActive || this.#compacting) {
      throw new AgentError("invalid_request", "Agent is busy; wait for the current turn or compaction to finish");
    }
    if (this.#proc.hasExited || this.#core.closing) {
      throw transportLost(NAME, "Claude Code session is closed");
    }
    const trimmed = instructions?.trim() || null;
    const command = trimmed ? `/compact ${trimmed}` : "/compact";
    this.#lastAssistantUsage = null;
    this.#lastAssistantError = null;
    this.#lastRateLimitResetSec = null;
    this.#lastRateLimitNoticeKey = null;
    this.#lastAuthError = null;

    let resolveCompact!: () => void;
    let rejectCompact!: (error: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveCompact = resolve;
      rejectCompact = reject;
    });
    const timer = setTimeout(() => {
      this.#rejectCompacting(new AgentError("internal", "Claude Code context compaction timed out"));
    }, 120_000);
    timer.unref?.();
    this.#compacting = {
      resolve: resolveCompact,
      reject: rejectCompact,
      instructions: trimmed,
      sawBoundary: false,
      preTokens: this.#lastContextTokens,
      postTokens: null,
      summary: null,
      summaryBody: null,
      textParts: [],
      timer,
    };

    try {
      await this.#proc.write({
        type: "user",
        session_id: this.#sessionId,
        parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "text", text: command }] },
      });
    } catch (error) {
      const err = error instanceof AgentError ? error : transportLost(NAME, errorMessage(error));
      this.#rejectCompacting(err);
      throw err;
    }

    await done;
  }

  async cancel(): Promise<void> {
    if (!this.#core.turnActive) return;
    this.#interrupting = true;
    try {
      await this.#control.request({ subtype: "interrupt" }, 10_000);
    } catch (error) {
      if (this.#proc.hasExited) return;
      throw new AgentError("protocol_error", `Claude Code rejected interrupt: ${errorMessage(error)}`);
    }
  }

  async setPermissionMode(mode: PermissionMode): Promise<boolean> {
    if (
      (this.#launchedPermissionMode === "read-only" && mode !== "read-only") ||
      (this.#launchedPermissionMode !== "read-only" && mode === "read-only")
    ) {
      // Transitioning into or out of read-only changes whether `--allow-dangerously-skip-permissions`
      // was supplied at launch; ask the Host to recycle and resume cleanly with the updated CLI flags.
      return false;
    }
    try {
      await this.#control.request({ subtype: "set_permission_mode", mode: claudePermissionMode(mode).control });
      return true;
    } catch (error) {
      if (this.#proc.hasExited) {
        throw transportLost(NAME, this.#proc.stderrTail(300) || errorMessage(error));
      }
      // Unsupported transitions (such as `bypass_not_launched`) fall back to Host recycle+resume.
      return false;
    }
  }

  async setTitle(title: string): Promise<boolean> {
    const clean = title.trim();
    if (!clean) return false;
    this.#titleEpoch += 1;
    try {
      await this.#control.request({ subtype: "rename_session", title: clean, source: "host" }, 10_000);
      this.#lastTitle = clean;
      return true;
    } catch (error) {
      if (this.#proc.hasExited) throw transportLost(NAME, errorMessage(error));
      throw new AgentError("protocol_error", `Claude Code rejected session rename: ${errorMessage(error)}`);
    }
  }

  async generateTitle(prompt: string): Promise<string | null> {
    const description = stripInjectedPromptEnvelopes(prompt).trim();
    if (!description || this.#proc.hasExited || this.#core.closing) return null;
    const startEpoch = this.#titleEpoch;
    try {
      const response = await this.#control.request(
        { subtype: "generate_session_title", description, persist: true },
        15_000,
      );
      const title = sanitizeNativeTitle(str(response.title));
      if (!title || this.#proc.hasExited || this.#core.closing || this.#titleEpoch !== startEpoch) return null;
      this.#lastTitle = title;
      this.#titleEpoch += 1;
      return title;
    } catch {
      return null;
    }
  }

  #findCatalogModel(model: string | null): ModelOption | null {
    if (this.#catalogModels.length === 0) return null;
    if (!model) return this.#catalogModels.find((m) => m.isDefault) ?? null;
    const byId = matchModelOption(model, this.#catalogModels);
    if (byId) return byId;
    const lower = model.trim().toLowerCase();
    return this.#catalogModels.find((m) => m.resolvedModel && m.resolvedModel.toLowerCase() === lower) ?? null;
  }

  async updateSessionEffort(effort: string, current: ModelSelection): Promise<boolean> {
    if (!this.#core.turnActive || this.#core.closing || this.#interrupting) return false;
    const level = claudeModelEffort(effort, this.#findCatalogModel(current.model));
    if (!level) return false;
    try {
      await this.#control.request({ subtype: "apply_flag_settings", settings: { effortLevel: level } }, 4_000);
      return true;
    } catch (error) {
      if (isUnsupportedClaudeControlError(errorMessage(error))) return false;
      throw error;
    }
  }

  async configureModel(selection: ModelSelection, previous: ModelSelection): Promise<boolean> {
    const resetToDefault = selection.model !== previous.model && selection.model === null;
    const matchedModel = this.#findCatalogModel(selection.model);
    const prevMatchedModel = this.#findCatalogModel(previous.model);
    // Older CLIs can accept set_model("default") without listing any models.
    // Reopen if that alias could switch away from an unlisted configured model.
    if (resetToDefault && !matchedModel) {
      const configured = (await this.#nativeSettings).model;
      if (configured && configured !== "default") return false;
    }
    // Sending effortLevel: null can leave the previous override in effect.
    // Replay the advertised native default when clearing an explicit choice.
    const nextEffort = claudeSelectionEffort(selection, matchedModel);
    const prevEffort = claudeSelectionEffort(previous, prevMatchedModel);
    const effortChanged = nextEffort !== prevEffort || (selection.model !== previous.model && nextEffort !== null);
    const fastChanged = Boolean(selection.fast) !== Boolean(previous.fast);
    const wireModel = selection.model !== null ? (matchedModel?.id ?? selection.model) : null;
    const settings: JsonObject = {
      ...(selection.model !== previous.model && wireModel !== null ? { model: wireModel } : {}),
      ...(effortChanged ? { effortLevel: nextEffort } : {}),
      ...(fastChanged ? { fastMode: Boolean(selection.fast) } : {}),
    };
    if (!resetToDefault && Object.keys(settings).length === 0) return true;
    try {
      if (resetToDefault) {
        await this.#control.request({ subtype: "set_model", model: matchedModel?.id ?? "default" });
      }
      if (Object.keys(settings).length > 0) {
        await this.#control.request({
          subtype: "apply_flag_settings",
          settings,
        });
      }
      return true;
    } catch (error) {
      if (this.#proc.hasExited) {
        throw transportLost(NAME, this.#proc.stderrTail(300) || errorMessage(error));
      }
      const msg = errorMessage(error);
      if (isUnsupportedClaudeControlError(msg)) {
        return false;
      }
      throw new AgentError("model_unavailable", `Claude Code failed to apply model settings: ${msg}`);
    }
  }

  async answer(requestId: string, answer: RequestAnswer): Promise<void> {
    const pending = this.#core.pending.get(requestId);
    if (!pending) throw new AgentError("protocol_error", `No pending request ${requestId}`);
    let response: JsonObject;
    if (pending.kind === "question") {
      if (answer.kind !== "question") throw new AgentError("protocol_error", "This request requires a question answer");
      const answers: JsonObject = Object.create(null);
      for (const [id, values] of Object.entries(answer.answers ?? {})) {
        const question = pending.questionIds.get(id);
        if (question === undefined) throw new AgentError("protocol_error", "Unknown Claude Code question");
        answers[question] = values.join(", ");
      }
      if (Object.keys(answers).length > 0) {
        response = { behavior: "allow", updatedInput: { ...pending.input, answers } };
      } else {
        if (pending.toolUseId) this.#skippedQuestions.add(pending.toolUseId);
        response = { behavior: "deny", message: SKIPPED_QUESTION };
      }
    } else if (pending.kind === "elicitation_form") {
      if (answer.kind === "permission") {
        if (answer.optionId === "decline" || answer.optionId === "cancel") {
          response = { action: answer.optionId };
        } else {
          throw new AgentError("protocol_error", "This MCP form request requires filling fields or declining");
        }
      } else if (answer.answers === null) {
        response = { action: "cancel" };
      } else {
        const content = buildElicitationContent(pending.fields, answer.answers);
        const missingRequired = pending.fields.some(
          (f) => f.required && !(f.key in content) && !(f.otherKey && f.otherKey in content),
        );
        response = missingRequired ? { action: "decline" } : { action: "accept", content };
      }
    } else if (pending.kind === "elicitation") {
      if (answer.kind !== "permission")
        throw new AgentError("protocol_error", "This request requires a permission option");
      if (answer.optionId === "accept" && pending.canAccept) {
        response = pending.mode === "url" ? { action: "accept" } : { action: "accept", content: {} };
      } else if (answer.optionId === "decline" || answer.optionId === "cancel") {
        response = { action: answer.optionId };
      } else {
        throw new AgentError("protocol_error", `Claude Code does not offer option ${answer.optionId}`);
      }
    } else {
      if (answer.kind !== "permission")
        throw new AgentError("protocol_error", "This request requires a permission option");
      switch (answer.optionId) {
        case "allow":
          response = { behavior: "allow", updatedInput: pending.input };
          break;
        case "allow_always":
          if (pending.suggestions.length === 0)
            throw new AgentError("protocol_error", "Claude Code did not offer persistent approval");
          response = { behavior: "allow", updatedInput: pending.input, updatedPermissions: pending.suggestions };
          break;
        case "deny":
          response = { behavior: "deny", message: "The user denied this action." };
          break;
        case "deny_interrupt":
          this.#interrupting = true;
          response = {
            behavior: "deny",
            message: "The user denied this action and stopped the turn.",
            interrupt: true,
          };
          break;
        default:
          throw new AgentError("protocol_error", `Claude Code does not offer option ${answer.optionId}`);
      }
    }
    this.#core.pending.delete(requestId);
    await this.#control.respond(requestId, response);
  }

  async close(): Promise<void> {
    this.#core.closing = true;
    this.#rejectCompacting(transportLost(NAME, "Claude Code session closed"));
    this.#core.queue.releaseProducer();
    await this.#proc.terminate();
    this.#core.queue.end();
  }

  // ── native frames ──

  #onFrame(frame: JsonObject) {
    if (this.#control.settle(frame)) return;
    const subagentId = str(frame.parent_tool_use_id) || null;
    switch (frame.type) {
      case "control_request":
        this.#onControlRequest(str(frame.request_id), obj(frame.request), subagentId);
        return;
      case "control_cancel_request":
        this.#core.withdraw(str(frame.request_id));
        return;
      case "system":
        if (frame.subtype === "init" && str(frame.session_id)) {
          const sid = str(frame.session_id);
          if (this.#sourceSessionId && sid === this.#sourceSessionId) {
            this.#forkIdentityRejected = true;
            this.#core.failTurn(
              new AgentError("protocol_error", "Claude Code fork returned the same native session ID"),
            );
            return;
          }
          if (this.#sessionId !== sid) this.#backgroundTasks.clear();
          this.#sessionId = sid;
          this.#core.setNativeId(sid);
          if (Array.isArray(frame.skills) && frame.skills.length > 0) {
            this.#discoveredSkills = mergeClaudeSkillEntries(this.#discoveredSkills, frame.skills);
          }
        }
        if (frame.subtype === "session_title_changed") {
          const title = sanitizeNativeTitle(str(frame.title));
          if (title && title !== this.#lastTitle) {
            this.#lastTitle = title;
            this.#titleEpoch += 1;
            const givenBy = str(frame.given_by);
            this.#core.emit({
              type: "session.title",
              title,
              source: givenBy === "user" ? "user" : givenBy === "ai" ? "auto" : "native",
            });
          }
        }
        if (frame.subtype === "compact_boundary") {
          const meta = obj(frame.compact_metadata);
          const preTokens = num(meta.pre_tokens);
          const postTokens = num(meta.post_tokens);
          const summary = str(frame.summary) || null;
          if (this.#compacting) {
            this.#compacting.sawBoundary = true;
            if (preTokens !== null) this.#compacting.preTokens = preTokens;
            if (postTokens !== null) this.#compacting.postTokens = postTokens;
            if (summary) this.#compacting.summary = summary;
          } else {
            this.#core.emit({
              type: "context.compacted",
              summary,
              tokensBefore: preTokens ?? this.#lastContextTokens,
              tokensAfter: postTokens,
            });
          }
        }
        if (frame.subtype === "api_retry") {
          const attempt = num(frame.attempt);
          const maxAttempts = num(frame.max_retries);
          const retryDelayMs = num(frame.retry_delay_ms);
          const errorStatus = num(frame.error_status);
          const errorKind = str(frame.error) || null;
          const retryErr = buildAgentError(errorKind || (errorStatus ? `HTTP ${errorStatus}` : "API error"), {
            fallback: "internal",
            nativeCode: errorKind,
            statusCode: errorStatus,
          });
          this.#core.emit({
            type: "status.notice",
            level: "retry",
            message: retryErr.message,
            code: retryErr.code,
            ...(attempt !== null && attempt > 0 ? { attempt: Math.trunc(attempt) } : {}),
            ...(maxAttempts !== null && maxAttempts > 0 ? { maxAttempts: Math.trunc(maxAttempts) } : {}),
            ...(retryDelayMs !== null && retryDelayMs >= 0 ? { retryDelayMs: Math.trunc(retryDelayMs) } : {}),
          });
          return;
        }
        if (frame.subtype === "elicitation_complete") {
          const elicitationId = str(frame.elicitation_id) || str(frame.elicitationId);
          const reqIdField = str(frame.request_id) || str(frame.requestId);
          const serverName = str(frame.mcp_server_name) || str(frame.server_name) || str(frame.serverName);
          for (const [reqId, pending] of [...this.#core.pending.entries()]) {
            if (pending.kind !== "elicitation" && pending.kind !== "elicitation_form") continue;
            if (elicitationId) {
              if (pending.elicitationId === elicitationId || reqId === elicitationId) {
                this.#core.withdraw(reqId);
              }
            } else if (reqIdField) {
              if (reqId === reqIdField) this.#core.withdraw(reqId);
            } else if (serverName && pending.serverName === serverName) {
              this.#core.withdraw(reqId);
            }
          }
          return;
        }
        if (frame.subtype === "status") {
          if (str(frame.status) === "compacting") {
            this.#core.emit({
              type: "status.notice",
              level: "info",
              title: "Compacting context",
              message: str(frame.message) || "Compacting conversation context…",
            });
          }
          return;
        }
        if (frame.subtype === "model_fallback") {
          const fromModel = str(frame.from_model) || str(frame.original_model) || str(frame.requested_model);
          const toModel = str(frame.to_model) || str(frame.fallback_model) || str(frame.model);
          const reason = str(frame.reason) || str(frame.message);
          const message =
            fromModel && toModel
              ? `Model fell back from ${fromModel} to ${toModel}${reason ? `: ${reason}` : ""}`
              : toModel
                ? `Model fell back to ${toModel}${reason ? `: ${reason}` : ""}`
                : reason || "Claude Code switched to a fallback model";
          this.#core.emit({
            type: "status.notice",
            level: "warning",
            title: "Model fallback",
            message,
          });
          return;
        }
        if (frame.subtype === "local_command_output") {
          const raw = (str(frame.content) || str(frame.output) || str(frame.text) || str(frame.message))
            .replace(/^<local-command-(?:stdout|stderr)>\s*/i, "")
            .replace(/\s*<\/local-command-(?:stdout|stderr)>$/i, "")
            .trim();
          if (raw) {
            const cmd = str(frame.command).trim();
            this.#core.emit({
              type: "status.notice",
              level: "info",
              ...(cmd ? { title: cmd } : {}),
              message: raw,
            });
          }
          return;
        }
        if (
          frame.subtype === "background_tasks_changed" ||
          frame.subtype === "task_updated" ||
          frame.subtype === "task_started" ||
          frame.subtype === "task_progress" ||
          frame.subtype === "task_notification"
        ) {
          this.#onTaskSystemFrame(frame, subagentId);
        }
        return;
      case "tool_progress": {
        if (this.#forkIdentityRejected || (this.#compacting && !subagentId)) return;
        const callId = str(frame.tool_use_id) || str(frame.call_id);
        if (!callId) return;
        const tool = this.#tools.get(callId);
        const toolName = str(frame.tool_name) || tool?.name || "";
        const elapsedSec = num(frame.elapsed_time_seconds);
        const progressText =
          str(frame.output) || str(frame.progress) || str(frame.message) || str(frame.status) || null;
        const title =
          str(frame.title) ||
          (toolName && elapsedSec !== null && elapsedSec >= 0
            ? `${tool ? toolTitle(tool.name, tool.input, this.#cwd) : toolName} (${Math.round(elapsedSec)}s)`
            : null);
        if (!progressText && !title) return;
        const ownerSub = subagentId ?? tool?.subagentId ?? null;
        this.#core.emit({
          type: "tool.updated",
          callId,
          title,
          outputDelta: progressText,
          diffs: null,
          ...(ownerSub ? { subagentId: ownerSub } : {}),
        });
        return;
      }
      case "rate_limit_event": {
        const info = obj(frame.rate_limit_info);
        const resetSec = extractRetryAfterSec(null, info);
        if (resetSec !== null) this.#lastRateLimitResetSec = resetSec;
        const status = str(info.status).trim().toLowerCase();
        const retryDelay = resetSec !== null ? { retryDelayMs: Math.max(0, Math.trunc(resetSec * 1000)) } : {};
        if (status === "allowed") {
          this.#lastRateLimitNoticeKey = null;
          return;
        }
        if (status === "rejected" || status === "allowed_warning") {
          const rateLimitType = str(info.rateLimitType).trim() || str(info.rate_limit_type).trim();
          const noticeKey = `${status}:${rateLimitType}`;
          if (this.#lastRateLimitNoticeKey !== noticeKey) {
            this.#lastRateLimitNoticeKey = noticeKey;
            const windowLabel = formatClaudeRateLimitWindow(rateLimitType);
            const windowPart = windowLabel ? `${windowLabel} ` : "";
            const utilization = num(info.utilization);
            const pct =
              utilization !== null && utilization > 0 && utilization <= 1 ? `${Math.round(utilization * 100)}%` : null;
            const resetText = resetSec !== null ? formatResetDuration(resetSec) : null;
            const message =
              status === "rejected"
                ? `Claude Code ${windowPart}rate limit reached${resetText ? ` (resets in ${resetText})` : ""}.`
                : `Approaching Claude Code ${windowPart}rate limit${pct ? ` (${pct} used)` : ""}${resetText ? `, resets in ${resetText}` : ""}.`;
            this.#core.emit({
              type: "status.notice",
              level: "warning",
              title: status === "rejected" ? "Rate limit reached" : "Rate limit warning",
              message,
              code: "rate_limited",
              ...retryDelay,
            });
          }
        } else if (resetSec !== null) {
          this.#core.emit({
            type: "status.notice",
            level: "info",
            title: "Claude rate limit",
            message: str(info.message) || "Claude rate limit status updated",
            code: "rate_limited",
            ...retryDelay,
          });
        }
        return;
      }
      case "auth_status": {
        const authErr = str(frame.error).trim();
        if (authErr) {
          this.#lastAuthError = authErr;
          this.#core.emit({
            type: "status.notice",
            level: "warning",
            title: "Claude Code authentication",
            message: authErr,
            code: "auth_required",
          });
        }
        return;
      }
      case "stream_event":
        if (this.#forkIdentityRejected) return;
        if (this.#compacting && !subagentId) {
          const ev = obj(frame.event);
          if (ev.type === "content_block_delta") {
            const delta = obj(ev.delta);
            if (delta.type === "text_delta" && str(delta.text)) {
              this.#compacting.textParts.push(str(delta.text));
            }
          }
          return;
        }
        this.#onStreamEvent(obj(frame.event), subagentId);
        return;
      case "assistant": {
        if (this.#forkIdentityRejected) return;
        const rawErrCode = str(frame.error) || str(frame.api_error_type) || str(frame.api_error_code) || null;
        const isApiError =
          Boolean(rawErrCode) || frame.isApiErrorMessage === true || frame.is_api_error_message === true;
        if (!subagentId && isApiError) {
          const msgObj = obj(frame.message);
          const errText = contentText(msgObj.content).trim() || null;
          const rawStatus = num(frame.api_error_status ?? frame.error_status);
          this.#lastAssistantError = {
            nativeCode: rawErrCode,
            statusCode:
              rawStatus !== null && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
                ? rawStatus
                : null,
            message: errText,
          };
          return;
        }
        if (this.#compacting && !subagentId) {
          const msgObj = obj(frame.message);
          const msgUsage = obj(msgObj.usage);
          if (Object.keys(msgUsage).length > 0) {
            const cacheReadTokens = Math.max(0, Math.trunc(num(msgUsage.cache_read_input_tokens) ?? 0));
            const cacheWriteTokens = Math.max(0, Math.trunc(num(msgUsage.cache_creation_input_tokens) ?? 0));
            this.#lastAssistantUsage = {
              inputTokens: Math.max(
                0,
                Math.trunc((num(msgUsage.input_tokens) ?? 0) + cacheReadTokens + cacheWriteTokens),
              ),
              outputTokens: Math.max(0, Math.trunc(num(msgUsage.output_tokens) ?? 0)),
              cacheReadTokens,
              cacheWriteTokens,
            };
          }
          const txt = contentText(msgObj.content).trim();
          if (txt && this.#compacting.textParts.length === 0) {
            this.#compacting.textParts.push(txt);
          }
          return;
        }
        if (!subagentId) {
          const uuid = str(frame.uuid);
          if (uuid) this.#core.emit({ type: "turn.nativeAnchor", nativeTurnId: uuid });
        }
        this.#onAssistant(obj(frame.message), subagentId);
        return;
      }
      case "user": {
        if (this.#forkIdentityRejected) return;
        if (this.#compacting && !subagentId && (frame.isCompactSummary === true || this.#compacting.sawBoundary)) {
          const txt = contentText(obj(frame.message).content).trim();
          if (txt) this.#compacting.summaryBody = txt;
          return;
        }
        const frameSessionId = str(frame.session_id);
        const sessionMatches = !frameSessionId || frameSessionId === this.#sessionId;
        this.#onToolResults(
          obj(frame.message),
          subagentId,
          sessionMatches ? frame.tool_use_result : undefined,
          sessionMatches,
        );
        return;
      }
      case "result":
        if (this.#forkIdentityRejected) return;
        this.#onResult(frame);
        return;
      default:
        return;
    }
  }

  #onControlRequest(requestId: string, request: JsonObject, frameSubagentId: string | null = null) {
    if (!requestId || this.#core.pending.has(requestId)) return;
    const taskId = str(request.task_id);
    const agentId = str(request.agent_id);
    const subagentId =
      frameSubagentId ||
      str(request.parent_tool_use_id) ||
      (taskId ? (this.#taskToSubagent.get(taskId) ?? null) : null) ||
      (agentId ? (this.#taskToSubagent.get(agentId) ?? (this.#activeSubagents.has(agentId) ? agentId : null)) : null) ||
      null;
    const subProp = subagentId ? { subagentId } : {};
    if (request.subtype === "elicitation") {
      const serverName = str(request.mcp_server_name) || str(request.server_name) || str(request.serverName) || null;
      const message =
        str(request.message) || (serverName ? `${serverName} requested input` : "MCP server requested input");
      const elicitationId = str(request.elicitation_id) || str(request.elicitationId) || null;
      const url = str(request.url) || null;
      const schema = obj(request.requested_schema ?? request.requestedSchema);
      const rawMode = str(request.mode).toLowerCase();
      const mode: "form" | "url" =
        rawMode === "url" || (!rawMode && Boolean(url) && Object.keys(obj(schema.properties)).length === 0)
          ? "url"
          : "form";
      if (mode === "form") {
        const { questions, fields } = parseElicitationForm(schema, {
          header: serverName || str(schema.title).trim() || null,
          message,
        });
        if (questions.length > 0) {
          const requiredKeys = new Set(arr(schema.required).map(str));
          const fieldsWithRequired: ClaudeElicitationField[] = fields.map((field, idx) => ({
            ...field,
            required: questions[idx]?.required ?? requiredKeys.has(field.key),
          }));
          this.#core.pending.set(requestId, {
            kind: "elicitation_form",
            elicitationId,
            serverName,
            fields: fieldsWithRequired,
          });
          this.#core.emit({ type: "question.requested", requestId, questions, skipPolicy: "request", ...subProp });
          return;
        }
      }
      const canAccept = mode === "url" || (mode === "form" && arr(schema.required).length === 0);
      const options: PermissionOption[] = [];
      if (canAccept) {
        options.push({
          id: "accept",
          label: mode === "url" ? "Completed" : "Allow once",
          kind: "allow_once",
          requiresUserInput: true,
        });
      }
      options.push(
        { id: "decline", label: "Deny", kind: "reject_once" },
        { id: "cancel", label: "Cancel", kind: "reject_once" },
      );
      this.#core.pending.set(requestId, { kind: "elicitation", mode, elicitationId, serverName, canAccept });
      const title = serverName ? `${serverName}: ${message}` : message;
      const detail = mode === "url" ? url : null;
      const riskView = buildApprovalRiskView({
        title,
        detail,
        toolKind: mode === "url" ? "fetch" : "mcp",
        cwd: this.#cwd,
        rawPayload: request,
      });
      this.#core.emit({
        type: "permission.requested",
        requestId,
        toolCallId: null,
        title,
        detail,
        options,
        riskView,
        ...subProp,
      });
      return;
    }
    if (request.subtype !== "can_use_tool") {
      void this.#proc
        .write({
          type: "control_response",
          response: {
            subtype: "error",
            request_id: requestId,
            error: `Unsupported control request ${str(request.subtype)}`,
          },
        })
        .catch(() => {});
      return;
    }
    const toolName = str(request.tool_name);
    const input = obj(request.input);
    if (toolName === "AskUserQuestion") {
      const questionIds = new Map<string, string>();
      const questions: QuestionSpec[] = arr(input.questions).map((q, index) => {
        const question = obj(q);
        const id = `q${index}`;
        questionIds.set(id, str(question.question));
        return {
          id,
          header: str(question.header) || null,
          prompt: str(question.question),
          options: arr(question.options).map((o) => ({
            label: str(obj(o).label),
            description: str(obj(o).description) || null,
          })),
          multiSelect: question.multiSelect === true,
          allowOther: true,
        };
      });
      if (
        !questions.length ||
        questions.some((q) => !q.prompt.trim()) ||
        new Set(questionIds.values()).size !== questions.length
      ) {
        void this.#control
          .respond(requestId, { behavior: "deny", message: "Missing or ambiguous question." })
          .catch(() => {});
        return;
      }
      this.#core.pending.set(requestId, { kind: "question", input, questionIds, toolUseId: str(request.tool_use_id) });
      this.#core.emit({ type: "question.requested", requestId, questions, skipPolicy: "request", ...subProp });
      return;
    }
    const suggestions = arr(request.permission_suggestions);
    const destination = str(obj(suggestions[0]).destination);
    const options: PermissionOption[] = [{ id: "allow", label: "Allow once", kind: "allow_once" }];
    if (suggestions.length > 0) {
      options.push({
        id: "allow_always",
        label: destination === "session" ? "Allow for session" : "Allow always",
        kind: "allow_always",
      });
    }
    options.push(
      { id: "deny", label: "Deny", kind: "reject_once" },
      { id: "deny_interrupt", label: "Deny and stop turn", kind: "reject_once" },
    );
    this.#core.pending.set(requestId, { kind: "permission", input, suggestions });
    const title = str(request.title) || toolTitle(str(request.display_name) || toolName, input, this.#cwd);
    const baseDetail = [str(request.description), str(request.decision_reason), str(request.blocked_path)]
      .filter(Boolean)
      .join("\n");
    const planText = toolName === "ExitPlanMode" ? str(input.plan).trim() : "";
    const detail =
      planText && !baseDetail.includes(planText)
        ? baseDetail
          ? `${baseDetail}\n\n${planText}`
          : planText
        : baseDetail;
    const toolKind = normalizeApprovalToolKind(claudeToolKind(toolName), toolName);
    const command = extractApprovalCommand(input);
    const cwd = extractApprovalCwd(input) ?? this.#cwd;
    const paths = extractApprovalPaths(input, str(request.blocked_path));
    const riskView = buildApprovalRiskView({
      title,
      detail: detail || null,
      toolKind,
      command,
      cwd,
      paths,
      rawPayload: Object.keys(input).length > 0 ? input : undefined,
    });
    this.#core.emit({
      type: "permission.requested",
      requestId,
      toolCallId: str(request.tool_use_id) || null,
      title,
      detail: detail || null,
      options,
      riskView,
      ...subProp,
    });
  }

  #onStreamEvent(event: JsonObject, subagentId: string | null) {
    const scope = subagentId ?? "root";
    const index = num(event.index) ?? -1;
    const blockMapKey = `${scope}:${index}`;
    const subProp = subagentId ? { subagentId } : {};
    switch (event.type) {
      case "message_start": {
        const messageId = str(obj(event.message).id) || randomUUID();
        this.#messageIds.set(scope, messageId);
        this.#streamedMessages.add(messageId);
        return;
      }
      case "content_block_start": {
        const block = obj(event.content_block);
        let messageId = this.#messageIds.get(scope);
        if (!messageId) {
          messageId = randomUUID();
          this.#messageIds.set(scope, messageId);
        }
        const key = `${messageId}:${index}`;
        if (block.type === "text") {
          this.#blocks.set(blockMapKey, { kind: "text", key, text: "", toolName: "", subagentId });
        } else if (block.type === "thinking") {
          this.#blocks.set(blockMapKey, { kind: "thinking", key, text: "", toolName: "", subagentId });
        } else if (block.type === "redacted_thinking") {
          // Opaque encrypted safety-thinking payload — intentionally ignored.
        } else if (block.type === "tool_use" || block.type === "server_tool_use") {
          const initialInput = obj(block.input);
          this.#blocks.set(blockMapKey, {
            kind: "tool",
            key: str(block.id),
            text: "",
            toolName: str(block.name),
            subagentId,
            ...(Object.keys(initialInput).length > 0 ? { initialInput } : {}),
          });
        } else if (isServerToolResultBlock(str(block.type))) {
          if (block.content !== undefined) {
            this.#onServerToolResult(block, subagentId);
          }
        }
        return;
      }
      case "content_block_delta": {
        const block = this.#blocks.get(blockMapKey);
        const delta = obj(event.delta);
        if (!block) return;
        if (delta.type === "text_delta" && block.kind === "text") {
          block.text += str(delta.text);
          this.#core.emit({ type: "text.delta", key: block.key, delta: str(delta.text), ...subProp });
        } else if (delta.type === "thinking_delta" && block.kind === "thinking") {
          block.text += str(delta.thinking);
          this.#core.emit({ type: "reasoning.delta", key: block.key, delta: str(delta.thinking), ...subProp });
        } else if (delta.type === "input_json_delta" && block.kind === "tool") {
          block.text += str(delta.partial_json);
        }
        return;
      }
      case "content_block_stop": {
        const block = this.#blocks.get(blockMapKey);
        if (!block) return;
        this.#blocks.delete(blockMapKey);
        if (block.kind === "text") {
          this.#core.emit({ type: "text.done", key: block.key, text: block.text, ...subProp });
        } else if (block.kind === "thinking") {
          this.#core.emit({ type: "reasoning.done", key: block.key, text: block.text, ...subProp });
        } else {
          let input: JsonObject = block.initialInput ?? {};
          if (block.text.trim()) {
            try {
              input = obj(JSON.parse(block.text));
            } catch {
              input = block.initialInput ?? {};
            }
          }
          this.#toolStarted(block.key, block.toolName, input, block.subagentId);
        }
        return;
      }
      default:
        return;
    }
  }

  #onTaskSystemFrame(frame: JsonObject, subagentId: string | null) {
    if (this.#forkIdentityRejected || (str(frame.session_id) && frame.session_id !== this.#sessionId)) return;
    if (frame.skip_transcript === true) return;
    const taskId = str(frame.task_id);
    const toolUseId = str(frame.tool_use_id);
    const taskType = str(frame.task_type);
    const subagentType = str(frame.subagent_type) || null;
    const knownTool = toolUseId ? this.#tools.get(toolUseId) : undefined;
    const isAgentTask =
      Boolean(knownTool?.isSubagent) ||
      Boolean(subagentType) ||
      taskType === "local_agent" ||
      taskType === "remote_agent" ||
      taskType === "in_process_teammate" ||
      taskType === "subagent" ||
      (taskId !== "" && this.#taskToSubagent.has(taskId)) ||
      (toolUseId !== "" && this.#activeSubagents.has(toolUseId));
    if (!isAgentTask) {
      if (
        subagentId ||
        knownTool?.subagentId ||
        frame.parent_task_id ||
        frame.ambient ||
        frame.subtype === "task_progress"
      )
        return;
      const tasks = this.#backgroundTasks.apply(frame);
      if (tasks) this.#core.emit({ type: "tasks.updated", nativeId: this.#sessionId, tasks });
      return;
    }
    if (frame.subtype === "task_updated") return;

    const parentTaskId = str(frame.parent_task_id);
    const parentSubId = (parentTaskId ? (this.#taskToSubagent.get(parentTaskId) ?? null) : null) ?? subagentId;
    let resolvedId = toolUseId || this.#taskToSubagent.get(taskId);
    if (!resolvedId && taskId && frame.subtype === "task_started") {
      // Some Claude versions omit tool_use_id until task_progress. Never
      // invent a sibling for a pending Agent call or join on a title alone.
      const prompt = str(frame.prompt).trim();
      const linked = new Set(this.#taskToSubagent.values());
      const candidates = [...this.#activeSubagents].filter((id) => {
        const tool = this.#tools.get(id);
        return (
          tool?.isSubagent &&
          !linked.has(id) &&
          tool.subagentId === parentSubId &&
          (!prompt || str(tool.input.prompt).trim() === prompt) &&
          (!subagentType || !tool.input.subagent_type || tool.input.subagent_type === subagentType)
        );
      });
      if (candidates.length > 1 || (candidates.length && !prompt)) return;
      resolvedId = candidates[0] ?? taskId;
    }
    if (!resolvedId) return;
    if (taskId) this.#taskToSubagent.set(taskId, resolvedId);

    if (frame.subtype === "task_started") {
      if (this.#completedTools.has(resolvedId) && !this.#activeSubagents.has(resolvedId)) return;
      const title = str(frame.description) || subagentType || "Subagent";
      const prompt = str(frame.prompt) || null;
      if (!this.#activeSubagents.has(resolvedId)) {
        this.#activeSubagents.add(resolvedId);
        if (knownTool?.background) this.#backgroundSubagents.add(resolvedId);
        this.#core.emit({
          type: "subagent.started",
          subagentId: resolvedId,
          parentToolCallId: toolUseId || null,
          ...(parentSubId && parentSubId !== resolvedId ? { parentSubagentId: parentSubId } : {}),
          title,
          ...(subagentType ? { role: subagentType } : {}),
          ...(prompt ? { prompt } : {}),
          ...(knownTool?.background ? { background: true } : {}),
        });
      } else {
        this.#core.emit({
          type: "subagent.updated",
          subagentId: resolvedId,
          title,
          ...(subagentType ? { role: subagentType } : {}),
          status: "running",
        });
      }
      return;
    }

    if (frame.subtype === "task_progress") {
      if (!this.#activeSubagents.has(resolvedId)) return;
      const lastTool = str(frame.last_tool_name);
      const summary = compactSubagentSummary(
        str(frame.summary) || str(frame.description) || (lastTool ? `Running ${lastTool}` : null),
      );
      this.#core.emit({
        type: "subagent.updated",
        subagentId: resolvedId,
        status: "running",
        ...(summary ? { summary } : {}),
      });
      return;
    }

    if (frame.subtype === "task_notification") {
      if (!this.#activeSubagents.has(resolvedId)) return;
      this.#activeSubagents.delete(resolvedId);
      this.#backgroundSubagents.delete(resolvedId);
      const rawStatus = str(frame.status).toLowerCase();
      const status: "completed" | "failed" | "interrupted" =
        rawStatus === "failed" || rawStatus === "error"
          ? "failed"
          : rawStatus === "stopped" ||
              rawStatus === "killed" ||
              rawStatus === "cancelled" ||
              rawStatus === "interrupted"
            ? "interrupted"
            : "completed";
      const rawOutput = str(frame.summary) || str(frame.result) || null;
      this.#core.emit({
        type: "subagent.done",
        subagentId: resolvedId,
        status,
        summary: compactSubagentSummary(rawOutput),
        ...(rawOutput ? { output: rawOutput } : {}),
      });
    }
  }

  #toolStarted(callId: string, name: string, input: JsonObject, subagentId: string | null) {
    if (!callId || this.#tools.has(callId)) return;
    const detected = detectSubagentToolCall(ID, { name, input });
    const isSubagent = detected !== null;
    const background = detected?.background ?? false;
    this.#tools.set(callId, { name, input, isSubagent, background, subagentId });
    if (detected && !this.#activeSubagents.has(callId)) {
      this.#activeSubagents.add(callId);
      if (background) this.#backgroundSubagents.add(callId);
      this.#core.emit({
        type: "subagent.started",
        subagentId: callId,
        parentToolCallId: callId,
        ...(subagentId ? { parentSubagentId: subagentId } : {}),
        title: detected.title,
        ...(detected.role ? { role: detected.role } : {}),
        ...(detected.prompt ? { prompt: detected.prompt } : {}),
        ...(detected.model ? { model: detected.model } : {}),
        ...(background ? { background: true } : {}),
      });
    }
    this.#core.emit({
      type: "tool.started",
      callId,
      toolKind: claudeToolKind(name),
      title: toolTitle(name, input, this.#cwd),
      input,
      locations: toolLocations(name, input, this.#cwd),
      ...(subagentId ? { subagentId } : {}),
    });
    if (name === "TodoWrite") {
      const entries = claudeTodoPlan(input);
      if (entries) this.#core.emit({ type: "plan.updated", entries, ...(subagentId ? { subagentId } : {}) });
    }
  }

  #onServerToolResult(block: JsonObject, subagentId: string | null) {
    const callId = str(block.tool_use_id);
    if (!callId || this.#completedTools.has(callId)) return;
    this.#completedTools.add(callId);
    const { output, failed } = formatServerToolResult(block);
    const knownTool = this.#tools.get(callId);
    const fallbackMeta = knownTool ? null : serverToolResultFallbackMeta(str(block.type));
    const ownerSub = subagentId ?? knownTool?.subagentId ?? null;
    this.#core.emit({
      type: "tool.done",
      callId,
      status: failed ? "failed" : "completed",
      ...(fallbackMeta ? { details: { toolKind: fallbackMeta.toolKind, title: fallbackMeta.title, input: {} } } : {}),
      output,
      exitCode: null,
      diffs: null,
      ...(ownerSub ? { subagentId: ownerSub } : {}),
    });
  }

  #onAssistant(message: JsonObject, subagentId: string | null) {
    if (!subagentId) {
      const msgUsage = obj(message.usage);
      if (Object.keys(msgUsage).length > 0) {
        const cacheReadTokens = Math.max(0, Math.trunc(num(msgUsage.cache_read_input_tokens) ?? 0));
        const cacheWriteTokens = Math.max(0, Math.trunc(num(msgUsage.cache_creation_input_tokens) ?? 0));
        this.#lastAssistantUsage = {
          inputTokens: Math.max(0, Math.trunc((num(msgUsage.input_tokens) ?? 0) + cacheReadTokens + cacheWriteTokens)),
          outputTokens: Math.max(0, Math.trunc(num(msgUsage.output_tokens) ?? 0)),
          cacheReadTokens,
          cacheWriteTokens,
        };
      }
    }
    const messageId = str(message.id);
    const streamed = messageId !== "" && this.#streamedMessages.has(messageId);
    const subProp = subagentId ? { subagentId } : {};
    arr(message.content).forEach((b, index) => {
      const block = obj(b);
      const blockType = str(block.type);
      if (blockType === "tool_use" || blockType === "server_tool_use") {
        this.#toolStarted(str(block.id), str(block.name), obj(block.input), subagentId);
        return;
      }
      if (isServerToolResultBlock(blockType)) {
        this.#onServerToolResult(block, subagentId);
        return;
      }
      if (blockType === "redacted_thinking") return;
      if (streamed) return;
      const key = `${messageId || randomUUID()}:${index}`;
      if (blockType === "text" && str(block.text)) {
        this.#core.emit({ type: "text.delta", key, delta: str(block.text), ...subProp });
        this.#core.emit({ type: "text.done", key, text: str(block.text), ...subProp });
      } else if (blockType === "thinking" && str(block.thinking)) {
        this.#core.emit({ type: "reasoning.delta", key, delta: str(block.thinking), ...subProp });
        this.#core.emit({ type: "reasoning.done", key, text: str(block.thinking), ...subProp });
      }
    });
  }

  #onToolResults(message: JsonObject, subagentId: string | null, rawFrameResult: unknown, sessionMatches: boolean) {
    const content = arr(message.content);
    const frameResultArray = Array.isArray(rawFrameResult) ? rawFrameResult : null;
    const frameResultObj = obj(rawFrameResult);
    const toolResultCount = content.filter((b) => obj(b).type === "tool_result").length;
    let toolResultIdx = 0;
    let latestPlanEntries: PlanEntry[] | null = null;
    for (const b of content) {
      const block = obj(b);
      if (block.type !== "tool_result") continue;
      const idx = toolResultIdx++;
      const callId = str(block.tool_use_id);
      const tool = this.#tools.get(callId);
      let output = contentText(block.content) || null;
      const skipped =
        sessionMatches &&
        tool?.name === "AskUserQuestion" &&
        this.#skippedQuestions.has(callId) &&
        output === SKIPPED_QUESTION;
      const failed = block.is_error === true && !skipped;
      if (!failed && tool?.name === "ExitPlanMode") {
        const planText = str(tool.input.plan).trim();
        if (planText) {
          output = output ? (output.includes(planText) ? output : `${output}\n\n${planText}`) : planText;
        }
      }
      const blockOwnResult = obj(block.tool_use_result);
      const blockResult: JsonObject =
        Object.keys(blockOwnResult).length > 0
          ? blockOwnResult
          : frameResultArray
            ? obj(frameResultArray[idx])
            : toolResultCount === 1
              ? frameResultObj
              : {};
      if (
        sessionMatches &&
        tool &&
        tool.subagentId === subagentId &&
        (tool.name === "TaskCreate" || tool.name === "TaskList" || tool.name === "TaskUpdate")
      ) {
        if (!tool.reported) {
          tool.reported = true;
          if (!failed) {
            const plan = this.#taskPlans.get(subagentId) ?? new ClaudeTaskPlan();
            const entries = plan.apply(tool.name, tool.input, blockResult, output ?? "");
            if (entries) {
              this.#taskPlans.set(subagentId, plan);
              latestPlanEntries = entries;
            }
          }
        }
      }
      if (tool?.isSubagent) {
        if ((!tool.background || failed) && this.#activeSubagents.has(callId)) {
          this.#activeSubagents.delete(callId);
          this.#backgroundSubagents.delete(callId);
          this.#core.emit({
            type: "subagent.done",
            subagentId: callId,
            status: failed ? "failed" : "completed",
            summary: compactSubagentSummary(output),
            ...(output ? { output } : {}),
          });
        } else if (tool.background && !failed && this.#activeSubagents.has(callId)) {
          this.#backgroundSubagents.add(callId);
          this.#core.emit({
            type: "subagent.updated",
            subagentId: callId,
            status: "running",
            background: true,
            ...(output ? { summary: compactSubagentSummary(output) } : {}),
          });
        }
      }
      let exitCode: number | null = null;
      if (tool && (tool.name === "Bash" || tool.name === "PowerShell")) {
        const rawExit = num(blockResult.exitCode ?? blockResult.exit_code ?? blockResult.exitStatus);
        if (rawExit !== null && Number.isFinite(rawExit)) {
          exitCode = Math.trunc(rawExit);
        }
      }
      this.#core.emit({
        type: "tool.done",
        callId,
        status: failed ? "failed" : "completed",
        output,
        exitCode,
        diffs: tool && !failed ? claudeDiffs(tool.name, tool.input, this.#cwd, blockResult) : null,
        ...(subagentId ? { subagentId } : {}),
      });
    }
    if (latestPlanEntries) {
      this.#core.emit({ type: "plan.updated", entries: latestPlanEntries, ...(subagentId ? { subagentId } : {}) });
    }
  }

  #onResult(frame: JsonObject) {
    this.#backgroundTasks.endTurn();
    const compacting = this.#compacting;
    if (compacting) {
      this.#compacting = null;
      clearTimeout(compacting.timer);
      const usage = obj(frame.usage);
      const lastUsage = this.#lastAssistantUsage;
      this.#lastAssistantUsage = null;
      this.#tools.clear();
      this.#completedTools.clear();
      this.#blocks.clear();
      this.#messageIds.clear();
      this.#streamedMessages.clear();
      const lastErr = this.#lastAssistantError;
      const lastAuthErr = this.#lastAuthError;
      this.#lastAssistantError = null;
      this.#lastAuthError = null;
      this.#lastRateLimitResetSec = null;
      this.#lastRateLimitNoticeKey = null;

      const errorsText = arr(frame.errors).map(str).filter(Boolean).join("; ");
      const resultText = (str(frame.result) || compacting.textParts.join("")).trim();
      const succeeded = frame.subtype === "success" && frame.is_error !== true && str(frame.stop_reason) !== "refusal";
      if (!succeeded) {
        const msg =
          errorsText || resultText || lastErr?.message || lastAuthErr || "Claude Code failed to compact context";
        compacting.reject(buildAgentError(msg, { fallback: "internal", nativeCode: lastErr?.nativeCode ?? null }));
        return;
      }
      if (
        !compacting.sawBoundary &&
        resultText &&
        /nothing to compact|too short|not enough|cannot compact|no messages|no conversation/i.test(resultText)
      ) {
        compacting.reject(new AgentError("invalid_request", resultText));
        return;
      }

      const modelUsage = Object.values(obj(frame.modelUsage)).map(obj);
      const rawCw =
        modelUsage
          .map((m) => num(m.contextWindow))
          .find((v) => v !== null && Number.isFinite(v) && Math.trunc(v) > 0) ?? null;
      const contextWindow = rawCw !== null ? Math.trunc(rawCw) : this.#lastContextWindow;
      if (contextWindow !== null) this.#lastContextWindow = contextWindow;
      const tokensBefore = compacting.preTokens ?? this.#lastContextTokens;
      const rawOut = num(usage.output_tokens) ?? lastUsage?.outputTokens ?? null;
      const summaryEst = compacting.summaryBody ? Math.max(1, Math.ceil(compacting.summaryBody.length / 4)) : null;
      const postTokens =
        compacting.postTokens ??
        summaryEst ??
        (compacting.sawBoundary && rawOut !== null && rawOut > 0 && (tokensBefore === null || rawOut < tokensBefore)
          ? Math.trunc(rawOut)
          : null);
      if (postTokens !== null) {
        this.#lastContextTokens = postTokens;
        this.#core.emit({
          type: "usage",
          scope: "context",
          inputTokens: postTokens,
          outputTokens: 0,
          contextTokens: postTokens,
          contextWindow,
        });
      }
      const compactSummary =
        compacting.summary ||
        (compacting.summaryBody ? compacting.summaryBody.replace(/\s+/g, " ").trim().slice(0, 280) : null) ||
        compacting.instructions ||
        null;
      this.#core.emit({
        type: "context.compacted",
        summary: compactSummary,
        tokensBefore,
        tokensAfter: postTokens,
      });
      compacting.resolve();
      return;
    }

    const usage = obj(frame.usage);
    const lastUsage = this.#lastAssistantUsage;
    this.#lastAssistantUsage = null;
    if (lastUsage || Object.keys(usage).length > 0) {
      const modelUsage = Object.values(obj(frame.modelUsage)).map(obj);
      const rawCw =
        modelUsage
          .map((m) => num(m.contextWindow))
          .find((v) => v !== null && Number.isFinite(v) && Math.trunc(v) > 0) ?? null;
      const contextWindow = rawCw !== null ? Math.trunc(rawCw) : null;
      if (contextWindow !== null) this.#lastContextWindow = contextWindow;
      // Result usage covers the whole prompt. The last assistant message only
      // describes the final request, which determines context occupancy.
      const count = (raw: unknown, fallback = 0) => {
        const value = num(raw);
        return value !== null && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : fallback;
      };
      const cacheRead = count(usage.cache_read_input_tokens, lastUsage?.cacheReadTokens);
      const cacheWrite = count(usage.cache_creation_input_tokens, lastUsage?.cacheWriteTokens);
      const lastFresh = lastUsage ? lastUsage.inputTokens - lastUsage.cacheReadTokens - lastUsage.cacheWriteTokens : 0;
      const inputTokens = count(usage.input_tokens, lastFresh) + cacheRead + cacheWrite;
      const outputTokens = count(usage.output_tokens, lastUsage?.outputTokens);
      const contextTokens = lastUsage ? lastUsage.inputTokens + lastUsage.outputTokens : 0;
      const costUsd = num(frame.total_cost_usd);
      if (inputTokens > 0) this.#lastContextTokens = contextTokens || inputTokens + outputTokens;
      this.#core.emit({
        type: "usage",
        ...(contextTokens && contextTokens !== inputTokens + outputTokens ? { scope: "turn", contextTokens } : {}),
        inputTokens,
        outputTokens,
        ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
        ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
        contextWindow,
        ...(costUsd !== null ? { costUsd } : {}),
      });
    }
    this.#tools.clear();
    this.#completedTools.clear();
    this.#blocks.clear();
    this.#messageIds.clear();
    this.#streamedMessages.clear();
    const interrupted = this.#interrupting;
    this.#interrupting = false;
    const stopReason = str(frame.stop_reason);
    const succeeded =
      !interrupted && frame.subtype === "success" && frame.is_error !== true && stopReason !== "refusal";
    for (const subId of [...this.#activeSubagents]) {
      if (succeeded && this.#backgroundSubagents.has(subId)) continue;
      this.#activeSubagents.delete(subId);
      this.#backgroundSubagents.delete(subId);
      this.#core.emit({
        type: "subagent.done",
        subagentId: subId,
        status: succeeded ? "completed" : interrupted ? "interrupted" : "failed",
        summary: null,
      });
    }
    if (interrupted) {
      this.#lastRateLimitNoticeKey = null;
      return this.#core.endTurn("interrupted");
    }
    if (succeeded) {
      this.#lastRateLimitNoticeKey = null;
      const rawDenials = arr(frame.permission_denials).filter((entry) => {
        const denial = obj(entry);
        return str(denial.tool_name) !== "AskUserQuestion" || !this.#skippedQuestions.has(str(denial.tool_use_id));
      });
      if (rawDenials.length > 0) {
        const deniedOrder: string[] = [];
        const deniedCounts = new Map<string, number>();
        for (const entry of rawDenials) {
          const name =
            typeof entry === "string"
              ? entry.trim()
              : str(obj(entry).tool_name).trim() || str(obj(entry).name).trim() || "tool";
          if (!name) continue;
          if (!deniedCounts.has(name)) deniedOrder.push(name);
          deniedCounts.set(name, (deniedCounts.get(name) ?? 0) + 1);
        }
        if (deniedOrder.length > 0) {
          const formatted = deniedOrder
            .map((name) => {
              const count = deniedCounts.get(name) ?? 1;
              return count > 1 ? `${name} (×${count})` : name;
            })
            .join(", ");
          this.#core.emit({
            type: "status.notice",
            level: "warning",
            title: "Permission denied",
            message:
              rawDenials.length === 1
                ? `Claude Code was blocked from running ${formatted}.`
                : `Claude Code was blocked from running ${rawDenials.length} tool calls: ${formatted}.`,
          });
        }
      }
      return this.#core.endTurn("completed");
    }
    const lastErr = this.#lastAssistantError;
    const lastAuthErr = this.#lastAuthError;
    const rateLimitReset = this.#lastRateLimitResetSec;
    this.#lastAssistantError = null;
    this.#lastAuthError = null;
    this.#lastRateLimitResetSec = null;
    this.#lastRateLimitNoticeKey = null;

    const rawSubtype = str(frame.subtype);
    const nonSuccessSubtype = rawSubtype && rawSubtype !== "success" ? rawSubtype : null;
    const errorsText = arr(frame.errors).map(str).filter(Boolean).join("; ");
    const resultText = str(frame.result);
    const defaultSubtypeMessage =
      nonSuccessSubtype === "error_max_turns"
        ? "Reached maximum number of turns"
        : nonSuccessSubtype === "error_max_budget_usd"
          ? "Reached maximum budget limit for this session"
          : nonSuccessSubtype === "error_max_structured_output_retries"
            ? "Failed to produce valid structured output after retries"
            : null;
    const rawMessage =
      errorsText ||
      resultText ||
      lastErr?.message ||
      lastAuthErr ||
      defaultSubtypeMessage ||
      nonSuccessSubtype ||
      "Claude Code turn failed";
    const nativeCode =
      lastErr?.nativeCode ||
      str(frame.api_error_type) ||
      str(frame.api_error_code) ||
      nonSuccessSubtype ||
      (stopReason === "refusal" ? "refusal" : null) ||
      (lastAuthErr ? "authentication_failed" : null);
    const rawStatus = num(frame.api_error_status ?? frame.error_status);
    const statusCode =
      rawStatus !== null && Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
        ? rawStatus
        : (lastErr?.statusCode ?? null);
    const detailParts = [
      errorsText && resultText && resultText !== errorsText ? resultText : null,
      lastErr?.message && lastErr.message !== rawMessage && !rawMessage.includes(lastErr.message)
        ? lastErr.message
        : null,
      lastAuthErr && lastAuthErr !== rawMessage ? lastAuthErr : null,
    ].filter((v): v is string => Boolean(v));

    this.#core.failTurn(
      buildAgentError(rawMessage, {
        fallback: "internal",
        defaultMessage: "Claude Code turn failed",
        nativeCode,
        statusCode,
        retryAfterSec: rateLimitReset,
        detail: detailParts.length > 0 ? detailParts.join("\n") : null,
      }),
    );
  }
}

const CLAUDE_SESSION_CACHE_MAX = 200;
const CLAUDE_HEAD_BYTES = 64 * 1024;
const CLAUDE_TAIL_BYTES = 32 * 1024;
const CLAUDE_EXACT_STREAM_MAX_BYTES = 2 * 1024 * 1024;
const CLAUDE_STREAM_CHUNK_BYTES = 64 * 1024;

interface CachedClaudeSessionMeta {
  mtimeMs: number;
  size: number;
  title: string | null;
  preview: string | null;
  turnCount: number;
  pureSidechain: boolean;
}

const claudeSessionMetaCache = new Map<string, CachedClaudeSessionMeta>();

interface ClaudeScannedLines {
  preview: string | null;
  turnCount: number;
  customTitle: string | null;
  aiTitle: string | null;
  summary: string | null;
  agentName: string | null;
  sidechainMessages: number;
  mainMessages: number;
}

function emptyClaudeScan(): ClaudeScannedLines {
  return {
    preview: null,
    turnCount: 0,
    customTitle: null,
    aiTitle: null,
    summary: null,
    agentName: null,
    sidechainMessages: 0,
    mainMessages: 0,
  };
}

function extractClaudeUserTurnText(entry: JsonObject): string | null {
  if (entry.isSidechain === true || entry.type !== "user") return null;
  const content = obj(entry.message).content;
  if (typeof content === "string") {
    const trimmed = content.trim();
    return trimmed || null;
  }
  if (!Array.isArray(content)) return null;
  const userParts: string[] = [];
  for (const rawBlock of content) {
    if (typeof rawBlock === "string") {
      if (rawBlock.trim()) userParts.push(rawBlock.trim());
      continue;
    }
    const block = obj(rawBlock);
    const blockType = str(block.type);
    if (blockType === "tool_result") continue;
    if (blockType === "text" || !blockType) {
      const text = str(block.text).trim();
      if (text) userParts.push(text);
    }
  }
  return userParts.length > 0 ? userParts.join("\n") : null;
}

function scanJsonlLineInto(acc: ClaudeScannedLines, line: string, needPreview: boolean): void {
  if (
    !line ||
    (!line.includes('"user"') &&
      !line.includes('"assistant"') &&
      !line.includes('"isSidechain"') &&
      !line.includes('"custom-title"') &&
      !line.includes('"ai-title"') &&
      !line.includes('"summary"') &&
      !line.includes('"agent-name"'))
  ) {
    return;
  }
  try {
    const entry = obj(JSON.parse(line));
    if (entry.isSidechain === true) {
      if (entry.type === "user" || entry.type === "assistant") acc.sidechainMessages += 1;
      return;
    }
    if (entry.type === "user") {
      acc.mainMessages += 1;
      const userText = extractClaudeUserTurnText(entry);
      if (userText) {
        acc.turnCount += 1;
        if (needPreview && !acc.preview) {
          const cleaned = stripInjectedPromptEnvelopes(userText).replace(/\s+/gu, " ").trim();
          acc.preview = (cleaned || userText).slice(0, 120) || null;
        }
      }
    } else if (entry.type === "assistant") {
      acc.mainMessages += 1;
    } else if (entry.type === "custom-title") {
      const val = sanitizeNativeTitle(str(entry.customTitle));
      if (val) acc.customTitle = val;
    } else if (entry.type === "ai-title") {
      const val = sanitizeNativeTitle(str(entry.aiTitle));
      if (val) acc.aiTitle = val;
    } else if (entry.type === "summary") {
      const val = sanitizeNativeTitle(str(entry.summary));
      if (val) acc.summary = val;
    } else if (entry.type === "agent-name") {
      const val = sanitizeNativeTitle(str(entry.agentName));
      if (val) acc.agentName = val;
    }
  } catch {
    // skip malformed line
  }
}

function scanJsonlUserLines(lines: readonly string[], needPreview: boolean): ClaudeScannedLines {
  const acc = emptyClaudeScan();
  for (const line of lines) {
    scanJsonlLineInto(acc, line, needPreview);
  }
  return acc;
}

function resolveClaudeScannedTitle(
  head: ClaudeScannedLines,
  middle?: ClaudeScannedLines,
  tail?: ClaudeScannedLines,
): string | null {
  return (
    tail?.customTitle ??
    middle?.customTitle ??
    head.customTitle ??
    tail?.aiTitle ??
    middle?.aiTitle ??
    head.aiTitle ??
    tail?.summary ??
    middle?.summary ??
    head.summary ??
    tail?.agentName ??
    middle?.agentName ??
    head.agentName ??
    null
  );
}

function putClaudeSessionCache(filePath: string, meta: CachedClaudeSessionMeta): void {
  if (claudeSessionMetaCache.has(filePath)) claudeSessionMetaCache.delete(filePath);
  else if (claudeSessionMetaCache.size >= CLAUDE_SESSION_CACHE_MAX) {
    const oldest = claudeSessionMetaCache.keys().next();
    if (!oldest.done) claudeSessionMetaCache.delete(oldest.value);
  }
  claudeSessionMetaCache.set(filePath, meta);
}

async function readClaudeSessionMeta(
  fullPath: string,
  mtimeMs: number,
  size: number,
): Promise<CachedClaudeSessionMeta> {
  const cached = claudeSessionMetaCache.get(fullPath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    claudeSessionMetaCache.delete(fullPath);
    claudeSessionMetaCache.set(fullPath, cached);
    return cached;
  }
  if (size <= 0) {
    const empty: CachedClaudeSessionMeta = {
      mtimeMs,
      size,
      title: null,
      preview: null,
      turnCount: 0,
      pureSidechain: false,
    };
    putClaudeSessionCache(fullPath, empty);
    return empty;
  }

  const fh = await open(fullPath, "r").catch(() => null);
  if (!fh) return { mtimeMs, size, title: null, preview: null, turnCount: 0, pureSidechain: false };
  try {
    if (size <= CLAUDE_HEAD_BYTES + CLAUDE_TAIL_BYTES) {
      const buf = Buffer.allocUnsafe(size);
      const { bytesRead } = await fh.read(buf, 0, size, 0);
      const lines = buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
      const scan = scanJsonlUserLines(lines, true);
      const meta: CachedClaudeSessionMeta = {
        mtimeMs,
        size,
        title: resolveClaudeScannedTitle(scan),
        preview: scan.preview,
        turnCount: scan.turnCount,
        pureSidechain: scan.sidechainMessages > 0 && scan.mainMessages === 0,
      };
      putClaudeSessionCache(fullPath, meta);
      return meta;
    }

    // Large JSONL file: read bounded head (64 KiB) + tail (32 KiB) without buffering the full file.
    const headBuf = Buffer.allocUnsafe(CLAUDE_HEAD_BYTES);
    const tailBuf = Buffer.allocUnsafe(CLAUDE_TAIL_BYTES);
    const tailOffset = Math.max(0, size - CLAUDE_TAIL_BYTES);
    const [headRead, tailRead] = await Promise.all([
      fh.read(headBuf, 0, CLAUDE_HEAD_BYTES, 0),
      fh.read(tailBuf, 0, CLAUDE_TAIL_BYTES, tailOffset),
    ]);

    const headRaw = headBuf.subarray(0, headRead.bytesRead);
    const lastHeadNl = headRaw.lastIndexOf(0x0a);
    const headCompleteBytes = lastHeadNl >= 0 ? lastHeadNl + 1 : 0;
    const headLines =
      headCompleteBytes > 0 ? headRaw.subarray(0, headCompleteBytes).toString("utf8").split(/\r?\n/) : [];
    const headScan = scanJsonlUserLines(headLines, true);

    const tailRaw = tailBuf.subarray(0, tailRead.bytesRead);
    const firstTailNl = tailRaw.indexOf(0x0a);
    const tailStartInBuf = firstTailNl >= 0 ? firstTailNl + 1 : tailRaw.length;
    const tailCompleteBytes = tailRaw.length - tailStartInBuf;
    const tailLines = tailCompleteBytes > 0 ? tailRaw.subarray(tailStartInBuf).toString("utf8").split(/\r?\n/) : [];
    const tailScan = scanJsonlUserLines(tailLines, !headScan.preview);

    let preview = headScan.preview ?? tailScan.preview;
    let turnCount: number;
    let middleScan: ClaudeScannedLines | undefined;

    const middleStart = headCompleteBytes;
    const middleEnd = tailOffset + tailStartInBuf;
    if (middleEnd <= middleStart) {
      turnCount = headScan.turnCount + tailScan.turnCount;
    } else if (size <= CLAUDE_EXACT_STREAM_MAX_BYTES) {
      // Stream middle bytes line-by-line in bounded 64 KiB chunks so sidechain/tool_result frames never inflate turns
      // and middle-section title records (`custom-title`/`ai-title`/`summary`/`agent-name`) are never missed.
      middleScan = emptyClaudeScan();
      const chunkBuf = Buffer.allocUnsafe(CLAUDE_STREAM_CHUNK_BYTES);
      let pos = middleStart;
      let carry = "";
      while (pos < middleEnd) {
        const toRead = Math.min(CLAUDE_STREAM_CHUNK_BYTES, middleEnd - pos);
        const { bytesRead } = await fh.read(chunkBuf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        const text = carry + chunkBuf.subarray(0, bytesRead).toString("utf8");
        const parts = text.split(/\r?\n/);
        carry = parts.pop() ?? "";
        for (const line of parts) scanJsonlLineInto(middleScan, line, !headScan.preview);
      }
      if (carry) scanJsonlLineInto(middleScan, carry, !headScan.preview);
      if (!headScan.preview && middleScan.preview) preview = middleScan.preview;
      turnCount = headScan.turnCount + middleScan.turnCount + tailScan.turnCount;
    } else {
      const sampledTurns = headScan.turnCount + tailScan.turnCount;
      const sampledBytes = headCompleteBytes + tailCompleteBytes;
      turnCount =
        sampledTurns === 0
          ? 0
          : sampledBytes > 0
            ? Math.max(sampledTurns, Math.round((sampledTurns * size) / sampledBytes))
            : sampledTurns;
    }

    const totalSidechain =
      headScan.sidechainMessages + (middleScan?.sidechainMessages ?? 0) + tailScan.sidechainMessages;
    const totalMain = headScan.mainMessages + (middleScan?.mainMessages ?? 0) + tailScan.mainMessages;
    const meta: CachedClaudeSessionMeta = {
      mtimeMs,
      size,
      title: resolveClaudeScannedTitle(headScan, middleScan, tailScan),
      preview,
      turnCount,
      pureSidechain: totalSidechain > 0 && totalMain === 0,
    };
    putClaudeSessionCache(fullPath, meta);
    return meta;
  } finally {
    await fh.close().catch(() => {});
  }
}

function claudeProjectDir(cwd: string, env: NodeJS.ProcessEnv): string {
  const configDir = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
  const slug = cwd.replace(/[^A-Za-z0-9]/g, "-");
  return join(configDir, "projects", slug);
}

async function resolveClaudeProjectDirs(cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const realCwd = await realpath(cwd).catch(() => cwd);
  const dirs = [claudeProjectDir(realCwd, env)];
  if (realCwd !== cwd) {
    const rawDir = claudeProjectDir(cwd, env);
    if (!dirs.includes(rawDir)) dirs.push(rawDir);
  }
  return dirs;
}

export function createClaudeAdapter(base: AdapterOptions): AgentAdapter {
  const options = captureInstallationDirs(base);
  const cleanupDisabledCommandStubs = (library: StartOptions["library"]) => {
    if (!library) return Promise.resolve();
    const hasRoutedUserSkills = Boolean(
      library.skillRouter?.enabled && library.skills.some((s) => !isBuiltinSystemSkill(s)),
    );
    if (hasRoutedUserSkills) return Promise.resolve();
    return cleanupClaudeCommandStubs(join(library.directory, ".claude", "commands"));
  };
  const open = async (opts: StartOptions, resumeId: string | null, forkOpts?: ClaudeForkOptions) => {
    const [launch, libraryArgs] = await Promise.all([
      resolveAgentLaunch(ID, "claude", options, opts.binaryOverride),
      opts.library ? stageClaudeLibrary(opts.library) : Promise.resolve([]),
      cleanupDisabledCommandStubs(opts.library),
    ]);
    if (!launch) throw new AgentError("unsupported", "Claude Code (claude) was not found");
    const env: NodeJS.ProcessEnv = {
      ...sessionEnv(launch.env, opts.env),
      ...(opts.library?.skills.length ? { RAMULUS_SKILLS_DIR: join(opts.library.directory, ".claude", "skills") } : {}),
    };
    const session = new ClaudeSession(launch.binary, opts, env, resumeId, libraryArgs, forkOpts);
    await session.open(resumeId !== null || Boolean(forkOpts));
    return session;
  };
  return {
    id: ID,
    name: NAME,
    protocol: "stream-json",
    capabilities: () => claudeCapabilities,
    probe: (
      signal?: AbortSignal,
      envOverride?: NodeJS.ProcessEnv,
      probeOptions?: { extraArgs?: string[]; binaryOverride?: string | null },
    ): Promise<Readiness> =>
      probeCli({
        ...options,
        env: envOverride ? { ...options.env, ...envOverride } : options.env,
        executor: ID,
        name: NAME,
        command: "claude",
        loginCommand: "claude auth login",
        ...(signal ? { signal } : {}),
        ...(probeOptions?.binaryOverride !== undefined ? { explicitBinary: probeOptions.binaryOverride } : {}),
        login: (binary, env, sig) => probeClaudeLogin(binary, env, sig),
        models: (binary, env, sig) =>
          withTimeout(listModels(binary, env, sig, probeOptions?.extraArgs), 20_000, "claude initialize"),
      }),
    auth: {
      async logout({ env }) {
        const launch = await resolveAgentLaunch(ID, "claude", { ...options, env });
        if (!launch) throw new AgentError("unsupported", "Claude Code (claude) was not found");
        const result = await runCommand(launch.binary, ["auth", "logout"], {
          env: { ...launch.env, ...env },
          timeoutMs: 10_000,
        });
        if (!result.ok) throw new AgentError("internal", result.stderr.trim() || "Claude Code sign-out failed");
      },
      async probeProfile(env, _extraArgs, signal) {
        const mergedInput = { ...options.env, ...env };
        const launch = await resolveAgentLaunch(ID, "claude", { ...options, env: mergedInput });
        if (!launch) return { state: "unknown", account: null };
        const report = await probeClaudeLogin(launch.binary, { ...launch.env, ...mergedInput }, signal);
        return {
          state: report.auth?.state ?? "unknown",
          account: report.auth?.accounts[0] ?? null,
        };
      },
    },
    start: (opts) => open(opts, null),
    resume: (ref, opts) => open(opts, ref.nativeId),
    fork: (ref, opts) =>
      open(opts, ref.nativeId, {
        sourceSessionId: ref.nativeId,
        ...(opts.fromNativeTurnId ? { resumeSessionAt: opts.fromNativeTurnId } : {}),
        ...(opts.targetSessionId ? { targetSessionId: opts.targetSessionId } : {}),
      }),
    async listCommands(cwd, opts): Promise<SlashCommand[]> {
      const launch = await resolveAgentLaunch(ID, "claude", options, opts?.binaryOverride);
      if (!launch) return [];
      // Stage only skills/subagents/instructions for command discovery — strip hooks and MCP servers
      // so stageClaudeLibrary never appends a second `--settings` that would overwrite `disableAllHooks: true`.
      const [libraryArgs] = await Promise.all([
        opts?.library ? stageClaudeLibrary({ ...opts.library, hooks: [], servers: [] }) : Promise.resolve([]),
        cleanupDisabledCommandStubs(opts?.library),
      ]);
      const env: NodeJS.ProcessEnv = {
        ...launch.env,
        ...(opts?.env ?? {}),
        ...(opts?.library?.skills.length
          ? { RAMULUS_SKILLS_DIR: join(opts.library.directory, ".claude", "skills") }
          : {}),
      };
      const args = [
        "--print",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--settings",
        JSON.stringify({ disableAllHooks: true }),
        "--permission-prompts",
        "host",
        ...libraryArgs,
        ...(opts?.extraArgs ?? []),
      ];
      const proc = new AgentProcess(launch.binary, args, { cwd, env });
      const control = new ControlChannel(proc);
      proc.onFrame((frame) => void control.settle(frame));
      const onAbort = () => void proc.terminate(500).catch(() => {});
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        if (opts?.signal?.aborted) return [];
        const response = await control.request({ subtype: "initialize" }, 15_000);
        return claudeCommandsFromInit(response.commands, response.skills).commands;
      } finally {
        opts?.signal?.removeEventListener("abort", onAbort);
        await proc.terminate(1_000);
      }
    },
    async listNativeSessions(cwd, opts): Promise<NativeSessionSummary[]> {
      if (opts?.signal?.aborted) return [];
      const env = opts?.env ? { ...options.env, ...opts.env } : options.env;
      const limit = opts?.limit ?? 30;
      if (opts?.scope === "all") {
        const discovered = await discoverDiskNativeSessions(
          [{ executor: ID, rootDir: resolveClaudeProjectsRoot(env), profileName: null }],
          { limitPerExecutor: limit, ...(opts.signal ? { signal: opts.signal } : {}) },
        ).catch(() => []);
        return discovered.slice(0, limit).map((session) => ({
          executor: session.executor,
          nativeId: session.nativeId,
          title: session.title,
          cwd: session.cwd,
          updatedAt: session.updatedAt,
          turnCount: session.turnCount,
          preview: session.preview,
        }));
      }
      const dirs = await resolveClaudeProjectDirs(cwd, env);
      const candidatesById = new Map<string, { name: string; full: string; mtimeMs: number; size: number }>();
      for (const dir of dirs) {
        if (opts?.signal?.aborted) return [];
        const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith(".jsonl"));
        const withStats = await Promise.all(
          names.map(async (name) => {
            if (opts?.signal?.aborted) return null;
            const full = join(dir, name);
            const info = await stat(full).catch(() => null);
            return info?.isFile() ? { name, full, mtimeMs: info.mtimeMs, size: info.size } : null;
          }),
        );
        for (const item of withStats) {
          if (!item) continue;
          const nativeId = basename(item.name, ".jsonl");
          const existing = candidatesById.get(nativeId);
          if (!existing || item.mtimeMs > existing.mtimeMs) {
            candidatesById.set(nativeId, item);
          }
        }
      }
      const sorted = [...candidatesById.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
      const out: NativeSessionSummary[] = [];
      const batchSize = 16;
      for (let i = 0; i < sorted.length && out.length < limit; i += batchSize) {
        if (opts?.signal?.aborted) break;
        const batch = sorted.slice(i, i + batchSize);
        const metas = await Promise.all(
          batch.map(async (item) => {
            if (opts?.signal?.aborted) return null;
            const meta = await readClaudeSessionMeta(item.full, item.mtimeMs, item.size);
            if (meta.pureSidechain) return null;
            const nativeId = basename(item.name, ".jsonl");
            return {
              executor: ID,
              nativeId,
              title: meta.title || meta.preview || `Claude ${nativeId.slice(0, 8)}`,
              cwd,
              updatedAt: Math.trunc(item.mtimeMs),
              turnCount: meta.turnCount,
              preview: meta.preview,
            } satisfies NativeSessionSummary;
          }),
        );
        for (const summary of metas) {
          if (summary && out.length < limit) out.push(summary);
        }
      }
      return out;
    },
    async readNativeHistory(ref, cwd, envOverride): Promise<NativeHistoryTurn[]> {
      const env = envOverride ? { ...options.env, ...envOverride } : options.env;
      const page = await readDiskNativeHistoryPage({
        executor: ID,
        nativeId: ref.nativeId,
        cwd,
        limit: 500,
        env,
      });
      return page.turns;
    },
    async readNativeHistoryPage(ref, cwd, opts) {
      const env = opts?.env ? { ...options.env, ...opts.env } : options.env;
      return readDiskNativeHistoryPage({
        executor: ID,
        nativeId: ref.nativeId,
        filePath: opts?.filePath ?? null,
        cwd,
        ...(opts?.beforeTurn !== undefined ? { beforeTurn: opts.beforeTurn } : {}),
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        env,
      });
    },
  };
}
