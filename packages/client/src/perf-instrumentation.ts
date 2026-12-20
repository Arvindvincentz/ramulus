/**
 * Opt-in, allocation-light performance samples for Client hot paths.
 *
 * The default path is a pair of cheap null checks. Callers must only provide
 * aggregate counts and non-sensitive identifiers. The sink is intentionally
 * process-local so traces cannot accidentally leave the current Host scope.
 */

import { type PerformanceFlags, resolvePerformanceFlags } from "@ramulus/core";

export type ClientPerfStage = "hostClient.request" | "sse.decode" | "store.publish" | "hostDirectory.projection";

export interface ClientPerfSample {
  stage: ClientPerfStage;
  durationMs: number;
  count?: number;
  changed?: number;
  profile?: string;
  flags?: PerformanceFlags;
}

export type ClientPerfSink = (sample: ClientPerfSample) => void;

let sink: ClientPerfSink | null = null;
let sampleRate = 1;
let flags: PerformanceFlags = resolvePerformanceFlags();

export function configureClientPerfInstrumentation(options?: {
  sink?: ClientPerfSink | null;
  sampleRate?: number;
  flags?: Partial<PerformanceFlags>;
}): void {
  sink = options?.sink ?? null;
  sampleRate = Math.min(1, Math.max(0, options?.sampleRate ?? 1));
  flags = resolvePerformanceFlags(options?.flags);
}

export function clientPerfStart(): number | null {
  return sink && sampleRate > 0 && (sampleRate >= 1 || Math.random() < sampleRate) ? performance.now() : null;
}

export function clientPerfEnd(
  stage: ClientPerfStage,
  startedAt: number | null,
  metadata?: Omit<ClientPerfSample, "stage" | "durationMs">,
): void {
  if (startedAt === null || !sink) return;
  try {
    sink({ stage, durationMs: Math.max(0, performance.now() - startedAt), ...metadata, flags });
  } catch {
    // Instrumentation must never affect Host or UI state publication.
  }
}
