// Read-model projection of one Host: snapshot + durable events + frame-aligned streaming deltas +
// unified ResourceCache + local-first IDB v2 hydration + built-in ConnectionMonitor.
// Framework-neutral (getState/subscribe); the Workbench binds it with useSyncExternalStore.
import {
  type AccountPool,
  type Agent,
  type AgentPendingPreview,
  type AgentProfile,
  type AgentReport,
  type AgentSoftwareStatus,
  type Assignment,
  type AttachmentRef,
  type AutoResumeSettings,
  agentCursorIdleMs,
  assignmentReportIds,
  type BrowserCursorEvent,
  type BrowserSession,
  builtinSkillsPoliciesEqual,
  type CachedHostTree,
  type Command,
  type CommandInput,
  type CommandType,
  type CompanionArtifact,
  type CompanionDelegation,
  type CompanionInstanceConfig,
  type CompanionMatter,
  type CompanionMemoryOverview,
  type CompanionMemoryRun,
  type CompanionNotificationDelivery,
  type CompanionPendingPermission,
  type CompanionPublicMessage,
  type CompanionStreamPhase,
  type CompanionSummary,
  type CompanionTraceEntry,
  type CompanionTriggerRule,
  type CompanionTriggerRun,
  type CompanionTurn,
  type CompanionWorkerSession,
  type CompositeProject,
  type ComputerSession,
  type ComputerSettings,
  type Conversation,
  type CrossAgentQuestion,
  changeLibraryTarget,
  companionMessagePreview,
  DEFAULT_COMPUTER_SETTINGS,
  DEFAULT_LIBRARY_SETTINGS,
  type ExecutorBinding,
  type ExecutorInfo,
  editLibraryEntry,
  executorCatalogNeedsRefresh,
  type GitCloneProgressEvent,
  type Host,
  type HostCapacitySnapshot,
  type HostCompanionDefaults,
  type HostCredential,
  type HostEvent,
  type HostPermissionSettings,
  type HostWorktreeDiscoverySettings,
  type Item,
  type ItemOf,
  isAllBuiltinSkillsEnabled,
  type LibraryEntry,
  type LibrarySettings,
  type McpOAuthStreamEvent,
  ModelOption,
  mergeExecutorModels,
  type NotificationRecord,
  normalizeBuiltinSkillsPolicy,
  type PeerHostSummary,
  type PerformanceFlags,
  type Project,
  type ProtocolDecodeAction,
  type ProtocolDecodeIssue,
  type ProtocolDecodeScope,
  preserveHydratedExecutorModels,
  projectAgentPendingPreview,
  projectAgentReports,
  projectCompactExecutor,
  projectQuestionAnswer,
  type Receipt,
  type RouteKind,
  Routes,
  resolveLibraryTarget,
  resolvePerformanceFlags,
  type Schedule,
  type SlashCommand,
  type Snapshot,
  type SoftwareStreamEvent,
  type Spec,
  type StreamDelta,
  type StreamProfile,
  type TerminalInfo,
  type Turn,
  type UserPreferencesDocument,
  type WorkRun,
  type Workspace,
  type WorkspaceChanges,
  type WorktreeOperation,
} from "@ramulus/core";
import { formatClientErrorMessage, HostProtocolDecodeError } from "./errors.ts";
import {
  createSilentReconnectGraceTracker,
  type HostClient,
  HostEventDecodeError,
  HostRequestError,
  isCursorExpiredError,
  newCommandId,
  type ObserveMeta,
  SILENT_RECONNECT_GRACE_MS,
} from "./host-client.ts";
import type { HostDirectory, HostSourceSummary } from "./host-directory.ts";
import type { LowBandwidthMode } from "./link-quality.ts";
import {
  type CachedCompanionHotMemoryRecord,
  type CachedCompanionMessagesRecord,
  type CachedConversationRecord,
  type CachedTreeRecord,
  type CacheScope,
  type ClientCacheStorage,
  type CompanionLocalDraft,
  type CompanionOutboxItem,
  cacheScopeKey,
  createClientCacheStorage,
  detectStreamProfile,
  estimateRecordBytes,
  inferDirectRouteKind,
  isLoopbackUrl,
  MediaFetchScheduler,
  reconcileCompanionOutboxItem,
} from "./local-cache.ts";
import { clientPerfEnd, clientPerfStart } from "./perf-instrumentation.ts";
import { isTransientHostReadError } from "./remote-host.ts";
import { createResourceCache, type ResourceCache, type ResourceInvalidationOptions } from "./resource-cache.ts";
import {
  createSharedSseSession,
  SharedSseCatchupError,
  type SharedSseEnvironment,
  type SharedSseSession,
  scopedStreamKey,
} from "./shared-sse.ts";
import {
  createWorkspaceFileIndex,
  type WorkspaceFileIndex,
  type WorkspaceFilesInvalidatedListener,
} from "./workspace-files.ts";

export type ConnectionStatus = "connecting" | "live" | "reconnecting" | "unauthorized";

export interface HostSyncWarning {
  id: string;
  scope: ProtocolDecodeScope;
  slice: string;
  recordId: string | null;
  path: string;
  code: string;
  message: string;
  action: ProtocolDecodeAction;
  count: number;
  firstSeenAt: number;
  lastSeenAt: number;
}

export type ConversationChangeKind = "stream" | "append" | "replace" | "remove" | "prepend" | "replay" | "refresh";

/** Ephemeral hint for Workbench derivations. It is kept in a WeakMap and never serialized. */
export interface ConversationChangeHint {
  kind: ConversationChangeKind;
  turnId?: string;
  itemId?: string;
  itemIndex?: number;
  /** Item IDs affected by a coalesced multi-item stream batch. */
  itemIds?: readonly string[];
}

export interface ConversationState {
  status: "loading" | "ready" | "error";
  turns: Turn[];
  items: Item[];
  error: string | null;
  hasMore?: boolean;
  oldestTurnIndex?: number | null;
  hasNewer?: boolean;
  newestTurnIndex?: number | null;
  loadingOlder?: boolean;
  loadingNewer?: boolean;
  cached?: boolean;
  seq?: number;
}

const conversationLayouts = new WeakMap<ConversationState, ConversationState>();
const conversationChangeHints = new WeakMap<ConversationState, ConversationChangeHint>();

/** Returns the last ephemeral change hint associated with a conversation snapshot. */
export function conversationChangeHint(
  conversation: ConversationState | undefined,
): ConversationChangeHint | undefined {
  return conversation ? conversationChangeHints.get(conversation) : undefined;
}

function markConversationChange<T extends ConversationState>(conversation: T, hint: ConversationChangeHint): T {
  conversationChangeHints.set(conversation, hint);
  return conversation;
}

/** A stable snapshot for consumers that handle streaming item text separately. */
export function conversationLayout(conversation: ConversationState): ConversationState {
  return conversationLayouts.get(conversation) ?? conversation;
}

export function retainConversationLayout(next: ConversationState, previous: ConversationState): ConversationState {
  conversationLayouts.set(next, conversationLayout(previous));
  return next;
}

export interface CompanionConversationState {
  status: "loading" | "ready" | "error";
  messages: CompanionPublicMessage[];
  hasMore: boolean;
  hasNewer: boolean;
  oldestSeq: number | null;
  newestSeq: number | null;
  loadingOlder: boolean;
  loadingNewer: boolean;
  cached: boolean;
  error: string | null;
  matterId?: string | null;
  seq?: number;
}

export interface ChangesState {
  data: WorkspaceChanges | null;
  pending: boolean;
  refreshing: boolean;
  error: string | null;
  updatedAt: number | null;
}

interface WorkspaceChangesReadOptions {
  force?: boolean;
  silent?: boolean;
  /** Skip automatic work after the workspace's last observer releases its watch. */
  whileObserved?: boolean;
}

export interface HostState {
  hostSources?: HostSourceSummary[];
  connection: ConnectionStatus;
  /** User-language reason for the last connection problem. */
  connectionError: string | null;
  /** Non-fatal protocol decode diagnostics (quarantined/sanitized records or skipped events while staying live). */
  syncWarnings?: readonly HostSyncWarning[];
  seq: number;
  host: Host | null;
  executors: ExecutorInfo[];
  projects: Project[];
  workspaces: Workspace[];
  agents: Agent[];
  archivedAgentTotal?: number;
  library: LibraryEntry[];
  librarySettings?: LibrarySettings;
  userPreferences?: UserPreferencesDocument | null;
  userPreferencesByHost?: Readonly<Record<string, UserPreferencesDocument | null>>;
  permissionSettings?: HostPermissionSettings | undefined;
  permissionSettingsByHost?: Readonly<Record<string, HostPermissionSettings | undefined>>;
  autoResumeSettings?: AutoResumeSettings | undefined;
  autoResumeSettingsByHost?: Readonly<Record<string, AutoResumeSettings | undefined>>;
  worktreeDiscoverySettings?: HostWorktreeDiscoverySettings | undefined;
  worktreeDiscoverySettingsByHost?: Readonly<Record<string, HostWorktreeDiscoverySettings | undefined>>;
  schedules: Schedule[];
  runs: WorkRun[];
  companionDefaults: HostCompanionDefaults | null;
  companions: readonly CompanionSummary[];
  primaryCompanionId: string | null;
  companionsByHost?: Readonly<Record<string, readonly CompanionSummary[]>>;
  allCompanions?: readonly CompanionSummary[];
  primaryCompanion?: CompanionSummary | null;
  capacityByHost?: Readonly<Record<string, HostCapacitySnapshot | null>>;
  companionConfigs?: Readonly<Record<string, CompanionInstanceConfig>>;
  companionConversations?: Readonly<Record<string, CompanionConversationState>>;
  companionPhases?: Readonly<Record<string, CompanionStreamPhase>>;
  companionTurns?: Readonly<Record<string, readonly CompanionTurn[]>>;
  companionPermissions?: Readonly<Record<string, readonly CompanionPendingPermission[]>>;
  companionArtifacts?: Readonly<Record<string, readonly CompanionArtifact[]>>;
  companionLiveTraces?: Readonly<Record<string, readonly CompanionTraceEntry[]>>;
  companionWorkers?: Readonly<Record<string, readonly CompanionWorkerSession[]>>;
  companionDelegations?: Readonly<Record<string, readonly CompanionDelegation[]>>;
  companionMatters?: Readonly<Record<string, readonly CompanionMatter[]>>;
  companionTriggers?: Readonly<Record<string, readonly CompanionTriggerRule[]>>;
  companionTriggerRuns?: Readonly<Record<string, readonly CompanionTriggerRun[]>>;
  companionMemoryRuns?: Readonly<Record<string, readonly CompanionMemoryRun[]>>;
  /** Archive changes can leave the prompt's memoryRevision unchanged. */
  companionMemoryUpdates?: Readonly<Record<string, { seq: number; archiveChanged: boolean }>>;
  companionNotifications?: Readonly<Record<string, readonly CompanionNotificationDelivery[]>>;
  companionOutbox?: Readonly<Record<string, readonly CompanionOutboxItem[]>>;
  companionDrafts?: Readonly<Record<string, CompanionLocalDraft>>;
  companionHotMemory?: Readonly<Record<string, CachedCompanionHotMemoryRecord>>;
  silentReconnectGrace?: boolean;
  disconnectNoticeVisible?: boolean;
  assignments?: Assignment[];
  reports?: AgentReport[];
  crossQuestions?: CrossAgentQuestion[];
  worktreeOps?: WorktreeOperation[];
  peerHosts?: PeerHostSummary[];
  compositeProjects?: CompositeProject[];
  capacity?: HostCapacitySnapshot | null;
  computerSessions?: ComputerSession[];
  terminals?: TerminalInfo[];
  browserSessions?: BrowserSession[];
  computerSettings?: ComputerSettings;
  vaultCredentials?: HostCredential[];
  agentProfiles?: AgentProfile[];
  executorBindings?: ExecutorBinding[];
  accountPools?: AccountPool[];
  agentSoftware?: AgentSoftwareStatus[];
  agentSoftwareLogs?: Readonly<Record<string, readonly string[]>>;
  mcpOAuthEvent?: McpOAuthStreamEvent | null;
  mcpOAuthSeq?: number;
  gitCloneProgress?: Readonly<Record<string, GitCloneProgressEvent>>;
  specs?: Spec[];
  notifications?: NotificationRecord[];
  /** True once secondary heavy slices (`library`, `reports`, `runs`, `specs`, etc.) are hydrated. */
  deferredSlicesHydrated?: boolean;
  /** Compact pending approval/question previews keyed by agentId for zero-N+1 Mobile Hub actions. */
  pendingPreviews?: Readonly<Record<string, AgentPendingPreview>>;
  conversations: Readonly<Record<string, ConversationState>>;
  changesByWorkspace: Readonly<Partial<Record<string, ChangesState>>>;
}

export const COMPANION_DETAIL_KEYS = [
  "companionConversations",
  "companionPhases",
  "companionOutbox",
  "companionDrafts",
  "companionTurns",
  "companionPermissions",
  "companionArtifacts",
  "companionLiveTraces",
  "companionWorkers",
  "companionDelegations",
  "companionMatters",
  "companionTriggers",
  "companionTriggerRuns",
  "companionMemoryRuns",
  "companionMemoryUpdates",
  "companionConfigs",
  "companionHotMemory",
  "companionNotifications",
] as const satisfies readonly (keyof HostState)[];

export interface StoreChange {
  treeChanged: boolean;
  convIds?: readonly string[];
  companionIds?: readonly string[];
}

export interface CompanionUpload {
  files: readonly File[];
  prepare: () => Promise<AttachmentRef[]>;
}

export interface HostStore {
  readonly client: HostClient;
  /** Resolved performance rollout switches used by this Host projection. */
  readonly performanceFlags: PerformanceFlags;
  readonly directory?: HostDirectory;
  readonly cache?: ClientCacheStorage;
  readonly resources: ResourceCache;
  readonly mediaScheduler?: MediaFetchScheduler;
  /** Resolve the exact cache scope `(hostId, dataEpoch, grantId)` owning a workspace/agent/attachment ID. */
  scopeForResource?(resourceId?: string): CacheScope | null;
  /** Resolve the owning Host's priority media fetch scheduler (preserving Relay/constrained throttling). */
  mediaSchedulerForResource?(resourceId?: string): MediaFetchScheduler | undefined;
  /** Returns true when the resource (workspace, attachment, or primary Host) is served by a local loopback Host. */
  isLocalResource?(resourceId?: string): boolean;
  /** Returns the active route kind (`"lan" | "tailscale" | "relay"`) for the Host owning `resourceId`, or `null` on loopback. */
  routeKindForResource?(resourceId?: string): RouteKind | null;
  recoverReceipt?(command: Command, signal?: AbortSignal): Promise<Receipt | null>;
  connectionForWorkspace?(id: string): ConnectionStatus;
  executorsForWorkspace?(id: string): ExecutorInfo[];
  isLocalWorkspace?(id: string): boolean;
  canWriteWorkspace?(id: string): boolean;
  getState(): HostState;
  subscribe(listener: () => void): () => void;
  /** Subscribe with granular change hints (used by HostDirectory to skip full compose on streaming deltas). */
  subscribeChange?(listener: (change: StoreChange) => void): () => void;
  /** Subscribe only to non-conversation tree updates (Sidebar/Header/Tabs stay idle during streaming). */
  subscribeTree?(listener: () => void): () => void;
  subscribeBrowserCursor?(sessionId: string, listener: (event: BrowserCursorEvent, ageMs?: number) => void): () => void;
  /** Subscribe only to one Agent's conversation updates (zero cross-pane re-renders during streaming). */
  subscribeConversation?(agentId: string, listener: () => void): () => void;
  getConversation?(agentId: string): ConversationState | undefined;
  /** Subscribe only to one Companion's stream, phase, outbox, and draft updates. */
  subscribeCompanion?(companionId: string, listener: () => void, observeMessages?: boolean): () => void;
  revalidateObservedCompanionMessages?(): void;
  getCompanionConversation?(companionId: string): CompanionConversationState | undefined;
  setCompanionScrollAnchor?(companionId: string, seq: number | null): void;
  getCompanionScrollAnchor?(companionId: string): number | null;
  loadCompanionMessages?(
    companionId: string,
    options?: { silent?: boolean; forceTail?: boolean; matterId?: string | null; limit?: number },
  ): Promise<void>;
  loadOlderCompanionMessages?(companionId: string, limit?: number): Promise<void>;
  loadNewerCompanionMessages?(companionId: string, limit?: number): Promise<void>;
  loadCompanionConfig?(companionId: string): Promise<CompanionInstanceConfig | null>;
  loadCompanionMatters?(companionId: string): Promise<CompanionMatter[]>;
  loadCompanionHotMemory?(companionId: string): Promise<CompanionMemoryOverview | null>;
  loadCompanionDelegations?(companionId: string): Promise<CompanionDelegation[]>;
  loadCompanionWorkers?(companionId: string): Promise<CompanionWorkerSession[]>;
  loadCompanionTurns?(companionId: string, limit?: number): Promise<CompanionTurn[]>;
  loadCompanionArtifacts?(companionId: string): Promise<CompanionArtifact[]>;
  loadCompanionPermissions?(companionId: string): Promise<CompanionPendingPermission[]>;
  loadCompanionTriggers?(companionId: string): Promise<CompanionTriggerRule[]>;
  loadCompanionTriggerRuns?(
    companionId: string,
    options?: { triggerId?: string; limit?: number },
  ): Promise<CompanionTriggerRun[]>;
  loadCompanionMemoryRuns?(companionId: string): Promise<CompanionMemoryRun[]>;
  loadCompanionNotificationDeliveries?(companionId: string, limit?: number): Promise<CompanionNotificationDelivery[]>;
  sendCompanionOutbox?(
    companionId: string,
    input: Omit<CommandInput<"companion.send">, "companionId">,
    commandId?: string,
    upload?: CompanionUpload,
  ): Promise<CompanionOutboxItem>;
  reconcileCompanionOutbox?(companionId: string, commandId?: string): Promise<CompanionOutboxItem[]>;
  retryCompanionOutboxItem?(
    companionId: string,
    commandId: string,
    options?: { resubmitRejected: boolean },
  ): Promise<CompanionOutboxItem>;
  dismissCompanionOutboxItem?(companionId: string, commandId: string): Promise<void>;
  /** Restore only the local draft for an inbox preview, without opening or observing a thread. */
  restoreCachedCompanionDraft?(companionId: string): void;
  saveCompanionDraft?(
    companionId: string,
    draft: Omit<CompanionLocalDraft, "companionId" | "updatedAt"> & { updatedAt?: number },
  ): Promise<CompanionLocalDraft>;
  clearCompanionDraft?(companionId: string): Promise<void>;
  /** Notify Host SSE focus filter of currently visible agent IDs to suppress unfocused delta traffic. */
  setObservedAgents?(agentIds: readonly string[] | null): void;
  /** Last observed turn progress in local time, zero before its first update, null without an active reader. */
  activeConversationProgressAt?(): number | null;
  /** Loads the snapshot and keeps observing until stop(). */
  start(): void;
  stop(): void;
  /** Softly suspends observation (e.g. mobile OS background) without clearing warm caches. */
  suspend?(): void;
  /** Resumes observation from the last durable cursor when warm state is intact. */
  resume?(): void;
  /** Wakes backoff or restarts stalled observation streams immediately. */
  recheck?(options?: {
    resetBackoff?: boolean;
    force?: boolean;
    waitForAttempt?: boolean;
    routeChanged?: boolean;
  }): Promise<void>;
  /** Timestamp (epoch ms) of the last received SSE event or `: ping` heartbeat. */
  lastActivityAt?(): number;
  /** Sets weak-network data-saver mode (`"auto" | "on" | "off"`), updating SSE coalescing, cache stale windows & media budgets. */
  setLowBandwidthMode?(mode: LowBandwidthMode): void;
  /** Stops observation, cleans listeners/timers/resources, and closes owned cache storage. */
  dispose?(): void;
  invalidate?(reason: string): void;
  /** Clears acknowledged non-fatal protocol sync warnings from the store state. */
  dismissSyncWarnings?(hostKey?: string): void;
  /** Navigation may reuse an idle tail at the live stream cursor. Refreshes always read by default. */
  loadConversation(
    agentId: string,
    options?: { silent?: boolean; prefetch?: boolean; reuseCurrent?: boolean; intent?: "commit" | "hover" },
  ): Promise<void>;
  /** Hydrates a single `detailOmitted` conversation item on demand and patches it into the live conversation projection. */
  loadConversationItem?(agentId: string, itemId: string, signal?: AbortSignal): Promise<Item | null>;
  /** Hydrates full executor model catalogs (`GET /api/executors/models`) on demand when compact snapshots omitted them. */
  ensureExecutorModels?(executor?: string, signal?: AbortSignal): Promise<void>;
  /** Re-probe just this executor and apply its full catalog even when compact SSE metadata is unchanged. */
  refreshExecutorModels?(
    executor: string,
    signal?: AbortSignal,
    mode?: "auto" | "manual",
  ): Promise<ExecutorInfo | null>;
  /** Hydrates secondary heavy snapshot slices (`GET /api/snapshot/deferred`) on demand when `?deferHeavy=1` omitted them. */
  ensureDeferredSnapshot?(signal?: AbortSignal): Promise<void>;
  /** Speculatively pre-warms an idle resumable Agent's native CLI process (throttled, best-effort). */
  warmAgent?(agentId: string): void;
  /** While detached, keep this turn in the window when revalidating the conversation. */
  setConversationReadAnchor?(agentId: string, turnIndex: number | null): void;
  /** Preserve a native text selection while paging through a long transcript. */
  setConversationSelection?(agentId: string, active: boolean): void;
  prefetchOlderTurns?(agentId: string): void;
  loadOlderTurns?(agentId: string): Promise<void>;
  loadConversationAroundTurn?(agentId: string, turnIndex: number, signal?: AbortSignal): Promise<void>;
  loadNewerTurns?(agentId: string): Promise<void>;
  returnToLatestTurns?(agentId: string): Promise<void>;
  peekWorkspaceFiles?(workspaceId: string): WorkspaceFileIndex | null;
  workspaceFiles(workspaceId: string, refresh?: boolean): Promise<WorkspaceFileIndex>;
  invalidateWorkspaceFiles?(workspaceId: string, paths?: readonly string[]): void;
  subscribeWorkspaceFilesInvalidated?(listener: WorkspaceFilesInvalidatedListener): () => void;
  loadWorkspaceChanges(workspaceId: string, options?: WorkspaceChangesReadOptions): void;
  /** Actively observes a workspace's changes (pins Host FS watcher + auto-reloads on invalidation/reconnect). */
  watchWorkspaceChanges?(workspaceId: string): () => void;
  /** Commits freshly returned WorkspaceChanges directly into store + ResourceCache and invalidates open diffs. */
  primeWorkspaceChanges?(workspaceId: string, data: WorkspaceChanges): void;
  command<T extends CommandType>(type: T, input: CommandInput<T>, commandId?: string): Promise<Receipt>;
}

export interface HostStoreOptions {
  isCompanionObserved?: (companionId: string) => boolean;
  reconnectDelayMs?: number;
  cachedTree?: CachedHostTree["tree"];
  /** Explicit IDB tree cache key, or `null` to disable IDB tree persistence for this store. */
  treeCacheKey?: string | null;
  /** Start after a credential exchange without consuming a previous session's boot hints. */
  skipInitialCache?: boolean;
  /** A same-origin cookie may be replaced in another tab while a boot read is pending. */
  isCurrentCacheScope?: () => boolean;
  /** Paired sources also require the binding's Host, epoch, grant and expiry to match on read. */
  acceptCachedTree?: (tree: CachedHostTree) => boolean;
  onInvalidated?: () => void;
  onResourceInvalidated?: (prefixOrTag: string, options?: ResourceInvalidationOptions) => void;
  /** Called when an SSE push primes a fresh resource payload (e.g. `agent.commands.updated`) so HostDirectory can prime instead of re-fetching. */
  onSlashCommandsPrimed?: (event: {
    workspaceId: string;
    executor: string;
    agentId: string | null;
    commands: SlashCommand[];
    origin: "live_session" | "workspace_probe" | "static";
    probedAt: number;
  }) => void;
  cache?: ClientCacheStorage;
  grantId?: string | null;
  /** Known paired Host scope available synchronously at boot before IDB hydrates (e.g. Mobile Keychain). */
  initialScope?: CacheScope | null;
  getProfile?: () => StreamProfile;
  /** Runtime rollout switches for Client projection and SSE publication behavior. */
  performanceFlags?: Partial<PerformanceFlags>;
  maxRamConversations?: number;
  /** Soft limit for a paged conversation. Active and adjacent turns stay in memory even if larger. */
  maxRamConversationBytes?: number;
  /** Optional cross-tab shared SSE coordination key (Web/H5). Tabs sharing this key elect 1 Leader SSE stream via Web Locks + BroadcastChannel. */
  sharedSseKey?: string | null;
  /** Optional custom BroadcastChannel + Web Locks implementation for unit tests. */
  sharedSseEnv?: SharedSseEnvironment;
  /** Delay before suspending a hidden tab's Relay SSE stream to save free-tier Durable Object wakeups (default 30s; `0` disables). */
  relayBgSuspendMs?: number;
}

const MAX_SYNC_WARNINGS = 20;
const EMPTY_SYNC_WARNINGS: readonly HostSyncWarning[] = [];

function sameSyncWarnings(a: readonly HostSyncWarning[] | undefined, b: readonly HostSyncWarning[]): boolean {
  if (!a) return b.length === 0;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      !x ||
      !y ||
      x.id !== y.id ||
      x.count !== y.count ||
      x.code !== y.code ||
      x.message !== y.message ||
      x.recordId !== y.recordId ||
      x.action !== y.action
    ) {
      return false;
    }
  }
  return true;
}

const initial: HostState = {
  connection: "connecting",
  connectionError: null,
  syncWarnings: EMPTY_SYNC_WARNINGS,
  seq: 0,
  host: null,
  executors: [],
  projects: [],
  workspaces: [],
  agents: [],
  library: [],
  librarySettings: DEFAULT_LIBRARY_SETTINGS,
  userPreferences: null,
  schedules: [],
  runs: [],
  companionDefaults: null,
  companions: [],
  primaryCompanionId: null,
  companionConfigs: {},
  companionConversations: {},
  companionPhases: {},
  companionTurns: {},
  companionWorkers: {},
  companionDelegations: {},
  companionMatters: {},
  companionTriggers: {},
  companionTriggerRuns: {},
  companionMemoryRuns: {},
  companionMemoryUpdates: {},
  companionNotifications: {},
  companionOutbox: {},
  companionDrafts: {},
  companionHotMemory: {},
  silentReconnectGrace: false,
  disconnectNoticeVisible: false,
  assignments: [],
  reports: [],
  crossQuestions: [],
  worktreeOps: [],
  peerHosts: [],
  capacity: null,
  computerSessions: [],
  terminals: [],
  browserSessions: [],
  computerSettings: DEFAULT_COMPUTER_SETTINGS,
  vaultCredentials: [],
  agentProfiles: [],
  executorBindings: [],
  accountPools: [],
  agentSoftware: [],
  agentSoftwareLogs: {},
  mcpOAuthEvent: null,
  mcpOAuthSeq: 0,
  gitCloneProgress: {},
  specs: [],
  notifications: [],
  pendingPreviews: {},
  conversations: {},
  changesByWorkspace: {},
};

const MAX_GIT_CLONE_PROGRESS_ENTRIES = 32;
const GIT_CLONE_PROGRESS_TERMINAL_TTL_MS = 5 * 60_000;

function isTerminalClonePhase(phase: GitCloneProgressEvent["phase"]): boolean {
  return phase === "completed" || phase === "failed" || phase === "cancelled";
}

function applyGitCloneProgress(
  prev: Readonly<Record<string, GitCloneProgressEvent>> | undefined,
  event: GitCloneProgressEvent,
): Readonly<Record<string, GitCloneProgressEvent>> {
  const next: Record<string, GitCloneProgressEvent> = { ...(prev ?? {}), [event.operationId]: event };
  const cutoff = event.updatedAt - GIT_CLONE_PROGRESS_TERMINAL_TTL_MS;
  for (const [key, item] of Object.entries(next)) {
    if (key !== event.operationId && isTerminalClonePhase(item.phase) && item.updatedAt < cutoff) {
      delete next[key];
    }
  }
  const keys = Object.keys(next);
  if (keys.length > MAX_GIT_CLONE_PROGRESS_ENTRIES) {
    const ordered = keys
      .filter((k) => k !== event.operationId)
      .sort((a, b) => (next[a]?.updatedAt ?? 0) - (next[b]?.updatedAt ?? 0));
    for (const staleKey of ordered.slice(0, keys.length - MAX_GIT_CLONE_PROGRESS_ENTRIES)) {
      delete next[staleKey];
    }
  }
  return next;
}

/** Finds a live or recent Git clone progress entry by `operationId` or `commandId`. */
export function findGitCloneProgress(
  map: Readonly<Record<string, GitCloneProgressEvent>> | undefined,
  id: string | null | undefined,
): GitCloneProgressEvent | null {
  if (!map || !id) return null;
  const direct = map[id];
  if (direct) return direct;
  for (const ev of Object.values(map)) {
    if (ev.commandId === id) return ev;
  }
  return null;
}

function upsert<T>(list: readonly T[], value: T, same: (a: T) => boolean): T[] {
  const i = list.findIndex(same);
  if (i === -1) return [...list, value];
  const next = list.slice();
  next[i] = value;
  return next;
}

function turnRankLookup(turns: readonly Turn[], turnId: string): number {
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn?.id === turnId) return turn.index;
  }
  return 0;
}

function sortItems(items: Item[], turns: readonly Turn[]): Item[] {
  if (items.length <= 1) return items;
  const index = new Map<string, number>();
  for (const t of turns) index.set(t.id, t.index);
  let sorted = true;
  let previousRank = -Infinity;
  let previousOrder = -Infinity;
  for (const item of items) {
    const rank = index.get(item.turnId) ?? 0;
    if (previousRank > rank || (previousRank === rank && previousOrder > item.order)) {
      sorted = false;
      break;
    }
    previousRank = rank;
    previousOrder = item.order;
  }
  if (sorted) return items;
  return items.sort((a, b) => (index.get(a.turnId) ?? 0) - (index.get(b.turnId) ?? 0) || a.order - b.order);
}

function upsertSortedTurn(turns: readonly Turn[], turn: Turn, i: number): { turns: Turn[]; reordered: boolean } {
  const prev = turns[i];
  if (prev) {
    const next = turns.slice();
    next[i] = turn;
    if (prev.index === turn.index) return { turns: next, reordered: false };
    next.sort((a, b) => a.index - b.index);
    return { turns: next, reordered: true };
  }
  const last = turns[turns.length - 1];
  if (!last || last.index <= turn.index) {
    return { turns: [...turns, turn], reordered: false };
  }
  const next = [...turns, turn].sort((a, b) => a.index - b.index);
  return { turns: next, reordered: true };
}

function upsertSortedItem(items: readonly Item[], turns: readonly Turn[], item: Item, existingIdx: number): Item[] {
  const prev = items[existingIdx];
  if (prev) {
    const next = items.slice();
    next[existingIdx] = item;
    if (prev.turnId === item.turnId && prev.order === item.order) {
      return next;
    }
    return sortItems(next, turns);
  }
  const last = items[items.length - 1];
  if (!last) return [item];
  if (last.turnId === item.turnId) {
    if (last.order <= item.order) return [...items, item];
  } else {
    const lastRank = turnRankLookup(turns, last.turnId);
    const nextRank = turnRankLookup(turns, item.turnId);
    if (lastRank < nextRank || (lastRank === nextRank && last.order <= item.order)) {
      return [...items, item];
    }
  }
  return sortItems([...items, item], turns);
}

type ConversationEvent = Extract<HostEvent, { type: "turn.upserted" | "item.upserted" | "item.removed" }> | StreamDelta;

function extendStreamText(current: string, { offset, delta }: StreamDelta): string | null {
  const overlap = current.length - offset;
  if (overlap < 0) return null;
  if (overlap >= delta.length) return current;
  // HTTP can include the first part of a delta before SSE publishes the whole batch.
  if (overlap > 0 && !current.endsWith(delta.slice(0, overlap))) return null;
  return current + delta.slice(overlap);
}

function updateStreamingItem(item: Item, event: StreamDelta): Item | null | undefined {
  if (event.field === "text" && (item.kind === "agent_message" || item.kind === "reasoning") && item.streaming) {
    const text = extendStreamText(item.text, event);
    if (text === null) return null;
    return text === item.text ? undefined : { ...item, text };
  }
  if (event.field === "output" && item.kind === "tool_call" && item.status === "running") {
    if (event.replace) {
      return {
        ...item,
        output: event.delta,
        ...(event.outputTruncated !== undefined ? { outputTruncated: event.outputTruncated } : {}),
        ...(event.outputTotalBytes !== undefined ? { outputTotalBytes: event.outputTotalBytes } : {}),
      };
    }
    const output = extendStreamText(item.output, event);
    if (output === null) return null;
    return output === item.output ? undefined : { ...item, output };
  }
  return undefined;
}

function mergeItem(current: Item | undefined, next: Item): Item {
  // Conversation reads include unflushed text and can get ahead of the SSE replay.
  if (next.kind === "agent_message" || next.kind === "reasoning") {
    if (current?.kind === next.kind && next.streaming) {
      if (!current.streaming) return current;
      if (current.text.startsWith(next.text)) return { ...next, text: current.text };
    }
  } else if (next.kind === "tool_call" && current?.kind === next.kind) {
    if (next.status === "running") {
      if (current.status !== "running") return current;
      if (current.output.startsWith(next.output)) return { ...next, output: current.output };
    } else if (next.detailOmitted && !current.detailOmitted && current.status === next.status) {
      // Preserve already-hydrated full tool_call details across compact refreshes / SSE replays.
      return current;
    }
  } else if (next.kind === "permission_request" || next.kind === "question") {
    if (current?.kind === next.kind && current.status !== "pending" && next.status === "pending") return current;
  } else if (next.kind === "follow_up" && current?.kind === "follow_up" && current.revision > next.revision) {
    return current;
  }
  return next;
}

function mergeConversationDelta(base: ConversationState, patch: Conversation) {
  // On resume a quiet thread often has only a cursor advance or a single updated reply.
  // Keep the paged history in place unless the Host actually changed its ordering.
  let turns = base.turns;
  let orderStable = !patch.turns.length;
  const turn = patch.turns[0];
  if (patch.turns.length === 1 && turn) {
    const index = turns.findLastIndex((t) => t.id === turn.id);
    orderStable = turns[index]?.index === turn.index;
    turns = upsertSortedTurn(turns, turn, index).turns;
  } else if (patch.turns.length) {
    const byId = new Map(turns.map((turn) => [turn.id, turn]));
    for (const turn of patch.turns) byId.set(turn.id, turn);
    turns = [...byId.values()].sort((a, b) => a.index - b.index);
  }
  if (!patch.removedItemIds?.length && patch.items.length <= 1 && orderStable) {
    const incoming = patch.items[0];
    if (!incoming) return { turns, items: base.items };
    const index = base.items.findLastIndex((item) => item.id === incoming.id);
    const merged = mergeItem(base.items[index], incoming);
    const items = merged === base.items[index] ? base.items : upsertSortedItem(base.items, turns, merged, index);
    return { turns, items };
  }
  const removed = new Set(patch.removedItemIds);
  const byId = new Map<string, Item>();
  for (const item of base.items) {
    if (!removed.has(item.id)) byId.set(item.id, item);
  }
  for (const item of patch.items) {
    if (!removed.has(item.id)) byId.set(item.id, mergeItem(byId.get(item.id), item));
  }
  return { turns, items: sortItems([...byId.values()], turns) };
}

function projectConversation(c: ConversationState, event: ConversationEvent): ConversationState {
  if (event.type === "turn.upserted") {
    const index = c.turns.findLastIndex((t) => t.id === event.turn.id);
    const current = c.turns[index];
    if (c.hasNewer && !current) return c;
    if (current && current.status !== "running" && event.turn.status === "running") return c;
    const { turns, reordered } = upsertSortedTurn(c.turns, event.turn, index);
    const items = reordered ? sortItems(c.items.slice(), turns) : c.items;
    const seq = "seq" in event && typeof event.seq === "number" ? Math.max(c.seq ?? 0, event.seq) : c.seq;
    const oldestTurnIndex = c.oldestTurnIndex ?? turns[0]?.index ?? null;
    const newestTurnIndex = turns[turns.length - 1]?.index ?? c.newestTurnIndex ?? null;
    const hint: ConversationChangeHint = current
      ? reordered
        ? { kind: "replay", turnId: event.turn.id }
        : { kind: "replace", turnId: event.turn.id }
      : c.turns.length > 0 && turns[0]?.id === event.turn.id
        ? { kind: "prepend", turnId: event.turn.id }
        : { kind: "append", turnId: event.turn.id };
    return markConversationChange(
      { ...c, turns, items, oldestTurnIndex, newestTurnIndex, ...(seq !== undefined ? { seq } : {}) },
      hint,
    );
  }
  if (event.type === "item.removed") {
    const seq = "seq" in event && typeof event.seq === "number" ? Math.max(c.seq ?? 0, event.seq) : c.seq;
    const removedIndex = c.items.findLastIndex((item) => item.id === event.itemId);
    const removed = removedIndex >= 0 ? c.items[removedIndex] : undefined;
    const items = c.items.filter((item) => item.id !== event.itemId);
    if (!removed) return seq !== c.seq ? { ...c, ...(seq !== undefined ? { seq } : {}) } : c;
    return markConversationChange(
      { ...c, items, ...(seq !== undefined ? { seq } : {}) },
      { kind: "remove", itemId: event.itemId, turnId: removed.turnId, itemIndex: removedIndex },
    );
  }
  if (event.type === "item.upserted") {
    if (c.hasNewer && !c.turns.some((t) => t.id === event.item.turnId)) return c;
    const index = c.items.findLastIndex((item) => item.id === event.item.id);
    const current = c.items[index];
    const item = mergeItem(current, event.item);
    if (item === current) return c;
    const items = upsertSortedItem(c.items, c.turns, item, index);
    const seq = "seq" in event && typeof event.seq === "number" ? Math.max(c.seq ?? 0, event.seq) : c.seq;
    const appended = index === -1 && items.at(-1)?.id === item.id;
    return markConversationChange(
      { ...c, items, ...(seq !== undefined ? { seq } : {}) },
      index >= 0
        ? { kind: "replace", itemId: item.id, turnId: item.turnId, itemIndex: index }
        : appended
          ? { kind: "append", itemId: item.id, turnId: item.turnId, itemIndex: items.length - 1 }
          : { kind: "replay", itemId: item.id, turnId: item.turnId },
    );
  }

  const i = c.items.findLastIndex((item) => item.id === event.itemId);
  const item = c.items[i];
  if (!item) return c;
  const next = updateStreamingItem(item, event);
  if (!next) return c;
  const items = c.items.slice();
  items[i] = next;
  return markConversationChange(retainConversationLayout({ ...c, items }, c), {
    kind: "stream",
    itemId: event.itemId,
    turnId: item.turnId,
    itemIndex: i,
  });
}

function replayConversationEvents(
  conversation: ConversationState,
  updates: ReadonlyMap<string, ConversationEvent[]>,
  pageSeq: number | undefined,
): ConversationState {
  let next = conversation;
  for (const events of updates.values()) {
    for (const event of events) {
      if ("seq" in event && pageSeq !== undefined && event.seq <= pageSeq) continue;
      next = projectConversation(next, event);
    }
  }
  return next;
}

function updateConversation(state: HostState, agentId: string, event: ConversationEvent): HostState {
  const current = state.conversations[agentId];
  if (current?.status !== "ready") return state;
  // A focused HTTP read can finish ahead of SSE replay. Keep processing the
  // Host event for other projections, but don't undo a newer conversation.
  if ("seq" in event && current.seq !== undefined && event.seq <= current.seq) return state;
  const next = projectConversation(current, event);
  if (next === current) return state;
  return { ...state, conversations: { ...state.conversations, [agentId]: next } };
}

function omitKey<T>(record: Readonly<Record<string, T>> | undefined, key: string): Record<string, T> {
  if (!record || !(key in record)) return { ...(record ?? {}) };
  const next = { ...record };
  delete next[key];
  return next;
}

function companionOutboxReceiptMessageId(item: CompanionOutboxItem): string | null {
  const raw = item.receipt?.result?.messageId;
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function isCompanionOutboxSettledByMessage(item: CompanionOutboxItem, msg: CompanionPublicMessage): boolean {
  if (item.companionId !== msg.companionId) return false;
  if (msg.clientCommandId && msg.clientCommandId === item.commandId) return true;
  const receiptMsgId = companionOutboxReceiptMessageId(item);
  if (receiptMsgId && receiptMsgId === msg.messageId) return true;
  if (
    item.commandType === "companion.choice.answer" &&
    item.status === "accepted" &&
    item.payload.messageId === msg.messageId &&
    msg.choices.some((c) => c.chosen)
  ) {
    return true;
  }
  return false;
}

function pruneCompanionOutboxForMessages(
  outbox: readonly CompanionOutboxItem[] | undefined,
  messages: readonly CompanionPublicMessage[],
): { kept: readonly CompanionOutboxItem[]; prunedIds: string[] } {
  if (!outbox || outbox.length === 0 || messages.length === 0) {
    return { kept: outbox ?? [], prunedIds: [] };
  }
  const kept: CompanionOutboxItem[] = [];
  const prunedIds: string[] = [];
  for (const item of outbox) {
    if (messages.some((m) => isCompanionOutboxSettledByMessage(item, m))) {
      prunedIds.push(item.commandId);
    } else {
      kept.push(item);
    }
  }
  return { kept, prunedIds };
}

function upsertSortedCompanionMessages(
  existing: readonly CompanionPublicMessage[],
  incoming: readonly CompanionPublicMessage[],
): CompanionPublicMessage[] {
  if (incoming.length === 0) return existing.slice();
  if (incoming.length === 1) {
    const [msg] = incoming;
    if (msg) {
      const last = existing[existing.length - 1];
      if (!last || msg.seq > last.seq) {
        return [...existing, msg];
      }
      if (last.messageId === msg.messageId && last.seq === msg.seq) {
        const next = existing.slice();
        next[next.length - 1] = msg;
        return next;
      }
    }
  }
  const byId = new Map<string, CompanionPublicMessage>();
  for (const m of existing) byId.set(m.messageId, m);
  for (const m of incoming) byId.set(m.messageId, m);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

type CompanionMessageEvent = Extract<HostEvent, { type: "companion.message.upserted" | "companion.message.removed" }>;

function projectCompanionMessage(
  current: CompanionConversationState,
  event: CompanionMessageEvent,
): CompanionConversationState {
  if (current.status !== "ready" || (current.seq !== undefined && event.seq <= current.seq)) return current;
  let messages: CompanionPublicMessage[];
  if (event.type === "companion.message.removed") {
    messages = current.messages.filter((m) => m.messageId !== event.messageId);
    if (messages.length === current.messages.length) return current;
  } else {
    const msg = event.message;
    if (
      current.hasNewer &&
      current.newestSeq !== null &&
      msg.seq > current.newestSeq &&
      !current.messages.some((m) => m.messageId === msg.messageId)
    ) {
      return { ...current, seq: event.seq };
    }
    messages = upsertSortedCompanionMessages(current.messages, [msg]);
  }
  return {
    ...current,
    messages,
    oldestSeq: messages[0]?.seq ?? null,
    newestSeq: messages.at(-1)?.seq ?? null,
    seq: event.seq,
  };
}

function pruneDeletedWorkspaces(s: HostState, workspaceIds: ReadonlySet<string>, deletedProjectId?: string): HostState {
  const projects = deletedProjectId ? s.projects.filter((p) => p.id !== deletedProjectId) : s.projects;
  if (workspaceIds.size === 0 && !deletedProjectId) return s;

  let workspacesChanged = false;
  const workspaces: Workspace[] = [];
  for (const w of s.workspaces) {
    if (workspaceIds.has(w.id)) {
      workspacesChanged = true;
      continue;
    }
    if (w.originWorkspaceId && workspaceIds.has(w.originWorkspaceId)) {
      workspacesChanged = true;
      workspaces.push({ ...w, originWorkspaceId: null });
    } else {
      workspaces.push(w);
    }
  }

  const deletedAgentIds = new Set<string>();
  let deletedArchivedAgents = 0;
  for (const a of s.agents) {
    if (workspaceIds.has(a.workspaceId)) {
      deletedAgentIds.add(a.id);
      if (a.archived) deletedArchivedAgents += 1;
    }
  }

  const agents = deletedAgentIds.size > 0 ? s.agents.filter((a) => !deletedAgentIds.has(a.id)) : s.agents;
  const archivedAgentTotal =
    s.archivedAgentTotal !== undefined && deletedArchivedAgents > 0
      ? Math.max(0, s.archivedAgentTotal - deletedArchivedAgents)
      : s.archivedAgentTotal;

  let conversations = s.conversations;
  if (deletedAgentIds.size > 0) {
    let convChanged = false;
    const nextConvs: Record<string, ConversationState> = {};
    for (const [k, v] of Object.entries(s.conversations)) {
      if (deletedAgentIds.has(k)) {
        convChanged = true;
      } else {
        nextConvs[k] = v;
      }
    }
    if (convChanged) conversations = nextConvs;
  }

  const schedules =
    workspaceIds.size > 0
      ? s.schedules.filter((sched) => sched.workspaceId === null || !workspaceIds.has(sched.workspaceId))
      : s.schedules;
  const runs =
    workspaceIds.size > 0 || deletedAgentIds.size > 0
      ? s.runs.filter(
          (run) =>
            (run.workspaceId === null || !workspaceIds.has(run.workspaceId)) &&
            (run.agentId === null || !deletedAgentIds.has(run.agentId)),
        )
      : s.runs;

  let changesByWorkspace = s.changesByWorkspace;
  if (workspaceIds.size > 0) {
    let chChanged = false;
    const nextChanges: Partial<Record<string, ChangesState>> = {};
    for (const [k, v] of Object.entries(s.changesByWorkspace)) {
      if (workspaceIds.has(k)) {
        chChanged = true;
      } else if (v !== undefined) {
        nextChanges[k] = v;
      }
    }
    if (chChanged) changesByWorkspace = nextChanges;
  }

  let specs = s.specs;
  if (s.specs && (workspaceIds.size > 0 || deletedProjectId)) {
    const keptSpecs = s.specs.filter(
      (sp) =>
        !(sp.workspaceId !== null && workspaceIds.has(sp.workspaceId)) &&
        !(deletedProjectId !== undefined && sp.projectId === deletedProjectId),
    );
    if (keptSpecs.length !== s.specs.length) specs = keptSpecs;
  }

  const notifications =
    s.notifications && (workspaceIds.size > 0 || deletedAgentIds.size > 0)
      ? s.notifications.filter(
          (n) =>
            (!n.workspaceId || !workspaceIds.has(n.workspaceId)) && (!n.agentId || !deletedAgentIds.has(n.agentId)),
        )
      : s.notifications;
  const terminals =
    s.terminals && workspaceIds.size > 0
      ? s.terminals.filter((term) => !workspaceIds.has(term.workspaceId))
      : s.terminals;
  const browserSessions =
    s.browserSessions && workspaceIds.size > 0
      ? s.browserSessions.filter((b) => !b.workspaceId || !workspaceIds.has(b.workspaceId))
      : s.browserSessions;
  const computerSessions =
    s.computerSessions && (workspaceIds.size > 0 || deletedAgentIds.size > 0)
      ? s.computerSessions.filter(
          (c) =>
            (!c.workspaceId || !workspaceIds.has(c.workspaceId)) && (!c.agentId || !deletedAgentIds.has(c.agentId)),
        )
      : s.computerSessions;
  const assignments =
    s.assignments && (workspaceIds.size > 0 || deletedAgentIds.size > 0)
      ? s.assignments.filter(
          (a) =>
            !workspaceIds.has(a.targetWorkspaceId) &&
            !deletedAgentIds.has(a.fromAgent.agentId) &&
            (!a.toAgent || !deletedAgentIds.has(a.toAgent.agentId)),
        )
      : s.assignments;
  const reports =
    s.reports && deletedAgentIds.size > 0 ? s.reports.filter((r) => !deletedAgentIds.has(r.agentId)) : s.reports;
  const crossQuestions =
    s.crossQuestions && deletedAgentIds.size > 0
      ? s.crossQuestions.filter(
          (q) => !deletedAgentIds.has(q.fromAgent.agentId) && !deletedAgentIds.has(q.toAgent.agentId),
        )
      : s.crossQuestions;

  let pendingPreviews = s.pendingPreviews;
  if (s.pendingPreviews && deletedAgentIds.size > 0) {
    let previewChanged = false;
    const nextPreviews: Record<string, AgentPendingPreview> = {};
    for (const [aid, preview] of Object.entries(s.pendingPreviews)) {
      if (deletedAgentIds.has(aid)) previewChanged = true;
      else nextPreviews[aid] = preview;
    }
    if (previewChanged) pendingPreviews = nextPreviews;
  }

  return {
    ...s,
    projects,
    workspaces: workspacesChanged ? workspaces : s.workspaces,
    agents,
    ...(archivedAgentTotal !== undefined ? { archivedAgentTotal } : {}),
    conversations,
    schedules,
    runs,
    changesByWorkspace,
    ...(pendingPreviews !== undefined ? { pendingPreviews } : {}),
    ...(specs !== undefined ? { specs } : {}),
    ...(notifications !== undefined ? { notifications } : {}),
    ...(terminals !== undefined ? { terminals } : {}),
    ...(browserSessions !== undefined ? { browserSessions } : {}),
    ...(computerSessions !== undefined ? { computerSessions } : {}),
    ...(assignments !== undefined ? { assignments } : {}),
    ...(reports !== undefined ? { reports } : {}),
    ...(crossQuestions !== undefined ? { crossQuestions } : {}),
  };
}

/** Applies one durable event. Pure; exported for tests. */
export function applyEvent(state: HostState, e: HostEvent): HostState {
  if (e.seq <= state.seq) return state;
  const s: HostState = { ...state, seq: e.seq };
  switch (e.type) {
    case "host.cursor":
      return s;
    case "library.upserted":
      return { ...s, library: upsert(s.library, e.entry, (entry) => entry.id === e.entry.id) };
    case "library.removed":
      return { ...s, library: s.library.filter((entry) => entry.id !== e.entryId) };
    case "library.settings.updated":
      return { ...s, librarySettings: e.settings };
    case "preferences.updated":
      return { ...s, userPreferences: e.preferences };
    case "host.permissions.updated":
      return { ...s, permissionSettings: e.settings };
    case "host.autoResume.updated":
      return { ...s, autoResumeSettings: e.settings };
    case "host.worktreeDiscovery.updated":
      return { ...s, worktreeDiscoverySettings: e.settings };
    case "executors.updated":
      return { ...s, executors: preserveHydratedExecutorModels(s.executors, e.executors) };
    case "project.upserted":
      return { ...s, projects: upsert(s.projects, e.project, (p) => p.id === e.project.id) };
    case "project.deleted": {
      const wsIds = new Set(s.workspaces.filter((w) => w.projectId === e.projectId).map((w) => w.id));
      return pruneDeletedWorkspaces(s, wsIds, e.projectId);
    }
    case "workspace.upserted":
      return { ...s, workspaces: upsert(s.workspaces, e.workspace, (w) => w.id === e.workspace.id) };
    case "workspace.deleted":
      return pruneDeletedWorkspaces(s, new Set([e.workspaceId]));
    case "agent.upserted": {
      const prev = s.agents.find((a) => a.id === e.agent.id);
      let archivedAgentTotal = s.archivedAgentTotal;
      if (archivedAgentTotal !== undefined && prev && prev.archived !== e.agent.archived) {
        archivedAgentTotal = Math.max(0, archivedAgentTotal + (e.agent.archived ? 1 : -1));
      }
      const nextPreviews =
        !e.agent.attention && s.pendingPreviews?.[e.agent.id]
          ? omitKey(s.pendingPreviews, e.agent.id)
          : s.pendingPreviews;
      return {
        ...s,
        agents: upsert(s.agents, e.agent, (a) => a.id === e.agent.id),
        ...(archivedAgentTotal !== undefined ? { archivedAgentTotal } : {}),
        ...(nextPreviews !== s.pendingPreviews ? { pendingPreviews: nextPreviews } : {}),
      };
    }
    case "schedule.upserted":
      return {
        ...s,
        schedules:
          e.schedule.deletedAt === null
            ? upsert(s.schedules, e.schedule, (schedule) => schedule.id === e.schedule.id)
            : s.schedules.filter((schedule) => schedule.id !== e.schedule.id),
        ...(e.schedule.deletedAt !== null && s.notifications
          ? { notifications: s.notifications.filter((n) => n.scheduleId !== e.schedule.id) }
          : {}),
      };
    case "run.upserted":
      return { ...s, runs: upsert(s.runs, e.run, (run) => run.id === e.run.id) };
    case "companion.defaults.updated":
      return { ...s, companionDefaults: e.defaults };
    case "companion.upserted": {
      const nextCompanions = upsert(s.companions, e.companion, (p) => p.companionId === e.companion.companionId);
      const companions = e.companion.isPrimary
        ? nextCompanions.map((p) => (p.companionId === e.companion.companionId ? p : { ...p, isPrimary: false }))
        : nextCompanions;
      const primaryCompanionId = e.companion.isPrimary
        ? e.companion.companionId
        : s.primaryCompanionId === e.companion.companionId
          ? (companions.find((p) => p.isPrimary && p.status !== "archived")?.companionId ?? null)
          : s.primaryCompanionId;
      const companionConfigs = e.config
        ? { ...(s.companionConfigs ?? {}), [e.companion.companionId]: e.config }
        : s.companionConfigs;
      return {
        ...s,
        companions,
        primaryCompanionId,
        ...(companionConfigs !== undefined ? { companionConfigs } : {}),
      };
    }
    case "companion.removed": {
      const companions = s.companions.filter((p) => p.companionId !== e.companionId);
      const primaryCompanionId =
        s.primaryCompanionId === e.companionId
          ? (companions.find((p) => p.isPrimary && p.status !== "archived")?.companionId ?? null)
          : s.primaryCompanionId;
      const nextDelegations: Record<string, readonly CompanionDelegation[]> = {};
      if (s.companionDelegations) {
        for (const [pid, list] of Object.entries(s.companionDelegations)) {
          if (pid === e.companionId) continue;
          nextDelegations[pid] = list.filter(
            (d) => d.fromCompanion.companionId !== e.companionId && d.toCompanion.companionId !== e.companionId,
          );
        }
      }
      return {
        ...s,
        companions,
        primaryCompanionId,
        companionConfigs: omitKey(s.companionConfigs, e.companionId),
        companionConversations: omitKey(s.companionConversations, e.companionId),
        companionPhases: omitKey(s.companionPhases, e.companionId),
        companionTurns: omitKey(s.companionTurns, e.companionId),
        companionPermissions: omitKey(s.companionPermissions, e.companionId),
        companionArtifacts: omitKey(s.companionArtifacts, e.companionId),
        companionWorkers: omitKey(s.companionWorkers, e.companionId),
        companionDelegations: nextDelegations,
        companionMatters: omitKey(s.companionMatters, e.companionId),
        companionTriggers: omitKey(s.companionTriggers, e.companionId),
        companionTriggerRuns: omitKey(s.companionTriggerRuns, e.companionId),
        companionMemoryRuns: omitKey(s.companionMemoryRuns, e.companionId),
        companionMemoryUpdates: omitKey(s.companionMemoryUpdates, e.companionId),
        companionNotifications: omitKey(s.companionNotifications, e.companionId),
        companionOutbox: omitKey(s.companionOutbox, e.companionId),
        companionDrafts: omitKey(s.companionDrafts, e.companionId),
        companionHotMemory: omitKey(s.companionHotMemory, e.companionId),
        ...(s.notifications ? { notifications: s.notifications.filter((n) => n.companionId !== e.companionId) } : {}),
      };
    }
    case "companion.message.upserted": {
      const msg = e.message;
      const prevConvs = s.companionConversations ?? {};
      const curConv = prevConvs[msg.companionId];
      const nextConv = curConv && projectCompanionMessage(curConv, e);
      const nextConvs = nextConv && nextConv !== curConv ? { ...prevConvs, [msg.companionId]: nextConv } : prevConvs;
      let nextPhases = s.companionPhases;
      if (
        nextPhases?.[msg.companionId]?.turnId === msg.turnId &&
        msg.role === "companion" &&
        msg.intent !== "progress"
      ) {
        nextPhases = omitKey(nextPhases, msg.companionId);
      }
      const companionIdx = s.companions.findIndex((p) => p.companionId === msg.companionId);
      let nextCompanions = s.companions;
      const wasAlreadyInConv = Boolean(
        curConv?.status === "ready" && curConv.messages.some((m) => m.messageId === msg.messageId),
      );
      const existingCompanion = companionIdx !== -1 ? s.companions[companionIdx] : undefined;
      if (existingCompanion) {
        // Progress deltas remain in the conversation projection so the active stream can
        // render its milestone label. They do not belong in the inbox summary though.
        // Keeping them out prevents every token-sized update from invalidating the
        // Companion list and the Workbench chrome.
        const summaryMessage = msg.role !== "system" && msg.intent !== "progress";
        const currentPreview = existingCompanion.latestMessage;
        // Once the clipped list preview has reached its ellipsis, appending to the same
        // streamed message cannot change the visible summary. Skip the markdown cleanup
        // pass until a later message or attachment changes the summary identity.
        const previewIsStable =
          summaryMessage &&
          currentPreview !== null &&
          currentPreview.createdAt === msg.createdAt &&
          currentPreview.role === msg.role &&
          currentPreview.text.length === 160 &&
          currentPreview.text.endsWith("…") &&
          msg.artifacts.length === 0 &&
          msg.text.length > currentPreview.text.length;
        const preview = previewIsStable ? null : companionMessagePreview(msg);
        const newerActivity = summaryMessage && (existingCompanion.latestActivityAt ?? 0) < msg.createdAt;
        const newerPreview =
          preview !== null &&
          (!currentPreview ||
            (currentPreview.createdAt <= msg.createdAt &&
              (currentPreview.createdAt !== preview.createdAt ||
                currentPreview.role !== preview.role ||
                currentPreview.text !== preview.text ||
                currentPreview.attachment !== preview.attachment)));
        const isNewUnreadCompanionMsg =
          !wasAlreadyInConv &&
          msg.role === "companion" &&
          msg.intent !== "progress" &&
          msg.seq > (existingCompanion.lastReadSeq ?? 0);
        if (newerActivity || newerPreview || isNewUnreadCompanionMsg) {
          const copy = s.companions.slice();
          copy[companionIdx] = {
            ...existingCompanion,
            ...(newerActivity ? { latestActivityAt: msg.createdAt } : {}),
            ...(newerPreview ? { latestMessage: preview } : {}),
            ...(isNewUnreadCompanionMsg ? { unreadCount: (existingCompanion.unreadCount ?? 0) + 1 } : {}),
          };
          nextCompanions = copy;
        }
      }
      let nextArtifacts = s.companionArtifacts;
      const prevArtifactList = nextArtifacts?.[msg.companionId];
      if (msg.artifacts.length > 0 && prevArtifactList) {
        const byId = new Map(prevArtifactList.map((a) => [a.artifactId, a]));
        for (const a of msg.artifacts) byId.set(a.artifactId, a);
        const merged = [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
        nextArtifacts = { ...nextArtifacts, [msg.companionId]: merged };
      }
      const prevOutbox = s.companionOutbox;
      let nextOutbox = prevOutbox;
      const existingOutbox = prevOutbox?.[msg.companionId];
      if (existingOutbox && existingOutbox.length > 0) {
        const { kept, prunedIds } = pruneCompanionOutboxForMessages(existingOutbox, [msg]);
        if (prunedIds.length > 0) {
          nextOutbox =
            kept.length > 0 ? { ...prevOutbox, [msg.companionId]: kept } : omitKey(prevOutbox, msg.companionId);
        }
      }
      return {
        ...s,
        companions: nextCompanions,
        companionConversations: nextConvs,
        ...(nextPhases !== undefined ? { companionPhases: nextPhases } : {}),
        ...(nextArtifacts !== s.companionArtifacts ? { companionArtifacts: nextArtifacts } : {}),
        ...(nextOutbox !== prevOutbox ? { companionOutbox: nextOutbox } : {}),
      };
    }
    case "companion.message.removed": {
      const prevConvs = s.companionConversations ?? {};
      const curConv = prevConvs[e.companionId];
      const next = curConv && projectCompanionMessage(curConv, e);
      return next && next !== curConv ? { ...s, companionConversations: { ...prevConvs, [e.companionId]: next } } : s;
    }
    case "companion.permission.upserted": {
      const prevPerms = s.companionPermissions ?? {};
      const existing = prevPerms[e.permission.companionId] ?? [];
      const nextList = upsert(existing, e.permission, (p) => p.requestId === e.permission.requestId).sort(
        (a, b) => a.createdAt - b.createdAt,
      );
      return {
        ...s,
        companionPermissions: { ...prevPerms, [e.permission.companionId]: nextList },
      };
    }
    case "companion.permission.resolved": {
      const prevPerms = s.companionPermissions ?? {};
      const existing = prevPerms[e.companionId];
      if (!existing || existing.length === 0) return s;
      const nextList = existing.filter((p) => p.requestId !== e.requestId);
      return {
        ...s,
        companionPermissions:
          nextList.length > 0 ? { ...prevPerms, [e.companionId]: nextList } : omitKey(prevPerms, e.companionId),
      };
    }
    case "companion.turn.upserted": {
      const prevTurns = s.companionTurns ?? {};
      const existing = prevTurns[e.turn.companionId] ?? [];
      const nextList = upsert(existing, e.turn, (t) => t.turnId === e.turn.turnId)
        .sort((a, b) => b.queuedAt - a.queuedAt || (a.turnId === b.turnId ? 0 : b.turnId < a.turnId ? -1 : 1))
        .slice(0, 200);
      let nextPhases = s.companionPhases;
      const hasActiveTurn = nextList.some((t) => t.status === "queued" || t.status === "running");
      const phase = nextPhases?.[e.turn.companionId];
      if (
        nextPhases &&
        phase &&
        e.turn.status !== "queued" &&
        e.turn.status !== "running" &&
        (phase.turnId === e.turn.turnId || !hasActiveTurn)
      ) {
        nextPhases = omitKey(nextPhases, e.turn.companionId);
      }
      return {
        ...s,
        companionTurns: { ...prevTurns, [e.turn.companionId]: nextList },
        ...(nextPhases !== undefined ? { companionPhases: nextPhases } : {}),
      };
    }
    case "companion.worker.upserted": {
      const prevWorkers = s.companionWorkers ?? {};
      const existing = prevWorkers[e.worker.companionId] ?? [];
      const nextList = upsert(existing, e.worker, (w) => w.workerId === e.worker.workerId).sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
      return {
        ...s,
        companionWorkers: { ...prevWorkers, [e.worker.companionId]: nextList },
      };
    }
    case "companion.delegation.upserted": {
      const prevDelegations = s.companionDelegations ?? {};
      const nextDelegations = { ...prevDelegations };
      const hostId = s.host?.id;
      const targetCompanionIds = new Set<string>();
      if (!hostId || e.delegation.fromCompanion.hostId === hostId)
        targetCompanionIds.add(e.delegation.fromCompanion.companionId);
      if (hostId && e.delegation.toCompanion.hostId === hostId)
        targetCompanionIds.add(e.delegation.toCompanion.companionId);
      if (targetCompanionIds.size === 0) targetCompanionIds.add(e.delegation.fromCompanion.companionId);
      for (const pid of targetCompanionIds) {
        const existing = nextDelegations[pid] ?? [];
        nextDelegations[pid] = upsert(existing, e.delegation, (d) => d.delegationId === e.delegation.delegationId).sort(
          (a, b) => b.updatedAt - a.updatedAt,
        );
      }
      return {
        ...s,
        companionDelegations: nextDelegations,
      };
    }
    case "companion.matter.upserted": {
      const prevMatters = s.companionMatters ?? {};
      const existing = prevMatters[e.matter.companionId] ?? [];
      const nextList = upsert(existing, e.matter, (m) => m.matterId === e.matter.matterId).sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
      return {
        ...s,
        companionMatters: { ...prevMatters, [e.matter.companionId]: nextList },
      };
    }
    case "companion.trigger.upserted": {
      const prevTriggers = s.companionTriggers ?? {};
      const existing = prevTriggers[e.trigger.companionId] ?? [];
      const nextList = upsert(existing, e.trigger, (t) => t.triggerId === e.trigger.triggerId).sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
      return {
        ...s,
        companionTriggers: { ...prevTriggers, [e.trigger.companionId]: nextList },
      };
    }
    case "companion.triggerRun.created": {
      const prevRuns = s.companionTriggerRuns ?? {};
      const existing = prevRuns[e.run.companionId] ?? [];
      const nextList = upsert(existing, e.run, (r) => r.runId === e.run.runId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 200);
      return {
        ...s,
        companionTriggerRuns: { ...prevRuns, [e.run.companionId]: nextList },
      };
    }
    case "companion.memory.run.upserted": {
      const prevRuns = s.companionMemoryRuns ?? {};
      const existing = prevRuns[e.run.companionId] ?? [];
      const nextList = upsert(existing, e.run, (r) => r.runId === e.run.runId).sort(
        (a, b) => b.createdAt - a.createdAt,
      );
      return {
        ...s,
        companionMemoryRuns: { ...prevRuns, [e.run.companionId]: nextList },
      };
    }
    case "companion.memory.updated": {
      const changed = s.companions.find((c) => c.companionId === e.companionId);
      const companions =
        changed && changed.memoryRevision !== e.memoryRevision
          ? s.companions.map((c) => (c === changed ? { ...c, memoryRevision: e.memoryRevision } : c))
          : s.companions;
      const prevConfigs = s.companionConfigs ?? {};
      const curCfg = prevConfigs[e.companionId];
      return {
        ...s,
        companions,
        companionMemoryUpdates: {
          ...s.companionMemoryUpdates,
          [e.companionId]: {
            seq: e.seq,
            archiveChanged: e.changedFiles.some((path) => path.startsWith("memory/.archive/")),
          },
        },
        ...(curCfg && curCfg.memoryRevision !== e.memoryRevision
          ? { companionConfigs: { ...prevConfigs, [e.companionId]: { ...curCfg, memoryRevision: e.memoryRevision } } }
          : {}),
      };
    }
    case "companion.notification.delivered": {
      const prevNotifs = s.companionNotifications ?? {};
      const existing = prevNotifs[e.delivery.companionId] ?? [];
      const nextList = upsert(existing, e.delivery, (d) => d.deliveryId === e.delivery.deliveryId)
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, 200);
      return {
        ...s,
        companionNotifications: { ...prevNotifs, [e.delivery.companionId]: nextList },
      };
    }
    case "turn.upserted":
      return updateConversation(s, e.turn.agentId, e);
    case "item.upserted": {
      const next = updateConversation(s, e.item.agentId, e);
      if (e.item.kind === "permission_request" || e.item.kind === "question") {
        // A conversation read or command receipt may already have settled this prompt.
        // A stale replay must not offer it again in the mobile inbox.
        const preview = projectAgentPendingPreview(e.item);
        const curPreviews = next.pendingPreviews ?? {};
        if (preview) {
          const current = next.conversations[e.item.agentId]?.items.findLast((it) => it.id === e.item.id);
          if (current?.kind === e.item.kind && current.status !== "pending") return next;
          return { ...next, pendingPreviews: { ...curPreviews, [e.item.agentId]: preview } };
        }
        if (curPreviews[e.item.agentId]?.requestId === e.item.requestId) {
          return { ...next, pendingPreviews: omitKey(curPreviews, e.item.agentId) };
        }
      }
      return next;
    }
    case "item.removed":
      return updateConversation(s, e.agentId, e);
    case "assignment.upserted": {
      const previous = s.assignments?.find((a) => a.id === e.assignment.id);
      const assignments = upsert(s.assignments ?? [], e.assignment, (a) => a.id === e.assignment.id);
      const pins = new Set(assignmentReportIds(e.assignment));
      const released = previous && assignmentReportIds(previous).some((id) => !pins.has(id));
      return released
        ? { ...s, assignments, reports: projectAgentReports(s.reports ?? [], assignments) }
        : { ...s, assignments };
    }
    case "report.created":
      return {
        ...s,
        reports: projectAgentReports(
          upsert(s.reports ?? [], e.report, (r) => r.id === e.report.id),
          s.assignments ?? [],
        ),
      };
    case "crossQuestion.upserted":
      return { ...s, crossQuestions: upsert(s.crossQuestions ?? [], e.question, (q) => q.id === e.question.id) };
    case "worktreeOp.upserted":
      return { ...s, worktreeOps: upsert(s.worktreeOps ?? [], e.operation, (op) => op.id === e.operation.id) };
    case "peer.upserted":
      return { ...s, peerHosts: upsert(s.peerHosts ?? [], e.peer, (p) => p.hostId === e.peer.hostId) };
    case "peer.removed":
      return { ...s, peerHosts: (s.peerHosts ?? []).filter((p) => p.hostId !== e.hostId) };
    case "computer.session.upserted":
      return {
        ...s,
        computerSessions: upsert(s.computerSessions ?? [], e.session, (sess) => sess.id === e.session.id),
      };
    case "computer.session.removed":
      return {
        ...s,
        computerSessions: (s.computerSessions ?? []).filter((sess) => sess.id !== e.sessionId),
      };
    case "computer.handoff.requested": {
      const list = s.computerSessions ?? [];
      const idx = list.findIndex((sess) => sess.id === e.sessionId);
      const existingSession = idx === -1 ? undefined : list[idx];
      if (!existingSession) return s;
      const computerSessions = list.slice();
      computerSessions[idx] = { ...existingSession, state: "handoff_waiting", handoff: e.handoff };
      return { ...s, computerSessions };
    }
    case "computer.settings.upserted":
      return { ...s, computerSettings: e.settings };
    case "terminal.upserted":
      return {
        ...s,
        terminals: upsert(s.terminals ?? [], e.terminal, (t) => t.id === e.terminal.id),
      };
    case "terminal.removed":
      return {
        ...s,
        terminals: (s.terminals ?? []).filter((t) => t.id !== e.terminalId),
      };
    case "browser.session.upserted":
      return {
        ...s,
        browserSessions: upsert(s.browserSessions ?? [], e.session, (sess) => sess.id === e.session.id),
      };
    case "browser.session.removed":
      return {
        ...s,
        browserSessions: (s.browserSessions ?? []).filter((sess) => sess.id !== e.sessionId),
      };
    case "browser.handoff.requested": {
      const list = s.browserSessions ?? [];
      const idx = list.findIndex((sess) => sess.id === e.sessionId);
      const existingSession = idx === -1 ? undefined : list[idx];
      if (!existingSession) return s;
      const browserSessions = list.slice();
      browserSessions[idx] = { ...existingSession, state: "handoff_waiting", handoff: e.handoff };
      return { ...s, browserSessions };
    }
    case "vault.updated":
      return { ...s, vaultCredentials: e.credentials };
    case "profiles.updated":
      return { ...s, agentProfiles: e.profiles };
    case "bindings.updated":
      return { ...s, executorBindings: e.bindings };
    case "pools.updated":
      return { ...s, accountPools: e.pools };
    case "spec.upserted":
      return {
        ...s,
        specs: upsert(s.specs ?? [], e.spec, (sp) => sp.id === e.spec.id).sort((a, b) => b.updatedAt - a.updatedAt),
      };
    case "spec.removed":
      return {
        ...s,
        specs: (s.specs ?? []).filter((sp) => sp.id !== e.specId),
      };
    case "notification.upserted": {
      const cur = s.notifications ?? [];
      if (e.notification.dismissedAt !== null) {
        return { ...s, notifications: cur.filter((n) => n.id !== e.notification.id) };
      }
      const next = upsert(cur, e.notification, (n) => n.id === e.notification.id)
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
        .slice(0, 200);
      return { ...s, notifications: next };
    }
    case "notification.removed":
      return {
        ...s,
        notifications: (s.notifications ?? []).filter((n) => n.id !== e.notificationId),
      };
    case "notifications.cleared": {
      const removed = new Set(e.ids);
      return {
        ...s,
        notifications: (s.notifications ?? []).filter((n) => !removed.has(n.id)),
      };
    }
    case "turn.usage.updated": {
      const agentIdx = s.agents.findIndex((a) => a.id === e.usage.agentId);
      let agents = s.agents;
      const curAgent = agentIdx !== -1 ? s.agents[agentIdx] : undefined;
      if (curAgent) {
        const prevCtxTokens =
          typeof curAgent.lastContextUsage?.contextTokens === "number" && curAgent.lastContextUsage.contextTokens > 0
            ? curAgent.lastContextUsage.contextTokens
            : null;
        const nextContextUsage = {
          ...e.usage,
          breakdownAvailable: true,
          ...(prevCtxTokens !== null ? { contextTokens: prevCtxTokens } : {}),
        };
        const nextBasicUsage =
          prevCtxTokens !== null
            ? {
                inputTokens: prevCtxTokens,
                outputTokens: 0,
                contextWindow: e.usage.contextWindow ?? curAgent.usage?.contextWindow ?? null,
                updatedAt: e.usage.updatedAt,
              }
            : e.usage;
        agents = s.agents.slice();
        agents[agentIdx] = { ...curAgent, lastContextUsage: nextContextUsage, usage: nextBasicUsage };
      }
      const conv = s.conversations[e.usage.agentId];
      if (!conv || conv.status !== "ready") {
        return agents === s.agents ? s : { ...s, agents };
      }
      const turnIdx = conv.turns.findIndex((t) => t.id === e.usage.turnId);
      const curTurn = turnIdx !== -1 ? conv.turns[turnIdx] : undefined;
      if (!curTurn) {
        return agents === s.agents ? s : { ...s, agents };
      }
      const turns = conv.turns.slice();
      turns[turnIdx] = { ...curTurn, usage: e.usage };
      return {
        ...s,
        agents,
        conversations: { ...s.conversations, [e.usage.agentId]: { ...conv, turns } },
      };
    }
  }
}

/** Applies an ephemeral software progress or log frame from SSE. */
export function applySoftwareEvent(state: HostState, e: SoftwareStreamEvent): HostState {
  if (e.type === "agentSoftware.updated") {
    const list = state.agentSoftware ?? [];
    const prev = list.find((row) => row.executor === e.status.executor);
    const opChanged = prev?.operationId !== e.status.operationId;
    const prevLogs = state.agentSoftwareLogs ?? {};
    const nextLogs = opChanged ? { ...prevLogs, [e.status.executor]: [...e.status.logTail] } : prevLogs;
    return {
      ...state,
      agentSoftware: upsert(list, e.status, (row) => row.executor === e.status.executor),
      agentSoftwareLogs: nextLogs,
    };
  }
  const prevLogs = state.agentSoftwareLogs ?? {};
  const existing = prevLogs[e.executor] ?? [];
  const next = [...existing, e.line].slice(-200);
  return {
    ...state,
    agentSoftwareLogs: { ...prevLogs, [e.executor]: next },
  };
}

/** Applies a streaming delta when it lines up with the local copy; otherwise ignores it. */
export function applyDelta(state: HostState, d: StreamDelta): HostState {
  return updateConversation(state, d.agentId, d);
}

const BASE_RECONNECT_MS = 150;
const MAX_RECONNECT_MS = 30_000;
const DEFAULT_INITIAL_TURN_LIMIT = 30;
const LAN_INITIAL_TURN_LIMIT = 15;
const CONSTRAINED_INITIAL_TURN_LIMIT = 10;
const ADJACENT_TURN_PAGE_LIMIT = 40;
const CONSTRAINED_ADJACENT_TURN_PAGE_LIMIT = 20;
const LOCAL_INITIAL_PAGE_BYTES = 3 * 1024 * 1024;
const LOCAL_ADJACENT_PAGE_BYTES = 4 * 1024 * 1024;
const LAN_INITIAL_PAGE_BYTES = 1024 * 1024;
const LAN_ADJACENT_PAGE_BYTES = 1536 * 1024;
const CONSTRAINED_CONVERSATION_PAGE_BYTES = 512 * 1024;
const OLDER_PREFETCH_TTL_MS = 30_000;

function initialTurnLimitForProfile(profile: StreamProfile): number {
  if (profile === "constrained") return CONSTRAINED_INITIAL_TURN_LIMIT;
  if (profile === "lan") return LAN_INITIAL_TURN_LIMIT;
  return DEFAULT_INITIAL_TURN_LIMIT;
}

function adjacentTurnLimitForProfile(profile: StreamProfile): number {
  return profile === "constrained" ? CONSTRAINED_ADJACENT_TURN_PAGE_LIMIT : ADJACENT_TURN_PAGE_LIMIT;
}

function conversationPageBytesForProfile(profile: StreamProfile, mode: "initial" | "adjacent" = "initial"): number {
  if (profile === "constrained") return CONSTRAINED_CONVERSATION_PAGE_BYTES;
  if (profile === "local") return mode === "adjacent" ? LOCAL_ADJACENT_PAGE_BYTES : LOCAL_INITIAL_PAGE_BYTES;
  return mode === "adjacent" ? LAN_ADJACENT_PAGE_BYTES : LAN_INITIAL_PAGE_BYTES;
}
const DEFAULT_MAX_RAM_CONVERSATIONS = 12;
const DEFAULT_MAX_RAM_CONVERSATION_BYTES = 8 * 1024 * 1024;
// Keep speculative tail reads within the direct-route read budget. The queue is still
// P3 and yields to interaction, while four in-flight tails cover the first mobile
// viewport without retaining a large burst of remote history.
const MAX_CONVERSATION_TAIL_PREFETCHES = 4;
const MAX_OLDER_TURN_PREFETCHES = 2;
const MAX_COMPANION_LIVE_TRACES = 8;
const MAX_IDLE_CHANGES = 16;
const VISIBILITY_STALE_IDLE_MS = 30_000;
const RECHECK_STALE_IDLE_MS = 30_000;
export const RELAY_STALE_IDLE_MS = 125_000;
const RECONNECT_STABLE_MS = 200;
const CONVERSATION_CACHE_WAIT_MS = 32;
const STALLED_TAIL_READ_MS = 5_000;
const RECOVERING_TAIL_READ_MS = 1_500;
const QUESTION_RECHECK_MS = 1_500;
const FRESH_STREAM_OPEN_GRACE_MS = 5_000;
const RECHECK_WAIT_TIMEOUT_MS = 6_500;
const DELTA_DESYNC_RESYNC_MS = 250;
const MAX_FOCUS_QUERY_IDS = 64;
const CONSTRAINED_STALE_MULTIPLIER = 2.5;

function reconnectDelay(attempt: number, explicitDelay?: number): number {
  if (explicitDelay !== undefined) return explicitDelay;
  const base = Math.min(MAX_RECONNECT_MS, BASE_RECONNECT_MS * 2 ** Math.min(attempt, 10));
  // ±20% jitter avoids thundering-herd reconnects on flaky networks.
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(base * jitter);
}

function isBrowserOffline(): boolean {
  return typeof globalThis.navigator !== "undefined" && globalThis.navigator.onLine === false;
}

/** Release network work on the deadline while a valid late cache read can still fill an empty view. */
async function waitForCache<T>(read: Promise<T | null>, deadline: number, accept?: (value: T) => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = read.then(
    (value) => {
      if (value !== null) accept?.(value);
    },
    () => {},
  );
  try {
    await Promise.race([
      done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, deadline);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function canonicalFocusKey(agentIds: readonly string[] | null): string {
  if (agentIds === null) return "*";
  if (agentIds.length === 0) return "";
  return [...new Set(agentIds)].sort().join(",");
}

const READ_ONLY_CMD_RE =
  /^\s*(?:git\s+(?:status|diff|log|show|branch|rev-parse|ls-files|describe|remote|tag)(?:\s|$)|(?:ls|cat|head|tail|rg|grep|egrep|fgrep|find|fd|pwd|wc|which|stat|file|tree|env|printenv|uname|whoami|id|ps|df|du|echo)\b|(?:pnpm|npm|yarn|bun)\s+(?:test|typecheck|lint|check)\b|vitest\b|tsc\b.*--noEmit|biome\s+check\b|eslint\b)/;
const SHELL_WRITE_OPERATOR_RE =
  /(?:>>?|\btee\b|\brm\b|\bmv\b|\bcp\b|\bmkdir\b|\btouch\b|\bsed\s+-i|\bchmod\b|\bchown\b)/;

function isReadOnlyToolExecution(item: Extract<Item, { kind: "tool_call" }>): boolean {
  if (item.toolKind !== "execute" || item.diffs.length > 0) return false;
  let cmd = "";
  if (typeof item.input === "string") {
    cmd = item.input;
  } else if (item.input && typeof item.input === "object") {
    const rec = item.input as Record<string, unknown>;
    if (typeof rec.command === "string") cmd = rec.command;
    else if (typeof rec.cmd === "string") cmd = rec.cmd;
    else if (Array.isArray(rec.argv)) cmd = rec.argv.filter((v): v is string => typeof v === "string").join(" ");
  }
  const candidate = cmd.trim() || item.title.trim();
  if (!candidate || SHELL_WRITE_OPERATOR_RE.test(candidate)) return false;
  return READ_ONLY_CMD_RE.test(candidate);
}

function sameAgentRef(a: Agent["nativeRef"], b: Agent["nativeRef"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.executor === b.executor && a.nativeId === b.nativeId;
}

function samePendingNativeFork(a: Agent["pendingNativeFork"], b: Agent["pendingNativeFork"]): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.targetSessionId === b.targetSessionId &&
    (a.fromNativeTurnId ?? null) === (b.fromNativeTurnId ?? null) &&
    (a.fromNativeEntryId ?? null) === (b.fromNativeEntryId ?? null) &&
    sameAgentRef(a.sourceNativeRef, b.sourceNativeRef)
  );
}

function sameNativeSubagent(a: Agent["nativeSubagent"], b: Agent["nativeSubagent"]): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.nativeId === b.nativeId &&
    a.ownerAgentId === b.ownerAgentId &&
    (a.parentToolCallId ?? null) === (b.parentToolCallId ?? null) &&
    (a.role ?? null) === (b.role ?? null) &&
    Boolean(a.background) === Boolean(b.background)
  );
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const la = a?.length ?? 0;
  const lb = b?.length ?? 0;
  if (la !== lb) return false;
  for (let i = 0; i < la; i++) {
    if (a?.[i] !== b?.[i]) return false;
  }
  return true;
}

function sameScopeFence(a: Agent["scopeFence"], b: Agent["scopeFence"]): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    (a.specId ?? null) === (b.specId ?? null) &&
    Boolean(a.allowCodeWrite) === Boolean(b.allowCodeWrite)
  );
}

function samePoolLease(a: Agent["poolLease"], b: Agent["poolLease"]): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.poolId === b.poolId &&
    a.memberId === b.memberId &&
    a.targetKey === b.targetKey &&
    (a.label ?? null) === (b.label ?? null) &&
    a.pinnedAt === b.pinnedAt &&
    (a.switchCount ?? 0) === (b.switchCount ?? 0)
  );
}

function sameNativeSessions(a: Agent["nativeSessions"], b: Agent["nativeSessions"]): boolean {
  const la = a?.length ?? 0;
  const lb = b?.length ?? 0;
  if (la !== lb) return false;
  for (let i = 0; i < la; i++) {
    const sa = a?.[i];
    const sb = b?.[i];
    if (!sa || !sb) return false;
    if (
      sa.executor !== sb.executor ||
      sa.nativeId !== sb.nativeId ||
      (sa.authTargetKey ?? null) !== (sb.authTargetKey ?? null) ||
      sa.lastSyncedTurnIndex !== sb.lastSyncedTurnIndex ||
      (sa.lastSyncedTurnId ?? null) !== (sb.lastSyncedTurnId ?? null) ||
      (sa.resumable ?? true) !== (sb.resumable ?? true) ||
      sa.updatedAt !== sb.updatedAt
    ) {
      return false;
    }
  }
  return true;
}

function samePendingExecutorSwitch(a: Agent["pendingExecutorSwitch"], b: Agent["pendingExecutorSwitch"]): boolean {
  if (a === b) return true;
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.itemId === b.itemId &&
    a.fromExecutor === b.fromExecutor &&
    a.fromModel === b.fromModel &&
    a.fromEffort === b.fromEffort &&
    Boolean(a.fromFast) === Boolean(b.fromFast) &&
    a.fromPermissionMode === b.fromPermissionMode &&
    (a.deltaFromTurnIndex ?? null) === (b.deltaFromTurnIndex ?? null) &&
    Boolean(a.skipContext) === Boolean(b.skipContext) &&
    a.createdAt === b.createdAt &&
    sameAgentRef(a.fromNativeRef, b.fromNativeRef) &&
    sameAgentRef(a.resumeTargetRef ?? null, b.resumeTargetRef ?? null) &&
    samePendingNativeFork(a.fromPendingNativeFork, b.fromPendingNativeFork) &&
    samePoolLease(a.fromPoolLease, b.fromPoolLease) &&
    (a.fromNativeGoal?.nativeId ?? null) === (b.fromNativeGoal?.nativeId ?? null) &&
    (a.fromNativeGoal?.status ?? null) === (b.fromNativeGoal?.status ?? null)
  );
}

function isAgentMetadataOnlyChange(prev: Agent, next: Agent): boolean {
  return (
    prev.workspaceId === next.workspaceId &&
    prev.title === next.title &&
    prev.executor === next.executor &&
    prev.model === next.model &&
    prev.effort === next.effort &&
    prev.fast === next.fast &&
    prev.permissionMode === next.permissionMode &&
    prev.parentId === next.parentId &&
    (prev.spawnedByAgentId ?? null) === (next.spawnedByAgentId ?? null) &&
    sameNativeSubagent(prev.nativeSubagent, next.nativeSubagent) &&
    prev.forkOf === next.forkOf &&
    (prev.forkMode ?? null) === (next.forkMode ?? null) &&
    (prev.forkSourceTurnId ?? null) === (next.forkSourceTurnId ?? null) &&
    samePendingNativeFork(prev.pendingNativeFork, next.pendingNativeFork) &&
    samePendingExecutorSwitch(prev.pendingExecutorSwitch, next.pendingExecutorSwitch) &&
    sameNativeSessions(prev.nativeSessions, next.nativeSessions) &&
    sameScopeFence(prev.scopeFence, next.scopeFence) &&
    sameStringArray(prev.allowedPeerHostIds, next.allowedPeerHostIds) &&
    Boolean(prev.compacting) === Boolean(next.compacting) &&
    samePoolLease(prev.poolLease, next.poolLease) &&
    prev.profile === next.profile &&
    prev.suite === next.suite &&
    builtinSkillsPoliciesEqual(prev.builtinSkills, next.builtinSkills) &&
    prev.coordinationId === next.coordinationId &&
    prev.assignmentId === next.assignmentId &&
    prev.state === next.state &&
    prev.attention === next.attention &&
    prev.archived === next.archived &&
    sameAgentRef(prev.nativeRef, next.nativeRef)
  );
}

function isWorkspaceMetadataOnlyChange(prev: Workspace, next: Workspace): boolean {
  return (
    prev.path === next.path &&
    prev.branch === next.branch &&
    prev.worktree === next.worktree &&
    prev.unavailable === next.unavailable &&
    prev.git?.headCommit === next.git?.headCommit &&
    prev.git?.repoKey === next.git?.repoKey &&
    prev.git?.detached === next.git?.detached
  );
}

interface OptimisticOverlay {
  readonly commandId: string;
  readonly treeChanged: boolean;
  readonly convIds?: readonly string[];
  apply(state: HostState): HostState;
}

function updateAgentById(agents: readonly Agent[], agentId: string, update: (a: Agent) => Agent): Agent[] {
  const idx = agents.findIndex((a) => a.id === agentId);
  const prev = idx === -1 ? undefined : agents[idx];
  if (!prev) return agents as Agent[];
  const next = update(prev);
  if (next === prev) return agents as Agent[];
  const copy = agents.slice();
  copy[idx] = next;
  return copy;
}

function buildOptimisticOverlay(type: CommandType, input: unknown, commandId: string): OptimisticOverlay | null {
  switch (type) {
    case "agent.pin": {
      const payload = input as CommandInput<"agent.pin">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const agents = updateAgentById(s.agents, payload.agentId, (a) =>
            a.pinned === payload.pinned ? a : { ...a, pinned: payload.pinned },
          );
          return agents === s.agents ? s : { ...s, agents };
        },
      };
    }
    case "agent.markRead": {
      const payload = input as CommandInput<"agent.markRead">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const agents = updateAgentById(s.agents, payload.agentId, (a) => (a.unread ? { ...a, unread: false } : a));
          return agents === s.agents ? s : { ...s, agents };
        },
      };
    }
    case "agent.rename": {
      const payload = input as CommandInput<"agent.rename">;
      const title = payload.title.trim();
      if (!title) return null;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const agents = updateAgentById(s.agents, payload.agentId, (a) =>
            a.title === title && a.titleSource === "user" ? a : { ...a, title, titleSource: "user" },
          );
          return agents === s.agents ? s : { ...s, agents };
        },
      };
    }
    case "agent.archive": {
      const payload = input as CommandInput<"agent.archive">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const agents = updateAgentById(s.agents, payload.agentId, (a) =>
            a.archived === payload.archived ? a : { ...a, archived: payload.archived },
          );
          return agents === s.agents ? s : { ...s, agents };
        },
      };
    }
    case "agent.configure": {
      const payload = input as CommandInput<"agent.configure">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const nextBuiltins =
            payload.builtinSkills !== undefined
              ? normalizeBuiltinSkillsPolicy(
                  payload.builtinSkills === null
                    ? (s.librarySettings?.builtinSkills ?? DEFAULT_LIBRARY_SETTINGS.builtinSkills)
                    : payload.builtinSkills,
                )
              : undefined;
          const agents = updateAgentById(s.agents, payload.agentId, (a) => ({
            ...a,
            ...(payload.executor !== undefined ? { executor: payload.executor } : {}),
            model: payload.model,
            effort: payload.effort,
            permissionMode: payload.permissionMode,
            ...(payload.fast !== undefined ? { fast: payload.fast } : {}),
            ...(payload.authBindingOverride !== undefined ? { authBindingOverride: payload.authBindingOverride } : {}),
            ...(payload.suite !== undefined ? { suite: payload.suite } : {}),
            ...(payload.profile !== undefined ? { profile: payload.profile } : {}),
            ...(nextBuiltins !== undefined
              ? { builtinSkills: isAllBuiltinSkillsEnabled(nextBuiltins) ? null : nextBuiltins }
              : {}),
          }));
          return agents === s.agents ? s : { ...s, agents };
        },
      };
    }
    case "agent.carriedContext.update": {
      const payload = input as CommandInput<"agent.carriedContext.update">;
      if (payload.skipContext === undefined && payload.markdown === undefined) return null;
      return {
        commandId,
        treeChanged: payload.skipContext !== undefined,
        convIds: [payload.agentId],
        apply(s) {
          let nextState = s;
          if (payload.skipContext !== undefined) {
            const agents = updateAgentById(s.agents, payload.agentId, (a) =>
              a.pendingExecutorSwitch && a.pendingExecutorSwitch.itemId === payload.itemId
                ? { ...a, pendingExecutorSwitch: { ...a.pendingExecutorSwitch, skipContext: payload.skipContext } }
                : a,
            );
            if (agents !== s.agents) nextState = { ...nextState, agents };
          }
          const conv = nextState.conversations[payload.agentId];
          if (conv?.status === "ready") {
            const idx = conv.items.findIndex((it) => it.id === payload.itemId && it.kind === "carried_context");
            if (idx >= 0) {
              const cur = conv.items[idx];
              if (cur?.kind === "carried_context") {
                const items = conv.items.slice();
                items[idx] = {
                  ...cur,
                  ...(payload.skipContext !== undefined ? { skipContext: payload.skipContext } : {}),
                  ...(payload.markdown !== undefined ? { bundle: { ...cur.bundle, markdown: payload.markdown } } : {}),
                };
                nextState = {
                  ...nextState,
                  conversations: { ...nextState.conversations, [payload.agentId]: { ...conv, items } },
                };
              }
            }
          }
          return nextState;
        },
      };
    }
    case "assignment.approve": {
      const payload = input as CommandInput<"assignment.approve">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const list = s.assignments;
          if (!list?.length) return s;
          const idx = list.findIndex((a) => a.id === payload.assignmentId);
          if (idx < 0) return s;
          const cur = list[idx];
          if (!cur || cur.status !== "pending_gate") return s;
          const next = list.slice();
          const updated = { ...cur, status: "queued" as const, reason: null, blockerDetail: null };
          delete updated.graphConfirmGate;
          next[idx] = updated;
          return { ...s, assignments: next };
        },
      };
    }
    case "assignment.launchGraph": {
      const payload = input as CommandInput<"assignment.launchGraph">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const list = s.assignments;
          if (!list?.length) return s;
          let changed = false;
          const next = list.map((a) => {
            if (a.coordinationId !== payload.coordinationId) return a;
            if (a.status === "pending_gate") {
              changed = true;
              const updated = { ...a, status: "queued" as const, reason: null, blockerDetail: null };
              delete updated.graphConfirmGate;
              return updated;
            }
            if (a.graphConfirmGate) {
              changed = true;
              const updated = { ...a };
              delete updated.graphConfirmGate;
              return updated;
            }
            return a;
          });
          return changed ? { ...s, assignments: next } : s;
        },
      };
    }
    case "assignment.update": {
      const payload = input as CommandInput<"assignment.update">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const list = s.assignments;
          if (!list?.length) return s;
          const idx = list.findIndex((a) => a.id === payload.assignmentId);
          if (idx < 0) return s;
          const cur = list[idx];
          if (!cur) return s;
          const next = list.slice();
          next[idx] = {
            ...cur,
            ...(payload.title !== undefined ? { title: payload.title } : {}),
            ...(payload.objective !== undefined ? { context: { ...cur.context, objective: payload.objective } } : {}),
            ...(payload.executor !== undefined ? { executor: payload.executor } : {}),
            ...(payload.model !== undefined ? { model: payload.model } : {}),
            ...(payload.effort !== undefined ? { effort: payload.effort } : {}),
            ...(payload.permissionMode !== undefined ? { permissionMode: payload.permissionMode } : {}),
            ...(payload.dependsOn !== undefined ? { dependsOn: payload.dependsOn } : {}),
            ...(payload.gate !== undefined ? { gate: payload.gate } : {}),
          };
          return { ...s, assignments: next };
        },
      };
    }
    case "assignment.cancel": {
      const payload = input as CommandInput<"assignment.cancel">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const list = s.assignments;
          if (!list?.length) return s;
          const root = list.find((a) => a.id === payload.assignmentId);
          if (!root) return s;
          const toCancel = new Set<string>([root.id]);
          if (payload.cascade) {
            let added = true;
            while (added) {
              added = false;
              for (const a of list) {
                if (a.coordinationId !== root.coordinationId || toCancel.has(a.id)) continue;
                if (
                  (a.parentAssignmentId && toCancel.has(a.parentAssignmentId)) ||
                  a.dependsOn.some((dep) => toCancel.has(dep))
                ) {
                  toCancel.add(a.id);
                  added = true;
                }
              }
            }
          }
          let changed = false;
          const next = list.map((a) => {
            if (!toCancel.has(a.id) || a.status === "completed" || a.status === "failed" || a.status === "cancelled") {
              return a;
            }
            changed = true;
            return { ...a, status: "cancelled" as const, blockerDetail: null };
          });
          return changed ? { ...s, assignments: next } : s;
        },
      };
    }
    case "agent.reply": {
      const payload = input as CommandInput<"agent.reply">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const list = s.crossQuestions;
          if (!list?.length) return s;
          const idx = list.findIndex((q) => q.id === payload.questionId);
          if (idx < 0) return s;
          const cur = list[idx];
          if (!cur || cur.status !== "open") return s;
          const next = list.slice();
          next[idx] = { ...cur, status: "answered", reply: payload.reply };
          return { ...s, crossQuestions: next };
        },
      };
    }
    case "agent.switchExecutor": {
      const payload = input as CommandInput<"agent.switchExecutor">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const agents = updateAgentById(s.agents, payload.agentId, (a) => {
            if (payload.revert) {
              const pending = a.pendingExecutorSwitch;
              if (!pending) return a;
              return {
                ...a,
                executor: pending.fromExecutor,
                model: pending.fromModel,
                effort: pending.fromEffort,
                ...(pending.fromFast !== undefined ? { fast: pending.fromFast } : {}),
                permissionMode: pending.fromPermissionMode,
                ...(pending.fromPoolLease !== undefined ? { poolLease: pending.fromPoolLease } : {}),
                ...(pending.fromNativeGoal !== undefined ? { nativeGoal: pending.fromNativeGoal } : {}),
                pendingExecutorSwitch: null,
              };
            }
            if (!payload.executor) return a;
            const executorChanged = payload.executor !== a.executor;
            return {
              ...a,
              executor: payload.executor,
              model: payload.model !== undefined ? payload.model : executorChanged ? null : a.model,
              effort: payload.effort !== undefined ? payload.effort : executorChanged ? null : a.effort,
              ...(payload.fast !== undefined ? { fast: payload.fast } : {}),
              ...(payload.permissionMode !== undefined ? { permissionMode: payload.permissionMode } : {}),
            };
          });
          return agents === s.agents ? s : { ...s, agents };
        },
      };
    }
    case "schedule.enable": {
      const payload = input as CommandInput<"schedule.enable">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const idx = s.schedules.findIndex((sc) => sc.id === payload.scheduleId);
          const prev = idx === -1 ? undefined : s.schedules[idx];
          if (!prev) return s;
          if (prev.enabled === payload.enabled) return s;
          const schedules = s.schedules.slice();
          schedules[idx] = { ...prev, enabled: payload.enabled };
          return { ...s, schedules };
        },
      };
    }
    case "library.setDisabled":
    case "library.setOffHere":
    case "library.editBatch":
    case "library.removeBatch":
    case "library.targetBatch": {
      const payload = input as
        | CommandInput<"library.setDisabled">
        | CommandInput<"library.setOffHere">
        | CommandInput<"library.editBatch">
        | CommandInput<"library.removeBatch">
        | CommandInput<"library.targetBatch">;
      const revisions = new Map<string, number | undefined>();
      if ("entries" in payload) {
        for (const item of payload.entries) revisions.set(item.entryId, item.revision);
      } else if ("entryIds" in payload) {
        for (const id of payload.entryIds) revisions.set(id, payload.revisions?.[id]);
      } else revisions.set(payload.entryId, undefined);
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          let changed = false;
          const library: LibraryEntry[] = [];
          for (const entry of s.library) {
            const expected = revisions.get(entry.id);
            // Keep concurrent Host events authoritative, including events arriving
            // for only part of an accepted batch before its receipt.
            if (!revisions.has(entry.id) || (expected !== undefined && expected !== entry.revision)) {
              library.push(entry);
              continue;
            }
            if ("entries" in payload && !("change" in payload)) {
              changed = true;
              continue;
            }
            let next: LibraryEntry;
            if ("entryIds" in payload) {
              const target = { workspaceId: payload.workspaceId, executor: payload.executor };
              const same =
                resolveLibraryTarget({ targets: entry.targets }, target.workspaceId, target.executor).enabled ===
                payload.enabled;
              next =
                !payload.inherit && same
                  ? entry
                  : { ...entry, targets: changeLibraryTarget(entry.targets, target, payload.enabled, payload.inherit) };
            } else if ("change" in payload) {
              next = editLibraryEntry(entry, payload.change);
            } else {
              next = editLibraryEntry(
                entry,
                "disabled" in payload
                  ? { kind: "disabled", value: payload.disabled }
                  : { kind: "offHere", value: payload.offHere },
              );
            }
            if (next !== entry) changed = true;
            library.push(next);
          }
          return changed ? { ...s, library } : s;
        },
      };
    }
    case "library.assign":
    case "library.target": {
      const payload = input as CommandInput<"library.target"> | CommandInput<"library.assign">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          const idx = s.library.findIndex((entry) => entry.id === payload.entryId);
          const entry = s.library[idx];
          if (!entry) return s;
          const targets =
            "changes" in payload
              ? payload.changes.reduce(
                  (all, change) =>
                    changeLibraryTarget(
                      all,
                      { workspaceId: payload.workspaceId, executor: change.executor },
                      change.enabled,
                      change.inherit,
                    ),
                  entry.targets,
                )
              : changeLibraryTarget(entry.targets, payload.target, payload.enabled, payload.inherit);
          const library = s.library.slice();
          library[idx] = { ...entry, targets };
          return { ...s, library };
        },
      };
    }
    case "library.settings.update": {
      const payload = input as CommandInput<"library.settings.update">;
      return {
        commandId,
        treeChanged: true,
        apply(s) {
          return { ...s, librarySettings: payload.settings };
        },
      };
    }
    case "agent.followUp.edit": {
      const payload = input as CommandInput<"agent.followUp.edit">;
      const text = payload.text.trim();
      return {
        commandId,
        treeChanged: false,
        convIds: [payload.agentId],
        apply(s) {
          const conv = s.conversations[payload.agentId];
          if (!conv || conv.status !== "ready") return s;
          const idx = conv.items.findIndex(
            (item) => item.id === payload.itemId && item.kind === "follow_up" && item.status === "pending",
          );
          if (idx === -1) return s;
          const prev = conv.items[idx] as Extract<Item, { kind: "follow_up" }>;
          const items = conv.items.slice();
          items[idx] = {
            ...prev,
            text,
            mentions: payload.mentions,
            ...(payload.attachments !== undefined ? { attachments: payload.attachments } : {}),
          };
          return { ...s, conversations: { ...s.conversations, [payload.agentId]: { ...conv, items } } };
        },
      };
    }
    case "agent.followUp.withdraw": {
      const payload = input as CommandInput<"agent.followUp.withdraw">;
      return {
        commandId,
        treeChanged: false,
        convIds: [payload.agentId],
        apply(s) {
          const conv = s.conversations[payload.agentId];
          if (!conv || conv.status !== "ready") return s;
          const idx = conv.items.findIndex(
            (item) => item.id === payload.itemId && item.kind === "follow_up" && item.status === "pending",
          );
          if (idx === -1) return s;
          const prev = conv.items[idx] as Extract<Item, { kind: "follow_up" }>;
          const items = conv.items.slice();
          items[idx] = { ...prev, status: "withdrawn" };
          return { ...s, conversations: { ...s.conversations, [payload.agentId]: { ...conv, items } } };
        },
      };
    }
    case "agent.followUp.steer":
    case "agent.followUp.continue": {
      const payload = input as CommandInput<"agent.followUp.steer" | "agent.followUp.continue">;
      return {
        commandId,
        treeChanged: type === "agent.followUp.continue",
        convIds: [payload.agentId],
        apply(s) {
          const conv = s.conversations[payload.agentId];
          if (!conv || conv.status !== "ready") return s;
          const idx = conv.items.findIndex(
            (item) => item.id === payload.itemId && item.kind === "follow_up" && item.status === "pending",
          );
          if (idx === -1) return s;
          const prev = conv.items[idx] as Extract<Item, { kind: "follow_up" }>;
          const items = conv.items.slice();
          items[idx] = { ...prev, status: "admitted", afterTurnId: null };
          const agents =
            type === "agent.followUp.continue" && prev.action === "compact"
              ? updateAgentById(s.agents, payload.agentId, (a) => (a.compacting ? a : { ...a, compacting: true }))
              : s.agents;
          return {
            ...s,
            ...(agents !== s.agents ? { agents } : {}),
            conversations: { ...s.conversations, [payload.agentId]: { ...conv, items } },
          };
        },
      };
    }
    case "agent.followUp.pause": {
      const payload = input as CommandInput<"agent.followUp.pause">;
      return {
        commandId,
        treeChanged: false,
        convIds: [payload.agentId],
        apply(s) {
          const conv = s.conversations[payload.agentId];
          if (!conv || conv.status !== "ready") return s;
          const runningTurnId = payload.paused
            ? null
            : (conv.turns.findLast((t) => t.status === "running")?.id ?? null);
          if (!payload.paused && !runningTurnId) return s;
          let changed = false;
          const items = conv.items.map((item) => {
            if (item.kind !== "follow_up" || item.status !== "pending") return item;
            if (item.afterTurnId === runningTurnId) return item;
            changed = true;
            return { ...item, afterTurnId: runningTurnId };
          });
          if (!changed) return s;
          return { ...s, conversations: { ...s.conversations, [payload.agentId]: { ...conv, items } } };
        },
      };
    }
    case "agent.followUp.move": {
      const payload = input as CommandInput<"agent.followUp.move">;
      if (payload.itemId === payload.relativeToId) return null;
      return {
        commandId,
        treeChanged: false,
        convIds: [payload.agentId],
        apply(s) {
          const conv = s.conversations[payload.agentId];
          if (!conv || conv.status !== "ready") return s;
          const pending = conv.items
            .filter(
              (item): item is Extract<Item, { kind: "follow_up" }> =>
                item.kind === "follow_up" && item.status === "pending",
            )
            .sort((a, b) => a.position - b.position);
          const moved = pending.find((item) => item.id === payload.itemId);
          if (!moved || !pending.some((item) => item.id === payload.relativeToId)) return s;
          const rest = pending.filter((item) => item.id !== payload.itemId);
          const anchorIdx = rest.findIndex((item) => item.id === payload.relativeToId);
          if (anchorIdx === -1) return s;
          const insertAt = payload.side === "before" ? anchorIdx : anchorIdx + 1;
          rest.splice(insertAt, 0, moved);
          const newPos = new Map<string, number>();
          for (let pos = 0; pos < rest.length; pos++) {
            const entry = rest[pos];
            if (entry) newPos.set(entry.id, pos);
          }
          let changed = false;
          const items = conv.items.map((item) => {
            if (item.kind !== "follow_up" || item.status !== "pending") return item;
            const nextPos = newPos.get(item.id);
            if (nextPos === undefined || nextPos === item.position) return item;
            changed = true;
            return { ...item, position: nextPos };
          });
          if (!changed) return s;
          return { ...s, conversations: { ...s.conversations, [payload.agentId]: { ...conv, items } } };
        },
      };
    }
    case "agent.compact": {
      const payload = input as CommandInput<"agent.compact">;
      const instructions = payload.instructions?.trim() ?? "";
      const optimisticId = `opt-compact:${commandId}`;
      const createdAt = Date.now();
      return {
        commandId,
        treeChanged: true,
        convIds: [payload.agentId],
        apply(s) {
          const agent = s.agents.find((a) => a.id === payload.agentId);
          const conv = s.conversations[payload.agentId];
          const runningTurn = conv?.turns.findLast((t) => t.status === "running") ?? null;
          const isRunning = Boolean(runningTurn || agent?.state === "running");
          if (isRunning) {
            if (!conv || conv.status !== "ready") return s;
            const pending = conv.items
              .filter(
                (item): item is Extract<Item, { kind: "follow_up" }> =>
                  item.kind === "follow_up" && item.status === "pending",
              )
              .sort((a, b) => a.position - b.position);
            const lastPending = pending.at(-1);
            if (lastPending?.action === "compact") {
              if (lastPending.text === instructions) return s;
              const items = conv.items.map((item) =>
                item.id === lastPending.id ? { ...lastPending, text: instructions } : item,
              );
              return { ...s, conversations: { ...s.conversations, [payload.agentId]: { ...conv, items } } };
            }
            const latestTurnId = runningTurn?.id ?? conv.turns.at(-1)?.id;
            if (!latestTurnId) return s;
            const optItem: Extract<Item, { kind: "follow_up" }> = {
              id: optimisticId,
              agentId: payload.agentId,
              turnId: latestTurnId,
              order: (conv.items.at(-1)?.order ?? -1) + 1,
              createdAt,
              kind: "follow_up",
              action: "compact",
              text: instructions,
              mentions: [],
              position: (lastPending?.position ?? -1) + 1,
              revision: 0,
              status: "pending",
              afterTurnId: pending[0]?.afterTurnId === null ? null : latestTurnId,
              admittedTurnId: null,
            };
            return {
              ...s,
              conversations: {
                ...s.conversations,
                [payload.agentId]: { ...conv, items: [...conv.items, optItem] },
              },
            };
          }
          const agents = updateAgentById(s.agents, payload.agentId, (a) =>
            a.compacting ? a : { ...a, compacting: true },
          );
          return agents === s.agents ? s : { ...s, agents };
        },
      };
    }
    default:
      return null;
  }
}

// Keep listening while a turn is producing output and the OS allows it.
// A heartbeat or activity elsewhere cannot keep an abandoned stream alive.
export function scheduleBackgroundSuspend(
  store: Pick<HostStore, "activeConversationProgressAt">,
  suspend: () => void,
  idleMs = 25_000,
): () => void {
  const hiddenAt = Date.now();
  const check = () => {
    const progress = store.activeConversationProgressAt?.();
    const remaining = progress == null ? 0 : Math.max(hiddenAt, progress) + 120_000 - Date.now();
    if (remaining > 0) {
      timer = setTimeout(check, Math.min(25_000, remaining));
    } else suspend();
  };
  let timer = setTimeout(check, idleMs);
  return () => clearTimeout(timer);
}

export function createHostStore(client: HostClient, options: HostStoreOptions = {}): HostStore {
  const explicitDelay = options.reconnectDelayMs;
  const ownsCache = !options.cache;
  const cache = options.cache ?? createClientCacheStorage();
  const resources = createResourceCache();
  const performanceFlags = resolvePerformanceFlags(options.performanceFlags);
  const maxRamConversations = Math.max(1, options.maxRamConversations ?? DEFAULT_MAX_RAM_CONVERSATIONS);
  const maxRamConversationBytes = Math.max(1, options.maxRamConversationBytes ?? DEFAULT_MAX_RAM_CONVERSATION_BYTES);
  const localLoopback = isLoopbackUrl(client.baseUrl);
  const directRouteKind = inferDirectRouteKind(client.baseUrl);
  const treeCacheKey =
    options.treeCacheKey !== undefined
      ? options.treeCacheKey
      : options.cachedTree
        ? null
        : `tree:${client.baseUrl || "same-origin"}|${options.grantId ?? "local"}`;
  type SnapshotMeta = { snapshot: Snapshot; etag: string; snapshotPath: string };
  let persistedSnapshotMeta: SnapshotMeta | null = null;
  let requireFreshSnapshot = Boolean(options.skipInitialCache);
  if (requireFreshSnapshot) client.clearConditionalCaches?.();
  const executorModelsInFlight = new Map<string, Promise<void>>();
  // The projection owns these bodies. Only share the in-flight transport and its cancellation.
  const deferredReads = createResourceCache({ maxEntries: 0 });
  const itemReads = createResourceCache({ maxEntries: 0 });
  let snapshotRequest = 0;
  let deferredRequest = 0;
  let executorMutationSeq = 0;
  let deferredMutationSeq = 0;
  let cacheReadGeneration = 0;
  let deferredIdleCancel: (() => void) | null = null;
  const scopeHintStorageKey = treeCacheKey ? `ramulus.scope:${treeCacheKey}` : null;
  let scopeHint: CacheScope | null = (() => {
    if (options.initialScope) return options.initialScope;
    if (!scopeHintStorageKey || requireFreshSnapshot || options.isCurrentCacheScope?.() === false) return null;
    try {
      const raw = globalThis.localStorage?.getItem(scopeHintStorageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { hostId?: unknown; dataEpoch?: unknown; grantId?: unknown } | null;
      if (
        parsed &&
        typeof parsed.hostId === "string" &&
        parsed.hostId &&
        typeof parsed.dataEpoch === "string" &&
        (parsed.grantId ?? "local") === (options.grantId ?? "local")
      ) {
        return {
          hostId: parsed.hostId,
          dataEpoch: parsed.dataEpoch,
          grantId: typeof parsed.grantId === "string" ? parsed.grantId : (options.grantId ?? null),
        };
      }
    } catch {
      /* ignore restricted storage */
    }
    return null;
  })();
  const persistScopeHint = (scope: CacheScope | null) => {
    scopeHint = scope;
    if (!scopeHintStorageKey || options.isCurrentCacheScope?.() === false) return;
    try {
      if (scope) {
        globalThis.localStorage?.setItem(scopeHintStorageKey, JSON.stringify(scope));
      } else {
        globalThis.localStorage?.removeItem(scopeHintStorageKey);
      }
    } catch {
      /* ignore restricted storage */
    }
  };

  let currentProfile: StreamProfile =
    options.getProfile?.() ??
    detectStreamProfile(directRouteKind, client.observedRttMs?.() ?? null, null, { loopback: localLoopback });
  resources.setStaleMultiplier(currentProfile === "constrained" ? CONSTRAINED_STALE_MULTIPLIER : 1);
  const mediaScheduler = new MediaFetchScheduler(cache, {
    constrained: currentProfile === "constrained" || client.isRelayMetered?.() === true,
  });
  let state: HostState =
    options.cachedTree && !requireFreshSnapshot && options.isCurrentCacheScope?.() !== false
      ? { ...initial, ...options.cachedTree, connection: "reconnecting" }
      : initial;
  const optimisticOverlays = new Map<string, OptimisticOverlay>();
  let publishedState: HostState = state;
  const listeners = new Set<() => void>();
  const changeListeners = new Set<(change: StoreChange) => void>();
  const treeListeners = new Set<() => void>();
  const browserCursors = new Map<string, Set<(event: BrowserCursorEvent) => void>>();
  const latestBrowserCursors = new Map<string, { event: BrowserCursorEvent; at: number }>();
  const convListeners = new Map<string, Set<() => void>>();
  const observedCompanionWindows = new Map<string, number>();
  const companionListeners = new Map<string, Set<() => void>>();
  const files = createWorkspaceFileIndex(client);
  const loading = new Map<
    string,
    {
      controller: AbortController;
      updates: Map<string, ConversationEvent[]>;
      done: Promise<void>;
      silent: boolean;
      foreground: boolean;
      startedAt: number;
      prefetch: boolean;
      cancel: () => void;
      wakePrefetch?: () => void;
      forceTail: boolean;
      aroundTurn: number | undefined;
      coverThrough?: number;
    }
  >();
  type PageRead = {
    controller: AbortController;
    updates: Map<string, ConversationEvent[]>;
    done: Promise<void>;
  };
  type OlderPage = {
    wakePrefetch?: () => void;
    before: number;
    expires: number;
    expiryTimer: ReturnType<typeof setTimeout>;
    controller: AbortController;
    response: ReturnType<HostClient["conversation"]>;
    settled?: Awaited<ReturnType<HostClient["conversation"]>>;
  };
  const loadingOlder = new Map<string, PageRead>();
  const loadingNewer = new Map<string, PageRead>();
  const prefetchedOlder = new Map<string, OlderPage>();
  const companionLoading = new Map<
    string,
    {
      controller: AbortController;
      done: Promise<void>;
      updates: CompanionMessageEvent[];
      coverThrough?: number;
    }
  >();
  const companionLoadingOlder = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const companionLoadingNewer = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const companionDetailReads = new Map<string, { draftChanged: boolean }>();
  const companionMemoryReads = new Map<string, Promise<CompanionMemoryOverview | null>>();
  // A Talk view, inspector and turn details can all mount on the same frame.
  // Share overlapping reads and overlay the durable events observed while each GET is in flight.
  const companionTurnReads = new Map<
    string,
    {
      limit: number | undefined;
      done: Promise<CompanionTurn[]>;
      updates: Map<string, CompanionTurn>;
    }
  >();
  const companionWorkerReads = new Map<
    string,
    { done: Promise<CompanionWorkerSession[]>; updates: Map<string, CompanionWorkerSession> }
  >();
  const companionPermissionReads = new Map<
    string,
    {
      done: Promise<CompanionPendingPermission[]>;
      updates: Map<string, CompanionPendingPermission | null>;
    }
  >();
  const companionScrollAnchors = new Map<string, number>();
  // Preparation is parallel. Serialize only delivery to one conversation, until
  // either the authoritative push or the HTTP response resolves each send.
  const sendTails = new Map<string, Promise<void>>();
  const releaseSend = new Map<string, () => void>();
  const uploads = new Map<string, CompanionUpload>();
  const awaitingCompanionEcho = new Map<string, ReturnType<typeof setTimeout>>();
  const dirtyCompanionConversations = new Set<string>();
  const convLastAccess = new Map<string, number>();
  const conversationReadAnchors = new Map<string, number>();
  const selectedConversations = new Map<string, number>();
  const dirtyConversations = new Set<string>();
  const deltaDesyncedConversations = new Set<string>();
  const pendingReportFetches = new Set<string>();
  const desyncTimers = new Map<string, ReturnType<typeof setTimeout>>();

  let deltaBuffer: StreamDelta[] = [];
  let deltaFlushCancel: (() => void) | null = null;
  let activeStreamId: string | null = null;
  let activeSharedSse: SharedSseSession | null = null;
  let activeStreamAttempt: AbortController | null = null;
  let activeStreamStartedAt = 0;
  let snapshotInFlight: Promise<void> | null = null;
  const attemptWaiters = new Set<() => void>();
  let wakeStreamImmediately = false;
  let resyncRequested = false;
  let observedAgentIds: readonly string[] | null = null;
  let lastObservedKey: string | null = null;
  let lastSentFocusKey: string | null = null;
  let focusWrite: { streamId: string; queued: boolean; changedAgents: boolean; skippedThrough: number } | null = null;
  let hasFocusFilter = false;
  let abort: AbortController | null = null;
  const changesReads = new Map<
    string,
    { controller: AbortController; rerun?: { silent: boolean; requiresObserver: boolean } }
  >();
  const watchedChangesRefs = new Map<string, number>();
  const watchedChangesOrder: { workspaceId: string }[] = [];
  const changesReloadTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let observedChangesWorkspaceId: string | null = null;
  let hasObservedWorkspace = false;
  let reconnectWake: (() => void) | null = null;
  let reconnectAttemptRef = 0;
  let lastEventAt = Date.now();
  let streamActivity = 0;
  let lastSseEventId: string | null = null;
  let selfPurging = false;
  let treeSaveCancel: (() => void) | null = null;
  let treeSavePendingFn: (() => void) | null = null;
  let interactiveInFlight = 0;
  const interactiveIdleWaiters = new Set<() => void>();

  const enterInteractiveTraffic = (): (() => void) => {
    interactiveInFlight++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      interactiveInFlight = Math.max(0, interactiveInFlight - 1);
      if (interactiveInFlight === 0 && interactiveIdleWaiters.size > 0) {
        const waiters = [...interactiveIdleWaiters];
        interactiveIdleWaiters.clear();
        for (const fn of waiters) fn();
      }
    };
  };

  const waitForInteractiveIdle = (
    signal?: AbortSignal,
    maxWaitMs = 1_500,
    pending?: { wakePrefetch?: () => void },
  ): Promise<void> => {
    if (interactiveInFlight === 0 || disposed || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        interactiveIdleWaiters.delete(done);
        if (pending) delete pending.wakePrefetch;
        signal?.removeEventListener("abort", done);
        resolve();
      };
      interactiveIdleWaiters.add(done);
      if (pending) pending.wakePrefetch = done;
      signal?.addEventListener("abort", done, { once: true });
      timer = setTimeout(done, maxWaitMs);
    });
  };

  const scheduleIdlePersist = (delayMs: number, idleTimeoutMs: number, fn: () => void): (() => void) => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let idleId: number | null = null;
    const ric = (
      globalThis as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      }
    ).requestIdleCallback;
    const cic = (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;

    const invoke = () => {
      if (cancelled || disposed) return;
      // Avoid IDB structuredClone/put right inside an active 60fps streaming burst.
      const sinceDelta = Date.now() - lastDeltaFrameAt;
      if (lastDeltaFrameAt > 0 && sinceDelta < 600) {
        timer = setTimeout(armIdle, 600 - sinceDelta + 40);
        return;
      }
      fn();
    };

    const armIdle = () => {
      timer = null;
      if (cancelled || disposed) return;
      if (typeof ric === "function") {
        idleId = ric(
          () => {
            idleId = null;
            invoke();
          },
          { timeout: idleTimeoutMs },
        );
      } else {
        invoke();
      }
    };

    timer = setTimeout(armIdle, delayMs);
    return () => {
      cancelled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (idleId !== null) {
        cic?.(idleId);
        idleId = null;
      }
    };
  };
  let lastSavedTreeRef: {
    host: Host | null;
    executors: ExecutorInfo[];
    projects: Project[];
    workspaces: Workspace[];
    agents: Agent[];
    snapshotMeta: SnapshotMeta | null;
  } | null = null;
  let monitorCleanup: (() => void) | null = null;
  let catchUpOnShow = false;
  let disposed = false;

  const graceTracker = createSilentReconnectGraceTracker(SILENT_RECONNECT_GRACE_MS, () => {
    if (disposed || state.connection !== "reconnecting") return;
    set({ ...state, silentReconnectGrace: false, disconnectNoticeVisible: true }, { treeChanged: true });
  });
  // The OS can drop a socket before the shell's background suspend timer runs.
  // Keep retrying, but count a new outage from the first visible attempt.
  let deferredDisconnect = false;
  function markDisconnected(): boolean {
    if (globalThis.document?.visibilityState === "hidden" && graceTracker.disconnectedSince() === null) {
      deferredDisconnect = true;
      return true;
    }
    deferredDisconnect = false;
    return graceTracker.markDisconnected();
  }

  let lowBandwidthMode: LowBandwidthMode = "auto";
  const resolveProfile = (): StreamProfile => {
    const rtt = client.observedRttMs?.() ?? null;
    const linkQuality = client.getLinkQuality?.();
    let next: StreamProfile;
    if (options.getProfile) {
      next = options.getProfile();
    } else if (lowBandwidthMode === "on" && !localLoopback) {
      next = "constrained";
    } else if (lowBandwidthMode === "off") {
      next = directRouteKind === null && localLoopback ? "local" : "lan";
    } else if (linkQuality?.constrained && !localLoopback) {
      next = "constrained";
    } else {
      next = detectStreamProfile(directRouteKind, rtt, currentProfile, { loopback: localLoopback });
    }
    mediaScheduler.setConstrained(
      lowBandwidthMode === "on" ||
        next === "constrained" ||
        (lowBandwidthMode === "auto" && client.isRelayMetered?.() === true),
    );
    if (next !== currentProfile) {
      currentProfile = next;
      resources.setStaleMultiplier(next === "constrained" ? CONSTRAINED_STALE_MULTIPLIER : 1);
    }
    return next;
  };

  const computePublishedState = (): HostState => {
    if (optimisticOverlays.size === 0) return state;
    let projected = state;
    for (const overlay of optimisticOverlays.values()) {
      projected = overlay.apply(projected);
    }
    return projected;
  };

  const currentScope = (): CacheScope | null =>
    state.host?.id
      ? { hostId: state.host.id, dataEpoch: state.host.dataEpoch ?? "", grantId: options.grantId ?? null }
      : scopeHint;

  const invalidateResource = (prefixOrTag: string, invOptions?: ResourceInvalidationOptions) => {
    resources.invalidate(prefixOrTag, invOptions);
    options.onResourceInvalidated?.(prefixOrTag, invOptions);
  };

  type PublishOpts = {
    convIds?: readonly string[];
    companionIds?: readonly string[];
    treeChanged?: boolean;
    /** Align high-frequency stream-only notifications to the next paint. */
    frameAligned?: boolean;
  };

  let pendingPublish: {
    treeChanged: boolean;
    convIds: Set<string> | null;
    companionIds: Set<string> | null;
    frameAligned: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    raf: number | null;
  } | null = null;

  const mergePendingPublish = (opts?: PublishOpts) => {
    const incomingTree = opts?.treeChanged ?? true;
    const incomingFrameAligned = opts?.frameAligned === true;
    if (!pendingPublish) {
      pendingPublish = {
        treeChanged: incomingTree,
        convIds: opts?.convIds ? new Set(opts.convIds) : null,
        companionIds: opts?.companionIds ? new Set(opts.companionIds) : null,
        frameAligned: incomingFrameAligned,
        timer: null,
        raf: null,
      };
      return;
    }
    const wasFrameAligned = pendingPublish.frameAligned;
    if (!incomingFrameAligned) pendingPublish.frameAligned = false;
    if (incomingTree) pendingPublish.treeChanged = true;
    if (opts?.convIds === undefined) {
      pendingPublish.convIds = null;
    } else if (pendingPublish.convIds !== null) {
      for (const id of opts.convIds) pendingPublish.convIds.add(id);
    }
    if (opts?.companionIds === undefined) {
      pendingPublish.companionIds = null;
    } else if (pendingPublish.companionIds !== null) {
      for (const id of opts.companionIds) pendingPublish.companionIds.add(id);
    }
    if (wasFrameAligned && !pendingPublish.frameAligned && pendingPublish.raf !== null) {
      if (typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(pendingPublish.raf);
      }
      pendingPublish.raf = null;
    }
  };

  const schedulePendingPublish = () => {
    if (!pendingPublish || pendingPublish.timer !== null || pendingPublish.raf !== null) return;
    const frameAligned =
      pendingPublish.frameAligned &&
      globalThis.document?.visibilityState !== "hidden" &&
      typeof globalThis.requestAnimationFrame === "function";
    if (frameAligned) {
      pendingPublish.raf = globalThis.requestAnimationFrame(() => {
        if (pendingPublish) pendingPublish.raf = null;
        flushPendingPublish();
      });
      return;
    }
    const delay = pendingPublish.frameAligned && globalThis.document?.visibilityState === "hidden" ? 250 : 0;
    pendingPublish.timer = setTimeout(() => {
      if (pendingPublish) pendingPublish.timer = null;
      flushPendingPublish();
    }, delay);
  };

  const clearPendingPublish = () => {
    if (pendingPublish?.timer !== null && pendingPublish?.timer !== undefined) {
      clearTimeout(pendingPublish.timer);
    }
    if (pendingPublish?.raf !== null && pendingPublish?.raf !== undefined) {
      if (typeof globalThis.cancelAnimationFrame === "function") {
        globalThis.cancelAnimationFrame(pendingPublish.raf);
      }
    }
    pendingPublish = null;
  };

  const republishNow = (opts?: PublishOpts) => {
    const startedAt = clientPerfStart();
    const prevPublished = publishedState;
    const nextPublished = computePublishedState();
    if (nextPublished === prevPublished) {
      clientPerfEnd("store.publish", startedAt, { count: 0, changed: 0 });
      return;
    }
    const prevConvs = prevPublished.conversations;
    publishedState = nextPublished;
    if (prevPublished.connection !== "reconnecting" && nextPublished.connection === "reconnecting") {
      expediteTailRecovery();
    } else if (
      prevConvs !== state.conversations ||
      prevPublished.companionTurns !== state.companionTurns ||
      prevPublished.companionConversations !== state.companionConversations ||
      prevPublished.agents !== state.agents
    ) {
      watchActiveTails();
    }
    const treeChanged = opts?.treeChanged ?? true;
    if (treeChanged) {
      for (const l of treeListeners) l();
    }
    const convIds = opts?.convIds;
    if (convIds) {
      for (const id of convIds) {
        const setForAgent = convListeners.get(id);
        if (setForAgent) for (const l of setForAgent) l();
      }
    } else if (nextPublished.conversations !== prevConvs) {
      for (const [id, setForAgent] of convListeners) {
        if (nextPublished.conversations[id] !== prevConvs[id]) {
          for (const l of setForAgent) l();
        }
      }
    }
    const companionIds = opts?.companionIds;
    if (companionIds) {
      for (const pid of companionIds) {
        const setForCompanion = companionListeners.get(pid);
        if (setForCompanion) for (const l of setForCompanion) l();
      }
    } else if (
      companionListeners.size &&
      COMPANION_DETAIL_KEYS.some((key) => nextPublished[key] !== prevPublished[key])
    ) {
      for (const [pid, setForCompanion] of companionListeners) {
        if (COMPANION_DETAIL_KEYS.some((key) => nextPublished[key]?.[pid] !== prevPublished[key]?.[pid])) {
          for (const l of setForCompanion) l();
        }
      }
    }
    if (changeListeners.size > 0) {
      const change: StoreChange = {
        treeChanged,
        ...(convIds ? { convIds } : {}),
        ...(companionIds ? { companionIds } : {}),
      };
      for (const l of changeListeners) l(change);
    }
    for (const l of listeners) l();
    clientPerfEnd("store.publish", startedAt, {
      count: listeners.size + treeListeners.size,
      changed: (opts?.convIds?.length ?? 0) + (opts?.companionIds?.length ?? 0),
    });
  };

  const flushPendingPublish = () => {
    if (!pendingPublish) return;
    const batch = pendingPublish;
    pendingPublish = null;
    if (batch.timer !== null) clearTimeout(batch.timer);
    if (batch.raf !== null && typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(batch.raf);
    }
    if (disposed) return;
    republishNow({
      treeChanged: batch.treeChanged,
      ...(batch.convIds !== null ? { convIds: [...batch.convIds] } : {}),
      ...(batch.companionIds !== null ? { companionIds: [...batch.companionIds] } : {}),
    });
  };

  const republish = (opts?: PublishOpts) => {
    if (pendingPublish) {
      mergePendingPublish(opts);
      flushPendingPublish();
      return;
    }
    republishNow(opts);
  };

  const set = (next: HostState, opts?: PublishOpts) => {
    if (next === state) return;
    state = next;
    republish(opts);
  };

  /**
   * Updates canonical `state` synchronously while coalescing consecutive SSE replay/burst
   * subscriber notifications into a single macrotask flush.
   */
  const setBatched = (next: HostState, opts?: PublishOpts) => {
    if (next === state) return;
    if (!performanceFlags.clientFrameBatching) {
      set(next, opts);
      return;
    }
    state = next;
    mergePendingPublish(opts);
    schedulePendingPublish();
  };

  const cancelDesyncTimer = (agentId: string) => {
    const timer = desyncTimers.get(agentId);
    if (timer !== undefined) {
      clearTimeout(timer);
      desyncTimers.delete(agentId);
    }
  };

  const clearAllDesyncTimers = () => {
    for (const timer of desyncTimers.values()) clearTimeout(timer);
    desyncTimers.clear();
  };

  const scheduleDesyncResync = (agentId: string, reason: "delta" | "stale" = "delta") => {
    if (reason === "stale") {
      dirtyConversations.add(agentId);
    } else {
      deltaDesyncedConversations.add(agentId);
    }
    if (disposed || state.connection !== "live" || desyncTimers.has(agentId) || loading.has(agentId)) return;
    const timer = setTimeout(() => {
      desyncTimers.delete(agentId);
      if (
        disposed ||
        state.connection !== "live" ||
        (!dirtyConversations.has(agentId) && !deltaDesyncedConversations.has(agentId))
      ) {
        return;
      }
      if (observedAgentIds !== null && !observedAgentIds.includes(agentId)) {
        if (deltaDesyncedConversations.has(agentId)) dirtyConversations.add(agentId);
        return;
      }
      void loadConversation(agentId, { silent: true });
    }, DELTA_DESYNC_RESYNC_MS);
    desyncTimers.set(agentId, timer);
  };

  const cancelPendingTreePersist = () => {
    treeSaveCancel?.();
    treeSaveCancel = null;
    treeSavePendingFn = null;
  };

  const flushPendingTreePersist = () => {
    const fn = treeSavePendingFn;
    cancelPendingTreePersist();
    fn?.();
  };

  const scheduleTreePersist = (immediate = false) => {
    if (!treeCacheKey || !state.host || disposed) return;
    const { host, executors, projects, workspaces, agents } = state;
    if (
      lastSavedTreeRef &&
      lastSavedTreeRef.host === host &&
      lastSavedTreeRef.executors === executors &&
      lastSavedTreeRef.projects === projects &&
      lastSavedTreeRef.workspaces === workspaces &&
      lastSavedTreeRef.agents === agents &&
      lastSavedTreeRef.snapshotMeta === persistedSnapshotMeta
    ) {
      return;
    }
    const write = () => {
      treeSaveCancel = null;
      treeSavePendingFn = null;
      if (!treeCacheKey || !state.host || disposed || options.isCurrentCacheScope?.() === false) return;
      const slimExecutors = state.executors.map((ex) => {
        const { auth: _auth, installation: _inst, environment: _env, ...rest } = ex;
        return projectCompactExecutor(rest);
      });
      const snapshotTree = {
        host: state.host,
        executors: slimExecutors,
        projects: state.projects,
        workspaces: state.workspaces,
        agents: state.agents,
      };
      lastSavedTreeRef = {
        snapshotMeta: persistedSnapshotMeta,
        host: state.host,
        executors: state.executors,
        projects: state.projects,
        workspaces: state.workspaces,
        agents: state.agents,
      };
      const meta = persistedSnapshotMeta;
      const snapExtra =
        persistedSnapshotMeta &&
        persistedSnapshotMeta.snapshot.host.id === state.host.id &&
        persistedSnapshotMeta.snapshot.host.dataEpoch === state.host.dataEpoch &&
        persistedSnapshotMeta.snapshot.host.instanceId === state.host.instanceId
          ? {
              snapshot: persistedSnapshotMeta.snapshot,
              etag: persistedSnapshotMeta.etag,
              snapshotPath: persistedSnapshotMeta.snapshotPath,
            }
          : undefined;
      const saved = cache.putTree(
        treeCacheKey,
        {
          observedAt: Date.now(),
          grantId: options.grantId ?? "local",
          tree: snapshotTree,
        },
        snapExtra ?? {},
      );
      if (client.baseUrl === "") {
        void saved.then((committed) => {
          if (!committed || disposed || meta !== persistedSnapshotMeta || options.isCurrentCacheScope?.() === false)
            return;
          // A hint published before the matching IDB transaction committed can
          // cause the next page to receive a 304 with no usable response body.
          try {
            if (snapExtra) {
              globalThis.localStorage?.setItem(
                "ramulus.snap.etag.v1",
                JSON.stringify({
                  treeCacheKey,
                  path: snapExtra.snapshotPath,
                  etag: snapExtra.etag,
                }),
              );
            } else {
              globalThis.localStorage?.removeItem("ramulus.snap.etag.v1");
            }
          } catch {
            /* Storage access is optional. */
          }
        });
      }
    };
    if (immediate) {
      cancelPendingTreePersist();
      write();
    } else if (treeSaveCancel === null) {
      treeSavePendingFn = write;
      treeSaveCancel = scheduleIdlePersist(500, 2_500, write);
    }
  };

  const cancelDeltaFlush = () => {
    deltaFlushCancel?.();
    deltaFlushCancel = null;
  };

  /**
   * Applies buffered streaming deltas in ONE immutable state update.
   * When `onlyAgentId` is provided (e.g. before a durable SSE event for one agent), only that
   * agent's deltas are flushed synchronously while sibling streaming agents remain rAF-coalesced.
   */
  const flushDeltaBuffer = (onlyAgentId?: string) => {
    if (deltaBuffer.length === 0) {
      if (!onlyAgentId) cancelDeltaFlush();
      return;
    }
    let batch: StreamDelta[];
    if (onlyAgentId) {
      batch = [];
      let remaining: StreamDelta[] | null = null;
      for (const d of deltaBuffer) {
        if (d.agentId === onlyAgentId) {
          batch.push(d);
        } else {
          remaining ??= [];
          remaining.push(d);
        }
      }
      if (batch.length === 0) return;
      deltaBuffer = remaining ?? [];
      if (deltaBuffer.length === 0) cancelDeltaFlush();
    } else {
      cancelDeltaFlush();
      batch = deltaBuffer;
      deltaBuffer = [];
    }

    const byAgent = new Map<string, StreamDelta[]>();
    for (const d of batch) {
      recordConversationUpdate(d);
      let list = byAgent.get(d.agentId);
      if (!list) {
        list = [];
        byAgent.set(d.agentId, list);
      }
      list.push(d);
    }

    let nextConvs: Record<string, ConversationState> | null = null;
    const touched: string[] = [];

    for (const [agentId, rawDeltas] of byAgent) {
      const conv = state.conversations[agentId];
      if (conv?.status !== "ready") continue;
      // Coalesce contiguous deltas for the same (itemId, field) in this frame to avoid O(N^2) string clones.
      let deltas: StreamDelta[];
      const [firstDelta] = rawDeltas;
      if (rawDeltas.length <= 1 || !firstDelta) {
        deltas = rawDeltas;
      } else {
        deltas = [];
        let runHead = firstDelta;
        let runEnd = runHead.offset + runHead.delta.length;
        let runParts: string[] | null = null;
        for (let i = 1; i < rawDeltas.length; i++) {
          const next = rawDeltas[i];
          if (!next) continue;
          if (next.itemId === runHead.itemId && next.field === runHead.field && next.offset === runEnd) {
            if (!runParts) runParts = [runHead.delta];
            runParts.push(next.delta);
            runEnd += next.delta.length;
          } else {
            deltas.push(runParts ? { ...runHead, delta: runParts.join("") } : runHead);
            runHead = next;
            runEnd = next.offset + next.delta.length;
            runParts = null;
          }
        }
        deltas.push(runParts ? { ...runHead, delta: runParts.join("") } : runHead);
      }
      let itemsCopy: Item[] | null = null;
      let changedItemId: string | null = null;
      let changedTurnId: string | null = null;
      let changedIndex = -1;
      let changedItemIds: string[] | null = null;
      // Most streams update only the last few items. Extend the batch index backwards on demand.
      const idxById = deltas.length > 1 ? new Map<string, number>() : null;
      let unindexed = conv.items.length;
      let desynced = false;
      for (const d of deltas) {
        const currentItems = itemsCopy ?? conv.items;
        let idx: number;
        if (idxById) {
          while (!idxById.has(d.itemId) && unindexed > 0) {
            unindexed--;
            const indexedItem = conv.items[unindexed];
            if (indexedItem) idxById.set(indexedItem.id, unindexed);
          }
          idx = idxById.get(d.itemId) ?? -1;
        } else {
          idx = currentItems.findLastIndex((item) => item.id === d.itemId);
        }
        if (idx === -1) {
          if (!conv.hasNewer) desynced = true;
          continue;
        }
        const item = currentItems[idx];
        if (!item) continue;
        const updatedItem = updateStreamingItem(item, d);
        if (updatedItem === null) desynced = true;
        if (updatedItem) {
          itemsCopy ??= conv.items.slice();
          itemsCopy[idx] = updatedItem;
          if (changedItemId !== null && changedItemId !== d.itemId) {
            changedItemIds ??= [changedItemId];
            if (!changedItemIds.includes(d.itemId)) changedItemIds.push(d.itemId);
          }
          if (changedItemId === null) {
            changedItemId = d.itemId;
            changedTurnId = item.turnId;
            changedIndex = idx;
          }
        }
      }
      if (desynced) scheduleDesyncResync(agentId);
      if (itemsCopy) {
        nextConvs ??= { ...state.conversations };
        const nextConversation = retainConversationLayout({ ...conv, items: itemsCopy }, conv);
        nextConvs[agentId] = changedItemIds
          ? markConversationChange(nextConversation, { kind: "refresh", itemIds: changedItemIds })
          : markConversationChange(nextConversation, {
              kind: "stream",
              ...(changedItemId ? { itemId: changedItemId } : {}),
              ...(changedTurnId ? { turnId: changedTurnId } : {}),
              ...(changedIndex >= 0 ? { itemIndex: changedIndex } : {}),
            });
        convLastAccess.set(agentId, Date.now());
        touched.push(agentId);
      }
    }

    if (nextConvs && touched.length > 0) {
      set({ ...state, conversations: nextConvs }, { convIds: touched, treeChanged: false });
    }
  };

  let lastDeltaFrameAt = 0;
  const enqueueDeltas = (deltas: readonly StreamDelta[]) => {
    if (deltas.length === 0) return;
    const wasEmpty = deltaBuffer.length === 0;
    deltaBuffer.push(...deltas);
    if (deltaFlushCancel) return;
    const isPageHidden = typeof globalThis.document !== "undefined" && globalThis.document.visibilityState === "hidden";
    // While the page/window is hidden (minimized or in another Space), coalesce streaming deltas at
    // 250ms instead of 60Hz so background multi-agent streams stop burning main-thread CPU; returning
    // to visible flushes any buffered deltas immediately in `visibilitychange`.
    if (isPageHidden) {
      const timer = setTimeout(() => {
        deltaFlushCancel = null;
        lastDeltaFrameAt = Date.now();
        flushDeltaBuffer();
      }, 250);
      deltaFlushCancel = () => clearTimeout(timer);
      return;
    }
    // Leading-edge 0ms macrotask flush on the first token of a new burst (0–1ms client TTFT while
    // still coalescing all buffered SSE frames arriving in the same socket read/microtask turn into
    // one React render), followed by frame-aligned rAF coalescing for subsequent tokens.
    const now = Date.now();
    if (wasEmpty && now - lastDeltaFrameAt >= 16) {
      const id = setTimeout(() => {
        deltaFlushCancel = null;
        lastDeltaFrameAt = Date.now();
        flushDeltaBuffer();
      }, 0);
      deltaFlushCancel = () => clearTimeout(id);
      return;
    }
    const useRaf =
      typeof globalThis.requestAnimationFrame === "function" && typeof globalThis.cancelAnimationFrame === "function";
    if (useRaf) {
      const rafId = globalThis.requestAnimationFrame(() => {
        deltaFlushCancel = null;
        lastDeltaFrameAt = Date.now();
        flushDeltaBuffer();
      });
      deltaFlushCancel = () => globalThis.cancelAnimationFrame(rafId);
    } else {
      const timer = setTimeout(() => {
        deltaFlushCancel = null;
        lastDeltaFrameAt = Date.now();
        flushDeltaBuffer();
      }, 16);
      deltaFlushCancel = () => clearTimeout(timer);
    }
  };

  let focusSyncMicrotaskScheduled = false;
  const scheduleFocusSync = () => {
    if (focusSyncMicrotaskScheduled) return;
    focusSyncMicrotaskScheduled = true;
    queueMicrotask(() => {
      focusSyncMicrotaskScheduled = false;
      if (!disposed) syncFocus();
    });
  };

  const resolveDeltaWindowMs = (profile: StreamProfile): number | null => {
    if (profile === "constrained") {
      const q = client.getLinkQuality?.();
      return q?.grade === "poor" || lowBandwidthMode === "on" ? 160 : 120;
    }
    if (profile !== "lan") return null;
    const rtt = client.observedRttMs?.();
    if (rtt === null || rtt === undefined || !Number.isFinite(rtt) || rtt < 50) return 16;
    if (rtt < 150) return 50;
    return 90;
  };

  const isRemoteOrNonLoopback = () =>
    currentProfile !== "local" || directRouteKind !== null || client.getRouteKind?.() != null;

  const syncFocus = () => {
    const localFocus = hasFocusFilter ? observedAgentIds : null;
    if (activeSharedSse) {
      if (activeSharedSse.role() === "follower") {
        activeSharedSse.setLocalFocus(localFocus);
        return;
      }
      if (activeSharedSse.role() === "leader") {
        // Keep Leader's local focus updated before computing the union with Follower tabs.
        activeSharedSse.setLocalFocus(localFocus);
      }
    }
    const profile = resolveProfile();
    if (!activeStreamId || !activeStreamAttempt || activeStreamAttempt.signal.aborted || !client.updateEventFocus)
      return;
    const effectiveFocus =
      activeSharedSse && activeSharedSse.role() === "leader" ? activeSharedSse.getEffectiveFocus() : localFocus;
    const deltaWindowMs = resolveDeltaWindowMs(profile);
    const focusPart = effectiveFocus !== null ? canonicalFocusKey(effectiveFocus) : "*";
    const wsPart = hasObservedWorkspace ? `|ws:${observedChangesWorkspaceId ?? ""}` : "";
    const deltaPart = deltaWindowMs !== null ? `|d:${deltaWindowMs}` : "";
    const payloadKey = `${focusPart}|${profile}${wsPart}${deltaPart}`;
    if (focusWrite?.streamId === activeStreamId) {
      focusWrite.queued = payloadKey !== lastSentFocusKey;
      return;
    }
    if (payloadKey === lastSentFocusKey) return;
    const sentStreamId = activeStreamId;
    const signal = activeStreamAttempt.signal;
    const recovering = lastSentFocusKey === null;
    const changedAgents = !lastSentFocusKey?.startsWith(`${focusPart}|`);
    const write = { streamId: sentStreamId, queued: false, changedAgents, skippedThrough: 0 };
    focusWrite = write;
    lastSentFocusKey = payloadKey;
    void client
      .updateEventFocus(
        sentStreamId,
        effectiveFocus,
        profile,
        signal,
        hasObservedWorkspace ? observedChangesWorkspaceId : undefined,
        deltaWindowMs,
      )
      .then(() => {
        // The stream may have advanced its cursor while filtering out this tab.
        if (signal.aborted || focusWrite !== write) return;
        if (recovering || write.skippedThrough) catchUpVisibleConversations("focus", write.skippedThrough);
      })
      .catch((error) => {
        if (signal.aborted || focusWrite !== write || activeStreamId !== sentStreamId) return;
        lastSentFocusKey = null;
        if (error instanceof HostRequestError && (error.status === 401 || error.code.startsWith("host_identity_"))) {
          invalidate(error.message);
          return;
        }
        if (!isRemoteOrNonLoopback() || isBrowserOffline()) return;
        const gone = error instanceof HostRequestError && error.status === 404;
        if (!gone && !isTransientHostReadError(error)) return;
        if (!gone && !recovering && error?.name !== "TimeoutError") {
          // Retry once, coalescing any intervening tab changes into the latest focus.
          write.queued = true;
          return;
        }
        // A missing or unresponsive subscription can still send healthy heartbeats.
        // Reopen with the current focus in the URL and fill the skipped message bodies.
        wakeStalledStream();
        catchUpVisibleConversations("focus", write.skippedThrough);
      })
      .finally(() => {
        if (focusWrite !== write) return;
        focusWrite = null;
        if (write.queued && activeStreamId === sentStreamId) syncFocus();
      });
  };

  function conversationTail<T extends Pick<ConversationState, "turns" | "items" | "hasMore" | "oldestTurnIndex">>(
    conversation: T,
  ): T {
    if (conversation.turns.length <= DEFAULT_INITIAL_TURN_LIMIT) return conversation;
    const turns = conversation.turns.slice(-DEFAULT_INITIAL_TURN_LIMIT);
    const [firstTurn] = turns;
    if (!firstTurn) return conversation;
    const keepTurnIds = new Set(turns.map((turn) => turn.id));
    const items = conversation.items.filter((item) => keepTurnIds.has(item.turnId) || item.kind === "follow_up");
    return { ...conversation, turns, items, hasMore: true, oldestTurnIndex: firstTurn.index };
  }

  function hydrateCachedConversation(cached: CachedConversationRecord): ConversationState {
    const { turns, items, hasMore, oldestTurnIndex, seq } = conversationTail(cached);
    return {
      status: "ready",
      turns,
      items,
      hasMore,
      oldestTurnIndex,
      hasNewer: false,
      newestTurnIndex: turns.at(-1)?.index ?? null,
      seq,
      cached: true,
      error: null,
    };
  }

  // Keep the projection contiguous. Drop only the far edge and leave the existing
  // before/after cursor contract intact so reversing direction can refill it.
  function trimPagedConversation(
    agentId: string,
    conversation: ConversationState,
    older: boolean,
    added: number,
  ): ConversationState {
    const { turns, items } = conversation;
    const protectedCount = added + adjacentTurnLimitForProfile(currentProfile);
    if (
      !added ||
      turns.length <= protectedCount ||
      selectedConversations.has(agentId) ||
      state.connection !== "live" ||
      isBrowserOffline() ||
      (older ? loadingNewer : loadingOlder).has(agentId)
    )
      return conversation;
    let bytes = 0;
    for (const turn of turns) bytes += estimateRecordBytes(turn);
    for (const item of items) bytes += estimateRecordBytes(item);
    if (bytes <= maxRamConversationBytes) return conversation;

    const itemBytes = new Map<string, number>();
    const pinned = new Set<string>();
    for (const item of items) {
      itemBytes.set(item.turnId, (itemBytes.get(item.turnId) ?? 0) + estimateRecordBytes(item));
      if (
        ((item.kind === "permission_request" || item.kind === "question" || item.kind === "follow_up") &&
          item.status === "pending") ||
        ((item.kind === "agent_message" || item.kind === "reasoning") && item.streaming) ||
        (item.kind === "tool_call" && item.status === "running")
      )
        pinned.add(item.turnId);
    }
    const anchor = conversationReadAnchors.get(agentId);
    const anchorIndex = anchor === undefined ? -1 : turns.findIndex((turn) => turn.index === anchor);
    const dropped = new Set<string>();
    // Reclaim some headroom so small pages do not churn both edges every time.
    while (bytes > maxRamConversationBytes * 0.8 && turns.length - dropped.size > protectedCount) {
      const index = older ? turns.length - dropped.size - 1 : dropped.size;
      const turn = turns[index];
      if (
        !turn ||
        turn.status === "running" ||
        pinned.has(turn.id) ||
        (anchorIndex >= 0 && Math.abs(index - anchorIndex) <= ADJACENT_TURN_PAGE_LIMIT)
      )
        break;
      dropped.add(turn.id);
      bytes -= estimateRecordBytes(turn) + (itemBytes.get(turn.id) ?? 0);
    }
    if (!dropped.size) return conversation;
    const kept = older ? turns.slice(0, -dropped.size) : turns.slice(dropped.size);
    return {
      ...conversation,
      turns: kept,
      items: items.filter((item) => !dropped.has(item.turnId)),
      ...(older
        ? { hasNewer: true, newestTurnIndex: kept.at(-1)?.index ?? null }
        : { hasMore: true, oldestTurnIndex: kept[0]?.index ?? null }),
    };
  }

  const pendingConvPersistCancels = new Map<string, () => void>();

  const cancelPendingConvPersist = (agentId?: string) => {
    if (agentId !== undefined) {
      const cancel = pendingConvPersistCancels.get(agentId);
      if (cancel !== undefined) {
        cancel();
        pendingConvPersistCancels.delete(agentId);
      }
      return;
    }
    for (const cancel of pendingConvPersistCancels.values()) cancel();
    pendingConvPersistCancels.clear();
  };

  const persistConversation = (agentId: string, conv: ConversationState) => {
    cancelPendingConvPersist(agentId);
    const scope = currentScope();
    // Historical windows never replace the cached tail.
    if (!scope || conv.status !== "ready" || conv.hasNewer) return;
    const { turns, items, hasMore, oldestTurnIndex } = conversationTail(conv);
    void cache.putConversation(scope, {
      agentId,
      turns,
      items,
      hasMore: hasMore ?? false,
      oldestTurnIndex: oldestTurnIndex ?? turns[0]?.index ?? null,
      seq: conv.seq ?? state.seq,
    });
  };

  /** Coalesces rapid `turn.upserted` replay bursts into a single idle IndexedDB write per agent. */
  const schedulePersistConversation = (agentId: string) => {
    if (disposed || pendingConvPersistCancels.has(agentId)) return;
    const cancel = scheduleIdlePersist(220, 2_000, () => {
      pendingConvPersistCancels.delete(agentId);
      if (disposed) return;
      const latest = state.conversations[agentId];
      if (latest) persistConversation(agentId, latest);
    });
    pendingConvPersistCancels.set(agentId, cancel);
  };

  const flushPendingConvPersists = () => {
    if (pendingConvPersistCancels.size === 0) return;
    const ids = [...pendingConvPersistCancels.keys()];
    cancelPendingConvPersist();
    for (const id of ids) {
      const latest = state.conversations[id];
      if (latest) persistConversation(id, latest);
    }
  };

  const evictColdConversations = () => {
    const allIds = Object.keys(state.conversations);
    if (allIds.length <= maxRamConversations) return;
    const observedSet = observedAgentIds ? new Set(observedAgentIds) : null;
    const candidates: string[] = [];
    for (const id of allIds) {
      if (observedSet?.has(id) || selectedConversations.has(id)) continue;
      if (loading.has(id) || loadingOlder.has(id) || loadingNewer.has(id)) continue;
      const conv = state.conversations[id];
      if (conv?.turns.some((t) => t.status === "running")) continue;
      candidates.push(id);
    }
    if (candidates.length === 0) return;
    candidates.sort((a, b) => (convLastAccess.get(a) ?? 0) - (convLastAccess.get(b) ?? 0));
    const excess = allIds.length - maxRamConversations;
    const victims = candidates.slice(0, excess);
    if (victims.length === 0) return;
    const nextConvs = { ...state.conversations };
    for (const victimId of victims) {
      const conv = nextConvs[victimId];
      if (conv?.status === "ready") persistConversation(victimId, conv);
      delete nextConvs[victimId];
      convLastAccess.delete(victimId);
      conversationReadAnchors.delete(victimId);
      discardOlderPrefetch(victimId);
      itemReads.invalidate(JSON.stringify(victimId), { hard: true });
    }
    set({ ...state, conversations: nextConvs }, { convIds: victims, treeChanged: false });
  };

  const describe = (err: unknown) => formatClientErrorMessage(err);

  function mergeSyncWarnings(
    existing: readonly HostSyncWarning[] | undefined,
    incoming: readonly ProtocolDecodeIssue[],
  ): HostSyncWarning[] {
    if (incoming.length === 0) return existing ? [...existing] : [];
    const map = new Map<string, HostSyncWarning>();
    for (const item of existing ?? []) map.set(item.id, item);
    for (const issue of incoming) {
      const id = `${issue.scope}:${issue.slice}:${issue.path}:${issue.action}`;
      const prev = map.get(id);
      if (prev) {
        map.delete(id);
        map.set(id, {
          ...prev,
          recordId: issue.recordId ?? prev.recordId,
          code: issue.code,
          message: issue.message,
          count: prev.count + 1,
          lastSeenAt: Math.max(prev.lastSeenAt, issue.observedAt),
        });
      } else {
        map.set(id, {
          id,
          scope: issue.scope,
          slice: issue.slice,
          recordId: issue.recordId,
          path: issue.path,
          code: issue.code,
          message: issue.message,
          action: issue.action,
          count: 1,
          firstSeenAt: issue.observedAt,
          lastSeenAt: issue.observedAt,
        });
      }
    }
    const ordered = [...map.values()];
    return ordered.length > MAX_SYNC_WARNINGS ? ordered.slice(-MAX_SYNC_WARNINGS) : ordered;
  }

  function recordDecodeIssues(issues: readonly ProtocolDecodeIssue[]): void {
    if (disposed || issues.length === 0) return;
    const nextWarnings = mergeSyncWarnings(state.syncWarnings, issues);
    set({ ...state, syncWarnings: nextWarnings }, { convIds: [], companionIds: [], treeChanged: true });
  }

  function dismissSyncWarnings(): void {
    if (disposed || !(state.syncWarnings && state.syncWarnings.length > 0)) return;
    set({ ...state, syncWarnings: EMPTY_SYNC_WARNINGS }, { convIds: [], companionIds: [], treeChanged: true });
  }

  const hasRunningTurn = (agentId: string, conv?: ConversationState): boolean => {
    const agentState = state.agents.find((a) => a.id === agentId)?.state;
    return Boolean(
      conv?.turns.some((t) => t.status === "running") || agentState === "running" || agentState === "waiting",
    );
  };

  function sameWorkspaceChanges(a: WorkspaceChanges | null, b: WorkspaceChanges): boolean {
    if (!a || a.branch !== b.branch || a.files.length !== b.files.length) return false;
    for (const [i, x] of a.files.entries()) {
      const y = b.files[i];
      if (
        !y ||
        x.path !== y.path ||
        x.area !== y.area ||
        x.status !== y.status ||
        x.additions !== y.additions ||
        x.deletions !== y.deletions ||
        Boolean(x.untracked) !== Boolean(y.untracked)
      ) {
        return false;
      }
    }
    return true;
  }

  function clearChangesReloadTimers() {
    for (const timer of changesReloadTimers.values()) clearTimeout(timer);
    changesReloadTimers.clear();
  }

  function scheduleObservedChangesReload(workspaceId: string, delayMs = 180) {
    if (disposed || state.connection !== "live" || !watchedChangesRefs.has(workspaceId)) return;
    const existing = changesReloadTimers.get(workspaceId);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      changesReloadTimers.delete(workspaceId);
      if (disposed || state.connection !== "live" || !watchedChangesRefs.has(workspaceId)) return;
      loadWorkspaceChanges(workspaceId, { force: true, silent: true, whileObserved: true });
    }, delayMs);
    changesReloadTimers.set(workspaceId, timer);
  }

  function trimIdleChanges(rows: HostState["changesByWorkspace"]): HostState["changesByWorkspace"] {
    const idle = Object.keys(rows).filter((id) => !watchedChangesRefs.has(id) && !changesReads.has(id));
    if (idle.length <= MAX_IDLE_CHANGES) return rows;
    const trimmed = { ...rows };
    for (const id of idle.slice(0, -MAX_IDLE_CHANGES)) delete trimmed[id];
    return trimmed;
  }

  function publishWorkspaceChanges(workspaceId: string, changes: ChangesState) {
    const rows = { ...state.changesByWorkspace };
    delete rows[workspaceId];
    rows[workspaceId] = changes;
    set({ ...state, changesByWorkspace: trimIdleChanges(rows) });
  }

  function cancelChangesReads() {
    if (changesReads.size === 0) return state.changesByWorkspace;
    const rows = { ...state.changesByWorkspace };
    for (const [workspaceId, read] of changesReads) {
      read.controller.abort();
      const row = rows[workspaceId];
      if (row?.data) rows[workspaceId] = { ...row, pending: false, refreshing: false };
      else delete rows[workspaceId];
    }
    changesReads.clear();
    return trimIdleChanges(rows);
  }

  function primeWorkspaceChanges(workspaceId: string, data: WorkspaceChanges) {
    if (!abort || disposed || state.connection === "unauthorized") return;
    changesReads.get(workspaceId)?.controller.abort();
    changesReads.delete(workspaceId);
    const key = `changes:${workspaceId}`;
    const prev = state.changesByWorkspace[workspaceId]?.data ?? null;
    const stableData = sameWorkspaceChanges(prev, data) && prev ? prev : data;
    resources.prime(key, stableData, { staleTimeMs: 15_000, tags: [`workspace:${workspaceId}`] });
    invalidateResource(`diff:${workspaceId}:`);
    publishWorkspaceChanges(workspaceId, {
      data: stableData,
      pending: false,
      refreshing: false,
      error: null,
      updatedAt: Date.now(),
    });
  }

  function loadWorkspaceChanges(workspaceId: string, loadOpts?: WorkspaceChangesReadOptions) {
    if (state.connection !== "live" || disposed) return;
    const force = loadOpts?.force ?? false;
    const silent = loadOpts?.silent ?? false;
    const requiresObserver = loadOpts?.whileObserved ?? false;
    if (requiresObserver && !watchedChangesRefs.has(workspaceId)) return;
    const active = changesReads.get(workspaceId);
    if (active) {
      if (force) {
        active.rerun = {
          silent: (active.rerun?.silent ?? true) && silent,
          requiresObserver: (active.rerun?.requiresObserver ?? true) && requiresObserver,
        };
      }
      return;
    }
    const key = `changes:${workspaceId}`;
    const warmEntry = resources.peek<WorkspaceChanges>(key);
    const current = state.changesByWorkspace[workspaceId];
    if (!force && warmEntry && !warmEntry.stale) {
      if (current?.data === warmEntry.data && !current.refreshing && current.error === null) return;
      publishWorkspaceChanges(workspaceId, {
        data: warmEntry.data,
        pending: false,
        refreshing: false,
        error: null,
        updatedAt: warmEntry.updatedAt,
      });
      return;
    }
    const controller = new AbortController();
    changesReads.set(workspaceId, { controller });
    const previous = warmEntry?.data ?? current?.data ?? null;
    const prevUpdatedAt = current?.updatedAt ?? warmEntry?.updatedAt ?? null;
    const quietRefresh =
      silent &&
      previous !== null &&
      Boolean(current && current.data === previous && !current.pending && !current.refreshing);
    const publish = (data: WorkspaceChanges | null, error: string | null, updatedAt: number | null) => {
      const read = changesReads.get(workspaceId);
      if (read?.controller !== controller || controller.signal.aborted) return;
      changesReads.delete(workspaceId);
      const nextData = data && sameWorkspaceChanges(previous, data) && previous ? previous : data;
      const latestRow = state.changesByWorkspace[workspaceId];
      if (
        quietRefresh &&
        latestRow &&
        latestRow.data === nextData &&
        latestRow.error === error &&
        !latestRow.pending &&
        !latestRow.refreshing
      ) {
        // Silent refresh returned identical data: stamp updatedAt without broadcasting treeChanged to the whole UI.
        const rows = { ...state.changesByWorkspace, [workspaceId]: { ...latestRow, updatedAt } };
        set({ ...state, changesByWorkspace: trimIdleChanges(rows) }, { treeChanged: false });
      } else {
        publishWorkspaceChanges(workspaceId, {
          data: nextData,
          pending: false,
          refreshing: false,
          error,
          updatedAt,
        });
      }
      if (read.rerun) {
        loadWorkspaceChanges(workspaceId, {
          force: true,
          silent: read.rerun.silent,
          whileObserved: read.rerun.requiresObserver,
        });
      }
    };
    if (!quietRefresh) {
      publishWorkspaceChanges(workspaceId, {
        data: previous,
        pending: !(silent && previous !== null),
        refreshing: true,
        error: silent ? (current?.error ?? null) : null,
        updatedAt: prevUpdatedAt,
      });
    }
    void resources
      .read(key, (sig) => client.workspaceChanges(workspaceId, sig, force ? { fresh: true } : undefined), {
        force: true,
        signal: controller.signal,
        staleTimeMs: 15_000,
        tags: [`workspace:${workspaceId}`],
      })
      .then(
        (data) => publish(data, null, Date.now()),
        (err: unknown) => {
          if (controller.signal.aborted) return;
          if (err instanceof HostRequestError && (err.status === 401 || err.code.startsWith("host_identity_"))) {
            invalidate(err.message);
            return;
          }
          const denied = err instanceof HostRequestError && err.status === 403;
          if (denied) invalidateResource(key, { hard: true, exact: true });
          const keepCached = silent && previous !== null && isTransientHostReadError(err);
          publish(denied ? null : previous, keepCached ? (current?.error ?? null) : describe(err), prevUpdatedAt);
        },
      );
  }

  function cancelAgentConversationReads(agentId: string) {
    clearCatchUpRetry(agentRetries, agentId);
    itemReads.invalidate(JSON.stringify(agentId), { hard: true });
    discardOlderPrefetch(agentId);
    const tail = loading.get(agentId);
    if (tail) {
      tail.updates.clear();
      tail.controller.abort();
      loading.delete(agentId);
    }
    const older = loadingOlder.get(agentId);
    if (older) {
      older.controller.abort();
      loadingOlder.delete(agentId);
    }
    const newer = loadingNewer.get(agentId);
    if (newer) {
      newer.controller.abort();
      loadingNewer.delete(agentId);
    }
  }

  function hydrateAgentIfMissing(
    baseState: HostState,
    hydratedAgent: Agent | undefined,
  ): { state: HostState; hydrated: boolean } {
    if (!hydratedAgent) return { state: baseState, hydrated: false };
    if (baseState.agents.some((a) => a.id === hydratedAgent.id)) return { state: baseState, hydrated: false };
    return { state: { ...baseState, agents: [...baseState.agents, hydratedAgent] }, hydrated: true };
  }

  function cancelConversationReads() {
    itemReads.clear();
    for (const id of prefetchedOlder.keys()) discardOlderPrefetch(id);
    for (const read of loading.values()) {
      read.updates.clear();
      read.controller.abort();
    }
    loading.clear();
    for (const read of loadingOlder.values()) read.controller.abort();
    loadingOlder.clear();
    for (const read of loadingNewer.values()) read.controller.abort();
    loadingNewer.clear();
  }

  function detachConnectionMonitors() {
    monitorCleanup?.();
    monitorCleanup = null;
    catchUpOnShow = false;
  }

  function settleAttemptWaiters() {
    if (attemptWaiters.size === 0) return;
    const waiters = [...attemptWaiters];
    attemptWaiters.clear();
    for (const resolve of waiters) resolve();
  }

  function waitForNextAttemptSettlement(signal?: AbortSignal): Promise<void> {
    if (disposed || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const done = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        attemptWaiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      attemptWaiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
      timer = setTimeout(done, RECHECK_WAIT_TIMEOUT_MS);
    });
  }

  function isOpeningFreshStream(): boolean {
    return (
      activeStreamAttempt !== null &&
      state.connection !== "live" &&
      Date.now() - activeStreamStartedAt < FRESH_STREAM_OPEN_GRACE_MS
    );
  }

  const relayBgSuspendMs = options.relayBgSuspendMs ?? 30_000;
  let relayBgSuspended = false;
  let cancelRelaySuspend: (() => void) | undefined;
  let relayBgResumeWake: (() => void) | null = null;

  function clearRelayBgSuspendTimer() {
    cancelRelaySuspend?.();
    cancelRelaySuspend = undefined;
  }

  function resumeFromRelayBgSuspend() {
    clearRelayBgSuspendTimer();
    if (!relayBgSuspended) return false;
    relayBgSuspended = false;
    const wake = relayBgResumeWake;
    if (wake) {
      relayBgResumeWake = null;
      wake();
    }
    return true;
  }

  function waitForRelayBgResume(signal: AbortSignal): Promise<void> {
    if (!relayBgSuspended || signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        if (relayBgResumeWake === finish) relayBgResumeWake = null;
        signal.removeEventListener("abort", finish);
        resolve();
      };
      relayBgResumeWake = finish;
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  function wakeReconnectLoop() {
    // Expedite the next attempt without erasing the outage's backoff history.
    resumeFromRelayBgSuspend();
    const wake = reconnectWake;
    if (wake) {
      reconnectWake = null;
      wake();
    }
  }

  const CATCHUP_BACKOFF_MAX_MS = 30_000;
  const FOREGROUND_PROBE_COOLDOWN_MS = 1_500;
  type CatchUpRetry = { attempts: number; timer: ReturnType<typeof setTimeout> | null };
  const agentRetries = new Map<string, CatchUpRetry>();
  const companionRetries = new Map<string, CatchUpRetry>();
  let lastForegroundProbeAt = 0;
  let foregroundProbeInFlight = false;

  function clearCatchUpRetry(retries: Map<string, CatchUpRetry>, id: string): void {
    const entry = retries.get(id);
    if (!entry) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    retries.delete(id);
  }

  function resetAllCatchUpRetries(): void {
    for (const retries of [agentRetries, companionRetries]) {
      for (const id of retries.keys()) clearCatchUpRetry(retries, id);
    }
  }

  // Keep a first open in the loading state through short network hiccups.
  // Bound that grace so a persistent error still offers an explicit retry.
  // With a warm tail we can continue revalidating quietly at a lower rate.
  function scheduleCatchUpRetry(kind: "agent" | "companion", id: string, cold: boolean): boolean {
    const agent = kind === "agent";
    const retries = agent ? agentRetries : companionRetries;
    const observed = () => (agent ? observedAgentIds === null || observedAgentIds.includes(id) : companionObserved(id));
    if (!abort || disposed || !observed() || state.connection !== "live") return false;
    const prev = retries.get(id);
    if (prev?.timer != null) return true;
    const attempts = (prev?.attempts ?? 0) + 1;
    if (cold && attempts > 3) return false;
    const delayMs = Math.min(CATCHUP_BACKOFF_MAX_MS, (cold ? 300 : 1_000) * 2 ** (attempts - 1));
    const timer = setTimeout(() => {
      const cur = retries.get(id);
      if (cur?.timer !== timer) return;
      cur.timer = null;
      const dirty = agent ? dirtyConversations : dirtyCompanionConversations;
      if (!dirty.has(id) || !observed() || !abort || disposed || state.connection !== "live" || isBrowserOffline()) {
        retries.delete(id);
        return;
      }
      if (globalThis.document?.visibilityState === "hidden") {
        catchUpOnShow = true;
        retries.delete(id);
        return;
      }
      if (agent) void loadConversation(id, { silent: true });
      else {
        pendingCompanionRecovery.add(id);
        drainCompanionRecovery();
      }
    }, delayMs);
    (timer as { unref?: () => void }).unref?.();
    retries.set(id, { attempts, timer });
    return true;
  }

  function runForegroundLivenessProbe(signal: AbortSignal | undefined): void {
    if (
      disposed ||
      !client.probeLiveness ||
      foregroundProbeInFlight ||
      state.connection !== "live" ||
      isBrowserOffline() ||
      !signal ||
      signal.aborted
    ) {
      return;
    }
    const now = Date.now();
    if (now - lastForegroundProbeAt < FOREGROUND_PROBE_COOLDOWN_MS) return;
    lastForegroundProbeAt = now;
    foregroundProbeInFlight = true;
    const probeAbort = new AbortController();
    const onParentAbort = () => probeAbort.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    const timeout = setTimeout(() => probeAbort.abort(), SILENT_RECONNECT_GRACE_MS);
    const stream = activeStreamAttempt;
    const activity = streamActivity;
    const wakeIfStillIdle = () => {
      // A queued HTTP probe can finish after an event, a heartbeat or an entirely new stream.
      if (state.connection === "live" && stream === activeStreamAttempt && activity === streamActivity) {
        wakeStalledStream();
      }
    };
    void client
      .probeLiveness(probeAbort.signal)
      .then((alive) => {
        if (disposed || signal.aborted) return;
        if (!alive) wakeIfStillIdle();
      })
      .catch((error) => {
        if (disposed || signal.aborted) return;
        if (error instanceof HostRequestError && (error.status === 401 || error.code.startsWith("host_identity_"))) {
          invalidate(error.message);
          return;
        }
        wakeIfStillIdle();
      })
      .finally(() => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", onParentAbort);
        foregroundProbeInFlight = false;
      });
  }

  function wakeStalledStream() {
    if (!abort || state.connection === "unauthorized") return;
    if (resumeFromRelayBgSuspend()) return;
    if (reconnectWake) {
      wakeReconnectLoop();
      return;
    }
    if (activeStreamAttempt) {
      wakeStreamImmediately = true;
      activeStreamAttempt.abort();
    }
  }

  function activeAgentTail(id: string) {
    const conv = state.conversations[id];
    return (
      conv?.status === "ready" &&
      !conv.hasNewer &&
      (conv.turns.at(-1)?.status === "running" || state.agents.some((a) => a.id === id && a.state === "running"))
    );
  }

  function activeCompanionTail(id: string) {
    const conv = state.companionConversations?.[id];
    return (
      conv?.status === "ready" &&
      !conv.hasNewer &&
      !companionScrollAnchors.has(id) &&
      companionObserved(id) &&
      state.companionTurns?.[id]?.some((turn) => turn.status === "running" || turn.status === "queued")
    );
  }

  let lastConversationProgressAt = 0;
  function activeConversationProgressAt() {
    if (
      observedAgentIds?.some(activeAgentTail) ||
      Object.keys(state.companionConversations ?? {}).some(activeCompanionTail)
    )
      return lastConversationProgressAt;
    return null;
  }

  let tailTimer: ReturnType<typeof setTimeout> | undefined;
  let gapTimer: ReturnType<typeof setTimeout> | undefined;
  function stopWatchingTails() {
    clearTimeout(tailTimer);
    clearTimeout(gapTimer);
    tailTimer = gapTimer = undefined;
  }

  // An HTTP health check can succeed on a different socket while SSE
  // is frozen. Let replay catch up before reopening from the applied cursor.
  function checkStreamGap(seq: number | undefined) {
    const stream = activeStreamAttempt;
    if (
      seq === undefined ||
      seq <= state.seq ||
      !stream ||
      gapTimer ||
      state.connection !== "live" ||
      !isRemoteOrNonLoopback() ||
      globalThis.document?.visibilityState !== "visible"
    )
      return;
    const activity = streamActivity;
    gapTimer = setTimeout(() => {
      gapTimer = undefined;
      if (
        !stream.signal.aborted &&
        stream === activeStreamAttempt &&
        activity === streamActivity &&
        !isBrowserOffline() &&
        globalThis.document?.visibilityState === "visible"
      )
        wakeStalledStream();
    }, FOREGROUND_PROBE_COOLDOWN_MS);
  }

  // Limit fallback reads to running, visible tails. A functioning stream
  // postpones the read. A quiet long-running tool backs off to one per 30s.
  function expediteTailRecovery() {
    clearTimeout(tailTimer);
    tailTimer = undefined;
    watchActiveTails(RECOVERING_TAIL_READ_MS);
  }

  function watchActiveTails(delay = state.connection === "live" ? STALLED_TAIL_READ_MS : RECOVERING_TAIL_READ_MS) {
    if (
      tailTimer ||
      !abort ||
      abort.signal.aborted ||
      !isRemoteOrNonLoopback() ||
      isBrowserOffline() ||
      globalThis.document?.visibilityState !== "visible" ||
      activeConversationProgressAt() === null
    )
      return;
    tailTimer = setTimeout(() => {
      tailTimer = undefined;
      if (
        !abort ||
        abort.signal.aborted ||
        isBrowserOffline() ||
        globalThis.document?.visibilityState !== "visible" ||
        activeConversationProgressAt() === null
      )
        return;
      if (state.connection === "live" && Date.now() - lastEventAt < STALLED_TAIL_READ_MS) {
        watchActiveTails();
        return;
      }
      catchUpVisibleConversations("active");
      watchActiveTails(Math.min(Math.max(STALLED_TAIL_READ_MS, delay * 2), CATCHUP_BACKOFF_MAX_MS));
    }, delay);
  }

  // Read the visible tails independently of the tree and SSE handshake. A
  // suspended stream can have missed live text even at the same durable seq.
  function catchUpVisibleConversations(reason: "resume" | "focus" | "active" = "resume", skippedThrough = 0) {
    if (!state.host || isBrowserOffline() || !isRemoteOrNonLoopback()) return;
    // Native resume may run before the WebView becomes visible, after the
    // original visibility listener was detached by suspend().
    catchUpOnShow = globalThis.document?.visibilityState === "hidden";
    if (catchUpOnShow) return;
    for (const id of observedAgentIds ?? Object.keys(state.conversations)) {
      if (reason === "active" && (!observedAgentIds || !activeAgentTail(id) || loading.has(id) || agentRetries.has(id)))
        continue;
      const conv = state.conversations[id];
      if (!conv || conv.hasNewer) continue;
      if (skippedThrough && conv.seq !== undefined && conv.seq >= skippedThrough) continue;
      const pending = loading.get(id);
      if (pending && pending.aroundTurn === undefined) {
        pending.coverThrough = Math.max(pending.coverThrough ?? 0, skippedThrough || state.seq);
      }
      void loadConversation(id, { silent: true, foreground: true });
    }
    if (reason === "focus") return;
    for (const [companionId, conv] of Object.entries(state.companionConversations ?? {})) {
      if (reason === "active" && !activeCompanionTail(companionId)) continue;
      if (
        conv.status === "ready" &&
        !conv.hasNewer &&
        !companionScrollAnchors.has(companionId) &&
        companionObserved(companionId)
      ) {
        dirtyCompanionConversations.add(companionId);
      }
    }
    revalidateObservedCompanionMessages(true);
  }

  function attachConnectionMonitors() {
    detachConnectionMonitors();
    const cleanups: (() => void)[] = [];
    if (typeof globalThis.window !== "undefined" && typeof globalThis.window.addEventListener === "function") {
      const onOnline = () => {
        resetAllCatchUpRetries();
        catchUpVisibleConversations();
        watchActiveTails();
        if (lastSentFocusKey === null && !isBrowserOffline()) syncFocus();
        if (reconnectWake) {
          wakeReconnectLoop();
        } else if (
          !snapshotInFlight &&
          !isOpeningFreshStream() &&
          Date.now() - lastEventAt >
            (client.getRouteKind?.() === "relay" ? RELAY_STALE_IDLE_MS : VISIBILITY_STALE_IDLE_MS)
        ) {
          wakeStalledStream();
        }
      };
      const onOffline = () => {
        // Reconnect loop checks navigator.onLine before retrying; keep active loopback streams intact.
      };
      const onPageHide = () => {
        flushPendingTreePersist();
        flushPendingConvPersists();
        flushPendingCompanionPersists();
        flushPendingPublish();
      };
      globalThis.window.addEventListener("online", onOnline);
      globalThis.window.addEventListener("offline", onOffline);
      globalThis.window.addEventListener("pagehide", onPageHide);
      cleanups.push(() => {
        globalThis.window.removeEventListener("online", onOnline);
        globalThis.window.removeEventListener("offline", onOffline);
        globalThis.window.removeEventListener("pagehide", onPageHide);
      });
    }
    if (typeof globalThis.document !== "undefined" && typeof globalThis.document.addEventListener === "function") {
      let lastHiddenAt: number | null = null;
      const isRelayRoute = () => client.getRouteKind?.() === "relay";
      const onVisibilityChange = () => {
        if (globalThis.document.visibilityState === "hidden") {
          lastHiddenAt = Date.now();
          stopWatchingTails();
          flushPendingTreePersist();
          flushPendingConvPersists();
          flushPendingCompanionPersists();
          flushPendingPublish();
          // When backgrounded on a Relay route, suspend the SSE stream after 30s so idle
          // mobile/browser tabs stop waking Cloudflare Durable Objects until the user returns.
          if (relayBgSuspendMs > 0 && isRelayRoute()) {
            clearRelayBgSuspendTimer();
            cancelRelaySuspend = scheduleBackgroundSuspend(
              { activeConversationProgressAt },
              () => {
                cancelRelaySuspend = undefined;
                if (
                  !abort ||
                  abort.signal.aborted ||
                  globalThis.document.visibilityState !== "hidden" ||
                  !isRelayRoute()
                ) {
                  return;
                }
                relayBgSuspended = true;
                activeStreamAttempt?.abort();
              },
              relayBgSuspendMs,
            );
          }
          return;
        }
        if (globalThis.document.visibilityState !== "visible") return;
        if (deferredDisconnect) markDisconnected();
        flushPendingPublish();
        if (deltaBuffer.length > 0) {
          deltaFlushCancel?.();
          deltaFlushCancel = null;
          lastDeltaFrameAt = Date.now();
          flushDeltaBuffer();
        }
        const now = Date.now();
        const hiddenStart = lastHiddenAt;
        const hiddenDuration = hiddenStart !== null ? Math.max(0, now - hiddenStart) : 0;
        lastHiddenAt = null;
        clearRelayBgSuspendTimer();
        const nonLocal = isRemoteOrNonLoopback();
        const signal = abort?.signal;
        if (catchUpOnShow || hiddenDuration >= 3_000) {
          resetAllCatchUpRetries();
          catchUpVisibleConversations();
        } else if (hiddenStart !== null && activeConversationProgressAt() !== null) {
          catchUpVisibleConversations("active");
        }
        watchActiveTails();
        if (relayBgSuspended) {
          wakeStreamImmediately = true;
          reconnectAttemptRef = 0;
          resumeFromRelayBgSuspend();
          return;
        }
        if (reconnectWake) {
          if (localLoopback || !isBrowserOffline()) wakeReconnectLoop();
          return;
        }
        const onRelay = isRelayRoute();
        // Relay SSE heartbeat is 110s (outer WS checks 28s zero-wake ping/pong), so allow 125s before declaring stale.
        const staleThreshold = onRelay ? RELAY_STALE_IDLE_MS : nonLocal ? 18_000 : VISIBILITY_STALE_IDLE_MS;
        const missedWhileHidden =
          !onRelay && nonLocal && hiddenStart !== null && hiddenDuration >= 10_000 && lastEventAt <= hiddenStart;
        if (!snapshotInFlight && !isOpeningFreshStream() && (missedWhileHidden || now - lastEventAt > staleThreshold)) {
          wakeStalledStream();
        } else if (
          hiddenStart !== null &&
          state.connection === "live" &&
          !snapshotInFlight &&
          !isOpeningFreshStream()
        ) {
          // Immediately probe a nominally connected session so silently
          // OS-suspended sockets reconnect without waiting for the background heartbeat window.
          runForegroundLivenessProbe(signal);
        }
        // Longer absences also warrant a conditional probe for approvals and sibling Agents.
        if (
          nonLocal &&
          hiddenDuration >= 5_000 &&
          !isBrowserOffline() &&
          state.connection === "live" &&
          !snapshotInFlight &&
          signal &&
          !signal.aborted
        ) {
          void loadSnapshot(signal, false, true).catch((error) => {
            if (signal.aborted) return;
            if (
              error instanceof HostRequestError &&
              (error.status === 401 || error.code.startsWith("host_identity_"))
            ) {
              invalidate(error.message);
            }
          });
        }
      };
      globalThis.document.addEventListener("visibilitychange", onVisibilityChange);
      cleanups.push(() => {
        clearRelayBgSuspendTimer();
        resumeFromRelayBgSuspend();
        resetAllCatchUpRetries();
        globalThis.document.removeEventListener("visibilitychange", onVisibilityChange);
      });
    }
    const netConn = (globalThis.navigator as { connection?: EventTarget } | undefined)?.connection;
    if (netConn && typeof netConn.addEventListener === "function") {
      const onNetChange = () => {
        resolveProfile();
        syncFocus();
      };
      netConn.addEventListener("change", onNetChange);
      cleanups.push(() => {
        netConn.removeEventListener("change", onNetChange);
      });
    }
    monitorCleanup = () => {
      stopWatchingTails();
      for (const fn of cleanups) fn();
    };
  }

  function nextReconnectDelay() {
    const delay = reconnectDelay(reconnectAttemptRef++, explicitDelay);
    // A same-interface outage can recover without an online event. Keep
    // observing an active reader more closely while the page is visible.
    if (
      explicitDelay === undefined &&
      isRemoteOrNonLoopback() &&
      globalThis.document?.visibilityState === "visible" &&
      activeConversationProgressAt() !== null
    ) {
      return Math.min(delay, SILENT_RECONNECT_GRACE_MS);
    }
    return delay;
  }

  function waitForReconnect(delay: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (reconnectWake === finish) reconnectWake = null;
        signal.removeEventListener("abort", finish);
        resolve();
      };
      reconnectWake = finish;
      signal.addEventListener("abort", finish, { once: true });
      // Pause reconnect timer while browser reports offline; `online` or `recheck()` wakes immediately.
      if (localLoopback || !isBrowserOffline()) {
        timer = setTimeout(finish, delay);
      }
    });
  }

  function cancelCompanionReads(companionId?: string) {
    if (companionId !== undefined) {
      clearCatchUpRetry(companionRetries, companionId);
      companionDetailReads.delete(companionId);
      const p1 = companionLoading.get(companionId);
      if (p1) {
        p1.controller.abort();
        companionLoading.delete(companionId);
      }
      const p2 = companionLoadingOlder.get(companionId);
      if (p2) {
        p2.controller.abort();
        companionLoadingOlder.delete(companionId);
      }
      const p3 = companionLoadingNewer.get(companionId);
      if (p3) {
        p3.controller.abort();
        companionLoadingNewer.delete(companionId);
      }
      return;
    }
    companionDetailReads.clear();
    companionMemoryReads.clear();
    for (const timer of awaitingCompanionEcho.values()) clearTimeout(timer);
    awaitingCompanionEcho.clear();
    for (const release of releaseSend.values()) release();
    uploads.clear();
    companionTurnReads.clear();
    companionWorkerReads.clear();
    companionPermissionReads.clear();
    for (const r of companionLoading.values()) r.controller.abort();
    companionLoading.clear();
    for (const r of companionLoadingOlder.values()) r.controller.abort();
    companionLoadingOlder.clear();
    for (const r of companionLoadingNewer.values()) r.controller.abort();
    companionLoadingNewer.clear();
  }

  function resetStream() {
    clearTimeout(gapTimer);
    gapTimer = undefined;
    latestBrowserCursors.clear();
    activeStreamId = null;
    activeStreamAttempt = null;
    activeSharedSse = null;
    activeStreamStartedAt = 0;
    lastSentFocusKey = null;
    focusWrite = null;
  }

  function invalidate(reason: string) {
    const prevScope = currentScope();
    requireFreshSnapshot = true;
    resetAllCatchUpRetries();
    abort?.abort();
    abort = null;
    resetStream();
    lastSseEventId = null;
    deferredDisconnect = false;
    graceTracker.dispose();
    optimisticOverlays.clear();
    dirtyConversations.clear();
    deltaDesyncedConversations.clear();
    pendingReportFetches.clear();
    dirtyCompanionConversations.clear();
    clearAllDesyncTimers();
    clearChangesReloadTimers();
    detachConnectionMonitors();
    cancelDeltaFlush();
    deltaBuffer = [];
    flushPendingConvPersists();
    clearPendingPublish();
    cancelPendingTreePersist();
    lastSavedTreeRef = null;
    persistedSnapshotMeta = null;
    cancelDeferredReads();
    executorMutationSeq = 0;
    deferredMutationSeq = 0;
    client.clearConditionalCaches?.();
    cancelConversationReads();
    cancelCompanionReads();
    cancelChangesReads();
    files.clear();
    resources.clear();
    convLastAccess.clear();
    conversationReadAnchors.clear();
    selectedConversations.clear();
    if (treeCacheKey) void cache.deleteTree(treeCacheKey);
    persistScopeHint(null);
    if (prevScope) {
      selfPurging = true;
      try {
        void cache.purgeScope(prevScope);
      } finally {
        selfPurging = false;
      }
    }
    set({ ...initial, connection: "unauthorized", connectionError: reason });
    options.onInvalidated?.();
  }

  const unsubScopePurge = cache.onScopePurged((purgedKey) => {
    if (selfPurging || disposed) return;
    cacheReadGeneration++;
    const scope = currentScope();
    if (purgedKey === "*" || (scope && cacheScopeKey(scope) === purgedKey)) {
      cancelDeferredReads();
      cancelPendingTreePersist();
      persistedSnapshotMeta = null;
      lastSavedTreeRef = null;
      client.clearConditionalCaches?.();
      cancelConversationReads();
      cancelCompanionReads();
      clearChangesReloadTimers();
      cancelChangesReads();
      files.clear();
      resources.clear();
      convLastAccess.clear();
      conversationReadAnchors.clear();
      selectedConversations.clear();
      const touched = Object.keys(state.conversations);
      const touchedCompanions = [
        ...new Set([
          ...Object.keys(state.companionConversations ?? {}),
          ...Object.keys(state.companionHotMemory ?? {}),
          ...Object.keys(state.companionMemoryRuns ?? {}),
          ...Object.keys(state.companionMemoryUpdates ?? {}),
        ]),
      ];
      if (touched.length > 0 || touchedCompanions.length > 0 || Object.keys(state.changesByWorkspace).length > 0) {
        set(
          {
            ...state,
            conversations: {},
            companionConversations: {},
            companionOutbox: {},
            companionDrafts: {},
            companionMatters: {},
            companionHotMemory: {},
            companionMemoryRuns: {},
            companionMemoryUpdates: {},
            changesByWorkspace: {},
          },
          { convIds: touched, companionIds: touchedCompanions, treeChanged: true },
        );
      }
    }
  });

  const unsubCompanionSync = cache.onCompanionCacheUpdated?.((ev) => {
    if (disposed) return;
    const scope = currentScope();
    if (!scope || cacheScopeKey(scope) !== ev.scopeKey) return;
    if (ev.kind === "draft") {
      const pending = companionDetailReads.get(ev.companionId);
      if (pending) pending.draftChanged = true;
      const prevDrafts = state.companionDrafts ?? {};
      const nextDrafts = ev.draft ? { ...prevDrafts, [ev.companionId]: ev.draft } : omitKey(prevDrafts, ev.companionId);
      set({ ...state, companionDrafts: nextDrafts }, { companionIds: [ev.companionId], treeChanged: false });
    } else if (ev.kind === "outbox") {
      // An accepted send is deleted from durable storage immediately. Its in-memory
      // bubble survives that deletion until the matching message is projected.
      if (!ev.item && awaitingCompanionEcho.has(ev.commandId)) return;
      const companionId =
        ev.item?.companionId ??
        Object.keys(state.companionOutbox ?? {}).find((id) =>
          state.companionOutbox?.[id]?.some((item) => item.commandId === ev.commandId),
        );
      if (companionId) setCompanionOutboxInState(companionId, ev.item, ev.item ? undefined : ev.commandId);
    }
  });

  function recordConversationUpdate(event: ConversationEvent) {
    const agentId =
      event.type === "turn.upserted"
        ? event.turn.agentId
        : event.type === "item.upserted"
          ? event.item.agentId
          : event.agentId;
    if (observedAgentIds?.includes(agentId) && !state.conversations[agentId]?.hasNewer) {
      lastConversationProgressAt = lastEventAt;
    }
    const page = prefetchedOlder.get(agentId);
    if (page && event.type !== "item.delta") {
      // beforeTurn is exclusive. Live updates in the loaded tail cannot change that page.
      // Unknown items and removals have no reliable rank, so invalidate conservatively.
      const index =
        event.type === "turn.upserted"
          ? event.turn.index
          : event.type === "item.upserted"
            ? state.conversations[agentId]?.turns.findLast((turn) => turn.id === event.item.turnId)?.index
            : undefined;
      if (index === undefined || index < page.before) discardOlderPrefetch(agentId);
    }
    for (const read of [loading.get(agentId), loadingOlder.get(agentId), loadingNewer.get(agentId)]) {
      if (!read) continue;
      if (event.type === "turn.upserted") {
        read.updates.set(`turn:${event.turn.id}`, [event]);
      } else if (event.type === "item.upserted") {
        // A full upsert includes earlier deltas.
        read.updates.set(`item:${event.item.id}`, [event]);
      } else if (event.type === "item.removed") {
        // Removal supersedes earlier upserts/deltas for this item.
        read.updates.set(`item:${event.itemId}`, [event]);
      } else {
        const key = `item:${event.itemId}`;
        const updates = read.updates.get(key);
        if (updates) updates.push(event);
        else read.updates.set(key, [event]);
      }
    }
  }

  function invalidateGraphDag(coordinationId: string) {
    invalidateResource(`graphDag:${coordinationId}`, { exact: true });
  }

  function applyEventInvalidations(e: HostEvent, next: HostState, prev: HostState) {
    if (
      e.type === "vault.updated" ||
      e.type === "profiles.updated" ||
      e.type === "pools.updated" ||
      e.type === "bindings.updated"
    ) {
      invalidateResource("effort:", { hard: true });
    }
    switch (e.type) {
      case "browser.session.removed":
      case "browser.handoff.requested":
        latestBrowserCursors.delete(e.sessionId);
        break;
      case "browser.session.upserted": {
        const session = e.session;
        const last = latestBrowserCursors.get(session.id);
        if (
          last &&
          (session.controller.leaseId !== last.event.leaseId ||
            session.loading ||
            prev.browserSessions?.find((candidate) => candidate.id === session.id)?.url !== session.url)
        ) {
          latestBrowserCursors.delete(session.id);
        }
        break;
      }
      case "item.upserted": {
        if (e.item.kind === "note" || e.item.kind === "carried_context") {
          invalidateResource(`agentContextDetail:${e.item.agentId}`, { exact: true });
        }
        if (
          e.item.kind === "tool_call" &&
          e.item.status === "completed" &&
          (e.item.diffs.length > 0 ||
            e.item.toolKind === "edit" ||
            e.item.toolKind === "write" ||
            (e.item.toolKind === "execute" && !isReadOnlyToolExecution(e.item)))
        ) {
          const agent = next.agents.find((a) => a.id === e.item.agentId);
          if (agent?.workspaceId) {
            let affectedPaths: string[] | undefined;
            if (e.item.toolKind !== "execute") {
              const ws = next.workspaces.find((w) => w.id === agent.workspaceId);
              let root = ws?.path ?? "";
              while (root.endsWith("/") || root.endsWith("\\")) root = root.slice(0, -1);
              const rawPaths = [...e.item.diffs.map((d) => d.path), ...e.item.locations.map((loc) => loc.path)];
              if (rawPaths.length > 0) {
                const rel = new Set<string>();
                let allRelative = true;
                for (const raw of rawPaths) {
                  const normalized = raw.replace(/\\/g, "/");
                  if (!normalized) {
                    allRelative = false;
                    break;
                  }
                  if (normalized.startsWith("/")) {
                    const normRoot = root.replace(/\\/g, "/");
                    if (normRoot && normalized.startsWith(`${normRoot}/`)) {
                      rel.add(normalized.slice(normRoot.length + 1));
                    } else {
                      allRelative = false;
                      break;
                    }
                  } else {
                    rel.add(normalized.replace(/^\.\//, ""));
                  }
                }
                if (allRelative && rel.size > 0) affectedPaths = [...rel];
              }
            }
            files.invalidate(agent.workspaceId, affectedPaths);
            invalidateResource(`files:${agent.workspaceId}`);
            invalidateResource(`tree:${agent.workspaceId}`);
            invalidateResource(`changes:${agent.workspaceId}`, { exact: true });
            invalidateResource(`diff:${agent.workspaceId}:`);
            scheduleObservedChangesReload(agent.workspaceId);
          }
        }
        break;
      }
      case "host.worktreeDiscovery.updated":
        invalidateResource("worktreeDiscovery:");
        break;
      case "project.upserted":
        invalidateResource("history:");
        invalidateResource("worktreeDiscovery:");
        break;
      case "project.deleted":
        invalidateResource("history:");
        invalidateResource("worktrees:");
        invalidateResource("worktreeDiscovery:");
        for (const ws of prev.workspaces) {
          if (ws.projectId !== e.projectId) continue;
          files.invalidate(ws.id);
          invalidateResource(`files:${ws.id}`);
          invalidateResource(`tree:${ws.id}`);
          invalidateResource(`changes:${ws.id}`, { exact: true });
          invalidateResource(`diff:${ws.id}:`);
        }
        break;
      case "workspace.deleted":
        files.invalidate(e.workspaceId);
        invalidateResource("history:");
        invalidateResource("worktrees:");
        invalidateResource("worktreeDiscovery:");
        invalidateResource(`files:${e.workspaceId}`);
        invalidateResource(`tree:${e.workspaceId}`);
        invalidateResource(`changes:${e.workspaceId}`, { exact: true });
        invalidateResource(`diff:${e.workspaceId}:`);
        break;
      case "workspace.upserted": {
        const prevWs = prev.workspaces.find((w) => w.id === e.workspace.id);
        const metadataOnly = Boolean(prevWs && isWorkspaceMetadataOnlyChange(prevWs, e.workspace));
        invalidateResource("history:");
        invalidateResource(`worktrees:${e.workspace.id}`);
        if (!metadataOnly) {
          invalidateResource("worktrees:");
          invalidateResource("worktreeDiscovery:");
          invalidateResource(`changes:${e.workspace.id}`, { exact: true });
          invalidateResource(`tree:${e.workspace.id}`);
          scheduleObservedChangesReload(e.workspace.id);
        }
        break;
      }
      case "worktreeOp.upserted":
        invalidateResource("worktrees:");
        invalidateResource("worktreeDiscovery:");
        if (e.operation.workspaceId) {
          files.invalidate(e.operation.workspaceId);
          invalidateResource(`changes:${e.operation.workspaceId}`, { exact: true });
          invalidateResource(`tree:${e.operation.workspaceId}`);
          scheduleObservedChangesReload(e.operation.workspaceId);
        }
        if (e.operation.sourceWorkspaceId) {
          invalidateResource(`changes:${e.operation.sourceWorkspaceId}`, { exact: true });
          invalidateResource(`tree:${e.operation.sourceWorkspaceId}`);
          scheduleObservedChangesReload(e.operation.sourceWorkspaceId);
        }
        if (!e.operation.workspaceId && !e.operation.sourceWorkspaceId) {
          invalidateResource("changes:");
          invalidateResource("tree:");
          for (const id of watchedChangesRefs.keys()) scheduleObservedChangesReload(id);
        }
        break;
      case "item.removed":
        invalidateResource(`agentContextDetail:${e.agentId}`, { exact: true });
        break;
      case "turn.upserted":
        invalidateResource("history:");
        if (e.turn.usage && e.turn.status !== "running") invalidateResource("usageSummary:");
        invalidateResource(`agentContextDetail:${e.turn.agentId}`, { exact: true });
        break;
      case "turn.usage.updated":
        invalidateResource(`agentContextDetail:${e.usage.agentId}`, { exact: true });
        break;
      case "agent.upserted": {
        invalidateResource("history:");
        const prevAgent = prev.agents.find((a) => a.id === e.agent.id);
        if (
          prevAgent &&
          (prevAgent.nativeRef?.nativeId !== e.agent.nativeRef?.nativeId ||
            prevAgent.executor !== e.agent.executor ||
            JSON.stringify(prevAgent.authBindingOverride) !== JSON.stringify(e.agent.authBindingOverride))
        ) {
          invalidateResource(`agentCommands:${prevAgent.id}`, {
            exact: true,
            hard: true,
          });
        }
        const usageChanged =
          !prevAgent ||
          prevAgent.usage?.updatedAt !== e.agent.usage?.updatedAt ||
          prevAgent.usage?.inputTokens !== e.agent.usage?.inputTokens ||
          prevAgent.usage?.outputTokens !== e.agent.usage?.outputTokens ||
          prevAgent.lastContextUsage?.updatedAt !== e.agent.lastContextUsage?.updatedAt ||
          prevAgent.lastContextUsage?.contextTokens !== e.agent.lastContextUsage?.contextTokens ||
          prevAgent.lastContextUsage?.inputTokens !== e.agent.lastContextUsage?.inputTokens;
        if (usageChanged) {
          invalidateResource(`agentContextDetail:${e.agent.id}`, { exact: true });
        }
        if (prevAgent && isAgentMetadataOnlyChange(prevAgent, e.agent)) {
          break;
        }
        invalidateResource("graph:");
        invalidateResource("graph", { exact: true });
        const affectedCoordinations = new Set<string>();
        if (e.agent.coordinationId) affectedCoordinations.add(e.agent.coordinationId);
        if (prevAgent?.coordinationId) affectedCoordinations.add(prevAgent.coordinationId);
        const hostMatches = (hostId: string) => !next.host?.id || hostId === next.host.id;
        for (const assignment of next.assignments ?? []) {
          if (
            (assignment.toAgent?.agentId === e.agent.id && hostMatches(assignment.toAgent.hostId)) ||
            (assignment.fromAgent.agentId === e.agent.id && hostMatches(assignment.fromAgent.hostId)) ||
            (assignment.rootAgent.agentId === e.agent.id && hostMatches(assignment.rootAgent.hostId))
          ) {
            affectedCoordinations.add(assignment.coordinationId);
          }
        }
        for (const coordinationId of affectedCoordinations) invalidateGraphDag(coordinationId);
        invalidateResource(`agentContext:${e.agent.id}`, { exact: true });
        invalidateResource(`agentContextDetail:${e.agent.id}`, { exact: true });
        if (
          !prevAgent ||
          prevAgent.workspaceId !== e.agent.workspaceId ||
          prevAgent.archived !== e.agent.archived ||
          !sameAgentRef(prevAgent.nativeRef, e.agent.nativeRef) ||
          !samePendingNativeFork(prevAgent.pendingNativeFork, e.agent.pendingNativeFork)
        ) {
          invalidateResource("nativeSessions:");
        }
        break;
      }
      case "assignment.upserted":
      case "report.created":
      case "crossQuestion.upserted": {
        invalidateResource("graph:");
        invalidateResource("graph", { exact: true });
        const coordinationId =
          e.type === "assignment.upserted"
            ? e.assignment.coordinationId
            : e.type === "report.created"
              ? (e.report.coordinationId ??
                (e.report.assignmentId
                  ? (next.assignments?.find((a) => a.id === e.report.assignmentId)?.coordinationId ?? null)
                  : null))
              : (e.question.coordinationId ??
                (e.question.assignmentId
                  ? (next.assignments?.find((a) => a.id === e.question.assignmentId)?.coordinationId ?? null)
                  : null));
        if (coordinationId) invalidateGraphDag(coordinationId);
        const affectedAgentIds = new Set<string>();
        if (e.type === "assignment.upserted") {
          affectedAgentIds.add(e.assignment.rootAgent.agentId);
          affectedAgentIds.add(e.assignment.fromAgent.agentId);
          if (e.assignment.toAgent?.agentId) affectedAgentIds.add(e.assignment.toAgent.agentId);
        } else if (e.type === "report.created") {
          affectedAgentIds.add(e.report.agentId);
          if (e.report.assignmentId) {
            const matched = next.assignments?.find((a) => a.id === e.report.assignmentId);
            if (matched) {
              affectedAgentIds.add(matched.rootAgent.agentId);
              affectedAgentIds.add(matched.fromAgent.agentId);
            }
          }
        } else {
          affectedAgentIds.add(e.question.fromAgent.agentId);
          affectedAgentIds.add(e.question.toAgent.agentId);
        }
        for (const agentId of affectedAgentIds) {
          invalidateResource(`agentContext:${agentId}`, { exact: true });
          invalidateResource(`agentContextDetail:${agentId}`, { exact: true });
        }
        break;
      }
      case "vault.updated":
        invalidateResource("vault:status");
        invalidateResource("accountQuotas:");
        invalidateResource("slashCommands");
        break;
      case "executors.updated":
      case "profiles.updated":
      case "pools.updated":
        invalidateResource("accountQuotas:");
        invalidateResource("slashCommands");
        break;
      case "library.upserted":
      case "library.removed":
      case "bindings.updated":
        if (e.type === "library.removed" || (e.type === "library.upserted" && e.entry.resource.kind === "skill")) {
          invalidateResource("library:skills");
        }
        invalidateResource("slashCommands");
        invalidateResource("agentContextDetail:");
        break;
      case "spec.upserted":
      case "spec.removed": {
        const specId = e.type === "spec.upserted" ? e.spec.id : e.specId;
        invalidateResource(`spec:${specId}`, { exact: true, hard: e.type === "spec.removed" });
        invalidateResource("spec:");
        break;
      }
      case "companion.worker.upserted":
      case "companion.delegation.upserted":
      case "companion.matter.upserted":
        invalidateResource("graph:");
        invalidateResource("graph", { exact: true });
        invalidateResource("graphDag:");
        break;
    }
  }

  const companionPersistCancels = new Map<string, () => void>();

  const persistCompanionMessagesSnapshot = (companionId: string, conv: CompanionConversationState) => {
    const scope = currentScope();
    if (!scope || conv.status !== "ready" || conv.hasNewer) return;
    void cache.putCompanionMessages?.(scope, {
      companionId,
      messages: conv.messages,
      hasMore: conv.hasMore,
      oldestSeq: conv.oldestSeq,
      newestSeq: conv.newestSeq,
      ...(conv.seq !== undefined ? { hostSeq: conv.seq } : {}),
    });
  };

  /** Coalesces rapid companion message IDB writes instead of writing on every single event. */
  const schedulePersistCompanionMessages = (companionId: string) => {
    companionPersistCancels.get(companionId)?.();
    const cancel = scheduleIdlePersist(220, 2_000, () => {
      companionPersistCancels.delete(companionId);
      const conv = state.companionConversations?.[companionId];
      if (conv) persistCompanionMessagesSnapshot(companionId, conv);
    });
    companionPersistCancels.set(companionId, cancel);
  };

  const flushPendingCompanionPersists = () => {
    for (const cancel of companionPersistCancels.values()) cancel();
    const companionIds = [...companionPersistCancels.keys()];
    companionPersistCancels.clear();
    for (const companionId of companionIds) {
      const conv = state.companionConversations?.[companionId];
      if (conv) persistCompanionMessagesSnapshot(companionId, conv);
    }
  };

  const setCompanionOutboxInState = (
    companionId: string,
    nextItem: CompanionOutboxItem | null,
    removeCommandId?: string,
  ) => {
    const prevOutbox = state.companionOutbox ?? {};
    const currentList = prevOutbox[companionId] ?? [];
    const incoming = nextItem;
    if (
      incoming &&
      state.companionConversations?.[companionId]?.messages.some((m) => isCompanionOutboxSettledByMessage(incoming, m))
    ) {
      removeCommandId = incoming.commandId;
      nextItem = null;
    }
    if (nextItem?.status === "accepted") {
      const conv = state.companionConversations?.[companionId];
      const awaitingEcho =
        nextItem.commandType === "companion.send" &&
        conv?.status === "ready" &&
        !conv.hasNewer &&
        companionObserved(companionId) &&
        currentList.some((row) => row.commandId === incoming?.commandId && row.status === "sending");
      if (!awaitingEcho) {
        removeCommandId = nextItem.commandId;
      } else {
        const { commandId } = nextItem;
        const timer = setTimeout(() => {
          awaitingCompanionEcho.delete(commandId);
          if (
            disposed ||
            !state.companionOutbox?.[companionId]?.some(
              (row) => row.commandId === commandId && row.status === "accepted",
            )
          )
            return;
          // A missed SSE event needs a read. Keep the bubble until its echo arrives.
          dirtyCompanionConversations.add(companionId);
          revalidateObservedCompanionMessages();
        }, 1500);
        awaitingCompanionEcho.set(commandId, timer);
      }
    }
    if (removeCommandId) uploads.delete(removeCommandId);
    if (nextItem) {
      const files = uploads.get(nextItem.commandId)?.files;
      if (files) nextItem = { ...nextItem, files };
    }
    if (removeCommandId && !currentList.some((item) => item.commandId === removeCommandId)) return;
    const nextList = removeCommandId
      ? currentList.filter((i) => i.commandId !== removeCommandId)
      : nextItem
        ? upsert(currentList, nextItem, (i) => i.commandId === nextItem.commandId).sort(
            (a, b) => a.createdAt - b.createdAt,
          )
        : currentList;
    set(
      { ...state, companionOutbox: { ...prevOutbox, [companionId]: nextList } },
      { companionIds: [companionId], treeChanged: false },
    );
  };

  let flushingCompanionOutbox = false;
  const inFlightCompanionOutboxIds = new Set<string>();
  async function flushQueuedCompanionOutbox() {
    if (flushingCompanionOutbox || disposed || state.connection !== "live" || isBrowserOffline()) return;
    const scope = currentScope();
    if (!scope) return;
    flushingCompanionOutbox = true;
    try {
      const items = (await cache.getCompanionOutbox?.(scope)) ?? [];
      // Reconcile unconfirmed and crash-interrupted `sending` items read-only via GET /api/receipts/:id
      // (NEVER silently re-send `unconfirmed` or orphaned `sending` items!).
      for (const item of items) {
        if (disposed || state.connection !== "live") break;
        const needsUnconfirmedReconcile = item.status === "unconfirmed" && !item.reconciledAt;
        const needsCrashedSendingReconcile =
          item.status === "sending" && !inFlightCompanionOutboxIds.has(item.commandId);
        if (needsUnconfirmedReconcile || needsCrashedSendingReconcile) {
          try {
            const reconciled = await reconcileCompanionOutboxItem(cache, scope, client, item.commandId);
            if (reconciled) setCompanionOutboxInState(reconciled.companionId, reconciled);
          } catch {
            /* keep unconfirmed/sending until receipt lookup succeeds */
          }
        }
      }
      // Auto-send ONLY items in `queued_offline`.
      for (const item of items) {
        if (disposed || state.connection !== "live" || isBrowserOffline()) break;
        if (item.status !== "queued_offline") continue;
        await executeOutboxItem(scope, item);
      }
    } finally {
      flushingCompanionOutbox = false;
    }
  }

  async function executeOutboxItem(scope: CacheScope, item: CompanionOutboxItem): Promise<CompanionOutboxItem> {
    const now = Date.now();
    const sending: CompanionOutboxItem = {
      ...item,
      status: "sending",
      attemptCount: item.attemptCount + 1,
      updatedAt: now,
      canExplicitRetry: false,
    };
    inFlightCompanionOutboxIds.add(item.commandId);
    setCompanionOutboxInState(item.companionId, sending);
    try {
      try {
        await cache.putCompanionOutboxItem?.(scope, sending);
      } catch (error) {
        const failed: CompanionOutboxItem = {
          ...sending,
          status: "rejected",
          errorCode: "cache_write",
          errorMessage: describe(error),
          canExplicitRetry: true,
        };
        setCompanionOutboxInState(item.companionId, failed);
        return failed;
      }
      const receipt =
        item.commandType === "companion.choice.answer"
          ? await client.command(
              "companion.choice.answer",
              item.payload as CommandInput<"companion.choice.answer">,
              item.commandId,
            )
          : await client.command("companion.send", item.payload as CommandInput<"companion.send">, item.commandId);
      const settledAt = Date.now();
      const next: CompanionOutboxItem =
        receipt.status === "accepted"
          ? {
              ...sending,
              status: "accepted",
              receipt,
              reconciledAt: settledAt,
              updatedAt: settledAt,
              errorCode: null,
              errorMessage: null,
              canExplicitRetry: false,
            }
          : {
              ...sending,
              status: receipt.error?.code === "outcome_unknown" ? "unconfirmed" : "rejected",
              receipt,
              reconciledAt: settledAt,
              updatedAt: settledAt,
              errorCode: receipt.error?.code ?? "rejected",
              errorMessage: receipt.error?.message ?? "Command rejected",
              canExplicitRetry: false,
            };
      setCompanionOutboxInState(item.companionId, next);
      if (next.status === "accepted") {
        uploads.delete(next.commandId);
        await cache.deleteCompanionOutboxItem?.(scope, next.commandId).catch(() => {});
      } else await cache.putCompanionOutboxItem?.(scope, next).catch(() => {});
      return next;
    } catch (err) {
      const settledAt = Date.now();
      if (
        state.companionConversations?.[item.companionId]?.messages.some((m) =>
          isCompanionOutboxSettledByMessage(item, m),
        )
      ) {
        return { ...sending, status: "accepted", updatedAt: settledAt };
      }
      if (err instanceof HostRequestError) {
        if (err.status === 401 || err.code.startsWith("host_identity_")) {
          invalidate(err.message);
          throw err;
        }
        const rejected: CompanionOutboxItem = {
          ...sending,
          status: "rejected",
          updatedAt: settledAt,
          errorCode: err.code,
          errorMessage: err.message,
          canExplicitRetry: false,
        };
        setCompanionOutboxInState(item.companionId, rejected);
        await cache.putCompanionOutboxItem?.(scope, rejected);
        return rejected;
      }
      const unconfirmed: CompanionOutboxItem = {
        ...sending,
        status: "unconfirmed",
        updatedAt: settledAt,
        reconciledAt: null,
        errorCode: "outcome_unknown",
        errorMessage: describe(err),
        canExplicitRetry: false,
      };
      setCompanionOutboxInState(item.companionId, unconfirmed);
      await cache.putCompanionOutboxItem?.(scope, unconfirmed);
      return unconfirmed;
    } finally {
      inFlightCompanionOutboxIds.delete(item.commandId);
    }
  }

  async function resyncCompanionAnchoredWindow(
    companionId: string,
    conv: CompanionConversationState,
    signal: AbortSignal,
  ) {
    if (!client.companion || conv.oldestSeq == null) return;
    try {
      const page = await client.companion.messages(companionId, {
        afterSeq: Math.max(0, conv.oldestSeq - 1),
        limit: Math.max(50, conv.messages.length),
        ...(conv.matterId ? { matterId: conv.matterId } : {}),
        signal,
      });
      if (signal.aborted) return;
      const latest = state.companionConversations?.[companionId];
      if (!latest || latest.status !== "ready") return;
      const merged = upsertSortedCompanionMessages(latest.messages, page.messages);
      const updated: CompanionConversationState = {
        ...latest,
        messages: merged,
        hasMore: latest.hasMore,
        hasNewer: page.hasNewer || latest.hasNewer,
        oldestSeq: latest.oldestSeq ?? merged[0]?.seq ?? null,
        newestSeq: merged.at(-1)?.seq ?? latest.newestSeq,
        cached: false,
        error: null,
        seq: state.seq,
      };
      const prevOutboxList = state.companionOutbox?.[companionId];
      const { kept: keptOutbox, prunedIds } = pruneCompanionOutboxForMessages(prevOutboxList, merged);
      const nextCompanionOutbox =
        prunedIds.length > 0
          ? keptOutbox.length > 0
            ? { ...(state.companionOutbox ?? {}), [companionId]: keptOutbox }
            : omitKey(state.companionOutbox, companionId)
          : state.companionOutbox;
      set(
        {
          ...state,
          companionConversations: { ...(state.companionConversations ?? {}), [companionId]: updated },
          ...(nextCompanionOutbox !== state.companionOutbox ? { companionOutbox: nextCompanionOutbox } : {}),
        },
        { companionIds: [companionId], treeChanged: false },
      );
      const scope = currentScope();
      if (scope && cache.deleteCompanionOutboxItem) {
        const knownOutboxIds = new Set<string>(prunedIds);
        const peekedOutbox = cache.peekCompanionOutbox?.(scope, companionId);
        if (peekedOutbox && peekedOutbox.length > 0) {
          const pendingIds = new Set(peekedOutbox.map((item) => item.commandId));
          for (const msg of merged) {
            if (msg.clientCommandId && pendingIds.has(msg.clientCommandId)) knownOutboxIds.add(msg.clientCommandId);
          }
        }
        for (const cid of knownOutboxIds) {
          void cache.deleteCompanionOutboxItem(scope, cid);
        }
      }
      dirtyCompanionConversations.delete(companionId);
    } catch {
      if (!signal.aborted) dirtyCompanionConversations.add(companionId);
    }
  }

  // Each Host recovers up to three observed windows at a time. Unseen windows stay
  // dirty until subscribed again, including history windows with a saved scroll anchor.
  const companionRecovery = new Set<string>();
  const pendingCompanionRecovery = new Set<string>();
  const companionObserved = (id: string) => observedCompanionWindows.has(id) || options.isCompanionObserved?.(id);
  function revalidateObservedCompanionMessages(foreground = false) {
    for (const id of dirtyCompanionConversations) {
      if (!companionRecovery.has(id) && companionObserved(id) && companionRetries.get(id)?.timer == null)
        pendingCompanionRecovery.add(id);
    }
    // A startup snapshot may cover messages absent from the preloaded page.
    // An observed tail can fill that gap before the first stream opens.
    const starting =
      state.connection === "connecting" &&
      isRemoteOrNonLoopback() &&
      !isBrowserOffline() &&
      globalThis.document?.visibilityState !== "hidden";
    drainCompanionRecovery(foreground || starting);
  }
  function drainCompanionRecovery(foreground = false) {
    const signal = abort?.signal;
    if (!signal || signal.aborted || disposed || (!foreground && state.connection !== "live")) return;
    for (const companionId of pendingCompanionRecovery) {
      if (companionRecovery.size >= 3) break;
      if (companionRecovery.has(companionId)) continue;
      pendingCompanionRecovery.delete(companionId);
      const conv = state.companionConversations?.[companionId];
      if (!conv || !dirtyCompanionConversations.has(companionId) || !companionObserved(companionId)) continue;
      const warmTail =
        foreground && conv.status === "ready" && !conv.hasNewer && !companionScrollAnchors.has(companionId);
      if (!warmTail && state.connection !== "live") continue;
      companionRecovery.add(companionId);
      const opts = { silent: true, warmTail, ...(conv.matterId !== undefined ? { matterId: conv.matterId } : {}) };
      const read = loadCompanionMessages(companionId, opts);
      void read
        .catch(() => {})
        .finally(() => {
          companionRecovery.delete(companionId);
          drainCompanionRecovery(foreground && !signal.aborted);
        });
    }
  }

  const cancelDeferredIdleHydration = () => {
    if (deferredIdleCancel) {
      deferredIdleCancel();
      deferredIdleCancel = null;
    }
  };

  function cancelDeferredReads() {
    ++deferredRequest;
    deferredReads.clear();
    cancelDeferredIdleHydration();
  }

  const scheduleDeferredIdleHydration = (revalidate = false) => {
    if (disposed || !client.snapshotDeferred) return;
    const conn = (globalThis.navigator as { connection?: { saveData?: boolean } } | undefined)?.connection;
    if (conn?.saveData) return;
    cancelDeferredIdleHydration();
    const runHydrate = () => {
      deferredIdleCancel = null;
      const signal = abort?.signal;
      const generation = deferredRequest;
      if (disposed || !signal) return;
      void waitForInteractiveIdle(signal, 1_500).then(() => {
        if (disposed || signal.aborted || generation !== deferredRequest) return;
        void ensureDeferredSnapshot(undefined, revalidate).catch(() => {});
      });
    };
    const ric = (
      globalThis as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        cancelIdleCallback?: (id: number) => void;
      }
    ).requestIdleCallback;
    const cic = (globalThis as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback;
    const timer = setTimeout(() => {
      if (typeof ric === "function") {
        const idleId = ric(runHydrate, { timeout: 2500 });
        deferredIdleCancel = () => cic?.(idleId);
      } else {
        runHydrate();
      }
    }, 800);
    deferredIdleCancel = () => clearTimeout(timer);
  };

  function resyncAfterInstanceChange() {
    if (resyncRequested) return;
    resyncRequested = true;
    set({ ...state, connection: "reconnecting", silentReconnectGrace: true, disconnectNoticeVisible: false });
    ++snapshotRequest;
    cancelDeferredReads();
    cancelConversationReads();
    client.clearConditionalCaches?.();
    persistedSnapshotMeta = null;
    lastSseEventId = null;
    wakeStalledStream();
  }

  type BootTreeRead = { started: number; done: Promise<void> };
  async function loadSnapshot(signal: AbortSignal, isResync = false, foregroundProbe = false, bootRead?: BootTreeRead) {
    const request = ++snapshotRequest;
    const flight = (async () => {
      const snapshotIssues: ProtocolDecodeIssue[] = [];
      const profile = resolveProfile();
      const archivedLimit = profile === "local" ? 200 : profile === "constrained" ? 15 : 30;
      const deferHeavy = profile !== "local" && Boolean(client.snapshotDeferred);
      const expectedPath = `${Routes.snapshot}?compact=1${deferHeavy ? "&deferHeavy=1" : ""}&archivedLimit=${archivedLimit}`;
      const cachedSnapshot = () => {
        const meta = persistedSnapshotMeta;
        if (
          !meta ||
          requireFreshSnapshot ||
          signal.aborted ||
          request !== snapshotRequest ||
          options.isCurrentCacheScope?.() === false ||
          meta.snapshotPath !== expectedPath
        )
          return null;
        const host = meta.snapshot.host;
        if (
          state.host &&
          (host.id !== state.host.id ||
            host.dataEpoch !== state.host.dataEpoch ||
            host.instanceId !== state.host.instanceId)
        )
          return null;
        return { etag: meta.etag, value: meta.snapshot };
      };
      const seed = cachedSnapshot();
      let capturedEtag: string | null = null;
      let capturedPath: string | null = null;
      let snap = await client.snapshot(signal, {
        ...(requireFreshSnapshot ? { skipEarlySnapshot: true } : {}),
        compact: true,
        ...(deferHeavy ? { deferHeavy: true } : {}),
        archivedLimit,
        ...(treeCacheKey ? { treeCacheKey } : {}),
        ...(options.isCurrentCacheScope ? { isCurrentCacheScope: options.isCurrentCacheScope } : {}),
        ...(seed
          ? { initialEtag: seed.etag, initialValue: seed.value }
          : bootRead
            ? {
                readInitialSnapshot: async (budgetMs: number) => {
                  const elapsed = Math.max(0, Date.now() - bootRead.started);
                  await waitForCache(bootRead.done, Math.max(0, budgetMs - elapsed));
                  return cachedSnapshot();
                },
              }
            : {}),
        onEtag: (etag, path) => {
          capturedEtag = etag;
          capturedPath = path;
        },
        onDecodeIssues: (issues) => {
          snapshotIssues.push(...issues);
        },
      });
      // Scope validity governs persisted cache access. A fresh, authorized response can still seed this session.
      if (signal.aborted || request !== snapshotRequest) return;
      resolveProfile();
      const sameTree = !state.host || (state.host.id === snap.host.id && state.host.dataEpoch === snap.host.dataEpoch);
      // Never splice a new process's snapshot into the previous process's event stream.
      if (foregroundProbe) {
        if (
          !sameTree ||
          (state.host?.instanceId && snap.host.instanceId && state.host.instanceId !== snap.host.instanceId)
        ) {
          resyncAfterInstanceChange();
          return;
        }
        if (currentProfile !== profile) return;
        checkStreamGap(snap.seq);
      }
      // A foreground probe can finish behind the active SSE stream. Reject the whole
      // response, including its cache validator. A reset or a new epoch may start lower.
      if (sameTree && !isResync && snap.seq < state.seq) return;
      cacheReadGeneration++;
      cancelDeferredReads();
      if (!sameTree || isResync) deferredMutationSeq = 0;
      if (capturedEtag && capturedPath && snapshotIssues.length === 0) {
        const previous = persistedSnapshotMeta;
        if (
          sameTree &&
          !isResync &&
          previous &&
          previous.snapshotPath === capturedPath &&
          previous.etag === capturedEtag &&
          previous.snapshot.seq === snap.seq &&
          previous.snapshot.host.id === snap.host.id &&
          previous.snapshot.host.dataEpoch === snap.host.dataEpoch &&
          previous.snapshot.host.instanceId === snap.host.instanceId
        ) {
          // Preserve tree references across identical conditional reads and skip repeat IDB writes.
          snap = previous.snapshot;
        } else {
          persistedSnapshotMeta = { snapshot: snap, etag: capturedEtag, snapshotPath: capturedPath };
        }
      } else {
        persistedSnapshotMeta = null;
      }
      // A replacement snapshot can absorb spec events across a cursor gap. Refresh displayed specs.
      if (sameTree && state.host && (isResync || state.seq !== snap.seq)) invalidateResource("spec:");
      if (!sameTree || isResync) {
        cancelConversationReads();
      }
      if (!sameTree) {
        resetAllCatchUpRetries();
        const prevScope = currentScope();
        if (prevScope) {
          selfPurging = true;
          try {
            void cache.purgeScope(prevScope);
          } finally {
            selfPurging = false;
          }
        }
        optimisticOverlays.clear();
        dirtyConversations.clear();
        deltaDesyncedConversations.clear();
        dirtyCompanionConversations.clear();
        companionScrollAnchors.clear();
        lastSseEventId = null;
        clearAllDesyncTimers();
        cancelCompanionReads();
        clearChangesReloadTimers();
        cancelChangesReads();
        files.clear();
        resources.clear();
        convLastAccess.clear();
        conversationReadAnchors.clear();
        selectedConversations.clear();
      }
      // Keep loaded conversations; reload only currently observed stale conversations to avoid a thundering herd.
      const nextCompanions = snap.companions ?? [];
      const nextPrimaryCompanionId =
        snap.primaryCompanionId ??
        nextCompanions.find((p) => p.isPrimary && p.status !== "archived")?.companionId ??
        null;
      const nextCompanionDefaults = snap.companionDefaults ?? null;
      const nextCompanionPermissions: Record<string, CompanionPendingPermission[]> = {};
      for (const perm of snap.companionPermissions ?? []) {
        const arr = nextCompanionPermissions[perm.companionId] ?? [];
        arr.push(perm);
        nextCompanionPermissions[perm.companionId] = arr;
      }
      const priorNonSnapshot = sameTree ? (state.syncWarnings ?? []).filter((w) => w.scope !== "snapshot") : [];
      const mergedSyncWarnings =
        snapshotIssues.length > 0 ? mergeSyncWarnings(priorNonSnapshot, snapshotIssues) : priorNonSnapshot;
      const nextSyncWarnings =
        mergedSyncWarnings.length === 0
          ? EMPTY_SYNC_WARNINGS
          : sameSyncWarnings(state.syncWarnings, mergedSyncWarnings)
            ? (state.syncWarnings ?? mergedSyncWarnings)
            : mergedSyncWarnings;
      executorMutationSeq = snap.seq;
      const mergedExecutors = preserveHydratedExecutorModels(sameTree ? state.executors : [], snap.executors);
      const keepHydratedDeferred = Boolean(snap.deferredSlices && sameTree && state.deferredSlicesHydrated);
      const mergedNotifications = (() => {
        const incoming = snap.notifications ?? [];
        if (!keepHydratedDeferred) return incoming;
        const existing = state.notifications ?? [];
        if (existing.length === 0) return incoming;
        // Compact snapshots always include every active unread notification plus the newest read rows.
        // Never resurrect stale unread rows that were read, dismissed, or cleared while disconnected.
        const byId = new Map<string, (typeof existing)[number]>();
        for (const n of existing) {
          if (n.readAt !== null && n.dismissedAt === null) {
            byId.set(n.id, n);
          }
        }
        for (const n of incoming) byId.set(n.id, n);
        return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt).slice(0, 200);
      })();
      set({
        ...(sameTree ? state : initial),
        syncWarnings: nextSyncWarnings,
        seq: snap.seq,
        host: snap.host,
        executors: mergedExecutors,
        projects: snap.projects,
        workspaces: snap.workspaces,
        agents: snap.agents,
        ...(snap.archivedAgentTotal !== undefined ? { archivedAgentTotal: snap.archivedAgentTotal } : {}),
        library: keepHydratedDeferred ? state.library : snap.library,
        librarySettings: snap.librarySettings ?? DEFAULT_LIBRARY_SETTINGS,
        userPreferences: snap.userPreferences ?? null,
        permissionSettings: snap.permissionSettings,
        ...(snap.autoResumeSettings !== undefined ? { autoResumeSettings: snap.autoResumeSettings } : {}),
        ...(snap.worktreeDiscoverySettings !== undefined
          ? { worktreeDiscoverySettings: snap.worktreeDiscoverySettings }
          : {}),
        schedules: snap.schedules ?? [],
        runs: keepHydratedDeferred ? state.runs : (snap.runs ?? []),
        companionDefaults: nextCompanionDefaults,
        companions: nextCompanions,
        primaryCompanionId: nextPrimaryCompanionId,
        companionPermissions: nextCompanionPermissions,
        assignments: snap.assignments ?? [],
        reports: keepHydratedDeferred ? (state.reports ?? []) : (snap.reports ?? []),
        crossQuestions: snap.crossQuestions ?? [],
        worktreeOps: snap.worktreeOps ?? [],
        peerHosts: snap.peerHosts ?? [],
        capacity: snap.capacity ?? null,
        computerSessions: snap.computerSessions ?? [],
        terminals: snap.terminals ?? [],
        browserSessions: snap.browserSessions ?? [],
        computerSettings: snap.computerSettings ?? DEFAULT_COMPUTER_SETTINGS,
        vaultCredentials: keepHydratedDeferred ? (state.vaultCredentials ?? []) : (snap.vaultCredentials ?? []),
        agentProfiles: keepHydratedDeferred ? (state.agentProfiles ?? []) : (snap.agentProfiles ?? []),
        executorBindings: keepHydratedDeferred ? (state.executorBindings ?? []) : (snap.executorBindings ?? []),
        accountPools: keepHydratedDeferred ? (state.accountPools ?? []) : (snap.accountPools ?? []),
        specs: keepHydratedDeferred ? (state.specs ?? []) : (snap.specs ?? []),
        notifications: mergedNotifications,
        deferredSlicesHydrated: snap.deferredSlices ? keepHydratedDeferred : true,
        pendingPreviews: snap.pendingPreviews ?? {},
      });
      if (snap.deferredSlices) {
        scheduleDeferredIdleHydration(keepHydratedDeferred);
      } else {
        cancelDeferredIdleHydration();
      }
      const nextScope = currentScope();
      if (nextScope) {
        persistScopeHint(nextScope);
        void cache.putCompanionSummaries?.(nextScope, {
          companions: nextCompanions,
          primaryCompanionId: nextPrimaryCompanionId,
          companionDefaults: nextCompanionDefaults,
        });
        void cache.getCompanionOutbox?.(nextScope).then((items) => {
          if (signal.aborted || disposed || request !== snapshotRequest) return;
          const grouped: Record<string, CompanionOutboxItem[]> = {};
          const settledIds: string[] = [];
          for (const item of items) {
            const loadedMsgs = state.companionConversations?.[item.companionId]?.messages ?? [];
            if (loadedMsgs.some((m) => isCompanionOutboxSettledByMessage(item, m))) {
              settledIds.push(item.commandId);
              continue;
            }
            const list = grouped[item.companionId] ?? [];
            list.push(item);
            grouped[item.companionId] = list;
          }
          for (const cid of settledIds) {
            void cache.deleteCompanionOutboxItem?.(nextScope, cid);
          }
          if (Object.keys(grouped).length > 0) {
            set({ ...state, companionOutbox: grouped }, { treeChanged: false });
          }
        });
      }
      // Schedule deferred idle IDB tree persistence (avoid canceling the idle write above with an
      // immediate synchronous structuredClone + IDB count right in the cold-boot critical path).
      scheduleTreePersist(requireFreshSnapshot);
      requireFreshSnapshot = false;
      if (!signal.aborted) {
        const observedSet = observedAgentIds !== null ? new Set(observedAgentIds) : null;
        for (const [id, conv] of Object.entries(state.conversations)) {
          if (!isResync && conv.hasNewer && conv.status === "ready") continue;
          const stale =
            isResync ||
            conv.status !== "ready" ||
            conv.cached === true ||
            conv.error !== null ||
            (!foregroundProbe && hasRunningTurn(id, conv)) ||
            (conv.seq !== undefined && conv.seq < snap.seq) ||
            dirtyConversations.has(id) ||
            deltaDesyncedConversations.has(id);
          if (!stale) continue;
          // The snapshot advances the stream cursor without carrying message
          // bodies. A concurrent read must cover that cursor or fill the gap.
          const pending = loading.get(id);
          if (pending && pending.aroundTurn === undefined) pending.coverThrough = snap.seq;
          if (observedSet !== null && !observedSet.has(id)) {
            dirtyConversations.add(id);
            continue;
          }
          void loadConversation(id, { silent: true });
        }
        // Anchor-preserving Companion resync on 410 cursor_expired / snapshot resync.
        if (sameTree) {
          // Silent preloads can be in flight before a conversation exists.
          for (const [companionId, read] of companionLoading) {
            if (!state.companionConversations?.[companionId]?.hasNewer && !companionScrollAnchors.has(companionId))
              read.coverThrough = snap.seq;
          }
          for (const [companionId, companionConv] of Object.entries(state.companionConversations ?? {})) {
            if (companionConv.status !== "ready") continue;
            const anchored = companionConv.hasNewer || companionScrollAnchors.has(companionId);
            if (
              isResync ||
              (!anchored && (companionConv.cached || (companionConv.seq !== undefined && companionConv.seq < snap.seq)))
            ) {
              dirtyCompanionConversations.add(companionId);
            }
          }
          revalidateObservedCompanionMessages();
        }
      }
    })();
    snapshotInFlight = flight;
    try {
      await flight;
    } finally {
      if (snapshotInFlight === flight) snapshotInFlight = null;
    }
  }

  async function run(signal: AbortSignal, runOptions?: { resumeFromSeq?: boolean }) {
    let needSnapshot = !(runOptions?.resumeFromSeq && state.host && state.seq > 0);
    let resumedWithoutSnapshot = !needSnapshot;
    if (resumedWithoutSnapshot) {
      catchUpVisibleConversations();
      watchActiveTails();
    }
    // A same-origin HTML fetch may already have the full snapshot. Start the
    // IDB read now, but let that request determine whether it needs the body.
    let bootRead: BootTreeRead | undefined;
    if (
      needSnapshot &&
      !requireFreshSnapshot &&
      treeCacheKey &&
      options.isCurrentCacheScope?.() !== false &&
      (!state.host || !persistedSnapshotMeta)
    ) {
      const syncRec: CachedTreeRecord | null = cache.peekTreeRecord
        ? cache.peekTreeRecord(treeCacheKey)
        : (() => {
            const t = cache.peekTree(treeCacheKey);
            return t ? { tree: t } : null;
          })();
      const generation = cacheReadGeneration;
      const hydrateTree = (record: CachedTreeRecord) => {
        if (
          signal.aborted ||
          generation !== cacheReadGeneration ||
          state.connection === "unauthorized" ||
          options.isCurrentCacheScope?.() === false
        )
          return;
        const { tree, snapshot, etag, snapshotPath } = record;
        if (tree.grantId !== (options.grantId ?? "local") || options.acceptCachedTree?.(tree) === false) return;
        const host = tree.tree.host;
        const expected = currentScope();
        if (expected && (expected.hostId !== host.id || expected.dataEpoch !== (host.dataEpoch ?? ""))) return;
        if (
          !persistedSnapshotMeta &&
          snapshot &&
          etag &&
          snapshotPath &&
          snapshot.host.id === host.id &&
          snapshot.host.dataEpoch === host.dataEpoch &&
          snapshot.host.instanceId === host.instanceId
        )
          persistedSnapshotMeta = { snapshot, etag, snapshotPath };
        if (!state.host) set({ ...state, ...tree.tree });
      };
      if (syncRec) hydrateTree(syncRec);
      else {
        const started = Date.now();
        const read = cache.getTreeRecord
          ? cache.getTreeRecord(treeCacheKey)
          : cache.getTree(treeCacheKey).then((tree): CachedTreeRecord | null => (tree ? { tree } : null));
        // Always overlap IndexedDB tree hydration with the initial network dial & snapshot request
        // (avoids stalling Relay/remote cold boot by 60ms and prevents `preloadSavedConversation` from
        // stealing `selecting` away from `loadSnapshot`'s `RELAY_INITIAL_READ` piggyback!).
        bootRead = {
          started,
          done: read.then(
            (record) => {
              if (record) hydrateTree(record);
            },
            () => {},
          ),
        };
        if (signal.aborted) return;
      }
    }

    let isResyncSnapshot = false;
    reconnectAttemptRef = 0;
    while (!signal.aborted) {
      let resyncImmediately = false;
      let loadedSnapshotInTurn = false;
      wakeStreamImmediately = false;
      try {
        if (resyncRequested) {
          resyncRequested = false;
          needSnapshot = true;
          isResyncSnapshot = true;
        }
        if (needSnapshot) {
          loadedSnapshotInTurn = true;
          const firstRead = bootRead;
          bootRead = undefined;
          await loadSnapshot(signal, isResyncSnapshot, false, firstRead);
          needSnapshot = false;
          isResyncSnapshot = false;
        }
        if (signal.aborted) return;
        const streamAttempt = new AbortController();
        activeStreamAttempt = streamAttempt;
        activeStreamStartedAt = Date.now();
        const onParentAbort = () => streamAttempt.abort();
        signal.addEventListener("abort", onParentAbort, { once: true });
        try {
          const profile = resolveProfile();
          // Always register streamId on /api/events so dynamic setObservedAgents() focus updates always work.
          const streamId = `s-${newCommandId()}`;
          const initialFocus =
            hasFocusFilter && observedAgentIds !== null && observedAgentIds.length <= MAX_FOCUS_QUERY_IDS
              ? observedAgentIds
              : null;
          const initialWorkspaceId = hasObservedWorkspace ? observedChangesWorkspaceId : null;
          const wsPart = hasObservedWorkspace ? `|ws:${initialWorkspaceId ?? ""}` : "";
          const initialDeltaWindowMs = resolveDeltaWindowMs(profile);
          const deltaPart = initialDeltaWindowMs !== null ? `|d:${initialDeltaWindowMs}` : "";
          const openedFocusKey =
            initialFocus !== null
              ? `${canonicalFocusKey(initialFocus)}|${profile}${wsPart}${deltaPart}`
              : `*|${profile}${wsPart}${deltaPart}`;
          let pendingOpen: ReturnType<typeof setTimeout> | null = null;
          const confirmOpen = () => {
            if (pendingOpen !== null) {
              clearTimeout(pendingOpen);
              pendingOpen = null;
            }
            if (signal.aborted || streamAttempt.signal.aborted) return;
            reconnectAttemptRef = 0;
            streamActivity++;
            lastEventAt = Date.now();
            activeStreamId = activeSharedSse?.role() === "follower" ? null : streamId;
            lastSentFocusKey = openedFocusKey;
            syncFocus();
            deferredDisconnect = false;
            graceTracker.markConnected();
            const needsPostReconnectRefresh = state.connection === "reconnecting" || resumedWithoutSnapshot;
            resumedWithoutSnapshot = false;
            set({
              ...state,
              connection: "live",
              connectionError: null,
              silentReconnectGrace: false,
              disconnectNoticeVisible: false,
            });
            settleAttemptWaiters();
            void flushQueuedCompanionOutbox();
            revalidateObservedCompanionMessages();
            if (signal.aborted || (!needsPostReconnectRefresh && !dirtyConversations.size)) return;
            if (needsPostReconnectRefresh) {
              for (const id of watchedChangesRefs.keys()) scheduleObservedChangesReload(id, 60);
            }
            const observedSet = observedAgentIds !== null ? new Set(observedAgentIds) : null;
            for (const [id, conversation] of Object.entries(state.conversations)) {
              const needsRefresh = Boolean(
                conversation.error || dirtyConversations.has(id) || deltaDesyncedConversations.has(id),
              );
              if (!needsRefresh) continue;
              if (observedSet !== null && !observedSet.has(id)) {
                dirtyConversations.add(id);
                continue;
              }
              void loadConversation(id, { silent: true });
            }
          };
          const onStreamOpen = (meta?: ObserveMeta) => {
            if (signal.aborted || streamAttempt.signal.aborted) return;
            if (meta?.instanceId && state.host?.instanceId && meta.instanceId !== state.host.instanceId) {
              resyncAfterInstanceChange();
              return;
            }
            // A proxy can accept an SSE request and close it without delivering any
            // data. Do not clear sustained-outage grace or backoff for that response.
            if (!deferredDisconnect && graceTracker.disconnectedSince() === null) confirmOpen();
            else if (pendingOpen === null) {
              pendingOpen = setTimeout(confirmOpen, RECONNECT_STABLE_MS);
              streamAttempt.signal.addEventListener(
                "abort",
                () => {
                  if (pendingOpen !== null) clearTimeout(pendingOpen);
                },
                { once: true },
              );
            }
          };
          const observeOpts = {
            streamId,
            ...(profile !== "local" ? { profile } : {}),
            ...(initialFocus !== null ? { focus: initialFocus } : {}),
            ...(initialWorkspaceId ? { workspaceId: initialWorkspaceId } : {}),
            ...(initialDeltaWindowMs !== null ? { deltaWindowMs: initialDeltaWindowMs } : {}),
            ...(lastSseEventId !== null ? { lastEventId: lastSseEventId } : {}),
            onEventId: (id: string) => {
              if (!streamAttempt.signal.aborted) lastSseEventId = id;
            },
            onHeartbeat: () => {
              if (streamAttempt.signal.aborted) return;
              if (pendingOpen !== null) confirmOpen();
              streamActivity++;
              lastEventAt = Date.now();
            },
            onDecodeIssues: (issues: readonly ProtocolDecodeIssue[]) => {
              if (!streamAttempt.signal.aborted) recordDecodeIssues(issues);
            },
          };
          const streamScope = currentScope();
          const sharedSession =
            options.sharedSseKey && streamScope
              ? createSharedSseSession({
                  key: scopedStreamKey(options.sharedSseKey, streamScope),
                  since: state.seq,
                  signal: streamAttempt.signal,
                  initialFocus,
                  openDirect: (since, sig, openCb, opts) => client.observe(since, sig, openCb, opts),
                  onOpen: onStreamOpen,
                  observeOpts,
                  silenceTimeoutMs: client.getRouteKind?.() === "relay" ? 160_000 : 50_000,
                  onLeaderFocusChange: () => syncFocus(),
                  ...(options.sharedSseEnv ? { env: options.sharedSseEnv } : {}),
                })
              : null;
          activeSharedSse = sharedSession;
          const stream = sharedSession
            ? sharedSession.stream
            : client.observe(state.seq, streamAttempt.signal, onStreamOpen, observeOpts);
          for await (const e of stream) {
            if (signal.aborted || streamAttempt.signal.aborted || resyncImmediately) break;
            if (pendingOpen !== null) confirmOpen();
            streamActivity++;
            lastEventAt = Date.now();
            if ("seq" in e) {
              if (e.type === "turn.upserted") flushDeltaBuffer(e.turn.agentId);
              else if (e.type === "item.upserted") flushDeltaBuffer(e.item.agentId);
              else if (e.type === "item.removed") flushDeltaBuffer(e.agentId);
              else if (e.type === "agent.upserted") flushDeltaBuffer(e.agent.id);
              else if (e.type === "turn.usage.updated") flushDeltaBuffer(e.usage.agentId);
              else if (e.type === "project.deleted" || e.type === "workspace.deleted") flushDeltaBuffer();
              if (e.seq <= state.seq) continue;
              // A filtered body advances the cursor explicitly or leaves a gap
              // before the next visible event. Contiguous notifications and
              // read markers alone do not warrant another conversation GET.
              if (focusWrite?.changedAgents) {
                if (e.type === "host.cursor") focusWrite.skippedThrough = e.seq;
                else if (e.seq > state.seq + 1) focusWrite.skippedThrough = e.seq - 1;
              }
              lastSseEventId = String(e.seq);
              if (e.type === "turn.upserted" || e.type === "item.upserted" || e.type === "item.removed") {
                recordConversationUpdate(e);
              } else if (e.type === "companion.message.upserted" || e.type === "companion.message.removed") {
                const companionId = e.type === "companion.message.upserted" ? e.message.companionId : e.companionId;
                if (companionObserved(companionId)) lastConversationProgressAt = lastEventAt;
                companionLoading.get(companionId)?.updates.push(e);
              } else if (e.type === "companion.turn.upserted") {
                if (companionObserved(e.turn.companionId)) lastConversationProgressAt = lastEventAt;
                companionTurnReads.get(e.turn.companionId)?.updates.set(e.turn.turnId, e.turn);
              } else if (e.type === "companion.worker.upserted") {
                companionWorkerReads.get(e.worker.companionId)?.updates.set(e.worker.workerId, e.worker);
              } else if (e.type === "companion.permission.upserted") {
                companionPermissionReads
                  .get(e.permission.companionId)
                  ?.updates.set(e.permission.requestId, e.permission);
              } else if (e.type === "companion.permission.resolved") {
                companionPermissionReads.get(e.companionId)?.updates.set(e.requestId, null);
              }
              const prevState = state;
              const next = applyEvent(state, e);
              if (e.type === "executors.updated") executorMutationSeq = e.seq;
              if (
                next.notifications !== state.notifications ||
                next.library !== state.library ||
                next.reports !== state.reports ||
                next.runs !== state.runs ||
                next.vaultCredentials !== state.vaultCredentials ||
                next.agentProfiles !== state.agentProfiles ||
                next.executorBindings !== state.executorBindings ||
                next.accountPools !== state.accountPools ||
                next.specs !== state.specs
              )
                deferredMutationSeq = e.seq;
              let missingAssignmentReportIds: string[] = [];
              if (e.type === "assignment.upserted") {
                const ids = assignmentReportIds(e.assignment);
                const previous = state.assignments?.find((a) => a.id === e.assignment.id);
                const priorIds = previous ? assignmentReportIds(previous) : [];
                // A new handoff may pin a historical report outside this client's current projection.
                // Fetch only the missing report(s) in the background instead of tearing down SSE.
                missingAssignmentReportIds = [
                  ...new Set(ids.filter((id) => !priorIds.includes(id) && !next.reports?.some((r) => r.id === id))),
                ];
              }
              const isConvOnly = e.type === "item.upserted" || e.type === "item.removed" || e.type === "turn.upserted";
              const isTurnUsage = e.type === "turn.usage.updated";
              const isCursorOnly = e.type === "host.cursor";
              const isCompanionStreamOnly =
                e.type === "companion.message.upserted" ||
                e.type === "companion.message.removed" ||
                e.type === "companion.turn.upserted" ||
                e.type === "companion.permission.upserted" ||
                e.type === "companion.permission.resolved" ||
                e.type === "companion.worker.upserted" ||
                e.type === "companion.delegation.upserted" ||
                e.type === "companion.matter.upserted" ||
                e.type === "companion.trigger.upserted" ||
                e.type === "companion.triggerRun.created" ||
                e.type === "companion.memory.run.upserted" ||
                e.type === "companion.memory.updated" ||
                e.type === "companion.notification.delivered";
              const frameAlignedCompanionMessage =
                e.type === "companion.message.upserted" || e.type === "companion.message.removed";
              const companionEventPid =
                e.type === "companion.message.upserted"
                  ? e.message.companionId
                  : e.type === "companion.message.removed"
                    ? e.companionId
                    : e.type === "companion.turn.upserted"
                      ? e.turn.companionId
                      : e.type === "companion.permission.upserted"
                        ? e.permission.companionId
                        : e.type === "companion.permission.resolved"
                          ? e.companionId
                          : e.type === "companion.worker.upserted"
                            ? e.worker.companionId
                            : e.type === "companion.matter.upserted"
                              ? e.matter.companionId
                              : e.type === "companion.trigger.upserted"
                                ? e.trigger.companionId
                                : e.type === "companion.triggerRun.created"
                                  ? e.run.companionId
                                  : e.type === "companion.memory.run.upserted"
                                    ? e.run.companionId
                                    : e.type === "companion.memory.updated"
                                      ? e.companionId
                                      : e.type === "companion.notification.delivered"
                                        ? e.delivery.companionId
                                        : undefined;
              const convAgentId =
                e.type === "item.upserted"
                  ? e.item.agentId
                  : e.type === "item.removed"
                    ? e.agentId
                    : e.type === "turn.upserted"
                      ? e.turn.agentId
                      : isTurnUsage
                        ? e.usage.agentId
                        : undefined;
              if (convAgentId) {
                convLastAccess.set(convAgentId, Date.now());
                deltaDesyncedConversations.delete(convAgentId);
                if (!dirtyConversations.has(convAgentId)) {
                  cancelDesyncTimer(convAgentId);
                }
              }
              setBatched(
                next,
                isCursorOnly
                  ? { convIds: [], companionIds: [], treeChanged: false }
                  : isConvOnly && convAgentId
                    ? {
                        convIds: [convAgentId],
                        companionIds: [],
                        treeChanged: next.pendingPreviews !== prevState.pendingPreviews,
                      }
                    : isTurnUsage
                      ? {
                          convIds: convAgentId ? [convAgentId] : [],
                          companionIds: [],
                          treeChanged: next.agents !== prevState.agents,
                        }
                      : isCompanionStreamOnly
                        ? {
                            convIds: [],
                            ...(companionEventPid ? { companionIds: [companionEventPid] } : {}),
                            ...(frameAlignedCompanionMessage ? { frameAligned: true } : {}),
                            treeChanged:
                              next.companions !== prevState.companions ||
                              next.companionWorkers !== prevState.companionWorkers ||
                              next.companionMatters !== prevState.companionMatters ||
                              next.companionDelegations !== prevState.companionDelegations,
                          }
                        : undefined,
              );
              if (missingAssignmentReportIds.length > 0 && client.listReports) {
                const fetchEpoch = state.host?.dataEpoch ?? null;
                for (const reportId of missingAssignmentReportIds) {
                  if (pendingReportFetches.has(reportId)) continue;
                  pendingReportFetches.add(reportId);
                  void client
                    .listReports({ reportId, signal })
                    .then((fetched) => {
                      if (signal.aborted || disposed) return;
                      if (fetchEpoch && state.host?.dataEpoch && state.host.dataEpoch !== fetchEpoch) return;
                      if (!fetched.length) return;
                      let merged = state.reports ?? [];
                      let changed = false;
                      for (const report of fetched) {
                        if (!merged.some((r) => r.id === report.id)) {
                          merged = upsert(merged, report, (r) => r.id === report.id);
                          changed = true;
                        }
                      }
                      if (!changed) return;
                      const nextReports = projectAgentReports(merged, state.assignments ?? []);
                      set({ ...state, reports: nextReports }, { convIds: [], companionIds: [], treeChanged: true });
                    })
                    .catch(() => {
                      /* best-effort background backfill; next refresh reconciles */
                    })
                    .finally(() => {
                      pendingReportFetches.delete(reportId);
                    });
                }
              }
              if (e.type === "agent.upserted") {
                const prevAgent = prevState.agents.find((a) => a.id === e.agent.id);
                const wasActive =
                  prevAgent?.state === "running" || prevAgent?.state === "waiting" || prevAgent?.state === "pending";
                const isActive =
                  e.agent.state === "running" || e.agent.state === "waiting" || e.agent.state === "pending";
                const loadedConv = next.conversations[e.agent.id];
                if (
                  focusWrite?.skippedThrough &&
                  observedAgentIds?.includes(e.agent.id) &&
                  !isActive &&
                  (wasActive || (e.agent.unread && !prevAgent?.unread))
                ) {
                  // Completion can arrive while the old filter still hides
                  // this reply. Do not wait for the focus request to time out.
                  catchUpVisibleConversations("focus", focusWrite.skippedThrough);
                }
                if (
                  currentProfile !== "local" &&
                  hasFocusFilter &&
                  observedAgentIds !== null &&
                  !observedAgentIds.includes(e.agent.id) &&
                  loadedConv?.status === "ready" &&
                  (prevAgent?.updatedAt !== e.agent.updatedAt || prevAgent?.state !== e.agent.state)
                ) {
                  // Non-local SSE omits unfocused conversation-body events; mark cached RAM conversations
                  // dirty so returning to that tab runs a lightweight 1-RTT incremental catch-up.
                  dirtyConversations.add(e.agent.id);
                }
                if (
                  wasActive &&
                  !isActive &&
                  loadedConv?.status === "ready" &&
                  !loadedConv.hasNewer &&
                  loadedConv.turns.some((t) => t.status === "running")
                ) {
                  scheduleDesyncResync(e.agent.id, "stale");
                }
              }
              if (e.type === "turn.upserted" && e.turn.status !== "running") {
                const updatedConv = next.conversations[e.turn.agentId];
                if (updatedConv) schedulePersistConversation(e.turn.agentId);
              }
              if (e.type === "companion.message.upserted") {
                const updatedCompanionConv = next.companionConversations?.[e.message.companionId];
                if (updatedCompanionConv) schedulePersistCompanionMessages(e.message.companionId);
                const prevOutboxList = prevState.companionOutbox?.[e.message.companionId];
                const { prunedIds } = pruneCompanionOutboxForMessages(prevOutboxList, [e.message]);
                if (prunedIds.length > 0) {
                  const scope = currentScope();
                  if (scope) {
                    for (const cid of prunedIds) {
                      releaseSend.get(cid)?.();
                      uploads.delete(cid);
                      void cache.deleteCompanionOutboxItem?.(scope, cid);
                    }
                  }
                }
              }
              if (e.type === "companion.matter.upserted") {
                const scope = currentScope();
                const updatedMatters = next.companionMatters?.[e.matter.companionId];
                if (scope && updatedMatters)
                  void cache.putCompanionMatters?.(scope, e.matter.companionId, updatedMatters);
              }
              if (
                e.type === "companion.defaults.updated" ||
                e.type === "companion.upserted" ||
                e.type === "companion.removed"
              ) {
                if (e.type === "companion.removed") {
                  cancelCompanionReads(e.companionId);
                  companionMemoryReads.delete(e.companionId);
                  companionTurnReads.delete(e.companionId);
                  companionWorkerReads.delete(e.companionId);
                  companionPermissionReads.delete(e.companionId);
                }
                const scope = currentScope();
                if (scope) {
                  void cache.putCompanionSummaries?.(scope, {
                    companions: [...next.companions],
                    primaryCompanionId: next.primaryCompanionId,
                    companionDefaults: next.companionDefaults,
                  });
                }
              }
              if (
                e.type === "executors.updated" ||
                e.type === "project.upserted" ||
                e.type === "project.deleted" ||
                e.type === "workspace.upserted" ||
                e.type === "workspace.deleted" ||
                e.type === "agent.upserted"
              ) {
                scheduleTreePersist(false);
              }
              applyEventInvalidations(e, next, prevState);
            } else if (e.type === "companion.phase") {
              const turns = state.companionTurns?.[e.companionId];
              const incoming = turns?.find((turn) => turn.turnId === e.turnId);
              if (incoming && incoming.status !== "running" && incoming.status !== "queued") continue;
              // A queued follow-up or a worker must not replace the active chat's
              // last known tool / waiting phase in this per-Companion projection.
              if (
                turns?.some(
                  (turn) =>
                    (turn.sourceKind === "chat" || turn.sourceKind === "cli") &&
                    turn.status === "running" &&
                    (turn.turnId !== e.turnId || e.phase === "queued"),
                )
              )
                continue;
              if (companionObserved(e.companionId)) lastConversationProgressAt = lastEventAt;
              setBatched(
                { ...state, companionPhases: { ...(state.companionPhases ?? {}), [e.companionId]: e } },
                { convIds: [], companionIds: [e.companionId], treeChanged: false },
              );
            } else if (e.type === "companion.trace.entry") {
              const prevTraces = state.companionLiveTraces ?? {};
              const existing = prevTraces[e.turnId] ?? [];
              const nextEntries = existing.some((x) => x.seq === e.entry.seq)
                ? existing
                : [...existing, e.entry].slice(-500);
              const nextTraces: Record<string, readonly CompanionTraceEntry[]> = {
                ...prevTraces,
                [e.turnId]: nextEntries,
              };
              const traceKeys = Object.keys(nextTraces);
              if (traceKeys.length > MAX_COMPANION_LIVE_TRACES) {
                for (const staleKey of traceKeys.slice(0, traceKeys.length - MAX_COMPANION_LIVE_TRACES)) {
                  if (staleKey !== e.turnId) delete nextTraces[staleKey];
                }
              }
              setBatched(
                { ...state, companionLiveTraces: nextTraces },
                { convIds: [], companionIds: [e.companionId], treeChanged: false },
              );
            } else if (e.type === "agentSoftware.updated" || e.type === "agentSoftware.log") {
              setBatched(applySoftwareEvent(state, e));
            } else if (e.type === "agent.commands.updated") {
              const catalog = {
                workspaceId: e.workspaceId,
                executor: e.executor,
                agentId: e.agentId,
                commands: e.commands,
                origin: e.origin,
                probedAt: e.probedAt,
              };
              const tags = ["slashCommands", `slashCommands:${e.workspaceId}`];
              if (e.agentId) tags.push(`agentCommands:${e.agentId}`);
              const key = `slashCommands:${e.workspaceId}:${e.executor}:${e.agentId ?? "draft"}`;
              resources.prime(key, catalog, { staleTimeMs: 300_000, tags });
              if (options.onSlashCommandsPrimed) {
                options.onSlashCommandsPrimed(catalog);
              } else {
                options.onResourceInvalidated?.(`slashCommands:${e.workspaceId}`);
              }
            } else if (e.type === "workspace.changes.dirty") {
              if (e.reason !== "git") {
                files.invalidate(e.workspaceId, e.paths, e.fileSizes);
                invalidateResource(`files:${e.workspaceId}`);
                invalidateResource(`tree:${e.workspaceId}`);
              }
              invalidateResource(`changes:${e.workspaceId}`, { exact: true });
              invalidateResource(`diff:${e.workspaceId}:`);
              if (e.reason === "git" || e.reason === "worktree" || e.reason === "agent") {
                invalidateResource(`commits:${e.workspaceId}`);
              }
              scheduleObservedChangesReload(e.workspaceId, 120);
            } else if (e.type === "browser.cursor") {
              latestBrowserCursors.set(e.sessionId, { event: e, at: Date.now() });
              for (const listener of browserCursors.get(e.sessionId) ?? []) listener(e);
            } else if (e.type === "worktree.discovery.updated") {
              invalidateResource("worktreeDiscovery:");
            } else if (e.type === "history.index.updated") {
              invalidateResource("history:");
            } else if (e.type === "mcp.oauth.updated") {
              set({
                ...state,
                mcpOAuthEvent: e,
                mcpOAuthSeq: (state.mcpOAuthSeq ?? 0) + 1,
              });
            } else if (e.type === "git.clone.progress") {
              setBatched(
                { ...state, gitCloneProgress: applyGitCloneProgress(state.gitCloneProgress, e) },
                { convIds: [], treeChanged: true },
              );
            } else if (e.type === "item.deltas") {
              enqueueDeltas(e.deltas);
            } else {
              enqueueDeltas([e]);
            }
          }
          if (activeStreamAttempt === streamAttempt) {
            flushDeltaBuffer();
            flushPendingPublish();
          }
        } finally {
          // An aborted iterator can finish after resume has installed a new stream.
          if (activeStreamAttempt === streamAttempt) {
            resetStream();
            for (const [id, read] of prefetchedOlder) {
              if (!read.settled) discardOlderPrefetch(id);
            }
            for (const read of loading.values()) {
              if (read.prefetch) read.cancel();
            }
          }
          signal.removeEventListener("abort", onParentAbort);
          streamAttempt.abort();
        }
        if (signal.aborted) return;
        if (relayBgSuspended) {
          await waitForRelayBgResume(signal);
          if (signal.aborted) return;
          continue;
        }
        if (resyncImmediately || wakeStreamImmediately) continue;
        clearChangesReloadTimers();
        const changesByWorkspace = cancelChangesReads();
        const withinGrace = markDisconnected();
        set({
          ...state,
          connection: "reconnecting",
          connectionError: "Disconnected from Host",
          changesByWorkspace,
          silentReconnectGrace: withinGrace,
          disconnectNoticeVisible: !withinGrace,
        });
        settleAttemptWaiters();
      } catch (err) {
        if (signal.aborted) return;
        if (relayBgSuspended) {
          await waitForRelayBgResume(signal);
          if (signal.aborted) return;
          continue;
        }
        if (resyncImmediately || wakeStreamImmediately) continue;
        clearChangesReloadTimers();
        if (err instanceof HostRequestError && (err.status === 401 || err.code.startsWith("host_identity_"))) {
          invalidate(err.message);
          settleAttemptWaiters();
          return;
        }
        // A rejected cursor, Follower catchup gap, or unreadable durable event requires a fresh snapshot.
        if (err instanceof HostEventDecodeError || err instanceof SharedSseCatchupError || isCursorExpiredError(err)) {
          ++snapshotRequest;
          cancelDeferredReads();
          needSnapshot = true;
          isResyncSnapshot = true;
          if (isCursorExpiredError(err) || err instanceof SharedSseCatchupError) {
            lastSseEventId = null;
          }
          cancelConversationReads();
          if ((isCursorExpiredError(err) || err instanceof SharedSseCatchupError) && !loadedSnapshotInTurn) {
            set({ ...state, connection: "reconnecting", silentReconnectGrace: true, disconnectNoticeVisible: false });
            resyncImmediately = true;
            continue;
          }
        }
        const changesByWorkspace = cancelChangesReads();
        const protocolFatal = err instanceof HostProtocolDecodeError;
        const withinGrace = protocolFatal ? graceTracker.markDisconnected() : markDisconnected();
        set({
          ...state,
          connection: "reconnecting",
          connectionError: describe(err),
          changesByWorkspace,
          silentReconnectGrace: protocolFatal ? false : withinGrace,
          disconnectNoticeVisible: protocolFatal ? true : !withinGrace,
        });
        settleAttemptWaiters();
        const retryMs = nextReconnectDelay();
        await waitForReconnect(
          protocolFatal && explicitDelay === undefined ? Math.max(5_000, retryMs) : retryMs,
          signal,
        );
        continue;
      }
      await waitForReconnect(nextReconnectDelay(), signal);
    }
  }

  function canPrefetchConversation(intent?: "commit" | "hover") {
    if (disposed || state.connection !== "live") return false;
    // Pointer-down commit-intent prefetch always runs (even on Relay/constrained) because the user
    // is already clicking into this conversation (~80–150ms headstart with zero wasted traffic).
    if (intent === "commit") return true;
    return currentProfile !== "constrained" && !client.isRelayMetered?.();
  }

  function loadConversation(
    agentId: string,
    loadOptions?: {
      silent?: boolean;
      forceTail?: boolean;
      aroundTurn?: number;
      signal?: AbortSignal;
      prefetch?: boolean;
      intent?: "commit" | "hover";
      reuseCurrent?: boolean;
      foreground?: boolean;
    },
  ): Promise<void> {
    const externalSignal = loadOptions?.signal;
    if (externalSignal?.aborted) return Promise.resolve();
    const isPrefetch = Boolean(loadOptions?.prefetch);
    const prefetchIntent = loadOptions?.intent;
    const isSpeculativePrefetch = isPrefetch && prefetchIntent !== "commit";
    if (isPrefetch) {
      if (!canPrefetchConversation(prefetchIntent)) return Promise.resolve();
      const existing = state.conversations[agentId];
      if (
        existing &&
        (existing.status === "ready" || (existing.status === "loading" && prefetchIntent !== "commit")) &&
        !dirtyConversations.has(agentId)
      ) {
        return Promise.resolve();
      }
    }
    const startedAt = Date.now();
    const forceTail = loadOptions?.forceTail ?? false;
    const silent = (loadOptions?.silent ?? false) || isPrefetch;
    const requestedTurn = loadOptions?.aroundTurn;
    const foreground = Boolean(loadOptions?.foreground || loadOptions?.reuseCurrent) && isRemoteOrNonLoopback();
    let pending = loading.get(agentId);
    // A request left on the old network can otherwise block a tap or resume
    // for the full HTTP timeout. Preserve explicit navigation and history reads.
    if (
      foreground &&
      pending?.silent &&
      !pending.forceTail &&
      pending.aroundTurn === undefined &&
      startedAt - pending.startedAt >= STALLED_TAIL_READ_MS &&
      !isBrowserOffline()
    ) {
      pending.cancel();
      pending = undefined;
    }
    convLastAccess.set(agentId, startedAt);
    if (
      pending &&
      (forceTail ? pending.forceTail : requestedTurn === undefined || pending.aroundTurn === requestedTurn)
    ) {
      pending.silent &&= silent;
      pending.foreground ||= foreground;
      if (!isSpeculativePrefetch && pending.prefetch) {
        pending.prefetch = false;
        pending.wakePrefetch?.();
      }
      return pending.done;
    }
    if (isSpeculativePrefetch) {
      const speculative = [...loading.values()].filter((read) => read.prefetch);
      if (speculative.length >= MAX_CONVERSATION_TAIL_PREFETCHES) speculative[0]?.cancel();
    }
    if (forceTail || requestedTurn !== undefined) {
      cancelAgentConversationReads(agentId);
    }
    const current = state.conversations[agentId];
    // Only navigation can skip the round trip. A matching cursor alone cannot
    // prove that a cached, filtered or interrupted stream delivered every item.
    if (
      loadOptions?.reuseCurrent &&
      !forceTail &&
      requestedTurn === undefined &&
      current?.status === "ready" &&
      !current.cached &&
      !current.error &&
      !current.hasNewer &&
      state.connection === "live" &&
      state.seq > 0 &&
      current.seq === state.seq &&
      !snapshotInFlight &&
      Date.now() - lastEventAt < RECHECK_STALE_IDLE_MS &&
      !dirtyConversations.has(agentId) &&
      !deltaDesyncedConversations.has(agentId) &&
      !current.turns.some((turn) => turn.status === "running") &&
      state.agents.find((agent) => agent.id === agentId)?.state === "idle"
    ) {
      return Promise.resolve();
    }
    const readAnchor = conversationReadAnchors.get(agentId);
    const aroundTurn = forceTail
      ? undefined
      : (requestedTurn ??
        (current?.hasNewer
          ? ((readAnchor !== undefined && current.turns.some((turn) => turn.index === readAnchor)
              ? readAnchor
              : undefined) ?? current.turns[Math.floor(current.turns.length / 2)]?.index)
          : undefined));
    const controller = new AbortController();
    const { signal } = controller;
    const updates = new Map<string, ConversationEvent[]>();
    const cancel = () => {
      if (loading.get(agentId)?.controller !== controller) return;
      controller.abort();
      loading.delete(agentId);
      if (!current) convLastAccess.delete(agentId);
      if (state.conversations[agentId]?.status === "loading") {
        const conversations = { ...state.conversations };
        if (current?.status === "error") conversations[agentId] = current;
        else delete conversations[agentId];
        set({ ...state, conversations }, { convIds: [agentId], treeChanged: false });
      }
    };

    const scope = currentScope();
    const canHydrateTail = aroundTurn === undefined && (forceTail || current?.status !== "ready");
    const memoryTail = canHydrateTail && scope ? cache.peekConversation(scope, agentId) : null;
    // Each new read owns a distinct placeholder, even if it replaces a silent
    // offline read whose cache promise is still pending. Keep visible errors.
    if (memoryTail || (current?.status !== "ready" && (!silent || current?.status !== "error"))) {
      set(
        {
          ...state,
          conversations: {
            ...state.conversations,
            [agentId]: memoryTail
              ? hydrateCachedConversation(memoryTail)
              : { status: "loading", turns: [], items: [], error: null },
          },
        },
        { convIds: [agentId], treeChanged: false },
      );
    }

    const done = Promise.resolve()
      .then(async () => {
        if (signal.aborted) return;
        const read = loading.get(agentId);
        if (!read || read.controller !== controller) return;
        // The network slot must be free for reconnect, even if IndexedDB is
        // still reading. A late result may only fill the original empty view.
        let offlinePlaceholder: ConversationState | undefined;
        const generation = cacheReadGeneration;
        // Start the same authenticated route selection as the snapshot (when not already dialed by loadSnapshot).
        const preparing =
          canHydrateTail && !memoryTail && scope && state.connection === "connecting" && !isBrowserOffline()
            ? client.prepareRoute?.().catch((error: unknown) => ({ error }))
            : undefined;
        if (canHydrateTail && !memoryTail && scope) {
          await waitForCache(cache.getConversation(scope, agentId), CONVERSATION_CACHE_WAIT_MS, (cached) => {
            if (signal.aborted || externalSignal?.aborted || disposed || options.isCurrentCacheScope?.() === false)
              return;
            const activeScope = currentScope();
            if (!activeScope || cached.agentId !== agentId || cached.scope !== cacheScopeKey(activeScope)) return;
            const active = state.conversations[agentId];
            const owner = loading.get(agentId);
            const canFillOffline =
              !owner &&
              generation === cacheReadGeneration &&
              (state.connection === "reconnecting" || isBrowserOffline()) &&
              active?.status === "loading" &&
              active === offlinePlaceholder;
            if (owner !== read && !canFillOffline) return;
            if (active?.status === "ready" && !(forceTail && active.hasNewer)) return;
            set(
              {
                ...state,
                conversations: {
                  ...state.conversations,
                  [agentId]: hydrateCachedConversation(cached),
                },
              },
              { convIds: [agentId], treeChanged: false },
            );
          });
          if (signal.aborted) return;
        }
        if (read.prefetch) {
          await waitForInteractiveIdle(signal, 1_500, read);
          if (signal.aborted) return;
          if (read.prefetch && !canPrefetchConversation(prefetchIntent)) return read.cancel();
        }
        // Reconnect will refresh observed conversations when the Host is reachable again.
        if (
          !forceTail &&
          read.silent &&
          ((!read.foreground && state.connection === "reconnecting") || (isBrowserOffline() && isRemoteOrNonLoopback()))
        ) {
          const cur = state.conversations[agentId];
          if (cur?.status === "loading") offlinePlaceholder = cur;
          dirtyConversations.add(agentId);
          if (loading.get(agentId)?.controller === controller) loading.delete(agentId);
          return;
        }

        const releaseInteractive = !read.prefetch ? enterInteractiveTraffic() : null;

        let next: ConversationState;
        let hydratedAgent: Agent | undefined;
        try {
          if (preparing) {
            const failure = await preparing;
            if (signal.aborted) return;
            if (failure) throw failure.error;
          }
          let cur = state.conversations[agentId];
          const sinceSeq =
            aroundTurn === undefined &&
            cur?.status === "ready" &&
            !cur.hasNewer &&
            cur.seq !== undefined &&
            cur.seq > 0 &&
            !deltaDesyncedConversations.has(agentId)
              ? cur.seq
              : undefined;
          const conv = await client.conversation(agentId, {
            limit: initialTurnLimitForProfile(currentProfile),
            maxBytes: conversationPageBytesForProfile(currentProfile),
            compact: true,
            ...(read.prefetch ? { prefetch: true } : {}),
            ...(aroundTurn !== undefined ? { aroundTurn } : {}),
            ...(sinceSeq !== undefined ? { sinceSeq, incremental: true } : {}),
            signal,
            onDecodeIssues: recordDecodeIssues,
          });
          if (signal.aborted) return;
          if (requestedTurn !== undefined && !conv.turns.some((turn) => turn.index === requestedTurn)) {
            throw new HostRequestError(404, "turn_not_found", "The requested turn is no longer available");
          }
          resolveProfile();
          hydratedAgent = conv.agent;
          if (read.foreground && observedAgentIds?.includes(agentId)) {
            checkStreamGap(conv.seq);
            // An HTTP tail can keep advancing while SSE is still reconnecting.
            // Empty cursor advances alone must not keep the radio busy.
            if (
              state.connection !== "live" &&
              sinceSeq !== undefined &&
              conv.seq !== undefined &&
              conv.seq > sinceSeq &&
              !conv.unchanged &&
              (conv.items.length || conv.turns.length)
            ) {
              expediteTailRecovery();
            }
          }
          cur = state.conversations[agentId];
          // A foreground refresh can finish while the reader is still paging in either direction.
          const paging = { loadingOlder: loadingOlder.has(agentId), loadingNewer: loadingNewer.has(agentId) };
          if (conv.unchanged && cur?.status === "ready") {
            next = {
              ...(forceTail ? conversationTail(cur) : cur),
              cached: false,
              error: null,
              ...paging,
              hasNewer: cur.hasNewer ?? false,
              newestTurnIndex: cur.newestTurnIndex ?? cur.turns[cur.turns.length - 1]?.index ?? null,
              ...(conv.seq !== undefined ? { seq: conv.seq } : {}),
            };
            next = replayConversationEvents(next, updates, conv.seq);
          } else if (conv.incremental && cur?.status === "ready" && !cur.hasNewer) {
            const baseCur = forceTail ? conversationTail(cur) : cur;
            const { turns: mergedTurns, items } = mergeConversationDelta(baseCur, conv);
            next = {
              status: "ready",
              turns: mergedTurns,
              items,
              hasMore: baseCur.hasMore ?? false,
              oldestTurnIndex: baseCur.oldestTurnIndex ?? mergedTurns[0]?.index ?? null,
              hasNewer: false,
              newestTurnIndex: mergedTurns.at(-1)?.index ?? baseCur.newestTurnIndex ?? null,
              ...paging,
              seq: conv.seq ?? state.seq,
              cached: false,
              error: null,
            };
            next = replayConversationEvents(next, updates, conv.seq);
          } else {
            const prevItemById = cur?.status === "ready" ? new Map(cur.items.map((it) => [it.id, it])) : null;
            const freshTurns = [...conv.turns].sort((a, b) => a.index - b.index);
            let mergedTurns = freshTurns;
            let mergedItems = prevItemById
              ? conv.items.map((it) => mergeItem(prevItemById.get(it.id), it))
              : [...conv.items];
            let hasMore = conv.hasMore ?? false;
            let oldestTurnIndex = conv.oldestTurnIndex ?? freshTurns[0]?.index ?? null;
            const hasNewer = conv.hasNewer ?? false;
            const newestTurnIndex = conv.newestTurnIndex ?? freshTurns[freshTurns.length - 1]?.index ?? null;

            const freshFirstTurn = freshTurns[0];
            const curLastTurn = cur?.status === "ready" ? cur.turns.at(-1) : undefined;
            // Keep the already paginated prefix when the new tail overlaps or touches it.
            if (
              !forceTail &&
              aroundTurn === undefined &&
              !cur?.hasNewer &&
              cur?.status === "ready" &&
              curLastTurn &&
              freshFirstTurn
            ) {
              const freshOldest = freshFirstTurn.index;
              const curNewest = curLastTurn.index;
              const freshTurnIds = new Set(freshTurns.map((t) => t.id));
              const hasOverlapOrAdjacent =
                curNewest >= freshOldest - 1 || cur.turns.some((t) => freshTurnIds.has(t.id));
              if (hasOverlapOrAdjacent) {
                const olderTurns = cur.turns.filter((t) => t.index < freshOldest);
                if (olderTurns.length > 0) {
                  const olderTurnIds = new Set(olderTurns.map((t) => t.id));
                  const freshItemIds = new Set(conv.items.map((i) => i.id));
                  const olderItems = cur.items.filter((i) => olderTurnIds.has(i.turnId) && !freshItemIds.has(i.id));
                  mergedTurns = [...olderTurns, ...freshTurns];
                  mergedItems = [...olderItems, ...mergedItems];
                  hasMore = cur.hasMore ?? false;
                  oldestTurnIndex = cur.oldestTurnIndex ?? mergedTurns[0]?.index ?? null;
                }
              }
            }

            next = {
              status: "ready",
              turns: mergedTurns,
              items: sortItems(mergedItems, mergedTurns),
              hasMore,
              oldestTurnIndex,
              hasNewer,
              newestTurnIndex,
              ...paging,
              seq: conv.seq ?? state.seq,
              cached: false,
              error: null,
            };
            next = replayConversationEvents(next, updates, conv.seq);
          }
          if (
            read.coverThrough !== undefined &&
            conv.seq !== undefined &&
            conv.seq < read.coverThrough &&
            !next.hasNewer
          ) {
            // Replayed events may be newer still. Resume from the HTTP body
            // so the intervening changes skipped by the snapshot are included.
            next = { ...next, seq: conv.seq };
            dirtyConversations.add(agentId);
          } else {
            dirtyConversations.delete(agentId);
            clearCatchUpRetry(agentRetries, agentId);
            if (!conv.unchanged && !next.hasNewer) persistConversation(agentId, next);
          }
          deltaDesyncedConversations.delete(agentId);
          cancelDesyncTimer(agentId);
        } catch (err) {
          if (signal.aborted) return;
          if (err instanceof HostRequestError && (err.status === 401 || err.code.startsWith("host_identity_"))) {
            invalidate(err.message);
            return;
          }
          const latest = state.conversations[agentId];
          if (
            requestedTurn === undefined &&
            read.silent &&
            !read.prefetch &&
            !forceTail &&
            isTransientHostReadError(err)
          ) {
            const warm = latest?.status === "ready";
            const recovering =
              state.connection === "reconnecting" || (state.connection === "connecting" && isRemoteOrNonLoopback());
            const retry =
              (warm || (latest?.status === "loading" && isRemoteOrNonLoopback())) &&
              scheduleCatchUpRetry("agent", agentId, !warm);
            if (warm || recovering || retry) {
              if (latest?.status === "loading") offlinePlaceholder = latest;
              dirtyConversations.add(agentId);
              if (loading.get(agentId)?.controller === controller) loading.delete(agentId);
              return;
            }
          }
          clearCatchUpRetry(agentRetries, agentId);
          next =
            latest?.status === "ready"
              ? { ...latest, error: describe(err) }
              : { status: "error", turns: [], items: [], error: describe(err) };
        } finally {
          releaseInteractive?.();
        }
        if (loading.get(agentId)?.controller === controller) loading.delete(agentId);
        convLastAccess.set(agentId, Date.now());
        const { state: baseState, hydrated } = hydrateAgentIfMissing(state, hydratedAgent);
        set(
          { ...baseState, conversations: { ...baseState.conversations, [agentId]: next } },
          { convIds: [agentId], treeChanged: hydrated },
        );
        if (next.status === "ready" && !next.error) {
          if (!next.hasNewer) conversationReadAnchors.delete(agentId);
          else if (requestedTurn !== undefined) conversationReadAnchors.set(agentId, requestedTurn);
          if (dirtyConversations.has(agentId) && (observedAgentIds === null || observedAgentIds.includes(agentId))) {
            void loadConversation(agentId, { silent: true });
          }
        }
        evictColdConversations();
      })
      .finally(() => externalSignal?.removeEventListener("abort", cancel));
    loading.set(agentId, {
      controller,
      updates,
      done,
      silent,
      foreground,
      startedAt,
      forceTail,
      aroundTurn,
      prefetch: isSpeculativePrefetch,
      cancel,
    });
    externalSignal?.addEventListener("abort", cancel, { once: true });
    return done;
  }

  function discardOlderPrefetch(agentId: string) {
    const read = prefetchedOlder.get(agentId);
    if (!read) return;
    prefetchedOlder.delete(agentId);
    clearTimeout(read.expiryTimer);
    read.controller.abort();
  }

  function prefetchOlderTurns(agentId: string) {
    const conv = state.conversations[agentId];
    if (!canPrefetchConversation() || !conv?.hasMore || conv.oldestTurnIndex == null || loadingOlder.has(agentId))
      return;
    const before = conv.oldestTurnIndex;
    const previous = prefetchedOlder.get(agentId);
    if (previous?.before === before && previous.expires > Date.now()) return;
    discardOlderPrefetch(agentId);
    // Each page can retain a multi-MiB response even after its promise settles.
    if (prefetchedOlder.size >= MAX_OLDER_TURN_PREFETCHES) {
      const oldest = prefetchedOlder.keys().next().value;
      if (oldest !== undefined) discardOlderPrefetch(oldest);
    }
    const controller = new AbortController();
    const priority: { wakePrefetch?: () => void } = {};
    const response = waitForInteractiveIdle(controller.signal, 1_500, priority).then(() => {
      if (controller.signal.aborted || (prefetchedOlder.has(agentId) && !canPrefetchConversation())) {
        throw new DOMException("Aborted", "AbortError");
      }
      return client.conversation(agentId, {
        beforeTurn: before,
        limit: adjacentTurnLimitForProfile(currentProfile),
        maxBytes: conversationPageBytesForProfile(currentProfile, "adjacent"),
        compact: true,
        signal: controller.signal,
        onDecodeIssues: recordDecodeIssues,
      });
    });
    const expiryTimer = setTimeout(() => discardOlderPrefetch(agentId), OLDER_PREFETCH_TTL_MS);
    (expiryTimer as unknown as { unref?: () => void }).unref?.();
    const read: OlderPage = {
      ...priority,
      before,
      expires: Date.now() + OLDER_PREFETCH_TTL_MS,
      expiryTimer,
      controller,
      response,
    };
    prefetchedOlder.set(agentId, read);
    void response.then(
      (page) => {
        if (prefetchedOlder.get(agentId) === read) read.settled = page;
      },
      (err: unknown) => {
        if (prefetchedOlder.get(agentId) !== read) return;
        discardOlderPrefetch(agentId);
        if (err instanceof HostRequestError && (err.status === 401 || err.code.startsWith("host_identity_"))) {
          invalidate(err.message);
        }
      },
    );
  }

  function loadAdjacentTurns(agentId: string, older: boolean): Promise<void> {
    const reads = older ? loadingOlder : loadingNewer;
    const existing = reads.get(agentId);
    if (existing) return existing.done;
    const current = state.conversations[agentId];
    const cursor = older ? current?.oldestTurnIndex : current?.newestTurnIndex;
    if (current?.status !== "ready" || cursor == null || !(older ? current.hasMore : current.hasNewer)) {
      return Promise.resolve();
    }
    convLastAccess.set(agentId, Date.now());
    const prefetch = older ? prefetchedOlder.get(agentId) : undefined;
    const usable = prefetch?.before === cursor && prefetch.expires > Date.now() ? prefetch : undefined;
    if (usable) {
      prefetchedOlder.delete(agentId);
      clearTimeout(usable.expiryTimer);
      usable.wakePrefetch?.();
    } else if (older) discardOlderPrefetch(agentId);
    const flag = older ? "loadingOlder" : "loadingNewer";
    const commitPage = (
      page: Awaited<ReturnType<HostClient["conversation"]>>,
      updates?: ReadonlyMap<string, ConversationEvent[]>,
    ) => {
      const latest = state.conversations[agentId];
      if (latest?.status !== "ready" || (older ? latest.oldestTurnIndex : latest.newestTurnIndex) !== cursor) return;
      const seenTurns = new Set(latest.turns.map((turn) => turn.id));
      const addedTurns = page.turns.filter((turn) => !seenTurns.has(turn.id)).sort((a, b) => a.index - b.index);
      const turns = older ? [...addedTurns, ...latest.turns] : [...latest.turns, ...addedTurns];
      const seenItems = new Set(latest.items.map((item) => item.id));
      const addedItems = page.items.filter((item) => !seenItems.has(item.id));
      const items = sortItems(older ? [...addedItems, ...latest.items] : [...latest.items, ...addedItems], turns);
      const merged: ConversationState = {
        ...latest,
        turns,
        items,
        [flag]: false,
        ...(older
          ? { hasMore: page.hasMore ?? false, oldestTurnIndex: page.oldestTurnIndex ?? turns[0]?.index ?? null }
          : {
              hasNewer: page.hasNewer ?? false,
              newestTurnIndex: page.newestTurnIndex ?? turns.at(-1)?.index ?? null,
            }),
        ...(!older && page.seq !== undefined ? { seq: Math.max(latest.seq ?? 0, page.seq) } : {}),
      };
      const replayed = updates ? replayConversationEvents(merged, updates, page.seq) : merged;
      const updated = trimPagedConversation(agentId, replayed, older, addedTurns.length);
      if (!older && !updated.hasNewer) {
        conversationReadAnchors.delete(agentId);
        persistConversation(agentId, updated);
        dirtyConversations.delete(agentId);
        deltaDesyncedConversations.delete(agentId);
        cancelDesyncTimer(agentId);
      }
      const { state: baseState, hydrated } = hydrateAgentIfMissing(state, page.agent);
      set(
        { ...baseState, conversations: { ...baseState.conversations, [agentId]: updated } },
        { convIds: [agentId], treeChanged: hydrated },
      );
    };
    // Consume an already-settled background prefetch synchronously in one render without flashing loadingOlder.
    if (usable?.settled) {
      commitPage(usable.settled);
      return Promise.resolve();
    }
    const controller = usable?.controller ?? new AbortController();
    const { signal } = controller;
    const updates = new Map<string, ConversationEvent[]>();
    const done = Promise.resolve().then(async () => {
      if (signal.aborted) return;
      try {
        const page = await (usable?.response ??
          client.conversation(agentId, {
            ...(older ? { beforeTurn: cursor } : { afterTurn: cursor }),
            limit: adjacentTurnLimitForProfile(currentProfile),
            maxBytes: conversationPageBytesForProfile(currentProfile, "adjacent"),
            compact: true,
            signal,
            onDecodeIssues: recordDecodeIssues,
          }));
        if (signal.aborted) return;
        commitPage(page, updates);
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof HostRequestError && (err.status === 401 || err.code.startsWith("host_identity_"))) {
          invalidate(err.message);
          return;
        }
        throw err;
      } finally {
        if (reads.get(agentId)?.controller === controller) {
          reads.delete(agentId);
          const latest = state.conversations[agentId];
          if (latest?.status === "ready" && latest[flag]) {
            set(
              { ...state, conversations: { ...state.conversations, [agentId]: { ...latest, [flag]: false } } },
              { convIds: [agentId], treeChanged: false },
            );
          }
        }
      }
    });
    reads.set(agentId, { controller, updates, done });
    set(
      { ...state, conversations: { ...state.conversations, [agentId]: { ...current, [flag]: true } } },
      { convIds: [agentId], treeChanged: false },
    );
    return done;
  }

  const lastWarmByAgent = new Map<string, { key: string; at: number }>();
  const WARM_THROTTLE_MS = 30_000;
  function warmAgent(agentId: string): void {
    if (disposed || state.connection !== "live" || currentProfile === "constrained") return;
    const ag = state.agents.find((a) => a.id === agentId);
    const key = `${ag?.executor ?? ""}\0${ag?.nativeRef?.nativeId ?? ""}`;
    const now = Date.now();
    const prev = lastWarmByAgent.get(agentId);
    if (prev && prev.key === key && now - prev.at < WARM_THROTTLE_MS) return;
    if (lastWarmByAgent.size > 64) lastWarmByAgent.clear();
    lastWarmByAgent.set(agentId, { key, at: now });
    void client.warmAgent?.(agentId);
  }

  async function loadConversationItem(agentId: string, itemId: string, signal?: AbortSignal): Promise<Item | null> {
    if (disposed || signal?.aborted || state.connection === "unauthorized") return null;
    const existing = state.conversations[agentId]?.items.findLast((it) => it.id === itemId);
    if (existing && !(existing.kind === "tool_call" && existing.detailOmitted)) return existing;
    const fetchItem = client.conversationItem;
    if (!fetchItem) return existing ?? null;
    const key = `${JSON.stringify(agentId)}:${itemId}`;
    try {
      return await itemReads.read(
        key,
        async (shared) => {
          let expected = existing;
          for (let attempt = 0; ; attempt++) {
            const full = await fetchItem(agentId, itemId, shared);
            if (shared.aborted || disposed || full.agentId !== agentId || full.id !== itemId) return null;
            const conv = state.conversations[agentId];
            if (conv?.status !== "ready") return full;
            const idx = conv.items.findLastIndex((it) => it.id === itemId);
            const current = conv.items[idx];
            if (!current) return null;
            if (current !== expected) {
              // A newer streamed result wins. A replacement preview still needs detail for the open row.
              if (attempt > 0 || current.kind !== "tool_call" || !current.detailOmitted) return current;
              expected = current;
              continue;
            }
            const items = conv.items.slice();
            items[idx] = full;
            set(
              { ...state, conversations: { ...state.conversations, [agentId]: { ...conv, items } } },
              { convIds: [agentId], treeChanged: false },
            );
            return full;
          }
        },
        signal ? { signal } : {},
      );
    } catch (err) {
      if (signal?.aborted || disposed || (err instanceof Error && err.name === "AbortError")) return null;
      if (err instanceof HostRequestError && (err.status === 401 || err.code.startsWith("host_identity_"))) {
        invalidate(err.message);
        return null;
      }
      throw err;
    }
  }

  function loadConversationAroundTurn(agentId: string, turnIndex: number, signal?: AbortSignal): Promise<void> {
    const cur = state.conversations[agentId];
    if (cur?.status === "ready" && cur.turns.some((turn) => turn.index === turnIndex)) return Promise.resolve();
    return loadConversation(agentId, { aroundTurn: turnIndex, ...(signal ? { signal } : {}) });
  }

  function returnToLatestTurns(agentId: string): Promise<void> {
    conversationReadAnchors.delete(agentId);
    return loadConversation(agentId, { forceTail: true });
  }

  // These local reads can outlive the HTTP page or a same-scope snapshot.
  // New reads, cancellation and scope purges invalidate the previous owner.
  function hydrateCompanionDetails(companionId: string, scope: CacheScope, draftOnly = false) {
    const read = { draftChanged: false };
    companionDetailReads.set(companionId, read);
    const hydrate = async <T>(value: T | Promise<T | null> | null | undefined, project: (v: T) => HostState) => {
      const cached = await value;
      const active = currentScope();
      if (
        !cached ||
        disposed ||
        companionDetailReads.get(companionId) !== read ||
        !active ||
        options.isCurrentCacheScope?.() === false ||
        cacheScopeKey(active) !== cacheScopeKey(scope)
      )
        return;
      const next = project(cached);
      if (next !== state) set(next, { companionIds: [companionId], treeChanged: false });
    };
    void Promise.allSettled([
      !state.companionDrafts?.[companionId] &&
        hydrate(
          cache.peekCompanionDraft?.(scope, companionId) ?? cache.getCompanionDraft?.(scope, companionId),
          (draft) =>
            read.draftChanged || state.companionDrafts?.[companionId]
              ? state
              : { ...state, companionDrafts: { ...state.companionDrafts, [companionId]: draft } },
        ),
      !draftOnly &&
        !state.companionMatters?.[companionId] &&
        hydrate(
          cache.peekCompanionMatters?.(scope, companionId) ?? cache.getCompanionMatters?.(scope, companionId),
          (data) =>
            state.companionMatters?.[companionId]
              ? state
              : { ...state, companionMatters: { ...state.companionMatters, [companionId]: data.matters } },
        ),
      !draftOnly &&
        !state.companionHotMemory?.[companionId] &&
        hydrate(
          cache.peekCompanionHotMemory?.(scope, companionId) ?? cache.getCompanionHotMemory?.(scope, companionId),
          (memory) =>
            state.companionHotMemory?.[companionId]
              ? state
              : { ...state, companionHotMemory: { ...state.companionHotMemory, [companionId]: memory } },
        ),
    ]).then(() => {
      if (companionDetailReads.get(companionId) === read) companionDetailReads.delete(companionId);
    });
  }

  function loadCompanionMessages(
    companionId: string,
    loadOptions?: {
      silent?: boolean;
      forceTail?: boolean;
      matterId?: string | null;
      limit?: number;
      warmTail?: boolean;
    },
  ): Promise<void> {
    const forceTail = loadOptions?.forceTail ?? false;
    const matterId = loadOptions?.matterId;
    const limit = loadOptions?.limit ?? 50;
    if (!forceTail) {
      const pending = companionLoading.get(companionId);
      if (pending) return pending.done;
    } else {
      cancelCompanionReads(companionId);
    }
    const silent = loadOptions?.silent ?? false;
    const controller = new AbortController();
    const { signal } = controller;
    const scope = currentScope();

    const hydrateTail = (cached: CachedCompanionMessagesRecord) => {
      const active = currentScope();
      if (
        signal.aborted ||
        disposed ||
        !active ||
        options.isCurrentCacheScope?.() === false ||
        cached.companionId !== companionId ||
        cached.scope !== cacheScopeKey(active) ||
        state.companionConversations?.[companionId]?.status === "ready"
      )
        return;
      set(
        {
          ...state,
          companionConversations: {
            ...(state.companionConversations ?? {}),
            [companionId]: {
              status: "ready",
              messages: cached.messages,
              hasMore: cached.hasMore,
              hasNewer: false,
              oldestSeq: cached.oldestSeq,
              newestSeq: cached.newestSeq,
              loadingOlder: false,
              loadingNewer: false,
              cached: true,
              error: null,
              ...(cached.hostSeq !== undefined ? { seq: cached.hostSeq } : {}),
              ...(matterId !== undefined ? { matterId } : {}),
            },
          },
        },
        { companionIds: [companionId], treeChanged: false },
      );
    };
    if (!forceTail && state.companionConversations?.[companionId]?.status !== "ready") {
      const memCached = scope ? cache.peekCompanionMessages?.(scope, companionId) : null;
      if (memCached) {
        hydrateTail(memCached);
      } else if (!silent) {
        set(
          {
            ...state,
            companionConversations: {
              ...(state.companionConversations ?? {}),
              [companionId]: {
                status: "loading",
                messages: [],
                hasMore: false,
                hasNewer: false,
                oldestSeq: null,
                newestSeq: null,
                loadingOlder: false,
                loadingNewer: false,
                cached: false,
                error: null,
                ...(matterId !== undefined ? { matterId } : {}),
              },
            },
          },
          { companionIds: [companionId], treeChanged: false },
        );
      }
    }

    const done = Promise.resolve().then(async () => {
      if (signal.aborted) return;
      const curScope = currentScope();
      const getCurCompanionConv = () => state.companionConversations?.[companionId];
      if (curScope && !loadOptions?.warmTail) {
        hydrateCompanionDetails(companionId, curScope);
        if (!forceTail && getCurCompanionConv()?.status !== "ready" && cache.getCompanionMessages) {
          await waitForCache(
            cache.getCompanionMessages(curScope, companionId),
            CONVERSATION_CACHE_WAIT_MS,
            (cached) => {
              if (companionLoading.get(companionId)?.controller === controller) hydrateTail(cached);
            },
          );
          if (signal.aborted) return;
        }
      }

      if (
        !forceTail &&
        state.companionConversations?.[companionId]?.status === "ready" &&
        !state.companionConversations?.[companionId]?.hasNewer &&
        ((!loadOptions?.warmTail && state.connection === "reconnecting") || isBrowserOffline())
      ) {
        dirtyCompanionConversations.add(companionId);
        if (companionLoading.get(companionId)?.controller === controller) companionLoading.delete(companionId);
        return;
      }

      const window = getCurCompanionConv();
      if (
        !forceTail &&
        dirtyCompanionConversations.has(companionId) &&
        window?.status === "ready" &&
        (window.matterId ?? null) === (matterId ?? null) &&
        window.oldestSeq !== null &&
        (window.hasNewer || companionScrollAnchors.has(companionId))
      ) {
        try {
          await resyncCompanionAnchoredWindow(companionId, window, signal);
        } finally {
          if (companionLoading.get(companionId)?.controller === controller) companionLoading.delete(companionId);
        }
        return;
      }

      if (!client.companion) {
        if (companionLoading.get(companionId)?.controller === controller) companionLoading.delete(companionId);
        return;
      }

      let next: CompanionConversationState;
      try {
        const curBefore = state.companionConversations?.[companionId];
        const companionSinceSeq =
          !forceTail &&
          curBefore?.status === "ready" &&
          !curBefore.hasNewer &&
          typeof curBefore.seq === "number" &&
          curBefore.seq > 0 &&
          (curBefore.matterId ?? null) === (matterId ?? null)
            ? curBefore.seq
            : undefined;
        const page = await client.companion.messages(companionId, {
          limit,
          ...(matterId ? { matterId } : {}),
          ...(companionSinceSeq !== undefined ? { sinceSeq: companionSinceSeq, incremental: true } : {}),
          signal,
        });
        if (signal.aborted) return;
        const read = companionLoading.get(companionId);
        if (read?.controller !== controller) return;
        if (loadOptions?.warmTail && companionObserved(companionId)) {
          checkStreamGap(page.seq);
          if (
            state.connection !== "live" &&
            companionSinceSeq !== undefined &&
            page.seq !== undefined &&
            page.seq > companionSinceSeq &&
            !page.unchanged &&
            page.messages.length
          ) {
            expediteTailRecovery();
          }
        }
        const cur = state.companionConversations?.[companionId];
        if (page.unchanged && cur?.status === "ready") {
          next = {
            ...cur,
            cached: false,
            error: null,
            loadingOlder: false,
            loadingNewer: false,
            seq: page.seq ?? cur.seq ?? state.seq,
          };
        } else if (page.incremental && cur?.status === "ready" && !cur.hasNewer && !forceTail) {
          const removedIds = new Set(page.removedMessageIds ?? []);
          const base = removedIds.size > 0 ? cur.messages.filter((m) => !removedIds.has(m.messageId)) : cur.messages;
          const merged = upsertSortedCompanionMessages(base, page.messages);
          next = {
            ...cur,
            status: "ready",
            messages: merged,
            oldestSeq: merged[0]?.seq ?? cur.oldestSeq,
            newestSeq: merged.at(-1)?.seq ?? cur.newestSeq,
            loadingOlder: false,
            loadingNewer: false,
            cached: false,
            error: null,
            seq: page.seq ?? state.seq,
            ...(matterId !== undefined ? { matterId } : {}),
          };
        } else {
          const freshMessages = [...page.messages].sort((a, b) => a.seq - b.seq);
          let merged = freshMessages;
          let hasMore = page.hasMore;
          let oldestSeq = page.oldestSeq ?? freshMessages[0]?.seq ?? null;

          const freshFirstMsg = freshMessages[0];
          const curLastMsg = cur?.status === "ready" ? cur.messages.at(-1) : undefined;
          if (!forceTail && cur?.status === "ready" && !cur.hasNewer && curLastMsg && freshFirstMsg) {
            const freshOldest = freshFirstMsg.seq;
            const curNewest = curLastMsg.seq;
            if (curNewest >= freshOldest - 1) {
              const older = cur.messages.filter((m) => m.seq < freshOldest);
              if (older.length > 0) {
                merged = upsertSortedCompanionMessages(older, freshMessages);
                hasMore = cur.hasMore;
                oldestSeq = cur.oldestSeq ?? merged[0]?.seq ?? null;
              }
            }
          }

          next = {
            status: "ready",
            messages: merged,
            hasMore,
            hasNewer: page.hasNewer,
            oldestSeq,
            newestSeq: page.newestSeq ?? merged.at(-1)?.seq ?? null,
            loadingOlder: false,
            loadingNewer: false,
            cached: false,
            error: null,
            seq: page.seq ?? state.seq,
            ...(matterId !== undefined ? { matterId } : {}),
          };
        }
        for (const event of read.updates) next = projectCompanionMessage(next, event);
        clearCatchUpRetry(companionRetries, companionId);
        if (
          read.coverThrough !== undefined &&
          page.seq !== undefined &&
          page.seq < read.coverThrough &&
          !next.hasNewer
        ) {
          // Keep newer live messages visible while filling the interval the snapshot skipped.
          next = { ...next, seq: page.seq };
          dirtyCompanionConversations.add(companionId);
          if (companionObserved(companionId)) pendingCompanionRecovery.add(companionId);
        } else {
          dirtyCompanionConversations.delete(companionId);
          if (!page.unchanged && !next.hasNewer) persistCompanionMessagesSnapshot(companionId, next);
        }
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof HostRequestError && (err.status === 401 || err.code.startsWith("host_identity_"))) {
          invalidate(err.message);
          return;
        }
        const latest = state.companionConversations?.[companionId];
        // Startup can race the first stream. Keep a pending reader or a matching
        // window eligible for catch-up on reconnect or the next observation.
        const connecting = state.connection === "connecting" || state.connection === "reconnecting";
        const warm = latest?.status === "ready";
        const transient =
          !forceTail && isTransientHostReadError(err) && (!latest || (latest.matterId ?? null) === (matterId ?? null));
        const retry =
          transient &&
          isRemoteOrNonLoopback() &&
          (warm || !latest || latest.status === "loading") &&
          scheduleCatchUpRetry("companion", companionId, !warm);
        const deferRefresh = transient && (warm || retry || (connecting && (!latest || latest.status === "loading")));
        if (deferRefresh) dirtyCompanionConversations.add(companionId);
        else clearCatchUpRetry(companionRetries, companionId);
        if ((deferRefresh && latest) || (silent && latest?.status === "ready")) {
          if (companionLoading.get(companionId)?.controller === controller) companionLoading.delete(companionId);
          return;
        }
        next =
          latest?.status === "ready"
            ? { ...latest, error: describe(err) }
            : {
                status: deferRefresh ? "loading" : "error",
                messages: [],
                hasMore: false,
                hasNewer: false,
                oldestSeq: null,
                newestSeq: null,
                loadingOlder: false,
                loadingNewer: false,
                cached: false,
                error: deferRefresh ? null : describe(err),
                ...(matterId !== undefined ? { matterId } : {}),
              };
      }
      if (companionLoading.get(companionId)?.controller === controller) companionLoading.delete(companionId);
      const prevOutboxList = state.companionOutbox?.[companionId];
      const { kept: keptOutbox, prunedIds } =
        next.status === "ready"
          ? pruneCompanionOutboxForMessages(prevOutboxList, next.messages)
          : { kept: prevOutboxList ?? [], prunedIds: [] };
      const nextCompanionOutbox =
        prunedIds.length > 0
          ? keptOutbox.length > 0
            ? { ...(state.companionOutbox ?? {}), [companionId]: keptOutbox }
            : omitKey(state.companionOutbox, companionId)
          : state.companionOutbox;
      set(
        {
          ...state,
          companionConversations: { ...(state.companionConversations ?? {}), [companionId]: next },
          ...(nextCompanionOutbox !== state.companionOutbox ? { companionOutbox: nextCompanionOutbox } : {}),
        },
        { companionIds: [companionId], treeChanged: false },
      );
      if (
        next.status === "ready" &&
        !next.error &&
        pendingCompanionRecovery.has(companionId) &&
        !companionRecovery.has(companionId)
      ) {
        revalidateObservedCompanionMessages();
      }
      if (curScope && cache.deleteCompanionOutboxItem && next.status === "ready") {
        const idsToDelete = new Set<string>(prunedIds);
        const peekedOutbox = cache.peekCompanionOutbox?.(curScope, companionId);
        if (peekedOutbox && peekedOutbox.length > 0) {
          const pendingIds = new Set(peekedOutbox.map((item) => item.commandId));
          for (const msg of next.messages) {
            if (msg.clientCommandId && pendingIds.has(msg.clientCommandId)) idsToDelete.add(msg.clientCommandId);
          }
        }
        if (idsToDelete.size > 0) {
          void Promise.all(
            [...idsToDelete].map((cid) => cache.deleteCompanionOutboxItem?.(curScope, cid).catch(() => {})),
          );
        }
      }
    });
    companionLoading.set(companionId, { controller, done, updates: [] });
    return done;
  }

  function loadOlderCompanionMessages(companionId: string, limit = 50): Promise<void> {
    const existing = companionLoadingOlder.get(companionId);
    if (existing) return existing.done;
    const cur = state.companionConversations?.[companionId];
    const companionClient = client.companion;
    if (!cur || cur.status !== "ready" || !cur.hasMore || cur.oldestSeq == null || !companionClient) {
      return Promise.resolve();
    }
    const controller = new AbortController();
    const beforeSeq = cur.oldestSeq;
    set(
      {
        ...state,
        companionConversations: {
          ...(state.companionConversations ?? {}),
          [companionId]: { ...cur, loadingOlder: true },
        },
      },
      { companionIds: [companionId], treeChanged: false },
    );
    const done = (async () => {
      try {
        const older = await companionClient.messages(companionId, {
          beforeSeq,
          limit,
          ...(cur.matterId ? { matterId: cur.matterId } : {}),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const latest = state.companionConversations?.[companionId];
        if (!latest || latest.status !== "ready") return;
        const merged = upsertSortedCompanionMessages(older.messages, latest.messages);
        const updated: CompanionConversationState = {
          ...latest,
          messages: merged,
          hasMore: older.hasMore,
          oldestSeq: older.oldestSeq ?? merged[0]?.seq ?? null,
          newestSeq: latest.newestSeq ?? merged.at(-1)?.seq ?? null,
          loadingOlder: false,
        };
        set(
          { ...state, companionConversations: { ...(state.companionConversations ?? {}), [companionId]: updated } },
          { companionIds: [companionId], treeChanged: false },
        );
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof HostRequestError && (err.status === 401 || err.code.startsWith("host_identity_"))) {
          invalidate(err.message);
          return;
        }
        const latest = state.companionConversations?.[companionId];
        if (latest?.status === "ready") {
          set(
            {
              ...state,
              companionConversations: {
                ...(state.companionConversations ?? {}),
                [companionId]: { ...latest, loadingOlder: false },
              },
            },
            { companionIds: [companionId], treeChanged: false },
          );
        }
      } finally {
        if (companionLoadingOlder.get(companionId)?.controller === controller)
          companionLoadingOlder.delete(companionId);
      }
    })();
    companionLoadingOlder.set(companionId, { controller, done });
    return done;
  }

  function loadNewerCompanionMessages(companionId: string, limit = 50): Promise<void> {
    const existing = companionLoadingNewer.get(companionId);
    if (existing) return existing.done;
    const cur = state.companionConversations?.[companionId];
    const companionClient = client.companion;
    if (!cur || cur.status !== "ready" || !cur.hasNewer || cur.newestSeq == null || !companionClient) {
      return Promise.resolve();
    }
    const controller = new AbortController();
    const afterSeq = cur.newestSeq;
    set(
      {
        ...state,
        companionConversations: {
          ...(state.companionConversations ?? {}),
          [companionId]: { ...cur, loadingNewer: true },
        },
      },
      { companionIds: [companionId], treeChanged: false },
    );
    const done = (async () => {
      try {
        const newer = await companionClient.messages(companionId, {
          afterSeq,
          limit,
          ...(cur.matterId ? { matterId: cur.matterId } : {}),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const latest = state.companionConversations?.[companionId];
        if (!latest || latest.status !== "ready") return;
        const merged = upsertSortedCompanionMessages(latest.messages, newer.messages);
        const updated: CompanionConversationState = {
          ...latest,
          messages: merged,
          hasNewer: newer.hasNewer,
          oldestSeq: latest.oldestSeq ?? merged[0]?.seq ?? null,
          newestSeq: newer.newestSeq ?? merged.at(-1)?.seq ?? null,
          loadingNewer: false,
        };
        if (!updated.hasNewer) persistCompanionMessagesSnapshot(companionId, updated);
        set(
          { ...state, companionConversations: { ...(state.companionConversations ?? {}), [companionId]: updated } },
          { companionIds: [companionId], treeChanged: false },
        );
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof HostRequestError && (err.status === 401 || err.code.startsWith("host_identity_"))) {
          invalidate(err.message);
          return;
        }
        const latest = state.companionConversations?.[companionId];
        if (latest?.status === "ready") {
          set(
            {
              ...state,
              companionConversations: {
                ...(state.companionConversations ?? {}),
                [companionId]: { ...latest, loadingNewer: false },
              },
            },
            { companionIds: [companionId], treeChanged: false },
          );
        }
      } finally {
        if (companionLoadingNewer.get(companionId)?.controller === controller)
          companionLoadingNewer.delete(companionId);
      }
    })();
    companionLoadingNewer.set(companionId, { controller, done });
    return done;
  }

  // Cancelling the fetch also removes the owner's finally handler from the read map.
  // Clear its UI flags here while retaining the visible history window and anchor.
  function idlePages<T extends { loadingOlder?: boolean; loadingNewer?: boolean }>(
    rows: Record<string, T>,
  ): Record<string, T> {
    let result = rows;
    for (const [id, row] of Object.entries(rows)) {
      if (!row.loadingOlder && !row.loadingNewer) continue;
      if (result === rows) result = { ...rows };
      result[id] = { ...row, loadingOlder: false, loadingNewer: false };
    }
    return result;
  }

  function stopInternal(preserveCache: boolean) {
    // Detached offline cache callbacks no longer have a network controller to cancel.
    cacheReadGeneration++;
    resetAllCatchUpRetries();
    cancelDeferredReads();
    abort?.abort();
    abort = null;
    resetStream();
    if (!preserveCache) {
      deferredDisconnect = false;
      graceTracker.dispose();
    }
    optimisticOverlays.clear();
    clearAllDesyncTimers();
    clearChangesReloadTimers();
    detachConnectionMonitors();
    cancelDeltaFlush();
    deltaBuffer = [];
    flushPendingConvPersists();
    flushPendingTreePersist();
    clearPendingPublish();
    for (const [id, read] of loading) {
      if (read.prefetch) read.cancel();
      else dirtyConversations.add(id);
    }
    for (const id of companionLoading.keys()) dirtyCompanionConversations.add(id);
    const conversations = idlePages(state.conversations);
    const companionConversations = state.companionConversations && idlePages(state.companionConversations);
    cancelConversationReads();
    cancelCompanionReads();
    const changesByWorkspace = cancelChangesReads();
    settleAttemptWaiters();
    const paused = {
      ...state,
      conversations,
      ...(companionConversations ? { companionConversations } : {}),
      changesByWorkspace,
    };
    if (preserveCache) {
      set(
        state.connection === "live"
          ? { ...paused, connection: "reconnecting", silentReconnectGrace: true, disconnectNoticeVisible: false }
          : paused,
      );
      return;
    }
    files.clear();
    resources.clear();
    if (state.connection === "live" || Object.keys(state.changesByWorkspace).length > 0) {
      set({
        ...paused,
        connection: "reconnecting",
        changesByWorkspace: {},
        silentReconnectGrace: false,
        disconnectNoticeVisible: false,
      });
    } else set(paused);
  }

  function stop() {
    stopInternal(false);
  }

  function suspend() {
    stopInternal(true);
  }

  function startInternal(startOptions?: { resumeFromSeq?: boolean }) {
    if (abort || disposed) return;
    const controller = new AbortController();
    abort = controller;
    attachConnectionMonitors();
    if (deferredDisconnect) markDisconnected();
    if (startOptions?.resumeFromSeq) {
      if (state.connection !== "connecting" && !state.connectionError) {
        set({
          ...state,
          connection: "connecting",
          connectionError: null,
          silentReconnectGrace: true,
          disconnectNoticeVisible: false,
        });
      }
    } else if (state.connection !== "connecting") {
      set({ ...state, connection: "connecting", connectionError: null });
    }
    void run(controller.signal, startOptions).finally(() => {
      if (abort !== controller) return;
      abort = null;
      settleAttemptWaiters();
    });
  }

  function trackQuestionAnswer({ agentId, requestId, answer }: CommandInput<"agent.answer">) {
    if (answer.kind !== "question") return null;
    const scope = currentScope();
    const original = state.conversations[agentId]?.items.findLast(
      (it) => it.kind === "question" && it.requestId === requestId && it.status === "pending",
    );
    if (!scope || original?.kind !== "question") return null;
    const resolved = projectQuestionAnswer(original, answer.answers);
    const controller = new AbortController();

    // Match the item as well as the native request ID, which can be reused by a later session.
    const pending = () => {
      const active = currentScope();
      if (controller.signal.aborted || disposed || state.connection === "unauthorized") return;
      if (!active || cacheScopeKey(active) !== cacheScopeKey(scope)) return;
      const conv = state.conversations[agentId];
      if (conv?.status !== "ready") return;
      const index = conv.items.findLastIndex((item) => item.id === original.id);
      const current = conv.items[index];
      if (current?.kind === "question" && current.requestId === requestId && current.status === "pending")
        return { conv, index };
    };
    const settle = (item: ItemOf<"question">) => {
      const match = pending();
      if (!match) return;
      // Keep both cursors intact. The Host's terminal event still wins when it arrives.
      const { conv, index } = match;
      const items = conv.items.slice();
      items[index] = item;
      const preview = state.pendingPreviews?.[agentId];
      const clearPreview = preview?.kind === "question" && preview.requestId === requestId;
      set(
        {
          ...state,
          conversations: { ...state.conversations, [agentId]: { ...conv, items } },
          ...(clearPreview ? { pendingPreviews: omitKey(state.pendingPreviews, agentId) } : {}),
        },
        { treeChanged: clearPreview, convIds: [agentId] },
      );
    };

    // A stalled write or request_closed can race an answer from another device. Only a terminal
    // Host item can settle that race. Never infer which answer won or replay the write.
    let checking = false;
    const recheck = async () => {
      if (checking || !client.conversationItem || state.connection !== "live" || !pending()) return;
      checking = true;
      const item = await client.conversationItem(agentId, original.id, controller.signal).catch(() => null);
      checking = false;
      if (
        item?.kind === "question" &&
        item.id === original.id &&
        item.agentId === agentId &&
        item.requestId === requestId &&
        item.status !== "pending"
      ) {
        settle(item);
      }
    };
    const timer = setTimeout(recheck, QUESTION_RECHECK_MS);
    return {
      finish(receipt: Receipt | undefined) {
        clearTimeout(timer);
        if (receipt?.error?.code === "request_closed") {
          void recheck();
          return;
        }
        if (receipt?.status === "accepted") settle(resolved);
        controller.abort();
      },
    };
  }

  async function reconcileNotRunningAgent(agentId: string): Promise<void> {
    if (disposed || state.connection === "unauthorized") return;
    try {
      let fresh: Agent | undefined;
      if (client.agentById) {
        fresh = await client.agentById(agentId);
      } else {
        const snap = await client.snapshot();
        fresh = snap.agents.find((a) => a.id === agentId);
      }
      if (!disposed && fresh) {
        const idx = state.agents.findIndex((a) => a.id === fresh.id);
        const agents = idx >= 0 ? state.agents.map((a, i) => (i === idx ? fresh : a)) : [...state.agents, fresh];
        set({ ...state, agents }, { treeChanged: true });
      }
    } catch {
      // Best-effort agent state refresh; still attempt conversation resync below.
    }
    if (!disposed && state.conversations[agentId]) {
      dirtyConversations.add(agentId);
      await loadConversation(agentId, { silent: true, forceTail: true });
    }
  }

  async function ensureDeferredSnapshot(signal?: AbortSignal, revalidate = false): Promise<void> {
    if (disposed || !client.snapshotDeferred || state.connection === "unauthorized" || signal?.aborted) return;
    if (!revalidate && state.deferredSlicesHydrated === true) return;
    cancelDeferredIdleHydration();
    const request = deferredRequest;
    const hydrate = async (readSignal: AbortSignal) => {
      // Only a write to these slices supersedes a read. Unrelated cursor advances,
      // text streaming and usage events must never cause repeated full downloads.
      for (let attempt = 0; attempt < 2; attempt++) {
        const baseline = deferredMutationSeq;
        let watermark: number | undefined;
        const slices = await client.snapshotDeferred?.(readSignal, {
          onSeq: (seq) => {
            watermark = seq;
          },
          ...(state.host ? { expectedHost: state.host } : {}),
        });
        if (!slices || disposed || readSignal?.aborted || request !== deferredRequest) return;
        if (watermark !== undefined ? watermark < deferredMutationSeq : baseline !== deferredMutationSeq) {
          if (watermark !== undefined) continue;
          // No comparable server cursor. Keep the live projection and coalesce an idle retry.
          scheduleDeferredIdleHydration(true);
          return;
        }
        set(
          {
            ...state,
            ...slices,
            accountPools: slices.accountPools ?? state.accountPools ?? [],
            deferredSlicesHydrated: true,
          },
          { treeChanged: true },
        );
        return;
      }
    };
    try {
      await deferredReads.read("slices", hydrate, signal ? { signal } : {});
    } catch (error) {
      if (request !== deferredRequest || signal?.aborted) return;
      if (error instanceof HostRequestError && error.code === "snapshot_instance_changed") {
        resyncAfterInstanceChange();
        return;
      }
      if (error instanceof HostRequestError && (error.status === 401 || error.code.startsWith("host_identity_"))) {
        invalidate(error.message);
      }
      throw error;
    }
  }

  // Use the bounded, scope-purged document store, outside the frequently rewritten tree.
  // Only reuse lists whose entire contents (including tiers) were fingerprinted by the Host.
  const catalogKey = ({ id, readiness }: ExecutorInfo) =>
    readiness.modelRevision && `executor-models:${JSON.stringify([id, readiness.version, readiness.modelRevision])}`;
  function rememberCatalog(scope: CacheScope, info: ExecutorInfo) {
    const key = catalogKey(info);
    if (
      key &&
      !info.readiness.modelsOmitted &&
      info.readiness.models.length &&
      options.isCurrentCacheScope?.() !== false
    )
      void cache.putKnowledge?.(scope, key, info.readiness.models).catch(() => {});
  }

  const executorRefreshes = new Map<string, Promise<ExecutorInfo | null>>();
  // A menu opened immediately after selection can reuse the same observation.
  // A new Host event, account or projection makes the previous entry unreachable.
  const recentAutomaticChecks = new WeakMap<ExecutorInfo, number>();
  async function refreshExecutorModels(
    executor: string,
    signal?: AbortSignal,
    mode: "auto" | "manual" = "manual",
  ): Promise<ExecutorInfo | null> {
    const scope = currentScope();
    if (disposed || !scope || !client.refreshExecutor || signal?.aborted || state.connection === "unauthorized")
      return null;
    const scopeKey = cacheScopeKey(scope);
    const key = JSON.stringify([scopeKey, executor, mode]);
    const pending = executorRefreshes.get(key);
    if (!signal && pending) return pending;
    if (mode === "auto" && !signal) {
      const manual = executorRefreshes.get(JSON.stringify([scopeKey, executor, "manual"]));
      if (manual) return manual;
      const observed = state.executors.find((entry) => entry.id === executor);
      if (observed && (recentAutomaticChecks.get(observed) ?? 0) > Date.now()) return observed;
    }
    let watermark = executorMutationSeq;
    const request = client
      .refreshExecutor(
        executor,
        signal,
        (seq) => {
          watermark = seq;
        },
        mode,
      )
      .then((info) => {
        const current = currentScope();
        if (!info || disposed || signal?.aborted || !current || cacheScopeKey(current) !== scopeKey) return null;
        const index = state.executors.findIndex((entry) => entry.id === executor);
        if (index < 0 || info.id !== executor) return null;
        // The POST can arrive after an account switch or a background recovery.
        // Only hydrate a newer compact event if its identity and revision still match.
        if (state.connection === "unauthorized") return null;
        const latest = state.executors[index];
        if (!latest) return null;
        const updated = watermark < executorMutationSeq ? preserveHydratedExecutorModels([info], [latest])[0] : info;
        if (!updated || updated === latest) return latest;
        const executors = state.executors.slice();
        executors[index] = updated;
        if (mode === "auto") recentAutomaticChecks.set(updated, Date.now() + 5_000);
        rememberCatalog(scope, updated);
        set({ ...state, executors }, { treeChanged: true });
        return updated;
      });
    if (signal) return request;
    executorRefreshes.set(key, request);
    try {
      return await request;
    } finally {
      executorRefreshes.delete(key);
    }
  }

  async function ensureExecutorModels(executor?: string, signal?: AbortSignal): Promise<void> {
    const scope = currentScope();
    if (disposed || !scope || !client.executorModels || signal?.aborted || state.connection === "unauthorized") return;
    if (!state.executors.some((e) => (executor === undefined || e.id === executor) && e.readiness.modelsOmitted))
      return;
    const scopeKey = cacheScopeKey(scope);
    const key = JSON.stringify([scopeKey, executor]);
    if (!signal) {
      const pending = executorModelsInFlight.get(key) ?? executorModelsInFlight.get(JSON.stringify([scopeKey, null]));
      if (pending) return pending;
    }
    const req = (async () => {
      const generation = cacheReadGeneration;
      const stillCurrent = () => {
        const current = currentScope();
        return (
          !disposed &&
          !signal?.aborted &&
          generation === cacheReadGeneration &&
          !!current &&
          cacheScopeKey(current) === scopeKey &&
          state.connection !== "unauthorized" &&
          options.isCurrentCacheScope?.() !== false
        );
      };
      const selected = executor && state.executors.find((entry) => entry.id === executor);
      const doc = selected && catalogKey(selected);
      if (doc && cache.getKnowledge) {
        const saved = await cache.getKnowledge<unknown>(scope, doc).catch(() => null);
        if (!stillCurrent()) return;
        const latest = state.executors.find((entry) => entry.id === executor);
        if (!latest?.readiness.modelsOmitted) return;
        if (catalogKey(latest) === doc && Array.isArray(saved) && saved.length === latest.readiness.modelCount) {
          const parsed = ModelOption.array().safeParse(saved);
          if (parsed.success) {
            const executors = mergeExecutorModels(state.executors, { [latest.id]: parsed.data });
            set({ ...state, executors }, { treeChanged: true });
            return;
          }
        }
      }
      // The compact event can win the race with a POST that already returns the full list.
      if (executor && !signal) {
        const refreshing =
          executorRefreshes.get(JSON.stringify([scopeKey, executor, "manual"])) ??
          (selected && !executorCatalogNeedsRefresh(selected, Date.now())
            ? executorRefreshes.get(JSON.stringify([scopeKey, executor, "auto"]))
            : undefined);
        if (refreshing) {
          await refreshing.catch(() => null);
          if (!stillCurrent() || !state.executors.find((e) => e.id === executor)?.readiness.modelsOmitted) return;
        }
      }
      // A compact event can supersede an in-flight read without changing the
      // model count. Only fill matching omissions, then catch up once.
      for (let attempt = 0; attempt < 2; attempt++) {
        const catalog = await client.executorModels?.(executor, signal);
        if (!catalog || !stillCurrent()) return;
        let outdated = false;
        const models: typeof catalog.executors = {};
        for (const { id, readiness } of state.executors) {
          if ((executor !== undefined && id !== executor) || !readiness.modelsOmitted) continue;
          const list = catalog.executors[id];
          if (!list || catalog.revisions?.[id] !== readiness.modelRevision) {
            outdated = true;
            continue;
          }
          models[id] = list;
        }
        const merged = mergeExecutorModels(state.executors, models);
        if (merged !== state.executors) {
          for (const info of merged) if (Object.hasOwn(models, info.id)) rememberCatalog(scope, info);
          set({ ...state, executors: merged }, { treeChanged: true });
        }
        if (!outdated) break;
      }
    })();
    if (signal) return req;
    executorModelsInFlight.set(key, req);
    try {
      await req;
    } finally {
      executorModelsInFlight.delete(key);
    }
  }

  const sendCompanionOutbox: NonNullable<HostStore["sendCompanionOutbox"]> = async (
    companionId,
    input,
    commandId = newCommandId(),
    upload,
  ) => {
    const scope = currentScope() ?? {
      hostId: state.host?.id ?? "pending",
      dataEpoch: state.host?.dataEpoch ?? "",
      grantId: options.grantId ?? null,
    };
    const now = Date.now();
    const payload: CommandInput<"companion.send"> = { companionId, ...input };
    const offline = state.connection !== "live" || isBrowserOffline();
    const baseItem: CompanionOutboxItem = {
      commandId,
      companionId,
      commandType: "companion.send",
      payload: payload as Record<string, unknown>,
      status: offline ? "queued_offline" : "sending",
      createdAt: now,
      updatedAt: now,
      attemptCount: 0,
      errorCode: null,
      errorMessage: null,
      receipt: null,
      reconciledAt: null,
      canExplicitRetry: false,
    };
    const previous = sendTails.get(companionId);
    const tail = new Promise<void>((resolve) => {
      releaseSend.set(commandId, () => {
        releaseSend.delete(commandId);
        if (sendTails.get(companionId) === tail) sendTails.delete(companionId);
        resolve();
      });
    });
    sendTails.set(companionId, tail);
    if (upload) uploads.set(commandId, upload);
    if (upload || previous || offline) setCompanionOutboxInState(companionId, baseItem);
    try {
      if (upload) {
        try {
          baseItem.payload = { ...payload, attachments: await upload.prepare() };
        } catch (error) {
          const failed: CompanionOutboxItem = {
            ...baseItem,
            status: "rejected",
            errorCode: "attachment_upload",
            errorMessage: describe(error),
            canExplicitRetry: true,
          };
          setCompanionOutboxInState(companionId, failed);
          if (previous) await previous;
          return failed;
        }
      }
      if (previous) await previous;
      const activeScope = currentScope();
      if (disposed || (activeScope && cacheScopeKey(scope) !== cacheScopeKey(activeScope)))
        throw new Error("Companion Host changed");
      if (state.connection !== "live" || isBrowserOffline()) {
        const queued = { ...baseItem, status: "queued_offline" as const };
        setCompanionOutboxInState(companionId, queued);
        await cache.putCompanionOutboxItem?.(scope, queued);
        return queued;
      }
      return await executeOutboxItem(scope, baseItem);
    } finally {
      releaseSend.get(commandId)?.();
    }
  };

  return {
    client,
    performanceFlags,
    cache,
    resources,
    mediaScheduler,
    scopeForResource: () => currentScope(),
    mediaSchedulerForResource: () => mediaScheduler,
    // A loopback Host (127.0.0.1 / localhost / ::1) remains a local loopback Host even during
    // transient CPU/RTT spikes; decoupling from `currentProfile` prevents upload/media fallback
    // spirals that would otherwise trigger extra main-thread thumbnail synthesis and hash probes.
    isLocalResource: () => localLoopback,
    routeKindForResource: () => client.getRouteKind?.() ?? directRouteKind,
    connectionForWorkspace: () => publishedState.connection,
    lastActivityAt: () => lastEventAt,
    activeConversationProgressAt,
    ...(client.getReceipt && {
      recoverReceipt: (command: Command, signal?: AbortSignal) =>
        client.getReceipt?.(command.commandId, signal) ?? Promise.resolve(null),
    }),
    getState: () => publishedState,
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    subscribeChange(l) {
      changeListeners.add(l);
      return () => changeListeners.delete(l);
    },
    subscribeBrowserCursor(sessionId, listener) {
      const listeners = browserCursors.get(sessionId) ?? new Set();
      browserCursors.set(sessionId, listeners);
      listeners.add(listener);
      const last = latestBrowserCursors.get(sessionId);
      if (last) {
        const age = Math.max(0, Date.now() - last.at);
        const idleMs = agentCursorIdleMs(state.computerSettings?.cursor.idle);
        const session = state.browserSessions?.find((candidate) => candidate.id === sessionId);
        if (session?.controller.leaseId === last.event.leaseId && (!idleMs || age < idleMs)) listener(last.event, age);
        else latestBrowserCursors.delete(sessionId);
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) browserCursors.delete(sessionId);
      };
    },
    subscribeTree(l) {
      treeListeners.add(l);
      return () => treeListeners.delete(l);
    },
    subscribeConversation(agentId, l) {
      let setForAgent = convListeners.get(agentId);
      if (!setForAgent) {
        setForAgent = new Set();
        convListeners.set(agentId, setForAgent);
      }
      setForAgent.add(l);
      return () => {
        setForAgent?.delete(l);
        if (setForAgent?.size === 0) convListeners.delete(agentId);
      };
    },
    getConversation: (agentId) => publishedState.conversations[agentId],
    revalidateObservedCompanionMessages,
    subscribeCompanion(companionId, l, observeMessages = true) {
      let setForCompanion = companionListeners.get(companionId);
      if (!setForCompanion) {
        setForCompanion = new Set();
        companionListeners.set(companionId, setForCompanion);
      }
      setForCompanion.add(l);
      if (observeMessages) {
        const n = observedCompanionWindows.get(companionId) ?? 0;
        observedCompanionWindows.set(companionId, n + 1);
        if (!n) {
          revalidateObservedCompanionMessages();
          watchActiveTails();
        }
      }
      return () => {
        if (observeMessages) {
          const n = observedCompanionWindows.get(companionId) ?? 0;
          if (n <= 1) observedCompanionWindows.delete(companionId);
          else observedCompanionWindows.set(companionId, n - 1);
        }
        setForCompanion?.delete(l);
        if (setForCompanion?.size === 0) companionListeners.delete(companionId);
      };
    },
    getCompanionConversation: (companionId) => publishedState.companionConversations?.[companionId],
    setCompanionScrollAnchor(companionId, seq) {
      if (seq === null) companionScrollAnchors.delete(companionId);
      else companionScrollAnchors.set(companionId, seq);
    },
    getCompanionScrollAnchor: (companionId) => companionScrollAnchors.get(companionId) ?? null,
    loadCompanionMessages,
    loadOlderCompanionMessages,
    loadNewerCompanionMessages,
    async loadCompanionConfig(companionId) {
      if (!client.companion) return null;
      const cfg = await client.companion.get(companionId);
      set(
        { ...state, companionConfigs: { ...(state.companionConfigs ?? {}), [companionId]: cfg } },
        { companionIds: [companionId], treeChanged: false },
      );
      return cfg;
    },
    async loadCompanionMatters(companionId) {
      if (!client.companion) return [];
      const matters = await client.companion.matters(companionId);
      const scope = currentScope();
      if (scope) void cache.putCompanionMatters?.(scope, companionId, matters);
      set(
        { ...state, companionMatters: { ...(state.companionMatters ?? {}), [companionId]: matters } },
        { companionIds: [companionId], treeChanged: false },
      );
      return matters;
    },
    loadCompanionHotMemory(companionId) {
      const api = client.companion;
      if (!api || disposed) return Promise.resolve(null);
      const pending = companionMemoryReads.get(companionId);
      if (pending) return pending;
      const scope = currentScope();
      const key = scope ? cacheScopeKey(scope) : "anon";
      // Share the GET across both views, command completion and SSE. If a change
      // overtakes it, only a response covering that change may enter either cache.
      const read = async (): Promise<CompanionMemoryOverview | null> => {
        const update = state.companionMemoryUpdates?.[companionId];
        const runs = state.companionMemoryRuns?.[companionId];
        const revision = state.companions.find((c) => c.companionId === companionId)?.memoryRevision;
        const overview = await api.memory(companionId);
        const active = currentScope();
        if (
          disposed ||
          companionMemoryReads.get(companionId) !== done ||
          (active ? cacheScopeKey(active) : "anon") !== key ||
          overview.companionId !== companionId
        )
          return null;

        const latest = state.companionMemoryUpdates?.[companionId];
        const currentRuns = state.companionMemoryRuns?.[companionId];
        const currentRevision = state.companions.find((c) => c.companionId === companionId)?.memoryRevision;
        if (revision !== currentRevision && overview.memoryRevision !== currentRevision) return read();
        const newerRuns = currentRuns === runs ? [] : (currentRuns?.filter((run) => !runs?.includes(run)) ?? []);
        if (
          newerRuns.some((run) => !overview.recentRuns.some((r) => r.runId === run.runId && r.status === run.status))
        ) {
          return read();
        }
        // With no new revision or matching run, an archive update needs a fresh read.
        if (latest !== update && latest?.archiveChanged && revision === currentRevision && !newerRuns.length)
          return read();

        const updatedAt = Date.now();
        const record = { companionId, markdown: overview.hotContent, overview, updatedAt };
        if (scope) void cache.putCompanionHotMemory?.(scope, record);
        set(
          {
            ...state,
            companionHotMemory: {
              ...state.companionHotMemory,
              [companionId]: { ...record, scope: key, cachedAt: updatedAt },
            },
            companionMemoryRuns: { ...state.companionMemoryRuns, [companionId]: overview.recentRuns },
          },
          { companionIds: [companionId], treeChanged: false },
        );
        return overview;
      };
      const done = read().finally(() => {
        if (companionMemoryReads.get(companionId) === done) companionMemoryReads.delete(companionId);
      });
      companionMemoryReads.set(companionId, done);
      return done;
    },
    async loadCompanionDelegations(companionId) {
      if (!client.companion) return [];
      const delegations = await client.companion.delegations(companionId);
      set(
        { ...state, companionDelegations: { ...(state.companionDelegations ?? {}), [companionId]: delegations } },
        { companionIds: [companionId], treeChanged: false },
      );
      return delegations;
    },
    async loadCompanionWorkers(companionId) {
      if (!client.companion) return [];
      const pending = companionWorkerReads.get(companionId);
      if (pending) return pending.done;
      const updates = new Map<string, CompanionWorkerSession>();
      const done = client.companion
        .workers(companionId)
        .then((rows) => {
          if (disposed || companionWorkerReads.get(companionId)?.updates !== updates) return rows;
          const workers =
            updates.size === 0
              ? rows
              : [...updates.values(), ...rows.filter((row) => !updates.has(row.workerId))].sort(
                  (a, b) => b.updatedAt - a.updatedAt,
                );
          set(
            { ...state, companionWorkers: { ...(state.companionWorkers ?? {}), [companionId]: workers } },
            { companionIds: [companionId], treeChanged: false },
          );
          return workers;
        })
        .finally(() => {
          if (companionWorkerReads.get(companionId)?.updates === updates) companionWorkerReads.delete(companionId);
        });
      companionWorkerReads.set(companionId, { done, updates });
      return done;
    },
    async loadCompanionTurns(companionId, limit) {
      if (!client.companion) return [];
      const pending = companionTurnReads.get(companionId);
      if (pending && pending.limit === limit) return pending.done;
      if (pending && pending.limit !== undefined && limit !== undefined && pending.limit > limit) {
        return (await pending.done).slice(0, limit);
      }
      const updates = new Map<string, CompanionTurn>();
      const done = client.companion
        .turns(companionId, limit !== undefined ? { limit } : undefined)
        .then((rows) => {
          if (disposed || companionTurnReads.get(companionId)?.updates !== updates) return rows;
          const turns =
            updates.size === 0
              ? rows
              : [...updates.values(), ...rows.filter((row) => !updates.has(row.turnId))]
                  .sort((a, b) => b.queuedAt - a.queuedAt || (b.turnId < a.turnId ? -1 : 1))
                  .slice(0, 200);
          set(
            { ...state, companionTurns: { ...(state.companionTurns ?? {}), [companionId]: turns } },
            { companionIds: [companionId], treeChanged: false },
          );
          return turns;
        })
        .finally(() => {
          if (companionTurnReads.get(companionId)?.updates === updates) companionTurnReads.delete(companionId);
        });
      companionTurnReads.set(companionId, { limit, done, updates });
      return done;
    },
    async loadCompanionArtifacts(companionId) {
      if (!client.companion) return [];
      const artifacts = await client.companion.artifacts(companionId);
      set(
        { ...state, companionArtifacts: { ...(state.companionArtifacts ?? {}), [companionId]: artifacts } },
        { companionIds: [companionId], treeChanged: false },
      );
      return artifacts;
    },
    async loadCompanionPermissions(companionId) {
      if (!client.companion) return [];
      const pending = companionPermissionReads.get(companionId);
      if (pending) return pending.done;
      const updates = new Map<string, CompanionPendingPermission | null>();
      const done = client.companion
        .permissions(companionId)
        .then((rows) => {
          if (disposed || companionPermissionReads.get(companionId)?.updates !== updates) return rows;
          const byId = new Map(rows.map((p) => [p.requestId, p]));
          for (const [id, permission] of updates) {
            if (permission) byId.set(id, permission);
            else byId.delete(id);
          }
          const permissions = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
          set(
            { ...state, companionPermissions: { ...(state.companionPermissions ?? {}), [companionId]: permissions } },
            { companionIds: [companionId], treeChanged: false },
          );
          return permissions;
        })
        .finally(() => {
          if (companionPermissionReads.get(companionId)?.updates === updates)
            companionPermissionReads.delete(companionId);
        });
      companionPermissionReads.set(companionId, { done, updates });
      return done;
    },
    async loadCompanionTriggers(companionId) {
      if (!client.companion) return [];
      const triggers = await client.companion.triggers(companionId);
      set(
        { ...state, companionTriggers: { ...(state.companionTriggers ?? {}), [companionId]: triggers } },
        { companionIds: [companionId], treeChanged: false },
      );
      return triggers;
    },
    async loadCompanionTriggerRuns(companionId, opts) {
      if (!client.companion) return [];
      const runs = await client.companion.triggerRuns(companionId, opts);
      set(
        { ...state, companionTriggerRuns: { ...(state.companionTriggerRuns ?? {}), [companionId]: runs } },
        { companionIds: [companionId], treeChanged: false },
      );
      return runs;
    },
    async loadCompanionMemoryRuns(companionId) {
      if (!client.companion) return [];
      const before = state.companionMemoryRuns?.[companionId];
      const generation = cacheReadGeneration;
      const runs = await client.companion.memoryRuns(companionId);
      if (disposed || generation !== cacheReadGeneration) return [];
      const current = state.companionMemoryRuns?.[companionId];
      if (current !== before) return [...(current ?? [])];
      set(
        { ...state, companionMemoryRuns: { ...(state.companionMemoryRuns ?? {}), [companionId]: runs } },
        { companionIds: [companionId], treeChanged: false },
      );
      return runs;
    },
    async loadCompanionNotificationDeliveries(companionId, limit) {
      if (!client.companion) return [];
      const deliveries = await client.companion.notificationDeliveries(
        companionId,
        limit !== undefined ? { limit } : undefined,
      );
      set(
        { ...state, companionNotifications: { ...(state.companionNotifications ?? {}), [companionId]: deliveries } },
        { companionIds: [companionId], treeChanged: false },
      );
      return deliveries;
    },
    sendCompanionOutbox,
    async reconcileCompanionOutbox(companionId, commandId) {
      const scope = currentScope();
      if (!scope) return [];
      if (commandId) {
        const updated = await reconcileCompanionOutboxItem(cache, scope, client, commandId);
        if (updated) setCompanionOutboxInState(updated.companionId, updated);
        return updated ? [updated] : [];
      }
      const items = (await cache.getCompanionOutbox?.(scope, companionId)) ?? [];
      const out: CompanionOutboxItem[] = [];
      for (const item of items) {
        if (
          item.status === "unconfirmed" ||
          (item.status === "sending" && !inFlightCompanionOutboxIds.has(item.commandId))
        ) {
          const updated = await reconcileCompanionOutboxItem(cache, scope, client, item.commandId);
          if (updated) {
            setCompanionOutboxInState(updated.companionId, updated);
            out.push(updated);
          }
        } else {
          out.push(item);
        }
      }
      return out;
    },
    async retryCompanionOutboxItem(companionId, commandId, options) {
      const scope = currentScope();
      if (!scope) throw new Error("Cannot retry outbox item before Host scope is initialized");
      const local = state.companionOutbox?.[companionId]?.find((i) => i.commandId === commandId);
      if (
        options?.resubmitRejected &&
        local?.status === "rejected" &&
        local.commandType === "companion.send" &&
        local.errorCode !== "outcome_unknown"
      ) {
        const upload = uploads.get(commandId);
        const next = sendCompanionOutbox(
          companionId,
          local.payload as CommandInput<"companion.send">,
          undefined,
          upload,
        );
        setCompanionOutboxInState(companionId, null, commandId);
        await cache.deleteCompanionOutboxItem?.(scope, commandId);
        return next;
      }
      let item = await cache.getCompanionOutboxItem?.(scope, commandId);
      if (!item || item.companionId !== companionId) {
        throw new HostRequestError(404, "outbox_item_not_found", `Outbox item not found: ${commandId}`);
      }
      if (item.status === "accepted") return item;
      if (item.status === "unconfirmed" || (item.status === "sending" && !inFlightCompanionOutboxIds.has(commandId))) {
        // Must reconcile via GET /api/receipts/:id before permitting explicit user-confirmed retry.
        const reconciled = await reconcileCompanionOutboxItem(cache, scope, client, commandId);
        if (!reconciled) {
          throw new HostRequestError(404, "outbox_item_not_found", `Outbox item not found: ${commandId}`);
        }
        setCompanionOutboxInState(companionId, reconciled);
        if (reconciled.status === "accepted" || reconciled.status === "rejected" || !reconciled.canExplicitRetry) {
          return reconciled;
        }
        item = reconciled;
      }
      if (item.status === "rejected") {
        throw new HostRequestError(
          409,
          "outbox_item_rejected",
          item.errorMessage ?? "Rejected outbox item cannot reuse commandId",
        );
      }
      return executeOutboxItem(scope, item);
    },
    async dismissCompanionOutboxItem(companionId, commandId) {
      const scope = currentScope();
      if (scope) await cache.deleteCompanionOutboxItem?.(scope, commandId);
      setCompanionOutboxInState(companionId, null, commandId);
    },
    restoreCachedCompanionDraft(companionId) {
      const scope = currentScope();
      if (!scope || disposed || options.isCurrentCacheScope?.() === false) return;
      if (state.companionDrafts?.[companionId] || companionDetailReads.has(companionId)) return;
      if (!state.companions.some((item) => item.companionId === companionId)) return;
      hydrateCompanionDetails(companionId, scope, true);
    },
    async saveCompanionDraft(companionId, draft) {
      const pending = companionDetailReads.get(companionId);
      if (pending) pending.draftChanged = true;
      const scope = currentScope() ?? {
        hostId: state.host?.id ?? "pending",
        dataEpoch: state.host?.dataEpoch ?? "",
        grantId: options.grantId ?? null,
      };
      const normalized: CompanionLocalDraft = {
        companionId,
        text: draft.text,
        matterId: draft.matterId ?? null,
        mode: draft.mode ?? "queue",
        updatedAt: draft.updatedAt ?? Date.now(),
      };
      await cache.putCompanionDraft?.(scope, normalized);
      set(
        { ...state, companionDrafts: { ...(state.companionDrafts ?? {}), [companionId]: normalized } },
        { companionIds: [companionId], treeChanged: false },
      );
      return normalized;
    },
    async clearCompanionDraft(companionId) {
      const pending = companionDetailReads.get(companionId);
      if (pending) pending.draftChanged = true;
      const scope = currentScope();
      if (scope) await cache.deleteCompanionDraft?.(scope, companionId);
      set(
        { ...state, companionDrafts: omitKey(state.companionDrafts, companionId) },
        { companionIds: [companionId], treeChanged: false },
      );
    },
    setObservedAgents(agentIds) {
      const nextKey = canonicalFocusKey(agentIds);
      if (hasFocusFilter && nextKey === lastObservedKey) return;
      const prevObserved = observedAgentIds ? new Set(observedAgentIds) : null;
      observedAgentIds = agentIds ? [...new Set(agentIds)] : null;
      watchActiveTails();
      lastObservedKey = nextKey;
      hasFocusFilter = true;
      if (observedAgentIds) {
        const now = Date.now();
        for (const id of observedAgentIds) {
          convLastAccess.set(id, now);
          const newlyFocused = !prevObserved || !prevObserved.has(id);
          if (newlyFocused) {
            const conv = state.conversations[id];
            const isDirty = dirtyConversations.has(id) || deltaDesyncedConversations.has(id);
            if (isDirty || (!conv?.hasNewer && prevObserved && conv?.status === "ready" && hasRunningTurn(id, conv))) {
              if (state.connection === "live") {
                void loadConversation(id, { silent: true });
              }
            }
          }
        }
      }
      syncFocus();
      evictColdConversations();
    },
    start() {
      startInternal();
    },
    stop,
    suspend,
    resume() {
      startInternal({ resumeFromSeq: Boolean(state.host && state.seq > 0) });
    },
    async recheck(recheckOptions) {
      if (!abort || disposed || state.connection === "unauthorized") return;
      const resetBackoff = recheckOptions?.resetBackoff ?? true;
      const force = recheckOptions?.force ?? false;
      const waitForAttempt = recheckOptions?.waitForAttempt ?? false;
      if (!resetBackoff && !force && isBrowserOffline()) return;
      resolveProfile();
      // Keep the live projection and cursor through a verified path change.
      // A follower's stream belongs to another tab and is still valid.
      if (recheckOptions?.routeChanged) {
        // A conditional foreground snapshot can overlap a verified handoff.
        // Retire the old stream immediately even while that read is pending.
        if (!relayBgSuspended && activeSharedSse?.role() !== "follower") wakeStalledStream();
        return;
      }
      if (reconnectWake) {
        if (resetBackoff || force) {
          const settled = waitForAttempt ? waitForNextAttemptSettlement(abort.signal) : null;
          wakeReconnectLoop();
          if (settled) await settled;
        }
        return;
      }
      // Never abort an in-flight warm-boot snapshot; wait for its outcome when requested.
      if (snapshotInFlight) {
        if (waitForAttempt) await waitForNextAttemptSettlement(abort.signal);
        return;
      }
      if (state.connection === "live") {
        if (
          Date.now() - lastEventAt >
          (client.getRouteKind?.() === "relay" ? RELAY_STALE_IDLE_MS : RECHECK_STALE_IDLE_MS)
        ) {
          const settled = waitForAttempt ? waitForNextAttemptSettlement(abort.signal) : null;
          wakeStalledStream();
          if (settled) await settled;
        }
        return;
      }
      if (isOpeningFreshStream()) {
        if (waitForAttempt) await waitForNextAttemptSettlement(abort.signal);
        return;
      }
      const settled = waitForAttempt ? waitForNextAttemptSettlement(abort.signal) : null;
      wakeStalledStream();
      if (settled) await settled;
    },
    setLowBandwidthMode(mode: LowBandwidthMode) {
      if (lowBandwidthMode === mode) return;
      lowBandwidthMode = mode;
      resolveProfile();
      syncFocus();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      flushPendingCompanionPersists();
      stop();
      unsubScopePurge();
      unsubCompanionSync?.();
      listeners.clear();
      changeListeners.clear();
      treeListeners.clear();
      convListeners.clear();
      companionListeners.clear();
      watchedChangesRefs.clear();
      watchedChangesOrder.length = 0;
      observedCompanionWindows.clear();
      pendingCompanionRecovery.clear();
      convLastAccess.clear();
      conversationReadAnchors.clear();
      selectedConversations.clear();
      dirtyConversations.clear();
      deltaDesyncedConversations.clear();
      dirtyCompanionConversations.clear();
      companionScrollAnchors.clear();
      lastWarmByAgent.clear();
      cancelDeferredIdleHydration();
      client.clearConditionalCaches?.();
      if (ownsCache) cache.close();
    },
    loadConversation,
    loadConversationItem,
    ensureExecutorModels,
    refreshExecutorModels,
    ensureDeferredSnapshot,
    warmAgent,
    setConversationReadAnchor(agentId, turnIndex) {
      if (turnIndex === null) conversationReadAnchors.delete(agentId);
      else conversationReadAnchors.set(agentId, turnIndex);
    },
    setConversationSelection(agentId, active) {
      const count = (selectedConversations.get(agentId) ?? 0) + (active ? 1 : -1);
      if (count > 0) selectedConversations.set(agentId, count);
      else selectedConversations.delete(agentId);
    },
    prefetchOlderTurns,
    loadOlderTurns: (agentId) => loadAdjacentTurns(agentId, true),
    loadConversationAroundTurn,
    loadNewerTurns: (agentId) => loadAdjacentTurns(agentId, false),
    returnToLatestTurns,
    invalidate,
    dismissSyncWarnings,
    peekWorkspaceFiles: files.peek,
    workspaceFiles: files.read,
    invalidateWorkspaceFiles(workspaceId: string, paths?: readonly string[]) {
      invalidateResource(`files:${workspaceId}`);
      invalidateResource(`tree:${workspaceId}`);
      invalidateResource(`changes:${workspaceId}`, { exact: true });
      invalidateResource(`diff:${workspaceId}:`);
      scheduleObservedChangesReload(workspaceId, 80);
      files.invalidate(workspaceId, paths);
    },
    subscribeWorkspaceFilesInvalidated: files.subscribe,
    canWriteWorkspace: () => true,
    loadWorkspaceChanges,
    primeWorkspaceChanges,
    watchWorkspaceChanges(workspaceId: string) {
      hasObservedWorkspace = true;
      watchedChangesRefs.set(workspaceId, (watchedChangesRefs.get(workspaceId) ?? 0) + 1);
      const lease = { workspaceId };
      watchedChangesOrder.push(lease);
      if (workspaceId !== observedChangesWorkspaceId) {
        observedChangesWorkspaceId = workspaceId;
        scheduleFocusSync();
      }
      return () => {
        const idx = watchedChangesOrder.indexOf(lease);
        if (idx === -1) return;
        watchedChangesOrder.splice(idx, 1);
        const prevCount = watchedChangesRefs.get(workspaceId) ?? 0;
        if (prevCount <= 1) {
          watchedChangesRefs.delete(workspaceId);
          const timer = changesReloadTimers.get(workspaceId);
          if (timer !== undefined) {
            clearTimeout(timer);
            changesReloadTimers.delete(workspaceId);
          }
          const rows = trimIdleChanges(state.changesByWorkspace);
          if (rows !== state.changesByWorkspace) set({ ...state, changesByWorkspace: rows });
        } else {
          watchedChangesRefs.set(workspaceId, prevCount - 1);
        }
        const nextAfterRelease = watchedChangesOrder.at(-1)?.workspaceId ?? null;
        if (nextAfterRelease !== observedChangesWorkspaceId) {
          observedChangesWorkspaceId = nextAfterRelease;
          scheduleFocusSync();
        }
      };
    },
    async command(type, input, commandId) {
      const cid = commandId ?? newCommandId();
      const question =
        type === "agent.answer" ? trackQuestionAnswer(input as unknown as CommandInput<"agent.answer">) : null;
      const unreadAgent =
        type === "agent.markRead" && "agentId" in input
          ? state.agents.find((a) => a.unread && a.id === input.agentId)
          : undefined;
      const overlay = buildOptimisticOverlay(type, input, cid);
      if (overlay) {
        optimisticOverlays.set(cid, overlay);
        republish({
          treeChanged: overlay.treeChanged,
          ...(overlay.convIds ? { convIds: overlay.convIds } : {}),
        });
      }
      const clearOverlay = () => {
        if (overlay && optimisticOverlays.delete(cid)) {
          republish({
            treeChanged: overlay.treeChanged,
            ...(overlay.convIds ? { convIds: overlay.convIds } : {}),
          });
        }
      };
      const releaseInteractive = enterInteractiveTraffic();
      let receipt: Receipt | undefined;
      try {
        receipt = await client.command(type, input, cid);
        if (
          unreadAgent &&
          receipt.status === "accepted" &&
          receipt.at >= unreadAgent.updatedAt &&
          overlay &&
          optimisticOverlays.get(cid) === overlay &&
          state.agents.includes(unreadAgent)
        ) {
          // The receipt can precede SSE by seconds. Commit just this read
          // marker while its original Agent is still current.
          optimisticOverlays.delete(cid);
          set(overlay.apply(state), { treeChanged: true });
        } else if (
          type === "agent.compact" &&
          receipt.status === "accepted" &&
          receipt.result?.queued === "true" &&
          receipt.result.followUpId &&
          input &&
          typeof (input as unknown as { agentId?: unknown }).agentId === "string"
        ) {
          const compactPayload = input as unknown as CommandInput<"agent.compact">;
          const realId = receipt.result.followUpId;
          const convNow = state.conversations[compactPayload.agentId];
          const alreadyEchoed = Boolean(convNow?.items.some((it) => it.id === realId));
          if (!alreadyEchoed && overlay) {
            const bridgeInstructions = compactPayload.instructions?.trim() ?? "";
            const bridgeCreatedAt = Date.now();
            const bridgeKey = `bridge-compact:${cid}`;
            optimisticOverlays.delete(cid);
            optimisticOverlays.set(bridgeKey, {
              commandId: bridgeKey,
              treeChanged: false,
              convIds: [compactPayload.agentId],
              apply(s) {
                const c = s.conversations[compactPayload.agentId];
                if (!c || c.status !== "ready") return s;
                if (c.items.some((it) => it.id === realId)) return s;
                const runningTurn = c.turns.findLast((t) => t.status === "running") ?? null;
                const latestTurnId = runningTurn?.id ?? c.turns.at(-1)?.id;
                if (!latestTurnId) return s;
                const pending = c.items
                  .filter(
                    (it): it is Extract<Item, { kind: "follow_up" }> =>
                      it.kind === "follow_up" && it.status === "pending",
                  )
                  .sort((a, b) => a.position - b.position);
                const bridgeItem: Extract<Item, { kind: "follow_up" }> = {
                  id: realId,
                  agentId: compactPayload.agentId,
                  turnId: latestTurnId,
                  order: (c.items.at(-1)?.order ?? -1) + 1,
                  createdAt: bridgeCreatedAt,
                  kind: "follow_up",
                  action: "compact",
                  text: bridgeInstructions,
                  mentions: [],
                  position: (pending.at(-1)?.position ?? -1) + 1,
                  revision: 0,
                  status: "pending",
                  afterTurnId: pending[0]?.afterTurnId === null ? null : latestTurnId,
                  admittedTurnId: null,
                };
                return {
                  ...s,
                  conversations: {
                    ...s.conversations,
                    [compactPayload.agentId]: { ...c, items: [...c.items, bridgeItem] },
                  },
                };
              },
            });
            republish({ treeChanged: false, convIds: [compactPayload.agentId] });
            const timer = setTimeout(() => {
              if (optimisticOverlays.delete(bridgeKey)) {
                republish({ treeChanged: false, convIds: [compactPayload.agentId] });
              }
            }, 5_000);
            (timer as unknown as { unref?: () => void }).unref?.();
          } else {
            clearOverlay();
          }
        } else {
          clearOverlay();
        }
        if (
          type === "agent.stop" &&
          receipt.status === "rejected" &&
          receipt.error?.code === "not_running" &&
          input &&
          typeof (input as unknown as { agentId?: unknown }).agentId === "string"
        ) {
          void reconcileNotRunningAgent((input as unknown as { agentId: string }).agentId);
        }
        return receipt;
      } catch (err) {
        clearOverlay();
        if (err instanceof HostRequestError && (err.status === 401 || err.code.startsWith("host_identity_"))) {
          invalidate(err.message);
        }
        throw err;
      } finally {
        question?.finish(receipt);
        releaseInteractive();
      }
    },
  };
}
