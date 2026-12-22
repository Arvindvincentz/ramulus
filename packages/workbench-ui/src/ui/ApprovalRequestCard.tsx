// Unified inline permission approval card shared by Workbench Agent threads and Companion streams.
// Surfaces risk tier with concentric icon tile, plain-language impact guidance, inspectable command/file/cwd
// metadata, non-redundant Disclosure technical details, and clear approve/deny/scope actions.
import { type ApprovalRiskTier, redactApprovalText } from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { writeClipboardText } from "../workbench/actions.tsx";
import { isRedundantTechnicalDetail } from "../workbench/model/approval-guidance.ts";
import { Disclosure } from "./Disclosure.tsx";
import type { MenuItem } from "./overlays.tsx";

const APPROVAL_RISK_ICON: Record<ApprovalRiskTier, IconName> = {
  read: "read",
  write: "edit",
  execute: "term",
  high_risk: "shield",
};

export interface ApprovalActionOption {
  id: string;
  label: string;
  hint?: string | undefined;
  icon?: IconName | undefined;
  variant?: "primary" | "reject" | "default" | "ghost" | undefined;
  scopeLabel?: string | undefined;
  busy?: boolean | undefined;
  disabled?: boolean | undefined;
  onClick: () => void;
}

export interface ApprovalRequestCardProps {
  riskTier: ApprovalRiskTier;
  summary: string;
  reason?: string | null | undefined;
  when?: string | null | undefined;
  command?: string | null | undefined;
  targetPaths?: readonly string[] | undefined;
  cwd?: string | null | undefined;
  technicalDetail?: string | null | undefined;
  technicalDefaultOpen?: boolean | undefined;
  /** Plain-language risk & impact guidance explaining what approving or denying will do. */
  guide?: string | null | undefined;
  /** Optional secondary quiet footnote when extra provenance is needed. */
  note?: string | null | undefined;
  /** Inline guidance shown when actions are disabled (e.g. offline or read-only Host). */
  disabledReason?: string | null | undefined;
  /** Total pending approvals waiting in this conversation (renders +N badge when > 1). */
  pendingCount?: number | undefined;
  compact?: boolean | undefined;
  actions: readonly ApprovalActionOption[];
  overflowActions?: readonly MenuItem[] | undefined;
  onOpenFile?: ((path: string) => void) | undefined;
  onCopy?: ((text: string) => void) | undefined;
  error?: string | null | undefined;
  ariaLabel?: string | undefined;
  findEntryId?: string | undefined;
  findHit?: "active" | "match" | undefined;
  fresh?: boolean | undefined;
}

function InlineCopyButton({
  text,
  label,
  onCopy,
}: {
  text: string;
  label: string;
  onCopy?: ((text: string) => void) | undefined;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  return (
    <button
      type="button"
      className="ibtn xs approval-copy-btn"
      data-copied={copied ? "true" : undefined}
      data-tip={label}
      aria-label={label}
      onClick={(ev) => {
        ev.stopPropagation();
        if (onCopy) onCopy(text);
        else void writeClipboardText(text);
        setCopied(true);
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setCopied(false);
        }, 1500);
      }}
    >
      <Icon name={copied ? "check" : "copy"} cls="xs" />
    </button>
  );
}

export function ApprovalRequestCard({
  riskTier,
  summary,
  reason,
  when,
  command: originalCommand,
  targetPaths = [],
  cwd,
  technicalDetail: originalDetail,
  technicalDefaultOpen,
  guide,
  note,
  disabledReason,
  pendingCount,
  compact = false,
  actions,
  overflowActions,
  onOpenFile,
  onCopy,
  error,
  ariaLabel,
  findEntryId,
  findHit,
  fresh,
}: ApprovalRequestCardProps) {
  const t = useT();
  const api = useShell();
  const command = originalCommand && redactApprovalText(originalCommand);
  const technicalDetail = originalDetail && redactApprovalText(originalDetail);
  const riskLabel = t(`approval.risk.${riskTier}` as MessageKey);
  const hasStructuredMeta = Boolean(command || targetPaths.length > 0 || cwd);
  const showTechnicalDetail = Boolean(
    technicalDetail && (technicalDefaultOpen || !isRedundantTechnicalDetail(technicalDetail, { command, summary })),
  );
  const isHighRisk = riskTier === "high_risk";

  const content = (
    <>
      <div className="approval-head">
        <span className="approval-ic" data-risk={riskTier} aria-hidden="true">
          <Icon name={APPROVAL_RISK_ICON[riskTier]} cls="sm" />
        </span>
        <div className="approval-copy">
          <div className="approval-eyebrow">
            <span className="approval-risk-badge" data-risk={riskTier}>
              <span>{riskLabel}</span>
            </span>
            {!compact ? (
              <span className="approval-wait-pill">
                <span className="approval-wait-dot" aria-hidden="true" />
                <span>{t("approval.waitingDecision")}</span>
              </span>
            ) : null}
            {pendingCount && pendingCount > 1 ? (
              <span className="approval-queue-pill num">{t("approval.queuedMore", { n: pendingCount - 1 })}</span>
            ) : null}
            {when ? <span className="card-when">{when}</span> : null}
          </div>
          <h5 className="grow approval-summary">{summary}</h5>
          {reason ? (
            <p className="approval-guide">
              <strong>{t("approval.reason")}</strong> · {reason}
            </p>
          ) : null}
          {guide && !isHighRisk ? <p className="approval-guide">{guide}</p> : null}
        </div>
      </div>

      {guide && isHighRisk ? (
        <div className="approval-caution" role="note">
          <Icon name="shield" cls="xs" />
          <span>{guide}</span>
        </div>
      ) : null}

      {hasStructuredMeta ? (
        <div className="approval-meta">
          {command ? (
            <div className="approval-meta-row is-cmd">
              <span className="approval-meta-lbl">{t("approval.command")}</span>
              <div className="approval-cmd-box">
                <span className="approval-cmd-prompt mono" aria-hidden="true">
                  $
                </span>
                <code className="approval-cmd-code">{command}</code>
                <InlineCopyButton text={command} label={t("approval.copyCommand")} onCopy={onCopy} />
              </div>
            </div>
          ) : null}
          {targetPaths.length > 0 ? (
            <div className="approval-meta-row">
              <span className="approval-meta-lbl">{t("approval.targetFiles")}</span>
              <div className="approval-path-pills">
                {targetPaths.map((targetPath) =>
                  onOpenFile ? (
                    <button
                      key={targetPath}
                      type="button"
                      className="approval-path-pill is-clickable mono"
                      title={targetPath}
                      data-tip={t("approval.previewFile")}
                      onClick={() => onOpenFile(targetPath)}
                    >
                      <Icon name="file" cls="xs" />
                      <span className="ell">{targetPath}</span>
                    </button>
                  ) : (
                    <span key={targetPath} className="approval-path-pill mono" title={targetPath}>
                      <Icon name="file" cls="xs" />
                      <span className="ell">{targetPath}</span>
                    </span>
                  ),
                )}
              </div>
            </div>
          ) : null}
          {cwd ? (
            <div className="approval-meta-row">
              <span className="approval-meta-lbl">{t("approval.workingDir")}</span>
              <span className="approval-cwd-wrap">
                <Icon name="folder" cls="xs" />
                <code className="approval-cwd mono">{cwd}</code>
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {showTechnicalDetail && technicalDetail ? (
        <Disclosure
          className="approval-tech"
          variant="pill"
          open={technicalDefaultOpen || undefined}
          summary={t("approval.technicalDetails")}
        >
          <div className="approval-tech-head">
            <span className="approval-tech-lbl">{t("approval.technicalDetails")}</span>
            <InlineCopyButton text={technicalDetail} label={t("error.copyDetails")} onCopy={onCopy} />
          </div>
          <pre className="approval-tech-pre">{technicalDetail}</pre>
        </Disclosure>
      ) : null}

      {note ? <div className="cs approval-note">{note}</div> : null}

      {disabledReason ? (
        <div className="approval-disabled-note" role="status">
          <Icon name="info" cls="xs" />
          <span>{disabledReason}</span>
        </div>
      ) : null}

      <div className="acts approval-acts">
        {actions.map((opt) => {
          const variantCls =
            opt.variant === "primary"
              ? isHighRisk
                ? " primary approval-primary-risk"
                : " primary"
              : opt.variant === "reject"
                ? " approval-reject-btn"
                : opt.variant === "ghost"
                  ? " ghost"
                  : "";
          return (
            <button
              key={opt.id}
              type="button"
              className={`btn ${compact ? "xs" : "sm"}${variantCls}${opt.scopeLabel ? " approval-mode" : ""}`}
              disabled={opt.disabled}
              aria-busy={opt.busy || undefined}
              data-tip={opt.hint}
              onClick={opt.onClick}
            >
              {opt.busy ? <span className="spin" /> : opt.icon ? <Icon name={opt.icon} cls="xs" /> : null}
              <span>{opt.label}</span>
              {opt.scopeLabel ? <span className="approval-mode-scope">{opt.scopeLabel}</span> : null}
            </button>
          );
        })}
        {overflowActions && overflowActions.length > 0 ? (
          <button
            type="button"
            className="ibtn sm approval-more-btn"
            aria-label={t("approval.moreOptions")}
            data-tip={t("approval.moreOptions")}
            onClick={(ev) => api.overlays.menu(ev.currentTarget, [...overflowActions], { align: "end" })}
          >
            <Icon name="more" cls="sm" />
          </button>
        ) : null}
      </div>

      {error ? (
        <div className="inline-err approval-inline-err" role="alert">
          <Icon name="info" cls="xs" />
          <span>{error}</span>
        </div>
      ) : null}
    </>
  );

  const rootProps = {
    className: `card ask approval-card${compact ? " is-compact" : ""}`,
    "data-risk": riskTier,
    "data-find-entry": findEntryId,
    "data-find-hit": findHit,
    "data-fresh": fresh ? "true" : undefined,
  };

  if (ariaLabel) {
    return (
      <section {...rootProps} aria-label={ariaLabel}>
        {content}
      </section>
    );
  }
  return <div {...rootProps}>{content}</div>;
}
