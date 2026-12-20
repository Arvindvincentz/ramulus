import { afterEach, describe, expect, it } from "vitest";
import { clientPerfEnd, clientPerfStart, configureClientPerfInstrumentation } from "./perf-instrumentation.ts";

describe("client performance instrumentation", () => {
  afterEach(() => configureClientPerfInstrumentation());

  it("is allocation-free when no sink is configured", () => {
    expect(clientPerfStart()).toBeNull();
  });

  it("emits only aggregate, non-sensitive samples when enabled", () => {
    const samples: unknown[] = [];
    configureClientPerfInstrumentation({ sink: (sample) => samples.push(sample) });
    const started = clientPerfStart();
    clientPerfEnd("store.publish", started, { count: 4, changed: 1, profile: "local" });
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ stage: "store.publish", count: 4, changed: 1, profile: "local" });
    expect(Object.keys(samples[0] as object).sort()).toEqual([
      "changed",
      "count",
      "durationMs",
      "flags",
      "profile",
      "stage",
    ]);
  });

  it("honors a disabled sample rate", () => {
    const samples: unknown[] = [];
    configureClientPerfInstrumentation({ sink: (sample) => samples.push(sample), sampleRate: 0 });
    clientPerfEnd("sse.decode", clientPerfStart(), { count: 1 });
    expect(samples).toEqual([]);
  });
});
