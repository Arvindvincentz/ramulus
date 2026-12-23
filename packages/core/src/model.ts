// Work model: Host, Project → Workspace → Agent. See docs/en/product/work-model.md.
import { z } from "zod";
import { AgentAutoResumeOverride, AutoResumeState } from "./auto-resume.ts";
import { EntityAvatar, GitHubRepoRef } from "./avatar.ts";
import { BuiltinSkillsPolicy } from "./skills-meta.ts";
import { boundedTrimmedNullableString } from "./text-bounds.ts";

export const Id = z.string().min(1);

export const RouteKind = z.enum(["lan", "tailscale", "relay"]);
export type RouteKind = z.infer<typeof RouteKind>;

export const DeviceAccessScope = z.enum(["full", "all_workspaces", "selected_workspaces"]);
export type DeviceAccessScope = z.infer<typeof DeviceAccessScope>;

export const DeviceCapability = z.enum(["read", "operate", "computer", "admin", "dispatch"]);
export type DeviceCapability = z.infer<typeof DeviceCapability>;

export const ContextUsageSummary = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  reasoningTokens: z.number().int().nonnegative().optional(),
  /** Current context-window occupancy in tokens when distinct from cumulative turn tokens (e.g. ACP `usage_update.used`). */
  contextTokens: z.number().int().nonnegative().nullable().optional(),
  /** Set on a compaction boundary until fresh usage replaces it. A null contextTokens means the new size is pending. */
  compaction: z.object({ tokensBefore: z.number().int().nonnegative().nullable() }).optional(),
  /** False when only context-window occupancy has been observed so far and input/output/cache breakdown is unavailable. */
  breakdownAvailable: z.boolean().optional(),
  contextWindow: z.number().int().positive().nullable(),
  costUsd: z.number().nonnegative().nullable().optional(),
  updatedAt: z.number().int(),
});
export type ContextUsageSummary = z.infer<typeof ContextUsageSummary>;

export const TurnUsage = z.object({
  turnId: Id,
  agentId: Id,
  executor: z.string().min(1),
  model: z.string().nullable(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().default(0),
  cacheWriteTokens: z.number().int().nonnegative().default(0),
  reasoningTokens: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().positive().nullable(),
  costUsd: z.number().nonnegative().nullable().default(null),
  updatedAt: z.number().int(),
});
export type TurnUsage = z.infer<typeof TurnUsage>;

export const AgentAuthOverride = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("native_account"),
    accountId: z.string().min(1),
    workspaceAccountId: z.string().nullable().optional(),
  }),
  z.object({ kind: z.literal("host_credential"), credentialId: Id }),
  z.object({ kind: z.literal("isolated_profile"), profileId: Id }),
  z.object({ kind: z.literal("account_pool"), poolId: Id }),
]);
export type AgentAuthOverride = z.infer<typeof AgentAuthOverride>;

/** Per-conversation sticky pool member lease (decoupled from authBindingOverride so pool failover persists). */
export const AgentPoolLease = z.object({
  poolId: Id,
  memberId: z.string().min(1).max(80),
  /** Canonical auth target identity (e.g. "profile:<id>", "native_default", "cred:<id>"). */
  targetKey: z.string().min(1).max(160),
  label: z.string().max(80).nullable().optional(),
  pinnedAt: z.number().int(),
  switchCount: z.number().int().nonnegative().optional(),
});
export type AgentPoolLease = z.infer<typeof AgentPoolLease>;

export const WorkspaceGitTopology = z.object({
  /** Canonical realpath of the shared .git common directory identifying one Git repo. */
  gitCommonDir: z.string().min(1),
  /** Stable 16-hex short key derived from sha256(gitCommonDir). */
  repoKey: z.string().regex(/^[a-f0-9]{16}$/),
  primaryPath: z.string().nullable(),
  headCommit: z.string().nullable(),
  detached: z.boolean(),
  /** Parsed GitHub repository reference from `.git/config` remotes (origin preferred). */
  github: GitHubRepoRef.nullable().optional(),
  /** Enclosing Git repo root when this Workspace is a nested subfolder/monorepo subpackage (no direct `.git`). */
  enclosingRepoRoot: z.string().nullable().optional(),
  /** POSIX subpath relative to `enclosingRepoRoot` for monorepo subpackages. */
  repoSubpath: z.string().nullable().optional(),
});
export type WorkspaceGitTopology = z.infer<typeof WorkspaceGitTopology>;

export const HostKind = z.enum(["local", "remote"]);
export const HostStatus = z.enum(["online", "offline"]);
export const HostCompatibility = z.object({
  protocol: z.number().int().positive(),
  minClientProtocol: z.number().int().positive(),
  features: z.array(z.string().min(1)),
});
export type HostCompatibility = z.infer<typeof HostCompatibility>;
export const Host = z.object({
  /** Issuer and data timeline stay stable across normal process restarts. */
  dataEpoch: Id.optional(),
  instanceId: Id.optional(),
  id: Id,
  name: z.string(),
  kind: HostKind,
  status: HostStatus,
  version: z.string(),
  compatibility: HostCompatibility.optional(),
  buildSha: z
    .string()
    .regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
    .optional(),
});
export type Host = z.infer<typeof Host>;

export const WorktreeBootstrapSettings = z.object({
  copyIgnoredFiles: z.array(z.string().trim().min(1).max(512)).max(64).default([]),
  symlinkPaths: z.array(z.string().trim().min(1).max(512)).max(32).default([]),
  setupCommand: z.string().trim().min(1).max(2_000).nullable().default(null),
  autoRun: z.boolean().default(false),
  trustedChecksum: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable()
    .optional(),
});
export type WorktreeBootstrapSettings = z.infer<typeof WorktreeBootstrapSettings>;

export const Project = z.object({
  id: Id,
  name: z.string().min(1),
  personal: z.boolean(),
  /** Optional canonical logical project grouping key for multi-Host Project aggregation. */
  groupKey: z.string().trim().min(1).max(160).nullable().optional(),
  /** Optional visual identity (defaults to GitHub auto-fetch with 2-character monogram fallback). */
  avatar: EntityAvatar.nullable().optional(),
  /** Optional worktree bootstrap defaults & trusted script checksum shared by workspaces in this Project. */
  worktreeBootstrap: WorktreeBootstrapSettings.nullable().optional(),
  createdAt: z.number(),
});
export type Project = z.infer<typeof Project>;

export const WorkspaceRole = z.enum(["home", "companion"]);
export type WorkspaceRole = z.infer<typeof WorkspaceRole>;

export const Workspace = z.object({
  id: Id,
  projectId: Id,
  hostId: Id,
  name: z.string().min(1),
  /** Absolute directory on the executing Host. */
  path: z.string().min(1),
  /** Checkout metadata; not the Workspace name. */
  branch: z.string().nullable(),
  primary: z.boolean(),
  worktree: z.boolean(),
  /** Live Git common-dir topology for cross-worktree grouping. */
  git: WorkspaceGitTopology.nullable().optional(),
  /** Source Workspace when created via `worktree.create`. */
  originWorkspaceId: Id.nullable().optional(),
  /** Agent that created this Worktree via `worktree.create` (null for user-created workspaces/worktrees). */
  createdByAgentId: Id.nullable().optional(),
  linkedAgentId: Id.nullable().optional(),
  /** Base branch/ref from which this worktree was created. */
  baseRef: z.string().nullable().optional(),
  role: WorkspaceRole.nullable(),
  /** Reason the directory cannot be used right now, in user language. */
  unavailable: z.string().nullable(),
  /** Optional visual identity (defaults to GitHub auto-fetch with 2-character monogram fallback). */
  avatar: EntityAvatar.nullable().optional(),
  /** Optional per-workspace worktree bootstrap overrides & trusted script checksum. */
  worktreeBootstrap: WorktreeBootstrapSettings.nullable().optional(),
  archived: z.boolean(),
  createdAt: z.number(),
});
export type Workspace = z.infer<typeof Workspace>;

/** Unified Agent permission mode: 只读 / 始终询问 / 自动判断 / 完全访问. Enforced by Host & mapped to each Agent's native modes. */
export const PermissionMode = z.enum(["read-only", "ask", "auto", "full"]);
export type PermissionMode = z.infer<typeof PermissionMode>;

export const PERMISSION_MODE_RANK: Record<PermissionMode, number> = {
  "read-only": 0,
  ask: 1,
  auto: 2,
  full: 3,
};

/** Simplified role access level declared by Profile packages. */
export const AgentAccessMode = z.enum(["workspace", "read-only"]);
export type AgentAccessMode = z.infer<typeof AgentAccessMode>;

/** Orchestration launch mode: `"direct"` executes delegated DAGs immediately; `"confirm"` stages the graph for user review & editing first. */
export const GraphLaunchMode = z.enum(["direct", "confirm"]);
export type GraphLaunchMode = z.infer<typeof GraphLaunchMode>;

/** Internal scope fence attached to Spec planning-boundary / review / implementation Agents. */
export const SpecFence = z.object({
  kind: z.literal("spec"),
  specId: Id.nullable().optional(),
  allowCodeWrite: z.boolean().default(false),
});
export type SpecFence = z.infer<typeof SpecFence>;

/** Internal domain fence attached automatically by Spec Review (never a user-facing Grant). */
export const AgentScopeFence = SpecFence;
export type AgentScopeFence = z.infer<typeof AgentScopeFence>;

export const AgentState = z.enum([
  "running",
  "idle",
  "pending",
  "waiting",
  "paused",
  "interrupted",
  "failed",
  "done",
  "unknown",
]);
export type AgentState = z.infer<typeof AgentState>;

export const AttentionKind = z.enum(["approval", "question", "failure", "review"]);
export type AttentionKind = z.infer<typeof AttentionKind>;

export const ExecutorId = z.string().min(1);
export type ExecutorId = z.infer<typeof ExecutorId>;

/** Observed from the native runtime, independent of the next-turn selection. */
export const RuntimeModel = z.object({ model: z.string().trim().min(1), effort: z.string().nullable() });
export type RuntimeModel = z.infer<typeof RuntimeModel>;

/** Reference to an external Agent's native session. */
export const NativeRef = z.object({ executor: ExecutorId, nativeId: z.string().min(1) });
export type NativeRef = z.infer<typeof NativeRef>;

export const ForkMode = z.enum(["native", "context_carry"]);
export type ForkMode = z.infer<typeof ForkMode>;

export const ForkReason = z.enum(["fork", "edit_resend"]);
export type ForkReason = z.infer<typeof ForkReason>;

export const ForkStrategy = z.enum(["native_turn", "native_head", "native_deferred", "context_carry"]);
export type ForkStrategy = z.infer<typeof ForkStrategy>;

export const ForkFallbackReason = z.enum([
  "unsupported_executor",
  "unsupported_turn_fork",
  "no_native_session",
  "empty_session",
  "session_expired",
  "cross_executor",
  "cross_workspace",
  "running_source",
  "user_selected",
  "handoff",
  "executor_switch",
]);
export type ForkFallbackReason = z.infer<typeof ForkFallbackReason>;

export const ContextCarryPreset = z.enum(["compact", "standard", "full"]);
export type ContextCarryPreset = z.infer<typeof ContextCarryPreset>;

/** Durable deferred native fork descriptor (e.g. Claude Code `--resume --fork-session --resume-session-at --session-id`). */
export const PendingNativeFork = z.object({
  sourceNativeRef: NativeRef,
  targetSessionId: z.string().min(1),
  fromNativeTurnId: z.string().min(1).nullable().optional(),
  fromNativeEntryId: z.string().min(1).nullable().optional(),
  capturedTurnCount: z.number().int().nonnegative(),
  createdAt: z.number(),
});
export type PendingNativeFork = z.infer<typeof PendingNativeFork>;

/** Structured conversation context snapshot produced by the Host for Copy Context, handoff, and context-carried forks. */
export const CarriedContextBundle = z.object({
  sourceAgentId: Id,
  sourceTitle: z.string(),
  sourceExecutor: ExecutorId,
  sourceModel: z.string().nullable(),
  sourceWorkspaceId: Id,
  sourceWorkspaceName: z.string(),
  sourceBranch: z.string().nullable(),
  upToTurnId: Id.nullable(),
  /** Optional 1-based inclusive starting turn index when capturing a delta slice (e.g. switch-back resume). */
  fromTurnIndex: z.number().int().positive().nullable().optional(),
  upToTurnIndex: z.number().int().nonnegative(),
  turnCount: z.number().int().nonnegative(),
  preset: ContextCarryPreset,
  estimatedTokens: z.number().int().nonnegative(),
  truncated: z.boolean(),
  omittedChars: z.number().int().nonnegative(),
  anchoredFromCompaction: z.boolean().optional(),
  modifiedFiles: z.array(z.string()),
  referencedFiles: z.array(z.string()),
  previewLines: z.array(z.string()),
  markdown: z.string(),
  createdAt: z.number(),
});
export type CarriedContextBundle = z.infer<typeof CarriedContextBundle>;

export const ContextUsage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  contextWindow: z.number().int().positive().nullable(),
  updatedAt: z.number(),
});
export type ContextUsage = z.infer<typeof ContextUsage>;

/** Persisted native session record for an executor previously used inside the same conversation. */
export const AgentNativeSession = z.object({
  executor: ExecutorId,
  nativeId: z.string().min(1),
  /** Optional auth target identity owning this native session (enables same-executor cross-account delta resume). */
  authTargetKey: z.string().min(1).max(160).nullable().optional(),
  /** Latest real Turn index (1-based) already observed by this native session. */
  lastSyncedTurnIndex: z.number().int().nonnegative(),
  /** Latest real Turn ID associated with `lastSyncedTurnIndex`, when known. */
  lastSyncedTurnId: Id.nullable().optional(),
  /** Last observed context usage so switching back restores the Composer context ring accurately. */
  lastContextUsage: ContextUsageSummary.nullable().optional(),
  /** False after explicit session reset or confirmed expiration (still retained for History deduplication). */
  resumable: z.boolean().optional(),
  updatedAt: z.number(),
});
export type AgentNativeSession = z.infer<typeof AgentNativeSession>;

export const ExecutorSwitchMode = z.enum(["fresh", "resume_delta", "resume_exact"]);
export type ExecutorSwitchMode = z.infer<typeof ExecutorSwitchMode>;

/** Metadata attached to a `carried_context` item produced by an in-place mid-conversation executor switch. */
export const ExecutorSwitchMeta = z.object({
  fromExecutor: ExecutorId,
  toExecutor: ExecutorId,
  mode: ExecutorSwitchMode,
  /** Resumed native session ID when switching back to a previously used executor. */
  resumedNativeId: z.string().min(1).nullable().optional(),
});
export type ExecutorSwitchMeta = z.infer<typeof ExecutorSwitchMeta>;

/** Native goal mutation controls verified for a session's goal implementation. */
export const NativeGoalControls = z.object({
  edit: z.boolean().optional(),
  pause: z.boolean().optional(),
  resume: z.boolean().optional(),
  clear: z.boolean().optional(),
  budget: z.boolean().optional(),
  refresh: z.boolean().optional(),
});
export type NativeGoalControls = z.infer<typeof NativeGoalControls>;

/** Projection of one native thread. Only the runtime can advance its status and usage. */
export const NativeGoal = z.object({
  nativeId: Id,
  objective: z.string().trim().min(1),
  status: z.enum(["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"]),
  tokensUsed: z.number().int().nonnegative(),
  tokenBudget: z.number().int().positive().nullable(),
  timeUsedSeconds: z.number().int().nonnegative(),
  /** Epoch milliseconds when the native goal was created, when supplied by the runtime. */
  createdAt: z.number().int().nonnegative().optional(),
  /** Epoch milliseconds when the native goal last changed, when supplied by the runtime. */
  updatedAt: z.number().int().nonnegative().optional(),
  /** Epoch milliseconds when the goal reached `complete`. */
  completedAt: z.number().int().nonnegative().optional(),
  /** Host or native turn ID associated with completion so the thread can show an inline receipt. */
  completedTurnId: z.string().min(1).nullable().optional(),
  /** Turn count reported by turn-tracked goal runtimes (e.g. CodeBuddy, Grok, Qoder). */
  turnsUsed: z.number().int().nonnegative().optional(),
  /** Turn budget reported by turn-tracked goal runtimes. */
  maxTurns: z.number().int().positive().nullable().optional(),
  /** Optional concise runtime progress or pause/completion summary. */
  progressNote: z.string().max(500).nullable().optional(),
  /** Per-goal native control availability; omitted fields fall back to executor `capabilities.goals`. */
  controls: NativeGoalControls.optional(),
});
export type NativeGoal = z.infer<typeof NativeGoal>;

/** Staged mid-conversation executor switch waiting for the next user turn (supports zero-cost undo & lazy materialization). */
export const PendingExecutorSwitch = z.object({
  fromExecutor: ExecutorId,
  fromModel: z.string().nullable(),
  fromEffort: z.string().nullable(),
  fromFast: z.boolean().optional(),
  fromPermissionMode: PermissionMode,
  fromAuthBindingOverride: AgentAuthOverride.nullable().optional(),
  fromPoolLease: AgentPoolLease.nullable().optional(),
  fromNativeGoal: NativeGoal.nullable().optional(),
  fromNativeRef: NativeRef.nullable(),
  fromPendingNativeFork: PendingNativeFork.nullable().optional(),
  fromLastContextUsage: ContextUsageSummary.nullable().optional(),
  fromUsage: ContextUsage.nullable().optional(),
  /** Staged `carried_context` item ID tracking this switch in the thread. */
  itemId: Id,
  /** Target native session to resume on switch-back, or null when starting a fresh session. */
  resumeTargetRef: NativeRef.nullable().optional(),
  /** Inclusive 1-based starting turn index for delta context carry (null/omitted = full conversation). */
  deltaFromTurnIndex: z.number().int().positive().nullable().optional(),
  /** When true, the next turn starts cleanly without injecting carried context. */
  skipContext: z.boolean().optional(),
  createdAt: z.number(),
});
export type PendingExecutorSwitch = z.infer<typeof PendingExecutorSwitch>;

/** Provenance for a child Agent projected from a parent runtime's native subagent. */
export const NativeSubagentMeta = z.object({
  /** Runtime-native identifier (e.g. Claude parent_tool_use_id, Codex child threadId, ACP child sessionId). */
  nativeId: z.string().min(1),
  /** Owning root Ramulus Agent ID whose CLI/Engine session manages this subagent. */
  ownerAgentId: Id,
  /** Parent tool call ID that spawned this subagent, when known. */
  parentToolCallId: z.string().nullable().optional(),
  /** Native role / subagent type (e.g. "explore", "reviewer"). */
  role: z.string().nullable().optional(),
  /** True when the runtime runs this subagent asynchronously in the background beyond a single parent turn. */
  background: z.boolean().optional(),
});
export type NativeSubagentMeta = z.infer<typeof NativeSubagentMeta>;

export function isNativeSubagent(agent: Pick<Agent, "nativeSubagent"> | null | undefined): boolean {
  return agent?.nativeSubagent != null;
}

export const AgentTitleSource = z.enum(["default", "native", "user"]);
export type AgentTitleSource = z.infer<typeof AgentTitleSource>;

export const NativeGoalAction = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("set"),
    objective: z.string().trim().min(1).max(16_000),
    tokenBudget: z.number().int().positive().nullable().optional(),
  }),
  z.object({
    kind: z.literal("edit"),
    objective: z.string().trim().min(1).max(16_000),
    tokenBudget: z.number().int().positive().nullable().optional(),
  }),
  z.object({
    kind: z.literal("budget"),
    tokenBudget: z.number().int().positive().nullable(),
    resume: z.boolean().optional(),
  }),
  z.object({ kind: z.literal("pause") }),
  z.object({ kind: z.literal("resume") }),
  z.object({ kind: z.literal("clear") }),
  z.object({ kind: z.literal("refresh") }),
]);
export type NativeGoalAction = z.infer<typeof NativeGoalAction>;

/** Returns whether a specific native goal mutation is supported for this goal and executor. */
export function nativeGoalSupportsAction(
  goal: NativeGoal | null | undefined,
  actionKind: NativeGoalAction["kind"],
  hasFullGoalsCapability: boolean,
): boolean {
  if (actionKind === "set") return hasFullGoalsCapability;
  if (goal?.controls) {
    const explicit = goal.controls[actionKind];
    if (typeof explicit === "boolean") return explicit;
    // When `controls` is explicitly declared on a goal, only advertised operations are enabled.
    return false;
  }
  return hasFullGoalsCapability;
}

/** Running tasks reported by one native session. Tool text stays in the conversation. */
export const NativeTasks = z.object({
  nativeId: Id,
  tasks: z.array(z.object({ id: Id, callId: Id.nullable() })),
});
export type NativeTasks = z.infer<typeof NativeTasks>;

export const Agent = z.object({
  id: Id,
  workspaceId: Id,
  title: z.string(),
  /** Provenance of the current title so automatic native titles never overwrite explicit user renames. */
  titleSource: AgentTitleSource.optional(),
  /** Pending user rename waiting to sync to the native Agent session once opened or resumed. */
  pendingNativeTitle: boundedTrimmedNullableString(200).optional(),
  executor: ExecutorId,
  model: z.string().nullable(),
  effort: z.string().nullable(),
  fast: z.boolean().optional(),
  permissionMode: PermissionMode,
  authBindingOverride: AgentAuthOverride.nullable().optional(),
  /** Active sticky account-pool member lease owned by this conversation (protects Prompt Cache). */
  poolLease: AgentPoolLease.nullable().optional(),
  lastContextUsage: ContextUsageSummary.nullable().optional(),
  parentId: Id.nullable(),
  /** Originating Agent ID when spawned cross-workspace (with `parentId: null`) so recursion depth & tree lineage stay monotonic. */
  spawnedByAgentId: Id.nullable().optional(),
  /** Present when this Agent is a Host-projected view of a parent runtime's native subagent. */
  nativeSubagent: NativeSubagentMeta.nullable().optional(),
  forkOf: Id.nullable(),
  /** How this forked Agent was created ("native" protocol fork vs "context_carry" snapshot). */
  forkMode: ForkMode.nullable().optional(),
  /** Why this fork was created ("fork" standalone branch vs inline "edit_resend" version). */
  forkReason: ForkReason.nullable().optional(),
  /** Optional source Turn ID when forked at a specific point in history. */
  forkSourceTurnId: Id.nullable().optional(),
  /** Deferred native fork waiting for first-turn materialization (e.g. Claude Code). */
  pendingNativeFork: PendingNativeFork.nullable().optional(),
  /** Optional adopted self-contained Profile role name. */
  profile: z.string().nullable().optional(),
  /** Optional adopted self-contained Suite orchestration mode name. */
  suite: z.string().nullable().optional(),
  /** Orchestration launch mode (`"direct"` runs DAGs immediately; `"confirm"` stages the graph for review & editing before launching). */
  graphLaunchMode: GraphLaunchMode.optional(),
  /** Effective built-in Ramulus capability skills policy adopted by this Agent (`null`/`undefined` = all enabled). */
  builtinSkills: BuiltinSkillsPolicy.nullable().optional(),
  /** Optional orchestration coordination group ID. */
  coordinationId: Id.nullable().optional(),
  /** Optional owning Assignment ID when created via delegation. */
  assignmentId: Id.nullable().optional(),
  /** Optional explicit zero-trust Peer Host IDs this Agent may dispatch cross-Host tasks to. */
  allowedPeerHostIds: z.array(Id).optional(),
  /** Optional internal domain fence attached by Spec Review. */
  scopeFence: AgentScopeFence.nullable().optional(),
  state: AgentState,
  attention: AttentionKind.nullable(),
  unread: z.boolean(),
  archived: z.boolean(),
  archivedAt: z.number().int().nullable().optional(),
  pinned: z.boolean(),
  nativeRef: NativeRef.nullable(),
  nativeGoal: NativeGoal.nullable().optional(),
  nativeTasks: NativeTasks.nullable().optional(),
  /** Historical native sessions owned by this Agent across mid-conversation executor switches. */
  nativeSessions: z.array(AgentNativeSession).optional(),
  /** Staged mid-conversation executor switch waiting for the next turn (zero-cost undoable before send). */
  pendingExecutorSwitch: PendingExecutorSwitch.nullable().optional(),
  /** Per-conversation auto-resume override (`inherit` follows Host policy, `enabled`/`disabled` overrides it). */
  autoResume: AgentAutoResumeOverride.optional(),
  /** Persisted status of the current automatic disconnect/restart recovery chain, if any. */
  autoResumeState: AutoResumeState.nullable().optional(),
  /** Latest reported context window & token usage from the native Agent, when available. */
  usage: ContextUsage.nullable().optional(),
  /** True while manual or queued context compaction is actively executing on this Agent. */
  compacting: z.boolean().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Agent = z.infer<typeof Agent>;
