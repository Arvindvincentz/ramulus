// Canonical model/API provider catalog shared across Host (Vault verify, AuthResolver, Engine)
// and Workbench UI (ProviderLogo, AddCredentialWizard, AuthWizard, Onboarding, NewAgent/Conversation switchers).
import type { HostCredentialKind } from "./accounts.ts";

export type ProviderProtocol = "openai" | "anthropic" | "gemini" | "native";
export type ProviderCategory = "popular" | "china" | "global" | "gateway";

export interface ProviderCatalogEntry {
  readonly id: string;
  readonly aliases?: readonly string[];
  readonly name: string;
  readonly category: ProviderCategory;
  readonly protocol: ProviderProtocol;
  readonly kind: HostCredentialKind;
  readonly defaultBaseUrl?: string;
  readonly keyPlaceholder: string;
  /** Whether a blank key is acceptable by default (e.g., local Ollama / LM Studio / Magpie). */
  readonly keylessAllowed?: boolean;
  /** Official console URL to create or manage API keys. */
  readonly apiKeyUrl?: string;
  /** Official billing / usage / quota portal. */
  readonly billingUrl?: string;
  /** Official API documentation URL. */
  readonly docsUrl?: string;
  /** Whether to show as a preset tile in the Add Credential wizard. */
  readonly showInWizard?: boolean;
}

export const PROVIDER_CATALOG: readonly ProviderCatalogEntry[] = [
  // ── Popular ──
  {
    id: "anthropic",
    aliases: ["claude"],
    name: "Anthropic (Claude)",
    category: "popular",
    protocol: "anthropic",
    kind: "api_key",
    defaultBaseUrl: "https://api.anthropic.com",
    keyPlaceholder: "sk-ant-...",
    apiKeyUrl: "https://console.anthropic.com/settings/keys",
    billingUrl: "https://console.anthropic.com/settings/billing",
    docsUrl: "https://docs.anthropic.com/en/api/getting-started",
    showInWizard: true,
  },
  {
    id: "openai",
    aliases: ["codex"],
    name: "OpenAI (GPT / Codex)",
    category: "popular",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://api.openai.com/v1",
    keyPlaceholder: "sk-proj-...",
    apiKeyUrl: "https://platform.openai.com/api-keys",
    billingUrl: "https://platform.openai.com/settings/organization/billing/overview",
    docsUrl: "https://platform.openai.com/docs/quickstart",
    showInWizard: true,
  },
  {
    id: "google",
    aliases: ["gemini", "aistudio"],
    name: "Google Gemini",
    category: "popular",
    protocol: "gemini",
    kind: "api_key",
    defaultBaseUrl: "https://generativelanguage.googleapis.com",
    keyPlaceholder: "AIza...",
    apiKeyUrl: "https://aistudio.google.com/apikey",
    billingUrl: "https://aistudio.google.com/plan_information",
    docsUrl: "https://ai.google.dev/gemini-api/docs",
    showInWizard: true,
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    category: "popular",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://api.deepseek.com/v1",
    keyPlaceholder: "sk-...",
    apiKeyUrl: "https://platform.deepseek.com/api_keys",
    billingUrl: "https://platform.deepseek.com/usage",
    docsUrl: "https://api-docs.deepseek.com/",
    showInWizard: true,
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    category: "popular",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    keyPlaceholder: "sk-or-v1-...",
    apiKeyUrl: "https://openrouter.ai/keys",
    billingUrl: "https://openrouter.ai/credits",
    docsUrl: "https://openrouter.ai/docs/quickstart",
    showInWizard: true,
  },
  {
    id: "openai-compatible",
    aliases: ["custom", "gateway", "relay"],
    name: "OpenAI-Compatible Gateway",
    category: "popular",
    protocol: "openai",
    kind: "custom_gateway",
    keyPlaceholder: "sk-...",
    keylessAllowed: true,
    showInWizard: true,
  },

  // ── China ──
  {
    id: "kimi",
    aliases: ["moonshot", "moonshotai"],
    name: "Kimi (Moonshot)",
    category: "china",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://api.moonshot.cn/v1",
    keyPlaceholder: "sk-...",
    apiKeyUrl: "https://platform.moonshot.cn/console/api-keys",
    billingUrl: "https://platform.moonshot.cn/console/account",
    docsUrl: "https://platform.moonshot.cn/docs/intro",
    showInWizard: true,
  },
  {
    id: "zhipu",
    aliases: ["glm", "bigmodel"],
    name: "Zhipu GLM",
    category: "china",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    keyPlaceholder: "id.secret",
    apiKeyUrl: "https://open.bigmodel.cn/usercenter/apikeys",
    billingUrl: "https://open.bigmodel.cn/finance-center/finance/overview",
    docsUrl: "https://open.bigmodel.cn/dev/api",
    showInWizard: true,
  },
  {
    id: "qwen",
    aliases: ["dashscope", "aliyun", "bailian"],
    name: "Qwen (DashScope)",
    category: "china",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    keyPlaceholder: "sk-...",
    apiKeyUrl: "https://bailian.console.aliyun.com/?apiKey=1",
    billingUrl: "https://bailian.console.aliyun.com/",
    docsUrl: "https://help.aliyun.com/zh/model-studio/getting-started/first-api-call-to-qwen",
    showInWizard: true,
  },
  {
    id: "minimax",
    name: "MiniMax",
    category: "china",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://api.minimax.chat/v1",
    keyPlaceholder: "eyJ...",
    apiKeyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key",
    billingUrl: "https://platform.minimaxi.com/user-center/payment/balance",
    docsUrl: "https://platform.minimaxi.com/document/Introduction",
    showInWizard: true,
  },
  {
    id: "siliconflow",
    aliases: ["siliconcloud"],
    name: "SiliconFlow",
    category: "china",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    keyPlaceholder: "sk-...",
    apiKeyUrl: "https://cloud.siliconflow.cn/account/ak",
    billingUrl: "https://cloud.siliconflow.cn/expensebill",
    docsUrl: "https://docs.siliconflow.cn/",
    showInWizard: true,
  },
  {
    id: "volcengine",
    aliases: ["ark", "doubao"],
    name: "Volcengine Ark",
    category: "china",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    keyPlaceholder: "ark-...",
    apiKeyUrl: "https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey",
    billingUrl: "https://console.volcengine.com/finance/overview",
    docsUrl: "https://www.volcengine.com/docs/82379/1399008",
    showInWizard: true,
  },

  // ── Global ──
  {
    id: "xai",
    aliases: ["grok", "grok-build"],
    name: "xAI (Grok)",
    category: "global",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://api.x.ai/v1",
    keyPlaceholder: "xai-...",
    apiKeyUrl: "https://console.x.ai/",
    billingUrl: "https://console.x.ai/team/default/billing",
    docsUrl: "https://docs.x.ai/docs/overview",
    showInWizard: true,
  },
  {
    id: "mistral",
    name: "Mistral AI",
    category: "global",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://api.mistral.ai/v1",
    keyPlaceholder: "...",
    apiKeyUrl: "https://console.mistral.ai/api-keys",
    billingUrl: "https://console.mistral.ai/billing",
    docsUrl: "https://docs.mistral.ai/",
    showInWizard: true,
  },
  {
    id: "groq",
    name: "Groq",
    category: "global",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    keyPlaceholder: "gsk_...",
    apiKeyUrl: "https://console.groq.com/keys",
    billingUrl: "https://console.groq.com/settings/billing",
    docsUrl: "https://console.groq.com/docs/quickstart",
    showInWizard: true,
  },
  {
    id: "together",
    name: "Together AI",
    category: "global",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://api.together.xyz/v1",
    keyPlaceholder: "...",
    apiKeyUrl: "https://api.together.xyz/settings/api-keys",
    billingUrl: "https://api.together.xyz/settings/billing",
    docsUrl: "https://docs.together.ai/docs/quickstart",
    showInWizard: true,
  },
  {
    id: "fireworks",
    name: "Fireworks AI",
    category: "global",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://api.fireworks.ai/inference/v1",
    keyPlaceholder: "fw_...",
    apiKeyUrl: "https://fireworks.ai/account/api-keys",
    billingUrl: "https://fireworks.ai/account/billing",
    docsUrl: "https://docs.fireworks.ai/",
    showInWizard: true,
  },
  {
    id: "github",
    aliases: ["copilot", "github-copilot"],
    name: "GitHub (Copilot)",
    category: "global",
    protocol: "native",
    kind: "api_key",
    keyPlaceholder: "github_pat_...",
    apiKeyUrl: "https://github.com/settings/tokens",
    billingUrl: "https://github.com/settings/copilot",
    docsUrl: "https://docs.github.com/en/copilot",
    showInWizard: false,
  },

  // ── Local / Compatible Gateways ──
  {
    id: "anthropic-compatible",
    name: "Anthropic-Compatible Gateway",
    category: "gateway",
    protocol: "anthropic",
    kind: "custom_gateway",
    keyPlaceholder: "sk-ant-... / sk-...",
    keylessAllowed: true,
    showInWizard: true,
  },
  {
    id: "gemini-compatible",
    name: "Gemini-Compatible Gateway",
    category: "gateway",
    protocol: "gemini",
    kind: "custom_gateway",
    keyPlaceholder: "AIza... / sk-...",
    keylessAllowed: true,
    showInWizard: true,
  },
  {
    id: "magpie",
    name: "Magpie Local Gateway",
    category: "gateway",
    protocol: "openai",
    kind: "custom_gateway",
    defaultBaseUrl: "http://127.0.0.1:3425/v1",
    keyPlaceholder: "Optional for localhost",
    keylessAllowed: true,
    docsUrl: "https://usemagpie.ai",
    showInWizard: true,
  },
  {
    id: "ollama",
    name: "Ollama",
    category: "gateway",
    protocol: "openai",
    kind: "custom_gateway",
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    keyPlaceholder: "Optional for localhost",
    keylessAllowed: true,
    docsUrl: "https://ollama.com/download",
    showInWizard: true,
  },
  {
    id: "lmstudio",
    aliases: ["lm-studio"],
    name: "LM Studio",
    category: "gateway",
    protocol: "openai",
    kind: "custom_gateway",
    defaultBaseUrl: "http://127.0.0.1:1234/v1",
    keyPlaceholder: "Optional for localhost",
    keylessAllowed: true,
    docsUrl: "https://lmstudio.ai",
    showInWizard: true,
  },
  {
    id: "azure",
    aliases: ["azure-openai"],
    name: "Azure OpenAI",
    category: "gateway",
    protocol: "openai",
    kind: "custom_gateway",
    keyPlaceholder: "...",
    apiKeyUrl: "https://oai.azure.com/",
    docsUrl: "https://learn.microsoft.com/azure/ai-services/openai/",
    showInWizard: true,
  },

  // ── Native CLI-specific token providers (not shown as general model presets, used for lookup/links) ──
  {
    id: "factory",
    aliases: ["droid", "factory-droid"],
    name: "Factory Droid",
    category: "global",
    protocol: "native",
    kind: "api_key",
    keyPlaceholder: "fk-...",
    apiKeyUrl: "https://app.factory.ai/settings/api-keys",
    docsUrl: "https://docs.factory.com/droid-cli/cli-reference",
    showInWizard: false,
  },
  {
    id: "qoder",
    name: "Qoder",
    category: "china",
    protocol: "native",
    kind: "api_key",
    keyPlaceholder: "...",
    apiKeyUrl: "https://qoder.com",
    docsUrl: "https://docs.qoder.com",
    showInWizard: false,
  },
  {
    id: "devin",
    name: "Devin",
    category: "global",
    protocol: "native",
    kind: "api_key",
    keyPlaceholder: "apk_...",
    apiKeyUrl: "https://app.devin.ai/settings/api-keys",
    docsUrl: "https://docs.devin.ai",
    showInWizard: false,
  },
  {
    id: "kiro",
    name: "Kiro",
    category: "global",
    protocol: "native",
    kind: "api_key",
    keyPlaceholder: "...",
    apiKeyUrl: "https://kiro.dev/docs/cli/authentication/",
    docsUrl: "https://kiro.dev/docs/cli/acp/",
    showInWizard: false,
  },
  {
    id: "codebuddy",
    name: "CodeBuddy",
    category: "china",
    protocol: "native",
    kind: "api_key",
    keyPlaceholder: "...",
    apiKeyUrl: "https://www.codebuddy.cn/cli/",
    docsUrl: "https://www.codebuddy.cn/docs/cli/overview",
    showInWizard: false,
  },
  {
    id: "nous",
    aliases: ["hermes"],
    name: "Nous Portal (Hermes)",
    category: "global",
    protocol: "openai",
    kind: "api_key",
    defaultBaseUrl: "https://inference-api.nousresearch.com/v1",
    keyPlaceholder: "sk-...",
    apiKeyUrl: "https://portal.nousresearch.com",
    docsUrl: "https://hermes-agent.nousresearch.com",
    showInWizard: false,
  },
];

const BY_KEY = new Map<string, ProviderCatalogEntry>();
for (const entry of PROVIDER_CATALOG) {
  BY_KEY.set(entry.id.toLowerCase(), entry);
  for (const alias of entry.aliases ?? []) {
    BY_KEY.set(alias.toLowerCase(), entry);
  }
}

export function getProviderCatalogEntry(provider: string | null | undefined): ProviderCatalogEntry | null {
  if (!provider) return null;
  return BY_KEY.get(provider.trim().toLowerCase()) ?? null;
}

export function resolveProviderProtocol(
  provider: string | null | undefined,
  kind?: HostCredentialKind | null,
): ProviderProtocol {
  const entry = getProviderCatalogEntry(provider);
  if (entry) return entry.protocol;
  const p = (provider ?? "").trim().toLowerCase();
  if (p.includes("anthropic") || p.includes("claude")) return "anthropic";
  if (p.includes("gemini") || p.includes("google")) return "gemini";
  if (p.includes("openai")) return "openai";
  if (kind === "custom_gateway") return "openai";
  return "native";
}

export function resolveProviderBaseUrl(
  provider: string | null | undefined,
  customBaseUrl?: string | null,
): string | null {
  const explicit = customBaseUrl?.trim();
  if (explicit) return explicit;
  const entry = getProviderCatalogEntry(provider);
  if (entry?.defaultBaseUrl) return entry.defaultBaseUrl;
  const proto = resolveProviderProtocol(provider);
  if (proto === "anthropic") return "https://api.anthropic.com";
  if (proto === "gemini") return "https://generativelanguage.googleapis.com";
  if (proto === "openai") return "https://api.openai.com/v1";
  return null;
}

const SINGLE_PROTOCOL_BUILTINS = new Set([
  "codex",
  "claude",
  "gemini",
  "agy",
  "copilot",
  "qoder",
  "devin",
  "deepseek-harness",
  "kiro",
  "codebuddy",
]);

/**
 * Check whether an executor (`rawExecId`, e.g. `codex`, `claude`, `ramulus`, `opencode`) can use a Vault
 * credential of the given `provider` & `kind`. Shared across AccountsPage, NewAgent, and Conversation switchers.
 */
export function isExecutorCompatibleWithProvider(
  execRawId: string,
  provider: string,
  kind: HostCredentialKind,
): boolean {
  if (kind !== "api_key" && kind !== "custom_gateway") return false;
  const exec = execRawId.trim().toLowerCase();
  const p = (getProviderCatalogEntry(provider)?.id ?? provider).trim().toLowerCase();
  const proto = resolveProviderProtocol(p, kind);

  // Built-in engine supports all OpenAI / Anthropic / Gemini model credentials & gateways.
  if (exec === "ramulus") {
    return proto === "openai" || proto === "anthropic" || proto === "gemini";
  }

  // Native-only token providers map 1:1 to their owning CLI.
  if (p === "github" || p === "copilot") return exec === "copilot";
  if (p === "factory") return exec === "factory-droid" && kind === "api_key";
  if (exec === "factory-droid" || exec === "minimax-code") return p === "magpie" && kind === "custom_gateway";
  if (p === "qoder") return exec === "qoder";
  if (p === "devin") return exec === "devin";
  if (p === "kiro") return exec === "kiro";
  if (p === "codebuddy") return exec === "codebuddy";

  // Multi-provider built-ins and user-registered custom ACP executors accept standard model providers.
  const isMultiOrCustom =
    ["opencode", "pi", "cline", "goose", "omp", "kimi", "hermes", "grok", "kilo"].includes(exec) ||
    !SINGLE_PROTOCOL_BUILTINS.has(exec);

  // Magpie exposes both OpenAI and Anthropic compatible routes.
  if (p === "magpie") {
    return exec === "codex" || exec === "claude" || isMultiOrCustom;
  }

  if (proto === "anthropic") {
    return exec === "claude" || isMultiOrCustom;
  }
  if (proto === "gemini") {
    return exec === "gemini" || exec === "agy" || isMultiOrCustom;
  }
  if (p === "deepseek") {
    return exec === "deepseek-harness" || exec === "codex" || isMultiOrCustom;
  }
  if (p === "openrouter") {
    return isMultiOrCustom;
  }
  // OpenAI & OpenAI-compatible providers (Kimi, Zhipu, Qwen, MiniMax, SiliconFlow, Volcengine, xAI, Mistral, Groq, Nous, etc.)
  return exec === "codex" || isMultiOrCustom;
}

/**
 * Non-destructive API key prefix detection so credential wizards can offer a one-click provider switch
 * when the user pastes an unmistakable provider key.
 */
export function detectProviderFromApiKey(rawKey: string): { provider: string; confidence: "high" | "medium" } | null {
  const key = rawKey.trim();
  if (key.length < 12) return null;
  if (key.startsWith("sk-ant-")) return { provider: "anthropic", confidence: "high" };
  if (key.startsWith("sk-or-v1-") || key.startsWith("sk-or-")) return { provider: "openrouter", confidence: "high" };
  if (/^AIza[0-9A-Za-z_-]{20,}$/.test(key)) return { provider: "google", confidence: "high" };
  if (key.startsWith("gsk_")) return { provider: "groq", confidence: "high" };
  if (key.startsWith("xai-")) return { provider: "xai", confidence: "high" };
  if (key.startsWith("fw_")) return { provider: "fireworks", confidence: "high" };
  if (key.startsWith("github_pat_") || key.startsWith("ghp_") || key.startsWith("gho_")) {
    return { provider: "github", confidence: "high" };
  }
  if (key.startsWith("sk-proj-") || key.startsWith("sk-svcacct-")) {
    return { provider: "openai", confidence: "high" };
  }
  return null;
}

/**
 * Resolve official console/docs/billing links for a given executor or provider.
 */
export function getProviderLinks(providerOrExecutor: string | null | undefined): {
  apiKeyUrl: string | null;
  billingUrl: string | null;
  docsUrl: string | null;
} {
  const entry = getProviderCatalogEntry(providerOrExecutor);
  return {
    apiKeyUrl: entry?.apiKeyUrl ?? null,
    billingUrl: entry?.billingUrl ?? null,
    docsUrl: entry?.docsUrl ?? null,
  };
}
