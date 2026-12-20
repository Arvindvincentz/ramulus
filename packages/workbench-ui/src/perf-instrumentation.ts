/** Opt-in Workbench hot-path samples. The default path performs no allocation. */

export type WorkbenchPerfStage = "buildEntries" | "threadFoot" | "threadUnits" | "markdownRender";

export interface WorkbenchPerfSample {
  stage: WorkbenchPerfStage;
  durationMs: number;
  count?: number;
  changed?: number;
}

export type WorkbenchPerfSink = (sample: WorkbenchPerfSample) => void;

let sink: WorkbenchPerfSink | null = null;
let sampleRate = 1;

export function configureWorkbenchPerfInstrumentation(options?: {
  sink?: WorkbenchPerfSink | null;
  sampleRate?: number;
}): void {
  sink = options?.sink ?? null;
  sampleRate = Math.min(1, Math.max(0, options?.sampleRate ?? 1));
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
    sink({ stage, durationMs: Math.max(0, performance.now() - startedAt), ...metadata });
  } catch {
    // Instrumentation is observational and cannot break rendering.
  }
}
