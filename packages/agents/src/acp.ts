// Generic ACP v1 adapter on @agentclientprotocol/sdk, configured per Agent (OpenCode, Gemini CLI, …).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { availableParallelism, homedir, loadavg } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import type * as acp from "@agentclientprotocol/sdk";
import { client, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import {
  type AccountSummary,
  type AgentAdapter,
  type AgentCapabilities,
  type AgentEvent,
  type AgentProtocolLoginHandle,
  type AgentSession,
  type AuthMethodDescriptor,
  canonicalizeEffort,
  compactFileDiff,
  type ExecutorAuthInfo,
  type ExecutorId,
  type FileDiff,
  type ModelEffortOptions,
  type ModelOption,
  type ModelSelection,
  type NativeGoal,
  type NativeGoalAction,
  type NativeHistoryTurn,
  type NativeRef,
  type NativeSessionSummary,
  type PermissionMode,
  type QuestionSpec,
  type RateLimitSummary,
  type Readiness,
  type RequestAnswer,
  type SkillDiscoveryEntry,
  type SlashCommand,
  type StartOptions,
  sanitizeNativeTitle,
  type ToolKind,
  type TurnInput,
} from "@ramulus/core";
import stripJsonComments from "strip-json-comments";
import {
  acpCatalogEnvironment,
  acpCatalogWithDetails,
  type BooleanConfigOption,
  extractThoughtLevelOptions,
  findFastConfig,
  findFastSiblingModelId,
  findThinkingSiblingModelId,
  findThoughtConfig,
  nativeEffortValue,
  type SelectConfigOption,
  selectChoices,
  selectConfig,
  thoughtOptionHasFastVariants,
} from "./internal/acp-catalog.ts";
import {
  AGY_API_KEY_MODE_ENV,
  discoverAgyDiskSessions,
  type IsolateAcpDiscovery,
  parseAgyDirArgs,
  readAgyDiskHistory,
  sanitizeAgyChildEnv,
  stageAgyApiKeyHome,
} from "./internal/acp-discovery.ts";
import {
  acpGoalCommandForAction,
  parseCodeBuddyGoalMeta,
  parseDevinGoalMeta,
  parseGrokGoalUpdate,
} from "./internal/acp-goal.ts";
import { AgySubagentTracker } from "./internal/agy-subagents.ts";
import {
  buildApprovalRiskView,
  defaultPermissionOptionLabel,
  extractAgySecurityWarning,
  extractApprovalCommand,
  extractApprovalCwd,
  extractApprovalPaths,
  normalizeApprovalToolKind,
} from "./internal/approval.ts";
import { composeTurnText, isImageAttachment, readImageBase64 } from "./internal/attachments.ts";
import { buildElicitationContent, type ElicitationFieldMeta, parseElicitationForm } from "./internal/elicitation.ts";
import { AgentError, buildAgentError, classifyFailure, errorMessage, transportLost } from "./internal/errors.ts";
import { arr, contentText, type JsonObject, num, obj, str } from "./internal/json.ts";
import {
  buildGenericAcpCompactionReminder,
  buildGenericAcpPromptContext,
  formatGenericAcpSkillsManifest,
  mergeOpenCodePermissionConfig,
  requiredVariable,
  stageGeminiLibrary,
  stageGenericAcpLibrary,
  stageOpenCodeLibrary,
  vaultEnvVarName,
} from "./internal/library.ts";
import { formatPromptText } from "./internal/mentions.ts";
import {
  isMeaningfulGatewaySecret,
  readCodebuddySharedAuthSessionSync,
  readGeminiDotEnvInfo,
} from "./internal/native-gateways.ts";
import { normalizeWorkspacePath } from "./internal/paths.ts";
import { type ProbeLoginReport, parseVersion, probeCli } from "./internal/probe.ts";
import {
  AgentProcess,
  binaryOverrideVar,
  resolveAgentLaunch,
  resolveSafeTempDir,
  runCommand,
  withDiscoveryPriority,
  withTimeout,
} from "./internal/process.ts";
import { SessionCore } from "./internal/session.ts";
import { type ParsedAcpCommands, parseAcpCommandsWithSkills } from "./internal/slash-commands.ts";
import { compactSubagentSummary, detectSubagentToolCall, isNonSpawnToolName } from "./internal/subagent-detect.ts";
import {
  discoverDiskNativeSessions,
  normalizeCwdKey,
  paginateNativeHistoryTurns,
  readDiskNativeHistoryPage,
  resolveGrokSessionsRoot,
} from "./native-history.ts";
import type { AdapterOptions } from "./types.ts";

interface AcpPermissionConfigOption {
  /** ACP configOption id (e.g. `"allow_all"` for Copilot, `"auto_approve"` for Cline). */
  id: string;
  /** Wire value kind: `"select"` sends `{ value: string }`; `"boolean"` sends `{ type: "boolean", value: boolean }`. */
  type: "select" | "boolean";
  /** Ramulus permission mode → native configOption value (or candidate select values in preference order). */
  values: Partial<Record<PermissionMode, string | readonly string[] | boolean>>;
}

export interface AcpPermissionLaunchSpec {
  /** Extra CLI arguments inserted BEFORE `config.args` (e.g. `my-agent --force acp`). */
  preArgs?: readonly string[];
  /** Extra CLI arguments appended AFTER `config.args` (e.g. `agy acp --dangerously-skip-permissions`, `omp acp --approval-mode=...`). */
  args?: readonly string[];
  /** Extra environment variables (or transform) applied when launching in this permission mode. */
  env?: Readonly<Record<string, string>> | ((env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv);
  /** Optional native ACP mode id(s) in preference order (e.g. `"yolo"` on `agy`) that can satisfy this mode live when advertised. */
  liveModeFallback?: string | readonly string[];
}

export interface AcpAgentConfig {
  id: ExecutorId;
  name: string;
  command: string;
  args: readonly string[];
  /** Default environment variables applied unless explicitly set (e.g. disabling background auto-updaters). */
  defaultEnv?: Readonly<Record<string, string>>;
  /** Explicit version override (skips `<binary> --version`, e.g. for `npx`/`uvx` wrappers). */
  staticVersion?: string | null;
  /** The native agentInfo.version identifies this CLI, including for a standalone install. */
  preferHandshakeVersion?: boolean;
  loginCommand: string | null;
  authTopology?: "single-account" | "multi-provider";
  authMethods?: readonly AuthMethodDescriptor[];
  /** Whether isolated multi-account profile directories are supported (default `true`). */
  supportsIsolatedProfiles?: boolean;
  logoutArgs?: readonly string[];
  /** Optional CLI-level account switcher (e.g. `opencode auth switch <provider> <credential>`). */
  switchAccount?: (
    binary: string,
    params: { accountId: string; provider?: string | null; workspaceAccountId?: string | null },
    env: NodeJS.ProcessEnv,
    extraArgs?: readonly string[],
  ) => Promise<void>;
  /** Optional CLI-level logout handler when flags depend on provider/accountId. */
  logout?: (
    binary: string,
    params: { provider?: string | null; accountId?: string | null },
    env: NodeJS.ProcessEnv,
    extraArgs?: readonly string[],
  ) => Promise<void>;
  /** Probe advertised configuration in a disposable native session. */
  modelCatalog?: boolean;
  catalogTimeoutMs?: number;
  loginTimeoutMs?: number;
  modelEffortOptions?: boolean;
  /** Enable `modelEffortOptions` dynamically on probe when ACP advertises `thought_level` and clean probe teardown. */
  dynamicModelEffortOptions?: boolean;
  /**
   * Sweep per-model effort options inline inside the same discovery session during `probe()` for
   * fast-switching ACP agents (e.g. Kimi, Goose, DeepSeek Harness). Bounded by `maxBudgetMs`.
   */
  inlineEffortSweep?: { maxBudgetMs: number; maxModels?: number };
  /**
   * Optional static/batch effort enricher run in parallel with ACP catalog discovery (e.g.
   * `devin models list --format json` deriving every family's efforts in one command).
   */
  enrichCatalogEfforts?: (
    binary: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
    extraArgs?: readonly string[],
  ) => Promise<Record<string, ModelEffortOptions> | null>;
  /** Overlap `probeLogin` CLI checks with ACP catalog discovery to avoid sequential cold-start stalls. */
  parallelLoginAndCatalog?: boolean;
  /**
   * True when the Agent exposes session-level `thought_level` over ACP without a `model` selector
   * (e.g. Hermes 0.23.x): Ramulus displays the active configured model and applies effort without calling `set_model`.
   */
  sessionOnlyModel?: boolean;
  /** Optional resolver for the active model label when `sessionOnlyModel` is true. */
  resolveSessionModel?: (env: NodeJS.ProcessEnv) => Promise<{ id: string; label: string } | null>;
  /** Redirect native session storage before catalog or command discovery can create a session. */
  isolateDiscovery?: IsolateAcpDiscovery;
  /** Ramulus permission mode → native ACP `session/set_mode` id(s) in preference order. */
  modes: Partial<Record<PermissionMode, string | readonly string[]>>;
  /** Live ACP `session/set_config_option` permission control (select or boolean). */
  permissionConfigOption?: AcpPermissionConfigOption;
  /** Launch-time CLI arguments / environment overrides per permission mode (relaunch/resume to switch). */
  launchModes?: Partial<Record<PermissionMode, AcpPermissionLaunchSpec>>;
  /**
   * Permission modes the Agent expresses without a mode/config switch or launch override
   * (its own configured rules apply).
   */
  nativeModes?: readonly PermissionMode[];
  /** Optional CLI-level login/account probe before ACP handshake. */
  probeLogin?: (
    binary: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
    extraArgs?: readonly string[],
  ) => Promise<ProbeLoginReport>;
  /** True when this ACP CLI natively exposes `/compact` via `session/prompt` (verified against the real CLI). */
  supportsCompactSlash?: boolean;
  /** True when this ACP CLI natively emits structured goal state updates over ACP (e.g. Grok Build, CodeBuddy, Devin). */
  supportsGoalState?: boolean;
  /** Optional live quota / rate-limit reader (e.g. `agy usage --json`). */
  readRateLimits?: (
    binary: string,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
    extraArgs?: readonly string[],
  ) => Promise<RateLimitSummary | null>;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export function buildDefaultAcpAuthMethods(
  id: ExecutorId,
  name: string,
  loginCommand: string | null,
  apiKeyProvider?: {
    provider: string;
    label: string;
    placeholder?: string;
    baseUrl?: boolean;
    providerOptions?: Array<{ value: string; label: string }>;
    recommendedForLocal?: boolean;
    recommendedForRemote?: boolean;
    ptyFields?: AuthMethodDescriptor["fields"];
  },
): AuthMethodDescriptor[] {
  const methods: AuthMethodDescriptor[] = [];
  const apiKeyFirst = apiKeyProvider?.recommendedForLocal === true;
  if (loginCommand) {
    methods.push({
      id: "auth_pty",
      channel: "auth_pty",
      label: `Terminal login (${loginCommand})`,
      description: `Run the official ${name} login flow in a managed terminal with automatic link and code detection.`,
      provider: apiKeyProvider?.provider ?? id,
      remoteCompatible: true,
      recommendedForLocal: !apiKeyFirst,
      recommendedForRemote: false,
      fields: apiKeyProvider?.ptyFields ?? [],
    });
  }
  if (apiKeyProvider) {
    methods.push({
      id: "api_key",
      channel: "api_key",
      label: apiKeyProvider.label,
      description: `Use an API key${apiKeyProvider.baseUrl ? " or custom gateway" : ""}, encrypted in the Host secret vault.`,
      provider: apiKeyProvider.provider,
      remoteCompatible: true,
      recommendedForLocal: apiKeyFirst || !loginCommand,
      recommendedForRemote: apiKeyProvider.recommendedForRemote ?? true,
      fields: [
        ...(apiKeyProvider.providerOptions?.length
          ? [
              {
                key: "provider",
                label: "Provider",
                kind: "select" as const,
                required: true,
                defaultValue: apiKeyProvider.provider,
                options: apiKeyProvider.providerOptions,
              },
            ]
          : []),
        {
          key: "apiKey",
          label: "API Key",
          kind: "secret",
          required: true,
          placeholder: apiKeyProvider.placeholder ?? "sk-...",
        },
        ...(apiKeyProvider.baseUrl
          ? [
              {
                key: "baseUrl",
                label: "Custom Base URL (optional)",
                kind: "url" as const,
                required: false,
                placeholder: "https://...",
              },
            ]
          : []),
      ],
    });
  }
  return methods;
}

const MULTI_PROVIDER_API_OPTIONS = [
  { value: "openai", label: "OpenAI / Compatible Gateway" },
  { value: "anthropic", label: "Anthropic" },
  { value: "google", label: "Google Gemini" },
  { value: "openrouter", label: "OpenRouter" },
  { value: "deepseek", label: "DeepSeek" },
];

export const opencodeConfig: AcpAgentConfig = {
  id: "opencode",
  name: "OpenCode",
  command: "opencode",
  args: ["acp"],
  loginCommand: "opencode auth login",
  supportsCompactSlash: true,
  authTopology: "multi-provider",
  logoutArgs: ["auth", "logout"],
  authMethods: buildDefaultAcpAuthMethods("opencode", "OpenCode", "opencode auth login", {
    provider: "openai",
    label: "Provider API Key / Gateway",
    baseUrl: true,
    providerOptions: MULTI_PROVIDER_API_OPTIONS,
    ptyFields: [
      {
        key: "provider",
        label: "Provider (optional, leave empty for interactive menu)",
        kind: "text",
        required: false,
        placeholder: "openai / anthropic / openrouter",
      },
    ],
  }),
  switchAccount: async (binary, { accountId, provider }, env, extraArgs) => {
    const args = provider ? ["auth", "switch", provider, accountId] : ["auth", "switch", accountId];
    if (extraArgs?.length) args.push(...extraArgs);
    const res = await runCommand(binary, args, { env, timeoutMs: 12_000 });
    if (!res.ok) {
      throw new AgentError("internal", res.stderr.trim() || res.stdout.trim() || "OpenCode account switch failed");
    }
  },
  logout: async (binary, { provider, accountId }, env, extraArgs) => {
    const args = ["auth", "logout"];
    if (provider) args.push(provider);
    if (provider && accountId) args.push(accountId);
    if (extraArgs?.length) args.push(...extraArgs);
    const res = await runCommand(binary, args, { env, timeoutMs: 12_000 });
    if (!res.ok) {
      throw new AgentError("internal", res.stderr.trim() || res.stdout.trim() || "OpenCode sign-out failed");
    }
  },
  modelCatalog: true,
  catalogTimeoutMs: 12_000,
  loginTimeoutMs: 18_000,
  modelEffortOptions: true,
  modes: {},
  nativeModes: ["auto"],
  launchModes: {
    ask: { env: (env) => mergeOpenCodePermissionConfig(env, "ask") },
    full: { env: (env) => mergeOpenCodePermissionConfig(env, "allow") },
  },
  probeLogin: async (binary, env, signal) => {
    const now = Date.now();
    const collectEnvAccounts = (seen: Set<string>, existingCount: number): AccountSummary[] => {
      const envEntries: Array<[string | undefined, string, string]> = [
        [env.OPENAI_API_KEY, "openai", "OpenAI API Key"],
        [env.ANTHROPIC_API_KEY, "anthropic", "Anthropic API Key"],
        [env.OPENROUTER_API_KEY, "openrouter", "OpenRouter API Key"],
        [
          env.GEMINI_API_KEY || env.GOOGLE_API_KEY || env.GOOGLE_GENERATIVE_AI_API_KEY,
          "google",
          "Google Gemini API Key",
        ],
        [env.DEEPSEEK_API_KEY, "deepseek", "DeepSeek API Key"],
        [env.XAI_API_KEY, "xai", "xAI API Key"],
        [env.GROQ_API_KEY, "groq", "Groq API Key"],
        [env.MISTRAL_API_KEY, "mistral", "Mistral API Key"],
        [env.AZURE_OPENAI_API_KEY, "azure", "Azure OpenAI API Key"],
        [env.AWS_PROFILE || env.AWS_ACCESS_KEY_ID, "amazon-bedrock", "Amazon Bedrock"],
      ];
      const added: AccountSummary[] = [];
      for (const [val, provider, displayName] of envEntries) {
        if (!val?.trim() || seen.has(provider)) continue;
        seen.add(provider);
        added.push({
          id: `opencode:env:${provider}`,
          provider,
          source: "host_env",
          authKind: "api_key",
          status: "active",
          email: null,
          displayName,
          orgOrWorkspace: null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: existingCount + added.length === 0,
        });
      }
      return added;
    };
    // Fast zero-process path (<1ms): read OpenCode's native auth.json & opencode.json directly unless
    // explicitly running against a fake/custom override binary. Avoids `opencode auth list --format json`
    // which can stall for 8–12s on real installations.
    if (!env.RAMULUS_AGENT_OPENCODE_BIN) {
      const home = env.HOME || env.USERPROFILE || homedir();
      const dataHome = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
      const configHome = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
      const configDir = env.OPENCODE_CONFIG_DIR?.trim() || join(configHome, "opencode");
      const explicitConfigPath = env.OPENCODE_CONFIG?.trim() || null;
      const cfgCandidates = explicitConfigPath
        ? [explicitConfigPath]
        : [join(configDir, "opencode.jsonc"), join(configDir, "opencode.json")];
      const [authRaw, ...cfgCandidateRaws] = await Promise.all([
        readFile(join(dataHome, "opencode", "auth.json"), "utf8").catch(() => null),
        ...cfgCandidates.map((p) => readFile(p, "utf8").catch(() => null)),
      ]);
      const cfgRaw =
        env.OPENCODE_CONFIG_CONTENT?.trim() || cfgCandidateRaws.find((content) => Boolean(content?.trim())) || null;
      const diskAccounts: AccountSummary[] = [];
      const seenProviders = new Set<string>();
      if (authRaw) {
        try {
          const parsed = JSON.parse(authRaw) as Record<string, unknown>;
          for (const [provider, rawVal] of Object.entries(parsed)) {
            if (!provider || !rawVal || typeof rawVal !== "object") continue;
            const entry = rawVal as Record<string, unknown>;
            const type = str(entry.type).toLowerCase();
            if (!entry.key && !entry.access && !entry.refresh && !entry.token) continue;
            seenProviders.add(provider);
            diskAccounts.push({
              id: `opencode:${provider}`,
              provider,
              source: "native_store",
              authKind: type.includes("oauth") ? "subscription_oauth" : "api_key",
              status: "active",
              email: str(entry.email) || null,
              displayName: str(entry.email) || provider,
              orgOrWorkspace: null,
              plan: null,
              endpoint: null,
              expiresAt: typeof entry.expires === "number" ? entry.expires : null,
              rateLimits: null,
              isActive: diskAccounts.length === 0,
            });
          }
        } catch {
          // ignore malformed auth.json and fall back below
        }
      }
      if (cfgRaw) {
        try {
          const parsed = JSON.parse(stripJsonComments(cfgRaw, { trailingCommas: true })) as Record<string, unknown>;
          const defaultModel = str(parsed.model);
          const defaultProvider = defaultModel.includes("/") ? defaultModel.split("/")[0]?.trim().toLowerCase() : null;
          const providers = obj(parsed.provider ?? parsed.providers);
          const cfgAccounts: AccountSummary[] = [];
          for (const [provider, rawCfg] of Object.entries(providers)) {
            if (!provider || seenProviders.has(provider)) continue;
            const cfg = obj(rawCfg);
            seenProviders.add(provider);
            const endpoint =
              str(obj(cfg.options).baseURL) ||
              str(obj(cfg.options).baseUrl) ||
              str(obj(cfg.settings).baseURL) ||
              str(obj(cfg.settings).baseUrl) ||
              str(cfg.baseURL) ||
              str(cfg.baseUrl) ||
              null;
            cfgAccounts.push({
              id: `opencode:cfg:${provider}`,
              provider,
              source: "native_store",
              authKind: "custom_gateway",
              status: "active",
              email: null,
              displayName: str(cfg.name) || provider,
              orgOrWorkspace: null,
              plan: null,
              endpoint,
              expiresAt: null,
              rateLimits: null,
              isActive: Boolean(defaultProvider && provider.toLowerCase() === defaultProvider),
            });
          }
          if (defaultProvider && cfgAccounts.some((a) => a.isActive)) {
            for (const existing of diskAccounts) existing.isActive = false;
            cfgAccounts.sort((a, b) => Number(b.isActive) - Number(a.isActive));
            diskAccounts.unshift(...cfgAccounts);
          } else {
            for (const acct of cfgAccounts) {
              acct.isActive = diskAccounts.length === 0;
              diskAccounts.push(acct);
            }
          }
        } catch {
          // ignore malformed opencode.json
        }
      }
      const hasStoredAccounts = diskAccounts.length > 0;
      diskAccounts.push(...collectEnvAccounts(seenProviders, diskAccounts.length));
      if (diskAccounts.length > 0) {
        return {
          state: "ready",
          auth: {
            topology: "multi-provider",
            state: "authenticated",
            accounts: diskAccounts,
            activeAccountId: diskAccounts[0]?.id ?? null,
            // Disk fast-path only emits one synthetic entry per provider (`opencode:<provider>`),
            // never real multi-account credential IDs required by `opencode auth switch`.
            canSwitchAccount: false,
            canLogout: hasStoredAccounts,
            supportsIsolatedProfiles: true,
            methods: opencodeConfig.authMethods ? [...opencodeConfig.authMethods] : [],
            manualCommand: "opencode auth login",
            lastCheckedAt: now,
          },
        };
      }
    }

    const res = await runCommand(binary, ["auth", "list", "--format", "json"], {
      env,
      timeoutMs: 3_000,
      ...(signal ? { signal } : {}),
    });
    if (res.ok && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout) as unknown;
        const list = Array.isArray(parsed)
          ? parsed
          : arr(obj(parsed).providers ?? obj(parsed).credentials ?? obj(parsed).accounts);
        const accounts: AccountSummary[] = [];
        list.forEach((raw, idx) => {
          const item = obj(raw);
          const provider = str(item.provider) || str(item.id) || str(item.name);
          if (!provider) return;
          const providerLabel = str(item.name) || provider;
          const connections = arr(item.connections);
          if (connections.length > 0) {
            connections.forEach((connRaw, cIdx) => {
              const conn = obj(connRaw);
              const method = (str(conn.method) || str(conn.type) || str(conn.label)).toLowerCase();
              const isOAuth = method.includes("oauth");
              const email = str(conn.email) || str(item.email) || null;
              const connLabel = str(conn.label);
              const display =
                email ||
                (connLabel && connLabel.toLowerCase() !== providerLabel.toLowerCase()
                  ? `${providerLabel} (${connLabel})`
                  : providerLabel);
              const explicitActive = conn.active === true || conn.isActive === true || conn.selected === true;
              accounts.push({
                id: str(conn.id) || `${provider}-${idx}-${cIdx}`,
                provider,
                source: "native_store",
                authKind: isOAuth ? "subscription_oauth" : "api_key",
                status: "active",
                email,
                displayName: display,
                orgOrWorkspace: null,
                plan: str(conn.plan) || str(item.plan) || null,
                endpoint: null,
                expiresAt: null,
                rateLimits: null,
                isActive: explicitActive,
              });
            });
            return;
          }
          const explicitActive = item.active === true || item.isActive === true || item.selected === true;
          accounts.push({
            id: str(item.id) || `${provider}-${idx}`,
            provider,
            source: "native_store",
            authKind: str(item.type).toLowerCase().includes("oauth") ? "subscription_oauth" : "api_key",
            status: "active",
            email: str(item.email) || null,
            displayName: str(item.label) || str(item.email) || providerLabel,
            orgOrWorkspace: null,
            plan: str(item.plan) || null,
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: explicitActive,
          });
        });
        const cliAccountCount = accounts.length;
        const seenCliProviders = new Set(accounts.map((acct) => acct.provider));
        accounts.push(...collectEnvAccounts(seenCliProviders, accounts.length));
        const activeAccount = accounts.find((acct) => acct.isActive) ?? accounts[0] ?? null;
        if (activeAccount) activeAccount.isActive = true;
        if (accounts.length > 0) {
          return {
            state: "ready",
            auth: {
              topology: "multi-provider",
              state: "authenticated",
              accounts,
              activeAccountId: activeAccount?.id ?? null,
              canSwitchAccount: cliAccountCount > 1,
              canLogout: cliAccountCount > 0,
              supportsIsolatedProfiles: true,
              methods: opencodeConfig.authMethods ? [...opencodeConfig.authMethods] : [],
              manualCommand: "opencode auth login",
              lastCheckedAt: now,
            },
          };
        }
      } catch {
        // non-JSON output (e.g. fixture) — fall through to ACP catalog probe
      }
    }
    return { state: "unknown" };
  },
};

export const geminiConfig: AcpAgentConfig = {
  id: "gemini",
  name: "Gemini CLI",
  command: "gemini",
  args: ["--acp"],
  loginCommand: "gemini",
  authTopology: "single-account",
  authMethods: buildDefaultAcpAuthMethods("gemini", "Gemini CLI", "gemini", {
    provider: "google",
    label: "Gemini API Key",
    placeholder: "AIza...",
    baseUrl: true,
  }),
  modelCatalog: true,
  catalogTimeoutMs: 16_000,
  // Gemini CLI ApprovalMode ids as advertised in session/new `modes`.
  modes: { "read-only": ["plan", "default"], ask: "default", auto: "autoEdit", full: "yolo" },
  probeLogin: async (_binary, env) => {
    const now = Date.now();
    const home = env.GEMINI_CLI_HOME || env.HOME || homedir();
    const geminiDir = join(home, ".gemini");
    const [hasOAuth, dotEnvInfo, selectedType] = await Promise.all([
      fileExists(join(geminiDir, "oauth_creds.json")),
      readGeminiDotEnvInfo(geminiDir),
      readFile(join(geminiDir, "settings.json"), "utf8")
        .then((raw) => str(obj(obj(obj(JSON.parse(stripJsonComments(raw))).security).auth).selectedType).trim())
        .catch(() => ""),
    ]);
    const hasEnvApiKey = Boolean(env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim());
    const allowDotEnvAuth =
      !selectedType || selectedType === "gemini-api-key" || selectedType === "vertex-ai" || selectedType === "gateway";
    const hasApiKey = hasEnvApiKey || (allowDotEnvAuth && dotEnvInfo.hasApiKey);
    const hasVertex =
      env.GOOGLE_GENAI_USE_VERTEXAI === "true" ||
      env.GOOGLE_GENAI_USE_VERTEXAI === "1" ||
      (allowDotEnvAuth && dotEnvInfo.hasVertex);
    const endpoint = env.GOOGLE_GEMINI_BASE_URL?.trim() || (allowDotEnvAuth ? dotEnvInfo.baseUrl : null) || null;
    const preferApiKeyOrVertex =
      hasEnvApiKey || selectedType === "gemini-api-key" || selectedType === "vertex-ai" || selectedType === "gateway";
    const accounts: AccountSummary[] = [];
    const pushOAuth = async () => {
      let activeEmail: string | null = null;
      try {
        const acctRaw = JSON.parse(await readFile(join(geminiDir, "google_accounts.json"), "utf8")) as unknown;
        const acctObj = obj(acctRaw);
        activeEmail = str(acctObj.active) || null;
      } catch {
        // optional metadata file absent
      }
      accounts.push({
        id: activeEmail ? `gemini:${activeEmail}` : "gemini-oauth",
        provider: "google",
        source: env.GEMINI_CLI_HOME ? "isolated_profile" : "native_store",
        authKind: endpoint ? "custom_gateway" : "subscription_oauth",
        status: "active",
        email: activeEmail,
        displayName: activeEmail || "Google Account (OAuth)",
        orgOrWorkspace: env.GOOGLE_CLOUD_PROJECT || null,
        plan: null,
        endpoint,
        expiresAt: null,
        rateLimits: null,
        isActive: true,
      });
    };
    const pushApiKeyOrVertex = () => {
      accounts.push({
        id: hasVertex ? "gemini-vertex" : endpoint ? "gemini-gateway" : "gemini-api-key",
        provider: "google",
        source: hasEnvApiKey || env.GOOGLE_GENAI_USE_VERTEXAI ? "host_env" : "native_store",
        authKind: hasVertex ? "cloud_iam" : endpoint ? "custom_gateway" : "api_key",
        status: "active",
        email: null,
        displayName: hasVertex ? "Google Vertex AI" : endpoint ? "Gemini Custom Gateway" : "Gemini API Key",
        orgOrWorkspace: env.GOOGLE_CLOUD_PROJECT || null,
        plan: null,
        endpoint,
        expiresAt: null,
        rateLimits: null,
        isActive: true,
      });
    };
    if (preferApiKeyOrVertex && (hasVertex || hasApiKey)) {
      pushApiKeyOrVertex();
    } else if (hasOAuth) {
      await pushOAuth();
    } else if (hasVertex || hasApiKey) {
      pushApiKeyOrVertex();
    }
    return {
      // Return "unknown" when local files aren't found so ACP session/new still decides (and respects fake-acp tests).
      state: accounts.length > 0 ? "ready" : "unknown",
      auth: {
        topology: "single-account",
        state: accounts.length > 0 ? "authenticated" : "unknown",
        accounts,
        activeAccountId: accounts[0]?.id ?? null,
        canSwitchAccount: false,
        canLogout: false,
        supportsIsolatedProfiles: true,
        methods: geminiConfig.authMethods ? [...geminiConfig.authMethods] : [],
        manualCommand: "gemini",
        lastCheckedAt: now,
      },
    };
  },
};

const ACP_NATIVE_TITLE_AGENTS = new Set<ExecutorId>([
  "agy",
  "grok",
  "omp",
  "devin",
  "opencode",
  "deepseek-harness",
  "goose",
  "copilot",
  "qoder",
  "kiro",
  "kimi",
  "codebuddy",
  "hermes",
]);

function acpHasConfiguredMode(config: AcpAgentConfig, mode: PermissionMode): boolean {
  return (
    config.modes[mode] !== undefined ||
    config.permissionConfigOption?.values[mode] !== undefined ||
    config.launchModes?.[mode] !== undefined ||
    Boolean(config.nativeModes?.includes(mode))
  );
}

function resolveEffectiveAcpPermissionMode(config: AcpAgentConfig, mode: PermissionMode): PermissionMode | null {
  if (acpHasConfiguredMode(config, mode)) return mode;
  if (mode === "read-only") {
    if (acpHasConfiguredMode(config, "ask")) return "ask";
    if (acpHasConfiguredMode(config, "auto")) return "auto";
    return null;
  }
  return null;
}

export function acpCapabilities(config: AcpAgentConfig): AgentCapabilities {
  const configuredModes = (["read-only", "ask", "auto", "full"] as const).filter((mode) =>
    acpHasConfiguredMode(config, mode),
  );
  const permissionModes: PermissionMode[] = configuredModes.includes("read-only")
    ? [...configuredModes]
    : ["read-only", ...configuredModes];
  const skillInjectionMode =
    config.id === "opencode" ? "native-config" : config.id === "gemini" ? "isolated-home" : "prompt-fallback";
  return {
    permissionRequests: true,
    permissionModes,
    questions: config.id === "agy",
    plans: true,
    cancel: true,
    steer: false,
    resume: true,
    fork: false,
    forkFromTurn: false,
    forkMaterialization: "eager",
    portableCwdFork: false,
    modelCatalog: config.modelCatalog ?? false,
    skillInjectionMode,
    nativeSubagents: config.id === "opencode" || config.id === "gemini",
    subagents: true,
    imageInput: true,
    fileAttachment: true,
    ...(config.supportsCompactSlash ? { compact: true } : {}),
    ...(config.supportsGoalState ? { goalState: true } : {}),
    ...(config.modelEffortOptions ? { modelEffortOptions: true } : {}),
    ...(config.id === "grok" || config.id === "agy" ? { nativeSessions: true } : {}),
    attachments: { images: true, files: false },
    slashCommands: true,
    nativeTitles: ACP_NATIVE_TITLE_AGENTS.has(config.id),
    renameNativeSession: config.id === "devin",
  };
}

function acpToolKind(kind: string | null | undefined): ToolKind {
  switch (kind) {
    case "read":
      return "read";
    case "edit":
    case "delete":
    case "move":
      return "edit";
    case "search":
      return "search";
    case "execute":
      return "execute";
    case "fetch":
      return "fetch";
    default:
      return "other";
  }
}

function diffsOf(content: unknown, cwd = ""): FileDiff[] {
  return arr(content)
    .map(obj)
    .filter((c) => c.type === "diff")
    .map((c) => {
      const norm = normalizeWorkspacePath(str(c.path), cwd);
      const oldText = typeof c.oldText === "string" ? c.oldText : null;
      return compactFileDiff({
        path: norm.path,
        ...(norm.external ? { external: true } : {}),
        changeKind: oldText === null ? "create" : "edit",
        oldText,
        newText: str(c.newText),
      });
    });
}

function textOf(content: unknown): string {
  return arr(content)
    .map(obj)
    .filter((c) => c.type === "content")
    .map((c) => contentText(c.content))
    .filter(Boolean)
    .join("\n");
}

function locationsOf(value: unknown, cwd = ""): { path: string; line: number | null; external?: boolean }[] {
  return arr(value).map((l) => {
    const loc = obj(l);
    const norm = normalizeWorkspacePath(str(loc.path), cwd);
    const line = num(loc.line);
    return {
      path: norm.path,
      line: line === null ? null : Math.trunc(line),
      ...(norm.external ? { external: true } : {}),
    };
  });
}

type Pending =
  | {
      kind: "permission";
      optionIds: ReadonlySet<string>;
      resolve: (response: acp.RequestPermissionResponse) => void;
    }
  | {
      kind: "interaction";
      questionId: string;
      optionIds: ReadonlySet<string>;
      labelToOptionId: ReadonlyMap<string, string>;
      resolve: (response: acp.RequestPermissionResponse) => void;
    }
  | {
      kind: "elicitation";
      mode: "form" | "url";
      elicitationId: string | null;
      fields: Array<ElicitationFieldMeta & { required: boolean }>;
      resolve: (response: JsonObject) => void;
    };

const cancelledPermission: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

const AGY_RETRY_NOTICE = /^\s*⚠ Model produced invalid output\.\s*$/;
const AGY_REBUILD_FAILED = "Failed to rebuild agent: ";
const AGY_AUTH_NOTICE =
  /^(?:⚠ UNAUTHENTICATED \(code 401\): [^\n]*|API key not valid\. Please pass a valid API key\.)$/;
const AGY_EXECUTOR_FAILURE_NOTICE =
  /^(?:⚠\s*(?:agent executor error|failed to construct executor):\s*[^\n]*|Agent execution error: failed to create Gemini client: [^\n]*|Agent connection was lost and could not be re-established: Failed to rebuild agent: [\s\S]*)$/;
const AGY_QUOTA_NOTICE =
  /(?:quota|usage limit|rate limit|too many requests|resource_exhausted|capacity exhausted|\b429\b)/i;

function classifyAgyFailureNotice(raw: string): AgentError | null {
  const trimmed = raw.trim();
  if (!trimmed || AGY_RETRY_NOTICE.test(trimmed)) return null;
  const cleaned = trimmed.replace(/^⚠\s*/, "");
  if (AGY_AUTH_NOTICE.test(trimmed)) {
    return buildAgentError(cleaned, { code: "auth_required" });
  }
  if (trimmed.includes(AGY_REBUILD_FAILED)) {
    return buildAgentError(cleaned, { code: "session_expired" });
  }
  if (AGY_EXECUTOR_FAILURE_NOTICE.test(trimmed)) {
    if (AGY_QUOTA_NOTICE.test(trimmed)) {
      return buildAgentError(cleaned, { code: "rate_limited", retryable: true });
    }
    return buildAgentError(cleaned, { fallback: "internal" });
  }
  if (trimmed.startsWith("⚠") && AGY_QUOTA_NOTICE.test(trimmed)) {
    return buildAgentError(cleaned, { code: "rate_limited", retryable: true });
  }
  return null;
}

const RPC_AUTH_REQUIRED = -32000;
const RPC_RESOURCE_NOT_FOUND = -32002;
const RPC_REQUEST_CANCELLED = -32800;
const RPC_METHOD_NOT_FOUND = -32601;
const RPC_INVALID_PARAMS = -32602;

function buildAcpRequestError(
  error: unknown,
  opts: {
    executor: ExecutorId;
    name: string;
    resumeId?: string | null;
    activeSessionId?: string | null;
    startupStderr?: string;
    prefix?: string;
    fallback: "protocol_error" | "internal";
  },
): AgentError {
  if (error instanceof AgentError) return error;
  const isRpc = error instanceof RequestError;
  const rpcCode = isRpc ? error.code : null;
  const rawData = isRpc ? error.data : undefined;
  const rawDataStr = typeof rawData === "string" ? rawData : "";
  const rawErrMsg = errorMessage(error);

  if (
    opts.executor === "goose" &&
    rpcCode === -32603 &&
    /^Failed to resolve provider and model: Configuration value not found: GOOSE_(PROVIDER|MODEL)$/.test(rawDataStr)
  ) {
    return new AgentError("auth_required", "Goose model is not configured yet. Run `goose configure` in a terminal.");
  }

  // Feed the full RequestError (message + structured `data` object/string + code) into the unified unwrapper.
  const payload =
    isRpc && rawData !== undefined && rawData !== null ? { message: rawErrMsg, code: rpcCode, data: rawData } : error;
  const unwrappedBase = buildAgentError(payload, {
    fallback: opts.fallback,
    defaultMessage: `${opts.name} request failed`,
  });
  const combinedText = `${rawDataStr}\n${rawErrMsg}\n${unwrappedBase.message}\n${unwrappedBase.detail ?? ""}`;

  // Some runtimes wrap token refresh transport failures in Authentication required.
  // A failed lookup is not evidence that the native account was signed out.
  if (
    rpcCode === RPC_AUTH_REQUIRED &&
    /\b(?:no such host|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|dial tcp|x509|TLS handshake timeout|network is unreachable)\b/i.test(
      `${combinedText}\n${opts.startupStderr ?? ""}`,
    )
  ) {
    return buildAgentError(payload, {
      code: "network_error",
      prefix: opts.prefix,
      nativeCode: String(rpcCode),
    });
  }

  if (rpcCode === RPC_AUTH_REQUIRED) {
    const baseMsg = unwrappedBase.message.trim();
    const redundantAuthMsg = /^(?:authentication required|auth required|unauthenticated|unauthorized)\.?$/i.test(
      baseMsg,
    );
    if (opts.prefix && redundantAuthMsg) {
      return new AgentError("auth_required", `${opts.name} requires sign-in`, false, {
        ...(unwrappedBase.detail ? { detail: unwrappedBase.detail } : {}),
        nativeCode: unwrappedBase.nativeCode ?? String(RPC_AUTH_REQUIRED),
      });
    }
    return buildAgentError(payload, {
      code: "auth_required",
      ...(opts.prefix ? { prefix: `${opts.name} requires sign-in` } : {}),
      nativeCode: unwrappedBase.nativeCode ?? String(RPC_AUTH_REQUIRED),
    });
  }

  const sessionTarget = opts.resumeId || opts.activeSessionId || null;
  const sessionMissingByText =
    Boolean(opts.resumeId && /not found|no such|unknown session|does not exist/i.test(combinedText)) ||
    Boolean(
      opts.activeSessionId &&
        (combinedText.includes(`Session not found: ${opts.activeSessionId}`) ||
          /session (?:not found|expired|does not exist)|no such session|unknown session/i.test(combinedText)),
    );
  const agyRebuildFailed = opts.executor === "agy" && combinedText.includes(AGY_REBUILD_FAILED);
  if (agyRebuildFailed || sessionMissingByText || (opts.resumeId && rpcCode === RPC_RESOURCE_NOT_FOUND)) {
    const prefix = sessionTarget
      ? `${opts.name} could not find session ${sessionTarget}`
      : `${opts.name} session expired`;
    return buildAgentError(payload, {
      code: "session_expired",
      prefix,
      nativeCode: unwrappedBase.nativeCode ?? (rpcCode !== null ? String(rpcCode) : null),
    });
  }

  if (rpcCode === RPC_METHOD_NOT_FOUND) {
    return buildAgentError(payload, {
      code: "unsupported",
      ...(opts.prefix ? { prefix: opts.prefix } : {}),
      nativeCode: unwrappedBase.nativeCode ?? String(RPC_METHOD_NOT_FOUND),
    });
  }

  if (opts.executor === "agy" && AGY_QUOTA_NOTICE.test(combinedText)) {
    return buildAgentError(payload, {
      code: "rate_limited",
      retryable: true,
      nativeCode: unwrappedBase.nativeCode,
    });
  }

  // Gemini CLI and other ACP servers may pass HTTP status codes (401/402/429/503/...) directly as RequestError.code.
  const httpStatus = rpcCode !== null && Number.isInteger(rpcCode) && rpcCode >= 400 && rpcCode <= 599 ? rpcCode : null;
  const effectiveNativeCode =
    unwrappedBase.nativeCode ?? (rpcCode !== null && httpStatus === null ? `RPC ${rpcCode}` : null);
  const fallback = rpcCode === RPC_INVALID_PARAMS ? "invalid_request" : opts.fallback;

  return buildAgentError(payload, {
    fallback,
    ...(opts.prefix ? { prefix: opts.prefix } : {}),
    statusCode: httpStatus,
    nativeCode: effectiveNativeCode,
  });
}

export interface NormalizedAcpPromptUsage {
  /** Normalized TOTAL input tokens (uncached + cacheRead + cacheWrite), matching Ramulus TurnUsage semantics. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number | null;
}

/**
 * Normalizes ACP unstable `PromptResponse.usage` into Ramulus's TurnUsage convention where
 * `inputTokens` represents TOTAL input tokens (`uncached + cacheRead + cacheWrite`).
 *
 * Some ACP servers (notably Antigravity `agy`) report uncached input separately from
 * `cachedReadTokens` (`totalTokens = inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens`),
 * while others include cached tokens inside `inputTokens` (`totalTokens = inputTokens + outputTokens`).
 * We disambiguate cleanly using `rawInput < cacheSum` and distance to `totalTokens`.
 */
export function normalizeAcpPromptUsage(rawUsage: unknown, executor?: string): NormalizedAcpPromptUsage | null {
  const u = obj(rawUsage);
  if (Object.keys(u).length === 0) return null;

  const nonNeg = (v: unknown): number => {
    const n = num(v);
    return n !== null && Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  };

  const rawInput = nonNeg(u.inputTokens ?? u.input_tokens);
  const outputTokens = nonNeg(u.outputTokens ?? u.output_tokens);
  const cacheReadTokens = nonNeg(u.cachedReadTokens ?? u.cacheReadTokens ?? u.cache_read_tokens);
  const cacheWriteTokens = nonNeg(u.cachedWriteTokens ?? u.cacheWriteTokens ?? u.cache_write_tokens);
  const reasoningTokens = nonNeg(u.thoughtTokens ?? u.reasoningTokens ?? u.thought_tokens ?? u.reasoning_tokens);
  const rawTotal = nonNeg(u.totalTokens ?? u.total_tokens);
  const costObj = obj(u.cost);
  const rawCost = num(costObj.amount ?? u.costUsd ?? u.cost_usd);
  const costUsd = rawCost !== null && Number.isFinite(rawCost) && rawCost >= 0 ? rawCost : null;

  if (rawInput === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0 && rawTotal === 0) {
    return null;
  }

  const cacheSum = cacheReadTokens + cacheWriteTokens;
  let inputTokens = rawInput;
  if (cacheSum > 0) {
    if (rawInput < cacheSum) {
      inputTokens = rawInput + cacheSum;
    } else if (rawTotal > 0) {
      const exclDist = Math.min(
        Math.abs(rawTotal - (rawInput + cacheSum + outputTokens)),
        Math.abs(rawTotal - (rawInput + cacheSum + outputTokens + reasoningTokens)),
      );
      const inclDist = Math.min(
        Math.abs(rawTotal - (rawInput + outputTokens)),
        Math.abs(rawTotal - (rawInput + outputTokens + reasoningTokens)),
      );
      if (exclDist < inclDist) {
        inputTokens = rawInput + cacheSum;
      }
    } else if (executor === "agy") {
      inputTokens = rawInput + cacheSum;
    }
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    costUsd,
  };
}

const GEMINI_DOTENV_LAUNCH_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GEMINI_BASE_URL",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
]);

function unquoteDotEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function hydrateGeminiDotEnv(merged: NodeJS.ProcessEnv): void {
  // Never let a local `.env` gateway URL or key override an explicit caller/Vault API key.
  if (merged.GEMINI_API_KEY?.trim() || merged.GOOGLE_API_KEY?.trim()) return;
  const home = merged.GEMINI_CLI_HOME?.trim() || merged.HOME?.trim() || merged.USERPROFILE?.trim() || homedir();
  const geminiDir = join(home, ".gemini");
  try {
    const rawSettings = readFileSync(join(geminiDir, "settings.json"), "utf8");
    const parsedSettings = JSON.parse(stripJsonComments(rawSettings)) as unknown;
    const selectedType = str(obj(obj(obj(parsedSettings).security).auth).selectedType).trim();
    if (
      selectedType &&
      selectedType !== "gemini-api-key" &&
      selectedType !== "vertex-ai" &&
      selectedType !== "gateway"
    ) {
      return;
    }
  } catch {
    // Missing or unreadable settings.json: allow `.env` fallback.
  }
  let rawEnv: string;
  try {
    rawEnv = readFileSync(join(geminiDir, ".env"), "utf8");
  } catch {
    return;
  }
  for (const rawLine of rawEnv.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const key = match[1];
    if (!GEMINI_DOTENV_LAUNCH_KEYS.has(key) || merged[key]?.trim()) continue;
    const val = unquoteDotEnvValue(match[2]);
    if (!val) continue;
    if ((key === "GEMINI_API_KEY" || key === "GOOGLE_API_KEY") && !isMeaningfulGatewaySecret(val)) continue;
    if (key === "GOOGLE_GEMINI_BASE_URL" && !/^https?:\/\//i.test(val)) continue;
    merged[key] = val;
  }
}

function jsonRecordHasNonEmptyValue(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).some((v) => {
    if (typeof v === "string") return v.trim().length > 0;
    if (typeof v === "number" || typeof v === "boolean") return true;
    if (v && typeof v === "object") return Object.keys(v as Record<string, unknown>).length > 0;
    return false;
  });
}

function hydrateCodebuddyModelsApiKey(merged: NodeJS.ProcessEnv): void {
  if (
    merged.CODEBUDDY_API_KEY?.trim() ||
    merged.CODEBUDDY_AUTH_TOKEN?.trim() ||
    merged.CODEBUDDY_API_KEY_DISABLED === "1"
  ) {
    return;
  }
  // Preserve native CodeBuddy CLI v2 OAuth sessions stored under CodeBuddyExtension/Data/Public/auth/.
  if (readCodebuddySharedAuthSessionSync(merged)) return;
  const home = merged.HOME?.trim() || merged.USERPROFILE?.trim() || homedir();
  const cbDir = merged.CODEBUDDY_CONFIG_DIR?.trim() || join(home, ".codebuddy");
  // Preserve native CodeBuddy OAuth sessions when local credential files exist.
  for (const credFile of ["auth.json", "credentials.json", ".credentials.json", "token.json"]) {
    try {
      const parsed = JSON.parse(readFileSync(join(cbDir, credFile), "utf8")) as unknown;
      if (jsonRecordHasNonEmptyValue(parsed)) return;
    } catch {
      // absent or unreadable
    }
  }
  let activeModelId = "";
  try {
    const parsedSettings = obj(JSON.parse(readFileSync(join(cbDir, "settings.json"), "utf8")) as unknown);
    const settingsEnv = obj(parsedSettings.env);
    if (
      isMeaningfulGatewaySecret(str(settingsEnv.CODEBUDDY_AUTH_TOKEN)) ||
      isMeaningfulGatewaySecret(str(settingsEnv.CODEBUDDY_API_KEY)) ||
      (merged.CODEBUDDY_API_KEY_HELPER_DISABLED !== "1" && str(parsedSettings.apiKeyHelper).trim().length > 0)
    ) {
      return;
    }
    activeModelId = str(parsedSettings.model)
      .trim()
      .replace(/^custom-local:/, "");
  } catch {
    // optional settings.json
  }
  let parsedModels: unknown;
  try {
    parsedModels = JSON.parse(readFileSync(join(cbDir, "models.json"), "utf8")) as unknown;
  } catch {
    return;
  }
  const entries = Array.isArray(parsedModels) ? parsedModels : arr(obj(parsedModels).models);
  if (entries.length === 0) return;

  let fallbackKey: string | null = null;
  for (const rawEntry of entries) {
    const entry = obj(rawEntry);
    const key = str(entry.apiKey).trim() || str(entry.api_key).trim();
    if (!isMeaningfulGatewaySecret(key)) continue;
    const entryId = str(entry.id).trim();
    if (activeModelId && entryId === activeModelId) {
      merged.CODEBUDDY_API_KEY = key;
      return;
    }
    if (!fallbackKey) fallbackKey = key;
  }
  if (fallbackKey) {
    merged.CODEBUDDY_API_KEY = fallbackKey;
  }
}

export function withDefaultAgentEnv(
  config: AcpAgentConfig,
  env: NodeJS.ProcessEnv,
  opts?: { skipCodebuddyModelsHydration?: boolean },
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...env };
  if (config.defaultEnv) {
    for (const [key, value] of Object.entries(config.defaultEnv)) {
      if (merged[key] === undefined) merged[key] = value;
    }
  }
  if (config.id === "gemini") {
    hydrateGeminiDotEnv(merged);
  } else if (config.id === "codebuddy" && !opts?.skipCodebuddyModelsHydration) {
    hydrateCodebuddyModelsApiKey(merged);
  }
  return config.id === "agy" ? sanitizeAgyChildEnv(merged) : merged;
}

interface Segment {
  kind: "text" | "reasoning";
  key: string;
  text: string;
}

const ACP_TITLE_SYNC_RETRY_MS = 2_000;

interface AcpInitSnapshot {
  agentCapabilities: acp.AgentCapabilities;
  agentVersion: string | null;
  hermesGateway: boolean;
  authMethods: JsonObject[];
  supportsAntigravitySystemPrompt: boolean;
  supportsDevinSessionRename: boolean;
  supportsSessionList: boolean;
  supportsGrokSessionMeta: boolean;
  supportsLogout: boolean;
  modelState: JsonObject | null;
}

// Hermes 1.0.2's gateway_server._slash_command resolves the whole native
// registry, while gateway_session_meta advertises only its small editor menu.
// gateway_commands._forward runs /goal via the gateway's slash.exec handler.
// Check the gateway menu too, and never override a declared or disabled entry.
function addHermesGatewayGoal({ commands }: ParsedAcpCommands, raw: unknown[]) {
  const builtins = new Set(commands.filter((cmd) => cmd.source === "agent_builtin").map((cmd) => cmd.name));
  if (!["compress", "steer", "queue"].every((name) => builtins.has(name))) return;
  if (
    raw.some((item) => /^\/*(?:skill:)?goal$/i.test(str(obj(item).name).trim())) ||
    commands.some((cmd) => cmd.aliases?.some((alias) => alias.toLowerCase() === "goal"))
  )
    return;
  commands.push({
    id: "hermes:goal",
    name: "goal",
    description: "Set a standing goal Hermes works on across turns until achieved",
    argumentHint:
      "[text | -- <text> | draft <text> | show | add <criterion> | remove <N|all> | subgoals | gate add <cmd> | pause | resume | clear | status | wait <pid> | unwait]",
    source: "agent_builtin",
    execution: "prompt",
    behavior: "arm_command",
    goalActions: ["status", "pause", "resume", "clear", "stop", "done"],
  });
}

interface AcpCatalogDiscovery {
  models: ModelOption[];
  derivedFamilyEfforts: boolean;
  allEffortsPopulated: boolean;
  hasThoughtLevel: boolean;
  hasFastTier: boolean;
  sessionEfforts: { efforts: string[]; defaultEffort: string | null; supportsFast: boolean } | null;
  canProbeEfforts: boolean;
  tierPlan: string | null;
}

class AcpSession implements AgentSession {
  readonly executor: ExecutorId;
  readonly #config: AcpAgentConfig;
  readonly #core: SessionCore<Pending>;
  readonly #proc: AgentProcess;
  readonly #conn: acp.ClientConnection;
  readonly #options: StartOptions;
  readonly #launchedPermissionMode: PermissionMode;
  readonly #launchedWithLaunchMode: boolean;
  readonly #ownedTempDir: string | null;
  #sessionId = "";
  #replaying = false;
  #replayHistory: NativeHistoryTurn[] | null = null;
  #replayTurnHasAssistantActivity = false;
  /** Active text/reasoning segment per session key ("__root__" or subagentId). */
  #segmentsBySession = new Map<string, Segment>();
  #segments = 0;
  #turn = 0;
  #agyTurnFailure: AgentError | null = null;
  #lastNoticeFailure: AgentError | null = null;
  #lastContextUsed: number | null = null;
  #lastContextWindow: number | null = null;
  #turnContextUsed: number | null = null;
  #turnUsageCostUsd: number | null = null;
  #grokTurnUsage: NormalizedAcpPromptUsage | null = null;
  readonly #env: NodeJS.ProcessEnv;
  #cancelling = false;
  #startedTools = new Set<string>();
  #toolMeta = new Map<
    string,
    {
      title?: string | null;
      kind?: string | null;
      name?: string | null;
      locations?: unknown;
      rawInput?: unknown;
    }
  >();
  /** Native ACP subagents keyed by child sessionId or spawning toolCallId. */
  #subagents = new Map<
    string,
    {
      title: string;
      role: string | null;
      model: string | null;
      parentToolCallId: string | null;
      parentSubagentId: string | null;
      active: boolean;
      fromToolCall: boolean;
      asyncToolLaunch: boolean;
      promptEmitted: boolean;
    }
  >();
  /** Maps spawning parentToolCallId → owning session-level subagentId to avoid duplicate tool-call subagents. */
  #toolCallSubagentOwner = new Map<string, string>();
  /** Incremental disk-transcript subagent hydrator for Antigravity (`agy`). */
  readonly #agySubagents: AgySubagentTracker | null;
  #modes: string[] = [];
  #currentModeId: string | null = null;
  readonly #capabilities: AgentCapabilities;
  #configOptions: acp.SessionConfigOption[] = [];
  #legacyModels: JsonObject = {};
  #defaultModel: string | null = null;
  #defaultEffort: string | null = null;
  #supportsImages = false;
  #supportsDevinSessionRename = false;
  #supportsSessionList = false;
  #supportsLogout = false;
  #supportsFork = false;
  #lastTitle: string | null = null;
  #receivedLiveTitle = false;
  /** Buffers `session_info_update` titles received before `session/new` resolves or during `session/load` replay. */
  #pendingTitles = new Map<string, string>();
  #titleSyncTimer: ReturnType<typeof setTimeout> | null = null;
  #titleSyncSeq = 0;
  /** Buffers `available_commands_update` frames emitted before `session/new` resolves (e.g. Copilot CLI). */
  #pendingCommands = new Map<string, ParsedAcpCommands>();
  /** Latest confirmed native goal state for this ACP session (Grok Build, CodeBuddy, Devin). */
  #goal: NativeGoal | null | undefined;
  #lastGoalJson: string | undefined;
  /** Buffers goal state emitted prior to `session/new` resolving or during `session/load` replay. */
  #pendingGoals = new Map<string, NativeGoal | null>();
  #updatingGoal = false;
  #goalResumeSeq = 0;
  #hermesGateway = false;
  #discoveredSkills: SkillDiscoveryEntry[] = [];
  #offersCompact: boolean | null = null;
  #compactions = new Map<string, { summary: string; error: string; terminal: boolean }>();
  #compacting: {
    pendingId: string | null;
    completed: boolean;
    tokensBefore: number | null;
    tokensAfter: number | null;
    textParts: string[];
    failure: AgentError | null;
  } | null = null;
  /** Wake command discovery only after a non-empty snapshot for the new session. */
  #commandsListener: ((sessionId: string) => void) | null = null;
  /** First-turn compact instructions + staged skills fallback (and post-compaction reminder) for ACP agents without native config flags. */
  #pendingPromptContext: string | null = null;
  /** True when the session uses native systemPrompt injection (`_meta.antigravity.systemPrompt.append`). */
  #usesNativeSystemPrompt = false;

  constructor(
    config: AcpAgentConfig,
    binary: string,
    options: StartOptions,
    env: NodeJS.ProcessEnv,
    ownedTempDir: string | null = null,
    skipCodebuddyModelsHydration = false,
  ) {
    this.executor = config.id;
    this.#config = config;
    this.#capabilities = acpCapabilities(config);
    this.#options = options;
    this.#ownedTempDir = ownedTempDir;
    const effectiveLaunchMode =
      resolveEffectiveAcpPermissionMode(config, options.permissionMode) ?? options.permissionMode;
    const launchSpec = config.launchModes?.[effectiveLaunchMode];
    this.#launchedPermissionMode = effectiveLaunchMode;
    this.#launchedWithLaunchMode = Boolean(launchSpec);
    const baseEnv = withDefaultAgentEnv(config, env, { skipCodebuddyModelsHydration });
    this.#env = launchSpec?.env
      ? typeof launchSpec.env === "function"
        ? launchSpec.env(baseEnv)
        : { ...baseEnv, ...launchSpec.env }
      : baseEnv;
    this.#core = new SessionCore<Pending>(config.id, (pending) => {
      if (pending.kind === "permission" || pending.kind === "interaction") pending.resolve(cancelledPermission);
      else pending.resolve({ action: "cancel" });
    });
    const preLaunchArgs = launchSpec?.preArgs ? [...launchSpec.preArgs] : [];
    const postLaunchArgs = launchSpec?.args ? [...launchSpec.args] : [];
    const writableRootArgs =
      config.id === "agy" && options.writableRoots?.length
        ? options.writableRoots.flatMap((dir) => ["--add-dir", dir])
        : [];
    const launchArgs = [
      ...preLaunchArgs,
      ...config.args,
      ...postLaunchArgs,
      ...writableRootArgs,
      ...(options.extraArgs ?? []),
    ];
    this.#agySubagents =
      config.id === "agy"
        ? new AgySubagentTracker({
            appDataPath: parseAgyDirArgs(this.#env, launchArgs, options.cwd).appDataPath,
            cwd: options.cwd,
            callbacks: {
              emit: (event) => this.#core.emit(event),
              ensureSubagent: (subagentId, subOpts) =>
                this.#ensureAcpSubagent(subagentId, {
                  ...subOpts,
                  fromToolCall: Boolean(subOpts.parentToolCallId),
                }),
              finishSubagent: (subagentId, status, output, title) =>
                this.#finishAcpSubagent(subagentId, status, output, title),
              isClosing: () => this.#core.closing || this.#proc.hasExited,
            },
          })
        : null;
    this.#proc = new AgentProcess(binary, launchArgs, { cwd: options.cwd, env: this.#env });
    const rawStream = ndJsonStream(
      Writable.toWeb(this.#proc.child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(this.#proc.child.stdout) as ReadableStream<Uint8Array>,
    );
    const processMessage = (message: unknown, controller: TransformStreamDefaultController<unknown>): void => {
      const msg = obj(message);
      if (msg.method === "session/update" && msg.id === undefined) {
        const params = obj(msg.params);
        const upd = obj(params.update);
        const kind = str(upd.sessionUpdate);
        // Fast-drop non-metadata replayed updates during resume before invoking `#onUpdate`.
        if (
          this.#replaying &&
          !this.#replayHistory &&
          kind !== "available_commands_update" &&
          kind !== "session_info_update"
        ) {
          return;
        }
        // Dispatch all `session/update` notifications directly here to avoid @agentclientprotocol/sdk's
        // double 19-branch linear `z.union` Zod parse (`SessionUpdateRouter` + `onNotification`) while
        // preserving strict FIFO order ahead of `session/prompt` responses.
        try {
          this.#onUpdate(params as unknown as acp.SessionNotification);
        } catch (err) {
          console.error("[acp] session/update error:", err);
        }
        return;
      }
      if (msg.method === "_x.ai/session/update" && msg.id === undefined) {
        const params = obj(msg.params);
        const upd = obj(params.update);
        const kind = str(upd.sessionUpdate);
        if (kind === "turn_completed") {
          const normalized = normalizeAcpPromptUsage(upd.usage, this.executor);
          if (normalized) this.#grokTurnUsage = normalized;
        } else if (kind === "goal_updated") {
          const sid = str(params.sessionId) || this.#sessionId;
          if (sid) {
            const parsed = parseGrokGoalUpdate(upd, sid, this.#goal ?? null);
            if (parsed !== undefined) this.#recordNativeGoal(sid, parsed);
          }
        }
        return;
      }
      controller.enqueue(message);
    };
    const filteredReadable = rawStream.readable.pipeThrough(
      new TransformStream({
        transform: (message, controller) => {
          const drain = this.#core.queue.drain;
          if (drain) return drain.then(() => processMessage(message, controller));
          processMessage(message, controller);
        },
      }),
    );
    const stream = { readable: filteredReadable, writable: rawStream.writable };
    const builder = client({ name: "ramulus" })
      .onRequest("session/request_permission", (ctx) => this.#onPermission(ctx.params, ctx.signal))
      .onNotification("session/update", (ctx) => this.#onUpdate(ctx.params))
      .onNotification("elicitation/complete", (ctx) => this.#onElicitationComplete(ctx.params));

    // Register optional ACP elicitation & OpenCode child-session extension handlers.
    const anyBuilder = builder as unknown as {
      onRequest: (
        method: string,
        handler: (ctx: { params: JsonObject; signal: AbortSignal }) => Promise<JsonObject>,
      ) => typeof builder;
      onNotification: (
        method: string,
        parser: (raw: unknown) => JsonObject,
        handler: (ctx: { params: JsonObject }) => void,
      ) => typeof builder;
    };
    try {
      anyBuilder.onRequest("elicitation/create", (ctx) => this.#onElicitation(ctx.params, ctx.signal));
    } catch {
      // SDK version without elicitation/create request registration
    }
    try {
      anyBuilder.onNotification(
        "opencode/session/child_update",
        (raw) => obj(raw),
        (ctx) => this.#onOpenCodeChildUpdate(ctx.params),
      );
    } catch {
      // SDK version without custom extension notification registration
    }

    this.#conn = builder.connect(stream);
    void this.#proc.exited.then((info) =>
      this.#conn.close(new Error(info.error ?? `exit ${info.code ?? info.signal}`)),
    );
    void this.#conn.closed.then(() => {
      this.#clearTitleSync();
      this.#agySubagents?.dispose();
      this.#core.transportClosed(
        transportLost(config.name, this.#proc.stderrTail(300) || errorMessage(this.#conn.signal.reason)),
      );
      return this.#proc.terminate();
    });
  }

  async #initialize(timeout: number): Promise<AcpInitSnapshot> {
    const name = this.#config.name;
    const clientCaps = {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      auth: { terminal: true },
      elicitation: { form: {}, url: {} },
      session: { notices: {}, compaction: {}, configOptions: { boolean: {} } },
      subagents: {},
      ...(this.executor === "opencode" ? { _meta: { "opencode/child-session-updates": true } } : {}),
      ...(this.executor === "codebuddy" ? { _meta: { "codebuddy.ai": { goalSnapshotReplay: true } } } : {}),
    } as unknown as acp.ClientCapabilities;
    const init = await withTimeout(
      this.#conn.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: clientCaps,
        clientInfo: { name: "ramulus", version: "0.0.0" },
      }),
      timeout,
      `${name} initialize`,
    );
    if (init.protocolVersion !== PROTOCOL_VERSION) {
      throw new AgentError("protocol_error", `${name} uses unsupported ACP protocol version ${init.protocolVersion}`);
    }
    const agentCapabilities = init.agentCapabilities ?? {};
    const capsMeta = obj(obj(agentCapabilities)._meta);
    const initMeta = obj(obj(init)._meta);
    this.#supportsImages = Boolean(agentCapabilities.promptCapabilities?.image);
    const agyCaps = obj(capsMeta.antigravity);
    const supportsAntigravitySystemPrompt = obj(agyCaps.systemPrompt).append === true;
    const supportsDevinSessionRename = capsMeta["cognition.ai/sessionRename"] === true;
    const supportsSessionList = Boolean(agentCapabilities.sessionCapabilities?.list);
    const supportsGrokSessionMeta = this.executor === "grok" || initMeta.grokShell === true;
    const supportsLogout = Boolean((agentCapabilities as { auth?: { logout?: unknown } }).auth?.logout);
    const rawModelState = obj(initMeta.modelState);
    const modelState = arr(rawModelState.availableModels).length > 0 ? rawModelState : null;
    const rawAgentVersion = str(obj(init.agentInfo).version).trim();
    this.#hermesGateway =
      this.executor === "hermes" && init.agentInfo?.name === "hermes-agent" && rawAgentVersion === "1.0.2";
    const agentVersion = rawAgentVersion ? parseVersion(rawAgentVersion) : null;
    this.#supportsDevinSessionRename = supportsDevinSessionRename;
    this.#supportsSessionList = supportsSessionList;
    this.#supportsLogout = supportsLogout;
    this.#supportsFork = Boolean(obj(agentCapabilities.sessionCapabilities).fork);
    return {
      agentCapabilities,
      agentVersion,
      hermesGateway: this.#hermesGateway,
      authMethods: arr(obj(init).authMethods).map(obj),
      supportsAntigravitySystemPrompt,
      supportsDevinSessionRename,
      supportsSessionList,
      supportsGrokSessionMeta,
      supportsLogout,
      modelState,
    };
  }

  async #sweepModelsInSession(
    sessionId: string,
    targetModels: readonly string[],
    options: {
      maxBudgetMs: number;
      signal?: AbortSignal;
      onBatch?: (updates: Record<string, ModelEffortOptions>) => void;
    },
  ): Promise<{ results: Record<string, ModelEffortOptions>; complete: boolean }> {
    const modelOption = selectConfig(this.#configOptions, "model");
    const results: Record<string, ModelEffortOptions> = {};
    if (!modelOption) {
      const sessionThought = extractThoughtLevelOptions(this.#configOptions);
      if (sessionThought.efforts.length > 0) {
        for (const id of targetModels) results[id] = sessionThought;
        if (options.onBatch && Object.keys(results).length > 0) options.onBatch({ ...results });
      }
      return { results, complete: true };
    }
    const available = new Set(selectChoices(modelOption).map((c) => c.value));
    const currentId = modelOption.currentValue;
    const deadline = Date.now() + options.maxBudgetMs;
    const batch: Record<string, ModelEffortOptions> = {};
    let batchCount = 0;
    let lastFlushAt = Date.now();
    const flushBatch = () => {
      if (batchCount === 0 || !options.onBatch) return;
      const payload = { ...batch };
      for (const k of Object.keys(batch)) delete batch[k];
      batchCount = 0;
      lastFlushAt = Date.now();
      options.onBatch(payload);
    };

    let complete = true;
    for (const modelId of targetModels) {
      if (options.signal?.aborted || Date.now() >= deadline) {
        complete = false;
        break;
      }
      if (!available.has(modelId)) continue;
      if (modelId === currentId) {
        const cur = extractThoughtLevelOptions(this.#configOptions);
        results[modelId] = cur;
        batch[modelId] = cur;
        batchCount += 1;
        continue;
      }
      try {
        const remaining = Math.max(800, Math.min(5_000, deadline - Date.now()));
        const res = await withTimeout(
          this.#conn.agent.request("session/set_config_option", {
            sessionId,
            configId: modelOption.id,
            value: modelId,
          }),
          remaining,
          `${this.#config.name} sweep ${modelId}`,
        );
        if (res.configOptions) this.#configOptions = res.configOptions;
        const extracted = extractThoughtLevelOptions(this.#configOptions);
        results[modelId] = extracted;
        batch[modelId] = extracted;
        batchCount += 1;
        if (batchCount >= 15 || Date.now() - lastFlushAt >= 1_500) {
          flushBatch();
        }
      } catch {
        // Individual model switch failure shouldn't abort sweeping remaining models.
        complete = false;
      }
    }
    flushBatch();
    return { results, complete };
  }

  async discoverCatalog(
    init: AcpInitSnapshot,
    isolated: boolean,
    model?: string,
    sweepOptions?: { maxBudgetMs: number; maxModels?: number; signal?: AbortSignal },
  ): Promise<AcpCatalogDiscovery> {
    try {
      const caps = init.agentCapabilities;
      const canProbeEfforts = Boolean(isolated || caps.sessionCapabilities?.delete);
      if (!model && init.modelState && arr(init.modelState.availableModels).length > 0) {
        const catalog = acpCatalogWithDetails([], init.modelState);
        if (catalog.models.length > 0) {
          return {
            ...catalog,
            allEffortsPopulated: catalog.derivedFamilyEfforts,
            canProbeEfforts,
            tierPlan: null,
          };
        }
      }
      if (!canProbeEfforts) {
        throw new AgentError(
          "unsupported",
          `This version of ${this.#config.name} cannot delete catalog probe sessions`,
        );
      }
      const result = await withTimeout(
        this.#conn.agent.request("session/new", { cwd: this.#options.cwd, mcpServers: [] }),
        this.#config.catalogTimeoutMs ?? 9_000,
        `${this.#config.name} catalog session/new`,
      );
      try {
        this.#configOptions = result.configOptions ?? [];
        this.#legacyModels = obj(obj(result).models);
        const hasModelSelector =
          Boolean(selectConfig(this.#configOptions, "model")) || Array.isArray(this.#legacyModels.availableModels);
        const hasThoughtLevel = Boolean(findThoughtConfig(this.#configOptions));
        if (model && (hasModelSelector || !hasThoughtLevel)) {
          this.#sessionId = result.sessionId;
          await withTimeout(this.#applyModel({ model, effort: null }, false), 5_000, "catalog model selection");
        }
        const catalog = acpCatalogWithDetails(this.#configOptions, this.#legacyModels);
        let models = catalog.models;
        let allEffortsPopulated = catalog.derivedFamilyEfforts;
        let hasFastTier = catalog.hasFastTier;

        // Fast inline single-session sweep for rapid-switching ACP agents (e.g. Kimi, Goose, DSH).
        if (
          !model &&
          sweepOptions &&
          hasModelSelector &&
          hasThoughtLevel &&
          !catalog.derivedFamilyEfforts &&
          models.length > 1
        ) {
          const toSweep = models
            .filter((m) => !m.isDefault && m.efforts.length === 0 && !m.effortsKnown)
            .slice(0, sweepOptions.maxModels ?? models.length)
            .map((m) => m.id);
          if (toSweep.length > 0) {
            const swept = await this.#sweepModelsInSession(result.sessionId, toSweep, {
              maxBudgetMs: sweepOptions.maxBudgetMs,
              ...(sweepOptions.signal ? { signal: sweepOptions.signal } : {}),
            });
            models = models.map((m) => {
              const found = swept.results[m.id];
              if (!found) {
                if (m.isDefault && m.efforts.length === 0) return { ...m, effortsKnown: true };
                return m;
              }
              const supportsFast = m.supportsFast === true || found.supportsFast === true ? true : found.supportsFast;
              if (supportsFast === true) hasFastTier = true;
              return {
                ...m,
                efforts: found.efforts,
                defaultEffort: found.defaultEffort,
                ...(supportsFast !== undefined ? { supportsFast } : {}),
                ...(found.efforts.length === 0 ? { effortsKnown: true } : {}),
              };
            });
            allEffortsPopulated =
              swept.complete && models.every((m) => m.efforts.length > 0 || m.effortsKnown === true);
          } else {
            allEffortsPopulated = true;
          }
        } else if (!model && !hasModelSelector && catalog.sessionEfforts && models.length === 0) {
          // Session-level `thought_level` without an ACP `model` switcher (e.g. Hermes 0.23.x):
          // expose the configured default model with its session efforts pre-populated.
          if (this.#config.sessionOnlyModel) {
            const resolved = (await this.#config.resolveSessionModel?.(this.#env).catch(() => null)) ?? {
              id: "default",
              label: "Default",
            };
            if (catalog.sessionEfforts.supportsFast) hasFastTier = true;
            models = [
              {
                id: resolved.id,
                label: resolved.label,
                efforts: catalog.sessionEfforts.efforts,
                defaultEffort: catalog.sessionEfforts.defaultEffort,
                ...(catalog.sessionEfforts.supportsFast ? { supportsFast: true } : {}),
                isDefault: true,
              },
            ];
            allEffortsPopulated = true;
          }
        }

        const tierName = str(obj(obj(obj(obj(result)._meta).antigravity).tier).name).trim() || null;
        return { ...catalog, models, hasFastTier, allEffortsPopulated, canProbeEfforts, tierPlan: tierName };
      } finally {
        await this.#discardDiscoverySession(result.sessionId, caps, isolated);
      }
    } catch (error) {
      throw this.#startError(error, null);
    }
  }

  async prewarmEfforts(
    init: AcpInitSnapshot,
    isolated: boolean,
    targetModels: readonly string[],
    onBatch: (updates: Record<string, ModelEffortOptions>) => void,
    signal?: AbortSignal,
    maxBudgetMs = 6_000,
  ): Promise<{ complete: boolean }> {
    const caps = init.agentCapabilities;
    const canProbeEfforts = Boolean(isolated || caps.sessionCapabilities?.delete);
    if (!canProbeEfforts || targetModels.length === 0) return { complete: false };
    const result = await withTimeout(
      this.#conn.agent.request("session/new", { cwd: this.#options.cwd, mcpServers: [] }),
      this.#config.catalogTimeoutMs ?? 14_000,
      `${this.#config.name} prewarm session/new`,
    );
    try {
      this.#configOptions = result.configOptions ?? [];
      this.#legacyModels = obj(obj(result).models);
      const { complete } = await this.#sweepModelsInSession(result.sessionId, targetModels, {
        maxBudgetMs,
        ...(signal ? { signal } : {}),
        onBatch,
      });
      return { complete };
    } finally {
      await this.#discardDiscoverySession(result.sessionId, caps, isolated);
    }
  }

  async #discardDiscoverySession(sessionId: string, caps: acp.AgentCapabilities, isolated: boolean): Promise<void> {
    const session = caps.sessionCapabilities;
    const method = session?.delete ? "session/delete" : session?.close ? "session/close" : null;
    if (!method) return;
    if (isolated) {
      await withTimeout(this.#conn.agent.request(method, { sessionId }), 800, `discovery ${method}`).catch(() => {});
      return;
    }
    await withTimeout(this.#conn.agent.request(method, { sessionId }), 1_500, `discovery ${method}`);
  }

  async discoverCommands(isolated: boolean, signal?: AbortSignal): Promise<SlashCommand[]> {
    let createdSessionId: string | null = null;
    let capabilities: acp.AgentCapabilities | undefined;
    try {
      if (signal?.aborted) return [];
      const init = await this.#initialize(this.#config.catalogTimeoutMs ?? 8_000);
      capabilities = init.agentCapabilities;
      if (signal?.aborted) return [];
      const res = await withTimeout(
        this.#conn.agent.request("session/new", { cwd: this.#options.cwd, mcpServers: [] }),
        this.#config.catalogTimeoutMs ?? 12_000,
        `${this.#config.name} commands session/new`,
      );
      createdSessionId = res.sessionId;
      if (!createdSessionId) throw new AgentError("protocol_error", "ACP session/new did not return a sessionId");
      // Copilot sends its snapshot before session/new resolves. An initial empty
      // snapshot may be replaced while extensions load. Do not mix sessions.
      if (
        !this.#pendingCommands.get(createdSessionId)?.commands.length &&
        !signal?.aborted &&
        !this.#conn.signal.aborted
      ) {
        await new Promise<void>((resolve) => {
          const finish = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            this.#conn.signal.removeEventListener("abort", finish);
            resolve();
          };
          const timer = setTimeout(finish, 2_000);
          timer.unref?.();
          this.#commandsListener = (sessionId) => {
            if (sessionId === createdSessionId) finish();
          };
          signal?.addEventListener("abort", finish, { once: true });
          this.#conn.signal.addEventListener("abort", finish, { once: true });
        });
      }
      if (signal?.aborted) return [];
      const snapshot = this.#pendingCommands.get(createdSessionId);
      if (!snapshot) {
        if (this.#conn.signal.aborted) throw transportLost(this.#config.name, "Command discovery connection closed");
        throw new AgentError("protocol_error", `${this.#config.name} available_commands_update timed out`, true);
      }
      return snapshot.commands;
    } catch (error) {
      if (signal?.aborted) return [];
      throw this.#startError(error, null);
    } finally {
      this.#commandsListener = null;
      this.#pendingCommands.clear();
      if (createdSessionId && capabilities) {
        await this.#discardDiscoverySession(createdSessionId, capabilities, isolated).catch(() => {});
      }
    }
  }

  async probeInitialize(timeout = this.#config.catalogTimeoutMs ?? 12_000): Promise<AcpInitSnapshot> {
    try {
      return await this.#initialize(timeout);
    } catch (error) {
      if (this.#proc.hasExited || this.#conn.signal.aborted) {
        // The protocol stream can close before Node drains the launcher's stderr.
        // Join the connection's existing shutdown before classifying startup failures.
        await this.#proc.terminate();
        throw this.#startError(error, null);
      }
      throw error;
    }
  }

  async authenticate(methodId: string): Promise<void> {
    try {
      await this.#initialize(10_000);
      await withTimeout(
        this.#conn.agent.request("authenticate", { methodId }),
        30_000,
        `${this.#config.name} authenticate`,
      );
    } finally {
      await this.close();
    }
  }

  async logoutProtocol(): Promise<void> {
    try {
      await this.#initialize(10_000);
      if (!this.#supportsLogout) {
        throw new AgentError("unsupported", `${this.#config.name} does not support logout over ACP`);
      }
      const rawAgent = this.#conn.agent as unknown as {
        request: (method: string, params: JsonObject) => Promise<JsonObject>;
      };
      await withTimeout(rawAgent.request("logout", {}), 15_000, `${this.#config.name} logout`);
    } finally {
      await this.close();
    }
  }

  async listSessions(cwd: string, limit: number, signal?: AbortSignal): Promise<NativeSessionSummary[]> {
    if (signal?.aborted) return [];
    const onAbort = () => {
      void this.close(300).catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const { agentCapabilities: caps } = await this.#initialize(8_000);
      if (signal?.aborted || !caps.sessionCapabilities?.list) return [];
      const rawAgent = this.#conn.agent as unknown as {
        request: (method: string, params: JsonObject) => Promise<JsonObject>;
      };
      const res = await withTimeout(
        rawAgent.request("session/list", { cwd }),
        10_000,
        `${this.#config.name} session/list`,
      );
      if (signal?.aborted) return [];
      return arr(res.sessions)
        .slice(0, limit)
        .map((raw) => {
          const item = obj(raw);
          const updated = str(item.updatedAt);
          const parsedTs = updated ? Date.parse(updated) : Number.NaN;
          const cleanTitle = sanitizeNativeTitle(str(item.title));
          return {
            executor: this.executor,
            nativeId: str(item.sessionId),
            title: cleanTitle || str(item.title) || `${this.#config.name} ${str(item.sessionId).slice(0, 8)}`,
            cwd: str(item.cwd) || null,
            updatedAt: Number.isNaN(parsedTs) ? null : parsedTs,
            turnCount: null,
            preview: cleanTitle || str(item.title) || null,
          };
        })
        .filter((s) => Boolean(s.nativeId));
    } catch {
      return [];
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await this.close(500);
    }
  }

  async readHistory(sessionId: string): Promise<NativeHistoryTurn[]> {
    try {
      const { agentCapabilities: caps } = await this.#initialize(8_000);
      if (!caps.loadSession) return [];
      this.#sessionId = sessionId;
      this.#replaying = true;
      this.#replayHistory = [];
      this.#replayTurnHasAssistantActivity = false;
      await withTimeout(
        this.#conn.agent.request("session/load", { sessionId, cwd: this.#options.cwd, mcpServers: [] }),
        30_000,
        `${this.#config.name} session/load`,
      );
      return this.#replayHistory;
    } catch {
      return [];
    } finally {
      this.#replaying = false;
      this.#replayHistory = null;
      this.#replayTurnHasAssistantActivity = false;
      await this.close();
    }
  }

  async open(resumeId: string | null, forkFromId?: string | null, forkOnly = false): Promise<void> {
    const name = this.#config.name;
    try {
      const init = await this.#initialize(30_000);
      const { agentCapabilities: caps } = init;
      const lightweightFork = Boolean(forkFromId && forkOnly);
      const mcpServers: acp.McpServer[] = lightweightFork
        ? []
        : (this.#options.library?.servers ?? []).map(({ name, server }) => {
            if (server.transport === "stdio") {
              return {
                name,
                command: server.command,
                args: server.args,
                env: server.env.map(({ name, variable }) => ({ name, value: requiredVariable(this.#env, variable) })),
              };
            }
            if (server.transport === "sse" && !caps.mcpCapabilities?.sse) {
              throw new AgentError(
                "unsupported",
                `SSE MCP for ${name} is not supported by this version of ${this.#config.name}`,
              );
            }
            if (server.transport === "http" && !caps.mcpCapabilities?.http) {
              throw new AgentError(
                "unsupported",
                `HTTP MCP for ${name} is not supported by this version of ${this.#config.name}`,
              );
            }
            const headers: Array<{ name: string; value: string }> = [];
            for (const h of server.headers ?? []) {
              const val = h.credentialId
                ? requiredVariable(this.#env, vaultEnvVarName(h.credentialId, h.credentialField ?? "apiKey"))
                : h.value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, k: string) => requiredVariable(this.#env, k));
              headers.push({ name: h.name, value: val });
            }
            const bearerVar =
              server.bearerTokenEnv ??
              (server.bearerCredentialId ? vaultEnvVarName(server.bearerCredentialId, "bearerToken") : null);
            if (bearerVar && !headers.some((h) => h.name.toLowerCase() === "authorization")) {
              headers.push({ name: "Authorization", value: `Bearer ${requiredVariable(this.#env, bearerVar)}` });
            }
            return { name, type: server.transport, url: server.url, headers };
          });
      // Antigravity accepts standing instructions natively on session open/reopen via `_meta.antigravity.systemPrompt.append`.
      // Grok Build accepts standing rules on `session/new` via `_meta.rules` and permission mode via `_meta.yoloMode` / `_meta.autoMode`.
      const agyAppendParts: string[] = [];
      if (
        !lightweightFork &&
        this.#config.id === "agy" &&
        init.supportsAntigravitySystemPrompt &&
        this.#options.library
      ) {
        if (this.#options.library.instructions.trim()) agyAppendParts.push(this.#options.library.instructions);
        const skillsManifest = formatGenericAcpSkillsManifest(
          this.#options.library,
          join(this.#options.library.directory, "skills"),
        );
        if (skillsManifest) agyAppendParts.push(skillsManifest);
      }
      const grokMeta: JsonObject = {};
      let grokHasRules = false;
      if (!lightweightFork && this.#config.id === "grok" && init.supportsGrokSessionMeta) {
        if (this.#options.permissionMode === "full") {
          grokMeta.yoloMode = true;
        } else if (this.#options.permissionMode === "auto") {
          grokMeta.yoloMode = false;
          grokMeta.autoMode = true;
        } else {
          grokMeta.yoloMode = false;
          grokMeta.autoMode = false;
        }
        if (!resumeId && !forkFromId && this.#options.library) {
          const grokRulesParts: string[] = [];
          if (this.#options.library.instructions.trim()) grokRulesParts.push(this.#options.library.instructions.trim());
          const skillsManifest = formatGenericAcpSkillsManifest(
            this.#options.library,
            join(this.#options.library.directory, "skills"),
          );
          if (skillsManifest) grokRulesParts.push(skillsManifest);
          if (grokRulesParts.length > 0) {
            grokMeta.rules = grokRulesParts.join("\n\n");
            grokHasRules = true;
          }
        }
      }
      const sessionMeta =
        agyAppendParts.length > 0
          ? { antigravity: { systemPrompt: { append: agyAppendParts.join("\n\n") } } }
          : Object.keys(grokMeta).length > 0
            ? grokMeta
            : undefined;
      this.#usesNativeSystemPrompt = agyAppendParts.length > 0 || grokHasRules;
      // Generic ACP agents without native instruction/skill flags receive a compact one-shot context header on turn 1,
      // and again on resumed sessions when mid-conversation Suite/Profile adoption changed (`promptContextRefreshPending`).
      const needsResumedPromptContext = Boolean(
        resumeId && !forkFromId && this.#options.library?.promptContextRefreshPending,
      );
      this.#pendingPromptContext =
        !this.#usesNativeSystemPrompt &&
        (!resumeId || needsResumedPromptContext) &&
        !forkFromId &&
        this.#config.id !== "opencode" &&
        this.#config.id !== "gemini" &&
        this.#options.library
          ? buildGenericAcpPromptContext(this.#options.library, join(this.#options.library.directory, "skills"))
          : null;
      let modes: acp.SessionModeState | null | undefined;
      let configOptions: acp.SessionConfigOption[] | null | undefined;
      let models: JsonObject = {};
      let responseTitle: string | null = null;
      if (forkFromId) {
        if (!obj(caps.sessionCapabilities).fork) {
          throw new AgentError("unsupported", `${name} does not support forking sessions over ACP`);
        }
        const rawAgent = this.#conn.agent as unknown as {
          request: (method: string, params: JsonObject) => Promise<JsonObject>;
        };
        const result = await withTimeout(
          rawAgent.request("session/fork", {
            sessionId: forkFromId,
            cwd: this.#options.cwd,
            mcpServers,
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          }),
          60_000,
          `${name} session/fork`,
        );
        this.#sessionId = str(result.sessionId);
        if (!this.#sessionId) throw new AgentError("protocol_error", `${name} session fork did not return a sessionId`);
        if (this.#sessionId === forkFromId) {
          throw new AgentError("protocol_error", `${name} session fork returned the same native session ID`);
        }
        modes = result.modes as acp.SessionModeState | undefined;
        configOptions = result.configOptions as acp.SessionConfigOption[] | undefined;
        models = obj(result.models);
        responseTitle = str(result.title) || null;
      } else if (resumeId) {
        if (caps.sessionCapabilities?.resume) {
          const result = await withTimeout(
            this.#conn.agent.request("session/resume", {
              sessionId: resumeId,
              cwd: this.#options.cwd,
              mcpServers,
              ...(sessionMeta ? { _meta: sessionMeta } : {}),
            }),
            60_000,
            `${name} session/resume`,
          );
          ({ modes, configOptions } = result);
          models = obj(obj(result).models);
          responseTitle = str(obj(result).title) || null;
        } else if (caps.loadSession) {
          // session/load replays history as session/update notifications; the Host already has it.
          this.#replaying = true;
          try {
            const result = await withTimeout(
              this.#conn.agent.request("session/load", {
                sessionId: resumeId,
                cwd: this.#options.cwd,
                mcpServers,
                ...(sessionMeta ? { _meta: sessionMeta } : {}),
              }),
              60_000,
              `${name} session/load`,
            );
            ({ modes, configOptions } = result);
            models = obj(obj(result).models);
            responseTitle = str(obj(result).title) || null;
          } finally {
            this.#replaying = false;
          }
        } else {
          throw new AgentError("unsupported", `${name} does not support resuming sessions`);
        }
        this.#sessionId = resumeId;
      } else {
        const result = await withTimeout(
          this.#conn.agent.request("session/new", {
            cwd: this.#options.cwd,
            mcpServers,
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          }),
          60_000,
          `${name} session/new`,
        );
        this.#sessionId = result.sessionId;
        ({ modes, configOptions } = result);
        models = obj(obj(result).models);
        responseTitle = str(obj(result).title) || null;
      }
      this.#core.setNativeId(this.#sessionId);
      if (lightweightFork) {
        return;
      }
      // Snapshot parent transcript seed ceilings synchronously inside `attachParent()`, then let the
      // historical JSONL seed pass complete asynchronously without blocking applyMode/applyModel/TTFT.
      // `#runPollLoop` and `flushBeforeTurnEnd` already await `#seedPromise` before reading children.
      void this.#agySubagents?.attachParent(this.#sessionId, { seedExisting: Boolean(resumeId || forkFromId) });
      const buffered = this.#pendingCommands.get(this.#sessionId);
      this.#pendingCommands.clear();
      if (buffered) this.#publishCommands(buffered);
      const bufferedTitle = this.#pendingTitles.get(this.#sessionId);
      this.#pendingTitles.clear();
      if (bufferedTitle) {
        this.#emitTitle(bufferedTitle, true);
      } else if (responseTitle) {
        this.#emitTitle(responseTitle, false);
      } else if (resumeId && this.#supportsSessionList) {
        void this.#syncTitleFromSessionList(false);
      }
      if (this.#pendingGoals.has(this.#sessionId)) {
        const bufferedGoal = this.#pendingGoals.get(this.#sessionId) ?? null;
        this.#pendingGoals.clear();
        this.#publishGoal(bufferedGoal);
      } else {
        this.#pendingGoals.clear();
      }
      this.#modes = (modes?.availableModes ?? []).map((m) => m.id);
      this.#currentModeId = modes?.currentModeId ?? null;
      this.#configOptions = configOptions ?? [];
      this.#legacyModels = models;
      this.#defaultModel =
        selectConfig(this.#configOptions, "model")?.currentValue ?? (str(models.currentModelId) || null);
      // Serialize `session/set_mode` and `session/set_config_option` / `session/set_model`:
      // ACP agents that mirror mode in `configOptions` or enforce optimistic session revision
      // locks (e.g. Hermes 0.23.x) reject concurrent session mutations with `revision_conflict`.
      await this.#applyMode(this.#options.permissionMode, this.#currentModeId);
      await this.#applyModel(this.#options, false);
    } catch (error) {
      const failure = this.#startError(error, forkFromId ?? resumeId);
      await this.#proc.terminate(1_000);
      if (this.#ownedTempDir) {
        await rm(this.#ownedTempDir, { recursive: true, force: true }).catch(() => {});
      }
      throw failure;
    }
  }

  #startError(error: unknown, resumeId: string | null): AgentError {
    if (error instanceof AgentError) return error;
    const name = this.#config.name;
    if (this.#proc.hasExited || this.#conn.signal.aborted) {
      return transportLost(name, this.#proc.stderrTail(300) || errorMessage(error));
    }
    return buildAcpRequestError(error, {
      executor: this.executor,
      name,
      resumeId,
      ...(this.executor === "agy" ? { startupStderr: this.#proc.stderrTail(2048) } : {}),
      prefix: `${name} failed to start session`,
      fallback: "protocol_error",
    });
  }

  #resolveLiveModeFallback(spec: AcpPermissionLaunchSpec | undefined): string | null {
    const fallback = spec?.liveModeFallback;
    if (!fallback) return null;
    const candidates = typeof fallback === "string" ? [fallback] : fallback;
    return candidates.find((candidate) => this.#modes.includes(candidate)) ?? null;
  }

  #resolveModeTarget(mode: PermissionMode): string | null {
    const spec = this.#config.modes[mode];
    if (spec === undefined) return null;
    const candidates = typeof spec === "string" ? [spec] : spec;
    const matched = candidates.find((candidate) => this.#modes.includes(candidate));
    if (matched !== undefined) return matched;
    if (this.#config.nativeModes?.includes(mode)) return null;
    return candidates[0] ?? null;
  }

  async #applyPermissionConfigOption(mode: PermissionMode): Promise<boolean> {
    const spec = this.#config.permissionConfigOption;
    const rawValue = spec?.values[mode];
    if (!spec || rawValue === undefined) return false;

    if (spec.type === "boolean") {
      if (typeof rawValue !== "boolean") {
        throw new AgentError("unsupported", `${this.#config.name} permission option ${spec.id} requires a boolean`);
      }
      const option = this.#configOptions.find(
        (entry): entry is Extract<acp.SessionConfigOption, { type: "boolean" }> =>
          entry.id === spec.id && entry.type === "boolean",
      );
      if (!option) {
        throw new AgentError("unsupported", `${this.#config.name} does not advertise permission option ${spec.id}`);
      }
      if (option.currentValue === rawValue) return true;
      const result = await this.#conn.agent.request("session/set_config_option", {
        sessionId: this.#sessionId,
        configId: option.id,
        type: "boolean",
        value: rawValue,
      });
      if (
        result.configOptions &&
        !result.configOptions.some(
          (entry) => entry.id === option.id && entry.type === "boolean" && entry.currentValue === rawValue,
        )
      ) {
        throw new AgentError(
          "unsupported",
          `${this.#config.name} did not apply option ${option.name}=${String(rawValue)}`,
        );
      }
      if (result.configOptions) this.#configOptions = result.configOptions;
      return true;
    }

    const option = this.#configOptions.find(
      (entry): entry is SelectConfigOption => entry.id === spec.id && entry.type === "select",
    );
    if (!option) {
      throw new AgentError("unsupported", `${this.#config.name} does not advertise permission option ${spec.id}`);
    }
    const candidates = typeof rawValue === "string" ? [rawValue] : Array.isArray(rawValue) ? rawValue : [];
    const choices = selectChoices(option);
    const target = candidates.find((c) => choices.some((choice) => choice.value === c)) ?? candidates[0];
    if (!target) {
      throw new AgentError("unsupported", `${this.#config.name} cannot express permission mode ${mode}`);
    }
    await this.#setConfig(option, target, "unsupported");
    return true;
  }

  async #applyMode(mode: PermissionMode, current: string | null): Promise<void> {
    const effective = resolveEffectiveAcpPermissionMode(this.#config, mode);
    if (!effective) return;
    const launchSpec = this.#config.launchModes?.[effective];
    const liveFallback = this.#resolveLiveModeFallback(launchSpec);
    if (liveFallback) {
      if (current !== liveFallback) {
        await this.#conn.agent.request("session/set_mode", {
          sessionId: this.#sessionId,
          modeId: liveFallback,
        });
        this.#currentModeId = liveFallback;
      }
      return;
    }
    if (launchSpec && this.#launchedPermissionMode === effective) {
      return;
    }
    if (await this.#applyPermissionConfigOption(effective)) {
      return;
    }
    const target = this.#resolveModeTarget(effective);
    if (target === null) {
      if (this.#config.nativeModes?.includes(effective)) return;
      if (mode === "read-only") return;
      throw new AgentError("unsupported", `${this.#config.name} cannot express permission mode ${mode}`);
    }
    if (target === current) return;
    if (!this.#modes.includes(target)) {
      if (mode === "read-only") {
        // Older CLIs may not advertise a dedicated plan/read-only mode; stay on safest advertised mode.
        const askFallback = this.#resolveModeTarget("ask");
        if (askFallback && this.#modes.includes(askFallback) && askFallback !== current) {
          await this.#conn.agent.request("session/set_mode", { sessionId: this.#sessionId, modeId: askFallback });
          this.#currentModeId = askFallback;
        }
        return;
      }
      throw new AgentError("unsupported", `${this.#config.name} does not offer mode ${target}`);
    }
    await this.#conn.agent.request("session/set_mode", { sessionId: this.#sessionId, modeId: target });
    this.#currentModeId = target;
  }

  async #missingModelCatalogError(targetModel: string): Promise<AgentError> {
    let stderr = this.#proc.stderrTail(300).trim();
    let classified = stderr ? classifyFailure(stderr, "model_unavailable") : "model_unavailable";
    if (classified === "model_unavailable") {
      // `stdout` and `stderr` are separate OS pipes; yield briefly so a diagnostic
      // written right before the `session/new` response can finish draining.
      await this.#proc.waitForStderr(150);
      stderr = this.#proc.stderrTail(300).trim();
      classified = stderr ? classifyFailure(stderr, "model_unavailable") : "model_unavailable";
    }
    const basePrefix = `${this.#config.name} did not return any available models over ACP (cannot select ${targetModel})`;
    if (stderr) {
      if (classified !== "model_unavailable") {
        return buildAgentError(stderr, {
          code: classified,
          prefix: basePrefix,
          detail: stderr,
        });
      }
      return new AgentError(
        "model_unavailable",
        `${basePrefix}; check network connectivity, authentication, or CLI logs`,
        false,
        { detail: stderr },
      );
    }
    return new AgentError(
      "model_unavailable",
      `${basePrefix}; check network connectivity, authentication, or CLI logs`,
    );
  }

  async #applyModel({ model, effort, fast }: ModelSelection, resetEffort: boolean): Promise<void> {
    const option = selectConfig(this.#configOptions, "model");
    const wireModelChoices = option
      ? selectChoices(option)
      : arr(this.#legacyModels.availableModels).map((m) => ({
          value: str(obj(m).modelId),
          name: str(obj(m).name),
        }));
    const previousModel = option?.currentValue ?? str(this.#legacyModels.currentModelId);

    // Map canonical `(model, effort, fast)` onto sibling wire model IDs when the Agent separates
    // thinking (`<base>-thinking`) or Fast tier (`<base>-fast` / `<base>-highspeed`) as sibling models.
    let targetWireModel = model;
    let thinkingSiblingHandled = false;
    let fastSiblingHandled = false;
    if (model) {
      const thinkingSibling = findThinkingSiblingModelId(wireModelChoices, model);
      if (thinkingSibling && effort !== null) {
        const canonical = canonicalizeEffort(effort);
        if (canonical === "on" || canonical === "off") {
          targetWireModel = canonical === "on" ? thinkingSibling : model;
          thinkingSiblingHandled = true;
        }
      }
      if (!thinkingSiblingHandled) {
        const fastSibling = findFastSiblingModelId(wireModelChoices, model);
        if (fastSibling) {
          const sameModelHasDedicatedFast = model === previousModel && Boolean(findFastConfig(this.#configOptions));
          if (!sameModelHasDedicatedFast) {
            targetWireModel = fast === true ? fastSibling : model;
            fastSiblingHandled = true;
          }
        }
      }
    }

    if (targetWireModel) {
      if (option) {
        await this.#setConfig(option, targetWireModel, "model_unavailable");
      } else if (previousModel !== targetWireModel) {
        if (Array.isArray(this.#legacyModels.availableModels)) {
          const ids = arr(this.#legacyModels.availableModels).map((m) => str(obj(m).modelId));
          if (ids.length === 0) {
            throw await this.#missingModelCatalogError(targetWireModel);
          }
          if (!ids.includes(targetWireModel))
            throw new AgentError("model_unavailable", `${this.#config.name} does not offer model ${targetWireModel}`);
          await this.#conn.agent.request("session/set_model", {
            sessionId: this.#sessionId,
            modelId: targetWireModel,
          });
          this.#legacyModels = { ...this.#legacyModels, currentModelId: targetWireModel };
        } else if (!this.#config.sessionOnlyModel) {
          if (this.#config.modelCatalog) {
            throw await this.#missingModelCatalogError(targetWireModel);
          }
          throw new AgentError("model_unavailable", `${this.#config.name} does not support model selection over ACP`);
        }
      }
    }

    const modelSwitched = Boolean(targetWireModel && targetWireModel !== previousModel);
    const thinking = findThoughtConfig(this.#configOptions);
    const extractedThought = thinking ? extractThoughtLevelOptions([thinking]) : null;
    if (!resetEffort || modelSwitched) {
      this.#defaultEffort = extractedThought?.defaultEffort ?? null;
    }

    const thoughtHasFast = Boolean(thinking && thinking.type === "select" && thoughtOptionHasFastVariants(thinking));
    let targetEffort = effort ?? (resetEffort ? this.#defaultEffort : null);
    if (targetEffort === null && thoughtHasFast && fast !== undefined && extractedThought) {
      targetEffort = extractedThought.defaultEffort;
    }

    if (targetEffort !== null) {
      if (!thinking) {
        if (!thinkingSiblingHandled) {
          throw new AgentError("unsupported", `${this.#config.name} does not support reasoning effort over ACP`);
        }
      } else if (thinking.type === "boolean") {
        await this.#setBooleanConfig(thinking, canonicalizeEffort(targetEffort) !== "off", "unsupported");
      } else {
        await this.#setConfig(
          thinking,
          nativeEffortValue(thinking, targetEffort, thoughtHasFast ? fast : undefined),
          "unsupported",
        );
      }
    }

    if (fast !== undefined && !fastSiblingHandled && !thoughtHasFast) {
      const fastBinding = findFastConfig(this.#configOptions);
      if (fastBinding) {
        const targetFastValue = fast ? fastBinding.fastValue : fastBinding.standardValue;
        if (fastBinding.option.type === "boolean") {
          await this.#setBooleanConfig(fastBinding.option, Boolean(targetFastValue), "unsupported");
        } else {
          await this.#setConfig(fastBinding.option, String(targetFastValue), "unsupported");
        }
      }
    }
  }

  async #setBooleanConfig(
    option: BooleanConfigOption,
    value: boolean,
    code: "model_unavailable" | "unsupported",
  ): Promise<void> {
    if (option.currentValue === value) return;
    const result = await this.#conn.agent.request("session/set_config_option", {
      sessionId: this.#sessionId,
      configId: option.id,
      type: "boolean",
      value,
    });
    if (
      result.configOptions &&
      !result.configOptions.some(
        (entry) => entry.id === option.id && entry.type === "boolean" && entry.currentValue === value,
      )
    ) {
      throw new AgentError(code, `${this.#config.name} did not apply option ${option.name}=${String(value)}`);
    }
    if (result.configOptions) this.#configOptions = result.configOptions;
  }

  async #setConfig(
    option: SelectConfigOption,
    value: string,
    code: "model_unavailable" | "unsupported",
  ): Promise<void> {
    if (option.currentValue === value) return;
    const available = selectChoices(option).some((entry) => entry.value === value);
    if (!available) throw new AgentError(code, `${this.#config.name} does not offer option ${option.name}=${value}`);
    const result = await this.#conn.agent.request("session/set_config_option", {
      sessionId: this.#sessionId,
      configId: option.id,
      value,
    });
    if (!result.configOptions?.some((entry) => entry.id === option.id && entry.currentValue === value)) {
      throw new AgentError(code, `${this.#config.name} did not apply option ${option.name}=${value}`);
    }
    this.#configOptions = result.configOptions;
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
    if (this.#compacting) throw new AgentError("invalid_request", "Context compaction is still in progress");
    this.#clearTitleSync();
    this.#core.beginTurn();
    this.#cancelling = false;
    this.#agyTurnFailure = null;
    this.#lastNoticeFailure = null;
    this.#turnContextUsed = null;
    this.#turnUsageCostUsd = null;
    this.#grokTurnUsage = null;
    this.#turn++;
    this.#startedTools.clear();
    this.#toolMeta.clear();
    const turn = this.#turn;
    const blocks: acp.ContentBlock[] = [];
    const fallbackImages: string[] = [];
    const attachments = input.attachments ?? [];
    const images = attachments.filter(isImageAttachment);
    if (images.length) {
      const encoded = this.#supportsImages ? await Promise.all(images.map(readImageBase64)) : [];
      for (const [index, att] of images.entries()) {
        const img = encoded[index];
        if (img) blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
        else if (att.filePath) fallbackImages.push(`[Attached image: ${att.filePath}]`);
      }
    }
    if (this.#cancelling || turn !== this.#turn) {
      this.#core.endTurn("interrupted", null, { undelivered: true });
      return;
    }
    const baseText = formatPromptText({ text: input.text, mentions: input.mentions });
    const composed = composeTurnText(baseText, input.attachments);
    // A leading slash is the native dispatch token, even if the catalog has
    // not arrived yet. Keep pending instructions for the next ordinary prompt.
    const isCommand = /^\/[^\s/]+(?:\s|$)/u.test(baseText);
    const pendingContext = isCommand ? null : this.#pendingPromptContext;
    if (!isCommand) this.#pendingPromptContext = null;
    const text = [pendingContext, composed, ...fallbackImages].filter(Boolean).join("\n\n");
    const promptBlocks: acp.ContentBlock[] = text ? [{ type: "text", text }, ...blocks] : blocks;
    if (promptBlocks.length === 0) promptBlocks.push({ type: "text", text: "" });
    const prompt = this.#conn.agent.request("session/prompt", {
      sessionId: this.#sessionId,
      prompt: promptBlocks,
    });
    // ACP has no separate acceptance ack: the prompt request settles when the turn ends.
    prompt.then(
      (result) => void this.#promptSettled(turn, result),
      (error: unknown) => void this.#promptFailed(turn, error),
    );
  }

  async compact(instructions?: string): Promise<void> {
    if (!(this.#offersCompact ?? this.#config.supportsCompactSlash)) {
      throw new AgentError("unsupported", `${this.#config.name} does not support context compaction`);
    }
    if (this.#core.turnActive || this.#compacting) {
      throw new AgentError("invalid_request", "Agent is busy; wait for the current turn or compaction to finish");
    }
    if (!this.#sessionId || this.#proc.hasExited || this.#conn.signal.aborted || this.#core.closing) {
      throw transportLost(this.#config.name, `${this.#config.name} session is closed`);
    }
    const trimmed = instructions?.trim() || null;
    const commandText = trimmed ? `/compact ${trimmed}` : "/compact";
    const state = {
      pendingId: null as string | null,
      completed: false,
      tokensBefore: this.#lastContextUsed,
      tokensAfter: null as number | null,
      textParts: [] as string[],
      failure: null as AgentError | null,
    };
    this.#compacting = state;
    try {
      const result = await withTimeout(
        this.#conn.agent.request("session/prompt", {
          sessionId: this.#sessionId,
          prompt: [{ type: "text", text: commandText }],
        }),
        120_000,
        `${this.#config.name} compact`,
      );
      const stopReason = result.stopReason as string;
      const rawResult = obj(result);
      const text = state.textParts.join("").trim();
      if (state.failure) throw state.failure;
      if (stopReason === "cancelled") {
        throw new AgentError("internal", `${this.#config.name} context compaction was cancelled`);
      }
      if (stopReason === "refusal" || stopReason === "error") {
        const metaError = rawResult.error ?? obj(rawResult._meta).error ?? obj(rawResult._meta).errorMessage;
        throw buildAgentError(metaError ?? (text || `${this.#config.name} failed to compact context`), {
          fallback: "internal",
          defaultMessage: `${this.#config.name} failed to compact context`,
        });
      }
      if (
        !state.completed &&
        text &&
        /nothing to compact|too short|not enough|cannot compact|no messages|no conversation|nothing to summarize/i.test(
          text,
        )
      ) {
        throw new AgentError("invalid_request", text);
      }
      if (!state.completed) {
        // Some slash implementations emit only usage_update. A normal prompt
        // response alone can also be a refusal or a command usage message.
        if (
          state.pendingId ||
          state.tokensAfter === null ||
          state.tokensBefore === null ||
          state.tokensAfter >= state.tokensBefore ||
          stopReason !== "end_turn"
        ) {
          throw new AgentError("protocol_error", `${this.#config.name} did not confirm context compaction`);
        }
        this.#recordCompaction(compactSubagentSummary(text), state.tokensBefore, state.tokensAfter);
      }
    } catch (error) {
      if (error instanceof AgentError) throw error;
      if (this.#proc.hasExited || this.#conn.signal.aborted) {
        throw transportLost(this.#config.name, this.#proc.stderrTail(300) || errorMessage(error));
      }
      throw buildAcpRequestError(error, {
        executor: this.executor,
        name: this.#config.name,
        activeSessionId: this.#sessionId,
        fallback: "internal",
      });
    } finally {
      if (this.#compacting === state) this.#compacting = null;
    }
  }

  #recordNativeGoal(sessionId: string, goal: NativeGoal | null): void {
    if (!this.#sessionId || this.#replaying) {
      this.#pendingGoals.set(sessionId, goal);
      return;
    }
    if (sessionId !== this.#sessionId) return;
    this.#publishGoal(goal);
  }

  #publishGoal(goal: NativeGoal | null): void {
    if (this.#core.closing || !this.#sessionId) return;
    const serialized = JSON.stringify(goal);
    if (this.#lastGoalJson === serialized) return;
    this.#lastGoalJson = serialized;
    this.#goal = goal;
    this.#core.emit({ type: "goal.updated", nativeId: this.#sessionId, goal });
  }

  async updateGoal(action: NativeGoalAction): Promise<NativeGoal | null> {
    if (!this.#config.supportsGoalState) {
      throw new AgentError("unsupported", `${this.#config.name} does not support native goal controls`);
    }
    if (!this.#sessionId || this.#proc.hasExited || this.#conn.signal.aborted) {
      throw transportLost(this.#config.name, `${this.#config.name} session is closed`);
    }
    const cmdText = acpGoalCommandForAction(this.executor, action);
    if (!cmdText) {
      throw new AgentError("unsupported", `${this.#config.name} does not support this goal action`);
    }
    if (this.#updatingGoal || this.#compacting || (this.#core.turnActive && this.executor !== "codebuddy")) {
      throw new AgentError(
        "invalid_request",
        `Wait for the current ${this.#config.name} turn to finish before updating the goal`,
      );
    }
    if (action.kind === "resume" && !this.#core.turnActive) {
      const nativeTurnId = `acp-goal-${++this.#goalResumeSeq}`;
      const sessionId = this.#sessionId;
      this.#core.beginTurn();
      this.#core.emit({ type: "turn.nativeAnchor", nativeTurnId, goalContinuation: true });
      this.#updatingGoal = true;
      void this.#conn.agent
        .request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: cmdText }],
        })
        .then(
          (result) => {
            const rawMeta = obj(obj(result)._meta);
            if (this.executor === "devin") {
              const parsed = parseDevinGoalMeta(rawMeta, sessionId, this.#goal ?? null);
              if (parsed !== undefined) this.#publishGoal(parsed);
            }
            if (this.#core.turnActive) {
              const stopReason = str(obj(result).stopReason);
              this.#core.endTurn(stopReason === "cancelled" ? "interrupted" : "completed");
            }
          },
          (error) => {
            if (!this.#core.turnActive) return;
            if (this.#proc.hasExited || this.#conn.signal.aborted) {
              this.#core.failTurn(transportLost(this.#config.name, this.#proc.stderrTail(300) || errorMessage(error)));
              return;
            }
            this.#core.failTurn(
              buildAcpRequestError(error, {
                executor: this.executor,
                name: this.#config.name,
                activeSessionId: sessionId,
                fallback: "internal",
              }),
            );
          },
        )
        .finally(() => {
          this.#updatingGoal = false;
        });
      return this.#goal ?? null;
    }
    this.#updatingGoal = true;
    try {
      const result = await withTimeout(
        this.#conn.agent.request("session/prompt", {
          sessionId: this.#sessionId,
          prompt: [{ type: "text", text: cmdText }],
        }),
        60_000,
        `${this.#config.name} goal ${action.kind}`,
      );
      const rawMeta = obj(obj(result)._meta);
      if (this.executor === "devin") {
        const parsed = parseDevinGoalMeta(rawMeta, this.#sessionId, this.#goal ?? null);
        if (parsed !== undefined) this.#publishGoal(parsed);
      }
      return this.#goal ?? null;
    } catch (error) {
      if (error instanceof AgentError) throw error;
      if (this.#proc.hasExited || this.#conn.signal.aborted) {
        throw transportLost(this.#config.name, this.#proc.stderrTail(300) || errorMessage(error));
      }
      throw buildAcpRequestError(error, {
        executor: this.executor,
        name: this.#config.name,
        activeSessionId: this.#sessionId,
        fallback: "internal",
      });
    } finally {
      this.#updatingGoal = false;
    }
  }

  async #promptSettled(turn: number, result: acp.PromptResponse) {
    if (turn !== this.#turn || this.#core.closing) return;
    const stopReason = result.stopReason as string;
    const fallbackStatus: "completed" | "failed" | "interrupted" =
      stopReason === "cancelled"
        ? "interrupted"
        : stopReason === "refusal" || stopReason === "error"
          ? "failed"
          : "completed";
    if (this.#agySubagents?.hasActiveWork()) {
      await this.#agySubagents.flushBeforeTurnEnd({ stopReason: fallbackStatus });
      if (turn !== this.#turn || this.#core.closing) return;
    }
    this.#closeAllSegments();
    const rawResult = obj(result);
    if (this.executor === "devin" && this.#sessionId) {
      const parsedDevinGoal = parseDevinGoalMeta(obj(rawResult._meta), this.#sessionId, this.#goal ?? null);
      if (parsedDevinGoal !== undefined) this.#publishGoal(parsedDevinGoal);
    }
    const promptUsage =
      normalizeAcpPromptUsage(rawResult.usage ?? obj(rawResult._meta).usage, this.executor) ?? this.#grokTurnUsage;
    this.#grokTurnUsage = null;
    if (promptUsage) {
      const costUsd = promptUsage.costUsd ?? this.#turnUsageCostUsd;
      const contextTokens =
        this.#turnContextUsed !== null && this.#turnContextUsed > 0
          ? this.#turnContextUsed
          : this.#lastContextUsed !== null && this.#lastContextUsed > 0
            ? this.#lastContextUsed
            : null;
      this.#core.emit({
        type: "usage",
        scope: "turn",
        inputTokens: promptUsage.inputTokens,
        outputTokens: promptUsage.outputTokens,
        ...(promptUsage.cacheReadTokens > 0 ? { cacheReadTokens: promptUsage.cacheReadTokens } : {}),
        ...(promptUsage.cacheWriteTokens > 0 ? { cacheWriteTokens: promptUsage.cacheWriteTokens } : {}),
        ...(promptUsage.reasoningTokens > 0 ? { reasoningTokens: promptUsage.reasoningTokens } : {}),
        ...(contextTokens !== null ? { contextTokens } : {}),
        contextWindow: this.#lastContextWindow,
        ...(costUsd !== null ? { costUsd } : {}),
      });
    }
    this.#finalizeActiveToolSubagents(fallbackStatus);
    const agyFailure = this.#agyTurnFailure;
    const noticeFailure = this.#lastNoticeFailure;
    this.#agyTurnFailure = null;
    this.#lastNoticeFailure = null;
    if (stopReason !== "cancelled" && agyFailure) {
      return this.#core.failTurn(agyFailure);
    }
    const metaError = rawResult.error ?? obj(rawResult._meta).error ?? obj(rawResult._meta).errorMessage;
    switch (stopReason) {
      case "cancelled":
        return this.#core.endTurn("interrupted");
      case "refusal": {
        const refusalPayload = metaError ?? `${this.#config.name} refused to fulfill this request`;
        return this.#core.failTurn(
          buildAgentError(refusalPayload, {
            code: "content_filtered",
            nativeCode: "refusal",
            defaultMessage: `${this.#config.name} refused to fulfill this request`,
          }),
        );
      }
      case "error": {
        if (metaError !== undefined && metaError !== null) {
          return this.#core.failTurn(
            buildAgentError(metaError, {
              fallback: "internal",
              defaultMessage: `${this.#config.name} turn failed`,
              nativeCode: "stopReason:error",
            }),
          );
        }
        if (noticeFailure) {
          return this.#core.failTurn(noticeFailure);
        }
        return this.#core.failTurn(
          new AgentError("internal", `${this.#config.name} turn ended with an error`, true, {
            nativeCode: "stopReason:error",
          }),
        );
      }
      case "max_tokens":
      case "max_turn_requests":
        this.#core.endTurn("completed", stopReason);
        this.#schedulePostTurnTitleSync();
        return;
      default:
        this.#core.endTurn("completed");
        this.#schedulePostTurnTitleSync();
        return;
    }
  }

  #clearTitleSync(): void {
    this.#titleSyncSeq += 1;
    if (this.#titleSyncTimer) {
      clearTimeout(this.#titleSyncTimer);
      this.#titleSyncTimer = null;
    }
  }

  #emitTitle(raw: unknown, isLivePush: boolean): boolean {
    const title = sanitizeNativeTitle(typeof raw === "string" ? raw : null);
    if (!title) return false;
    if (isLivePush) {
      this.#receivedLiveTitle = true;
      this.#clearTitleSync();
    }
    if (title !== this.#lastTitle) {
      this.#lastTitle = title;
      this.#core.emit({ type: "session.title", title, source: "native" });
    }
    return true;
  }

  #schedulePostTurnTitleSync(): void {
    if (
      this.#turn !== 1 ||
      !this.#supportsSessionList ||
      this.#receivedLiveTitle ||
      this.#core.closing ||
      this.#proc.hasExited
    ) {
      return;
    }
    void this.#syncTitleFromSessionList(true);
  }

  async #syncTitleFromSessionList(allowRetry: boolean): Promise<void> {
    if (
      !this.#supportsSessionList ||
      !this.#sessionId ||
      this.#receivedLiveTitle ||
      this.#core.closing ||
      this.#proc.hasExited
    ) {
      return;
    }
    const seq = ++this.#titleSyncSeq;
    const rawAgent = this.#conn.agent as unknown as {
      request: (method: string, params: JsonObject) => Promise<JsonObject>;
    };
    try {
      const res = await withTimeout(
        rawAgent.request("session/list", { cwd: this.#options.cwd }),
        4_000,
        `${this.#config.name} session/list title sync`,
      );
      if (seq !== this.#titleSyncSeq || this.#core.closing || this.#receivedLiveTitle) return;
      const found = arr(res.sessions).find((raw) => str(obj(raw).sessionId) === this.#sessionId);
      if (found && this.#emitTitle(obj(found).title, false)) {
        return;
      }
    } catch {
      // Non-fatal: failure listing sessions for title sync must never disturb an active session.
    }
    if (
      allowRetry &&
      seq === this.#titleSyncSeq &&
      !this.#receivedLiveTitle &&
      !this.#core.closing &&
      !this.#proc.hasExited
    ) {
      this.#titleSyncTimer = setTimeout(() => {
        this.#titleSyncTimer = null;
        if (seq !== this.#titleSyncSeq) return;
        void this.#syncTitleFromSessionList(false);
      }, ACP_TITLE_SYNC_RETRY_MS);
      this.#titleSyncTimer.unref?.();
    }
  }

  async #promptFailed(turn: number, error: unknown) {
    // The connection close path reports transport_lost even if the child is still alive.
    if (turn !== this.#turn || this.#proc.hasExited || this.#conn.signal.aborted || this.#core.closing) return;
    const isCancelled = error instanceof RequestError && error.code === RPC_REQUEST_CANCELLED;
    if (this.#agySubagents?.hasActiveWork()) {
      await this.#agySubagents.flushBeforeTurnEnd({ stopReason: isCancelled ? "interrupted" : "failed" });
      if (turn !== this.#turn || this.#proc.hasExited || this.#conn.signal.aborted || this.#core.closing) return;
    }
    this.#closeAllSegments();
    this.#finalizeActiveToolSubagents(isCancelled ? "interrupted" : "failed");
    this.#agyTurnFailure = null;
    this.#lastNoticeFailure = null;
    if (isCancelled || this.#cancelling) {
      this.#cancelling = false;
      return this.#core.endTurn("interrupted");
    }
    return this.#core.failTurn(
      buildAcpRequestError(error, {
        executor: this.executor,
        name: this.#config.name,
        activeSessionId: this.#sessionId,
        fallback: "internal",
      }),
    );
  }

  async cancel(): Promise<void> {
    if (!this.#core.turnActive) return;
    this.#cancelling = true;
    // Queue the native stop before unblocking the Agent's pending permission handlers.
    const notification = this.#conn.agent.notify("session/cancel", { sessionId: this.#sessionId });
    this.#core.withdrawRequests();
    await notification;
  }

  async setPermissionMode(mode: PermissionMode): Promise<boolean> {
    if (!this.#capabilities.permissionModes.includes(mode)) {
      throw new AgentError("unsupported", `${this.#config.name} cannot express permission mode ${mode}`);
    }
    const effective = resolveEffectiveAcpPermissionMode(this.#config, mode);
    if (!effective) return true;
    const targetLaunchSpec = this.#config.launchModes?.[effective];
    if (targetLaunchSpec && this.#launchedPermissionMode !== effective) {
      const canUseLiveFallback = Boolean(
        !this.#launchedWithLaunchMode && this.#resolveLiveModeFallback(targetLaunchSpec),
      );
      if (!canUseLiveFallback) {
        // Applying mode-specific launch arguments/environment requires resuming the session in a fresh process.
        return false;
      }
    }
    if (this.#launchedWithLaunchMode && this.#launchedPermissionMode !== effective) {
      // Leaving a mode-specific launch configuration requires resuming the session in a fresh process.
      return false;
    }
    try {
      await this.#applyMode(mode, this.#currentModeId);
      return true;
    } catch (error) {
      if (this.#proc.hasExited || this.#conn.signal.aborted) {
        throw transportLost(this.#config.name, this.#proc.stderrTail(300) || errorMessage(error));
      }
      throw buildAcpRequestError(error, {
        executor: this.executor,
        name: this.#config.name,
        activeSessionId: this.#sessionId,
        fallback: "protocol_error",
      });
    }
  }

  async configureModel(selection: ModelSelection, previous: ModelSelection): Promise<boolean> {
    if (!selection.model && previous.model && !this.#defaultModel) return false;
    try {
      await this.#applyModel({ ...selection, model: selection.model ?? this.#defaultModel }, true);
      return true;
    } catch (error) {
      if (this.#proc.hasExited || this.#conn.signal.aborted) {
        throw transportLost(this.#config.name, this.#proc.stderrTail(300) || errorMessage(error));
      }
      throw buildAcpRequestError(error, {
        executor: this.executor,
        name: this.#config.name,
        activeSessionId: this.#sessionId,
        fallback: "protocol_error",
      });
    }
  }

  async setTitle(title: string): Promise<boolean> {
    const clean = title.trim();
    if (!clean || !this.#sessionId) return false;
    if (!this.#supportsDevinSessionRename) return false;
    const rawAgent = this.#conn.agent as unknown as {
      request: (method: string, params: JsonObject) => Promise<JsonObject>;
    };
    try {
      await withTimeout(
        rawAgent.request("_cognition.ai/session/rename", { sessionId: this.#sessionId, title: clean }),
        10_000,
        `${this.#config.name} session rename`,
      );
      this.#lastTitle = clean;
      this.#receivedLiveTitle = true;
      this.#clearTitleSync();
      return true;
    } catch (error) {
      if (this.#proc.hasExited || this.#conn.signal.aborted)
        throw transportLost(this.#config.name, errorMessage(error));
      throw new AgentError("protocol_error", `${this.#config.name} rejected session rename: ${errorMessage(error)}`);
    }
  }

  async answer(requestId: string, answer: RequestAnswer): Promise<void> {
    const pending = this.#core.pending.get(requestId);
    if (!pending) throw new AgentError("protocol_error", `No pending request ${requestId}`);
    if (pending.kind === "elicitation") {
      if (answer.kind !== "question") throw new AgentError("protocol_error", "This request requires a question answer");
      if (pending.mode === "url" || pending.fields.length === 0) {
        const confirmed = answer.answers.confirm?.[0];
        if (confirmed !== "accept" && confirmed !== "decline") {
          throw new AgentError("protocol_error", "This request requires confirmation");
        }
        this.#core.pending.delete(requestId);
        pending.resolve(
          confirmed === "decline"
            ? { action: "decline" }
            : pending.mode === "url"
              ? { action: "accept" }
              : { action: "accept", content: {} },
        );
        return;
      }
      const content = buildElicitationContent(pending.fields, answer.answers);
      this.#core.pending.delete(requestId);
      const hasFieldAnswer = (f: ElicitationFieldMeta) =>
        f.key in content || Boolean(f.otherKey && f.otherKey in content);
      const missingRequired = pending.fields.some((f) => f.required && !hasFieldAnswer(f));
      if (missingRequired) {
        pending.resolve({ action: "decline" });
        return;
      }
      if (Object.keys(content).length > 0 || pending.fields.every((f) => !f.required)) {
        pending.resolve({ action: "accept", content });
        return;
      }
      pending.resolve({ action: "decline" });
      return;
    }
    if (pending.kind === "interaction") {
      if (answer.kind !== "question") throw new AgentError("protocol_error", "This request requires a question answer");
      const picked = answer.answers[pending.questionId]?.[0];
      const chosenId = picked === undefined ? undefined : (pending.labelToOptionId.get(picked) ?? picked);
      if (!chosenId || !pending.optionIds.has(chosenId)) {
        throw new AgentError("protocol_error", `${this.#config.name} requires selecting one offered option`);
      }
      this.#core.pending.delete(requestId);
      pending.resolve({ outcome: { outcome: "selected", optionId: chosenId } });
      return;
    }
    if (answer.kind !== "permission")
      throw new AgentError("protocol_error", "This request requires a permission option");
    if (!pending.optionIds.has(answer.optionId)) {
      throw new AgentError("protocol_error", `${this.#config.name} does not offer option ${answer.optionId}`);
    }
    this.#core.pending.delete(requestId);
    pending.resolve({ outcome: { outcome: "selected", optionId: answer.optionId } });
  }

  async forkSession(ref: NativeRef, opts: { cwd: string }): Promise<NativeRef> {
    const name = this.#config.name;
    if (!this.#supportsFork) {
      throw new AgentError("unsupported", `${name} does not support forking sessions over ACP`);
    }
    if (this.#core.closing || this.#proc.hasExited || this.#conn.signal.aborted) {
      throw transportLost(name, this.#proc.stderrTail(300) || "ACP session is closed");
    }
    try {
      const rawAgent = this.#conn.agent as unknown as {
        request: (method: string, params: JsonObject) => Promise<JsonObject>;
      };
      const result = await withTimeout(
        rawAgent.request("session/fork", {
          sessionId: ref.nativeId,
          cwd: opts.cwd,
          mcpServers: [],
        }),
        60_000,
        `${name} session/fork`,
      );
      const forkedId = str(result.sessionId);
      if (!forkedId) throw new AgentError("protocol_error", `${name} session fork did not return a sessionId`);
      if (forkedId === ref.nativeId) {
        throw new AgentError("protocol_error", `${name} session fork returned the same native session ID`);
      }
      return { executor: this.executor, nativeId: forkedId };
    } catch (error) {
      throw this.#startError(error, ref.nativeId);
    }
  }

  async close(graceMs = 2_000): Promise<void> {
    this.#clearTitleSync();
    this.#agySubagents?.dispose();
    this.#core.closing = true;
    this.#core.withdrawRequests();
    this.#core.queue.releaseProducer();
    try {
      await this.#proc.terminate(graceMs);
    } finally {
      if (this.#ownedTempDir) {
        await rm(this.#ownedTempDir, { recursive: true, force: true }).catch(() => {});
      }
      this.#core.queue.end();
    }
  }

  // ── Agent → client ──

  #onPermission(params: acp.RequestPermissionRequest, signal: AbortSignal): Promise<acp.RequestPermissionResponse> {
    if (
      (params.sessionId !== this.#sessionId && !this.#subagents.get(params.sessionId)?.active) ||
      !this.#core.turnActive ||
      this.#core.closing ||
      this.#cancelling ||
      signal.aborted
    ) {
      return Promise.resolve(cancelledPermission);
    }
    const subagentId = params.sessionId === this.#sessionId ? null : params.sessionId;
    this.#closeSegment(subagentId);
    const requestId = randomUUID();
    const tool = params.toolCall;
    // Antigravity and the Hermes clarify fallback use permission envelopes for user choices.
    const interaction =
      (this.executor === "agy" && tool.toolCallId?.startsWith("interaction_")) ||
      (this.#hermesGateway &&
        tool.toolCallId?.startsWith("clarify-") &&
        typeof obj(tool.rawInput).question === "string");
    if (interaction && params.options.length > 0) {
      const questionId = tool.toolCallId;
      const optionIds = new Set<string>();
      const labelToOptionId = new Map<string, string>();
      const options = params.options.map((o) => {
        const label = o.name || defaultPermissionOptionLabel(o.kind) || o.optionId;
        optionIds.add(o.optionId);
        if (!labelToOptionId.has(label)) labelToOptionId.set(label, o.optionId);
        return { label, description: null };
      });
      return new Promise((resolve) => {
        const onAbort = () => this.#core.withdraw(requestId);
        this.#core.pending.set(requestId, {
          kind: "interaction",
          questionId,
          optionIds,
          labelToOptionId,
          resolve: (response) => {
            signal.removeEventListener("abort", onAbort);
            resolve(response);
          },
        });
        signal.addEventListener("abort", onAbort, { once: true });
        this.#core.emit({
          type: "question.requested",
          requestId,
          ...(subagentId ? { subagentId } : {}),
          questions: [
            {
              id: questionId,
              header: null,
              prompt: tool.title || "Question",
              options,
              multiSelect: false,
              allowOther: false,
              fieldKind: "choice",
              required: true,
            },
          ],
        });
      });
    }
    const cached = tool.toolCallId ? this.#toolMeta.get(tool.toolCallId) : undefined;
    const raw = tool.rawInput !== undefined && tool.rawInput !== null ? tool.rawInput : cached?.rawInput;
    const title = tool.title || cached?.title || this.#config.name;
    const baseDetail =
      raw === undefined || raw === null ? null : typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
    const agyWarning = this.executor === "agy" ? extractAgySecurityWarning(params.options) : null;
    const detail = agyWarning
      ? baseDetail
        ? `Warning: ${agyWarning}\n\n${baseDetail}`
        : `Warning: ${agyWarning}`
      : baseDetail;
    const toolKind = normalizeApprovalToolKind(tool.kind ?? cached?.kind, tool.name ?? cached?.name);
    const command = extractApprovalCommand(raw);
    const cwd = extractApprovalCwd(raw) ?? this.#options.cwd ?? null;
    const paths = extractApprovalPaths(tool.locations, tool.content, raw, cached?.locations);
    const baseRiskView = buildApprovalRiskView({
      title,
      detail,
      toolKind,
      command,
      cwd,
      paths,
      rawPayload: raw,
    });
    const riskView = agyWarning
      ? {
          ...baseRiskView,
          riskTier: "high_risk" as const,
          technicalDetail: baseRiskView.technicalDetail
            ? `Warning: ${agyWarning}\n\n${baseRiskView.technicalDetail}`
            : `Warning: ${agyWarning}`,
        }
      : baseRiskView;
    return new Promise((resolve) => {
      const onAbort = () => this.#core.withdraw(requestId);
      this.#core.pending.set(requestId, {
        kind: "permission",
        optionIds: new Set(params.options.map((option) => option.optionId)),
        resolve: (response) => {
          signal.removeEventListener("abort", onAbort);
          resolve(response);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      this.#core.emit({
        type: "permission.requested",
        requestId,
        toolCallId: tool.toolCallId || null,
        title,
        detail,
        options: params.options.map((o) => ({
          id: o.optionId,
          label: o.name || defaultPermissionOptionLabel(o.kind),
          kind: o.kind,
        })),
        riskView,
        ...(subagentId ? { subagentId } : {}),
      });
    });
  }

  #onElicitation(params: JsonObject, signal: AbortSignal): Promise<JsonObject> {
    const reqSessionId = str(params.sessionId);
    if (
      !this.#core.turnActive ||
      this.#core.closing ||
      this.#cancelling ||
      signal.aborted ||
      !reqSessionId ||
      (reqSessionId !== this.#sessionId && !this.#subagents.get(reqSessionId)?.active) ||
      (params.mode !== "form" && params.mode !== "url")
    )
      return Promise.resolve({ action: "cancel" });
    const subagentId = reqSessionId === this.#sessionId ? null : reqSessionId;
    this.#closeSegment(subagentId);
    const requestId = randomUUID();
    const mode = str(params.mode) === "url" ? "url" : "form";
    const elicitationId = str(params.elicitationId) || null;
    const message = str(params.message) || `${this.#config.name} requested input`;
    let fields: Array<ElicitationFieldMeta & { required: boolean }> = [];
    const questions: QuestionSpec[] = [];

    if (mode === "url") {
      questions.push({
        id: "confirm",
        header: null,
        prompt: message,
        options: [
          { label: "accept", description: "Completed in browser" },
          { label: "decline", description: "Cancel" },
        ],
        multiSelect: false,
        allowOther: false,
        fieldKind: "url",
        url: str(params.url) || null,
        required: true,
      });
    } else {
      const schema = obj(params.requestedSchema);
      const requiredKeys = new Set(arr(schema.required).map(str));
      const parsed = parseElicitationForm(schema, {
        header: str(schema.title).trim() || null,
        message,
      });
      fields = parsed.fields.map((field) => ({
        ...field,
        required: requiredKeys.has(field.key),
      }));
      questions.push(...parsed.questions);
      if (questions.length === 0) {
        questions.push({
          id: "confirm",
          header: str(schema.title).trim() || null,
          prompt: message,
          options: [
            { label: "accept", description: null },
            { label: "decline", description: null },
          ],
          multiSelect: false,
          allowOther: false,
          fieldKind: "choice",
          required: true,
        });
      }
    }

    return new Promise((resolve) => {
      const onAbort = () => this.#core.withdraw(requestId);
      this.#core.pending.set(requestId, {
        kind: "elicitation",
        mode,
        elicitationId,
        fields,
        resolve: (response) => {
          signal.removeEventListener("abort", onAbort);
          resolve(response);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      this.#core.emit({
        type: "question.requested",
        requestId,
        questions,
        ...(subagentId ? { subagentId } : {}),
      });
    });
  }

  #onElicitationComplete(params: acp.CompleteElicitationNotification): void {
    const elicitationId = str(obj(params).elicitationId);
    if (!elicitationId) return;
    for (const [requestId, pending] of [...this.#core.pending.entries()]) {
      if (pending.kind === "elicitation" && pending.mode === "url" && pending.elicitationId === elicitationId) {
        this.#core.withdraw(requestId);
      }
    }
  }

  #closeSegment(subagentId: string | null = null) {
    const slot = subagentId ?? "__root__";
    const segment = this.#segmentsBySession.get(slot);
    if (!segment) return;
    this.#segmentsBySession.delete(slot);
    const subProp = subagentId ? { subagentId } : {};
    this.#core.emit(
      segment.kind === "text"
        ? { type: "text.done", key: segment.key, text: segment.text, ...subProp }
        : { type: "reasoning.done", key: segment.key, text: segment.text, ...subProp },
    );
  }

  #closeAllSegments() {
    for (const slot of [...this.#segmentsBySession.keys()]) {
      this.#closeSegment(slot === "__root__" ? null : slot);
    }
  }

  #finalizeActiveToolSubagents(status: "completed" | "failed" | "interrupted") {
    for (const [subId, entry] of this.#subagents.entries()) {
      if (!entry.active) continue;
      // Keep bound AGY background subagents running past a normally completed parent turn so
      // ongoing transcript activity continues streaming until the child itself finishes or session closes.
      if (entry.asyncToolLaunch && status === "completed" && this.#agySubagents?.isBound(subId)) {
        continue;
      }
      entry.active = false;
      this.#core.emit({ type: "subagent.done", subagentId: subId, status, summary: null });
    }
  }

  #ensureAcpSubagent(
    subId: string,
    opts: {
      title?: string | null;
      role?: string | null;
      prompt?: string | null;
      model?: string | null;
      parentToolCallId?: string | null;
      parentSubagentId?: string | null;
      fromToolCall: boolean;
      background?: boolean;
      asyncToolLaunch?: boolean;
    },
  ) {
    const existing = this.#subagents.get(subId);
    if (opts.parentToolCallId && !opts.fromToolCall) {
      this.#toolCallSubagentOwner.set(opts.parentToolCallId, subId);
    }
    const nextTitle = opts.title?.trim() || existing?.title || opts.role?.trim() || "Subagent";
    const nextRole = opts.role ?? existing?.role ?? null;
    const nextModel = opts.model ?? existing?.model ?? null;
    const nextParentToolCallId = opts.parentToolCallId ?? existing?.parentToolCallId ?? null;
    const nextParentSubId = opts.parentSubagentId ?? existing?.parentSubagentId ?? null;
    if (!existing) {
      this.#subagents.set(subId, {
        title: nextTitle,
        role: nextRole,
        model: nextModel,
        parentToolCallId: nextParentToolCallId,
        parentSubagentId: nextParentSubId,
        active: true,
        fromToolCall: opts.fromToolCall,
        asyncToolLaunch: Boolean(opts.asyncToolLaunch),
        promptEmitted: Boolean(opts.prompt?.trim()),
      });
      this.#core.emit({
        type: "subagent.started",
        subagentId: subId,
        parentToolCallId: nextParentToolCallId,
        ...(nextParentSubId && nextParentSubId !== subId ? { parentSubagentId: nextParentSubId } : {}),
        title: nextTitle,
        ...(nextRole ? { role: nextRole } : {}),
        ...(opts.prompt ? { prompt: opts.prompt } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        ...(opts.background ? { background: true } : {}),
      });
      return;
    }
    const reopened = !existing.active;
    const newlySuppliedPrompt = Boolean(opts.prompt?.trim()) && !existing.promptEmitted;
    existing.title = nextTitle;
    existing.role = nextRole;
    existing.model = nextModel;
    existing.parentToolCallId = nextParentToolCallId;
    if (!opts.fromToolCall) existing.fromToolCall = false;
    if (opts.asyncToolLaunch) existing.asyncToolLaunch = true;
    if (opts.prompt?.trim()) existing.promptEmitted = true;
    existing.active = true;
    if (reopened || newlySuppliedPrompt) {
      this.#core.emit({
        type: "subagent.started",
        subagentId: subId,
        parentToolCallId: nextParentToolCallId,
        ...(nextParentSubId && nextParentSubId !== subId ? { parentSubagentId: nextParentSubId } : {}),
        title: nextTitle,
        ...(nextRole ? { role: nextRole } : {}),
        ...(opts.prompt ? { prompt: opts.prompt } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        ...(opts.background ? { background: true } : {}),
      });
    } else if (opts.title || opts.role || opts.model) {
      this.#core.emit({
        type: "subagent.updated",
        subagentId: subId,
        title: nextTitle,
        ...(nextRole ? { role: nextRole } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        status: "running",
      });
    }
  }

  #finishAcpSubagent(
    subId: string,
    status: "completed" | "failed" | "interrupted",
    rawOutput: string | null,
    title?: string | null,
  ) {
    this.#closeSegment(subId);
    const existing = this.#subagents.get(subId);
    if (!existing) {
      // Direct completion notification without a prior start announcement.
      this.#subagents.set(subId, {
        title: title?.trim() || "Subagent",
        role: null,
        model: null,
        parentToolCallId: null,
        parentSubagentId: null,
        active: false,
        fromToolCall: false,
        asyncToolLaunch: false,
        promptEmitted: false,
      });
      this.#core.emit({
        type: "subagent.started",
        subagentId: subId,
        parentToolCallId: null,
        title: title?.trim() || "Subagent",
      });
    } else {
      if (!existing.active && !rawOutput) return;
      existing.active = false;
    }
    this.#core.emit({
      type: "subagent.done",
      subagentId: subId,
      status,
      summary: compactSubagentSummary(rawOutput),
      ...(title ? { title } : {}),
      ...(rawOutput ? { output: rawOutput } : {}),
    });
  }

  #onOpenCodeChildUpdate(params: JsonObject) {
    const rootId = str(params.rootSessionId);
    if (rootId && this.#sessionId && rootId !== this.#sessionId) return;
    const childId = str(params.childSessionId) || str(params.sessionId);
    if (!childId || childId === this.#sessionId) return;
    const parentSid = str(params.parentSessionId);
    const parentSubId = parentSid && parentSid !== this.#sessionId ? parentSid : null;
    const title = str(params.title) || null;
    const status = str(params.status).toLowerCase();
    if (status === "completed" || status === "idle" || status === "done") {
      this.#finishAcpSubagent(childId, "completed", str(params.summary) || null, title);
    } else if (status === "failed" || status === "error") {
      this.#finishAcpSubagent(childId, "failed", str(params.summary) || str(params.error) || null, title);
    } else if (status === "cancelled" || status === "aborted" || status === "interrupted") {
      this.#finishAcpSubagent(childId, "interrupted", str(params.summary) || null, title);
    } else {
      this.#ensureAcpSubagent(childId, {
        title,
        parentSubagentId: parentSubId,
        fromToolCall: false,
      });
    }
  }

  #chunk(
    kind: "text" | "reasoning",
    content: unknown,
    messageId: string | null | undefined,
    subagentId: string | null = null,
  ) {
    const text = contentText(content);
    if (!text) return;
    const slot = subagentId ?? "__root__";
    const key = messageId ? `${subagentId ?? "root"}:${messageId}:${kind}` : null;
    let segment = this.#segmentsBySession.get(slot);
    if (!segment || segment.kind !== kind || (key && segment.key !== key)) {
      this.#closeSegment(subagentId);
      segment = { kind, key: key ?? `${this.#turn}:${slot}:${kind}:${++this.#segments}`, text: "" };
      this.#segmentsBySession.set(slot, segment);
    }
    segment.text += text;
    const subProp = subagentId ? { subagentId } : {};
    this.#core.emit(
      kind === "text"
        ? { type: "text.delta", key: segment.key, delta: text, ...subProp }
        : { type: "reasoning.delta", key: segment.key, delta: text, ...subProp },
    );
  }

  #publishCommands({ commands, discoveredSkills }: ParsedAcpCommands) {
    this.#discoveredSkills = discoveredSkills;
    this.#offersCompact = commands.some(
      (cmd) =>
        cmd.name === "compact" &&
        cmd.source === "agent_builtin" &&
        !cmd.nativePath &&
        (!cmd.scope || cmd.scope === "builtin"),
    );
    this.#core.emit({ type: "commands.updated", commands });
  }

  #recordCompaction(summary: string | null, tokensBefore: number | null, tokensAfter: number | null) {
    if (tokensAfter !== null) {
      this.#lastContextUsed = tokensAfter;
      if (this.#core.turnActive) this.#turnContextUsed = tokensAfter;
    }
    if (
      !this.#pendingPromptContext &&
      !this.#usesNativeSystemPrompt &&
      this.executor !== "opencode" &&
      this.executor !== "gemini" &&
      this.#options.library
    ) {
      this.#pendingPromptContext = buildGenericAcpCompactionReminder(
        this.#options.library,
        join(this.#options.library.directory, "skills"),
      );
    }
    this.#core.emit({ type: "context.compacted", summary, tokensBefore, tokensAfter });
  }

  #onCompaction(update: JsonObject) {
    const id = str(update.compactionId);
    const active = this.#compacting;
    const before = num(update.tokensBefore) ?? active?.tokensBefore ?? null;
    const after = num(update.tokensAfter) ?? active?.tokensAfter ?? null;
    if (!id) {
      // Some agents report a single token boundary without the ACP lifecycle.
      if (
        update.sessionUpdate !== "compaction_update" ||
        update.status != null ||
        before === null ||
        after === null ||
        before <= after ||
        after < 0 ||
        num(update.tokensBefore) === null ||
        num(update.tokensAfter) === null
      )
        return;
      if (active) active.completed = true;
      this.#recordCompaction(contentText(update.summary) || null, before, after);
      return;
    }
    const entry = this.#compactions.get(id) ?? { summary: "", error: "", terminal: false };
    if (entry.terminal) return;
    this.#compactions.set(id, entry);
    // Keep recent IDs for duplicate suppression, without retaining summaries forever.
    if (this.#compactions.size > 64) {
      const oldest = this.#compactions.keys().next().value;
      if (oldest !== undefined) this.#compactions.delete(oldest);
    }
    if (active && !active.pendingId) active.pendingId = id;
    if (update.sessionUpdate === "compaction_summary_chunk") {
      entry.summary += contentText(update.content);
      return;
    }
    if ("summary" in update) entry.summary = contentText(update.summary);
    if ("error" in update) entry.error = str(update.error);
    const status = str(update.status);
    if (status !== "completed" && status !== "failed" && status !== "cancelled") return;
    entry.terminal = true;
    const manual = active?.pendingId === id ? active : null;
    if (status === "completed") {
      if (manual) manual.completed = true;
      this.#recordCompaction(entry.summary || null, before, after);
    } else if (manual) {
      manual.failure = new AgentError("internal", entry.error || `${this.#config.name} context compaction ${status}`);
    }
    entry.summary = "";
    entry.error = "";
  }

  #onUpdate(params: acp.SessionNotification) {
    const rawUpdate = obj(params.update);
    const updateKind = str(rawUpdate.sessionUpdate);
    // Handle `available_commands_update` before checking `#sessionId` because some ACP servers
    // (verified on Copilot CLI) push initial commands prior to resolving `session/new`.
    if (updateKind === "available_commands_update") {
      if (!params.sessionId || !Array.isArray(rawUpdate.availableCommands)) return;
      if (this.#sessionId && params.sessionId !== this.#sessionId) return;
      const child = obj(obj(rawUpdate._meta)["opencode/child-session"] ?? obj(params._meta)["opencode/child-session"]);
      if (str(child.id) && child.id !== params.sessionId) return;
      const parsed = parseAcpCommandsWithSkills(this.executor, rawUpdate.availableCommands);
      if (this.#hermesGateway) addHermesGatewayGoal(parsed, rawUpdate.availableCommands);
      if (!this.#sessionId) {
        this.#pendingCommands.set(params.sessionId, parsed);
        if (parsed.commands.length) this.#commandsListener?.(params.sessionId);
        return;
      }
      this.#publishCommands(parsed);
      return;
    }

    // Handle `session_info_update` before `#sessionId` and `#replaying` guards so titles and
    // native goal updates emitted prior to `session/new` settling or during `session/load` replay
    // are captured rather than dropped.
    if (updateKind === "session_info_update") {
      const updateMetaEarly = obj(rawUpdate._meta);
      const notifMetaEarly = obj((params as { _meta?: unknown })._meta);
      if (this.#config.supportsGoalState && params.sessionId) {
        const mergedGoalMeta = { ...notifMetaEarly, ...updateMetaEarly };
        const parsedGoal =
          this.executor === "codebuddy"
            ? parseCodeBuddyGoalMeta(mergedGoalMeta, params.sessionId, this.#goal ?? null)
            : this.executor === "devin"
              ? parseDevinGoalMeta(mergedGoalMeta, params.sessionId, this.#goal ?? null)
              : undefined;
        if (parsedGoal !== undefined) {
          this.#recordNativeGoal(params.sessionId, parsedGoal);
        }
      }
      const cleanTitle = typeof rawUpdate.title === "string" ? sanitizeNativeTitle(rawUpdate.title) : null;
      if (!cleanTitle) return;
      const openCodeChildEarly = obj(
        updateMetaEarly["opencode/child-session"] ?? notifMetaEarly["opencode/child-session"],
      );
      const openCodeChildIdEarly = str(openCodeChildEarly.id);
      if (openCodeChildIdEarly && openCodeChildIdEarly !== this.#sessionId) {
        if (!this.#sessionId || (params.sessionId !== this.#sessionId && !this.#subagents.has(params.sessionId)))
          return;
        this.#ensureAcpSubagent(openCodeChildIdEarly, {
          title: cleanTitle,
          fromToolCall: false,
        });
        return;
      }
      if (this.#sessionId && params.sessionId !== this.#sessionId && this.#subagents.has(params.sessionId)) {
        this.#ensureAcpSubagent(params.sessionId, {
          title: cleanTitle,
          fromToolCall: false,
        });
        return;
      }
      if (!this.#sessionId || this.#replaying) {
        this.#pendingTitles.set(params.sessionId, cleanTitle);
        return;
      }
      if (params.sessionId === this.#sessionId) {
        this.#emitTitle(cleanTitle, true);
      }
      return;
    }

    const isRootSession = params.sessionId === this.#sessionId;
    const isKnownChildSession = !isRootSession && this.#subagents.has(params.sessionId);
    if (!isRootSession && !isKnownChildSession) return;

    if (this.#replaying) {
      if (this.#replayHistory && isRootSession) {
        const u = obj(params.update);
        const kind = str(u.sessionUpdate);
        if (kind === "user_message_chunk") {
          const text = contentText(u.content);
          if (text) {
            const last = this.#replayHistory.at(-1);
            if (!last || this.#replayTurnHasAssistantActivity || last.assistantText.length > 0) {
              this.#replayHistory.push({ userText: text, assistantText: "", status: "completed", timestamp: null });
              this.#replayTurnHasAssistantActivity = false;
            } else {
              last.userText += text;
            }
          }
        } else if (kind === "agent_message_chunk") {
          this.#replayTurnHasAssistantActivity = true;
          const text = contentText(u.content);
          const last = this.#replayHistory.at(-1);
          if (text && last) last.assistantText += text;
        } else if (kind === "agent_thought_chunk") {
          this.#replayTurnHasAssistantActivity = true;
          const text = contentText(u.content);
          const last = this.#replayHistory.at(-1);
          if (text && last) last.reasoningText = (last.reasoningText ?? "") + text;
        } else if (kind === "tool_call" || kind === "tool_call_update") {
          this.#replayTurnHasAssistantActivity = true;
        }
      }
      return;
    }

    // Resolve subagent routing: child sessionId, OpenCode `_meta["opencode/child-session"]`, or parentToolCallId metadata.
    let routeSubagentId: string | null = isKnownChildSession ? params.sessionId : null;
    const updateMeta = obj(rawUpdate._meta);
    const notifMeta = obj((params as { _meta?: unknown })._meta);
    const openCodeChild = obj(updateMeta["opencode/child-session"] ?? notifMeta["opencode/child-session"]);
    const openCodeChildId = str(openCodeChild.id);
    if (openCodeChildId && openCodeChildId !== this.#sessionId) {
      const parentSid = str(openCodeChild.parentID);
      this.#ensureAcpSubagent(openCodeChildId, {
        title: str(openCodeChild.title) || null,
        parentSubagentId: parentSid && parentSid !== this.#sessionId ? parentSid : null,
        fromToolCall: false,
      });
      routeSubagentId = openCodeChildId;
    } else if (
      !routeSubagentId &&
      updateKind !== "subagent_update" &&
      updateKind !== "subagent_spawned" &&
      updateKind !== "subagent_state_update"
    ) {
      const explicitSub =
        str(rawUpdate.parentToolCallId) ||
        str(rawUpdate.parent_tool_call_id) ||
        str(updateMeta.parentToolCallId) ||
        str(updateMeta.parent_tool_call_id) ||
        str(updateMeta.subagent_session_id) ||
        str(notifMeta.subagent_session_id) ||
        str(rawUpdate.subagentId);
      if (explicitSub && explicitSub !== this.#sessionId) {
        const tool = this.#toolMeta.get(explicitSub);
        if (!tool || !isNonSpawnToolName(tool.name)) {
          if (!this.#subagents.has(explicitSub)) {
            this.#ensureAcpSubagent(explicitSub, {
              title: tool?.title || tool?.name || "Subagent",
              parentToolCallId: tool ? explicitSub : null,
              fromToolCall: Boolean(tool),
            });
          }
          routeSubagentId = explicitSub;
        }
      }
    }

    const update = params.update;
    switch (updateKind) {
      case "config_option_update":
        if (isRootSession) {
          this.#configOptions = (
            update as Extract<acp.SessionUpdate, { sessionUpdate: "config_option_update" }>
          ).configOptions;
        }
        return;
      case "current_mode_update":
        if (isRootSession) {
          const nextModeId = str(rawUpdate.currentModeId);
          if (nextModeId) this.#currentModeId = nextModeId;
        }
        return;
      case "agent_message_chunk": {
        if (this.#compacting && isRootSession && !routeSubagentId) {
          const text = contentText(rawUpdate.content);
          if (this.executor === "agy") {
            if (AGY_RETRY_NOTICE.test(text.trim())) return;
            const failure = classifyAgyFailureNotice(text);
            if (failure) {
              this.#compacting.failure = failure;
              return;
            }
          }
          if (text) this.#compacting.textParts.push(text);
          return;
        }
        if (this.executor === "agy" && !routeSubagentId) {
          const text = contentText(rawUpdate.content);
          if (AGY_RETRY_NOTICE.test(text.trim())) {
            this.#core.emit({
              type: "status.notice",
              level: "retry",
              message: "Model produced invalid output; retrying",
            });
            return;
          }
          const failure = classifyAgyFailureNotice(text);
          if (failure) {
            this.#agyTurnFailure = failure;
            return;
          }
        }
        this.#chunk("text", rawUpdate.content, str(rawUpdate.messageId) || null, routeSubagentId);
        return;
      }
      case "notice": {
        if (routeSubagentId) return;
        const severity = str(rawUpdate.severity).toLowerCase();
        const title = str(rawUpdate.title).trim() || null;
        const description = str(rawUpdate.description || rawUpdate.message).trim() || null;
        const text = description || title;
        if (!text) return;
        if (severity === "error") {
          const combined = title && description && description !== title ? `${title}: ${description}` : text;
          const failure = buildAgentError(combined, {
            fallback: "internal",
            detail: title && description && description !== title ? description : null,
          });
          if (this.#compacting) {
            this.#compacting.failure = failure;
            return;
          }
          this.#lastNoticeFailure = failure;
          this.#core.emit({
            type: "status.notice",
            level: "warning",
            title,
            message: failure.message,
            code: failure.code,
          });
        } else {
          this.#core.emit({
            type: "status.notice",
            level: severity === "warning" ? "warning" : "info",
            title,
            message: text,
          });
        }
        return;
      }
      case "agent_thought_chunk":
        if (this.#compacting && isRootSession && !routeSubagentId) return;
        this.#chunk("reasoning", rawUpdate.content, str(rawUpdate.messageId) || null, routeSubagentId);
        return;
      case "session_message":
      case "session_message_chunk": {
        if (routeSubagentId) {
          const content = rawUpdate.content;
          if (content !== undefined) {
            this.#chunk("text", content, str(rawUpdate.messageId) || null, routeSubagentId);
          }
        }
        return;
      }
      case "tool_call": {
        const tc = update as Extract<acp.SessionUpdate, { sessionUpdate: "tool_call" }>;
        this.#closeSegment(routeSubagentId);
        const prev = this.#toolMeta.get(tc.toolCallId);
        const nextMeta = {
          title: tc.title ?? prev?.title ?? null,
          kind: tc.kind ?? prev?.kind ?? null,
          name: (tc as { name?: string | null }).name ?? prev?.name ?? null,
          locations: tc.locations ?? prev?.locations,
          rawInput: tc.rawInput !== undefined ? tc.rawInput : prev?.rawInput,
        };
        this.#toolMeta.set(tc.toolCallId, nextMeta);
        const existingToolSub = this.#subagents.get(tc.toolCallId);
        const shouldDetectSub =
          !this.#toolCallSubagentOwner.has(tc.toolCallId) &&
          (!existingToolSub || (existingToolSub.fromToolCall && tc.rawInput !== undefined));
        const detectedSub = shouldDetectSub
          ? detectSubagentToolCall(this.executor, {
              name: nextMeta.name,
              title: nextMeta.title,
              kind: nextMeta.kind,
              input: nextMeta.rawInput,
            })
          : null;
        if (detectedSub) {
          const asyncToolLaunch = this.executor === "agy" && !routeSubagentId;
          this.#ensureAcpSubagent(tc.toolCallId, {
            title: detectedSub.title,
            role: detectedSub.role,
            prompt: detectedSub.prompt,
            model: detectedSub.model,
            parentToolCallId: tc.toolCallId,
            parentSubagentId: routeSubagentId,
            fromToolCall: true,
            background: detectedSub.background,
            asyncToolLaunch,
          });
          if (asyncToolLaunch) {
            this.#agySubagents?.registerSpawn({
              subagentId: tc.toolCallId,
              callId: tc.toolCallId,
              title: detectedSub.title,
              role: detectedSub.role,
              prompt: detectedSub.prompt,
              model: detectedSub.model,
            });
          }
        } else if (this.executor === "agy" && !routeSubagentId) {
          this.#observeAgySubagentControlTool(nextMeta.name, nextMeta.title, nextMeta.rawInput);
        }
        if (!this.#startedTools.has(tc.toolCallId)) {
          this.#startedTools.add(tc.toolCallId);
          this.#core.emit({
            type: "tool.started",
            callId: tc.toolCallId,
            toolKind: acpToolKind(tc.kind),
            title: tc.title,
            input: tc.rawInput ?? null,
            locations: locationsOf(tc.locations, this.#options.cwd),
            ...(routeSubagentId ? { subagentId: routeSubagentId } : {}),
          });
        }
        this.#toolProgress(tc.toolCallId, tc.status ?? null, null, tc.content ?? null, tc.rawOutput, routeSubagentId);
        return;
      }
      case "tool_call_update": {
        const tc = update as Extract<acp.SessionUpdate, { sessionUpdate: "tool_call_update" }>;
        this.#closeSegment(routeSubagentId);
        const prev = this.#toolMeta.get(tc.toolCallId);
        const nextMeta = {
          title: tc.title ?? prev?.title ?? null,
          kind: tc.kind ?? prev?.kind ?? null,
          name: tc.name ?? prev?.name ?? null,
          locations: tc.locations ?? prev?.locations,
          rawInput: tc.rawInput !== undefined ? tc.rawInput : prev?.rawInput,
        };
        this.#toolMeta.set(tc.toolCallId, nextMeta);
        const existingToolSub = this.#subagents.get(tc.toolCallId);
        const shouldDetectSub =
          !this.#toolCallSubagentOwner.has(tc.toolCallId) &&
          (!existingToolSub || (existingToolSub.fromToolCall && tc.rawInput !== undefined));
        const detectedSub = shouldDetectSub
          ? detectSubagentToolCall(this.executor, {
              name: nextMeta.name,
              title: nextMeta.title,
              kind: nextMeta.kind,
              input: nextMeta.rawInput,
            })
          : null;
        if (detectedSub) {
          const asyncToolLaunch = this.executor === "agy" && !routeSubagentId;
          this.#ensureAcpSubagent(tc.toolCallId, {
            title: detectedSub.title,
            role: detectedSub.role,
            prompt: detectedSub.prompt,
            model: detectedSub.model,
            parentToolCallId: tc.toolCallId,
            parentSubagentId: routeSubagentId,
            fromToolCall: true,
            background: detectedSub.background,
            asyncToolLaunch,
          });
          if (asyncToolLaunch) {
            this.#agySubagents?.registerSpawn({
              subagentId: tc.toolCallId,
              callId: tc.toolCallId,
              title: detectedSub.title,
              role: detectedSub.role,
              prompt: detectedSub.prompt,
              model: detectedSub.model,
            });
          }
        } else if (this.executor === "agy" && !routeSubagentId) {
          this.#observeAgySubagentControlTool(nextMeta.name, nextMeta.title, nextMeta.rawInput);
        }
        if (!this.#startedTools.has(tc.toolCallId)) {
          this.#startedTools.add(tc.toolCallId);
          this.#core.emit({
            type: "tool.started",
            callId: tc.toolCallId,
            toolKind: acpToolKind(tc.kind),
            title: tc.title ?? "Tool",
            input: tc.rawInput ?? null,
            locations: locationsOf(tc.locations, this.#options.cwd),
            ...(routeSubagentId ? { subagentId: routeSubagentId } : {}),
          });
        }
        this.#toolProgress(
          tc.toolCallId,
          tc.status ?? null,
          tc.title ?? null,
          tc.content ?? null,
          tc.rawOutput,
          routeSubagentId,
        );
        return;
      }
      case "plan": {
        const pl = update as Extract<acp.SessionUpdate, { sessionUpdate: "plan" }>;
        this.#core.emit({
          type: "plan.updated",
          entries: pl.entries.map((e) => ({ text: e.content, status: e.status })),
          ...(routeSubagentId ? { subagentId: routeSubagentId } : {}),
        });
        return;
      }
      case "usage_update": {
        if (!isRootSession || routeSubagentId) return;
        const uu = update as Extract<acp.SessionUpdate, { sessionUpdate: "usage_update" }>;
        const used = Number.isFinite(uu.used) ? Math.max(0, Math.trunc(uu.used)) : 0;
        const size = Number.isFinite(uu.size) && Math.trunc(uu.size) > 0 ? Math.trunc(uu.size) : null;
        const costObj = obj(rawUpdate.cost);
        const costUsd = num(costObj.amount);
        if (size !== null) this.#lastContextWindow = size;
        if (used > 0 || this.#core.turnActive || this.#compacting) this.#lastContextUsed = used;
        if (this.#compacting && used > 0) this.#compacting.tokensAfter = used;
        if (this.#core.turnActive) {
          this.#turnContextUsed = used;
          if (costUsd !== null) this.#turnUsageCostUsd = costUsd;
        }
        if (!this.#core.turnActive && !this.#compacting && used === 0 && costUsd === null) {
          return;
        }
        this.#core.emit({
          type: "usage",
          scope: "context",
          inputTokens: used,
          outputTokens: 0,
          contextTokens: used,
          contextWindow: size ?? this.#lastContextWindow,
          ...(costUsd !== null ? { costUsd } : {}),
        });
        return;
      }
      case "compaction_summary_chunk":
      case "compaction_update": {
        if (!isRootSession || routeSubagentId) return;
        this.#onCompaction(rawUpdate);
        return;
      }
      case "subagent_update": {
        const subObj = obj(rawUpdate.subagent);
        const subId =
          str(rawUpdate.sessionId) ||
          str(rawUpdate.subagentId) ||
          str(subObj.sessionId) ||
          str(subObj.subagentId) ||
          str(subObj.id);
        if (!subId) return;
        const legacyStatus = (str(rawUpdate.status) || str(subObj.status)).toLowerCase();
        const stateObj = obj(rawUpdate.state ?? subObj.state);
        const stateVal = str(stateObj.state).toLowerCase();
        const title =
          str(rawUpdate.title) || str(subObj.title) || str(rawUpdate.description) || str(subObj.description) || null;
        const role = str(rawUpdate.role) || str(subObj.role) || null;
        const summary =
          str(rawUpdate.summary) ||
          str(subObj.summary) ||
          str(rawUpdate.description) ||
          str(subObj.description) ||
          null;
        const parentToolCallId = str(rawUpdate.parentToolCallId) || str(subObj.parentToolCallId) || null;

        if (legacyStatus === "completed" || legacyStatus === "failed" || legacyStatus === "interrupted") {
          this.#finishAcpSubagent(subId, legacyStatus, summary, title);
          return;
        }
        if (stateVal === "idle" && this.#subagents.get(subId)?.active) {
          this.#finishAcpSubagent(subId, "completed", summary, title);
          return;
        }
        this.#ensureAcpSubagent(subId, {
          title,
          role,
          parentToolCallId,
          parentSubagentId: routeSubagentId,
          fromToolCall: false,
        });
        if (stateVal === "requires_action") {
          this.#core.emit({
            type: "subagent.updated",
            subagentId: subId,
            status: "waiting",
            ...(summary ? { summary: compactSubagentSummary(summary) } : {}),
          });
        }
        return;
      }
      case "subagent_spawned": {
        // Cursor ACP native subagent spawn notification.
        const subId = str(rawUpdate.subagentSessionId) || str(rawUpdate.sessionId);
        if (!subId) return;
        const cursorMeta = obj(updateMeta.cursor);
        const task = str(rawUpdate.task) || null;
        const name = str(rawUpdate.name) || null;
        const title =
          name ||
          (task
            ? task
                .split(/\r?\n/)
                .find((l) => l.trim())
                ?.trim()
                .slice(0, 80)
            : null) ||
          "Subagent";
        this.#ensureAcpSubagent(subId, {
          title,
          role: str(cursorMeta.agentId) || name,
          prompt: task,
          model: str(cursorMeta.model) || null,
          parentToolCallId: str(cursorMeta.toolCallId) || null,
          parentSubagentId: routeSubagentId,
          fromToolCall: false,
        });
        return;
      }
      case "subagent_state_update": {
        // Cursor ACP native subagent state transition notification.
        const subId = str(rawUpdate.subagentSessionId) || str(rawUpdate.sessionId);
        if (!subId) return;
        const rawState = str(rawUpdate.state).toLowerCase();
        const summary = str(rawUpdate.summary) || null;
        if (rawState === "completed") {
          this.#finishAcpSubagent(subId, "completed", summary);
        } else if (rawState === "failed" || rawState === "error") {
          this.#finishAcpSubagent(subId, "failed", summary);
        } else if (rawState === "cancelled" || rawState === "disconnected" || rawState === "interrupted") {
          this.#finishAcpSubagent(subId, "interrupted", summary);
        } else if (rawState === "running") {
          this.#ensureAcpSubagent(subId, {
            parentSubagentId: routeSubagentId,
            fromToolCall: false,
          });
        }
        return;
      }
      default:
        return;
    }
  }

  #observeAgySubagentControlTool(name: string | null, title: string | null, rawInput: unknown): void {
    if (!this.#agySubagents) return;
    const token = (name ?? title ?? "").trim().toLowerCase();
    if (token.includes("send_message")) {
      const inp = obj(rawInput);
      const recipient = str(inp.Recipient).trim() || str(inp.recipient).trim();
      const message = str(inp.Message).trim() || str(inp.message).trim() || null;
      if (recipient) this.#agySubagents.onParentMessageToChild(recipient, message);
    } else if (token.includes("manage_subagents")) {
      this.#agySubagents.nudge();
    }
  }

  #toolProgress(
    callId: string,
    status: string | null,
    title: string | null,
    content: unknown,
    rawOutput: unknown,
    subagentId: string | null = null,
  ) {
    const diffs = diffsOf(content, this.#options.cwd);
    const subProp = subagentId ? { subagentId } : {};
    if (status === "completed" || status === "failed") {
      const rawOut = obj(rawOutput);
      const combined =
        str(rawOut.combinedOutput) ||
        str(rawOut.combined_output) ||
        str(rawOut.output) ||
        str(rawOut.result) ||
        str(rawOut.summary) ||
        str(rawOut.response);
      const output =
        textOf(content) || combined || (rawOutput === undefined || rawOutput === null ? "" : contentText(rawOutput));
      const exitCode = num(rawOut.exitCode) ?? num(rawOut.exit_code) ?? null;
      const toolSub = this.#subagents.get(callId);
      if (toolSub?.fromToolCall && toolSub.active) {
        if (toolSub.asyncToolLaunch) {
          if (status === "failed") {
            this.#agySubagents?.onLaunchToolFailed(callId);
            this.#finishAcpSubagent(callId, "failed", output || null);
          } else {
            this.#agySubagents?.onLaunchToolCompleted(callId, output || null);
          }
        } else {
          this.#finishAcpSubagent(callId, status === "failed" ? "failed" : "completed", output || null);
        }
      }
      this.#core.emit({
        type: "tool.done",
        callId,
        status,
        output: output || null,
        exitCode,
        diffs: diffs.length ? diffs : null,
        ...subProp,
      });
      return;
    }
    const toolSub = this.#subagents.get(callId);
    if (toolSub?.fromToolCall && toolSub.active && !toolSub.asyncToolLaunch) {
      const partial = textOf(content);
      if (partial || title) {
        this.#core.emit({
          type: "subagent.updated",
          subagentId: callId,
          status: "running",
          ...(title ? { title } : {}),
          ...(partial ? { summary: compactSubagentSummary(partial) } : {}),
        });
      }
    }
    if (Array.isArray(content) && content.length > 0) {
      this.#core.emit({
        type: "tool.updated",
        callId,
        title,
        outputDelta: null,
        diffs: diffs.length ? diffs : null,
        ...subProp,
      });
    } else if (title) {
      this.#core.emit({ type: "tool.updated", callId, title, outputDelta: null, diffs: null, ...subProp });
    }
  }
}

function mergeDynamicCapabilities(base: AgentCapabilities, init: AcpInitSnapshot): AgentCapabilities {
  const caps = init.agentCapabilities;
  const sessionCaps = caps.sessionCapabilities;
  const capsObj = obj(caps);
  const capsMeta = obj(capsObj._meta);
  const supportsImages = Boolean(caps.promptCapabilities?.image);
  return {
    ...base,
    resume: Boolean(sessionCaps?.resume || caps.loadSession),
    fork: Boolean(obj(sessionCaps).fork),
    forkFromTurn: false,
    forkMaterialization: "eager",
    portableCwdFork: false,
    nativeSessions: Boolean(sessionCaps?.list || base.nativeSessions),
    nativeTitles: Boolean(sessionCaps?.list) || Boolean(base.nativeTitles),
    renameNativeSession: init.supportsDevinSessionRename,
    imageInput: supportsImages,
    attachments: { images: supportsImages, files: false },
    // Hermes accepts the client's elicitation.form capability without advertising a server flag.
    questions: Boolean(base.questions || init.hermesGateway || capsObj.elicitation || capsMeta.elicitation),
  };
}

const ACP_NOOP_AUTH_METHOD_IDS = new Set(["agent", "none", "existing", "local", "default-local"]);
const ACP_API_KEY_METHOD_RE = /(?:^|[._-])api[_-]?key$/i;
const ACP_PRIMARY_OAUTH_METHOD_RE =
  /^(?:oauth[-_]personal|google[-_]oauth|personal[-_]oauth|chatgpt[-_]oauth|claude[-_]oauth)$/i;
const ACP_SECONDARY_ENTERPRISE_RE =
  /(?:business|enterprise|vertex|platform|sso|oidc|cloud|service[_-]?account|gateway)/i;

function mergeAcpAuthMethods(
  existing: readonly AuthMethodDescriptor[],
  acpAuthMethods: readonly JsonObject[],
): AuthMethodDescriptor[] {
  const result: AuthMethodDescriptor[] = existing.map((m) => ({ ...m }));
  const hasBuiltinApiKey = result.some((m) => m.channel === "api_key");
  const hasExistingLocalRecommended = result.some((m) => m.recommendedForLocal);
  const primaryAdditions: AuthMethodDescriptor[] = [];
  const secondaryAdditions: AuthMethodDescriptor[] = [];

  for (const raw of acpAuthMethods) {
    const id = str(raw.id);
    if (!id) continue;
    const normalizedId = id.toLowerCase();
    if (ACP_NOOP_AUTH_METHOD_IDS.has(normalizedId)) continue;
    if (
      result.some((m) => m.id === id) ||
      primaryAdditions.some((m) => m.id === id) ||
      secondaryAdditions.some((m) => m.id === id)
    ) {
      continue;
    }

    const isTerminal = str(raw.type) === "terminal";
    const terminalArgs =
      isTerminal && Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string") : undefined;

    // Deduplicate ACP terminal methods against built-in `auth_pty` (upgrading it with advertised `terminalArgs`).
    if (isTerminal) {
      const existingPty = result.find((m) => m.id === "auth_pty" && m.channel === "auth_pty");
      if (existingPty) {
        if (!existingPty.terminalArgs?.length && terminalArgs?.length) {
          existingPty.terminalArgs = terminalArgs;
        }
        continue;
      }
    }

    // Deduplicate ACP API-key methods when a richer Host Vault `api_key` flow is already present.
    if (!isTerminal && hasBuiltinApiKey && ACP_API_KEY_METHOD_RE.test(normalizedId)) {
      continue;
    }

    // Deduplicate ACP OAuth entries whose ID matches an existing built-in OAuth/terminal method (e.g. `grok.com` vs `grok_oauth`).
    if (!isTerminal && normalizedId === "grok.com" && result.some((m) => m.id === "grok_oauth")) {
      continue;
    }

    const isPrimaryPersonalOAuth = !isTerminal && ACP_PRIMARY_OAUTH_METHOD_RE.test(normalizedId);
    const isSecondaryEnterprise = !isTerminal && ACP_SECONDARY_ENTERPRISE_RE.test(normalizedId);
    const descriptor: AuthMethodDescriptor = {
      id,
      channel: isTerminal ? "auth_pty" : "acp_authenticate",
      label: str(raw.name) || id,
      description: str(raw.description) || null,
      provider: null,
      remoteCompatible: true,
      recommendedForLocal:
        isPrimaryPersonalOAuth ||
        (!hasExistingLocalRecommended && !isSecondaryEnterprise && primaryAdditions.length === 0),
      recommendedForRemote:
        !isTerminal &&
        (normalizedId.includes("gateway") ||
          normalizedId.includes("vertex") ||
          (!hasBuiltinApiKey && !isPrimaryPersonalOAuth)),
      fields: [],
      ...(terminalArgs ? { terminalArgs } : {}),
    };

    if (isPrimaryPersonalOAuth) {
      // Promote personal OAuth to primary local recommendation and demote generic terminal fallback.
      for (const m of result) {
        if (m.id === "auth_pty") m.recommendedForLocal = false;
      }
      primaryAdditions.push(descriptor);
    } else if (!hasExistingLocalRecommended && isTerminal) {
      primaryAdditions.push(descriptor);
    } else {
      secondaryAdditions.push(descriptor);
    }
  }

  return [...primaryAdditions, ...result, ...secondaryAdditions];
}

export function createAcpAdapter(config: AcpAgentConfig, options: AdapterOptions): AgentAdapter {
  const baseCapabilities = acpCapabilities(config);
  // Keep cancellation and cleanup inside the Host deadline, including cold local gateways.
  const loginBudgetMs = Math.max(config.modelCatalog ? 43_000 : 26_000, config.loginTimeoutMs ?? 0);
  const { switchAccount, readRateLimits: readRateLimitsFn } = config;
  const defaultMethods = config.authMethods
    ? [...config.authMethods]
    : buildDefaultAcpAuthMethods(config.id, config.name, config.loginCommand);

  const open = async (opts: StartOptions, resumeId: string | null, forkFromId?: string | null, forkOnly = false) => {
    if (!baseCapabilities.permissionModes.includes(opts.permissionMode)) {
      throw new AgentError("unsupported", `${config.name} cannot express permission mode ${opts.permissionMode}`);
    }
    const launch = await resolveAgentLaunch(config.id, config.command, options, opts.binaryOverride);
    if (!launch) throw new AgentError("unsupported", `${config.name} (${config.command}) was not found`);
    let env = opts.env ? { ...launch.env, ...opts.env } : launch.env;
    let extraArgs = opts.extraArgs ? [...opts.extraArgs] : [];
    let ownedTempDir: string | null = null;
    if (opts.library && !(forkFromId && forkOnly)) {
      if (config.id === "opencode") env = await stageOpenCodeLibrary(opts.library, env);
      else if (config.id === "gemini") env = await stageGeminiLibrary(opts.library, env);
      else env = await stageGenericAcpLibrary(opts.library, env, config.id);
    }
    if (
      config.id === "agy" &&
      env[AGY_API_KEY_MODE_ENV] === "1" &&
      (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()) &&
      !parseAgyDirArgs(env, extraArgs, opts.cwd).hasExplicitArgs
    ) {
      let rootDir: string;
      if (opts.library?.directory) {
        rootDir = join(opts.library.directory, "agy-api-key-home");
      } else {
        ownedTempDir = await mkdtemp(join(resolveSafeTempDir(env), "ramulus-agy-apikey-"));
        rootDir = ownedTempDir;
      }
      try {
        const staged = await stageAgyApiKeyHome(rootDir, env, extraArgs, opts.cwd);
        env = staged.env;
        extraArgs = staged.extraArgs;
      } catch (error) {
        if (ownedTempDir) await rm(ownedTempDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    }
    const session = new AcpSession(config, launch.binary, { ...opts, extraArgs }, env, ownedTempDir);
    await session.open(resumeId, forkFromId, forkOnly);
    return session;
  };

  const discover = async <T>(
    binary: string,
    purpose: "catalog" | "commands",
    options: { cwd?: string; env: NodeJS.ProcessEnv; extraArgs?: string[]; signal?: AbortSignal },
    request: (session: AcpSession, isolated: boolean) => Promise<T>,
  ): Promise<T> => {
    const { env, extraArgs = [], signal } = options;
    signal?.throwIfAborted();
    const geminiDiscovery = config.id === "gemini";
    const isolated = Boolean(config.isolateDiscovery) || geminiDiscovery;
    const directory = await mkdtemp(join(resolveSafeTempDir(env), "ramulus-acp-discovery-"));
    const cwd = options.cwd ?? directory;
    let session: AcpSession | undefined;
    let cleanupLaunch: (() => Promise<void>) | undefined;
    const onAbort = () => void session?.close().catch(() => {});
    try {
      const launch = config.isolateDiscovery
        ? await config.isolateDiscovery(directory, cwd, { env, extraArgs }, purpose)
        : {
            env:
              purpose === "catalog" || geminiDiscovery
                ? await acpCatalogEnvironment(config.id, directory, env, purpose)
                : env,
            extraArgs,
          };
      cleanupLaunch = launch.cleanup;
      signal?.throwIfAborted();
      const skipCodebuddyModelsHydration =
        config.id === "codebuddy" && Boolean(readCodebuddySharedAuthSessionSync(env));
      session = new AcpSession(
        config,
        binary,
        {
          cwd,
          model: null,
          effort: null,
          permissionMode: baseCapabilities.permissionModes[0] ?? "auto",
          extraArgs: [...launch.extraArgs],
        },
        launch.env,
        null,
        skipCodebuddyModelsHydration,
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      return await request(session, isolated);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      try {
        await session?.close(300);
      } finally {
        await cleanupLaunch?.().catch(() => {});
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }).catch(() => {});
      }
    }
  };

  return {
    id: config.id,
    name: config.name,
    protocol: "ACP",
    probeTimeoutMs: loginBudgetMs + 2_000,
    capabilities: () => baseCapabilities,
    ...(config.modelEffortOptions || config.dynamicModelEffortOptions
      ? {
          modelEffortOptions: async (
            cwd: string,
            model: string,
            callOptions?: { env?: NodeJS.ProcessEnv; extraArgs?: string[]; binaryOverride?: string | null },
          ) => {
            const mergedEnv = callOptions?.env ? { ...options.env, ...callOptions.env } : options.env;
            const launch = await resolveAgentLaunch(
              config.id,
              config.command,
              { ...options, env: mergedEnv },
              callOptions?.binaryOverride,
            );
            if (!launch) throw new AgentError("unsupported", `${config.name} (${config.command}) was not found`);
            const env = callOptions?.env ? { ...launch.env, ...callOptions.env } : launch.env;
            const { models, sessionEfforts } = await discover(
              launch.binary,
              "catalog",
              { cwd, env, ...(callOptions?.extraArgs?.length ? { extraArgs: callOptions.extraArgs } : {}) },
              async (session, isolated) => session.discoverCatalog(await session.probeInitialize(), isolated, model),
            );
            const found = models.find((option) => option.id === model && option.isDefault);
            if (found) {
              return {
                efforts: found.efforts,
                defaultEffort: found.defaultEffort,
                ...(found.supportsFast !== undefined ? { supportsFast: found.supportsFast } : {}),
              };
            }
            if (sessionEfforts && (models.length === 0 || config.sessionOnlyModel)) {
              return {
                efforts: sessionEfforts.efforts,
                defaultEffort: sessionEfforts.defaultEffort,
                ...(sessionEfforts.supportsFast ? { supportsFast: true } : {}),
              };
            }
            throw new AgentError("model_unavailable", `${config.name} did not confirm model ${model}`);
          },
          prewarmModelEfforts: async (prewarmOpts: {
            models: readonly string[];
            env?: NodeJS.ProcessEnv;
            extraArgs?: string[];
            binaryOverride?: string | null;
            signal?: AbortSignal;
            onBatch: (updates: Record<string, ModelEffortOptions>) => void;
          }) => {
            if (prewarmOpts.models.length === 0 || prewarmOpts.signal?.aborted) return { complete: true };
            const mergedEnv = prewarmOpts.env ? { ...options.env, ...prewarmOpts.env } : options.env;
            const launch = await resolveAgentLaunch(
              config.id,
              config.command,
              { ...options, env: mergedEnv },
              prewarmOpts.binaryOverride,
            );
            if (!launch) return { complete: false };
            const env = prewarmOpts.env ? { ...launch.env, ...prewarmOpts.env } : launch.env;
            return withDiscoveryPriority(() =>
              discover(
                launch.binary,
                "catalog",
                {
                  env,
                  ...(prewarmOpts.extraArgs?.length ? { extraArgs: prewarmOpts.extraArgs } : {}),
                  ...(prewarmOpts.signal ? { signal: prewarmOpts.signal } : {}),
                },
                async (session, isolated) => {
                  const init = await session.probeInitialize();
                  return session.prewarmEfforts(
                    init,
                    isolated,
                    prewarmOpts.models,
                    prewarmOpts.onBatch,
                    prewarmOpts.signal,
                  );
                },
              ),
            );
          },
        }
      : {}),
    probe: (
      signal?: AbortSignal,
      envOverride?: NodeJS.ProcessEnv,
      probeOptions?: { extraArgs?: string[]; binaryOverride?: string | null },
    ): Promise<Readiness> =>
      probeCli({
        ...options,
        env: envOverride ? { ...options.env, ...envOverride } : options.env,
        executor: config.id,
        name: config.name,
        command: config.command,
        loginCommand: config.loginCommand,
        ...(probeOptions?.binaryOverride !== undefined ? { explicitBinary: probeOptions.binaryOverride } : {}),
        ...(config.staticVersion !== undefined ? { staticVersion: config.staticVersion } : {}),
        preferHandshakeVersion: config.preferHandshakeVersion ?? false,
        loginTimeoutMs: loginBudgetMs,
        ...(signal ? { signal } : {}),
        login: async (binary, env, sig): Promise<ProbeLoginReport> => {
          const now = Date.now();
          const buildDefaultAuth = (state: ProbeLoginReport["state"]): ExecutorAuthInfo => ({
            topology: config.authTopology ?? "single-account",
            state:
              state === "ready"
                ? "authenticated"
                : state === "partial"
                  ? "partial"
                  : state === "needs-login"
                    ? "unauthenticated"
                    : "unknown",
            accounts: [],
            activeAccountId: null,
            canSwitchAccount: false,
            canLogout: Boolean(config.logoutArgs?.length || config.logout),
            supportsIsolatedProfiles: config.supportsIsolatedProfiles ?? true,
            methods: defaultMethods,
            manualCommand: config.loginCommand,
            lastCheckedAt: now,
          });

          const runParallelDiscovery = Boolean(
            config.parallelLoginAndCatalog && config.probeLogin && config.modelCatalog && !sig?.aborted,
          );
          const catalogBudgetMs = config.catalogTimeoutMs ?? 12_000;
          const busy = (loadavg()[0] ?? 0) > availableParallelism();
          const discoverBudgetMs = Math.min(loginBudgetMs - 3_000, 2 * catalogBudgetMs + (busy ? 16_000 : 6_000));
          let parallelDiscoverCtrl: AbortController | null = null;
          let parallelDiscoverTimer: ReturnType<typeof setTimeout> | null = null;
          let parallelOnParentAbort: (() => void) | null = null;
          let parallelDiscoverPromise: Promise<{ init: AcpInitSnapshot; catalog: AcpCatalogDiscovery }> | null = null;
          let parallelEnrichPromise: Promise<Record<string, ModelEffortOptions> | null> | null = null;
          let lastInit: AcpInitSnapshot | null = null;

          const startCatalogDiscovery = (ctrl: AbortController) =>
            discover(
              binary,
              "catalog",
              {
                env,
                ...(probeOptions?.extraArgs?.length ? { extraArgs: probeOptions.extraArgs } : {}),
                signal: ctrl.signal,
              },
              async (session, isolated) => {
                // Slow native launches may spend most of the discovery budget importing
                // the runtime. The enclosing discovery timer still bounds the whole session.
                const init = await session.probeInitialize(discoverBudgetMs);
                lastInit = init;
                const sweepOpts =
                  config.inlineEffortSweep && !busy ? { ...config.inlineEffortSweep, signal: ctrl.signal } : undefined;
                const catalog = await withTimeout(
                  session.discoverCatalog(init, isolated, undefined, sweepOpts),
                  catalogBudgetMs + (config.inlineEffortSweep?.maxBudgetMs ?? 0),
                  "acp catalog",
                );
                return { init, catalog };
              },
            );

          if (runParallelDiscovery) {
            parallelDiscoverCtrl = new AbortController();
            parallelOnParentAbort = () => parallelDiscoverCtrl?.abort(sig?.reason);
            sig?.addEventListener("abort", parallelOnParentAbort, { once: true });
            parallelDiscoverTimer = setTimeout(() => {
              parallelDiscoverCtrl?.abort(new Error(`acp discovery timed out after ${discoverBudgetMs}ms`));
            }, discoverBudgetMs);
            parallelDiscoverTimer.unref?.();
            parallelDiscoverPromise = startCatalogDiscovery(parallelDiscoverCtrl);
            // Attach a no-op rejection handler while `probeLogin` is in flight so early ACP failures never trigger unhandledRejection.
            parallelDiscoverPromise.catch(() => {});
            if (config.enrichCatalogEfforts) {
              parallelEnrichPromise = config
                .enrichCatalogEfforts(binary, env, parallelDiscoverCtrl.signal, probeOptions?.extraArgs)
                .catch(() => null);
            }
          }

          let report: ProbeLoginReport = config.probeLogin
            ? await config.probeLogin(binary, env, sig, probeOptions?.extraArgs)
            : { state: "unknown" };

          if (!report.auth) {
            report = { ...report, auth: buildDefaultAuth(report.state) };
          }

          const applyRateLimits = (
            accounts: AccountSummary[],
            liveRateLimits: RateLimitSummary | null,
          ): AccountSummary[] => {
            if (!liveRateLimits || accounts.length === 0) return accounts;
            return accounts.map((acct, index) =>
              index === 0 && !acct.rateLimits
                ? {
                    ...acct,
                    rateLimits: liveRateLimits,
                    ...(liveRateLimits.ordinaryUsageAllowed === false ? { status: "rate_limited" as const } : {}),
                  }
                : acct,
            );
          };

          const rateLimitPromise =
            config.readRateLimits && report.state !== "needs-login" && !sig?.aborted
              ? config.readRateLimits(binary, env, sig, probeOptions?.extraArgs).catch(() => null)
              : Promise.resolve(null);

          const shouldRunCatalog =
            config.modelCatalog && !report.models?.length && report.state !== "needs-login" && !sig?.aborted;

          if (!shouldRunCatalog && parallelDiscoverCtrl) {
            if (parallelDiscoverTimer) clearTimeout(parallelDiscoverTimer);
            if (parallelOnParentAbort) sig?.removeEventListener("abort", parallelOnParentAbort);
            parallelDiscoverCtrl.abort();
            parallelDiscoverCtrl = null;
            parallelDiscoverPromise = null;
            parallelEnrichPromise = null;
          }

          if (shouldRunCatalog) {
            const discoverCtrl = parallelDiscoverCtrl ?? new AbortController();
            const onParentAbort = parallelOnParentAbort ?? (() => discoverCtrl.abort(sig?.reason));
            if (!parallelDiscoverCtrl) {
              sig?.addEventListener("abort", onParentAbort, { once: true });
            }
            const discoverTimer =
              parallelDiscoverTimer ??
              setTimeout(() => {
                discoverCtrl.abort(new Error(`acp discovery timed out after ${discoverBudgetMs}ms`));
              }, discoverBudgetMs);
            discoverTimer.unref?.();
            try {
              const discoverPromise = parallelDiscoverPromise ?? startCatalogDiscovery(discoverCtrl);
              const enrichPromise =
                parallelEnrichPromise ??
                (config.enrichCatalogEfforts
                  ? config
                      .enrichCatalogEfforts(binary, env, discoverCtrl.signal, probeOptions?.extraArgs)
                      .catch(() => null)
                  : Promise.resolve(null));
              const [{ init, catalog }, enrichedEfforts, liveRateLimits] = await Promise.all([
                discoverPromise,
                enrichPromise,
                rateLimitPromise,
              ]);
              report = {
                ...report,
                ...(init.agentVersion ? { version: init.agentVersion } : {}),
                capabilities: mergeDynamicCapabilities(baseCapabilities, init),
                ...(report.auth
                  ? {
                      auth: {
                        ...report.auth,
                        methods: mergeAcpAuthMethods(report.auth.methods, init.authMethods),
                        ...(init.supportsLogout ? { canLogout: true } : {}),
                      },
                    }
                  : {}),
              };
              let finalModels = catalog.models;
              let allEffortsPopulated = catalog.allEffortsPopulated;
              if (enrichedEfforts && finalModels.length > 0) {
                let matchedAny = false;
                finalModels = finalModels.map((m) => {
                  const found = enrichedEfforts[m.id];
                  if (!found) return m;
                  matchedAny = true;
                  const supportsFast =
                    m.supportsFast === true || found.supportsFast === true ? true : found.supportsFast;
                  if (m.efforts.length > 0) {
                    return supportsFast !== undefined ? { ...m, supportsFast } : m;
                  }
                  return {
                    ...m,
                    efforts: found.efforts,
                    defaultEffort: found.defaultEffort,
                    ...(supportsFast !== undefined ? { supportsFast } : {}),
                    ...(found.efforts.length === 0 ? { effortsKnown: true } : {}),
                  };
                });
                if (matchedAny && finalModels.every((m) => m.efforts.length > 0 || m.effortsKnown === true)) {
                  allEffortsPopulated = true;
                }
              }
              const hasFastTier = catalog.hasFastTier || finalModels.some((m) => m.supportsFast === true);
              if (hasFastTier) {
                finalModels = finalModels.map((m) =>
                  m.supportsFast === undefined ? { ...m, supportsFast: false } : m,
                );
              }
              const baseProbeCaps = report.capabilities ?? baseCapabilities;
              const capabilities = {
                ...baseProbeCaps,
                ...(catalog.derivedFamilyEfforts || allEffortsPopulated
                  ? { modelEffortOptions: false }
                  : config.dynamicModelEffortOptions
                    ? { modelEffortOptions: Boolean(catalog.hasThoughtLevel && catalog.canProbeEfforts) }
                    : {}),
                ...(hasFastTier ? { fastTier: true } : {}),
              };
              const prevAuth = report.auth as ExecutorAuthInfo;
              let accounts = prevAuth.accounts;
              if (config.id === "agy") {
                if (accounts.length === 0) {
                  accounts = [
                    {
                      id: "agy-account",
                      provider: "google",
                      source: "native_store",
                      authKind: "subscription_oauth",
                      status: liveRateLimits?.ordinaryUsageAllowed === false ? "rate_limited" : "active",
                      email: null,
                      displayName: "Antigravity Account",
                      orgOrWorkspace: null,
                      plan: catalog.tierPlan,
                      endpoint: null,
                      expiresAt: null,
                      rateLimits: liveRateLimits,
                      isActive: true,
                    },
                  ];
                } else {
                  accounts = accounts.map((acct, index) => {
                    if (index !== 0) return acct;
                    const nextRl = acct.rateLimits ?? liveRateLimits;
                    return {
                      ...acct,
                      ...(catalog.tierPlan && !acct.plan ? { plan: catalog.tierPlan } : {}),
                      ...(nextRl ? { rateLimits: nextRl } : {}),
                      ...(nextRl?.ordinaryUsageAllowed === false ? { status: "rate_limited" as const } : {}),
                    };
                  });
                }
              } else {
                accounts = applyRateLimits(accounts, liveRateLimits);
              }
              report = {
                ...report,
                ...(capabilities ? { capabilities } : {}),
                state: report.state === "unknown" ? "ready" : report.state,
                models: finalModels,
                auth: {
                  ...prevAuth,
                  accounts,
                  activeAccountId: prevAuth.activeAccountId ?? accounts[0]?.id ?? null,
                  state: prevAuth.state === "unknown" ? "authenticated" : prevAuth.state,
                },
              };
            } catch (error) {
              const failedInit = lastInit as AcpInitSnapshot | null;
              if (failedInit) {
                report = {
                  ...report,
                  ...(failedInit.agentVersion ? { version: failedInit.agentVersion } : {}),
                  capabilities: mergeDynamicCapabilities(baseCapabilities, failedInit),
                  ...(report.auth
                    ? {
                        auth: {
                          ...report.auth,
                          methods: mergeAcpAuthMethods(report.auth.methods, failedInit.authMethods),
                          ...(failedInit.supportsLogout ? { canLogout: true } : {}),
                        },
                      }
                    : {}),
                };
              }
              if (error instanceof AgentError && error.code === "auth_required") {
                return {
                  state: "needs-login",
                  message: error.message,
                  models: [],
                  ...(report.version ? { version: report.version } : {}),
                  ...(report.capabilities ? { capabilities: report.capabilities } : {}),
                  auth: {
                    ...(report.auth as ExecutorAuthInfo),
                    state: "unauthenticated",
                    accounts: [],
                    activeAccountId: null,
                  },
                };
              }
              const liveRateLimits = await rateLimitPromise;
              if (liveRateLimits && report.auth) {
                const accounts = applyRateLimits(report.auth.accounts, liveRateLimits);
                if (accounts !== report.auth.accounts) {
                  report = {
                    ...report,
                    auth: {
                      ...report.auth,
                      accounts,
                    },
                  };
                }
              }
              // A local credential file alone cannot confirm that the runtime starts.
              // Preserve partial readiness only after a successful initialize.
              if (error instanceof AgentError && error.code === "unsupported") {
                // A non-isolated Agent without session/delete must not leave probe sessions behind.
                report.capabilities = {
                  ...(report.capabilities ?? baseCapabilities),
                  modelCatalog: false,
                  modelEffortOptions: false,
                };
              } else {
                const signedIn = report.state === "ready" || report.state === "partial";
                report = {
                  ...report,
                  state: failedInit && signedIn ? "partial" : "error",
                  probeFailure: failedInit ? "catalog" : "handshake",
                  message: errorMessage(discoverCtrl.signal.reason ?? error) || `${config.name} discovery failed`,
                };
              }
            } finally {
              clearTimeout(discoverTimer);
              sig?.removeEventListener("abort", onParentAbort);
            }
          } else if (!sig?.aborted) {
            // A signed-out CLI can still report its version and auth methods.
            // Keep even this initialize-only path in the same disposable home.
            const initPromise = discover(
              binary,
              "catalog",
              {
                env,
                ...(probeOptions?.extraArgs?.length ? { extraArgs: probeOptions.extraArgs } : {}),
                ...(sig ? { signal: sig } : {}),
              },
              (session) => session.probeInitialize(catalogBudgetMs),
            ).catch(() => null);

            const [init, liveRateLimits] = await Promise.all([initPromise, rateLimitPromise]);
            const prevAuth = report.auth as ExecutorAuthInfo;
            const accounts = applyRateLimits(prevAuth.accounts, liveRateLimits);
            if (init) {
              const mergedMethods = mergeAcpAuthMethods(prevAuth.methods, init.authMethods);
              report = {
                ...report,
                ...(init.agentVersion ? { version: init.agentVersion } : {}),
                capabilities: mergeDynamicCapabilities(baseCapabilities, init),
                auth: {
                  ...prevAuth,
                  accounts,
                  methods: mergedMethods,
                  ...(init.supportsLogout ? { canLogout: true } : {}),
                },
              };
            } else if (accounts !== prevAuth.accounts) {
              report = {
                ...report,
                auth: {
                  ...prevAuth,
                  accounts,
                },
              };
            }
          }
          return report;
        },
      }),
    auth: {
      async startProtocolLogin({ methodId, env, extraArgs }): Promise<AgentProtocolLoginHandle> {
        const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env });
        if (!launch) throw new AgentError("unsupported", `${config.name} (${config.command}) was not found`);
        const merged = { ...launch.env, ...env };
        const session = new AcpSession(
          config,
          launch.binary,
          {
            cwd: resolveSafeTempDir(merged),
            model: null,
            effort: null,
            permissionMode: baseCapabilities.permissionModes[0] ?? "ask",
            extraArgs,
          },
          merged,
        );
        const completed = session
          .authenticate(methodId)
          .then(() => ({ success: true, error: null }))
          .catch((error: unknown) => ({ success: false, error: errorMessage(error) }));
        return {
          browserUrl: null,
          deviceCode: null,
          completed,
          cancel: async () => session.close(),
        };
      },
      ...(switchAccount
        ? {
            async switchAccount({ accountId, provider, workspaceAccountId, env, extraArgs }) {
              const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env });
              if (!launch) throw new AgentError("unsupported", `${config.name} (${config.command}) was not found`);
              const merged = { ...launch.env, ...env };
              await switchAccount(
                launch.binary,
                { accountId, provider: provider ?? null, workspaceAccountId: workspaceAccountId ?? null },
                merged,
                extraArgs,
              );
            },
          }
        : {}),
      async logout({ provider, accountId, env, extraArgs }) {
        const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env });
        if (!launch) throw new AgentError("unsupported", `${config.name} (${config.command}) was not found`);
        const merged = { ...launch.env, ...env };
        if (config.logout) {
          await config.logout(
            launch.binary,
            { provider: provider ?? null, accountId: accountId ?? null },
            merged,
            extraArgs,
          );
          return;
        }
        if (config.logoutArgs?.length) {
          const res = await runCommand(launch.binary, [...config.logoutArgs, ...(extraArgs ?? [])], {
            env: merged,
            timeoutMs: 10_000,
          });
          if (res.ok) return;
        }
        const session = new AcpSession(
          config,
          launch.binary,
          {
            cwd: resolveSafeTempDir(merged),
            model: null,
            effort: null,
            permissionMode: baseCapabilities.permissionModes[0] ?? "ask",
            extraArgs,
          },
          merged,
        );
        await session.logoutProtocol();
      },
      ...(readRateLimitsFn
        ? {
            async readRateLimits(env, extraArgs, signal) {
              if (signal?.aborted) return null;
              const mergedInput = { ...options.env, ...env };
              const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env: mergedInput });
              if (!launch) return null;
              return readRateLimitsFn(launch.binary, { ...launch.env, ...mergedInput }, signal, extraArgs).catch(
                () => null,
              );
            },
          }
        : {}),
      async probeProfile(env, extraArgs, signal) {
        if (!config.probeLogin) return { state: "unknown", account: null };
        const mergedInput = { ...options.env, ...env };
        const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env: mergedInput });
        if (!launch) return { state: "unknown", account: null };
        const merged = { ...launch.env, ...mergedInput };
        const report = await config.probeLogin(launch.binary, merged, signal, extraArgs);
        let account = report.auth?.accounts[0] ?? null;
        if (config.readRateLimits && account && !account.rateLimits && report.state !== "needs-login") {
          const rl = await config.readRateLimits(launch.binary, merged, signal, extraArgs).catch(() => null);
          if (rl) {
            account = {
              ...account,
              rateLimits: rl,
              ...(rl.ordinaryUsageAllowed === false ? { status: "rate_limited" as const } : {}),
            };
          }
        }
        return {
          state:
            report.auth?.state ??
            (report.state === "ready"
              ? "authenticated"
              : report.state === "needs-login"
                ? "unauthenticated"
                : "unknown"),
          account,
        };
      },
    },
    start: (opts) => open(opts, null),
    resume: (ref, opts) => open(opts, ref.nativeId),
    fork: (ref, opts) => open(opts, null, ref.nativeId, Boolean(opts.forkOnly)),
    async listCommands(cwd, opts): Promise<SlashCommand[]> {
      const launch = await resolveAgentLaunch(config.id, config.command, options, opts?.binaryOverride);
      if (!launch) return [];
      let env: NodeJS.ProcessEnv = opts?.env ? { ...launch.env, ...opts.env } : launch.env;
      if (opts?.library) {
        if (config.id === "opencode") env = await stageOpenCodeLibrary(opts.library, env);
        else if (config.id === "gemini") env = await stageGeminiLibrary(opts.library, env);
        else env = await stageGenericAcpLibrary(opts.library, env, config.id);
      }
      return discover(
        launch.binary,
        "commands",
        {
          cwd,
          env,
          ...(opts?.extraArgs ? { extraArgs: opts.extraArgs } : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
        },
        (session, isolated) => session.discoverCommands(isolated, opts?.signal),
      );
    },
    async listNativeSessions(cwd, opts): Promise<NativeSessionSummary[]> {
      if (opts?.signal?.aborted) return [];
      const env = opts?.env ? { ...options.env, ...opts.env } : options.env;
      const limit = opts?.limit ?? 30;
      const scope = opts?.scope ?? "workspace";
      if (config.id === "agy") {
        const diskMatched = await discoverAgyDiskSessions(cwd, env, opts?.extraArgs ?? [], {
          limit,
          scope,
          ...(opts?.signal ? { signal: opts.signal } : {}),
          ...(opts?.queryReadOnlySqlite ? { queryReadOnlySqlite: opts.queryReadOnlySqlite } : {}),
        }).catch(() => []);
        if (diskMatched.length > 0 || !env[binaryOverrideVar(config.id)]) return diskMatched;
      }
      if (config.id === "grok") {
        const targetCwd = scope === "workspace" ? await normalizeCwdKey(cwd) : null;
        const discovered = await discoverDiskNativeSessions(
          [{ executor: "grok", rootDir: resolveGrokSessionsRoot(env), profileName: null }],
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
        if (matched.length > 0 || !env[binaryOverrideVar(config.id)]) return matched;
      }
      if (opts?.signal?.aborted) return [];
      const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env });
      if (!launch || opts?.signal?.aborted) return [];
      const session = new AcpSession(
        config,
        launch.binary,
        {
          cwd,
          model: null,
          effort: null,
          permissionMode: baseCapabilities.permissionModes[0] ?? "ask",
          ...(opts?.extraArgs?.length ? { extraArgs: opts.extraArgs } : {}),
        },
        { ...launch.env, ...env },
      );
      return session.listSessions(cwd, limit, opts?.signal);
    },
    async readNativeHistory(ref, cwd, envOverride, extraArgs): Promise<NativeHistoryTurn[]> {
      const env = envOverride ? { ...options.env, ...envOverride } : options.env;
      if (config.id === "agy") {
        const diskTurns = await readAgyDiskHistory(ref.nativeId, env, extraArgs ?? [], cwd);
        if (diskTurns !== null) return diskTurns;
      }
      if (config.id === "grok") {
        const disk = await readDiskNativeHistoryPage({
          executor: "grok",
          nativeId: ref.nativeId,
          cwd,
          limit: 500,
          env,
        });
        if (disk.sourceBytes !== null) return disk.turns;
      }
      const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env });
      if (!launch) return [];
      const session = new AcpSession(
        config,
        launch.binary,
        {
          cwd,
          model: null,
          effort: null,
          permissionMode: baseCapabilities.permissionModes[0] ?? "ask",
          ...(extraArgs?.length ? { extraArgs } : {}),
        },
        { ...launch.env, ...env },
      );
      return session.readHistory(ref.nativeId);
    },
    ...(config.id === "grok"
      ? {
          async readNativeHistoryPage(
            ref: NativeRef,
            cwd: string,
            opts?: {
              beforeTurn?: number;
              limit?: number;
              filePath?: string | null;
              env?: NodeJS.ProcessEnv;
              extraArgs?: string[];
            },
          ) {
            const env = opts?.env ? { ...options.env, ...opts.env } : options.env;
            const disk = await readDiskNativeHistoryPage({
              executor: "grok",
              nativeId: ref.nativeId,
              filePath: opts?.filePath ?? null,
              cwd,
              ...(opts?.beforeTurn !== undefined ? { beforeTurn: opts.beforeTurn } : {}),
              ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
              env,
            });
            if (disk.sourceBytes !== null) return disk;
            const launch = await resolveAgentLaunch(config.id, config.command, { ...options, env });
            const turns = launch
              ? await new AcpSession(
                  config,
                  launch.binary,
                  {
                    cwd,
                    model: null,
                    effort: null,
                    permissionMode: baseCapabilities.permissionModes[0] ?? "ask",
                    ...(opts?.extraArgs?.length ? { extraArgs: opts.extraArgs } : {}),
                  },
                  { ...launch.env, ...env },
                ).readHistory(ref.nativeId)
              : [];
            return paginateNativeHistoryTurns(turns, {
              ...(opts?.beforeTurn !== undefined ? { beforeTurn: opts.beforeTurn } : {}),
              ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
              truncatedLargeFile: false,
              sourceBytes: null,
            });
          },
        }
      : {}),
  };
}
