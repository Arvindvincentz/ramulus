// Calm, localized failure presentation and recovery routing for Companion turns & system alerts.

import { classifyCompanionFailure } from "@ramulus/companion";
import type { CompanionFailureCode, CompanionPublicDelivery, CompanionTurn } from "@ramulus/core";

export interface CompanionFailureView {
  code: CompanionFailureCode;
  tone: "error" | "attention" | "muted";
  titleKey: string;
  bodyKey: string;
  canRetry: boolean;
  canCheck: boolean;
  canOpenProviders: boolean;
  canOpenSettings: boolean;
  retryAt: number | null;
  rawDetail: string | null;
}

const MISSING_REPLY_PREFIX_RE = /^Turn ended without a public reply(?:\s*\(([\s\S]*)\))?\.?$/i;

export function extractRawErrorFromNotice(text: string): { isMissingReply: boolean; rawError: string | null } {
  const trimmed = text.trim();
  const match = MISSING_REPLY_PREFIX_RE.exec(trimmed);
  if (!match) return { isMissingReply: false, rawError: trimmed || null };
  return { isMissingReply: true, rawError: match[1]?.trim() || null };
}

export function buildCompanionFailureView(input: {
  turn?: CompanionTurn | null;
  errorText?: string | null;
  status?: CompanionTurn["status"] | null;
  publicDelivery?: CompanionPublicDelivery | null;
}): CompanionFailureView {
  const status = input.turn?.status ?? input.status ?? "failed";
  const publicDelivery = input.turn?.publicDelivery ?? input.publicDelivery ?? null;
  const rawError = (input.turn?.error ?? input.errorText ?? "").trim() || null;

  if (status === "unknown") {
    return {
      code: input.turn?.failureCode ?? "provider_network",
      tone: "attention",
      titleKey: "companion.failure.unknownTitle",
      bodyKey: "companion.failure.unknownBody",
      canRetry: true,
      canCheck: true,
      canOpenProviders: false,
      canOpenSettings: false,
      retryAt: input.turn?.retryAt ?? null,
      rawDetail: rawError,
    };
  }

  const classified = input.turn?.failureCode
    ? { code: input.turn.failureCode, retryAfterMs: null }
    : classifyCompanionFailure(rawError, { status, publicDelivery });

  const code = classified.code;
  const retryAt = input.turn?.retryAt ?? null;

  switch (code) {
    case "provider_quota":
      return {
        code,
        tone: "attention",
        titleKey: "companion.failure.quotaTitle",
        bodyKey: "companion.failure.quotaBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: true,
        canOpenSettings: true,
        retryAt,
        rawDetail: rawError,
      };
    case "provider_auth":
      return {
        code,
        tone: "attention",
        titleKey: "companion.failure.authTitle",
        bodyKey: "companion.failure.authBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: true,
        canOpenSettings: true,
        retryAt,
        rawDetail: rawError,
      };
    case "provider_rate_limit":
      return {
        code,
        tone: "attention",
        titleKey: "companion.failure.rateLimitTitle",
        bodyKey: "companion.failure.rateLimitBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: false,
        retryAt,
        rawDetail: rawError,
      };
    case "provider_network":
    case "provider_unavailable":
      return {
        code,
        tone: "attention",
        titleKey: "companion.failure.networkTitle",
        bodyKey: "companion.failure.networkBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: false,
        retryAt,
        rawDetail: rawError,
      };
    case "executor_not_ready":
      return {
        code,
        tone: "error",
        titleKey: "companion.failure.executorTitle",
        bodyKey: "companion.failure.executorBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: true,
        canOpenSettings: true,
        retryAt,
        rawDetail: rawError,
      };
    case "workspace_unavailable":
      return {
        code,
        tone: "error",
        titleKey: "companion.failure.workspaceTitle",
        bodyKey: "companion.failure.workspaceBody",
        canRetry: false,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: true,
        retryAt,
        rawDetail: rawError,
      };
    case "permission_denied":
      return {
        code,
        tone: "muted",
        titleKey: "companion.failure.permissionTitle",
        bodyKey: "companion.failure.permissionBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: false,
        retryAt,
        rawDetail: rawError,
      };
    case "cancelled":
      return {
        code,
        tone: "muted",
        titleKey: "companion.failure.cancelledTitle",
        bodyKey: "companion.failure.cancelledBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: false,
        retryAt,
        rawDetail: rawError,
      };
    case "silent_no_reply":
      return {
        code,
        tone: "muted",
        titleKey: "companion.failure.silentTitle",
        bodyKey: "companion.failure.silentBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: false,
        retryAt,
        rawDetail: rawError,
      };
    default:
      return {
        code: "unknown",
        tone: "error",
        titleKey: "companion.failure.genericTitle",
        bodyKey: "companion.failure.genericBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: false,
        retryAt,
        rawDetail: rawError,
      };
  }
}
