import { z } from "zod";
import { AuthKind } from "./accounts.ts";

export const UsageRange = z.enum(["7d", "30d", "90d", "all"]);
export type UsageRange = z.infer<typeof UsageRange>;

export const UsageSourceScope = z.enum(["all", "ramulus", "native"]);
export type UsageSourceScope = z.infer<typeof UsageSourceScope>;

export const UsageCostSource = z.enum(["reported", "estimated", "mixed", "unpriced"]);
export type UsageCostSource = z.infer<typeof UsageCostSource>;

export const UsageOriginKind = z.enum(["ramulus", "native", "mixed"]);
export type UsageOriginKind = z.infer<typeof UsageOriginKind>;

export const UsageTotals = z.object({
  turns: z.number().int().nonnegative(),
  sessions: z.number().int().nonnegative().default(0),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  reasoningTokens: z.number().int().nonnegative().default(0),
  reportedCostUsd: z.number().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative(),
  estimatedCacheSavingsUsd: z.number().nonnegative(),
  costSource: UsageCostSource.default("unpriced"),
});
export type UsageTotals = z.infer<typeof UsageTotals>;

export const UsageDailyBucket = UsageTotals.extend({
  /** YYYY-MM-DD in requested local timezone offset (UTC when unspecified). */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type UsageDailyBucket = z.infer<typeof UsageDailyBucket>;

export const UsageBreakdownRow = UsageTotals.extend({
  key: z.string().min(1),
  label: z.string().min(1),
  sublabel: z.string().nullable().default(null),
  executor: z.string().nullable().default(null),
  origin: UsageOriginKind.default("ramulus"),
});
export type UsageBreakdownRow = z.infer<typeof UsageBreakdownRow>;

export const UsageSessionRow = UsageTotals.extend({
  key: z.string().min(1),
  title: z.string().min(1),
  executor: z.string().min(1),
  executorLabel: z.string().min(1),
  model: z.string().nullable().default(null),
  projectId: z.string().nullable().default(null),
  projectLabel: z.string().nullable().default(null),
  workspaceId: z.string().nullable().default(null),
  workspaceLabel: z.string().nullable().default(null),
  agentId: z.string().nullable().default(null),
  nativeId: z.string().nullable().default(null),
  origin: z.enum(["ramulus", "native"]),
  updatedAt: z.number().int().nonnegative(),
});
export type UsageSessionRow = z.infer<typeof UsageSessionRow>;

export const UsageSourceStat = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  kind: z.enum(["ramulus", "native"]),
  available: z.boolean(),
  sessions: z.number().int().nonnegative(),
  turns: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  deduplicatedSessions: z.number().int().nonnegative().default(0),
  truncatedFiles: z.number().int().nonnegative().default(0),
});
export type UsageSourceStat = z.infer<typeof UsageSourceStat>;

export const UsageQuotaWindow = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  group: z.string().nullable().default(null),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.number().int().nonnegative().nullable().default(null),
  displayValue: z.string().nullable().default(null),
  textOnly: z.boolean().default(false),
});
export type UsageQuotaWindow = z.infer<typeof UsageQuotaWindow>;

export const UsageQuotaSource = z.enum([
  "live_probe",
  "gateway_live",
  "native_account",
  "isolated_profile",
  "host_vault",
  "native_log",
]);
export type UsageQuotaSource = z.infer<typeof UsageQuotaSource>;

export const UsageQuotaStatus = z.enum(["active", "available", "rate_limited", "expired", "error", "unknown"]);
export type UsageQuotaStatus = z.infer<typeof UsageQuotaStatus>;

export const UsageExecutorQuota = z.object({
  /** Stable unique identifier per concrete account / profile / gateway / vault entry. */
  id: z.string().min(1),
  executor: z.string().min(1),
  executorLabel: z.string().min(1),
  accountLabel: z.string().nullable().default(null),
  email: z.string().nullable().default(null),
  orgOrWorkspace: z.string().nullable().default(null),
  provider: z.string().nullable().default(null),
  authKind: AuthKind.default("unknown"),
  plan: z.string().nullable().default(null),
  profileId: z.string().nullable().default(null),
  profileName: z.string().nullable().default(null),
  gatewayLabel: z.string().nullable().default(null),
  isActive: z.boolean().default(true),
  status: UsageQuotaStatus.default("active"),
  statusDetail: z.string().nullable().default(null),
  ordinaryUsageAllowed: z.boolean().nullable().default(null),
  spendControlReached: z.boolean().nullable().default(null),
  resetCreditsAvailable: z.number().int().nonnegative().nullable().default(null),
  balanceDisplay: z.string().nullable().default(null),
  windows: z.array(UsageQuotaWindow).default([]),
  source: UsageQuotaSource.default("live_probe"),
  /** True when the reported quota window snapshot comes from an already-elapsed reset window. */
  stale: z.boolean().default(false),
  updatedAt: z.number().int().nonnegative().nullable().default(null),
});
export type UsageExecutorQuota = z.infer<typeof UsageExecutorQuota>;

export const UsageBudgetConfig = z.object({
  monthlyLimitUsd: z.number().positive().nullable().default(null),
  warnAtPercent: z.number().int().min(10).max(100).default(80),
});
export type UsageBudgetConfig = z.infer<typeof UsageBudgetConfig>;

export const UsageSummaryReport = z.object({
  range: UsageRange,
  source: UsageSourceScope.default("ramulus"),
  generatedAt: z.number().int().nonnegative().default(0),
  totals: UsageTotals,
  currentMonthCostUsd: z.number().nonnegative(),
  currentMonthTokens: z.number().int().nonnegative().default(0),
  currentMonthProjectedUsd: z.number().nonnegative().nullable().default(null),
  activeDays: z.number().int().nonnegative().default(0),
  avgDailyCostUsd: z.number().nonnegative().default(0),
  avgDailyTokens: z.number().int().nonnegative().default(0),
  cacheHitRate: z.number().min(0).max(1).default(0),
  budget: UsageBudgetConfig,
  budgetAlert: z.enum(["none", "warning", "exceeded"]),
  sources: z.array(UsageSourceStat).default([]),
  quotas: z.array(UsageExecutorQuota).default([]),
  byDay: z.array(UsageDailyBucket),
  byExecutor: z.array(UsageBreakdownRow),
  byModel: z.array(UsageBreakdownRow),
  byProject: z.array(UsageBreakdownRow),
  byWorkspace: z.array(UsageBreakdownRow).default([]),
  topSessions: z.array(UsageSessionRow).default([]),
});
export type UsageSummaryReport = z.infer<typeof UsageSummaryReport>;

export interface UsageSummaryQuery {
  range?: UsageRange;
  source?: UsageSourceScope;
  /** Client timezone offset in minutes east of UTC (e.g. +480 for Asia/Shanghai, -300 for America/New_York). */
  tzOffsetMinutes?: number;
  /** Set false when reading account quotas separately via getUsageQuotas. Defaults to true. */
  includeQuotas?: boolean;
  refresh?: boolean;
}

export const UsageRoutes = {
  summary: "/api/usage/summary",
  quotas: "/api/usage/quotas",
  budget: "/api/usage/budget",
} as const;

// ── Shared pure pricing & display helpers ──

export interface ModelPricingRates {
  /** USD per 1M uncached input tokens. */
  inputPer1M: number;
  /** USD per 1M output tokens. */
  outputPer1M: number;
  /** USD per 1M prompt-cache read tokens. */
  cacheReadPer1M: number;
  /** USD per 1M prompt-cache creation tokens. */
  cacheWritePer1M: number;
  /** True when the model is known to run locally at zero API cost (e.g. Ollama / LM Studio). */
  localFree?: boolean;
}

function roundUsdMicro(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * Resolves published reference API pricing ($ per 1M tokens) for common model families.
 * Returns `null` when the model identifier is unknown so callers can report honest unpriced status.
 */
export function resolveModelPricing(model: string | null | undefined): ModelPricingRates | null {
  const raw = (model ?? "").trim().toLowerCase();
  if (!raw || raw === "unknown" || raw === "default") return null;

  // Local / zero-cost self-hosted models
  if (
    raw.startsWith("ollama/") ||
    raw.startsWith("lmstudio/") ||
    raw.startsWith("local/") ||
    raw.includes("ollama:") ||
    raw.endsWith(":latest")
  ) {
    return { inputPer1M: 0, outputPer1M: 0, cacheReadPer1M: 0, cacheWritePer1M: 0, localFree: true };
  }

  // Strip provider prefix (e.g. "anthropic/claude-sonnet-4-6", "codex/gpt-6-luna", "openai/gpt-5.4")
  const slashIdx = raw.lastIndexOf("/");
  const base = slashIdx >= 0 ? raw.slice(slashIdx + 1) : raw;

  // Anthropic Claude family
  if (base.includes("opus")) {
    if (/(?:opus[-_.\s]?4[-_.]?(?:5|6|7))|(?:4[-_.]?(?:5|6|7)[-_.\s]?opus)/.test(base)) {
      return { inputPer1M: 5.0, outputPer1M: 25.0, cacheReadPer1M: 0.5, cacheWritePer1M: 6.25 };
    }
    return { inputPer1M: 15.0, outputPer1M: 75.0, cacheReadPer1M: 1.5, cacheWritePer1M: 18.75 };
  }
  if (base.includes("sonnet")) {
    return { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.3, cacheWritePer1M: 3.75 };
  }
  if (base.includes("haiku")) {
    if (/(?:haiku[-_.\s]?4|4[-_.]?5)/.test(base)) {
      return { inputPer1M: 1.0, outputPer1M: 5.0, cacheReadPer1M: 0.1, cacheWritePer1M: 1.25 };
    }
    return { inputPer1M: 0.8, outputPer1M: 4.0, cacheReadPer1M: 0.08, cacheWritePer1M: 1.0 };
  }

  // OpenAI / Codex family
  if (base.includes("gpt-6") || base.includes("luna")) {
    return { inputPer1M: 2.5, outputPer1M: 10.0, cacheReadPer1M: 0.25, cacheWritePer1M: 2.5 };
  }
  if (base.includes("gpt-5")) {
    if (base.includes("nano")) {
      return { inputPer1M: 0.05, outputPer1M: 0.4, cacheReadPer1M: 0.005, cacheWritePer1M: 0.05 };
    }
    if (base.includes("mini")) {
      return { inputPer1M: 0.25, outputPer1M: 2.0, cacheReadPer1M: 0.025, cacheWritePer1M: 0.25 };
    }
    if (base.includes("pro")) {
      return { inputPer1M: 15.0, outputPer1M: 120.0, cacheReadPer1M: 1.5, cacheWritePer1M: 15.0 };
    }
    return { inputPer1M: 1.25, outputPer1M: 10.0, cacheReadPer1M: 0.125, cacheWritePer1M: 1.25 };
  }
  if (base.includes("codex-mini") || base.includes("codex_mini")) {
    return { inputPer1M: 1.5, outputPer1M: 6.0, cacheReadPer1M: 0.375, cacheWritePer1M: 1.5 };
  }
  if (base.includes("codex")) {
    return { inputPer1M: 1.5, outputPer1M: 10.0, cacheReadPer1M: 0.15, cacheWritePer1M: 1.5 };
  }
  if (base.includes("gpt-4.1-nano")) {
    return { inputPer1M: 0.1, outputPer1M: 0.4, cacheReadPer1M: 0.025, cacheWritePer1M: 0.1 };
  }
  if (base.includes("gpt-4.1-mini") || base.includes("gpt-4o-mini")) {
    return { inputPer1M: 0.4, outputPer1M: 1.6, cacheReadPer1M: 0.1, cacheWritePer1M: 0.4 };
  }
  if (base.includes("gpt-4.1") || base.includes("gpt-4o")) {
    return { inputPer1M: 2.0, outputPer1M: 8.0, cacheReadPer1M: 0.5, cacheWritePer1M: 2.0 };
  }
  if (base.includes("o4-mini") || base.includes("o3-mini") || base.includes("o1-mini")) {
    return { inputPer1M: 1.1, outputPer1M: 4.4, cacheReadPer1M: 0.275, cacheWritePer1M: 1.1 };
  }
  if (/(?:^|[-_/])o3(?:$|[-_.])/.test(base)) {
    return { inputPer1M: 2.0, outputPer1M: 8.0, cacheReadPer1M: 0.5, cacheWritePer1M: 2.0 };
  }
  if (/(?:^|[-_/])o1(?:$|[-_.])/.test(base)) {
    return { inputPer1M: 15.0, outputPer1M: 60.0, cacheReadPer1M: 7.5, cacheWritePer1M: 15.0 };
  }

  // Google Gemini family
  if (base.includes("gemini")) {
    if (base.includes("flash-lite") || base.includes("lite")) {
      return { inputPer1M: 0.075, outputPer1M: 0.3, cacheReadPer1M: 0.01875, cacheWritePer1M: 0.075 };
    }
    if (base.includes("flash")) {
      return { inputPer1M: 0.15, outputPer1M: 0.6, cacheReadPer1M: 0.0375, cacheWritePer1M: 0.15 };
    }
    return { inputPer1M: 1.25, outputPer1M: 10.0, cacheReadPer1M: 0.31, cacheWritePer1M: 1.25 };
  }

  // DeepSeek
  if (base.includes("deepseek")) {
    if (base.includes("r1") || base.includes("reasoner")) {
      return { inputPer1M: 0.55, outputPer1M: 2.19, cacheReadPer1M: 0.14, cacheWritePer1M: 0.55 };
    }
    return { inputPer1M: 0.27, outputPer1M: 1.1, cacheReadPer1M: 0.07, cacheWritePer1M: 0.27 };
  }

  // Qwen / Alibaba
  if (base.includes("qwen")) {
    if (base.includes("flash") || base.includes("turbo") || base.includes("7b") || base.includes("8b")) {
      return { inputPer1M: 0.05, outputPer1M: 0.2, cacheReadPer1M: 0.0125, cacheWritePer1M: 0.05 };
    }
    if (base.includes("max") || base.includes("coder-plus") || base.includes("qwen3-coder")) {
      return { inputPer1M: 1.2, outputPer1M: 6.0, cacheReadPer1M: 0.3, cacheWritePer1M: 1.2 };
    }
    return { inputPer1M: 0.4, outputPer1M: 1.2, cacheReadPer1M: 0.1, cacheWritePer1M: 0.4 };
  }

  // Kimi / Moonshot
  if (base.includes("kimi") || base.includes("moonshot")) {
    return { inputPer1M: 0.6, outputPer1M: 2.5, cacheReadPer1M: 0.15, cacheWritePer1M: 0.6 };
  }

  // Devin / SWE
  if (base.includes("swe-2") || base.includes("swe-1") || base.includes("swe2")) {
    return { inputPer1M: 2.0, outputPer1M: 8.0, cacheReadPer1M: 0.2, cacheWritePer1M: 2.0 };
  }

  // Zhipu GLM
  if (base.includes("glm-")) {
    return { inputPer1M: 0.6, outputPer1M: 2.2, cacheReadPer1M: 0.11, cacheWritePer1M: 0.6 };
  }

  // MiniMax
  if (base.includes("minimax")) {
    return { inputPer1M: 0.3, outputPer1M: 1.2, cacheReadPer1M: 0.03, cacheWritePer1M: 0.3 };
  }

  // xAI Grok
  if (base.includes("grok")) {
    if (base.includes("mini") || base.includes("fast")) {
      return { inputPer1M: 0.3, outputPer1M: 0.5, cacheReadPer1M: 0.075, cacheWritePer1M: 0.3 };
    }
    return { inputPer1M: 3.0, outputPer1M: 15.0, cacheReadPer1M: 0.75, cacheWritePer1M: 3.0 };
  }

  // Mistral / Devstral / Codestral
  if (base.includes("mistral") || base.includes("devstral") || base.includes("codestral")) {
    return { inputPer1M: 0.4, outputPer1M: 2.0, cacheReadPer1M: 0.1, cacheWritePer1M: 0.4 };
  }

  return null;
}

/**
 * Estimates USD cost for one turn/message from normalized token counts where
 * `inputTokens` represents TOTAL input tokens (uncached + cacheRead + cacheWrite).
 */
export function estimateModelCostUsd(
  model: string | null | undefined,
  tokens: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  },
): { usd: number; matched: boolean; localFree: boolean } {
  const rates = resolveModelPricing(model);
  if (!rates) return { usd: 0, matched: false, localFree: false };
  if (rates.localFree) return { usd: 0, matched: true, localFree: true };
  const input = Math.max(0, Number.isFinite(tokens.inputTokens) ? tokens.inputTokens : 0);
  const output = Math.max(0, Number.isFinite(tokens.outputTokens) ? tokens.outputTokens : 0);
  const cacheRead = Math.max(0, Number.isFinite(tokens.cacheReadTokens ?? 0) ? (tokens.cacheReadTokens ?? 0) : 0);
  const cacheWrite = Math.max(0, Number.isFinite(tokens.cacheWriteTokens ?? 0) ? (tokens.cacheWriteTokens ?? 0) : 0);
  const uncachedInput = Math.max(0, input - cacheRead - cacheWrite);
  const usd =
    (uncachedInput * rates.inputPer1M +
      cacheRead * rates.cacheReadPer1M +
      cacheWrite * rates.cacheWritePer1M +
      output * rates.outputPer1M) /
    1_000_000;
  return { usd: roundUsdMicro(usd), matched: true, localFree: false };
}

/** Estimates USD saved from prompt-cache reads compared against full uncached input token cost. */
export function estimatePromptCacheSavingsUsd(model: string | null | undefined, cacheReadTokens: number): number {
  if (!Number.isFinite(cacheReadTokens) || cacheReadTokens <= 0) return 0;
  const rates = resolveModelPricing(model);
  if (rates?.localFree) return 0;
  const savedPer1M = rates ? Math.max(0, rates.inputPer1M - rates.cacheReadPer1M) : 1.2;
  return roundUsdMicro((cacheReadTokens / 1_000_000) * savedPer1M);
}

const EXECUTOR_DISPLAY_NAMES: Record<string, string> = {
  ramulus: "Ramulus",
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
  gemini: "Gemini CLI",
  pi: "Pi",
  copilot: "GitHub Copilot",
  qwen: "Qwen Code",
  "qwen-code": "Qwen Code",
  cline: "Cline",
  grok: "Grok Build",
  "grok-build": "Grok Build",
  cursor: "Grok Build",
  xai: "xAI",
  kiro: "Kiro",
  "kiro-cli": "Kiro",
  codebuddy: "CodeBuddy",
  "codebuddy-code": "CodeBuddy",
  hermes: "Hermes Agent",
  qoder: "Qoder",
  goose: "Goose",
  omp: "Oh My Pi",
  "deepseek-harness": "DeepSeek",
  deepseek: "DeepSeek",
  devin: "Devin",
  agy: "Antigravity",
  kimi: "Kimi Code",
  "kimi-code": "Kimi Code",
  kilo: "Kilo",
  "factory-droid": "Factory Droid",
  "minimax-code": "MiniMax Code",
  droid: "Factory Droid",
  mcode: "MiniMax Code",
  magpie: "Magpie",
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  openrouter: "OpenRouter",
  ollama: "Ollama",
  lmstudio: "LM Studio",
};

export function knownExecutorDisplayName(executor?: string): string | undefined {
  const key = executor?.trim().toLowerCase();
  return key && Object.hasOwn(EXECUTOR_DISPLAY_NAMES, key) ? EXECUTOR_DISPLAY_NAMES[key] : undefined;
}

export function usageExecutorDisplayName(executor: string): string {
  const trimmed = executor.trim();
  if (!trimmed) return "Unknown";
  const tilde = trimmed.indexOf("~");
  const raw = tilde >= 0 ? trimmed.slice(tilde + 1) : trimmed;
  const hit = knownExecutorDisplayName(raw);
  if (hit) return hit;
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}
