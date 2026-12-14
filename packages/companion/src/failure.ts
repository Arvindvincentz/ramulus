// Pure Companion turn failure classification shared by Host runtime and Workbench UI.
import type { CompanionFailureCode, CompanionPublicDelivery } from "@ramulus/core";

export interface ClassifiedCompanionFailure {
  code: CompanionFailureCode;
  retryAfterMs: number | null;
}

function parseRetryAfterMs(text: string): number | null {
  const secMatch = /retry[- ]after[:\s]+(\d+(?:\.\d+)?)\s*(s|sec|seconds?)?\b/i.exec(text);
  if (secMatch?.[1]) {
    const val = Number.parseFloat(secMatch[1]);
    if (Number.isFinite(val) && val > 0) return Math.min(Math.round(val * 1000), 15 * 60_000);
  }
  const waitMatch = /(?:try again|wait|retry)\s+(?:in|after)\s+(\d+)\s*(s|sec|seconds?|m|min|minutes?)\b/i.exec(text);
  if (waitMatch?.[1]) {
    const val = Number.parseInt(waitMatch[1], 10);
    const unit = (waitMatch[2] ?? "s").toLowerCase();
    if (Number.isFinite(val) && val > 0) {
      const mult = unit.startsWith("m") ? 60_000 : 1_000;
      return Math.min(val * mult, 15 * 60_000);
    }
  }
  return null;
}

/**
 * Classifies a raw executor or runtime error string into a structured `CompanionFailureCode`
 * so the UI can render calm localized recovery guidance and direct CTAs instead of raw stack text.
 */
export function classifyCompanionFailure(
  errorText: string | null | undefined,
  opts?: { status?: string | null; publicDelivery?: CompanionPublicDelivery | null },
): ClassifiedCompanionFailure {
  const raw = (errorText ?? "").trim();
  const lower = raw.toLowerCase();

  if (opts?.status === "cancelled" || /\b(cancelled|canceled|aborted by user)\b/i.test(raw)) {
    return { code: "cancelled", retryAfterMs: null };
  }
  if (!raw && opts?.publicDelivery === "missing") {
    return { code: "silent_no_reply", retryAfterMs: null };
  }
  if (/workspace_unavailable|companion workspace is unavailable|directory is unavailable|unmounted/i.test(raw)) {
    return { code: "workspace_unavailable", retryAfterMs: null };
  }
  if (/executor_not_ready|not-installed|not installed|binary not found|enoent/i.test(raw)) {
    return { code: "executor_not_ready", retryAfterMs: null };
  }
  if (
    /\b402\b|insufficient[_ ]quota|billing|payment required|credit balance|out of credits|quota exceeded|exceeded.*quota|usage limit|余额不足|额度用尽/i.test(
      raw,
    )
  ) {
    return { code: "provider_quota", retryAfterMs: null };
  }
  if (
    /\b(401|403)\b|unauthoriz|invalid[_ ]api[_ ]key|authentication|needs-login|not logged in|token expired|invalid[_ ]token|forbidden|未登录|鉴权/i.test(
      raw,
    )
  ) {
    return { code: "provider_auth", retryAfterMs: null };
  }
  if (/\b429\b|rate[_ ]?limit|too many requests|overloaded|capacity|throttl|限流/i.test(raw)) {
    return { code: "provider_rate_limit", retryAfterMs: parseRetryAfterMs(raw) ?? 30_000 };
  }
  if (
    /\b(500|502|503|504)\b|service unavailable|bad gateway|upstream|model.*unavailable|internal server error/i.test(raw)
  ) {
    return { code: "provider_unavailable", retryAfterMs: parseRetryAfterMs(raw) };
  }
  if (
    /econnrefused|econnreset|enotfound|etimedout|socket hang up|fetch failed|network error|tls|connection refused|timed out/i.test(
      raw,
    )
  ) {
    return { code: "provider_network", retryAfterMs: null };
  }
  if (/permission denied|approval denied|denied by user/i.test(raw)) {
    return { code: "permission_denied", retryAfterMs: null };
  }
  if (
    (opts?.publicDelivery === "missing" && (!raw || opts?.status === "completed")) ||
    lower.includes("turn ended without a public reply") ||
    lower.includes("without publishing")
  ) {
    return { code: "silent_no_reply", retryAfterMs: null };
  }
  return { code: "unknown", retryAfterMs: null };
}
