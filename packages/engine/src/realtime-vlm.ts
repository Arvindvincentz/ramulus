// Open Streaming VLM JSON-over-WebSocket adapter (for self-hosted / open-source streaming VLMs
// such as Qwen-Omni, UI-TARS, or local realtime gateways).
import { randomUUID } from "node:crypto";
import {
  createWebSocketRealtimeTransport,
  decodeRealtimeJsonMessage,
  normalizeInterruptReason,
  parseJsonArgsObject,
  type RealtimeAudioChunk,
  RealtimeEventQueue,
  type RealtimeInterruptReason,
  type RealtimeOutputEvent,
  type RealtimeSession,
  type RealtimeSessionAdapter,
  type RealtimeSessionConfig,
  type RealtimeToolResultInput,
  type RealtimeTransport,
  type RealtimeVideoFrame,
} from "./realtime-shared.ts";

const DEFAULT_OPEN_VLM_WS_URL = "ws://127.0.0.1:8080/v1/realtime";

interface TrackedOpenVlmCall {
  callId: string;
  toolName: string;
  argsBuffer: string;
}

class OpenStreamingVlmSession implements RealtimeSession {
  readonly provider = "open_vlm" as const;
  readonly model: string;
  readonly #transport: RealtimeTransport;
  readonly #queue = new RealtimeEventQueue();
  readonly #activeCalls = new Map<string, TrackedOpenVlmCall>();
  readonly #outputSampleRateHz: number;
  readonly #unsubscribes: Array<() => void> = [];
  #sessionId: string;
  #state: RealtimeSession["state"] = "open";

  constructor(sessionId: string, config: RealtimeSessionConfig, transport: RealtimeTransport) {
    this.#sessionId = sessionId;
    this.model = config.model;
    this.#transport = transport;
    this.#outputSampleRateHz = config.outputSampleRateHz ?? 24_000;

    this.#unsubscribes.push(
      transport.onMessage((data) => this.#handleIncoming(data)),
      transport.onError((error) => {
        this.#queue.push({
          type: "error",
          code: "transport_error",
          message: error.message,
          retryable: true,
        });
      }),
      transport.onClose((info) => {
        if (this.#state !== "closed") {
          this.#state = "closed";
          this.#queue.push({
            type: "closed",
            code: info.code,
            reason: info.reason,
          });
        }
        this.#queue.end();
      }),
    );

    this.#sendInit(config);
  }

  get state(): RealtimeSession["state"] {
    return this.#state;
  }

  #assertOpen(): void {
    if (this.#state !== "open" || this.#transport.readyState === "closed") {
      throw new Error("Open Streaming VLM session is not open.");
    }
  }

  #sendJson(payload: Record<string, unknown>): void {
    this.#assertOpen();
    this.#transport.send(JSON.stringify(payload));
  }

  #sendInit(config: RealtimeSessionConfig): void {
    this.#sendJson({
      type: "session_init",
      model: config.model,
      modalities: config.modalities?.length ? config.modalities : ["audio", "text"],
      vad_enabled: config.vadEnabled !== false,
      ...(config.systemInstruction?.trim() ? { system_instruction: config.systemInstruction.trim() } : {}),
      ...(config.voice ? { voice: config.voice } : {}),
      ...(config.inputSampleRateHz ? { input_sample_rate_hz: config.inputSampleRateHz } : {}),
      ...(config.outputSampleRateHz ? { output_sample_rate_hz: config.outputSampleRateHz } : {}),
      ...(config.tools?.length
        ? {
            tools: config.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.inputSchema,
            })),
          }
        : {}),
    });
  }

  #cancelActiveCalls(reason: string): void {
    for (const [callId, entry] of this.#activeCalls) {
      this.#queue.push({
        type: "action",
        phase: "cancelled",
        callId,
        toolName: entry.toolName,
        reason,
      });
    }
    this.#activeCalls.clear();
  }

  #handleIncoming(data: string | Uint8Array): void {
    const msg = decodeRealtimeJsonMessage(data);
    if (!msg) return;
    const type = typeof msg.type === "string" ? msg.type : "";
    if (!type) return;

    switch (type) {
      case "session_ready":
      case "connected": {
        if (typeof msg.session_id === "string" && msg.session_id) {
          this.#sessionId = msg.session_id;
        } else if (typeof msg.sessionId === "string" && msg.sessionId) {
          this.#sessionId = msg.sessionId;
        }
        this.#queue.push({
          type: "connected",
          sessionId: this.#sessionId,
          provider: "open_vlm",
          model: this.model,
        });
        break;
      }
      case "audio_delta": {
        const pcm16Base64 =
          typeof msg.pcm16_base64 === "string"
            ? msg.pcm16_base64
            : typeof msg.pcm16Base64 === "string"
              ? msg.pcm16Base64
              : undefined;
        const opusBase64 =
          typeof msg.opus_base64 === "string"
            ? msg.opus_base64
            : typeof msg.opusBase64 === "string"
              ? msg.opusBase64
              : undefined;
        if (pcm16Base64 || opusBase64) {
          const sampleRateHz =
            typeof msg.sample_rate_hz === "number"
              ? msg.sample_rate_hz
              : typeof msg.sampleRateHz === "number"
                ? msg.sampleRateHz
                : this.#outputSampleRateHz;
          const channels = typeof msg.channels === "number" ? msg.channels : 1;
          this.#queue.push({
            type: "audio_delta",
            ...(pcm16Base64 ? { pcm16Base64 } : {}),
            ...(opusBase64 ? { opusBase64 } : {}),
            sampleRateHz,
            channels,
          });
        }
        break;
      }
      case "transcript_delta": {
        const delta = typeof msg.delta === "string" ? msg.delta : typeof msg.text === "string" ? msg.text : "";
        if (!delta) break;
        const role = msg.role === "user" ? "user" : "assistant";
        this.#queue.push({
          type: "transcript_delta",
          role,
          delta,
          ...(typeof msg.final === "boolean" ? { final: msg.final } : {}),
        });
        break;
      }
      case "action_begin": {
        const callId =
          typeof msg.call_id === "string" && msg.call_id
            ? msg.call_id
            : typeof msg.callId === "string" && msg.callId
              ? msg.callId
              : `vlm_call_${randomUUID()}`;
        const toolName =
          typeof msg.tool_name === "string" && msg.tool_name
            ? msg.tool_name
            : typeof msg.toolName === "string" && msg.toolName
              ? msg.toolName
              : "";
        if (!toolName) break;
        this.#activeCalls.set(callId, { callId, toolName, argsBuffer: "" });
        this.#queue.push({ type: "action", phase: "begin", callId, toolName });
        break;
      }
      case "action_delta": {
        const callId =
          typeof msg.call_id === "string" && msg.call_id
            ? msg.call_id
            : typeof msg.callId === "string" && msg.callId
              ? msg.callId
              : "";
        if (!callId) break;
        const partialArgs =
          typeof msg.partial_args === "string"
            ? msg.partial_args
            : typeof msg.partialArgs === "string"
              ? msg.partialArgs
              : typeof msg.delta === "string"
                ? msg.delta
                : "";
        let entry = this.#activeCalls.get(callId);
        if (!entry) {
          const toolName =
            typeof msg.tool_name === "string" && msg.tool_name
              ? msg.tool_name
              : typeof msg.toolName === "string" && msg.toolName
                ? msg.toolName
                : "unknown";
          entry = { callId, toolName, argsBuffer: "" };
          this.#activeCalls.set(callId, entry);
          this.#queue.push({ type: "action", phase: "begin", callId, toolName });
        }
        entry.argsBuffer += partialArgs;
        this.#queue.push({
          type: "action",
          phase: "delta",
          callId,
          toolName: entry.toolName,
          partialArgs,
        });
        break;
      }
      case "action_ready": {
        const callId =
          typeof msg.call_id === "string" && msg.call_id
            ? msg.call_id
            : typeof msg.callId === "string" && msg.callId
              ? msg.callId
              : `vlm_call_${randomUUID()}`;
        let entry = this.#activeCalls.get(callId);
        const toolName =
          typeof msg.tool_name === "string" && msg.tool_name
            ? msg.tool_name
            : typeof msg.toolName === "string" && msg.toolName
              ? msg.toolName
              : (entry?.toolName ?? "unknown");
        if (!entry) {
          entry = { callId, toolName, argsBuffer: "" };
          this.#activeCalls.set(callId, entry);
          this.#queue.push({ type: "action", phase: "begin", callId, toolName });
        }
        entry.toolName = toolName;
        const args = msg.args !== undefined ? parseJsonArgsObject(msg.args) : parseJsonArgsObject(entry.argsBuffer);
        this.#queue.push({
          type: "action",
          phase: "ready",
          callId,
          toolName,
          args,
        });
        break;
      }
      case "action_cancelled": {
        const callId =
          typeof msg.call_id === "string" && msg.call_id
            ? msg.call_id
            : typeof msg.callId === "string" && msg.callId
              ? msg.callId
              : "";
        if (!callId) break;
        const entry = this.#activeCalls.get(callId);
        const toolName =
          typeof msg.tool_name === "string" && msg.tool_name
            ? msg.tool_name
            : typeof msg.toolName === "string" && msg.toolName
              ? msg.toolName
              : (entry?.toolName ?? "unknown");
        this.#activeCalls.delete(callId);
        const reason = typeof msg.reason === "string" && msg.reason ? msg.reason : "server_cancelled";
        this.#queue.push({
          type: "action",
          phase: "cancelled",
          callId,
          toolName,
          reason,
        });
        break;
      }
      case "interrupted": {
        const reason = normalizeInterruptReason(msg.reason, "barge_in");
        this.#cancelActiveCalls(reason);
        this.#queue.push({ type: "interrupted", reason, source: "server" });
        break;
      }
      case "turn_complete": {
        const usageObj = msg.usage as Record<string, unknown> | undefined;
        const usage =
          usageObj && typeof usageObj === "object"
            ? {
                ...(typeof usageObj.input_tokens === "number"
                  ? { inputTokens: usageObj.input_tokens }
                  : typeof usageObj.inputTokens === "number"
                    ? { inputTokens: usageObj.inputTokens }
                    : {}),
                ...(typeof usageObj.output_tokens === "number"
                  ? { outputTokens: usageObj.output_tokens }
                  : typeof usageObj.outputTokens === "number"
                    ? { outputTokens: usageObj.outputTokens }
                    : {}),
                ...(typeof usageObj.total_tokens === "number"
                  ? { totalTokens: usageObj.total_tokens }
                  : typeof usageObj.totalTokens === "number"
                    ? { totalTokens: usageObj.totalTokens }
                    : {}),
              }
            : undefined;
        this.#queue.push({
          type: "turn_complete",
          ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
        });
        break;
      }
      case "error": {
        const code = typeof msg.code === "string" && msg.code ? msg.code : "open_vlm_error";
        const message = typeof msg.message === "string" && msg.message ? msg.message : "Open Streaming VLM error";
        this.#queue.push({
          type: "error",
          code,
          message,
          ...(typeof msg.retryable === "boolean" ? { retryable: msg.retryable } : {}),
        });
        break;
      }
      default:
        break;
    }
  }

  async sendVideoFrame(frame: RealtimeVideoFrame): Promise<void> {
    this.#sendJson({
      type: "video_frame",
      data_base64: frame.dataBase64,
      mime_type: frame.mimeType,
      width: frame.width,
      height: frame.height,
      ...(frame.anchor ? { anchor: frame.anchor } : {}),
    });
  }

  async sendAudioChunk(chunk: RealtimeAudioChunk): Promise<void> {
    if (!chunk.pcm16Base64 && !chunk.opusBase64) {
      throw new Error("RealtimeAudioChunk must provide pcm16Base64 or opusBase64.");
    }
    this.#sendJson({
      type: "audio_chunk",
      ...(chunk.pcm16Base64 ? { pcm16_base64: chunk.pcm16Base64 } : {}),
      ...(chunk.opusBase64 ? { opus_base64: chunk.opusBase64 } : {}),
      sample_rate_hz: chunk.sampleRateHz,
      channels: chunk.channels,
      ...(chunk.timestampMs !== undefined ? { timestamp_ms: chunk.timestampMs } : {}),
    });
  }

  async sendText(text: string, opts?: { endOfTurn?: boolean }): Promise<void> {
    this.#sendJson({
      type: "text_input",
      text,
      end_of_turn: opts?.endOfTurn ?? true,
    });
  }

  async sendToolResult(result: RealtimeToolResultInput): Promise<void> {
    this.#activeCalls.delete(result.callId);
    this.#sendJson({
      type: "tool_result",
      call_id: result.callId,
      tool_name: result.toolName,
      output: result.output,
      is_error: Boolean(result.isError),
      ...(result.frame
        ? {
            frame: {
              data_base64: result.frame.dataBase64,
              mime_type: result.frame.mimeType,
              width: result.frame.width,
              height: result.frame.height,
              ...(result.frame.anchor ? { anchor: result.frame.anchor } : {}),
            },
          }
        : {}),
    });
  }

  async interrupt(reason: RealtimeInterruptReason): Promise<void> {
    this.#cancelActiveCalls(reason);
    if (this.#state === "open" && this.#transport.readyState === "open") {
      this.#sendJson({
        type: "interrupt",
        reason,
      });
    }
    this.#queue.push({ type: "interrupted", reason, source: "client" });
  }

  events(): AsyncIterable<RealtimeOutputEvent> {
    return this.#queue;
  }

  onEvent(listener: (event: RealtimeOutputEvent) => void): () => void {
    return this.#queue.onEvent(listener);
  }

  async close(reason = "client_close"): Promise<void> {
    if (this.#state === "closed") return;
    this.#state = "closing";
    this.#cancelActiveCalls("user_cancel");
    this.#transport.close(1000, reason);
    for (const unsub of this.#unsubscribes) unsub();
    this.#unsubscribes.length = 0;
    this.#state = "closed";
    this.#queue.push({ type: "closed", code: 1000, reason });
    this.#queue.end();
  }
}

export class OpenStreamingVlmAdapter implements RealtimeSessionAdapter {
  readonly kind = "open_vlm" as const;
  readonly label = "Open Streaming VLM";

  async connect(config: RealtimeSessionConfig): Promise<RealtimeSession> {
    const factory = config.transportFactory ?? createWebSocketRealtimeTransport;
    const url = config.endpointUrl?.trim() || DEFAULT_OPEN_VLM_WS_URL;
    const headers: Record<string, string> = {
      ...(config.apiKey?.trim() ? { Authorization: `Bearer ${config.apiKey.trim()}` } : {}),
      ...(config.headers ?? {}),
    };
    const transport = await factory({
      url,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      signal: config.signal,
    });
    const sessionId = `rt-vlm-${randomUUID()}`;
    return new OpenStreamingVlmSession(sessionId, config, transport);
  }
}
