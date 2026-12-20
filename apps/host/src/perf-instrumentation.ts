/** Opt-in Host transport samples. Values are aggregate and process-local. */

import { type PerformanceFlags, resolvePerformanceFlags } from "@ramulus/core";

export type HostPerfStage = "host.publish" | "host.serialization" | "host.sse.push" | "host.replay" | "host.tool-card";

export interface HostPerfSample {
  stage: HostPerfStage;
  durationMs: number;
  bytes?: number;
  count?: number;
  cacheHit?: boolean;
  flags?: PerformanceFlags;
}

let sink: ((sample: HostPerfSample) => void) | null = null;
let flags: PerformanceFlags = resolvePerformanceFlags();

export function configureHostPerfInstrumentation(next?: {
  sink?: ((sample: HostPerfSample) => void) | null;
  flags?: Partial<PerformanceFlags>;
}): void {
  sink = next?.sink ?? null;
  flags = resolvePerformanceFlags(next?.flags);
}

export function hostPerfStart(): number | null {
  return sink ? performance.now() : null;
}

export function hostPerfEnd(
  stage: HostPerfStage,
  startedAt: number | null,
  metadata?: Omit<HostPerfSample, "stage" | "durationMs">,
): void {
  if (startedAt === null || !sink) return;
  try {
    sink({ stage, durationMs: Math.max(0, performance.now() - startedAt), ...metadata, flags });
  } catch {
    // Never allow diagnostics to affect an HTTP/SSE response.
  }
}
