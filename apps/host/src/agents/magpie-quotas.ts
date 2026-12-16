// Bounded read-only quota reader for local/configured Magpie gateways (`GET /v1/magpie/quotas`).
// Never mutates Magpie state and never leaks gateway bearer keys outside Host memory.
import type { UsageExecutorQuota, UsageQuotaWindow } from "@ramulus/core";
import { usageExecutorDisplayName } from "@ramulus/core";

export interface MagpieQuotaEndpoint {
  /** Base gateway URL (e.g. `http://127.0.0.1:3425` or `http://127.0.0.1:3425/v1`). */
  baseUrl: string;
  /** Optional gateway bearer key from Host SecretVault. */
  bearerToken?: string | null;
  /** Human-readable gateway label (default: "Magpie"). */
  label?: string;
}

export interface FetchMagpieQuotasOptions {
  endpoints?: readonly MagpieQuotaEndpoint[];
  env?: NodeJS.ProcessEnv;
  refresh?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  now?: () => number;
}

const DEFAULT_MAGPIE_ORIGIN = "http://127.0.0.1:3425";
const DEFAULT_PASSIVE_TIMEOUT_MS = 6_000;
const DEFAULT_REFRESH_TIMEOUT_MS = 9_000;

const EMAIL_RE = /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/;
const EXPIRED_ERROR_RE = /sign in|expired|lapsed|unauthenticated|logged out|no longer signed in/i;

function obj(val: unknown): Record<string, unknown> {
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>) : {};
}

function str(val: unknown): string {
  return typeof val === "string" ? val.trim() : "";
}

function num(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function normalizeQuotasUrl(rawBase: string, refresh: boolean): string | null {
  const trimmed = rawBase.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const cleanPath = parsed.pathname
    .replace(/\/+$/, "")
    .replace(/\/v1\/magpie\/quotas$/i, "")
    .replace(/\/v1$/i, "");
  parsed.pathname = `${cleanPath}/v1/magpie/quotas`;
  parsed.search = refresh ? "?refresh=1" : "";
  parsed.hash = "";
  return parsed.toString();
}

export function normalizeMagpieProviderExecutor(rawProvider: string): string {
  const key = rawProvider.trim().toLowerCase();
  switch (key) {
    case "claude":
    case "claude-code":
      return "claude";
    case "codex":
    case "openai-codex":
      return "codex";
    case "grok":
    case "grok-build":
    case "xai":
    case "cursor":
    case "cursor-agent":
      return "grok";
    case "devin":
      return "devin";
    case "agy":
    case "agy-cli":
    case "antigravity":
      return "agy";
    case "gemini":
    case "gemini-cli":
      return "gemini";
    case "copilot":
    case "github-copilot":
    case "github-copilot-cli":
      return "copilot";
    case "qoder":
    case "qodercli":
      return "qoder";
    case "qwen":
    case "qwen-code":
      return "qwen-code";
    case "kilocode":
    case "kilo":
      return "kilo";
    case "droid":
    case "factory":
    case "factory-droid":
      return "factory-droid";
    case "mcode":
    case "minimax-code":
      return "minimax-code";
    case "deepseek-harness":
    case "dsh":
      return "deepseek-harness";
    case "kiro":
    case "kiro-cli":
      return "kiro";
    case "kimi":
    case "kimi-code":
    case "moonshot":
      return "kimi";
    case "codebuddy":
    case "codebuddy-code":
      return "codebuddy";
    case "hermes":
    case "nous":
    case "hermes-agent":
      return "hermes";
    case "omp":
    case "oh-my-pi":
      return "omp";
    case "goose":
      return "goose";
    case "cline":
      return "cline";
    case "pi":
      return "pi";
    case "opencode":
      return "opencode";
    default:
      return key || "unknown";
  }
}

export function normalizePlanLabel(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  switch (lower) {
    case "pro":
      return "Pro";
    case "prolite":
    case "pro-lite":
    case "pro_lite":
      return "Prolite";
    case "plus":
      return "Plus";
    case "free":
      return "Free";
    case "max":
      return "Max";
    case "team":
      return "Team";
    case "enterprise":
      return "Enterprise";
    case "ultra":
      return "Ultra";
    default:
      return trimmed;
  }
}

function normalizeWindowLabel(rawName: string): string {
  const trimmed = rawName.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "5 hours" || lower === "5h" || lower === "5-hour" || lower === "5-hour window") {
    return "5-hour window";
  }
  if (lower === "7 days" || lower === "7d" || lower === "weekly" || lower === "7-day window") {
    return "7-day window";
  }
  if (lower === "1 day" || lower === "24 hours" || lower === "24h" || lower === "daily") {
    return "24-hour window";
  }
  if (lower === "30 days" || lower === "30d" || lower === "monthly") {
    return "30-day window";
  }
  return trimmed || "Quota window";
}

function parseIsoMs(raw: string): number | null {
  if (!raw) return null;
  const ts = Date.parse(raw);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  return Math.trunc(ts);
}

function parseUserIdentity(
  rawUser: string,
  rawAlias: string,
): {
  email: string | null;
  orgOrWorkspace: string | null;
  accountLabel: string | null;
} {
  const user = rawUser.trim();
  const alias = rawAlias.trim();
  const email = user.match(EMAIL_RE)?.[0] ?? null;
  let orgOrWorkspace: string | null = null;
  const sepIdx = user.indexOf(" · ");
  if (sepIdx >= 0) {
    const right = user.slice(sepIdx + 3).trim();
    if (right && right !== email) orgOrWorkspace = right;
  }
  const baseLabel = user || null;
  const accountLabel = alias
    ? baseLabel && baseLabel.toLowerCase() !== alias.toLowerCase()
      ? `${alias} · ${baseLabel}`
      : alias
    : baseLabel;
  return { email, orgOrWorkspace, accountLabel };
}

function formatBalance(rawBalance: unknown, rawCurrency: string): string | null {
  if (typeof rawBalance === "number" && Number.isFinite(rawBalance)) {
    const cur = rawCurrency.trim().toUpperCase();
    if (!cur || cur === "USD" || cur === "$") return `$${rawBalance.toFixed(2)}`;
    if (cur === "CNY" || cur === "RMB" || cur === "¥") return `¥${rawBalance.toFixed(2)}`;
    return `${rawBalance.toFixed(2)} ${cur}`;
  }
  if (typeof rawBalance === "string" && rawBalance.trim()) {
    return rawBalance.trim();
  }
  return null;
}

/** Parses the JSON response body of `GET /v1/magpie/quotas` into normalized `UsageExecutorQuota[]`. */
export function parseMagpieQuotasPayload(
  payload: unknown,
  options: { gatewayLabel?: string; now?: number } = {},
): UsageExecutorQuota[] {
  const now = options.now ?? Date.now();
  const gatewayLabel = options.gatewayLabel ?? "Magpie";
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(obj(payload).data)
      ? (obj(payload).data as unknown[])
      : [];
  const out: UsageExecutorQuota[] = [];
  const seenIds = new Map<string, number>();

  for (let i = 0; i < list.length; i++) {
    const item = obj(list[i]);
    const rawProvider = str(item.provider) || str(item.agent);
    if (!rawProvider) continue;
    const executor = normalizeMagpieProviderExecutor(rawProvider);
    const kind = str(item.kind).toLowerCase();
    const isSubscription = kind === "subscription" || !kind;
    const executorLabel =
      executor === rawProvider.toLowerCase() && str(item.name) ? str(item.name) : usageExecutorDisplayName(executor);
    const plan = normalizePlanLabel(str(item.plan));
    const { email, orgOrWorkspace, accountLabel } = parseUserIdentity(str(item.user), str(item.alias));

    const windows: UsageQuotaWindow[] = [];
    const rawWindows = Array.isArray(item.windows) ? item.windows : [];
    for (let wIdx = 0; wIdx < rawWindows.length; wIdx++) {
      const w = obj(rawWindows[wIdx]);
      const rawName = str(w.name) || str(w.id) || `window-${wIdx}`;
      const resetsAt = parseIsoMs(str(w.resetsAt));
      if (w.text === true) {
        const display = str(w.display);
        if (!display || /^unknown$/i.test(display)) continue;
        windows.push({
          id: `magpie-w-${wIdx}-${rawName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          label: normalizeWindowLabel(rawName),
          group: null,
          usedPercent: 0,
          resetsAt,
          displayValue: display,
          textOnly: true,
        });
        continue;
      }
      const usedRaw = num(w.used);
      const remRaw = num(w.remaining);
      const usedPercent =
        usedRaw !== null
          ? Math.round(Math.max(0, Math.min(100, usedRaw)) * 10) / 10
          : remRaw !== null
            ? Math.round(Math.max(0, Math.min(100, 100 - remRaw)) * 10) / 10
            : null;
      if (usedPercent === null) continue;
      windows.push({
        id: `magpie-w-${wIdx}-${rawName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        label: normalizeWindowLabel(rawName),
        group: null,
        usedPercent,
        resetsAt,
        displayValue: str(w.display) || null,
        textOnly: false,
      });
    }

    const numericWindows = windows.filter((w) => !w.textOnly);
    const allResetInPast =
      numericWindows.length > 0 && numericWindows.every((w) => w.resetsAt !== null && w.resetsAt <= now);
    const anyActiveWindowFull = numericWindows.some(
      (w) => w.usedPercent >= 100 && (w.resetsAt === null || w.resetsAt > now),
    );

    const errText = str(item.lapsed) || str(item.error);
    const statusDetail = errText ? (errText.length > 180 ? `${errText.slice(0, 177)}...` : errText) : null;

    let status: UsageExecutorQuota["status"];
    let ordinaryUsageAllowed: boolean | null = null;
    if (statusDetail) {
      status = EXPIRED_ERROR_RE.test(statusDetail) ? "expired" : "error";
      ordinaryUsageAllowed = false;
    } else if (anyActiveWindowFull) {
      status = "rate_limited";
      ordinaryUsageAllowed = false;
    } else if (item.on === false) {
      status = "available";
      ordinaryUsageAllowed = numericWindows.length > 0 ? !allResetInPast : null;
    } else if (allResetInPast) {
      status = "unknown";
      ordinaryUsageAllowed = null;
    } else {
      status = item.active === false ? "available" : "active";
      ordinaryUsageAllowed = numericWindows.length > 0 ? true : null;
    }

    const resetsObj = obj(item.resets);
    const resetCount = num(resetsObj.count);
    const resetCreditsAvailable = resetCount !== null && resetCount >= 0 ? Math.trunc(resetCount) : null;
    const balanceDisplay = formatBalance(item.balance, str(item.currency));
    const updatedAt = parseIsoMs(str(item.readAt)) ?? parseIsoMs(str(item.asOf)) ?? now;

    const identityPart = (email || accountLabel || String(i)).toLowerCase();
    const planPart = (plan ?? "").toLowerCase();
    const baseId = `gateway:magpie:${executor}:${identityPart}${planPart ? `:${planPart}` : ""}`;
    const dupCount = seenIds.get(baseId) ?? 0;
    seenIds.set(baseId, dupCount + 1);
    const id = dupCount === 0 ? baseId : `${baseId}#${dupCount + 1}`;

    out.push({
      id,
      executor,
      executorLabel,
      accountLabel,
      email,
      orgOrWorkspace,
      provider: rawProvider,
      authKind: isSubscription ? "subscription_oauth" : "api_key",
      plan,
      profileId: null,
      profileName: null,
      gatewayLabel,
      isActive: item.active !== false && item.on !== false,
      status,
      statusDetail,
      ordinaryUsageAllowed,
      spendControlReached: null,
      resetCreditsAvailable,
      balanceDisplay,
      windows,
      source: "gateway_live",
      stale: allResetInPast,
      updatedAt,
    });
  }

  return out;
}

/**
 * Fetches live subscription & balance quotas from local/configured Magpie gateways.
 * Returns `[]` cleanly when Magpie is absent, unreachable, or disabled in test environments.
 */
export async function fetchMagpieQuotas(options: FetchMagpieQuotasOptions = {}): Promise<UsageExecutorQuota[]> {
  const env = options.env ?? process.env;
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  const refresh = options.refresh === true;
  const timeoutMs = options.timeoutMs ?? (refresh ? DEFAULT_REFRESH_TIMEOUT_MS : DEFAULT_PASSIVE_TIMEOUT_MS);

  const targets: MagpieQuotaEndpoint[] = [];
  const seenUrls = new Set<string>();
  const addTarget = (ep: MagpieQuotaEndpoint) => {
    const url = normalizeQuotasUrl(ep.baseUrl, refresh);
    if (!url || seenUrls.has(url)) return;
    seenUrls.add(url);
    targets.push({ ...ep, baseUrl: url });
  };

  for (const ep of options.endpoints ?? []) addTarget(ep);

  const allowLocalDefault =
    env.RAMULUS_DISABLE_LOCAL_DISCOVERY !== "1" &&
    !(env.VITEST === "true" && env.RAMULUS_ENABLE_LOCAL_DISCOVERY !== "1");

  if (allowLocalDefault) {
    const envAddr = env.MAGPIE_ADDR?.trim();
    if (envAddr) {
      const candidate = /^https?:\/\//i.test(envAddr) ? envAddr : `http://${envAddr}`;
      try {
        const parsed = new URL(candidate);
        if (isLoopbackHost(parsed.hostname)) {
          addTarget({ baseUrl: candidate, label: "Magpie" });
        }
      } catch {
        // ignore malformed MAGPIE_ADDR
      }
    }
    addTarget({ baseUrl: DEFAULT_MAGPIE_ORIGIN, label: "Magpie" });
  }

  if (targets.length === 0) return [];

  const all: UsageExecutorQuota[] = [];
  await Promise.all(
    targets.map(async (target) => {
      if (options.signal?.aborted) return;
      const timeoutSig = AbortSignal.timeout(timeoutMs);
      const signal = options.signal ? AbortSignal.any([options.signal, timeoutSig]) : timeoutSig;
      try {
        const headers: Record<string, string> = { Accept: "application/json" };
        if (target.bearerToken?.trim()) {
          headers.Authorization = `Bearer ${target.bearerToken.trim()}`;
        }
        const res = await fetchFn(target.baseUrl, { headers, signal });
        if (!res.ok) {
          await res.body?.cancel();
          return;
        }
        const json = (await res.json()) as unknown;
        all.push(...parseMagpieQuotasPayload(json, { gatewayLabel: target.label ?? "Magpie", now: now() }));
      } catch {
        // Magpie not running or timed out — fail quiet and leave native probes unaffected.
      }
    }),
  );

  return all;
}
