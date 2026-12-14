import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatHostError, HostHealthRegistry, installProcessGuards } from "./runtime/resilience.ts";
import { openDb } from "./storage/db.ts";
import { safeParseStoredJson, safeParseStoredRow, safeParseStoredRows } from "./storage/safe-json.ts";
import { runMaintenanceCheckpoint } from "./storage/wal-checkpoints.ts";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) {
    cleanups.pop()?.();
  }
});

function makeRng(seed: number) {
  let state = seed >>> 0;
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min: number, max: number): number {
      return Math.floor(this.next() * (max - min + 1)) + min;
    },
    pick<T>(items: readonly T[]): T {
      return items[this.int(0, items.length - 1)]!;
    },
    bool(p = 0.5): boolean {
      return this.next() < p;
    },
  };
}

describe("Seeded property and fault-injection invariants for @ramulus/host resilience", () => {
  it("safeParseStoredJson/Row/Rows isolate arbitrary corrupted JSON and resist prototype pollution over 500 inputs", () => {
    const rng = makeRng(0xbeef0001);
    const fragments = [
      "",
      "{",
      "}",
      "[",
      '"unterminated',
      "null",
      "true",
      "12345",
      "[]",
      '{"id":"ok","n":1}',
      '{"__proto__":{"polluted":true},"id":"proto"}',
      '{"constructor":{"prototype":{"polluted":true}},"id":"ctor"}',
      '{"nested":{"a":',
      "\0\x01\x02broken",
      "undefined",
      "NaN",
    ];

    const reported: Array<{ table: string; detail: string }> = [];
    const report = (table: string, detail: string) => reported.push({ table, detail });

    const rows: Array<{ data: string }> = [];
    let expectedValid = 0;
    for (let i = 0; i < 500; i++) {
      let raw: string;
      if (rng.bool(0.35)) {
        raw = JSON.stringify({ id: `row-${i}`, value: i });
        expectedValid += 1;
      } else {
        const base = rng.pick(fragments);
        raw = rng.bool(0.5) ? base.slice(0, rng.int(0, base.length)) : `${base}${rng.pick(fragments)}`;
      }
      rows.push({ data: raw });

      // Never throws on any input
      const single = safeParseStoredJson(raw, "fuzz_table", report);
      expect(() => safeParseStoredRow<{ id: string }>({ data: raw }, "fuzz_table", report)).not.toThrow();
      if (single === null) {
        // Null JSON or parse error
      }
    }

    const parsed = safeParseStoredRows<{ id: string }>(rows, "fuzz_batch", report);
    expect(parsed.length).toBeGreaterThanOrEqual(expectedValid);
    // Prototype must never be polluted
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(reported.length).toBeGreaterThan(0);
  });

  it("HostHealthRegistry maintains bounded cardinality, accurate counts, and valid Doctor checks across 1,500 randomized ops", () => {
    const rng = makeRng(0xbeef0002);
    let clock = 10_000;
    const health = new HostHealthRegistry({ now: () => clock });
    const subsystems = ["storage", "fts", "snapshot", "transport", "maintenance", "process", "companion"] as const;

    for (let i = 0; i < 1500; i++) {
      clock += rng.int(1, 500);
      const sub = rng.pick(subsystems);
      const code = `fault_${rng.int(0, 90)}`;
      if (rng.bool(0.12)) {
        health.resolve(sub, code);
      } else {
        health.record({
          subsystem: sub,
          code,
          severity: rng.bool(0.3) ? "error" : "warn",
          repaired: rng.bool(0.4),
          detail: `detail-${i}-${"x".repeat(rng.int(0, 320))}`,
          silent: true,
        });
      }

      const issues = health.issues();
      // Hard bound MAX_ISSUES = 64
      expect(issues.length).toBeLessThanOrEqual(64);
      // Every detail is strictly bounded <= 240 chars and count >= 1
      for (const issue of issues) {
        expect(issue.detail.length).toBeLessThanOrEqual(240);
        expect(issue.count).toBeGreaterThanOrEqual(1);
      }
      // Doctor output is always well-formed
      const checks = health.toDoctorChecks();
      expect(checks.length).toBeGreaterThanOrEqual(1);
      expect(checks.length).toBeLessThanOrEqual(2);
      for (const chk of checks) {
        expect((chk.detail ?? "").length).toBeLessThanOrEqual(400);
        expect(["ok", "warn", "error"]).toContain(chk.status);
      }
    }
  });

  it("installProcessGuards triggers immediate fatal on OOM rejection/exception and resets storm counter after window slides", () => {
    let clock = 100_000;
    const health = new HostHealthRegistry({ now: () => clock });
    const fatalEvents: string[] = [];
    const uninstall = installProcessGuards({
      health,
      maxUncaughtInWindow: 3,
      stormWindowMs: 5_000,
      now: () => clock,
      onFatal: (reason) => fatalEvents.push(reason),
    });
    cleanups.push(uninstall);

    const emitProcess = process.emit.bind(process) as (event: string, ...args: unknown[]) => boolean;

    // 2 exceptions, then advance clock past stormWindowMs -> should NOT trigger storm on the 3rd!
    emitProcess("uncaughtException", new Error("fault-1"), "uncaughtException");
    clock += 1_000;
    emitProcess("uncaughtException", new Error("fault-2"), "uncaughtException");
    clock += 6_000; // Both fault-1 and fault-2 have aged out of the 5s window!
    emitProcess("uncaughtException", new Error("fault-3"), "uncaughtException");
    expect(fatalEvents).toHaveLength(0);

    // OOM rejection MUST trigger immediate fatal shutdown (never swallowed).
    const oom = Object.assign(new Error("JavaScript heap out of memory"), { code: "ERR_OUT_OF_MEMORY" });
    emitProcess("unhandledRejection", oom, Promise.resolve());
    expect(fatalEvents).toHaveLength(1);
    expect(fatalEvents[0]).toMatch(/fatal unhandledRejection/i);

    // formatHostError handles non-Error values and clamps huge messages to single-line <= 240 chars.
    const formatted = formatHostError(`line1\n\tline2 ${"z".repeat(500)}`);
    expect(formatted.length).toBeLessThanOrEqual(240);
    expect(formatted).not.toContain("\n");
  });

  it("runMaintenanceCheckpoint uses PASSIVE below threshold and escalates to TRUNCATE at or above threshold", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-wal-maint-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "host.db");
    const db = openDb(dbPath);
    cleanups.push(() => db.close());

    // Disable autocheckpoint temporarily and write enough WAL frames to produce a non-empty -wal file.
    db.pragma("wal_autocheckpoint = 0");
    const stmt = db.prepare("INSERT INTO events (data) VALUES (?)");
    const payload = JSON.stringify({ type: "test.wal", blob: "w".repeat(4096) });
    const insertMany = db.transaction(() => {
      for (let i = 0; i < 40; i++) stmt.run(payload);
    });
    insertMany();

    // Below huge threshold -> passive mode
    const passiveRes = runMaintenanceCheckpoint(db, dbPath, 100 * 1024 * 1024);
    expect(passiveRes.mode).toBe("passive");
    expect(passiveRes.walBytesBefore).toBeGreaterThan(0);

    // Write another batch so -wal is non-zero, then trigger truncate escalation with low threshold
    insertMany();
    const truncateRes = runMaintenanceCheckpoint(db, dbPath, 1024);
    expect(truncateRes.mode).toBe("truncate");
    expect(truncateRes.walBytesBefore).toBeGreaterThanOrEqual(1024);

    // Non-existent file / :memory: safely defaults to passive without throwing
    writeFileSync(join(dir, "dummy"), "ok");
    expect(runMaintenanceCheckpoint(db, ":memory:").mode).toBe("passive");
  });
});
