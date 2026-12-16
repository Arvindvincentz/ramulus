// Google Gemini Multimodal Live API (`BidiGenerateContent`) realtime session adapter.
import { randomUUID } from "node:crypto";
import { sanitizeGeminiSchema } from "./providers.ts";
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

const DEFAULT_GEMINI_LIVE_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

function buildGeminiLiveUrl(config: RealtimeSessionConfig): string {
  const base = config.endpointUrl?.trim() || DEFAULT_GEMINI_LIVE_WS_URL;
  if (!config.apiKey?.trim()) return base;
  const parsed = new URL(base);
  if (!parsed.searchParams.has("key")) {
    parsed.searchParams.set("key", config.apiKey.trim());
  }
  return parsed.toString();
}

function parseSampleRateFromMime(mimeType: string, fallbackHz: number): number {
  const match = /rate=(\d+)/i.exec(mimeType);
  if (!match?.[1]) return fallbackHz;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackHz;
}

class GeminiLiveSession implements RealtimeSession {
  readonly provider = "gemini_live" as const;
  readonly model: string;
  readonly #sessionId: string;
  readonly #transport: RealtimeTransport;
  readonly #queue = new RealtimeEventQueue();
  readonly #activeToolCalls = new Map<string, string>();
  readonly #outputSampleRateHz: number;
  readonly #unsubscribes: Array<() => void> = [];
  #callSeq = 0;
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

    this.#sendSetup(config);
  }

  get state(): RealtimeSession["state"] {
    return this.#state;
  }

  #assertOpen(): void {
    if (this.#state !== "open" || this.#transport.readyState === "closed") {
      throw new Error("Gemini Live session is not open.");
    }
  }

  #sendJson(payload: Record<string, unknown>): void {
    this.#assertOpen();
    this.#transport.send(JSON.stringify(payload));
  }

  #sendSetup(config: RealtimeSessionConfig): void {
    const modelResource = config.model.startsWith("models/") ? config.model : `models/${config.model}`;
    const modalities = (config.modalities?.length ? config.modalities : ["audio", "text"]).map((m) => m.toUpperCase());
    const generationConfig: Record<string, unknown> = {
      responseModalities: modalities,
      ...(config.voice
        ? {
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: config.voice,
                },
              },
            },
          }
        : {}),
    };

    const setup: Record<string, unknown> = {
      model: modelResource,
      generationConfig,
      ...(config.systemInstruction?.trim()
        ? { systemInstruction: { parts: [{ text: config.systemInstruction.trim() }] } }
        : {}),
      ...(config.tools?.length
        ? {
            tools: [
              {
                functionDeclarations: config.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: sanitizeGeminiSchema(t.inputSchema),
                })),
              },
            ],
          }
        : {}),
    };

    this.#sendJson({ setup });
  }

  #cancelActiveToolCalls(reason: string): void {
    for (const [callId, toolName] of this.#activeToolCalls) {
      this.#queue.push({
        type: "action",
        phase: "cancelled",
        callId,
        toolName,
        reason,
      });
    }
    this.#activeToolCalls.clear();
  }

  #emitFunctionCall(rawCall: Record<string, unknown>): void {
    const toolName = typeof rawCall.name === "string" && rawCall.name.trim() ? rawCall.name.trim() : "";
    if (!toolName) return;
    const callId =
      typeof rawCall.id === "string" && rawCall.id.trim() ? rawCall.id.trim() : `gemini_live_call_${++this.#callSeq}`;
    const args = parseJsonArgsObject(rawCall.args);
    this.#activeToolCalls.set(callId, toolName);
    this.#queue.push({ type: "action", phase: "begin", callId, toolName });
    this.#queue.push({ type: "action", phase: "ready", callId, toolName, args });
  }

  #handleIncoming(data: string | Uint8Array): void {
    const msg = decodeRealtimeJsonMessage(data);
    if (!msg) return;

    if (msg.error && typeof msg.error === "object") {
      const errObj = msg.error as Record<string, unknown>;
      const code =
        typeof errObj.status === "string"
          ? errObj.status
          : typeof errObj.code === "number" || typeof errObj.code === "string"
            ? String(errObj.code)
            : "gemini_live_error";
      const message = typeof errObj.message === "string" ? errObj.message : "Gemini Live server error";
      this.#queue.push({ type: "error", code, message });
      return;
    }

    if (msg.setupComplete !== undefined) {
      this.#queue.push({
        type: "connected",
        sessionId: this.#sessionId,
        provider: "gemini_live",
        model: this.model,
      });
    }

    if (msg.toolCallCancellation && typeof msg.toolCallCancellation === "object") {
      const cancelObj = msg.toolCallCancellation as Record<string, unknown>;
      const ids = Array.isArray(cancelObj.ids) ? cancelObj.ids : [];
      for (const rawId of ids) {
        if (typeof rawId !== "string" || !rawId) continue;
        const toolName = this.#activeToolCalls.get(rawId) ?? "unknown";
        this.#activeToolCalls.delete(rawId);
        this.#queue.push({
          type: "action",
          phase: "cancelled",
          callId: rawId,
          toolName,
          reason: "server_cancelled",
        });
      }
    }

    if (msg.toolCall && typeof msg.toolCall === "object") {
      const tcObj = msg.toolCall as Record<string, unknown>;
      const functionCalls = Array.isArray(tcObj.functionCalls) ? tcObj.functionCalls : [];
      for (const item of functionCalls) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          this.#emitFunctionCall(item as Record<string, unknown>);
        }
      }
    }

    if (msg.serverContent && typeof msg.serverContent === "object") {
      const sc = msg.serverContent as Record<string, unknown>;
      if (sc.interrupted === true) {
        this.#cancelActiveToolCalls("barge_in");
        this.#queue.push({ type: "interrupted", reason: "barge_in", source: "server" });
      }

      if (sc.inputTranscription && typeof sc.inputTranscription === "object") {
        const tr = sc.inputTranscription as Record<string, unknown>;
        if (typeof tr.text === "string" && tr.text) {
          this.#queue.push({
            type: "transcript_delta",
            role: "user",
            delta: tr.text,
            ...(typeof tr.finished === "boolean" ? { final: tr.finished } : {}),
          });
        }
      }

      if (sc.outputTranscription && typeof sc.outputTranscription === "object") {
        const tr = sc.outputTranscription as Record<string, unknown>;
        if (typeof tr.text === "string" && tr.text) {
          this.#queue.push({
            type: "transcript_delta",
            role: "assistant",
            delta: tr.text,
            ...(typeof tr.finished === "boolean" ? { final: tr.finished } : {}),
          });
        }
      }

      if (sc.modelTurn && typeof sc.modelTurn === "object") {
        const turn = sc.modelTurn as Record<string, unknown>;
        const parts = Array.isArray(turn.parts) ? turn.parts : [];
        for (const rawPart of parts) {
          if (!rawPart || typeof rawPart !== "object") continue;
          const part = rawPart as Record<string, unknown>;
          if (typeof part.text === "string" && part.text) {
            this.#queue.push({
              type: "transcript_delta",
              role: "assistant",
              delta: part.text,
            });
          }
          if (part.inlineData && typeof part.inlineData === "object") {
            const inline = part.inlineData as Record<string, unknown>;
            const mimeType = typeof inline.mimeType === "string" ? inline.mimeType : "";
            const payload = typeof inline.data === "string" ? inline.data : "";
            if (payload && mimeType.toLowerCase().startsWith("audio/")) {
              const isOpus = mimeType.toLowerCase().includes("opus");
              this.#queue.push({
                type: "audio_delta",
                ...(isOpus ? { opusBase64: payload } : { pcm16Base64: payload }),
                sampleRateHz: parseSampleRateFromMime(mimeType, this.#outputSampleRateHz),
                channels: 1,
                mimeType,
              });
            }
          }
          if (part.functionCall && typeof part.functionCall === "object") {
            this.#emitFunctionCall(part.functionCall as Record<string, unknown>);
          }
        }
      }

      if (sc.turnComplete === true) {
        const usageMeta = msg.usageMetadata as Record<string, unknown> | undefined;
        const usage =
          usageMeta && typeof usageMeta === "object"
            ? {
                ...(typeof usageMeta.promptTokenCount === "number" ? { inputTokens: usageMeta.promptTokenCount } : {}),
                ...(typeof usageMeta.responseTokenCount === "number"
                  ? { outputTokens: usageMeta.responseTokenCount }
                  : {}),
                ...(typeof usageMeta.totalTokenCount === "number" ? { totalTokens: usageMeta.totalTokenCount } : {}),
              }
            : undefined;
        this.#queue.push({
          type: "turn_complete",
          ...(usage && Object.keys(usage).length > 0 ? { usage } : {}),
        });
      }
    }
  }

  async sendVideoFrame(frame: RealtimeVideoFrame): Promise<void> {
    this.#sendJson({
      realtimeInput: {
        mediaChunks: [
          {
            mimeType: frame.mimeType,
            data: frame.dataBase64,
          },
        ],
      },
    });
  }

  async sendAudioChunk(chunk: RealtimeAudioChunk): Promise<void> {
    const isOpus = Boolean(chunk.opusBase64 && !chunk.pcm16Base64);
    const data = chunk.pcm16Base64 ?? chunk.opusBase64 ?? "";
    if (!data) {
      throw new Error("RealtimeAudioChunk must provide pcm16Base64 or opusBase64.");
    }
    const mimeType = isOpus ? "audio/opus" : `audio/pcm;rate=${chunk.sampleRateHz}`;
    this.#sendJson({
      realtimeInput: {
        mediaChunks: [{ mimeType, data }],
      },
    });
  }

  async sendText(text: string, opts?: { endOfTurn?: boolean }): Promise<void> {
    this.#sendJson({
      clientContent: {
        turns: [{ role: "user", parts: [{ text }] }],
        turnComplete: opts?.endOfTurn ?? true,
      },
    });
  }

  async sendToolResult(result: RealtimeToolResultInput): Promise<void> {
    this.#activeToolCalls.delete(result.callId);
    const responsePayload = result.isError ? { error: result.output } : { output: result.output };
    this.#sendJson({
      toolResponse: {
        functionResponses: [
          {
            id: result.callId,
            name: result.toolName,
            response: responsePayload,
          },
        ],
      },
    });
    if (result.frame) {
      await this.sendVideoFrame(result.frame);
    }
  }

  async interrupt(reason: RealtimeInterruptReason): Promise<void> {
    this.#cancelActiveToolCalls(reason);
    if (this.#state === "open" && this.#transport.readyState === "open") {
      if (reason === "barge_in") {
        this.#sendJson({
          realtimeInput: {
            activityStart: {},
          },
        });
      } else {
        this.#sendJson({
          clientContent: {
            turns: [{ role: "user", parts: [{ text: `[system:interrupt:${reason}]` }] }],
            turnComplete: true,
          },
        });
      }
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
    this.#cancelActiveToolCalls("user_cancel");
    this.#transport.close(1000, reason);
    for (const unsub of this.#unsubscribes) unsub();
    this.#unsubscribes.length = 0;
    this.#state = "closed";
    this.#queue.push({ type: "closed", code: 1000, reason });
    this.#queue.end();
  }
}

export class GeminiLiveAdapter implements RealtimeSessionAdapter {
  readonly kind = "gemini_live" as const;
  readonly label = "Google Gemini Multimodal Live";

  async connect(config: RealtimeSessionConfig): Promise<RealtimeSession> {
    const factory = config.transportFactory ?? createWebSocketRealtimeTransport;
    const url = buildGeminiLiveUrl(config);
    const transport = await factory({
      url,
      headers: config.headers,
      signal: config.signal,
    });
    const sessionId = `rt-gemini-${randomUUID()}`;
    return new GeminiLiveSession(sessionId, config, transport);
  }
}
