// Rich contextual Inspector & shared status helpers for the Orchestration / Delegation Graph:
// surfaces task brief, causal lineage navigation, inline CrossAgentQuestion replies,
// structured AgentReport findings/artifacts with workspace-aware jumps, and live actions.
import "./orchestration-cards.css";
import { type CrossAgentQuestion, contextRefToRamulusUri, shortenIdentifier, unscopeIdentifier } from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useConversation, useHostStore, useVisibleHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { ExecLogo, ExecMark, Icon } from "../icons.tsx";
import { openRamulusUri } from "../model/ramulus-navigation.ts";
import { copyClientText } from "../platform-io.ts";
import { openPairRemoteHostDialog } from "../settings/host/HostConnections.tsx";
import { useShell } from "../shell/context.ts";
import { archetypeIcon, archetypeLabel, routingSourceLabel } from "./draft-orch-model.ts";
import { EntityIdChip, SessionIdBadge } from "./EntityIdChip.tsx";
import {
  canBeDependencySource,
  computeValidConnectTargets,
  computeValidUpstreamCandidates,
  GraphNodeInlineEditor,
  isEditableUnlaunchedNode,
  type UpdateGraphNodeInput,
} from "./GraphEditorControls.tsx";
import { formatCompactDuration } from "./labels.ts";
import { localizePermissionOption } from "./model/approval-guidance.ts";
import type { DisplayGraphStatus, EnrichedGraph, EnrichedGraphNode } from "./model/delegation-graph.ts";
import { parsePathWithLocation } from "./rich/workspace-href.ts";
import { useNow } from "./use-now.ts";
import { useObserveAgent } from "./use-observed-agents.ts";

function withUniqueKeys<T>(items: readonly T[], baseKey: (item: T) => string): Array<{ key: string; value: T }> {
  const seen = new Map<string, number>();
  return items.map((value) => {
    const base = baseKey(value);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: count === 1 ? base : `${base}#${count}`, value };
  });
}

export function graphStatusLabel(
  t: ReturnType<typeof useT>,
  status: DisplayGraphStatus,
  graphConfirmGate?: boolean,
): string {
  switch (status) {
    case "pending_deps":
      return t("orch.status.pending_deps");
    case "queued":
      return t("orch.status.queued");
    case "pending_gate":
      return graphConfirmGate ? t("orch.status.awaitingConfirm") : t("orch.status.pending_gate");
    case "running":
      return t("orch.status.running");
    case "awaiting_approval":
      return t("orch.status.awaiting_approval");
    case "awaiting_question":
      return t("orch.status.awaiting_question");
    case "blocked":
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

/** Lightweight ticking clock for running nodes and static duration for settled nodes. */
export function GraphElapsed({
  startedAt,
  endedAt,
  fallbackMs,
  running,
}: {
  startedAt: number | null;
  endedAt: number | null;
  fallbackMs: number | null;
  running: boolean;
}) {
  const now = useNow(running && Boolean(startedAt));

  let secs: number | null = null;
  if (startedAt) {
    const refEnd = running ? now : endedAt;
    if (refEnd && refEnd > startedAt) {
      secs = Math.floor((refEnd - startedAt) / 1000);
    }
  }
  if (secs === null && fallbackMs !== null && fallbackMs >= 1000) {
    secs = Math.floor(fallbackMs / 1000);
  }
  if (secs === null || (!running && secs < 1)) return null;
  return <span className="graph-elapsed num">{formatCompactDuration(secs)}</span>;
}

export interface GraphInspectorActions {
  busyAction: string | null;
  live: boolean;
  onSelectNode: (id: string, panToNode?: boolean) => void;
  onOpenAgent: (agentId: string) => void;
  onOpenFile: (wsId: string, path: string, line?: number) => void;
  onOpenDiff: (wsId: string, path: string) => void;
  onCompareWorktree?: ((baseWsId: string, targetWsId: string) => void) | undefined;
  onDeliverWorktree?: ((targetWsId: string) => void) | undefined;
  onOpenWorkspace?: ((wsId: string) => void) | undefined;
  onOpenLink?: ((url: string) => void) | undefined;
  onApproveGate: (assignmentId: string) => void;
  onReconcile: (assignmentId: string) => void;
  onRetry: (assignmentId: string, opts?: { executor?: string }) => void;
  onCancel: (assignmentId: string, opts?: { cascade?: boolean }) => void;
  onUpdateNode?: ((input: UpdateGraphNodeInput) => Promise<boolean>) | undefined;
  onConnectDependency?: ((sourceAsgnId: string, targetAsgnId: string) => Promise<void>) | undefined;
  onDisconnectDependency?: ((sourceAsgnId: string, targetAsgnId: string) => Promise<void>) | undefined;
  onOpenAddDownstream?: ((anchor: HTMLElement, sourceAsgnId: string) => void) | undefined;
  onStartConnect?: ((sourceNodeId: string) => void) | undefined;
  onReplyQuestion: (questionId: string, reply: string) => Promise<boolean | void>;
  onAnswerPermission?: ((agentId: string, requestId: string, optionId: string) => Promise<void>) | undefined;
  onAnswerQuestion?:
    | ((agentId: string, requestId: string, answers: Record<string, string[]>) => Promise<void>)
    | undefined;
  onReconnectPeer?: ((hostId: string) => Promise<void>) | undefined;
}

/** Action button cluster shared across Inspector modes and List cards. */
export function GraphNodeActions({
  item,
  graph,
  rootWorkspaceId,
  actions,
  size = "xs",
  compact = false,
}: {
  item: EnrichedGraphNode;
  graph?: EnrichedGraph | undefined;
  rootWorkspaceId: string | null;
  actions: GraphInspectorActions;
  size?: "xs" | "sm";
  compact?: boolean;
}) {
  const api = useShell();
  const t = useT();
  const executors = useVisibleHostTree((s) => s.executors);
  const readyExecutors = useMemo(
    () => executors.filter((e) => e.readiness.status === "ready" || e.readiness.status === "partial"),
    [executors],
  );
  const { node, displayStatus, assignment } = item;
  const asgnId = node.assignmentId;
  const busy = actions.busyAction !== null;

  const isConfirmGate = Boolean(assignment?.graphConfirmGate || node.graphConfirmGate);
  const isUnlaunchedDraft = isEditableUnlaunchedNode(item);
  const canConnect = Boolean(
    graph &&
      actions.onStartConnect &&
      canBeDependencySource(item) &&
      asgnId &&
      computeValidConnectTargets(graph, item.id).size > 0,
  );
  const canApprove = displayStatus === "pending_gate" && Boolean(asgnId);
  const canReconcile = (displayStatus === "unknown" || displayStatus === "partial") && Boolean(asgnId);
  const canRetry =
    Boolean(asgnId) &&
    (displayStatus === "failed" ||
      displayStatus === "cancelled" ||
      displayStatus === "unknown" ||
      displayStatus === "partial" ||
      displayStatus === "blocked");
  const canCancel =
    Boolean(asgnId) &&
    (displayStatus === "running" ||
      displayStatus === "queued" ||
      displayStatus === "pending_deps" ||
      displayStatus === "pending_gate" ||
      displayStatus === "blocked" ||
      displayStatus === "awaiting_approval" ||
      displayStatus === "awaiting_question");
  const canCompareWt =
    node.scope === "sibling-worktree" &&
    Boolean(actions.onCompareWorktree) &&
    Boolean(rootWorkspaceId) &&
    Boolean(node.workspaceId) &&
    rootWorkspaceId !== node.workspaceId;
  const canDeliverWt =
    node.scope === "sibling-worktree" &&
    Boolean(actions.onDeliverWorktree) &&
    Boolean(node.workspaceId) &&
    (displayStatus === "completed" || displayStatus === "partial");

  const openIsPrimary =
    !canApprove && !canReconcile && (displayStatus === "awaiting_approval" || displayStatus === "awaiting_question");

  return (
    <div className="graph-act-row">
      {canApprove && asgnId ? (
        <button
          type="button"
          className={`btn ${size} primary`}
          disabled={busy || !actions.live}
          onClick={() => actions.onApproveGate(asgnId)}
        >
          {actions.busyAction === `approve:${asgnId}` ? (
            <span className="spin" />
          ) : (
            <Icon name={isConfirmGate ? "play" : "check"} cls="xs" />
          )}
          <span>{isConfirmGate ? t("orch.runNode") : t("orch.approveGate")}</span>
        </button>
      ) : null}

      {canReconcile && asgnId ? (
        <button
          type="button"
          className={`btn ${size} primary`}
          disabled={busy || !actions.live}
          onClick={() => actions.onReconcile(asgnId)}
        >
          {actions.busyAction === `reconcile:${asgnId}` ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
          <span>{displayStatus === "partial" ? t("orch.reconcileConfirm") : t("orch.reconcileTask")}</span>
        </button>
      ) : null}

      {canRetry && asgnId ? (
        <>
          <button
            type="button"
            className={`btn ${size}${displayStatus === "failed" || displayStatus === "cancelled" ? " primary" : ""}`}
            disabled={busy || !actions.live}
            onClick={() => actions.onRetry(asgnId)}
          >
            {actions.busyAction === `retry:${asgnId}` ? <span className="spin" /> : <Icon name="reset" cls="xs" />}
            <span>{t("orch.retry")}</span>
          </button>
          {readyExecutors.length >= 2 ? (
            <button
              type="button"
              className={`btn ${size} ghost`}
              disabled={busy || !actions.live}
              aria-haspopup="menu"
              onClick={(e) => {
                api.overlays.menu(
                  e.currentTarget,
                  readyExecutors.map((ex) => ({
                    label: ex.name,
                    mark: <ExecMark executor={ex.id} />,
                    checked: ex.id === (assignment?.executor ?? node.executor),
                    run: () => actions.onRetry(asgnId, { executor: ex.id }),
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

      {canCompareWt && rootWorkspaceId ? (
        <button
          type="button"
          className={`btn ${size} ghost`}
          onClick={() => actions.onCompareWorktree?.(rootWorkspaceId, node.workspaceId)}
        >
          <Icon name="compare" cls="xs" />
          <span>{t("graph.inspector.compareWorktree")}</span>
        </button>
      ) : null}

      {canDeliverWt ? (
        <button
          type="button"
          className={`btn ${size} ghost`}
          onClick={() => actions.onDeliverWorktree?.(node.workspaceId)}
        >
          <Icon name="commit" cls="xs" />
          <span>{t("orch.inline.deliver")}</span>
        </button>
      ) : null}

      {canConnect ? (
        <button
          type="button"
          className={`btn ${size} ghost`}
          disabled={busy || !actions.live}
          onClick={() => actions.onStartConnect?.(item.id)}
        >
          <Icon name="link" cls="xs" />
          <span>{t("graph.connectNode")}</span>
        </button>
      ) : null}

      {canBeDependencySource(item) && asgnId && actions.onOpenAddDownstream ? (
        <button
          type="button"
          className={`btn ${size} ghost`}
          disabled={busy || !actions.live}
          onClick={(e) => actions.onOpenAddDownstream?.(e.currentTarget, asgnId)}
        >
          <Icon name="plus" cls="xs" />
          <span>{compact ? t("graph.addDownstreamShort") : t("graph.addDownstream")}</span>
        </button>
      ) : null}

      {canCancel && asgnId ? (
        <>
          {compact && isUnlaunchedDraft ? (
            <button
              type="button"
              className="ibtn sm orch-cancel-btn graph-act-trail"
              aria-label={t("orch.removeTask")}
              data-tip={t("orch.removeTask")}
              disabled={busy || !actions.live}
              onClick={() => actions.onCancel(asgnId)}
            >
              {actions.busyAction === `cancel:${asgnId}` ? <span className="spin" /> : <Icon name="trash" cls="xs" />}
            </button>
          ) : (
            <button
              type="button"
              className={`btn ${size} ghost orch-cancel-btn`}
              disabled={busy || !actions.live}
              onClick={() => actions.onCancel(asgnId)}
            >
              {actions.busyAction === `cancel:${asgnId}` ? (
                <span className="spin" />
              ) : (
                <Icon name={isUnlaunchedDraft ? "x" : "stop"} cls="xs" />
              )}
              <span>{isUnlaunchedDraft ? t("orch.removeTask") : t("orch.cancelTask")}</span>
            </button>
          )}
          {!isUnlaunchedDraft && item.dependentIds.length > 0 ? (
            <button
              type="button"
              className={`btn ${size} ghost orch-cancel-btn`}
              disabled={busy || !actions.live}
              onClick={() => actions.onCancel(asgnId, { cascade: true })}
            >
              <span>{t("orch.cancelCascade")}</span>
            </button>
          ) : null}
        </>
      ) : null}

      {node.agentId ? (
        <button
          type="button"
          className={`btn ${size}${openIsPrimary ? " primary" : ""}`}
          onPointerDown={() => {
            if (!node.agentId) return;
            void api.host.loadConversation(node.agentId, { silent: true, prefetch: true });
            api.host.warmAgent?.(node.agentId);
          }}
          onClick={() => {
            if (node.agentId) actions.onOpenAgent(node.agentId);
          }}
        >
          <span>{t("orch.openAgent")}</span>
          <Icon name="arrowR" cls="xs" />
        </button>
      ) : assignment?.status === "pending_deps" ? null : null}
    </div>
  );
}

function InlineQuestionBox({
  question,
  live,
  onReply,
}: {
  question: CrossAgentQuestion;
  live: boolean;
  onReply: (questionId: string, reply: string) => Promise<boolean | void>;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  const submit = async (text: string) => {
    const clean = text.trim();
    if (!clean || sending || !live) return;
    setSending(true);
    try {
      const ok = await onReply(question.id, clean);
      if (ok !== false) setDraft("");
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="graph-ins-question">
      <div className="graph-ins-q-head">
        <Icon name="comment" cls="xs" />
        <span>{t("graph.inspector.openQuestion")}</span>
      </div>
      <p className="graph-ins-q-body">{question.question}</p>
      {question.options.length > 0 ? (
        <div className="graph-ins-q-opts">
          {question.options.map((opt) => (
            <button
              key={opt}
              type="button"
              className="btn xs"
              disabled={sending || !live}
              onClick={() => void submit(opt)}
            >
              {opt}
            </button>
          ))}
        </div>
      ) : null}
      <form
        className="graph-ins-q-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(draft);
        }}
      >
        <input
          type="text"
          className="input graph-ins-q-input"
          placeholder={t("orch.replyPlaceholder")}
          value={draft}
          disabled={sending || !live}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button type="submit" className="btn xs primary" disabled={sending || !live || !draft.trim()}>
          {sending ? <span className="spin" /> : <Icon name="reply" cls="xs" />}
          <span>{t("orch.replySend")}</span>
        </button>
      </form>
    </div>
  );
}

function GraphInlineApproval({
  agentId,
  blockerSummary,
  isCrossHost,
  live,
  onAnswerPermission,
}: {
  agentId: string;
  blockerSummary: string | null;
  isCrossHost: boolean;
  live: boolean;
  onAnswerPermission?: ((agentId: string, requestId: string, optionId: string) => Promise<void>) | undefined;
}) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const hasLocalAgent = useVisibleHostTree((s) => s.agents.some((a) => a.id === agentId));
  const unpairedRemote = isCrossHost && !hasLocalAgent;
  const pendingPreview = useVisibleHostTree((s) => (unpairedRemote ? undefined : s.pendingPreviews?.[agentId]));
  const hasSnapshotPreviewSupport = useVisibleHostTree((s) => s.pendingPreviews !== undefined);
  const conv = useConversation(unpairedRemote ? null : agentId);
  useObserveAgent(host, !unpairedRemote && conv ? agentId : null);
  const [busyOpt, setBusyOpt] = useState<string | null>(null);
  const requestedRef = useRef(false);

  useEffect(() => {
    if (unpairedRemote || pendingPreview || conv || hasSnapshotPreviewSupport || !live || requestedRef.current) return;
    requestedRef.current = true;
    void api.host.loadConversation(agentId, { silent: true });
  }, [agentId, api.host, conv, hasSnapshotPreviewSupport, live, pendingPreview, unpairedRemote]);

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

  if (unpairedRemote) {
    return (
      <div className="orch-inline-approval">
        <span className="orch-inline-approval-copy ell" title={blockerSummary || t("attn.approval")}>
          <Icon name="shield" cls="xs" />
          <span>{blockerSummary || t("attn.approval")}</span>
        </span>
        {api.platform.remoteHosts ? (
          <button type="button" className="btn xs primary" onClick={() => openPairRemoteHostDialog(api)}>
            <Icon name="server" cls="xs" />
            <span>{t("orch.crossHost.pairToApprove")}</span>
          </button>
        ) : null}
      </div>
    );
  }

  if (!pendingPerm || !onAnswerPermission) return null;
  const opts = pendingPerm.options.slice(0, 3);
  const titleText = pendingPerm.detail
    ? `${pendingPerm.title}: ${pendingPerm.detail}`
    : pendingPerm.title || blockerSummary || t("attn.approval");

  return (
    <div className="orch-inline-approval">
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
              disabled={busyOpt !== null || !live}
              data-tip={presented.hint}
              onClick={async () => {
                setBusyOpt(opt.id);
                try {
                  await onAnswerPermission(agentId, pendingPerm.requestId, opt.id);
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

function GraphInlineQuestion({
  agentId,
  blockerSummary,
  isCrossHost,
  live,
  onAnswerQuestion,
}: {
  agentId: string;
  blockerSummary: string | null;
  isCrossHost: boolean;
  live: boolean;
  onAnswerQuestion?:
    | ((agentId: string, requestId: string, answers: Record<string, string[]>) => Promise<void>)
    | undefined;
}) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const hasLocalAgent = useVisibleHostTree((s) => s.agents.some((a) => a.id === agentId));
  const unpairedRemote = isCrossHost && !hasLocalAgent;
  const pendingPreview = useVisibleHostTree((s) => (unpairedRemote ? undefined : s.pendingPreviews?.[agentId]));
  const hasSnapshotPreviewSupport = useVisibleHostTree((s) => s.pendingPreviews !== undefined);
  const conv = useConversation(unpairedRemote ? null : agentId);
  useObserveAgent(host, !unpairedRemote && conv ? agentId : null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const requestedRef = useRef(false);

  useEffect(() => {
    if (unpairedRemote || pendingPreview || conv || hasSnapshotPreviewSupport || !live || requestedRef.current) return;
    requestedRef.current = true;
    void api.host.loadConversation(agentId, { silent: true });
  }, [agentId, api.host, conv, hasSnapshotPreviewSupport, live, pendingPreview, unpairedRemote]);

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

  if (unpairedRemote || !pendingQ || !onAnswerQuestion || pendingQ.questions.length !== 1) return null;
  const spec = pendingQ.questions[0];
  if (!spec || spec.multiSelect) return null;

  const submitAnswer = async (value: string) => {
    const clean = value.trim();
    if (!clean || busy || !live) return;
    setBusy(true);
    try {
      await onAnswerQuestion(agentId, pendingQ.requestId, { [spec.id]: [clean] });
      setDraft("");
    } finally {
      setBusy(false);
    }
  };

  const promptText = spec.prompt || blockerSummary || t("attn.question");
  const showOptions = spec.options.length > 0 && spec.options.length <= 4;
  const showText = spec.options.length === 0 || spec.allowOther !== false;

  return (
    <div className="orch-inline-approval is-question">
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
                disabled={busy || !live}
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
              disabled={busy || !live}
              onChange={(e) => setDraft(e.target.value)}
            />
            <button type="submit" className="btn xs primary" disabled={busy || !live || !draft.trim()}>
              {busy ? <span className="spin" /> : <Icon name="reply" cls="xs" />}
              <span>{t("orch.replySend")}</span>
            </button>
          </form>
        ) : null}
      </span>
    </div>
  );
}

/** Rich body sections shared between floating Inspector, bottom drawer, and expandable Task List rows. */
export function GraphInspectorBody({
  item,
  graph,
  actions,
  editingNodeId,
  onEditingNodeIdChange,
}: {
  item: EnrichedGraphNode;
  graph: EnrichedGraph;
  actions: GraphInspectorActions;
  editingNodeId?: string | null | undefined;
  onEditingNodeIdChange?: ((id: string | null) => void) | undefined;
}) {
  const t = useT();
  const api = useShell();
  const workspaces = useVisibleHostTree((s) => s.workspaces);
  const executors = useVisibleHostTree((s) => s.executors);
  const { node, assignment, latestReport, openQuestions, reason, tone } = item;
  const [localEditingItemId, setLocalEditingItemId] = useState<string | null>(null);
  const activeEditingId = editingNodeId !== undefined ? editingNodeId : localEditingItemId;
  const setEditingItemId = onEditingNodeIdChange ?? setLocalEditingItemId;

  const canEditNode = Boolean(isEditableUnlaunchedNode(item) && actions.onUpdateNode && actions.live);
  const editing = canEditNode && activeEditingId === item.id;

  const rootWorkspaceId = graph.rootId ? (graph.nodesById.get(graph.rootId)?.node.workspaceId ?? null) : null;
  const parentNode = item.parentId ? graph.nodesById.get(item.parentId) : undefined;
  const depNodes = item.dependencyIds
    .map((id) => graph.nodesById.get(id))
    .filter((n): n is EnrichedGraphNode => Boolean(n));
  const childNodes = item.childIds
    .map((id) => graph.nodesById.get(id))
    .filter((n): n is EnrichedGraphNode => Boolean(n));
  const dependentNodes = item.dependentIds
    .map((id) => graph.nodesById.get(id))
    .filter((n): n is EnrichedGraphNode => Boolean(n));
  const upstreamCandidates = useMemo(
    () => (canEditNode && actions.onConnectDependency ? computeValidUpstreamCandidates(graph, item.id) : []),
    [actions.onConnectDependency, canEditNode, graph, item.id],
  );

  const hasRelations = Boolean(
    parentNode || depNodes.length || childNodes.length || dependentNodes.length || upstreamCandidates.length > 0,
  );

  const gateText =
    node.gate === "human"
      ? t("graph.inspector.gateHuman")
      : node.gate === "coordinator"
        ? t("graph.inspector.gateCoordinator")
        : node.gate === "auto"
          ? t("graph.inspector.gateAuto")
          : null;

  const scopeText = node.scope ? t(`orch.scope.${node.scope}` as "orch.scope.same-workspace") : null;

  return (
    <div className="graph-ins-sections">
      {/* Offline or Blocker / Attention notice */}
      {node.offline || (reason && (tone === "att" || tone === "err")) ? (
        <div className={`graph-ins-callout is-${node.offline ? "att" : tone}`}>
          <Icon name={tone === "err" ? "info" : "shield"} cls="xs" />
          <span className="grow">{node.offline ? t("graph.offlineHost") : reason}</span>
          {node.offline && node.hostId && actions.onReconnectPeer ? (
            <button
              type="button"
              className="btn xs ghost"
              disabled={actions.busyAction === `peer:${node.hostId}`}
              onClick={() => void actions.onReconnectPeer?.(node.hostId)}
            >
              {actions.busyAction === `peer:${node.hostId}` ? (
                <span className="spin" />
              ) : (
                <Icon name="reload" cls="xs" />
              )}
              <span>{t("orch.crossHost.reconnectPeer")}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Inline permission approval directly inside the Graph Inspector */}
      {node.agentId && item.displayStatus === "awaiting_approval" ? (
        <GraphInlineApproval
          agentId={node.agentId}
          blockerSummary={assignment?.blockerDetail?.summary ?? node.blockerDetail?.summary ?? reason ?? null}
          isCrossHost={node.scope === "cross-host"}
          live={actions.live}
          onAnswerPermission={actions.onAnswerPermission}
        />
      ) : null}

      {/* Inline native worker question directly inside the Graph Inspector */}
      {node.agentId && item.displayStatus === "awaiting_question" ? (
        <GraphInlineQuestion
          agentId={node.agentId}
          blockerSummary={assignment?.blockerDetail?.summary ?? node.blockerDetail?.summary ?? reason ?? null}
          isCrossHost={node.scope === "cross-host"}
          live={actions.live}
          onAnswerQuestion={actions.onAnswerQuestion}
        />
      ) : null}

      {/* Worktree deliverable stats when captured on a derived worktree */}
      {(() => {
        const deliv = assignment?.deliverable ?? node.deliverable ?? latestReport?.deliverable ?? null;
        if (!deliv || (deliv.filesChanged === 0 && deliv.commitsAhead === 0 && deliv.dirtyFilesCount === 0)) {
          return null;
        }
        return (
          <div className="graph-ins-callout is-ok">
            <Icon name="branch" cls="xs" />
            <span className="orch-deliv-pill num">
              {deliv.filesChanged > 0 ? (
                <>
                  <span className="is-add">+{deliv.insertions}</span>
                  <span className="is-del">-{deliv.deletions}</span>
                  <span className="orch-deliv-files">· {t("orch.deliverableFiles", { n: deliv.filesChanged })}</span>
                </>
              ) : null}
              {deliv.commitsAhead > 0 ? (
                <span>
                  {deliv.filesChanged > 0 ? " · " : ""}
                  {t("orch.deliverableCommits", { n: deliv.commitsAhead })}
                </span>
              ) : null}
            </span>
            {deliv.headCommit ? <span className="mono">{deliv.headCommit}</span> : null}
          </div>
        );
      })()}

      {/* Open Cross-Agent Questions — answerable right from the Graph! */}
      {openQuestions.map((q) => (
        <InlineQuestionBox key={q.id} question={q} live={actions.live} onReply={actions.onReplyQuestion} />
      ))}

      {/* Causal Flow & Lineage Navigator */}
      {hasRelations ? (
        <section className="graph-ins-sec">
          <h4 className="graph-ins-label">{t("graph.inspector.relations")}</h4>
          <div className="graph-ins-rel-groups">
            {parentNode ? (
              <div className="graph-ins-rel-row">
                <span className="graph-ins-rel-k">{t("graph.inspector.delegatedBy")}</span>
                <button
                  type="button"
                  className="graph-rel-chip"
                  onClick={() => actions.onSelectNode(parentNode.id, true)}
                >
                  <span className={`graph-rel-dot is-${parentNode.tone}`} aria-hidden="true" />
                  <span className="ell">{parentNode.node.title}</span>
                </button>
              </div>
            ) : null}

            {depNodes.length > 0 || upstreamCandidates.length > 0 ? (
              <div className="graph-ins-rel-row">
                <span className="graph-ins-rel-k">{t("graph.dependsOn")}</span>
                <div className="graph-ins-rel-list">
                  {depNodes.map((d) => {
                    const srcAsgnId = d.node.assignmentId;
                    const tgtAsgnId = node.assignmentId;
                    const canUnlink = Boolean(canEditNode && srcAsgnId && tgtAsgnId && actions.onDisconnectDependency);
                    return (
                      <span key={d.id} className={`graph-rel-chip-wrap${canUnlink ? " is-removable" : ""}`}>
                        <button
                          type="button"
                          className="graph-rel-chip is-dep"
                          onClick={() => actions.onSelectNode(d.id, true)}
                        >
                          <span className={`graph-rel-dot is-${d.tone}`} aria-hidden="true" />
                          <span className="ell">{d.node.title}</span>
                        </button>
                        {canUnlink && srcAsgnId && tgtAsgnId ? (
                          <button
                            type="button"
                            className="graph-rel-unlink"
                            aria-label={t("graph.unlinkEdge")}
                            data-tip={t("graph.unlinkEdge")}
                            disabled={actions.busyAction !== null}
                            onClick={() => void actions.onDisconnectDependency?.(srcAsgnId, tgtAsgnId)}
                          >
                            <Icon name="x" cls="xs" />
                          </button>
                        ) : null}
                      </span>
                    );
                  })}
                  {canEditNode && upstreamCandidates.length > 0 && node.assignmentId && actions.onConnectDependency ? (
                    <button
                      type="button"
                      className="graph-rel-chip is-add-dep"
                      disabled={actions.busyAction !== null}
                      aria-haspopup="menu"
                      onClick={(e) => {
                        const tgtAsgnId = node.assignmentId;
                        if (!tgtAsgnId) return;
                        api.overlays.menu(
                          e.currentTarget,
                          upstreamCandidates.flatMap((cand) => {
                            const srcAsgnId = cand.node.assignmentId;
                            if (!srcAsgnId) return [];
                            return [
                              {
                                label: cand.node.title,
                                mark: <ExecMark executor={cand.node.executor} />,
                                run: () => void actions.onConnectDependency?.(srcAsgnId, tgtAsgnId),
                              },
                            ];
                          }),
                        );
                      }}
                    >
                      <Icon name="plus" cls="xs" />
                      <span>{t("graph.addDependency")}</span>
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}

            {dependentNodes.length > 0 ? (
              <div className="graph-ins-rel-row">
                <span className="graph-ins-rel-k">{t("graph.inspector.downstream")}</span>
                <div className="graph-ins-rel-list">
                  {dependentNodes.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      className="graph-rel-chip is-dep"
                      onClick={() => actions.onSelectNode(d.id, true)}
                    >
                      <span className={`graph-rel-dot is-${d.tone}`} aria-hidden="true" />
                      <span className="ell">{d.node.title}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {childNodes.length > 0 ? (
              <div className="graph-ins-rel-row">
                <span className="graph-ins-rel-k">{t("graph.inspector.children")}</span>
                <div className="graph-ins-rel-list">
                  {childNodes.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="graph-rel-chip"
                      onClick={() => actions.onSelectNode(c.id, true)}
                    >
                      <span className={`graph-rel-dot is-${c.tone}`} aria-hidden="true" />
                      <span className="ell">{c.node.title}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Latest Structured Report */}
      {latestReport ? (
        <section className="graph-ins-sec">
          <div className="graph-ins-sec-head">
            <h4 className="graph-ins-label">{t("orch.report")}</h4>
            <span
              className={`orch-pill is-${latestReport.status === "done" ? "ok" : latestReport.status === "failed" ? "err" : "att"}`}
            >
              {t(`orch.report.${latestReport.status}` as "orch.report.done")}
            </span>
          </div>
          <p className="graph-ins-prose">{latestReport.summary}</p>
          {latestReport.findings.length > 0 ? (
            <ul className="graph-ins-findings">
              {withUniqueKeys(
                latestReport.findings,
                (f) => `${f.severity}:${f.title}:${f.location ?? ""}:${f.detail ?? ""}`,
              ).map(({ key: findingKey, value: f }) => (
                <li key={findingKey} className="graph-ins-finding">
                  <span className={`orch-sev is-${f.severity}`}>{f.severity}</span>
                  <div className="graph-ins-finding-copy">
                    <b>{f.title}</b>
                    {f.detail ? <span>{f.detail}</span> : null}
                    {f.location ? (
                      <button
                        type="button"
                        className="orch-loc mono"
                        onClick={() => {
                          if (!f.location) return;
                          const { path, location } = parsePathWithLocation(f.location);
                          actions.onOpenFile(node.workspaceId, path, location.line);
                        }}
                      >
                        {f.location}
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
          {latestReport.artifacts.length > 0 ? (
            <div className="orch-artifacts">
              {withUniqueKeys(latestReport.artifacts, (art) => `${art.kind}:${art.ref}:${art.label}`).map(
                ({ key: artKey, value: art }) => (
                  <button
                    key={artKey}
                    type="button"
                    className="orch-artifact-pill"
                    onClick={() => {
                      if (art.kind === "file") {
                        const { path, location } = parsePathWithLocation(art.ref);
                        actions.onOpenFile(node.workspaceId, path, location.line);
                      } else if (art.kind === "diff") {
                        actions.onOpenDiff(node.workspaceId, art.ref);
                      } else if (art.kind === "branch") {
                        const matchedWs = workspaces.find((w) => w.id === art.ref || w.branch === art.ref);
                        if (matchedWs) {
                          actions.onOpenWorkspace?.(matchedWs.id);
                        } else {
                          void copyClientText(art.ref, api.platform).then((copied) => {
                            if (copied) api.overlays.toast(t("msg.copied"), { kind: "ok", ms: 1800 });
                          });
                        }
                      } else if (art.kind === "command") {
                        void copyClientText(art.ref, api.platform).then((copied) => {
                          if (copied) api.overlays.toast(t("msg.copied"), { kind: "ok", ms: 1800 });
                        });
                      } else if (art.kind === "link") {
                        actions.onOpenLink?.(art.ref);
                      }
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
          {latestReport.nextAction ? (
            <div className="orch-next">
              <Icon name="arrowR" cls="xs" />
              <span>
                <b>{t("orch.nextActionLabel")}</b>
                {latestReport.nextAction}
              </span>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Task Objective, Acceptance Criteria & Context Refs (with clean inline editor for unlaunched nodes) */}
      {assignment ? (
        <section className="graph-ins-sec">
          <div className="graph-ins-sec-head">
            <h4 className="graph-ins-label">{t("graph.inspector.objective")}</h4>
            {canEditNode && !editing ? (
              <button
                type="button"
                className="btn xs ghost"
                disabled={actions.busyAction !== null}
                onClick={() => setEditingItemId(item.id)}
              >
                <Icon name="edit" cls="xs" />
                <span>{t("graph.editNode")}</span>
              </button>
            ) : null}
          </div>
          {editing && actions.onUpdateNode ? (
            <GraphNodeInlineEditor
              item={item}
              rootWorkspaceId={rootWorkspaceId}
              executors={executors}
              onSave={actions.onUpdateNode}
              onCancel={() => setEditingItemId(null)}
            />
          ) : (
            <p className="graph-ins-prose">{assignment.context.objective}</p>
          )}
          {assignment.context.acceptanceCriteria.length > 0 ? (
            <div className="graph-ins-sub">
              <span className="graph-ins-sub-k">{t("graph.inspector.criteria")}</span>
              <ul className="graph-ins-bullets">
                {withUniqueKeys(assignment.context.acceptanceCriteria, (c) => c).map(
                  ({ key: criteriaKey, value: c }) => (
                    <li key={criteriaKey}>
                      <Icon name="check" cls="xs" />
                      <span>{c}</span>
                    </li>
                  ),
                )}
              </ul>
            </div>
          ) : null}
          {assignment.context.constraints.length > 0 ? (
            <div className="graph-ins-sub">
              <span className="graph-ins-sub-k">{t("graph.inspector.constraints")}</span>
              <div className="graph-ins-chips">
                {withUniqueKeys(assignment.context.constraints, (c) => c).map(({ key: constraintKey, value: c }) => (
                  <span key={constraintKey} className="orch-chip">
                    {c}
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          {(assignment.context.refs ?? []).length > 0 ? (
            <div className="graph-ins-sub">
              <span className="graph-ins-sub-k">{t("graph.inspector.refs")}</span>
              <div className="graph-ins-chips">
                {withUniqueKeys(assignment.context.refs, (ref) => JSON.stringify(ref)).map(
                  ({ key: refKey, value: ref }) => {
                    if (ref.kind === "file") {
                      return (
                        <button
                          key={refKey}
                          type="button"
                          className="orch-chip is-btn mono"
                          onClick={() => actions.onOpenFile(ref.workspaceId, ref.path, ref.lines?.[0])}
                        >
                          <Icon name="file" cls="xs" />
                          <span>{ref.path}</span>
                        </button>
                      );
                    }
                    const uri = contextRefToRamulusUri(ref);
                    const label =
                      ref.kind === "artifact"
                        ? ref.label
                        : ref.kind === "agent"
                          ? shortenIdentifier(unscopeIdentifier(ref.agentRef.agentId), 14)
                          : ref.kind === "report"
                            ? shortenIdentifier(unscopeIdentifier(ref.reportId), 14)
                            : ref.kind === "spec"
                              ? ref.relPath
                              : ref.kind === "diff"
                                ? (ref.paths?.[0] ?? "diff")
                                : ref.kind === "terminal"
                                  ? (ref.name ?? shortenIdentifier(unscopeIdentifier(ref.terminalId), 14))
                                  : ref.kind === "browser"
                                    ? (ref.name ?? shortenIdentifier(unscopeIdentifier(ref.sessionId), 14))
                                    : ref.kind === "computer"
                                      ? (ref.targetLabel ?? shortenIdentifier(unscopeIdentifier(ref.sessionId), 14))
                                      : shortenIdentifier(ref.rev, 10);
                    const icon =
                      ref.kind === "agent"
                        ? "agent"
                        : ref.kind === "report"
                          ? "report"
                          : ref.kind === "spec"
                            ? "spec"
                            : ref.kind === "diff"
                              ? "diff"
                              : ref.kind === "artifact"
                                ? "artifact"
                                : ref.kind === "terminal"
                                  ? "terminal"
                                  : ref.kind === "browser"
                                    ? "browser"
                                    : ref.kind === "computer"
                                      ? "computer"
                                      : "worktree";
                    return (
                      <EntityIdChip
                        key={refKey}
                        icon={icon}
                        label={label}
                        rawId={uri ?? label}
                        copyable={!uri}
                        onClick={uri ? () => openRamulusUri(api, uri) : undefined}
                      />
                    );
                  },
                )}
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Execution Environment Facts */}
      <section className="graph-ins-sec">
        <h4 className="graph-ins-label">{t("graph.inspector.execution")}</h4>
        <dl className="graph-ins-facts">
          {node.profile ? (
            <>
              <dt>{t("right.profile")}</dt>
              <dd className="mono">{node.profile}</dd>
            </>
          ) : null}
          {item.archetype ? (
            <>
              <dt>{t("graph.inspector.archetype")}</dt>
              <dd>
                <span className="orch-arch-badge" data-archetype={item.archetype}>
                  <Icon name={archetypeIcon(item.archetype)} cls="xs" />
                  <span>{archetypeLabel(t, item.archetype)}</span>
                </span>
              </dd>
            </>
          ) : null}
          {item.routingSource ? (
            <>
              <dt>{t("graph.inspector.routingSource")}</dt>
              <dd>{routingSourceLabel(t, item.routingSource)}</dd>
            </>
          ) : null}
          {item.routingReason ? (
            <>
              <dt>{t("graph.inspector.routingReason")}</dt>
              <dd>{item.routingReason}</dd>
            </>
          ) : null}
          {item.heterogeneousWith ? (
            <>
              <dt>{t("graph.inspector.heterogeneousWith")}</dt>
              <dd>
                <span className="orch-pill is-ok">
                  <Icon name="shield" cls="xs" />
                  <span>{t("orch.card.heterogeneous", { role: item.heterogeneousWith })}</span>
                </span>
              </dd>
            </>
          ) : null}
          {item.degradedReason ? (
            <>
              <dt>{t("graph.inspector.degradedReason")}</dt>
              <dd>
                <span className="orch-pill is-warn">
                  <Icon name="info" cls="xs" />
                  <span>{item.degradedReason}</span>
                </span>
              </dd>
            </>
          ) : null}
          {assignment?.model || item.agent?.model ? (
            <>
              <dt>{t("graph.inspector.model")}</dt>
              <dd className="mono">
                {assignment?.model ?? item.agent?.model}
                {assignment?.effort || item.agent?.effort ? ` · ${assignment?.effort ?? item.agent?.effort}` : ""}
              </dd>
            </>
          ) : null}
          {scopeText ? (
            <>
              <dt>{t("graph.inspector.scope")}</dt>
              <dd>{scopeText}</dd>
            </>
          ) : null}
          {node.workspaceName ? (
            <>
              <dt>{t("graph.inspector.workspace")}</dt>
              <dd>{node.workspaceName}</dd>
            </>
          ) : null}
          {node.branch ? (
            <>
              <dt>{t("graph.inspector.branch")}</dt>
              <dd className="mono">{node.branch}</dd>
            </>
          ) : null}
          {node.hostName ? (
            <>
              <dt>{t("graph.inspector.host")}</dt>
              <dd>{node.hostName}</dd>
            </>
          ) : null}
          {item.agent?.nativeRef ? (
            <>
              <dt>{t("right.native")}</dt>
              <dd>
                <SessionIdBadge
                  executor={item.agent.nativeRef.executor}
                  nativeId={item.agent.nativeRef.nativeId}
                  active
                  compact
                />
              </dd>
            </>
          ) : item.agent?.nativeSubagent?.nativeId ? (
            <>
              <dt>{t("right.native")}</dt>
              <dd>
                <SessionIdBadge
                  executor={item.agent.executor}
                  nativeId={item.agent.nativeSubagent.nativeId}
                  active
                  compact
                />
              </dd>
            </>
          ) : null}
          {gateText ? (
            <>
              <dt>{t("graph.inspector.gate")}</dt>
              <dd>{gateText}</dd>
            </>
          ) : null}
        </dl>
      </section>
    </div>
  );
}

/** Floating glass side inspector (wide canvas) or contextual bottom overlay sheet (narrow/split/mobile canvas). */
export function GraphInspectorPanel({
  item,
  graph,
  mode,
  expanded,
  onToggleExpanded,
  onClose,
  actions,
}: {
  item: EnrichedGraphNode;
  graph: EnrichedGraph;
  mode: "floating" | "sheet";
  expanded: boolean;
  onToggleExpanded: () => void;
  onClose: () => void;
  actions: GraphInspectorActions;
}) {
  const t = useT();
  const rootWorkspaceId = graph.rootId ? (graph.nodesById.get(graph.rootId)?.node.workspaceId ?? null) : null;
  const { node, tone, isRunning, displayStatus } = item;
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const swipeStartYRef = useRef<number | null>(null);
  const swipeHandledRef = useRef(false);

  const canEditNode = Boolean(isEditableUnlaunchedNode(item) && actions.onUpdateNode && actions.live);
  const isEditingCurrent = canEditNode && editingNodeId === item.id;
  const isConfirmGate =
    displayStatus === "pending_gate" && Boolean(item.assignment?.graphConfirmGate || node.graphConfirmGate);
  const showElapsed = !isEditableUnlaunchedNode(item) && !(item.isRoot && displayStatus === "idle");

  const toggleQuickEdit = () => {
    if (!canEditNode) return;
    if (isEditingCurrent) {
      setEditingNodeId(null);
      return;
    }
    setEditingNodeId(item.id);
    if (mode === "sheet" && !expanded) {
      onToggleExpanded();
    }
  };

  if (mode === "floating") {
    return (
      <aside className="graph-inspector is-floating" data-tone={tone} aria-label={t("graph.selected")}>
        <header className="graph-ins-head">
          <span className={`graph-node-exec is-${tone}`} aria-hidden="true">
            <ExecLogo executor={node.executor} />
            <span className={`orch-corner-dot is-${tone}${isRunning ? " is-pulse" : ""}`} />
          </span>
          <div className="graph-ins-head-copy">
            <div className="graph-ins-title-row">
              <strong>{node.title}</strong>
            </div>
            <div className="graph-ins-sub-row">
              <span className={`orch-pill is-${isConfirmGate ? "muted" : tone}`}>
                {isRunning ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
                {graphStatusLabel(t, displayStatus, isConfirmGate)}
              </span>
              {item.isRoot ? <span className="graph-root-tag">{t("graph.rootBadge")}</span> : null}
              {showElapsed ? (
                <GraphElapsed
                  startedAt={item.startedAt}
                  endedAt={item.endedAt}
                  fallbackMs={node.elapsedMs}
                  running={isRunning}
                />
              ) : null}
            </div>
          </div>
          <div className="graph-sheet-head-btns">
            {canEditNode ? (
              <button
                type="button"
                className={`ibtn sm${isEditingCurrent ? " is-active" : ""}`}
                aria-label={t("graph.editNode")}
                aria-pressed={isEditingCurrent}
                data-tip={t("graph.editNode")}
                onClick={toggleQuickEdit}
              >
                <Icon name="edit" cls="sm" />
              </button>
            ) : null}
            <button
              type="button"
              className="ibtn sm graph-ins-close"
              aria-label={t("common.close")}
              data-tip={t("common.close")}
              onClick={onClose}
            >
              <Icon name="x" cls="sm" />
            </button>
          </div>
        </header>

        <div className="graph-ins-cta">
          <GraphNodeActions item={item} graph={graph} rootWorkspaceId={rootWorkspaceId} actions={actions} size="sm" />
        </div>

        <div className="graph-ins-scroll">
          <GraphInspectorBody
            item={item}
            graph={graph}
            actions={actions}
            editingNodeId={editingNodeId}
            onEditingNodeIdChange={setEditingNodeId}
          />
        </div>
      </aside>
    );
  }

  // Contextual bottom frosted glass overlay sheet (touch-first grabber + clean 2-line header)
  return (
    <aside
      className={`graph-inspector is-sheet${expanded ? " is-expanded" : ""}`}
      data-tone={tone}
      aria-label={t("graph.selected")}
    >
      <button
        type="button"
        className="graph-sheet-grabber"
        aria-label={t("graph.sheetHandle")}
        aria-expanded={expanded}
        onPointerDown={(e) => {
          swipeStartYRef.current = e.clientY;
          swipeHandledRef.current = false;
        }}
        onPointerMove={(e) => {
          const startY = swipeStartYRef.current;
          if (startY === null || swipeHandledRef.current) return;
          const dy = e.clientY - startY;
          if (dy <= -22 && !expanded) {
            swipeHandledRef.current = true;
            onToggleExpanded();
          } else if (dy >= 26 && expanded) {
            swipeHandledRef.current = true;
            onToggleExpanded();
          } else if (dy >= 52 && !expanded) {
            swipeHandledRef.current = true;
            onClose();
          }
        }}
        onPointerUp={() => {
          swipeStartYRef.current = null;
        }}
        onPointerCancel={() => {
          swipeStartYRef.current = null;
        }}
        onClick={() => {
          if (swipeHandledRef.current) {
            swipeHandledRef.current = false;
            return;
          }
          onToggleExpanded();
        }}
      >
        <span className="graph-sheet-grabber-bar" aria-hidden="true" />
      </button>

      <header className="graph-sheet-head">
        <div className="graph-sheet-info">
          <span className={`graph-node-exec is-${tone}`} aria-hidden="true">
            <ExecLogo executor={node.executor} />
            <span className={`orch-corner-dot is-${tone}${isRunning ? " is-pulse" : ""}`} />
          </span>
          <div className="graph-sheet-copy">
            <div className="graph-sheet-title-row">
              <strong className="ell">{node.title}</strong>
            </div>
            <div className="graph-sheet-sub-row">
              <span className={`orch-pill is-${isConfirmGate ? "muted" : tone}`}>
                {isRunning ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
                {graphStatusLabel(t, displayStatus, isConfirmGate)}
              </span>
              {node.scope === "sibling-worktree" && node.branch ? (
                <span className="orch-chip mono is-worktree">{node.branch}</span>
              ) : null}
              {showElapsed ? (
                <GraphElapsed
                  startedAt={item.startedAt}
                  endedAt={item.endedAt}
                  fallbackMs={node.elapsedMs}
                  running={isRunning}
                />
              ) : null}
            </div>
          </div>
        </div>
        <div className="graph-sheet-head-btns">
          {canEditNode ? (
            <button
              type="button"
              className={`ibtn sm${isEditingCurrent ? " is-active" : ""}`}
              aria-label={t("graph.editNode")}
              aria-pressed={isEditingCurrent}
              data-tip={t("graph.editNode")}
              onClick={toggleQuickEdit}
            >
              <Icon name="edit" cls="sm" />
            </button>
          ) : null}
          <button
            type="button"
            className="ibtn sm graph-ins-close"
            aria-label={t("common.close")}
            data-tip={t("common.close")}
            onClick={onClose}
          >
            <Icon name="x" cls="sm" />
          </button>
        </div>
      </header>

      <div className="graph-sheet-cta">
        <GraphNodeActions
          item={item}
          graph={graph}
          rootWorkspaceId={rootWorkspaceId}
          actions={actions}
          size="xs"
          compact
        />
      </div>

      {expanded ? (
        <div className="graph-ins-scroll">
          <GraphInspectorBody
            item={item}
            graph={graph}
            actions={actions}
            editingNodeId={editingNodeId}
            onEditingNodeIdChange={setEditingNodeId}
          />
        </div>
      ) : null}
    </aside>
  );
}
