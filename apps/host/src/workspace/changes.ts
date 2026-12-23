import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { lstat, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  type ChangeArea,
  ChangedFile,
  type ChangesCommitResult,
  normalizeRelativePath,
  type WorkspaceChanges,
  type WorkspaceCommit,
  type WorkspaceCommitDetail,
  WorkspaceCommitFile,
  type WorkspaceCommits,
  type WorkspaceDiff,
} from "@ramulus/core";
import { changesCache, filterConfigCache, invalidateChangesCache } from "./changes-cache.ts";
import { readWorkspaceDetails } from "./directory.ts";
import { FileAccessError, readText } from "./files.ts";
import { hostGitLimiter } from "./git-limiter.ts";

const exec = promisify(execFile);
const diffOptions = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--no-color",
  "--ignore-submodules=dirty",
  "--submodule=short",
];

export { invalidateChangesCache };

function statSig(path: string): string {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch {
    return "0";
  }
}

function resolveGitDir(root: string): string | null {
  const dotGit = join(root, ".git");
  try {
    const st = statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (m?.[1]) return resolve(root, m[1].trim());
    }
  } catch {
    return null;
  }
  return null;
}

function resolveHeadRefPath(gitDir: string, gitCommonDir: string): string | null {
  try {
    const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
    const match = /^ref:\s*(.+)$/.exec(head);
    if (!match?.[1]) return null;
    const refRel = match[1].trim();
    if (!refRel || refRel.includes("..") || isAbsolute(refRel)) return null;
    return join(gitCommonDir, refRel);
  } catch {
    return null;
  }
}

function changesFingerprint(root: string, gitCommonDir: string | null): string {
  const rootSig = statSig(root);
  if (!gitCommonDir) return `${rootSig}|nogit`;
  const gitDir = resolveGitDir(root) ?? gitCommonDir;
  const dotGitSig = statSig(join(root, ".git"));
  const headSig = statSig(join(gitDir, "HEAD"));
  const headRefPath = resolveHeadRefPath(gitDir, gitCommonDir);
  const headRefSig = headRefPath ? statSig(headRefPath) : "0";
  const packedRefsSig = statSig(join(gitCommonDir, "packed-refs"));
  const indexSig = statSig(join(gitDir, "index"));
  const mergeSig = `${statSig(join(gitDir, "MERGE_HEAD"))}:${statSig(join(gitDir, "REBASE_HEAD"))}:${statSig(join(gitDir, "CHERRY_PICK_HEAD"))}:${statSig(join(gitDir, "REVERT_HEAD"))}`;
  return `${rootSig}|${dotGitSig}|${headSig}|${headRefSig}|${packedRefsSig}|${indexSig}|${mergeSig}`;
}

export class GitReadError extends Error {
  constructor() {
    super("Unable to read Git changes for this workspace; check Git and the workspace directory and retry.");
  }
}

export class GitActionError extends Error {
  readonly status: 400 | 404 | 409;
  readonly code: string;
  constructor(status: 400 | 404 | 409, code: string, message: string) {
    super(message);
    this.name = "GitActionError";
    this.status = status;
    this.code = code;
  }
}

const repoWriteChains = new Map<string, Promise<unknown>>();

function withRepoWriteLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
  const prev = repoWriteChains.get(lockKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  repoWriteChains.set(lockKey, tail);
  void tail.finally(() => {
    if (repoWriteChains.get(lockKey) === tail) repoWriteChains.delete(lockKey);
  });
  return next;
}

function cleanGitWriteEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || key.startsWith("GIT_")) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function validateChangePaths(paths: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of paths) {
    if (!raw || raw.includes("\0")) {
      throw new FileAccessError(400, "Invalid change file path");
    }
    const norm = normalizeRelativePath(raw);
    if (!norm) {
      throw new FileAccessError(400, "Invalid change file path");
    }
    if (norm === ".git" || norm.startsWith(".git/")) {
      throw new FileAccessError(403, "Cannot directly operate on files inside .git");
    }
    unique.add(norm);
  }
  return [...unique];
}

function chunkPaths(paths: readonly string[]): string[][] {
  // CreateProcess counts UTF-16 code units, including quotes and separators.
  // Leave room for the executable, fixed Git arguments and terminating NUL.
  const out: string[][] = [];
  let chunk: string[] = [];
  let length = 0;
  for (const path of paths) {
    const cost = path.length + 3;
    if (chunk.length && (chunk.length >= 200 || length + cost > 28_000)) {
      out.push(chunk);
      chunk = [];
      length = 0;
    }
    chunk.push(path);
    length += cost;
  }
  if (chunk.length) out.push(chunk);
  return out;
}

function isInsideRoot(realRoot: string, target: string): boolean {
  const rel = relative(realRoot, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function removeUntrackedPathSafely(root: string, relPath: string): Promise<void> {
  const norm = normalizeRelativePath(relPath);
  if (!norm || norm === ".git" || norm.startsWith(".git/")) {
    throw new FileAccessError(403, "Cannot directly delete protected paths");
  }
  const realRoot = await realpath(root).catch(() => {
    throw new FileAccessError(404, "Workspace not found");
  });
  const segments = norm.split("/");
  let cur = realRoot;
  for (const segment of segments.slice(0, -1)) {
    cur = join(cur, segment);
    const st = await lstat(cur).catch(() => null);
    if (!st) return;
    if (st.isSymbolicLink()) {
      const target = await realpath(cur).catch(() => null);
      if (!target || !isInsideRoot(realRoot, target)) {
        throw new FileAccessError(403, "Path cannot escape the workspace");
      }
    }
  }
  const abs = join(realRoot, ...segments);
  if (!isInsideRoot(realRoot, abs)) {
    throw new FileAccessError(403, "Path cannot escape the workspace");
  }
  const targetStat = await lstat(abs).catch(() => null);
  if (!targetStat) return;
  await rm(abs, { recursive: targetStat.isDirectory(), force: true });
}

async function runGitWrite(
  root: string,
  args: readonly string[],
  signal: AbortSignal,
  timeoutMs = 15_000,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await hostGitLimiter.run(
      () =>
        exec("git", ["--literal-pathspecs", ...args], {
          cwd: root,
          env: cleanGitWriteEnv(baseEnv),
          windowsHide: true,
          signal,
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
        }),
      signal,
    );
    return { ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (error) {
    if (signal.aborted) throw error;
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? err.message ?? "").trim(),
    };
  }
}

function summarizeGitStderr(stderr: string, fallback: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return fallback;
  const joined = lines.slice(0, 3).join(" ");
  return joined.length > 260 ? `${joined.slice(0, 258)}…` : joined;
}

function requireGitRepo(root: string): { lockKey: string; branch: string } {
  const details = readWorkspaceDetails(root);
  if (details.unavailable) throw new FileAccessError(404, details.unavailable);
  if (!details.branch) {
    throw new GitActionError(400, "not_git_repo", "Workspace is not a Git repository");
  }
  return { lockKey: details.git?.gitCommonDir ?? resolve(root), branch: details.branch };
}

async function checkout(
  root: string,
  signal: AbortSignal,
  baseEnv: NodeJS.ProcessEnv = process.env,
  preloadedDetails?: ReturnType<typeof readWorkspaceDetails>,
) {
  const { branch, primary, worktree, git, unavailable } = preloadedDetails ?? readWorkspaceDetails(root);
  if (unavailable) throw new FileAccessError(404, unavailable);
  if (!branch) return null;

  // Fix repository discovery to the Workspace. Read operations must not invoke configured helpers.
  const env = Object.fromEntries(Object.entries(baseEnv).filter(([key]) => !key.startsWith("GIT_")));
  const baseFlags = [
    "--no-optional-locks",
    "--literal-pathspecs",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.quotePath=false",
  ];
  const flags = [...baseFlags];
  const run = async (args: string[], ignoreExitOne = false, activeSignal: AbortSignal = signal) => {
    try {
      const { stdout } = await hostGitLimiter.run(
        () =>
          exec("git", [...flags, ...args], {
            cwd: root,
            env: { ...env, GIT_NO_LAZY_FETCH: "1" },
            windowsHide: true,
            signal: activeSignal,
            timeout: 5000,
            maxBuffer: 1024 * 1024,
          }),
        activeSignal,
      );
      return stdout;
    } catch (error) {
      if (activeSignal.aborted) throw error;
      if (ignoreExitOne && (error as NodeJS.ErrnoException).code?.toString() === "1") return "";
      throw new GitReadError();
    }
  };
  // `readWorkspaceDetails` already verified `.git` directly at `root` when `primary || worktree`,
  // which guarantees `--show-prefix` is empty; only spawn `rev-parse --show-prefix` when root wasn't verified as top-level.
  if (!primary && !worktree) {
    if ((await run(["rev-parse", "--show-prefix"])).trim()) throw new GitReadError();
  }

  // --no-textconv covers diff drivers. Working-tree reads also need to suppress clean/process filters.
  const commonDir = git?.gitCommonDir ?? root;
  const configSig = statSig(join(commonDir, "config"));
  const filterKeyList = await filterConfigCache.get(
    `${commonDir}\0${configSig}`,
    async (fetchSignal) => {
      try {
        const { stdout } = await hostGitLimiter.run(
          () =>
            exec(
              "git",
              [...baseFlags, "config", "-z", "--name-only", "--get-regexp", "^filter[.].*[.](clean|process|required)$"],
              {
                cwd: root,
                env: { ...env, GIT_NO_LAZY_FETCH: "1" },
                windowsHide: true,
                signal: fetchSignal,
                timeout: 5000,
                maxBuffer: 1024 * 1024,
              },
            ),
          fetchSignal,
        );
        return [...new Set(stdout.split("\0").filter(Boolean))];
      } catch (error) {
        if (fetchSignal.aborted) throw error;
        if ((error as NodeJS.ErrnoException).code?.toString() === "1") return [];
        throw new GitReadError();
      }
    },
    signal,
  );
  for (const key of filterKeyList) {
    flags.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
  }
  return { branch, run };
}

function parseChanges(output: string, area: ChangeArea): ChangedFile[] {
  const parts = output.split("\0");
  const files = new Map<string, ChangedFile>();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (part.startsWith(":")) {
      const path = parts[++i];
      const row = ChangedFile.safeParse({
        path,
        area,
        status: part.split(" ").at(-1),
        additions: null,
        deletions: null,
      });
      if (row.success && files.get(row.data.path)?.status !== "U") files.set(row.data.path, row.data);
      continue;
    }
    const match = /^(\d+)\t(\d+)\t([\s\S]*)$/.exec(part);
    if (!match) continue;
    const file = files.get(match[3] ?? "");
    if (file) {
      file.additions = Number(match[1]);
      file.deletions = Number(match[2]);
    }
  }
  return [...files.values()];
}

async function computeChanges(
  root: string,
  signal: AbortSignal,
  baseEnv?: NodeJS.ProcessEnv,
  preloadedDetails?: ReturnType<typeof readWorkspaceDetails>,
): Promise<WorkspaceChanges> {
  const git = await checkout(root, signal, baseEnv, preloadedDetails);
  if (!git) return { branch: null, files: [] };
  const args = ["diff", ...diffOptions, "--raw", "--numstat", "-z"];
  const [staged, unstaged, untracked] = await Promise.all([
    git.run([...args, "--cached", "--"]),
    git.run([...args, "--"]),
    git.run(["ls-files", "--others", "--exclude-standard", "-z", "--"]),
  ]);
  return {
    branch: git.branch,
    files: [
      ...parseChanges(staged, "staged"),
      ...parseChanges(unstaged, "unstaged"),
      ...untracked
        .split("\0")
        .filter(Boolean)
        .map(
          (path): ChangedFile => ({
            path,
            area: "unstaged",
            status: "A",
            additions: null,
            deletions: null,
            untracked: true,
          }),
        ),
    ],
  };
}

export async function readChanges(
  root: string,
  signal: AbortSignal,
  cacheEpoch = 0,
  options?: { fresh?: boolean; env?: NodeJS.ProcessEnv },
): Promise<WorkspaceChanges> {
  const details = readWorkspaceDetails(root);
  if (details.unavailable) throw new FileAccessError(404, details.unavailable);
  const normalizedRoot = resolve(root);
  if (options?.fresh) invalidateChangesCache(normalizedRoot);
  const fp = changesFingerprint(normalizedRoot, details.git?.gitCommonDir ?? null);
  const key = `${normalizedRoot}\0${cacheEpoch}\0${fp}`;
  return changesCache.get(key, (fetchSignal) => computeChanges(root, fetchSignal, options?.env, details), signal);
}

export async function stageChanges(
  root: string,
  paths: readonly string[] | undefined,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<WorkspaceChanges> {
  const { lockKey } = requireGitRepo(root);
  const validated = paths && paths.length > 0 ? validateChangePaths(paths) : null;
  return withRepoWriteLock(lockKey, async () => {
    if (validated) {
      for (const chunk of chunkPaths(validated)) {
        const res = await runGitWrite(root, ["add", "-A", "--", ...chunk], signal, 15_000, env);
        if (!res.ok) {
          throw new GitActionError(409, "git_stage_failed", summarizeGitStderr(res.stderr, "Failed to stage changes"));
        }
      }
    } else {
      const res = await runGitWrite(root, ["add", "-A"], signal, 15_000, env);
      if (!res.ok) {
        throw new GitActionError(
          409,
          "git_stage_failed",
          summarizeGitStderr(res.stderr, "Failed to stage all changes"),
        );
      }
    }
    invalidateChangesCache(root);
    return computeChanges(root, signal, env);
  });
}

export async function unstageChanges(
  root: string,
  paths: readonly string[] | undefined,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<WorkspaceChanges> {
  const { lockKey } = requireGitRepo(root);
  const validated = paths && paths.length > 0 ? validateChangePaths(paths) : null;
  return withRepoWriteLock(lockKey, async () => {
    const hasHead = (await runGitWrite(root, ["rev-parse", "--verify", "-q", "HEAD"], signal, 15_000, env)).ok;
    if (hasHead) {
      if (validated) {
        for (const chunk of chunkPaths(validated)) {
          const res = await runGitWrite(root, ["reset", "-q", "HEAD", "--", ...chunk], signal, 15_000, env);
          if (!res.ok) {
            throw new GitActionError(
              409,
              "git_unstage_failed",
              summarizeGitStderr(res.stderr, "Failed to unstage changes"),
            );
          }
        }
      } else {
        const res = await runGitWrite(root, ["reset", "-q", "HEAD"], signal, 15_000, env);
        if (!res.ok) {
          throw new GitActionError(
            409,
            "git_unstage_failed",
            summarizeGitStderr(res.stderr, "Failed to unstage all changes"),
          );
        }
      }
    } else if (validated) {
      for (const chunk of chunkPaths(validated)) {
        const res = await runGitWrite(
          root,
          ["rm", "--cached", "-r", "-f", "-q", "--ignore-unmatch", "--", ...chunk],
          signal,
          15_000,
          env,
        );
        if (!res.ok) {
          throw new GitActionError(
            409,
            "git_unstage_failed",
            summarizeGitStderr(res.stderr, "Failed to unstage changes"),
          );
        }
      }
    } else {
      const res = await runGitWrite(
        root,
        ["rm", "--cached", "-r", "-f", "-q", "--ignore-unmatch", "--", "."],
        signal,
        15_000,
        env,
      );
      if (!res.ok) {
        throw new GitActionError(
          409,
          "git_unstage_failed",
          summarizeGitStderr(res.stderr, "Failed to unstage all changes"),
        );
      }
    }
    invalidateChangesCache(root);
    return computeChanges(root, signal, env);
  });
}

export async function discardChanges(
  root: string,
  input: { paths?: readonly string[] | undefined; all?: boolean | undefined },
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<WorkspaceChanges> {
  const { lockKey } = requireGitRepo(root);
  const discardAll = input.all === true;
  const validated = !discardAll && input.paths && input.paths.length > 0 ? validateChangePaths(input.paths) : null;
  if (!discardAll && !validated) {
    throw new GitActionError(400, "bad_request", "Specify changed files to discard");
  }
  return withRepoWriteLock(lockKey, async () => {
    const untrackedRes = await runGitWrite(
      root,
      ["ls-files", "--others", "--exclude-standard", "-z", "--"],
      signal,
      15_000,
      env,
    );
    const untrackedSet = new Set(untrackedRes.ok ? untrackedRes.stdout.split("\0").filter(Boolean) : []);
    if (discardAll) {
      const trackedDiff = await runGitWrite(root, ["diff", "--name-only", "-z", "--"], signal, 15_000, env);
      const trackedPaths = trackedDiff.ok ? trackedDiff.stdout.split("\0").filter(Boolean) : [];
      if (trackedPaths.length > 0) {
        for (const chunk of chunkPaths(trackedPaths)) {
          const res = await runGitWrite(root, ["checkout", "--", ...chunk], signal, 15_000, env);
          if (!res.ok) {
            throw new GitActionError(
              409,
              "git_discard_failed",
              summarizeGitStderr(res.stderr, "Failed to discard changes"),
            );
          }
        }
      }
      for (const path of untrackedSet) {
        await removeUntrackedPathSafely(root, path);
      }
    } else if (validated) {
      const toRemoveUntracked: string[] = [];
      const toRestoreTracked: string[] = [];
      for (const path of validated) {
        if (untrackedSet.has(path)) toRemoveUntracked.push(path);
        else toRestoreTracked.push(path);
      }
      if (toRestoreTracked.length > 0) {
        for (const chunk of chunkPaths(toRestoreTracked)) {
          const res = await runGitWrite(root, ["checkout", "--", ...chunk], signal, 15_000, env);
          if (!res.ok) {
            throw new GitActionError(
              409,
              "git_discard_failed",
              summarizeGitStderr(res.stderr, "Failed to discard changes"),
            );
          }
        }
      }
      for (const path of toRemoveUntracked) {
        await removeUntrackedPathSafely(root, path);
      }
    }
    invalidateChangesCache(root);
    return computeChanges(root, signal, env);
  });
}

export async function commitChanges(
  root: string,
  rawMessage: string,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
  options?: { stageAll?: boolean | undefined },
): Promise<ChangesCommitResult> {
  const { lockKey } = requireGitRepo(root);
  const message = rawMessage.trim();
  if (!message) {
    throw new GitActionError(400, "empty_commit_message", "Commit message is required");
  }
  return withRepoWriteLock(lockKey, async () => {
    const before = await computeChanges(root, signal, env);
    const hasStaged = before.files.some((file) => file.area === "staged");
    if (!hasStaged) {
      if (options?.stageAll && before.files.length > 0) {
        const addRes = await runGitWrite(root, ["add", "-A"], signal, 15_000, env);
        if (!addRes.ok) {
          throw new GitActionError(
            409,
            "git_stage_failed",
            summarizeGitStderr(addRes.stderr, "Failed to stage all changes"),
          );
        }
      } else {
        throw new GitActionError(409, "nothing_staged", "No staged changes to commit");
      }
    }
    const res = await runGitWrite(root, ["commit", "-m", message], signal, 30_000, env);
    if (!res.ok) {
      const combined = `${res.stderr}\n${res.stdout}`.trim();
      if (/Author identity unknown|Please tell me who you are/i.test(combined)) {
        throw new GitActionError(
          409,
          "git_identity_missing",
          "Git author identity (user.name / user.email) is not configured; configure it in a terminal and retry.",
        );
      }
      throw new GitActionError(409, "git_commit_failed", summarizeGitStderr(combined, "Git commit failed"));
    }
    const hashRes = await runGitWrite(root, ["rev-parse", "--short", "HEAD"], signal, 15_000, env);
    const subjectRes = await runGitWrite(root, ["log", "-1", "--format=%s"], signal, 15_000, env);
    invalidateChangesCache(root);
    const changes = await computeChanges(root, signal, env);
    return {
      commit: hashRes.ok ? hashRes.stdout.trim() : "",
      summary: subjectRes.ok ? subjectRes.stdout.trim() : (message.split(/\r?\n/, 1)[0] ?? message),
      changes,
    };
  });
}

const COMMIT_HASH_RE = /^[0-9a-f]{4,64}$/i;

function validateCommitHash(raw: string): string {
  const hash = raw.trim();
  if (!COMMIT_HASH_RE.test(hash)) {
    throw new FileAccessError(400, "Invalid commit hash");
  }
  return hash;
}

function parseCommitFiles(output: string): WorkspaceCommitFile[] {
  const parts = output.split("\0");
  const files = new Map<string, WorkspaceCommitFile>();
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (part.startsWith(":")) {
      const path = parts[++i];
      const rawStatus = part.split(" ").at(-1) ?? "";
      const row = WorkspaceCommitFile.safeParse({
        path,
        status: rawStatus.slice(0, 1),
        additions: null,
        deletions: null,
      });
      if (row.success && files.get(row.data.path)?.status !== "U") files.set(row.data.path, row.data);
      continue;
    }
    const match = /^(\d+)\t(\d+)\t([\s\S]*)$/.exec(part);
    if (!match) continue;
    const file = files.get(match[3] ?? "");
    if (file) {
      file.additions = Number(match[1]);
      file.deletions = Number(match[2]);
    }
  }
  return [...files.values()];
}

export async function readCommits(
  root: string,
  options: { limit?: number | undefined; skip?: number | undefined },
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<WorkspaceCommits> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 30), 1), 100);
  const skip = Math.max(Math.trunc(options.skip ?? 0), 0);
  const git = await checkout(root, signal, env);
  if (!git) return { branch: null, commits: [], hasMore: false };
  const head = (await git.run(["rev-parse", "--verify", "-q", "HEAD"], true)).trim();
  if (!head) return { branch: git.branch, commits: [], hasMore: false };
  const output = await git.run([
    "log",
    `--max-count=${limit + 1}`,
    `--skip=${skip}`,
    "--format=%H%x1f%h%x1f%s%x1f%an%x1f%at%x1e",
    "HEAD",
  ]);
  const commits: WorkspaceCommit[] = [];
  for (const record of output.split("\x1e")) {
    const trimmed = record.replace(/^\r?\n/, "");
    if (!trimmed) continue;
    const [hash = "", shortHash = "", subject = "", authorName = "", authoredAtSec = "0"] = trimmed.split("\x1f");
    if (!hash) continue;
    const sec = Number(authoredAtSec);
    commits.push({
      hash,
      shortHash: shortHash || hash.slice(0, 7),
      subject,
      authorName,
      authoredAt: Number.isFinite(sec) ? Math.trunc(sec * 1000) : 0,
    });
  }
  const hasMore = commits.length > limit;
  return {
    branch: git.branch,
    commits: hasMore ? commits.slice(0, limit) : commits,
    hasMore,
  };
}

export async function readCommitDetail(
  root: string,
  rawHash: string,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<WorkspaceCommitDetail> {
  const hash = validateCommitHash(rawHash);
  const git = await checkout(root, signal, env);
  if (!git) throw new FileAccessError(404, "Workspace is not a Git repository");
  const resolved = (await git.run(["rev-parse", "--verify", "-q", `${hash}^{commit}`], true)).trim();
  if (!resolved) throw new FileAccessError(404, "Commit not found");
  const [metaRaw, filesRaw] = await Promise.all([
    git.run(["show", "-s", "--format=%H%x1f%h%x1f%s%x1f%an%x1f%at%x1f%b", resolved]),
    git.run([
      "diff-tree",
      "--root",
      "--no-commit-id",
      "-r",
      "-m",
      "--first-parent",
      ...diffOptions,
      "--raw",
      "--numstat",
      "-z",
      resolved,
    ]),
  ]);
  const [
    fullHash = resolved,
    shortHash = resolved.slice(0, 7),
    subject = "",
    authorName = "",
    authoredAtSec = "0",
    ...bodyParts
  ] = metaRaw.split("\x1f");
  const sec = Number(authoredAtSec);
  return {
    hash: fullHash,
    shortHash: shortHash || fullHash.slice(0, 7),
    subject,
    authorName,
    authoredAt: Number.isFinite(sec) ? Math.trunc(sec * 1000) : 0,
    body: bodyParts.join("\x1f").trim(),
    files: parseCommitFiles(filesRaw),
  };
}

function diffPath(raw: string): string {
  const path = raw.replaceAll("\\", "/");
  if (!path || normalizeRelativePath(path) !== path || /^[a-z]:\//i.test(path) || path.includes("\0")) {
    throw new FileAccessError(400, "Invalid change file path");
  }
  return path;
}

export async function readCommitDiff(
  root: string,
  rawHash: string,
  rawPath: string,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<WorkspaceDiff> {
  const hash = validateCommitHash(rawHash);
  const path = diffPath(rawPath);
  const git = await checkout(root, signal, env);
  if (!git) return { patch: "" };
  const resolved = (await git.run(["rev-parse", "--verify", "-q", `${hash}^{commit}`], true)).trim();
  if (!resolved) throw new FileAccessError(404, "Commit not found");
  const patch = await git.run([
    "diff-tree",
    "--root",
    "--no-commit-id",
    "-r",
    "-m",
    "--first-parent",
    ...diffOptions,
    "--patch",
    "--no-relative",
    "--diff-algorithm=myers",
    resolved,
    "--",
    path,
  ]);
  return { patch };
}

export async function readDiff(
  root: string,
  rawPath: string,
  area: ChangeArea,
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<WorkspaceDiff> {
  const path = diffPath(rawPath);
  const git = await checkout(root, signal, env);
  if (!git) return { patch: "" };
  const args = ["diff", ...diffOptions, "--patch", "--no-relative", "--diff-algorithm=myers"];
  if (area === "staged") args.push("--cached");
  const patch = await git.run([...args, "--", path]);
  if (patch || area === "staged") return { patch };

  const untracked = await git.run(["ls-files", "--others", "--exclude-standard", "-z", "--", path]);
  if (!untracked.split("\0").includes(path)) return { patch: "" };
  if (!(await lstat(join(root, path)).catch(() => null))?.isFile()) return { patch: null };
  const file = await readText(root, path);
  if (file.text === null || file.truncated) return { patch: null };
  const endsInNewline = file.text.endsWith("\n");
  const lines = file.text ? (endsInNewline ? file.text.slice(0, -1) : file.text).split("\n") : [];
  const hunk = lines.length
    ? [
        `@@ -0,0 +1,${lines.length} @@`,
        ...lines.map((line) => `+${line}`),
        ...(endsInNewline ? [] : ["\\ No newline at end of file"]),
      ]
    : [];
  return { patch: ["new file", ...hunk].join("\n") };
}
