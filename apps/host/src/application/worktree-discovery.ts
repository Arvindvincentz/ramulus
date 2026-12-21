// High-efficiency, zero-subprocess, event-driven Git Worktree auto-discovery coordinator.
// Reads `<gitCommonDir>/worktrees/{gitdir,HEAD,locked}` directly via bounded stat-fingerprinted scans
// and maintains at most one non-recursive `fs.watch` handle per active Git repository.
import { existsSync, type FSWatcher, lstatSync, realpathSync, statSync, watch } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import {
  classifyDiscoveredWorktrees,
  type DiscoveredWorktree,
  type HostWorktreeDiscoverySettings,
  type HostWorktreeDiscoverySettingsUpdate,
  normalizePathComparisonKey,
  type Project,
  type ProjectWorktreeDiscovery,
  sanitizeHostWorktreeDiscoverySettings,
  suggestWorktreeDisplayName,
  WORKTREE_AUTO_ADOPT_BATCH_LIMIT,
  type Workspace,
  type WorktreeDiscoverySnapshot,
} from "@ramulus/core";
import { newId } from "../util/ids.ts";
import { CommandError } from "./command-error.ts";
import type { CommandStore, FastWorktreeScanResult, WorkspaceDirectory, WorktreeFastScanner } from "./ports.ts";
import { WorktreeLinks } from "./worktree-links.ts";

export interface WorktreeDiscoveryServiceOptions {
  repo: CommandStore;
  hostId: string;
  resolveWorkspaceDirectory: WorkspaceDirectory;
  scanner: WorktreeFastScanner;
  canAutoArchive: (workspace: Workspace) => boolean;
  invalidateWorkspaceCache?: (path?: string) => void;
  invalidateTelemetry?: (repoKey?: string | null) => void;
  now?: () => number;
  maxWatchers?: number;
  debounceMs?: number;
  maxWaitMs?: number;
  cacheTtlMs?: number;
}

interface RepoWatchEntry {
  repoKey: string;
  gitCommonDir: string;
  watchingWorktreesDir: boolean;
  watcher: FSWatcher | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  maxWaitTimer: ReturnType<typeof setTimeout> | null;
  initRetryTimer: ReturnType<typeof setTimeout> | null;
  initRetryCount: number;
}

interface RepoScanCacheEntry {
  fingerprint: string | null;
  result: FastWorktreeScanResult;
  at: number;
}

const DEFAULT_MAX_WATCHERS = 64;
const DEFAULT_DEBOUNCE_MS = 280;
const DEFAULT_MAX_WAIT_MS = 1_400;
const DEFAULT_CACHE_TTL_MS = 2_500;
const MAX_INIT_RETRIES = 5;

function canonicalPath(raw: string): string {
  const abs = resolve(raw);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

// The workspace metadata cache may still say "available" immediately after removal.
// A missing ancestor, a dangling symlink or a permission error is not evidence of removal.
function checkoutGone(path: string): boolean {
  try {
    return !lstatSync(path, { throwIfNoEntry: false }) && statSync(dirname(path)).isDirectory();
  } catch {
    return false;
  }
}

function tryNonRecursiveWatch(dirPath: string, onEvent: (filename: string | null) => void): FSWatcher | null {
  try {
    const watcher = watch(dirPath, { recursive: false, persistent: false }, (_event, filename) => {
      onEvent(filename ? String(filename) : null);
    });
    watcher.on("error", () => {
      try {
        watcher.close();
      } catch {
        // ignore close errors on removed directories
      }
    });
    return watcher;
  } catch {
    return null;
  }
}

function projectDiscoverySignature(res: ProjectWorktreeDiscovery, settings: HostWorktreeDiscoverySettings): string {
  const cand = res.candidates
    .map((c) => `${c.path}:${c.branch ?? ""}:${c.detached ? 1 : 0}:${c.locked ? 1 : 0}`)
    .join("|");
  const ign = res.ignored.map((i) => i.path).join("|");
  return `${settings.mode}#${settings.watchLive ? 1 : 0}#${settings.includeDetached ? 1 : 0}#${res.prunableCount}#${cand}#${ign}`;
}

export class WorktreeDiscoveryService {
  private readonly repo: CommandStore;
  private readonly hostId: string;
  private readonly resolveWorkspaceDirectory: WorkspaceDirectory;
  private readonly scanner: WorktreeFastScanner;
  private readonly canAutoArchive: WorktreeDiscoveryServiceOptions["canAutoArchive"];
  private readonly invalidateWorkspaceCache: ((path?: string) => void) | undefined;
  private readonly invalidateTelemetry: ((repoKey?: string | null) => void) | undefined;
  private readonly now: () => number;
  private readonly maxWatchers: number;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly cacheTtlMs: number;
  private readonly watchers = new Map<string, RepoWatchEntry>();
  private readonly repoScanCache = new Map<string, RepoScanCacheEntry>();
  private readonly lastSignatureByProject = new Map<string, string>();
  private readonly lastMetaByProject = new Map<string, { sig: string; scannedAt: number; scanDurationMs: number }>();
  private started = false;
  private unsubscribeLinks?: () => void;
  private closed = false;

  constructor(options: WorktreeDiscoveryServiceOptions) {
    this.repo = options.repo;
    this.hostId = options.hostId;
    this.resolveWorkspaceDirectory = options.resolveWorkspaceDirectory;
    this.scanner = options.scanner;
    this.canAutoArchive = options.canAutoArchive;
    this.invalidateWorkspaceCache = options.invalidateWorkspaceCache;
    this.invalidateTelemetry = options.invalidateTelemetry;
    this.now = options.now ?? Date.now;
    this.maxWatchers = Math.max(1, options.maxWatchers ?? DEFAULT_MAX_WATCHERS);
    this.debounceMs = Math.max(20, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.maxWaitMs = Math.max(this.debounceMs, options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
  }

  /** Starts lightweight event-driven watchers and performs an initial non-blocking auto-adopt pass when mode is `auto`. */
  start(): void {
    if (this.closed || this.started) return;
    this.started = true;
    const links = new WorktreeLinks(this.repo, this.now);
    this.unsubscribeLinks = this.repo.subscribe((event) => {
      if (event.type === "item.upserted") links.observe(event.item);
      if (event.type === "workspace.upserted") links.tryLink(event.workspace);
    });
    this.reconcileWatchers();
    const settings = this.repo.worktreeDiscoverySettings();
    if (settings.mode === "auto") {
      this.scanAll({ refresh: true, runAutoAdopt: true, reconcileRemoved: true, emitIfChanged: true });
    }
  }

  close(): void {
    this.closed = true;
    this.unsubscribeLinks?.();
    for (const entry of [...this.watchers.values()]) {
      this.disposeWatchEntry(entry);
    }
    this.watchers.clear();
    this.repoScanCache.clear();
    this.lastSignatureByProject.clear();
    this.lastMetaByProject.clear();
  }

  activeWatcherCount(): number {
    return this.watchers.size;
  }

  /** Invalidates fast scan cache for one repoKey (or all repos when omitted). */
  invalidateCache(repoKey?: string | null): void {
    if (repoKey) {
      this.repoScanCache.delete(repoKey);
      return;
    }
    this.repoScanCache.clear();
  }

  /** Called after workspace/worktree/project mutations to keep watchers and cached scans in sync. */
  onTopologyMutated(opts?: { projectIds?: readonly string[]; repoKey?: string | null }): void {
    if (this.closed) return;
    this.invalidateCache(opts?.repoKey ?? null);
    if (this.started) {
      this.reconcileWatchers();
    }
    const targetProjectIds =
      opts?.projectIds && opts.projectIds.length > 0
        ? [...new Set(opts.projectIds)]
        : this.repo
            .projects()
            .filter((p) => !p.personal)
            .map((p) => p.id);
    if (targetProjectIds.length > 0) {
      this.repo.delta({
        type: "worktree.discovery.updated",
        projectIds: targetProjectIds,
        ...(opts?.repoKey ? { repoKey: opts.repoKey } : {}),
        at: this.now(),
      });
    }
  }

  /** Synchronizes bounded non-recursive `fs.watch` handles to match unified Host `mode` and `watchLive` settings. */
  reconcileWatchers(): void {
    if (this.closed) return;
    const settings = this.repo.worktreeDiscoverySettings();
    const projectsById = new Map(this.repo.projects().map((p) => [p.id, p]));
    const desiredRepos = new Map<string, string>(); // repoKey -> gitCommonDir

    if (settings.mode !== "off" && settings.watchLive) {
      for (const ws of this.repo.workspaces()) {
        if (ws.hostId !== this.hostId || ws.archived || ws.unavailable) continue;
        if (!ws.git?.gitCommonDir || !ws.git.repoKey || ws.git.repoSubpath) continue;
        const project = projectsById.get(ws.projectId);
        if (!project || project.personal) continue;
        if (!desiredRepos.has(ws.git.repoKey)) {
          desiredRepos.set(ws.git.repoKey, ws.git.gitCommonDir);
        }
      }
    }

    // Remove watchers for repos that are no longer active or have live watching disabled.
    for (const [repoKey, entry] of [...this.watchers.entries()]) {
      const desiredDir = desiredRepos.get(repoKey);
      if (!desiredDir || desiredDir !== entry.gitCommonDir) {
        this.disposeWatchEntry(entry);
        this.watchers.delete(repoKey);
      }
    }

    // Attach missing watchers up to the bounded limit.
    for (const [repoKey, gitCommonDir] of desiredRepos) {
      if (this.watchers.has(repoKey)) continue;
      if (this.watchers.size >= this.maxWatchers) break;
      const entry = this.createWatchEntry(repoKey, gitCommonDir);
      if (entry) this.watchers.set(repoKey, entry);
    }
  }

  /** Fast, zero-subprocess discovery across one or all eligible non-personal Projects. */
  scanAll(
    opts: {
      projectIds?: readonly string[];
      refresh?: boolean;
      runAutoAdopt?: boolean;
      reconcileRemoved?: boolean;
      emitIfChanged?: boolean;
    } = {},
  ): WorktreeDiscoverySnapshot {
    const t0 = performance.now();
    const settings = this.repo.worktreeDiscoverySettings();
    const allProjects = this.repo.projects().filter((p) => !p.personal);
    const filterSet = opts.projectIds ? new Set(opts.projectIds) : null;
    const targetProjects = filterSet ? allProjects.filter((p) => filterSet.has(p.id)) : allProjects;
    const hostWorkspaces = this.repo.workspaces().filter((w) => w.hostId === this.hostId);

    const results: ProjectWorktreeDiscovery[] = [];
    const changedProjectIds: string[] = [];

    let maxScannedAt = 0;
    let totalDurationMs = 0;

    for (const project of targetProjects) {
      const res = this.scanSingleProject(project, hostWorkspaces, settings, {
        refresh: Boolean(opts.refresh),
        runAutoAdopt: Boolean(opts.runAutoAdopt),
        reconcileRemoved: opts.reconcileRemoved === true,
      });
      const sig = projectDiscoverySignature(res, settings);
      const prevMeta = this.lastMetaByProject.get(project.id);
      const stableRes =
        !opts.refresh && prevMeta && prevMeta.sig === sig && res.autoAdoptedCount === 0
          ? { ...res, scannedAt: prevMeta.scannedAt, scanDurationMs: prevMeta.scanDurationMs }
          : res;
      this.lastMetaByProject.set(project.id, {
        sig,
        scannedAt: stableRes.scannedAt,
        scanDurationMs: stableRes.scanDurationMs,
      });
      results.push(stableRes);
      if (stableRes.scannedAt > maxScannedAt) maxScannedAt = stableRes.scannedAt;
      totalDurationMs += stableRes.scanDurationMs;
      const prevSig = this.lastSignatureByProject.get(project.id);
      if (prevSig !== sig) {
        this.lastSignatureByProject.set(project.id, sig);
        if (prevSig !== undefined || opts.emitIfChanged) {
          changedProjectIds.push(project.id);
        }
      }
    }

    const scannedAt = maxScannedAt || this.now();
    const scanDurationMs = Math.round((opts.refresh ? performance.now() - t0 : totalDurationMs) * 100) / 100;
    if (opts.emitIfChanged && changedProjectIds.length > 0) {
      this.repo.delta({
        type: "worktree.discovery.updated",
        projectIds: changedProjectIds,
        at: this.now(),
      });
    }

    return {
      settings,
      projects: results,
      scannedAt,
      scanDurationMs,
    };
  }

  /** Fast discovery for a single Project. */
  scanProject(projectId: string, opts: { refresh?: boolean; runAutoAdopt?: boolean } = {}): ProjectWorktreeDiscovery {
    const project = this.repo.project(projectId);
    if (!project) throw new CommandError("not_found", "Project not found");
    if (project.personal)
      throw new CommandError("invalid", "Worktree auto-discovery is not used for Personal projects");
    const settings = this.repo.worktreeDiscoverySettings();
    const hostWorkspaces = this.repo.workspaces().filter((w) => w.hostId === this.hostId);
    const res = this.scanSingleProject(project, hostWorkspaces, settings, {
      refresh: Boolean(opts.refresh),
      runAutoAdopt: Boolean(opts.runAutoAdopt),
    });
    const sig = projectDiscoverySignature(res, settings);
    const prevMeta = this.lastMetaByProject.get(project.id);
    const stableRes =
      !opts.refresh && prevMeta && prevMeta.sig === sig && res.autoAdoptedCount === 0
        ? { ...res, scannedAt: prevMeta.scannedAt, scanDurationMs: prevMeta.scanDurationMs }
        : res;
    this.lastMetaByProject.set(project.id, {
      sig,
      scannedAt: stableRes.scannedAt,
      scanDurationMs: stableRes.scanDurationMs,
    });
    this.lastSignatureByProject.set(project.id, sig);
    return stableRes;
  }

  /**
   * Updates unified Host-wide discovery settings with explicit control over existing unmanaged backlog
   * when switching into `auto` mode (`adoptExisting: false` places current matches into `ignoredPaths`).
   */
  updateSettings(input: HostWorktreeDiscoverySettingsUpdate): HostWorktreeDiscoverySettings {
    const { adoptExisting, ...rawSettings } = input;
    let clean = sanitizeHostWorktreeDiscoverySettings({
      ...rawSettings,
      ignoredPaths: (rawSettings.ignoredPaths ?? []).map((p) => canonicalPath(p)),
    });

    if (clean.mode === "auto" && adoptExisting === false) {
      const hostWorkspaces = this.repo.workspaces().filter((w) => w.hostId === this.hostId);
      const backlogPaths: string[] = [];
      for (const project of this.repo.projects()) {
        if (project.personal) continue;
        const preview = this.scanSingleProject(project, hostWorkspaces, clean, {
          refresh: true,
          runAutoAdopt: false,
        });
        for (const cand of preview.candidates) backlogPaths.push(canonicalPath(cand.path));
      }
      if (backlogPaths.length > 0) {
        clean = sanitizeHostWorktreeDiscoverySettings({
          ...clean,
          ignoredPaths: [...clean.ignoredPaths, ...backlogPaths],
        });
      }
    }

    const saved = this.repo.write(() => this.repo.saveWorktreeDiscoverySettings(clean));
    this.reconcileWatchers();
    this.scanAll({
      refresh: true,
      runAutoAdopt: saved.mode === "auto" && adoptExisting !== false,
      emitIfChanged: true,
    });
    return saved;
  }

  /** Removes explicitly adopted paths from Host-wide `ignoredPaths` (called after manual adoption). */
  unignoreAdoptedPaths(adoptedPaths: readonly string[]): void {
    if (adoptedPaths.length === 0) return;
    const current = this.repo.worktreeDiscoverySettings();
    if (current.ignoredPaths.length === 0) return;
    const ci = process.platform === "win32";
    const adoptedKeys = new Set(adoptedPaths.map((p) => normalizePathComparisonKey(canonicalPath(p), ci)));
    const remaining = current.ignoredPaths.filter(
      (p) => !adoptedKeys.has(normalizePathComparisonKey(canonicalPath(p), ci)),
    );
    if (remaining.length === current.ignoredPaths.length) return;
    this.repo.saveWorktreeDiscoverySettings({ ...current, ignoredPaths: remaining });
  }

  // ── Internals ───────────────────────────────────────────────────────────────

  private scanRepoFast(
    repoKey: string,
    gitCommonDir: string,
    primaryPath: string | null,
    refresh: boolean,
  ): FastWorktreeScanResult {
    const now = this.now();
    if (!refresh && this.cacheTtlMs > 0) {
      const cached = this.repoScanCache.get(repoKey);
      if (cached && now - cached.at < this.cacheTtlMs) {
        const liveFp = this.scanner.readWorktreesDirFingerprint(gitCommonDir);
        if (liveFp === cached.fingerprint) {
          return cached.result;
        }
      }
    }
    const fresh = this.scanner.readWorktreesFast(gitCommonDir, { primaryPath });
    this.repoScanCache.set(repoKey, {
      fingerprint: fresh.dirFingerprint,
      result: fresh,
      at: now,
    });
    return fresh;
  }

  private scanSingleProject(
    project: Project,
    hostWorkspaces: readonly Workspace[],
    settings: HostWorktreeDiscoverySettings,
    opts: { refresh: boolean; runAutoAdopt: boolean; reconcileRemoved?: boolean },
  ): ProjectWorktreeDiscovery {
    const t0 = performance.now();
    const ci = process.platform === "win32";

    // Index ALL host workspaces (active + archived) by canonical path so archived workspaces
    // are never re-adopted or noisily re-suggested.
    const registeredPathKeys = new Set<string>();
    const primaryByRepoKey = new Map<string, Workspace>();
    for (const w of hostWorkspaces) {
      registeredPathKeys.add(normalizePathComparisonKey(canonicalPath(w.path), ci));
      if (!w.archived && w.primary && w.git?.repoKey && !w.git.repoSubpath && !primaryByRepoKey.has(w.git.repoKey)) {
        primaryByRepoKey.set(w.git.repoKey, w);
      }
    }

    // Group active Git root workspaces belonging to this Project by repoKey.
    const repoAnchors = new Map<string, { gitCommonDir: string; primaryPath: string | null; anchor: Workspace }>();
    for (const w of hostWorkspaces) {
      if (w.projectId !== project.id || w.archived || w.unavailable) continue;
      if (!w.git?.gitCommonDir || !w.git.repoKey || w.git.repoSubpath) continue;
      const existing = repoAnchors.get(w.git.repoKey);
      if (!existing || (w.primary && !existing.anchor.primary)) {
        repoAnchors.set(w.git.repoKey, {
          gitCommonDir: w.git.gitCommonDir,
          primaryPath: w.git.primaryPath ?? null,
          anchor: w,
        });
      }
    }

    const repoCount = repoAnchors.size;
    let watchingCount = 0;
    for (const repoKey of repoAnchors.keys()) {
      if (this.watchers.has(repoKey)) watchingCount += 1;
    }

    if (repoCount === 0 || settings.mode === "off") {
      return {
        projectId: project.id,
        hostId: this.hostId,
        candidates: [],
        ignored: [],
        prunableCount: 0,
        repoCount,
        watchingCount,
        autoAdoptedCount: 0,
        autoAdoptCapped: false,
        scannedAt: this.now(),
        scanDurationMs: Math.round((performance.now() - t0) * 100) / 100,
      };
    }

    const rawDiscovered: DiscoveredWorktree[] = [];
    const seenDiscovered = new Set<string>();
    const linkedPathsByPrimary = new Map<string, Set<string>>();
    let prunableCount = 0;

    for (const [repoKey, info] of repoAnchors) {
      const scan = this.scanRepoFast(repoKey, info.gitCommonDir, info.primaryPath, opts.refresh);
      prunableCount += scan.prunableCount;
      // Only Host maintenance reconciles removals. A scoped discovery request can
      // refresh suggestions or adopt new checkouts, but cannot archive a sibling.
      if (
        opts.reconcileRemoved &&
        opts.refresh &&
        settings.mode === "auto" &&
        scan.registeredPaths &&
        info.anchor.primary &&
        scan.entries.some((entry) => entry.primary && entry.path === info.anchor.path)
      ) {
        linkedPathsByPrimary.set(
          info.anchor.id,
          new Set(scan.registeredPaths.map((path) => normalizePathComparisonKey(path, ci))),
        );
      }
      for (const wt of scan.entries) {
        const key = normalizePathComparisonKey(wt.path, ci);
        if (registeredPathKeys.has(key) || seenDiscovered.has(key)) continue;
        seenDiscovered.add(key);
        rawDiscovered.push({
          path: wt.path,
          branch: wt.branch,
          headCommit: wt.headCommit,
          primary: wt.primary,
          detached: wt.detached,
          locked: wt.locked,
          repoKey,
          sourceWorkspaceId: info.anchor.id,
          sourceWorkspaceName: info.anchor.name,
          suggestedName: suggestWorktreeDisplayName(wt.branch, wt.path),
          updatedAt: wt.updatedAt,
        });
      }
    }

    if (linkedPathsByPrimary.size) {
      const removed = hostWorkspaces.filter((ws) => {
        if (ws.archived || ws.primary || !ws.worktree || !ws.originWorkspaceId || ws.projectId !== project.id)
          return false;
        const paths = linkedPathsByPrimary.get(ws.originWorkspaceId);
        return (
          paths &&
          !paths.has(normalizePathComparisonKey(ws.path, ci)) &&
          checkoutGone(ws.path) &&
          this.canAutoArchive(ws)
        );
      });
      if (removed.length) {
        this.repo.write(() => {
          for (const ws of removed) this.repo.saveWorkspace({ ...ws, archived: true });
        });
      }
    }

    rawDiscovered.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.path.localeCompare(b.path));

    const classified = classifyDiscoveredWorktrees(rawDiscovered, settings, {
      caseInsensitive: ci,
    });

    let candidates = classified.candidates;
    let autoAdoptedCount = 0;
    let autoAdoptCapped = false;

    if (settings.mode === "auto" && opts.runAutoAdopt && candidates.length > 0) {
      const toAdopt = candidates.slice(0, WORKTREE_AUTO_ADOPT_BATCH_LIMIT);
      if (candidates.length > WORKTREE_AUTO_ADOPT_BATCH_LIMIT) {
        autoAdoptCapped = true;
      }
      const adoptedKeys = new Set<string>();
      const touchedRepoKeys = new Set<string>();

      this.repo.write(() => {
        for (const item of toAdopt) {
          const dir = this.resolveWorkspaceDirectory(item.path);
          if (dir.status !== "available") continue;
          const existing = this.repo.workspaceByPath(this.hostId, dir.path);
          if (existing) {
            // Never auto-unarchive a workspace the user intentionally archived.
            continue;
          }
          const originWs = !item.primary
            ? (primaryByRepoKey.get(item.repoKey) ?? this.repo.workspace(item.sourceWorkspaceId))
            : null;
          const wsId = newId("w");
          this.repo.saveWorkspace({
            id: wsId,
            projectId: project.id,
            hostId: this.hostId,
            name: item.suggestedName,
            path: dir.path,
            branch: item.branch,
            primary: item.primary,
            worktree: !item.primary,
            originWorkspaceId: originWs && originWs.id !== wsId ? originWs.id : null,
            role: null,
            unavailable: null,
            archived: false,
            createdAt: this.now(),
          });
          adoptedKeys.add(normalizePathComparisonKey(item.path, ci));
          touchedRepoKeys.add(item.repoKey);
          this.invalidateWorkspaceCache?.(dir.path);
          autoAdoptedCount += 1;
        }
      });

      if (autoAdoptedCount > 0) {
        for (const rk of touchedRepoKeys) {
          this.invalidateCache(rk);
          this.invalidateTelemetry?.(rk);
        }
        candidates = candidates.filter((c) => !adoptedKeys.has(normalizePathComparisonKey(c.path, ci)));
      }
    }

    return {
      projectId: project.id,
      hostId: this.hostId,
      candidates,
      ignored: classified.ignored,
      prunableCount,
      repoCount,
      watchingCount,
      autoAdoptedCount,
      autoAdoptCapped,
      scannedAt: this.now(),
      scanDurationMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  }

  private createWatchEntry(repoKey: string, gitCommonDir: string): RepoWatchEntry | null {
    const entry: RepoWatchEntry = {
      repoKey,
      gitCommonDir,
      watchingWorktreesDir: false,
      watcher: null,
      debounceTimer: null,
      maxWaitTimer: null,
      initRetryTimer: null,
      initRetryCount: 0,
    };
    if (!this.attachWatcher(entry)) return null;
    return entry;
  }

  private attachWatcher(entry: RepoWatchEntry): boolean {
    if (entry.watcher) {
      try {
        entry.watcher.close();
      } catch {
        // ignore
      }
      entry.watcher = null;
    }
    const worktreesDir = join(entry.gitCommonDir, "worktrees");
    if (existsSync(worktreesDir)) {
      const w = tryNonRecursiveWatch(worktreesDir, (filename) => {
        if (filename?.endsWith(".lock")) return;
        this.scheduleRepoCheck(entry);
      });
      if (!w) return false;
      entry.watcher = w;
      entry.watchingWorktreesDir = true;
      return true;
    }
    // `worktrees/` does not exist yet: watch `<gitCommonDir>` non-recursively and react ONLY to `worktrees`.
    if (!existsSync(entry.gitCommonDir)) return false;
    const w = tryNonRecursiveWatch(entry.gitCommonDir, (filename) => {
      if (filename && filename !== "worktrees") return;
      if (existsSync(worktreesDir)) {
        this.attachWatcher(entry);
        this.scheduleRepoCheck(entry);
      }
    });
    if (!w) return false;
    entry.watcher = w;
    entry.watchingWorktreesDir = false;
    return true;
  }

  private scheduleRepoCheck(entry: RepoWatchEntry): void {
    if (this.closed || this.watchers.get(entry.repoKey) !== entry) return;
    const flush = () => {
      this.clearDebounceTimers(entry);
      if (this.closed || this.watchers.get(entry.repoKey) !== entry) return;
      this.handleRepoChanged(entry);
    };
    if (entry.debounceTimer !== null) clearTimeout(entry.debounceTimer);
    entry.debounceTimer = setTimeout(flush, this.debounceMs);
    entry.debounceTimer.unref?.();

    if (entry.maxWaitTimer === null) {
      entry.maxWaitTimer = setTimeout(flush, this.maxWaitMs);
      entry.maxWaitTimer.unref?.();
    }
  }

  private handleRepoChanged(entry: RepoWatchEntry): void {
    this.invalidateCache(entry.repoKey);
    const worktreesDir = join(entry.gitCommonDir, "worktrees");
    if (entry.watchingWorktreesDir && !existsSync(worktreesDir)) {
      // `worktrees/` was removed by git worktree prune -> fall back cleanly to watching `<gitCommonDir>`.
      this.attachWatcher(entry);
    }

    const rawScan = this.scanner.readWorktreesFast(entry.gitCommonDir);
    if (rawScan.initializingCount > 0 && entry.initRetryCount < MAX_INIT_RETRIES) {
      entry.initRetryCount += 1;
      if (entry.initRetryTimer !== null) clearTimeout(entry.initRetryTimer);
      const delay = Math.min(2_000, 400 * entry.initRetryCount);
      entry.initRetryTimer = setTimeout(() => {
        entry.initRetryTimer = null;
        if (!this.closed && this.watchers.get(entry.repoKey) === entry) {
          this.handleRepoChanged(entry);
        }
      }, delay);
      entry.initRetryTimer.unref?.();
    } else if (rawScan.initializingCount === 0) {
      entry.initRetryCount = 0;
    }

    // Find all non-personal projects referencing this repoKey.
    const affectedProjectIds = new Set<string>();
    for (const ws of this.repo.workspaces()) {
      if (ws.hostId !== this.hostId || ws.archived || ws.unavailable) continue;
      if (ws.git?.repoKey === entry.repoKey && !ws.git.repoSubpath) {
        affectedProjectIds.add(ws.projectId);
      }
    }
    if (affectedProjectIds.size === 0) return;

    this.scanAll({
      projectIds: [...affectedProjectIds],
      refresh: true,
      runAutoAdopt: true,
      reconcileRemoved: true,
      emitIfChanged: true,
    });
  }

  private clearDebounceTimers(entry: RepoWatchEntry): void {
    if (entry.debounceTimer !== null) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    if (entry.maxWaitTimer !== null) {
      clearTimeout(entry.maxWaitTimer);
      entry.maxWaitTimer = null;
    }
  }

  private disposeWatchEntry(entry: RepoWatchEntry): void {
    this.clearDebounceTimers(entry);
    if (entry.initRetryTimer !== null) {
      clearTimeout(entry.initRetryTimer);
      entry.initRetryTimer = null;
    }
    if (entry.watcher) {
      try {
        entry.watcher.close();
      } catch {
        // ignore
      }
      entry.watcher = null;
    }
  }
}
