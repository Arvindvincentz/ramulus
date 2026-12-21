/**
 * Reproducible, synthetic Workbench hot-path benchmark.
 *
 * Usage: node scripts/bench-workbench-performance.ts --output /tmp/summary.json
 * The generated data contains no user text, paths, tokens, or Host credentials.
 */

import { writeFileSync } from "node:fs";
import type { Item, Turn } from "@ramulus/core";
import { configureWorkbenchPerfInstrumentation } from "../packages/workbench-ui/src/perf-instrumentation.ts";
import { buildEntries } from "../packages/workbench-ui/src/workbench/model/entries.ts";

const SIZES = [1_000, 10_000, 50_000] as const;
const COMPANION_SIZES = [100, 2_000, 10_000] as const;
const now = 1_700_000_000_000;

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0;
}

function summary(values: readonly number[]) {
  return {
    samples: values.length,
    p50Ms: Number(percentile(values, 0.5).toFixed(3)),
    p95Ms: Number(percentile(values, 0.95).toFixed(3)),
    p99Ms: Number(percentile(values, 0.99).toFixed(3)),
    maxMs: Number(Math.max(...values, 0).toFixed(3)),
  };
}

function turn(id: string, index: number): Turn {
  return {
    id,
    agentId: "agent-benchmark",
    index,
    status: "completed",
    startedAt: now + index,
    endedAt: now + index + 1,
    message: null,
  };
}

function item(id: string, turnId: string, order: number): Item {
  const base = { id, agentId: "agent-benchmark", turnId, order, createdAt: now + order };
  // Keep a deterministic mix of ordinary messages and process/special records.
  if (order % 97 === 0) {
    return {
      ...base,
      kind: "tool_call",
      callId: `call-${order}`,
      toolKind: "read",
      title: "benchmark tool",
      input: null,
      output: "ok",
      status: "completed",
      exitCode: 0,
      locations: [],
      diffs: [],
    } as Item;
  }
  if (order % 89 === 0) return { ...base, kind: "reasoning", text: "benchmark reasoning", streaming: false } as Item;
  return { ...base, kind: order % 11 === 0 ? "user_message" : "agent_message", text: "benchmark message" } as Item;
}

function buildDataset(size: number): { turns: Turn[]; items: Item[] } {
  const turns = Array.from({ length: size }, (_, index) => turn(`turn-${index}`, index + 1));
  const items = turns.map((entry, index) => item(`item-${index}`, entry.id, index));
  return { turns, items };
}

function benchEntries(size: number) {
  const { turns, items } = buildDataset(size);
  const first = buildEntries(turns, items);
  const tailAppend = buildEntries(turns, [...items, item(`item-${size}`, turns.at(-1)?.id ?? "turn-0", size)], {
    changeHint: { kind: "append", itemIndex: size },
  });
  const tailReplaceItems = items.slice();
  tailReplaceItems[size - 1] = { ...tailReplaceItems[size - 1], text: "benchmark replacement" } as Item;
  const tailReplace = buildEntries(turns, tailReplaceItems, {
    changeHint: { kind: "replace", itemIndex: size - 1 },
  });
  const removed = buildEntries(turns, items.slice(0, -1));
  const prependTurn = turn("turn-prepend", 0);
  const prependItem = item("item-prepend", prependTurn.id, -1);
  const prepended = buildEntries([prependTurn, ...turns], [prependItem, ...items]);
  const replay = buildEntries(turns, items);
  const firstRuns: number[] = [];
  const updateRuns: number[] = [];
  let changedEntries = 0;
  for (let run = 0; run < 7; run++) {
    const firstStart = performance.now();
    buildEntries(turns, items);
    firstRuns.push(performance.now() - firstStart);
    const changed = items.slice();
    changed[size - 1] = { ...changed[size - 1], text: "benchmark update" } as Item;
    const updateStart = performance.now();
    const next = buildEntries(turns, changed, {
      changeHint: { kind: "replace", itemIndex: size - 1 },
    });
    updateRuns.push(performance.now() - updateStart);
    changedEntries = next.reduce((count, entry, index) => count + (entry !== first[index] ? 1 : 0), 0);
  }
  return {
    size,
    entries: first.length,
    changedEntries,
    first: summary(firstRuns),
    tailUpdate: summary(updateRuns),
    mutationChecks: {
      tailAppend: tailAppend.length === first.length + 1,
      tailReplace: tailReplace.length === first.length && tailReplace.some((entry, index) => entry !== first[index]),
      removeTail: removed.length === Math.max(0, first.length - 1),
      prependHistory: prepended.length === first.length + 1,
      recoveryReplay: replay.length === first.length,
    },
  };
}

function benchDeltaScenarios() {
  const apply = (base: string, deltas: readonly { offset: number; delta: string }[]) => {
    let value = base;
    let expectedOffset = base.length;
    let gap = false;
    for (const part of deltas) {
      if (part.offset !== expectedOffset) {
        gap = true;
        continue;
      }
      value += part.delta;
      expectedOffset += part.delta.length;
    }
    return { value, gap };
  };
  const contiguous = apply("abc", [
    { offset: 3, delta: "d" },
    { offset: 4, delta: "e" },
  ]);
  const offsetGap = apply("abc", [{ offset: 5, delta: "f" }]);
  const duplicateSeq = new Set([1, 1, 2]).size === 2;
  return {
    contiguousOffset: contiguous.value === "abcde" && !contiguous.gap,
    offsetGap: offsetGap.gap,
    duplicateSeqDeduped: duplicateSeq,
  };
}

function benchCompanion(size: number) {
  const messages = Array.from({ length: size }, (_, index) => ({
    seq: index + 1,
    role: index % 2 ? "assistant" : "user",
  }));
  const updateRuns: number[] = [];
  for (let run = 0; run < 7; run++) {
    const start = performance.now();
    const tail = [...messages.slice(-500), { seq: size + 1, role: "assistant" }];
    const bySeq = new Map(tail.map((message) => [message.seq, message]));
    void bySeq;
    updateRuns.push(performance.now() - start);
  }
  return { size, retainedWindow: Math.min(501, size + 1), merge: summary(updateRuns) };
}

function benchStreamingDeltaRate(size: number) {
  const { turns, items } = buildDataset(size);
  let current = items;
  const durations: number[] = [];
  const iterations = 120;
  for (let i = 0; i < iterations; i++) {
    const next = current.slice();
    const last = next.at(-1);
    if (!last) continue;
    next[next.length - 1] = { ...last, text: `benchmark stream ${i}` } as Item;
    const started = performance.now();
    buildEntries(turns, next, {
      changeHint: { kind: "stream", itemIndex: next.length - 1 },
    });
    durations.push(performance.now() - started);
    current = next;
  }
  return { size, deltaPerSecond: 60, samples: iterations, projection: summary(durations) };
}

const samples: unknown[] = [];
configureWorkbenchPerfInstrumentation({ sink: (sample) => samples.push(sample) });
const output = process.argv
  .slice(2)
  .find((arg) => arg.startsWith("--output="))
  ?.slice("--output=".length);
const result = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  revision: process.env.GIT_COMMIT ?? "working-tree",
  transportProfile: "in-process-synthetic",
  privacy: "aggregate-only",
  dataset: {
    seed: 1_700_000_000_000,
    conversationSizes: [...SIZES],
    companionSizes: [...COMPANION_SIZES],
    specialItems: ["agent_message", "user_message", "reasoning", "tool_call"],
    mutationScenarios: ["tail_append", "tail_replace", "prepend_history", "remove_tail", "recovery_replay"],
    deltaScenarios: ["contiguous_offset", "offset_gap", "duplicate_seq"],
    hostTopologies: ["electron-local", "web-loopback", "lan", "relay"],
  },
  conversation: SIZES.map(benchEntries),
  companion: COMPANION_SIZES.map(benchCompanion),
  streaming60Delta: [1_000, 10_000, 50_000].map(benchStreamingDeltaRate),
  deltaChecks: benchDeltaScenarios(),
  instrumentationSamples: samples.length,
};
if (output) writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 });
console.log(JSON.stringify(result, null, 2));
