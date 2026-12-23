// Git repository topology, workspace location, two-phase worktree operations,
// destination fence recovery, cross-worktree diffs, and zero-side-effect conflict checks.
import { z } from "zod";
import { GitHubRepoRef } from "./avatar.ts";
import { type Agent, Id, type Workspace, WorkspaceGitTopology } from "./model.ts";

export { WorkspaceGitTopology };

export function canLinkWorktreeAgent(target: Workspace, agent: Agent, home: Workspace | undefined | null): boolean {
  return Boolean(
    target.worktree &&
      !target.primary &&
      !target.archived &&
      !target.unavailable &&
      !agent.archived &&
      !agent.parentId &&
      home &&
      home.id === agent.workspaceId &&
      !home.archived &&
      !home.unavailable &&
      home.id !== target.id &&
      home.hostId === target.hostId &&
      home.projectId === target.projectId &&
      home.git?.repoKey &&
      home.git.repoKey === target.git?.repoKey,
  );
}

export const WorktreeOperationKind = z.enum([
  "create",
  "remove",
  "merge",
  "sync",
  "workspace_create",
  "transfer",
  "push",
  "pr",
]);
export type WorktreeOperationKind = z.infer<typeof WorktreeOperationKind>;

export const WorktreeOperationStatus = z.enum(["pending", "completed", "failed", "unknown", "reconciled"]);
export type WorktreeOperationStatus = z.infer<typeof WorktreeOperationStatus>;

export const WorktreeCarryChangesMode = z.enum(["none", "copy", "move"]);
export type WorktreeCarryChangesMode = z.infer<typeof WorktreeCarryChangesMode>;

export const WorktreeBootstrapRunStatus = z.enum([
  "pending",
  "running",
  "needs_trust",
  "completed",
  "failed",
  "skipped",
]);
export type WorktreeBootstrapRunStatus = z.infer<typeof WorktreeBootstrapRunStatus>;

export const WorktreeBootstrapDiscovery = z.object({
  source: z.enum(["workspace_setting", "project_setting", "repo_config", "heuristic", "none"]),
  copyIgnoredFiles: z.array(z.string()).default([]),
  symlinkPaths: z.array(z.string()).default([]),
  setupCommand: z.string().nullable().default(null),
  setupChecksum: z.string().nullable().default(null),
  trusted: z.boolean().default(false),
  autoRun: z.boolean().default(false),
});
export type WorktreeBootstrapDiscovery = z.infer<typeof WorktreeBootstrapDiscovery>;

export const WorktreeInlineCreateSpec = z.object({
  sourceWorkspaceId: Id.nullable().optional(),
  branch: z.string().trim().min(1).max(200),
  createBranch: z.boolean().default(true).optional(),
  baseRef: z.string().trim().min(1).max(200).nullable().optional(),
  path: z.string().trim().min(1).max(4096).nullable().optional(),
  name: z.string().trim().min(1).max(120).nullable().optional(),
  carryChanges: WorktreeCarryChangesMode.default("none").optional(),
  includeUntracked: z.boolean().default(true).optional(),
  runBootstrap: z.boolean().default(true).optional(),
});
export type WorktreeInlineCreateSpec = z.infer<typeof WorktreeInlineCreateSpec>;

export const WorktreeOperation = z.object({
  id: Id,
  commandId: Id,
  kind: WorktreeOperationKind,
  repoKey: z.string().nullable(),
  gitCommonDir: z.string().nullable(),
  sourceWorkspaceId: Id.nullable(),
  targetPath: z.string(),
  branch: z.string().nullable(),
  status: WorktreeOperationStatus,
  workspaceId: Id.nullable(),
  projectId: Id.nullable(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type WorktreeOperation = z.infer<typeof WorktreeOperation>;

export const GitPullRequestState = z.enum(["OPEN", "CLOSED", "MERGED"]);
export type GitPullRequestState = z.infer<typeof GitPullRequestState>;

export const GitPullRequestSummary = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: GitPullRequestState,
  isDraft: z.boolean().default(false),
  url: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  updatedAt: z.string().nullable().optional(),
});
export type GitPullRequestSummary = z.infer<typeof GitPullRequestSummary>;

export const GitBranchInfo = z.object({
  name: z.string(),
  current: z.boolean().default(false),
  isRemote: z.boolean().default(false),
  upstream: z.string().nullable().default(null),
  ahead: z.number().int().nonnegative().nullable().default(null),
  behind: z.number().int().nonnegative().nullable().default(null),
  worktreePath: z.string().nullable().default(null),
});
export type GitBranchInfo = z.infer<typeof GitBranchInfo>;

export const GitBranchListResult = z.object({
  current: z.string().nullable(),
  defaultBranch: z.string().nullable(),
  defaultWorktreeDir: z.string().nullable().optional(),
  local: z.array(GitBranchInfo),
  remote: z.array(GitBranchInfo),
});
export type GitBranchListResult = z.infer<typeof GitBranchListResult>;

export const GhCliStatus = z.enum(["ready", "not_installed", "not_authenticated"]);
export type GhCliStatus = z.infer<typeof GhCliStatus>;

export const GitPrStatusResult = z.object({
  ghStatus: GhCliStatus,
  ghMessage: z.string().nullable().default(null),
  repoSlug: z.string().nullable(),
  branch: z.string().nullable(),
  defaultBaseBranch: z.string().nullable(),
  upstream: z.string().nullable(),
  upstreamAhead: z.number().int().nonnegative().nullable(),
  upstreamBehind: z.number().int().nonnegative().nullable(),
  pr: GitPullRequestSummary.nullable(),
  compareUrl: z.string().nullable(),
  fetchedAt: z.number().int(),
});
export type GitPrStatusResult = z.infer<typeof GitPrStatusResult>;

export const WorktreeEntry = z.object({
  workspaceId: Id.nullable(),
  registered: z.boolean(),
  name: z.string().nullable(),
  projectId: Id.nullable(),
  path: z.string(),
  branch: z.string().nullable(),
  headCommit: z.string().nullable(),
  primary: z.boolean(),
  detached: z.boolean(),
  locked: z.boolean(),
  prunable: z.boolean(),
  dirtyCount: z.number().int().nonnegative(),
  ahead: z.number().int().nonnegative().nullable(),
  behind: z.number().int().nonnegative().nullable(),
  upstream: z.string().nullable().optional(),
  upstreamAhead: z.number().int().nonnegative().nullable().optional(),
  upstreamBehind: z.number().int().nonnegative().nullable().optional(),
  pr: GitPullRequestSummary.nullable().optional(),
  originWorkspaceId: Id.nullable(),
  createdByAgentId: Id.nullable().optional(),
  linkedAgentId: Id.nullable().optional(),
  baseRef: z.string().nullable(),
  activeAgents: z.array(
    z.object({
      id: Id,
      title: z.string(),
      state: z.string(),
      attention: z.string().nullable(),
    }),
  ),
  attentionCount: z.number().int().nonnegative(),
});
export type WorktreeEntry = z.infer<typeof WorktreeEntry>;

export const WorkspaceLocateResult = z.object({
  inputPath: z.string(),
  resolvedPath: z.string().nullable(),
  exists: z.boolean(),
  /** Kind of the resolved filesystem entry, or `null` when it does not exist or cannot be inspected. */
  entryKind: z.enum(["file", "directory", "other"]).nullable(),
  /** POSIX path relative to the matched workspace or discovered unregistered worktree root ("" when exact). */
  relativePath: z.string().nullable().optional(),
  matchedWorkspace: z
    .object({
      id: Id,
      projectId: Id,
      projectName: z.string(),
      name: z.string(),
      path: z.string(),
      exact: z.boolean(),
      archived: z.boolean(),
    })
    .nullable(),
  /** Present when the path lies inside a linked Git worktree of an already-registered repo on this Host. */
  unregisteredWorktree: z
    .object({
      path: z.string(),
      relativePath: z.string(),
      branch: z.string().nullable(),
      primary: z.boolean(),
      projectId: Id,
      projectName: z.string(),
      primaryWorkspaceId: Id,
    })
    .nullable()
    .optional(),
  git: WorkspaceGitTopology.nullable(),
  branch: z.string().nullable(),
  worktree: z.boolean(),
  siblingWorktrees: z.array(
    z.object({
      workspaceId: Id.nullable(),
      path: z.string(),
      branch: z.string().nullable(),
      primary: z.boolean(),
      registered: z.boolean(),
    }),
  ),
  activeAgentCount: z.number().int().nonnegative(),
  attentionCount: z.number().int().nonnegative(),
});
export type WorkspaceLocateResult = z.infer<typeof WorkspaceLocateResult>;

export const WorktreeDiffResult = z.object({
  repoKey: z.string(),
  baseWorkspaceId: Id,
  targetWorkspaceId: Id,
  baseBranch: z.string().nullable(),
  targetBranch: z.string().nullable(),
  mergeBase: z.string().nullable(),
  targetHead: z.string().nullable(),
  stat: z.string(),
  files: z.array(
    z.object({
      path: z.string(),
      status: z.string(),
      additions: z.number().int().nonnegative().nullable(),
      deletions: z.number().int().nonnegative().nullable(),
    }),
  ),
  patch: z.string().nullable(),
  firstPatchPath: z.string().optional(),
  targetDirtyFiles: z.array(z.string()),
});
export type WorktreeDiffResult = z.infer<typeof WorktreeDiffResult>;

export const WorktreeConflictReport = z.object({
  repoKey: z.string(),
  sourceWorkspaceId: Id,
  targetWorkspaceId: Id,
  clean: z.boolean(),
  baseCommit: z.string().nullable(),
  sourceCommit: z.string().nullable(),
  targetCommit: z.string().nullable(),
  conflictedFiles: z.array(z.string()),
  sourceDirty: z.boolean(),
  targetDirty: z.boolean(),
});
export type WorktreeConflictReport = z.infer<typeof WorktreeConflictReport>;

export const WorkspaceCreateMode = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("empty"),
    initGit: z.boolean().default(false),
    defaultBranch: z.string().trim().min(1).max(120).optional(),
  }),
  z.object({
    kind: z.literal("clone"),
    url: z.string().trim().min(1).max(2048),
    branch: z.string().trim().min(1).max(200).optional(),
    depth: z.number().int().positive().max(1000).optional(),
  }),
]);
export type WorkspaceCreateMode = z.infer<typeof WorkspaceCreateMode>;

export const HostFsEntryKind = z.enum(["git-primary", "git-worktree", "folder"]);
export type HostFsEntryKind = z.infer<typeof HostFsEntryKind>;

export const HostFsScanEntry = z.object({
  path: z.string().min(1),
  relativePath: z.string().min(1),
  name: z.string().min(1),
  kind: HostFsEntryKind,
  branch: z.string().nullable(),
  github: GitHubRepoRef.nullable(),
  repoKey: z.string().nullable(),
  alreadyRegistered: z.boolean(),
  registeredWorkspaceId: Id.nullable(),
  registeredProjectId: Id.nullable(),
});
export type HostFsScanEntry = z.infer<typeof HostFsScanEntry>;

export const HostFsScanResult = z.object({
  rootPath: z.string().min(1),
  rootKind: HostFsEntryKind,
  rootBranch: z.string().nullable(),
  rootGithub: GitHubRepoRef.nullable(),
  rootAlreadyRegistered: z.boolean(),
  entries: z.array(HostFsScanEntry),
  truncated: z.boolean(),
  scannedAt: z.number().int(),
});
export type HostFsScanResult = z.infer<typeof HostFsScanResult>;

export const GitHubRepoItem = z.object({
  nameWithOwner: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().default(null),
  url: z.string().min(1),
  sshUrl: z.string().nullable().optional(),
  defaultBranch: z.string().nullable().optional(),
  isPrivate: z.boolean().default(false),
  updatedAt: z.string().nullable().optional(),
});
export type GitHubRepoItem = z.infer<typeof GitHubRepoItem>;

export const GitHubRepoListResult = z.object({
  available: z.boolean(),
  reason: z.string().nullable().optional(),
  repos: z.array(GitHubRepoItem).default([]),
});
export type GitHubRepoListResult = z.infer<typeof GitHubRepoListResult>;

export interface NormalizedGitCloneInput {
  /** Normalized clone URL ready for `git clone -- <url>`. */
  url: string;
  /** Redacted display URL with any embedded HTTP(S) credentials stripped. */
  displayUrl: string;
  /** Lowercased `owner/repo` slug when the remote is GitHub, otherwise null. */
  slug: string | null;
  /** Safe target directory basename inferred from the remote URL. */
  repoName: string;
  /** Optional branch inferred from a pasted `git clone -b ...`, `owner/repo@branch`, or GitHub `/tree/<branch>` URL. */
  branch: string | null;
  /** Optional shallow depth inferred from a pasted `git clone --depth <n>` command. */
  depth: number | null;
}

/** Strips embedded `user[:pass]@` credentials from HTTP(S)/FTP Git URLs (preserving standard SSH `git@host:`). */
export function redactGitUrlCredentials(raw: string): string {
  return raw.replace(/\b(https?:\/\/)([^/\s@]+)@/gi, "$1");
}

function safeRepoBasename(raw: string | undefined): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/\.git$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return "repo";
  return cleaned;
}

function tokenizeCloneCommand(raw: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (const ch of raw) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/**
 * Normalizes user-pasted Git clone inputs:
 * - Full `git clone ...` shell commands (extracting URL, `-b`/`--branch`, and `--depth`)
 * - `owner/repo`, `owner/repo@branch`, `github:owner/repo`
 * - GitHub web URLs including `/tree/<branch>` or `/blob/<branch>/...`
 * - HTTPS, SSH (`git@host:org/repo.git`, `ssh://...`), `file://`, and local bare repo paths
 */
export function normalizeGitCloneInput(raw: string): NormalizedGitCloneInput {
  let trimmed = raw.trim();
  while (trimmed.startsWith("`")) trimmed = trimmed.slice(1);
  while (trimmed.endsWith("`")) trimmed = trimmed.slice(0, -1);
  trimmed = trimmed.trim();
  // Only unwrap a single quoted value. A command can quote the executable and URL separately.
  if (/^(?:"[^"]*"|'[^']*')$/.test(trimmed)) trimmed = trimmed.slice(1, -1).trim();

  let parsedBranch: string | null = null;
  let parsedDepth: number | null = null;

  const command = tokenizeCloneCommand(trimmed);
  const start = command[0] === "&" ? 1 : 0;
  if (/(?:^|[\\/])git(?:\.exe)?$/i.test(command[start] ?? "") && command[start + 1]?.toLowerCase() === "clone") {
    const tokens = command.slice(start + 2);
    let urlToken: string | null = null;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) continue;
      if (tok === "--") {
        urlToken = tokens[i + 1] ?? null;
        break;
      }
      if (tok === "-b" || tok === "--branch") {
        const next = tokens[i + 1];
        if (next && !next.startsWith("-")) {
          parsedBranch = next;
          i++;
        }
        continue;
      }
      if (tok.startsWith("--branch=")) {
        const val = tok.slice("--branch=".length).trim();
        if (val) parsedBranch = val;
        continue;
      }
      if (tok === "--depth") {
        const next = tokens[i + 1];
        const n = next ? Number.parseInt(next, 10) : Number.NaN;
        if (Number.isFinite(n) && n > 0 && n <= 1000) {
          parsedDepth = n;
          i++;
        }
        continue;
      }
      if (tok.startsWith("--depth=")) {
        const n = Number.parseInt(tok.slice("--depth=".length), 10);
        if (Number.isFinite(n) && n > 0 && n <= 1000) parsedDepth = n;
        continue;
      }
      if (tok === "-o" || tok === "--origin" || tok === "-c" || tok === "--config" || tok === "--filter") {
        i++;
        continue;
      }
      if (tok.startsWith("-")) continue;
      urlToken = tok;
      break;
    }
    if (urlToken) trimmed = urlToken;
  }

  const ghPrefix = /^github:([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?(?:@([^\s]+))?$/i.exec(trimmed);
  if (ghPrefix?.[1] && ghPrefix[2]) {
    const owner = ghPrefix[1];
    const repo = ghPrefix[2];
    const url = `https://github.com/${owner}/${repo}.git`;
    return {
      url,
      displayUrl: url,
      slug: `${owner}/${repo}`.toLowerCase(),
      repoName: safeRepoBasename(repo),
      branch: parsedBranch ?? ghPrefix[3] ?? null,
      depth: parsedDepth,
    };
  }

  const shortMatch = /^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?(?:@([^\s/]+))?$/.exec(trimmed);
  if (shortMatch?.[1] && shortMatch[2] && !trimmed.startsWith(".") && !trimmed.startsWith("/")) {
    const owner = shortMatch[1];
    const repo = shortMatch[2];
    const url = `https://github.com/${owner}/${repo}.git`;
    return {
      url,
      displayUrl: url,
      slug: `${owner}/${repo}`.toLowerCase(),
      repoName: safeRepoBasename(repo),
      branch: parsedBranch ?? shortMatch[3] ?? null,
      depth: parsedDepth,
    };
  }

  const ghWebMatch =
    /^https?:\/\/(?:[^/\s@]+@)?(?:www\.)?github\.com\/([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/?#\s]+)(?:\/[^?#\s]*)?)?(?:[?#].*)?\/?$/i.exec(
      trimmed,
    );
  if (ghWebMatch?.[1] && ghWebMatch[2]) {
    const owner = ghWebMatch[1];
    const repo = ghWebMatch[2];
    let webBranch: string | null = null;
    if (ghWebMatch[3]) {
      try {
        webBranch = decodeURIComponent(ghWebMatch[3]);
      } catch {
        webBranch = ghWebMatch[3];
      }
    }
    const authPrefix = /^(https?:\/\/[^/\s@]+@)/i.exec(trimmed)?.[1] ?? "https://";
    const url = `${authPrefix}github.com/${owner}/${repo}.git`;
    return {
      url,
      displayUrl: `https://github.com/${owner}/${repo}.git`,
      slug: `${owner}/${repo}`.toLowerCase(),
      repoName: safeRepoBasename(repo),
      branch: parsedBranch ?? webBranch,
      depth: parsedDepth,
    };
  }

  const ghSshMatch = /^(?:ssh:\/\/)?git@github\.com[:/]([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
    trimmed,
  );
  if (ghSshMatch?.[1] && ghSshMatch[2]) {
    const owner = ghSshMatch[1];
    const repo = ghSshMatch[2];
    return {
      url: trimmed,
      displayUrl: trimmed,
      slug: `${owner}/${repo}`.toLowerCase(),
      repoName: safeRepoBasename(repo),
      branch: parsedBranch,
      depth: parsedDepth,
    };
  }

  const strippedQuery = /^https?:\/\//i.test(trimmed) ? trimmed.replace(/[?#].*$/, "") : trimmed;
  const lastSeg = strippedQuery
    .replace(/[\\/]+$/, "")
    .split(/[/:\\]/)
    .pop();
  return {
    url: strippedQuery,
    displayUrl: redactGitUrlCredentials(strippedQuery),
    slug: null,
    repoName: safeRepoBasename(lastSeg),
    branch: parsedBranch,
    depth: parsedDepth,
  };
}
