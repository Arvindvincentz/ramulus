// Aggregate Usage, Cost & Quota Analytics across Ramulus `turn_usage` AND local native CLI
// session telemetry (Claude Code, Codex, Pi, OpenCode, GitHub Copilot, Gemini CLI, Qwen Code, Antigravity),
// with automatic Ramulus-vs-native deduplication, model cost estimation, local-timezone daily
// rollups, workspace/project/session attribution, live subscription quotas, and monthly budget alerts.
import { basename, join } from "node:path";
import {
  isLocalMagpieEndpoint,
  magpieProfileDirectory,
  type NativeRateLimitSnapshot,
  type NativeUsageRootTarget,
  NativeUsageScanCache,
  type NativeUsageScanResult,
  type NativeUsageSourceId,
  normalizeCwdKey,
  type ReadOnlySqliteRunner,
  scanNativeUsage,
} from "@ramulus/agents";
import {
  estimateModelCostUsd,
  estimatePromptCacheSavingsUsd,
  type RateLimitSummary,
  type UsageBreakdownRow,
  UsageBudgetConfig,
  type UsageCostSource,
  type UsageDailyBucket,
  type UsageExecutorQuota,
  type UsageOriginKind,
  type UsageQuotaWindow,
  UsageRange,
  type UsageSessionRow,
  UsageSourceScope,
  type UsageSourceStat,
  type UsageSummaryReport,
  type UsageTotals,
  usageExecutorDisplayName,
} from "@ramulus/core";
import {
  fetchMagpieQuotas,
  type MagpieQuotaEndpoint,
  normalizeMagpieProviderExecutor,
  normalizePlanLabel,
} from "../agents/magpie-quotas.ts";
import { accountCommandEnv, profileLaunchConfig } from "../agents/profiles.ts";
import type { SecretVault } from "../security/vault.ts";
import type { Db } from "../storage/db.ts";
import type { Repo } from "../storage/repo.ts";
import type { Executors } from "./agents/executors.ts";

const USAGE_BUDGET_KV_KEY = "usage_budget";
const DAY_MS = 86_400_000;
const NATIVE_SCAN_TTL_MS = 15_000;
const LIVE_QUOTA_TTL_MS = 60_000;
const LIVE_QUOTA_PROBE_TIMEOUT_MS = 16_000;
const MAX_PROBED_PROFILES = 6;
const TOP_SESSIONS_LIMIT = 20;

export class UsageError extends Error {
  readonly status: 400;
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "UsageError";
    this.status = 400;
    this.code = code;
  }
}

interface JoinedUsageRow {
  turn_id: string;
  agent_id: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number | null;
  recorded_at: number;
  turn_data: string | null;
  agent_executor: string | null;
  agent_title: string | null;
  agent_native_executor: string | null;
  agent_native_id: string | null;
  workspace_id: string | null;
  workspace_name: string | null;
  agent_data: string | null;
  project_id: string | null;
  project_name: string | null;
}

export interface UsageAnalyticsServiceOptions {
  db: Db;
  repo: Repo;
  executors?: Executors;
  vault?: SecretVault;
  env?: NodeJS.ProcessEnv;
  /** Override native disk usage roots (defaults to local CLI roots + isolated profiles). */
  nativeRoots?: readonly NativeUsageRootTarget[];
  gatewayProfileRoot?: string;
  /** Enable zero-process local native CLI usage scanning (default: true). */
  enableNativeScan?: boolean;
  /** Enable bounded live quota probes (adapter `readRateLimits` + local Magpie gateway, default: true). */
  enableLiveQuotas?: boolean;
  /** Optional custom fetch implementation for gateway quota tests. */
  fetchFn?: typeof fetch;
  /** Optional read-only SQLite query port for external native CLI usage databases (e.g. OpenCode, Antigravity). */
  queryReadOnlySqlite?: ReadOnlySqliteRunner;
  now?: () => number;
}

export interface GetUsageSummaryOptions {
  source?: string;
  tzOffsetMinutes?: number;
  refresh?: boolean;
  allowedWorkspaceIds?: ReadonlySet<string> | null;
  signal?: AbortSignal;
}

function roundUsd(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

function clampTzOffsetMinutes(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.max(-840, Math.min(840, Math.trunc(raw)));
}

function localDayString(ts: number, tzOffsetMinutes: number): string {
  const shifted = new Date(ts + tzOffsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const day = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function localMonthBounds(
  ts: number,
  tzOffsetMinutes: number,
): { monthStartMs: number; dayOfMonth: number; daysInMonth: number } {
  const offsetMs = tzOffsetMinutes * 60_000;
  const shifted = new Date(ts + offsetMs);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  const dayOfMonth = shifted.getUTCDate();
  const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const monthStartMs = Date.UTC(y, m, 1) - offsetMs;
  return { monthStartMs, dayOfMonth, daysInMonth };
}

function rangeCutoff(range: UsageRange, now: number): number {
  switch (range) {
    case "7d":
      return now - 7 * DAY_MS;
    case "30d":
      return now - 30 * DAY_MS;
    case "90d":
      return now - 90 * DAY_MS;
    case "all":
      return 0;
  }
}

interface TotalsAccumulator extends UsageTotals {
  sessionIds: Set<string>;
  hasReported: boolean;
  hasEstimated: boolean;
  hasUnpriced: boolean;
  hasRamulus: boolean;
  hasNative: boolean;
}

function createTotalsAcc(): TotalsAccumulator {
  return {
    turns: 0,
    sessions: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    reportedCostUsd: 0,
    estimatedCostUsd: 0,
    estimatedCacheSavingsUsd: 0,
    costSource: "unpriced",
    sessionIds: new Set<string>(),
    hasReported: false,
    hasEstimated: false,
    hasUnpriced: false,
    hasRamulus: false,
    hasNative: false,
  };
}

interface UsageDelta {
  sessionKey: string;
  origin: "ramulus" | "native";
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  reportedCostUsd: number;
  effectiveCostUsd: number;
  costKind: "reported" | "estimated" | "unpriced";
  cacheSavingsUsd: number;
}

function accumulateTotals(acc: TotalsAccumulator, delta: UsageDelta): void {
  acc.turns += 1;
  acc.sessionIds.add(delta.sessionKey);
  acc.sessions = acc.sessionIds.size;
  acc.inputTokens += delta.inputTokens;
  acc.outputTokens += delta.outputTokens;
  acc.cacheReadTokens += delta.cacheReadTokens;
  acc.cacheWriteTokens += delta.cacheWriteTokens;
  acc.reasoningTokens += delta.reasoningTokens;
  acc.reportedCostUsd = roundUsd(acc.reportedCostUsd + delta.reportedCostUsd);
  acc.estimatedCostUsd = roundUsd(acc.estimatedCostUsd + delta.effectiveCostUsd);
  acc.estimatedCacheSavingsUsd = roundUsd(acc.estimatedCacheSavingsUsd + delta.cacheSavingsUsd);
  if (delta.costKind === "reported") acc.hasReported = true;
  else if (delta.costKind === "estimated") acc.hasEstimated = true;
  else acc.hasUnpriced = true;
  if (delta.origin === "ramulus") acc.hasRamulus = true;
  else acc.hasNative = true;
}

function resolveCostSource(acc: TotalsAccumulator): UsageCostSource {
  if (acc.hasReported && (acc.hasEstimated || acc.hasUnpriced)) return "mixed";
  if (acc.hasReported) return "reported";
  if (acc.hasEstimated) return "estimated";
  return "unpriced";
}

function resolveOriginKind(acc: TotalsAccumulator): UsageOriginKind {
  if (acc.hasRamulus && acc.hasNative) return "mixed";
  if (acc.hasNative) return "native";
  return "ramulus";
}

function finalizeTotals(acc: TotalsAccumulator): UsageTotals {
  return {
    turns: acc.turns,
    sessions: acc.sessionIds.size,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    reasoningTokens: acc.reasoningTokens,
    reportedCostUsd: acc.reportedCostUsd,
    estimatedCostUsd: acc.estimatedCostUsd,
    estimatedCacheSavingsUsd: acc.estimatedCacheSavingsUsd,
    costSource: resolveCostSource(acc),
  };
}

type CachedAgentTurnMeta = { executor?: string | undefined; model?: string | null | undefined };

function parseTurnMeta(
  turnData: string | null,
  agentData: string | null,
  fallbackExecutor: string | null,
  agentMetaCache?: Map<string, CachedAgentTurnMeta>,
  agentId?: string,
): { executor: string; model: string | null; reasoningTokens: number } {
  let executor = fallbackExecutor?.trim() || "";
  let model: string | null = null;
  let reasoningTokens = 0;
  if (turnData) {
    try {
      const parsed = JSON.parse(turnData) as {
        usage?: { executor?: string; model?: string | null; reasoningTokens?: number };
      };
      if (parsed.usage?.executor) executor = parsed.usage.executor;
      if (parsed.usage?.model) model = parsed.usage.model;
      if (
        typeof parsed.usage?.reasoningTokens === "number" &&
        Number.isFinite(parsed.usage.reasoningTokens) &&
        parsed.usage.reasoningTokens > 0
      ) {
        reasoningTokens = Math.trunc(parsed.usage.reasoningTokens);
      }
    } catch {
      // ignore malformed turn json
    }
  }
  if ((!executor || !model) && agentData) {
    let parsed = agentId && agentMetaCache ? agentMetaCache.get(agentId) : undefined;
    if (!parsed) {
      let resolved: CachedAgentTurnMeta = {};
      try {
        const raw = JSON.parse(agentData) as { executor?: string; model?: string | null };
        resolved = { executor: raw.executor, model: raw.model };
      } catch {
        resolved = {};
      }
      parsed = resolved;
      if (agentId && agentMetaCache) agentMetaCache.set(agentId, resolved);
    }
    if (!executor && parsed.executor) executor = parsed.executor;
    if (!model && parsed.model) model = parsed.model;
  }
  return { executor: executor || "unknown", model, reasoningTokens };
}

function computeEffectiveCost(
  reportedUsd: number | null,
  model: string | null,
  tokens: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number },
): { reportedCostUsd: number; effectiveCostUsd: number; costKind: "reported" | "estimated" | "unpriced" } {
  if (typeof reportedUsd === "number" && Number.isFinite(reportedUsd) && reportedUsd > 0) {
    const clean = roundUsd(reportedUsd);
    return { reportedCostUsd: clean, effectiveCostUsd: clean, costKind: "reported" };
  }
  const est = estimateModelCostUsd(model, tokens);
  if (est.matched && !est.localFree && est.usd > 0) {
    return { reportedCostUsd: 0, effectiveCostUsd: est.usd, costKind: "estimated" };
  }
  return { reportedCostUsd: 0, effectiveCostUsd: 0, costKind: "unpriced" };
}

interface WorkspaceMatchEntry {
  id: string;
  name: string;
  projectId: string;
  projectName: string;
  normPath: string;
}

function matchWorkspace(normCwd: string, workspaces: readonly WorkspaceMatchEntry[]): WorkspaceMatchEntry | null {
  if (!normCwd) return null;
  for (const ws of workspaces) {
    if (!ws.normPath) continue;
    if (normCwd === ws.normPath) return ws;
    const prefix = ws.normPath.endsWith("/") || ws.normPath.endsWith("\\") ? ws.normPath : `${ws.normPath}/`;
    const winPrefix = ws.normPath.endsWith("\\") ? ws.normPath : `${ws.normPath}\\`;
    if (normCwd.startsWith(prefix) || normCwd.startsWith(winPrefix)) return ws;
  }
  return null;
}

const NATIVE_SOURCE_LABELS: Record<NativeUsageSourceId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  opencode: "OpenCode",
  kilo: "Kilo",
  "minimax-code": "MiniMax Code",
  "factory-droid": "Factory Droid",
  codebuddy: "CodeBuddy",
  copilot: "GitHub Copilot",
  gemini: "Gemini CLI",
  qwen: "Qwen Code",
  agy: "Antigravity",
  grok: "Grok Build",
};

interface BreakdownAcc {
  key: string;
  label: string;
  sublabel: string | null;
  executor: string | null;
  totals: TotalsAccumulator;
}

interface SessionAcc {
  key: string;
  title: string;
  executor: string;
  executorLabel: string;
  model: string | null;
  projectId: string | null;
  projectLabel: string | null;
  workspaceId: string | null;
  workspaceLabel: string | null;
  agentId: string | null;
  nativeId: string | null;
  origin: "ramulus" | "native";
  updatedAt: number;
  totals: TotalsAccumulator;
}

interface LiveQuotaProbeResult {
  byExecutor: Map<string, RateLimitSummary>;
  byProfile: Map<string, RateLimitSummary>;
  gatewayQuotas: UsageExecutorQuota[];
}

function toUsageQuotaWindows(rl: RateLimitSummary | null | undefined): UsageQuotaWindow[] {
  if (!rl) return [];
  return rl.windows.map((w) => ({
    id: w.id,
    label: w.label,
    group: w.group ?? null,
    usedPercent: Math.max(0, Math.min(100, w.usedPercent)),
    resetsAt: w.resetsAt !== null && w.resetsAt > 0 ? w.resetsAt : null,
    displayValue: w.displayValue ?? null,
    textOnly: w.textOnly === true,
  }));
}

function areWindowsStale(windows: readonly UsageQuotaWindow[], now: number): boolean {
  const numeric = windows.filter((w) => !w.textOnly);
  return numeric.length > 0 && numeric.every((w) => w.resetsAt !== null && w.resetsAt <= now);
}

function isAnyActiveWindowFull(windows: readonly UsageQuotaWindow[], now: number): boolean {
  const numeric = windows.filter((w) => !w.textOnly);
  if (numeric.length === 0) return false;
  const groups = new Map<string, UsageQuotaWindow[]>();
  for (const w of numeric) {
    const key = w.group ?? "";
    const list = groups.get(key) ?? [];
    list.push(w);
    groups.set(key, list);
  }
  const groupList = [...groups.values()];
  if (groupList.length > 1) {
    return groupList.every((gw) => gw.some((w) => w.usedPercent >= 100 && (w.resetsAt === null || w.resetsAt > now)));
  }
  return numeric.some((w) => w.usedPercent >= 100 && (w.resetsAt === null || w.resetsAt > now));
}

function compatibleAccountField(a: string | null, b: string | null): boolean {
  return !a || !b || a.trim().toLowerCase() === b.trim().toLowerCase();
}

function quotaSortRank(q: UsageExecutorQuota): number {
  if (q.status === "expired" || q.status === "error") return 4;
  if (q.stale) return 3;
  if (q.windows.some((w) => !w.textOnly)) return q.isActive ? 0 : 1;
  if (q.authKind === "subscription_oauth" || q.plan || q.balanceDisplay) return 2;
  return 2.5;
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

export class UsageAnalyticsService {
  readonly #db: Db;
  readonly #repo: Repo;
  readonly #executors: Executors | undefined;
  readonly #vault: SecretVault | undefined;
  readonly #env: NodeJS.ProcessEnv;
  readonly #nativeRoots: readonly NativeUsageRootTarget[] | undefined;
  readonly #gatewayProfileRoot: string | undefined;
  readonly #enableNativeScan: boolean;
  readonly #enableLiveQuotas: boolean;
  readonly #fetchFn: typeof fetch | undefined;
  readonly #queryReadOnlySqlite: ReadOnlySqliteRunner | undefined;
  readonly #now: () => number;
  readonly #nativeFileCache = new NativeUsageScanCache();
  #cachedNativeScan: { scannedAt: number; sinceMs: number; result: NativeUsageScanResult } | null = null;
  #inflightNativeScan: { sinceMs: number; refresh: boolean; task: Promise<NativeUsageScanResult> } | null = null;
  #cachedLiveQuotas: { probedAt: number; result: LiveQuotaProbeResult } | null = null;
  #inflightLiveQuotas: { refresh: boolean; task: Promise<LiveQuotaProbeResult> } | null = null;
  readonly #seededExecutorRateLimits = new Map<string, RateLimitSummary>();

  constructor(options: UsageAnalyticsServiceOptions) {
    this.#db = options.db;
    this.#repo = options.repo;
    this.#executors = options.executors;
    this.#vault = options.vault;
    this.#env = options.env ?? process.env;
    this.#nativeRoots = options.nativeRoots;
    this.#gatewayProfileRoot = options.gatewayProfileRoot;
    this.#enableNativeScan = options.enableNativeScan !== false;
    this.#enableLiveQuotas = options.enableLiveQuotas !== false;
    this.#fetchFn = options.fetchFn;
    this.#queryReadOnlySqlite = options.queryReadOnlySqlite;
    this.#now = options.now ?? (() => Date.now());
  }

  getBudget(): UsageBudgetConfig {
    const raw = this.#repo.getKv<unknown>(USAGE_BUDGET_KV_KEY);
    if (!raw) return UsageBudgetConfig.parse({});
    const parsed = UsageBudgetConfig.safeParse(raw);
    return parsed.success ? parsed.data : UsageBudgetConfig.parse({});
  }

  updateBudget(rawInput: unknown): UsageBudgetConfig {
    const parsed = UsageBudgetConfig.safeParse(rawInput);
    if (!parsed.success) {
      throw new UsageError("invalid_budget", parsed.error.issues[0]?.message ?? "Invalid usage budget configuration");
    }
    this.#repo.setKv(USAGE_BUDGET_KV_KEY, parsed.data, this.#now());
    return parsed.data;
  }

  #extraProfileRoots(): NativeUsageRootTarget[] {
    const extra: NativeUsageRootTarget[] = [];
    let profiles: ReturnType<Repo["agentProfiles"]> = [];
    try {
      profiles = this.#repo.agentProfiles();
    } catch {
      return extra;
    }
    if (this.#gatewayProfileRoot) {
      // MiniMax keeps native history under its active configuration directory.
      for (const cred of this.#repo.vaultCredentials()) {
        if (
          cred.kind !== "custom_gateway" ||
          cred.provider !== "magpie" ||
          !cred.baseUrl ||
          !isLocalMagpieEndpoint(cred.baseUrl)
        )
          continue;
        const dir = magpieProfileDirectory(this.#gatewayProfileRoot, "minimax-code", cred.baseUrl, cred.id);
        extra.push({
          source: "minimax-code",
          rootPath: join(dir, "v2", "sqlite", "runtime-state.sqlite"),
          profileName: cred.label,
        });
      }
    }
    for (const p of profiles) {
      if (!p.directory) continue;
      if (p.executor === "claude") {
        extra.push({ source: "claude", rootPath: join(p.directory, "projects"), profileName: p.name });
      } else if (p.executor === "codex") {
        extra.push({ source: "codex", rootPath: join(p.directory, "sessions"), profileName: p.name });
      } else if (p.executor === "pi") {
        extra.push({ source: "pi", rootPath: join(p.directory, "sessions"), profileName: p.name });
      } else if (p.executor === "gemini") {
        extra.push({ source: "gemini", rootPath: join(p.directory, ".gemini", "tmp"), profileName: p.name });
        extra.push({ source: "gemini", rootPath: join(p.directory, "tmp"), profileName: p.name });
      } else if (p.executor === "copilot") {
        extra.push({
          source: "copilot",
          rootPath: join(p.directory, "config", "copilot", "session-state"),
          profileName: p.name,
        });
        extra.push({
          source: "copilot",
          rootPath: join(p.directory, "data", "copilot", "session-state"),
          profileName: p.name,
        });
        extra.push({ source: "copilot", rootPath: join(p.directory, "session-state"), profileName: p.name });
      } else if (p.executor === "factory-droid") {
        extra.push({ source: p.executor, rootPath: join(p.directory, ".factory", "sessions"), profileName: p.name });
      } else if (p.executor === "codebuddy") {
        extra.push({ source: p.executor, rootPath: join(p.directory, "projects"), profileName: p.name });
      } else if (p.executor === "kilo") {
        extra.push({ source: "kilo", rootPath: join(p.directory, "data", "kilo", "kilo.db"), profileName: p.name });
      } else if (p.executor === "minimax-code") {
        extra.push({
          source: "minimax-code",
          rootPath: join(p.directory, "v2", "sqlite", "runtime-state.sqlite"),
          profileName: p.name,
        });
      } else if (p.executor === "opencode") {
        extra.push({
          source: "opencode",
          rootPath: join(p.directory, "data", "opencode", "opencode.db"),
          profileName: p.name,
        });
        extra.push({ source: "opencode", rootPath: join(p.directory, "opencode.db"), profileName: p.name });
      } else if (p.executor === "agy") {
        extra.push({ source: "agy", rootPath: join(p.directory, "antigravity-cli", "brain"), profileName: p.name });
      } else if (p.executor === "grok") {
        extra.push({ source: "grok", rootPath: join(p.directory, "sessions"), profileName: p.name });
      }
    }
    return extra;
  }

  async #scanNative(sinceMs: number, refresh: boolean, signal?: AbortSignal): Promise<NativeUsageScanResult | null> {
    if (!this.#enableNativeScan) return null;
    const now = this.#now();
    if (
      !refresh &&
      this.#cachedNativeScan &&
      now - this.#cachedNativeScan.scannedAt < NATIVE_SCAN_TTL_MS &&
      this.#cachedNativeScan.sinceMs <= sinceMs
    ) {
      return this.#cachedNativeScan.result;
    }
    if (refresh) {
      this.#cachedNativeScan = null;
    }
    const running = this.#inflightNativeScan;
    if (running) {
      if (running.sinceMs <= sinceMs && (!refresh || running.refresh)) return awaitWithAbort(running.task, signal);
      await awaitWithAbort(running.task, signal);
      return this.#scanNative(sinceMs, refresh, signal);
    }
    // Keep the shared single-flight disk scan independent of one caller's AbortSignal (e.g. React StrictMode
    // remount or range toggle) so one aborted request never poisons concurrent or subsequent readers.
    const task = scanNativeUsage({
      env: this.#env,
      ...(this.#nativeRoots !== undefined ? { roots: this.#nativeRoots } : { extraRoots: this.#extraProfileRoots() }),
      sinceMs,
      cache: this.#nativeFileCache,
      ...(this.#queryReadOnlySqlite ? { queryReadOnlySqlite: this.#queryReadOnlySqlite } : {}),
    })
      .then((result) => {
        this.#cachedNativeScan = { scannedAt: this.#now(), sinceMs, result };
        return result;
      })
      .finally(() => {
        if (this.#inflightNativeScan?.task === task) this.#inflightNativeScan = null;
      });
    this.#inflightNativeScan = { sinceMs, refresh, task };
    return awaitWithAbort(task, signal);
  }

  #resolveMagpieEndpoints(): MagpieQuotaEndpoint[] {
    const endpoints: MagpieQuotaEndpoint[] = [];
    let creds: ReturnType<Repo["vaultCredentials"]> = [];
    try {
      creds = this.#repo.vaultCredentials();
    } catch {
      return endpoints;
    }
    for (const cred of creds) {
      const pLower = cred.provider.trim().toLowerCase();
      const isMagpie = pLower === "magpie" || Boolean(cred.baseUrl && /:3425(?:\/|$)/.test(cred.baseUrl));
      if (!isMagpie || !cred.baseUrl) continue;
      let bearerToken: string | null = null;
      try {
        const rec = this.#vault?.readSecrets(cred.id);
        bearerToken = rec?.secrets.apiKey ?? rec?.secrets.token ?? rec?.secrets.bearerToken ?? null;
      } catch {
        // ignore unreadable vault entry
      }
      const cleanLabel = cred.label?.trim();
      endpoints.push({
        baseUrl: cred.baseUrl,
        bearerToken,
        label: !cleanLabel || /^magpie local gateway$/i.test(cleanLabel) ? "Magpie" : cleanLabel,
      });
    }
    return endpoints;
  }

  async #probeLiveQuotas(refresh: boolean, signal?: AbortSignal): Promise<LiveQuotaProbeResult> {
    const empty: LiveQuotaProbeResult = { byExecutor: new Map(), byProfile: new Map(), gatewayQuotas: [] };
    if (!this.#enableLiveQuotas) return empty;
    const now = this.#now();
    const cachedExpiredWindow = (res: LiveQuotaProbeResult, probedAt: number): boolean => {
      for (const rl of res.byExecutor.values()) {
        if (rl.windows.some((w) => !w.textOnly && w.resetsAt !== null && w.resetsAt > probedAt && w.resetsAt <= now)) {
          return true;
        }
      }
      for (const q of res.gatewayQuotas) {
        if (q.windows.some((w) => !w.textOnly && w.resetsAt !== null && w.resetsAt > probedAt && w.resetsAt <= now)) {
          return true;
        }
      }
      return false;
    };
    if (
      !refresh &&
      this.#cachedLiveQuotas &&
      now - this.#cachedLiveQuotas.probedAt < LIVE_QUOTA_TTL_MS &&
      !cachedExpiredWindow(this.#cachedLiveQuotas.result, this.#cachedLiveQuotas.probedAt)
    ) {
      return this.#cachedLiveQuotas.result;
    }
    if (refresh) {
      this.#cachedLiveQuotas = null;
    }
    if (this.#inflightLiveQuotas && (!refresh || this.#inflightLiveQuotas.refresh)) {
      return awaitWithAbort(this.#inflightLiveQuotas.task, signal);
    }

    // Decouple the shared single-flight live quota probe from any single HTTP request's AbortSignal
    // (each sub-probe uses its own bounded AbortSignal.timeout) so one canceled request never caches empty quotas.
    const run = async (): Promise<LiveQuotaProbeResult> => {
      const byExecutor = new Map<string, RateLimitSummary>();
      const byProfile = new Map<string, RateLimitSummary>();
      const tasks: Promise<void>[] = [];

      const runtimeEnv = this.#executors?.runtimeEnv() ?? this.#env;
      const executors = this.#executors?.list() ?? [];
      for (const ex of executors) {
        if (ex.id === "ramulus") continue;
        if (ex.readiness.status !== "ready" && ex.readiness.status !== "partial") continue;
        const adapter = this.#executors?.adapter(ex.id);
        const reader = adapter?.auth?.readRateLimits;
        if (!reader) continue;
        const activeAcct = ex.auth?.accounts.find((a) => a.isActive) ?? ex.auth?.accounts[0] ?? null;
        const seededRl = this.#seededExecutorRateLimits.get(ex.id) ?? null;
        const cachedRl =
          seededRl && (!activeAcct?.rateLimits || seededRl.updatedAt >= activeAcct.rateLimits.updatedAt)
            ? seededRl
            : (activeAcct?.rateLimits ?? null);
        // Skip redundant cold probe only when executor already holds a fresh (< 60s) live rate limit with non-expired windows.
        const hasExpiredWindow =
          cachedRl?.windows.some((w) => !w.textOnly && w.resetsAt !== null && w.resetsAt > 0 && w.resetsAt <= now) ??
          false;
        if (
          !refresh &&
          !hasExpiredWindow &&
          cachedRl &&
          cachedRl.windows.length > 0 &&
          now - cachedRl.updatedAt < LIVE_QUOTA_TTL_MS
        ) {
          byExecutor.set(ex.id, cachedRl);
          continue;
        }
        tasks.push(
          (async () => {
            const timeoutSig = AbortSignal.timeout(LIVE_QUOTA_PROBE_TIMEOUT_MS);
            try {
              const rl = await reader(accountCommandEnv(this.#repo, ex.id, runtimeEnv), undefined, timeoutSig, {
                background: !refresh,
              });
              if (rl) byExecutor.set(ex.id, rl);
            } catch {
              // keep cached / fallback info cleanly
            }
          })(),
        );
      }

      // Probe isolated profiles for adapters that expose live `readRateLimits`.
      let profiles: ReturnType<Repo["agentProfiles"]> = [];
      try {
        profiles = this.#repo.agentProfiles();
      } catch {
        profiles = [];
      }
      let probedProfileCount = 0;
      for (const profile of profiles) {
        if (probedProfileCount >= MAX_PROBED_PROFILES) break;
        const adapter = this.#executors?.adapter(profile.executor);
        const reader = adapter?.auth?.readRateLimits;
        if (!reader) continue;
        const cachedProfRl = profile.lastAccountSummary?.rateLimits ?? null;
        const profExpired =
          cachedProfRl?.windows.some(
            (w) => !w.textOnly && w.resetsAt !== null && w.resetsAt > 0 && w.resetsAt <= now,
          ) ?? false;
        if (
          !refresh &&
          !profExpired &&
          cachedProfRl &&
          cachedProfRl.windows.length > 0 &&
          now - cachedProfRl.updatedAt < LIVE_QUOTA_TTL_MS
        ) {
          byProfile.set(profile.id, cachedProfRl);
          continue;
        }
        probedProfileCount += 1;
        const launchCfg = profileLaunchConfig(profile, this.#vault);
        const mergedEnv = accountCommandEnv(this.#repo, profile.executor, { ...runtimeEnv, ...launchCfg.env });
        tasks.push(
          (async () => {
            const timeoutSig = AbortSignal.timeout(LIVE_QUOTA_PROBE_TIMEOUT_MS);
            try {
              const rl = await reader(mergedEnv, launchCfg.extraArgs, timeoutSig);
              if (rl) byProfile.set(profile.id, rl);
            } catch {
              // ignore profile probe failure
            }
          })(),
        );
      }

      const gatewayPromise = fetchMagpieQuotas({
        endpoints: this.#resolveMagpieEndpoints(),
        env: runtimeEnv,
        refresh,
        ...(this.#fetchFn ? { fetchFn: this.#fetchFn } : {}),
        now: this.#now,
      }).catch(() => [] as UsageExecutorQuota[]);

      const [, gatewayQuotas] = await Promise.all([Promise.all(tasks), gatewayPromise]);
      return { byExecutor, byProfile, gatewayQuotas };
    };

    const task = run()
      .then((result) => {
        if (this.#inflightLiveQuotas?.task === task) this.#cachedLiveQuotas = { probedAt: this.#now(), result };
        return result;
      })
      .finally(() => {
        if (this.#inflightLiveQuotas?.task === task) this.#inflightLiveQuotas = null;
      });
    this.#inflightLiveQuotas = { refresh, task };
    return awaitWithAbort(task, signal);
  }

  #collectQuotas(
    nativeRateLimits: readonly NativeRateLimitSnapshot[],
    live: LiveQuotaProbeResult,
  ): UsageExecutorQuota[] {
    const now = this.#now();
    const out: UsageExecutorQuota[] = [];
    const executors = this.#executors?.list() ?? [];

    // 1. All authenticated native accounts across external executors (every account in multi-account/multi-provider pools).
    for (const ex of executors) {
      if (ex.id === "ramulus") continue;
      const auth = ex.auth;
      if (!auth || auth.accounts.length === 0) continue;
      const liveRl = live.byExecutor.get(ex.id) ?? null;
      const activeAccount = auth.accounts.find((acct) => acct.isActive) ?? auth.accounts[0];

      auth.accounts.forEach((acct, idx) => {
        const useLiveRl = acct === activeAccount && liveRl !== null;
        const rl = useLiveRl ? liveRl : acct.rateLimits;
        const windows = toUsageQuotaWindows(rl);
        const stale = areWindowsStale(windows, now);
        const hasLiveWindows = windows.some((w) => !w.textOnly);

        let status: UsageExecutorQuota["status"];
        if (acct.status === "expired") {
          status = "expired";
        } else if (acct.status === "invalid") {
          status = "error";
        } else if (
          !stale &&
          (rl?.ordinaryUsageAllowed === false || acct.status === "rate_limited" || isAnyActiveWindowFull(windows, now))
        ) {
          status = "rate_limited";
        } else if (acct.status === "available") {
          status = "available";
        } else {
          status = "active";
        }

        const plan = normalizePlanLabel(acct.plan);
        const accountLabel = acct.displayName ?? acct.email ?? null;
        out.push({
          id: `native:${ex.id}:${acct.id || idx}`,
          executor: ex.id,
          executorLabel: ex.name || usageExecutorDisplayName(ex.id),
          accountLabel,
          email: acct.email ?? null,
          orgOrWorkspace: acct.orgOrWorkspace ?? null,
          provider: acct.provider ?? null,
          authKind: acct.authKind,
          plan,
          profileId: null,
          profileName: null,
          gatewayLabel: null,
          isActive: acct.isActive,
          status,
          statusDetail: null,
          ordinaryUsageAllowed: stale
            ? null
            : (rl?.ordinaryUsageAllowed ?? (hasLiveWindows ? status !== "rate_limited" : null)),
          spendControlReached: rl?.spendControlReached ?? null,
          resetCreditsAvailable: rl?.resetCreditsAvailable ?? null,
          balanceDisplay: rl?.balanceDisplay ?? null,
          windows,
          source: hasLiveWindows || rl ? "live_probe" : "native_account",
          stale,
          updatedAt: rl?.updatedAt ?? auth.lastCheckedAt ?? null,
        });
      });
    }

    // 2. Ramulus isolated multi-account profiles (`agentProfiles`).
    let profiles: ReturnType<Repo["agentProfiles"]> = [];
    try {
      profiles = this.#repo.agentProfiles();
    } catch {
      profiles = [];
    }
    for (const profile of profiles) {
      const acct = profile.lastAccountSummary;
      const liveRl = live.byProfile.get(profile.id) ?? null;
      const rl = liveRl ?? acct?.rateLimits ?? null;
      const windows = toUsageQuotaWindows(rl);
      const stale = areWindowsStale(windows, now);

      let status: UsageExecutorQuota["status"] = "unknown";
      if (acct?.status === "expired") status = "expired";
      else if (acct?.status === "invalid") status = "error";
      else if (
        !stale &&
        (rl?.ordinaryUsageAllowed === false || acct?.status === "rate_limited" || isAnyActiveWindowFull(windows, now))
      ) {
        status = "rate_limited";
      } else if (acct || liveRl) {
        status = acct?.status === "available" ? "available" : "active";
      }

      out.push({
        id: `profile:${profile.id}`,
        executor: profile.executor,
        executorLabel: usageExecutorDisplayName(profile.executor),
        accountLabel: acct?.displayName ?? acct?.email ?? profile.name,
        email: acct?.email ?? null,
        orgOrWorkspace: acct?.orgOrWorkspace ?? null,
        provider: acct?.provider ?? null,
        authKind: acct?.authKind ?? "unknown",
        plan: normalizePlanLabel(acct?.plan),
        profileId: profile.id,
        profileName: profile.name,
        gatewayLabel: null,
        isActive: true,
        status,
        statusDetail: null,
        ordinaryUsageAllowed: stale ? null : (rl?.ordinaryUsageAllowed ?? null),
        spendControlReached: rl?.spendControlReached ?? null,
        resetCreditsAvailable: rl?.resetCreditsAvailable ?? null,
        balanceDisplay: rl?.balanceDisplay ?? null,
        windows,
        source: liveRl ? "live_probe" : "isolated_profile",
        stale,
        updatedAt: rl?.updatedAt ?? profile.updatedAt ?? null,
      });
    }

    // 3. Merge live gateway subscriptions & balances (e.g. Magpie `/v1/magpie/quotas`).
    for (const gq of live.gatewayQuotas) {
      const gqHealthy = gq.status !== "expired" && gq.status !== "error";
      const email = gq.email?.toLowerCase();
      const matches =
        gqHealthy && email
          ? out.filter(
              (existing) =>
                existing.profileId === null &&
                existing.gatewayLabel === null &&
                existing.executor === gq.executor &&
                existing.authKind === gq.authKind &&
                existing.email?.toLowerCase() === email &&
                compatibleAccountField(existing.plan, gq.plan) &&
                compatibleAccountField(existing.orgOrWorkspace, gq.orgOrWorkspace),
            )
          : [];
      const match = matches.length === 1 ? matches[0] : undefined;

      if (match) {
        if (!match.plan && gq.plan) match.plan = gq.plan;
        if (!match.orgOrWorkspace && gq.orgOrWorkspace) match.orgOrWorkspace = gq.orgOrWorkspace;
        if (match.resetCreditsAvailable === null && gq.resetCreditsAvailable !== null) {
          match.resetCreditsAvailable = gq.resetCreditsAvailable;
        }
        if (!match.balanceDisplay && gq.balanceDisplay) match.balanceDisplay = gq.balanceDisplay;
        if (gq.gatewayLabel) match.gatewayLabel = gq.gatewayLabel;

        const matchHasNumeric = match.windows.some((w) => !w.textOnly);
        const gqHasNumeric = gq.windows.some((w) => !w.textOnly);
        const gqNewer = (gq.updatedAt ?? 0) > (match.updatedAt ?? 0);
        if ((!matchHasNumeric && gq.windows.length > 0) || (gqHasNumeric && (match.stale || gqNewer))) {
          match.windows = gq.windows;
          match.status = gq.status;
          match.statusDetail = gq.statusDetail;
          match.ordinaryUsageAllowed = gq.ordinaryUsageAllowed;
          match.stale = gq.stale;
          match.updatedAt = gq.updatedAt;
          match.source = gq.source;
        }
        continue;
      }

      // Keep healthy native card untouched when a gateway-stored copy has expired; surface the gateway entry separately.
      out.push(gq);
    }

    // Prune generic placeholder native cards (no email, no plan, no windows) when a gateway already supplies
    // concrete live subscription cards with windows for that same executor.
    const liveGatewaySubExecutors = new Set(
      out
        .filter(
          (q) =>
            q.source === "gateway_live" &&
            q.authKind === "subscription_oauth" &&
            q.status !== "expired" &&
            q.status !== "error" &&
            q.windows.some((w) => !w.textOnly),
        )
        .map((q) => q.executor),
    );
    if (liveGatewaySubExecutors.size > 0) {
      for (let i = out.length - 1; i >= 0; i--) {
        const q = out[i];
        if (!q) continue;
        if (
          q.source === "native_account" &&
          q.profileId === null &&
          q.email === null &&
          q.plan === null &&
          q.windows.length === 0 &&
          liveGatewaySubExecutors.has(q.executor)
        ) {
          out.splice(i, 1);
        }
      }
    }

    // 4. Host SecretVault LLM credentials.
    let vaultCreds: ReturnType<Repo["vaultCredentials"]> = [];
    try {
      vaultCreds = this.#repo.vaultCredentials();
    } catch {
      vaultCreds = [];
    }
    const hasExpandedMagpie = live.gatewayQuotas.length > 0;
    for (const cred of vaultCreds) {
      if (cred.kind === "mcp_secret") continue;
      const pLower = cred.provider.trim().toLowerCase();
      const isMagpie = pLower === "magpie" || Boolean(cred.baseUrl && /:3425(?:\/|$)/.test(cred.baseUrl));
      if (isMagpie && hasExpandedMagpie) continue;

      const executor = normalizeMagpieProviderExecutor(cred.provider);
      const authKind: UsageExecutorQuota["authKind"] =
        cred.kind === "custom_gateway" ? "custom_gateway" : cred.kind === "cloud_iam" ? "cloud_iam" : "api_key";
      out.push({
        id: `vault:${cred.id}`,
        executor,
        executorLabel: cred.label,
        accountLabel: [cred.hint, cred.baseUrl].filter(Boolean).join(" · ") || null,
        email: null,
        orgOrWorkspace: cred.region ?? null,
        provider: cred.provider,
        authKind,
        plan: null,
        profileId: null,
        profileName: null,
        gatewayLabel: null,
        isActive: true,
        status: cred.verifyStatus === "invalid" ? "error" : "active",
        statusDetail: cred.verifyStatus === "invalid" ? (cred.lastVerifyError ?? null) : null,
        ordinaryUsageAllowed: null,
        spendControlReached: null,
        resetCreditsAvailable: null,
        balanceDisplay: null,
        windows: [],
        source: "host_vault",
        stale: false,
        updatedAt: cred.lastVerifiedAt ?? cred.updatedAt ?? null,
      });
    }

    // 5. Fallback: include rate-limit snapshots from recent local CLI logs ONLY when no live quota exists,
    // and explicitly flag snapshots whose reset timestamps have already elapsed so expired logs never lie.
    for (const nrl of nativeRateLimits) {
      const hasLiveForExecutor = out.some(
        (q) =>
          q.executor === nrl.executor &&
          (q.source === "live_probe" || q.source === "gateway_live") &&
          q.windows.some((w) => !w.textOnly),
      );
      if (hasLiveForExecutor) continue;

      const stale = areWindowsStale(nrl.windows, now);
      const existing = out.find((q) => q.executor === nrl.executor && q.profileId === null && q.windows.length === 0);
      if (existing) {
        existing.windows = nrl.windows;
        existing.stale = stale;
        existing.source = "native_log";
        existing.updatedAt = nrl.updatedAt;
        if (!stale && nrl.ordinaryUsageAllowed === false) {
          existing.status = "rate_limited";
          existing.ordinaryUsageAllowed = false;
        } else if (stale) {
          existing.ordinaryUsageAllowed = null;
        } else {
          existing.ordinaryUsageAllowed = existing.ordinaryUsageAllowed ?? nrl.ordinaryUsageAllowed;
        }
        existing.spendControlReached = existing.spendControlReached ?? nrl.spendControlReached;
        continue;
      }

      if (out.some((q) => q.executor === nrl.executor)) continue;
      out.push({
        id: `log:${nrl.executor}`,
        executor: nrl.executor,
        executorLabel: usageExecutorDisplayName(nrl.executor),
        accountLabel: null,
        email: null,
        orgOrWorkspace: null,
        provider: null,
        authKind: "subscription_oauth",
        plan: null,
        profileId: null,
        profileName: null,
        gatewayLabel: null,
        isActive: true,
        status: stale ? "unknown" : nrl.ordinaryUsageAllowed === false ? "rate_limited" : "active",
        statusDetail: null,
        ordinaryUsageAllowed: stale ? null : nrl.ordinaryUsageAllowed,
        spendControlReached: stale ? null : nrl.spendControlReached,
        resetCreditsAvailable: null,
        balanceDisplay: null,
        windows: nrl.windows,
        source: "native_log",
        stale,
        updatedAt: nrl.updatedAt,
      });
    }

    // 6. Stable, readable ordering: active live windows -> standby live windows -> subscriptions -> other accounts -> stale -> expired/error.
    out.sort((a, b) => {
      const rankDiff = quotaSortRank(a) - quotaSortRank(b);
      if (rankDiff !== 0) return rankDiff;
      const execDiff = a.executorLabel.localeCompare(b.executorLabel);
      if (execDiff !== 0) return execDiff;
      return (a.accountLabel ?? a.email ?? a.id).localeCompare(b.accountLabel ?? b.email ?? b.id);
    });
    return out;
  }

  async #readQuotaSources(sinceMs: number | null, refresh: boolean, signal?: AbortSignal) {
    const [nativeScan, live] = await Promise.all([
      sinceMs === null ? null : this.#scanNative(sinceMs, refresh, signal),
      this.#probeLiveQuotas(refresh, signal),
    ]);
    return { nativeScan, quotas: this.#collectQuotas(nativeScan?.rateLimits ?? [], live) };
  }

  seedExecutorRateLimit(executor: string, rateLimits: RateLimitSummary): void {
    this.#seededExecutorRateLimits.set(executor, rateLimits);
    this.#cachedLiveQuotas = null;
  }

  invalidateQuotas(): void {
    this.#cachedLiveQuotas = null;
  }

  async getQuotas(signal?: AbortSignal): Promise<UsageExecutorQuota[]> {
    // Live account & gateway quota probes only — never crawl external CLI disk logs in the background.
    const { quotas } = await this.#readQuotaSources(null, false, signal);
    return quotas;
  }

  async getSummary(rawRange: string = "30d", options?: GetUsageSummaryOptions): Promise<UsageSummaryReport> {
    const parsedRange = UsageRange.safeParse(rawRange);
    if (!parsedRange.success) {
      throw new UsageError("invalid_range", `Invalid usage range '${rawRange}'. Expected one of: 7d, 30d, 90d, all.`);
    }
    const parsedSource = UsageSourceScope.safeParse(options?.source ?? "ramulus");
    if (!parsedSource.success) {
      throw new UsageError(
        "invalid_source",
        `Invalid usage source '${options?.source ?? ""}'. Expected one of: all, ramulus, native.`,
      );
    }

    const range = parsedRange.data;
    const sourceScope = parsedSource.data;
    const tzOffset = clampTzOffsetMinutes(options?.tzOffsetMinutes);
    const now = this.#now();
    const cutoff = rangeCutoff(range, now);
    const { monthStartMs, dayOfMonth, daysInMonth } = localMonthBounds(now, tzOffset);
    const allowedWs = options?.allowedWorkspaceIds ?? null;
    const querySince = Math.min(cutoff, monthStartMs);

    // Build normalized workspace lookup for matching native session cwds to Ramulus projects/workspaces.
    const projectsById = new Map(this.#repo.projects().map((p) => [p.id, p]));
    const workspaceEntries: WorkspaceMatchEntry[] = (
      await Promise.all(
        this.#repo.workspaces().map(async (ws) => ({
          id: ws.id,
          name: ws.name,
          projectId: ws.projectId,
          projectName: projectsById.get(ws.projectId)?.name ?? ws.name,
          normPath: await normalizeCwdKey(ws.path),
        })),
      )
    ).sort((a, b) => b.normPath.length - a.normPath.length);

    // 1. Read Ramulus SQLite `turn_usage` rows
    const ramulusRows = this.#db
      .stmt<[number], JoinedUsageRow>(
        `SELECT
           tu.turn_id,
           tu.agent_id,
           tu.input_tokens,
           tu.output_tokens,
           tu.cache_read_tokens,
           tu.cache_write_tokens,
           tu.cost_usd,
           tu.recorded_at,
           t.data AS turn_data,
           a.executor AS agent_executor,
           a.title AS agent_title,
           a.native_executor AS agent_native_executor,
           a.native_id AS agent_native_id,
           a.workspace_id AS workspace_id,
           w.name AS workspace_name,
           a.data AS agent_data,
           w.project_id AS project_id,
           p.name AS project_name
         FROM turn_usage tu
         LEFT JOIN turns t ON t.id = tu.turn_id
         LEFT JOIN agents a ON a.id = tu.agent_id
         LEFT JOIN workspaces w ON w.id = a.workspace_id
         LEFT JOIN projects p ON p.id = w.project_id
         WHERE tu.recorded_at >= ?
         ORDER BY tu.recorded_at ASC`,
      )
      .all(querySince);

    // Track native session keys already recorded in Ramulus `turn_usage` so `"all"` mode never double-counts.
    // Also detect legacy context-only sessions (all rows have 0 output, 0 cache, null cost) so richer
    // native disk transcripts can cleanly supersede them in `"all"` mode without double-counting.
    interface RamulusNativeSessionMeta {
      hasRichTelemetry: boolean;
      agentId: string;
      title: string | null;
      projectId: string | null;
      projectLabel: string | null;
      workspaceId: string | null;
      workspaceLabel: string | null;
    }
    const ramulusNativeSessions = new Map<string, RamulusNativeSessionMeta>();
    for (const row of ramulusRows) {
      if (row.agent_native_executor && row.agent_native_id) {
        const nativeKey = `${row.agent_native_executor.toLowerCase()}:${row.agent_native_id}`;
        const rowIsRich =
          Math.trunc(row.output_tokens || 0) > 0 ||
          Math.trunc(row.cache_read_tokens || 0) > 0 ||
          Math.trunc(row.cache_write_tokens || 0) > 0 ||
          (typeof row.cost_usd === "number" && Number.isFinite(row.cost_usd) && row.cost_usd > 0);
        const existing = ramulusNativeSessions.get(nativeKey);
        if (existing) {
          if (rowIsRich) existing.hasRichTelemetry = true;
        } else {
          ramulusNativeSessions.set(nativeKey, {
            hasRichTelemetry: rowIsRich,
            agentId: row.agent_id,
            title: row.agent_title?.trim() || null,
            projectId: row.project_id,
            projectLabel: row.project_name,
            workspaceId: row.workspace_id,
            workspaceLabel: row.workspace_name,
          });
        }
      }
    }

    // 2. Scan native local CLI sessions AND probe live account/gateway quotas concurrently
    const { nativeScan, quotas } = await this.#readQuotaSources(
      sourceScope === "ramulus" ? null : querySince,
      Boolean(options?.refresh),
      options?.signal,
    );

    const supersededRamulusNativeKeys = new Set<string>();
    if (sourceScope === "all" && nativeScan) {
      const nativeKeysWithOutput = new Set<string>();
      for (const rec of nativeScan.records) {
        if (rec.outputTokens > 0 && rec.timestamp >= querySince) {
          nativeKeysWithOutput.add(`${rec.executor.toLowerCase()}:${rec.nativeId}`);
        }
      }
      for (const [nativeKey, meta] of ramulusNativeSessions) {
        if (!meta.hasRichTelemetry && nativeKeysWithOutput.has(nativeKey)) {
          supersededRamulusNativeKeys.add(nativeKey);
        }
      }
    }

    // Aggregation structures
    const totals = createTotalsAcc();
    let currentMonthCostUsd = 0;
    let currentMonthTokens = 0;

    const byDayMap = new Map<string, TotalsAccumulator>();
    const byExecutorMap = new Map<string, BreakdownAcc>();
    const byModelMap = new Map<string, BreakdownAcc>();
    const byProjectMap = new Map<string, BreakdownAcc>();
    const byWorkspaceMap = new Map<string, BreakdownAcc>();
    const bySessionMap = new Map<string, SessionAcc>();

    // Per-source counters (always report Ramulus + all 7 native sources when scanning enabled)
    interface SourceAcc {
      id: string;
      label: string;
      kind: "ramulus" | "native";
      available: boolean;
      sessions: Set<string>;
      turns: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      estimatedCostUsd: number;
      dedupSessions: Set<string>;
      truncatedFiles: number;
    }
    const sourceAccs = new Map<string, SourceAcc>();
    sourceAccs.set("ramulus", {
      id: "ramulus",
      label: "Ramulus",
      kind: "ramulus",
      available: true,
      sessions: new Set(),
      turns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      estimatedCostUsd: 0,
      dedupSessions: new Set(),
      truncatedFiles: 0,
    });
    if (nativeScan) {
      for (const info of nativeScan.sources) {
        sourceAccs.set(info.source, {
          id: info.source,
          label: NATIVE_SOURCE_LABELS[info.source],
          kind: "native",
          available: info.available,
          sessions: new Set(),
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          estimatedCostUsd: 0,
          dedupSessions: new Set(),
          truncatedFiles: info.truncatedFiles,
        });
      }
    }

    const getBreakdown = (
      map: Map<string, BreakdownAcc>,
      key: string,
      label: string,
      sublabel: string | null = null,
      executor: string | null = null,
    ): BreakdownAcc => {
      let entry = map.get(key);
      if (!entry) {
        entry = { key, label, sublabel, executor, totals: createTotalsAcc() };
        map.set(key, entry);
      } else {
        if (!entry.sublabel && sublabel) entry.sublabel = sublabel;
        if (!entry.executor && executor) entry.executor = executor;
      }
      return entry;
    };

    const ingestRecord = (rec: {
      sourceId: string;
      origin: "ramulus" | "native";
      sessionKey: string;
      title: string;
      executor: string;
      model: string | null;
      timestamp: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      reasoningTokens: number;
      reportedCostUsd: number | null;
      projectId: string | null;
      projectLabel: string | null;
      workspaceId: string | null;
      workspaceLabel: string | null;
      agentId: string | null;
      nativeId: string | null;
    }): void => {
      const cost = computeEffectiveCost(rec.reportedCostUsd, rec.model, {
        inputTokens: rec.inputTokens,
        outputTokens: rec.outputTokens,
        cacheReadTokens: rec.cacheReadTokens,
        cacheWriteTokens: rec.cacheWriteTokens,
      });

      if (rec.timestamp >= monthStartMs) {
        currentMonthCostUsd = roundUsd(currentMonthCostUsd + cost.effectiveCostUsd);
        currentMonthTokens += rec.inputTokens + rec.outputTokens;
      }
      if (rec.timestamp < cutoff) return;

      const cacheSavingsUsd = estimatePromptCacheSavingsUsd(rec.model, rec.cacheReadTokens);
      const delta: UsageDelta = {
        sessionKey: rec.sessionKey,
        origin: rec.origin,
        inputTokens: rec.inputTokens,
        outputTokens: rec.outputTokens,
        cacheReadTokens: rec.cacheReadTokens,
        cacheWriteTokens: rec.cacheWriteTokens,
        reasoningTokens: rec.reasoningTokens,
        reportedCostUsd: cost.reportedCostUsd,
        effectiveCostUsd: cost.effectiveCostUsd,
        costKind: cost.costKind,
        cacheSavingsUsd,
      };

      accumulateTotals(totals, delta);

      const srcAcc = sourceAccs.get(rec.sourceId);
      if (srcAcc) {
        srcAcc.sessions.add(rec.sessionKey);
        srcAcc.turns += 1;
        srcAcc.inputTokens += rec.inputTokens;
        srcAcc.outputTokens += rec.outputTokens;
        srcAcc.cacheReadTokens += rec.cacheReadTokens;
        srcAcc.estimatedCostUsd = roundUsd(srcAcc.estimatedCostUsd + cost.effectiveCostUsd);
      }

      const day = localDayString(rec.timestamp, tzOffset);
      let dayAcc = byDayMap.get(day);
      if (!dayAcc) {
        dayAcc = createTotalsAcc();
        byDayMap.set(day, dayAcc);
      }
      accumulateTotals(dayAcc, delta);

      const execLabel = usageExecutorDisplayName(rec.executor);
      accumulateTotals(getBreakdown(byExecutorMap, rec.executor, execLabel, null, rec.executor).totals, delta);

      const modelKey = rec.model?.trim() || "unknown";
      accumulateTotals(getBreakdown(byModelMap, modelKey, modelKey, execLabel, rec.executor).totals, delta);

      const projKey = rec.projectId || "unassigned";
      const projLabel = rec.projectLabel || "Unassigned";
      accumulateTotals(getBreakdown(byProjectMap, projKey, projLabel).totals, delta);

      const wsKey = rec.workspaceId || (rec.workspaceLabel ? `dir:${rec.workspaceLabel}` : "unassigned");
      const wsLabel = rec.workspaceLabel || "Unassigned";
      accumulateTotals(getBreakdown(byWorkspaceMap, wsKey, wsLabel, rec.projectLabel ?? null).totals, delta);

      let sess = bySessionMap.get(rec.sessionKey);
      if (!sess) {
        sess = {
          key: rec.sessionKey,
          title: rec.title,
          executor: rec.executor,
          executorLabel: execLabel,
          model: rec.model,
          projectId: rec.projectId,
          projectLabel: rec.projectLabel,
          workspaceId: rec.workspaceId,
          workspaceLabel: rec.workspaceLabel,
          agentId: rec.agentId,
          nativeId: rec.nativeId,
          origin: rec.origin,
          updatedAt: rec.timestamp,
          totals: createTotalsAcc(),
        };
        bySessionMap.set(rec.sessionKey, sess);
      } else {
        if (rec.timestamp > sess.updatedAt) sess.updatedAt = rec.timestamp;
        if (!sess.model && rec.model) sess.model = rec.model;
      }
      accumulateTotals(sess.totals, delta);
    };

    // Ingest Ramulus rows (unless source === "native")
    if (sourceScope !== "native") {
      const agentMetaCache = new Map<string, CachedAgentTurnMeta>();
      for (const row of ramulusRows) {
        if (allowedWs && (!row.workspace_id || !allowedWs.has(row.workspace_id))) {
          continue;
        }
        const nativeKey =
          row.agent_native_executor && row.agent_native_id
            ? `${row.agent_native_executor.toLowerCase()}:${row.agent_native_id}`
            : null;
        if (nativeKey && supersededRamulusNativeKeys.has(nativeKey)) {
          continue;
        }
        const { executor, model, reasoningTokens } = parseTurnMeta(
          row.turn_data,
          row.agent_data,
          row.agent_executor,
          agentMetaCache,
          row.agent_id,
        );
        const inputTokens = Math.max(0, Math.trunc(row.input_tokens || 0));
        const outputTokens = Math.max(0, Math.trunc(row.output_tokens || 0));
        const cacheReadTokens = Math.max(0, Math.trunc(row.cache_read_tokens || 0));
        const cacheWriteTokens = Math.max(0, Math.trunc(row.cache_write_tokens || 0));
        ingestRecord({
          sourceId: "ramulus",
          origin: "ramulus",
          sessionKey: `ramulus:${row.agent_id}`,
          title: row.agent_title?.trim() || usageExecutorDisplayName(executor),
          executor,
          model,
          timestamp: row.recorded_at,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens,
          reportedCostUsd: row.cost_usd,
          projectId: row.project_id,
          projectLabel: row.project_name,
          workspaceId: row.workspace_id,
          workspaceLabel: row.workspace_name,
          agentId: row.agent_id,
          nativeId: row.agent_native_id,
        });
      }
    }

    // Ingest Native CLI records (when source !== "ramulus")
    if (nativeScan && sourceScope !== "ramulus") {
      const uniqueCwds = new Set<string>();
      for (const rec of nativeScan.records) {
        if (rec.cwd) uniqueCwds.add(rec.cwd);
      }
      const normCwdMap = new Map<string, string>();
      await Promise.all(
        [...uniqueCwds].map(async (rawCwd) => {
          normCwdMap.set(rawCwd, await normalizeCwdKey(rawCwd));
        }),
      );
      for (const rec of nativeScan.records) {
        const dedupKey = `${rec.executor.toLowerCase()}:${rec.nativeId}`;
        const superseded = supersededRamulusNativeKeys.has(dedupKey);
        if (sourceScope === "all" && ramulusNativeSessions.has(dedupKey) && !superseded) {
          sourceAccs.get(rec.source)?.dedupSessions.add(rec.nativeId);
          continue;
        }
        const ramMeta = superseded ? ramulusNativeSessions.get(dedupKey) : undefined;
        const matchedWs = rec.cwd ? matchWorkspace(normCwdMap.get(rec.cwd) ?? "", workspaceEntries) : null;
        const effectiveWorkspaceId = ramMeta?.workspaceId ?? matchedWs?.id ?? null;
        if (allowedWs && (!effectiveWorkspaceId || !allowedWs.has(effectiveWorkspaceId))) {
          continue;
        }
        const cwdLeaf = rec.cwd ? basename(rec.cwd) || rec.cwd : null;
        ingestRecord({
          sourceId: rec.source,
          origin: "native",
          sessionKey: ramMeta ? `ramulus:${ramMeta.agentId}` : `native:${rec.source}:${rec.nativeId}`,
          title: ramMeta?.title || rec.title || cwdLeaf || `${usageExecutorDisplayName(rec.executor)} session`,
          executor: rec.executor,
          model: rec.model,
          timestamp: rec.timestamp,
          inputTokens: rec.inputTokens,
          outputTokens: rec.outputTokens,
          cacheReadTokens: rec.cacheReadTokens,
          cacheWriteTokens: rec.cacheWriteTokens,
          reasoningTokens: rec.reasoningTokens,
          reportedCostUsd: rec.reportedCostUsd,
          projectId: ramMeta?.projectId ?? matchedWs?.projectId ?? (cwdLeaf ? `native-dir:${cwdLeaf}` : null),
          projectLabel: ramMeta?.projectLabel ?? matchedWs?.projectName ?? cwdLeaf ?? null,
          workspaceId: effectiveWorkspaceId,
          workspaceLabel: ramMeta?.workspaceLabel ?? matchedWs?.name ?? cwdLeaf ?? null,
          agentId: ramMeta?.agentId ?? null,
          nativeId: rec.nativeId,
        });
      }
    }

    const sortBreakdown = (a: UsageBreakdownRow, b: UsageBreakdownRow) =>
      b.estimatedCostUsd - a.estimatedCostUsd ||
      b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
      a.key.localeCompare(b.key);

    const toBreakdownRows = (map: Map<string, BreakdownAcc>): UsageBreakdownRow[] =>
      [...map.values()]
        .map((entry) => ({
          key: entry.key,
          label: entry.label,
          sublabel: entry.sublabel,
          executor: entry.executor,
          origin: resolveOriginKind(entry.totals),
          ...finalizeTotals(entry.totals),
        }))
        .sort(sortBreakdown);

    const byDay: UsageDailyBucket[] = [...byDayMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, acc]) => ({ day, ...finalizeTotals(acc) }));

    const topSessions: UsageSessionRow[] = [...bySessionMap.values()]
      .map((s) => ({
        key: s.key,
        title: s.title,
        executor: s.executor,
        executorLabel: s.executorLabel,
        model: s.model,
        projectId: s.projectId,
        projectLabel: s.projectLabel,
        workspaceId: s.workspaceId,
        workspaceLabel: s.workspaceLabel,
        agentId: s.agentId,
        nativeId: s.nativeId,
        origin: s.origin,
        updatedAt: s.updatedAt,
        ...finalizeTotals(s.totals),
      }))
      .sort(
        (a, b) =>
          b.estimatedCostUsd - a.estimatedCostUsd ||
          b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
          b.updatedAt - a.updatedAt,
      )
      .slice(0, TOP_SESSIONS_LIMIT);

    const sources: UsageSourceStat[] = [...sourceAccs.values()].map((s) => ({
      id: s.id,
      label: s.label,
      kind: s.kind,
      available: s.available,
      sessions: s.sessions.size,
      turns: s.turns,
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      cacheReadTokens: s.cacheReadTokens,
      estimatedCostUsd: s.estimatedCostUsd,
      deduplicatedSessions: s.dedupSessions.size,
      truncatedFiles: s.truncatedFiles,
    }));

    const finalTotals = finalizeTotals(totals);
    const activeDays = byDay.length;
    const avgDailyCostUsd = activeDays > 0 ? roundUsd(finalTotals.estimatedCostUsd / activeDays) : 0;
    const avgDailyTokens =
      activeDays > 0 ? Math.round((finalTotals.inputTokens + finalTotals.outputTokens) / activeDays) : 0;
    const cacheHitRate =
      finalTotals.inputTokens > 0 ? Math.min(1, Math.max(0, finalTotals.cacheReadTokens / finalTotals.inputTokens)) : 0;
    const currentMonthProjectedUsd =
      currentMonthCostUsd > 0 && dayOfMonth > 0 ? roundUsd((currentMonthCostUsd / dayOfMonth) * daysInMonth) : null;

    const budget = this.getBudget();
    let budgetAlert: UsageSummaryReport["budgetAlert"] = "none";
    if (budget.monthlyLimitUsd !== null) {
      if (currentMonthCostUsd >= budget.monthlyLimitUsd) {
        budgetAlert = "exceeded";
      } else if (currentMonthCostUsd >= budget.monthlyLimitUsd * (budget.warnAtPercent / 100)) {
        budgetAlert = "warning";
      }
    }

    return {
      range,
      source: sourceScope,
      generatedAt: now,
      totals: finalTotals,
      currentMonthCostUsd,
      currentMonthTokens,
      currentMonthProjectedUsd,
      activeDays,
      avgDailyCostUsd,
      avgDailyTokens,
      cacheHitRate,
      budget,
      budgetAlert,
      sources,
      quotas,
      byDay,
      byExecutor: toBreakdownRows(byExecutorMap),
      byModel: toBreakdownRows(byModelMap),
      byProject: toBreakdownRows(byProjectMap),
      byWorkspace: toBreakdownRows(byWorkspaceMap),
      topSessions,
    };
  }
}
