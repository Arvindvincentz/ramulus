// Shared Agent Question Dock & inline question surface (single- and multi-question stepped Q&A).
import "./question-dock.css";
import type { ItemOf, QuestionSpec } from "@ramulus/core";
import { type KeyboardEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useOnlineStatus } from "../host/use-connection-state.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { isMacPlatform } from "../state/shortcuts.ts";
import { useUi } from "../state/ui-store.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { parseOptionPresentation } from "./model/question-format.ts";

export interface QuestionDockProps {
  /** Persistence key for collapse state; omit when non-collapsible. */
  target?: string | undefined;
  item: ItemOf<"question">;
  /** Queued prompts keep their unsent input in memory while another request has priority. */
  active?: boolean;
  /** Total pending question requests for this conversation (shows +N badge when > 1). */
  queueCount?: number | undefined;
  /** False when offline or read-only. */
  canAnswer?: boolean | undefined;
  /** "dock" sits concentrically above the Composer; "inline" sits inside Design Chat. */
  variant?: "dock" | "inline" | undefined;
  /** Optional shell link handler for URL-type question links (falls back to openExternalUrl). */
  onLink?: ((url: string) => void) | undefined;
  /** Null skips the whole request. An empty object can be a valid form submission. */
  onAnswer: (item: ItemOf<"question">, answers: Record<string, string[]> | null) => Promise<string | null>;
}

export function QuestionQueue({
  items,
  ...props
}: Pick<QuestionDockProps, "target" | "canAnswer" | "onAnswer"> & { items: ItemOf<"question">[] }) {
  return items.map((item, index) => (
    <QuestionDock key={item.id} item={item} active={index === 0} queueCount={items.length} {...props} />
  ));
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

function isQuestionRequired(q: QuestionSpec): boolean {
  return q.required !== false;
}

function suggestedAnswers(item: ItemOf<"question">): Record<string, string[]> {
  if (item.mode !== "message") return {};
  return Object.fromEntries(
    item.questions.flatMap((q) => {
      const first = q.options[0];
      // A lone suggestion may simply ask the user to fill in the field.
      return first && q.options.length > 1 && !q.multiSelect ? [[q.id, [first.label]]] : [];
    }),
  );
}

function fieldPlaceholderKey(
  q: QuestionSpec,
): "question.other" | "question.numberPlaceholder" | "question.secretPlaceholder" | "question.inputPlaceholder" {
  if (q.options.length > 0) return "question.other";
  if (q.fieldKind === "number") return "question.numberPlaceholder";
  if (q.fieldKind === "secret") return "question.secretPlaceholder";
  return "question.inputPlaceholder";
}

function shortHeaderLabel(header: string | null | undefined): string | null {
  const clean = header?.trim();
  if (!clean || clean.length > 18) return null;
  return clean;
}

/** Pending Agent question prompt with adaptive single-question and stepped multi-question choreography. */
export function QuestionDock({
  target,
  item,
  active = true,
  queueCount = 1,
  canAnswer: enabled = true,
  variant = "dock",
  onLink,
  onAnswer,
}: QuestionDockProps) {
  const t = useT();
  const api = useShell();
  const promptId = useId();
  const online = useOnlineStatus();
  const canAnswer = enabled && online && !item.replyPending;
  const collapsible = Boolean(target) && variant === "dock";
  const collapseKey = collapsible && target ? `qdock:${target}:${item.requestId}` : null;
  const collapsed = useUi((s) => (collapseKey ? !!s.open[collapseKey] : false));

  const questions = item.questions;
  const first = questions[0] as QuestionSpec | undefined;
  const isMessage = item.mode === "message";
  const isMultiQuestion = questions.length > 1;
  const showAll =
    isMultiQuestion && (isMessage || (questions.length <= 3 && questions.every((q) => q.options.length === 0)));

  const [picked, setPicked] = useState(() => suggestedAnswers(item));
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(() => new Set());
  const [other, setOther] = useState<Record<string, string>>({});
  const [otherActive, setOtherActive] = useState<Record<string, boolean>>({});
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [stepIndex, setStepIndex] = useState(0);
  const [stepDir, setStepDir] = useState<"fwd" | "back">("fwd");
  const [viewMode, setViewMode] = useState<"step" | "all">(() => (showAll ? "all" : "step"));
  const [busy, setBusy] = useState(false);
  const [pendingChoice, setPendingChoice] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const autoAdvanceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const otherInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const sectionRefs = useRef<Record<string, HTMLElement | null>>({});
  const focusAfterSkip = useRef<string | null>(null);
  const railRef = useRef<HTMLOListElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const wasCollapsed = useRef(collapsed);

  const cancelAutoAdvance = useCallback(() => {
    if (autoAdvanceRef.current !== null) {
      clearTimeout(autoAdvanceRef.current);
      autoAdvanceRef.current = null;
    }
  }, []);

  // Reset ephemeral answers if requestId changes without remounting.
  const prevRequestIdRef = useRef(item.requestId);
  useEffect(() => {
    if (prevRequestIdRef.current !== item.requestId) {
      prevRequestIdRef.current = item.requestId;
      cancelAutoAdvance();
      setPicked(suggestedAnswers(item));
      setSkipped(new Set());
      setOther({});
      setOtherActive({});
      setRevealedSecrets({});
      setStepIndex(0);
      setStepDir("fwd");
      setViewMode(showAll ? "all" : "step");
      setBusy(false);
      setPendingChoice(null);
      setErr(null);
    }
  }, [cancelAutoAdvance, showAll, item]);

  useEffect(() => cancelAutoAdvance, [cancelAutoAdvance]);

  // Hoist identical repeated headers (e.g. legacy "Antigravity" or shared MCP server name) once into the top eyebrow.
  const { sharedHeader, singleHeader } = useMemo(() => {
    if (questions.length === 0) return { sharedHeader: null as string | null, singleHeader: null as string | null };
    if (questions.length === 1) {
      return { sharedHeader: null as string | null, singleHeader: questions[0]?.header?.trim() || null };
    }
    const headers = questions.map((q) => q.header?.trim() || "");
    const firstHeader = headers[0];
    if (firstHeader && headers.every((h) => h === firstHeader)) {
      return { sharedHeader: firstHeader, singleHeader: null as string | null };
    }
    return { sharedHeader: null as string | null, singleHeader: null as string | null };
  }, [questions]);

  const hasMixedRequired = useMemo(() => {
    let hasReq = false;
    let hasOpt = false;
    for (const q of questions) {
      if (q.required === true) hasReq = true;
      else if (q.required === false) hasOpt = true;
    }
    return hasReq && hasOpt;
  }, [questions]);

  const isAnswered = useCallback(
    (
      q: QuestionSpec,
      pickedState: Record<string, string[]> = picked,
      otherState: Record<string, string> = other,
      otherActiveState: Record<string, boolean> = otherActive,
    ): boolean => {
      if (skipped.has(q.id)) return false;
      const txt = otherState[q.id]?.trim() ?? "";
      if (q.options.length === 0) return txt.length > 0;
      const sel = pickedState[q.id] ?? [];
      if (q.multiSelect) return sel.length > 0 || txt.length > 0;
      return sel.length > 0 || (Boolean(otherActiveState[q.id]) && txt.length > 0);
    },
    [other, otherActive, picked, skipped],
  );

  const answeredFlags = useMemo(() => questions.map((q) => isAnswered(q)), [isAnswered, questions]);
  const answeredCount = answeredFlags.filter(Boolean).length;
  const allSkipped = skipped.size > 0 && skipped.size === questions.length;
  const missingRequiredIndex = useMemo(
    () => questions.findIndex((q, i) => isQuestionRequired(q) && !answeredFlags[i] && !skipped.has(q.id)),
    [answeredFlags, questions, skipped],
  );
  const missingRequiredCount = useMemo(
    () => questions.filter((q, i) => isQuestionRequired(q) && !answeredFlags[i] && !skipped.has(q.id)).length,
    [answeredFlags, questions, skipped],
  );
  const complete = allSkipped || (missingRequiredCount === 0 && answeredCount > 0);

  // A preselected suggestion is a draft. Only an explicit submission may send it.
  const single = questions.length === 1 && !first?.multiSelect && !(isMessage && first?.options.length);
  const safeStepIndex = Math.min(stepIndex, Math.max(0, questions.length - 1));
  const activeQuestion = questions[safeStepIndex];

  const jumpToStep = useCallback(
    (nextIdx: number) => {
      cancelAutoAdvance();
      const clamped = Math.max(0, Math.min(questions.length - 1, nextIdx));
      setStepDir(clamped >= safeStepIndex ? "fwd" : "back");
      setStepIndex(clamped);
    },
    [cancelAutoAdvance, questions.length, safeStepIndex],
  );

  const findNextUnanswered = useCallback(
    (
      fromIdx: number,
      nextPicked: Record<string, string[]>,
      nextOther: Record<string, string>,
      nextOtherActive: Record<string, boolean>,
    ): number => {
      for (let i = fromIdx + 1; i < questions.length; i++) {
        const q = questions[i];
        if (q && !skipped.has(q.id) && !isAnswered(q, nextPicked, nextOther, nextOtherActive)) return i;
      }
      for (let i = 0; i < fromIdx; i++) {
        const q = questions[i];
        if (q && !skipped.has(q.id) && !isAnswered(q, nextPicked, nextOther, nextOtherActive)) return i;
      }
      return -1;
    },
    [isAnswered, questions, skipped],
  );

  useEffect(() => {
    const id = focusAfterSkip.current;
    focusAfterSkip.current = null;
    if (active && id && id === activeQuestion?.id) {
      sectionRefs.current[id]?.querySelector<HTMLElement>("[data-qdock-focus]")?.focus({ preventScroll: true });
    }
  }, [active, activeQuestion]);

  const toggleSkipped = (q: QuestionSpec, index: number, byKeyboard: boolean) => {
    cancelAutoAdvance();
    setErr(null);
    const next = new Set(skipped);
    if (!next.delete(q.id)) {
      next.add(q.id);
      if (viewMode === "step") {
        const nextIndex = findNextUnanswered(index, picked, other, otherActive);
        if (nextIndex !== -1) {
          if (byKeyboard) focusAfterSkip.current = questions[nextIndex]?.id ?? null;
          jumpToStep(nextIndex);
        }
      }
    }
    setSkipped(next);
  };

  const submit = useCallback(
    async (answers: Record<string, string[]> | null, choiceKey = "__submit__") => {
      if (busy || !canAnswer) return;
      cancelAutoAdvance();
      setBusy(true);
      setPendingChoice(choiceKey);
      setErr(null);
      try {
        const e = await onAnswer(item, answers);
        if (e) setErr(e);
      } catch (caught) {
        setErr(formatUserError(caught, t));
      } finally {
        setBusy(false);
        setPendingChoice(null);
      }
    },
    [busy, canAnswer, cancelAutoAdvance, item, onAnswer, t],
  );

  const collect = useCallback((): Record<string, string[]> | null => {
    if (allSkipped) return null;
    const out: Record<string, string[]> = {};
    for (const q of questions) {
      if (skipped.has(q.id)) {
        out[q.id] = [];
        continue;
      }
      const txt = other[q.id]?.trim() ?? "";
      if (q.options.length === 0) {
        if (txt) out[q.id] = [txt];
        continue;
      }
      if (q.multiSelect) {
        const list = [...(picked[q.id] ?? [])];
        if (txt && !list.includes(txt)) list.push(txt);
        if (list.length > 0) out[q.id] = list;
        continue;
      }
      if (otherActive[q.id] && txt) {
        out[q.id] = [txt];
      } else {
        const sel = picked[q.id] ?? [];
        const firstSel = sel[0];
        if (firstSel !== undefined) out[q.id] = [firstSel];
        else if (txt) out[q.id] = [txt];
      }
    }
    return out;
  }, [allSkipped, other, otherActive, picked, questions, skipped]);

  const handleSelectOption = useCallback(
    (q: QuestionSpec, qIndex: number, optLabel: string) => {
      if (busy || !canAnswer) return;
      const choiceKey = `${q.id}:${optLabel}`;
      if (single) {
        void submit({ [q.id]: [optLabel] }, choiceKey);
        return;
      }
      cancelAutoAdvance();
      const cur = picked[q.id] ?? [];
      const already = cur.includes(optLabel);
      const nextList = q.multiSelect ? (already ? cur.filter((l) => l !== optLabel) : [...cur, optLabel]) : [optLabel];
      const nextPicked = { ...picked, [q.id]: nextList };
      const nextOtherActive = q.multiSelect ? otherActive : { ...otherActive, [q.id]: false };
      setPicked(nextPicked);
      if (!q.multiSelect) setOtherActive(nextOtherActive);

      // In focused stepped mode, smoothly glide to the next unanswered question after a single-select pick.
      if (isMultiQuestion && viewMode === "step" && !q.multiSelect) {
        const nextUnanswered = findNextUnanswered(qIndex, nextPicked, other, nextOtherActive);
        if (nextUnanswered !== -1 && nextUnanswered !== qIndex) {
          const delay = prefersReducedMotion() ? 0 : 185;
          autoAdvanceRef.current = setTimeout(() => {
            autoAdvanceRef.current = null;
            setStepDir(nextUnanswered >= qIndex ? "fwd" : "back");
            setStepIndex(nextUnanswered);
          }, delay);
        }
      }
    },
    [
      busy,
      canAnswer,
      cancelAutoAdvance,
      findNextUnanswered,
      isMultiQuestion,
      other,
      otherActive,
      picked,
      single,
      submit,
      viewMode,
    ],
  );

  const handleOtherChange = useCallback(
    (q: QuestionSpec, value: string) => {
      cancelAutoAdvance();
      setOther((prev) => ({ ...prev, [q.id]: value }));
      if (!q.multiSelect && q.options.length > 0) {
        const hasText = value.trim().length > 0;
        setOtherActive((prev) => ({ ...prev, [q.id]: hasText }));
        if (hasText) {
          setPicked((prev) => ((prev[q.id]?.length ?? 0) > 0 ? { ...prev, [q.id]: [] } : prev));
        }
      }
    },
    [cancelAutoAdvance],
  );

  const handleOtherFocus = useCallback(
    (q: QuestionSpec) => {
      if (!q.multiSelect && q.options.length > 0 && (other[q.id]?.trim().length ?? 0) > 0) {
        setOtherActive((prev) => ({ ...prev, [q.id]: true }));
        setPicked((prev) => ((prev[q.id]?.length ?? 0) > 0 ? { ...prev, [q.id]: [] } : prev));
      }
    },
    [other],
  );

  const handleDockKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.defaultPrevented || busy || !canAnswer) return;
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      // Cmd/Ctrl + Enter submits from anywhere inside the dock when ready.
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !single && complete) {
        e.preventDefault();
        void submit(collect(), "__submit__");
        return;
      }
      const targetEl = e.target as HTMLElement | null;
      const inInput = targetEl?.tagName === "INPUT" || targetEl?.tagName === "TEXTAREA";
      if (inInput) return;

      // Number keys 1–9 pick an option on the active visible question in single or stepped mode.
      const focusedQ = !isMultiQuestion ? first : viewMode === "step" ? activeQuestion : undefined;
      const focusedQIdx = !isMultiQuestion ? 0 : safeStepIndex;
      if (focusedQ && !skipped.has(focusedQ.id) && !e.metaKey && !e.ctrlKey && !e.altKey && /^[1-9]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        const opt = focusedQ.options[idx];
        if (opt) {
          e.preventDefault();
          handleSelectOption(focusedQ, focusedQIdx, opt.label);
          return;
        }
      }
      if (isMultiQuestion && viewMode === "step" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (e.key === "ArrowLeft" && safeStepIndex > 0) {
          e.preventDefault();
          jumpToStep(safeStepIndex - 1);
        } else if (e.key === "ArrowRight" && safeStepIndex < questions.length - 1) {
          e.preventDefault();
          jumpToStep(safeStepIndex + 1);
        }
      }
    },
    [
      activeQuestion,
      busy,
      canAnswer,
      collect,
      complete,
      first,
      handleSelectOption,
      isMultiQuestion,
      jumpToStep,
      questions.length,
      safeStepIndex,
      single,
      skipped,
      submit,
      viewMode,
    ],
  );

  // Moving by keyboard or automatic advance should keep the active step in a narrow rail.
  useEffect(() => {
    const rail = railRef.current;
    const current = rail?.children[safeStepIndex] as HTMLElement | undefined;
    if (!active || collapsed || viewMode !== "step" || !rail || !current || rail.scrollWidth <= rail.clientWidth)
      return;
    const bounds = rail.getBoundingClientRect();
    const step = current.getBoundingClientRect();
    if (step.left < bounds.left || step.right > bounds.right) {
      current.scrollIntoView?.({
        block: "nearest",
        inline: "nearest",
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    }
  }, [active, collapsed, safeStepIndex, viewMode]);

  useEffect(() => {
    const reopening = wasCollapsed.current && !collapsed;
    wasCollapsed.current = collapsed;
    if (active && reopening) dockRef.current?.querySelector<HTMLElement>("[data-qdock-focus]")?.focus();
  }, [active, collapsed]);

  if (!active || !first) return null;

  const stepped = isMultiQuestion && viewMode === "step";
  const focusIndex = stepped
    ? safeStepIndex
    : missingRequiredIndex >= 0
      ? missingRequiredIndex
      : questions.findIndex((q) => !skipped.has(q.id));

  const toggleCollapse = () => {
    if (!collapseKey) return;
    cancelAutoAdvance();
    if (
      !collapsed &&
      stepped &&
      activeQuestion &&
      missingRequiredIndex >= 0 &&
      (answeredFlags[safeStepIndex] || skipped.has(activeQuestion.id))
    ) {
      jumpToStep(missingRequiredIndex);
    }
    api.ui.getState().set((s) => ({ open: { ...s.open, [collapseKey]: !collapsed } }));
  };

  if (collapsed) {
    return (
      <div key="collapsed" className="qdock" data-variant={variant} data-collapsed="true">
        <button type="button" className="qdock-bar" onClick={toggleCollapse}>
          <span className="qdock-mark" aria-hidden="true">
            <Icon name="comment" cls="xs" />
          </span>
          <span className="qdock-bar-prompt ell">{questions[focusIndex]?.prompt ?? first.prompt}</span>
          {isMultiQuestion ? (
            <span className="qdock-position num">
              {answeredCount > 0 && (!isMessage || skipped.size > 0)
                ? t("question.answeredProgress", { done: answeredCount, total: questions.length })
                : t("question.count", { n: questions.length })}
            </span>
          ) : null}
          <span className="sr-only">{t("question.expand")}</span>
          <Icon name="down" cls="xs qdock-expand" />
        </button>
      </div>
    );
  }

  const compactTitle =
    !isMultiQuestion &&
    queueCount === 1 &&
    first.prompt.length <= 48 &&
    (!singleHeader || singleHeader === first.prompt);
  const header = sharedHeader ?? singleHeader ?? (queueCount === 1 ? t("question.title") : null);
  const canSkipOne = isMultiQuestion && item.skipPolicy === "individual";
  const skipRequest =
    item.skipPolicy && !allSkipped ? (
      <button
        type="button"
        className="qdock-skip"
        disabled={busy || !canAnswer}
        aria-label={t("question.skip")}
        aria-description={isMultiQuestion ? t("question.skipAll") : undefined}
        aria-busy={(busy && pendingChoice === "__skip__") || undefined}
        onClick={() => void submit(null, "__skip__")}
      >
        {busy && pendingChoice === "__skip__" ? <span className="spin" /> : null}
        {t("question.skip")}
      </button>
    ) : null;
  const viewToggleLabel = viewMode === "step" ? t("question.viewAll") : t("question.viewStep");
  const submitShortcut = isMacPlatform() ? "⌘↵" : "Ctrl↵";

  const renderQuestionBlock = (q: QuestionSpec, qIndex: number, showNumberBadge: boolean, showKeyHints: boolean) => {
    const isSkipped = skipped.has(q.id);
    const qPicked = picked[q.id] ?? [];
    const qOther = other[q.id] ?? "";
    const qOtherTrimmed = qOther.trim();
    const qOtherSelected =
      q.options.length > 0 &&
      (q.multiSelect ? qOtherTrimmed.length > 0 : Boolean(otherActive[q.id]) && qOtherTrimmed.length > 0);
    const trimmedHeader = q.header?.trim() || "";
    const shownInRail = isMultiQuestion && viewMode === "step" && Boolean(shortHeaderLabel(trimmedHeader));
    const perQuestionHeader =
      isMultiQuestion && trimmedHeader && trimmedHeader !== sharedHeader && !shownInRail ? trimmedHeader : null;
    const isSecret = q.fieldKind === "secret";
    const isNumber = q.fieldKind === "number";
    const secretRevealed = Boolean(revealedSecrets[q.id]);
    const inputType = isSecret ? (secretRevealed ? "text" : "password") : isNumber ? "number" : "text";
    const placeholder = t(fieldPlaceholderKey(q));

    const handleInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if (e.key !== "Enter") return;
      if (single) {
        if (qOtherTrimmed) {
          e.preventDefault();
          void submit({ [q.id]: [qOtherTrimmed] }, `other:${q.id}`);
        }
        return;
      }
      if (e.metaKey || e.ctrlKey) {
        if (complete) {
          e.preventDefault();
          void submit(collect(), "__submit__");
        }
        return;
      }
      if (isMultiQuestion && viewMode === "step") {
        e.preventDefault();
        const nextUnanswered = findNextUnanswered(qIndex, picked, other, otherActive);
        if (nextUnanswered !== -1 && nextUnanswered !== qIndex) {
          jumpToStep(nextUnanswered);
        } else if (qIndex < questions.length - 1) {
          jumpToStep(qIndex + 1);
        }
      }
    };

    const answerField =
      q.options.length > 0 ? (
        (() => {
          const optionCards = q.options.map((o, oi) => {
            const selected = qPicked.includes(o.label);
            const choiceKey = `${q.id}:${o.label}`;
            const isPendingThis = busy && pendingChoice === choiceKey;
            const presented = parseOptionPresentation(q, o, t);
            const isFocusTarget = qIndex === focusIndex && oi === 0;
            const checked = selected || isPendingThis;
            const inner = (
              <>
                <span className={`qdock-ind ${q.multiSelect ? "check" : "radio"}`} aria-hidden="true">
                  {q.multiSelect && checked ? <Icon name="check" cls="xs" /> : null}
                </span>
                <span className="qdock-opt-body">
                  <span className="qdock-opt-title">
                    <span className="qdock-opt-label">{presented.label}</span>
                    {presented.recommended ? <span className="qdock-rec">{t("question.recommended")}</span> : null}
                  </span>
                  {presented.description ? <span className="qdock-opt-desc">{presented.description}</span> : null}
                </span>
                <span className="qdock-opt-trail" aria-hidden="true">
                  {isPendingThis ? (
                    <span className="spin" />
                  ) : showKeyHints && oi < 9 ? (
                    <span className="qdock-key num">{oi + 1}</span>
                  ) : null}
                </span>
              </>
            );
            if (q.multiSelect) {
              return (
                // biome-ignore lint/a11y/useSemanticElements: concentric visual multi-select choice card with description and key hint
                <button
                  key={o.label}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  aria-busy={isPendingThis || undefined}
                  data-selected={checked ? "true" : undefined}
                  data-qdock-focus={isFocusTarget ? "true" : undefined}
                  className="qdock-opt"
                  disabled={busy || !canAnswer}
                  onClick={() => handleSelectOption(q, qIndex, o.label)}
                >
                  {inner}
                </button>
              );
            }
            return (
              // biome-ignore lint/a11y/useSemanticElements: concentric visual single-select choice card with description and key hint
              <button
                key={o.label}
                type="button"
                role="radio"
                aria-checked={checked}
                aria-busy={isPendingThis || undefined}
                data-selected={checked ? "true" : undefined}
                data-instant={single ? "true" : undefined}
                data-qdock-focus={isFocusTarget ? "true" : undefined}
                className="qdock-opt"
                disabled={busy || !canAnswer}
                onClick={() => handleSelectOption(q, qIndex, o.label)}
              >
                {inner}
              </button>
            );
          });
          const otherRow = q.allowOther ? (
            <div
              className="qdock-other"
              data-selected={qOtherSelected ? "true" : undefined}
              data-disabled={busy || !canAnswer ? "true" : undefined}
            >
              <button
                type="button"
                className="qdock-other-lead"
                tabIndex={-1}
                aria-hidden="true"
                disabled={busy || !canAnswer}
                onClick={() => otherInputRefs.current[q.id]?.focus()}
              >
                <span className={`qdock-ind ${q.multiSelect ? "check" : "radio"}`}>
                  {q.multiSelect && qOtherSelected ? <Icon name="check" cls="xs" /> : null}
                </span>
              </button>
              <input
                ref={(el) => {
                  otherInputRefs.current[q.id] = el;
                }}
                type={inputType}
                inputMode={isNumber ? "decimal" : undefined}
                className="qdock-other-input"
                placeholder={placeholder}
                aria-label={placeholder}
                value={qOther}
                disabled={busy || !canAnswer}
                onFocus={() => handleOtherFocus(q)}
                onChange={(e) => handleOtherChange(q, e.target.value)}
                onKeyDown={handleInputKeyDown}
              />
              {qOther.length > 0 && !busy ? (
                <button
                  type="button"
                  className="ibtn xs qdock-clear"
                  aria-label={t("question.clear")}
                  onClick={() => handleOtherChange(q, "")}
                >
                  <Icon name="x" cls="xs" />
                </button>
              ) : null}
              {single ? (
                <button
                  type="button"
                  className={`qdock-inline-send${qOtherTrimmed ? " is-ready" : ""}`}
                  disabled={busy || !canAnswer || !qOtherTrimmed}
                  aria-busy={(busy && pendingChoice === `other:${q.id}`) || undefined}
                  aria-label={t("question.answer")}
                  onClick={() => void submit({ [q.id]: [qOtherTrimmed] }, `other:${q.id}`)}
                >
                  {busy && pendingChoice === `other:${q.id}` ? <span className="spin" /> : <Icon name="up" cls="xs" />}
                </button>
              ) : null}
            </div>
          ) : null;

          if (q.multiSelect) {
            return (
              <fieldset className="qdock-opts" aria-label={q.prompt}>
                {optionCards}
                {otherRow}
              </fieldset>
            );
          }
          return (
            <div
              className="qdock-opts"
              role="radiogroup"
              aria-label={q.prompt}
              data-compact={
                (q.options.length === 2 && q.options.every((o) => !o.description && o.label.length <= 12)) || undefined
              }
              data-paired={
                q.options.length === 2 &&
                q.options.every((o) => o.label.length <= 32) &&
                (isMessage ||
                  (isMultiQuestion &&
                    item.skipPolicy === "individual" &&
                    q.options.every((o) => (o.description?.length ?? 0) <= 48)))
                  ? "true"
                  : undefined
              }
            >
              {optionCards}
              {otherRow}
            </div>
          );
        })()
      ) : (
        <div className="qdock-field" data-disabled={busy || !canAnswer ? "true" : undefined}>
          <input
            ref={(el) => {
              otherInputRefs.current[q.id] = el;
            }}
            type={inputType}
            inputMode={isNumber ? "decimal" : undefined}
            className="qdock-field-input"
            placeholder={placeholder}
            aria-label={q.prompt}
            data-qdock-focus={qIndex === focusIndex ? "true" : undefined}
            value={qOther}
            disabled={busy || !canAnswer}
            onChange={(e) => handleOtherChange(q, e.target.value)}
            onKeyDown={handleInputKeyDown}
          />
          {isSecret ? (
            <button
              type="button"
              className="ibtn xs qdock-secret-toggle"
              aria-label={secretRevealed ? t("question.hideSecret") : t("question.showSecret")}
              data-tip={secretRevealed ? t("question.hideSecret") : t("question.showSecret")}
              onClick={() => setRevealedSecrets((prev) => ({ ...prev, [q.id]: !secretRevealed }))}
            >
              <Icon name={secretRevealed ? "unlock" : "lock"} cls="xs" />
            </button>
          ) : null}
          {qOther.length > 0 && !busy ? (
            <button
              type="button"
              className="ibtn xs qdock-clear"
              aria-label={t("question.clear")}
              onClick={() => handleOtherChange(q, "")}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
          {single ? (
            <button
              type="button"
              className={`qdock-inline-send${qOtherTrimmed ? " is-ready" : ""}`}
              disabled={busy || !canAnswer || !qOtherTrimmed}
              aria-busy={(busy && pendingChoice === `other:${q.id}`) || undefined}
              aria-label={t("question.answer")}
              onClick={() => void submit({ [q.id]: [qOtherTrimmed] }, `other:${q.id}`)}
            >
              {busy && pendingChoice === `other:${q.id}` ? <span className="spin" /> : <Icon name="up" cls="xs" />}
            </button>
          ) : null}
        </div>
      );

    return (
      <section
        className="qdock-section"
        key={q.id}
        data-skipped={isSkipped || undefined}
        ref={(el) => {
          sectionRefs.current[q.id] = el;
        }}
      >
        {!compactTitle || q.multiSelect || q.description ? (
          <div className="qdock-qhead">
            {!compactTitle ? (
              <div className="qdock-qtitle-row">
                {showNumberBadge ? (
                  <span className="qdock-qnum num" aria-hidden="true">
                    {qIndex + 1}
                  </span>
                ) : null}
                <h4 className="qdock-prompt" id={`${promptId}-${qIndex}`}>
                  {q.prompt}
                </h4>
                {canSkipOne ? (
                  <button
                    type="button"
                    className="qdock-skip-one"
                    disabled={busy || !canAnswer}
                    aria-label={isSkipped ? t("question.undoSkip") : t("question.skipOne")}
                    aria-describedby={`${promptId}-${qIndex}`}
                    data-qdock-focus={isSkipped && (stepped || (allSkipped && qIndex === 0)) ? "true" : undefined}
                    data-tip={isSkipped ? undefined : t("question.skip")}
                    onClick={(event) => toggleSkipped(q, qIndex, event.detail === 0)}
                  >
                    {isSkipped ? (
                      <>
                        <Icon name="undo" cls="xs" />
                        {t("question.undoSkip")}
                      </>
                    ) : (
                      <Icon name="minus" cls="xs" />
                    )}
                  </button>
                ) : null}
              </div>
            ) : null}
            {!isSkipped && (perQuestionHeader || q.multiSelect || (hasMixedRequired && q.required === false)) ? (
              <div className="qdock-tags">
                {perQuestionHeader ? <span className="qdock-tag">{perQuestionHeader}</span> : null}
                {q.multiSelect ? <span className="qdock-tag is-accent">{t("question.multiSelect")}</span> : null}
                {hasMixedRequired && q.required === false ? (
                  <span className="qdock-tag">{t("question.optional")}</span>
                ) : null}
              </div>
            ) : null}
            {!isSkipped && q.description ? <p className="qdock-desc">{q.description}</p> : null}
          </div>
        ) : null}

        {!isSkipped && q.fieldKind === "url" && q.url ? (
          <a
            className="qdock-url"
            href={q.url}
            rel="noopener noreferrer"
            onClick={(e) => {
              e.preventDefault();
              const href = q.url;
              if (!href) return;
              if (onLink) onLink(href);
              else openExternalUrl(href, api?.platform);
            }}
          >
            <Icon name="globe" cls="xs" />
            <span className="qdock-url-text mono ell">{q.url}</span>
            <span className="qdock-url-open">
              {t("question.openLink")}
              <Icon name="externalLink" cls="xs" />
            </span>
          </a>
        ) : null}

        {canSkipOne && viewMode === "all" ? (
          <Collapsible open={!isSkipped} className="qdock-answer">
            {answerField}
          </Collapsible>
        ) : isSkipped ? null : (
          answerField
        )}
      </section>
    );
  };

  const controls = (
    <div className="qdock-controls">
      {single ? skipRequest : null}
      {isMultiQuestion ? (
        <button
          type="button"
          className="ibtn sm qdock-mode-btn"
          data-tip={viewToggleLabel}
          aria-label={viewToggleLabel}
          onClick={() => {
            cancelAutoAdvance();
            setViewMode((m) => (m === "step" ? "all" : "step"));
          }}
        >
          <Icon name={stepped ? "list" : "panels"} cls="sm" />
        </button>
      ) : null}
      {collapsible ? (
        <button
          type="button"
          className="ibtn sm qdock-collapse-btn"
          data-tip={t("question.collapse")}
          aria-label={t("question.collapse")}
          onClick={toggleCollapse}
        >
          <Icon name="down" cls="xs" />
        </button>
      ) : null}
    </div>
  );

  const rail = stepped ? (
    <ol ref={railRef} className="qdock-rail" aria-label={t("question.title")}>
      {questions.map((q, idx) => {
        const active = idx === safeStepIndex;
        const done = answeredFlags[idx];
        const topic = q.header?.trim() && q.header.trim() !== sharedHeader ? shortHeaderLabel(q.header) : null;
        return (
          <li key={q.id} data-active={active ? "true" : undefined} data-done={done ? "true" : undefined}>
            <button
              type="button"
              aria-current={active ? "step" : undefined}
              aria-label={`${t("question.stepLabel", { n: idx + 1 })}: ${q.prompt}${skipped.has(q.id) ? ` · ${t("question.skipped")}` : ""}`}
              title={q.prompt}
              disabled={busy}
              onClick={() => jumpToStep(idx)}
            >
              {topic || skipped.has(q.id) || done ? (
                <span className="qdock-rail-num num" aria-hidden="true">
                  {skipped.has(q.id) ? <Icon name="minus" cls="xs" /> : done ? <Icon name="check" cls="xs" /> : idx + 1}
                </span>
              ) : null}
              <span className="qdock-rail-lbl ell">{topic ?? t("question.stepLabel", { n: idx + 1 })}</span>
            </button>
          </li>
        );
      })}
    </ol>
  ) : null;

  return (
    /* biome-ignore lint/a11y/noStaticElementInteractions: scoped keyboard navigation (1-9, arrow step, Cmd/Ctrl+Enter submit) within QuestionDock */
    <div
      key="expanded"
      ref={dockRef}
      className="qdock"
      data-variant={variant}
      data-mode={item.mode}
      data-multi={isMultiQuestion ? "true" : undefined}
      onKeyDown={handleDockKeyDown}
    >
      {!isMultiQuestion || sharedHeader || queueCount > 1 ? (
        <div className="qdock-top">
          {compactTitle ? (
            <h4 className="qdock-prompt">{first.prompt}</h4>
          ) : (
            <>
              <span className="qdock-mark" aria-hidden="true">
                <Icon name="comment" cls="xs" />
              </span>
              {header ? <span className="qdock-eyebrow ell">{header}</span> : null}
              {stepped ? (
                <span className="qdock-position num">
                  {safeStepIndex + 1} / {questions.length}
                </span>
              ) : null}
            </>
          )}
          {queueCount > 1 ? (
            <span className="qdock-pill is-queue num">{t("question.queuedMore", { n: queueCount - 1 })}</span>
          ) : null}
          {!isMultiQuestion ? controls : null}
        </div>
      ) : null}

      {stepped ? (
        <div className="qdock-navigation">
          {rail}
          {questions.length > 3 ? (
            <div className="qdock-stepper">
              <button
                type="button"
                className="qdock-step-btn"
                disabled={busy || safeStepIndex === 0}
                aria-label={t("question.prev")}
                data-tip={t("question.prev")}
                onClick={() => jumpToStep(safeStepIndex - 1)}
              >
                <Icon name="left" cls="xs" />
              </button>
              <button
                type="button"
                className="qdock-step-btn"
                disabled={busy || safeStepIndex >= questions.length - 1}
                aria-label={t("question.next")}
                data-tip={t("question.next")}
                onClick={() => jumpToStep(safeStepIndex + 1)}
              >
                <Icon name="chev" cls="xs" />
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {isMultiQuestion && viewMode === "all" ? (
        <div className="qdock-all-scroll">{questions.map((q, idx) => renderQuestionBlock(q, idx, true, false))}</div>
      ) : activeQuestion ? (
        <div key={activeQuestion.id} className="qdock-stage" data-dir={isMultiQuestion ? stepDir : undefined}>
          {renderQuestionBlock(activeQuestion, safeStepIndex, false, true)}
        </div>
      ) : null}

      {!single ? (
        <div className="qdock-foot">
          <div className="qdock-foot-l">
            {isMultiQuestion ? controls : null}
            {allSkipped ? null : isMultiQuestion ? (
              complete ? (
                <span className="qdock-status is-ready">
                  <Icon name="check" cls="xs" />
                  <span className="qdock-status-detail">
                    {answeredCount === questions.length
                      ? t("question.allAnswered")
                      : t("question.answeredProgress", { done: answeredCount, total: questions.length })}
                  </span>
                  <span className="qdock-status-short num">
                    {answeredCount}/{questions.length}
                  </span>
                </span>
              ) : missingRequiredCount > 0 && missingRequiredIndex !== -1 ? (
                <button
                  type="button"
                  className="qdock-status is-pending"
                  aria-label={t("question.remaining", { n: missingRequiredCount })}
                  disabled={busy}
                  onClick={() => {
                    if (viewMode === "step") {
                      jumpToStep(missingRequiredIndex);
                    } else {
                      const missingQ = questions[missingRequiredIndex];
                      const el = missingQ ? sectionRefs.current[missingQ.id] : null;
                      el?.scrollIntoView?.({
                        behavior: prefersReducedMotion() ? "auto" : "smooth",
                        block: "nearest",
                      });
                      if (missingQ) otherInputRefs.current[missingQ.id]?.focus({ preventScroll: true });
                    }
                  }}
                >
                  <span className="qdock-status-detail">{t("question.remaining", { n: missingRequiredCount })}</span>
                  <span className="qdock-status-short num" aria-hidden="true">
                    {answeredCount}/{questions.length}
                  </span>
                  <Icon name="chev" cls="xs" />
                </button>
              ) : (
                <span className="qdock-status">
                  <span className="qdock-status-detail">
                    {t("question.answeredProgress", { done: answeredCount, total: questions.length })}
                  </span>
                  <span className="qdock-status-short num">
                    {answeredCount}/{questions.length}
                  </span>
                </span>
              )
            ) : first.multiSelect ? (
              <span className="qdock-status num">
                {(() => {
                  const n = (picked[first.id]?.length ?? 0) + (other[first.id]?.trim() ? 1 : 0);
                  return n > 0 ? t("question.selectedCount", { n }) : t("question.multiSelect");
                })()}
              </span>
            ) : null}
          </div>

          <div className="qdock-actions">
            {skipRequest}
            <button
              type="button"
              className="btn sm primary qdock-submit"
              disabled={busy || !canAnswer || !complete}
              aria-description={allSkipped ? t("question.skipAll") : undefined}
              aria-busy={(busy && pendingChoice === "__submit__") || undefined}
              onClick={() => void submit(collect(), "__submit__")}
            >
              {busy && pendingChoice === "__submit__" ? <span className="spin" /> : null}
              <span>{allSkipped ? t("question.skip") : isMessage ? t("common.send") : t("question.submit")}</span>
              {complete && !busy && !allSkipped ? <kbd className="qdock-kbd">{submitShortcut}</kbd> : null}
            </button>
          </div>
        </div>
      ) : null}

      {err ? (
        <div className="inline-err qdock-err" role="alert">
          <Icon name="info" cls="xs" />
          <span>{err}</span>
        </div>
      ) : null}
    </div>
  );
}
