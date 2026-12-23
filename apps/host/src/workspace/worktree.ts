// Safe Git subprocess wrapper for Worktree topology discovery, atomic create/remove,
// zero-side-effect `git merge-tree --write-tree` conflict detection, diffing, sync, merge, and clone/init.
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  type GhCliStatus,
  type GitBranchInfo,
  type GitBranchListResult,
  type GitHubRepoItem,
  type GitHubRepoListResult,
  type GitPullRequestSummary,
  type HostFsEntryKind,
  type HostFsScanEntry,
  type HostFsScanResult,
  normalizeGitCloneInput,
  type Project,
  type Workspace,
  type WorktreeBootstrapDiscovery,
  type WorktreeConflictReport,
  type WorktreeDiffResult,
} from "@ramulus/core";
import { expandHomePath, relativePathInside } from "../util/paths.ts";
import { readWorkspaceDetails } from "./directory.ts";
import { buildCloneGitEnv, GitCloneError, type ParsedGitCloneProgress, runGitClone } from "./git-clone.ts";
import { hostGitLimiter } from "./git-limiter.ts";

const DIRTY_FILES_CONCURRENCY = 4;
const PREFETCH_TTL_MS = 2_000;

interface GitRequestContext {
  signal?: AbortSignal | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

const gitRequestContext = new AsyncLocalStorage<GitRequestContext>();
const prefetchedDirtyFiles = new Map<string, { promise: Promise<string[]>; expiresAt: number }>();

/** Returns the AbortSignal scoped to the current async execution tree, if any. */
export function currentGitAbortSignal(): AbortSignal | undefined {
  return gitRequestContext.getStore()?.signal;
}

/** Scopes an AbortSignal to all nested Git subprocess calls in the async execution tree. */
export function withGitAbortSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  if (!signal) return fn();
  const prev = gitRequestContext.getStore();
  return gitRequestContext.run({ ...prev, signal }, fn);
}

/** Scopes a resolved runtime environment (including managed git on PATH) to nested Git calls. */
export function withGitEnv<T>(env: NodeJS.ProcessEnv | undefined, fn: () => T): T {
  if (!env) return fn();
  const prev = gitRequestContext.getStore();
  return gitRequestContext.run({ ...prev, env }, fn);
}

function resolveSignal(signal?: AbortSignal): AbortSignal | undefined {
  const ctxSignal = gitRequestContext.getStore()?.signal;
  if (!signal) return ctxSignal;
  if (!ctxSignal) return signal;
  return AbortSignal.any([signal, ctxSignal]);
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string };
  return e.name === "AbortError" || e.code === "ABORT_ERR";
}

export class GitWorktreeError extends Error {
  readonly code: string;
  readonly stderr: string;
  constructor(code: string, message: string, stderr = "") {
    super(message);
    this.name = "GitWorktreeError";
    this.code = code;
    this.stderr = stderr;
  }
}

/** Strips repo-hijacking GIT_* variables while preserving safe transport vars (SSH/SSL). */
function cleanGitEnv(baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return buildCloneGitEnv(baseEnv ?? gitRequestContext.getStore()?.env ?? process.env);
}

function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = 30_000,
  signal?: AbortSignal,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }> {
  const effectiveSignal = resolveSignal(signal);
  if (effectiveSignal?.aborted) {
    const reason: unknown = effectiveSignal.reason;
    const err =
      reason instanceof Error ? reason : Object.assign(new Error("Git operation aborted"), { name: "AbortError" });
    return Promise.reject(err);
  }
  return hostGitLimiter.run(
    () =>
      new Promise((done, reject) => {
        execFile(
          "git",
          args,
          {
            cwd,
            env: cleanGitEnv(baseEnv),
            timeout: timeoutMs,
            maxBuffer: 16 * 1024 * 1024,
            windowsHide: true,
            ...(effectiveSignal ? { signal: effectiveSignal } : {}),
          },
          (err, stdout, stderr) => {
            const out = String(stdout ?? "");
            const errText = String(stderr ?? "");
            if (!err) return done({ ok: true, code: 0, stdout: out, stderr: errText });
            if (effectiveSignal?.aborted || isAbortError(err)) return reject(err);
            const code = typeof err.code === "number" ? err.code : null;
            done({ ok: false, code, stdout: out, stderr: errText || err.message });
          },
        );
      }),
    effectiveSignal,
  );
}

export interface PorcelainWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
}

async function computeDirtyFilesOf(repoPath: string, signal?: AbortSignal): Promise<string[]> {
  const res = await runGit(
    repoPath,
    ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--ignore-submodules=dirty"],
    30_000,
    signal,
  );
  if (!res.ok) return [];
  const records = res.stdout.split("\0");
  const files: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    if (!row || row.length <= 3) continue;
    files.push(row.slice(3));
    // In porcelain -z the destination comes first, followed by the old path.
    if (/[RC]/.test(row.slice(0, 2))) i++;
  }
  return files;
}

function prefetchDirtyFilesBounded(paths: readonly string[], signal?: AbortSignal): void {
  if (paths.length <= 1) return;
  const now = Date.now();
  // Sweep stale entries before queuing a new batch.
  for (const [k, v] of prefetchedDirtyFiles) {
    if (v.expiresAt <= now) prefetchedDirtyFiles.delete(k);
  }
  const resolvers = new Map<string, { resolve: (v: string[]) => void; reject: (err: unknown) => void }>();
  for (const p of paths) {
    let resFn!: (v: string[]) => void;
    let rejFn!: (err: unknown) => void;
    const promise = new Promise<string[]>((res, rej) => {
      resFn = res;
      rejFn = rej;
    });
    // Prevent unhandled rejections if the caller stops before consuming all entries.
    promise.catch(() => {});
    resolvers.set(p, { resolve: resFn, reject: rejFn });
    prefetchedDirtyFiles.set(p, { promise, expiresAt: now + PREFETCH_TTL_MS });
  }

  let cursor = 0;
  const runWorker = async () => {
    while (cursor < paths.length) {
      const target = paths[cursor++];
      if (!target) continue;
      const deferred = resolvers.get(target);
      if (!deferred) continue;
      if (signal?.aborted) {
        deferred.reject(signal.reason ?? Object.assign(new Error("Git operation aborted"), { name: "AbortError" }));
        continue;
      }
      try {
        deferred.resolve(await computeDirtyFilesOf(target, signal));
      } catch (err) {
        deferred.reject(err);
      }
    }
  };

  const workers = Math.min(DIRTY_FILES_CONCURRENCY, paths.length);
  for (let i = 0; i < workers; i++) {
    void runWorker();
  }
}

export interface FastGitWorktreeEntry {
  path: string;
  branch: string | null;
  headCommit: string | null;
  primary: boolean;
  detached: boolean;
  locked: boolean;
  updatedAt: number | null;
}

export interface FastGitWorktreesScanResult {
  entries: FastGitWorktreeEntry[];
  registeredPaths: string[] | null;
  prunableCount: number;
  initializingCount: number;
  dirFingerprint: string | null;
}

function parseGitHeadFile(
  gitCommonDir: string,
  headFilePath: string,
): { branch: string | null; headCommit: string | null; detached: boolean; updatedAt: number | null } {
  try {
    const st = statSync(headFilePath);
    const raw = readFileSync(headFilePath, "utf8").trim();
    const updatedAt = Number.isFinite(st.mtimeMs) ? Math.round(st.mtimeMs) : null;
    if (!raw) return { branch: null, headCommit: null, detached: true, updatedAt };
    const refMatch = /^ref:\s*(refs\/heads\/(.+))$/.exec(raw);
    if (refMatch?.[1] && refMatch[2]) {
      let headCommit: string | null = null;
      try {
        const loose = join(gitCommonDir, refMatch[1]);
        if (existsSync(loose)) {
          const sha = readFileSync(loose, "utf8").trim();
          if (/^[a-f0-9]{7,40}$/i.test(sha)) headCommit = sha;
        }
      } catch {
        // best-effort loose ref lookup (skip reading large packed-refs during fast discovery)
      }
      return { branch: refMatch[2], headCommit, detached: false, updatedAt };
    }
    if (/^[a-f0-9]{7,40}$/i.test(raw)) {
      return { branch: null, headCommit: raw, detached: true, updatedAt };
    }
    return { branch: null, headCommit: null, detached: true, updatedAt };
  } catch {
    return { branch: null, headCommit: null, detached: true, updatedAt: null };
  }
}

/** O(1) stat fingerprint of `<gitCommonDir>/worktrees` for fast discovery cache validation. */
export function readWorktreesDirFingerprint(gitCommonDir: string): string | null {
  try {
    const wtDir = join(gitCommonDir, "worktrees");
    const st = statSync(wtDir, { bigint: true });
    if (!st.isDirectory()) return null;
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return null;
  }
}

/**
 * Zero-subprocess Git worktree inventory directly from `<gitCommonDir>/worktrees/{gitdir,HEAD,locked}`
 * plus the primary checkout. Avoids spawning `git worktree list` or `git status` across worktrees.
 */
export function readGitWorktreesFast(
  gitCommonDir: string,
  options: { primaryPath?: string | null; maxEntries?: number } = {},
): FastGitWorktreesScanResult {
  const maxEntries = Math.max(1, Math.min(512, options.maxEntries ?? 256));
  const entries: FastGitWorktreeEntry[] = [];
  const seen = new Set<string>();
  let prunableCount = 0;
  let initializingCount = 0;

  let canonicalCommonDir = gitCommonDir;
  try {
    canonicalCommonDir = realpathSync(gitCommonDir);
  } catch {
    return { entries: [], registeredPaths: null, prunableCount: 0, initializingCount: 0, dirFingerprint: null };
  }

  // 1. Primary checkout (only when non-bare `.git` directory exists).
  const inferredPrimary =
    options.primaryPath ?? (basename(canonicalCommonDir) === ".git" ? dirname(canonicalCommonDir) : null);
  if (inferredPrimary) {
    try {
      const canonicalPrimary = realpathSync(inferredPrimary);
      if (lstatSync(join(canonicalPrimary, ".git")).isDirectory()) {
        const head = parseGitHeadFile(canonicalCommonDir, join(canonicalCommonDir, "HEAD"));
        seen.add(canonicalPrimary);
        entries.push({
          path: canonicalPrimary,
          branch: head.branch,
          headCommit: head.headCommit,
          primary: true,
          detached: head.detached,
          locked: false,
          updatedAt: head.updatedAt,
        });
      }
    } catch {
      // bare repo or missing primary checkout
    }
  }

  // 2. Linked worktrees indexed inside `<gitCommonDir>/worktrees/<adminName>/`.
  const worktreesDir = join(canonicalCommonDir, "worktrees");
  const dirFingerprint = readWorktreesDirFingerprint(canonicalCommonDir);
  // A checkout can be missing on disk but still registered (including locked or
  // prunable entries). Only a complete inventory can prove an external removal.
  let registeredPaths: string[] | null = [];
  let dirEntries: import("node:fs").Dirent[];
  try {
    dirEntries = readdirSync(worktreesDir, { withFileTypes: true });
  } catch (err) {
    // Git removes the admin directory along with the last linked worktree.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || dirFingerprint !== null) registeredPaths = null;
    return { entries, registeredPaths, prunableCount, initializingCount, dirFingerprint };
  }

  for (const dirent of dirEntries) {
    if (entries.length >= maxEntries) {
      registeredPaths = null;
      break;
    }
    if (!dirent.isDirectory()) continue;
    const adminDir = join(worktreesDir, dirent.name);
    const lockedPath = join(adminDir, "locked");
    let locked = false;
    try {
      if (lstatSync(lockedPath).isFile()) {
        locked = true;
        const lockReason = readFileSync(lockedPath, "utf8").slice(0, 64).trim().toLowerCase();
        if (lockReason.startsWith("initializing")) {
          initializingCount += 1;
          registeredPaths = null;
          continue;
        }
      }
    } catch {
      // not locked
    }

    const gitdirFile = join(adminDir, "gitdir");
    let rawGitdir = "";
    let gitdirMtime: number | null = null;
    try {
      const st = statSync(gitdirFile);
      gitdirMtime = Number.isFinite(st.mtimeMs) ? Math.round(st.mtimeMs) : null;
      rawGitdir = readFileSync(gitdirFile, "utf8").trim();
    } catch {
      registeredPaths = null;
      prunableCount += 1;
      continue;
    }
    if (!rawGitdir || basename(rawGitdir) !== ".git") {
      registeredPaths = null;
      prunableCount += 1;
      continue;
    }

    const rawWorktreePath = dirname(resolve(adminDir, rawGitdir));
    registeredPaths?.push(rawWorktreePath);
    let canonicalWtPath = "";
    try {
      canonicalWtPath = realpathSync(rawWorktreePath);
      if (!lstatSync(join(canonicalWtPath, ".git")).isFile()) {
        prunableCount += 1;
        continue;
      }
    } catch {
      prunableCount += 1;
      continue;
    }
    if (seen.has(canonicalWtPath)) continue;
    seen.add(canonicalWtPath);

    const head = parseGitHeadFile(canonicalCommonDir, join(adminDir, "HEAD"));
    entries.push({
      path: canonicalWtPath,
      branch: head.branch,
      headCommit: head.headCommit,
      primary: false,
      detached: head.detached,
      locked,
      updatedAt: head.updatedAt ?? gitdirMtime,
    });
  }

  if (registeredPaths && (!dirFingerprint || readWorktreesDirFingerprint(canonicalCommonDir) !== dirFingerprint)) {
    registeredPaths = null;
  }
  return { entries, registeredPaths, prunableCount, initializingCount, dirFingerprint };
}

export async function listWorktreesPorcelain(
  repoPath: string,
  signal?: AbortSignal,
  options?: { prefetchDirty?: boolean },
): Promise<PorcelainWorktree[]> {
  const effectiveSignal = resolveSignal(signal);
  const res = await runGit(
    repoPath,
    ["--no-optional-locks", "worktree", "list", "--porcelain"],
    30_000,
    effectiveSignal,
  );
  if (!res.ok)
    throw new GitWorktreeError(
      "git_worktree_list_failed",
      `Failed to list Git worktrees: ${res.stderr.trim()}`,
      res.stderr,
    );
  const blocks = res.stdout
    .split(/\r?\n\r?\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  const items: PorcelainWorktree[] = [];
  for (const block of blocks) {
    let wtPath = "";
    let head: string | null = null;
    let branch: string | null = null;
    let bare = false;
    let detached = false;
    let locked = false;
    let prunable = false;
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) wtPath = line.slice("worktree ".length).trim();
      else if (line.startsWith("HEAD ")) head = line.slice("HEAD ".length).trim();
      else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "bare") bare = true;
      else if (line === "detached") detached = true;
      else if (line === "locked" || line.startsWith("locked ")) locked = true;
      else if (line === "prunable" || line.startsWith("prunable ")) prunable = true;
    }
    if (!wtPath) continue;
    let canonical = wtPath;
    try {
      canonical = realpathSync(wtPath);
    } catch {
      // keep reported path for prunable/missing entries
    }
    items.push({ path: canonical, head, branch, bare, detached, locked, prunable });
  }
  if (options?.prefetchDirty !== false) {
    const activePaths = items.filter((wt) => !wt.prunable && existsSync(wt.path)).map((wt) => wt.path);
    prefetchDirtyFilesBounded(activePaths, effectiveSignal);
  }
  return items;
}

export async function dirtyFilesOf(repoPath: string, signal?: AbortSignal): Promise<string[]> {
  const prefetched = prefetchedDirtyFiles.get(repoPath);
  if (prefetched) {
    prefetchedDirtyFiles.delete(repoPath);
    if (prefetched.expiresAt > Date.now()) {
      return prefetched.promise;
    }
  }
  return computeDirtyFilesOf(repoPath, signal);
}

async function isDirtyWorkingTree(repoPath: string, signal?: AbortSignal): Promise<boolean> {
  return (await dirtyFilesOf(repoPath, signal)).length > 0;
}

export async function createGitWorktree(options: {
  baseRepoPath: string;
  targetPath: string;
  branch: string;
  createBranch?: boolean;
  baseRef?: string | null;
}): Promise<{ path: string; branch: string | null; headCommit: string | null }> {
  const absTarget = resolve(options.targetPath);
  mkdirSync(dirname(absTarget), { recursive: true });
  const args = ["worktree", "add"];
  const exists = await runGit(options.baseRepoPath, [
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${options.branch}`,
  ]);
  if (exists.ok && options.createBranch !== false && options.baseRef) {
    throw new GitWorktreeError(
      "branch_already_exists",
      `Branch "${options.branch}" already exists; omit --from / pass --existing-branch to check out the existing branch`,
    );
  }
  if (exists.ok || options.createBranch === false) {
    args.push(absTarget, options.branch);
  } else {
    args.push("-b", options.branch, absTarget);
    if (options.baseRef) args.push(options.baseRef);
  }
  const res = await runGit(options.baseRepoPath, args, 60_000);
  if (!res.ok) {
    throw new GitWorktreeError(
      "git_worktree_add_failed",
      `Failed to create worktree: ${res.stderr.trim()}`,
      res.stderr,
    );
  }
  const canonical = realpathSync(absTarget);
  const headRes = await runGit(canonical, ["rev-parse", "HEAD"]);
  return {
    path: canonical,
    branch: options.branch,
    headCommit: headRes.ok ? headRes.stdout.trim() : null,
  };
}

function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    const trailing: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      trailing.unshift(basename(cur));
      cur = parent;
      try {
        return join(realpathSync(cur), ...trailing);
      } catch {
        // continue walking up until an existing ancestor is found
      }
    }
  }
}

function isStrictlyInsideRoot(rootPath: string | null | undefined, targetPath: string): boolean {
  if (!rootPath) return false;
  const canonicalRoot = canonicalizePath(rootPath);
  const canonicalTarget = canonicalizePath(targetPath);
  return Boolean(relativePathInside(canonicalRoot, canonicalTarget));
}

function isPrimaryGitRepoDir(dirPath: string): boolean {
  try {
    return lstatSync(join(dirPath, ".git")).isDirectory();
  } catch {
    return false;
  }
}

function parseLinkedWorktreeDotGit(
  worktreePath: string,
): { gitDir: string; inferredBaseRepoPath: string | null } | null {
  const dotGit = join(worktreePath, ".git");
  try {
    if (!lstatSync(dotGit).isFile()) return null;
    const raw = readFileSync(dotGit, "utf8");
    const ref = /^gitdir:\s*(.+)$/m.exec(raw)?.[1]?.trim();
    if (!ref) return null;
    const gitDir = resolve(worktreePath, ref);
    if (!/[\\/]worktrees[\\/][^\\/]+$/.test(gitDir)) return null;
    let commonDir = resolve(gitDir, "..", "..");
    const commonFile = join(gitDir, "commondir");
    if (existsSync(commonFile)) {
      const relCommon = readFileSync(commonFile, "utf8").trim();
      if (relCommon) commonDir = resolve(gitDir, relCommon);
    }
    const candidateBase = basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
    const inferredBaseRepoPath = existsSync(candidateBase) ? candidateBase : existsSync(commonDir) ? commonDir : null;
    return { gitDir, inferredBaseRepoPath };
  } catch {
    return null;
  }
}

function makeTreeWritable(dirPath: string): void {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      try {
        chmodSync(dirPath, 0o700);
      } catch {
        // ignore chmod errors on read-only mounts
      }
      for (const entry of readdirSync(dirPath)) {
        makeTreeWritable(join(dirPath, entry));
      }
    } else {
      try {
        chmodSync(dirPath, 0o600);
      } catch {
        // ignore chmod errors
      }
    }
  } catch {
    // ignore missing entries during cleanup
  }
}

function forceRemoveDirectory(targetPath: string): void {
  try {
    rmSync(targetPath, { recursive: true, force: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM" || code === "ENOTEMPTY" || code === "EBUSY") {
      makeTreeWritable(targetPath);
      rmSync(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return;
    }
    throw err;
  }
}

export async function removeGitWorktree(options: {
  baseRepoPath: string;
  worktreePath: string;
  forceDirty?: boolean;
  forceUnmerged?: boolean;
  deleteBranch?: string | null;
  /** When true and `deleteBranch` is null/omitted, infer the worktree's branch from `git worktree list --porcelain` before pruning (handles externally deleted worktree dirs). */
  inferDeleteBranch?: boolean;
  /** Optional Ramulus-managed worktrees root; when `forceDirty` is enabled and git cannot remove an orphaned checkout strictly inside this root (or a verified linked worktree), fall back to direct directory cleanup + `git worktree prune`. */
  managedWorktreesRoot?: string | null;
}): Promise<void> {
  const worktreeExists = existsSync(options.worktreePath);
  const linkedDotGit = worktreeExists ? parseLinkedWorktreeDotGit(options.worktreePath) : null;
  const effectiveBase =
    options.baseRepoPath && existsSync(options.baseRepoPath)
      ? options.baseRepoPath
      : (linkedDotGit?.inferredBaseRepoPath ?? "");
  const baseExists = Boolean(effectiveBase && existsSync(effectiveBase));

  const canonicalTarget = canonicalizePath(options.worktreePath);
  if (worktreeExists) {
    const canonicalBase = baseExists ? canonicalizePath(effectiveBase) : null;
    if ((canonicalBase && canonicalTarget === canonicalBase) || isPrimaryGitRepoDir(canonicalTarget)) {
      throw new GitWorktreeError(
        "git_worktree_remove_primary_forbidden",
        "Refusing to remove a primary Git repository directory as a derived worktree",
      );
    }
  }

  let branchToDelete = options.deleteBranch ?? null;
  if (!branchToDelete && options.inferDeleteBranch && baseExists) {
    try {
      const entries = await listWorktreesPorcelain(effectiveBase, undefined, { prefetchDirty: false });
      const matched = entries.find((entry) => canonicalizePath(entry.path) === canonicalTarget);
      if (matched?.branch) branchToDelete = matched.branch;
    } catch {
      // best-effort branch inference before prune
    }
  }

  const canForceUnlinkDir =
    Boolean(options.forceDirty) &&
    (isStrictlyInsideRoot(options.managedWorktreesRoot, options.worktreePath) || Boolean(linkedDotGit));

  if (!worktreeExists) {
    if (baseExists) {
      await runGit(effectiveBase, ["worktree", "prune"], 30_000);
    }
  } else if (baseExists) {
    const args = ["worktree", "remove"];
    if (options.forceDirty) args.push("--force", "--force");
    args.push(options.worktreePath);
    const res = await runGit(effectiveBase, args, 30_000);
    if (!res.ok) {
      if (canForceUnlinkDir) {
        forceRemoveDirectory(canonicalTarget);
        await runGit(effectiveBase, ["worktree", "prune"], 30_000);
      } else {
        throw new GitWorktreeError(
          "git_worktree_remove_failed",
          `Failed to remove worktree: ${res.stderr.trim()}`,
          res.stderr,
        );
      }
    }
  } else if (canForceUnlinkDir) {
    forceRemoveDirectory(canonicalTarget);
  }

  if (branchToDelete && baseExists) {
    const flag = options.forceUnmerged ? "-D" : "-d";
    await runGit(effectiveBase, ["branch", flag, branchToDelete]);
  }
}

export async function diffGitRefs(options: {
  repoKey: string;
  repoPath: string;
  targetPath: string;
  baseWorkspaceId: string;
  targetWorkspaceId: string;
  baseBranch: string | null;
  targetBranch: string | null;
  baseRef: string;
  targetRef: string;
  mode: "three-dot" | "two-dot";
  statOnly?: boolean;
  path?: string;
  signal?: AbortSignal;
}): Promise<WorktreeDiffResult> {
  const signal = resolveSignal(options.signal);
  const range =
    options.mode === "three-dot"
      ? `${options.baseRef}...${options.targetRef}`
      : `${options.baseRef}..${options.targetRef}`;
  const diff = ["--literal-pathspecs", "-c", "core.quotePath=false", "diff"];
  const commonArgs = [range, ...(options.path ? ["--", options.path.replaceAll("\\", "/")] : [])];
  const [statRes, shortStatRes, mbRes, headRes, targetDirtyFiles] = await Promise.all([
    runGit(options.repoPath, [...diff, "--numstat", "-z", ...commonArgs], 30_000, signal),
    runGit(options.repoPath, [...diff, "--stat", ...commonArgs], 30_000, signal),
    runGit(options.repoPath, ["merge-base", options.baseRef, options.targetRef], 30_000, signal),
    runGit(options.repoPath, ["rev-parse", options.targetRef], 30_000, signal),
    dirtyFilesOf(options.targetPath, signal),
  ]);
  if (!statRes.ok) {
    throw new GitWorktreeError(
      "git_diff_failed",
      `Failed to compute worktree diff: ${statRes.stderr.trim()}`,
      statRes.stderr,
    );
  }
  const files: WorktreeDiffResult["files"] = [];
  const stats = statRes.stdout.split("\0");
  for (let i = 0; i < stats.length; i++) {
    const row = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(stats[i] ?? "");
    if (!row) continue;
    const [, addRaw, delRaw, path] = row;
    // For a rename or copy, --numstat -z emits an empty field, then old and new names.
    if (!path) i += 2;
    const filePath = path || stats[i];
    if (!filePath) continue;
    files.push({
      path: filePath,
      status: "M",
      additions: addRaw === "-" ? null : Number.parseInt(addRaw ?? "0", 10),
      deletions: delRaw === "-" ? null : Number.parseInt(delRaw ?? "0", 10),
    });
  }
  let patch: string | null = null;
  if (!options.statOnly) {
    const patchRes = await runGit(options.repoPath, [...diff, ...commonArgs], 30_000, signal);
    if (patchRes.ok) patch = patchRes.stdout;
  }
  return {
    repoKey: options.repoKey,
    baseWorkspaceId: options.baseWorkspaceId,
    targetWorkspaceId: options.targetWorkspaceId,
    baseBranch: options.baseBranch,
    targetBranch: options.targetBranch,
    mergeBase: mbRes.ok ? mbRes.stdout.trim() : null,
    targetHead: headRes.ok ? headRes.stdout.trim() : null,
    stat: shortStatRes.ok ? shortStatRes.stdout.trim() : "",
    files,
    patch,
    targetDirtyFiles,
  };
}

/** Zero-side-effect merge conflict probe using `git merge-tree --write-tree` (touches no working tree or index). */
export async function checkConflictsMergeTree(options: {
  repoKey: string;
  repoPath: string;
  sourcePath: string;
  targetPath: string;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  sourceRef: string;
  targetRef: string;
  signal?: AbortSignal;
}): Promise<WorktreeConflictReport> {
  const signal = resolveSignal(options.signal);
  const [res, mbRes, srcCommit, tgtCommit, sourceDirty, targetDirty] = await Promise.all([
    runGit(
      options.repoPath,
      ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", options.targetRef, options.sourceRef],
      30_000,
      signal,
    ),
    runGit(options.repoPath, ["merge-base", options.targetRef, options.sourceRef], 30_000, signal),
    runGit(options.repoPath, ["rev-parse", options.sourceRef], 30_000, signal),
    runGit(options.repoPath, ["rev-parse", options.targetRef], 30_000, signal),
    isDirtyWorkingTree(options.sourcePath, signal),
    isDirtyWorkingTree(options.targetPath, signal),
  ]);
  const baseCommit = mbRes.ok ? mbRes.stdout.trim() : null;
  const sourceCommit = srcCommit.ok ? srcCommit.stdout.trim() : null;
  const targetCommit = tgtCommit.ok ? tgtCommit.stdout.trim() : null;
  if (res.ok) {
    return {
      repoKey: options.repoKey,
      sourceWorkspaceId: options.sourceWorkspaceId,
      targetWorkspaceId: options.targetWorkspaceId,
      clean: true,
      baseCommit,
      sourceCommit,
      targetCommit,
      conflictedFiles: [],
      sourceDirty,
      targetDirty,
    };
  }
  // The first field is the result tree OID. Without messages the rest are literal file names.
  const conflictedFiles = res.stdout.split("\0").slice(1).filter(Boolean);
  return {
    repoKey: options.repoKey,
    sourceWorkspaceId: options.sourceWorkspaceId,
    targetWorkspaceId: options.targetWorkspaceId,
    clean: false,
    baseCommit,
    sourceCommit,
    targetCommit,
    conflictedFiles,
    sourceDirty,
    targetDirty,
  };
}

export async function syncGitWorktree(options: {
  worktreePath: string;
  fromRef: string;
  strategy: "rebase" | "merge";
  leaveConflicts?: boolean;
}): Promise<{ headCommit: string | null }> {
  const dirty = await isDirtyWorkingTree(options.worktreePath);
  if (dirty) {
    throw new GitWorktreeError("dirty_worktree", "Worktree has uncommitted changes; commit or stash before syncing");
  }
  const args = options.strategy === "rebase" ? ["rebase", options.fromRef] : ["merge", "--no-edit", options.fromRef];
  const res = await runGit(options.worktreePath, args, 60_000);
  if (!res.ok) {
    if (!options.leaveConflicts) {
      await runGit(options.worktreePath, [options.strategy, "--abort"]);
    }
    throw new GitWorktreeError("sync_conflict", `Sync conflict: ${res.stderr.trim()}`, res.stderr);
  }
  const head = await runGit(options.worktreePath, ["rev-parse", "HEAD"]);
  return { headCommit: head.ok ? head.stdout.trim() : null };
}

export async function mergeIntoTargetWorktree(options: {
  targetWorktreePath: string;
  sourceRef: string;
  strategy: "ff" | "merge" | "squash";
  message?: string | null;
}): Promise<{ headCommit: string | null }> {
  const dirty = await isDirtyWorkingTree(options.targetWorktreePath);
  if (dirty) {
    throw new GitWorktreeError("dirty_worktree", "Target worktree has uncommitted changes; clean it before merging");
  }
  const args = ["merge"];
  if (options.strategy === "ff") args.push("--ff-only");
  else if (options.strategy === "merge") args.push("--no-ff", "--no-edit");
  else if (options.strategy === "squash") args.push("--squash");
  if (options.message && options.strategy === "merge") args.push("-m", options.message);
  args.push(options.sourceRef);

  const res = await runGit(options.targetWorktreePath, args, 60_000);
  if (!res.ok) {
    if (options.strategy !== "squash") await runGit(options.targetWorktreePath, ["merge", "--abort"]);
    else await runGit(options.targetWorktreePath, ["reset", "--hard", "HEAD"]);
    throw new GitWorktreeError("merge_conflict", `Merge failed and was aborted: ${res.stderr.trim()}`, res.stderr);
  }
  if (options.strategy === "squash") {
    const commitMsg = options.message?.trim() || `Merge ${options.sourceRef}`;
    const c = await runGit(options.targetWorktreePath, ["commit", "-m", commitMsg]);
    if (!c.ok) {
      await runGit(options.targetWorktreePath, ["reset", "--hard", "HEAD"]);
      throw new GitWorktreeError("merge_commit_failed", `Squash commit failed: ${c.stderr.trim()}`, c.stderr);
    }
  }
  const head = await runGit(options.targetWorktreePath, ["rev-parse", "HEAD"]);
  return { headCommit: head.ok ? head.stdout.trim() : null };
}

export async function createWorkspaceOnDisk(options: {
  kind: "empty" | "clone";
  targetPath: string;
  initGit?: boolean;
  defaultBranch?: string;
  url?: string;
  branch?: string;
  depth?: number;
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: ParsedGitCloneProgress) => void) | undefined;
}): Promise<{ path: string }> {
  const absTarget = expandHomePath(options.targetPath);
  if (options.kind === "clone") {
    if (!options.url?.trim()) throw new GitWorktreeError("invalid", "URL is required in clone mode");
    if (existsSync(absTarget))
      throw new GitWorktreeError("already_exists", `Target directory already exists: ${absTarget}`);
    const normalized = normalizeGitCloneInput(options.url);
    const effectiveUrl = normalized.url;
    const effectiveBranch = options.branch?.trim() || normalized.branch || undefined;
    const effectiveDepth = options.depth ?? normalized.depth ?? undefined;
    const effectiveSignal = resolveSignal(options.signal);
    const parentDir = dirname(absTarget);
    mkdirSync(parentDir, { recursive: true });
    try {
      await runGitClone({
        url: effectiveUrl,
        targetPath: absTarget,
        branch: effectiveBranch,
        depth: effectiveDepth,
        env: gitRequestContext.getStore()?.env ?? process.env,
        signal: effectiveSignal,
        isGhAuthenticated: async () =>
          (await probeGhCli(parentDir, effectiveSignal ? { signal: effectiveSignal } : undefined)).status === "ready",
        onProgress: options.onProgress,
      });
    } catch (err) {
      if (err instanceof GitCloneError) {
        throw new GitWorktreeError(err.code, err.message, err.stderr);
      }
      throw err;
    }
    return { path: realpathSync(absTarget) };
  }
  mkdirSync(absTarget, { recursive: true });
  if (options.initGit) {
    const args = ["init"];
    if (options.defaultBranch) args.push("-b", options.defaultBranch);
    const res = await runGit(absTarget, args);
    if (!res.ok)
      throw new GitWorktreeError(
        "git_init_failed",
        `Failed to initialize Git repository: ${res.stderr.trim()}`,
        res.stderr,
      );
  }
  return { path: realpathSync(absTarget) };
}

/** Runs `git rev-list --left-right --count <baseRef>...<headRef>` without touching the working tree. */
export async function revListAheadBehind(
  repoPath: string,
  baseRef: string,
  headRef: string,
  signal?: AbortSignal,
): Promise<{ ahead: number; behind: number } | null> {
  if (!baseRef || !headRef || baseRef === headRef) return { ahead: 0, behind: 0 };
  const res = await runGit(
    repoPath,
    ["--no-optional-locks", "rev-list", "--left-right", "--count", `${baseRef}...${headRef}`],
    15_000,
    signal,
  );
  if (!res.ok) return null;
  const parts = res.stdout.trim().split(/\s+/);
  if (parts.length < 2) return null;
  const behind = Number.parseInt(parts[0] ?? "", 10);
  const ahead = Number.parseInt(parts[1] ?? "", 10);
  if (!Number.isFinite(ahead) || !Number.isFinite(behind)) return null;
  return { ahead: Math.max(0, ahead), behind: Math.max(0, behind) };
}

/** Resolves the upstream tracking branch and ahead/behind counts for a checked-out branch. */
export async function getUpstreamStatus(
  repoPath: string,
  branch: string | null,
  signal?: AbortSignal,
): Promise<{ upstream: string | null; ahead: number | null; behind: number | null }> {
  if (!branch) return { upstream: null, ahead: null, behind: null };
  const upRes = await runGit(
    repoPath,
    ["--no-optional-locks", "rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{upstream}`],
    10_000,
    signal,
  );
  if (!upRes.ok || !upRes.stdout.trim()) return { upstream: null, ahead: null, behind: null };
  const upstream = upRes.stdout.trim();
  const counts = await revListAheadBehind(repoPath, upstream, branch, signal);
  return {
    upstream,
    ahead: counts?.ahead ?? null,
    behind: counts?.behind ?? null,
  };
}

/** Lists local and remote branches with upstream tracking metadata and checked-out worktree paths. */
export async function listGitBranches(
  repoPath: string,
  defaultWorktreeDir: string | null = null,
  signal?: AbortSignal,
): Promise<GitBranchListResult> {
  const [curRes, defRes, refsRes] = await Promise.all([
    runGit(repoPath, ["--no-optional-locks", "symbolic-ref", "--short", "HEAD"], 10_000, signal),
    runGit(repoPath, ["--no-optional-locks", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], 10_000, signal),
    runGit(
      repoPath,
      [
        "--no-optional-locks",
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname)\t%(refname:short)\t%(HEAD)\t%(upstream:short)\t%(upstream:track,nobracket)\t%(worktreepath)",
        "refs/heads",
        "refs/remotes",
      ],
      15_000,
      signal,
    ),
  ]);
  const current = curRes.ok && curRes.stdout.trim() ? curRes.stdout.trim() : null;
  let defaultBranch: string | null = null;
  if (defRes.ok && defRes.stdout.trim()) {
    defaultBranch = defRes.stdout.trim().replace(/^origin\//, "");
  }

  const local: GitBranchInfo[] = [];
  const remote: GitBranchInfo[] = [];
  if (refsRes.ok) {
    for (const line of refsRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [fullRef = "", shortName = "", headMark = "", upstream = "", track = "", wtPath = ""] = line.split("\t");
      if (!shortName || fullRef.endsWith("/HEAD")) continue;
      const isRemote = fullRef.startsWith("refs/remotes/");
      let ahead: number | null = null;
      let behind: number | null = null;
      if (track) {
        const aM = track.match(/ahead (\d+)/);
        const bM = track.match(/behind (\d+)/);
        if (aM?.[1]) ahead = Number.parseInt(aM[1], 10);
        if (bM?.[1]) behind = Number.parseInt(bM[1], 10);
        if (ahead === null && behind === null && upstream) {
          ahead = 0;
          behind = 0;
        }
      }
      const entry: GitBranchInfo = {
        name: shortName,
        current: headMark === "*",
        isRemote,
        upstream: upstream || null,
        ahead,
        behind,
        worktreePath: wtPath || null,
      };
      if (isRemote) remote.push(entry);
      else local.push(entry);
    }
  }
  if (!defaultBranch) {
    const fallback = local.find((b) => b.name === "main" || b.name === "master");
    defaultBranch = fallback?.name ?? current ?? local[0]?.name ?? null;
  }
  return { current, defaultBranch, defaultWorktreeDir, local, remote };
}

/** Runs `git fetch` safely with non-interactive prompt disabled. */
export async function fetchGitRemote(
  repoPath: string,
  options?: { remote?: string | null; prune?: boolean },
): Promise<{ stdout: string; stderr: string }> {
  const args = ["fetch"];
  if (options?.prune !== false) args.push("--prune");
  if (options?.remote) args.push(options.remote);
  else args.push("--all");
  const res = await runGit(repoPath, args, 60_000);
  if (!res.ok) {
    throw new GitWorktreeError(
      "git_fetch_failed",
      `git fetch failed: ${res.stderr.trim() || "unknown error"}`,
      res.stderr,
    );
  }
  return { stdout: res.stdout, stderr: res.stderr };
}

/** Pushes a branch safely (`--set-upstream`, `--force-with-lease` only; raw `--force` is forbidden). */
export async function pushGitBranch(
  repoPath: string,
  options: { remote?: string | null; branch: string; setUpstream?: boolean; forceWithLease?: boolean },
): Promise<{ remote: string; branch: string; stdout: string; stderr: string }> {
  const remote = options.remote?.trim() || "origin";
  const args = ["push"];
  if (options.setUpstream !== false) args.push("--set-upstream");
  if (options.forceWithLease) args.push("--force-with-lease");
  args.push(remote, options.branch);
  const res = await runGit(repoPath, args, 60_000);
  if (!res.ok) {
    throw new GitWorktreeError(
      "git_push_failed",
      `git push failed: ${res.stderr.trim() || "unknown error"}`,
      res.stderr,
    );
  }
  return { remote, branch: options.branch, stdout: res.stdout, stderr: res.stderr };
}

/** Builds a universal GitHub Compare URL that works even when `gh` CLI is unavailable. */
export function buildGitHubCompareUrl(
  repoSlug: string | null,
  baseBranch: string | null,
  headBranch: string | null,
): string | null {
  if (!repoSlug || !headBranch) return null;
  const encHead = encodeURIComponent(headBranch);
  if (baseBranch && baseBranch !== headBranch) {
    const encBase = encodeURIComponent(baseBranch);
    return `https://github.com/${repoSlug}/compare/${encBase}...${encHead}?expand=1`;
  }
  return `https://github.com/${repoSlug}/compare/${encHead}?expand=1`;
}

function runGh(
  cwd: string,
  args: readonly string[],
  timeoutMs = 20_000,
  signal?: AbortSignal,
): Promise<{ ok: boolean; code: number | null; enoent: boolean; stdout: string; stderr: string }> {
  const effectiveSignal = resolveSignal(signal);
  if (effectiveSignal?.aborted) {
    return Promise.reject(
      effectiveSignal.reason ?? Object.assign(new Error("gh operation aborted"), { name: "AbortError" }),
    );
  }
  return new Promise((done, reject) => {
    execFile(
      "gh",
      args,
      {
        cwd,
        env: cleanGitEnv(),
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        ...(effectiveSignal ? { signal: effectiveSignal } : {}),
      },
      (err, stdout, stderr) => {
        const out = String(stdout ?? "");
        const errText = String(stderr ?? "");
        if (!err) return done({ ok: true, code: 0, enoent: false, stdout: out, stderr: errText });
        if (effectiveSignal?.aborted || isAbortError(err)) return reject(err);
        const e = err as NodeJS.ErrnoException;
        const enoent = e.code === "ENOENT";
        const code = typeof err.code === "number" ? err.code : null;
        done({ ok: false, code, enoent, stdout: out, stderr: errText || err.message });
      },
    );
  });
}

let cachedGhProbe: { status: GhCliStatus; message: string | null; expiresAt: number } | null = null;
const GH_PROBE_TTL_MS = 60_000;

/** Probes local `gh` CLI availability and authentication state (cached 60s). */
export async function probeGhCli(
  cwd: string,
  options?: { force?: boolean; signal?: AbortSignal },
): Promise<{ status: GhCliStatus; message: string | null }> {
  const now = Date.now();
  if (!options?.force && cachedGhProbe && cachedGhProbe.expiresAt > now) {
    return { status: cachedGhProbe.status, message: cachedGhProbe.message };
  }
  const ver = await runGh(cwd, ["--version"], 8_000, options?.signal);
  if (!ver.ok) {
    const res = {
      status: "not_installed" as const,
      message: ver.enoent ? "GitHub CLI (gh) is not installed" : ver.stderr.trim() || "gh unavailable",
    };
    cachedGhProbe = { ...res, expiresAt: now + GH_PROBE_TTL_MS };
    return res;
  }
  const auth = await runGh(cwd, ["auth", "status"], 10_000, options?.signal);
  if (!auth.ok) {
    const res = {
      status: "not_authenticated" as const,
      message: auth.stderr.trim() || "Run `gh auth login` to enable native PR creation",
    };
    cachedGhProbe = { ...res, expiresAt: now + GH_PROBE_TTL_MS };
    return res;
  }
  const res = { status: "ready" as const, message: null };
  cachedGhProbe = { ...res, expiresAt: now + GH_PROBE_TTL_MS };
  return res;
}

/** Fetches up to 100 PRs for a repository in ONE batched `gh pr list` call to avoid N+1 per worktree. */
export async function listRepoPrsViaGh(repoPath: string, signal?: AbortSignal): Promise<GitPullRequestSummary[]> {
  const res = await runGh(
    repoPath,
    [
      "pr",
      "list",
      "--state",
      "all",
      "--limit",
      "100",
      "--json",
      "number,title,state,isDraft,url,headRefName,baseRefName,updatedAt",
    ],
    20_000,
    signal,
  );
  if (!res.ok) return [];
  try {
    const raw = JSON.parse(res.stdout) as Array<Record<string, unknown>>;
    if (!Array.isArray(raw)) return [];
    const out: GitPullRequestSummary[] = [];
    for (const item of raw) {
      const num = typeof item.number === "number" ? item.number : Number(item.number);
      const stateRaw = String(item.state ?? "").toUpperCase();
      const state = stateRaw === "OPEN" || stateRaw === "CLOSED" || stateRaw === "MERGED" ? stateRaw : "OPEN";
      if (!Number.isFinite(num) || num <= 0 || typeof item.url !== "string" || typeof item.headRefName !== "string") {
        continue;
      }
      out.push({
        number: num,
        title: typeof item.title === "string" ? item.title : `PR #${num}`,
        state,
        isDraft: Boolean(item.isDraft),
        url: item.url,
        headRefName: item.headRefName,
        baseRefName: typeof item.baseRefName === "string" ? item.baseRefName : "",
        updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : null,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Creates a Pull Request using `gh pr create` and returns the created PR URL and number. */
export async function createPrViaGh(
  repoPath: string,
  options: { title: string; body: string; baseBranch?: string | null; headBranch: string; draft?: boolean },
): Promise<{ url: string; number: number | null }> {
  const args = ["pr", "create", "--title", options.title, "--body", options.body, "--head", options.headBranch];
  if (options.baseBranch) args.push("--base", options.baseBranch);
  if (options.draft) args.push("--draft");
  const res = await runGh(repoPath, args, 30_000);
  if (!res.ok) {
    throw new GitWorktreeError(
      "git_pr_create_failed",
      `gh pr create failed: ${res.stderr.trim() || res.stdout.trim()}`,
      res.stderr,
    );
  }
  const urlMatch = `${res.stdout}\n${res.stderr}`.match(/https?:\/\/\S+\/pull\/(\d+)/);
  const url =
    urlMatch?.[0] ??
    res.stdout
      .trim()
      .split(/\r?\n/)
      .find((l) => l.startsWith("http")) ??
    "";
  const num = urlMatch?.[1] ? Number.parseInt(urlMatch[1], 10) : null;
  return { url, number: Number.isFinite(num) ? num : null };
}

const MAX_CARRY_SINGLE_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_CARRY_TOTAL_BYTES = 200 * 1024 * 1024; // 200 MB

function runGitBuffer(
  cwd: string,
  args: readonly string[],
  timeoutMs = 30_000,
): Promise<{ ok: boolean; code: number | null; stdout: Buffer; stderr: string }> {
  return hostGitLimiter.run(
    () =>
      new Promise((done, reject) => {
        const child = spawn("git", args, {
          cwd,
          env: cleanGitEnv(),
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let totalBytes = 0;
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          child.kill("SIGKILL");
          reject(new GitWorktreeError("git_timeout", `git ${args[0] ?? ""} timed out`));
        }, timeoutMs);
        child.stdout.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_CARRY_TOTAL_BYTES) {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              child.kill("SIGKILL");
              reject(
                new GitWorktreeError(
                  "carry_changes_too_large",
                  "Dirty changes exceed the 200 MB safety cap for carrying across worktrees",
                ),
              );
            }
            return;
          }
          outChunks.push(chunk);
        });
        child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          done({
            ok: code === 0,
            code,
            stdout: Buffer.concat(outChunks),
            stderr: Buffer.concat(errChunks).toString("utf8"),
          });
        });
      }),
    gitRequestContext.getStore()?.signal,
  );
}

function runGitWithStdin(
  cwd: string,
  args: readonly string[],
  input: Buffer,
  timeoutMs = 30_000,
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string }> {
  return hostGitLimiter.run(
    () =>
      new Promise((done, reject) => {
        const child = spawn("git", args, {
          cwd,
          env: cleanGitEnv(),
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          child.kill("SIGKILL");
          reject(new GitWorktreeError("git_timeout", `git ${args[0] ?? ""} timed out`));
        }, timeoutMs);
        child.stdout.on("data", (c: Buffer) => outChunks.push(c));
        child.stderr.on("data", (c: Buffer) => errChunks.push(c));
        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          done({
            ok: code === 0,
            code,
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: Buffer.concat(errChunks).toString("utf8"),
          });
        });
        child.stdin.on("error", () => {
          // Ignore EPIPE when git exits early (e.g. invalid patch) before consuming stdin.
        });
        child.stdin.end(input);
      }),
    gitRequestContext.getStore()?.signal,
  );
}

export interface DirtyChangesSnapshot {
  sourcePath: string;
  stagedPatch: Buffer;
  unstagedPatch: Buffer;
  untrackedFiles: string[];
  totalBytes: number;
}

function isSafeRelativePath(root: string, relPath: string): string | null {
  if (!relPath || relPath.includes("\0") || isAbsolute(relPath)) return null;
  const rootReal = existsSync(root) ? realpathSync(root) : resolve(root);
  const full = resolve(rootReal, relPath);
  if (!relativePathInside(rootReal, full)) return null;
  return full;
}

/** Captures read-only staged/unstaged binary patches and untracked file list before worktree creation. */
export async function captureDirtyChangesSnapshot(
  sourcePath: string,
  includeUntracked = true,
): Promise<DirtyChangesSnapshot> {
  const staged = await runGitBuffer(sourcePath, ["diff", "--cached", "--binary"]);
  if (!staged.ok) {
    throw new GitWorktreeError("carry_changes_failed", `Failed to read staged changes: ${staged.stderr.trim()}`);
  }
  const unstaged = await runGitBuffer(sourcePath, ["diff", "--binary"]);
  if (!unstaged.ok) {
    throw new GitWorktreeError("carry_changes_failed", `Failed to read unstaged changes: ${unstaged.stderr.trim()}`);
  }
  let totalBytes = staged.stdout.length + unstaged.stdout.length;
  if (totalBytes > MAX_CARRY_TOTAL_BYTES) {
    throw new GitWorktreeError(
      "carry_changes_too_large",
      "Tracked dirty patches exceed the 200 MB safety cap for carrying across worktrees",
    );
  }

  const untrackedFiles: string[] = [];
  if (includeUntracked) {
    const ls = await runGitBuffer(sourcePath, ["ls-files", "--others", "--exclude-standard", "-z"]);
    if (ls.ok && ls.stdout.length > 0) {
      const entries = ls.stdout
        .toString("utf8")
        .split("\0")
        .filter((s) => s.length > 0);
      for (const relPath of entries) {
        const full = isSafeRelativePath(sourcePath, relPath);
        if (!full || !existsSync(full)) continue;
        const st = lstatSync(full);
        if (st.isSymbolicLink() || st.isDirectory()) continue;
        if (st.size > MAX_CARRY_SINGLE_FILE_BYTES) {
          throw new GitWorktreeError(
            "carry_changes_too_large",
            `Untracked file "${relPath}" exceeds the 50 MB single-file carry cap`,
          );
        }
        totalBytes += st.size;
        if (totalBytes > MAX_CARRY_TOTAL_BYTES) {
          throw new GitWorktreeError(
            "carry_changes_too_large",
            "Total dirty changes exceed the 200 MB carry cap across worktrees",
          );
        }
        untrackedFiles.push(relPath);
      }
    }
  }

  return {
    sourcePath,
    stagedPatch: staged.stdout,
    unstagedPatch: unstaged.stdout,
    untrackedFiles,
    totalBytes,
  };
}

/** Applies a captured dirty-change snapshot to a newly created worktree before any source cleanup runs. */
export async function applyDirtyChangesSnapshot(targetPath: string, snapshot: DirtyChangesSnapshot): Promise<number> {
  let appliedCount = 0;
  if (snapshot.stagedPatch.length > 0) {
    const res = await runGitWithStdin(
      targetPath,
      ["apply", "--binary", "--index", "--whitespace=nowarn"],
      snapshot.stagedPatch,
    );
    if (!res.ok) {
      throw new GitWorktreeError(
        "carry_changes_apply_failed",
        `Failed to apply staged changes to target worktree: ${res.stderr.trim()}`,
        res.stderr,
      );
    }
    appliedCount += 1;
  }
  if (snapshot.unstagedPatch.length > 0) {
    const res = await runGitWithStdin(targetPath, ["apply", "--binary", "--whitespace=nowarn"], snapshot.unstagedPatch);
    if (!res.ok) {
      throw new GitWorktreeError(
        "carry_changes_apply_failed",
        `Failed to apply unstaged changes to target worktree: ${res.stderr.trim()}`,
        res.stderr,
      );
    }
    appliedCount += 1;
  }
  for (const relPath of snapshot.untrackedFiles) {
    const srcFull = isSafeRelativePath(snapshot.sourcePath, relPath);
    const dstFull = isSafeRelativePath(targetPath, relPath);
    if (!srcFull || !dstFull) continue;
    mkdirSync(dirname(dstFull), { recursive: true });
    copyFileSync(srcFull, dstFull);
    appliedCount += 1;
  }
  return appliedCount;
}

/** Cleans moved dirty changes from the source workspace strictly after verified apply in target. */
export async function cleanSourceDirtyChanges(
  sourcePath: string,
  snapshot: DirtyChangesSnapshot,
): Promise<{ cleaned: boolean; warning: string | null }> {
  const warnings: string[] = [];
  if (snapshot.stagedPatch.length > 0 || snapshot.unstagedPatch.length > 0) {
    const reset = await runGit(sourcePath, ["reset", "--hard", "HEAD"]);
    if (!reset.ok) {
      warnings.push(`git reset --hard failed: ${reset.stderr.trim()}`);
    }
  }
  for (const relPath of snapshot.untrackedFiles) {
    const srcFull = isSafeRelativePath(sourcePath, relPath);
    if (!srcFull) continue;
    try {
      if (existsSync(srcFull)) rmSync(srcFull, { force: true });
    } catch (err) {
      warnings.push(`failed to remove moved file ${relPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return {
    cleaned: warnings.length === 0,
    warning: warnings.length > 0 ? warnings.join("; ") : null,
  };
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const HEURISTIC_ENV_FILES = [".env", ".env.local", ".env.development.local", ".env.test.local"];

/** Three-tier discovery of Worktree bootstrap config (Workspace/Project settings > .ramulus/worktree.json > heuristics). */
export function discoverWorktreeBootstrap(
  sourcePath: string,
  workspace: Pick<Workspace, "worktreeBootstrap"> | null | undefined,
  project: Pick<Project, "worktreeBootstrap"> | null | undefined,
): WorktreeBootstrapDiscovery {
  const wsCfg = workspace?.worktreeBootstrap ?? null;
  const projCfg = project?.worktreeBootstrap ?? null;

  let source: WorktreeBootstrapDiscovery["source"] = "none";
  let copyIgnoredFiles: string[] = [];
  let symlinkPaths: string[] = [];
  let setupCommand: string | null = null;
  let autoRun = false;

  const hasWsRules =
    wsCfg !== null &&
    (wsCfg.copyIgnoredFiles.length > 0 || wsCfg.symlinkPaths.length > 0 || Boolean(wsCfg.setupCommand));
  const hasProjRules =
    projCfg !== null &&
    (projCfg.copyIgnoredFiles.length > 0 || projCfg.symlinkPaths.length > 0 || Boolean(projCfg.setupCommand));

  if (hasWsRules && wsCfg) {
    source = "workspace_setting";
    copyIgnoredFiles = [...wsCfg.copyIgnoredFiles];
    symlinkPaths = [...wsCfg.symlinkPaths];
    setupCommand = wsCfg.setupCommand ?? null;
    autoRun = wsCfg.autoRun;
  } else if (hasProjRules && projCfg) {
    source = "project_setting";
    copyIgnoredFiles = [...projCfg.copyIgnoredFiles];
    symlinkPaths = [...projCfg.symlinkPaths];
    setupCommand = projCfg.setupCommand ?? null;
    autoRun = projCfg.autoRun;
  } else {
    const repoCfgPath = join(sourcePath, ".ramulus", "worktree.json");
    if (existsSync(repoCfgPath)) {
      try {
        const raw = JSON.parse(readFileSync(repoCfgPath, "utf8")) as {
          copyFiles?: unknown;
          copyIgnoredFiles?: unknown;
          symlinkPaths?: unknown;
          setup?: unknown;
          setupCommand?: unknown;
        };
        const files = Array.isArray(raw.copyFiles)
          ? raw.copyFiles
          : Array.isArray(raw.copyIgnoredFiles)
            ? raw.copyIgnoredFiles
            : [];
        copyIgnoredFiles = files.filter((f): f is string => typeof f === "string" && f.trim().length > 0);
        symlinkPaths = Array.isArray(raw.symlinkPaths)
          ? raw.symlinkPaths.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
          : [];
        const rawSetup =
          typeof raw.setup === "string" ? raw.setup : typeof raw.setupCommand === "string" ? raw.setupCommand : null;
        setupCommand = rawSetup?.trim() || null;
        source = "repo_config";
      } catch {
        // Ignore malformed repo config and fall through to heuristics.
      }
    }

    if (source === "none") {
      for (const candidate of HEURISTIC_ENV_FILES) {
        const full = isSafeRelativePath(sourcePath, candidate);
        if (!full || !existsSync(full)) continue;
        try {
          if (statSync(full).isFile()) copyIgnoredFiles.push(candidate);
        } catch {
          // ignore
        }
      }
      if (existsSync(join(sourcePath, "pnpm-lock.yaml")))
        setupCommand = "pnpm install --frozen-lockfile --prefer-offline --optimistic-repeat-install";
      else if (existsSync(join(sourcePath, "bun.lock")) || existsSync(join(sourcePath, "bun.lockb")))
        setupCommand = "bun install";
      else if (existsSync(join(sourcePath, "uv.lock"))) setupCommand = "uv sync";
      else if (existsSync(join(sourcePath, "package-lock.json"))) setupCommand = "npm ci";
      if (copyIgnoredFiles.length > 0 || setupCommand) source = "heuristic";
    }
  }

  const setupChecksum = setupCommand ? sha256Hex(setupCommand) : null;
  const trusted = Boolean(
    setupChecksum &&
      ((wsCfg?.trustedChecksum && wsCfg.trustedChecksum === setupChecksum) ||
        (projCfg?.trustedChecksum && projCfg.trustedChecksum === setupChecksum)),
  );
  if (trusted && (wsCfg?.autoRun || projCfg?.autoRun)) autoRun = true;

  return {
    source,
    copyIgnoredFiles,
    symlinkPaths,
    setupCommand,
    setupChecksum,
    trusted,
    autoRun,
  };
}

/** Copies safe ignored bootstrap files and optional symlinks from source workspace to new worktree (path-traversal guarded). */
export function copyBootstrapFiles(
  sourcePath: string,
  targetPath: string,
  copyIgnoredFiles: readonly string[],
  symlinkPaths: readonly string[],
): string[] {
  const copied: string[] = [];
  for (const relPath of copyIgnoredFiles) {
    const srcFull = isSafeRelativePath(sourcePath, relPath);
    const dstFull = isSafeRelativePath(targetPath, relPath);
    if (!srcFull || !dstFull || !existsSync(srcFull) || existsSync(dstFull)) continue;
    try {
      const st = lstatSync(srcFull);
      if (st.isSymbolicLink()) continue;
      mkdirSync(dirname(dstFull), { recursive: true });
      if (st.isDirectory()) cpSync(srcFull, dstFull, { recursive: true });
      else copyFileSync(srcFull, dstFull);
      copied.push(relPath);
    } catch {
      // Non-fatal: continue copying other bootstrap files.
    }
  }
  for (const relPath of symlinkPaths) {
    const srcFull = isSafeRelativePath(sourcePath, relPath);
    const dstFull = isSafeRelativePath(targetPath, relPath);
    if (!srcFull || !dstFull || !existsSync(srcFull) || existsSync(dstFull)) continue;
    try {
      mkdirSync(dirname(dstFull), { recursive: true });
      symlinkSync(srcFull, dstFull);
      copied.push(relPath);
    } catch {
      // Non-fatal
    }
  }
  return copied;
}

const SCAN_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  ".turbo",
  ".cache",
  ".nuxt",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
  "coverage",
]);

function classifyDetailsKind(details: ReturnType<typeof readWorkspaceDetails>): HostFsEntryKind {
  if (details.primary) return "git-primary";
  if (details.worktree) return "git-worktree";
  return "folder";
}

/** Bounded root-folder scanner (maxDepth 1|2, 300 entries, 3s deadline) classifying Git repos, worktrees & folders. */
export function scanRootDirectory(
  inputRoot: string,
  options: {
    maxDepth?: 1 | 2;
    includeHidden?: boolean;
    registeredWorkspaces?: readonly Workspace[];
  } = {},
): HostFsScanResult {
  const maxDepth = options.maxDepth === 2 ? 2 : 1;
  const includeHidden = options.includeHidden ?? false;
  const maxEntries = 300;
  const deadline = Date.now() + 3_000;

  let rootPath: string;
  try {
    rootPath = realpathSync(resolve(inputRoot));
    if (!statSync(rootPath).isDirectory()) {
      throw new GitWorktreeError("invalid_path", "Root path is not a directory");
    }
  } catch (err) {
    if (err instanceof GitWorktreeError) throw err;
    throw new GitWorktreeError("invalid_path", "Root path does not exist or is inaccessible");
  }

  const regByPath = new Map<string, Workspace>();
  for (const ws of options.registeredWorkspaces ?? []) {
    if (ws.archived) continue;
    try {
      regByPath.set(realpathSync(ws.path), ws);
    } catch {
      regByPath.set(resolve(ws.path), ws);
    }
  }

  const rootDetails = readWorkspaceDetails(rootPath);
  const rootKind = classifyDetailsKind(rootDetails);
  const entries: HostFsScanEntry[] = [];
  let truncated = false;

  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootPath, depth: 0 }];
  while (queue.length > 0) {
    if (Date.now() > deadline || entries.length >= maxEntries) {
      truncated = true;
      break;
    }
    const current = queue.shift();
    if (!current) break;
    if (current.depth >= maxDepth) continue;
    let dirents: Array<{ name: string | Buffer; isDirectory(): boolean }>;
    try {
      dirents = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      if (Date.now() > deadline || entries.length >= maxEntries) {
        truncated = true;
        break;
      }
      const name = String(d.name);
      if (!d.isDirectory()) continue;
      if (SCAN_SKIP_DIRS.has(name)) continue;
      if (!includeHidden && name.startsWith(".")) continue;
      const fullPath = join(current.dir, name);
      let realChild: string;
      try {
        realChild = realpathSync(fullPath);
      } catch {
        continue;
      }
      const details = readWorkspaceDetails(realChild);
      const kind = classifyDetailsKind(details);
      const reg = regByPath.get(realChild) ?? null;
      entries.push({
        path: realChild,
        relativePath: relative(rootPath, realChild).replaceAll("\\", "/") || basename(realChild),
        name,
        kind,
        branch: details.branch,
        github: details.git?.github ?? null,
        repoKey: details.git?.repoKey ?? null,
        alreadyRegistered: reg !== null,
        registeredWorkspaceId: reg?.id ?? null,
        registeredProjectId: reg?.projectId ?? null,
      });
      // Only descend into plain non-Git folders when maxDepth === 2 (don't recurse inside Git repo trees).
      if (kind === "folder" && current.depth + 1 < maxDepth) {
        queue.push({ dir: realChild, depth: current.depth + 1 });
      }
    }
  }

  const kindRank: Record<HostFsEntryKind, number> = { "git-primary": 0, "git-worktree": 1, folder: 2 };
  entries.sort((a, b) => kindRank[a.kind] - kindRank[b.kind] || a.relativePath.localeCompare(b.relativePath));

  return {
    rootPath,
    rootKind,
    rootBranch: rootDetails.branch,
    rootGithub: rootDetails.git?.github ?? null,
    rootAlreadyRegistered: regByPath.has(rootPath),
    entries,
    truncated,
    scannedAt: Date.now(),
  };
}

let cachedGhRepos: { repos: GitHubRepoItem[]; expiresAt: number } | null = null;
const GH_REPOS_CACHE_TTL_MS = 30_000;

/** Lists accessible GitHub repositories via authenticated `gh` CLI (gracefully reporting unavailability). */
export async function listGitHubReposViaGh(
  cwd: string,
  options: { query?: string; limit?: number } = {},
): Promise<GitHubRepoListResult> {
  const probe = await probeGhCli(cwd);
  if (probe.status !== "ready") {
    cachedGhRepos = null;
    return {
      available: false,
      reason: probe.message ?? probe.status,
      repos: [],
    };
  }
  const limit = Math.max(1, Math.min(options.limit ?? 30, 100));
  const now = Date.now();
  let allRepos: GitHubRepoItem[];
  if (cachedGhRepos && cachedGhRepos.expiresAt > now) {
    allRepos = cachedGhRepos.repos;
  } else {
    const fetchLimit = Math.max(limit, 100);
    const res = await runGh(
      cwd,
      [
        "repo",
        "list",
        "--limit",
        String(fetchLimit),
        "--json",
        "nameWithOwner,name,description,url,sshUrl,defaultBranchRef,isPrivate,updatedAt",
      ],
      15_000,
    );
    if (!res.ok) {
      return {
        available: false,
        reason: res.stderr.trim() || "Failed to list repositories via gh CLI",
        repos: [],
      };
    }
    try {
      const parsed = JSON.parse(res.stdout) as Array<{
        nameWithOwner?: string;
        name?: string;
        description?: string | null;
        url?: string;
        sshUrl?: string | null;
        defaultBranchRef?: { name?: string } | null;
        isPrivate?: boolean;
        updatedAt?: string | null;
      }>;
      allRepos = [];
      for (const r of parsed) {
        if (!r.nameWithOwner || !r.url) continue;
        allRepos.push({
          nameWithOwner: r.nameWithOwner,
          name: r.name ?? r.nameWithOwner.split("/").pop() ?? r.nameWithOwner,
          description: r.description ?? null,
          url: r.url,
          sshUrl: r.sshUrl ?? null,
          defaultBranch: r.defaultBranchRef?.name ?? null,
          isPrivate: Boolean(r.isPrivate),
          updatedAt: r.updatedAt ?? null,
        });
      }
      cachedGhRepos = { repos: allRepos, expiresAt: now + GH_REPOS_CACHE_TTL_MS };
    } catch {
      return { available: false, reason: "Failed to parse gh repo list output", repos: [] };
    }
  }
  const needle = (options.query ?? "").trim().toLowerCase();
  const filtered = needle
    ? allRepos.filter(
        (r) => r.nameWithOwner.toLowerCase().includes(needle) || (r.description ?? "").toLowerCase().includes(needle),
      )
    : allRepos;
  return { available: true, reason: null, repos: filtered.slice(0, limit) };
}
