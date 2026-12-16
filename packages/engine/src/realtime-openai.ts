// OpenAI Realtime API (WebSocket / WebRTC data-channel JSON protocol) session adapter.
import { randomUUID } from "node:crypto";
import {
  createWebSocketRealtimeTransport,
  decodeRealtimeJsonMessage,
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

const DEFAULT_OPENAI_REALTIME_WS_URL = "wss://api.openai.com/v1/realtime";

function buildOpenAiRealtimeUrl(config: RealtimeSessionConfig): string {
  const base = config.endpointUrl?.trim() || DEFAULT_OPENAI_REALTIME_WS_URL;
  const parsed = new URL(base);
  if (!parsed.searchParams.has("model") && config.model.trim()) {
    parsed.searchParams.set("model", config.model.trim());
  }
  return parsed.toString();
}

interface TrackedOpenAiCall {
  callId: string;
  toolName: string;
  argsBuffer: string;
}

class OpenAiRealtimeSession implements RealtimeSession {
  readonly provider = "openai_realtime" as const;
  readonly model: string;
  readonly #transport: RealtimeTransport;
  readonly #queue = new RealtimeEventQueue();
  readonly #activeCalls = new Map<string, TrackedOpenAiCall>();
  readonly #outputSampleRateHz: number;
  readonly #unsubscribes: Array<() => void> = [];
  #sessionId: string;
  #connectedEmitted = false;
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

    this.#sendSessionUpdate(config);
  }

  get state(): RealtimeSession["state"] {
    return this.#state;
  }

  #assertOpen(): void {
    if (this.#state !== "open" || this.#transport.readyState === "closed") {
      throw new Error("OpenAI Realtime session is not open.");
    }
  }

  #sendJson(payload: Record<string, unknown>): void {
    this.#assertOpen();
    this.#transport.send(JSON.stringify(payload));
  }

  #sendSessionUpdate(config: RealtimeSessionConfig): void {
    const modalities = config.modalities?.length ? config.modalities : ["audio", "text"];
    const outputModalities = modalities.includes("audio") ? ["audio"] : ["text"];
    const session: Record<string, unknown> = {
      type: "realtime",
      output_modalities: outputModalities,
      audio: {
        input: {
          format: { type: "audio/pcm", rate: 24_000 },
          turn_detection: config.vadEnabled === false ? null : { type: "server_vad" },
        },
        output: {
          format: { type: "audio/pcm", rate: 24_000 },
          ...(config.voice ? { voice: config.voice } : {}),
        },
      },
      ...(config.systemInstruction?.trim() ? { instructions: config.systemInstruction.trim() } : {}),
      ...(config.tools?.length
        ? {
            tools: config.tools.map((t) => ({
              type: "function",
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
            })),
            tool_choice: "auto",
          }
        : {}),
    };

    this.#sendJson({
      type: "session.update",
      session,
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
      case "session.created":
      case "session.updated": {
        const sessionObj = msg.session as Record<string, unknown> | undefined;
        if (typeof sessionObj?.id === "string" && sessionObj.id) {
          this.#sessionId = sessionObj.id;
        }
        if (!this.#connectedEmitted) {
          this.#connectedEmitted = true;
          this.#queue.push({
            type: "connected",
            sessionId: this.#sessionId,
            provider: "openai_realtime",
            model: this.model,
          });
        }
        break;
      }
      case "response.audio.delta":
      case "response.output_audio.delta": {
        const delta = typeof msg.delta === "string" ? msg.delta : "";
        if (delta) {
          this.#queue.push({
            type: "audio_delta",
            pcm16Base64: delta,
            sampleRateHz: this.#outputSampleRateHz,
            channels: 1,
            mimeType: `audio/pcm;rate=${this.#outputSampleRateHz}`,
          });
        }
        break;
      }
      case "response.audio_transcript.delta":
      case "response.output_audio_transcript.delta":
      case "response.text.delta":
      case "response.output_text.delta": {
        const delta = typeof msg.delta === "string" ? msg.delta : "";
        if (delta) {
          this.#queue.push({
            type: "transcript_delta",
            role: "assistant",
            delta,
          });
        }
        break;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const transcript = typeof msg.transcript === "string" ? msg.transcript : "";
        if (transcript) {
          this.#queue.push({
            type: "transcript_delta",
            role: "user",
            delta: transcript,
            final: true,
          });
        }
        break;
      }
      case "input_audio_buffer.speech_started": {
        this.#cancelActiveCalls("barge_in");
        this.#queue.push({ type: "interrupted", reason: "barge_in", source: "server" });
        break;
      }
      case "response.output_item.added": {
        const item = msg.item as Record<string, unknown> | undefined;
        if (item?.type === "function_call") {
          const callId =
            typeof item.call_id === "string" && item.call_id
              ? item.call_id
              : typeof item.id === "string" && item.id
                ? item.id
                : `oai_call_${randomUUID()}`;
          const toolName = typeof item.name === "string" ? item.name : "";
          if (toolName) {
            this.#activeCalls.set(callId, { callId, toolName, argsBuffer: "" });
            this.#queue.push({
              type: "action",
              phase: "begin",
              callId,
              toolName,
            });
          }
        }
        break;
      }
      case "response.function_call_arguments.delta": {
        const callId =
          typeof msg.call_id === "string" && msg.call_id
            ? msg.call_id
            : typeof msg.item_id === "string" && msg.item_id
              ? msg.item_id
              : "";
        const delta = typeof msg.delta === "string" ? msg.delta : "";
        if (!callId) break;
        let entry = this.#activeCalls.get(callId);
        if (!entry) {
          const toolName = typeof msg.name === "string" && msg.name ? msg.name : "unknown";
          entry = { callId, toolName, argsBuffer: "" };
          this.#activeCalls.set(callId, entry);
          this.#queue.push({
            type: "action",
            phase: "begin",
            callId,
            toolName,
          });
        }
        entry.argsBuffer += delta;
        this.#queue.push({
          type: "action",
          phase: "delta",
          callId,
          toolName: entry.toolName,
          partialArgs: delta,
        });
        break;
      }
      case "response.function_call_arguments.done": {
        const callId =
          typeof msg.call_id === "string" && msg.call_id
            ? msg.call_id
            : typeof msg.item_id === "string" && msg.item_id
              ? msg.item_id
              : "";
        if (!callId) break;
        let entry = this.#activeCalls.get(callId);
        if (!entry) {
          const toolName = typeof msg.name === "string" && msg.name ? msg.name : "unknown";
          entry = { callId, toolName, argsBuffer: "" };
          this.#activeCalls.set(callId, entry);
          this.#queue.push({
            type: "action",
            phase: "begin",
            callId,
            toolName,
          });
        }
        const toolName = typeof msg.name === "string" && msg.name ? msg.name : entry.toolName;
        entry.toolName = toolName;
        const rawArgs = typeof msg.arguments === "string" ? msg.arguments : entry.argsBuffer;
        const args = parseJsonArgsObject(rawArgs);
        this.#queue.push({
          type: "action",
          phase: "ready",
          callId,
          toolName,
          args,
        });
        break;
      }
      case "response.done": {
        const responseObj = msg.response as Record<string, unknown> | undefined;
        if (responseObj?.status === "cancelled") {
          this.#cancelActiveCalls("server_cancelled");
          this.#queue.push({ type: "interrupted", reason: "user_cancel", source: "server" });
          break;
        }
        const usageObj = responseObj?.usage as Record<string, unknown> | undefined;
        const usage =
          usageObj && typeof usageObj === "object"
            ? {
                ...(typeof usageObj.input_tokens === "number" ? { inputTokens: usageObj.input_tokens } : {}),
                ...(typeof usageObj.output_tokens === "number" ? { outputTokens: usageObj.output_tokens } : {}),
                ...(typeof usageObj.total_tokens === "number" ? { totalTokens: usageObj.total_tokens } : {}),
              }
            : undefined;
        this.#queue.push({
          type: "turn_complete",
          ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
        });
        break;
      }
      case "error": {
        const errObj = (msg.error && typeof msg.error === "object" ? msg.error : msg) as Record<string, unknown>;
        const code = typeof errObj.code === "string" && errObj.code ? errObj.code : "openai_realtime_error";
        const message =
          typeof errObj.message === "string" && errObj.message ? errObj.message : "OpenAI Realtime server error";
        this.#queue.push({ type: "error", code, message });
        break;
      }
      default:
        break;
    }
  }

  async sendVideoFrame(frame: RealtimeVideoFrame): Promise<void> {
    const content: Array<Record<string, unknown>> = [
      {
        type: "input_image",
        image_url: `data:${frame.mimeType};base64,${frame.dataBase64}`,
      },
    ];
    if (frame.anchor) {
      content.push({
        type: "input_text",
        text: JSON.stringify({
          frameAnchor: frame.anchor,
          width: frame.width,
          height: frame.height,
        }),
      });
    }
    this.#sendJson({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content,
      },
    });
  }

  async sendAudioChunk(chunk: RealtimeAudioChunk): Promise<void> {
    const audio = chunk.pcm16Base64 ?? chunk.opusBase64 ?? "";
    if (!audio) {
      throw new Error("RealtimeAudioChunk must provide pcm16Base64 or opusBase64.");
    }
    this.#sendJson({
      type: "input_audio_buffer.append",
      audio,
    });
  }

  async sendText(text: string, opts?: { endOfTurn?: boolean }): Promise<void> {
    this.#sendJson({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      },
    });
    if (opts?.endOfTurn !== false) {
      this.#sendJson({ type: "response.create" });
    }
  }

  async sendToolResult(result: RealtimeToolResultInput): Promise<void> {
    this.#activeCalls.delete(result.callId);
    const output =
      typeof result.output === "string"
        ? result.output
        : JSON.stringify(result.isError ? { error: result.output } : result.output);
    this.#sendJson({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: result.callId,
        output,
      },
    });
    if (result.frame) {
      await this.sendVideoFrame(result.frame);
    }
    this.#sendJson({ type: "response.create" });
  }

  async interrupt(reason: RealtimeInterruptReason): Promise<void> {
    this.#cancelActiveCalls(reason);
    if (this.#state === "open" && this.#transport.readyState === "open") {
      this.#sendJson({ type: "response.cancel" });
      this.#sendJson({ type: "input_audio_buffer.clear" });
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

export class OpenAiRealtimeAdapter implements RealtimeSessionAdapter {
  readonly kind = "openai_realtime" as const;
  readonly label = "OpenAI Realtime API";

  async connect(config: RealtimeSessionConfig): Promise<RealtimeSession> {
    const factory = config.transportFactory ?? createWebSocketRealtimeTransport;
    const url = buildOpenAiRealtimeUrl(config);
    const headers: Record<string, string> = {
      ...(config.apiKey?.trim() ? { Authorization: `Bearer ${config.apiKey.trim()}` } : {}),
      ...(config.headers ?? {}),
    };
    const transport = await factory({
      url,
      headers,
      signal: config.signal,
    });
    const sessionId = `rt-openai-${randomUUID()}`;
    return new OpenAiRealtimeSession(sessionId, config, transport);
  }
}
