import { type PerformanceFlags, resolvePerformanceFlags } from "@ramulus/core";

/** Opt-in Workbench hot-path samples. The default path performs no allocation. */

export type WorkbenchPerfStage = "buildEntries" | "threadFoot" | "threadUnits" | "markdownRender" | "gpuFrame";

export interface WorkbenchPerfSample {
  stage: WorkbenchPerfStage;
  durationMs: number;
  count?: number;
  changed?: number;
  flags?: PerformanceFlags;
}

export type WorkbenchPerfSink = (sample: WorkbenchPerfSample) => void;

export function isWorkbenchPerformanceFlagEnabled(flag: keyof PerformanceFlags): boolean {
  return flags[flag];
}

let sink: WorkbenchPerfSink | null = null;
let sampleRate = 1;
let flags: PerformanceFlags = resolvePerformanceFlags();

export function configureWorkbenchPerfInstrumentation(options?: {
  sink?: WorkbenchPerfSink | null;
  sampleRate?: number;
  flags?: Partial<PerformanceFlags>;
}): void {
  sink = options?.sink ?? null;
  sampleRate = Math.min(1, Math.max(0, options?.sampleRate ?? 1));
  flags = resolvePerformanceFlags(options?.flags);
}

export function workbenchPerfStart(): number | null {
  return sink && sampleRate > 0 && (sampleRate >= 1 || Math.random() < sampleRate) ? performance.now() : null;
}

export function workbenchPerfEnd(
  stage: WorkbenchPerfStage,
  startedAt: number | null,
  metadata?: Omit<WorkbenchPerfSample, "stage" | "durationMs">,
): void {
  if (startedAt === null || !sink) return;
  try {
    sink({ stage, durationMs: Math.max(0, performance.now() - startedAt), ...metadata, flags });
  } catch {
    // Instrumentation is observational and cannot break rendering.
  }
}

/**
 * Samples browser frame cadence only while instrumentation is enabled. This is
 * a compositor-facing frame proxy, so GPU trace remains the authoritative
 * source for layer and raster attribution.
 */
export function startWorkbenchFrameSampler(): () => void {
  if (!sink || sampleRate <= 0 || typeof globalThis.requestAnimationFrame !== "function") return () => {};
  let active = true;
  let previous = performance.now();
  let raf = 0;
  const tick = (now: number) => {
    if (!active || !sink || sampleRate <= 0) {
      active = false;
      return;
    }
    if (sampleRate >= 1 || Math.random() < sampleRate) {
      workbenchPerfEnd("gpuFrame", previous, { count: 1, changed: Math.max(0, Math.round(now - previous)) });
    }
    previous = now;
    raf = globalThis.requestAnimationFrame(tick);
  };
  raf = globalThis.requestAnimationFrame(tick);
  return () => {
    active = false;
    if (typeof globalThis.cancelAnimationFrame === "function") globalThis.cancelAnimationFrame(raf);
  };
}
