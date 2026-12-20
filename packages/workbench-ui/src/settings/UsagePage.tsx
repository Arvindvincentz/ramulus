// Settings › Usage & Budget: unified Ramulus + local native CLI token usage, estimated spend,
// prompt-cache efficiency, live subscription/rate-limit quotas, interactive daily chart,
// multi-dimension breakdowns, top sessions, CSV export & monthly budget forecast.
import { HostRequestError } from "@ramulus/client";
import type {
  UsageBreakdownRow,
  UsageDailyBucket,
  UsageRange,
  UsageSessionRow,
  UsageSourceScope,
  UsageSummaryReport,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { ExecLogo, Icon } from "../icons.tsx";
import { saveClientFile } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { usePanelVisible } from "../ui/KeepAlivePanels.tsx";
import { RangeSlider } from "../ui/RangeSlider.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { AccountQuotaList, relativeTimeLabel } from "./accounts/AccountQuotaList.tsx";
import { accountQuotaResource } from "./accounts/account-quotas.ts";
import { HostPicker, PageHead, Row, SetSection } from "./controls.tsx";
import type { SettingPageId } from "./registry.ts";

const RANGES: readonly UsageRange[] = ["7d", "30d", "90d", "all"];
const SOURCES: readonly UsageSourceScope[] = ["ramulus", "all"];
const BUDGET_PRESETS = [20, 50, 100, 200] as const;

type BreakdownTab = "executor" | "model" | "project" | "workspace" | "sessions";
type ChartMetric = "cost" | "tokens" | "turns";
function isForbidden(err: unknown): boolean {
  return err instanceof HostRequestError && err.status === 403;
}

function computeBudgetAlert(
  currentMonthCostUsd: number,
  budget: UsageSummaryReport["budget"],
): UsageSummaryReport["budgetAlert"] {
  if (budget.monthlyLimitUsd == null) return "none";
  if (currentMonthCostUsd >= budget.monthlyLimitUsd) return "exceeded";
  if (currentMonthCostUsd >= budget.monthlyLimitUsd * (budget.warnAtPercent / 100)) return "warning";
  return "none";
}

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.005) return "<$0.01";
  if (amount >= 100) return `$${amount.toFixed(1)}`;
  return `$${amount.toFixed(2)}`;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`;
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}K`;
  return String(Math.round(tokens));
}

function localDayKeyFromMs(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function zeroDayBucket(day: string): UsageDailyBucket {
  return {
    day,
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
  };
}

/** Builds a continuous local-date series for 7d/30d/90d so sparse activity never collapses into a lone bar. */
function buildContinuousTimeline(
  range: UsageRange,
  byDay: readonly UsageDailyBucket[],
  anchorMs: number,
): UsageDailyBucket[] {
  if (byDay.length === 0) return [];
  const map = new Map(byDay.map((b) => [b.day, b]));

  if (range === "7d" || range === "30d" || range === "90d") {
    const days = range === "7d" ? 7 : range === "30d" ? 30 : 90;
    const out: UsageDailyBucket[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const key = localDayKeyFromMs(anchorMs - i * 86_400_000);
      out.push(map.get(key) ?? zeroDayBucket(key));
    }
    // Preserve any bucket outside local anchor window (e.g. UTC fixtures/tests with fixed clocks)
    if (out.every((b) => b.turns === 0)) {
      return [...byDay];
    }
    return out;
  }

  // "all": fill continuous gap when span is <= 90 days; otherwise show active days chronologically
  const firstBucket = byDay[0];
  const lastBucket = byDay[byDay.length - 1];
  if (!firstBucket || !lastBucket) return [];
  const first = firstBucket.day;
  const last = lastBucket.day;
  const startMs = Date.parse(`${first}T12:00:00Z`);
  const endMs = Date.parse(`${last}T12:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return [...byDay];
  const spanDays = Math.round((endMs - startMs) / 86_400_000) + 1;
  if (spanDays <= 1 || spanDays > 90) return [...byDay];
  const out: UsageDailyBucket[] = [];
  for (let i = 0; i < spanDays; i++) {
    const key = new Date(startMs + i * 86_400_000).toISOString().slice(0, 10);
    out.push(map.get(key) ?? zeroDayBucket(key));
  }
  return out;
}

function escapeCsvCell(value: string | number | null | undefined): string {
  const s = value == null ? "" : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function buildUsageCsv(report: UsageSummaryReport): string {
  const lines: string[] = [];
  lines.push(
    "section,key,label,origin,turns,sessions,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,estimated_cost_usd,reported_cost_usd,cache_savings_usd",
  );
  const pushRow = (section: string, row: UsageBreakdownRow) => {
    lines.push(
      [
        section,
        row.key,
        row.label,
        row.origin,
        row.turns,
        row.sessions,
        row.inputTokens,
        row.outputTokens,
        row.cacheReadTokens,
        row.cacheWriteTokens,
        row.estimatedCostUsd,
        row.reportedCostUsd,
        row.estimatedCacheSavingsUsd,
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  };
  for (const r of report.byExecutor) pushRow("executor", r);
  for (const r of report.byModel) pushRow("model", r);
  for (const r of report.byProject) pushRow("project", r);
  for (const r of report.byWorkspace) pushRow("workspace", r);
  for (const d of report.byDay) {
    lines.push(
      [
        "day",
        d.day,
        d.day,
        report.source,
        d.turns,
        d.sessions,
        d.inputTokens,
        d.outputTokens,
        d.cacheReadTokens,
        d.cacheWriteTokens,
        d.estimatedCostUsd,
        d.reportedCostUsd,
        d.estimatedCacheSavingsUsd,
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }
  return lines.join("\n");
}

export function UsagePage({
  hostKey,
  setHostKey,
  onNavigate,
}: {
  hostKey: string;
  setHostKey: (key: string) => void;
  onNavigate?: (page: SettingPageId) => void;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const hostSources = useHostTree((s) => s.hostSources);
  const activeHost = hostSources?.find((s) => s.key === hostKey) ?? hostSources?.[0];
  const effectiveHostKey = activeHost?.key ?? "local";
  const isLocalHost = activeHost ? activeHost.local : true;
  const targetClient = api.host.directory?.clientForHost?.(effectiveHostKey) ?? api.host.client;
  const available = typeof targetClient.getUsageSummary === "function";

  const [range, setRange] = useState<UsageRange>("30d");
  const [source, setSource] = useState<UsageSourceScope>("ramulus");
  const [tab, setTab] = useState<BreakdownTab>("executor");
  const [chartMetric, setChartMetric] = useState<ChartMetric | null>(null);
  const [hoveredDay, setHoveredDay] = useState<string | null>(null);
  const [selectedDay, setSelectedDay] = useState<string | null>(null);

  const usageCacheKey = (nextRange: UsageRange, nextSource: UsageSourceScope) =>
    `usageSummary:${effectiveHostKey}:${nextRange}:${nextSource}`;
  const cachedUsage = api.host.resources?.peek<UsageSummaryReport>(usageCacheKey(range, source))?.data ?? null;

  const [report, setReport] = useState<UsageSummaryReport | null>(() => cachedUsage);
  const [loading, setLoading] = useState(() => cachedUsage === null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [readOnly, setReadOnly] = useState(false);

  const [limitDraft, setLimitDraft] = useState(() =>
    cachedUsage?.budget.monthlyLimitUsd != null ? String(cachedUsage.budget.monthlyLimitUsd) : "",
  );
  const [warnDraft, setWarnDraft] = useState(() => cachedUsage?.budget.warnAtPercent ?? 80);
  const [savingBudgetAction, setSavingBudgetAction] = useState<"save" | "clear" | null>(null);
  const savingBudget = savingBudgetAction !== null;
  const [budgetSaved, setBudgetSaved] = useState(false);

  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const limitInputRef = useRef<HTMLInputElement | null>(null);
  const reportRef = useRef(report);
  reportRef.current = report;
  const activeHostRef = useRef(activeHost);
  activeHostRef.current = activeHost;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  const loadUsage = useCallback(
    async (
      nextRange: UsageRange,
      nextSource: UsageSourceScope,
      opts?: { silent?: boolean; forceRefresh?: boolean },
    ) => {
      if (!targetClient.getUsageSummary) {
        setLoading(false);
        return;
      }
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      if (opts?.silent) setRefreshing(true);
      else {
        setLoading(true);
        setError(null);
        setReadOnly(false);
      }
      try {
        const tzOffsetMinutes = -new Date().getTimezoneOffset();
        const query = {
          range: nextRange,
          source: nextSource,
          ...(tzOffsetMinutes !== 0 ? { tzOffsetMinutes } : {}),
          ...(opts?.forceRefresh ? { refresh: true } : {}),
        };
        const next = await targetClient.getUsageSummary(query, ctrl.signal);
        if (!mountedRef.current || ctrl.signal.aborted) return;
        const resource = accountQuotaResource(activeHostRef.current);
        api.host.resources?.prime(resource.key, next.quotas, resource);
        api.host.resources?.prime(`usageSummary:${effectiveHostKey}:${nextRange}:${nextSource}`, next, {
          staleTimeMs: 30_000,
        });
        setReport(next);
        setLimitDraft(next.budget.monthlyLimitUsd != null ? String(next.budget.monthlyLimitUsd) : "");
        setWarnDraft(next.budget.warnAtPercent);
        setSelectedDay(null);
        setHoveredDay(null);
        setError(null);
      } catch (err) {
        if (!mountedRef.current || ctrl.signal.aborted) return;
        if (isForbidden(err)) setReadOnly(true);
        else if (!opts?.silent || !reportRef.current) setError(err);
      } finally {
        if (mountedRef.current && abortRef.current === ctrl) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [api.host.resources, effectiveHostKey, targetClient],
  );

  useEffect(() => {
    const cached =
      api.host.resources?.peek<UsageSummaryReport>(`usageSummary:${effectiveHostKey}:${range}:${source}`)?.data ?? null;
    if (cached) {
      setReport(cached);
      setLimitDraft(cached.budget.monthlyLimitUsd != null ? String(cached.budget.monthlyLimitUsd) : "");
      setWarnDraft(cached.budget.warnAtPercent);
      setLoading(false);
    }
    void loadUsage(range, source, { silent: Boolean(cached ?? reportRef.current) });
  }, [api.host.resources, effectiveHostKey, loadUsage, range, source]);

  const effectiveMetric: ChartMetric = useMemo(() => {
    if (chartMetric) return chartMetric;
    if (!report) return "cost";
    return report.totals.estimatedCostUsd > 0 ? "cost" : "tokens";
  }, [chartMetric, report]);

  const timeline = useMemo(() => {
    if (!report) return [];
    return buildContinuousTimeline(report.range, report.byDay, report.generatedAt || Date.now());
  }, [report]);

  const chartScale = useMemo(() => {
    let maxVal = 0;
    let peakDay: UsageDailyBucket | null = null;
    for (const b of timeline) {
      const val =
        effectiveMetric === "cost"
          ? b.estimatedCostUsd
          : effectiveMetric === "tokens"
            ? b.inputTokens + b.outputTokens
            : b.turns;
      if (val > maxVal) {
        maxVal = val;
        peakDay = b;
      }
    }
    return { max: maxVal > 0 ? maxVal : 1, hasData: maxVal > 0, peakDay };
  }, [effectiveMetric, timeline]);

  const inspectedBucket = useMemo(() => {
    const key = hoveredDay ?? selectedDay;
    if (!key) return null;
    return timeline.find((b) => b.day === key) ?? null;
  }, [hoveredDay, selectedDay, timeline]);

  const activeRows = useMemo<UsageBreakdownRow[]>(() => {
    if (!report) return [];
    if (tab === "executor") return report.byExecutor;
    if (tab === "model") return report.byModel;
    if (tab === "project") return report.byProject;
    if (tab === "workspace") return report.byWorkspace;
    return [];
  }, [report, tab]);

  const breakdownScale = useMemo(() => {
    const totalCost = activeRows.reduce((s, r) => s + r.estimatedCostUsd, 0);
    const totalTokens = activeRows.reduce((s, r) => s + r.inputTokens + r.outputTokens, 0);
    if (totalCost > 0) {
      const max = Math.max(...activeRows.map((r) => r.estimatedCostUsd), 0.0001);
      return { mode: "cost" as const, max, total: totalCost };
    }
    const max = Math.max(...activeRows.map((r) => r.inputTokens + r.outputTokens), 1);
    return { mode: "tokens" as const, max, total: Math.max(1, totalTokens) };
  }, [activeRows]);

  const handleSaveBudget = async (overrideLimit?: number | null) => {
    if (!targetClient.updateUsageBudget || savingBudget) return;
    const action: "save" | "clear" = overrideLimit === null ? "clear" : "save";
    let monthlyLimitUsd: number | null;
    if (overrideLimit !== undefined) {
      monthlyLimitUsd = overrideLimit;
    } else {
      const trimmed = limitDraft.trim();
      if (!trimmed) {
        monthlyLimitUsd = null;
      } else {
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          api.overlays.toast(t("usage.budgetInvalid"), { kind: "err" });
          return;
        }
        monthlyLimitUsd = Number(parsed.toFixed(2));
      }
    }
    const normalizedWarn = Math.round(Math.min(100, Math.max(10, warnDraft)));
    const clearedLimit = monthlyLimitUsd === null && (report?.budget.monthlyLimitUsd ?? null) != null;
    setSavingBudgetAction(action);
    try {
      const saved = await targetClient.updateUsageBudget({
        monthlyLimitUsd,
        warnAtPercent: normalizedWarn,
      });
      if (!mountedRef.current) return;
      const nextBudget = saved ?? { monthlyLimitUsd, warnAtPercent: normalizedWarn };
      setReport((prev) =>
        prev
          ? {
              ...prev,
              budget: nextBudget,
              budgetAlert: computeBudgetAlert(prev.currentMonthCostUsd, nextBudget),
            }
          : prev,
      );
      setLimitDraft(nextBudget.monthlyLimitUsd != null ? String(nextBudget.monthlyLimitUsd) : "");
      setWarnDraft(nextBudget.warnAtPercent);
      triggerHaptic(api.platform, api.ui, "selection");
      setBudgetSaved(true);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setBudgetSaved(false);
      }, 1600);
      api.overlays.toast(clearedLimit ? t("usage.budgetCleared") : t("usage.budgetSaved"), { kind: "ok" });
    } catch (err) {
      if (!mountedRef.current) return;
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      if (mountedRef.current) setSavingBudgetAction(null);
    }
  };

  const handleClearBudget = () => {
    if (savingBudget) return;
    if (budgetLimit != null) {
      void handleSaveBudget(null);
      return;
    }
    if (limitDraft.trim().length > 0) {
      triggerHaptic(api.platform, api.ui, "selection");
      setLimitDraft("");
    }
  };

  const handleExportCsv = () => {
    if (!report) return;
    const csv = buildUsageCsv(report);
    void saveClientFile(
      {
        filename: `ramulus-usage-${report.range}.csv`,
        text: csv,
        mimeType: "text/csv;charset=utf-8",
      },
      api.platform,
    );
    api.overlays.toast(t("usage.exportDone"), { kind: "ok" });
  };

  const handleOpenSession = (session: UsageSessionRow) => {
    api.ui.getState().set(() => ({ settings: null, settingsTarget: null }));
    if (session.origin === "ramulus" && session.agentId) {
      const scopedId = isLocalHost ? session.agentId : `${effectiveHostKey}~${session.agentId}`;
      api.openTab(`agent:${scopedId}`, { dest: "workbench" });
      return;
    }
    api.go("history");
  };

  const formatRowLabel = (row: UsageBreakdownRow): string => {
    if (row.key === "unassigned" && row.label === "Unassigned") return t("usage.unassigned");
    if (row.key === "unknown" && row.label === "unknown") return t("usage.unknownModel");
    return row.label;
  };

  const formatMetricTick = (val: number): string => {
    if (effectiveMetric === "cost") return formatUsd(val);
    if (effectiveMetric === "tokens") return formatCompactTokens(val);
    return String(Math.round(val));
  };

  const budgetLimit = report?.budget.monthlyLimitUsd ?? null;
  const budgetPct =
    budgetLimit != null && budgetLimit > 0 && report ? Math.round((report.currentMonthCostUsd / budgetLimit) * 100) : 0;
  const budgetGaugeWidth = Math.min(100, Math.max(0, budgetPct));
  const budgetRemaining = budgetLimit != null && report ? budgetLimit - report.currentMonthCostUsd : null;

  const budgetDirty = useMemo(() => {
    if (!report) return false;
    const savedLimit = report.budget.monthlyLimitUsd != null ? String(report.budget.monthlyLimitUsd) : "";
    return limitDraft.trim() !== savedLimit || warnDraft !== report.budget.warnAtPercent;
  }, [limitDraft, report, warnDraft]);
  const canClearBudget = budgetLimit != null || limitDraft.trim().length > 0;

  const nowTs = report?.generatedAt || Date.now();
  const totalTokens = report ? report.totals.inputTokens + report.totals.outputTokens : 0;
  const freshInputTokens = report
    ? Math.max(0, report.totals.inputTokens - report.totals.cacheReadTokens - report.totals.cacheWriteTokens)
    : 0;
  const freshPct = totalTokens > 0 ? Math.round((freshInputTokens / totalTokens) * 100) : 0;
  const cachePctOfTotal =
    totalTokens > 0 && report ? Math.round((report.totals.cacheReadTokens / totalTokens) * 100) : 0;
  const outPct = totalTokens > 0 && report ? Math.max(0, 100 - freshPct - cachePctOfTotal) : 0;

  // Determine sparse X-axis tick step so dates never crowd on narrow viewports
  const labelStride = timeline.length <= 8 ? 1 : timeline.length <= 18 ? 3 : timeline.length <= 35 ? 5 : 12;

  const liveQuotas = report
    ? report.quotas.filter(
        (q) =>
          q.windows.length > 0 ||
          Boolean(q.balanceDisplay) ||
          q.resetCreditsAvailable != null ||
          q.status === "error" ||
          q.status === "expired" ||
          q.status === "rate_limited",
      )
    : [];

  return (
    <div className="usage-page">
      <PageHead
        title={t("usage.title")}
        lead={t("usage.lead")}
        actions={<HostPicker sources={hostSources} value={effectiveHostKey} onChange={setHostKey} />}
      />

      {!available ? (
        <div className="set-note usage-state-notice">{t("usage.unavailable")}</div>
      ) : readOnly ? (
        <div className="set-note usage-state-notice">{t("usage.readOnly")}</div>
      ) : loading && !report ? (
        <DelayedUsageSkeleton label={t("usage.loading")} />
      ) : error && !report ? (
        <div className="set-note err voice-error-row usage-state-notice">
          <span>{t("usage.loadFailed", { message: formatUserError(error, t) })}</span>
          <button
            type="button"
            className="btn sm"
            onClick={() => void loadUsage(range, source, { forceRefresh: true })}
          >
            {t("common.retry")}
          </button>
        </div>
      ) : report ? (
        <>
          {/* 1. Monthly Soft Budget Alert Banner (calendar-month scope) */}
          {report.budgetAlert === "exceeded" && budgetLimit != null ? (
            <div className="notice err usage-alert-banner" role="alert">
              <Icon name="shield" cls="sm" />
              <span>
                {t("usage.alertExceeded", {
                  spent: formatUsd(report.currentMonthCostUsd),
                  limit: formatUsd(budgetLimit),
                })}
              </span>
            </div>
          ) : report.budgetAlert === "warning" && budgetLimit != null ? (
            <div className="notice att usage-alert-banner" role="status">
              <Icon name="info" cls="sm" />
              <span>
                {t("usage.alertWarning", {
                  spent: formatUsd(report.currentMonthCostUsd),
                  limit: formatUsd(budgetLimit),
                  pct: budgetPct,
                })}
              </span>
            </div>
          ) : null}

          {/* 2. Live Subscription Quotas (real-time scope — clearly separated above time-range toolbar) */}
          {liveQuotas.length > 0 ? (
            <SetSection
              setting="usage.quotasSection"
              title={t("usage.quotasSection")}
              tip={t("usage.quotasTip")}
              actions={
                onNavigate ? (
                  <button type="button" className="btn xs ghost" onClick={() => onNavigate("providers")}>
                    <span>{t("usage.quotasManage")}</span>
                    <Icon name="arrowR" cls="xs" />
                  </button>
                ) : undefined
              }
            >
              <AccountQuotaList quotas={liveQuotas} now={nowTs} />
            </SetSection>
          ) : null}

          {/* 3. Range Filter, Source Scope & Action Toolbar (governs KPIs, Daily Activity, and Breakdown below) */}
          <div className="usage-toolbar">
            <div className="usage-toolbar-filters">
              <fieldset className="seg" aria-label={t("usage.title")}>
                {RANGES.map((r) => (
                  <button
                    key={r}
                    type="button"
                    aria-pressed={range === r}
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      setRange(r);
                    }}
                  >
                    {t(`usage.range.${r}`)}
                  </button>
                ))}
              </fieldset>
              <fieldset className="seg" aria-label={t("usage.source.label")}>
                {SOURCES.map((s) => (
                  <button
                    key={s}
                    type="button"
                    aria-pressed={source === s}
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      setSource(s);
                    }}
                  >
                    {t(s === "ramulus" ? "usage.source.ramulus" : "usage.source.all")}
                  </button>
                ))}
              </fieldset>
            </div>
            <div className="usage-toolbar-actions">
              <button
                type="button"
                className="btn sm ghost"
                disabled={report.totals.turns === 0}
                onClick={handleExportCsv}
              >
                <Icon name="download" cls="xs" />
                <span>{t("usage.exportCsv")}</span>
              </button>
              <button
                type="button"
                className="btn sm ghost"
                disabled={refreshing}
                aria-busy={refreshing || undefined}
                onClick={() => void loadUsage(range, source, { silent: true, forceRefresh: true })}
              >
                {refreshing ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                <span>{t("usage.refresh")}</span>
              </button>
            </div>
          </div>

          {/* 4. Hero KPI Strip */}
          <div className="usage-kpi-grid">
            <article className="usage-kpi-card" data-kpi="cost">
              <div className="usage-kpi-head">
                <span className="usage-kpi-label">{t("usage.kpiCost")}</span>
                <span className={`usage-pill is-cost-${report.totals.costSource}`}>
                  {t(`usage.costSource.${report.totals.costSource}`)}
                </span>
              </div>
              <strong className="usage-kpi-val num">{formatUsd(report.totals.estimatedCostUsd)}</strong>
              <small className="usage-kpi-sub dim">
                <span>{t("usage.kpiCostSub", { month: formatUsd(report.currentMonthCostUsd) })}</span>
                {report.avgDailyCostUsd > 0 ? (
                  <>
                    <i aria-hidden="true">·</i>
                    <span>{t("usage.kpiCostAvg", { avg: formatUsd(report.avgDailyCostUsd) })}</span>
                  </>
                ) : null}
              </small>
            </article>

            <article className="usage-kpi-card" data-kpi="tokens">
              <div className="usage-kpi-head">
                <span className="usage-kpi-label">{t("usage.kpiTokens")}</span>
                {report.totals.reasoningTokens > 0 ? (
                  <span className="usage-pill num">
                    {t("usage.kpiReasoning", { tokens: formatCompactTokens(report.totals.reasoningTokens) })}
                  </span>
                ) : null}
              </div>
              <strong className="usage-kpi-val num">{formatCompactTokens(totalTokens)}</strong>
              {totalTokens > 0 ? (
                <div className="usage-mix-bar" aria-hidden="true">
                  {freshPct > 0 ? <span className="is-fresh" style={{ width: `${freshPct}%` }} /> : null}
                  {cachePctOfTotal > 0 ? <span className="is-cache" style={{ width: `${cachePctOfTotal}%` }} /> : null}
                  {outPct > 0 ? <span className="is-output" style={{ width: `${outPct}%` }} /> : null}
                </div>
              ) : null}
              <small className="usage-kpi-sub dim">
                {t("usage.kpiTokensSub", {
                  input: formatCompactTokens(report.totals.inputTokens),
                  output: formatCompactTokens(report.totals.outputTokens),
                })}
              </small>
            </article>

            <article className="usage-kpi-card" data-kpi="cache">
              <div className="usage-kpi-head">
                <span className="usage-kpi-label">{t("usage.kpiCache")}</span>
                {report.cacheHitRate > 0 ? (
                  <span className="usage-pill is-ok num">
                    {t("usage.kpiCacheHit", { pct: Math.round(report.cacheHitRate * 100) })}
                  </span>
                ) : null}
              </div>
              <strong className="usage-kpi-val num">{formatUsd(report.totals.estimatedCacheSavingsUsd)}</strong>
              <small className="usage-kpi-sub dim">
                {t("usage.kpiCacheSub", { tokens: formatCompactTokens(report.totals.cacheReadTokens) })}
              </small>
            </article>

            <article className="usage-kpi-card" data-kpi="turns">
              <div className="usage-kpi-head">
                <span className="usage-kpi-label">{t("usage.kpiTurns")}</span>
              </div>
              <strong className="usage-kpi-val num">{report.totals.turns.toLocaleString(locale)}</strong>
              <small className="usage-kpi-sub dim">
                {t("usage.kpiTurnsSub", {
                  sessions: report.totals.sessions,
                  days: report.activeDays,
                })}
              </small>
            </article>
          </div>

          {/* 5. Interactive Daily Activity Chart */}
          <SetSection
            setting="usage.dailySection"
            title={t("usage.dailySection")}
            tip={t("usage.dailyTip")}
            actions={
              <fieldset className="seg" aria-label={t("usage.dailySection")}>
                {(["cost", "tokens", "turns"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={effectiveMetric === m}
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      setChartMetric(m);
                    }}
                  >
                    {t(`usage.metric.${m}`)}
                  </button>
                ))}
              </fieldset>
            }
          >
            {timeline.length === 0 ? (
              <div className="usage-empty-box">
                <Icon name="calendar" cls="sm" />
                <span>{t("usage.dailyEmpty")}</span>
              </div>
            ) : (
              <div className="usage-chart-panel">
                <div className="usage-chart-meta">
                  <div className="usage-chart-inspector num">
                    {inspectedBucket
                      ? inspectedBucket.turns > 0
                        ? t("usage.dayInspector", {
                            day: inspectedBucket.day,
                            cost: formatUsd(inspectedBucket.estimatedCostUsd),
                            tokens: formatCompactTokens(inspectedBucket.inputTokens + inspectedBucket.outputTokens),
                            fresh: formatCompactTokens(
                              Math.max(
                                0,
                                inspectedBucket.inputTokens -
                                  inspectedBucket.cacheReadTokens -
                                  inspectedBucket.cacheWriteTokens,
                              ),
                            ),
                            cache: formatCompactTokens(inspectedBucket.cacheReadTokens),
                            output: formatCompactTokens(inspectedBucket.outputTokens),
                            turns: inspectedBucket.turns,
                          })
                        : t("usage.dayInspectorEmpty", { day: inspectedBucket.day })
                      : t("usage.daySummaryDefault", {
                          days: report.activeDays,
                          cost: formatUsd(report.avgDailyCostUsd),
                          tokens: formatCompactTokens(report.avgDailyTokens),
                          peak: chartScale.peakDay ? chartScale.peakDay.day.slice(5) : "—",
                        })}
                  </div>
                  {effectiveMetric === "tokens" ? (
                    <div className="usage-chart-legend" aria-hidden="true">
                      <span>
                        <i className="is-fresh" />
                        {t("usage.legend.fresh")}
                      </span>
                      <span>
                        <i className="is-cache" />
                        {t("usage.legend.cache")}
                      </span>
                      <span>
                        <i className="is-output" />
                        {t("usage.legend.output")}
                      </span>
                    </div>
                  ) : null}
                </div>

                <div className="usage-chart-frame">
                  <div className="usage-chart-yaxis num" aria-hidden="true">
                    <span>{formatMetricTick(chartScale.max)}</span>
                    <span>{formatMetricTick(chartScale.max / 2)}</span>
                    <span>0</span>
                  </div>
                  <div className="usage-chart-scroll">
                    <div className="usage-chart-gridlines" aria-hidden="true">
                      <span />
                      <span />
                      <span />
                    </div>
                    <ul
                      className="usage-chart"
                      data-dense={timeline.length > 35 ? "true" : undefined}
                      aria-label={t("usage.dailySection")}
                      onMouseLeave={() => setHoveredDay(null)}
                    >
                      {timeline.map((bucket, idx) => {
                        const bucketTotalTokens = bucket.inputTokens + bucket.outputTokens;
                        const val =
                          effectiveMetric === "cost"
                            ? bucket.estimatedCostUsd
                            : effectiveMetric === "tokens"
                              ? bucketTotalTokens
                              : bucket.turns;
                        const heightPct = val > 0 ? Math.max(5, Math.round((val / chartScale.max) * 100)) : 0;
                        const shortDay = bucket.day.slice(5);
                        const showLabel = idx === 0 || idx === timeline.length - 1 || idx % labelStride === 0;
                        const isActive = (hoveredDay ?? selectedDay) === bucket.day;

                        const bucketFresh = Math.max(
                          0,
                          bucket.inputTokens - bucket.cacheReadTokens - bucket.cacheWriteTokens,
                        );
                        const segFresh =
                          bucketTotalTokens > 0 ? Math.round((bucketFresh / bucketTotalTokens) * 100) : 0;
                        const segCache =
                          bucketTotalTokens > 0 ? Math.round((bucket.cacheReadTokens / bucketTotalTokens) * 100) : 0;
                        const segOut = Math.max(0, 100 - segFresh - segCache);

                        return (
                          <li key={bucket.day} className={`usage-bar-col${isActive ? " is-active" : ""}`}>
                            <button
                              type="button"
                              className="usage-bar-btn"
                              aria-label={`${bucket.day}: ${formatUsd(bucket.estimatedCostUsd)} · ${formatCompactTokens(bucketTotalTokens)} · ${bucket.turns}`}
                              aria-pressed={selectedDay === bucket.day}
                              onMouseEnter={() => setHoveredDay(bucket.day)}
                              onFocus={() => setHoveredDay(bucket.day)}
                              onBlur={() => setHoveredDay((cur) => (cur === bucket.day ? null : cur))}
                              onClick={() => setSelectedDay((cur) => (cur === bucket.day ? null : bucket.day))}
                            >
                              <span className="usage-bar-track">
                                {heightPct > 0 ? (
                                  effectiveMetric === "tokens" ? (
                                    <span className="usage-bar-fill is-stacked" style={{ height: `${heightPct}%` }}>
                                      {segOut > 0 ? <i className="is-output" style={{ height: `${segOut}%` }} /> : null}
                                      {segFresh > 0 ? (
                                        <i className="is-fresh" style={{ height: `${segFresh}%` }} />
                                      ) : null}
                                      {segCache > 0 ? (
                                        <i className="is-cache" style={{ height: `${segCache}%` }} />
                                      ) : null}
                                    </span>
                                  ) : (
                                    <span className="usage-bar-fill" style={{ height: `${heightPct}%` }} />
                                  )
                                ) : (
                                  <span className="usage-bar-zero" />
                                )}
                              </span>
                              <span className={`usage-bar-lbl num${showLabel ? "" : " is-hidden"}`}>{shortDay}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                </div>
              </div>
            )}
          </SetSection>

          {/* 7. Multi-Dimension Breakdown & Top Sessions */}
          <SetSection
            setting="usage.breakdownSection"
            title={t("usage.breakdownSection")}
            actions={
              <UsageBreakdownSeg
                tab={tab}
                onChange={(nextTab) => {
                  triggerHaptic(api.platform, api.ui, "selection");
                  setTab(nextTab);
                }}
              />
            }
          >
            {tab === "sessions" ? (
              report.topSessions.length === 0 ? (
                <div className="usage-empty-box">
                  <Icon name="history" cls="sm" />
                  <span>{t("usage.breakdownEmpty")}</span>
                </div>
              ) : (
                <ul className="usage-list" aria-label={t("usage.tab.sessions")}>
                  {report.topSessions.map((sess) => {
                    const sessTokens = sess.inputTokens + sess.outputTokens;
                    const sessCachePct =
                      sess.inputTokens > 0 ? Math.round((sess.cacheReadTokens / sess.inputTokens) * 100) : 0;
                    return (
                      <li key={sess.key} className="usage-item is-session">
                        <button type="button" className="usage-session-btn" onClick={() => handleOpenSession(sess)}>
                          <span className="usage-icon-tile" aria-hidden="true">
                            <ExecLogo executor={sess.executor} />
                          </span>
                          <div className="usage-item-main">
                            <div className="usage-item-title-row">
                              <span className="usage-item-title ell">{sess.title}</span>
                              <span className={`usage-pill is-origin-${sess.origin}`}>
                                {t(`usage.origin.${sess.origin}`)}
                              </span>
                            </div>
                            <div className="usage-item-sub dim">
                              <span>{sess.executorLabel}</span>
                              {sess.model ? (
                                <>
                                  <i aria-hidden="true">·</i>
                                  <span className="mono ell">{sess.model}</span>
                                </>
                              ) : null}
                              {sess.projectLabel ? (
                                <>
                                  <i aria-hidden="true">·</i>
                                  <span className="ell">{sess.projectLabel}</span>
                                </>
                              ) : null}
                              <i aria-hidden="true">·</i>
                              <span className="num">{relativeTimeLabel(sess.updatedAt, nowTs)}</span>
                            </div>
                          </div>
                          <div className="usage-item-metrics num">
                            <strong>{formatUsd(sess.estimatedCostUsd)}</strong>
                            <small className="dim">
                              {formatCompactTokens(sessTokens)}
                              {sessCachePct > 0 ? ` · ${t("usage.rowCachePct", { pct: sessCachePct })}` : ""}
                            </small>
                          </div>
                          <span className="usage-session-go" aria-hidden="true">
                            <Icon name="chev" cls="xs" />
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )
            ) : activeRows.length === 0 ? (
              <div className="usage-empty-box">
                <Icon name="sliders" cls="sm" />
                <span>{t("usage.breakdownEmpty")}</span>
              </div>
            ) : (
              <ul className="usage-list" aria-label={t("usage.breakdownSection")}>
                {activeRows.map((row) => {
                  const rowTokens = row.inputTokens + row.outputTokens;
                  const metricVal = breakdownScale.mode === "cost" ? row.estimatedCostUsd : rowTokens;
                  const barPct = metricVal > 0 ? Math.max(3, Math.round((metricVal / breakdownScale.max) * 100)) : 0;
                  const sharePct = breakdownScale.total > 0 ? Math.round((metricVal / breakdownScale.total) * 100) : 0;
                  const rowCacheHit =
                    row.inputTokens > 0 ? Math.round((row.cacheReadTokens / row.inputTokens) * 100) : 0;
                  const displayLabel = formatRowLabel(row);

                  return (
                    <li key={row.key} className="usage-item">
                      <span className="usage-icon-tile" aria-hidden="true">
                        {tab === "executor" ? (
                          <ExecLogo executor={row.key} />
                        ) : tab === "model" && row.executor ? (
                          <ExecLogo executor={row.executor} />
                        ) : tab === "project" ? (
                          <Icon name="folder" cls="sm" />
                        ) : (
                          <Icon name="work" cls="sm" />
                        )}
                      </span>

                      <div className="usage-item-main">
                        <div className="usage-item-title-row">
                          <span className={`usage-item-title ell${tab === "model" ? " mono" : ""}`}>
                            {displayLabel}
                          </span>
                          {row.sublabel && tab !== "executor" ? (
                            <span className="usage-pill ell">{row.sublabel}</span>
                          ) : null}
                          {tab === "executor" ? (
                            <span className={`usage-pill is-origin-${row.origin}`}>
                              {t(`usage.origin.${row.origin}`)}
                            </span>
                          ) : null}
                        </div>

                        <div className="usage-item-sub dim num">
                          <span>
                            {t("usage.rowMetaTokens", {
                              input: formatCompactTokens(row.inputTokens),
                              output: formatCompactTokens(row.outputTokens),
                            })}
                          </span>
                          {rowCacheHit > 0 ? (
                            <>
                              <i aria-hidden="true">·</i>
                              <span className="usage-cache-tag">{t("usage.rowCachePct", { pct: rowCacheHit })}</span>
                            </>
                          ) : null}
                          <i aria-hidden="true">·</i>
                          <span>{t("usage.rowTurns", { n: row.turns })}</span>
                        </div>

                        <div className="usage-share-row">
                          <div className="usage-share-track" aria-hidden="true">
                            <span style={{ width: `${barPct}%` }} />
                          </div>
                          <span className="usage-share-pct num dim">{sharePct}%</span>
                        </div>
                      </div>

                      <div className="usage-item-metrics num">
                        <strong title={t(`usage.costSource.${row.costSource}`)}>
                          {formatUsd(row.estimatedCostUsd)}
                        </strong>
                        <small className="dim">{formatCompactTokens(rowTokens)}</small>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </SetSection>

          {/* 8. Monthly Budget & Forecast */}
          <SetSection
            setting="usage.budgetSection"
            title={t("usage.budgetSection")}
            tip={t("usage.budgetTip")}
            actions={
              budgetSaved ? (
                <span className="set-save" role="status" aria-live="polite">
                  {t("set.saved")}
                </span>
              ) : undefined
            }
          >
            {budgetLimit != null ? (
              <div className="usage-budget-overview">
                <div className="usage-budget-summary-row">
                  <div>
                    <span className="usage-budget-k dim">{t("usage.budgetSpent")}</span>
                    <div className="usage-budget-nums num">
                      <strong>{formatUsd(report.currentMonthCostUsd)}</strong>
                      <span className="dim">/ {formatUsd(budgetLimit)}</span>
                      <span
                        className={`set-status ${
                          report.budgetAlert === "exceeded" ? "err" : report.budgetAlert === "warning" ? "att" : "ok"
                        }`}
                      >
                        {budgetPct}%
                      </span>
                    </div>
                  </div>
                  <div className="usage-budget-right dim num">
                    {budgetRemaining != null ? (
                      <span>
                        {budgetRemaining >= 0
                          ? t("usage.budgetRemaining", { amount: formatUsd(budgetRemaining) })
                          : t("usage.budgetOver", { amount: formatUsd(Math.abs(budgetRemaining)) })}
                      </span>
                    ) : null}
                    {report.currentMonthProjectedUsd != null ? (
                      <span>{t("usage.budgetProjected", { amount: formatUsd(report.currentMonthProjectedUsd) })}</span>
                    ) : null}
                  </div>
                </div>
                <div className="usage-budget-track" aria-hidden="true">
                  <span
                    className={`usage-budget-fill${
                      report.budgetAlert === "exceeded" ? " is-err" : report.budgetAlert === "warning" ? " is-att" : ""
                    }`}
                    style={{ width: `${budgetGaugeWidth}%` }}
                  />
                  <i
                    className="usage-budget-marker"
                    style={{ left: `${report.budget.warnAtPercent}%` }}
                    title={t("usage.budgetWarnMark", { pct: report.budget.warnAtPercent })}
                  />
                </div>
              </div>
            ) : report.currentMonthProjectedUsd != null ? (
              <div className="usage-budget-forecast-line dim num">
                <Icon name="sparkles" cls="xs" />
                <span>
                  {t("usage.kpiCostSub", { month: formatUsd(report.currentMonthCostUsd) })} ·{" "}
                  {t("usage.budgetProjected", { amount: formatUsd(report.currentMonthProjectedUsd) })}
                </span>
              </div>
            ) : null}

            <Row setting="usage.monthlyLimit" title={t("usage.monthlyLimit")} sub={t("usage.monthlyLimitSub")}>
              <div className="usage-budget-ctl">
                <fieldset className="usage-budget-presets" aria-label={t("usage.budgetPresets")}>
                  {BUDGET_PRESETS.map((preset) => {
                    const active = limitDraft.trim() === String(preset);
                    return (
                      <button
                        key={preset}
                        type="button"
                        className={`usage-preset-pill num${active ? " is-active" : ""}`}
                        aria-pressed={active}
                        disabled={savingBudget}
                        onClick={() => {
                          triggerHaptic(api.platform, api.ui, "selection");
                          setLimitDraft(active ? "" : String(preset));
                        }}
                      >
                        ${preset}
                      </button>
                    );
                  })}
                </fieldset>
                <div className="input-wrap usage-budget-field">
                  <input
                    ref={limitInputRef}
                    type="number"
                    min={1}
                    step="any"
                    className="num"
                    value={limitDraft}
                    placeholder={t("usage.monthlyLimitPlaceholder")}
                    aria-label={t("usage.monthlyLimit")}
                    disabled={savingBudget}
                    onChange={(e) => setLimitDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return;
                      if (e.key === "Escape" && limitDraft) {
                        e.preventDefault();
                        e.stopPropagation();
                        setLimitDraft("");
                      } else if (e.key === "Enter" && budgetDirty && !savingBudget) {
                        e.preventDefault();
                        void handleSaveBudget();
                      }
                    }}
                  />
                  {limitDraft ? (
                    <button
                      type="button"
                      className="ibtn sm usage-budget-clear-input"
                      aria-label={t("set.clearInput")}
                      disabled={savingBudget}
                      onClick={() => {
                        triggerHaptic(api.platform, api.ui, "selection");
                        setLimitDraft("");
                        limitInputRef.current?.focus();
                      }}
                    >
                      <Icon name="x" cls="xs" />
                    </button>
                  ) : null}
                </div>
              </div>
            </Row>

            <Row setting="usage.warnAt" title={t("usage.warnAt")} sub={t("usage.warnAtSub")}>
              <RangeSlider
                label={t("usage.warnAt")}
                value={warnDraft}
                min={10}
                max={100}
                step={5}
                defaultValue={80}
                unit="%"
                onChange={(v) => setWarnDraft(Math.round(v))}
              />
            </Row>

            <div className="usage-budget-actions">
              <button
                type="button"
                className="btn"
                disabled={savingBudget || !canClearBudget}
                aria-busy={savingBudgetAction === "clear" || undefined}
                onClick={handleClearBudget}
              >
                {savingBudgetAction === "clear" ? <span className="spin" /> : <Icon name="x" cls="xs" />}
                <span>{t("usage.clearLimit")}</span>
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={savingBudget || !budgetDirty}
                aria-busy={savingBudgetAction === "save" || undefined}
                onClick={() => void handleSaveBudget()}
              >
                {savingBudgetAction === "save" ? <span className="spin" /> : <Icon name="check" cls="xs" />}
                <span>{t("usage.saveBudget")}</span>
              </button>
            </div>
          </SetSection>
        </>
      ) : null}
    </div>
  );
}

function DelayedUsageSkeleton({ label }: { label: string }) {
  const show = useDelayedPending(true, 150);
  if (!show) return null;
  return (
    <div className="usage-skeleton" aria-busy="true">
      <div className="usage-kpi-grid">
        <div className="usage-kpi-card is-skel" />
        <div className="usage-kpi-card is-skel" />
        <div className="usage-kpi-card is-skel" />
        <div className="usage-kpi-card is-skel" />
      </div>
      <p className="voice-loading dim">{label}</p>
    </div>
  );
}

function UsageBreakdownSeg({ tab, onChange }: { tab: BreakdownTab; onChange: (next: BreakdownTab) => void }) {
  const t = useT();
  const panelVisible = usePanelVisible();
  const thumb = useSlidingThumb<HTMLFieldSetElement>(tab, { active: panelVisible, measureDeps: 5 });
  return (
    <fieldset ref={thumb.trackRef} className="seg usage-breakdown-seg" aria-label={t("usage.breakdownSection")}>
      <span ref={thumb.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
      {(["executor", "model", "project", "workspace", "sessions"] as const).map((nextTab) => (
        <button
          key={nextTab}
          ref={thumb.setItemRef(nextTab)}
          type="button"
          aria-pressed={tab === nextTab}
          onClick={() => onChange(nextTab)}
        >
          {t(`usage.tab.${nextTab}`)}
        </button>
      ))}
    </fieldset>
  );
}
