// Pure-Node `worker_threads` heartbeat & blocking-call Hang Watchdog.
// Runs in a dedicated OS thread watching a SharedArrayBuffer monotonic heartbeat updated by the main
// thread, so even a hard synchronous deadlock or infinite loop writes a durable JSON hang breadcrumb.
// Uses an inline self-contained worker body (`eval: true`) so it works identically across TypeScript source,
// esbuild-bundled Electron Main (`.asar`), standalone Host, Portable Linux, and Windows builds.
import inspector from "node:inspector";
import { arch, platform, release } from "node:os";
import { Worker } from "node:worker_threads";

export interface HangWatchdogStallEvent {
  readonly role: string;
  readonly pid: number;
  readonly stallMs: number;
  readonly lastBlockingCall: string | null;
  readonly recoveredAt: number;
}

export interface HangWatchdogReportEvent {
  readonly role: string;
  readonly pid: number;
  readonly elapsedMs: number;
  readonly lastBlockingCall: string | null;
  readonly reportPath: string;
  readonly recordedAt: number;
}

export interface HangWatchdogOptions {
  /** Logical process name recorded in hang reports (e.g. `"host"` or `"desktop-main"`). */
  role: string;
  /** Directory where bounded JSON hang reports are written when `timeoutMs` is exceeded. */
  reportDir: string;
  /** Main-thread heartbeat cadence (default 1000ms). */
  heartbeatIntervalMs?: number;
  /** Worker polling cadence (default 500ms). */
  checkIntervalMs?: number;
  /** Duration before a recovered pause is reported as a stall (default 5000ms). */
  stallMs?: number;
  /** Duration before writing a durable hang report to disk (default 15000ms). */
  timeoutMs?: number;
  /** Maximum JSON hang report files retained in `reportDir` (default 16). */
  maxReports?: number;
  /** Force arming even under Vitest / development mode (never overrides an attached debugger unless `allowUnderInspector: true`). */
  force?: boolean;
  allowUnderInspector?: boolean;
  onStallRecovered?: (event: HangWatchdogStallEvent) => void;
  onHangRecorded?: (event: HangWatchdogReportEvent) => void;
}

export interface HangWatchdogHandle {
  /** Annotates a synchronous blocking call so the watchdog can attribute hangs accurately. */
  enterBlockingCall(label: string): void;
  leaveBlockingCall(): void;
  /** Runs `fn` while annotating the shared blocking-call slot (supports nesting). */
  withBlockingCall<T>(label: string, fn: () => T): T;
  /** Pauses stall detection across OS sleep/suspend. */
  suspend(): void;
  /** Resumes stall detection after OS wake, refreshing the heartbeat immediately. */
  resume(): void;
  /** Terminates the watchdog worker and clears timers cleanly. */
  stop(): Promise<void>;
}

// SharedArrayBuffer layout (256 bytes):
// [0..7]   BigInt64Array[0]: monotonic heartbeat ms (`process.hrtime.bigint() / 1_000_000n`)
// [8..11]  Int32Array[0]: suspended (0 | 1)
// [12..15] Int32Array[1]: stop (0 | 1)
// [16..19] Int32Array[2]: labelSeq (odd while writer mutates labelView, even when stable — seqlock!)
// [20..23] Int32Array[3]: labelLen (UTF-8 byte length)
// [24..255] Uint8Array(232): UTF-8 label bytes
const HEARTBEAT_OFFSET = 0;
const CTRL_OFFSET = 8;
const IDX_SUSPENDED = 0;
const IDX_STOP = 1;
const IDX_LABEL_SEQ = 2;
const IDX_LABEL_LEN = 3;
const LABEL_DATA_OFFSET = 24;
const MAX_LABEL_BYTES = 232;
const SAB_BYTES = 256;

function monotonicMs(): bigint {
  return process.hrtime.bigint() / 1_000_000n;
}

const WORKER_SOURCE = `"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const fs = require("node:fs");
const path = require("node:path");

const {
  sab,
  role,
  parentPid,
  reportDir,
  checkIntervalMs,
  heartbeatIntervalMs,
  stallMs,
  timeoutMs,
  maxReports,
  meta,
} = workerData;

const hbView = new BigInt64Array(sab, 0, 1);
const ctrlView = new Int32Array(sab, 8, 4); // [suspended, stop, labelSeq, labelLen]
const labelView = new Uint8Array(sab, 24, ${MAX_LABEL_BYTES});
const decoder = new TextDecoder("utf-8", { fatal: false });

function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

// Seqlock read: retries up to 3 times if main thread is concurrently mutating labelView.
function readLabel() {
  for (let attempt = 0; attempt < 3; attempt++) {
    const seq1 = Atomics.load(ctrlView, 2);
    if ((seq1 & 1) === 1) continue;
    const len = Atomics.load(ctrlView, 3);
    if (len <= 0) {
      if (Atomics.load(ctrlView, 2) === seq1) return null;
      continue;
    }
    const clamped = Math.min(len, ${MAX_LABEL_BYTES});
    const copy = new Uint8Array(clamped);
    copy.set(labelView.subarray(0, clamped));
    const seq2 = Atomics.load(ctrlView, 2);
    if (seq1 === seq2) {
      return decoder.decode(copy) || null;
    }
  }
  return null;
}

function parseReportTimestamp(name) {
  const m = /-(\\d+)\\.json$/.exec(name);
  return m ? Number(m[1]) : 0;
}

function pruneOldReports() {
  try {
    const names = fs
      .readdirSync(reportDir)
      .filter((name) => name.startsWith("hang-") && name.endsWith(".json"))
      .sort((a, b) => parseReportTimestamp(a) - parseReportTimestamp(b) || a.localeCompare(b));
    while (names.length > maxReports) {
      const oldest = names.shift();
      if (oldest) {
        try { fs.unlinkSync(path.join(reportDir, oldest)); } catch {}
      }
    }
  } catch {}
}

function writeHangReport(elapsedMs, lastBlockingCall) {
  try {
    fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
    const recordedAt = Date.now();
    const safeRole = String(role).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "process";
    const reportPath = path.join(reportDir, "hang-" + safeRole + "-" + parentPid + "-" + recordedAt + ".json");
    const payload = {
      kind: "hang_watchdog_report",
      role,
      pid: parentPid,
      elapsedMs,
      lastBlockingCall,
      recordedAt,
      meta,
    };
    fs.writeFileSync(reportPath, JSON.stringify(payload, null, 2) + "\\n", { mode: 0o600 });
    pruneOldReports();
    parentPort?.postMessage({
      type: "hang-recorded",
      role,
      pid: parentPid,
      elapsedMs,
      lastBlockingCall,
      reportPath,
      recordedAt,
    });
  } catch {}
}

let inStall = false;
let peakStallMs = 0;
let stallLabel = null;
let hangReportedForEpisode = false;
let prevWallMs = Date.now();
let prevMonoMs = monotonicMs();
let wakeGraceUntilMonoMs = 0;

const timer = setInterval(() => {
  if (Atomics.load(ctrlView, 1) === 1) {
    clearInterval(timer);
    return;
  }

  const nowWallMs = Date.now();
  const nowMonoMs = monotonicMs();
  const wallGap = nowWallMs - prevWallMs;
  const monoGap = nowMonoMs - prevMonoMs;
  prevWallMs = nowWallMs;
  prevMonoMs = nowMonoMs;

  // Detect OS sleep/hibernation or heavy VM suspension: if the worker timer itself was frozen
  // far past checkIntervalMs (or wall clock jumped much faster than monotonic time), grant a
  // brief wake grace window so the main thread's heartbeat timer can fire before checking stall.
  const sleepGapThreshold = Math.max(checkIntervalMs * 4, 2_000);
  if (wallGap > sleepGapThreshold || monoGap > sleepGapThreshold) {
    inStall = false;
    peakStallMs = 0;
    stallLabel = null;
    hangReportedForEpisode = false;
    wakeGraceUntilMonoMs = nowMonoMs + Math.max(heartbeatIntervalMs * 2, stallMs);
    return;
  }

  if (Atomics.load(ctrlView, 0) === 1 || nowMonoMs < wakeGraceUntilMonoMs) {
    inStall = false;
    peakStallMs = 0;
    stallLabel = null;
    hangReportedForEpisode = false;
    return;
  }

  const lastHb = Number(Atomics.load(hbView, 0));
  if (!Number.isFinite(lastHb) || lastHb <= 0) return;
  const elapsed = nowMonoMs - lastHb;

  if (elapsed >= stallMs) {
    inStall = true;
    if (elapsed > peakStallMs) peakStallMs = elapsed;
    const currentLabel = readLabel();
    if (currentLabel) stallLabel = currentLabel;
    if (elapsed >= timeoutMs && !hangReportedForEpisode) {
      hangReportedForEpisode = true;
      writeHangReport(elapsed, stallLabel ?? currentLabel);
    }
  } else if (inStall) {
    const reportedStall = peakStallMs;
    const reportedLabel = stallLabel;
    inStall = false;
    peakStallMs = 0;
    stallLabel = null;
    hangReportedForEpisode = false;
    parentPort?.postMessage({
      type: "stall-recovered",
      role,
      pid: parentPid,
      stallMs: reportedStall,
      lastBlockingCall: reportedLabel,
      recoveredAt: Date.now(),
    });
  }
}, checkIntervalMs);

parentPort?.on("message", (msg) => {
  if (msg && msg.type === "stop") {
    clearInterval(timer);
    process.exit(0);
  }
});
`;

const encoder = new TextEncoder();

export function installHangWatchdog(options: HangWatchdogOptions): HangWatchdogHandle | null {
  if (!options.allowUnderInspector && inspector.url() !== undefined) {
    return null;
  }
  if (!options.force && (process.env.VITEST || process.env.NODE_ENV === "test")) {
    return null;
  }
  if (process.env.RAMULUS_HANG_WATCHDOG === "0") {
    return null;
  }

  const heartbeatIntervalMs = Math.max(25, Math.round(options.heartbeatIntervalMs ?? 1_000));
  const checkIntervalMs = Math.max(20, Math.round(options.checkIntervalMs ?? 500));
  const stallMs = Math.max(100, Math.round(options.stallMs ?? 5_000));
  const timeoutMs = Math.max(stallMs, Math.round(options.timeoutMs ?? 15_000));
  const maxReports = Math.max(1, Math.min(100, Math.round(options.maxReports ?? 16)));

  const sab = new SharedArrayBuffer(SAB_BYTES);
  const hbView = new BigInt64Array(sab, HEARTBEAT_OFFSET, 1);
  const ctrlView = new Int32Array(sab, CTRL_OFFSET, 4);
  const labelView = new Uint8Array(sab, LABEL_DATA_OFFSET, MAX_LABEL_BYTES);

  const beat = () => {
    Atomics.store(hbView, 0, monotonicMs());
  };
  beat();

  let worker: Worker;
  try {
    worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        sab,
        role: options.role,
        parentPid: process.pid,
        reportDir: options.reportDir,
        checkIntervalMs,
        heartbeatIntervalMs,
        stallMs,
        timeoutMs,
        maxReports,
        meta: {
          nodeVersion: process.versions.node,
          electronVersion: process.versions.electron ?? null,
          platform: platform(),
          arch: arch(),
          osRelease: release(),
        },
      },
    });
  } catch {
    return null;
  }

  // IMPORTANT: Register `error` and `message` listeners BEFORE `worker.unref()` — in Node.js,
  // attaching `"message"` starts and re-refs the Worker's MessagePort, which would keep processes
  // alive forever if called after `unref()`.
  worker.on("error", () => {
    // Never let watchdog diagnostics crash the host or desktop main process.
  });
  worker.on("message", (msg: unknown) => {
    if (!msg || typeof msg !== "object") return;
    const rec = msg as Record<string, unknown>;
    if (rec.type === "stall-recovered" && typeof rec.stallMs === "number") {
      options.onStallRecovered?.({
        role: String(rec.role ?? options.role),
        pid: Number(rec.pid ?? process.pid),
        stallMs: rec.stallMs,
        lastBlockingCall: typeof rec.lastBlockingCall === "string" ? rec.lastBlockingCall : null,
        recoveredAt: Number(rec.recoveredAt ?? Date.now()),
      });
    } else if (rec.type === "hang-recorded" && typeof rec.reportPath === "string") {
      options.onHangRecorded?.({
        role: String(rec.role ?? options.role),
        pid: Number(rec.pid ?? process.pid),
        elapsedMs: Number(rec.elapsedMs ?? timeoutMs),
        lastBlockingCall: typeof rec.lastBlockingCall === "string" ? rec.lastBlockingCall : null,
        reportPath: rec.reportPath,
        recordedAt: Number(rec.recordedAt ?? Date.now()),
      });
    }
  });
  worker.unref();

  const hbTimer = setInterval(beat, heartbeatIntervalMs);
  hbTimer.unref?.();

  let stopped = false;
  const labelStack: string[] = [];

  const publishLabel = (label: string | null) => {
    // Seqlock write: increment to odd, mutate bytes/length, increment to even.
    const seq = Atomics.load(ctrlView, IDX_LABEL_SEQ);
    Atomics.store(ctrlView, IDX_LABEL_SEQ, seq + 1);
    if (!label) {
      Atomics.store(ctrlView, IDX_LABEL_LEN, 0);
    } else {
      const encoded = encoder.encode(label.slice(0, MAX_LABEL_BYTES));
      const len = Math.min(encoded.byteLength, MAX_LABEL_BYTES);
      labelView.set(encoded.subarray(0, len), 0);
      Atomics.store(ctrlView, IDX_LABEL_LEN, len);
    }
    Atomics.store(ctrlView, IDX_LABEL_SEQ, seq + 2);
  };

  const enterBlockingCall = (label: string) => {
    labelStack.push(label);
    publishLabel(label);
  };

  const leaveBlockingCall = () => {
    labelStack.pop();
    publishLabel(labelStack.at(-1) ?? null);
  };

  return {
    enterBlockingCall,
    leaveBlockingCall,
    withBlockingCall<T>(label: string, fn: () => T): T {
      enterBlockingCall(label);
      try {
        return fn();
      } finally {
        leaveBlockingCall();
      }
    },
    suspend() {
      Atomics.store(ctrlView, IDX_SUSPENDED, 1);
    },
    resume() {
      beat();
      Atomics.store(ctrlView, IDX_SUSPENDED, 0);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(hbTimer);
      Atomics.store(ctrlView, IDX_STOP, 1);
      try {
        worker.postMessage({ type: "stop" });
      } catch {
        // Ignore postMessage failure if worker already exited.
      }
      await worker.terminate().catch(() => 0);
    },
  };
}
