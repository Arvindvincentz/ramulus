// Claude Code through `claude --print` stream-json with host-answered permission prompts.
// One long-lived process per session: stream-json input carries every turn, so the native
// session, its caches and its permission rules stay warm between turns.
import { randomUUID } from "node:crypto";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  type AccountSummary,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentEvent,
  type AgentSession,
  type AuthMethodDescriptor,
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
  type SkillDiscoveryEntry,
  type SlashCommand,
  type StartOptions,
  sanitizeNativeTitle,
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
import { ClaudeTaskPlan } from "./internal/claude-tasks.ts";
import { AgentError, buildAgentError, errorMessage, transportLost } from "./internal/errors.ts";
import { arr, contentText, type JsonObject, num, obj, str } from "./internal/json.ts";
import { stageClaudeLibrary } from "./internal/library.ts";
import { formatPromptText } from "./internal/mentions.ts";
import { readClaudeSettingsEnv } from "./internal/native-gateways.ts";
import { normalizeWorkspacePath } from "./internal/paths.ts";
import { type ProbeLoginReport, probeCli } from "./internal/probe.ts";
import { AgentProcess, resolveAgentLaunch, resolveSafeTempDir, runCommand, withTimeout } from "./internal/process.ts";
import { SessionCore } from "./internal/session.ts";
import { mergeClaudeSkillEntries, parseClaudeCommandsWithSkills, stripScopeSuffix } from "./internal/slash-commands.ts";
import { compactSubagentSummary, detectSubagentToolCall } from "./internal/subagent-detect.ts";
import { discoverDiskNativeSessions, readDiskNativeHistoryPage, resolveClaudeProjectsRoot } from "./native-history.ts";
import type { AdapterOptions } from "./types.ts";

const ID = "claude";
const NAME = "Claude Code";

const claudeCapabilities: AgentCapabilities = {
  permissionRequests: true,
  permissionModes: ["read-only", "ask", "auto", "full"],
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
  nativeSessions: true,
  subagents: true,
  slashCommands: true,
  nativeTitles: true,
  renameNativeSession: true,
};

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
  if (options.model) args.push("--model", options.model);
  if (options.effort) args.push("--effort", options.effort);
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

export function toClaudeModels(value: unknown): ModelOption[] {
  const entries = arr(value).map((entry) => obj(entry));
  return entries
    .map((model): ModelOption | null => {
      const id = str(model.value);
      if (!id || model.disabled === true) return null;
      const rawEfforts =
        model.supportsEffort === false ? [] : arr(model.supportedEffortLevels).map(str).filter(Boolean);
      const { efforts } = normalizeCanonicalEfforts(rawEfforts, null);
      const resolved = str(model.resolvedModel);
      const label = id === "default" ? resolveDefaultLabel(model, entries) : str(model.displayName) || id;
      return {
        id,
        label,
        ...(resolved && resolved !== id ? { resolvedModel: resolved } : {}),
        efforts,
        defaultEffort: null,
        ...(efforts.length === 0 ? { effortsKnown: true } : {}),
        isDefault: id === "default",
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
    return toClaudeModels(response.models);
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
    case "Read":
    case "NotebookRead":
    case "LS":
      return "read";
    case "Grep":
    case "Glob":
    case "ToolSearch":
    case "WebSearch":
      return "search";
    case "Bash":
    case "PowerShell":
    case "BashOutput":
    case "KillShell":
    case "Monitor":
      return "execute";
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return "edit";
    case "Write":
      return "write";
    case "WebFetch":
      return "fetch";
    case "Agent":
    case "Task":
      return "agent";
    default:
      return "other";
  }
}

function toolTitle(name: string, input: JsonObject, cwd = ""): string {
  const file = str(input.file_path) || str(input.notebook_path);
  const detail =
    str(input.command) ||
    (file ? normalizeWorkspacePath(file, cwd).path : "") ||
    str(input.pattern) ||
    str(input.url) ||
    str(input.query) ||
    str(input.description);
  return detail ? `${name}: ${detail}` : name;
}

function toolLocations(input: JsonObject, cwd = ""): { path: string; line: number | null; external?: boolean }[] {
  const raw = str(input.file_path) || str(input.notebook_path);
  if (!raw) return [];
  const norm = normalizeWorkspacePath(raw, cwd);
  const line = num(input.offset);
  return [
    { path: norm.path, line: line === null ? null : Math.trunc(line), ...(norm.external ? { external: true } : {}) },
  ];
}

/** Diffs from the native edit inputs (Edit/MultiEdit/Write). */
export function claudeDiffs(name: string, input: JsonObject, cwd = ""): FileDiff[] | null {
  const raw = str(input.file_path);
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
  if (name === "Write") return [{ ...base, changeKind: "create", oldText: null, newText: str(input.content) }];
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

type Pending =
  | { kind: "permission"; input: JsonObject; suggestions: unknown[] }
  | { kind: "question"; input: JsonObject; questionIds: Map<string, string> };

interface Block {
  kind: "text" | "thinking" | "tool";
  key: string;
  text: string;
  toolName: string;
  subagentId: string | null;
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
  #taskPlans = new Map<string | null, ClaudeTaskPlan>();
  #activeSubagents = new Set<string>();
  #backgroundSubagents = new Set<string>();
  #taskToSubagent = new Map<string, string>();
  #lastTitle: string | null = null;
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
  #lastAuthError: string | null = null;

  constructor(
    binary: string,
    options: StartOptions,
    env: NodeJS.ProcessEnv,
    resumeId: string | null,
    libraryArgs: string[],
    forkOpts?: ClaudeForkOptions,
  ) {
    this.#sourceSessionId = forkOpts?.sourceSessionId ?? null;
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
    this.#lastAuthError = null;
    try {
      const content: JsonObject[] = [];
      const baseText = formatPromptText({ text: input.text, mentions: input.mentions });
      const text = composeTurnText(baseText, input.attachments);
      if (text) content.push({ type: "text", text });
      const encodedImages = await Promise.all((input.attachments ?? []).map((att) => readImageBase64(att)));
      for (const img of encodedImages) {
        if (img) {
          content.push({
            type: "image",
            source: { type: "base64", media_type: img.mimeType, data: img.data },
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

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    try {
      await this.#control.request({ subtype: "set_permission_mode", mode: claudePermissionMode(mode).control });
    } catch (error) {
      throw new AgentError("unsupported", `Claude Code rejected permission mode change: ${errorMessage(error)}`);
    }
  }

  async setTitle(title: string): Promise<boolean> {
    const clean = title.trim();
    if (!clean) return false;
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
    const description = prompt.trim();
    if (!description || this.#proc.hasExited || this.#core.closing) return null;
    try {
      const response = await this.#control.request(
        { subtype: "generate_session_title", description, persist: true },
        15_000,
      );
      const title = sanitizeNativeTitle(str(response.title));
      if (title) this.#lastTitle = title;
      return title;
    } catch {
      return null;
    }
  }

  async configureModel(selection: ModelSelection, previous: ModelSelection): Promise<boolean> {
    const settings: JsonObject = {
      ...(selection.model !== previous.model ? { model: selection.model } : {}),
      ...(selection.effort !== previous.effort ? { effortLevel: selection.effort } : {}),
    };
    if (Object.keys(settings).length === 0) return true;
    try {
      await this.#control.request({
        subtype: "apply_flag_settings",
        settings,
      });
      return true;
    } catch (error) {
      throw new AgentError("model_unavailable", `Claude Code failed to apply model settings: ${errorMessage(error)}`);
    }
  }

  async answer(requestId: string, answer: RequestAnswer): Promise<void> {
    const pending = this.#core.pending.get(requestId);
    if (!pending) throw new AgentError("protocol_error", `No pending request ${requestId}`);
    let response: JsonObject;
    if (pending.kind === "question") {
      if (answer.kind !== "question") throw new AgentError("protocol_error", "This request requires a question answer");
      const answers: JsonObject = Object.create(null);
      for (const [id, values] of Object.entries(answer.answers)) {
        const question = pending.questionIds.get(id);
        if (question === undefined) throw new AgentError("protocol_error", "Unknown Claude Code question");
        answers[question] = values.join(", ");
      }
      response =
        Object.keys(answers).length > 0
          ? { behavior: "allow", updatedInput: { ...pending.input, answers } }
          : { behavior: "deny", message: "The user skipped this question." };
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
        if (
          frame.subtype === "task_started" ||
          frame.subtype === "task_progress" ||
          frame.subtype === "task_notification"
        ) {
          this.#onTaskSystemFrame(frame, subagentId);
        }
        return;
      case "rate_limit_event": {
        const info = obj(frame.rate_limit_info);
        const resetSec = extractRetryAfterSec(null, info);
        if (resetSec !== null) this.#lastRateLimitResetSec = resetSec;
        const rlStatus = str(info.status).toLowerCase();
        if (rlStatus === "rejected" || rlStatus === "allowed_warning" || resetSec !== null) {
          this.#core.emit({
            type: "status.notice",
            level: rlStatus === "rejected" ? "warning" : "info",
            title: "Claude rate limit",
            message:
              str(info.message) ||
              (rlStatus === "rejected" ? "Claude subscription rate limit reached" : "Claude rate limit status updated"),
            code: "rate_limited",
            ...(resetSec !== null ? { retryDelayMs: Math.max(0, Math.trunc(resetSec * 1000)) } : {}),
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
      case "user":
        if (this.#forkIdentityRejected) return;
        if (this.#compacting && !subagentId && (frame.isCompactSummary === true || this.#compacting.sawBoundary)) {
          const txt = contentText(obj(frame.message).content).trim();
          if (txt) this.#compacting.summaryBody = txt;
          return;
        }
        this.#onToolResults(
          obj(frame.message),
          subagentId,
          frame.session_id === this.#sessionId ? obj(frame.tool_use_result) : {},
        );
        return;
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
    const taskId = str(request.task_id);
    const agentId = str(request.agent_id);
    const subagentId =
      frameSubagentId ||
      str(request.parent_tool_use_id) ||
      (taskId ? (this.#taskToSubagent.get(taskId) ?? null) : null) ||
      (agentId ? (this.#taskToSubagent.get(agentId) ?? (this.#activeSubagents.has(agentId) ? agentId : null)) : null) ||
      null;
    const subProp = subagentId ? { subagentId } : {};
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
      this.#core.pending.set(requestId, { kind: "question", input, questionIds });
      this.#core.emit({ type: "question.requested", requestId, questions, ...subProp });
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
    const detail = [str(request.description), str(request.decision_reason), str(request.blocked_path)]
      .filter(Boolean)
      .join("\n");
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
        } else if (block.type === "tool_use") {
          this.#blocks.set(blockMapKey, {
            kind: "tool",
            key: str(block.id),
            text: "",
            toolName: str(block.name),
            subagentId,
          });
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
          let input: JsonObject = {};
          try {
            input = obj(JSON.parse(block.text || "{}"));
          } catch {
            input = {};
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
    if (!isAgentTask) return;

    const resolvedId = toolUseId || (taskId ? (this.#taskToSubagent.get(taskId) ?? taskId) : "");
    if (!resolvedId) return;
    if (taskId) this.#taskToSubagent.set(taskId, resolvedId);

    if (frame.subtype === "task_started") {
      const parentTaskId = str(frame.parent_task_id);
      const parentSubId = (parentTaskId ? (this.#taskToSubagent.get(parentTaskId) ?? null) : null) ?? subagentId;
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
      locations: toolLocations(input, this.#cwd),
      ...(subagentId ? { subagentId } : {}),
    });
    if (name === "TodoWrite") {
      const entries = claudeTodoPlan(input);
      if (entries) this.#core.emit({ type: "plan.updated", entries, ...(subagentId ? { subagentId } : {}) });
    }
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
      if (block.type === "tool_use") {
        this.#toolStarted(str(block.id), str(block.name), obj(block.input), subagentId);
        return;
      }
      if (streamed) return;
      const key = `${messageId || randomUUID()}:${index}`;
      if (block.type === "text" && str(block.text)) {
        this.#core.emit({ type: "text.delta", key, delta: str(block.text), ...subProp });
        this.#core.emit({ type: "text.done", key, text: str(block.text), ...subProp });
      } else if (block.type === "thinking" && str(block.thinking)) {
        this.#core.emit({ type: "reasoning.delta", key, delta: str(block.thinking), ...subProp });
        this.#core.emit({ type: "reasoning.done", key, text: str(block.thinking), ...subProp });
      }
    });
  }

  #onToolResults(message: JsonObject, subagentId: string | null, result: JsonObject) {
    const content = arr(message.content);
    for (const b of content) {
      const block = obj(b);
      if (block.type !== "tool_result") continue;
      const callId = str(block.tool_use_id);
      const tool = this.#tools.get(callId);
      const failed = block.is_error === true;
      if (
        tool &&
        tool.subagentId === subagentId &&
        content.length === 1 &&
        (tool.name === "TaskCreate" || tool.name === "TaskList" || tool.name === "TaskUpdate")
      ) {
        if (tool.reported) continue;
        tool.reported = true;
        if (!failed) {
          const plan = this.#taskPlans.get(subagentId) ?? new ClaudeTaskPlan();
          const entries = plan.apply(tool.name, tool.input, result);
          if (entries) {
            this.#taskPlans.set(subagentId, plan);
            this.#core.emit({ type: "plan.updated", entries, ...(subagentId ? { subagentId } : {}) });
          }
        }
      }
      const output = contentText(block.content) || null;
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
      this.#core.emit({
        type: "tool.done",
        callId,
        status: failed ? "failed" : "completed",
        output,
        exitCode: null,
        diffs: tool && !failed ? claudeDiffs(tool.name, tool.input, this.#cwd) : null,
        ...(subagentId ? { subagentId } : {}),
      });
    }
  }

  #onResult(frame: JsonObject) {
    const compacting = this.#compacting;
    if (compacting) {
      this.#compacting = null;
      clearTimeout(compacting.timer);
      const usage = obj(frame.usage);
      const lastUsage = this.#lastAssistantUsage;
      this.#lastAssistantUsage = null;
      this.#tools.clear();
      this.#blocks.clear();
      this.#messageIds.clear();
      this.#streamedMessages.clear();
      const lastErr = this.#lastAssistantError;
      const lastAuthErr = this.#lastAuthError;
      this.#lastAssistantError = null;
      this.#lastAuthError = null;
      this.#lastRateLimitResetSec = null;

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
      const cacheRead = lastUsage?.cacheReadTokens ?? Math.max(0, Math.trunc(num(usage.cache_read_input_tokens) ?? 0));
      const cacheWrite =
        lastUsage?.cacheWriteTokens ?? Math.max(0, Math.trunc(num(usage.cache_creation_input_tokens) ?? 0));
      const inputTokens =
        lastUsage?.inputTokens ?? Math.max(0, Math.trunc((num(usage.input_tokens) ?? 0) + cacheRead + cacheWrite));
      const rawResultOutput = num(usage.output_tokens);
      const outputTokens =
        rawResultOutput !== null && Number.isFinite(rawResultOutput) && rawResultOutput >= 0
          ? Math.trunc(rawResultOutput)
          : (lastUsage?.outputTokens ?? 0);
      const costUsd = num(frame.total_cost_usd);
      if (inputTokens > 0) this.#lastContextTokens = inputTokens;
      this.#core.emit({
        type: "usage",
        inputTokens,
        outputTokens,
        ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
        ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
        contextWindow,
        ...(costUsd !== null ? { costUsd } : {}),
      });
    }
    this.#tools.clear();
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
    if (interrupted) return this.#core.endTurn("interrupted");
    if (succeeded) return this.#core.endTurn("completed");
    const lastErr = this.#lastAssistantError;
    const lastAuthErr = this.#lastAuthError;
    const rateLimitReset = this.#lastRateLimitResetSec;
    this.#lastAssistantError = null;
    this.#lastAuthError = null;
    this.#lastRateLimitResetSec = null;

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
}

const claudeSessionMetaCache = new Map<string, CachedClaudeSessionMeta>();

interface ClaudeScannedLines {
  preview: string | null;
  turnCount: number;
  customTitle: string | null;
  aiTitle: string | null;
  summary: string | null;
  agentName: string | null;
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

function scanJsonlUserLines(lines: readonly string[], needPreview: boolean): ClaudeScannedLines {
  let preview: string | null = null;
  let turnCount = 0;
  let customTitle: string | null = null;
  let aiTitle: string | null = null;
  let summary: string | null = null;
  let agentName: string | null = null;
  for (const line of lines) {
    if (
      !line ||
      (!line.includes('"user"') &&
        !line.includes('"custom-title"') &&
        !line.includes('"ai-title"') &&
        !line.includes('"summary"') &&
        !line.includes('"agent-name"'))
    ) {
      continue;
    }
    try {
      const entry = obj(JSON.parse(line));
      if (entry.isSidechain === true) continue;
      if (entry.type === "user") {
        const userText = extractClaudeUserTurnText(entry);
        if (userText) {
          turnCount += 1;
          if (needPreview && !preview) {
            preview = userText.slice(0, 120) || null;
          }
        }
      } else if (entry.type === "custom-title") {
        const val = sanitizeNativeTitle(str(entry.customTitle));
        if (val) customTitle = val;
      } else if (entry.type === "ai-title") {
        const val = sanitizeNativeTitle(str(entry.aiTitle));
        if (val) aiTitle = val;
      } else if (entry.type === "summary") {
        const val = sanitizeNativeTitle(str(entry.summary));
        if (val) summary = val;
      } else if (entry.type === "agent-name") {
        const val = sanitizeNativeTitle(str(entry.agentName));
        if (val) agentName = val;
      }
    } catch {
      // skip malformed line
    }
  }
  return { preview, turnCount, customTitle, aiTitle, summary, agentName };
}

function resolveClaudeScannedTitle(head: ClaudeScannedLines, tail?: ClaudeScannedLines): string | null {
  return (
    tail?.customTitle ??
    head.customTitle ??
    tail?.aiTitle ??
    head.aiTitle ??
    tail?.summary ??
    head.summary ??
    tail?.agentName ??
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
    const empty: CachedClaudeSessionMeta = { mtimeMs, size, title: null, preview: null, turnCount: 0 };
    putClaudeSessionCache(fullPath, empty);
    return empty;
  }

  const fh = await open(fullPath, "r").catch(() => null);
  if (!fh) return { mtimeMs, size, title: null, preview: null, turnCount: 0 };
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

    const middleStart = headCompleteBytes;
    const middleEnd = tailOffset + tailStartInBuf;
    if (middleEnd <= middleStart) {
      turnCount = headScan.turnCount + tailScan.turnCount;
    } else if (size <= CLAUDE_EXACT_STREAM_MAX_BYTES) {
      // Stream middle bytes line-by-line in bounded 64 KiB chunks so sidechain/tool_result frames never inflate turns.
      let middleTurns = 0;
      let middlePreview: string | null = null;
      const chunkBuf = Buffer.allocUnsafe(CLAUDE_STREAM_CHUNK_BYTES);
      let pos = middleStart;
      let carry = "";
      const processLine = (rawLine: string) => {
        if (!rawLine || !rawLine.includes('"user"')) return;
        try {
          const userText = extractClaudeUserTurnText(obj(JSON.parse(rawLine)));
          if (userText) {
            middleTurns += 1;
            if (!headScan.preview && !middlePreview) middlePreview = userText.slice(0, 120) || null;
          }
        } catch {
          // skip malformed line
        }
      };
      while (pos < middleEnd) {
        const toRead = Math.min(CLAUDE_STREAM_CHUNK_BYTES, middleEnd - pos);
        const { bytesRead } = await fh.read(chunkBuf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        const text = carry + chunkBuf.subarray(0, bytesRead).toString("utf8");
        const parts = text.split(/\r?\n/);
        carry = parts.pop() ?? "";
        for (const line of parts) processLine(line);
      }
      if (carry) processLine(carry);
      if (!headScan.preview && middlePreview) preview = middlePreview;
      turnCount = headScan.turnCount + middleTurns + tailScan.turnCount;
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

    const meta: CachedClaudeSessionMeta = {
      mtimeMs,
      size,
      title: resolveClaudeScannedTitle(headScan, tailScan),
      preview,
      turnCount,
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

export function createClaudeAdapter(options: AdapterOptions): AgentAdapter {
  const open = async (opts: StartOptions, resumeId: string | null, forkOpts?: ClaudeForkOptions) => {
    const [launch, libraryArgs] = await Promise.all([
      resolveAgentLaunch(ID, "claude", options, opts.binaryOverride),
      opts.library ? stageClaudeLibrary(opts.library) : Promise.resolve([]),
    ]);
    if (!launch) throw new AgentError("unsupported", "Claude Code (claude) was not found");
    const env: NodeJS.ProcessEnv = {
      ...launch.env,
      ...(opts.env ?? {}),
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
      const libraryArgs = opts?.library ? await stageClaudeLibrary(opts.library) : [];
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
      const dir = claudeProjectDir(cwd, env);
      try {
        const names = (await readdir(dir)).filter((n) => n.endsWith(".jsonl"));
        const withStats = await Promise.all(
          names.map(async (name) => {
            if (opts?.signal?.aborted) return null;
            const full = join(dir, name);
            const info = await stat(full).catch(() => null);
            return info?.isFile() ? { name, full, mtimeMs: info.mtimeMs, size: info.size } : null;
          }),
        );
        const sorted = withStats
          .filter((x): x is NonNullable<typeof x> => x !== null)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, limit);

        const out = await Promise.all(
          sorted.map(async (item): Promise<NativeSessionSummary | null> => {
            if (opts?.signal?.aborted) return null;
            const meta = await readClaudeSessionMeta(item.full, item.mtimeMs, item.size);
            const nativeId = basename(item.name, ".jsonl");
            return {
              executor: ID,
              nativeId,
              title: meta.title || meta.preview || `Claude ${nativeId.slice(0, 8)}`,
              cwd,
              updatedAt: Math.trunc(item.mtimeMs),
              turnCount: meta.turnCount,
              preview: meta.preview,
            };
          }),
        );
        return out.filter((x): x is NativeSessionSummary => x !== null);
      } catch {
        return [];
      }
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
