/** Bump for incompatible Workbench API, Desktop bridge, or supervisor control/IPC changes. */
export const DESKTOP_HOST_PROTOCOL = 1;

export type LocalHostAction = "start" | "stop" | "restart";

export type LocalHostIssueCode =
  | "none"
  | "port_conflict_ramulus"
  | "port_conflict_foreign"
  | "stale_lock"
  | "cleanup_failed"
  | "unresolved_operation"
  | "startup_suppressed"
  | "runtime_missing"
  | "unresponsive"
  | "build_outdated";

export type LocalHostRecoveryStrategy = "switch_port" | "takeover_port" | "reset_and_start";

export interface LocalHostPortOccupant {
  pid: number;
  processName: string;
  command: string | null;
  isRamulusHost: boolean;
  ramulusHome: string | null;
  supervisorPid: number | null;
  sameHome: boolean;
  sameUser: boolean;
}

export interface LocalHostRecoveryOption {
  strategy: LocalHostRecoveryStrategy;
  recommended?: boolean;
  requiresConfirm?: boolean;
  port?: number;
  targetPid?: number;
}

export interface LocalHostDiagnostics {
  issue: LocalHostIssueCode;
  checkedAt: number;
  port: number;
  defaultPort: number;
  portPinnedByEnv: boolean;
  autoFallbackFromPort: number | null;
  occupant: LocalHostPortOccupant | null;
  suggestedPort: number | null;
  buildOutdated: boolean;
  supervisorOutdated?: boolean;
  supervisorSessionMismatch?: boolean;
  recentLogs: string[];
  recoveryOptions: LocalHostRecoveryOption[];
  summary: string | null;
}

export interface LocalHostRecoveryRequest {
  strategy: LocalHostRecoveryStrategy;
  port?: number;
  expectedPid?: number;
}

export interface LocalHostRecoveryResult {
  ok: boolean;
  strategy: LocalHostRecoveryStrategy;
  baseUrl: string;
  previousBaseUrl: string;
  operation: LocalHostOperation | null;
  status: LocalHostStatus;
  message: string | null;
}

export interface LocalHostInstance {
  id: string;
  hostId: string;
  version: string;
  pid: number | null;
  startedAt: number | null;
  managed: boolean;
  entryRevision?: string | null;
}

export interface LocalHostBuild {
  entry: string;
  revision: string;
}

export interface LocalHostStep {
  failure?: "storage_full" | "database_check";
  space?: { requiredMiB: number; availableMiB: number };
  migration?: { phase: "backup" | "step" | "committed" | "verifying" | "done"; completed: number; total: number };
  action: "start" | "stop";
  state: "not_requested" | "acknowledged" | "starting" | "stopping" | "closed" | "ready" | "failed" | "unresolved";
  instanceId: string | null;
  message: string | null;
}

export interface LocalHostOperation {
  id: string;
  action: LocalHostAction;
  createdAt: number;
  updatedAt: number;
  settled: boolean;
  outcome: "pending" | "complete" | "failed" | "unknown";
  steps: LocalHostStep[];
}

export interface LocalHostActiveAgent {
  id: string;
  title: string;
  executor: string;
  state: "running" | "waiting" | "pending";
}

export interface LocalHostAutoUpgradeState {
  attemptedRevision: string | null;
  failedRevision: string | null;
  failedMessage: string | null;
  dismissedRevision: string | null;
  updatedAt: number | null;
}

export interface LocalHostDeferredRestart {
  id: string;
  requestedAt: number;
  reason: "build_outdated" | "operator";
  trigger?: "auto" | "operator";
  targetBuild: LocalHostBuild | null;
  activeAgents: number;
  pendingAgents: number;
  busyJobs?: number;
  activeAgentSummaries?: LocalHostActiveAgent[];
  handoffSupervisor?: boolean;
}

export interface LocalHostDeferRestartRequest {
  reason?: "build_outdated" | "operator";
  trigger?: "auto" | "operator";
  handoffSupervisor?: boolean;
  nextEntry?: string;
  nextSupervisorEntry?: string;
  nextBuiltinsDir?: string;
  nextBundledRuntimesDir?: string;
}

export interface LocalHostDeferRestartResult {
  mode: "deferred" | "immediate" | "skipped";
  skipReason?: "dismissed" | "already_attempted" | "previous_failure" | "up_to_date" | "not_eligible";
  status: LocalHostStatus;
  operation: LocalHostOperation | null;
  deferred: LocalHostDeferredRestart | null;
}

export interface LocalHostStatus {
  state: "absent" | "unconfirmed" | "running" | "starting" | "stopping" | "closed" | "cleanup_failed";
  startup: "allowed" | "suppressed";
  connection: "connected" | "unreachable" | "not_checked";
  home: string;
  baseUrl: string;
  observedAt: number;
  instance: LocalHostInstance | null;
  candidate: LocalHostBuild | null;
  actions: LocalHostAction[];
  operation: LocalHostOperation | null;
  message: string | null;
  diagnostics?: LocalHostDiagnostics;
  deferredRestart?: LocalHostDeferredRestart | null;
  autoUpgrade?: LocalHostAutoUpgradeState | null;
  /** A client-side check stopped a legacy handoff before any operation was admitted. */
  upgradeBlock?: Pick<LocalHostStep, "failure" | "space">;
}

export interface LocalHostReview {
  id: string;
  action: LocalHostAction;
  createdAt: number;
  expiresAt: number;
  target: LocalHostStatus;
  impact: {
    activeAgents: number | null;
    pendingAgents: number | null;
    busyJobs?: number | null;
    activeAgentSummaries?: LocalHostActiveAgent[];
    coverage: "partial";
  };
}

export interface LocalHostConnection {
  baseUrl: string;
  token: string | null;
}
