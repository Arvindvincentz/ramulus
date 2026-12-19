import assert from "node:assert/strict";
import test from "node:test";
import { evaluate, measure, parseProcesses } from "./desktop-resources.mjs";

test("measures one-core CPU deltas and RSS across multiple helpers with spaces in their names", () => {
  const rows = parseProcesses(`
    41 20 Fri Dec 18 23:59:59 2026 1:02:03.50 1024 /Test Helper (Renderer)
    42 20 Sat Dec 19 00:01:00 2026 0:00.50 2048 /Test Helper (Renderer)
  `);
  const before = [...rows.values()];
  assert.equal(before[0].seconds, 3723.5);
  const after = before.map((row) => ({ ...row, seconds: row.seconds + 3 }));
  const metrics = measure({ renderer: after }, { renderer: before }, 5);
  assert.deepEqual(metrics.renderer, { count: 2, rssMiB: 3, cpuPct: 120 });
});

test("does not attribute CPU across gaps, process replacement or a changed renderer count", () => {
  const row = { identity: "41/before", rss: 100, seconds: 1 };
  const group = { renderer: [row] };
  assert.equal(measure(group, undefined, 5).renderer.cpuPct, null);
  assert.equal(measure(group, group, 0).renderer.cpuPct, null);
  assert.equal(measure(group, { renderer: [row, row] }, 5).renderer.cpuPct, null);
  assert.equal(measure(group, { renderer: [{ ...row, identity: "41/after" }] }, 5).renderer.cpuPct, null);
});

test("rejects incomplete coverage before evaluating CPU and RSS growth budgets", () => {
  const role = { meanCpuPct: 2, initialMiB: 1, lastMiB: 4, coveredSeconds: 90 };
  const totals = { renderer: role, main: role, host: role, gpu: role };
  assert.equal(evaluate(totals, 101, 1, 1), "insufficient coverage");
  assert.equal(evaluate(totals, 100, 7, 12), "CPU over budget");
  assert.equal(evaluate(totals, 100, 8, 11), "RSS growth over budget");
  assert.equal(evaluate(totals, 100, 8, 12), "deadline");
});
