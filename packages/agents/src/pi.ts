// Pi through `pi --mode rpc` (JSON-lines commands, responses and session events on stdio).
// Shapes follow @earendil-works/pi-coding-agent 1.10.0 dist/modes/rpc/rpc-types.d.ts.
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type AccountSummary,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentEvent,
  type AgentLiveObservation,
  type AgentSession,
  type AuthMethodDescriptor,
  canonicalizeEffort,
  type ExecutorAuthInfo,
  type FileDiff,
  type Location,
  type ModelOption,
  type ModelSelection,
  type NativeGoal,
  type NativeGoalAction,
  type NativeHistoryTurn,
  type NativeRef,
  type NativeSessionSummary,
  type NestedToolCall,
  type PermissionMode,
  type Readiness,
  type RequestAnswer,
  type SkillDiscoveryEntry,
  type SlashCommand,
  type StartOptions,
  sanitizeNativeTitle,
  splitFastEffortToken,
  type ToolKind,
  type TurnInput,
} from "@ramulus/core";
import { parse as parseYaml } from "yaml";
import {
  buildApprovalRiskView,
  extractApprovalCommand,
  extractApprovalCwd,
  extractApprovalPaths,
  normalizeApprovalToolKind,
} from "./internal/approval.ts";
import { composeTurnText, readImageBase64 } from "./internal/attachments.ts";
import { AgentError, buildAgentError, errorMessage, transportLost } from "./internal/errors.ts";
import { arr, contentText, type JsonObject, num, obj, str } from "./internal/json.ts";
import { stagePiLibrary } from "./internal/library.ts";
import { formatPromptText } from "./internal/mentions.ts";
import { clampCanonicalEffort, nativeFastSupport } from "./internal/model-match.ts";
import { isLoopbackUrl, isMeaningfulGatewaySecret } from "./internal/native-gateways.ts";
import { normalizeWorkspacePath } from "./internal/paths.ts";
import { formatPiGoalCommand, isPiGoalCommand, PiGoalBranch } from "./internal/pi-goal.ts";
import { type ProbeLoginReport, probeCli } from "./internal/probe.ts";
import {
  AgentProcess,
  binaryOverrideVar,
  captureInstallationDirs,
  resolveAgentLaunch,
  resolveSafeTempDir,
  runCommand,
  withTimeout,
} from "./internal/process.ts";
import { SessionCore } from "./internal/session.ts";
import { sessionEnv } from "./internal/session-env.ts";
import { parsePiCommands } from "./internal/slash-commands.ts";
import { compactSubagentSummary, detectSubagentToolCall, isNonSpawnToolName } from "./internal/subagent-detect.ts";
import {
  discoverDiskNativeSessions,
  normalizeCwdKey,
  paginateNativeHistoryTurns,
  readDiskNativeHistoryPage,
  resolvePiSessionsRoot,
} from "./native-history.ts";
import type { AdapterOptions } from "./types.ts";

const ID = "pi";
const NAME = "Pi";

/** Pi enforces `read-only` via `--tools read,grep,find,ls` at launch; `auto` uses Pi's full tool set & extension rules. */
const piCapabilities: AgentCapabilities = {
  permissionRequests: true,
  permissionModes: ["read-only", "auto"],
  readOnlyEnforcement: "tools",
  questions: true,
  plans: false,
  cancel: true,
  steer: true,
  goalState: true,
  resume: true,
  fork: true,
  forkFromTurn: true,
  forkMaterialization: "eager",
  portableCwdFork: false,
  modelCatalog: true,
  skillInjectionMode: "native-flag",
  nativeSubagents: false,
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
  mcpCapabilities: { http: true, sse: false },
};

export const piAuthMethods: AuthMethodDescriptor[] = [
  {
    id: "auth_pty",
    channel: "auth_pty",
    label: "Pi Provider Interactive Login (pi auth login)",
    description: "Sign in per provider (Anthropic, OpenAI, Google, GitHub Copilot, OpenRouter, etc.).",
    provider: "anthropic",
    remoteCompatible: true,
    recommendedForLocal: true,
    recommendedForRemote: false,
    fields: [
      {
        key: "provider",
        label: "Provider",
        kind: "select",
        required: true,
        defaultValue: "anthropic",
        options: [
          { value: "anthropic", label: "Anthropic" },
          { value: "openai-codex", label: "OpenAI Codex (ChatGPT)" },
          { value: "openai", label: "OpenAI" },
          { value: "google-gemini-cli", label: "Google Gemini CLI" },
          { value: "github-copilot", label: "GitHub Copilot" },
          { value: "openrouter", label: "OpenRouter" },
        ],
      },
    ],
  },
  {
    id: "pi_device_code",
    channel: "cli_device_code",
    label: "Pi Headless / Device Sign-In (--no-browser)",
    description: "Run `pi auth login <provider> --no-browser` without opening a local browser on the Host.",
    provider: "anthropic",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: false,
    fields: [
      {
        key: "provider",
        label: "Provider",
        kind: "select",
        required: true,
        defaultValue: "anthropic",
        options: [
          { value: "anthropic", label: "Anthropic" },
          { value: "openai-codex", label: "OpenAI Codex (ChatGPT)" },
          { value: "openai", label: "OpenAI" },
          { value: "google-gemini-cli", label: "Google Gemini CLI" },
          { value: "github-copilot", label: "GitHub Copilot" },
          { value: "openrouter", label: "OpenRouter" },
        ],
      },
    ],
  },
  {
    id: "api_key",
    channel: "api_key",
    label: "Provider API Key / Compatible Gateway",
    description: "Store an API key encrypted in the Host secret vault and inject it into Pi.",
    provider: "anthropic",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: true,
    fields: [
      {
        key: "provider",
        label: "Provider",
        kind: "select",
        required: true,
        defaultValue: "anthropic",
        options: [
          { value: "anthropic", label: "Anthropic" },
          { value: "openai", label: "OpenAI / Compatible Gateway" },
          { value: "google", label: "Google Gemini" },
          { value: "openrouter", label: "OpenRouter" },
        ],
      },
      { key: "apiKey", label: "API Key", kind: "secret", required: true, placeholder: "sk-..." },
      { key: "baseUrl", label: "Custom Base URL (optional)", kind: "url", required: false, placeholder: "https://..." },
    ],
  },
];

export const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Mirrors `@earendil-works/pi-ai` `getSupportedThinkingLevels(model)`:
 * - non-reasoning models expose no effort stops (`[]`)
 * - explicit `null` entries in `thinkingLevelMap` exclude that level
 * - `xhigh` and `max` are only exposed when `thinkingLevelMap` explicitly maps them
 */
export function derivePiThinkingLevels(model: JsonObject): string[] {
  if (model.reasoning !== true) return [];
  const rawMap = model.thinkingLevelMap;
  const map = rawMap && typeof rawMap === "object" && !Array.isArray(rawMap) ? (rawMap as JsonObject) : null;
  return PI_THINKING_LEVELS.filter((level) => {
    const mapped = map ? map[level] : undefined;
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

/**
 * Resolves a requested model ID against Pi's `get_available_models` catalog:
 * 1. Exact / case-insensitive `provider/id`
 * 2. Exact / case-insensitive `m.id` (handles Magpie entries `{ provider: "magpie", id: "codex/gpt-6.1-terra" }`
 *    as well as bare IDs like `"gpt-6.1-terra"`)
 * 3. Unique slash-delimited suffix / prefix-stripped match on `${provider}/${id}` or `m.id`.
 */
export function resolvePiModelChoice(
  requested: string,
  availableModels: readonly JsonObject[],
): { provider: string; modelId: string; model: JsonObject } | null {
  const trimmed = requested.trim();
  if (!trimmed || availableModels.length === 0) return null;
  const entries = availableModels
    .map((model) => ({
      provider: str(model.provider).trim(),
      modelId: str(model.id).trim(),
      model,
    }))
    .filter((e) => Boolean(e.provider && e.modelId));
  if (entries.length === 0) return null;

  const reqLower = trimmed.toLowerCase();

  const exactFull = entries.find((e) => `${e.provider}/${e.modelId}` === trimmed);
  if (exactFull) return exactFull;

  const ciFull = entries.filter((e) => `${e.provider}/${e.modelId}`.toLowerCase() === reqLower);
  if (ciFull.length === 1) return ciFull[0] ?? null;

  const exactId = entries.filter((e) => e.modelId === trimmed);
  if (exactId.length === 1) return exactId[0] ?? null;

  const ciId = entries.filter((e) => e.modelId.toLowerCase() === reqLower);
  if (ciId.length === 1) return ciId[0] ?? null;

  const suffixFull = entries.filter((e) => {
    const fullLower = `${e.provider}/${e.modelId}`.toLowerCase();
    return fullLower.endsWith(`/${reqLower}`) || reqLower.endsWith(`/${fullLower}`);
  });
  if (suffixFull.length === 1) return suffixFull[0] ?? null;

  if (reqLower.includes("/")) {
    const suffixId = entries.filter((e) => reqLower.endsWith(`/${e.modelId.toLowerCase()}`));
    if (suffixId.length === 1) return suffixId[0] ?? null;
  }

  return null;
}

/**
 * Translates and clamps a Ramulus effort value to a Pi `set_thinking_level` token.
 * Returns `null` for `"auto"` / empty so Pi's default thinking level is preserved.
 */
export function piWireThinkingLevel(
  effort: string | null | undefined,
  supportedLevels?: readonly string[] | null,
): string | null {
  if (!effort) return null;
  const trimmed = splitFastEffortToken(effort).effort.trim();
  if (!trimmed) return null;
  const canonical = canonicalizeEffort(trimmed);
  if (!canonical || canonical === "auto") return null;

  const piLevels =
    supportedLevels && supportedLevels.length > 0
      ? supportedLevels.filter((level) => (PI_THINKING_LEVELS as readonly string[]).includes(level))
      : [];
  if (piLevels.length > 0) {
    const clamped = clampCanonicalEffort(canonical, piLevels);
    if (clamped) return clamped;
  }

  if (canonical === "on") return "medium";
  if (canonical === "ultra") return "max";
  return canonical || trimmed;
}

/** Commands with `id` correlated to `{type:"response", id}` frames. */
class PiChannel {
  readonly proc: AgentProcess;
  #pending = new Map<string, { resolve: (v: JsonObject) => void; reject: (e: Error) => void }>();

  constructor(proc: AgentProcess) {
    this.proc = proc;
    void proc.exited.then(() => {
      for (const p of this.#pending.values()) p.reject(new Error("Pi exited"));
      this.#pending.clear();
    });
  }

  settle(frame: JsonObject): boolean {
    if (frame.type !== "response") return false;
    const pending = this.#pending.get(str(frame.id));
    if (!pending) return true;
    this.#pending.delete(str(frame.id));
    if (frame.success === false) pending.reject(new Error(str(frame.error) || `${str(frame.command)} failed`));
    else pending.resolve(obj(frame.data));
    return true;
  }

  command(command: JsonObject, timeoutMs = 30_000): Promise<JsonObject> {
    const id = `ramulus-${randomUUID()}`;
    const result = new Promise<JsonObject>((resolve, reject) => this.#pending.set(id, { resolve, reject }));
    void this.proc.write({ ...command, id }).catch((error: unknown) => {
      this.#pending.get(id)?.reject(error instanceof Error ? error : new Error(String(error)));
      this.#pending.delete(id);
    });
    return withTimeout(result, timeoutMs, `pi ${str(command.type)}`).finally(() => this.#pending.delete(id));
  }
}

function piModelId(model: JsonObject): string {
  return `${str(model.provider)}/${str(model.id)}`;
}

function isPiBusyPromptError(error: unknown): boolean {
  const message = errorMessage(error);
  return /agent is already processing/i.test(message) && /streamingBehavior/i.test(message);
}

const PI_BUSY_PROMPT_RETRY_DELAYS_MS = [0, 100, 250, 500] as const;
const PI_BUSY_PROMPT_IDLE_POLL_DELAYS_MS = [150, 300, 500, 750, 1_000] as const;

const PI_AUTH_CHECK_CONCURRENCY = 3;

const PI_ENV_PROVIDER_MAP: ReadonlyArray<readonly [string, string]> = [
  ["ANTHROPIC_API_KEY", "anthropic"],
  ["ANTHROPIC_AUTH_TOKEN", "anthropic"],
  ["ANTHROPIC_OAUTH_TOKEN", "anthropic"],
  ["OPENAI_API_KEY", "openai"],
  ["GEMINI_API_KEY", "google"],
  ["GOOGLE_API_KEY", "google"],
  ["OPENROUTER_API_KEY", "openrouter"],
  ["AI_GATEWAY_API_KEY", "vercel-ai-gateway"],
  ["XAI_API_KEY", "xai"],
  ["GROQ_API_KEY", "groq"],
  ["MISTRAL_API_KEY", "mistral"],
  ["DEEPSEEK_API_KEY", "deepseek"],
  ["CEREBRAS_API_KEY", "cerebras"],
  ["MINIMAX_API_KEY", "minimax"],
  ["KIMI_API_KEY", "kimi-coding"],
  ["ZAI_API_KEY", "zai"],
  ["ZAI_CODING_CN_API_KEY", "zai-coding-cn"],
  ["CLOUDFLARE_API_KEY", "cloudflare-workers-ai"],
  ["CLOUDFLARE_API_KEY", "cloudflare-ai-gateway"],
  ["HF_TOKEN", "huggingface"],
  ["GITHUB_TOKEN", "github-copilot"],
  ["GH_TOKEN", "github-copilot"],
  ["COPILOT_GITHUB_TOKEN", "github-copilot"],
  ["AZURE_OPENAI_API_KEY", "azure-openai-responses"],
  ["AWS_ACCESS_KEY_ID", "amazon-bedrock"],
  ["AWS_BEARER_TOKEN_BEDROCK", "amazon-bedrock"],
  ["AWS_PROFILE", "amazon-bedrock"],
  ["GOOGLE_CLOUD_PROJECT", "google-vertex"],
  ["GOOGLE_APPLICATION_CREDENTIALS", "google-vertex"],
];

function hasPiConfiguredApiKey(raw: string, env: NodeJS.ProcessEnv): boolean {
  const trimmed = raw
    .trim()
    .replace(/^["']|["']$/g, "")
    .trim();
  if (!trimmed) return false;
  const envRef = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(trimmed);
  if (envRef?.[1]) {
    return isMeaningfulGatewaySecret(env[envRef[1]]);
  }
  // Pi models.json also accepts bare uppercase ENV_VAR names like `OPENAI_API_KEY`.
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(trimmed) && trimmed in env) {
    return isMeaningfulGatewaySecret(env[trimmed]);
  }
  return isMeaningfulGatewaySecret(trimmed);
}

function resolvePiAgentDir(env: NodeJS.ProcessEnv): string {
  return (
    env.PI_CODING_AGENT_DIR?.trim() || join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), ".pi", "agent")
  );
}

async function readPiDefaultThinkingLevel(agentDir: string): Promise<string | null> {
  // Pi 1.11 migrates settings.json to config.yml. A resumed session's get_state can still
  // contain its last explicit override, even after selecting the same model again.
  const yaml = await readFile(join(agentDir, "config.yml"), "utf8").catch(() => null);
  try {
    const settings =
      yaml === null
        ? JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"))
        : parseYaml(yaml, { maxAliasCount: 0, logLevel: "silent" });
    const level = str(obj(settings).defaultThinkingLevel).trim();
    return PI_THINKING_LEVELS.some((value) => value === level) ? level : null;
  } catch {
    return null;
  }
}

async function readConfiguredPiProviders(
  env: NodeJS.ProcessEnv,
  catalogProviders: readonly string[],
): Promise<{
  authJson: Set<string>;
  authJsonTypes: Map<string, string>;
  authJsonHasRefresh: Set<string>;
  modelsJson: Set<string>;
  modelsJsonBaseUrls: Map<string, string>;
  envProviders: Set<string>;
  defaultThinkingLevel: string | null;
}> {
  const agentDir = resolvePiAgentDir(env);
  const isIsolated = Boolean(env.PI_CODING_AGENT_DIR?.trim());
  const authJson = new Set<string>();
  const authJsonTypes = new Map<string, string>();
  const authJsonHasRefresh = new Set<string>();
  const modelsJson = new Set<string>();
  const modelsJsonBaseUrls = new Map<string, string>();
  const envProviders = new Set<string>();
  const [rawAuth, rawModels, defaultThinkingLevel] = await Promise.all([
    readFile(join(agentDir, "auth.json"), "utf8").catch(() => null),
    readFile(join(agentDir, "models.json"), "utf8").catch(() => null),
    readPiDefaultThinkingLevel(agentDir),
  ]);

  if (rawAuth) {
    try {
      const parsed = obj(JSON.parse(rawAuth));
      for (const [key, value] of Object.entries(parsed)) {
        const provider = key.trim();
        if (!provider || value === null || value === undefined || value === "") continue;
        if (typeof value === "object" && !Array.isArray(value) && Object.keys(value as JsonObject).length === 0) {
          continue;
        }
        authJson.add(provider);
        const entryObj = obj(value);
        const authType = str(entryObj.type).trim().toLowerCase();
        if (authType) authJsonTypes.set(provider, authType);
        if (str(entryObj.refresh) || str(entryObj.refresh_token) || str(entryObj.refreshToken)) {
          authJsonHasRefresh.add(provider);
        }
      }
    } catch {
      // Ignore malformed auth.json
    }
  }

  if (rawModels) {
    try {
      const parsed = obj(JSON.parse(rawModels));
      const providersObj = obj(parsed.providers);
      for (const [key, rawCfg] of Object.entries(providersObj)) {
        const provider = key.trim();
        const cfg = obj(rawCfg);
        const baseUrl = str(cfg.baseUrl) || str(cfg.base_url);
        if (provider && baseUrl && /^https?:\/\//i.test(baseUrl)) {
          modelsJsonBaseUrls.set(provider, baseUrl);
        }
        const hasKey = hasPiConfiguredApiKey(str(cfg.apiKey) || str(cfg.api_key), env);
        const isKeylessLoopback =
          !isIsolated &&
          Boolean(baseUrl && isLoopbackUrl(baseUrl) && Array.isArray(cfg.models) && cfg.models.length > 0);
        if (provider && (hasKey || isKeylessLoopback)) {
          modelsJson.add(provider);
        }
      }
    } catch {
      // Ignore malformed models.json
    }
  }

  const catalogSet = new Set(catalogProviders);
  for (const [envVar, provider] of PI_ENV_PROVIDER_MAP) {
    if (env[envVar]?.trim() && (catalogSet.size === 0 || catalogSet.has(provider))) {
      envProviders.add(provider);
    }
  }
  for (const provider of catalogSet) {
    const envVar = `${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
    if (env[envVar]?.trim()) envProviders.add(provider);
  }

  return {
    authJson,
    authJsonTypes,
    authJsonHasRefresh,
    modelsJson,
    modelsJsonBaseUrls,
    envProviders,
    defaultThinkingLevel,
  };
}

async function readCatalog(
  binary: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  extraArgs: readonly string[] = [],
): Promise<{ state: JsonObject; models: JsonObject[] }> {
  signal?.throwIfAborted();
  const proc = new AgentProcess(binary, ["--mode", "rpc", "--no-session", "--no-mcp", ...extraArgs], {
    cwd: resolveSafeTempDir(env),
    env,
  });
  const channel = new PiChannel(proc);
  proc.onFrame((frame) => void channel.settle(frame));
  const onAbort = () => void proc.terminate(300).catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const [state, models] = await Promise.all([
      // State supplies defaults only. A missing state reply must not erase a
      // successful catalog or lead us to guess which provider is signed out.
      channel.command({ type: "get_state" }, 22_000).catch(() => ({})),
      channel.command({ type: "get_available_models" }, 22_000),
    ]);
    signal?.throwIfAborted();
    return { state, models: arr(models.models).map(obj) };
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await proc.terminate(300);
  }
}

function piModelSupportsFast(model: JsonObject): boolean | undefined {
  const advertised = nativeFastSupport(model);
  if (advertised !== undefined) return advertised;
  const api = str(model.api).trim();
  return api === "openai-codex-responses" || api === "openai-responses" ? true : undefined;
}

function toModels(
  catalog: { state: JsonObject; models: JsonObject[] },
  settingsDefaultThinkingLevel: string | null = null,
): ModelOption[] {
  const current = obj(catalog.state.model);
  const currentId = Object.keys(current).length ? piModelId(current) : null;
  const stateThinkingLevel = str(catalog.state.thinkingLevel).trim() || null;
  return catalog.models
    .filter((m) => str(m.type) === "" || str(m.type) === "chat")
    .map((m) => {
      const id = piModelId(m);
      const isDefault = id === currentId;
      const efforts = derivePiThinkingLevels(m);
      const supportsFast = piModelSupportsFast(m);
      let defaultEffort: string | null = null;
      if (efforts.length > 0) {
        if (isDefault && stateThinkingLevel && efforts.includes(stateThinkingLevel)) {
          defaultEffort = stateThinkingLevel;
        } else if (settingsDefaultThinkingLevel && efforts.includes(settingsDefaultThinkingLevel)) {
          defaultEffort = settingsDefaultThinkingLevel;
        }
      }
      return {
        id,
        label: str(m.name) || id,
        efforts,
        defaultEffort,
        ...(efforts.length === 0 ? { effortsKnown: true } : {}),
        ...(supportsFast !== undefined ? { supportsFast } : {}),
        isDefault,
      };
    });
}

async function probePiLogin(
  binary: string,
  env: NodeJS.ProcessEnv,
  catalog: { state: JsonObject; models: JsonObject[] },
  signal?: AbortSignal,
): Promise<ProbeLoginReport> {
  const now = Date.now();
  const currentModel = obj(catalog.state.model);
  const currentProvider = str(currentModel.provider);
  const catalogProviders = [...new Set(catalog.models.map((m) => str(m.provider)).filter(Boolean))];
  const configured = await readConfiguredPiProviders(env, catalogProviders);

  const providers = new Set<string>();
  if (currentProvider) providers.add(currentProvider);
  for (const p of configured.authJson) providers.add(p);
  for (const p of configured.modelsJson) providers.add(p);
  for (const p of configured.envProviders) providers.add(p);
  if (providers.size === 0) {
    for (const p of catalogProviders.slice(0, 3)) providers.add(p);
  }

  if (providers.size === 0) {
    return {
      state: "unknown",
      models: toModels(catalog, configured.defaultThinkingLevel),
      auth: {
        topology: "multi-provider",
        state: "unknown",
        accounts: [],
        activeAccountId: null,
        canSwitchAccount: false,
        canLogout: false,
        supportsIsolatedProfiles: true,
        methods: piAuthMethods,
        manualCommand: "pi auth login <provider>",
        lastCheckedAt: now,
      },
    };
  }

  const catalogProviderSet = new Set(catalogProviders);
  const accounts: AccountSummary[] = [];
  let currentAuthed: boolean | null = null;
  let incomplete = false;
  const providerList = Array.from(providers);
  let cursor = 0;

  const pushActiveAccount = (provider: string, authKind: AccountSummary["authKind"]) => {
    const endpoint = configured.modelsJsonBaseUrls.get(provider) ?? null;
    const effectiveAuthKind: AccountSummary["authKind"] =
      endpoint && authKind === "api_key" ? "custom_gateway" : authKind;
    const source: AccountSummary["source"] = env.PI_CODING_AGENT_DIR
      ? "isolated_profile"
      : configured.envProviders.has(provider) &&
          !configured.authJson.has(provider) &&
          !configured.modelsJson.has(provider)
        ? "host_env"
        : "native_store";
    accounts.push({
      id: `pi:${provider}`,
      provider,
      source,
      authKind: effectiveAuthKind,
      status: "active",
      email: null,
      displayName: `Pi · ${provider}`,
      orgOrWorkspace: null,
      plan: null,
      endpoint,
      expiresAt: null,
      rateLimits: null,
      isActive: provider === currentProvider,
    });
  };

  const worker = async () => {
    while (cursor < providerList.length) {
      if (signal?.aborted) return;
      const provider = providerList[cursor++];
      if (!provider) continue;
      const args = ["auth", "check", "--provider", provider];
      if (provider === currentProvider && str(currentModel.id)) {
        args.push("--model", str(currentModel.id));
      }
      args.push("--json", "--no-refresh", "--no-mcp");
      let res = await runCommand(binary, args, { env, timeoutMs: 15_000, ...(signal ? { signal } : {}) });
      if (!res.ok && /unknown option.*--no-mcp/i.test(res.stderr)) {
        res = await runCommand(
          binary,
          args.filter((a) => a !== "--no-mcp"),
          { env, timeoutMs: 15_000, ...(signal ? { signal } : {}) },
        );
      }
      if (res.code === 0) {
        if (provider === currentProvider) currentAuthed = true;
        let authKind: AccountSummary["authKind"] = "api_key";
        try {
          const parsed = obj(JSON.parse(res.stdout));
          const authType = str(parsed.authType).toLowerCase();
          if (authType.includes("oauth")) authKind = "subscription_oauth";
        } catch {
          // non-JSON output (older pi CLI or fixture) defaults to api_key
        }
        pushActiveAccount(provider, authKind);
      } else if (res.code === 1 || res.code === 2) {
        // `pi auth check` skips extensions, so extension-registered providers (e.g. `devin`) return
        // `reason: "provider_not_found"` even when `get_available_models` confirmed they are live and
        // `auth.json` / `models.json` / env hold their credentials.
        let reason = "";
        try {
          reason = str(obj(JSON.parse(res.stdout)).reason).toLowerCase();
        } catch {
          // non-JSON failure output
        }
        const isConfiguredExtensionProvider =
          reason === "provider_not_found" &&
          catalogProviderSet.has(provider) &&
          (configured.authJson.has(provider) ||
            configured.modelsJson.has(provider) ||
            configured.envProviders.has(provider));
        // `--no-refresh` intentionally skips OAuth token refresh during probe; an OAuth entry that still has
        // a refresh token will auto-refresh on turn execution and must not report false `needs-login`.
        const isRefreshableOAuth =
          configured.authJsonHasRefresh.has(provider) &&
          /expired|refresh|token/i.test(`${reason} ${res.stdout} ${res.stderr}`);
        // Custom gateway / loopback provider in `models.json` confirmed live in `get_available_models`.
        const isConfiguredModelsGateway = catalogProviderSet.has(provider) && configured.modelsJson.has(provider);
        if (isConfiguredExtensionProvider || isRefreshableOAuth || isConfiguredModelsGateway) {
          if (provider === currentProvider) currentAuthed = true;
          const storedType = configured.authJsonTypes.get(provider) ?? "";
          pushActiveAccount(
            provider,
            isRefreshableOAuth || storedType.includes("oauth") ? "subscription_oauth" : "api_key",
          );
        } else if (provider === currentProvider) {
          currentAuthed = false;
        }
      } else {
        incomplete = true;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(PI_AUTH_CHECK_CONCURRENCY, providerList.length) }, () => worker()));

  // Order active provider first
  accounts.sort((a, b) => Number(b.isActive) - Number(a.isActive));

  let state: ProbeLoginReport["state"] = "unknown";
  let authState: ExecutorAuthInfo["state"] = "unknown";
  // Bound optional provider checks separately from RPC discovery. A slow
  // provider must not take the entire catalog down with it.
  if (incomplete || signal?.aborted) {
    state = "partial";
    authState = accounts.length ? "partial" : "unknown";
  } else if (accounts.length > 0 && currentAuthed !== false) {
    state = "ready";
    authState = "authenticated";
  } else if (accounts.length > 0 && currentAuthed === false) {
    state = "partial";
    authState = "partial";
  } else if (currentAuthed === false) {
    state = "needs-login";
    authState = "unauthenticated";
  }

  return {
    state,
    ...(incomplete || signal?.aborted
      ? { message: "Pi returned models but some provider checks did not finish." }
      : {}),
    models: toModels(catalog, configured.defaultThinkingLevel),
    auth: {
      topology: "multi-provider",
      state: authState,
      accounts,
      activeAccountId: accounts.find((a) => a.isActive)?.id ?? accounts[0]?.id ?? null,
      canSwitchAccount: false,
      canLogout: accounts.length > 0,
      supportsIsolatedProfiles: true,
      methods: piAuthMethods,
      manualCommand: "pi auth login <provider>",
      lastCheckedAt: now,
    },
  };
}

const MAX_NESTED_CALLS = 128;
const MAX_NESTED_SUMMARY_CHARS = 180;
const MAX_NESTED_ERROR_CHARS = 400;
const MAX_NESTED_LOCATIONS = 48;

function piToolKind(name: string): ToolKind {
  if (name.startsWith("mcp__")) return "mcp";
  switch (name.toLowerCase()) {
    case "list_mcp_resources":
    case "list_mcp_resource_templates":
    case "read_mcp_resource":
      return "mcp";
    case "read":
    case "read_file":
      return "read";
    case "bash":
    case "shell":
    case "powershell":
    case "codemode":
    case "run_code":
      return "execute";
    case "edit":
    case "edit_file":
      return "edit";
    case "write":
    case "write_file":
      return "write";
    case "grep":
    case "find":
    case "ls":
    case "glob":
    case "tool_search":
    case "web_search":
      return "search";
    case "fetch":
    case "fetch_content":
    case "webfetch":
      return "fetch";
    case "subagent":
    case "delegate":
    case "agent":
    case "task":
      return "agent";
    default:
      return "other";
  }
}

function compactSingleLine(raw: string, maxChars = MAX_NESTED_SUMMARY_CHARS): string | null {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1).trimEnd()}…` : clean;
}

function summarizeNestedToolArgs(
  name: string,
  args: JsonObject,
  cwd: string,
): { summary: string | null; locations: Location[] } {
  const rawPath = str(args.path) || str(args.file_path) || str(args.filePath) || str(args.target_file);
  const norm = rawPath ? normalizeWorkspacePath(rawPath, cwd) : null;
  const line = num(args.offset) ?? num(args.line);
  const locations: Location[] = norm
    ? [
        {
          path: norm.path,
          line: line && line > 0 ? Math.trunc(line) : null,
          ...(norm.external ? { external: true } : {}),
        },
      ]
    : [];

  const lower = name.toLowerCase();
  if (lower === "bash" || lower === "shell" || lower === "powershell") {
    const cmd = compactSingleLine(str(args.command) || str(args.cmd));
    return { summary: cmd, locations };
  }
  if (
    norm &&
    (lower === "read" ||
      lower === "read_file" ||
      lower === "edit" ||
      lower === "edit_file" ||
      lower === "write" ||
      lower === "write_file")
  ) {
    const offset = num(args.offset);
    const limit = num(args.limit);
    const range =
      offset && offset > 0
        ? limit && limit > 0
          ? `:${Math.trunc(offset)}-${Math.trunc(offset + limit - 1)}`
          : `:${Math.trunc(offset)}`
        : "";
    return { summary: compactSingleLine(`${norm.path}${range}`), locations };
  }
  const pattern = str(args.pattern) || str(args.query) || str(args.glob);
  if (pattern) {
    const combined = norm ? `${pattern} · ${norm.path}` : pattern;
    return { summary: compactSingleLine(combined), locations };
  }
  const url = str(args.url) || (Array.isArray(args.urls) ? str(args.urls[0]) : "");
  if (url) return { summary: compactSingleLine(url), locations };
  if (norm) return { summary: compactSingleLine(norm.path), locations };

  const taskSummary = str(args.description) || str(args.task) || str(args.prompt) || str(args.message);
  if (taskSummary) {
    const role = str(args.role) || str(args.agent) || str(args.subagent_type);
    return { summary: compactSingleLine(role ? `${role}: ${taskSummary}` : taskSummary), locations };
  }

  const keys = Object.keys(args);
  if (keys.length === 0) return { summary: null, locations };
  try {
    return { summary: compactSingleLine(JSON.stringify(args)), locations };
  } catch {
    return { summary: null, locations };
  }
}

function summarizeDetailsCallArgs(
  name: string,
  rawArgs: string,
  cwd: string,
): { summary: string | null; locations: Location[] } {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { summary: null, locations: [] };
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return summarizeNestedToolArgs(name, parsed as JsonObject, cwd);
      }
    } catch {
      // Truncated JSON preview from Pi's previewArgs(); fall back to compact text.
    }
  }
  return { summary: compactSingleLine(trimmed), locations: [] };
}

function mapDetailsCallStatus(raw: string): NestedToolCall["status"] {
  switch (raw) {
    case "ok":
    case "completed":
      return "completed";
    case "error":
    case "failed":
      return "failed";
    case "cancelled":
    case "aborted":
      return "cancelled";
    default:
      return "running";
  }
}

interface PiNestedContainer {
  callId: string;
  subagentId: string | null;
  calls: NestedToolCall[];
  diffs: FileDiff[];
  locations: Location[];
  locationKeys: Set<string>;
}

function computeRollingOutputDelta(prev: string, next: string): string | null {
  if (!next || next === prev) return null;
  if (!prev) return next;
  if (next.startsWith(prev)) return next.slice(prev.length) || null;
  // Rolling tail truncation: find the longest suffix of `prev` that is a prefix of `next` in O(n) via KMP.
  const maxOverlap = Math.min(prev.length, next.length);
  const lps = new Int32Array(maxOverlap);
  let k = 0;
  for (let i = 1; i < maxOverlap; i++) {
    while (k > 0 && next.charCodeAt(i) !== next.charCodeAt(k)) k = lps[k - 1] ?? 0;
    if (next.charCodeAt(i) === next.charCodeAt(k)) k++;
    lps[i] = k;
  }
  const start = prev.length - maxOverlap;
  let j = 0;
  for (let i = start; i < prev.length; i++) {
    while (j > 0 && prev.charCodeAt(i) !== next.charCodeAt(j)) j = lps[j - 1] ?? 0;
    if (prev.charCodeAt(i) === next.charCodeAt(j)) j++;
  }
  if (j > 0) return next.slice(j) || null;
  return next;
}

function piDiffs(name: string, args: JsonObject, cwd = "", details?: JsonObject): FileDiff[] | null {
  const raw = str(args.path) || str(args.file_path);
  if (!raw) return null;
  const norm = normalizeWorkspacePath(raw, cwd);
  const base = { path: norm.path, ...(norm.external ? { external: true } : {}) };
  const lower = name.toLowerCase();
  const patch = str(details?.patch) || null;
  if (lower === "write" || lower === "write_file") {
    return [
      {
        ...base,
        changeKind: "create",
        oldText: null,
        newText: str(args.content),
        ...(patch ? { patch } : {}),
      },
    ];
  }
  if (lower === "edit" || lower === "edit_file") {
    if (patch) {
      return [{ ...base, changeKind: "edit", oldText: null, newText: "", patch }];
    }
    if (Array.isArray(args.edits)) {
      return arr(args.edits).map((e) => ({
        ...base,
        changeKind: "edit",
        oldText: str(obj(e).oldText),
        newText: str(obj(e).newText),
      }));
    }
    return [{ ...base, changeKind: "edit", oldText: str(args.oldText), newText: str(args.newText) }];
  }
  return null;
}

type Pending = {
  uiId: string;
  method: "confirm" | "select" | "input" | "editor";
  options: string[] | null;
  timer: NodeJS.Timeout | null;
};

type PiFastTierStage = {
  extensionPath: string;
  statePath: string;
  tempDir: string;
};

async function stagePiFastTier(env: NodeJS.ProcessEnv, fast: boolean): Promise<PiFastTierStage> {
  const tempDir = await mkdtemp(join(resolveSafeTempDir(env), "ramulus-pi-fast-"));
  const statePath = join(tempDir, "state");
  const extensionPath = join(tempDir, "extension.mjs");
  await writeFile(statePath, fast ? "fast\n" : "off\n", { mode: 0o600 });
  await writeFile(
    extensionPath,
    `import { readFileSync } from "node:fs";\n\nconst statePath = ${JSON.stringify(statePath)};\n\nexport default function (pi) {\n  pi.on("before_provider_request", (event, ctx) => {\n    const api = ctx.model?.api;\n    if (api !== "openai-codex-responses" && api !== "openai-responses") return;\n    if (readFileSync(statePath, "utf8").trim() !== "fast") return;\n    const payload = event.payload;\n    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;\n    return { ...payload, service_tier: "fast" };\n  });\n}\n`,
    { mode: 0o600 },
  );
  return { extensionPath, statePath, tempDir };
}

class PiSession implements AgentSession {
  readonly executor = ID;
  readonly #core = new SessionCore<Pending>(ID, (pending) => {
    if (pending.timer) clearTimeout(pending.timer);
  });
  readonly #proc: AgentProcess;
  readonly #channel: PiChannel;
  readonly #options: StartOptions;
  readonly #launchedPermissionMode: PermissionMode;
  readonly #fastTier: PiFastTierStage | null;
  #turn = 0;
  #cancelling = false;
  #cancelRequestedTurn: number | null = null;
  #messages = new Map<string, number>();
  #tools = new Map<
    string,
    { name: string; args: JsonObject; parentToolCallId: string | null; subagentId: string | null; settled?: boolean }
  >();
  #toolOutputPrev = new Map<string, string>();
  #activeSubagents = new Set<string>();
  #subagentModels = new Map<string, string>();
  #nestedContainers = new Map<string, PiNestedContainer>();
  #skillInvokeMap = new Map<string, string>();
  #discoveredSkills: SkillDiscoveryEntry[] = [];
  #lastAssistant: JsonObject | null = null;
  #lastRetryError: string | null = null;
  #contextWindow: number | null = null;
  #defaultThinkingLevel: string | null = null;
  readonly #agentDir: string;
  #availableModels: JsonObject[] | null = null;
  #catalogCache: { get(): JsonObject[] | null; set(models: JsonObject[]): void } | null = null;
  #activeModel: JsonObject | null = null;
  #lastForkEntryId: string | null = null;
  #lastSeenForkTailId: string | null = null;
  #turnOpeningEntryId: string | null = null;
  #turnForkCaptured = false;
  #lastSessionName: string | null = null;
  #pendingSession: { id: string; file: string } | null = null;
  #lastInputTokens: number | null = null;
  #turnUsage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    costTotal: 0,
    hasCost: false,
  };
  #compacting = false;
  #settlingTurn: number | null = null;
  #goalBranch: PiGoalBranch | null = null;
  #lastGoal: string | undefined;
  #lastGoalObj: NativeGoal | null | undefined;
  #goalResumePending = false;
  #goalRead: Promise<void> | null = null;
  #goalDirty = false;
  #runStarted = false;

  constructor(
    binary: string,
    options: StartOptions,
    env: NodeJS.ProcessEnv,
    resumeId: string | null,
    libraryArgs: string[],
    forkOnly = false,
    catalogCache: { get(): JsonObject[] | null; set(models: JsonObject[]): void } | null = null,
    fastTier: PiFastTierStage | null = null,
  ) {
    this.#options = options;
    this.#agentDir = resolvePiAgentDir(env);
    this.#launchedPermissionMode = options.permissionMode;
    this.#fastTier = fastTier;
    this.#catalogCache = catalogCache;
    const args = ["--mode", "rpc"];
    if (resumeId) args.push("--session", resumeId);
    const extraArgs = options.extraArgs ?? [];
    const hasToolsFlag = extraArgs.some(
      (arg) => arg === "--tools" || arg.startsWith("--tools=") || arg === "-t" || arg.startsWith("-t="),
    );
    const hasNoMcpFlag = extraArgs.includes("--no-mcp");
    if (options.permissionMode === "read-only") {
      if (!hasToolsFlag) {
        args.push("--tools", "read,grep,find,ls");
      }
      if (!hasNoMcpFlag) {
        args.push("--no-mcp");
      }
    } else if (forkOnly && !hasNoMcpFlag) {
      args.push("--no-mcp");
    }
    this.#proc = new AgentProcess(
      binary,
      [...args, ...libraryArgs, ...(fastTier ? ["--extension", fastTier.extensionPath] : []), ...extraArgs],
      {
        cwd: options.cwd,
        env,
      },
    );
    this.#core.bindOutput(this.#proc.child.stdout);
    this.#channel = new PiChannel(this.#proc);
    this.#proc.onFrame((frame) => this.#onFrame(frame));
    void this.#proc.exited.then((info) =>
      this.#core.transportClosed(transportLost(NAME, this.#proc.stderrTail(300) || info.error || `exit ${info.code}`)),
    );
  }

  async open(resumeId: string | null, fork?: { entryId?: string; forkOnly?: boolean }): Promise<void> {
    try {
      if (fork) {
        if (fork.entryId) {
          const res = await this.#channel.command({ type: "fork", entryId: fork.entryId });
          if (res.cancelled === true) {
            throw new AgentError("protocol_error", "A Pi extension cancelled session fork");
          }
        } else {
          const res = await this.#channel.command({ type: "clone" });
          if (res.cancelled === true) {
            throw new AgentError("protocol_error", "A Pi extension cancelled session clone");
          }
        }
      }
      if (fork?.forkOnly) {
        const state = await this.#channel.command({ type: "get_state" });
        const sessionId = str(state.sessionId);
        if (!sessionId) throw new AgentError("protocol_error", "Pi did not return a session ID");
        if (resumeId && sessionId === resumeId) {
          throw new AgentError("protocol_error", "Pi fork did not return a new native session ID");
        }
        this.#core.setNativeId(sessionId);
        return;
      }
      await this.#selectModel(this.#options.model);
      // Pipeline the initial state and command catalog. A fresh Pi ID can still be in memory only.
      const [state, commandsRes, configuredLevel] = await Promise.all([
        this.#channel.command({ type: "get_state" }),
        this.#channel.command({ type: "get_commands" }, 10_000).catch(() => null),
        resumeId ? readPiDefaultThinkingLevel(this.#agentDir) : null,
      ]);
      this.#captureModelDefaults(state);
      if (configuredLevel) this.#defaultThinkingLevel = configuredLevel;
      const sessionId = str(state.sessionId);
      if (!sessionId) throw new AgentError("protocol_error", "Pi did not return a session ID");
      if (fork && resumeId && sessionId === resumeId) {
        throw new AgentError("protocol_error", "Pi fork did not return a new native session ID");
      }
      if (resumeId && !fork && !sessionId.startsWith(resumeId) && sessionId !== resumeId) {
        throw new AgentError("session_expired", `Pi opened a different session (${sessionId})`);
      }
      await this.#applyEffort(this.#options.effort);
      const sessionFile = str(state.sessionFile);
      if (!resumeId && sessionFile && state.messageCount === 0) {
        this.#pendingSession = { id: sessionId, file: sessionFile };
        await this.#confirmSessionFile();
      } else {
        this.#core.setNativeId(sessionId);
      }
      const initialName = sanitizeNativeTitle(str(state.sessionName));
      if (initialName) {
        this.#lastSessionName = initialName;
        this.#core.emit({ type: "session.title", title: initialName, source: "native" });
      }
      if (commandsRes) {
        this.#configureGoal(commandsRes.commands);
        const { commands, skillInvokeMap, discoveredSkills } = parsePiCommands(commandsRes.commands);
        this.#skillInvokeMap = skillInvokeMap;
        this.#discoveredSkills = discoveredSkills;
        if (commands.length > 0) {
          this.#core.emit({ type: "commands.updated", commands });
        }
        await this.#refreshGoal(state);
      }
    } catch (error) {
      await this.#proc.terminate(1_000);
      const tail = this.#proc.stderrTail(600);
      if (
        resumeId &&
        /no session found matching|session (?:id )?(?:not found|does not exist|is ambiguous)/i.test(tail)
      ) {
        throw new AgentError("session_expired", `Pi could not find session ${resumeId}: ${tail}`);
      }
      if (error instanceof AgentError) throw error;
      const message = tail || errorMessage(error);
      throw buildAgentError(message, {
        fallback: "transport_lost",
        prefix: "Pi failed to start",
      });
    }
  }

  // Pi 1.9.1 assigns a file path at startup but creates the file only on the first user or
  // assistant message. Local extension commands can finish without creating a resumable session.
  async #confirmSessionFile(): Promise<void> {
    const pending = this.#pendingSession;
    if (!pending) return;
    const info = await stat(pending.file).catch(() => null);
    if (!info?.isFile() || !info.size || this.#core.closing || pending !== this.#pendingSession) return;
    this.#pendingSession = null;
    this.#core.setNativeId(pending.id);
  }

  async #loadAvailableModels(forceRefresh = false): Promise<JsonObject[]> {
    if (!forceRefresh && this.#availableModels !== null) return this.#availableModels;
    try {
      const res = await this.#channel.command({ type: "get_available_models" }, 15_000);
      const models = arr(res.models).map(obj);
      this.#availableModels = models;
      if (models.length > 0) this.#catalogCache?.set(models);
      return models;
    } catch {
      if (this.#proc.hasExited) throw transportLost(NAME, this.#proc.stderrTail(400));
      return [];
    }
  }

  #captureModelDefaults(state: JsonObject): void {
    // Read immediately after model selection, before any override or its thinking_level_changed echo.
    const model = obj(state.model);
    if (Object.keys(model).length > 0) this.#activeModel = model;
    this.#contextWindow = num(model.contextWindow);
    this.#defaultThinkingLevel = str(state.thinkingLevel).trim() || null;
  }

  async #selectModel(model: string | null): Promise<void> {
    if (model) {
      const trimmed = model.trim();
      const slashIdx = trimmed.indexOf("/");
      const directProvider = slashIdx > 0 ? trimmed.slice(0, slashIdx) : "";
      const directModelId = slashIdx > 0 ? trimmed.slice(slashIdx + 1) : "";

      let target: { provider: string; modelId: string; model?: JsonObject } | null = null;
      const seeded = this.#availableModels ?? this.#catalogCache?.get() ?? null;
      if (seeded !== null) {
        const matched = resolvePiModelChoice(trimmed, seeded);
        if (matched) target = matched;
      }

      if (target) {
        try {
          const res = await this.#channel.command({
            type: "set_model",
            provider: target.provider,
            modelId: target.modelId,
          });
          this.#activeModel = Object.keys(res).length > 0 ? res : (target.model ?? null);
        } catch (error) {
          if (this.#proc.hasExited) throw transportLost(NAME, this.#proc.stderrTail(400));
          const errMsg = errorMessage(error);
          if (/timed out/i.test(errMsg)) {
            throw new AgentError("transport_lost", `Pi timed out setting model ${model}: ${errMsg}`, true);
          }
          // If the hit came from adapter cache, refresh once from the live Pi process before giving up.
          if (this.#availableModels === null) {
            const fresh = await this.#loadAvailableModels(true);
            const retried = resolvePiModelChoice(trimmed, fresh);
            if (retried && (retried.provider !== target.provider || retried.modelId !== target.modelId)) {
              const res = await this.#channel.command({
                type: "set_model",
                provider: retried.provider,
                modelId: retried.modelId,
              });
              this.#activeModel = Object.keys(res).length > 0 ? res : retried.model;
            } else {
              throw new AgentError("model_unavailable", `Pi cannot use model ${model}: ${errorMessage(error)}`);
            }
          } else {
            throw new AgentError("model_unavailable", `Pi cannot use model ${model}: ${errorMessage(error)}`);
          }
        }
      } else if (directProvider && directModelId) {
        try {
          const res = await this.#channel.command({
            type: "set_model",
            provider: directProvider,
            modelId: directModelId,
          });
          this.#activeModel = Object.keys(res).length > 0 ? res : null;
        } catch (directError) {
          if (this.#proc.hasExited) throw transportLost(NAME, this.#proc.stderrTail(400));
          const available = await this.#loadAvailableModels();
          const matched = resolvePiModelChoice(trimmed, available);
          if (!matched || (matched.provider === directProvider && matched.modelId === directModelId)) {
            throw new AgentError("model_unavailable", `Pi cannot use model ${model}: ${errorMessage(directError)}`);
          }
          try {
            const res = await this.#channel.command({
              type: "set_model",
              provider: matched.provider,
              modelId: matched.modelId,
            });
            this.#activeModel = Object.keys(res).length > 0 ? res : matched.model;
          } catch (retryError) {
            if (this.#proc.hasExited) throw transportLost(NAME, this.#proc.stderrTail(400));
            throw new AgentError("model_unavailable", `Pi cannot use model ${model}: ${errorMessage(retryError)}`);
          }
        }
      } else {
        const available = await this.#loadAvailableModels();
        const matched = resolvePiModelChoice(trimmed, available);
        if (!matched) {
          throw new AgentError("model_unavailable", `Pi cannot find model ${model}`);
        }
        try {
          const res = await this.#channel.command({
            type: "set_model",
            provider: matched.provider,
            modelId: matched.modelId,
          });
          this.#activeModel = Object.keys(res).length > 0 ? res : matched.model;
        } catch (error) {
          if (this.#proc.hasExited) throw transportLost(NAME, this.#proc.stderrTail(400));
          throw new AgentError("model_unavailable", `Pi cannot use model ${model}: ${errorMessage(error)}`);
        }
      }
    }
  }

  async #applyEffort(effort: string | null, timeoutMs?: number): Promise<boolean> {
    if (effort && this.#activeModel?.reasoning !== false) {
      const supportedLevels =
        this.#activeModel && this.#activeModel.reasoning === true ? derivePiThinkingLevels(this.#activeModel) : null;
      const level = piWireThinkingLevel(effort, supportedLevels);
      if (level) {
        try {
          await this.#channel.command({ type: "set_thinking_level", level }, timeoutMs);
          return true;
        } catch (error) {
          if (this.#proc.hasExited) throw transportLost(NAME, this.#proc.stderrTail(400));
          throw new AgentError("unsupported", `Pi cannot set thinking level ${effort}: ${errorMessage(error)}`);
        }
      }
    }
    return false;
  }

  async updateSessionEffort(effort: string): Promise<boolean> {
    if (!this.#core.turnActive || this.#core.closing || this.#cancelling) return false;
    return this.#applyEffort(effort, 4_000);
  }

  async configureModel(selection: ModelSelection, previous: ModelSelection): Promise<boolean> {
    if (!selection.model && previous.model) return false;
    const modelChanged = selection.model !== previous.model;
    const effortChanged = selection.effort !== previous.effort;
    if (modelChanged) {
      await this.#selectModel(selection.model);
      this.#captureModelDefaults(await this.#channel.command({ type: "get_state" }));
      await this.#applyEffort(selection.effort);
    } else if (effortChanged) {
      const reset = selection.effort === null || canonicalizeEffort(selection.effort) === "auto";
      if (reset && !this.#defaultThinkingLevel) return false;
      await this.#applyEffort(reset ? this.#defaultThinkingLevel : selection.effort);
    }
    if (this.#fastTier && selection.fast !== previous.fast) {
      await writeFile(this.#fastTier.statePath, selection.fast === true ? "fast\n" : "off\n", { mode: 0o600 });
    }
    return true;
  }

  nativeRef(): NativeRef | null {
    return this.#core.ref;
  }

  events(): AsyncIterable<AgentEvent> {
    return this.#core.queue;
  }

  async #fetchCommands(emitCommands: boolean): Promise<SkillDiscoveryEntry[]> {
    if (this.#proc.hasExited || this.#core.closing) return [...this.#discoveredSkills];
    const res = await this.#channel.command({ type: "get_commands" }, 10_000);
    this.#configureGoal(res.commands);
    const { commands, skillInvokeMap, discoveredSkills } = parsePiCommands(res.commands);
    this.#skillInvokeMap = skillInvokeMap;
    this.#discoveredSkills = discoveredSkills;
    if (emitCommands && commands.length > 0) {
      this.#core.emit({ type: "commands.updated", commands });
    }
    return [...discoveredSkills];
  }

  async listDiscoveredSkills(): Promise<SkillDiscoveryEntry[]> {
    if (this.#proc.hasExited || this.#core.closing) {
      return [...this.#discoveredSkills];
    }
    try {
      return await this.#fetchCommands(false);
    } catch {
      return [...this.#discoveredSkills];
    }
  }

  #rewriteSkillTokens(text: string, mentions: TurnInput["mentions"]): string {
    let out = text;
    for (const mention of mentions) {
      if (mention.kind !== "skill" || !mention.ref) continue;
      // /skill:goal and /goal can coexist. Do not rewrite a command in the
      // same prompt as an explicitly namespaced skill.
      if (mentions.some((m) => m.kind === "command" && m.ref === mention.ref)) continue;
      const target = mention.invokeText || this.#skillInvokeMap.get(mention.ref);
      if (!target || target === `/${mention.ref}`) continue;
      const escaped = mention.ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`(^|\\s)\\/${escaped}(?=\\s|$)`, "g"), `$1${target}`);
    }
    return out;
  }

  async #buildPromptCommand(type: "prompt" | "steer", input: TurnInput): Promise<JsonObject> {
    const rawText = this.#rewriteSkillTokens(input.text, input.mentions);
    const baseText = formatPromptText({ text: rawText, mentions: input.mentions });
    const message = composeTurnText(baseText, input.attachments);
    const images: JsonObject[] = [];
    const encodedImages = await Promise.all((input.attachments ?? []).map((att) => readImageBase64(att)));
    for (const img of encodedImages) {
      if (img) images.push({ type: "image", data: img.data, mimeType: img.mimeType });
    }
    return { type, message, ...(images.length ? { images } : {}) };
  }

  async #promptWithRecovery(cmd: JsonObject, turn: number): Promise<JsonObject | null> {
    const isCurrent = () =>
      turn === this.#turn &&
      this.#cancelRequestedTurn !== turn &&
      !this.#cancelling &&
      !this.#core.closing &&
      !this.#proc.hasExited;
    let lastBusyError: unknown = null;

    try {
      return await this.#channel.command(cmd, 60_000);
    } catch (error) {
      if (!isPiBusyPromptError(error)) throw error;
      lastBusyError = error;
    }

    // The first follow-up is immediate. Later attempts cover the short window in
    // which Pi is still draining the previous native run or its one-at-a-time queue.
    for (const delayMs of PI_BUSY_PROMPT_RETRY_DELAYS_MS) {
      if (!isCurrent()) return null;
      if (delayMs > 0) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      if (!isCurrent()) return null;
      try {
        return await this.#channel.command({ ...cmd, streamingBehavior: "followUp" }, 60_000);
      } catch (error) {
        if (!isPiBusyPromptError(error)) throw error;
        lastBusyError = error;
      }
    }

    // A Pi version or extension can reject follow-up while the native run is
    // settling. Once get_state reports idle, retry the original prompt, which
    // remains safe because every busy response rejected the input before admit.
    for (const delayMs of PI_BUSY_PROMPT_IDLE_POLL_DELAYS_MS) {
      if (!isCurrent()) return null;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      if (!isCurrent()) return null;
      let state: JsonObject;
      try {
        state = await this.#channel.command({ type: "get_state" }, 3_000);
      } catch (error) {
        if (this.#proc.hasExited) throw error;
        continue;
      }
      if (state.isStreaming === true) continue;
      try {
        return await this.#channel.command(cmd, 60_000);
      } catch (error) {
        if (!isPiBusyPromptError(error)) throw error;
        lastBusyError = error;
      }
    }

    throw lastBusyError instanceof Error ? lastBusyError : new Error("Pi remained busy while accepting a prompt");
  }

  async send(input: TurnInput): Promise<void> {
    this.#goalResumePending = false;
    this.#liveMarkers.clear();
    this.#core.beginTurn();
    const turn = ++this.#turn;
    this.#runStarted = false;
    this.#cancelling = false;
    this.#cancelRequestedTurn = null;
    this.#lastAssistant = null;
    this.#lastRetryError = null;
    this.#messages.clear();
    this.#tools.clear();
    this.#toolOutputPrev.clear();
    this.#turnOpeningEntryId = null;
    this.#turnForkCaptured = false;
    this.#activeSubagents.clear();
    this.#subagentModels.clear();
    this.#nestedContainers.clear();
    this.#turnUsage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      costTotal: 0,
      hasCost: false,
    };
    try {
      const cmd = await this.#buildPromptCommand("prompt", input);
      if (this.#cancelling || turn !== this.#turn) {
        this.#core.endTurn("interrupted", null, { undelivered: true });
        return;
      }
      const reply = await this.#promptWithRecovery(cmd, turn);
      if (!reply) {
        if (turn === this.#turn && this.#core.turnActive) {
          this.#core.endTurn("interrupted", null, { undelivered: true });
        }
        return;
      }
      // An extension handles its own input and can start a separate run via sendUserMessage.
      if (reply.disposition === "handled" && turn === this.#turn && this.#core.turnActive) {
        await this.#refreshSessionName();
        if (turn === this.#turn && !this.#runStarted) {
          this.#core.endTurn(this.#cancelling ? "interrupted" : "completed");
        }
      }
    } catch (error) {
      this.#core.abortTurnStart();
      if (this.#proc.hasExited) throw transportLost(NAME, this.#proc.stderrTail(300) || errorMessage(error));
      const message = errorMessage(error);
      throw buildAgentError(message, {
        fallback: "protocol_error",
        prefix: "Pi rejected input",
      });
    }
  }

  readonly #liveMarkers = new Map<string, boolean>();

  async observeLive({ text, image, hasActionResult = false }: AgentLiveObservation): Promise<boolean> {
    if (!this.#core.turnActive || this.#cancelling || this.#core.closing || this.#settlingTurn === this.#turn)
      return false;
    // Pi may wait until a long tool finishes to consume a queued picture.
    // Reserve a second slot for a receipt. Never change native queue mode
    // or let another motion frame get ahead of it.
    if (this.#liveMarkers.size && (!hasActionResult || [...this.#liveMarkers.values()].includes(true))) return false;
    const marker = `[Live observation ${randomUUID()}]`;
    this.#liveMarkers.set(marker, hasActionResult);
    const result = await this.#channel.command({
      type: "steer",
      message: `${marker}\n${text}`,
      images: [{ type: "image", ...image }],
    });
    if (result.disposition === "handled") {
      this.#liveMarkers.delete(marker);
      throw new AgentError("unsupported", "Pi did not queue the Live view");
    }
    return true;
  }

  async steer(input: TurnInput): Promise<void> {
    if (!this.#core.turnActive) throw new AgentError("unsupported", "No active Pi turn");
    try {
      const cmd = await this.#buildPromptCommand("steer", input);
      // Capture the turn-opening user entry before any mid-turn steer appends a newer user entry.
      if (!this.#turnForkCaptured && !this.#turnOpeningEntryId) {
        await this.#captureForkAnchor(this.#turn);
      }
      const message = str(cmd.message).trimStart();
      // Pi rejects extension/slash commands on `steer`. `prompt` with `streamingBehavior: "steer"`
      // dispatches them immediately during streaming while queueing normal text as steering.
      if (/^\/[^\s/]+(?:\s|$)/.test(message)) {
        await this.#channel.command({ ...cmd, type: "prompt", streamingBehavior: "steer" });
        if (this.#goalBranch && /^\/goal(?:\s|$)/.test(message)) {
          await this.#refreshGoal();
        } else if (/^\/name(?:\s|$)/.test(message)) {
          await this.#refreshSessionName();
        }
      } else {
        await this.#channel.command(cmd);
      }
    } catch (error) {
      if (error instanceof AgentError) throw error;
      if (this.#proc.hasExited) throw transportLost(NAME, errorMessage(error));
      throw new AgentError("protocol_error", `Pi rejected steer input: ${errorMessage(error)}`);
    }
  }

  async updateGoal(action: NativeGoalAction): Promise<NativeGoal | null> {
    if (!this.#goalBranch) {
      throw new AgentError("unsupported", "Pi goal extension is not loaded in this session");
    }
    if (this.#proc.hasExited || this.#core.closing) {
      throw transportLost(NAME, "Pi session is closed");
    }
    if (action.kind === "refresh") {
      await this.#refreshGoal();
      return this.#lastGoalObj ?? null;
    }
    if (action.kind === "resume" && this.#core.turnActive) {
      throw new AgentError("invalid_request", "Wait for the current Pi turn to finish before resuming the goal");
    }
    if (action.kind === "budget" && action.tokenBudget === null) {
      throw new AgentError(
        "invalid_request",
        "Pi goal extension requires a positive token budget; enter a higher budget or clear the goal",
      );
    }
    if (action.kind === "edit" && action.tokenBudget === null && this.#lastGoalObj?.tokenBudget != null) {
      throw new AgentError(
        "invalid_request",
        "Pi goal extension cannot remove an existing token budget; enter a higher budget or clear the goal",
      );
    }
    const currentObjective = this.#lastGoalObj?.objective ?? null;
    const cmdText = formatPiGoalCommand(action, currentObjective);
    if (!cmdText) {
      throw new AgentError("invalid_request", "Cannot format native Pi goal command for this action");
    }
    const willResume = action.kind === "resume";
    if (willResume && !this.#core.turnActive) this.#goalResumePending = true;
    else if (action.kind === "pause" || action.kind === "clear") this.#goalResumePending = false;
    try {
      await this.#channel.command(
        {
          type: "prompt",
          message: cmdText,
          ...(this.#core.turnActive ? { streamingBehavior: "steer" } : {}),
        },
        30_000,
      );
      await this.#refreshGoal();
      if (
        action.kind === "budget" &&
        action.resume &&
        !this.#core.turnActive &&
        this.#lastGoalObj &&
        this.#lastGoalObj.status !== "active" &&
        this.#lastGoalObj.status !== "complete"
      ) {
        this.#goalResumePending = true;
        await this.#channel.command({ type: "prompt", message: "/goal resume" }, 30_000);
        await this.#refreshGoal();
      }
      return this.#lastGoalObj ?? null;
    } catch (error) {
      this.#goalResumePending = false;
      if (error instanceof AgentError) throw error;
      if (this.#proc.hasExited) throw transportLost(NAME, this.#proc.stderrTail(300) || errorMessage(error));
      throw buildAgentError(errorMessage(error), {
        fallback: "protocol_error",
        prefix: "Pi rejected goal action",
      });
    }
  }

  #emitContextUsage(tokensAfter: number): void {
    const tokens = Math.max(0, Math.trunc(tokensAfter));
    this.#lastInputTokens = tokens;
    const cw =
      this.#contextWindow !== null && Number.isFinite(this.#contextWindow) && Math.trunc(this.#contextWindow) > 0
        ? Math.trunc(this.#contextWindow)
        : null;
    this.#core.emit({
      type: "usage",
      scope: "context",
      inputTokens: tokens,
      outputTokens: 0,
      contextTokens: tokens,
      contextWindow: cw,
    });
  }

  async compact(instructions?: string): Promise<void> {
    if (this.#core.turnActive || this.#compacting) {
      throw new AgentError("invalid_request", "Agent is busy; wait for the current turn or compaction to finish");
    }
    if (this.#proc.hasExited || this.#core.closing) {
      throw transportLost(NAME, "Pi session is closed");
    }
    this.#compacting = true;
    try {
      const trimmed = instructions?.trim() || null;
      const res = await this.#channel.command(
        {
          type: "compact",
          ...(trimmed ? { customInstructions: trimmed } : {}),
        },
        120_000,
      );
      const summary = str(res.summary) || null;
      const tokensBefore = num(res.tokensBefore) ?? this.#lastInputTokens;
      const rawAfter = num(res.estimatedTokensAfter ?? res.tokensAfter);
      let tokensAfter = rawAfter !== null && rawAfter >= 0 ? Math.trunc(rawAfter) : null;
      if (tokensAfter === null) {
        const stats = await this.#channel.command({ type: "get_session_stats" }, 5_000).catch(() => null);
        const statsObj = obj(stats);
        const contextUsageObj = obj(statsObj.contextUsage);
        const statsCw = num(contextUsageObj.contextWindow);
        if (statsCw !== null && Number.isFinite(statsCw) && Math.trunc(statsCw) > 0) {
          this.#contextWindow = Math.trunc(statsCw);
        }
        const tokensObj = obj(statsObj.tokens);
        const measured =
          num(contextUsageObj.tokens ?? statsObj.contextTokens ?? tokensObj.contextTokens ?? tokensObj.input) ??
          (summary ? Math.max(1, Math.ceil(summary.length / 4)) : null);
        if (measured !== null && measured > 0 && (tokensBefore === null || measured <= tokensBefore)) {
          tokensAfter = Math.trunc(measured);
        }
      }
      if (tokensAfter !== null) {
        this.#emitContextUsage(tokensAfter);
      }
      this.#core.emit({
        type: "context.compacted",
        summary: summary || trimmed || null,
        tokensBefore,
        tokensAfter,
      });
    } finally {
      this.#compacting = false;
    }
  }

  async cancel(): Promise<void> {
    if (!this.#core.turnActive) return;
    const turn = this.#turn;
    this.#cancelRequestedTurn = turn;
    this.#cancelling = true;
    // Only an explicit cancellation of this entire native turn can clear
    // pending steering (including corrections). Pi can run it after abort.
    // Never clear the operator's queue to replace an old frame or end sharing.
    if (this.#liveMarkers.size) {
      await this.#channel.command({ type: "clear_queue" }, 1500).catch(() => {});
      if (turn !== this.#turn || !this.#core.turnActive) return;
    }
    // Pi's abort waits for idle. An extension can be waiting for a dialog without an abort signal.
    const abort = this.#channel.command({ type: "abort" }, 15_000);
    const dialogs = Array.from(this.#core.pending, ([requestId, pending]) => {
      this.#core.withdraw(requestId);
      return this.#cancelUiRequest(pending.uiId);
    });
    try {
      await Promise.all([abort, ...dialogs]);
    } catch (error) {
      if (turn === this.#turn) this.#cancelling = false;
      if (error instanceof AgentError) throw error;
      if (this.#proc.hasExited) return;
      throw new AgentError("protocol_error", `Pi rejected interrupt: ${errorMessage(error)}`);
    }
  }

  async setPermissionMode(mode: PermissionMode): Promise<boolean> {
    if (mode !== "auto" && mode !== "read-only") {
      throw new AgentError("unsupported", "Pi does not support switching permission modes");
    }
    return mode === this.#launchedPermissionMode;
  }

  async setTitle(title: string): Promise<boolean> {
    const clean = title.trim();
    if (!clean) return false;
    try {
      await this.#channel.command({ type: "set_session_name", name: clean }, 10_000);
      this.#lastSessionName = clean;
      return true;
    } catch (error) {
      if (this.#proc.hasExited) throw transportLost(NAME, errorMessage(error));
      throw new AgentError("protocol_error", `Pi rejected session rename: ${errorMessage(error)}`);
    }
  }

  async answer(requestId: string, answer: RequestAnswer): Promise<void> {
    const pending = this.#core.pending.get(requestId);
    if (!pending) throw new AgentError("protocol_error", `No pending request ${requestId}`);
    let response: JsonObject;
    if (pending.method === "confirm") {
      if (answer.kind !== "permission")
        throw new AgentError("protocol_error", "This request requires a permission option");
      if (answer.optionId !== "confirm" && answer.optionId !== "reject") {
        throw new AgentError("protocol_error", `Pi does not offer option ${answer.optionId}`);
      }
      response = { confirmed: answer.optionId === "confirm" };
    } else {
      if (answer.kind !== "question") throw new AgentError("protocol_error", "This request requires a question answer");
      const values = answer.answers ?? {};
      const value = values.value?.[0];
      if (
        Object.keys(values).some((key) => key !== "value") ||
        (values.value?.length ?? 0) > 1 ||
        (value !== undefined && pending.options && !pending.options.includes(value))
      )
        throw new AgentError("protocol_error", "Invalid Pi question answer");
      response = value === undefined ? { cancelled: true } : { value };
    }
    if (pending.timer) clearTimeout(pending.timer);
    this.#core.pending.delete(requestId);
    await this.#proc.write({ type: "extension_ui_response", id: pending.uiId, ...response });
  }

  async close(): Promise<void> {
    this.#core.closing = true;
    this.#core.queue.releaseProducer();
    this.#core.withdrawRequests();
    await this.#proc.terminate();
    this.#core.queue.end();
    if (this.#fastTier) await rm(this.#fastTier.tempDir, { recursive: true, force: true });
  }

  // ── native frames ──

  /** Finds the nearest active subagent ancestor for a `parentToolCallId` chain (or null if rooted on the main agent). */
  #resolveOwningSubagent(parentToolCallId: string | null): string | null {
    let cur = parentToolCallId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (this.#activeSubagents.has(cur)) return cur;
      const tool = this.#tools.get(cur);
      if (!tool) break;
      if (tool.subagentId && this.#activeSubagents.has(tool.subagentId)) return tool.subagentId;
      cur = tool.parentToolCallId;
    }
    return null;
  }

  /** Resolves the owning non-subagent parent tool call (e.g. `codemode`) that receives nested `ctx.executeTool()` calls. */
  #resolveNestedContainerId(parentToolCallId: string): string {
    let cur = parentToolCallId;
    const seen = new Set<string>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const tool = this.#tools.get(cur);
      if (!tool?.parentToolCallId || this.#activeSubagents.has(tool.parentToolCallId)) {
        return cur;
      }
      cur = tool.parentToolCallId;
    }
    return parentToolCallId;
  }

  #ensureNestedContainer(callId: string, subagentId: string | null): PiNestedContainer {
    const existing = this.#nestedContainers.get(callId);
    if (existing) return existing;
    const created: PiNestedContainer = {
      callId,
      subagentId,
      calls: [],
      diffs: [],
      locations: [],
      locationKeys: new Set(),
    };
    this.#nestedContainers.set(callId, created);
    return created;
  }

  #appendContainerLocations(container: PiNestedContainer, locations: readonly Location[]) {
    for (const loc of locations) {
      if (container.locations.length >= MAX_NESTED_LOCATIONS) break;
      const key = `${loc.path}:${loc.line ?? ""}:${loc.external ? "1" : "0"}`;
      if (container.locationKeys.has(key)) continue;
      container.locationKeys.add(key);
      container.locations.push(loc);
    }
  }

  #emitContainerUpdate(container: PiNestedContainer, outputDelta: string | null = null) {
    this.#core.emit({
      type: "tool.updated",
      callId: container.callId,
      title: null,
      outputDelta,
      diffs: container.diffs.length > 0 ? [...container.diffs] : null,
      ...(container.locations.length > 0 ? { locations: [...container.locations] } : {}),
      nestedCalls: container.calls.map((c) => ({ ...c })),
      ...(container.subagentId ? { subagentId: container.subagentId } : {}),
    });
  }

  #mergeDetailsCalls(container: PiNestedContainer, rawCalls: readonly unknown[], finalize: boolean) {
    const placeholderId = `${container.callId}/?`;
    const matchedIndices = new Set<number>();

    for (let idx = 0; idx < rawCalls.length; idx++) {
      const entry = obj(rawCalls[idx]);
      const name = str(entry.name);
      if (!name) continue;
      const rawId = str(entry.id) || `${container.callId}/call-${idx + 1}`;
      const status = mapDetailsCallStatus(str(entry.status));
      const duration = num(entry.durationMs);
      const durationMs = duration !== null && duration >= 0 ? Math.round(duration) : null;
      const cost = num(entry.cost);
      const costUsd = cost !== null && cost >= 0 ? cost : null;
      const errText = compactSingleLine(str(entry.error), MAX_NESTED_ERROR_CHARS);
      const rawArgs = str(entry.args);
      const isPlaceholder = rawId === placeholderId;

      let targetIdx = -1;
      if (!isPlaceholder) {
        targetIdx = container.calls.findIndex((c, i) => !matchedIndices.has(i) && c.id === rawId);
      }
      if (targetIdx < 0 && isPlaceholder) {
        // Reconcile Pi codemode's temporary `${toolCallId}/?` entry with an active or same-name call.
        targetIdx = container.calls.findIndex(
          (c, i) => !matchedIndices.has(i) && c.name === name && c.status === "running",
        );
        if (targetIdx < 0 && !finalize) {
          targetIdx = container.calls.findIndex(
            (c, i) => !matchedIndices.has(i) && c.name === name && c.id === placeholderId,
          );
        }
      }
      if (targetIdx < 0 && !isPlaceholder) {
        // Upgrade an earlier placeholder recorded before `tool_execution_start` assigned the concrete id.
        targetIdx = container.calls.findIndex(
          (c, i) => !matchedIndices.has(i) && c.name === name && c.id === placeholderId,
        );
      }

      const existing = targetIdx >= 0 ? container.calls[targetIdx] : undefined;
      if (existing) {
        matchedIndices.add(targetIdx);
        const cur = existing;
        const parsed = !cur.summary && rawArgs ? summarizeDetailsCallArgs(name, rawArgs, this.#options.cwd) : null;
        if (parsed?.locations.length) this.#appendContainerLocations(container, parsed.locations);
        const nextId = !isPlaceholder
          ? rawId
          : finalize && cur.id === placeholderId
            ? `${container.callId}/call-${idx + 1}`
            : cur.id;
        const nextStatus: NestedToolCall["status"] =
          finalize && status === "running"
            ? cur.status === "running"
              ? "cancelled"
              : cur.status
            : cur.status !== "running" && status === "running"
              ? cur.status
              : status;
        container.calls[targetIdx] = {
          ...cur,
          id: nextId,
          status: nextStatus,
          ...(cur.summary ? {} : parsed?.summary ? { summary: parsed.summary } : {}),
          ...(durationMs !== null ? { durationMs } : {}),
          ...(costUsd !== null ? { costUsd } : {}),
          ...(errText ? { error: errText } : {}),
          ...(cur.locations?.length ? {} : parsed?.locations.length ? { locations: parsed.locations } : {}),
        };
      } else if (container.calls.length < MAX_NESTED_CALLS) {
        const parsed = rawArgs
          ? summarizeDetailsCallArgs(name, rawArgs, this.#options.cwd)
          : { summary: null, locations: [] };
        if (parsed.locations.length) this.#appendContainerLocations(container, parsed.locations);
        const concreteId = isPlaceholder && finalize ? `${container.callId}/call-${idx + 1}` : rawId;
        const created: NestedToolCall = {
          id: concreteId,
          name,
          toolKind: piToolKind(name),
          ...(parsed.summary ? { summary: parsed.summary } : {}),
          status: finalize && status === "running" ? "cancelled" : status,
          ...(durationMs !== null ? { durationMs } : {}),
          ...(costUsd !== null ? { costUsd } : {}),
          ...(errText ? { error: errText } : {}),
          ...(parsed.locations.length > 0 ? { locations: parsed.locations } : {}),
        };
        matchedIndices.add(container.calls.length);
        container.calls.push(created);
      }
    }

    if (finalize) {
      for (let i = 0; i < container.calls.length; i++) {
        const cur = container.calls[i];
        if (!cur) continue;
        const id = cur.id === placeholderId ? `${container.callId}/call-${i + 1}` : cur.id;
        if (cur.status === "running" || id !== cur.id) {
          container.calls[i] = { ...cur, id, status: cur.status === "running" ? "cancelled" : cur.status };
        }
      }
    }
  }

  #onFrame(frame: JsonObject) {
    if (this.#channel.settle(frame)) return;
    const parentToolCallId = str(frame.parentToolCallId) || null;
    const isAssistantMessageFrame =
      frame.type === "message_start" || frame.type === "message_update" || frame.type === "message_end";

    // Resolve whether `parentToolCallId` belongs to a genuine subagent.
    // Pi's `NestedToolCallRunner` (`ctx.executeTool()`, notably `codemode`) attaches `parentToolCallId`
    // to nested `tool_execution_*` frames and NEVER emits assistant messages under it.
    let subagentId: string | null = null;
    if (parentToolCallId) {
      if (this.#activeSubagents.has(parentToolCallId)) {
        subagentId = parentToolCallId;
      } else if (isAssistantMessageFrame) {
        const parentTool = this.#tools.get(parentToolCallId);
        // Pi can flush the final assistant frame after tool_execution_end.
        // It is not a new launch and must never fall through to the root.
        if (parentTool?.settled || frame.type === "message_end") return;
        if (!parentTool || !isNonSpawnToolName(parentTool.name)) {
          this.#activeSubagents.add(parentToolCallId);
          const detected = parentTool
            ? detectSubagentToolCall(ID, { name: parentTool.name, input: parentTool.args })
            : null;
          const parentSub = parentTool?.subagentId ?? null;
          this.#core.emit({
            type: "subagent.started",
            subagentId: parentToolCallId,
            parentToolCallId,
            ...(parentSub ? { parentSubagentId: parentSub } : {}),
            title: detected?.title || parentTool?.name || "Pi Subagent",
            ...(detected?.role ? { role: detected.role } : {}),
            ...(detected?.prompt ? { prompt: detected.prompt } : {}),
            ...(detected?.model ? { model: detected.model } : {}),
          });
          subagentId = parentToolCallId;
        }
      }
    }

    switch (frame.type) {
      case "agent_start":
        if (!parentToolCallId && !this.#core.turnActive && this.#goalResumePending) {
          this.#goalResumePending = false;
          this.#core.beginTurn();
          const turn = ++this.#turn;
          this.#runStarted = true;
          this.#cancelling = false;
          this.#lastAssistant = null;
          this.#lastRetryError = null;
          this.#messages.clear();
          this.#tools.clear();
          this.#toolOutputPrev.clear();
          this.#activeSubagents.clear();
          this.#nestedContainers.clear();
          this.#turnUsage = {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
            costTotal: 0,
            hasCost: false,
          };
          this.#core.emit({
            type: "turn.nativeAnchor",
            nativeTurnId: `pi-goal-${turn}`,
            goalContinuation: true,
          });
        } else if (!parentToolCallId && this.#core.turnActive) {
          this.#runStarted = true;
        }
        return;
      case "extension_ui_request":
        this.#onUiRequest(frame, subagentId ?? this.#resolveOwningSubagent(parentToolCallId));
        return;
      case "message_start":
        if (!parentToolCallId && !subagentId && this.#liveMarkers.size && obj(frame.message).role === "user") {
          const content = obj(frame.message).content;
          const texts = Array.isArray(content) ? content.map((part) => str(obj(part).text)) : [str(content)];
          for (const marker of this.#liveMarkers.keys()) {
            if (texts.some((text) => text.startsWith(marker))) this.#liveMarkers.delete(marker);
          }
        }
        if (str(obj(frame.message).role) === "assistant") {
          const scope = subagentId ?? "root";
          this.#messages.set(scope, (this.#messages.get(scope) ?? 0) + 1);
        }
        return;
      case "message_update":
        this.#onMessageUpdate(obj(frame.assistantMessageEvent), subagentId);
        return;
      case "message_end": {
        const message = obj(frame.message);
        if (this.#pendingSession && !parentToolCallId && (message.role === "user" || message.role === "assistant")) {
          // Pi emits message_end just before writing the entry. The following get_state is a
          // synchronization point, then read the first goal snapshot under the published ref.
          void this.#refreshSessionName();
        }
        if (str(message.role) !== "assistant") return;
        if (parentToolCallId) {
          // Keep nested/subagent assistant messages isolated from root `#lastAssistant` and `#turnUsage`.
          // Surface subagent model metadata when reported on child assistant messages.
          if (subagentId) {
            const msgModel = str(message.model).trim();
            const msgProvider = str(message.provider).trim();
            const fullModel =
              msgProvider && msgModel && !msgModel.includes("/") ? `${msgProvider}/${msgModel}` : msgModel;
            if (fullModel && this.#subagentModels.get(subagentId) !== fullModel) {
              this.#subagentModels.set(subagentId, fullModel);
              this.#core.emit({
                type: "subagent.updated",
                subagentId,
                model: fullModel,
              });
            }
          }
          return;
        }
        this.#lastAssistant = message;
        const usage = obj(message.usage);
        if (Object.keys(usage).length) {
          const cw =
            this.#contextWindow !== null && Number.isFinite(this.#contextWindow) && Math.trunc(this.#contextWindow) > 0
              ? Math.trunc(this.#contextWindow)
              : null;
          const stepCacheRead = Math.max(0, Math.trunc(num(usage.cacheRead) ?? 0));
          const stepCacheWrite = Math.max(0, Math.trunc(num(usage.cacheWrite) ?? 0));
          const stepInput = Math.max(0, Math.trunc((num(usage.input) ?? 0) + stepCacheRead + stepCacheWrite));
          const stepOutput = Math.max(0, Math.trunc(num(usage.output) ?? 0));
          const stepReasoning = Math.max(0, Math.trunc(num(usage.reasoning) ?? num(usage.thinking) ?? 0));
          const stepCost = num(obj(usage.cost).total);
          if (stepInput > 0) this.#lastInputTokens = stepInput;
          const stepContextTokens = stepInput + stepOutput;
          this.#turnUsage.input += stepInput;
          this.#turnUsage.output += stepOutput;
          this.#turnUsage.cacheRead += stepCacheRead;
          this.#turnUsage.cacheWrite += stepCacheWrite;
          this.#turnUsage.reasoning += stepReasoning;
          if (stepCost !== null && stepCost >= 0) {
            this.#turnUsage.costTotal += stepCost;
            this.#turnUsage.hasCost = true;
          }
          this.#core.emit({
            type: "usage",
            scope: "turn",
            inputTokens: this.#turnUsage.input,
            outputTokens: this.#turnUsage.output,
            ...(this.#turnUsage.cacheRead > 0 ? { cacheReadTokens: this.#turnUsage.cacheRead } : {}),
            ...(this.#turnUsage.cacheWrite > 0 ? { cacheWriteTokens: this.#turnUsage.cacheWrite } : {}),
            ...(this.#turnUsage.reasoning > 0 ? { reasoningTokens: this.#turnUsage.reasoning } : {}),
            ...(stepContextTokens > 0 ? { contextTokens: stepContextTokens } : {}),
            contextWindow: cw,
            ...(this.#turnUsage.hasCost ? { costUsd: Math.round(this.#turnUsage.costTotal * 1e8) / 1e8 } : {}),
          });
        }
        return;
      }
      case "tool_execution_start": {
        const callId = str(frame.toolCallId);
        const name = str(frame.toolName);
        const args = obj(frame.args);
        const isNestedInNonSubagent = Boolean(parentToolCallId && !this.#activeSubagents.has(parentToolCallId));
        const owningSubagent = isNestedInNonSubagent ? this.#resolveOwningSubagent(parentToolCallId) : subagentId;
        this.#tools.set(callId, { name, args, parentToolCallId, subagentId: owningSubagent });

        const detected = detectSubagentToolCall(ID, { name, input: args });

        if (isNestedInNonSubagent && parentToolCallId) {
          const containerId = this.#resolveNestedContainerId(parentToolCallId);
          const containerOwner = this.#tools.get(containerId)?.subagentId ?? owningSubagent;
          const container = this.#ensureNestedContainer(containerId, containerOwner);
          const { summary, locations } = summarizeNestedToolArgs(name, args, this.#options.cwd);
          this.#appendContainerLocations(container, locations);

          const placeholderId = `${containerId}/?`;
          const placeholderIdx = container.calls.findIndex(
            (c) => c.id === placeholderId && c.name === name && c.status === "running",
          );
          const existingIdx = placeholderIdx >= 0 ? placeholderIdx : container.calls.findIndex((c) => c.id === callId);
          const nextCall: NestedToolCall = {
            id: callId || `${containerId}/${container.calls.length + 1}`,
            name,
            toolKind: piToolKind(name),
            ...(summary ? { summary } : {}),
            status: "running",
            ...(locations.length > 0 ? { locations } : {}),
          };
          if (existingIdx >= 0) {
            container.calls[existingIdx] = { ...container.calls[existingIdx], ...nextCall };
          } else if (container.calls.length < MAX_NESTED_CALLS) {
            container.calls.push(nextCall);
          }
          this.#emitContainerUpdate(container);

          // If a codemode script itself invokes a real subagent tool (e.g. `tools.subagent(...)`),
          // project the real subagent cleanly without misclassifying the outer codemode call.
          if (detected && callId && !this.#activeSubagents.has(callId)) {
            this.#activeSubagents.add(callId);
            this.#core.emit({
              type: "subagent.started",
              subagentId: callId,
              parentToolCallId: null,
              ...(containerOwner ? { parentSubagentId: containerOwner } : {}),
              title: detected.title,
              ...(detected.role ? { role: detected.role } : {}),
              ...(detected.prompt ? { prompt: detected.prompt } : {}),
              ...(detected.model ? { model: detected.model } : {}),
              ...(detected.background ? { background: true } : {}),
            });
          }
          return;
        }

        if (detected && callId && !this.#activeSubagents.has(callId)) {
          this.#activeSubagents.add(callId);
          this.#core.emit({
            type: "subagent.started",
            subagentId: callId,
            parentToolCallId: callId,
            ...(subagentId ? { parentSubagentId: subagentId } : {}),
            title: detected.title,
            ...(detected.role ? { role: detected.role } : {}),
            ...(detected.prompt ? { prompt: detected.prompt } : {}),
            ...(detected.model ? { model: detected.model } : {}),
            ...(detected.background ? { background: true } : {}),
          });
        }
        const lowerName = name.toLowerCase();
        const rawPath = str(args.path) || str(args.file_path);
        const norm = rawPath ? normalizeWorkspacePath(rawPath, this.#options.cwd) : null;
        const rawOffset = lowerName === "read" || lowerName === "read_file" ? num(args.offset) : null;
        const line = rawOffset !== null && rawOffset > 0 ? Math.trunc(rawOffset) : null;
        const searchTerm =
          lowerName === "grep" ||
          lowerName === "find" ||
          lowerName === "glob" ||
          lowerName === "tool_search" ||
          lowerName === "web_search"
            ? str(args.pattern) || str(args.query)
            : "";
        const title = str(args.command)
          ? `${name}: ${str(args.command)}`
          : searchTerm
            ? `${name}: ${searchTerm}`
            : norm
              ? `${name}: ${norm.path}`
              : name;
        this.#core.emit({
          type: "tool.started",
          callId,
          toolKind: piToolKind(name),
          title,
          input: frame.args ?? null,
          locations: norm ? [{ path: norm.path, line, ...(norm.external ? { external: true } : {}) }] : [],
          ...(subagentId ? { subagentId } : {}),
        });
        return;
      }
      case "tool_execution_update": {
        if (parentToolCallId && !this.#activeSubagents.has(parentToolCallId)) {
          // Nested call streaming updates stay scoped inside their parent container; avoid orphaned tool.updated events.
          return;
        }
        const callId = str(frame.toolCallId);
        if (!callId) return;
        const partial = obj(frame.partialResult);
        const partialText = contentText(partial.content);
        let outputDelta: string | null = null;
        if (partialText) {
          const prevText = this.#toolOutputPrev.get(callId) ?? "";
          outputDelta = computeRollingOutputDelta(prevText, partialText);
          if (partialText !== prevText) {
            this.#toolOutputPrev.set(callId, partialText);
          }
        }
        const ownerSub = subagentId ?? this.#tools.get(callId)?.subagentId ?? null;
        const detailsCalls = arr(obj(partial.details).calls);
        if (detailsCalls.length > 0) {
          const container = this.#ensureNestedContainer(callId, ownerSub);
          this.#mergeDetailsCalls(container, detailsCalls, false);
          this.#emitContainerUpdate(container, outputDelta);
        } else if (outputDelta) {
          this.#core.emit({
            type: "tool.updated",
            callId,
            title: null,
            outputDelta,
            diffs: null,
            ...(ownerSub ? { subagentId: ownerSub } : {}),
          });
        }
        return;
      }
      case "tool_execution_end": {
        const callId = str(frame.toolCallId);
        this.#toolOutputPrev.delete(callId);
        const tool = this.#tools.get(callId);
        if (tool) tool.settled = true;
        const failed = frame.isError === true;
        const resultObj = obj(frame.result);
        const output = contentText(resultObj.content) || null;
        const structured = obj(resultObj.structuredContent);
        const details = obj(resultObj.details);
        const rawExit = num(structured.exit_code ?? structured.exitCode ?? details.exitCode ?? details.exit_code);
        const exitCode = rawExit !== null && Number.isFinite(rawExit) ? Math.trunc(rawExit) : null;
        const duration = num(frame.durationMs);
        const durationMs = duration !== null && duration >= 0 ? Math.round(duration) : null;
        if (this.#activeSubagents.has(callId)) {
          this.#activeSubagents.delete(callId);
          this.#subagentModels.delete(callId);
          this.#core.emit({
            type: "subagent.done",
            subagentId: callId,
            status: failed ? "failed" : "completed",
            summary: compactSubagentSummary(output),
            ...(output ? { output } : {}),
          });
        }

        if (parentToolCallId && !this.#activeSubagents.has(parentToolCallId)) {
          const containerId = this.#resolveNestedContainerId(parentToolCallId);
          const containerOwner =
            this.#tools.get(containerId)?.subagentId ?? this.#resolveOwningSubagent(parentToolCallId);
          const container = this.#ensureNestedContainer(containerId, containerOwner);
          const idx = container.calls.findIndex((c) => c.id === callId);
          const errText = failed ? compactSingleLine(output ?? "", MAX_NESTED_ERROR_CHARS) : null;
          const existingCall = idx >= 0 ? container.calls[idx] : undefined;
          if (existingCall) {
            container.calls[idx] = {
              ...existingCall,
              status: failed ? "failed" : "completed",
              ...(durationMs !== null ? { durationMs } : {}),
              ...(errText ? { error: errText } : {}),
            };
          } else if (container.calls.length < MAX_NESTED_CALLS) {
            const name = str(frame.toolName) || tool?.name || "tool";
            const parsed = tool
              ? summarizeNestedToolArgs(name, tool.args, this.#options.cwd)
              : { summary: null, locations: [] };
            this.#appendContainerLocations(container, parsed.locations);
            container.calls.push({
              id: callId || `${containerId}/${container.calls.length + 1}`,
              name,
              toolKind: piToolKind(name),
              ...(parsed.summary ? { summary: parsed.summary } : {}),
              status: failed ? "failed" : "completed",
              ...(durationMs !== null ? { durationMs } : {}),
              ...(errText ? { error: errText } : {}),
              ...(parsed.locations.length > 0 ? { locations: parsed.locations } : {}),
            });
          }
          if (!failed && tool) {
            const nestedDiffs = piDiffs(tool.name, tool.args, this.#options.cwd, details);
            if (nestedDiffs?.length) container.diffs.push(...nestedDiffs);
          }
          this.#emitContainerUpdate(container);
          return;
        }

        const detailsCalls = arr(details.calls);
        let container = this.#nestedContainers.get(callId) ?? null;
        if (detailsCalls.length > 0 && !container) {
          container = this.#ensureNestedContainer(callId, subagentId ?? tool?.subagentId ?? null);
        }
        if (container) {
          this.#mergeDetailsCalls(container, detailsCalls, true);
          this.#nestedContainers.delete(callId);
        }
        const directDiffs = tool && !failed ? piDiffs(tool.name, tool.args, this.#options.cwd, details) : null;
        const mergedDiffs =
          container && container.diffs.length > 0 ? [...container.diffs, ...(directDiffs ?? [])] : directDiffs;
        this.#core.emit({
          type: "tool.done",
          callId,
          status: failed ? "failed" : "completed",
          output,
          exitCode,
          diffs: mergedDiffs,
          ...(container && container.locations.length > 0 ? { locations: [...container.locations] } : {}),
          ...(container && container.calls.length > 0 ? { nestedCalls: container.calls.map((c) => ({ ...c })) } : {}),
          ...(subagentId ? { subagentId } : {}),
        });
        return;
      }
      case "auto_retry_start": {
        const rawErr = str(frame.errorMessage) || "Retrying request";
        const parsed = buildAgentError(rawErr, { fallback: "internal" });
        const attempt = num(frame.attempt);
        const maxAttempts = num(frame.maxAttempts);
        const delayMs = num(frame.delayMs);
        this.#core.emit({
          type: "status.notice",
          level: "retry",
          message: parsed.message,
          code: parsed.code,
          ...(attempt !== null && attempt > 0 ? { attempt: Math.trunc(attempt) } : {}),
          ...(maxAttempts !== null && maxAttempts > 0 ? { maxAttempts: Math.trunc(maxAttempts) } : {}),
          ...(delayMs !== null && delayMs >= 0 ? { retryDelayMs: Math.trunc(delayMs) } : {}),
        });
        return;
      }
      case "auto_retry_end": {
        if (frame.success === false) {
          const finalErr = str(frame.finalError).trim();
          if (finalErr) this.#lastRetryError = finalErr;
        }
        return;
      }
      case "extension_error": {
        const errMsg = str(frame.error).trim();
        if (errMsg) {
          const ext = str(frame.extensionPath).split(/[\\/]/).pop() || "Pi extension";
          const evName = str(frame.event).trim();
          this.#core.emit({
            type: "status.notice",
            level: "warning",
            title: evName ? `${ext} (${evName})` : ext,
            message: errMsg,
          });
        }
        return;
      }
      case "compaction_start": {
        const reason = str(frame.reason);
        const message =
          reason === "overflow"
            ? "Context window reached limit; compacting conversation…"
            : reason === "threshold"
              ? "Compacting conversation context automatically…"
              : "Compacting conversation context…";
        this.#core.emit({
          type: "status.notice",
          level: "info",
          title: "Compacting context",
          message,
        });
        return;
      }
      case "compaction_end": {
        const errMsg = str(frame.errorMessage).trim();
        if (errMsg) {
          this.#core.emit({
            type: "status.notice",
            level: "warning",
            title: "Pi compaction",
            message: errMsg,
            code: frame.reason === "overflow" ? "context_overflow" : null,
          });
          return;
        }
        if (!this.#compacting && frame.aborted !== true) {
          const resultObj = obj(frame.result);
          const summary = str(resultObj.summary) || str(frame.summary) || null;
          const tokensBefore = num(resultObj.tokensBefore) ?? num(frame.tokensBefore) ?? this.#lastInputTokens;
          const rawAfter = num(
            resultObj.estimatedTokensAfter ?? resultObj.tokensAfter ?? frame.estimatedTokensAfter ?? frame.tokensAfter,
          );
          const tokensAfter = rawAfter !== null && rawAfter >= 0 ? Math.trunc(rawAfter) : null;
          if (tokensAfter !== null) {
            this.#emitContextUsage(tokensAfter);
          }
          if (summary || tokensBefore !== null || tokensAfter !== null) {
            this.#core.emit({
              type: "context.compacted",
              summary,
              tokensBefore,
              tokensAfter,
            });
          }
        }
        return;
      }
      case "summarization_retry_scheduled": {
        const rawErr = str(frame.errorMessage) || "Retrying context summarization";
        const parsed = buildAgentError(rawErr, { fallback: "internal" });
        const attempt = num(frame.attempt);
        const maxAttempts = num(frame.maxAttempts);
        const delayMs = num(frame.delayMs);
        this.#core.emit({
          type: "status.notice",
          level: "retry",
          title: "Summarization retry",
          message: parsed.message,
          code: parsed.code,
          ...(attempt !== null && attempt > 0 ? { attempt: Math.trunc(attempt) } : {}),
          ...(maxAttempts !== null && maxAttempts > 0 ? { maxAttempts: Math.trunc(maxAttempts) } : {}),
          ...(delayMs !== null && delayMs >= 0 ? { retryDelayMs: Math.trunc(delayMs) } : {}),
        });
        return;
      }
      case "summarization_retry_attempt_start": {
        const source = str(frame.source);
        this.#core.emit({
          type: "status.notice",
          level: "info",
          title: "Summarization retry",
          message: source === "branchSummary" ? "Retrying branch summarization…" : "Retrying context compaction…",
        });
        return;
      }
      case "summarization_retry_finished":
        return;
      case "entry_appended": {
        if (!parentToolCallId && this.#core.turnActive) {
          const entry = obj(frame.entry);
          const entryId = str(entry.id);
          if (entryId && entry.type === "message" && str(obj(entry.message).role) === "user") {
            if (!this.#turnOpeningEntryId) this.#turnOpeningEntryId = entryId;
            this.#lastSeenForkTailId = entryId;
          }
        }
        return;
      }
      case "session_info_changed": {
        const nextName = sanitizeNativeTitle(str(frame.name));
        if (nextName && nextName !== this.#lastSessionName) {
          this.#lastSessionName = nextName;
          this.#core.emit({ type: "session.title", title: nextName, source: "native" });
        }
        return;
      }
      case "agent_settled":
        if (!parentToolCallId) void this.#settled(frame.aborted === true);
        return;
      default:
        return;
    }
  }

  #onMessageUpdate(event: JsonObject, subagentId: string | null) {
    const index = num(event.contentIndex) ?? 0;
    const scope = subagentId ?? "root";
    const msgCount = this.#messages.get(scope) ?? 0;
    const key = subagentId ? `${subagentId}:${this.#turn}:${msgCount}:${index}` : `${this.#turn}:${msgCount}:${index}`;
    const subProp = subagentId ? { subagentId } : {};
    switch (event.type) {
      case "text_delta":
        this.#core.emit({ type: "text.delta", key, delta: str(event.delta), ...subProp });
        return;
      case "text_end":
        this.#core.emit({ type: "text.done", key, text: str(event.content), ...subProp });
        return;
      case "thinking_delta":
        this.#core.emit({ type: "reasoning.delta", key, delta: str(event.delta), ...subProp });
        return;
      case "thinking_end":
        this.#core.emit({ type: "reasoning.done", key, text: str(event.content), ...subProp });
        return;
      default:
        return;
    }
  }

  async #settled(aborted: boolean): Promise<void> {
    const turn = this.#turn;
    if (!this.#core.turnActive || this.#settlingTurn === turn) return;
    this.#settlingTurn = turn;
    const cancelling = this.#cancelling;
    this.#cancelling = false;
    const last = this.#lastAssistant;
    const stop = str(last?.stopReason);
    if (this.#pendingSession) await this.#confirmSessionFile();
    if (aborted || cancelling || stop === "aborted") {
      await this.#refreshGoal();
      for (const id of [...this.#activeSubagents]) {
        this.#core.emit({ type: "subagent.done", subagentId: id, status: "interrupted", summary: null });
      }
      this.#activeSubagents.clear();
      this.#subagentModels.clear();
      this.#nestedContainers.clear();
      this.#core.endTurn("interrupted");
      return;
    }
    const lastRetryError = this.#lastRetryError;
    this.#lastRetryError = null;
    const isError = stop === "error" || (stop === "" && Boolean(lastRetryError));
    const subagentStatus: "completed" | "failed" = isError ? "failed" : "completed";
    for (const id of [...this.#activeSubagents]) {
      this.#core.emit({ type: "subagent.done", subagentId: id, status: subagentStatus, summary: null });
    }
    this.#activeSubagents.clear();
    this.#subagentModels.clear();
    this.#nestedContainers.clear();
    if (isError) {
      await this.#refreshGoal();
      const rawMessage = str(last?.errorMessage) || lastRetryError || "Pi turn failed";
      const detail =
        str(last?.errorMessage) && lastRetryError && lastRetryError !== str(last?.errorMessage) ? lastRetryError : null;
      this.#core.failTurn(
        buildAgentError(rawMessage, {
          fallback: "internal",
          defaultMessage: "Pi turn failed",
          detail,
        }),
      );
      return;
    }
    await Promise.all([this.#captureForkAnchor(turn), this.#refreshSessionName()]);
    if (turn === this.#turn && this.#core.turnActive) {
      this.#core.endTurn("completed");
    }
  }

  #configureGoal(commands: unknown): void {
    const native = arr(commands).filter((raw) => obj(raw).source === "extension" && obj(raw).name === "goal");
    if (native.length === 1 && isPiGoalCommand(native[0])) {
      this.#goalBranch ??= new PiGoalBranch();
    } else {
      this.#goalBranch = null;
      this.#lastGoal = undefined;
      this.#lastGoalObj = undefined;
    }
  }

  async #refreshGoal(knownState?: JsonObject): Promise<void> {
    if (!this.#core.ref || !this.#goalBranch || this.#core.closing || this.#proc.hasExited) return;
    if (this.#goalRead) {
      this.#goalDirty = true;
      return this.#goalRead;
    }
    this.#goalRead = this.#readGoal(knownState);
    try {
      await this.#goalRead;
    } finally {
      this.#goalRead = null;
    }
  }

  async #readGoal(knownState?: JsonObject): Promise<void> {
    const nativeId = this.#core.ref?.nativeId;
    const branch = this.#goalBranch;
    if (!nativeId || !branch) return;
    do {
      this.#goalDirty = false;
      try {
        const [state, snapshot] = await Promise.all([
          knownState ?? this.#channel.command({ type: "get_state" }, 3000),
          this.#channel.command({ type: "get_entries", since: branch.cursor }, 3000),
        ]);
        if (this.#core.closing || this.#goalBranch !== branch || state.sessionId !== nativeId) return;
        const goal = branch.apply(snapshot, nativeId);
        if (goal !== undefined && !this.#goalDirty && this.#lastGoal !== JSON.stringify(goal)) {
          this.#lastGoal = JSON.stringify(goal);
          this.#lastGoalObj = goal;
          this.#core.emit({ type: "goal.updated", nativeId, goal });
        }
      } catch {
        // Older Pi builds do not implement get_entries. Never infer a clear from a failed read.
        return;
      }
      knownState = undefined;
    } while (this.#goalDirty && !this.#core.closing);
  }

  async #refreshSessionName(): Promise<void> {
    if (this.#proc.hasExited || this.#core.closing) return;
    try {
      const state = await this.#channel.command({ type: "get_state" }, 3_000);
      if (this.#core.closing) return;
      if (this.#pendingSession) {
        if (state.sessionId !== this.#pendingSession.id || state.sessionFile !== this.#pendingSession.file) return;
        await this.#confirmSessionFile();
      }
      if (state.isStreaming === true || (num(state.pendingMessageCount) ?? 0) > 0) this.#runStarted = true;
      await this.#refreshGoal(state);
      const nextName = sanitizeNativeTitle(str(state.sessionName));
      if (nextName && nextName !== this.#lastSessionName) {
        this.#lastSessionName = nextName;
        this.#core.emit({ type: "session.title", title: nextName, source: "native" });
      }
    } catch {
      // Non-fatal: failure querying session name must never affect the session.
    }
  }

  async #captureForkAnchor(turn: number): Promise<void> {
    if (this.#proc.hasExited || this.#core.closing || turn !== this.#turn || !this.#core.turnActive) return;
    if (this.#turnOpeningEntryId && !this.#turnForkCaptured) {
      const entryId = this.#turnOpeningEntryId;
      this.#turnForkCaptured = true;
      if (entryId !== this.#lastForkEntryId) {
        this.#lastForkEntryId = entryId;
        this.#core.emit({ type: "turn.nativeAnchor", nativeEntryId: entryId });
      }
      return;
    }
    try {
      const res = await this.#channel.command({ type: "get_fork_messages" }, 3_000);
      if (turn !== this.#turn || !this.#core.turnActive || this.#core.closing) return;
      const messages = arr(res.messages).map(obj);
      const latestEntryId = messages.length > 0 ? str(messages.at(-1)?.entryId) : "";
      if (this.#turnForkCaptured) {
        // Turn-opening anchor was already emitted (e.g. before a mid-turn steer); advance the tail marker only.
        if (latestEntryId) this.#lastSeenForkTailId = latestEntryId;
        return;
      }
      let openingEntryId = "";
      if (this.#lastSeenForkTailId) {
        const prevIdx = messages.findIndex((m) => str(m.entryId) === this.#lastSeenForkTailId);
        if (prevIdx >= 0) {
          openingEntryId = prevIdx + 1 < messages.length ? str(messages[prevIdx + 1]?.entryId) : "";
        } else {
          openingEntryId = latestEntryId;
        }
      } else {
        openingEntryId = latestEntryId;
      }
      if (latestEntryId) this.#lastSeenForkTailId = latestEntryId;
      if (openingEntryId && openingEntryId !== this.#lastForkEntryId) {
        this.#turnForkCaptured = true;
        this.#lastForkEntryId = openingEntryId;
        this.#core.emit({ type: "turn.nativeAnchor", nativeEntryId: openingEntryId });
      }
    } catch {
      // Non-fatal: failure or timeout querying fork messages must never fail turn completion.
    }
  }

  #cancelUiRequest(uiId: string): Promise<void> {
    return this.#proc.write({ type: "extension_ui_response", id: uiId, cancelled: true });
  }

  #onUiRequest(frame: JsonObject, subagentId: string | null = null) {
    const method = str(frame.method);
    if (method === "setStatus" && !subagentId && frame.statusKey === "goal") {
      void this.#refreshGoal();
      return;
    }
    if (method === "notify") {
      const notifyType = str(frame.notifyType);
      const notifyMsg = str(frame.message).trim();
      const notifyTitle = str(frame.title).trim();
      if (notifyMsg && (notifyType === "error" || notifyType === "warning" || this.#core.turnActive)) {
        this.#core.emit({
          type: "status.notice",
          level: notifyType === "error" || notifyType === "warning" ? "warning" : "info",
          ...(notifyTitle ? { title: notifyTitle } : {}),
          message: notifyMsg,
        });
      }
      return;
    }
    if (method !== "confirm" && method !== "select" && method !== "input" && method !== "editor") return;
    const uiId = str(frame.id);
    if (this.#core.closing) return;
    if (this.#core.turnActive && this.#cancelling) {
      void this.#cancelUiRequest(uiId).catch(() => {});
      return;
    }
    const requestId = `pi-ui.${uiId}`;
    if (!uiId || this.#core.pending.has(requestId)) return;
    const timeout = num(frame.timeout);
    // When a dialog's local timeout elapses, withdraw it and reply cancelled so Pi never hangs waiting.
    const timer =
      timeout && timeout > 0
        ? setTimeout(() => {
            if (!this.#core.pending.has(requestId)) return;
            this.#core.withdraw(requestId);
            if (!this.#proc.hasExited && !this.#core.closing) {
              void this.#cancelUiRequest(uiId).catch(() => {});
            }
          }, timeout)
        : null;
    timer?.unref?.();
    const options = method === "select" ? arr(frame.options).map(str) : null;
    this.#core.pending.set(requestId, { uiId, method, timer, options });
    const subProp = subagentId ? { subagentId } : {};
    if (method === "confirm") {
      const toolCallId = str(frame.toolCallId) || null;
      const tracked = toolCallId ? this.#tools.get(toolCallId) : undefined;
      const toolName = str(frame.toolName) || str(frame.tool) || tracked?.name || "";
      const frameArgs = obj(frame.args);
      const frameInput = obj(frame.input);
      const args =
        Object.keys(frameArgs).length > 0
          ? frameArgs
          : Object.keys(frameInput).length > 0
            ? frameInput
            : (tracked?.args ?? {});
      const title = str(frame.title) || (toolName ? `Allow ${toolName}` : "Confirm action");
      const detail = str(frame.message) || null;
      const toolKind = toolName ? normalizeApprovalToolKind(piToolKind(toolName), toolName) : null;
      const command = extractApprovalCommand(args) ?? extractApprovalCommand(frame);
      const cwd = extractApprovalCwd(args) ?? extractApprovalCwd(frame) ?? this.#options.cwd ?? null;
      const paths = extractApprovalPaths(args, frame);
      const rawPayload =
        Object.keys(args).length > 0
          ? { ...(toolName ? { toolName } : {}), args }
          : toolName
            ? { toolName }
            : undefined;
      const riskView = buildApprovalRiskView({
        title,
        detail,
        toolKind,
        command,
        cwd,
        paths,
        rawPayload,
      });
      this.#core.emit({
        type: "permission.requested",
        requestId,
        toolCallId,
        title,
        detail,
        options: [
          { id: "confirm", label: "Allow once", kind: "allow_once" },
          { id: "reject", label: "Deny", kind: "reject_once" },
        ],
        riskView,
        ...subProp,
      });
      return;
    }
    const prompt =
      str(frame.title) ||
      (method === "select" ? "Select an option" : method === "editor" ? "Edit text" : "Enter input");
    const message = str(frame.message).trim();
    const placeholder = method === "input" ? str(frame.placeholder).trim() : "";
    const prefill = method === "editor" ? str(frame.prefill).trim() : "";
    const descParts: string[] = [];
    if (message && message !== prompt) descParts.push(message);
    if (placeholder && placeholder !== prompt && placeholder !== message) {
      descParts.push(placeholder);
    }
    if (prefill && prefill !== prompt && prefill !== message) {
      descParts.push(
        prefill.includes("\n") || prefill.length > 120 ? `Initial text:\n${prefill}` : `Default: ${prefill}`,
      );
    }
    const description = descParts.length > 0 ? descParts.join("\n\n") : undefined;
    this.#core.emit({
      type: "question.requested",
      requestId,
      skipPolicy: "request",
      questions: [
        {
          id: "value",
          header: null,
          prompt,
          ...(description ? { description } : {}),
          options: (options ?? []).map((label) => ({ label, description: null })),
          multiSelect: false,
          allowOther: method !== "select",
        },
      ],
      ...subProp,
    });
  }
}

export function createPiAdapter(base: AdapterOptions): AgentAdapter {
  const options = captureInstallationDirs(base);
  const CATALOG_CACHE_TTL_MS = 5 * 60_000;
  const catalogCache = new Map<string, { models: JsonObject[]; expiresAt: number }>();
  const cacheKeyFor = (binary: string, env: NodeJS.ProcessEnv): string =>
    `${binary}\0${env.PI_CODING_AGENT_DIR ?? ""}\0${env.HOME ?? ""}`;
  const getCachedCatalog = (binary: string, env: NodeJS.ProcessEnv): JsonObject[] | null => {
    const hit = catalogCache.get(cacheKeyFor(binary, env));
    if (!hit) return null;
    if (hit.expiresAt <= Date.now()) {
      catalogCache.delete(cacheKeyFor(binary, env));
      return null;
    }
    return hit.models;
  };
  const setCachedCatalog = (binary: string, env: NodeJS.ProcessEnv, models: JsonObject[]): void => {
    if (models.length === 0) return;
    catalogCache.set(cacheKeyFor(binary, env), { models, expiresAt: Date.now() + CATALOG_CACHE_TTL_MS });
  };

  const open = async (opts: StartOptions, resumeId: string | null, fork?: { entryId?: string; forkOnly?: boolean }) => {
    if (!piCapabilities.permissionModes.includes(opts.permissionMode)) {
      throw new AgentError("unsupported", `Pi cannot express permission mode ${opts.permissionMode}`);
    }
    const launch = await resolveAgentLaunch(ID, "pi", options, opts.binaryOverride);
    if (!launch) throw new AgentError("unsupported", "Pi (pi) was not found");
    let env = sessionEnv(launch.env, opts.env);
    const stagedLibrary =
      !fork?.forkOnly && opts.library
        ? opts.permissionMode === "read-only"
          ? { ...opts.library, servers: [] }
          : opts.library
        : null;
    const libraryArgs = stagedLibrary ? await stagePiLibrary(stagedLibrary, env) : [];
    if (!fork?.forkOnly && opts.library?.skills.length) {
      env = { ...env, RAMULUS_SKILLS_DIR: join(opts.library.directory, "skills") };
    }
    const fastTier = fork?.forkOnly ? null : await stagePiFastTier(env, opts.fast === true);
    const session = new PiSession(
      launch.binary,
      opts,
      env,
      resumeId,
      libraryArgs,
      Boolean(fork?.forkOnly),
      {
        get: () => getCachedCatalog(launch.binary, env),
        set: (models) => setCachedCatalog(launch.binary, env, models),
      },
      fastTier,
    );
    try {
      await session.open(resumeId, fork);
      return session;
    } catch (error) {
      await session.close().catch(() => {});
      throw error;
    }
  };
  return {
    id: ID,
    name: NAME,
    protocol: "RPC",
    capabilities: () => piCapabilities,
    probe: (
      signal?: AbortSignal,
      envOverride?: NodeJS.ProcessEnv,
      probeOptions?: { extraArgs?: string[]; binaryOverride?: string | null },
    ): Promise<Readiness> => {
      return probeCli({
        ...options,
        env: envOverride ? { ...options.env, ...envOverride } : options.env,
        executor: ID,
        name: NAME,
        command: "pi",
        loginCommand: "pi auth login <provider>",
        loginTimeoutMs: 35_000,
        ...(signal ? { signal } : {}),
        ...(probeOptions?.binaryOverride !== undefined ? { explicitBinary: probeOptions.binaryOverride } : {}),
        login: async (binary, env, sig): Promise<ProbeLoginReport> => {
          const deadline = AbortSignal.timeout(32_000);
          const catalog = await readCatalog(binary, env, sig, probeOptions?.extraArgs);
          if (catalog.models.length > 0) setCachedCatalog(binary, env, catalog.models);
          return probePiLogin(binary, env, catalog, sig ? AbortSignal.any([sig, deadline]) : deadline);
        },
      });
    },
    auth: {
      async logout({ provider, env }) {
        const launch = await resolveAgentLaunch(ID, "pi", { ...options, env });
        if (!launch) throw new AgentError("unsupported", "Pi (pi) was not found");
        const merged = { ...launch.env, ...env };
        let targetProvider = provider?.trim() || null;
        if (!targetProvider) {
          const catalog = await readCatalog(launch.binary, merged).catch(() => null);
          if (catalog) {
            const report = await probePiLogin(launch.binary, merged, catalog);
            targetProvider = report.auth?.accounts[0]?.provider ?? null;
          }
        }
        if (!targetProvider) {
          throw new AgentError("protocol_error", "Please select which Pi provider to sign out");
        }
        const res = await runCommand(launch.binary, ["auth", "logout", targetProvider], {
          env: merged,
          timeoutMs: 10_000,
        });
        if (!res.ok) throw new AgentError("internal", res.stderr.trim() || "Pi sign-out failed");
      },
      async probeProfile(env, _extraArgs, signal) {
        const launch = await resolveAgentLaunch(ID, "pi", { ...options, env });
        if (!launch) return { state: "unknown", account: null };
        const merged = { ...launch.env, ...env };
        const catalog = await readCatalog(launch.binary, merged, signal);
        const report = await probePiLogin(launch.binary, merged, catalog, signal);
        return {
          state: report.auth?.state ?? "unknown",
          account: report.auth?.accounts[0] ?? null,
        };
      },
    },
    start: (opts) => open(opts, null),
    resume: (ref, opts) => open(opts, ref.nativeId),
    fork: (ref, opts) => {
      const entryId = opts.fromNativeEntryId ?? opts.fromEntryId;
      return open(opts, ref.nativeId, {
        ...(entryId ? { entryId } : {}),
        ...(opts.forkOnly ? { forkOnly: true } : {}),
      });
    },
    async listCommands(cwd, opts): Promise<SlashCommand[]> {
      const launch = await resolveAgentLaunch(ID, "pi", options, opts?.binaryOverride);
      if (!launch) return [];
      const env: NodeJS.ProcessEnv = opts?.env ? { ...launch.env, ...opts.env } : launch.env;
      // Strip MCP servers during command discovery so missing MCP env vars never crash staging,
      // and pass `--no-mcp` so Pi skips MCP server startup.
      const libraryArgs = opts?.library ? await stagePiLibrary({ ...opts.library, servers: [] }, env) : [];
      const extraArgs = opts?.extraArgs ?? [];
      const proc = new AgentProcess(
        launch.binary,
        [
          "--mode",
          "rpc",
          "--no-session",
          ...(extraArgs.includes("--no-mcp") ? [] : ["--no-mcp"]),
          ...libraryArgs,
          ...extraArgs,
        ],
        { cwd, env },
      );
      const channel = new PiChannel(proc);
      proc.onFrame((frame) => void channel.settle(frame));
      const onAbort = () => void proc.terminate(500).catch(() => {});
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        if (opts?.signal?.aborted) return [];
        const res = await channel.command({ type: "get_commands" }, 10_000);
        return parsePiCommands(res.commands).commands;
      } finally {
        opts?.signal?.removeEventListener("abort", onAbort);
        await proc.terminate(1_000);
      }
    },
    async listNativeSessions(cwd, opts): Promise<NativeSessionSummary[]> {
      if (opts?.signal?.aborted) return [];
      const env = opts?.env ? { ...options.env, ...opts.env } : options.env;
      const limit = opts?.limit ?? 30;
      const scope = opts?.scope ?? "workspace";
      const targetCwd = scope === "workspace" ? await normalizeCwdKey(cwd) : null;

      // Disk-first zero-process discovery from $PI_CODING_AGENT_DIR/sessions.
      const discovered = await discoverDiskNativeSessions(
        [{ executor: ID, rootDir: resolvePiSessionsRoot(env), profileName: null }],
        {
          limitPerExecutor: scope === "all" ? limit : Math.max(limit * 4, 120),
          ...(opts?.signal ? { signal: opts.signal } : {}),
        },
      ).catch(() => []);
      const matched: NativeSessionSummary[] = [];
      const normalizedCwdCache = new Map<string, Promise<string>>();
      const resolveCwdKey = (dir: string) => {
        let p = normalizedCwdCache.get(dir);
        if (!p) {
          p = normalizeCwdKey(dir);
          normalizedCwdCache.set(dir, p);
        }
        return p;
      };
      for (const session of discovered) {
        if (targetCwd) {
          if (!session.cwd) continue;
          if ((await resolveCwdKey(session.cwd)) !== targetCwd) continue;
        }
        matched.push({
          executor: session.executor,
          nativeId: session.nativeId,
          title: session.title,
          cwd: session.cwd,
          updatedAt: session.updatedAt,
          turnCount: session.turnCount,
          preview: session.preview,
        });
        if (matched.length >= limit) break;
      }
      if (matched.length > 0) return matched;

      // Preserve RPC fallback when an explicit binary override (e.g. test fixture) is configured without disk files.
      if (!env[binaryOverrideVar(ID)] || opts?.signal?.aborted) return [];
      const launch = await resolveAgentLaunch(ID, "pi", { ...options, env });
      if (!launch) return [];
      const proc = new AgentProcess(launch.binary, ["--mode", "rpc", "--no-session", "--no-mcp"], {
        cwd,
        env: { ...launch.env, ...env },
      });
      const channel = new PiChannel(proc);
      proc.onFrame((f) => void channel.settle(f));
      try {
        const res = await channel.command({ type: "list_sessions" }, 10_000);
        return arr(res.sessions)
          .slice(0, limit)
          .map((raw) => {
            const s = obj(raw);
            return {
              executor: ID,
              nativeId: str(s.id) || str(s.sessionId),
              title: str(s.name) || str(s.title) || `Pi ${str(s.id).slice(0, 8)}`,
              cwd: str(s.cwd) || cwd,
              updatedAt: num(s.updatedAt),
              turnCount: num(s.messageCount),
              preview: str(s.preview) || null,
            };
          })
          .filter((s) => Boolean(s.nativeId));
      } catch {
        return [];
      } finally {
        await proc.terminate(1_000);
      }
    },
    async readNativeHistory(ref, cwd, envOverride): Promise<NativeHistoryTurn[]> {
      const env = envOverride ? { ...options.env, ...envOverride } : options.env;
      const disk = await readDiskNativeHistoryPage({
        executor: ID,
        nativeId: ref.nativeId,
        cwd,
        limit: 500,
        env,
      });
      if (disk.sourceBytes !== null) return disk.turns;
      return readPiHistoryViaRpc(ref.nativeId, cwd, options, env);
    },
    async readNativeHistoryPage(ref, cwd, opts) {
      const env = opts?.env ? { ...options.env, ...opts.env } : options.env;
      const disk = await readDiskNativeHistoryPage({
        executor: ID,
        nativeId: ref.nativeId,
        filePath: opts?.filePath ?? null,
        cwd,
        ...(opts?.beforeTurn !== undefined ? { beforeTurn: opts.beforeTurn } : {}),
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        env,
      });
      if (disk.sourceBytes !== null) return disk;
      const rpcTurns = await readPiHistoryViaRpc(ref.nativeId, cwd, options, env);
      return paginateNativeHistoryTurns(rpcTurns, {
        ...(opts?.beforeTurn !== undefined ? { beforeTurn: opts.beforeTurn } : {}),
        ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        truncatedLargeFile: false,
        sourceBytes: null,
      });
    },
  };
}

async function readPiHistoryViaRpc(
  nativeId: string,
  cwd: string,
  options: AdapterOptions,
  env: NodeJS.ProcessEnv,
): Promise<NativeHistoryTurn[]> {
  const launch = await resolveAgentLaunch(ID, "pi", { ...options, env });
  if (!launch) return [];
  const proc = new AgentProcess(launch.binary, ["--mode", "rpc", "--session", nativeId, "--no-mcp"], {
    cwd,
    env: { ...launch.env, ...env },
  });
  const channel = new PiChannel(proc);
  proc.onFrame((f) => void channel.settle(f));
  try {
    const res = await channel.command({ type: "get_messages" }, 12_000);
    const turns: NativeHistoryTurn[] = [];
    let current: NativeHistoryTurn | null = null;
    for (const raw of arr(res.messages)) {
      const msg = obj(raw);
      const role = str(msg.role);
      const text = contentText(msg.content);
      if (role === "user") {
        if (current) turns.push(current);
        current = {
          turnIndex: turns.length + 1,
          userText: text,
          assistantText: "",
          status: "completed",
          timestamp: num(msg.timestamp),
        };
      } else if (role === "assistant" && current) {
        current.assistantText = current.assistantText ? `${current.assistantText}\n${text}` : text;
      }
    }
    if (current) turns.push(current);
    return turns;
  } catch {
    return [];
  } finally {
    await proc.terminate(1_000);
  }
}
