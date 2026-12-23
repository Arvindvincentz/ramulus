// Conversation records persisted by the Host and projected into the Workbench thread.
import { z } from "zod";
import {
  AgentErrorCode,
  AttachmentRef,
  FileDiff,
  Location,
  Mention,
  NestedToolCall,
  PermissionOption,
  PlanEntry,
  QuestionMode,
  QuestionSkipPolicy,
  QuestionSpec,
  ToolKind,
} from "./agent-protocol.ts";
import { ApprovalRiskView } from "./approval.ts";
import { TurnInterruptionKind, TurnOrigin } from "./auto-resume.ts";
import { ComputerHandoffState, ComputerSessionState } from "./computer.ts";
import { RoutingSource } from "./library-ops.ts";
import {
  CarriedContextBundle,
  ExecutorId,
  ExecutorSwitchMeta,
  ForkFallbackReason,
  ForkMode,
  Id,
  NativeRef,
  RuntimeModel,
  TurnUsage,
} from "./model.ts";
import { AssignmentStatus, ReportArtifact, ReportFinding, WorktreeDeliverable } from "./orchestration.ts";
import { DelegationScope, PackageSlug } from "./skills.ts";
import { RoleArchetype } from "./skills-meta.ts";
import { WorktreeOperationKind, WorktreeOperationStatus } from "./worktree.ts";

export const TurnStatus = z.enum(["running", "completed", "failed", "interrupted", "unknown"]);
export type TurnStatus = z.infer<typeof TurnStatus>;

export const TurnRetryNotice = z.object({
  message: z.string(),
  code: AgentErrorCode.nullable().optional(),
  attempt: z.number().int().positive().nullable().optional(),
  maxAttempts: z.number().int().positive().nullable().optional(),
  retryDelayMs: z.number().int().nonnegative().nullable().optional(),
  at: z.number(),
});
export type TurnRetryNotice = z.infer<typeof TurnRetryNotice>;

export const Turn = z.object({
  id: Id,
  agentId: Id,
  /** 1-based position within the Agent's conversation. */
  index: z.number().int(),
  status: TurnStatus,
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  message: z.string().nullable(),
  /** Live transient retry notice while the Agent is retrying a failed upstream request. */
  retryNotice: TurnRetryNotice.nullable().optional(),
  /** Latest token and context-window usage reported during this turn. */
  usage: TurnUsage.nullable().optional(),
  /** Executor that ran this turn (preserved across mid-conversation executor switches). */
  executor: ExecutorId.nullable().optional(),
  runtimeModel: RuntimeModel.optional(),
  /** Model configured/reported for this turn. */
  model: z.string().nullable().optional(),
  /** Native turn identifier captured from the runtime (e.g. Codex `turn.id`, Claude `assistant.uuid`). */
  nativeTurnId: z.string().nullable().optional(),
  /** Native message entry identifier captured from the runtime (e.g. Pi user `entryId`). */
  nativeEntryId: z.string().nullable().optional(),
  /** Exact reason this turn was interrupted or became unknown (separates user stop from disconnect/restart). */
  interruptionKind: TurnInterruptionKind.nullable().optional(),
  /** True when one or more tool calls were still running at interruption time. */
  interruptedWithOpenTool: z.boolean().optional(),
  /** Tool titles/names that were still running when interrupted, for recovery guardrails. */
  interruptedToolNames: z.array(z.string()).optional(),
  /** True when the turn was paused awaiting human permission approval or question answer at interruption time. */
  interruptedWaitingForHuman: z.boolean().optional(),
  /**
   * False when this turn ended before its prompt was delivered to the native Agent session
   * (e.g. stopped while booting/resuming, failed before dispatch, or aborted pre-wire).
   */
  nativeDispatched: z.boolean().optional(),
  /** Provenance of how this turn was submitted (`auto_resume` distinguishes automatic recovery turns). */
  origin: TurnOrigin.optional(),
  /** Root interrupted Turn ID that triggered this automatic resume chain, when `origin === "auto_resume"`. */
  autoResumeOfTurnId: Id.nullable().optional(),
  /** 1-based attempt number within the automatic resume chain anchored at `autoResumeOfTurnId`. */
  autoResumeAttempt: z.number().int().positive().nullable().optional(),
});
export type Turn = z.infer<typeof Turn>;

const base = {
  id: Id,
  agentId: Id,
  turnId: Id,
  /** Order within the turn. */
  order: z.number().int(),
  createdAt: z.number(),
};

export const RequestStatus = z.enum(["pending", "answered", "cancelled", "expired"]);
export type RequestStatus = z.infer<typeof RequestStatus>;

export const ErrorRecoveryAction = z.enum([
  "reauth",
  "reset_session",
  "compact",
  "switch_model",
  "billing",
  "open_library",
]);
export type ErrorRecoveryAction = z.infer<typeof ErrorRecoveryAction>;

export const Item = z.discriminatedUnion("kind", [
  z.object({
    ...base,
    kind: z.literal("user_message"),
    /** This Live input requires fresh consent and may not be automatically replayed. */
    computerLiveInput: z.literal(true).optional(),
    text: z.string(),
    mentions: z.array(Mention),
    attachments: z.array(AttachmentRef).optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("follow_up"),
    /** Host-generated notifications can be coalesced until the operator edits the message. */
    delegationUpdates: z
      .array(z.object({ assignmentId: Id, status: AssignmentStatus, reportId: Id.nullable() }))
      .optional(),
    /** Optional queue action kind; defaults to ordinary user message when omitted. */
    action: z.enum(["message", "compact"]).optional(),
    text: z.string(),
    mentions: z.array(Mention),
    attachments: z.array(AttachmentRef).optional(),
    position: z.number().int().nonnegative(),
    revision: z.number().int().nonnegative(),
    status: z.enum(["pending", "admitted", "withdrawn"]),
    /** A null value holds a pending entry until an operator continues the queue. */
    afterTurnId: Id.nullable(),
    admittedTurnId: Id.nullable(),
  }),
  z.object({
    ...base,
    kind: z.literal("agent_message"),
    /** Host-checked Live user item preceding this native message in the same turn. */
    computerLiveInputId: Id.optional(),
    text: z.string(),
    streaming: z.boolean(),
    subagentId: z.string().nullable().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("reasoning"),
    text: z.string(),
    streaming: z.boolean(),
    subagentId: z.string().nullable().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("tool_call"),
    callId: z.string(),
    toolKind: ToolKind,
    title: z.string(),
    input: z.unknown(),
    output: z.string(),
    status: z.enum(["running", "completed", "failed"]),
    exitCode: z.number().int().nullable(),
    locations: z.array(Location),
    diffs: z.array(FileDiff),
    nestedCalls: z.array(NestedToolCall).optional(),
    completedAt: z.number().nullable().optional(),
    outputTruncated: z.boolean().optional(),
    outputTotalBytes: z.number().int().nonnegative().optional(),
    /** True when bulky input/output/diffs were omitted from a compact read; hydrate full item on expand. */
    detailOmitted: z.boolean().optional(),
    subagentId: z.string().nullable().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("subagent"),
    subagentId: z.string(),
    parentToolCallId: z.string().nullable(),
    /** Projected Ramulus child Agent ID holding this native subagent's full conversation stream. */
    childAgentId: Id.nullable().optional(),
    title: z.string(),
    role: z.string().nullable().optional(),
    model: z.string().nullable().optional(),
    background: z.boolean().optional(),
    status: z.enum(["running", "completed", "failed", "interrupted"]),
    summary: z.string().nullable(),
  }),
  z.object({ ...base, kind: z.literal("plan"), entries: z.array(PlanEntry) }),
  z.object({
    ...base,
    kind: z.literal("permission_request"),
    requestId: z.string(),
    toolCallId: z.string().nullable(),
    title: z.string(),
    detail: z.string().nullable(),
    riskView: ApprovalRiskView.nullable().optional(),
    options: z.array(PermissionOption),
    status: RequestStatus,
    /** Selected option ID matching `options[].id`. */
    decisionId: z.string().nullable().optional(),
    /** Selected human-readable label for display fallback. */
    decision: z.string().nullable(),
    decidedAt: z.number().nullable(),
  }),
  z.object({
    ...base,
    kind: z.literal("question"),
    requestId: z.string(),
    questions: z.array(QuestionSpec),
    mode: QuestionMode.optional(),
    skipPolicy: QuestionSkipPolicy.optional(),
    /** User-initiated skip, distinguished from a native withdrawal on the existing cancelled status. */
    skipped: z.literal(true).optional(),
    /** Message replies must stay in the native session that asked the question. */
    replyTo: NativeRef.optional(),
    /** A steer is reserved until its native acknowledgement. Never replay an unconfirmed delivery. */
    replyPending: z.boolean().optional(),
    status: RequestStatus,
    answers: z.record(z.string(), z.array(z.string())).nullable(),
  }),
  z.object({
    ...base,
    kind: z.literal("error"),
    code: z.string(),
    message: z.string(),
    retryable: z.boolean(),
    recoveryAction: ErrorRecoveryAction.nullable().optional(),
    detail: z.string().nullable().optional(),
    nativeCode: z.string().nullable().optional(),
    retryAfterSec: z.number().int().nonnegative().nullable().optional(),
  }),
  z.object({ ...base, kind: z.literal("note"), text: z.string() }),
  z.object({
    ...base,
    kind: z.literal("delegation"),
    assignmentId: Id,
    coordinationId: Id,
    targetAgentId: Id.nullable(),
    targetWorkspaceId: Id,
    targetHostId: Id,
    scope: DelegationScope,
    title: z.string(),
    profile: z.string().nullable(),
    archetype: RoleArchetype.nullable().optional(),
    executor: z.string(),
    model: z.string().nullable().optional(),
    effort: z.string().nullable().optional(),
    routingSource: RoutingSource.nullable().optional(),
    routingReason: z.string().nullable().optional(),
    heterogeneousWith: PackageSlug.nullable().optional(),
    degradedReason: z.string().nullable().optional(),
    status: AssignmentStatus,
    branch: z.string().nullable().optional(),
    hostName: z.string().nullable().optional(),
    deliverable: WorktreeDeliverable.nullable().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("agent_report"),
    reportId: Id,
    assignmentId: Id.nullable(),
    status: z.enum(["done", "partial", "blocked", "failed"]),
    summary: z.string(),
    findings: z.array(ReportFinding),
    artifacts: z.array(ReportArtifact),
    nextAction: z.string().nullable(),
    deliverable: WorktreeDeliverable.nullable().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("cross_question"),
    questionId: Id,
    coordinationId: Id.nullable(),
    fromAgentId: Id,
    toAgentId: Id,
    question: z.string(),
    options: z.array(z.string()),
    status: z.enum(["open", "answered", "cancelled", "expired"]),
    reply: z.string().nullable(),
  }),
  z.object({
    ...base,
    kind: z.literal("worktree_op"),
    operationId: Id,
    opKind: WorktreeOperationKind,
    branch: z.string().nullable(),
    sourceWorkspaceId: Id.nullable(),
    targetWorkspaceId: Id.nullable(),
    targetPath: z.string(),
    status: WorktreeOperationStatus,
    conflictedFiles: z.array(z.string()).default([]),
    message: z.string().nullable(),
    targetAgentId: Id.nullable().optional(),
    prUrl: z.string().nullable().optional(),
    prNumber: z.number().int().positive().nullable().optional(),
    carryChanges: z.enum(["none", "copy", "move"]).nullable().optional(),
    bootstrapStatus: z
      .enum(["pending", "running", "needs_trust", "completed", "failed", "skipped"])
      .nullable()
      .optional(),
    copiedFiles: z.array(z.string()).optional(),
    bootstrapTerminalId: Id.nullable().optional(),
    bootstrapCommand: z.string().nullable().optional(),
    bootstrapChecksum: z.string().nullable().optional(),
    sourceCommandId: Id.nullable().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("computer_activity"),
    sessionId: Id,
    targetLabel: z.string(),
    appName: z.string().nullable(),
    actionCount: z.number().int().nonnegative(),
    lastAction: z.string(),
    status: ComputerSessionState,
    handoff: ComputerHandoffState.nullable().optional(),
    previewAttachmentId: Id.nullable().optional(),
    recordingAttachmentId: Id.nullable().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("fork_marker"),
    sourceAgentId: Id,
    sourceTitle: z.string(),
    sourceTurnIndex: z.number().int().nonnegative().nullable(),
    forkMode: ForkMode,
    deferred: z.boolean().optional(),
    reason: ForkFallbackReason.nullable().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("carried_context"),
    bundle: CarriedContextBundle,
    reason: ForkFallbackReason.nullable().optional(),
    deliveryStatus: z.enum(["pending", "injected", "skipped"]),
    injectedTurnId: Id.nullable(),
    /** When true on a pending switch card, the next turn will skip injecting the carried context envelope. */
    skipContext: z.boolean().optional(),
    /** Present for in-place mid-conversation executor switch handoffs. */
    switchMeta: ExecutorSwitchMeta.nullable().optional(),
  }),
]);
export type Item = z.infer<typeof Item>;
export type ItemKind = Item["kind"];
export type ItemOf<K extends ItemKind> = Extract<Item, { kind: K }>;

/** Build the same masked history on the Host and on clients that receive the receipt before the event. */
export function projectQuestionAnswer(
  item: ItemOf<"question">,
  answers: ItemOf<"question">["answers"],
): ItemOf<"question"> {
  const { replyPending: _, ...question } = item;
  if (answers === null) return { ...question, status: "cancelled", skipped: true, answers: null };
  const stored = new Map<string, string[]>();
  for (const { id, fieldKind } of item.questions) {
    if (!Object.hasOwn(answers, id)) continue;
    const values = answers[id] ?? [];
    if (fieldKind === "secret" && values.length) stored.set(id, ["••••••"]);
    else if (!stored.has(id)) stored.set(id, [...values]);
  }
  return { ...question, status: "answered", answers: Object.fromEntries(stored) };
}

export function pendingFollowUps(items: readonly Item[]): ItemOf<"follow_up">[] {
  return items
    .filter((item): item is ItemOf<"follow_up"> => item.kind === "follow_up" && item.status === "pending")
    .sort((a, b) => a.position - b.position);
}
