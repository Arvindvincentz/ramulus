// Layered, convergent fault-tolerant decoding for Host read-model payloads (Snapshot, HostEvent, Conversation).
// Isolates malformed optional/collection records instead of rejecting an entire snapshot or dropping SSE.
import { z } from "zod";
import { AccountPool, AgentProfile, ExecutorBinding, HostCredential } from "./accounts.ts";
import { HostCapacitySnapshot, PeerHostSummary } from "./agent-access.ts";
import { ExecutorInfo } from "./agent-protocol.ts";
import { AutoResumeSettings } from "./auto-resume.ts";
import { BrowserSession } from "./browser.ts";
import { CompanionPendingPermission, CompanionSummary, HostCompanionDefaults } from "./companion.ts";
import { ComputerSession, ComputerSettings } from "./computer.ts";
import {
  AgentPendingPreview,
  type Conversation,
  HostEvent,
  type Snapshot,
  TerminalInfo,
  UserPreferencesDocument,
} from "./events.ts";
import { Item, Turn } from "./items.ts";
import { KnowledgeSource, SpecChange } from "./knowledge.ts";
import { LibraryEntry } from "./library.ts";
import { LibrarySettings } from "./library-ops.ts";
import { Agent, Host, Id, Project, Workspace } from "./model.ts";
import { NotificationRecord } from "./notifications.ts";
import { AgentReport, Assignment, CrossAgentQuestion } from "./orchestration.ts";
import { HostPermissionSettings } from "./permission-settings.ts";
import { Schedule, WorkRun } from "./scheduling.ts";
import { clampText } from "./text-bounds.ts";
import { WorktreeOperation } from "./worktree.ts";
import { HostWorktreeDiscoverySettings } from "./worktree-discovery.ts";

export type ProtocolDecodeScope = "snapshot" | "event" | "conversation" | "response";

export type ProtocolDecodeAction =
  | "sanitized"
  | "quarantined_record"
  | "dropped_slice"
  | "skipped_event"
  | "fatal_core";

export interface ProtocolDecodeIssue {
  scope: ProtocolDecodeScope;
  slice: string;
  recordId: string | null;
  path: string;
  code: string;
  message: string;
  action: ProtocolDecodeAction;
  observedAt: number;
}

const MAX_ISSUES_PER_DECODE = 24;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatIssuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) return "(root)";
  let out = "";
  for (const part of path) {
    if (typeof part === "number") {
      out += `[${part}]`;
    } else {
      const segment = String(part);
      out += out ? `.${segment}` : segment;
    }
  }
  return out;
}

function extractRecordId(raw: unknown): string | null {
  if (!isRecord(raw)) return null;
  for (const key of ["id", "companionId", "hostId", "requestId", "targetId", "workId", "agentId", "turnId"]) {
    const val = raw[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return clampText(val.trim(), 96);
    }
  }
  return null;
}

/** Formats a ZodError into a concise, single-line summary without raw multiline JSON dumps. */
export function formatZodErrorConcise(error: z.ZodError, maxIssues = 3): string {
  const parts = error.issues.slice(0, maxIssues).map((issue) => {
    const path = formatIssuePath(issue.path);
    const msg = clampText(issue.message || issue.code || "invalid value", 160);
    return path === "(root)" ? msg : `${path}: ${msg}`;
  });
  const suffix = error.issues.length > maxIssues ? ` (+${error.issues.length - maxIssues} more)` : "";
  return clampText(`${parts.join("; ")}${suffix}`, 360);
}

/** Extracts structured ProtocolDecodeIssue records from a ZodError. */
export function zodErrorToDecodeIssues(
  error: z.ZodError,
  options: {
    scope: ProtocolDecodeScope;
    slice: string;
    recordId?: string | null;
    action: ProtocolDecodeAction;
    now?: number;
  },
): ProtocolDecodeIssue[] {
  const observedAt = options.now ?? Date.now();
  const first = error.issues[0];
  if (!first) {
    return [
      {
        scope: options.scope,
        slice: options.slice,
        recordId: options.recordId ?? null,
        path: "(root)",
        code: "invalid_value",
        message: "Malformed payload",
        action: options.action,
        observedAt,
      },
    ];
  }
  return [
    {
      scope: options.scope,
      slice: options.slice,
      recordId: options.recordId ?? null,
      path: formatIssuePath(first.path),
      code: first.code,
      message: formatZodErrorConcise(error, 2),
      action: options.action,
      observedAt,
    },
  ];
}

function pushIssues(target: ProtocolDecodeIssue[], additions: readonly ProtocolDecodeIssue[]): void {
  for (const item of additions) {
    if (target.length >= MAX_ISSUES_PER_DECODE) break;
    target.push(item);
  }
}

const SNAPSHOT_ARRAY_SCHEMAS = {
  executors: z.array(ExecutorInfo),
  projects: z.array(Project),
  workspaces: z.array(Workspace),
  agents: z.array(Agent),
  library: z.array(LibraryEntry),
  schedules: z.array(Schedule),
  runs: z.array(WorkRun),
  companions: z.array(CompanionSummary),
  companionPermissions: z.array(CompanionPendingPermission),
  assignments: z.array(Assignment),
  reports: z.array(AgentReport),
  crossQuestions: z.array(CrossAgentQuestion),
  worktreeOps: z.array(WorktreeOperation),
  peerHosts: z.array(PeerHostSummary),
  computerSessions: z.array(ComputerSession),
  terminals: z.array(TerminalInfo),
  browserSessions: z.array(BrowserSession),
  vaultCredentials: z.array(HostCredential),
  agentProfiles: z.array(AgentProfile),
  executorBindings: z.array(ExecutorBinding),
  accountPools: z.array(AccountPool),
  knowledgeSources: z.array(KnowledgeSource),
  specChanges: z.array(SpecChange),
  notifications: z.array(NotificationRecord),
  turns: z.array(Turn),
  items: z.array(Item),
};

const SNAPSHOT_SEQ_SCHEMA = z.number().int();
const SNAPSHOT_ARCHIVED_TOTAL_SCHEMA = z.number().int().nonnegative();
const SNAPSHOT_PRIMARY_COMPANION_SCHEMA = Id.nullable();
const SNAPSHOT_REPORT_PROJECTION_SCHEMA = z.enum(["latest", "all"]);
const SNAPSHOT_USER_PREFS_SCHEMA = UserPreferencesDocument.nullable();
const CONV_BOOL_SCHEMA = z.boolean();
const CONV_TURN_INDEX_SCHEMA = z.number().int().nullable();

interface ArraySliceOptions<T> {
  scope: ProtocolDecodeScope;
  slice: string;
  schema: z.ZodType<T>;
  arraySchema?: z.ZodType<T[]>;
  raw: unknown;
  required: boolean;
  issues: ProtocolDecodeIssue[];
  now: number;
  salvage?: (item: Record<string, unknown>) => { candidate: Record<string, unknown>; path: string } | null;
}

function decodeArraySlice<T>(options: ArraySliceOptions<T>): T[] | undefined {
  const { scope, slice, schema, raw, required, issues, now, salvage } = options;
  if (raw === undefined) {
    if (!required) return undefined;
    pushIssues(issues, [
      {
        scope,
        slice,
        recordId: null,
        path: slice,
        code: "invalid_type",
        message: `Missing required collection "${slice}"`,
        action: "dropped_slice",
        observedAt: now,
      },
    ]);
    return [];
  }
  if (!Array.isArray(raw)) {
    pushIssues(issues, [
      {
        scope,
        slice,
        recordId: null,
        path: slice,
        code: "invalid_type",
        message: `Expected array for "${slice}"`,
        action: "dropped_slice",
        observedAt: now,
      },
    ]);
    return required ? [] : undefined;
  }

  const listSchema = options.arraySchema ?? z.array(schema);
  const whole = listSchema.safeParse(raw);
  if (whole.success) return whole.data;

  // Targeted repair path: when only a subset of elements failed, validate/salvage just those indices
  // and batch-parse the cleaned array once instead of running per-item safeParse over hundreds of valid rows.
  const badIndices = new Set<number>();
  for (const issue of whole.error.issues) {
    const idx = issue.path[0];
    if (typeof idx === "number" && Number.isInteger(idx) && idx >= 0 && idx < raw.length) {
      badIndices.add(idx);
    }
  }
  if (badIndices.size > 0 && badIndices.size < raw.length) {
    const repaired: unknown[] = [];
    const repairedIssues: ProtocolDecodeIssue[] = [];
    for (let i = 0; i < raw.length; i++) {
      const item = raw[i];
      if (!badIndices.has(i)) {
        repaired.push(item);
        continue;
      }
      const parsed = schema.safeParse(item);
      if (parsed.success) {
        repaired.push(parsed.data);
        continue;
      }
      const recordId = extractRecordId(item);
      if (salvage && isRecord(item)) {
        const attempt = salvage(item);
        if (attempt) {
          const salvaged = schema.safeParse(attempt.candidate);
          if (salvaged.success) {
            repaired.push(salvaged.data);
            pushIssues(repairedIssues, [
              {
                scope,
                slice,
                recordId,
                path: attempt.path,
                code: parsed.error.issues[0]?.code ?? "invalid_value",
                message: formatZodErrorConcise(parsed.error, 2),
                action: "sanitized",
                observedAt: now,
              },
            ]);
            continue;
          }
        }
      }
      pushIssues(
        repairedIssues,
        zodErrorToDecodeIssues(parsed.error, {
          scope,
          slice,
          recordId,
          action: "quarantined_record",
          now,
        }),
      );
    }
    const batchRepaired = listSchema.safeParse(repaired);
    if (batchRepaired.success) {
      pushIssues(issues, repairedIssues);
      return batchRepaired.data;
    }
  }

  const valid: T[] = [];
  for (const item of raw) {
    const parsed = schema.safeParse(item);
    if (parsed.success) {
      valid.push(parsed.data);
      continue;
    }
    const recordId = extractRecordId(item);
    if (salvage && isRecord(item)) {
      const attempt = salvage(item);
      if (attempt) {
        const salvaged = schema.safeParse(attempt.candidate);
        if (salvaged.success) {
          valid.push(salvaged.data);
          pushIssues(issues, [
            {
              scope,
              slice,
              recordId,
              path: attempt.path,
              code: parsed.error.issues[0]?.code ?? "invalid_value",
              message: formatZodErrorConcise(parsed.error, 2),
              action: "sanitized",
              observedAt: now,
            },
          ]);
          continue;
        }
      }
    }
    pushIssues(
      issues,
      zodErrorToDecodeIssues(parsed.error, {
        scope,
        slice,
        recordId,
        action: "quarantined_record",
        now,
      }),
    );
  }
  return valid;
}

function decodeOptionalField<T>(options: {
  scope: ProtocolDecodeScope;
  slice: string;
  schema: z.ZodType<T>;
  raw: unknown;
  issues: ProtocolDecodeIssue[];
  now: number;
  salvage?: (item: Record<string, unknown>) => { candidate: Record<string, unknown>; path: string } | null;
}): T | undefined {
  if (options.raw === undefined) return undefined;
  const parsed = options.schema.safeParse(options.raw);
  if (parsed.success) return parsed.data;
  if (options.salvage && isRecord(options.raw)) {
    const attempt = options.salvage(options.raw);
    if (attempt) {
      const salvaged = options.schema.safeParse(attempt.candidate);
      if (salvaged.success) {
        pushIssues(options.issues, [
          {
            scope: options.scope,
            slice: options.slice,
            recordId: extractRecordId(options.raw),
            path: attempt.path,
            code: parsed.error.issues[0]?.code ?? "invalid_value",
            message: formatZodErrorConcise(parsed.error, 2),
            action: "sanitized",
            observedAt: options.now,
          },
        ]);
        return salvaged.data;
      }
    }
  }
  pushIssues(
    options.issues,
    zodErrorToDecodeIssues(parsed.error, {
      scope: options.scope,
      slice: options.slice,
      recordId: extractRecordId(options.raw),
      action: "dropped_slice",
      now: options.now,
    }),
  );
  return undefined;
}

function salvageAssignment(item: Record<string, unknown>): { candidate: Record<string, unknown>; path: string } | null {
  if ("blockerDetail" in item && item.blockerDetail !== null && item.blockerDetail !== undefined) {
    return { candidate: { ...item, blockerDetail: null }, path: "blockerDetail" };
  }
  return null;
}

function salvageAgent(item: Record<string, unknown>): { candidate: Record<string, unknown>; path: string } | null {
  const patch: Record<string, unknown> = {};
  const paths: string[] = [];
  if ("scopeFence" in item && item.scopeFence !== null && item.scopeFence !== undefined) {
    const fence = item.scopeFence;
    if (!isRecord(fence) || fence.kind !== "spec") {
      patch.scopeFence = null;
      paths.push("scopeFence");
    }
  }
  if ("pendingNativeTitle" in item && item.pendingNativeTitle !== null && item.pendingNativeTitle !== undefined) {
    patch.pendingNativeTitle = null;
    paths.push("pendingNativeTitle");
  }
  if ("authBindingOverride" in item && item.authBindingOverride !== null && item.authBindingOverride !== undefined) {
    const override = item.authBindingOverride;
    if (
      !isRecord(override) ||
      (override.kind !== "native_default" &&
        override.kind !== "isolated_profile" &&
        override.kind !== "host_credential" &&
        override.kind !== "account_pool")
    ) {
      patch.authBindingOverride = null;
      paths.push("authBindingOverride");
    }
  }
  if ("poolLease" in item && item.poolLease !== null && item.poolLease !== undefined) {
    const lease = item.poolLease;
    if (
      !isRecord(lease) ||
      typeof lease.poolId !== "string" ||
      typeof lease.memberId !== "string" ||
      !isRecord(lease.target)
    ) {
      patch.poolLease = null;
      paths.push("poolLease");
    }
  }
  if (paths.length === 0) return null;
  return { candidate: { ...item, ...patch }, path: paths.join(",") };
}

export type ResilientSnapshotResult =
  | { ok: true; snapshot: Snapshot; issues: ProtocolDecodeIssue[] }
  | { ok: false; issues: ProtocolDecodeIssue[] };

/**
 * Decodes a Host `/api/snapshot` payload in a single per-slice pass with layered fault isolation:
 * - Tier-A core (`seq` + `host`): required to establish identity and durable cursor.
 * - Tier-B slices: each collection decodes in one pass (with targeted salvage and
 *   per-record quarantine on failing indices) so valid slices are never parsed twice
 *   and one malformed record never rejects the whole snapshot.
 */
export function parseSnapshotResilient(raw: unknown, now = Date.now()): ResilientSnapshotResult {
  if (!isRecord(raw)) {
    return {
      ok: false,
      issues: [
        {
          scope: "snapshot",
          slice: "core",
          recordId: null,
          path: "(root)",
          code: "invalid_type",
          message: "Expected snapshot object",
          action: "fatal_core",
          observedAt: now,
        },
      ],
    };
  }

  const seqParsed = SNAPSHOT_SEQ_SCHEMA.safeParse(raw.seq);
  const hostParsed = Host.safeParse(raw.host);
  if (!seqParsed.success || !hostParsed.success) {
    const coreIssues: ProtocolDecodeIssue[] = [];
    if (!seqParsed.success) {
      pushIssues(
        coreIssues,
        zodErrorToDecodeIssues(seqParsed.error, {
          scope: "snapshot",
          slice: "seq",
          action: "fatal_core",
          now,
        }),
      );
    }
    if (!hostParsed.success) {
      pushIssues(
        coreIssues,
        zodErrorToDecodeIssues(hostParsed.error, {
          scope: "snapshot",
          slice: "host",
          action: "fatal_core",
          now,
        }),
      );
    }
    return { ok: false, issues: coreIssues };
  }

  const issues: ProtocolDecodeIssue[] = [];
  const scope: ProtocolDecodeScope = "snapshot";

  const snapshot: Snapshot = {
    seq: seqParsed.data,
    host: hostParsed.data,
    executors:
      decodeArraySlice({
        scope,
        slice: "executors",
        schema: ExecutorInfo,
        arraySchema: SNAPSHOT_ARRAY_SCHEMAS.executors,
        raw: raw.executors,
        required: true,
        issues,
        now,
      }) ?? [],
    projects:
      decodeArraySlice({
        scope,
        slice: "projects",
        schema: Project,
        arraySchema: SNAPSHOT_ARRAY_SCHEMAS.projects,
        raw: raw.projects,
        required: true,
        issues,
        now,
      }) ?? [],
    workspaces:
      decodeArraySlice({
        scope,
        slice: "workspaces",
        schema: Workspace,
        arraySchema: SNAPSHOT_ARRAY_SCHEMAS.workspaces,
        raw: raw.workspaces,
        required: true,
        issues,
        now,
      }) ?? [],
    agents:
      decodeArraySlice({
        scope,
        slice: "agents",
        schema: Agent,
        arraySchema: SNAPSHOT_ARRAY_SCHEMAS.agents,
        raw: raw.agents,
        required: true,
        issues,
        now,
        salvage: salvageAgent,
      }) ?? [],
    library:
      decodeArraySlice({
        scope,
        slice: "library",
        schema: LibraryEntry,
        arraySchema: SNAPSHOT_ARRAY_SCHEMAS.library,
        raw: raw.library,
        required: true,
        issues,
        now,
      }) ?? [],
  };

  const archivedAgentTotal = decodeOptionalField({
    scope,
    slice: "archivedAgentTotal",
    schema: SNAPSHOT_ARCHIVED_TOTAL_SCHEMA,
    raw: raw.archivedAgentTotal,
    issues,
    now,
  });
  if (archivedAgentTotal !== undefined) snapshot.archivedAgentTotal = archivedAgentTotal;
  if (typeof raw.deferredSlices === "boolean") snapshot.deferredSlices = raw.deferredSlices;

  const librarySettings = decodeOptionalField({
    scope,
    slice: "librarySettings",
    schema: LibrarySettings,
    raw: raw.librarySettings,
    issues,
    now,
  });
  if (librarySettings !== undefined) snapshot.librarySettings = librarySettings;

  const schedules = decodeArraySlice({
    scope,
    slice: "schedules",
    schema: Schedule,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.schedules,
    raw: raw.schedules,
    required: false,
    issues,
    now,
  });
  if (schedules !== undefined) snapshot.schedules = schedules;

  const runs = decodeArraySlice({
    scope,
    slice: "runs",
    schema: WorkRun,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.runs,
    raw: raw.runs,
    required: false,
    issues,
    now,
  });
  if (runs !== undefined) snapshot.runs = runs;

  const companionDefaults = decodeOptionalField({
    scope,
    slice: "companionDefaults",
    schema: HostCompanionDefaults,
    raw: raw.companionDefaults,
    issues,
    now,
  });
  if (companionDefaults !== undefined) snapshot.companionDefaults = companionDefaults;

  const companions = decodeArraySlice({
    scope,
    slice: "companions",
    schema: CompanionSummary,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.companions,
    raw: raw.companions,
    required: false,
    issues,
    now,
  });
  if (companions !== undefined) snapshot.companions = companions;

  const primaryCompanionId = decodeOptionalField({
    scope,
    slice: "primaryCompanionId",
    schema: SNAPSHOT_PRIMARY_COMPANION_SCHEMA,
    raw: raw.primaryCompanionId,
    issues,
    now,
  });
  if (primaryCompanionId !== undefined) snapshot.primaryCompanionId = primaryCompanionId;

  const companionPermissions = decodeArraySlice({
    scope,
    slice: "companionPermissions",
    schema: CompanionPendingPermission,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.companionPermissions,
    raw: raw.companionPermissions,
    required: false,
    issues,
    now,
  });
  if (companionPermissions !== undefined) snapshot.companionPermissions = companionPermissions;

  const assignments = decodeArraySlice({
    scope,
    slice: "assignments",
    schema: Assignment,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.assignments,
    raw: raw.assignments,
    required: false,
    issues,
    now,
    salvage: salvageAssignment,
  });
  if (assignments !== undefined) snapshot.assignments = assignments;

  const reportProjection = decodeOptionalField({
    scope,
    slice: "reportProjection",
    schema: SNAPSHOT_REPORT_PROJECTION_SCHEMA,
    raw: raw.reportProjection,
    issues,
    now,
  });
  if (reportProjection !== undefined) snapshot.reportProjection = reportProjection;

  const reports = decodeArraySlice({
    scope,
    slice: "reports",
    schema: AgentReport,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.reports,
    raw: raw.reports,
    required: false,
    issues,
    now,
  });
  if (reports !== undefined) snapshot.reports = reports;

  const crossQuestions = decodeArraySlice({
    scope,
    slice: "crossQuestions",
    schema: CrossAgentQuestion,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.crossQuestions,
    raw: raw.crossQuestions,
    required: false,
    issues,
    now,
  });
  if (crossQuestions !== undefined) snapshot.crossQuestions = crossQuestions;

  const worktreeOps = decodeArraySlice({
    scope,
    slice: "worktreeOps",
    schema: WorktreeOperation,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.worktreeOps,
    raw: raw.worktreeOps,
    required: false,
    issues,
    now,
  });
  if (worktreeOps !== undefined) snapshot.worktreeOps = worktreeOps;

  const peerHosts = decodeArraySlice({
    scope,
    slice: "peerHosts",
    schema: PeerHostSummary,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.peerHosts,
    raw: raw.peerHosts,
    required: false,
    issues,
    now,
  });
  if (peerHosts !== undefined) snapshot.peerHosts = peerHosts;

  const capacity = decodeOptionalField({
    scope,
    slice: "capacity",
    schema: HostCapacitySnapshot,
    raw: raw.capacity,
    issues,
    now,
  });
  if (capacity !== undefined) snapshot.capacity = capacity;

  const computerSessions = decodeArraySlice({
    scope,
    slice: "computerSessions",
    schema: ComputerSession,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.computerSessions,
    raw: raw.computerSessions,
    required: false,
    issues,
    now,
  });
  if (computerSessions !== undefined) snapshot.computerSessions = computerSessions;

  const computerSettings = decodeOptionalField({
    scope,
    slice: "computerSettings",
    schema: ComputerSettings,
    raw: raw.computerSettings,
    issues,
    now,
  });
  if (computerSettings !== undefined) snapshot.computerSettings = computerSettings;

  const terminals = decodeArraySlice({
    scope,
    slice: "terminals",
    schema: TerminalInfo,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.terminals,
    raw: raw.terminals,
    required: false,
    issues,
    now,
  });
  if (terminals !== undefined) snapshot.terminals = terminals;

  const browserSessions = decodeArraySlice({
    scope,
    slice: "browserSessions",
    schema: BrowserSession,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.browserSessions,
    raw: raw.browserSessions,
    required: false,
    issues,
    now,
  });
  if (browserSessions !== undefined) snapshot.browserSessions = browserSessions;

  const vaultCredentials = decodeArraySlice({
    scope,
    slice: "vaultCredentials",
    schema: HostCredential,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.vaultCredentials,
    raw: raw.vaultCredentials,
    required: false,
    issues,
    now,
  });
  if (vaultCredentials !== undefined) snapshot.vaultCredentials = vaultCredentials;

  const agentProfiles = decodeArraySlice({
    scope,
    slice: "agentProfiles",
    schema: AgentProfile,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.agentProfiles,
    raw: raw.agentProfiles,
    required: false,
    issues,
    now,
  });
  if (agentProfiles !== undefined) snapshot.agentProfiles = agentProfiles;

  const executorBindings = decodeArraySlice({
    scope,
    slice: "executorBindings",
    schema: ExecutorBinding,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.executorBindings,
    raw: raw.executorBindings,
    required: false,
    issues,
    now,
  });
  if (executorBindings !== undefined) snapshot.executorBindings = executorBindings;

  const accountPools = decodeArraySlice({
    scope,
    slice: "accountPools",
    schema: AccountPool,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.accountPools,
    raw: raw.accountPools,
    required: false,
    issues,
    now,
  });
  if (accountPools !== undefined) snapshot.accountPools = accountPools;

  const knowledgeSources = decodeArraySlice({
    scope,
    slice: "knowledgeSources",
    schema: KnowledgeSource,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.knowledgeSources,
    raw: raw.knowledgeSources,
    required: false,
    issues,
    now,
  });
  if (knowledgeSources !== undefined) snapshot.knowledgeSources = knowledgeSources;

  const specChanges = decodeArraySlice({
    scope,
    slice: "specChanges",
    schema: SpecChange,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.specChanges,
    raw: raw.specChanges,
    required: false,
    issues,
    now,
  });
  if (specChanges !== undefined) snapshot.specChanges = specChanges;

  const notifications = decodeArraySlice({
    scope,
    slice: "notifications",
    schema: NotificationRecord,
    arraySchema: SNAPSHOT_ARRAY_SCHEMAS.notifications,
    raw: raw.notifications,
    required: false,
    issues,
    now,
  });
  if (notifications !== undefined) snapshot.notifications = notifications;

  const userPreferences = decodeOptionalField({
    scope,
    slice: "userPreferences",
    schema: SNAPSHOT_USER_PREFS_SCHEMA,
    raw: raw.userPreferences,
    issues,
    now,
  });
  if (userPreferences !== undefined) snapshot.userPreferences = userPreferences;

  const permissionSettings = decodeOptionalField({
    scope,
    slice: "permissionSettings",
    schema: HostPermissionSettings,
    raw: raw.permissionSettings,
    issues,
    now,
  });
  if (permissionSettings !== undefined) snapshot.permissionSettings = permissionSettings;

  const autoResumeSettings = decodeOptionalField({
    scope,
    slice: "autoResumeSettings",
    schema: AutoResumeSettings,
    raw: raw.autoResumeSettings,
    issues,
    now,
  });
  if (autoResumeSettings !== undefined) snapshot.autoResumeSettings = autoResumeSettings;

  const worktreeDiscoverySettings = decodeOptionalField({
    scope,
    slice: "worktreeDiscoverySettings",
    schema: HostWorktreeDiscoverySettings,
    raw: raw.worktreeDiscoverySettings,
    issues,
    now,
  });
  if (worktreeDiscoverySettings !== undefined) snapshot.worktreeDiscoverySettings = worktreeDiscoverySettings;

  if (raw.pendingPreviews !== undefined && isRecord(raw.pendingPreviews)) {
    const cleanPreviews: Record<string, AgentPendingPreview> = {};
    for (const [agentId, entry] of Object.entries(raw.pendingPreviews)) {
      const parsed = AgentPendingPreview.safeParse(entry);
      if (parsed.success) {
        cleanPreviews[agentId] = parsed.data;
      }
    }
    snapshot.pendingPreviews = cleanPreviews;
  }

  return { ok: true, snapshot, issues };
}

export type ResilientHostEventResult =
  | { ok: true; event: HostEvent; issues: ProtocolDecodeIssue[]; skippedType?: string }
  | { ok: false; issues: ProtocolDecodeIssue[] };

/**
 * Decodes a durable SSE `HostEvent` with fault isolation:
 * - Fast path: `HostEvent.safeParse(raw)`.
 * - Targeted salvage for `assignment.upserted` with malformed optional `blockerDetail`.
 * - Non-fatal skip: if `raw` carries a valid integer `seq` and string `type`, advances the
 *   cursor via `{ seq, type: "host.cursor" }` and reports a diagnostic issue instead of dropping SSE.
 * - Fatal only when `seq` itself is unreadable (corrupt framing where cursor cannot be trusted).
 */
export function parseHostEventResilient(raw: unknown, now = Date.now()): ResilientHostEventResult {
  const fast = HostEvent.safeParse(raw);
  if (fast.success) {
    return { ok: true, event: fast.data, issues: [] };
  }

  if (!isRecord(raw) || typeof raw.seq !== "number" || !Number.isInteger(raw.seq)) {
    return {
      ok: false,
      issues: zodErrorToDecodeIssues(fast.error, {
        scope: "event",
        slice: isRecord(raw) && typeof raw.type === "string" ? raw.type : "event",
        action: "fatal_core",
        now,
      }),
    };
  }

  const eventType = typeof raw.type === "string" && raw.type.trim() ? clampText(raw.type.trim(), 96) : "unknown";

  if (eventType === "assignment.upserted" && isRecord(raw.assignment)) {
    const attempt = salvageAssignment(raw.assignment);
    if (attempt) {
      const salvaged = HostEvent.safeParse({ ...raw, assignment: attempt.candidate });
      if (salvaged.success) {
        return {
          ok: true,
          event: salvaged.data,
          issues: [
            {
              scope: "event",
              slice: eventType,
              recordId: extractRecordId(raw.assignment),
              path: `assignment.${attempt.path}`,
              code: fast.error.issues[0]?.code ?? "invalid_value",
              message: formatZodErrorConcise(fast.error, 2),
              action: "sanitized",
              observedAt: now,
            },
          ],
        };
      }
    }
  }

  if (eventType === "agent.upserted" && isRecord(raw.agent)) {
    const attempt = salvageAgent(raw.agent);
    if (attempt) {
      const salvaged = HostEvent.safeParse({ ...raw, agent: attempt.candidate });
      if (salvaged.success) {
        return {
          ok: true,
          event: salvaged.data,
          issues: [
            {
              scope: "event",
              slice: eventType,
              recordId: extractRecordId(raw.agent),
              path: `agent.${attempt.path}`,
              code: fast.error.issues[0]?.code ?? "invalid_value",
              message: formatZodErrorConcise(fast.error, 2),
              action: "sanitized",
              observedAt: now,
            },
          ],
        };
      }
    }
  }

  const payloadRecord = isRecord(raw.assignment)
    ? raw.assignment
    : isRecord(raw.agent)
      ? raw.agent
      : isRecord(raw.item)
        ? raw.item
        : isRecord(raw.turn)
          ? raw.turn
          : raw;

  return {
    ok: true,
    event: { seq: raw.seq, type: "host.cursor" },
    skippedType: eventType,
    issues: zodErrorToDecodeIssues(fast.error, {
      scope: "event",
      slice: eventType,
      recordId: extractRecordId(payloadRecord),
      action: "skipped_event",
      now,
    }),
  };
}

export type ResilientConversationResult =
  | { ok: true; conversation: Conversation; issues: ProtocolDecodeIssue[] }
  | { ok: false; issues: ProtocolDecodeIssue[] };

/**
 * Decodes a Host `/api/agents/:id/conversation` payload with per-turn / per-item quarantine so
 * one malformed item never renders an entire thread unreadable.
 */
export function parseConversationResilient(raw: unknown, now = Date.now()): ResilientConversationResult {
  if (!isRecord(raw)) {
    return {
      ok: false,
      issues: [
        {
          scope: "conversation",
          slice: "core",
          recordId: null,
          path: "(root)",
          code: "invalid_type",
          message: "Expected conversation object",
          action: "fatal_core",
          observedAt: now,
        },
      ],
    };
  }

  const agentIdParsed = Id.safeParse(raw.agentId);
  if (!agentIdParsed.success) {
    return {
      ok: false,
      issues: zodErrorToDecodeIssues(agentIdParsed.error, {
        scope: "conversation",
        slice: "agentId",
        action: "fatal_core",
        now,
      }),
    };
  }

  const issues: ProtocolDecodeIssue[] = [];
  const scope: ProtocolDecodeScope = "conversation";

  const conversation: Conversation = {
    agentId: agentIdParsed.data,
    turns:
      decodeArraySlice({
        scope,
        slice: "turns",
        schema: Turn,
        arraySchema: SNAPSHOT_ARRAY_SCHEMAS.turns,
        raw: raw.turns,
        required: true,
        issues,
        now,
      }) ?? [],
    items:
      decodeArraySlice({
        scope,
        slice: "items",
        schema: Item,
        arraySchema: SNAPSHOT_ARRAY_SCHEMAS.items,
        raw: raw.items,
        required: true,
        issues,
        now,
      }) ?? [],
  };

  const agent = decodeOptionalField({
    scope,
    slice: "agent",
    schema: Agent,
    raw: raw.agent,
    issues,
    now,
    salvage: salvageAgent,
  });
  if (agent !== undefined) conversation.agent = agent;

  const hasMore = decodeOptionalField({
    scope,
    slice: "hasMore",
    schema: CONV_BOOL_SCHEMA,
    raw: raw.hasMore,
    issues,
    now,
  });
  if (hasMore !== undefined) conversation.hasMore = hasMore;

  const oldestTurnIndex = decodeOptionalField({
    scope,
    slice: "oldestTurnIndex",
    schema: CONV_TURN_INDEX_SCHEMA,
    raw: raw.oldestTurnIndex,
    issues,
    now,
  });
  if (oldestTurnIndex !== undefined) conversation.oldestTurnIndex = oldestTurnIndex;

  const hasNewer = decodeOptionalField({
    scope,
    slice: "hasNewer",
    schema: CONV_BOOL_SCHEMA,
    raw: raw.hasNewer,
    issues,
    now,
  });
  if (hasNewer !== undefined) conversation.hasNewer = hasNewer;

  const newestTurnIndex = decodeOptionalField({
    scope,
    slice: "newestTurnIndex",
    schema: CONV_TURN_INDEX_SCHEMA,
    raw: raw.newestTurnIndex,
    issues,
    now,
  });
  if (newestTurnIndex !== undefined) conversation.newestTurnIndex = newestTurnIndex;

  const seq = decodeOptionalField({
    scope,
    slice: "seq",
    schema: SNAPSHOT_SEQ_SCHEMA,
    raw: raw.seq,
    issues,
    now,
  });
  if (seq !== undefined) conversation.seq = seq;

  const unchanged = decodeOptionalField({
    scope,
    slice: "unchanged",
    schema: CONV_BOOL_SCHEMA,
    raw: raw.unchanged,
    issues,
    now,
  });
  if (unchanged !== undefined) conversation.unchanged = unchanged;

  const incremental = decodeOptionalField({
    scope,
    slice: "incremental",
    schema: CONV_BOOL_SCHEMA,
    raw: raw.incremental,
    issues,
    now,
  });
  if (incremental !== undefined) conversation.incremental = incremental;

  if (raw.removedItemIds !== undefined) {
    const removedItemIds = decodeArraySlice({
      scope,
      slice: "removedItemIds",
      schema: Id,
      raw: raw.removedItemIds,
      required: false,
      issues,
      now,
    });
    if (removedItemIds && removedItemIds.length > 0) conversation.removedItemIds = removedItemIds;
  }

  return { ok: true, conversation, issues };
}
