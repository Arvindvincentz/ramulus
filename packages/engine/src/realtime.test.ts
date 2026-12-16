import type { ComputerFrameAnchor } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { COMPUTER_ACTION_TOOL_DEFINITION } from "./computer-tool.ts";
import { engineCapabilities } from "./index.ts";
import {
  createRealtimeAdapter,
  GeminiLiveAdapter,
  listRealtimeAdapterKinds,
  negotiateLiveCapability,
  OpenAiRealtimeAdapter,
  OpenStreamingVlmAdapter,
  type RealtimeOutputEvent,
  type RealtimeTransport,
  type RealtimeTransportConnectOptions,
  type RealtimeTransportFactory,
} from "./realtime.ts";

interface MockRealtimeTransport extends RealtimeTransport {
  readonly connectOptions: RealtimeTransportConnectOptions;
  readonly sent: Array<Record<string, unknown>>;
  readonly closedCodes: Array<{ code?: number | undefined; reason?: string | undefined }>;
  receive(payload: Record<string, unknown>): void;
  fail(error: Error): void;
  simulateServerClose(code?: number, reason?: string): void;
}

function createMockTransportFactory(): {
  factory: RealtimeTransportFactory;
  getLast: () => MockRealtimeTransport;
} {
  let last: MockRealtimeTransport | null = null;

  const factory: RealtimeTransportFactory = async (options) => {
    let state: RealtimeTransport["readyState"] = "open";
    const openHandlers = new Set<() => void>();
    const messageHandlers = new Set<(data: string | Uint8Array) => void>();
    const errorHandlers = new Set<(error: Error) => void>();
    const closeHandlers = new Set<(info: { code: number; reason: string }) => void>();
    const sent: Array<Record<string, unknown>> = [];
    const closedCodes: Array<{ code?: number | undefined; reason?: string | undefined }> = [];

    const transport: MockRealtimeTransport = {
      connectOptions: options,
      sent,
      closedCodes,
      get readyState() {
        return state;
      },
      send(data) {
        const text = typeof data === "string" ? data : new TextDecoder().decode(data);
        sent.push(JSON.parse(text) as Record<string, unknown>);
      },
      close(code, reason) {
        state = "closed";
        closedCodes.push({ code, reason });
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
      receive(payload) {
        const wire = JSON.stringify(payload);
        for (const h of messageHandlers) h(wire);
      },
      fail(error) {
        for (const h of errorHandlers) h(error);
      },
      simulateServerClose(code = 1000, reason = "server_close") {
        state = "closed";
        for (const h of closeHandlers) h({ code, reason });
      },
    };

    last = transport;
    return transport;
  };

  return {
    factory,
    getLast() {
      if (!last) throw new Error("No mock transport created yet");
      return last;
    },
  };
}

const SAMPLE_ANCHOR: ComputerFrameAnchor = {
  frameSeq: 42,
  captureTsUs: 1_760_000_000_123_456,
  geometryEpoch: 7,
  displayId: 1,
  cursorNx: 0.45,
  cursorNy: 0.55,
};

describe("RealtimeSessionAdapter & Provider Adapters (#T15 / #T16)", () => {
  it("registers and instantiates all three realtime adapters", () => {
    expect(listRealtimeAdapterKinds()).toEqual(["gemini_live", "openai_realtime", "open_vlm"]);
    expect(createRealtimeAdapter("gemini_live")).toBeInstanceOf(GeminiLiveAdapter);
    expect(createRealtimeAdapter("openai_realtime")).toBeInstanceOf(OpenAiRealtimeAdapter);
    expect(createRealtimeAdapter("open_vlm")).toBeInstanceOf(OpenStreamingVlmAdapter);
  });

  it("GeminiLiveAdapter: setup handshake, video/audio streaming, tool call + response, server & client interrupts", async () => {
    const mock = createMockTransportFactory();
    const adapter = createRealtimeAdapter("gemini_live");

    const session = await adapter.connect({
      provider: "gemini_live",
      model: "gemini-2.5-flash-native-audio",
      apiKey: "AIza-test-key",
      systemInstruction: "You are a live desktop guide.",
      voice: "Aoede",
      tools: [COMPUTER_ACTION_TOOL_DEFINITION],
      transportFactory: mock.factory,
    });

    const transport = mock.getLast();
    expect(transport.connectOptions.url).toContain("BidiGenerateContent");
    expect(transport.connectOptions.url).toContain("key=AIza-test-key");

    // 1. Setup handshake frame
    expect(transport.sent[0]).toMatchObject({
      setup: {
        model: "models/gemini-2.5-flash-native-audio",
        generationConfig: {
          responseModalities: ["AUDIO", "TEXT"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Aoede" } } },
        },
        systemInstruction: { parts: [{ text: "You are a live desktop guide." }] },
      },
    });
    const toolsSetup = (
      transport.sent[0]?.setup as { tools?: Array<{ functionDeclarations?: Array<{ name: string }> }> }
    )?.tools;
    expect(toolsSetup?.[0]?.functionDeclarations?.[0]?.name).toBe("computer_action");

    const received: RealtimeOutputEvent[] = [];
    session.onEvent((ev) => received.push(ev));

    // Server setupComplete -> connected
    transport.receive({ setupComplete: {} });
    expect(received.at(-1)).toMatchObject({
      type: "connected",
      provider: "gemini_live",
      model: "gemini-2.5-flash-native-audio",
    });

    // 2. Push video frame + audio chunk + steering text
    await session.sendVideoFrame({
      dataBase64: "AAAA",
      mimeType: "image/jpeg",
      width: 1024,
      height: 640,
      anchor: SAMPLE_ANCHOR,
    });
    await session.sendAudioChunk({
      pcm16Base64: "BBBB",
      sampleRateHz: 16_000,
      channels: 1,
    });
    await session.sendText("Highlight the Save button.");

    expect(transport.sent[1]).toEqual({
      realtimeInput: { mediaChunks: [{ mimeType: "image/jpeg", data: "AAAA" }] },
    });
    expect(transport.sent[2]).toEqual({
      realtimeInput: { mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: "BBBB" }] },
    });
    expect(transport.sent[3]).toEqual({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: "Highlight the Save button." }] }],
        turnComplete: true,
      },
    });

    // 3. Server audio + transcript + toolCall -> toolResponse round-trip
    transport.receive({
      serverContent: {
        modelTurn: {
          parts: [
            { text: "Clicking Save now." },
            { inlineData: { mimeType: "audio/pcm;rate=24000", data: "QVVESU8=" } },
          ],
        },
      },
    });
    transport.receive({
      toolCall: {
        functionCalls: [
          { id: "gc_1", name: "computer_action", args: { action: "click", nx: 0.5, ny: 0.4, observedFrameSeq: 42 } },
        ],
      },
    });

    expect(received.some((e) => e.type === "transcript_delta" && e.delta === "Clicking Save now.")).toBe(true);
    expect(
      received.some((e) => e.type === "audio_delta" && e.pcm16Base64 === "QVVESU8=" && e.sampleRateHz === 24000),
    ).toBe(true);
    const actionEvents = received.filter((e) => e.type === "action");
    expect(actionEvents).toEqual([
      { type: "action", phase: "begin", callId: "gc_1", toolName: "computer_action" },
      {
        type: "action",
        phase: "ready",
        callId: "gc_1",
        toolName: "computer_action",
        args: { action: "click", nx: 0.5, ny: 0.4, observedFrameSeq: 42 },
      },
    ]);

    // Send tool result + updated frame
    await session.sendToolResult({
      callId: "gc_1",
      toolName: "computer_action",
      output: { ok: true, frameSeq: 43 },
      frame: { dataBase64: "Q0ND", mimeType: "image/jpeg", width: 1024, height: 640 },
    });
    expect(transport.sent[4]).toEqual({
      toolResponse: {
        functionResponses: [{ id: "gc_1", name: "computer_action", response: { output: { ok: true, frameSeq: 43 } } }],
      },
    });
    expect(transport.sent[5]).toEqual({
      realtimeInput: { mediaChunks: [{ mimeType: "image/jpeg", data: "Q0ND" }] },
    });

    // 4. Server toolCallCancellation + native serverContent.interrupted + client interrupts
    transport.receive({
      toolCall: { functionCalls: [{ id: "gc_2", name: "computer_action", args: { action: "type", text: "hi" } }] },
    });
    transport.receive({ toolCallCancellation: { ids: ["gc_2"] } });
    expect(received.at(-1)).toEqual({
      type: "action",
      phase: "cancelled",
      callId: "gc_2",
      toolName: "computer_action",
      reason: "server_cancelled",
    });

    transport.receive({
      toolCall: {
        functionCalls: [{ id: "gc_3", name: "computer_action", args: { action: "click", nx: 0.1, ny: 0.1 } }],
      },
    });
    transport.receive({ serverContent: { interrupted: true } });
    expect(received.slice(-2)).toEqual([
      { type: "action", phase: "cancelled", callId: "gc_3", toolName: "computer_action", reason: "barge_in" },
      { type: "interrupted", reason: "barge_in", source: "server" },
    ]);

    // Client barge_in / physical_preempt / emergency_stop
    transport.receive({
      toolCall: {
        functionCalls: [{ id: "gc_4", name: "computer_action", args: { action: "click", nx: 0.2, ny: 0.2 } }],
      },
    });
    await session.interrupt("physical_preempt");
    expect(received.slice(-2)).toEqual([
      { type: "action", phase: "cancelled", callId: "gc_4", toolName: "computer_action", reason: "physical_preempt" },
      { type: "interrupted", reason: "physical_preempt", source: "client" },
    ]);
    await session.interrupt("barge_in");
    expect(transport.sent.at(-1)).toEqual({ realtimeInput: { activityStart: {} } });
    await session.interrupt("emergency_stop");
    expect(received.at(-1)).toEqual({ type: "interrupted", reason: "emergency_stop", source: "client" });

    transport.receive({
      serverContent: { turnComplete: true },
      usageMetadata: { promptTokenCount: 20, responseTokenCount: 10 },
    });
    expect(received.at(-1)).toEqual({
      type: "turn_complete",
      usage: { inputTokens: 20, outputTokens: 10 },
    });

    await session.close();
    expect(session.state).toBe("closed");
  });

  it("OpenAiRealtimeAdapter: session.update, incremental begin/delta/ready/cancelled tool calls, barge_in/preempt/emergency_stop", async () => {
    const mock = createMockTransportFactory();
    const adapter = createRealtimeAdapter("openai_realtime");

    const session = await adapter.connect({
      provider: "openai_realtime",
      model: "gpt-realtime",
      apiKey: "sk-oai-test",
      systemInstruction: "Assist with desktop UI live.",
      voice: "verse",
      tools: [COMPUTER_ACTION_TOOL_DEFINITION],
      transportFactory: mock.factory,
    });

    const transport = mock.getLast();
    expect(transport.connectOptions.url).toBe("wss://api.openai.com/v1/realtime?model=gpt-realtime");
    expect(transport.connectOptions.headers).toMatchObject({
      Authorization: "Bearer sk-oai-test",
    });

    // 1. Handshake session.update (OpenAI Realtime GA schema)
    expect(transport.sent[0]).toMatchObject({
      type: "session.update",
      session: {
        type: "realtime",
        output_modalities: ["audio"],
        instructions: "Assist with desktop UI live.",
        audio: {
          input: { format: { type: "audio/pcm", rate: 24_000 }, turn_detection: { type: "server_vad" } },
          output: { format: { type: "audio/pcm", rate: 24_000 }, voice: "verse" },
        },
        tool_choice: "auto",
      },
    });

    const events: RealtimeOutputEvent[] = [];
    session.onEvent((ev) => events.push(ev));

    transport.receive({ type: "session.created", session: { id: "sess_oai_99" } });
    expect(events[0]).toEqual({
      type: "connected",
      sessionId: "sess_oai_99",
      provider: "openai_realtime",
      model: "gpt-realtime",
    });

    // 2. Push video frame + audio chunk
    await session.sendVideoFrame({
      dataBase64: "SU1H",
      mimeType: "image/jpeg",
      width: 1024,
      height: 640,
      anchor: SAMPLE_ANCHOR,
    });
    await session.sendAudioChunk({ pcm16Base64: "UENN", sampleRateHz: 24_000, channels: 1 });

    expect(transport.sent[1]).toMatchObject({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [{ type: "input_image", image_url: "data:image/jpeg;base64,SU1H" }, { type: "input_text" }],
      },
    });
    expect(transport.sent[2]).toEqual({ type: "input_audio_buffer.append", audio: "UENN" });

    // 3. Incremental function calling: begin -> delta -> delta -> ready
    transport.receive({
      type: "response.output_item.added",
      item: { type: "function_call", call_id: "call_oai_1", name: "computer_action" },
    });
    transport.receive({
      type: "response.function_call_arguments.delta",
      call_id: "call_oai_1",
      delta: '{"action":"click",',
    });
    transport.receive({
      type: "response.function_call_arguments.delta",
      call_id: "call_oai_1",
      delta: '"nx":0.6,"ny":0.3}',
    });
    transport.receive({
      type: "response.function_call_arguments.done",
      call_id: "call_oai_1",
      name: "computer_action",
      arguments: '{"action":"click","nx":0.6,"ny":0.3}',
    });

    const actionSeq = events.filter((e) => e.type === "action");
    expect(actionSeq).toEqual([
      { type: "action", phase: "begin", callId: "call_oai_1", toolName: "computer_action" },
      {
        type: "action",
        phase: "delta",
        callId: "call_oai_1",
        toolName: "computer_action",
        partialArgs: '{"action":"click",',
      },
      {
        type: "action",
        phase: "delta",
        callId: "call_oai_1",
        toolName: "computer_action",
        partialArgs: '"nx":0.6,"ny":0.3}',
      },
      {
        type: "action",
        phase: "ready",
        callId: "call_oai_1",
        toolName: "computer_action",
        args: { action: "click", nx: 0.6, ny: 0.3 },
      },
    ]);

    // Tool result round-trip sends function_call_output + response.create
    await session.sendToolResult({
      callId: "call_oai_1",
      toolName: "computer_action",
      output: { ok: true, frameSeq: 43 },
    });
    expect(transport.sent[3]).toEqual({
      type: "conversation.item.create",
      item: {
        type: "function_call_output",
        call_id: "call_oai_1",
        output: JSON.stringify({ ok: true, frameSeq: 43 }),
      },
    });
    expect(transport.sent[4]).toEqual({ type: "response.create" });

    // 4. Interruption mid-function-call emits action(cancelled) + response.cancel + input_audio_buffer.clear
    transport.receive({
      type: "response.output_item.added",
      item: { type: "function_call", call_id: "call_oai_2", name: "computer_action" },
    });
    transport.receive({
      type: "response.function_call_arguments.delta",
      call_id: "call_oai_2",
      delta: '{"action":"drag"',
    });
    await session.interrupt("emergency_stop");

    expect(transport.sent.slice(-2)).toEqual([{ type: "response.cancel" }, { type: "input_audio_buffer.clear" }]);
    expect(events.slice(-2)).toEqual([
      {
        type: "action",
        phase: "cancelled",
        callId: "call_oai_2",
        toolName: "computer_action",
        reason: "emergency_stop",
      },
      { type: "interrupted", reason: "emergency_stop", source: "client" },
    ]);

    // Server VAD speech_started barge-in
    transport.receive({ type: "input_audio_buffer.speech_started" });
    expect(events.at(-1)).toEqual({ type: "interrupted", reason: "barge_in", source: "server" });

    // Audio, transcript, and turn_complete with usage
    transport.receive({ type: "response.audio.delta", delta: "QUJD" });
    transport.receive({ type: "response.audio_transcript.delta", delta: "Done." });
    transport.receive({
      type: "response.done",
      response: { status: "completed", usage: { input_tokens: 40, output_tokens: 15, total_tokens: 55 } },
    });
    expect(events.slice(-3)).toEqual([
      { type: "audio_delta", pcm16Base64: "QUJD", sampleRateHz: 24_000, channels: 1, mimeType: "audio/pcm;rate=24000" },
      { type: "transcript_delta", role: "assistant", delta: "Done." },
      { type: "turn_complete", usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 } },
    ]);

    await session.close();
  });

  it("OpenStreamingVlmAdapter: open JSON-over-WS protocol for Qwen-Omni / UI-TARS with async iterable events", async () => {
    const mock = createMockTransportFactory();
    const adapter = createRealtimeAdapter("open_vlm");

    const session = await adapter.connect({
      provider: "open_vlm",
      model: "qwen2.5-omni-7b",
      endpointUrl: "ws://127.0.0.1:9090/v1/realtime",
      apiKey: "vlm-local-key",
      systemInstruction: "Guide the user in real time.",
      tools: [COMPUTER_ACTION_TOOL_DEFINITION],
      transportFactory: mock.factory,
    });

    const transport = mock.getLast();
    expect(transport.connectOptions.url).toBe("ws://127.0.0.1:9090/v1/realtime");
    expect(transport.connectOptions.headers).toEqual({ Authorization: "Bearer vlm-local-key" });
    expect(transport.sent[0]).toMatchObject({
      type: "session_init",
      model: "qwen2.5-omni-7b",
      system_instruction: "Guide the user in real time.",
    });

    // Consume events via AsyncIterable (`for await`)
    const streamed: RealtimeOutputEvent[] = [];
    const readerDone = (async () => {
      for await (const ev of session.events()) {
        streamed.push(ev);
      }
    })();

    transport.receive({ type: "session_ready", session_id: "vlm_sess_1" });

    await session.sendVideoFrame({
      dataBase64: "VkxN",
      mimeType: "image/webp",
      width: 1024,
      height: 576,
      anchor: SAMPLE_ANCHOR,
    });
    await session.sendAudioChunk({
      opusBase64: "T1BVUw==",
      sampleRateHz: 16_000,
      channels: 1,
      timestampMs: 1200,
    });

    expect(transport.sent[1]).toEqual({
      type: "video_frame",
      data_base64: "VkxN",
      mime_type: "image/webp",
      width: 1024,
      height: 576,
      anchor: SAMPLE_ANCHOR,
    });
    expect(transport.sent[2]).toEqual({
      type: "audio_chunk",
      opus_base64: "T1BVUw==",
      sample_rate_hz: 16_000,
      channels: 1,
      timestamp_ms: 1200,
    });

    // Incremental action lifecycle: begin -> delta -> ready + tool_result with inline frame
    transport.receive({ type: "action_begin", call_id: "v_1", tool_name: "computer_action" });
    transport.receive({ type: "action_delta", call_id: "v_1", partial_args: '{"action":"annotate",' });
    transport.receive({
      type: "action_ready",
      call_id: "v_1",
      tool_name: "computer_action",
      args: { action: "annotate", annotations: [{ id: "g1", kind: "circle", nx: 0.3, ny: 0.4 }] },
    });

    await session.sendToolResult({
      callId: "v_1",
      toolName: "computer_action",
      output: { ok: true },
      frame: { dataBase64: "TkVYVA==", mimeType: "image/jpeg", width: 1024, height: 576 },
    });
    expect(transport.sent[3]).toMatchObject({
      type: "tool_result",
      call_id: "v_1",
      tool_name: "computer_action",
      output: { ok: true },
      is_error: false,
      frame: { data_base64: "TkVYVA==", mime_type: "image/jpeg", width: 1024, height: 576 },
    });

    // Server action_cancelled + client physical_preempt interrupt
    transport.receive({ type: "action_begin", call_id: "v_2", tool_name: "computer_action" });
    transport.receive({ type: "action_cancelled", call_id: "v_2", reason: "stale_frame" });
    transport.receive({ type: "action_begin", call_id: "v_3", tool_name: "computer_action" });
    await session.interrupt("physical_preempt");

    expect(transport.sent[4]).toEqual({ type: "interrupt", reason: "physical_preempt" });

    transport.receive({ type: "turn_complete", usage: { input_tokens: 12, output_tokens: 8 } });
    await session.close("done");
    await readerDone;

    expect(streamed[0]).toEqual({
      type: "connected",
      sessionId: "vlm_sess_1",
      provider: "open_vlm",
      model: "qwen2.5-omni-7b",
    });
    expect(streamed.filter((e) => e.type === "action")).toEqual([
      { type: "action", phase: "begin", callId: "v_1", toolName: "computer_action" },
      {
        type: "action",
        phase: "delta",
        callId: "v_1",
        toolName: "computer_action",
        partialArgs: '{"action":"annotate",',
      },
      {
        type: "action",
        phase: "ready",
        callId: "v_1",
        toolName: "computer_action",
        args: { action: "annotate", annotations: [{ id: "g1", kind: "circle", nx: 0.3, ny: 0.4 }] },
      },
      { type: "action", phase: "begin", callId: "v_2", toolName: "computer_action" },
      { type: "action", phase: "cancelled", callId: "v_2", toolName: "computer_action", reason: "stale_frame" },
      { type: "action", phase: "begin", callId: "v_3", toolName: "computer_action" },
      { type: "action", phase: "cancelled", callId: "v_3", toolName: "computer_action", reason: "physical_preempt" },
    ]);
    expect(streamed.some((e) => e.type === "interrupted" && e.reason === "physical_preempt")).toBe(true);
    expect(streamed.at(-1)).toEqual({ type: "closed", code: 1000, reason: "done" });
  });

  it("negotiateLiveCapability selects native_realtime_stream when supported and degrades cleanly to standard_live_fallback otherwise", () => {
    // Standard non-realtime executor (e.g. built-in SSE engine or CLI adapter) -> graceful fallback
    const std = negotiateLiveCapability(engineCapabilities);
    expect(std).toEqual({
      mode: "standard_live_fallback",
      provider: null,
      reason: "executor_lacks_native_realtime_stream",
      supportsInlineVision: true,
      supportsSteer: true,
      supportsCancel: true,
    });

    // Realtime-capable executor picks preferred provider when available
    const native = negotiateLiveCapability(
      { ...engineCapabilities, realtimeStream: true, realtimeProviders: ["gemini_live", "openai_realtime"] },
      { preferredProvider: "openai_realtime", availableProviders: ["gemini_live", "openai_realtime"] },
    );
    expect(native).toEqual({
      mode: "native_realtime_stream",
      provider: "openai_realtime",
      reason: "native_realtime_supported",
      supportsInlineVision: true,
      supportsSteer: true,
      supportsCancel: true,
    });

    // Policy gate (`allowRealtimeModelDirect: false`) forces fallback even when executor supports realtime
    const gated = negotiateLiveCapability(
      { ...engineCapabilities, realtimeStream: true, realtimeProviders: ["gemini_live"] },
      { allowRealtimeModelDirect: false },
    );
    expect(gated.mode).toBe("standard_live_fallback");
    expect(gated.provider).toBeNull();
    expect(gated.reason).toBe("realtime_direct_disabled_by_policy");

    // Non-overlapping available providers degrades gracefully
    const mismatch = negotiateLiveCapability(
      { realtimeStream: true, realtimeProviders: ["gemini_live"] },
      { availableProviders: ["open_vlm"] },
    );
    expect(mismatch.mode).toBe("standard_live_fallback");
    expect(mismatch.provider).toBeNull();

    // Null/undefined capabilities degrade safely
    expect(negotiateLiveCapability(null).mode).toBe("standard_live_fallback");
  });
});
