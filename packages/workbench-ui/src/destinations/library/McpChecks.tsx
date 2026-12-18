import type { LibraryEntry, McpHealthReport } from "@ramulus/core";
import { formatNumber } from "@ramulus/i18n/runtime";
import { useCallback, useEffect, useRef, useState } from "react";
import { useHostStore } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { entryChunks } from "./bulk.ts";
import "./mcp-checks.css";

type State = McpHealthReport["status"] | "missing" | "skipped";
type Result = { revision: number; status: State };
type Round = { key: string; items: Map<string, Result> };
export function summarizeChecks(round: Map<string, Result>, entries: readonly LibraryEntry[]) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const counts = { ok: 0, needs_auth: 0, timeout: 0, error: 0, unchecked: 0, checking: 0, missing: 0, skipped: 0 };
  const retry: string[] = [];
  const issues: string[] = [];
  for (const [id, result] of round) {
    const entry = byId.get(id);
    const status =
      !entry || entry.disabled || entry.offHere || entry.revision !== result.revision ? "skipped" : result.status;
    counts[status]++;
    const canRetry = status === "timeout" || status === "error" || status === "missing" || status === "unchecked";
    if (canRetry) retry.push(id);
    if (canRetry || status === "needs_auth") issues.push(id);
  }
  return { counts, retry, issues };
}
export function useMcpChecks(entries: LibraryEntry[], key: string, online: boolean) {
  const host = useHostStore();
  const context = useRef({ entries, key, online, host });
  context.current = { entries, key, online, host };
  const [records, setRecords] = useState(new Map<string, { revision: number; report: McpHealthReport }>());
  const [round, setRound] = useState<Round | null>(null);
  const [checking, setChecking] = useState(new Set<string>());
  const flights = useRef(new Map<string, AbortController>());
  const generation = useRef(0);
  const probeHistory = useRef(new Map<string, number>());
  const lastRead = useRef(0);
  const identity = useRef({ key, host });
  useEffect(() => {
    identity.current = { key, host };
    setChecking(new Set());
    const pending = flights.current;
    const history = probeHistory.current;
    setRound(null);
    setRecords(new Map());
    history.clear();
    return () => {
      for (const c of pending.values()) c.abort();
      pending.clear();
      generation.current++;
      lastRead.current++;
    };
  }, [key, host]);
  useEffect(() => {
    setChecking(new Set());
    if (online) return;
    for (const c of flights.current.values()) c.abort();
    flights.current.clear();
    setRound((prev) =>
      prev
        ? {
            ...prev,
            items: new Map(
              [...prev.items].map(([id, r]) => [id, r.status === "checking" ? { ...r, status: "missing" } : r]),
            ),
          }
        : null,
    );
  }, [online]);
  const valid = useCallback(
    (k: string) => context.current.key === k && context.current.host === host && context.current.online,
    [host],
  );
  const merge = useCallback((rows: McpHealthReport[], versions: Map<string, number>, read = false) => {
    const current = new Map(context.current.entries.map((e) => [e.id, e.revision]));
    setRecords((prev) => {
      const next = new Map(prev);
      for (const report of rows) {
        const id = report.entryId,
          revision = versions.get(id);
        if (revision === undefined || current.get(id) !== revision) continue;
        const old = next.get(id);
        if (
          read &&
          (flights.current.has(id) ||
            (old?.revision === revision && (old.report.checkedAt ?? 0) > (report.checkedAt ?? 0)))
        )
          continue;
        next.set(id, { revision, report });
      }
      return next;
    });
  }, []);
  const check = useCallback(
    async (ids?: string[], manual = true) => {
      const fn = host.client.libraryMcpCheck;
      if (!fn || !valid(key)) return;
      const all = context.current.entries.filter((e) => e.resource.kind === "mcp");
      const byId = new Map(all.map((e) => [e.id, e]));
      const requested = new Set(ids ?? byId.keys());
      if (!requested.size) return;
      const controller = new AbortController();
      const items = new Map<string, Result>();
      const versions = new Map<string, number>();
      for (const id of requested) {
        const entry = byId.get(id);
        if (!entry || entry.disabled || entry.offHere) {
          items.set(id, { revision: entry?.revision ?? 0, status: "skipped" });
          continue;
        }
        if (flights.current.has(id)) continue;
        items.set(id, { revision: entry.revision, status: "checking" });
        versions.set(id, entry.revision);
        flights.current.set(id, controller);
      }
      if (!items.size) return;
      const epoch = manual ? ++generation.current : generation.current;
      if (manual) setRound({ key, items: new Map(items) });
      setChecking(new Set(flights.current.keys()));
      for (const batch of entryChunks([...versions.keys()], 12)) {
        if (controller.signal.aborted || !valid(key)) break;
        let reports: McpHealthReport[] = [];
        try {
          const available = new Map(context.current.entries.map((e) => [e.id, e]));
          const liveIds = batch.filter((id) => {
            const e = available.get(id);
            return e && !e.offHere && !e.disabled && versions.get(id) === e.revision;
          });
          const received = liveIds.length ? await fn(liveIds, controller.signal) : [];
          if (controller.signal.aborted || !valid(key)) break;
          reports = received.filter((r) => batch.includes(r.entryId));
          merge(reports, versions);
        } catch {
          /* No report is a distinct, retryable result. Retain the last confirmed report. */
        }
        if (controller.signal.aborted || !valid(key)) break;
        for (const id of batch) {
          const status = reports.find((r) => r.entryId === id)?.status;
          items.set(id, {
            revision: versions.get(id) ?? 0,
            status: !status || status === "checking" ? "missing" : status,
          });
          if (flights.current.get(id) === controller) flights.current.delete(id);
        }
        setChecking(new Set(flights.current.keys()));
        if (manual && epoch === generation.current) setRound({ key, items: new Map(items) });
      }
    },
    [host, key, merge, valid],
  );
  const refresh = useCallback(
    async (auto = false) => {
      if (!host.client.libraryMcpHealth || !valid(key)) return;
      const seq = ++lastRead.current;
      const versions = new Map(context.current.entries.map((e) => [e.id, e.revision]));
      try {
        const rows = await host.client.libraryMcpHealth();
        if (!valid(key) || seq !== lastRead.current) return;
        merge(rows, versions, true);
        if (auto) {
          const ids = rows
            .filter(
              (r) =>
                r.status === "unchecked" &&
                versions.has(r.entryId) &&
                probeHistory.current.get(r.entryId) !== versions.get(r.entryId),
            )
            .map((r) => r.entryId);
          for (const id of ids) probeHistory.current.set(id, versions.get(id) ?? 0);
          if (ids.length) void check(ids, false);
        }
      } catch {
        /* Preserve the cached reports on disconnect. */
      }
    },
    [host, key, merge, check, valid],
  );
  const accept = useCallback(
    (rows: McpHealthReport[]) => {
      if (valid(key)) merge(rows, new Map(context.current.entries.map((e) => [e.id, e.revision])));
    },
    [key, valid, merge],
  );
  const visible = new Map<string, McpHealthReport>();
  const current = identity.current.key === key && identity.current.host === host;
  for (const e of entries) {
    const cached = records.get(e.id);
    const item = round?.key === key ? round.items.get(e.id) : undefined;
    if (
      current &&
      cached?.revision === e.revision &&
      !(online && item?.revision === e.revision && item.status === "missing")
    )
      visible.set(e.id, cached.report);
  }
  return {
    reports: visible,
    checking,
    refresh,
    check,
    accept,
    round: round?.key === key ? round.items : null,
    dismiss: () => setRound(null),
  };
}

export function CheckSummary({
  items,
  entries,
  check,
  select,
  online,
  close,
}: {
  items: Map<string, Result>;
  entries: LibraryEntry[];
  check: (ids: string[]) => void;
  select: (ids: string[]) => void;
  online: boolean;
  close: () => void;
}) {
  const t = useT(),
    locale = useLocale();
  const { counts, retry, issues } = summarizeChecks(items, entries);
  const cells: Array<[string, number]> = [
    [t("library.mcp.status.ok"), counts.ok],
    [t("library.mcp.status.needs_auth"), counts.needs_auth],
    [t("library.mcp.status.timeout"), counts.timeout],
    [t("library.mcp.status.error"), counts.error],
    [t("library.health.missing"), counts.missing + counts.unchecked],
  ];
  return (
    <section className="lib-health" aria-label={t("library.mcp.check")}>
      <div className="lib-health-status" role="status">
        <strong>
          {counts.checking
            ? t("library.bulk.progress", { done: items.size - counts.checking, total: items.size })
            : t("library.health.results")}
        </strong>
        {cells.map(([title, count]) =>
          count ? (
            <span key={title}>
              {title} {formatNumber(count, locale)}
            </span>
          ) : null,
        )}
        {counts.skipped ? <span>{t("library.bulk.skip", { count: counts.skipped })}</span> : null}
        {!online ? <span>{t("library.health.stale")}</span> : null}
      </div>
      <div className="lib-health-actions">
        {issues.length ? (
          <button className="btn sm" type="button" disabled={!!counts.checking} onClick={() => select(issues)}>
            {t("library.health.only")}
          </button>
        ) : null}
        {retry.length ? (
          <button className="btn sm" type="button" disabled={!!counts.checking || !online} onClick={() => check(retry)}>
            <Icon name="reload" cls="xs" />
            {t("library.health.retry")}
          </button>
        ) : null}
        <button
          className="ibtn sm"
          type="button"
          disabled={!!counts.checking}
          aria-label={t("common.close")}
          onClick={close}
        >
          <Icon name="x" cls="xs" />
        </button>
      </div>
    </section>
  );
}
