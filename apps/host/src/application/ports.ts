import type {
  Agent,
  AgentProfile,
  AgentReport,
  Assignment,
  BrowserHandoffState,
  BrowserSession,
  Command,
  ComputerAuditEvent,
  ComputerHandoffState,
  ComputerSession,
  ComputerSettings,
  CrossAgentQuestion,
  ExecutorBinding,
  HistoryIndexStreamEvent,
  HostCredential,
  HostEvent,
  HostPetDefaults,
  Item,
  KnowledgeSource,
  LibraryAdoption,
  LibraryEntry,
  LibraryResource,
  LibrarySettings,
  LibrarySyncKind,
  McpOAuthStreamEvent,
  PeerHostSummary,
  PetArtifact,
  PetCompactionProposal,
  PetDelegation,
  PetInstanceConfig,
  PetMatter,
  PetNotificationDelivery,
  PetNotificationRule,
  PetPendingPermission,
  PetPublicMessage,
  PetStreamPhase,
  PetSummary,
  PetTokenPrincipal,
  PetTraceStreamEvent,
  PetTriggerRule,
  PetTriggerRun,
  PetTurn,
  PetWorkerSession,
  Project,
  Receipt,
  SlashCommandsStreamEvent,
  SoftwareStreamEvent,
  SpecChange,
  SpecCommentThread,
  SpecTaskLink,
  StreamDelta,
  Turn,
  TurnUsage,
  Workspace,
  WorkspaceChangesStreamEvent,
  WorktreeOperation,
} from "@ramulus/core";

export interface UnitOfWork {
  write<T>(operation: () => T): T;
}

interface WorkspaceReader {
  workspace(id: string): Workspace | null;
}

interface AgentRecords {
  agent(id: string): Agent | null;
  agents(): Agent[];
  agentsByWorkspace(workspaceId: string, opts?: { includeArchived?: boolean }): Agent[];
  activeAgents(): Agent[];
  activeAgentStatusRows(): Array<{ id: string; executor: string; state: string }>;
  countArchivedAgentsForScope(agentId: string, rootAgentId: string, workspaceIds: readonly string[]): number;
  agentByNativeRef?(workspaceId: string, executor: string, nativeId: string): Agent | null;
  agentsByNativeRef?(executor: string, nativeId: string): Agent[];
  nativeSubagentAgent?(ownerAgentId: string, nativeId: string): Agent | null;
  agentLastSeq(agentId: string): number;
  saveAgent(agent: Agent): void;
}

export interface NativeAppliedRecord {
  id: string;
  executor: string;
  kind: LibrarySyncKind;
  entryKey: string;
  entryId: string | null;
  path: string;
  hash: string;
  syncedAt: number;
  meta?: Record<string, string>;
}

export interface PetPublishOpRecord {
  petId: string;
  opId: string;
  payloadHash: string;
  messageId: string;
  createdAt: number;
  data: Record<string, unknown>;
}

export type PetDelegationDirection = "local" | "outbound" | "inbound";

export interface PetMessagesQuery {
  beforeSeq?: number;
  afterSeq?: number;
  limit?: number;
  matterId?: string;
}

export interface PetMessagesPage {
  messages: PetPublicMessage[];
  hasMore: boolean;
  hasNewer: boolean;
  oldestSeq: number | null;
  newestSeq: number | null;
  seq?: number;
  unchanged?: boolean;
  incremental?: boolean;
  removedMessageIds?: string[];
}

export interface PetMessagesDelta {
  unchanged: boolean;
  messages: PetPublicMessage[];
  removedMessageIds: string[];
  seq: number;
}

interface PetStore extends UnitOfWork {
  afterCommit(effect: () => void): void;
  delta(
    event:
      | StreamDelta
      | SoftwareStreamEvent
      | SlashCommandsStreamEvent
      | WorkspaceChangesStreamEvent
      | HistoryIndexStreamEvent
      | McpOAuthStreamEvent
      | PetStreamPhase
      | PetTraceStreamEvent,
  ): void;
  petDefaults(): HostPetDefaults | null;
  savePetDefaults(defaults: HostPetDefaults): void;
  getKv?<T = unknown>(key: string): T | null;
  setKv?(key: string, value: unknown, now?: number): void;
  pets(): PetInstanceConfig[];
  pet(petId: string): PetInstanceConfig | null;
  petBySlug(slug: string): PetInstanceConfig | null;
  petByWorkspacePath(workspacePath: string): PetInstanceConfig | null;
  primaryPet(): PetInstanceConfig | null;
  petSummary(petId: string): PetSummary | null;
  petSummaries(): PetSummary[];
  savePet(config: PetInstanceConfig, options?: { emit?: boolean; summary?: PetSummary }): void;
  deletePet(petId: string): boolean;
  lastSeq(): number;
  petMessages(petId: string, opts?: PetMessagesQuery): PetMessagesPage;
  petMessagesDeltaSince(
    petId: string,
    sinceSeq: number,
    matterId?: string,
    maxEventScan?: number,
  ): PetMessagesDelta | null;
  petMessage(messageId: string): PetPublicMessage | null;
  nextPetMessageSeq(petId: string): number;
  savePetMessage(message: PetPublicMessage): void;
  deletePetMessage(petId: string, messageId: string): boolean;
  petPermissionUpserted(permission: PetPendingPermission): void;
  petPermissionResolved(
    petId: string,
    turnId: string,
    requestId: string,
    decision: "allow" | "allow_always" | "deny" | "cancelled",
  ): void;
  petArtifacts(petId: string, opts?: { messageId?: string; turnId?: string }): PetArtifact[];
  petArtifact(artifactId: string): PetArtifact | null;
  savePetArtifact(artifact: PetArtifact): void;
  petTurns(petId: string, limit?: number): PetTurn[];
  petTurn(turnId: string): PetTurn | null;
  runningPetTurns(petId?: string): PetTurn[];
  savePetTurn(turn: PetTurn, opts?: { emit?: boolean }): void;
  petPublishOp(petId: string, opId: string): PetPublishOpRecord | null;
  savePetPublishOp(record: PetPublishOpRecord): void;
  petWorkers(petId: string, opts?: { matterId?: string; status?: PetWorkerSession["status"] }): PetWorkerSession[];
  petWorker(workerId: string): PetWorkerSession | null;
  runningPetWorkers(petId?: string): PetWorkerSession[];
  savePetWorker(worker: PetWorkerSession, opts?: { emit?: boolean }): void;
  petDelegations(petId?: string): PetDelegation[];
  petDelegation(delegationId: string): PetDelegation | null;
  petDelegationByOpId(fromHostId: string, fromPetId: string, opId: string): PetDelegation | null;
  savePetDelegation(
    delegation: PetDelegation,
    meta?: { direction?: PetDelegationDirection; opId?: string | null },
  ): void;
  deletePetDelegationsForPet(petId: string): void;
  petMatters(petId: string): PetMatter[];
  petMatter(matterId: string): PetMatter | null;
  petMatterBySlug(petId: string, slug: string): PetMatter | null;
  savePetMatter(matter: PetMatter): void;
  petCompactions(petId: string): PetCompactionProposal[];
  petCompaction(proposalId: string): PetCompactionProposal | null;
  savePetCompaction(proposal: PetCompactionProposal): void;
  petTriggers(petId?: string): PetTriggerRule[];
  petTrigger(triggerId: string): PetTriggerRule | null;
  petTriggerBySlug(petId: string, slug: string): PetTriggerRule | null;
  petTriggerByPublicHookId(publicHookId: string): PetTriggerRule | null;
  savePetTrigger(trigger: PetTriggerRule): void;
  deletePetTrigger(triggerId: string): boolean;
  petTriggerRuns(petId: string, opts?: { triggerId?: string; limit?: number }): PetTriggerRun[];
  petTriggerRunByEvent(petId: string, triggerId: string, eventId: string): PetTriggerRun | null;
  savePetTriggerRun(run: PetTriggerRun): void;
  petNotificationRules(petId?: string | null): PetNotificationRule[];
  petNotificationRule(ruleId: string): PetNotificationRule | null;
  petNotificationRuleForPet(petId: string | null): PetNotificationRule | null;
  savePetNotificationRule(rule: PetNotificationRule): void;
  petNotificationDeliveries(petId: string, limit?: number): PetNotificationDelivery[];
  savePetNotificationDelivery(delivery: PetNotificationDelivery): void;
}

export interface RelayWebhookPayload {
  deliveryId: string;
  publicHookId: string;
  method: string;
  headers: Record<string, string>;
  bodyBase64: string;
  receivedAt: number;
  delayedDelivery: boolean;
}

export interface RelayWebhookResult {
  status: number;
  body?: unknown;
}

interface RelayWebhookHandler {
  handlePublicWebhook(payload: RelayWebhookPayload): Promise<RelayWebhookResult>;
  listPublicHooks?(): Array<{ publicHookId: string; offlinePolicy: "reject_503" | "relay_buffer" }>;
}

export interface PetCommandContext {
  authorityId: string | null;
  petPrincipal?: PetTokenPrincipal | null;
  now: number;
}

export interface PetHostModule extends RelayWebhookHandler {
  bootstrapPrimaryPet(): PetInstanceConfig | null;
  recover(): void;
  snapshotData(): {
    petDefaults: HostPetDefaults;
    pets: PetSummary[];
    primaryPetId: string | null;
    petPermissions?: PetPendingPermission[];
  };
  getDefaults(): HostPetDefaults;
  listPets(): PetSummary[];
  getPet(petId: string): PetInstanceConfig | null;
  handleCommand(
    cmd: Command,
    ctx: PetCommandContext,
  ): Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
  onScheduleTriggerFire?(petId: string, triggerId: string, scheduledAt: number): Promise<void> | void;
  close(): Promise<void> | void;
}

export interface TurnUsageRecord {
  turnId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  contextWindow: number | null;
  costUsd: number | null;
  recordedAt: number;
}

export interface CommandStore extends UnitOfWork, WorkspaceReader, AgentRecords, PetStore {
  subscribe(
    listener: (
      event:
        | HostEvent
        | StreamDelta
        | SoftwareStreamEvent
        | SlashCommandsStreamEvent
        | WorkspaceChangesStreamEvent
        | HistoryIndexStreamEvent
        | McpOAuthStreamEvent
        | PetStreamPhase
        | PetTraceStreamEvent,
    ) => void,
  ): () => void;
  afterCommit(effect: () => void): void;
  projects(): Project[];
  project(id: string): Project | null;
  saveProject(project: Project): void;
  deleteProject(id: string): {
    deletedWorkspaceIds: string[];
    deletedAgentIds: string[];
    deletedScheduleIds: string[];
    deletedKnowledgeSourceIds: string[];
  };
  workspaces(): Workspace[];
  workspaceByPath(hostId: string, path: string): Workspace | null;
  saveWorkspace(workspace: Workspace): void;
  deleteWorkspace(id: string): {
    deletedAgentIds: string[];
    deletedScheduleIds: string[];
    deletedKnowledgeSourceIds: string[];
  };
  library(): LibraryEntry[];
  libraryEntry(id: string): LibraryEntry | null;
  saveLibraryEntry(entry: LibraryEntry): void;
  deleteLibraryEntry(id: string): void;
  libraryEntryRevision(entryId: string, revision: number): LibraryResource | null;
  saveLibraryEntryRevision(entryId: string, revision: number, resource: LibraryResource): void;
  librarySettings(): LibrarySettings;
  saveLibrarySettings(settings: LibrarySettings): void;
  nativeApplied(executor?: string): NativeAppliedRecord[];
  saveNativeApplied(record: NativeAppliedRecord): void;
  deleteNativeApplied(id: string): void;
  saveLibraryAdoption(agentId: string, library: LibraryAdoption): void;
  deleteLibraryAdoption?(agentId: string): void;
  libraryAdoption(agentId: string): LibraryAdoption | null;
  worktreeOps(): WorktreeOperation[];
  worktreeOp(id: string): WorktreeOperation | null;
  saveWorktreeOp(op: WorktreeOperation): void;
  assignments(): Assignment[];
  assignmentForTarget(hostId: string, agentId: string): Assignment | null;
  activeTurnAssignments(workspaceId: string): Assignment[];
  queuedLocalAssignments(hostId: string, workspaceId: string): Assignment[];
  assignmentsByCoordination(coordinationId: string): Assignment[];
  assignment(id: string): Assignment | null;
  saveAssignment(assignment: Assignment): void;
  reports(): AgentReport[];
  reportsByCoordination(coordinationId: string): AgentReport[];
  reportsByAgent(agentId: string): AgentReport[];
  report(id: string): AgentReport | null;
  saveReport(report: AgentReport): void;
  crossQuestions(): CrossAgentQuestion[];
  crossQuestionsByCoordination(coordinationId: string): CrossAgentQuestion[];
  crossQuestion(id: string): CrossAgentQuestion | null;
  saveCrossQuestion(question: CrossAgentQuestion): void;
  peerHosts(): PeerHostSummary[];
  peerHost(hostId: string): PeerHostSummary | null;
  savePeerHost(peer: PeerHostSummary): void;
  deletePeerHost(hostId: string): void;
  computerSessions(): ComputerSession[];
  computerSession(id: string): ComputerSession | null;
  saveComputerSession(session: ComputerSession): void;
  deleteComputerSession(id: string): void;
  computerHandoffRequested(sessionId: string, handoff: ComputerHandoffState): void;
  computerAuditEvents(sessionId?: string, limit?: number): ComputerAuditEvent[];
  saveComputerAuditEvent(event: ComputerAuditEvent): void;
  pruneComputerAuditEvents(keepCount: number): number;
  computerSettings(): ComputerSettings;
  saveComputerSettings(settings: ComputerSettings): void;
  browserSessions(): BrowserSession[];
  browserSession(id: string): BrowserSession | null;
  saveBrowserSession(session: BrowserSession): void;
  deleteBrowserSession(id: string): void;
  browserHandoffRequested(sessionId: string, handoff: BrowserHandoffState): void;
  turns(agentId: string): Turn[];
  turn(id: string): Turn | null;
  recentTurnsBefore(agentId: string, beforeIndex: number, limit: number): Turn[];
  turnUsageForAgent?(agentId: string): TurnUsageRecord[];
  latestTurn(agentId: string): Turn | null;
  runningTurns(): Turn[];
  saveTurn(turn: Turn): void;
  item(id: string): Item | null;
  items(agentId: string): Item[];
  delegationItem(agentId: string, assignmentId: string): Extract<Item, { kind: "delegation" }> | null;
  crossQuestionItem(agentId: string, questionId: string): Extract<Item, { kind: "cross_question" }> | null;
  maxItemOrder(agentId: string, turnId: string): number;
  itemsForTurns(agentId: string, turnIds: readonly string[], includePendingFollowUps?: boolean): Item[];
  activeStreamingItems(): Item[];
  pendingFollowUps(agentId: string): Extract<Item, { kind: "follow_up" }>[];
  openRequests(agentId: string): Extract<Item, { kind: "permission_request" | "question" }>[];
  saveItem(item: Item): void;
  deleteItem(agentId: string, itemId: string): boolean;
  eventsSinceRaw(seq: number, limit?: number): Array<{ seq: number; data: string }>;
  receipt(commandId: string): Receipt | null;
  receiptBinding(commandId: string): { authorityId: string; digest: string } | null;
  bindReceipt(commandId: string, authorityId: string, digest: string): void;
  saveReceipt(receipt: Receipt): void;
  finishReceipt(receipt: Receipt): void;
  pruneReceipts(keepCount: number): number;
  vaultCredentials(): HostCredential[];
  vaultCredential(id: string): HostCredential | null;
  saveVaultCredential(cred: HostCredential): void;
  deleteVaultCredential(id: string): void;
  agentProfiles(executor?: string): AgentProfile[];
  agentProfile(id: string): AgentProfile | null;
  saveAgentProfile(profile: AgentProfile): void;
  deleteAgentProfile(id: string): void;
  executorBindings(executor?: string): ExecutorBinding[];
  executorBinding(id: string): ExecutorBinding | null;
  saveExecutorBinding(binding: ExecutorBinding): void;
  deleteExecutorBinding(id: string): void;
  knowledgeSources(domain?: "spec"): KnowledgeSource[];
  knowledgeSource(id: string): KnowledgeSource | null;
  saveKnowledgeSource(source: KnowledgeSource): void;
  deleteKnowledgeSource(id: string): void;
  docIndexUpdated(sourceId: string, docCount: number): void;
  specChanges(sourceId?: string): SpecChange[];
  specChange(id: string): SpecChange | null;
  saveSpecChange(change: SpecChange): void;
  deleteSpecChange(id: string): void;
  specComments(filter?: { sourceId?: string; relPath?: string; changeId?: string }): SpecCommentThread[];
  specComment(id: string): SpecCommentThread | null;
  saveSpecComment(thread: SpecCommentThread): void;
  specTaskLinks(changeId?: string): SpecTaskLink[];
  saveSpecTaskLink(link: SpecTaskLink): void;
  workspaceEnvAssetCounts?(
    workspaceId: string,
    repoKey: string | null,
  ): {
    activeSpecChangeCount: number;
    peerHostCount: number;
  };
}

export type WorkspaceDirectory = (
  path: string,
) => { status: "available"; path: string } | { status: "relative" | "unavailable" };

export type WorkspaceDetails = (
  path: string,
) => Pick<Workspace, "unavailable" | "branch" | "primary" | "worktree" | "git">;

export interface AgentRuntimeStore extends UnitOfWork, WorkspaceReader, AgentRecords {
  agentsToRecover(): Agent[];
  libraryAdoption(agentId: string): LibraryAdoption | null;
  saveLibraryAdoption?(agentId: string, library: LibraryAdoption): void;
  libraryEntry(id: string): LibraryEntry | null;
  libraryEntryRevision(entryId: string, revision: number): LibraryResource | null;
  librarySettings(): LibrarySettings;
  nativeApplied(executor?: string): NativeAppliedRecord[];
  afterCommit(effect: () => void): void;
  turns(agentId: string): Turn[];
  recentTurnsBefore(agentId: string, beforeIndex: number, limit: number): Turn[];
  turnUsageForAgent?(agentId: string): TurnUsageRecord[];
  latestTurn(agentId: string): Turn | null;
  turnsWithStatus(status: Turn["status"]): Turn[];
  runningTurns(): Turn[];
  saveTurn(turn: Turn): void;
  item(id: string): Item | null;
  maxItemOrder?(agentId: string, turnId: string): number;
  items(agentId: string): Item[];
  firstAgentMessagePair?(agentId: string): { userText: string | null; assistantText: string | null };
  itemsForTurns(agentId: string, turnIds: readonly string[], includePendingFollowUps?: boolean): Item[];
  pendingCarriedContext(agentId: string): Extract<Item, { kind: "carried_context" }> | null;
  allItems(): Item[];
  activeStreamingItems(): Item[];
  pendingFollowUps(agentId: string): Extract<Item, { kind: "follow_up" }>[];
  openRequests(agentId: string): Extract<Item, { kind: "permission_request" | "question" }>[];
  saveItem(item: Item): void;
  deleteItem(agentId: string, itemId: string): boolean;
  /** Silent durability checkpoint during streaming; updates SQLite without appending to events. */
  checkpointItem(item: Item): void;
  delta(
    event:
      | StreamDelta
      | SoftwareStreamEvent
      | SlashCommandsStreamEvent
      | WorkspaceChangesStreamEvent
      | HistoryIndexStreamEvent
      | McpOAuthStreamEvent
      | PetStreamPhase
      | PetTraceStreamEvent,
  ): void;
  saveTurnUsage(turnId: string, agentId: string, usage: TurnUsage): void;
}

export interface ExecutorEventStore extends UnitOfWork {
  executorsChanged(event: Omit<Extract<HostEvent, { type: "executors.updated" }>, "seq">): void;
}
