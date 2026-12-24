// The composer keeps one question visible while other requests wait with their own drafts.
import "./question-dock.css";
import type { ItemOf, QuestionSpec } from "@ramulus/core";
import { type KeyboardEvent, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useOnlineStatus } from "../host/use-connection-state.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { openExternalUrl } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { isMacPlatform } from "../state/shortcuts.ts";
import { useUi } from "../state/ui-store.ts";
import { parseOptionPresentation } from "./model/question-format.ts";
import { prefersReducedMotion } from "./use-smooth-stream.ts";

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
  queued = items,
  onAnswer,
  active = true,
  queueCount,
  ...props
}: Omit<QuestionDockProps, "item"> & {
  items: ItemOf<"question">[];
  /** A question left in the thread keeps its draft but cannot take the dock automatically. */
  queued?: ItemOf<"question">[] | undefined;
}) {
  const t = useT();
  // Keep the keyed forms mounted for rollback, but give the next request the dock immediately.
  // Native request IDs can be reused, so only suppress the submitted conversation item.
  const [submitted, setSubmitted] = useState<string[]>([]);
  const ready = queued.filter((item) => !item.replyPending && !submitted.includes(item.id));
  const submit: QuestionDockProps["onAnswer"] = async (item, answers) => {
    setSubmitted((ids) => [...ids.filter((id) => items.some((entry) => entry.id === id)), item.id]);
    let error: string | null;
    try {
      error = await onAnswer(item, answers);
    } catch (caught) {
      error = formatUserError(caught, t);
    }
    if (error !== null) setSubmitted((ids) => ids.filter((id) => id !== item.id));
    return error;
  };
  return items.map((item) => (
    <QuestionRequest
      key={item.id}
      item={item}
      active={active && item.id === ready[0]?.id}
      queueCount={queueCount ?? ready.length}
      onAnswer={submit}
      {...props}
    />
  ));
}

function fieldPlaceholderKey(
  q: QuestionSpec,
): "question.other" | "question.numberPlaceholder" | "question.secretPlaceholder" | "question.inputPlaceholder" {
  if (q.options.length > 0) return "question.other";
  if (q.fieldKind === "number") return "question.numberPlaceholder";
  if (q.fieldKind === "secret") return "question.secretPlaceholder";
  return "question.inputPlaceholder";
}

interface Draft {
  picked: string[];
  text: string;
  skipped: boolean;
}

// Create a suggestion only when its question is reached. A lone suggestion can be a writing hint.
function newDraft(q: QuestionSpec, message: boolean): Draft {
  const first = q.options[0];
  const picked = message && !q.multiSelect && first && q.options.length > 1 ? [first.label] : [];
  return { picked, text: "", skipped: false };
}

function valuesFor(q: QuestionSpec, draft: Draft): string[] {
  if (draft.skipped) return [];
  const text = draft.text.trim();
  if (!text || (!q.multiSelect && draft.picked.length) || draft.picked.includes(text)) return draft.picked;
  return [...draft.picked, text];
}

function collectAnswers(
  questions: QuestionSpec[],
  drafts: ReadonlyMap<string, Draft>,
  current: QuestionSpec,
  draft: Draft,
) {
  const entries = questions.flatMap((row) => {
    const saved = row.id === current.id ? draft : drafts.get(row.id);
    if (!saved) return [];
    const selected = valuesFor(row, saved);
    return selected.length || saved.skipped ? [[row.id, selected] as const] : [];
  });
  // The Host distinguishes an accepted empty form from a group containing only skipped fields.
  if (entries.length && entries.every(([, values]) => !values.length)) return null;
  return Object.fromEntries(entries);
}

export function QuestionDock({ item, ...props }: QuestionDockProps) {
  return <QuestionQueue items={[item]} {...props} />;
}

function QuestionRequest({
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
  const disabled = !enabled || !online || !!item.replyPending;
  const collapseKey = variant === "dock" && target ? `qdock:${target}:${item.requestId}` : null;
  const collapsed = useUi((s) => (collapseKey ? !!s.open[collapseKey] : false));

  const { questions } = item;
  const isMessage = item.mode === "message";
  const multiple = questions.length > 1;
  const [index, setIndex] = useState(0);
  const [direction, setDirection] = useState<"fwd" | "back">();
  const [drafts, setDrafts] = useState(() => new Map<string, Draft>());
  const [secretRevealed, setSecretRevealed] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const autoAdvance = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const focusNext = useRef<number | null>(null);
  const question = questions[index];

  const cancelAdvance = useCallback(() => {
    if (autoAdvance.current !== null) clearTimeout(autoAdvance.current);
    autoAdvance.current = null;
  }, []);

  useEffect(() => {
    if (!active || disabled || collapsed) cancelAdvance();
    return cancelAdvance;
  }, [active, disabled, collapsed, cancelAdvance]);

  const skipped = !!question && drafts.get(question.id)?.skipped === true;
  const wasCollapsed = useRef(collapsed);
  useLayoutEffect(() => {
    const opening = wasCollapsed.current && !collapsed;
    wasCollapsed.current = collapsed;
    if (active && !collapsed) {
      const target = dockRef.current?.querySelector<HTMLElement>("[data-qdock-focus]");
      if (opening || focusNext.current === index) target?.focus({ preventScroll: true });
      // Returning to a long list should reveal the earlier choice, including on touch screens.
      if (!skipped && (opening || direction === "back")) {
        target
          ?.closest(".qdock-opt, .qdock-other, .qdock-field")
          ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
    }
    focusNext.current = null;
  }, [active, collapsed, direction, index, skipped]);

  if (!active || !question) return null;
  const q = question;
  const draft = drafts.get(q.id) ?? newDraft(q, isMessage);
  const values = valuesFor(q, draft);
  const instant = !multiple && q.required !== false && !q.multiSelect && !(isMessage && q.options.length);
  const canSkipStep = multiple && item.skipPolicy === "individual";
  const hasNext = index + 1 < questions.length;
  const answers = !hasNext && !instant ? collectAnswers(questions, drafts, q, draft) : undefined;
  // An optional blank after only skips still needs an explicit skip before cancelling the group.
  const allSkipped = skipped && answers === null;
  const canProceed = skipped || values.length > 0 || (q.required === false && answers !== null);
  const label = hasNext
    ? t("question.next")
    : allSkipped
      ? t("question.skip")
      : isMessage
        ? t("common.send")
        : t("question.submit");

  function updateDraft(next: Partial<Draft>) {
    cancelAdvance();
    setErr(null);
    setDrafts((prev) => new Map(prev).set(q.id, { ...draft, ...next }));
  }

  function goTo(next: number, focus: boolean) {
    cancelAdvance();
    if (!questions[next]) return;
    // Commit only this visited step. Never send an answer while moving between questions.
    setDrafts((prev) => (prev.has(q.id) ? prev : new Map(prev).set(q.id, draft)));
    setDirection(next > index ? "fwd" : "back");
    focusNext.current = focus ? next : null;
    setSecretRevealed(false);
    setErr(null);
    setIndex(next);
  }

  function toggleSkip(byKeyboard: boolean) {
    setSecretRevealed(false);
    updateDraft({ skipped: !skipped });
    if (!skipped && hasNext) goTo(index + 1, byKeyboard);
    else focusNext.current = byKeyboard ? index : null;
  }

  async function submit(answers: Record<string, string[]> | null) {
    if (disabled) return;
    cancelAdvance();
    setSecretRevealed(false);
    setErr(null);
    const error = await onAnswer(item, answers);
    if (error && isMessage && answers === null && collapseKey) {
      // A failed dismissal still needs a visible retry path without reopening the full form.
      api.ui.getState().set((s) => ({ open: { ...s.open, [collapseKey]: true } }));
    }
    setErr(error);
  }

  function proceed(byKeyboard: boolean) {
    if (disabled || !canProceed) return;
    if (hasNext) {
      goTo(index + 1, byKeyboard);
      return;
    }
    if (answers !== undefined) void submit(answers);
  }

  function selectOption(option: string, byKeyboard: boolean) {
    if (disabled || skipped) return;
    if (instant) {
      void submit({ [q.id]: [option] });
      return;
    }
    const picked = draft.picked;
    if (q.multiSelect) {
      updateDraft({ picked: picked.includes(option) ? picked.filter((v) => v !== option) : [...picked, option] });
      return;
    }
    updateDraft({ picked: [option] });
    if (hasNext) {
      autoAdvance.current = setTimeout(() => goTo(index + 1, byKeyboard), prefersReducedMotion() ? 0 : 185);
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.defaultPrevented || disabled || collapsed || e.nativeEvent.isComposing || e.keyCode === 229) return;
    const inInput = e.target instanceof HTMLInputElement;
    if (e.key === "Enter" && (inInput || e.metaKey || e.ctrlKey)) {
      if (inInput && instant) {
        e.preventDefault();
        if (draft.text.trim()) void submit({ [q.id]: [draft.text.trim()] });
      } else if (!instant && (hasNext || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        proceed(true);
      }
      return;
    }
    if (inInput || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowLeft" && index > 0) {
      e.preventDefault();
      goTo(index - 1, true);
    } else if (e.key === "ArrowRight" && hasNext && canProceed) {
      e.preventDefault();
      goTo(index + 1, true);
    } else if (!skipped && /^[1-9]$/.test(e.key)) {
      const option = q.options[Number(e.key) - 1];
      if (option) {
        e.preventDefault();
        selectOption(option.label, true);
      }
    }
  }

  function toggleCollapse() {
    if (!collapseKey) return;
    cancelAdvance();
    setSecretRevealed(false);
    api.ui.getState().set((s) => ({ open: { ...s.open, [collapseKey]: !collapsed } }));
  }

  const closeLabel = t("common.cancel");
  const title = q.header?.trim();
  const showTopic = title && !q.prompt.includes(title);
  const description = q.description?.trim();
  const showDescription = description && description !== title && description !== q.prompt.trim();
  const other = q.options.length > 0;
  const textSelected = !!draft.text.trim() && (q.multiSelect || !draft.picked.length);
  const placeholder = t(fieldPlaceholderKey(q));
  const secret = q.fieldKind === "secret";
  const number = q.fieldKind === "number";
  const field = (
    <div
      className={other ? "qdock-other" : "qdock-field"}
      data-selected={(other && textSelected) || undefined}
      data-disabled={disabled || undefined}
    >
      {other ? (
        <button
          type="button"
          className="qdock-other-lead"
          tabIndex={-1}
          aria-hidden="true"
          disabled={disabled}
          onClick={() => fieldRef.current?.focus()}
        >
          <span className={`qdock-ind ${q.multiSelect ? "check" : "radio"}`}>
            {q.multiSelect && textSelected ? <Icon name="check" cls="xs" /> : null}
          </span>
        </button>
      ) : null}
      <input
        ref={fieldRef}
        type={secret && !secretRevealed ? "password" : number ? "number" : "text"}
        inputMode={number ? "decimal" : undefined}
        className={other ? "qdock-other-input" : "qdock-field-input"}
        placeholder={placeholder}
        aria-label={other ? placeholder : q.prompt}
        data-qdock-focus={!other || textSelected || undefined}
        value={draft.text}
        disabled={disabled}
        onFocus={() => {
          cancelAdvance();
          if (!q.multiSelect && draft.picked.length && draft.text.trim()) updateDraft({ picked: [] });
        }}
        onChange={(e) => updateDraft({ text: e.target.value, picked: q.multiSelect ? draft.picked : [] })}
      />
      {secret ? (
        <button
          type="button"
          className="ibtn xs qdock-secret-toggle"
          aria-label={secretRevealed ? t("question.hideSecret") : t("question.showSecret")}
          data-tip={secretRevealed ? t("question.hideSecret") : t("question.showSecret")}
          onClick={() => setSecretRevealed(!secretRevealed)}
        >
          <Icon name={secretRevealed ? "unlock" : "lock"} cls="xs" />
        </button>
      ) : null}
      {instant ? (
        <button
          type="button"
          className={`qdock-inline-send${textSelected ? " is-ready" : ""}`}
          disabled={disabled || !textSelected}
          aria-label={t("question.answer")}
          onClick={() => void submit({ [q.id]: [draft.text.trim()] })}
        >
          <Icon name="up" cls="xs" />
        </button>
      ) : null}
    </div>
  );

  const options = q.options.map((option, i) => {
    const selected = draft.picked.includes(option.label);
    const presented = parseOptionPresentation(q, option, t);
    const focus = !textSelected && (draft.picked.length ? draft.picked[0] === option.label : i === 0);
    return (
      // biome-ignore lint/a11y/useAriaPropsSupportedByRole: Both dynamic roles, radio and checkbox, require aria-checked.
      <button
        key={option.label}
        type="button"
        role={q.multiSelect ? "checkbox" : "radio"}
        aria-checked={selected}
        aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
        data-selected={selected || undefined}
        data-instant={instant || undefined}
        data-qdock-focus={focus || undefined}
        className="qdock-opt"
        disabled={disabled}
        onClick={(event) => selectOption(option.label, event.detail === 0)}
      >
        <span className={`qdock-ind ${q.multiSelect ? "check" : "radio"}`} aria-hidden="true">
          {q.multiSelect && selected ? <Icon name="check" cls="xs" /> : null}
        </span>
        <span className="qdock-opt-body">
          <span className="qdock-opt-title">
            <span className="qdock-opt-label">{presented.label}</span>
            {presented.recommended ? <span className="qdock-rec">{t("question.recommended")}</span> : null}
          </span>
          {presented.description && presented.description !== presented.label ? (
            <span className="qdock-opt-desc">{presented.description}</span>
          ) : null}
        </span>
      </button>
    );
  });
  const shortPair = q.options.length === 2 && q.options.every((o) => !o.description && o.label.length <= 12);
  const shortTrio =
    variant === "dock" &&
    q.options.length === 3 &&
    q.options.every((o) => o.label.length <= 32 && (o.description?.length ?? 0) <= 48);
  const paired =
    q.options.length === 2 &&
    q.options.every((o) => o.label.length <= 32) &&
    (isMessage || (canSkipStep && q.options.every((o) => (o.description?.length ?? 0) <= 48)));
  const collapseLabel = collapsed ? t("question.expand") : t("question.collapse");
  const showTags = showTopic || q.multiSelect || q.required === false || queueCount > 1;

  return (
    /* biome-ignore lint/a11y/noStaticElementInteractions: Keyboard shortcuts are scoped to the active question. */
    <div
      ref={dockRef}
      className="qdock"
      data-request-id={item.requestId}
      data-variant={variant}
      data-mode={item.mode}
      data-collapsed={collapsed || undefined}
      data-multi={multiple || undefined}
      data-skipped={skipped || undefined}
      onKeyDown={onKeyDown}
    >
      <div className="qdock-top">
        {collapseKey ? (
          <button
            type="button"
            className="qdock-collapse-btn"
            aria-expanded={!collapsed}
            aria-label={collapseLabel}
            data-tip={collapseLabel}
            onClick={toggleCollapse}
          >
            <Icon name="down" cls="xs" />
          </button>
        ) : null}
        <h4 id={promptId} className={`qdock-prompt${collapsed ? " ell" : ""}`} aria-live="polite">
          {collapsed ? (
            <button type="button" className="qdock-bar ell" tabIndex={-1} onClick={toggleCollapse}>
              {q.prompt}
            </button>
          ) : (
            q.prompt
          )}
        </h4>
        {multiple ? (
          <span className="qdock-position num" aria-current="step">
            {t("wizard.stepOf", { current: index + 1, total: questions.length })}
          </span>
        ) : null}
        {item.skipPolicy ? (
          <button
            type="button"
            className="ibtn sm qdock-close"
            data-tip={closeLabel}
            aria-label={closeLabel}
            aria-description={multiple ? t("question.skipAll") : t("question.skip")}
            disabled={disabled}
            onClick={() => void submit(null)}
          >
            <Icon name="x" cls="sm" />
          </button>
        ) : null}
      </div>
      {!collapsed && !skipped ? (
        <div key={q.id} className="qdock-stage" data-dir={direction}>
          {showTags ? (
            <div className="qdock-tags">
              {showTopic ? <span className="qdock-tag">{title}</span> : null}
              {q.multiSelect ? <span className="qdock-tag">{t("question.multiSelect")}</span> : null}
              {q.required === false ? <span className="qdock-tag">{t("question.optional")}</span> : null}
              {queueCount > 1 ? (
                <span className="qdock-tag is-queue">{t("question.queuedMore", { n: queueCount - 1 })}</span>
              ) : null}
            </div>
          ) : null}
          {showDescription ? <p className="qdock-desc">{description}</p> : null}
          {q.fieldKind === "url" && q.url ? (
            <a
              className="qdock-url"
              href={q.url}
              rel="noopener noreferrer"
              onClick={(e) => {
                e.preventDefault();
                if (!q.url) return;
                if (onLink) onLink(q.url);
                else openExternalUrl(q.url, api?.platform);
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
          {!other ? (
            field
          ) : q.multiSelect ? (
            <fieldset className="qdock-opts" aria-label={q.prompt}>
              {options}
              {q.allowOther ? field : null}
            </fieldset>
          ) : (
            <div
              className="qdock-opts"
              role="radiogroup"
              aria-label={q.prompt}
              data-compact={shortPair || undefined}
              data-paired={paired || undefined}
              data-trio={shortTrio || undefined}
            >
              {options}
              {q.allowOther ? field : null}
            </div>
          )}
        </div>
      ) : null}
      {!collapsed && !instant ? (
        <div className="qdock-foot">
          {index > 0 ? (
            <button
              type="button"
              className="qdock-back"
              aria-label={t("question.prev")}
              onClick={(event) => goTo(index - 1, event.detail === 0)}
            >
              <Icon name="left" cls="xs" />
              <span>{t("question.prev")}</span>
            </button>
          ) : null}
          <div className="qdock-actions">
            {canSkipStep ? (
              <button
                type="button"
                className="qdock-skip"
                aria-describedby={promptId}
                data-qdock-focus={skipped || undefined}
                disabled={disabled}
                onClick={(event) => toggleSkip(event.detail === 0)}
              >
                {skipped ? t("question.undoSkip") : t("question.skip")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn sm primary qdock-submit"
              aria-label={label}
              aria-description={allSkipped ? t("question.skipAll") : undefined}
              aria-keyshortcuts="Control+Enter Meta+Enter"
              disabled={disabled || !canProceed}
              onClick={(event) => proceed(event.detail === 0)}
            >
              <span>{label}</span>
              {canProceed && !allSkipped ? <kbd className="qdock-kbd">{isMacPlatform() ? "⌘↵" : "Ctrl↵"}</kbd> : null}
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
