// Plain-language error classification, guidance, and diagnostic folding for in-stream Agent error cards.
// Separates calm human guidance from verbose raw protocol/stack details while surfacing direct recovery routes.
import { type ItemOf, isManagedPreferencesFailure, type MissingRuntimeHint } from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { classifyUserError } from "../../errors.ts";
import type { T } from "../../i18n.tsx";
import type { IconName } from "../../icons.tsx";

const ATTENTION_ERROR_CODES = new Set([
  "rate_limited",
  "auth_required",
  "billing_required",
  "overloaded",
  "context_overflow",
  "model_unavailable",
  "session_expired",
  "network_error",
  "content_filtered",
]);

const MAX_INLINE_REASON_CHARS = 160;

export interface ErrorCardPresentation {
  tone: "attention" | "error";
  icon: IconName;
  title: string;
  guide: string;
  managedPreferences: boolean;
  statusLabel: string | null;
  reasonPreview: string | null;
  collapsedDetail: string | null;
  nativeCode: string;
  showCompactCodeBadge: boolean;
  hasDetails: boolean;
  missingRuntime: MissingRuntimeHint | null;
}

function errorGuideKey(code: string): MessageKey {
  switch (code) {
    case "auth_required":
      return "error.guide.auth_required";
    case "billing_required":
      return "error.guide.billing_required";
    case "rate_limited":
      return "error.guide.rate_limited";
    case "overloaded":
      return "error.guide.overloaded";
    case "context_overflow":
      return "error.guide.context_overflow";
    case "model_unavailable":
      return "error.guide.model_unavailable";
    case "session_expired":
      return "error.guide.session_expired";
    case "content_filtered":
      return "error.guide.content_filtered";
    case "invalid_request":
      return "error.guide.invalid_request";
    case "network_error":
      return "error.guide.network_error";
    case "transport_lost":
      return "error.guide.transport_lost";
    case "library_configuration":
      return "error.guide.library_configuration";
    case "start_failed":
      return "error.guide.start_failed";
    case "protocol_error":
      return "error.guide.protocol_error";
    case "unsupported":
      return "error.guide.unsupported";
    case "internal":
      return "error.guide.internal";
    default:
      return "error.guide.generic";
  }
}

function errorStatusBadgeKey(code: string, retryable: boolean, hasMissingRuntime: boolean): MessageKey | null {
  if (hasMissingRuntime) return "error.badge.missingRuntime";
  switch (code) {
    case "auth_required":
      return "error.badge.auth";
    case "billing_required":
      return "error.badge.billing";
    case "rate_limited":
      return "error.badge.rateLimit";
    case "overloaded":
      return "error.badge.busy";
    case "context_overflow":
      return "error.badge.context";
    case "model_unavailable":
      return "error.badge.model";
    case "session_expired":
      return "error.badge.session";
    case "content_filtered":
      return "error.badge.policy";
    case "network_error":
    case "transport_lost":
      return "error.badge.connection";
    case "library_configuration":
    case "start_failed":
      return "error.badge.setup";
    default:
      return retryable ? "error.badge.retryable" : null;
  }
}

export function errorCardIcon(code: string, hasMissingRuntime = false): IconName {
  if (hasMissingRuntime) return "wrench";
  switch (code) {
    case "rate_limited":
    case "overloaded":
      return "clock";
    case "auth_required":
    case "billing_required":
      return "key";
    case "context_overflow":
      return "sparkles";
    case "model_unavailable":
      return "sliders";
    case "library_configuration":
      return "puzzle";
    case "session_expired":
      return "reset";
    case "network_error":
    case "transport_lost":
      return "globe";
    case "content_filtered":
      return "shield";
    case "start_failed":
      return "wrench";
    default:
      return "info";
  }
}

function isVerboseRawMessage(message: string): boolean {
  if (message.length > MAX_INLINE_REASON_CHARS) return true;
  if (message.includes("\n")) return true;
  if (/^\s*[{[]/.test(message) && /[}\]]\s*$/.test(message)) return true;
  if (/\bat\s+[^\s]+\s*\([^)]+:\d+:\d+\)/.test(message)) return true;
  return false;
}

function summarizeReason(message: string): string {
  const firstLine =
    message
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? message.trim();
  return firstLine.length > MAX_INLINE_REASON_CHARS
    ? `${firstLine.slice(0, MAX_INLINE_REASON_CHARS - 1).trimEnd()}…`
    : firstLine;
}

/** Builds a calm, user-friendly presentation for an in-stream Agent error item. */
export function buildErrorCardPresentation(item: ItemOf<"error">, t: T): ErrorCardPresentation {
  const cleanMessage = item.message.trim();
  const normalizedDetail = item.detail?.trim() ?? "";
  const nativeCode = item.nativeCode?.trim() ?? "";

  const msgClassification = cleanMessage ? classifyUserError(cleanMessage, t) : null;
  const detailClassification =
    msgClassification?.kind !== "missing_runtime" && normalizedDetail ? classifyUserError(normalizedDetail, t) : null;
  const missingRuntime =
    msgClassification?.kind === "missing_runtime"
      ? (msgClassification.missingRuntime ?? null)
      : detailClassification?.kind === "missing_runtime"
        ? (detailClassification.missingRuntime ?? null)
        : null;
  const missingInfo =
    msgClassification?.kind === "missing_runtime"
      ? msgClassification
      : detailClassification?.kind === "missing_runtime"
        ? detailClassification
        : null;

  // Older Hosts persisted this configuration error as a protocol error.
  const managedPreferences =
    (item.code === "protocol_error" || item.code === "start_failed") &&
    isManagedPreferencesFailure(nativeCode, cleanMessage);
  const code = managedPreferences ? "start_failed" : item.code;
  const codeKey = `error.${code}` as MessageKey;
  const localizedTitle = t(codeKey);
  const defaultTitle = localizedTitle === codeKey ? t("error.generic") : localizedTitle;
  const title = missingInfo ? missingInfo.message : defaultTitle;
  const guide = missingInfo?.hint ?? t(managedPreferences ? "error.guide.macPreferences" : errorGuideKey(code));

  const verboseMsg = cleanMessage.length > 0 && isVerboseRawMessage(cleanMessage);
  const isDuplicateReason = !cleanMessage || cleanMessage === title.trim() || cleanMessage === guide.trim();
  const reasonPreview = isDuplicateReason ? null : verboseMsg ? summarizeReason(cleanMessage) : cleanMessage;

  let collapsedDetail: string | null = null;
  if (normalizedDetail && normalizedDetail !== cleanMessage) {
    collapsedDetail =
      verboseMsg && !normalizedDetail.includes(cleanMessage)
        ? `${cleanMessage}\n\n${normalizedDetail}`
        : normalizedDetail;
  } else if (verboseMsg) {
    collapsedDetail = cleanMessage;
  }

  const showCompactCodeBadge = nativeCode.length > 0 && nativeCode.length <= 28 && !collapsedDetail;
  const hasDetails = Boolean(collapsedDetail) || (nativeCode.length > 0 && !showCompactCodeBadge);

  const isAttention =
    Boolean(missingRuntime) ||
    ATTENTION_ERROR_CODES.has(item.code) ||
    item.recoveryAction === "reauth" ||
    item.recoveryAction === "billing" ||
    item.recoveryAction === "compact" ||
    item.recoveryAction === "switch_model" ||
    item.recoveryAction === "reset_session";

  const badgeKey = managedPreferences ? null : errorStatusBadgeKey(code, item.retryable, Boolean(missingRuntime));

  return {
    tone: isAttention ? "attention" : "error",
    managedPreferences,
    icon: errorCardIcon(code, Boolean(missingRuntime)),
    title,
    guide,
    statusLabel: badgeKey ? t(badgeKey) : null,
    reasonPreview,
    collapsedDetail,
    nativeCode,
    showCompactCodeBadge,
    hasDetails,
    missingRuntime,
  };
}
