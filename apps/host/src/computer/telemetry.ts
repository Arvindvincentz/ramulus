// Non-blocking rolling JSONL telemetry store for Computer action-observe loops.
// Persists under `<dataDir>/telemetry/computer-loop.jsonl` (max 10 MiB/file, 3 rotated files)
// with a bounded 500-entry in-memory ring for O(1) queries. Never writes to `host.db`.
import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type ComputerLiveRunnerStatus, ComputerLoopTelemetryEntry } from "@ramulus/core";

export const COMPUTER_LOOP_TELEMETRY_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const COMPUTER_LOOP_TELEMETRY_MAX_ROTATED_FILES = 3;
export const COMPUTER_LOOP_TELEMETRY_RING_CAPACITY = 500;
export const COMPUTER_LOOP_TELEMETRY_MAX_PENDING_BYTES = 4 * 1024 * 1024;

export interface ComputerLoopTelemetryStoreOptions {
  dataDir?: string | null | undefined;
  maxFileBytes?: number;
  maxRotatedFiles?: number;
  ringCapacity?: number;
  maxPendingBytes?: number;
}

export interface ComputerLoopTelemetrySummary {
  count: number;
  p50StepMs: number;
  p95StepMs: number;
  avgStepMs: number;
}

export interface ComputerLoopTelemetryQueryResult {
  entries: ComputerLoopTelemetryEntry[];
  summary: ComputerLoopTelemetrySummary;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function nearestRankPercentile(sortedAsc: readonly number[], percentile: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(percentile * sortedAsc.length) - 1));
  return sortedAsc[idx] ?? 0;
}

type LiveTimings = NonNullable<ComputerLiveRunnerStatus["timings"]>;
/** Timing-only samples stay within their Live generation. A changed frame
 * measures screen feedback, never whether the requested outcome was correct. */
export class LiveTimingWindow {
  private readonly series = new Map<keyof LiveTimings, number[]>();
  private snapshot: LiveTimings = {};
  record(key: keyof LiveTimings, ms: number): LiveTimings {
    if (!Number.isFinite(ms) || ms < 0) return this.snapshot;
    const samples = this.series.get(key) ?? [];
    if (samples.length >= 64) samples.shift();
    samples.push(ms);
    this.series.set(key, samples);
    const ordered = [...samples].sort((a, b) => a - b);
    this.snapshot = {
      ...this.snapshot,
      [key]: {
        samples: ordered.length,
        p50Ms: roundMs(nearestRankPercentile(ordered, 0.5)),
        p95Ms: roundMs(nearestRankPercentile(ordered, 0.95)),
      },
    };
    return this.snapshot;
  }
}

export function summarizeComputerLoopTelemetry(
  entries: readonly ComputerLoopTelemetryEntry[],
): ComputerLoopTelemetrySummary {
  const count = entries.length;
  if (count === 0) {
    return { count: 0, p50StepMs: 0, p95StepMs: 0, avgStepMs: 0 };
  }
  const durations = entries.map((e) => (Number.isFinite(e.totalStepMs) && e.totalStepMs >= 0 ? e.totalStepMs : 0));
  let sum = 0;
  for (const ms of durations) sum += ms;
  durations.sort((a, b) => a - b);
  return {
    count,
    p50StepMs: roundMs(nearestRankPercentile(durations, 0.5)),
    p95StepMs: roundMs(nearestRankPercentile(durations, 0.95)),
    avgStepMs: roundMs(sum / count),
  };
}

export class ComputerLoopTelemetryStore {
  readonly filePath: string | null;
  private readonly maxFileBytes: number;
  private readonly maxRotatedFiles: number;
  private readonly ringCapacity: number;
  private readonly maxPendingBytes: number;
  private readonly ring: ComputerLoopTelemetryEntry[] = [];
  private readonly pendingLines: string[] = [];
  private pendingBytes = 0;
  private dirEnsured = false;
  private flushing = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: ComputerLoopTelemetryStoreOptions = {}) {
    const trimmedDir = options.dataDir?.trim() || null;
    this.filePath = trimmedDir ? join(trimmedDir, "telemetry", "computer-loop.jsonl") : null;
    this.maxFileBytes = Math.max(1024, options.maxFileBytes ?? COMPUTER_LOOP_TELEMETRY_MAX_FILE_BYTES);
    this.maxRotatedFiles = Math.max(0, options.maxRotatedFiles ?? COMPUTER_LOOP_TELEMETRY_MAX_ROTATED_FILES);
    this.ringCapacity = Math.max(1, options.ringCapacity ?? COMPUTER_LOOP_TELEMETRY_RING_CAPACITY);
    this.maxPendingBytes = Math.max(1024, options.maxPendingBytes ?? COMPUTER_LOOP_TELEMETRY_MAX_PENDING_BYTES);
    this.hydrateFromDisk();
  }

  /** Best-effort hydrate of recent persisted telemetry entries across Host restarts. */
  private hydrateFromDisk(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const lines = raw.split("\n").filter((l) => l.trim().length > 0);
      const tail = lines.slice(-this.ringCapacity);
      for (const line of tail) {
        try {
          const parsed = ComputerLoopTelemetryEntry.safeParse(JSON.parse(line));
          if (parsed.success) this.ring.push(parsed.data);
        } catch {
          // Skip partial/corrupt trailing line cleanly.
        }
      }
    } catch {
      // Best-effort hydration must never prevent Host startup.
    }
  }

  /** Appends an entry to the in-memory ring and schedules an async non-blocking JSONL append. */
  record(entry: ComputerLoopTelemetryEntry): void {
    const copy: ComputerLoopTelemetryEntry = { ...entry };
    this.ring.push(copy);
    if (this.ring.length > this.ringCapacity) {
      this.ring.splice(0, this.ring.length - this.ringCapacity);
    }
    if (!this.filePath) return;
    const line = `${JSON.stringify(copy)}\n`;
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (lineBytes > this.maxPendingBytes) return;
    while (this.pendingLines.length > 0 && this.pendingBytes + lineBytes > this.maxPendingBytes) {
      const dropped = this.pendingLines.shift();
      if (dropped !== undefined) this.pendingBytes -= Buffer.byteLength(dropped, "utf8");
    }
    this.pendingLines.push(line);
    this.pendingBytes += lineBytes;
    this.scheduleDrain();
  }

  /** Queries recent telemetry entries and computes latency percentiles strictly from memory. */
  query(opts: { sessionId?: string; limit?: number } = {}): ComputerLoopTelemetryQueryResult {
    const limit = Math.max(1, Math.min(this.ringCapacity, opts.limit ?? 100));
    const filtered = opts.sessionId ? this.ring.filter((e) => e.sessionId === opts.sessionId) : this.ring;
    const entries = filtered.slice(-limit).map((e) => ({ ...e }));
    return {
      entries,
      summary: summarizeComputerLoopTelemetry(entries),
    };
  }

  /** Awaits completion of all currently scheduled disk writes (useful for graceful shutdown and tests). */
  async flush(): Promise<void> {
    if (this.pendingLines.length > 0 && this.filePath) {
      this.scheduleDrain();
    }
    await this.writeQueue;
  }

  private scheduleDrain(): void {
    if (this.flushing || !this.filePath) return;
    this.flushing = true;
    this.writeQueue = this.writeQueue
      .then(() => this.drainPending())
      .catch(() => {
        // Best-effort telemetry I/O must never crash Host operations.
      })
      .finally(() => {
        this.flushing = false;
        if (this.pendingLines.length > 0) {
          this.scheduleDrain();
        }
      });
  }

  private async drainPending(): Promise<void> {
    if (!this.filePath) return;
    while (this.pendingLines.length > 0) {
      const batch: Buffer[] = [];
      let batchBytes = 0;
      while (this.pendingLines.length > 0) {
        const nextLine = this.pendingLines[0];
        if (nextLine === undefined) break;
        const buf = Buffer.from(nextLine, "utf8");
        if (batchBytes > 0 && batchBytes + buf.byteLength > this.maxFileBytes) {
          break;
        }
        this.pendingLines.shift();
        this.pendingBytes -= buf.byteLength;
        batch.push(buf);
        batchBytes += buf.byteLength;
      }
      if (batch.length > 0) {
        await this.appendChunkWithRotation(this.filePath, Buffer.concat(batch, batchBytes));
      }
    }
  }

  private async appendChunkWithRotation(filePath: string, chunk: Buffer): Promise<void> {
    if (!this.dirEnsured) {
      await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      this.dirEnsured = true;
    }
    let currentSize = 0;
    try {
      const st = await stat(filePath);
      currentSize = st.size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.dirEnsured = false;
        throw err;
      }
    }
    if (currentSize > 0 && currentSize + chunk.byteLength > this.maxFileBytes) {
      await this.rotateFiles(filePath);
    }
    try {
      await appendFile(filePath, chunk, { mode: 0o600 });
    } catch (err) {
      this.dirEnsured = false;
      throw err;
    }
  }

  private async rotateFiles(filePath: string): Promise<void> {
    if (this.maxRotatedFiles <= 0) {
      await rm(filePath, { force: true }).catch(() => {});
      return;
    }
    await rm(`${filePath}.${this.maxRotatedFiles}`, { force: true }).catch(() => {});
    for (let i = this.maxRotatedFiles - 1; i >= 1; i -= 1) {
      await rename(`${filePath}.${i}`, `${filePath}.${i + 1}`).catch(() => {});
    }
    await rename(filePath, `${filePath}.1`).catch(() => {});
  }
}
