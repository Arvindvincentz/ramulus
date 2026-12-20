import { afterEach, expect, it } from "vitest";
import { configureHostPerfInstrumentation, hostPerfEnd, hostPerfStart } from "./perf-instrumentation.ts";

afterEach(() => configureHostPerfInstrumentation());

it("keeps Host transport instrumentation opt-in and aggregate-only", () => {
  const samples: unknown[] = [];
  configureHostPerfInstrumentation({ sink: (sample) => samples.push(sample) });
  hostPerfEnd("host.serialization", hostPerfStart(), { bytes: 12, count: 1 });
  expect(samples).toHaveLength(1);
  expect(samples[0]).toMatchObject({ stage: "host.serialization", bytes: 12, count: 1 });
  expect(Object.keys(samples[0] as object).sort()).toEqual(["bytes", "count", "durationMs", "flags", "stage"]);
});
