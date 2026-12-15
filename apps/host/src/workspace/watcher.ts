// Bounded, ref-counted filesystem and Git metadata watcher for actively inspected Workspaces.
// Emits debounced ephemeral invalidation signals so Changes, DiffView and Files stay fresh in real time.
//
// Cross-platform reliability hardening:
// - Linux: uses an ignore-pruned directory-only watcher (never Node's JS-level `fs.watch({ recursive: true })`
//   which exhausts inotify watches on `node_modules`/`.git`/`target`), bounded by `maxDirWatchers` with
//   trailing-debounced subtree topology repair on directory creation/rename.
// - macOS / Windows: uses a single native recursive watcher per root with async `lstat` concurrency capping (32)
//   so bursts never block the event loop or saturate libuv's shared threadpool.
// - All platforms: verifies `.git` watchers via an ephemeral non-polluting canary probe, automatically enters
//   exponential-backoff degraded polling (5s -> 60s, resetting to 5s on change) on watcher/canary failure,
//   exposes aggregate diagnostics, and provides generation-fenced awaited teardown barriers (`dropWorkspaceAsync` / `closeAsync`).
import { randomBytes } from "node:crypto";
import {
  type Dirent,
  existsSync,
  type FSWatcher,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  watch,
} from "node:fs";
import { lstat, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { WorkspaceChangesStreamEvent } from "@ramulus/core";

export type WorkspaceDirtyReason = WorkspaceChangesStreamEvent["reason"];

export interface WorkspaceWatcherDiagnostics {
  readonly platform: NodeJS.Platform;
  readonly activeObservations: number;
  readonly watchedHandles: number;
  readonly degradedWorkspaces: number;
  readonly pendingStats: number;
  readonly failureCount: number;
  readonly canaryFailures: number;
}

export interface WorkspaceWatcherOptions {
  resolveWorkspace: (
    workspaceId: string,
  ) => { id: string; path: string; archived: boolean; unavailable: string | null } | null;
  onDirty: (
    workspaceId: string,
    workspacePath: string,
    reason: WorkspaceDirtyReason,
    paths?: string[],
    fileSizes?: Record<string, number | null>,
  ) => void;
  maxWatched?: number;
  idleTtlMs?: number;
  debounceMs?: number;
  maxWaitMs?: number;
  /** Override OS platform behavior (mainly for deterministic cross-platform tests). */
  platform?: NodeJS.Platform;
  /** Maximum per-workspace directory watchers in Linux pruned-tree mode (default 4096). */
  maxDirWatchers?: number;
  /** Maximum concurrent async `lstat` calls across all watched workspaces (default 32). */
  maxConcurrentStats?: number;
  /** Enable one-shot `.git` canary round-trip verification (default true). */
  enableCanary?: boolean;
  /** Timeout waiting for `.git` canary event before degrading to polling (default 1500ms). */
  canaryTimeoutMs?: number;
  /** Initial degraded polling interval in ms (default 5000ms). */
  degradedPollBaseMs?: number;
  /** Maximum degraded polling interval in ms (default 60000ms). */
  degradedPollMaxMs?: number;
}

interface LinuxDirWatcherRecord {
  watcher: FSWatcher;
  dev: number;
  ino: number;
}

interface WatchedEntry {
  generation: number;
  workspaceId: string;
  path: string;
  gitDir: string | null;
  commonDir: string | null;
  watchers: Set<FSWatcher>;
  linuxDirWatchers: Map<string, LinuxDirWatcherRecord>;
  streams: Set<string>;
  lastTouchedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  maxWaitTimer: ReturnType<typeof setTimeout> | null;
  repairTimer: ReturnType<typeof setTimeout> | null;
  canaryTimer: ReturnType<typeof setTimeout> | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
  pendingReason: WorkspaceDirtyReason | null;
  pendingPaths: Set<string> | null;
  pendingRepairDirs: Set<string>;
  apiPaths: Set<string>;
  inFlightOps: Set<Promise<unknown>>;
  canaryName: string | null;
  canarySeen: boolean;
  degraded: boolean;
  degradedReason: string | null;
  pollIntervalMs: number;
  lastPollFingerprint: string | null;
  disposed: boolean;
}

const DEFAULT_MAX_WATCHED = 8;
const DEFAULT_IDLE_TTL_MS = 3 * 60_000;
const DEFAULT_DEBOUNCE_MS = 280;
const DEFAULT_MAX_WAIT_MS = 1_200;
const DEFAULT_MAX_DIR_WATCHERS = 4_096;
const DEFAULT_MAX_CONCURRENT_STATS = 32;
const DEFAULT_CANARY_TIMEOUT_MS = 1_500;
const DEFAULT_DEGRADED_POLL_BASE_MS = 5_000;
const DEFAULT_DEGRADED_POLL_MAX_MS = 60_000;
const LINUX_REPAIR_DEBOUNCE_MS = 150;
const CANARY_PREFIX = ".ramulus-watch-canary-";

const IGNORED_PATH_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".turbo",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  ".parcel-cache",
  ".pnpm-store",
  "__pycache__",
  ".venv",
  "target",
  ".DS_Store",
]);

const INTERESTING_GIT_FILES = new Set([
  "HEAD",
  "index",
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "ORIG_HEAD",
  "packed-refs",
]);

function normalizeWatchName(raw: string | Buffer | null | undefined): string {
  if (!raw) return "";
  return String(raw).replaceAll("\\", "/").replace(/^\/+/, "");
}

function isIgnoredWorkspaceRelPath(raw: string | Buffer | null | undefined): boolean {
  const name = normalizeWatchName(raw);
  if (!name) return false;
  const parts = name.split("/");
  for (const part of parts) {
    if (IGNORED_PATH_SEGMENTS.has(part)) return true;
  }
  const base = parts[parts.length - 1] ?? "";
  if (
    base.endsWith(".swp") ||
    base.endsWith(".swo") ||
    base.endsWith(".tmp") ||
    base.endsWith("~") ||
    base.startsWith(".#") ||
    base === "4913"
  ) {
    return true;
  }
  return false;
}

function isRelevantGitDirFile(raw: string | Buffer | null | undefined): boolean {
  const name = normalizeWatchName(raw);
  if (!name) return true;
  if (name.startsWith(CANARY_PREFIX)) return false;
  if (name.endsWith(".lock")) return false;
  const top = name.split("/")[0] ?? "";
  return INTERESTING_GIT_FILES.has(top);
}

function isRelevantGitRefFile(raw: string | Buffer | null | undefined): boolean {
  const name = normalizeWatchName(raw);
  if (!name) return true;
  return !name.endsWith(".lock");
}

function resolveGitDirs(root: string): { gitDir: string; commonDir: string } | null {
  const dotGit = join(root, ".git");
  try {
    const st = statSync(dotGit);
    let gitDir: string;
    if (st.isDirectory()) {
      gitDir = realpathSync(dotGit);
    } else if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (!m?.[1]) return null;
      gitDir = realpathSync(resolve(root, m[1].trim()));
    } else {
      return null;
    }
    let commonDir = gitDir;
    const commonFile = join(gitDir, "commondir");
    if (existsSync(commonFile)) {
      const rel = readFileSync(commonFile, "utf8").trim();
      if (rel) commonDir = realpathSync(resolve(gitDir, rel));
    } else if (/[\\/]worktrees[\\/][^\\/]+$/.test(gitDir)) {
      commonDir = realpathSync(resolve(gitDir, "..", ".."));
    }
    return { gitDir, commonDir };
  } catch {
    return null;
  }
}

/** Bounds concurrent async `fs.lstat` / `fs.stat` calls so watcher bursts never starve libuv's shared threadpool. */
class AsyncStatLimiter {
  private readonly maxConcurrent: number;
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(maxConcurrent: number) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  get pending(): number {
    return this.active + this.queue.length;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    while (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolveWait) => {
        this.queue.push(resolveWait);
      });
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      next?.();
    }
  }
}

/** True only for OS-level descriptor / inotify watch exhaustion (never single-subdir EACCES/EPERM). */
function isResourceLimitError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "EMFILE" || code === "ENOSPC" || code === "ENFILE";
}

const POLL_MAX_DEPTH = 4;
const POLL_MAX_ENTRIES = 256;

async function computePollFingerprint(entry: WatchedEntry, statLimiter: AsyncStatLimiter): Promise<string> {
  const parts: string[] = [];
  const sampleStat = async (target: string) =>
    statLimiter.run(async () => {
      try {
        const st = await stat(target);
        return `${st.size}:${Math.floor(st.mtimeMs)}`;
      } catch {
        return "0";
      }
    });

  parts.push(await sampleStat(entry.path));
  if (entry.gitDir) {
    parts.push(await sampleStat(join(entry.gitDir, "HEAD")));
    parts.push(await sampleStat(join(entry.gitDir, "index")));
  }
  if (entry.commonDir) {
    parts.push(await sampleStat(join(entry.commonDir, "packed-refs")));
  }
  // Bounded shallow BFS walk (depth <= 4, <= 256 entries, skipping ignored dirs) so degraded polling
  // detects nested source edits without walking `node_modules` or huge build artifacts.
  const queue: Array<{ dir: string; depth: number }> = [{ dir: entry.path, depth: 0 }];
  let scanned = 0;
  while (queue.length > 0 && scanned < POLL_MAX_ENTRIES) {
    const cur = queue.shift();
    if (!cur) break;
    let dirents: Dirent[];
    try {
      dirents = await readdir(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (scanned >= POLL_MAX_ENTRIES) break;
      if (IGNORED_PATH_SEGMENTS.has(dirent.name) || dirent.isSymbolicLink()) continue;
      const full = join(cur.dir, dirent.name);
      const rel = relative(entry.path, full).replaceAll("\\", "/");
      scanned += 1;
      parts.push(`${rel}=${await sampleStat(full)}`);
      if (dirent.isDirectory() && cur.depth + 1 < POLL_MAX_DEPTH) {
        queue.push({ dir: full, depth: cur.depth + 1 });
      }
    }
  }
  parts.push(`n=${scanned}`);
  return parts.join("|");
}

export class WorkspaceChangesWatcher {
  private readonly resolveWorkspace: WorkspaceWatcherOptions["resolveWorkspace"];
  private readonly onDirty: WorkspaceWatcherOptions["onDirty"];
  private readonly maxWatched: number;
  private readonly idleTtlMs: number;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly maxDirWatchers: number;
  private readonly enableCanary: boolean;
  private readonly canaryTimeoutMs: number;
  private readonly degradedPollBaseMs: number;
  private readonly degradedPollMaxMs: number;
  private readonly statLimiter: AsyncStatLimiter;
  private readonly entries = new Map<string, WatchedEntry>();
  private readonly streamTargets = new Map<string, string>();
  /** Class-level draining ops set so `dropWorkspaceAsync` / `closeAsync` wait even for previously dropped entries. */
  private readonly drainingOps = new Set<Promise<unknown>>();
  private readonly drainingByWorkspace = new Map<string, Set<Promise<unknown>>>();
  private generationSeq = 0;
  private failureCount = 0;
  private canaryFailures = 0;
  private closed = false;

  constructor(options: WorkspaceWatcherOptions) {
    this.resolveWorkspace = options.resolveWorkspace;
    this.onDirty = options.onDirty;
    this.maxWatched = Math.max(1, options.maxWatched ?? DEFAULT_MAX_WATCHED);
    this.idleTtlMs = Math.max(5_000, options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS);
    this.debounceMs = Math.max(20, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.maxWaitMs = Math.max(this.debounceMs, options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
    this.platform = options.platform ?? process.platform;
    this.maxDirWatchers = Math.max(1, options.maxDirWatchers ?? DEFAULT_MAX_DIR_WATCHERS);
    this.statLimiter = new AsyncStatLimiter(options.maxConcurrentStats ?? DEFAULT_MAX_CONCURRENT_STATS);
    this.enableCanary = options.enableCanary ?? true;
    this.canaryTimeoutMs = Math.max(100, options.canaryTimeoutMs ?? DEFAULT_CANARY_TIMEOUT_MS);
    this.degradedPollBaseMs = Math.max(50, options.degradedPollBaseMs ?? DEFAULT_DEGRADED_POLL_BASE_MS);
    this.degradedPollMaxMs = Math.max(
      this.degradedPollBaseMs,
      options.degradedPollMaxMs ?? DEFAULT_DEGRADED_POLL_MAX_MS,
    );
  }

  /** Pins an SSE stream to watch a workspace (or clears the pin when `workspaceId` is null). */
  setStreamWorkspace(streamKey: string, workspaceId: string | null): void {
    if (this.closed || !streamKey) return;
    const prev = this.streamTargets.get(streamKey) ?? null;
    if (prev === workspaceId) {
      if (workspaceId) this.touchWorkspace(workspaceId);
      return;
    }
    if (prev) {
      this.streamTargets.delete(streamKey);
      const prevEntry = this.entries.get(prev);
      if (prevEntry) {
        prevEntry.streams.delete(streamKey);
        this.armIdleTimer(prevEntry);
      }
    }
    if (!workspaceId) return;
    const entry = this.ensureEntry(workspaceId);
    if (!entry) return;
    this.streamTargets.set(streamKey, workspaceId);
    entry.streams.add(streamKey);
    this.clearIdleTimer(entry);
  }

  /** Releases a stream's watch pin when its SSE connection closes. */
  removeStream(streamKey: string): void {
    const prev = this.streamTargets.get(streamKey);
    if (!prev) return;
    this.streamTargets.delete(streamKey);
    const entry = this.entries.get(prev);
    if (!entry) return;
    entry.streams.delete(streamKey);
    this.armIdleTimer(entry);
  }

  /** Keeps a workspace watcher warm briefly after `/changes` or `/diff` reads even without a stream pin. */
  touchWorkspace(workspaceId: string): void {
    if (this.closed || !workspaceId) return;
    const entry = this.ensureEntry(workspaceId);
    if (!entry) return;
    entry.lastTouchedAt = Date.now();
    if (entry.streams.size === 0) this.armIdleTimer(entry);
  }

  /** Drops any active watcher for a workspace (e.g., when archived or removed). */
  dropWorkspace(workspaceId: string): void {
    const entry = this.entries.get(workspaceId);
    if (!entry) return;
    void Promise.allSettled(this.disposeEntry(entry));
  }

  /**
   * Awaited teardown barrier for a single workspace: once resolved, no native handle, timer,
   * queued stat, canary probe, or pending callback for that workspace can fire.
   */
  async dropWorkspaceAsync(workspaceId: string): Promise<void> {
    const entry = this.entries.get(workspaceId);
    const pending: Promise<unknown>[] = entry ? this.disposeEntry(entry) : [];
    const previouslyDraining = this.drainingByWorkspace.get(workspaceId);
    if (previouslyDraining) pending.push(...previouslyDraining);
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  /** Merges any concurrent watcher paths before the API publishes its own invalidation. */
  acknowledgeMutation(workspaceId: string, paths?: string[], reason?: WorkspaceDirtyReason): string[] | undefined {
    const entry = this.entries.get(workspaceId);
    if (!entry) return paths;
    if (reason === "git" && entry.pendingReason === "fs") return paths;
    for (const path of paths ?? []) entry.apiPaths.add(path);
    if (entry.apiPaths.size > 64) entry.apiPaths.clear();
    const combined = paths && entry.pendingPaths ? [...new Set([...paths, ...entry.pendingPaths])] : undefined;
    this.clearDebounceTimers(entry);
    entry.pendingReason = null;
    entry.pendingPaths = new Set();
    return combined;
  }

  activeCount(): number {
    return this.entries.size;
  }

  /** Returns whether a currently watched workspace has degraded into bounded polling. */
  isDegraded(workspaceId: string): boolean {
    return this.entries.get(workspaceId)?.degraded ?? false;
  }

  /** Aggregate runtime health diagnostics for System Doctor and telemetry endpoints. */
  getDiagnostics(): WorkspaceWatcherDiagnostics {
    let watchedHandles = 0;
    let degradedWorkspaces = 0;
    for (const entry of this.entries.values()) {
      watchedHandles += entry.watchers.size;
      if (entry.degraded) degradedWorkspaces += 1;
    }
    return {
      platform: this.platform,
      activeObservations: this.entries.size,
      watchedHandles,
      degradedWorkspaces,
      pendingStats: this.statLimiter.pending,
      failureCount: this.failureCount,
      canaryFailures: this.canaryFailures,
    };
  }

  close(): void {
    this.closed = true;
    this.streamTargets.clear();
    for (const entry of [...this.entries.values()]) {
      void Promise.allSettled(this.disposeEntry(entry));
    }
    this.entries.clear();
  }

  /** Awaited teardown barrier for the entire watcher service. */
  async closeAsync(): Promise<void> {
    this.closed = true;
    this.streamTargets.clear();
    const pending: Promise<unknown>[] = [...this.drainingOps];
    for (const entry of [...this.entries.values()]) {
      pending.push(...this.disposeEntry(entry));
    }
    this.entries.clear();
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  private trackOp<T>(entry: WatchedEntry, promise: Promise<T>): Promise<T> {
    const safe = promise.catch(() => undefined);
    entry.inFlightOps.add(safe);
    this.drainingOps.add(safe);
    let wsOps = this.drainingByWorkspace.get(entry.workspaceId);
    if (!wsOps) {
      wsOps = new Set();
      this.drainingByWorkspace.set(entry.workspaceId, wsOps);
    }
    wsOps.add(safe);
    void safe.finally(() => {
      entry.inFlightOps.delete(safe);
      this.drainingOps.delete(safe);
      const set = this.drainingByWorkspace.get(entry.workspaceId);
      if (set) {
        set.delete(safe);
        if (set.size === 0) this.drainingByWorkspace.delete(entry.workspaceId);
      }
    });
    return promise;
  }

  private isEntryLive(entry: WatchedEntry): boolean {
    return !this.closed && !entry.disposed && this.entries.get(entry.workspaceId) === entry;
  }

  private attachWatcher(
    entry: WatchedEntry,
    dirPath: string,
    recursive: boolean,
    onEvent: (filename: string | Buffer | null) => void,
    onError?: (err: unknown) => void,
  ): FSWatcher | null {
    try {
      const watcher = watch(dirPath, { recursive, persistent: false }, (_event, filename) => {
        if (!this.isEntryLive(entry)) return;
        onEvent(filename ?? null);
      });
      watcher.on("error", (err) => {
        try {
          watcher.close();
        } catch {
          // Ignore close error on already-failed watcher.
        }
        entry.watchers.delete(watcher);
        if (!this.isEntryLive(entry)) return;
        this.failureCount += 1;
        onError?.(err);
      });
      entry.watchers.add(watcher);
      return watcher;
    } catch (err) {
      this.failureCount += 1;
      onError?.(err);
      return null;
    }
  }

  private attachLinuxPrunedTree(entry: WatchedEntry, startDir: string): boolean {
    const stack = [startDir];
    while (stack.length > 0) {
      const dir = stack.pop();
      if (!dir) continue;
      let dirStat: ReturnType<typeof statSync>;
      try {
        dirStat = statSync(dir);
      } catch {
        continue;
      }
      if (!dirStat.isDirectory()) continue;

      const existing = entry.linuxDirWatchers.get(dir);
      if (existing) {
        if (existing.dev === dirStat.dev && existing.ino === dirStat.ino) {
          continue;
        }
        // Directory was replaced/swapped atomically (new inode): close stale handle and re-watch!
        try {
          existing.watcher.close();
        } catch {
          // Ignore close error.
        }
        entry.watchers.delete(existing.watcher);
        entry.linuxDirWatchers.delete(dir);
      }

      if (entry.linuxDirWatchers.size >= this.maxDirWatchers) {
        this.enterDegradedPolling(entry, "linux_watcher_cap");
        return false;
      }

      const relDir = relative(entry.path, dir).replaceAll("\\", "/");
      if (relDir && isIgnoredWorkspaceRelPath(relDir)) continue;

      let hitFatalLimit = false;
      const w = this.attachWatcher(
        entry,
        dir,
        false,
        (filename) => {
          const base = normalizeWatchName(filename);
          const relPath = relDir ? (base ? `${relDir}/${base}` : relDir) : base;
          if (isIgnoredWorkspaceRelPath(relPath)) return;
          if (relPath && entry.pendingPaths) {
            entry.pendingPaths.add(relPath);
            if (entry.pendingPaths.size > 64) entry.pendingPaths = null;
          } else {
            entry.pendingPaths = null;
          }
          if (base) {
            this.scheduleLinuxSubtreeRepair(entry, join(dir, base));
          }
          this.scheduleDirty(entry, "fs");
        },
        (err) => {
          entry.linuxDirWatchers.delete(dir);
          if (isResourceLimitError(err)) {
            hitFatalLimit = true;
            this.enterDegradedPolling(entry, "linux_watcher_limit");
          }
        },
      );
      if (!w) {
        if (hitFatalLimit || entry.degraded) return false;
        // Missing/disappearing or unreadable (EACCES) subdirectory is skipped without degrading healthy tree.
        continue;
      }
      entry.linuxDirWatchers.set(dir, { watcher: w, dev: dirStat.dev, ino: dirStat.ino });

      let dirents: Dirent[];
      try {
        dirents = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of dirents) {
        if (!d.isDirectory() || d.isSymbolicLink()) continue;
        if (IGNORED_PATH_SEGMENTS.has(d.name)) continue;
        stack.push(join(dir, d.name));
      }
    }
    return true;
  }

  private scheduleLinuxSubtreeRepair(entry: WatchedEntry, candidatePath: string): void {
    if (!this.isEntryLive(entry) || entry.degraded) return;
    entry.pendingRepairDirs.add(candidatePath);
    if (entry.repairTimer !== null) return;
    entry.repairTimer = setTimeout(() => {
      entry.repairTimer = null;
      if (!this.isEntryLive(entry) || entry.degraded) return;
      const targets = [...entry.pendingRepairDirs];
      entry.pendingRepairDirs.clear();
      void this.trackOp(
        entry,
        (async () => {
          for (const target of targets) {
            if (!this.isEntryLive(entry) || entry.degraded) return;
            const st = await this.statLimiter.run(() => lstat(target).catch(() => null));
            if (!this.isEntryLive(entry) || entry.degraded) return;
            if (!st) {
              // Prune watchers for removed directory subtrees.
              for (const [watchedDir, rec] of [...entry.linuxDirWatchers.entries()]) {
                if (
                  watchedDir === target ||
                  watchedDir.startsWith(`${target}/`) ||
                  watchedDir.startsWith(`${target}\\`)
                ) {
                  try {
                    rec.watcher.close();
                  } catch {
                    // Ignore close error.
                  }
                  entry.watchers.delete(rec.watcher);
                  entry.linuxDirWatchers.delete(watchedDir);
                }
              }
              continue;
            }
            if (st.isDirectory() && !st.isSymbolicLink()) {
              this.attachLinuxPrunedTree(entry, target);
            }
          }
        })(),
      );
    }, LINUX_REPAIR_DEBOUNCE_MS);
    entry.repairTimer.unref?.();
  }

  private startGitCanary(entry: WatchedEntry): void {
    if (!this.enableCanary || !entry.gitDir || !this.isEntryLive(entry) || entry.degraded) return;
    const canaryName = `${CANARY_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}`;
    const canaryPath = join(entry.gitDir, canaryName);
    entry.canaryName = canaryName;
    entry.canarySeen = false;

    void this.trackOp(
      entry,
      (async () => {
        // Give FSEvents/VirtioFS/inotify a brief settle window so the initial watch registration doesn't race the canary.
        await new Promise((r) => setTimeout(r, 80));
        if (!this.isEntryLive(entry) || entry.degraded) return;
        try {
          await writeFile(canaryPath, "", { flag: "wx", mode: 0o600 });
        } catch {
          // Read-only repo or missing `.git`: skip canary silently without degrading a healthy watcher.
          entry.canaryName = null;
          return;
        }
        await new Promise((r) => setTimeout(r, 20));
        try {
          await unlink(canaryPath);
        } catch {
          // Ignore best-effort cleanup error.
        }
        if (!this.isEntryLive(entry) || entry.canarySeen || entry.degraded) return;
        entry.canaryTimer = setTimeout(() => {
          entry.canaryTimer = null;
          if (!this.isEntryLive(entry) || entry.canarySeen || entry.degraded) return;
          this.canaryFailures += 1;
          this.enterDegradedPolling(entry, "git_canary_timeout");
        }, this.canaryTimeoutMs);
        entry.canaryTimer.unref?.();
      })(),
    );
  }

  private enterDegradedPolling(entry: WatchedEntry, reason: string): void {
    if (!this.isEntryLive(entry) || entry.degraded) return;
    entry.degraded = true;
    entry.degradedReason = reason;
    entry.pollIntervalMs = this.degradedPollBaseMs;
    if (entry.canaryTimer !== null) {
      clearTimeout(entry.canaryTimer);
      entry.canaryTimer = null;
    }
    if (entry.repairTimer !== null) {
      clearTimeout(entry.repairTimer);
      entry.repairTimer = null;
    }
    // Release partial/broken handles so we don't leak descriptors while polling.
    for (const watcher of [...entry.watchers]) {
      try {
        watcher.close();
      } catch {
        // Ignore close error.
      }
    }
    entry.watchers.clear();
    entry.linuxDirWatchers.clear();
    this.scheduleNextDegradedPoll(entry, true);
  }

  private scheduleNextDegradedPoll(entry: WatchedEntry, immediateBaseline = false): void {
    if (!this.isEntryLive(entry) || !entry.degraded) return;
    if (entry.pollTimer !== null) {
      clearTimeout(entry.pollTimer);
      entry.pollTimer = null;
    }
    const delay = immediateBaseline ? 0 : entry.pollIntervalMs;
    entry.pollTimer = setTimeout(() => {
      entry.pollTimer = null;
      if (!this.isEntryLive(entry) || !entry.degraded) return;
      void this.trackOp(
        entry,
        (async () => {
          const nextFp = await computePollFingerprint(entry, this.statLimiter);
          if (!this.isEntryLive(entry) || !entry.degraded) return;
          if (entry.lastPollFingerprint === null) {
            entry.lastPollFingerprint = nextFp;
            this.scheduleNextDegradedPoll(entry, false);
            return;
          }
          if (nextFp !== entry.lastPollFingerprint) {
            entry.lastPollFingerprint = nextFp;
            entry.pollIntervalMs = this.degradedPollBaseMs;
            entry.pendingPaths = null;
            this.scheduleDirty(entry, "fs");
          } else {
            entry.pollIntervalMs = Math.min(this.degradedPollMaxMs, entry.pollIntervalMs * 2);
          }
          this.scheduleNextDegradedPoll(entry, false);
        })(),
      );
    }, delay);
    entry.pollTimer.unref?.();
  }

  private ensureEntry(workspaceId: string): WatchedEntry | null {
    const ws = this.resolveWorkspace(workspaceId);
    if (!ws || ws.archived || ws.unavailable) {
      this.dropWorkspace(workspaceId);
      return null;
    }
    const normalizedPath = resolve(ws.path);
    const existing = this.entries.get(workspaceId);
    if (existing) {
      if (existing.path === normalizedPath) {
        existing.lastTouchedAt = Date.now();
        return existing;
      }
      void Promise.allSettled(this.disposeEntry(existing));
    }
    this.evictIfNeeded();
    const gitDirs = resolveGitDirs(normalizedPath);
    const entry: WatchedEntry = {
      generation: ++this.generationSeq,
      workspaceId,
      path: normalizedPath,
      gitDir: gitDirs?.gitDir ?? null,
      commonDir: gitDirs?.commonDir ?? null,
      watchers: new Set(),
      linuxDirWatchers: new Map(),
      streams: new Set(),
      lastTouchedAt: Date.now(),
      idleTimer: null,
      debounceTimer: null,
      maxWaitTimer: null,
      repairTimer: null,
      canaryTimer: null,
      pollTimer: null,
      pendingReason: null,
      pendingPaths: new Set(),
      pendingRepairDirs: new Set(),
      apiPaths: new Set(),
      inFlightOps: new Set(),
      canaryName: null,
      canarySeen: false,
      degraded: false,
      degradedReason: null,
      pollIntervalMs: this.degradedPollBaseMs,
      lastPollFingerprint: null,
      disposed: false,
    };
    this.entries.set(workspaceId, entry);

    if (this.platform === "linux") {
      this.attachLinuxPrunedTree(entry, normalizedPath);
    } else {
      const rootWatcher = this.attachWatcher(
        entry,
        normalizedPath,
        true,
        (filename) => {
          if (isIgnoredWorkspaceRelPath(filename)) return;
          const path = normalizeWatchName(filename);
          if (path && entry.pendingPaths) {
            entry.pendingPaths.add(path);
            if (entry.pendingPaths.size > 64) entry.pendingPaths = null;
          } else {
            entry.pendingPaths = null;
          }
          this.scheduleDirty(entry, "fs");
        },
        () => {
          // Any fatal error on the primary root watcher degrades into bounded polling so the workspace never goes blind.
          this.enterDegradedPolling(entry, "root_watcher_error");
        },
      );
      if (!rootWatcher && !entry.degraded) {
        this.enterDegradedPolling(entry, "root_watcher_unavailable");
      }
    }

    if (!entry.degraded && gitDirs) {
      const gitDirWatcher = this.attachWatcher(
        entry,
        gitDirs.gitDir,
        false,
        (filename) => {
          const name = normalizeWatchName(filename);
          if (entry.canaryName && name === entry.canaryName) {
            entry.canarySeen = true;
            if (entry.canaryTimer !== null) {
              clearTimeout(entry.canaryTimer);
              entry.canaryTimer = null;
            }
            return;
          }
          if (!isRelevantGitDirFile(filename)) return;
          this.scheduleDirty(entry, "git");
        },
        () => {
          this.enterDegradedPolling(entry, "git_watcher_error");
        },
      );

      if (gitDirWatcher) {
        this.startGitCanary(entry);
      }

      const refsDir = join(gitDirs.commonDir, "refs");
      const headsDir = join(refsDir, "heads");
      if (this.platform === "linux") {
        // Watch refs/heads and refs/remotes plus bounded subdirectories (for slashed branches like `feat/...` and `origin/...`).
        const watchGitRefTree = (rootRefDir: string, maxDirs = 64) => {
          if (!existsSync(rootRefDir)) return;
          const stack = [rootRefDir];
          let attached = 0;
          while (stack.length > 0 && attached < maxDirs) {
            const dir = stack.pop();
            if (!dir) continue;
            const w = this.attachWatcher(entry, dir, false, (filename) => {
              if (!isRelevantGitRefFile(filename)) return;
              this.scheduleDirty(entry, "git");
            });
            if (!w) continue;
            attached += 1;
            try {
              for (const d of readdirSync(dir, { withFileTypes: true })) {
                if (d.isDirectory() && !d.isSymbolicLink()) stack.push(join(dir, d.name));
              }
            } catch {
              // Ignore disappearing ref subdirs.
            }
          }
        };
        watchGitRefTree(headsDir);
        watchGitRefTree(join(refsDir, "remotes"));
      } else if (existsSync(refsDir)) {
        this.attachWatcher(entry, refsDir, true, (filename) => {
          if (!isRelevantGitRefFile(filename)) return;
          this.scheduleDirty(entry, "git");
        });
      } else if (existsSync(headsDir)) {
        this.attachWatcher(entry, headsDir, false, (filename) => {
          if (!isRelevantGitRefFile(filename)) return;
          this.scheduleDirty(entry, "git");
        });
      }
    }

    if (entry.watchers.size === 0 && !entry.degraded) {
      this.entries.delete(workspaceId);
      return null;
    }
    return entry;
  }

  private scheduleDirty(entry: WatchedEntry, reason: WorkspaceDirtyReason): void {
    if (!this.isEntryLive(entry)) return;
    entry.pendingReason = entry.pendingReason === "fs" || reason === "fs" ? "fs" : reason;

    const flush = () => {
      this.clearDebounceTimers(entry);
      const nextReason = entry.pendingReason;
      entry.pendingReason = null;
      if (!nextReason || !this.isEntryLive(entry)) return;
      const paths = entry.pendingPaths?.size ? [...entry.pendingPaths] : undefined;
      entry.pendingPaths = new Set();

      const pathsToStat: string[] = [];
      for (const p of paths ?? []) {
        if (entry.apiPaths.delete(p)) pathsToStat.push(p);
      }

      if (pathsToStat.length === 0) {
        this.onDirty(entry.workspaceId, entry.path, nextReason, paths, undefined);
        return;
      }

      // Async concurrency-bounded lstat prevents blocking the event loop or saturating libuv.
      const generation = entry.generation;
      void this.trackOp(
        entry,
        (async () => {
          const pairs = await Promise.all(
            pathsToStat.map(async (relPath): Promise<[string, number | null] | null> => {
              const target = join(entry.path, relPath);
              return this.statLimiter.run(async () => {
                try {
                  const st = await lstat(target);
                  return st.isFile() ? [relPath, st.size] : null;
                } catch (err) {
                  return (err as NodeJS.ErrnoException).code === "ENOENT" ? [relPath, null] : null;
                }
              });
            }),
          );
          if (!this.isEntryLive(entry) || entry.generation !== generation) return;
          const sizes: [string, number | null][] = [];
          for (const pair of pairs) {
            if (pair) sizes.push(pair);
          }
          this.onDirty(
            entry.workspaceId,
            entry.path,
            nextReason,
            paths,
            sizes.length ? Object.fromEntries(sizes) : undefined,
          );
        })(),
      );
    };

    if (entry.debounceTimer !== null) clearTimeout(entry.debounceTimer);
    entry.debounceTimer = setTimeout(flush, this.debounceMs);
    entry.debounceTimer.unref?.();

    if (entry.maxWaitTimer === null) {
      entry.maxWaitTimer = setTimeout(flush, this.maxWaitMs);
      entry.maxWaitTimer.unref?.();
    }
  }

  private evictIfNeeded(): void {
    while (this.entries.size >= this.maxWatched) {
      let victim: WatchedEntry | null = null;
      for (const entry of this.entries.values()) {
        if (entry.streams.size > 0) continue;
        if (!victim || entry.lastTouchedAt < victim.lastTouchedAt) victim = entry;
      }
      if (!victim) {
        for (const entry of this.entries.values()) {
          if (!victim || entry.lastTouchedAt < victim.lastTouchedAt) victim = entry;
        }
      }
      if (!victim) break;
      void Promise.allSettled(this.disposeEntry(victim));
    }
  }

  private armIdleTimer(entry: WatchedEntry): void {
    this.clearIdleTimer(entry);
    if (entry.streams.size > 0 || !this.isEntryLive(entry)) return;
    entry.idleTimer = setTimeout(() => {
      if (entry.streams.size === 0 && this.entries.get(entry.workspaceId) === entry) {
        void Promise.allSettled(this.disposeEntry(entry));
      }
    }, this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  private clearIdleTimer(entry: WatchedEntry): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private clearDebounceTimers(entry: WatchedEntry): void {
    if (entry.debounceTimer !== null) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    if (entry.maxWaitTimer !== null) {
      clearTimeout(entry.maxWaitTimer);
      entry.maxWaitTimer = null;
    }
  }

  private disposeEntry(entry: WatchedEntry): Promise<unknown>[] {
    entry.disposed = true;
    this.clearIdleTimer(entry);
    this.clearDebounceTimers(entry);
    if (entry.repairTimer !== null) {
      clearTimeout(entry.repairTimer);
      entry.repairTimer = null;
    }
    if (entry.canaryTimer !== null) {
      clearTimeout(entry.canaryTimer);
      entry.canaryTimer = null;
    }
    if (entry.pollTimer !== null) {
      clearTimeout(entry.pollTimer);
      entry.pollTimer = null;
    }
    this.entries.delete(entry.workspaceId);
    for (const streamKey of entry.streams) {
      if (this.streamTargets.get(streamKey) === entry.workspaceId) {
        this.streamTargets.delete(streamKey);
      }
    }
    entry.streams.clear();
    entry.pendingRepairDirs.clear();
    for (const watcher of entry.watchers) {
      try {
        watcher.close();
      } catch {
        // Ignore close error on already-closed handle.
      }
    }
    entry.watchers.clear();
    entry.linuxDirWatchers.clear();
    return [...entry.inFlightOps];
  }
}
