// L3 AI-Computer Closed-Loop Telemetry panel embedded inside ComputerSettingsSection's Advanced <Disclosure>.
// Computes P50 / P95 / Avg step latency, stage breakdown bars, and recent steps list.
import type { ComputerLoopTelemetryEntry } from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";

export interface LoopTelemetrySummary {
  count: number;
  failures: number;
  p50Ms: number;
  p95Ms: number;
  avgMs: number;
  stages: {
    capture: number | null;
    blackout: number | null;
    encode: number | null;
    llm_ttft: number | null;
    safety_wait: number | null;
    ipc: number | null;
    inject: number | null;
    settle: number | null;
    total: number;
  };
}

function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1));
  return sorted[idx] ?? 0;
}

function meanOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

export function summarizeLoopTelemetry(entries: readonly ComputerLoopTelemetryEntry[]): LoopTelemetrySummary {
  const totals = entries.map((e) => e.totalStepMs).sort((a, b) => a - b);
  const pickAvg = (extract: (e: ComputerLoopTelemetryEntry) => number | undefined): number | null => {
    const vals: number[] = [];
    for (const entry of entries) {
      const v = extract(entry);
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) vals.push(v);
    }
    return vals.length ? meanOf(vals) : null;
  };

  return {
    count: entries.length,
    failures: entries.filter((e) => !["ok", "sent", "confirmed"].includes(e.outcome)).length,
    p50Ms: percentile(totals, 0.5),
    p95Ms: percentile(totals, 0.95),
    avgMs: meanOf(totals),
    stages: {
      capture: pickAvg((e) => (e.captureUs !== undefined ? e.captureUs / 1000 : undefined)),
      blackout: pickAvg((e) => (e.blackoutUs !== undefined ? e.blackoutUs / 1000 : undefined)),
      encode: pickAvg((e) => (e.encodeUs !== undefined ? e.encodeUs / 1000 : undefined)),
      llm_ttft: pickAvg((e) => e.llmTtftMs),
      safety_wait: pickAvg((e) => e.safetyWaitMs),
      ipc: pickAvg((e) => e.ipcDispatchMs),
      inject: pickAvg((e) => e.osInjectMs),
      settle: pickAvg((e) => e.damageSettledMs),
      total: meanOf(totals),
    },
  };
}

function formatMs(ms: number | null): string {
  if (ms === null) return "—";
  if (!Number.isFinite(ms) || ms <= 0) return "0.0 ms";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${ms.toFixed(1)} ms`;
}

const STAGE_KEYS = [
  "capture",
  "blackout",
  "encode",
  "llm_ttft",
  "safety_wait",
  "ipc",
  "inject",
  "settle",
  "total",
] as const;

export function ComputerTelemetryDrawer({
  connected,
  sessionId,
}: {
  connected: boolean;
  sessionId?: string | undefined;
}) {
  const api = useShell();
  const t = useT();
  const [entries, setEntries] = useState<readonly ComputerLoopTelemetryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const load = useCallback(() => {
    const fetcher = api.host.client.computer.getLoopTelemetry;
    if (!connected || typeof fetcher !== "function") {
      setEntries([]);
      return;
    }
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    void fetcher({ ...(sessionId ? { sessionId } : {}), limit: 50 }, ctrl.signal)
      .then((res) => {
        if (!mountedRef.current || ctrl.signal.aborted) return;
        const list = Array.isArray(res) ? res : (res?.entries ?? []);
        setEntries(list);
      })
      .catch(() => {
        if (!mountedRef.current || ctrl.signal.aborted) return;
      })
      .finally(() => {
        if (mountedRef.current && abortRef.current === ctrl) setLoading(false);
      });
  }, [api.host.client.computer, connected, sessionId]);

  useEffect(() => {
    mountedRef.current = true;
    load();
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, [load]);

  const summary = useMemo(() => summarizeLoopTelemetry(entries), [entries]);
  const scaleMax = Math.max(100, summary.stages.total, summary.p95Ms);
  const recent = useMemo(() => entries.slice(-8).reverse(), [entries]);

  return (
    <div className="comp-telemetry-card comp-loop-telemetry" data-testid="computer-loop-telemetry">
      <div className="comp-telemetry-head">
        <span>{t("computer.loopTelemetry.title")}</span>
        <button type="button" className="btn xs" disabled={!connected || loading} onClick={load}>
          {loading ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
          <span>{t("computer.loopTelemetry.refresh")}</span>
        </button>
      </div>

      {summary.count === 0 ? (
        <p className="comp-loop-empty">{t("computer.loopTelemetry.empty")}</p>
      ) : (
        <>
          <div className="comp-telemetry-grid num">
            <div>
              <small>{t("computer.loopTelemetry.kpi.steps")}</small>
              <b>{summary.count}</b>
            </div>
            <div>
              <small>{t("computer.liveStats.failureRate")}</small>
              <b>{Math.round((summary.failures / summary.count) * 1000) / 10}%</b>
            </div>
            <div>
              <small>{t("computer.loopTelemetry.kpi.p50")}</small>
              <b>{formatMs(summary.p50Ms)}</b>
            </div>
            <div>
              <small>{t("computer.loopTelemetry.kpi.p95")}</small>
              <b>{formatMs(summary.p95Ms)}</b>
            </div>
            <div>
              <small>{t("computer.loopTelemetry.kpi.avg")}</small>
              <b>{formatMs(summary.avgMs)}</b>
            </div>
          </div>

          <div className="comp-diag-stages">
            <div className="comp-diag-stages-head">
              <span>{t("computer.loopTelemetry.stagesHead")}</span>
            </div>
            {STAGE_KEYS.map((stageKey) => {
              const ms = summary.stages[stageKey];
              const pct = Math.min(100, Math.round(((ms ?? 0) / scaleMax) * 100));
              const warn = ms !== null && (stageKey === "total" ? ms >= 1500 : ms >= 350);
              return (
                <div key={stageKey} className="comp-diag-row comp-loop-stage-row">
                  <span>{t(`computer.loopTelemetry.stage.${stageKey}`)}</span>
                  <div className="comp-diag-bar" aria-hidden="true">
                    <i style={{ width: `${pct}%` }} data-warn={warn ? "true" : undefined} />
                  </div>
                  <span className="num">{formatMs(ms)}</span>
                </div>
              );
            })}
          </div>

          <div className="comp-loop-recent">
            <div className="comp-diag-stages-head">
              <span>{t("computer.loopTelemetry.recentHead")}</span>
            </div>
            <div className="comp-loop-recent-list">
              {recent.map((item) => (
                <div
                  key={`${item.ts}-${item.sessionId}-${item.actionKind}-${item.totalStepMs}`}
                  className="comp-loop-recent-row"
                >
                  <span
                    className={`comp-status-dot is-${item.outcome === "ok" || item.outcome === "confirmed" ? "accent" : item.outcome === "preempted" ? "att" : "err"}`}
                    aria-hidden="true"
                  />
                  <span className="comp-loop-recent-action mono ell">{item.actionKind}</span>
                  <span className="tag comp-loop-mode-tag">{t(`computer.loopTelemetry.mode.${item.mode}`)}</span>
                  <span className="comp-loop-recent-ms num">{formatMs(item.totalStepMs)}</span>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
