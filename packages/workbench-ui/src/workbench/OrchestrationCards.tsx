// First-class concentric thread cards for recursive delegation, structured reports,
// cross-agent questions, Git worktree operations, and native subagents.
import "./orchestration-cards.css";
import {
  type Agent,
  type AgentReport,
  type Assignment,
  type AssignmentStatus,
  degradeRamulusMarkup,
  type ItemOf,
  type RoleArchetype,
  type RoutingSource,
  shortenIdentifier,
  unscopeIdentifier,
  type WorktreeDeliverable,
} from "@ramulus/core";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useConversation, useHostStore, useVisibleHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { ExecLogo, ExecMark, Icon } from "../icons.tsx";
import { stripMarkdownLine } from "../markdown-extensions.ts";
import { formatWorkspacePath } from "../model/tree.ts";
import { ShellContext, useShell } from "../shell/context.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { archetypeLabel, routingSourceLabel } from "./DraftOrchPickers.tsx";
import { EntityIdChip, SessionIdBadge } from "./EntityIdChip.tsx";
import { formatCompactDuration, verbKey } from "./labels.ts";
import { localizePermissionOption } from "./model/approval-guidance.ts";
import { activityOf } from "./model/entries.ts";
import { parsePathWithLocation } from "./rich/workspace-href.ts";
import type { ThreadActions } from "./Thread.tsx";
import { useNow } from "./use-now.ts";
import { useObserveAgent } from "./use-observed-agents.ts";

type CardTone = "ok" | "run" | "att" | "err" | "muted";
type DisplayAssignmentStatus = AssignmentStatus | "awaiting_approval" | "awaiting_question" | "idle" | "interrupted";

const MAX_VISIBLE_BATCH_ROWS = 5;

function withUniqueKeys<T>(items: readonly T[], baseKey: (item: T) => string): Array<{ key: string; value: T }> {
  const seen = new Map<string, number>();
  return items.map((value) => {
    const base = baseKey(value);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: count === 1 ? base : `${base}#${count}`, value };
  });
}

function resolveDelegationStatus(
  item: ItemOf<"delegation">,
  live: Assignment | undefined,
  targetAgent: Agent | undefined,
): { status: DisplayAssignmentStatus; needsAttention: boolean; isRunning: boolean } {
  const base: AssignmentStatus = live?.status ?? item.status;
  const isLocal = item.scope !== "cross-host";
  const blockerKind = live?.blockerDetail?.kind ?? null;
  const attention =
    targetAgent?.attention ?? (blockerKind === "approval" || blockerKind === "question" ? blockerKind : null);

  if (attention === "approval" && (base === "running" || base === "blocked" || base === "queued")) {
    return { status: "awaiting_approval", needsAttention: true, isRunning: false };
  }
  if (attention === "question" && (base === "running" || base === "blocked" || base === "queued")) {
    return { status: "awaiting_question", needsAttention: true, isRunning: false };
  }

  // Truthful cross-check against local child Agent state so a dead/finished child never falsely pulses "running".
  if (isLocal && base === "running" && targetAgent) {
    if (targetAgent.archived) {
      return { status: "cancelled", needsAttention: false, isRunning: false };
    }
    if (targetAgent.state === "idle" || targetAgent.state === "done") {
      return { status: "completed", needsAttention: false, isRunning: false };
    }
    if (targetAgent.state === "failed") {
      return { status: "failed", needsAttention: false, isRunning: false };
    }
    if (targetAgent.state === "interrupted") {
      return { status: "cancelled", needsAttention: false, isRunning: false };
    }
    if (targetAgent.state === "unknown") {
      return { status: "unknown", needsAttention: true, isRunning: false };
    }
    if (targetAgent.state === "waiting") {
      return { status: "blocked", needsAttention: true, isRunning: false };
    }
  }

  const needsAttention =
    base === "blocked" ||
    base === "pending_gate" ||
    base === "unknown" ||
    base === "partial" ||
    Boolean(targetAgent?.attention);

  return {
    status: base,
    needsAttention,
    isRunning: base === "running",
  };
}

function assignmentTone(status: DisplayAssignmentStatus | string): CardTone {
  switch (status) {
    case "completed":
      return "ok";
    case "running":
    case "queued":
      return "run";
    case "blocked":
    case "pending_gate":
    case "partial":
    case "waiting":
    case "awaiting_approval":
    case "awaiting_question":
    case "unknown":
      return "att";
    case "failed":
      return "err";
    default:
      return "muted";
  }
}

function assignmentStatusLabel(t: ReturnType<typeof useT>, status: DisplayAssignmentStatus | string): string {
  switch (status) {
    case "pending_deps":
      return t("orch.status.pending_deps");
    case "queued":
      return t("orch.status.queued");
    case "pending_gate":
      return t("orch.status.pending_gate");
    case "running":
      return t("orch.status.running");
    case "awaiting_approval":
      return t("orch.status.awaiting_approval");
    case "awaiting_question":
      return t("orch.status.awaiting_question");
    case "blocked":
    case "waiting":
      return t("orch.status.waiting");
    case "completed":
      return t("orch.status.completed");
    case "partial":
      return t("orch.report.partial");
    case "failed":
      return t("orch.status.failed");
    case "cancelled":
      return t("orch.status.cancelled");
    case "interrupted":
      return t("orch.status.interrupted");
    case "idle":
      return t("state.idle");
    default:
      return t("orch.status.unknown");
  }
}

/** Leaf elapsed timer that ticks once per second only while a delegated task is actively running. */
function DelegationElapsed({
  startedAt,
  endedAt,
  running,
}: {
  startedAt: number;
  endedAt: number | null;
  running: boolean;
}) {
  const now = useNow(running);

  const refEnd = running ? now : endedAt;
  if (!refEnd || refEnd <= startedAt) return null;
  const secs = Math.floor((refEnd - startedAt) / 1000);
  if (!running && secs < 1) return null;
  return <span className="orch-elapsed num">{formatCompactDuration(secs)}</span>;
}

function parseLocation(loc: string): { path: string; line: number | undefined; col?: number; endLine?: number } {
  const { path, location } = parsePathWithLocation(loc);
  return {
    path,
    line: location.line,
    ...(location.col !== undefined ? { col: location.col } : {}),
    ...(location.endLine !== undefined ? { endLine: location.endLine } : {}),
  };
}

interface ResolvedDelegation {
  item: ItemOf<"delegation">;
  live: Assignment | undefined;
  targetAgentId: string | null;
  targetAgent: Agent | undefined;
  latestReport: AgentReport | undefined;
  status: DisplayAssignmentStatus;
  tone: CardTone;
  needsAttention: boolean;
  isRunning: boolean;
  branch: string | null;
  hostName: string | null;
  scopeText: string;
  modelLabel: string | null;
  archetype: RoleArchetype | null;
  routingSource: RoutingSource | null;
  routingReason: string | null;
  heterogeneousWith: string | null;
  degradedReason: string | null;
  canCancel: boolean;
  whisper: string | null;
  startedAt: number;
  endedAt: number | null;
}

function DeliverableBadge({ deliverable }: { deliverable: WorktreeDeliverable | null | undefined }) {
  const t = useT();
  if (!deliverable) return null;
  if (deliverable.filesChanged === 0 && deliverable.commitsAhead === 0 && deliverable.dirtyFilesCount === 0) {
    return null;
  }
  const tipParts: string[] = [];
  if (deliverable.branch) tipParts.push(deliverable.branch);
  if (deliverable.headCommit) tipParts.push(deliverable.headCommit);
  if (deliverable.commitsAhead > 0) tipParts.push(t("orch.deliverableCommits", { n: deliverable.commitsAhead }));
  if (deliverable.filesChanged > 0) {
    tipParts.push(`+${deliverable.insertions} -${deliverable.deletions}`);
    tipParts.push(t("orch.deliverableFiles", { n: deliverable.filesChanged }));
  }
  return (
    <span className="orch-deliv-pill num" title={tipParts.join(" · ") || undefined}>
      {deliverable.filesChanged > 0 ? (
        <>
          <span className="is-add">+{deliverable.insertions}</span>
          <span className="is-del">-{deliverable.deletions}</span>
          <span className="orch-deliv-files">· {t("orch.deliverableFiles", { n: deliverable.filesChanged })}</span>
        </>
      ) : deliverable.commitsAhead > 0 ? (
        <span>{t("orch.deliverableCommits", { n: deliverable.commitsAhead })}</span>
      ) : (
        <span>{t("orch.deliverableFiles", { n: deliverable.dirtyFilesCount })}</span>
      )}
    </span>
  );
}

/** Leaf inline native-question bar for a delegated worker: subscribes only to the blocked child's question preview. */
function DelegationInlineQuestion({
  childId,
  assignmentId,
  blockerSummary,
  actions,
}: {
  childId: string;
  assignmentId: string;
  blockerSummary: string | null;
  actions: ThreadActions;
}) {
  const api = useShell();
  const t = useT();
  const host = useHostStore();
  const pendingPreview = useVisibleHostTree((s) => s.pendingPreviews?.[childId]);
  const hasSnapshotPreviewSupport = useVisibleHostTree((s) => s.pendingPreviews !== undefined);
  const wsConn = useVisibleHostTree((s) => s.connection);
  const conv = useConversation(childId);
  useObserveAgent(host, conv ? childId : null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const requestedRef = useRef(false);

  useEffect(() => {
    if (pendingPreview || conv || hasSnapshotPreviewSupport || wsConn !== "live" || requestedRef.current) return;
    requestedRef.current = true;
    void api.host.loadConversation(childId, { silent: true });
  }, [api.host, childId, conv, hasSnapshotPreviewSupport, pendingPreview, wsConn]);

  const pendingQ = useMemo(() => {
    if (pendingPreview?.kind === "question") return pendingPreview;
    const items = conv?.items;
    if (!items?.length) return null;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it?.kind === "question" && it.status === "pending") return it;
    }
    return null;
  }, [conv?.items, pendingPreview]);

  if (!pendingQ || !actions.answerChildQuestion || pendingQ.questions.length !== 1) return null;
  const spec = pendingQ.questions[0];
  if (!spec || spec.multiSelect) return null;

  const submitAnswer = async (value: string) => {
    const clean = value.trim();
    if (!clean || busy) return;
    setBusy(true);
    try {
      await actions.answerChildQuestion?.(childId, pendingQ.requestId, { [spec.id]: [clean] });
      setDraft("");
    } finally {
      setBusy(false);
    }
  };

  const promptText = spec.prompt || blockerSummary || t("attn.question");
  const showOptions = spec.options.length > 0 && spec.options.length <= 4;
  const showText = spec.options.length === 0 || spec.allowOther !== false;

  return (
    <div className="orch-inline-approval is-question" data-assignment-id={assignmentId}>
      <span className="orch-inline-approval-copy ell" title={promptText}>
        <Icon name="comment" cls="xs" />
        <span>{promptText}</span>
      </span>
      <span className="orch-inline-approval-btns">
        {showOptions
          ? spec.options.map((opt, idx) => (
              <button
                key={opt.label}
                type="button"
                className={`btn xs${idx === 0 ? " primary" : ""}`}
                disabled={busy}
                onClick={() => void submitAnswer(opt.label)}
              >
                {opt.label}
              </button>
            ))
          : null}
        {showText ? (
          <form
            className="orch-inline-q-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submitAnswer(draft);
            }}
          >
            <input
              type="text"
              className="input orch-inline-q-input"
              placeholder={t("orch.replyPlaceholder")}
              value={draft}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
            />
            <button type="submit" className="btn xs primary" disabled={busy || !draft.trim()}>
              {busy ? <span className="spin" /> : <Icon name="reply" cls="xs" />}
              <span>{t("orch.replySend")}</span>
            </button>
          </form>
        ) : null}
      </span>
    </div>
  );
}

/** Leaf inline approval bar for a delegated worker: subscribes only to the blocked child's conversation. */
function DelegationInlineApproval({
  childId,
  assignmentId,
  blockerSummary,
  isUnpairedRemote,
  actions,
}: {
  childId: string;
  assignmentId: string;
  blockerSummary: string | null;
  isUnpairedRemote?: boolean;
  actions: ThreadActions;
}) {
  const api = useShell();
  const t = useT();
  const host = useHostStore();
  const pendingPreview = useVisibleHostTree((s) => (isUnpairedRemote ? undefined : s.pendingPreviews?.[childId]));
  const hasSnapshotPreviewSupport = useVisibleHostTree((s) => s.pendingPreviews !== undefined);
  const wsConn = useVisibleHostTree((s) => s.connection);
  const conv = useConversation(isUnpairedRemote ? null : childId);
  useObserveAgent(host, !isUnpairedRemote && conv ? childId : null);
  const [busyOpt, setBusyOpt] = useState<string | null>(null);
  const requestedRef = useRef(false);

  useEffect(() => {
    if (
      isUnpairedRemote ||
      pendingPreview ||
      conv ||
      hasSnapshotPreviewSupport ||
      wsConn !== "live" ||
      requestedRef.current
    ) {
      return;
    }
    requestedRef.current = true;
    void api.host.loadConversation(childId, { silent: true });
  }, [api.host, childId, conv, hasSnapshotPreviewSupport, isUnpairedRemote, pendingPreview, wsConn]);

  const pendingPerm = useMemo(() => {
    if (pendingPreview?.kind === "permission_request") return pendingPreview;
    const items = conv?.items;
    if (!items?.length) return null;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it?.kind === "permission_request" && it.status === "pending") return it;
    }
    return null;
  }, [conv?.items, pendingPreview]);

  if (isUnpairedRemote) {
    return (
      <div className="orch-inline-approval" data-assignment-id={assignmentId}>
        <span className="orch-inline-approval-copy ell" title={blockerSummary || t("attn.approval")}>
          <Icon name="shield" cls="xs" />
          <span>{blockerSummary || t("attn.approval")}</span>
        </span>
        {api.platform.remoteHosts ? (
          <button
            type="button"
            className="btn xs primary"
            onClick={() =>
              void import("../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api))
            }
          >
            <Icon name="server" cls="xs" />
            <span>{t("orch.crossHost.pairToApprove")}</span>
          </button>
        ) : null}
      </div>
    );
  }

  if (!pendingPerm || !actions.answerChildPermission) return null;

  const opts = pendingPerm.options.slice(0, 3);
  const titleText = pendingPerm.detail
    ? `${pendingPerm.title}: ${pendingPerm.detail}`
    : pendingPerm.title || blockerSummary || t("attn.approval");

  return (
    <div className="orch-inline-approval" data-assignment-id={assignmentId}>
      <span className="orch-inline-approval-copy ell" title={titleText}>
        <Icon name="shield" cls="xs" />
        <span>{titleText}</span>
      </span>
      <span className="orch-inline-approval-btns">
        {opts.map((opt, idx) => {
          const presented = localizePermissionOption(opt, t);
          return (
            <button
              key={opt.id}
              type="button"
              className={`btn xs${opt.kind === "allow_once" || opt.kind === "allow_always" || idx === 0 ? " primary" : " ghost"}`}
              disabled={busyOpt !== null}
              data-tip={presented.hint}
              onClick={async () => {
                setBusyOpt(opt.id);
                try {
                  await actions.answerChildPermission?.(childId, pendingPerm.requestId, opt.id);
                } finally {
                  setBusyOpt(null);
                }
              }}
            >
              {busyOpt === opt.id ? <span className="spin" /> : null}
              <span>{presented.label}</span>
            </button>
          );
        })}
      </span>
    </div>
  );
}

export function DelegationCard({
  items,
  actions,
  fresh,
}: {
  items: ItemOf<"delegation">[];
  actions: ThreadActions;
  fresh: boolean;
}) {
  const t = useT();
  const api = useContext(ShellContext);
  const host = useHostStore();
  const liveAssignments = useVisibleHostTree((s) => s.assignments);
  const reports = useVisibleHostTree((s) => s.reports);
  const workspaces = useVisibleHostTree((s) => s.workspaces);
  const agents = useVisibleHostTree((s) => s.agents);
  const executors = useVisibleHostTree((s) => s.executors);
  const [busyByKey, setBusyByKey] = useState<Record<string, string>>({});
  const [cancellingAll, setCancellingAll] = useState(false);
  const [launchingGraph, setLaunchingGraph] = useState(false);
  const [expandedAll, setExpandedAll] = useState(false);
  const readyExecutors = useMemo(
    () => executors.filter((e) => e.readiness.status === "ready" || e.readiness.status === "partial"),
    [executors],
  );

  // Deduplicate by assignmentId (keeping latest item) so historical retries or re-saves never duplicate rows.
  const deduped: ItemOf<"delegation">[] = [];
  const indexByAsgn = new Map<string, number>();
  for (const item of items) {
    const existingIdx = indexByAsgn.get(item.assignmentId);
    if (existingIdx !== undefined) {
      deduped[existingIdx] = item;
    } else {
      indexByAsgn.set(item.assignmentId, deduped.length);
      deduped.push(item);
    }
  }

  const coordinationId = deduped[0]?.coordinationId ?? "";
  const isBatch = deduped.length >= 2;

  const resolved: ResolvedDelegation[] = deduped.map((item) => {
    const live = liveAssignments?.find((a) => a.id === item.assignmentId);
    const targetAgentId = live?.toAgent?.agentId ?? item.targetAgentId;
    const targetAgent = targetAgentId ? agents.find((a) => a.id === targetAgentId) : undefined;
    const ws = workspaces.find((w) => w.id === (live?.targetWorkspaceId ?? item.targetWorkspaceId));
    const latestReport =
      (live?.latestReportId ? reports?.find((r) => r.id === live.latestReportId) : undefined) ??
      [...(reports ?? [])]
        .reverse()
        .find((r) => r.assignmentId === item.assignmentId || (targetAgentId && r.agentId === targetAgentId));
    const { status, needsAttention, isRunning } = resolveDelegationStatus(item, live, targetAgent);
    const tone = assignmentTone(status);
    const branch =
      live?.pendingCreateWorktree?.branch ?? live?.remoteCreateWorktree?.branch ?? item.branch ?? ws?.branch ?? null;
    const hostName = item.hostName ?? null;
    const scopeText =
      item.scope === "cross-host"
        ? hostName || t("orch.scope.cross-host")
        : item.scope === "sibling-worktree" && branch
          ? branch
          : item.scope === "project-workspace" && ws?.name
            ? ws.name
            : t(`orch.scope.${item.scope}` as "orch.scope.same-workspace");

    const whisper =
      status === "awaiting_approval"
        ? (live?.blockerDetail?.summary ?? live?.reason ?? t("orch.status.awaiting_approval"))
        : status === "awaiting_question"
          ? (live?.blockerDetail?.summary ?? live?.reason ?? t("orch.status.awaiting_question"))
          : (status === "failed" ||
                status === "unknown" ||
                status === "blocked" ||
                status === "partial" ||
                status === "cancelled") &&
              (live?.blockerDetail?.summary || live?.reason)
            ? (live?.blockerDetail?.summary ?? live?.reason ?? null)
            : null;

    const settled = status === "completed" || status === "failed" || status === "cancelled";
    const startedAt = live?.createdAt ?? item.createdAt;
    const endedAt = settled ? (live?.completedAt ?? live?.updatedAt ?? null) : null;
    const model = live?.model ?? item.model ?? targetAgent?.model ?? null;
    const effort = live?.effort ?? item.effort ?? targetAgent?.effort ?? null;
    const modelLabel = model ? (effort ? `${model} · ${effort}` : model) : null;
    const archetype = live?.archetype ?? item.archetype ?? null;
    const routingSource = live?.routingSource ?? item.routingSource ?? null;
    const routingReason = live?.routingReason ?? item.routingReason ?? null;
    const heterogeneousWith = live?.heterogeneousWith ?? item.heterogeneousWith ?? null;
    const degradedReason = live?.degradedReason ?? item.degradedReason ?? null;
    const canCancel =
      status === "running" ||
      status === "queued" ||
      status === "pending_deps" ||
      status === "pending_gate" ||
      status === "blocked" ||
      status === "awaiting_approval" ||
      status === "awaiting_question";

    return {
      item,
      live,
      targetAgentId,
      targetAgent,
      latestReport,
      status,
      tone,
      needsAttention,
      isRunning,
      branch,
      hostName,
      scopeText,
      modelLabel,
      archetype,
      routingSource,
      routingReason,
      heterogeneousWith,
      degradedReason,
      canCancel,
      whisper,
      startedAt,
      endedAt,
    };
  });

  const runRowAction = (assignmentId: string, actionKey: string, fn: (() => void | Promise<void>) | undefined) => {
    if (!fn || busyByKey[assignmentId]) return;
    setBusyByKey((prev) => ({ ...prev, [assignmentId]: actionKey }));
    void Promise.resolve(fn()).finally(() => {
      setBusyByKey((prev) => {
        if (!(assignmentId in prev)) return prev;
        const next = { ...prev };
        delete next[assignmentId];
        return next;
      });
    });
  };

  const renderActions = (row: ResolvedDelegation, batchHasConfirmPrimary = false) => {
    const { item, status, targetAgentId, canCancel } = row;
    const busy = busyByKey[item.assignmentId] ?? null;
    const isConfirmGate = Boolean(row.live?.graphConfirmGate);
    const isUnlaunchedDraft =
      !targetAgentId &&
      !row.live?.toAgent &&
      (status === "pending_gate" || status === "pending_deps" || status === "queued");
    const canReconcile = status === "unknown" || status === "partial";
    const canRetry =
      status === "failed" ||
      status === "cancelled" ||
      status === "unknown" ||
      status === "partial" ||
      status === "blocked";

    return (
      <div className="orch-row-acts">
        {status === "pending_gate" && actions.approveGate ? (
          <button
            type="button"
            className={`btn xs${batchHasConfirmPrimary && isConfirmGate ? "" : " primary"}`}
            disabled={busy !== null}
            aria-busy={busy === "approve" || undefined}
            onClick={() => runRowAction(item.assignmentId, "approve", () => actions.approveGate?.(item.assignmentId))}
          >
            {busy === "approve" ? <span className="spin" /> : <Icon name={isConfirmGate ? "play" : "check"} cls="xs" />}
            <span>{isConfirmGate ? t("orch.runNode") : t("orch.approveGate")}</span>
          </button>
        ) : null}

        {canReconcile && actions.reconcileAssignment ? (
          <button
            type="button"
            className="btn xs primary"
            disabled={busy !== null}
            aria-busy={busy === "reconcile" || undefined}
            onClick={() =>
              runRowAction(item.assignmentId, "reconcile", () => actions.reconcileAssignment?.(item.assignmentId))
            }
          >
            {busy === "reconcile" ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
            <span>{status === "partial" ? t("orch.reconcileConfirm") : t("orch.reconcileTask")}</span>
          </button>
        ) : null}

        {canRetry && actions.retryAssignment ? (
          <>
            <button
              type="button"
              className={`btn xs${status === "failed" || status === "cancelled" ? " primary" : ""}`}
              disabled={busy !== null}
              aria-busy={busy === "retry" || undefined}
              onClick={() =>
                runRowAction(item.assignmentId, "retry", () => actions.retryAssignment?.(item.assignmentId))
              }
            >
              {busy === "retry" ? <span className="spin" /> : <Icon name="reset" cls="xs" />}
              <span>{t("orch.retry")}</span>
            </button>
            {readyExecutors.length >= 2 && api ? (
              <button
                type="button"
                className="btn xs ghost"
                disabled={busy !== null}
                aria-haspopup="menu"
                onClick={(e) => {
                  const anchor = e.currentTarget;
                  api.overlays.menu(
                    anchor,
                    readyExecutors.map((ex) => ({
                      label: ex.name,
                      mark: <ExecMark executor={ex.id} />,
                      checked: ex.id === (row.live?.executor ?? item.executor),
                      run: () =>
                        runRowAction(item.assignmentId, "retry", () =>
                          actions.retryAssignment?.(item.assignmentId, { executor: ex.id }),
                        ),
                    })),
                  );
                }}
              >
                <span>{t("orch.retryWith")}</span>
                <Icon name="down" cls="xs" />
              </button>
            ) : null}
          </>
        ) : null}

        {canCancel && actions.cancelAssignment ? (
          <>
            <button
              type="button"
              className="btn xs ghost orch-cancel-btn"
              disabled={busy !== null}
              aria-busy={busy === "cancel" || undefined}
              onClick={() =>
                runRowAction(item.assignmentId, "cancel", () => actions.cancelAssignment?.(item.assignmentId))
              }
            >
              {busy === "cancel" ? (
                <span className="spin" />
              ) : (
                <Icon name={isUnlaunchedDraft ? "x" : "stop"} cls="xs" />
              )}
              <span>{isUnlaunchedDraft ? t("orch.removeTask") : t("orch.cancelTask")}</span>
            </button>
            {!isUnlaunchedDraft &&
            liveAssignments?.some(
              (other) =>
                other.id !== item.assignmentId &&
                other.coordinationId === item.coordinationId &&
                other.dependsOn.includes(item.assignmentId) &&
                other.status !== "completed" &&
                other.status !== "failed" &&
                other.status !== "cancelled",
            ) ? (
              <button
                type="button"
                className="btn xs ghost orch-cancel-btn"
                disabled={busy !== null}
                onClick={() =>
                  runRowAction(item.assignmentId, "cancel", () =>
                    actions.cancelAssignment?.(item.assignmentId, { cascade: true }),
                  )
                }
              >
                <span>{t("orch.cancelCascade")}</span>
              </button>
            ) : null}
          </>
        ) : null}

        {item.scope === "sibling-worktree" &&
        actions.compareWorktree &&
        actions.agent.workspaceId !== item.targetWorkspaceId ? (
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => actions.compareWorktree?.(actions.agent.workspaceId, item.targetWorkspaceId)}
          >
            <Icon name="compare" cls="xs" />
            <span>{t("orch.inline.compareDiff")}</span>
          </button>
        ) : null}

        {item.scope === "sibling-worktree" &&
        (status === "completed" || status === "partial") &&
        actions.openWorktreeDelivery ? (
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => actions.openWorktreeDelivery?.(item.targetWorkspaceId)}
          >
            <Icon name="commit" cls="xs" />
            <span>{t("orch.inline.deliver")}</span>
          </button>
        ) : null}

        {targetAgentId && actions.openAgent ? (
          <button
            type="button"
            className={`btn xs${status === "awaiting_approval" || status === "awaiting_question" ? " primary" : ""}`}
            onPointerDown={() => {
              void host.loadConversation(targetAgentId, { silent: true, prefetch: true });
              host.warmAgent?.(targetAgentId);
            }}
            onClick={() => actions.openAgent?.(targetAgentId)}
          >
            <span>{t("orch.openAgent")}</span>
            <Icon name="arrowR" cls="xs" />
          </button>
        ) : null}
      </div>
    );
  };

  const renderMetaSubtitle = (row: ResolvedDelegation) => {
    const { item, scopeText, modelLabel, archetype, routingSource, routingReason, heterogeneousWith, degradedReason } =
      row;
    const scopeIcon =
      item.scope === "cross-host"
        ? "server"
        : item.scope === "sibling-worktree"
          ? "branch"
          : item.scope === "project-workspace"
            ? "folder"
            : "work";
    const routingTip =
      routingSource && routingReason
        ? t("orch.card.routingTip", { source: routingSourceLabel(t, routingSource), reason: routingReason })
        : undefined;
    const detailParts = [
      archetype ? archetypeLabel(t, archetype) : null,
      heterogeneousWith ? t("orch.card.heterogeneous", { role: heterogeneousWith }) : null,
      routingTip ?? null,
    ].filter((part): part is string => Boolean(part));
    const metaTitle = detailParts.length > 0 ? detailParts.join(" · ") : undefined;

    return (
      <div className="orch-meta-line" title={metaTitle}>
        {item.profile ? (
          <>
            <span className="orch-meta-item mono">{item.profile}</span>
            <span className="orch-meta-sep" aria-hidden="true">
              ·
            </span>
          </>
        ) : null}
        <span className="orch-meta-item orch-meta-scope">
          <Icon name={scopeIcon} cls="xs" />
          <span>{scopeText}</span>
        </span>
        {modelLabel ? (
          <>
            <span className="orch-meta-sep" aria-hidden="true">
              ·
            </span>
            <span className="orch-meta-item mono">{modelLabel}</span>
          </>
        ) : null}
        {degradedReason ? (
          <span className="orch-pill is-warn orch-degraded-pill" title={degradedReason}>
            <Icon name="info" cls="xs" />
            <span>{t("orch.card.degradedShort")}</span>
          </span>
        ) : null}
      </div>
    );
  };

  // Single delegated task: unified concentric 1-surface layout (no nested double box).
  if (!isBatch && resolved[0]) {
    const row = resolved[0];
    const { item, targetAgentId, status, tone, isRunning, whisper, startedAt, endedAt } = row;
    const isUnpairedRemote = row.item.scope === "cross-host" && !row.targetAgent;

    return (
      <section
        className="orch-card orch-deleg is-single"
        data-tone={tone}
        data-fresh={fresh ? "true" : undefined}
        aria-label={t("orch.delegation")}
      >
        <header className="orch-head">
          <span className={`orch-exec-tile is-${tone}`} aria-hidden="true">
            <ExecLogo executor={item.executor} />
            <span className={`orch-corner-dot is-${tone}${isRunning ? " is-pulse" : ""}`} />
          </span>
          <div className="orch-head-copy">
            <div className="orch-title-row">
              {targetAgentId && actions.openAgent ? (
                <button type="button" className="orch-title-link" onClick={() => actions.openAgent?.(targetAgentId)}>
                  {item.title}
                </button>
              ) : (
                <strong>{item.title}</strong>
              )}
              <span className={`orch-pill is-${tone}`}>
                {isRunning ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
                {status === "pending_gate" && row.live?.graphConfirmGate
                  ? t("orch.status.awaitingConfirm")
                  : assignmentStatusLabel(t, status)}
              </span>
              <DeliverableBadge
                deliverable={row.live?.deliverable ?? item.deliverable ?? row.latestReport?.deliverable}
              />
              <DelegationElapsed startedAt={startedAt} endedAt={endedAt} running={isRunning} />
            </div>
            {renderMetaSubtitle(row)}
          </div>
          {coordinationId && actions.openGraph ? (
            <button
              type="button"
              className="btn xs ghost orch-graph-btn"
              onClick={() => actions.openGraph?.(coordinationId)}
            >
              <Icon name="diagram" cls="xs" />
              <span>{t("orch.openGraph")}</span>
            </button>
          ) : null}
        </header>

        {whisper ? (
          <div className={`orch-whisper is-${tone}`} title={whisper}>
            <Icon
              name={tone === "err" ? "info" : tone === "att" ? "shield" : tone === "ok" ? "check" : "info"}
              cls="xs"
            />
            <span>{whisper}</span>
          </div>
        ) : (
          <SubagentLiveWhisper
            childId={targetAgentId}
            running={isRunning}
            tone={tone}
            summary={row.latestReport?.summary ?? null}
            variant="single"
          />
        )}

        {(targetAgentId || isUnpairedRemote) && status === "awaiting_approval" ? (
          <DelegationInlineApproval
            childId={targetAgentId ?? ""}
            assignmentId={item.assignmentId}
            blockerSummary={row.live?.blockerDetail?.summary ?? row.live?.reason ?? null}
            isUnpairedRemote={isUnpairedRemote}
            actions={actions}
          />
        ) : null}

        {targetAgentId && !isUnpairedRemote && status === "awaiting_question" ? (
          <DelegationInlineQuestion
            childId={targetAgentId}
            assignmentId={item.assignmentId}
            blockerSummary={row.live?.blockerDetail?.summary ?? row.live?.reason ?? null}
            actions={actions}
          />
        ) : null}

        <footer className="orch-single-foot">{renderActions(row)}</footer>
      </section>
    );
  }

  // Parallel batch (`2+` tasks): summary header + concentric segmented progress rail + crisp task rows.
  const total = resolved.length;
  const doneCount = resolved.filter((r) => r.status === "completed").length;
  const runningCount = resolved.filter((r) => r.isRunning).length;
  const failedCount = resolved.filter((r) => r.status === "failed").length;
  const attnCount = resolved.filter((r) => r.needsAttention && !r.live?.graphConfirmGate).length;
  const allDone = total > 0 && doneCount === total;
  const batchTone: CardTone = allDone
    ? "ok"
    : failedCount > 0
      ? "err"
      : attnCount > 0
        ? "att"
        : runningCount > 0
          ? "run"
          : "muted";
  const progressTone: CardTone = allDone
    ? "ok"
    : failedCount > 0
      ? "err"
      : runningCount > 0
        ? "run"
        : doneCount > 0
          ? "ok"
          : "muted";

  const visibleRows =
    expandedAll || resolved.length <= MAX_VISIBLE_BATCH_ROWS ? resolved : resolved.slice(0, MAX_VISIBLE_BATCH_ROWS);
  const hiddenCount = resolved.length - visibleRows.length;
  const cancellableRows = resolved.filter((r) => r.canCancel);
  const confirmGateRows = resolved.filter((r) => r.status === "pending_gate" && r.live?.graphConfirmGate);
  const pendingGateRows = resolved.filter((r) => r.status === "pending_gate");
  const hasBatchLaunchGraph =
    Boolean(coordinationId && actions.launchGraph) && (confirmGateRows.length > 0 || pendingGateRows.length >= 2);

  const handleLaunchGraph = () => {
    if (!coordinationId || !actions.launchGraph || launchingGraph) return;
    setLaunchingGraph(true);
    void Promise.resolve(actions.launchGraph(coordinationId)).finally(() => setLaunchingGraph(false));
  };

  const handleCancelAll = () => {
    if (!actions.cancelAssignment || cancellingAll || cancellableRows.length === 0) return;
    setCancellingAll(true);
    void Promise.allSettled(
      cancellableRows.map((row) => Promise.resolve(actions.cancelAssignment?.(row.item.assignmentId))),
    ).finally(() => setCancellingAll(false));
  };

  return (
    <section
      className="orch-card orch-deleg is-batch"
      data-tone={batchTone}
      data-fresh={fresh ? "true" : undefined}
      aria-label={t("orch.parallelBatch", { n: total })}
    >
      <header className="orch-head">
        <span className={`orch-tile is-${batchTone}`} aria-hidden="true">
          <Icon name="diagram" cls="sm" />
        </span>
        <div className="orch-head-copy">
          <div className="orch-title-row">
            <strong>{t("orch.parallelBatch", { n: total })}</strong>
            <span className={`orch-pill is-${progressTone}`}>
              {t("orch.parallelProgress", { done: doneCount, total })}
            </span>
            {runningCount > 0 ? (
              <span className="orch-pill is-run">
                <span className="orch-dot-pulse" aria-hidden="true" />
                {t("orch.parallelRunning", { n: runningCount })}
              </span>
            ) : null}
            {attnCount > 0 ? (
              <span className="orch-pill is-att">{t("orch.parallelAttention", { n: attnCount })}</span>
            ) : null}
            {failedCount > 0 ? (
              <span className="orch-pill is-err">{t("orch.parallelFailed", { n: failedCount })}</span>
            ) : null}
          </div>
          {total > 0 ? (
            <div className="orch-progress-track" aria-hidden="true">
              {doneCount > 0 ? <span className="orch-progress-seg is-ok" style={{ flexGrow: doneCount }} /> : null}
              {runningCount > 0 ? (
                <span className="orch-progress-seg is-run" style={{ flexGrow: runningCount }} />
              ) : null}
              {attnCount > 0 ? <span className="orch-progress-seg is-att" style={{ flexGrow: attnCount }} /> : null}
              {failedCount > 0 ? <span className="orch-progress-seg is-err" style={{ flexGrow: failedCount }} /> : null}
              {total - doneCount - runningCount - attnCount - failedCount > 0 ? (
                <span
                  className="orch-progress-seg is-muted"
                  style={{ flexGrow: Math.max(0, total - doneCount - runningCount - attnCount - failedCount) }}
                />
              ) : null}
            </div>
          ) : null}
        </div>
        {hasBatchLaunchGraph ||
        (cancellableRows.length >= 2 && actions.cancelAssignment) ||
        (coordinationId && actions.openGraph) ? (
          <div className="orch-head-acts">
            {hasBatchLaunchGraph ? (
              <button
                type="button"
                className="btn xs primary"
                disabled={launchingGraph}
                aria-busy={launchingGraph || undefined}
                onClick={handleLaunchGraph}
              >
                {launchingGraph ? <span className="spin" /> : <Icon name="play" cls="xs" />}
                <span>
                  {confirmGateRows.length > 0
                    ? t("orch.confirmAndRun")
                    : t("orch.confirmAndRunCount", { n: pendingGateRows.length })}
                </span>
              </button>
            ) : null}
            {cancellableRows.length >= 2 && actions.cancelAssignment ? (
              <button
                type="button"
                className="btn xs ghost orch-cancel-btn"
                disabled={cancellingAll}
                aria-busy={cancellingAll || undefined}
                onClick={handleCancelAll}
              >
                {cancellingAll ? <span className="spin" /> : <Icon name="stop" cls="xs" />}
                <span>{t("orch.cancelAll")}</span>
              </button>
            ) : null}
            {coordinationId && actions.openGraph ? (
              <button
                type="button"
                className="btn xs ghost orch-graph-btn"
                onClick={() => actions.openGraph?.(coordinationId)}
              >
                <Icon name="diagram" cls="xs" />
                <span>{confirmGateRows.length > 0 ? t("orch.reviewGraph") : t("orch.openGraph")}</span>
              </button>
            ) : null}
          </div>
        ) : null}
      </header>

      <div className="orch-deleg-list">
        {visibleRows.map((row) => {
          const { item, targetAgentId, status, tone, isRunning, whisper, startedAt, endedAt } = row;
          const isConfirmGateRow = status === "pending_gate" && Boolean(row.live?.graphConfirmGate);
          const rowTone = isConfirmGateRow ? "muted" : tone;
          const isUnpairedRemote = row.item.scope === "cross-host" && !row.targetAgent;
          return (
            <div key={item.assignmentId} className="orch-deleg-row" data-tone={rowTone}>
              <span className="orch-exec-dot" aria-hidden="true">
                <ExecLogo executor={item.executor} />
                <span className={`orch-corner-dot is-${rowTone}${isRunning ? " is-pulse" : ""}`} />
              </span>
              <div className="orch-deleg-main">
                <div className="orch-deleg-top">
                  {targetAgentId && actions.openAgent ? (
                    <button
                      type="button"
                      className="orch-deleg-title is-link"
                      onClick={() => actions.openAgent?.(targetAgentId)}
                    >
                      {item.title}
                    </button>
                  ) : (
                    <span className="orch-deleg-title">{item.title}</span>
                  )}
                  <span className={`orch-pill is-${rowTone}`}>
                    {isRunning ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
                    {isConfirmGateRow ? t("orch.status.awaitingConfirm") : assignmentStatusLabel(t, status)}
                  </span>
                  <DeliverableBadge
                    deliverable={row.live?.deliverable ?? item.deliverable ?? row.latestReport?.deliverable}
                  />
                  <DelegationElapsed startedAt={startedAt} endedAt={endedAt} running={isRunning} />
                </div>
                {renderMetaSubtitle(row)}
                {whisper ? (
                  <p className={`orch-row-whisper is-${tone}`} title={whisper}>
                    {whisper}
                  </p>
                ) : (
                  <SubagentLiveWhisper
                    childId={targetAgentId}
                    running={isRunning}
                    tone={tone}
                    summary={row.latestReport?.summary ?? null}
                    variant="batch"
                  />
                )}
                {(targetAgentId || isUnpairedRemote) && status === "awaiting_approval" ? (
                  <DelegationInlineApproval
                    childId={targetAgentId ?? ""}
                    assignmentId={item.assignmentId}
                    blockerSummary={row.live?.blockerDetail?.summary ?? row.live?.reason ?? null}
                    isUnpairedRemote={isUnpairedRemote}
                    actions={actions}
                  />
                ) : null}
                {targetAgentId && !isUnpairedRemote && status === "awaiting_question" ? (
                  <DelegationInlineQuestion
                    childId={targetAgentId}
                    assignmentId={item.assignmentId}
                    blockerSummary={row.live?.blockerDetail?.summary ?? row.live?.reason ?? null}
                    actions={actions}
                  />
                ) : null}
              </div>
              {renderActions(row, hasBatchLaunchGraph)}
            </div>
          );
        })}
      </div>

      {resolved.length > MAX_VISIBLE_BATCH_ROWS ? (
        <button
          type="button"
          className="orch-fold-btn orch-more-btn"
          aria-expanded={expandedAll}
          onClick={() => setExpandedAll((v) => !v)}
        >
          <Icon name="chev" cls={`chv xs${expandedAll ? " open" : ""}`} />
          <span>{expandedAll ? t("orch.showLessTasks") : t("orch.showMoreTasks", { n: hiddenCount })}</span>
        </button>
      ) : null}
    </section>
  );
}

export function AgentReportCard({
  item,
  actions,
  fresh,
}: {
  item: ItemOf<"agent_report">;
  actions: ThreadActions;
  fresh: boolean;
}) {
  const t = useT();
  const liveAssignments = useVisibleHostTree((s) => s.assignments);
  const agents = useVisibleHostTree((s) => s.agents);
  const workspaces = useVisibleHostTree((s) => s.workspaces);
  const [findingsOpen, setFindingsOpen] = useState(
    item.findings.some((f) => f.severity === "blocker" || f.severity === "error"),
  );
  const [busyAct, setBusyAct] = useState<string | null>(null);

  const assignment = item.assignmentId ? liveAssignments?.find((a) => a.id === item.assignmentId) : undefined;
  const deliverable = item.deliverable ?? assignment?.deliverable ?? null;
  const sourceAgentId = assignment?.toAgent?.agentId ?? null;
  const sourceAgent = sourceAgentId ? agents.find((a) => a.id === sourceAgentId) : undefined;
  const sourceWs = sourceAgent ? workspaces.find((w) => w.id === sourceAgent.workspaceId) : undefined;
  const sourceTitle = assignment?.title ?? sourceAgent?.title ?? null;

  const tone: CardTone =
    item.status === "done" ? "ok" : item.status === "partial" ? "att" : item.status === "blocked" ? "att" : "err";
  const severeCount = item.findings.filter((f) => f.severity === "blocker" || f.severity === "error").length;

  return (
    <section
      className="orch-card orch-report"
      data-tone={tone}
      data-fresh={fresh ? "true" : undefined}
      aria-label={t("orch.report")}
    >
      <header className="orch-head">
        <span className={`orch-tile is-${tone}`} aria-hidden="true">
          <Icon name={item.status === "done" ? "checks" : item.status === "failed" ? "x" : "info"} cls="sm" />
        </span>
        <div className="orch-head-copy">
          <div className="orch-title-row">
            <strong>{t("orch.report")}</strong>
            <span className={`orch-pill is-${tone}`}>{t(`orch.report.${item.status}` as "orch.report.done")}</span>
            <DeliverableBadge deliverable={deliverable} />
            {sourceTitle ? (
              sourceAgentId && actions.openAgent ? (
                <button type="button" className="orch-chip is-btn" onClick={() => actions.openAgent?.(sourceAgentId)}>
                  {sourceAgent ? (
                    <span className="orch-chip-logo" aria-hidden="true">
                      <ExecLogo executor={sourceAgent.executor} />
                    </span>
                  ) : null}
                  <span>{t("orch.reportFrom", { title: sourceTitle })}</span>
                </button>
              ) : (
                <span className="orch-chip">{t("orch.reportFrom", { title: sourceTitle })}</span>
              )
            ) : null}
          </div>
          <p className="orch-summary">{item.summary}</p>
        </div>
      </header>

      {item.findings.length > 0 ? (
        <div className="orch-findings-wrap">
          <button
            type="button"
            className="orch-fold-btn"
            aria-expanded={findingsOpen}
            onClick={() => setFindingsOpen((v) => !v)}
          >
            <Icon name="chev" cls={`chv xs${findingsOpen ? " open" : ""}`} />
            <span>{t("orch.findings", { n: item.findings.length })}</span>
            {severeCount > 0 ? <span className="orch-sev is-error">{severeCount}</span> : null}
          </button>
          <Collapsible open={findingsOpen}>
            <ul className="orch-findings">
              {withUniqueKeys(
                item.findings,
                (f) => `${f.severity}:${f.title}:${f.location ?? ""}:${f.detail ?? ""}`,
              ).map(({ key: findingKey, value: f }) => (
                <li key={findingKey} className={`orch-finding is-${f.severity}`}>
                  <span className={`orch-sev is-${f.severity}`}>{f.severity}</span>
                  <div className="orch-finding-copy">
                    <b>{f.title}</b>
                    {f.detail ? <span>{f.detail}</span> : null}
                    {f.location ? (
                      <button
                        type="button"
                        className="orch-loc mono"
                        onClick={() => {
                          if (!f.location) return;
                          const { path, line, col, endLine } = parseLocation(f.location);
                          const reportWsId =
                            sourceAgent?.workspaceId && sourceAgent.workspaceId !== actions.agent.workspaceId
                              ? sourceAgent.workspaceId
                              : undefined;
                          const opts =
                            reportWsId || col !== undefined || endLine !== undefined
                              ? {
                                  ...(reportWsId ? { workspaceId: reportWsId } : {}),
                                  ...(col !== undefined ? { col } : {}),
                                  ...(endLine !== undefined ? { endLine } : {}),
                                }
                              : undefined;
                          if (opts) actions.openFile(path, line, opts);
                          else actions.openFile(path, line);
                        }}
                      >
                        {f.location}
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </Collapsible>
        </div>
      ) : null}

      {item.artifacts.length > 0 ? (
        <div className="orch-artifacts">
          {withUniqueKeys(item.artifacts, (art) => `${art.kind}:${art.ref}:${art.label}`).map(
            ({ key: artKey, value: art }) => (
              <button
                key={artKey}
                type="button"
                className="orch-artifact-pill"
                onClick={() => {
                  const reportWsId =
                    sourceAgent?.workspaceId && sourceAgent.workspaceId !== actions.agent.workspaceId
                      ? sourceAgent.workspaceId
                      : undefined;
                  if (art.kind === "file") {
                    const { path, line, col, endLine } = parseLocation(art.ref);
                    const opts =
                      reportWsId || col !== undefined || endLine !== undefined
                        ? {
                            ...(reportWsId ? { workspaceId: reportWsId } : {}),
                            ...(col !== undefined ? { col } : {}),
                            ...(endLine !== undefined ? { endLine } : {}),
                          }
                        : undefined;
                    if (opts) actions.openFile(path, line, opts);
                    else actions.openFile(path, line);
                  } else if (art.kind === "diff") {
                    if (reportWsId) actions.openDiff(art.ref, reportWsId);
                    else actions.openDiff(art.ref);
                  } else if (art.kind === "branch") {
                    const matchedWs =
                      workspaces.find((w) => w.id === art.ref) ??
                      workspaces.find(
                        (w) => !w.archived && w.branch === art.ref && (!sourceWs || w.projectId === sourceWs.projectId),
                      ) ??
                      workspaces.find((w) => !w.archived && w.branch === art.ref);
                    const targetWsId = matchedWs?.id ?? sourceAgent?.workspaceId;
                    if (targetWsId) actions.openWorkspace?.(targetWsId);
                  } else if (art.kind === "command") {
                    actions.copy(art.ref);
                  } else if (art.kind === "link") actions.onLink(art.ref);
                }}
              >
                <Icon
                  name={
                    art.kind === "file"
                      ? "file"
                      : art.kind === "diff"
                        ? "commit"
                        : art.kind === "branch"
                          ? "branch"
                          : art.kind === "command"
                            ? "term"
                            : "link"
                  }
                  cls="xs"
                />
                <span>{art.label}</span>
              </button>
            ),
          )}
        </div>
      ) : null}

      {item.nextAction ? (
        <div className="orch-next">
          <Icon name="arrowR" cls="xs" />
          <span>
            <b>{t("orch.nextActionLabel")}</b>
            {item.nextAction}
          </span>
        </div>
      ) : null}

      {item.assignmentId &&
      ((item.status === "partial" && actions.reconcileAssignment) ||
        (item.status !== "done" && actions.retryAssignment) ||
        (assignment?.scope === "sibling-worktree" &&
          (item.status === "done" || item.status === "partial") &&
          actions.openWorktreeDelivery)) ? (
        <footer className="orch-single-foot">
          <div className="orch-row-acts">
            {item.status === "partial" && actions.reconcileAssignment ? (
              <button
                type="button"
                className="btn xs primary"
                disabled={busyAct !== null}
                onClick={() => {
                  const id = item.assignmentId;
                  if (!id) return;
                  setBusyAct("reconcile");
                  void Promise.resolve(actions.reconcileAssignment?.(id)).finally(() => setBusyAct(null));
                }}
              >
                {busyAct === "reconcile" ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                <span>{t("orch.reconcileConfirm")}</span>
              </button>
            ) : null}
            {item.status !== "done" && actions.retryAssignment ? (
              <button
                type="button"
                className={`btn xs${item.status === "failed" ? " primary" : ""}`}
                disabled={busyAct !== null}
                onClick={() => {
                  const id = item.assignmentId;
                  if (!id) return;
                  setBusyAct("retry");
                  void Promise.resolve(actions.retryAssignment?.(id)).finally(() => setBusyAct(null));
                }}
              >
                {busyAct === "retry" ? <span className="spin" /> : <Icon name="reset" cls="xs" />}
                <span>{t("orch.retry")}</span>
              </button>
            ) : null}
            {assignment?.scope === "sibling-worktree" &&
            (item.status === "done" || item.status === "partial") &&
            actions.openWorktreeDelivery ? (
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => actions.openWorktreeDelivery?.(assignment.targetWorkspaceId)}
              >
                <Icon name="commit" cls="xs" />
                <span>{t("orch.inline.deliver")}</span>
              </button>
            ) : null}
          </div>
        </footer>
      ) : null}
    </section>
  );
}

export function CrossQuestionCard({
  item,
  actions,
  fresh,
}: {
  item: ItemOf<"cross_question">;
  actions: ThreadActions;
  fresh: boolean;
}) {
  const t = useT();
  const agents = useVisibleHostTree((s) => s.agents);
  const liveQuestion = useVisibleHostTree((s) => s.crossQuestions?.find((q) => q.id === item.questionId));
  const status = liveQuestion?.status ?? item.status;
  const replyText = liveQuestion?.reply ?? item.reply;
  const fromAgent = agents.find((a) => a.id === item.fromAgentId);
  const toAgent = agents.find((a) => a.id === item.toAgentId);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  const sendReply = async (text: string) => {
    const clean = text.trim();
    if (!clean || busy || !actions.replyCrossQuestion) return;
    setBusy(true);
    try {
      const ok = await actions.replyCrossQuestion(item.questionId, clean);
      if (ok !== false) setDraft("");
    } finally {
      setBusy(false);
    }
  };

  const open = status === "open";
  return (
    <section
      className={`orch-card orch-question${open ? " is-open" : " is-answered"}`}
      data-tone={open ? "att" : "ok"}
      data-fresh={fresh ? "true" : undefined}
      aria-label={t("orch.crossQuestion")}
    >
      <header className="orch-head">
        <span className={`orch-tile is-${open ? "att" : "ok"}`} aria-hidden="true">
          <Icon name={open ? "comment" : "check"} cls="sm" />
        </span>
        <div className="orch-head-copy">
          <div className="orch-title-row">
            <strong>{t("orch.crossQuestion")}</strong>
            <span className={`orch-pill is-${open ? "att" : "ok"}`}>
              {t(open ? "orch.questionOpen" : "orch.questionAnswered")}
            </span>
            <span className="orch-q-route">
              <EntityIdChip
                icon="agent"
                executor={fromAgent?.executor}
                label={fromAgent?.title ?? shortenIdentifier(unscopeIdentifier(item.fromAgentId), 14)}
                rawId={unscopeIdentifier(item.fromAgentId)}
                onClick={fromAgent && actions.openAgent ? () => actions.openAgent?.(fromAgent.id) : undefined}
              />
              <span aria-hidden="true"> → </span>
              <EntityIdChip
                icon="agent"
                executor={toAgent?.executor}
                label={toAgent?.title ?? shortenIdentifier(unscopeIdentifier(item.toAgentId), 14)}
                rawId={unscopeIdentifier(item.toAgentId)}
                onClick={toAgent && actions.openAgent ? () => actions.openAgent?.(toAgent.id) : undefined}
              />
            </span>
          </div>
          <p className="orch-summary">{item.question}</p>
        </div>
      </header>

      {open && actions.replyCrossQuestion ? (
        <div className="orch-q-reply">
          {item.options.length > 0 ? (
            <div className="orch-q-opts">
              {item.options.map((opt) => (
                <button key={opt} type="button" className="btn xs" disabled={busy} onClick={() => void sendReply(opt)}>
                  {opt}
                </button>
              ))}
            </div>
          ) : null}
          <form
            className="orch-q-form"
            onSubmit={(e) => {
              e.preventDefault();
              void sendReply(draft);
            }}
          >
            <input
              type="text"
              className="input orch-q-input"
              placeholder={t("orch.replyPlaceholder")}
              value={draft}
              disabled={busy}
              onChange={(e) => setDraft(e.target.value)}
            />
            <button type="submit" className="btn sm primary" disabled={busy || !draft.trim()}>
              {busy ? <span className="spin" /> : <Icon name="reply" cls="xs" />}
              <span>{t("orch.replySend")}</span>
            </button>
          </form>
        </div>
      ) : replyText ? (
        <div className="orch-q-answer">
          <Icon name="reply" cls="xs" />
          <span>{replyText}</span>
        </div>
      ) : null}
    </section>
  );
}

export function WorktreeOpCard({
  item,
  actions,
  fresh,
}: {
  item: ItemOf<"worktree_op">;
  actions: ThreadActions;
  fresh: boolean;
}) {
  const t = useT();
  const liveOp = useVisibleHostTree((s) => s.worktreeOps?.find((op) => op.id === item.operationId));
  const status = liveOp?.status ?? item.status;
  const [busy, setBusy] = useState(false);

  const isUnknown = status === "unknown";
  const hasConflicts = item.conflictedFiles.length > 0;
  const tone: CardTone = isUnknown
    ? "att"
    : status === "failed" || hasConflicts
      ? "err"
      : status === "completed" || status === "reconciled"
        ? "ok"
        : "run";

  const opLabelKey =
    item.opKind === "workspace_create"
      ? "orch.worktreeOp.create"
      : (`orch.worktreeOp.${item.opKind}` as "orch.worktreeOp.create");
  const opIcon =
    item.opKind === "transfer" ? "fwd" : item.opKind === "push" ? "arrowUp" : item.opKind === "pr" ? "link" : "branch";

  const compactTargetPath = formatWorkspacePath(item.targetPath) || item.targetPath;
  const detailParts: string[] = [];
  if (item.carryChanges === "move") detailParts.push(t("wt.carry.move"));
  else if (item.carryChanges === "copy") detailParts.push(t("wt.carry.copy"));
  if (item.copiedFiles && item.copiedFiles.length > 0) {
    detailParts.push(t("wt.bootstrap.copied", { files: item.copiedFiles.join(", ") }));
  } else if (item.bootstrapStatus === "needs_trust") {
    detailParts.push(t("wt.bootstrap.needsTrust"));
  } else if (item.bootstrapStatus === "running") {
    detailParts.push(t("wt.bootstrap.running"));
  }
  const messageTrimmed = item.message?.trim() ?? "";
  const showMessage =
    isUnknown ||
    (Boolean(item.message) &&
      messageTrimmed !== item.targetPath.trim() &&
      !(item.opKind === "transfer" && /^Transferred to /i.test(messageTrimmed)));

  return (
    <section
      className={`orch-card orch-wt${isUnknown ? " is-unknown" : ""}`}
      data-tone={tone}
      data-fresh={fresh ? "true" : undefined}
      aria-label={t("orch.worktreeOp")}
    >
      <header className="orch-head">
        <span className={`orch-tile is-${tone}`} aria-hidden="true">
          <Icon name={opIcon} cls="sm" />
        </span>
        <div className="orch-head-copy">
          <div className="orch-title-row">
            <strong>{isUnknown ? t("orch.worktreeUnknownTitle") : t(opLabelKey)}</strong>
            <span className={`orch-pill is-${tone}`}>
              {hasConflicts
                ? t("orch.worktreeConflicts", { n: item.conflictedFiles.length })
                : status === "completed" || status === "reconciled"
                  ? t("orch.status.completed")
                  : status === "unknown"
                    ? t("orch.status.unknown")
                    : status === "failed"
                      ? t("orch.status.failed")
                      : t("orch.status.running")}
            </span>
            {item.branch ? (
              <span className="orch-chip mono">
                <Icon name="branch" cls="xs" />
                <span>{item.branch}</span>
              </span>
            ) : null}
          </div>
          {showMessage ? (
            <p className="orch-summary">{isUnknown ? t("orch.worktreeUnknownBody") : item.message}</p>
          ) : null}
          <div className="orch-wt-subline">
            <span className="orch-wt-path mono ell" title={item.targetPath}>
              {compactTargetPath}
            </span>
            {detailParts.length > 0 ? <span className="orch-wt-detail">{detailParts.join(" · ")}</span> : null}
          </div>
          {isUnknown || item.bootstrapCommand ? (
            <div className="orch-wt-meta mono">
              {isUnknown ? (
                <EntityIdChip
                  icon="worktree"
                  label={shortenIdentifier(unscopeIdentifier(item.operationId), 14)}
                  rawId={unscopeIdentifier(item.operationId)}
                  copyable
                />
              ) : null}
              {item.bootstrapCommand ? <span>setup={item.bootstrapCommand}</span> : null}
            </div>
          ) : null}
        </div>
      </header>

      {hasConflicts ? (
        <div className="orch-artifacts">
          {item.conflictedFiles.map((file) => (
            <button
              key={file}
              type="button"
              className="orch-artifact-pill is-err"
              onClick={() =>
                item.targetWorkspaceId ? actions.openDiff(file, item.targetWorkspaceId) : actions.openDiff(file)
              }
            >
              <Icon name="commit" cls="xs" />
              <span className="mono">{file}</span>
            </button>
          ))}
        </div>
      ) : null}

      {isUnknown ||
      (item.bootstrapStatus === "needs_trust" &&
        item.targetWorkspaceId &&
        item.bootstrapCommand &&
        item.bootstrapChecksum &&
        actions.trustBootstrap) ||
      (item.targetWorkspaceId && actions.openWorkspace) ||
      (item.targetAgentId && actions.openAgent) ||
      item.prUrl ? (
        <div className="orch-wt-acts">
          {item.bootstrapStatus === "needs_trust" &&
          item.targetWorkspaceId &&
          item.bootstrapCommand &&
          item.bootstrapChecksum &&
          actions.trustBootstrap
            ? (() => {
                const targetWsId = item.targetWorkspaceId;
                const bootstrapCmd = item.bootstrapCommand;
                const bootstrapSum = item.bootstrapChecksum;
                return (
                  <button
                    type="button"
                    className="btn xs primary"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await actions.trustBootstrap?.(targetWsId, bootstrapCmd, bootstrapSum);
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    {busy ? <span className="spin" /> : <Icon name="shield" cls="xs" />}
                    <span>{t("wt.bootstrap.trustAndRun")}</span>
                  </button>
                );
              })()
            : null}
          {isUnknown && actions.reconcileWorktreeOp ? (
            <button
              type="button"
              className="btn sm primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await actions.reconcileWorktreeOp?.(item.operationId);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
              <span>{t("orch.reconcile")}</span>
            </button>
          ) : null}
          {item.targetAgentId && actions.openAgent
            ? (() => {
                const targetAgentId = item.targetAgentId;
                return (
                  <button type="button" className="btn xs primary" onClick={() => actions.openAgent?.(targetAgentId)}>
                    <Icon name="fwd" cls="xs" />
                    <span>{t("orch.worktreeOp.openTargetAgent")}</span>
                  </button>
                );
              })()
            : null}
          {item.prUrl
            ? (() => {
                const prUrl = item.prUrl;
                return (
                  <button type="button" className="btn xs" onClick={() => actions.onLink(prUrl)}>
                    <Icon name="externalLink" cls="xs" />
                    <span>
                      {item.prNumber != null
                        ? t("orch.worktreeOp.openPr", { n: item.prNumber })
                        : t("orch.worktreeOp.openPrGeneric")}
                    </span>
                  </button>
                );
              })()
            : null}
          {item.targetWorkspaceId && actions.openWorkspace
            ? (() => {
                const targetWorkspaceId = item.targetWorkspaceId;
                return (
                  <button type="button" className="btn xs" onClick={() => actions.openWorkspace?.(targetWorkspaceId)}>
                    <Icon name="folder" cls="xs" />
                    <span>{t("wt.wizard.openHere")}</span>
                  </button>
                );
              })()
            : null}
        </div>
      ) : null}
    </section>
  );
}

function subagentTone(status: ItemOf<"subagent">["status"]): CardTone {
  return status === "completed" ? "ok" : status === "running" ? "run" : status === "failed" ? "err" : "muted";
}

function subagentStatusLabel(t: ReturnType<typeof useT>, status: ItemOf<"subagent">["status"]): string {
  return status === "running"
    ? t("orch.subagent.running")
    : status === "completed"
      ? t("orch.subagent.completed")
      : status === "failed"
        ? t("orch.subagent.failed")
        : t("orch.subagent.interrupted");
}

function effectiveSubagentStatus(
  item: ItemOf<"subagent">,
  live: { state: string } | undefined,
): ItemOf<"subagent">["status"] {
  if (!live) return item.status;
  if (live.state === "running" || live.state === "waiting" || live.state === "pending") return "running";
  if (live.state === "failed") return "failed";
  if (live.state === "interrupted") return "interrupted";
  if (live.state === "done" || live.state === "idle") {
    return item.status === "running" ? "completed" : item.status;
  }
  return item.status;
}

/** Leaf elapsed timer for a projected native subagent using its live Turn bounds (or card timestamps). */
function SubagentElapsed({
  childId,
  createdAt,
  liveUpdatedAt,
  running,
}: {
  childId: string | null;
  createdAt: number;
  liveUpdatedAt: number | null;
  running: boolean;
}) {
  const conv = useConversation(childId);
  const lastTurn = conv?.turns.at(-1);
  const startedAt = lastTurn?.startedAt ?? createdAt;
  const endedAt = running
    ? null
    : (lastTurn?.endedAt ?? (liveUpdatedAt && liveUpdatedAt > startedAt ? liveUpdatedAt : null));
  return <DelegationElapsed startedAt={startedAt} endedAt={endedAt} running={running} />;
}

function compactMessagePreview(text: string, maxLen = 110): string | null {
  const cleaned = degradeRamulusMarkup(text, "preview");
  if (!cleaned) return null;
  const line = stripMarkdownLine(cleaned);
  if (!line) return null;
  return line.length > maxLen ? `${line.slice(0, maxLen - 1).trimEnd()}…` : line;
}

/**
 * Leaf progress whisper for a native subagent card: while running, surfaces the child Agent's live
 * tool/thinking/replying activity directly on the parent card; once finished, shows summary or final excerpt.
 */
function SubagentLiveWhisper({
  childId,
  running,
  tone,
  summary,
  variant,
}: {
  childId: string | null;
  running: boolean;
  tone: CardTone;
  summary: string | null;
  variant: "single" | "batch";
}) {
  const t = useT();
  const conv = useConversation(childId);
  useObserveAgent(useHostStore(), running && conv ? childId : null);

  let text: string | null = summary;
  let monoDetail: string | null = null;
  let isLiveActivity = false;

  if (running && conv?.items.length) {
    const act = activityOf(conv.items);
    if (act.kind === "tool") {
      const verb = t(verbKey(act.toolKind));
      const detail = act.title.trim();
      text = verb;
      monoDetail = detail && detail.toLowerCase() !== verb.toLowerCase() ? detail : act.detail;
      isLiveActivity = true;
    } else if (act.kind === "thinking") {
      text = act.preview ? `${t("live.thinking")} · ${act.preview}` : t("live.thinking");
      isLiveActivity = true;
    } else if (act.kind === "replying") {
      text = t("live.replying");
      isLiveActivity = true;
    } else if (act.kind === "approval") {
      text = `${t("attn.approval")} · ${act.title}`;
      isLiveActivity = true;
    } else if (act.kind === "question") {
      text = act.prompt ? `${t("attn.question")} · ${act.prompt}` : t("attn.question");
      isLiveActivity = true;
    }
  } else if (!running && !text && conv?.items.length) {
    for (let i = conv.items.length - 1; i >= 0; i--) {
      const it = conv.items[i];
      if (it?.kind === "agent_message" && it.text.trim()) {
        text = compactMessagePreview(it.text);
        break;
      }
    }
  }

  if (!text && !monoDetail) return null;
  const fullTitle = monoDetail ? `${text ?? ""} ${monoDetail}`.trim() : (text ?? undefined);

  if (variant === "single") {
    return (
      <p className={`orch-summary${isLiveActivity ? " is-live-activity" : ""}`} title={fullTitle}>
        {text ? <span>{text}</span> : null}
        {monoDetail ? <code className="orch-subagent-act-code">{monoDetail}</code> : null}
      </p>
    );
  }
  return (
    <p className={`orch-row-whisper is-${tone}${isLiveActivity ? " is-live-activity" : ""}`} title={fullTitle}>
      {text ? <span>{text}</span> : null}
      {monoDetail ? <code className="orch-subagent-act-code">{monoDetail}</code> : null}
    </p>
  );
}

/**
 * Native adapter & Engine subagent card (single or parallel batch) matching Ramulus's
 * concentric orchestration card grammar. Clicks directly into the projected child Agent conversation.
 */
export function SubagentCard({
  items,
  actions,
  fresh,
}: {
  items: readonly ItemOf<"subagent">[];
  actions?: (Pick<ThreadActions, "openAgent"> & { agent?: { executor: string } }) | undefined;
  fresh: boolean;
}) {
  const t = useT();
  const agents = useVisibleHostTree((s) => s.agents);
  const [expandedAll, setExpandedAll] = useState(false);

  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const fallbackExecutor = actions?.agent?.executor ?? null;

  const resolved = items.map((item) => {
    const childId = item.childAgentId ?? null;
    const live = childId ? agentById.get(childId) : undefined;
    const status = effectiveSubagentStatus(item, live);
    const tone = subagentTone(status);
    const isRunning = status === "running";
    const executor = live?.executor ?? fallbackExecutor;
    const title = live?.title?.trim() || item.title;
    const rawRole = item.role?.trim() || live?.nativeSubagent?.role?.trim() || null;
    const role = rawRole && rawRole.toLowerCase() !== title.trim().toLowerCase() ? rawRole : null;
    const model = item.model?.trim() || (live?.model && live.model !== item.role ? live.model : null);
    const background = Boolean(item.background || live?.nativeSubagent?.background);
    const canOpen = Boolean(childId && actions?.openAgent);
    return {
      item,
      childId,
      live,
      status,
      tone,
      isRunning,
      executor,
      title,
      role,
      model,
      background,
      canOpen,
    };
  });

  if (resolved.length === 0) return null;

  // Single native subagent: concentric 1-surface layout matching DelegationCard.is-single.
  if (resolved.length === 1 && resolved[0]) {
    const row = resolved[0];
    const iconName =
      row.status === "running"
        ? "agent"
        : row.status === "completed"
          ? "check"
          : row.status === "failed"
            ? "x"
            : "stop";
    return (
      <section
        className="orch-card orch-subagent is-single"
        data-tone={row.tone}
        data-fresh={fresh ? "true" : undefined}
        aria-label={row.title}
      >
        <header className="orch-head">
          {row.executor ? (
            <span className={`orch-exec-tile is-${row.tone}`} aria-hidden="true">
              <ExecLogo executor={row.executor} />
              <span className={`orch-corner-dot is-${row.tone}${row.isRunning ? " is-pulse" : ""}`} />
            </span>
          ) : (
            <span className={`orch-tile is-${row.tone}`} aria-hidden="true">
              <Icon name={iconName} cls="sm" />
            </span>
          )}
          <div className="orch-head-copy">
            <div className="orch-title-row">
              {row.canOpen && row.childId ? (
                <button
                  type="button"
                  className="orch-title-link"
                  onClick={() => {
                    if (row.childId) actions?.openAgent?.(row.childId);
                  }}
                >
                  {row.title}
                </button>
              ) : (
                <strong>{row.title}</strong>
              )}
              <span className={`orch-pill is-${row.tone}`}>
                {row.isRunning ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
                {subagentStatusLabel(t, row.status)}
              </span>
              <SubagentElapsed
                childId={row.childId}
                createdAt={row.item.createdAt}
                liveUpdatedAt={row.live?.updatedAt ?? null}
                running={row.isRunning}
              />
            </div>
            {row.role ||
            row.model ||
            row.background ||
            row.live?.nativeSubagent?.nativeId ||
            row.live?.nativeRef?.nativeId ? (
              <div className="orch-meta-row">
                {row.role ? <span className="orch-chip mono">{row.role}</span> : null}
                {row.model ? <span className="orch-chip mono">{row.model}</span> : null}
                {row.background ? (
                  <span className="orch-chip">
                    <Icon name="clock" cls="xs" />
                    <span>{t("orch.subagent.background")}</span>
                  </span>
                ) : null}
                {row.executor && (row.live?.nativeSubagent?.nativeId || row.live?.nativeRef?.nativeId) ? (
                  <SessionIdBadge
                    executor={row.live?.nativeRef?.executor ?? row.executor}
                    nativeId={row.live?.nativeSubagent?.nativeId ?? row.live?.nativeRef?.nativeId ?? ""}
                    compact
                  />
                ) : null}
              </div>
            ) : null}
            <SubagentLiveWhisper
              childId={row.childId}
              running={row.isRunning}
              tone={row.tone}
              summary={row.item.summary}
              variant="single"
            />
          </div>
          {row.canOpen && row.childId ? (
            <button
              type="button"
              className="btn xs orch-subagent-open"
              onClick={() => {
                if (row.childId) actions?.openAgent?.(row.childId);
              }}
            >
              <span>{t("orch.subagent.open")}</span>
              <Icon name="arrowR" cls="xs" />
            </button>
          ) : null}
        </header>
      </section>
    );
  }

  // Parallel batch (`2+` native subagents): concentric batch header + segmented progress bar + clickable rows.
  const total = resolved.length;
  const doneCount = resolved.filter((r) => r.status === "completed").length;
  const runningCount = resolved.filter((r) => r.isRunning).length;
  const failedCount = resolved.filter((r) => r.status === "failed").length;
  const allDone = total > 0 && doneCount === total;
  const batchTone: CardTone = allDone ? "ok" : failedCount > 0 ? "err" : runningCount > 0 ? "run" : "muted";
  const progressTone: CardTone = allDone
    ? "ok"
    : failedCount > 0
      ? "err"
      : runningCount > 0
        ? "run"
        : doneCount > 0
          ? "ok"
          : "muted";

  const visibleRows =
    expandedAll || resolved.length <= MAX_VISIBLE_BATCH_ROWS ? resolved : resolved.slice(0, MAX_VISIBLE_BATCH_ROWS);
  const hiddenCount = resolved.length - visibleRows.length;

  return (
    <section
      className="orch-card orch-subagent is-batch"
      data-tone={batchTone}
      data-fresh={fresh ? "true" : undefined}
      aria-label={t("orch.subagent.batchTitle", { n: total })}
    >
      <header className="orch-head">
        <span className={`orch-tile is-${batchTone}`} aria-hidden="true">
          <Icon name="child" cls="sm" />
        </span>
        <div className="orch-head-copy">
          <div className="orch-title-row">
            <strong>{t("orch.subagent.batchTitle", { n: total })}</strong>
            <span className={`orch-pill is-${progressTone}`}>
              {t("orch.parallelProgress", { done: doneCount, total })}
            </span>
            {runningCount > 0 ? (
              <span className="orch-pill is-run">
                <span className="orch-dot-pulse" aria-hidden="true" />
                {t("orch.parallelRunning", { n: runningCount })}
              </span>
            ) : null}
            {failedCount > 0 ? (
              <span className="orch-pill is-err">{t("orch.parallelFailed", { n: failedCount })}</span>
            ) : null}
          </div>
          {total > 0 ? (
            <div className="orch-progress-track" aria-hidden="true">
              {doneCount > 0 ? <span className="orch-progress-seg is-ok" style={{ flexGrow: doneCount }} /> : null}
              {runningCount > 0 ? (
                <span className="orch-progress-seg is-run" style={{ flexGrow: runningCount }} />
              ) : null}
              {failedCount > 0 ? <span className="orch-progress-seg is-err" style={{ flexGrow: failedCount }} /> : null}
              {total - doneCount - runningCount - failedCount > 0 ? (
                <span
                  className="orch-progress-seg is-muted"
                  style={{ flexGrow: Math.max(0, total - doneCount - runningCount - failedCount) }}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </header>

      <div className="orch-deleg-list">
        {visibleRows.map((row) => (
          <div key={row.item.id} className="orch-deleg-row" data-tone={row.tone}>
            {row.executor ? (
              <span className="orch-exec-dot" aria-hidden="true">
                <ExecLogo executor={row.executor} />
                <span className={`orch-corner-dot is-${row.tone}${row.isRunning ? " is-pulse" : ""}`} />
              </span>
            ) : (
              <span className={`orch-tile is-${row.tone}`} aria-hidden="true">
                <Icon name="agent" cls="xs" />
              </span>
            )}
            <div className="orch-deleg-main">
              <div className="orch-deleg-top">
                {row.canOpen && row.childId ? (
                  <button
                    type="button"
                    className="orch-deleg-title is-link"
                    onClick={() => {
                      if (row.childId) actions?.openAgent?.(row.childId);
                    }}
                  >
                    {row.title}
                  </button>
                ) : (
                  <span className="orch-deleg-title">{row.title}</span>
                )}
                <span className={`orch-pill is-${row.tone}`}>
                  {row.isRunning ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
                  {subagentStatusLabel(t, row.status)}
                </span>
                {row.role ? <span className="orch-chip mono">{row.role}</span> : null}
                {row.model ? <span className="orch-chip mono">{row.model}</span> : null}
                {row.background ? (
                  <span className="orch-chip">
                    <Icon name="clock" cls="xs" />
                    <span>{t("orch.subagent.background")}</span>
                  </span>
                ) : null}
                <SubagentElapsed
                  childId={row.childId}
                  createdAt={row.item.createdAt}
                  liveUpdatedAt={row.live?.updatedAt ?? null}
                  running={row.isRunning}
                />
              </div>
              <SubagentLiveWhisper
                childId={row.childId}
                running={row.isRunning}
                tone={row.tone}
                summary={row.item.summary}
                variant="batch"
              />
            </div>
            {row.canOpen && row.childId ? (
              <div className="orch-row-acts">
                <button
                  type="button"
                  className="btn xs"
                  onClick={() => {
                    if (row.childId) actions?.openAgent?.(row.childId);
                  }}
                >
                  <span>{t("orch.subagent.open")}</span>
                  <Icon name="arrowR" cls="xs" />
                </button>
              </div>
            ) : null}
          </div>
        ))}
      </div>

      {resolved.length > MAX_VISIBLE_BATCH_ROWS ? (
        <button
          type="button"
          className="orch-fold-btn orch-more-btn"
          aria-expanded={expandedAll}
          onClick={() => setExpandedAll((v) => !v)}
        >
          <Icon name="chev" cls={`chv xs${expandedAll ? " open" : ""}`} />
          <span>{expandedAll ? t("orch.showLessTasks") : t("orch.showMoreTasks", { n: hiddenCount })}</span>
        </button>
      ) : null}
    </section>
  );
}
