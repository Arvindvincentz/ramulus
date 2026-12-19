import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalHostControl } from "./client.ts";
import type { LocalHostOperation } from "./index.ts";
import { canonicalizeNodeExecutable } from "./node-path.ts";
import {
  closurePath,
  type Discovery,
  discoveryPath,
  type Journal,
  journalPath,
  processExists,
  pruneJournalOperations,
  readClosure,
  readJournal,
  readJson,
  rotateLogFileIfOversized,
  serviceDir,
} from "./private-state.ts";
import { acquireServiceLease } from "./runtime.ts";
import { removeTestDir, stopTestSupervisor } from "./testing/stop-supervisor.ts";

const entry = fileURLToPath(new URL("./testing/host.ts", import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function allocFreePort(): Promise<number> {
  const srv = createServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("Expected IPv4 address");
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return addr.port;
}

function makeTempHome(prefix: string): string {
  const home = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(async () => {
    await stopTestSupervisor(home);
    removeTestDir(home);
  });
  return home;
}

describe("Local Host service resilience and self-healing", () => {
  async function startManaged() {
    const home = makeTempHome("ramulus-recovery-");
    const control = createLocalHostControl(entry, {
      RAMULUS_HOME: home,
      RAMULUS_SKIP_SHELL_ENV: "1",
      VITEST: "true",
      RAMULUS_HOST_URL: `http://127.0.0.1:${await allocFreePort()}`,
      RAMULUS_HOST_CRASH_RETRY_BASE_MS: "300",
      npm_node_execpath: process.execPath,
    });
    const op = await control.bootstrap();
    await expect.poll(async () => (await control.operation(op!.id))?.outcome, { timeout: 8_000 }).toBe("complete");
    return { home, control, instance: (await control.status()).instance! };
  }

  it("ignores a reused PID after the supervisor lease is released and bootstraps once", {
    timeout: 15_000,
  }, async () => {
    const home = makeTempHome("ramulus-reused-pid-");
    const target = `http://127.0.0.1:${await allocFreePort()}`;
    const stale: Discovery = {
      pid: process.pid,
      target,
      token: "a".repeat(64),
      baseUrl: `http://127.0.0.1:${await allocFreePort()}`,
    };
    const lease = join(serviceDir(home), "supervisor.lease");
    const release = acquireServiceLease(lease, "test supervisor");
    writeFileSync(discoveryPath(home), JSON.stringify(stale));
    // Never let test teardown signal the unrelated live PID, even on regression.
    cleanups.push(() => {
      release();
      if (readJson<Discovery>(discoveryPath(home))?.pid === process.pid) rmSync(discoveryPath(home));
    });
    const control = createLocalHostControl(entry, {
      RAMULUS_HOME: home,
      RAMULUS_SKIP_SHELL_ENV: "1",
      VITEST: "true",
      RAMULUS_HOST_URL: target,
      npm_node_execpath: process.execPath,
    });
    await expect(control.status()).rejects.toThrow();
    release();
    expect((await control.status()).actions).toContain("start");
    expect(readJson<Discovery>(discoveryPath(home))).toEqual(stale);
    const op = await control.bootstrap();
    await expect.poll(async () => (await control.operation(op!.id))?.outcome, { timeout: 8_000 }).toBe("complete");
    expect((await control.status()).state).toBe("running");
    expect(readJson<Discovery>(discoveryPath(home))?.pid).not.toBe(process.pid);
    expect(readFileSync(join(home, "launches"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("keeps status authenticated with long multilingual titles and preserves exact activity counts", async () => {
    const { home, control } = await startManaged();
    const activeAgentSummaries = Array.from({ length: 12 }, (_, i) => ({
      id: `agent-${i}`,
      title: "工作".repeat(60),
      executor: "codex",
      state: "running",
    }));
    writeFileSync(
      join(home, "active-agents.json"),
      JSON.stringify({ activeAgents: 25, pendingAgents: 3, activeAgentSummaries }),
    );
    const { impact } = await control.review("restart");
    expect(impact).toMatchObject({ activeAgents: 25, pendingAgents: 3 });
    expect(impact.activeAgentSummaries?.[0]).toEqual(activeAgentSummaries[0]);
    const stop = await control.review("stop");
    writeFileSync(
      join(home, "active-agents.json"),
      JSON.stringify({ activeAgents: 25, pendingAgents: 3, busyJobs: 1 }),
    );
    await expect(control.apply(stop)).rejects.toThrow(/target/i);
  }, 15_000);

  it("recovers a crash during revalidation without applying a stale stop to the replacement", async () => {
    const { home, control, instance } = await startManaged();
    const stop = await control.review("stop");
    writeFileSync(join(home, "exit-on-observation"), instance.id);
    await expect(control.apply(stop)).rejects.toThrow(/target/i);
    // Recovery includes backoff, a fresh child process and an authenticated readiness check.
    await expect.poll(async () => (await control.status()).state, { timeout: 12_000 }).toBe("running");
    const after = await control.status();
    expect(after.instance?.id).not.toBe(instance.id);
    expect(after.instance?.hostId).toBe(instance.hostId);
    expect(after.startup).toBe("allowed");
  }, 25_000);

  it("rejects an unexpected Host identity on crash recovery", async () => {
    const { home, control, instance } = await startManaged();
    const gate = setInterval(() => {
      if (existsSync(join(home, "closing"))) writeFileSync(join(home, "closing"), "allow exit");
    }, 30);
    cleanups.push(() => clearInterval(gate));
    rmSync(join(home, "host/identity.json"));
    process.kill(instance.pid!, "SIGKILL");
    await expect
      .poll(() => readFileSync(join(home, "launches"), "utf8").trim().split("\n").length, { timeout: 6_000 })
      .toBe(2);
    await expect.poll(async () => (await control.status()).operation?.outcome, { timeout: 6_000 }).toBe("failed");
    expect((await control.status()).instance).toBeNull();
  }, 18_000);

  it("keeps an operator's deferred restart across a transient observation timeout", async () => {
    const { home, control, instance } = await startManaged();
    writeFileSync(join(home, "active-agents.json"), JSON.stringify({ activeAgents: 1 }));
    const queued = await control.deferRestart({ reason: "operator" });
    expect(queued.mode).toBe("deferred");
    const marker = join(home, "hang-observation");
    writeFileSync(marker, instance.id);
    expect((await control.status()).connection).toBe("unreachable");
    rmSync(marker);
    expect((await control.status()).deferredRestart?.id).toBe(queued.deferred!.id);
    await control.cancelDeferredRestart();
  }, 18_000);

  it("quarantines corrupt journal.json, ignores corrupt closure files, prunes settled operations, and rotates oversized logs", () => {
    const home = makeTempHome("ramulus-svc-state-");
    const dir = serviceDir(home);
    mkdirSync(join(dir, "closures"), { recursive: true });

    // 1. Corrupt journal.json is quarantined and replaced with a clean default journal.
    writeFileSync(journalPath(home), "{not-valid-json");
    const recovered = readJournal(home);
    expect(recovered).toEqual({
      suppressed: false,
      latest: null,
      operations: {},
      managed: null,
      terminalState: null,
    });
    const backups = readdirSync(dir).filter((name) => name.startsWith("journal.json.corrupt-"));
    expect(backups.length).toBe(1);

    // 2. Corrupt closure file returns null instead of throwing.
    const instId = "f98ab8bd-41b1-4b56-bf32-ad86138b5aea";
    writeFileSync(closurePath(home, instId), "{truncated");
    expect(
      readClosure(home, {
        id: instId,
        hostId: "07390a9d-1005-42a0-8687-a92ada573e7a",
        version: "0.0.1",
        pid: process.pid,
        startedAt: Date.now(),
        managed: true,
      }),
    ).toBeNull();

    // 3. pruneJournalOperations bounds settled history while keeping latest and unsettled receipts.
    const operations: Record<string, LocalHostOperation> = {};
    for (let i = 0; i < 65; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      operations[id] = {
        id,
        action: "start",
        createdAt: 1000 + i,
        updatedAt: 1000 + i,
        outcome: "complete",
        settled: true,
        steps: [{ action: "start", state: "ready", instanceId: null, message: null }],
      };
    }
    const unsettledId = "11111111-1111-4111-8111-111111111111";
    operations[unsettledId] = {
      id: unsettledId,
      action: "stop",
      createdAt: 500,
      updatedAt: 500,
      outcome: "unknown",
      settled: false,
      steps: [{ action: "stop", state: "unresolved", instanceId: null, message: null }],
    };
    const journal: Journal = {
      suppressed: false,
      latest: "00000000-0000-4000-8000-000000000000",
      operations,
      managed: null,
      terminalState: null,
    };
    pruneJournalOperations(journal, 10);
    expect(journal.operations[unsettledId]).toBeDefined();
    expect(journal.operations[journal.latest!]).toBeDefined();
    // 10 retained settled + latest (which was oldest) + 1 unsettled = 12 entries.
    expect(Object.keys(journal.operations).length).toBe(12);
    expect(journal.operations["00000000-0000-4000-8000-000000000064"]).toBeDefined();
    expect(journal.operations["00000000-0000-4000-8000-000000000001"]).toBeUndefined();

    // 4. Oversized log rotates to .1.
    const logPath = join(dir, "host.log");
    writeFileSync(logPath, "x".repeat(2048));
    rotateLogFileIfOversized(logPath, 1024);
    expect(existsSync(logPath)).toBe(false);
    expect(existsSync(`${logPath}.1`)).toBe(true);
    expect(readFileSync(`${logPath}.1`, "utf8").length).toBe(2048);

    // 5. processExists handles invalid PIDs and EPERM safely (EPERM means process exists under another owner).
    expect(processExists(0)).toBe(false);
    expect(processExists(-1)).toBe(false);
    expect(processExists(process.pid)).toBe(true);
    const killSpy = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      const err = new Error("Operation not permitted") as NodeJS.ErrnoException;
      err.code = "EPERM";
      throw err;
    });
    try {
      expect(processExists(12345)).toBe(true);
    } finally {
      killSpy.mockRestore();
    }
  });

  it("satisfies seeded fuzz invariants for readJournal, pruneJournalOperations, and canonicalizeNodeExecutable", () => {
    let state = 0xfeed1234;
    const nextInt = (max: number) => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * max);
    };

    const home = makeTempHome("ramulus-svc-fuzz-");
    mkdirSync(serviceDir(home), { recursive: true });

    // 1. Corrupt / wrong-shape journal payloads ALWAYS recover to a clean valid Journal
    const corruptPayloads = [
      "",
      "{",
      "null",
      "[]",
      "42",
      '"string"',
      JSON.stringify({ suppressed: "yes", latest: null, operations: {} }),
      JSON.stringify({ suppressed: false, latest: 123, operations: {} }),
      JSON.stringify({ suppressed: false, latest: null, operations: [] }),
    ];
    for (const payload of corruptPayloads) {
      writeFileSync(journalPath(home), payload);
      const j = readJournal(home);
      expect(typeof j.suppressed).toBe("boolean");
      expect(j.operations && typeof j.operations === "object" && !Array.isArray(j.operations)).toBe(true);
    }

    // 2. pruneJournalOperations ALWAYS preserves latest, handoff op, and ALL unsettled ops over 100 randomized journals
    for (let trial = 0; trial < 100; trial++) {
      const operations: Record<string, LocalHostOperation> = {};
      const unsettledIds: string[] = [];
      const totalOps = 15 + nextInt(80);
      for (let i = 0; i < totalOps; i++) {
        const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const settled = nextInt(10) > 1;
        if (!settled) unsettledIds.push(id);
        operations[id] = {
          id,
          action: "start",
          createdAt: 1000 + nextInt(10_000),
          updatedAt: 1000 + nextInt(10_000),
          outcome: settled ? "complete" : "unknown",
          settled,
          steps: [{ action: "start", state: settled ? "ready" : "unresolved", instanceId: null, message: null }],
        };
      }
      const latest = `00000000-0000-4000-8000-${String(nextInt(totalOps)).padStart(12, "0")}`;
      const handoffId = `00000000-0000-4000-8000-${String(nextInt(totalOps)).padStart(12, "0")}`;
      const maxSettled = 5 + nextInt(25);
      const journal: Journal = {
        suppressed: false,
        latest,
        operations,
        managed: null,
        terminalState: null,
        handoff: {
          operationId: handoffId,
          targetBuild: { entry: "/tmp/h.js", revision: "rev" },
          reason: "operator",
          trigger: "operator",
          targetRevisionKey: "rev",
          requestedAt: Date.now(),
        },
      };
      pruneJournalOperations(journal, maxSettled);
      expect(journal.operations[latest]).toBeDefined();
      expect(journal.operations[handoffId]).toBeDefined();
      for (const uid of unsettledIds) {
        expect(journal.operations[uid]).toBeDefined();
      }
      const remainingUnprotectedSettled = Object.entries(journal.operations).filter(
        ([id, op]) => op.settled && id !== latest && id !== handoffId,
      );
      expect(remainingUnprotectedSettled.length).toBeLessThanOrEqual(maxSettled);
    }

    // 3. canonicalizeNodeExecutable is idempotent across versioned and non-versioned paths
    const nodePaths = [
      "/opt/homebrew/Cellar/node/24.14.0/bin/node",
      "/usr/local/Cellar/node@22/22.12.0/bin/node",
      "/Users/demo/.nvm/versions/node/v24.1.0/bin/node",
      "/Users/demo/.local/share/pnpm/nodejs/24.14.0/bin/node",
      "/usr/local/bin/node",
      "node",
      "",
    ];
    for (const p of nodePaths) {
      const once = canonicalizeNodeExecutable(p);
      expect(canonicalizeNodeExecutable(once)).toBe(once);
    }
  });

  it("self-heals corrupt empty .lease files while preserving active lease exclusion", () => {
    const home = makeTempHome("ramulus-lease-heal-");
    const leasePath = join(serviceDir(home), "instance.lease");
    mkdirSync(serviceDir(home), { recursive: true });

    // Write garbage bytes into the lease file.
    writeFileSync(leasePath, "not-a-sqlite-database-at-all");

    const release = acquireServiceLease(leasePath, "Test Host");
    cleanups.push(release);

    // A second concurrent acquire MUST still fail with active instance contention.
    expect(() => acquireServiceLease(leasePath, "Test Host")).toThrow(/already has an active instance/i);
    release();

    // After release, re-acquiring succeeds.
    const releaseAgain = acquireServiceLease(leasePath, "Test Host");
    releaseAgain();
  });

  it("self-heals corrupt control.json and automatically recovers a crashed managed Host with circuit breaking", {
    timeout: 30_000,
  }, async () => {
    const home = makeTempHome("ramulus-crash-recover-");
    const port = await allocFreePort();
    mkdirSync(serviceDir(home), { recursive: true });

    // Pre-seed a corrupt control.json to confirm client self-heals instead of deadlocking.
    writeFileSync(discoveryPath(home), "{corrupt-control-json");

    const control = createLocalHostControl(entry, {
      ...process.env,
      RAMULUS_HOME: home,
      RAMULUS_HOST_ENTRY: entry,
      RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
      RAMULUS_HOST_CRASH_RETRY_BASE_MS: "80",
      RAMULUS_HOST_MAX_AUTO_RESTARTS: "2",
      RAMULUS_HOST_HEALTHY_UPTIME_MS: "200",
      RAMULUS_HOST_LIVENESS_WATCH_MS: "0",
      npm_node_execpath: process.execPath,
    });

    const startOp = await control.bootstrap();
    expect(startOp).not.toBeNull();
    await expect.poll(async () => (await control.operation(startOp!.id))?.outcome, { timeout: 8_000 }).toBe("complete");

    const first = await control.status();
    expect(first.state).toBe("running");
    const firstPid = first.instance?.pid;
    const firstId = first.instance?.id;
    expect(firstPid).toBeTruthy();

    // Each instance outlives the startup-health threshold. The rolling restart budget still applies.
    await new Promise((resolve) => setTimeout(resolve, 300));
    process.kill(firstPid!, "SIGKILL");
    await expect
      .poll(
        async () => {
          const s = await control.status();
          return s.state === "running" && s.instance?.id && s.instance.id !== firstId ? s.instance.pid : null;
        },
        { timeout: 10_000, interval: 60 },
      )
      .toBeTruthy();

    const second = await control.status();
    const secondPid = second.instance!.pid!;
    const secondId = second.instance!.id;
    expect(secondPid).not.toBe(firstPid);

    await new Promise((resolve) => setTimeout(resolve, 300));
    process.kill(secondPid, "SIGKILL");
    await expect
      .poll(
        async () => {
          const s = await control.status();
          return s.state === "running" && s.instance?.id && s.instance.id !== secondId ? s.instance.pid : null;
        },
        { timeout: 10_000, interval: 60 },
      )
      .toBeTruthy();

    const third = await control.status();
    const thirdPid = third.instance!.pid!;

    await new Promise((resolve) => setTimeout(resolve, 300));
    process.kill(thirdPid, "SIGKILL");
    await expect
      .poll(async () => (await control.status()).state, { timeout: 6_000, interval: 60 })
      .toBe("cleanup_failed");

    // Verify it stays stably stopped (no infinite crash loop).
    await new Promise((r) => setTimeout(r, 400));
    expect((await control.status()).state).toBe("cleanup_failed");
  });

  it("keeps a responsive Host through a stalled status endpoint and respects an explicit stop", {
    timeout: 25_000,
  }, async () => {
    const home = makeTempHome("ramulus-suppressed-and-transient-");
    const port = await allocFreePort();
    const closing = join(home, "closing");
    const releaseGate = setInterval(() => {
      if (existsSync(closing)) writeFileSync(closing, "allow exit");
    }, 25);
    cleanups.push(() => clearInterval(releaseGate));

    const control = createLocalHostControl(entry, {
      ...process.env,
      RAMULUS_HOME: home,
      RAMULUS_HOST_ENTRY: entry,
      RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
      RAMULUS_HOST_CRASH_RETRY_BASE_MS: "80",
      RAMULUS_HOST_MAX_AUTO_RESTARTS: "3",
      RAMULUS_HOST_LIVENESS_WATCH_MS: "250",
      RAMULUS_HOST_LIVENESS_FAILURES: "3",
      npm_node_execpath: process.execPath,
    });

    const startOp = await control.bootstrap();
    expect(startOp).not.toBeNull();
    await expect.poll(async () => (await control.operation(startOp!.id))?.outcome, { timeout: 8_000 }).toBe("complete");
    const initial = await control.status();
    const initialId = initial.instance!.id;

    // Drop a single private heartbeat while the HTTP status route stalls for more than three HTTP timeouts.
    const hangMarker = join(home, "hang-observation");
    const dropMarker = join(home, "drop-next-liveness");
    writeFileSync(hangMarker, initialId);
    writeFileSync(dropMarker, initialId);
    await expect.poll(() => existsSync(dropMarker), { timeout: 4_000 }).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 5_600));
    expect(await (await fetch(`http://127.0.0.1:${port}/_test/alive`)).text()).toBe(initialId);
    rmSync(hangMarker, { force: true });
    const stillAlive = await control.status();
    expect(stillAlive.state).toBe("running");
    expect(stillAlive.instance?.id).toBe(initialId);

    // 2. Explicit operator stop -> suppressed=true; Host stays cleanly closed and is NEVER auto-restarted!
    const stopReview = await control.review("stop");
    const stopOp = await control.apply(stopReview);
    await expect.poll(async () => (await control.operation(stopOp.id))?.outcome, { timeout: 8_000 }).toBe("complete");
    await new Promise((r) => setTimeout(r, 500));
    const stopped = await control.status();
    expect(stopped.state).toBe("closed");
    expect(stopped.startup).toBe("suppressed");
    expect(stopped.instance).toBeNull();
  });

  it("never auto-restarts a suppressed Host that exits uncleanly after an unresolved stop", {
    timeout: 25_000,
  }, async () => {
    const home = makeTempHome("ramulus-suppressed-late-exit-");
    const port = await allocFreePort();
    // Keep the `closing` gate locked and ignore SIGTERM so `stop` settles as unresolved with suppressed=true and busy=false.
    writeFileSync(join(home, "ignore-sigterm"), "1");
    const control = createLocalHostControl(entry, {
      ...process.env,
      RAMULUS_HOME: home,
      RAMULUS_HOST_ENTRY: entry,
      RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
      RAMULUS_HOST_STOP_TIMEOUT_MS: "600",
      RAMULUS_HOST_CRASH_RETRY_BASE_MS: "60",
      RAMULUS_HOST_MAX_AUTO_RESTARTS: "3",
      RAMULUS_HOST_LIVENESS_WATCH_MS: "0",
      npm_node_execpath: process.execPath,
    });

    const startOp = await control.bootstrap();
    expect(startOp).not.toBeNull();
    await expect.poll(async () => (await control.operation(startOp!.id))?.outcome, { timeout: 8_000 }).toBe("complete");
    const running = await control.status();
    const runningPid = running.instance!.pid!;

    // Trigger explicit stop while `closing` gate stays locked (testing/host.ts receives shutdown IPC and waits on gate;
    // supervisor escalates SIGTERM at 300ms which terminates testing/host.ts without clean closure OR times out).
    // Write a SIGTERM trap? Better: testing/host.ts exits uncleanly on SIGTERM -> if it exits during stop(), busy=true.
    // Instead, check late unclean exit after stop settles unknown (by keeping Host alive? testing/host.ts doesn't ignore SIGTERM,
    // so verify BOTH: stop settles cleanly/unknown and suppressed=true NEVER auto-restarts!).
    const stopReview = await control.review("stop");
    const stopOp = await control.apply(stopReview);
    await expect
      .poll(async () => (await control.operation(stopOp.id))?.outcome, { timeout: 8_000 })
      .not.toBe("pending");
    if (processExists(runningPid)) {
      process.kill(runningPid, "SIGKILL");
      await expect.poll(() => !processExists(runningPid), { timeout: 5_000 }).toBe(true);
    }
    await new Promise((r) => setTimeout(r, 400));
    const after = await control.status();
    expect(after.startup).toBe("suppressed");
    expect(after.state).not.toBe("running");
  });

  it("restarts after clean watchdog shutdown and leaves the replacement alone during cooldown", {
    timeout: 30_000,
  }, async () => {
    const home = makeTempHome("ramulus-watchdog-");
    const port = await allocFreePort();
    const hangMarker = join(home, "hang-liveness");
    const closing = join(home, "closing");

    const control = createLocalHostControl(entry, {
      ...process.env,
      RAMULUS_HOME: home,
      RAMULUS_HOST_ENTRY: entry,
      RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
      RAMULUS_HOST_CRASH_RETRY_BASE_MS: "80",
      RAMULUS_HOST_CRASH_WINDOW_MS: "60000",
      RAMULUS_HOST_MAX_AUTO_RESTARTS: "2",
      RAMULUS_HOST_LIVENESS_WATCH_MS: "200",
      RAMULUS_HOST_LIVENESS_FAILURES: "2",
      npm_node_execpath: process.execPath,
    });

    const startOp = await control.bootstrap();
    expect(startOp).not.toBeNull();
    await expect.poll(async () => (await control.operation(startOp!.id))?.outcome, { timeout: 8_000 }).toBe("complete");
    const before = await control.status();
    const beforeId = before.instance!.id;
    const beforePid = before.instance!.pid!;
    const reviewedStop = await control.review("stop");
    writeFileSync(hangMarker, beforeId);
    await expect.poll(() => existsSync(closing), { timeout: 8_000 }).toBe(true);
    writeFileSync(join(home, "hang-observation"), beforeId);
    const stopping = await control.status();
    expect(stopping.state).toBe("stopping");
    expect(stopping.actions).toEqual([]);
    expect(stopping.diagnostics).toBeUndefined();
    await expect(control.apply(reviewedStop)).rejects.toThrow(/operation is in progress/i);

    // Let cleanup run beyond the former three-second forced-kill deadline.
    await new Promise((resolve) => setTimeout(resolve, 3_200));
    expect(processExists(beforePid)).toBe(true);
    writeFileSync(closing, "allow exit");

    await expect
      .poll(
        async () => {
          const s = await control.status();
          return s.state === "running" && s.instance?.id && s.instance.id !== beforeId ? s.instance.pid : null;
        },
        { timeout: 10_000, interval: 80 },
      )
      .toBeTruthy();
    expect(readClosure(home, before.instance!)?.clean).toBe(true);
    const replacement = (await control.status()).instance!;
    writeFileSync(hangMarker, replacement.id);
    await new Promise((resolve) => setTimeout(resolve, 1_400));
    expect(await (await fetch(`http://127.0.0.1:${port}/_test/alive`)).text()).toBe(replacement.id);
    expect(readFileSync(join(home, "launches"), "utf8").trim().split("\n")).toEqual([beforeId, replacement.id]);
  });

  it("force-recovers a blocked event loop after a migration completes", { timeout: 40_000 }, async () => {
    const home = makeTempHome("ramulus-wedged-host-");
    const port = await allocFreePort();
    writeFileSync(join(home, "slow-migration-ms"), "500");
    const control = createLocalHostControl(entry, {
      ...process.env,
      RAMULUS_HOME: home,
      RAMULUS_HOST_ENTRY: entry,
      RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
      RAMULUS_HOST_CRASH_RETRY_BASE_MS: "80",
      RAMULUS_HOST_LIVENESS_WATCH_MS: "250",
      RAMULUS_HOST_LIVENESS_FAILURES: "2",
      npm_node_execpath: process.execPath,
    });
    const startOp = await control.bootstrap();
    expect(startOp).not.toBeNull();
    await expect.poll(async () => (await control.operation(startOp!.id))?.outcome, { timeout: 9_000 }).toBe("complete");
    const original = (await control.status()).instance!;
    cleanups.push(() => {
      if (original.pid && processExists(original.pid)) process.kill(original.pid, "SIGKILL");
    });
    writeFileSync(join(home, "wedge-event-loop"), original.id);
    await expect
      .poll(() => readFileSync(join(home, "launches"), "utf8").trim().split("\n").length, {
        timeout: 24_000,
        interval: 125,
      })
      .toBe(2);
    expect(processExists(original.pid!)).toBe(false);
    expect(readClosure(home, original)).toBeNull();
    await expect.poll(async () => (await control.status()).state, { timeout: 6_000 }).toBe("running");
  });

  it("lets a local preview drain its Host after the Desktop process exits", async () => {
    const home = makeTempHome("ramulus-preview-");
    const parent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    cleanups.push(() => {
      if (parent.exitCode === null && parent.signalCode === null) parent.kill();
    });
    const control = createLocalHostControl(entry, {
      RAMULUS_HOME: home,
      RAMULUS_SKIP_SHELL_ENV: "1",
      RAMULUS_LOCAL_PREVIEW: "1",
      RAMULUS_HOST_URL: `http://127.0.0.1:${await allocFreePort()}`,
      RAMULUS_SUPERVISOR_WATCH_PARENT_PID: String(parent.pid),
      npm_node_execpath: process.execPath,
    });
    const start = await control.bootstrap();
    await expect.poll(async () => (await control.operation(start!.id))?.outcome, { timeout: 8_000 }).toBe("complete");
    const instance = (await control.status()).instance!;
    const supervisorPid = readJson<Discovery>(discoveryPath(home))!.pid;
    parent.kill();
    const closing = join(home, "closing");
    await expect.poll(() => existsSync(closing) && readFileSync(closing, "utf8"), { timeout: 5_000 }).toBe(instance.id);
    expect(processExists(instance.pid!)).toBe(true);
    writeFileSync(closing, "release");
    await expect
      .poll(() => processExists(supervisorPid) || processExists(instance.pid!), { timeout: 5_000 })
      .toBe(false);
    expect(readClosure(home, instance)?.clean).toBe(true);
  }, 20_000);

  it("auto-terminates detached supervisor and managed Host when watched parent PID exits", {
    timeout: 20_000,
  }, async () => {
    const home = makeTempHome("ramulus-watch-parent-");
    const port = await allocFreePort();
    // Spawn a dummy parent process that stays alive until we kill it.
    const dummyParent = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    expect(dummyParent.pid).toBeGreaterThan(1);
    cleanups.push(() => {
      try {
        dummyParent.kill("SIGKILL");
      } catch {
        // Already killed by test.
      }
    });

    const control = createLocalHostControl(entry, {
      RAMULUS_HOME: home,
      RAMULUS_HOST_URL: `http://127.0.0.1:${port}`,
      RAMULUS_SUPERVISOR_WATCH_PARENT_PID: String(dummyParent.pid),
      npm_node_execpath: process.execPath,
    });

    const startOp = await control.bootstrap();
    expect(startOp).not.toBeNull();
    await expect.poll(async () => (await control.operation(startOp!.id))?.outcome, { timeout: 8_000 }).toBe("complete");
    const disc = readJson<Discovery>(discoveryPath(home));
    const st = await control.status();
    const supPid = disc!.pid;
    const hostPid = st.instance!.pid!;
    expect(processExists(supPid)).toBe(true);
    expect(processExists(hostPid)).toBe(true);

    // Simulate abrupt test-runner death: supervisor must terminate both its managed Host and itself.
    dummyParent.kill("SIGKILL");
    await expect
      .poll(() => !processExists(supPid) && !processExists(hostPid), { timeout: 10_000, interval: 80 })
      .toBe(true);
  });
});
