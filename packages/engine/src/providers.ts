// Direct Provider HTTP + SSE adapters for Anthropic Messages, OpenAI-compatible (incl. Magpie/Ollama/LM Studio), and Google Gemini.
import {
  AgentFailure,
  canonicalizeEffort,
  classifyAgentFailure,
  classifyHttpStatus,
  classifyNativeErrorCode,
  isRetryableAgentErrorCode,
  type ModelOption,
  unwrapErrorPayload,
} from "@ramulus/core";
import type {
  EngineImagePart,
  EngineMessage,
  EngineProviderConfig,
  EngineToolCall,
  StreamTurnRequest,
  StreamTurnResult,
} from "./types.ts";

const DEFAULT_IDLE_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_RETRIES = 2;
const MAX_AUTO_RETRY_AFTER_SEC = 5;

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

const CONTEXT_LENGTH_BODY_RE =
  /\b(context[_\s-]?length[_\s-]?exceeded|maximum context length|prompt is too long|too many tokens|input is too long|exceeds the maximum number of tokens|request too large)\b/i;

export function isContextLengthFailure(error: unknown): boolean {
  if (error instanceof AgentFailure && error.code === "context_overflow") return true;
  const msg = error instanceof Error ? error.message : String(error);
  return CONTEXT_LENGTH_BODY_RE.test(msg);
}

function parseRetryAfterSeconds(retryAfter?: string | null): number | null {
  if (!retryAfter) return null;
  const trimmed = retryAfter.trim();
  if (!trimmed) return null;
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) return numeric;
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, (dateMs - Date.now()) / 1000);
  }
  return null;
}

function classifyHttpFailure(
  status: number,
  body: string | Record<string, unknown>,
  providerLabel: string,
  retryAfter?: string | null,
  explicitNativeCode?: string | null,
): AgentFailure {
  const rawString = typeof body === "string" ? body.trim() : JSON.stringify(body);
  const unwrapped = unwrapErrorPayload(body);
  const cleanMessage = unwrapped.message || rawString.slice(0, 320);
  const effectiveStatus = unwrapped.statusCode ?? status;
  const nativeCode = explicitNativeCode ?? unwrapped.nativeCode;
  const parsedHeaderSec = parseRetryAfterSeconds(retryAfter);
  const retryAfterSec =
    parsedHeaderSec !== null && parsedHeaderSec > 0 ? Math.ceil(parsedHeaderSec) : unwrapped.retryAfterSec;
  const combined = `${cleanMessage}\n${rawString.slice(0, 400)}`;
  const code =
    classifyNativeErrorCode(nativeCode, combined, effectiveStatus) ??
    classifyHttpStatus(effectiveStatus, combined, nativeCode);
  const retryable = isRetryableAgentErrorCode(code);
  const detail =
    unwrapped.detail && unwrapped.detail !== cleanMessage
      ? unwrapped.detail
      : rawString && rawString !== cleanMessage && rawString.length > cleanMessage.length + 12
        ? rawString.slice(0, 1_200)
        : null;
  const effectiveNativeCode = nativeCode ?? `HTTP ${effectiveStatus}`;

  let message: string;
  if (code === "auth_required") {
    message = `${providerLabel} authentication failed (HTTP ${effectiveStatus}): ${cleanMessage || "check your API key or sign in again"}`;
  } else if (code === "billing_required") {
    message = `${providerLabel} billing or credit limit reached (HTTP ${effectiveStatus}): ${cleanMessage || "check your account balance or plan"}`;
  } else if (code === "model_unavailable") {
    message = `${providerLabel} could not find the selected model (HTTP ${effectiveStatus}): ${cleanMessage || "choose another model"}`;
  } else if (code === "context_overflow") {
    message = `${providerLabel} context limit exceeded (HTTP ${effectiveStatus}): ${cleanMessage || "compact or reset the conversation"}`;
  } else if (code === "rate_limited") {
    const retryHint = retryAfter?.trim() ? ` (retry-after: ${retryAfter.trim()})` : "";
    message = `${providerLabel} rate limited (HTTP ${effectiveStatus})${retryHint}: ${cleanMessage || "retry later or switch to a fallback model"}`;
  } else if (code === "overloaded") {
    message = `${providerLabel} is temporarily overloaded (HTTP ${effectiveStatus}): ${cleanMessage || "try again shortly"}`;
  } else if (code === "content_filtered") {
    message = `${providerLabel} refused the request (HTTP ${effectiveStatus}): ${cleanMessage || "blocked by safety policy"}`;
  } else if (effectiveStatus >= 500) {
    message = `${providerLabel} is temporarily unavailable (HTTP ${effectiveStatus}): ${cleanMessage || "server error"}`;
  } else {
    message = `${providerLabel} request failed (HTTP ${effectiveStatus}): ${cleanMessage || "request rejected"}`;
  }

  return new AgentFailure(code, message, retryable, {
    ...(detail ? { detail } : {}),
    nativeCode: effectiveNativeCode,
    ...(retryAfterSec !== null ? { retryAfterSec } : {}),
  });
}

/** Endpoints/models known to reject OpenAI `stream_options: { include_usage: true }` with HTTP 400. */
const STREAM_OPTIONS_UNSUPPORTED_MAX = 256;
const streamOptionsUnsupported = new Set<string>();
/** Endpoints/models known to reject OpenAI `reasoning_effort` with HTTP 400. */
const REASONING_EFFORT_UNSUPPORTED_MAX = 256;
const reasoningEffortUnsupported = new Set<string>();
const geminiSchemaCache = new WeakMap<Record<string, unknown>, Record<string, unknown>>();

function rememberUnsupported(cache: Set<string>, key: string, max: number): void {
  if (cache.size >= max) {
    const oldest = cache.values().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
  cache.add(key);
}

/**
 * Canonicalizes a Ramulus effort value for OpenAI-compatible `reasoning_effort`.
 * Returns `null` for `"auto"` / empty so the field is omitted; maps `"off"` to `"none"`.
 */
export function normalizeOpenAiReasoningEffort(effort: string | null | undefined): string | null {
  if (!effort) return null;
  const trimmed = effort.trim();
  if (!trimmed) return null;
  const canonical = canonicalizeEffort(trimmed);
  if (!canonical || canonical === "auto") return null;
  if (canonical === "off") return "none";
  if (canonical === "on") return "medium";
  if (canonical === "max" || canonical === "ultra") return "xhigh";
  return canonical.toLowerCase();
}

function cachedGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const hit = geminiSchemaCache.get(schema);
  if (hit) return hit;
  const sanitized = sanitizeGeminiSchema(schema) as Record<string, unknown>;
  geminiSchemaCache.set(schema, sanitized);
  return sanitized;
}

async function* iterateSseEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
): AsyncGenerator<{ event: string; data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let currentEvent = "message";
  let dataLines: string[] = [];

  const flush = () => {
    if (dataLines.length === 0) return null;
    const out = { event: currentEvent, data: dataLines.join("\n") };
    currentEvent = "message";
    dataLines = [];
    return out;
  };

  // Single per-stream idle watchdog & abort listener (avoids per-chunk setTimeout + addEventListener overhead).
  let streamDone = false;
  let lastActivityAt = Date.now();
  let stallError: Error | null = null;
  let abortError: Error | null = null;
  let watchdog: ReturnType<typeof setInterval> | null = null;
  const onAbort = () => {
    abortError = new Error("Stream aborted");
    void reader.cancel().catch(() => undefined);
  };
  if (signal.aborted) {
    onAbort();
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  if (idleTimeoutMs > 0) {
    const checkEvery = Math.max(50, Math.min(1_000, Math.floor(idleTimeoutMs / 4)));
    watchdog = setInterval(() => {
      if (Date.now() - lastActivityAt >= idleTimeoutMs) {
        stallError = new AgentFailure(
          "transport_lost",
          `Provider stream stalled (no SSE data received for ${Math.round(idleTimeoutMs / 1000)}s)`,
          true,
        );
        if (watchdog) {
          clearInterval(watchdog);
          watchdog = null;
        }
        void reader.cancel().catch(() => undefined);
      }
    }, checkEvery);
    watchdog.unref?.();
  }

  try {
    while (true) {
      if (stallError) throw stallError;
      if (abortError || signal.aborted) break;
      const { value, done } = await reader.read();
      if (stallError) throw stallError;
      if (abortError || signal.aborted) break;
      if (done) {
        streamDone = true;
        break;
      }
      lastActivityAt = Date.now();
      buffer += decoder.decode(value, { stream: true });
      let cursor = 0;
      let newlineIdx = buffer.indexOf("\n", cursor);
      while (newlineIdx !== -1) {
        const end = newlineIdx > cursor && buffer.charCodeAt(newlineIdx - 1) === 13 ? newlineIdx - 1 : newlineIdx;
        const line = buffer.slice(cursor, end);
        cursor = newlineIdx + 1;
        if (line === "") {
          const item = flush();
          if (item) yield item;
        } else if (line.startsWith("event:")) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
        newlineIdx = buffer.indexOf("\n", cursor);
      }
      if (cursor > 0) {
        buffer = cursor >= buffer.length ? "" : buffer.slice(cursor);
      }
    }
    const tail = flush();
    if (tail) yield tail;
  } finally {
    if (watchdog) clearInterval(watchdog);
    signal.removeEventListener("abort", onAbort);
    if (!streamDone) {
      void reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

export function inferModelEfforts(kind: EngineProviderConfig["kind"], modelId: string): string[] {
  const lower = modelId.toLowerCase();
  if (kind === "anthropic") {
    if (
      lower.includes("claude-3-7") ||
      lower.includes("claude-3.7") ||
      lower.includes("claude-4") ||
      lower.includes("claude-5") ||
      lower.includes("opus-4") ||
      lower.includes("sonnet-4") ||
      lower.includes("haiku-4") ||
      lower.includes("opus-5") ||
      lower.includes("sonnet-5") ||
      lower.includes("fable")
    ) {
      return ["low", "medium", "high", "xhigh", "max"];
    }
    return [];
  }
  if (kind === "gemini") {
    if (/gemini-(2\.5|3|4)/.test(lower) || lower.includes("thinking")) {
      return ["low", "medium", "high", "xhigh", "max"];
    }
    return [];
  }
  // OpenAI-compatible gateways (OpenAI, Magpie, OpenRouter, DeepSeek, etc.)
  if (lower.includes("gpt-6") || /(?:^|[-_/])luna(?:$|[-_/])/.test(lower)) {
    return ["low", "medium", "high", "xhigh"];
  }
  if (
    /\b(o1|o3|o4|gpt-5)\b/.test(lower) ||
    lower.includes("gpt-5") ||
    lower.includes("swe-2") ||
    lower.includes("claude-4") ||
    lower.includes("claude-5") ||
    lower.includes("opus-4") ||
    lower.includes("sonnet-4") ||
    lower.includes("gemini-2.5") ||
    lower.includes("gemini-3") ||
    lower.includes("gemini-4") ||
    lower.includes("deepseek-r1") ||
    lower.includes("reasoner") ||
    lower.includes("thinking")
  ) {
    return ["low", "medium", "high"];
  }
  return [];
}

export interface ProviderModelProbeResult {
  models: ModelOption[];
  authFailed: boolean;
  authError: string | null;
}

export async function probeProviderModels(
  provider: EngineProviderConfig,
  signal: AbortSignal,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<ProviderModelProbeResult> {
  const fallback = (provider.defaultModels ?? []).map(
    (id, idx): ModelOption => ({
      id: `${provider.id}/${id}`,
      label: `${id} · ${provider.label}`,
      provider: provider.provider,
      efforts: inferModelEfforts(provider.kind, id),
      defaultEffort: null,
      isDefault: idx === 0,
    }),
  );

  const buildAuthFailure = async (res: Response): Promise<ProviderModelProbeResult> => {
    const snippet = (await res.text().catch(() => "")).trim().slice(0, 240);
    return {
      models: [],
      authFailed: true,
      authError: `${provider.label} authentication failed (HTTP ${res.status}): ${snippet || "check your API key or sign in again"}`,
    };
  };

  try {
    if (provider.kind === "openai-compatible") {
      const base = trimSlash(provider.baseUrl);
      const url = base.endsWith("/v1") ? `${base}/models` : `${base}/v1/models`;
      const res = await fetchImpl(url, {
        headers: {
          ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
          ...(provider.headers ?? {}),
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
      });
      if (res.status === 401 || res.status === 403) {
        return buildAuthFailure(res);
      }
      if (!res.ok) {
        await res.body?.cancel();
        return { models: fallback, authFailed: false, authError: null };
      }
      const json = (await res.json()) as { data?: Array<{ id?: string }> };
      const ids = (json.data ?? [])
        .map((m) => (typeof m.id === "string" ? m.id.trim() : ""))
        .filter(Boolean)
        .slice(0, 80);
      if (ids.length === 0) return { models: fallback, authFailed: false, authError: null };
      return {
        models: ids.map((id, idx) => ({
          id: `${provider.id}/${id}`,
          label: `${id} · ${provider.label}`,
          provider: provider.provider,
          efforts: inferModelEfforts("openai-compatible", id),
          defaultEffort: null,
          isDefault: idx === 0,
        })),
        authFailed: false,
        authError: null,
      };
    }

    if (provider.kind === "anthropic") {
      const base = trimSlash(provider.baseUrl || "https://api.anthropic.com");
      const res = await fetchImpl(`${base}/v1/models`, {
        headers: {
          "x-api-key": provider.apiKey,
          "anthropic-version": "2023-06-01",
          ...(provider.headers ?? {}),
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
      });
      if (res.status === 401 || res.status === 403) {
        return buildAuthFailure(res);
      }
      if (!res.ok) {
        await res.body?.cancel();
        return { models: fallback, authFailed: false, authError: null };
      }
      const json = (await res.json()) as { data?: Array<{ id?: string; display_name?: string }> };
      const list = (json.data ?? [])
        .filter((m): m is { id: string; display_name?: string } => typeof m.id === "string" && m.id.length > 0)
        .slice(0, 60);
      if (list.length === 0) return { models: fallback, authFailed: false, authError: null };
      return {
        models: list.map((m, idx) => ({
          id: `${provider.id}/${m.id}`,
          label: `${m.display_name || m.id} · ${provider.label}`,
          provider: provider.provider,
          efforts: inferModelEfforts("anthropic", m.id),
          defaultEffort: null,
          isDefault: idx === 0,
        })),
        authFailed: false,
        authError: null,
      };
    }

    if (provider.kind === "gemini") {
      const base = trimSlash(provider.baseUrl || "https://generativelanguage.googleapis.com");
      const res = await fetchImpl(`${base}/v1beta/models?key=${encodeURIComponent(provider.apiKey)}`, {
        headers: { ...(provider.headers ?? {}) },
        signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
      });
      if (res.status === 401 || res.status === 403) {
        return buildAuthFailure(res);
      }
      if (!res.ok) {
        await res.body?.cancel();
        return { models: fallback, authFailed: false, authError: null };
      }
      const json = (await res.json()) as { models?: Array<{ name?: string; displayName?: string }> };
      const list = (json.models ?? [])
        .map((m) => ({
          id: typeof m.name === "string" ? m.name.replace(/^models\//, "") : "",
          label: typeof m.displayName === "string" ? m.displayName : "",
        }))
        .filter((m) => m.id.startsWith("gemini"))
        .slice(0, 50);
      if (list.length === 0) return { models: fallback, authFailed: false, authError: null };
      return {
        models: list.map((m, idx) => ({
          id: `${provider.id}/${m.id}`,
          label: `${m.label || m.id} · ${provider.label}`,
          provider: provider.provider,
          efforts: inferModelEfforts("gemini", m.id),
          defaultEffort: null,
          isDefault: idx === 0,
        })),
        authFailed: false,
        authError: null,
      };
    }
  } catch {
    return { models: fallback, authFailed: false, authError: null };
  }
  return { models: fallback, authFailed: false, authError: null };
}

export async function listProviderModels(
  provider: EngineProviderConfig,
  signal: AbortSignal,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<ModelOption[]> {
  const result = await probeProviderModels(provider, signal, fetchImpl);
  return result.models;
}

function validInlineImages(images?: EngineImagePart[]): Array<EngineImagePart & { base64: string }> {
  if (!images?.length) return [];
  return images.filter((img): img is EngineImagePart & { base64: string } => Boolean(img.base64));
}

// ── OpenAI Chat Completions / Compatible Streaming ──

export function toOpenAiMessages(
  systemPrompt: string,
  messages: EngineMessage[],
  opts?: { preserveReasoningContent?: boolean },
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (systemPrompt.trim()) out.push({ role: "system", content: systemPrompt });

  let pendingToolImages: Array<{ toolName: string; images: Array<EngineImagePart & { base64: string }> }> = [];
  const flushToolImages = () => {
    if (pendingToolImages.length === 0) return;
    const content: Record<string, unknown>[] = [
      {
        type: "text",
        text: `[Visual image output returned by tool(s): ${pendingToolImages.map((item) => item.toolName).join(", ")}]`,
      },
    ];
    for (const item of pendingToolImages) {
      for (const img of item.images) {
        content.push({
          type: "image_url",
          image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
        });
      }
    }
    out.push({ role: "user", content });
    pendingToolImages = [];
  };

  for (const msg of messages) {
    if (msg.role !== "tool") {
      flushToolImages();
    }
    if (msg.role === "system") {
      out.push({ role: "system", content: msg.content });
    } else if (msg.role === "user") {
      const imgs = validInlineImages(msg.images);
      if (imgs.length > 0) {
        out.push({
          role: "user",
          content: [
            { type: "text", text: msg.text },
            ...imgs.map((img) => ({
              type: "image_url",
              image_url: { url: `data:${img.mimeType};base64,${img.base64}` },
            })),
          ],
        });
      } else {
        out.push({ role: "user", content: msg.text });
      }
    } else if (msg.role === "assistant") {
      out.push({
        role: "assistant",
        content: msg.text || null,
        ...(opts?.preserveReasoningContent && msg.reasoning && msg.toolCalls?.length
          ? { reasoning_content: msg.reasoning }
          : {}),
        ...(msg.toolCalls?.length
          ? {
              tool_calls: msg.toolCalls.map((tc) => ({
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: tc.argumentsJson },
              })),
            }
          : {}),
      });
    } else if (msg.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: msg.toolCallId,
        content: msg.content,
      });
      const imgs = validInlineImages(msg.images);
      if (imgs.length > 0) {
        pendingToolImages.push({ toolName: msg.name, images: imgs });
      }
    }
  }
  flushToolImages();
  return out;
}

async function streamOpenAiCompatible(req: StreamTurnRequest): Promise<StreamTurnResult> {
  const base = trimSlash(req.provider.baseUrl);
  const url = base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  const preserveReasoningContent =
    !/^https?:\/\/api\.openai\.com(\/|$)/i.test(base) || /deepseek|reasoner/i.test(req.model);

  const normalizedEffort = normalizeOpenAiReasoningEffort(req.effort);
  const buildPayload = (includeStreamOptions: boolean, includeReasoningEffort: boolean): Record<string, unknown> => ({
    model: req.model,
    messages: toOpenAiMessages(req.systemPrompt, req.messages, { preserveReasoningContent }),
    stream: true,
    ...(includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
    ...(req.tools.length > 0
      ? {
          tools: req.tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description, parameters: t.inputSchema },
          })),
        }
      : {}),
    ...(includeReasoningEffort && normalizedEffort ? { reasoning_effort: normalizedEffort } : {}),
  });

  const fetchImpl = req.fetch ?? globalThis.fetch;
  const sendRequest = (includeStreamOptions: boolean, includeReasoningEffort: boolean) =>
    fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(req.provider.apiKey ? { Authorization: `Bearer ${req.provider.apiKey}` } : {}),
        ...(req.provider.headers ?? {}),
      },
      body: JSON.stringify(buildPayload(includeStreamOptions, includeReasoningEffort)),
      signal: req.signal,
    });

  const endpointModelKey = `${url}\0${req.model}`;
  let includeStreamOptions = !streamOptionsUnsupported.has(endpointModelKey);
  let includeReasoningEffort = Boolean(normalizedEffort) && !reasoningEffortUnsupported.has(endpointModelKey);
  let response = await sendRequest(includeStreamOptions, includeReasoningEffort);
  for (
    let attempt = 0;
    attempt < 2 && response.status === 400 && (includeStreamOptions || includeReasoningEffort);
    attempt++
  ) {
    const errText = await response.text().catch(() => "");
    const rejectedStreamOptions = includeStreamOptions && /stream_options/i.test(errText);
    const rejectedReasoningEffort =
      includeReasoningEffort &&
      (/\breasoning[_\s-]?effort\b/i.test(errText) ||
        /(?:unsupported|unknown|unrecognized|invalid|unexpected|not supported)[^.\n]{0,40}\breasoning\b|\breasoning\b[^.\n]{0,40}(?:not supported|unsupported|invalid|unknown)/i.test(
          errText,
        ));
    if (!rejectedStreamOptions && !rejectedReasoningEffort) {
      throw classifyHttpFailure(response.status, errText, req.provider.label, response.headers.get("retry-after"));
    }
    if (rejectedStreamOptions) {
      rememberUnsupported(streamOptionsUnsupported, endpointModelKey, STREAM_OPTIONS_UNSUPPORTED_MAX);
      includeStreamOptions = false;
    }
    if (rejectedReasoningEffort) {
      rememberUnsupported(reasoningEffortUnsupported, endpointModelKey, REASONING_EFFORT_UNSUPPORTED_MAX);
      includeReasoningEffort = false;
    }
    response = await sendRequest(includeStreamOptions, includeReasoningEffort);
  }

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => "");
    throw classifyHttpFailure(response.status, errText, req.provider.label, response.headers.get("retry-after"));
  }

  let text = "";
  let reasoning = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let stopReason: StreamTurnResult["stopReason"] = "end_turn";
  const toolMap = new Map<number, { id: string; name: string; argumentsJson: string }>();

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    const data = (await response.json()) as Record<string, unknown>;
    const choice = (Array.isArray(data.choices) ? data.choices[0] : {}) as Record<string, unknown>;
    const message = (choice.message ?? {}) as Record<string, unknown>;
    if (typeof message.content === "string" && message.content) {
      text = message.content;
      req.onTextDelta(text);
    }
    const calls: EngineToolCall[] = Array.isArray(message.tool_calls)
      ? (message.tool_calls as Array<Record<string, unknown>>).map((tc, i) => {
          const fn = (tc.function ?? {}) as Record<string, unknown>;
          return {
            id: typeof tc.id === "string" ? tc.id : `call_${i}`,
            name: typeof fn.name === "string" ? fn.name : "",
            argumentsJson: typeof fn.arguments === "string" ? fn.arguments : "{}",
          };
        })
      : [];
    const usage = (data.usage ?? {}) as Record<string, unknown>;
    const inTok = Number(usage.prompt_tokens ?? 0) || 0;
    const outTok = Number(usage.completion_tokens ?? 0) || 0;
    return {
      text,
      reasoning,
      toolCalls: calls,
      usage: {
        inputTokens: inTok,
        outputTokens: outTok,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: estimateTurnCostUsd(req.model, { inputTokens: inTok, outputTokens: outTok }),
      },
      stopReason: calls.length > 0 ? "tool_use" : choice.finish_reason === "length" ? "max_tokens" : "end_turn",
    };
  }

  for await (const ev of iterateSseEvents(response.body, req.signal, req.idleTimeoutMs)) {
    if (ev.data === "[DONE]") break;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.error && typeof parsed.error === "object") {
      const errObj = parsed.error as Record<string, unknown>;
      const statusCode =
        typeof errObj.status === "number"
          ? errObj.status
          : typeof errObj.status_code === "number"
            ? errObj.status_code
            : typeof errObj.code === "number" && errObj.code >= 400 && errObj.code <= 599
              ? errObj.code
              : 500;
      const errType =
        typeof errObj.code === "string" ? errObj.code : typeof errObj.type === "string" ? errObj.type : null;
      throw classifyHttpFailure(statusCode, { error: errObj }, req.provider.label, null, errType);
    }
    const usage = parsed.usage as Record<string, unknown> | undefined;
    if (usage) {
      if (typeof usage.prompt_tokens === "number") inputTokens = Math.trunc(usage.prompt_tokens);
      if (typeof usage.completion_tokens === "number") outputTokens = Math.trunc(usage.completion_tokens);
      const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
      if (typeof details?.cached_tokens === "number") cacheReadTokens = Math.trunc(details.cached_tokens);
    }
    const choices = Array.isArray(parsed.choices) ? (parsed.choices as Array<Record<string, unknown>>) : [];
    const first = choices[0];
    if (!first) continue;
    if (first.finish_reason === "tool_calls") stopReason = "tool_use";
    else if (first.finish_reason === "length") stopReason = "max_tokens";

    const delta = (first.delta ?? {}) as Record<string, unknown>;
    if (typeof delta.content === "string" && delta.content) {
      text += delta.content;
      req.onTextDelta(delta.content);
    }
    const rDelta =
      typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : typeof delta.reasoning === "string"
          ? delta.reasoning
          : "";
    if (rDelta) {
      reasoning += rDelta;
      req.onReasoningDelta(rDelta);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const rawTc of delta.tool_calls as Array<Record<string, unknown>>) {
        const idx = typeof rawTc.index === "number" ? rawTc.index : toolMap.size;
        const entry = toolMap.get(idx) ?? { id: `call_${idx}`, name: "", argumentsJson: "" };
        if (typeof rawTc.id === "string" && rawTc.id) entry.id = rawTc.id;
        const fn = (rawTc.function ?? {}) as Record<string, unknown>;
        if (typeof fn.name === "string" && fn.name) entry.name += fn.name;
        if (typeof fn.arguments === "string") entry.argumentsJson += fn.arguments;
        toolMap.set(idx, entry);
      }
    }
  }

  const toolCalls = Array.from(toolMap.entries())
    .sort(([a], [b]) => a - b)
    .map(([, v]) => v)
    .filter((v) => Boolean(v.name));

  return {
    text,
    reasoning,
    toolCalls,
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      costUsd: estimateTurnCostUsd(req.model, { inputTokens, outputTokens, cacheReadTokens }),
    },
    stopReason: toolCalls.length > 0 ? "tool_use" : stopReason,
  };
}

// ── Anthropic Messages API Streaming ──

function anthropicThinkingBudget(effort: string | null): { budgetTokens: number; maxTokens: number } | null {
  const canonical = effort ? canonicalizeEffort(effort) : "";
  switch (canonical) {
    case "minimal":
    case "low":
      return { budgetTokens: 2048, maxTokens: 16_384 };
    case "medium":
    case "on":
      return { budgetTokens: 8192, maxTokens: 16_384 };
    case "high":
      return { budgetTokens: 16_384, maxTokens: 24_576 };
    case "xhigh":
    case "max":
    case "ultra":
      return { budgetTokens: 24_576, maxTokens: 32_768 };
    default:
      return null;
  }
}

export function toAnthropicMessages(
  messages: EngineMessage[],
  opts?: { enablePromptCache?: boolean },
): Record<string, unknown>[] {
  const out: Array<{ role: "user" | "assistant"; content: Record<string, unknown>[] }> = [];

  const pushUserBlocks = (blocks: Record<string, unknown>[]) => {
    if (blocks.length === 0) return;
    const prev = out.at(-1);
    if (prev && prev.role === "user") {
      prev.content.push(...blocks);
    } else {
      out.push({ role: "user", content: [...blocks] });
    }
  };

  for (const msg of messages) {
    if (msg.role === "system") continue;
    if (msg.role === "user") {
      const blocks: Record<string, unknown>[] = [];
      for (const doc of msg.documents ?? []) {
        if (!doc.base64) continue;
        blocks.push({
          type: "document",
          source: { type: "base64", media_type: doc.mimeType, data: doc.base64 },
          ...(doc.name ? { title: doc.name } : {}),
        });
      }
      for (const img of validInlineImages(msg.images)) {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: img.mimeType, data: img.base64 },
        });
      }
      blocks.push({ type: "text", text: msg.text });
      pushUserBlocks(blocks);
    } else if (msg.role === "assistant") {
      const blocks: Record<string, unknown>[] = [];
      if (msg.reasoning && msg.reasoningSignature) {
        blocks.push({
          type: "thinking",
          thinking: msg.reasoning,
          signature: msg.reasoningSignature,
        });
      }
      if (msg.text) blocks.push({ type: "text", text: msg.text });
      for (const tc of msg.toolCalls ?? []) {
        let input: unknown = {};
        try {
          input = JSON.parse(tc.argumentsJson || "{}");
        } catch {
          input = {};
        }
        blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input });
      }
      if (blocks.length > 0) {
        const prev = out.at(-1);
        if (prev && prev.role === "assistant") {
          prev.content.push(...blocks);
        } else {
          out.push({ role: "assistant", content: blocks });
        }
      }
    } else if (msg.role === "tool") {
      const imgs = validInlineImages(msg.images);
      const toolContent: unknown =
        imgs.length > 0
          ? [
              { type: "text", text: msg.content },
              ...imgs.map((img) => ({
                type: "image",
                source: { type: "base64", media_type: img.mimeType, data: img.base64 },
              })),
            ]
          : msg.content;
      const toolBlock: Record<string, unknown> = {
        type: "tool_result",
        tool_use_id: msg.toolCallId,
        content: toolContent,
        ...(msg.isError ? { is_error: true } : {}),
      };
      pushUserBlocks([toolBlock]);
    }
  }

  // Mark prompt-cache breakpoint on the trailing text/tool_result block of the most recent user message
  // (never mutating `document` or `image` blocks).
  if (opts?.enablePromptCache && out.length > 0) {
    for (let i = out.length - 1; i >= 0; i--) {
      const entry = out[i];
      if (!entry || entry.role !== "user") continue;
      for (let j = entry.content.length - 1; j >= 0; j--) {
        const block = entry.content[j];
        if (block && (block.type === "text" || block.type === "tool_result")) {
          block.cache_control = { type: "ephemeral" };
          break;
        }
      }
      break;
    }
  }

  return out;
}

async function streamAnthropic(req: StreamTurnRequest): Promise<StreamTurnResult> {
  const base = trimSlash(req.provider.baseUrl || "https://api.anthropic.com");
  const url = base.endsWith("/v1") ? `${base}/messages` : `${base}/v1/messages`;
  const thinking = anthropicThinkingBudget(req.effort);
  const maxTokens = thinking ? thinking.maxTokens : 16_384;

  const toolsPayload =
    req.tools.length > 0
      ? req.tools.map((t, idx) => ({
          name: t.name,
          description: t.description,
          input_schema: t.inputSchema,
          ...(idx === req.tools.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
        }))
      : undefined;

  const payload: Record<string, unknown> = {
    model: req.model,
    max_tokens: maxTokens,
    stream: true,
    ...(req.systemPrompt.trim()
      ? {
          system: [
            {
              type: "text",
              text: req.systemPrompt,
              cache_control: { type: "ephemeral" },
            },
          ],
        }
      : {}),
    messages: toAnthropicMessages(req.messages, { enablePromptCache: true }),
    ...(toolsPayload ? { tools: toolsPayload } : {}),
    ...(thinking ? { thinking: { type: "enabled", budget_tokens: thinking.budgetTokens } } : {}),
  };

  const fetchImpl = req.fetch ?? globalThis.fetch;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": req.provider.apiKey,
      "anthropic-version": "2023-06-01",
      ...(req.provider.headers ?? {}),
    },
    body: JSON.stringify(payload),
    signal: req.signal,
  });

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => "");
    throw classifyHttpFailure(response.status, errText, req.provider.label, response.headers.get("retry-after"));
  }

  let text = "";
  let reasoning = "";
  let reasoningSignature = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let stopReason: StreamTurnResult["stopReason"] = "end_turn";
  const blocks = new Map<number, { type: string; id: string; name: string; inputJson: string }>();
  const toolCalls: EngineToolCall[] = [];

  for await (const ev of iterateSseEvents(response.body, req.signal, req.idleTimeoutMs)) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    switch (parsed.type) {
      case "error": {
        const errObj = (parsed.error ?? {}) as Record<string, unknown>;
        const errType = String(errObj.type ?? "");
        const mappedStatus =
          errType === "authentication_error"
            ? 401
            : errType === "permission_error"
              ? 403
              : errType === "billing_error"
                ? 402
                : errType === "not_found_error"
                  ? 404
                  : errType === "request_too_large"
                    ? 413
                    : errType === "invalid_request_error"
                      ? 400
                      : errType === "rate_limit_error"
                        ? 429
                        : errType === "overloaded_error"
                          ? 529
                          : 500;
        throw classifyHttpFailure(mappedStatus, { error: errObj }, req.provider.label, null, errType || null);
      }
      case "message_start": {
        const usage = ((parsed.message as Record<string, unknown>)?.usage ?? {}) as Record<string, unknown>;
        inputTokens += Number(usage.input_tokens ?? 0) || 0;
        cacheReadTokens += Number(usage.cache_read_input_tokens ?? 0) || 0;
        cacheWriteTokens += Number(usage.cache_creation_input_tokens ?? 0) || 0;
        break;
      }
      case "content_block_start": {
        const idx = Number(parsed.index ?? 0);
        const cb = (parsed.content_block ?? {}) as Record<string, unknown>;
        blocks.set(idx, {
          type: String(cb.type ?? ""),
          id: String(cb.id ?? ""),
          name: String(cb.name ?? ""),
          inputJson: "",
        });
        if (cb.type === "thinking" && typeof cb.signature === "string" && cb.signature) {
          reasoningSignature += cb.signature;
        }
        break;
      }
      case "content_block_delta": {
        const idx = Number(parsed.index ?? 0);
        const delta = (parsed.delta ?? {}) as Record<string, unknown>;
        const block = blocks.get(idx);
        if (delta.type === "text_delta" && typeof delta.text === "string") {
          text += delta.text;
          req.onTextDelta(delta.text);
        } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          reasoning += delta.thinking;
          req.onReasoningDelta(delta.thinking);
        } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
          reasoningSignature += delta.signature;
        } else if (delta.type === "input_json_delta" && block && typeof delta.partial_json === "string") {
          block.inputJson += delta.partial_json;
        }
        break;
      }
      case "content_block_stop": {
        const idx = Number(parsed.index ?? 0);
        const block = blocks.get(idx);
        if (block?.type === "tool_use" && block.name) {
          toolCalls.push({ id: block.id || `tool_${idx}`, name: block.name, argumentsJson: block.inputJson || "{}" });
        }
        blocks.delete(idx);
        break;
      }
      case "message_delta": {
        const delta = (parsed.delta ?? {}) as Record<string, unknown>;
        if (delta.stop_reason === "tool_use") stopReason = "tool_use";
        else if (delta.stop_reason === "max_tokens") stopReason = "max_tokens";
        const usage = (parsed.usage ?? {}) as Record<string, unknown>;
        if (typeof usage.output_tokens === "number") outputTokens = Math.trunc(usage.output_tokens);
        break;
      }
      default:
        break;
    }
  }

  const totalInputTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  return {
    text,
    reasoning,
    ...(reasoningSignature ? { reasoningSignature } : {}),
    toolCalls,
    usage: {
      inputTokens: totalInputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      costUsd: estimateTurnCostUsd(req.model, {
        inputTokens: totalInputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
      }),
    },
    stopReason: toolCalls.length > 0 ? "tool_use" : stopReason,
  };
}

// ── Google Gemini Streaming ──

const GEMINI_UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "$id",
  "$ref",
  "$defs",
  "definitions",
  "$comment",
  "additionalProperties",
  "default",
  "examples",
  "title",
  "propertyNames",
  "patternProperties",
  "dependentSchemas",
  "dependentRequired",
  "if",
  "then",
  "else",
  "not",
  "allOf",
]);

/**
 * Recursively sanitize JSON Schema objects for Google Gemini `functionDeclarations`
 * (strips `$schema`, `additionalProperties`, `default`, normalizes nullable union types, etc.).
 */
export function sanitizeGeminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  const src = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  // Handle simple anyOf/oneOf nullable wrappers like `{ anyOf: [{ type: "string" }, { type: "null" }] }`
  const union = Array.isArray(src.anyOf) ? src.anyOf : Array.isArray(src.oneOf) ? src.oneOf : null;
  if (union && !src.type) {
    const nonNull = union.filter(
      (item) => item && typeof item === "object" && (item as Record<string, unknown>).type !== "null",
    );
    const hasNull = nonNull.length < union.length;
    const picked = nonNull[0];
    if (picked && typeof picked === "object") {
      const cleaned = sanitizeGeminiSchema(picked);
      if (hasNull) cleaned.nullable = true;
      if (typeof src.description === "string" && !cleaned.description) cleaned.description = src.description;
      return cleaned;
    }
  }

  for (const [key, val] of Object.entries(src)) {
    if (GEMINI_UNSUPPORTED_SCHEMA_KEYS.has(key) || key === "anyOf" || key === "oneOf") continue;
    if (key === "const") {
      if (val !== undefined && val !== null) out.enum = [val];
      continue;
    }
    if (key === "type" && Array.isArray(val)) {
      const types = val.filter((t): t is string => typeof t === "string");
      const nonNull = types.filter((t) => t !== "null");
      if (nonNull[0]) out.type = nonNull[0];
      if (types.includes("null")) out.nullable = true;
      continue;
    }
    if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
      const props: Record<string, unknown> = {};
      for (const [pName, pSchema] of Object.entries(val as Record<string, unknown>)) {
        props[pName] = sanitizeGeminiSchema(pSchema);
      }
      out.properties = props;
      continue;
    }
    if (key === "items") {
      out.items = sanitizeGeminiSchema(val);
      continue;
    }
    if (key === "required" && Array.isArray(val)) {
      out.required = val.filter((r): r is string => typeof r === "string");
      continue;
    }
    out[key] = val;
  }

  if (!out.type && out.properties) out.type = "object";
  return out;
}

function geminiThinkingBudget(effort: string | null): number | null {
  const canonical = effort ? canonicalizeEffort(effort) : "";
  switch (canonical) {
    case "minimal":
    case "low":
      return 2048;
    case "medium":
    case "on":
      return 8192;
    case "high":
      return 16_384;
    case "xhigh":
    case "max":
    case "ultra":
      return 24_576;
    default:
      return null;
  }
}

export function toGeminiContents(messages: EngineMessage[]): Record<string, unknown>[] {
  const contents: Array<{ role: "user" | "model"; parts: Record<string, unknown>[] }> = [];

  const pushEntry = (role: "user" | "model", parts: Record<string, unknown>[]) => {
    if (parts.length === 0) return;
    const prev = contents.at(-1);
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts: [...parts] });
    }
  };

  for (const msg of messages) {
    if (msg.role === "user") {
      const parts: Record<string, unknown>[] = [{ text: msg.text }];
      for (const doc of msg.documents ?? []) {
        if (!doc.base64) continue;
        parts.push({ inlineData: { mimeType: doc.mimeType, data: doc.base64 } });
      }
      for (const img of validInlineImages(msg.images)) {
        parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } });
      }
      pushEntry("user", parts);
    } else if (msg.role === "assistant") {
      const parts: Record<string, unknown>[] = [];
      if (msg.text) parts.push({ text: msg.text });
      for (const tc of msg.toolCalls ?? []) {
        let args: unknown = {};
        try {
          args = JSON.parse(tc.argumentsJson || "{}");
        } catch {
          args = {};
        }
        parts.push({
          functionCall: { name: tc.name, args },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        });
      }
      pushEntry("model", parts);
    } else if (msg.role === "tool") {
      const parts: Record<string, unknown>[] = [
        {
          functionResponse: {
            name: msg.name,
            response: msg.isError ? { error: msg.content } : { output: msg.content },
          },
        },
      ];
      for (const img of validInlineImages(msg.images)) {
        parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } });
      }
      pushEntry("user", parts);
    }
  }
  return contents;
}

async function streamGemini(req: StreamTurnRequest): Promise<StreamTurnResult> {
  const base = trimSlash(req.provider.baseUrl || "https://generativelanguage.googleapis.com");
  const url = `${base}/v1beta/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(req.provider.apiKey)}`;
  const thinkingBudget = geminiThinkingBudget(req.effort);

  const payload: Record<string, unknown> = {
    ...(req.systemPrompt.trim() ? { systemInstruction: { parts: [{ text: req.systemPrompt }] } } : {}),
    contents: toGeminiContents(req.messages),
    ...(thinkingBudget !== null ? { generationConfig: { thinkingConfig: { thinkingBudget } } } : {}),
    ...(req.tools.length > 0
      ? {
          tools: [
            {
              functionDeclarations: req.tools.map((t) => ({
                name: t.name,
                description: t.description,
                parameters: cachedGeminiSchema(t.inputSchema),
              })),
            },
          ],
        }
      : {}),
  };

  const fetchImpl = req.fetch ?? globalThis.fetch;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(req.provider.headers ?? {}) },
    body: JSON.stringify(payload),
    signal: req.signal,
  });

  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => "");
    throw classifyHttpFailure(response.status, errText, req.provider.label, response.headers.get("retry-after"));
  }

  let text = "";
  let reasoning = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let stopReason: StreamTurnResult["stopReason"] = "end_turn";
  const toolCalls: EngineToolCall[] = [];
  let callCounter = 0;

  for await (const ev of iterateSseEvents(response.body, req.signal, req.idleTimeoutMs)) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (parsed.error && typeof parsed.error === "object") {
      const errObj = parsed.error as Record<string, unknown>;
      const errCode = typeof errObj.code === "number" && errObj.code >= 400 && errObj.code <= 599 ? errObj.code : 500;
      const errStatus = typeof errObj.status === "string" ? errObj.status : null;
      throw classifyHttpFailure(errCode, { error: errObj }, req.provider.label, null, errStatus);
    }
    const promptFeedback = parsed.promptFeedback as Record<string, unknown> | undefined;
    if (typeof promptFeedback?.blockReason === "string" && promptFeedback.blockReason && !text.trim()) {
      const blockReason = promptFeedback.blockReason;
      throw new AgentFailure("content_filtered", `${req.provider.label} blocked the prompt (${blockReason})`, false, {
        nativeCode: blockReason,
      });
    }
    const meta = parsed.usageMetadata as Record<string, unknown> | undefined;
    if (meta) {
      if (typeof meta.promptTokenCount === "number") inputTokens = Math.trunc(meta.promptTokenCount);
      if (typeof meta.candidatesTokenCount === "number") outputTokens = Math.trunc(meta.candidatesTokenCount);
      if (typeof meta.cachedContentTokenCount === "number") cacheReadTokens = Math.trunc(meta.cachedContentTokenCount);
    }
    const candidates = Array.isArray(parsed.candidates) ? (parsed.candidates as Array<Record<string, unknown>>) : [];
    const firstCand = candidates[0];
    if (firstCand?.finishReason === "MAX_TOKENS") {
      stopReason = "max_tokens";
    } else if (
      typeof firstCand?.finishReason === "string" &&
      (firstCand.finishReason === "SAFETY" ||
        firstCand.finishReason === "RECITATION" ||
        firstCand.finishReason === "PROHIBITED_CONTENT")
    ) {
      if (!text.trim()) {
        throw new AgentFailure(
          "content_filtered",
          `${req.provider.label} stopped the response due to safety filter (${firstCand.finishReason})`,
          false,
          { nativeCode: firstCand.finishReason },
        );
      }
    }
    const firstContent = firstCand?.content as Record<string, unknown> | undefined;
    const parts = Array.isArray(firstContent?.parts) ? (firstContent.parts as Array<Record<string, unknown>>) : [];
    for (const part of parts) {
      if (typeof part.text === "string" && part.text) {
        if (part.thought === true) {
          reasoning += part.text;
          req.onReasoningDelta(part.text);
        } else {
          text += part.text;
          req.onTextDelta(part.text);
        }
      } else if (part.functionCall && typeof part.functionCall === "object") {
        const fc = part.functionCall as Record<string, unknown>;
        if (typeof fc.name === "string") {
          const thoughtSig =
            typeof part.thoughtSignature === "string"
              ? part.thoughtSignature
              : typeof part.thought_signature === "string"
                ? part.thought_signature
                : undefined;
          toolCalls.push({
            id: `gemini_call_${++callCounter}`,
            name: fc.name,
            argumentsJson: JSON.stringify(fc.args ?? {}),
            ...(thoughtSig ? { thoughtSignature: thoughtSig } : {}),
          });
        }
      }
    }
  }

  return {
    text,
    reasoning,
    toolCalls,
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      costUsd: estimateTurnCostUsd(req.model, { inputTokens, outputTokens, cacheReadTokens }),
    },
    stopReason: toolCalls.length > 0 ? "tool_use" : stopReason,
  };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Aborted during retry backoff"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function computeRetryDelayMs(error: unknown, attempt: number): number | null {
  if (error instanceof AgentFailure) {
    if (!error.retryable) return null;
    if (error.code === "rate_limited") {
      // Honor Retry-After if short (<= 5s); otherwise surface rate_limited immediately instead of stalling.
      const retryAfterSec =
        error.retryAfterSec ?? parseRetryAfterSeconds(error.message.match(/retry-after:\s*([^)]+)\)/i)?.[1]);
      if (retryAfterSec !== null) {
        return retryAfterSec <= MAX_AUTO_RETRY_AFTER_SEC ? Math.max(200, Math.round(retryAfterSec * 1000)) : null;
      }
      return 500 * attempt;
    }
    if (
      error.code === "overloaded" ||
      error.code === "network_error" ||
      error.code === "internal" ||
      error.code === "transport_lost"
    ) {
      return 300 * 3 ** (attempt - 1);
    }
    return null;
  }
  // Transient fetch / socket errors before stream starts
  if (
    error instanceof TypeError ||
    (error instanceof Error && /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(error.message))
  ) {
    return 300 * 3 ** (attempt - 1);
  }
  return null;
}

export async function streamProviderTurn(req: StreamTurnRequest): Promise<StreamTurnResult> {
  const maxRetries = Math.max(0, Math.min(4, req.maxRetries ?? DEFAULT_MAX_RETRIES));
  let attempt = 0;
  while (true) {
    let emittedAnyDelta = false;
    const trackedReq: StreamTurnRequest = {
      ...req,
      onTextDelta: (delta) => {
        emittedAnyDelta = true;
        req.onTextDelta(delta);
      },
      onReasoningDelta: (delta) => {
        emittedAnyDelta = true;
        req.onReasoningDelta(delta);
      },
    };
    try {
      switch (req.provider.kind) {
        case "anthropic":
          return await streamAnthropic(trackedReq);
        case "gemini":
          return await streamGemini(trackedReq);
        case "openai-compatible":
          return await streamOpenAiCompatible(trackedReq);
        default:
          throw new AgentFailure(
            "unsupported",
            `Unsupported provider kind: ${String((req.provider as { kind?: unknown }).kind)}`,
          );
      }
    } catch (error) {
      attempt += 1;
      if (req.signal.aborted) throw error;
      if (emittedAnyDelta || attempt > maxRetries) {
        if (
          !(error instanceof AgentFailure) &&
          (error instanceof TypeError ||
            (error instanceof Error &&
              /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|socket hang up/i.test(error.message)))
        ) {
          const errMsg = error instanceof Error ? error.message : String(error);
          throw new AgentFailure("network_error", `${req.provider.label} connection failed: ${errMsg}`, true);
        }
        throw error;
      }
      const delayMs = computeRetryDelayMs(error, attempt);
      if (delayMs === null) throw error;
      const errMsg = error instanceof Error ? error.message : String(error);
      const errCode = error instanceof AgentFailure ? error.code : classifyAgentFailure(errMsg, "network_error");
      req.onRetry?.({
        attempt,
        maxAttempts: maxRetries,
        delayMs,
        message: errMsg,
        code: errCode,
      });
      await sleepAbortable(delayMs, req.signal);
    }
  }
}

export function estimateContextWindow(model: string): number {
  const lower = model.toLowerCase();
  if (lower.includes("gemini")) return 1_000_000;
  if (lower.includes("gpt-4.1")) return 1_000_000;
  if (lower.includes("claude") || lower.includes("opus") || lower.includes("sonnet") || lower.includes("haiku")) {
    return 200_000;
  }
  if (
    lower.includes("gpt-5") ||
    lower.includes("gpt-6") ||
    lower.includes("luna") ||
    lower.includes("swe-2") ||
    lower.includes("o3") ||
    lower.includes("o4")
  ) {
    return 200_000;
  }
  if (lower.includes("deepseek")) return 128_000;
  if (lower.includes("qwen") || lower.includes("llama")) return 128_000;
  return 128_000;
}

/** Approximate USD cost per turn for common model families (input/output/cache per 1M tokens). */
export function estimateTurnCostUsd(
  model: string,
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  },
): number | null {
  const lower = model.toLowerCase();
  let rates: { input: number; output: number; cacheRead: number; cacheWrite: number } | null = null;
  if (lower.includes("opus")) {
    rates = { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 };
  } else if (lower.includes("sonnet")) {
    rates = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  } else if (lower.includes("haiku")) {
    rates = { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 };
  } else if (lower.includes("gpt-4.1-mini") || lower.includes("gpt-4o-mini") || lower.includes("o4-mini")) {
    rates = { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 };
  } else if (lower.includes("gpt-4.1") || lower.includes("gpt-4o")) {
    rates = { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 2 };
  } else if (lower.includes("gpt-5") || lower.includes("gpt-6") || lower.includes("luna") || lower.includes("o3")) {
    rates = { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 2.5 };
  } else if (lower.includes("gemini") && lower.includes("flash")) {
    rates = { input: 0.15, output: 0.6, cacheRead: 0.0375, cacheWrite: 0.15 };
  } else if (lower.includes("gemini")) {
    rates = { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 1.25 };
  } else if (lower.includes("deepseek")) {
    rates = { input: 0.55, output: 2.19, cacheRead: 0.14, cacheWrite: 0.55 };
  }
  if (!rates) return null;
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0);
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0);
  const uncachedInput = Math.max(0, usage.inputTokens - cacheRead - cacheWrite);
  const total =
    (uncachedInput * rates.input +
      cacheRead * rates.cacheRead +
      cacheWrite * rates.cacheWrite +
      Math.max(0, usage.outputTokens) * rates.output) /
    1_000_000;
  return Number.isFinite(total) ? Math.round(total * 1_000_000) / 1_000_000 : null;
}

export type GeneratedImageSize = "1024x1024" | "1536x1024" | "1024x1536";

export interface GenerateProviderImageRequest {
  providers: EngineProviderConfig[];
  preferredProvider?: EngineProviderConfig | null | undefined;
  prompt: string;
  size: GeneratedImageSize;
  env?: NodeJS.ProcessEnv | undefined;
  signal: AbortSignal;
  fetch?: typeof globalThis.fetch | undefined;
}

export interface GenerateProviderImageResult {
  bytes: Buffer;
  mimeType: string;
  providerLabel: string;
  revisedPrompt?: string | undefined;
}

function selectImageProvider(
  providers: EngineProviderConfig[],
  preferred?: EngineProviderConfig | null,
): EngineProviderConfig | null {
  if (preferred && (preferred.kind === "openai-compatible" || preferred.kind === "gemini")) {
    return preferred;
  }
  return providers.find((p) => p.kind === "openai-compatible" || p.kind === "gemini") ?? null;
}

function sizeToAspectRatio(size: GeneratedImageSize): string {
  switch (size) {
    case "1536x1024":
      return "3:2";
    case "1024x1536":
      return "2:3";
    default:
      return "1:1";
  }
}

export async function generateProviderImage(req: GenerateProviderImageRequest): Promise<GenerateProviderImageResult> {
  const provider = selectImageProvider(req.providers, req.preferredProvider);
  if (!provider) {
    throw new AgentFailure(
      "unsupported",
      "Image generation requires a configured OpenAI-compatible or Google Gemini provider (no compatible provider detected).",
    );
  }
  const fetchImpl = req.fetch ?? globalThis.fetch;
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(90_000)]);

  if (provider.kind === "openai-compatible") {
    const base = trimSlash(provider.baseUrl);
    const url = base.endsWith("/v1") ? `${base}/images/generations` : `${base}/v1/images/generations`;
    const model = req.env?.RAMULUS_IMAGE_MODEL?.trim() || "gpt-image-1";
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
      ...(provider.headers ?? {}),
    };
    const send = (includeResponseFormat: boolean) =>
      fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          prompt: req.prompt,
          size: req.size,
          n: 1,
          ...(includeResponseFormat ? { response_format: "b64_json" } : {}),
        }),
        signal,
      });

    let response = await send(true);
    if (response.status === 400) {
      const errText = await response.text().catch(() => "");
      if (/response_format/i.test(errText)) {
        response = await send(false);
      } else {
        throw classifyHttpFailure(response.status, errText, provider.label, response.headers.get("retry-after"));
      }
    }
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw classifyHttpFailure(response.status, errText, provider.label, response.headers.get("retry-after"));
    }

    const json = (await response.json()) as {
      data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
    };
    const first = json.data?.[0];
    if (first?.b64_json) {
      return {
        bytes: Buffer.from(first.b64_json, "base64"),
        mimeType: "image/png",
        providerLabel: provider.label,
        ...(first.revised_prompt ? { revisedPrompt: first.revised_prompt } : {}),
      };
    }
    if (first?.url) {
      const imgUrl = new URL(first.url);
      if (imgUrl.protocol !== "https:" && imgUrl.protocol !== "http:") {
        throw new AgentFailure("protocol_error", `${provider.label} returned an unsupported image URL protocol`);
      }
      const imgRes = await fetchImpl(imgUrl.toString(), { signal });
      if (!imgRes.ok) {
        throw classifyHttpFailure(imgRes.status, await imgRes.text().catch(() => ""), provider.label);
      }
      const arr = await imgRes.arrayBuffer();
      return {
        bytes: Buffer.from(arr),
        mimeType: imgRes.headers.get("content-type")?.split(";")[0]?.trim() || "image/png",
        providerLabel: provider.label,
        ...(first.revised_prompt ? { revisedPrompt: first.revised_prompt } : {}),
      };
    }
    throw new AgentFailure("protocol_error", `${provider.label} image generation returned no valid image data`);
  }

  // Google Gemini Imagen (:predict) with graceful fallback to Gemini image-generation (:generateContent)
  const base = trimSlash(provider.baseUrl || "https://generativelanguage.googleapis.com");
  const imagenModel = req.env?.RAMULUS_GEMINI_IMAGE_MODEL?.trim() || "imagen-3.0-generate-002";
  const predictUrl = `${base}/v1beta/models/${encodeURIComponent(imagenModel)}:predict?key=${encodeURIComponent(provider.apiKey)}`;
  const predictRes = await fetchImpl(predictUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(provider.headers ?? {}) },
    body: JSON.stringify({
      instances: [{ prompt: req.prompt }],
      parameters: {
        sampleCount: 1,
        aspectRatio: sizeToAspectRatio(req.size),
        outputOptions: { mimeType: "image/png" },
      },
    }),
    signal,
  });

  if (predictRes.ok) {
    const json = (await predictRes.json()) as {
      predictions?: Array<{ bytesBase64Encoded?: string; mimeType?: string }>;
    };
    const pred = json.predictions?.[0];
    if (pred?.bytesBase64Encoded) {
      return {
        bytes: Buffer.from(pred.bytesBase64Encoded, "base64"),
        mimeType: pred.mimeType || "image/png",
        providerLabel: provider.label,
      };
    }
  } else if (predictRes.status !== 404) {
    const errText = await predictRes.text().catch(() => "");
    throw classifyHttpFailure(predictRes.status, errText, provider.label, predictRes.headers.get("retry-after"));
  } else {
    await predictRes.body?.cancel();
  }

  const genUrl = `${base}/v1beta/models/gemini-2.0-flash-preview-image-generation:generateContent?key=${encodeURIComponent(provider.apiKey)}`;
  const genRes = await fetchImpl(genUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(provider.headers ?? {}) },
    body: JSON.stringify({
      contents: [{ role: "user", parts: [{ text: req.prompt }] }],
      generationConfig: { responseModalities: ["IMAGE", "TEXT"] },
    }),
    signal,
  });
  if (!genRes.ok) {
    const errText = await genRes.text().catch(() => "");
    throw classifyHttpFailure(genRes.status, errText, provider.label, genRes.headers.get("retry-after"));
  }
  const genJson = (await genRes.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }> };
    }>;
  };
  for (const cand of genJson.candidates ?? []) {
    for (const part of cand.content?.parts ?? []) {
      if (part.inlineData?.data) {
        return {
          bytes: Buffer.from(part.inlineData.data, "base64"),
          mimeType: part.inlineData.mimeType || "image/png",
          providerLabel: provider.label,
        };
      }
    }
  }
  throw new AgentFailure("protocol_error", `${provider.label} image generation returned no valid image data`);
}
