// Companion Turn Detail Inspector: reuses Workbench's shared `<ThreadView>` message stream
// (UserBubble, Think, ToolRow/activity-stack, Plan, Prose, Live, Fail) for familiar,
// high-craft turn inspection paired with a compact summary header & opt-in Raw JSON view.
import "./companion-dest-styles.ts";
import { type CompanionArtifact, type CompanionTurn, companionFsWorkspaceId } from "@ramulus/core";
import { useCallback, useMemo, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";
import { agentKey, graphKey } from "../workbench/keys.ts";
import { openWorkspaceFile, openWorkspaceFileLink, toWorkspaceCandidates } from "../workbench/model/file-navigation.ts";
import { formatImageBytes } from "../workbench/rich/image-format.ts";
import { type ThreadActions, type ThreadMeta, ThreadView } from "../workbench/Thread.tsx";
import { useNow } from "../workbench/use-now.ts";
import {
  CompanionArtifactPreviewModal,
  classifyCompanionArtifactPreview,
  companionArtifactIcon,
} from "./CompanionArtifactPreviewModal.tsx";
import { buildCompanionFailureView } from "./companion-failure.ts";
import {
  buildCompanionTurnThreadEntries,
  matchesTraceQuery,
  matchesTraceQueryForPrompt,
  normalizeCompanionTraceEntries,
  type TraceFilterKind,
} from "./companion-trace.ts";
import { formatShortDuration, turnStatusKey } from "./display-status.ts";
import { openCompanionViewTab } from "./keys.ts";
import {
  useCompanionActions,
  useCompanionArtifacts,
  useCompanionLiveTrace,
  useCompanionStream,
  useCompanionsDirectory,
  useCompanionTurns,
  useCompanionTurnTrace,
} from "./use-companion.ts";

const EMPTY_FRESH_IDS = new Set<string>();
const EMPTY_THREAD_META: ThreadMeta = {
  unresolvedTurnId: null,
  checkingTurn: null,
  restorableTurnId: null,
  requestErrors: {},
  pendingRequests: new Set<string>(),
};

function formatTimestamp(ts: number | null | undefined, locale?: string): string {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  } catch {
    return "";
  }
}

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function RawTraceEntryCard({ entry, label, ts }: { entry: Record<string, unknown>; label: string; ts: string | null }) {
  return (
    <div className="companion-trace-entry">
      <Disclosure
        variant="section"
        summary={
          <span className="companion-trace-raw-head">
            <span className="tag mono">{label}</span>
            {ts ? <span className="num dim">{ts}</span> : null}
          </span>
        }
      >
        <pre className="companion-trace-raw-pre">{JSON.stringify(entry, null, 2)}</pre>
      </Disclosure>
    </div>
  );
}

/** Leaf elapsed duration badge so live Companion turns never re-render the entire trace tree every second. */
function CompanionTurnDurationChip({
  isLive,
  startedAt,
  queuedAt,
  endedAt,
}: {
  isLive: boolean;
  startedAt: number | null;
  queuedAt: number;
  endedAt: number | null;
}) {
  const now = useNow(isLive, 1000);
  const elapsedMs = isLive
    ? Math.max(0, now - (startedAt ?? queuedAt))
    : startedAt && endedAt
      ? Math.max(0, endedAt - startedAt)
      : null;
  if (elapsedMs === null) return null;
  return <span className="companion-turn-chip num">{formatShortDuration(elapsedMs)}</span>;
}

/** Leaf silent-heartbeat warning banner so live Companion turn silence detection ticks locally. */
function CompanionTurnSilentHeartbeatNotice({ running, lastBeatAt }: { running: boolean; lastBeatAt: number }) {
  const t = useT();
  const now = useNow(running, 5000);
  if (!running) return null;
  const silentMs = Math.max(0, now - lastBeatAt);
  if (silentMs < 30_000) return null;
  return (
    <div className="notice att companion-turn-heartbeat-warn" role="status">
      <Icon name="clock" cls="xs" />
      <span>{t("companion.turn.silentHeartbeat", { dur: formatShortDuration(silentMs) })}</span>
    </div>
  );
}

export function CompanionTurnDetailView({
  companionId,
  turn,
  onClose,
}: {
  companionId: string;
  turn: CompanionTurn;
  onClose?: () => void;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const [filterKind, setFilterKind] = useState<TraceFilterKind>("all");
  const [searchText, setSearchText] = useState("");
  const [showRaw, setShowRaw] = useState(false);
  const [actionBusy, setActionBusy] = useState<"stop" | "retry" | "check" | null>(null);
  const [previewArtifact, setPreviewArtifact] = useState<CompanionArtifact | null>(null);

  const { allCompanions } = useCompanionsDirectory();
  const companion = useMemo(
    () => allCompanions.find((p) => p.companionId === companionId) ?? null,
    [allCompanions, companionId],
  );
  const workspaces = useHostTree((s) => s.workspaces);
  const { retryTurn, checkTurn } = useCompanionActions();
  const { cancelTurn } = useCompanionTurns(companionId, 20);
  const { artifacts } = useCompanionArtifacts(companionId);
  const { messages } = useCompanionStream(companionId);
  const liveEntries = useCompanionLiveTrace(companionId, turn.turnId);

  const isLive = turn.status === "running" || turn.status === "queued";

  // Fetch a generous page of raw events so delta coalescing & tool start/done pairing stay coherent.
  const { entries, total, hasMore, loading, error, loadMore, refresh } = useCompanionTurnTrace(
    companionId,
    turn.turnId,
    {
      pageSize: 200,
    },
  );

  // Merge fetched historical JSONL entries with live SSE trace deltas (deduped by seq).
  const mergedEntries = useMemo(() => {
    if (liveEntries.length === 0) return entries;
    const baseLen = entries.length;
    const appended: Record<string, unknown>[] = [];
    for (const item of liveEntries) {
      if (item.seq < baseLen) continue;
      appended.push(
        item.data ?? {
          ts: item.at,
          type: item.kind,
          ...(item.summary ? { text: item.summary } : {}),
        },
      );
    }
    return appended.length > 0 ? [...entries, ...appended] : entries;
  }, [entries, liveEntries]);

  const normalized = useMemo(() => normalizeCompanionTraceEntries(mergedEntries), [mergedEntries]);
  const turnArtifacts = useMemo(() => artifacts.filter((a) => a.turnId === turn.turnId), [artifacts, turn.turnId]);
  const turnPublishedMessages = useMemo(
    () =>
      messages
        .filter((m) => m.role === "companion" && m.turnId === turn.turnId && m.text.trim().length > 0)
        .sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt),
    [messages, turn.turnId],
  );
  const visiblePublishedMessages = useMemo(() => {
    if (filterKind !== "all" && filterKind !== "replies") return [];
    const q = searchText.trim().toLowerCase();
    if (!q) return turnPublishedMessages;
    return turnPublishedMessages.filter((m) => m.text.toLowerCase().includes(q));
  }, [filterKind, searchText, turnPublishedMessages]);

  const effectiveCounts = useMemo(
    () => ({
      ...normalized.counts,
      all: normalized.counts.all + turnPublishedMessages.length,
      replies: normalized.counts.replies + turnPublishedMessages.length,
    }),
    [normalized.counts, turnPublishedMessages.length],
  );

  const visibleSteps = useMemo(() => {
    return normalized.steps.filter((step) => {
      if (filterKind === "thinking" && step.kind !== "thinking") return false;
      if (filterKind === "tools" && step.kind !== "tool") return false;
      if (filterKind === "replies" && step.kind !== "reply") return false;
      if (filterKind === "errors" && step.kind !== "error" && step.status !== "failed") return false;
      return matchesTraceQuery(step, searchText);
    });
  }, [filterKind, normalized.steps, searchText]);

  const threadEntries = useMemo(() => {
    const includePrompt = filterKind === "all" && matchesTraceQueryForPrompt(turn.inputPreview, searchText);
    return buildCompanionTurnThreadEntries({
      turn,
      steps: visibleSteps,
      publishedMessages: visiblePublishedMessages,
      usage: normalized.usage,
      companionWorkspacePath: companion?.workspacePath ?? null,
      includePrompt,
      isLive: isLive && filterKind === "all" && !searchText.trim(),
    });
  }, [
    filterKind,
    isLive,
    normalized.usage,
    companion?.workspacePath,
    searchText,
    turn,
    visiblePublishedMessages,
    visibleSteps,
  ]);

  const keyedRawEntries = useMemo(() => {
    const seen = new Map<string, number>();
    return mergedEntries.map((entry) => {
      const label = String(entry.type ?? entry.kind ?? entry.tool ?? "event");
      const rawTs = typeof entry.ts === "number" ? entry.ts : typeof entry.at === "number" ? entry.at : null;
      const ts = rawTs !== null ? formatTimestamp(rawTs, locale) : null;
      const idPart =
        typeof entry.id === "string" || typeof entry.id === "number"
          ? String(entry.id)
          : typeof entry.seq === "number"
            ? String(entry.seq)
            : typeof entry.callId === "string"
              ? entry.callId
              : "";
      const base = `${label}:${rawTs ?? ""}:${idPart}`;
      const occ = (seen.get(base) ?? 0) + 1;
      seen.set(base, occ);
      return { key: `${base}#${occ}`, entry, label, ts };
    });
  }, [locale, mergedEntries]);

  const visibleRawEntries = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    if (!q) return keyedRawEntries;
    return keyedRawEntries.filter((item) => JSON.stringify(item.entry).toLowerCase().includes(q));
  }, [keyedRawEntries, searchText]);

  const latestLiveTs = liveEntries.length > 0 ? (liveEntries[liveEntries.length - 1]?.at ?? 0) : 0;
  const lastBeatAt = Math.max(turn.lastEventAt ?? 0, latestLiveTs, turn.startedAt ?? turn.queuedAt);

  const failureView = useMemo(() => {
    if (turn.status !== "failed" && turn.status !== "unknown" && !turn.error) return null;
    return buildCompanionFailureView({ turn });
  }, [turn]);

  const statusTone =
    turn.status === "failed"
      ? "error"
      : turn.status === "running" || turn.status === "queued"
        ? "working"
        : turn.status === "completed"
          ? "ok"
          : "muted";

  const copyTurnId = () => {
    void writeClipboardText(turn.turnId).then((ok) => {
      api.overlays.toast(ok ? t("msg.copied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
    });
  };

  const handleStop = useCallback(() => {
    setActionBusy("stop");
    void cancelTurn(turn.turnId).finally(() => setActionBusy(null));
  }, [cancelTurn, turn.turnId]);

  const handleRetry = () => {
    setActionBusy("retry");
    void retryTurn(companionId, turn.turnId).finally(() => setActionBusy(null));
  };

  const handleCheck = () => {
    setActionBusy("check");
    void checkTurn(companionId, turn.turnId).finally(() => setActionBusy(null));
  };

  const companionWsId = companionFsWorkspaceId(companionId);
  const workspaceCandidates = useMemo(() => {
    const base = toWorkspaceCandidates(workspaces);
    if (companion?.workspacePath) {
      return [{ id: companionWsId, name: companion.name, path: companion.workspacePath }, ...base];
    }
    return base;
  }, [companion?.name, companion?.workspacePath, companionWsId, workspaces]);

  const threadActions = useMemo<ThreadActions>(
    () => ({
      agent: {
        id: `companion-turn:${turn.turnId}`,
        workspaceId: companionWsId,
        workspacePath: companion?.workspacePath,
        executor: turn.executor ?? "companion",
        title: companion?.name ?? t("companion.turn.detail"),
      },
      workspaces: workspaceCandidates,
      openFile: (path, line, opts) => {
        const targetWs = opts?.workspaceId ?? companionWsId;
        openWorkspaceFile(api, {
          ...(opts ?? {}),
          workspaceId: targetWs,
          path,
          line,
        });
      },
      openDiff: () => {},
      answerPermission: () => {},
      canAnswer: false,
      focusQuestion: () => {},
      stop: handleStop,
      canStop: isLive,
      inspectTurn: () => {},
      checkTurn: () => {},
      restoreInput: () => {},
      copy: (text) =>
        void writeClipboardText(text).then((ok) => {
          api.overlays.toast(ok ? t("msg.copied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
        }),
      onLink: (href) =>
        openWorkspaceFileLink(api, {
          href,
          activeWorkspaceId: companionWsId,
          activeWorkspacePath: companion?.workspacePath,
        }),
      openAgent: (id) => api.openTab(agentKey(id), { dest: "companion", beside: true }),
      openGraph: (id) => api.openTab(graphKey(id), { dest: "companion", beside: true }),
      openWorkspace: (id) => api.setWs(id),
    }),
    [
      api,
      handleStop,
      isLive,
      companion?.name,
      companion?.workspacePath,
      companionWsId,
      t,
      turn.executor,
      turn.turnId,
      workspaceCandidates,
    ],
  );

  const toolCount = Math.max(turn.toolCount, normalized.counts.tools);

  return (
    <div className="companion-turn-detail">
      <header className="companion-turn-bar">
        <div className="companion-turn-bar-main">
          <span className={`companion-turn-status-pill is-${statusTone}`}>
            <span className="companion-turn-status-dot" aria-hidden="true" />
            <span>{t(turnStatusKey(turn.status))}</span>
          </span>
          <div className="companion-turn-inline-meta">
            {turn.executor ? (
              <span className="companion-turn-chip mono">
                {turn.executor}
                {turn.model ? ` · ${turn.model}` : ""}
              </span>
            ) : null}
            {toolCount > 0 ? (
              <span className="companion-turn-chip num">{t("companion.exec.tools", { n: toolCount })}</span>
            ) : null}
            <CompanionTurnDurationChip
              isLive={isLive}
              startedAt={turn.startedAt ?? null}
              queuedAt={turn.queuedAt}
              endedAt={turn.endedAt ?? null}
            />
            {normalized.usage ? (
              <span
                className="companion-turn-chip num"
                data-tip={
                  normalized.usage.cachedTokens
                    ? t("companion.turnDetail.cachedTokens", { count: formatTokenCount(normalized.usage.cachedTokens) })
                    : undefined
                }
              >
                {formatTokenCount(normalized.usage.inputTokens)} → {formatTokenCount(normalized.usage.outputTokens)}
              </span>
            ) : null}
          </div>
        </div>

        <div className="companion-turn-hero-acts">
          {isLive ? (
            <button type="button" className="btn xs danger" disabled={actionBusy !== null} onClick={handleStop}>
              {actionBusy === "stop" ? <span className="spin" /> : <Icon name="x" cls="xs" />}
              <span>{t("companion.turn.stop")}</span>
            </button>
          ) : null}
          {turn.status === "unknown" ? (
            <button type="button" className="btn xs" disabled={actionBusy !== null} onClick={handleCheck}>
              {actionBusy === "check" ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
              <span>{t("companion.failure.action.check")}</span>
            </button>
          ) : null}
          {turn.status === "failed" || turn.status === "cancelled" || turn.status === "unknown" ? (
            <button type="button" className="btn xs primary" disabled={actionBusy !== null} onClick={handleRetry}>
              {actionBusy === "retry" ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
              <span>{t("companion.failure.action.retry")}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => openCompanionViewTab(api, "talk", { companionId })}
          >
            <Icon name="comment" cls="xs" />
            <span>{t("companion.view.talk")}</span>
          </button>
          <button type="button" className="btn xs ghost mono" data-tip={t("common.copy")} onClick={copyTurnId}>
            <span>#{turn.turnId.slice(-6)}</span>
            <Icon name="copy" cls="xs" />
          </button>
          {onClose ? (
            <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={onClose}>
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
      </header>

      <CompanionTurnSilentHeartbeatNotice running={turn.status === "running"} lastBeatAt={lastBeatAt} />

      {turnArtifacts.length > 0 ? (
        <section className="companion-turn-artifacts-card" aria-label={t("companion.panel.artifacts")}>
          <div className="companion-turn-plan-head">
            <Icon name="file" cls="xs" />
            <b>{t("companion.panel.artifacts")}</b>
            <span className="num dim">{turnArtifacts.length}</span>
          </div>
          <div className="companion-turn-artifacts-grid">
            {turnArtifacts.map((art) => (
              <button
                key={art.artifactId}
                type="button"
                className="companion-turn-art-chip"
                onClick={() => setPreviewArtifact(art)}
              >
                <Icon name={companionArtifactIcon(classifyCompanionArtifactPreview(art))} cls="xs" />
                <span className="ell">{art.name}</span>
                <span className="num dim">{formatImageBytes(art.sizeBytes)}</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {turn.silenceReason ? (
        <div className="notice" role="status">
          <Icon name="info" cls="xs" />
          <span>{t("companion.turn.silenceReason", { reason: turn.silenceReason })}</span>
        </div>
      ) : null}

      {failureView ? (
        <div className="companion-failure-card" data-tone={failureView.tone} role="alert">
          <div className="companion-failure-head">
            <span className="companion-failure-ic" aria-hidden="true">
              <Icon name={failureView.tone === "error" ? "shield" : "info"} cls="sm" />
            </span>
            <div className="companion-failure-copy">
              <b>{t(failureView.titleKey as never)}</b>
              <p>{t(failureView.bodyKey as never)}</p>
            </div>
          </div>
          <div className="companion-failure-acts">
            {failureView.canRetry ? (
              <button type="button" className="btn xs primary" disabled={actionBusy !== null} onClick={handleRetry}>
                <Icon name="reload" cls="xs" />
                <span>{t("common.retry")}</span>
              </button>
            ) : null}
            {failureView.canCheck ? (
              <button type="button" className="btn xs" disabled={actionBusy !== null} onClick={handleCheck}>
                <Icon name="reload" cls="xs" />
                <span>{t("companion.failure.checkStatus")}</span>
              </button>
            ) : null}
            {failureView.canOpenProviders ? (
              <button type="button" className="btn xs" onClick={() => api.openSettings("providers")}>
                <Icon name="key" cls="xs" />
                <span>{t("companion.failure.openProviders")}</span>
              </button>
            ) : null}
            {failureView.canOpenSettings ? (
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => openCompanionViewTab(api, "settings", { companionId })}
              >
                <Icon name="sliders" cls="xs" />
                <span>{t("companion.settings")}</span>
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="companion-trace-filter-bar">
        {!showRaw ? (
          <fieldset className="seg" aria-label={t("companion.turn.trace")}>
            {(
              [
                { id: "all", count: effectiveCounts.all },
                { id: "thinking", count: effectiveCounts.thinking },
                { id: "tools", count: effectiveCounts.tools },
                { id: "replies", count: effectiveCounts.replies },
                { id: "errors", count: effectiveCounts.errors },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                aria-pressed={filterKind === tab.id}
                onClick={() => setFilterKind(tab.id)}
              >
                <span>{t(`companion.turn.filter.${tab.id}`)}</span>
                {tab.count > 0 ? <span className="companion-seg-count num">{tab.count}</span> : null}
              </button>
            ))}
          </fieldset>
        ) : (
          <span className="companion-raw-badge num">
            {t("companion.turn.rawEvents")} · {mergedEntries.length}
          </span>
        )}

        <div className="companion-trace-search-wrap">
          <input
            className="input companion-trace-input"
            placeholder={t("companion.turn.traceFilter")}
            aria-label={t("companion.turn.traceFilter")}
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
          />
          <button
            type="button"
            className={`btn xs${showRaw ? " primary" : " ghost"}`}
            aria-pressed={showRaw}
            onClick={() => setShowRaw((v) => !v)}
          >
            {t("companion.turn.rawEvents")}
          </button>
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("companion.action.refresh")}
            data-tip={t("companion.action.refresh")}
            onClick={() => void refresh()}
            disabled={loading}
          >
            <Icon name="reload" cls="xs" />
          </button>
        </div>
      </div>

      {error ? (
        <div className="notice err" role="alert">
          <span>{error}</span>
        </div>
      ) : null}

      {showRaw ? (
        <section className="companion-trace-entries" aria-label={t("companion.turn.rawEvents")}>
          {visibleRawEntries.length === 0 && !loading ? (
            <div className="companion-insp-empty">{t("companion.inspector.emptyRun")}</div>
          ) : (
            visibleRawEntries.map((item) => (
              <RawTraceEntryCard key={item.key} entry={item.entry} label={item.label} ts={item.ts} />
            ))
          )}
        </section>
      ) : (
        <section className="companion-turn-thread conv" aria-label={t("companion.turn.trace")}>
          {threadEntries.length === 0 && !loading ? (
            <div className="companion-insp-empty">{t("companion.inspector.emptyRun")}</div>
          ) : (
            <div className="col companion-turn-col">
              <ThreadView
                entries={threadEntries}
                actions={threadActions}
                meta={EMPTY_THREAD_META}
                freshIds={EMPTY_FRESH_IDS}
              />
            </div>
          )}
          {loading ? (
            <div className="empty-note">
              <span className="spin" /> {t("conv.loading")}
            </div>
          ) : null}
        </section>
      )}

      {hasMore ? (
        <div className="companion-trace-footer">
          <span className="dim num">
            {entries.length} / {total}
          </span>
          <button type="button" className="btn sm" onClick={() => void loadMore()} disabled={loading}>
            {t("companion.turn.loadMoreTrace")}
          </button>
        </div>
      ) : null}

      <CompanionArtifactPreviewModal
        companionId={companionId}
        artifact={previewArtifact}
        onClose={() => setPreviewArtifact(null)}
        onJumpToMessage={() => {
          setPreviewArtifact(null);
          openCompanionViewTab(api, "talk", { companionId });
        }}
      />
    </div>
  );
}
