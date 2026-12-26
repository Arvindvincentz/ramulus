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
import { formatNumber, formatTime } from "@ramulus/i18n/runtime";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { ExecLogo, Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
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
  return err instanceof HostRequestError && (err.status === 401 || err.status === 403);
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

// Cache creation still consumes input. Only cache hits are broken out in the legend.
function tokenMix({ inputTokens, cacheReadTokens, outputTokens }: UsageSummaryReport["totals"]) {
  const total = inputTokens + outputTokens;
  const hits = Math.min(inputTokens, cacheReadTokens);
  const pct = (value: number) => (total ? (value * 100) / total : 0);
  return { fresh: pct(inputTokens - hits), cache: pct(hits), output: pct(outputTokens) };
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
    const anchor = new Date(anchorMs);
    for (let i = days - 1; i >= 0; i--) {
      const day = new Date(anchor);
      const key = localDayKeyFromMs(day.setDate(anchor.getDate() - i));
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

  const visible = usePanelVisible();
  const canRead = !activeHost?.capabilities || activeHost.capabilities.includes("read");
  const scope = activeHost?.reference ?? effectiveHostKey;
  const tzOffsetMinutes = -new Date().getTimezoneOffset();
  const prefix = `usageSummary:${scope}:`;
  const key = `${prefix}${range}:${source}:${tzOffsetMinutes}:${localDayKeyFromMs(Date.now())}`;
  const summaryPolicy = { staleTimeMs: 30_000, gcTimeMs: 30 * 60_000, tags: [scope] };
  const clearOtherReports = () =>
    api.host.resources.invalidateWhere((other) => other !== key && other.startsWith(prefix), { hard: true });
  const quotaResource = accountQuotaResource(activeHost);
  const separateQuotas = source === "ramulus" && !!targetClient.getUsageQuotas;
  const manualKey = useRef<string | null>(null);
  const summary = useHostResource(
    api.host,
    available && canRead ? key : null,
    async (signal) => {
      if (!targetClient.getUsageSummary) return null;
      const refresh = manualKey.current === key;
      manualKey.current = null;
      const split = separateQuotas && !refresh;
      try {
        const next = await targetClient.getUsageSummary(
          {
            range,
            source,
            tzOffsetMinutes,
            ...(split ? { includeQuotas: false } : {}),
            ...(refresh ? { refresh: true } : {}),
          },
          signal,
        );
        signal.throwIfAborted();
        // Older Hosts return the combined report even when asked for totals only.
        if (!split || next.quotas.length) api.host.resources.prime(quotaResource.key, next.quotas, quotaResource);
        // Keep the account cache authoritative if access changes after a combined read.
        return separateQuotas && next.quotas.length ? { ...next, quotas: [] } : next;
      } catch (err) {
        signal.throwIfAborted();
        if (!isForbidden(err)) throw err;
        clearOtherReports();
        api.host.resources.invalidate(quotaResource.key, { hard: true, exact: true });
        return "forbidden" as const;
      }
    },
    { ...summaryPolicy, enabled: visible },
  );
  const readOnly = !canRead || summary.data === "forbidden";
  const quotas = useHostResource(
    api.host,
    available && !readOnly && separateQuotas ? quotaResource.key : null,
    async (signal) => {
      try {
        return (await targetClient.getUsageQuotas?.(signal)) ?? null;
      } catch (err) {
        if (isForbidden(err)) return null;
        throw err;
      }
    },
    { ...quotaResource, enabled: visible },
  );
  const report = summary.data === "forbidden" ? null : summary.data;
  const { loading, refreshing, error } = summary;
  const refreshUsage = () => {
    manualKey.current = key;
    void summary.refresh();
  };

  const [draftLimit, setLimitDraft] = useState<string | null>(null);
  const [draftWarn, setWarnDraft] = useState<number | null>(null);
  const limitDraft =
    draftLimit ?? (report?.budget.monthlyLimitUsd != null ? String(report.budget.monthlyLimitUsd) : "");
  const warnDraft = draftWarn ?? report?.budget.warnAtPercent ?? 80;
  const [savingBudgetAction, setSavingBudgetAction] = useState<"save" | "clear" | null>(null);
  const savingBudget = savingBudgetAction !== null;
  const mountedRef = useRef(true);
  const limitInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
      // A budget is shared by every range and source for this Host.
      const latest = api.host.resources.peek<typeof summary.data>(key)?.data;
      clearOtherReports();
      if (latest && latest !== "forbidden") {
        api.host.resources.prime(
          key,
          {
            ...latest,
            budget: nextBudget,
            budgetAlert: computeBudgetAlert(latest.currentMonthCostUsd, nextBudget),
          },
          summaryPolicy,
        );
      }
      setLimitDraft(null);
      setWarnDraft(null);
      triggerHaptic(api.platform, api.ui, "selection");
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

  const nowTs = Date.now();
  const totalTokens = report ? report.totals.inputTokens + report.totals.outputTokens : 0;
  const mix = report && tokenMix(report.totals);
  const deduplicated = report?.sources.reduce((n, s) => n + s.deduplicatedSessions, 0) ?? 0;
  const truncated = report?.sources.reduce((n, s) => n + s.truncatedFiles, 0) ?? 0;

  // Space a few ticks evenly between both endpoints. The inspector shows the selected day.
  const intervals = timeline.length <= 7 ? Math.max(1, timeline.length - 1) : 5;
  const tickIndices = new Set(
    Array.from({ length: intervals + 1 }, (_, i) => Math.round((i * (timeline.length - 1)) / intervals)),
  );

  const liveQuotas = ((separateQuotas ? quotas.data : report?.quotas) ?? []).filter(
    (q) =>
      q.windows.length > 0 ||
      Boolean(q.balanceDisplay) ||
      q.resetCreditsAvailable != null ||
      q.status === "error" ||
      q.status === "expired" ||
      q.status === "rate_limited",
  );

  return (
    <div className="usage-page">
      <PageHead
        title={t("usage.title")}
        lead={t("usage.lead")}
        actions={<HostPicker sources={hostSources} value={effectiveHostKey} onChange={setHostKey} />}
      />

      {available && !readOnly ? (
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
                    setSelectedDay(null);
                    setHoveredDay(null);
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
                    setSelectedDay(null);
                    setHoveredDay(null);
                    setSource(s);
                  }}
                >
                  {t(s === "ramulus" ? "usage.source.ramulus" : "usage.source.all")}
                </button>
              ))}
            </fieldset>
          </div>
          <div className="usage-toolbar-actions">
            {report ? (
              <small className="dim num">
                {t("usage.updatedAt", { time: formatTime(report.generatedAt, locale, { timeStyle: "short" }) })}
              </small>
            ) : null}
            <button type="button" className="btn sm ghost" disabled={!report?.totals.turns} onClick={handleExportCsv}>
              <Icon name="download" cls="xs" />
              <span>{t("usage.exportCsv")}</span>
            </button>
            <button
              type="button"
              className="btn sm ghost"
              disabled={loading || refreshing}
              aria-busy={refreshing || undefined}
              onClick={refreshUsage}
            >
              {refreshing ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
              <span>{t("usage.refresh")}</span>
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <div role="status" className="set-note err voice-error-row usage-state-notice">
          <span>{t("usage.loadFailed", { message: error })}</span>
          <button type="button" className="btn sm" onClick={refreshUsage}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      {!available ? (
        <div className="set-note usage-state-notice">{t("usage.unavailable")}</div>
      ) : readOnly ? (
        <div className="set-note usage-state-notice">{t("usage.readOnly")}</div>
      ) : loading && !report ? (
        <DelayedUsageSkeleton label={t("usage.loading")} />
      ) : report ? (
        <>
          {/* Monthly Soft Budget Alert Banner (calendar-month scope) */}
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

          {/* Hero KPI Strip */}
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
              <strong className="usage-kpi-val num">
                {totalTokens < 1_000_000 ? formatNumber(totalTokens, locale) : formatCompactTokens(totalTokens)}
              </strong>
              {mix && totalTokens > 0 ? (
                <div className="usage-mix-bar" aria-hidden="true">
                  {mix.fresh > 0 ? <span className="is-fresh" style={{ width: `${mix.fresh}%` }} /> : null}
                  {mix.cache > 0 ? <span className="is-cache" style={{ width: `${mix.cache}%` }} /> : null}
                  {mix.output > 0 ? <span className="is-output" style={{ width: `${mix.output}%` }} /> : null}
                </div>
              ) : null}
              <small className="usage-kpi-sub dim">
                {t("usage.kpiTokensSub", {
                  input: formatNumber(report.totals.inputTokens, locale),
                  output: formatNumber(report.totals.outputTokens, locale),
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
                {t("usage.kpiCacheSub", { tokens: formatNumber(report.totals.cacheReadTokens, locale) })}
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

          {deduplicated || truncated ? (
            <div className="set-note usage-state-notice">
              {deduplicated ? t("usage.sourcesDedupNote", { n: deduplicated }) : null}
              {deduplicated && truncated ? " · " : null}
              {truncated ? t("usage.sourcesTruncatedNote", { n: truncated }) : null}
            </div>
          ) : null}

          {/* Interactive Daily Activity Chart */}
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
                            tokens: formatNumber(inspectedBucket.inputTokens + inspectedBucket.outputTokens, locale),
                            fresh: formatNumber(
                              Math.max(0, inspectedBucket.inputTokens - inspectedBucket.cacheReadTokens),
                              locale,
                            ),
                            cache: formatNumber(inspectedBucket.cacheReadTokens, locale),
                            output: formatNumber(inspectedBucket.outputTokens, locale),
                            turns: inspectedBucket.turns,
                          })
                        : t("usage.dayInspectorEmpty", { day: inspectedBucket.day })
                      : t("usage.daySummaryDefault", {
                          days: report.activeDays,
                          cost: formatUsd(report.avgDailyCostUsd),
                          tokens: formatNumber(report.avgDailyTokens, locale),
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
                        const showLabel = tickIndices.has(idx);
                        const isActive = (hoveredDay ?? selectedDay) === bucket.day;

                        const { fresh: segFresh, cache: segCache, output: segOut } = tokenMix(bucket);

                        return (
                          <li key={bucket.day} className={`usage-bar-col${isActive ? " is-active" : ""}`}>
                            <button
                              type="button"
                              className="usage-bar-btn"
                              aria-label={`${bucket.day}: ${formatUsd(bucket.estimatedCostUsd)} · ${formatNumber(bucketTotalTokens, locale)} · ${bucket.turns}`}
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

          {/* Multi-Dimension Breakdown & Top Sessions */}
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
                              {formatNumber(sessTokens, locale)}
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
                              input: formatNumber(row.inputTokens, locale),
                              output: formatNumber(row.outputTokens, locale),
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
                        <small className="dim">{formatNumber(rowTokens, locale)}</small>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </SetSection>

          {/* Quota probes can finish later without moving the chart or filters. */}
          {quotas.error && !liveQuotas.length ? (
            <div role="status" className="set-note usage-state-notice">
              {t("usage.quotasSection")} · {quotas.error}
              <button type="button" className="btn sm ghost" onClick={() => void quotas.refresh()}>
                {t("common.retry")}
              </button>
            </div>
          ) : null}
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

          {/* Monthly Budget & Forecast */}
          <SetSection setting="usage.budgetSection" title={t("usage.budgetSection")} tip={t("usage.budgetTip")}>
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
