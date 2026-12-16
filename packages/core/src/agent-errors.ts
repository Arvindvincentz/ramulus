// Shared pure error unwrapping, classification, retry-after extraction, and recovery mapping
// for all external Agent adapters (@ramulus/agents), built-in executor (@ramulus/engine), and Host.
import type { AgentErrorCode } from "./agent-protocol.ts";
import type { ErrorRecoveryAction } from "./items.ts";

// biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI CSI/OSC terminal escape codes from CLI error output
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/** Removes terminal ANSI CSI/OSC escape sequences from CLI error output. */
export function stripAnsiEscapes(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

export interface UnwrappedErrorPayload {
  /** Clean human-readable primary error message. */
  message: string;
  /** Optional raw or supplementary technical detail when distinct from `message`. */
  detail: string | null;
  /** Extracted HTTP status code (`400..599`) when present. */
  statusCode: number | null;
  /** Extracted provider/runtime native error code or subtype when present. */
  nativeCode: string | null;
  /** Extracted retry wait hint in seconds when present. */
  retryAfterSec: number | null;
}

const MAX_RETRY_AFTER_SEC = 86_400;
const MAX_DETAIL_CHARS = 1_600;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = stripAnsiEscapes(value).trim();
  return cleaned || null;
}

function asHttpStatus(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599) return value;
  if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (parsed >= 400 && parsed <= 599) return parsed;
  }
  return null;
}

function clampRetryAfter(seconds: number): number | null {
  if (!Number.isFinite(seconds)) return null;
  const rounded = Math.ceil(seconds);
  if (rounded <= 0 || rounded > MAX_RETRY_AFTER_SEC) return null;
  return rounded;
}

function parseTimestampToRetryAfterSec(value: unknown, nowMs: number): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // Distinguish Unix seconds (< 1e11) from Unix milliseconds (>= 1e11).
    const targetMs = value < 1e11 ? value * 1000 : value;
    return clampRetryAfter((targetMs - nowMs) / 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return parseTimestampToRetryAfterSec(numeric, nowMs);
    }
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs)) {
      return clampRetryAfter((parsedMs - nowMs) / 1000);
    }
  }
  return null;
}

function parseRetryAfterHeaderOrValue(value: unknown, nowMs: number, unit: "sec" | "ms"): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return clampRetryAfter(unit === "ms" ? value / 1000 : value);
  }
  if (typeof value === "string" && value.trim()) {
    const trimmed = value.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return clampRetryAfter(unit === "ms" ? numeric / 1000 : numeric);
    }
    const dateMs = Date.parse(trimmed);
    if (Number.isFinite(dateMs)) {
      return clampRetryAfter((dateMs - nowMs) / 1000);
    }
  }
  return null;
}

function extractRetryAfterFromObject(obj: Record<string, unknown>, nowMs: number, depth = 0): number | null {
  if (depth > 4) return null;
  const secKeys = [
    "retryAfterSec",
    "retry_after_sec",
    "retryAfterSeconds",
    "retry_after_seconds",
    "retryAfter",
    "retry_after",
  ];
  for (const key of secKeys) {
    const hit = parseRetryAfterHeaderOrValue(obj[key], nowMs, "sec");
    if (hit !== null) return hit;
  }
  const msKeys = ["retryAfterMs", "retry_after_ms", "retryDelayMs", "retry_delay_ms", "delayMs", "delay_ms"];
  for (const key of msKeys) {
    const hit = parseRetryAfterHeaderOrValue(obj[key], nowMs, "ms");
    if (hit !== null) return hit;
  }
  const resetKeys = ["resetsAt", "resets_at", "resetAt", "reset_at", "retryAt", "retry_at"];
  for (const key of resetKeys) {
    const hit = parseTimestampToRetryAfterSec(obj[key], nowMs);
    if (hit !== null) return hit;
  }
  for (const nestedKey of ["error", "data", "details", "rate_limit_info", "rateLimitInfo", "metadata", "_meta"]) {
    const child = asRecord(obj[nestedKey]);
    if (child) {
      const hit = extractRetryAfterFromObject(child, nowMs, depth + 1);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/** Extracts a retry wait hint in seconds from structured error data or natural-language error messages. */
export function extractRetryAfterSec(input?: string | null, data?: unknown, nowMs = Date.now()): number | null {
  const rec = asRecord(data);
  if (rec) {
    const structured = extractRetryAfterFromObject(rec, nowMs);
    if (structured !== null) return structured;
  }
  if (!input) return null;
  const text = stripAnsiEscapes(input);

  // Compound minutes + seconds: "try again in 1m 30s", "resets in 2m15s"
  const compound =
    /(?:retry[- ]?after|try again in|wait|resets? in|available in)\s*:?\s*(\d+)\s*m(?:in(?:utes?)?)?\s*(\d+)\s*s(?:ec(?:onds?)?)?/i.exec(
      text,
    );
  if (compound?.[1] && compound[2]) {
    const mins = Number.parseInt(compound[1], 10);
    const secs = Number.parseInt(compound[2], 10);
    return clampRetryAfter(mins * 60 + secs);
  }

  // Single unit English: "retry-after: 30", "try again in 2 minutes", "wait 500ms", "resets in 1 hour"
  const en =
    /(?:retry[- ]?after|try again in|please wait|wait|resets? in|available in|back off for)\s*:?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)?\b/i.exec(
      text,
    );
  if (en?.[1]) {
    const amount = Number.parseFloat(en[1]);
    const unit = (en[2] ?? "s").toLowerCase();
    if (unit.startsWith("ms") || unit.startsWith("millisecond")) return clampRetryAfter(amount / 1000);
    if (unit.startsWith("h")) return clampRetryAfter(amount * 3600);
    if (unit.startsWith("m")) return clampRetryAfter(amount * 60);
    return clampRetryAfter(amount);
  }

  // Chinese: "30 秒后可重试", "请等待 2 分钟", "10秒后重试"
  const zh = /(?:(\d+)\s*(秒|分钟|小时)\s*后(?:可)?重试|(?:等待|稍候)\s*(\d+)\s*(秒|分钟|小时))/.exec(text);
  const zhAmount = zh?.[1] ?? zh?.[3];
  const zhUnit = zh?.[2] ?? zh?.[4];
  if (zhAmount && zhUnit) {
    const amount = Number.parseInt(zhAmount, 10);
    if (zhUnit === "小时") return clampRetryAfter(amount * 3600);
    if (zhUnit === "分钟") return clampRetryAfter(amount * 60);
    return clampRetryAfter(amount);
  }

  return null;
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function compactDetail(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = stripAnsiEscapes(raw).trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_DETAIL_CHARS ? `${cleaned.slice(0, MAX_DETAIL_CHARS)}…` : cleaned;
}

type InternalUnwrappedPayload = UnwrappedErrorPayload & { serializedFallback?: boolean };

function stripInternalUnwrap(res: InternalUnwrappedPayload): UnwrappedErrorPayload {
  return {
    message: res.message,
    detail: res.detail,
    statusCode: res.statusCode,
    nativeCode: res.nativeCode,
    retryAfterSec: res.retryAfterSec,
  };
}

function unwrapObjectPayload(obj: Record<string, unknown>, nowMs: number, depth = 0): InternalUnwrappedPayload {
  if (depth > 4) {
    return {
      message: compactDetail(JSON.stringify(obj)) ?? "Error",
      detail: null,
      statusCode: null,
      nativeCode: null,
      retryAfterSec: null,
      serializedFallback: true,
    };
  }

  const statusCode =
    asHttpStatus(obj.httpStatusCode) ??
    asHttpStatus(obj.statusCode) ??
    asHttpStatus(obj.status_code) ??
    asHttpStatus(obj.status) ??
    asHttpStatus(obj.code);

  const rawNativeCode =
    asNonEmptyString(obj.errorCode) ??
    asNonEmptyString(obj.error_code) ??
    asNonEmptyString(obj.code) ??
    asNonEmptyString(obj.errorType) ??
    asNonEmptyString(obj.error_type) ??
    asNonEmptyString(obj.type) ??
    (typeof obj.status === "string" ? asNonEmptyString(obj.status) : null);

  const retryAfterSec = extractRetryAfterFromObject(obj, nowMs);

  // Unwrap nested `error` object first (OpenAI, Anthropic, Google/Gemini, Cloud Code, JSON-RPC envelopes)
  const nestedError = asRecord(obj.error);
  if (nestedError) {
    const inner = unwrapObjectPayload(nestedError, nowMs, depth + 1);
    const outerMsg = asNonEmptyString(obj.message) ?? asNonEmptyString(obj.details) ?? asNonEmptyString(obj.detail);
    const hasInnerMessage = Boolean(inner.message && !inner.serializedFallback);
    const message = hasInnerMessage ? inner.message : outerMsg || inner.message || "Request failed";
    const resolvedStatus = inner.statusCode ?? statusCode;
    const resolvedNative = inner.nativeCode ?? (rawNativeCode !== "error" ? rawNativeCode : null);
    const resolvedRetry = inner.retryAfterSec ?? retryAfterSec ?? extractRetryAfterSec(message, undefined, nowMs);
    const extraDetail =
      inner.detail ??
      (hasInnerMessage
        ? outerMsg && outerMsg !== message && !message.includes(outerMsg)
          ? outerMsg
          : null
        : inner.message && inner.message !== message
          ? inner.message
          : null);
    return {
      message,
      detail: compactDetail(extraDetail),
      statusCode: resolvedStatus,
      nativeCode: resolvedNative,
      retryAfterSec: resolvedRetry,
      ...(!hasInnerMessage && !outerMsg && inner.serializedFallback ? { serializedFallback: true } : {}),
    };
  }

  // Check nested `data` object (JSON-RPC RequestError.data)
  const nestedData = asRecord(obj.data);
  if (nestedData) {
    const inner = unwrapObjectPayload(nestedData, nowMs, depth + 1);
    const outerMsg = asNonEmptyString(obj.message);
    const isGenericOuter =
      !outerMsg ||
      /^(?:internal error|invalid params|request failed|error|unknown error|authentication required)$/i.test(outerMsg);
    // Metadata-only `data` objects (e.g. CodeBuddy `{"category":"auth"}`) must not replace a readable outer message.
    const hasInnerMessage = Boolean(inner.message && !inner.serializedFallback);
    const message = isGenericOuter && hasInnerMessage ? inner.message : outerMsg || inner.message || "Request failed";
    const detailParts: string[] = [];
    if (
      (!isGenericOuter || !hasInnerMessage) &&
      inner.message &&
      inner.message !== message &&
      !message.includes(inner.message)
    ) {
      detailParts.push(inner.message);
    }
    if (inner.detail && inner.detail !== message && !detailParts.includes(inner.detail)) {
      detailParts.push(inner.detail);
    }
    return {
      message,
      detail: compactDetail(detailParts.join("\n") || null),
      statusCode: inner.statusCode ?? statusCode,
      nativeCode: inner.nativeCode ?? rawNativeCode,
      retryAfterSec: inner.retryAfterSec ?? retryAfterSec ?? extractRetryAfterSec(message, undefined, nowMs),
      ...(!hasInnerMessage && !outerMsg && inner.serializedFallback ? { serializedFallback: true } : {}),
    };
  }

  // Extract string fields in priority order
  const detailField =
    asNonEmptyString(obj.details) ??
    asNonEmptyString(obj.detail) ??
    asNonEmptyString(obj.additionalDetails) ??
    asNonEmptyString(obj.additional_details);
  const messageField =
    asNonEmptyString(obj.message) ??
    asNonEmptyString(obj.error) ??
    asNonEmptyString(obj.error_description) ??
    asNonEmptyString(obj.reason) ??
    asNonEmptyString(obj.description);

  // If `details` or `message` itself wraps a JSON string (e.g. Gemini CLI `{ details: "{\"error\":...}" }`), unwrap it!
  if (detailField) {
    const unwrappedDetail = unwrapStringPayload(detailField, nowMs);
    if (!messageField || /^(?:internal error|invalid params|request failed|error|unknown error)$/i.test(messageField)) {
      return {
        message: unwrappedDetail.message,
        detail: unwrappedDetail.detail,
        statusCode: unwrappedDetail.statusCode ?? statusCode,
        nativeCode: unwrappedDetail.nativeCode ?? rawNativeCode,
        retryAfterSec: unwrappedDetail.retryAfterSec ?? retryAfterSec,
      };
    }
    const unwrappedMsg = unwrapStringPayload(messageField, nowMs);
    const combinedDetail =
      unwrappedDetail.message !== unwrappedMsg.message && !unwrappedMsg.message.includes(unwrappedDetail.message)
        ? unwrappedDetail.message
        : (unwrappedMsg.detail ?? unwrappedDetail.detail);
    return {
      message: unwrappedMsg.message,
      detail: compactDetail(combinedDetail),
      statusCode: unwrappedMsg.statusCode ?? unwrappedDetail.statusCode ?? statusCode,
      nativeCode: unwrappedMsg.nativeCode ?? unwrappedDetail.nativeCode ?? rawNativeCode,
      retryAfterSec: unwrappedMsg.retryAfterSec ?? unwrappedDetail.retryAfterSec ?? retryAfterSec,
    };
  }

  if (messageField) {
    const unwrappedMsg = unwrapStringPayload(messageField, nowMs);
    return {
      message: unwrappedMsg.message,
      detail: unwrappedMsg.detail,
      statusCode: unwrappedMsg.statusCode ?? statusCode,
      nativeCode: unwrappedMsg.nativeCode ?? rawNativeCode,
      retryAfterSec: unwrappedMsg.retryAfterSec ?? retryAfterSec,
    };
  }

  const serialized = compactDetail(JSON.stringify(obj)) ?? "Error";
  return {
    message: serialized,
    detail: null,
    statusCode,
    nativeCode: rawNativeCode,
    retryAfterSec: retryAfterSec ?? extractRetryAfterSec(serialized, undefined, nowMs),
    serializedFallback: true,
  };
}

function unwrapStringPayload(raw: string, nowMs: number): UnwrappedErrorPayload {
  const cleaned = stripAnsiEscapes(raw).trim();
  if (!cleaned) {
    return { message: "", detail: null, statusCode: null, nativeCode: null, retryAfterSec: null };
  }

  // Case 1: entire string is a JSON object
  const directJson = tryParseJsonObject(cleaned);
  if (directJson) {
    const unwrapped = stripInternalUnwrap(unwrapObjectPayload(directJson, nowMs));
    const keepRawDetail =
      unwrapped.detail ??
      (unwrapped.message !== cleaned && cleaned.length > unwrapped.message.length + 12 ? cleaned : null);
    return { ...unwrapped, detail: compactDetail(keepRawDetail) };
  }

  // Case 2: prefix + embedded JSON object, e.g.:
  //   "Cloud Code Assist API error (429): {\"error\":{\"message\":\"...\"}}"
  //   "API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"...\"}}"
  //   "429 {\"error\":{\"message\":\"...\"}}"
  const braceIdx = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (braceIdx > 0 && lastBrace > braceIdx) {
    const prefix = cleaned.slice(0, braceIdx).trim();
    const jsonSlice = cleaned.slice(braceIdx, lastBrace + 1);
    const parsed = tryParseJsonObject(jsonSlice);
    if (parsed) {
      const prefixStatusMatch = /\b([45]\d{2})\b/.exec(prefix);
      const prefixStatus = prefixStatusMatch?.[1] ? asHttpStatus(prefixStatusMatch[1]) : null;
      const unwrapped = unwrapObjectPayload(parsed, nowMs);
      if (unwrapped.message && !unwrapped.serializedFallback) {
        return {
          message: unwrapped.message,
          detail: compactDetail(unwrapped.detail ?? cleaned),
          statusCode: unwrapped.statusCode ?? prefixStatus,
          nativeCode: unwrapped.nativeCode,
          retryAfterSec: unwrapped.retryAfterSec ?? extractRetryAfterSec(cleaned, undefined, nowMs),
        };
      }
      const cleanPrefix = prefix.replace(/[:\-\s]+$/, "").trim();
      if (cleanPrefix && unwrapped.serializedFallback) {
        return {
          message: cleanPrefix,
          detail: compactDetail(cleaned),
          statusCode: unwrapped.statusCode ?? prefixStatus,
          nativeCode: unwrapped.nativeCode,
          retryAfterSec: unwrapped.retryAfterSec ?? extractRetryAfterSec(cleaned, undefined, nowMs),
        };
      }
    }
  }

  // Case 3: plain text error message (extract status code & retry-after hints if present)
  const statusMatch = /\b(?:HTTP|status|code)\s*[:(]?\s*([45]\d{2})\b/i.exec(cleaned);
  const statusCode = statusMatch?.[1] ? asHttpStatus(statusMatch[1]) : null;
  return {
    message: cleaned,
    detail: null,
    statusCode,
    nativeCode: null,
    retryAfterSec: extractRetryAfterSec(cleaned, undefined, nowMs),
  };
}

/**
 * Unwraps nested JSON, API envelopes, JSON-RPC error data, and ANSI-polluted strings
 * into a clean primary message plus structured diagnostics (`detail`, `statusCode`, `nativeCode`, `retryAfterSec`).
 */
export function unwrapErrorPayload(raw: unknown, nowMs = Date.now()): UnwrappedErrorPayload {
  if (typeof raw === "string") return unwrapStringPayload(raw, nowMs);
  if (raw instanceof Error) {
    const extra = raw as Error & { code?: unknown; status?: unknown; statusCode?: unknown; data?: unknown };
    const base: Record<string, unknown> = { message: raw.message };
    if (extra.data !== undefined) base.data = extra.data;
    if (extra.status !== undefined) base.status = extra.status;
    if (extra.statusCode !== undefined) base.statusCode = extra.statusCode;
    if (extra.code !== undefined) base.code = extra.code;
    return stripInternalUnwrap(unwrapObjectPayload(base, nowMs));
  }
  const rec = asRecord(raw);
  if (rec) return stripInternalUnwrap(unwrapObjectPayload(rec, nowMs));
  return unwrapStringPayload(String(raw ?? ""), nowMs);
}

// ── Ordered classification patterns ──

const AUTH_PATTERN =
  /\b(unauthori[sz]ed|unauthenticated|not logged in|log ?in required|sign ?in required|authentication(?:[_ -]?(?:failed|error|required))?|oauth(?:_org_not_allowed|[_ -]?(?:failed|error|required|expired|invalid|revoked))|expired token|token expired|invalid[_ -]?api[_ -]?key|api key not valid|invalid[_ -]?token|invalid[_ -]?credentials?|cloud_credential_error|permission_error|permission_denied|verification_required|missing api key|no api key|goose_provider|goose_model)\b|(?:\b(?:http|status|code|error)(?:[ \t]*[:(][ \t]*|[ \t]+)(?:401|403)\b|\b401[ \t]+unauthori[sz]ed\b|\b403[ \t]+forbidden\b)|(?:\u672a\u767b\u5f55|\u8ba4\u8bc1\u5931\u8d25|\u9700\u8981\u91cd\u65b0\u767b\u5f55|\u5bc6\u94a5\u65e0\u6548|\u6388\u6743\u5931\u8d25|\u51ed\u636e\u65e0\u6548)/i;

const BILLING_PATTERN =
  /\b(402|payment required|billing[_ -]?error|insufficient[_ -]?quota|insufficient[_ -]?balance|insufficient[_ -]?credits?|credit balance(?: is)? too low|out of credits?|no credits? remaining|spend limit(?: exceeded)?|budget(?: exceeded| exhausted)|account[_ -]?on[_ -]?hold|exceeded your current quota|plan(?: limit| quota) reached|add funds|top up|subscription (?:expired|inactive|required))\b|(?:\u4f59\u989d\u4e0d\u8db3|\u989d\u5ea6\u4e0d\u8db3|\u914d\u989d\u5df2\u7528\u5c3d|\u8d26\u6237\u6b20\u8d39|\u8d39\u7528\u4e0d\u8db3|\u8bf7\u5145\u503c)/i;

const CONTEXT_OVERFLOW_PATTERN =
  /\b(413|context[_\s-]?length[_\s-]?exceeded|context[_\s-]?window[_\s-]?(?:exceeded|overflow|limit)|maximum context length|prompt[_\s-]?is[_\s-]?too[_\s-]?long|prompt_too_long|too many tokens|input is too long|exceeds the maximum number of tokens|request[_\s-]?too[_\s-]?large|token limit exceeded|max_output_tokens|contextWindowExceeded|context_window_will_overflow|reduce the length of the messages)\b|(?:\u4e0a\u4e0b\u6587\u957f\u5ea6|\u4e0a\u4e0b\u6587\u8d85\u9650|\u8d85\u51fa\u4e0a\u4e0b\u6587|\u8f93\u5165\u8fc7\u957f|token\s*\u8d85\u9650)/i;

const RATE_LIMIT_PATTERN =
  /\b(429|rate[_ -]?limit(?:ed|s|ing|_exceeded|_error)?|too many requests|resource[_ ]exhausted|requests? per (?:minute|day|second)|tokens? per (?:minute|day)|throttl(?:ed|ing)|retry[_ -]?after|usage limit(?: exceeded)?|hit your (?:usage )?limit|quota(?: exceeded| limit)|rateLimitExceeded|usageLimitExceeded)\b|(?:\u901f\u7387\u9650\u5236|\u9891\u7387\u9650\u5236|\u8bf7\u6c42\u8fc7\u4e8e\u9891\u7e41|\u89e6\u53d1\u9650\u6d41)/i;

const OVERLOADED_PATTERN =
  /\b(529|502|503|504|overloaded(?:_error)?|serverOverloaded|service[_ -]?unavailable|temporarily unavailable|bad gateway|gateway timeout|capacity (?:exhausted|exceeded|limit|unavailable)|high demand|upstream unavailable|server is busy|flexUnavailable|policyCapacityUnavailable)\b|(?:\u670d\u52a1\u7e41\u5fd9|\u670d\u52a1\u8fc7\u8f7d|\u670d\u52a1\u6682\u65f6\u4e0d\u53ef\u7528|\u7b97\u529b\u7d27\u5f20)/i;

const MODEL_UNAVAILABLE_PATTERN =
  /\b(model[_ -]?not[_ -]?found|modelNotFound|unknown model|invalid model|unsupported model|model[^\n]{0,60}(?:not found|unavailable|not supported|does not exist|invalid|deprecated|retired)|does not have access to (?:the )?model|no access to model|modelProviderNotConfigured)\b|(?:\u6a21\u578b\u4e0d\u53ef\u7528|\u627e\u4e0d\u5230\u6a21\u578b|\u4e0d\u652f\u6301\u8be5\u6a21\u578b)/i;

const SESSION_EXPIRED_PATTERN =
  /\b(session (?:not found|expired|does not exist)|no such session|unknown session|thread (?:not found|expired|does not exist)|no rollout found|unknown thread|conversation not found|failed to rebuild agent)\b|(?:\u4f1a\u8bdd\u5df2\u8fc7\u671f|\u627e\u4e0d\u5230\u4f1a\u8bdd)/i;

const CONTENT_FILTER_PATTERN =
  /\b(content[_ -]?filter(?:ed)?|content[_ -]?policy|safety[_ -]?(?:filter|block(?:ed)?)|prohibited[_ -]?content|recitation|moderation|cyberPolicy|bioPolicy|misalignmentPolicyViolation|inferenceHookDenied|tooManyDenials|output blocked|response was filtered|violates? (?:our )?(?:usage |safety |content )?policy|refused by (?:the )?model)\b|(?:\u5b89\u5168\u7b56\u7565|\u5185\u5bb9\u5ba1\u6838|\u5185\u5bb9\u8fc7\u6ee4|\u62d2\u7edd\u56de\u7b54)/i;

const NETWORK_PATTERN =
  /\b(ECONNREFUSED|ECONNRESET|UND_ERR_SOCKET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|fetch failed|socket hang up|network error|connection (?:refused|reset|closed|timed out|lost|failed)|stream (?:disconnected|stalled|connection failed|closed unexpectedly)|request timed out|timed out|tls|ssl certificate|proxy error|dns lookup failed|no such host|dial tcp|name resolution failed|temporary failure in name resolution|httpConnectionFailed|responseStreamConnectionFailed|responseStreamDisconnected|responseTooManyFailedAttempts)\b|(?:\u7f51\u7edc\u8fde\u63a5\u5931\u8d25|\u8fde\u63a5\u8d85\u65f6|\u8bf7\u6c42\u8d85\u65f6|\u7f51\u7edc\u5f02\u5e38)/i;

const INVALID_REQUEST_PATTERN =
  /\b(invalid[_ -]?request(?:_error)?|bad[_ -]?request|badRequest|invalid[_ -]?params?|malformed|image_error|sandboxError|error_max_turns|error_max_structured_output_retries|unsupported media|unsupported image)\b/i;

/** Maps an HTTP error status code + optional message into a canonical `AgentErrorCode`. */
export function classifyHttpStatus(status: number, message = "", nativeCode?: string | null): AgentErrorCode {
  if (status === 401) return "auth_required";
  if (status === 403) {
    if (BILLING_PATTERN.test(message)) return "billing_required";
    if (MODEL_UNAVAILABLE_PATTERN.test(message)) return "model_unavailable";
    if (CONTENT_FILTER_PATTERN.test(message)) return "content_filtered";
    return "auth_required";
  }
  if (status === 402) return "billing_required";
  if (status === 413) return "context_overflow";
  if (status === 429) {
    if (nativeCode && /billing|insufficient_quota/i.test(nativeCode)) return "billing_required";
    if (BILLING_PATTERN.test(message) && !/\b(?:per minute|per second|retry[_ -]?after|rpm|tpm)\b/i.test(message)) {
      return "billing_required";
    }
    return "rate_limited";
  }
  if (status === 529 || status === 502 || status === 503 || status === 504) return "overloaded";
  if (status === 404) {
    if (SESSION_EXPIRED_PATTERN.test(message)) return "session_expired";
    if (MODEL_UNAVAILABLE_PATTERN.test(message) || /\bmodel\b/i.test(message)) return "model_unavailable";
    return "invalid_request";
  }
  if (status === 400 || status === 422) {
    if (CONTEXT_OVERFLOW_PATTERN.test(message)) return "context_overflow";
    if (BILLING_PATTERN.test(message)) return "billing_required";
    if (MODEL_UNAVAILABLE_PATTERN.test(message)) return "model_unavailable";
    if (CONTENT_FILTER_PATTERN.test(message)) return "content_filtered";
    if (AUTH_PATTERN.test(message)) return "auth_required";
    if (SESSION_EXPIRED_PATTERN.test(message)) return "session_expired";
    return "invalid_request";
  }
  if (status >= 500) {
    if (OVERLOADED_PATTERN.test(message)) return "overloaded";
    return "internal";
  }
  return "protocol_error";
}

/**
 * Maps a known provider/protocol native error code (Codex `CodexErrorInfo`, Claude `assistant.error`
 * / `result.subtype`, Anthropic/OpenAI/Gemini error codes, JSON-RPC codes) into `AgentErrorCode`.
 */
export function classifyNativeErrorCode(
  nativeCode: string | null | undefined,
  message = "",
  statusCode?: number | null,
): AgentErrorCode | null {
  if (!nativeCode) return null;
  const trimmed = nativeCode.trim();
  if (!trimmed) return null;

  // Numeric JSON-RPC or HTTP status encoded as string
  if (/^-?\d+$/.test(trimmed)) {
    const n = Number.parseInt(trimmed, 10);
    if (n === -32000) return "auth_required";
    if (n === -32601) return "unsupported";
    if (n === -32002 && SESSION_EXPIRED_PATTERN.test(message)) return "session_expired";
    if (n === -32602) {
      if (SESSION_EXPIRED_PATTERN.test(message)) return "session_expired";
      if (MODEL_UNAVAILABLE_PATTERN.test(message)) return "model_unavailable";
      if (CONTEXT_OVERFLOW_PATTERN.test(message)) return "context_overflow";
      return "invalid_request";
    }
    if (n >= 400 && n <= 599) return classifyHttpStatus(n, message);
    return null;
  }

  switch (trimmed) {
    // Codex `CodexErrorInfo` + `ModelProviderError`
    case "unauthorized":
    case "authentication_failed":
    case "authentication_error":
    case "oauth_org_not_allowed":
    case "verification_required":
    case "cloud_credential_error":
    case "invalid_api_key":
    case "UNAUTHENTICATED":
    case "auth_required":
      return "auth_required";

    case "permission_error":
    case "PERMISSION_DENIED":
      if (BILLING_PATTERN.test(message)) return "billing_required";
      if (MODEL_UNAVAILABLE_PATTERN.test(message)) return "model_unavailable";
      if (CONTENT_FILTER_PATTERN.test(message)) return "content_filtered";
      return "auth_required";

    case "sessionBudgetExceeded":
    case "apiKeySpendLimitExceeded":
    case "projectSpendLimitExceeded":
    case "organizationSpendLimitExceeded":
    case "billing_error":
    case "account_on_hold":
    case "error_max_budget_usd":
    case "insufficient_quota":
    case "insufficient_balance":
    case "billing_required":
      return "billing_required";

    case "contextWindowExceeded":
    case "context_window_will_overflow":
    case "context_length_exceeded":
    case "prompt_too_long":
    case "max_output_tokens":
    case "request_too_large":
    case "context_overflow":
      return "context_overflow";

    case "rateLimitExceeded":
    case "usageLimitExceeded":
    case "rate_limit":
    case "rate_limit_error":
    case "rate_limit_exceeded":
    case "rate_limited":
    case "RESOURCE_EXHAUSTED":
      if (BILLING_PATTERN.test(message) && !/\b(?:per minute|per second|retry[_ -]?after|rpm|tpm)\b/i.test(message)) {
        return "billing_required";
      }
      return "rate_limited";

    case "serverOverloaded":
    case "policyCapacityUnavailable":
    case "flexUnavailable":
    case "overloaded":
    case "overloaded_error":
    case "service_unavailable":
    case "UNAVAILABLE":
      return "overloaded";

    case "modelNotFound":
    case "model_not_found":
    case "model_unavailable":
    case "modelProviderNotConfigured":
    case "modelProviderMismatch":
    case "modelProviderPolicyConflict":
      return "model_unavailable";

    case "not_found_error":
    case "NOT_FOUND":
      if (SESSION_EXPIRED_PATTERN.test(message)) return "session_expired";
      if (MODEL_UNAVAILABLE_PATTERN.test(message) || /\bmodel\b/i.test(message)) return "model_unavailable";
      return "invalid_request";

    case "session_expired":
      return "session_expired";

    case "cyberPolicy":
    case "bioPolicy":
    case "misalignmentPolicyViolation":
    case "inferenceHookDenied":
    case "tooManyDenials":
    case "content_filter":
    case "content_filtered":
    case "content_policy_violation":
    case "refusal":
    case "SAFETY":
    case "RECITATION":
    case "PROHIBITED_CONTENT":
      return "content_filtered";

    case "AGY_REBUILD_FAILED":
      return "start_failed";

    case "httpConnectionFailed":
    case "responseStreamConnectionFailed":
    case "responseStreamDisconnected":
    case "responseTooManyFailedAttempts":
    case "DEADLINE_EXCEEDED":
    case "ECONNRESET":
    case "UND_ERR_SOCKET":
    case "network_error":
      if (statusCode && statusCode >= 400 && statusCode <= 599) {
        return classifyHttpStatus(statusCode, message);
      }
      return "network_error";

    case "badRequest":
    case "sandboxError":
    case "threadRollbackFailed":
    case "activeTurnNotSteerable":
    case "invalid_request":
    case "invalid_request_error":
    case "INVALID_ARGUMENT":
    case "error_max_turns":
    case "error_max_structured_output_retries":
    case "image_error":
      // Refine generic `invalid_request` when the underlying message is clearly context overflow, billing, or model.
      if (CONTEXT_OVERFLOW_PATTERN.test(message)) return "context_overflow";
      if (BILLING_PATTERN.test(message)) return "billing_required";
      if (MODEL_UNAVAILABLE_PATTERN.test(message)) return "model_unavailable";
      if (CONTENT_FILTER_PATTERN.test(message)) return "content_filtered";
      return "invalid_request";

    case "internalServerError":
    case "server_error":
    case "api_error":
    case "INTERNAL":
      if (OVERLOADED_PATTERN.test(message)) return "overloaded";
      return "internal";

    case "error_during_execution":
    case "other":
    case "unknown":
      return null;

    default:
      return null;
  }
}

/** Codex reports a configuration failure under the generic JSON-RPC invalid request code. */
export function isManagedPreferencesFailure(nativeCode: string | null | undefined, message: string): boolean {
  return nativeCode === "-32600" && /failed to synchronize managed preferences/i.test(message);
}

/**
 * Classifies an Agent/provider error using structured hints (`nativeCode`, `statusCode`) first,
 * then carefully ordered message heuristics.
 */
export function classifyAgentFailure(
  message: string,
  fallback: AgentErrorCode = "internal",
  hints?: { statusCode?: number | null | undefined; nativeCode?: string | null | undefined },
): AgentErrorCode {
  const fromNative = classifyNativeErrorCode(hints?.nativeCode, message, hints?.statusCode);
  if (fromNative) return fromNative;

  if (hints?.statusCode && hints.statusCode >= 400 && hints.statusCode <= 599) {
    return classifyHttpStatus(hints.statusCode, message, hints?.nativeCode);
  }

  const text = stripAnsiEscapes(message);
  if (
    MODEL_UNAVAILABLE_PATTERN.test(text) &&
    !/\b(?:401|unauthori[sz]ed|unauthenticated|invalid[_ -]?api[_ -]?key|not logged in)\b/i.test(text)
  ) {
    return "model_unavailable";
  }
  if (
    BILLING_PATTERN.test(text) &&
    !/\b(?:429|per minute|per second|retry[_ -]?after|too many requests|401|unauthori[sz]ed|unauthenticated|invalid[_ -]?api[_ -]?key)\b/i.test(
      text,
    )
  ) {
    return "billing_required";
  }
  if (AUTH_PATTERN.test(text)) return "auth_required";
  if (BILLING_PATTERN.test(text)) {
    // Distinguish transient per-minute rate limits from hard credit/billing exhaustion.
    if (!/\b(?:429|per minute|per second|retry[_ -]?after|too many requests)\b/i.test(text)) {
      return "billing_required";
    }
  }
  if (CONTEXT_OVERFLOW_PATTERN.test(text)) return "context_overflow";
  if (RATE_LIMIT_PATTERN.test(text)) return "rate_limited";
  if (OVERLOADED_PATTERN.test(text)) return "overloaded";
  if (MODEL_UNAVAILABLE_PATTERN.test(text)) return "model_unavailable";
  if (SESSION_EXPIRED_PATTERN.test(text)) return "session_expired";
  if (CONTENT_FILTER_PATTERN.test(text)) return "content_filtered";
  if (fallback !== "transport_lost" && NETWORK_PATTERN.test(text)) return "network_error";
  if (INVALID_REQUEST_PATTERN.test(text)) return "invalid_request";
  return fallback;
}

/** Whether retrying the same request without changing credentials/model/context has a realistic chance of succeeding. */
export function isRetryableAgentErrorCode(code: AgentErrorCode): boolean {
  return (
    code === "rate_limited" ||
    code === "overloaded" ||
    code === "network_error" ||
    code === "transport_lost" ||
    code === "internal"
  );
}

/** Maps a canonical error code into a structured UI recovery action, honoring executor capabilities. */
export function recoveryActionForErrorCode(
  code: string,
  options?: { canCompact?: boolean | undefined },
): ErrorRecoveryAction | null {
  switch (code) {
    case "auth_required":
      return "reauth";
    case "session_expired":
      return "reset_session";
    case "context_overflow":
      return options?.canCompact ? "compact" : "reset_session";
    case "model_unavailable":
      return "switch_model";
    case "billing_required":
      return "billing";
    case "library_configuration":
      return "open_library";
    default:
      return null;
  }
}
