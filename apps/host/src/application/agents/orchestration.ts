// Multi-level recursive delegation, DAG coordination, Suite orchestration.yaml enforcement,
// reference-first ContextBundle handoff, structured AgentReport / CrossAgentQuestion,
// and Graph & Info Query engine (tree, dag, lineage, impact, agentContext, search).
import {
  type Agent,
  type AgentAdoptionSummary,
  type AgentContextDetail,
  type AgentContextView,
  type AgentRef,
  type AgentReport,
  type AgentSearchHit,
  type Assignment,
  type AssignmentBlockerDetail,
  type CommandOf,
  type ContextBundle,
  type CrossAgentQuestion,
  computeCriticalPath,
  detectDagCycles,
  type ExecutorId,
  estimateTokens,
  formatAssignmentPrompt,
  type GraphDag,
  type GraphEdge,
  type GraphImpact,
  type GraphLineage,
  type GraphNodeSummary,
  type GraphTreeNode,
  isAllBuiltinSkillsEnabled,
  type McpHealthReport,
  normalizeAssignmentBlockerDetail,
  normalizeBuiltinSkillsPolicy,
  PERMISSION_MODE_RANK,
  type PeerHostSummary,
  type Project,
  type Receipt,
  type RoleArchetype,
  type RoutingSource,
  type Schedule,
  type SuitePackage,
  type Turn,
  type Workspace,
} from "@ramulus/core";
import { type ProfileCatalog, resolveAgentAdoption } from "@ramulus/profile";
import type { PeerHostManager } from "../../connections/peers.ts";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { HistoryService } from "../history/service.ts";
import { LibraryCatalogService } from "../library/catalog.ts";
import type { CommandStore } from "../ports.ts";
import type { WorktreeService } from "../worktree.ts";
import type { AgentAccessService, AgentPrincipal } from "./access.ts";
import { buildCarriedContextBundle, extractPreviewLines } from "./context-bundle.ts";
import { buildAgentContextDetail } from "./context-detail.ts";
import { collectWorkspaceEnvContext } from "./env-context.ts";
import { readComposerMemory, resolveExecutionWithRouting, resolveSuitePreview } from "./execution-defaults.ts";
import type { Executors } from "./executors.ts";
import type { AgentRuntime } from "./runtime.ts";

const WAITING_FOR_WORKSPACE = "Waiting for the current workspace writer to finish";

interface GraphLookupCache {
  agentsById?: Map<string, Agent>;
  workspacesById?: Map<string, Workspace>;
  projectsById?: Map<string, Project>;
  assignmentsById?: Map<string, Assignment>;
  latestReportByAgent?: Map<string, AgentReport>;
  reportsById?: Map<string, AgentReport>;
  peersById?: Map<string, PeerHostSummary>;
  now: number;
}

function capPermissionMode(
  requested: Agent["permissionMode"],
  parentMode: Agent["permissionMode"] | null | undefined,
  enforceCap: boolean,
): Agent["permissionMode"] {
  if (!enforceCap || !parentMode) return requested;
  return PERMISSION_MODE_RANK[requested] <= PERMISSION_MODE_RANK[parentMode] ? requested : parentMode;
}

function topoSortDagNodes<T extends { key: string; dependsOnKeys: readonly string[] }>(nodes: readonly T[]): T[] {
  const byKey = new Map(nodes.map((n) => [n.key, n]));
  const indexByKey = new Map(nodes.map((n, i) => [n.key, i]));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const n of nodes) {
    const deps = [...new Set(n.dependsOnKeys.filter((d) => byKey.has(d)))];
    inDegree.set(n.key, deps.length);
    for (const dep of deps) {
      const list = dependents.get(dep) ?? [];
      list.push(n.key);
      dependents.set(dep, list);
    }
  }
  const ready = nodes.filter((n) => (inDegree.get(n.key) ?? 0) === 0);
  const result: T[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => (indexByKey.get(a.key) ?? 0) - (indexByKey.get(b.key) ?? 0));
    const next = ready.shift();
    if (!next) continue;
    result.push(next);
    for (const depKey of dependents.get(next.key) ?? []) {
      const rem = (inDegree.get(depKey) ?? 0) - 1;
      inDegree.set(depKey, rem);
      if (rem === 0) {
        const depNode = byKey.get(depKey);
        if (depNode) ready.push(depNode);
      }
    }
  }
  return result.length === nodes.length ? result : [...nodes];
}

export interface OrchestrationServiceOptions {
  repo: CommandStore;
  executors: Executors;
  runtime: AgentRuntime;
  agentAccess: AgentAccessService;
  profileCatalog: ProfileCatalog;
  libraryCatalog?: LibraryCatalogService;
  mcpHealth?: { getAllHealth(): McpHealthReport[] };
  worktrees?: WorktreeService;
  peers: PeerHostManager;
  hostId: string;
  hostName: string;
  dataEpoch: string;
  cliVersion: string;
  schedules?: () => Schedule[];
  envReadiness?: () => {
    terminals?: readonly import("@ramulus/core").TerminalInfo[];
    browserReady?: boolean;
    computerReady?: boolean;
    computerLiveReady?: boolean;
  };
  now?: () => number;
}

export class OrchestrationService {
  private readonly repo: CommandStore;
  private readonly executors: Executors;
  private readonly runtime: AgentRuntime;
  private readonly agentAccess: AgentAccessService;
  private readonly profileCatalog: ProfileCatalog;
  private readonly libraryCatalog: LibraryCatalogService;
  private readonly mcpHealth: { getAllHealth(): McpHealthReport[] } | undefined;
  private readonly worktrees: WorktreeService | undefined;
  private readonly peers: PeerHostManager;
  private readonly hostId: string;
  private readonly hostName: string;
  private readonly dataEpoch: string;
  private readonly cliVersion: string;
  private readonly schedules: (() => Schedule[]) | undefined;
  private readonly envReadiness:
    | (() => {
        terminals?: readonly import("@ramulus/core").TerminalInfo[];
        browserReady?: boolean;
        computerReady?: boolean;
        computerLiveReady?: boolean;
      })
    | undefined;
  private readonly now: () => number;
  private history: HistoryService | null = null;

  constructor(options: OrchestrationServiceOptions) {
    this.repo = options.repo;
    this.executors = options.executors;
    this.runtime = options.runtime;
    this.agentAccess = options.agentAccess;
    this.profileCatalog = options.profileCatalog;
    this.libraryCatalog = options.libraryCatalog ?? new LibraryCatalogService(options.repo, options.profileCatalog);
    this.mcpHealth = options.mcpHealth;
    this.worktrees = options.worktrees;
    this.peers = options.peers;
    this.hostId = options.hostId;
    this.hostName = options.hostName;
    this.dataEpoch = options.dataEpoch;
    this.cliVersion = options.cliVersion;
    this.schedules = options.schedules;
    this.envReadiness = options.envReadiness;
    this.now = options.now ?? Date.now;
  }

  attachHistory(history: HistoryService): void {
    this.history = history;
  }

  private agentRef(agent: Agent): AgentRef {
    return {
      hostId: this.hostId,
      dataEpoch: this.dataEpoch,
      agentId: agent.id,
      workspaceId: agent.workspaceId,
    };
  }

  private resolveSuite(name: string | null | undefined): SuitePackage | null {
    if (!name) return null;
    return this.libraryCatalog.getSuite(name);
  }

  private buildUpstreamContext(
    coordinationId: string,
    fromAgent: Agent | null,
    suiteName: string | null,
  ): {
    upstreamExecutorsByProfile: Map<string, Set<ExecutorId>>;
    upstreamArchetypesByProfile: Map<string, RoleArchetype | null>;
  } {
    const upstreamExecutorsByProfile = new Map<string, Set<ExecutorId>>();
    const upstreamArchetypesByProfile = new Map<string, RoleArchetype | null>();
    const record = (profileSlug: string | null | undefined, executor: ExecutorId | null | undefined) => {
      if (!profileSlug || !executor) return;
      let set = upstreamExecutorsByProfile.get(profileSlug);
      if (!set) {
        set = new Set();
        upstreamExecutorsByProfile.set(profileSlug, set);
      }
      set.add(executor);
      if (!upstreamArchetypesByProfile.has(profileSlug)) {
        const prof = this.libraryCatalog.getProfile(profileSlug, suiteName);
        upstreamArchetypesByProfile.set(profileSlug, prof?.archetype ?? null);
      }
    };
    if (fromAgent?.profile) {
      record(fromAgent.profile, fromAgent.executor);
    }
    for (const existing of this.repo.assignmentsByCoordination(coordinationId)) {
      if (existing.status === "cancelled" || existing.status === "failed") continue;
      record(existing.profile, existing.executor);
    }
    return { upstreamExecutorsByProfile, upstreamArchetypesByProfile };
  }

  /** Appends an orchestration card item to an Agent's latest turn (or creates a concise system turn if none exists). */
  private appendConversationItem(
    agentId: string,
    payload:
      | {
          kind: "delegation";
          assignmentId: string;
          coordinationId: string;
          targetAgentId: string | null;
          targetWorkspaceId: string;
          targetHostId: string;
          scope: Assignment["scope"];
          title: string;
          profile: string | null;
          archetype?: RoleArchetype | null;
          executor: string;
          model?: string | null;
          effort?: string | null;
          routingSource?: RoutingSource | null;
          routingReason?: string | null;
          heterogeneousWith?: string | null;
          degradedReason?: string | null;
          status: Assignment["status"];
          branch?: string | null;
          hostName?: string | null;
        }
      | {
          kind: "agent_report";
          reportId: string;
          assignmentId: string | null;
          status: AgentReport["status"];
          summary: string;
          findings: AgentReport["findings"];
          artifacts: AgentReport["artifacts"];
          nextAction: string | null;
        }
      | {
          kind: "cross_question";
          questionId: string;
          coordinationId: string | null;
          fromAgentId: string;
          toAgentId: string;
          question: string;
          options: string[];
          status: CrossAgentQuestion["status"];
          reply: string | null;
        },
  ): void {
    const agent = this.repo.agent(agentId);
    if (!agent) return;
    let turn = this.repo.latestTurn(agentId);
    const now = this.now();
    if (!turn) {
      turn = {
        id: newId("t"),
        agentId,
        index: 1,
        status: "completed",
        startedAt: now,
        endedAt: now,
        message: null,
      };
      this.repo.saveTurn(turn);
    }
    const nextOrder = this.repo.maxItemOrder(agentId, turn.id) + 1;
    this.runtime.reserveTurnOrder(agentId, turn.id, nextOrder);
    this.repo.saveItem({
      id: newId("i"),
      agentId,
      turnId: turn.id,
      order: nextOrder,
      createdAt: now,
      ...payload,
    });
  }

  /** Keeps the parent conversation's `delegation` card in sync with authoritative Assignment state (updates in place). */
  private upsertDelegationItem(assignment: Assignment): void {
    if (assignment.fromAgent.hostId !== this.hostId || assignment.fromAgent.agentId === "operator") return;
    const parentId = assignment.fromAgent.agentId;
    if (!this.repo.agent(parentId)) return;
    const branch =
      assignment.targetHostId === this.hostId
        ? (this.repo.workspace(assignment.targetWorkspaceId)?.branch ?? null)
        : null;
    const peer = assignment.targetHostId !== this.hostId ? this.repo.peerHost(assignment.targetHostId) : null;
    const hostName =
      assignment.targetHostId === this.hostId ? this.hostName : (peer?.alias ?? peer?.name ?? assignment.targetHostId);
    const targetAgentId = assignment.toAgent?.agentId ?? null;
    const existing = this.repo.delegationItem(parentId, assignment.id);
    if (existing) {
      if (
        existing.targetAgentId === targetAgentId &&
        existing.status === assignment.status &&
        (existing.branch ?? null) === branch &&
        (existing.hostName ?? null) === hostName &&
        existing.title === assignment.title &&
        existing.profile === assignment.profile &&
        (existing.archetype ?? null) === (assignment.archetype ?? null) &&
        existing.executor === assignment.executor &&
        (existing.model ?? null) === assignment.model &&
        (existing.effort ?? null) === assignment.effort &&
        (existing.routingSource ?? null) === (assignment.routingSource ?? null) &&
        (existing.routingReason ?? null) === (assignment.routingReason ?? null) &&
        (existing.heterogeneousWith ?? null) === (assignment.heterogeneousWith ?? null) &&
        (existing.degradedReason ?? null) === (assignment.degradedReason ?? null)
      ) {
        return;
      }
      this.repo.saveItem({
        ...existing,
        targetAgentId,
        targetWorkspaceId: assignment.targetWorkspaceId,
        targetHostId: assignment.targetHostId,
        scope: assignment.scope,
        title: assignment.title,
        profile: assignment.profile,
        archetype: assignment.archetype ?? null,
        executor: assignment.executor,
        model: assignment.model,
        effort: assignment.effort,
        routingSource: assignment.routingSource ?? null,
        routingReason: assignment.routingReason ?? null,
        heterogeneousWith: assignment.heterogeneousWith ?? null,
        degradedReason: assignment.degradedReason ?? null,
        status: assignment.status,
        branch,
        hostName,
      });
      return;
    }
    this.appendConversationItem(parentId, {
      kind: "delegation",
      assignmentId: assignment.id,
      coordinationId: assignment.coordinationId,
      targetAgentId,
      targetWorkspaceId: assignment.targetWorkspaceId,
      targetHostId: assignment.targetHostId,
      scope: assignment.scope,
      title: assignment.title,
      profile: assignment.profile,
      archetype: assignment.archetype ?? null,
      executor: assignment.executor,
      model: assignment.model,
      effort: assignment.effort,
      routingSource: assignment.routingSource ?? null,
      routingReason: assignment.routingReason ?? null,
      heterogeneousWith: assignment.heterogeneousWith ?? null,
      degradedReason: assignment.degradedReason ?? null,
      status: assignment.status,
      branch,
      hostName,
    });
  }

  /** Keeps a conversation's `cross_question` card updated in place without duplicating items on reply. */
  private upsertCrossQuestionItem(agentId: string, q: CrossAgentQuestion): void {
    if (!this.repo.agent(agentId)) return;
    const existing = this.repo.crossQuestionItem(agentId, q.id);
    if (existing) {
      if (existing.status === q.status && existing.reply === q.reply) return;
      this.repo.saveItem({
        ...existing,
        status: q.status,
        reply: q.reply,
      });
      return;
    }
    this.appendConversationItem(agentId, {
      kind: "cross_question",
      questionId: q.id,
      coordinationId: q.coordinationId,
      fromAgentId: q.fromAgent.agentId,
      toAgentId: q.toAgent.agentId,
      question: q.question,
      options: q.options,
      status: q.status,
      reply: q.reply,
    });
  }

  /** Marks waiting downstream `pending_deps` nodes as `blocked` when an upstream dependency fails, cancels, or goes unknown. */
  private propagateUpstreamBlock(coordinationId: string, upstream: Assignment): void {
    const label =
      upstream.status === "failed" ? "failed" : upstream.status === "cancelled" ? "was cancelled" : "status is unknown";
    const reason = `Upstream task "${upstream.title}" ${label}`;
    const now = this.now();
    for (const candidate of this.repo.assignmentsByCoordination(coordinationId)) {
      if (candidate.id === upstream.id || candidate.toAgent !== null) continue;
      if (candidate.status !== "pending_deps") continue;
      if (!candidate.dependsOn.includes(upstream.id)) continue;
      const blocked: Assignment = {
        ...candidate,
        status: "blocked",
        reason,
        updatedAt: now,
      };
      this.repo.saveAssignment(blocked);
      this.upsertDelegationItem(blocked);
    }
  }

  private validateSuiteDelegation(options: {
    parentAgent: Agent | null;
    suite: SuitePackage | null;
    targetProfile: string | null;
    scope: Assignment["scope"];
  }): void {
    const { parentAgent, suite, targetProfile, scope } = options;
    if (suite && parentAgent?.profile && targetProfile && suite.orchestration.delegationRules.length > 0) {
      const fromRules = suite.orchestration.delegationRules.filter((r) => r.fromProfile === parentAgent.profile);
      if (fromRules.length === 0) {
        throw new CommandError(
          "suite_delegation_forbidden",
          `Suite "${suite.name}" does not allow role "${parentAgent.profile}" to delegate`,
        );
      }
      const targetRules = fromRules.filter((r) => r.toProfiles.includes(targetProfile));
      if (targetRules.length === 0) {
        throw new CommandError(
          "suite_delegation_forbidden",
          `Suite "${suite.name}" does not allow "${parentAgent.profile}" to delegate to role "${targetProfile}"`,
        );
      }
      if (
        !targetRules.some(
          (r) =>
            r.allowedScopes.includes(scope) ||
            (scope === "project-workspace" && r.allowedScopes.includes("sibling-worktree")),
        )
      ) {
        throw new CommandError(
          "suite_scope_forbidden",
          `Suite "${suite.name}" does not allow this role to use scope "${scope}"`,
        );
      }
    }
  }

  private writesWorkspace(
    profile: string | null | undefined,
    suiteName: string | null,
    permissionMode?: Agent["permissionMode"],
  ): boolean {
    if (permissionMode === "read-only") return false;
    return !profile || this.libraryCatalog.getProfile(profile, suiteName)?.access !== "read-only";
  }

  private checkWorkspaceWriter(assignment: Assignment, suite: SuitePackage | null): void {
    if (!this.writesWorkspace(assignment.profile, assignment.suiteName, assignment.permissionMode)) return;
    for (const active of this.repo.activeTurnAssignments(assignment.targetWorkspaceId)) {
      if (
        suite?.orchestration.worktreePolicy !== "parallel-writes-require-worktree" &&
        this.resolveSuite(active.suiteName)?.orchestration.worktreePolicy !== "parallel-writes-require-worktree"
      )
        continue;
      if (this.writesWorkspace(active.profile, active.suiteName, active.permissionMode)) {
        throw new CommandError(
          "worktree_required_for_parallel_writes",
          `Assignment ${active.id} is using workspace ${assignment.targetWorkspaceId}. Wait for its turn to finish or use a sibling worktree.`,
        );
      }
    }
  }

  /** Dispatches a single local Assignment (creates target Agent, adoption, first turn). */
  private launchLocalAssignment(
    assignment: Assignment,
    parentPrincipal: AgentPrincipal | null,
    mentions: CommandOf<"agent.delegate">["mentions"] = [],
  ): Agent {
    const ws = this.repo.workspace(assignment.targetWorkspaceId);
    if (!ws) throw new CommandError("not_found", "Delegation target workspace not found");
    if (ws.archived) throw new CommandError("archived", "Delegation target workspace is archived");
    if (ws.unavailable) throw new CommandError("workspace_unavailable", ws.unavailable);

    const info = this.executors.info(assignment.executor);
    if (!info || (info.readiness.status !== "ready" && info.readiness.status !== "partial")) {
      throw new CommandError("executor_not_ready", `Executor ${assignment.executor} is currently unavailable`);
    }

    const suite = this.resolveSuite(assignment.suiteName);
    this.checkWorkspaceWriter(assignment, suite);
    const now = this.now();
    const fromAgent =
      assignment.fromAgent.agentId !== "operator" ? this.repo.agent(assignment.fromAgent.agentId) : null;
    const sameWsParent =
      assignment.scope === "same-workspace" && fromAgent?.workspaceId === ws.id ? assignment.fromAgent.agentId : null;
    const inheritedAuthBinding =
      fromAgent && fromAgent.executor === assignment.executor && fromAgent.authBindingOverride !== undefined
        ? fromAgent.authBindingOverride
        : undefined;
    const profile = assignment.profile ? this.libraryCatalog.getProfile(assignment.profile, suite?.name ?? null) : null;
    const childPermissionMode: Agent["permissionMode"] =
      profile?.access === "read-only" ? "read-only" : (assignment.permissionMode ?? "auto");
    const inheritedPeers =
      childPermissionMode !== "read-only" && parentPrincipal && parentPrincipal.allowedPeerHostIds.length > 0
        ? [...parentPrincipal.allowedPeerHostIds]
        : undefined;

    const settings = this.repo.librarySettings();
    const inheritedBuiltinSkills = normalizeBuiltinSkillsPolicy(
      fromAgent ? fromAgent.builtinSkills : settings.builtinSkills,
    );
    const childAgent: Agent = {
      id: newId("a"),
      workspaceId: ws.id,
      title: assignment.title,
      titleSource: "user",
      executor: assignment.executor,
      model: assignment.model,
      effort: assignment.effort,
      ...(assignment.fast !== undefined ? { fast: assignment.fast } : {}),
      ...(inheritedAuthBinding !== undefined ? { authBindingOverride: inheritedAuthBinding } : {}),
      permissionMode: childPermissionMode,
      ...(inheritedPeers ? { allowedPeerHostIds: inheritedPeers } : {}),
      parentId: sameWsParent,
      forkOf: null,
      profile: assignment.profile,
      suite: assignment.suiteName,
      ...(isAllBuiltinSkillsEnabled(inheritedBuiltinSkills) ? {} : { builtinSkills: inheritedBuiltinSkills }),
      coordinationId: assignment.coordinationId,
      assignmentId: assignment.id,
      state: "pending",
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: null,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.saveAgent(childAgent);

    const resolvedRosterSummary = suite
      ? resolveSuitePreview({
          suite,
          getProfile: (name, suiteName) => this.libraryCatalog.getProfile(name, suiteName),
          executors: this.executors,
          capabilityRouting: settings.capabilityRouting,
          composerMemory: readComposerMemory(this.repo),
          workspaceId: ws.id,
          parentExecutor: fromAgent?.executor ?? childAgent.executor,
        }).roles.flatMap((r) =>
          r.resolvedExecutor !== null ? [{ role: r.role, archetype: r.archetype, executor: r.resolvedExecutor }] : [],
        )
      : undefined;
    const resolved = resolveAgentAdoption({
      workspaceId: ws.id,
      executor: childAgent.executor,
      cliVersion: this.cliVersion,
      libraryEntries: this.repo.library(),
      readOnly: childAgent.permissionMode === "read-only",
      guidanceScenario: "orchestration",
      envContext: collectWorkspaceEnvContext(this.repo, this.hostName, ws, {
        schedules: this.schedules?.(),
        ...this.envReadiness?.(),
      }),
      suiteName: assignment.suiteName,
      profileName: assignment.profile,
      ...(resolvedRosterSummary ? { resolvedRosterSummary } : {}),
      activeInstructionSetId: settings.activeInstructionSetId,
      resolveRevision: (entryId, rev) => this.repo.libraryEntryRevision(entryId, rev),
      ...(settings.skillRouter.enabled ? { skillRouter: settings.skillRouter } : {}),
      builtinSkillsPolicy: inheritedBuiltinSkills,
      now,
      catalog: this.profileCatalog,
    });
    this.repo.saveLibraryAdoption(childAgent.id, resolved.adoption);

    const promptText = formatAssignmentPrompt({
      assignmentId: assignment.id,
      coordinationId: assignment.coordinationId,
      fromAgentId: assignment.fromAgent.agentId,
      depth: assignment.depth,
      profile: assignment.profile,
      suiteName: assignment.suiteName,
      context: assignment.context,
    });
    this.runtime.startTurn(childAgent.id, { text: promptText, mentions });

    const updated: Assignment = {
      ...assignment,
      toAgent: this.agentRef(childAgent),
      status: "running",
      reason: null,
      completedAt: null,
      updatedAt: now,
    };
    this.repo.saveAssignment(updated);
    this.upsertDelegationItem(updated);
    return childAgent;
  }

  private recordRemoteDispatch(
    assignmentId: string,
    status: "running" | "unknown" | "failed",
    reason: string | null,
    toAgent?: AgentRef,
  ): Assignment {
    return this.repo.write(() => {
      const current = this.repo.assignment(assignmentId);
      if (!current) throw new CommandError("not_found", "Assignment not found");
      // A create receipt describes dispatch only. Cancellation and later execution events win.
      const canAdvance = !current.toAgent && (current.status === "queued" || current.status === "unknown");
      const attachAgent = toAgent && !current.toAgent;
      if (!canAdvance && !attachAgent) return current;
      const now = this.now();
      const updated: Assignment = {
        ...current,
        ...(attachAgent ? { toAgent } : {}),
        ...(canAdvance ? { status, reason, completedAt: status === "failed" ? now : null } : {}),
        updatedAt: now,
      };
      this.repo.saveAssignment(updated);
      this.upsertDelegationItem(updated);
      if (canAdvance && status !== "running") this.propagateUpstreamBlock(updated.coordinationId, updated);
      return updated;
    });
  }

  private recordRemoteReceipt(assignment: Assignment, receipt: Receipt, dataEpoch: string): Assignment {
    const agentId = receipt.result?.agentId;
    if (receipt.status === "accepted" && agentId) {
      const updated = this.recordRemoteDispatch(assignment.id, "running", null, {
        hostId: assignment.targetHostId,
        dataEpoch,
        agentId,
        workspaceId: assignment.targetWorkspaceId,
      });
      // A fast peer can finish before its create receipt links the Agent to this Assignment.
      void this.peers
        .readRemoteAssignmentAgent(assignment.targetHostId, agentId)
        .then((agent) => {
          if (agent && ["idle", "done", "failed", "interrupted"].includes(agent.state)) {
            this.onRemoteAgentState(assignment.targetHostId, agent.id, agent.state, agent.attention);
          }
        })
        .catch(() => {});
      return updated;
    }
    const unknown = receipt.status === "accepted" || receipt.error?.code === "outcome_unknown";
    return this.recordRemoteDispatch(
      assignment.id,
      unknown ? "unknown" : "failed",
      receipt.error?.message ?? (unknown ? "Remote agent identity is unknown" : "Remote Host rejected delegation"),
    );
  }

  /** Blocks ghost delegations from archived, stopping, or already-interrupted parent Agents. */
  private assertParentCanSpawn(fromAgent: Agent | null, callerPrincipal: AgentPrincipal | null): void {
    if (!fromAgent) return;
    if (fromAgent.archived) {
      throw new CommandError("archived", "Parent Agent is archived");
    }
    if (this.runtime.isStopping(fromAgent.id)) {
      throw new CommandError(
        "parent_interrupted",
        "Parent Agent stop was requested; cannot launch new delegated tasks",
      );
    }
    if (
      callerPrincipal !== null &&
      (fromAgent.state === "interrupted" || fromAgent.state === "failed" || fromAgent.state === "unknown")
    ) {
      throw new CommandError(
        "parent_interrupted",
        `Parent Agent is ${fromAgent.state}; cannot launch new delegated tasks`,
      );
    }
  }

  private resolveLocalDelegationScope(
    fromAgent: Agent | null,
    targetWorkspaceId: string,
  ): Exclude<Assignment["scope"], "cross-host"> {
    if (!fromAgent) return "sibling-worktree";
    if (fromAgent.workspaceId === targetWorkspaceId) return "same-workspace";
    const fromWs = this.repo.workspace(fromAgent.workspaceId);
    const targetWs = this.repo.workspace(targetWorkspaceId);
    if (
      fromWs?.git?.gitCommonDir &&
      targetWs?.git?.gitCommonDir &&
      fromWs.git.gitCommonDir === targetWs.git.gitCommonDir
    ) {
      return "sibling-worktree";
    }
    return "project-workspace";
  }

  /** Inspects concrete pending permission/question/gate blocker details for an Agent or Assignment. */
  inspectBlockerDetail(agent: Agent | null, asgn?: Assignment | null): AssignmentBlockerDetail | null {
    if (asgn?.status === "pending_gate") {
      return normalizeAssignmentBlockerDetail({
        kind: "gate",
        summary: asgn.gate === "human" ? "Awaiting human gate approval" : "Awaiting coordinator gate approval",
      });
    }
    if (agent) {
      const items = this.runtime.items(agent.id);
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        if (!item) continue;
        if (item.kind === "permission_request" && item.status === "pending") {
          const detail = item.detail?.trim() || null;
          const summary = detail
            ? `${item.title || "Permission"}: ${detail}`.slice(0, 260)
            : (item.title || "Awaiting permission approval").slice(0, 260);
          return normalizeAssignmentBlockerDetail({
            kind: "approval",
            requestId: item.requestId,
            summary,
            tool: item.title || null,
            command: detail ? detail.slice(0, 300) : null,
            options: item.options.slice(0, 8).map((o) => o.label),
          });
        }
        if (item.kind === "question" && item.status === "pending") {
          const first = item.questions[0];
          return normalizeAssignmentBlockerDetail({
            kind: "question",
            requestId: item.requestId,
            summary: (first?.prompt || "Awaiting answer").slice(0, 260),
            options: first?.options?.slice(0, 8).map((o) => o.label),
          });
        }
      }
      const openQ = this.repo.crossQuestions().find((q) => q.status === "open" && q.fromAgent.agentId === agent.id);
      if (openQ) {
        return normalizeAssignmentBlockerDetail({
          kind: "question",
          questionId: openQ.id,
          summary: openQ.question.slice(0, 260),
          options: openQ.options.slice(0, 8),
        });
      }
    }
    return normalizeAssignmentBlockerDetail(asgn?.blockerDetail);
  }

  /** Concise human-readable blocker preview string for NotificationRecord bodies. */
  describeAgentBlocker(agentId: string): string {
    const agent = this.repo.agent(agentId);
    if (!agent) return "";
    const detail = this.inspectBlockerDetail(
      agent,
      agent.assignmentId ? this.repo.assignment(agent.assignmentId) : null,
    );
    return detail?.summary ?? "";
  }

  /** Handles `agent.delegate` (local same-workspace / sibling-worktree / project-workspace OR cross-Host). */
  prepareDelegate(
    cmd: CommandOf<"agent.delegate">,
    callerPrincipal: AgentPrincipal | null,
  ): Record<string, string> | (() => Promise<Record<string, string>>) {
    const targetHostId = cmd.targetHostId ?? this.hostId;
    const isRemote = targetHostId !== this.hostId;
    if (cmd.createWorktree && !isRemote) {
      if (!this.worktrees) throw new CommandError("unsupported", "Worktree service is not available");
      const baseWsId = cmd.createWorktree.sourceWorkspaceId ?? cmd.targetWorkspaceId;
      const runCreate = this.worktrees.prepareWorktreeCreate(
        {
          type: "worktree.create",
          commandId: `${cmd.commandId}:wt`,
          sourceWorkspaceId: baseWsId,
          branch: cmd.createWorktree.branch,
          createBranch: cmd.createWorktree.createBranch ?? true,
          baseRef: cmd.createWorktree.baseRef ?? null,
          path: cmd.createWorktree.path ?? null,
          name: cmd.createWorktree.name ?? null,
          projectId: null,
          grantToCaller: true,
          carryChanges: cmd.createWorktree.carryChanges ?? "none",
          includeUntracked: cmd.createWorktree.includeUntracked ?? true,
          runBootstrap: cmd.createWorktree.runBootstrap ?? true,
        },
        cmd.fromAgentId ?? callerPrincipal?.agentId ?? null,
      );
      return async () => {
        const wtRes = await runCreate();
        const createdWsId = wtRes.workspaceId ?? cmd.targetWorkspaceId;
        const inner = this.repo.write(() =>
          this.prepareDelegate({ ...cmd, targetWorkspaceId: createdWsId, createWorktree: null }, callerPrincipal),
        );
        const delegateRes = typeof inner === "function" ? await inner() : inner;
        return {
          ...delegateRes,
          workspaceId: createdWsId,
          ...(wtRes.branch ? { branch: wtRes.branch } : {}),
        };
      };
    }

    const now = this.now();
    const fromAgentId = cmd.fromAgentId ?? callerPrincipal?.agentId ?? null;
    const fromAgent = fromAgentId ? this.repo.agent(fromAgentId) : null;
    this.assertParentCanSpawn(fromAgent, callerPrincipal);
    const parentPrincipal = fromAgent ? this.agentAccess.principalForAgent(fromAgent.id) : callerPrincipal;

    const scope: Assignment["scope"] = isRemote
      ? "cross-host"
      : this.resolveLocalDelegationScope(fromAgent, cmd.targetWorkspaceId);

    const depth = (parentPrincipal?.depth ?? 0) + 1;
    const coordinationId = cmd.coordinationId ?? fromAgent?.coordinationId ?? fromAgent?.id ?? newId("cord");
    const suiteName = cmd.suite ?? fromAgent?.suite ?? null;
    const suite = this.resolveSuite(suiteName);
    const targetProfile = cmd.profile ? this.libraryCatalog.getProfile(cmd.profile, suite?.name ?? null) : null;
    const settings = this.repo.librarySettings();
    const { upstreamExecutorsByProfile, upstreamArchetypesByProfile } = this.buildUpstreamContext(
      coordinationId,
      fromAgent,
      suite?.name ?? suiteName,
    );
    const peerCapacity = isRemote ? (this.repo.peerHost(targetHostId)?.capacity ?? null) : null;
    const execution = resolveExecutionWithRouting({
      parent: fromAgent,
      requestedExecutor: cmd.executor,
      requestedModel: cmd.model,
      requestedEffort: cmd.effort,
      requestedFast: cmd.fast,
      suiteName: suite?.name ?? suiteName,
      profile: targetProfile,
      capabilityRouting: settings.capabilityRouting,
      upstreamExecutorsByProfile,
      upstreamArchetypesByProfile,
      composerMemory: readComposerMemory(this.repo),
      workspaceId: cmd.targetWorkspaceId,
      isRemote,
      peerCapacity,
      executors: this.executors,
    });

    this.validateSuiteDelegation({
      parentAgent: fromAgent,
      suite,
      targetProfile: cmd.profile ?? null,
      scope,
    });

    const fromRef: AgentRef = fromAgent
      ? this.agentRef(fromAgent)
      : { hostId: this.hostId, dataEpoch: this.dataEpoch, agentId: "operator", workspaceId: cmd.targetWorkspaceId };

    const rootAgent = fromAgent && parentPrincipal?.rootAgentId ? this.repo.agent(parentPrincipal.rootAgentId) : null;
    const rootAgentRef: AgentRef = rootAgent ? this.agentRef(rootAgent) : fromRef;

    const unresolvedDeps = cmd.dependsOn.filter((depId) => {
      const dep = this.repo.assignment(depId);
      return !dep || dep.status !== "completed";
    });
    const initialStatus: Assignment["status"] =
      unresolvedDeps.length > 0 ? "pending_deps" : cmd.gate !== "auto" ? "pending_gate" : "queued";

    const assignmentId = newId("asgn");
    const dispatchCommandId = isRemote ? newId("c") : null;
    const effectiveMode =
      targetProfile?.access === "read-only"
        ? "read-only"
        : capPermissionMode(cmd.permissionMode, fromAgent?.permissionMode, callerPrincipal !== null);
    const assignment: Assignment = {
      id: assignmentId,
      coordinationId,
      suiteName: suite?.name ?? suiteName,
      suiteDigest: suite?.digest ?? null,
      rootAgent: rootAgentRef,
      parentAssignmentId: cmd.parentAssignmentId ?? fromAgent?.assignmentId ?? null,
      fromAgent: fromRef,
      toAgent: null,
      targetHostId,
      targetWorkspaceId: cmd.targetWorkspaceId,
      scope,
      depth,
      title: cmd.title,
      profile: cmd.profile ?? null,
      archetype: targetProfile?.archetype ?? null,
      executor: execution.executor,
      model: execution.model,
      effort: execution.effort,
      routingSource: execution.routingSource,
      routingReason: execution.routingReason,
      heterogeneousWith: execution.heterogeneousWith,
      degradedReason: execution.degradedReason,
      ...(execution.fast !== undefined ? { fast: execution.fast } : {}),
      permissionMode: effectiveMode,
      dependsOn: cmd.dependsOn,
      gate: cmd.gate,
      context: cmd.context,
      status: initialStatus,
      runId: null,
      latestReportId: null,
      hasExplicitReport: false,
      dispatchCommandId,
      ...(isRemote && cmd.mentions.length ? { dispatchMentions: cmd.mentions } : {}),
      ...(isRemote && callerPrincipal ? { dispatchAuthority: { agentId: callerPrincipal.agentId } } : {}),
      ...(isRemote && cmd.createWorktree ? { remoteCreateWorktree: cmd.createWorktree } : {}),
      reason: null,
      blockerDetail:
        initialStatus === "pending_gate"
          ? {
              kind: "gate",
              summary: cmd.gate === "human" ? "Awaiting human gate approval" : "Awaiting coordinator gate approval",
            }
          : null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    this.repo.saveAssignment(assignment);

    if (initialStatus !== "queued") {
      this.upsertDelegationItem(assignment);
      return { assignmentId, coordinationId, status: initialStatus };
    }

    if (!isRemote) {
      const child = this.launchLocalAssignment(assignment, parentPrincipal, cmd.mentions);
      return { assignmentId, coordinationId, agentId: child.id, status: "running" };
    }

    this.upsertDelegationItem(assignment);

    return () => this.dispatchQueuedRemote(assignment.id);
  }

  private async dispatchQueuedRemote(assignmentId: string): Promise<Record<string, string>> {
    const assignment = this.repo.write(() => {
      const current = this.repo.assignment(assignmentId);
      if (!current) throw new CommandError("not_found", "Assignment not found");
      if (current.status !== "queued" || current.dispatchStarted) return null;
      const started = { ...current, dispatchStarted: true };
      this.repo.saveAssignment(started);
      return started;
    });
    if (!assignment) {
      const current = this.repo.assignment(assignmentId);
      if (!current) throw new CommandError("not_found", "Assignment not found");
      return { assignmentId, status: current.status };
    }
    const { targetHostId, coordinationId, dispatchCommandId } = assignment;
    let resolvedWorkspaceId = assignment.targetWorkspaceId;
    let createdRemoteWorktree = false;
    let remote: { receipt: Receipt; dataEpoch: string };
    try {
      if (!dispatchCommandId) throw new CommandError("peer_unavailable", "Assignment has no dispatch command ID");
      if (assignment.remoteCreateWorktree) {
        const spec = assignment.remoteCreateWorktree;
        const wtRes = await this.peers.createRemoteWorktree(targetHostId, `${dispatchCommandId}-wt`, {
          sourceWorkspaceId: spec.sourceWorkspaceId ?? assignment.targetWorkspaceId,
          branch: spec.branch,
          createBranch: spec.createBranch ?? true,
          baseRef: spec.baseRef ?? null,
          path: spec.path ?? null,
          name: spec.name ?? null,
          projectId: null,
          grantToCaller: true,
          carryChanges: spec.carryChanges ?? "none",
          includeUntracked: spec.includeUntracked ?? true,
          runBootstrap: spec.runBootstrap ?? true,
        });
        if (wtRes.receipt.status !== "accepted" || !wtRes.receipt.result?.workspaceId) {
          throw new CommandError(
            wtRes.receipt.error?.code ?? "peer_worktree_dispatch_forbidden",
            wtRes.receipt.error?.message ?? "Remote Peer Host could not create the requested worktree",
          );
        }
        resolvedWorkspaceId = wtRes.receipt.result.workspaceId;
        createdRemoteWorktree = true;
        this.repo.write(() => {
          const cur = this.repo.assignment(assignmentId);
          if (cur) {
            this.repo.saveAssignment({
              ...cur,
              targetWorkspaceId: resolvedWorkspaceId,
              remoteCreateWorktree: null,
              updatedAt: this.now(),
            });
          }
        });
      }
      const promptText = formatAssignmentPrompt({
        assignmentId,
        coordinationId,
        fromAgentId: assignment.fromAgent.agentId,
        depth: assignment.depth,
        profile: assignment.profile,
        suiteName: assignment.suiteName,
        context: assignment.context,
      });
      remote = await this.peers.dispatchRemoteAgent(
        targetHostId,
        dispatchCommandId,
        {
          workspaceId: resolvedWorkspaceId,
          executor: assignment.executor,
          model: assignment.model,
          effort: assignment.effort,
          ...(assignment.fast !== undefined ? { fast: assignment.fast } : {}),
          permissionMode: assignment.permissionMode ?? "auto",
          parentId: null,
          text: promptText,
          mentions: assignment.dispatchMentions ?? [],
          profile: assignment.profile,
          suite: assignment.suiteName,
          coordinationId,
          assignmentId,
        },
        () => {
          if (this.repo.assignment(assignmentId)?.status !== "queued") return false;
          const authority = assignment.dispatchAuthority;
          if (!authority) return true;
          const principal = this.agentAccess.principalForAgent(authority.agentId);
          if (!principal || principal.readOnly || !principal.allowedPeerHostIds.includes(targetHostId)) {
            throw new CommandError("peer_dispatch_forbidden", "Originating Agent can no longer delegate to this Host");
          }
          return true;
        },
        { allowDerivedWorktree: createdRemoteWorktree },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const definite =
        err instanceof CommandError &&
        (err.code === "peer_unavailable" ||
          err.code === "peer_dispatch_forbidden" ||
          err.code === "peer_worktree_dispatch_forbidden" ||
          err.code === "assignment_cancelled");
      this.recordRemoteDispatch(assignmentId, definite ? "failed" : "unknown", message);
      throw new CommandError(definite ? err.code : "outcome_unknown", message, { assignmentId });
    }
    const latestAsgn = this.repo.assignment(assignmentId) ?? assignment;
    const updated = this.recordRemoteReceipt(latestAsgn, remote.receipt, remote.dataEpoch);
    if (remote.receipt.status !== "accepted" || !remote.receipt.result?.agentId) {
      throw new CommandError(
        remote.receipt.error?.code ?? "outcome_unknown",
        remote.receipt.error?.message ?? "Remote agent identity is unknown",
        { assignmentId },
      );
    }
    return {
      assignmentId,
      coordinationId,
      agentId: remote.receipt.result.agentId,
      workspaceId: resolvedWorkspaceId,
      targetHostId,
      status: updated.status,
    };
  }

  private scheduleRemoteDispatch(assignmentId: string): void {
    this.repo.afterCommit(() => {
      void this.dispatchQueuedRemote(assignmentId).catch((error: unknown) => {
        if (!(error instanceof CommandError)) console.error("[orchestration] Remote dispatch failed:", error);
      });
    });
  }

  /** Handles `assignment.apply`: atomically validates DAG acyclicity + Suite rules and creates/launches nodes. */
  applyDag(
    cmd: CommandOf<"assignment.apply">,
    callerPrincipal: AgentPrincipal | null,
  ): Record<string, string> | (() => Promise<Record<string, string>>) {
    const localCreateNodes = cmd.nodes.flatMap((n) =>
      n.createWorktree && (n.targetHostId ?? this.hostId) === this.hostId
        ? [{ node: n, createWorktree: n.createWorktree }]
        : [],
    );
    if (localCreateNodes.length > 0) {
      const worktrees = this.worktrees;
      if (!worktrees) throw new CommandError("unsupported", "Worktree service is not available");
      const fromAgentId = cmd.fromAgentId ?? callerPrincipal?.agentId ?? null;
      const runners = localCreateNodes.map(({ node: n, createWorktree: wt }) => ({
        key: n.key,
        run: worktrees.prepareWorktreeCreate(
          {
            type: "worktree.create",
            commandId: `${cmd.commandId}:wt:${n.key}`,
            sourceWorkspaceId: wt.sourceWorkspaceId ?? n.targetWorkspaceId,
            branch: wt.branch,
            createBranch: wt.createBranch ?? true,
            baseRef: wt.baseRef ?? null,
            path: wt.path ?? null,
            name: wt.name ?? null,
            projectId: null,
            grantToCaller: true,
            carryChanges: wt.carryChanges ?? "none",
            includeUntracked: wt.includeUntracked ?? true,
            runBootstrap: wt.runBootstrap ?? true,
          },
          fromAgentId,
        ),
      }));
      return async () => {
        const resolvedWsByKey = new Map<string, string>();
        for (const r of runners) {
          const wtRes = await r.run();
          if (wtRes.workspaceId) resolvedWsByKey.set(r.key, wtRes.workspaceId);
        }
        const rewrittenNodes = cmd.nodes.map((n) => {
          const wsId = resolvedWsByKey.get(n.key);
          return wsId ? { ...n, targetWorkspaceId: wsId, createWorktree: null } : n;
        });
        const inner = this.repo.write(() => this.applyDag({ ...cmd, nodes: rewrittenNodes }, callerPrincipal));
        return typeof inner === "function" ? await inner() : inner;
      };
    }

    const keys = new Set<string>();
    for (const n of cmd.nodes) {
      if (keys.has(n.key)) throw new CommandError("duplicate_key", `Duplicate DAG node key: ${n.key}`);
      keys.add(n.key);
    }
    for (const n of cmd.nodes) {
      for (const dep of n.dependsOnKeys) {
        if (!keys.has(dep))
          throw new CommandError("invalid_dependency", `Node ${n.key} depends on missing key: ${dep}`);
      }
    }
    const cycle = detectDagCycles(cmd.nodes.map((n) => ({ id: n.key, dependsOn: n.dependsOnKeys })));
    if (cycle) {
      throw new CommandError("dag_cycle_detected", `DAG cycle detected: ${cycle.join(" -> ")}`);
    }

    const fromAgentId = cmd.fromAgentId ?? callerPrincipal?.agentId ?? null;
    const fromAgent = fromAgentId ? this.repo.agent(fromAgentId) : null;
    this.assertParentCanSpawn(fromAgent, callerPrincipal);
    const parentPrincipal = fromAgent ? this.agentAccess.principalForAgent(fromAgent.id) : callerPrincipal;
    const coordinationId = cmd.coordinationId ?? fromAgent?.coordinationId ?? fromAgent?.id ?? newId("cord");
    const suiteName = cmd.suite ?? fromAgent?.suite ?? null;
    const suite = this.resolveSuite(suiteName);
    const depth = (parentPrincipal?.depth ?? 0) + 1;

    if (suite?.orchestration.worktreePolicy === "parallel-writes-require-worktree") {
      // Writers sharing a target must be ordered by a dependency path in either direction.
      const dependencies = new Map(cmd.nodes.map((n) => [n.key, n.dependsOnKeys]));
      const ancestors = new Map<string, Set<string>>();
      const upstream = (key: string): Set<string> => {
        const cached = ancestors.get(key);
        if (cached) return cached;
        const result = new Set<string>();
        for (const dep of dependencies.get(key) ?? []) {
          result.add(dep);
          for (const predecessor of upstream(dep)) result.add(predecessor);
        }
        ancestors.set(key, result);
        return result;
      };
      const writers = cmd.nodes.filter((n) => this.writesWorkspace(n.profile, suite.name, n.permissionMode));
      for (const [index, node] of writers.entries()) {
        for (const other of writers.slice(0, index)) {
          if (
            (node.targetHostId ?? this.hostId) !== (other.targetHostId ?? this.hostId) ||
            node.targetWorkspaceId !== other.targetWorkspaceId ||
            upstream(node.key).has(other.key) ||
            upstream(other.key).has(node.key)
          )
            continue;
          throw new CommandError(
            "worktree_required_for_parallel_writes",
            `Suite "${suite.name}" requires concurrent write tasks (${other.key}, ${node.key}) to use separate worktrees or declare a dependency.`,
          );
        }
      }
    }

    const keyToId = new Map<string, string>();
    for (const n of cmd.nodes) keyToId.set(n.key, newId("asgn"));

    const firstNode = cmd.nodes[0];
    if (!firstNode) {
      throw new CommandError("invalid", "DAG must contain at least one node");
    }
    const now = this.now();
    const fromRef: AgentRef = fromAgent
      ? this.agentRef(fromAgent)
      : {
          hostId: this.hostId,
          dataEpoch: this.dataEpoch,
          agentId: "operator",
          workspaceId: firstNode.targetWorkspaceId,
        };
    const rootAgent = fromAgent && parentPrincipal?.rootAgentId ? this.repo.agent(parentPrincipal.rootAgentId) : null;
    const rootRef: AgentRef = rootAgent ? this.agentRef(rootAgent) : fromRef;

    const settings = this.repo.librarySettings();
    const composerMemory = readComposerMemory(this.repo);
    const { upstreamExecutorsByProfile, upstreamArchetypesByProfile } = this.buildUpstreamContext(
      coordinationId,
      fromAgent,
      suite?.name ?? suiteName,
    );
    const sortedNodes = topoSortDagNodes(cmd.nodes);
    const plannedByKey = new Map<string, Assignment>();

    for (const n of sortedNodes) {
      const targetHostId = n.targetHostId ?? this.hostId;
      const isRemote = targetHostId !== this.hostId;
      const scope: Assignment["scope"] = isRemote
        ? "cross-host"
        : this.resolveLocalDelegationScope(fromAgent, n.targetWorkspaceId);
      this.validateSuiteDelegation({
        parentAgent: fromAgent,
        suite,
        targetProfile: n.profile ?? null,
        scope,
      });

      const nodeId = keyToId.get(n.key);
      if (!nodeId) {
        throw new CommandError("invalid", `Unknown DAG node key: ${n.key}`);
      }
      const dependsOn = n.dependsOnKeys.flatMap((k) => {
        const depId = keyToId.get(k);
        return depId ? [depId] : [];
      });
      const status: Assignment["status"] =
        dependsOn.length > 0 ? "pending_deps" : n.gate !== "auto" ? "pending_gate" : "queued";
      const nodeProfile = n.profile ? this.libraryCatalog.getProfile(n.profile, suite?.name ?? null) : null;
      const peerCapacity = isRemote ? (this.repo.peerHost(targetHostId)?.capacity ?? null) : null;
      const execution = resolveExecutionWithRouting({
        parent: fromAgent,
        requestedExecutor: n.executor,
        requestedModel: n.model,
        requestedEffort: n.effort,
        requestedFast: n.fast,
        suiteName: suite?.name ?? suiteName,
        profile: nodeProfile,
        capabilityRouting: settings.capabilityRouting,
        upstreamExecutorsByProfile,
        upstreamArchetypesByProfile,
        composerMemory,
        workspaceId: n.targetWorkspaceId,
        isRemote,
        peerCapacity,
        executors: this.executors,
      });

      if (n.profile) {
        let set = upstreamExecutorsByProfile.get(n.profile);
        if (!set) {
          set = new Set();
          upstreamExecutorsByProfile.set(n.profile, set);
        }
        set.add(execution.executor);
        if (!upstreamArchetypesByProfile.has(n.profile)) {
          upstreamArchetypesByProfile.set(n.profile, nodeProfile?.archetype ?? null);
        }
      }

      const effectiveNodeMode =
        nodeProfile?.access === "read-only"
          ? "read-only"
          : capPermissionMode(n.permissionMode, fromAgent?.permissionMode, callerPrincipal !== null);
      plannedByKey.set(n.key, {
        id: nodeId,
        coordinationId,
        suiteName: suite?.name ?? suiteName,
        suiteDigest: suite?.digest ?? null,
        rootAgent: rootRef,
        parentAssignmentId: fromAgent?.assignmentId ?? null,
        fromAgent: fromRef,
        toAgent: null,
        targetHostId,
        targetWorkspaceId: n.targetWorkspaceId,
        scope,
        depth,
        title: n.title,
        profile: n.profile ?? null,
        archetype: nodeProfile?.archetype ?? null,
        executor: execution.executor,
        model: execution.model,
        effort: execution.effort,
        routingSource: execution.routingSource,
        routingReason: execution.routingReason,
        heterogeneousWith: execution.heterogeneousWith,
        degradedReason: execution.degradedReason,
        ...(execution.fast !== undefined ? { fast: execution.fast } : {}),
        permissionMode: effectiveNodeMode,
        dependsOn,
        gate: n.gate,
        context: n.context,
        status,
        runId: null,
        latestReportId: null,
        hasExplicitReport: false,
        dispatchCommandId: isRemote ? newId("c") : null,
        ...(isRemote && n.mentions.length ? { dispatchMentions: n.mentions } : {}),
        ...(isRemote && callerPrincipal ? { dispatchAuthority: { agentId: callerPrincipal.agentId } } : {}),
        ...(isRemote && n.createWorktree ? { remoteCreateWorktree: n.createWorktree } : {}),
        reason: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      });
    }

    const planned: Assignment[] = cmd.nodes.flatMap((n) => {
      const asgn = plannedByKey.get(n.key);
      return asgn ? [asgn] : [];
    });

    for (const asgn of planned) {
      this.repo.saveAssignment(asgn);
      this.upsertDelegationItem(asgn);
    }

    for (const asgn of planned) {
      if (asgn.status !== "queued") continue;
      if (asgn.targetHostId === this.hostId) this.launchLocalAssignment(asgn, parentPrincipal);
      else this.scheduleRemoteDispatch(asgn.id);
    }

    return {
      coordinationId,
      count: String(planned.length),
      assignmentIds: planned.map((a) => a.id).join(","),
    };
  }

  /** Approves a `pending_gate` Assignment and launches it. */
  approveAssignment(
    assignmentId: string,
    callerPrincipal: AgentPrincipal | null,
  ): Record<string, string> | (() => Promise<Record<string, string>>) {
    const asgn = this.repo.assignment(assignmentId);
    if (!asgn) throw new CommandError("not_found", "Assignment not found");
    if (asgn.status !== "pending_gate") {
      throw new CommandError("invalid_state", `Assignment status is ${asgn.status} and cannot be approved`);
    }
    if (callerPrincipal && (asgn.gate === "human" || asgn.fromAgent.agentId !== callerPrincipal.agentId)) {
      throw new CommandError("forbidden", "This assignment requires approval by its authorized coordinator or a human");
    }
    const parentPrincipal =
      asgn.fromAgent.agentId !== "operator" ? this.agentAccess.principalForAgent(asgn.fromAgent.agentId) : null;
    if (asgn.targetHostId === this.hostId) {
      const child = this.launchLocalAssignment({ ...asgn, status: "queued" }, parentPrincipal);
      return { assignmentId: asgn.id, agentId: child.id, status: "running" };
    }
    const queued: Assignment = { ...asgn, status: "queued", reason: null, updatedAt: this.now() };
    this.repo.saveAssignment(queued);
    this.upsertDelegationItem(queued);
    return () => this.dispatchQueuedRemote(asgn.id);
  }

  /** Retries a failed, cancelled, unknown, partial, or blocked Assignment by launching a clean child Agent in place. */
  retryAssignment(
    assignmentId: string,
    callerPrincipal: AgentPrincipal | null,
  ): Record<string, string> | (() => Promise<Record<string, string>>) {
    const asgn = this.repo.assignment(assignmentId);
    if (!asgn) throw new CommandError("not_found", "Assignment not found");
    if (asgn.status === "running" || asgn.status === "completed") {
      throw new CommandError("invalid_state", `Assignment status is ${asgn.status} and cannot be retried`);
    }
    if (asgn.dependsOn.length > 0) {
      const unresolved = asgn.dependsOn.filter((depId) => this.repo.assignment(depId)?.status !== "completed");
      if (unresolved.length > 0) {
        throw new CommandError("dependencies_unfinished", "Upstream dependencies are not complete yet; cannot retry");
      }
    }
    const now = this.now();
    if (asgn.targetHostId !== this.hostId) {
      const prevRemoteId = asgn.toAgent?.agentId ?? null;
      const reset: Assignment = {
        ...asgn,
        toAgent: null,
        status: "queued",
        dispatchCommandId: newId("c"),
        dispatchStarted: false,
        remoteCancelPending: false,
        latestReportId: null,
        hasExplicitReport: false,
        reason: null,
        blockerDetail: null,
        completedAt: null,
        updatedAt: now,
      };
      this.repo.saveAssignment(reset);
      this.upsertDelegationItem(reset);
      return async () => {
        if (prevRemoteId) {
          await this.peers.stopRemoteAgent(asgn.targetHostId, prevRemoteId).catch(() => {});
        }
        return this.dispatchQueuedRemote(asgn.id);
      };
    }

    // Detach previous local child agent from this assignment (preserving its history) and stop if somehow still active.
    if (asgn.toAgent && asgn.toAgent.hostId === this.hostId) {
      const prevAgent = this.repo.agent(asgn.toAgent.agentId);
      if (prevAgent) {
        this.checkWorkspaceWriter(asgn, this.resolveSuite(asgn.suiteName));
        if (this.runtime.isActive(prevAgent.id)) {
          void this.runtime.stop(prevAgent.id, undefined, { forceOnCancelError: true }).catch(() => {});
        }
        if (prevAgent.assignmentId === asgn.id) {
          this.repo.saveAgent({ ...prevAgent, assignmentId: null, updatedAt: now });
        }
      }
    }

    const parentPrincipal =
      asgn.fromAgent.agentId !== "operator"
        ? (this.agentAccess.principalForAgent(asgn.fromAgent.agentId) ?? callerPrincipal)
        : callerPrincipal;
    const reset: Assignment = {
      ...asgn,
      toAgent: null,
      status: "queued",
      latestReportId: null,
      hasExplicitReport: false,
      reason: null,
      completedAt: null,
      updatedAt: now,
    };
    const child = this.launchLocalAssignment(reset, parentPrincipal);
    return { assignmentId: asgn.id, agentId: child.id, status: "running" };
  }

  /** Cancels an Assignment (and optionally cascades to descendants and stops active local or remote agents). */
  cancelAssignment(
    assignmentId: string,
    cascade: boolean,
  ): Record<string, string> | (() => Promise<Record<string, string>>) {
    const root = this.repo.assignment(assignmentId);
    if (!root) throw new CommandError("not_found", "Assignment not found");
    const all = this.repo.assignmentsByCoordination(root.coordinationId);
    const byId = new Map(all.map((a) => [a.id, a]));
    const toCancel = new Set<string>([root.id]);
    if (cascade) {
      let added = true;
      while (added) {
        added = false;
        for (const a of all) {
          if (toCancel.has(a.id)) continue;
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
    const now = this.now();
    let cancelledCount = 0;
    const remoteStops: Array<{ assignmentId: string; hostId: string; agentId: string }> = [];
    for (const id of toCancel) {
      const a = byId.get(id);
      if (!a || ["completed", "failed", "cancelled"].includes(a.status)) continue;
      const isRemoteStop = a.targetHostId !== this.hostId && Boolean(a.toAgent?.agentId);
      const cancelled: Assignment = {
        ...a,
        status: "cancelled",
        reason:
          a.targetHostId === this.hostId
            ? "Cancelled by coordinator/operator"
            : isRemoteStop
              ? "Cancelled by coordinator/operator; stopping remote Agent"
              : "Cancelled locally before remote dispatch",
        updatedAt: now,
        completedAt: now,
      };
      this.repo.saveAssignment(cancelled);
      this.upsertDelegationItem(cancelled);
      cancelledCount++;
      if (!cascade) {
        this.propagateUpstreamBlock(cancelled.coordinationId, cancelled);
      }
      if (a.toAgent && a.toAgent.hostId === this.hostId) {
        this.agentAccess.revokeSession(a.toAgent.agentId);
        if (this.runtime.isActive(a.toAgent.agentId)) {
          void this.runtime.stop(a.toAgent.agentId, undefined, { forceOnCancelError: true }).catch(() => {});
        }
      } else if (isRemoteStop && a.toAgent) {
        remoteStops.push({ assignmentId: a.id, hostId: a.targetHostId, agentId: a.toAgent.agentId });
      }
    }
    if (remoteStops.length === 0) {
      return { cancelledCount: String(cancelledCount) };
    }
    return async () => {
      let pendingRemote = 0;
      for (const item of remoteStops) {
        const stopped = await this.peers.stopRemoteAgent(item.hostId, item.agentId);
        this.repo.write(() => {
          const cur = this.repo.assignment(item.assignmentId);
          if (!cur) return;
          const next: Assignment = {
            ...cur,
            remoteCancelPending: !stopped,
            reason: stopped
              ? "Cancelled by coordinator/operator"
              : "Cancelled locally; peer Host unreachable to confirm stop",
            updatedAt: this.now(),
          };
          this.repo.saveAssignment(next);
          this.upsertDelegationItem(next);
        });
        if (!stopped) pendingRemote++;
      }
      return {
        cancelledCount: String(cancelledCount),
        ...(pendingRemote > 0 ? { remoteCancelPending: String(pendingRemote) } : {}),
      };
    };
  }

  /** Reconciles an `unknown`, `partial`, or desynced Assignment (local runtime/history or cross-Host receipt lookup). */
  prepareReconcileAssignment(assignmentId: string): () => Promise<Record<string, string>> {
    const initial = this.repo.assignment(assignmentId);
    if (!initial) throw new CommandError("not_found", "Assignment not found");
    return async () => {
      const asgn = this.repo.assignment(assignmentId);
      if (!asgn) throw new CommandError("not_found", "Assignment not found");
      if (asgn.targetHostId === this.hostId) {
        if (asgn.status === "queued" && asgn.reason === WAITING_FOR_WORKSPACE) {
          this.repo.write(() => this.resumeWorkspaceWriters(asgn.targetWorkspaceId));
          const current = this.repo.assignment(asgn.id) ?? asgn;
          return {
            assignmentId: current.id,
            status: current.status,
            ...(current.toAgent ? { agentId: current.toAgent.agentId } : {}),
          };
        }
        const agent = asgn.toAgent ? this.repo.agent(asgn.toAgent.agentId) : null;
        if (!agent) {
          const now = this.now();
          this.repo.write(() => {
            const failed: Assignment = {
              ...asgn,
              status: "failed",
              reason: "Child Agent not found",
              updatedAt: now,
              completedAt: asgn.completedAt ?? now,
            };
            this.repo.saveAssignment(failed);
            this.upsertDelegationItem(failed);
            this.propagateUpstreamBlock(failed.coordinationId, failed);
          });
          return { assignmentId: asgn.id, status: "failed" };
        }

        const liveActive = this.runtime.isActive(agent.id) || this.runtime.isStarting(agent.id);
        const turns = this.repo.turns(agent.id);
        const hasUnsettledTurn = turns.some((t) => t.status === "unknown" || (!liveActive && t.status === "running"));
        if (!liveActive && (agent.state === "unknown" || hasUnsettledTurn)) {
          await this.runtime.reconcileUnknown(agent.id).catch(() => null);
        }

        let resolvedStatus: Assignment["status"] = asgn.status;
        this.repo.write(() => {
          const latestAsgn = this.repo.assignment(asgn.id) ?? asgn;
          const freshAgent = this.repo.agent(agent.id);
          const latestTurn = this.repo.latestTurn(agent.id);
          const now = this.now();
          const activeNow = this.runtime.isActive(agent.id) || this.runtime.isStarting(agent.id);
          let nextStatus: Assignment["status"];
          let nextReason: string | null = latestAsgn.reason;

          if (!freshAgent) {
            nextStatus = "failed";
            nextReason = "Child Agent not found";
          } else if (freshAgent.archived) {
            nextStatus = "cancelled";
            nextReason = "Child Agent is archived";
          } else if (activeNow) {
            nextStatus = freshAgent.attention ? "blocked" : "running";
            nextReason =
              freshAgent.attention === "approval"
                ? "Awaiting permission approval"
                : freshAgent.attention === "question"
                  ? "Awaiting user answer"
                  : null;
          } else if (freshAgent.state === "idle" || freshAgent.state === "done" || latestTurn?.status === "completed") {
            nextStatus = "completed";
            nextReason = null;
          } else if (freshAgent.state === "failed" || latestTurn?.status === "failed") {
            nextStatus = "failed";
            nextReason = latestTurn?.message ?? latestAsgn.reason ?? "Child Agent execution failed";
          } else if (freshAgent.state === "interrupted" || latestTurn?.status === "interrupted") {
            nextStatus = "cancelled";
            nextReason = latestTurn?.message ?? "Child Agent was stopped or interrupted";
          } else if (freshAgent.state === "waiting" || freshAgent.attention) {
            nextStatus = "blocked";
            nextReason = freshAgent.attention === "approval" ? "Awaiting permission approval" : "Awaiting user answer";
          } else {
            nextStatus = "unknown";
            nextReason = latestTurn?.message ?? "Child Agent outcome unknown";
          }

          resolvedStatus = nextStatus;
          const updated: Assignment = {
            ...latestAsgn,
            status: nextStatus,
            reason: nextReason,
            updatedAt: now,
            completedAt:
              nextStatus === "completed" || nextStatus === "failed" || nextStatus === "cancelled"
                ? (latestAsgn.completedAt ?? now)
                : null,
          };
          this.repo.saveAssignment(updated);
          this.upsertDelegationItem(updated);
          if (nextStatus === "completed") {
            this.advanceDependentAssignments(updated.coordinationId, updated.id, updated.latestReportId);
          } else if (nextStatus === "failed" || nextStatus === "cancelled" || nextStatus === "unknown") {
            this.propagateUpstreamBlock(updated.coordinationId, updated);
          }
        });
        return { assignmentId: asgn.id, status: resolvedStatus };
      }

      let updated = asgn;
      if (!updated.toAgent) {
        const remote = await this.peers.reconcileRemoteAssignment(asgn);
        if (remote?.receipt) {
          updated = this.recordRemoteReceipt(asgn, remote.receipt, remote.dataEpoch);
        }
      }
      if (updated.toAgent) {
        const remoteAgent = await this.peers
          .readRemoteAssignmentAgent(updated.targetHostId, updated.toAgent.agentId)
          .catch(() => null);
        if (remoteAgent) {
          this.onRemoteAgentState(updated.targetHostId, remoteAgent.id, remoteAgent.state, remoteAgent.attention);
        }
        const remoteReports = await this.peers
          .fetchRemoteAgentReports(updated.targetHostId, updated.toAgent.agentId)
          .catch(() => []);
        for (const rep of remoteReports) {
          this.onRemoteReport(updated.targetHostId, rep);
        }
        updated = this.repo.assignment(asgn.id) ?? updated;
      }
      return {
        assignmentId: updated.id,
        status: updated.status,
        ...(updated.toAgent ? { agentId: updated.toAgent.agentId } : {}),
      };
    };
  }

  /** Handles `agent.report`, appends structured report card, and advances dependent DAG nodes automatically! */
  submitReport(cmd: CommandOf<"agent.report">): Record<string, string> {
    const agent = this.repo.agent(cmd.agentId);
    if (!agent) throw new CommandError("not_found", "Agent not found");
    const assignmentId = cmd.assignmentId ?? agent.assignmentId ?? null;
    const assignment = assignmentId ? this.repo.assignment(assignmentId) : null;
    const now = this.now();
    const report: AgentReport = {
      id: newId("rep"),
      coordinationId: assignment?.coordinationId ?? agent.coordinationId ?? null,
      assignmentId: assignment?.id ?? null,
      agentId: agent.id,
      turnId: this.repo.latestTurn(agent.id)?.id ?? null,
      status: cmd.status,
      summary: cmd.summary,
      findings: cmd.findings,
      artifacts: cmd.artifacts,
      nextAction: cmd.nextAction ?? null,
      createdAt: now,
    };
    this.repo.saveReport(report);

    const card = {
      kind: "agent_report" as const,
      reportId: report.id,
      assignmentId: report.assignmentId,
      status: report.status,
      summary: report.summary,
      findings: report.findings,
      artifacts: report.artifacts,
      nextAction: report.nextAction,
    };
    this.appendConversationItem(agent.id, card);
    if (assignment && assignment.fromAgent.hostId === this.hostId && assignment.fromAgent.agentId !== agent.id) {
      this.appendConversationItem(assignment.fromAgent.agentId, card);
    }

    if (assignment) {
      const nextStatus: Assignment["status"] =
        cmd.status === "done"
          ? "completed"
          : cmd.status === "partial"
            ? "partial"
            : cmd.status === "blocked"
              ? "blocked"
              : "failed";
      const updated: Assignment = {
        ...assignment,
        status: nextStatus,
        latestReportId: report.id,
        hasExplicitReport: true,
        reason: nextStatus === "completed" ? null : report.summary.slice(0, 200),
        updatedAt: now,
        completedAt: nextStatus === "completed" || nextStatus === "failed" ? now : assignment.completedAt,
      };
      this.repo.saveAssignment(updated);
      this.upsertDelegationItem(updated);
      if (nextStatus === "completed") {
        this.advanceDependentAssignments(updated.coordinationId, updated.id, report.id);
      } else if (nextStatus === "failed") {
        this.propagateUpstreamBlock(updated.coordinationId, updated);
      }
    }

    return { reportId: report.id, ...(assignment ? { assignmentId: assignment.id } : {}) };
  }

  /** Automatically unlocks downstream `pending_deps` (or upstream-blocked) DAG nodes once all upstream `dependsOn` complete. */
  private advanceDependentAssignments(coordinationId: string, completedId: string, reportId: string | null): void {
    const all = this.repo.assignmentsByCoordination(coordinationId);
    const byId = new Map(all.map((a) => [a.id, a]));
    for (const candidate of all) {
      const waitingOnUpstream =
        candidate.status === "pending_deps" ||
        (candidate.status === "blocked" && candidate.toAgent === null && candidate.dependsOn.length > 0);
      if (!waitingOnUpstream) continue;
      if (!candidate.dependsOn.includes(completedId)) continue;
      const allDone = candidate.dependsOn.every((depId) => byId.get(depId)?.status === "completed");
      if (!allDone) continue;

      // Inject reference-first upstream report pointers automatically!
      const extraRefs: ContextBundle["refs"] = [];
      for (const depId of candidate.dependsOn) {
        const dep = byId.get(depId);
        const repId = dep?.latestReportId ?? (depId === completedId ? reportId : null);
        if (repId && !candidate.context.refs.some((r) => r.kind === "report" && r.reportId === repId)) {
          extraRefs.push({ kind: "report", assignmentId: depId, reportId: repId });
        }
      }
      const enriched: Assignment = {
        ...candidate,
        context: { ...candidate.context, refs: [...candidate.context.refs, ...extraRefs] },
        status: candidate.gate !== "auto" ? "pending_gate" : "queued",
        reason: null,
        updatedAt: this.now(),
      };
      this.repo.saveAssignment(enriched);
      this.upsertDelegationItem(enriched);
      if (enriched.status !== "queued") continue;
      if (enriched.targetHostId === this.hostId) this.launchReadyDependent(enriched);
      else this.scheduleRemoteDispatch(enriched.id);
    }
  }

  private launchReadyDependent(assignment: Assignment): void {
    try {
      const parentPrincipal =
        assignment.fromAgent.agentId !== "operator"
          ? this.agentAccess.principalForAgent(assignment.fromAgent.agentId)
          : null;
      this.launchLocalAssignment(assignment, parentPrincipal);
    } catch (err) {
      if (err instanceof CommandError && err.code === "worktree_required_for_parallel_writes") {
        if (assignment.reason !== WAITING_FOR_WORKSPACE) {
          const queued = { ...assignment, reason: WAITING_FOR_WORKSPACE, updatedAt: this.now() };
          this.repo.saveAssignment(queued);
          this.upsertDelegationItem(queued);
        }
        return;
      }
      const now = this.now();
      const failed: Assignment = {
        ...assignment,
        status: "failed",
        reason: `Failed to start downstream subtask: ${err instanceof Error ? err.message : String(err)}`,
        updatedAt: now,
        completedAt: now,
      };
      this.repo.saveAssignment(failed);
      this.upsertDelegationItem(failed);
      this.propagateUpstreamBlock(failed.coordinationId, failed);
    }
  }

  private resumeWorkspaceWriters(workspaceId: string): void {
    for (const assignment of this.repo.queuedLocalAssignments(this.hostId, workspaceId)) {
      if (assignment.reason === WAITING_FOR_WORKSPACE) this.launchReadyDependent(assignment);
    }
  }

  /** Handles `agent.ask` cross-Agent structured question. */
  askQuestion(cmd: CommandOf<"agent.ask">): Record<string, string> {
    const from = this.repo.agent(cmd.fromAgentId);
    const to = this.repo.agent(cmd.toAgentId);
    if (!from || !to) throw new CommandError("not_found", "Asking or target Agent not found");
    const now = this.now();
    const q: CrossAgentQuestion = {
      id: newId("xq"),
      coordinationId: cmd.coordinationId ?? from.coordinationId ?? to.coordinationId ?? null,
      assignmentId: cmd.assignmentId ?? from.assignmentId ?? null,
      fromAgent: this.agentRef(from),
      toAgent: this.agentRef(to),
      question: cmd.question,
      options: cmd.options,
      blocking: cmd.blocking,
      status: "open",
      reply: null,
      repliedBy: null,
      createdAt: now,
      answeredAt: null,
    };
    this.repo.saveCrossQuestion(q);
    this.upsertCrossQuestionItem(from.id, q);
    if (to.id !== from.id) this.upsertCrossQuestionItem(to.id, q);
    return { questionId: q.id };
  }

  /** Handles `agent.reply` to resolve an open CrossAgentQuestion and update cards in place. */
  replyQuestion(cmd: CommandOf<"agent.reply">, authorityId: string): Record<string, string> {
    const q = this.repo.crossQuestion(cmd.questionId);
    if (!q) throw new CommandError("not_found", "Cross-Agent question not found");
    if (q.status !== "open") throw new CommandError("invalid_state", "Question is already closed or answered");
    const now = this.now();
    const updated: CrossAgentQuestion = {
      ...q,
      status: "answered",
      reply: cmd.reply,
      repliedBy: authorityId,
      answeredAt: now,
    };
    this.repo.saveCrossQuestion(updated);
    this.upsertCrossQuestionItem(updated.fromAgent.agentId, updated);
    if (updated.toAgent.agentId !== updated.fromAgent.agentId) {
      this.upsertCrossQuestionItem(updated.toAgent.agentId, updated);
    }
    return { questionId: updated.id, status: "answered" };
  }

  /** Handles `agent.handoff`: creates or updates a target Agent with full adoption and optional CarriedContextBundle. */
  handoff(cmd: CommandOf<"agent.handoff">, callerPrincipal: AgentPrincipal | null): Record<string, string> {
    const ws = this.repo.workspace(cmd.targetWorkspaceId);
    if (!ws) throw new CommandError("not_found", "Handoff target workspace not found");
    if (ws.archived) throw new CommandError("archived", "Handoff target workspace is archived");
    if (ws.unavailable) throw new CommandError("workspace_unavailable", ws.unavailable);
    const fromAgentId = cmd.fromAgentId ?? callerPrincipal?.agentId ?? null;
    const fromAgent = fromAgentId ? this.repo.agent(fromAgentId) : null;
    const filesNote = cmd.files.length ? `\n\nRelevant files:\n${cmd.files.map((f) => `- ${f}`).join("\n")}` : "";
    const text = `[Handoff Summary]\n${cmd.summary}${filesNote}`;
    if (cmd.targetAgentId) {
      const target = this.repo.agent(cmd.targetAgentId);
      if (!target) throw new CommandError("not_found", "Handoff target Agent not found");
      if (target.archived) throw new CommandError("archived", "Handoff target Agent is archived");
      const turn = this.runtime.startTurn(target.id, { text, mentions: [] });
      return { agentId: target.id, turnId: turn.id };
    }
    this.assertParentCanSpawn(fromAgent, callerPrincipal);
    const fallbackExecutor = this.executors.list().find((e) => e.readiness.status === "ready")?.id ?? null;
    if (!cmd.executor && !fromAgent?.executor && !fallbackExecutor) {
      throw new CommandError("executor_not_ready", "No available executor");
    }
    const targetProfile = cmd.profile ? this.libraryCatalog.getProfile(cmd.profile, null) : null;
    const settings = this.repo.librarySettings();
    const execution = resolveExecutionWithRouting({
      parent: fromAgent,
      requestedExecutor: cmd.executor,
      fallbackExecutor,
      requestedModel: cmd.model,
      requestedEffort: cmd.effort,
      requestedFast: cmd.fast,
      profile: targetProfile,
      capabilityRouting: settings.capabilityRouting,
      composerMemory: readComposerMemory(this.repo),
      workspaceId: ws.id,
      isRemote: false,
      executors: this.executors,
    });
    const now = this.now();
    const handoffPermissionMode: Agent["permissionMode"] =
      targetProfile?.access === "read-only"
        ? "read-only"
        : capPermissionMode(
            cmd.permissionMode ?? fromAgent?.permissionMode ?? "auto",
            fromAgent?.permissionMode,
            callerPrincipal !== null,
          );
    const inheritedPeers =
      handoffPermissionMode !== "read-only" && callerPrincipal && callerPrincipal.allowedPeerHostIds.length > 0
        ? [...callerPrincipal.allowedPeerHostIds]
        : undefined;
    const inheritedBuiltinSkills = normalizeBuiltinSkillsPolicy(
      fromAgent ? fromAgent.builtinSkills : settings.builtinSkills,
    );
    const agent: Agent = {
      id: newId("a"),
      workspaceId: ws.id,
      title: cmd.title?.trim() || `Handoff: ${cmd.summary.slice(0, 60)}`,
      titleSource: cmd.title?.trim() ? "user" : "default",
      executor: execution.executor,
      model: execution.model,
      effort: execution.effort,
      ...(execution.fast !== undefined ? { fast: execution.fast } : {}),
      ...(execution.authBindingOverride !== undefined ? { authBindingOverride: execution.authBindingOverride } : {}),
      permissionMode: handoffPermissionMode,
      ...(inheritedPeers ? { allowedPeerHostIds: inheritedPeers } : {}),
      parentId: null,
      ...(callerPrincipal ? { spawnedByAgentId: callerPrincipal.agentId } : {}),
      forkOf: fromAgentId,
      forkMode: cmd.includeContextBundle ? "context_carry" : null,
      profile: cmd.profile ?? null,
      suite: null,
      ...(isAllBuiltinSkillsEnabled(inheritedBuiltinSkills) ? {} : { builtinSkills: inheritedBuiltinSkills }),
      coordinationId: fromAgent?.coordinationId ?? callerPrincipal?.rootAgentId ?? null,
      assignmentId: null,
      state: "pending",
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: null,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.saveAgent(agent);

    const resolved = resolveAgentAdoption({
      workspaceId: ws.id,
      executor: agent.executor,
      cliVersion: this.cliVersion,
      libraryEntries: this.repo.library(),
      readOnly: agent.permissionMode === "read-only",
      guidanceScenario: agent.profile ? "orchestration" : "default",
      envContext: collectWorkspaceEnvContext(this.repo, this.hostName, ws, {
        schedules: this.schedules?.(),
        ...this.envReadiness?.(),
      }),
      suiteName: null,
      profileName: agent.profile ?? null,
      activeInstructionSetId: settings.activeInstructionSetId,
      resolveRevision: (entryId, rev) => this.repo.libraryEntryRevision(entryId, rev),
      ...(settings.skillRouter.enabled ? { skillRouter: settings.skillRouter } : {}),
      builtinSkillsPolicy: inheritedBuiltinSkills,
      now,
      catalog: this.profileCatalog,
    });
    this.repo.saveLibraryAdoption(agent.id, resolved.adoption);

    if (cmd.includeContextBundle && fromAgent) {
      const srcWs = this.repo.workspace(fromAgent.workspaceId);
      if (srcWs) {
        const sameModelTarget =
          agent.executor === fromAgent.executor && (agent.model === null || agent.model === fromAgent.model);
        const targetContextWindow = sameModelTarget
          ? (fromAgent.lastContextUsage?.contextWindow ?? fromAgent.usage?.contextWindow ?? null)
          : null;
        const bundle = buildCarriedContextBundle({
          agent: fromAgent,
          workspace: srcWs,
          turns: this.repo.turns(fromAgent.id),
          items: this.runtime.items(fromAgent.id),
          upToTurnId: null,
          preset: cmd.contextPreset ?? "standard",
          targetContextWindow,
          now,
        });
        const zeroTurn: Turn = {
          id: newId("t"),
          agentId: agent.id,
          index: 0,
          status: "completed",
          startedAt: now,
          endedAt: now,
          message: null,
        };
        this.repo.saveTurn(zeroTurn);
        this.repo.saveItem({
          id: newId("i"),
          agentId: agent.id,
          turnId: zeroTurn.id,
          order: 1,
          createdAt: now,
          kind: "carried_context",
          bundle: {
            ...bundle,
            previewLines: extractPreviewLines(bundle.markdown),
            estimatedTokens: estimateTokens(bundle.markdown),
          },
          reason: "handoff",
          deliveryStatus: "pending",
          injectedTurnId: null,
        });
      }
    }

    const turn = this.runtime.startTurn(agent.id, { text, mentions: [] });
    return { agentId: agent.id, turnId: turn.id };
  }

  /** Recovers assignment dispatch and local execution after `runtime.recover()`. */
  recover(): void {
    this.repo.write(() => {
      const now = this.now();
      const waitingWorkspaces = new Set<string>();
      for (const asgn of this.repo.assignments()) {
        if (asgn.targetHostId !== this.hostId) {
          if (asgn.status === "queued" && !asgn.toAgent) {
            if (asgn.dispatchStarted) {
              this.recordRemoteDispatch(
                asgn.id,
                "unknown",
                "Remote dispatch was interrupted. Check the original receipt.",
              );
            } else {
              this.scheduleRemoteDispatch(asgn.id);
            }
          }
          continue;
        }
        if (asgn.status === "queued" && asgn.reason === WAITING_FOR_WORKSPACE) {
          waitingWorkspaces.add(asgn.targetWorkspaceId);
          continue;
        }
        if (asgn.status !== "running" && asgn.status !== "queued" && asgn.status !== "blocked") continue;
        if (asgn.status === "blocked" && asgn.toAgent === null) continue;

        const agent = asgn.toAgent ? this.repo.agent(asgn.toAgent.agentId) : null;
        const latestTurn = agent ? this.repo.latestTurn(agent.id) : null;
        let nextStatus: Assignment["status"];
        let reason: string | null = asgn.reason;

        if (!agent) {
          nextStatus = "failed";
          reason =
            asgn.status === "queued"
              ? "Queued assignment did not start before Host restart"
              : "Child Agent not found after Host restart";
        } else if (agent.archived) {
          nextStatus = "cancelled";
          reason = "Child Agent is archived";
        } else if (latestTurn?.status === "completed" || agent.state === "idle" || agent.state === "done") {
          const suite = this.resolveSuite(asgn.suiteName);
          const needsExplicit =
            suite?.orchestration.delegationRules.some(
              (r) => (!asgn.profile || r.toProfiles.includes(asgn.profile)) && r.requireExplicitReport,
            ) ?? false;
          const hasDownstreamDeps = this.repo
            .assignmentsByCoordination(asgn.coordinationId)
            .some(
              (other) =>
                other.id !== asgn.id &&
                other.dependsOn.includes(asgn.id) &&
                other.toAgent === null &&
                (other.status === "pending_deps" || other.status === "blocked"),
            );
          if (needsExplicit && !asgn.hasExplicitReport && hasDownstreamDeps) {
            nextStatus = "partial";
            reason = "Turn completed; waiting for structured report before advancing downstream tasks";
          } else {
            nextStatus = "completed";
            reason = null;
          }
        } else if (latestTurn?.status === "failed" || agent.state === "failed") {
          nextStatus = "failed";
          reason = latestTurn?.message ?? "Child Agent execution failed";
        } else if (latestTurn?.status === "interrupted" || agent.state === "interrupted") {
          nextStatus = "cancelled";
          reason = latestTurn?.message ?? "Child Agent did not start or was interrupted on Host restart";
        } else {
          nextStatus = "unknown";
          reason = latestTurn?.message ?? "Child Agent was still running during Host restart; outcome unknown";
        }

        const updated: Assignment = {
          ...asgn,
          status: nextStatus,
          reason,
          updatedAt: now,
          completedAt:
            nextStatus === "completed" || nextStatus === "failed" || nextStatus === "cancelled"
              ? (asgn.completedAt ?? now)
              : null,
        };
        this.repo.saveAssignment(updated);
        this.upsertDelegationItem(updated);
        if (nextStatus === "completed") {
          this.advanceDependentAssignments(updated.coordinationId, updated.id, updated.latestReportId);
        } else if (nextStatus === "failed" || nextStatus === "cancelled" || nextStatus === "unknown") {
          this.propagateUpstreamBlock(updated.coordinationId, updated);
        }
      }
      for (const workspaceId of waitingWorkspaces) this.resumeWorkspaceWriters(workspaceId);
    });
  }

  /** Transitions a previously stalled/failed/unknown/blocked Assignment back to `running` when a new turn starts on its child Agent. */
  onTurnStarted(agentId: string): void {
    const agent = this.repo.agent(agentId);
    if (!agent?.assignmentId) return;
    const asgn = this.repo.assignment(agent.assignmentId);
    if (!asgn || asgn.toAgent?.agentId !== agentId) return;
    if (asgn.status === "running" || asgn.status === "completed") return;
    const now = this.now();
    this.repo.write(() => {
      const updated: Assignment = {
        ...asgn,
        status: "running",
        reason: null,
        completedAt: null,
        updatedAt: now,
      };
      this.repo.saveAssignment(updated);
      this.upsertDelegationItem(updated);
    });
  }

  /** Keeps Assignment status in sync when a local child Agent waits for permission/question input or resumes running. */
  onAgentStateChanged(agentId: string, agent: Agent): void {
    if (!agent.assignmentId) return;
    const asgn = this.repo.assignment(agent.assignmentId);
    if (!asgn || (asgn.toAgent && asgn.toAgent.agentId !== agentId)) return;
    if (asgn.hasExplicitReport || ["completed", "failed", "cancelled"].includes(asgn.status)) return;
    const now = this.now();
    if (agent.state === "waiting" || agent.attention === "approval" || agent.attention === "question") {
      const blockerDetail = this.inspectBlockerDetail(agent, asgn);
      const reason = agent.attention === "approval" ? "Awaiting permission approval" : "Awaiting user answer";
      if (
        asgn.status === "blocked" &&
        asgn.reason === reason &&
        asgn.blockerDetail?.requestId === blockerDetail?.requestId
      ) {
        return;
      }
      this.repo.write(() => {
        const updated: Assignment = { ...asgn, status: "blocked", reason, blockerDetail, updatedAt: now };
        this.repo.saveAssignment(updated);
        this.upsertDelegationItem(updated);
      });
    } else if (agent.state === "running" && !agent.attention && asgn.status === "blocked") {
      this.repo.write(() => {
        const updated: Assignment = { ...asgn, status: "running", reason: null, blockerDetail: null, updatedAt: now };
        this.repo.saveAssignment(updated);
        this.upsertDelegationItem(updated);
      });
    }
  }

  /** Settles an active local Assignment when its child Agent is archived. */
  onAgentArchived(agentId: string): void {
    const agent = this.repo.agent(agentId);
    if (!agent?.assignmentId) return;
    const asgn = this.repo.assignment(agent.assignmentId);
    if (!asgn || (asgn.toAgent && asgn.toAgent.agentId !== agentId)) return;
    if (["completed", "failed", "cancelled"].includes(asgn.status)) return;
    const now = this.now();
    const updated: Assignment = {
      ...asgn,
      status: "cancelled",
      reason: "Child Agent is archived",
      updatedAt: now,
      completedAt: now,
    };
    this.repo.saveAssignment(updated);
    this.upsertDelegationItem(updated);
    this.propagateUpstreamBlock(updated.coordinationId, updated);
  }

  /** Syncs Assignment status when a child Agent's unknown turn is reconciled via `agent.reconcileUnknown`. */
  onTurnReconciled(agentId: string, turn: Turn): void {
    this.onTurnFinished(agentId, turn);
  }

  /** Syncs Assignment status automatically when a local Agent turn finishes (completed, failed, interrupted, or unknown). */
  onTurnFinished(agentId: string, turn: Turn): void {
    const agent = this.repo.agent(agentId);
    if (!agent?.assignmentId) return;
    this.updateAssignmentAfterTurn(agentId, agent.assignmentId, turn);
    this.repo.write(() => this.resumeWorkspaceWriters(agent.workspaceId));
  }

  private updateAssignmentAfterTurn(agentId: string, assignmentId: string, turn: Turn): void {
    const asgn = this.repo.assignment(assignmentId);
    if (!asgn) return;
    if (asgn.toAgent && asgn.toAgent.agentId !== agentId) return;
    if (asgn.hasExplicitReport && ["completed", "failed", "cancelled"].includes(asgn.status)) return;
    if (["completed", "cancelled"].includes(asgn.status)) return;
    const now = this.now();

    if (turn.status === "failed") {
      this.repo.write(() => {
        const updated: Assignment = {
          ...asgn,
          status: "failed",
          reason: turn.message ?? "Child Agent execution failed",
          updatedAt: now,
          completedAt: now,
        };
        this.repo.saveAssignment(updated);
        this.upsertDelegationItem(updated);
        this.propagateUpstreamBlock(updated.coordinationId, updated);
      });
    } else if (turn.status === "unknown") {
      this.repo.write(() => {
        const updated: Assignment = {
          ...asgn,
          status: "unknown",
          reason: turn.message ?? "Child Agent connection lost; outcome unknown",
          updatedAt: now,
          completedAt: null,
        };
        this.repo.saveAssignment(updated);
        this.upsertDelegationItem(updated);
        this.propagateUpstreamBlock(updated.coordinationId, updated);
      });
    } else if (turn.status === "interrupted") {
      this.repo.write(() => {
        const updated: Assignment = {
          ...asgn,
          status: "cancelled",
          reason: turn.message ?? "Child Agent was stopped or interrupted",
          updatedAt: now,
          completedAt: now,
        };
        this.repo.saveAssignment(updated);
        this.upsertDelegationItem(updated);
        this.propagateUpstreamBlock(updated.coordinationId, updated);
      });
    } else if (turn.status === "completed") {
      // Honor Suite's `requireExplicitReport` rule only when downstream DAG nodes are waiting for structured report refs;
      // never leave an ended turn stuck in `running`.
      const suite = this.resolveSuite(asgn.suiteName);
      const needsExplicit =
        suite?.orchestration.delegationRules.some(
          (r) => (!asgn.profile || r.toProfiles.includes(asgn.profile)) && r.requireExplicitReport,
        ) ?? false;
      const hasDownstreamDeps = this.repo
        .assignmentsByCoordination(asgn.coordinationId)
        .some(
          (other) =>
            other.id !== asgn.id &&
            other.dependsOn.includes(asgn.id) &&
            other.toAgent === null &&
            (other.status === "pending_deps" || other.status === "blocked"),
        );
      if (needsExplicit && !asgn.hasExplicitReport && hasDownstreamDeps) {
        this.repo.write(() => {
          const updated: Assignment = {
            ...asgn,
            status: "partial",
            reason: "Turn completed; waiting for structured report before advancing downstream tasks",
            updatedAt: now,
          };
          this.repo.saveAssignment(updated);
          this.upsertDelegationItem(updated);
        });
        return;
      }
      this.repo.write(() => {
        const updated: Assignment = {
          ...asgn,
          status: "completed",
          reason: null,
          updatedAt: now,
          completedAt: now,
        };
        this.repo.saveAssignment(updated);
        this.upsertDelegationItem(updated);
        this.advanceDependentAssignments(updated.coordinationId, updated.id, updated.latestReportId);
      });
    }
  }

  /** Syncs remote Assignment status from PeerHostManager SSE observer. */
  /** Mirrors a structured `AgentReport` emitted by a remote peer Agent onto its parent Assignment & thread. */
  onRemoteReport(peerHostId: string, remoteReport: AgentReport): void {
    const matching =
      this.repo.assignmentForTarget(peerHostId, remoteReport.agentId) ??
      (remoteReport.assignmentId ? this.repo.assignment(remoteReport.assignmentId) : null);
    if (!matching || matching.targetHostId !== peerHostId) return;
    const mirroredId = `rep-r-${peerHostId.slice(0, 8)}-${remoteReport.id}`;
    const alreadyExists = Boolean(this.repo.report(mirroredId));
    const mirrored: AgentReport = {
      ...remoteReport,
      id: mirroredId,
      coordinationId: matching.coordinationId,
      assignmentId: matching.id,
    };
    const nextStatus: Assignment["status"] =
      remoteReport.status === "done"
        ? "completed"
        : remoteReport.status === "partial"
          ? "partial"
          : remoteReport.status === "blocked"
            ? "blocked"
            : "failed";
    const now = this.now();
    this.repo.write(() => {
      this.repo.saveReport(mirrored);
      if (!alreadyExists && matching.fromAgent.hostId === this.hostId && matching.fromAgent.agentId !== "operator") {
        this.appendConversationItem(matching.fromAgent.agentId, {
          kind: "agent_report",
          reportId: mirrored.id,
          assignmentId: matching.id,
          status: mirrored.status,
          summary: mirrored.summary,
          findings: mirrored.findings,
          artifacts: mirrored.artifacts,
          nextAction: mirrored.nextAction,
        });
      }
      const cur = this.repo.assignment(matching.id) ?? matching;
      if (cur.status === "cancelled") return;
      const updated: Assignment = {
        ...cur,
        status: nextStatus,
        latestReportId: mirrored.id,
        hasExplicitReport: true,
        reason: nextStatus === "completed" ? null : mirrored.summary.slice(0, 200),
        blockerDetail:
          nextStatus === "completed"
            ? null
            : nextStatus === "failed"
              ? normalizeAssignmentBlockerDetail({ kind: "failure", summary: mirrored.summary.slice(0, 260) })
              : normalizeAssignmentBlockerDetail(cur.blockerDetail),
        updatedAt: now,
        completedAt: nextStatus === "completed" || nextStatus === "failed" ? (cur.completedAt ?? now) : null,
      };
      this.repo.saveAssignment(updated);
      this.upsertDelegationItem(updated);
      if (nextStatus === "completed") {
        this.advanceDependentAssignments(updated.coordinationId, updated.id, mirrored.id);
      } else if (nextStatus === "failed") {
        this.propagateUpstreamBlock(updated.coordinationId, updated);
      }
    });
  }

  onRemoteAgentState(peerHostId: string, remoteAgentId: string, state: string, attention: string | null): void {
    const matching = this.repo.assignmentForTarget(peerHostId, remoteAgentId);
    if (!matching || ["completed", "failed", "cancelled"].includes(matching.status)) return;
    const nextStatus: Assignment["status"] | null =
      state === "idle" || state === "done"
        ? "completed"
        : state === "failed"
          ? "failed"
          : state === "interrupted"
            ? "cancelled"
            : state === "unknown"
              ? "unknown"
              : attention || state === "waiting"
                ? "blocked"
                : state === "running"
                  ? "running"
                  : null;
    if (!nextStatus) return;
    const now = this.now();
    const reason =
      nextStatus === "completed" || nextStatus === "running"
        ? null
        : nextStatus === "blocked"
          ? attention === "approval"
            ? "Remote Agent awaiting permission approval"
            : "Remote Agent awaiting response"
          : nextStatus === "unknown"
            ? "Remote Agent connection lost; outcome unknown"
            : nextStatus === "cancelled"
              ? "Remote Agent was stopped or interrupted"
              : "Remote Agent execution failed";
    const blockerDetail: AssignmentBlockerDetail | null =
      nextStatus === "blocked"
        ? normalizeAssignmentBlockerDetail({
            kind: attention === "approval" ? "approval" : "question",
            summary: reason ?? "Remote Agent awaiting response",
          })
        : nextStatus === "failed"
          ? normalizeAssignmentBlockerDetail({ kind: "failure", summary: reason ?? "Remote Agent execution failed" })
          : null;
    if (
      nextStatus === matching.status &&
      reason === matching.reason &&
      blockerDetail?.kind === matching.blockerDetail?.kind
    ) {
      return;
    }
    this.repo.write(() => {
      const updated: Assignment = {
        ...matching,
        status: nextStatus,
        reason,
        blockerDetail,
        updatedAt: now,
        completedAt: nextStatus === "completed" || nextStatus === "failed" || nextStatus === "cancelled" ? now : null,
      };
      this.repo.saveAssignment(updated);
      this.upsertDelegationItem(updated);
      if (nextStatus === "completed") {
        this.advanceDependentAssignments(updated.coordinationId, updated.id, updated.latestReportId);
      } else if (nextStatus === "failed" || nextStatus === "cancelled" || nextStatus === "unknown") {
        this.propagateUpstreamBlock(updated.coordinationId, updated);
      }
    });
    if (nextStatus === "completed" || nextStatus === "failed") {
      void this.peers
        .fetchRemoteAgentReports(peerHostId, remoteAgentId)
        .then((reports) => {
          for (const rep of reports) this.onRemoteReport(peerHostId, rep);
        })
        .catch(() => {});
    }
  }

  // ── Graph & Info Queries ──

  private buildWorkspacesMap(workspaceIds: Iterable<string>): Map<string, Workspace> {
    const map = new Map<string, Workspace>();
    for (const id of workspaceIds) {
      if (map.has(id)) continue;
      const ws = this.repo.workspace(id);
      if (ws) map.set(id, ws);
    }
    return map;
  }

  private buildLatestReportMap(reports: readonly AgentReport[]): Map<string, AgentReport> {
    const map = new Map<string, AgentReport>();
    for (const report of reports) {
      map.set(report.agentId, report);
    }
    return map;
  }

  private nodeSummaryFromAgent(agent: Agent, depth = 0, cache?: GraphLookupCache): GraphNodeSummary {
    const ws = cache?.workspacesById
      ? (cache.workspacesById.get(agent.workspaceId) ?? null)
      : this.repo.workspace(agent.workspaceId);
    const asgn = agent.assignmentId
      ? cache?.assignmentsById
        ? (cache.assignmentsById.get(agent.assignmentId) ?? null)
        : this.repo.assignment(agent.assignmentId)
      : null;
    const report = cache?.latestReportByAgent
      ? (cache.latestReportByAgent.get(agent.id) ?? null)
      : (this.repo.reportsByAgent(agent.id).at(-1) ?? null);
    const now = cache?.now ?? this.now();
    const archetype =
      asgn?.archetype ??
      (agent.profile ? (this.libraryCatalog.getProfile(agent.profile, agent.suite ?? null)?.archetype ?? null) : null);
    return {
      id: agent.id,
      kind: "agent",
      assignmentId: asgn?.id ?? null,
      agentId: agent.id,
      hostId: this.hostId,
      hostName: this.hostName,
      workspaceId: agent.workspaceId,
      workspaceName: ws?.name ?? null,
      branch: ws?.branch ?? null,
      title: agent.title,
      profile: agent.profile ?? null,
      archetype,
      executor: agent.executor,
      routingSource: asgn?.routingSource ?? null,
      routingReason: asgn?.routingReason ?? null,
      heterogeneousWith: asgn?.heterogeneousWith ?? null,
      degradedReason: asgn?.degradedReason ?? null,
      depth: asgn?.depth ?? depth,
      scope: asgn?.scope ?? null,
      state: agent.state,
      attention: agent.attention,
      blockerDetail: this.inspectBlockerDetail(agent, asgn),
      gate: asgn?.gate ?? null,
      latestReportStatus: report?.status ?? null,
      latestReportSummary: report?.summary ?? null,
      elapsedMs: Math.max(0, now - agent.createdAt),
      offline: false,
    };
  }

  private nodeSummaryFromAssignment(asgn: Assignment, cache?: GraphLookupCache): GraphNodeSummary {
    const localAgent =
      asgn.toAgent?.hostId === this.hostId
        ? cache?.agentsById
          ? (cache.agentsById.get(asgn.toAgent.agentId) ?? null)
          : this.repo.agent(asgn.toAgent.agentId)
        : null;
    const ws =
      asgn.targetHostId === this.hostId
        ? cache?.workspacesById
          ? (cache.workspacesById.get(asgn.targetWorkspaceId) ?? null)
          : this.repo.workspace(asgn.targetWorkspaceId)
        : null;
    const peer =
      asgn.targetHostId !== this.hostId
        ? cache?.peersById
          ? (cache.peersById.get(asgn.targetHostId) ?? null)
          : this.repo.peerHost(asgn.targetHostId)
        : null;
    const report = asgn.latestReportId
      ? cache?.reportsById
        ? (cache.reportsById.get(asgn.latestReportId) ?? null)
        : this.repo.report(asgn.latestReportId)
      : null;
    const now = cache?.now ?? this.now();
    const authoritativeAssignmentState =
      asgn.status === "completed" ||
      asgn.status === "cancelled" ||
      asgn.status === "failed" ||
      asgn.status === "partial" ||
      asgn.status === "unknown" ||
      asgn.status === "blocked" ||
      asgn.status === "pending_gate" ||
      asgn.status === "pending_deps";
    const archetype =
      asgn.archetype ??
      (asgn.profile ? (this.libraryCatalog.getProfile(asgn.profile, asgn.suiteName ?? null)?.archetype ?? null) : null);
    return {
      id: asgn.id,
      kind: "assignment",
      assignmentId: asgn.id,
      agentId: asgn.toAgent?.agentId ?? null,
      hostId: asgn.targetHostId,
      hostName: asgn.targetHostId === this.hostId ? this.hostName : (peer?.alias ?? peer?.name ?? asgn.targetHostId),
      workspaceId: asgn.targetWorkspaceId,
      workspaceName: ws?.name ?? null,
      branch: ws?.branch ?? null,
      title: asgn.title,
      profile: asgn.profile,
      archetype,
      executor: asgn.executor,
      routingSource: asgn.routingSource ?? null,
      routingReason: asgn.routingReason ?? null,
      heterogeneousWith: asgn.heterogeneousWith ?? null,
      degradedReason: asgn.degradedReason ?? null,
      depth: asgn.depth,
      scope: asgn.scope,
      state: authoritativeAssignmentState ? asgn.status : (localAgent?.state ?? asgn.status),
      attention: localAgent?.attention ?? (asgn.status === "pending_gate" ? "approval" : null),
      blockerDetail: this.inspectBlockerDetail(localAgent, asgn),
      gate: asgn.gate,
      latestReportStatus: report?.status ?? null,
      latestReportSummary: report?.summary ?? null,
      elapsedMs: Math.max(0, (asgn.completedAt ?? now) - asgn.createdAt),
      offline: !!peer && peer.connection !== "live",
    };
  }

  /** Recursive tree query stitching both same-Workspace `parentId` children and cross-tree/cross-Host `Assignment`s. */
  graphTree(options: { root?: string; maxDepth?: number; includeArchived?: boolean } = {}): GraphTreeNode {
    const agents = options.includeArchived ? this.repo.agents() : this.repo.activeAgents();
    const assignments = this.repo.assignments();
    const reports = this.repo.reports();

    const agentsById = new Map<string, Agent>();
    const childrenByParentId = new Map<string, Agent[]>();
    const wsIds = new Set<string>();
    for (const a of agents) {
      agentsById.set(a.id, a);
      wsIds.add(a.workspaceId);
      if (a.parentId) {
        const list = childrenByParentId.get(a.parentId);
        if (list) list.push(a);
        else childrenByParentId.set(a.parentId, [a]);
      }
    }

    const assignmentsById = new Map<string, Assignment>();
    const assignmentsByFromAgent = new Map<string, Assignment[]>();
    let hasRemotePeer = false;
    for (const asgn of assignments) {
      assignmentsById.set(asgn.id, asgn);
      if (asgn.targetHostId === this.hostId) wsIds.add(asgn.targetWorkspaceId);
      else hasRemotePeer = true;
      const list = assignmentsByFromAgent.get(asgn.fromAgent.agentId);
      if (list) list.push(asgn);
      else assignmentsByFromAgent.set(asgn.fromAgent.agentId, [asgn]);
    }

    const cache: GraphLookupCache = {
      agentsById,
      workspacesById: this.buildWorkspacesMap(wsIds),
      assignmentsById,
      latestReportByAgent: this.buildLatestReportMap(reports),
      reportsById: new Map(reports.map((r) => [r.id, r])),
      peersById: hasRemotePeer ? new Map(this.repo.peerHosts().map((p) => [p.hostId, p])) : new Map(),
      now: this.now(),
    };

    const buildForAgent = (agent: Agent, depth: number, visited: Set<string>): GraphTreeNode => {
      visited.add(agent.id);
      const summary = this.nodeSummaryFromAgent(agent, depth, cache);
      const children: GraphTreeNode[] = [];
      if (options.maxDepth === undefined || depth < options.maxDepth) {
        // Direct same-workspace children
        for (const child of childrenByParentId.get(agent.id) ?? []) {
          if (!visited.has(child.id)) {
            children.push(buildForAgent(child, depth + 1, visited));
          }
        }
        // Delegated Assignments (cross-worktree / cross-host / pending_deps)
        for (const asgn of assignmentsByFromAgent.get(agent.id) ?? []) {
          if (asgn.toAgent?.hostId === this.hostId && visited.has(asgn.toAgent.agentId)) continue;
          if (asgn.toAgent?.hostId === this.hostId) {
            const target = agentsById.get(asgn.toAgent.agentId);
            if (target) {
              children.push(buildForAgent(target, depth + 1, visited));
              continue;
            }
          }
          children.push({ ...this.nodeSummaryFromAssignment(asgn, cache), children: [] });
        }
      }
      return { ...summary, children };
    };

    if (options.root) {
      const rootAgent = agentsById.get(options.root);
      if (rootAgent) return buildForAgent(rootAgent, 0, new Set());
      const rootAsgn = assignmentsById.get(options.root);
      if (rootAsgn) return { ...this.nodeSummaryFromAssignment(rootAsgn, cache), children: [] };
      throw new CommandError("not_found", `Root node not found: ${options.root}`);
    }

    // Synthetic forest root for whole Host
    const roots = agents.filter((a) => !a.parentId && !a.assignmentId);
    return {
      id: this.hostId,
      kind: "agent",
      assignmentId: null,
      agentId: null,
      hostId: this.hostId,
      hostName: this.hostName,
      workspaceId: "host",
      workspaceName: this.hostName,
      branch: null,
      title: this.hostName,
      profile: null,
      executor: "codex",
      depth: 0,
      scope: null,
      state: "idle",
      attention: null,
      gate: null,
      latestReportStatus: null,
      latestReportSummary: null,
      elapsedMs: null,
      offline: false,
      children: roots.map((r) => buildForAgent(r, 1, new Set())),
    };
  }

  /** Coordination DAG query with critical path, blocking nodes, and Suite acceptance gate status. */
  graphDag(coordinationId: string): GraphDag {
    const assignments = this.repo.assignmentsByCoordination(coordinationId);
    const reports = this.repo.reportsByCoordination(coordinationId);
    const reportsById = new Map(reports.map((r) => [r.id, r]));

    const agentsById = new Map<string, Agent>();
    const wsIds = new Set<string>();
    const peersById = new Map<string, PeerHostSummary>();
    for (const a of assignments) {
      if (a.toAgent?.hostId === this.hostId && !agentsById.has(a.toAgent.agentId)) {
        const local = this.repo.agent(a.toAgent.agentId);
        if (local) agentsById.set(local.id, local);
      }
      if (a.targetHostId === this.hostId) {
        wsIds.add(a.targetWorkspaceId);
      } else if (!peersById.has(a.targetHostId)) {
        const peer = this.repo.peerHost(a.targetHostId);
        if (peer) peersById.set(peer.hostId, peer);
      }
    }
    const now = this.now();
    const cache: GraphLookupCache = {
      agentsById,
      workspacesById: this.buildWorkspacesMap(wsIds),
      reportsById,
      peersById,
      now,
    };

    const nodes: GraphNodeSummary[] = assignments.map((a) => this.nodeSummaryFromAssignment(a, cache));
    const edges: GraphEdge[] = [];
    for (const a of assignments) {
      if (a.parentAssignmentId) {
        edges.push({ from: a.parentAssignmentId, to: a.id, kind: "delegates" });
      }
      for (const dep of a.dependsOn) {
        edges.push({ from: dep, to: a.id, kind: "depends_on" });
      }
    }

    // Include CompanionMatter, CompanionWorkerSession, and CompanionDelegation nodes sharing `coordinationId`
    const allCompanions = this.repo.companions();
    const companionsById = new Map(allCompanions.map((p) => [p.companionId, p]));
    const defaults = this.repo.companionDefaults();
    const fallbackExecutor = defaults?.mainExecutor ?? "claude";
    const resolveCompanionExec = (companionId: string, role: "main" | "worker") => {
      const p = companionsById.get(companionId);
      if (!p) return fallbackExecutor;
      if (role === "worker" && p.workerExec.mode === "override" && p.workerExec.executor) {
        return p.workerExec.executor;
      }
      if (p.mainExec.mode === "override" && p.mainExec.executor) {
        return p.mainExec.executor;
      }
      return (role === "worker" ? defaults?.workerExecutor : null) ?? defaults?.mainExecutor ?? fallbackExecutor;
    };

    const matchingMatterIds = new Set<string>();
    for (const companion of allCompanions) {
      for (const matter of this.repo.companionMatters(companion.companionId)) {
        if (matter.coordinationId !== coordinationId) continue;
        matchingMatterIds.add(matter.matterId);
        const matterState =
          matter.status === "resolved"
            ? "completed"
            : matter.status === "blocked"
              ? "blocked"
              : matter.status === "archived"
                ? "cancelled"
                : "running";
        nodes.push({
          id: matter.matterId,
          kind: "agent",
          assignmentId: null,
          agentId: null,
          hostId: this.hostId,
          hostName: this.hostName,
          workspaceId: companion.companionId,
          workspaceName: `Companion: ${companion.persona.name}`,
          branch: matter.slug,
          title: matter.title,
          profile: "companion-matter",
          executor: resolveCompanionExec(companion.companionId, "main"),
          depth: 0,
          scope: null,
          state: matterState,
          attention: matter.status === "blocked" ? "question" : null,
          gate: null,
          latestReportStatus: matter.status === "resolved" ? "done" : null,
          latestReportSummary: null,
          elapsedMs: Math.max(0, now - matter.createdAt),
          offline: false,
        });
      }

      for (const worker of this.repo.companionWorkers(companion.companionId)) {
        const linkedToMatter = worker.matterId !== null && matchingMatterIds.has(worker.matterId);
        if (worker.coordinationId !== coordinationId && !linkedToMatter) continue;
        const workerState =
          worker.status === "idle"
            ? "completed"
            : worker.status === "stopped" || worker.status === "archived"
              ? "cancelled"
              : worker.status;
        nodes.push({
          id: worker.workerId,
          kind: "assignment",
          assignmentId: worker.workerId,
          agentId: null,
          hostId: this.hostId,
          hostName: this.hostName,
          workspaceId: companion.companionId,
          workspaceName: `Companion: ${companion.persona.name}`,
          branch: worker.scratchRelDir,
          title: worker.title,
          profile: "companion-worker",
          executor: worker.executor,
          depth: 1,
          scope: "same-workspace",
          state: workerState,
          attention: null,
          gate: "auto",
          latestReportStatus: worker.status === "failed" ? "failed" : worker.reportSummary ? "done" : null,
          latestReportSummary: worker.reportSummary ?? worker.latestProgress,
          elapsedMs: Math.max(0, (worker.endedAt ?? now) - worker.createdAt),
          offline: false,
        });
        if (worker.matterId && matchingMatterIds.has(worker.matterId)) {
          edges.push({ from: worker.matterId, to: worker.workerId, kind: "delegates" });
        }
      }
    }

    const seenDelegationIds = new Set<string>();
    for (const del of this.repo.companionDelegations()) {
      if (seenDelegationIds.has(del.delegationId)) continue;
      const linkedToMatter = del.matterId !== null && matchingMatterIds.has(del.matterId);
      if (del.coordinationId !== coordinationId && !linkedToMatter) continue;
      seenDelegationIds.add(del.delegationId);
      const targetCompanion = companionsById.get(del.toCompanion.companionId) ?? null;
      const peer =
        del.toCompanion.hostId !== this.hostId
          ? (peersById.get(del.toCompanion.hostId) ?? this.repo.peerHost(del.toCompanion.hostId))
          : null;
      if (peer && !peersById.has(peer.hostId)) peersById.set(peer.hostId, peer);
      const delState =
        del.status === "needs_input"
          ? "blocked"
          : del.status === "pending_delivery" || del.status === "accepted"
            ? "queued"
            : del.status;
      nodes.push({
        id: del.delegationId,
        kind: "assignment",
        assignmentId: del.delegationId,
        agentId: null,
        hostId: del.toCompanion.hostId,
        hostName:
          del.toCompanion.hostId === this.hostId
            ? this.hostName
            : (peer?.alias ?? peer?.name ?? del.toCompanion.hostId),
        workspaceId: del.toCompanion.companionId,
        workspaceName: targetCompanion ? `Companion: ${targetCompanion.persona.name}` : del.toCompanion.companionId,
        branch: del.transportMode,
        title: del.title,
        profile: "companion-delegation",
        executor: resolveCompanionExec(del.toCompanion.companionId, "main"),
        depth: 1,
        scope: del.toCompanion.hostId === this.hostId ? "same-workspace" : "cross-host",
        state: delState,
        attention: del.status === "needs_input" ? "question" : null,
        gate: "auto",
        latestReportStatus:
          del.status === "completed"
            ? "done"
            : del.status === "failed"
              ? "failed"
              : del.status === "needs_input"
                ? "blocked"
                : null,
        latestReportSummary: del.resultSummary ?? del.needsInputPrompt,
        elapsedMs: Math.max(0, (del.endedAt ?? now) - del.createdAt),
        offline: del.toCompanion.hostId !== this.hostId && peer ? peer.connection !== "live" : false,
      });
      if (del.matterId && matchingMatterIds.has(del.matterId)) {
        edges.push({ from: del.matterId, to: del.delegationId, kind: "delegates" });
      }
    }

    const criticalPathIds = computeCriticalPath(assignments.map((a) => ({ id: a.id, dependsOn: a.dependsOn })));
    const blockingNodeIds = nodes
      .filter(
        (n) => n.state === "blocked" || n.state === "pending_gate" || n.state === "failed" || n.state === "unknown",
      )
      .map((n) => n.id);

    const suiteName = assignments.find((a) => a.suiteName)?.suiteName ?? null;
    const suite = this.resolveSuite(suiteName);

    const acceptanceGates = (suite?.orchestration.acceptanceGates ?? []).map((gate) => {
      const matchingAsgns = gate.requiredProfile
        ? assignments.filter((a) => a.profile === gate.requiredProfile)
        : assignments;
      const satisfied =
        matchingAsgns.length > 0 &&
        matchingAsgns.every((a) => {
          const rep = a.latestReportId ? (reportsById.get(a.latestReportId) ?? null) : null;
          return a.status === "completed" && (!rep || rep.status === gate.requiredReportStatus);
        });
      return {
        id: gate.id,
        description: gate.description,
        satisfied,
        reason: satisfied ? null : "Waiting for required role completion",
      };
    });

    return {
      coordinationId,
      suiteName,
      orchestration: suite?.orchestration ?? null,
      nodes,
      edges,
      criticalPathIds,
      blockingNodeIds,
      acceptanceGates,
      summary: {
        total: nodes.length,
        pending: nodes.filter(
          (n) =>
            n.state === "pending_deps" || n.state === "pending_gate" || n.state === "queued" || n.state === "pending",
        ).length,
        running: nodes.filter((n) => n.state === "running").length,
        blocked: nodes.filter((n) => n.state === "blocked").length,
        completed: nodes.filter((n) => n.state === "completed" || n.state === "partial").length,
        failed: nodes.filter((n) => n.state === "failed").length,
        cancelled: nodes.filter((n) => n.state === "cancelled").length,
        unknown: nodes.filter((n) => n.state === "unknown").length,
      },
    };
  }

  /** Ancestors, siblings, descendants, active assignment & open questions for one Agent. */
  graphLineage(agentId: string): GraphLineage {
    const agent = this.repo.agent(agentId);
    if (!agent) throw new CommandError("not_found", "Agent not found");
    const allAgents = this.repo.agents();
    const assignments = this.repo.assignments();
    const reports = this.repo.reports();

    const agentsById = new Map<string, Agent>(allAgents.map((a) => [a.id, a]));
    const assignmentsById = new Map<string, Assignment>(assignments.map((a) => [a.id, a]));
    const asgn = agent.assignmentId ? (assignmentsById.get(agent.assignmentId) ?? null) : null;

    const childrenByParent = new Map<string, Agent[]>();
    const pushChild = (parentId: string, child: Agent) => {
      const list = childrenByParent.get(parentId);
      if (list) list.push(child);
      else childrenByParent.set(parentId, [child]);
    };
    for (const a of allAgents) {
      const parentFromAsgn = a.assignmentId ? (assignmentsById.get(a.assignmentId)?.fromAgent.agentId ?? null) : null;
      if (a.parentId) pushChild(a.parentId, a);
      if (parentFromAsgn && parentFromAsgn !== a.parentId) pushChild(parentFromAsgn, a);
    }

    const ancestorAgents: Agent[] = [];
    let cur: Agent | null = agent;
    const seen = new Set<string>([agent.id]);
    while (cur) {
      const parentId: string | null =
        cur.parentId ?? (cur.assignmentId ? (assignmentsById.get(cur.assignmentId)?.fromAgent.agentId ?? null) : null);
      if (!parentId || seen.has(parentId)) break;
      const parent: Agent | null = agentsById.get(parentId) ?? null;
      if (!parent) break;
      seen.add(parent.id);
      ancestorAgents.unshift(parent);
      cur = parent;
    }

    const parentKey = agent.parentId ?? asgn?.fromAgent.agentId ?? null;
    const siblingAgents = parentKey
      ? allAgents.filter(
          (a) =>
            a.id !== agent.id &&
            !a.archived &&
            (a.parentId === parentKey ||
              (a.assignmentId && assignmentsById.get(a.assignmentId)?.fromAgent.agentId === parentKey)),
        )
      : [];

    const descendantAgents: Agent[] = [];
    const queue = [agent.id];
    const descSeen = new Set<string>([agent.id]);
    while (queue.length) {
      const id = queue.shift();
      if (!id) continue;
      for (const child of childrenByParent.get(id) ?? []) {
        if (descSeen.has(child.id)) continue;
        descSeen.add(child.id);
        descendantAgents.push(child);
        queue.push(child.id);
      }
    }

    const wsIds = new Set<string>([agent.workspaceId]);
    for (const a of ancestorAgents) wsIds.add(a.workspaceId);
    for (const a of siblingAgents) wsIds.add(a.workspaceId);
    for (const a of descendantAgents) wsIds.add(a.workspaceId);

    const cache: GraphLookupCache = {
      agentsById,
      workspacesById: this.buildWorkspacesMap(wsIds),
      assignmentsById,
      latestReportByAgent: this.buildLatestReportMap(reports),
      now: this.now(),
    };

    const openQuestions = this.repo
      .crossQuestions()
      .filter((q) => q.status === "open" && (q.fromAgent.agentId === agent.id || q.toAgent.agentId === agent.id));

    return {
      self: this.nodeSummaryFromAgent(agent, 0, cache),
      coordinationId: asgn?.coordinationId ?? agent.coordinationId ?? null,
      ancestors: ancestorAgents.map((a) => this.nodeSummaryFromAgent(a, 0, cache)),
      siblings: siblingAgents.map((a) => this.nodeSummaryFromAgent(a, 0, cache)),
      descendants: descendantAgents.map((a) => this.nodeSummaryFromAgent(a, 0, cache)),
      assignment: asgn,
      openQuestions,
    };
  }

  /** Pre-archive / pre-remove impact analysis for an Agent or Workspace. */
  graphImpact(targetKind: "agent" | "workspace", targetId: string): GraphImpact {
    const scopedAgents =
      targetKind === "workspace"
        ? this.repo.agentsByWorkspace(targetId)
        : this.repo.activeAgents().filter((a) => a.id === targetId || a.parentId === targetId);
    const allAssignments = this.repo.assignments();
    const activeScopedAgents = scopedAgents.filter(
      (a) => a.state === "running" || a.state === "waiting" || a.state === "pending",
    );

    const cache: GraphLookupCache = {
      workspacesById: this.buildWorkspacesMap(activeScopedAgents.map((a) => a.workspaceId)),
      assignmentsById: new Map(allAssignments.map((a) => [a.id, a])),
      latestReportByAgent: activeScopedAgents.length ? this.buildLatestReportMap(this.repo.reports()) : new Map(),
      now: this.now(),
    };

    const activeAgents = activeScopedAgents.map((a) => this.nodeSummaryFromAgent(a, 0, cache));
    const scopedIds = new Set(scopedAgents.map((a) => a.id));
    const activeAssignments = allAssignments.filter(
      (a) =>
        !["completed", "failed", "cancelled"].includes(a.status) &&
        ((targetKind === "workspace" && a.targetWorkspaceId === targetId) ||
          scopedIds.has(a.fromAgent.agentId) ||
          (!!a.toAgent && scopedIds.has(a.toAgent.agentId))),
    );
    const activeAsgnIds = new Set(activeAssignments.map((a) => a.id));
    const waitingDownstream = allAssignments.filter(
      (a) => a.status === "pending_deps" && a.dependsOn.some((dep) => activeAsgnIds.has(dep)),
    );
    const openAttentionCount = scopedAgents.filter((a) => !!a.attention).length;

    return {
      targetKind,
      targetId,
      activeAgents,
      activeAssignments,
      waitingDownstream,
      openAttentionCount,
      blockingRunIds: [],
      enabledScheduleIds: [],
      safeToArchive: activeAgents.length === 0 && activeAssignments.length === 0 && openAttentionCount === 0,
    };
  }

  /** Detailed Agent context view (`GET /api/agents/:id/context`) including adopted resources and access scope. */
  agentContext(agentId: string): AgentContextView {
    const agent = this.repo.agent(agentId);
    if (!agent) throw new CommandError("not_found", "Agent not found");
    const ws = this.repo.workspace(agent.workspaceId);
    if (!ws) throw new CommandError("not_found", "Agent workspace not found");
    const project = this.repo.project(ws.projectId);
    const adoptionRaw = this.repo.libraryAdoption(agent.id);
    const adoption: AgentAdoptionSummary | null = adoptionRaw
      ? {
          adoptedAt: adoptionRaw.adoptedAt ?? agent.createdAt,
          cliVersion: adoptionRaw.cliVersion ?? this.cliVersion,
          guidanceScenario: adoptionRaw.guidanceScenario ?? "default",
          systemRouter: adoptionRaw.skills.some((s) => s.source === "builtin"),
          suite: adoptionRaw.suite
            ? {
                name: adoptionRaw.suite.name,
                version: adoptionRaw.suite.version,
                digest: adoptionRaw.suite.digest,
                mode: adoptionRaw.suite.orchestration.mode,
              }
            : null,
          profile: adoptionRaw.profile
            ? {
                name: adoptionRaw.profile.name,
                version: adoptionRaw.profile.version,
                digest: adoptionRaw.profile.digest,
              }
            : null,
          skills: adoptionRaw.skills.map((s) => ({
            name: s.name,
            source: s.source ?? "library",
            version: s.version ?? "1.0.0",
            digest: s.digest ?? "sha256:0000000000000000000000000000000000000000000000000000000000000000",
            referenceCount: Object.keys(s.references ?? {}).length,
          })),
          instructionBytes: Buffer.byteLength(adoptionRaw.instructions, "utf8"),
          l0Tokens: estimateTokens(adoptionRaw.l0Bootstrap ?? ""),
          mcpNames: adoptionRaw.servers.map((s) => s.name),
          hookNames: adoptionRaw.hooks.map((h) => h.hook.name),
        }
      : null;

    const access = this.agentAccess.accessSummary(agent.id) ?? {
      readOnly: agent.permissionMode === "read-only",
      depth: 0,
      allowedPeerHostIds: [],
    };
    const assignment = agent.assignmentId ? this.repo.assignment(agent.assignmentId) : null;
    const latestReport = this.repo.reportsByAgent(agent.id).at(-1) ?? null;
    const parentAgentId =
      agent.parentId ??
      (assignment && assignment.fromAgent.agentId !== "operator" ? assignment.fromAgent.agentId : null);
    const parentAgentTitle = parentAgentId ? (this.repo.agent(parentAgentId)?.title ?? null) : null;

    return {
      hostId: this.hostId,
      hostName: this.hostName,
      projectId: ws.projectId,
      projectName: project?.name ?? ws.projectId,
      workspaceId: ws.id,
      workspaceName: ws.name,
      workspacePath: ws.path,
      branch: ws.branch,
      repoKey: ws.git?.repoKey ?? null,
      agentId: agent.id,
      title: agent.title,
      executor: agent.executor,
      model: agent.model,
      effort: agent.effort,
      permissionMode: agent.permissionMode,
      state: agent.state,
      attention: agent.attention,
      adoption,
      access,
      assignment,
      latestReport,
      parentAgentTitle,
    };
  }

  /** On-demand L1 + L2 Agent context attribution & telemetry (`GET /api/agents/:id/context-detail`). */
  agentContextDetail(agentId: string): AgentContextDetail {
    const agent = this.repo.agent(agentId);
    if (!agent) throw new CommandError("not_found", "Agent not found");
    const base = this.agentContext(agentId);
    return buildAgentContextDetail(
      {
        repo: this.repo,
        libraryCatalog: this.libraryCatalog,
        mcpHealth: this.mcpHealth,
        executors: this.executors,
        now: this.now,
      },
      agent,
      base,
    );
  }

  listReports(
    filters: {
      reportId?: string;
      agentId?: string;
      assignmentId?: string;
      coordinationId?: string;
      recursive?: boolean;
    } = {},
  ): AgentReport[] {
    const exact = filters.reportId ? this.repo.report(filters.reportId) : null;
    let list = filters.reportId
      ? exact
        ? [exact]
        : []
      : filters.coordinationId
        ? this.repo.reportsByCoordination(filters.coordinationId)
        : filters.agentId && !filters.recursive
          ? this.repo.reportsByAgent(filters.agentId)
          : this.repo.reports();
    if (filters.reportId && filters.coordinationId)
      list = list.filter((r) => r.coordinationId === filters.coordinationId);
    if (filters.assignmentId) list = list.filter((r) => r.assignmentId === filters.assignmentId);
    if (filters.agentId) {
      if (filters.recursive) {
        const lineage = this.graphLineage(filters.agentId);
        const ids = new Set<string>([
          filters.agentId,
          ...lineage.descendants.map((d) => d.agentId).filter((x): x is string => !!x),
        ]);
        list = list.filter((r) => ids.has(r.agentId));
      } else if (filters.coordinationId || filters.reportId) {
        list = list.filter((r) => r.agentId === filters.agentId);
      }
    }
    return list;
  }

  listCrossQuestions(
    filters: { agentId?: string; coordinationId?: string; status?: CrossAgentQuestion["status"] } = {},
  ): CrossAgentQuestion[] {
    let list = filters.coordinationId
      ? this.repo.crossQuestionsByCoordination(filters.coordinationId)
      : this.repo.crossQuestions();
    if (filters.status) list = list.filter((q) => q.status === filters.status);
    if (filters.agentId) {
      list = list.filter((q) => q.fromAgent.agentId === filters.agentId || q.toAgent.agentId === filters.agentId);
    }
    return list;
  }

  /** Cross-workspace Agent / report / objective / message FTS search (`GET /api/search/agents`). */
  searchAgents(filters: {
    q: string;
    workspaceId?: string;
    projectId?: string;
    state?: string;
    attention?: string;
    executor?: string;
    includeArchived?: boolean;
    includeMessages?: boolean;
    limit?: number;
  }): AgentSearchHit[] {
    const rawQuery = filters.q.trim();
    const query = rawQuery.toLowerCase();
    const limit = Math.min(100, Math.max(1, filters.limit ?? 30));
    const includeArchived = filters.includeArchived === true;
    const includeMessages = filters.includeMessages !== false && query.length > 0;

    const baseAgents = filters.workspaceId
      ? this.repo.agentsByWorkspace(filters.workspaceId, { includeArchived })
      : includeArchived
        ? this.repo.agents()
        : this.repo.activeAgents();
    const candidates = baseAgents.filter((agent) => {
      if (filters.state && agent.state !== filters.state) return false;
      if (filters.attention && agent.attention !== filters.attention) return false;
      if (filters.executor && agent.executor !== filters.executor) return false;
      return true;
    });
    if (candidates.length === 0) return [];

    const workspacesById = this.buildWorkspacesMap(candidates.map((a) => a.workspaceId));
    const projectsById = new Map(this.repo.projects().map((p) => [p.id, p]));
    const assignmentsById = new Map<string, Assignment>();
    if (candidates.some((a) => a.assignmentId)) {
      for (const asgn of this.repo.assignments()) assignmentsById.set(asgn.id, asgn);
    }
    const reportsByAgent = new Map<string, AgentReport[]>();
    if (query) {
      for (const r of this.repo.reports()) {
        const arr = reportsByAgent.get(r.agentId);
        if (arr) arr.push(r);
        else reportsByAgent.set(r.agentId, [r]);
      }
    }

    const messageHits =
      includeMessages && this.history
        ? this.history.searchRamulusMessageHits(rawQuery, {
            ...(filters.workspaceId ? { workspaceId: filters.workspaceId } : {}),
            ...(filters.projectId ? { projectId: filters.projectId } : {}),
            includeArchived,
            limit: Math.max(limit * 2, 50),
          })
        : new Map<string, { matchedTurnIndex: number | null; excerpt: string | null; score: number }>();

    const hits: AgentSearchHit[] = [];
    for (const agent of candidates) {
      const ws = workspacesById.get(agent.workspaceId);
      if (!ws) continue;
      if (filters.projectId && ws.projectId !== filters.projectId) continue;
      const project = projectsById.get(ws.projectId);
      const asgn = agent.assignmentId ? (assignmentsById.get(agent.assignmentId) ?? null) : null;
      const reports = reportsByAgent.get(agent.id) ?? [];
      const msgHit = messageHits.get(agent.id) ?? null;

      const matchedIn: AgentSearchHit["matchedIn"] = [];
      let excerpt: string | null = null;
      let matchedTurnIndex: number | null = null;

      if (!query || agent.title.toLowerCase().includes(query)) {
        matchedIn.push("title");
        excerpt = agent.title;
      }
      if (query && ws.branch?.toLowerCase().includes(query)) {
        matchedIn.push("branch");
      }
      if (query && asgn?.context.objective.toLowerCase().includes(query)) {
        matchedIn.push("objective");
        excerpt = excerpt ?? asgn.context.objective.slice(0, 200);
      }
      const repHit = query ? reports.find((r) => r.summary.toLowerCase().includes(query)) : undefined;
      if (repHit) {
        matchedIn.push("report");
        excerpt = excerpt ?? repHit.summary.slice(0, 200);
      }
      if (msgHit) {
        if (!matchedIn.includes("message")) matchedIn.push("message");
        matchedTurnIndex = msgHit.matchedTurnIndex;
        if (msgHit.excerpt && (matchedIn.length === 1 || !excerpt)) {
          excerpt = msgHit.excerpt;
        }
      }
      if (query && matchedIn.length === 0) continue;

      hits.push({
        hostId: this.hostId,
        hostName: this.hostName,
        projectId: ws.projectId,
        projectName: project?.name ?? ws.projectId,
        workspaceId: ws.id,
        workspaceName: ws.name,
        branch: ws.branch,
        agentId: agent.id,
        title: agent.title,
        executor: agent.executor,
        state: agent.state,
        attention: agent.attention,
        profile: agent.profile ?? null,
        assignmentId: agent.assignmentId ?? null,
        matchedIn: matchedIn.length ? matchedIn : ["title"],
        excerpt,
        archived: agent.archived,
        matchedTurnIndex,
        updatedAt: agent.updatedAt,
      });
    }
    return hits.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }
}
