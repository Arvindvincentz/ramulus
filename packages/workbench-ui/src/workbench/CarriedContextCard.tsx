// Dedicated thread surfaces for context-carried forks (`CarriedContextCard`) and native fork boundaries (`ForkMarker`).
// Follows DESIGN.md concentric geometry (--radius-card: 22px, --radius-control: 16px, --radius-nav: 12px, --radius-pill: 999px)
// and palette-adaptive semantic tokens across all 6 light/dark themes.
import {
  type ContextCarryPreset,
  type ForkFallbackReason,
  formatNativeSessionUri,
  type ItemOf,
  parseSessionIdentifier,
  unscopeIdentifier,
} from "@ramulus/core";
import { memo, useContext, useEffect, useMemo, useState } from "react";
import { useOptionalHostTree } from "../host.tsx";
import { type T, useT } from "../i18n.tsx";
import { ExecMark, Icon } from "../icons.tsx";
import { Markdown } from "../markdown.tsx";
import { openRamulusUri } from "../model/ramulus-navigation.ts";
import { ShellContext } from "../shell/context.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { SessionIdBadge } from "./EntityIdChip.tsx";
import type { ThreadActions } from "./Thread.tsx";

const CONTEXT_PRESETS: readonly ContextCarryPreset[] = ["compact", "standard", "full"];

export function formatContextTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

function formatCarriedReason(
  t: T,
  reason: ForkFallbackReason | null | undefined,
  opts: { executor: string; turn: number; title: string },
): string | null {
  if (!reason) return null;
  switch (reason) {
    case "unsupported_executor":
      return t("ctx.reason.unsupported_executor", { executor: opts.executor });
    case "unsupported_turn_fork":
      return t("ctx.reason.unsupported_turn_fork", { executor: opts.executor, turn: opts.turn });
    case "no_native_session":
      return t("ctx.reason.no_native_session");
    case "empty_session":
      return t("ctx.reason.empty_session");
    case "session_expired":
      return t("ctx.reason.session_expired");
    case "cross_executor":
      return t("ctx.reason.cross_executor", { executor: opts.executor });
    case "cross_workspace":
      return t("ctx.reason.cross_workspace");
    case "running_source":
      return t("ctx.reason.running_source");
    case "user_selected":
      return t("ctx.reason.user_selected");
    case "handoff":
      return t("ctx.reason.handoff", { title: opts.title });
    case "executor_switch":
      return t("ctx.reason.executor_switch");
  }
}

export const CarriedContextCard = memo(function CarriedContextCard({
  item,
  actions,
  fresh = false,
  findState,
}: {
  item: ItemOf<"carried_context">;
  actions: ThreadActions;
  fresh?: boolean;
  findState?: "active" | "match" | undefined;
}) {
  const t = useT();
  const { bundle, switchMeta } = item;
  const isSwitch = Boolean(switchMeta);
  const isPending = item.deliveryStatus === "pending";
  const isSkipped = item.deliveryStatus === "skipped" || (isPending && Boolean(item.skipContext));
  const [expanded, setExpanded] = useState(false);
  const [customizing, setCustomizing] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftMarkdown, setDraftMarkdown] = useState(bundle.markdown);
  const [busyPreset, setBusyPreset] = useState<ContextCarryPreset | null>(null);
  const [busyAction, setBusyAction] = useState<"skip" | "revert" | null>(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const shell = useContext(ShellContext);
  const executors = useOptionalHostTree((s) => s.executors, null);
  const resolveExecName = (id: string | null | undefined, fallback?: string): string => {
    if (!id) return fallback ?? "";
    const unscoped = unscopeIdentifier(id);
    return (
      executors?.find((e) => e.id === id || unscopeIdentifier(e.id) === unscoped)?.name ??
      (unscopeIdentifier(actions.agent.executor) === unscoped ? actions.executorName : undefined) ??
      fallback ??
      unscoped
    );
  };
  const nativeSourceSession = useMemo(() => {
    const parsed = parseSessionIdentifier(bundle.sourceAgentId, {
      allowBareAgentId: false,
      allowUnknownExecutorPrefix: true,
    });
    return parsed?.kind === "native" ? parsed : null;
  }, [bundle.sourceAgentId]);
  const sourceExecName = resolveExecName(bundle.sourceExecutor);
  const switchFromName = switchMeta ? resolveExecName(switchMeta.fromExecutor) : "";
  const switchToName = switchMeta ? resolveExecName(switchMeta.toExecutor) : "";

  // Lock editor immediately once the turn commits this snapshot.
  useEffect(() => {
    if (!isPending && editing) setEditing(false);
  }, [editing, isPending]);

  useEffect(() => {
    if (!editing) setDraftMarkdown(bundle.markdown);
  }, [bundle.markdown, editing]);

  const reasonText = useMemo(
    () =>
      isSwitch
        ? null
        : formatCarriedReason(t, item.reason, {
            executor: sourceExecName,
            turn: bundle.upToTurnIndex || bundle.turnCount,
            title: bundle.sourceTitle,
          }),
    [bundle.sourceTitle, bundle.turnCount, bundle.upToTurnIndex, isSwitch, item.reason, sourceExecName, t],
  );

  const sourceLabel =
    bundle.turnCount > 0 && bundle.upToTurnIndex > 0
      ? t("ctx.fromSource", { title: bundle.sourceTitle, turn: bundle.upToTurnIndex })
      : t("ctx.fromSourceSingle", { title: bundle.sourceTitle });

  const { visibleFiles, overflowFiles } = useMemo(() => {
    const out: { path: string; modified: boolean }[] = [];
    const seen = new Set<string>();
    for (const p of bundle.modifiedFiles) {
      if (!p || seen.has(p)) continue;
      seen.add(p);
      out.push({ path: p, modified: true });
    }
    for (const p of bundle.referencedFiles) {
      if (!p || seen.has(p)) continue;
      seen.add(p);
      out.push({ path: p, modified: false });
    }
    return {
      visibleFiles: out.slice(0, 4),
      overflowFiles: Math.max(0, out.length - 4),
    };
  }, [bundle.modifiedFiles, bundle.referencedFiles]);

  const previewLines = useMemo(() => {
    const seen = new Map<string, number>();
    return bundle.previewLines
      .filter(Boolean)
      .slice(0, 2)
      .map((text) => {
        const count = (seen.get(text) ?? 0) + 1;
        seen.set(text, count);
        return { key: count === 1 ? text : `${text}#${count}`, text };
      });
  }, [bundle.previewLines]);
  const isBusy = busyPreset !== null || busyAction !== null || saving;
  const hasPayload = bundle.turnCount > 0 && bundle.markdown.trim().length > 0;
  const isDelta = typeof bundle.fromTurnIndex === "number" && bundle.fromTurnIndex > 1 && bundle.turnCount > 0;
  const isExactResume = switchMeta?.mode === "resume_exact";
  const deltaRangeText =
    isDelta && bundle.fromTurnIndex
      ? bundle.fromTurnIndex === bundle.upToTurnIndex
        ? t("ctx.switch.turnSingle", { turn: bundle.fromTurnIndex })
        : t("ctx.switch.turnRange", { from: bundle.fromTurnIndex, to: bundle.upToTurnIndex })
      : "";

  const handlePreset = async (nextPreset: ContextCarryPreset) => {
    if (!isPending || isBusy || nextPreset === bundle.preset || !actions.updateCarriedContext) {
      return;
    }
    setBusyPreset(nextPreset);
    setErr(null);
    try {
      const error = await actions.updateCarriedContext(item.id, { preset: nextPreset });
      if (error) setErr(error);
    } finally {
      setBusyPreset(null);
    }
  };

  const handleToggleSkip = async () => {
    if (!isPending || isBusy || !actions.updateCarriedContext) return;
    setBusyAction("skip");
    setErr(null);
    try {
      const nextSkip = !item.skipContext;
      if (nextSkip && editing) setEditing(false);
      const error = await actions.updateCarriedContext(item.id, { skipContext: nextSkip });
      if (error) setErr(error);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevert = async () => {
    if (!isPending || isBusy || !actions.revertExecutorSwitch) return;
    setBusyAction("revert");
    setErr(null);
    try {
      const error = await actions.revertExecutorSwitch();
      if (error) setErr(error);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSave = async () => {
    if (!isPending || isBusy || !actions.updateCarriedContext) return;
    setSaving(true);
    setErr(null);
    try {
      const error = await actions.updateCarriedContext(item.id, { markdown: draftMarkdown });
      if (error) setErr(error);
      else setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  const openSource = () => {
    if (nativeSourceSession && shell) {
      openRamulusUri(
        shell,
        formatNativeSessionUri(nativeSourceSession.executor, nativeSourceSession.nativeId, nativeSourceSession.hostId),
      );
      return;
    }
    actions.openAgent?.(bundle.sourceAgentId);
  };

  const fileBaseName = (path: string) => {
    const idx = path.lastIndexOf("/");
    return idx >= 0 ? path.slice(idx + 1) : path;
  };

  const canMutate = isPending && Boolean(actions.updateCarriedContext);

  // Committed mid-conversation executor switch collapses to a quiet, expandable inline chapter divider.
  if (isSwitch && switchMeta && !isPending && !expanded) {
    const canInspect = item.deliveryStatus === "injected" && hasPayload;
    const detailText =
      item.deliveryStatus === "skipped"
        ? isExactResume
          ? t("ctx.switch.dividerExact")
          : t("ctx.switch.dividerSkipped")
        : isDelta && deltaRangeText
          ? t("ctx.switch.dividerDelta", { range: deltaRangeText })
          : bundle.turnCount === 1
            ? t("ctx.switch.dividerFreshSingle", { tokens: formatContextTokens(bundle.estimatedTokens) })
            : t("ctx.switch.dividerFresh", {
                turns: bundle.turnCount,
                tokens: formatContextTokens(bundle.estimatedTokens),
              });
    const pillContent = (
      <>
        <span className="switch-divider-route">
          <ExecMark executor={switchMeta.fromExecutor} />
          <span className="ell">{switchFromName}</span>
          <span className="switch-divider-arrow" aria-hidden="true">
            →
          </span>
          <ExecMark executor={switchMeta.toExecutor} />
          <span className="ell">{switchToName}</span>
        </span>
        <span className="switch-divider-sep" aria-hidden="true">
          ·
        </span>
        <span className="switch-divider-meta-wrap">
          <span className="switch-divider-meta num ell">{detailText}</span>
          {canInspect ? <Icon name="down" cls="xs switch-divider-chv" /> : null}
        </span>
      </>
    );

    return (
      <div
        className="switch-divider-wrap"
        data-status={item.deliveryStatus}
        data-mode={switchMeta.mode}
        data-fresh={fresh ? "true" : undefined}
        data-find-entry={item.id}
        data-find-hit={findState}
      >
        <div className="fork-marker">
          {canInspect ? (
            <button
              type="button"
              className="switch-divider-pill is-interactive"
              aria-expanded={false}
              aria-label={t("ctx.switch.inspectAria")}
              onClick={() => setExpanded(true)}
            >
              {pillContent}
            </button>
          ) : (
            <span className="switch-divider-pill">{pillContent}</span>
          )}
        </div>
      </div>
    );
  }

  const switchStatusText = !isSwitch
    ? t(isPending ? "ctx.pending" : "ctx.injected")
    : isPending
      ? isExactResume
        ? t("ctx.switch.pendingResumeExact")
        : isSkipped
          ? t("ctx.switch.pendingSkip")
          : isDelta && deltaRangeText
            ? t("ctx.switch.pendingResumeDelta", { range: deltaRangeText })
            : t("ctx.switch.pending")
      : item.deliveryStatus === "skipped"
        ? t("ctx.switch.skipped")
        : t("ctx.switch.injected");

  const switchHintText = !isSwitch
    ? t("ctx.preSendHint")
    : isExactResume
      ? t("ctx.switch.hintResumeExact", { to: switchToName })
      : isSkipped
        ? t("ctx.switch.hintSkip", { to: switchToName })
        : isDelta && deltaRangeText
          ? t("ctx.switch.hintResumeDelta", {
              to: switchToName,
              range: deltaRangeText,
            })
          : t("ctx.switch.hint", { to: switchToName });

  const statusTone = isPending
    ? isSkipped && !isExactResume
      ? "is-skipped"
      : "is-pending"
    : item.deliveryStatus === "skipped"
      ? "is-skipped"
      : "is-injected";
  const showContextControls = canMutate && !isExactResume && (!isSwitch || (hasPayload && !isSkipped));
  const showSkipToggle = isSwitch && canMutate && !isExactResume && hasPayload;
  const showSummary = !isExactResume && (!isSwitch || (!isSkipped && hasPayload));
  const isPendingSwitch = isSwitch && isPending && Boolean(switchMeta);
  const canCustomizePendingSwitch = isPendingSwitch && (showContextControls || showSummary);
  const stagingOpen = customizing || editing;

  // Calm 1-line staging banner for pending mid-conversation switches; heavy preset/preview/edit folds under Customize.
  if (isPendingSwitch && switchMeta) {
    const presetLabel = t(`ctx.preset.${bundle.preset}` as "ctx.preset.standard");
    const summaryMeta = showSummary
      ? t("ctx.switch.summaryMeta", {
          preset: presetLabel,
          tokens: `~${formatContextTokens(bundle.estimatedTokens)} tokens`,
        })
      : null;

    return (
      <section
        className="ctx-card is-switch is-staging"
        data-status={item.deliveryStatus}
        data-skip={isSkipped ? "true" : undefined}
        data-expanded={stagingOpen ? "true" : undefined}
        data-fresh={fresh ? "true" : undefined}
        data-find-entry={item.id}
        data-find-hit={findState}
        aria-label={t("ctx.switch.title", { to: switchToName })}
      >
        <div className="ctx-switch-banner">
          <div className="ctx-switch-banner-main">
            <span className="ctx-switch-route">
              <span className="ctx-switch-exec">
                <ExecMark executor={switchMeta.fromExecutor} />
                <span>{switchFromName}</span>
              </span>
              <span className="ctx-switch-arrow" aria-hidden="true">
                →
              </span>
              <strong className="ctx-switch-exec is-target">
                <ExecMark executor={switchMeta.toExecutor} />
                <span>{switchToName}</span>
              </strong>
            </span>
            <span className={`ctx-status ${statusTone}`}>
              <span className="ctx-dot" aria-hidden="true" />
              <span>{switchStatusText}</span>
            </span>
            {summaryMeta ? <span className="ctx-switch-summary num">{summaryMeta}</span> : null}
          </div>

          <div className="ctx-pending-acts">
            {showSkipToggle ? (
              <button
                type="button"
                className={`btn xs ${isSkipped ? "primary" : "ghost"} ctx-skip-btn`}
                disabled={isBusy}
                aria-pressed={isSkipped}
                aria-busy={busyAction === "skip" || undefined}
                onClick={() => void handleToggleSkip()}
              >
                {busyAction === "skip" ? <span className="spin" /> : null}
                <span>{t(isSkipped ? "ctx.switch.includeContext" : "ctx.switch.skipContext")}</span>
              </button>
            ) : null}
            {canCustomizePendingSwitch ? (
              <button
                type="button"
                className="btn xs ghost ctx-customize-btn"
                aria-expanded={stagingOpen}
                onClick={() => {
                  if (stagingOpen) {
                    setEditing(false);
                    setCustomizing(false);
                    setDraftMarkdown(bundle.markdown);
                    setErr(null);
                  } else {
                    setCustomizing(true);
                  }
                }}
              >
                <span>{t("ctx.switch.customize")}</span>
                <Icon name="chev" cls={`chv xs${stagingOpen ? " open" : ""}`} />
              </button>
            ) : null}
            {actions.revertExecutorSwitch ? (
              <button
                type="button"
                className="btn xs ghost ctx-revert-btn"
                disabled={isBusy}
                aria-busy={busyAction === "revert" || undefined}
                onClick={() => void handleRevert()}
              >
                {busyAction === "revert" ? <span className="spin" /> : <Icon name="undo" cls="xs" />}
                <span>{t("ctx.switch.revert")}</span>
              </button>
            ) : null}
          </div>
        </div>

        {err ? (
          <div className="inline-err ctx-err" role="alert">
            <Icon name="info" cls="xs" />
            <span>{err}</span>
          </div>
        ) : null}

        {canCustomizePendingSwitch ? (
          <Collapsible open={stagingOpen} className="ctx-collapse">
            <div className="ctx-staging-drawer">
              {showContextControls ? (
                <div className="ctx-pending-bar">
                  <div className="ctx-pending-controls">
                    <div className="seg ctx-preset-seg">
                      {CONTEXT_PRESETS.map((preset) => {
                        const active = bundle.preset === preset;
                        const busy = busyPreset === preset;
                        return (
                          <button
                            key={preset}
                            type="button"
                            aria-pressed={active}
                            aria-busy={busy || undefined}
                            disabled={isBusy || editing}
                            onClick={() => void handlePreset(preset)}
                          >
                            {busy ? <span className="spin" /> : null}
                            <span>{t(`ctx.preset.${preset}` as "ctx.preset.standard")}</span>
                          </button>
                        );
                      })}
                    </div>
                    <div className="ctx-pending-acts">
                      <button
                        type="button"
                        className={`btn xs ${editing ? "primary" : "ghost"} ctx-edit-btn`}
                        disabled={isBusy}
                        onClick={() => {
                          if (editing) {
                            setEditing(false);
                            setDraftMarkdown(bundle.markdown);
                            setErr(null);
                          } else {
                            setDraftMarkdown(bundle.markdown);
                            setEditing(true);
                            setExpanded(true);
                            setErr(null);
                          }
                        }}
                      >
                        <Icon name="edit" cls="xs" />
                        <span>{t(editing ? "ctx.cancel" : "ctx.edit")}</span>
                      </button>
                    </div>
                  </div>
                  <p className="ctx-pre-hint">{switchHintText}</p>
                </div>
              ) : (
                <p className="ctx-pre-hint">{switchHintText}</p>
              )}

              {showSummary ? (
                <>
                  <div className="ctx-summary">
                    <div className="ctx-stats-row">
                      <span className="ctx-stat num">
                        {t("ctx.stats", {
                          turns: bundle.turnCount,
                          tokens: formatContextTokens(bundle.estimatedTokens),
                        })}
                      </span>
                      {bundle.truncated ? <span className="ctx-tag is-warn">{t("ctx.truncated")}</span> : null}
                      {bundle.anchoredFromCompaction ? (
                        <span className="ctx-tag is-accent">{t("ctx.compactionAnchored")}</span>
                      ) : null}
                    </div>

                    {visibleFiles.length > 0 ? (
                      <div className="ctx-files">
                        {visibleFiles.map((f) => (
                          <button
                            key={f.path}
                            type="button"
                            className={`ctx-file-pill${f.modified ? " is-mod" : ""}`}
                            title={`${f.modified ? t("ctx.modifiedFiles") : t("ctx.referencedFiles")}: ${f.path}`}
                            onClick={() => actions.openFile(f.path)}
                          >
                            <span className="ctx-file-dot" aria-hidden="true" />
                            <span className="mono ell">{fileBaseName(f.path)}</span>
                          </button>
                        ))}
                        {overflowFiles > 0 ? <span className="ctx-file-more num">+{overflowFiles}</span> : null}
                      </div>
                    ) : null}

                    {!expanded && !editing && previewLines.length > 0 ? (
                      <div className="ctx-preview">
                        {previewLines.map((line) => (
                          <p key={line.key} className="ctx-preview-line">
                            {line.text}
                          </p>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <Collapsible open={expanded || editing} className="ctx-collapse">
                    <div className="ctx-body">
                      {editing ? (
                        <div className="ctx-editor-wrap">
                          <textarea
                            className="ctx-editor mono"
                            value={draftMarkdown}
                            rows={10}
                            disabled={saving}
                            aria-label={t("ctx.title")}
                            onChange={(e) => setDraftMarkdown(e.currentTarget.value)}
                          />
                          <div className="ctx-editor-acts">
                            <button
                              type="button"
                              className="btn xs ghost"
                              disabled={saving}
                              onClick={() => {
                                setEditing(false);
                                setDraftMarkdown(bundle.markdown);
                                setErr(null);
                              }}
                            >
                              {t("ctx.cancel")}
                            </button>
                            <button
                              type="button"
                              className="btn xs primary"
                              disabled={saving || draftMarkdown === bundle.markdown}
                              aria-busy={saving || undefined}
                              onClick={() => void handleSave()}
                            >
                              {saving ? <span className="spin" /> : null}
                              <span>{t("ctx.save")}</span>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="ctx-doc">
                          <Markdown
                            text={bundle.markdown}
                            cls="prose-a ctx-md"
                            workspaceId={actions.agent.workspaceId}
                            workspacePath={actions.agent.workspacePath}
                            workspaces={actions.workspaces}
                            knownFiles={actions.knownFiles}
                            onLink={actions.onLink}
                            onOpenFile={actions.openFile}
                            onCopy={actions.copy}
                          />
                        </div>
                      )}
                    </div>
                  </Collapsible>

                  <div className="ctx-foot">
                    <button
                      type="button"
                      className="ctx-expand-btn"
                      aria-expanded={expanded || editing}
                      onClick={() => {
                        if (editing) {
                          setEditing(false);
                          setExpanded(false);
                        } else {
                          setExpanded((v) => !v);
                        }
                      }}
                    >
                      <Icon name="chev" cls="chv xs" />
                      <span>{t(expanded || editing ? "ctx.collapse" : "ctx.expand")}</span>
                    </button>
                    <div className="ctx-foot-acts">
                      <button type="button" className="btn xs ghost" onClick={() => actions.copy(bundle.markdown)}>
                        <Icon name="copy" cls="xs" />
                        <span>{t("ctx.copyRaw")}</span>
                      </button>
                    </div>
                  </div>
                </>
              ) : null}
            </div>
          </Collapsible>
        ) : null}
      </section>
    );
  }

  return (
    <section
      className={`ctx-card${isSwitch ? " is-switch" : ""}`}
      data-status={item.deliveryStatus}
      data-skip={isSkipped ? "true" : undefined}
      data-expanded={expanded || editing ? "true" : undefined}
      data-fresh={fresh ? "true" : undefined}
      data-find-entry={item.id}
      data-find-hit={findState}
      aria-label={isSwitch ? t("ctx.switch.title", { to: switchToName }) : t("ctx.title")}
    >
      <div className="ctx-head">
        {isSwitch && switchMeta ? (
          <span className="ctx-tile is-switch-tile" aria-hidden="true">
            <ExecMark executor={switchMeta.toExecutor} />
          </span>
        ) : (
          <span className="ctx-tile" aria-hidden="true">
            <Icon name="context" cls="sm" />
          </span>
        )}
        <div className="ctx-head-copy">
          <div className="ctx-title-row">
            {isSwitch && switchMeta ? (
              <span className="ctx-switch-route">
                <span className="ctx-switch-exec">
                  <ExecMark executor={switchMeta.fromExecutor} />
                  <span>{switchFromName}</span>
                </span>
                <span className="ctx-switch-arrow" aria-hidden="true">
                  →
                </span>
                <strong className="ctx-switch-exec is-target">
                  <ExecMark executor={switchMeta.toExecutor} />
                  <span>{switchToName}</span>
                </strong>
              </span>
            ) : (
              <strong>{t("ctx.title")}</strong>
            )}
            <span className={`ctx-status ${statusTone}`}>
              {isPending ? <span className="ctx-dot" aria-hidden="true" /> : <Icon name="check" cls="xs" />}
              <span>{switchStatusText}</span>
            </span>
          </div>
          {reasonText ? <div className="ctx-reason">{reasonText}</div> : null}
          {!isSwitch ? (
            <div className="ctx-source-row">
              {nativeSourceSession ? (
                <SessionIdBadge
                  executor={nativeSourceSession.executor}
                  executorName={resolveExecName(nativeSourceSession.executor)}
                  nativeId={nativeSourceSession.nativeId}
                  onOpen={shell ? openSource : undefined}
                />
              ) : (
                <button
                  type="button"
                  className="ctx-source-pill"
                  disabled={!actions.openAgent}
                  data-tip={t("ctx.openSource")}
                  onClick={openSource}
                >
                  <Icon name="branch" cls="xs" />
                  <span className="ell">{sourceLabel}</span>
                </button>
              )}
            </div>
          ) : null}
        </div>
      </div>

      {isPending ? (
        <div className="ctx-pending-bar">
          {canMutate || (isSwitch && actions.revertExecutorSwitch) ? (
            <div className="ctx-pending-controls">
              {showContextControls ? (
                <div className="seg ctx-preset-seg">
                  {CONTEXT_PRESETS.map((preset) => {
                    const active = bundle.preset === preset;
                    const busy = busyPreset === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        aria-pressed={active}
                        aria-busy={busy || undefined}
                        disabled={isBusy || editing}
                        onClick={() => void handlePreset(preset)}
                      >
                        {busy ? <span className="spin" /> : null}
                        <span>{t(`ctx.preset.${preset}` as "ctx.preset.standard")}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <span />
              )}
              <div className="ctx-pending-acts">
                {showContextControls ? (
                  <button
                    type="button"
                    className={`btn xs ${editing ? "primary" : "ghost"} ctx-edit-btn`}
                    disabled={isBusy}
                    onClick={() => {
                      if (editing) {
                        setEditing(false);
                        setDraftMarkdown(bundle.markdown);
                        setErr(null);
                      } else {
                        setDraftMarkdown(bundle.markdown);
                        setEditing(true);
                        setExpanded(true);
                        setErr(null);
                      }
                    }}
                  >
                    <Icon name="edit" cls="xs" />
                    <span>{t(editing ? "ctx.cancel" : "ctx.edit")}</span>
                  </button>
                ) : null}
                {showSkipToggle ? (
                  <button
                    type="button"
                    className={`btn xs ${isSkipped ? "primary" : "ghost"} ctx-skip-btn`}
                    disabled={isBusy}
                    aria-pressed={isSkipped}
                    aria-busy={busyAction === "skip" || undefined}
                    onClick={() => void handleToggleSkip()}
                  >
                    {busyAction === "skip" ? <span className="spin" /> : null}
                    <span>{t(isSkipped ? "ctx.switch.includeContext" : "ctx.switch.skipContext")}</span>
                  </button>
                ) : null}
                {isSwitch && actions.revertExecutorSwitch ? (
                  <button
                    type="button"
                    className="btn xs ghost ctx-revert-btn"
                    disabled={isBusy}
                    aria-busy={busyAction === "revert" || undefined}
                    onClick={() => void handleRevert()}
                  >
                    {busyAction === "revert" ? <span className="spin" /> : <Icon name="undo" cls="xs" />}
                    <span>{t("ctx.switch.revert")}</span>
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          <p className="ctx-pre-hint">{switchHintText}</p>
        </div>
      ) : null}

      {showSummary ? (
        <div className="ctx-summary">
          <div className="ctx-stats-row">
            <span className="ctx-stat num">
              {t("ctx.stats", {
                turns: bundle.turnCount,
                tokens: formatContextTokens(bundle.estimatedTokens),
              })}
            </span>
            {bundle.truncated ? <span className="ctx-tag is-warn">{t("ctx.truncated")}</span> : null}
            {bundle.anchoredFromCompaction ? (
              <span className="ctx-tag is-accent">{t("ctx.compactionAnchored")}</span>
            ) : null}
          </div>

          {visibleFiles.length > 0 ? (
            <div className="ctx-files">
              {visibleFiles.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className={`ctx-file-pill${f.modified ? " is-mod" : ""}`}
                  title={`${f.modified ? t("ctx.modifiedFiles") : t("ctx.referencedFiles")}: ${f.path}`}
                  onClick={() => actions.openFile(f.path)}
                >
                  <span className="ctx-file-dot" aria-hidden="true" />
                  <span className="mono ell">{fileBaseName(f.path)}</span>
                </button>
              ))}
              {overflowFiles > 0 ? <span className="ctx-file-more num">+{overflowFiles}</span> : null}
            </div>
          ) : null}

          {!expanded && !editing && previewLines.length > 0 ? (
            <div className="ctx-preview">
              {previewLines.map((line) => (
                <p key={line.key} className="ctx-preview-line">
                  {line.text}
                </p>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      {err ? (
        <div className="inline-err ctx-err" role="alert">
          <Icon name="info" cls="xs" />
          <span>{err}</span>
        </div>
      ) : null}

      {showSummary ? (
        <>
          <Collapsible open={expanded || editing} className="ctx-collapse">
            <div className="ctx-body">
              {editing && isPending ? (
                <div className="ctx-editor-wrap">
                  <textarea
                    className="ctx-editor mono"
                    value={draftMarkdown}
                    rows={10}
                    disabled={saving}
                    aria-label={t("ctx.title")}
                    onChange={(e) => setDraftMarkdown(e.currentTarget.value)}
                  />
                  <div className="ctx-editor-acts">
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={saving}
                      onClick={() => {
                        setEditing(false);
                        setDraftMarkdown(bundle.markdown);
                        setErr(null);
                      }}
                    >
                      {t("ctx.cancel")}
                    </button>
                    <button
                      type="button"
                      className="btn xs primary"
                      disabled={saving || draftMarkdown === bundle.markdown}
                      aria-busy={saving || undefined}
                      onClick={() => void handleSave()}
                    >
                      {saving ? <span className="spin" /> : null}
                      <span>{t("ctx.save")}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="ctx-doc">
                  <Markdown
                    text={bundle.markdown}
                    cls="prose-a ctx-md"
                    workspaceId={actions.agent.workspaceId}
                    workspacePath={actions.agent.workspacePath}
                    workspaces={actions.workspaces}
                    knownFiles={actions.knownFiles}
                    onLink={actions.onLink}
                    onOpenFile={actions.openFile}
                    onCopy={actions.copy}
                  />
                </div>
              )}
            </div>
          </Collapsible>

          <div className="ctx-foot">
            <button
              type="button"
              className="ctx-expand-btn"
              aria-expanded={expanded || editing}
              onClick={() => {
                if (editing) {
                  setEditing(false);
                  setExpanded(false);
                } else {
                  setExpanded((v) => !v);
                }
              }}
            >
              <Icon name="chev" cls="chv xs" />
              <span>{t(expanded || editing ? "ctx.collapse" : "ctx.expand")}</span>
            </button>
            <div className="ctx-foot-acts">
              <button type="button" className="btn xs ghost" onClick={() => actions.copy(bundle.markdown)}>
                <Icon name="copy" cls="xs" />
                <span>{t("ctx.copyRaw")}</span>
              </button>
              {!isSwitch && actions.openAgent ? (
                <button type="button" className="btn xs ghost" onClick={openSource}>
                  <Icon name="splitR" cls="xs" />
                  <span>{t("ctx.openSource")}</span>
                </button>
              ) : null}
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
});

export const ForkMarker = memo(function ForkMarker({
  item,
  actions,
  hasPendingNativeFork,
  fresh = false,
}: {
  item: ItemOf<"fork_marker">;
  actions: ThreadActions;
  hasPendingNativeFork?: boolean;
  fresh?: boolean;
}) {
  const t = useT();
  const label =
    item.sourceTurnIndex !== null && item.sourceTurnIndex !== undefined && item.sourceTurnIndex > 0
      ? t("fork.markerNativeTurn", { title: item.sourceTitle, turn: item.sourceTurnIndex })
      : t("fork.markerNative", { title: item.sourceTitle });
  const showDeferredHint = Boolean(item.deferred && hasPendingNativeFork !== false);

  return (
    <div
      className="fork-marker-wrap"
      data-fork-mode={item.forkMode}
      data-deferred={showDeferredHint ? "true" : undefined}
      data-fresh={fresh ? "true" : undefined}
    >
      <div className="fork-marker">
        {actions.openAgent ? (
          <button
            type="button"
            className="fork-marker-pill"
            data-tip={t("ctx.openSource")}
            onClick={() => actions.openAgent?.(item.sourceAgentId)}
          >
            <Icon name="branch" cls="xs" />
            <span>{label}</span>
          </button>
        ) : (
          <span className="fork-marker-pill">
            <Icon name="branch" cls="xs" />
            <span>{label}</span>
          </span>
        )}
      </div>
      {showDeferredHint ? <p className="fork-marker-hint">{t("fork.markerDeferredHint")}</p> : null}
    </div>
  );
});
