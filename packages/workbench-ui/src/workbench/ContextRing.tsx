// Unified live token & context-window usage ring (.ring + live .pop breakdown + optimistic queued compact)
// grounded in real Agent.lastContextUsage / Agent.usage and shared `agentContextDetail` telemetry.
import { type Agent, type AgentContextDetail, type ContextUsage, pendingFollowUps } from "@ramulus/core";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { runCommand, useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { useShell } from "../shell/context.ts";
import { contextKey } from "./keys.ts";

const R = 6.2;
const CIRC = 2 * Math.PI * R;

type SegmentId = "instructions" | "carried" | "conversation" | "tools" | "external";

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtCost(usd: number): string {
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

type EffectiveUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
  costUsd: number | null;
  contextWindow: number | null;
  /** Current context-window occupancy in tokens (used for ring fill & headline). */
  windowUsed: number;
  /** Sum of input + output tokens for the breakdown bar. */
  breakdownTotal: number;
  /** False when only context occupancy has been observed and input/output/cache breakdown is unavailable. */
  hasBreakdown: boolean;
  ratio: number | null;
  pct: number | null;
  warn: boolean;
  crit: boolean;
};

function resolveUsage(contextUsage?: Agent["lastContextUsage"], usage?: ContextUsage | null): EffectiveUsage | null {
  const richCtx =
    contextUsage && typeof contextUsage.contextTokens === "number" && contextUsage.contextTokens > 0
      ? contextUsage.contextTokens
      : null;
  const richTotal = contextUsage ? contextUsage.inputTokens + contextUsage.outputTokens : 0;
  const baseTotal = usage ? usage.inputTokens + usage.outputTokens : 0;
  const pending = contextUsage?.compaction && contextUsage.contextTokens == null;
  if (!contextUsage?.compaction && richTotal <= 0 && (richCtx ?? 0) <= 0 && baseTotal <= 0) return null;

  const useRich = (contextUsage?.compaction || richTotal > 0 || (richCtx ?? 0) > 0) && !!contextUsage;
  const inputTokens = useRich ? contextUsage.inputTokens : (usage?.inputTokens ?? 0);
  const outputTokens = useRich ? contextUsage.outputTokens : (usage?.outputTokens ?? 0);
  const breakdownTotal = inputTokens + outputTokens;
  const windowUsed = useRich && richCtx !== null ? richCtx : breakdownTotal;

  const hasBreakdown = useRich ? contextUsage.breakdownAvailable !== false : true;
  const rawWin =
    (useRich ? contextUsage.contextWindow : usage?.contextWindow) ??
    contextUsage?.contextWindow ??
    usage?.contextWindow ??
    null;
  const contextWindow = rawWin && rawWin > 0 ? rawWin : null;
  const ratio = !pending && contextWindow ? Math.min(1, windowUsed / contextWindow) : null;
  const pct = !pending && contextWindow ? Math.round((windowUsed / contextWindow) * 100) : null;
  const crit = pct !== null && pct >= 90;
  const warn = pct !== null && pct >= 75 && !crit;

  const cacheReadTokens =
    hasBreakdown && contextUsage?.cacheReadTokens && contextUsage.cacheReadTokens > 0
      ? contextUsage.cacheReadTokens
      : null;
  const costUsd = contextUsage?.costUsd && contextUsage.costUsd > 0 ? contextUsage.costUsd : null;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    costUsd,
    contextWindow,
    windowUsed,
    breakdownTotal,
    hasBreakdown,
    ratio,
    pct,
    warn,
    crit,
  };
}

export function formatCompactToast(
  t: ReturnType<typeof useT>,
  result?: Readonly<Record<string, string>> | null,
): string {
  if (result?.queued === "true") {
    return t("composer.ctx.compactQueuedToast");
  }
  const before = result?.tokensBefore ? Number.parseInt(result.tokensBefore, 10) : 0;
  const after = result?.tokensAfter ? Number.parseInt(result.tokensAfter, 10) : 0;
  return formatCompaction(t, before, result?.tokensAfter ? after : null);
}

export function formatCompaction(t: ReturnType<typeof useT>, before: number | null, after: number | null) {
  if (after === null) return t("composer.ctx.compactedPending");
  if (before !== null && Number.isFinite(before) && before > 0 && Number.isFinite(after) && after > 0) {
    return t("composer.ctx.compactedRange", { before: fmtTokens(before), after: fmtTokens(after) });
  }
  if (Number.isFinite(after) && after > 0) {
    return t("composer.ctx.compactedAfter", { after: fmtTokens(after) });
  }
  return t("composer.ctx.compacted");
}

export interface ContextRingProps {
  /** Agent ID for live-reactive popover updates while streaming or after compaction. */
  agentId?: string;
  /** Optional pane ID so clicking Inspect smart-splits directly beside this pane. */
  paneId?: string;
  usage?: ContextUsage | null;
  contextUsage?: Agent["lastContextUsage"];
  /** Native executor advertises `capabilities.compact === true`. */
  canCompact?: boolean;
  /** Whether the agent is currently executing a turn (compaction queues seamlessly while running). */
  running?: boolean;
  /** Invokes native `agent.compact`, optionally with user focus instructions. */
  onCompact?: (instructions?: string) => Promise<void> | void;
}

function ContextRingPopover({
  agentId,
  fallbackUsage,
  fallbackContextUsage,
  canCompact,
  fallbackRunning,
  compacting,
  onRunCompact,
  onInspect,
  onClose,
}: {
  agentId?: string;
  fallbackUsage?: ContextUsage | null;
  fallbackContextUsage?: Agent["lastContextUsage"];
  canCompact: boolean;
  fallbackRunning: boolean;
  compacting: boolean;
  onRunCompact?: (instructions?: string) => Promise<void>;
  onInspect?: () => void;
  onClose?: () => void;
}) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const [note, setNote] = useState("");
  const [localBusy, setLocalBusy] = useState(false);
  const [cancellingQueue, setCancellingQueue] = useState(false);

  const liveAgentContextUsage = useHostTree((s) =>
    agentId ? s.agents.find((a) => a.id === agentId)?.lastContextUsage : undefined,
  );
  const liveAgentUsage = useHostTree((s) => (agentId ? s.agents.find((a) => a.id === agentId)?.usage : undefined));
  const liveAgentState = useHostTree((s) => (agentId ? s.agents.find((a) => a.id === agentId)?.state : undefined));
  const liveAgentCompacting = useHostTree((s) =>
    agentId ? Boolean(s.agents.find((a) => a.id === agentId)?.compacting) : false,
  );
  const liveTurnRunning = useHostTree((s) =>
    agentId ? !!s.conversations[agentId]?.turns.some((turn) => turn.status === "running") : false,
  );
  const liveHasTurns = useHostTree((s) => {
    if (!agentId) return true;
    const conv = s.conversations[agentId];
    if (!conv) return true;
    return conv.turns.some((turn) => turn.index > 0);
  });
  const liveQueuedCompact = useHostTree((s) => {
    if (!agentId) return null;
    const conv = s.conversations[agentId];
    if (!conv) return null;
    return pendingFollowUps(conv.items).find((item) => item.action === "compact") ?? null;
  });

  const detailKey = agentId && host.client.agentContextDetail ? `agentContextDetail:${agentId}` : null;
  const detailTags = useMemo(() => (agentId ? ["agentContextDetail", `agent:${agentId}`] : undefined), [agentId]);
  const { data: detail } = useHostResource<AgentContextDetail>(
    host,
    detailKey,
    (signal) => {
      if (!agentId || !host.client.agentContextDetail) {
        return Promise.reject(new Error("agentContextDetail unavailable"));
      }
      return host.client.agentContextDetail(agentId, signal);
    },
    {
      staleTimeMs: 10_000,
      keepPreviousData: true,
      ...(detailTags ? { tags: detailTags } : {}),
      enabled: Boolean(detailKey),
    },
  );

  const running = agentId ? liveAgentState === "running" || liveTurnRunning : fallbackRunning;
  const liveAgentExists = liveAgentState !== undefined;
  const contextUsage = liveAgentExists ? liveAgentContextUsage : fallbackContextUsage;
  const stats = resolveUsage(contextUsage, liveAgentExists ? liveAgentUsage : fallbackUsage);
  const compaction = contextUsage?.compaction;
  const pending = compaction && contextUsage.contextTokens == null;
  const busy = compacting || liveAgentCompacting || localBusy;
  const compactBlocked = busy || !liveHasTurns;

  const segs =
    pending || (compaction && detail?.accounting.windowUsed !== contextUsage.contextTokens)
      ? null
      : (detail?.accounting.segments ?? null);
  const isBuiltIn = Boolean(detail?.isBuiltInExecutor);
  const segList = useMemo(() => {
    if (!segs) return [];
    const items: Array<{ id: SegmentId; label: string; tokens: number }> = [
      { id: "instructions", label: t("context.seg.instructions"), tokens: segs.instructionsTokens },
      { id: "carried", label: t("context.seg.carried"), tokens: segs.carriedContextTokens },
      { id: "conversation", label: t("context.seg.conversation"), tokens: segs.conversationTokens },
      { id: "tools", label: t("context.seg.tools"), tokens: segs.toolOutputsTokens },
      {
        id: "external",
        label: t(isBuiltIn ? "context.seg.runtimeBuiltin" : "context.seg.external"),
        tokens: segs.externalRuntimeTokens,
      },
    ];
    return items.filter((s) => s.tokens > 0);
  }, [isBuiltIn, segs, t]);
  const segTotal = useMemo(() => segList.reduce((acc, s) => acc + s.tokens, 0), [segList]);
  const activeRulesCount = useMemo(
    () => (detail?.instructionSources ?? []).filter((src) => !src.deduplicated && src.kind !== "tool_schemas").length,
    [detail?.instructionSources],
  );

  if (!stats) return null;

  const windowBarPct = stats.contextWindow
    ? Math.max(2, Math.min(100, (stats.windowUsed / stats.contextWindow) * 100))
    : 100;
  const remainingTokens =
    stats.contextWindow && stats.contextWindow > stats.windowUsed ? stats.contextWindow - stats.windowUsed : null;
  const toneColor = stats.crit ? "var(--status-error)" : stats.warn ? "var(--status-attention)" : "var(--border)";

  const acc = detail?.accounting ?? null;
  const effectiveCostUsd = stats.costUsd ?? acc?.totalCostUsd ?? null;
  const totalSkillsCount = detail
    ? detail.capabilities.customSkills.length + detail.capabilities.builtinSkillsCount
    : 0;
  const kpiPills: Array<{ key: string; label: string; tone?: "ok" | "warn" }> = [];
  if (acc && acc.turnCount > 0) {
    kpiPills.push({ key: "turns", label: t("context.turnsCount", { n: acc.turnCount }) });
  }
  if (!compaction && acc && acc.cacheHitRatio !== null && !stats.hasBreakdown) {
    kpiPills.push({
      key: "cache",
      label: t("context.cacheHit", { pct: Math.round(acc.cacheHitRatio * 100) }),
      tone: "ok",
    });
  }
  if (effectiveCostUsd !== null && !stats.hasBreakdown) {
    kpiPills.push({ key: "cost", label: fmtCost(effectiveCostUsd) });
  }
  if (acc && acc.compactionCount > 0) {
    kpiPills.push({ key: "compacts", label: t("context.compactionsCount", { n: acc.compactionCount }), tone: "warn" });
  }
  if (!stats.hasBreakdown) {
    if (activeRulesCount > 0) {
      kpiPills.push({ key: "rules", label: t("composer.ctx.rulesCount", { n: activeRulesCount }) });
    }
    if (totalSkillsCount > 0) {
      kpiPills.push({ key: "skills", label: t("composer.ctx.skillsCount", { n: totalSkillsCount }) });
    }
  }

  const showCompactAction = canCompact && Boolean(onRunCompact);

  const submitCompact = async () => {
    if (!onRunCompact || compactBlocked) return;
    const trimmed = note.trim();
    if (running) {
      setNote("");
      onClose?.();
      void onRunCompact(trimmed || undefined);
      return;
    }
    setLocalBusy(true);
    try {
      await onRunCompact(trimmed || undefined);
      setNote("");
    } finally {
      setLocalBusy(false);
    }
  };

  const cancelQueuedCompact = async () => {
    if (!agentId || !liveQueuedCompact || cancellingQueue || liveQueuedCompact.id.startsWith("opt-compact:")) return;
    setCancellingQueue(true);
    try {
      const r = await runCommand(api.host, "agent.followUp.withdraw", {
        agentId,
        itemId: liveQueuedCompact.id,
      });
      if (r.error) api.overlays.toast(r.error, { kind: "err" });
      else api.overlays.toast(t("composer.ctx.compactCancelled"), { kind: "info" });
    } finally {
      setCancellingQueue(false);
    }
  };

  return (
    <div className="ctx-pop" tabIndex={-1}>
      <div className="ctx-pop-head">
        <div className="pop-h">{t("composer.ctx.title")}</div>
        {stats.pct !== null ? (
          <span
            className={`ctx-pct-badge num${stats.crit ? " is-crit" : stats.warn ? " is-warn" : ""}`}
            aria-hidden="true"
          >
            {stats.pct}%
          </span>
        ) : null}
      </div>
      {compaction ? (
        <div className="ctx-warn-note" role="status">
          {formatCompaction(t, compaction.tokensBefore, contextUsage.contextTokens ?? null)}
        </div>
      ) : null}
      {!pending && (
        <div className="ctx-total-row">
          <div className="ctx-total">
            {fmtTokens(stats.windowUsed)}
            {stats.contextWindow ? <span className="ctx-total-sub">/ {fmtTokens(stats.contextWindow)}</span> : null}
          </div>
          {remainingTokens !== null ? (
            <span className="ctx-remaining num">{t("composer.ctx.remaining", { n: fmtTokens(remainingTokens) })}</span>
          ) : null}
        </div>
      )}
      {!pending && (
        <div className="ctx-bar" aria-hidden="true">
          {segList.length > 0 ? (
            <div className="ctx-bar-used" style={{ width: `${windowBarPct}%` }}>
              {segList.map((seg) => (
                <span key={seg.id} className="ctx-bar-seg" data-seg={seg.id} style={{ flex: `${seg.tokens} 1 0%` }} />
              ))}
            </div>
          ) : (
            <div
              className="ctx-bar-used is-solid"
              style={{
                width: `${windowBarPct}%`,
                background: stats.crit || stats.warn ? toneColor : "var(--ctx-seg-instructions)",
              }}
            />
          )}
        </div>
      )}

      {segList.length > 0 ? (
        <div className="ctx-seg-rows">
          {segList.map((seg) => {
            const share = segTotal > 0 ? Math.round((seg.tokens / segTotal) * 100) : 0;
            return (
              <div key={seg.id} className="ctx-row">
                <span className="sw" data-seg={seg.id} />
                <span className="ctx-row-lbl">{seg.label}</span>
                <span className="ctx-row-val num">
                  {seg.id === "external" ? `~${fmtTokens(seg.tokens)}` : fmtTokens(seg.tokens)}
                </span>
                <span className="ctx-row-pct num">{share}%</span>
              </div>
            );
          })}
        </div>
      ) : null}

      {stats.hasBreakdown ? (
        segList.length > 0 ? (
          <div className="ctx-io-grid">
            <div className="ctx-io-cell">
              <span className="ctx-io-k">{t("composer.ctx.input")}</span>
              <span className="ctx-io-v num">{fmtTokens(stats.inputTokens)}</span>
            </div>
            <div className="ctx-io-cell">
              <span className="ctx-io-k">{t("composer.ctx.output")}</span>
              <span className="ctx-io-v num">{fmtTokens(stats.outputTokens)}</span>
            </div>
            {stats.cacheReadTokens !== null ? (
              <div className="ctx-io-cell">
                <span className="ctx-io-k">{t("composer.ctx.cacheRead")}</span>
                <span className="ctx-io-v num">{fmtTokens(stats.cacheReadTokens)}</span>
              </div>
            ) : null}
            {effectiveCostUsd !== null ? (
              <div className="ctx-io-cell">
                <span className="ctx-io-k">{t("composer.ctx.cost")}</span>
                <span className="ctx-io-v num">{fmtCost(effectiveCostUsd)}</span>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="ctx-io-block">
            <div className="ctx-row">
              <span className="sw" data-seg="instructions" />
              <span>{t("composer.ctx.input")}</span>
              <span className="num">{fmtTokens(stats.inputTokens)}</span>
            </div>
            <div className="ctx-row">
              <span className="sw" data-seg="conversation" />
              <span>{t("composer.ctx.output")}</span>
              <span className="num">{fmtTokens(stats.outputTokens)}</span>
            </div>
            {stats.cacheReadTokens !== null ? (
              <div className="ctx-row">
                <span className="sw" data-seg="tools" />
                <span>{t("composer.ctx.cacheRead")}</span>
                <span className="num">{fmtTokens(stats.cacheReadTokens)}</span>
              </div>
            ) : null}
            {effectiveCostUsd !== null ? (
              <div className="ctx-row">
                <span className="sw" data-seg="external" />
                <span>{t("composer.ctx.cost")}</span>
                <span className="num">{fmtCost(effectiveCostUsd)}</span>
              </div>
            ) : null}
          </div>
        )
      ) : null}

      {kpiPills.length > 0 ? (
        <div className="ctx-kpi-strip">
          {kpiPills.map((pill) => (
            <span
              key={pill.key}
              className={`ctx-kpi-pill num${pill.tone === "ok" ? " is-ok" : pill.tone === "warn" ? " is-warn" : ""}`}
            >
              {pill.label}
            </span>
          ))}
        </div>
      ) : null}

      {stats.crit || stats.warn ? (
        <div className="ctx-warn-note" style={{ color: toneColor }}>
          {t(stats.crit ? "composer.ctx.crit" : "composer.ctx.warn")}
        </div>
      ) : null}

      {showCompactAction ? (
        <div className="ctx-compact-box">
          {liveQueuedCompact && !busy ? (
            <div className="ctx-queued-row">
              <span className="ctx-queued-ic" aria-hidden="true">
                <Icon name="sparkles" cls="xs" />
              </span>
              <div className="ctx-queued-copy">
                <span className="ctx-queued-title">{t("composer.ctx.compactQueued")}</span>
                <span className="ctx-queued-sub">{liveQueuedCompact.text || t("composer.ctx.compactQueuedSub")}</span>
              </div>
              <button
                type="button"
                className="ibtn xs ctx-queued-cancel"
                disabled={cancellingQueue || liveQueuedCompact.id.startsWith("opt-compact:")}
                aria-label={t("composer.ctx.compactCancelTip")}
                data-tip={t("composer.ctx.compactCancelTip")}
                onClick={() => void cancelQueuedCompact()}
              >
                {cancellingQueue ? <span className="spin" /> : <Icon name="x" cls="xs" />}
              </button>
            </div>
          ) : (
            <>
              <input
                type="text"
                className="input ctx-compact-input"
                value={note}
                disabled={compactBlocked}
                placeholder={t("composer.ctx.compactNotePlaceholder")}
                aria-label={t("composer.ctx.compactNotePlaceholder")}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void submitCompact();
                  }
                }}
              />
              <button
                type="button"
                className="btn sm ctx-compact-btn"
                disabled={compactBlocked}
                onClick={() => void submitCompact()}
              >
                {busy ? <span className="spin" /> : <Icon name="sparkles" cls="xs" />}
                <span>{busy ? t("flow.compacting") : t("composer.ctx.compact")}</span>
              </button>
              {!liveHasTurns ? <div className="ctx-compact-hint">{t("composer.ctx.compactEmpty")}</div> : null}
            </>
          )}
        </div>
      ) : null}

      {agentId && onInspect ? (
        <div className={`ctx-inspect-wrap${showCompactAction ? "" : " has-sep"}`}>
          <button
            type="button"
            className={`btn sm ctx-inspect-btn${showCompactAction ? "" : " is-prominent"}`}
            onClick={onInspect}
          >
            <Icon name="context" cls="xs" />
            <span>{t("context.inspectAction")}</span>
            <Icon name="chev" cls="xs ctx-inspect-chev" />
          </button>
        </div>
      ) : null}
    </div>
  );
}

export const ContextRing = memo(function ContextRing({
  agentId,
  paneId,
  usage,
  contextUsage,
  canCompact = false,
  running = false,
  onCompact,
}: ContextRingProps) {
  const api = useShell();
  const t = useT();
  const [compacting, setCompacting] = useState(false);
  const compactingRef = useRef(false);

  const liveAgentCompacting = useHostTree((s) =>
    agentId ? Boolean(s.agents.find((a) => a.id === agentId)?.compacting) : false,
  );
  const isCompacting = compacting || liveAgentCompacting;

  const stats = useMemo(() => resolveUsage(contextUsage, usage), [contextUsage, usage]);
  const besideTarget = paneId ? { paneId } : true;

  const handleRunCompact = useCallback(
    async (instructions?: string) => {
      if (!onCompact || compactingRef.current) return;
      compactingRef.current = true;
      setCompacting(true);
      try {
        await onCompact(instructions);
      } finally {
        compactingRef.current = false;
        setCompacting(false);
      }
    },
    [onCompact],
  );

  if (!stats && !agentId) return null;

  // Before the first usage report (Turn 0 or non-reporting ACP executor), keep a quiet circular
  // icon trigger so the user can inspect rules, system prompt, skills, and scope without chrome clutter.
  if (!stats && agentId) {
    const idleLabel = isCompacting ? t("flow.compacting") : t("context.inspectAction");
    return (
      <button
        type="button"
        className={`ctx-entry-pill${isCompacting ? " is-compacting" : ""}`}
        aria-label={idleLabel}
        data-tip={idleLabel}
        aria-busy={isCompacting || undefined}
        onClick={() => api.openTab(contextKey(agentId), { dest: "workbench", beside: besideTarget })}
      >
        {isCompacting ? <span className="spin" aria-hidden="true" /> : <Icon name="context" cls="xs" />}
      </button>
    );
  }

  if (!stats) return null;

  const dashOffset = stats.ratio !== null ? CIRC * (1 - Math.max(0.05, stats.ratio)) : 0;
  const pending = contextUsage?.compaction && contextUsage.contextTokens == null;
  const readout = pending ? "—" : stats.pct !== null ? `${stats.pct}%` : fmtTokens(stats.windowUsed);
  const label = isCompacting
    ? t("flow.compacting")
    : pending
      ? t("composer.ctx.compactedPending")
      : stats.pct !== null
        ? t("composer.ctx.aria", { pct: stats.pct })
        : t("composer.ctx.title");

  return (
    <button
      type="button"
      className={`ring${stats.crit ? " is-crit" : stats.warn ? " is-warn" : ""}${isCompacting ? " is-compacting" : ""}`}
      aria-label={label}
      data-tip={label}
      aria-busy={isCompacting || undefined}
      aria-haspopup="dialog"
      onClick={(e) => {
        if (agentId && (e.metaKey || e.ctrlKey || e.altKey)) {
          api.openTab(contextKey(agentId), { dest: "workbench", beside: besideTarget });
          return;
        }
        api.overlays.popover(
          e.currentTarget,
          (close) => (
            <ContextRingPopover
              {...(agentId ? { agentId } : {})}
              fallbackUsage={usage ?? null}
              fallbackContextUsage={contextUsage ?? null}
              canCompact={canCompact}
              fallbackRunning={running}
              compacting={isCompacting}
              {...(onCompact ? { onRunCompact: handleRunCompact } : {})}
              onClose={close}
              {...(agentId
                ? {
                    onInspect: () => {
                      close();
                      api.openTab(contextKey(agentId), { dest: "workbench", beside: besideTarget });
                    },
                  }
                : {})}
            />
          ),
          { side: "top", align: "end", cls: "wide" },
        );
      }}
    >
      {isCompacting ? (
        <span className="spin" aria-hidden="true" />
      ) : (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="8" cy="8" r={R} />
          <circle
            className="arc"
            cx="8"
            cy="8"
            r={R}
            strokeDasharray={stats.ratio !== null ? CIRC : "3 2.5"}
            strokeDashoffset={dashOffset}
            transform="rotate(-90 8 8)"
          />
        </svg>
      )}
      <span className="ring-val num" aria-hidden="true">
        {readout}
      </span>
    </button>
  );
});
