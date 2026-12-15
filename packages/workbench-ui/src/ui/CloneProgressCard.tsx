// Live Git clone progress indicator shared across Workspace Creation & Library Git imports.
import "./clone-progress.css";
import type { GitClonePhase, GitCloneProgressEvent } from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { useEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";

function phaseMessageKey(phase: GitClonePhase): MessageKey {
  switch (phase) {
    case "preparing":
      return "clone.phase.preparing";
    case "connecting":
      return "clone.phase.connecting";
    case "counting":
      return "clone.phase.counting";
    case "compressing":
      return "clone.phase.compressing";
    case "receiving":
      return "clone.phase.receiving";
    case "resolving":
      return "clone.phase.resolving";
    case "checking_out":
      return "clone.phase.checking_out";
    case "registering":
      return "clone.phase.registering";
    case "completed":
      return "clone.phase.completed";
    case "failed":
      return "clone.phase.failed";
    case "cancelled":
      return "clone.phase.cancelled";
  }
}

export interface CloneProgressCardProps {
  /** Live progress event from Host SSE, or null while awaiting the first frame. */
  progress: GitCloneProgressEvent | null;
  /** Fallback display label (repo slug / URL) before the first Host event arrives. */
  fallbackLabel?: string | undefined;
  /** Fallback phase title before the first Host event arrives. */
  fallbackTitle?: string | undefined;
  /** Optional target path to show in full mode. */
  targetPath?: string | undefined;
  /** Compact inline style for Library Skills / Packages / Plugins panels. */
  compact?: boolean | undefined;
  /** Start timestamp (ms) used to display elapsed seconds while running. */
  startedAt?: number | undefined;
  /** Optional cancel callback; renders a Cancel button when provided. */
  onCancel?: (() => void) | undefined;
  cancelling?: boolean | undefined;
  /** Optional "Run in background" callback (full mode). */
  onBackground?: (() => void) | undefined;
  /** Optional status hint (e.g., when reconnecting after a transient HTTP drop). */
  statusHint?: string | null | undefined;
}

export function CloneProgressCard({
  progress,
  fallbackLabel,
  fallbackTitle,
  targetPath,
  compact = false,
  startedAt,
  onCancel,
  cancelling = false,
  onBackground,
  statusHint,
}: CloneProgressCardProps) {
  const t = useT();
  const phase: GitClonePhase = progress?.phase ?? "connecting";
  const isDone = phase === "completed";
  const isError = phase === "failed";
  const isCancelled = phase === "cancelled";
  const isActive = !isDone && !isError && !isCancelled;

  const effectiveStart = progress?.startedAt ?? startedAt ?? Date.now();
  const [elapsedSec, setElapsedSec] = useState(() => Math.max(0, Math.floor((Date.now() - effectiveStart) / 1000)));

  useEffect(() => {
    if (!isActive) return;
    setElapsedSec(Math.max(0, Math.floor((Date.now() - effectiveStart) / 1000)));
    const id = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - effectiveStart) / 1000)));
    }, 1000);
    return () => clearInterval(id);
  }, [effectiveStart, isActive]);

  const rawPercent = progress?.percent ?? null;
  const determinate = isDone || (rawPercent !== null && rawPercent > 0);
  const clampedPercent = isDone ? 100 : rawPercent !== null ? Math.max(0, Math.min(100, Math.round(rawPercent))) : 0;

  const title = progress ? t(phaseMessageKey(phase)) : (fallbackTitle ?? t("clone.phase.connecting"));
  const displayLabel = progress?.label || fallbackLabel || "";
  const showObjects =
    typeof progress?.current === "number" && typeof progress?.total === "number" && progress.total > 0;

  const cls = ["rm-clone-card", compact ? "is-compact" : "", isError ? "is-err" : "", isDone ? "is-ok" : ""]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={cls} role="status" aria-live="polite" data-clone-phase={phase}>
      <div className="rm-clone-head">
        <span className="rm-clone-ic" aria-hidden="true">
          {isDone ? (
            <Icon name="check" cls="sm" />
          ) : isError || isCancelled ? (
            <Icon name="info" cls="sm" />
          ) : (
            <span className="spin" />
          )}
        </span>
        <div className="rm-clone-copy">
          <div className="rm-clone-title-row">
            <span className="rm-clone-phase ell">{title}</span>
            {determinate ? <span className="rm-clone-pct num">{clampedPercent}%</span> : null}
          </div>
          {displayLabel ? (
            <span className="rm-clone-label mono ell" title={targetPath || displayLabel}>
              {displayLabel}
            </span>
          ) : null}
        </div>
        {compact && isActive && onCancel ? (
          <button type="button" className="btn xs ghost rm-clone-head-act" disabled={cancelling} onClick={onCancel}>
            {cancelling ? t("clone.cancelling") : t("common.cancel")}
          </button>
        ) : null}
      </div>

      <div
        className="rm-clone-track"
        role="progressbar"
        aria-label={title}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={determinate ? clampedPercent : undefined}
      >
        <div
          className={`rm-clone-fill${determinate ? "" : " is-indeterminate"}`}
          style={determinate ? { width: `${clampedPercent}%` } : undefined}
        />
      </div>

      <div className="rm-clone-meta num">
        {showObjects && progress?.current != null && progress?.total != null ? (
          <span className="rm-clone-meta-item">
            {t("clone.objectsCount", {
              current: progress.current.toLocaleString(),
              total: progress.total.toLocaleString(),
            })}
          </span>
        ) : null}
        {progress?.transferred ? <span className="rm-clone-meta-item">{progress.transferred}</span> : null}
        {progress?.speed ? <span className="rm-clone-meta-item">{progress.speed}</span> : null}
        {isActive && elapsedSec > 0 ? (
          <span className="rm-clone-meta-item">{t("clone.elapsed", { seconds: elapsedSec })}</span>
        ) : null}
      </div>

      {statusHint ? <div className="rm-clone-detail ell">{statusHint}</div> : null}

      {!compact && !statusHint && progress?.detail ? (
        <div className="rm-clone-detail mono ell" title={progress.detail}>
          {progress.detail}
        </div>
      ) : null}

      {!compact && isActive && (onCancel || onBackground) ? (
        <div className="rm-clone-acts">
          {onBackground ? (
            <button type="button" className="btn sm ghost" onClick={onBackground}>
              {t("clone.runInBackground")}
            </button>
          ) : null}
          {onCancel ? (
            <button type="button" className="btn sm danger" disabled={cancelling} onClick={onCancel}>
              {cancelling ? t("clone.cancelling") : t("clone.cancel")}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
