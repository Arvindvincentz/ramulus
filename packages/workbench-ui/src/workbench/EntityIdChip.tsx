// Reusable generous-radius capsule chips for Ramulus entities and Native Session IDs
// (shared by Inspector Right sidebar, HistoryPreview header, CarriedContextCard, and Orchestration cards).
import { shortenIdentifier, unscopeIdentifier } from "@ramulus/core";
import { useState } from "react";
import { useT } from "../i18n.tsx";
import { ExecLogo, Icon } from "../icons.tsx";
import { writeClipboardText } from "./actions.tsx";
import { InlineTokenIcon, type InlineTokenIconKind } from "./inline-token-icons.tsx";

export interface SessionIdBadgeProps {
  executor: string;
  executorName?: string | undefined;
  nativeId: string;
  /** Optional subtle tag such as "Native", "Current", or "Resumable". */
  tag?: string | undefined;
  /** Optional semantic tone for the tag pill. */
  tagTone?: "accent" | "ok" | "muted" | undefined;
  /** True when the session is actively attached to the current Agent. */
  active?: boolean | undefined;
  /** Compact ID shortening for narrow inline pills. */
  compact?: boolean | undefined;
  /** Visual presentation: inline capsule `pill` (default) or full-width concentric inspector `row`. */
  variant?: "pill" | "row" | undefined;
  /** Optional click handler (e.g. jump to History preview or linked Agent). */
  onOpen?: (() => void) | undefined;
  /** Optional accessible hint when `onOpen` is provided. */
  openHint?: string | undefined;
  className?: string | undefined;
}

/**
 * Capsule badge or full-width concentric inspector row displaying an external executor logo,
 * shortened Native Session ID, optional status tag, full-ID hover tooltip, and one-click copy action.
 */
export function SessionIdBadge({
  executor,
  executorName,
  nativeId,
  tag,
  tagTone = "accent",
  active,
  compact,
  variant = "pill",
  onOpen,
  openHint,
  className = "",
}: SessionIdBadgeProps) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const isRow = variant === "row";
  const shortId = shortenIdentifier(nativeId, isRow ? 18 : compact ? 11 : 16);
  const execLabel =
    executorName && executorName !== executor ? executorName : unscopeIdentifier(executor).replace(/^custom:/, "");
  const fullTooltip = openHint ? `${execLabel} · ${nativeId} · ${openHint}` : `${execLabel} · ${nativeId}`;

  const copyId = async () => {
    const ok = await writeClipboardText(nativeId);
    if (!ok) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  const mainContent = isRow ? (
    <>
      <span className="rm-session-badge-ico" aria-hidden="true">
        <ExecLogo executor={executor} />
      </span>
      <span className="rm-session-row-copy">
        <span className="rm-session-row-top">
          <span className="rm-session-badge-exec">{execLabel}</span>
          {tag ? (
            <span className="rm-session-badge-tag" data-tone={tagTone}>
              {tag}
            </span>
          ) : null}
        </span>
        <code className="rm-session-badge-id">{shortId}</code>
      </span>
      {onOpen ? <Icon name="chev" cls="xs rm-session-row-open-ic" /> : null}
    </>
  ) : (
    <>
      <span className="rm-session-badge-ico" aria-hidden="true">
        <ExecLogo executor={executor} />
      </span>
      <span className="rm-session-badge-exec">{execLabel}</span>
      <code className="rm-session-badge-id">{shortId}</code>
      {tag ? (
        <span className="rm-session-badge-tag" data-tone={tagTone}>
          {tag}
        </span>
      ) : null}
    </>
  );

  return (
    <span
      className={`rm-session-badge${isRow ? " is-row" : ""}${active ? " is-active" : ""}${compact && !isRow ? " is-compact" : ""}${tag ? " has-tag" : ""}${onOpen ? " is-clickable" : ""}${className ? ` ${className}` : ""}`}
      title={fullTooltip}
      data-executor={executor}
      data-native-id={nativeId}
    >
      {onOpen ? (
        <button type="button" className="rm-session-badge-main" onClick={onOpen} title={fullTooltip}>
          {mainContent}
        </button>
      ) : (
        <span className="rm-session-badge-main">{mainContent}</span>
      )}
      <button
        type="button"
        className={`rm-session-badge-copy${copied ? " is-copied" : ""}`}
        data-copied={copied ? "true" : undefined}
        aria-label={copied ? t("agent.copiedSessionId") : t("common.copy")}
        title={copied ? t("agent.copiedSessionId") : `${t("common.copy")}: ${nativeId}`}
        onClick={() => void copyId()}
      >
        <span className="copy-morph" aria-hidden="true">
          <span className="copy-ic is-copy">
            <Icon name="copy" cls="xs" />
          </span>
          <span className="copy-ic is-check">
            <Icon name="check" cls="xs" />
          </span>
        </span>
      </button>
    </span>
  );
}

export interface EntityIdChipProps {
  icon: InlineTokenIconKind;
  label: string;
  badge?: string | undefined;
  rawId?: string | undefined;
  tooltip?: string | undefined;
  statusTone?: "run" | "ok" | "att" | "err" | "muted" | undefined;
  /** Optional executor ID; when provided, displays the executor logo instead of a generic token icon. */
  executor?: string | undefined;
  /** When true (and `onClick` is omitted), clicking copies `rawId ?? label` to clipboard. */
  copyable?: boolean | undefined;
  onClick?: (() => void) | undefined;
  className?: string | undefined;
}

/** React capsule chip matching `.inline-material.is-entity` rendered inside Markdown prose. */
export function EntityIdChip({
  icon,
  label,
  badge,
  rawId,
  tooltip,
  statusTone,
  executor,
  copyable,
  onClick,
  className = "",
}: EntityIdChipProps) {
  const [copied, setCopied] = useState(false);
  const cleanRawId = rawId && icon !== "file" && icon !== "diff" ? unscopeIdentifier(rawId) : rawId;
  const cls = `inline-material is-entity is-${icon} has-ico${className ? ` ${className}` : ""}`;
  const inner = (
    <>
      <span className="im-ico" aria-hidden="true">
        {executor ? <ExecLogo executor={executor} /> : <InlineTokenIcon kind={icon} />}
        {statusTone ? <span className="im-status-dot" data-tone={statusTone} /> : null}
      </span>
      <span className="im-lbl">{label}</span>
      {badge ? <span className="im-badge">{badge}</span> : null}
      {copyable && !onClick ? (
        <span className="copy-morph" aria-hidden="true">
          <span className="copy-ic is-copy">
            <Icon name="copy" cls="xs" />
          </span>
          <span className="copy-ic is-check">
            <Icon name="check" cls="xs" />
          </span>
        </span>
      ) : null}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        className={cls}
        title={tooltip ?? cleanRawId ?? label}
        data-ramulus-id={cleanRawId}
        onClick={onClick}
      >
        {inner}
      </button>
    );
  }
  if (copyable) {
    return (
      <button
        type="button"
        className={`${cls}${copied ? " is-copied" : ""}`}
        data-copied={copied ? "true" : undefined}
        title={tooltip ?? cleanRawId ?? label}
        data-ramulus-id={cleanRawId}
        onClick={() => {
          void writeClipboardText(cleanRawId ?? label).then((ok) => {
            if (!ok) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 1400);
          });
        }}
      >
        {inner}
      </button>
    );
  }
  return (
    <span className={cls} title={tooltip ?? cleanRawId ?? label} data-ramulus-id={cleanRawId}>
      {inner}
    </span>
  );
}
