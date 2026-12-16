// Core contracts, WebSocket transport, event queue, and capability negotiation for realtime multimodal sessions.
import type { AgentCapabilities, ComputerFrameAnchor } from "@ramulus/core";
import type { EngineToolDefinition } from "./types.ts";

export const REALTIME_PROVIDER_KINDS = ["gemini_live", "openai_realtime", "open_vlm"] as const;
export type RealtimeProviderKind = (typeof REALTIME_PROVIDER_KINDS)[number];

const REALTIME_PROVIDER_SET = new Set<string>(REALTIME_PROVIDER_KINDS);

export type RealtimeInterruptReason = "barge_in" | "physical_preempt" | "emergency_stop" | "user_cancel";

export type RealtimeActionPhase = "begin" | "delta" | "ready" | "cancelled";

export interface RealtimeVideoFrame {
  dataBase64: string;
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  width: number;
  height: number;
  anchor?: ComputerFrameAnchor | undefined;
}

export interface RealtimeAudioChunk {
  pcm16Base64?: string | undefined;
  opusBase64?: string | undefined;
  sampleRateHz: number;
  channels: number;
  timestampMs?: number | undefined;
}

export interface RealtimeToolResultInput {
  callId: string;
  toolName: string;
  output: unknown;
  isError?: boolean | undefined;
  /** Optional updated frame sent alongside the tool output. */
  frame?: RealtimeVideoFrame | undefined;
}

export interface RealtimeActionEvent {
  type: "action";
  phase: RealtimeActionPhase;
  callId: string;
  toolName: string;
  /** Partial JSON argument delta emitted during `phase: "delta"`. */
  partialArgs?: string | undefined;
  /** Parsed structured arguments emitted on `phase: "ready"`. */
  args?: Record<string, unknown> | undefined;
  /** Cancellation reason emitted on `phase: "cancelled"`. */
  reason?: string | undefined;
}

export type RealtimeOutputEvent =
  | { type: "connected"; sessionId: string; provider: RealtimeProviderKind; model: string }
  | {
      type: "audio_delta";
      pcm16Base64?: string | undefined;
      opusBase64?: string | undefined;
      sampleRateHz: number;
      channels?: number | undefined;
      mimeType?: string | undefined;
    }
  | { type: "transcript_delta"; role: "user" | "assistant"; delta: string; final?: boolean | undefined }
  | RealtimeActionEvent
  | {
      type: "turn_complete";
      usage?:
        | {
            inputTokens?: number | undefined;
            outputTokens?: number | undefined;
            totalTokens?: number | undefined;
          }
        | undefined;
    }
  | { type: "interrupted"; reason: RealtimeInterruptReason; source: "client" | "server" }
  | { type: "error"; code: string; message: string; retryable?: boolean | undefined }
  | { type: "closed"; code?: number | undefined; reason?: string | undefined };

export interface RealtimeTransportConnectOptions {
  url: string;
  headers?: Record<string, string> | undefined;
  protocols?: string[] | undefined;
  signal?: AbortSignal | undefined;
}

export interface RealtimeTransport {
  readonly readyState: "connecting" | "open" | "closing" | "closed";
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onOpen(handler: () => void): () => void;
  onMessage(handler: (data: string | Uint8Array) => void): () => void;
  onError(handler: (error: Error) => void): () => void;
  onClose(handler: (info: { code: number; reason: string }) => void): () => void;
}

export type RealtimeTransportFactory = (options: RealtimeTransportConnectOptions) => Promise<RealtimeTransport>;

export interface RealtimeSessionConfig {
  provider: RealtimeProviderKind;
  model: string;
  apiKey?: string | undefined;
  endpointUrl?: string | undefined;
  headers?: Record<string, string> | undefined;
  systemInstruction?: string | undefined;
  tools?: EngineToolDefinition[] | undefined;
  voice?: string | undefined;
  inputSampleRateHz?: number | undefined;
  outputSampleRateHz?: number | undefined;
  modalities?: Array<"audio" | "text"> | undefined;
  vadEnabled?: boolean | undefined;
  /** Optional custom transport factory for deterministic tests or WebRTC data channels. */
  transportFactory?: RealtimeTransportFactory | undefined;
  signal?: AbortSignal | undefined;
}

export interface RealtimeSession {
  readonly provider: RealtimeProviderKind;
  readonly model: string;
  readonly state: "connecting" | "open" | "closing" | "closed";
  sendVideoFrame(frame: RealtimeVideoFrame): Promise<void>;
  sendAudioChunk(chunk: RealtimeAudioChunk): Promise<void>;
  sendText(text: string, opts?: { endOfTurn?: boolean }): Promise<void>;
  sendToolResult(result: RealtimeToolResultInput): Promise<void>;
  interrupt(reason: RealtimeInterruptReason): Promise<void>;
  events(): AsyncIterable<RealtimeOutputEvent>;
  onEvent(listener: (event: RealtimeOutputEvent) => void): () => void;
  close(reason?: string): Promise<void>;
}

export interface RealtimeSessionAdapter {
  readonly kind: RealtimeProviderKind;
  readonly label: string;
  connect(config: RealtimeSessionConfig): Promise<RealtimeSession>;
}

export type LiveCapabilityNegotiationMode = "native_realtime_stream" | "standard_live_fallback";

export interface LiveExecutorCapabilityInput extends Partial<AgentCapabilities> {
  realtimeStream?: boolean | undefined;
  realtimeProviders?: readonly RealtimeProviderKind[] | undefined;
}

export interface NegotiateLiveCapabilityOptions {
  allowRealtimeModelDirect?: boolean | undefined;
  preferredProvider?: RealtimeProviderKind | undefined;
  availableProviders?: readonly RealtimeProviderKind[] | undefined;
}

export interface LiveCapabilityNegotiationResult {
  mode: LiveCapabilityNegotiationMode;
  provider: RealtimeProviderKind | null;
  reason: string;
  supportsInlineVision: boolean;
  supportsSteer: boolean;
  supportsCancel: boolean;
}

export function isRealtimeProviderKind(value: unknown): value is RealtimeProviderKind {
  return typeof value === "string" && REALTIME_PROVIDER_SET.has(value);
}

/**
 * Negotiate whether a Live Computer session can stream directly to a native realtime multimodal
 * model (`"native_realtime_stream"`) or should degrade gracefully to turn-based live execution
 * (`"standard_live_fallback"`).
 */
export function negotiateLiveCapability(
  executorCapabilities: LiveExecutorCapabilityInput | null | undefined,
  options?: NegotiateLiveCapabilityOptions,
): LiveCapabilityNegotiationResult {
  const supportsInlineVision = Boolean(executorCapabilities?.imageInput || executorCapabilities?.attachments?.images);
  const supportsSteer = Boolean(executorCapabilities?.steer);
  const supportsCancel = Boolean(executorCapabilities?.cancel);

  if (options?.allowRealtimeModelDirect === false) {
    return {
      mode: "standard_live_fallback",
      provider: null,
      reason: "realtime_direct_disabled_by_policy",
      supportsInlineVision,
      supportsSteer,
      supportsCancel,
    };
  }

  const declaredProviders = (executorCapabilities?.realtimeProviders ?? []).filter(isRealtimeProviderKind);
  const availableProviders = (options?.availableProviders ?? []).filter(isRealtimeProviderKind);
  const hasRealtimeSupport = executorCapabilities?.realtimeStream === true || declaredProviders.length > 0;

  if (!hasRealtimeSupport) {
    return {
      mode: "standard_live_fallback",
      provider: null,
      reason: "executor_lacks_native_realtime_stream",
      supportsInlineVision,
      supportsSteer,
      supportsCancel,
    };
  }

  let candidates: RealtimeProviderKind[];
  if (declaredProviders.length > 0 && availableProviders.length > 0) {
    const availSet = new Set(availableProviders);
    candidates = declaredProviders.filter((p) => availSet.has(p));
  } else if (declaredProviders.length > 0) {
    candidates = declaredProviders;
  } else if (availableProviders.length > 0) {
    candidates = availableProviders;
  } else {
    candidates = [...REALTIME_PROVIDER_KINDS];
  }

  if (candidates.length === 0) {
    return {
      mode: "standard_live_fallback",
      provider: null,
      reason: "no_matching_realtime_provider",
      supportsInlineVision,
      supportsSteer,
      supportsCancel,
    };
  }

  const preferred =
    options?.preferredProvider && candidates.includes(options.preferredProvider)
      ? options.preferredProvider
      : (candidates[0] ?? null);

  if (!preferred) {
    return {
      mode: "standard_live_fallback",
      provider: null,
      reason: "no_matching_realtime_provider",
      supportsInlineVision,
      supportsSteer,
      supportsCancel,
    };
  }

  return {
    mode: "native_realtime_stream",
    provider: preferred,
    reason: "native_realtime_supported",
    supportsInlineVision: true,
    supportsSteer,
    supportsCancel,
  };
}

/** Async iterable + listener event queue used by realtime session adapters. */
export class RealtimeEventQueue implements AsyncIterable<RealtimeOutputEvent> {
  readonly #buffer: RealtimeOutputEvent[] = [];
  readonly #waiters: Array<(res: IteratorResult<RealtimeOutputEvent>) => void> = [];
  readonly #listeners = new Set<(event: RealtimeOutputEvent) => void>();
  #ended = false;

  push(event: RealtimeOutputEvent): void {
    if (this.#ended) return;
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber exceptions so realtime session dispatching stays resilient.
      }
    }
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter({ value: event, done: false });
      return;
    }
    this.#buffer.push(event);
  }

  onEvent(listener: (event: RealtimeOutputEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift();
      waiter?.({ value: undefined, done: true });
    }
    this.#listeners.clear();
  }

  [Symbol.asyncIterator](): AsyncIterator<RealtimeOutputEvent> {
    return {
      next: () => {
        if (this.#buffer.length > 0) {
          const item = this.#buffer.shift();
          if (item !== undefined) return Promise.resolve({ value: item, done: false });
        }
        if (this.#ended) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<RealtimeOutputEvent>>((resolve) => {
          this.#waiters.push(resolve);
        });
      },
      return: () => {
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

function mapWsReadyState(ws: WebSocket): RealtimeTransport["readyState"] {
  switch (ws.readyState) {
    case WebSocket.CONNECTING:
      return "connecting";
    case WebSocket.OPEN:
      return "open";
    case WebSocket.CLOSING:
      return "closing";
    default:
      return "closed";
  }
}

/** Default `RealtimeTransportFactory` backed by Node's built-in `WebSocket`. */
export const createWebSocketRealtimeTransport: RealtimeTransportFactory = async (
  options: RealtimeTransportConnectOptions,
): Promise<RealtimeTransport> => {
  if (typeof globalThis.WebSocket !== "function") {
    throw new Error("Global WebSocket implementation is not available in this runtime.");
  }
  if (options.signal?.aborted) {
    throw new Error("Realtime WebSocket connection aborted before opening.");
  }

  const init: { headers?: Record<string, string>; protocols?: string[] } = {};
  if (options.headers && Object.keys(options.headers).length > 0) {
    init.headers = options.headers;
  }
  if (options.protocols && options.protocols.length > 0) {
    init.protocols = options.protocols;
  }

  const ws = Object.keys(init).length > 0 ? new WebSocket(options.url, init) : new WebSocket(options.url);
  ws.binaryType = "arraybuffer";

  const openHandlers = new Set<() => void>();
  const messageHandlers = new Set<(data: string | Uint8Array) => void>();
  const errorHandlers = new Set<(error: Error) => void>();
  const closeHandlers = new Set<(info: { code: number; reason: string }) => void>();

  const transport: RealtimeTransport = {
    get readyState() {
      return mapWsReadyState(ws);
    },
    send(data: string | Uint8Array) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(code, reason);
      }
    },
    onOpen(handler) {
      openHandlers.add(handler);
      return () => openHandlers.delete(handler);
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => messageHandlers.delete(handler);
    },
    onError(handler) {
      errorHandlers.add(handler);
      return () => errorHandlers.delete(handler);
    },
    onClose(handler) {
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
  };

  ws.addEventListener("open", () => {
    for (const h of openHandlers) h();
  });

  ws.addEventListener("message", (ev) => {
    const raw: unknown = ev.data;
    if (typeof raw === "string") {
      for (const h of messageHandlers) h(raw);
      return;
    }
    if (raw instanceof ArrayBuffer) {
      const bytes = new Uint8Array(raw);
      for (const h of messageHandlers) h(bytes);
      return;
    }
    if (ArrayBuffer.isView(raw)) {
      const bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      for (const h of messageHandlers) h(bytes);
      return;
    }
    if (typeof Blob !== "undefined" && raw instanceof Blob) {
      void raw
        .arrayBuffer()
        .then((buf) => {
          const bytes = new Uint8Array(buf);
          for (const h of messageHandlers) h(bytes);
        })
        .catch(() => undefined);
    }
  });

  ws.addEventListener("error", (ev) => {
    const errRecord = ev as { error?: unknown; message?: unknown };
    const err =
      errRecord.error instanceof Error
        ? errRecord.error
        : new Error(
            typeof errRecord.message === "string" && errRecord.message ? errRecord.message : "Realtime WebSocket error",
          );
    for (const h of errorHandlers) h(err);
  });

  ws.addEventListener("close", (ev) => {
    const info = { code: ev.code, reason: ev.reason };
    for (const h of closeHandlers) h(info);
  });

  await new Promise<void>((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) {
      resolve();
      return;
    }
    let settled = false;
    const cleanup = () => {
      offOpen();
      offError();
      offClose();
      options.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      transport.close(1000, "aborted");
      reject(new Error("Realtime WebSocket connection aborted."));
    };
    const offOpen = transport.onOpen(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    });
    const offError = transport.onError((err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    const offClose = transport.onClose((info) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Realtime WebSocket closed before open (code ${info.code}: ${info.reason || "no reason"})`));
    });
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });

  return transport;
};

const utf8Decoder = new TextDecoder();

export function decodeRealtimeJsonMessage(data: string | Uint8Array): Record<string, unknown> | null {
  const text = typeof data === "string" ? data : utf8Decoder.decode(data);
  if (!text.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function parseJsonArgsObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { value: parsed };
    } catch {
      return { _raw: raw };
    }
  }
  return {};
}

export function normalizeInterruptReason(
  raw: unknown,
  fallback: RealtimeInterruptReason = "barge_in",
): RealtimeInterruptReason {
  if (raw === "barge_in" || raw === "physical_preempt" || raw === "emergency_stop" || raw === "user_cancel") {
    return raw;
  }
  return fallback;
}
