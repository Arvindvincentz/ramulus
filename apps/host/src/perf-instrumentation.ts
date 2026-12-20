/** Opt-in Host transport samples. Values are aggregate and process-local. */

export type HostPerfStage = "host.publish" | "host.serialization" | "host.sse.push" | "host.replay" | "host.tool-card";

export interface HostPerfSample {
  stage: HostPerfStage;
  durationMs: number;
  bytes?: number;
  count?: number;
  cacheHit?: boolean;
}

let sink: ((sample: HostPerfSample) => void) | null = null;

export function configureHostPerfInstrumentation(next?: { sink?: ((sample: HostPerfSample) => void) | null }): void {
  sink = next?.sink ?? null;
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
    sink({ stage, durationMs: Math.max(0, performance.now() - startedAt), ...metadata });
  } catch {
    // Never allow diagnostics to affect an HTTP/SSE response.
  }
}
