// Realtime multimodal session abstraction (`RealtimeSessionAdapter`) + provider adapter registry.
// Parallel to `streamProviderTurn` — zero breaking changes to existing SSE providers.
import { GeminiLiveAdapter } from "./realtime-gemini.ts";
import { OpenAiRealtimeAdapter } from "./realtime-openai.ts";
import { REALTIME_PROVIDER_KINDS, type RealtimeProviderKind, type RealtimeSessionAdapter } from "./realtime-shared.ts";
import { OpenStreamingVlmAdapter } from "./realtime-vlm.ts";

export { GeminiLiveAdapter } from "./realtime-gemini.ts";
export { OpenAiRealtimeAdapter } from "./realtime-openai.ts";
export {
  createWebSocketRealtimeTransport,
  isRealtimeProviderKind,
  type LiveCapabilityNegotiationMode,
  type LiveCapabilityNegotiationResult,
  type LiveExecutorCapabilityInput,
  type NegotiateLiveCapabilityOptions,
  negotiateLiveCapability,
  REALTIME_PROVIDER_KINDS,
  type RealtimeActionEvent,
  type RealtimeActionPhase,
  type RealtimeAudioChunk,
  RealtimeEventQueue,
  type RealtimeInterruptReason,
  type RealtimeOutputEvent,
  type RealtimeProviderKind,
  type RealtimeSession,
  type RealtimeSessionAdapter,
  type RealtimeSessionConfig,
  type RealtimeToolResultInput,
  type RealtimeTransport,
  type RealtimeTransportConnectOptions,
  type RealtimeTransportFactory,
  type RealtimeVideoFrame,
} from "./realtime-shared.ts";
export { OpenStreamingVlmAdapter } from "./realtime-vlm.ts";

const ADAPTER_FACTORIES: Record<RealtimeProviderKind, () => RealtimeSessionAdapter> = {
  gemini_live: () => new GeminiLiveAdapter(),
  openai_realtime: () => new OpenAiRealtimeAdapter(),
  open_vlm: () => new OpenStreamingVlmAdapter(),
};

/** List all built-in realtime multimodal provider kinds supported by `@ramulus/engine`. */
export function listRealtimeAdapterKinds(): readonly RealtimeProviderKind[] {
  return REALTIME_PROVIDER_KINDS;
}

/** Instantiate a `RealtimeSessionAdapter` by provider kind (`gemini_live`, `openai_realtime`, or `open_vlm`). */
export function createRealtimeAdapter(kind: RealtimeProviderKind): RealtimeSessionAdapter {
  const factory = ADAPTER_FACTORIES[kind];
  if (!factory) {
    throw new Error(`Unsupported realtime provider kind: ${String(kind)}`);
  }
  return factory();
}
