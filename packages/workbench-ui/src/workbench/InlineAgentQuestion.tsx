import { isBlockingQuestion, type QuestionSpec } from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { useOnlineStatus } from "../host/use-connection-state.ts";
import { useConversation, useHostStore, useVisibleHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { useObserveAgent } from "./use-observed-agents.ts";

export type InlineQuestionHandler = (
  agentId: string,
  requestId: string,
  answers: Record<string, string[]> | null,
) => Promise<void> | void;

/** One blocking question from a delegated worker, shared by the conversation and graph. */
export function InlineAgentQuestion({
  agentId,
  assignmentId,
  blockerSummary,
  isCrossHost,
  live: enabled = true,
  onAnswerQuestion,
}: {
  agentId: string;
  assignmentId?: string;
  blockerSummary: string | null;
  isCrossHost?: boolean;
  live?: boolean;
  onAnswerQuestion?: InlineQuestionHandler | undefined;
}) {
  const api = useShell();
  const host = useHostStore();
  const online = useOnlineStatus();
  const live = useVisibleHostTree((s) => s.connection === "live") && enabled && online;
  const hasLocalAgent = useVisibleHostTree((s) => !isCrossHost || s.agents.some((a) => a.id === agentId));
  const unpairedRemote = isCrossHost && !hasLocalAgent;
  const pendingPreview = useVisibleHostTree((s) => (unpairedRemote ? undefined : s.pendingPreviews?.[agentId]));
  const hasSnapshotPreviewSupport = useVisibleHostTree((s) => s.pendingPreviews !== undefined);
  const conv = useConversation(!unpairedRemote && !hasSnapshotPreviewSupport ? agentId : null);
  useObserveAgent(host, !unpairedRemote && !hasSnapshotPreviewSupport && conv ? agentId : null);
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
      if (it?.kind === "question" && it.status === "pending" && isBlockingQuestion(it)) return it;
    }
    return null;
  }, [conv?.items, pendingPreview]);

  if (unpairedRemote || !pendingQ || !onAnswerQuestion || pendingQ.questions.length !== 1) return null;
  const spec = pendingQ.questions[0];
  if (!spec || spec.multiSelect) return null;

  return (
    <InlineQuestionControls
      key={pendingQ.requestId}
      spec={spec}
      assignmentId={assignmentId}
      blockerSummary={blockerSummary}
      live={live}
      canSkip={!!pendingQ.skipPolicy}
      onAnswer={(answers) => onAnswerQuestion(agentId, pendingQ.requestId, answers)}
    />
  );
}

function InlineQuestionControls({
  spec,
  assignmentId,
  blockerSummary,
  live,
  canSkip,
  onAnswer,
}: {
  spec: QuestionSpec;
  assignmentId: string | undefined;
  blockerSummary: string | null;
  live: boolean;
  canSkip: boolean;
  onAnswer: (answers: Record<string, string[]> | null) => Promise<void> | void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const submitAnswer = async (value: string | null) => {
    if (busy || !live || (value === null ? !canSkip : !value.trim())) return;
    setBusy(true);
    try {
      await onAnswer(value === null ? null : { [spec.id]: [value] });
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
              void submitAnswer(draft.trim());
            }}
          >
            <input
              type={spec.fieldKind === "secret" ? "password" : "text"}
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
        {canSkip ? (
          <button type="button" className="btn xs" disabled={busy || !live} onClick={() => void submitAnswer(null)}>
            {t("question.skip")}
          </button>
        ) : null}
      </span>
    </div>
  );
}
