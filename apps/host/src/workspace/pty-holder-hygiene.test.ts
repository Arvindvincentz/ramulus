// Subpath hygiene + repeatable terminal echo latency benchmark + wire payload budget regression guard.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeTerminalDataPacket, encodeTerminalInputPacket, encodeTerminalResizePacket } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { Terminals } from "./terminals.ts";

const WORKSPACE_DIR = dirname(fileURLToPath(import.meta.url));

function stripTypeOnlyImports(source: string): string {
  return source
    .replace(/^\s*import\s+type\s+[\s\S]*?from\s+["'][^"']+["'];?/gm, "")
    .replace(/^\s*export\s+type\s+[\s\S]*?from\s+["'][^"']+["'];?/gm, "");
}

describe("PTY Holder hygiene, terminal echo latency benchmark, and wire budgets", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("keeps pty-holder-daemon.ts and agent-holder-daemon.ts free of heavy Host/SQLite/Hono/@ramulus/core runtime imports", () => {
    for (const relPath of ["pty-holder-daemon.ts", "../agents/agent-holder-daemon.ts"]) {
      const src = readFileSync(join(WORKSPACE_DIR, relPath), "utf8");
      const runtimeSrc = stripTypeOnlyImports(src);
      expect(runtimeSrc).not.toMatch(/from\s+["']\.\/terminals\.ts["']/);
      expect(runtimeSrc).not.toMatch(/from\s+["']\.\.\/host\.ts["']/);
      expect(runtimeSrc).not.toMatch(/from\s+["']\.\.\/server\.ts["']/);
      expect(runtimeSrc).not.toMatch(/from\s+["']@ramulus\/core["']/);
      expect(runtimeSrc).not.toMatch(/from\s+["']hono/);
      expect(runtimeSrc).not.toMatch(/from\s+["']better-sqlite3["']/);
    }
  });

  it("meets binary wire framing budgets for terminal interactive packets", () => {
    // 1-byte keystroke must stay tiny (<= 2 bytes frame)
    expect(encodeTerminalInputPacket("a").byteLength).toBe(2);
    // Resize packet with claim flag must stay fixed 6 bytes
    expect(encodeTerminalResizePacket(120, 40, true).byteLength).toBe(6);
    // 4 KiB UTF-8 output packet has fixed 9-byte binary header (no JSON escape bloat)
    const ansiPayload = "\x1b[38;2;243;139;168m".repeat(200);
    const binaryPkt = encodeTerminalDataPacket(1024, ansiPayload);
    const jsonBytes = Buffer.byteLength(JSON.stringify({ type: "data", cursor: 1024, data: ansiPayload }), "utf8");
    expect(binaryPkt.byteLength).toBeLessThan(jsonBytes * 0.85);
  });

  it("keeps interactive PTY keystroke echo p95 latency within budget", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-term-bench-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const terminals = new Terminals();
    cleanups.push(() => terminals.closeAll());

    const info = await terminals.create("ws-bench", dir, { cols: 80, rows: 24 });
    // Start a minimal raw cat echo loop inside the PTY for deterministic round-trip echo timing.
    let readyResolve: (() => void) | null = null;
    let echoWaiter: { token: string; resolve: () => void } | null = null;
    let tail = "";

    const detach = terminals.attach(info.id, (msg) => {
      if (msg.type !== "data") return;
      tail = (tail + msg.data).slice(-256);
      if (readyResolve && tail.includes("BENCH_READY")) {
        const fn = readyResolve;
        readyResolve = null;
        fn();
      }
      if (echoWaiter && tail.includes(echoWaiter.token)) {
        const fn = echoWaiter.resolve;
        echoWaiter = null;
        fn();
      }
    });
    cleanups.push(detach);

    const ready = new Promise<void>((resolve) => {
      readyResolve = resolve;
    });
    terminals.write(info.id, "echo BENCH_READY && cat\r");
    await ready;

    const samples: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      const token = `E${i}_${Math.random().toString(36).slice(2, 6)}`;
      const t0 = performance.now();
      const done = new Promise<void>((resolve) => {
        echoWaiter = { token, resolve };
      });
      terminals.write(info.id, `${token}\r`);
      await done;
      samples.push(performance.now() - t0);
    }

    samples.sort((a, b) => a - b);
    const p50 = samples[Math.floor(samples.length * 0.5)] ?? 0;
    const p95 = samples[Math.floor(samples.length * 0.95)] ?? 0;
    // Generous CI ceiling (500ms) while pinning leading-edge 0ms coalescing behavior locally.
    expect(p50).toBeLessThan(250);
    expect(p95).toBeLessThan(500);
  }, 15_000);
});
