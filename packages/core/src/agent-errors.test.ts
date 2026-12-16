import { describe, expect, it } from "vitest";
import {
  classifyAgentFailure,
  classifyHttpStatus,
  classifyNativeErrorCode,
  extractRetryAfterSec,
  isRetryableAgentErrorCode,
  recoveryActionForErrorCode,
  stripAnsiEscapes,
  unwrapErrorPayload,
} from "./agent-errors.ts";

describe("agent-errors", () => {
  it("strips ANSI CSI and OSC escape codes", () => {
    expect(stripAnsiEscapes("\x1b[31mError:\x1b[0m \x1b]8;;https://example.com\x07rate limited\x1b]8;;\x07")).toBe(
      "Error: rate limited",
    );
  });

  it("extracts retry-after hints from structured fields, timestamps, and natural text", () => {
    const now = 1_700_000_000_000;
    expect(extractRetryAfterSec(null, { retryAfterSec: 42 }, now)).toBe(42);
    expect(extractRetryAfterSec(null, { retry_after_ms: 15_200 }, now)).toBe(16);
    expect(extractRetryAfterSec(null, { error: { resetsAt: Math.floor(now / 1000) + 95 } }, now)).toBe(95);
    expect(extractRetryAfterSec(null, { rate_limit_info: { resetsAt: now + 31_000 } }, now)).toBe(31);
    expect(extractRetryAfterSec("HTTP 429: Retry-After: 45s", undefined, now)).toBe(45);
    expect(extractRetryAfterSec("Rate limited, please try again in 2m", undefined, now)).toBe(120);
    expect(extractRetryAfterSec("请求过于频繁，请 18 秒后重试", undefined, now)).toBe(18);
  });

  it("unwraps nested JSON error envelopes and ACP object data", () => {
    const wrapped = unwrapErrorPayload(
      'API Error: 429 {"error":{"type":"rate_limit_error","code":"rate_limit_exceeded","message":"Rate limit reached for gpt-5. Try again in 20s."}}',
    );
    expect(wrapped.message).toBe("Rate limit reached for gpt-5. Try again in 20s.");
    expect(wrapped.statusCode).toBe(429);
    expect(wrapped.nativeCode).toBe("rate_limit_exceeded");
    expect(wrapped.retryAfterSec).toBe(20);
    expect(wrapped.detail).toContain("rate_limit_exceeded");

    const acpObj = unwrapErrorPayload({
      code: -32603,
      message: "Internal error",
      data: {
        details: '402 {"error":{"code":"insufficient_quota","message":"You exceeded your current quota."}}',
      },
    });
    expect(acpObj.message).toBe("You exceeded your current quota.");
    expect(acpObj.statusCode).toBe(402);
    expect(acpObj.nativeCode).toBe("insufficient_quota");

    // Metadata-only RPC data (e.g. CodeBuddy `{"category":"auth"}`) must not replace a readable outer message.
    const metaOnly = unwrapErrorPayload({
      code: -32000,
      message: "Authentication required",
      data: { category: "auth" },
    });
    expect(metaOnly.message).toBe("Authentication required");
    expect(metaOnly.detail).toBe('{"category":"auth"}');

    const prefixedMetaOnly = unwrapErrorPayload('Authentication required: {"category":"auth"}');
    expect(prefixedMetaOnly.message).toBe("Authentication required");
    expect(prefixedMetaOnly.detail).toBe('Authentication required: {"category":"auth"}');
  });

  it("classifies HTTP status codes and provider native error codes", () => {
    expect(classifyHttpStatus(401)).toBe("auth_required");
    expect(classifyHttpStatus(402)).toBe("billing_required");
    expect(classifyHttpStatus(413)).toBe("context_overflow");
    expect(classifyHttpStatus(429)).toBe("rate_limited");
    expect(classifyHttpStatus(529)).toBe("overloaded");
    expect(classifyHttpStatus(503)).toBe("overloaded");
    expect(classifyHttpStatus(400)).toBe("invalid_request");

    expect(classifyNativeErrorCode("contextWindowExceeded")).toBe("context_overflow");
    expect(classifyNativeErrorCode("apiKeySpendLimitExceeded")).toBe("billing_required");
    expect(classifyNativeErrorCode("serverOverloaded")).toBe("overloaded");
    expect(classifyNativeErrorCode("billing_error")).toBe("billing_required");
    expect(classifyNativeErrorCode("error_max_budget_usd")).toBe("billing_required");
    expect(classifyNativeErrorCode("content_policy_violation")).toBe("content_filtered");
    expect(classifyNativeErrorCode("AGY_REBUILD_FAILED")).toBe("start_failed");
    expect(classifyNativeErrorCode("rate_limit_exceeded")).toBe("rate_limited");
    expect(classifyNativeErrorCode("ECONNRESET")).toBe("network_error");
    expect(classifyNativeErrorCode("UND_ERR_SOCKET")).toBe("network_error");
  });

  it("classifies diverse real-world provider failures and preserves transport_lost fallback", () => {
    expect(classifyAgentFailure("You exceeded your current quota, please check your plan and billing details")).toBe(
      "billing_required",
    );
    expect(classifyAgentFailure("overloaded_error: Anthropic servers are overloaded")).toBe("overloaded");
    expect(classifyAgentFailure("Error 529: Service overloaded")).toBe("overloaded");
    expect(classifyAgentFailure("prompt is too long: 215000 tokens > 200000 maximum")).toBe("context_overflow");
    expect(classifyAgentFailure("Response blocked by safety filter (PROHIBITED_CONTENT)")).toBe("content_filtered");
    expect(classifyAgentFailure("fetch failed: ECONNRESET")).toBe("network_error");
    expect(classifyAgentFailure("Connection error.: other side closed (UND_ERR_SOCKET)")).toBe("network_error");
    expect(classifyAgentFailure("other side closed (UND_ERR_SOCKET)", "transport_lost")).toBe("transport_lost");
    expect(classifyAgentFailure("dial tcp: lookup daily-cloudcode-pa.googleapis.com: no such host")).toBe(
      "network_error",
    );
    expect(classifyAgentFailure("Unexpected socket hang up", "transport_lost")).toBe("transport_lost");
    expect(classifyAgentFailure("GOOSE_PROVIDER not configured")).toBe("auth_required");
    expect(classifyAgentFailure("请求超时，请检查网络连接")).toBe("network_error");
  });

  it("maps retryability and default recovery actions consistently", () => {
    expect(isRetryableAgentErrorCode("rate_limited")).toBe(true);
    expect(isRetryableAgentErrorCode("overloaded")).toBe(true);
    expect(isRetryableAgentErrorCode("network_error")).toBe(true);
    expect(isRetryableAgentErrorCode("billing_required")).toBe(false);
    expect(isRetryableAgentErrorCode("context_overflow")).toBe(false);
    expect(isRetryableAgentErrorCode("content_filtered")).toBe(false);

    expect(recoveryActionForErrorCode("auth_required")).toBe("reauth");
    expect(recoveryActionForErrorCode("billing_required")).toBe("billing");
    expect(recoveryActionForErrorCode("context_overflow", { canCompact: true })).toBe("compact");
    expect(recoveryActionForErrorCode("context_overflow", { canCompact: false })).toBe("reset_session");
    expect(recoveryActionForErrorCode("model_unavailable")).toBe("switch_model");
    expect(recoveryActionForErrorCode("session_expired")).toBe("reset_session");
    expect(recoveryActionForErrorCode("library_configuration")).toBe("open_library");
    expect(recoveryActionForErrorCode("rate_limited")).toBeNull();
  });

  it("does not misclassify 403 model/billing/policy errors or OAuth network timeouts as auth_required", () => {
    expect(classifyHttpStatus(403, "Your organization does not have access to model claude-opus-4")).toBe(
      "model_unavailable",
    );
    expect(classifyHttpStatus(403, "Account on hold: insufficient credits remaining")).toBe("billing_required");
    expect(classifyHttpStatus(403, "Output blocked by content policy")).toBe("content_filtered");
    expect(classifyHttpStatus(403, "Forbidden")).toBe("auth_required");
    expect(classifyNativeErrorCode("PERMISSION_DENIED", "does not have access to the model gpt-5")).toBe(
      "model_unavailable",
    );
    expect(classifyNativeErrorCode("permission_error", "insufficient_quota: add funds to continue")).toBe(
      "billing_required",
    );
    expect(classifyAgentFailure("oauth token refresh timed out: ETIMEDOUT")).toBe("network_error");
    expect(classifyAgentFailure("HTTP 403: Your plan does not have access to model o3-pro")).toBe("model_unavailable");
  });
});
