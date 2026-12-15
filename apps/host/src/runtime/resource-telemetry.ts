// Zero-idle-cost on-demand Host process-tree & subsystem resource telemetry.
// Design invariants (inspired by t3code resource-telemetry + Paseo ws_runtime_metrics):
// - Sampling interval is 0 when no diagnostics subscriber is attached (never polls an idle Host).
// - Process metrics aggregate into a fixed set of logical groups (`host`, `pty-holder`, `agent-holder`,
//   `computer-daemon`, `terminals`, `agents`) rather than unbounded PID series.
// - Individual process identity uses `(pid, startTimeMs)` to prevent OS PID-reuse aliasing.
// - Retained snapshot history enforces independent bounds on age, count, rows, and UTF-8 bytes.

import type { GitLimiterMetrics } from "../workspace/git-limiter.ts";
import type { WorkspaceWatcherDiagnostics } from "../workspace/watcher.ts";
import type { EventLoopDelaySnapshot } from "./event-loop.ts";
import type { MemoryPressureSnapshot } from "./memory-pressure.ts";

export type ResourceProcessGroupName =
  | "host"
  | "pty-holder"
  | "agent-holder"
  | "computer-daemon"
  | "terminals"
  | "agents";

export interface ProcessIdentityRef {
  readonly pid: number;
  readonly startTimeMs?: number | null;
  readonly group: ResourceProcessGroupName;
}

export interface ProcessGroupTotals {
  readonly group: ResourceProcessGroupName;
  readonly count: number;
  readonly rssBytes: number | null;
  readonly cpuUserMs: number | null;
  readonly cpuSystemMs: number | null;
}

export interface HostResourceSnapshot {
  readonly generation: number;
  readonly seq: number;
  readonly sampledAt: number;
  readonly uptimeSec: number;
  readonly hostProcess: {
    readonly pid: number;
    readonly startTimeMs: number;
    readonly rssBytes: number;
    readonly heapUsedBytes: number;
    readonly heapTotalBytes: number;
    readonly externalBytes: number;
    readonly cpuUserDeltaMs: number;
    readonly cpuSystemDeltaMs: number;
  };
  readonly groups: readonly ProcessGroupTotals[];
  readonly eventLoop: EventLoopDelaySnapshot | null;
  readonly gitLimiter: GitLimiterMetrics | null;
  readonly watcher: WorkspaceWatcherDiagnostics | null;
  readonly memoryPressure: MemoryPressureSnapshot | null;
}

export interface ResourceTelemetryHistoryBounds {
  readonly maxSnapshots?: number;
  readonly maxAgeMs?: number;
  readonly maxBytes?: number;
}

export interface ResourceTelemetryOptions {
  bounds?: ResourceTelemetryHistoryBounds;
  sampleIntervalMs?: number;
  now?: () => number;
  collectGroups?: () => readonly ProcessIdentityRef[];
  getEventLoop?: () => EventLoopDelaySnapshot | null;
  getGitLimiter?: () => GitLimiterMetrics | null;
  getWatcher?: () => WorkspaceWatcherDiagnostics | null;
  getMemoryPressure?: () => Promise<MemoryPressureSnapshot | null>;
}

const DEFAULT_MAX_SNAPSHOTS = 60;
const DEFAULT_MAX_AGE_MS = 30 * 60_000;
const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_SAMPLE_INTERVAL_MS = 5_000;

const FIXED_GROUPS: readonly ResourceProcessGroupName[] = [
  "host",
  "pty-holder",
  "agent-holder",
  "computer-daemon",
  "terminals",
  "agents",
];

interface StoredSnapshot {
  snapshot: HostResourceSnapshot;
  approxBytes: number;
}

export class ResourceTelemetryCollector {
  private readonly maxSnapshots: number;
  private readonly maxAgeMs: number;
  private readonly maxBytes: number;
  private readonly sampleIntervalMs: number;
  private readonly now: () => number;
  private readonly collectGroups: () => readonly ProcessIdentityRef[];
  private readonly getEventLoop: () => EventLoopDelaySnapshot | null;
  private readonly getGitLimiter: () => GitLimiterMetrics | null;
  private readonly getWatcher: () => WorkspaceWatcherDiagnostics | null;
  private readonly getMemoryPressure: () => Promise<MemoryPressureSnapshot | null>;
  private readonly generation = Date.now();
  private readonly hostStartTimeMs: number;
  private seq = 0;
  private lastCpuUsage = process.cpuUsage();
  private readonly history: StoredSnapshot[] = [];
  private retainedBytes = 0;
  private readonly subscribers = new Set<(snap: HostResourceSnapshot) => void>();
  private timer: NodeJS.Timeout | null = null;
  private inFlightSample: Promise<HostResourceSnapshot> | null = null;
  private closed = false;

  constructor(options: ResourceTelemetryOptions = {}) {
    this.now = options.now ?? Date.now;
    this.hostStartTimeMs = Math.round(this.now() - process.uptime() * 1000);
    this.maxSnapshots = Math.max(1, options.bounds?.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS);
    this.maxAgeMs = Math.max(1_000, options.bounds?.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
    this.maxBytes = Math.max(4_096, options.bounds?.maxBytes ?? DEFAULT_MAX_BYTES);
    this.sampleIntervalMs = Math.max(250, options.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS);
    this.collectGroups = options.collectGroups ?? (() => []);
    this.getEventLoop = options.getEventLoop ?? (() => null);
    this.getGitLimiter = options.getGitLimiter ?? (() => null);
    this.getWatcher = options.getWatcher ?? (() => null);
    this.getMemoryPressure = options.getMemoryPressure ?? (async () => null);
  }

  /** Number of active live diagnostics subscribers (0 means zero background sampling). */
  get subscriberCount(): number {
    return this.subscribers.size;
  }

  /** True only while at least one live diagnostics subscriber is attached. */
  get isSampling(): boolean {
    return this.timer !== null;
  }

  subscribe(listener: (snap: HostResourceSnapshot) => void): () => void {
    if (this.closed) return () => {};
    this.subscribers.add(listener);
    this.reconcileTimer();
    return () => {
      this.subscribers.delete(listener);
      this.reconcileTimer();
    };
  }

  /** Collects a single on-demand snapshot (coalescing concurrent calls to preserve monotonic seq & CPU deltas). */
  sampleNow(): Promise<HostResourceSnapshot> {
    if (this.inFlightSample) return this.inFlightSample;
    const run = this.sampleOnce().finally(() => {
      if (this.inFlightSample === run) {
        this.inFlightSample = null;
      }
    });
    this.inFlightSample = run;
    return run;
  }

  private async sampleOnce(): Promise<HostResourceSnapshot> {
    const mem = process.memoryUsage();
    const cpuDelta = process.cpuUsage(this.lastCpuUsage);
    this.lastCpuUsage = process.cpuUsage();

    const rawRefs = this.collectGroups();
    // Deduplicate by (group, pid, startTimeMs) so PID reuse across snapshots cannot alias.
    const seenKeys = new Set<string>();
    const counts = new Map<ResourceProcessGroupName, number>();
    for (const group of FIXED_GROUPS) counts.set(group, 0);
    counts.set("host", 1);

    for (const ref of rawRefs) {
      if (!Number.isInteger(ref.pid) || ref.pid <= 0) continue;
      if (ref.group === "host" && ref.pid === process.pid) continue;
      const key = `${ref.group}:${ref.pid}:${ref.startTimeMs ?? 0}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      counts.set(ref.group, (counts.get(ref.group) ?? 0) + 1);
    }

    const groups: ProcessGroupTotals[] = FIXED_GROUPS.map((group) => ({
      group,
      count: counts.get(group) ?? 0,
      rssBytes: group === "host" ? mem.rss : null,
      cpuUserMs: group === "host" ? Math.round((cpuDelta.user / 1000) * 100) / 100 : null,
      cpuSystemMs: group === "host" ? Math.round((cpuDelta.system / 1000) * 100) / 100 : null,
    }));

    const memoryPressure = await this.getMemoryPressure().catch(() => null);
    const sampledAt = this.now();
    const snapshot: HostResourceSnapshot = {
      generation: this.generation,
      seq: ++this.seq,
      sampledAt,
      uptimeSec: Math.round(process.uptime()),
      hostProcess: {
        pid: process.pid,
        startTimeMs: this.hostStartTimeMs,
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        externalBytes: mem.external,
        cpuUserDeltaMs: Math.round((cpuDelta.user / 1000) * 100) / 100,
        cpuSystemDeltaMs: Math.round((cpuDelta.system / 1000) * 100) / 100,
      },
      groups,
      eventLoop: this.getEventLoop(),
      gitLimiter: this.getGitLimiter(),
      watcher: this.getWatcher(),
      memoryPressure,
    };

    if (this.closed) return snapshot;

    const approxBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
    this.history.push({ snapshot, approxBytes });
    this.retainedBytes += approxBytes;
    this.evictHistory(sampledAt);

    for (const listener of this.subscribers) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber failures.
      }
    }
    return snapshot;
  }

  getHistory(): readonly HostResourceSnapshot[] {
    this.evictHistory(this.now());
    return this.history.map((item) => item.snapshot);
  }

  getHistoryStats(): { count: number; retainedBytes: number; generation: number } {
    return {
      count: this.history.length,
      retainedBytes: this.retainedBytes,
      generation: this.generation,
    };
  }

  close(): void {
    this.closed = true;
    this.subscribers.clear();
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private reconcileTimer(): void {
    if (this.closed || this.subscribers.size === 0) {
      if (this.timer !== null) {
        clearInterval(this.timer);
        this.timer = null;
      }
      return;
    }
    if (this.timer === null) {
      this.timer = setInterval(() => {
        void this.sampleNow();
      }, this.sampleIntervalMs);
      this.timer.unref?.();
    }
  }

  private evictHistory(nowMs: number): void {
    while (this.history.length > 0) {
      const oldest = this.history[0];
      if (!oldest) break;
      const tooMany = this.history.length > this.maxSnapshots;
      const tooOld = nowMs - oldest.snapshot.sampledAt > this.maxAgeMs;
      const tooLarge = this.retainedBytes > this.maxBytes && this.history.length > 1;
      if (!tooMany && !tooOld && !tooLarge) break;
      this.history.shift();
      this.retainedBytes = Math.max(0, this.retainedBytes - oldest.approxBytes);
    }
  }
}
