// Unified Agent-scoped access control without persisted grant tables.
// Combines live AgentPrincipal derivation (unified PermissionMode + dynamic workspace/tree scope +
// minimal hard-redline interception + internal Design/Spec fences) with short-lived in-memory
// SHA-256 session tokens, sliding TTL renewal, and role-disjoint Pet turn token principals.
import { createHash, randomBytes } from "node:crypto";
import {
  type ActorContext,
  type Agent,
  type AgentAccessSummary,
  type AgentReport,
  type AgentScopeFence,
  BrowserRoutes,
  type Command,
  ComputerRoutes,
  type ComputerScope,
  type DeviceGrant,
  type HostEvent,
  isPetPrincipalReadOnly,
  type PermissionMode,
  type PetGrantCap,
  type PetStreamPhase,
  type PetTokenPrincipal,
  type PetTokenWorkspaceGrant,
  type PetTraceStreamEvent,
  type PetTurnRole,
  type PetWorkspaceAccess,
  Routes,
  resolvePetWorkspaceAccess,
  type Snapshot,
  type StreamDelta,
  type TerminalInfo,
  type Workspace,
} from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import { computeWorktreeDepth } from "./env-context.ts";

const DEFAULT_SESSION_TTL_MS = 4 * 60 * 60_000; // 4 hours sliding window

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

interface SessionTokenEntry {
  agentId: string;
  token: string;
  hash: string;
  issuedAt: number;
  expiresAt: number;
}

interface PetTurnTokenEntry {
  principal: PetTokenPrincipal;
  token: string;
  hash: string;
  active: boolean;
  issuedAt: number;
  expiresAt: number;
}

/** Live computed access principal for a `Ramulus-Agent` caller (derived on demand from Agent + Workspace + Tree). */
export interface AgentPrincipal {
  agentId: string;
  hostId: string;
  projectId: string;
  workspaceId: string;
  rootAgentId: string;
  parentAgentId: string | null;
  permissionMode: PermissionMode;
  readOnly: boolean;
  depth: number;
  allowedPeerHostIds: readonly string[];
  scopeFence: AgentScopeFence | null;
  suiteName: string | null;
  profileName: string | null;
}

export interface WorkspaceScopeRecord {
  id: string;
  hostId: string;
  projectId: string;
  path: string;
  gitCommonDir: string | null;
  archived: boolean;
}

/** Snapshot, history and exact-ID reads must use the same visibility even for Agents outside the archived window. */
export function visibleReports(reports: AgentReport[], agentVisible: (id: string) => boolean, coordinationId?: string) {
  const checked = new Map<string, boolean>();
  return reports.filter((report) => {
    if (coordinationId !== undefined && report.coordinationId === coordinationId) return true;
    let allowed = checked.get(report.agentId);
    if (allowed === undefined) {
      allowed = agentVisible(report.agentId);
      checked.set(report.agentId, allowed);
    }
    return allowed;
  });
}

export class AgentAccessService {
  private readonly repo: CommandStore;
  private readonly hostId: string;
  private readonly hostName: string;
  private readonly hostOrigin: () => string;
  private readonly agentSocketPath: () => string | null;
  private readonly cliShimPath: string | null;
  private readonly scheduleWorkspaceId: (scheduleId: string) => string | null;
  private listTerminalsFn: () => TerminalInfo[] = () => [];
  private readonly now: () => number;
  private readonly sessionTtlMs: number;
  private readonly byHash = new Map<string, SessionTokenEntry>();
  private readonly byAgent = new Map<string, SessionTokenEntry>();
  private readonly petByHash = new Map<string, PetTurnTokenEntry>();
  private readonly petByTurn = new Map<string, PetTurnTokenEntry>();
  private onPetTurnInactiveFn: ((petId: string) => void) | null = null;
  private onPetSessionsDrainedFn: ((petId: string) => void) | null = null;
  /** O(1) RAM scope caches updated on workspace/agent events so SSE item.delta checks do zero SQLite/git I/O. */
  private readonly workspaceScopeCache = new Map<string, WorkspaceScopeRecord>();
  private readonly agentWorkspaceCache = new Map<string, string>();
  private readonly agentRootCache = new Map<string, string | null>();
  private static readonly MAX_WORKSPACE_SCOPE_CACHE = 512;
  private static readonly MAX_AGENT_SCOPE_CACHE = 2_000;
  private readonly unsubscribeRepo: (() => void) | null;

  private putBounded<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
    if (map.has(key)) map.delete(key);
    else if (map.size >= limit) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  constructor(options: {
    repo: CommandStore;
    hostId: string;
    hostName: string;
    hostOrigin: () => string;
    agentSocketPath?: () => string | null;
    cliShimPath?: string;
    scheduleWorkspaceId?: (scheduleId: string) => string | null;
    listTerminals?: () => TerminalInfo[];
    now?: () => number;
    sessionTtlMs?: number;
  }) {
    this.repo = options.repo;
    this.hostId = options.hostId;
    this.hostName = options.hostName;
    this.hostOrigin = options.hostOrigin;
    this.agentSocketPath = options.agentSocketPath ?? (() => null);
    this.cliShimPath = options.cliShimPath ?? null;
    this.scheduleWorkspaceId = options.scheduleWorkspaceId ?? (() => null);
    if (options.listTerminals) this.listTerminalsFn = options.listTerminals;
    this.now = options.now ?? Date.now;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.unsubscribeRepo =
      typeof options.repo.subscribe === "function"
        ? options.repo.subscribe((ev) => {
            if (ev.type === "workspace.upserted") {
              this.noteWorkspace(ev.workspace);
            } else if (ev.type === "workspace.deleted") {
              this.workspaceScopeCache.delete(ev.workspaceId);
            } else if (ev.type === "agent.upserted") {
              this.noteAgent(ev.agent);
              if (ev.agent.archived) {
                this.revokeSession(ev.agent.id);
              }
            }
          })
        : null;
  }

  setListTerminals(fn: () => TerminalInfo[]): void {
    this.listTerminalsFn = fn;
  }

  noteWorkspace(ws: Workspace): void {
    this.putBounded(
      this.workspaceScopeCache,
      ws.id,
      {
        id: ws.id,
        hostId: ws.hostId,
        projectId: ws.projectId,
        path: ws.path,
        gitCommonDir: ws.git?.gitCommonDir ?? null,
        archived: ws.archived,
      },
      AgentAccessService.MAX_WORKSPACE_SCOPE_CACHE,
    );
  }

  noteAgent(agent: Agent): void {
    this.putBounded(this.agentWorkspaceCache, agent.id, agent.workspaceId, AgentAccessService.MAX_AGENT_SCOPE_CACHE);
    this.putBounded(
      this.agentRootCache,
      agent.id,
      this.resolveRootAgentId(agent),
      AgentAccessService.MAX_AGENT_SCOPE_CACHE,
    );
  }

  private cachedWorkspaceScope(workspaceId: string): WorkspaceScopeRecord | null {
    const cached = this.workspaceScopeCache.get(workspaceId);
    if (cached) return cached;
    const ws = this.repo.workspace(workspaceId);
    if (!ws) return null;
    const entry: WorkspaceScopeRecord = {
      id: ws.id,
      hostId: ws.hostId,
      projectId: ws.projectId,
      path: ws.path,
      gitCommonDir: ws.git?.gitCommonDir ?? null,
      archived: ws.archived,
    };
    this.putBounded(this.workspaceScopeCache, ws.id, entry, AgentAccessService.MAX_WORKSPACE_SCOPE_CACHE);
    return entry;
  }

  private cachedAgentWorkspaceId(agentId: string): string | null {
    const cached = this.agentWorkspaceCache.get(agentId);
    if (cached !== undefined) return cached;
    const agent = this.repo.agent(agentId);
    if (!agent) return null;
    this.putBounded(this.agentWorkspaceCache, agent.id, agent.workspaceId, AgentAccessService.MAX_AGENT_SCOPE_CACHE);
    return agent.workspaceId;
  }

  private resolveParentAgentId(agent: Agent): string | null {
    if (agent.parentId) return agent.parentId;
    if (agent.spawnedByAgentId) return agent.spawnedByAgentId;
    if (agent.assignmentId) {
      const fromId = this.repo.assignment(agent.assignmentId)?.fromAgent.agentId;
      if (fromId && fromId !== "operator") return fromId;
    }
    return null;
  }

  private resolveRootAgentId(agent: Agent): string {
    if (agent.coordinationId) return agent.coordinationId;
    let cur: Agent = agent;
    const visited = new Set<string>([cur.id]);
    while (true) {
      const parentId = this.resolveParentAgentId(cur);
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);
      const parent = this.repo.agent(parentId);
      if (!parent) break;
      if (parent.coordinationId) return parent.coordinationId;
      cur = parent;
    }
    return cur.id;
  }

  private resolveDepth(agent: Agent): number {
    if (agent.assignmentId) {
      const asgn = this.repo.assignment(agent.assignmentId);
      if (asgn) return asgn.depth;
    }
    let depth = 0;
    let cur: Agent = agent;
    const visited = new Set<string>([cur.id]);
    while (true) {
      const parentId = this.resolveParentAgentId(cur);
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);
      const parent = this.repo.agent(parentId);
      if (!parent) break;
      depth += 1;
      if (parent.assignmentId) {
        const asgn = this.repo.assignment(parent.assignmentId);
        if (asgn) return depth + asgn.depth;
      }
      cur = parent;
    }
    return depth;
  }

  private cachedAgentRootId(agentId: string): string | null {
    const cached = this.agentRootCache.get(agentId);
    if (cached !== undefined) return cached;
    const agent = this.repo.agent(agentId);
    const rootId = agent ? this.resolveRootAgentId(agent) : null;
    this.putBounded(this.agentRootCache, agentId, rootId, AgentAccessService.MAX_AGENT_SCOPE_CACHE);
    return rootId;
  }

  /** Validates explicit cross-Host peer IDs supplied at Agent creation. */
  validateAllowedPeerHostIds(peerHostIds: readonly string[], permissionMode: PermissionMode): string[] {
    const unique = [...new Set(peerHostIds.filter(Boolean))];
    if (unique.length === 0) return [];
    if (permissionMode === "read-only" || unique.some((id) => !this.repo.peerHost(id))) {
      throw new CommandError(
        "agent_scope_forbidden",
        "Choose configured Peer Hosts and a non-read-only permission mode for cross-Host dispatch",
      );
    }
    return unique;
  }

  /** True when the Agent carries an internal domain fence that restricts general workspace actions. */
  private isDomainFenced(fence: AgentScopeFence | null): boolean {
    if (!fence) return false;
    // Spec implementation agents (allowCodeWrite: true) retain full workspace/worktree/orchestration abilities.
    if (fence.kind === "spec" && fence.allowCodeWrite) return false;
    return true;
  }

  /** Derives the live AgentPrincipal for an Agent directly from persisted Agent + Workspace + Tree state. */
  principalForAgent(agentId: string, opts?: { includeArchived?: boolean }): AgentPrincipal | null {
    const agent = this.repo.agent(agentId);
    if (!agent) return null;
    if (!opts?.includeArchived && agent.archived) return null;
    const ws = this.cachedWorkspaceScope(agent.workspaceId);
    if (!ws) return null;
    const scopeFence = agent.scopeFence ?? null;
    const readOnly = agent.permissionMode === "read-only";
    const depth = this.resolveDepth(agent);
    const rootAgentId = this.resolveRootAgentId(agent);
    this.putBounded(this.agentWorkspaceCache, agent.id, agent.workspaceId, AgentAccessService.MAX_AGENT_SCOPE_CACHE);
    this.putBounded(this.agentRootCache, agent.id, rootAgentId, AgentAccessService.MAX_AGENT_SCOPE_CACHE);

    const canOrchestrate = !readOnly && !this.isDomainFenced(scopeFence);
    const allowedPeerHostIds = canOrchestrate ? [...(agent.allowedPeerHostIds ?? [])] : [];

    return {
      agentId: agent.id,
      hostId: this.hostId,
      projectId: ws.projectId,
      workspaceId: ws.id,
      rootAgentId,
      parentAgentId: this.resolveParentAgentId(agent),
      permissionMode: agent.permissionMode,
      readOnly,
      depth,
      allowedPeerHostIds,
      scopeFence,
      suiteName: agent.suite ?? null,
      profileName: agent.profile ?? null,
    };
  }

  /** Concise derived access summary returned by `GET /api/agents/:id/context`. */
  accessSummary(agentId: string): AgentAccessSummary | null {
    const p = this.principalForAgent(agentId, { includeArchived: true });
    if (!p) return null;
    return {
      readOnly: p.readOnly,
      depth: p.depth,
      allowedPeerHostIds: [...p.allowedPeerHostIds],
      ...(p.scopeFence ? { scopeFence: p.scopeFence } : {}),
    };
  }

  /** Issues or returns a valid in-memory session token for the given active Agent. */
  issueSessionToken(agentId: string): string | null {
    const principal = this.principalForAgent(agentId);
    if (!principal) return null;
    const now = this.now();
    const existing = this.byAgent.get(agentId);
    if (existing && existing.expiresAt > now) {
      existing.expiresAt = now + this.sessionTtlMs;
      return existing.token;
    }
    if (existing) this.byHash.delete(existing.hash);
    const token = randomBytes(32).toString("base64url");
    const hash = hashToken(token);
    const entry: SessionTokenEntry = {
      agentId,
      token,
      hash,
      issuedAt: now,
      expiresAt: now + this.sessionTtlMs,
    };
    this.byHash.set(hash, entry);
    this.byAgent.set(agentId, entry);
    return token;
  }

  /** Sliding TTL renewal when a turn starts or continues. */
  renewSession(agentId: string): void {
    const existing = this.byAgent.get(agentId);
    if (!existing) return;
    existing.expiresAt = this.now() + this.sessionTtlMs;
  }

  /** Immediately revokes the in-memory session token when a native session closes or Agent archives. */
  revokeSession(agentId: string): void {
    const existing = this.byAgent.get(agentId);
    if (!existing) return;
    this.byHash.delete(existing.hash);
    this.byAgent.delete(agentId);
  }

  clearSessions(): void {
    this.byHash.clear();
    this.byAgent.clear();
    this.petByHash.clear();
    this.petByTurn.clear();
    this.workspaceScopeCache.clear();
    this.agentWorkspaceCache.clear();
    this.agentRootCache.clear();
    this.unsubscribeRepo?.();
  }

  /** Issues an in-memory `Ramulus-Agent` token bound to a Pet turn principal (zero SQLite FK dependency). */
  issuePetToken(input: {
    petId: string;
    turnId: string;
    role: PetTurnRole;
    workerId?: string | null;
    delegationId?: string | null;
    grantCap?: PetGrantCap | null;
    untrustedSource?: boolean;
    readOnly?: boolean;
    workspaceGrants?: readonly PetTokenWorkspaceGrant[];
    computerScope?: ComputerScope | null;
    allowCrossHostDelegation?: boolean;
  }): { token: string; principal: PetTokenPrincipal } {
    this.revokePetTurn(input.turnId, { silent: true });
    const now = this.now();
    const readOnly = Boolean(input.readOnly || input.untrustedSource || input.grantCap === "readonly_triage");
    const principal: PetTokenPrincipal = {
      actorKind: "pet_turn",
      petId: input.petId,
      turnId: input.turnId,
      role: input.role,
      workerId: input.workerId ?? null,
      delegationId: input.delegationId ?? null,
      grantCap: input.grantCap ?? null,
      untrustedSource: input.untrustedSource ?? false,
      readOnly,
      allowCrossHostDelegation: input.allowCrossHostDelegation !== false,
      workspaceGrants: [...(input.workspaceGrants ?? [])],
      computerScope: input.computerScope ?? null,
    };
    const token = randomBytes(32).toString("base64url");
    const hash = hashToken(token);
    const entry: PetTurnTokenEntry = {
      principal,
      token,
      hash,
      active: true,
      issuedAt: now,
      expiresAt: now + this.sessionTtlMs,
    };
    this.petByHash.set(hash, entry);
    this.petByTurn.set(input.turnId, entry);
    return { token, principal };
  }

  /** Rebinds an existing warm Pet session token to a new turnId while refreshing TTL and access state. */
  rebindPetTurn(
    previousTurnId: string,
    input: {
      petId: string;
      turnId: string;
      role: PetTurnRole;
      workerId?: string | null;
      delegationId?: string | null;
      grantCap?: PetGrantCap | null;
      untrustedSource?: boolean;
      readOnly?: boolean;
      workspaceGrants?: readonly PetTokenWorkspaceGrant[];
      computerScope?: ComputerScope | null;
      allowCrossHostDelegation?: boolean;
    },
  ): PetTokenPrincipal | null {
    const entry = this.petByTurn.get(previousTurnId);
    const now = this.now();
    if (
      !entry ||
      entry.expiresAt <= now ||
      entry.principal.petId !== input.petId ||
      entry.principal.role !== input.role
    ) {
      return null;
    }
    const readOnly = Boolean(input.readOnly || input.untrustedSource || input.grantCap === "readonly_triage");
    const nextPrincipal: PetTokenPrincipal = {
      actorKind: "pet_turn",
      petId: input.petId,
      turnId: input.turnId,
      role: input.role,
      workerId: input.workerId ?? null,
      delegationId: input.delegationId ?? null,
      grantCap: input.grantCap ?? null,
      untrustedSource: input.untrustedSource ?? false,
      readOnly,
      allowCrossHostDelegation: input.allowCrossHostDelegation !== false,
      workspaceGrants: [...(input.workspaceGrants ?? [])],
      computerScope: input.computerScope ?? null,
    };
    this.petByTurn.delete(previousTurnId);
    entry.principal = nextPrincipal;
    entry.active = true;
    entry.expiresAt = now + this.sessionTtlMs;
    this.petByTurn.set(input.turnId, entry);
    return nextPrincipal;
  }

  setPetLifecycleHooks(hooks: {
    onPetTurnInactive?: (petId: string) => void;
    onPetSessionsDrained?: (petId: string) => void;
  }): void {
    this.onPetTurnInactiveFn = hooks.onPetTurnInactive ?? null;
    this.onPetSessionsDrainedFn = hooks.onPetSessionsDrained ?? null;
  }

  private hasActivePetTurn(petId: string): boolean {
    for (const entry of this.petByTurn.values()) {
      if (entry.principal.petId === petId) return true;
    }
    return false;
  }

  setPetTurnActive(turnId: string, active: boolean): void {
    const entry = this.petByTurn.get(turnId);
    if (!entry) return;
    entry.active = active;
    if (active) {
      entry.expiresAt = this.now() + this.sessionTtlMs;
    } else {
      this.onPetTurnInactiveFn?.(entry.principal.petId);
    }
  }

  revokePetTurn(turnId: string, options?: { silent?: boolean }): void {
    const entry = this.petByTurn.get(turnId);
    if (!entry) return;
    this.petByTurn.delete(turnId);
    this.petByHash.delete(entry.hash);
    if (!options?.silent && !this.hasActivePetTurn(entry.principal.petId)) {
      this.onPetSessionsDrainedFn?.(entry.principal.petId);
    }
  }

  revokePetTokensForPet(petId: string): void {
    let removed = false;
    for (const [turnId, entry] of this.petByTurn.entries()) {
      if (entry.principal.petId === petId) {
        this.petByTurn.delete(turnId);
        this.petByHash.delete(entry.hash);
        removed = true;
      }
    }
    if (removed) {
      this.onPetSessionsDrainedFn?.(petId);
    }
  }

  /** Verifies `Authorization: Ramulus-Agent <token>` for a Pet turn principal. */
  verifyPetHeader(header: string | undefined): PetTokenPrincipal | null {
    const m = /^Ramulus-Agent\s+([A-Za-z0-9_-]{32,128})$/.exec(header ?? "");
    if (!m?.[1]) return null;
    const entry = this.petByHash.get(hashToken(m[1]));
    if (!entry) return null;
    const now = this.now();
    if (entry.expiresAt <= now) {
      this.petByHash.delete(entry.hash);
      if (this.petByTurn.get(entry.principal.turnId)?.hash === entry.hash) {
        this.petByTurn.delete(entry.principal.turnId);
      }
      return null;
    }
    if (!entry.active) return null;
    return entry.principal;
  }

  /** Clean minimal environment injected into a Pet turn subprocess. */
  envForPetTurn(
    principal: PetTokenPrincipal,
    token: string,
    extra?: { outputDir?: string; scratchRelDir?: string | null },
  ): Record<string, string> {
    const socketPath = this.agentSocketPath();
    return {
      RAMULUS_HOST_URL: this.hostOrigin(),
      ...(socketPath ? { RAMULUS_HOST_SOCKET: socketPath } : {}),
      RAMULUS_AGENT_TOKEN: token,
      RAMULUS_PET_ID: principal.petId,
      RAMULUS_PET_ROLE: principal.role,
      ...(principal.workerId ? { RAMULUS_PET_WORKER_ID: principal.workerId } : {}),
      ...(principal.delegationId ? { RAMULUS_PET_DELEGATION_ID: principal.delegationId } : {}),
      ...(extra?.scratchRelDir ? { RAMULUS_PET_SCRATCH_DIR: extra.scratchRelDir } : {}),
      ...(this.cliShimPath ? { RAMULUS_CLI_BIN: this.cliShimPath } : {}),
    };
  }

  /** Verifies `Authorization: Ramulus-Agent <token>` against live in-memory TTL and active Agent state. */
  verifyHeader(header: string | undefined): AgentPrincipal | null {
    const m = /^Ramulus-Agent\s+([A-Za-z0-9_-]{32,128})$/.exec(header ?? "");
    if (!m?.[1]) return null;
    const entry = this.byHash.get(hashToken(m[1]));
    if (!entry) return null;
    const now = this.now();
    if (entry.expiresAt <= now) {
      this.byHash.delete(entry.hash);
      if (this.byAgent.get(entry.agentId)?.hash === entry.hash) this.byAgent.delete(entry.agentId);
      return null;
    }
    const principal = this.principalForAgent(entry.agentId);
    if (!principal) {
      this.revokeSession(entry.agentId);
      return null;
    }
    return principal;
  }

  /** Clean minimal environment injected into every Host-spawned Agent subprocess. */
  envForAgent(agentId: string): Record<string, string> | undefined {
    const principal = this.principalForAgent(agentId);
    if (!principal) return undefined;
    const token = this.issueSessionToken(agentId);
    if (!token) return undefined;
    const socketPath = this.agentSocketPath();
    const fence = principal.scopeFence;
    return {
      RAMULUS_HOST_URL: this.hostOrigin(),
      ...(socketPath ? { RAMULUS_HOST_SOCKET: socketPath } : {}),
      RAMULUS_AGENT_TOKEN: token,
      RAMULUS_AGENT_ID: principal.agentId,
      RAMULUS_WORKSPACE_ID: principal.workspaceId,
      RAMULUS_PROJECT_ID: principal.projectId,
      ...(this.cliShimPath ? { RAMULUS_CLI_BIN: this.cliShimPath } : {}),
      ...(fence?.kind === "spec" && fence.allowedSourceIds[0]
        ? { RAMULUS_SPEC_SOURCE_ID: fence.allowedSourceIds[0] }
        : {}),
      ...(fence?.kind === "spec" && fence.changeId ? { RAMULUS_SPEC_CHANGE_ID: fence.changeId } : {}),
    };
  }

  // ── Scope & capability helpers (pure derived rules, zero capability tables) ──

  /** Full workspace write/orchestration mode (non-read-only, no internal domain fence). */
  canMutateWorkspace(p: AgentPrincipal): boolean {
    return !p.readOnly && !this.isDomainFenced(p.scopeFence);
  }

  /** Can observe/list Computer sessions (general workspace Agents only, not domain-fenced internal Agents). */
  canObserveComputer(p: AgentPrincipal): boolean {
    return !this.isDomainFenced(p.scopeFence);
  }

  /** Can drive Computer sessions (mutating non-fenced workspace Agents). */
  canActComputer(p: AgentPrincipal): boolean {
    return !p.readOnly && !this.isDomainFenced(p.scopeFence);
  }

  /** Can act on Browser sessions (mutating unfenced workspace Agents). */
  canActBrowser(p: AgentPrincipal): boolean {
    return !p.readOnly && !this.isDomainFenced(p.scopeFence);
  }

  /** Can observe Browser sessions (all Agents). */
  canObserveBrowser(_p: AgentPrincipal): boolean {
    return true;
  }

  /** Checks whether a Workspace is dynamically visible to this Agent (own workspace, sibling worktrees, or same non-personal Project). */
  workspaceVisible(p: AgentPrincipal, workspaceId: string): boolean {
    if (workspaceId === p.workspaceId) return true;
    if (this.isDomainFenced(p.scopeFence)) return false;
    const ws = this.cachedWorkspaceScope(workspaceId);
    if (!ws) return false;
    const ownWs = this.cachedWorkspaceScope(p.workspaceId);
    if (ownWs?.gitCommonDir && ws.gitCommonDir && ownWs.gitCommonDir === ws.gitCommonDir) {
      return true;
    }
    if (!ws.archived && ws.projectId === p.projectId) {
      const project = this.repo.project(ws.projectId);
      if (project && !project.personal) return true;
    }
    return false;
  }

  /** Checks whether an Agent is visible to this Agent (self, same coordination tree, or allowed workspace). */
  agentVisible(p: AgentPrincipal, targetAgentId: string): boolean {
    if (targetAgentId === p.agentId || targetAgentId === p.rootAgentId) return true;
    const targetRoot = this.cachedAgentRootId(targetAgentId);
    if (targetRoot && targetRoot === p.rootAgentId) return true;
    const workspaceId = this.cachedAgentWorkspaceId(targetAgentId);
    return !!workspaceId && this.workspaceVisible(p, workspaceId);
  }

  /** Checks whether a Command is authorized for a `Ramulus-Agent` caller. Returns null if allowed or { status: 403, code, message }. */
  checkCommand(p: AgentPrincipal, cmd: Command): { status: 403; code: string; message: string } | null {
    const deny = (code: string, message: string) => ({ status: 403 as const, code, message });
    const fence = p.scopeFence;
    const fullWorkspace = this.canMutateWorkspace(p);

    // ── 1. Hard human-only security redlines (never allowed for any Agent) ──
    // Native goal changes carry explicit user provenance and can start autonomous work.
    if (cmd.type === "agent.goal" || (cmd.type === "agent.create" && cmd.startAsGoal))
      return deny("human_only", "Native goal controls require a human operator");
    if (cmd.type === "agent.answer") {
      return deny(
        "permission_answer_human_only",
        "Native permission approvals and question answers require a human operator",
      );
    }
    if (cmd.type === "schedule.setExecution") {
      return deny("human_only", "Scheduled task execution policy requires a human operator");
    }
    if ((cmd.type === "library.add" || cmd.type === "library.update") && cmd.resource.kind === "hook") {
      return deny("human_only", "Library Hook script approval requires a human operator");
    }
    if (cmd.type === "library.settings.update" || cmd.type === "library.setOffHere") {
      return deny("human_only", "Library global routing and Host sync settings require a human operator");
    }
    if (cmd.type === "library.target" && cmd.enabled) {
      const targetEntry = this.repo.libraryEntry(cmd.entryId);
      if (targetEntry?.resource.kind === "hook") {
        return deny("human_only", "Enabling a Library Hook requires human operator approval");
      }
    }
    if (cmd.type === "library.targetBatch" && cmd.enabled) {
      for (const entryId of cmd.entryIds) {
        if (this.repo.libraryEntry(entryId)?.resource.kind === "hook") {
          return deny("human_only", "Enabling a Library Hook requires human operator approval");
        }
      }
    }
    if (cmd.type === "project.delete") {
      return deny("human_only", "Deleting a project requires a human operator");
    }
    if (cmd.type === "worktree.bootstrap.trust") {
      return deny("human_only", "Trusting a worktree bootstrap setup command requires a human operator");
    }
    if (
      cmd.type === "computer.handoff.resume" ||
      cmd.type === "computer.session.resume" ||
      cmd.type === "computer.emergencyStop" ||
      cmd.type === "computer.settings.update" ||
      cmd.type === "browser.handoff.resume"
    ) {
      return deny("human_only", "This Computer/Browser control operation requires a human operator");
    }
    if (
      cmd.type === "knowledge.source.mount" ||
      cmd.type === "knowledge.source.update" ||
      cmd.type === "knowledge.source.unmount" ||
      cmd.type === "knowledge.source.promote" ||
      cmd.type === "knowledge.history.rollback" ||
      cmd.type === "spec.change.archive"
    ) {
      return deny("human_only", `Operation ${cmd.type} requires a human operator`);
    }
    if (cmd.type === "spec.change.updateStatus" && (cmd.status === "approved" || cmd.status === "archived")) {
      return deny("human_only", "Approving or archiving Spec changes requires a human operator");
    }

    // ── 2. Spec commands (honor internal Spec fence & read-only mode) ──
    if (cmd.type === "knowledge.source.reindex") {
      return fullWorkspace || fence?.kind === "spec"
        ? null
        : deny("agent_scope_forbidden", "Rebuilding the knowledge index requires write access");
    }
    if (cmd.type.startsWith("spec.")) {
      if (cmd.type === "spec.task.dispatch") {
        const canDispatch = !p.readOnly && (fence === null || (fence.kind === "spec" && fence.allowCodeWrite));
        if (!canDispatch) {
          return deny("agent_scope_forbidden", "Dispatching Spec implementation is not permitted in this mode");
        }
        return null;
      }
      const canWriteSpec = fence?.kind === "spec" || fullWorkspace;
      if (!canWriteSpec) {
        return deny("agent_scope_forbidden", "Modifying Specs is blocked in read-only or fenced mode");
      }
      if (fence?.kind === "spec") {
        const sourceId =
          "sourceId" in cmd
            ? cmd.sourceId
            : "changeId" in cmd
              ? this.repo.specChange(cmd.changeId)?.sourceId
              : "threadId" in cmd
                ? this.repo.specComment(cmd.threadId)?.sourceId
                : undefined;
        if (sourceId && fence.allowedSourceIds.length > 0 && !fence.allowedSourceIds.includes(sourceId)) {
          return deny("agent_scope_forbidden", "Target Spec source is outside this Agent's Spec fence");
        }
        if (cmd.type === "spec.doc.save" && fence.allowedRelativePrefixes.length > 0) {
          const norm = cmd.relPath.replace(/\\/g, "/").replace(/^\/+/, "");
          const okPrefix = fence.allowedRelativePrefixes.some(
            (pref) => norm === pref || norm.startsWith(`${pref.replace(/\/+$/, "")}/`),
          );
          if (!okPrefix) {
            return deny("agent_scope_forbidden", "Target Spec file path is outside this Agent's Spec prefix fence");
          }
        }
      }
      return null;
    }

    // ── 3. Computer commands ──
    if (cmd.type === "computer.session.open") {
      if (!this.canObserveComputer(p)) {
        return deny("agent_scope_forbidden", "Computer control is not available in this domain-fenced session");
      }
      if (p.readOnly) {
        return deny("agent_scope_forbidden", "Opening Computer sessions is blocked in read-only permission mode");
      }
      if (cmd.workspaceId && !this.workspaceVisible(p, cmd.workspaceId)) {
        return deny("agent_scope_forbidden", "Target workspace is outside this Agent's scope");
      }
      return null;
    }
    if (cmd.type === "computer.session.close" || cmd.type === "computer.session.update") {
      if (!this.canActComputer(p)) {
        return deny("agent_scope_forbidden", "Modifying Computer sessions is blocked in read-only or fenced mode");
      }
      const session = this.repo.computerSession(cmd.sessionId);
      if (
        session &&
        session.agentId !== p.agentId &&
        (!session.workspaceId || !this.workspaceVisible(p, session.workspaceId))
      ) {
        return deny("agent_scope_forbidden", "Computer session is outside this Agent's scope");
      }
      return null;
    }
    if (cmd.type === "computer.handoff.request" || cmd.type === "computer.handoff.cancel") {
      if (!this.canObserveComputer(p)) {
        return deny("agent_scope_forbidden", "Computer control is not available in this domain-fenced session");
      }
      const session = this.repo.computerSession(cmd.sessionId);
      if (
        session &&
        session.agentId !== p.agentId &&
        (!session.workspaceId || !this.workspaceVisible(p, session.workspaceId))
      ) {
        return deny("agent_scope_forbidden", "Computer session is outside this Agent's scope");
      }
      return null;
    }

    // ── 4. Browser commands ──
    if (cmd.type === "browser.session.open") {
      if (!this.canActBrowser(p)) {
        return deny("agent_scope_forbidden", "Opening Browser sessions is blocked in read-only mode");
      }
      if (cmd.workspaceId && !this.workspaceVisible(p, cmd.workspaceId)) {
        return deny("agent_scope_forbidden", "Target workspace is outside this Agent's scope");
      }
      return null;
    }
    if (cmd.type === "browser.session.close" || cmd.type === "browser.session.update") {
      if (!this.canActBrowser(p)) {
        return deny("agent_scope_forbidden", "Modifying Browser sessions is blocked in read-only mode");
      }
      const session = this.repo.browserSession(cmd.sessionId);
      if (
        session &&
        session.agentId !== p.agentId &&
        (!session.workspaceId || !this.workspaceVisible(p, session.workspaceId))
      ) {
        return deny("agent_scope_forbidden", "Browser session is outside this Agent's scope");
      }
      return null;
    }
    if (cmd.type === "browser.handoff.request" || cmd.type === "browser.handoff.cancel") {
      const session = this.repo.browserSession(cmd.sessionId);
      if (
        session &&
        session.agentId !== p.agentId &&
        (!session.workspaceId || !this.workspaceVisible(p, session.workspaceId))
      ) {
        return deny("agent_scope_forbidden", "Browser session is outside this Agent's scope");
      }
      return null;
    }

    // ── 5. Orchestration & Agent lifecycle ──
    switch (cmd.type) {
      case "agent.create":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Spawning subagents is blocked in read-only or fenced mode");
        }
        if (!this.workspaceVisible(p, cmd.workspaceId)) {
          return deny("agent_scope_forbidden", "Target workspace is outside this Agent's scope");
        }
        if (cmd.carriedContext && !this.agentVisible(p, cmd.carriedContext.sourceAgentId)) {
          return deny("agent_scope_forbidden", "Source Agent is outside current scope");
        }
        return null;

      case "agent.delegate":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Delegating subagents is blocked in read-only or fenced mode");
        }
        if (cmd.targetHostId && cmd.targetHostId !== this.hostId) {
          if (!p.allowedPeerHostIds.includes(cmd.targetHostId)) {
            return deny("agent_scope_forbidden", "Cross-Host delegation to target Host is not authorized");
          }
          return null;
        }
        if (cmd.targetWorkspaceId && !this.workspaceVisible(p, cmd.targetWorkspaceId)) {
          return deny("agent_scope_forbidden", "Target workspace is outside this Agent's scope");
        }
        if (cmd.createWorktree?.sourceWorkspaceId && !this.workspaceVisible(p, cmd.createWorktree.sourceWorkspaceId)) {
          return deny("agent_scope_forbidden", "Worktree source workspace is outside this Agent's scope");
        }
        return null;

      case "assignment.apply":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Applying delegation DAGs is blocked in read-only or fenced mode");
        }
        for (const node of cmd.nodes) {
          if (node.targetHostId && node.targetHostId !== this.hostId) {
            if (!p.allowedPeerHostIds.includes(node.targetHostId)) {
              return deny("agent_scope_forbidden", `Cross-Host delegation to ${node.targetHostId} is not authorized`);
            }
          } else {
            if (node.targetWorkspaceId && !this.workspaceVisible(p, node.targetWorkspaceId)) {
              return deny("agent_scope_forbidden", "DAG node target workspace is outside this Agent's scope");
            }
            if (
              node.createWorktree?.sourceWorkspaceId &&
              !this.workspaceVisible(p, node.createWorktree.sourceWorkspaceId)
            ) {
              return deny("agent_scope_forbidden", "DAG node worktree source workspace is outside this Agent's scope");
            }
          }
        }
        return null;

      case "assignment.approve":
      case "assignment.cancel":
      case "assignment.reconcile":
      case "assignment.retry":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Controlling assignments is blocked in read-only or fenced mode");
        }
        return null;

      case "agent.report":
      case "agent.ask":
      case "agent.reply":
        return null;

      case "agent.handoff":
        if (cmd.targetAgentId) {
          if (!fullWorkspace) {
            return deny("agent_scope_forbidden", "Handing off to another Agent is blocked in read-only or fenced mode");
          }
          if (!this.agentVisible(p, cmd.targetAgentId)) {
            return deny("agent_scope_forbidden", "Handoff target Agent is outside current scope");
          }
          return null;
        }
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Creating a handoff Agent is blocked in read-only or fenced mode");
        }
        if (!this.workspaceVisible(p, cmd.targetWorkspaceId)) {
          return deny("agent_scope_forbidden", "Handoff target workspace is outside this Agent's scope");
        }
        return null;

      case "agent.fork":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Forking Agents is blocked in read-only or fenced mode");
        }
        if (!this.agentVisible(p, cmd.agentId)) {
          return deny("agent_scope_forbidden", "Source Agent is outside current scope");
        }
        if (cmd.targetWorkspaceId && !this.workspaceVisible(p, cmd.targetWorkspaceId)) {
          return deny("agent_scope_forbidden", "Target workspace is outside this Agent's scope");
        }
        return null;

      case "agent.archiveBatch":
        for (const targetId of cmd.agentIds) {
          if (!this.agentVisible(p, targetId)) {
            return deny("agent_scope_forbidden", "Target Agent is outside current scope");
          }
          if (targetId !== p.agentId && !fullWorkspace) {
            return deny("agent_scope_forbidden", "Controlling other Agents is blocked in read-only or fenced mode");
          }
        }
        return null;

      case "agent.configure":
        if (!this.agentVisible(p, cmd.agentId)) {
          return deny("agent_scope_forbidden", "Target Agent is outside current scope");
        }
        if (cmd.agentId !== p.agentId && !fullWorkspace) {
          return deny("agent_scope_forbidden", "Controlling other Agents is blocked in read-only or fenced mode");
        }
        if (
          cmd.agentId === p.agentId &&
          !fullWorkspace &&
          (cmd.suite !== undefined || cmd.profile !== undefined || cmd.builtinSkills !== undefined)
        ) {
          return deny(
            "agent_scope_forbidden",
            "Changing Suite, Profile, or built-in skills is blocked in read-only or fenced mode",
          );
        }
        // Prevent an Agent from self-escalating its own permissionMode above its current level.
        if (cmd.agentId === p.agentId && cmd.permissionMode !== p.permissionMode) {
          return deny("human_only", "Changing an Agent's permission mode requires a human operator");
        }
        return null;

      case "agent.send":
      case "agent.stop":
      case "agent.rename":
      case "agent.archive":
      case "agent.pin":
      case "agent.switchExecutor":
      case "agent.carriedContext.update":
      case "agent.markRead":
      case "agent.followUp.edit":
      case "agent.followUp.move":
      case "agent.followUp.withdraw":
      case "agent.followUp.continue":
      case "agent.followUp.pause":
      case "agent.followUp.steer":
      case "agent.compact":
      case "agent.review":
        if (!this.agentVisible(p, cmd.agentId)) {
          return deny("agent_scope_forbidden", "Target Agent is outside current scope");
        }
        if (cmd.agentId !== p.agentId && !fullWorkspace) {
          return deny("agent_scope_forbidden", "Controlling other Agents is blocked in read-only or fenced mode");
        }
        return null;

      // ── 7. Project, Workspace & Worktree ──
      case "project.create":
      case "project.rename":
      case "project.setGroupKey":
      case "project.setAvatar":
        return deny("human_only", "Project management requires a human operator");

      case "workspace.add":
      case "workspace.addBatch":
      case "workspace.create":
      case "workspace.reconcile":
        return fullWorkspace
          ? null
          : deny("agent_scope_forbidden", "Registering workspaces is blocked in read-only or fenced mode");

      case "workspace.rename":
      case "workspace.setAvatar":
      case "workspace.archive":
      case "workspace.move":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Workspace management is blocked in read-only or fenced mode");
        }
        return this.workspaceVisible(p, cmd.workspaceId)
          ? null
          : deny("agent_scope_forbidden", "Workspace is outside this Agent's scope");

      case "worktree.create":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Managing worktrees is blocked in read-only or fenced mode");
        }
        return this.workspaceVisible(p, cmd.sourceWorkspaceId)
          ? null
          : deny("agent_scope_forbidden", "Base workspace is outside this Agent's scope");

      case "worktree.transfer": {
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Transferring worktrees is blocked in read-only or fenced mode");
        }
        if (!this.agentVisible(p, cmd.sourceAgentId)) {
          return deny("agent_scope_forbidden", "Source Agent is outside current scope");
        }
        if (cmd.createWorktree) {
          const srcAgent = this.repo.agent(cmd.sourceAgentId);
          const srcWsId = cmd.createWorktree.sourceWorkspaceId ?? srcAgent?.workspaceId ?? "";
          if (srcWsId && !this.workspaceVisible(p, srcWsId)) {
            return deny("agent_scope_forbidden", "Base workspace is outside this Agent's scope");
          }
        }
        if (cmd.targetWorkspaceId && !this.workspaceVisible(p, cmd.targetWorkspaceId)) {
          return deny("agent_scope_forbidden", "Target workspace is outside this Agent's scope");
        }
        return null;
      }

      case "worktree.adopt":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Adopting worktrees is blocked in read-only or fenced mode");
        }
        return this.workspaceVisible(p, cmd.sourceWorkspaceId)
          ? null
          : deny("agent_scope_forbidden", "Source workspace is outside this Agent's scope");

      case "worktree.reconcile": {
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Reconciling worktrees is blocked in read-only or fenced mode");
        }
        const op = this.repo.worktreeOp(cmd.operationId);
        if (op) {
          const scopeWs = op.workspaceId ?? op.sourceWorkspaceId;
          if (scopeWs && !this.workspaceVisible(p, scopeWs)) {
            return deny("agent_scope_forbidden", "Worktree operation is outside this Agent's scope");
          }
        }
        return null;
      }

      case "worktree.remove": {
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Git/worktree mutations are blocked in read-only or fenced mode");
        }
        if (!this.workspaceVisible(p, cmd.workspaceId)) {
          return deny("agent_scope_forbidden", "Target worktree is outside this Agent's scope");
        }
        if ((cmd.childWorktreePolicy ?? "cascade") === "cascade") {
          const all = this.repo.workspaces();
          const childrenByOrigin = new Map<string, string[]>();
          for (const w of all) {
            if (!w.originWorkspaceId || w.originWorkspaceId === w.id || w.primary) continue;
            const list = childrenByOrigin.get(w.originWorkspaceId) ?? [];
            list.push(w.id);
            childrenByOrigin.set(w.originWorkspaceId, list);
          }
          const queue = [...(childrenByOrigin.get(cmd.workspaceId) ?? [])];
          const visited = new Set<string>([cmd.workspaceId]);
          while (queue.length > 0) {
            const nextId = queue.shift();
            if (!nextId || visited.has(nextId)) continue;
            visited.add(nextId);
            if (!this.workspaceVisible(p, nextId)) {
              return deny("agent_scope_forbidden", "Descendant worktree is outside this Agent's scope");
            }
            for (const kid of childrenByOrigin.get(nextId) ?? []) queue.push(kid);
          }
        }
        return null;
      }

      case "worktree.sync":
      case "git.fetch":
      case "git.push":
      case "git.pr.create":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Git/worktree mutations are blocked in read-only or fenced mode");
        }
        return this.workspaceVisible(p, cmd.workspaceId)
          ? null
          : deny("agent_scope_forbidden", "Target worktree is outside this Agent's scope");

      case "worktree.merge":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Merging worktrees is blocked in read-only or fenced mode");
        }
        if (!this.workspaceVisible(p, cmd.sourceWorkspaceId) || !this.workspaceVisible(p, cmd.targetWorkspaceId)) {
          return deny("agent_scope_forbidden", "Both worktrees in a merge must be within this Agent's scope");
        }
        return null;

      // ── 8. Schedules & Runs ──
      case "schedule.create":
      case "schedule.update":
      case "schedule.enable":
      case "schedule.remove":
      case "schedule.run":
      case "workRun.cancel":
      case "workRun.resume":
        return fullWorkspace
          ? null
          : deny("agent_scope_forbidden", "Managing schedules and runs is blocked in read-only or fenced mode");

      // ── 9. Library (non-hook entries only; hooks & global settings blocked above) ──
      case "library.add":
      case "library.update":
      case "library.remove":
      case "library.removeBatch":
      case "library.setDisabled":
      case "library.target":
      case "library.targetBatch":
        return fullWorkspace
          ? null
          : deny("agent_scope_forbidden", "Managing Library entries is blocked in read-only or fenced mode");

      // ── 10. Pet (reserved for human operator and Pet turn tokens) ──
      case "pet.configure":
      case "pet.matter.create":
      case "pet.matter.update":
      case "pet.matter.resolve":
      case "pet.matter.archive":
      case "pet.memory.upsert":
      case "pet.memory.pin":
      case "pet.memory.forget":
      case "pet.trigger.upsert":
      case "pet.trigger.remove":
      case "pet.trigger.enable":
      case "pet.trigger.test":
        return deny("agent_scope_forbidden", "Pet mutations require a human operator or Pet turn token");

      default:
        return deny(
          "agent_scope_forbidden",
          `Agent token is not allowed to execute command ${(cmd as { type: string }).type}`,
        );
    }
  }

  /** Checks whether an HTTP route is permitted for a `Ramulus-Agent` caller. */
  allowsRoute(p: AgentPrincipal, method: string, path: string): boolean {
    const fence = p.scopeFence;
    const fullWorkspace = this.canMutateWorkspace(p);

    if (
      path === Routes.context ||
      path === Routes.skills ||
      path.startsWith(`${Routes.skills}/`) ||
      path === Routes.profiles ||
      path.startsWith(`${Routes.profiles}/`) ||
      path === Routes.suites ||
      path.startsWith(`${Routes.suites}/`)
    ) {
      return true;
    }
    if (path === Routes.capacity) return true;
    if (path.startsWith("/api/avatars/github/") && method === "GET") return true;
    if (path === Routes.commands && method === "POST") return true;
    if (path.startsWith("/api/receipts/") && method === "GET") return true;
    if (path === Routes.events && method === "GET") return true;
    if (
      (path === Routes.snapshot || path === Routes.snapshotDeferred || path === Routes.executorModels) &&
      method === "GET"
    )
      return fence === null;
    if (path === Routes.workspaceLocate && method === "GET") return true;
    if (path === Routes.worktreeDiff || path === Routes.worktreeCheckConflicts) {
      return fence === null;
    }
    if (path.startsWith("/api/orchestration/") || path === Routes.searchAgents) {
      return fence === null;
    }
    if (path === Routes.historySessions || path === Routes.historySearch || path === Routes.historyExport) {
      return method === "GET" && fence === null;
    }
    if (path.startsWith("/api/history/")) {
      return false;
    }
    if (path === Routes.schedulingRecommend) {
      return fence === null;
    }
    if (/^\/api\/agents\/([^/]+)\/genui$/.test(path)) {
      const m = /^\/api\/agents\/([^/]+)\/genui$/.exec(path);
      const targetId = m?.[1] ? decodeURIComponent(m[1]) : "";
      if (method === "POST") return targetId === p.agentId;
      if (method === "GET") return true;
      return false;
    }
    if (/^\/api\/genui\/[^/]+$/.test(path) && method === "GET") {
      return true;
    }
    if (/^\/api\/attachments\/[^/]+$/.test(path) && (method === "GET" || method === "HEAD")) {
      return true;
    }
    if (/^\/api\/agents\/[^/]+\/context-bundle$/.test(path) && method === "GET") {
      return true;
    }
    if (/^\/api\/agents\/[^/]+\/(conversation|context|context-detail|search)$/.test(path) && method === "GET") {
      return fence === null;
    }
    if (/^\/api\/agents\/[^/]+$/.test(path) && method === "GET") {
      return fence === null;
    }
    if (
      /^\/api\/workspaces\/[^/]+\/(files(\/(create|rename))?|file|tree|changes(\/(stage|unstage|discard|commit))?|diff|worktrees|worktree-bootstrap|git\/(branches|fetch|push|pr|pr-status))$/.test(
        path,
      )
    ) {
      if (method === "GET") return true;
      return fullWorkspace;
    }
    if (path === Routes.allTerminals) {
      return method === "GET";
    }
    if (/^\/api\/workspaces\/[^/]+\/terminals$/.test(path)) {
      if (method === "GET") return true;
      return fullWorkspace;
    }
    if (/^\/api\/terminals\/[^/]+/.test(path)) {
      if (method === "GET") return true;
      return fullWorkspace;
    }
    if (/^\/api\/workspaces\/[^/]+\/dev-servers$/.test(path)) {
      return method === "GET";
    }
    if (path === BrowserRoutes.base || path.startsWith(`${BrowserRoutes.base}/`)) {
      if (path === BrowserRoutes.status) return method === "GET";
      if (path === BrowserRoutes.sessions) {
        if (method === "GET") return true;
        if (method === "POST") return this.canActBrowser(p);
        return false;
      }
      if (path === BrowserRoutes.profiles) {
        return method === "GET";
      }
      if (/^\/api\/browser\/sessions\/[^/]+$/.test(path)) {
        if (method === "GET") return true;
        if (method === "PATCH" || method === "DELETE") return this.canActBrowser(p);
        return false;
      }
      if (/^\/api\/browser\/sessions\/[^/]+\/(handoff\/resume|emergency-stop|sync)$/.test(path)) {
        return false; // Human-only / UI renderer boundary
      }
      if (/^\/api\/browser\/sessions\/[^/]+\/(snapshot|console|network|har|screenshot|wait)$/.test(path)) {
        return true;
      }
      if (
        /^\/api\/browser\/sessions\/[^/]+\/(navigate|back|forward|reload|act|batch|input|eval|viewport|escalate|lease)(\/[^/]+)*$/.test(
          path,
        )
      ) {
        return this.canActBrowser(p);
      }
      if (/^\/api\/browser\/sessions\/[^/]+\/handoff(\/cancel)?$/.test(path)) {
        return true;
      }
      return false;
    }
    if (path === "/api/pets" || path === "/api/pets/defaults" || path === "/api/pets/delegation-targets") {
      return method === "GET";
    }
    if (path === "/api/knowledge/sources" || path === "/api/knowledge/search") {
      return method === "GET";
    }
    if (/^\/api\/knowledge\/sources\/[^/]+\/history$/.test(path)) {
      return method === "GET";
    }
    if (path.startsWith("/api/spec/")) {
      return method === "GET" && (fence === null || fence.kind === "spec");
    }
    if (path === ComputerRoutes.base || path.startsWith(`${ComputerRoutes.base}/`)) {
      if (!this.canObserveComputer(p)) return false;
      if (path === ComputerRoutes.status || path === ComputerRoutes.targets || path === ComputerRoutes.settings) {
        return method === "GET";
      }
      if (path === ComputerRoutes.cursorRescue) {
        return method === "POST" && this.canActComputer(p);
      }
      if (/^\/api\/computer\/displays\/[^/]+\/curtain$/.test(path)) {
        return false; // Human-only physical display privacy curtain
      }
      if (path === ComputerRoutes.displays || path.startsWith(`${ComputerRoutes.displays}/`)) {
        if (method === "GET") return true;
        return this.canActComputer(p);
      }
      if (path === ComputerRoutes.sessions) {
        if (method === "GET") return true;
        if (method === "POST") return this.canActComputer(p);
        return false;
      }
      if (/^\/api\/computer\/sessions\/[^/]+$/.test(path)) {
        if (method === "GET") return true;
        if (method === "PATCH" || method === "DELETE") return this.canActComputer(p);
        return false;
      }
      if (
        /^\/api\/computer\/sessions\/[^/]+\/(handoff\/resume|emergency-stop|resume|approval|clipboard|files)$/.test(
          path,
        )
      ) {
        return false; // Human-only boundary
      }
      if (
        /^\/api\/computer\/sessions\/[^/]+\/(inspect|wait|audit|stream-ticket|stream-http|webrtc\/(offer|ice))$/.test(
          path,
        )
      ) {
        return true;
      }
      if (
        /^\/api\/computer\/sessions\/[^/]+\/(script|act|input|batch|lease|control|attach-browser|record)(\/[^/]+)*$/.test(
          path,
        )
      ) {
        return this.canActComputer(p);
      }
      if (/^\/api\/computer\/sessions\/[^/]+\/handoff(\/cancel)?$/.test(path)) {
        return true;
      }
      return false;
    }
    return false;
  }

  /** Filters snapshot strictly to resources visible to this AgentPrincipal. */
  scopeSnapshot(p: AgentPrincipal, snapshot: Snapshot): Snapshot {
    const workspaces = snapshot.workspaces.filter((ws) => this.workspaceVisible(p, ws.id));
    const wsIds = new Set(workspaces.map((ws) => ws.id));
    const projectIds = new Set(workspaces.map((ws) => ws.projectId));
    const agents = snapshot.agents.filter((a) => this.agentVisible(p, a.id));
    const agentIds = new Set(agents.map((a) => a.id));
    const scopedArchivedTotal =
      snapshot.archivedAgentTotal !== undefined
        ? this.repo.countArchivedAgentsForScope(p.agentId, p.rootAgentId, [...wsIds])
        : undefined;
    const fence = p.scopeFence;
    const unfenced = fence === null;
    const canSpec = unfenced || fence?.kind === "spec";
    const canComputer = this.canObserveComputer(p);
    const canTerminal = true;

    return {
      ...snapshot,
      workspaces,
      projects: snapshot.projects.filter((proj) => projectIds.has(proj.id)),
      agents,
      ...(snapshot.pendingPreviews
        ? {
            pendingPreviews: Object.fromEntries(
              Object.entries(snapshot.pendingPreviews).filter(([id]) => agentIds.has(id)),
            ),
          }
        : {}),
      ...(scopedArchivedTotal !== undefined ? { archivedAgentTotal: scopedArchivedTotal } : {}),
      library: unfenced
        ? snapshot.library.filter(
            (e) => e.targets.length === 0 || e.targets.some((t) => t.workspaceId === null || wsIds.has(t.workspaceId)),
          )
        : [],
      schedules: unfenced
        ? (snapshot.schedules ?? []).filter((s) => s.workspaceId === null || wsIds.has(s.workspaceId))
        : [],
      runs: unfenced ? (snapshot.runs ?? []).filter((r) => r.workspaceId === null || wsIds.has(r.workspaceId)) : [],
      petDefaults: undefined,
      pets: [],
      primaryPetId: null,
      assignments: (snapshot.assignments ?? []).filter(
        (a) =>
          a.coordinationId === p.rootAgentId ||
          (!!a.toAgent && agentIds.has(a.toAgent.agentId)) ||
          agentIds.has(a.fromAgent.agentId),
      ),
      reports: visibleReports(
        snapshot.reports ?? [],
        (id) => agentIds.has(id) || this.agentVisible(p, id),
        p.rootAgentId,
      ),
      crossQuestions: (snapshot.crossQuestions ?? []).filter(
        (q) =>
          q.coordinationId === p.rootAgentId || agentIds.has(q.fromAgent.agentId) || agentIds.has(q.toAgent.agentId),
      ),
      worktreeOps: (snapshot.worktreeOps ?? []).filter(
        (op) =>
          (op.sourceWorkspaceId && wsIds.has(op.sourceWorkspaceId)) || (op.workspaceId && wsIds.has(op.workspaceId)),
      ),
      peerHosts: unfenced
        ? (snapshot.peerHosts ?? []).filter(
            (peer) => p.allowedPeerHostIds.length === 0 || p.allowedPeerHostIds.includes(peer.hostId),
          )
        : [],
      computerSessions: canComputer
        ? (snapshot.computerSessions ?? []).filter(
            (s) => s.agentId === p.agentId || (!!s.workspaceId && this.workspaceVisible(p, s.workspaceId)),
          )
        : [],
      ...(canComputer && snapshot.computerSettings ? { computerSettings: snapshot.computerSettings } : {}),
      terminals: canTerminal ? (snapshot.terminals ?? []).filter((t) => this.workspaceVisible(p, t.workspaceId)) : [],
      browserSessions: (snapshot.browserSessions ?? []).filter(
        (s) => s.agentId === p.agentId || (!!s.workspaceId && this.workspaceVisible(p, s.workspaceId)),
      ),
      vaultCredentials: [],
      agentProfiles: [],
      executorBindings: [],
      knowledgeSources: canSpec
        ? (snapshot.knowledgeSources ?? []).filter(
            (s) => s.scope === "global_shared" || !s.workspaceId || wsIds.has(s.workspaceId),
          )
        : [],
      specChanges: canSpec
        ? (snapshot.specChanges ?? []).filter(
            (c) =>
              fence?.kind !== "spec" ||
              fence.allowedSourceIds.length === 0 ||
              fence.allowedSourceIds.includes(c.sourceId),
          )
        : [],
      notifications: [],
    };
  }

  /** Filters durable SSE events strictly to resources visible to this AgentPrincipal. */
  visibleEvent(p: AgentPrincipal, event: HostEvent | StreamDelta | PetStreamPhase | PetTraceStreamEvent): boolean {
    const fence = p.scopeFence;
    const unfenced = fence === null;
    switch (event.type) {
      case "host.cursor":
      case "executors.updated":
        return true;
      case "workspace.upserted":
        return this.workspaceVisible(p, event.workspace.id);
      case "workspace.deleted":
        return true;
      case "project.upserted":
        return event.project.id === p.projectId;
      case "project.deleted":
        return event.projectId === p.projectId;
      case "agent.upserted":
        return this.agentVisible(p, event.agent.id);
      case "turn.upserted":
        return this.agentVisible(p, event.turn.agentId);
      case "turn.usage.updated":
        return this.agentVisible(p, event.usage.agentId);
      case "item.upserted":
        return this.agentVisible(p, event.item.agentId);
      case "item.delta":
      case "item.removed":
        return this.agentVisible(p, event.agentId);
      case "assignment.upserted":
        return (
          event.assignment.coordinationId === p.rootAgentId ||
          this.agentVisible(p, event.assignment.fromAgent.agentId) ||
          (!!event.assignment.toAgent && this.agentVisible(p, event.assignment.toAgent.agentId))
        );
      case "report.created":
        return event.report.coordinationId === p.rootAgentId || this.agentVisible(p, event.report.agentId);
      case "crossQuestion.upserted":
        return (
          event.question.coordinationId === p.rootAgentId ||
          this.agentVisible(p, event.question.fromAgent.agentId) ||
          this.agentVisible(p, event.question.toAgent.agentId)
        );
      case "worktreeOp.upserted":
        return (
          (!!event.operation.sourceWorkspaceId && this.workspaceVisible(p, event.operation.sourceWorkspaceId)) ||
          (!!event.operation.workspaceId && this.workspaceVisible(p, event.operation.workspaceId))
        );
      case "schedule.upserted":
        return (
          unfenced && (event.schedule.workspaceId === null || this.workspaceVisible(p, event.schedule.workspaceId))
        );
      case "run.upserted":
        return unfenced && (event.run.workspaceId === null || this.workspaceVisible(p, event.run.workspaceId));
      case "peer.upserted":
        return unfenced && (p.allowedPeerHostIds.length === 0 || p.allowedPeerHostIds.includes(event.peer.hostId));
      case "computer.session.upserted":
        return (
          this.canObserveComputer(p) &&
          (event.session.agentId === p.agentId ||
            (!!event.session.workspaceId && this.workspaceVisible(p, event.session.workspaceId)))
        );
      case "computer.session.removed":
      case "computer.settings.upserted":
        return this.canObserveComputer(p);
      case "computer.handoff.requested":
        return this.canObserveComputer(p) && event.handoff.agentId === p.agentId;
      case "terminal.upserted":
        return this.workspaceVisible(p, event.terminal.workspaceId);
      case "terminal.removed":
        return true;
      case "browser.session.upserted":
        return (
          event.session.agentId === p.agentId ||
          (!!event.session.workspaceId && this.workspaceVisible(p, event.session.workspaceId))
        );
      case "browser.session.removed":
        return true;
      case "browser.handoff.requested":
        return event.handoff.agentId === p.agentId;
      case "knowledge.source.upserted":
      case "knowledge.source.removed":
      case "doc.index.updated":
        return true;
      case "spec.change.upserted":
      case "spec.change.removed":
      case "spec.comment.upserted":
      case "spec.task.upserted":
        return unfenced || fence?.kind === "spec";
      default:
        return false;
    }
  }

  // ── Pet v2.0 turn token enforcement (independent from Agent access) ──

  petWorkspaceAccessFor(principal: PetTokenPrincipal, workspaceId: string): PetWorkspaceAccess | "none" {
    const ws = this.repo.workspace(workspaceId);
    const defaultPolicy = this.repo.petDefaults()?.defaultWorkspacePolicy ?? "readonly_all";
    return resolvePetWorkspaceAccess(
      principal.workspaceGrants,
      { workspaceId, projectId: ws?.projectId ?? null },
      defaultPolicy,
    );
  }

  petAgentVisible(principal: PetTokenPrincipal, agentId: string): boolean {
    if (principal.role !== "main") return false;
    const wsId = this.cachedAgentWorkspaceId(agentId);
    return Boolean(wsId && this.petWorkspaceAccessFor(principal, wsId) !== "none");
  }

  petCanWriteAgent(principal: PetTokenPrincipal, agentId: string): boolean {
    if (principal.role !== "main" || isPetPrincipalReadOnly(principal)) return false;
    const wsId = this.cachedAgentWorkspaceId(agentId);
    return Boolean(wsId && this.petWorkspaceAccessFor(principal, wsId) === "workspace");
  }

  private petKnowledgeSourceVisible(principal: PetTokenPrincipal, sourceId: string): boolean {
    if (principal.role !== "main") return false;
    const source = this.repo.knowledgeSource(sourceId);
    if (!source) return false;
    if (source.scope === "global_shared" || !source.workspaceId) return true;
    return this.petWorkspaceAccessFor(principal, source.workspaceId) !== "none";
  }

  private petCanWriteKnowledgeSource(principal: PetTokenPrincipal, sourceId: string): boolean {
    if (principal.role !== "main" || isPetPrincipalReadOnly(principal)) return false;
    const source = this.repo.knowledgeSource(sourceId);
    if (!source) return false;
    if (!source.workspaceId) return false;
    return this.petWorkspaceAccessFor(principal, source.workspaceId) === "workspace";
  }

  /** Evaluates whether a Pet turn token may execute a Command. */
  checkPetCommand(
    principal: PetTokenPrincipal,
    cmd: Command,
  ): { status: 403 | 404 | 409; code: string; message: string } | null {
    const deny = (code: string, message: string, status: 403 | 404 | 409 = 403) => ({ status, code, message });
    const readOnly = isPetPrincipalReadOnly(principal);
    const isMainWritable = principal.role === "main" && !readOnly;
    const matchesPetId = (petId: string) => petId === principal.petId;

    if ("petId" in cmd && typeof cmd.petId === "string" && !matchesPetId(cmd.petId)) {
      return deny("pet_scope_forbidden", `Pet token is scoped to ${principal.petId}, not ${cmd.petId}`);
    }
    if ("fromPetId" in cmd && typeof cmd.fromPetId === "string" && !matchesPetId(cmd.fromPetId)) {
      return deny("pet_scope_forbidden", `Pet token is scoped to ${principal.petId}, not ${cmd.fromPetId}`);
    }

    // Hard human-only redlines (never allowed for any Pet token)
    if (
      cmd.type === "agent.answer" ||
      cmd.type === "agent.goal" ||
      (cmd.type === "agent.create" && cmd.startAsGoal) ||
      cmd.type === "schedule.setExecution" ||
      cmd.type === "project.delete" ||
      cmd.type === "worktree.bootstrap.trust" ||
      cmd.type === "computer.handoff.resume" ||
      cmd.type === "computer.session.resume" ||
      cmd.type === "computer.emergencyStop" ||
      cmd.type === "computer.settings.update" ||
      cmd.type === "browser.handoff.resume" ||
      cmd.type === "knowledge.source.mount" ||
      cmd.type === "knowledge.source.update" ||
      cmd.type === "knowledge.source.unmount" ||
      cmd.type === "knowledge.source.promote" ||
      cmd.type === "knowledge.history.rollback" ||
      cmd.type === "spec.change.archive" ||
      cmd.type === "library.settings.update" ||
      cmd.type === "library.setOffHere" ||
      cmd.type === "pet.permission.answer"
    ) {
      return deny("pet_scope_forbidden", `Pet tokens cannot execute human-only command ${cmd.type}`);
    }
    if (cmd.type === "spec.change.updateStatus" && (cmd.status === "approved" || cmd.status === "archived")) {
      return deny("pet_scope_forbidden", "Approving or archiving Spec changes requires a human operator");
    }

    // Spec & Knowledge mutations (Main writable + workspace grant on owning source workspace)
    if (cmd.type === "knowledge.source.reindex") {
      if (!isMainWritable) return deny("pet_scope_forbidden", "Reindexing knowledge requires a writable Pet Main turn");
      if (!cmd.sourceId || !this.petCanWriteKnowledgeSource(principal, cmd.sourceId)) {
        return deny(
          "pet_workspace_forbidden",
          `Pet lacks workspace write access for knowledge source ${cmd.sourceId ?? "(all)"}`,
        );
      }
      return null;
    }
    if (cmd.type.startsWith("spec.")) {
      if (!isMainWritable) return deny("pet_scope_forbidden", "Spec mutations require a writable Pet Main turn");
      const sourceId =
        "sourceId" in cmd
          ? cmd.sourceId
          : "changeId" in cmd
            ? this.repo.specChange(cmd.changeId)?.sourceId
            : "threadId" in cmd
              ? this.repo.specComment(cmd.threadId)?.sourceId
              : undefined;
      if (typeof sourceId === "string" && sourceId && !this.petCanWriteKnowledgeSource(principal, sourceId)) {
        return deny("pet_workspace_forbidden", `Pet lacks workspace write access for Spec source ${sourceId}`);
      }
      return null;
    }

    switch (cmd.type) {
      case "pet.publish":
        if (principal.role !== "main") {
          return deny("pet_scope_forbidden", "Only the Pet Main turn may execute pet.publish");
        }
        if (cmd.turnId && cmd.turnId !== principal.turnId) {
          return deny(
            "pet_scope_forbidden",
            `pet.publish turnId (${cmd.turnId}) does not match token turnId (${principal.turnId})`,
          );
        }
        return null;

      case "pet.turn.silence":
        if (principal.role !== "main") {
          return deny("pet_scope_forbidden", "Only the Pet Main turn may execute pet.turn.silence");
        }
        if (cmd.turnId && cmd.turnId !== principal.turnId) {
          return deny(
            "pet_scope_forbidden",
            `pet.turn.silence turnId (${cmd.turnId}) does not match token turnId (${principal.turnId})`,
          );
        }
        return null;

      case "pet.worker.start":
      case "pet.worker.send":
      case "pet.worker.stop":
      case "pet.worker.archive":
        return isMainWritable ? null : deny("pet_scope_forbidden", "Pet workers require a writable Pet Main turn");

      case "pet.worker.report":
        if (principal.role !== "worker") {
          return deny("pet_scope_forbidden", "Only a Pet Worker turn may execute pet.worker.report");
        }
        if (principal.workerId && cmd.workerId !== principal.workerId) {
          return deny("pet_scope_forbidden", "pet.worker.report workerId does not match token workerId");
        }
        return null;

      case "pet.delegate.start":
      case "pet.delegate.cancel":
      case "pet.delegate.reply":
        return isMainWritable ? null : deny("pet_scope_forbidden", "Pet delegation requires a writable Pet Main turn");

      case "pet.delegate.report":
        if (principal.role !== "delegate") {
          return deny("pet_scope_forbidden", "Only a Pet Delegate turn may execute pet.delegate.report");
        }
        if (principal.delegationId && cmd.delegationId !== principal.delegationId) {
          return deny("pet_scope_forbidden", "pet.delegate.report delegationId does not match token");
        }
        return null;

      case "pet.memory.upsert":
      case "pet.memory.pin":
      case "pet.memory.forget":
      case "pet.memory.compact.run":
        return isMainWritable ? null : deny("pet_scope_forbidden", "Pet memory edits require a writable Main turn");

      case "pet.matter.create":
      case "pet.matter.update":
      case "pet.matter.resolve":
      case "pet.matter.archive":
      case "pet.trigger.upsert":
      case "pet.trigger.remove":
      case "pet.trigger.enable":
      case "pet.trigger.test":
      case "pet.configure":
        return isMainWritable ? null : deny("pet_scope_forbidden", "Pet management requires a writable Main turn");

      case "schedule.create": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Scheduling requires a writable Pet Main turn");
        }
        if (cmd.workspaceId && this.petWorkspaceAccessFor(principal, cmd.workspaceId) !== "workspace") {
          return deny("pet_workspace_forbidden", `Pet lacks workspace access on ${cmd.workspaceId}`);
        }
        return null;
      }

      case "schedule.update":
      case "schedule.enable":
      case "schedule.remove":
      case "schedule.run": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Scheduling requires a writable Pet Main turn");
        }
        const wsId = this.scheduleWorkspaceId(cmd.scheduleId);
        if (wsId && this.petWorkspaceAccessFor(principal, wsId) !== "workspace") {
          return deny("pet_workspace_forbidden", `Pet lacks workspace access on ${wsId}`);
        }
        return null;
      }

      case "agent.create": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Spawning agents requires a writable Pet Main turn");
        }
        if (this.petWorkspaceAccessFor(principal, cmd.workspaceId) !== "workspace") {
          return deny("pet_workspace_forbidden", `Pet lacks workspace access on ${cmd.workspaceId}`);
        }
        return null;
      }

      case "agent.send":
      case "agent.stop":
      case "agent.archive":
      case "agent.rename":
      case "agent.configure":
      case "agent.compact":
      case "agent.review":
      case "agent.followUp.edit":
      case "agent.followUp.move":
      case "agent.followUp.withdraw":
      case "agent.followUp.continue":
      case "agent.followUp.pause":
      case "agent.followUp.steer": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Controlling agents requires a writable Pet Main turn");
        }
        if (!this.petCanWriteAgent(principal, cmd.agentId)) {
          return deny("pet_workspace_forbidden", `Pet lacks workspace write access on agent ${cmd.agentId}`);
        }
        return null;
      }

      case "agent.delegate": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Delegating agents requires a writable Pet Main turn");
        }
        if (cmd.targetHostId && cmd.targetHostId !== this.hostId && !principal.allowCrossHostDelegation) {
          return deny("pet_scope_forbidden", "Cross-Host delegation is disabled for this Pet");
        }
        if (cmd.fromAgentId && !this.petCanWriteAgent(principal, cmd.fromAgentId)) {
          return deny("pet_workspace_forbidden", `Pet lacks workspace write access on agent ${cmd.fromAgentId}`);
        }
        if (cmd.targetWorkspaceId && this.petWorkspaceAccessFor(principal, cmd.targetWorkspaceId) !== "workspace") {
          return deny("pet_workspace_forbidden", `Pet lacks workspace access on ${cmd.targetWorkspaceId}`);
        }
        if (
          cmd.createWorktree?.sourceWorkspaceId &&
          this.petWorkspaceAccessFor(principal, cmd.createWorktree.sourceWorkspaceId) !== "workspace"
        ) {
          return deny(
            "pet_workspace_forbidden",
            `Pet lacks workspace access on ${cmd.createWorktree.sourceWorkspaceId}`,
          );
        }
        return null;
      }

      case "assignment.apply": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Orchestration DAGs require a writable Pet Main turn");
        }
        if (cmd.fromAgentId && !this.petCanWriteAgent(principal, cmd.fromAgentId)) {
          return deny("pet_workspace_forbidden", `Pet lacks workspace write access on agent ${cmd.fromAgentId}`);
        }
        for (const node of cmd.nodes) {
          if (node.targetHostId && node.targetHostId !== this.hostId && !principal.allowCrossHostDelegation) {
            return deny("pet_scope_forbidden", "Cross-Host delegation is disabled for this Pet");
          }
          if (node.targetWorkspaceId && this.petWorkspaceAccessFor(principal, node.targetWorkspaceId) !== "workspace") {
            return deny("pet_workspace_forbidden", `Pet lacks workspace access on ${node.targetWorkspaceId}`);
          }
          if (
            node.createWorktree?.sourceWorkspaceId &&
            this.petWorkspaceAccessFor(principal, node.createWorktree.sourceWorkspaceId) !== "workspace"
          ) {
            return deny(
              "pet_workspace_forbidden",
              `Pet lacks workspace access on ${node.createWorktree.sourceWorkspaceId}`,
            );
          }
        }
        return null;
      }

      case "assignment.approve":
      case "assignment.cancel":
      case "assignment.retry":
      case "assignment.reconcile": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Managing assignments requires a writable Pet Main turn");
        }
        const assignment = this.repo.assignment(cmd.assignmentId);
        if (
          !assignment ||
          (!this.petCanWriteAgent(principal, assignment.fromAgent.agentId) &&
            !(assignment.toAgent && this.petCanWriteAgent(principal, assignment.toAgent.agentId)))
        ) {
          return deny("pet_workspace_forbidden", "Assignment is outside this Pet's writable workspace scope");
        }
        return null;
      }

      case "agent.ask": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Cross-agent questions require a writable Pet Main turn");
        }
        if (cmd.fromAgentId && !this.petCanWriteAgent(principal, cmd.fromAgentId)) {
          return deny("pet_workspace_forbidden", `Pet lacks workspace write access on agent ${cmd.fromAgentId}`);
        }
        if (!this.petCanWriteAgent(principal, cmd.toAgentId)) {
          return deny("pet_workspace_forbidden", `Pet lacks workspace write access on agent ${cmd.toAgentId}`);
        }
        return null;
      }

      case "agent.reply": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Replying to cross-agent questions requires a writable Pet Main turn");
        }
        const q = this.repo.crossQuestion(cmd.questionId);
        if (
          !q ||
          (!this.petCanWriteAgent(principal, q.toAgent.agentId) &&
            !this.petCanWriteAgent(principal, q.fromAgent.agentId))
        ) {
          return deny("pet_workspace_forbidden", "Cross-agent question is outside this Pet's writable scope");
        }
        return null;
      }

      case "browser.session.open": {
        if (!isMainWritable) {
          return deny("pet_scope_forbidden", "Opening Browser sessions requires a writable Pet Main turn");
        }
        if (cmd.workspaceId && this.petWorkspaceAccessFor(principal, cmd.workspaceId) === "none") {
          return deny("pet_workspace_forbidden", `Pet lacks workspace access on ${cmd.workspaceId}`);
        }
        return null;
      }

      case "browser.session.close":
      case "browser.session.update":
      case "browser.handoff.request":
      case "browser.handoff.cancel": {
        if (!isMainWritable) {
          return deny("pet_scope_forbidden", "Managing Browser sessions requires a writable Pet Main turn");
        }
        const session = this.repo.browserSession(cmd.sessionId);
        const petActorId = `pet:${principal.petId}`;
        if (
          session &&
          session.agentId !== petActorId &&
          (!session.workspaceId || this.petWorkspaceAccessFor(principal, session.workspaceId) === "none")
        ) {
          return deny("pet_scope_forbidden", "Browser session is outside this Pet's scope");
        }
        return null;
      }

      case "computer.session.open": {
        if (!isMainWritable || !principal.computerScope) {
          return deny("pet_scope_forbidden", "Computer control requires a writable Pet Main turn with Computer access");
        }
        if (
          cmd.isolationMode === "allow_foreground" &&
          (principal.computerScope.virtualDisplayOnly || principal.computerScope.isolationMode !== "allow_foreground")
        ) {
          return deny("pet_scope_forbidden", "Foreground Computer mode is not permitted by this Pet's Computer scope");
        }
        if (cmd.workspaceId && this.petWorkspaceAccessFor(principal, cmd.workspaceId) === "none") {
          return deny("pet_workspace_forbidden", `Pet lacks workspace access on ${cmd.workspaceId}`);
        }
        return null;
      }

      case "computer.session.close":
      case "computer.session.update":
      case "computer.handoff.request":
      case "computer.handoff.cancel": {
        if (!isMainWritable || !principal.computerScope) {
          return deny("pet_scope_forbidden", "Computer control requires a writable Pet Main turn with Computer access");
        }
        const session = this.repo.computerSession(cmd.sessionId);
        const petActorId = `pet:${principal.petId}`;
        if (
          session &&
          session.agentId !== petActorId &&
          (!session.workspaceId || this.petWorkspaceAccessFor(principal, session.workspaceId) === "none")
        ) {
          return deny("pet_scope_forbidden", "Computer session is outside this Pet's scope");
        }
        return null;
      }

      case "worktree.create": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Worktree management requires a writable Pet Main turn");
        }
        if (this.petWorkspaceAccessFor(principal, cmd.sourceWorkspaceId) !== "workspace") {
          return deny("pet_workspace_forbidden", `Pet lacks workspace access on ${cmd.sourceWorkspaceId}`);
        }
        return null;
      }

      case "worktree.remove":
      case "worktree.sync":
      case "git.fetch":
      case "git.push":
      case "git.pr.create": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Worktree management requires a writable Pet Main turn");
        }
        if (this.petWorkspaceAccessFor(principal, cmd.workspaceId) !== "workspace") {
          return deny("pet_workspace_forbidden", `Pet lacks workspace access on ${cmd.workspaceId}`);
        }
        return null;
      }

      case "worktree.merge": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Worktree management requires a writable Pet Main turn");
        }
        for (const wsId of [cmd.sourceWorkspaceId, cmd.targetWorkspaceId]) {
          if (this.petWorkspaceAccessFor(principal, wsId) !== "workspace") {
            return deny("pet_workspace_forbidden", `Pet lacks workspace access on ${wsId}`);
          }
        }
        return null;
      }

      default:
        return deny(
          "pet_scope_forbidden",
          `Pet token is not authorized to execute command ${(cmd as { type: string }).type}`,
        );
    }
  }

  /** Evaluates whether an HTTP route is permitted for a Pet turn token. */
  allowsPetRoute(principal: PetTokenPrincipal, method: string, path: string): boolean {
    const readOnly = isPetPrincipalReadOnly(principal);
    const isMain = principal.role === "main";
    const isMainWritable = isMain && !readOnly;
    if (
      path === Routes.context ||
      path === Routes.capacity ||
      path === Routes.skills ||
      path.startsWith(`${Routes.skills}/`) ||
      path === Routes.profiles ||
      path.startsWith(`${Routes.profiles}/`) ||
      path === Routes.suites ||
      path.startsWith(`${Routes.suites}/`)
    ) {
      return true;
    }
    if (path === Routes.commands && method === "POST") return true;
    if (path === Routes.events && method === "GET") return true;
    if ((path === Routes.snapshot || path === Routes.executorModels) && method === "GET") return true;
    if (path.startsWith("/api/receipts/") && method === "GET") return true;
    if (path === "/api/pets" || path === "/api/pets/defaults" || path === "/api/pets/delegation-targets") {
      return method === "GET";
    }

    const petMatch = /^\/api\/pets\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (petMatch) {
      const targetPetId = decodeURIComponent(petMatch[1] ?? "");
      if (targetPetId !== principal.petId) return false;
      const sub = petMatch[2] ?? "";
      if (method === "GET") {
        if (
          principal.role === "delegate" &&
          (sub.startsWith("messages") ||
            sub.startsWith("memory") ||
            sub.startsWith("triggers") ||
            sub.startsWith("files") ||
            sub.startsWith("workers") ||
            sub.startsWith("turns") ||
            sub.startsWith("matters") ||
            sub.startsWith("compactions") ||
            sub.startsWith("notifications"))
        ) {
          return false;
        }
        return true;
      }
      if (method === "DELETE" && sub.startsWith("memory/")) {
        return isMainWritable;
      }
      if (method === "POST" && sub === "genui") {
        return isMain;
      }
      if (method === "POST" && sub === "avatar") {
        return isMainWritable;
      }
      if (method === "POST" && /^triggers\/[^/]+\/(test|preview)$/.test(sub)) {
        return isMainWritable;
      }
      return false;
    }

    const wsMatch = /^\/api\/workspaces\/([^/]+)\/(files|file|tree|changes|diff|worktrees|terminals)$/.exec(path);
    if (wsMatch) {
      const workspaceId = decodeURIComponent(wsMatch[1] ?? "");
      const sub = wsMatch[2] ?? "";
      const access = this.petWorkspaceAccessFor(principal, workspaceId);
      if (access === "none" || principal.role === "delegate") return false;
      if (sub === "terminals") {
        return isMainWritable && access === "workspace";
      }
      if (method === "GET") return true;
      return isMainWritable && access === "workspace";
    }

    if (path.startsWith("/api/terminals/")) {
      return isMainWritable;
    }
    if (/^\/api\/genui\/[^/]+$/.test(path) && method === "GET") {
      return true;
    }
    if (path === Routes.workspaceLocate && method === "GET") {
      return principal.role !== "delegate";
    }
    if (
      (path.startsWith("/api/agents/") ||
        path.startsWith("/api/orchestration/") ||
        path.startsWith("/api/graph/") ||
        path === Routes.searchAgents) &&
      method === "GET"
    ) {
      return isMain;
    }
    if (path.startsWith("/api/history/") && method === "GET") {
      if (path === "/api/history/status" || path.startsWith("/api/history/native/")) return false;
      return isMain;
    }
    if ((path.startsWith("/api/knowledge/") || path.startsWith("/api/spec/")) && method === "GET") {
      if (/^\/api\/knowledge\/sources\/[^/]+\/promote-preview$/.test(path)) return false;
      return isMain;
    }
    if (path.startsWith("/api/browser/")) {
      if (!isMain) return false;
      if (/^\/api\/browser\/sessions\/[^/]+\/(sync|handoff\/resume)$/.test(path)) return false;
      if (method === "GET") return true;
      if (method === "POST" && /^\/api\/browser\/sessions\/[^/]+\/(snapshot|wait)$/.test(path)) return true;
      return isMainWritable;
    }
    if (path.startsWith("/api/computer/")) {
      if (!isMainWritable || !principal.computerScope) return false;
      if (
        path === "/api/computer/settings" ||
        path === "/api/computer/reconnect" ||
        path === "/api/computer/emergency-stop" ||
        /^\/api\/computer\/sessions\/[^/]+\/(resume|handoff\/resume)$/.test(path) ||
        (method === "POST" && /^\/api\/computer\/sessions\/[^/]+\/clipboard$/.test(path))
      ) {
        return false;
      }
      return true;
    }
    return false;
  }

  scopeSnapshotForPet(principal: PetTokenPrincipal, snapshot: Snapshot): Snapshot {
    const isMain = principal.role === "main";
    const isMainWritable = isMain && !isPetPrincipalReadOnly(principal);
    const petActorId = `pet:${principal.petId}`;
    const visibleWorkspaces =
      principal.role === "delegate"
        ? []
        : snapshot.workspaces.filter(
            (ws) =>
              resolvePetWorkspaceAccess(
                principal.workspaceGrants,
                { workspaceId: ws.id, projectId: ws.projectId },
                snapshot.petDefaults?.defaultWorkspacePolicy ?? "readonly_all",
              ) !== "none",
          );
    const wsIds = new Set(visibleWorkspaces.map((w) => w.id));
    const projectIds = new Set(visibleWorkspaces.map((w) => w.projectId));
    const agents = isMain ? snapshot.agents.filter((a) => wsIds.has(a.workspaceId)) : [];
    const agentIds = new Set(agents.map((a) => a.id));
    const canComputer = isMainWritable && Boolean(principal.computerScope);
    return {
      ...snapshot,
      workspaces: visibleWorkspaces,
      projects: snapshot.projects.filter((p) => projectIds.has(p.id)),
      agents,
      ...(snapshot.pendingPreviews
        ? {
            pendingPreviews: isMain
              ? Object.fromEntries(Object.entries(snapshot.pendingPreviews).filter(([id]) => agentIds.has(id)))
              : {},
          }
        : {}),
      assignments: isMain
        ? (snapshot.assignments ?? []).filter(
            (a) => agentIds.has(a.fromAgent.agentId) || (!!a.toAgent && agentIds.has(a.toAgent.agentId)),
          )
        : [],
      reports: isMain
        ? visibleReports(snapshot.reports ?? [], (id) => agentIds.has(id) || this.petAgentVisible(principal, id))
        : [],
      crossQuestions: isMain
        ? (snapshot.crossQuestions ?? []).filter(
            (q) => agentIds.has(q.fromAgent.agentId) || agentIds.has(q.toAgent.agentId),
          )
        : [],
      worktreeOps: isMain
        ? (snapshot.worktreeOps ?? []).filter(
            (op) =>
              (op.sourceWorkspaceId && wsIds.has(op.sourceWorkspaceId)) ||
              (op.workspaceId && wsIds.has(op.workspaceId)),
          )
        : [],
      knowledgeSources: isMain
        ? (snapshot.knowledgeSources ?? []).filter(
            (s) => s.scope === "global_shared" || !s.workspaceId || wsIds.has(s.workspaceId),
          )
        : [],
      specChanges: isMain
        ? (snapshot.specChanges ?? []).filter((c) => this.petKnowledgeSourceVisible(principal, c.sourceId))
        : [],
      terminals: isMain ? (snapshot.terminals ?? []).filter((t) => wsIds.has(t.workspaceId)) : [],
      browserSessions: isMain
        ? (snapshot.browserSessions ?? []).filter(
            (s) => s.agentId === petActorId || (!!s.workspaceId && wsIds.has(s.workspaceId)),
          )
        : [],
      computerSessions: canComputer
        ? (snapshot.computerSessions ?? []).filter(
            (s) => s.agentId === petActorId || (!!s.workspaceId && wsIds.has(s.workspaceId)),
          )
        : [],
      peerHosts: isMain && principal.allowCrossHostDelegation ? (snapshot.peerHosts ?? []) : [],
      library: isMain
        ? snapshot.library.filter(
            (e) => e.targets.length === 0 || e.targets.some((t) => t.workspaceId === null || wsIds.has(t.workspaceId)),
          )
        : [],
      schedules: isMain
        ? (snapshot.schedules ?? []).filter((s) => s.workspaceId === null || wsIds.has(s.workspaceId))
        : [],
      runs: isMain ? (snapshot.runs ?? []).filter((r) => r.workspaceId === null || wsIds.has(r.workspaceId)) : [],
      petDefaults: snapshot.petDefaults,
      pets: (snapshot.pets ?? []).filter((p) => p.petId === principal.petId),
      primaryPetId: snapshot.primaryPetId,
      vaultCredentials: [],
      agentProfiles: [],
      executorBindings: [],
      notifications: [],
      userPreferences: null,
    };
  }

  visibleEventForPet(
    principal: PetTokenPrincipal,
    event: HostEvent | StreamDelta | PetStreamPhase | PetTraceStreamEvent,
  ): boolean {
    const isMain = principal.role === "main";
    const isMainWritable = isMain && !isPetPrincipalReadOnly(principal);
    const petActorId = `pet:${principal.petId}`;
    switch (event.type) {
      case "host.cursor":
      case "executors.updated":
      case "pet.defaults.updated":
        return true;
      case "pet.upserted":
        return event.pet.petId === principal.petId;
      case "pet.removed":
        return event.petId === principal.petId;
      case "pet.message.upserted":
        return event.message.petId === principal.petId;
      case "pet.message.removed":
        return event.petId === principal.petId;
      case "pet.turn.upserted":
        return event.turn.petId === principal.petId;
      case "pet.permission.upserted":
        return event.permission.petId === principal.petId;
      case "pet.permission.resolved":
        return event.petId === principal.petId;
      case "pet.worker.upserted":
        return event.worker.petId === principal.petId;
      case "pet.matter.upserted":
        return event.matter.petId === principal.petId;
      case "pet.trigger.upserted":
        return event.trigger.petId === principal.petId;
      case "pet.triggerRun.created":
        return event.run.petId === principal.petId;
      case "pet.delegation.upserted":
        return event.delegation.fromPet.petId === principal.petId || event.delegation.toPet.petId === principal.petId;
      case "pet.compaction.upserted":
        return event.proposal.petId === principal.petId;
      case "pet.notification.delivered":
        return event.delivery.petId === principal.petId;
      case "pet.phase":
      case "pet.trace.entry":
        return event.petId === principal.petId;
      case "workspace.upserted":
        return principal.role !== "delegate" && this.petWorkspaceAccessFor(principal, event.workspace.id) !== "none";
      case "workspace.deleted":
        return principal.role !== "delegate";
      case "agent.upserted":
        return isMain && this.petWorkspaceAccessFor(principal, event.agent.workspaceId) !== "none";
      case "turn.upserted":
        return this.petAgentVisible(principal, event.turn.agentId);
      case "turn.usage.updated":
        return this.petAgentVisible(principal, event.usage.agentId);
      case "item.upserted":
        return this.petAgentVisible(principal, event.item.agentId);
      case "item.delta":
      case "item.removed":
        return this.petAgentVisible(principal, event.agentId);
      case "assignment.upserted":
        return (
          this.petAgentVisible(principal, event.assignment.fromAgent.agentId) ||
          Boolean(event.assignment.toAgent && this.petAgentVisible(principal, event.assignment.toAgent.agentId))
        );
      case "report.created":
        return this.petAgentVisible(principal, event.report.agentId);
      case "crossQuestion.upserted":
        return (
          this.petAgentVisible(principal, event.question.fromAgent.agentId) ||
          this.petAgentVisible(principal, event.question.toAgent.agentId)
        );
      case "worktreeOp.upserted":
        return (
          isMain &&
          Boolean(
            (event.operation.workspaceId &&
              this.petWorkspaceAccessFor(principal, event.operation.workspaceId) !== "none") ||
              (event.operation.sourceWorkspaceId &&
                this.petWorkspaceAccessFor(principal, event.operation.sourceWorkspaceId) !== "none"),
          )
        );
      case "knowledge.source.upserted":
      case "knowledge.source.removed":
      case "doc.index.updated":
        return isMain;
      case "spec.change.upserted":
        return this.petKnowledgeSourceVisible(principal, event.change.sourceId);
      case "spec.change.removed":
      case "spec.comment.upserted":
      case "spec.task.upserted":
        return isMain;
      case "terminal.upserted":
        return isMain && this.petWorkspaceAccessFor(principal, event.terminal.workspaceId) !== "none";
      case "terminal.removed":
        return isMain;
      case "browser.session.upserted":
        return (
          isMain &&
          (event.session.agentId === petActorId ||
            (!!event.session.workspaceId &&
              this.petWorkspaceAccessFor(principal, event.session.workspaceId) !== "none"))
        );
      case "browser.session.removed":
        return isMain;
      case "browser.handoff.requested":
        return isMain && event.handoff.agentId === petActorId;
      case "computer.session.upserted":
        return (
          isMainWritable &&
          Boolean(principal.computerScope) &&
          (event.session.agentId === petActorId ||
            (!!event.session.workspaceId &&
              this.petWorkspaceAccessFor(principal, event.session.workspaceId) !== "none"))
        );
      case "computer.session.removed":
        return isMainWritable && Boolean(principal.computerScope);
      case "computer.handoff.requested":
        return isMainWritable && Boolean(principal.computerScope) && event.handoff.agentId === petActorId;
      case "schedule.upserted":
        return (
          isMain &&
          (event.schedule.workspaceId === null ||
            this.petWorkspaceAccessFor(principal, event.schedule.workspaceId) !== "none")
        );
      case "run.upserted":
        return (
          isMain &&
          (event.run.workspaceId === null || this.petWorkspaceAccessFor(principal, event.run.workspaceId) !== "none")
        );
      default:
        return false;
    }
  }

  /** Builds the compact ActorContext returned by `GET /api/context`. */
  buildActorContext(options: {
    kind: ActorContext["actor"]["kind"];
    authorityId: string;
    agentPrincipal?: AgentPrincipal | null;
    petPrincipal?: PetTokenPrincipal | null;
    deviceGrant?: DeviceGrant | null;
    hostVersion: string;
    dataEpoch: string;
    instanceId: string;
  }): ActorContext {
    const { kind, authorityId, agentPrincipal, petPrincipal, deviceGrant, hostVersion, dataEpoch, instanceId } =
      options;
    const actorAgent = agentPrincipal ? this.repo.agent(agentPrincipal.agentId) : null;
    const workspace = agentPrincipal ? this.repo.workspace(agentPrincipal.workspaceId) : null;
    const peers = this.repo.peerHosts();
    const visiblePeers = agentPrincipal
      ? agentPrincipal.scopeFence === null
        ? peers.filter(
            (peer) =>
              agentPrincipal.allowedPeerHostIds.length === 0 || agentPrincipal.allowedPeerHostIds.includes(peer.hostId),
          )
        : []
      : kind === "local-operator" || kind === "browser"
        ? peers
        : [];

    const allWorkspaces = workspace || petPrincipal ? this.repo.workspaces() : [];
    const workspaceProject = workspace ? this.repo.project(workspace.projectId) : null;
    const petVisibleWorkspaces =
      petPrincipal && petPrincipal.role !== "delegate"
        ? allWorkspaces.filter((w) => this.petWorkspaceAccessFor(petPrincipal, w.id) !== "none")
        : [];
    const petVisibleWsIds = new Set(petVisibleWorkspaces.map((w) => w.id));
    const visibleWorkspaceIds = agentPrincipal
      ? allWorkspaces.filter((w) => this.workspaceVisible(agentPrincipal, w.id)).map((w) => w.id)
      : petPrincipal
        ? [...petVisibleWsIds]
        : null;
    const visibleProjectIds =
      agentPrincipal && agentPrincipal.scopeFence === null && workspaceProject && !workspaceProject.personal
        ? [workspaceProject.id]
        : agentPrincipal
          ? []
          : petPrincipal
            ? [...new Set(petVisibleWorkspaces.map((w) => w.projectId))]
            : null;

    const workspaceSummary = workspace
      ? (() => {
          const gitCommonDir = workspace.git?.gitCommonDir ?? null;
          const siblingWorktreeCount = gitCommonDir
            ? allWorkspaces.filter((w) => w.id !== workspace.id && !w.archived && w.git?.gitCommonDir === gitCommonDir)
                .length
            : 0;
          const projectWorkspaceCount = allWorkspaces.filter(
            (w) => !w.archived && w.projectId === workspace.projectId,
          ).length;
          const { depth: worktreeDepth } = computeWorktreeDepth(workspace, allWorkspaces);
          return {
            name: workspace.name,
            path: workspace.path,
            branch: workspace.branch ?? null,
            isGit: Boolean(workspace.git),
            isPrimary: Boolean(workspace.primary),
            isWorktree: Boolean(workspace.worktree),
            worktreeDepth,
            originWorkspaceId: workspace.originWorkspaceId ?? null,
            baseRef: workspace.baseRef ?? null,
            projectName: workspaceProject && !workspaceProject.personal ? workspaceProject.name : null,
            siblingWorktreeCount,
            projectWorkspaceCount,
            peersCount: visiblePeers.filter((peer) => peer.enabled).length,
          };
        })()
      : null;

    const fence = agentPrincipal?.scopeFence ?? null;

    return {
      actor: {
        kind,
        authorityId,
        agentId: agentPrincipal?.agentId ?? null,
        deviceGrantId: deviceGrant?.id ?? null,
        ...(actorAgent
          ? {
              executor: actorAgent.executor,
              model: actorAgent.model,
              effort: actorAgent.effort,
              fast: actorAgent.fast ?? null,
              permissionMode: actorAgent.permissionMode,
              profile: actorAgent.profile ?? null,
              suite: actorAgent.suite ?? null,
            }
          : {}),
        ...(petPrincipal
          ? {
              petId: petPrincipal.petId,
              turnId: petPrincipal.turnId,
              petRole: petPrincipal.role,
            }
          : {}),
      },
      host: {
        id: this.hostId,
        dataEpoch,
        instanceId,
        name: this.hostName,
        version: hostVersion,
        kind: "local",
      },
      scope: {
        projectId: workspace?.projectId ?? agentPrincipal?.projectId ?? null,
        workspaceId: workspace?.id ?? agentPrincipal?.workspaceId ?? null,
        repoKey: workspace?.git?.repoKey ?? null,
        ...(agentPrincipal
          ? { readOnly: agentPrincipal.readOnly }
          : petPrincipal
            ? { readOnly: isPetPrincipalReadOnly(petPrincipal) }
            : {}),
        allowedWorkspaceIds: agentPrincipal
          ? visibleWorkspaceIds
          : petPrincipal
            ? visibleWorkspaceIds
            : deviceGrant
              ? deviceGrant.scope === "selected_workspaces"
                ? deviceGrant.workspaceIds
                : null
              : null,
        allowedProjectIds: visibleProjectIds,
        allowedPeerHostIds: agentPrincipal ? [...agentPrincipal.allowedPeerHostIds] : null,
        capabilities: agentPrincipal
          ? [agentPrincipal.readOnly ? "read-only" : "workspace"]
          : petPrincipal
            ? [isPetPrincipalReadOnly(petPrincipal) ? "read-only" : petPrincipal.role]
            : deviceGrant
              ? deviceGrant.capabilities
              : ["*"],
        depth: agentPrincipal ? agentPrincipal.depth : null,
        scopeFence: fence,
        computerScope: petPrincipal?.computerScope ?? null,
        specSourceId: fence?.kind === "spec" ? (fence.allowedSourceIds[0] ?? null) : null,
        specChangeId: fence?.kind === "spec" ? (fence.changeId ?? null) : null,
      },
      runtimeSurfaces: (() => {
        const petIsMain = petPrincipal?.role === "main";
        const petActorId = petPrincipal ? `pet:${petPrincipal.petId}` : null;
        const canSeeTerminals = agentPrincipal
          ? true
          : petPrincipal
            ? petIsMain
            : deviceGrant
              ? deviceGrant.capabilities.includes("read")
              : true;
        const canSeeBrowsers = agentPrincipal
          ? true
          : petPrincipal
            ? petIsMain
            : deviceGrant
              ? deviceGrant.capabilities.includes("read")
              : true;
        const canSeeComputers = agentPrincipal
          ? this.canObserveComputer(agentPrincipal)
          : petPrincipal
            ? petIsMain && !isPetPrincipalReadOnly(petPrincipal) && Boolean(petPrincipal.computerScope)
            : deviceGrant
              ? deviceGrant.capabilities.includes("computer")
              : true;
        const terminals = canSeeTerminals
          ? this.listTerminalsFn()
              .filter((t) =>
                agentPrincipal
                  ? this.workspaceVisible(agentPrincipal, t.workspaceId)
                  : petPrincipal
                    ? petVisibleWsIds.has(t.workspaceId)
                    : deviceGrant
                      ? deviceGrant.scope !== "selected_workspaces" || deviceGrant.workspaceIds.includes(t.workspaceId)
                      : true,
              )
              .slice(0, 32)
              .map((t) => ({
                id: t.id,
                workspaceId: t.workspaceId,
                name: t.name ?? null,
                title: t.customTitle || t.oscTitle || t.title,
                running: t.running,
                exitCode: t.exitCode,
                ownerKind: t.ownerKind ?? "user",
                agentId: t.agentId ?? null,
                cwd: t.cwd ?? null,
                lastActivityAt: t.lastActivityAt ?? null,
              }))
          : [];
        const browsers = canSeeBrowsers
          ? this.repo
              .browserSessions()
              .filter((b) =>
                agentPrincipal
                  ? b.agentId === agentPrincipal.agentId ||
                    (!!b.workspaceId && this.workspaceVisible(agentPrincipal, b.workspaceId))
                  : petPrincipal
                    ? b.agentId === petActorId || (!!b.workspaceId && petVisibleWsIds.has(b.workspaceId))
                    : deviceGrant
                      ? !b.workspaceId ||
                        deviceGrant.scope !== "selected_workspaces" ||
                        deviceGrant.workspaceIds.includes(b.workspaceId)
                      : true,
              )
              .slice(0, 32)
              .map((b) => ({
                id: b.id,
                workspaceId: b.workspaceId,
                name: b.name ?? null,
                url: b.url,
                title: b.customTitle || b.title,
                state: b.state,
                ownerKind: b.ownerKind ?? "user",
                agentId: b.agentId ?? null,
                profileId: b.profileId,
                consoleErrorCount: b.consoleErrorCount ?? 0,
                networkErrorCount: b.networkErrorCount ?? 0,
                handoffStatus: b.handoff?.status ?? null,
              }))
          : [];
        const computers = canSeeComputers
          ? this.repo
              .computerSessions()
              .filter(
                (c) =>
                  c.state !== "closed" &&
                  (agentPrincipal
                    ? c.agentId === agentPrincipal.agentId ||
                      (!!c.workspaceId && this.workspaceVisible(agentPrincipal, c.workspaceId))
                    : petPrincipal
                      ? c.agentId === petActorId || (!!c.workspaceId && petVisibleWsIds.has(c.workspaceId))
                      : deviceGrant
                        ? !c.workspaceId ||
                          deviceGrant.scope !== "selected_workspaces" ||
                          deviceGrant.workspaceIds.includes(c.workspaceId)
                        : true),
              )
              .slice(0, 32)
              .map((c) => ({
                id: c.id,
                workspaceId: c.workspaceId,
                name: c.name ?? null,
                targetId: c.targetId,
                targetLabel: c.customTitle || c.target.label,
                targetKind: c.target.kind,
                state: c.state,
                ownerKind: c.ownerKind ?? "user",
                agentId: c.agentId ?? null,
                handoffStatus: c.handoff?.status ?? null,
              }))
          : [];
        return { terminals, browsers, computers };
      })(),
      workspaceSummary,
      peers: visiblePeers,
    };
  }
}
