// Secret-free native gateway & custom provider config inspection across external Agent CLIs.
// Detects gateways stored in native config files (OMP models.yml, Goose custom_providers,
// Claude settings.json, Codex config.toml, OpenCode opencode.json, Pi models.json, Cline
// globalState.json, Gemini .env, Grok config.toml, Copilot providers.json, Hermes config.yaml)
// without ever returning or logging secret token values.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ExecutorId } from "@ramulus/core";
import stripJsonComments from "strip-json-comments";
import { parse as parseYaml } from "yaml";
import { miniMaxConfigDir } from "./acp-discovery.ts";
import { type JsonObject, obj, parseLine, str } from "./json.ts";

const PLACEHOLDER_SECRET_RE =
  /^(?:null|~|none|false|true|\$\{[^}]+\}|\$[A-Z0-9_]+|<[^>]+>|your[_-]?api[_-]?key|changeme|placeholder|replace[_-]?me|sk-xxx+|xxx+)$/i;

export function isMeaningfulGatewaySecret(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw
    .trim()
    .replace(/^["']|["']$/g, "")
    .trim();
  if (!trimmed || trimmed.length < 3) return false;
  if (PLACEHOLDER_SECRET_RE.test(trimmed)) return false;
  return true;
}

export function isLoopbackUrl(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/** A local ACP gateway must not expose credentials or route through a config template. */
export function isLocalMagpieEndpoint(raw: string): boolean {
  if (!isLoopbackUrl(raw) || /[{}?#]/.test(raw)) return false;
  const url = new URL(raw);
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
}

export function safeGatewayOriginLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.host || rawUrl.trim();
  } catch {
    return (
      rawUrl
        .trim()
        .replace(/^https?:\/\//i, "")
        .split("/")[0] || rawUrl.trim()
    );
  }
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function resolveEnvVarRef(raw: string, env: NodeJS.ProcessEnv): boolean {
  const trimmed = unquoteScalar(raw);
  const match = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(trimmed);
  if (match?.[1]) {
    return isMeaningfulGatewaySecret(env[match[1]]);
  }
  // OMP/Pi also accept bare uppercase ENV_VAR names like `OPENAI_API_KEY` as apiKey references.
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(trimmed) && trimmed in env) {
    return isMeaningfulGatewaySecret(env[trimmed]);
  }
  return false;
}

async function readTextSafe(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

async function readJsonSafe(path: string): Promise<unknown> {
  const raw = await readTextSafe(path);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function resolveHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

// ── OMP (Oh My Pi) models.yml & config.yml ──

export interface OmpYamlProvider {
  id: string;
  baseUrl: string | null;
  api: string | null;
  hasInlineApiKey: boolean;
  hasResolvedEnvKey: boolean;
  hasAuthHeader: boolean;
  isLoopback: boolean;
  modelCount: number;
}

export function parseOmpModelsYamlProviders(raw: string, env: NodeJS.ProcessEnv = {}): OmpYamlProvider[] {
  const lines = raw.split(/\r?\n/);
  const providers: OmpYamlProvider[] = [];
  let inProviders = false;
  let providersIndent = -1;
  let current: OmpYamlProvider | null = null;
  let currentIndent = -1;
  let inHeaders = false;
  let headersIndent = -1;
  let inModels = false;
  let modelsIndent = -1;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (!inProviders) {
      if (/^providers\s*:\s*(?:#.*)?$/.test(trimmed)) {
        inProviders = true;
        providersIndent = indent;
      }
      continue;
    }

    if (indent <= providersIndent) {
      inProviders = false;
      current = null;
      inHeaders = false;
      inModels = false;
      if (/^providers\s*:\s*(?:#.*)?$/.test(trimmed)) {
        inProviders = true;
        providersIndent = indent;
      }
      continue;
    }

    // Provider key directly inside `providers:`
    if (current === null || indent <= currentIndent) {
      const provMatch = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*:\s*(?:#.*)?$/.exec(trimmed);
      if (provMatch && !trimmed.startsWith("-")) {
        const id = (provMatch[1] ?? provMatch[2] ?? provMatch[3] ?? "").trim();
        if (id) {
          current = {
            id,
            baseUrl: null,
            api: null,
            hasInlineApiKey: false,
            hasResolvedEnvKey: false,
            hasAuthHeader: false,
            isLoopback: false,
            modelCount: 0,
          };
          currentIndent = indent;
          inHeaders = false;
          inModels = false;
          providers.push(current);
          continue;
        }
      }
      current = null;
      continue;
    }

    if (inHeaders && indent <= headersIndent) inHeaders = false;
    if (inModels && indent <= modelsIndent) inModels = false;

    if (inHeaders) {
      const hdrMatch = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*:\s*(.+)$/.exec(trimmed);
      if (hdrMatch) {
        const key = (hdrMatch[1] ?? hdrMatch[2] ?? hdrMatch[3] ?? "").toLowerCase();
        const val = hdrMatch[4] ?? "";
        if (
          (key === "authorization" || key === "x-api-key" || key === "api-key") &&
          (isMeaningfulGatewaySecret(val) || resolveEnvVarRef(val, env))
        ) {
          current.hasAuthHeader = true;
        }
      }
      continue;
    }

    if (inModels) {
      if (trimmed.startsWith("- ")) current.modelCount++;
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv?.[1]) continue;
    const key = kv[1];
    const rest = (kv[2] ?? "").trim();

    if (/^(?:baseUrl|base_url)$/i.test(key) && rest) {
      const url = unquoteScalar(rest);
      if (/^https?:\/\//i.test(url)) {
        current.baseUrl = url;
        current.isLoopback = isLoopbackUrl(url);
      }
    } else if (/^api$/i.test(key) && rest) {
      current.api = unquoteScalar(rest) || null;
    } else if (/^(?:apiKey|api_key|token|authToken)$/i.test(key) && rest) {
      if (resolveEnvVarRef(rest, env)) {
        current.hasResolvedEnvKey = true;
      } else if (isMeaningfulGatewaySecret(rest)) {
        current.hasInlineApiKey = true;
      }
    } else if (/^headers$/i.test(key)) {
      inHeaders = true;
      headersIndent = indent;
    } else if (/^models$/i.test(key)) {
      inModels = true;
      modelsIndent = indent;
    }
  }

  return providers;
}

export function parseOmpDefaultProvider(configYaml: string): string | null {
  const lines = configYaml.split(/\r?\n/);
  let inModelRoles = false;
  let rolesIndent = -1;
  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();
    if (/^modelRoles\s*:\s*(?:#.*)?$/.test(trimmed)) {
      inModelRoles = true;
      rolesIndent = indent;
      continue;
    }
    if (inModelRoles) {
      if (indent <= rolesIndent) {
        inModelRoles = false;
      } else {
        const m = /^default\s*:\s*(.+)$/.exec(trimmed);
        if (m?.[1]) {
          const val = unquoteScalar(m[1]);
          const slash = val.indexOf("/");
          if (slash > 0) return val.slice(0, slash).trim();
        }
      }
    }
    if (!inModelRoles) {
      const m = /^(?:defaultModel|model)\s*:\s*(.+)$/.exec(trimmed);
      if (m?.[1]) {
        const val = unquoteScalar(m[1]);
        const slash = val.indexOf("/");
        if (slash > 0) return val.slice(0, slash).trim();
      }
    }
  }
  return null;
}

/** Strips inline `apiKey` / `api_key` / auth header lines when cloning `models.yml` into an isolated profile. */
export function stripYamlInlineApiKeys(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      if (/^(?:apiKey|api_key|token|authToken)\s*:/i.test(trimmed)) return false;
      if (/^(?:"?(?:authorization|x-api-key|api-key)"?)\s*:/i.test(trimmed)) return false;
      return true;
    })
    .join("\n");
}

/** Strips inline `apiKey` / `headers` credentials when cloning Pi `models.json` into an isolated profile. */
export function stripJsonProviderSecrets(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return raw;
    const providers = parsed.providers;
    if (providers && typeof providers === "object" && !Array.isArray(providers)) {
      const sanitizedProviders: Record<string, unknown> = {};
      for (const [id, value] of Object.entries(providers as Record<string, unknown>)) {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          const copy = { ...(value as Record<string, unknown>) };
          delete copy.apiKey;
          delete copy.api_key;
          delete copy.token;
          if (copy.headers && typeof copy.headers === "object" && !Array.isArray(copy.headers)) {
            const cleanHeaders: Record<string, unknown> = {};
            for (const [hk, hv] of Object.entries(copy.headers as Record<string, unknown>)) {
              if (!/^(?:authorization|x-api-key|api-key)$/i.test(hk)) cleanHeaders[hk] = hv;
            }
            copy.headers = cleanHeaders;
          }
          sanitizedProviders[id] = copy;
        } else {
          sanitizedProviders[id] = value;
        }
      }
      return `${JSON.stringify({ ...parsed, providers: sanitizedProviders }, null, 2)}\n`;
    }
    return raw;
  } catch {
    return raw;
  }
}

// ── Claude Code settings.json env block ──

export interface ClaudeSettingsGatewayInfo {
  model: string | null;
  effortLevel: string | null;
  baseUrl: string | null;
  hasApiKey: boolean;
  hasAuthToken: boolean;
  hasOAuthToken: boolean;
  hasApiKeyHelper: boolean;
  hasAuthHeader: boolean;
  hasCloudAuth: boolean;
  cloudProvider: string | null;
  fromSettingsFile: boolean;
}

function isTruthyFlag(value: string | undefined): boolean {
  if (!value) return false;
  const v = value.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function hasCustomAuthHeader(raw: string | undefined): boolean {
  if (!raw?.trim()) return false;
  return raw.split(/\r?\n/).some((line) => {
    const idx = line.indexOf(":");
    if (idx <= 0) return false;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    return (key === "authorization" || key === "x-api-key" || key === "api-key") && isMeaningfulGatewaySecret(val);
  });
}

export async function readClaudeSettingsEnv(env: NodeJS.ProcessEnv): Promise<ClaudeSettingsGatewayInfo> {
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || join(resolveHome(env), ".claude");
  const [baseJson, localJson] = await Promise.all([
    readJsonSafe(join(claudeDir, "settings.json")),
    readJsonSafe(join(claudeDir, "settings.local.json")),
  ]);
  const settingsEnv: Record<string, string> = {};
  let settingsApiKeyHelper = false;
  let model = "";
  let effortLevel = "";
  for (const doc of [baseJson, localJson]) {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) continue;
    const rec = doc as JsonObject;
    model = str(rec.model).trim() || model;
    effortLevel = str(rec.effortLevel).trim() || effortLevel;
    if (str(rec.apiKeyHelper).trim().length > 0) settingsApiKeyHelper = true;
    const rawEnv = obj(rec.env);
    for (const [k, v] of Object.entries(rawEnv)) {
      if (typeof v === "string" && v.trim()) settingsEnv[k] = v.trim();
    }
  }

  const baseUrl = env.ANTHROPIC_BASE_URL?.trim() || settingsEnv.ANTHROPIC_BASE_URL || null;
  const hasApiKeyHelper =
    !isTruthyFlag(env.CLAUDE_CODE_API_KEY_HELPER_DISABLED) &&
    !isTruthyFlag(settingsEnv.CLAUDE_CODE_API_KEY_HELPER_DISABLED) &&
    settingsApiKeyHelper;
  const hasOAuthToken =
    isMeaningfulGatewaySecret(env.CLAUDE_CODE_OAUTH_TOKEN) ||
    isMeaningfulGatewaySecret(settingsEnv.CLAUDE_CODE_OAUTH_TOKEN);
  const hasAuthHeader =
    hasCustomAuthHeader(env.ANTHROPIC_CUSTOM_HEADERS) || hasCustomAuthHeader(settingsEnv.ANTHROPIC_CUSTOM_HEADERS);
  const fromSettingsFile = Boolean(
    !env.ANTHROPIC_BASE_URL?.trim() &&
      !env.ANTHROPIC_API_KEY?.trim() &&
      !env.ANTHROPIC_AUTH_TOKEN?.trim() &&
      !env.CLAUDE_CODE_OAUTH_TOKEN?.trim() &&
      (settingsEnv.ANTHROPIC_BASE_URL ||
        settingsEnv.ANTHROPIC_API_KEY ||
        settingsEnv.ANTHROPIC_AUTH_TOKEN ||
        settingsEnv.CLAUDE_CODE_OAUTH_TOKEN ||
        settingsEnv.ANTHROPIC_CUSTOM_HEADERS ||
        hasApiKeyHelper),
  );
  const hasApiKey =
    isMeaningfulGatewaySecret(env.ANTHROPIC_API_KEY) || isMeaningfulGatewaySecret(settingsEnv.ANTHROPIC_API_KEY);
  const hasAuthToken =
    isMeaningfulGatewaySecret(env.ANTHROPIC_AUTH_TOKEN) || isMeaningfulGatewaySecret(settingsEnv.ANTHROPIC_AUTH_TOKEN);
  const useBedrock = isTruthyFlag(env.CLAUDE_CODE_USE_BEDROCK) || isTruthyFlag(settingsEnv.CLAUDE_CODE_USE_BEDROCK);
  const useVertex = isTruthyFlag(env.CLAUDE_CODE_USE_VERTEX) || isTruthyFlag(settingsEnv.CLAUDE_CODE_USE_VERTEX);
  const useFoundry = isTruthyFlag(env.CLAUDE_CODE_USE_FOUNDRY) || isTruthyFlag(settingsEnv.CLAUDE_CODE_USE_FOUNDRY);
  const hasCloudAuth = useBedrock || useVertex || useFoundry;
  const cloudProvider = useBedrock ? "bedrock" : useVertex ? "vertex" : useFoundry ? "foundry" : null;

  return {
    model: env.ANTHROPIC_MODEL?.trim() || settingsEnv.ANTHROPIC_MODEL || model || null,
    effortLevel: env.CLAUDE_CODE_EFFORT_LEVEL?.trim() || settingsEnv.CLAUDE_CODE_EFFORT_LEVEL || effortLevel || null,
    baseUrl,
    hasApiKey,
    hasAuthToken,
    hasOAuthToken,
    hasApiKeyHelper,
    hasAuthHeader,
    hasCloudAuth,
    cloudProvider,
    fromSettingsFile,
  };
}

// ── Codex config.toml gateway & model_providers ──

export interface CodexConfigGatewayInfo {
  provider: string | null;
  baseUrl: string | null;
  hasEnvKey: boolean;
  hasInlineToken: boolean;
  hasAuthHeader: boolean;
  isLoopback: boolean;
}

export async function readCodexConfigGateway(env: NodeJS.ProcessEnv): Promise<CodexConfigGatewayInfo> {
  const codexHome = env.CODEX_HOME?.trim() || join(resolveHome(env), ".codex");
  const raw = await readTextSafe(join(codexHome, "config.toml"));
  if (!raw) {
    const baseUrl = env.OPENAI_BASE_URL?.trim() || null;
    return {
      provider: null,
      baseUrl,
      hasEnvKey: isMeaningfulGatewaySecret(env.OPENAI_API_KEY),
      hasInlineToken: false,
      hasAuthHeader: false,
      isLoopback: isLoopbackUrl(baseUrl),
    };
  }

  let topModelProvider: string | null = null;
  let topBaseUrl: string | null = null;
  let section: string | null = null;
  let subSection: "headers" | "env_headers" | null = null;
  const providers = new Map<
    string,
    {
      name: string | null;
      baseUrl: string | null;
      envKey: string | null;
      bearerEnvVar: string | null;
      hasInlineToken: boolean;
      hasAuthHeader: boolean;
    }
  >();
  const ensureProvider = (id: string) => {
    let entry = providers.get(id);
    if (!entry) {
      entry = {
        name: null,
        baseUrl: null,
        envKey: null,
        bearerEnvVar: null,
        hasInlineToken: false,
        hasAuthHeader: false,
      };
      providers.set(id, entry);
    }
    return entry;
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      subSection = null;
      const m =
        /^\[model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))(?:\.(http_headers|env_http_headers))?\]\s*(?:#.*)?$/.exec(
          line,
        );
      if (m) {
        section = (m[1] ?? m[2] ?? m[3] ?? "").trim();
        if (section) {
          ensureProvider(section);
          if (m[4] === "http_headers") subSection = "headers";
          else if (m[4] === "env_http_headers") subSection = "env_headers";
        }
      } else {
        section = "__other__";
      }
      continue;
    }
    const kv = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = (kv[1] ?? kv[2] ?? kv[3] ?? "").trim();
    const rawVal = (kv[4] ?? "").trim();
    if (!key || !rawVal) continue;
    const val = unquoteScalar(rawVal);
    if (section === null) {
      if (key === "model_provider" && val) topModelProvider = val;
      if (key === "openai_base_url" && /^https?:\/\//i.test(val)) topBaseUrl = val;
    } else if (section !== "__other__") {
      const entry = providers.get(section);
      if (!entry) continue;
      if (subSection === "headers") {
        if (/^(?:authorization|x-api-key|api-key)$/i.test(key) && isMeaningfulGatewaySecret(val)) {
          entry.hasAuthHeader = true;
        }
        continue;
      }
      if (subSection === "env_headers") {
        if (/^(?:authorization|x-api-key|api-key)$/i.test(key) && val && isMeaningfulGatewaySecret(env[val])) {
          entry.hasAuthHeader = true;
        }
        continue;
      }
      if (key === "name" && val) entry.name = val;
      if (key === "base_url" && /^https?:\/\//i.test(val)) entry.baseUrl = val;
      if (key === "env_key" && val) entry.envKey = val;
      if (key === "bearer_token_env_var" && val) entry.bearerEnvVar = val;
      if ((key === "experimental_bearer_token" || key === "api_key") && isMeaningfulGatewaySecret(val)) {
        entry.hasInlineToken = true;
      }
      if (key === "http_headers" && rawVal.startsWith("{")) {
        if (/(?:authorization|x-api-key|api-key)\s*["']?\s*=\s*["'][^"']{3,}["']/i.test(rawVal)) {
          entry.hasAuthHeader = true;
        }
      }
      if (key === "env_http_headers" && rawVal.startsWith("{")) {
        const refMatch = /(?:authorization|x-api-key|api-key)\s*["']?\s*=\s*["']([A-Za-z_][A-Za-z0-9_]*)["']/i.exec(
          rawVal,
        );
        if (refMatch?.[1] && isMeaningfulGatewaySecret(env[refMatch[1]])) {
          entry.hasAuthHeader = true;
        }
      }
    }
  }

  const activeEntry = topModelProvider ? providers.get(topModelProvider) : null;
  const fallbackEntry = !activeEntry && providers.size === 1 ? [...providers.values()][0] : null;
  const chosen = activeEntry ?? fallbackEntry;
  const baseUrl = env.OPENAI_BASE_URL?.trim() || chosen?.baseUrl || topBaseUrl || null;
  const hasEnvKey = Boolean(
    (chosen?.envKey && isMeaningfulGatewaySecret(env[chosen.envKey])) ||
      (chosen?.bearerEnvVar && isMeaningfulGatewaySecret(env[chosen.bearerEnvVar])) ||
      isMeaningfulGatewaySecret(env.OPENAI_API_KEY),
  );
  return {
    provider: chosen?.name || topModelProvider || null,
    baseUrl,
    hasEnvKey,
    hasInlineToken: Boolean(chosen?.hasInlineToken),
    hasAuthHeader: Boolean(chosen?.hasAuthHeader),
    isLoopback: isLoopbackUrl(baseUrl),
  };
}

// ── Goose custom_providers/*.json ──

export interface GooseCustomProviderInfo {
  id: string;
  name: string;
  displayName: string;
  baseUrl: string | null;
  requiresAuth: boolean;
  hasAuthHeader: boolean;
  hasEnvKey: boolean;
  apiKeyEnv: string | null;
  modelCount: number;
  isActive: boolean;
}

export async function readGooseCustomProviders(
  gooseDir: string,
  activeProvider: string | null,
  env: NodeJS.ProcessEnv,
): Promise<GooseCustomProviderInfo[]> {
  const customDir = join(gooseDir, "custom_providers");
  let files: string[];
  try {
    files = await readdir(customDir);
  } catch {
    return [];
  }
  const results: GooseCustomProviderInfo[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const raw = await readJsonSafe(join(customDir, file));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const doc = raw as JsonObject;
    const id = str(doc.name) || file.replace(/\.json$/i, "");
    const displayName = str(doc.display_name) || str(doc.displayName) || id;
    const baseUrl = str(doc.base_url) || str(doc.baseUrl) || null;
    const requiresAuth = doc.requires_auth !== false;
    const apiKeyEnv = str(doc.api_key_env) || str(doc.apiKeyEnv) || null;
    const hasEnvKey = Boolean(apiKeyEnv && isMeaningfulGatewaySecret(env[apiKeyEnv]));
    const headers = obj(doc.headers);
    const hasAuthHeader = Object.entries(headers).some(
      ([hk, hv]) =>
        /^(?:authorization|x-api-key|api-key)$/i.test(hk) && typeof hv === "string" && isMeaningfulGatewaySecret(hv),
    );
    const models = Array.isArray(doc.models) ? doc.models.length : 0;
    const isActive = Boolean(
      activeProvider &&
        (activeProvider.toLowerCase() === id.toLowerCase() ||
          activeProvider.toLowerCase() === displayName.toLowerCase()),
    );
    results.push({
      id,
      name: id,
      displayName,
      baseUrl: baseUrl && /^https?:\/\//i.test(baseUrl) ? baseUrl : null,
      requiresAuth,
      hasAuthHeader,
      hasEnvKey,
      apiKeyEnv,
      modelCount: models,
      isActive,
    });
  }
  results.sort((a, b) => Number(b.isActive) - Number(a.isActive));
  return results;
}

// ── Cline globalState.json gateway detection ──

export interface ClineGatewayInfo {
  baseUrl: string | null;
  provider: string | null;
  hasAuthHeader: boolean;
}

export function detectClineGateway(globalStateJson: unknown, providerStore?: unknown): ClineGatewayInfo {
  const store = obj(providerStore);
  const active = str(store.lastUsedProvider);
  const settings = obj(obj(obj(store.providers)[active]).settings);
  if (/^[a-z0-9_.-]{1,96}$/i.test(active) && Object.keys(settings).length) {
    const raw = str(settings.baseUrl);
    const url = URL.canParse(raw) ? new URL(raw) : null;
    return {
      provider: active,
      baseUrl:
        url && /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash
          ? raw
          : null,
      hasAuthHeader: isMeaningfulGatewaySecret(str(settings.apiKey)),
    };
  }
  if (!globalStateJson || typeof globalStateJson !== "object" || Array.isArray(globalStateJson)) {
    return { baseUrl: null, provider: null, hasAuthHeader: false };
  }
  const doc = globalStateJson as JsonObject;
  const provider = str(doc.actModeApiProvider) || str(doc.planModeApiProvider) || str(doc.apiProvider) || null;
  const candidateUrls = [
    str(doc.openAiBaseUrl),
    str(doc.anthropicBaseUrl),
    str(doc.liteLlmBaseUrl),
    str(doc.ollamaBaseUrl),
    str(doc.lmStudioBaseUrl),
    str(doc.o3MiniBaseUrl),
  ].filter((u) => /^https?:\/\//i.test(u));
  const baseUrl = candidateUrls[0] || null;
  const headers = obj(doc.openAiHeaders);
  const hasAuthHeader = Object.entries(headers).some(
    ([hk, hv]) =>
      /^(?:authorization|x-api-key|api-key)$/i.test(hk) && typeof hv === "string" && isMeaningfulGatewaySecret(hv),
  );
  return { baseUrl, provider, hasAuthHeader };
}

// ── Gemini .env inspection ──

export async function readGeminiDotEnvInfo(
  geminiDir: string,
): Promise<{ hasApiKey: boolean; baseUrl: string | null; hasVertex: boolean }> {
  const raw = await readTextSafe(join(geminiDir, ".env"));
  if (!raw) return { hasApiKey: false, baseUrl: null, hasVertex: false };
  let hasApiKey = false;
  let baseUrl: string | null = null;
  let hasVertex = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const key = match[1];
    const val = unquoteScalar(match[2]);
    if ((key === "GEMINI_API_KEY" || key === "GOOGLE_API_KEY") && isMeaningfulGatewaySecret(val)) {
      hasApiKey = true;
    } else if (key === "GOOGLE_GEMINI_BASE_URL" && /^https?:\/\//i.test(val)) {
      baseUrl = val;
    } else if (key === "GOOGLE_GENAI_USE_VERTEXAI" && isTruthyFlag(val)) {
      hasVertex = true;
    }
  }
  return { hasApiKey, baseUrl, hasVertex };
}

// ── CodeBuddy shared native OAuth session inspection ──

export interface CodebuddySharedAuthSession {
  email: string | null;
  nickname: string | null;
  uid: string | null;
  enterpriseName: string | null;
  authType: string | null;
}

const CODEBUDDY_AUTH_BACKUP_RE = /\.\d{4}-\d{2}-\d{2}T/;

export function resolveCodebuddySharedAuthDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const home = resolveHome(env);
  const explicitDir = env.CODEBUDDY_CONFIG_DIR?.trim();
  if (explicitDir && resolve(explicitDir) !== resolve(join(home, ".codebuddy"))) {
    return null;
  }
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth");
  }
  if (platform === "win32") {
    return join(
      env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local"),
      "CodeBuddyExtension",
      "Data",
      "Public",
      "auth",
    );
  }
  return join(
    env.XDG_DATA_HOME?.trim() || join(home, ".local", "share"),
    "CodeBuddyExtension",
    "Data",
    "Public",
    "auth",
  );
}

export function readCodebuddySharedAuthSessionSync(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): CodebuddySharedAuthSession | null {
  const authDir = resolveCodebuddySharedAuthDir(env, platform);
  if (!authDir) return null;
  let entries: string[];
  try {
    entries = readdirSync(authDir);
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.endsWith(".info") || CODEBUDDY_AUTH_BACKUP_RE.test(entry)) continue;
    const filePath = join(authDir, entry);
    if (existsSync(`${filePath}.logged-out`)) continue;
    try {
      const parsed = obj(JSON.parse(readFileSync(filePath, "utf8")) as unknown);
      const auth = obj(parsed.auth);
      const account = obj(parsed.account);
      if (Object.keys(auth).length === 0 || Object.keys(account).length === 0) continue;
      return {
        email: str(account.email) || null,
        nickname: str(account.nickname) || str(account.name) || null,
        uid: str(account.uid) || str(account.userId) || null,
        enterpriseName: str(account.enterpriseName) || str(account.departmentFullName) || null,
        authType: str(account.type) || null,
      };
    } catch {
      // ignore malformed or unreadable files
    }
  }
  return null;
}

// ── Unified native config gateway detection (for provenance & local discovery) ──

export interface NativeDetectedGateway {
  baseUrl: string;
  label: string;
  provider: string | null;
}

export async function detectNativeGatewayForExecutor(
  executor: ExecutorId,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NativeDetectedGateway | null> {
  const home = resolveHome(env);
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");

  switch (executor) {
    case "claude": {
      const info = await readClaudeSettingsEnv(env);
      if (info.baseUrl) {
        return { baseUrl: info.baseUrl, label: safeGatewayOriginLabel(info.baseUrl), provider: "anthropic" };
      }
      return null;
    }
    case "codex": {
      const info = await readCodexConfigGateway(env);
      if (info.baseUrl) {
        return { baseUrl: info.baseUrl, label: safeGatewayOriginLabel(info.baseUrl), provider: info.provider };
      }
      return null;
    }
    case "omp": {
      const ompDir = env.OMP_AGENT_DIR?.trim() || join(home, ".omp", "agent");
      const [modelsRaw, cfgRaw] = await Promise.all([
        readTextSafe(join(ompDir, "models.yml")),
        readTextSafe(join(ompDir, "config.yml")),
      ]);
      if (!modelsRaw) return null;
      const providers = parseOmpModelsYamlProviders(modelsRaw, env).filter((p) => p.baseUrl);
      if (providers.length === 0) return null;
      const defaultProv = cfgRaw ? parseOmpDefaultProvider(cfgRaw) : null;
      const chosen =
        (defaultProv ? providers.find((p) => p.id.toLowerCase() === defaultProv.toLowerCase()) : null) ??
        providers.find((p) => p.hasInlineApiKey || p.hasResolvedEnvKey || p.hasAuthHeader) ??
        providers[0];
      if (!chosen?.baseUrl) return null;
      return { baseUrl: chosen.baseUrl, label: safeGatewayOriginLabel(chosen.baseUrl), provider: chosen.id };
    }
    case "pi": {
      const piDir = env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent");
      const parsed = await readJsonSafe(join(piDir, "models.json"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const providers = obj((parsed as JsonObject).providers);
      for (const [id, rawCfg] of Object.entries(providers)) {
        const cfg = obj(rawCfg);
        const baseUrl = str(cfg.baseUrl) || str(cfg.base_url);
        if (baseUrl && /^https?:\/\//i.test(baseUrl)) {
          return { baseUrl, label: safeGatewayOriginLabel(baseUrl), provider: id };
        }
      }
      return null;
    }
    case "minimax-code": {
      const source = await readTextSafe(join(miniMaxConfigDir(home, env), "config.yaml"));
      if (!source) return null;
      try {
        const doc = obj(parseYaml(source, { maxAliasCount: 0, logLevel: "silent" }));
        const providers = obj(doc.custom_provider);
        const preferred = str(doc.defaultModel)
          .split("/")[0]
          ?.replace(/^custom_provider:/, "");
        const candidates = Object.entries(providers).sort(
          ([a], [b]) => Number(b === preferred) - Number(a === preferred),
        );
        for (const [id, entry] of candidates) {
          const config = obj(entry);
          if (config.enabled === false) continue;
          const baseUrl = str(obj(config.options).baseURL);
          if (isLocalMagpieEndpoint(baseUrl)) return { baseUrl, label: safeGatewayOriginLabel(baseUrl), provider: id };
        }
      } catch {
        /* Ignore malformed or untrusted native config without logging its contents. */
      }
      return null;
    }
    case "factory-droid": {
      const settings = obj(await readJsonSafe(join(home, ".factory", "settings.json")));
      const current = str(obj(settings.sessionDefaultSettings).model);
      const entries = Array.isArray(settings.customModels) ? settings.customModels.map(obj) : [];
      const selected =
        entries.find((e) => e.id === current && isLocalMagpieEndpoint(str(e.baseUrl))) ??
        entries.find((e) => isLocalMagpieEndpoint(str(e.baseUrl)));
      if (!selected) return null;
      const baseUrl = str(selected.baseUrl);
      return {
        baseUrl,
        label: safeGatewayOriginLabel(baseUrl),
        provider: str(selected.id).startsWith("custom:magpie/") ? "magpie" : str(selected.provider) || null,
      };
    }
    case "kilo":
    case "opencode": {
      const configDir = env.KILO_CONFIG_DIR || join(xdgConfig, "kilo");
      const parsed =
        executor === "opencode"
          ? await readJsonSafe(join(xdgConfig, "opencode", "opencode.json"))
          : parseLine(
              stripJsonComments(
                env.KILO_CONFIG_CONTENT ||
                  (await readTextSafe(env.KILO_CONFIG || join(configDir, "kilo.json"))) ||
                  (await readTextSafe(join(configDir, "kilo.jsonc"))) ||
                  "{}",
              ),
            );
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const doc = parsed as JsonObject;
      const defaultModel = str(doc.model);
      const defaultProv = defaultModel.includes("/") ? defaultModel.split("/")[0]?.trim().toLowerCase() : null;
      const providers = obj(doc.provider ?? doc.providers);
      const entries: Array<{ id: string; baseUrl: string }> = [];
      for (const [id, rawCfg] of Object.entries(providers)) {
        const cfg = obj(rawCfg);
        const baseUrl =
          str(obj(cfg.options).baseURL) ||
          str(obj(cfg.options).baseUrl) ||
          str(obj(cfg.settings).baseURL) ||
          str(obj(cfg.settings).baseUrl) ||
          str(cfg.baseURL) ||
          str(cfg.baseUrl);
        if (baseUrl && /^https?:\/\//i.test(baseUrl) && (executor !== "kilo" || isLocalMagpieEndpoint(baseUrl))) {
          entries.push({ id, baseUrl });
        }
      }
      const chosen =
        (defaultProv ? entries.find((e) => e.id.toLowerCase() === defaultProv) : null) ?? entries[0] ?? null;
      if (!chosen) return null;
      return { baseUrl: chosen.baseUrl, label: safeGatewayOriginLabel(chosen.baseUrl), provider: chosen.id };
    }
    case "goose": {
      const gooseDir = join(xdgConfig, "goose");
      const cfgRaw = await readTextSafe(join(gooseDir, "config.yaml"));
      const activeProvider = cfgRaw?.match(/^\s*GOOSE_PROVIDER\s*:\s*["']?([^"'\s#]+)["']?/m)?.[1]?.trim() || null;
      const custom = await readGooseCustomProviders(gooseDir, activeProvider, env);
      const chosen = custom.find((c) => c.baseUrl && c.isActive) ?? custom.find((c) => c.baseUrl);
      if (chosen?.baseUrl) {
        return { baseUrl: chosen.baseUrl, label: safeGatewayOriginLabel(chosen.baseUrl), provider: chosen.id };
      }
      return null;
    }
    case "cline": {
      const clineDir = env.CLINE_DIR?.trim() || join(home, ".cline");
      const [gs, providers] = await Promise.all([
        readJsonSafe(join(clineDir, "data", "globalState.json")),
        readJsonSafe(join(clineDir, "data", "settings", "providers.json")),
      ]);
      const gw = detectClineGateway(gs, providers);
      if (gw.baseUrl) {
        return { baseUrl: gw.baseUrl, label: safeGatewayOriginLabel(gw.baseUrl), provider: gw.provider };
      }
      return null;
    }
    case "grok": {
      const grokHome = env.GROK_HOME?.trim() || join(home, ".grok");
      const cfg = await readTextSafe(join(grokHome, "config.toml"));
      const m = cfg?.match(/^\s*(?:models_base_url|base_url)\s*=\s*"([^"]+)"/m);
      if (m?.[1] && /^https?:\/\//i.test(m[1])) {
        return { baseUrl: m[1], label: safeGatewayOriginLabel(m[1]), provider: "grok" };
      }
      return null;
    }
    case "copilot": {
      const copilotHome = env.COPILOT_HOME?.trim() || join(home, ".copilot");
      const parsed = await readJsonSafe(join(copilotHome, "providers.json"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const rawProviders = (parsed as JsonObject).providers;
      const entries = Array.isArray(rawProviders)
        ? rawProviders.map((item) => obj(item))
        : Object.values(obj(rawProviders)).map((item) => obj(item));
      for (const entry of entries) {
        const baseUrl = str(entry.baseUrl) || str(entry.base_url);
        if (baseUrl && /^https?:\/\//i.test(baseUrl)) {
          return {
            baseUrl,
            label: safeGatewayOriginLabel(baseUrl),
            provider: str(entry.id) || str(entry.name) || null,
          };
        }
      }
      return null;
    }
    case "gemini": {
      const geminiHome = env.GEMINI_CLI_HOME?.trim() || home;
      const dotEnv = await readGeminiDotEnvInfo(join(geminiHome, ".gemini"));
      if (dotEnv.baseUrl) {
        return { baseUrl: dotEnv.baseUrl, label: safeGatewayOriginLabel(dotEnv.baseUrl), provider: "google" };
      }
      return null;
    }
    case "hermes": {
      const hermesHome = env.HERMES_HOME?.trim() || join(home, ".hermes");
      const cfg =
        (await readTextSafe(join(hermesHome, "config.yaml"))) ?? (await readTextSafe(join(hermesHome, "config.yml")));
      const m = cfg?.match(/^\s*base_url\s*:\s*["']?(https?:\/\/[^"'\s#]+)["']?/m);
      if (m?.[1]) {
        return { baseUrl: m[1], label: safeGatewayOriginLabel(m[1]), provider: "hermes" };
      }
      return null;
    }
    case "deepseek-harness": {
      const dshHome = env.DSH_HOME?.trim() || join(home, ".dsh");
      const cfg =
        (await readTextSafe(join(dshHome, "settings.yaml"))) ?? (await readTextSafe(join(dshHome, "settings.yml")));
      const m = cfg?.match(/^\s*(?:baseURL|base_url)\s*:\s*["']?(https?:\/\/[^"'\s#]+)["']?/m);
      if (m?.[1]) {
        return { baseUrl: m[1], label: safeGatewayOriginLabel(m[1]), provider: "deepseek" };
      }
      return null;
    }
    case "codebuddy": {
      const cbDir = env.CODEBUDDY_CONFIG_DIR?.trim() || join(home, ".codebuddy");
      const [modelsRaw, settingsRaw] = await Promise.all([
        readJsonSafe(join(cbDir, "models.json")),
        readJsonSafe(join(cbDir, "settings.json")),
      ]);
      if (!modelsRaw || typeof modelsRaw !== "object") return null;
      const list = Array.isArray(modelsRaw)
        ? modelsRaw
        : Array.isArray((modelsRaw as JsonObject).models)
          ? ((modelsRaw as JsonObject).models as unknown[])
          : [];
      const activeId = str(obj(settingsRaw).model)
        .trim()
        .replace(/^custom-local:/, "");
      const entries = list
        .map((item) => obj(item))
        .filter((item) => /^https?:\/\//i.test(str(item.url) || str(item.baseUrl)));
      const chosen = (activeId ? entries.find((e) => str(e.id).trim() === activeId) : null) ?? entries[0] ?? null;
      if (!chosen) return null;
      const baseUrl = str(chosen.url) || str(chosen.baseUrl);
      return {
        baseUrl,
        label: safeGatewayOriginLabel(baseUrl),
        provider: str(chosen.vendor) || "codebuddy",
      };
    }
    default:
      return null;
  }
}

const NATIVE_GATEWAY_SCAN_EXECUTORS: readonly ExecutorId[] = [
  "claude",
  "codex",
  "omp",
  "pi",
  "opencode",
  "kilo",
  "factory-droid",
  "minimax-code",
  "goose",
  "cline",
  "grok",
  "copilot",
  "gemini",
  "hermes",
  "deepseek-harness",
  "codebuddy",
];

/**
 * Discovers unique loopback gateway URLs already configured inside local Agent CLI configs
 * (e.g. a custom-port Magpie, LiteLLM, NewAPI, or OneAPI gateway) so Ramulus can offer
 * unified 1-click onboarding across other Agents. Never probes external hosts or leaks keys.
 */
export async function discoverNativeLoopbackGateways(
  env: NodeJS.ProcessEnv = process.env,
): Promise<Array<{ baseUrl: string; name: string; sourceExecutors: ExecutorId[] }>> {
  const results = await Promise.all(
    NATIVE_GATEWAY_SCAN_EXECUTORS.map(async (executor) => ({
      executor,
      gw: await detectNativeGatewayForExecutor(executor, env).catch(() => null),
    })),
  );
  const byOrigin = new Map<string, { baseUrl: string; name: string; sourceExecutors: ExecutorId[] }>();
  for (const { executor, gw } of results) {
    if (!gw || !isLoopbackUrl(gw.baseUrl)) continue;
    try {
      const parsed = new URL(gw.baseUrl);
      const originKey = parsed.origin.toLowerCase();
      // Normalize OpenAI-compatible base URL to `/v1` when probing loopback gateways unless already versioned.
      const cleanPath = parsed.pathname.replace(/\/+$/, "");
      const normalizedBaseUrl =
        cleanPath === "" || cleanPath === "/" || cleanPath.startsWith("/backend-api")
          ? `${parsed.origin}/v1`
          : `${parsed.origin}${cleanPath}`;
      const existing = byOrigin.get(originKey);
      if (existing) {
        if (!existing.sourceExecutors.includes(executor)) existing.sourceExecutors.push(executor);
        if (existing.baseUrl.endsWith("/v1") === false && normalizedBaseUrl.endsWith("/v1")) {
          existing.baseUrl = normalizedBaseUrl;
        }
      } else {
        const providerName = gw.provider?.trim();
        const friendlyName =
          providerName && !/^(?:anthropic|openai|google|deepseek|hermes|grok|cline)$/i.test(providerName)
            ? `${providerName.charAt(0).toUpperCase()}${providerName.slice(1)} (${parsed.host})`
            : `Local Gateway (${parsed.host})`;
        byOrigin.set(originKey, {
          baseUrl: normalizedBaseUrl,
          name: friendlyName,
          sourceExecutors: [executor],
        });
      }
    } catch {
      // ignore malformed URL
    }
  }
  return [...byOrigin.values()];
}
