// Host application service for Workspace creation/locate and Git Worktree orchestration.
// Implements two-phase durable `worktree_operations`, destination-fence verification,
// zero-side-effect conflict probing, and archive-blocker safety before removal.
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  type CommandOf,
  type GitBranchListResult,
  type GitHubRepoListResult,
  type GitPrStatusResult,
  type GitPullRequestSummary,
  getWorkspaceArchiveBlocker,
  type HostFsScanResult,
  type ItemOf,
  normalizeGitCloneInput,
  type Schedule,
  suggestWorktreeDisplayName,
  type Turn,
  type WorkRun,
  type Workspace,
  type WorkspaceLocateResult,
  type WorktreeBootstrapDiscovery,
  type WorktreeBootstrapRunStatus,
  type WorktreeCarryChangesMode,
  type WorktreeConflictReport,
  type WorktreeDiffResult,
  type WorktreeEntry,
  type WorktreeOperation,
  workspaceNameFromPath,
} from "@ramulus/core";
import { CachedFetcher } from "../util/cached-fetcher.ts";
import { newId } from "../util/ids.ts";
import { expandHomePath } from "../util/paths.ts";
import { readWorkspaceDetails } from "../workspace/directory.ts";
import type { GitCloneTracker } from "../workspace/git-clone.ts";
import {
  applyDirtyChangesSnapshot,
  buildGitHubCompareUrl,
  captureDirtyChangesSnapshot,
  checkConflictsMergeTree,
  cleanSourceDirtyChanges,
  copyBootstrapFiles,
  createGitWorktree,
  createPrViaGh,
  createWorkspaceOnDisk,
  currentGitAbortSignal,
  type DirtyChangesSnapshot,
  diffGitRefs,
  dirtyFilesOf,
  discoverWorktreeBootstrap,
  fetchGitRemote,
  GitWorktreeError,
  getUpstreamStatus,
  listGitBranches,
  listGitHubReposViaGh,
  listRepoPrsViaGh,
  listWorktreesPorcelain,
  mergeIntoTargetWorktree,
  probeGhCli,
  pushGitBranch,
  removeGitWorktree,
  revListAheadBehind,
  scanRootDirectory,
  sha256Hex,
  syncGitWorktree,
  withGitAbortSignal,
  withGitEnv,
} from "../workspace/worktree.ts";
import { CommandError } from "./command-error.ts";
import type { CommandStore, WorkspaceDirectory } from "./ports.ts";

export interface WorktreeServiceOptions {
  repo: CommandStore;
  hostId: string;
  worktreesRoot: string;
  resolveWorkspaceDirectory: WorkspaceDirectory;
  isAgentActive: (agentId: string) => boolean;
  closeIdleAgent: (agentId: string) => void;
  hasActiveRuns?: (workspaceId: string) => boolean;
  liveRuns?: () => WorkRun[];
  schedules?: () => Schedule[];
  hasOpenRequest?: (agentId: string) => "approval" | "question" | null;
  closeWorkspaceTerminals?: (
    workspaceId: string,
    preDeleted?: {
      browsers?: readonly import("@ramulus/core").BrowserSession[];
      computers?: readonly import("@ramulus/core").ComputerSession[];
    },
  ) => void;
  stopWorkspacesForRemoval?: (workspaceIds: readonly string[], reason: string) => Promise<void>;
  runBootstrapCommand?: (workspaceId: string, cwd: string, command: string) => Promise<string | null>;
  revokeAgentSession?: (agentId: string) => void;
  reserveTurnOrder?: (agentId: string, turnId: string, order: number) => void;
  getEnv?: () => NodeJS.ProcessEnv;
  gitClones?: GitCloneTracker;
  now?: () => number;
}

function slugifyBranch(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || `wt-${Date.now().toString(36)}`
  );
}

function pathWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.includes(`\0`));
}

function canonicalPathForWorktree(path: string): string {
  const abs = resolve(path);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    try {
      return join(realpathSync(parent), basename(abs));
    } catch {
      return abs;
    }
  }
}

function toPosixRelative(parent: string, child: string): string {
  const rel = relative(parent, child);
  return rel ? rel.replaceAll("\\", "/") : "";
}

/** Walks up from `probe` (bounded to 24 levels) to locate the nearest Git checkout root containing `.git`. */
function findEnclosingGitRoot(probe: string): string | null {
  let cur: string;
  try {
    cur = statSync(probe).isDirectory() ? probe : dirname(probe);
  } catch {
    return null;
  }
  for (let depth = 0; depth < 24; depth++) {
    if (existsSync(join(cur, ".git"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

const PR_CACHE_TTL_MS = 180_000;
const WORKTREE_TELEMETRY_TTL_MS = 8_000;
const TELEMETRY_CONCURRENCY = 4;

interface CachedWorktreeGitRow {
  path: string;
  branch: string | null;
  headCommit: string | null;
  primary: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  dirtyCount: number;
  ahead: number | null;
  behind: number | null;
  upstream: string | null;
  upstreamAhead: number | null;
  upstreamBehind: number | null;
}

interface RepoPrCacheEntry {
  prsByHead: Map<string, GitPullRequestSummary>;
  ghStatus: "ready" | "not_installed" | "not_authenticated";
  ghMessage: string | null;
  fetchedAt: number;
  expiresAt: number;
}

export class WorktreeService {
  private readonly repo: CommandStore;
  private readonly hostId: string;
  private readonly worktreesRoot: string;
  private readonly resolveWorkspaceDirectory: WorkspaceDirectory;
  private readonly isAgentActive: (agentId: string) => boolean;
  private readonly closeIdleAgent: (agentId: string) => void;
  private readonly hasActiveRuns: (workspaceId: string) => boolean;
  private readonly liveRuns: () => WorkRun[];
  private readonly schedules: () => Schedule[];
  private readonly hasOpenRequest: (agentId: string) => "approval" | "question" | null;
  private readonly closeWorkspaceTerminals:
    | ((
        workspaceId: string,
        preDeleted?: {
          browsers?: readonly import("@ramulus/core").BrowserSession[];
          computers?: readonly import("@ramulus/core").ComputerSession[];
        },
      ) => void)
    | undefined;
  private readonly stopWorkspacesForRemoval:
    | ((workspaceIds: readonly string[], reason: string) => Promise<void>)
    | undefined;
  private readonly runBootstrapCommand:
    | ((workspaceId: string, cwd: string, command: string) => Promise<string | null>)
    | undefined;
  private readonly revokeAgentSession: ((agentId: string) => void) | undefined;
  private readonly reserveTurnOrder: ((agentId: string, turnId: string, order: number) => void) | undefined;
  private readonly getEnv: (() => NodeJS.ProcessEnv) | undefined;
  private readonly gitClones: GitCloneTracker | undefined;
  private readonly now: () => number;
  private readonly prCache = new Map<string, RepoPrCacheEntry>();
  private readonly prInFlight = new Map<string, Promise<RepoPrCacheEntry>>();
  private readonly telemetryCache: CachedFetcher<string, CachedWorktreeGitRow[]>;

  constructor(options: WorktreeServiceOptions) {
    this.repo = options.repo;
    this.hostId = options.hostId;
    this.worktreesRoot = options.worktreesRoot;
    this.resolveWorkspaceDirectory = options.resolveWorkspaceDirectory;
    this.isAgentActive = options.isAgentActive;
    this.closeIdleAgent = options.closeIdleAgent;
    this.hasActiveRuns = options.hasActiveRuns ?? (() => false);
    this.liveRuns = options.liveRuns ?? (() => []);
    this.schedules = options.schedules ?? (() => []);
    this.hasOpenRequest = options.hasOpenRequest ?? (() => null);
    this.closeWorkspaceTerminals = options.closeWorkspaceTerminals;
    this.stopWorkspacesForRemoval = options.stopWorkspacesForRemoval;
    this.runBootstrapCommand = options.runBootstrapCommand;
    this.revokeAgentSession = options.revokeAgentSession;
    this.reserveTurnOrder = options.reserveTurnOrder;
    this.getEnv = options.getEnv;
    this.gitClones = options.gitClones;
    this.now = options.now ?? Date.now;
    this.telemetryCache = new CachedFetcher<string, CachedWorktreeGitRow[]>({
      ttlMs: WORKTREE_TELEMETRY_TTL_MS,
      maxEntries: 64,
      now: this.now,
    });
  }

  /** Invalidates cached Git worktree telemetry for a repoKey (or all repos when omitted). */
  invalidateTelemetry(repoKey?: string | null): void {
    if (repoKey) {
      this.telemetryCache.invalidatePrefix(`${repoKey}\0`);
      return;
    }
    this.telemetryCache.clear();
  }

  /** Transitions surviving `pending` worktree operations to `unknown` after a Host crash/restart. */
  recover(): number {
    const stale = this.repo.worktreeOps().filter((op) => op.status === "pending");
    if (stale.length === 0) return 0;
    const now = this.now();
    this.repo.write(() => {
      for (const op of stale) {
        this.repo.saveWorktreeOp({
          ...op,
          status: "unknown",
          error:
            op.error ?? "Host restarted while worktree operation was in progress; inspect disk state and run reconcile",
          updatedAt: now,
        });
      }
    });
    return stale.length;
  }

  /**
   * Removes stale registrations for Ramulus-managed worktrees whose checkout directory
   * disappeared and Git has confirmed the worktree as prunable.
   *
   * The branch is intentionally retained. A missing managed checkout can be caused by
   * an external cleanup, while a missing managed root can also mean that its volume is
   * temporarily unavailable. Requiring the root and primary repository to be present,
   * plus Git's `prunable` marker, keeps this recovery narrow and reversible at the
   * branch level.
   */
  async reconcileMissingWorktrees(): Promise<{ removedCount: number; skippedCount: number }> {
    if (!existsSync(this.worktreesRoot)) return { removedCount: 0, skippedCount: 0 };

    const allWorkspaces = this.repo.workspaces();
    const managedRoot = canonicalPathForWorktree(this.worktreesRoot);
    const candidates = allWorkspaces
      .filter(
        (ws) =>
          !ws.archived &&
          ws.worktree &&
          !ws.primary &&
          ws.unavailable &&
          pathWithin(managedRoot, canonicalPathForWorktree(ws.path)) &&
          managedRoot !== canonicalPathForWorktree(ws.path),
      )
      .sort((a, b) => {
        const depth = (ws: Workspace) => {
          let value = 0;
          let origin = ws.originWorkspaceId;
          const seen = new Set<string>([ws.id]);
          while (origin && !seen.has(origin)) {
            seen.add(origin);
            value += 1;
            origin = allWorkspaces.find((entry) => entry.id === origin)?.originWorkspaceId ?? null;
          }
          return value;
        };
        return depth(b) - depth(a);
      });

    let removedCount = 0;
    let skippedCount = 0;
    const touchedRepoKeys = new Set<string>();

    for (const ws of candidates) {
      if (this.activeChildWorktreesOf(ws.id).length > 0) {
        skippedCount += 1;
        continue;
      }
      try {
        this.assertCanRemoveWorktree(ws);
      } catch {
        skippedCount += 1;
        continue;
      }

      const baseRepoPath = this.resolveBaseRepoPath(ws, allWorkspaces);
      if (!baseRepoPath || !existsSync(baseRepoPath)) {
        skippedCount += 1;
        continue;
      }
      const baseDetails = readWorkspaceDetails(baseRepoPath);
      const repoKey = ws.git?.repoKey ?? baseDetails.git?.repoKey ?? null;
      const gitCommonDir = ws.git?.gitCommonDir ?? baseDetails.git?.gitCommonDir ?? null;

      let prunable = false;
      try {
        const entries = await listWorktreesPorcelain(baseRepoPath, undefined, { prefetchDirty: false });
        const targetPath = canonicalPathForWorktree(ws.path);
        prunable = entries.some((entry) => canonicalPathForWorktree(entry.path) === targetPath && entry.prunable);
      } catch {
        skippedCount += 1;
        continue;
      }
      if (!prunable) {
        skippedCount += 1;
        continue;
      }

      try {
        await this.runWithEnv(() =>
          removeGitWorktree({
            baseRepoPath,
            worktreePath: ws.path,
            forceDirty: false,
            forceUnmerged: false,
            deleteBranch: null,
            inferDeleteBranch: false,
            managedWorktreesRoot: this.worktreesRoot,
          }),
        );
        const now = this.now();
        const preDeletedBrowsers = this.repo.browserSessions().filter((session) => session.workspaceId === ws.id);
        const preDeletedComputers = this.repo.computerSessions().filter((session) => session.workspaceId === ws.id);
        this.repo.write(() => {
          this.repo.deleteWorkspace(ws.id);
          this.repo.saveWorktreeOp({
            id: newId("wtop"),
            commandId: newId("cmd"),
            kind: "remove",
            repoKey,
            gitCommonDir,
            sourceWorkspaceId: ws.originWorkspaceId ?? null,
            targetPath: ws.path,
            branch: ws.branch,
            status: "completed",
            workspaceId: ws.id,
            projectId: ws.projectId,
            error: null,
            createdAt: now,
            updatedAt: now,
          });
        });
        this.closeWorkspaceTerminals?.(ws.id, {
          browsers: preDeletedBrowsers,
          computers: preDeletedComputers,
        });
        if (repoKey) touchedRepoKeys.add(repoKey);
        removedCount += 1;
      } catch {
        skippedCount += 1;
      }
    }

    for (const repoKey of touchedRepoKeys) this.invalidateTelemetry(repoKey);
    return { removedCount, skippedCount };
  }

  /** Emits or updates a structured `worktree_op` card inside the initiating Agent's active turn. */
  private upsertWorktreeOpItem(
    callerAgentId: string | null | undefined,
    op: WorktreeOperation,
    extra?: {
      targetWorkspaceId?: string | null;
      conflictedFiles?: string[];
      message?: string | null;
      targetAgentId?: string | null;
      prUrl?: string | null;
      prNumber?: number | null;
      carryChanges?: WorktreeCarryChangesMode | null;
      bootstrapStatus?: WorktreeBootstrapRunStatus | null;
      copiedFiles?: string[];
      bootstrapTerminalId?: string | null;
      bootstrapCommand?: string | null;
      bootstrapChecksum?: string | null;
    },
  ): void {
    if (!callerAgentId) return;
    if (!this.repo.agent(callerAgentId)) return;
    const targetWorkspaceId = extra?.targetWorkspaceId !== undefined ? extra.targetWorkspaceId : op.workspaceId;
    const conflictedFiles = extra?.conflictedFiles ?? [];
    const message = extra?.message !== undefined ? extra.message : op.error;
    const existing = this.repo
      .items(callerAgentId)
      .find((item): item is ItemOf<"worktree_op"> => item.kind === "worktree_op" && item.operationId === op.id);
    if (existing) {
      this.repo.saveItem({
        ...existing,
        branch: op.branch,
        sourceWorkspaceId: op.sourceWorkspaceId,
        targetWorkspaceId,
        targetPath: op.targetPath,
        status: op.status,
        conflictedFiles,
        message,
        ...(extra?.targetAgentId !== undefined ? { targetAgentId: extra.targetAgentId } : {}),
        ...(extra?.prUrl !== undefined ? { prUrl: extra.prUrl } : {}),
        ...(extra?.prNumber !== undefined ? { prNumber: extra.prNumber } : {}),
        ...(extra?.carryChanges !== undefined ? { carryChanges: extra.carryChanges } : {}),
        ...(extra?.bootstrapStatus !== undefined ? { bootstrapStatus: extra.bootstrapStatus } : {}),
        ...(extra?.copiedFiles !== undefined ? { copiedFiles: extra.copiedFiles } : {}),
        ...(extra?.bootstrapTerminalId !== undefined ? { bootstrapTerminalId: extra.bootstrapTerminalId } : {}),
        ...(extra?.bootstrapCommand !== undefined ? { bootstrapCommand: extra.bootstrapCommand } : {}),
        ...(extra?.bootstrapChecksum !== undefined ? { bootstrapChecksum: extra.bootstrapChecksum } : {}),
        sourceCommandId: op.commandId,
      });
      return;
    }
    let turn = this.repo.latestTurn(callerAgentId);
    const now = this.now();
    if (!turn) {
      turn = {
        id: newId("t"),
        agentId: callerAgentId,
        index: 1,
        status: "completed",
        startedAt: now,
        endedAt: now,
        message: null,
      } satisfies Turn;
      this.repo.saveTurn(turn);
    }
    const nextOrder = this.repo.maxItemOrder(callerAgentId, turn.id) + 1;
    this.reserveTurnOrder?.(callerAgentId, turn.id, nextOrder);
    this.repo.saveItem({
      id: newId("i"),
      agentId: callerAgentId,
      turnId: turn.id,
      order: nextOrder,
      createdAt: now,
      kind: "worktree_op",
      operationId: op.id,
      opKind: op.kind,
      branch: op.branch,
      sourceWorkspaceId: op.sourceWorkspaceId,
      targetWorkspaceId,
      targetPath: op.targetPath,
      status: op.status,
      conflictedFiles,
      message,
      ...(extra?.targetAgentId !== undefined ? { targetAgentId: extra.targetAgentId } : {}),
      ...(extra?.prUrl !== undefined ? { prUrl: extra.prUrl } : {}),
      ...(extra?.prNumber !== undefined ? { prNumber: extra.prNumber } : {}),
      ...(extra?.carryChanges !== undefined ? { carryChanges: extra.carryChanges } : {}),
      ...(extra?.bootstrapStatus !== undefined ? { bootstrapStatus: extra.bootstrapStatus } : {}),
      ...(extra?.copiedFiles !== undefined ? { copiedFiles: extra.copiedFiles } : {}),
      ...(extra?.bootstrapTerminalId !== undefined ? { bootstrapTerminalId: extra.bootstrapTerminalId } : {}),
      ...(extra?.bootstrapCommand !== undefined ? { bootstrapCommand: extra.bootstrapCommand } : {}),
      ...(extra?.bootstrapChecksum !== undefined ? { bootstrapChecksum: extra.bootstrapChecksum } : {}),
      sourceCommandId: op.commandId,
    });
  }

  /** Records a completed `transfer` milestone card in the source Agent thread so Main retains a clickable jump link. */
  recordTransferMilestone(params: {
    sourceAgentId: string;
    targetAgentId: string;
    sourceWorkspaceId: string;
    targetWorkspace: Workspace;
    commandId: string;
    carryChanges?: WorktreeCarryChangesMode | null;
    bootstrapStatus?: WorktreeBootstrapRunStatus | null;
    copiedFiles?: string[];
    bootstrapTerminalId?: string | null;
    bootstrapCommand?: string | null;
    bootstrapChecksum?: string | null;
    message?: string | null;
  }): WorktreeOperation {
    const now = this.now();
    const op: WorktreeOperation = {
      id: newId("wtop"),
      commandId: params.commandId,
      kind: "transfer",
      repoKey: params.targetWorkspace.git?.repoKey ?? null,
      gitCommonDir: params.targetWorkspace.git?.gitCommonDir ?? null,
      sourceWorkspaceId: params.sourceWorkspaceId,
      targetPath: params.targetWorkspace.path,
      branch: params.targetWorkspace.branch,
      status: "completed",
      workspaceId: params.targetWorkspace.id,
      projectId: params.targetWorkspace.projectId,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.write(() => {
      this.repo.saveWorktreeOp(op);
      this.upsertWorktreeOpItem(params.sourceAgentId, op, {
        targetWorkspaceId: params.targetWorkspace.id,
        targetAgentId: params.targetAgentId,
        carryChanges: params.carryChanges ?? null,
        bootstrapStatus: params.bootstrapStatus ?? null,
        ...(params.copiedFiles ? { copiedFiles: params.copiedFiles } : {}),
        bootstrapTerminalId: params.bootstrapTerminalId ?? null,
        bootstrapCommand: params.bootstrapCommand ?? null,
        bootstrapChecksum: params.bootstrapChecksum ?? null,
        message: params.message ?? null,
      });
    });
    return op;
  }

  /** Scans an umbrella root directory (bounded depth 1|2, 300 entries, 3s) for Git repos, worktrees & subfolders. */
  scanRoot(rootPath: string, opts: { maxDepth?: 1 | 2; includeHidden?: boolean } = {}): HostFsScanResult {
    try {
      return scanRootDirectory(rootPath, {
        ...opts,
        registeredWorkspaces: this.repo.workspaces().filter((w) => w.hostId === this.hostId),
      });
    } catch (err) {
      if (err instanceof GitWorktreeError) throw new CommandError(err.code, err.message);
      throw err;
    }
  }

  /** Lists accessible GitHub repositories via authenticated `gh` CLI (returning `{ available: false }` gracefully if absent). */
  async listGitHubRepos(opts: { query?: string; limit?: number } = {}): Promise<GitHubRepoListResult> {
    return this.runWithEnv(() => listGitHubReposViaGh(homedir(), opts));
  }

  /** Inspects effective 3-tier Worktree bootstrap discovery and trust status for a workspace. */
  inspectBootstrap(workspaceId: string): WorktreeBootstrapDiscovery {
    const ws = this.repo.workspace(workspaceId);
    if (!ws) throw new CommandError("not_found", "Workspace not found");
    if (ws.unavailable) throw new CommandError("workspace_unavailable", ws.unavailable);
    const project = this.repo.project(ws.projectId);
    return discoverWorktreeBootstrap(ws.path, ws, project);
  }

  /** Trusts a Worktree bootstrap `setupCommand` by sha256 checksum on the Project or Workspace and optionally runs it. */
  async trustBootstrap(cmd: CommandOf<"worktree.bootstrap.trust">): Promise<Record<string, string>> {
    const ws = this.repo.workspace(cmd.workspaceId);
    if (!ws) throw new CommandError("not_found", "Workspace not found");
    if (ws.unavailable) throw new CommandError("workspace_unavailable", ws.unavailable);
    const actualChecksum = sha256Hex(cmd.setupCommand);
    if (actualChecksum !== cmd.checksum) {
      throw new CommandError("checksum_mismatch", "Bootstrap setup command checksum does not match");
    }
    const scope = cmd.scope ?? "project";
    this.repo.write(() => {
      if (scope === "project") {
        const project = this.repo.project(ws.projectId);
        if (!project) throw new CommandError("not_found", "Project not found");
        const prev = project.worktreeBootstrap;
        this.repo.saveProject({
          ...project,
          worktreeBootstrap: {
            copyIgnoredFiles: cmd.copyIgnoredFiles ?? prev?.copyIgnoredFiles ?? [],
            symlinkPaths: prev?.symlinkPaths ?? [],
            setupCommand: cmd.setupCommand,
            autoRun: true,
            trustedChecksum: actualChecksum,
          },
        });
      } else {
        const prev = ws.worktreeBootstrap;
        this.repo.saveWorkspace({
          ...ws,
          worktreeBootstrap: {
            copyIgnoredFiles: cmd.copyIgnoredFiles ?? prev?.copyIgnoredFiles ?? [],
            symlinkPaths: prev?.symlinkPaths ?? [],
            setupCommand: cmd.setupCommand,
            autoRun: true,
            trustedChecksum: actualChecksum,
          },
        });
      }
    });

    let terminalId: string | null = null;
    if (cmd.runNow !== false && this.runBootstrapCommand) {
      try {
        terminalId = await this.runBootstrapCommand(ws.id, ws.path, cmd.setupCommand);
      } catch {
        terminalId = null;
      }
    }
    return {
      workspaceId: ws.id,
      scope,
      trustedChecksum: actualChecksum,
      ...(terminalId ? { terminalId } : {}),
    };
  }

  private activeChildWorktreesOf(wsId: string): Workspace[] {
    return this.repo
      .workspaces()
      .filter((w) => w.hostId === this.hostId && !w.archived && w.originWorkspaceId === wsId && w.id !== wsId);
  }

  /** Collects `root` and all non-primary descendant worktrees on this Host in bottom-up post-order (leaves first, root last). */
  collectDescendantWorktreesBottomUp(root: Workspace): Workspace[] {
    const all = this.repo.workspaces().filter((w) => w.hostId === this.hostId && !w.primary);
    const childrenByOrigin = new Map<string, Workspace[]>();
    for (const w of all) {
      if (!w.originWorkspaceId || w.originWorkspaceId === w.id) continue;
      let list = childrenByOrigin.get(w.originWorkspaceId);
      if (!list) {
        list = [];
        childrenByOrigin.set(w.originWorkspaceId, list);
      }
      list.push(w);
    }
    const visited = new Set<string>();
    const out: Workspace[] = [];
    const visit = (node: Workspace) => {
      if (visited.has(node.id)) return;
      visited.add(node.id);
      for (const child of childrenByOrigin.get(node.id) ?? []) {
        visit(child);
      }
      out.push(node);
    };
    visit(root);
    return out;
  }

  private isRemovableDerivedWorktree(ws: Workspace): boolean {
    if (ws.primary || ws.git?.repoSubpath) return false;
    return Boolean(ws.worktree || (ws.unavailable && (ws.originWorkspaceId || ws.baseRef)));
  }

  private resolveBaseRepoPath(ws: Workspace, allWorkspaces?: readonly Workspace[]): string | null {
    if (ws.git?.primaryPath && existsSync(ws.git.primaryPath)) return ws.git.primaryPath;
    if (ws.git?.gitCommonDir) {
      const common = ws.git.gitCommonDir;
      const candidate = basename(common) === ".git" ? dirname(common) : common;
      if (existsSync(candidate)) return candidate;
      if (existsSync(common)) return common;
    }
    const all = allWorkspaces ?? this.repo.workspaces();
    const byId = new Map(all.map((entry) => [entry.id, entry]));
    const visited = new Set<string>([ws.id]);
    let curOrigin = ws.originWorkspaceId;
    while (curOrigin && !visited.has(curOrigin)) {
      visited.add(curOrigin);
      const anc = byId.get(curOrigin);
      if (!anc) break;
      if (anc.git?.primaryPath && existsSync(anc.git.primaryPath)) return anc.git.primaryPath;
      if (anc.primary && existsSync(anc.path)) return anc.path;
      curOrigin = anc.originWorkspaceId;
    }
    if (ws.git?.repoKey) {
      const siblingPrimary = all.find(
        (w) => w.hostId === this.hostId && w.id !== ws.id && w.primary && w.git?.repoKey === ws.git?.repoKey,
      );
      if (siblingPrimary && existsSync(siblingPrimary.path)) return siblingPrimary.path;
    }
    return null;
  }

  /**
   * Best-effort bottom-up disk cleanup for derived Git worktrees (`worktree && !primary`),
   * used during cascading Project deletion without touching primary repository directories.
   */
  async removeDerivedWorktreesOnDisk(
    workspaces: readonly Workspace[],
    opts: { deleteBranch?: boolean; forceDirty?: boolean; forceUnmerged?: boolean } = {},
  ): Promise<{ removedCount: number; warnings: string[] }> {
    const derived = workspaces.filter((w) => w.hostId === this.hostId && this.isRemovableDerivedWorktree(w));
    if (derived.length === 0) return { removedCount: 0, warnings: [] };
    const byId = new Map(workspaces.map((w) => [w.id, w]));
    const depthOf = (w: Workspace): number => {
      let depth = 0;
      let cur = w.originWorkspaceId;
      const seen = new Set<string>([w.id]);
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        depth += 1;
        cur = byId.get(cur)?.originWorkspaceId ?? null;
      }
      return depth;
    };
    const ordered = [...derived].sort((a, b) => depthOf(b) - depthOf(a));
    const allWorkspaces = this.repo.workspaces();
    const deleteBranch = opts.deleteBranch ?? true;
    const forceDirty = opts.forceDirty ?? true;
    const forceUnmerged = opts.forceUnmerged ?? true;
    let removedCount = 0;
    const warnings: string[] = [];

    await this.runWithEnv(async () => {
      for (const wt of ordered) {
        this.teardownWorktreeProcesses(wt);
        const baseRepoPath = this.resolveBaseRepoPath(wt, allWorkspaces);
        try {
          await removeGitWorktree({
            baseRepoPath: baseRepoPath ?? "",
            worktreePath: wt.path,
            forceDirty,
            forceUnmerged,
            deleteBranch: deleteBranch ? wt.branch : null,
            inferDeleteBranch: deleteBranch,
            managedWorktreesRoot: this.worktreesRoot,
          });
          removedCount += 1;
        } catch (err) {
          warnings.push(`${wt.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
    return { removedCount, warnings };
  }

  /** Reparents active child worktrees onto the removed parent's ancestor (or primary) inside an active tx. */
  private reparentChildWorktreesInTx(removedWs: Workspace, mergedIntoTarget: Workspace | null = null): string[] {
    const children = this.activeChildWorktreesOf(removedWs.id);
    if (children.length === 0) return [];
    const familyPrimary = removedWs.git?.repoKey
      ? this.repo
          .workspaces()
          .find(
            (w) =>
              w.hostId === this.hostId &&
              !w.archived &&
              w.id !== removedWs.id &&
              w.git?.repoKey === removedWs.git?.repoKey &&
              w.primary,
          )
      : undefined;
    const nextOriginId =
      (removedWs.originWorkspaceId &&
      removedWs.originWorkspaceId !== removedWs.id &&
      !this.repo.workspace(removedWs.originWorkspaceId)?.archived
        ? removedWs.originWorkspaceId
        : null) ??
      mergedIntoTarget?.id ??
      familyPrimary?.id ??
      null;
    const nextBaseRef =
      mergedIntoTarget?.branch ?? (nextOriginId ? (this.repo.workspace(nextOriginId)?.branch ?? null) : null);
    const ids: string[] = [];
    for (const child of children) {
      this.repo.saveWorkspace({
        ...child,
        originWorkspaceId: nextOriginId,
        ...(nextBaseRef && (!child.baseRef || child.baseRef === removedWs.branch) ? { baseRef: nextBaseRef } : {}),
      });
      ids.push(child.id);
    }
    return ids;
  }

  /** Discovery only retires empty registrations. Never interrupt work or resolve a pending operation. */
  canAutoArchive(ws: Workspace): boolean {
    if (
      this.activeChildWorktreesOf(ws.id).length ||
      this.repo.agentsByWorkspace(ws.id).length ||
      this.repo.browserSessions().some((session) => session.workspaceId === ws.id) ||
      this.repo.computerSessions().some((session) => session.workspaceId === ws.id && session.state !== "closed")
    ) {
      return false;
    }
    try {
      this.assertNotFenced(ws.path);
      this.assertCanRemoveWorktree(ws);
      return true;
    } catch (error) {
      if (error instanceof CommandError) return false;
      throw error;
    }
  }

  /** Enforces full archive/removal blockers (agents, live runs, schedules, open requests, pending assignments). */
  private assertCanRemoveWorktree(ws: Workspace): void {
    const blocker = getWorkspaceArchiveBlocker(ws, {
      agents: this.repo.agentsByWorkspace(ws.id),
      runs: this.liveRuns(),
      schedules: this.schedules(),
      isRuntimeActive: (agentId) => this.isAgentActive(agentId),
      hasOpenRequest: (agentId) => this.hasOpenRequest(agentId),
    });
    if (blocker || this.hasActiveRuns(ws.id)) {
      throw new CommandError(
        "workspace_busy",
        "Worktree still has running, scheduled, or pending tasks and cannot be removed",
      );
    }
    const activeAssignments = this.repo
      .assignments()
      .filter(
        (a) =>
          a.targetWorkspaceId === ws.id &&
          (a.status === "queued" ||
            a.status === "pending_deps" ||
            a.status === "pending_gate" ||
            a.status === "running" ||
            a.status === "blocked"),
      );
    if (activeAssignments.length > 0) {
      throw new CommandError(
        "workspace_busy",
        `Worktree still has ${activeAssignments.length} pending or active delegated task(s) and cannot be removed`,
      );
    }
  }

  /** Closes live PTYs and idle sessions in a worktree prior to disk removal. */
  private teardownWorktreeProcesses(ws: Workspace): void {
    this.closeWorkspaceTerminals?.(ws.id);
    for (const a of this.repo.agents()) {
      if (a.workspaceId === ws.id) this.closeIdleAgent(a.id);
    }
  }

  /** Archives workspace, its unarchived Agents, and revokes their live sessions inside an active transaction. */
  private archiveRemovedWorktreeInTx(ws: Workspace, at: number): void {
    this.repo.saveWorkspace({ ...ws, archived: true });
    for (const a of this.repo.agents()) {
      if (a.workspaceId !== ws.id) continue;
      if (!a.archived) {
        this.repo.saveAgent({
          ...a,
          archived: true,
          archivedAt: at,
          unread: false,
          updatedAt: at,
        });
      }
      this.revokeAgentSession?.(a.id);
    }
  }

  private runWithEnv<T>(fn: () => Promise<T>): Promise<T> {
    return withGitEnv(this.getEnv?.(), fn);
  }

  private assertNotFenced(targetPath: string, ignoreOpId?: string): void {
    const abs = resolve(targetPath);
    for (const op of this.repo.worktreeOps()) {
      if (op.id === ignoreOpId) continue;
      if (op.status === "pending" || op.status === "unknown") {
        if (resolve(op.targetPath) === abs) {
          throw new CommandError(
            "worktree_destination_fenced",
            `Target path ${abs} has an unresolved operation ${op.id}; run reconcile first`,
            { operationId: op.id },
          );
        }
      }
    }
  }

  private ensureProject(projectId: string | null | undefined, defaultName: string): string {
    if (projectId) {
      const p = this.repo.project(projectId);
      if (!p) throw new CommandError("not_found", "Project not found");
      if (p.personal) throw new CommandError("forbidden", "Cannot add external workspaces to the Personal project");
      return p.id;
    }
    const id = newId("p");
    this.repo.saveProject({ id, name: defaultName, personal: false, groupKey: null, createdAt: this.now() });
    return id;
  }

  /** Locate Project, Workspace, Git topology, and sibling Worktrees for any local path. */
  locate(inputPath: string): WorkspaceLocateResult {
    const home = homedir();
    const expanded =
      home && (inputPath === "~" || inputPath.startsWith("~/") || inputPath.startsWith(`~${sep}`))
        ? join(home, inputPath.slice(1))
        : inputPath;
    const exists = existsSync(expanded);
    let resolvedPath: string | null = null;
    if (exists) {
      try {
        resolvedPath = realpathSync(expanded);
      } catch {
        resolvedPath = resolve(expanded);
      }
    }
    const probe = resolvedPath ?? resolve(expanded);
    let entryKind: WorkspaceLocateResult["entryKind"] = null;
    if (exists) {
      try {
        const info = statSync(probe);
        entryKind = info.isFile() ? "file" : info.isDirectory() ? "directory" : "other";
      } catch {
        entryKind = null;
      }
    }
    const allWorkspaces = this.repo.workspaces().filter((w) => w.hostId === this.hostId);
    const matchingWorkspaces = allWorkspaces
      .filter((w) => pathWithin(w.path, probe))
      .sort((a, b) => b.path.length - a.path.length);
    const matchedWs = matchingWorkspaces.find((w) => !w.archived) ?? matchingWorkspaces[0] ?? null;
    const project = matchedWs ? this.repo.project(matchedWs.projectId) : null;

    let unregisteredWorktree: WorkspaceLocateResult["unregisteredWorktree"] = null;
    let discoveredGit = matchedWs?.git ?? null;
    let discoveredBranch = matchedWs?.branch ?? null;
    let discoveredWorktree = matchedWs?.worktree ?? false;
    let relativePath: string | null = matchedWs ? toPosixRelative(matchedWs.path, probe) : null;

    if ((!matchedWs || !matchedWs.git) && exists) {
      const gitRoot = findEnclosingGitRoot(probe);
      if (gitRoot && (!matchedWs || gitRoot !== matchedWs.path)) {
        const details = readWorkspaceDetails(gitRoot);
        if (details.git?.repoKey) {
          const familyCandidates = allWorkspaces.filter((w) => !w.archived && w.git?.repoKey === details.git?.repoKey);
          const familyAnchor = familyCandidates.find((w) => w.primary) ?? familyCandidates[0] ?? null;
          if (familyAnchor && !allWorkspaces.some((w) => !w.archived && w.path === gitRoot)) {
            const familyProject = this.repo.project(familyAnchor.projectId);
            const rel = toPosixRelative(gitRoot, probe);
            discoveredGit = details.git;
            discoveredBranch = details.branch;
            discoveredWorktree = details.worktree;
            if (!matchedWs) relativePath = rel;
            unregisteredWorktree = {
              path: gitRoot,
              relativePath: rel,
              branch: details.branch,
              primary: details.primary,
              projectId: familyAnchor.projectId,
              projectName: familyProject?.name ?? "",
              primaryWorkspaceId: familyAnchor.id,
            };
          }
        }
      }
    }

    const repoKey = discoveredGit?.repoKey ?? null;
    const siblingWorktrees: WorkspaceLocateResult["siblingWorktrees"] = repoKey
      ? allWorkspaces
          .filter((w) => w.git?.repoKey === repoKey)
          .map((w) => ({
            workspaceId: w.id,
            path: w.path,
            branch: w.branch,
            primary: w.primary,
            registered: !w.archived,
          }))
      : [];
    if (unregisteredWorktree && !siblingWorktrees.some((s) => s.path === unregisteredWorktree.path)) {
      siblingWorktrees.push({
        workspaceId: null,
        path: unregisteredWorktree.path,
        branch: unregisteredWorktree.branch,
        primary: unregisteredWorktree.primary,
        registered: false,
      });
    }
    const wsAgents = matchedWs ? this.repo.agents().filter((a) => a.workspaceId === matchedWs.id && !a.archived) : [];
    return {
      inputPath,
      resolvedPath,
      exists,
      entryKind,
      relativePath,
      matchedWorkspace:
        matchedWs && project
          ? {
              id: matchedWs.id,
              projectId: project.id,
              projectName: project.name,
              name: matchedWs.name,
              path: matchedWs.path,
              exact: matchedWs.path === probe,
              archived: matchedWs.archived,
            }
          : null,
      unregisteredWorktree,
      git: discoveredGit,
      branch: discoveredBranch,
      worktree: discoveredWorktree,
      siblingWorktrees,
      activeAgentCount: wsAgents.filter((a) => a.state === "running" || a.state === "waiting" || a.state === "pending")
        .length,
      attentionCount: wsAgents.filter((a) => !!a.attention).length,
    };
  }

  /** Lists all Git Worktrees sharing the Workspace's repository, merged with Ramulus Workspace registration state & real ahead/behind telemetry. */
  async listWorktrees(workspaceId: string): Promise<WorktreeEntry[]> {
    return this.runWithEnv(async () => {
      const ws = this.repo.workspace(workspaceId);
      if (!ws) throw new CommandError("not_found", "Workspace not found");
      if (ws.unavailable) throw new CommandError("workspace_unavailable", ws.unavailable);
      const wsGit = ws.git;
      if (!wsGit) return [];
      const hostWorkspaces = this.repo.workspaces().filter((w) => w.hostId === this.hostId);
      const byPath = new Map(hostWorkspaces.map((w) => [w.path, w]));
      const byId = new Map(hostWorkspaces.map((w) => [w.id, w]));
      const familySig = hostWorkspaces
        .filter((w) => w.git?.repoKey === wsGit.repoKey)
        .map((w) => `${w.id}:${w.path}:${w.originWorkspaceId ?? ""}:${w.baseRef ?? ""}:${w.archived ? 1 : 0}`)
        .join("|");
      const cacheKey = `${wsGit.repoKey}\0${wsGit.primaryPath}\0${familySig}`;

      const gitRows = await this.telemetryCache.get(
        cacheKey,
        (fetchSignal) =>
          withGitAbortSignal(fetchSignal, async () => {
            const porcelain = await listWorktreesPorcelain(ws.path, fetchSignal);
            const primaryPorcelain = porcelain.find((wt) => wt.path === wsGit.primaryPath) ?? porcelain[0] ?? null;
            const primaryBranch = primaryPorcelain?.branch ?? null;
            const rows: CachedWorktreeGitRow[] = new Array(porcelain.length);
            let cursor = 0;
            const worker = async () => {
              while (cursor < porcelain.length) {
                const i = cursor++;
                const wt = porcelain[i];
                if (!wt) continue;
                const reg = byPath.get(wt.path) ?? null;
                const isAccessible = !wt.prunable && existsSync(wt.path);
                const dirtyFiles = isAccessible ? await dirtyFilesOf(wt.path, fetchSignal) : [];
                const isPrimary = wt.path === wsGit.primaryPath;
                const originWs = reg?.originWorkspaceId ? byId.get(reg.originWorkspaceId) : undefined;
                const compareBase = !isPrimary
                  ? (reg?.baseRef ?? (originWs && !originWs.archived ? originWs.branch : null) ?? primaryBranch)
                  : null;
                const headRef = wt.branch ?? wt.head;
                const [aheadBehind, upstreamStat] = isAccessible
                  ? await Promise.all([
                      compareBase && headRef
                        ? revListAheadBehind(wt.path, compareBase, headRef, fetchSignal)
                        : Promise.resolve(null),
                      getUpstreamStatus(wt.path, wt.branch, fetchSignal),
                    ])
                  : [null, { upstream: null, ahead: null, behind: null }];
                rows[i] = {
                  path: wt.path,
                  branch: wt.branch,
                  headCommit: wt.head,
                  primary: isPrimary,
                  detached: wt.detached,
                  locked: wt.locked,
                  prunable: wt.prunable,
                  dirtyCount: dirtyFiles.length,
                  ahead: aheadBehind?.ahead ?? null,
                  behind: aheadBehind?.behind ?? null,
                  upstream: upstreamStat.upstream,
                  upstreamAhead: upstreamStat.ahead,
                  upstreamBehind: upstreamStat.behind,
                };
              }
            };
            await Promise.all(
              Array.from({ length: Math.min(TELEMETRY_CONCURRENCY, porcelain.length) }, () => worker()),
            );
            return rows;
          }),
        currentGitAbortSignal(),
      );

      // Re-read live Workspace registration, PR cache, and active Agent counts over the cached Git snapshot.
      const liveWorkspaces = this.repo.workspaces().filter((w) => w.hostId === this.hostId);
      const liveByPath = new Map(liveWorkspaces.map((w) => [w.path, w]));
      const cachedPrs = this.prCache.get(wsGit.repoKey);
      const validCachedPrs = cachedPrs && cachedPrs.expiresAt > this.now() ? cachedPrs.prsByHead : null;
      const allAgents = this.repo.agents().filter((a) => !a.archived);

      return gitRows.map((row) => {
        const reg = liveByPath.get(row.path) ?? null;
        const wsAgents = reg ? allAgents.filter((a) => a.workspaceId === reg.id) : [];
        const activeAgents = wsAgents
          .filter((a) => a.state === "running" || a.state === "waiting" || a.state === "pending")
          .map((a) => ({ id: a.id, title: a.title, state: a.state, attention: a.attention }));
        return {
          workspaceId: reg?.id ?? null,
          registered: !!reg && !reg.archived,
          name: reg?.name ?? null,
          projectId: reg?.projectId ?? null,
          path: row.path,
          branch: row.branch,
          headCommit: row.headCommit,
          primary: row.primary,
          detached: row.detached,
          locked: row.locked,
          prunable: row.prunable,
          dirtyCount: row.dirtyCount,
          ahead: row.ahead,
          behind: row.behind,
          upstream: row.upstream,
          upstreamAhead: row.upstreamAhead,
          upstreamBehind: row.upstreamBehind,
          pr: row.branch && validCachedPrs ? (validCachedPrs.get(row.branch) ?? null) : null,
          originWorkspaceId: reg?.originWorkspaceId ?? null,
          createdByAgentId: reg?.createdByAgentId ?? null,
          linkedAgentId: reg?.linkedAgentId ?? null,
          baseRef: reg?.baseRef ?? null,
          activeAgents,
          attentionCount: wsAgents.filter((a) => !!a.attention).length,
        };
      });
    });
  }

  /** Lists local & remote branches plus exact default worktree directory preview for a Git Workspace. */
  async getGitBranches(workspaceId: string): Promise<GitBranchListResult> {
    return this.runWithEnv(async () => {
      const ws = this.repo.workspace(workspaceId);
      if (!ws) throw new CommandError("not_found", "Workspace not found");
      if (ws.unavailable) throw new CommandError("workspace_unavailable", ws.unavailable);
      if (!ws.git) throw new CommandError("not_git_repo", "Workspace is not a Git repository");
      const defaultWorktreeDir = resolve(this.worktreesRoot, ws.git.repoKey);
      return listGitBranches(ws.path, defaultWorktreeDir);
    });
  }

  private invalidateRepoPrCache(repoKey: string | null | undefined): void {
    if (repoKey) {
      this.prCache.delete(repoKey);
      this.invalidateTelemetry(repoKey);
    }
  }

  private async fetchRepoPrCache(repoKey: string, repoPath: string, forceRefresh: boolean): Promise<RepoPrCacheEntry> {
    const now = this.now();
    if (!forceRefresh) {
      const cached = this.prCache.get(repoKey);
      if (cached && cached.expiresAt > now) return cached;
      const inflight = this.prInFlight.get(repoKey);
      if (inflight) return inflight;
    }
    const load = (async (): Promise<RepoPrCacheEntry> => {
      const probe = await probeGhCli(repoPath, { force: forceRefresh });
      const prsByHead = new Map<string, GitPullRequestSummary>();
      if (probe.status === "ready") {
        const list = await listRepoPrsViaGh(repoPath);
        for (const pr of list) {
          const existing = prsByHead.get(pr.headRefName);
          // Prefer OPEN over MERGED/CLOSED for the same branch name.
          if (!existing || (existing.state !== "OPEN" && pr.state === "OPEN")) {
            prsByHead.set(pr.headRefName, pr);
          }
        }
      }
      const fetchedAt = this.now();
      const entry: RepoPrCacheEntry = {
        prsByHead,
        ghStatus: probe.status,
        ghMessage: probe.message,
        fetchedAt,
        expiresAt: fetchedAt + PR_CACHE_TTL_MS,
      };
      if (this.prCache.has(repoKey)) {
        this.prCache.delete(repoKey);
      } else if (this.prCache.size >= 128) {
        const oldest = this.prCache.keys().next().value;
        if (oldest !== undefined) this.prCache.delete(oldest);
      }
      this.prCache.set(repoKey, entry);
      return entry;
    })();
    this.prInFlight.set(repoKey, load);
    try {
      return await load;
    } finally {
      if (this.prInFlight.get(repoKey) === load) this.prInFlight.delete(repoKey);
    }
  }

  /** Returns live PR status (3-minute coalesced per-repo cache) + upstream counts + universal GitHub Compare URL. */
  async getPrStatus(workspaceId: string, options?: { forceRefresh?: boolean }): Promise<GitPrStatusResult> {
    return this.runWithEnv(async () => {
      const ws = this.repo.workspace(workspaceId);
      if (!ws) throw new CommandError("not_found", "Workspace not found");
      if (ws.unavailable) throw new CommandError("workspace_unavailable", ws.unavailable);
      if (!ws.git) throw new CommandError("not_git_repo", "Workspace is not a Git repository");
      const repoSlug = ws.git.github ? `${ws.git.github.owner}/${ws.git.github.repo}` : null;
      const originWs = ws.originWorkspaceId ? this.repo.workspace(ws.originWorkspaceId) : undefined;
      const primaryWs = this.repo
        .workspaces()
        .find((w) => w.hostId === this.hostId && !w.archived && w.git?.repoKey === ws.git?.repoKey && w.primary);
      const defaultBaseBranch =
        ws.baseRef ?? (originWs && !originWs.archived ? originWs.branch : null) ?? primaryWs?.branch ?? "main";
      const [cacheEntry, upstreamStat] = await Promise.all([
        this.fetchRepoPrCache(ws.git.repoKey, ws.path, Boolean(options?.forceRefresh)),
        getUpstreamStatus(ws.path, ws.branch),
      ]);
      const pr = ws.branch ? (cacheEntry.prsByHead.get(ws.branch) ?? null) : null;
      const compareUrl = buildGitHubCompareUrl(repoSlug, defaultBaseBranch, ws.branch);
      return {
        ghStatus: cacheEntry.ghStatus,
        ghMessage: cacheEntry.ghMessage,
        repoSlug,
        branch: ws.branch,
        defaultBaseBranch,
        upstream: upstreamStat.upstream,
        upstreamAhead: upstreamStat.ahead,
        upstreamBehind: upstreamStat.behind,
        pr,
        compareUrl,
        fetchedAt: cacheEntry.fetchedAt,
      };
    });
  }

  /** Two-phase `git.fetch`. */
  prepareGitFetch(cmd: CommandOf<"git.fetch">): () => Promise<Record<string, string>> {
    const ws = this.repo.workspace(cmd.workspaceId);
    if (!ws) throw new CommandError("not_found", "Workspace not found");
    if (ws.unavailable) throw new CommandError("workspace_unavailable", ws.unavailable);
    if (!ws.git) throw new CommandError("not_git_repo", "Workspace is not a Git repository");
    return () =>
      this.runWithEnv(async () => {
        try {
          await fetchGitRemote(ws.path, { remote: cmd.remote ?? null, prune: cmd.prune ?? true });
          this.invalidateTelemetry(ws.git?.repoKey);
          return { workspaceId: ws.id, remote: cmd.remote ?? "all" };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new CommandError(err instanceof GitWorktreeError ? err.code : "git_fetch_failed", msg);
        }
      });
  }

  /** Two-phase `git.push` (safe `--force-with-lease` only, invalidates PR cache, emits `worktree_op`). */
  prepareGitPush(
    cmd: CommandOf<"git.push">,
    callerAgentId: string | null = null,
  ): () => Promise<Record<string, string>> {
    const ws = this.repo.workspace(cmd.workspaceId);
    if (!ws) throw new CommandError("not_found", "Workspace not found");
    if (ws.unavailable) throw new CommandError("workspace_unavailable", ws.unavailable);
    if (!ws.git) throw new CommandError("not_git_repo", "Workspace is not a Git repository");
    const branch = cmd.branch?.trim() || ws.branch;
    if (!branch) throw new CommandError("detached_head", "Cannot push a detached HEAD without specifying a branch");

    const now = this.now();
    const opId = newId("wtop");
    const op: WorktreeOperation = {
      id: opId,
      commandId: cmd.commandId,
      kind: "push",
      repoKey: ws.git.repoKey,
      gitCommonDir: ws.git.gitCommonDir,
      sourceWorkspaceId: ws.id,
      targetPath: ws.path,
      branch,
      status: "pending",
      workspaceId: ws.id,
      projectId: ws.projectId,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.saveWorktreeOp(op);
    this.upsertWorktreeOpItem(callerAgentId, op, { targetWorkspaceId: ws.id });

    return () =>
      this.runWithEnv(async () => {
        try {
          const pushed = await pushGitBranch(ws.path, {
            remote: cmd.remote ?? null,
            branch,
            setUpstream: cmd.setUpstream ?? true,
            forceWithLease: cmd.forceWithLease ?? false,
          });
          this.invalidateRepoPrCache(ws.git?.repoKey);
          this.repo.write(() => {
            const completedOp: WorktreeOperation = { ...op, status: "completed", updatedAt: this.now() };
            this.repo.saveWorktreeOp(completedOp);
            this.upsertWorktreeOpItem(callerAgentId, completedOp, {
              targetWorkspaceId: ws.id,
              message: `Pushed ${pushed.branch} to ${pushed.remote}`,
            });
          });
          return { operationId: opId, workspaceId: ws.id, remote: pushed.remote, branch: pushed.branch };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.repo.write(() => {
            const failedOp: WorktreeOperation = { ...op, status: "failed", error: msg, updatedAt: this.now() };
            this.repo.saveWorktreeOp(failedOp);
            this.upsertWorktreeOpItem(callerAgentId, failedOp, { targetWorkspaceId: ws.id, message: msg });
          });
          throw new CommandError(err instanceof GitWorktreeError ? err.code : "git_push_failed", msg, {
            operationId: opId,
          });
        }
      });
  }

  /** Two-phase `git.pr.create` (pushes first if requested, uses `gh` when ready or returns universal GitHub Compare URL). */
  prepareGitPrCreate(
    cmd: CommandOf<"git.pr.create">,
    callerAgentId: string | null = null,
  ): () => Promise<Record<string, string>> {
    const ws = this.repo.workspace(cmd.workspaceId);
    if (!ws) throw new CommandError("not_found", "Workspace not found");
    if (ws.unavailable) throw new CommandError("workspace_unavailable", ws.unavailable);
    if (!ws.git) throw new CommandError("not_git_repo", "Workspace is not a Git repository");
    const branch = ws.branch;
    if (!branch) throw new CommandError("detached_head", "Cannot open a Pull Request from a detached HEAD");

    const originWs = ws.originWorkspaceId ? this.repo.workspace(ws.originWorkspaceId) : undefined;
    const primaryWs = this.repo
      .workspaces()
      .find((w) => w.hostId === this.hostId && !w.archived && w.git?.repoKey === ws.git?.repoKey && w.primary);
    const baseBranch =
      cmd.baseBranch?.trim() ||
      ws.baseRef ||
      (originWs && !originWs.archived ? originWs.branch : null) ||
      primaryWs?.branch ||
      "main";
    const repoSlug = ws.git.github ? `${ws.git.github.owner}/${ws.git.github.repo}` : null;

    const now = this.now();
    const opId = newId("wtop");
    const op: WorktreeOperation = {
      id: opId,
      commandId: cmd.commandId,
      kind: "pr",
      repoKey: ws.git.repoKey,
      gitCommonDir: ws.git.gitCommonDir,
      sourceWorkspaceId: ws.id,
      targetPath: ws.path,
      branch,
      status: "pending",
      workspaceId: ws.id,
      projectId: ws.projectId,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.saveWorktreeOp(op);
    this.upsertWorktreeOpItem(callerAgentId, op, { targetWorkspaceId: ws.id });

    return () =>
      this.runWithEnv(async () => {
        try {
          if (cmd.pushFirst !== false) {
            await pushGitBranch(ws.path, { remote: "origin", branch, setUpstream: true, forceWithLease: false });
          }
          const probe = await probeGhCli(ws.path);
          if (probe.status !== "ready") {
            const compareUrl = buildGitHubCompareUrl(repoSlug, baseBranch, branch);
            this.invalidateRepoPrCache(ws.git?.repoKey);
            this.repo.write(() => {
              const completedOp: WorktreeOperation = { ...op, status: "completed", updatedAt: this.now() };
              this.repo.saveWorktreeOp(completedOp);
              this.upsertWorktreeOpItem(callerAgentId, completedOp, {
                targetWorkspaceId: ws.id,
                prUrl: compareUrl,
                message: compareUrl
                  ? `Pushed ${branch}; open GitHub Compare to finalize PR`
                  : `Pushed ${branch}; gh CLI unavailable (${probe.status})`,
              });
            });
            return {
              operationId: opId,
              workspaceId: ws.id,
              branch,
              baseBranch,
              ghStatus: probe.status,
              ...(compareUrl ? { fallbackCompareUrl: compareUrl } : {}),
            };
          }

          const created = await createPrViaGh(ws.path, {
            title: cmd.title,
            body: cmd.body ?? "",
            baseBranch,
            headBranch: branch,
            draft: cmd.draft ?? false,
          });
          this.invalidateRepoPrCache(ws.git?.repoKey);
          this.repo.write(() => {
            const completedOp: WorktreeOperation = { ...op, status: "completed", updatedAt: this.now() };
            this.repo.saveWorktreeOp(completedOp);
            this.upsertWorktreeOpItem(callerAgentId, completedOp, {
              targetWorkspaceId: ws.id,
              prUrl: created.url || null,
              prNumber: created.number,
              message: created.number ? `Opened PR #${created.number} -> ${baseBranch}` : `Opened PR -> ${baseBranch}`,
            });
          });
          return {
            operationId: opId,
            workspaceId: ws.id,
            branch,
            baseBranch,
            prUrl: created.url,
            ...(created.number !== null ? { prNumber: String(created.number) } : {}),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.repo.write(() => {
            const failedOp: WorktreeOperation = { ...op, status: "failed", error: msg, updatedAt: this.now() };
            this.repo.saveWorktreeOp(failedOp);
            this.upsertWorktreeOpItem(callerAgentId, failedOp, { targetWorkspaceId: ws.id, message: msg });
          });
          throw new CommandError(err instanceof GitWorktreeError ? err.code : "git_pr_create_failed", msg, {
            operationId: opId,
          });
        }
      });
  }

  /** Computes diff between two sibling Worktrees without mutating either working tree. */
  async diffWorktrees(options: {
    baseWorkspaceId: string;
    targetWorkspaceId: string;
    mode?: "three-dot" | "two-dot";
    statOnly?: boolean;
    path?: string;
  }): Promise<WorktreeDiffResult> {
    return this.runWithEnv(async () => {
      const base = this.repo.workspace(options.baseWorkspaceId);
      const target = this.repo.workspace(options.targetWorkspaceId);
      if (!base || !target) throw new CommandError("not_found", "Specified worktree workspace not found");
      if (!base.git || !target.git || base.git.repoKey !== target.git.repoKey) {
        throw new CommandError("invalid", "Workspaces do not belong to the same Git repository");
      }
      const baseRef = base.branch ?? base.git.headCommit;
      const targetRef = target.branch ?? target.git.headCommit;
      if (!baseRef || !targetRef) throw new CommandError("invalid", "Unable to resolve Git ref for worktree");
      try {
        return await diffGitRefs({
          repoKey: base.git.repoKey,
          repoPath: base.path,
          targetPath: target.path,
          baseWorkspaceId: base.id,
          targetWorkspaceId: target.id,
          baseBranch: base.branch,
          targetBranch: target.branch,
          baseRef,
          targetRef,
          mode: options.mode ?? "three-dot",
          ...(options.statOnly !== undefined ? { statOnly: options.statOnly } : {}),
          ...(options.path ? { path: options.path } : {}),
        });
      } catch (err) {
        if (err instanceof GitWorktreeError) throw new CommandError(err.code, err.message);
        throw err;
      }
    });
  }

  /** Zero-side-effect merge conflict detection using `git merge-tree --write-tree`. */
  async checkConflicts(sourceWorkspaceId: string, targetWorkspaceId: string): Promise<WorktreeConflictReport> {
    return this.runWithEnv(async () => {
      const source = this.repo.workspace(sourceWorkspaceId);
      const target = this.repo.workspace(targetWorkspaceId);
      if (!source || !target) throw new CommandError("not_found", "Specified worktree workspace not found");
      if (!source.git || !target.git || source.git.repoKey !== target.git.repoKey) {
        throw new CommandError("invalid", "Workspaces do not belong to the same Git repository");
      }
      const sourceRef = source.branch ?? source.git.headCommit;
      const targetRef = target.branch ?? target.git.headCommit;
      if (!sourceRef || !targetRef) throw new CommandError("invalid", "Unable to resolve Git ref for worktree");
      return checkConflictsMergeTree({
        repoKey: target.git.repoKey,
        repoPath: target.path,
        sourcePath: source.path,
        targetPath: target.path,
        sourceWorkspaceId: source.id,
        targetWorkspaceId: target.id,
        sourceRef,
        targetRef,
      });
    });
  }

  /** Two-phase `workspace.create` (empty / git-init / clone). */
  prepareWorkspaceCreate(cmd: CommandOf<"workspace.create">): () => Promise<Record<string, string>> {
    const now = this.now();
    const targetPath = expandHomePath(cmd.path);
    this.assertNotFenced(targetPath);

    const normalizedClone = cmd.mode.kind === "clone" ? normalizeGitCloneInput(cmd.mode.url) : null;
    const effectiveBranch =
      cmd.mode.kind === "clone"
        ? cmd.mode.branch?.trim() || normalizedClone?.branch || null
        : (cmd.mode.defaultBranch ?? null);
    const effectiveDepth =
      cmd.mode.kind === "clone" ? (cmd.mode.depth ?? normalizedClone?.depth ?? undefined) : undefined;

    const opId = newId("wtop");
    const op: WorktreeOperation = {
      id: opId,
      commandId: cmd.commandId,
      kind: "workspace_create",
      repoKey: null,
      gitCommonDir: null,
      sourceWorkspaceId: null,
      targetPath,
      branch: effectiveBranch,
      status: "pending",
      workspaceId: null,
      projectId: cmd.projectId,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.saveWorktreeOp(op);

    return () =>
      this.runWithEnv(async () => {
        const cloneHandle =
          cmd.mode.kind === "clone"
            ? this.gitClones?.begin({
                operationId: opId,
                commandId: cmd.commandId,
                scope: "workspace",
                label: normalizedClone?.slug ?? normalizedClone?.displayUrl ?? cmd.mode.url,
                targetPath,
              })
            : undefined;
        try {
          const created = await createWorkspaceOnDisk(
            cmd.mode.kind === "clone"
              ? {
                  kind: "clone",
                  targetPath,
                  url: normalizedClone?.url ?? cmd.mode.url,
                  ...(effectiveBranch ? { branch: effectiveBranch } : {}),
                  ...(effectiveDepth ? { depth: effectiveDepth } : {}),
                  ...(cloneHandle ? { signal: cloneHandle.signal, onProgress: (p) => cloneHandle.fromParsed(p) } : {}),
                }
              : {
                  kind: "empty",
                  targetPath,
                  initGit: cmd.mode.initGit,
                  ...(cmd.mode.defaultBranch ? { defaultBranch: cmd.mode.defaultBranch } : {}),
                },
          );
          cloneHandle?.update({ phase: "registering", percent: 98, detail: null });
          let projectId = "";
          let wsId = "";
          this.repo.write(() => {
            projectId = this.ensureProject(cmd.projectId, cmd.name ?? workspaceNameFromPath(created.path));
            const existing = this.repo.workspaceByPath(this.hostId, created.path);
            if (existing) {
              wsId = existing.id;
              if (existing.archived) this.repo.saveWorkspace({ ...existing, archived: false });
            } else {
              wsId = newId("w");
              this.repo.saveWorkspace({
                id: wsId,
                projectId,
                hostId: this.hostId,
                name: cmd.name ?? workspaceNameFromPath(created.path),
                path: created.path,
                branch: null,
                primary: false,
                worktree: false,
                role: null,
                unavailable: null,
                avatar: cmd.avatar ?? null,
                archived: false,
                createdAt: this.now(),
              });
            }
            this.repo.saveWorktreeOp({
              ...op,
              status: "completed",
              workspaceId: wsId,
              projectId,
              targetPath: created.path,
              updatedAt: this.now(),
            });
          });
          cloneHandle?.complete({ workspaceId: wsId, projectId, targetPath: created.path });
          return { operationId: opId, projectId, workspaceId: wsId };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = err instanceof GitWorktreeError ? err.code : "workspace_create_failed";
          const cancelled = code === "git_clone_cancelled" || Boolean(cloneHandle?.signal.aborted);
          cloneHandle?.fail(msg, cancelled);
          this.repo.write(() => {
            this.repo.saveWorktreeOp({ ...op, status: "failed", error: msg, updatedAt: this.now() });
          });
          throw new CommandError(cancelled ? "git_clone_cancelled" : code, msg, {
            operationId: opId,
          });
        }
      });
  }

  /** Two-phase `worktree.create`: reserves fenced operation, runs `git worktree add`, registers sibling Workspace. */
  prepareWorktreeCreate(
    cmd: CommandOf<"worktree.create">,
    callerAgentId: string | null = null,
  ): () => Promise<Record<string, string>> {
    const base = this.repo.workspace(cmd.sourceWorkspaceId);
    if (!base) throw new CommandError("not_found", "Base workspace not found");
    if (base.archived) throw new CommandError("archived", "Base workspace is archived");
    if (base.unavailable) throw new CommandError("workspace_unavailable", base.unavailable);
    if (!base.git) throw new CommandError("not_git_repo", "Base workspace is not a Git repository");

    const slug = slugifyBranch(cmd.branch || cmd.name || `wt-${Date.now().toString(36)}`);
    const targetPath = cmd.path ? resolve(cmd.path) : resolve(this.worktreesRoot, base.git.repoKey, slug);
    this.assertNotFenced(targetPath);

    const carryMode: WorktreeCarryChangesMode = cmd.carryChanges ?? "none";
    const includeUntracked = cmd.includeUntracked !== false;
    const runBootstrap = cmd.runBootstrap !== false;

    const now = this.now();
    const opId = newId("wtop");
    const op: WorktreeOperation = {
      id: opId,
      commandId: cmd.commandId,
      kind: "create",
      repoKey: base.git.repoKey,
      gitCommonDir: base.git.gitCommonDir,
      sourceWorkspaceId: base.id,
      targetPath,
      branch: cmd.branch,
      status: "pending",
      workspaceId: null,
      projectId: cmd.projectId ?? base.projectId,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.saveWorktreeOp(op);
    this.upsertWorktreeOpItem(callerAgentId, op, {
      carryChanges: carryMode,
      bootstrapStatus: runBootstrap ? "pending" : "skipped",
    });

    return () =>
      this.runWithEnv(async () => {
        try {
          let snapshot: DirtyChangesSnapshot | null = null;
          if (carryMode === "copy" || carryMode === "move") {
            snapshot = await captureDirtyChangesSnapshot(base.path, includeUntracked);
          }

          const created = await createGitWorktree({
            baseRepoPath: base.path,
            targetPath,
            branch: cmd.branch,
            createBranch: cmd.createBranch,
            baseRef: cmd.baseRef,
          });

          let sourceCleanupWarning: string | null = null;
          if (snapshot) {
            try {
              await applyDirtyChangesSnapshot(created.path, snapshot);
            } catch (applyErr) {
              // Roll back newly created worktree cleanly; source working tree remains 100% untouched.
              await removeGitWorktree({
                baseRepoPath: base.path,
                worktreePath: created.path,
                forceDirty: true,
                forceUnmerged: true,
                deleteBranch: cmd.createBranch ? cmd.branch : null,
              }).catch(() => {});
              throw applyErr;
            }
            if (carryMode === "move") {
              const cleaned = await cleanSourceDirtyChanges(base.path, snapshot);
              sourceCleanupWarning = cleaned.warning;
            }
          }

          const project = this.repo.project(cmd.projectId ?? base.projectId);
          const discovery = runBootstrap ? discoverWorktreeBootstrap(base.path, base, project) : null;
          const copiedFiles =
            discovery && (discovery.copyIgnoredFiles.length > 0 || discovery.symlinkPaths.length > 0)
              ? copyBootstrapFiles(base.path, created.path, discovery.copyIgnoredFiles, discovery.symlinkPaths)
              : [];

          let bootstrapStatus: WorktreeBootstrapRunStatus = !runBootstrap
            ? "skipped"
            : discovery?.setupCommand
              ? discovery.trusted
                ? "running"
                : "needs_trust"
              : copiedFiles.length > 0
                ? "completed"
                : "skipped";

          let wsId = "";
          this.repo.write(() => {
            const projectId = cmd.projectId ?? base.projectId;
            const existing = this.repo.workspaceByPath(this.hostId, created.path);
            if (existing) {
              wsId = existing.id;
              this.repo.saveWorkspace({
                ...existing,
                archived: false,
                originWorkspaceId: base.id,
                createdByAgentId: callerAgentId ?? existing.createdByAgentId ?? null,
                baseRef: cmd.baseRef ?? base.branch ?? null,
                ...(cmd.avatar !== undefined ? { avatar: cmd.avatar } : {}),
              });
            } else {
              wsId = newId("w");
              this.repo.saveWorkspace({
                id: wsId,
                projectId,
                hostId: this.hostId,
                name: cmd.name ?? cmd.branch ?? basename(created.path),
                path: created.path,
                branch: created.branch,
                primary: false,
                worktree: true,
                originWorkspaceId: base.id,
                createdByAgentId: callerAgentId ?? null,
                baseRef: cmd.baseRef ?? base.branch ?? null,
                role: null,
                unavailable: null,
                avatar: cmd.avatar ?? null,
                archived: false,
                createdAt: this.now(),
              });
            }
            const completedOp: WorktreeOperation = {
              ...op,
              status: "completed",
              workspaceId: wsId,
              targetPath: created.path,
              updatedAt: this.now(),
            };
            this.repo.saveWorktreeOp(completedOp);
            this.upsertWorktreeOpItem(callerAgentId, completedOp, {
              targetWorkspaceId: wsId,
              carryChanges: carryMode,
              bootstrapStatus,
              copiedFiles,
              bootstrapCommand: discovery?.setupCommand ?? null,
              bootstrapChecksum: discovery?.setupChecksum ?? null,
              ...(sourceCleanupWarning ? { message: sourceCleanupWarning } : {}),
            });
          });
          this.invalidateTelemetry(base.git?.repoKey);

          let bootstrapTerminalId: string | null = null;
          if (runBootstrap && discovery?.setupCommand && discovery.trusted && this.runBootstrapCommand) {
            try {
              bootstrapTerminalId = await this.runBootstrapCommand(wsId, created.path, discovery.setupCommand);
              if (!bootstrapTerminalId) bootstrapStatus = "failed";
            } catch {
              bootstrapStatus = "failed";
            }
            this.repo.write(() => {
              const latestOp = this.repo.worktreeOp(opId);
              if (latestOp) {
                this.upsertWorktreeOpItem(callerAgentId, latestOp, {
                  targetWorkspaceId: wsId,
                  carryChanges: carryMode,
                  bootstrapStatus,
                  copiedFiles,
                  bootstrapTerminalId,
                  bootstrapCommand: discovery.setupCommand,
                  bootstrapChecksum: discovery.setupChecksum,
                  ...(sourceCleanupWarning ? { message: sourceCleanupWarning } : {}),
                });
              }
            });
          } else if (bootstrapStatus === "running") {
            bootstrapStatus = "skipped";
          }

          return {
            operationId: opId,
            workspaceId: wsId,
            path: created.path,
            branch: created.branch ?? cmd.branch,
            carryChanges: carryMode,
            bootstrapStatus,
            ...(copiedFiles.length > 0 ? { copiedFiles: copiedFiles.join(",") } : {}),
            ...(bootstrapTerminalId ? { bootstrapTerminalId } : {}),
            ...(discovery?.setupCommand ? { bootstrapCommand: discovery.setupCommand } : {}),
            ...(discovery?.setupChecksum ? { bootstrapChecksum: discovery.setupChecksum } : {}),
            ...(sourceCleanupWarning ? { sourceCleanupWarning } : {}),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.repo.write(() => {
            const failedOp: WorktreeOperation = { ...op, status: "failed", error: msg, updatedAt: this.now() };
            this.repo.saveWorktreeOp(failedOp);
            this.upsertWorktreeOpItem(callerAgentId, failedOp, {
              message: msg,
              carryChanges: carryMode,
              bootstrapStatus: "failed",
            });
          });
          throw new CommandError(err instanceof GitWorktreeError ? err.code : "worktree_create_failed", msg, {
            operationId: opId,
          });
        }
      });
  }

  /** Adopts an existing unmanaged Git Worktree directory into the matching Ramulus Project. */
  adoptWorktree(cmd: CommandOf<"worktree.adopt">): Record<string, string> {
    const source = this.repo.workspace(cmd.sourceWorkspaceId);
    if (!source) throw new CommandError("not_found", "Source repository workspace not found");
    const dir = this.resolveWorkspaceDirectory(cmd.path);
    if (dir.status !== "available")
      throw new CommandError("workspace_unavailable", "Worktree directory does not exist or is inaccessible");
    const existing = this.repo.workspaceByPath(this.hostId, dir.path);
    if (existing) {
      if (existing.archived) this.repo.saveWorkspace({ ...existing, archived: false });
      this.invalidateTelemetry(source.git?.repoKey);
      return { workspaceId: existing.id, projectId: existing.projectId, path: dir.path };
    }
    const projectId = cmd.projectId
      ? this.ensureProject(cmd.projectId, workspaceNameFromPath(dir.path))
      : source.projectId;
    const details = readWorkspaceDetails(dir.path);
    const repoKey = details.git?.repoKey ?? source.git?.repoKey ?? null;
    const primaryInFamily =
      !details.primary && repoKey
        ? this.repo
            .workspaces()
            .find((w) => w.hostId === this.hostId && !w.archived && w.primary && w.git?.repoKey === repoKey)
        : null;
    const wsId = newId("w");
    this.repo.saveWorkspace({
      id: wsId,
      projectId,
      hostId: this.hostId,
      name: cmd.name ?? suggestWorktreeDisplayName(details.branch, dir.path),
      path: dir.path,
      branch: details.branch,
      primary: details.primary,
      worktree: !details.primary,
      originWorkspaceId: details.primary ? null : (primaryInFamily?.id ?? source.id),
      role: null,
      unavailable: null,
      archived: false,
      createdAt: this.now(),
    });
    this.invalidateTelemetry(repoKey);
    return { workspaceId: wsId, projectId, path: dir.path };
  }

  /** Atomically adopts up to 50 discovered unmanaged Git Worktree directories into a Project in one transaction. */
  adoptWorktreeBatch(cmd: CommandOf<"worktree.adoptBatch">): Record<string, string> {
    const project = this.repo.project(cmd.projectId);
    if (!project) throw new CommandError("not_found", "Project not found");
    if (project.personal) {
      throw new CommandError("forbidden", "Cannot adopt external worktrees into the Personal project");
    }

    const adoptedWorkspaceIds: string[] = [];
    const adoptedPaths: string[] = [];
    const skippedAlreadyRegistered: string[] = [];
    const touchedRepoKeys = new Set<string>();
    const seenPaths = new Set<string>();

    const allHostWorkspaces = this.repo.workspaces().filter((w) => w.hostId === this.hostId);
    const primaryByRepoKey = new Map<string, Workspace>();
    for (const w of allHostWorkspaces) {
      if (!w.archived && w.primary && w.git?.repoKey && !w.git.repoSubpath && !primaryByRepoKey.has(w.git.repoKey)) {
        primaryByRepoKey.set(w.git.repoKey, w);
      }
    }

    for (const item of cmd.items) {
      const source = this.repo.workspace(item.sourceWorkspaceId);
      if (!source)
        throw new CommandError("not_found", `Source repository workspace not found: ${item.sourceWorkspaceId}`);
      const dir = this.resolveWorkspaceDirectory(item.path);
      if (dir.status !== "available") {
        throw new CommandError(
          "workspace_unavailable",
          `Worktree directory does not exist or is inaccessible: ${item.path}`,
        );
      }
      if (seenPaths.has(dir.path)) continue;
      seenPaths.add(dir.path);

      const existing = this.repo.workspaceByPath(this.hostId, dir.path);
      if (existing) {
        if (existing.archived) {
          this.repo.saveWorkspace({ ...existing, archived: false });
          adoptedWorkspaceIds.push(existing.id);
          adoptedPaths.push(dir.path);
        } else {
          skippedAlreadyRegistered.push(existing.id);
        }
        if (source.git?.repoKey) touchedRepoKeys.add(source.git.repoKey);
        continue;
      }

      const details = readWorkspaceDetails(dir.path);
      const repoKey = details.git?.repoKey ?? source.git?.repoKey ?? null;
      const primaryInFamily = !details.primary && repoKey ? primaryByRepoKey.get(repoKey) : undefined;
      const wsId = newId("w");
      this.repo.saveWorkspace({
        id: wsId,
        projectId: project.id,
        hostId: this.hostId,
        name: item.name ?? suggestWorktreeDisplayName(details.branch, dir.path),
        path: dir.path,
        branch: details.branch,
        primary: details.primary,
        worktree: !details.primary,
        originWorkspaceId: details.primary ? null : (primaryInFamily?.id ?? source.id),
        role: null,
        unavailable: null,
        archived: false,
        createdAt: this.now(),
      });
      adoptedWorkspaceIds.push(wsId);
      adoptedPaths.push(dir.path);
      if (repoKey) touchedRepoKeys.add(repoKey);
    }

    for (const rk of touchedRepoKeys) {
      this.invalidateTelemetry(rk);
    }

    return {
      projectId: project.id,
      adoptedCount: String(adoptedWorkspaceIds.length),
      adoptedWorkspaceIds: adoptedWorkspaceIds.join(","),
      ...(adoptedPaths.length > 0 ? { adoptedPaths: JSON.stringify(adoptedPaths) } : {}),
      ...(skippedAlreadyRegistered.length > 0 ? { skippedAlreadyRegistered: skippedAlreadyRegistered.join(",") } : {}),
    };
  }

  /** Syncs a Worktree onto another ref via rebase or merge. */
  prepareWorktreeSync(
    cmd: CommandOf<"worktree.sync">,
    callerAgentId: string | null = null,
  ): () => Promise<Record<string, string>> {
    const ws = this.repo.workspace(cmd.workspaceId);
    if (!ws) throw new CommandError("not_found", "Target worktree not found");
    if (ws.unavailable) throw new CommandError("workspace_unavailable", ws.unavailable);
    const wsGit = ws.git;
    if (!wsGit) throw new CommandError("not_git_repo", "Workspace is not a Git repository");
    const now = this.now();
    const opId = newId("wtop");
    const op: WorktreeOperation = {
      id: opId,
      commandId: cmd.commandId,
      kind: "sync",
      repoKey: wsGit.repoKey,
      gitCommonDir: wsGit.gitCommonDir,
      sourceWorkspaceId: ws.originWorkspaceId ?? null,
      targetPath: ws.path,
      branch: ws.branch,
      status: "pending",
      workspaceId: ws.id,
      projectId: ws.projectId,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.saveWorktreeOp(op);
    this.upsertWorktreeOpItem(callerAgentId, op);

    return () =>
      this.runWithEnv(async () => {
        try {
          if (cmd.dryRun) {
            const check = await checkConflictsMergeTree({
              repoKey: wsGit.repoKey,
              repoPath: ws.path,
              sourcePath: ws.path,
              targetPath: ws.path,
              sourceWorkspaceId: ws.id,
              targetWorkspaceId: ws.id,
              sourceRef: cmd.fromRef,
              targetRef: ws.branch ?? "HEAD",
            });
            this.repo.write(() => {
              const completedOp: WorktreeOperation = { ...op, status: "completed", updatedAt: this.now() };
              this.repo.saveWorktreeOp(completedOp);
              this.upsertWorktreeOpItem(callerAgentId, completedOp, {
                conflictedFiles: check.conflictedFiles,
                message: check.clean ? null : `Dry run found ${check.conflictedFiles.length} conflicted file(s)`,
              });
            });
            return { operationId: opId, workspaceId: ws.id, clean: String(check.clean) };
          }
          const res = await syncGitWorktree({
            worktreePath: ws.path,
            fromRef: cmd.fromRef,
            strategy: cmd.strategy,
            leaveConflicts: cmd.leaveConflicts,
          });
          this.repo.write(() => {
            const completedOp: WorktreeOperation = { ...op, status: "completed", updatedAt: this.now() };
            this.repo.saveWorktreeOp(completedOp);
            const latest = this.repo.workspace(ws.id);
            if (latest) this.repo.saveWorkspace(latest);
            this.upsertWorktreeOpItem(callerAgentId, completedOp);
          });
          this.invalidateTelemetry(ws.git?.repoKey);
          return { operationId: opId, workspaceId: ws.id, headCommit: res.headCommit ?? "" };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.repo.write(() => {
            const failedOp: WorktreeOperation = { ...op, status: "failed", error: msg, updatedAt: this.now() };
            this.repo.saveWorktreeOp(failedOp);
            this.upsertWorktreeOpItem(callerAgentId, failedOp, { message: msg });
          });
          throw new CommandError(err instanceof GitWorktreeError ? err.code : "worktree_sync_failed", msg, {
            operationId: opId,
          });
        }
      });
  }

  /** Merges a source Worktree branch into a target Worktree safely. */
  prepareWorktreeMerge(
    cmd: CommandOf<"worktree.merge">,
    callerAgentId: string | null = null,
  ): () => Promise<Record<string, string>> {
    const source = this.repo.workspace(cmd.sourceWorkspaceId);
    const target = this.repo.workspace(cmd.targetWorkspaceId);
    if (!source || !target) throw new CommandError("not_found", "Specified worktree not found");
    if (!source.git || !target.git || source.git.repoKey !== target.git.repoKey) {
      throw new CommandError("invalid", "Worktrees do not belong to the same Git repository");
    }
    const targetGit = target.git;
    const sourceRef = source.branch ?? source.git.headCommit;
    if (!sourceRef) throw new CommandError("invalid", "Unable to resolve source worktree branch");
    if (cmd.deleteSource && !source.primary) {
      this.assertCanRemoveWorktree(source);
      if ((cmd.childWorktreePolicy ?? "reparent") === "block") {
        const children = this.activeChildWorktreesOf(source.id);
        if (children.length > 0) {
          throw new CommandError(
            "worktree_has_children",
            `Worktree still has ${children.length} child worktree(s); pass childWorktreePolicy="reparent" or remove children first`,
          );
        }
      }
    }

    const now = this.now();
    const opId = newId("wtop");
    const op: WorktreeOperation = {
      id: opId,
      commandId: cmd.commandId,
      kind: "merge",
      repoKey: target.git.repoKey,
      gitCommonDir: target.git.gitCommonDir,
      sourceWorkspaceId: source.id,
      targetPath: target.path,
      branch: sourceRef,
      status: "pending",
      workspaceId: target.id,
      projectId: target.projectId,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.saveWorktreeOp(op);
    this.upsertWorktreeOpItem(callerAgentId, op, { targetWorkspaceId: target.id });

    return () =>
      this.runWithEnv(async () => {
        try {
          const res = await mergeIntoTargetWorktree({
            targetWorktreePath: target.path,
            sourceRef,
            strategy: cmd.strategy,
            message: cmd.message ?? null,
          });
          let cleanupWarning: string | null = null;
          let sourceRemoved = false;
          if (cmd.deleteSource && !source.primary) {
            try {
              this.teardownWorktreeProcesses(source);
              await removeGitWorktree({
                baseRepoPath: targetGit.primaryPath ?? target.path,
                worktreePath: source.path,
                deleteBranch: cmd.deleteBranch ? source.branch : null,
              });
              sourceRemoved = true;
            } catch (cleanupErr) {
              cleanupWarning = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
            }
          }
          let reparentedWorkspaceIds: string[] = [];
          this.repo.write(() => {
            const at = this.now();
            if (sourceRemoved) {
              reparentedWorkspaceIds = this.reparentChildWorktreesInTx(source, target);
              this.archiveRemovedWorktreeInTx(source, at);
            }
            const completedOp: WorktreeOperation = {
              ...op,
              status: "completed",
              error: cleanupWarning,
              updatedAt: at,
            };
            this.repo.saveWorktreeOp(completedOp);
            const latest = this.repo.workspace(target.id);
            if (latest) this.repo.saveWorkspace(latest);
            this.upsertWorktreeOpItem(callerAgentId, completedOp, {
              targetWorkspaceId: target.id,
              message: cleanupWarning,
            });
          });
          this.invalidateTelemetry(targetGit.repoKey);
          return {
            operationId: opId,
            targetWorkspaceId: target.id,
            headCommit: res.headCommit ?? "",
            ...(cleanupWarning ? { cleanupWarning } : {}),
            ...(reparentedWorkspaceIds.length > 0 ? { reparentedWorkspaceIds: reparentedWorkspaceIds.join(",") } : {}),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.repo.write(() => {
            const failedOp: WorktreeOperation = { ...op, status: "failed", error: msg, updatedAt: this.now() };
            this.repo.saveWorktreeOp(failedOp);
            this.upsertWorktreeOpItem(callerAgentId, failedOp, { targetWorkspaceId: target.id, message: msg });
          });
          throw new CommandError(err instanceof GitWorktreeError ? err.code : "worktree_merge_failed", msg, {
            operationId: opId,
          });
        }
      });
  }

  /** Removes a derived Worktree immediately: stops active work, force-removes disk checkout/branch, optionally cascades children, and deletes workspace records. */
  prepareWorktreeRemove(
    cmd: CommandOf<"worktree.remove">,
    callerAgentId: string | null = null,
    stopWorkspaces?: (workspaceIds: readonly string[], reason: string) => Promise<void>,
  ): () => Promise<Record<string, string>> {
    const ws = this.repo.workspace(cmd.workspaceId);
    if (!ws) throw new CommandError("not_found", "Target worktree not found");
    if (ws.primary)
      throw new CommandError(
        "forbidden",
        "Cannot remove the primary repository workspace; remove a derived worktree instead",
      );
    if (ws.git?.repoSubpath) {
      throw new CommandError("forbidden", "Cannot remove a monorepo subpackage workspace as a Git worktree");
    }
    const wsGit = ws.git;
    if (!this.isRemovableDerivedWorktree(ws)) {
      throw new CommandError("not_git_repo", "Workspace is not a derived Git worktree");
    }
    const policy = cmd.childWorktreePolicy ?? "cascade";
    if (policy === "block") {
      const children = this.activeChildWorktreesOf(ws.id);
      if (children.length > 0) {
        throw new CommandError(
          "worktree_has_children",
          `Worktree still has ${children.length} child worktree(s); pass childWorktreePolicy="cascade" or "reparent", or remove children first`,
        );
      }
    }
    const targets = policy === "cascade" ? this.collectDescendantWorktreesBottomUp(ws) : [ws];
    const targetIds = targets.map((t) => t.id);

    const now = this.now();
    const opId = newId("wtop");
    const op: WorktreeOperation = {
      id: opId,
      commandId: cmd.commandId,
      kind: "remove",
      repoKey: wsGit?.repoKey ?? ws.id,
      gitCommonDir: wsGit?.gitCommonDir ?? ws.path,
      sourceWorkspaceId: ws.originWorkspaceId ?? null,
      targetPath: ws.path,
      branch: ws.branch,
      status: "pending",
      workspaceId: ws.id,
      projectId: ws.projectId,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.saveWorktreeOp(op);
    this.upsertWorktreeOpItem(callerAgentId, op, { targetWorkspaceId: ws.id });

    return () =>
      this.runWithEnv(async () => {
        const removedTargets: Workspace[] = [];
        try {
          const stopFn = stopWorkspaces ?? this.stopWorkspacesForRemoval;
          if (stopFn) {
            await stopFn(targetIds, "Worktree removed");
          }
          const allWorkspaces = this.repo.workspaces();
          for (const target of targets) {
            this.teardownWorktreeProcesses(target);
            const baseRepoPath = this.resolveBaseRepoPath(target, allWorkspaces);
            await removeGitWorktree({
              baseRepoPath: baseRepoPath ?? "",
              worktreePath: target.path,
              forceDirty: cmd.forceDirty ?? true,
              forceUnmerged: cmd.forceUnmerged ?? true,
              deleteBranch: (cmd.deleteBranch ?? true) ? target.branch : null,
              inferDeleteBranch: cmd.deleteBranch ?? true,
              managedWorktreesRoot: this.worktreesRoot,
            });
            removedTargets.push(target);
          }
          let reparentedWorkspaceIds: string[] = [];
          this.repo.write(() => {
            const at = this.now();
            if (policy === "reparent") {
              reparentedWorkspaceIds = this.reparentChildWorktreesInTx(ws, null);
            }
            for (const target of targets) {
              if (this.repo.workspace(target.id)) {
                this.repo.deleteWorkspace(target.id);
              }
            }
            const completedOp: WorktreeOperation = { ...op, status: "completed", updatedAt: at };
            this.repo.saveWorktreeOp(completedOp);
            this.upsertWorktreeOpItem(callerAgentId, completedOp, { targetWorkspaceId: ws.id });
          });
          this.invalidateTelemetry(ws.git?.repoKey);
          return {
            operationId: opId,
            workspaceId: ws.id,
            removedWorkspaceIds: targetIds.join(","),
            removedCount: String(targets.length),
            ...(reparentedWorkspaceIds.length > 0 ? { reparentedWorkspaceIds: reparentedWorkspaceIds.join(",") } : {}),
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.repo.write(() => {
            for (const removed of removedTargets) {
              if (this.repo.workspace(removed.id)) {
                this.repo.deleteWorkspace(removed.id);
              }
            }
            const failedOp: WorktreeOperation = { ...op, status: "failed", error: msg, updatedAt: this.now() };
            this.repo.saveWorktreeOp(failedOp);
            this.upsertWorktreeOpItem(callerAgentId, failedOp, { targetWorkspaceId: ws.id, message: msg });
          });
          throw new CommandError(err instanceof GitWorktreeError ? err.code : "worktree_remove_failed", msg, {
            operationId: opId,
          });
        }
      });
  }

  /** Reconciles an interrupted/unknown `worktree_operations` entry and clears its destination fence. */
  reconcile(operationId: string, surface: "workspace" | "worktree"): Record<string, string> {
    const op = this.repo.worktreeOp(operationId);
    if (!op || (op.kind === "workspace_create") !== (surface === "workspace")) {
      throw new CommandError("not_found", "Operation record not found for this command");
    }
    if (op.status === "completed" || op.status === "reconciled") {
      return { operationId: op.id, status: op.status, ...(op.workspaceId ? { workspaceId: op.workspaceId } : {}) };
    }
    const exists = existsSync(op.targetPath);
    let workspaceId = op.workspaceId;
    if ((op.kind === "create" || op.kind === "workspace_create") && exists) {
      const canonical = realpathSync(op.targetPath);
      const existing = this.repo.workspaceByPath(this.hostId, canonical);
      if (existing) {
        workspaceId = existing.id;
        if (existing.archived) this.repo.saveWorkspace({ ...existing, archived: false });
      } else {
        const base = op.sourceWorkspaceId ? this.repo.workspace(op.sourceWorkspaceId) : null;
        const projectId = op.projectId ?? base?.projectId ?? this.ensureProject(null, workspaceNameFromPath(canonical));
        workspaceId = newId("w");
        this.repo.saveWorkspace({
          id: workspaceId,
          projectId,
          hostId: this.hostId,
          name: op.branch ?? workspaceNameFromPath(canonical),
          path: canonical,
          branch: op.branch,
          primary: false,
          worktree: op.kind === "create",
          originWorkspaceId: base?.id ?? null,
          role: null,
          unavailable: null,
          archived: false,
          createdAt: this.now(),
        });
      }
    }
    if (op.kind === "remove" && !exists && op.workspaceId) {
      const ws = this.repo.workspace(op.workspaceId);
      if (ws) {
        const preDeletedBrowsers = this.repo.browserSessions().filter((s) => s.workspaceId === ws.id);
        const preDeletedComputers = this.repo.computerSessions().filter((s) => s.workspaceId === ws.id);
        this.repo.deleteWorkspace(ws.id);
        this.closeWorkspaceTerminals?.(ws.id, {
          browsers: preDeletedBrowsers,
          computers: preDeletedComputers,
        });
      }
    }
    const updated: WorktreeOperation = {
      ...op,
      status: "reconciled",
      workspaceId: workspaceId ?? null,
      updatedAt: this.now(),
    };
    this.repo.saveWorktreeOp(updated);
    return {
      operationId: updated.id,
      status: updated.status,
      ...(workspaceId ? { workspaceId } : {}),
    };
  }
}
