// In-place mid-conversation executor switching with per-executor native session memory,
// incremental delta resume (A → B → A), chained pending replacement (A → B → C),
// and zero-cost undo prior to next-turn dispatch.
import {
  type Agent,
  type AgentCapabilities,
  type AgentNativeSession,
  type CarriedContextBundle,
  type ContextCarryPreset,
  type ExecutorId,
  type ExecutorSwitchMode,
  type Item,
  isNativeSubagent,
  type NativeRef,
  type PendingExecutorSwitch,
  type PermissionMode,
  permissionModeAvailable,
  type Schedule,
} from "@ramulus/core";
import { type ProfileCatalog, resolveAgentAdoption } from "@ramulus/profile";
import { type AccountPoolService, accountPoolMemberTargetKey } from "../../agents/account-pools.ts";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { LibraryCatalogService } from "../library/catalog.ts";
import type { CommandStore } from "../ports.ts";
import type { AuthResolver } from "./auth-resolver.ts";
import { buildCarriedContextBundle, estimateTokens } from "./context-bundle.ts";
import { collectWorkspaceEnvContext } from "./env-context.ts";
import { readComposerMemory, resolveExecutionWithRouting, resolveSuitePreview } from "./execution-defaults.ts";
import type { Executors } from "./executors.ts";

export interface SwitchExecutorRequest {
  agentId: string;
  executor?: ExecutorId | undefined;
  model?: string | null | undefined;
  effort?: string | null | undefined;
  fast?: boolean | undefined;
  permissionMode?: PermissionMode | undefined;
  contextPreset?: ContextCarryPreset | undefined;
  skipContext?: boolean | undefined;
  revert?: boolean | undefined;
}

interface SwitchExecutorRuntime {
  isActive(agentId: string): boolean;
  isStarting(agentId: string): boolean;
  items(agentId: string): Item[];
  flushLiveState(): void;
  closeIdle(agentId: string): void;
}

export interface SwitchExecutorDeps {
  repo: CommandStore;
  runtime: SwitchExecutorRuntime;
  executors: Executors;
  libraryCatalog?: LibraryCatalogService;
  profileCatalog?: ProfileCatalog;
  cliVersion?: string;
  hostName?: string;
  schedules?: () => Schedule[];
  envReadiness?: () => {
    terminals?: readonly import("@ramulus/core").TerminalInfo[];
    browserReady?: boolean;
    computerReady?: boolean;
    computerLiveReady?: boolean;
  };
  now: () => number;
}

export function upsertAgentNativeSession(
  existing: readonly AgentNativeSession[] | undefined,
  entry: AgentNativeSession,
): AgentNativeSession[] {
  const list = existing ? existing.slice() : [];
  const idx = list.findIndex((s) => s.executor === entry.executor && s.nativeId === entry.nativeId);
  const prev = idx >= 0 ? list[idx] : undefined;
  if (prev) {
    list[idx] = {
      ...prev,
      ...entry,
      ...(entry.authTargetKey !== undefined
        ? { authTargetKey: entry.authTargetKey }
        : prev.authTargetKey !== undefined
          ? { authTargetKey: prev.authTargetKey }
          : {}),
      lastSyncedTurnIndex: Math.max(prev.lastSyncedTurnIndex, entry.lastSyncedTurnIndex),
      lastSyncedTurnId:
        entry.lastSyncedTurnIndex >= prev.lastSyncedTurnIndex
          ? (entry.lastSyncedTurnId ?? prev.lastSyncedTurnId ?? null)
          : (prev.lastSyncedTurnId ?? null),
      lastContextUsage: entry.lastContextUsage !== undefined ? entry.lastContextUsage : (prev.lastContextUsage ?? null),
      resumable: entry.resumable !== undefined ? entry.resumable : (prev.resumable ?? true),
      updatedAt: Math.max(prev.updatedAt, entry.updatedAt),
    };
    return list;
  }
  list.push({ ...entry, resumable: entry.resumable ?? true });
  return list;
}

function findResumableNativeSession(
  sessions: readonly AgentNativeSession[] | undefined,
  executor: ExecutorId,
): AgentNativeSession | null {
  if (!sessions || sessions.length === 0) return null;
  let best: AgentNativeSession | null = null;
  for (const s of sessions) {
    if (s.executor !== executor || s.resumable === false) continue;
    if (
      !best ||
      s.lastSyncedTurnIndex > best.lastSyncedTurnIndex ||
      (s.lastSyncedTurnIndex === best.lastSyncedTurnIndex && s.updatedAt > best.updatedAt)
    ) {
      best = s;
    }
  }
  return best;
}

export function findResumableNativeSessionByTarget(
  sessions: readonly AgentNativeSession[] | undefined,
  executor: ExecutorId,
  authTargetKey: string,
): AgentNativeSession | null {
  if (!sessions || sessions.length === 0) return null;
  let best: AgentNativeSession | null = null;
  for (const s of sessions) {
    if (s.executor !== executor || s.resumable === false) continue;
    if (s.authTargetKey !== authTargetKey) continue;
    if (
      !best ||
      s.lastSyncedTurnIndex > best.lastSyncedTurnIndex ||
      (s.lastSyncedTurnIndex === best.lastSyncedTurnIndex && s.updatedAt > best.updatedAt)
    ) {
      best = s;
    }
  }
  return best;
}

export function markNativeSessionUnresumable(
  existing: readonly AgentNativeSession[] | undefined,
  ref: NativeRef,
  nowTs: number,
): AgentNativeSession[] {
  const list = existing ? existing.slice() : [];
  const idx = list.findIndex((s) => s.executor === ref.executor && s.nativeId === ref.nativeId);
  const prev = idx >= 0 ? list[idx] : undefined;
  if (prev) {
    list[idx] = { ...prev, resumable: false, updatedAt: Math.max(prev.updatedAt, nowTs) };
    return list;
  }
  list.push({
    executor: ref.executor,
    nativeId: ref.nativeId,
    lastSyncedTurnIndex: 0,
    lastSyncedTurnId: null,
    resumable: false,
    updatedAt: nowTs,
  });
  return list;
}

function adaptPermissionModeForExecutor(caps: AgentCapabilities, preferred: PermissionMode): PermissionMode {
  if (permissionModeAvailable(caps, preferred)) return preferred;
  const order =
    preferred === "read-only" ? (["ask", "auto", "full"] as const) : (["auto", "ask", "full", "read-only"] as const);
  for (const fallback of order) {
    if (permissionModeAvailable(caps, fallback)) return fallback;
  }
  return preferred;
}

function buildEmptySwitchBundle(params: {
  agent: Agent;
  workspaceName: string;
  branch: string | null;
  fromExecutor: ExecutorId;
  fromModel: string | null;
  upToTurnId: string | null;
  upToTurnIndex: number;
  preset: ContextCarryPreset;
  now: number;
}): CarriedContextBundle {
  return {
    sourceAgentId: params.agent.id,
    sourceTitle: params.agent.title,
    sourceExecutor: params.fromExecutor,
    sourceModel: params.fromModel,
    sourceWorkspaceId: params.agent.workspaceId,
    sourceWorkspaceName: params.workspaceName,
    sourceBranch: params.branch,
    upToTurnId: params.upToTurnId,
    upToTurnIndex: params.upToTurnIndex,
    turnCount: 0,
    preset: params.preset,
    estimatedTokens: 0,
    truncated: false,
    omittedChars: 0,
    anchoredFromCompaction: false,
    modifiedFiles: [],
    referencedFiles: [],
    previewLines: [],
    markdown: "",
    createdAt: params.now,
  };
}

function resolveAndSaveAdoption(deps: SwitchExecutorDeps, next: Agent, nowTs: number): void {
  const { repo } = deps;
  const settings = repo.librarySettings();
  const previousAdoption = repo.libraryAdoption(next.id);
  const lookupCatalog = deps.libraryCatalog ?? deps.profileCatalog;
  const suite = next.suite ? (lookupCatalog?.getSuite(next.suite) ?? null) : null;
  const ws = repo.workspace(next.workspaceId);
  const resolvedRosterSummary = suite
    ? resolveSuitePreview({
        suite,
        getProfile: (name, suiteName) => lookupCatalog?.getProfile(name, suiteName) ?? null,
        executors: deps.executors,
        capabilityRouting: settings.capabilityRouting,
        composerMemory: readComposerMemory(repo),
        workspaceId: next.workspaceId,
        parentExecutor: next.executor,
      }).roles.flatMap((r) =>
        r.resolvedExecutor !== null ? [{ role: r.role, archetype: r.archetype, executor: r.resolvedExecutor }] : [],
      )
    : undefined;
  const resolved = resolveAgentAdoption({
    workspaceId: next.workspaceId,
    executor: next.executor,
    cliVersion: deps.cliVersion ?? "0.0.1",
    libraryEntries: repo.library(),
    readOnly: next.permissionMode === "read-only",
    guidanceScenario: previousAdoption?.guidanceScenario ?? (next.suite || next.profile ? "orchestration" : "default"),
    requiresSpecSkill: next.scopeFence?.kind === "spec",
    ...(ws
      ? {
          envContext: collectWorkspaceEnvContext(repo, deps.hostName, ws, {
            ...(deps.schedules ? { schedules: deps.schedules() } : {}),
            ...deps.envReadiness?.(),
          }),
        }
      : {}),
    suiteName: next.suite ?? null,
    profileName: next.profile ?? null,
    ...(resolvedRosterSummary ? { resolvedRosterSummary } : {}),
    activeInstructionSetId: settings.activeInstructionSetId,
    resolveRevision: (entryId, rev) => repo.libraryEntryRevision(entryId, rev),
    ...(settings.skillRouter.enabled ? { skillRouter: settings.skillRouter } : {}),
    ...(next.builtinSkills ? { builtinSkillsPolicy: next.builtinSkills } : {}),
    ...(previousAdoption?.extraInstructions ? { extraInstructions: previousAdoption.extraInstructions } : {}),
    now: nowTs,
    ...(deps.profileCatalog ? { catalog: deps.profileCatalog } : {}),
  });
  repo.saveLibraryAdoption(next.id, resolved.adoption);
}

export function executeAgentSwitchExecutor(
  deps: SwitchExecutorDeps,
  req: SwitchExecutorRequest,
): Record<string, string> {
  const { repo, runtime, executors } = deps;
  const a = repo.agent(req.agentId);
  if (!a) throw new CommandError("not_found", "Agent not found");
  if (isNativeSubagent(a)) {
    throw new CommandError("unsupported", "Switching executor is not supported for native subagents");
  }
  if (a.archived) throw new CommandError("archived", "Agent is archived");
  if (runtime.isActive(a.id) || runtime.isStarting(a.id)) {
    throw new CommandError("busy", "Wait for the active turn to finish before switching Agent");
  }
  const latestTurn = repo.latestTurn(a.id);
  if (latestTurn?.status === "unknown") {
    throw new CommandError("invalid_state", "Reconcile the unknown turn before switching Agent");
  }

  const nowTs = deps.now();

  // Branch 1: Explicit revert OR switching back to the pre-switch origin executor before next turn dispatch.
  const isReverting =
    req.revert === true ||
    (a.pendingExecutorSwitch != null &&
      req.executor !== undefined &&
      req.executor === a.pendingExecutorSwitch.fromExecutor);

  if (isReverting) {
    const staged = a.pendingExecutorSwitch;
    if (!staged) {
      throw new CommandError("invalid_state", "No pending executor switch to revert");
    }
    repo.write(() => {
      const latest = repo.agent(a.id);
      if (!latest) throw new CommandError("not_found", "Agent not found");
      const restored: Agent = {
        ...latest,
        executor: staged.fromExecutor,
        model: staged.fromModel,
        effort: staged.fromEffort,
        permissionMode: staged.fromPermissionMode,
        authBindingOverride: staged.fromAuthBindingOverride ?? null,
        nativeRef: staged.fromNativeRef,
        pendingNativeFork: staged.fromPendingNativeFork ?? null,
        lastContextUsage: staged.fromLastContextUsage ?? null,
        usage: staged.fromUsage ?? null,
        pendingExecutorSwitch: null,
        updatedAt: nowTs,
      };
      if (staged.fromFast !== undefined) restored.fast = staged.fromFast;
      else delete restored.fast;
      repo.deleteItem(a.id, staged.itemId);
      repo.saveAgent(restored);
      resolveAndSaveAdoption(deps, restored, nowTs);
      repo.afterCommit(() => runtime.closeIdle(a.id));
    });
    return {
      agentId: a.id,
      executor: staged.fromExecutor,
      reverted: "true",
    };
  }

  const targetExecutor = req.executor;
  if (!targetExecutor) {
    throw new CommandError("invalid", "Provide a target executor or set revert: true");
  }
  if (targetExecutor === a.executor) {
    return { agentId: a.id, executor: a.executor, mode: "noop" };
  }

  const info = executors.info(targetExecutor);
  if (!info) throw new CommandError("not_found", "Executor not found");

  const nextPerm =
    req.permissionMode !== undefined
      ? (() => {
          if (!permissionModeAvailable(info.capabilities, req.permissionMode)) {
            throw new CommandError("unsupported", `${info.name} does not support this permission mode`);
          }
          return req.permissionMode;
        })()
      : adaptPermissionModeForExecutor(info.capabilities, a.permissionMode);

  // Resolve target model/effort/fast when caller omits them (e.g. CLI `ramulus agent switch --executor codex`).
  let nextModel = req.model;
  let nextEffort = req.effort;
  let nextFast = req.fast;
  if (nextModel === undefined) {
    const resolved = resolveExecutionWithRouting({
      requestedExecutor: targetExecutor,
      requestedEffort: nextEffort,
      requestedFast: nextFast,
      executors,
      composerMemory: readComposerMemory(repo),
      workspaceId: a.workspaceId,
    });
    nextModel = resolved.model;
    if (nextEffort === undefined) nextEffort = resolved.effort;
    if (nextFast === undefined && resolved.fast !== undefined) nextFast = resolved.fast;
  }

  const allTurns = repo.turns(a.id);
  const realTurns = allTurns.filter((t) => t.index > 0).sort((x, y) => x.index - y.index);
  const lastRealTurn = realTurns.at(-1) ?? null;

  // Branch 2: Unstarted pre-send Agent (e.g. context-carried fork before Turn 1) — clean direct switch.
  if (!a.nativeRef && !a.pendingNativeFork && !a.pendingExecutorSwitch && realTurns.length === 0) {
    repo.write(() => {
      const latest = repo.agent(a.id);
      if (!latest) throw new CommandError("not_found", "Agent not found");
      const next: Agent = {
        ...latest,
        executor: targetExecutor,
        model: nextModel ?? null,
        effort: nextEffort ?? null,
        permissionMode: nextPerm,
        authBindingOverride: null,
        updatedAt: nowTs,
      };
      if (nextFast !== undefined) next.fast = nextFast;
      else delete next.fast;
      repo.saveAgent(next);
      resolveAndSaveAdoption(deps, next, nowTs);
      repo.afterCommit(() => runtime.closeIdle(a.id));
    });
    return { agentId: a.id, executor: targetExecutor, mode: "pre_send" };
  }

  // Branch 3: Mid-conversation in-place switch (lazy materialization + delta resume when returning to a prior executor).
  runtime.flushLiveState();

  const existingPending = a.pendingExecutorSwitch ?? null;
  const origin: Omit<
    PendingExecutorSwitch,
    "itemId" | "resumeTargetRef" | "deltaFromTurnIndex" | "skipContext" | "createdAt"
  > = existingPending
    ? {
        fromExecutor: existingPending.fromExecutor,
        fromModel: existingPending.fromModel,
        fromEffort: existingPending.fromEffort,
        ...(existingPending.fromFast !== undefined ? { fromFast: existingPending.fromFast } : {}),
        fromPermissionMode: existingPending.fromPermissionMode,
        fromAuthBindingOverride: existingPending.fromAuthBindingOverride ?? null,
        fromNativeRef: existingPending.fromNativeRef,
        fromPendingNativeFork: existingPending.fromPendingNativeFork ?? null,
        fromLastContextUsage: existingPending.fromLastContextUsage ?? null,
        fromUsage: existingPending.fromUsage ?? null,
      }
    : {
        fromExecutor: a.executor,
        fromModel: a.model,
        fromEffort: a.effort,
        ...(a.fast !== undefined ? { fromFast: a.fast } : {}),
        fromPermissionMode: a.permissionMode,
        fromAuthBindingOverride: a.authBindingOverride ?? null,
        fromNativeRef: a.nativeRef,
        fromPendingNativeFork: a.pendingNativeFork ?? null,
        fromLastContextUsage: a.lastContextUsage ?? null,
        fromUsage: a.usage ?? null,
      };

  // Preserve the current committed native session before switching away.
  let nextNativeSessions = a.nativeSessions ? a.nativeSessions.slice() : [];
  if (!existingPending && a.nativeRef) {
    nextNativeSessions = upsertAgentNativeSession(nextNativeSessions, {
      executor: a.nativeRef.executor,
      nativeId: a.nativeRef.nativeId,
      lastSyncedTurnIndex: lastRealTurn?.index ?? 0,
      lastSyncedTurnId: lastRealTurn?.id ?? null,
      lastContextUsage: a.lastContextUsage ?? null,
      resumable: true,
      updatedAt: nowTs,
    });
  }

  const savedTarget = info.capabilities.resume ? findResumableNativeSession(nextNativeSessions, targetExecutor) : null;
  const latestIndex = lastRealTurn?.index ?? 0;

  let switchMode: ExecutorSwitchMode = "fresh";
  let resumeTargetRef: NativeRef | null = null;
  let deltaFromTurnIndex: number | null = null;

  if (savedTarget) {
    resumeTargetRef = { executor: savedTarget.executor, nativeId: savedTarget.nativeId };
    if (latestIndex > savedTarget.lastSyncedTurnIndex) {
      switchMode = "resume_delta";
      deltaFromTurnIndex = savedTarget.lastSyncedTurnIndex + 1;
    } else {
      switchMode = "resume_exact";
    }
  }

  const preset: ContextCarryPreset = req.contextPreset ?? "standard";
  const ws = repo.workspace(a.workspaceId);
  const runtimeItems = runtime.items(a.id);

  let bundle: CarriedContextBundle;
  if (switchMode === "resume_exact" || realTurns.length === 0) {
    bundle = buildEmptySwitchBundle({
      agent: a,
      workspaceName: ws?.name ?? a.workspaceId,
      branch: ws?.branch ?? null,
      fromExecutor: origin.fromExecutor,
      fromModel: origin.fromModel,
      upToTurnId: lastRealTurn?.id ?? null,
      upToTurnIndex: latestIndex,
      preset,
      now: nowTs,
    });
  } else {
    bundle = buildCarriedContextBundle({
      agent: a,
      workspace: ws,
      turns: allTurns,
      items: runtimeItems,
      ...(deltaFromTurnIndex !== null ? { fromTurnIndex: deltaFromTurnIndex } : {}),
      upToTurnId: lastRealTurn?.id ?? null,
      preset,
      targetContextWindow: savedTarget?.lastContextUsage?.contextWindow ?? null,
      sourceAgentOverride: {
        id: a.id,
        title: a.title,
        executor: origin.fromExecutor,
        model: origin.fromModel,
      },
      now: nowTs,
    });
    // Ensure non-zero token estimate if markdown exists
    if (bundle.markdown && bundle.estimatedTokens === 0) {
      bundle = { ...bundle, estimatedTokens: estimateTokens(bundle.markdown) };
    }
  }

  const skipContext = req.skipContext ?? (switchMode === "resume_exact" || bundle.turnCount === 0);

  let stagedItemId = "";
  repo.write(() => {
    const latest = repo.agent(a.id);
    if (!latest) throw new CommandError("not_found", "Agent not found");

    const existingItem = existingPending ? repo.item(existingPending.itemId) : null;
    let targetTurnId: string;
    let targetOrder: number;

    if (existingItem && existingItem.kind === "carried_context" && existingItem.deliveryStatus === "pending") {
      stagedItemId = existingItem.id;
      targetTurnId = existingItem.turnId;
      targetOrder = existingItem.order;
    } else {
      stagedItemId = newId("i");
      if (lastRealTurn) {
        targetTurnId = lastRealTurn.id;
        targetOrder = repo.maxItemOrder(a.id, lastRealTurn.id) + 1;
      } else {
        const turn0 = allTurns.find((t) => t.index === 0);
        if (turn0) {
          targetTurnId = turn0.id;
          targetOrder = repo.maxItemOrder(a.id, turn0.id) + 1;
        } else {
          targetTurnId = newId("t");
          targetOrder = 0;
          repo.saveTurn({
            id: targetTurnId,
            agentId: a.id,
            index: 0,
            status: "completed",
            startedAt: nowTs,
            endedAt: nowTs,
            message: null,
          });
        }
      }
    }

    repo.saveItem({
      id: stagedItemId,
      agentId: a.id,
      turnId: targetTurnId,
      order: targetOrder,
      createdAt: existingItem?.createdAt ?? nowTs,
      kind: "carried_context",
      bundle,
      reason: "executor_switch",
      deliveryStatus: "pending",
      injectedTurnId: null,
      skipContext,
      switchMeta: {
        fromExecutor: origin.fromExecutor,
        toExecutor: targetExecutor,
        mode: switchMode,
        resumedNativeId: resumeTargetRef?.nativeId ?? null,
      },
    });

    const pendingSwitch: PendingExecutorSwitch = {
      ...origin,
      itemId: stagedItemId,
      resumeTargetRef,
      deltaFromTurnIndex,
      skipContext,
      createdAt: existingPending?.createdAt ?? nowTs,
    };

    const next: Agent = {
      ...latest,
      executor: targetExecutor,
      model: nextModel ?? null,
      effort: nextEffort ?? null,
      permissionMode: nextPerm,
      authBindingOverride: null,
      nativeRef: resumeTargetRef,
      pendingNativeFork: null,
      nativeSessions: nextNativeSessions,
      lastContextUsage: savedTarget && resumeTargetRef ? (savedTarget.lastContextUsage ?? null) : null,
      usage: null,
      pendingExecutorSwitch: pendingSwitch,
      updatedAt: nowTs,
    };
    if (nextFast !== undefined) next.fast = nextFast;
    else delete next.fast;

    repo.saveAgent(next);
    resolveAndSaveAdoption(deps, next, nowTs);
    repo.afterCommit(() => runtime.closeIdle(a.id));
  });

  return {
    agentId: a.id,
    executor: targetExecutor,
    mode: switchMode,
    itemId: stagedItemId,
    ...(resumeTargetRef ? { resumedNativeId: resumeTargetRef.nativeId } : {}),
  };
}

export interface SwitchAccountRequest {
  agentId: string;
  poolId?: string | null | undefined;
  memberId: string;
  contextPreset?: ContextCarryPreset | undefined;
  skipContext?: boolean | undefined;
}

export interface SwitchAccountDeps {
  repo: CommandStore;
  runtime: SwitchExecutorRuntime;
  executors: Executors;
  accountPools: AccountPoolService;
  authResolver: AuthResolver;
  now: () => number;
}

/**
 * Manual same-executor account switch inside a pool-bound conversation.
 * Preserves per-account native session history (`authTargetKey`) for delta resume on switch-back,
 * stages carried context when starting a fresh session on the new member, and updates `Agent.poolLease`.
 */
export function executeAgentSwitchAccount(deps: SwitchAccountDeps, req: SwitchAccountRequest): Record<string, string> {
  const { repo, runtime, executors, accountPools, authResolver } = deps;
  const a = repo.agent(req.agentId);
  if (!a) throw new CommandError("not_found", "Agent not found");
  if (isNativeSubagent(a)) {
    throw new CommandError("unsupported", "Switching account is not supported for native subagents");
  }
  if (a.archived) throw new CommandError("archived", "Agent is archived");
  if (runtime.isActive(a.id) || runtime.isStarting(a.id)) {
    throw new CommandError("busy", "Wait for the active turn to finish before switching account");
  }
  const latestTurn = repo.latestTurn(a.id);
  if (latestTurn?.status === "unknown") {
    throw new CommandError("invalid_state", "Reconcile the unknown turn before switching account");
  }

  const effectivePoolId = req.poolId ?? a.poolLease?.poolId ?? authResolver.effectivePoolIdForTarget(a);
  if (!effectivePoolId) {
    throw new CommandError("invalid_state", "This conversation is not bound to an account pool");
  }
  const pool = accountPools.get(effectivePoolId);
  if (!pool) throw new CommandError("not_found", "Account pool not found");
  if (pool.executor !== a.executor) {
    throw new CommandError("invalid", "Account pool belongs to a different executor");
  }
  const targetMember = pool.members.find((m) => m.id === req.memberId);
  if (!targetMember) throw new CommandError("not_found", "Target account pool member not found");
  if (!targetMember.enabled) throw new CommandError("invalid_state", "Target account pool member is disabled");

  const targetKey = accountPoolMemberTargetKey(targetMember.target);
  const targetLabel = accountPools.describeMember(targetMember);
  const prevLabel = a.poolLease?.label ?? a.poolLease?.memberId ?? "previous account";
  if (a.poolLease?.poolId === pool.id && a.poolLease.memberId === targetMember.id) {
    return { agentId: a.id, poolId: pool.id, memberId: targetMember.id, mode: "noop" };
  }

  const nowTs = deps.now();
  runtime.flushLiveState();

  const allTurns = repo.turns(a.id);
  const realTurns = allTurns.filter((t) => t.index > 0).sort((x, y) => x.index - y.index);
  const lastRealTurn = realTurns.at(-1) ?? null;

  let nextNativeSessions = a.nativeSessions ? a.nativeSessions.slice() : [];
  if (a.nativeRef) {
    nextNativeSessions = upsertAgentNativeSession(nextNativeSessions, {
      executor: a.nativeRef.executor,
      nativeId: a.nativeRef.nativeId,
      authTargetKey: a.poolLease?.targetKey ?? null,
      lastSyncedTurnIndex: lastRealTurn?.index ?? 0,
      lastSyncedTurnId: lastRealTurn?.id ?? null,
      lastContextUsage: a.lastContextUsage ?? null,
      resumable: true,
      updatedAt: nowTs,
    });
  }

  const canResume = Boolean(executors.info(a.executor)?.capabilities.resume);
  const savedTarget = canResume ? findResumableNativeSessionByTarget(nextNativeSessions, a.executor, targetKey) : null;
  const resumeTargetRef: NativeRef | null = savedTarget
    ? { executor: a.executor, nativeId: savedTarget.nativeId }
    : null;
  const latestRealIndex = lastRealTurn?.index ?? 0;

  let switchMode: ExecutorSwitchMode = "fresh";
  let deltaFromTurnIndex: number | null = null;
  if (savedTarget && resumeTargetRef) {
    if (savedTarget.lastSyncedTurnIndex >= latestRealIndex) {
      switchMode = "resume_exact";
    } else {
      switchMode = "resume_delta";
      deltaFromTurnIndex = savedTarget.lastSyncedTurnIndex + 1;
    }
  }

  const skipContext = Boolean(req.skipContext);
  const preset: ContextCarryPreset = req.contextPreset ?? "standard";

  let noteText = `Switched pool account from ${prevLabel} to ${targetLabel}`;
  if (switchMode === "resume_exact" || switchMode === "resume_delta") {
    noteText = `Switched pool account from ${prevLabel} to ${targetLabel} (resuming prior account session)`;
  }

  repo.write(() => {
    const latest = repo.agent(a.id);
    if (!latest) throw new CommandError("not_found", "Agent not found");

    if (lastRealTurn && !skipContext && switchMode !== "resume_exact") {
      const ws = repo.workspace(latest.workspaceId);
      const bundle = buildCarriedContextBundle({
        agent: latest,
        workspace: ws,
        turns: realTurns,
        items: runtime.items(a.id),
        upToTurnId: lastRealTurn.id,
        ...(deltaFromTurnIndex !== null ? { fromTurnIndex: deltaFromTurnIndex } : {}),
        preset,
        now: nowTs,
      });
      if (bundle.markdown.trim().length > 0) {
        const nextOrder = repo.maxItemOrder(a.id, lastRealTurn.id) + 1;
        repo.saveItem({
          id: newId("i"),
          agentId: a.id,
          turnId: lastRealTurn.id,
          order: nextOrder,
          createdAt: nowTs,
          kind: "carried_context",
          bundle,
          reason: "session_expired",
          deliveryStatus: "pending",
          injectedTurnId: null,
        });
      }
      const noteOrder = repo.maxItemOrder(a.id, lastRealTurn.id) + 1;
      repo.saveItem({
        id: newId("i"),
        agentId: a.id,
        turnId: lastRealTurn.id,
        order: noteOrder,
        createdAt: nowTs,
        kind: "note",
        text: noteText,
      });
    }

    const next: Agent = {
      ...latest,
      poolLease: {
        poolId: pool.id,
        memberId: targetMember.id,
        targetKey,
        label: targetLabel,
        pinnedAt: nowTs,
        switchCount: (latest.poolLease?.switchCount ?? 0) + 1,
      },
      nativeRef: resumeTargetRef,
      nativeSessions: nextNativeSessions,
      lastContextUsage: savedTarget && resumeTargetRef ? (savedTarget.lastContextUsage ?? null) : null,
      usage: null,
      updatedAt: nowTs,
    };
    repo.saveAgent(next);
    repo.afterCommit(() => runtime.closeIdle(a.id));
  });

  return {
    agentId: a.id,
    poolId: pool.id,
    memberId: targetMember.id,
    mode: switchMode,
    ...(resumeTargetRef ? { resumedNativeId: resumeTargetRef.nativeId } : {}),
  };
}
