// Multi-level recursive delegation, DAG coordination, reference-first ContextBundle,
// structured AgentReport & CrossAgentQuestion, Graph queries, multi-host refs, and cycle checks.
import { z } from "zod";
import { AgentAccessSummary } from "./agent-access.ts";
import { Mention } from "./agent-protocol.ts";
import { RoutingSource } from "./library-ops.ts";
import { ExecutorId, Id, PermissionMode } from "./model.ts";
import { AgentAdoptionSummary, DelegationScope, PackageSlug, SuiteOrchestrationSpec } from "./skills.ts";
import { RoleArchetype } from "./skills-meta.ts";
import {
  boundedString,
  boundedStringArray,
  boundedTrimmedNullableString,
  clampText,
  trimAndClampText,
} from "./text-bounds.ts";
import { WorktreeInlineCreateSpec } from "./worktree.ts";

export const HostRef = z.object({
  hostId: Id,
  dataEpoch: Id,
});
export type HostRef = z.infer<typeof HostRef>;

export const SourceQualifiedRef = HostRef.extend({
  id: Id,
});
export type SourceQualifiedRef = z.infer<typeof SourceQualifiedRef>;

export const AgentRef = HostRef.extend({
  agentId: Id,
  workspaceId: Id,
});
export type AgentRef = z.infer<typeof AgentRef>;

export const AssignmentStatus = z.enum([
  "pending_deps",
  "pending_gate",
  "queued",
  "running",
  "blocked",
  "completed",
  "partial",
  "failed",
  "cancelled",
  "unknown",
]);
export type AssignmentStatus = z.infer<typeof AssignmentStatus>;

export const ContextRef = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("file"),
    workspaceId: Id,
    path: z.string().min(1).max(512),
    lines: z.tuple([z.number().int().positive(), z.number().int().positive()]).optional(),
    note: z.string().max(240).optional(),
  }),
  z.object({
    kind: z.literal("commit"),
    repoKey: z.string().min(1).max(64),
    rev: z.string().min(1).max(128),
    note: z.string().max(240).optional(),
  }),
  z.object({
    kind: z.literal("diff"),
    baseWorkspaceId: Id,
    targetWorkspaceId: Id,
    paths: z.array(z.string().min(1).max(512)).max(64).optional(),
  }),
  z.object({
    kind: z.literal("report"),
    assignmentId: Id,
    reportId: Id,
    status: z.enum(["done", "partial", "blocked", "failed"]).optional(),
    summary: z.string().max(600).optional(),
    workspacePath: z.string().max(1_000).optional(),
    branch: z.string().max(200).optional(),
    deliverableNote: z.string().max(240).optional(),
  }),
  z.object({
    kind: z.literal("agent"),
    agentRef: AgentRef,
    summary: z.string().max(400),
  }),
  z.object({
    kind: z.literal("artifact"),
    label: z.string().min(1).max(160),
    uriOrPath: z.string().min(1).max(512),
  }),
  z.object({
    kind: z.literal("spec"),
    specId: Id.optional(),
    sourceId: Id.optional(),
    changeId: Id.optional(),
    relPath: z.string().min(1).max(512),
    section: z.string().max(160).optional(),
    note: z.string().max(240).optional(),
  }),
  z.object({
    kind: z.literal("terminal"),
    terminalId: Id,
    workspaceId: Id.optional(),
    name: z.string().max(120).optional(),
    note: z.string().max(240).optional(),
  }),
  z.object({
    kind: z.literal("browser"),
    sessionId: Id,
    workspaceId: Id.optional(),
    url: z.string().max(1024).optional(),
    name: z.string().max(120).optional(),
    note: z.string().max(240).optional(),
  }),
  z.object({
    kind: z.literal("computer"),
    sessionId: Id,
    workspaceId: Id.optional(),
    targetLabel: z.string().max(160).optional(),
    note: z.string().max(240).optional(),
  }),
]);
export type ContextRef = z.infer<typeof ContextRef>;

/** Reference-first handoff envelope preventing exponential prompt duplication across recursive depth. */
export const ContextBundle = z.object({
  objective: z.string().trim().min(1).max(4_000),
  background: z.string().max(8_000).default(""),
  decisions: z.array(z.string().max(500)).max(24).default([]),
  constraints: z.array(z.string().max(500)).max(24).default([]),
  acceptanceCriteria: z.array(z.string().max(500)).max(24).default([]),
  refs: z.array(ContextRef).max(48).default([]),
  expectedReportFormat: z.string().max(1_000).optional(),
});
export type ContextBundle = z.infer<typeof ContextBundle>;

export const MAX_BLOCKER_SUMMARY_CHARS = 1_000;
export const DEFAULT_MAX_DELEGATION_DEPTH = 32;
export const DEFAULT_MAX_COORDINATION_NODES = 128;
export const MAX_BLOCKER_TOOL_CHARS = 160;
export const MAX_BLOCKER_COMMAND_CHARS = 1_000;
export const MAX_BLOCKER_OPTIONS = 8;
export const MAX_BLOCKER_OPTION_CHARS = 200;

export const AssignmentBlockerDetail = z.object({
  kind: z.enum(["approval", "question", "gate", "failure"]),
  requestId: z.string().nullable().optional(),
  questionId: Id.nullable().optional(),
  summary: boundedString(MAX_BLOCKER_SUMMARY_CHARS),
  tool: boundedTrimmedNullableString(MAX_BLOCKER_TOOL_CHARS).optional(),
  command: boundedTrimmedNullableString(MAX_BLOCKER_COMMAND_CHARS).optional(),
  options: boundedStringArray(MAX_BLOCKER_OPTIONS, MAX_BLOCKER_OPTION_CHARS).optional(),
});
export type AssignmentBlockerDetail = z.infer<typeof AssignmentBlockerDetail>;

const BLOCKER_FALLBACK_SUMMARY: Record<AssignmentBlockerDetail["kind"], string> = {
  approval: "Awaiting permission approval",
  question: "Awaiting user answer",
  gate: "Awaiting gate approval",
  failure: "Task execution failed",
};

/**
 * Normalizes any AssignmentBlockerDetail into bounded display limits so overlong runtime titles,
 * commands, or option labels never violate read-model constraints or get persisted unclipped.
 */
export function normalizeAssignmentBlockerDetail(
  detail: AssignmentBlockerDetail | null | undefined,
): AssignmentBlockerDetail | null {
  if (!detail || typeof detail !== "object") return null;
  const kind: AssignmentBlockerDetail["kind"] =
    detail.kind === "approval" || detail.kind === "question" || detail.kind === "gate" || detail.kind === "failure"
      ? detail.kind
      : "approval";
  const rawSummary = typeof detail.summary === "string" ? detail.summary : "";
  const summary = trimAndClampText(rawSummary, MAX_BLOCKER_SUMMARY_CHARS) || BLOCKER_FALLBACK_SUMMARY[kind];
  const tool =
    detail.tool !== undefined
      ? typeof detail.tool === "string"
        ? trimAndClampText(detail.tool, MAX_BLOCKER_TOOL_CHARS) || null
        : null
      : undefined;
  const command =
    detail.command !== undefined
      ? typeof detail.command === "string"
        ? trimAndClampText(detail.command, MAX_BLOCKER_COMMAND_CHARS) || null
        : null
      : undefined;
  const options =
    detail.options !== undefined
      ? Array.isArray(detail.options)
        ? detail.options
            .map((opt) => {
              if (typeof opt === "string") return clampText(opt.trim(), MAX_BLOCKER_OPTION_CHARS);
              if (
                opt &&
                typeof opt === "object" &&
                "label" in opt &&
                typeof (opt as { label?: unknown }).label === "string"
              ) {
                return clampText((opt as { label: string }).label.trim(), MAX_BLOCKER_OPTION_CHARS);
              }
              return "";
            })
            .filter((opt) => opt.length > 0)
            .slice(0, MAX_BLOCKER_OPTIONS)
        : undefined
      : undefined;
  return {
    kind,
    ...(typeof detail.requestId === "string" ? { requestId: detail.requestId } : {}),
    ...(typeof detail.questionId === "string" ? { questionId: detail.questionId } : {}),
    summary,
    ...(tool !== undefined ? { tool } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(options !== undefined ? { options } : {}),
  };
}

export const WorktreeDeliverable = z.object({
  branch: z.string().nullable().default(null),
  headCommit: z.string().nullable().default(null),
  baseRef: z.string().nullable().default(null),
  commitsAhead: z.number().int().nonnegative().default(0),
  filesChanged: z.number().int().nonnegative().default(0),
  insertions: z.number().int().nonnegative().default(0),
  deletions: z.number().int().nonnegative().default(0),
  dirtyFilesCount: z.number().int().nonnegative().default(0),
  capturedAt: z.number().int(),
});
export type WorktreeDeliverable = z.infer<typeof WorktreeDeliverable>;

export const AssignmentRetryPolicy = z.object({
  maxRetries: z.number().int().min(0).max(10).default(0),
  fallbackExecutor: ExecutorId.nullable().optional(),
});
export type AssignmentRetryPolicy = z.infer<typeof AssignmentRetryPolicy>;

export const Assignment = z.object({
  id: Id,
  coordinationId: Id,
  suiteName: PackageSlug.nullable().default(null),
  suiteDigest: z.string().nullable().default(null),
  rootAgent: AgentRef,
  parentAssignmentId: Id.nullable(),
  fromAgent: AgentRef,
  /** Opted-in asynchronous delegation. Pending is consumed with parent turn admission. */
  parentWake: z.enum(["armed", "pending"]).optional(),
  /** Display provenance only, scoped by fromAgent.hostId and dataEpoch. */
  fromCompanionId: Id.optional(),
  toAgent: AgentRef.nullable(),
  targetHostId: Id,
  targetWorkspaceId: Id,
  originWorkspaceId: Id.nullable().optional(),
  scope: DelegationScope,
  depth: z.number().int().min(1),
  title: z.string().trim().min(1).max(160),
  profile: PackageSlug.nullable().default(null),
  archetype: RoleArchetype.nullable().optional(),
  executor: ExecutorId,
  model: z.string().nullable(),
  effort: z.string().nullable(),
  routingSource: RoutingSource.nullable().optional(),
  routingReason: z.string().nullable().optional(),
  heterogeneousWith: PackageSlug.nullable().optional(),
  degradedReason: z.string().nullable().optional(),
  fast: z.boolean().optional(),
  permissionMode: PermissionMode.optional(),
  dependsOn: z.array(Id).max(32).default([]),
  gate: z.enum(["auto", "human", "coordinator"]).default("auto"),
  /** True when held specifically for graph-level confirmation in confirm-graph mode (batch-released by `assignment.launchGraph`). */
  graphConfirmGate: z.boolean().optional(),
  timeoutSec: z.number().int().min(10).max(86_400).nullable().optional(),
  maxConcurrency: z.number().int().min(1).max(64).nullable().optional(),
  retryPolicy: AssignmentRetryPolicy.nullable().optional(),
  retryCount: z.number().int().nonnegative().optional(),
  deliverable: WorktreeDeliverable.nullable().optional(),
  context: ContextBundle,
  status: AssignmentStatus,
  runId: Id.nullable(),
  latestReportId: Id.nullable(),
  hasExplicitReport: z.boolean().default(false),
  dispatchCommandId: Id.nullable(),
  dispatchStarted: z.boolean().optional(),
  dispatchAuthority: z.object({ agentId: Id }).optional(),
  dispatchMentions: z.array(Mention).optional(),
  /** Deferred local worktree spec materialized lazily when the assignment actually launches (zero side effects while staged/pending). */
  pendingCreateWorktree: WorktreeInlineCreateSpec.nullable().optional(),
  remoteCreateWorktree: WorktreeInlineCreateSpec.nullable().optional(),
  remoteCancelPending: z.boolean().optional(),
  reason: z.string().nullable().default(null),
  blockerDetail: AssignmentBlockerDetail.nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  completedAt: z.number().int().nullable(),
});
export type Assignment = z.infer<typeof Assignment>;

export const ReportFinding = z.object({
  severity: z.enum(["info", "warn", "error", "blocker"]).default("info"),
  title: z.string().trim().min(1).max(200),
  detail: z.string().max(2_000),
  location: z.string().max(300).optional(),
});
export type ReportFinding = z.infer<typeof ReportFinding>;

export const ReportArtifact = z.object({
  kind: z.enum(["file", "diff", "commit", "branch", "command", "link"]),
  label: z.string().trim().min(1).max(160),
  ref: z.string().trim().min(1).max(512),
});
export type ReportArtifact = z.infer<typeof ReportArtifact>;

export const AgentReport = z.object({
  id: Id,
  coordinationId: Id.nullable(),
  assignmentId: Id.nullable(),
  agentId: Id,
  turnId: Id.nullable(),
  status: z.enum(["done", "partial", "blocked", "failed"]),
  summary: z.string().trim().min(1).max(8_000),
  findings: z.array(ReportFinding).max(50).default([]),
  artifacts: z.array(ReportArtifact).max(32).default([]),
  nextAction: z.string().max(1_000).nullable().default(null),
  deliverable: WorktreeDeliverable.nullable().optional(),
  createdAt: z.number().int(),
});
export type AgentReport = z.infer<typeof AgentReport>;

export function assignmentReportIds(assignment: Assignment): string[] {
  const ids = assignment.latestReportId ? [assignment.latestReportId] : [];
  for (const ref of assignment.context.refs) if (ref.kind === "report") ids.push(ref.reportId);
  return ids;
}

function compareReportOrder(a: AgentReport, b: AgentReport): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/** Keep explicit handoff references and the newest report in each independently visible group. */
export function projectAgentReports(
  reports: readonly AgentReport[],
  assignments: readonly Assignment[],
): AgentReport[] {
  const retained = new Set(assignments.flatMap(assignmentReportIds));
  const latest = new Map<string, AgentReport>();
  for (const report of reports) {
    const key = `${report.agentId}\0${report.coordinationId ?? ""}\0${report.assignmentId ?? ""}`;
    const prior = latest.get(key);
    if (!prior || compareReportOrder(report, prior) > 0) latest.set(key, report);
  }
  for (const report of latest.values()) retained.add(report.id);
  return reports.filter((r) => retained.has(r.id)).sort(compareReportOrder);
}

export const CrossAgentQuestion = z.object({
  id: Id,
  coordinationId: Id.nullable(),
  assignmentId: Id.nullable(),
  fromAgent: AgentRef,
  toAgent: AgentRef,
  question: z.string().trim().min(1).max(4_000),
  options: z.array(z.string().max(200)).max(8).default([]),
  blocking: z.boolean().default(true),
  status: z.enum(["open", "answered", "cancelled", "expired"]),
  reply: z.string().max(8_000).nullable().default(null),
  repliedBy: z.string().nullable().default(null),
  createdAt: z.number().int(),
  answeredAt: z.number().int().nullable().default(null),
});
export type CrossAgentQuestion = z.infer<typeof CrossAgentQuestion>;

export const GraphNodeSummary = z.object({
  id: Id,
  kind: z.enum(["agent", "assignment"]),
  assignmentId: Id.nullable(),
  agentId: Id.nullable(),
  hostId: Id,
  hostName: z.string().nullable(),
  workspaceId: Id,
  workspaceName: z.string().nullable(),
  branch: z.string().nullable(),
  title: z.string(),
  profile: z.string().nullable(),
  archetype: RoleArchetype.nullable().optional(),
  executor: ExecutorId,
  routingSource: RoutingSource.nullable().optional(),
  routingReason: z.string().nullable().optional(),
  heterogeneousWith: PackageSlug.nullable().optional(),
  degradedReason: z.string().nullable().optional(),
  depth: z.number().int().nonnegative(),
  scope: DelegationScope.nullable(),
  state: z.string(),
  attention: z.string().nullable(),
  blockerDetail: AssignmentBlockerDetail.nullable().optional(),
  gate: z.enum(["auto", "human", "coordinator"]).nullable(),
  /** True when this assignment is held for graph confirmation prior to launch. */
  graphConfirmGate: z.boolean().optional(),
  latestReportStatus: z.enum(["done", "partial", "blocked", "failed"]).nullable(),
  latestReportSummary: z.string().nullable(),
  deliverable: WorktreeDeliverable.nullable().optional(),
  elapsedMs: z.number().int().nonnegative().nullable(),
  offline: z.boolean().default(false),
});
export type GraphNodeSummary = z.infer<typeof GraphNodeSummary>;

export interface GraphTreeNode extends GraphNodeSummary {
  children: GraphTreeNode[];
}

export const GraphTreeNodeSchema: z.ZodType<GraphTreeNode> = GraphNodeSummary.extend({
  children: z.lazy(() => z.array(GraphTreeNodeSchema)),
});

export const GraphEdge = z.object({
  from: Id,
  to: Id,
  kind: z.enum(["delegates", "depends_on", "blocks"]),
});
export type GraphEdge = z.infer<typeof GraphEdge>;

export const GraphDag = z.object({
  coordinationId: Id,
  suiteName: PackageSlug.nullable(),
  orchestration: SuiteOrchestrationSpec.nullable(),
  nodes: z.array(GraphNodeSummary),
  edges: z.array(GraphEdge),
  criticalPathIds: z.array(Id),
  blockingNodeIds: z.array(Id),
  acceptanceGates: z.array(
    z.object({
      id: PackageSlug,
      description: z.string(),
      satisfied: z.boolean(),
      reason: z.string().nullable(),
    }),
  ),
  summary: z.object({
    total: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    running: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
  }),
});
export type GraphDag = z.infer<typeof GraphDag>;

export const GraphLineage = z.object({
  self: GraphNodeSummary,
  coordinationId: Id.nullable(),
  ancestors: z.array(GraphNodeSummary),
  siblings: z.array(GraphNodeSummary),
  descendants: z.array(GraphNodeSummary),
  assignment: Assignment.nullable(),
  openQuestions: z.array(CrossAgentQuestion),
});
export type GraphLineage = z.infer<typeof GraphLineage>;

export const GraphImpact = z.object({
  targetKind: z.enum(["agent", "workspace"]),
  targetId: Id,
  activeAgents: z.array(GraphNodeSummary),
  activeAssignments: z.array(Assignment),
  waitingDownstream: z.array(Assignment),
  openAttentionCount: z.number().int().nonnegative(),
  blockingRunIds: z.array(Id),
  enabledScheduleIds: z.array(Id),
  safeToArchive: z.boolean(),
});
export type GraphImpact = z.infer<typeof GraphImpact>;

export const AgentContextView = z.object({
  hostId: Id,
  hostName: z.string(),
  projectId: Id,
  projectName: z.string(),
  workspaceId: Id,
  workspaceName: z.string(),
  workspacePath: z.string(),
  branch: z.string().nullable(),
  repoKey: z.string().nullable(),
  agentId: Id,
  title: z.string(),
  executor: ExecutorId,
  model: z.string().nullable(),
  effort: z.string().nullable(),
  permissionMode: PermissionMode,
  state: z.string(),
  attention: z.string().nullable(),
  adoption: AgentAdoptionSummary.nullable(),
  access: AgentAccessSummary,
  assignment: Assignment.nullable(),
  latestReport: AgentReport.nullable(),
  parentAgentTitle: z.string().nullable().optional(),
});
export type AgentContextView = z.infer<typeof AgentContextView>;

export const ContextInstructionSourceKind = z.enum([
  "engine_system_prompt",
  "l0_guidance",
  "global_native_file",
  "workspace_file",
  "library_global",
  "library_workspace",
  "suite",
  "profile",
  "skill_catalog",
  "extra_instructions",
  "tool_schemas",
]);
export type ContextInstructionSourceKind = z.infer<typeof ContextInstructionSourceKind>;

export const ContextInstructionSource = z.object({
  kind: ContextInstructionSourceKind,
  label: z.string(),
  /** Workspace-relative path for click-to-open workspace files. */
  relPath: z.string().nullable().optional(),
  tokens: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  deduplicated: z.boolean().optional(),
  drifted: z.boolean().optional(),
  meta: z.string().nullable().optional(),
  /** Sanitized bounded excerpt for in-place L2 inspection drawer (never full raw prompt dumps). */
  preview: z.string().nullable().optional(),
  previewTruncated: z.boolean().optional(),
});
export type ContextInstructionSource = z.infer<typeof ContextInstructionSource>;

export const ContextMcpSummary = z.object({
  name: z.string(),
  transport: z.string(),
  routed: z.boolean(),
  health: z.enum(["ok", "auth", "error", "unknown"]),
  toolCount: z.number().int().nonnegative().nullable(),
  disabledToolCount: z.number().int().nonnegative(),
  /** Up to 24 active tool names reported by Host MCP health probe. */
  toolNames: z.array(z.string()).optional(),
});
export type ContextMcpSummary = z.infer<typeof ContextMcpSummary>;

export const ContextHookSummary = z.object({
  id: Id,
  name: z.string(),
  event: z.string(),
  matcher: z.string().nullable().optional(),
  approved: z.boolean(),
  description: z.string().nullable().optional(),
  commandPreview: z.string().nullable().optional(),
  timeout: z.number().int().positive().nullable().optional(),
});
export type ContextHookSummary = z.infer<typeof ContextHookSummary>;

export const ContextTurnPoint = z.object({
  turnId: Id,
  turnIndex: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  contextWindow: z.number().int().positive().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  compacted: z.boolean().optional(),
  switchedExecutor: z.string().nullable().optional(),
  recordedAt: z.number().int(),
});
export type ContextTurnPoint = z.infer<typeof ContextTurnPoint>;

export const ContextConsumerKind = z.enum([
  "tool_output",
  "file_mention",
  "attachment",
  "carried_context",
  "user_message",
  "assistant_message",
]);
export type ContextConsumerKind = z.infer<typeof ContextConsumerKind>;

export const ContextConsumerItem = z.object({
  kind: ContextConsumerKind,
  turnIndex: z.number().int().nonnegative(),
  itemId: Id.nullable(),
  label: z.string(),
  detail: z.string().nullable().optional(),
  relPath: z.string().nullable().optional(),
  estimatedTokens: z.number().int().nonnegative(),
  spilledBytes: z.number().int().nonnegative().optional(),
});
export type ContextConsumerItem = z.infer<typeof ContextConsumerItem>;

export const ContextCarriedEvent = z.object({
  itemId: Id,
  turnIndex: z.number().int().nonnegative(),
  kind: z.enum(["fork_carry", "executor_switch"]),
  status: z.enum(["pending", "injected", "skipped"]),
  fromExecutor: z.string().nullable().optional(),
  toExecutor: z.string().nullable().optional(),
  sourceAgentId: Id.nullable().optional(),
  sourceTitle: z.string().nullable().optional(),
  preset: z.string().nullable().optional(),
  estimatedTokens: z.number().int().nonnegative(),
});
export type ContextCarriedEvent = z.infer<typeof ContextCarriedEvent>;

/** On-demand L1 + L2 Agent context attribution & telemetry (`GET /api/agents/:id/context-detail`). */
export const AgentContextDetail = z.object({
  base: AgentContextView,
  capturedAt: z.number().int(),
  isBuiltInExecutor: z.boolean(),
  /** How Ramulus delivers system instructions/rules to this executor (e.g. built-in systemPrompt, native flag, ACP meta, prompt fallback). */
  instructionDelivery: z
    .enum(["builtin_system_prompt", "native_system_append", "native_config", "acp_meta", "prompt_fallback"])
    .optional(),
  snapshotAdoptedAt: z.number().int().nullable(),
  snapshotDrifted: z.boolean(),
  accounting: z.object({
    windowUsed: z.number().int().nonnegative(),
    contextWindow: z.number().int().positive().nullable(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative().nullable(),
    cacheHitRatio: z.number().min(0).max(1).nullable(),
    totalCostUsd: z.number().nonnegative().nullable(),
    turnCount: z.number().int().nonnegative(),
    compactionCount: z.number().int().nonnegative(),
    segments: z.object({
      instructionsTokens: z.number().int().nonnegative(),
      carriedContextTokens: z.number().int().nonnegative(),
      conversationTokens: z.number().int().nonnegative(),
      toolOutputsTokens: z.number().int().nonnegative(),
      externalRuntimeTokens: z.number().int().nonnegative(),
    }),
  }),
  instructionSources: z.array(ContextInstructionSource),
  capabilities: z.object({
    customSkills: z.array(
      z.object({
        name: z.string(),
        source: z.enum(["builtin", "bundled", "library", "workspace"]),
        version: z.string(),
        routed: z.boolean(),
        referenceCount: z.number().int().nonnegative(),
        description: z.string().nullable().optional(),
      }),
    ),
    builtinSkillsCount: z.number().int().nonnegative(),
    builtinSkillNames: z.array(z.string()),
    builtinSkillDetails: z
      .array(
        z.object({
          name: z.string(),
          description: z.string(),
          referenceCount: z.number().int().nonnegative(),
        }),
      )
      .optional(),
    builtinRouterEnabled: z.boolean(),
    mcpServers: z.array(ContextMcpSummary),
    mcpRouterEnabled: z.boolean(),
    hooks: z.array(ContextHookSummary),
  }),
  timeline: z.array(ContextTurnPoint),
  topConsumers: z.array(ContextConsumerItem),
  carriedEvents: z.array(ContextCarriedEvent),
});
export type AgentContextDetail = z.infer<typeof AgentContextDetail>;

export const AgentSearchHit = z.object({
  hostId: Id,
  hostName: z.string(),
  projectId: Id,
  projectName: z.string(),
  workspaceId: Id,
  workspaceName: z.string(),
  branch: z.string().nullable(),
  agentId: Id,
  title: z.string(),
  executor: ExecutorId,
  state: z.string(),
  attention: z.string().nullable(),
  profile: z.string().nullable(),
  assignmentId: Id.nullable(),
  matchedIn: z.array(z.enum(["title", "objective", "report", "branch", "message"])),
  excerpt: z.string().nullable(),
  archived: z.boolean().optional(),
  matchedTurnIndex: z.number().int().positive().nullable().optional(),
  updatedAt: z.number().int(),
});
export type AgentSearchHit = z.infer<typeof AgentSearchHit>;

export const CompositeProject = z.object({
  key: z.string(),
  name: z.string(),
  personal: z.boolean(),
  groupKey: z.string().nullable(),
  projectIds: z.array(Id),
  workspaceIds: z.array(Id),
  hostIds: z.array(Id),
});
export type CompositeProject = z.infer<typeof CompositeProject>;

export const SchedulingCandidate = z.object({
  hostId: Id,
  hostName: z.string(),
  local: z.boolean(),
  score: z.number(),
  availableHostSlots: z.number().int().nonnegative().nullable(),
  availableExecutorSlots: z.number().int().nonnegative().nullable(),
  executorStatus: z.string(),
  platform: z.object({ os: z.string(), arch: z.string(), tags: z.array(z.string()) }),
  reasons: z.array(z.string()),
});
export type SchedulingCandidate = z.infer<typeof SchedulingCandidate>;

export const SchedulingRecommendation = SchedulingCandidate.extend({
  candidates: z.array(SchedulingCandidate).optional(),
});
export type SchedulingRecommendation = z.infer<typeof SchedulingRecommendation>;

export interface DagNodeSpec {
  id: string;
  dependsOn: readonly string[];
}

/**
 * Pure Kahn/DFS cycle detector for DAG validation.
 * Returns the first detected cycle path (e.g. ["t1", "t2", "t1"]) or null when acyclic.
 */
export function detectDagCycles(nodes: readonly DagNodeSpec[]): string[] | null {
  const adj = new Map<string, readonly string[]>();
  for (const node of nodes) adj.set(node.id, node.dependsOn);
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    color.set(id, 1);
    stack.push(id);
    for (const dep of adj.get(id) ?? []) {
      if (!adj.has(dep)) continue;
      const c = color.get(dep) ?? 0;
      if (c === 1) {
        const idx = stack.indexOf(dep);
        return [...stack.slice(idx), dep];
      }
      if (c === 0) {
        const cycle = visit(dep);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    color.set(id, 2);
    return null;
  };

  for (const node of nodes) {
    if ((color.get(node.id) ?? 0) === 0) {
      const cycle = visit(node.id);
      if (cycle) return cycle;
    }
  }
  return null;
}

/** Computes topological longest-path (critical path) over an acyclic DAG of assignments. */
export function computeCriticalPath(
  nodes: readonly { id: string; dependsOn: readonly string[]; weight?: number }[],
): string[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const memo = new Map<string, { score: number; path: string[] }>();
  const visiting = new Set<string>();

  const best = (id: string): { score: number; path: string[] } => {
    const cached = memo.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return { score: 0, path: [] };
    const node = byId.get(id);
    if (!node) return { score: 0, path: [] };
    visiting.add(id);
    let bestPred: { score: number; path: string[] } = { score: 0, path: [] };
    for (const dep of node.dependsOn) {
      if (!byId.has(dep)) continue;
      const cand = best(dep);
      if (cand.score > bestPred.score) bestPred = cand;
    }
    visiting.delete(id);
    const result = { score: bestPred.score + (node.weight ?? 1), path: [...bestPred.path, id] };
    memo.set(id, result);
    return result;
  };

  let overall: { score: number; path: string[] } = { score: 0, path: [] };
  for (const node of nodes) {
    const cand = best(node.id);
    if (cand.score > overall.score) overall = cand;
  }
  return overall.path;
}

/** Formats a compact, reference-first assignment prompt header injected on a worker's first turn. */
export function formatAssignmentPrompt(options: {
  assignmentId: string;
  coordinationId: string;
  fromAgentId: string;
  depth: number;
  profile: string | null;
  suiteName: string | null;
  permissionMode?: PermissionMode | null | undefined;
  context: ContextBundle;
}): string {
  const lines: string[] = [
    `[Ramulus Assignment · id=${options.assignmentId} · coordination=${options.coordinationId} · from=${options.fromAgentId} · depth=${options.depth}${options.profile ? ` · profile=${options.profile}` : ""}${options.suiteName ? ` · suite=${options.suiteName}` : ""}]`,
    `Objective: ${options.context.objective}`,
  ];
  if (options.context.background.trim()) {
    lines.push(`Background: ${options.context.background.trim()}`);
  }
  if (options.context.decisions.length) {
    lines.push(`Prior Decisions:\n${options.context.decisions.map((d) => `- ${d}`).join("\n")}`);
  }
  if (options.context.constraints.length) {
    lines.push(`Constraints:\n${options.context.constraints.map((c) => `- ${c}`).join("\n")}`);
  }
  if (options.context.acceptanceCriteria.length) {
    lines.push(`Acceptance Criteria:\n${options.context.acceptanceCriteria.map((a) => `- ${a}`).join("\n")}`);
  }
  if (options.context.refs.length) {
    const refLines = options.context.refs.map((r) => {
      switch (r.kind) {
        case "file":
          return `- file: ${r.path}${r.lines ? `#L${r.lines[0]}-L${r.lines[1]}` : ""} (ws=${r.workspaceId})${r.note ? ` — ${r.note}` : ""}`;
        case "commit":
          return `- commit: ${r.rev} (repo=${r.repoKey})${r.note ? ` — ${r.note}` : ""}`;
        case "diff":
          return `- diff: ${r.baseWorkspaceId}..${r.targetWorkspaceId}${r.paths?.length ? ` [${r.paths.join(", ")}]` : ""}`;
        case "report": {
          const wtParts = [
            r.branch ? r.branch : "",
            r.workspacePath ? `@ ${r.workspacePath}` : "",
            r.deliverableNote ? `· ${r.deliverableNote}` : "",
          ].filter(Boolean);
          const wtNote = wtParts.length > 0 ? ` [worktree ${wtParts.join(" ")}]` : "";
          if (r.summary?.trim()) {
            return `- upstream report${r.status ? ` (${r.status})` : ""}: ${r.summary.trim()}${wtNote} (full details: \`"$RAMULUS_CLI_BIN" agent reports --report ${r.reportId} --json\`)`;
          }
          return `- upstream report: assignment=${r.assignmentId} report=${r.reportId}${wtNote} (inspect via \`"$RAMULUS_CLI_BIN" agent reports --report ${r.reportId} --json\`)`;
        }
        case "agent":
          return `- agent: ${r.agentRef.agentId} (host=${r.agentRef.hostId}) — ${r.summary}`;
        case "artifact":
          return `- artifact: ${r.label} (${r.uriOrPath})`;
        case "spec": {
          const id = r.specId ?? r.changeId ?? r.sourceId ?? "";
          return `- spec: ${r.relPath}${r.section ? `#${r.section}` : ""}${id ? ` (spec=${id})` : ""} — read via \`"$RAMULUS_CLI_BIN" spec read ${id || "<specId>"} ${r.relPath} --json\`${r.note ? ` — ${r.note}` : ""}`;
        }
        case "terminal":
          return `- terminal: ${r.name ?? r.terminalId} (id=${r.terminalId}${r.workspaceId ? `, ws=${r.workspaceId}` : ""}) — inspect via \`"$RAMULUS_CLI_BIN" terminal read ${r.terminalId} --tail 120 --strip-ansi --json\`${r.note ? ` — ${r.note}` : ""}`;
        case "browser":
          return `- browser: ${r.name ?? r.url ?? r.sessionId} (id=${r.sessionId}${r.url ? `, url=${r.url}` : ""}) — inspect via \`"$RAMULUS_CLI_BIN" browser snapshot ${r.sessionId} --json\`${r.note ? ` — ${r.note}` : ""}`;
        case "computer":
          return `- computer: ${r.targetLabel ?? r.sessionId} (id=${r.sessionId}) — inspect via \`"$RAMULUS_CLI_BIN" computer inspect ${r.sessionId} --screenshot none --json\`${r.note ? ` — ${r.note}` : ""}`;
        default: {
          const exhaustive: never = r;
          return exhaustive;
        }
      }
    });
    lines.push(`References (read on demand):\n${refLines.join("\n")}`);
  }
  if (options.context.expectedReportFormat) {
    lines.push(`Expected Report Format: ${options.context.expectedReportFormat}`);
  }
  lines.push(
    options.permissionMode === "read-only"
      ? `Execute directly with read-only tools (skip SKILL.md/--help; do not write plan files or call ExitPlanMode). End your reply with \`\`\`ramulus-report\n{"status":"done","summary":"..."}\n\`\`\` (fastest, zero extra shell turn) or run \`"$RAMULUS_CLI_BIN" agent report --status <done|partial|blocked|failed> --summary "<result>" --json\`.`
      : `Execute directly with native tools (skip SKILL.md/--help). End your final reply with \`\`\`ramulus-report\n{"status":"done","summary":"..."}\n\`\`\` (fastest, zero extra shell turn) or run \`"$RAMULUS_CLI_BIN" agent report --status <done|partial|blocked|failed> --summary "<result>" --json\`.`,
  );
  return lines.join("\n\n");
}

const InlineReportStatus = z.enum(["done", "partial", "blocked", "failed"]);

function normalizeInlineReportStatus(raw: unknown): AgentReport["status"] | null {
  if (raw === undefined || raw === null) return "done";
  const direct = InlineReportStatus.safeParse(raw);
  if (direct.success) return direct.data;
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "completed" || lower === "complete" || lower === "ok" || lower === "success" || lower === "passed") {
    return "done";
  }
  if (lower === "error" || lower === "fail" || lower === "failure") {
    return "failed";
  }
  return null;
}

export interface InlineRamulusReport {
  status: AgentReport["status"];
  summary: string;
  findings: ReportFinding[];
  artifacts: ReportArtifact[];
  nextAction: string | null;
}

const INLINE_RAMULUS_REPORT_RE = /```ramulus-report[ \t]*\r?\n([\s\S]*?)```/gi;

/**
 * Extracts the last valid fenced ```ramulus-report JSON block from a worker's reply text.
 * Enables any delegated worker (read-only or full-capability) to emit a structured
 * AgentReport in its final turn with zero extra shell calls or LLM round-trips.
 */
export function extractInlineRamulusReport(text: string): InlineRamulusReport | null {
  if (!text) return null;
  let lastValid: InlineRamulusReport | null = null;
  INLINE_RAMULUS_REPORT_RE.lastIndex = 0;
  let match: RegExpExecArray | null = INLINE_RAMULUS_REPORT_RE.exec(text);
  while (match !== null) {
    const rawJson = match[1]?.trim();
    if (rawJson) {
      try {
        const parsed = JSON.parse(rawJson) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const status = normalizeInlineReportStatus(parsed.status);
          const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
          if (status && summary) {
            const findings: ReportFinding[] = [];
            if (Array.isArray(parsed.findings)) {
              for (const f of parsed.findings) {
                if (typeof f === "string" && f.trim()) {
                  findings.push({ severity: "info", title: f.trim().slice(0, 200), detail: "" });
                  continue;
                }
                const res = ReportFinding.safeParse(f);
                if (res.success) findings.push(res.data);
              }
            }
            const artifacts: ReportArtifact[] = [];
            if (Array.isArray(parsed.artifacts)) {
              for (const a of parsed.artifacts) {
                if (typeof a === "string" && a.trim()) {
                  const ref = a.trim().slice(0, 512);
                  artifacts.push({ kind: "file", label: ref.slice(0, 160), ref });
                  continue;
                }
                const res = ReportArtifact.safeParse(a);
                if (res.success) artifacts.push(res.data);
              }
            }
            const nextAction =
              typeof parsed.nextAction === "string" && parsed.nextAction.trim() ? parsed.nextAction.trim() : null;
            lastValid = {
              status,
              summary: summary.slice(0, 4000),
              findings,
              artifacts,
              nextAction,
            };
          }
        }
      } catch {
        // Ignore malformed inline JSON blocks; keep searching later blocks.
      }
    }
    match = INLINE_RAMULUS_REPORT_RE.exec(text);
  }
  return lastValid;
}
